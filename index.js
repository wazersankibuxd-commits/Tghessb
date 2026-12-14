const fs = require("fs");
const path = require("path");
const express = require("express");
const pino = require("pino");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require("@whiskeysockets/baileys");

const app = express();
app.use(express.json({ limit: "10mb" }));

const PORT = process.env.PORT || 3000;
const BASE_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, "data");
const SESSIONS_DIR = path.join(BASE_DIR, "sessions");
const DB_FILE = path.join(BASE_DIR, "state.json");

fs.mkdirSync(SESSIONS_DIR, { recursive: true });
fs.mkdirSync(BASE_DIR, { recursive: true });

const logger = pino({ level: "silent" });

function createInitialState() {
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
      return {
        totalSent: Number(raw.totalSent) || 0,
        accounts: Array.isArray(raw.accounts) ? raw.accounts : [],
        bots: Array.isArray(raw.bots) ? raw.bots : [],
        logs: Array.isArray(raw.logs) ? raw.logs.slice(0, 300) : []
      };
    }
  } catch (err) {
    console.error("State okuma hatasi:", err);
  }
  return createInitialState();
}

let state = loadState();

function saveState() {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(state, null, 2), "utf8");
  } catch (err) {
    console.error("State kaydetme hatasi:", err);
  }
}

function addLog(level, text) {
  const time = new Date().toLocaleTimeString("tr-TR", { hour12: false });
  state.logs.unshift({
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    time,
    level,
    text
  });
  if (state.logs.length > 300) {
    state.logs = state.logs.slice(0, 300);
  }
  saveState();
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
  return digits.length >= 15 ? `${digits}@g.us` : `${digits}@s.whatsapp.net`;
}

const sockets = new Map();
const startingAccounts = new Set();
const botLoops = new Map();

function getSessionDir(accountId) {
  return path.join(SESSIONS_DIR, accountId);
}

async function connectAccount(accountId, opts = {}) {
  const { requestPairing = false, phone = "" } = opts;
  const acc = state.accounts.find((a) => a.id === accountId);
  if (!acc || startingAccounts.has(accountId)) return;
  startingAccounts.add(accountId);

  try {
    const prevSock = sockets.get(accountId);
    if (prevSock) {
      try {
        prevSock.ev.removeAllListeners();
        prevSock.end(undefined);
      } catch (_) {}
      sockets.delete(accountId);
    }

    const sessionDir = getSessionDir(accountId);
    fs.mkdirSync(sessionDir, { recursive: true });

    const { state: authState, saveCreds } = await useMultiFileAuthState(sessionDir);
    const { version } = await fetchLatestBaileysVersion();

    acc.status = "baglaniyor";
    acc.lastError = "";
    saveState();

    const sock = makeWASocket({
      version,
      auth: authState,
      logger,
      printQRInTerminal: false,
      browser: ["Ubuntu", "Chrome", "22.04.4"]
    });

    sockets.set(accountId, sock);

    if (requestPairing && !authState.creds.registered) {
      const num = cleanPhone(phone || acc.phone);
      if (!num || num.length < 7) {
        acc.status = "hata";
        acc.lastError = "Ulke kodu ile gecerli numara girin.";
        saveState();
        return;
      }
      acc.phone = num;
      saveState();

      setTimeout(async () => {
        const targetAcc = state.accounts.find((a) => a.id === accountId);
        if (!targetAcc) return;
        try {
          const rawCode = await sock.requestPairingCode(num);
          const formatted = String(rawCode || "").match(/.{1,4}/g)?.join("-") || String(rawCode || "");
          targetAcc.pairingCode = formatted;
          targetAcc.status = "kod_bekleniyor";
          saveState();
          addLog("info", `[${targetAcc.label}] Pairing kodu: ${formatted}`);
        } catch (err) {
          targetAcc.status = "hata";
          targetAcc.lastError = err?.message || "Pairing kodu alinamadi";
          saveState();
          addLog("error", `[${targetAcc.label}] Kod hatasi: ${targetAcc.lastError}`);
        }
      }, 1500);
    }

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", (update) => {
      const { connection, lastDisconnect } = update;
      const current = state.accounts.find((a) => a.id === accountId);
      if (!current) return;

      if (connection === "open") {
        current.status = "bagli";
        current.pairingCode = "";
        current.lastError = "";
        const userDigits = sock.user?.id ? sock.user.id.split(":")[0].split("@")[0] : "";
        if (userDigits) current.phone = userDigits;
        saveState();
        addLog("success", `[${current.label}] Baglandi.`);
      } else if (connection === "close") {
        const code = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = code === DisconnectReason.loggedOut;

        current.status = loggedOut ? "cikis_yapildi" : "baglanti_kesildi";
        if (loggedOut) {
          current.pairingCode = "";
          current.lastError = "Oturum kapatildi; Kod Al ile yeniden eslestirin.";
          fs.rmSync(sessionDir, { recursive: true, force: true });
        }
        saveState();
        addLog("warn", `[${current.label}] Baglanti kapandi (${code || "?"}).`);

        if (!loggedOut) {
          setTimeout(() => {
            connectAccount(accountId).catch(() => {});
          }, 4000);
        }
      }
    });
  } catch (err) {
    acc.status = "hata";
    acc.lastError = err?.message || "Baglanti hatasi";
    saveState();
    addLog("error", `[${acc.label}] Baglanti hatasi: ${acc.lastError}`);
  } finally {
    startingAccounts.delete(accountId);
  }
}

function stopBot(botId, persistStop = true) {
  const ctrl = botLoops.get(botId);
  if (ctrl) {
    ctrl.stopped = true;
    if (ctrl.timer) clearTimeout(ctrl.timer);
    botLoops.delete(botId);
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
  addLog("info", `[${bot.name}] Baslatildi -> ${bot.targetName || bot.targetJid}`);

  const ctrl = { stopped: false, timer: null, idx: 0 };
  botLoops.set(botId, ctrl);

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
      addLog("error", `[${b.name}] Mesaj satiri yok, durduruldu.`);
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

      const text = b.prefixEnabled && b.prefix ? `${b.prefix} ${rawLine}`.trim() : rawLine;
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

      await sock.sendMessage(jid, { text });
      b.sentCount = (b.sentCount || 0) + 1;
      state.totalSent = (state.totalSent || 0) + 1;
      saveState();
    } catch (err) {
      b.errorCount = (b.errorCount || 0) + 1;
      saveState();
      addLog("error", `[${b.name}] Hata: ${err?.message || "Gonderim basarisiz"}`);
    }

    if (ctrl.stopped) return;
    const still = state.bots.find((x) => x.id === botId);
    if (!still || !still.running) {
      stopBot(botId, true);
      return;
    }

    const intervalMs = Math.max(250, Number(still.intervalMs) || 1000);
    ctrl.timer = setTimeout(tick, intervalMs);
  };

  tick();
}

async function restoreOnBoot() {
  for (const acc of state.accounts) {
    const hasCreds = fs.existsSync(path.join(getSessionDir(acc.id), "creds.json"));
    if (hasCreds) {
      connectAccount(acc.id).catch(() => {});
    } else if (acc.status === "bagli" || acc.status === "baglaniyor") {
      acc.status = acc.pairingCode ? "kod_bekleniyor" : "eslesmedi";
    }
  }
  saveState();

  setTimeout(() => {
    for (const bot of state.bots) {
      if (bot.running) {
        startBot(bot.id);
      }
    }
  }, 2500);
}

// --- API ---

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
    const label = String(req.body.label || "").trim() || `WP_${state.accounts.length + 1}`;
    const phone = cleanPhone(req.body.phone);
    if (!phone || phone.length < 7) {
      return res.status(400).json({ error: "Ulke kodu ile gecerli numara girin (orn: 905551234567)." });
    }

    const id = `acc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const acc = {
      id,
      label,
      phone,
      status: "kod_isteniyor",
      pairingCode: "",
      lastError: ""
    };

    state.accounts.unshift(acc);
    saveState();

    await connectAccount(id, { requestPairing: true, phone });

    for (let i = 0; i < 15; i++) {
      const cur = state.accounts.find((a) => a.id === id);
      if (cur?.pairingCode || cur?.status === "hata" || cur?.status === "bagli") break;
      await new Promise((r) => setTimeout(r, 400));
    }

    res.json({ account: state.accounts.find((a) => a.id === id) });
  } catch (err) {
    res.status(500).json({ error: err?.message || "Hesap eklenemedi." });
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

    fs.rmSync(getSessionDir(acc.id), { recursive: true, force: true });
    acc.phone = phone;
    acc.pairingCode = "";
    acc.lastError = "";
    acc.status = "kod_isteniyor";
    saveState();

    await connectAccount(acc.id, { requestPairing: true, phone });

    for (let i = 0; i < 15; i++) {
      const cur = state.accounts.find((a) => a.id === acc.id);
      if (cur?.pairingCode || cur?.status === "hata" || cur?.status === "bagli") break;
      await new Promise((r) => setTimeout(r, 400));
    }

    res.json({ account: state.accounts.find((a) => a.id === acc.id) });
  } catch (err) {
    res.status(500).json({ error: err?.message || "Kod alinamadi." });
  }
});

app.delete("/api/accounts/:id", (req, res) => {
  const id = req.params.id;
  const idx = state.accounts.findIndex((a) => a.id === id);
  if (idx === -1) return res.status(404).json({ error: "Hesap bulunamadi." });

  state.bots.filter((b) => b.accountId === id).forEach((b) => stopBot(b.id, true));

  const sock = sockets.get(id);
  if (sock) {
    try {
      sock.ev.removeAllListeners();
      sock.end(undefined);
    } catch (_) {}
    sockets.delete(id);
  }

  fs.rmSync(getSessionDir(id), { recursive: true, force: true });
  const [removed] = state.accounts.splice(idx, 1);
  saveState();
  addLog("warn", `[${removed.label}] Hesap silindi.`);
  res.json({ ok: true });
});

app.get("/api/accounts/:id/groups", async (req, res) => {
  try {
    const acc = state.accounts.find((a) => a.id === req.params.id);
    if (!acc) return res.status(404).json({ error: "Hesap bulunamadi." });
    const sock = sockets.get(acc.id);
    if (!sock || acc.status !== "bagli") {
      return res.status(400).json({ error: "Hesap bagli degil." });
    }

    const all = await sock.groupFetchAllParticipating();
    const groups = Object.values(all || {})
      .map((g) => ({
        id: g.id,
        subject: g.subject || "Isimsiz Grup",
        size: Array.isArray(g.participants) ? g.participants.length : 0
      }))
      .sort((a, b) => a.subject.localeCompare(b.subject, "tr"));

    res.json({ groups });
  } catch (err) {
    res.status(400).json({ error: err?.message || "Gruplar cekilemedi." });
  }
});

app.post("/api/bots", (req, res) => {
  const name = String(req.body.name || "").trim() || `Bot_${state.bots.length + 1}`;
  const accountId = String(req.body.accountId || "").trim();
  const targetJid = toJid(req.body.targetJid);
  const targetName = String(req.body.targetName || "").trim() || targetJid;
  const messages = String(req.body.messagesText || "")
    .split(/\r?\n/)
    .map((m) => m.trim())
    .filter(Boolean);

  const intervalMs = Math.max(250, Number(req.body.intervalMs) || 1000);
  const typingMs = Math.max(0, Number(req.body.typingMs) || 0);
  const prefix = String(req.body.prefix || "").trim();
  const prefixEnabled = Boolean(req.body.prefixEnabled);
  const autoStart = Boolean(req.body.autoStart);

  if (!accountId || !state.accounts.some((a) => a.id === accountId)) {
    return res.status(400).json({ error: "Gecerli bir hesap secin." });
  }
  if (!targetJid) {
    return res.status(400).json({ error: "Hedef grup veya numara girin." });
  }
  if (!messages.length) {
    return res.status(400).json({ error: "En az bir mesaj girin." });
  }

  const bot = {
    id: `bot_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name,
    accountId,
    targetJid,
    targetName,
    messages,
    intervalMs,
    typingMs,
    prefix,
    prefixEnabled,
    running: false,
    sentCount: 0,
    errorCount: 0,
    loopCount: 0
  };

  state.bots.unshift(bot);
  saveState();
  addLog("info", `[${bot.name}] Eklendi.`);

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
    addLog("warn", `[${bot.name}] Durduruldu.`);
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
  addLog("warn", `[${removed.name}] Silindi.`);
  res.json({ ok: true });
});

app.delete("/api/logs", (req, res) => {
  state.logs = [];
  saveState();
  res.json({ ok: true });
});

// --- UI ---

app.get("/", (req, res) => {
  res.type("html").send(`<!DOCTYPE html>
<html lang="tr">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>WP Panel</title>
  <style>
    :root {
      --bg: #07070b;
      --card: #101017;
      --card2: #161621;
      --border: #232334;
      --text: #f4f5f8;
      --muted: #8e90a8;
      --purple: #7c3aed;
      --purple2: #6d28d9;
      --green: #22c55e;
      --greenBg: rgba(34, 197, 94, 0.15);
      --amber: #facc15;
      --amberBg: rgba(234, 179, 8, 0.16);
      --red: #f87171;
      --redBg: rgba(220, 38, 38, 0.18);
    }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { background: var(--bg); color: var(--text); min-height: 100vh; padding: 14px 12px 54px; }
    .wrap { max-width: 560px; margin: 0 auto; }
    .top-bar { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; text-align: center; font-size: 11px; color: var(--muted); border-bottom: 1px solid #151520; padding-bottom: 10px; margin-bottom: 16px; }
    .top-bar strong { display: block; color: var(--text); font-size: 13px; margin-top: 2px; }
    .hero { text-align: center; margin: 12px 0 18px; }
    .hero .count { font-size: 42px; font-weight: 800; color: #a855f7; line-height: 1.05; }
    .hero .sub { font-size: 11px; font-weight: 700; letter-spacing: 1.5px; color: var(--muted); margin-top: 5px; }
    .tabs { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 16px; }
    .tab-btn { background: var(--card); border: 1px solid var(--border); color: var(--text); padding: 12px; border-radius: 12px; font-size: 14px; font-weight: 700; cursor: pointer; }
    .tab-btn.active { background: var(--purple); border-color: var(--purple); color: #fff; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 18px; padding: 16px; margin-bottom: 14px; }
    .card-hd { font-size: 13px; font-weight: 800; letter-spacing: 0.7px; text-transform: uppercase; margin-bottom: 14px; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .field { margin-bottom: 12px; }
    .field label { display: block; font-size: 13px; font-weight: 600; color: #d5d7e6; margin-bottom: 6px; }
    .inp, .sel, .txt { width: 100%; background: #0a0a10; border: 1px solid var(--border); border-radius: 12px; padding: 12px; color: var(--text); font-size: 14px; outline: none; }
    .inp:focus, .sel:focus, .txt:focus { border-color: var(--purple); }
    .txt { min-height: 108px; resize: vertical; line-height: 1.45; }
    .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    .group-row { display: flex; gap: 8px; margin-top: 8px; }
    .btn-main { width: 100%; background: var(--purple); color: #fff; border: none; border-radius: 13px; padding: 14px; font-size: 15px; font-weight: 700; cursor: pointer; }
    .btn-main:hover { background: var(--purple2); }
    .btn-sm { background: var(--card2); color: var(--text); border: 1px solid var(--border); border-radius: 10px; padding: 9px 12px; font-size: 12px; font-weight: 700; cursor: pointer; white-space: nowrap; }
    .btn-sm:hover { border-color: var(--purple); }
    .item { background: var(--card2); border: 1px solid var(--border); border-radius: 15px; padding: 14px; margin-bottom: 12px; }
    .item-hd { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
    .item-title { font-size: 16px; font-weight: 700; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
    .dot.on { background: var(--green); }
    .dot.off { background: #a855f7; }
    .btns { display: flex; align-items: center; gap: 8px; }
    .btn-toggle { border-radius: 10px; padding: 8px 12px; font-size: 13px; font-weight: 700; cursor: pointer; }
    .btn-toggle.stop { background: var(--amberBg); color: var(--amber); border: 1px solid rgba(250, 204, 21, 0.35); }
    .btn-toggle.start { background: var(--greenBg); color: var(--green); border: 1px solid rgba(34, 197, 94, 0.35); }
    .btn-del { background: var(--redBg); color: var(--red); border: 1px solid rgba(248, 113, 113, 0.35); border-radius: 10px; padding: 8px 11px; font-size: 13px; font-weight: 700; cursor: pointer; }
    .meta { font-size: 12px; color: #b7b9ce; margin-bottom: 6px; word-break: break-word; }
    .stats { font-size: 12px; color: var(--muted); display: flex; flex-wrap: wrap; gap: 10px; }
    .code-box { background: #09090d; border: 1px dashed var(--purple); color: #c084fc; font-size: 20px; font-weight: 800; letter-spacing: 3px; text-align: center; padding: 10px; border-radius: 10px; margin: 8px 0; user-select: all; }
    .pill { font-size: 11px; padding: 3px 8px; border-radius: 999px; font-weight: 700; }
    .pill.bagli { background: var(--greenBg); color: var(--green); }
    .pill.kod_bekleniyor, .pill.kod_isteniyor, .pill.baglaniyor { background: rgba(124, 58, 237, 0.22); color: #c084fc; }
    .pill.hata, .pill.cikis_yapildi, .pill.baglanti_kesildi, .pill.eslesmedi { background: var(--redBg); color: var(--red); }
    .switch-lbl { display: inline-flex; align-items: center; gap: 8px; font-size: 12px; color: var(--muted); cursor: pointer; }
    .switch-lbl input { display: none; }
    .track { width: 42px; height: 22px; background: #262637; border-radius: 999px; position: relative; transition: 0.2s; }
    .track::after { content: ""; width: 16px; height: 16px; background: #fff; border-radius: 50%; position: absolute; top: 3px; left: 3px; transition: 0.2s; }
    .switch-lbl input:checked + .track { background: var(--purple); }
    .switch-lbl input:checked + .track::after { left: 23px; }
    .log-row { font-size: 12px; padding: 8px 6px; border-bottom: 1px solid #1b1b29; color: #d2d4e6; word-break: break-word; }
    .log-row:last-child { border-bottom: none; }
    .toast { position: fixed; bottom: 16px; left: 50%; transform: translateX(-50%); background: #19132b; border: 1px solid var(--purple); color: #fff; padding: 10px 16px; border-radius: 12px; font-size: 13px; font-weight: 700; display: none; z-index: 999; max-width: 92vw; }
    .hide { display: none; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="top-bar">
      <span>HESAP<strong id="mAcc">0</strong></span>
      <span>BOT<strong id="mBot">0</strong></span>
      <span>TOPLAM BOT<strong id="mTotalBot">0</strong></span>
      <span>AKTİF BOT<strong id="mActiveBot">0</strong></span>
    </div>

    <div class="hero">
      <div class="count" id="heroSent">0</div>
      <div class="sub">TOPLAM GÖNDERİ</div>
    </div>

    <div class="tabs">
      <button type="button" class="tab-btn" id="bTabAcc" onclick="setTab('accounts')">👤 Hesaplar</button>
      <button type="button" class="tab-btn active" id="bTabBot" onclick="setTab('bots')">🤖 Botlar</button>
      <button type="button" class="tab-btn" id="bTabLog" onclick="setTab('logs')">📋 Loglar</button>
      <button type="button" class="tab-btn" id="bTabRef" onclick="syncState(true)">🔄 Yenile</button>
    </div>

    <div id="secBots">
      <div class="card">
        <div class="card-hd">+ YENİ BOT EKLE</div>

        <div class="field">
          <label>🤖 Bot Adı</label>
          <input class="inp" id="inpBotName" placeholder="ornek_bot" />
        </div>

        <div class="field">
          <label>📱 WP Hesabı</label>
          <select class="sel" id="selAcc" onchange="renderGroupsDropdown()"></select>
        </div>

        <div class="field">
          <label>🎯 Hedef Grup JID veya Numara</label>
          <input class="inp" id="inpTarget" placeholder="1203630...@g.us veya 905551234567" oninput="delete this.dataset.subject" />
          <div class="group-row">
            <button type="button" class="btn-sm" onclick="fetchGroups()">📥 Hesaptan Grup Çek</button>
            <select class="sel" id="selGroup" onchange="selectFetchedGroup()">
              <option value="">Çekilen gruplar...</option>
            </select>
          </div>
        </div>

        <div class="field">
          <label>💬 Mesajlar (Her satır bir mesaj)</label>
          <textarea class="txt" id="inpMsgs" placeholder="Mesaj 1&#10;Mesaj 2&#10;Mesaj 3"></textarea>
        </div>

        <div class="grid-2">
          <div class="field">
            <label>⏱️ Aralık (ms)</label>
            <input class="inp" id="inpInterval" type="number" value="1500" min="250" />
          </div>
          <div class="field">
            <label>✍️ Typing (ms)</label>
            <input class="inp" id="inpTyping" type="number" value="1500" min="0" />
          </div>
        </div>

        <div class="field">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
            <label style="margin:0;">🏷️ Prefix</label>
            <label class="switch-lbl">
              <span>Aktif</span>
              <input type="checkbox" id="chkPrefix" />
              <span class="track"></span>
            </label>
          </div>
          <input class="inp" id="inpPrefix" placeholder="[TAG]" />
        </div>

        <div class="field">
          <label class="switch-lbl">
            <input type="checkbox" id="chkAutoStart" checked />
            <span class="track"></span>
            <span>Ekleyince hemen başlat (kalıcı)</span>
          </label>
        </div>

        <button type="button" class="btn-main" onclick="addBot()">+ Bot Ekle</button>
      </div>

      <div class="card">
        <div class="card-hd">🤖 BOT LİSTESİ</div>
        <div id="botListBox"></div>
      </div>
    </div>

    <div id="secAccounts" class="hide">
      <div class="card">
        <div class="card-hd">+ YENİ WP HESABI EKLE</div>
        <div class="field">
          <label>Hesap Adı</label>
          <input class="inp" id="inpAccLabel" placeholder="Hesap 1" />
        </div>
        <div class="field">
          <label>Telefon Numarası (Ülke koduyla, boşluksuz)</label>
          <input class="inp" id="inpAccPhone" placeholder="905551234567" />
        </div>
        <button type="button" class="btn-main" onclick="createAccount()">🔑 Pairing Kodu Oluştur</button>
      </div>

      <div class="card">
        <div class="card-hd">📱 HESAPLAR</div>
        <div id="accListBox"></div>
      </div>
    </div>

    <div id="secLogs" class="hide">
      <div class="card">
        <div class="card-hd">
          <span>📋 LOGLAR</span>
          <button type="button" class="btn-sm" onclick="wipeLogs()">Temizle</button>
        </div>
        <div id="logListBox"></div>
      </div>
    </div>
  </div>

  <div class="toast" id="toastBox"></div>

  <script>
    let appState = { accounts: [], bots: [], logs: [], totalSent: 0 };
    let groupsCache = {};

    function toast(msg) {
      const el = document.getElementById("toastBox");
      el.textContent = msg;
      el.style.display = "block";
      clearTimeout(window._tt);
      window._tt = setTimeout(() => { el.style.display = "none"; }, 2800);
    }

    function fmt(n) {
      return Number(n || 0).toLocaleString("tr-TR");
    }

    function esc(s) {
      return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function setTab(tab) {
      document.getElementById("secBots").classList.toggle("hide", tab !== "bots");
      document.getElementById("secAccounts").classList.toggle("hide", tab !== "accounts");
      document.getElementById("secLogs").classList.toggle("hide", tab !== "logs");

      document.getElementById("bTabBot").classList.toggle("active", tab === "bots");
      document.getElementById("bTabAcc").classList.toggle("active", tab === "accounts");
      document.getElementById("bTabLog").classList.toggle("active", tab === "logs");
    }

    function renderGroupsDropdown() {
      const accId = document.getElementById("selAcc").value;
      const sel = document.getElementById("selGroup");
      const list = groupsCache[accId] || [];
      sel.innerHTML = '<option value="">Çekilen gruplar...</option>';
      list.forEach((g) => {
        const opt = document.createElement("option");
        opt.value = g.id;
        opt.dataset.subject = g.subject;
        opt.textContent = `${g.subject} (${g.size})`;
        sel.appendChild(opt);
      });
    }

    function selectFetchedGroup() {
      const sel = document.getElementById("selGroup");
      const opt = sel.options[sel.selectedIndex];
      if (!opt || !opt.value) return;
      const inp = document.getElementById("inpTarget");
      inp.value = opt.value;
      inp.dataset.subject = opt.dataset.subject || opt.value;
    }

    function renderUI() {
      document.getElementById("mAcc").textContent = appState.accountCount || 0;
      document.getElementById("mBot").textContent = appState.botCount || 0;
      document.getElementById("mTotalBot").textContent = appState.botCount || 0;
      document.getElementById("mActiveBot").textContent = appState.activeBots || 0;
      document.getElementById("heroSent").textContent = fmt(appState.totalSent || 0);

      const selAcc = document.getElementById("selAcc");
      const oldAcc = selAcc.value;
      selAcc.innerHTML = '<option value="">Hesap seçin...</option>';
      (appState.accounts || []).forEach((a) => {
        const opt = document.createElement("option");
        opt.value = a.id;
        opt.textContent = `${a.label} (+${a.phone}) [${a.status}]`;
        selAcc.appendChild(opt);
      });
      if (oldAcc && (appState.accounts || []).some((a) => a.id === oldAcc)) {
        selAcc.value = oldAcc;
      } else if (appState.accounts && appState.accounts[0]) {
        selAcc.value = appState.accounts[0].id;
      }
      renderGroupsDropdown();

      const botBox = document.getElementById("botListBox");
      if (!appState.bots || !appState.bots.length) {
        botBox.innerHTML = '<div class="meta">Henüz bot yok.</div>';
      } else {
        botBox.innerHTML = appState.bots.map((b) => {
          const acc = (appState.accounts || []).find((a) => a.id === b.accountId);
          const accText = acc ? `${acc.label} (+${acc.phone})` : b.accountId;
          return `
            <div class="item">
              <div class="item-hd">
                <div class="item-title">
                  <span class="dot ${b.running ? "on" : "off"}"></span>
                  <span>${esc(b.name)}</span>
                </div>
                <div class="btns">
                  <button type="button" class="btn-toggle ${b.running ? "stop" : "start"}" onclick="toggleBot('${b.id}')">
                    ${b.running ? "⏹ Durdur" : "▶ Başlat"}
                  </button>
                  <button type="button" class="btn-del" onclick="removeBot('${b.id}')">🗑</button>
                </div>
              </div>
              <div class="meta">🎯 ${esc(b.targetName || b.targetJid)} | 💬 ${(b.messages || []).length} mesaj | 📱 ${esc(accText)}</div>
              <div class="stats">
                <span>📊 Gönderilen: <strong>${fmt(b.sentCount)}</strong></span>
                <span>Hata: <strong>${fmt(b.errorCount)}</strong></span>
                <span>Döngü: <strong>${fmt(b.loopCount)}</strong></span>
              </div>
            </div>
          `;
        }).join("");
      }

      const accBox = document.getElementById("accListBox");
      if (!appState.accounts || !appState.accounts.length) {
        accBox.innerHTML = '<div class="meta">Henüz hesap eklenmedi.</div>';
      } else {
        accBox.innerHTML = appState.accounts.map((a) => `
          <div class="item">
            <div class="item-hd">
              <div class="item-title">
                <span>${esc(a.label)}</span>
                <span class="pill ${esc(a.status)}">${esc(a.status)}</span>
              </div>
              <div class="btns">
                <button type="button" class="btn-sm" onclick="pairAgain('${a.id}', '${esc(a.phone)}')">🔑 Kod Al</button>
                <button type="button" class="btn-del" onclick="removeAccount('${a.id}')">🗑</button>
              </div>
            </div>
            <div class="meta">📞 +${esc(a.phone)}</div>
            ${a.pairingCode ? `<div class="code-box">${esc(a.pairingCode)}</div>` : ""}
            ${a.lastError ? `<div class="meta" style="color:var(--red);">⚠️ ${esc(a.lastError)}</div>` : ""}
          </div>
        `).join("");
      }

      const logBox = document.getElementById("logListBox");
      if (!appState.logs || !appState.logs.length) {
        logBox.innerHTML = '<div class="meta">Log yok.</div>';
      } else {
        logBox.innerHTML = appState.logs.map((l) => `
          <div class="log-row"><strong>[${esc(l.time)}]</strong> ${esc(l.text)}</div>
        `).join("");
      }
    }

    async function syncState(notify = false) {
      try {
        const res = await fetch("/api/state");
        appState = await res.json();
        renderUI();
        if (notify) toast("Güncellendi");
      } catch (_) {
        if (notify) toast("Güncellenemedi");
      }
    }

    async function createAccount() {
      const label = document.getElementById("inpAccLabel").value.trim();
      const phone = document.getElementById("inpAccPhone").value.trim();
      const res = await fetch("/api/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label, phone })
      });
      const data = await res.json();
      if (!res.ok) return toast(data.error || "Hata oluştu");
      document.getElementById("inpAccLabel").value = "";
      document.getElementById("inpAccPhone").value = "";
      toast("Pairing kodu oluşturuldu");
      await syncState();
    }

    async function pairAgain(id, phone) {
      const res = await fetch(`/api/accounts/${id}/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone })
      });
      const data = await res.json();
      if (!res.ok) return toast(data.error || "Kod alınamadı");
      toast("Yeni pairing kodu hazır");
      await syncState();
    }

    async function removeAccount(id) {
      if (!confirm("Bu hesabı silmek istiyor musunuz?")) return;
      await fetch(`/api/accounts/${id}`, { method: "DELETE" });
      toast("Hesap silindi");
      await syncState();
    }

    async function fetchGroups() {
      const accId = document.getElementById("selAcc").value;
      if (!accId) return toast("Önce hesap seçin");
      toast("Gruplar çekiliyor...");
      const res = await fetch(`/api/accounts/${accId}/groups`);
      const data = await res.json();
      if (!res.ok) return toast(data.error || "Gruplar çekilemedi");
      groupsCache[accId] = data.groups || [];
      renderGroupsDropdown();
      toast(`${(data.groups || []).length} grup bulundu`);
    }

    async function addBot() {
      const targetInp = document.getElementById("inpTarget");
      const payload = {
        name: document.getElementById("inpBotName").value.trim(),
        accountId: document.getElementById("selAcc").value,
        targetJid: targetInp.value.trim(),
        targetName: targetInp.dataset.subject || targetInp.value.trim(),
        messagesText: document.getElementById("inpMsgs").value,
        intervalMs: Number(document.getElementById("inpInterval").value) || 1000,
        typingMs: Number(document.getElementById("inpTyping").value) || 0,
        prefix: document.getElementById("inpPrefix").value.trim(),
        prefixEnabled: document.getElementById("chkPrefix").checked,
        autoStart: document.getElementById("chkAutoStart").checked
      };

      const res = await fetch("/api/bots", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) return toast(data.error || "Bot eklenemedi");
      document.getElementById("inpBotName").value = "";
      targetInp.value = "";
      delete targetInp.dataset.subject;
      toast("Bot eklendi");
      await syncState();
    }

    async function toggleBot(id) {
      const res = await fetch(`/api/bots/${id}/toggle`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) return toast(data.error || "İşlem başarısız");
      await syncState();
    }

    async function removeBot(id) {
      if (!confirm("Bu botu silmek istiyor musunuz?")) return;
      await fetch(`/api/bots/${id}`, { method: "DELETE" });
      toast("Bot silindi");
      await syncState();
    }

    async function wipeLogs() {
      await fetch("/api/logs", { method: "DELETE" });
      toast("Loglar temizlendi");
      await syncState();
    }

    syncState();
    setInterval(() => syncState(false), 3000);
  </script>
</body>
</html>`);
});

restoreOnBoot().then(() => {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`WP Panel aktif: http://0.0.0.0:${PORT}`);
  });
});
