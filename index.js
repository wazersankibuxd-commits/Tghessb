// Node 18 uyumlulugu icin global File polyfill (undici ReferenceError: File is not defined cozumu)
if (typeof globalThis.File === "undefined") {
  const { Blob } = require("buffer");
  class NodeFilePolyfill extends Blob {
    constructor(parts = [], name = "file", options = {}) {
      super(parts, options);
      this.name = String(name || "file");
      this.lastModified = Number(options.lastModified || Date.now());
    }
    get [Symbol.toStringTag]() {
      return "File";
    }
  }
  globalThis.File = NodeFilePolyfill;
}

const fs = require("fs");
const path = require("path");
const express = require("express");
const pino = require("pino");
const { Client: DiscordClient } = require("discord.js-selfbot-v13");
const { TelegramClient, Api } = require("telegram");
const { StringSession } = require("telegram/sessions");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require("@whiskeysockets/baileys");

const app = express();
app.use(express.json({ limit: "15mb" }));

const PORT = process.env.PORT || 3000;
const DATA_ROOT = process.env.RAILWAY_VOLUME_MOUNT_PATH
  ? path.join(path.resolve(process.env.RAILWAY_VOLUME_MOUNT_PATH), "guney-inat-tool")
  : (process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, "data"));

const WA_SESSIONS_DIR = path.join(DATA_ROOT, "wa-sessions");
const DB_FILE = path.join(DATA_ROOT, "state.json");

fs.mkdirSync(WA_SESSIONS_DIR, { recursive: true });
fs.mkdirSync(DATA_ROOT, { recursive: true });

const logger = pino({ level: "silent" });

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
      return {
        totalSent: Number(raw.totalSent) || 0,
        accounts: Array.isArray(raw.accounts) ? raw.accounts : [],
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
let saveTimer = null;

function saveState() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const tmp = DB_FILE + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
      fs.renameSync(tmp, DB_FILE);
    } catch (err) {
      console.error("State yazma hatasi:", err.message);
    }
  }, 120);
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

function cleanPhone(v) {
  return String(v || "").replace(/\D/g, "");
}

function detectBanOrMute(errMsg) {
  const m = String(errMsg || "").toLowerCase();
  if (m.includes("ban") || m.includes("kicked") || m.includes("user_banned") || m.includes("chat_write_forbidden") || m.includes("missing permissions") || m.includes("403")) {
    return "BAN";
  }
  if (m.includes("mute") || m.includes("slowmode") || m.includes("flood") || m.includes("rate limit") || m.includes("429") || m.includes("restricted")) {
    return "MUTE";
  }
  return "";
}

const waSockets = new Map();
const waStarting = new Set();
const dcClients = new Map();
const tgClients = new Map();
const tgPending = new Map();
const botLoops = new Map();

function getWaSessionDir(accountId) {
  return path.join(WA_SESSIONS_DIR, accountId);
}

function closeWaSocket(accountId) {
  const sock = waSockets.get(accountId);
  if (sock) {
    try {
      sock.ev.removeAllListeners();
      sock.end(undefined);
    } catch (_) {}
    waSockets.delete(accountId);
  }
}

async function connectWhatsapp(accountId, opts = {}) {
  const { requestCode = false, phone = "" } = opts;
  const acc = state.accounts.find((a) => a.id === accountId);
  if (!acc || waStarting.has(accountId)) return;
  waStarting.add(accountId);

  try {
    closeWaSocket(accountId);
    const sessionDir = getWaSessionDir(accountId);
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
      syncFullHistory: false,
      markOnlineOnConnect: false,
      browser: ["Ubuntu", "Chrome", "22.04.4"]
    });

    waSockets.set(accountId, sock);
    sock.ev.on("creds.update", saveCreds);

    if (requestCode && !authState.creds.registered) {
      const num = cleanPhone(phone || acc.phone);
      if (!num || num.length < 7) {
        acc.status = "hata";
        acc.lastError = "Ulke kodu ile gecerli telefon numarasi girin.";
        saveState();
        return;
      }
      acc.phone = num;
      saveState();

      setTimeout(async () => {
        const cur = state.accounts.find((a) => a.id === accountId);
        if (!cur) return;
        try {
          const raw = await sock.requestPairingCode(num);
          const clean = String(raw || "").replace(/[^A-Z0-9]/gi, "").toUpperCase();
          const formatted = clean.length === 8 ? clean.slice(0, 4) + "-" + clean.slice(4, 8) : (clean.match(/.{1,4}/g)?.join("-") || clean);
          cur.pairingCode = formatted;
          cur.status = "kod_bekleniyor";
          cur.lastError = "";
          saveState();
          addLog("info", "[WA:" + cur.label + "] 8 haneli kod: " + formatted);
        } catch (err) {
          cur.status = "hata";
          cur.lastError = err?.message || "Kod alinamadi";
          saveState();
          addLog("error", "[WA:" + cur.label + "] Kod hatasi: " + cur.lastError);
        }
      }, 1600);
    }

    sock.ev.on("connection.update", (u) => {
      const cur = state.accounts.find((a) => a.id === accountId);
      if (!cur) return;
      if (u.connection === "open") {
        cur.status = "bagli";
        cur.pairingCode = "";
        cur.lastError = "";
        const digits = sock.user?.id ? sock.user.id.split(":")[0].split("@")[0] : "";
        if (digits) cur.phone = digits;
        saveState();
        addLog("success", "[WA:" + cur.label + "] Baglandi.");
      } else if (u.connection === "close") {
        const code = u.lastDisconnect?.error?.output?.statusCode;
        const loggedOut = code === DisconnectReason.loggedOut;
        cur.status = loggedOut ? "cikis_yapildi" : "baglanti_kesildi";
        if (loggedOut) {
          cur.pairingCode = "";
          cur.lastError = "Oturum kapandi; Yeni Kod ile eslestirin.";
          fs.rmSync(sessionDir, { recursive: true, force: true });
        }
        saveState();
        if (!loggedOut) {
          setTimeout(() => connectWhatsapp(accountId).catch(() => {}), 4000);
        }
      }
    });
  } catch (err) {
    acc.status = "hata";
    acc.lastError = err?.message || "WhatsApp hatasi";
    saveState();
  } finally {
    waStarting.delete(accountId);
  }
}

async function connectDiscord(accountId) {
  const acc = state.accounts.find((a) => a.id === accountId);
  if (!acc || !acc.token) return;

  const prev = dcClients.get(accountId);
  if (prev) {
    try { prev.destroy(); } catch (_) {}
    dcClients.delete(accountId);
  }

  acc.status = "baglaniyor";
  acc.lastError = "";
  saveState();

  try {
    const client = new DiscordClient({ checkUpdate: false });
    dcClients.set(accountId, client);

    client.on("ready", () => {
      const cur = state.accounts.find((a) => a.id === accountId);
      if (!cur) return;
      cur.status = "bagli";
      cur.lastError = "";
      saveState();
      addLog("success", "[DC:" + cur.label + "] " + (client.user?.tag || "Hazir"));
    });

    client.on("error", (err) => {
      const cur = state.accounts.find((a) => a.id === accountId);
      if (!cur) return;
      cur.lastError = err?.message || "Discord hatasi";
      const p = detectBanOrMute(cur.lastError);
      if (p) cur.punishment = p;
      saveState();
    });

    await client.login(acc.token);
  } catch (err) {
    acc.status = "hata";
    acc.lastError = err?.message || "Discord giris hatasi";
    const p = detectBanOrMute(acc.lastError);
    if (p) acc.punishment = p;
    saveState();
    addLog("error", "[DC:" + acc.label + "] " + acc.lastError);
  }
}

async function connectTelegramSaved(accountId) {
  const acc = state.accounts.find((a) => a.id === accountId);
  if (!acc) return;

  const prev = tgClients.get(accountId);
  if (prev) {
    try { await prev.disconnect(); } catch (_) {}
    tgClients.delete(accountId);
  }

  acc.status = "baglaniyor";
  acc.lastError = "";
  saveState();

  try {
    const apiId = Number(acc.apiId) || 2040;
    const apiHash = String(acc.apiHash || "b18441a1ff607e10a989891a5462e627").trim();
    const client = new TelegramClient(new StringSession(acc.sessionString || ""), apiId, apiHash, {
      connectionRetries: 5
    });

    if (acc.botToken && !acc.sessionString) {
      await client.start({ botAuthToken: acc.botToken });
      acc.sessionString = client.session.save();
    } else {
      await client.connect();
    }

    tgClients.set(accountId, client);
    acc.status = "bagli";
    saveState();
    addLog("success", "[TG:" + acc.label + "] Baglandi.");
  } catch (err) {
    acc.status = "hata";
    acc.lastError = err?.message || "Telegram baglanti hatasi";
    saveState();
    addLog("error", "[TG:" + acc.label + "] " + acc.lastError);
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

async function sendTypingIndicator(bot, targetId, typingSec) {
  const sec = Number(typingSec) > 0 ? Number(typingSec) : Math.min(2.5, Math.max(0.4, (Number(bot.intervalSec) || 2) * 0.35));
  const ms = Math.min(8000, Math.round(sec * 1000));
  if (ms <= 0) return;

  try {
    if (bot.platform === "whatsapp") {
      const sock = waSockets.get(bot.accountId);
      if (sock) {
        await sock.presenceSubscribe(targetId);
        await sock.sendPresenceUpdate("composing", targetId);
        await new Promise((r) => setTimeout(r, ms));
        await sock.sendPresenceUpdate("paused", targetId);
      }
    } else if (bot.platform === "discord") {
      const client = dcClients.get(bot.accountId);
      const ch = client ? await client.channels.fetch(targetId).catch(() => null) : null;
      if (ch && typeof ch.sendTyping === "function") {
        await ch.sendTyping().catch(() => {});
        await new Promise((r) => setTimeout(r, ms));
      }
    } else if (bot.platform === "telegram") {
      const client = tgClients.get(bot.accountId);
      if (client) {
        await client.invoke(new Api.messages.SetTyping({
          peer: targetId,
          action: new Api.SendMessageTypingAction()
        })).catch(() => {});
        await new Promise((r) => setTimeout(r, ms));
      }
    }
  } catch (_) {}
}

async function dispatchMessage(bot, text) {
  const acc = state.accounts.find((a) => a.id === bot.accountId);
  if (!acc || acc.status !== "bagli") {
    throw new Error("Hesap bagli degil");
  }

  if (bot.platform === "whatsapp") {
    const sock = waSockets.get(bot.accountId);
    if (!sock) throw new Error("WhatsApp soketi kapali");
    const raw = String(bot.targetId || "").trim();
    const digits = raw.replace(/\D/g, "");
    const jid = raw.includes("@") ? raw : (digits.length >= 15 ? digits + "@g.us" : digits + "@s.whatsapp.net");
    await sendTypingIndicator(bot, jid, bot.typingSec);
    await sock.sendMessage(jid, { text });
    return;
  }

  if (bot.platform === "discord") {
    const client = dcClients.get(bot.accountId);
    if (!client) throw new Error("Discord istemcisi kapali");
    const chId = String(bot.targetId || "").trim();
    const ch = await client.channels.fetch(chId);
    if (!ch || typeof ch.send !== "function") throw new Error("Kanal bulunamadi");
    await sendTypingIndicator(bot, chId, bot.typingSec);
    await ch.send(text);
    return;
  }

  if (bot.platform === "telegram") {
    const client = tgClients.get(bot.accountId);
    if (!client) throw new Error("Telegram istemcisi kapali");
    const peerRaw = String(bot.targetId || "").trim();
    const peer = /^-?\d+$/.test(peerRaw) ? Number(peerRaw) : peerRaw;
    await sendTypingIndicator(bot, peer, bot.typingSec);
    await client.sendMessage(peer, { message: text });
  }
}

function startBot(botId) {
  stopBot(botId, false);
  const bot = state.bots.find((b) => b.id === botId);
  if (!bot) return;

  bot.running = true;
  saveState();
  addLog("info", "[" + bot.name + "] Baslatildi (" + bot.platform + ")");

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
      b.running = false;
      b.errorCount = (b.errorCount || 0) + 1;
      saveState();
      stopBot(botId, true);
      return;
    }

    try {
      const line = lines[ctrl.idx % lines.length];
      ctrl.idx += 1;
      if (ctrl.idx % lines.length === 0) {
        b.loopCount = (b.loopCount || 0) + 1;
      }
      await dispatchMessage(b, line);
      b.sentCount = (b.sentCount || 0) + 1;
      state.totalSent = (state.totalSent || 0) + 1;
      saveState();
    } catch (err) {
      b.errorCount = (b.errorCount || 0) + 1;
      const msg = err?.message || "Gonderim hatasi";
      const detected = detectBanOrMute(msg);
      if (detected) {
        b.punishment = detected;
        const acc = state.accounts.find((a) => a.id === b.accountId);
        if (acc) acc.punishment = detected;
      }
      saveState();
      addLog("error", "[" + b.name + "] " + msg);
    }

    if (ctrl.stopped) return;
    const still = state.bots.find((x) => x.id === botId);
    if (!still || !still.running) {
      stopBot(botId, true);
      return;
    }

    const delayMs = Math.max(500, Math.round((Number(still.intervalSec) || 2) * 1000));
    ctrl.timer = setTimeout(tick, delayMs);
  };

  tick();
}

app.get("/health", (req, res) => res.json({ ok: true }));

app.get("/api/state", (req, res) => {
  res.json({
    totalSent: state.totalSent,
    accounts: state.accounts.map((a) => ({
      id: a.id,
      platform: a.platform,
      mode: a.mode,
      label: a.label,
      phone: a.phone || "",
      status: a.status,
      pairingCode: a.pairingCode || "",
      punishment: a.punishment || "",
      lastError: a.lastError || ""
    })),
    bots: state.bots,
    logs: state.logs
  });
});

app.post("/api/discord/accounts", async (req, res) => {
  const token = String(req.body.token || "").trim();
  if (!token) return res.status(400).json({ error: "Discord hesap token girin." });
  const label = String(req.body.label || "").trim() || ("DC_" + (state.accounts.length + 1));
  const id = "dc_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
  const acc = {
    id,
    platform: "discord",
    mode: "hesap_token",
    label,
    token,
    status: "baglaniyor",
    punishment: "",
    lastError: ""
  };
  state.accounts.unshift(acc);
  saveState();
  await connectDiscord(id);
  res.json({ account: acc });
});

app.get("/api/discord/accounts/:id/channels", async (req, res) => {
  const client = dcClients.get(req.params.id);
  if (!client) return res.status(400).json({ error: "Discord hesabi bagli degil." });
  try {
    const channels = [];
    for (const [, ch] of client.channels.cache) {
      if (ch && typeof ch.send === "function") {
        channels.push({
          id: ch.id,
          name: ch.name || ch.recipient?.username || ch.id
        });
      }
    }
    res.json({ channels });
  } catch (err) {
    res.status(500).json({ error: err?.message || "Kanallar alinamadi." });
  }
});

app.post("/api/whatsapp/accounts", async (req, res) => {
  const phone = cleanPhone(req.body.phone);
  if (!phone || phone.length < 7) {
    return res.status(400).json({ error: "Ulke kodu ile gecerli numara girin." });
  }
  const label = String(req.body.label || "").trim() || ("WA_" + (state.accounts.length + 1));
  const id = "wa_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
  const acc = {
    id,
    platform: "whatsapp",
    mode: "8_haneli_kod",
    label,
    phone,
    status: "baglaniyor",
    pairingCode: "",
    punishment: "",
    lastError: ""
  };
  state.accounts.unshift(acc);
  saveState();
  await connectWhatsapp(id, { requestCode: true, phone });
  for (let i = 0; i < 16; i++) {
    const cur = state.accounts.find((a) => a.id === id);
    if (cur?.pairingCode || cur?.status === "hata" || cur?.status === "bagli") break;
    await new Promise((r) => setTimeout(r, 400));
  }
  res.json({ account: state.accounts.find((a) => a.id === id) });
});

app.post("/api/whatsapp/accounts/:id/pair", async (req, res) => {
  const acc = state.accounts.find((a) => a.id === req.params.id);
  if (!acc) return res.status(404).json({ error: "Hesap bulunamadi." });
  const phone = cleanPhone(req.body.phone || acc.phone);
  closeWaSocket(acc.id);
  fs.rmSync(getWaSessionDir(acc.id), { recursive: true, force: true });
  acc.phone = phone;
  acc.pairingCode = "";
  acc.lastError = "";
  acc.status = "baglaniyor";
  saveState();
  await connectWhatsapp(acc.id, { requestCode: true, phone });
  for (let i = 0; i < 16; i++) {
    const cur = state.accounts.find((a) => a.id === acc.id);
    if (cur?.pairingCode || cur?.status === "hata" || cur?.status === "bagli") break;
    await new Promise((r) => setTimeout(r, 400));
  }
  res.json({ account: state.accounts.find((a) => a.id === acc.id) });
});

app.get("/api/whatsapp/accounts/:id/groups", async (req, res) => {
  const sock = waSockets.get(req.params.id);
  const acc = state.accounts.find((a) => a.id === req.params.id);
  if (!sock || acc?.status !== "bagli") {
    return res.status(400).json({ error: "WhatsApp hesabi bagli degil." });
  }
  try {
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
    res.status(500).json({ error: err?.message || "Gruplar cekilemedi." });
  }
});

app.post("/api/telegram/bot-login", async (req, res) => {
  const botToken = String(req.body.botToken || "").trim();
  if (!botToken) return res.status(400).json({ error: "Bot token girin." });
  const apiId = Number(req.body.apiId) || 2040;
  const apiHash = String(req.body.apiHash || "b18441a1ff607e10a989891a5462e627").trim();
  const label = String(req.body.label || "").trim() || ("TG_Bot_" + (state.accounts.length + 1));
  const id = "tg_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
  const acc = {
    id,
    platform: "telegram",
    mode: "bot_token",
    label,
    apiId,
    apiHash,
    botToken,
    sessionString: "",
    status: "baglaniyor",
    punishment: "",
    lastError: ""
  };
  state.accounts.unshift(acc);
  saveState();
  await connectTelegramSaved(id);
  res.json({ account: state.accounts.find((a) => a.id === id) });
});

app.post("/api/telegram/send-code", async (req, res) => {
  const phone = String(req.body.phone || "").trim();
  if (!phone) return res.status(400).json({ error: "Telefon numarasi girin." });
  const apiId = Number(req.body.apiId) || 2040;
  const apiHash = String(req.body.apiHash || "b18441a1ff607e10a989891a5462e627").trim();
  const label = String(req.body.label || "").trim() || phone;

  try {
    const client = new TelegramClient(new StringSession(""), apiId, apiHash, { connectionRetries: 5 });
    await client.connect();
    const sent = await client.sendCode({ apiId, apiHash }, phone);
    tgPending.set(phone, { client, phone, apiId, apiHash, label, phoneCodeHash: sent.phoneCodeHash });

    let acc = state.accounts.find((a) => a.platform === "telegram" && a.phone === phone);
    if (!acc) {
      acc = {
        id: "tg_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
        platform: "telegram",
        mode: "telefon_2fa",
        label,
        phone,
        apiId,
        apiHash,
        sessionString: "",
        status: "kod_bekleniyor",
        punishment: "",
        lastError: ""
      };
      state.accounts.unshift(acc);
    } else {
      acc.status = "kod_bekleniyor";
      acc.lastError = "";
    }
    saveState();
    addLog("info", "[TG:" + label + "] Dogrulama kodu gonderildi.");
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err?.message || "Kod gonderilemedi." });
  }
});

app.post("/api/telegram/verify", async (req, res) => {
  const phone = String(req.body.phone || "").trim();
  const code = String(req.body.code || "").trim();
  const password = String(req.body.password || "");
  const pending = tgPending.get(phone);
  if (!pending) return res.status(400).json({ error: "Once kod gonderin." });

  try {
    await pending.client.invoke(new Api.auth.SignIn({
      phoneNumber: phone,
      phoneCodeHash: pending.phoneCodeHash,
      phoneCode: code
    }));
  } catch (err) {
    if (String(err?.errorMessage || "").includes("SESSION_PASSWORD_NEEDED") || String(err?.message || "").includes("PASSWORD")) {
      if (!password) {
        return res.status(400).json({ error: "2FA sifresi gerekli." });
      }
      await pending.client.signInWithPassword({ apiId: pending.apiId, apiHash: pending.apiHash }, {
        password: async () => password,
        onError: (e) => { throw e; }
      });
    } else {
      return res.status(400).json({ error: err?.message || "Kod gecersiz." });
    }
  }

  const sess = pending.client.session.save();
  tgPending.delete(phone);

  let acc = state.accounts.find((a) => a.platform === "telegram" && a.phone === phone);
  if (!acc) {
    acc = {
      id: "tg_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
      platform: "telegram",
      mode: "telefon_2fa",
      label: pending.label,
      phone,
      apiId: pending.apiId,
      apiHash: pending.apiHash,
      sessionString: sess,
      status: "bagli",
      punishment: "",
      lastError: ""
    };
    state.accounts.unshift(acc);
  } else {
    acc.sessionString = sess;
    acc.status = "bagli";
    acc.lastError = "";
  }
  tgClients.set(acc.id, pending.client);
  saveState();
  addLog("success", "[TG:" + acc.label + "] Giris basarili.");
  res.json({ account: acc });
});

app.delete("/api/accounts/:id", async (req, res) => {
  const id = req.params.id;
  const idx = state.accounts.findIndex((a) => a.id === id);
  if (idx === -1) return res.status(404).json({ error: "Hesap bulunamadi." });

  state.bots.filter((b) => b.accountId === id).forEach((b) => stopBot(b.id, true));
  closeWaSocket(id);
  fs.rmSync(getWaSessionDir(id), { recursive: true, force: true });

  const dc = dcClients.get(id);
  if (dc) {
    try { dc.destroy(); } catch (_) {}
    dcClients.delete(id);
  }
  const tg = tgClients.get(id);
  if (tg) {
    try { await tg.disconnect(); } catch (_) {}
    tgClients.delete(id);
  }

  state.accounts.splice(idx, 1);
  saveState();
  res.json({ ok: true });
});

app.post("/api/bots", (req, res) => {
  const platform = String(req.body.platform || "").trim();
  const accountId = String(req.body.accountId || "").trim();
  const targetId = String(req.body.targetId || "").trim();
  const targetName = String(req.body.targetName || "").trim() || targetId;
  const name = String(req.body.name || "").trim() || ("Bot_" + (state.bots.length + 1));
  const messages = String(req.body.messagesText || "")
    .split(/\r?\n/)
    .map((m) => m.trim())
    .filter(Boolean);
  const intervalSec = Math.max(0.5, Number(req.body.intervalSec) || 2);
  const typingSec = Math.max(0, Number(req.body.typingSec) || 0);
  const autoStart = Boolean(req.body.autoStart);

  if (!accountId || !state.accounts.some((a) => a.id === accountId)) {
    return res.status(400).json({ error: "Gecerli bir hesap secin." });
  }
  if (!targetId) {
    return res.status(400).json({ error: "Hedef kanal / grup / chat ID girin." });
  }
  if (!messages.length) {
    return res.status(400).json({ error: "En az bir mesaj satiri girin." });
  }

  const bot = {
    id: "bot_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
    platform,
    name,
    accountId,
    targetId,
    targetName,
    messages,
    intervalSec,
    typingSec,
    running: false,
    punishment: "",
    sentCount: 0,
    errorCount: 0,
    loopCount: 0
  };

  state.bots.unshift(bot);
  saveState();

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
  res.json({ bot });
});

app.post("/api/bots/:id/punishment", (req, res) => {
  const bot = state.bots.find((b) => b.id === req.params.id);
  if (!bot) return res.status(404).json({ error: "Bot bulunamadi." });
  const val = String(req.body.punishment || "").toUpperCase();
  bot.punishment = bot.punishment === val ? "" : (val === "BAN" || val === "MUTE" ? val : "");
  saveState();
  res.json({ bot });
});

app.delete("/api/bots/:id", (req, res) => {
  const idx = state.bots.findIndex((b) => b.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: "Bot bulunamadi." });
  const [removed] = state.bots.splice(idx, 1);
  stopBot(removed.id, false);
  saveState();
  res.json({ ok: true });
});

app.delete("/api/logs", (req, res) => {
  state.logs = [];
  saveState();
  res.json({ ok: true });
});

const INDEX_HTML = Buffer.from("PCFET0NUWVBFIGh0bWw+CjxodG1sIGxhbmc9InRyIj4KPGhlYWQ+CiAgPG1ldGEgY2hhcnNldD0iVVRGLTgiIC8+CiAgPG1ldGEgbmFtZT0idmlld3BvcnQiIGNvbnRlbnQ9IndpZHRoPWRldmljZS13aWR0aCwgaW5pdGlhbC1zY2FsZT0xLjAiIC8+CiAgPHRpdGxlPkdVTkVZIMSwTkFUIFRPT0w8L3RpdGxlPgogIDxsaW5rIHJlbD0icHJlY29ubmVjdCIgaHJlZj0iaHR0cHM6Ly9mb250cy5nb29nbGVhcGlzLmNvbSIgLz4KICA8bGluayByZWw9InByZWNvbm5lY3QiIGhyZWY9Imh0dHBzOi8vZm9udHMuZ3N0YXRpYy5jb20iIGNyb3Nzb3JpZ2luIC8+CiAgPGxpbmsgaHJlZj0iaHR0cHM6Ly9mb250cy5nb29nbGVhcGlzLmNvbS9jc3MyP2ZhbWlseT1DaW56ZWw6d2dodEA2MDA7NzAwOzgwMCZmYW1pbHk9SmV0QnJhaW5zK01vbm86d2dodEA0MDA7NjAwOzcwMCZmYW1pbHk9UGx1cytKYWthcnRhK1NhbnM6d2dodEA0MDA7NTAwOzYwMDs3MDAmZGlzcGxheT1zd2FwIiByZWw9InN0eWxlc2hlZXQiIC8+CiAgPHN0eWxlPgogICAgOnJvb3QgewogICAgICAtLWJnOiAjMDAwMDAwOwogICAgICAtLXN1cmZhY2U6ICMwOTA5MGI7CiAgICAgIC0tc3VyZmFjZTI6ICMxMTExMTU7CiAgICAgIC0tbGluZTogIzIzMjMyOTsKICAgICAgLS1saW5lU29mdDogIzE2MTYxYjsKICAgICAgLS1pbms6ICNmZmZmZmY7CiAgICAgIC0tc3ViOiAjYTFhMWFhOwogICAgICAtLWRpbTogIzY2NjY3MjsKICAgICAgLS1saXZlOiAjMTBiOTgxOwogICAgICAtLWxpdmVCZzogcmdiYSgxNiwgMTg1LCAxMjksIDAuMTIpOwogICAgICAtLXdhcm46ICNmNTllMGI7CiAgICAgIC0td2FybkJnOiByZ2JhKDI0NSwgMTU4LCAxMSwgMC4xMik7CiAgICAgIC0tZXJyOiAjZWY0NDQ0OwogICAgICAtLWVyckJnOiByZ2JhKDIzOSwgNjgsIDY4LCAwLjE2KTsKICAgICAgLS1sdXg6ICJDaW56ZWwiLCBHZW9yZ2lhLCAiVGltZXMgTmV3IFJvbWFuIiwgc2VyaWY7CiAgICAgIC0tc2FuczogIlBsdXMgSmFrYXJ0YSBTYW5zIiwgLWFwcGxlLXN5c3RlbSwgQmxpbmtNYWNTeXN0ZW1Gb250LCBzYW5zLXNlcmlmOwogICAgICAtLW1vbm86ICJKZXRCcmFpbnMgTW9ubyIsIHVpLW1vbm9zcGFjZSwgU0ZNb25vLVJlZ3VsYXIsIE1lbmxvLCBtb25vc3BhY2U7CiAgICB9CgogICAgKiB7IGJveC1zaXppbmc6IGJvcmRlci1ib3g7IG1hcmdpbjogMDsgcGFkZGluZzogMDsgfQoKICAgIGh0bWwsIGJvZHkgewogICAgICBiYWNrZ3JvdW5kOiB2YXIoLS1iZyk7CiAgICAgIGNvbG9yOiB2YXIoLS1pbmspOwogICAgICBmb250LWZhbWlseTogdmFyKC0tc2Fucyk7CiAgICAgIG1pbi1oZWlnaHQ6IDEwMHZoOwogICAgICAtd2Via2l0LWZvbnQtc21vb3RoaW5nOiBhbnRpYWxpYXNlZDsKICAgIH0KCiAgICAuZHJhd2VyLWJhY2tkcm9wIHsKICAgICAgcG9zaXRpb246IGZpeGVkOwogICAgICBpbnNldDogMDsKICAgICAgYmFja2dyb3VuZDogcmdiYSgwLCAwLCAwLCAwLjcyKTsKICAgICAgYmFja2Ryb3AtZmlsdGVyOiBibHVyKDNweCk7CiAgICAgIHotaW5kZXg6IDgwOwogICAgICBkaXNwbGF5OiBub25lOwogICAgfQoKICAgIC5kcmF3ZXItYmFja2Ryb3Aub3BlbiB7IGRpc3BsYXk6IGJsb2NrOyB9CgogICAgLmRyYXdlciB7CiAgICAgIHBvc2l0aW9uOiBmaXhlZDsKICAgICAgdG9wOiAwOwogICAgICBsZWZ0OiAwOwogICAgICBib3R0b206IDA7CiAgICAgIHdpZHRoOiAyNzJweDsKICAgICAgYmFja2dyb3VuZDogdmFyKC0tc3VyZmFjZSk7CiAgICAgIGJvcmRlci1yaWdodDogMXB4IHNvbGlkIHZhcigtLWxpbmUpOwogICAgICB6LWluZGV4OiA5MDsKICAgICAgdHJhbnNmb3JtOiB0cmFuc2xhdGVYKC0xMDAlKTsKICAgICAgdHJhbnNpdGlvbjogdHJhbnNmb3JtIDAuMnMgZWFzZTsKICAgICAgZGlzcGxheTogZmxleDsKICAgICAgZmxleC1kaXJlY3Rpb246IGNvbHVtbjsKICAgICAgcGFkZGluZzogMThweCAxNHB4OwogICAgfQoKICAgIC5kcmF3ZXIub3BlbiB7IHRyYW5zZm9ybTogdHJhbnNsYXRlWCgwKTsgfQoKICAgIC5kcmF3ZXItaGVhZCB7CiAgICAgIGRpc3BsYXk6IGZsZXg7CiAgICAgIGFsaWduLWl0ZW1zOiBjZW50ZXI7CiAgICAgIGp1c3RpZnktY29udGVudDogc3BhY2UtYmV0d2VlbjsKICAgICAgcGFkZGluZy1ib3R0b206IDE0cHg7CiAgICAgIG1hcmdpbi1ib3R0b206IDE0cHg7CiAgICAgIGJvcmRlci1ib3R0b206IDFweCBzb2xpZCB2YXIoLS1saW5lU29mdCk7CiAgICAgIGZvbnQtZmFtaWx5OiB2YXIoLS1tb25vKTsKICAgICAgZm9udC1zaXplOiAxMXB4OwogICAgICBsZXR0ZXItc3BhY2luZzogMC4xMmVtOwogICAgICB0ZXh0LXRyYW5zZm9ybTogdXBwZXJjYXNlOwogICAgICBjb2xvcjogdmFyKC0tc3ViKTsKICAgIH0KCiAgICAuZHJhd2VyLWNsb3NlIHsKICAgICAgYmFja2dyb3VuZDogdmFyKC0tc3VyZmFjZTIpOwogICAgICBib3JkZXI6IDFweCBzb2xpZCB2YXIoLS1saW5lKTsKICAgICAgY29sb3I6IHZhcigtLWluayk7CiAgICAgIGJvcmRlci1yYWRpdXM6IDRweDsKICAgICAgcGFkZGluZzogNHB4IDhweDsKICAgICAgZm9udC1mYW1pbHk6IHZhcigtLW1vbm8pOwogICAgICBmb250LXNpemU6IDExcHg7CiAgICAgIGN1cnNvcjogcG9pbnRlcjsKICAgIH0KCiAgICAuZHJhd2VyLWl0ZW0gewogICAgICB3aWR0aDogMTAwJTsKICAgICAgdGV4dC1hbGlnbjogbGVmdDsKICAgICAgYmFja2dyb3VuZDogdHJhbnNwYXJlbnQ7CiAgICAgIGJvcmRlcjogMXB4IHNvbGlkIHRyYW5zcGFyZW50OwogICAgICBib3JkZXItcmFkaXVzOiA1cHg7CiAgICAgIHBhZGRpbmc6IDExcHggMTJweDsKICAgICAgbWFyZ2luLWJvdHRvbTogNnB4OwogICAgICBjb2xvcjogdmFyKC0tc3ViKTsKICAgICAgZm9udC1mYW1pbHk6IHZhcigtLW1vbm8pOwogICAgICBmb250LXNpemU6IDEycHg7CiAgICAgIGZvbnQtd2VpZ2h0OiA2MDA7CiAgICAgIGxldHRlci1zcGFjaW5nOiAwLjA2ZW07CiAgICAgIHRleHQtdHJhbnNmb3JtOiB1cHBlcmNhc2U7CiAgICAgIGN1cnNvcjogcG9pbnRlcjsKICAgICAgZGlzcGxheTogZmxleDsKICAgICAgYWxpZ24taXRlbXM6IGNlbnRlcjsKICAgICAganVzdGlmeS1jb250ZW50OiBzcGFjZS1iZXR3ZWVuOwogICAgfQoKICAgIC5kcmF3ZXItaXRlbTpob3ZlciB7CiAgICAgIGJhY2tncm91bmQ6IHZhcigtLXN1cmZhY2UyKTsKICAgICAgY29sb3I6IHZhcigtLWluayk7CiAgICB9CgogICAgLmRyYXdlci1pdGVtLmFjdGl2ZSB7CiAgICAgIGJhY2tncm91bmQ6IHZhcigtLWluayk7CiAgICAgIGNvbG9yOiB2YXIoLS1iZyk7CiAgICAgIGZvbnQtd2VpZ2h0OiA3MDA7CiAgICB9CgogICAgLnNoZWxsIHsKICAgICAgbWF4LXdpZHRoOiAxMDIwcHg7CiAgICAgIG1hcmdpbjogMCBhdXRvOwogICAgICBwYWRkaW5nOiAxNHB4IDE0cHggNzJweDsKICAgIH0KCiAgICAudG9wYmFyIHsKICAgICAgZGlzcGxheTogZmxleDsKICAgICAgZmxleC13cmFwOiB3cmFwOwogICAgICBhbGlnbi1pdGVtczogY2VudGVyOwogICAgICBqdXN0aWZ5LWNvbnRlbnQ6IHNwYWNlLWJldHdlZW47CiAgICAgIGdhcDogMTJweDsKICAgICAgcGFkZGluZzogMTRweCAxNnB4OwogICAgICBiYWNrZ3JvdW5kOiB2YXIoLS1zdXJmYWNlKTsKICAgICAgYm9yZGVyOiAxcHggc29saWQgdmFyKC0tbGluZSk7CiAgICAgIGJvcmRlci1yYWRpdXM6IDZweDsKICAgICAgbWFyZ2luLWJvdHRvbTogMTJweDsKICAgIH0KCiAgICAuYnJhbmQtY2x1c3RlciB7CiAgICAgIGRpc3BsYXk6IGZsZXg7CiAgICAgIGFsaWduLWl0ZW1zOiBjZW50ZXI7CiAgICAgIGdhcDogMTJweDsKICAgICAgZmxleC13cmFwOiB3cmFwOwogICAgfQoKICAgIC5oYW1idXJnZXIgewogICAgICB3aWR0aDogMzhweDsKICAgICAgaGVpZ2h0OiAzOHB4OwogICAgICBiYWNrZ3JvdW5kOiB2YXIoLS1zdXJmYWNlMik7CiAgICAgIGJvcmRlcjogMXB4IHNvbGlkIHZhcigtLWxpbmUpOwogICAgICBib3JkZXItcmFkaXVzOiA1cHg7CiAgICAgIGNvbG9yOiB2YXIoLS1pbmspOwogICAgICBmb250LXNpemU6IDE3cHg7CiAgICAgIGN1cnNvcjogcG9pbnRlcjsKICAgICAgZGlzcGxheTogaW5saW5lLWZsZXg7CiAgICAgIGFsaWduLWl0ZW1zOiBjZW50ZXI7CiAgICAgIGp1c3RpZnktY29udGVudDogY2VudGVyOwogICAgfQoKICAgIC5oYW1idXJnZXI6aG92ZXIgeyBib3JkZXItY29sb3I6IHZhcigtLWluayk7IH0KCiAgICAubWV0YWwtbG9nbyB7CiAgICAgIGRpc3BsYXk6IGlubGluZS1mbGV4OwogICAgICBhbGlnbi1pdGVtczogY2VudGVyOwogICAgICBnYXA6IDhweDsKICAgICAgcGFkZGluZzogNnB4IDEycHg7CiAgICAgIGJvcmRlci1yYWRpdXM6IDVweDsKICAgICAgYmFja2dyb3VuZDogbGluZWFyLWdyYWRpZW50KDE0NWRlZywgIzJhMmIzMCAwJSwgIzExMTIxNiA0OCUsICMyNjI3MmMgMTAwJSk7CiAgICAgIGJvcmRlcjogMXB4IHNvbGlkICM0ODRhNTI7CiAgICAgIGJveC1zaGFkb3c6IGluc2V0IDAgMXB4IDAgcmdiYSgyNTUsMjU1LDI1NSwwLjIyKSwgMCA0cHggMTRweCByZ2JhKDAsMCwwLDAuNjUpOwogICAgfQoKICAgIC5tZXRhbC1wbGF0ZSB7CiAgICAgIGZvbnQtZmFtaWx5OiB2YXIoLS1sdXgpOwogICAgICBmb250LXNpemU6IDEzcHg7CiAgICAgIGZvbnQtd2VpZ2h0OiA4MDA7CiAgICAgIGxldHRlci1zcGFjaW5nOiAwLjJlbTsKICAgICAgdGV4dC10cmFuc2Zvcm06IHVwcGVyY2FzZTsKICAgICAgYmFja2dyb3VuZDogbGluZWFyLWdyYWRpZW50KDE4MGRlZywgI2ZmZmZmZiAwJSwgI2NiZDVlMSA0NSUsICM3MTcxN2EgMTAwJSk7CiAgICAgIC13ZWJraXQtYmFja2dyb3VuZC1jbGlwOiB0ZXh0OwogICAgICAtd2Via2l0LXRleHQtZmlsbC1jb2xvcjogdHJhbnNwYXJlbnQ7CiAgICB9CgogICAgLmhlcm8tdGl0bGUgewogICAgICBmb250LWZhbWlseTogdmFyKC0tbHV4KTsKICAgICAgZm9udC1zaXplOiAxOHB4OwogICAgICBmb250LXdlaWdodDogNzAwOwogICAgICBsZXR0ZXItc3BhY2luZzogMC4xNGVtOwogICAgICB0ZXh0LXRyYW5zZm9ybTogdXBwZXJjYXNlOwogICAgICBjb2xvcjogdmFyKC0taW5rKTsKICAgIH0KCiAgICAua3BpcyB7CiAgICAgIGRpc3BsYXk6IGZsZXg7CiAgICAgIGZsZXgtd3JhcDogd3JhcDsKICAgICAgZ2FwOiAxNHB4OwogICAgICBmb250LWZhbWlseTogdmFyKC0tbW9ubyk7CiAgICAgIGZvbnQtc2l6ZTogMTFweDsKICAgIH0KCiAgICAua3BpIHsKICAgICAgZGlzcGxheTogZmxleDsKICAgICAgYWxpZ24taXRlbXM6IGJhc2VsaW5lOwogICAgICBnYXA6IDVweDsKICAgICAgY29sb3I6IHZhcigtLXN1Yik7CiAgICB9CgogICAgLmtwaSBiIHsKICAgICAgY29sb3I6IHZhcigtLWluayk7CiAgICAgIGZvbnQtc2l6ZTogMTRweDsKICAgICAgZm9udC13ZWlnaHQ6IDcwMDsKICAgIH0KCiAgICAua3BpLmFjY2VudCBiIHsgY29sb3I6IHZhcigtLWxpdmUpOyB9CgogICAgLnF1aWNrLW5hdiB7CiAgICAgIGRpc3BsYXk6IGdyaWQ7CiAgICAgIGdyaWQtdGVtcGxhdGUtY29sdW1uczogcmVwZWF0KDQsIDFmcik7CiAgICAgIGJvcmRlcjogMXB4IHNvbGlkIHZhcigtLWxpbmUpOwogICAgICBiYWNrZ3JvdW5kOiB2YXIoLS1zdXJmYWNlKTsKICAgICAgYm9yZGVyLXJhZGl1czogNnB4OwogICAgICBvdmVyZmxvdzogaGlkZGVuOwogICAgICBtYXJnaW4tYm90dG9tOiAxNHB4OwogICAgfQoKICAgIC5xdWljay1idG4gewogICAgICBiYWNrZ3JvdW5kOiB0cmFuc3BhcmVudDsKICAgICAgYm9yZGVyOiBub25lOwogICAgICBib3JkZXItcmlnaHQ6IDFweCBzb2xpZCB2YXIoLS1saW5lKTsKICAgICAgY29sb3I6IHZhcigtLXN1Yik7CiAgICAgIGZvbnQtZmFtaWx5OiB2YXIoLS1tb25vKTsKICAgICAgZm9udC1zaXplOiAxMXB4OwogICAgICBmb250LXdlaWdodDogNzAwOwogICAgICBsZXR0ZXItc3BhY2luZzogMC4wNmVtOwogICAgICB0ZXh0LXRyYW5zZm9ybTogdXBwZXJjYXNlOwogICAgICBwYWRkaW5nOiAxMXB4IDZweDsKICAgICAgY3Vyc29yOiBwb2ludGVyOwogICAgfQoKICAgIC5xdWljay1idG46bGFzdC1jaGlsZCB7IGJvcmRlci1yaWdodDogbm9uZTsgfQogICAgLnF1aWNrLWJ0bjpob3ZlciB7IGJhY2tncm91bmQ6IHZhcigtLXN1cmZhY2UyKTsgY29sb3I6IHZhcigtLWluayk7IH0KICAgIC5xdWljay1idG4uYWN0aXZlIHsgYmFja2dyb3VuZDogdmFyKC0taW5rKTsgY29sb3I6IHZhcigtLWJnKTsgfQoKICAgIC5ncmlkLXR3byB7CiAgICAgIGRpc3BsYXk6IGdyaWQ7CiAgICAgIGdyaWQtdGVtcGxhdGUtY29sdW1uczogMWZyOwogICAgICBnYXA6IDE0cHg7CiAgICB9CgogICAgQG1lZGlhIChtaW4td2lkdGg6IDgwMHB4KSB7CiAgICAgIC5ncmlkLXR3byB7CiAgICAgICAgZ3JpZC10ZW1wbGF0ZS1jb2x1bW5zOiAxLjA1ZnIgMC45NWZyOwogICAgICAgIGFsaWduLWl0ZW1zOiBzdGFydDsKICAgICAgfQogICAgfQoKICAgIC5wYW5lbCB7CiAgICAgIGJhY2tncm91bmQ6IHZhcigtLXN1cmZhY2UpOwogICAgICBib3JkZXI6IDFweCBzb2xpZCB2YXIoLS1saW5lKTsKICAgICAgYm9yZGVyLXJhZGl1czogNnB4OwogICAgICBwYWRkaW5nOiAxNnB4OwogICAgICBtYXJnaW4tYm90dG9tOiAxNHB4OwogICAgfQoKICAgIC5wYW5lbC1oZWFkIHsKICAgICAgZGlzcGxheTogZmxleDsKICAgICAgYWxpZ24taXRlbXM6IGNlbnRlcjsKICAgICAganVzdGlmeS1jb250ZW50OiBzcGFjZS1iZXR3ZWVuOwogICAgICBnYXA6IDhweDsKICAgICAgcGFkZGluZy1ib3R0b206IDEycHg7CiAgICAgIG1hcmdpbi1ib3R0b206IDE0cHg7CiAgICAgIGJvcmRlci1ib3R0b206IDFweCBzb2xpZCB2YXIoLS1saW5lU29mdCk7CiAgICB9CgogICAgLnBhbmVsLXRpdGxlIHsKICAgICAgZm9udC1mYW1pbHk6IHZhcigtLWx1eCk7CiAgICAgIGZvbnQtc2l6ZTogMTNweDsKICAgICAgZm9udC13ZWlnaHQ6IDcwMDsKICAgICAgbGV0dGVyLXNwYWNpbmc6IDAuMTJlbTsKICAgICAgdGV4dC10cmFuc2Zvcm06IHVwcGVyY2FzZTsKICAgICAgY29sb3I6IHZhcigtLWluayk7CiAgICB9CgogICAgLnBhbmVsLW1ldGEgewogICAgICBmb250LWZhbWlseTogdmFyKC0tbW9ubyk7CiAgICAgIGZvbnQtc2l6ZTogMTFweDsKICAgICAgY29sb3I6IHZhcigtLWRpbSk7CiAgICB9CgogICAgLmZvcm0tcm93IHsgbWFyZ2luLWJvdHRvbTogMTJweDsgfQoKICAgIC5mb3JtLXJvdyBsYWJlbCB7CiAgICAgIGRpc3BsYXk6IGJsb2NrOwogICAgICBmb250LWZhbWlseTogdmFyKC0tbW9ubyk7CiAgICAgIGZvbnQtc2l6ZTogMTFweDsKICAgICAgY29sb3I6IHZhcigtLXN1Yik7CiAgICAgIG1hcmdpbi1ib3R0b206IDVweDsKICAgICAgdGV4dC10cmFuc2Zvcm06IHVwcGVyY2FzZTsKICAgICAgbGV0dGVyLXNwYWNpbmc6IDAuMDVlbTsKICAgIH0KCiAgICAuaW4sIC5zZWwsIC5hcmVhIHsKICAgICAgd2lkdGg6IDEwMCU7CiAgICAgIGJhY2tncm91bmQ6IHZhcigtLWJnKTsKICAgICAgYm9yZGVyOiAxcHggc29saWQgdmFyKC0tbGluZSk7CiAgICAgIGJvcmRlci1yYWRpdXM6IDRweDsKICAgICAgY29sb3I6IHZhcigtLWluayk7CiAgICAgIHBhZGRpbmc6IDEwcHggMTJweDsKICAgICAgZm9udC1zaXplOiAxM3B4OwogICAgICBvdXRsaW5lOiBub25lOwogICAgfQoKICAgIC5pbjpmb2N1cywgLnNlbDpmb2N1cywgLmFyZWE6Zm9jdXMgeyBib3JkZXItY29sb3I6IHZhcigtLWluayk7IH0KCiAgICAuYXJlYSB7CiAgICAgIGZvbnQtZmFtaWx5OiB2YXIoLS1tb25vKTsKICAgICAgZm9udC1zaXplOiAxMnB4OwogICAgICBtaW4taGVpZ2h0OiA5MnB4OwogICAgICByZXNpemU6IHZlcnRpY2FsOwogICAgICBsaW5lLWhlaWdodDogMS41OwogICAgfQoKICAgIC50d28gewogICAgICBkaXNwbGF5OiBncmlkOwogICAgICBncmlkLXRlbXBsYXRlLWNvbHVtbnM6IDFmciAxZnI7CiAgICAgIGdhcDogMTBweDsKICAgIH0KCiAgICAuaW5saW5lLWJhciB7CiAgICAgIGRpc3BsYXk6IGZsZXg7CiAgICAgIGdhcDogOHB4OwogICAgICBtYXJnaW4tdG9wOiA3cHg7CiAgICB9CgogICAgLmJ0bi1wcmltYXJ5IHsKICAgICAgd2lkdGg6IDEwMCU7CiAgICAgIGJhY2tncm91bmQ6IHZhcigtLWluayk7CiAgICAgIGNvbG9yOiB2YXIoLS1iZyk7CiAgICAgIGJvcmRlcjogMXB4IHNvbGlkIHZhcigtLWluayk7CiAgICAgIGJvcmRlci1yYWRpdXM6IDRweDsKICAgICAgcGFkZGluZzogMTFweCAxNHB4OwogICAgICBmb250LWZhbWlseTogdmFyKC0tbW9ubyk7CiAgICAgIGZvbnQtc2l6ZTogMTJweDsKICAgICAgZm9udC13ZWlnaHQ6IDcwMDsKICAgICAgbGV0dGVyLXNwYWNpbmc6IDAuMDhlbTsKICAgICAgdGV4dC10cmFuc2Zvcm06IHVwcGVyY2FzZTsKICAgICAgY3Vyc29yOiBwb2ludGVyOwogICAgfQoKICAgIC5idG4tcHJpbWFyeTpob3ZlciB7IGJhY2tncm91bmQ6ICNlNGU0ZTc7IH0KCiAgICAuYnRuLWdob3N0IHsKICAgICAgYmFja2dyb3VuZDogdmFyKC0tc3VyZmFjZTIpOwogICAgICBjb2xvcjogdmFyKC0taW5rKTsKICAgICAgYm9yZGVyOiAxcHggc29saWQgdmFyKC0tbGluZSk7CiAgICAgIGJvcmRlci1yYWRpdXM6IDRweDsKICAgICAgcGFkZGluZzogOHB4IDExcHg7CiAgICAgIGZvbnQtZmFtaWx5OiB2YXIoLS1tb25vKTsKICAgICAgZm9udC1zaXplOiAxMXB4OwogICAgICBmb250LXdlaWdodDogNjAwOwogICAgICBjdXJzb3I6IHBvaW50ZXI7CiAgICAgIHdoaXRlLXNwYWNlOiBub3dyYXA7CiAgICB9CgogICAgLmJ0bi1naG9zdDpob3ZlciB7IGJvcmRlci1jb2xvcjogdmFyKC0tc3ViKTsgfQoKICAgIC5idG4tcnVuIHsKICAgICAgYmFja2dyb3VuZDogdmFyKC0tbGl2ZUJnKTsKICAgICAgY29sb3I6IHZhcigtLWxpdmUpOwogICAgICBib3JkZXI6IDFweCBzb2xpZCByZ2JhKDE2LCAxODUsIDEyOSwgMC4zNSk7CiAgICAgIGJvcmRlci1yYWRpdXM6IDRweDsKICAgICAgcGFkZGluZzogNnB4IDEwcHg7CiAgICAgIGZvbnQtZmFtaWx5OiB2YXIoLS1tb25vKTsKICAgICAgZm9udC1zaXplOiAxMXB4OwogICAgICBmb250LXdlaWdodDogNzAwOwogICAgICBjdXJzb3I6IHBvaW50ZXI7CiAgICB9CgogICAgLmJ0bi1wYXVzZSB7CiAgICAgIGJhY2tncm91bmQ6IHZhcigtLXdhcm5CZyk7CiAgICAgIGNvbG9yOiB2YXIoLS13YXJuKTsKICAgICAgYm9yZGVyOiAxcHggc29saWQgcmdiYSgyNDUsIDE1OCwgMTEsIDAuMzUpOwogICAgICBib3JkZXItcmFkaXVzOiA0cHg7CiAgICAgIHBhZGRpbmc6IDZweCAxMHB4OwogICAgICBmb250LWZhbWlseTogdmFyKC0tbW9ubyk7CiAgICAgIGZvbnQtc2l6ZTogMTFweDsKICAgICAgZm9udC13ZWlnaHQ6IDcwMDsKICAgICAgY3Vyc29yOiBwb2ludGVyOwogICAgfQoKICAgIC5idG4tZGVsIHsKICAgICAgYmFja2dyb3VuZDogdmFyKC0tZXJyQmcpOwogICAgICBjb2xvcjogdmFyKC0tZXJyKTsKICAgICAgYm9yZGVyOiAxcHggc29saWQgcmdiYSgyMzksIDY4LCA2OCwgMC40KTsKICAgICAgYm9yZGVyLXJhZGl1czogNHB4OwogICAgICBwYWRkaW5nOiA2cHggOXB4OwogICAgICBmb250LWZhbWlseTogdmFyKC0tbW9ubyk7CiAgICAgIGZvbnQtc2l6ZTogMTFweDsKICAgICAgZm9udC13ZWlnaHQ6IDcwMDsKICAgICAgY3Vyc29yOiBwb2ludGVyOwogICAgfQoKICAgIC50Ymwtd3JhcCB7CiAgICAgIG1hcmdpbi10b3A6IDhweDsKICAgICAgbWF4LWhlaWdodDogMTcwcHg7CiAgICAgIG92ZXJmbG93LXk6IGF1dG87CiAgICAgIGJvcmRlcjogMXB4IHNvbGlkIHZhcigtLWxpbmUpOwogICAgICBib3JkZXItcmFkaXVzOiA0cHg7CiAgICB9CgogICAgdGFibGUubXNnLXRibCB7CiAgICAgIHdpZHRoOiAxMDAlOwogICAgICBib3JkZXItY29sbGFwc2U6IGNvbGxhcHNlOwogICAgICBmb250LWZhbWlseTogdmFyKC0tbW9ubyk7CiAgICAgIGZvbnQtc2l6ZTogMTJweDsKICAgIH0KCiAgICB0YWJsZS5tc2ctdGJsIHRoIHsKICAgICAgcG9zaXRpb246IHN0aWNreTsKICAgICAgdG9wOiAwOwogICAgICBiYWNrZ3JvdW5kOiB2YXIoLS1zdXJmYWNlMik7CiAgICAgIGNvbG9yOiB2YXIoLS1zdWIpOwogICAgICB0ZXh0LWFsaWduOiBsZWZ0OwogICAgICBwYWRkaW5nOiA3cHggMTBweDsKICAgICAgYm9yZGVyLWJvdHRvbTogMXB4IHNvbGlkIHZhcigtLWxpbmUpOwogICAgICBmb250LXNpemU6IDEwcHg7CiAgICAgIGxldHRlci1zcGFjaW5nOiAwLjA4ZW07CiAgICAgIHRleHQtdHJhbnNmb3JtOiB1cHBlcmNhc2U7CiAgICB9CgogICAgdGFibGUubXNnLXRibCB0ZCB7CiAgICAgIHBhZGRpbmc6IDdweCAxMHB4OwogICAgICBib3JkZXItYm90dG9tOiAxcHggc29saWQgdmFyKC0tbGluZVNvZnQpOwogICAgICBjb2xvcjogdmFyKC0taW5rKTsKICAgICAgd29yZC1icmVhazogYnJlYWstd29yZDsKICAgIH0KCiAgICB0YWJsZS5tc2ctdGJsIHRkOmZpcnN0LWNoaWxkIHsKICAgICAgd2lkdGg6IDQycHg7CiAgICAgIGNvbG9yOiB2YXIoLS1kaW0pOwogICAgfQoKICAgIC5jYXJkIHsKICAgICAgYmFja2dyb3VuZDogdmFyKC0tYmcpOwogICAgICBib3JkZXI6IDFweCBzb2xpZCB2YXIoLS1saW5lKTsKICAgICAgYm9yZGVyLXJhZGl1czogNXB4OwogICAgICBwYWRkaW5nOiAxMnB4OwogICAgICBtYXJnaW4tYm90dG9tOiAxMHB4OwogICAgfQoKICAgIC5jYXJkOmxhc3QtY2hpbGQgeyBtYXJnaW4tYm90dG9tOiAwOyB9CgogICAgLmNhcmQtdG9wIHsKICAgICAgZGlzcGxheTogZmxleDsKICAgICAgYWxpZ24taXRlbXM6IGNlbnRlcjsKICAgICAganVzdGlmeS1jb250ZW50OiBzcGFjZS1iZXR3ZWVuOwogICAgICBnYXA6IDhweDsKICAgICAgZmxleC13cmFwOiB3cmFwOwogICAgICBtYXJnaW4tYm90dG9tOiA2cHg7CiAgICB9CgogICAgLmNhcmQtdGl0bGUgewogICAgICBkaXNwbGF5OiBmbGV4OwogICAgICBhbGlnbi1pdGVtczogY2VudGVyOwogICAgICBnYXA6IDhweDsKICAgICAgZmxleC13cmFwOiB3cmFwOwogICAgICBmb250LXNpemU6IDE0cHg7CiAgICAgIGZvbnQtd2VpZ2h0OiA3MDA7CiAgICB9CgogICAgLmxlZCB7CiAgICAgIHdpZHRoOiA3cHg7CiAgICAgIGhlaWdodDogN3B4OwogICAgICBib3JkZXItcmFkaXVzOiAxcHg7CiAgICAgIGRpc3BsYXk6IGlubGluZS1ibG9jazsKICAgIH0KCiAgICAubGVkLmxpdmUgeyBiYWNrZ3JvdW5kOiB2YXIoLS1saXZlKTsgYm94LXNoYWRvdzogMCAwIDhweCB2YXIoLS1saXZlKTsgfQogICAgLmxlZC5pZGxlIHsgYmFja2dyb3VuZDogdmFyKC0tZGltKTsgfQoKICAgIC5wbGF0LXRhZyB7CiAgICAgIGZvbnQtZmFtaWx5OiB2YXIoLS1tb25vKTsKICAgICAgZm9udC1zaXplOiAxMHB4OwogICAgICBwYWRkaW5nOiAycHggNnB4OwogICAgICBib3JkZXItcmFkaXVzOiAzcHg7CiAgICAgIGJvcmRlcjogMXB4IHNvbGlkIHZhcigtLWxpbmUpOwogICAgICBiYWNrZ3JvdW5kOiB2YXIoLS1zdXJmYWNlMik7CiAgICAgIGNvbG9yOiB2YXIoLS1zdWIpOwogICAgICB0ZXh0LXRyYW5zZm9ybTogdXBwZXJjYXNlOwogICAgfQoKICAgIC5wdW5pc2gtcmVkIHsKICAgICAgZm9udC1mYW1pbHk6IHZhcigtLW1vbm8pOwogICAgICBmb250LXNpemU6IDExcHg7CiAgICAgIGZvbnQtd2VpZ2h0OiA4MDA7CiAgICAgIGNvbG9yOiAjZmYyYTJhOwogICAgICBiYWNrZ3JvdW5kOiByZ2JhKDI1NSwgNDIsIDQyLCAwLjE0KTsKICAgICAgYm9yZGVyOiAxcHggc29saWQgcmdiYSgyNTUsIDQyLCA0MiwgMC41NSk7CiAgICAgIHBhZGRpbmc6IDJweCA4cHg7CiAgICAgIGJvcmRlci1yYWRpdXM6IDNweDsKICAgICAgbGV0dGVyLXNwYWNpbmc6IDAuMDZlbTsKICAgICAgdGV4dC10cmFuc2Zvcm06IHVwcGVyY2FzZTsKICAgIH0KCiAgICAuY2FyZC1zdWIgewogICAgICBmb250LWZhbWlseTogdmFyKC0tbW9ubyk7CiAgICAgIGZvbnQtc2l6ZTogMTFweDsKICAgICAgY29sb3I6IHZhcigtLXN1Yik7CiAgICAgIG1hcmdpbi1ib3R0b206IDhweDsKICAgICAgd29yZC1icmVhazogYnJlYWstd29yZDsKICAgIH0KCiAgICAuY2FyZC1mb290IHsKICAgICAgZGlzcGxheTogZmxleDsKICAgICAgZmxleC13cmFwOiB3cmFwOwogICAgICBnYXA6IDE0cHg7CiAgICAgIGZvbnQtZmFtaWx5OiB2YXIoLS1tb25vKTsKICAgICAgZm9udC1zaXplOiAxMXB4OwogICAgICBjb2xvcjogdmFyKC0tZGltKTsKICAgICAgcGFkZGluZy10b3A6IDhweDsKICAgICAgYm9yZGVyLXRvcDogMXB4IHNvbGlkIHZhcigtLWxpbmVTb2Z0KTsKICAgIH0KCiAgICAuY2FyZC1mb290IHN0cm9uZyB7IGNvbG9yOiB2YXIoLS1pbmspOyB9CgogICAgLnBhaXItYm94IHsKICAgICAgbWFyZ2luOiA4cHggMDsKICAgICAgcGFkZGluZzogMTBweDsKICAgICAgYmFja2dyb3VuZDogdmFyKC0tc3VyZmFjZSk7CiAgICAgIGJvcmRlcjogMXB4IHNvbGlkIHZhcigtLWxpdmUpOwogICAgICBib3JkZXItcmFkaXVzOiA0cHg7CiAgICAgIGZvbnQtZmFtaWx5OiB2YXIoLS1tb25vKTsKICAgICAgZm9udC1zaXplOiAyMHB4OwogICAgICBmb250LXdlaWdodDogNzAwOwogICAgICBsZXR0ZXItc3BhY2luZzogMC4yNGVtOwogICAgICB0ZXh0LWFsaWduOiBjZW50ZXI7CiAgICAgIGNvbG9yOiB2YXIoLS1pbmspOwogICAgICB1c2VyLXNlbGVjdDogYWxsOwogICAgfQoKICAgIC5iYWRnZSB7CiAgICAgIGZvbnQtZmFtaWx5OiB2YXIoLS1tb25vKTsKICAgICAgZm9udC1zaXplOiAxMHB4OwogICAgICBwYWRkaW5nOiAycHggN3B4OwogICAgICBib3JkZXItcmFkaXVzOiAzcHg7CiAgICAgIHRleHQtdHJhbnNmb3JtOiB1cHBlcmNhc2U7CiAgICB9CgogICAgLmJhZGdlLmJhZ2xpIHsgYmFja2dyb3VuZDogdmFyKC0tbGl2ZUJnKTsgY29sb3I6IHZhcigtLWxpdmUpOyBib3JkZXI6IDFweCBzb2xpZCByZ2JhKDE2LCAxODUsIDEyOSwgMC4zNSk7IH0KICAgIC5iYWRnZS5rb2RfYmVrbGVuaXlvciwgLmJhZGdlLmJhZ2xhbml5b3IsIC5iYWRnZS4yZmFfZ2VyZWtsaSB7IGJhY2tncm91bmQ6IHZhcigtLXN1cmZhY2UyKTsgY29sb3I6IHZhcigtLWluayk7IGJvcmRlcjogMXB4IHNvbGlkIHZhcigtLWxpbmUpOyB9CiAgICAuYmFkZ2UuaGF0YSwgLmJhZGdlLmNpa2lzX3lhcGlsZGksIC5iYWRnZS5iYWdsYW50aV9rZXNpbGRpLCAuYmFkZ2UuYmFuLCAuYmFkZ2UubXV0ZSB7IGJhY2tncm91bmQ6IHZhcigtLWVyckJnKTsgY29sb3I6ICNmZjRkNGQ7IGJvcmRlcjogMXB4IHNvbGlkIHJnYmEoMjM5LCA2OCwgNjgsIDAuNDUpOyB9CgogICAgLmNoZWNrLWxpbmUgewogICAgICBkaXNwbGF5OiBmbGV4OwogICAgICBhbGlnbi1pdGVtczogY2VudGVyOwogICAgICBnYXA6IDhweDsKICAgICAgZm9udC1zaXplOiAxMnB4OwogICAgICBjb2xvcjogdmFyKC0tc3ViKTsKICAgICAgbWFyZ2luLWJvdHRvbTogMTJweDsKICAgIH0KCiAgICAubG9nLWl0ZW0gewogICAgICBmb250LWZhbWlseTogdmFyKC0tbW9ubyk7CiAgICAgIGZvbnQtc2l6ZTogMTFweDsKICAgICAgcGFkZGluZzogNnB4IDA7CiAgICAgIGJvcmRlci1ib3R0b206IDFweCBzb2xpZCB2YXIoLS1saW5lU29mdCk7CiAgICAgIGNvbG9yOiB2YXIoLS1zdWIpOwogICAgICB3b3JkLWJyZWFrOiBicmVhay13b3JkOwogICAgfQoKICAgIC5sb2ctaXRlbSBzcGFuIHsgY29sb3I6IHZhcigtLWRpbSk7IG1hcmdpbi1yaWdodDogNnB4OyB9CgogICAgLmVtcHR5IHsKICAgICAgZm9udC1mYW1pbHk6IHZhcigtLW1vbm8pOwogICAgICBmb250LXNpemU6IDEycHg7CiAgICAgIGNvbG9yOiB2YXIoLS1kaW0pOwogICAgICBwYWRkaW5nOiA4cHggMDsKICAgIH0KCiAgICAubm90aWNlIHsKICAgICAgcG9zaXRpb246IGZpeGVkOwogICAgICByaWdodDogMTRweDsKICAgICAgYm90dG9tOiAxNHB4OwogICAgICBiYWNrZ3JvdW5kOiB2YXIoLS1pbmspOwogICAgICBjb2xvcjogdmFyKC0tYmcpOwogICAgICBmb250LWZhbWlseTogdmFyKC0tbW9ubyk7CiAgICAgIGZvbnQtc2l6ZTogMTJweDsKICAgICAgZm9udC13ZWlnaHQ6IDcwMDsKICAgICAgcGFkZGluZzogMTBweCAxNHB4OwogICAgICBib3JkZXItcmFkaXVzOiA0cHg7CiAgICAgIGRpc3BsYXk6IG5vbmU7CiAgICAgIHotaW5kZXg6IDEyMDsKICAgIH0KCiAgICAub2ZmIHsgZGlzcGxheTogbm9uZSAhaW1wb3J0YW50OyB9CiAgPC9zdHlsZT4KPC9oZWFkPgo8Ym9keT4KICA8ZGl2IGNsYXNzPSJkcmF3ZXItYmFja2Ryb3AiIGlkPSJkcmF3ZXJCYWNrZHJvcCIgb25jbGljaz0idG9nZ2xlRHJhd2VyKGZhbHNlKSI+PC9kaXY+CiAgPGFzaWRlIGNsYXNzPSJkcmF3ZXIiIGlkPSJkcmF3ZXIiPgogICAgPGRpdiBjbGFzcz0iZHJhd2VyLWhlYWQiPgogICAgICA8c3Bhbj5NRU7DnDwvc3Bhbj4KICAgICAgPGJ1dHRvbiB0eXBlPSJidXR0b24iIGNsYXNzPSJkcmF3ZXItY2xvc2UiIG9uY2xpY2s9InRvZ2dsZURyYXdlcihmYWxzZSkiPuKclTwvYnV0dG9uPgogICAgPC9kaXY+CiAgICA8YnV0dG9uIHR5cGU9ImJ1dHRvbiIgY2xhc3M9ImRyYXdlci1pdGVtIGFjdGl2ZSIgaWQ9Im1Cb3RzIiBvbmNsaWNrPSJvcGVuVmlldygnYm90cycpIj5Cb3RsYXI8L2J1dHRvbj4KICAgIDxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0iZHJhd2VyLWl0ZW0iIGlkPSJtRGlzY29yZCIgb25jbGljaz0ib3BlblZpZXcoJ2Rpc2NvcmQnKSI+RGlzY29yZCBUb29sPC9idXR0b24+CiAgICA8YnV0dG9uIHR5cGU9ImJ1dHRvbiIgY2xhc3M9ImRyYXdlci1pdGVtIiBpZD0ibVdoYXRzYXBwIiBvbmNsaWNrPSJvcGVuVmlldygnd2hhdHNhcHAnKSI+V2hhdHNBcHAgVG9vbDwvYnV0dG9uPgogICAgPGJ1dHRvbiB0eXBlPSJidXR0b24iIGNsYXNzPSJkcmF3ZXItaXRlbSIgaWQ9Im1UZWxlZ3JhbSIgb25jbGljaz0ib3BlblZpZXcoJ3RlbGVncmFtJykiPlRlbGVncmFtIFRvb2w8L2J1dHRvbj4KICA8L2FzaWRlPgoKICA8ZGl2IGNsYXNzPSJzaGVsbCI+CiAgICA8aGVhZGVyIGNsYXNzPSJ0b3BiYXIiPgogICAgICA8ZGl2IGNsYXNzPSJicmFuZC1jbHVzdGVyIj4KICAgICAgICA8YnV0dG9uIHR5cGU9ImJ1dHRvbiIgY2xhc3M9ImhhbWJ1cmdlciIgb25jbGljaz0idG9nZ2xlRHJhd2VyKHRydWUpIiBhcmlhLWxhYmVsPSJNZW7DvCI+4piwPC9idXR0b24+CiAgICAgICAgPGRpdiBjbGFzcz0ibWV0YWwtbG9nbyI+CiAgICAgICAgICA8c3BhbiBjbGFzcz0ibWV0YWwtcGxhdGUiPkfDnE5FWTwvc3Bhbj4KICAgICAgICA8L2Rpdj4KICAgICAgICA8aDEgY2xhc3M9Imhlcm8tdGl0bGUiPkdVTkVZIMSwTkFUIFRPT0w8L2gxPgogICAgICA8L2Rpdj4KICAgICAgPGRpdiBjbGFzcz0ia3BpcyI+CiAgICAgICAgPGRpdiBjbGFzcz0ia3BpIj5IRVNBUCA8YiBpZD0ia0FjYyI+MDwvYj48L2Rpdj4KICAgICAgICA8ZGl2IGNsYXNzPSJrcGkiPkJPVCA8YiBpZD0ia0JvdCI+MDwvYj48L2Rpdj4KICAgICAgICA8ZGl2IGNsYXNzPSJrcGkgYWNjZW50Ij5BS1TEsEYgPGIgaWQ9ImtBY3QiPjA8L2I+PC9kaXY+CiAgICAgICAgPGRpdiBjbGFzcz0ia3BpIj5Hw5ZOREVSxLAgPGIgaWQ9ImtTZW50Ij4wPC9iPjwvZGl2PgogICAgICA8L2Rpdj4KICAgIDwvaGVhZGVyPgoKICAgIDxuYXYgY2xhc3M9InF1aWNrLW5hdiI+CiAgICAgIDxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0icXVpY2stYnRuIGFjdGl2ZSIgaWQ9InFCb3RzIiBvbmNsaWNrPSJvcGVuVmlldygnYm90cycpIj5Cb3RsYXI8L2J1dHRvbj4KICAgICAgPGJ1dHRvbiB0eXBlPSJidXR0b24iIGNsYXNzPSJxdWljay1idG4iIGlkPSJxRGlzY29yZCIgb25jbGljaz0ib3BlblZpZXcoJ2Rpc2NvcmQnKSI+RGlzY29yZCBUb29sPC9idXR0b24+CiAgICAgIDxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0icXVpY2stYnRuIiBpZD0icVdoYXRzYXBwIiBvbmNsaWNrPSJvcGVuVmlldygnd2hhdHNhcHAnKSI+V2hhdHNBcHAgVG9vbDwvYnV0dG9uPgogICAgICA8YnV0dG9uIHR5cGU9ImJ1dHRvbiIgY2xhc3M9InF1aWNrLWJ0biIgaWQ9InFUZWxlZ3JhbSIgb25jbGljaz0ib3BlblZpZXcoJ3RlbGVncmFtJykiPlRlbGVncmFtIFRvb2w8L2J1dHRvbj4KICAgIDwvbmF2PgoKICAgIDwhLS0gQk9UTEFSIEfDllLDnE7DnE3DnCAtLT4KICAgIDxzZWN0aW9uIGlkPSJ2aWV3Qm90cyI+CiAgICAgIDxkaXYgY2xhc3M9InBhbmVsIj4KICAgICAgICA8ZGl2IGNsYXNzPSJwYW5lbC1oZWFkIj4KICAgICAgICAgIDxzcGFuIGNsYXNzPSJwYW5lbC10aXRsZSI+VMO8bSBBw6fEsWxhbiBCb3RsYXI8L3NwYW4+CiAgICAgICAgICA8c3BhbiBjbGFzcz0icGFuZWwtbWV0YSIgaWQ9ImJvdFN1bW1hcnlNZXRhIj4wIEFrdGlmIC8gMCBUb3BsYW08L3NwYW4+CiAgICAgICAgPC9kaXY+CiAgICAgICAgPGRpdiBpZD0iYWxsQm90c0xpc3QiPjwvZGl2PgogICAgICA8L2Rpdj4KCiAgICAgIDxkaXYgY2xhc3M9InBhbmVsIj4KICAgICAgICA8ZGl2IGNsYXNzPSJwYW5lbC1oZWFkIj4KICAgICAgICAgIDxzcGFuIGNsYXNzPSJwYW5lbC10aXRsZSI+U29uIMSwxZ9sZW0gTG9nbGFyxLE8L3NwYW4+CiAgICAgICAgICA8YnV0dG9uIHR5cGU9ImJ1dHRvbiIgY2xhc3M9ImJ0bi1naG9zdCIgb25jbGljaz0iY2xlYXJMb2dzKCkiPlRlbWl6bGU8L2J1dHRvbj4KICAgICAgICA8L2Rpdj4KICAgICAgICA8ZGl2IGlkPSJsb2dMaXN0Ij48L2Rpdj4KICAgICAgPC9kaXY+CiAgICA8L3NlY3Rpb24+CgogICAgPCEtLSBESVNDT1JEIFRPT0wgLS0+CiAgICA8c2VjdGlvbiBpZD0idmlld0Rpc2NvcmQiIGNsYXNzPSJvZmYiPgogICAgICA8ZGl2IGNsYXNzPSJncmlkLXR3byI+CiAgICAgICAgPGRpdj4KICAgICAgICAgIDxkaXYgY2xhc3M9InBhbmVsIj4KICAgICAgICAgICAgPGRpdiBjbGFzcz0icGFuZWwtaGVhZCI+CiAgICAgICAgICAgICAgPHNwYW4gY2xhc3M9InBhbmVsLXRpdGxlIj5EaXNjb3JkIEhlc2FwIEVrbGU8L3NwYW4+CiAgICAgICAgICAgICAgPHNwYW4gY2xhc3M9InBhbmVsLW1ldGEiPkhlc2FwIFRva2VuPC9zcGFuPgogICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgPGRpdiBjbGFzcz0iZm9ybS1yb3ciPgogICAgICAgICAgICAgIDxsYWJlbD5IZXNhcCBBZMSxPC9sYWJlbD4KICAgICAgICAgICAgICA8aW5wdXQgY2xhc3M9ImluIiBpZD0iZGNMYWJlbCIgcGxhY2Vob2xkZXI9IsOWcm46IERDIEhlc2FwIDEiIC8+CiAgICAgICAgICAgIDwvZGl2PgogICAgICAgICAgICA8ZGl2IGNsYXNzPSJmb3JtLXJvdyI+CiAgICAgICAgICAgICAgPGxhYmVsPkRpc2NvcmQgSGVzYXAgVG9rZW48L2xhYmVsPgogICAgICAgICAgICAgIDxpbnB1dCBjbGFzcz0iaW4iIGlkPSJkY1Rva2VuIiB0eXBlPSJwYXNzd29yZCIgcGxhY2Vob2xkZXI9IkRpc2NvcmQgdXNlciB0b2tlbiBnaXJpbiIgLz4KICAgICAgICAgICAgPC9kaXY+CiAgICAgICAgICAgIDxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0iYnRuLXByaW1hcnkiIG9uY2xpY2s9ImFkZERpc2NvcmRBY2NvdW50KCkiPkRpc2NvcmQgSGVzYWLEsSBCYcSfbGE8L2J1dHRvbj4KICAgICAgICAgIDwvZGl2PgoKICAgICAgICAgIDxkaXYgY2xhc3M9InBhbmVsIj4KICAgICAgICAgICAgPGRpdiBjbGFzcz0icGFuZWwtaGVhZCI+CiAgICAgICAgICAgICAgPHNwYW4gY2xhc3M9InBhbmVsLXRpdGxlIj5EaXNjb3JkIEJvdCBCYcWfbGF0PC9zcGFuPgogICAgICAgICAgICAgIDxzcGFuIGNsYXNzPSJwYW5lbC1tZXRhIj5IxLF6ICsgVHlwaW5nICsgVGFibG88L3NwYW4+CiAgICAgICAgICAgIDwvZGl2PgogICAgICAgICAgICA8ZGl2IGNsYXNzPSJmb3JtLXJvdyI+CiAgICAgICAgICAgICAgPGxhYmVsPkJvdCBBZMSxPC9sYWJlbD4KICAgICAgICAgICAgICA8aW5wdXQgY2xhc3M9ImluIiBpZD0iZGNCb3ROYW1lIiBwbGFjZWhvbGRlcj0iw5ZybjogREMgS2FuYWwgQm90dSIgLz4KICAgICAgICAgICAgPC9kaXY+CiAgICAgICAgICAgIDxkaXYgY2xhc3M9ImZvcm0tcm93Ij4KICAgICAgICAgICAgICA8bGFiZWw+RGlzY29yZCBIZXNhYsSxPC9sYWJlbD4KICAgICAgICAgICAgICA8c2VsZWN0IGNsYXNzPSJzZWwiIGlkPSJkY0JvdEFjYyIgb25jaGFuZ2U9InJlbmRlckRjQ2hhbm5lbHMoKSI+PC9zZWxlY3Q+CiAgICAgICAgICAgIDwvZGl2PgogICAgICAgICAgICA8ZGl2IGNsYXNzPSJmb3JtLXJvdyI+CiAgICAgICAgICAgICAgPGxhYmVsPkthbmFsIC8gR3J1cCBTZcOnIHZleWEgQ2hhdCBJRCBHaXI8L2xhYmVsPgogICAgICAgICAgICAgIDxpbnB1dCBjbGFzcz0iaW4iIGlkPSJkY1RhcmdldCIgcGxhY2Vob2xkZXI9IkthbmFsIC8gQ2hhdCBJRCIgb25pbnB1dD0iZGVsZXRlIHRoaXMuZGF0YXNldC5jbmFtZSIgLz4KICAgICAgICAgICAgICA8ZGl2IGNsYXNzPSJpbmxpbmUtYmFyIj4KICAgICAgICAgICAgICAgIDxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0iYnRuLWdob3N0IiBvbmNsaWNrPSJmZXRjaERjQ2hhbm5lbHMoKSI+S2FuYWxsYXLEsSDDh2VrPC9idXR0b24+CiAgICAgICAgICAgICAgICA8c2VsZWN0IGNsYXNzPSJzZWwiIGlkPSJkY0NoYW5TZWwiIG9uY2hhbmdlPSJwaWNrRGNDaGFubmVsKCkiPgogICAgICAgICAgICAgICAgICA8b3B0aW9uIHZhbHVlPSIiPsOHZWtpbGVuIGthbmFsbGFyLi4uPC9vcHRpb24+CiAgICAgICAgICAgICAgICA8L3NlbGVjdD4KICAgICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgPC9kaXY+CiAgICAgICAgICAgIDxkaXYgY2xhc3M9ImZvcm0tcm93Ij4KICAgICAgICAgICAgICA8bGFiZWw+TWVzYWogVGFibG9zdSAoSGVyIHNhdMSxciAxIG1lc2FqKTwvbGFiZWw+CiAgICAgICAgICAgICAgPHRleHRhcmVhIGNsYXNzPSJhcmVhIiBpZD0iZGNNc2dzIiBwbGFjZWhvbGRlcj0iMS4gbWVzYWomIzEwOzIuIG1lc2FqJiMxMDszLiBtZXNhaiIgb25pbnB1dD0icmVuZGVyTXNnVGFibGUoJ2RjTXNncycsICdkY1RibFdyYXAnLCAnZGNUYmwnKSI+PC90ZXh0YXJlYT4KICAgICAgICAgICAgICA8ZGl2IGNsYXNzPSJ0Ymwtd3JhcCBvZmYiIGlkPSJkY1RibFdyYXAiPjx0YWJsZSBjbGFzcz0ibXNnLXRibCIgaWQ9ImRjVGJsIj48L3RhYmxlPjwvZGl2PgogICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgPGRpdiBjbGFzcz0idHdvIj4KICAgICAgICAgICAgICA8ZGl2IGNsYXNzPSJmb3JtLXJvdyI+CiAgICAgICAgICAgICAgICA8bGFiZWw+SMSxeiAvIEFyYWzEsWsgKFNuKTwvbGFiZWw+CiAgICAgICAgICAgICAgICA8aW5wdXQgY2xhc3M9ImluIiBpZD0iZGNTZWMiIHR5cGU9Im51bWJlciIgc3RlcD0iMC41IiBtaW49IjAuNSIgdmFsdWU9IjIiIC8+CiAgICAgICAgICAgICAgPC9kaXY+CiAgICAgICAgICAgICAgPGRpdiBjbGFzcz0iZm9ybS1yb3ciPgogICAgICAgICAgICAgICAgPGxhYmVsPllhesSxeW9yIFPDvHJlc2kgKFNuLCAwPU90b21hdGlrKTwvbGFiZWw+CiAgICAgICAgICAgICAgICA8aW5wdXQgY2xhc3M9ImluIiBpZD0iZGNUeXBpbmdTZWMiIHR5cGU9Im51bWJlciIgc3RlcD0iMC4yIiBtaW49IjAiIHZhbHVlPSIwIiAvPgogICAgICAgICAgICAgIDwvZGl2PgogICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgPGxhYmVsIGNsYXNzPSJjaGVjay1saW5lIj4KICAgICAgICAgICAgICA8aW5wdXQgdHlwZT0iY2hlY2tib3giIGlkPSJkY0F1dG8iIGNoZWNrZWQgLz4KICAgICAgICAgICAgICA8c3Bhbj5LYXlkZWRpbmNlIGthbMSxY8SxIG9sYXJhayBiYcWfbGF0PC9zcGFuPgogICAgICAgICAgICA8L2xhYmVsPgogICAgICAgICAgICA8YnV0dG9uIHR5cGU9ImJ1dHRvbiIgY2xhc3M9ImJ0bi1wcmltYXJ5IiBvbmNsaWNrPSJjcmVhdGVCb3QoJ2Rpc2NvcmQnKSI+RGlzY29yZCBCb3R1bnUgQmHFn2xhdDwvYnV0dG9uPgogICAgICAgICAgPC9kaXY+CiAgICAgICAgPC9kaXY+CgogICAgICAgIDxkaXYgY2xhc3M9InBhbmVsIj4KICAgICAgICAgIDxkaXYgY2xhc3M9InBhbmVsLWhlYWQiPgogICAgICAgICAgICA8c3BhbiBjbGFzcz0icGFuZWwtdGl0bGUiPkRpc2NvcmQgSGVzYXBsYXLEsTwvc3Bhbj4KICAgICAgICAgIDwvZGl2PgogICAgICAgICAgPGRpdiBpZD0iZGNBY2NMaXN0Ij48L2Rpdj4KICAgICAgICA8L2Rpdj4KICAgICAgPC9kaXY+CiAgICA8L3NlY3Rpb24+CgogICAgPCEtLSBXSEFUU0FQUCBUT09MIC0tPgogICAgPHNlY3Rpb24gaWQ9InZpZXdXaGF0c2FwcCIgY2xhc3M9Im9mZiI+CiAgICAgIDxkaXYgY2xhc3M9ImdyaWQtdHdvIj4KICAgICAgICA8ZGl2PgogICAgICAgICAgPGRpdiBjbGFzcz0icGFuZWwiPgogICAgICAgICAgICA8ZGl2IGNsYXNzPSJwYW5lbC1oZWFkIj4KICAgICAgICAgICAgICA8c3BhbiBjbGFzcz0icGFuZWwtdGl0bGUiPldoYXRzQXBwIEhlc2FwIEVrbGU8L3NwYW4+CiAgICAgICAgICAgICAgPHNwYW4gY2xhc3M9InBhbmVsLW1ldGEiPjggSGFuZWxpIEXFn2xlxZ9tZSBLb2R1PC9zcGFuPgogICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgPGRpdiBjbGFzcz0iZm9ybS1yb3ciPgogICAgICAgICAgICAgIDxsYWJlbD5IZXNhcCBBZMSxPC9sYWJlbD4KICAgICAgICAgICAgICA8aW5wdXQgY2xhc3M9ImluIiBpZD0id2FMYWJlbCIgcGxhY2Vob2xkZXI9IsOWcm46IFdBIEhhdCAxIiAvPgogICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgPGRpdiBjbGFzcz0iZm9ybS1yb3ciPgogICAgICAgICAgICAgIDxsYWJlbD5UZWxlZm9uIE51bWFyYXPEsSAow5xsa2Uga29kdXlsYSwgMCdzxLF6KTwvbGFiZWw+CiAgICAgICAgICAgICAgPGlucHV0IGNsYXNzPSJpbiIgaWQ9IndhUGhvbmUiIHBsYWNlaG9sZGVyPSI5MDU1NTEyMzQ1NjciIC8+CiAgICAgICAgICAgIDwvZGl2PgogICAgICAgICAgICA8YnV0dG9uIHR5cGU9ImJ1dHRvbiIgY2xhc3M9ImJ0bi1wcmltYXJ5IiBvbmNsaWNrPSJhZGRXaGF0c2FwcEFjY291bnQoKSI+OCBIYW5lbGkgS29kIMOccmV0PC9idXR0b24+CiAgICAgICAgICA8L2Rpdj4KCiAgICAgICAgICA8ZGl2IGNsYXNzPSJwYW5lbCI+CiAgICAgICAgICAgIDxkaXYgY2xhc3M9InBhbmVsLWhlYWQiPgogICAgICAgICAgICAgIDxzcGFuIGNsYXNzPSJwYW5lbC10aXRsZSI+V2hhdHNBcHAgQm90IEJhxZ9sYXQ8L3NwYW4+CiAgICAgICAgICAgICAgPHNwYW4gY2xhc3M9InBhbmVsLW1ldGEiPk90b21hdGlrIEdydXA8L3NwYW4+CiAgICAgICAgICAgIDwvZGl2PgogICAgICAgICAgICA8ZGl2IGNsYXNzPSJmb3JtLXJvdyI+CiAgICAgICAgICAgICAgPGxhYmVsPkJvdCBBZMSxPC9sYWJlbD4KICAgICAgICAgICAgICA8aW5wdXQgY2xhc3M9ImluIiBpZD0id2FCb3ROYW1lIiBwbGFjZWhvbGRlcj0iw5ZybjogV0EgR3J1cCBCb3R1IiAvPgogICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgPGRpdiBjbGFzcz0iZm9ybS1yb3ciPgogICAgICAgICAgICAgIDxsYWJlbD5XaGF0c0FwcCBIZXNhYsSxPC9sYWJlbD4KICAgICAgICAgICAgICA8c2VsZWN0IGNsYXNzPSJzZWwiIGlkPSJ3YUJvdEFjYyIgb25jaGFuZ2U9InJlbmRlcldhR3JvdXBzKCkiPjwvc2VsZWN0PgogICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgPGRpdiBjbGFzcz0iZm9ybS1yb3ciPgogICAgICAgICAgICAgIDxsYWJlbD5HcnVwIFNlw6cgdmV5YSBDaGF0IC8gR3JvdXAgSUQgR2lyPC9sYWJlbD4KICAgICAgICAgICAgICA8aW5wdXQgY2xhc3M9ImluIiBpZD0id2FUYXJnZXQiIHBsYWNlaG9sZGVyPSIxMjAzNjMwLi4uQGcudXMgdmV5YSBJRCIgb25pbnB1dD0iZGVsZXRlIHRoaXMuZGF0YXNldC5nbmFtZSIgLz4KICAgICAgICAgICAgICA8ZGl2IGNsYXNzPSJpbmxpbmUtYmFyIj4KICAgICAgICAgICAgICAgIDxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0iYnRuLWdob3N0IiBvbmNsaWNrPSJmZXRjaFdhR3JvdXBzKCkiPkdydXBsYXLEsSDDh2VrPC9idXR0b24+CiAgICAgICAgICAgICAgICA8c2VsZWN0IGNsYXNzPSJzZWwiIGlkPSJ3YUdycFNlbCIgb25jaGFuZ2U9InBpY2tXYUdyb3VwKCkiPgogICAgICAgICAgICAgICAgICA8b3B0aW9uIHZhbHVlPSIiPsOHZWtpbGVuIGdydXBsYXIuLi48L29wdGlvbj4KICAgICAgICAgICAgICAgIDwvc2VsZWN0PgogICAgICAgICAgICAgIDwvZGl2PgogICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgPGRpdiBjbGFzcz0iZm9ybS1yb3ciPgogICAgICAgICAgICAgIDxsYWJlbD5NZXNhaiBUYWJsb3N1IChIZXIgc2F0xLFyIDEgbWVzYWopPC9sYWJlbD4KICAgICAgICAgICAgICA8dGV4dGFyZWEgY2xhc3M9ImFyZWEiIGlkPSJ3YU1zZ3MiIHBsYWNlaG9sZGVyPSIxLiBtZXNhaiYjMTA7Mi4gbWVzYWomIzEwOzMuIG1lc2FqIiBvbmlucHV0PSJyZW5kZXJNc2dUYWJsZSgnd2FNc2dzJywgJ3dhVGJsV3JhcCcsICd3YVRibCcpIj48L3RleHRhcmVhPgogICAgICAgICAgICAgIDxkaXYgY2xhc3M9InRibC13cmFwIG9mZiIgaWQ9IndhVGJsV3JhcCI+PHRhYmxlIGNsYXNzPSJtc2ctdGJsIiBpZD0id2FUYmwiPjwvdGFibGU+PC9kaXY+CiAgICAgICAgICAgIDwvZGl2PgogICAgICAgICAgICA8ZGl2IGNsYXNzPSJ0d28iPgogICAgICAgICAgICAgIDxkaXYgY2xhc3M9ImZvcm0tcm93Ij4KICAgICAgICAgICAgICAgIDxsYWJlbD5IxLF6IC8gQXJhbMSxayAoU24pPC9sYWJlbD4KICAgICAgICAgICAgICAgIDxpbnB1dCBjbGFzcz0iaW4iIGlkPSJ3YVNlYyIgdHlwZT0ibnVtYmVyIiBzdGVwPSIwLjUiIG1pbj0iMC41IiB2YWx1ZT0iMiIgLz4KICAgICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgICA8ZGl2IGNsYXNzPSJmb3JtLXJvdyI+CiAgICAgICAgICAgICAgICA8bGFiZWw+WWF6xLF5b3IgU8O8cmVzaSAoU24sIDA9T3RvbWF0aWspPC9sYWJlbD4KICAgICAgICAgICAgICAgIDxpbnB1dCBjbGFzcz0iaW4iIGlkPSJ3YVR5cGluZ1NlYyIgdHlwZT0ibnVtYmVyIiBzdGVwPSIwLjIiIG1pbj0iMCIgdmFsdWU9IjAiIC8+CiAgICAgICAgICAgICAgPC9kaXY+CiAgICAgICAgICAgIDwvZGl2PgogICAgICAgICAgICA8bGFiZWwgY2xhc3M9ImNoZWNrLWxpbmUiPgogICAgICAgICAgICAgIDxpbnB1dCB0eXBlPSJjaGVja2JveCIgaWQ9IndhQXV0byIgY2hlY2tlZCAvPgogICAgICAgICAgICAgIDxzcGFuPktheWRlZGluY2Uga2FsxLFjxLEgb2xhcmFrIGJhxZ9sYXQ8L3NwYW4+CiAgICAgICAgICAgIDwvbGFiZWw+CiAgICAgICAgICAgIDxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0iYnRuLXByaW1hcnkiIG9uY2xpY2s9ImNyZWF0ZUJvdCgnd2hhdHNhcHAnKSI+V2hhdHNBcHAgQm90dW51IEJhxZ9sYXQ8L2J1dHRvbj4KICAgICAgICAgIDwvZGl2PgogICAgICAgIDwvZGl2PgoKICAgICAgICA8ZGl2IGNsYXNzPSJwYW5lbCI+CiAgICAgICAgICA8ZGl2IGNsYXNzPSJwYW5lbC1oZWFkIj4KICAgICAgICAgICAgPHNwYW4gY2xhc3M9InBhbmVsLXRpdGxlIj5XaGF0c0FwcCBIZXNhcGxhcsSxPC9zcGFuPgogICAgICAgICAgPC9kaXY+CiAgICAgICAgICA8ZGl2IGlkPSJ3YUFjY0xpc3QiPjwvZGl2PgogICAgICAgIDwvZGl2PgogICAgICA8L2Rpdj4KICAgIDwvc2VjdGlvbj4KCiAgICA8IS0tIFRFTEVHUkFNIFRPT0wgLS0+CiAgICA8c2VjdGlvbiBpZD0idmlld1RlbGVncmFtIiBjbGFzcz0ib2ZmIj4KICAgICAgPGRpdiBjbGFzcz0iZ3JpZC10d28iPgogICAgICAgIDxkaXY+CiAgICAgICAgICA8ZGl2IGNsYXNzPSJwYW5lbCI+CiAgICAgICAgICAgIDxkaXYgY2xhc3M9InBhbmVsLWhlYWQiPgogICAgICAgICAgICAgIDxzcGFuIGNsYXNzPSJwYW5lbC10aXRsZSI+VGVsZWdyYW0gR2lyacWfPC9zcGFuPgogICAgICAgICAgICAgIDxzcGFuIGNsYXNzPSJwYW5lbC1tZXRhIj5Cb3QgVG9rZW4gLyBUZWxlZm9uICsgMkZBPC9zcGFuPgogICAgICAgICAgICA8L2Rpdj4KCiAgICAgICAgICAgIDxkaXYgY2xhc3M9ImZvcm0tcm93Ij4KICAgICAgICAgICAgICA8bGFiZWw+SGVzYXAgRXRpa2V0aTwvbGFiZWw+CiAgICAgICAgICAgICAgPGlucHV0IGNsYXNzPSJpbiIgaWQ9InRnTGFiZWwiIHBsYWNlaG9sZGVyPSLDlnJuOiBURyBIZXNhcCAxIiAvPgogICAgICAgICAgICA8L2Rpdj4KCiAgICAgICAgICAgIDxkaXYgY2xhc3M9InR3byI+CiAgICAgICAgICAgICAgPGRpdiBjbGFzcz0iZm9ybS1yb3ciPgogICAgICAgICAgICAgICAgPGxhYmVsPkRlbW8gQVBJIElEPC9sYWJlbD4KICAgICAgICAgICAgICAgIDxpbnB1dCBjbGFzcz0iaW4iIGlkPSJ0Z0FwaUlkIiB2YWx1ZT0iMjA0MCIgLz4KICAgICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgICA8ZGl2IGNsYXNzPSJmb3JtLXJvdyI+CiAgICAgICAgICAgICAgICA8bGFiZWw+RGVtbyBBUEkgSGFzaDwvbGFiZWw+CiAgICAgICAgICAgICAgICA8aW5wdXQgY2xhc3M9ImluIiBpZD0idGdBcGlIYXNoIiB2YWx1ZT0iYjE4NDQxYTFmZjYwN2UxMGE5ODk4OTFhNTQ2MmU2MjciIC8+CiAgICAgICAgICAgICAgPC9kaXY+CiAgICAgICAgICAgIDwvZGl2PgoKICAgICAgICAgICAgPGRpdiBjbGFzcz0iZm9ybS1yb3ciPgogICAgICAgICAgICAgIDxsYWJlbD5Cb3QgVG9rZW4gKE9wc2l5b25lbCAtIEJvdCBnaXJpxZ9pIGnDp2luKTwvbGFiZWw+CiAgICAgICAgICAgICAgPGlucHV0IGNsYXNzPSJpbiIgaWQ9InRnQm90VG9rZW4iIHBsYWNlaG9sZGVyPSIxMjM0NTY6QUJDLURFRi4uLiIgLz4KICAgICAgICAgICAgICA8ZGl2IGNsYXNzPSJpbmxpbmUtYmFyIj4KICAgICAgICAgICAgICAgIDxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0iYnRuLWdob3N0IiBvbmNsaWNrPSJsb2dpblRlbGVncmFtQm90VG9rZW4oKSI+Qm90IFRva2VuIGlsZSBCYcSfbGE8L2J1dHRvbj4KICAgICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgPC9kaXY+CgogICAgICAgICAgICA8ZGl2IGNsYXNzPSJmb3JtLXJvdyI+CiAgICAgICAgICAgICAgPGxhYmVsPlRlbGVmb24gTnVtYXJhc8SxIChLdWxsYW7EsWPEsSBnaXJpxZ9pIGnDp2luKTwvbGFiZWw+CiAgICAgICAgICAgICAgPGlucHV0IGNsYXNzPSJpbiIgaWQ9InRnUGhvbmUiIHBsYWNlaG9sZGVyPSIrOTA1NTUxMjM0NTY3IiAvPgogICAgICAgICAgICAgIDxkaXYgY2xhc3M9ImlubGluZS1iYXIiPgogICAgICAgICAgICAgICAgPGJ1dHRvbiB0eXBlPSJidXR0b24iIGNsYXNzPSJidG4tZ2hvc3QiIG9uY2xpY2s9InNlbmRUZWxlZ3JhbUNvZGUoKSI+S29kIEfDtm5kZXI8L2J1dHRvbj4KICAgICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgPC9kaXY+CgogICAgICAgICAgICA8ZGl2IGNsYXNzPSJ0d28iPgogICAgICAgICAgICAgIDxkaXYgY2xhc3M9ImZvcm0tcm93Ij4KICAgICAgICAgICAgICAgIDxsYWJlbD5HZWxlbiBLb2Q8L2xhYmVsPgogICAgICAgICAgICAgICAgPGlucHV0IGNsYXNzPSJpbiIgaWQ9InRnQ29kZSIgcGxhY2Vob2xkZXI9IjEyMzQ1IiAvPgogICAgICAgICAgICAgIDwvZGl2PgogICAgICAgICAgICAgIDxkaXYgY2xhc3M9ImZvcm0tcm93Ij4KICAgICAgICAgICAgICAgIDxsYWJlbD4yRkEgxZ5pZnJlc2kgKFZhcnNhKTwvbGFiZWw+CiAgICAgICAgICAgICAgICA8aW5wdXQgY2xhc3M9ImluIiBpZD0idGcyZmEiIHR5cGU9InBhc3N3b3JkIiBwbGFjZWhvbGRlcj0iMkZBIMWfaWZyZXNpIiAvPgogICAgICAgICAgICAgIDwvZGl2PgogICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgPGJ1dHRvbiB0eXBlPSJidXR0b24iIGNsYXNzPSJidG4tcHJpbWFyeSIgb25jbGljaz0idmVyaWZ5VGVsZWdyYW1Mb2dpbigpIj5Lb2R1IC8gMkZBIERvxJ9ydWxhIHZlIEJhxJ9sYTwvYnV0dG9uPgogICAgICAgICAgPC9kaXY+CgogICAgICAgICAgPGRpdiBjbGFzcz0icGFuZWwiPgogICAgICAgICAgICA8ZGl2IGNsYXNzPSJwYW5lbC1oZWFkIj4KICAgICAgICAgICAgICA8c3BhbiBjbGFzcz0icGFuZWwtdGl0bGUiPlRlbGVncmFtIEJvdCBCYcWfbGF0PC9zcGFuPgogICAgICAgICAgICAgIDxzcGFuIGNsYXNzPSJwYW5lbC1tZXRhIj5DaGF0IElEPC9zcGFuPgogICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgPGRpdiBjbGFzcz0iZm9ybS1yb3ciPgogICAgICAgICAgICAgIDxsYWJlbD5Cb3QgQWTEsTwvbGFiZWw+CiAgICAgICAgICAgICAgPGlucHV0IGNsYXNzPSJpbiIgaWQ9InRnQm90TmFtZSIgcGxhY2Vob2xkZXI9IsOWcm46IFRHIEdydXAgQm90dSIgLz4KICAgICAgICAgICAgPC9kaXY+CiAgICAgICAgICAgIDxkaXYgY2xhc3M9ImZvcm0tcm93Ij4KICAgICAgICAgICAgICA8bGFiZWw+VGVsZWdyYW0gSGVzYWLEsTwvbGFiZWw+CiAgICAgICAgICAgICAgPHNlbGVjdCBjbGFzcz0ic2VsIiBpZD0idGdCb3RBY2MiPjwvc2VsZWN0PgogICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgPGRpdiBjbGFzcz0iZm9ybS1yb3ciPgogICAgICAgICAgICAgIDxsYWJlbD5IZWRlZiBDaGF0IElEPC9sYWJlbD4KICAgICAgICAgICAgICA8aW5wdXQgY2xhc3M9ImluIiBpZD0idGdUYXJnZXQiIHBsYWNlaG9sZGVyPSItMTAwMTIzNDU2Nzg5MCB2ZXlhIEBrYW5hbCIgLz4KICAgICAgICAgICAgPC9kaXY+CiAgICAgICAgICAgIDxkaXYgY2xhc3M9ImZvcm0tcm93Ij4KICAgICAgICAgICAgICA8bGFiZWw+TWVzYWogVGFibG9zdSAoSGVyIHNhdMSxciAxIG1lc2FqKTwvbGFiZWw+CiAgICAgICAgICAgICAgPHRleHRhcmVhIGNsYXNzPSJhcmVhIiBpZD0idGdNc2dzIiBwbGFjZWhvbGRlcj0iMS4gbWVzYWomIzEwOzIuIG1lc2FqJiMxMDszLiBtZXNhaiIgb25pbnB1dD0icmVuZGVyTXNnVGFibGUoJ3RnTXNncycsICd0Z1RibFdyYXAnLCAndGdUYmwnKSI+PC90ZXh0YXJlYT4KICAgICAgICAgICAgICA8ZGl2IGNsYXNzPSJ0Ymwtd3JhcCBvZmYiIGlkPSJ0Z1RibFdyYXAiPjx0YWJsZSBjbGFzcz0ibXNnLXRibCIgaWQ9InRnVGJsIj48L3RhYmxlPjwvZGl2PgogICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgPGRpdiBjbGFzcz0idHdvIj4KICAgICAgICAgICAgICA8ZGl2IGNsYXNzPSJmb3JtLXJvdyI+CiAgICAgICAgICAgICAgICA8bGFiZWw+SMSxeiAvIEFyYWzEsWsgKFNuKTwvbGFiZWw+CiAgICAgICAgICAgICAgICA8aW5wdXQgY2xhc3M9ImluIiBpZD0idGdTZWMiIHR5cGU9Im51bWJlciIgc3RlcD0iMC41IiBtaW49IjAuNSIgdmFsdWU9IjIiIC8+CiAgICAgICAgICAgICAgPC9kaXY+CiAgICAgICAgICAgICAgPGRpdiBjbGFzcz0iZm9ybS1yb3ciPgogICAgICAgICAgICAgICAgPGxhYmVsPllhesSxeW9yIFPDvHJlc2kgKFNuLCAwPU90b21hdGlrKTwvbGFiZWw+CiAgICAgICAgICAgICAgICA8aW5wdXQgY2xhc3M9ImluIiBpZD0idGdUeXBpbmdTZWMiIHR5cGU9Im51bWJlciIgc3RlcD0iMC4yIiBtaW49IjAiIHZhbHVlPSIwIiAvPgogICAgICAgICAgICAgIDwvZGl2PgogICAgICAgICAgICA8L2Rpdj4KICAgICAgICAgICAgPGxhYmVsIGNsYXNzPSJjaGVjay1saW5lIj4KICAgICAgICAgICAgICA8aW5wdXQgdHlwZT0iY2hlY2tib3giIGlkPSJ0Z0F1dG8iIGNoZWNrZWQgLz4KICAgICAgICAgICAgICA8c3Bhbj5LYXlkZWRpbmNlIGthbMSxY8SxIG9sYXJhayBiYcWfbGF0PC9zcGFuPgogICAgICAgICAgICA8L2xhYmVsPgogICAgICAgICAgICA8YnV0dG9uIHR5cGU9ImJ1dHRvbiIgY2xhc3M9ImJ0bi1wcmltYXJ5IiBvbmNsaWNrPSJjcmVhdGVCb3QoJ3RlbGVncmFtJykiPlRlbGVncmFtIEJvdHVudSBCYcWfbGF0PC9idXR0b24+CiAgICAgICAgICA8L2Rpdj4KICAgICAgICA8L2Rpdj4KCiAgICAgICAgPGRpdiBjbGFzcz0icGFuZWwiPgogICAgICAgICAgPGRpdiBjbGFzcz0icGFuZWwtaGVhZCI+CiAgICAgICAgICAgIDxzcGFuIGNsYXNzPSJwYW5lbC10aXRsZSI+VGVsZWdyYW0gSGVzYXBsYXLEsTwvc3Bhbj4KICAgICAgICAgIDwvZGl2PgogICAgICAgICAgPGRpdiBpZD0idGdBY2NMaXN0Ij48L2Rpdj4KICAgICAgICA8L2Rpdj4KICAgICAgPC9kaXY+CiAgICA8L3NlY3Rpb24+CiAgPC9kaXY+CgogIDxkaXYgY2xhc3M9Im5vdGljZSIgaWQ9Im5vdGljZSI+PC9kaXY+CgogIDxzY3JpcHQ+CiAgICBsZXQgUyA9IHsgYWNjb3VudHM6IFtdLCBib3RzOiBbXSwgbG9nczogW10sIHRvdGFsU2VudDogMCB9OwogICAgbGV0IGRjQ2hhbnMgPSB7fTsKICAgIGxldCB3YUdyb3VwcyA9IHt9OwoKICAgIGZ1bmN0aW9uIG5vdGljZShtc2cpIHsKICAgICAgY29uc3QgZWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgibm90aWNlIik7CiAgICAgIGVsLnRleHRDb250ZW50ID0gbXNnOwogICAgICBlbC5zdHlsZS5kaXNwbGF5ID0gImJsb2NrIjsKICAgICAgY2xlYXJUaW1lb3V0KHdpbmRvdy5fbnQpOwogICAgICB3aW5kb3cuX250ID0gc2V0VGltZW91dCgoKSA9PiB7IGVsLnN0eWxlLmRpc3BsYXkgPSAibm9uZSI7IH0sIDI2MDApOwogICAgfQoKICAgIGZ1bmN0aW9uIGVzYyhzKSB7CiAgICAgIHJldHVybiBTdHJpbmcocyB8fCAiIikKICAgICAgICAucmVwbGFjZSgvJi9nLCAiJmFtcDsiKQogICAgICAgIC5yZXBsYWNlKC88L2csICImbHQ7IikKICAgICAgICAucmVwbGFjZSgvPi9nLCAiJmd0OyIpCiAgICAgICAgLnJlcGxhY2UoLyIvZywgIiZxdW90OyIpOwogICAgfQoKICAgIGZ1bmN0aW9uIGZtdChuKSB7CiAgICAgIHJldHVybiBOdW1iZXIobiB8fCAwKS50b0xvY2FsZVN0cmluZygidHItVFIiKTsKICAgIH0KCiAgICBmdW5jdGlvbiB0b2dnbGVEcmF3ZXIob3BlbikgewogICAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgiZHJhd2VyIikuY2xhc3NMaXN0LnRvZ2dsZSgib3BlbiIsIG9wZW4pOwogICAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgiZHJhd2VyQmFja2Ryb3AiKS5jbGFzc0xpc3QudG9nZ2xlKCJvcGVuIiwgb3Blbik7CiAgICB9CgogICAgZnVuY3Rpb24gb3BlblZpZXcodmlldykgewogICAgICB0b2dnbGVEcmF3ZXIoZmFsc2UpOwogICAgICBjb25zdCBtYXAgPSB7CiAgICAgICAgYm90czogInZpZXdCb3RzIiwKICAgICAgICBkaXNjb3JkOiAidmlld0Rpc2NvcmQiLAogICAgICAgIHdoYXRzYXBwOiAidmlld1doYXRzYXBwIiwKICAgICAgICB0ZWxlZ3JhbTogInZpZXdUZWxlZ3JhbSIKICAgICAgfTsKICAgICAgT2JqZWN0LmVudHJpZXMobWFwKS5mb3JFYWNoKChbaywgaWRdKSA9PiB7CiAgICAgICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoaWQpLmNsYXNzTGlzdC50b2dnbGUoIm9mZiIsIGsgIT09IHZpZXcpOwogICAgICB9KTsKICAgICAgY29uc3Qga2V5cyA9IFsiYm90cyIsICJkaXNjb3JkIiwgIndoYXRzYXBwIiwgInRlbGVncmFtIl07CiAgICAgIGtleXMuZm9yRWFjaChrID0+IHsKICAgICAgICBjb25zdCBjYXAgPSBrLmNoYXJBdCgwKS50b1VwcGVyQ2FzZSgpICsgay5zbGljZSgxKTsKICAgICAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgibSIgKyBjYXApLmNsYXNzTGlzdC50b2dnbGUoImFjdGl2ZSIsIGsgPT09IHZpZXcpOwogICAgICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJxIiArIGNhcCkuY2xhc3NMaXN0LnRvZ2dsZSgiYWN0aXZlIiwgayA9PT0gdmlldyk7CiAgICAgIH0pOwogICAgfQoKICAgIGZ1bmN0aW9uIHJlbmRlck1zZ1RhYmxlKHRhSWQsIHdyYXBJZCwgdGJsSWQpIHsKICAgICAgY29uc3QgbGluZXMgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCh0YUlkKS52YWx1ZQogICAgICAgIC5zcGxpdCgvXHI/XG4vKQogICAgICAgIC5tYXAoeCA9PiB4LnRyaW0oKSkKICAgICAgICAuZmlsdGVyKEJvb2xlYW4pOwogICAgICBjb25zdCB3cmFwID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQod3JhcElkKTsKICAgICAgY29uc3QgdGJsID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQodGJsSWQpOwogICAgICBpZiAoIWxpbmVzLmxlbmd0aCkgewogICAgICAgIHdyYXAuY2xhc3NMaXN0LmFkZCgib2ZmIik7CiAgICAgICAgdGJsLmlubmVySFRNTCA9ICIiOwogICAgICAgIHJldHVybjsKICAgICAgfQogICAgICB3cmFwLmNsYXNzTGlzdC5yZW1vdmUoIm9mZiIpOwogICAgICB0YmwuaW5uZXJIVE1MID0KICAgICAgICAiPHRoZWFkPjx0cj48dGg+IzwvdGg+PHRoPk1lc2FqPC90aD48L3RyPjwvdGhlYWQ+PHRib2R5PiIgKwogICAgICAgIGxpbmVzLm1hcCgobSwgaSkgPT4gIjx0cj48dGQ+IiArIChpICsgMSkgKyAiPC90ZD48dGQ+IiArIGVzYyhtKSArICI8L3RkPjwvdHI+Iikuam9pbigiIikgKwogICAgICAgICI8L3Rib2R5PiI7CiAgICB9CgogICAgZnVuY3Rpb24gZmlsbFNlbGVjdChzZWxJZCwgaXRlbXMsIGZvcm1hdHRlcikgewogICAgICBjb25zdCBzZWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZChzZWxJZCk7CiAgICAgIGNvbnN0IHByZXYgPSBzZWwudmFsdWU7CiAgICAgIHNlbC5pbm5lckhUTUwgPSAnPG9wdGlvbiB2YWx1ZT0iIj5TZcOnaW4uLi48L29wdGlvbj4nOwogICAgICBpdGVtcy5mb3JFYWNoKGl0ZW0gPT4gewogICAgICAgIGNvbnN0IG8gPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCJvcHRpb24iKTsKICAgICAgICBvLnZhbHVlID0gaXRlbS5pZDsKICAgICAgICBvLnRleHRDb250ZW50ID0gZm9ybWF0dGVyKGl0ZW0pOwogICAgICAgIHNlbC5hcHBlbmRDaGlsZChvKTsKICAgICAgfSk7CiAgICAgIGlmIChwcmV2ICYmIGl0ZW1zLnNvbWUoeCA9PiB4LmlkID09PSBwcmV2KSkgc2VsLnZhbHVlID0gcHJldjsKICAgICAgZWxzZSBpZiAoaXRlbXNbMF0pIHNlbC52YWx1ZSA9IGl0ZW1zWzBdLmlkOwogICAgfQoKICAgIGZ1bmN0aW9uIHJlbmRlckRjQ2hhbm5lbHMoKSB7CiAgICAgIGNvbnN0IGFjY0lkID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoImRjQm90QWNjIikudmFsdWU7CiAgICAgIGNvbnN0IHNlbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJkY0NoYW5TZWwiKTsKICAgICAgY29uc3QgbGlzdCA9IGRjQ2hhbnNbYWNjSWRdIHx8IFtdOwogICAgICBzZWwuaW5uZXJIVE1MID0gJzxvcHRpb24gdmFsdWU9IiI+w4dla2lsZW4ga2FuYWxsYXIuLi48L29wdGlvbj4nOwogICAgICBsaXN0LmZvckVhY2goYyA9PiB7CiAgICAgICAgY29uc3QgbyA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoIm9wdGlvbiIpOwogICAgICAgIG8udmFsdWUgPSBjLmlkOwogICAgICAgIG8uZGF0YXNldC5jbmFtZSA9IGMubmFtZTsKICAgICAgICBvLnRleHRDb250ZW50ID0gYy5uYW1lICsgIiAoIiArIGMuaWQgKyAiKSI7CiAgICAgICAgc2VsLmFwcGVuZENoaWxkKG8pOwogICAgICB9KTsKICAgIH0KCiAgICBmdW5jdGlvbiBwaWNrRGNDaGFubmVsKCkgewogICAgICBjb25zdCBzZWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgiZGNDaGFuU2VsIik7CiAgICAgIGNvbnN0IG8gPSBzZWwub3B0aW9uc1tzZWwuc2VsZWN0ZWRJbmRleF07CiAgICAgIGlmICghbyB8fCAhby52YWx1ZSkgcmV0dXJuOwogICAgICBjb25zdCBpbnAgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgiZGNUYXJnZXQiKTsKICAgICAgaW5wLnZhbHVlID0gby52YWx1ZTsKICAgICAgaW5wLmRhdGFzZXQuY25hbWUgPSBvLmRhdGFzZXQuY25hbWUgfHwgby52YWx1ZTsKICAgIH0KCiAgICBmdW5jdGlvbiByZW5kZXJXYUdyb3VwcygpIHsKICAgICAgY29uc3QgYWNjSWQgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgid2FCb3RBY2MiKS52YWx1ZTsKICAgICAgY29uc3Qgc2VsID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoIndhR3JwU2VsIik7CiAgICAgIGNvbnN0IGxpc3QgPSB3YUdyb3Vwc1thY2NJZF0gfHwgW107CiAgICAgIHNlbC5pbm5lckhUTUwgPSAnPG9wdGlvbiB2YWx1ZT0iIj7Dh2VraWxlbiBncnVwbGFyLi4uPC9vcHRpb24+JzsKICAgICAgbGlzdC5mb3JFYWNoKGcgPT4gewogICAgICAgIGNvbnN0IG8gPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCJvcHRpb24iKTsKICAgICAgICBvLnZhbHVlID0gZy5pZDsKICAgICAgICBvLmRhdGFzZXQuZ25hbWUgPSBnLnN1YmplY3Q7CiAgICAgICAgby50ZXh0Q29udGVudCA9IGcuc3ViamVjdCArICIgKCIgKyBnLnNpemUgKyAiKSI7CiAgICAgICAgc2VsLmFwcGVuZENoaWxkKG8pOwogICAgICB9KTsKICAgIH0KCiAgICBmdW5jdGlvbiBwaWNrV2FHcm91cCgpIHsKICAgICAgY29uc3Qgc2VsID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoIndhR3JwU2VsIik7CiAgICAgIGNvbnN0IG8gPSBzZWwub3B0aW9uc1tzZWwuc2VsZWN0ZWRJbmRleF07CiAgICAgIGlmICghbyB8fCAhby52YWx1ZSkgcmV0dXJuOwogICAgICBjb25zdCBpbnAgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgid2FUYXJnZXQiKTsKICAgICAgaW5wLnZhbHVlID0gby52YWx1ZTsKICAgICAgaW5wLmRhdGFzZXQuZ25hbWUgPSBvLmRhdGFzZXQuZ25hbWUgfHwgby52YWx1ZTsKICAgIH0KCiAgICBmdW5jdGlvbiByZW5kZXJBbGwoKSB7CiAgICAgIGNvbnN0IGFjY3MgPSBTLmFjY291bnRzIHx8IFtdOwogICAgICBjb25zdCBib3RzID0gUy5ib3RzIHx8IFtdOwogICAgICBjb25zdCBhY3RpdmUgPSBib3RzLmZpbHRlcihiID0+IGIucnVubmluZykubGVuZ3RoOwoKICAgICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoImtBY2MiKS50ZXh0Q29udGVudCA9IGFjY3MubGVuZ3RoOwogICAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgia0JvdCIpLnRleHRDb250ZW50ID0gYm90cy5sZW5ndGg7CiAgICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJrQWN0IikudGV4dENvbnRlbnQgPSBhY3RpdmU7CiAgICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJrU2VudCIpLnRleHRDb250ZW50ID0gZm10KFMudG90YWxTZW50KTsKICAgICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoImJvdFN1bW1hcnlNZXRhIikudGV4dENvbnRlbnQgPSBhY3RpdmUgKyAiIEFrdGlmIC8gIiArIGJvdHMubGVuZ3RoICsgIiBUb3BsYW0iOwoKICAgICAgZmlsbFNlbGVjdCgiZGNCb3RBY2MiLCBhY2NzLmZpbHRlcihhID0+IGEucGxhdGZvcm0gPT09ICJkaXNjb3JkIiksIGEgPT4gYS5sYWJlbCArICIgWyIgKyBhLnN0YXR1cyArICJdIik7CiAgICAgIGZpbGxTZWxlY3QoIndhQm90QWNjIiwgYWNjcy5maWx0ZXIoYSA9PiBhLnBsYXRmb3JtID09PSAid2hhdHNhcHAiKSwgYSA9PiBhLmxhYmVsICsgKGEucGhvbmUgPyAiICgrIiArIGEucGhvbmUgKyAiKSIgOiAiIikgKyAiIFsiICsgYS5zdGF0dXMgKyAiXSIpOwogICAgICBmaWxsU2VsZWN0KCJ0Z0JvdEFjYyIsIGFjY3MuZmlsdGVyKGEgPT4gYS5wbGF0Zm9ybSA9PT0gInRlbGVncmFtIiksIGEgPT4gYS5sYWJlbCArICIgWyIgKyBhLnN0YXR1cyArICJdIik7CgogICAgICByZW5kZXJEY0NoYW5uZWxzKCk7CiAgICAgIHJlbmRlcldhR3JvdXBzKCk7CgogICAgICBjb25zdCBhbGxCb3RzRWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgiYWxsQm90c0xpc3QiKTsKICAgICAgaWYgKCFib3RzLmxlbmd0aCkgewogICAgICAgIGFsbEJvdHNFbC5pbm5lckhUTUwgPSAnPGRpdiBjbGFzcz0iZW1wdHkiPkhlbsO8eiBiYcWfbGF0xLFsbcSxxZ8gYm90IHlvay48L2Rpdj4nOwogICAgICB9IGVsc2UgewogICAgICAgIGFsbEJvdHNFbC5pbm5lckhUTUwgPSBib3RzLm1hcChiID0+IHsKICAgICAgICAgIGNvbnN0IGFjYyA9IGFjY3MuZmluZChhID0+IGEuaWQgPT09IGIuYWNjb3VudElkKTsKICAgICAgICAgIGNvbnN0IHB1bmlzaCA9IGIucHVuaXNobWVudCB8fCAoYWNjICYmIChhY2MucHVuaXNobWVudCA9PT0gIkJBTiIgfHwgYWNjLnB1bmlzaG1lbnQgPT09ICJNVVRFIikgPyBhY2MucHVuaXNobWVudCA6ICIiKTsKICAgICAgICAgIHJldHVybiAoCiAgICAgICAgICAgICc8ZGl2IGNsYXNzPSJjYXJkIj4nICsKICAgICAgICAgICAgICAnPGRpdiBjbGFzcz0iY2FyZC10b3AiPicgKwogICAgICAgICAgICAgICAgJzxkaXYgY2xhc3M9ImNhcmQtdGl0bGUiPicgKwogICAgICAgICAgICAgICAgICAnPHNwYW4gY2xhc3M9ImxlZCAnICsgKGIucnVubmluZyA/ICJsaXZlIiA6ICJpZGxlIikgKyAnIj48L3NwYW4+JyArCiAgICAgICAgICAgICAgICAgICc8c3Bhbj4nICsgZXNjKGIubmFtZSkgKyAnPC9zcGFuPicgKwogICAgICAgICAgICAgICAgICAnPHNwYW4gY2xhc3M9InBsYXQtdGFnIj4nICsgZXNjKGIucGxhdGZvcm0pICsgJzwvc3Bhbj4nICsKICAgICAgICAgICAgICAgICAgKHB1bmlzaCA/ICc8c3BhbiBjbGFzcz0icHVuaXNoLXJlZCI+JyArIGVzYyhwdW5pc2gpICsgJzwvc3Bhbj4nIDogJycpICsKICAgICAgICAgICAgICAgICc8L2Rpdj4nICsKICAgICAgICAgICAgICAgICc8ZGl2IHN0eWxlPSJkaXNwbGF5OmZsZXg7Z2FwOjZweDtmbGV4LXdyYXA6d3JhcDsiPicgKwogICAgICAgICAgICAgICAgICAnPGJ1dHRvbiB0eXBlPSJidXR0b24iIGNsYXNzPSInICsgKGIucnVubmluZyA/ICJidG4tcGF1c2UiIDogImJ0bi1ydW4iKSArICciIG9uY2xpY2s9InRvZ2dsZUJvdChcJycgKyBiLmlkICsgJ1wnKSI+JyArIChiLnJ1bm5pbmcgPyAiRHVyZHVyIiA6ICJCYcWfbGF0IikgKyAnPC9idXR0b24+JyArCiAgICAgICAgICAgICAgICAgICc8YnV0dG9uIHR5cGU9ImJ1dHRvbiIgY2xhc3M9ImJ0bi1naG9zdCIgb25jbGljaz0ic2V0Qm90UHVuaXNobWVudChcJycgKyBiLmlkICsgJ1wnLCBcJ01VVEVcJykiPk1VVEU8L2J1dHRvbj4nICsKICAgICAgICAgICAgICAgICAgJzxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0iYnRuLWdob3N0IiBvbmNsaWNrPSJzZXRCb3RQdW5pc2htZW50KFwnJyArIGIuaWQgKyAnXCcsIFwnQkFOXCcpIj5CQU48L2J1dHRvbj4nICsKICAgICAgICAgICAgICAgICAgJzxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0iYnRuLWRlbCIgb25jbGljaz0iZGVsQm90KFwnJyArIGIuaWQgKyAnXCcpIj5TaWw8L2J1dHRvbj4nICsKICAgICAgICAgICAgICAgICc8L2Rpdj4nICsKICAgICAgICAgICAgICAnPC9kaXY+JyArCiAgICAgICAgICAgICAgJzxkaXYgY2xhc3M9ImNhcmQtc3ViIj4nICsgZXNjKGIudGFyZ2V0TmFtZSB8fCBiLnRhcmdldElkKSArICcgLy8gJyArIChiLm1lc3NhZ2VzIHx8IFtdKS5sZW5ndGggKyAnIHNhdMSxciAvLyAnICsgYi5pbnRlcnZhbFNlYyArICdzbiAvLyAnICsgZXNjKGFjYyA/IGFjYy5sYWJlbCA6IGIuYWNjb3VudElkKSArICc8L2Rpdj4nICsKICAgICAgICAgICAgICAnPGRpdiBjbGFzcz0iY2FyZC1mb290Ij4nICsKICAgICAgICAgICAgICAgICc8c3Bhbj5Hw7ZuZGVyaWxlbiA8c3Ryb25nPicgKyBmbXQoYi5zZW50Q291bnQpICsgJzwvc3Ryb25nPjwvc3Bhbj4nICsKICAgICAgICAgICAgICAgICc8c3Bhbj5IYXRhIDxzdHJvbmc+JyArIGZtdChiLmVycm9yQ291bnQpICsgJzwvc3Ryb25nPjwvc3Bhbj4nICsKICAgICAgICAgICAgICAgICc8c3Bhbj5UdXIgPHN0cm9uZz4nICsgZm10KGIubG9vcENvdW50KSArICc8L3N0cm9uZz48L3NwYW4+JyArCiAgICAgICAgICAgICAgJzwvZGl2PicgKwogICAgICAgICAgICAnPC9kaXY+JwogICAgICAgICAgKTsKICAgICAgICB9KS5qb2luKCIiKTsKICAgICAgfQoKICAgICAgcmVuZGVyQWNjR3JvdXAoImRjQWNjTGlzdCIsIGFjY3MuZmlsdGVyKGEgPT4gYS5wbGF0Zm9ybSA9PT0gImRpc2NvcmQiKSk7CiAgICAgIHJlbmRlckFjY0dyb3VwKCJ3YUFjY0xpc3QiLCBhY2NzLmZpbHRlcihhID0+IGEucGxhdGZvcm0gPT09ICJ3aGF0c2FwcCIpKTsKICAgICAgcmVuZGVyQWNjR3JvdXAoInRnQWNjTGlzdCIsIGFjY3MuZmlsdGVyKGEgPT4gYS5wbGF0Zm9ybSA9PT0gInRlbGVncmFtIikpOwoKICAgICAgY29uc3QgbG9nRWwgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgibG9nTGlzdCIpOwogICAgICBjb25zdCBsb2dzID0gUy5sb2dzIHx8IFtdOwogICAgICBpZiAoIWxvZ3MubGVuZ3RoKSB7CiAgICAgICAgbG9nRWwuaW5uZXJIVE1MID0gJzxkaXYgY2xhc3M9ImVtcHR5Ij5Mb2cga2F5ZMSxIHlvay48L2Rpdj4nOwogICAgICB9IGVsc2UgewogICAgICAgIGxvZ0VsLmlubmVySFRNTCA9IGxvZ3MubWFwKGwgPT4gJzxkaXYgY2xhc3M9ImxvZy1pdGVtIj48c3Bhbj5bJyArIGVzYyhsLnRpbWUpICsgJ108L3NwYW4+JyArIGVzYyhsLnRleHQpICsgJzwvZGl2PicpLmpvaW4oIiIpOwogICAgICB9CiAgICB9CgogICAgZnVuY3Rpb24gcmVuZGVyQWNjR3JvdXAoZWxJZCwgbGlzdCkgewogICAgICBjb25zdCBlbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKGVsSWQpOwogICAgICBpZiAoIWxpc3QubGVuZ3RoKSB7CiAgICAgICAgZWwuaW5uZXJIVE1MID0gJzxkaXYgY2xhc3M9ImVtcHR5Ij5LYXnEsXRsxLEgaGVzYXAgeW9rLjwvZGl2Pic7CiAgICAgICAgcmV0dXJuOwogICAgICB9CiAgICAgIGVsLmlubmVySFRNTCA9IGxpc3QubWFwKGEgPT4gKAogICAgICAgICc8ZGl2IGNsYXNzPSJjYXJkIj4nICsKICAgICAgICAgICc8ZGl2IGNsYXNzPSJjYXJkLXRvcCI+JyArCiAgICAgICAgICAgICc8ZGl2IGNsYXNzPSJjYXJkLXRpdGxlIj4nICsKICAgICAgICAgICAgICAnPHNwYW4+JyArIGVzYyhhLmxhYmVsKSArICc8L3NwYW4+JyArCiAgICAgICAgICAgICAgJzxzcGFuIGNsYXNzPSJiYWRnZSAnICsgZXNjKGEuc3RhdHVzKSArICciPicgKyBlc2MoYS5zdGF0dXMpICsgJzwvc3Bhbj4nICsKICAgICAgICAgICAgICAoYS5wdW5pc2htZW50ID8gJzxzcGFuIGNsYXNzPSJwdW5pc2gtcmVkIj4nICsgZXNjKGEucHVuaXNobWVudCkgKyAnPC9zcGFuPicgOiAnJykgKwogICAgICAgICAgICAnPC9kaXY+JyArCiAgICAgICAgICAgICc8ZGl2IHN0eWxlPSJkaXNwbGF5OmZsZXg7Z2FwOjZweDsiPicgKwogICAgICAgICAgICAgIChhLnBsYXRmb3JtID09PSAid2hhdHNhcHAiICYmIGEucGhvbmUgPyAnPGJ1dHRvbiB0eXBlPSJidXR0b24iIGNsYXNzPSJidG4tZ2hvc3QiIG9uY2xpY2s9InJlUGFpcldhKFwnJyArIGEuaWQgKyAnXCcsIFwnJyArIGVzYyhhLnBob25lKSArICdcJykiPlllbmkgS29kPC9idXR0b24+JyA6ICcnKSArCiAgICAgICAgICAgICAgJzxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0iYnRuLWRlbCIgb25jbGljaz0iZGVsQWNjKFwnJyArIGEuaWQgKyAnXCcpIj5TaWw8L2J1dHRvbj4nICsKICAgICAgICAgICAgJzwvZGl2PicgKwogICAgICAgICAgJzwvZGl2PicgKwogICAgICAgICAgJzxkaXYgY2xhc3M9ImNhcmQtc3ViIj4nICsgKGEucGhvbmUgPyAiKyIgKyBlc2MoYS5waG9uZSkgKyAiIC8vICIgOiAiIikgKyBlc2MoYS5tb2RlIHx8IGEucGxhdGZvcm0pICsgJzwvZGl2PicgKwogICAgICAgICAgKGEucGFpcmluZ0NvZGUgPyAnPGRpdiBjbGFzcz0icGFpci1ib3giPicgKyBlc2MoYS5wYWlyaW5nQ29kZSkgKyAnPC9kaXY+JyA6ICcnKSArCiAgICAgICAgICAoYS5sYXN0RXJyb3IgPyAnPGRpdiBjbGFzcz0iY2FyZC1zdWIiIHN0eWxlPSJjb2xvcjojZmY1MjUyOyI+JyArIGVzYyhhLmxhc3RFcnJvcikgKyAnPC9kaXY+JyA6ICcnKSArCiAgICAgICAgJzwvZGl2PicKICAgICAgKSkuam9pbigiIik7CiAgICB9CgogICAgYXN5bmMgZnVuY3Rpb24gc3luYyhub3RpZnkgPSBmYWxzZSkgewogICAgICB0cnkgewogICAgICAgIGNvbnN0IHIgPSBhd2FpdCBmZXRjaCgiL2FwaS9zdGF0ZSIpOwogICAgICAgIFMgPSBhd2FpdCByLmpzb24oKTsKICAgICAgICByZW5kZXJBbGwoKTsKICAgICAgICBpZiAobm90aWZ5KSBub3RpY2UoIkfDvG5jZWxsZW5kaSIpOwogICAgICB9IGNhdGNoIChfKSB7CiAgICAgICAgaWYgKG5vdGlmeSkgbm90aWNlKCJCYcSfbGFudMSxIGhhdGFzxLEiKTsKICAgICAgfQogICAgfQoKICAgIGFzeW5jIGZ1bmN0aW9uIGFkZERpc2NvcmRBY2NvdW50KCkgewogICAgICBjb25zdCBsYWJlbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJkY0xhYmVsIikudmFsdWUudHJpbSgpOwogICAgICBjb25zdCB0b2tlbiA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJkY1Rva2VuIikudmFsdWUudHJpbSgpOwogICAgICBjb25zdCByID0gYXdhaXQgZmV0Y2goIi9hcGkvZGlzY29yZC9hY2NvdW50cyIsIHsKICAgICAgICBtZXRob2Q6ICJQT1NUIiwKICAgICAgICBoZWFkZXJzOiB7ICJDb250ZW50LVR5cGUiOiAiYXBwbGljYXRpb24vanNvbiIgfSwKICAgICAgICBib2R5OiBKU09OLnN0cmluZ2lmeSh7IGxhYmVsLCB0b2tlbiB9KQogICAgICB9KTsKICAgICAgY29uc3QgZCA9IGF3YWl0IHIuanNvbigpOwogICAgICBpZiAoIXIub2spIHJldHVybiBub3RpY2UoZC5lcnJvciB8fCAiRGlzY29yZCBiYcSfbGFuYW1hZMSxIik7CiAgICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJkY0xhYmVsIikudmFsdWUgPSAiIjsKICAgICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoImRjVG9rZW4iKS52YWx1ZSA9ICIiOwogICAgICBub3RpY2UoIkRpc2NvcmQgaGVzYWLEsSBla2xlbmRpIik7CiAgICAgIHN5bmMoKTsKICAgIH0KCiAgICBhc3luYyBmdW5jdGlvbiBmZXRjaERjQ2hhbm5lbHMoKSB7CiAgICAgIGNvbnN0IGlkID0gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoImRjQm90QWNjIikudmFsdWU7CiAgICAgIGlmICghaWQpIHJldHVybiBub3RpY2UoIkRpc2NvcmQgaGVzYWLEsSBzZcOnaW4iKTsKICAgICAgbm90aWNlKCJLYW5hbGxhciDDp2VraWxpeW9yLi4uIik7CiAgICAgIGNvbnN0IHIgPSBhd2FpdCBmZXRjaCgiL2FwaS9kaXNjb3JkL2FjY291bnRzLyIgKyBpZCArICIvY2hhbm5lbHMiKTsKICAgICAgY29uc3QgZCA9IGF3YWl0IHIuanNvbigpOwogICAgICBpZiAoIXIub2spIHJldHVybiBub3RpY2UoZC5lcnJvciB8fCAiS2FuYWxsYXIgw6dla2lsZW1lZGkiKTsKICAgICAgZGNDaGFuc1tpZF0gPSBkLmNoYW5uZWxzIHx8IFtdOwogICAgICByZW5kZXJEY0NoYW5uZWxzKCk7CiAgICAgIG5vdGljZSgoZC5jaGFubmVscyB8fCBbXSkubGVuZ3RoICsgIiBrYW5hbCBsaXN0ZWxlbmRpIik7CiAgICB9CgogICAgYXN5bmMgZnVuY3Rpb24gYWRkV2hhdHNhcHBBY2NvdW50KCkgewogICAgICBjb25zdCBsYWJlbCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJ3YUxhYmVsIikudmFsdWUudHJpbSgpOwogICAgICBjb25zdCBwaG9uZSA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJ3YVBob25lIikudmFsdWUudHJpbSgpOwogICAgICBub3RpY2UoIjggaGFuZWxpIGtvZCBpc3Rlbml5b3IuLi4iKTsKICAgICAgY29uc3QgciA9IGF3YWl0IGZldGNoKCIvYXBpL3doYXRzYXBwL2FjY291bnRzIiwgewogICAgICAgIG1ldGhvZDogIlBPU1QiLAogICAgICAgIGhlYWRlcnM6IHsgIkNvbnRlbnQtVHlwZSI6ICJhcHBsaWNhdGlvbi9qc29uIiB9LAogICAgICAgIGJvZHk6IEpTT04uc3RyaW5naWZ5KHsgbGFiZWwsIHBob25lIH0pCiAgICAgIH0pOwogICAgICBjb25zdCBkID0gYXdhaXQgci5qc29uKCk7CiAgICAgIGlmICghci5vaykgcmV0dXJuIG5vdGljZShkLmVycm9yIHx8ICJLb2Qgw7xyZXRpbGVtZWRpIik7CiAgICAgIGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJ3YUxhYmVsIikudmFsdWUgPSAiIjsKICAgICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoIndhUGhvbmUiKS52YWx1ZSA9ICIiOwogICAgICBub3RpY2UoIkXFn2xlxZ9tZSBrb2R1IGhhesSxciIpOwogICAgICBzeW5jKCk7CiAgICB9CgogICAgYXN5bmMgZnVuY3Rpb24gcmVQYWlyV2EoaWQsIHBob25lKSB7CiAgICAgIG5vdGljZSgiWWVuaSBrb2QgaXN0ZW5peW9yLi4uIik7CiAgICAgIGNvbnN0IHIgPSBhd2FpdCBmZXRjaCgiL2FwaS93aGF0c2FwcC9hY2NvdW50cy8iICsgaWQgKyAiL3BhaXIiLCB7CiAgICAgICAgbWV0aG9kOiAiUE9TVCIsCiAgICAgICAgaGVhZGVyczogeyAiQ29udGVudC1UeXBlIjogImFwcGxpY2F0aW9uL2pzb24iIH0sCiAgICAgICAgYm9keTogSlNPTi5zdHJpbmdpZnkoeyBwaG9uZSB9KQogICAgICB9KTsKICAgICAgY29uc3QgZCA9IGF3YWl0IHIuanNvbigpOwogICAgICBpZiAoIXIub2spIHJldHVybiBub3RpY2UoZC5lcnJvciB8fCAiS29kIGFsxLFuYW1hZMSxIik7CiAgICAgIG5vdGljZSgiWWVuaSA4IGhhbmVsaSBrb2QgaGF6xLFyIik7CiAgICAgIHN5bmMoKTsKICAgIH0KCiAgICBhc3luYyBmdW5jdGlvbiBmZXRjaFdhR3JvdXBzKCkgewogICAgICBjb25zdCBpZCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJ3YUJvdEFjYyIpLnZhbHVlOwogICAgICBpZiAoIWlkKSByZXR1cm4gbm90aWNlKCJXaGF0c0FwcCBoZXNhYsSxIHNlw6dpbiIpOwogICAgICBub3RpY2UoIkdydXBsYXIgw6dla2lsaXlvci4uLiIpOwogICAgICBjb25zdCByID0gYXdhaXQgZmV0Y2goIi9hcGkvd2hhdHNhcHAvYWNjb3VudHMvIiArIGlkICsgIi9ncm91cHMiKTsKICAgICAgY29uc3QgZCA9IGF3YWl0IHIuanNvbigpOwogICAgICBpZiAoIXIub2spIHJldHVybiBub3RpY2UoZC5lcnJvciB8fCAiR3J1cGxhciDDp2VraWxlbWVkaSIpOwogICAgICB3YUdyb3Vwc1tpZF0gPSBkLmdyb3VwcyB8fCBbXTsKICAgICAgcmVuZGVyV2FHcm91cHMoKTsKICAgICAgbm90aWNlKChkLmdyb3VwcyB8fCBbXSkubGVuZ3RoICsgIiBncnVwIGxpc3RlbGVuZGkiKTsKICAgIH0KCiAgICBhc3luYyBmdW5jdGlvbiBsb2dpblRlbGVncmFtQm90VG9rZW4oKSB7CiAgICAgIGNvbnN0IHIgPSBhd2FpdCBmZXRjaCgiL2FwaS90ZWxlZ3JhbS9ib3QtbG9naW4iLCB7CiAgICAgICAgbWV0aG9kOiAiUE9TVCIsCiAgICAgICAgaGVhZGVyczogeyAiQ29udGVudC1UeXBlIjogImFwcGxpY2F0aW9uL2pzb24iIH0sCiAgICAgICAgYm9keTogSlNPTi5zdHJpbmdpZnkoewogICAgICAgICAgbGFiZWw6IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJ0Z0xhYmVsIikudmFsdWUudHJpbSgpLAogICAgICAgICAgYXBpSWQ6IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJ0Z0FwaUlkIikudmFsdWUudHJpbSgpLAogICAgICAgICAgYXBpSGFzaDogZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoInRnQXBpSGFzaCIpLnZhbHVlLnRyaW0oKSwKICAgICAgICAgIGJvdFRva2VuOiBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgidGdCb3RUb2tlbiIpLnZhbHVlLnRyaW0oKQogICAgICAgIH0pCiAgICAgIH0pOwogICAgICBjb25zdCBkID0gYXdhaXQgci5qc29uKCk7CiAgICAgIGlmICghci5vaykgcmV0dXJuIG5vdGljZShkLmVycm9yIHx8ICJCb3QgZ2lyacWfaSBiYcWfYXLEsXPEsXoiKTsKICAgICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoInRnQm90VG9rZW4iKS52YWx1ZSA9ICIiOwogICAgICBub3RpY2UoIlRlbGVncmFtIGJvdCBiYcSfbGFuZMSxIik7CiAgICAgIHN5bmMoKTsKICAgIH0KCiAgICBhc3luYyBmdW5jdGlvbiBzZW5kVGVsZWdyYW1Db2RlKCkgewogICAgICBjb25zdCByID0gYXdhaXQgZmV0Y2goIi9hcGkvdGVsZWdyYW0vc2VuZC1jb2RlIiwgewogICAgICAgIG1ldGhvZDogIlBPU1QiLAogICAgICAgIGhlYWRlcnM6IHsgIkNvbnRlbnQtVHlwZSI6ICJhcHBsaWNhdGlvbi9qc29uIiB9LAogICAgICAgIGJvZHk6IEpTT04uc3RyaW5naWZ5KHsKICAgICAgICAgIGxhYmVsOiBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgidGdMYWJlbCIpLnZhbHVlLnRyaW0oKSwKICAgICAgICAgIGFwaUlkOiBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgidGdBcGlJZCIpLnZhbHVlLnRyaW0oKSwKICAgICAgICAgIGFwaUhhc2g6IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJ0Z0FwaUhhc2giKS52YWx1ZS50cmltKCksCiAgICAgICAgICBwaG9uZTogZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoInRnUGhvbmUiKS52YWx1ZS50cmltKCkKICAgICAgICB9KQogICAgICB9KTsKICAgICAgY29uc3QgZCA9IGF3YWl0IHIuanNvbigpOwogICAgICBpZiAoIXIub2spIHJldHVybiBub3RpY2UoZC5lcnJvciB8fCAiS29kIGfDtm5kZXJpbGVtZWRpIik7CiAgICAgIG5vdGljZSgiR2lyacWfIGtvZHUgZ8O2bmRlcmlsZGkiKTsKICAgICAgc3luYygpOwogICAgfQoKICAgIGFzeW5jIGZ1bmN0aW9uIHZlcmlmeVRlbGVncmFtTG9naW4oKSB7CiAgICAgIGNvbnN0IHIgPSBhd2FpdCBmZXRjaCgiL2FwaS90ZWxlZ3JhbS92ZXJpZnkiLCB7CiAgICAgICAgbWV0aG9kOiAiUE9TVCIsCiAgICAgICAgaGVhZGVyczogeyAiQ29udGVudC1UeXBlIjogImFwcGxpY2F0aW9uL2pzb24iIH0sCiAgICAgICAgYm9keTogSlNPTi5zdHJpbmdpZnkoewogICAgICAgICAgcGhvbmU6IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJ0Z1Bob25lIikudmFsdWUudHJpbSgpLAogICAgICAgICAgY29kZTogZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoInRnQ29kZSIpLnZhbHVlLnRyaW0oKSwKICAgICAgICAgIHBhc3N3b3JkOiBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgidGcyZmEiKS52YWx1ZQogICAgICAgIH0pCiAgICAgIH0pOwogICAgICBjb25zdCBkID0gYXdhaXQgci5qc29uKCk7CiAgICAgIGlmICghci5vaykgcmV0dXJuIG5vdGljZShkLmVycm9yIHx8ICJEb8SfcnVsYW1hIGJhxZ9hcsSxc8SxeiIpOwogICAgICBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgidGdDb2RlIikudmFsdWUgPSAiIjsKICAgICAgZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoInRnMmZhIikudmFsdWUgPSAiIjsKICAgICAgbm90aWNlKCJUZWxlZ3JhbSBoZXNhYsSxIGJhxJ9sYW5kxLEiKTsKICAgICAgc3luYygpOwogICAgfQoKICAgIGFzeW5jIGZ1bmN0aW9uIGNyZWF0ZUJvdChwbGF0Zm9ybSkgewogICAgICBsZXQgcGF5bG9hZDsKICAgICAgaWYgKHBsYXRmb3JtID09PSAiZGlzY29yZCIpIHsKICAgICAgICBjb25zdCBpbnAgPSBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgiZGNUYXJnZXQiKTsKICAgICAgICBwYXlsb2FkID0gewogICAgICAgICAgcGxhdGZvcm06ICJkaXNjb3JkIiwKICAgICAgICAgIG5hbWU6IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJkY0JvdE5hbWUiKS52YWx1ZS50cmltKCksCiAgICAgICAgICBhY2NvdW50SWQ6IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJkY0JvdEFjYyIpLnZhbHVlLAogICAgICAgICAgdGFyZ2V0SWQ6IGlucC52YWx1ZS50cmltKCksCiAgICAgICAgICB0YXJnZXROYW1lOiBpbnAuZGF0YXNldC5jbmFtZSB8fCBpbnAudmFsdWUudHJpbSgpLAogICAgICAgICAgbWVzc2FnZXNUZXh0OiBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgiZGNNc2dzIikudmFsdWUsCiAgICAgICAgICBpbnRlcnZhbFNlYzogTnVtYmVyKGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJkY1NlYyIpLnZhbHVlKSB8fCAyLAogICAgICAgICAgdHlwaW5nU2VjOiBOdW1iZXIoZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoImRjVHlwaW5nU2VjIikudmFsdWUpIHx8IDAsCiAgICAgICAgICBhdXRvU3RhcnQ6IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJkY0F1dG8iKS5jaGVja2VkCiAgICAgICAgfTsKICAgICAgfSBlbHNlIGlmIChwbGF0Zm9ybSA9PT0gIndoYXRzYXBwIikgewogICAgICAgIGNvbnN0IGlucCA9IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJ3YVRhcmdldCIpOwogICAgICAgIHBheWxvYWQgPSB7CiAgICAgICAgICBwbGF0Zm9ybTogIndoYXRzYXBwIiwKICAgICAgICAgIG5hbWU6IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJ3YUJvdE5hbWUiKS52YWx1ZS50cmltKCksCiAgICAgICAgICBhY2NvdW50SWQ6IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJ3YUJvdEFjYyIpLnZhbHVlLAogICAgICAgICAgdGFyZ2V0SWQ6IGlucC52YWx1ZS50cmltKCksCiAgICAgICAgICB0YXJnZXROYW1lOiBpbnAuZGF0YXNldC5nbmFtZSB8fCBpbnAudmFsdWUudHJpbSgpLAogICAgICAgICAgbWVzc2FnZXNUZXh0OiBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgid2FNc2dzIikudmFsdWUsCiAgICAgICAgICBpbnRlcnZhbFNlYzogTnVtYmVyKGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJ3YVNlYyIpLnZhbHVlKSB8fCAyLAogICAgICAgICAgdHlwaW5nU2VjOiBOdW1iZXIoZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoIndhVHlwaW5nU2VjIikudmFsdWUpIHx8IDAsCiAgICAgICAgICBhdXRvU3RhcnQ6IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJ3YUF1dG8iKS5jaGVja2VkCiAgICAgICAgfTsKICAgICAgfSBlbHNlIHsKICAgICAgICBwYXlsb2FkID0gewogICAgICAgICAgcGxhdGZvcm06ICJ0ZWxlZ3JhbSIsCiAgICAgICAgICBuYW1lOiBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgidGdCb3ROYW1lIikudmFsdWUudHJpbSgpLAogICAgICAgICAgYWNjb3VudElkOiBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgidGdCb3RBY2MiKS52YWx1ZSwKICAgICAgICAgIHRhcmdldElkOiBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgidGdUYXJnZXQiKS52YWx1ZS50cmltKCksCiAgICAgICAgICB0YXJnZXROYW1lOiBkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgidGdUYXJnZXQiKS52YWx1ZS50cmltKCksCiAgICAgICAgICBtZXNzYWdlc1RleHQ6IGRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCJ0Z01zZ3MiKS52YWx1ZSwKICAgICAgICAgIGludGVydmFsU2VjOiBOdW1iZXIoZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoInRnU2VjIikudmFsdWUpIHx8IDIsCiAgICAgICAgICB0eXBpbmdTZWM6IE51bWJlcihkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgidGdUeXBpbmdTZWMiKS52YWx1ZSkgfHwgMCwKICAgICAgICAgIGF1dG9TdGFydDogZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoInRnQXV0byIpLmNoZWNrZWQKICAgICAgICB9OwogICAgICB9CgogICAgICBjb25zdCByID0gYXdhaXQgZmV0Y2goIi9hcGkvYm90cyIsIHsKICAgICAgICBtZXRob2Q6ICJQT1NUIiwKICAgICAgICBoZWFkZXJzOiB7ICJDb250ZW50LVR5cGUiOiAiYXBwbGljYXRpb24vanNvbiIgfSwKICAgICAgICBib2R5OiBKU09OLnN0cmluZ2lmeShwYXlsb2FkKQogICAgICB9KTsKICAgICAgY29uc3QgZCA9IGF3YWl0IHIuanNvbigpOwogICAgICBpZiAoIXIub2spIHJldHVybiBub3RpY2UoZC5lcnJvciB8fCAiQm90IGJhxZ9sYXTEsWxhbWFkxLEiKTsKICAgICAgbm90aWNlKCJCb3QgYmHFn2xhdMSxbGTEsSIpOwogICAgICBhd2FpdCBzeW5jKCk7CiAgICAgIG9wZW5WaWV3KCJib3RzIik7CiAgICB9CgogICAgYXN5bmMgZnVuY3Rpb24gdG9nZ2xlQm90KGlkKSB7CiAgICAgIGF3YWl0IGZldGNoKCIvYXBpL2JvdHMvIiArIGlkICsgIi90b2dnbGUiLCB7IG1ldGhvZDogIlBPU1QiIH0pOwogICAgICBzeW5jKCk7CiAgICB9CgogICAgYXN5bmMgZnVuY3Rpb24gc2V0Qm90UHVuaXNobWVudChpZCwgcHVuaXNobWVudCkgewogICAgICBhd2FpdCBmZXRjaCgiL2FwaS9ib3RzLyIgKyBpZCArICIvcHVuaXNobWVudCIsIHsKICAgICAgICBtZXRob2Q6ICJQT1NUIiwKICAgICAgICBoZWFkZXJzOiB7ICJDb250ZW50LVR5cGUiOiAiYXBwbGljYXRpb24vanNvbiIgfSwKICAgICAgICBib2R5OiBKU09OLnN0cmluZ2lmeSh7IHB1bmlzaG1lbnQgfSkKICAgICAgfSk7CiAgICAgIHN5bmMoKTsKICAgIH0KCiAgICBhc3luYyBmdW5jdGlvbiBkZWxCb3QoaWQpIHsKICAgICAgaWYgKCFjb25maXJtKCJCb3Qgc2lsaW5zaW4gbWk/IikpIHJldHVybjsKICAgICAgYXdhaXQgZmV0Y2goIi9hcGkvYm90cy8iICsgaWQsIHsgbWV0aG9kOiAiREVMRVRFIiB9KTsKICAgICAgc3luYygpOwogICAgfQoKICAgIGFzeW5jIGZ1bmN0aW9uIGRlbEFjYyhpZCkgewogICAgICBpZiAoIWNvbmZpcm0oIkhlc2FwIHNpbGluc2luIG1pPyIpKSByZXR1cm47CiAgICAgIGF3YWl0IGZldGNoKCIvYXBpL2FjY291bnRzLyIgKyBpZCwgeyBtZXRob2Q6ICJERUxFVEUiIH0pOwogICAgICBzeW5jKCk7CiAgICB9CgogICAgYXN5bmMgZnVuY3Rpb24gY2xlYXJMb2dzKCkgewogICAgICBhd2FpdCBmZXRjaCgiL2FwaS9sb2dzIiwgeyBtZXRob2Q6ICJERUxFVEUiIH0pOwogICAgICBzeW5jKCk7CiAgICB9CgogICAgc3luYygpOwogICAgc2V0SW50ZXJ2YWwoKCkgPT4gc3luYyhmYWxzZSksIDI1MDApOwogIDwvc2NyaXB0Pgo8L2JvZHk+CjwvaHRtbD4=", "base64").toString("utf8");

app.get("/", (req, res) => {
  res.type("html").send(INDEX_HTML);
});

app.use((req, res) => {
  if (req.path.startsWith("/api/")) {
    return res.status(404).json({ error: "Bulunamadi" });
  }
  return res.type("html").send(INDEX_HTML);
});

process.on("unhandledRejection", (err) => {
  console.error("UnhandledRejection:", err?.message || err);
});
process.on("uncaughtException", (err) => {
  console.error("UncaughtException:", err?.message || err);
});

async function restoreAll() {
  for (const acc of state.accounts) {
    if (acc.platform === "whatsapp") {
      const credsFile = path.join(getWaSessionDir(acc.id), "creds.json");
      if (fs.existsSync(credsFile)) {
        connectWhatsapp(acc.id).catch(() => {});
      }
    } else if (acc.platform === "discord" && acc.token) {
      connectDiscord(acc.id).catch(() => {});
    } else if (acc.platform === "telegram" && (acc.sessionString || acc.botToken)) {
      connectTelegramSaved(acc.id).catch(() => {});
    }
  }
  setTimeout(() => {
    for (const bot of state.bots) {
      if (bot.running) startBot(bot.id);
    }
  }, 2500);
}

restoreAll();

app.listen(PORT, "0.0.0.0", () => {
  console.log("GUNEY INAT TOOL aktif: http://0.0.0.0:" + PORT);
});
