const express = require('express');
const fs = require('fs');
const path = require('path');
const pino = require('pino');

const app = express();
app.use(express.json({ strict: false }));

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'data.json');
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(SESSIONS_DIR, { recursive: true });

process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]:', err && err.message ? err.message : err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]:', reason && reason.message ? reason.message : reason);
});

const logger = pino({ level: 'silent' });

let baileysCache = null;
async function loadBaileys() {
  if (baileysCache) return baileysCache;
  try {
    const mod = require('@whiskeysockets/baileys');
    baileysCache = mod;
    return mod;
  } catch (e) {
    if (e && e.code === 'ERR_REQUIRE_ESM') {
      const mod = await import('@whiskeysockets/baileys');
      baileysCache = mod;
      return mod;
    }
    throw e;
  }
}

const DEFAULT_DATA = {
  accounts: {},
  bots: {},
  botStates: {},
  logs: []
};

function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf8');
      const d = JSON.parse(raw);
      for (const k of Object.keys(DEFAULT_DATA)) {
        if (!(k in d)) d[k] = JSON.parse(JSON.stringify(DEFAULT_DATA[k]));
      }
      return d;
    }
  } catch (e) {
    console.error('Data okunamadi:', e.message);
  }
  return JSON.parse(JSON.stringify(DEFAULT_DATA));
}

let data = loadData();
let globalLogs = Array.isArray(data.logs) ? data.logs : [];
let saveTimer = null;

function saveDataNow() {
  data.logs = globalLogs.slice(0, 300);
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
  } catch (e) {
    console.error('Data kaydedilemedi:', e.message);
  }
}

function saveData() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveDataNow();
  }, 400);
}

function addLog(msg, type = 'info') {
  const entry = {
    msg: String(msg),
    type,
    time: new Date().toLocaleTimeString('tr-TR')
  };
  globalLogs.unshift(entry);
  if (globalLogs.length > 300) globalLogs.length = 300;
  saveData();
  console.log(`[${type.toUpperCase()}] ${msg}`);
}

const activeClients = {};

function normalizePhone(input) {
  let digits = String(input || '').replace(/[^0-9]/g, '');
  if (!digits) throw new Error('Telefon numarasi gerekli');
  if (digits.length === 11 && digits.startsWith('0')) {
    digits = '90' + digits.slice(1);
  } else if (digits.length === 10 && digits.startsWith('5')) {
    digits = '90' + digits;
  }
  if (digits.length < 10) throw new Error('Gecersiz telefon numarasi (ulke kodu ile girin)');
  return digits;
}

function formatPairingCode(rawCode) {
  const clean = String(rawCode || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (clean.length === 8) return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  return String(rawCode || '').trim().toUpperCase();
}

function normalizeGroupJid(rawTarget) {
  const val = String(rawTarget || '').trim();
  if (!val) return '';
  if (val.endsWith('@g.us') || val.endsWith('@s.whatsapp.net')) return val;
  if (/^[0-9]+-[0-9]+$/.test(val) || /^[0-9]{15,}$/.test(val)) {
    return `${val}@g.us`;
  }
  if (/^[0-9]{10,14}$/.test(val)) {
    return `${val}@s.whatsapp.net`;
  }
  return val;
}

function sessionDir(accountId) {
  const dir = path.join(SESSIONS_DIR, accountId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function deleteSession(accountId) {
  try {
    const dir = path.join(SESSIONS_DIR, accountId);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {}
}

async function fetchGroupsForAccount(accountId) {
  const holder = activeClients[accountId];
  const acc = data.accounts[accountId];
  if (!holder || !holder.sock || !holder.connected || !acc) {
    return (acc && acc.groups) || [];
  }

  const collected = new Map();

  try {
    if (typeof holder.sock.groupFetchAllParticipating === 'function') {
      const rawMap = await holder.sock.groupFetchAllParticipating();
      for (const g of Object.values(rawMap || {})) {
        if (!g || !g.id || !String(g.id).endsWith('@g.us')) continue;
        collected.set(String(g.id), {
          id: String(g.id),
          name: String(g.subject || g.name || g.id),
          members: Array.isArray(g.participants) ? g.participants.length : Number(g.size || 0)
        });
      }
    }
  } catch (e) {
    addLog(`Grup listesi alinamadi [${acc.phone}]: ${e.message}`, 'warn');
  }

  if (collected.size > 0 || !Array.isArray(acc.groups)) {
    const list = Array.from(collected.values()).sort((a, b) => a.name.localeCompare(b.name, 'tr'));
    acc.groups = list;
    saveDataNow();
    addLog(`[${acc.phone}] ${list.length} grup cekildi.`, 'info');
    return list;
  }

  return acc.groups || [];
}

async function connectWhatsAppAccount(accountId, opts = {}) {
  const acc = data.accounts[accountId];
  if (!acc) return null;

  const requestCode = Boolean(opts.requestPairingCode);

  if (activeClients[accountId]?.reconnecting && !requestCode) {
    return activeClients[accountId];
  }

  const holder = activeClients[accountId] || {
    sock: null,
    connected: false,
    pairingCode: '',
    qrCode: '',
    manualStop: false,
    reconnecting: false
  };

  holder.reconnecting = true;
  holder.manualStop = false;
  activeClients[accountId] = holder;

  try {
    if (holder.sock) {
      try {
        holder.sock.ev.removeAllListeners();
        if (typeof holder.sock.ws?.close === 'function') holder.sock.ws.close();
      } catch (e) {}
    }

    const baileys = await loadBaileys();
    const makeWASocket = baileys.default || baileys.makeWASocket;
    const {
      useMultiFileAuthState,
      DisconnectReason,
      fetchLatestBaileysVersion,
      makeCacheableSignalKeyStore,
      Browsers
    } = baileys;

    const dir = sessionDir(accountId);
    let { state, saveCreds } = await useMultiFileAuthState(dir);

    if (requestCode && !holder.connected && !(state && state.creds && state.creds.registered)) {
      try {
        for (const f of fs.readdirSync(dir)) {
          fs.rmSync(path.join(dir, f), { recursive: true, force: true });
        }
      } catch (e) {}
      ({ state, saveCreds } = await useMultiFileAuthState(dir));
    }

    let version;
    try {
      if (typeof fetchLatestBaileysVersion === 'function') {
        const vRes = await Promise.race([
          fetchLatestBaileysVersion(),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000))
        ]);
        if (vRes && vRes.version) version = vRes.version;
      }
    } catch (e) {}

    const browserTuple =
      typeof Browsers?.macOS === 'function'
        ? Browsers.macOS('Chrome')
        : ['macOS', 'Chrome', '14.0'];

    const authPayload =
      typeof makeCacheableSignalKeyStore === 'function'
        ? { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) }
        : state;

    const sock = makeWASocket({
      version,
      auth: authPayload,
      logger,
      printQRInTerminal: false,
      browser: browserTuple,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 20000
    });

    holder.sock = sock;

    sock.ev.on('creds.update', async () => {
      try {
        await saveCreds();
      } catch (e) {}
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update || {};

      if (qr) {
        holder.qrCode = String(qr);
      }

      if (connection === 'open') {
        holder.connected = true;
        holder.pairingCode = '';
        holder.qrCode = '';
        holder.reconnecting = false;
        if (data.accounts[accountId]) {
          data.accounts[accountId].connected = true;
          const pushName = sock.user?.name || sock.user?.verifiedName;
          if (pushName) data.accounts[accountId].name = `${pushName} (+${acc.phone})`;
          saveDataNow();
        }
        addLog(`[+${acc.phone}] WhatsApp oturumu baglandi.`, 'success');
        await fetchGroupsForAccount(accountId);
        return;
      }

      if (connection === 'close') {
        holder.connected = false;
        if (data.accounts[accountId]) {
          data.accounts[accountId].connected = false;
          saveData();
        }

        const statusCode =
          lastDisconnect?.error?.output?.statusCode ??
          lastDisconnect?.error?.statusCode ??
          0;
        const loggedOut = DisconnectReason && statusCode === DisconnectReason.loggedOut;

        if (loggedOut) {
          holder.reconnecting = false;
          holder.pairingCode = '';
          holder.qrCode = '';
          deleteSession(accountId);
          addLog(`[+${acc.phone}] Oturum kapatildi, yeniden giris yapabilirsiniz.`, 'warn');
          return;
        }

        if (!holder.manualStop) {
          holder.reconnecting = true;
          setTimeout(() => {
            connectWhatsAppAccount(accountId, { requestPairingCode: false }).catch(() => {});
          }, 2500);
        } else {
          holder.reconnecting = false;
        }
      }
    });

    const isRegistered = Boolean(state && state.creds && state.creds.registered);
    if (requestCode && !isRegistered && typeof sock.requestPairingCode === 'function') {
      const cleanPhone = String(acc.phone || '').replace(/[^0-9]/g, '');

      await new Promise((resolve) => {
        if (sock.ws && sock.ws.readyState === 1) return resolve(true);
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          sock.ev?.off?.('connection.update', onUpd);
          resolve(true);
        };
        const onUpd = (u) => {
          if (u && (u.qr || u.connection === 'connecting' || u.connection === 'open')) {
            finish();
          }
        };
        const timer = setTimeout(finish, 6000);
        sock.ev?.on?.('connection.update', onUpd);
      });

      await new Promise((r) => setTimeout(r, 1200));

      let codeGenerated = '';
      let lastErr = null;
      for (let attempt = 1; attempt <= 6; attempt++) {
        try {
          const raw = await sock.requestPairingCode(cleanPhone);
          if (raw) {
            codeGenerated = formatPairingCode(raw);
            break;
          }
        } catch (err) {
          lastErr = err;
          await new Promise((r) => setTimeout(r, 1600));
        }
      }

      if (codeGenerated) {
        holder.pairingCode = codeGenerated;
        addLog(`[+${cleanPhone}] Eslesme kodu: ${codeGenerated}`, 'success');
      } else if (lastErr) {
        addLog(`[+${cleanPhone}] Eslesme kodu alinamadi: ${lastErr.message}`, 'warn');
      }
    }

    holder.reconnecting = false;
    return holder;
  } catch (e) {
    holder.reconnecting = false;
    addLog(`Oturum hatasi [${acc.phone}]: ${e.message}`, 'error');
    throw e;
  }
}

async function autoConnectAll() {
  for (const accountId of Object.keys(data.accounts)) {
    connectWhatsAppAccount(accountId, { requestPairingCode: false }).catch(() => {});
  }
  for (const botName of Object.keys(data.bots)) {
    if (data.bots[botName].running) {
      data.botStates[botName] = { running: true };
      startBotSpam(botName);
      addLog(`Otomatik baslatildi: ${botName}`, 'success');
    }
  }
}

async function keepAlive() {
  const host = process.env.RAILWAY_PUBLIC_DOMAIN || process.env.RENDER_EXTERNAL_HOSTNAME;
  if (host && typeof fetch === 'function') {
    try { await fetch(`https://${host}/api/ping`); } catch (e) {}
  }
  for (const accountId of Object.keys(data.accounts)) {
    const h = activeClients[accountId];
    if (h && h.connected && (!data.accounts[accountId].groups || data.accounts[accountId].groups.length === 0)) {
      fetchGroupsForAccount(accountId).catch(() => {});
    }
  }
}
setInterval(keepAlive, 25 * 1000);

app.get('/api/ping', (_req, res) => res.json({ ok: true }));
app.get('/health', (_req, res) => res.status(200).json({ ok: true }));

app.get('/api/status', (_req, res) => {
  const accounts = {};
  for (const [id, acc] of Object.entries(data.accounts)) {
    const holder = activeClients[id] || {};
    accounts[id] = {
      id,
      phone: acc.phone,
      name: acc.name || ('+' + acc.phone),
      connected: Boolean(holder.connected),
      pairingCode: holder.pairingCode || '',
      qrCode: holder.qrCode || '',
      groups: acc.groups || []
    };
  }

  const bots = {};
  for (const [name, bot] of Object.entries(data.bots)) {
    bots[name] = {
      name,
      chatId: bot.chatId,
      groupName: bot.groupName || bot.chatId,
      messagesCount: (bot.messages || []).length,
      running: Boolean(data.botStates[name]?.running),
      delay: bot.delay,
      typingDelay: bot.typingDelay,
      prefix: bot.prefix,
      usePrefix: bot.usePrefix,
      accountId: bot.accountId || null,
      stats: bot.stats || { sent: 0, errors: 0, loops: 0 }
    };
  }

  res.json({
    accounts,
    bots,
    logs: globalLogs.slice(0, 80)
  });
});

app.post('/api/account/pair', async (req, res) => {
  try {
    const phone = normalizePhone(req.body?.phone);
    let accountId = Object.keys(data.accounts).find((id) => data.accounts[id].phone === phone);
    if (!accountId) {
      accountId = 'acc_' + Date.now();
      data.accounts[accountId] = { phone, name: '+' + phone, connected: false, groups: [] };
      saveDataNow();
    }

    if (activeClients[accountId]) {
      activeClients[accountId].reconnecting = false;
    }
    const holder = await connectWhatsAppAccount(accountId, { requestPairingCode: true });
    res.json({
      ok: true,
      accountId,
      phone,
      pairingCode: (holder && holder.pairingCode) || '',
      qrCode: (holder && holder.qrCode) || '',
      connected: Boolean(holder && holder.connected)
    });
  } catch (e) {
    addLog('Eslesme kodu alinamadi: ' + e.message, 'error');
    res.json({ ok: false, error: e.message });
  }
});

app.post('/api/account/refresh-groups', async (req, res) => {
  const { accountId } = req.body || {};
  if (!accountId || !data.accounts[accountId]) {
    return res.json({ ok: false, error: 'Hesap bulunamadi' });
  }
  const groups = await fetchGroupsForAccount(accountId);
  res.json({ ok: true, groups });
});

app.post('/api/account/logout', async (req, res) => {
  const { accountId } = req.body || {};
  if (!accountId) return res.json({ ok: false, error: 'accountId gerekli' });

  const holder = activeClients[accountId];
  if (holder) {
    holder.manualStop = true;
    try { await holder.sock?.logout?.(); } catch (e) {}
    try {
      holder.sock?.ev?.removeAllListeners();
      holder.sock?.ws?.close();
    } catch (e) {}
    delete activeClients[accountId];
  }
  deleteSession(accountId);

  for (const [name, bot] of Object.entries(data.bots)) {
    if (bot.accountId === accountId && data.botStates[name]?.running) {
      data.botStates[name].running = false;
      bot.running = false;
    }
  }
  delete data.accounts[accountId];
  saveDataNow();
  addLog(`[${accountId}] Cikis yapildi ve hesap silindi.`, 'warn');
  res.json({ ok: true });
});

app.post('/api/bot/add', (req, res) => {
  const { name, chatId, groupName, messages, delay, typingDelay, prefix, usePrefix, accountId } = req.body || {};
  if (!name) return res.json({ ok: false, error: 'Gorev adi gerekli' });
  if (data.bots[name]) return res.json({ ok: false, error: 'Bu isimde gorev zaten var' });
  if (!chatId) return res.json({ ok: false, error: 'Grup secin veya Chat ID girin' });
  if (!Array.isArray(messages) || messages.filter((m) => String(m).trim()).length === 0) {
    return res.json({ ok: false, error: 'En az 1 mesaj girin' });
  }
  if (!accountId) return res.json({ ok: false, error: 'WhatsApp hesabi secin' });

  const normalizedJid = normalizeGroupJid(chatId);

  data.bots[name] = {
    name,
    chatId: normalizedJid,
    groupName: groupName || normalizedJid,
    messages: messages.map((m) => String(m).trim()).filter(Boolean),
    delay: delay !== undefined && !Number.isNaN(Number(delay)) ? Number(delay) : 1000,
    typingDelay: typingDelay !== undefined && !Number.isNaN(Number(typingDelay)) ? Number(typingDelay) : 2000,
    prefix: prefix || '',
    usePrefix: Boolean(usePrefix),
    accountId,
    running: false,
    stats: { sent: 0, errors: 0, loops: 0 }
  };
  saveDataNow();
  addLog(`Gorev eklendi: ${name}`, 'success');
  res.json({ ok: true });
});

app.post('/api/bot/remove', (req, res) => {
  const { name } = req.body || {};
  if (!data.bots[name]) return res.json({ ok: false, error: 'Gorev bulunamadi' });
  if (data.botStates[name]?.running) data.botStates[name].running = false;
  delete data.bots[name];
  delete data.botStates[name];
  saveDataNow();
  addLog(`Gorev silindi: ${name}`, 'warn');
  res.json({ ok: true });
});

app.post('/api/bot/start', async (req, res) => {
  const { name } = req.body || {};
  if (!data.bots[name]) return res.json({ ok: false, error: 'Gorev bulunamadi' });
  const bot = data.bots[name];

  if (!bot.accountId || !activeClients[bot.accountId]?.connected) {
    return res.json({ ok: false, error: 'WhatsApp hesabi bagli degil.' });
  }
  if (data.botStates[name]?.running) {
    return res.json({ ok: false, error: 'Gorev zaten calisiyor' });
  }

  data.botStates[name] = { running: true };
  bot.running = true;
  saveDataNow();
  addLog(`Gorev baslatildi: ${name}`, 'success');
  startBotSpam(name);
  res.json({ ok: true });
});

app.post('/api/bot/stop', (req, res) => {
  const { name } = req.body || {};
  if (!data.bots[name]) return res.json({ ok: false, error: 'Gorev bulunamadi' });
  if (data.botStates[name]?.running) {
    data.botStates[name].running = false;
    data.bots[name].running = false;
    saveDataNow();
    addLog(`Gorev durduruldu: ${name}`, 'warn');
  }
  res.json({ ok: true });
});

async function startBotSpam(botName) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const state = data.botStates[botName];
  if (!state?.running) return;

  while (state.running) {
    const bot = data.bots[botName];
    if (!bot || !bot.messages?.length || !bot.chatId) {
      await sleep(3000);
      continue;
    }

    const holder = activeClients[bot.accountId];
    if (!holder || !holder.connected || !holder.sock) {
      addLog(`[${botName}] WhatsApp baglantisi bekleniyor...`, 'warn');
      await sleep(4000);
      continue;
    }

    bot.stats.loops++;

    for (let i = 0; i < bot.messages.length; i++) {
      if (!state.running) break;

      let msg = bot.messages[i];
      if (bot.usePrefix && bot.prefix) msg = bot.prefix + ' ' + msg;

      try {
        const jid = normalizeGroupJid(bot.chatId);

        if (bot.typingDelay > 0 && typeof holder.sock.sendPresenceUpdate === 'function') {
          try {
            await holder.sock.presenceSubscribe(jid).catch(() => {});
            await holder.sock.sendPresenceUpdate('composing', jid);
            await sleep(bot.typingDelay);
            await holder.sock.sendPresenceUpdate('paused', jid).catch(() => {});
          } catch (e) {}
        }

        if (!state.running) break;

        await holder.sock.sendMessage(jid, { text: msg });
        bot.stats.sent++;
        addLog(`[${botName}] ${msg.substring(0, 40)}`, 'success');
        saveData();
      } catch (e) {
        bot.stats.errors++;
        addLog(`[${botName}] ${(e && e.message ? e.message : String(e)).substring(0, 60)}`, 'error');
        await sleep(3000);
      }

      if (bot.delay > 0 && state.running) await sleep(bot.delay);
    }
  }
}

const HTML = `<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
<title>Wazer WP Manager v5.2</title>
<style>
*{margin:0;padding:0;box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{font-family:system-ui,-apple-system,sans-serif;background:#07070f;color:#e2e8f0;min-height:100vh;touch-action:manipulation}
.header{text-align:center;padding:32px 18px 22px;background:linear-gradient(160deg,#0d0d1f,#12121e)}
.badge{display:inline-block;background:#7c3aed18;border:1px solid #7c3aed40;border-radius:100px;padding:5px 14px;font-size:11px;color:#a855f7;margin-bottom:12px}
h1{font-size:36px;background:linear-gradient(135deg,#fff,#a855f7,#fbbf24);-webkit-background-clip:text;-webkit-text-fill-color:transparent}
.sub{color:#64748b;font-size:12px;margin-top:6px}
.stats{display:flex;justify-content:center;gap:28px;margin-top:18px;flex-wrap:wrap}
.stat-value{font-size:28px;font-weight:800;background:linear-gradient(135deg,#a855f7,#fbbf24);-webkit-background-clip:text;-webkit-text-fill-color:transparent}
.stat-label{font-size:10px;color:#64748b;text-transform:uppercase;letter-spacing:.5px}
.nav{display:flex;justify-content:center;gap:8px;padding:14px 16px;border-bottom:1px solid #1e1e30;flex-wrap:wrap;position:relative;z-index:10}
.nav-btn{border:1px solid #2a2a42;background:#12121e;color:#cbd5e1;border-radius:10px;padding:10px 16px;cursor:pointer;font-size:13px;font-weight:600;touch-action:manipulation;min-height:42px}
.nav-btn.active,.nav-btn:hover{background:#7c3aed;border-color:#7c3aed;color:#fff}
.tab{display:none;max-width:1200px;margin:20px auto;padding:0 16px}
.tab.active{display:block}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:18px}
@media(max-width:440px){.grid2{grid-template-columns:1fr}}
.card{background:#0d0d14;border:1px solid #1e1e30;border-radius:18px;padding:18px}
.card-title{font-size:11px;font-weight:700;color:#94a3b8;text-transform:uppercase;letter-spacing:.5px;margin-bottom:14px;display:flex;align-items:center;justify-content:space-between;gap:8px}
label{font-size:11px;font-weight:600;color:#94a3b8;display:block;margin-bottom:4px;margin-top:10px}
input,textarea,select{width:100%;background:#12121e;border:1px solid #26263d;border-radius:10px;padding:11px 12px;color:#e2e8f0;font-size:14px;outline:none}
input:focus,textarea:focus,select:focus{border-color:#7c3aed}
textarea{resize:vertical;min-height:90px;font-family:monospace}
select option{background:#0d0d14}
.btn{border:none;border-radius:10px;padding:11px 16px;font-weight:600;cursor:pointer;font-size:13px;display:inline-flex;align-items:center;justify-content:center;gap:6px;touch-action:manipulation;min-height:42px}
.btn:disabled{opacity:.6;cursor:not-allowed}
.btn-primary{background:linear-gradient(135deg,#7c3aed,#a855f7);color:#fff}
.btn-success{background:linear-gradient(135deg,#10b981,#059669);color:#fff}
.btn-danger{background:linear-gradient(135deg,#ef4444,#dc2626);color:#fff}
.btn-warning{background:linear-gradient(135deg,#f59e0b,#d97706);color:#fff}
.btn-secondary{background:#1e1e30;color:#e2e8f0}
.btn-sm{padding:6px 12px;font-size:11px;border-radius:8px;min-height:34px}
.btn-full{width:100%;margin-top:14px}
.row{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}
.acc-item,.bot-item{background:#12121e;border:1px solid #1e1e30;border-radius:12px;padding:14px;margin-bottom:10px}
.item-head{display:flex;justify-content:space-between;align-items:center;gap:8px}
.item-name{font-weight:700;color:#c084fc;font-size:13px}
.item-meta{font-size:11px;color:#94a3b8;margin-top:6px}
.dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:5px}
.dot-green{background:#10b981;box-shadow:0 0 6px #10b981}
.dot-red{background:#ef4444}
.dot-gray{background:#64748b}
.badge-connected{display:inline-block;padding:3px 10px;border-radius:20px;font-size:10px;font-weight:600;background:#10b98118;color:#10b981;border:1px solid #10b98130}
.badge-disconnected{display:inline-block;padding:3px 10px;border-radius:20px;font-size:10px;font-weight:600;background:#ef444418;color:#f87171;border:1px solid #ef444430}
.pair-box{margin-top:14px;background:#12121e;border:1px solid #7c3aed60;border-radius:12px;padding:14px;display:none}
.pair-box.visible{display:block}
.pair-code{font-family:monospace;font-size:24px;font-weight:800;letter-spacing:3px;color:#fbbf24;margin:8px 0}
.logs-box{background:#09090f;border:1px solid #1e1e30;border-radius:14px;padding:14px;max-height:420px;overflow-y:auto;font-family:monospace;font-size:12px}
.log-row{display:flex;gap:10px;padding:4px 6px;border-bottom:1px solid #12121e}
.log-time{color:#64748b;min-width:66px}
.log-success{color:#10b981}
.log-error{color:#f87171}
.log-warn{color:#fbbf24}
.log-info{color:#94a3b8}
.switch{position:relative;display:inline-block;width:38px;height:20px;flex-shrink:0}
.switch input{opacity:0;width:0;height:0}
.slider{position:absolute;cursor:pointer;inset:0;background:#1e1e30;border-radius:20px;transition:.3s}
.slider:before{position:absolute;content:"";height:14px;width:14px;left:3px;bottom:3px;background:#fff;border-radius:50%;transition:.3s}
input:checked+.slider{background:#a855f7}
input:checked+.slider:before{transform:translateX(18px)}
.flex-center{display:flex;align-items:center;gap:8px;margin-top:26px}
.empty{text-align:center;padding:36px 16px;color:#64748b;font-size:13px}
</style>
</head>
<body>

<div class="header">
  <div class="badge">WAZER WP v5.2</div>
  <h1>Wazer WP Manager</h1>
  <p class="sub">Coklu WhatsApp · Eslesme Kodu · Oto Grup · Kalici Oturum · Typing · Prefix</p>
  <div class="stats">
    <div class="stat"><div class="stat-value" id="sAccounts">0</div><div class="stat-label">Hesap</div></div>
    <div class="stat"><div class="stat-value" id="sGroups">0</div><div class="stat-label">Oto Grup</div></div>
    <div class="stat"><div class="stat-value" id="sBots">0</div><div class="stat-label">Toplam Gorev</div></div>
    <div class="stat"><div class="stat-value" id="sRunning">0</div><div class="stat-label">Aktif Gorev</div></div>
    <div class="stat"><div class="stat-value" id="sSent">0</div><div class="stat-label">Toplam Gonderi</div></div>
  </div>
</div>

<div class="nav" id="main-nav">
  <button type="button" class="nav-btn active" id="nav-btn-accounts" data-tab="tab-accounts">Hesaplar</button>
  <button type="button" class="nav-btn" id="nav-btn-bots" data-tab="tab-bots">Grup Gonderim</button>
  <button type="button" class="nav-btn" id="nav-btn-logs" data-tab="tab-logs">Loglar</button>
</div>

<div class="tab active" id="tab-accounts">
  <div class="grid2">
    <div class="card">
      <div class="card-title">Yeni WhatsApp Hesabi Ekle</div>
      <label for="inp-phone">Telefon Numarasi (Ulke Kodu Ile)</label>
      <input type="tel" id="inp-phone" placeholder="905551234567" autocomplete="tel">
      <button type="button" class="btn btn-primary btn-full" id="btn-pair">Eslesme Kodu Al</button>

      <div class="pair-box" id="pair-box">
        <div style="font-size:11px;color:#94a3b8">WhatsApp &gt; Bagli Cihazlar &gt; Cihaz Bagla &gt; Telefon numarasiyla bagla:</div>
        <div class="pair-code" id="pair-code-val">---- ----</div>
        <button type="button" class="btn btn-sm btn-secondary" id="btn-copy-code">Kodu Kopyala</button>
      </div>
    </div>
    <div class="card">
      <div class="card-title">Bagli WhatsApp Hesaplari</div>
      <div id="acc-list"><div class="empty">Henuz hesap eklenmedi</div></div>
    </div>
  </div>
</div>

<div class="tab" id="tab-bots">
  <div class="grid2">
    <div class="card">
      <div class="card-title">Yeni Grup Gorevi</div>
      <label for="inp-bot-name">Gorev Adi</label>
      <input type="text" id="inp-bot-name" placeholder="grup_mesaj_1">
      <label for="inp-bot-src">WhatsApp Hesabi</label>
      <select id="inp-bot-src">
        <option value="">-- Hesap Secin --</option>
      </select>
      <div class="row" style="align-items:flex-end">
        <div style="flex:1">
          <label for="inp-bot-group">Otomatik Cekilen Gruplar</label>
          <select id="inp-bot-group">
            <option value="">-- Once Hesap Secin --</option>
          </select>
        </div>
        <button type="button" class="btn btn-secondary" style="height:42px" id="btn-refresh-groups">Yenile</button>
      </div>
      <label for="inp-bot-chat">Grup JID (Listeden secince otomatik dolar)</label>
      <input type="text" id="inp-bot-chat" placeholder="1203630...@g.us">
      <label for="inp-bot-msgs">Mesajlar (Her satir bir mesaj)</label>
      <textarea id="inp-bot-msgs" placeholder="Mesaj 1&#10;Mesaj 2&#10;Mesaj 3"></textarea>
      <div class="row">
        <div style="flex:1"><label for="inp-bot-delay">Aralik (ms)</label><input type="number" id="inp-bot-delay" value="1000"></div>
        <div style="flex:1"><label for="inp-bot-typing">Typing (ms)</label><input type="number" id="inp-bot-typing" value="2000"></div>
      </div>
      <div class="row">
        <div style="flex:2"><label for="inp-bot-prefix">Prefix</label><input type="text" id="inp-bot-prefix" placeholder="@tag"></div>
        <div style="flex:1">
          <div class="flex-center">
            <span style="font-size:11px;font-weight:600;color:#94a3b8">Aktif</span>
            <label class="switch" for="inp-bot-useprefix">
              <input type="checkbox" id="inp-bot-useprefix">
              <span class="slider"></span>
            </label>
          </div>
        </div>
      </div>
      <button type="button" class="btn btn-primary btn-full" id="btn-add-bot">Gorevi Olustur</button>
    </div>
    <div class="card" style="max-height:720px;overflow-y:auto">
      <div class="card-title">Aktif & Kayitli Gorevler</div>
      <div id="bot-list"><div class="empty">Henuz gorev olusturulmadi</div></div>
    </div>
  </div>
</div>

<div class="tab" id="tab-logs">
  <div class="card">
    <div class="card-title">Canli Loglar</div>
    <div class="logs-box" id="log-box"><div class="empty">Log bekleniyor...</div></div>
  </div>
</div>

<script>
(function() {
  let state = { accounts: {}, bots: {}, logs: [] };
  let lastAccountsJson = '';
  let pairingBusy = false;

  const TAB_MAP = {
    'tab-accounts': 'nav-btn-accounts',
    'tab-bots': 'nav-btn-bots',
    'tab-logs': 'nav-btn-logs'
  };

  function switchTab(tabId) {
    if (!TAB_MAP[tabId]) return;
    document.querySelectorAll('.tab').forEach(function(t) {
      t.classList.toggle('active', t.id === tabId);
    });
    document.querySelectorAll('.nav-btn').forEach(function(b) {
      b.classList.toggle('active', b.id === TAB_MAP[tabId]);
    });
    if (tabId === 'tab-logs') {
      loadStatus();
    }
  }

  async function api(url, method, body) {
    try {
      const opt = {
        method: method || 'GET',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store'
      };
      if (body) opt.body = JSON.stringify(body);
      const r = await fetch(url, opt);
      return await r.json();
    } catch (e) {
      return { ok: false, error: (e && e.message) || 'Ag hatasi' };
    }
  }

  async function requestPair() {
    if (pairingBusy) return;
    const phoneInput = document.getElementById('inp-phone');
    const phone = (phoneInput && phoneInput.value ? phoneInput.value : '').trim();
    if (!phone) {
      alert('Telefon numarasi girin!');
      if (phoneInput) phoneInput.focus();
      return;
    }
    pairingBusy = true;
    const btn = document.getElementById('btn-pair');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Kod Aliniyor...';
    }
    try {
      const res = await api('/api/account/pair', 'POST', { phone: phone });
      if (res && res.ok) {
        if (res.pairingCode) {
          document.getElementById('pair-code-val').textContent = res.pairingCode;
          document.getElementById('pair-box').classList.add('visible');
        } else if (res.connected) {
          alert('Bu hesap zaten bagli.');
        } else {
          alert('Baglanti baslatildi. Durum icin Loglar sekmesine bakabilirsiniz.');
        }
        lastAccountsJson = '';
        await loadStatus();
      } else {
        alert('Hata: ' + ((res && res.error) || 'Eslesme kodu alinamadi'));
        await loadStatus();
      }
    } finally {
      pairingBusy = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Eslesme Kodu Al';
      }
    }
  }

  async function copyCode() {
    const code = document.getElementById('pair-code-val').textContent.trim();
    if (!code || code === '---- ----') return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(code);
      }
      alert('Kod kopyalandi: ' + code);
    } catch (e) {
      alert('Kod: ' + code);
    }
  }

  function rebuildSourceSelect() {
    const sel = document.getElementById('inp-bot-src');
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML = '<option value="">-- Hesap Secin --</option>';
    const entries = Object.entries(state.accounts || {});
    for (let i = 0; i < entries.length; i++) {
      const id = entries[i][0];
      const acc = entries[i][1];
      const st = acc.connected ? 'Bagli' : 'Baglaniyor';
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = (acc.name || acc.phone) + ' (' + st + ')';
      sel.appendChild(opt);
    }
    if (prev && state.accounts && state.accounts[prev]) {
      sel.value = prev;
    } else if (!prev) {
      const firstConnected = Object.values(state.accounts || {}).find(function(a) { return a.connected; });
      if (firstConnected) sel.value = firstConnected.id;
    }
    rebuildGroupSelect();
  }

  function rebuildGroupSelect() {
    const accId = document.getElementById('inp-bot-src').value;
    const grpSel = document.getElementById('inp-bot-group');
    if (!grpSel) return;
    const prev = grpSel.value;
    const acc = state.accounts && state.accounts[accId];
    const groups = (acc && acc.groups) || [];

    grpSel.innerHTML = '';
    if (!accId) {
      grpSel.innerHTML = '<option value="">-- Once Hesap Secin --</option>';
      return;
    }
    if (!groups.length) {
      grpSel.innerHTML = '<option value="">-- Grup bulunamadi / Yenile basin --</option>';
      return;
    }

    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = '-- Grup Secin (' + groups.length + ' Grup) --';
    grpSel.appendChild(defOpt);

    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      const opt = document.createElement('option');
      opt.value = g.id;
      opt.textContent = g.name + (g.members ? ' (' + g.members + ' uye)' : '');
      grpSel.appendChild(opt);
    }

    if (prev && groups.some(function(g) { return g.id === prev; })) {
      grpSel.value = prev;
    }
  }

  function onSourceChange() {
    rebuildGroupSelect();
    document.getElementById('inp-bot-chat').value = '';
  }

  function onGroupChange() {
    const val = document.getElementById('inp-bot-group').value;
    if (val) document.getElementById('inp-bot-chat').value = val;
  }

  async function refreshGroups() {
    const accountId = document.getElementById('inp-bot-src').value;
    if (!accountId) {
      alert('Once bir WhatsApp hesabi secin!');
      return;
    }
    const res = await api('/api/account/refresh-groups', 'POST', { accountId: accountId });
    if (res && res.ok) {
      lastAccountsJson = '';
      await loadStatus();
    }
  }

  async function addBot() {
    const name = document.getElementById('inp-bot-name').value.trim();
    const chatId = document.getElementById('inp-bot-chat').value.trim();
    const grpSel = document.getElementById('inp-bot-group');
    const groupName = grpSel.value && grpSel.selectedIndex >= 0 ? grpSel.options[grpSel.selectedIndex].text : chatId;
    const rawMsgs = document.getElementById('inp-bot-msgs').value;
    const msgs = rawMsgs.split(/\r?\n/).map(function(m) { return m.trim(); }).filter(Boolean);
    const delay = parseInt(document.getElementById('inp-bot-delay').value, 10);
    const typingDelay = parseInt(document.getElementById('inp-bot-typing').value, 10);
    const prefix = document.getElementById('inp-bot-prefix').value.trim();
    const usePrefix = document.getElementById('inp-bot-useprefix').checked;
    const accountId = document.getElementById('inp-bot-src').value;

    if (!name || !chatId || !msgs.length || !accountId) {
      alert('Gorev adi, hesap, grup ve en az 1 mesaj zorunludur!');
      return;
    }

    const res = await api('/api/bot/add', 'POST', {
      name: name,
      chatId: chatId,
      groupName: groupName,
      messages: msgs,
      delay: Number.isNaN(delay) ? 1000 : delay,
      typingDelay: Number.isNaN(typingDelay) ? 2000 : typingDelay,
      prefix: prefix,
      usePrefix: usePrefix,
      accountId: accountId
    });

    if (res && res.ok) {
      document.getElementById('inp-bot-name').value = '';
      document.getElementById('inp-bot-msgs').value = '';
      document.getElementById('inp-bot-prefix').value = '';
      document.getElementById('inp-bot-useprefix').checked = false;
      await loadStatus();
      alert('Gorev olusturuldu! Simdi listeden Baslat butonuna basabilirsiniz.');
    } else {
      alert('Hata: ' + ((res && res.error) || 'Gorev eklenemedi'));
    }
  }

  async function deleteAccount(accountId) {
    if (!confirm('Bu WhatsApp hesabini silmek istediginize emin misiniz?')) return;
    const res = await api('/api/account/logout', 'POST', { accountId: accountId });
    if (res && res.ok) {
      lastAccountsJson = '';
      await loadStatus();
    } else {
      alert('Hata: ' + ((res && res.error) || 'Silinemedi'));
    }
  }

  async function toggleBot(botName, isRunning) {
    const endpoint = isRunning ? '/api/bot/stop' : '/api/bot/start';
    const res = await api(endpoint, 'POST', { name: botName });
    if (res && res.ok) {
      await loadStatus();
    } else {
      alert('Hata: ' + ((res && res.error) || 'Islem basarisiz'));
    }
  }

  async function deleteBot(botName) {
    if (!confirm('Gorev silinsin mi?')) return;
    const res = await api('/api/bot/remove', 'POST', { name: botName });
    if (res && res.ok) {
      await loadStatus();
    } else {
      alert('Hata: ' + ((res && res.error) || 'Silinemedi'));
    }
  }

  function render() {
    const accs = Object.values(state.accounts || {});

    const pendingPair = accs.find(function(a) { return !a.connected && a.pairingCode; });
    if (pendingPair) {
      document.getElementById('pair-code-val').textContent = pendingPair.pairingCode;
      document.getElementById('pair-box').classList.add('visible');
    } else if (accs.some(function(a) { return a.connected; })) {
      document.getElementById('pair-box').classList.remove('visible');
    }

    const accSig = JSON.stringify(accs);
    if (accSig !== lastAccountsJson) {
      lastAccountsJson = accSig;
      const accList = document.getElementById('acc-list');
      if (!accs.length) {
        accList.innerHTML = '<div class="empty">Henuz hesap eklenmedi</div>';
      } else {
        accList.innerHTML = accs.map(function(a) {
          const grpLen = (a.groups && a.groups.length) || 0;
          const badgeHtml = a.connected
            ? '<span class="badge-connected">Bagli &bull; ' + grpLen + ' Grup</span>'
            : '<span class="badge-disconnected">' + (a.pairingCode ? 'Kod: ' + a.pairingCode : 'Baglaniyor...') + '</span>';
          return '<div class="acc-item">' +
            '<div class="item-head">' +
              '<span class="item-name"><span class="dot ' + (a.connected ? 'dot-green' : 'dot-red') + '"></span>' + (a.name || a.phone) + '</span>' +
              '<button type="button" class="btn btn-sm btn-danger" data-del-acc="' + a.id + '">Sil</button>' +
            '</div>' +
            '<div class="item-meta">' + badgeHtml + '</div>' +
          '</div>';
        }).join('');
      }
      rebuildSourceSelect();
    }

    const botList = document.getElementById('bot-list');
    const bots = Object.values(state.bots || {});
    if (!bots.length) {
      botList.innerHTML = '<div class="empty">Henuz gorev olusturulmadi</div>';
    } else {
      botList.innerHTML = bots.map(function(b, idx) {
        const srcLabel = 'Hesap: ' + ((state.accounts && state.accounts[b.accountId] && state.accounts[b.accountId].name) || b.accountId || '-');
        const st = b.stats || {};
        return '<div class="bot-item">' +
          '<div class="item-head">' +
            '<span class="item-name"><span class="dot ' + (b.running ? 'dot-green' : 'dot-gray') + '"></span>' + b.name + '</span>' +
            '<div class="row" style="margin-top:0">' +
              '<button type="button" class="btn btn-sm ' + (b.running ? 'btn-warning' : 'btn-success') + '" data-toggle-idx="' + idx + '">' + (b.running ? 'Durdur' : 'Baslat') + '</button>' +
              '<button type="button" class="btn btn-sm btn-danger" data-del-bot-idx="' + idx + '">Sil</button>' +
            '</div>' +
          '</div>' +
          '<div class="item-meta">' +
            'Grup: ' + (b.groupName || b.chatId) + ' &nbsp;|&nbsp; ' + (b.messagesCount || 0) + ' mesaj &nbsp;|&nbsp; ' + srcLabel + '<br>' +
            'Gonderilen: ' + (st.sent || 0).toLocaleString() + ' &nbsp; Hata: ' + (st.errors || 0) + ' &nbsp; Dongu: ' + (st.loops || 0) +
          '</div>' +
        '</div>';
      }).join('');
    }

    const totalGroups = accs.reduce(function(sum, a) { return sum + ((a.groups && a.groups.length) || 0); }, 0);
    const running = bots.filter(function(b) { return b.running; }).length;
    const sent = bots.reduce(function(s, b) { return s + ((b.stats && b.stats.sent) || 0); }, 0);
    document.getElementById('sAccounts').textContent = accs.length;
    document.getElementById('sGroups').textContent = totalGroups;
    document.getElementById('sBots').textContent = bots.length;
    document.getElementById('sRunning').textContent = running;
    document.getElementById('sSent').textContent = sent.toLocaleString();

    const logBox = document.getElementById('log-box');
    if (!state.logs || !state.logs.length) {
      logBox.innerHTML = '<div class="empty">Log bekleniyor...</div>';
    } else {
      logBox.innerHTML = state.logs.slice(0, 80).map(function(l) {
        const cls = 'log-' + (l.type || 'info');
        return '<div class="log-row"><span class="log-time">[' + l.time + ']</span><span class="' + cls + '">' + l.msg + '</span></div>';
      }).join('');
    }
  }

  async function loadStatus() {
    const res = await api('/api/status', 'GET');
    if (res && !res.error) {
      state = res;
      render();
    }
  }

  document.getElementById('main-nav').addEventListener('click', function(e) {
    const btn = e.target.closest('[data-tab]');
    if (btn) switchTab(btn.getAttribute('data-tab'));
  });

  document.getElementById('btn-pair').addEventListener('click', requestPair);
  document.getElementById('btn-copy-code').addEventListener('click', copyCode);
  document.getElementById('inp-bot-src').addEventListener('change', onSourceChange);
  document.getElementById('inp-bot-group').addEventListener('change', onGroupChange);
  document.getElementById('btn-refresh-groups').addEventListener('click', refreshGroups);
  document.getElementById('btn-add-bot').addEventListener('click', addBot);

  document.getElementById('acc-list').addEventListener('click', function(e) {
    const btn = e.target.closest('[data-del-acc]');
    if (btn) deleteAccount(btn.getAttribute('data-del-acc'));
  });

  document.getElementById('bot-list').addEventListener('click', function(e) {
    const bots = Object.values(state.bots || {});
    const tBtn = e.target.closest('[data-toggle-idx]');
    if (tBtn) {
      const b = bots[Number(tBtn.getAttribute('data-toggle-idx'))];
      if (b) toggleBot(b.name, Boolean(b.running));
      return;
    }
    const dBtn = e.target.closest('[data-del-bot-idx]');
    if (dBtn) {
      const b = bots[Number(dBtn.getAttribute('data-del-bot-idx'))];
      if (b) deleteBot(b.name);
    }
  });

  setInterval(loadStatus, 2500);
  loadStatus();
})();
</script>
</body>
</html>`;

app.get('/', (_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(HTML);
});

autoConnectAll();

app.listen(PORT, HOST, () => {
  console.log(`WAZER WP MANAGER v5.2 -> http://${HOST}:${PORT} (DATA_DIR=${DATA_DIR})`);
});
