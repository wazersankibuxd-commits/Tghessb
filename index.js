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

async function safeFetchJson(url, options = {}, timeoutMs = 30000) {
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

const waSockets = new Map();
const waConnectedSet = new Set();
const waStatusMap = new Map();
const waReconnectTimers = new Map();
const waStartingSet = new Set();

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

function isSockSocketOpen(sock) {
  if (!sock) return false;
  const wsState = sock.ws?.readyState;
  if (typeof wsState === "number" && wsState !== WebSocket.OPEN) {
    return false;
  }
  return Boolean(sock.user?.id || sock.authState?.creds?.me?.id);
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

function resolveWaSockAndKey(account) {
  const candidates = [
    account?.sessionKey,
    account?.name,
    "default_wa"
  ].map(sanitizeKey);

  for (const k of candidates) {
    if (waSockets.has(k)) {
      return { key: k, sock: waSockets.get(k) };
    }
  }
  if (waSockets.size > 0) {
    for (const [k, s] of waSockets.entries()) {
      if (isSockSocketOpen(s)) {
        return { key: k, sock: s };
      }
    }
    const [firstKey, firstSock] = [...waSockets.entries()][0];
    return { key: firstKey, sock: firstSock };
  }
  return { key: candidates[0], sock: null };
}

function normalizeWaTargetJid(rawTarget, account) {
  const trimmed = String(rawTarget || "").trim();
  if (!trimmed) return "";
  if (trimmed.includes("@")) return trimmed;

  const groups = Array.isArray(account?.groups) ? account.groups : [];
  const lower = trimmed.toLowerCase();
  const matchedGroup = groups.find(
    g => String(g.id).toLowerCase() === lower || String(g.subject || "").toLowerCase() === lower
  );
  if (matchedGroup?.id) {
    return String(matchedGroup.id);
  }

  if (/^\d{10,}-\d+$/.test(trimmed)) {
    return `${trimmed}@g.us`;
  }

  const digits = trimmed.replace(/[^\d]/g, "");
  return digits ? `${digits}@s.whatsapp.net` : "";
}

async function fetchWhatsAppGroupsForKey(key, account = null) {
  let { key: k, sock } = resolveWaSockAndKey(account || { sessionKey: key, name: key });
  if (!sock && waSockets.has(sanitizeKey(key))) {
    k = sanitizeKey(key);
    sock = waSockets.get(k);
  }
  if (!sock || !isSockSocketOpen(sock)) {
    throw new Error("WhatsApp bağlantısı aktif değil. Önce QR kodu okutup bağlantının açılmasını bekleyin.");
  }
  const allGroups = await sock.groupFetchAllParticipating();
  const list = Object.values(allGroups || {}).map(g => ({
    id: String(g.id),
    subject: String(g.subject || g.id),
    participantsCount: Array.isArray(g.participants) ? g.participants.length : 0
  }));

  waConnectedSet.add(k);
  const acc = account || store.accounts.whatsapp.find(
    a => sanitizeKey(a.sessionKey || a.name) === k || sanitizeKey(a.sessionKey || a.name) === sanitizeKey(key)
  );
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

  if (waReconnectTimers.has(k)) {
    clearTimeout(waReconnectTimers.get(k));
    waReconnectTimers.delete(k);
  }
  if (waStartingSet.has(k) && !freshSession) {
    const st = waStatusMap.get(k);
    return {
      sessionKey: k,
      label: displayLabel,
      qrDataUrl: st?.qrDataUrl || "",
      statusText: st?.statusText || "Bağlanıyor...",
      error: st?.lastError || "",
      connected: waConnectedSet.has(k)
    };
  }
  waStartingSet.add(k);

  const oldSock = waSockets.get(k);
  if (oldSock) {
    try {
      oldSock.ev.removeAllListeners();
      oldSock.ws?.close();
      oldSock.end(undefined);
    } catch {}
    waSockets.delete(k);
  }
  waConnectedSet.delete(k);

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
    statusText: state.creds.registered ? "Kalıcı QR Oturumu Bağlanıyor..." : "QR Kod Bekleniyor",
    lastError: "",
    connected: false
  });

  const sock = makeWASocket({
    version,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    auth: state,
    browser: Browsers.ubuntu("Chrome"),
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
      waStartingSet.delete(k);
      waConnectedSet.add(k);
      setWaStatus(k, {
        label: displayLabel,
        qrDataUrl: "",
        statusText: "QR Bağlantı Aktif (Bağlı)",
        lastError: "",
        connected: true
      });
      const acc = store.accounts.whatsapp.find(a => sanitizeKey(a.sessionKey || a.name) === k);
      if (acc) {
        acc.connected = true;
        acc.info = "QR Bağlantı Aktif";
      }
      saveStore();
      try {
        const groupsObj = await Promise.race([
          sock.groupFetchAllParticipating(),
          new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 15000))
        ]);
        const groups = Object.values(groupsObj || {}).map(g => ({
          id: String(g.id),
          subject: String(g.subject || g.id),
          participantsCount: Array.isArray(g.participants) ? g.participants.length : 0
        }));
        if (acc) {
          acc.groups = groups;
          acc.info = `QR Bağlantı Aktif · ${groups.length} grup`;
        }
        saveStore();
      } catch {}
    } else if (connection === "close") {
      waConnectedSet.delete(k);
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const reasonMsg = lastDisconnect?.error?.message || (statusCode ? `Kod: ${statusCode}` : "Bağlantı kapandı");

      const acc = store.accounts.whatsapp.find(a => sanitizeKey(a.sessionKey || a.name) === k);
      if (acc) {
        acc.connected = false;
      }

      const isForbiddenOrStreamLoop =
        statusCode === 403 ||
        statusCode === DisconnectReason.loggedOut ||
        /forbidden|stream errored/i.test(String(reasonMsg));

      if (isForbiddenOrStreamLoop) {
        waStartingSet.delete(k);
        resetWaSessionDir(k);
        if (acc) acc.info = "Oturum Sıfırlandı · Yeni QR Gerekli";
        setWaStatus(k, {
          label: displayLabel,
          qrDataUrl: "",
          statusText: "Bağlantı Reddedildi (Forbidden/Stream) · Oturum Temizlendi",
          lastError: `${reasonMsg} — Otomatik döngü durduruldu, yeni QR üretin.`,
          connected: false
        });
        saveStore();
      } else {
        waStartingSet.delete(k);
        const retryDelayMs = statusCode === DisconnectReason.restartRequired ? 2000 : 8000;
        if (acc) acc.info = "Yeniden Bağlanıyor...";
        setWaStatus(k, {
          label: displayLabel,
          statusText: "Bağlantı Kopuk · Otomatik Yeniden Bağlanıyor",
          lastError: reasonMsg,
          connected: false
        });
        saveStore();
        const t = setTimeout(() => {
          waReconnectTimers.delete(k);
          startWhatsAppQrSession(k, displayLabel, false).catch(() => {});
        }, retryDelayMs);
        waReconnectTimers.set(k, t);
      }
    }
  });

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

  waStartingSet.delete(k);
  const st = waStatusMap.get(k);
  return {
    sessionKey: k,
    label: displayLabel,
    qrDataUrl: st?.qrDataUrl || latestQrDataUrl || "",
    statusText: st?.statusText || "QR Hazır",
    error: st?.lastError || "",
    connected: waConnectedSet.has(k)
  };
}

for (const acc of store.accounts.whatsapp) {
  acc.connected = false;
  const k = sanitizeKey(acc.sessionKey || acc.name);
  if (fs.existsSync(getWaAuthDir(k))) {
    startWhatsAppQrSession(k, acc.name, false).catch(() => {});
  }
}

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
    const token = String(account?.secret || "").trim().replace(/^bot/i, "");
    if (!token) {
      throw new Error("Telegram Bot Token girilmemiş.");
    }
    const chatId = String(target || "").trim();
    if (!chatId) {
      throw new Error("Telegram hedef chat_id girilmemiş.");
    }
    const res = await safeFetchJson(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: String(text || " "),
        disable_web_page_preview: true
      })
    });
    if (!res.ok || res.data?.ok === false) {
      throw new Error(res.data?.description || `Telegram API hatası (${res.status})`);
    }
    return { delivered: true, target: String(target).trim() };
  }

  if (platform === "discord") {
    const token = cleanDiscordToken(account?.secret);
    const channelId = String(target).trim().replace(/[^\d]/g, "");
    if (!token || !/^\d+$/.test(channelId)) {
      throw new Error("Discord Bot Token veya geçerli Kanal ID eksik.");
    }
    const res = await safeFetchJson(`https://discord.com/api/v10/channels/${encodeURIComponent(channelId)}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bot ${token}`,
        "Content-Type": "application/json",
        "User-Agent": "GuneyTool (https://railway.app, 3.4.0)"
      },
      body: JSON.stringify({ content: String(text).slice(0, 2000) })
    });
    if (!res.ok) {
      throw new Error(res.data?.message || `Discord API hatası (${res.status})`);
    }
    return { delivered: true, target: channelId };
  }

  if (platform === "whatsapp") {
    let { key: waKey, sock } = resolveWaSockAndKey(account);
    if (!sock || !isSockSocketOpen(sock)) {
      for (const [k, s] of waSockets.entries()) {
        if (isSockSocketOpen(s)) {
          waKey = k;
          sock = s;
          break;
        }
      }
    }
    const jid = normalizeWaTargetJid(target, account);
    if (!sock || !isSockSocketOpen(sock)) {
      waConnectedSet.delete(waKey);
      if (account) account.connected = false;
      throw new Error("WhatsApp oturumu şu an bağlı değil. QR kod okutun veya bağlantının açılmasını bekleyin.");
    }
    if (!jid) {
      throw new Error("Geçerli bir WhatsApp grup JID'i veya numara seçilmedi.");
    }
    const sendWithTimeout = (ms = 25000) =>
      Promise.race([
        sock.sendMessage(jid, { text: String(text) }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("WhatsApp sunucusu yanıt vermedi (timeout).")), ms)
        )
      ]);

    let sent;
    try {
      sent = await sendWithTimeout(25000);
    } catch (err) {
      if (isSockSocketOpen(sock)) {
        sent = await sendWithTimeout(30000);
      } else {
        throw err;
      }
    }

    if (!sent || (!sent.key && !sent.message)) {
      throw new Error("WhatsApp mesaj iletim doğrulaması alınamadı.");
    }
    waConnectedSet.add(waKey);
    if (account) account.connected = true;
    return { delivered: true, jid, messageId: sent.key?.id || "" };
  }

  throw new Error("Bilinmeyen platform.");
}

async function runSingleStep(taskId) {
  const key = String(taskId);
  const task = store.tasks.find(t => String(t.id) === key);
  if (!task) {
    stopTaskLoop(key);
    return { ok: false, error: "Görev bulunamadı." };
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
  task.lastRun = new Date().toLocaleString("tr-TR");

  try {
    const delivery = await sendTaskMessage(task, account, msg);
    task.cursor = (idx + 1) % lines.length;
    if (task.cursor === 0) {
      task.loopCount = (task.loopCount || 0) + 1;
    }
    task.sentCount = (task.sentCount || 0) + 1;
    task.lastError = "";
    saveStore();
    return { ok: true, jid: delivery.jid || task.target, messageId: delivery.messageId || "" };
  } catch (err) {
    task.lastError = err?.message || "Mesaj gönderilemedi";
    saveStore();
    return { ok: false, error: task.lastError };
  }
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

  const msFirst = Math.max(2, Number(latest.delay) || 10) * 1000;
  runner.timer = setTimeout(tick, msFirst);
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

app.get("/health", (_req, res) => {
  res.json({ status: "ok", uptime: Math.floor(process.uptime()) });
});

app.get("/api/state", (_req, res) => {
  for (const acc of store.accounts.whatsapp) {
    const k = sanitizeKey(acc.sessionKey || acc.name);
    const sock = waSockets.get(k);
    const liveOpen = isSockSocketOpen(sock);
    if (liveOpen) {
      waConnectedSet.add(k);
    } else if (!sock) {
      waConnectedSet.delete(k);
    }
    acc.connected = Boolean(liveOpen || waConnectedSet.has(k));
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
      if (!token) {
        return res.status(400).json({ error: "Geçerli bir Discord Bot Token girilmelidir." });
      }
      const synced = await fetchDiscordGuildsAndChannels(token);
      const cleanName = String(name || "").trim() || synced.botUser?.username || "Discord Bot";
      let acc = store.accounts.discord.find(a => cleanDiscordToken(a.secret) === token);
      if (acc) {
        acc.name = cleanName;
        acc.secret = token;
        acc.connected = true;
        acc.guilds = synced.guilds;
        acc.channels = synced.channels;
        acc.info = `Bağlı (${cleanName}) · ${synced.guilds.length} sunucu, ${synced.channels.length} kanal`;
      } else {
        acc = {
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
      }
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
      info: platform === "whatsapp" ? "QR Bağlantı Hazır" : ""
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

app.post("/api/tasks", async (req, res) => {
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
        info: ""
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

    let lastSendResult = null;
    if (task.status === "active") {
      lastSendResult = await runSingleStep(task.id);
    }
    return res.json({ task, lastSendResult, accounts: store.accounts, tasks: store.tasks });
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
  const sendResult = await runSingleStep(key);
  return res.json({ sendResult, tasks: store.tasks });
});

app.delete("/api/tasks/:id", (req, res) => {
  const key = String(req.params.id);
  stopTaskLoop(key);
  store.tasks = store.tasks.filter(t => String(t.id) !== key);
  saveStore();
  return res.json({ tasks: store.tasks });
});

const HTML_PAGE = Buffer.from("PCFkb2N0eXBlIGh0bWw+CjxodG1sIGxhbmc9InRyIj4KPGhlYWQ+CjxtZXRhIGNoYXJzZXQ9InV0Zi04Ij48bWV0YSBuYW1lPSJ2aWV3cG9ydCIgY29udGVudD0id2lkdGg9ZGV2aWNlLXdpZHRoLGluaXRpYWwtc2NhbGU9MSI+CjxtZXRhIG5hbWU9InRoZW1lLWNvbG9yIiBjb250ZW50PSIjMDgwODA4Ij48dGl0bGU+R8OcTkVZIFRPT0w8L3RpdGxlPgo8c3R5bGU+Cjpyb290e2NvbG9yLXNjaGVtZTpkYXJrOy0tYmc6IzA4MDgwODstLXBhbmVsOiMxMTE7LS1saW5lOiMyOTI5Mjk7LS1tdXRlZDojOTI5MjkyOy0td2hpdGU6I2YxZjFmMX0KKntib3gtc2l6aW5nOmJvcmRlci1ib3h9Ym9keXttYXJnaW46MDtiYWNrZ3JvdW5kOnJhZGlhbC1ncmFkaWVudChlbGxpcHNlIGF0IDUwJSA1JSwjMjAyMDIwIDAsIzBiMGIwYiAzOCUsIzA3MDcwNyA3NSUpO2NvbG9yOnZhcigtLXdoaXRlKTtmb250OjE0cHgvMS40NSBJbnRlcix1aS1zYW5zLXNlcmlmLHN5c3RlbS11aSwtYXBwbGUtc3lzdGVtLFNlZ29lIFVJLHNhbnMtc2VyaWY7bWluLWhlaWdodDoxMDB2aH0KYnV0dG9uLGlucHV0LHRleHRhcmVhLHNlbGVjdHtmb250OmluaGVyaXR9YnV0dG9ue2N1cnNvcjpwb2ludGVyfS50b3BiYXJ7aGVpZ2h0OjY0cHg7ZGlzcGxheTpmbGV4O2FsaWduLWl0ZW1zOmNlbnRlcjtqdXN0aWZ5LWNvbnRlbnQ6c3BhY2UtYmV0d2VlbjtwYWRkaW5nOjAgMThweDtib3JkZXItYm90dG9tOjFweCBzb2xpZCAjMjAyMDIwO2JhY2tncm91bmQ6IzA4MDgwOGU2O3Bvc2l0aW9uOnN0aWNreTt0b3A6MDt6LWluZGV4OjU7YmFja2Ryb3AtZmlsdGVyOmJsdXIoMTRweCl9Ci5pY29uYnRue3dpZHRoOjM4cHg7aGVpZ2h0OjM4cHg7Ym9yZGVyOjFweCBzb2xpZCB2YXIoLS1saW5lKTtib3JkZXItcmFkaXVzOjExcHg7YmFja2dyb3VuZDojMTIxMjEyO2NvbG9yOiNkZGQ7Zm9udC1zaXplOjE5cHh9LmJyYW5ke2xldHRlci1zcGFjaW5nOi4yZW07Zm9udC1zaXplOjEycHg7Y29sb3I6I2JiYjtmb250LXdlaWdodDo3MDB9LnN0YXR1c3tmb250LXNpemU6MTBweDtjb2xvcjojYWFhO2JvcmRlcjoxcHggc29saWQgIzMwMzAzMDtib3JkZXItcmFkaXVzOjMwcHg7cGFkZGluZzo1cHggOXB4fQptYWlue21heC13aWR0aDoxMDgwcHg7bWFyZ2luOmF1dG87cGFkZGluZzoyMHB4IDE2cHggNzBweH0uaG9tZXttaW4taGVpZ2h0OmNhbGMoMTAwdmggLSAxMzBweCk7ZGlzcGxheTpncmlkO3BsYWNlLWl0ZW1zOmNlbnRlcjt0ZXh0LWFsaWduOmNlbnRlcn0uaGVyb3ttYXgtd2lkdGg6NjIwcHh9Lm1hcmt7d2lkdGg6bWluKDc2dncsMzYwcHgpO21hcmdpbjowIGF1dG8gMThweDtmaWx0ZXI6ZHJvcC1zaGFkb3coMCAxNXB4IDI4cHggIzAwMCl9Lmhlcm8gaDF7Zm9udC1mYW1pbHk6R2VvcmdpYSxzZXJpZjtsZXR0ZXItc3BhY2luZzouMjRlbTtmb250LXNpemU6Y2xhbXAoMjRweCw1dncsMzhweCk7bWFyZ2luOjA7Y29sb3I6I2Q4ZDhkODt0ZXh0LXNoYWRvdzowIDJweCAwICM1NTUsMCA4cHggMjBweCAjMDAwfS5oZXJvIHB7Y29sb3I6Izc3NztsZXR0ZXItc3BhY2luZzouMjhlbTtmb250LXNpemU6MTBweDttYXJnaW4tdG9wOjExcHh9Ci5kcmF3ZXJTaGFkZXtwb3NpdGlvbjpmaXhlZDtpbnNldDowO2JhY2tncm91bmQ6IzAwMDk7ei1pbmRleDo4O29wYWNpdHk6MDtwb2ludGVyLWV2ZW50czpub25lO3RyYW5zaXRpb246LjIyc30uZHJhd2Vye3Bvc2l0aW9uOmZpeGVkO3otaW5kZXg6OTtsZWZ0OjA7dG9wOjA7Ym90dG9tOjA7d2lkdGg6bWluKDMwMHB4LDgydncpO3BhZGRpbmc6MjJweCAxNnB4O2JhY2tncm91bmQ6IzBlMGUwZTtib3JkZXItcmlnaHQ6MXB4IHNvbGlkICMzMzM7dHJhbnNmb3JtOnRyYW5zbGF0ZVgoLTEwNSUpO3RyYW5zaXRpb246LjI1c30uZHJhd2VyLm9wZW57dHJhbnNmb3JtOnRyYW5zbGF0ZVgoMCl9LmRyYXdlclNoYWRlLm9wZW57b3BhY2l0eToxO3BvaW50ZXItZXZlbnRzOmF1dG99LmRyYXdlcmhlYWR7ZGlzcGxheTpmbGV4O2p1c3RpZnktY29udGVudDpzcGFjZS1iZXR3ZWVuO2FsaWduLWl0ZW1zOmNlbnRlcjttYXJnaW4tYm90dG9tOjI0cHh9LmRyYXdlciBoMntmb250OjcwMCAxM3B4IHN5c3RlbS11aTtsZXR0ZXItc3BhY2luZzouMmVtO21hcmdpbjowfS5uYXZidG57ZGlzcGxheTpmbGV4O2FsaWduLWl0ZW1zOmNlbnRlcjtnYXA6MTFweDt3aWR0aDoxMDAlO3RleHQtYWxpZ246bGVmdDtwYWRkaW5nOjEycHggMTNweDtib3JkZXI6MXB4IHNvbGlkIHRyYW5zcGFyZW50O2JvcmRlci1yYWRpdXM6MTFweDtiYWNrZ3JvdW5kOnRyYW5zcGFyZW50O2NvbG9yOiNiYmI7bWFyZ2luOjRweCAwfS5uYXZidG46aG92ZXIsLm5hdmJ0bi5hY3RpdmV7YmFja2dyb3VuZDojMTkxOTE5O2JvcmRlci1jb2xvcjojMzMzO2NvbG9yOiNmZmZ9Lm5hdmljb3t3aWR0aDoyNHB4O3RleHQtYWxpZ246Y2VudGVyO2NvbG9yOiNkZGR9Ci5wYWdlaGVhZHtkaXNwbGF5OmZsZXg7YWxpZ24taXRlbXM6Y2VudGVyO2p1c3RpZnktY29udGVudDpzcGFjZS1iZXR3ZWVuO2dhcDoxMnB4O21hcmdpbjo4cHggMCAxOHB4O2ZsZXgtd3JhcDp3cmFwfS5leWVicm93e2NvbG9yOiM4ODg7bGV0dGVyLXNwYWNpbmc6LjE4ZW07Zm9udC1zaXplOjEwcHg7dGV4dC10cmFuc2Zvcm06dXBwZXJjYXNlfS5wYWdlaGVhZCBoMXttYXJnaW46M3B4IDAgMDtmb250LXNpemU6Y2xhbXAoMjJweCw0dncsMzBweCk7bGV0dGVyLXNwYWNpbmc6LS4wM2VtfS5sYXlvdXR7ZGlzcGxheTpncmlkO2dyaWQtdGVtcGxhdGUtY29sdW1uczoxZnIgMWZyO2dhcDoxNHB4fS5jYXJke2JhY2tncm91bmQ6bGluZWFyLWdyYWRpZW50KDE0NWRlZywjMTUxNTE1LCMwZTBlMGUpO2JvcmRlcjoxcHggc29saWQgIzI5MjkyOTtib3JkZXItcmFkaXVzOjE1cHg7cGFkZGluZzoxNnB4O2JveC1zaGFkb3c6MCAxMnB4IDI4cHggIzAwMDN9LmNhcmQuZnVsbHtncmlkLWNvbHVtbjoxLy0xfS5jYXJkIGgze2ZvbnQtc2l6ZToxNHB4O21hcmdpbjowIDAgNHB4fS5zdWJ7Zm9udC1zaXplOjEycHg7Y29sb3I6Izg1ODU4NTttYXJnaW46MCAwIDEycHh9LmZpZWxke2Rpc3BsYXk6ZmxleDtmbGV4LWRpcmVjdGlvbjpjb2x1bW47Z2FwOjZweDttYXJnaW46MTBweCAwfS5maWVsZCBsYWJlbHtmb250LXNpemU6MTJweDtjb2xvcjojYWFhfS5maWVsZCBpbnB1dCwuZmllbGQgdGV4dGFyZWEsLmZpZWxkIHNlbGVjdHt3aWR0aDoxMDAlO2JvcmRlcjoxcHggc29saWQgIzMwMzAzMDtib3JkZXItcmFkaXVzOjEwcHg7YmFja2dyb3VuZDojMDkwOTA5O2NvbG9yOiNlZWU7cGFkZGluZzoxMHB4IDEycHg7b3V0bGluZTpub25lfS5maWVsZCBpbnB1dDpmb2N1cywuZmllbGQgdGV4dGFyZWE6Zm9jdXMsLmZpZWxkIHNlbGVjdDpmb2N1c3tib3JkZXItY29sb3I6Izc3N30uZmllbGQgdGV4dGFyZWF7bWluLWhlaWdodDo5MnB4O3Jlc2l6ZTp2ZXJ0aWNhbH0KLnJvd3tkaXNwbGF5OmZsZXg7Z2FwOjhweDthbGlnbi1pdGVtczpjZW50ZXI7ZmxleC13cmFwOndyYXB9LnJvdz4qe2ZsZXg6MSAxIDEzMHB4fS5idG57Ym9yZGVyOjFweCBzb2xpZCAjNDQ0O2JhY2tncm91bmQ6bGluZWFyLWdyYWRpZW50KCNkZWRlZGUsIzk5OSk7Y29sb3I6IzA5MDkwOTtmb250LXdlaWdodDo3MDA7cGFkZGluZzo5cHggMTNweDtib3JkZXItcmFkaXVzOjEwcHg7Zm9udC1zaXplOjEzcHg7d2hpdGUtc3BhY2U6bm93cmFwfS5idG4uc2Vjb25kYXJ5e2JhY2tncm91bmQ6IzE3MTcxNztjb2xvcjojZGRkO2JvcmRlci1jb2xvcjojMzQzNDM0fS5idG4uc21hbGx7cGFkZGluZzo3cHggMTBweDtmb250LXNpemU6MTJweH0uYnRuOmRpc2FibGVke29wYWNpdHk6LjQ1O2N1cnNvcjpub3QtYWxsb3dlZH0KLmxpc3R7ZGlzcGxheTpncmlkO2dhcDo4cHg7bWFyZ2luLXRvcDoxMHB4fS5pdGVte2Rpc3BsYXk6ZmxleDthbGlnbi1pdGVtczpjZW50ZXI7anVzdGlmeS1jb250ZW50OnNwYWNlLWJldHdlZW47Z2FwOjEwcHg7cGFkZGluZzoxMHB4IDEycHg7Ym9yZGVyOjFweCBzb2xpZCAjMjkyOTI5O2JhY2tncm91bmQ6IzBiMGIwYjtib3JkZXItcmFkaXVzOjExcHh9Lml0ZW0gc3Ryb25ne2ZvbnQtc2l6ZToxM3B4O2Rpc3BsYXk6YmxvY2t9Lml0ZW0gc21hbGx7ZGlzcGxheTpibG9jaztjb2xvcjojODg4O2ZvbnQtc2l6ZToxMXB4O21hcmdpbi10b3A6MnB4fS5lbXB0eXtib3JkZXI6MXB4IGRhc2hlZCAjMzQzNDM0O2JvcmRlci1yYWRpdXM6MTFweDtwYWRkaW5nOjE0cHg7Y29sb3I6Izc3Nzt0ZXh0LWFsaWduOmNlbnRlcjtmb250LXNpemU6MTJweH0ubm90aWNle3BhZGRpbmc6MTBweCAxMnB4O2JvcmRlcjoxcHggc29saWQgIzM0MzQzNDtib3JkZXItcmFkaXVzOjEwcHg7Y29sb3I6IzljOWM5YztiYWNrZ3JvdW5kOiMxMDEwMTA7Zm9udC1zaXplOjEycHh9LnRhZ3tmb250LXNpemU6MTBweDtjb2xvcjojYmJiO2JvcmRlcjoxcHggc29saWQgIzMzMztib3JkZXItcmFkaXVzOjIwcHg7cGFkZGluZzo0cHggOXB4fQouYm90Y2FyZHtkaXNwbGF5OmZsZXg7YWxpZ24taXRlbXM6Y2VudGVyO2p1c3RpZnktY29udGVudDpzcGFjZS1iZXR3ZWVuO2dhcDoxMHB4O3BhZGRpbmc6MTJweDtib3JkZXI6MXB4IHNvbGlkICMzMDMwMzA7YmFja2dyb3VuZDojMTAxMDEwO2JvcmRlci1yYWRpdXM6MTJweDtmbGV4LXdyYXA6d3JhcH0uYm90Y2FyZCAubWV0YXttaW4td2lkdGg6MDtmbGV4OjEgMSAyMjBweH0uYm90Y2FyZCBzdHJvbmd7Zm9udC1zaXplOjEzcHg7ZGlzcGxheTpibG9jazt3b3JkLWJyZWFrOmJyZWFrLXdvcmR9LmJvdGNhcmQgcHttYXJnaW46M3B4IDAgMDtjb2xvcjojODg4O2ZvbnQtc2l6ZToxMXB4O3dvcmQtYnJlYWs6YnJlYWstd29yZH0uYm90YWN0aW9uc3tkaXNwbGF5OmZsZXg7Z2FwOjdweDtmbGV4LXdyYXA6d3JhcH0KLmRvdHtkaXNwbGF5OmlubGluZS1ibG9jazt3aWR0aDo3cHg7aGVpZ2h0OjdweDtib3JkZXItcmFkaXVzOjUwJTtiYWNrZ3JvdW5kOiM3Nzc7bWFyZ2luLXJpZ2h0OjZweH0uZG90Lm9ue2JhY2tncm91bmQ6I2I5ZDRiZDtib3gtc2hhZG93OjAgMCA5cHggIzdiOWY4MH0KLnFyQm94e21hcmdpbi10b3A6MTBweDtwYWRkaW5nOjE0cHg7Ym9yZGVyOjFweCBzb2xpZCAjM2EzYTNhO2JhY2tncm91bmQ6IzBjMGMwYztib3JkZXItcmFkaXVzOjEycHg7dGV4dC1hbGlnbjpjZW50ZXJ9LmhpZGRlbntkaXNwbGF5Om5vbmUhaW1wb3J0YW50fS5mb290e2NvbG9yOiM1NTU7dGV4dC1hbGlnbjpjZW50ZXI7Zm9udC1zaXplOjExcHg7bWFyZ2luLXRvcDoyOHB4fQouYWxlcnRCb3h7cGFkZGluZzoxMHB4IDEycHg7Ym9yZGVyOjFweCBzb2xpZCAjNTUzMzMzO2JhY2tncm91bmQ6IzFhMGQwZDtjb2xvcjojZjBiMGIwO2JvcmRlci1yYWRpdXM6MTBweDtmb250LXNpemU6MTJweDttYXJnaW4tdG9wOjhweH0KLm9rQm94e3BhZGRpbmc6MTBweCAxMnB4O2JvcmRlcjoxcHggc29saWQgIzM0NTIzODtiYWNrZ3JvdW5kOiMwZDE4MGY7Y29sb3I6I2JkZTNjMjtib3JkZXItcmFkaXVzOjEwcHg7Zm9udC1zaXplOjEycHg7bWFyZ2luLXRvcDo4cHh9CkBtZWRpYShtYXgtd2lkdGg6NzIwcHgpey5sYXlvdXR7Z3JpZC10ZW1wbGF0ZS1jb2x1bW5zOjFmcn0uY2FyZC5mdWxse2dyaWQtY29sdW1uOmF1dG99LnRvcGJhcntwYWRkaW5nOjAgMTRweH1tYWlue3BhZGRpbmc6MTZweCAxMnB4IDYwcHh9LmNhcmR7cGFkZGluZzoxNHB4fX0KPC9zdHlsZT48L2hlYWQ+Cjxib2R5Pgo8aGVhZGVyIGNsYXNzPSJ0b3BiYXIiPjxidXR0b24gY2xhc3M9Imljb25idG4iIGlkPSJtZW51QnRuIiBhcmlhLWxhYmVsPSJEYXNoYm9hcmQgbWVuw7xzw7xuw7wgYcOnIj7imLA8L2J1dHRvbj48ZGl2IGNsYXNzPSJicmFuZCI+R8OcTkVZIFRPT0w8L2Rpdj48ZGl2IGNsYXNzPSJzdGF0dXMiIGlkPSJsaXZlQmFkZ2UiPktBTElDSSBPVFVSVU0gwrcgQUtUxLBGPC9kaXY+PC9oZWFkZXI+CjxkaXYgY2xhc3M9ImRyYXdlclNoYWRlIiBpZD0ic2hhZGUiPjwvZGl2Pjxhc2lkZSBjbGFzcz0iZHJhd2VyIiBpZD0iZHJhd2VyIj48ZGl2IGNsYXNzPSJkcmF3ZXJoZWFkIj48aDI+REFTSEJPQVJEPC9oMj48YnV0dG9uIGNsYXNzPSJpY29uYnRuIiBpZD0iY2xvc2VCdG4iIGFyaWEtbGFiZWw9Ik1lbsO8ecO8IGthcGF0Ij7DlzwvYnV0dG9uPjwvZGl2Pgo8YnV0dG9uIGNsYXNzPSJuYXZidG4iIGRhdGEtcGFnZT0iZGlzY29yZCI+PHNwYW4gY2xhc3M9Im5hdmljbyI+4peIPC9zcGFuPiBEaXNjb3JkIFRvb2w8L2J1dHRvbj4KPGJ1dHRvbiBjbGFzcz0ibmF2YnRuIiBkYXRhLXBhZ2U9IndoYXRzYXBwIj48c3BhbiBjbGFzcz0ibmF2aWNvIj7il4k8L3NwYW4+IFdoYXRzQXBwIFRvb2w8L2J1dHRvbj4KPGJ1dHRvbiBjbGFzcz0ibmF2YnRuIiBkYXRhLXBhZ2U9InRlbGVncmFtIj48c3BhbiBjbGFzcz0ibmF2aWNvIj7inqQ8L3NwYW4+IFRlbGVncmFtIFRvb2w8L2J1dHRvbj4KPC9hc2lkZT4KPG1haW4+CjxzZWN0aW9uIGNsYXNzPSJob21lIiBpZD0iaG9tZSI+PGRpdiBjbGFzcz0iaGVybyI+CjxzdmcgY2xhc3M9Im1hcmsiIHZpZXdCb3g9IjAgMCA0MjAgMzAwIiByb2xlPSJpbWciIGFyaWEtbGFiZWw9IkdUIG1ldGFsIGFtYmxlbWkiPgo8ZGVmcz48bGluZWFyR3JhZGllbnQgaWQ9Im1ldGFsIiB4MT0iMCIgeTE9IjAiIHgyPSIxIiB5Mj0iMSI+PHN0b3Agc3RvcC1jb2xvcj0iIzU1NSIvPjxzdG9wIG9mZnNldD0iLjIyIiBzdG9wLWNvbG9yPSIjZjVmNWY1Ii8+PHN0b3Agb2Zmc2V0PSIuNDgiIHN0b3AtY29sb3I9IiM3NzciLz48c3RvcCBvZmZzZXQ9Ii43IiBzdG9wLWNvbG9yPSIjZWVlIi8+PHN0b3Agb2Zmc2V0PSIxIiBzdG9wLWNvbG9yPSIjNDQ0Ii8+PC9saW5lYXJHcmFkaWVudD48L2RlZnM+CjxlbGxpcHNlIGN4PSIyMTAiIGN5PSIxNjQiIHJ4PSIxNTAiIHJ5PSIxMTIiIGZpbGw9Im5vbmUiIHN0cm9rZT0iIzc3NyIgc3Ryb2tlLXdpZHRoPSIzIiBvcGFjaXR5PSIuNiIvPjxlbGxpcHNlIGN4PSIyMTAiIGN5PSIxNjQiIHJ4PSIxMzkiIHJ5PSIxMDIiIGZpbGw9Im5vbmUiIHN0cm9rZT0idXJsKCNtZXRhbCkiIHN0cm9rZS13aWR0aD0iMiIvPgo8cGF0aCBkPSJNMTQ1IDc1IEwxNTggMjggTDE4NSA2MiBMMjEwIDEyIEwyMzUgNjIgTDI2MiAyOCBMMjc1IDc1IEwyNTIgNjcgTDIzNSA4OCBMMjEwIDcyIEwxODUgODggTDE2OCA2N1oiIGZpbGw9InVybCgjbWV0YWwpIiBzdHJva2U9IiNlZWUiIHN0cm9rZS13aWR0aD0iMiIvPgo8cGF0aCBkPSJNOTIgMjIyIEwzMjggMjIyIEwzMDUgMjQ0IEwxMTUgMjQ0WiIgZmlsbD0idXJsKCNtZXRhbCkiIG9wYWNpdHk9Ii45Ii8+Cjx0ZXh0IHg9IjIxMCIgeT0iMTkwIiB0ZXh0LWFuY2hvcj0ibWlkZGxlIiBmb250LWZhbWlseT0iR2VvcmdpYSxzZXJpZiIgZm9udC1zaXplPSIxMjYiIGZvbnQtd2VpZ2h0PSJib2xkIiBsZXR0ZXItc3BhY2luZz0iLTEzIiBmaWxsPSJ1cmwoI21ldGFsKSIgc3Ryb2tlPSIjZjRmNGY0IiBzdHJva2Utd2lkdGg9IjEuMiI+R1Q8L3RleHQ+CjxwYXRoIGQ9Ik02OCAyNjMgSDM1MiBNOTAgMjcwIEgzMzAiIHN0cm9rZT0idXJsKCNtZXRhbCkiIHN0cm9rZS13aWR0aD0iMiIvPjxwYXRoIGQ9Ik0yMTAgMjU0IGwxMCAxMCAtMTAgMTAgLTEwLTEwWiIgZmlsbD0idXJsKCNtZXRhbCkiLz4KPC9zdmc+CjxoMT5Hw5xORVkgVE9PTDwvaDE+PHA+UFJFQ0lTSU9OIOKAoiBDT05UUk9MIOKAoiBNQU5BR0VNRU5UPC9wPjwvZGl2Pjwvc2VjdGlvbj4KPHNlY3Rpb24gaWQ9IndvcmtzcGFjZSIgY2xhc3M9ImhpZGRlbiI+PGRpdiBjbGFzcz0icGFnZWhlYWQiPjxkaXY+PGRpdiBjbGFzcz0iZXllYnJvdyIgaWQ9ImV5ZWJyb3ciPlBMQVRGT1JNIENPTlRST0w8L2Rpdj48aDEgaWQ9InBhZ2VUaXRsZSI+RGlzY29yZCBUb29sPC9oMT48L2Rpdj48c3BhbiBjbGFzcz0idGFnIj5LQUxJQ0kgT1RVUlVNIMK3IFNPTlNVWiBEw5ZOR8OcPC9zcGFuPjwvZGl2Pgo8ZGl2IGNsYXNzPSJsYXlvdXQiPgo8ZGl2IGNsYXNzPSJjYXJkIj48aDMgaWQ9ImFjY291bnRUaXRsZSI+SGVzYXAgZ2lyacWfaTwvaDM+PHAgY2xhc3M9InN1YiIgaWQ9ImFjY291bnREZXNjIj5LYWzEsWPEsSBvdHVydW0gaWxlIGRvxJ9ydWRhbiBnaXJpxZ8geWFwxLFuLjwvcD4KPGRpdiBpZD0iYWNjb3VudEZpZWxkcyI+PC9kaXY+PGRpdiBpZD0iZmVlZGJhY2tCb3giPjwvZGl2PjxkaXYgY2xhc3M9Imxpc3QiIGlkPSJhY2NvdW50cyI+PGRpdiBjbGFzcz0iZW1wdHkiPkhlbsO8eiBoZXNhcCBnaXJpxZ9pIHlhcMSxbG1hZMSxLjwvZGl2PjwvZGl2Pgo8L2Rpdj4KPGRpdiBjbGFzcz0iY2FyZCI+PGgzPkfDtnJldiBiYcWfbGF0bWE8L2gzPjxwIGNsYXNzPSJzdWIiPlNlw6dpbGkgaGVzYXAsIHN1bnVjdS9ncnVwIHZlIGthbmFsL2hlZGVmIGlsZSBkw7ZuZ8O8IGJhxZ9sYXTEsW4uPC9wPgo8ZGl2IGNsYXNzPSJmaWVsZCI+PGxhYmVsPkt1bGxhbsSxbGFjYWsgaGVzYXA8L2xhYmVsPjxzZWxlY3QgaWQ9ImFjY291bnRTZWxlY3QiPjwvc2VsZWN0PjwvZGl2Pgo8ZGl2IGlkPSJwbGF0Zm9ybUV4dHJhVGFza0ZpZWxkcyI+PC9kaXY+CjxkaXYgY2xhc3M9ImZpZWxkIj48bGFiZWw+TWVzYWogYXJhbMSxxJ/EsSAoc2FuaXllKTwvbGFiZWw+PGlucHV0IGlkPSJkZWxheSIgdHlwZT0ibnVtYmVyIiBtaW49IjIiIHZhbHVlPSIxMCI+PC9kaXY+CjxkaXYgY2xhc3M9ImZpZWxkIj48bGFiZWw+TWVzYWpsYXIgKGhlciBzYXTEsXIgYXlyxLEgbWVzYWopPC9sYWJlbD48dGV4dGFyZWEgaWQ9Im1lc3NhZ2VzIiBwbGFjZWhvbGRlcj0iMS4gbWVzYWogc2F0xLFyxLEmIzEwOzIuIG1lc2FqIHNhdMSxcsSxIj48L3RleHRhcmVhPjwvZGl2Pgo8ZGl2IGNsYXNzPSJmaWVsZCI+PGxhYmVsPkhlZGVmIC8gZ3J1cCAvIGthbmFsIC8gbnVtYXJhPC9sYWJlbD48aW5wdXQgaWQ9InRhcmdldCIgcGxhY2Vob2xkZXI9Ik90b21hdGlrIHNlw6dpbGlyIHZleWEgbWFudWVsIGdpcmluIj48L2Rpdj4KPGRpdiBjbGFzcz0icm93IiBzdHlsZT0ibWFyZ2luLXRvcDoxMnB4Ij48YnV0dG9uIGNsYXNzPSJidG4gc2Vjb25kYXJ5IiBpZD0iY3JlYXRlUGF1c2VkVGFzayI+QmVrbGVtZWRlPC9idXR0b24+PGJ1dHRvbiBjbGFzcz0iYnRuIiBpZD0iY3JlYXRlVGFzayI+QmHFn2xhdDwvYnV0dG9uPjwvZGl2Pgo8ZGl2IGNsYXNzPSJub3RpY2UiIHN0eWxlPSJtYXJnaW4tdG9wOjEwcHgiPk90dXJ1bWxhciB2ZSBnw7ZyZXZsZXIga2FsxLFjxLEgb2xhcmFrIHNha2xhbsSxci4gRHVyZHVyIGRlZGnEn2luaXpkZSBkw7ZuZ8O8IHZlIHNlcyBrYW5hbMSxIGJhxJ9sYW50xLFzxLEgYW7EsW5kYSBrZXNpbiBkdXJ1ci48L2Rpdj4KPC9kaXY+CjxkaXYgY2xhc3M9ImNhcmQgZnVsbCI+PGgzPllhecSxbiB2ZSBzZXMgZ8O2cmV2bGVyaTwvaDM+PHAgY2xhc3M9InN1YiI+QWt0aWYgdmUgYmVrbGV5ZW4gbWVzYWovc2VzIGfDtnJldmxlcmluaSB5w7ZuZXRpbi48L3A+PGRpdiBjbGFzcz0ibGlzdCIgaWQ9InRhc2tzIj48ZGl2IGNsYXNzPSJlbXB0eSI+SGVuw7x6IGfDtnJldiBvbHXFn3R1cnVsbWFkxLEuPC9kaXY+PC9kaXY+PC9kaXY+CjwvZGl2Pjwvc2VjdGlvbj4KPGRpdiBjbGFzcz0iZm9vdCI+R8OcTkVZIFRPT0wgwrcgQ09OVFJPTCBDRU5URVI8L2Rpdj4KPC9tYWluPgo8c2NyaXB0Pgpjb25zdCAkPXM9PmRvY3VtZW50LnF1ZXJ5U2VsZWN0b3IocyksICQkPXM9PlsuLi5kb2N1bWVudC5xdWVyeVNlbGVjdG9yQWxsKHMpXTsKY29uc3Qgc3RhdGU9e3BhZ2U6bnVsbCxhY2NvdW50czp7ZGlzY29yZDpbXSx3aGF0c2FwcDpbXSx0ZWxlZ3JhbTpbXX0sdGFza3M6W10sdm9pY2VTZXNzaW9uczpbXSx3YVN0YXR1c0J5S2V5Ont9LGJ1c3k6ZmFsc2Usc2VsZWN0ZWRHdWlsZElkOiIiLHNlbGVjdGVkQ2hhbm5lbElkOiIiLHNlbGVjdGVkV2FHcm91cElkOiIifTsKY29uc3QgbGFiZWxzPXtkaXNjb3JkOiJEaXNjb3JkIFRvb2wiLHdoYXRzYXBwOiJXaGF0c0FwcCBUb29sIix0ZWxlZ3JhbToiVGVsZWdyYW0gVG9vbCJ9OwoKZnVuY3Rpb24gc2hvd0ZlZWRiYWNrKG1zZyxpc0Vycm9yKXsKICBjb25zdCBlbD0kKCIjZmVlZGJhY2tCb3giKTsKICBpZighZWwpcmV0dXJuOwogIGlmKCFtc2cpe2VsLmlubmVySFRNTD0iIjtyZXR1cm47fQogIGNvbnN0IGNscz1pc0Vycm9yPyJhbGVydEJveCI6Im9rQm94IjsKICBlbC5pbm5lckhUTUw9JzxkaXYgY2xhc3M9IicrY2xzKyciPicrbXNnKyc8L2Rpdj4nOwp9CgpmdW5jdGlvbiBmbXRBY2NvdW50TGFiZWwoYSl7CiAgY29uc3QgZ0NvdW50PUFycmF5LmlzQXJyYXkoYS5ndWlsZHMpP2EuZ3VpbGRzLmxlbmd0aDooQXJyYXkuaXNBcnJheShhLmdyb3Vwcyk/YS5ncm91cHMubGVuZ3RoOjApOwogIGNvbnN0IGV4dHJhPWdDb3VudD8iIFsiK2dDb3VudCsiIGthecSxdF0iOiIiOwogIGNvbnN0IHBob25lVGFnPWEucGhvbmUmJmEucGhvbmUhPT1hLm5hbWU/IiAoIithLnBob25lKyIpIjoiIjsKICByZXR1cm4gYS5uYW1lK3Bob25lVGFnK2V4dHJhKyIgwrcgIisoYS5jb25uZWN0ZWQ/IkJhxJ9sxLEiOiJRUiBCZWtsZW5peW9yIik7Cn0KCmFzeW5jIGZ1bmN0aW9uIHN5bmNTdGF0ZSgpewogIGlmKHN0YXRlLmJ1c3kpcmV0dXJuOwogIHRyeXsKICAgIGNvbnN0IHI9YXdhaXQgZmV0Y2goIi9hcGkvc3RhdGUiKTsKICAgIGlmKCFyLm9rKXJldHVybjsKICAgIGNvbnN0IGQ9YXdhaXQgci5qc29uKCk7CiAgICBzdGF0ZS5hY2NvdW50cz1kLmFjY291bnRzfHxzdGF0ZS5hY2NvdW50czsKICAgIHN0YXRlLnRhc2tzPWQudGFza3N8fFtdOwogICAgc3RhdGUudm9pY2VTZXNzaW9ucz1kLnZvaWNlU2Vzc2lvbnN8fFtdOwogICAgc3RhdGUud2FTdGF0dXNCeUtleT1kLndhU3RhdHVzQnlLZXl8fHN0YXRlLndhU3RhdHVzQnlLZXl8fHt9OwogICAgaWYoc3RhdGUucGFnZSl7cmVuZGVyQWNjb3VudHMoKTtyZW5kZXJBY2NvdW50U2VsZWN0KCk7cmVuZGVyUGxhdGZvcm1UYXNrRmllbGRzKCk7cmVuZGVyVGFza3MoKTtpZihzdGF0ZS5wYWdlPT09IndoYXRzYXBwIilyZW5kZXJRckJveCgpfQogIH1jYXRjaChfZSl7fQp9CgpmdW5jdGlvbiBvcGVuRHJhd2VyKHYpeyQoIiNkcmF3ZXIiKS5jbGFzc0xpc3QudG9nZ2xlKCJvcGVuIix2KTskKCIjc2hhZGUiKS5jbGFzc0xpc3QudG9nZ2xlKCJvcGVuIix2KX0KJCgiI21lbnVCdG4iKS5vbmNsaWNrPSgpPT5vcGVuRHJhd2VyKHRydWUpOyQoIiNjbG9zZUJ0biIpLm9uY2xpY2s9KCk9Pm9wZW5EcmF3ZXIoZmFsc2UpOyQoIiNzaGFkZSIpLm9uY2xpY2s9KCk9Pm9wZW5EcmF3ZXIoZmFsc2UpOwoKZnVuY3Rpb24gc2hvd1BhZ2UocGFnZSl7CiAgc3RhdGUucGFnZT1wYWdlOwogIHNob3dGZWVkYmFjaygiIik7CiAgJCgiI2hvbWUiKS5jbGFzc0xpc3QuYWRkKCJoaWRkZW4iKTsKICAkKCIjd29ya3NwYWNlIikuY2xhc3NMaXN0LnJlbW92ZSgiaGlkZGVuIik7CiAgJCgiI3BhZ2VUaXRsZSIpLnRleHRDb250ZW50PWxhYmVsc1twYWdlXTsKICAkKCIjZXllYnJvdyIpLnRleHRDb250ZW50PSJQTEFURk9STSBDT05UUk9MIjsKICAkJCgiLm5hdmJ0biIpLmZvckVhY2goYj0+Yi5jbGFzc0xpc3QudG9nZ2xlKCJhY3RpdmUiLGIuZGF0YXNldC5wYWdlPT09cGFnZSkpOwogIG9wZW5EcmF3ZXIoZmFsc2UpOwogIHJlbmRlckZpZWxkcygpO3JlbmRlckFjY291bnRzKCk7cmVuZGVyQWNjb3VudFNlbGVjdCgpO3JlbmRlclBsYXRmb3JtVGFza0ZpZWxkcygpO3JlbmRlclRhc2tzKCk7CiAgaWYocGFnZT09PSJ3aGF0c2FwcCIpcmVuZGVyUXJCb3goKTsKfQokJCgiLm5hdmJ0biIpLmZvckVhY2goYj0+Yi5vbmNsaWNrPSgpPT5zaG93UGFnZShiLmRhdGFzZXQucGFnZSkpOwoKZnVuY3Rpb24gZ2V0Q3VycmVudEFjY291bnQoKXsKICBjb25zdCBhcnI9c3RhdGUuYWNjb3VudHNbc3RhdGUucGFnZV18fFtdOwogIGNvbnN0IHNlbElkPSQoIiNhY2NvdW50U2VsZWN0Iik/LnZhbHVlOwogIHJldHVybiBhcnIuZmluZChhPT5TdHJpbmcoYS5pZCk9PT1TdHJpbmcoc2VsSWQpKXx8YXJyWzBdfHxudWxsOwp9CgpmdW5jdGlvbiBnZXRXYVNlc3Npb25LZXkoKXsKICBjb25zdCBhY2M9Z2V0Q3VycmVudEFjY291bnQoKTsKICBjb25zdCByYXdOYW1lPSQoIiNuZXdOYW1lIik/LnZhbHVlLnRyaW0oKXx8IiI7CiAgaWYoYWNjPy5zZXNzaW9uS2V5KXJldHVybiBhY2Muc2Vzc2lvbktleTsKICBpZihyYXdOYW1lKXJldHVybiByYXdOYW1lLnRvTG93ZXJDYXNlKCkucmVwbGFjZSgvW15hLXowLTlfLV0vZywiXyIpOwogIHJldHVybiAiZGVmYXVsdF93YSI7Cn0KCmZ1bmN0aW9uIHJlbmRlclFyQm94KCl7CiAgY29uc3QgYm94PSQoIiNxckJveCIpOwogIGlmKCFib3gpcmV0dXJuOwogIGNvbnN0IGtleT1nZXRXYVNlc3Npb25LZXkoKTsKICBjb25zdCBzdD0oc3RhdGUud2FTdGF0dXNCeUtleSYmc3RhdGUud2FTdGF0dXNCeUtleVtrZXldKXx8bnVsbDsKICBpZighc3QpewogICAgYm94LmlubmVySFRNTD0nPGRpdiBjbGFzcz0iZW1wdHkiPiJRUiBLb2QgT2x1xZ90dXIiIGJ1dG9udW5hIGJhc8SxbjsgZWtyYW5kYWtpIFFSIGtvZHUgV2hhdHNBcHAgPiBCYcSfbMSxIENpaGF6bGFyIGlsZSBva3V0dW4uPC9kaXY+JzsKICAgIHJldHVybjsKICB9CiAgY29uc3QgaW1nSHRtbD1zdC5xckRhdGFVcmwKICAgID8gJzxkaXYgc3R5bGU9Im1hcmdpbjoxMHB4IDAiPjxpbWcgc3JjPSInK3N0LnFyRGF0YVVybCsnIiBhbHQ9IldoYXRzQXBwIFFSIEtvZCIgc3R5bGU9IndpZHRoOjIyMHB4O2hlaWdodDoyMjBweDtib3JkZXItcmFkaXVzOjEycHg7YmFja2dyb3VuZDojZmZmO3BhZGRpbmc6OHB4Ij48L2Rpdj4nCiAgICA6ICIiOwogIGNvbnN0IGVyckh0bWw9c3QubGFzdEVycm9yPyc8c21hbGwgc3R5bGU9ImNvbG9yOiNkODg7ZGlzcGxheTpibG9jazttYXJnaW4tdG9wOjRweCI+JytzdC5sYXN0RXJyb3IrJzwvc21hbGw+JzoiIjsKICBjb25zdCB0aW1lUGFydD1zdC51cGRhdGVkQXQ/IiDCtyAiK3N0LnVwZGF0ZWRBdDoiIjsKICBib3guaW5uZXJIVE1MPSc8ZGl2IGNsYXNzPSJxckJveCI+PGRpdiBjbGFzcz0iZXllYnJvdyI+V0hBVFNBUFAgUVIgQkHEnkxBTlRJIMK3ICcrKHN0LmxhYmVsfHxrZXkpKyc8L2Rpdj4nK2ltZ0h0bWwrJzxzbWFsbCBzdHlsZT0iY29sb3I6I2JiYjtkaXNwbGF5OmJsb2NrIj5EdXJ1bTogPGI+Jysoc3Quc3RhdHVzVGV4dHx8IkhhesSxciIpKyc8L2I+Jyt0aW1lUGFydCsnPC9zbWFsbD4nK2Vyckh0bWwrJzxkaXYgc3R5bGU9Im1hcmdpbi10b3A6MTBweCI+PGJ1dHRvbiB0eXBlPSJidXR0b24iIGNsYXNzPSJidG4gc2Vjb25kYXJ5IHNtYWxsIiBpZD0icmVmcmVzaFFyQnRuIj5RUiBZZW5pbGU8L2J1dHRvbj48L2Rpdj48L2Rpdj4nOwogIGlmKCQoIiNyZWZyZXNoUXJCdG4iKSl7CiAgICAkKCIjcmVmcmVzaFFyQnRuIikub25jbGljaz0oKT0+JCgiI2NyZWF0ZVFyQnRuIik/LmNsaWNrKCk7CiAgfQp9CgpmdW5jdGlvbiByZW5kZXJGaWVsZHMoKXsKICBjb25zdCBwPXN0YXRlLnBhZ2UsIGVsPSQoIiNhY2NvdW50RmllbGRzIik7IGVsLmlubmVySFRNTD0iIjsKICBpZihwPT09ImRpc2NvcmQiKXsKICAgIGVsLmlubmVySFRNTD0nPGRpdiBjbGFzcz0iZmllbGQiPjxsYWJlbD5IZXNhcCBhZMSxPC9sYWJlbD48aW5wdXQgaWQ9Im5ld05hbWUiIHBsYWNlaG9sZGVyPSLDlnJuLiBBbmEgRGlzY29yZCBCb3QiPjwvZGl2PjxkaXYgY2xhc3M9ImZpZWxkIj48bGFiZWw+RGlzY29yZCBCb3QgVG9rZW48L2xhYmVsPjxpbnB1dCBpZD0ibmV3U2VjcmV0IiB0eXBlPSJwYXNzd29yZCIgcGxhY2Vob2xkZXI9IkJvdCB0b2tlbiBnaXJpbiI+PC9kaXY+PGRpdiBjbGFzcz0icm93Ij48YnV0dG9uIGNsYXNzPSJidG4iIGlkPSJhZGRBY2NvdW50Ij5CYcSfbGFuPC9idXR0b24+PGJ1dHRvbiBjbGFzcz0iYnRuIHNlY29uZGFyeSIgaWQ9ImZldGNoRGlzY29yZEJ0biI+U3VudWN1ICYgS2FuYWwgw4dlazwvYnV0dG9uPjwvZGl2Pic7CiAgICAkKCIjZmV0Y2hEaXNjb3JkQnRuIikub25jbGljaz1hc3luYygpPT57CiAgICAgIGNvbnN0IGJ0bj0kKCIjZmV0Y2hEaXNjb3JkQnRuIik7CiAgICAgIGNvbnN0IGFjYz1nZXRDdXJyZW50QWNjb3VudCgpOwogICAgICBjb25zdCB0b2tlbj0kKCIjbmV3U2VjcmV0Iik/LnZhbHVlLnRyaW0oKXx8YWNjPy5zZWNyZXR8fCIiOwogICAgICBjb25zdCBhY2NvdW50SWQ9YWNjPy5pZHx8IiI7CiAgICAgIGJ0bi5kaXNhYmxlZD10cnVlO2J0bi50ZXh0Q29udGVudD0iw4dla2lsaXlvci4uLiI7c3RhdGUuYnVzeT10cnVlO3Nob3dGZWVkYmFjaygiIik7CiAgICAgIHRyeXsKICAgICAgICBjb25zdCByPWF3YWl0IGZldGNoKCIvYXBpL2Rpc2NvcmQvc3luYyIsewogICAgICAgICAgbWV0aG9kOiJQT1NUIiwKICAgICAgICAgIGhlYWRlcnM6eyJDb250ZW50LVR5cGUiOiJhcHBsaWNhdGlvbi9qc29uIn0sCiAgICAgICAgICBib2R5OkpTT04uc3RyaW5naWZ5KHthY2NvdW50SWQsdG9rZW4sbmFtZTokKCIjbmV3TmFtZSIpPy52YWx1ZS50cmltKCl8fGFjYz8ubmFtZXx8IiJ9KQogICAgICAgIH0pOwogICAgICAgIGNvbnN0IGQ9YXdhaXQgci5qc29uKCk7CiAgICAgICAgaWYoIXIub2t8fGQuZXJyb3Ipe3Nob3dGZWVkYmFjayhkLmVycm9yfHwiRGlzY29yZCB2ZXJpbGVyaSDDp2VraWxlbWVkaS4iLHRydWUpO3JldHVybjt9CiAgICAgICAgc3RhdGUuYWNjb3VudHM9ZC5hY2NvdW50c3x8c3RhdGUuYWNjb3VudHM7CiAgICAgICAgcmVuZGVyQWNjb3VudHMoKTtyZW5kZXJBY2NvdW50U2VsZWN0KCk7cmVuZGVyUGxhdGZvcm1UYXNrRmllbGRzKCk7CiAgICAgICAgc2hvd0ZlZWRiYWNrKCJEaXNjb3JkIGRvxJ9ydWxhbmTEsTogIisoZC5ndWlsZHM/Lmxlbmd0aHx8MCkrIiBzdW51Y3UsICIrKGQuY2hhbm5lbHM/Lmxlbmd0aHx8MCkrIiBrYW5hbCDDp2VraWxkaS4iKTsKICAgICAgfWZpbmFsbHl7c3RhdGUuYnVzeT1mYWxzZTtidG4uZGlzYWJsZWQ9ZmFsc2U7YnRuLnRleHRDb250ZW50PSJTdW51Y3UgJiBLYW5hbCDDh2VrIjt9CiAgICB9OwogIH0KICBpZihwPT09IndoYXRzYXBwIil7CiAgICBlbC5pbm5lckhUTUw9JzxkaXYgY2xhc3M9ImZpZWxkIj48bGFiZWw+T3R1cnVtIC8gaGF0IGFkxLE8L2xhYmVsPjxpbnB1dCBpZD0ibmV3TmFtZSIgcGxhY2Vob2xkZXI9IsOWcm4uIEFuYSBXaGF0c0FwcCI+PC9kaXY+PGRpdiBjbGFzcz0icm93Ij48YnV0dG9uIGNsYXNzPSJidG4iIGlkPSJjcmVhdGVRckJ0biI+UVIgS29kIE9sdcWfdHVyPC9idXR0b24+PGJ1dHRvbiBjbGFzcz0iYnRuIHNlY29uZGFyeSIgaWQ9ImZldGNoV2FHcm91cHNCdG4iPkdydXBsYXLEsSDDh2VrPC9idXR0b24+PC9kaXY+PGRpdiBpZD0icXJCb3giPjwvZGl2Pic7CiAgICByZW5kZXJRckJveCgpOwogICAgJCgiI2NyZWF0ZVFyQnRuIikub25jbGljaz1hc3luYygpPT57CiAgICAgIGNvbnN0IGJ0bj0kKCIjY3JlYXRlUXJCdG4iKTsKICAgICAgY29uc3QgbGFiZWw9JCgiI25ld05hbWUiKS52YWx1ZS50cmltKCl8fCJBbmEgV2hhdHNBcHAiOwogICAgICBidG4uZGlzYWJsZWQ9dHJ1ZTtidG4udGV4dENvbnRlbnQ9IlFSIMO8cmV0aWxpeW9yLi4uIjtzdGF0ZS5idXN5PXRydWU7c2hvd0ZlZWRiYWNrKCIiKTsKICAgICAgdHJ5ewogICAgICAgIGNvbnN0IHI9YXdhaXQgZmV0Y2goIi9hcGkvd2hhdHNhcHAvcXIiLHsKICAgICAgICAgIG1ldGhvZDoiUE9TVCIsCiAgICAgICAgICBoZWFkZXJzOnsiQ29udGVudC1UeXBlIjoiYXBwbGljYXRpb24vanNvbiJ9LAogICAgICAgICAgYm9keTpKU09OLnN0cmluZ2lmeSh7bGFiZWwsZnJlc2g6dHJ1ZX0pCiAgICAgICAgfSk7CiAgICAgICAgY29uc3QgZD1hd2FpdCByLmpzb24oKTsKICAgICAgICBzdGF0ZS53YVN0YXR1c0J5S2V5PWQud2FTdGF0dXNCeUtleXx8c3RhdGUud2FTdGF0dXNCeUtleXx8e307CiAgICAgICAgc3RhdGUuYWNjb3VudHM9ZC5hY2NvdW50c3x8c3RhdGUuYWNjb3VudHM7CiAgICAgICAgcmVuZGVyUXJCb3goKTtyZW5kZXJBY2NvdW50cygpO3JlbmRlckFjY291bnRTZWxlY3QoKTtyZW5kZXJQbGF0Zm9ybVRhc2tGaWVsZHMoKTsKICAgICAgICBpZighci5va3x8ZC5lcnJvcil7c2hvd0ZlZWRiYWNrKGQuZXJyb3J8fCJRUiDDvHJldGlsZW1lZGkuIix0cnVlKTtyZXR1cm47fQogICAgICAgIHNob3dGZWVkYmFjaygiUVIga29kIG9sdcWfdHVydWxkdS4gV2hhdHNBcHAndGEgQmHEn2zEsSBDaWhhemxhciA+IENpaGF6IEJhxJ9sYSBpbGUgb2t1dHVuLiIpOwogICAgICB9ZmluYWxseXtzdGF0ZS5idXN5PWZhbHNlO2J0bi5kaXNhYmxlZD1mYWxzZTtidG4udGV4dENvbnRlbnQ9IlFSIEtvZCBPbHXFn3R1ciI7fQogICAgfTsKICAgICQoIiNmZXRjaFdhR3JvdXBzQnRuIikub25jbGljaz1hc3luYygpPT57CiAgICAgIGNvbnN0IGJ0bj0kKCIjZmV0Y2hXYUdyb3Vwc0J0biIpOwogICAgICBjb25zdCBhY2M9Z2V0Q3VycmVudEFjY291bnQoKTsKICAgICAgYnRuLmRpc2FibGVkPXRydWU7YnRuLnRleHRDb250ZW50PSJHcnVwbGFyIMOnZWtpbGl5b3IuLi4iO3N0YXRlLmJ1c3k9dHJ1ZTtzaG93RmVlZGJhY2soIiIpOwogICAgICB0cnl7CiAgICAgICAgY29uc3Qgcj1hd2FpdCBmZXRjaCgiL2FwaS93aGF0c2FwcC9ncm91cHMiLHsKICAgICAgICAgIG1ldGhvZDoiUE9TVCIsCiAgICAgICAgICBoZWFkZXJzOnsiQ29udGVudC1UeXBlIjoiYXBwbGljYXRpb24vanNvbiJ9LAogICAgICAgICAgYm9keTpKU09OLnN0cmluZ2lmeSh7YWNjb3VudElkOmFjYz8uaWR8fCIiLHNlc3Npb25LZXk6YWNjPy5zZXNzaW9uS2V5fHxnZXRXYVNlc3Npb25LZXkoKX0pCiAgICAgICAgfSk7CiAgICAgICAgY29uc3QgZD1hd2FpdCByLmpzb24oKTsKICAgICAgICBzdGF0ZS5hY2NvdW50cz1kLmFjY291bnRzfHxzdGF0ZS5hY2NvdW50czsKICAgICAgICByZW5kZXJBY2NvdW50cygpO3JlbmRlckFjY291bnRTZWxlY3QoKTtyZW5kZXJQbGF0Zm9ybVRhc2tGaWVsZHMoKTsKICAgICAgICBpZighci5va3x8ZC5lcnJvcil7c2hvd0ZlZWRiYWNrKGQuZXJyb3J8fCJXaGF0c0FwcCBncnVwbGFyxLEgw6dla2lsZW1lZGkuIix0cnVlKTtyZXR1cm47fQogICAgICAgIHNob3dGZWVkYmFjaygiV2hhdHNBcHAgZ3J1cGxhcsSxIGfDvG5jZWxsZW5kaTogIisoZC5ncm91cHM/Lmxlbmd0aHx8MCkrIiBncnVwIGJ1bHVuZHUuIik7CiAgICAgIH1maW5hbGx5e3N0YXRlLmJ1c3k9ZmFsc2U7YnRuLmRpc2FibGVkPWZhbHNlO2J0bi50ZXh0Q29udGVudD0iR3J1cGxhcsSxIMOHZWsiO30KICAgIH07CiAgfQogIGlmKHA9PT0idGVsZWdyYW0iKXsKICAgIGVsLmlubmVySFRNTD0nPGRpdiBjbGFzcz0iZmllbGQiPjxsYWJlbD5Cb3QgLyBoZXNhcCBhZMSxPC9sYWJlbD48aW5wdXQgaWQ9Im5ld05hbWUiIHBsYWNlaG9sZGVyPSLDlnJuLiBEdXl1cnUgQm90dSI+PC9kaXY+PGRpdiBjbGFzcz0iZmllbGQiPjxsYWJlbD5UZWxlZ3JhbSBCb3QgVG9rZW48L2xhYmVsPjxpbnB1dCBpZD0ibmV3U2VjcmV0IiB0eXBlPSJwYXNzd29yZCIgcGxhY2Vob2xkZXI9IjEyMzQ1Njc4OTpBQkMtREVGLi4uIj48L2Rpdj48YnV0dG9uIGNsYXNzPSJidG4iIGlkPSJhZGRBY2NvdW50Ij5CYcSfbGFuPC9idXR0b24+JzsKICB9CgogIGlmKCQoIiNhZGRBY2NvdW50IikpewogICAgJCgiI2FkZEFjY291bnQiKS5vbmNsaWNrPWFzeW5jKCk9PnsKICAgICAgY29uc3QgbmFtZT0kKCIjbmV3TmFtZSIpPy52YWx1ZS50cmltKCl8fCIiOwogICAgICBjb25zdCBzZWNyZXQ9JCgiI25ld1NlY3JldCIpPy52YWx1ZS50cmltKCl8fCIiOwogICAgICBzdGF0ZS5idXN5PXRydWU7c2hvd0ZlZWRiYWNrKCIiKTsKICAgICAgdHJ5ewogICAgICAgIGNvbnN0IHI9YXdhaXQgZmV0Y2goIi9hcGkvYWNjb3VudHMiLHsKICAgICAgICAgIG1ldGhvZDoiUE9TVCIsCiAgICAgICAgICBoZWFkZXJzOnsiQ29udGVudC1UeXBlIjoiYXBwbGljYXRpb24vanNvbiJ9LAogICAgICAgICAgYm9keTpKU09OLnN0cmluZ2lmeSh7cGxhdGZvcm06cCxuYW1lLHNlY3JldH0pCiAgICAgICAgfSk7CiAgICAgICAgY29uc3QgZD1hd2FpdCByLmpzb24oKTsKICAgICAgICBpZighci5va3x8ZC5lcnJvcil7c2hvd0ZlZWRiYWNrKGQuZXJyb3J8fCJHaXJpxZ8gYmHFn2FyxLFzxLF6LiIsdHJ1ZSk7cmV0dXJuO30KICAgICAgICBzdGF0ZS5hY2NvdW50cz1kLmFjY291bnRzfHxzdGF0ZS5hY2NvdW50czsKICAgICAgICBpZigkKCIjbmV3TmFtZSIpKSQoIiNuZXdOYW1lIikudmFsdWU9IiI7CiAgICAgICAgaWYoJCgiI25ld1NlY3JldCIpKSQoIiNuZXdTZWNyZXQiKS52YWx1ZT0iIjsKICAgICAgICByZW5kZXJBY2NvdW50cygpO3JlbmRlckFjY291bnRTZWxlY3QoKTtyZW5kZXJQbGF0Zm9ybVRhc2tGaWVsZHMoKTsKICAgICAgICBzaG93RmVlZGJhY2soZC5tZXNzYWdlfHwiSGVzYXAga2F5ZGVkaWxkaSB2ZSB2ZXJpbGVyIMOnZWtpbGRpLiIpOwogICAgICB9ZmluYWxseXtzdGF0ZS5idXN5PWZhbHNlO30KICAgIH07CiAgfQp9CgpmdW5jdGlvbiByZW5kZXJQbGF0Zm9ybVRhc2tGaWVsZHMoKXsKICBjb25zdCBleHRyYT0kKCIjcGxhdGZvcm1FeHRyYVRhc2tGaWVsZHMiKTsKICBpZighZXh0cmEpcmV0dXJuOwogIGNvbnN0IHA9c3RhdGUucGFnZTsKICBjb25zdCBhY2M9Z2V0Q3VycmVudEFjY291bnQoKTsKCiAgaWYocD09PSJkaXNjb3JkIil7CiAgICBjb25zdCBndWlsZHM9QXJyYXkuaXNBcnJheShhY2M/Lmd1aWxkcyk/YWNjLmd1aWxkczpbXTsKICAgIGlmKCFzdGF0ZS5zZWxlY3RlZEd1aWxkSWQgJiYgZ3VpbGRzLmxlbmd0aClzdGF0ZS5zZWxlY3RlZEd1aWxkSWQ9U3RyaW5nKGd1aWxkc1swXS5pZCk7CiAgICBjb25zdCBhY3RpdmVHdWlsZD1ndWlsZHMuZmluZChnPT5TdHJpbmcoZy5pZCk9PT1TdHJpbmcoc3RhdGUuc2VsZWN0ZWRHdWlsZElkKSl8fGd1aWxkc1swXTsKICAgIGlmKGFjdGl2ZUd1aWxkKXN0YXRlLnNlbGVjdGVkR3VpbGRJZD1TdHJpbmcoYWN0aXZlR3VpbGQuaWQpOwoKICAgIGNvbnN0IHRleHRDaD1BcnJheS5pc0FycmF5KGFjdGl2ZUd1aWxkPy50ZXh0Q2hhbm5lbHMpP2FjdGl2ZUd1aWxkLnRleHRDaGFubmVsczpbXTsKICAgIGNvbnN0IHZvaWNlQ2g9QXJyYXkuaXNBcnJheShhY3RpdmVHdWlsZD8udm9pY2VDaGFubmVscyk/YWN0aXZlR3VpbGQudm9pY2VDaGFubmVsczpbXTsKICAgIGlmKCFzdGF0ZS5zZWxlY3RlZENoYW5uZWxJZCAmJiB0ZXh0Q2gubGVuZ3RoKXN0YXRlLnNlbGVjdGVkQ2hhbm5lbElkPVN0cmluZyh0ZXh0Q2hbMF0uaWQpOwoKICAgIGNvbnN0IGd1aWxkT3B0cz1ndWlsZHMubGVuZ3RoCiAgICAgID8gZ3VpbGRzLm1hcChnPT4nPG9wdGlvbiB2YWx1ZT0iJytnLmlkKyciJysoU3RyaW5nKGcuaWQpPT09U3RyaW5nKHN0YXRlLnNlbGVjdGVkR3VpbGRJZCk/IiBzZWxlY3RlZCI6IiIpKyc+JytnLm5hbWUrJyAoJytnLmlkKycpPC9vcHRpb24+Jykuam9pbigiIikKICAgICAgOiAnPG9wdGlvbiB2YWx1ZT0iIj5TdW51Y3UgYnVsdW5hbWFkxLEgKMO2bmNlIFN1bnVjdSAmIEthbmFsIMOHZWsgeWFwxLFuKTwvb3B0aW9uPic7CgogICAgY29uc3QgdGV4dE9wdHM9dGV4dENoLmxlbmd0aAogICAgICA/IHRleHRDaC5tYXAoYz0+JzxvcHRpb24gdmFsdWU9IicrYy5pZCsnIicrKFN0cmluZyhjLmlkKT09PVN0cmluZyhzdGF0ZS5zZWxlY3RlZENoYW5uZWxJZCk/IiBzZWxlY3RlZCI6IiIpKyc+IyAnK2MubmFtZSsnICgnK2MuaWQrJyk8L29wdGlvbj4nKS5qb2luKCIiKQogICAgICA6ICc8b3B0aW9uIHZhbHVlPSIiPk1ldGluIGthbmFsxLEgeW9rPC9vcHRpb24+JzsKCiAgICBjb25zdCB2b2ljZU9wdHM9dm9pY2VDaC5sZW5ndGgKICAgICAgPyB2b2ljZUNoLm1hcChjPT4nPG9wdGlvbiB2YWx1ZT0iJytjLmlkKyciPvCflIogJytjLm5hbWUrJyAoJytjLmlkKycpPC9vcHRpb24+Jykuam9pbigiIikKICAgICAgOiAnPG9wdGlvbiB2YWx1ZT0iIj5TZXMga2FuYWzEsSB5b2s8L29wdGlvbj4nOwoKICAgIGNvbnN0IGFjdGl2ZVZvaWNlTGlzdD1zdGF0ZS52b2ljZVNlc3Npb25zLmZpbHRlcih2PT4hYWNjfHxTdHJpbmcodi5hY2NvdW50SWQpPT09U3RyaW5nKGFjYy5pZCkpOwogICAgY29uc3Qgdm9pY2VTdGF0dXNIdG1sPWFjdGl2ZVZvaWNlTGlzdC5sZW5ndGgKICAgICAgPyBhY3RpdmVWb2ljZUxpc3QubWFwKHY9Pic8ZGl2IGNsYXNzPSJpdGVtIj48ZGl2PjxzdHJvbmc+8J+UiiBTZXMgS2FuYWzEsW5kYSBCZWtsaXlvcjogJysodi5jaGFubmVsTmFtZXx8di5jaGFubmVsSWQpKyc8L3N0cm9uZz48c21hbGw+U3VudWN1OiAnKyh2Lmd1aWxkTmFtZXx8di5ndWlsZElkKSsnIMK3IEJhxZ9sYW5nxLHDpzogJyt2LmpvaW5lZEF0Kyc8L3NtYWxsPjwvZGl2PjxidXR0b24gY2xhc3M9ImJ0biBzZWNvbmRhcnkgc21hbGwgbGVhdmVWb2ljZUJ0biIgZGF0YS1zaWQ9Iicrdi5pZCsnIj5TZXMgS2FuYWzEsW5kYW4gw4fEsWs8L2J1dHRvbj48L2Rpdj4nKS5qb2luKCIiKQogICAgICA6ICc8ZGl2IGNsYXNzPSJlbXB0eSI+QWt0aWYgc2VzIGthbmFsxLEgYmHEn2xhbnTEsXPEsSB5b2suPC9kaXY+JzsKCiAgICBleHRyYS5pbm5lckhUTUw9JzxkaXYgY2xhc3M9ImZpZWxkIj48bGFiZWw+RGlzY29yZCBzdW51Y3VzdTwvbGFiZWw+PHNlbGVjdCBpZD0iZ3VpbGRTZWxlY3QiPicrZ3VpbGRPcHRzKyc8L3NlbGVjdD48L2Rpdj48ZGl2IGNsYXNzPSJmaWVsZCI+PGxhYmVsPk1ldGluIGthbmFsxLEgKG1lc2FqIGhlZGVmaSk8L2xhYmVsPjxzZWxlY3QgaWQ9InRleHRDaGFubmVsU2VsZWN0Ij4nK3RleHRPcHRzKyc8L3NlbGVjdD48L2Rpdj48ZGl2IGNsYXNzPSJmaWVsZCI+PGxhYmVsPlNlcyBrYW5hbMSxIChkdXJkdXJhbmEga2FkYXIgYmVrbGUpPC9sYWJlbD48ZGl2IGNsYXNzPSJyb3ciPjxzZWxlY3QgaWQ9InZvaWNlQ2hhbm5lbFNlbGVjdCI+Jyt2b2ljZU9wdHMrJzwvc2VsZWN0PjxidXR0b24gdHlwZT0iYnV0dG9uIiBjbGFzcz0iYnRuIHNlY29uZGFyeSBzbWFsbCIgaWQ9ImpvaW5Wb2ljZUJ0biI+U2VzZSBHaXIgJiBCZWtsZTwvYnV0dG9uPjwvZGl2PjwvZGl2PjxkaXYgY2xhc3M9Imxpc3QiIGlkPSJhY3RpdmVWb2ljZUJveCI+Jyt2b2ljZVN0YXR1c0h0bWwrJzwvZGl2Pic7CgogICAgJCgiI2d1aWxkU2VsZWN0Iikub25jaGFuZ2U9KGUpPT57CiAgICAgIHN0YXRlLnNlbGVjdGVkR3VpbGRJZD1lLnRhcmdldC52YWx1ZTsKICAgICAgc3RhdGUuc2VsZWN0ZWRDaGFubmVsSWQ9IiI7CiAgICAgIHJlbmRlclBsYXRmb3JtVGFza0ZpZWxkcygpOwogICAgfTsKICAgICQoIiN0ZXh0Q2hhbm5lbFNlbGVjdCIpLm9uY2hhbmdlPShlKT0+ewogICAgICBzdGF0ZS5zZWxlY3RlZENoYW5uZWxJZD1lLnRhcmdldC52YWx1ZTsKICAgICAgaWYoZS50YXJnZXQudmFsdWUpJCgiI3RhcmdldCIpLnZhbHVlPWUudGFyZ2V0LnZhbHVlOwogICAgfTsKICAgIGlmKHN0YXRlLnNlbGVjdGVkQ2hhbm5lbElkICYmICEkKCIjdGFyZ2V0IikudmFsdWUpJCgiI3RhcmdldCIpLnZhbHVlPXN0YXRlLnNlbGVjdGVkQ2hhbm5lbElkOwoKICAgICQoIiNqb2luVm9pY2VCdG4iKS5vbmNsaWNrPWFzeW5jKCk9PnsKICAgICAgY29uc3Qgdm9pY2VDaGFubmVsSWQ9JCgiI3ZvaWNlQ2hhbm5lbFNlbGVjdCIpPy52YWx1ZTsKICAgICAgaWYoIWFjYz8uaWR8fCFzdGF0ZS5zZWxlY3RlZEd1aWxkSWR8fCF2b2ljZUNoYW5uZWxJZCl7CiAgICAgICAgc2hvd0ZlZWRiYWNrKCLDlm5jZSBEaXNjb3JkIGhlc2FixLEsIHN1bnVjdSB2ZSBzZXMga2FuYWzEsSBzZcOnaW4uIix0cnVlKTsKICAgICAgICByZXR1cm47CiAgICAgIH0KICAgICAgc3RhdGUuYnVzeT10cnVlO3Nob3dGZWVkYmFjaygiIik7CiAgICAgIHRyeXsKICAgICAgICBjb25zdCByPWF3YWl0IGZldGNoKCIvYXBpL2Rpc2NvcmQvdm9pY2Uvam9pbiIsewogICAgICAgICAgbWV0aG9kOiJQT1NUIiwKICAgICAgICAgIGhlYWRlcnM6eyJDb250ZW50LVR5cGUiOiJhcHBsaWNhdGlvbi9qc29uIn0sCiAgICAgICAgICBib2R5OkpTT04uc3RyaW5naWZ5KHsKICAgICAgICAgICAgYWNjb3VudElkOmFjYy5pZCwKICAgICAgICAgICAgZ3VpbGRJZDpzdGF0ZS5zZWxlY3RlZEd1aWxkSWQsCiAgICAgICAgICAgIGNoYW5uZWxJZDp2b2ljZUNoYW5uZWxJZAogICAgICAgICAgfSkKICAgICAgICB9KTsKICAgICAgICBjb25zdCBkPWF3YWl0IHIuanNvbigpOwogICAgICAgIHN0YXRlLnZvaWNlU2Vzc2lvbnM9ZC52b2ljZVNlc3Npb25zfHxzdGF0ZS52b2ljZVNlc3Npb25zOwogICAgICAgIGlmKCFyLm9rfHxkLmVycm9yKXtzaG93RmVlZGJhY2soZC5lcnJvcnx8IlNlcyBrYW5hbMSxbmEgZ2lyaWxlbWVkaS4iLHRydWUpO3JldHVybjt9CiAgICAgICAgcmVuZGVyUGxhdGZvcm1UYXNrRmllbGRzKCk7cmVuZGVyVGFza3MoKTsKICAgICAgICBzaG93RmVlZGJhY2soIlNlcyBrYW5hbMSxbmEgZ2lyacWfIHlhcMSxbGTEsTsgc2l6IGR1cmR1cmFuYSBrYWRhciBvcmFkYSBiZWtsZW5lY2VrLiIpOwogICAgICB9ZmluYWxseXtzdGF0ZS5idXN5PWZhbHNlO30KICAgIH07CgogICAgJCQoIi5sZWF2ZVZvaWNlQnRuIikuZm9yRWFjaChidG49PnsKICAgICAgYnRuLm9uY2xpY2s9YXN5bmMoKT0+ewogICAgICAgIHN0YXRlLmJ1c3k9dHJ1ZTsKICAgICAgICB0cnl7CiAgICAgICAgICBjb25zdCByPWF3YWl0IGZldGNoKCIvYXBpL2Rpc2NvcmQvdm9pY2UvIitidG4uZGF0YXNldC5zaWQrIi9sZWF2ZSIse21ldGhvZDoiUE9TVCJ9KTsKICAgICAgICAgIGNvbnN0IGQ9YXdhaXQgci5qc29uKCk7CiAgICAgICAgICBzdGF0ZS52b2ljZVNlc3Npb25zPWQudm9pY2VTZXNzaW9uc3x8c3RhdGUudm9pY2VTZXNzaW9uczsKICAgICAgICAgIHJlbmRlclBsYXRmb3JtVGFza0ZpZWxkcygpO3JlbmRlclRhc2tzKCk7CiAgICAgICAgfWZpbmFsbHl7c3RhdGUuYnVzeT1mYWxzZTt9CiAgICAgIH07CiAgICB9KTsKICAgIHJldHVybjsKICB9CgogIGlmKHA9PT0id2hhdHNhcHAiKXsKICAgIGNvbnN0IGdyb3Vwcz1BcnJheS5pc0FycmF5KGFjYz8uZ3JvdXBzKT9hY2MuZ3JvdXBzOltdOwogICAgaWYoIXN0YXRlLnNlbGVjdGVkV2FHcm91cElkICYmIGdyb3Vwcy5sZW5ndGgpc3RhdGUuc2VsZWN0ZWRXYUdyb3VwSWQ9U3RyaW5nKGdyb3Vwc1swXS5pZCk7CiAgICBjb25zdCBhY3RpdmVHcnA9Z3JvdXBzLmZpbmQoZz0+U3RyaW5nKGcuaWQpPT09U3RyaW5nKHN0YXRlLnNlbGVjdGVkV2FHcm91cElkKSl8fGdyb3Vwc1swXXx8bnVsbDsKICAgIGlmKGFjdGl2ZUdycClzdGF0ZS5zZWxlY3RlZFdhR3JvdXBJZD1TdHJpbmcoYWN0aXZlR3JwLmlkKTsKICAgIGNvbnN0IGdyb3VwT3B0cz1ncm91cHMubGVuZ3RoCiAgICAgID8gZ3JvdXBzLm1hcChnPT4nPG9wdGlvbiB2YWx1ZT0iJytnLmlkKyciJysoU3RyaW5nKGcuaWQpPT09U3RyaW5nKHN0YXRlLnNlbGVjdGVkV2FHcm91cElkKT8iIHNlbGVjdGVkIjoiIikrJz7wn5GlICcrKGcuc3ViamVjdHx8Zy5uYW1lfHxnLmlkKSsnICgnKyhnLnBhcnRpY2lwYW50c0NvdW50fHwwKSsnIMO8eWUpPC9vcHRpb24+Jykuam9pbigiIikKICAgICAgOiAnPG9wdGlvbiB2YWx1ZT0iIj5HcnVwIGJ1bHVuYW1hZMSxICjDtm5jZSBHcnVwbGFyxLEgw4dlayB5YXDEsW4pPC9vcHRpb24+JzsKICAgIGNvbnN0IHNlbEluZm89YWN0aXZlR3JwCiAgICAgID8gJzxzbWFsbCBzdHlsZT0iY29sb3I6I2JkZTNjMjtkaXNwbGF5OmJsb2NrO21hcmdpbi10b3A6NHB4Ij5TZcOnaWxpIGdydXA6IDxiPicrKGFjdGl2ZUdycC5zdWJqZWN0fHxhY3RpdmVHcnAubmFtZXx8YWN0aXZlR3JwLmlkKSsnPC9iPiAoJythY3RpdmVHcnAuaWQrJyk8L3NtYWxsPicKICAgICAgOiAnPHNtYWxsIHN0eWxlPSJjb2xvcjojZDg4O2Rpc3BsYXk6YmxvY2s7bWFyZ2luLXRvcDo0cHgiPlNlw6dpbGkgZ3J1cCB5b2suIMOWbmNlICJHcnVwbGFyxLEgw4dlayIgYnV0b251bmEgYmFzxLFuIHZleWEgaGVkZWYgSklEL251bWFyYSBnaXJpbi48L3NtYWxsPic7CiAgICBleHRyYS5pbm5lckhUTUw9JzxkaXYgY2xhc3M9ImZpZWxkIj48bGFiZWw+T3RvbWF0aWsgw6dla2lsZW4gV2hhdHNBcHAgZ3J1cGxhcsSxPC9sYWJlbD48c2VsZWN0IGlkPSJ3YUdyb3VwU2VsZWN0Ij4nK2dyb3VwT3B0cysnPC9zZWxlY3Q+JytzZWxJbmZvKyc8L2Rpdj4nOwogICAgJCgiI3dhR3JvdXBTZWxlY3QiKS5vbmNoYW5nZT0oZSk9PnsKICAgICAgc3RhdGUuc2VsZWN0ZWRXYUdyb3VwSWQ9ZS50YXJnZXQudmFsdWU7CiAgICAgIGlmKGUudGFyZ2V0LnZhbHVlKSQoIiN0YXJnZXQiKS52YWx1ZT1lLnRhcmdldC52YWx1ZTsKICAgICAgcmVuZGVyUGxhdGZvcm1UYXNrRmllbGRzKCk7CiAgICB9OwogICAgaWYoc3RhdGUuc2VsZWN0ZWRXYUdyb3VwSWQgJiYgISQoIiN0YXJnZXQiKS52YWx1ZSkkKCIjdGFyZ2V0IikudmFsdWU9c3RhdGUuc2VsZWN0ZWRXYUdyb3VwSWQ7CiAgICByZXR1cm47CiAgfQoKICBleHRyYS5pbm5lckhUTUw9IiI7Cn0KCmZ1bmN0aW9uIHJlbmRlckFjY291bnRTZWxlY3QoKXsKICBjb25zdCBzZWw9JCgiI2FjY291bnRTZWxlY3QiKSwgYXJyPXN0YXRlLmFjY291bnRzW3N0YXRlLnBhZ2VdfHxbXTsKICBjb25zdCBwcmV2PXNlbC52YWx1ZTsKICBzZWwuaW5uZXJIVE1MPSIiOwogIGlmKCFhcnIubGVuZ3RoKXtzZWwuaW5uZXJIVE1MPSc8b3B0aW9uIHZhbHVlPSIiPkthbMSxY8SxIE90dXJ1bSBIYXrEsXI8L29wdGlvbj4nO3JldHVybn0KICBhcnIuZm9yRWFjaChhPT57CiAgICBjb25zdCBvcHQ9ZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgib3B0aW9uIik7CiAgICBvcHQudmFsdWU9U3RyaW5nKGEuaWQpOwogICAgb3B0LnRleHRDb250ZW50PWZtdEFjY291bnRMYWJlbChhKTsKICAgIHNlbC5hcHBlbmQob3B0KTsKICB9KTsKICBpZihwcmV2ICYmIFsuLi5zZWwub3B0aW9uc10uc29tZShvPT5vLnZhbHVlPT09cHJldikpc2VsLnZhbHVlPXByZXY7CiAgc2VsLm9uY2hhbmdlPSgpPT57CiAgICBzdGF0ZS5zZWxlY3RlZEd1aWxkSWQ9IiI7CiAgICBzdGF0ZS5zZWxlY3RlZENoYW5uZWxJZD0iIjsKICAgIHN0YXRlLnNlbGVjdGVkV2FHcm91cElkPSIiOwogICAgJCgiI3RhcmdldCIpLnZhbHVlPSIiOwogICAgcmVuZGVyUGxhdGZvcm1UYXNrRmllbGRzKCk7CiAgICBpZihzdGF0ZS5wYWdlPT09IndoYXRzYXBwIilyZW5kZXJRckJveCgpOwogIH07Cn0KCmZ1bmN0aW9uIHJlbmRlckFjY291bnRzKCl7CiAgY29uc3QgZWw9JCgiI2FjY291bnRzIiksIGFycj1zdGF0ZS5hY2NvdW50c1tzdGF0ZS5wYWdlXXx8W107CiAgZWwuaW5uZXJIVE1MPWFyci5sZW5ndGg/IiI6JzxkaXYgY2xhc3M9ImVtcHR5Ij5IZW7DvHogaGVzYXAgZ2lyacWfaSB5YXDEsWxtYWTEsS48L2Rpdj4nOwogIGFyci5mb3JFYWNoKGE9PnsKICAgIGNvbnN0IGQ9ZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgiZGl2Iik7ZC5jbGFzc05hbWU9Iml0ZW0iOwogICAgY29uc3QgZ0luZm89QXJyYXkuaXNBcnJheShhLmd1aWxkcyk/IiDCtyAiK2EuZ3VpbGRzLmxlbmd0aCsiIHN1bnVjdSI6KEFycmF5LmlzQXJyYXkoYS5ncm91cHMpPyIgwrcgIithLmdyb3Vwcy5sZW5ndGgrIiBncnVwIjoiIik7CiAgICBjb25zdCBzdGF0dXNUZXh0PShhLmluZm98fChhLmNvbm5lY3RlZD8iS2FsxLFjxLEgT3R1cnVtIEJhxJ9sxLEiOiJRUiBCYcSfbGFudMSxc8SxIEhhesSxciIpKStnSW5mbzsKICAgIGQuaW5uZXJIVE1MPSc8ZGl2PjxzdHJvbmc+JythLm5hbWUrJzwvc3Ryb25nPjxzbWFsbD48c3BhbiBjbGFzcz0iZG90ICcrKGEuY29ubmVjdGVkPyJvbiI6IiIpKyciPjwvc3Bhbj4nK3N0YXR1c1RleHQrJzwvc21hbGw+PC9kaXY+PGJ1dHRvbiBjbGFzcz0iYnRuIHNlY29uZGFyeSBzbWFsbCBkZWwiPlNpbDwvYnV0dG9uPic7CiAgICBkLnF1ZXJ5U2VsZWN0b3IoIi5kZWwiKS5vbmNsaWNrPWFzeW5jKCk9PnsKICAgICAgc3RhdGUuYnVzeT10cnVlOwogICAgICB0cnl7CiAgICAgICAgY29uc3Qgcj1hd2FpdCBmZXRjaCgiL2FwaS9hY2NvdW50cy8iK3N0YXRlLnBhZ2UrIi8iK2EuaWQse21ldGhvZDoiREVMRVRFIn0pOwogICAgICAgIGNvbnN0IGQ9YXdhaXQgci5qc29uKCk7CiAgICAgICAgc3RhdGUuYWNjb3VudHM9ZC5hY2NvdW50c3x8c3RhdGUuYWNjb3VudHM7CiAgICAgICAgcmVuZGVyQWNjb3VudHMoKTtyZW5kZXJBY2NvdW50U2VsZWN0KCk7cmVuZGVyUGxhdGZvcm1UYXNrRmllbGRzKCk7CiAgICAgIH1maW5hbGx5e3N0YXRlLmJ1c3k9ZmFsc2U7fQogICAgfTsKICAgIGVsLmFwcGVuZChkKTsKICB9KTsKfQoKYXN5bmMgZnVuY3Rpb24gaGFuZGxlQ3JlYXRlVGFzayhhdXRvU3RhcnQpewogIGNvbnN0IHA9c3RhdGUucGFnZTtpZighcClyZXR1cm47CiAgY29uc3QgYWNjb3VudElkPSQoIiNhY2NvdW50U2VsZWN0IikudmFsdWU7CiAgY29uc3Qgd2FTZWw9JCgiI3dhR3JvdXBTZWxlY3QiKT8udmFsdWV8fCIiOwogIGNvbnN0IHRhcmdldD0kKCIjdGFyZ2V0IikudmFsdWUudHJpbSgpfHwocD09PSJ3aGF0c2FwcCI/KHdhU2VsfHxzdGF0ZS5zZWxlY3RlZFdhR3JvdXBJZCk6IiIpfHxzdGF0ZS5zZWxlY3RlZENoYW5uZWxJZHx8IiI7CiAgY29uc3QgZGVsYXk9TWF0aC5tYXgoMixOdW1iZXIoJCgiI2RlbGF5IikudmFsdWUpfHwxMCk7CiAgY29uc3QgbWVzc2FnZXM9JCgiI21lc3NhZ2VzIikudmFsdWU7CiAgc3RhdGUuYnVzeT10cnVlO3Nob3dGZWVkYmFjaygiIik7CiAgdHJ5ewogICAgY29uc3Qgcj1hd2FpdCBmZXRjaCgiL2FwaS90YXNrcyIsewogICAgICBtZXRob2Q6IlBPU1QiLAogICAgICBoZWFkZXJzOnsiQ29udGVudC1UeXBlIjoiYXBwbGljYXRpb24vanNvbiJ9LAogICAgICBib2R5OkpTT04uc3RyaW5naWZ5KHtwbGF0Zm9ybTpwLGFjY291bnRJZCx0YXJnZXQsZGVsYXksbWVzc2FnZXMsYXV0b1N0YXJ0fSkKICAgIH0pOwogICAgY29uc3QgZD1hd2FpdCByLmpzb24oKTsKICAgIGlmKCFyLm9rfHxkLmVycm9yKXtzaG93RmVlZGJhY2soZC5lcnJvcnx8IkfDtnJldiBvbHXFn3R1cnVsYW1hZMSxLiIsdHJ1ZSk7cmV0dXJuO30KICAgIHN0YXRlLmFjY291bnRzPWQuYWNjb3VudHN8fHN0YXRlLmFjY291bnRzOwogICAgc3RhdGUudGFza3M9ZC50YXNrc3x8c3RhdGUudGFza3M7CiAgICBjb25zdCBzZW50Tm93PWQubGFzdFNlbmRSZXN1bHR8fG51bGw7CiAgICAkKCIjdGFyZ2V0IikudmFsdWU9IiI7JCgiI21lc3NhZ2VzIikudmFsdWU9IiI7CiAgICByZW5kZXJBY2NvdW50cygpO3JlbmRlckFjY291bnRTZWxlY3QoKTtyZW5kZXJQbGF0Zm9ybVRhc2tGaWVsZHMoKTtyZW5kZXJUYXNrcygpOwogICAgaWYoc2VudE5vdyAmJiBzZW50Tm93Lm9rPT09ZmFsc2UpewogICAgICBzaG93RmVlZGJhY2soIkfDtnJldiBvbHXFn3R1cnVsZHUgYW5jYWsgaWxrIGfDtm5kZXJpbWRlIGhhdGE6ICIrKHNlbnROb3cuZXJyb3J8fCJCYcSfbGFudMSxIHNvcnVudSIpLHRydWUpOwogICAgfWVsc2UgaWYoc2VudE5vdyAmJiBzZW50Tm93Lm9rPT09dHJ1ZSl7CiAgICAgIHNob3dGZWVkYmFjaygiR8O2cmV2IGJhxZ9sYXTEsWxkxLEgdmUgaWxrIG1lc2FqIGhlZGVmZSBnw7ZuZGVyaWxkaSAoIit0YXJnZXQrIikuIik7CiAgICB9ZWxzZXsKICAgICAgc2hvd0ZlZWRiYWNrKCJHw7ZyZXYga2F5ZGVkaWxkaSAoIisodGFyZ2V0fHwiaGVkZWYiKSsiKS4iKTsKICAgIH0KICB9ZmluYWxseXtzdGF0ZS5idXN5PWZhbHNlO30KfQoKJCgiI2NyZWF0ZVRhc2siKS5vbmNsaWNrPSgpPT5oYW5kbGVDcmVhdGVUYXNrKHRydWUpOwokKCIjY3JlYXRlUGF1c2VkVGFzayIpLm9uY2xpY2s9KCk9PmhhbmRsZUNyZWF0ZVRhc2soZmFsc2UpOwoKZnVuY3Rpb24gcmVuZGVyVGFza3MoKXsKICBjb25zdCBlbD0kKCIjdGFza3MiKTsKICBjb25zdCB2b2ljZUl0ZW1zPXN0YXRlLnZvaWNlU2Vzc2lvbnMuZmlsdGVyKHY9PiFzdGF0ZS5wYWdlfHxzdGF0ZS5wYWdlPT09ImRpc2NvcmQiKTsKICBjb25zdCB0YXNrSXRlbXM9c3RhdGUudGFza3MuZmlsdGVyKHQ9PiFzdGF0ZS5wYWdlfHx0LnBsYXRmb3JtPT09c3RhdGUucGFnZSk7CiAgZWwuaW5uZXJIVE1MPSIiOwogIGlmKCF2b2ljZUl0ZW1zLmxlbmd0aCAmJiAhdGFza0l0ZW1zLmxlbmd0aCl7CiAgICBlbC5pbm5lckhUTUw9JzxkaXYgY2xhc3M9ImVtcHR5Ij5IZW7DvHogZ8O2cmV2IG9sdcWfdHVydWxtYWTEsS48L2Rpdj4nOwogICAgcmV0dXJuOwogIH0KCiAgdm9pY2VJdGVtcy5mb3JFYWNoKHY9PnsKICAgIGNvbnN0IGQ9ZG9jdW1lbnQuY3JlYXRlRWxlbWVudCgiZGl2Iik7ZC5jbGFzc05hbWU9ImJvdGNhcmQiOwogICAgZC5pbm5lckhUTUw9JzxkaXYgY2xhc3M9Im1ldGEiPjxzdHJvbmc+RGlzY29yZCBTZXMgS2FuYWzEsSDCtyAnKyh2LmFjY291bnROYW1lfHwiQm90IikrJzwvc3Ryb25nPjxwPlN1bnVjdTogJysodi5ndWlsZE5hbWV8fHYuZ3VpbGRJZCkrJyDCtyBLYW5hbDogJysodi5jaGFubmVsTmFtZXx8di5jaGFubmVsSWQpKyc8L3A+PHA+PHNwYW4gY2xhc3M9ImRvdCBvbiI+PC9zcGFuPkR1cmR1cmFuYSBLYWRhciBTZXMgS2FuYWzEsW5kYSBCZWtsaXlvcjwvcD48L2Rpdj48ZGl2IGNsYXNzPSJib3RhY3Rpb25zIj48YnV0dG9uIGNsYXNzPSJidG4gc2Vjb25kYXJ5IHNtYWxsIGxlYXZlViI+RHVyZHVyICYgw4fEsWs8L2J1dHRvbj48L2Rpdj4nOwogICAgZC5xdWVyeVNlbGVjdG9yKCIubGVhdmVWIikub25jbGljaz1hc3luYygpPT57CiAgICAgIHN0YXRlLmJ1c3k9dHJ1ZTsKICAgICAgdHJ5ewogICAgICAgIGNvbnN0IHI9YXdhaXQgZmV0Y2goIi9hcGkvZGlzY29yZC92b2ljZS8iK3YuaWQrIi9sZWF2ZSIse21ldGhvZDoiUE9TVCJ9KTsKICAgICAgICBjb25zdCBkPWF3YWl0IHIuanNvbigpOwogICAgICAgIHN0YXRlLnZvaWNlU2Vzc2lvbnM9ZC52b2ljZVNlc3Npb25zfHxzdGF0ZS52b2ljZVNlc3Npb25zOwogICAgICAgIHJlbmRlclBsYXRmb3JtVGFza0ZpZWxkcygpO3JlbmRlclRhc2tzKCk7CiAgICAgIH1maW5hbGx5e3N0YXRlLmJ1c3k9ZmFsc2U7fQogICAgfTsKICAgIGVsLmFwcGVuZChkKTsKICB9KTsKCiAgdGFza0l0ZW1zLmZvckVhY2godD0+ewogICAgY29uc3QgZD1kb2N1bWVudC5jcmVhdGVFbGVtZW50KCJkaXYiKTtkLmNsYXNzTmFtZT0iYm90Y2FyZCI7CiAgICBjb25zdCBpc0FjdGl2ZT10LnN0YXR1cz09PSJhY3RpdmUiOwogICAgY29uc3QgcGxhdExhYmVsPWxhYmVsc1t0LnBsYXRmb3JtXXx8dC5wbGF0Zm9ybTsKICAgIGNvbnN0IGVyckxpbmU9dC5sYXN0RXJyb3I/JzxwIHN0eWxlPSJjb2xvcjojZjBiMGIwIj5IYXRhOiAnK3QubGFzdEVycm9yKyc8L3A+JzonJzsKICAgIGQuaW5uZXJIVE1MPSc8ZGl2IGNsYXNzPSJtZXRhIj48c3Ryb25nPicrcGxhdExhYmVsKycgwrcgJyt0LmFjY291bnQrJzwvc3Ryb25nPjxwPkhlZGVmOiAnK3QudGFyZ2V0KycgwrcgQXJhbMSxazogJyt0LmRlbGF5Kycgc24gwrcgQmHFn2FyxLFsxLEgR8O2bmRlcmltOiAnKyh0LnNlbnRDb3VudHx8MCkrJyDCtyBUdXI6ICcrKHQubG9vcENvdW50fHwwKSsnPC9wPicrZXJyTGluZSsnPHA+PHNwYW4gY2xhc3M9ImRvdCAnKyhpc0FjdGl2ZT8ib24iOiIiKSsnIj48L3NwYW4+JysoaXNBY3RpdmU/IkFrdGlmIjoiRHVyZHVydWxkdSIpKyc8L3A+PC9kaXY+PGRpdiBjbGFzcz0iYm90YWN0aW9ucyI+PGJ1dHRvbiBjbGFzcz0iYnRuIHNlY29uZGFyeSBzbWFsbCBub3ciPsWeaW1kaSBHw7ZuZGVyPC9idXR0b24+PGJ1dHRvbiBjbGFzcz0iYnRuIHNlY29uZGFyeSBzbWFsbCB0b2dnbGUiPicrKGlzQWN0aXZlPyJEdXJkdXIiOiJCYcWfbGF0IikrJzwvYnV0dG9uPjxidXR0b24gY2xhc3M9ImJ0biBzZWNvbmRhcnkgc21hbGwgcmVtb3ZlIj5TaWw8L2J1dHRvbj48L2Rpdj4nOwogICAgZC5xdWVyeVNlbGVjdG9yKCIubm93Iikub25jbGljaz1hc3luYygpPT57CiAgICAgIHN0YXRlLmJ1c3k9dHJ1ZTsKICAgICAgdHJ5ewogICAgICAgIGNvbnN0IGN0cmw9bmV3IEFib3J0Q29udHJvbGxlcigpOwogICAgICAgIGNvbnN0IHRtPXNldFRpbWVvdXQoKCk9PmN0cmwuYWJvcnQoKSw0NTAwMCk7CiAgICAgICAgY29uc3Qgcj1hd2FpdCBmZXRjaCgiL2FwaS90YXNrcy8iK3QuaWQrIi9zZW5kLW5vdyIse21ldGhvZDoiUE9TVCIsc2lnbmFsOmN0cmwuc2lnbmFsfSk7CiAgICAgICAgY2xlYXJUaW1lb3V0KHRtKTsKICAgICAgICBjb25zdCByZXNKc29uPWF3YWl0IHIuanNvbigpOwogICAgICAgIHN0YXRlLnRhc2tzPXJlc0pzb24udGFza3N8fHN0YXRlLnRhc2tzOwogICAgICAgIHJlbmRlclRhc2tzKCk7CiAgICAgICAgaWYocmVzSnNvbi5zZW5kUmVzdWx0ICYmIHJlc0pzb24uc2VuZFJlc3VsdC5vaz09PWZhbHNlKXsKICAgICAgICAgIHNob3dGZWVkYmFjaygiR8O2bmRlcmltIGJhxZ9hcsSxc8SxejogIisocmVzSnNvbi5zZW5kUmVzdWx0LmVycm9yfHwiQmlsaW5tZXllbiBoYXRhIiksdHJ1ZSk7CiAgICAgICAgfWVsc2UgaWYocmVzSnNvbi5zZW5kUmVzdWx0ICYmIHJlc0pzb24uc2VuZFJlc3VsdC5vaz09PXRydWUpewogICAgICAgICAgc2hvd0ZlZWRiYWNrKCJNZXNhaiBpbGV0aWxkaSAoIisocmVzSnNvbi5zZW5kUmVzdWx0LmppZHx8dC50YXJnZXQpKyIpLiIpOwogICAgICAgIH0KICAgICAgfWZpbmFsbHl7c3RhdGUuYnVzeT1mYWxzZTt9CiAgICB9OwogICAgZC5xdWVyeVNlbGVjdG9yKCIudG9nZ2xlIikub25jbGljaz1hc3luYygpPT57CiAgICAgIGNvbnN0IGJ0bj1kLnF1ZXJ5U2VsZWN0b3IoIi50b2dnbGUiKTsKICAgICAgYnRuLmRpc2FibGVkPXRydWU7c3RhdGUuYnVzeT10cnVlOwogICAgICB0cnl7CiAgICAgICAgY29uc3Qgcj1hd2FpdCBmZXRjaCgiL2FwaS90YXNrcy8iK3QuaWQrIi90b2dnbGUiLHttZXRob2Q6IlBPU1QifSk7CiAgICAgICAgY29uc3QgZD1hd2FpdCByLmpzb24oKTsKICAgICAgICBzdGF0ZS50YXNrcz1kLnRhc2tzfHxzdGF0ZS50YXNrczsKICAgICAgICByZW5kZXJUYXNrcygpOwogICAgICB9ZmluYWxseXtzdGF0ZS5idXN5PWZhbHNlO30KICAgIH07CiAgICBkLnF1ZXJ5U2VsZWN0b3IoIi5yZW1vdmUiKS5vbmNsaWNrPWFzeW5jKCk9PnsKICAgICAgc3RhdGUuYnVzeT10cnVlOwogICAgICB0cnl7CiAgICAgICAgY29uc3Qgcj1hd2FpdCBmZXRjaCgiL2FwaS90YXNrcy8iK3QuaWQse21ldGhvZDoiREVMRVRFIn0pOwogICAgICAgIGNvbnN0IGQ9YXdhaXQgci5qc29uKCk7CiAgICAgICAgc3RhdGUudGFza3M9ZC50YXNrc3x8c3RhdGUudGFza3M7CiAgICAgICAgcmVuZGVyVGFza3MoKTsKICAgICAgfWZpbmFsbHl7c3RhdGUuYnVzeT1mYWxzZTt9CiAgICB9OwogICAgZWwuYXBwZW5kKGQpOwogIH0pOwp9CgpzeW5jU3RhdGUoKTsKc2V0SW50ZXJ2YWwoc3luY1N0YXRlLCA1MDAwKTsKPC9zY3JpcHQ+PC9ib2R5PjwvaHRtbD4=", "base64").toString("utf8");

app.get("/", (_req, res) => {
  res.type("html").send(HTML_PAGE);
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`GÜNEY TOOL v3.4.0 listening on ${PORT}`);
});
