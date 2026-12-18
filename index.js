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

const HTML_PAGE = `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#080808"><title>GÜNEY TOOL</title>
<style>
:root{color-scheme:dark;--bg:#080808;--panel:#111;--line:#292929;--muted:#929292;--white:#f1f1f1}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 50% 5%,#202020 0,#0b0b0b 38%,#070707 75%);color:var(--white);font:14px/1.45 Inter,ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif;min-height:100vh}
button,input,textarea,select{font:inherit}button{cursor:pointer}.topbar{height:64px;display:flex;align-items:center;justify-content:space-between;padding:0 18px;border-bottom:1px solid #202020;background:#080808e6;position:sticky;top:0;z-index:5;backdrop-filter:blur(14px)}
.iconbtn{width:38px;height:38px;border:1px solid var(--line);border-radius:11px;background:#121212;color:#ddd;font-size:19px}.brand{letter-spacing:.2em;font-size:12px;color:#bbb;font-weight:700}.status{font-size:10px;color:#aaa;border:1px solid #303030;border-radius:30px;padding:5px 9px}
main{max-width:1080px;margin:auto;padding:20px 16px 70px}.home{min-height:calc(100vh - 130px);display:grid;place-items:center;text-align:center}.hero{max-width:620px}.mark{width:min(76vw,360px);margin:0 auto 18px;filter:drop-shadow(0 15px 28px #000)}.hero h1{font-family:Georgia,serif;letter-spacing:.24em;font-size:clamp(24px,5vw,38px);margin:0;color:#d8d8d8;text-shadow:0 2px 0 #555,0 8px 20px #000}.hero p{color:#777;letter-spacing:.28em;font-size:10px;margin-top:11px}
.drawerShade{position:fixed;inset:0;background:#0009;z-index:8;opacity:0;pointer-events:none;transition:.22s}.drawer{position:fixed;z-index:9;left:0;top:0;bottom:0;width:min(300px,82vw);padding:22px 16px;background:#0e0e0e;border-right:1px solid #333;transform:translateX(-105%);transition:.25s}.drawer.open{transform:translateX(0)}.drawerShade.open{opacity:1;pointer-events:auto}.drawerhead{display:flex;justify-content:space-between;align-items:center;margin-bottom:24px}.drawer h2{font:700 13px system-ui;letter-spacing:.2em;margin:0}.navbtn{display:flex;align-items:center;gap:11px;width:100%;text-align:left;padding:12px 13px;border:1px solid transparent;border-radius:11px;background:transparent;color:#bbb;margin:4px 0}.navbtn:hover,.navbtn.active{background:#191919;border-color:#333;color:#fff}.navico{width:24px;text-align:center;color:#ddd}
.pagehead{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:8px 0 18px;flex-wrap:wrap}.eyebrow{color:#888;letter-spacing:.18em;font-size:10px;text-transform:uppercase}.pagehead h1{margin:3px 0 0;font-size:clamp(22px,4vw,30px);letter-spacing:-.03em}.layout{display:grid;grid-template-columns:1fr 1fr;gap:14px}.card{background:linear-gradient(145deg,#151515,#0e0e0e);border:1px solid #292929;border-radius:15px;padding:16px;box-shadow:0 12px 28px #0003}.card.full{grid-column:1/-1}.card h3{font-size:14px;margin:0 0 4px}.sub{font-size:12px;color:#858585;margin:0 0 12px}.field{display:flex;flex-direction:column;gap:6px;margin:10px 0}.field label{font-size:12px;color:#aaa}.field input,.field textarea,.field select{width:100%;border:1px solid #303030;border-radius:10px;background:#090909;color:#eee;padding:10px 12px;outline:none}.field input:focus,.field textarea:focus,.field select:focus{border-color:#777}.field textarea{min-height:92px;resize:vertical}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.row>*{flex:1 1 130px}.btn{border:1px solid #444;background:linear-gradient(#dedede,#999);color:#090909;font-weight:700;padding:9px 13px;border-radius:10px;font-size:13px;white-space:nowrap}.btn.secondary{background:#171717;color:#ddd;border-color:#343434}.btn.small{padding:7px 10px;font-size:12px}.btn:disabled{opacity:.45;cursor:not-allowed}
.list{display:grid;gap:8px;margin-top:10px}.item{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border:1px solid #292929;background:#0b0b0b;border-radius:11px}.item strong{font-size:13px;display:block}.item small{display:block;color:#888;font-size:11px;margin-top:2px}.empty{border:1px dashed #343434;border-radius:11px;padding:14px;color:#777;text-align:center;font-size:12px}.notice{padding:10px 12px;border:1px solid #343434;border-radius:10px;color:#9c9c9c;background:#101010;font-size:12px}.tag{font-size:10px;color:#bbb;border:1px solid #333;border-radius:20px;padding:4px 9px}
.botcard{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:12px;border:1px solid #303030;background:#101010;border-radius:12px;flex-wrap:wrap}.botcard .meta{min-width:0;flex:1 1 220px}.botcard strong{font-size:13px;display:block;word-break:break-word}.botcard p{margin:3px 0 0;color:#888;font-size:11px;word-break:break-word}.botactions{display:flex;gap:7px;flex-wrap:wrap}
.dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:#777;margin-right:6px}.dot.on{background:#b9d4bd;box-shadow:0 0 9px #7b9f80}
.qrBox{margin-top:10px;padding:14px;border:1px solid #3a3a3a;background:#0c0c0c;border-radius:12px;text-align:center}.hidden{display:none!important}.foot{color:#555;text-align:center;font-size:11px;margin-top:28px}
.alertBox{padding:10px 12px;border:1px solid #553333;background:#1a0d0d;color:#f0b0b0;border-radius:10px;font-size:12px;margin-top:8px}
.okBox{padding:10px 12px;border:1px solid #345238;background:#0d180f;color:#bde3c2;border-radius:10px;font-size:12px;margin-top:8px}
@media(max-width:720px){.layout{grid-template-columns:1fr}.card.full{grid-column:auto}.topbar{padding:0 14px}main{padding:16px 12px 60px}.card{padding:14px}}
</style></head>
<body>
<header class="topbar"><button class="iconbtn" id="menuBtn" aria-label="Dashboard menüsünü aç">☰</button><div class="brand">GÜNEY TOOL</div><div class="status" id="liveBadge">KALICI OTURUM · AKTİF</div></header>
<div class="drawerShade" id="shade"></div><aside class="drawer" id="drawer"><div class="drawerhead"><h2>DASHBOARD</h2><button class="iconbtn" id="closeBtn" aria-label="Menüyü kapat">×</button></div>
<button class="navbtn" data-page="discord"><span class="navico">◈</span> Discord Tool</button>
<button class="navbtn" data-page="whatsapp"><span class="navico">◉</span> WhatsApp Tool</button>
<button class="navbtn" data-page="telegram"><span class="navico">➤</span> Telegram Tool</button>
</aside>
<main>
<section class="home" id="home"><div class="hero">
<svg class="mark" viewBox="0 0 420 300" role="img" aria-label="GT metal amblemi">
<defs><linearGradient id="metal" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#555"/><stop offset=".22" stop-color="#f5f5f5"/><stop offset=".48" stop-color="#777"/><stop offset=".7" stop-color="#eee"/><stop offset="1" stop-color="#444"/></linearGradient></defs>
<ellipse cx="210" cy="164" rx="150" ry="112" fill="none" stroke="#777" stroke-width="3" opacity=".6"/><ellipse cx="210" cy="164" rx="139" ry="102" fill="none" stroke="url(#metal)" stroke-width="2"/>
<path d="M145 75 L158 28 L185 62 L210 12 L235 62 L262 28 L275 75 L252 67 L235 88 L210 72 L185 88 L168 67Z" fill="url(#metal)" stroke="#eee" stroke-width="2"/>
<path d="M92 222 L328 222 L305 244 L115 244Z" fill="url(#metal)" opacity=".9"/>
<text x="210" y="190" text-anchor="middle" font-family="Georgia,serif" font-size="126" font-weight="bold" letter-spacing="-13" fill="url(#metal)" stroke="#f4f4f4" stroke-width="1.2">GT</text>
<path d="M68 263 H352 M90 270 H330" stroke="url(#metal)" stroke-width="2"/><path d="M210 254 l10 10 -10 10 -10-10Z" fill="url(#metal)"/>
</svg>
<h1>GÜNEY TOOL</h1><p>PRECISION • CONTROL • MANAGEMENT</p></div></section>
<section id="workspace" class="hidden"><div class="pagehead"><div><div class="eyebrow" id="eyebrow">PLATFORM CONTROL</div><h1 id="pageTitle">Discord Tool</h1></div><span class="tag">KALICI OTURUM · SONSUZ DÖNGÜ</span></div>
<div class="layout">
<div class="card"><h3 id="accountTitle">Hesap girişi</h3><p class="sub" id="accountDesc">Kalıcı oturum ile doğrudan giriş yapın.</p>
<div id="accountFields"></div><div id="feedbackBox"></div><div class="list" id="accounts"><div class="empty">Henüz hesap girişi yapılmadı.</div></div>
</div>
<div class="card"><h3>Görev başlatma</h3><p class="sub">Seçili hesap, sunucu/grup ve kanal/hedef ile döngü başlatın.</p>
<div class="field"><label>Kullanılacak hesap</label><select id="accountSelect"></select></div>
<div id="platformExtraTaskFields"></div>
<div class="field"><label>Mesaj aralığı (saniye)</label><input id="delay" type="number" min="2" value="10"></div>
<div class="field"><label>Mesajlar (her satır ayrı mesaj)</label><textarea id="messages" placeholder="1. mesaj satırı&#10;2. mesaj satırı"></textarea></div>
<div class="field"><label>Hedef / grup / kanal / numara</label><input id="target" placeholder="Otomatik seçilir veya manuel girin"></div>
<div class="row" style="margin-top:12px"><button class="btn secondary" id="createPausedTask">Beklemede</button><button class="btn" id="createTask">Başlat</button></div>
<div class="notice" style="margin-top:10px">Oturumlar ve görevler kalıcı olarak saklanır. Durdur dediğinizde döngü ve ses kanalı bağlantısı anında kesin durur.</div>
</div>
<div class="card full"><h3>Yayın ve ses görevleri</h3><p class="sub">Aktif ve bekleyen mesaj/ses görevlerini yönetin.</p><div class="list" id="tasks"><div class="empty">Henüz görev oluşturulmadı.</div></div></div>
</div></section>
<div class="foot">GÜNEY TOOL · CONTROL CENTER</div>
</main>
<script>
const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)];
const state={page:null,accounts:{discord:[],whatsapp:[],telegram:[]},tasks:[],voiceSessions:[],waStatusByKey:{},busy:false,selectedGuildId:"",selectedChannelId:"",selectedWaGroupId:""};
const labels={discord:"Discord Tool",whatsapp:"WhatsApp Tool",telegram:"Telegram Tool"};

function showFeedback(msg,isError=false){
  const el=$("#feedbackBox");
  if(!el)return;
  if(!msg){el.innerHTML="";return;}
  el.innerHTML=`<div class="${isError?"alertBox":"okBox"}">${msg}</div>`;
}

function fmtAccountLabel(a){
  const gCount=Array.isArray(a.guilds)?a.guilds.length:(Array.isArray(a.groups)?a.groups.length:0);
  const extra=gCount?` [${gCount} kayıt]`:"";
  const phoneTag=a.phone&&a.phone!==a.name?` (${a.phone})`:"";
  return `${a.name}${phoneTag}${extra} · ${a.connected?"Bağlı":"QR Bekleniyor"}`;
}

async function syncState(){
  if(state.busy)return;
  try{
    const r=await fetch("/api/state");
    if(!r.ok)return;
    const d=await r.json();
    state.accounts=d.accounts||state.accounts;
    state.tasks=d.tasks||[];
    state.voiceSessions=d.voiceSessions||[];
    state.waStatusByKey=d.waStatusByKey||state.waStatusByKey||{};
    if(state.page){renderAccounts();renderAccountSelect();renderPlatformTaskFields();renderTasks();if(state.page==="whatsapp")renderQrBox()}
  }catch(_e){}
}

function openDrawer(v){$("#drawer").classList.toggle("open",v);$("#shade").classList.toggle("open",v)}
$("#menuBtn").onclick=()=>openDrawer(true);$("#closeBtn").onclick=()=>openDrawer(false);$("#shade").onclick=()=>openDrawer(false);

function showPage(page){
  state.page=page;
  showFeedback("");
  $("#home").classList.add("hidden");
  $("#workspace").classList.remove("hidden");
  $("#pageTitle").textContent=labels[page];
  $("#eyebrow").textContent="PLATFORM CONTROL";
  $$(".navbtn").forEach(b=>b.classList.toggle("active",b.dataset.page===page));
  openDrawer(false);
  renderFields();renderAccounts();renderAccountSelect();renderPlatformTaskFields();renderTasks();
  if(page==="whatsapp")renderQrBox();
}
$$(".navbtn").forEach(b=>b.onclick=()=>showPage(b.dataset.page));

function getCurrentAccount(){
  const arr=state.accounts[state.page]||[];
  const selId=$("#accountSelect")?.value;
  return arr.find(a=>String(a.id)===String(selId))||arr[0]||null;
}

function getWaSessionKey(){
  const acc=getCurrentAccount();
  const rawName=$("#newName")?.value.trim()||"";
  if(acc?.sessionKey)return acc.sessionKey;
  if(rawName)return rawName.toLowerCase().replace(/[^a-z0-9_-]/g,"_");
  return "default_wa";
}

function renderQrBox(){
  const box=$("#qrBox");
  if(!box)return;
  const key=getWaSessionKey();
  const st=(state.waStatusByKey&&state.waStatusByKey[key])||null;
  if(!st){
    box.innerHTML='<div class="empty">"QR Kod Oluştur" butonuna basın; ekrandaki QR kodu WhatsApp > Bağlı Cihazlar ile okutun.</div>';
    return;
  }
  const imgHtml=st.qrDataUrl
    ? `<div style="margin:10px 0"><img src="${st.qrDataUrl}" alt="WhatsApp QR Kod" style="width:220px;height:220px;border-radius:12px;background:#fff;padding:8px"></div>`
    : "";
  const errHtml=st.lastError?`<small style="color:#d88;display:block;margin-top:4px">${st.lastError}</small>`:"";
  box.innerHTML=`<div class="qrBox"><div class="eyebrow">WHATSAPP QR BAĞLANTI · ${st.label||key}</div>${imgHtml}<small style="color:#bbb;display:block">Durum: <b>${st.statusText||"Hazır"}</b>${st.updatedAt?` · ${st.updatedAt}`:""}</small>${errHtml}<div style="margin-top:10px"><button type="button" class="btn secondary small" id="refreshQrBtn">QR Yenile</button></div></div>`;
  if($("#refreshQrBtn")){
    $("#refreshQrBtn").onclick=()=>$("#createQrBtn")?.click();
  }
}

function renderFields(){
  const p=state.page, el=$("#accountFields"); el.innerHTML="";
  if(p==="discord"){
    el.innerHTML=`
      <div class="field"><label>Hesap adı</label><input id="newName" placeholder="Örn. Ana Discord Bot"></div>
      <div class="field"><label>Discord Bot Token</label><input id="newSecret" type="password" placeholder="Bot token girin"></div>
      <div class="row">
        <button class="btn" id="addAccount">Kesin Giriş Yap</button>
        <button class="btn secondary" id="fetchDiscordBtn">Sunucu & Kanal Çek</button>
      </div>
    `;
    $("#fetchDiscordBtn").onclick=async()=>{
      const btn=$("#fetchDiscordBtn");
      const acc=getCurrentAccount();
      const token=$("#newSecret")?.value.trim()||acc?.secret||"";
      const accountId=acc?.id||"";
      btn.disabled=true;btn.textContent="Çekiliyor...";state.busy=true;showFeedback("");
      try{
        const r=await fetch("/api/discord/sync",{
          method:"POST",
          headers:{"Content-Type":"application/json"},
          body:JSON.stringify({accountId,token,name:$("#newName")?.value.trim()||acc?.name||""})
        });
        const d=await r.json();
        if(!r.ok||d.error){showFeedback(d.error||"Discord verileri çekilemedi.",true);return;}
        state.accounts=d.accounts||state.accounts;
        renderAccounts();renderAccountSelect();renderPlatformTaskFields();
        showFeedback(\`Discord doğrulandı: \${d.guilds?.length||0} sunucu, \${d.channels?.length||0} kanal çekildi.\`);
      }finally{state.busy=false;btn.disabled=false;btn.textContent="Sunucu & Kanal Çek";}
    };
  }
  if(p==="whatsapp"){
    el.innerHTML=`
      <div class="field"><label>Oturum / hat adı</label><input id="newName" placeholder="Örn. Ana WhatsApp"></div>
      <div class="row">
        <button class="btn" id="createQrBtn">QR Kod Oluştur</button>
        <button class="btn secondary" id="fetchWaGroupsBtn">Grupları Çek</button>
      </div>
      <div id="qrBox"></div>
    `;
    renderQrBox();
    $("#createQrBtn").onclick=async()=>{
      const btn=$("#createQrBtn");
      const label=$("#newName").value.trim()||"Ana WhatsApp";
      btn.disabled=true;btn.textContent="QR üretiliyor...";state.busy=true;showFeedback("");
      try{
        const r=await fetch("/api/whatsapp/qr",{
          method:"POST",
          headers:{"Content-Type":"application/json"},
          body:JSON.stringify({label,fresh:true})
        });
        const d=await r.json();
        state.waStatusByKey=d.waStatusByKey||state.waStatusByKey||{};
        state.accounts=d.accounts||state.accounts;
        renderQrBox();renderAccounts();renderAccountSelect();renderPlatformTaskFields();
        if(!r.ok||d.error){showFeedback(d.error||"QR üretilemedi.",true);return;}
        showFeedback("QR kod oluşturuldu. WhatsApp'ta Bağlı Cihazlar > Cihaz Bağla ile okutun.");
      }finally{state.busy=false;btn.disabled=false;btn.textContent="QR Kod Oluştur";}
    };
    $("#fetchWaGroupsBtn").onclick=async()=>{
      const btn=$("#fetchWaGroupsBtn");
      const acc=getCurrentAccount();
      btn.disabled=true;btn.textContent="Gruplar çekiliyor...";state.busy=true;showFeedback("");
      try{
        const r=await fetch("/api/whatsapp/groups",{
          method:"POST",
          headers:{"Content-Type":"application/json"},
          body:JSON.stringify({accountId:acc?.id||"",sessionKey:acc?.sessionKey||getWaSessionKey()})
        });
        const d=await r.json();
        state.accounts=d.accounts||state.accounts;
        renderAccounts();renderAccountSelect();renderPlatformTaskFields();
        if(!r.ok||d.error){showFeedback(d.error||"WhatsApp grupları çekilemedi.",true);return;}
        showFeedback(\`WhatsApp grupları güncellendi: \${d.groups?.length||0} grup bulundu.\`);
      }finally{state.busy=false;btn.disabled=false;btn.textContent="Grupları Çek";}
    };
  }
  if(p==="telegram"){
    el.innerHTML='<div class="field"><label>Bot / hesap adı</label><input id="newName" placeholder="Örn. Duyuru Botu"></div><div class="field"><label>Telegram Bot Token</label><input id="newSecret" type="password" placeholder="123456789:ABC-DEF..."></div><button class="btn" id="addAccount">Kesin Giriş Yap</button>';
  }

  if($("#addAccount")){
    $("#addAccount").onclick=async()=>{
      const name=$("#newName")?.value.trim()||"";
      const secret=$("#newSecret")?.value.trim()||"";
      state.busy=true;showFeedback("");
      try{
        const r=await fetch("/api/accounts",{
          method:"POST",
          headers:{"Content-Type":"application/json"},
          body:JSON.stringify({platform:p,name,secret})
        });
        const d=await r.json();
        if(!r.ok||d.error){showFeedback(d.error||"Giriş başarısız.",true);return;}
        state.accounts=d.accounts||state.accounts;
        if($("#newName"))$("#newName").value="";
        if($("#newSecret"))$("#newSecret").value="";
        renderAccounts();renderAccountSelect();renderPlatformTaskFields();
        showFeedback(d.message||"Hesap kaydedildi ve veriler çekildi.");
      }finally{state.busy=false;}
    };
  }
}

function renderPlatformTaskFields(){
  const extra=$("#platformExtraTaskFields");
  if(!extra)return;
  const p=state.page;
  const acc=getCurrentAccount();

  if(p==="discord"){
    const guilds=Array.isArray(acc?.guilds)?acc.guilds:[];
    if(!state.selectedGuildId && guilds.length)state.selectedGuildId=String(guilds[0].id);
    const activeGuild=guilds.find(g=>String(g.id)===String(state.selectedGuildId))||guilds[0];
    if(activeGuild)state.selectedGuildId=String(activeGuild.id);

    const textCh=Array.isArray(activeGuild?.textChannels)?activeGuild.textChannels:[];
    const voiceCh=Array.isArray(activeGuild?.voiceChannels)?activeGuild.voiceChannels:[];
    if(!state.selectedChannelId && textCh.length)state.selectedChannelId=String(textCh[0].id);

    const guildOpts=guilds.length
      ? guilds.map(g=>\`<option value="\${g.id}" \${String(g.id)===String(state.selectedGuildId)?"selected":""}>\${g.name} (\${g.id})</option>\`).join("")
      : \`<option value="">Sunucu bulunamadı (önce Sunucu & Kanal Çek yapın)</option>\`;

    const textOpts=textCh.length
      ? textCh.map(c=>\`<option value="\${c.id}" \${String(c.id)===String(state.selectedChannelId)?"selected":""}># \${c.name} (\${c.id})</option>\`).join("")
      : \`<option value="">Metin kanalı yok</option>\`;

    const voiceOpts=voiceCh.length
      ? voiceCh.map(c=>\`<option value="\${c.id}">🔊 \${c.name} (\${c.id})</option>\`).join("")
      : \`<option value="">Ses kanalı yok</option>\`;

    const activeVoiceList=state.voiceSessions.filter(v=>!acc||String(v.accountId)===String(acc.id));
    const voiceStatusHtml=activeVoiceList.length
      ? activeVoiceList.map(v=>\`<div class="item"><div><strong>🔊 Ses Kanalında Bekliyor: \${v.channelName||v.channelId}</strong><small>Sunucu: \${v.guildName||v.guildId} · Başlangıç: \${v.joinedAt}</small></div><button class="btn secondary small leaveVoiceBtn" data-sid="\${v.id}">Ses Kanalından Çık</button></div>\`).join("")
      : \`<div class="empty">Aktif ses kanalı bağlantısı yok.</div>\`;

    extra.innerHTML=\`
      <div class="field"><label>Discord sunucusu</label><select id="guildSelect">\${guildOpts}</select></div>
      <div class="field"><label>Metin kanalı (mesaj hedefi)</label><select id="textChannelSelect">\${textOpts}</select></div>
      <div class="field">
        <label>Ses kanalı (durdurana kadar bekle)</label>
        <div class="row">
          <select id="voiceChannelSelect">\${voiceOpts}</select>
          <button type="button" class="btn secondary small" id="joinVoiceBtn">Sese Gir & Bekle</button>
        </div>
      </div>
      <div class="list" id="activeVoiceBox">\${voiceStatusHtml}</div>
    \`;

    $("#guildSelect").onchange=(e)=>{
      state.selectedGuildId=e.target.value;
      state.selectedChannelId="";
      renderPlatformTaskFields();
    };
    $("#textChannelSelect").onchange=(e)=>{
      state.selectedChannelId=e.target.value;
      if(e.target.value)$("#target").value=e.target.value;
    };
    if(state.selectedChannelId && !$("#target").value)$("#target").value=state.selectedChannelId;

    $("#joinVoiceBtn").onclick=async()=>{
      const voiceChannelId=$("#voiceChannelSelect")?.value;
      if(!acc?.id||!state.selectedGuildId||!voiceChannelId){
        showFeedback("Önce Discord hesabı, sunucu ve ses kanalı seçin.",true);
        return;
      }
      state.busy=true;showFeedback("");
      try{
        const r=await fetch("/api/discord/voice/join",{
          method:"POST",
          headers:{"Content-Type":"application/json"},
          body:JSON.stringify({
            accountId:acc.id,
            guildId:state.selectedGuildId,
            channelId:voiceChannelId
          })
        });
        const d=await r.json();
        state.voiceSessions=d.voiceSessions||state.voiceSessions;
        if(!r.ok||d.error){showFeedback(d.error||"Ses kanalına girilemedi.",true);return;}
        renderPlatformTaskFields();renderTasks();
        showFeedback("Ses kanalına giriş yapıldı; siz durdurana kadar orada beklenecek.");
      }finally{state.busy=false;}
    };

    $$(".leaveVoiceBtn").forEach(btn=>{
      btn.onclick=async()=>{
        state.busy=true;
        try{
          const r=await fetch(\`/api/discord/voice/\${btn.dataset.sid}/leave\`,{method:"POST"});
          const d=await r.json();
          state.voiceSessions=d.voiceSessions||state.voiceSessions;
          renderPlatformTaskFields();renderTasks();
        }finally{state.busy=false;}
      };
    });
    return;
  }

  if(p==="whatsapp"){
    const groups=Array.isArray(acc?.groups)?acc.groups:[];
    if(!state.selectedWaGroupId && groups.length)state.selectedWaGroupId=String(groups[0].id);
    const groupOpts=groups.length
      ? groups.map(g=>\`<option value="\${g.id}" \${String(g.id)===String(state.selectedWaGroupId)?"selected":""}>👥 \${g.subject||g.name||g.id} (\${g.participantsCount||0} üye)</option>\`).join("")
      : \`<option value="">Grup bulunamadı (önce Grupları Çek yapın)</option>\`;
    extra.innerHTML=\`<div class="field"><label>Otomatik çekilen WhatsApp grupları</label><select id="waGroupSelect">\${groupOpts}</select></div>\`;
    $("#waGroupSelect").onchange=(e)=>{
      state.selectedWaGroupId=e.target.value;
      if(e.target.value)$("#target").value=e.target.value;
    };
    if(state.selectedWaGroupId && !$("#target").value)$("#target").value=state.selectedWaGroupId;
    return;
  }

  extra.innerHTML="";
}

function renderAccountSelect(){
  const sel=$("#accountSelect"), arr=state.accounts[state.page]||[];
  const prev=sel.value;
  sel.innerHTML="";
  if(!arr.length){sel.innerHTML='<option value="">Kalıcı Oturum Hazır</option>';return}
  arr.forEach(a=>{
    const opt=document.createElement("option");
    opt.value=String(a.id);
    opt.textContent=fmtAccountLabel(a);
    sel.append(opt);
  });
  if(prev && [...sel.options].some(o=>o.value===prev))sel.value=prev;
  sel.onchange=()=>{
    state.selectedGuildId="";
    state.selectedChannelId="";
    state.selectedWaGroupId="";
    $("#target").value="";
    renderPlatformTaskFields();
    if(state.page==="whatsapp")renderQrBox();
  };
}

function renderAccounts(){
  const el=$("#accounts"), arr=state.accounts[state.page]||[];
  el.innerHTML=arr.length?"":'<div class="empty">Henüz hesap girişi yapılmadı.</div>';
  arr.forEach(a=>{
    const d=document.createElement("div");d.className="item";
    const gInfo=Array.isArray(a.guilds)?\` · \${a.guilds.length} sunucu\`:(Array.isArray(a.groups)?\` · \${a.groups.length} grup\`:"");
    const statusText=(a.info||(a.connected?"Kalıcı Oturum Bağlı":"QR Bağlantısı Hazır"))+gInfo;
    d.innerHTML=\`<div><strong>\${a.name}</strong><small><span class="dot \${a.connected?"on":""}"></span>\${statusText}</small></div><button class="btn secondary small del">Sil</button>\`;
    d.querySelector(".del").onclick=async()=>{
      state.busy=true;
      try{
        const r=await fetch(\`/api/accounts/\${state.page}/\${a.id}\`,{method:"DELETE"});
        const d=await r.json();
        state.accounts=d.accounts||state.accounts;
        renderAccounts();renderAccountSelect();renderPlatformTaskFields();
      }finally{state.busy=false;}
    };
    el.append(d);
  });
}

async function handleCreateTask(autoStart){
  const p=state.page;if(!p)return;
  const accountId=$("#accountSelect").value;
  const target=$("#target").value.trim()||state.selectedChannelId||state.selectedWaGroupId||"";
  const delay=Math.max(2,Number($("#delay").value)||10);
  const messages=$("#messages").value;
  state.busy=true;showFeedback("");
  try{
    const r=await fetch("/api/tasks",{
      method:"POST",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({platform:p,accountId,target,delay,messages,autoStart})
    });
    const d=await r.json();
    if(!r.ok||d.error){showFeedback(d.error||"Görev oluşturulamadı.",true);return;}
    state.accounts=d.accounts||state.accounts;
    state.tasks=d.tasks||state.tasks;
    $("#target").value="";$("#messages").value="";
    renderAccounts();renderAccountSelect();renderPlatformTaskFields();renderTasks();
  }finally{state.busy=false;}
}

$("#createTask").onclick=()=>handleCreateTask(true);
$("#createPausedTask").onclick=()=>handleCreateTask(false);

function renderTasks(){
  const el=$("#tasks");
  const voiceItems=state.voiceSessions.filter(v=>!state.page||state.page==="discord");
  const taskItems=state.tasks.filter(t=>!state.page||t.platform===state.page);
  el.innerHTML="";
  if(!voiceItems.length && !taskItems.length){
    el.innerHTML='<div class="empty">Henüz görev oluşturulmadı.</div>';
    return;
  }

  voiceItems.forEach(v=>{
    const d=document.createElement("div");d.className="botcard";
    d.innerHTML=\`<div class="meta"><strong>Discord Ses Kanalı · \${v.accountName||"Bot"}</strong><p>Sunucu: \${v.guildName||v.guildId} · Kanal: \${v.channelName||v.channelId}</p><p><span class="dot on"></span>Durdurana Kadar Ses Kanalında Bekliyor</p></div><div class="botactions"><button class="btn secondary small leaveV">Durdur & Çık</button></div>\`;
    d.querySelector(".leaveV").onclick=async()=>{
      state.busy=true;
      try{
        const r=await fetch(\`/api/discord/voice/\${v.id}/leave\`,{method:"POST"});
        const d=await r.json();
        state.voiceSessions=d.voiceSessions||state.voiceSessions;
        renderPlatformTaskFields();renderTasks();
      }finally{state.busy=false;}
    };
    el.append(d);
  });

  taskItems.forEach(t=>{
    const d=document.createElement("div");d.className="botcard";
    const isActive=t.status==="active";
    const platLabel=labels[t.platform]||t.platform;
    d.innerHTML=\`<div class="meta"><strong>\${platLabel} · \${t.account}</strong><p>Hedef: \${t.target} · Aralık: \${t.delay} sn · Gönderilen: \${t.sentCount||0} · Tur: \${t.loopCount||0}</p><p><span class="dot \${isActive?"on":""}"></span>\${isActive?"Aktif":"Durduruldu"}</p></div><div class="botactions"><button class="btn secondary small now">Şimdi Gönder</button><button class="btn secondary small toggle">\${isActive?"Durdur":"Başlat"}</button><button class="btn secondary small remove">Sil</button></div>\`;
    d.querySelector(".now").onclick=async()=>{
      state.busy=true;
      try{
        const r=await fetch(\`/api/tasks/\${t.id}/send-now\`,{method:"POST"});
        const d=await r.json();
        state.tasks=d.tasks||state.tasks;
        renderTasks();
      }finally{state.busy=false;}
    };
    d.querySelector(".toggle").onclick=async()=>{
      const btn=d.querySelector(".toggle");
      btn.disabled=true;state.busy=true;
      try{
        const r=await fetch(\`/api/tasks/\${t.id}/toggle\`,{method:"POST"});
        const d=await r.json();
        state.tasks=d.tasks||state.tasks;
        renderTasks();
      }finally{state.busy=false;}
    };
    d.querySelector(".remove").onclick=async()=>{
      state.busy=true;
      try{
        const r=await fetch(\`/api/tasks/\${t.id}\`,{method:"DELETE"});
        const d=await r.json();
        state.tasks=d.tasks||state.tasks;
        renderTasks();
      }finally{state.busy=false;}
    };
    el.append(d);
  });
}

syncState();
setInterval(syncState, 5000);
</script></body></html>\`;

app.get("/", (_req, res) => {
  res.type("html").send(HTML_PAGE);
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`GÜNEY TOOL v3.4.0 listening on ${PORT}`);
});
