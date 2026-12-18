const crypto = require("crypto");
if (!globalThis.crypto) {
  globalThis.crypto = crypto.webcrypto || crypto;
}

const express = require("express");
const fs = require("fs");
const path = require("path");
const pino = require("pino");
const WebSocket = require("ws");
const QRCode = require("qrcode");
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

function sanitizeKey(raw) {
  const s = String(raw || "default_wa").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  return s || "default_wa";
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
const discordVoiceHolders = new Map();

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
    "User-Agent": "GuneyTool (https://railway.app, 3.4.0)"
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

  for (const [existingId, existing] of discordVoiceHolders.entries()) {
    if (String(existing.meta.accountId) === String(account.id)) {
      stopDiscordVoiceSession(existingId);
    }
  }

  const gwRes = await safeFetchJson("https://discord.com/api/v10/gateway/bot", {
    headers: {
      Authorization: `Bot ${token}`,
      "User-Agent": "GuneyTool (https://railway.app, 3.4.0)"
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
            intents: 128,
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

// ---------------- WHATSAPP QR SOCKET & GROUPS ----------------
const waSockets = new Map(); // sessionKey -> sock
const waConnectedSet = new Set(); // sessionKey
const waStatusMap = new Map(); // sessionKey -> statusObj

function getWaAuthDir(key) {
  return path.join(WA_AUTH_ROOT, `qr_${sanitizeKey(key)}`);
}

function resetWaSessionDir(key) {
  const dir = getWaAuthDir(key);
  try {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {}
}

function setWaStatus(key, patch = {}) {
  const k = sanitizeKey(key);
  const prev = waStatusMap.get(k) || {
    label: k,
    qrDataUrl: "",
    updatedAt: new Date().toLocaleTimeString("tr-TR"),
    statusText: "Hazır",
    lastError: "",
    connected: waConnectedSet.has(k)
  };
  const next = {
    ...prev,
    ...patch,
    updatedAt: new Date().toLocaleTimeString("tr-TR"),
    connected: patch.connected !== undefined ? patch.connected : waConnectedSet.has(k)
  };
  waStatusMap.set(k, next);
  return next;
}

async function fetchWhatsAppGroupsForKey(key) {
  const k = sanitizeKey(key);
  const sock = waSockets.get(k);
  if (!sock) {
    throw new Error("Önce WhatsApp QR kod ile bağlantıyı tamamlayın.");
  }
  const allGroups = await sock.groupFetchAllParticipating();
  const list = Object.values(allGroups || {}).map(g => ({
    id: String(g.id),
    subject: String(g.subject || g.id),
    participantsCount: Array.isArray(g.participants) ? g.participants.length : 0
  }));

  const acc = store.accounts.whatsapp.find(a => sanitizeKey(a.sessionKey || a.name) === k);
  if (acc) {
    acc.groups = list;
    acc.connected = true;
    acc.info = `QR Bağlantı Aktif · ${list.length} grup`;
    saveStore();
  }
  return list;
}

async function startWhatsAppQrSession(key, label = "", freshSession = false) {
  const k = sanitizeKey(key);
  const displayLabel = String(label || "").trim() || k;
  const authDir = getWaAuthDir(k);

  const oldSock = waSockets.get(k);
  if (oldSock) {
    try {
      oldSock.ev.removeAllListeners();
      oldSock.ws?.close();
      oldSock.end(undefined);
    } catch {}
    waSockets.delete(k);
  }

  if (freshSession) {
    resetWaSessionDir(k);
    waStatusMap.delete(k);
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

  setWaStatus(k, {
    label: displayLabel,
    statusText: state.creds.registered ? "Kalıcı QR Oturumu Bağlanıyor" : "QR Kod Bekleniyor",
    lastError: ""
  });

  const sock = makeWASocket({
    version,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    auth: state,
    browser: Browsers.macOS("Desktop"),
    connectTimeoutMs: 30000,
    defaultQueryTimeoutMs: 30000,
    keepAliveIntervalMs: 20000
  });

  waSockets.set(k, sock);
  sock.ev.on("creds.update", saveCreds);

  let latestQrDataUrl = waStatusMap.get(k)?.qrDataUrl || "";

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      try {
        const dataUrl = await QRCode.toDataURL(qr, { width: 240, margin: 1 });
        latestQrDataUrl = dataUrl;
        setWaStatus(k, {
          label: displayLabel,
          qrDataUrl: dataUrl,
          statusText: "QR Kod Hazır (WhatsApp > Bağlı Cihazlar ile Okutun)",
          lastError: "",
          connected: false
        });
      } catch {}
    }

    if (connection === "open") {
      waConnectedSet.add(k);
      setWaStatus(k, {
        label: displayLabel,
        qrDataUrl: "",
        statusText: "QR Bağlantı Aktif (Kapatılana Kadar Açık)",
        lastError: "",
        connected: true
      });
      const acc = store.accounts.whatsapp.find(a => sanitizeKey(a.sessionKey || a.name) === k);
      if (acc) {
        acc.connected = true;
        acc.info = "QR Bağlantı Aktif";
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
          acc.info = `QR Bağlantı Aktif · ${groups.length} grup`;
        }
      } catch {}
      saveStore();
    } else if (connection === "close") {
      waConnectedSet.delete(k);
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const reasonMsg = lastDisconnect?.error?.message || (statusCode ? `Kod: ${statusCode}` : "Bağlantı kapandı");

      if (statusCode === DisconnectReason.loggedOut) {
        setWaStatus(k, {
          label: displayLabel,
          statusText: "Oturum Çıkışı Yapıldı",
          lastError: "WhatsApp'tan cihaz bağlantısı kaldırıldı.",
          connected: false
        });
      } else {
        setWaStatus(k, {
          label: displayLabel,
          statusText: "Oturum Korundu · Otomatik Yeniden Bağlanıyor",
          lastError: reasonMsg,
          connected: false
        });
        setTimeout(() => {
          startWhatsAppQrSession(k, displayLabel, false).catch(() => {});
        }, 3000);
      }
    }
  });

  if (!sock.authState.creds.registered) {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          try { sock.ev.off("connection.update", onUpd); } catch {}
          resolve();
        }
      };
      const onUpd = (u) => {
        if (u?.qr || u?.connection === "open") finish();
      };
      const timer = setTimeout(finish, 6000);
      try { sock.ev.on("connection.update", onUpd); } catch { finish(); }
    });
  } else {
    waConnectedSet.add(k);
  }

  const st = waStatusMap.get(k);
  return {
    sessionKey: k,
    label: displayLabel,
    qrDataUrl: st?.qrDataUrl || latestQrDataUrl || "",
    statusText: st?.statusText || "QR Hazır",
    error: st?.lastError || ""
  };
}

for (const acc of store.accounts.whatsapp) {
  const k = sanitizeKey(acc.sessionKey || acc.name);
  if (fs.existsSync(getWaAuthDir(k))) {
    startWhatsAppQrSession(k, acc.name, false).catch(() => {});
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
          "User-Agent": "GuneyTool (https://railway.app, 3.4.0)"
        },
        body: JSON.stringify({ content: String(text).slice(0, 2000) })
      });
    }
    return;
  }

  if (platform === "whatsapp") {
    const k = sanitizeKey(account?.sessionKey || account?.name);
    const sock = waSockets.get(k);
    const rawTarget = String(target || "").trim();
    if (sock && rawTarget) {
      const jid = rawTarget.includes("@")
        ? rawTarget
        : `${rawTarget.replace(/[^\d]/g, "")}@s.whatsapp.net`;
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
    const k = sanitizeKey(acc.sessionKey || acc.name);
    if (waConnectedSet.has(k)) {
      acc.connected = true;
    }
  }
  const waStatusByKey = {};
  for (const [k, v] of waStatusMap.entries()) {
    waStatusByKey[k] = {
      label: v.label,
      qrDataUrl: v.qrDataUrl || "",
      updatedAt: v.updatedAt || "",
      statusText: v.statusText || "",
      lastError: v.lastError || "",
      connected: Boolean(v.connected || waConnectedSet.has(k))
    };
  }
  res.json({
    accounts: store.accounts,
    tasks: store.tasks,
    voiceSessions: getVoiceSessionsPublic(),
    waStatusByKey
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

app.post("/api/whatsapp/qr", async (req, res) => {
  try {
    const { label, fresh } = req.body || {};
    const displayLabel = String(label || "").trim() || "Ana WhatsApp";
    const key = sanitizeKey(displayLabel);
    const info = await startWhatsAppQrSession(key, displayLabel, Boolean(fresh));

    let acc = store.accounts.whatsapp.find(a => sanitizeKey(a.sessionKey || a.name) === key);
    if (acc) {
      acc.name = displayLabel;
      acc.sessionKey = key;
      acc.connected = waConnectedSet.has(key);
      acc.info = info.statusText;
    } else {
      acc = {
        id: Date.now(),
        platform: "whatsapp",
        name: displayLabel,
        sessionKey: key,
        phone: "",
        secret: "",
        connected: waConnectedSet.has(key),
        groups: [],
        info: info.statusText
      };
      store.accounts.whatsapp.unshift(acc);
    }
    saveStore();

    const waStatusByKey = {};
    for (const [k, v] of waStatusMap.entries()) {
      waStatusByKey[k] = {
        label: v.label,
        qrDataUrl: v.qrDataUrl || "",
        updatedAt: v.updatedAt || "",
        statusText: v.statusText || "",
        lastError: v.lastError || "",
        connected: Boolean(v.connected || waConnectedSet.has(k))
      };
    }

    return res.json({
      qr: info,
      waStatusByKey,
      account: acc,
      accounts: store.accounts
    });
  } catch (err) {
    return res.status(500).json({ error: err?.message || "QR üretilemedi." });
  }
});

app.post("/api/whatsapp/groups", async (req, res) => {
  try {
    const { accountId, sessionKey } = req.body || {};
    const acc = store.accounts.whatsapp.find(a => String(a.id) === String(accountId)) || store.accounts.whatsapp[0];
    const key = sanitizeKey(sessionKey || acc?.sessionKey || acc?.name || "default_wa");
    const groups = await fetchWhatsAppGroupsForKey(key);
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
    const { platform, name, secret } = req.body || {};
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

    const cleanName = String(name || "").trim() || `${platform.toUpperCase()} Hesabı`;
    const cleanSecret = String(secret || "").trim();
    const key = sanitizeKey(cleanName);

    const acc = {
      id: Date.now(),
      platform,
      name: cleanName,
      sessionKey: key,
      phone: "",
      secret: cleanSecret,
      connected: platform === "whatsapp" ? waConnectedSet.has(key) : true,
      groups: [],
      info: platform === "whatsapp" ? "QR Bağlantı Hazır" : "Kalıcı Oturum Aktif"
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

app.get("/", (_req, res) => {
  res.type("html").send(HTML_PAGE);
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`GÜNEY TOOL v3.4.0 listening on ${PORT}`);
});
