const express = require('express');
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore
} = require('@whiskeysockets/baileys');

const app = express();
app.use(express.json({ limit: '25mb' }));

const PORT = process.env.PORT || 3000;

// Kalici veri dizini secimi:
// Oncelik: RAILWAY_VOLUME_MOUNT_PATH -> /data -> ./data
function resolveDataDir() {
  if (process.env.RAILWAY_VOLUME_MOUNT_PATH) {
    return process.env.RAILWAY_VOLUME_MOUNT_PATH;
  }
  if (fs.existsSync('/data')) {
    return '/data';
  }
  return path.join(__dirname, 'data');
}

const DATA_DIR = resolveDataDir();
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const DB_BAK_FILE = path.join(DATA_DIR, 'db.bak.json');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });

let db = {
  accounts: [],
  bots: [],
  logs: [],
  totalSent: 0
};

function isValidDB(obj) {
  return obj && typeof obj === 'object' && Array.isArray(obj.accounts) && Array.isArray(obj.bots);
}

function loadDB() {
  const candidates = [DB_FILE, DB_BAK_FILE];
  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) {
        const raw = fs.readFileSync(file, 'utf8');
        if (!raw || !raw.trim()) continue;
        const parsed = JSON.parse(raw);
        if (isValidDB(parsed)) {
          db = {
            accounts: parsed.accounts,
            bots: parsed.bots,
            logs: Array.isArray(parsed.logs) ? parsed.logs : [],
            totalSent: Number(parsed.totalSent) || 0
          };
          if (file === DB_BAK_FILE && !fs.existsSync(DB_FILE)) {
            fs.copyFileSync(DB_BAK_FILE, DB_FILE);
          }
          return;
        }
      }
    } catch (err) {
      console.error(`DB okuma hatasi (${file}):`, err.message);
    }
  }
}

// Atomik ve yedekli kayit (temp dosya -> rename + yedek kopya)
let saveTimer = null;
function saveDB(immediate = false) {
  const writeNow = () => {
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      const payload = JSON.stringify(db, null, 2);
      const tmpFile = DB_FILE + '.tmp';
      fs.writeFileSync(tmpFile, payload, 'utf8');
      fs.renameSync(tmpFile, DB_FILE);
      fs.writeFileSync(DB_BAK_FILE, payload, 'utf8');
    } catch (e) {
      console.error('DB kayit hatasi:', e.message);
    }
  };

  if (immediate) {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    writeNow();
    return;
  }

  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    writeNow();
  }, 500);
}

function addLog(type, message) {
  const time = new Date().toLocaleTimeString('tr-TR', { timeZone: 'Europe/Istanbul' });
  db.logs.unshift({ time, type, message });
  if (db.logs.length > 200) db.logs.length = 200;
  saveDB();
}

loadDB();
saveDB(true);

const sockets = new Map();       // accountId -> sock
const botTimers = new Map();     // botId -> { active: boolean }
const startingAccounts = new Set(); // ayni anda cift baslatmayi onler
const logger = pino({ level: 'silent' });
const sleep = (ms) => new Promise(res => setTimeout(res, ms));

function normalizePhone(phone) {
  return String(phone || '').replace(/\D/g, '');
}

function formatJid(target) {
  const clean = String(target || '').trim();
  if (!clean) return null;
  if (clean.includes('@g.us') || clean.includes('@s.whatsapp.net') || clean.includes('@lid')) {
    return clean;
  }
  if (clean.startsWith('120363') || clean.includes('-')) {
    return clean.replace(/[^0-9-]/g, '') + '@g.us';
  }
  const digits = clean.replace(/\D/g, '');
  return digits ? `${digits}@s.whatsapp.net` : null;
}

// Hesaptaki tum WhatsApp gruplarini otomatik cek ve kalici sakla
async function fetchAccountGroups(accountId, silent = false) {
  const acc = db.accounts.find(a => a.id === accountId);
  const sock = sockets.get(accountId);
  if (!acc || !sock || acc.status !== 'connected') {
    return acc?.groups || [];
  }

  try {
    const rawGroups = await sock.groupFetchAllParticipating();
    const list = Object.values(rawGroups || {})
      .filter(g => g && g.id)
      .map(g => ({
        id: g.id,
        subject: g.subject || g.id,
        size: Array.isArray(g.participants) ? g.participants.length : 0
      }));

    if (list.length > 0 || !Array.isArray(acc.groups) || acc.groups.length === 0) {
      acc.groups = list;
      saveDB(true);
    }

    if (!silent) {
      addLog('success', `[${acc.name}] ${acc.groups.length} grup senkronize edildi.`);
    }
    return acc.groups;
  } catch (err) {
    if (!silent) {
      addLog('error', `[${acc.name}] Grup cekme hatasi: ${err.message}`);
    }
    return acc.groups || [];
  }
}

async function startAccountSession(accountId, requestPairing = false) {
  if (startingAccounts.has(accountId)) return;
  startingAccounts.add(accountId);

  try {
    const acc = db.accounts.find(a => a.id === accountId);
    if (!acc) return;
    if (!Array.isArray(acc.groups)) acc.groups = [];

    if (sockets.has(accountId)) {
      try {
        sockets.get(accountId).end(undefined);
      } catch (_) {}
      sockets.delete(accountId);
    }

    const sessionPath = path.join(SESSIONS_DIR, accountId);
    if (!fs.existsSync(sessionPath)) fs.mkdirSync(sessionPath, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const { version } = await fetchLatestBaileysVersion();

    acc.status = 'connecting';
    saveDB();

    const sock = makeWASocket({
      version,
      logger,
      printQRInTerminal: false,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger)
      },
      browser: ['Ubuntu', 'Chrome', '20.0.04'],
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    sockets.set(accountId, sock);

    if (requestPairing && !sock.authState.creds.registered) {
      const phoneDigits = normalizePhone(acc.phone);
      if (phoneDigits.length >= 10) {
        setTimeout(async () => {
          try {
            const currentSock = sockets.get(accountId);
            const currentAcc = db.accounts.find(a => a.id === accountId);
            if (!currentSock || !currentAcc) return;
            const code = await currentSock.requestPairingCode(phoneDigits);
            const formattedCode = code?.match(/.{1,4}/g)?.join('-') || code;
            currentAcc.pairingCode = formattedCode;
            currentAcc.status = 'pairing';
            saveDB(true);
            addLog('info', `[${currentAcc.name}] Eslesme kodu olusturuldu: ${formattedCode}`);
          } catch (err) {
            const currentAcc = db.accounts.find(a => a.id === accountId);
            if (currentAcc) {
              currentAcc.status = 'error';
              saveDB(true);
            }
            addLog('error', `[${acc.name}] Eslesme kodu hatasi: ${err.message}`);
          }
        }, 2500);
      }
    }

    sock.ev.on('creds.update', async () => {
      await saveCreds();
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect } = update;
      const currentAcc = db.accounts.find(a => a.id === accountId);
      if (!currentAcc) return;

      if (connection === 'open') {
        currentAcc.status = 'connected';
        currentAcc.pairingCode = null;
        currentAcc.lastConnected = new Date().toISOString();
        saveDB(true);
        addLog('success', `[${currentAcc.name}] WhatsApp baglantisi aktif.`);

        setTimeout(() => {
          fetchAccountGroups(accountId, false);
        }, 1500);

        db.bots
          .filter(b => b.accountId === accountId && b.running)
          .forEach(b => startBotLoop(b.id));
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;

        sockets.delete(accountId);

        if (loggedOut) {
          currentAcc.status = 'logged_out';
          currentAcc.pairingCode = null;
          saveDB(true);
          addLog('warn', `[${currentAcc.name}] Oturum kapandi. Kayit korundu; "Kod" ile yeniden baglayabilirsiniz.`);
        } else {
          currentAcc.status = 'reconnecting';
          saveDB();
          addLog('warn', `[${currentAcc.name}] Baglanti koptu, yeniden baglaniliyor...`);
          setTimeout(() => {
            if (db.accounts.some(a => a.id === accountId)) {
              startAccountSession(accountId, false);
            }
          }, 4000);
        }
      }
    });
  } finally {
    startingAccounts.delete(accountId);
  }
}

// Sonsuz Dongu Botu: Kullanici "Durdur" veya "Sil" demedikce durmaz
async function startBotLoop(botId) {
  const bot = db.bots.find(b => b.id === botId);
  if (!bot) return;

  bot.running = true;
  saveDB(true);

  if (botTimers.get(botId)?.active) return;
  const controller = { active: true };
  botTimers.set(botId, controller);

  addLog('info', `[Bot: ${bot.name}] Sonsuz dongu aktif.`);

  while (controller.active) {
    const currentBot = db.bots.find(b => b.id === botId);
    if (!currentBot || !currentBot.running) {
      controller.active = false;
      break;
    }

    const sock = sockets.get(currentBot.accountId);
    const acc = db.accounts.find(a => a.id === currentBot.accountId);

    if (!sock || !acc || acc.status !== 'connected') {
      await sleep(3000);
      continue;
    }

    let targetList = [];
    if (currentBot.targetMode === 'all_groups') {
      const latestGroups = await fetchAccountGroups(currentBot.accountId, true);
      targetList = latestGroups.map(g => g.id);
    } else if (Array.isArray(currentBot.targets) && currentBot.targets.length > 0) {
      targetList = currentBot.targets.map(formatJid).filter(Boolean);
    } else {
      const singleJid = formatJid(currentBot.target);
      if (singleJid) targetList = [singleJid];
    }

    const lines = (currentBot.messages || []).filter(m => m && String(m).trim().length > 0);

    if (targetList.length === 0 || lines.length === 0) {
      await sleep(4000);
      continue;
    }

    if (typeof currentBot.targetIndex !== 'number' || currentBot.targetIndex >= targetList.length) {
      currentBot.targetIndex = 0;
    }
    const jid = targetList[currentBot.targetIndex];

    if (typeof currentBot.msgIndex !== 'number' || currentBot.msgIndex >= lines.length) {
      currentBot.msgIndex = 0;
    }

    let textToSend = String(lines[currentBot.msgIndex]);
    if (currentBot.prefixActive && currentBot.prefix) {
      textToSend = `${currentBot.prefix} ${textToSend}`;
    }

    try {
      const typingMs = Math.max(0, Number(currentBot.typingMs) || 0);
      if (typingMs > 0) {
        await sock.sendPresenceUpdate('composing', jid);
        await sleep(typingMs);
        await sock.sendPresenceUpdate('paused', jid);
      }

      await sock.sendMessage(jid, { text: textToSend });

      currentBot.sent = (currentBot.sent || 0) + 1;
      currentBot.msgIndex += 1;
      currentBot.targetIndex += 1;

      if (currentBot.msgIndex >= lines.length) {
        currentBot.msgIndex = 0;
        currentBot.loops = (currentBot.loops || 0) + 1;
      }
      if (currentBot.targetIndex >= targetList.length) {
        currentBot.targetIndex = 0;
      }

      db.totalSent = (db.totalSent || 0) + 1;
      saveDB();
    } catch (err) {
      currentBot.errors = (currentBot.errors || 0) + 1;
      currentBot.targetIndex += 1;
      if (currentBot.targetIndex >= targetList.length) {
        currentBot.targetIndex = 0;
      }
      saveDB();
      addLog('error', `[Bot: ${currentBot.name}] Hata (dongu suruyor): ${err.message}`);
      await sleep(2000);
    }

    const intervalMs = Math.max(250, Number(currentBot.intervalMs) || 1000);
    await sleep(intervalMs);
  }

  botTimers.delete(botId);
}

function stopBotLoop(botId) {
  const bot = db.bots.find(b => b.id === botId);
  if (bot) {
    bot.running = false;
    saveDB(true);
    addLog('warn', `[Bot: ${bot.name}] Durduruldu (kayit silinmedi).`);
  }
  const controller = botTimers.get(botId);
  if (controller) {
    controller.active = false;
  }
}

async function bootstrap() {
  for (const acc of db.accounts) {
    if (!Array.isArray(acc.groups)) acc.groups = [];
    const sessionPath = path.join(SESSIONS_DIR, acc.id, 'creds.json');
    if (fs.existsSync(sessionPath)) {
      startAccountSession(acc.id, false);
    } else {
      acc.status = 'disconnected';
    }
  }
  saveDB(true);

  for (const bot of db.bots) {
    if (bot.running) {
      startBotLoop(bot.id);
    }
  }
}

function gracefulShutdown(signal) {
  console.log(`${signal} alindi, veriler kaydediliyor...`);
  saveDB(true);
  process.exit(0);
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// ================= API ENDPOINTS =================

app.get('/api/state', (req, res) => {
  const activeBots = db.bots.filter(b => b.running).length;
  res.json({
    storagePath: DATA_DIR,
    stats: {
      accountCount: db.accounts.length,
      connectedCount: db.accounts.filter(a => a.status === 'connected').length,
      totalBots: db.bots.length,
      activeBots,
      totalSent: db.totalSent || 0
    },
    accounts: db.accounts,
    bots: db.bots,
    logs: db.logs
  });
});

app.post('/api/accounts', async (req, res) => {
  const { name, phone } = req.body;
  const cleanPhone = normalizePhone(phone);
  if (!cleanPhone || cleanPhone.length < 10) {
    return res.status(400).json({ error: 'Gecerli telefon numarasi girin (Ornek: 905551234567)' });
  }

  const id = 'acc_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  const account = {
    id,
    name: (name || '').trim() || `+${cleanPhone}`,
    phone: cleanPhone,
    status: 'connecting',
    pairingCode: null,
    lastConnected: null,
    groups: []
  };

  db.accounts.push(account);
  saveDB(true);
  addLog('info', `Yeni hesap eklendi: ${account.name} (+${cleanPhone})`);

  startAccountSession(id, true);
  res.json({ ok: true, account });
});

app.post('/api/accounts/:id/fetch-groups', async (req, res) => {
  const acc = db.accounts.find(a => a.id === req.params.id);
  if (!acc) return res.status(404).json({ error: 'Hesap bulunamadi' });
  const groups = await fetchAccountGroups(acc.id, false);
  res.json({ ok: true, groups });
});

app.post('/api/accounts/:id/pair', async (req, res) => {
  const acc = db.accounts.find(a => a.id === req.params.id);
  if (!acc) return res.status(404).json({ error: 'Hesap bulunamadi' });

  const sessionPath = path.join(SESSIONS_DIR, acc.id);
  if (fs.existsSync(sessionPath)) {
    fs.rmSync(sessionPath, { recursive: true, force: true });
  }
  acc.pairingCode = null;
  acc.status = 'connecting';
  saveDB(true);

  startAccountSession(acc.id, true);
  res.json({ ok: true });
});

app.delete('/api/accounts/:id', (req, res) => {
  const id = req.params.id;
  const acc = db.accounts.find(a => a.id === id);
  if (sockets.has(id)) {
    try { sockets.get(id).end(undefined); } catch (_) {}
    sockets.delete(id);
  }
  const sessionPath = path.join(SESSIONS_DIR, id);
  if (fs.existsSync(sessionPath)) {
    fs.rmSync(sessionPath, { recursive: true, force: true });
  }
  db.accounts = db.accounts.filter(a => a.id !== id);
  saveDB(true);
  addLog('warn', `Hesap kullanici tarafindan silindi: ${acc?.name || id}`);
  res.json({ ok: true });
});

app.post('/api/bots', (req, res) => {
  const { name, accountId, targetMode, target, targets, messages, intervalMs, typingMs, prefix, prefixActive } = req.body;
  if (!name || !accountId) {
    return res.status(400).json({ error: 'Bot adi ve gonderici hesap zorunludur.' });
  }

  const msgList = Array.isArray(messages)
    ? messages
    : String(messages || '').split('\n').map(s => s.trim()).filter(Boolean);

  if (msgList.length === 0) {
    return res.status(400).json({ error: 'En az 1 mesaj girmelisiniz.' });
  }

  const mode = targetMode || 'single';
  const targetArray = Array.isArray(targets) ? targets.filter(Boolean) : [];
  const primaryTarget = String(target || targetArray[0] || '').trim();

  if (mode !== 'all_groups' && !primaryTarget && targetArray.length === 0) {
    return res.status(400).json({ error: 'Hedef secin veya girin.' });
  }

  const bot = {
    id: 'bot_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
    name: String(name).trim(),
    accountId,
    targetMode: mode,
    target: mode === 'all_groups' ? 'TUM GRUPLAR (Otomatik)' : (targetArray.length > 1 ? `${targetArray.length} Grup/Hedef` : primaryTarget),
    targets: targetArray,
    messages: msgList,
    intervalMs: Math.max(250, Number(intervalMs) || 1000),
    typingMs: Math.max(0, Number(typingMs) || 2000),
    prefix: String(prefix || '').trim(),
    prefixActive: Boolean(prefixActive),
    running: true,
    sent: 0,
    errors: 0,
    loops: 0,
    msgIndex: 0,
    targetIndex: 0
  };

  db.bots.push(bot);
  saveDB(true);
  startBotLoop(bot.id);
  res.json({ ok: true, bot });
});

app.post('/api/bots/:id/toggle', (req, res) => {
  const bot = db.bots.find(b => b.id === req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot bulunamadi' });

  if (bot.running) {
    stopBotLoop(bot.id);
  } else {
    startBotLoop(bot.id);
  }
  res.json({ ok: true, running: bot.running });
});

app.delete('/api/bots/:id', (req, res) => {
  const id = req.params.id;
  const bot = db.bots.find(b => b.id === id);
  stopBotLoop(id);
  db.bots = db.bots.filter(b => b.id !== id);
  saveDB(true);
  addLog('warn', `Bot kullanici tarafindan silindi: ${bot?.name || id}`);
  res.json({ ok: true });
});

app.delete('/api/logs', (req, res) => {
  db.logs = [];
  saveDB(true);
  res.json({ ok: true });
});

// ================= FRONTEND =================
const HTML_UI = `<!DOCTYPE html>
<html lang="tr">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <title>WP Multi-Bot Kontrol Paneli</title>
  <style>
    :root {
      --bg: #0c0c10;
      --card: #13131a;
      --card-inner: #181822;
      --input: #1b1b26;
      --border: #262635;
      --purple: #7c3aed;
      --gold: #e5b869;
      --green: #10b981;
      --amber: #f59e0b;
      --red: #ef4444;
      --text: #f3f4f6;
      --muted: #8b8d9e;
    }

    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { background: var(--bg); color: var(--text); min-height: 100vh; padding-bottom: 40px; }
    .container { max-width: 540px; margin: 0 auto; padding: 14px; }

    .top-bar {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 6px;
      text-align: center;
      padding: 8px 4px;
      border-bottom: 1px solid var(--border);
      font-size: 11px;
      color: var(--muted);
      letter-spacing: 0.5px;
    }
    .top-bar strong { display: block; color: var(--text); font-size: 14px; margin-top: 2px; }

    .hero-counter { text-align: center; padding: 24px 0 18px; }
    .hero-counter .big-num {
      font-size: 40px;
      font-weight: 800;
      background: linear-gradient(90deg, #b88ce8, #f2c374);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
      letter-spacing: 1px;
    }
    .hero-counter .sub-label { font-size: 11px; color: var(--muted); letter-spacing: 1.5px; margin-top: 4px; }

    .tabs {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 10px;
      margin-bottom: 20px;
    }
    .tab-btn {
      background: var(--card-inner);
      color: var(--text);
      border: 1px solid var(--border);
      padding: 10px 18px;
      border-radius: 12px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: 0.2s;
    }
    .tab-btn.active {
      background: linear-gradient(135deg, #7c3aed, #6324d6);
      border-color: #8b5cf6;
      box-shadow: 0 4px 16px rgba(124, 58, 237, 0.35);
    }

    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 18px;
      padding: 16px;
      margin-bottom: 16px;
    }
    .card-title {
      font-size: 12px;
      font-weight: 700;
      color: var(--muted);
      letter-spacing: 0.8px;
      margin-bottom: 14px;
      display: flex;
      align-items: center;
      gap: 6px;
      text-transform: uppercase;
    }

    .form-group { margin-bottom: 13px; }
    .form-label { display: block; font-size: 12px; color: #c4c6d4; margin-bottom: 6px; font-weight: 500; }
    .form-control {
      width: 100%;
      background: var(--input);
      border: 1px solid var(--border);
      color: var(--text);
      border-radius: 10px;
      padding: 11px 12px;
      font-size: 13px;
      outline: none;
    }
    .form-control:focus { border-color: var(--purple); }
    textarea.form-control { min-height: 92px; resize: vertical; font-family: monospace; }

    .row-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }

    .group-picker {
      background: #101018;
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 10px;
      max-height: 170px;
      overflow-y: auto;
      margin-top: 8px;
    }
    .group-check-row {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 4px;
      border-bottom: 1px solid rgba(255,255,255,0.04);
      font-size: 12px;
      color: #d1d5db;
    }
    .group-check-row:last-child { border-bottom: none; }

    .prefix-row { display: flex; align-items: center; gap: 12px; }
    .switch-wrap { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--muted); }
    .switch { position: relative; display: inline-block; width: 42px; height: 24px; }
    .switch input { opacity: 0; width: 0; height: 0; }
    .slider {
      position: absolute; cursor: pointer; inset: 0;
      background-color: #2c2c3d; transition: .25s; border-radius: 24px;
    }
    .slider:before {
      position: absolute; content: ""; height: 18px; width: 18px;
      left: 3px; bottom: 3px; background-color: white; transition: .25s; border-radius: 50%;
    }
    input:checked + .slider { background-color: var(--purple); }
    input:checked + .slider:before { transform: translateX(18px); }

    .btn-primary {
      width: 100%;
      background: linear-gradient(90deg, #7c3aed, #8b5cf6);
      color: #fff;
      border: none;
      border-radius: 12px;
      padding: 13px;
      font-size: 14px;
      font-weight: 700;
      cursor: pointer;
      margin-top: 6px;
      transition: 0.2s;
    }
    .btn-primary:hover { opacity: 0.92; }

    .list-item {
      background: var(--card-inner);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 14px;
      margin-bottom: 10px;
    }
    .item-header { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 8px; }
    .item-title { font-size: 15px; font-weight: 700; color: #c084fc; display: flex; align-items: center; gap: 7px; }
    .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
    .dot.on { background: var(--green); box-shadow: 0 0 8px var(--green); }
    .dot.off { background: #6b7280; }
    .dot.warn { background: var(--amber); }

    .actions { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
    .btn-sm {
      border: none; border-radius: 8px; padding: 7px 11px;
      font-size: 12px; font-weight: 700; color: #fff; cursor: pointer;
      display: inline-flex; align-items: center; gap: 4px;
    }
    .btn-stop { background: #d97706; }
    .btn-start { background: #10b981; }
    .btn-del { background: #dc2626; padding: 7px 10px; }
    .btn-pair { background: var(--purple); }
    .btn-groups { background: #2563eb; }

    .item-meta { font-size: 12px; color: var(--muted); line-height: 1.6; word-break: break-all; }
    .item-stats { font-size: 12px; color: #9ca3af; margin-top: 6px; padding-top: 6px; border-top: 1px solid rgba(255,255,255,0.05); }

    .pairing-box {
      margin-top: 10px;
      background: #101018;
      border: 1px dashed var(--purple);
      border-radius: 10px;
      padding: 10px;
      text-align: center;
    }
    .pairing-code { font-size: 22px; font-weight: 800; letter-spacing: 3px; color: var(--gold); margin-top: 4px; }

    .log-line { font-family: monospace; font-size: 11.5px; padding: 6px 0; border-bottom: 1px solid var(--border); color: #cbd5e1; }
    .log-time { color: var(--muted); margin-right: 6px; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <div class="container">
    <div class="top-bar">
      <div>HESAP<strong id="stat-acc">0</strong></div>
      <div>BAGLI WP<strong id="stat-conn">0</strong></div>
      <div>TOPLAM BOT<strong id="stat-bots">0</strong></div>
      <div>AKTIF BOT<strong id="stat-active">0</strong></div>
    </div>

    <div class="hero-counter">
      <div class="big-num" id="stat-sent">0</div>
      <div class="sub-label">TOPLAM GONDERI</div>
    </div>

    <div class="tabs">
      <button class="tab-btn" id="tab-accounts" onclick="switchTab('accounts')">👤 Hesaplar</button>
      <button class="tab-btn active" id="tab-bots" onclick="switchTab('bots')">🤖 Botlar</button>
      <button class="tab-btn" id="tab-logs" onclick="switchTab('logs')">📋 Loglar</button>
    </div>

    <!-- HESAPLAR -->
    <div id="view-accounts" class="hidden">
      <div class="card">
        <div class="card-title">+ SINIRSIZ WHATSAPP HESABI EKLE (ESLESME KODU)</div>
        <div class="form-group">
          <label class="form-label">Hesap Etiketi</label>
          <input type="text" id="acc-name" class="form-control" placeholder="Ornek: Hesap 1" />
        </div>
        <div class="form-group">
          <label class="form-label">Telefon Numarasi (Ulke kodu ile, + olmadan)</label>
          <input type="text" id="acc-phone" class="form-control" placeholder="905551234567" />
        </div>
        <button class="btn-primary" onclick="addAccount()">+ Hesap Ekle & Eslesme Kodu Al</button>
      </div>

      <div class="card">
        <div class="card-title">📱 KALICI WHATSAPP HESAPLARI & OTOMATIK GRUPLAR</div>
        <div id="accounts-list"></div>
      </div>
    </div>

    <!-- BOTLAR -->
    <div id="view-bots">
      <div class="card">
        <div class="card-title">+ YENI SONSUZ DONGU BOTU EKLE</div>

        <div class="form-group">
          <label class="form-label">👑 Bot Adi</label>
          <input type="text" id="bot-name" class="form-control" placeholder="sonsuz_grup_bot" />
        </div>

        <div class="form-group">
          <label class="form-label">📱 Gonderici WP Hesabi</label>
          <select id="bot-account" class="form-control" onchange="renderGroupChecklist()"></select>
        </div>

        <div class="form-group">
          <label class="form-label">🎯 Hedef Modu</label>
          <select id="bot-target-mode" class="form-control" onchange="onTargetModeChange()">
            <option value="all_groups">🌐 Hesaptaki TUM Gruplara Otomatik Dongu</option>
            <option value="selected_groups">👥 Otomatik Cekilen Gruplardan Secili Olanlar</option>
            <option value="single">💬 Tek Numara veya Grup ID</option>
          </select>
        </div>

        <div id="wrap-selected-groups" class="form-group hidden">
          <label class="form-label">Otomatik Cekilen Gruplar</label>
          <div id="group-checklist" class="group-picker"></div>
        </div>

        <div id="wrap-single-target" class="form-group hidden">
          <label class="form-label">Hedef Numara veya Grup ID</label>
          <input type="text" id="bot-target" class="form-control" placeholder="905551234567 veya 120363043211234@g.us" />
        </div>

        <div class="form-group">
          <label class="form-label">📝 Mesajlar (Her satir bir mesaj - sonsuz doner)</label>
          <textarea id="bot-messages" class="form-control" placeholder="Mesaj 1&#10;Mesaj 2&#10;Mesaj 3"></textarea>
        </div>

        <div class="row-2">
          <div class="form-group">
            <label class="form-label">⏱ Aralik (ms)</label>
            <input type="number" id="bot-interval" class="form-control" value="1500" />
          </div>
          <div class="form-group">
            <label class="form-label">✍️ Typing (ms)</label>
            <input type="number" id="bot-typing" class="form-control" value="1500" />
          </div>
        </div>

        <div class="form-group">
          <label class="form-label">🏷 Prefix</label>
          <div class="prefix-row">
            <input type="text" id="bot-prefix" class="form-control" placeholder="@tag" />
            <div class="switch-wrap">
              <span>Aktif</span>
              <label class="switch">
                <input type="checkbox" id="bot-prefix-active" checked />
                <span class="slider"></span>
              </label>
            </div>
          </div>
        </div>

        <button class="btn-primary" onclick="addBot()">+ Sonsuz Dongu Botunu Baslat</button>
      </div>

      <div class="card">
        <div class="card-title">🤖 KALICI BOT LISTESI</div>
        <div id="bots-list"></div>
      </div>
    </div>

    <!-- LOGLAR -->
    <div id="view-logs" class="hidden">
      <div class="card">
        <div class="card-title" style="justify-content: space-between;">
          <span>📋 SISTEM LOGLARI</span>
          <button class="btn-sm btn-del" onclick="clearLogs()">Temizle</button>
        </div>
        <div id="logs-list"></div>
      </div>
    </div>
  </div>

  <script>
    let latestAccounts = [];

    function switchTab(tab) {
      ['accounts', 'bots', 'logs'].forEach(t => {
        document.getElementById('view-' + t).classList.toggle('hidden', t !== tab);
        document.getElementById('tab-' + t).classList.toggle('active', t === tab);
      });
    }

    function onTargetModeChange() {
      const mode = document.getElementById('bot-target-mode').value;
      document.getElementById('wrap-selected-groups').classList.toggle('hidden', mode !== 'selected_groups');
      document.getElementById('wrap-single-target').classList.toggle('hidden', mode !== 'single');
      if (mode === 'selected_groups') renderGroupChecklist();
    }

    function formatNumber(n) {
      return Number(n || 0).toLocaleString('tr-TR');
    }

    async function fetchState() {
      try {
        const res = await fetch('/api/state');
        const data = await res.json();
        latestAccounts = data.accounts || [];

        document.getElementById('stat-acc').textContent = data.stats.accountCount;
        document.getElementById('stat-conn').textContent = data.stats.connectedCount;
        document.getElementById('stat-bots').textContent = data.stats.totalBots;
        document.getElementById('stat-active').textContent = data.stats.activeBots;
        document.getElementById('stat-sent').textContent = formatNumber(data.stats.totalSent);

        renderAccounts(latestAccounts);
        renderAccountSelect(latestAccounts);
        renderBots(data.bots || [], latestAccounts);
        renderLogs(data.logs || []);
      } catch (e) {}
    }

    function renderAccountSelect(accounts) {
      const sel = document.getElementById('bot-account');
      const prev = sel.value;
      if (accounts.length === 0) {
        sel.innerHTML = '<option value="">Once Hesaplar sekmesinden WP ekleyin</option>';
        return;
      }
      sel.innerHTML = accounts.map(a => {
        const gCount = (a.groups || []).length;
        return `<option value="${a.id}">${a.name} (+${a.phone}) - ${gCount} Grup</option>`;
      }).join('');
      if (prev && accounts.some(a => a.id === prev)) sel.value = prev;
    }

    function renderGroupChecklist() {
      const accId = document.getElementById('bot-account').value;
      const box = document.getElementById('group-checklist');
      const acc = latestAccounts.find(a => a.id === accId);
      const groups = acc?.groups || [];
      if (!acc || groups.length === 0) {
        box.innerHTML = '<div class="item-meta">Bu hesap icin henuz cekilmis grup yok.</div>';
        return;
      }
      box.innerHTML = groups.map(g => `
        <label class="group-check-row">
          <input type="checkbox" class="grp-cb" value="${g.id}" checked />
          <span><strong>${g.subject}</strong> (${g.size} uye)</span>
        </label>
      `).join('');
    }

    function renderAccounts(accounts) {
      const box = document.getElementById('accounts-list');
      if (accounts.length === 0) {
        box.innerHTML = '<div class="item-meta">Henuz kayitli WhatsApp hesabi yok.</div>';
        return;
      }
      box.innerHTML = accounts.map(a => {
        const dotClass = a.status === 'connected' ? 'on' : (a.status === 'pairing' || a.status === 'connecting' ? 'warn' : 'off');
        const gList = a.groups || [];
        return `
          <div class="list-item">
            <div class="item-header">
              <div class="item-title"><span class="dot ${dotClass}"></span> ${a.name}</div>
              <div class="actions">
                <button class="btn-sm btn-groups" onclick="fetchGroups('${a.id}')">📥 Gruplari Cek (${gList.length})</button>
                <button class="btn-sm btn-pair" onclick="rePair('${a.id}')">🔑 Kod</button>
                <button class="btn-sm btn-del" onclick="deleteAccount('${a.id}')">🗑</button>
              </div>
            </div>
            <div class="item-meta">📱 +${a.phone} | Durum: <strong>${a.status}</strong></div>
            ${gList.length > 0 ? `
              <div class="item-stats">
                👥 Gruplar: ${gList.slice(0, 6).map(g => g.subject).join(', ')}${gList.length > 6 ? ` +${gList.length - 6} grup daha` : ''}
              </div>
            ` : ''}
            ${a.pairingCode ? `
              <div class="pairing-box">
                <div style="font-size:11px; color:#c4c6d4;">WhatsApp &gt; Bagli Cihazlar &gt; Telefon Numarasiyla Bagla</div>
                <div class="pairing-code">${a.pairingCode}</div>
              </div>
            ` : ''}
          </div>
        `;
      }).join('');
    }

    function renderBots(bots, accounts) {
      const box = document.getElementById('bots-list');
      if (bots.length === 0) {
        box.innerHTML = '<div class="item-meta">Henuz bot olusturulmadi.</div>';
        return;
      }
      const accMap = Object.fromEntries(accounts.map(a => [a.id, a]));
      box.innerHTML = bots.map(b => {
        const acc = accMap[b.accountId];
        const accLabel = acc ? `+${acc.phone}` : 'Hesap Kayitli';
        return `
          <div class="list-item">
            <div class="item-header">
              <div class="item-title"><span class="dot ${b.running ? 'on' : 'off'}"></span> ${b.name}</div>
              <div class="actions">
                <button class="btn-sm ${b.running ? 'btn-stop' : 'btn-start'}" onclick="toggleBot('${b.id}')">
                  ${b.running ? '⏹ Durdur' : '▶ Baslat'}
                </button>
                <button class="btn-sm btn-del" onclick="deleteBot('${b.id}')">🗑</button>
              </div>
            </div>
            <div class="item-meta">
              🎯 ${b.target} | 📝 ${b.messages.length} mesaj | 👤 ${accLabel}
            </div>
            <div class="item-stats">
              📊 Gonderilen: ${formatNumber(b.sent)} &nbsp; Hata: ${b.errors || 0} &nbsp; Dongu: ${b.loops || 0}
            </div>
          </div>
        `;
      }).join('');
    }

    async function fetchGroups(id) {
      await fetch('/api/accounts/' + id + '/fetch-groups', { method: 'POST' });
      fetchState();
    }

    function renderLogs(logs) {
      const box = document.getElementById('logs-list');
      if (!logs || logs.length === 0) {
        box.innerHTML = '<div class="item-meta">Kayitli log yok.</div>';
        return;
      }
      box.innerHTML = logs.map(l =>
        `<div class="log-line"><span class="log-time">[${l.time}]</span>${l.message}</div>`
      ).join('');
    }

    async function addAccount() {
      const name = document.getElementById('acc-name').value;
      const phone = document.getElementById('acc-phone').value;
      const res = await fetch('/api/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, phone })
      });
      const data = await res.json();
      if (!res.ok) return alert(data.error || 'Hata olustu');
      document.getElementById('acc-name').value = '';
      document.getElementById('acc-phone').value = '';
      fetchState();
    }

    async function rePair(id) {
      await fetch('/api/accounts/' + id + '/pair', { method: 'POST' });
      fetchState();
    }

    async function deleteAccount(id) {
      if (!confirm('Bu WhatsApp hesabini ve oturumunu kalici olarak silmek istiyor musunuz?')) return;
      await fetch('/api/accounts/' + id, { method: 'DELETE' });
      fetchState();
    }

    async function addBot() {
      const targetMode = document.getElementById('bot-target-mode').value;
      const checkedGroups = Array.from(document.querySelectorAll('.grp-cb:checked')).map(el => el.value);

      const payload = {
        name: document.getElementById('bot-name').value,
        accountId: document.getElementById('bot-account').value,
        targetMode,
        target: document.getElementById('bot-target').value,
        targets: checkedGroups,
        messages: document.getElementById('bot-messages').value,
        intervalMs: document.getElementById('bot-interval').value,
        typingMs: document.getElementById('bot-typing').value,
        prefix: document.getElementById('bot-prefix').value,
        prefixActive: document.getElementById('bot-prefix-active').checked
      };

      const res = await fetch('/api/bots', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) return alert(data.error || 'Bot eklenemedi');
      document.getElementById('bot-name').value = '';
      document.getElementById('bot-target').value = '';
      document.getElementById('bot-messages').value = '';
      fetchState();
    }

    async function toggleBot(id) {
      await fetch('/api/bots/' + id + '/toggle', { method: 'POST' });
      fetchState();
    }

    async function deleteBot(id) {
      if (!confirm('Botu silmek istiyor musunuz?')) return;
      await fetch('/api/bots/' + id, { method: 'DELETE' });
      fetchState();
    }

    async function clearLogs() {
      await fetch('/api/logs', { method: 'DELETE' });
      fetchState();
    }

    fetchState();
    setInterval(fetchState, 2500);
  </script>
</body>
</html>
`;

app.get('/', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(HTML_UI);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`WP Multi-Bot Paneli ${PORT} portunda aktif. Veri dizini: ${DATA_DIR}`);
  bootstrap();
});
