const fs = require("fs");
const path = require("path");
const express = require("express");
const pino = require("pino");
const QRCode = require("qrcode");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require("@whiskeysockets/baileys");

const app = express();
app.use(express.json({ limit: "15mb" }));

const PORT = process.env.PORT || 3000;
const BASE_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, "data");
const SESSIONS_DIR = path.join(BASE_DIR, "sessions");
const DB_FILE = path.join(BASE_DIR, "state.json");

fs.mkdirSync(SESSIONS_DIR, { recursive: true });
fs.mkdirSync(BASE_DIR, { recursive: true });

const logger = pino({ level: "silent" });

const BROWSER_CANDIDATES = [
  ["Mac OS", "Chrome", "14.4.1"],
  ["Ubuntu", "Chrome", "22.04.4"],
  ["Windows", "Edge", "131.0.0.0"]
];

function defaultState() {
  return {
    totalSent: 0,
    accounts: [],
    bots: [],
    logs: []
  };
}

function loadState() {
  try {
    if (fs.existsSync(DB_FILE)) {
      const raw = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
      const accs = Array.isArray(raw.accounts)
        ? raw.accounts.map((a) => ({ ...a, qrDataUrl: "" }))
        : [];
      return {
        totalSent: Number(raw.totalSent) || 0,
        accounts: accs,
        bots: Array.isArray(raw.bots) ? raw.bots : [],
        logs: Array.isArray(raw.logs) ? raw.logs.slice(0, 300) : []
      };
    }
  } catch (err) {
    console.error("State okuma hatasi:", err.message);
  }
  return defaultState();
}

const state = loadState();

function persistableState() {
  return {
    totalSent: state.totalSent,
    accounts: state.accounts.map((a) => {
      const copy = { ...a };
      delete copy.qrDataUrl;
      return copy;
    }),
    bots: state.bots,
    logs: state.logs
  };
}

function saveState() {
  try {
    const tmp = DB_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(persistableState(), null, 2), "utf8");
    fs.renameSync(tmp, DB_FILE);
  } catch (err) {
    console.error("State kaydetme hatasi:", err.message);
  }
}

function addLog(level, text) {
  const time = new Date().toLocaleTimeString("tr-TR", { hour12: false });
  state.logs.unshift({
    id: Date.now() + "_" + Math.random().toString(36).slice(2, 6),
    time,
    level,
    text
  });
  if (state.logs.length > 300) {
    state.logs = state.logs.slice(0, 300);
  }
  saveState();
}

function getSessionDir(accountId) {
  return path.join(SESSIONS_DIR, accountId);
}

function cleanPhone(v) {
  return String(v || "").replace(/\D/g, "");
}

function toJid(target) {
  const s = String(target || "").trim();
  if (!s) return "";
  if (s.endsWith("@g.us") || s.endsWith("@s.whatsapp.net") || s.endsWith("@lid")) {
    return s;
  }
  const digits = s.replace(/\D/g, "");
  if (!digits) return "";
  return digits.length >= 15 ? digits + "@g.us" : digits + "@s.whatsapp.net";
}

const sockets = new Map();
const starting = new Set();
const loops = new Map();

function closeSocketOnly(accountId) {
  const sock = sockets.get(accountId);
  if (sock) {
    try {
      sock.ev.removeAllListeners();
      sock.end(undefined);
    } catch (_) {}
    sockets.delete(accountId);
  }
}

function disconnectAndDeleteAccount(accountId) {
  closeSocketOnly(accountId);
  fs.rmSync(getSessionDir(accountId), { recursive: true, force: true });
}

async function waitForSocketOpen(sock, timeoutMs = 9000) {
  if (sock?.ws?.readyState === 1) return true;
  return new Promise((resolve) => {
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.ev.off("connection.update", onUpd);
      resolve(val);
    };
    const onUpd = (u) => {
      if (u.connection === "open") finish(true);
      if (u.connection === "close") finish(false);
    };
    const timer = setTimeout(() => finish(sock?.ws?.readyState === 1), timeoutMs);
    sock.ev.on("connection.update", onUpd);
  });
}

async function requestPairingWithRetry(acc, sock, num, version, sessionDir) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const cur = state.accounts.find((a) => a.id === acc.id);
    if (!cur) return "";
    try {
      await waitForSocketOpen(sock, 8000);
      await new Promise((r) => setTimeout(r, 800 * attempt));
      const rawCode = await sock.requestPairingCode(num);
      if (rawCode) {
        return String(rawCode).trim();
      }
    } catch (err) {
      addLog("warn", "[" + cur.label + "] Pairing deneme " + attempt + " basarisiz: " + (err?.message || "hata"));
      if (attempt < 3) {
        closeSocketOnly(acc.id);
        const { state: freshAuth, saveCreds: freshSave } = await useMultiFileAuthState(sessionDir);
        const newSock = makeWASocket({
          version,
          auth: freshAuth,
          logger,
          printQRInTerminal: false,
          syncFullHistory: false,
          markOnlineOnConnect: false,
          browser: BROWSER_CANDIDATES[attempt % BROWSER_CANDIDATES.length]
        });
        sockets.set(acc.id, newSock);
        newSock.ev.on("creds.update", freshSave);
        attachConnectionEvents(acc.id, newSock, sessionDir);
        sock = newSock;
      }
    }
  }
  return "";
}

function attachConnectionEvents(accountId, sock, sessionDir) {
  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;
    const cur = state.accounts.find((a) => a.id === accountId);
    if (!cur) return;

    if (qr) {
      try {
        cur.qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 220 });
        if (cur.status !== "bagli") {
          cur.status = "qr_hazir";
        }
        saveState();
      } catch (_) {}
    }

    if (connection === "open") {
      cur.status = "bagli";
      cur.pairingCode = "";
      cur.qrDataUrl = "";
      cur.lastError = "";
      const userDigits = sock.user?.id ? sock.user.id.split(":")[0].split("@")[0] : "";
      if (userDigits) cur.phone = userDigits;
      saveState();
      addLog("success", "[" + cur.label + "] Baglandi ve aktif.");
    } else if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;

      if (cur.status === "kod_bekleniyor" && cur.pairingCode && !loggedOut) {
        setTimeout(() => {
          connectAccount(accountId, { keepPairingCode: true }).catch(() => {});
        }, 2500);
        return;
      }

      cur.status = loggedOut ? "cikis_yapildi" : "baglanti_kesildi";
      cur.qrDataUrl = "";
      if (loggedOut) {
        cur.pairingCode = "";
        cur.lastError = "Oturum cikis yapti; Yeni Kod veya QR ile baglayin.";
        fs.rmSync(sessionDir, { recursive: true, force: true });
      }
      saveState();
      addLog("warn", "[" + cur.label + "] Baglanti kapandi (" + (code || "?") + ").");

      if (!loggedOut) {
        setTimeout(() => {
          connectAccount(accountId).catch(() => {});
        }, 3500);
      }
    }
  });
}

async function connectAccount(accountId, opts = {}) {
  const { method = "auto", phone = "", keepPairingCode = false } = opts;
  const acc = state.accounts.find((a) => a.id === accountId);
  if (!acc || starting.has(accountId)) return;
  starting.add(accountId);

  try {
    closeSocketOnly(accountId);

    const sessionDir = getSessionDir(accountId);
    fs.mkdirSync(sessionDir, { recursive: true });

    const { state: authState, saveCreds } = await useMultiFileAuthState(sessionDir);
    const { version } = await fetchLatestBaileysVersion();

    if (!keepPairingCode) {
      acc.status = "baglaniyor";
    }
    acc.lastError = "";
    saveState();

    const browser = method === "qr" ? BROWSER_CANDIDATES[1] : BROWSER_CANDIDATES[0];
    const sock = makeWASocket({
      version,
      auth: authState,
      logger,
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      browser
    });

    sockets.set(accountId, sock);
    sock.ev.on("creds.update", saveCreds);
    attachConnectionEvents(accountId, sock, sessionDir);

    if (method === "pair" && !authState.creds.registered) {
      const num = cleanPhone(phone || acc.phone);
      if (!num || num.length < 7) {
        acc.status = "hata";
        acc.lastError = "Ulke kodu ile gecerli numara girin (orn: 905551234567).";
        saveState();
        return;
      }
      acc.phone = num;
      saveState();

      const rawCode = await requestPairingWithRetry(acc, sockets.get(accountId) || sock, num, version, sessionDir);
      const cur = state.accounts.find((a) => a.id === accountId);
      if (cur) {
        if (rawCode) {
          const cleanCode = rawCode.replace(/[^A-Z0-9]/gi, "").toUpperCase();
          const formatted = cleanCode.match(/.{1,4}/g)?.join("-") || cleanCode;
          cur.pairingCode = formatted;
          cur.status = "kod_bekleniyor";
          cur.lastError = "";
          saveState();
          addLog("info", "[" + cur.label + "] Pairing kodu hazir: " + formatted);
        } else {
          cur.status = "hata";
          cur.lastError = "WhatsApp pairing kodu vermedi; QR Kod ile giris yapin veya tekrar deneyin.";
          saveState();
          addLog("error", "[" + cur.label + "] Pairing kodu alinamadi.");
        }
      }
    }
  } catch (err) {
    acc.status = "hata";
    acc.lastError = err?.message || "Baglanti hatasi";
    saveState();
    addLog("error", "[" + acc.label + "] Hatasi: " + acc.lastError);
  } finally {
    starting.delete(accountId);
  }
}

async function fetchAccountGroups(accountId) {
  const acc = state.accounts.find((a) => a.id === accountId);
  if (!acc) throw new Error("Hesap bulunamadi.");
  const sock = sockets.get(accountId);
  if (!sock || acc.status !== "bagli") {
    throw new Error("Hesap henuz bagli degil.");
  }

  const all = await sock.groupFetchAllParticipating();
  return Object.values(all || {})
    .map((g) => ({
      id: g.id,
      subject: g.subject || "Isimsiz Grup",
      size: Array.isArray(g.participants) ? g.participants.length : 0
    }))
    .sort((a, b) => a.subject.localeCompare(b.subject, "tr"));
}

function stopBot(botId, persistStop = true) {
  const ctrl = loops.get(botId);
  if (ctrl) {
    ctrl.stopped = true;
    if (ctrl.timer) clearTimeout(ctrl.timer);
    loops.delete(botId);
  }
  const bot = state.bots.find((b) => b.id === botId);
  if (bot && persistStop) {
    bot.running = false;
    saveState();
  }
}

function startBot(botId) {
  stopBot(botId, false);
  const bot = state.bots.find((b) => b.id === botId);
  if (!bot) return;

  bot.running = true;
  saveState();
  addLog("info", "[" + bot.name + "] Baslatildi -> " + (bot.targetName || bot.targetJid));

  const ctrl = { stopped: false, timer: null, idx: 0 };
  loops.set(botId, ctrl);

  const tick = async () => {
    if (ctrl.stopped) return;
    const b = state.bots.find((x) => x.id === botId);
    if (!b || !b.running) {
      stopBot(botId, true);
      return;
    }

    const lines = (b.messages || []).map((m) => String(m).trim()).filter(Boolean);
    if (!lines.length) {
      b.errorCount = (b.errorCount || 0) + 1;
      b.running = false;
      saveState();
      addLog("error", "[" + b.name + "] Mesaj satiri yok, durduruldu.");
      stopBot(botId, true);
      return;
    }

    const sock = sockets.get(b.accountId);
    const acc = state.accounts.find((a) => a.id === b.accountId);

    try {
      if (!sock || !acc || acc.status !== "bagli") {
        throw new Error("Hesap bagli degil");
      }

      const rawLine = lines[ctrl.idx % lines.length];
      ctrl.idx += 1;
      if (ctrl.idx % lines.length === 0) {
        b.loopCount = (b.loopCount || 0) + 1;
      }

      const jid = toJid(b.targetJid);
      if (!jid) throw new Error("Gecersiz hedef");

      const typingMs = Math.max(0, Number(b.typingMs) || 0);
      if (typingMs > 0) {
        try {
          await sock.presenceSubscribe(jid);
          await sock.sendPresenceUpdate("composing", jid);
          await new Promise((r) => setTimeout(r, Math.min(typingMs, 15000)));
          await sock.sendPresenceUpdate("paused", jid);
        } catch (_) {}
      }

      await sock.sendMessage(jid, { text: rawLine });
      b.sentCount = (b.sentCount || 0) + 1;
      state.totalSent = (state.totalSent || 0) + 1;
      saveState();
    } catch (err) {
      b.errorCount = (b.errorCount || 0) + 1;
      saveState();
      addLog("error", "[" + b.name + "] Hata: " + (err?.message || "Gonderim basarisiz"));
    }

    if (ctrl.stopped) return;
    const still = state.bots.find((x) => x.id === botId);
    if (!still || !still.running) {
      stopBot(botId, true);
      return;
    }

    const intervalMs = Math.max(500, Math.round((Number(still.intervalSec) || 2) * 1000));
    ctrl.timer = setTimeout(tick, intervalMs);
  };

  tick();
}

function stopBotsByAccount(accountId) {
  state.bots.filter((b) => b.accountId === accountId).forEach((b) => stopBot(b.id, true));
}

function restoreAccounts() {
  for (const acc of state.accounts) {
    const credsPath = path.join(getSessionDir(acc.id), "creds.json");
    if (fs.existsSync(credsPath)) {
      connectAccount(acc.id, { method: "auto" }).catch(() => {});
    } else if (acc.status === "bagli" || acc.status === "baglaniyor") {
      acc.status = acc.pairingCode ? "kod_bekleniyor" : "eslesmedi";
    }
  }
  saveState();
}

function restoreRunningBots() {
  for (const bot of state.bots) {
    if (bot.running) {
      startBot(bot.id);
    }
  }
}

app.get("/health", (req, res) => res.json({ ok: true }));

app.get("/api/state", (req, res) => {
  res.json({
    totalSent: state.totalSent,
    accountCount: state.accounts.length,
    botCount: state.bots.length,
    activeBots: state.bots.filter((b) => b.running).length,
    accounts: state.accounts,
    bots: state.bots,
    logs: state.logs
  });
});

app.post("/api/accounts", async (req, res) => {
  try {
    const method = req.body.method === "qr" ? "qr" : "pair";
    const label = String(req.body.label || "").trim() || ("Hesap_" + (state.accounts.length + 1));
    const phone = cleanPhone(req.body.phone);

    if (method === "pair" && (!phone || phone.length < 7)) {
      return res.status(400).json({ error: "Ulke kodu ile gecerli numara girin (orn: 905551234567)." });
    }

    const id = "acc_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
    const acc = {
      id,
      label,
      phone,
      status: method === "qr" ? "qr_hazir" : "kod_isteniyor",
      pairingCode: "",
      qrDataUrl: "",
      lastError: ""
    };

    state.accounts.unshift(acc);
    saveState();

    await connectAccount(id, { method, phone });

    for (let i = 0; i < 25; i++) {
      const cur = state.accounts.find((a) => a.id === id);
      if (!cur) break;
      if (method === "pair" && (cur.pairingCode || cur.status === "hata" || cur.status === "bagli")) break;
      if (method === "qr" && (cur.qrDataUrl || cur.status === "hata" || cur.status === "bagli")) break;
      await new Promise((r) => setTimeout(r, 400));
    }

    res.json({ account: state.accounts.find((a) => a.id === id) });
  } catch (err) {
    res.status(500).json({ error: err?.message || "Hesap eklenemedi." });
  }
});

app.post("/api/accounts/import", async (req, res) => {
  try {
    const label = String(req.body.label || "").trim() || ("Aktarim_" + (state.accounts.length + 1));
    let parsed;
    try {
      parsed = typeof req.body.credsJson === "string" ? JSON.parse(req.body.credsJson) : req.body.credsJson;
    } catch (_) {
      return res.status(400).json({ error: "Gecerli bir creds.json icerigi yapistirin." });
    }

    if (!parsed || typeof parsed !== "object" || !parsed.noiseKey) {
      return res.status(400).json({ error: "JSON iceriginde creds verisi bulunamadi." });
    }

    const id = "acc_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
    const sessionDir = getSessionDir(id);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, "creds.json"), JSON.stringify(parsed, null, 2), "utf8");

    const meId = parsed.me?.id ? String(parsed.me.id).split(":")[0].split("@")[0] : "";
    const acc = {
      id,
      label,
      phone: meId,
      status: "baglaniyor",
      pairingCode: "",
      qrDataUrl: "",
      lastError: ""
    };

    state.accounts.unshift(acc);
    saveState();
    addLog("info", "[" + label + "] Oturum ice aktarildi.");

    await connectAccount(id, { method: "auto" });
    res.json({ account: state.accounts.find((a) => a.id === id) });
  } catch (err) {
    res.status(500).json({ error: err?.message || "Oturum yuklenemedi." });
  }
});

app.get("/api/accounts/:id/creds", (req, res) => {
  const credsPath = path.join(getSessionDir(req.params.id), "creds.json");
  if (!fs.existsSync(credsPath)) {
    return res.status(404).json({ error: "Kayitli creds.json bulunamadi." });
  }
  try {
    const creds = JSON.parse(fs.readFileSync(credsPath, "utf8"));
    res.json({ creds });
  } catch (_) {
    res.status(500).json({ error: "creds.json okunamadi." });
  }
});

app.post("/api/accounts/:id/pair", async (req, res) => {
  try {
    const acc = state.accounts.find((a) => a.id === req.params.id);
    if (!acc) return res.status(404).json({ error: "Hesap bulunamadi." });

    const phone = cleanPhone(req.body.phone || acc.phone);
    if (!phone || phone.length < 7) {
      return res.status(400).json({ error: "Gecerli telefon numarasi gerekli." });
    }

    disconnectAndDeleteAccount(acc.id);
    acc.phone = phone;
    acc.pairingCode = "";
    acc.qrDataUrl = "";
    acc.lastError = "";
    acc.status = "kod_isteniyor";
    saveState();

    await connectAccount(acc.id, { method: "pair", phone });

    for (let i = 0; i < 25; i++) {
      const cur = state.accounts.find((a) => a.id === acc.id);
      if (!cur || cur.pairingCode || cur.status === "hata" || cur.status === "bagli") break;
      await new Promise((r) => setTimeout(r, 400));
    }

    res.json({ account: state.accounts.find((a) => a.id === acc.id) });
  } catch (err) {
    res.status(500).json({ error: err?.message || "Kod alinamadi." });
  }
});

app.post("/api/accounts/:id/qr", async (req, res) => {
  try {
    const acc = state.accounts.find((a) => a.id === req.params.id);
    if (!acc) return res.status(404).json({ error: "Hesap bulunamadi." });

    disconnectAndDeleteAccount(acc.id);
    acc.pairingCode = "";
    acc.qrDataUrl = "";
    acc.lastError = "";
    acc.status = "qr_hazir";
    saveState();

    await connectAccount(acc.id, { method: "qr" });

    for (let i = 0; i < 25; i++) {
      const cur = state.accounts.find((a) => a.id === acc.id);
      if (!cur || cur.qrDataUrl || cur.status === "hata" || cur.status === "bagli") break;
      await new Promise((r) => setTimeout(r, 400));
    }

    res.json({ account: state.accounts.find((a) => a.id === acc.id) });
  } catch (err) {
    res.status(500).json({ error: err?.message || "QR alinamadi." });
  }
});

app.delete("/api/accounts/:id", (req, res) => {
  const id = req.params.id;
  const idx = state.accounts.findIndex((a) => a.id === id);
  if (idx === -1) return res.status(404).json({ error: "Hesap bulunamadi." });

  stopBotsByAccount(id);
  disconnectAndDeleteAccount(id);

  const [removed] = state.accounts.splice(idx, 1);
  saveState();
  addLog("warn", "[" + removed.label + "] Hesap silindi.");
  res.json({ ok: true });
});

app.get("/api/accounts/:id/groups", async (req, res) => {
  try {
    const groups = await fetchAccountGroups(req.params.id);
    res.json({ groups });
  } catch (err) {
    res.status(400).json({ error: err?.message || "Gruplar cekilemedi." });
  }
});

app.post("/api/bots", (req, res) => {
  const name = String(req.body.name || "").trim() || ("Bot_" + (state.bots.length + 1));
  const accountId = String(req.body.accountId || "").trim();
  const targetJid = toJid(req.body.targetJid);
  const targetName = String(req.body.targetName || "").trim() || targetJid;
  const messages = Array.isArray(req.body.messages)
    ? req.body.messages.map((m) => String(m).trim()).filter(Boolean)
    : String(req.body.messagesText || "")
        .split(/\r?\n/)
        .map((m) => m.trim())
        .filter(Boolean);

  const intervalSec = Math.max(0.5, Number(req.body.intervalSec) || 2);
  const typingMs = Math.max(0, Number(req.body.typingMs) || 0);
  const autoStart = Boolean(req.body.autoStart);

  if (!accountId || !state.accounts.some((a) => a.id === accountId)) {
    return res.status(400).json({ error: "Gecerli bir hesap secin." });
  }
  if (!targetJid) {
    return res.status(400).json({ error: "Hedef grup veya numara girin." });
  }
  if (!messages.length) {
    return res.status(400).json({ error: "En az bir mesaj satiri girin." });
  }

  const bot = {
    id: "bot_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
    name,
    accountId,
    targetJid,
    targetName,
    messages,
    intervalSec,
    typingMs,
    running: false,
    sentCount: 0,
    errorCount: 0,
    loopCount: 0
  };

  state.bots.unshift(bot);
  saveState();
  addLog("info", "[" + bot.name + "] Eklendi.");

  if (autoStart) {
    startBot(bot.id);
  }

  res.json({ bot: state.bots.find((b) => b.id === bot.id) });
});

app.post("/api/bots/:id/toggle", (req, res) => {
  const bot = state.bots.find((b) => b.id === req.params.id);
  if (!bot) return res.status(404).json({ error: "Bot bulunamadi." });

  if (bot.running) {
    stopBot(bot.id, true);
    addLog("warn", "[" + bot.name + "] Durduruldu.");
  } else {
    startBot(bot.id);
  }

  res.json({ bot: state.bots.find((b) => b.id === bot.id) });
});

app.delete("/api/bots/:id", (req, res) => {
  const idx = state.bots.findIndex((b) => b.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: "Bot bulunamadi." });

  const [removed] = state.bots.splice(idx, 1);
  stopBot(removed.id, false);
  saveState();
  addLog("warn", "[" + removed.name + "] Silindi.");
  res.json({ ok: true });
});

app.delete("/api/logs", (req, res) => {
  state.logs = [];
  saveState();
  res.json({ ok: true });
});

const INDEX_HTML = Buffer.from("PCFET0NUWVBFIGh0bWw+CjxodG1sIGxhbmc9InRyIj4KPGhlYWQ+CiAgPG1ldGEgY2hhcnNldD0iVVRGLTgiIC8+CiAgPG1ldGEgbmFtZT0idmlld3BvcnQiIGNvbnRlbnQ9IndpZHRoPWRldmljZS13aWR0aCwgaW5pdGlhbC1zY2FsZT0xLjAiIC8+CiAgPHRpdGxlPldBIC8vIE5FWFVTIHY0PC90aXRsZT4KICA8c3R5bGU+CiAgICA6cm9vdCB7CiAgICAgIC0tYmc6ICMwMDAwMDA7CiAgICAgIC0tc3VyZmFjZTogIzA5MDkwYjsKICAgICAgLS1zdXJmYWNlMjogIzExMTExNDsKICAgICAgLS1saW5lOiAjMjIyMjI4OwogICAgICAtLWxpbmVTb2Z0OiAjMTYxNjFiOwogICAgICAtLWluazogI2ZmZmZmZjsKICAgICAgLS1zdWI6ICM5YTlhYTY7CiAgICAgIC0tZGltOiAjNjI2MjZkOwogICAgICAtLWxpdmU6ICMxMGI5ODE7CiAgICAgIC0tbGl2ZUJnOiByZ2JhKDE2LCAxODUsIDEyOSwgMC4xMik7CiAgICAgIC0td2FybjogI2Y1OWUwYjsKICAgICAgLS13YXJuQmc6IHJnYmEoMjQ1LCAxNTgsIDExLCAwLjEyKTsKICAgICAgLS1lcnI6ICNlZjQ0NDQ7CiAgICAgIC0tZXJyQmc6IHJnYmEoMjM5LCA2OCwgNjgsIDAuMTQpOwogICAgICAtLW1vbm86ICJKZXRCcmFpbnMgTW9ubyIsICJGaXJhIENvZGUiLCB1aS1tb25vc3BhY2UsIFNGTW9uby1SZWd1bGFyLCBNZW5sbywgbW9ub3NwYWNlOwogICAgICAtLXNhbnM6IEludGVyLCAtYXBwbGUtc3lzdGVtLCBCbGlua01hY1N5c3RlbUZvbnQsICJTZWdvZSBVSSIsIFJvYm90bywgc2Fucy1zZXJpZjsKICAgIH0KCiAgICAqIHsgYm94LXNpemluZzogYm9yZGVyLWJveDsgbWFyZ2luOiAwOyBwYWRkaW5nOiAwOyB9CgogICAgaHRtbCwgYm9keSB7CiAgICAgIGJhY2tncm91bmQ6IHZhcigtLWJnKTsKICAgICAgY29sb3I6IHZhcigtLWluayk7CiAgICAgIGZvbnQtZmFtaWx5OiB2YXIoLS1zYW5zKTsKICAgICAgbWluLWhlaWdodDogMTAwdmg7CiAgICAgIC13ZWJraXQtZm9udC1zbW9vdGhpbmc6IGFudGlhbGlhc2VkOwogICAgfQoKICAgIC5zaGVsbCB7CiAgICAgIG1heC13aWR0aDogOTgwcHg7CiAgICAgIG1hcmdpbjogMCBhdXRvOwogICAgICBwYWRkaW5nOiAxNnB4IDE0cHggNzJweDsKICAgIH0KCiAgICAudG9wYmFyIHsKICAgICAgZGlzcGxheTogZmxleDsKICAgICAgZmxleC13cmFwOiB3cmFwOwogICAgICBhbGlnbi1pdGVtczogY2VudGVyOwogICAgICBqdXN0aWZ5LWNvbnRlbnQ6IHNwYWNlLWJldHdlZW47CiAgICAgIGdhcDogMTJweDsKICAgICAgcGFkZGluZzogMTRweCAxNnB4OwogICAgICBiYWNrZ3JvdW5kOiB2YXIoLS1zdXJmYWNlKTsKICAgICAgYm9yZGVyOiAxcHggc29saWQgdmFyKC0tbGluZSk7CiAgICAgIGJvcmRlci1yYWRpdXM6IDZweDsKICAgICAgbWFyZ2luLWJvdHRvbTogMTRweDsKICAgIH0KCiAgICAuYnJhbmQgewogICAgICBkaXNwbGF5OiBmbGV4OwogICAgICBhbGlnbi1pdGVtczogY2VudGVyOwogICAgICBnYXA6IDEwcHg7CiAgICB9CgogICAgLmJyYW5kLW1hcmsgewogICAgICB3aWR0aDogMTBweDsKICAgICAgaGVpZ2h0OiAxMHB4OwogICAgICBiYWNrZ3JvdW5kOiB2YXIoLS1saXZlKTsKICAgICAgYm94LXNoYWRvdzogMCAwIDEycHggcmdiYSgxNiwgMTg1LCAxMjksIDAuNyk7CiAgICB9CgogICAgLmJyYW5kLXRpdGxlIHsKICAgICAgZm9udC1mYW1pbHk6IHZhcigtLW1vbm8pOwogICAgICBmb250LXNpemU6IDE0cHg7CiAgICAgIGZvbnQtd2VpZ2h0OiA3MDA7CiAgICAgIGxldHRlci1zcGFjaW5nOiAwLjE0ZW07CiAgICAgIHRleHQtdHJhbnNmb3JtOiB1cHBlcmNhc2U7CiAgICB9CgogICAgLmJyYW5kLXRhZyB7CiAgICAgIGZvbnQtZmFtaWx5OiB2YXIoLS1tb25vKTsKICAgICAgZm9udC1zaXplOiAxMXB4OwogICAgICBjb2xvcjogdmFyKC0tZGltKTsKICAgICAgYm9yZGVyLWxlZnQ6IDFweCBzb2xpZCB2YXIoLS1saW5lKTsKICAgICAgcGFkZGluZy1sZWZ0OiAxMHB4OwogICAgfQoKICAgIC5rcGlzIHsKICAgICAgZGlzcGxheTogZmxleDsKICAgICAgZmxleC13cmFwOiB3cmFwOwogICAgICBnYXA6IDE0cHg7CiAgICAgIGZvbnQtZmFtaWx5OiB2YXIoLS1tb25vKTsKICAgICAgZm9udC1zaXplOiAxMXB4OwogICAgfQoKICAgIC5rcGkgewogICAgICBkaXNwbGF5OiBmbGV4OwogICAgICBhbGlnbi1pdGVtczogYmFzZWxpbmU7CiAgICAgIGdhcDogNnB4OwogICAgICBjb2xvcjogdmFyKC0tc3ViKTsKICAgIH0KCiAgICAua3BpIGIgewogICAgICBjb2xvcjogdmFyKC0taW5rKTsKICAgICAgZm9udC1zaXplOiAxNHB4OwogICAgICBmb250LXdlaWdodDogNzAwOwogICAgfQoKICAgIC5rcGkuYWNjZW50IGIgewogICAgICBjb2xvcjogdmFyKC0tbGl2ZSk7CiAgICB9CgogICAgLm5hdiB7CiAgICAgIGRpc3BsYXk6IGdyaWQ7CiAgICAgIGdyaWQtdGVtcGxhdGUtY29sdW1uczogcmVwZWF0KDQsIDFmcik7CiAgICAgIGJvcmRlcjogMXB4IHNvbGlkIHZhcigtLWxpbmUpOwogICAgICBiYWNrZ3JvdW5kOiB2YXIoLS1zdXJmYWNlKTsKICAgICAgYm9yZGVyLXJhZGl1czogNnB4OwogICAgICBvdmVyZmxvdzogaGlkZGVuOwogICAgICBtYXJnaW4tYm90dG9tOiAxNHB4OwogICAgfQoKICAgIC5uYXYtYnRuIHsKICAgICAgYmFja2dyb3VuZDogdHJhbnNwYXJlbnQ7CiAgICAgIGJvcmRlcjogbm9uZTsKICAgICAgYm9yZGVyLXJpZ2h0OiAxcHggc29saWQgdmFyKC0tbGluZSk7CiAgICAgIGNvbG9yOiB2YXIoLS1zdWIpOwogICAgICBmb250LWZhbWlseTogdmFyKC0tbW9ubyk7CiAgICAgIGZvbnQtc2l6ZTogMTJweDsKICAgICAgZm9udC13ZWlnaHQ6IDYwMDsKICAgICAgbGV0dGVyLXNwYWNpbmc6IDAuMDZlbTsKICAgICAgdGV4dC10cmFuc2Zvcm06IHVwcGVyY2FzZTsKICAgICAgcGFkZGluZzogMTJweCA4cHg7CiAgICAgIGN1cnNvcjogcG9pbnRlcjsKICAgICAgdHJhbnNpdGlvbjogYmFja2dyb3VuZCAwLjE1cywgY29sb3IgMC4xNXM7CiAgICB9CgogICAgLm5hdi1idG46bGFzdC1jaGlsZCB7IGJvcmRlci1yaWdodDogbm9uZTsgfQogICAgLm5hdi1idG46aG92ZXIgeyBjb2xvcjogdmFyKC0taW5rKTsgYmFja2dyb3VuZDogdmFyKC0tc3VyZmFjZTIpOyB9CiAgICAubmF2LWJ0bi5hY3RpdmUgeyBiYWNrZ3JvdW5kOiB2YXIoLS1pbmspOyBjb2xvcjogdmFyKC0tYmcpOyB9CgogICAgLmdyaWQtbWFpbiB7CiAgICAgIGRpc3BsYXk6IGdyaWQ7CiAgICAgIGdyaWQtdGVtcGxhdGUtY29sdW1uczogMWZyOwogICAgICBnYXA6IDE0cHg7CiAgICB9CgogICAgQG1lZGlhIChtaW4td2lkdGg6IDc4MHB4KSB7CiAgICAgIC5ncmlkLW1haW4udHdvLWNvbCB7CiAgICAgICAgZ3JpZC10ZW1wbGF0ZS1jb2x1bW5zOiAxLjA1ZnIgMC45NWZyOwogICAgICAgIGFsaWduLWl0ZW1zOiBzdGFydDsKICAgICAgfQogICAgfQoKICAgIC5wYW5lbCB7CiAgICAgIGJhY2tncm91bmQ6IHZhcigtLXN1cmZhY2UpOwogICAgICBib3JkZXI6IDFweCBzb2xpZCB2YXIoLS1saW5lKTsKICAgICAgYm9yZGVyLXJhZGl1czogNnB4OwogICAgICBwYWRkaW5nOiAxNnB4OwogICAgICBtYXJnaW4tYm90dG9tOiAxNHB4OwogICAgfQoKICAgIC5wYW5lbC1oZWFkIHsKICAgICAgZGlzcGxheTogZmxleDsKICAgICAgYWxpZ24taXRlbXM6IGNlbnRlcjsKICAgICAganVzdGlmeS1jb250ZW50OiBzcGFjZS1iZXR3ZWVuOwogICAgICBnYXA6IDhweDsKICAgICAgcGFkZGluZy1ib3R0b206IDEycHg7CiAgICAgIG1hcmdpbi1ib3R0b206IDE0cHg7CiAgICAgIGJvcmRlci1ib3R0b206IDFweCBzb2xpZCB2YXIoLS1saW5lU29mdCk7CiAgICB9CgogICAgLnBhbmVsLXRpdGxlIHsKICAgICAgZm9udC1mYW1pbHk6IHZhcigtLW1vbm8pOwogICAgICBmb250LXNpemU6IDExcHg7CiAgICAgIGZvbnQtd2VpZ2h0OiA3MDA7CiAgICAgIGxldHRlci1zcGFjaW5nOiAwLjEyZW07CiAgICAgIHRleHQtdHJhbnNmb3JtOiB1cHBlcmNhc2U7CiAgICAgIGNvbG9yOiB2YXIoLS1zdWIpOwogICAgfQoKICAgIC5mb3JtLXJvdyB7IG1hcmdpbi1ib3R0b206IDEycHg7IH0KCiAgICAuZm9ybS1yb3cgbGFiZWwgewogICAgICBkaXNwbGF5OiBibG9jazsKICAgICAgZm9udC1mYW1pbHk6IHZhcigtLW1vbm8pOwogICAgICBmb250LXNpemU6IDExcHg7CiAgICAgIGNvbG9yOiB2YXIoLS1zdWIpOwogICAgICBtYXJnaW4tYm90dG9tOiA1cHg7CiAgICAgIHRleHQtdHJhbnNmb3JtOiB1cHBlcmNhc2U7CiAgICAgIGxldHRlci1zcGFjaW5nOiAwLjA1ZW07CiAgICB9CgogICAgLmluLCAuc2VsLCAuYXJlYSB7CiAgICAgIHdpZHRoOiAxMDAlOwogICAgICBiYWNrZ3JvdW5kOiB2YXIoLS1iZyk7CiAgICAgIGJvcmRlcjogMXB4IHNvbGlkIHZhcigtLWxpbmUpOwogICAgICBib3JkZXItcmFkaXVzOiA0cHg7CiAgICAgIGNvbG9yOiB2YXIoLS1pbmspOwogICAgICBwYWRkaW5nOiAxMHB4IDEycHg7CiAgICAgIGZvbnQtc2l6ZTogMTNweDsKICAgICAgb3V0bGluZTogbm9uZTsKICAgIH0KCiAgICAuaW46Zm9jdXMsIC5zZWw6Zm9jdXMsIC5hcmVhOmZvY3VzIHsKICAgICAgYm9yZGVyLWNvbG9yOiB2YXIoLS1pbmspOwogICAgfQoKICAgIC5hcmVhIHsKICAgICAgZm9udC1mYW1pbHk6IHZhcigtLW1vbm8pOwogICAgICBmb250LXNpemU6IDEycHg7CiAgICAgIG1pbi1oZWlnaHQ6IDkycHg7CiAgICAgIHJlc2l6ZTogdmVydGljYWw7CiAgICAgIGxpbmUtaGVpZ2h0OiAxLjU7CiAgICB9CgogICAgLnR3byB7CiAgICAgIGRpc3BsYXk6IGdyaWQ7CiAgICAgIGdyaWQtdGVtcGxhdGUtY29sdW1uczogMWZyIDFmcjsKICAgICAgZ2FwOiAxMHB4OwogICAgfQoKICAgIC5pbmxpbmUtYmFyIHsKICAgICAgZGlzcGxheTogZmxleDsKICAgICAgZ2FwOiA4cHg7CiAgICAgIG1hcmdpbi10b3A6IDdweDsKICAgIH0KCiAgICAuYnRuLXByaW1hcnkgewogICAgICB3aWR0aDogMTAwJTsKICAgICAgYmFja2dyb3VuZDogdmFyKC0taW5rKTsKICAgICAgY29sb3I6IHZhcigtLWJnKTsKICAgICAgYm9yZGVyOiAxcHggc29saWQgdmFyKC0taW5rKTsKICAgICAgYm9yZGVyLXJhZGl1czogNHB4OwogICAgICBwYWRkaW5nOiAxMXB4IDE0cHg7CiAgICAgIGZvbnQtZmFtaWx5OiB2YXIoLS1tb25vKTsKICAgICAgZm9udC1zaXplOiAxMnB4OwogICAgICBmb250LXdlaWdodDogNzAwOwogICAgICBsZXR0ZXItc3BhY2luZzogMC4wOGVtOwogICAgICB0ZXh0LXRyYW5zZm9ybTogdXBwZXJjYXNlOwogICAgICBjdXJzb3I6IHBvaW50ZXI7CiAgICB9CgogICAgLmJ0bi1wcmltYXJ5OmhvdmVyIHsgYmFja2dyb3VuZDogI2U0ZTRlNzsgfQoKICAgIC5idG4tZ2hvc3QgewogICAgICBiYWNrZ3JvdW5kOiB2YXIoLS1zdXJmYWNlMik7CiAgICAgIGNvbG9yOiB2YXIoLS1pbmspOwogICAgICBib3JkZXI6IDFweCBzb2xpZCB2YXIoLS1saW5lKTsKICAgICAgYm9yZGVyLXJhZGl1czogNHB4OwogICAgICBwYWRkaW5nOiA4cHggMTFweDsKICAgICAgZm9udC1mYW1pbHk6IHZhcigtLW1vbm8pOwogICAgICBmb250LXNpemU6IDExcHg7CiAgICAgIGZvbnQtd2VpZ2h0OiA2MDA7CiAgICAgIGN1cnNvcjogcG9pbnRlcjsKICAgICAgd2hpdGUtc3BhY2U6IG5vd3JhcDsKICAgIH0KCiAgICAuYnRuLWdob3N0OmhvdmVyIHsgYm9yZGVyLWNvbG9yOiB2YXIoLS1zdWIpOyB9CgogICAgLmJ0bi1ydW4gewogICAgICBiYWNrZ3JvdW5kOiB2YXIoLS1saXZlQmcpOwogICAgICBjb2xvcjogdmFyKC0tbGl2ZSk7CiAgICAgIGJvcmRlcjogMXB4IHNvbGlkIHJnYmEoMTYsIDE4NSwgMTI5LCAwLjM1KTsKICAgICAgYm9yZGVyLXJhZGl1czogNHB4OwogICAgICBwYWRkaW5nOiA2cHggMTBweDsKICAgICAgZm9udC1mYW1pbHk6IHZhcigtLW1vbm8pOwogICAgICBmb250LXNpemU6IDExcHg7CiAgICAgIGZvbnQtd2VpZ2h0OiA3MDA7CiAgICAgIGN1cnNvcjogcG9pbnRlcjsKICAgIH0KCiAgICAuYnRuLXBhdXNlIHsKICAgICAgYmFja2dyb3VuZDogdmFyKC0td2FybkJnKTsKICAgICAgY29sb3I6IHZhcigtLXdhcm4pOwogICAgICBib3JkZXI6IDFweCBzb2xpZCByZ2JhKDI0NSwgMTU4LCAxMSwgMC4zNSk7CiAgICAgIGJvcmRlci1yYWRpdXM6IDRweDsKICAgICAgcGFkZGluZzogNnB4IDEwcHg7CiAgICAgIGZvbnQtZmFtaWx5OiB2YXIoLS1tb25vKTsKICAgICAgZm9udC1zaXplOiAxMXB4OwogICAgICBmb250LXdlaWdodDogNzAwOwogICAgICBjdXJzb3I6IHBvaW50ZXI7CiAgICB9CgogICAgLmJ0bi1kZWwgewogICAgICBiYWNrZ3JvdW5kOiB2YXIoLS1lcnJCZyk7CiAgICAgIGNvbG9yOiB2YXIoLS1lcnIpOwogICAgICBib3JkZXI6IDFweCBzb2xpZCByZ2JhKDIzOSwgNjgsIDY4LCAwLjM1KTsKICAgICAgYm9yZGVyLXJhZGl1czogNHB4OwogICAgICBwYWRkaW5nOiA2cHggOXB4OwogICAgICBmb250LWZhbWlseTogdmFyKC0tbW9ubyk7CiAgICAgIGZvbnQtc2l6ZTogMTFweDsKICAgICAgZm9udC13ZWlnaHQ6IDcwMDsKICAgICAgY3Vyc29yOiBwb2ludGVyOwogICAgfQoKICAgIC50Ymwtd3JhcCB7CiAgICAgIG1hcmdpbi10b3A6IDhweDsKICAgICAgbWF4LWhlaWdodDogMTgwcHg7CiAgICAgIG92ZXJmbG93LXk6IGF1dG87CiAgICAgIGJvcmRlcjogMXB4IHNvbGlkIHZhcigtLWxpbmUpOwogICAgICBib3JkZXItcmFkaXVzOiA0cHg7CiAgICB9CgogICAgdGFibGUuZ3JpZC10YmwgewogICAgICB3aWR0aDogMTAwJTsKICAgICAgYm9yZGVyLWNvbGxhcHNlOiBjb2xsYXBzZTsKICAgICAgZm9udC1mYW1pbHk6IHZhcigtLW1vbm8pOwogICAgICBmb250LXNpemU6IDEycHg7CiAgICB9CgogICAgdGFibGUuZ3JpZC10YmwgdGggewogICAgICBwb3NpdGlvbjogc3RpY2t5OwogICAgICB0b3A6IDA7CiAgICAgIGJhY2tncm91bmQ6IHZhcigtLXN1cmZhY2UyKTsKICAgICAgY29sb3I6IHZhcigtLXN1Yik7CiAgICAgIHRleHQtYWxpZ246IGxlZnQ7CiAgICAgIHBhZGRpbmc6IDdweCAxMHB4OwogICAgICBib3JkZXItYm90dG9tOiAxcHggc29saWQgdmFyKC0tbGluZSk7CiAgICAgIGZvbnQtc2l6ZTogMTBweDsKICAgICAgbGV0dGVyLXNwYWNpbmc6IDAuMDhlbTsKICAgICAgdGV4dC10cmFuc2Zvcm06IHVwcGVyY2FzZTsKICAgIH0KCiAgICB0YWJsZS5ncmlkLXRibCB0ZCB7CiAgICAgIHBhZGRpbmc6IDdweCAxMHB4OwogICAgICBib3JkZXItYm90dG9tOiAxcHggc29saWQgdmFyKC0tbGluZVNvZnQpOwogICAgICBjb2xvcjogdmFyKC0taW5rKTsKICAgICAgd29yZC1icmVhazogYnJlYWstd29yZDsKICAgIH0KCiAgICB0YWJsZS5ncmlkLXRibCB0ZDpmaXJzdC1jaGlsZCB7CiAgICAgIHdpZHRoOiA0MnB4OwogICAgICBjb2xvcjogdmFyKC0tZGltKTsKICAgIH0KCiAgICAuZW50cnkgewogICAgICBiYWNrZ3JvdW5kOiB2YXIoLS1iZyk7CiAgICAgIGJvcmRlcjogMXB4IHNvbGlkIHZhcigtLWxpbmUpOwogICAgICBib3JkZXItcmFkaXVzOiA0cHg7CiAgICAgIHBhZGRpbmc6IDEycHg7CiAgICAgIG1hcmdpbi1ib3R0b206IDEwcHg7CiAgICB9CgogICAgLmVudHJ5Omxhc3QtY2hpbGQgeyBtYXJnaW4tYm90dG9tOiAwOyB9CgogICAgLmVudHJ5LXRvcCB7CiAgICAgIGRpc3BsYXk6IGZsZXg7CiAgICAgIGFsaWduLWl0ZW1zOiBjZW50ZXI7CiAgICAgIGp1c3RpZnktY29udGVudDogc3BhY2UtYmV0d2VlbjsKICAgICAgZ2FwOiA4cHg7CiAgICAgIG1hcmdpbi1ib3R0b206IDZweDsKICAgICAgZmxleC13cmFwOiB3cmFwOwogICAgfQoKICAgIC5lbnRyeS1uYW1lIHsKICAgICAgZGlzcGxheTogZmxleDsKICAgICAgYWxpZ24taXRlbXM6IGNlbnRlcjsKICAgICAgZ2FwOiA4cHg7CiAgICAgIGZvbnQtc2l6ZTogMTRweDsKICAgICAgZm9udC13ZWlnaHQ6IDYwMDsKICAgICAgZmxleC13cmFwOiB3cmFwOwogICAgfQoKICAgIC5sZWQgewogICAgICB3aWR0aDogN3B4OwogICAgICBoZWlnaHQ6IDdweDsKICAgICAgYm9yZGVyLXJhZGl1czogMXB4OwogICAgICBkaXNwbGF5OiBpbmxpbmUtYmxvY2s7CiAgICB9CgogICAgLmxlZC5saXZlIHsgYmFja2dyb3VuZDogdmFyKC0tbGl2ZSk7IGJveC1zaGFkb3c6IDAgMCA4cHggdmFyKC0tbGl2ZSk7IH0KICAgIC5sZWQuaWRsZSB7IGJhY2tncm91bmQ6IHZhcigtLWRpbSk7IH0KCiAgICAuZW50cnktc3ViIHsKICAgICAgZm9udC1mYW1pbHk6IHZhcigtLW1vbm8pOwogICAgICBmb250LXNpemU6IDExcHg7CiAgICAgIGNvbG9yOiB2YXIoLS1zdWIpOwogICAgICBtYXJnaW4tYm90dG9tOiA4cHg7CiAgICAgIHdvcmQtYnJlYWs6IGJyZWFrLXdvcmQ7CiAgICB9CgogICAgLmVudHJ5LWZvb3QgewogICAgICBkaXNwbGF5OiBmbGV4OwogICAgICBmbGV4LXdyYXA6IHdyYXA7CiAgICAgIGdhcDogMTRweDsKICAgICAgZm9udC1mYW1pbHk6IHZhcigtLW1vbm8pOwogICAgICBmb250LXNpemU6IDExcHg7CiAgICAgIGNvbG9yOiB2YXIoLS1kaW0pOwogICAgICBwYWRkaW5nLXRvcDogOHB4OwogICAgICBib3JkZXItdG9wOiAxcHggc29saWQgdmFyKC0tbGluZVNvZnQpOwogICAgfQoKICAgIC5lbnRyeS1mb290IHN0cm9uZyB7IGNvbG9yOiB2YXIoLS1pbmspOyB9CgogICAgLnBhaXItYm94IHsKICAgICAgbWFyZ2luOiA4cHggMDsKICAgICAgcGFkZGluZzogMTFweDsKICAgICAgYmFja2dyb3VuZDogdmFyKC0tc3VyZmFjZSk7CiAgICAgIGJvcmRlcjogMXB4IHNvbGlkIHZhcigtLWxpdmUpOwogICAgICBib3JkZXItcmFkaXVzOiA0cHg7CiAgICAgIGZvbnQtZmFtaWx5OiB2YXIoLS1tb25vKTsKICAgICAgZm9udC1zaXplOiAyMXB4OwogICAgICBmb250LXdlaWdodDogNzAwOwogICAgICBsZXR0ZXItc3BhY2luZzogMC4yNGVtOwogICAgICB0ZXh0LWFsaWduOiBjZW50ZXI7CiAgICAgIGNvbG9yOiB2YXIoLS1pbmspOwogICAgICB1c2VyLXNlbGVjdDogYWxsOwogICAgfQoKICAgIC5xci1ib3ggewogICAgICBtYXJnaW46IDhweCAwOwogICAgICBwYWRkaW5nOiAxMHB4OwogICAgICBiYWNrZ3JvdW5kOiAjZmZmZmZmOwogICAgICBib3JkZXItcmFkaXVzOiA0cHg7CiAgICAgIGRpc3BsYXk6IGZsZXg7CiAgICAgIGZsZXgtZGlyZWN0aW9uOiBjb2x1bW47CiAgICAgIGFsaWduLWl0ZW1zOiBjZW50ZXI7CiAgICAgIGdhcDogNnB4OwogICAgfQoKICAgIC5xci1ib3ggaW1nIHsKICAgICAgd2lkdGg6IDE3NnB4OwogICAgICBoZWlnaHQ6IDE3NnB4OwogICAgICBkaXNwbGF5OiBibG9jazsKICAgIH0KCiAgICAucXItY2FwIHsKICAgICAgZm9udC1mYW1pbHk6IHZhcigtLW1vbm8pOwogICAgICBmb250LXNpemU6IDEwcHg7CiAgICAgIGNvbG9yOiAjMDAwMDAwOwogICAgICBmb250LXdlaWdodDogNzAwOwogICAgfQoKICAgIC5iYWRnZSB7CiAgICAgIGZvbnQtZmFtaWx5OiB2YXIoLS1tb25vKTsKICAgICAgZm9udC1zaXplOiAxMHB4OwogICAgICBwYWRkaW5nOiAycHggN3B4OwogICAgICBib3JkZXItcmFkaXVzOiAzcHg7CiAgICAgIHRleHQtdHJhbnNmb3JtOiB1cHBlcmNhc2U7CiAgICAgIGxldHRlci1zcGFjaW5nOiAwLjA1ZW07CiAgICB9CgogICAgLmJhZGdlLmJhZ2xpIHsgYmFja2dyb3VuZDogdmFyKC0tbGl2ZUJnKTsgY29sb3I6IHZhcigtLWxpdmUpOyBib3JkZXI6IDFweCBzb2xpZCByZ2JhKDE2LCAxODUsIDEyOSwgMC4zKTsgfQogICAgLmJhZGdlLmtvZF9iZWtsZW5peW9yLCAuYmFkZ2Uua29kX2lzdGVuaXlvciwgLmJhZGdlLnFyX2hhemlyLCAuYmFkZ2UuYmFnbGFuaXlvciB7IGJhY2tncm91bmQ6IHZhcigtLXN1cmZhY2UyKTsgY29sb3I6IHZhcigtLWluayk7IGJvcmRlcjogMXB4IHNvbGlkIHZhcigtLWxpbmUpOyB9CiAgICAuYmFkZ2UuaGF0YSwgLmJhZGdlLmNpa2lzX3lhcGlsZGksIC5iYWRnZS5iYWdsYW50aV9rZXNpbGRpLCAuYmFkZ2UuZXNsZXNtZWRpIHsgYmFja2dyb3VuZDogdmFyKC0tZXJyQmcpOyBjb2xvcjogdmFyKC0tZXJyKTsgYm9yZGVyOiAxcHggc29saWQgcmdiYSgyMzksIDY4LCA2OCwgMC4zKTsgfQoKICAgIC5jaGVjay1saW5lIHsKICAgICAgZGlzcGxheTogZmxleDsKICAgICAgYWxpZ24taXRlbXM6IGNlbnRlcjsKICAgICAgZ2FwOiA4cHg7CiAgICAgIGZvbnQtc2l6ZTogMTJweDsKICAgICAgY29sb3I6IHZhcigtLXN1Yik7CiAgICAgIG1hcmdpbi1ib3R0b206IDEycHg7CiAgICB9CgogICAgLmxvZy1pdGVtIHsKICAgICAgZm9udC1mYW1pbHk6IHZhcigtLW1vbm8pOwogICAgICBmb250LXNpemU6IDExcHg7CiAgICAgIHBhZGRpbmc6IDdweCAwOwogICAgICBib3JkZXItYm90dG9tOiAxcHggc29saWQgdmFyKC0tbGluZVNvZnQpOwogICAgICBjb2xvcjogdmFyKC0tc3ViKTsKICAgICAgd29yZC1icmVhazogYnJlYWstd29yZDsKICAgIH0KCiAgICAubG9nLWl0ZW0gc3BhbiB7IGNvbG9yOiB2YXIoLS1kaW0pOyBtYXJnaW4tcmlnaHQ6IDZweDsgfQoKICAgIC5lbXB0eSB7CiAgICAgIGZvbnQtZmFtaWx5OiB2YXIoLS1tb25vKTsKICAgICAgZm9udC1zaXplOiAxMnB4OwogICAgICBjb2xvcjogdmFyKC0tZGltKTsKICAgICAgcGFkZGluZzogOHB4IDA7CiAgICB9CgogICAgLm5vdGljZSB7CiAgICAgIHBvc2l0aW9uOiBmaXhlZDsKICAgICAgcmlnaHQ6IDE0cHg7CiAgICAgIGJvdHRvbTogMTRweDsKICAgICAgYmFja2dyb3VuZDogdmFyKC0taW5rKTsKICAgICAgY29sb3I6IHZhcigtLWJnKTsKICAgICAgZm9udC1mYW1pbHk6IHZhcigtLW1vbm8pOwogICAgICBmb250LXNpemU6IDEycHg7CiAgICAgIGZvbnQtd2VpZ2h0OiA3MDA7CiAgICAgIHBhZGRpbmc6IDEwcHggMTRweDsKICAgICAgYm9yZGVyLXJhZGl1czogNHB4OwogICAgICBkaXNwbGF5OiBub25lOwogICAgICB6LWluZGV4OiA5MDsKICAgIH0KCiAgICAub2ZmIHsgZGlzcGxheTogbm9uZSAhaW1wb3J0YW50OyB9CiAgPC9zdHlsZT4KPC9oZWFkPgo8Ym9keT4KICA8ZGl2IGNsYXNzPSJzaGVsbCI+CiAgICA8aGVhZGVyIGNsYXNzPSJ0b3BiYXIiPgogICAgICA8ZGl2IGNsYXNzPSJicmFuZCI+CiAgICAgICAgPHNwYW4gY2xhc3M9ImJyYW5kLW1hcmsiPjwvc3Bhbj4KICAgICAgICA8c3BhbiBjbGFzcz0iYnJhbmQtdGl0bGUiPldBIC8vIE5FWFVTPC9zcGFuPgogICAgICAgIDxzcGFuIGNsYXNzPSJicmFuZC10YWciPlBBSVIgKyBRUiArIE9UVVJVTTwvc3Bhbj4KICAgICAgPC9kaXY+CiAgICAgIDxkaXYgY2xhc3M9ImtwaXMiPgogICAgICAgIDxkaXYgY2xhc3M9ImtwaSI+SEVTQVAgPGIgaWQ9Im1BY2MiPjA8L2I+PC9kaXY+CiAgICAgICAgPGRpdiBjbGFzcz0ia3BpIj5CT1QgPGIgaWQ9Im1Cb3QiPjA8L2I+PC9kaXY+CiAgICAgICAgPGRpdiBjbGFzcz0ia3BpIGFjY2VudCI+QUtUxLBGIDxiIGlkPSJtQWN0Ij4wPC9iPjwvZGl2PgogICAgICAgIDxkaXYgY2xhc3M9ImtwaSI+RFVSQU4gPGIgaWQ9Im1TdG9wIj4wPC9iPjwvZGl2PgogICAgICAgIDxkaXYgY2xhc3M9ImtwaSI+R8OWTkRFUsSwIDxiIGlkPSJoZXJvU2VudCI+MDwvYj48L2Rpdj4KICAgICAgPC9kaXY+CiAgICA8L2hlYWRlcj4KCiAgICA8bmF2IGNsYXNzPSJuYXYiPgogICAgICA8YnV0dG9uIHR5cGU9ImJ1dHRvbiIgY2xhc3M9Im5hdi1idG4gYWN0aXZlIiBpZD0idEJvdCIgb25jbGljaz0ic2V0VGFiKCdib3RzJykiPkJvdGxhcjwvYnV0dG9uPgogICAgICA8YnV0dG9uIHR5cGU9ImJ1dHRvbiIgY2xhc3M9Im5hdi1idG4iIGlkPSJ0QWNjIiBvbmNsaWNrPSJzZXRUYWIoJ2FjY291bnRzJykiPkhlc2FwbGFyPC9idXR0b24+CiAgICAgIDxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0ibmF2LWJ0biIgaWQ9InRMb2ciIG9uY2xpY2s9InNldFRhYignbG9ncycpIj5Mb2dsYXI8L2J1dHRvbj4KICAgICAgPGJ1dHRvbiB0eXBlPSJidXR0b24iIGNsYXNzPSJuYXYtYnRuIiBvbmNsaWNrPSJzeW5jKHRydWUpIj5TZW5rcm9uaXplPC9idXR0b24+CiAgICA8L25hdj4KCiAgICA8c2VjdGlvbiBpZD0ic2VjQm90cyI+CiAgICAgIDxkaXYgY2xhc3M9ImdyaWQtbWFpbiB0d28tY29sIj4KICAgICAgICA8ZGl2IGNsYXNzPSJwYW5lbCI+CiAgICAgICAgICA8ZGl2IGNsYXNzPSJwYW5lbC1oZWFkIj4KICAgICAgICAgICAgPHNwYW4gY2xhc3M9InBhbmVsLXRpdGxlIj5ZZW5pIEJvdCBUYW7EsW1sYTwvc3Bhbj4KICAgICAgICAgICAgPHNwYW4gY2xhc3M9ImJyYW5kLXRhZyIgc3R5bGU9ImJvcmRlcjpub25lO3BhZGRpbmc6MDsiPsOHb2tsdSBHcnVwPC9zcGFuPgogICAgICAgICAgPC9kaXY+CgogICAgICAgICAgPGRpdiBjbGFzcz0iZm9ybS1yb3ciPgogICAgICAgICAgICA8bGFiZWw+Qm90IEV0aWtldGk8L2xhYmVsPgogICAgICAgICAgICA8aW5wdXQgY2xhc3M9ImluIiBpZD0iYk5hbWUiIHBsYWNlaG9sZGVyPSLDlnJuOiBHcnVwIEEgWWF5xLFuIiAvPgogICAgICAgICAgPC9kaXY+CgogICAgICAgICAgPGRpdiBjbGFzcz0iZm9ybS1yb3ciPgogICAgICAgICAgICA8bGFiZWw+QmHEn2zEsSBIZXNhcDwvbGFiZWw+CiAgICAgICAgICAgIDxzZWxlY3QgY2xhc3M9InNlbCIgaWQ9ImJBY2MiIG9uY2hhbmdlPSJyZW5kZXJHcm91cHMoKSI+PC9zZWxlY3Q+CiAgICAgICAgICA8L2Rpdj4KCiAgICAgICAgICA8ZGl2IGNsYXNzPSJmb3JtLXJvdyI+CiAgICAgICAgICAgIDxsYWJlbD5IZWRlZiBHcnVwIEpJRCAvIE51bWFyYTwvbGFiZWw+CiAgICAgICAgICAgIDxpbnB1dCBjbGFzcz0iaW4iIGlkPSJiVGFyZ2V0IiBwbGFjZWhvbGRlcj0iMTIwMzYzMC4uLkBnLnVzIiBvbmlucHV0PSJkZWxldGUgdGhpcy5kYXRhc2V0LnN1YmplY3QiIC8+CiAgICAgICAgICAgIDxkaXYgY2xhc3M9ImlubGluZS1iYXIiPgogICAgICAgICAgICAgIDxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0iYnRuLWdob3N0IiBvbmNsaWNrPSJmZXRjaEdyb3VwcygpIj5HcnVwbGFyxLEgw4dlazwvYnV0dG9uPgogICAgICAgICAgICAgIDxzZWxlY3QgY2xhc3M9InNlbCIgaWQ9ImJHcm91cFNlbCIgb25jaGFuZ2U9InBpY2tHcm91cCgpIj4KICAgICAgICAgICAgICAgIDxvcHRpb24gdmFsdWU9IiI+w4dla2lsZW4gZ3J1cGxhci4uLjwvb3B0aW9uPgogICAgICAgICAgICAgIDwvc2VsZWN0PgogICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgIDwvZGl2PgoKICAgICAgICAgIDxkaXYgY2xhc3M9ImZvcm0tcm93Ij4KICAgICAgICAgICAgPGxhYmVsPk1lc2FqIFRhYmxvc3UgKEhlciBzYXTEsXIgYmlyIG1lc2FqKTwvbGFiZWw+CiAgICAgICAgICAgIDx0ZXh0YXJlYSBjbGFzcz0iYXJlYSIgaWQ9ImJNc2dzIiBwbGFjZWhvbGRlcj0iU2F0xLFyIDEgbWVzYWomIzEwO1NhdMSxciAyIG1lc2FqJiMxMDtTYXTEsXIgMyBtZXNhaiIgb25pbnB1dD0icHJldmlld1RhYmxlKCkiPjwvdGV4dGFyZWE+CiAgICAgICAgICAgIDxkaXYgY2xhc3M9InRibC13cmFwIG9mZiIgaWQ9Im1zZ1ByZXZpZXdXcmFwIj4KICAgICAgICAgICAgICA8dGFibGUgY2xhc3M9ImdyaWQtdGJsIiBpZD0ibXNnUHJldmlldyI+PC90YWJsZT4KICAgICAgICAgICAgPC9kaXY+CiAgICAgICAgICA8L2Rpdj4KCiAgICAgICAgICA8ZGl2IGNsYXNzPSJ0d28iPgogICAgICAgICAgICA8ZGl2IGNsYXNzPSJmb3JtLXJvdyI+CiAgICAgICAgICAgICAgPGxhYmVsPkFyYWzEsWsgKFNuKTwvbGFiZWw+CiAgICAgICAgICAgICAgPGlucHV0IGNsYXNzPSJpbiIgaWQ9ImJTZWMiIHR5cGU9Im51bWJlciIgc3RlcD0iMC41IiBtaW49IjAuNSIgdmFsdWU9IjIiIC8+CiAgICAgICAgICAgIDwvZGl2PgogICAgICAgICAgICA8ZGl2IGNsYXNzPSJmb3JtLXJvdyI+CiAgICAgICAgICAgICAgPGxhYmVsPllhesSxeW9yIChtcyk8L2xhYmVsPgogICAgICAgICAgICAgIDxpbnB1dCBjbGFzcz0iaW4iIGlkPSJiVHlwaW5nIiB0eXBlPSJudW1iZXIiIG1pbj0iMCIgdmFsdWU9IjEwMDAiIC8+CiAgICAgICAgICAgIDwvZGl2PgogICAgICAgICAgPC9kaXY+CgogICAgICAgICAgPGxhYmVsIGNsYXNzPSJjaGVjay1saW5lIj4KICAgICAgICAgICAgPGlucHV0IHR5cGU9ImNoZWNrYm94IiBpZD0iYkF1dG8iIGNoZWNrZWQgLz4KICAgICAgICAgICAgPHNwYW4+T2x1xZ90dXJ1bHVuY2Egc29uc3V6IGTDtm5nw7x5w7wgYmHFn2xhdDwvc3Bhbj4KICAgICAgICAgIDwvbGFiZWw+CgogICAgICAgICAgPGJ1dHRvbiB0eXBlPSJidXR0b24iIGNsYXNzPSJidG4tcHJpbWFyeSIgb25jbGljaz0iYWRkQm90KCkiPkJvdHUgS2F5ZGV0PC9idXR0b24+CiAgICAgICAgPC9kaXY+CgogICAgICAgIDxkaXYgY2xhc3M9InBhbmVsIj4KICAgICAgICAgIDxkaXYgY2xhc3M9InBhbmVsLWhlYWQiPgogICAgICAgICAgICA8c3BhbiBjbGFzcz0icGFuZWwtdGl0bGUiPkFrdGlmICZhbXA7IER1cmFuIEJvdGxhcjwvc3Bhbj4KICAgICAgICAgICAgPHNwYW4gY2xhc3M9ImJyYW5kLXRhZyIgc3R5bGU9ImJvcmRlcjpub25lO3BhZGRpbmc6MDsiIGlkPSJib3RDb3VudGVyQmFkZ2UiPjA8L3NwYW4+CiAgICAgICAgICA8L2Rpdj4KICAgICAgICAgIDxkaXYgaWQ9ImJvdExpc3QiPjwvZGl2PgogICAgICAgIDwvZGl2PgogICAgICA8L2Rpdj4KICAgIDwvc2VjdGlvbj4KCiAgICA8c2VjdGlvbiBpZD0ic2VjQWNjb3VudHMiIGNsYXNzPSJvZmYiPgogICAgICA8ZGl2IGNsYXNzPSJncmlkLW1haW4gdHdvLWNvbCI+CiAgICAgICAgPGRpdj4KICAgICAgICAgIDxkaXYgY2xhc3M9InBhbmVsIj4KICAgICAgICAgICAgPGRpdiBjbGFzcz0icGFuZWwtaGVhZCI+CiAgICAgICAgICAgICAgPHNwYW4gY2xhc3M9InBhbmVsLXRpdGxlIj4xLiBUZWxlZm9uIGlsZSBQYWlyaW5nIEtvZHU8L3NwYW4+CiAgICAgICAgICAgICAgPHNwYW4gY2xhc3M9ImJyYW5kLXRhZyIgc3R5bGU9ImJvcmRlcjpub25lO3BhZGRpbmc6MDsiPjggSGFuZWxpIEtvZDwvc3Bhbj4KICAgICAgICAgICAgPC9kaXY+CiAgICAgICAgICAgIDxkaXYgY2xhc3M9ImZvcm0tcm93Ij4KICAgICAgICAgICAgICA8bGFiZWw+SGVzYXAgQWTEsTwvbGFiZWw+CiAgICAgICAgICAgICAgPGlucHV0IGNsYXNzPSJpbiIgaWQ9ImFMYWJlbCIgcGxhY2Vob2xkZXI9IsOWcm46IEhhdCAwMSIgLz4KICAgICAgICAgICAgPC9kaXY+CiAgICAgICAgICAgIDxkaXYgY2xhc3M9ImZvcm0tcm93Ij4KICAgICAgICAgICAgICA8bGFiZWw+VGVsZWZvbiAow5xsa2Uga29kdXlsYSwgMCBvbG1hZGFuKTwvbGFiZWw+CiAgICAgICAgICAgICAgPGlucHV0IGNsYXNzPSJpbiIgaWQ9ImFQaG9uZSIgcGxhY2Vob2xkZXI9IjkwNTU1MTIzNDU2NyIgLz4KICAgICAgICAgICAgPC9kaXY+CiAgICAgICAgICAgIDxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0iYnRuLXByaW1hcnkiIG9uY2xpY2s9ImFkZEFjY291bnRQYWlyKCkiPlBhaXJpbmcgS29kdSDDnHJldDwvYnV0dG9uPgogICAgICAgICAgPC9kaXY+CgogICAgICAgICAgPGRpdiBjbGFzcz0icGFuZWwiPgogICAgICAgICAgICA8ZGl2IGNsYXNzPSJwYW5lbC1oZWFkIj4KICAgICAgICAgICAgICA8c3BhbiBjbGFzcz0icGFuZWwtdGl0bGUiPjIuIFFSIEtvZCBpbGUgR2lyacWfPC9zcGFuPgogICAgICAgICAgICAgIDxzcGFuIGNsYXNzPSJicmFuZC10YWciIHN0eWxlPSJib3JkZXI6bm9uZTtwYWRkaW5nOjA7Ij5BbHRlcm5hdGlmPC9zcGFuPgogICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgPGRpdiBjbGFzcz0iZm9ybS1yb3ciPgogICAgICAgICAgICAgIDxsYWJlbD5RUiBIZXNhcCBBZMSxPC9sYWJlbD4KICAgICAgICAgICAgICA8aW5wdXQgY2xhc3M9ImluIiBpZD0icXJMYWJlbCIgcGxhY2Vob2xkZXI9IsOWcm46IFFSIEhhdCAwMiIgLz4KICAgICAgICAgICAgPC9kaXY+CiAgICAgICAgICAgIDxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0iYnRuLWdob3N0IiBzdHlsZT0id2lkdGg6MTAwJTtwYWRkaW5nOjEwcHg7IiBvbmNsaWNrPSJhZGRBY2NvdW50UXIoKSI+UVIgS29kIEHDpyB2ZSBCYcSfbGE8L2J1dHRvbj4KICAgICAgICAgIDwvZGl2PgoKICAgICAgICAgIDxkaXYgY2xhc3M9InBhbmVsIj4KICAgICAgICAgICAgPGRpdiBjbGFzcz0icGFuZWwtaGVhZCI+CiAgICAgICAgICAgICAgPHNwYW4gY2xhc3M9InBhbmVsLXRpdGxlIj4zLiBIYXrEsXIgT3R1cnVtIChjcmVkcy5qc29uKSBZw7xrbGU8L3NwYW4+CiAgICAgICAgICAgICAgPHNwYW4gY2xhc3M9ImJyYW5kLXRhZyIgc3R5bGU9ImJvcmRlcjpub25lO3BhZGRpbmc6MDsiPkFuxLFuZGEgR2lyacWfPC9zcGFuPgogICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgPGRpdiBjbGFzcz0iZm9ybS1yb3ciPgogICAgICAgICAgICAgIDxsYWJlbD5IZXNhcCBBZMSxPC9sYWJlbD4KICAgICAgICAgICAgICA8aW5wdXQgY2xhc3M9ImluIiBpZD0iaW1wTGFiZWwiIHBsYWNlaG9sZGVyPSLDlnJuOiBZZWRlayBIZXNhcCIgLz4KICAgICAgICAgICAgPC9kaXY+CiAgICAgICAgICAgIDxkaXYgY2xhc3M9ImZvcm0tcm93Ij4KICAgICAgICAgICAgICA8bGFiZWw+Y3JlZHMuanNvbiB2ZXlhIE90dXJ1bSBKU09OIMSww6dlcmnEn2k8L2xhYmVsPgogICAgICAgICAgICAgIDx0ZXh0YXJlYSBjbGFzcz0iYXJlYSIgaWQ9ImltcEpzb24iIHBsYWNlaG9sZGVyPSd7Im5vaXNlS2V5IjouLi59Jz48L3RleHRhcmVhPgogICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgPGJ1dHRvbiB0eXBlPSJidXR0b24iIGNsYXNzPSJidG4tZ2hvc3QiIHN0eWxlPSJ3aWR0aDoxMDAlO3BhZGRpbmc6MTBweDsiIG9uY2xpY2s9ImltcG9ydENyZWRzKCkiPk90dXJ1bXUgxLDDp2UgQWt0YXIgdmUgQmHEn2xhPC9idXR0b24+CiAgICAgICAgICA8L2Rpdj4KICAgICAgICA8L2Rpdj4KCiAgICAgICAgPGRpdiBjbGFzcz0icGFuZWwiPgogICAgICAgICAgPGRpdiBjbGFzcz0icGFuZWwtaGVhZCI+CiAgICAgICAgICAgIDxzcGFuIGNsYXNzPSJwYW5lbC10aXRsZSI+RcWfbGXFn21pxZ8gSGVzYXBsYXI8L3NwYW4+CiAgICAgICAgICA8L2Rpdj4KICAgICAgICAgIDxkaXYgaWQ9ImFjY0xpc3QiPjwvZGl2PgogICAgICAgIDwvZGl2PgogICAgICA8L2Rpdj4KICAgIDwvc2VjdGlvbj4KCiAgICA8c2VjdGlvbiBpZD0ic2VjTG9ncyIgY2xhc3M9Im9mZiI+CiAgICAgIDxkaXYgY2xhc3M9InBhbmVsIj4KICAgICAgICA8ZGl2IGNsYXNzPSJwYW5lbC1oZWFkIj4KICAgICAgICAgIDxzcGFuIGNsYXNzPSJwYW5lbC10aXRsZSI+U2lzdGVtIEfDvG5sw7zEn8O8PC9zcGFuPgogICAgICAgICAgPGJ1dHRvbiB0eXBlPSJidXR0b24iIGNsYXNzPSJidG4tZ2hvc3QiIG9uY2xpY2s9ImNsZWFyTG9ncygpIj5UZW1pemxlPC9idXR0b24+CiAgICAgICAgPC9kaXY+CiAgICAgICAgPGRpdiBpZD0ibG9nTGlzdCI+PC9kaXY+CiAgICAgIDwvZGl2PgogICAgPC9zZWN0aW9uPgogIDwvZGl2PgoKICA8ZGl2IGNsYXNzPSJub3RpY2UiIGlkPSJub3RpY2UiPjwvZGl2PgoKICA8c2NyaXB0PgogICAgbGV0IFMgPSB7IGFjY291bnRzOiBbXSwgYm90czogW10sIGxvZ3M6IFtdLCB0b3RhbFNlbnQ6IDAgfTsKICAgIGxldCBncm91cENhY2hlID0ge307CgogICAgZnVuY3Rpb24gbm90aWNlKG0pIHsKICAgICAgY29uc3QgZWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgibm90aWNlIik7CiAgICAgIGVsLnRleHRDb250ZW50ID0gbTsKICAgICAgZWwuc3R5bGUuZGlzcGxheSA9ICJibG9jayI7CiAgICAgIGNsZWFyVGltZW91dCh3aW5kb3cuX250KTsKICAgICAgd2luZG93Ll9udCA9IHNldFRpbWVvdXQoKCkgPT4geyBlbC5zdHlsZS5kaXNwbGF5ID0gIm5vbmUiOyB9LCAyNjAwKTsKICAgIH0KCiAgICBmdW5jdGlvbiBlc2MocykgewogICAgICByZXR1cm4gU3RyaW5nKHMgfHwgIiIpCiAgICAgICAgLnJlcGxhY2UoLyYvZywgIiZhbXA7IikKICAgICAgICAucmVwbGFjZSgvPC9nLCAiJmx0OyIpCiAgICAgICAgLnJlcGxhY2UoLz4vZywgIiZndDsiKQogICAgICAgIC5yZXBsYWNlKC8iL2csICImcXVvdDsiKTsKICAgIH0KCiAgICBmdW5jdGlvbiBmbXQobikgewogICAgICByZXR1cm4gTnVtYmVyKG4gfHwgMCkudG9Mb2NhbGVTdHJpbmcoInRyLVRSIik7CiAgICB9CgogICAgZnVuY3Rpb24gc2V0VGFiKHQpIHsKICAgICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoInNlY0JvdHMiKS5jbGFzc0xpc3QudG9nZ2xlKCJvZmYiLCB0ICE9PSAiYm90cyIpOwogICAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgic2VjQWNjb3VudHMiKS5jbGFzc0xpc3QudG9nZ2xlKCJvZmYiLCB0ICE9PSAiYWNjb3VudHMiKTsKICAgICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoInNlY0xvZ3MiKS5jbGFzc0xpc3QudG9nZ2xlKCJvZmYiLCB0ICE9PSAibG9ncyIpOwogICAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgidEJvdCIpLmNsYXNzTGlzdC50b2dnbGUoImFjdGl2ZSIsIHQgPT09ICJib3RzIik7CiAgICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJ0QWNjIikuY2xhc3NMaXN0LnRvZ2dsZSgiYWN0aXZlIiwgdCA9PT0gImFjY291bnRzIik7CiAgICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJ0TG9nIikuY2xhc3NMaXN0LnRvZ2dsZSgiYWN0aXZlIiwgdCA9PT0gImxvZ3MiKTsKICAgIH0KCiAgICBmdW5jdGlvbiBwcmV2aWV3VGFibGUoKSB7CiAgICAgIGNvbnN0IGxpbmVzID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoImJNc2dzIikudmFsdWUKICAgICAgICAuc3BsaXQoL1xyP1xuLykKICAgICAgICAubWFwKHggPT4geC50cmltKCkpCiAgICAgICAgLmZpbHRlcihCb29sZWFuKTsKICAgICAgY29uc3Qgd3JhcCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJtc2dQcmV2aWV3V3JhcCIpOwogICAgICBjb25zdCB0YmwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgibXNnUHJldmlldyIpOwogICAgICBpZiAoIWxpbmVzLmxlbmd0aCkgewogICAgICAgIHdyYXAuY2xhc3NMaXN0LmFkZCgib2ZmIik7CiAgICAgICAgdGJsLmlubmVySFRNTCA9ICIiOwogICAgICAgIHJldHVybjsKICAgICAgfQogICAgICB3cmFwLmNsYXNzTGlzdC5yZW1vdmUoIm9mZiIpOwogICAgICB0YmwuaW5uZXJIVE1MID0KICAgICAgICAiPHRoZWFkPjx0cj48dGg+IzwvdGg+PHRoPk1lc2FqIFNhdMSxcsSxPC90aD48L3RyPjwvdGhlYWQ+PHRib2R5PiIgKwogICAgICAgIGxpbmVzLm1hcCgobSwgaSkgPT4gIjx0cj48dGQ+IiArIChpICsgMSkgKyAiPC90ZD48dGQ+IiArIGVzYyhtKSArICI8L3RkPjwvdHI+Iikuam9pbigiIikgKwogICAgICAgICI8L3Rib2R5PiI7CiAgICB9CgogICAgZnVuY3Rpb24gcmVuZGVyR3JvdXBzKCkgewogICAgICBjb25zdCBpZCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJiQWNjIikudmFsdWU7CiAgICAgIGNvbnN0IHNlbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJiR3JvdXBTZWwiKTsKICAgICAgY29uc3QgbGlzdCA9IGdyb3VwQ2FjaGVbaWRdIHx8IFtdOwogICAgICBzZWwuaW5uZXJIVE1MID0gJzxvcHRpb24gdmFsdWU9IiI+w4dla2lsZW4gZ3J1cGxhci4uLjwvb3B0aW9uPic7CiAgICAgIGxpc3QuZm9yRWFjaChnID0+IHsKICAgICAgICBjb25zdCBvID0gZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgib3B0aW9uIik7CiAgICAgICAgby52YWx1ZSA9IGcuaWQ7CiAgICAgICAgby5kYXRhc2V0LnN1YmplY3QgPSBnLnN1YmplY3Q7CiAgICAgICAgby50ZXh0Q29udGVudCA9IGcuc3ViamVjdCArICIgKCIgKyBnLnNpemUgKyAiKSI7CiAgICAgICAgc2VsLmFwcGVuZENoaWxkKG8pOwogICAgICB9KTsKICAgIH0KCiAgICBmdW5jdGlvbiBwaWNrR3JvdXAoKSB7CiAgICAgIGNvbnN0IHNlbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJiR3JvdXBTZWwiKTsKICAgICAgY29uc3QgbyA9IHNlbC5vcHRpb25zW3NlbC5zZWxlY3RlZEluZGV4XTsKICAgICAgaWYgKCFvIHx8ICFvLnZhbHVlKSByZXR1cm47CiAgICAgIGNvbnN0IGlucCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJiVGFyZ2V0Iik7CiAgICAgIGlucC52YWx1ZSA9IG8udmFsdWU7CiAgICAgIGlucC5kYXRhc2V0LnN1YmplY3QgPSBvLmRhdGFzZXQuc3ViamVjdCB8fCBvLnZhbHVlOwogICAgfQoKICAgIGZ1bmN0aW9uIHJlbmRlcigpIHsKICAgICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoIm1BY2MiKS50ZXh0Q29udGVudCA9IFMuYWNjb3VudENvdW50IHx8IDA7CiAgICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJtQm90IikudGV4dENvbnRlbnQgPSBTLmJvdENvdW50IHx8IDA7CiAgICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJtQWN0IikudGV4dENvbnRlbnQgPSBTLmFjdGl2ZUJvdHMgfHwgMDsKICAgICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoIm1TdG9wIikudGV4dENvbnRlbnQgPSBNYXRoLm1heCgwLCAoUy5ib3RDb3VudCB8fCAwKSAtIChTLmFjdGl2ZUJvdHMgfHwgMCkpOwogICAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgiaGVyb1NlbnQiKS50ZXh0Q29udGVudCA9IGZtdChTLnRvdGFsU2VudCk7CiAgICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJib3RDb3VudGVyQmFkZ2UiKS50ZXh0Q29udGVudCA9IChTLmFjdGl2ZUJvdHMgfHwgMCkgKyAiIC8gIiArIChTLmJvdENvdW50IHx8IDApOwoKICAgICAgY29uc3Qgc2VsID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoImJBY2MiKTsKICAgICAgY29uc3QgcHJldiA9IHNlbC52YWx1ZTsKICAgICAgc2VsLmlubmVySFRNTCA9ICc8b3B0aW9uIHZhbHVlPSIiPkhlc2FwIHNlw6dpbi4uLjwvb3B0aW9uPic7CiAgICAgIChTLmFjY291bnRzIHx8IFtdKS5mb3JFYWNoKGEgPT4gewogICAgICAgIGNvbnN0IG8gPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCJvcHRpb24iKTsKICAgICAgICBvLnZhbHVlID0gYS5pZDsKICAgICAgICBvLnRleHRDb250ZW50ID0gYS5sYWJlbCArIChhLnBob25lID8gIiAoKyIgKyBhLnBob25lICsgIikiIDogIiIpICsgIiBbIiArIGEuc3RhdHVzICsgIl0iOwogICAgICAgIHNlbC5hcHBlbmRDaGlsZChvKTsKICAgICAgfSk7CiAgICAgIGlmIChwcmV2ICYmIChTLmFjY291bnRzIHx8IFtdKS5zb21lKGEgPT4gYS5pZCA9PT0gcHJldikpIHNlbC52YWx1ZSA9IHByZXY7CiAgICAgIGVsc2UgaWYgKFMuYWNjb3VudHMgJiYgUy5hY2NvdW50c1swXSkgc2VsLnZhbHVlID0gUy5hY2NvdW50c1swXS5pZDsKICAgICAgcmVuZGVyR3JvdXBzKCk7CgogICAgICBjb25zdCBib3RMaXN0ID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoImJvdExpc3QiKTsKICAgICAgaWYgKCFTLmJvdHMgfHwgIVMuYm90cy5sZW5ndGgpIHsKICAgICAgICBib3RMaXN0LmlubmVySFRNTCA9ICc8ZGl2IGNsYXNzPSJlbXB0eSI+S2F5xLF0bMSxIGJvdCBidWx1bm11eW9yLjwvZGl2Pic7CiAgICAgIH0gZWxzZSB7CiAgICAgICAgYm90TGlzdC5pbm5lckhUTUwgPSBTLmJvdHMubWFwKGIgPT4gewogICAgICAgICAgY29uc3QgYWNjID0gKFMuYWNjb3VudHMgfHwgW10pLmZpbmQoYSA9PiBhLmlkID09PSBiLmFjY291bnRJZCk7CiAgICAgICAgICBjb25zdCBhY2NUeHQgPSBhY2MgPyAoYWNjLmxhYmVsICsgKGFjYy5waG9uZSA/ICIgKCsiICsgYWNjLnBob25lICsgIikiIDogIiIpKSA6IGIuYWNjb3VudElkOwogICAgICAgICAgcmV0dXJuICgKICAgICAgICAgICAgJzxkaXYgY2xhc3M9ImVudHJ5Ij4nICsKICAgICAgICAgICAgICAnPGRpdiBjbGFzcz0iZW50cnktdG9wIj4nICsKICAgICAgICAgICAgICAgICc8ZGl2IGNsYXNzPSJlbnRyeS1uYW1lIj48c3BhbiBjbGFzcz0ibGVkICcgKyAoYi5ydW5uaW5nID8gImxpdmUiIDogImlkbGUiKSArICciPjwvc3Bhbj48c3Bhbj4nICsgZXNjKGIubmFtZSkgKyAnPC9zcGFuPjwvZGl2PicgKwogICAgICAgICAgICAgICAgJzxkaXYgc3R5bGU9ImRpc3BsYXk6ZmxleDtnYXA6NnB4OyI+JyArCiAgICAgICAgICAgICAgICAgICc8YnV0dG9uIHR5cGU9ImJ1dHRvbiIgY2xhc3M9IicgKyAoYi5ydW5uaW5nID8gImJ0bi1wYXVzZSIgOiAiYnRuLXJ1biIpICsgJyIgb25jbGljaz0idG9nZ2xlQm90KFwnJyArIGIuaWQgKyAnXCcpIj4nICsgKGIucnVubmluZyA/ICJEdXJkdXIiIDogIkJhxZ9sYXQiKSArICc8L2J1dHRvbj4nICsKICAgICAgICAgICAgICAgICAgJzxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0iYnRuLWRlbCIgb25jbGljaz0iZGVsQm90KFwnJyArIGIuaWQgKyAnXCcpIj5TaWw8L2J1dHRvbj4nICsKICAgICAgICAgICAgICAgICc8L2Rpdj4nICsKICAgICAgICAgICAgICAnPC9kaXY+JyArCiAgICAgICAgICAgICAgJzxkaXYgY2xhc3M9ImVudHJ5LXN1YiI+JyArIGVzYyhiLnRhcmdldE5hbWUgfHwgYi50YXJnZXRKaWQpICsgJyAvLyAnICsgKGIubWVzc2FnZXMgfHwgW10pLmxlbmd0aCArICcgc2F0xLFyIC8vICcgKyBiLmludGVydmFsU2VjICsgJ3MgLy8gJyArIGVzYyhhY2NUeHQpICsgJzwvZGl2PicgKwogICAgICAgICAgICAgICc8ZGl2IGNsYXNzPSJlbnRyeS1mb290Ij4nICsKICAgICAgICAgICAgICAgICc8c3Bhbj5Hw7ZuZGVyaSA8c3Ryb25nPicgKyBmbXQoYi5zZW50Q291bnQpICsgJzwvc3Ryb25nPjwvc3Bhbj4nICsKICAgICAgICAgICAgICAgICc8c3Bhbj5IYXRhIDxzdHJvbmc+JyArIGZtdChiLmVycm9yQ291bnQpICsgJzwvc3Ryb25nPjwvc3Bhbj4nICsKICAgICAgICAgICAgICAgICc8c3Bhbj5UdXIgPHN0cm9uZz4nICsgZm10KGIubG9vcENvdW50KSArICc8L3N0cm9uZz48L3NwYW4+JyArCiAgICAgICAgICAgICAgJzwvZGl2PicgKwogICAgICAgICAgICAnPC9kaXY+JwogICAgICAgICAgKTsKICAgICAgICB9KS5qb2luKCIiKTsKICAgICAgfQoKICAgICAgY29uc3QgYWNjTGlzdCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJhY2NMaXN0Iik7CiAgICAgIGlmICghUy5hY2NvdW50cyB8fCAhUy5hY2NvdW50cy5sZW5ndGgpIHsKICAgICAgICBhY2NMaXN0LmlubmVySFRNTCA9ICc8ZGl2IGNsYXNzPSJlbXB0eSI+RcWfbGXFn21pxZ8gaGVzYXAgeW9rLjwvZGl2Pic7CiAgICAgIH0gZWxzZSB7CiAgICAgICAgYWNjTGlzdC5pbm5lckhUTUwgPSBTLmFjY291bnRzLm1hcChhID0+ICgKICAgICAgICAgICc8ZGl2IGNsYXNzPSJlbnRyeSI+JyArCiAgICAgICAgICAgICc8ZGl2IGNsYXNzPSJlbnRyeS10b3AiPicgKwogICAgICAgICAgICAgICc8ZGl2IGNsYXNzPSJlbnRyeS1uYW1lIj48c3Bhbj4nICsgZXNjKGEubGFiZWwpICsgJzwvc3Bhbj48c3BhbiBjbGFzcz0iYmFkZ2UgJyArIGVzYyhhLnN0YXR1cykgKyAnIj4nICsgZXNjKGEuc3RhdHVzKSArICc8L3NwYW4+PC9kaXY+JyArCiAgICAgICAgICAgICAgJzxkaXYgc3R5bGU9ImRpc3BsYXk6ZmxleDtnYXA6NnB4O2ZsZXgtd3JhcDp3cmFwOyI+JyArCiAgICAgICAgICAgICAgICAoYS5waG9uZSA/ICc8YnV0dG9uIHR5cGU9ImJ1dHRvbiIgY2xhc3M9ImJ0bi1naG9zdCIgb25jbGljaz0icmVQYWlyKFwnJyArIGEuaWQgKyAnXCcsIFwnJyArIGVzYyhhLnBob25lKSArICdcJykiPlllbmkgS29kPC9idXR0b24+JyA6ICcnKSArCiAgICAgICAgICAgICAgICAnPGJ1dHRvbiB0eXBlPSJidXR0b24iIGNsYXNzPSJidG4tZ2hvc3QiIG9uY2xpY2s9InJlUXIoXCcnICsgYS5pZCArICdcJykiPlFSIFllbmlsZTwvYnV0dG9uPicgKwogICAgICAgICAgICAgICAgJzxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0iYnRuLWdob3N0IiBvbmNsaWNrPSJleHBvcnRDcmVkcyhcJycgKyBhLmlkICsgJ1wnKSI+WWVkZWs8L2J1dHRvbj4nICsKICAgICAgICAgICAgICAgICc8YnV0dG9uIHR5cGU9ImJ1dHRvbiIgY2xhc3M9ImJ0bi1kZWwiIG9uY2xpY2s9ImRlbEFjYyhcJycgKyBhLmlkICsgJ1wnKSI+U2lsPC9idXR0b24+JyArCiAgICAgICAgICAgICAgJzwvZGl2PicgKwogICAgICAgICAgICAnPC9kaXY+JyArCiAgICAgICAgICAgICc8ZGl2IGNsYXNzPSJlbnRyeS1zdWIiPicgKyAoYS5waG9uZSA/ICIrIiArIGVzYyhhLnBob25lKSA6ICJOdW1hcmEgYmVsaXJ0aWxtZWRpIikgKyAnPC9kaXY+JyArCiAgICAgICAgICAgIChhLnBhaXJpbmdDb2RlID8gJzxkaXYgY2xhc3M9InBhaXItYm94Ij4nICsgZXNjKGEucGFpcmluZ0NvZGUpICsgJzwvZGl2PicgOiAnJykgKwogICAgICAgICAgICAoYS5xckRhdGFVcmwgPyAnPGRpdiBjbGFzcz0icXItYm94Ij48aW1nIHNyYz0iJyArIGEucXJEYXRhVXJsICsgJyIgYWx0PSJRUiIgLz48ZGl2IGNsYXNzPSJxci1jYXAiPldIQVRTQVBQIC0+IEJBxJ5MSSBDxLBIQVpMQVIgLT4gUVIgT0tVVDwvZGl2PjwvZGl2PicgOiAnJykgKwogICAgICAgICAgICAoYS5sYXN0RXJyb3IgPyAnPGRpdiBjbGFzcz0iZW50cnktc3ViIiBzdHlsZT0iY29sb3I6dmFyKC0tZXJyKTsiPicgKyBlc2MoYS5sYXN0RXJyb3IpICsgJzwvZGl2PicgOiAnJykgKwogICAgICAgICAgJzwvZGl2PicKICAgICAgICApKS5qb2luKCIiKTsKICAgICAgfQoKICAgICAgY29uc3QgbG9nTGlzdCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJsb2dMaXN0Iik7CiAgICAgIGlmICghUy5sb2dzIHx8ICFTLmxvZ3MubGVuZ3RoKSB7CiAgICAgICAgbG9nTGlzdC5pbm5lckhUTUwgPSAnPGRpdiBjbGFzcz0iZW1wdHkiPkthecSxdCB5b2suPC9kaXY+JzsKICAgICAgfSBlbHNlIHsKICAgICAgICBsb2dMaXN0LmlubmVySFRNTCA9IFMubG9ncy5tYXAobCA9PiAnPGRpdiBjbGFzcz0ibG9nLWl0ZW0iPjxzcGFuPlsnICsgZXNjKGwudGltZSkgKyAnXTwvc3Bhbj4nICsgZXNjKGwudGV4dCkgKyAnPC9kaXY+Jykuam9pbigiIik7CiAgICAgIH0KICAgIH0KCiAgICBhc3luYyBmdW5jdGlvbiBzeW5jKG5vdGlmeSA9IGZhbHNlKSB7CiAgICAgIHRyeSB7CiAgICAgICAgY29uc3QgciA9IGF3YWl0IGZldGNoKCIvYXBpL3N0YXRlIik7CiAgICAgICAgUyA9IGF3YWl0IHIuanNvbigpOwogICAgICAgIHJlbmRlcigpOwogICAgICAgIGlmIChub3RpZnkpIG5vdGljZSgiU2Vua3Jvbml6ZSBlZGlsZGkiKTsKICAgICAgfSBjYXRjaCAoXykgewogICAgICAgIGlmIChub3RpZnkpIG5vdGljZSgiQmHEn2xhbnTEsSBoYXRhc8SxIik7CiAgICAgIH0KICAgIH0KCiAgICBhc3luYyBmdW5jdGlvbiBhZGRBY2NvdW50UGFpcigpIHsKICAgICAgY29uc3QgbGFiZWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgiYUxhYmVsIikudmFsdWUudHJpbSgpOwogICAgICBjb25zdCBwaG9uZSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJhUGhvbmUiKS52YWx1ZS50cmltKCk7CiAgICAgIG5vdGljZSgiUGFpcmluZyBrb2R1IGlzdGVuaXlvci4uLiIpOwogICAgICBjb25zdCByID0gYXdhaXQgZmV0Y2goIi9hcGkvYWNjb3VudHMiLCB7CiAgICAgICAgbWV0aG9kOiAiUE9TVCIsCiAgICAgICAgaGVhZGVyczogeyAiQ29udGVudC1UeXBlIjogImFwcGxpY2F0aW9uL2pzb24iIH0sCiAgICAgICAgYm9keTogSlNPTi5zdHJpbmdpZnkoeyBsYWJlbCwgcGhvbmUsIG1ldGhvZDogInBhaXIiIH0pCiAgICAgIH0pOwogICAgICBjb25zdCBkID0gYXdhaXQgci5qc29uKCk7CiAgICAgIGlmICghci5vaykgcmV0dXJuIG5vdGljZShkLmVycm9yIHx8ICJIYXRhIik7CiAgICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJhTGFiZWwiKS52YWx1ZSA9ICIiOwogICAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgiYVBob25lIikudmFsdWUgPSAiIjsKICAgICAgbm90aWNlKCJQYWlyaW5nIGtvZHUgaGF6xLFyIik7CiAgICAgIHN5bmMoKTsKICAgIH0KCiAgICBhc3luYyBmdW5jdGlvbiBhZGRBY2NvdW50UXIoKSB7CiAgICAgIGNvbnN0IGxhYmVsID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoInFyTGFiZWwiKS52YWx1ZS50cmltKCk7CiAgICAgIG5vdGljZSgiUVIga29kIG9sdcWfdHVydWx1eW9yLi4uIik7CiAgICAgIGNvbnN0IHIgPSBhd2FpdCBmZXRjaCgiL2FwaS9hY2NvdW50cyIsIHsKICAgICAgICBtZXRob2Q6ICJQT1NUIiwKICAgICAgICBoZWFkZXJzOiB7ICJDb250ZW50LVR5cGUiOiAiYXBwbGljYXRpb24vanNvbiIgfSwKICAgICAgICBib2R5OiBKU09OLnN0cmluZ2lmeSh7IGxhYmVsLCBtZXRob2Q6ICJxciIgfSkKICAgICAgfSk7CiAgICAgIGNvbnN0IGQgPSBhd2FpdCByLmpzb24oKTsKICAgICAgaWYgKCFyLm9rKSByZXR1cm4gbm90aWNlKGQuZXJyb3IgfHwgIlFSIGhhdGFzxLEiKTsKICAgICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoInFyTGFiZWwiKS52YWx1ZSA9ICIiOwogICAgICBub3RpY2UoIlFSIGtvZCBvbHXFn3R1cnVsZHUiKTsKICAgICAgc3luYygpOwogICAgfQoKICAgIGFzeW5jIGZ1bmN0aW9uIGltcG9ydENyZWRzKCkgewogICAgICBjb25zdCBsYWJlbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJpbXBMYWJlbCIpLnZhbHVlLnRyaW0oKTsKICAgICAgY29uc3QgcmF3SnNvbiA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJpbXBKc29uIikudmFsdWUudHJpbSgpOwogICAgICBpZiAoIXJhd0pzb24pIHJldHVybiBub3RpY2UoImNyZWRzLmpzb24gacOnZXJpxJ9pIGdpcmluIik7CiAgICAgIG5vdGljZSgiT3R1cnVtIGJhxJ9sYW7EsXlvci4uLiIpOwogICAgICBjb25zdCByID0gYXdhaXQgZmV0Y2goIi9hcGkvYWNjb3VudHMvaW1wb3J0IiwgewogICAgICAgIG1ldGhvZDogIlBPU1QiLAogICAgICAgIGhlYWRlcnM6IHsgIkNvbnRlbnQtVHlwZSI6ICJhcHBsaWNhdGlvbi9qc29uIiB9LAogICAgICAgIGJvZHk6IEpTT04uc3RyaW5naWZ5KHsgbGFiZWwsIGNyZWRzSnNvbjogcmF3SnNvbiB9KQogICAgICB9KTsKICAgICAgY29uc3QgZCA9IGF3YWl0IHIuanNvbigpOwogICAgICBpZiAoIXIub2spIHJldHVybiBub3RpY2UoZC5lcnJvciB8fCAiT3R1cnVtIHnDvGtsZW5lbWVkaSIpOwogICAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgiaW1wTGFiZWwiKS52YWx1ZSA9ICIiOwogICAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgiaW1wSnNvbiIpLnZhbHVlID0gIiI7CiAgICAgIG5vdGljZSgiT3R1cnVtIGnDp2UgYWt0YXLEsWxkxLEiKTsKICAgICAgc3luYygpOwogICAgfQoKICAgIGFzeW5jIGZ1bmN0aW9uIHJlUGFpcihpZCwgcGhvbmUpIHsKICAgICAgbm90aWNlKCJZZW5pIHBhaXJpbmcga29kdSBpc3Rlbml5b3IuLi4iKTsKICAgICAgY29uc3QgciA9IGF3YWl0IGZldGNoKCIvYXBpL2FjY291bnRzLyIgKyBpZCArICIvcGFpciIsIHsKICAgICAgICBtZXRob2Q6ICJQT1NUIiwKICAgICAgICBoZWFkZXJzOiB7ICJDb250ZW50LVR5cGUiOiAiYXBwbGljYXRpb24vanNvbiIgfSwKICAgICAgICBib2R5OiBKU09OLnN0cmluZ2lmeSh7IHBob25lIH0pCiAgICAgIH0pOwogICAgICBjb25zdCBkID0gYXdhaXQgci5qc29uKCk7CiAgICAgIGlmICghci5vaykgcmV0dXJuIG5vdGljZShkLmVycm9yIHx8ICJLb2QgYWzEsW5hbWFkxLEiKTsKICAgICAgbm90aWNlKCJZZW5pIGtvZCBoYXrEsXIiKTsKICAgICAgc3luYygpOwogICAgfQoKICAgIGFzeW5jIGZ1bmN0aW9uIHJlUXIoaWQpIHsKICAgICAgbm90aWNlKCJZZW5pIFFSIGtvZCBpc3Rlbml5b3IuLi4iKTsKICAgICAgY29uc3QgciA9IGF3YWl0IGZldGNoKCIvYXBpL2FjY291bnRzLyIgKyBpZCArICIvcXIiLCB7IG1ldGhvZDogIlBPU1QiIH0pOwogICAgICBjb25zdCBkID0gYXdhaXQgci5qc29uKCk7CiAgICAgIGlmICghci5vaykgcmV0dXJuIG5vdGljZShkLmVycm9yIHx8ICJRUiBhbMSxbmFtYWTEsSIpOwogICAgICBub3RpY2UoIlFSIGfDvG5jZWxsZW5kaSIpOwogICAgICBzeW5jKCk7CiAgICB9CgogICAgYXN5bmMgZnVuY3Rpb24gZXhwb3J0Q3JlZHMoaWQpIHsKICAgICAgY29uc3QgciA9IGF3YWl0IGZldGNoKCIvYXBpL2FjY291bnRzLyIgKyBpZCArICIvY3JlZHMiKTsKICAgICAgY29uc3QgZCA9IGF3YWl0IHIuanNvbigpOwogICAgICBpZiAoIXIub2spIHJldHVybiBub3RpY2UoZC5lcnJvciB8fCAiWWVkZWsgYWzEsW5hbWFkxLEiKTsKICAgICAgY29uc3QgdGV4dCA9IEpTT04uc3RyaW5naWZ5KGQuY3JlZHMsIG51bGwsIDIpOwogICAgICB0cnkgewogICAgICAgIGF3YWl0IG5hdmlnYXRvci5jbGlwYm9hcmQud3JpdGVUZXh0KHRleHQpOwogICAgICAgIG5vdGljZSgiY3JlZHMuanNvbiBwYW5veWEga29weWFsYW5kxLEiKTsKICAgICAgfSBjYXRjaCAoXykgewogICAgICAgIGNvbnN0IGJsb2IgPSBuZXcgQmxvYihbdGV4dF0sIHsgdHlwZTogImFwcGxpY2F0aW9uL2pzb24iIH0pOwogICAgICAgIGNvbnN0IHVybCA9IFVSTC5jcmVhdGVPYmplY3RVUkwoYmxvYik7CiAgICAgICAgY29uc3QgYSA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoImEiKTsKICAgICAgICBhLmhyZWYgPSB1cmw7CiAgICAgICAgYS5kb3dubG9hZCA9ICJjcmVkc18iICsgaWQgKyAiLmpzb24iOwogICAgICAgIGEuY2xpY2soKTsKICAgICAgICBVUkwucmV2b2tlT2JqZWN0VVJMKHVybCk7CiAgICAgICAgbm90aWNlKCJjcmVkcy5qc29uIGluZGlyaWxkaSIpOwogICAgICB9CiAgICB9CgogICAgYXN5bmMgZnVuY3Rpb24gZGVsQWNjKGlkKSB7CiAgICAgIGlmICghY29uZmlybSgiSGVzYXAgc2lsaW5zaW4gbWk/IikpIHJldHVybjsKICAgICAgYXdhaXQgZmV0Y2goIi9hcGkvYWNjb3VudHMvIiArIGlkLCB7IG1ldGhvZDogIkRFTEVURSIgfSk7CiAgICAgIG5vdGljZSgiSGVzYXAgc2lsaW5kaSIpOwogICAgICBzeW5jKCk7CiAgICB9CgogICAgYXN5bmMgZnVuY3Rpb24gZmV0Y2hHcm91cHMoKSB7CiAgICAgIGNvbnN0IGlkID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoImJBY2MiKS52YWx1ZTsKICAgICAgaWYgKCFpZCkgcmV0dXJuIG5vdGljZSgiw5ZuY2UgaGVzYXAgc2XDp2luIik7CiAgICAgIG5vdGljZSgiR3J1cGxhciDDp2VraWxpeW9yLi4uIik7CiAgICAgIGNvbnN0IHIgPSBhd2FpdCBmZXRjaCgiL2FwaS9hY2NvdW50cy8iICsgaWQgKyAiL2dyb3VwcyIpOwogICAgICBjb25zdCBkID0gYXdhaXQgci5qc29uKCk7CiAgICAgIGlmICghci5vaykgcmV0dXJuIG5vdGljZShkLmVycm9yIHx8ICJHcnVwbGFyIMOnZWtpbGVtZWRpIik7CiAgICAgIGdyb3VwQ2FjaGVbaWRdID0gZC5ncm91cHMgfHwgW107CiAgICAgIHJlbmRlckdyb3VwcygpOwogICAgICBub3RpY2UoKGQuZ3JvdXBzIHx8IFtdKS5sZW5ndGggKyAiIGdydXAgbGlzdGVsZW5kaSIpOwogICAgfQoKICAgIGFzeW5jIGZ1bmN0aW9uIGFkZEJvdCgpIHsKICAgICAgY29uc3QgaW5wID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoImJUYXJnZXQiKTsKICAgICAgY29uc3QgciA9IGF3YWl0IGZldGNoKCIvYXBpL2JvdHMiLCB7CiAgICAgICAgbWV0aG9kOiAiUE9TVCIsCiAgICAgICAgaGVhZGVyczogeyAiQ29udGVudC1UeXBlIjogImFwcGxpY2F0aW9uL2pzb24iIH0sCiAgICAgICAgYm9keTogSlNPTi5zdHJpbmdpZnkoewogICAgICAgICAgbmFtZTogZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoImJOYW1lIikudmFsdWUudHJpbSgpLAogICAgICAgICAgYWNjb3VudElkOiBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgiYkFjYyIpLnZhbHVlLAogICAgICAgICAgdGFyZ2V0SmlkOiBpbnAudmFsdWUudHJpbSgpLAogICAgICAgICAgdGFyZ2V0TmFtZTogaW5wLmRhdGFzZXQuc3ViamVjdCB8fCBpbnAudmFsdWUudHJpbSgpLAogICAgICAgICAgbWVzc2FnZXNUZXh0OiBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgiYk1zZ3MiKS52YWx1ZSwKICAgICAgICAgIGludGVydmFsU2VjOiBOdW1iZXIoZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoImJTZWMiKS52YWx1ZSkgfHwgMiwKICAgICAgICAgIHR5cGluZ01zOiBOdW1iZXIoZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoImJUeXBpbmciKS52YWx1ZSkgfHwgMCwKICAgICAgICAgIGF1dG9TdGFydDogZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoImJBdXRvIikuY2hlY2tlZAogICAgICAgIH0pCiAgICAgIH0pOwogICAgICBjb25zdCBkID0gYXdhaXQgci5qc29uKCk7CiAgICAgIGlmICghci5vaykgcmV0dXJuIG5vdGljZShkLmVycm9yIHx8ICJLYXlkZWRpbGVtZWRpIik7CiAgICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJiTmFtZSIpLnZhbHVlID0gIiI7CiAgICAgIGlucC52YWx1ZSA9ICIiOwogICAgICBkZWxldGUgaW5wLmRhdGFzZXQuc3ViamVjdDsKICAgICAgbm90aWNlKCJCb3Qga2F5ZGVkaWxkaSIpOwogICAgICBzeW5jKCk7CiAgICB9CgogICAgYXN5bmMgZnVuY3Rpb24gdG9nZ2xlQm90KGlkKSB7CiAgICAgIGNvbnN0IHIgPSBhd2FpdCBmZXRjaCgiL2FwaS9ib3RzLyIgKyBpZCArICIvdG9nZ2xlIiwgeyBtZXRob2Q6ICJQT1NUIiB9KTsKICAgICAgaWYgKCFyLm9rKSBub3RpY2UoIsSwxZ9sZW0gYmHFn2FyxLFzxLF6Iik7CiAgICAgIHN5bmMoKTsKICAgIH0KCiAgICBhc3luYyBmdW5jdGlvbiBkZWxCb3QoaWQpIHsKICAgICAgaWYgKCFjb25maXJtKCJCb3Qgc2lsaW5zaW4gbWk/IikpIHJldHVybjsKICAgICAgYXdhaXQgZmV0Y2goIi9hcGkvYm90cy8iICsgaWQsIHsgbWV0aG9kOiAiREVMRVRFIiB9KTsKICAgICAgbm90aWNlKCJCb3Qgc2lsaW5kaSIpOwogICAgICBzeW5jKCk7CiAgICB9CgogICAgYXN5bmMgZnVuY3Rpb24gY2xlYXJMb2dzKCkgewogICAgICBhd2FpdCBmZXRjaCgiL2FwaS9sb2dzIiwgeyBtZXRob2Q6ICJERUxFVEUiIH0pOwogICAgICBub3RpY2UoIkfDvG5sw7xrIHRlbWl6bGVuZGkiKTsKICAgICAgc3luYygpOwogICAgfQoKICAgIHN5bmMoKTsKICAgIHNldEludGVydmFsKCgpID0+IHN5bmMoZmFsc2UpLCAyNTAwKTsKICA8L3NjcmlwdD4KPC9ib2R5Pgo8L2h0bWw+", "base64").toString("utf8");

app.get("/", (req, res) => {
  res.type("html").send(INDEX_HTML);
});

app.use((req, res) => {
  if (req.path.startsWith("/api/")) {
    return res.status(404).json({ error: "API bulunamadi" });
  }
  return res.type("html").send(INDEX_HTML);
});

process.on("unhandledRejection", (err) => {
  console.error("UnhandledRejection:", err?.message || err);
});
process.on("uncaughtException", (err) => {
  console.error("UncaughtException:", err?.message || err);
});

restoreAccounts();
setTimeout(restoreRunningBots, 2500);

app.listen(PORT, "0.0.0.0", () => {
  console.log("WA // NEXUS v4 aktif: http://0.0.0.0:" + PORT);
});
