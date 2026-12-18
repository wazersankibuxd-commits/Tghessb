const crypto = require("crypto");
if (!globalThis.crypto) {
  globalThis.crypto = crypto.webcrypto || crypto;
}

const express = require("express");
const fs = require("fs");
const path = require("path");
const pino = require("pino");
const WebSocket = require("ws");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  Browsers,
  DisconnectReason
} = require("@whiskeysockets/baileys");

const app = express();
const PORT = process.env.PORT || 3000;
const BASE_DIR = process.env.DATA_DIR || __dirname;
const DATA_FILE = path.join(BASE_DIR, "guney-data.json");
const WA_AUTH_ROOT = path.join(BASE_DIR, "wa-sessions");

app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));

function defaultState() {
  return {
    accounts: { discord: [], whatsapp: [], telegram: [] },
    tasks: []
  };
}

function loadStore() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        return {
          accounts: {
            discord: Array.isArray(parsed.accounts?.discord) ? parsed.accounts.discord : [],
            whatsapp: Array.isArray(parsed.accounts?.whatsapp) ? parsed.accounts.whatsapp : [],
            telegram: Array.isArray(parsed.accounts?.telegram) ? parsed.accounts.telegram : []
          },
          tasks: Array.isArray(parsed.tasks) ? parsed.tasks : []
        };
      }
    }
  } catch (err) {
    console.error("[STORE LOAD]", err.message);
  }
  return defaultState();
}

const store = loadStore();

function saveStore() {
  try {
    if (!fs.existsSync(BASE_DIR)) {
      fs.mkdirSync(BASE_DIR, { recursive: true });
    }
    const tmpFile = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(store, null, 2), "utf8");
    fs.renameSync(tmpFile, DATA_FILE);
  } catch (err) {
    console.error("[STORE SAVE]", err.message);
  }
}

function normalizePhone(raw) {
  return String(raw || "").replace(/[^\d]/g, "");
}

function formatCodeDash(code) {
  const clean = String(code || "").trim().toUpperCase();
  if (clean.length === 8 && !clean.includes("-")) {
    return `${clean.slice(0, 4)}-${clean.slice(4, 8)}`;
  }
  return clean;
}

async function safeFetchJson(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    return { ok: res.ok, status: res.status, data: json };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------- DISCORD CLIENT & VOICE STATE ----------------
const discordVoiceHolders = new Map(); // sessionId -> { meta, ws, heartbeat, keepalive, closedByUser }

function cleanDiscordToken(raw) {
  return String(raw || "").trim().replace(/^Bot\s+/i, "");
}

async function fetchDiscordGuildsAndChannels(rawToken) {
  const token = cleanDiscordToken(rawToken);
  if (!token) {
    throw new Error("Geçerli bir Discord Bot Token girilmelidir.");
  }

  const headers = {
    Authorization: `Bot ${token}`,
    "User-Agent": "GuneyTool (https://railway.app, 3.2.0)"
  };

  const meRes = await safeFetchJson("https://discord.com/api/v10/users/@me", { headers });
  if (!meRes.ok) {
    throw new Error(`Discord giriş başarısız (${meRes.status}): Token geçersiz veya yetkisiz.`);
  }

  const guildsRes = await safeFetchJson("https://discord.com/api/v10/users/@me/guilds", { headers });
  const rawGuilds = Array.isArray(guildsRes.data) ? guildsRes.data : [];

  const guilds = [];
  const allChannels = [];

  for (const g of rawGuilds) {
    const chRes = await safeFetchJson(`https://discord.com/api/v10/guilds/${encodeURIComponent(g.id)}/channels`, { headers });
    const list = Array.isArray(chRes.data) ? chRes.data : [];
    const textChannels = list
      .filter(c => c && (c.type === 0 || c.type === 5))
      .map(c => ({ id: String(c.id), name: String(c.name || "kanal"), type: c.type }));
    const voiceChannels = list
      .filter(c => c && (c.type === 2 || c.type === 13))
      .map(c => ({ id: String(c.id), name: String(c.name || "ses"), type: c.type }));

    const guildObj = {
      id: String(g.id),
      name: String(g.name || g.id),
      textChannels,
      voiceChannels
    };
    guilds.push(guildObj);

    for (const c of [...textChannels, ...voiceChannels]) {
      allChannels.push({ ...c, guildId: guildObj.id, guildName: guildObj.name });
    }
  }

  return {
    botUser: meRes.data,
    guilds,
    channels: allChannels
  };
}

function getVoiceSessionsPublic() {
  return [...discordVoiceHolders.values()].map(v => v.meta);
}

function stopDiscordVoiceSession(sessionId) {
  const key = String(sessionId);
  const holder = discordVoiceHolders.get(key);
  if (!holder) return false;
  holder.closedByUser = true;
  if (holder.heartbeat) {
    clearInterval(holder.heartbeat);
    holder.heartbeat = null;
  }
  if (holder.keepalive) {
    clearInterval(holder.keepalive);
    holder.keepalive = null;
  }
  if (holder.ws) {
    try {
      // Gateway Opcode 4: Voice State Update with channel_id: null to leave voice channel
      if (holder.ws.readyState === WebSocket.OPEN) {
        holder.ws.send(JSON.stringify({
          op: 4,
          d: {
            guild_id: holder.meta.guildId,
            channel_id: null,
            self_mute: false,
            self_deaf: false
          }
        }));
      }
      holder.ws.close(1000, "Stopped by user");
    } catch {}
  }
  discordVoiceHolders.delete(key);
  return true;
}

async function joinDiscordVoiceAndHold({ account, guildId, channelId, guildName = "", channelName = "" }) {
  const token = cleanDiscordToken(account?.secret);
  if (!token) {
    throw new Error("Discord hesabı için bot token bulunamadı.");
  }
  if (!guildId || !channelId) {
    throw new Error("Sunucu ve ses kanalı seçilmelidir.");
  }

  // Aynı hesap için önceki ses oturumu varsa temizle
  for (const [existingId, existing] of discordVoiceHolders.entries()) {
    if (String(existing.meta.accountId) === String(account.id)) {
      stopDiscordVoiceSession(existingId);
    }
  }

  const gwRes = await safeFetchJson("https://discord.com/api/v10/gateway/bot", {
    headers: {
      Authorization: `Bot ${token}`,
      "User-Agent": "GuneyTool (https://railway.app, 3.2.0)"
    }
  });

  const gwUrl = gwRes.data?.url
    ? `${gwRes.data.url.replace(/\/+$/, "")}/?v=10&encoding=json`
    : "wss://gateway.discord.gg/?v=10&encoding=json";

  const sessionId = `voice_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const meta = {
    id: sessionId,
    accountId: String(account.id),
    accountName: String(account.name || "Discord Bot"),
    guildId: String(guildId),
    guildName: String(guildName || guildId),
    channelId: String(channelId),
    channelName: String(channelName || channelId),
    joinedAt: new Date().toLocaleString("tr-TR"),
    status: "waiting"
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(gwUrl);
    let seq = null;
    let hbTimer = null;

    const holder = {
      meta,
      ws,
      heartbeat: null,
      keepalive: null,
      closedByUser: false
    };
    discordVoiceHolders.set(sessionId, holder);

    const finishOk = () => {
      if (!settled) {
        settled = true;
        resolve(meta);
      }
    };

    const finishErr = (msg) => {
      stopDiscordVoiceSession(sessionId);
      if (!settled) {
        settled = true;
        reject(new Error(msg));
      }
    };

    const timeoutGuard = setTimeout(() => {
      if (!settled) {
        finishOk();
      }
    }, 8000);

    ws.on("open", () => {
      // Bağlantı açıldı; Hello (op 10) bekleniyor
    });

    ws.on("message", (raw) => {
      let pkt = null;
      try {
        pkt = JSON.parse(String(raw));
      } catch {
        return;
      }

      if (typeof pkt.s === "number") {
        seq = pkt.s;
      }

      if (pkt.op === 10) {
        const interval = Math.max(5000, Number(pkt.d?.heartbeat_interval) || 40000);
        hbTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ op: 1, d: seq }));
          }
        }, interval);
        holder.heartbeat = hbTimer;

        ws.send(JSON.stringify({
          op: 2,
          d: {
            token,
            intents: 128, // GUILD_VOICE_STATES
            properties: {
              os: "linux",
              browser: "guney-tool",
              device: "guney-tool"
            }
          }
        }));
      } else if (pkt.t === "READY") {
        ws.send(JSON.stringify({
          op: 4,
          d: {
            guild_id: String(guildId),
            channel_id: String(channelId),
            self_mute: false,
            self_deaf: false
          }
        }));
        clearTimeout(timeoutGuard);
        finishOk();
      } else if (pkt.op === 9) {
        clearTimeout(timeoutGuard);
        finishErr("Discord Gateway oturumu reddedildi (Invalid Session).");
      }
    });

    ws.on("error", (err) => {
      clearTimeout(timeoutGuard);
      if (!holder.closedByUser) {
        finishErr(err?.message || "Discord ses bağlantısı hatası.");
      }
    });

    ws.on("close", (code) => {
      clearTimeout(timeoutGuard);
      if (hbTimer) {
        clearInterval(hbTimer);
        hbTimer = null;
      }
      if (!holder.closedByUser) {
        discordVoiceHolders.delete(sessionId);
        if (!settled) {
          finishErr(`Discord ses bağlantısı kapandı (${code}).`);
        }
      }
    });
  });
}

// ---------------- WHATSAPP SOCKET & GROUPS ----------------
const waSockets = new Map();
const waConnectedSet = new Set();

function getWaAuthDir(digits) {
  return path.join(WA_AUTH_ROOT, `phone_${digits}`);
}

async function fetchWhatsAppGroupsForDigits(digits) {
  const sock = waSockets.get(digits);
  if (!sock) {
    throw new Error("Önce WhatsApp numarası ile eşleşme kodu alın veya oturumu bağlayın.");
  }
  const allGroups = await sock.groupFetchAllParticipating();
  const list = Object.values(allGroups || {}).map(g => ({
    id: String(g.id),
    subject: String(g.subject || g.id),
    participantsCount: Array.isArray(g.participants) ? g.participants.length : 0
  }));

  const acc = store.accounts.whatsapp.find(a => normalizePhone(a.phone || a.name) === digits);
  if (acc) {
    acc.groups = list;
    acc.connected = true;
    acc.info = `Bağlı (+${digits}) · ${list.length} grup`;
    saveStore();
  }
  return list;
}

function resetWaSessionDir(digits) {
  const authDir = getWaAuthDir(digits);
  try {
    if (fs.existsSync(authDir)) {
      fs.rmSync(authDir, { recursive: true, force: true });
    }
  } catch {}
}

async function waitForSocketOpenOrQr(sock, timeoutMs = 6000) {
  if (sock?.ws?.readyState === 1) return;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        try { sock.ev.off("connection.update", onUpdate); } catch {}
        resolve();
      }
    };
    const onUpdate = (upd) => {
      if (upd?.qr || upd?.connection === "open" || sock?.ws?.readyState === 1) {
        finish();
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    try { sock.ev.on("connection.update", onUpdate); } catch { finish(); }
  });
}

async function startRealWhatsAppPairing(digits, freshSession = false) {
  const authDir = getWaAuthDir(digits);

  const oldSock = waSockets.get(digits);
  if (oldSock) {
    try {
      oldSock.ev.removeAllListeners();
      oldSock.ws?.close();
      oldSock.end(undefined);
    } catch {}
    waSockets.delete(digits);
  }

  if (freshSession) {
    resetWaSessionDir(digits);
  }

  if (!fs.existsSync(authDir)) {
    fs.mkdirSync(authDir, { recursive: true });
  }

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  let version;
  try {
    const latest = await fetchLatestBaileysVersion();
    version = latest?.version;
  } catch {
    version = [2, 3000, 1015901307];
  }

  const sock = makeWASocket({
    version,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    auth: state,
    browser: Browsers.macOS("Desktop"),
    connectTimeoutMs: 25000,
    defaultQueryTimeoutMs: 25000,
    keepAliveIntervalMs: 15000
  });

  waSockets.set(digits, sock);
  sock.ev.on("creds.update", saveCreds);

  let pairingCode = "";
  let pairingError = "";

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === "open") {
      waConnectedSet.add(digits);
      const acc = store.accounts.whatsapp.find(a => normalizePhone(a.phone || a.name) === digits);
      if (acc) {
        acc.connected = true;
        acc.info = `Kalıcı WhatsApp Bağlı (+${digits})`;
      }
      try {
        const groupsObj = await sock.groupFetchAllParticipating();
        const groups = Object.values(groupsObj || {}).map(g => ({
          id: String(g.id),
          subject: String(g.subject || g.id),
          participantsCount: Array.isArray(g.participants) ? g.participants.length : 0
        }));
        if (acc) {
          acc.groups = groups;
          acc.info = `Kalıcı WhatsApp Bağlı (+${digits}) · ${groups.length} grup`;
        }
      } catch {}
      saveStore();
    } else if (connection === "close") {
      waConnectedSet.delete(digits);
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      if (statusCode === DisconnectReason.loggedOut) {
        resetWaSessionDir(digits);
      } else {
        setTimeout(() => {
          startRealWhatsAppPairing(digits, false).catch(() => {});
        }, 3000);
      }
    }
  });

  if (!sock.authState.creds.registered) {
    await waitForSocketOpenOrQr(sock, 5000);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const code = await sock.requestPairingCode(digits);
        pairingCode = String(code || "").trim().toUpperCase();
        pairingError = "";
        break;
      } catch (err) {
        pairingError = err?.message || "WhatsApp eşleşme kodu alınamadı.";
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
      }
    }
  } else {
    waConnectedSet.add(digits);
  }

  return {
    code: pairingCode,
    formatted: formatCodeDash(pairingCode),
    phone: `+${digits}`,
    statusText: sock.authState.creds.registered ? "Kalıcı Oturum Kayıtlı" : (pairingError ? "Kod Hatası" : "WhatsApp'ta Kod Bekleniyor"),
    error: pairingError
  };
}

for (const acc of store.accounts.whatsapp) {
  const digits = normalizePhone(acc.phone || acc.name);
  if (digits && fs.existsSync(getWaAuthDir(digits))) {
    startRealWhatsAppPairing(digits).catch(() => {});
  }
}

// ---------------- TASK LOOPS ----------------
const activeLoops = new Map();

function stopTaskLoop(taskId) {
  const key = String(taskId);
  const entry = activeLoops.get(key);
  if (entry) {
    entry.active = false;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    activeLoops.delete(key);
  }
}

function isTaskRunning(taskId) {
  const key = String(taskId);
  const entry = activeLoops.get(key);
  const task = store.tasks.find(t => String(t.id) === key);
  return Boolean(entry && entry.active && task && task.status === "active");
}

async function sendTaskMessage(task, account, text) {
  const { platform, target } = task;

  if (platform === "telegram") {
    const token = String(account?.secret || "").trim();
    if (token) {
      await safeFetchJson(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: String(target).trim(),
          text: String(text),
          disable_web_page_preview: true
        })
      });
    }
    return;
  }

  if (platform === "discord") {
    const token = cleanDiscordToken(account?.secret);
    const channelId = String(target).trim().replace(/[^\d]/g, "");
    if (token && /^\d+$/.test(channelId)) {
      await safeFetchJson(`https://discord.com/api/v10/channels/${encodeURIComponent(channelId)}/messages`, {
        method: "POST",
        headers: {
          Authorization: `Bot ${token}`,
          "Content-Type": "application/json",
          "User-Agent": "GuneyTool (https://railway.app, 3.2.0)"
        },
        body: JSON.stringify({ content: String(text).slice(0, 2000) })
      });
    }
    return;
  }

  if (platform === "whatsapp") {
    const digits = normalizePhone(account?.phone || account?.name);
    const sock = waSockets.get(digits);
    const rawTarget = String(target || "").trim();
    if (sock && rawTarget) {
      const jid = rawTarget.includes("@")
        ? rawTarget
        : `${normalizePhone(rawTarget)}@s.whatsapp.net`;
      await sock.sendMessage(jid, { text: String(text) });
    }
  }
}

async function runSingleStep(taskId) {
  const key = String(taskId);
  const task = store.tasks.find(t => String(t.id) === key);
  if (!task) {
    stopTaskLoop(key);
    return;
  }

  const accList = store.accounts[task.platform] || [];
  const account = accList.find(a => String(a.id) === String(task.accountId)) || accList[0] || {
    name: "Kalıcı Oturum",
    secret: ""
  };

  const lines = Array.isArray(task.messages) && task.messages.length
    ? task.messages
    : ["GÜNEY TOOL"];

  const idx = Number.isInteger(task.cursor) ? task.cursor : 0;
  const msg = lines[idx % lines.length];
  task.cursor = (idx + 1) % lines.length;
  if (task.cursor === 0) {
    task.loopCount = (task.loopCount || 0) + 1;
  }
  task.sentCount = (task.sentCount || 0) + 1;
  task.lastRun = new Date().toLocaleString("tr-TR");

  try {
    await sendTaskMessage(task, account, msg);
  } catch (_err) {}
  saveStore();
}

function startTaskLoop(task) {
  const key = String(task.id);
  stopTaskLoop(key);

  const latest = store.tasks.find(t => String(t.id) === key);
  if (!latest || latest.status !== "active") {
    return;
  }

  const runner = { active: true, timer: null };
  activeLoops.set(key, runner);

  const tick = async () => {
    if (!isTaskRunning(key)) {
      stopTaskLoop(key);
      return;
    }
    await runSingleStep(key);
    if (!isTaskRunning(key)) {
      stopTaskLoop(key);
      return;
    }
    const current = store.tasks.find(t => String(t.id) === key);
    if (!current || current.status !== "active") {
      stopTaskLoop(key);
      return;
    }
    const ms = Math.max(2, Number(current.delay) || 10) * 1000;
    runner.timer = setTimeout(tick, ms);
  };

  tick();
}

for (const t of store.tasks) {
  if (t.status === "active") {
    startTaskLoop(t);
  } else {
    t.status = "paused";
    stopTaskLoop(t.id);
  }
}
saveStore();

// ---------------- ROUTES ----------------
app.get("/health", (_req, res) => {
  res.json({ status: "ok", uptime: Math.floor(process.uptime()) });
});

app.get("/api/state", (_req, res) => {
  for (const acc of store.accounts.whatsapp) {
    const digits = normalizePhone(acc.phone || acc.name);
    if (digits && waConnectedSet.has(digits)) {
      acc.connected = true;
    }
  }
  res.json({
    accounts: store.accounts,
    tasks: store.tasks,
    voiceSessions: getVoiceSessionsPublic()
  });
});

app.post("/api/discord/sync", async (req, res) => {
  try {
    const { accountId, token, name } = req.body || {};
    let acc = store.accounts.discord.find(a => String(a.id) === String(accountId));
    const secretToUse = cleanDiscordToken(token || acc?.secret || "");
    const synced = await fetchDiscordGuildsAndChannels(secretToUse);

    const displayName = String(name || "").trim() || synced.botUser?.username || acc?.name || "Discord Bot";
    if (acc) {
      acc.name = displayName;
      acc.secret = secretToUse;
      acc.connected = true;
      acc.guilds = synced.guilds;
      acc.channels = synced.channels;
      acc.info = `Bağlı (${displayName}) · ${synced.guilds.length} sunucu, ${synced.channels.length} kanal`;
    } else {
      acc = {
        id: Date.now(),
        platform: "discord",
        name: displayName,
        phone: "",
        secret: secretToUse,
        connected: true,
        guilds: synced.guilds,
        channels: synced.channels,
        info: `Bağlı (${displayName}) · ${synced.guilds.length} sunucu, ${synced.channels.length} kanal`
      };
      store.accounts.discord.unshift(acc);
    }
    saveStore();

    return res.json({
      account: acc,
      guilds: synced.guilds,
      channels: synced.channels,
      accounts: store.accounts
    });
  } catch (err) {
    return res.status(400).json({
      error: err?.message || "Discord sunucu ve kanalları çekilemedi.",
      accounts: store.accounts
    });
  }
});

app.post("/api/discord/voice/join", async (req, res) => {
  try {
    const { accountId, guildId, channelId } = req.body || {};
    const acc = store.accounts.discord.find(a => String(a.id) === String(accountId)) || store.accounts.discord[0];
    if (!acc) {
      return res.status(400).json({ error: "Önce Discord bot girişi yapın." });
    }
    const guildObj = (acc.guilds || []).find(g => String(g.id) === String(guildId));
    const voiceObj = (guildObj?.voiceChannels || []).find(c => String(c.id) === String(channelId));

    const meta = await joinDiscordVoiceAndHold({
      account: acc,
      guildId,
      channelId,
      guildName: guildObj?.name || guildId,
      channelName: voiceObj?.name || channelId
    });

    return res.json({
      session: meta,
      voiceSessions: getVoiceSessionsPublic()
    });
  } catch (err) {
    return res.status(400).json({
      error: err?.message || "Discord ses kanalına bağlanılamadı.",
      voiceSessions: getVoiceSessionsPublic()
    });
  }
});

app.post("/api/discord/voice/:sessionId/leave", (req, res) => {
  stopDiscordVoiceSession(req.params.sessionId);
  return res.json({
    voiceSessions: getVoiceSessionsPublic()
  });
});

app.post("/api/whatsapp/pairing-code", async (req, res) => {
  try {
    const { phone, label } = req.body || {};
    const digits = normalizePhone(phone);
    if (!digits || digits.length < 8) {
      return res.status(400).json({
        pairing: {
          code: "",
          formatted: "",
          phone: phone || "",
          statusText: "Numara Gerekli",
          error: "Ülke kodu ile geçerli bir telefon numarası girin (örn. 905xxxxxxxxx)."
        },
        accounts: store.accounts
      });
    }

    const pairing = await startRealWhatsAppPairing(digits, Boolean(req.body?.fresh));
    const cleanName = String(label || "").trim() || `+${digits}`;

    let acc = store.accounts.whatsapp.find(a => normalizePhone(a.phone || a.name) === digits);
    if (acc) {
      acc.name = cleanName;
      acc.phone = `+${digits}`;
      acc.pairingCode = pairing.code;
      acc.pairingCodeFormatted = pairing.formatted;
      acc.connected = waConnectedSet.has(digits);
      acc.groups = Array.isArray(acc.groups) ? acc.groups : [];
      acc.info = pairing.code
        ? `Kod: ${pairing.formatted} (${pairing.statusText})`
        : (pairing.error || pairing.statusText);
    } else {
      acc = {
        id: Date.now(),
        platform: "whatsapp",
        name: cleanName,
        phone: `+${digits}`,
        secret: "",
        pairingCode: pairing.code,
        pairingCodeFormatted: pairing.formatted,
        connected: waConnectedSet.has(digits),
        groups: [],
        info: pairing.code
          ? `Kod: ${pairing.formatted} (${pairing.statusText})`
          : (pairing.error || pairing.statusText)
      };
      store.accounts.whatsapp.unshift(acc);
    }
    saveStore();

    return res.json({
      pairing,
      account: acc,
      accounts: store.accounts
    });
  } catch (err) {
    return res.status(500).json({
      pairing: {
        code: "",
        formatted: "",
        phone: req.body?.phone || "",
        statusText: "Hata",
        error: err?.message || "Kod alınamadı."
      },
      accounts: store.accounts
    });
  }
});

app.post("/api/whatsapp/groups", async (req, res) => {
  try {
    const { phone, accountId } = req.body || {};
    const acc = store.accounts.whatsapp.find(a => String(a.id) === String(accountId)) || store.accounts.whatsapp[0];
    const digits = normalizePhone(phone || acc?.phone || acc?.name);
    if (!digits) {
      return res.status(400).json({ error: "WhatsApp telefon numarası bulunamadı.", accounts: store.accounts });
    }
    const groups = await fetchWhatsAppGroupsForDigits(digits);
    return res.json({ groups, accounts: store.accounts });
  } catch (err) {
    return res.status(400).json({
      error: err?.message || "WhatsApp grupları çekilemedi.",
      accounts: store.accounts
    });
  }
});

app.post("/api/accounts", async (req, res) => {
  try {
    const { platform, name, secret, phone } = req.body || {};
    if (!["discord", "whatsapp", "telegram"].includes(platform)) {
      return res.status(400).json({ error: "Geçersiz platform" });
    }

    if (platform === "discord") {
      const token = cleanDiscordToken(secret);
      const synced = await fetchDiscordGuildsAndChannels(token);
      const cleanName = String(name || "").trim() || synced.botUser?.username || "Discord Bot";
      const acc = {
        id: Date.now(),
        platform: "discord",
        name: cleanName,
        phone: "",
        secret: token,
        connected: true,
        guilds: synced.guilds,
        channels: synced.channels,
        info: `Bağlı (${cleanName}) · ${synced.guilds.length} sunucu, ${synced.channels.length} kanal`
      };
      store.accounts.discord.unshift(acc);
      saveStore();
      return res.json({
        account: acc,
        accounts: store.accounts,
        message: `Discord girişi başarılı: ${synced.guilds.length} sunucu ve ${synced.channels.length} kanal getirildi.`
      });
    }

    const digits = normalizePhone(phone || name);
    const cleanName = String(name || "").trim() || (digits ? `+${digits}` : `${platform.toUpperCase()} Hesabı`);
    const cleanSecret = String(secret || "").trim();

    if (platform === "whatsapp" && digits) {
      await startRealWhatsAppPairing(digits).catch(() => {});
    }

    let groups = [];
    if (platform === "whatsapp" && digits && waSockets.get(digits)) {
      try {
        groups = await fetchWhatsAppGroupsForDigits(digits);
      } catch {}
    }

    const acc = {
      id: Date.now(),
      platform,
      name: cleanName,
      phone: digits ? `+${digits}` : "",
      secret: cleanSecret,
      pairingCode: "",
      pairingCodeFormatted: "",
      connected: platform === "whatsapp" ? waConnectedSet.has(digits) : true,
      groups,
      info: platform === "whatsapp"
        ? (waConnectedSet.has(digits) ? `Kalıcı WhatsApp Bağlı (+${digits}) · ${groups.length} grup` : "Kalıcı Oturum Hazır")
        : "Kalıcı Oturum Aktif"
    };

    store.accounts[platform].unshift(acc);
    saveStore();
    return res.json({ account: acc, accounts: store.accounts });
  } catch (err) {
    return res.status(400).json({ error: err.message || "Kayıt başarısız" });
  }
});

app.delete("/api/accounts/:platform/:id", (req, res) => {
  const { platform, id } = req.params;
  if (!store.accounts[platform]) {
    return res.status(400).json({ error: "Geçersiz platform" });
  }
  store.accounts[platform] = store.accounts[platform].filter(a => String(a.id) !== String(id));
  saveStore();
  return res.json({ accounts: store.accounts });
});

app.post("/api/tasks", (req, res) => {
  try {
    const { platform, accountId, target, delay, messages, autoStart } = req.body || {};
    if (!["discord", "whatsapp", "telegram"].includes(platform)) {
      return res.status(400).json({ error: "Geçersiz platform" });
    }

    const accList = store.accounts[platform] || [];
    let account = accList.find(a => String(a.id) === String(accountId)) || accList[0];
    if (!account) {
      account = {
        id: Date.now(),
        platform,
        name: `${platform.toUpperCase()} Oturum`,
        phone: "",
        secret: "",
        connected: true,
        info: "Kalıcı Oturum Aktif"
      };
      store.accounts[platform].unshift(account);
    }

    const lines = String(messages || "")
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(Boolean);

    const task = {
      id: Date.now(),
      platform,
      accountId: account.id,
      account: account.name,
      target: String(target || "").trim() || "hedef",
      delay: Math.max(2, Number(delay) || 10),
      messages: lines.length ? lines : ["GÜNEY TOOL"],
      loopCount: 0,
      cursor: 0,
      sentCount: 0,
      status: autoStart !== false ? "active" : "paused",
      lastRun: "-",
      created: new Date().toLocaleString("tr-TR")
    };

    store.tasks.unshift(task);
    saveStore();

    if (task.status === "active") {
      startTaskLoop(task);
    } else {
      stopTaskLoop(task.id);
    }

    return res.json({ task, accounts: store.accounts, tasks: store.tasks });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Görev oluşturulamadı" });
  }
});

app.post("/api/tasks/:id/toggle", (req, res) => {
  const key = String(req.params.id);
  const task = store.tasks.find(t => String(t.id) === key);
  if (!task) {
    return res.status(404).json({ error: "Görev bulunamadı" });
  }

  if (task.status === "active") {
    task.status = "paused";
    stopTaskLoop(key);
    saveStore();
    stopTaskLoop(key);
  } else {
    task.status = "active";
    saveStore();
    startTaskLoop(task);
  }

  return res.json({ task, tasks: store.tasks });
});

app.post("/api/tasks/:id/send-now", async (req, res) => {
  const key = String(req.params.id);
  const task = store.tasks.find(t => String(t.id) === key);
  if (!task) {
    return res.status(404).json({ error: "Görev bulunamadı" });
  }
  await runSingleStep(key);
  return res.json({ tasks: store.tasks });
});

app.delete("/api/tasks/:id", (req, res) => {
  const key = String(req.params.id);
  stopTaskLoop(key);
  store.tasks = store.tasks.filter(t => String(t.id) !== key);
  saveStore();
  return res.json({ tasks: store.tasks });
});

const HTML_PAGE = "<!doctype html>\n<html lang=\"tr\">\n<head>\n<meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<meta name=\"theme-color\" content=\"#080808\"><title>GÜNEY TOOL</title>\n<style>\n:root{color-scheme:dark;--bg:#080808;--panel:#111;--line:#292929;--muted:#929292;--white:#f1f1f1}\n*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 50% 5%,#202020 0,#0b0b0b 38%,#070707 75%);color:var(--white);font:14px/1.45 Inter,ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif;min-height:100vh}\nbutton,input,textarea,select{font:inherit}button{cursor:pointer}.topbar{height:64px;display:flex;align-items:center;justify-content:space-between;padding:0 18px;border-bottom:1px solid #202020;background:#080808e6;position:sticky;top:0;z-index:5;backdrop-filter:blur(14px)}\n.iconbtn{width:38px;height:38px;border:1px solid var(--line);border-radius:11px;background:#121212;color:#ddd;font-size:19px}.brand{letter-spacing:.2em;font-size:12px;color:#bbb;font-weight:700}.status{font-size:10px;color:#aaa;border:1px solid #303030;border-radius:30px;padding:5px 9px}\nmain{max-width:1080px;margin:auto;padding:20px 16px 70px}.home{min-height:calc(100vh - 130px);display:grid;place-items:center;text-align:center}.hero{max-width:620px}.mark{width:min(76vw,360px);margin:0 auto 18px;filter:drop-shadow(0 15px 28px #000)}.hero h1{font-family:Georgia,serif;letter-spacing:.24em;font-size:clamp(24px,5vw,38px);margin:0;color:#d8d8d8;text-shadow:0 2px 0 #555,0 8px 20px #000}.hero p{color:#777;letter-spacing:.28em;font-size:10px;margin-top:11px}\n.drawerShade{position:fixed;inset:0;background:#0009;z-index:8;opacity:0;pointer-events:none;transition:.22s}.drawer{position:fixed;z-index:9;left:0;top:0;bottom:0;width:min(300px,82vw);padding:22px 16px;background:#0e0e0e;border-right:1px solid #333;transform:translateX(-105%);transition:.25s}.drawer.open{transform:translateX(0)}.drawerShade.open{opacity:1;pointer-events:auto}.drawerhead{display:flex;justify-content:space-between;align-items:center;margin-bottom:24px}.drawer h2{font:700 13px system-ui;letter-spacing:.2em;margin:0}.navbtn{display:flex;align-items:center;gap:11px;width:100%;text-align:left;padding:12px 13px;border:1px solid transparent;border-radius:11px;background:transparent;color:#bbb;margin:4px 0}.navbtn:hover,.navbtn.active{background:#191919;border-color:#333;color:#fff}.navico{width:24px;text-align:center;color:#ddd}\n.pagehead{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:8px 0 18px;flex-wrap:wrap}.eyebrow{color:#888;letter-spacing:.18em;font-size:10px;text-transform:uppercase}.pagehead h1{margin:3px 0 0;font-size:clamp(22px,4vw,30px);letter-spacing:-.03em}.layout{display:grid;grid-template-columns:1fr 1fr;gap:14px}.card{background:linear-gradient(145deg,#151515,#0e0e0e);border:1px solid #292929;border-radius:15px;padding:16px;box-shadow:0 12px 28px #0003}.card.full{grid-column:1/-1}.card h3{font-size:14px;margin:0 0 4px}.sub{font-size:12px;color:#858585;margin:0 0 12px}.field{display:flex;flex-direction:column;gap:6px;margin:10px 0}.field label{font-size:12px;color:#aaa}.field input,.field textarea,.field select{width:100%;border:1px solid #303030;border-radius:10px;background:#090909;color:#eee;padding:10px 12px;outline:none}.field input:focus,.field textarea:focus,.field select:focus{border-color:#777}.field textarea{min-height:92px;resize:vertical}\n.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.row>*{flex:1 1 130px}.btn{border:1px solid #444;background:linear-gradient(#dedede,#999);color:#090909;font-weight:700;padding:9px 13px;border-radius:10px;font-size:13px;white-space:nowrap}.btn.secondary{background:#171717;color:#ddd;border-color:#343434}.btn.small{padding:7px 10px;font-size:12px}.btn:disabled{opacity:.45;cursor:not-allowed}\n.list{display:grid;gap:8px;margin-top:10px}.item{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border:1px solid #292929;background:#0b0b0b;border-radius:11px}.item strong{font-size:13px;display:block}.item small{display:block;color:#888;font-size:11px;margin-top:2px}.empty{border:1px dashed #343434;border-radius:11px;padding:14px;color:#777;text-align:center;font-size:12px}.notice{padding:10px 12px;border:1px solid #343434;border-radius:10px;color:#9c9c9c;background:#101010;font-size:12px}.tag{font-size:10px;color:#bbb;border:1px solid #333;border-radius:20px;padding:4px 9px}\n.botcard{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:12px;border:1px solid #303030;background:#101010;border-radius:12px;flex-wrap:wrap}.botcard .meta{min-width:0;flex:1 1 220px}.botcard strong{font-size:13px;display:block;word-break:break-word}.botcard p{margin:3px 0 0;color:#888;font-size:11px;word-break:break-word}.botactions{display:flex;gap:7px;flex-wrap:wrap}\n.dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:#777;margin-right:6px}.dot.on{background:#b9d4bd;box-shadow:0 0 9px #7b9f80}\n.pairBox{margin-top:10px;padding:12px;border:1px solid #3a3a3a;background:#0c0c0c;border-radius:12px}.pairCode{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:22px;letter-spacing:.2em;color:#f1f1f1;font-weight:800;margin:6px 0}.hidden{display:none!important}.foot{color:#555;text-align:center;font-size:11px;margin-top:28px}\n.alertBox{padding:10px 12px;border:1px solid #553333;background:#1a0d0d;color:#f0b0b0;border-radius:10px;font-size:12px;margin-top:8px}\n.okBox{padding:10px 12px;border:1px solid #345238;background:#0d180f;color:#bde3c2;border-radius:10px;font-size:12px;margin-top:8px}\n@media(max-width:720px){.layout{grid-template-columns:1fr}.card.full{grid-column:auto}.topbar{padding:0 14px}main{padding:16px 12px 60px}.card{padding:14px}}\n</style></head>\n<body>\n<header class=\"topbar\"><button class=\"iconbtn\" id=\"menuBtn\" aria-label=\"Dashboard menüsünü aç\">☰</button><div class=\"brand\">GÜNEY TOOL</div><div class=\"status\" id=\"liveBadge\">KALICI OTURUM · AKTİF</div></header>\n<div class=\"drawerShade\" id=\"shade\"></div><aside class=\"drawer\" id=\"drawer\"><div class=\"drawerhead\"><h2>DASHBOARD</h2><button class=\"iconbtn\" id=\"closeBtn\" aria-label=\"Menüyü kapat\">×</button></div>\n<button class=\"navbtn\" data-page=\"discord\"><span class=\"navico\">◈</span> Discord Tool</button>\n<button class=\"navbtn\" data-page=\"whatsapp\"><span class=\"navico\">◉</span> WhatsApp Tool</button>\n<button class=\"navbtn\" data-page=\"telegram\"><span class=\"navico\">➤</span> Telegram Tool</button>\n</aside>\n<main>\n<section class=\"home\" id=\"home\"><div class=\"hero\">\n<svg class=\"mark\" viewBox=\"0 0 420 300\" role=\"img\" aria-label=\"GT metal amblemi\">\n<defs><linearGradient id=\"metal\" x1=\"0\" y1=\"0\" x2=\"1\" y2=\"1\"><stop stop-color=\"#555\"/><stop offset=\".22\" stop-color=\"#f5f5f5\"/><stop offset=\".48\" stop-color=\"#777\"/><stop offset=\".7\" stop-color=\"#eee\"/><stop offset=\"1\" stop-color=\"#444\"/></linearGradient></defs>\n<ellipse cx=\"210\" cy=\"164\" rx=\"150\" ry=\"112\" fill=\"none\" stroke=\"#777\" stroke-width=\"3\" opacity=\".6\"/><ellipse cx=\"210\" cy=\"164\" rx=\"139\" ry=\"102\" fill=\"none\" stroke=\"url(#metal)\" stroke-width=\"2\"/>\n<path d=\"M145 75 L158 28 L185 62 L210 12 L235 62 L262 28 L275 75 L252 67 L235 88 L210 72 L185 88 L168 67Z\" fill=\"url(#metal)\" stroke=\"#eee\" stroke-width=\"2\"/>\n<path d=\"M92 222 L328 222 L305 244 L115 244Z\" fill=\"url(#metal)\" opacity=\".9\"/>\n<text x=\"210\" y=\"190\" text-anchor=\"middle\" font-family=\"Georgia,serif\" font-size=\"126\" font-weight=\"bold\" letter-spacing=\"-13\" fill=\"url(#metal)\" stroke=\"#f4f4f4\" stroke-width=\"1.2\">GT</text>\n<path d=\"M68 263 H352 M90 270 H330\" stroke=\"url(#metal)\" stroke-width=\"2\"/><path d=\"M210 254 l10 10 -10 10 -10-10Z\" fill=\"url(#metal)\"/>\n</svg>\n<h1>GÜNEY TOOL</h1><p>PRECISION • CONTROL • MANAGEMENT</p></div></section>\n<section id=\"workspace\" class=\"hidden\"><div class=\"pagehead\"><div><div class=\"eyebrow\" id=\"eyebrow\">PLATFORM CONTROL</div><h1 id=\"pageTitle\">Discord Tool</h1></div><span class=\"tag\">KALICI OTURUM · SONSUZ DÖNGÜ</span></div>\n<div class=\"layout\">\n<div class=\"card\"><h3 id=\"accountTitle\">Hesap girişi</h3><p class=\"sub\" id=\"accountDesc\">Kalıcı oturum ile doğrudan giriş yapın.</p>\n<div id=\"accountFields\"></div><div id=\"feedbackBox\"></div><div class=\"list\" id=\"accounts\"><div class=\"empty\">Henüz hesap girişi yapılmadı.</div></div>\n</div>\n<div class=\"card\"><h3>Görev başlatma</h3><p class=\"sub\">Seçili hesap, sunucu/grup ve kanal/hedef ile döngü başlatın.</p>\n<div class=\"field\"><label>Kullanılacak hesap</label><select id=\"accountSelect\"></select></div>\n<div id=\"platformExtraTaskFields\"></div>\n<div class=\"field\"><label>Mesaj aralığı (saniye)</label><input id=\"delay\" type=\"number\" min=\"2\" value=\"10\"></div>\n<div class=\"field\"><label>Mesajlar (her satır ayrı mesaj)</label><textarea id=\"messages\" placeholder=\"1. mesaj satırı&#10;2. mesaj satırı\"></textarea></div>\n<div class=\"field\"><label>Hedef / grup / kanal / numara</label><input id=\"target\" placeholder=\"Otomatik seçilir veya manuel girin\"></div>\n<div class=\"row\" style=\"margin-top:12px\"><button class=\"btn secondary\" id=\"createPausedTask\">Beklemede</button><button class=\"btn\" id=\"createTask\">Başlat</button></div>\n<div class=\"notice\" style=\"margin-top:10px\">Oturumlar ve görevler kalıcı olarak saklanır. Durdur dediğinizde döngü ve ses kanalı bağlantısı anında kesin durur.</div>\n</div>\n<div class=\"card full\"><h3>Yayın ve ses görevleri</h3><p class=\"sub\">Aktif ve bekleyen mesaj/ses görevlerini yönetin.</p><div class=\"list\" id=\"tasks\"><div class=\"empty\">Henüz görev oluşturulmadı.</div></div></div>\n</div></section>\n<div class=\"foot\">GÜNEY TOOL · CONTROL CENTER</div>\n</main>\n<script>\nconst $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)];\nconst state={page:null,accounts:{discord:[],whatsapp:[],telegram:[]},tasks:[],voiceSessions:[],lastPairing:null,busy:false,selectedGuildId:\"\",selectedChannelId:\"\",selectedWaGroupId:\"\"};\nconst labels={discord:\"Discord Tool\",whatsapp:\"WhatsApp Tool\",telegram:\"Telegram Tool\"};\n\nfunction showFeedback(msg,isError=false){\n  const el=$(\"#feedbackBox\");\n  if(!el)return;\n  if(!msg){el.innerHTML=\"\";return;}\n  el.innerHTML=`<div class=\"${isError?\"alertBox\":\"okBox\"}\">${msg}</div>`;\n}\n\nfunction fmtAccountLabel(a){\n  const codeTag=a.pairingCodeFormatted?` · Kod: ${a.pairingCodeFormatted}`:\"\";\n  const phoneTag=a.phone&&a.phone!==a.name?` (${a.phone})`:\"\";\n  const gCount=Array.isArray(a.guilds)?a.guilds.length:(Array.isArray(a.groups)?a.groups.length:0);\n  const extra=gCount?` [${gCount} kayıt]`:\"\";\n  return `${a.name}${phoneTag}${codeTag}${extra} · ${a.connected?\"Bağlı\":\"Hazır\"}`;\n}\n\nasync function syncState(){\n  if(state.busy)return;\n  try{\n    const r=await fetch(\"/api/state\");\n    if(!r.ok)return;\n    const d=await r.json();\n    state.accounts=d.accounts||state.accounts;\n    state.tasks=d.tasks||[];\n    state.voiceSessions=d.voiceSessions||[];\n    if(state.page){renderAccounts();renderAccountSelect();renderPlatformTaskFields();renderTasks()}\n  }catch(_e){}\n}\n\nfunction openDrawer(v){$(\"#drawer\").classList.toggle(\"open\",v);$(\"#shade\").classList.toggle(\"open\",v)}\n$(\"#menuBtn\").onclick=()=>openDrawer(true);$(\"#closeBtn\").onclick=()=>openDrawer(false);$(\"#shade\").onclick=()=>openDrawer(false);\n\nfunction showPage(page){\n  state.page=page;\n  showFeedback(\"\");\n  $(\"#home\").classList.add(\"hidden\");\n  $(\"#workspace\").classList.remove(\"hidden\");\n  $(\"#pageTitle\").textContent=labels[page];\n  $(\"#eyebrow\").textContent=\"PLATFORM CONTROL\";\n  $$(\".navbtn\").forEach(b=>b.classList.toggle(\"active\",b.dataset.page===page));\n  openDrawer(false);\n  renderFields();renderAccounts();renderAccountSelect();renderPlatformTaskFields();renderTasks();\n}\n$$(\".navbtn\").forEach(b=>b.onclick=()=>showPage(b.dataset.page));\n\nfunction getCurrentAccount(){\n  const arr=state.accounts[state.page]||[];\n  const selId=$(\"#accountSelect\")?.value;\n  return arr.find(a=>String(a.id)===String(selId))||arr[0]||null;\n}\n\nfunction renderPairingPanel(){\n  const box=$(\"#pairingBox\");\n  if(!box)return;\n  if(!state.lastPairing){\n    box.innerHTML='<div class=\"empty\">Telefon numarası girip \"Gerçek Kod Al\" butonuna basın.</div>';\n    return;\n  }\n  const p=state.lastPairing;\n  const errNote=p.error?`<small style=\"color:#d88;display:block;margin-top:4px\">${p.error}</small>`:\"\";\n  const codeDisplay=p.formatted||p.code||\"BEKLENİYOR\";\n  box.innerHTML=`<div class=\"pairBox\"><div class=\"eyebrow\">WHATSAPP EŞLEŞME KODU · ${p.phone||\"\"}</div><div class=\"pairCode\" id=\"pairCodeValue\">${codeDisplay}</div><small style=\"color:#888;display:block\">Durum: ${p.statusText||\"Üretildi\"} · Ham Kod: <b>${p.code||\"-\"}</b></small>${errNote}<div class=\"row\" style=\"margin-top:10px\"><button class=\"btn secondary small\" id=\"copyPairCode\">Kodu Kopyala</button><button class=\"btn secondary small\" id=\"refreshPairCode\">Yeni Kod Al</button></div></div>`;\n  $(\"#copyPairCode\").onclick=async()=>{\n    const val=p.code||p.formatted||\"\";\n    if(!val)return;\n    try{await navigator.clipboard.writeText(val);showFeedback(\"Kod kopyalandı: \"+val)}catch(_e){showFeedback(\"Kod: \"+val)}\n  };\n  $(\"#refreshPairCode\").onclick=()=>$(\"#getPairingBtn\").click();\n}\n\nfunction renderFields(){\n  const p=state.page, el=$(\"#accountFields\"); el.innerHTML=\"\";\n  if(p===\"discord\"){\n    el.innerHTML=`\n      <div class=\"field\"><label>Hesap adı</label><input id=\"newName\" placeholder=\"Örn. Ana Discord Bot\"></div>\n      <div class=\"field\"><label>Discord Bot Token</label><input id=\"newSecret\" type=\"password\" placeholder=\"Bot token girin\"></div>\n      <div class=\"row\">\n        <button class=\"btn\" id=\"addAccount\">Kesin Giriş Yap</button>\n        <button class=\"btn secondary\" id=\"fetchDiscordBtn\">Sunucu & Kanal Çek</button>\n      </div>\n      <div id=\"discordFetchPreview\" class=\"list\"></div>\n    `;\n    $(\"#fetchDiscordBtn\").onclick=async()=>{\n      const btn=$(\"#fetchDiscordBtn\");\n      const acc=getCurrentAccount();\n      const token=$(\"#newSecret\")?.value.trim()||acc?.secret||\"\";\n      const accountId=acc?.id||\"\";\n      btn.disabled=true;btn.textContent=\"Çekiliyor...\";state.busy=true;showFeedback(\"\");\n      try{\n        const r=await fetch(\"/api/discord/sync\",{\n          method:\"POST\",\n          headers:{\"Content-Type\":\"application/json\"},\n          body:JSON.stringify({accountId,token,name:$(\"#newName\")?.value.trim()||acc?.name||\"\"})\n        });\n        const d=await r.json();\n        if(!r.ok||d.error){showFeedback(d.error||\"Discord verileri çekilemedi.\",true);return;}\n        state.accounts=d.accounts||state.accounts;\n        renderAccounts();renderAccountSelect();renderPlatformTaskFields();\n        const gCount=d.guilds?.length||0;\n        const cCount=d.channels?.length||0;\n        showFeedback(`Discord doğrulandı: ${gCount} sunucu, ${cCount} kanal çekildi.`);\n      }finally{state.busy=false;btn.disabled=false;btn.textContent=\"Sunucu & Kanal Çek\";}\n    };\n  }\n  if(p===\"whatsapp\"){\n    el.innerHTML=`\n      <div class=\"field\"><label>Telefon numarası (ülke kodu ile, örn. 905xxxxxxxxx)</label><input id=\"waPhone\" placeholder=\"905xxxxxxxxx\"></div>\n      <div class=\"field\"><label>Hesap adı (isteğe bağlı)</label><input id=\"newName\" placeholder=\"Örn. WhatsApp Hattı\"></div>\n      <div class=\"row\">\n        <button class=\"btn\" id=\"getPairingBtn\">Gerçek Kod Al</button>\n        <button class=\"btn secondary\" id=\"addAccount\">Kaydet</button>\n        <button class=\"btn secondary\" id=\"fetchWaGroupsBtn\">Grupları Çek</button>\n      </div>\n      <div id=\"pairingBox\"></div>\n    `;\n    renderPairingPanel();\n    $(\"#getPairingBtn\").onclick=async()=>{\n      const btn=$(\"#getPairingBtn\");\n      const phone=$(\"#waPhone\").value.trim();\n      const label=$(\"#newName\").value.trim();\n      btn.disabled=true;btn.textContent=\"Kod alınıyor...\";state.busy=true;showFeedback(\"\");\n      try{\n        const r=await fetch(\"/api/whatsapp/pairing-code\",{\n          method:\"POST\",\n          headers:{\"Content-Type\":\"application/json\"},\n          body:JSON.stringify({phone,label})\n        });\n        const d=await r.json();\n        state.lastPairing=d.pairing||state.lastPairing;\n        state.accounts=d.accounts||state.accounts;\n        renderPairingPanel();renderAccounts();renderAccountSelect();renderPlatformTaskFields();\n        if(d.pairing?.error)showFeedback(d.pairing.error,true);\n      }finally{state.busy=false;btn.disabled=false;btn.textContent=\"Gerçek Kod Al\";}\n    };\n    $(\"#fetchWaGroupsBtn\").onclick=async()=>{\n      const btn=$(\"#fetchWaGroupsBtn\");\n      const acc=getCurrentAccount();\n      const phone=$(\"#waPhone\")?.value.trim()||acc?.phone||acc?.name||\"\";\n      btn.disabled=true;btn.textContent=\"Gruplar çekiliyor...\";state.busy=true;showFeedback(\"\");\n      try{\n        const r=await fetch(\"/api/whatsapp/groups\",{\n          method:\"POST\",\n          headers:{\"Content-Type\":\"application/json\"},\n          body:JSON.stringify({phone,accountId:acc?.id||\"\"})\n        });\n        const d=await r.json();\n        state.accounts=d.accounts||state.accounts;\n        renderAccounts();renderAccountSelect();renderPlatformTaskFields();\n        if(!r.ok||d.error){showFeedback(d.error||\"WhatsApp grupları çekilemedi.\",true);return;}\n        showFeedback(`WhatsApp grupları güncellendi: ${d.groups?.length||0} grup bulundu.`);\n      }finally{state.busy=false;btn.disabled=false;btn.textContent=\"Grupları Çek\";}\n    };\n  }\n  if(p===\"telegram\"){\n    el.innerHTML='<div class=\"field\"><label>Bot / hesap adı</label><input id=\"newName\" placeholder=\"Örn. Duyuru Botu\"></div><div class=\"field\"><label>Telegram Bot Token</label><input id=\"newSecret\" type=\"password\" placeholder=\"123456789:ABC-DEF...\"></div><button class=\"btn\" id=\"addAccount\">Kesin Giriş Yap</button>';\n  }\n\n  if($(\"#addAccount\")){\n    $(\"#addAccount\").onclick=async()=>{\n      const name=$(\"#newName\")?.value.trim()||\"\";\n      const phone=$(\"#waPhone\")?.value.trim()||\"\";\n      const secret=$(\"#newSecret\")?.value.trim()||\"\";\n      state.busy=true;showFeedback(\"\");\n      try{\n        const r=await fetch(\"/api/accounts\",{\n          method:\"POST\",\n          headers:{\"Content-Type\":\"application/json\"},\n          body:JSON.stringify({platform:p,name,phone,secret})\n        });\n        const d=await r.json();\n        if(!r.ok||d.error){showFeedback(d.error||\"Giriş başarısız.\",true);return;}\n        state.accounts=d.accounts||state.accounts;\n        if($(\"#newName\"))$(\"#newName\").value=\"\";\n        if($(\"#newSecret\"))$(\"#newSecret\").value=\"\";\n        renderAccounts();renderAccountSelect();renderPlatformTaskFields();\n        showFeedback(d.message||\"Hesap kaydedildi ve veriler çekildi.\");\n      }finally{state.busy=false;}\n    };\n  }\n}\n\nfunction renderPlatformTaskFields(){\n  const extra=$(\"#platformExtraTaskFields\");\n  if(!extra)return;\n  const p=state.page;\n  const acc=getCurrentAccount();\n\n  if(p===\"discord\"){\n    const guilds=Array.isArray(acc?.guilds)?acc.guilds:[];\n    if(!state.selectedGuildId && guilds.length)state.selectedGuildId=String(guilds[0].id);\n    const activeGuild=guilds.find(g=>String(g.id)===String(state.selectedGuildId))||guilds[0];\n    if(activeGuild)state.selectedGuildId=String(activeGuild.id);\n\n    const textCh=Array.isArray(activeGuild?.textChannels)?activeGuild.textChannels:[];\n    const voiceCh=Array.isArray(activeGuild?.voiceChannels)?activeGuild.voiceChannels:[];\n    if(!state.selectedChannelId && textCh.length)state.selectedChannelId=String(textCh[0].id);\n\n    const guildOpts=guilds.length\n      ? guilds.map(g=>`<option value=\"${g.id}\" ${String(g.id)===String(state.selectedGuildId)?\"selected\":\"\"}>${g.name} (${g.id})</option>`).join(\"\")\n      : `<option value=\"\">Sunucu bulunamadı (önce Sunucu & Kanal Çek yapın)</option>`;\n\n    const textOpts=textCh.length\n      ? textCh.map(c=>`<option value=\"${c.id}\" ${String(c.id)===String(state.selectedChannelId)?\"selected\":\"\"}># ${c.name} (${c.id})</option>`).join(\"\")\n      : `<option value=\"\">Metin kanalı yok</option>`;\n\n    const voiceOpts=voiceCh.length\n      ? voiceCh.map(c=>`<option value=\"${c.id}\">🔊 ${c.name} (${c.id})</option>`).join(\"\")\n      : `<option value=\"\">Ses kanalı yok</option>`;\n\n    const activeVoiceList=state.voiceSessions.filter(v=>!acc||String(v.accountId)===String(acc.id));\n    const voiceStatusHtml=activeVoiceList.length\n      ? activeVoiceList.map(v=>`<div class=\"item\"><div><strong>🔊 Ses Kanalında Bekliyor: ${v.channelName||v.channelId}</strong><small>Sunucu: ${v.guildName||v.guildId} · Başlangıç: ${v.joinedAt}</small></div><button class=\"btn secondary small leaveVoiceBtn\" data-sid=\"${v.id}\">Ses Kanalından Çık</button></div>`).join(\"\")\n      : `<div class=\"empty\">Aktif ses kanalı bağlantısı yok.</div>`;\n\n    extra.innerHTML=`\n      <div class=\"field\"><label>Discord sunucusu</label><select id=\"guildSelect\">${guildOpts}</select></div>\n      <div class=\"field\"><label>Metin kanalı (mesaj hedefi)</label><select id=\"textChannelSelect\">${textOpts}</select></div>\n      <div class=\"field\">\n        <label>Ses kanalı (durdurana kadar bekle)</label>\n        <div class=\"row\">\n          <select id=\"voiceChannelSelect\">${voiceOpts}</select>\n          <button type=\"button\" class=\"btn secondary small\" id=\"joinVoiceBtn\">Sese Gir & Bekle</button>\n        </div>\n      </div>\n      <div class=\"list\" id=\"activeVoiceBox\">${voiceStatusHtml}</div>\n    `;\n\n    $(\"#guildSelect\").onchange=(e)=>{\n      state.selectedGuildId=e.target.value;\n      state.selectedChannelId=\"\";\n      renderPlatformTaskFields();\n    };\n    $(\"#textChannelSelect\").onchange=(e)=>{\n      state.selectedChannelId=e.target.value;\n      if(e.target.value)$(\"#target\").value=e.target.value;\n    };\n    if(state.selectedChannelId && !$(\"#target\").value)$(\"#target\").value=state.selectedChannelId;\n\n    $(\"#joinVoiceBtn\").onclick=async()=>{\n      const voiceChannelId=$(\"#voiceChannelSelect\")?.value;\n      if(!acc?.id||!state.selectedGuildId||!voiceChannelId){\n        showFeedback(\"Önce Discord hesabı, sunucu ve ses kanalı seçin.\",true);\n        return;\n      }\n      state.busy=true;showFeedback(\"\");\n      try{\n        const r=await fetch(\"/api/discord/voice/join\",{\n          method:\"POST\",\n          headers:{\"Content-Type\":\"application/json\"},\n          body:JSON.stringify({\n            accountId:acc.id,\n            guildId:state.selectedGuildId,\n            channelId:voiceChannelId\n          })\n        });\n        const d=await r.json();\n        state.voiceSessions=d.voiceSessions||state.voiceSessions;\n        if(!r.ok||d.error){showFeedback(d.error||\"Ses kanalına girilemedi.\",true);return;}\n        renderPlatformTaskFields();renderTasks();\n        showFeedback(\"Ses kanalına giriş yapıldı; siz durdurana kadar orada beklenecek.\");\n      }finally{state.busy=false;}\n    };\n\n    $$(\".leaveVoiceBtn\").forEach(btn=>{\n      btn.onclick=async()=>{\n        state.busy=true;\n        try{\n          const r=await fetch(`/api/discord/voice/${btn.dataset.sid}/leave`,{method:\"POST\"});\n          const d=await r.json();\n          state.voiceSessions=d.voiceSessions||state.voiceSessions;\n          renderPlatformTaskFields();renderTasks();\n        }finally{state.busy=false;}\n      };\n    });\n    return;\n  }\n\n  if(p===\"whatsapp\"){\n    const groups=Array.isArray(acc?.groups)?acc.groups:[];\n    if(!state.selectedWaGroupId && groups.length)state.selectedWaGroupId=String(groups[0].id);\n    const groupOpts=groups.length\n      ? groups.map(g=>`<option value=\"${g.id}\" ${String(g.id)===String(state.selectedWaGroupId)?\"selected\":\"\"}>👥 ${g.subject||g.name||g.id} (${g.participantsCount||0} üye)</option>`).join(\"\")\n      : `<option value=\"\">Grup bulunamadı (önce Grupları Çek yapın)</option>`;\n    extra.innerHTML=`<div class=\"field\"><label>Otomatik çekilen WhatsApp grupları</label><select id=\"waGroupSelect\">${groupOpts}</select></div>`;\n    $(\"#waGroupSelect\").onchange=(e)=>{\n      state.selectedWaGroupId=e.target.value;\n      if(e.target.value)$(\"#target\").value=e.target.value;\n    };\n    if(state.selectedWaGroupId && !$(\"#target\").value)$(\"#target\").value=state.selectedWaGroupId;\n    return;\n  }\n\n  extra.innerHTML=\"\";\n}\n\nfunction renderAccountSelect(){\n  const sel=$(\"#accountSelect\"), arr=state.accounts[state.page]||[];\n  const prev=sel.value;\n  sel.innerHTML=\"\";\n  if(!arr.length){sel.innerHTML='<option value=\"\">Kalıcı Oturum Hazır</option>';return}\n  arr.forEach(a=>{\n    const opt=document.createElement(\"option\");\n    opt.value=String(a.id);\n    opt.textContent=fmtAccountLabel(a);\n    sel.append(opt);\n  });\n  if(prev && [...sel.options].some(o=>o.value===prev))sel.value=prev;\n  sel.onchange=()=>{\n    state.selectedGuildId=\"\";\n    state.selectedChannelId=\"\";\n    state.selectedWaGroupId=\"\";\n    $(\"#target\").value=\"\";\n    renderPlatformTaskFields();\n  };\n}\n\nfunction renderAccounts(){\n  const el=$(\"#accounts\"), arr=state.accounts[state.page]||[];\n  el.innerHTML=arr.length?\"\":'<div class=\"empty\">Henüz hesap girişi yapılmadı.</div>';\n  arr.forEach(a=>{\n    const d=document.createElement(\"div\");d.className=\"item\";\n    const title=a.name+(a.phone&&a.phone!==a.name?` (${a.phone})`:\"\");\n    const gInfo=Array.isArray(a.guilds)?` · ${a.guilds.length} sunucu`:(Array.isArray(a.groups)?` · ${a.groups.length} grup`:\"\");\n    const statusText=(a.info||(a.connected?\"Kalıcı Oturum Bağlı\":\"Kalıcı Oturum Kayıtlı\"))+gInfo;\n    d.innerHTML=`<div><strong>${title}</strong><small><span class=\"dot ${a.connected?\"on\":\"\"}\"></span>${statusText}</small></div><button class=\"btn secondary small del\">Sil</button>`;\n    d.querySelector(\".del\").onclick=async()=>{\n      state.busy=true;\n      try{\n        const r=await fetch(`/api/accounts/${state.page}/${a.id}`,{method:\"DELETE\"});\n        const d=await r.json();\n        state.accounts=d.accounts||state.accounts;\n        renderAccounts();renderAccountSelect();renderPlatformTaskFields();\n      }finally{state.busy=false;}\n    };\n    el.append(d);\n  });\n}\n\nasync function handleCreateTask(autoStart){\n  const p=state.page;if(!p)return;\n  const accountId=$(\"#accountSelect\").value;\n  const target=$(\"#target\").value.trim()||state.selectedChannelId||state.selectedWaGroupId||\"\";\n  const delay=Math.max(2,Number($(\"#delay\").value)||10);\n  const messages=$(\"#messages\").value;\n  state.busy=true;showFeedback(\"\");\n  try{\n    const r=await fetch(\"/api/tasks\",{\n      method:\"POST\",\n      headers:{\"Content-Type\":\"application/json\"},\n      body:JSON.stringify({platform:p,accountId,target,delay,messages,autoStart})\n    });\n    const d=await r.json();\n    if(!r.ok||d.error){showFeedback(d.error||\"Görev oluşturulamadı.\",true);return;}\n    state.accounts=d.accounts||state.accounts;\n    state.tasks=d.tasks||state.tasks;\n    $(\"#target\").value=\"\";$(\"#messages\").value=\"\";\n    renderAccounts();renderAccountSelect();renderPlatformTaskFields();renderTasks();\n  }finally{state.busy=false;}\n}\n\n$(\"#createTask\").onclick=()=>handleCreateTask(true);\n$(\"#createPausedTask\").onclick=()=>handleCreateTask(false);\n\nfunction renderTasks(){\n  const el=$(\"#tasks\");\n  const voiceItems=state.voiceSessions.filter(v=>!state.page||state.page===\"discord\");\n  const taskItems=state.tasks.filter(t=>!state.page||t.platform===state.page);\n  el.innerHTML=\"\";\n  if(!voiceItems.length && !taskItems.length){\n    el.innerHTML='<div class=\"empty\">Henüz görev oluşturulmadı.</div>';\n    return;\n  }\n\n  voiceItems.forEach(v=>{\n    const d=document.createElement(\"div\");d.className=\"botcard\";\n    d.innerHTML=`<div class=\"meta\"><strong>Discord Ses Kanalı · ${v.accountName||\"Bot\"}</strong><p>Sunucu: ${v.guildName||v.guildId} · Kanal: ${v.channelName||v.channelId}</p><p><span class=\"dot on\"></span>Durdurana Kadar Ses Kanalında Bekliyor</p></div><div class=\"botactions\"><button class=\"btn secondary small leaveV\">Durdur & Çık</button></div>`;\n    d.querySelector(\".leaveV\").onclick=async()=>{\n      state.busy=true;\n      try{\n        const r=await fetch(`/api/discord/voice/${v.id}/leave`,{method:\"POST\"});\n        const d=await r.json();\n        state.voiceSessions=d.voiceSessions||state.voiceSessions;\n        renderPlatformTaskFields();renderTasks();\n      }finally{state.busy=false;}\n    };\n    el.append(d);\n  });\n\n  taskItems.forEach(t=>{\n    const d=document.createElement(\"div\");d.className=\"botcard\";\n    const isActive=t.status===\"active\";\n    const platLabel=labels[t.platform]||t.platform;\n    d.innerHTML=`<div class=\"meta\"><strong>${platLabel} · ${t.account}</strong><p>Hedef: ${t.target} · Aralık: ${t.delay} sn · Gönderilen: ${t.sentCount||0} · Tur: ${t.loopCount||0}</p><p><span class=\"dot ${isActive?\"on\":\"\"}\"></span>${isActive?\"Aktif\":\"Durduruldu\"}</p></div><div class=\"botactions\"><button class=\"btn secondary small now\">Şimdi Gönder</button><button class=\"btn secondary small toggle\">${isActive?\"Durdur\":\"Başlat\"}</button><button class=\"btn secondary small remove\">Sil</button></div>`;\n    d.querySelector(\".now\").onclick=async()=>{\n      state.busy=true;\n      try{\n        const r=await fetch(`/api/tasks/${t.id}/send-now`,{method:\"POST\"});\n        const d=await r.json();\n        state.tasks=d.tasks||state.tasks;\n        renderTasks();\n      }finally{state.busy=false;}\n    };\n    d.querySelector(\".toggle\").onclick=async()=>{\n      const btn=d.querySelector(\".toggle\");\n      btn.disabled=true;state.busy=true;\n      try{\n        const r=await fetch(`/api/tasks/${t.id}/toggle`,{method:\"POST\"});\n        const d=await r.json();\n        state.tasks=d.tasks||state.tasks;\n        renderTasks();\n      }finally{state.busy=false;}\n    };\n    d.querySelector(\".remove\").onclick=async()=>{\n      state.busy=true;\n      try{\n        const r=await fetch(`/api/tasks/${t.id}`,{method:\"DELETE\"});\n        const d=await r.json();\n        state.tasks=d.tasks||state.tasks;\n        renderTasks();\n      }finally{state.busy=false;}\n    };\n    el.append(d);\n  });\n}\n\nsyncState();\nsetInterval(syncState, 5000);\n</script></body></html>";

app.get("/", (_req, res) => {
  res.type("html").send(HTML_PAGE);
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`GÜNEY TOOL v3.2.0 listening on ${PORT}`);
});
