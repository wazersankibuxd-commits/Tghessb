const { webcrypto } = require('crypto');
if (!globalThis.crypto) {
  globalThis.crypto = webcrypto;
}

const express = require('express');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json({ strict: false }));

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data.json');
const SESSIONS_DIR = path.join(__dirname, 'sessions');

if (!fs.existsSync(SESSIONS_DIR)) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

const logger = pino({ level: 'silent' });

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
      const parsed = JSON.parse(raw);
      for (const key of Object.keys(DEFAULT_DATA)) {
        if (!(key in parsed)) {
          parsed[key] = JSON.parse(JSON.stringify(DEFAULT_DATA[key]));
        }
      }
      return parsed;
    }
  } catch (err) {
    console.error('Veri dosyasi okunamadi:', err.message);
  }
  return JSON.parse(JSON.stringify(DEFAULT_DATA));
}

let data = loadData();
let globalLogs = Array.isArray(data.logs) ? data.logs : [];

function saveData() {
  data.logs = globalLogs.slice(0, 500);
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    console.error('Veri dosyasi kaydedilemedi:', err.message);
  }
}

function addLog(msg, type) {
  const logType = type || 'info';
  const entry = {
    msg: String(msg),
    type: logType,
    time: new Date().toLocaleTimeString('tr-TR')
  };
  globalLogs.unshift(entry);
  if (globalLogs.length > 500) {
    globalLogs.length = 500;
  }
  saveData();
  console.log('[' + logType.toUpperCase() + '] ' + entry.msg);
}

const activeSockets = {};
const accountGroups = {};
const pairingCodes = {};

function getSessionDir(accountId) {
  return path.join(SESSIONS_DIR, accountId);
}

function deleteSessionDir(accountId) {
  try {
    const dir = getSessionDir(accountId);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch (err) {
    console.error('Oturum klasoru silinemedi:', err.message);
  }
}

function cleanPhone(phone) {
  return String(phone || '').replace(/\D/g, '');
}

function formatJid(target) {
  const t = String(target || '').trim();
  if (!t) return '';
  if (t.endsWith('@g.us') || t.endsWith('@s.whatsapp.net') || t.endsWith('@lid')) {
    return t;
  }
  const digits = t.replace(/\D/g, '');
  return digits ? digits + '@s.whatsapp.net' : t;
}

async function fetchAccountGroups(accountId) {
  const sock = activeSockets[accountId];
  if (!sock) return [];
  try {
    const groupsObj = await sock.groupFetchAllParticipating();
    const list = Object.values(groupsObj || {})
      .map(function(g) {
        return {
          id: g.id,
          subject: g.subject || g.id,
          size: Array.isArray(g.participants) ? g.participants.length : 0
        };
      })
      .sort(function(a, b) {
        return a.subject.localeCompare(b.subject, 'tr');
      });
    accountGroups[accountId] = list;
    addLog('[' + accountId + '] ' + list.length + ' grup otomatik cekildi.', 'info');
    return list;
  } catch (err) {
    addLog('[' + accountId + '] Gruplar cekilemedi: ' + err.message, 'warn');
    return accountGroups[accountId] || [];
  }
}

async function connectWhatsAppAccount(accountId, phone, isNewPairing) {
  const cleanNum = cleanPhone(phone || (data.accounts[accountId] && data.accounts[accountId].phone));
  if (!cleanNum || cleanNum.length < 10) {
    throw new Error('Ulke kodu ile gecerli bir telefon numarasi girin (Ornek: 905551234567)');
  }

  if (activeSockets[accountId]) {
    try {
      activeSockets[accountId].ev.removeAllListeners();
      activeSockets[accountId].end();
    } catch (e) {}
    delete activeSockets[accountId];
  }

  const sessionPath = getSessionDir(accountId);
  if (!fs.existsSync(sessionPath)) {
    fs.mkdirSync(sessionPath, { recursive: true });
  }

  const authState = await useMultiFileAuthState(sessionPath);
  const versionInfo = await fetchLatestBaileysVersion();

  return new Promise(function(resolve, reject) {
    let settled = false;

    const sock = makeWASocket({
      version: versionInfo.version,
      logger: logger,
      printQRInTerminal: false,
      auth: {
        creds: authState.state.creds,
        keys: makeCacheableSignalKeyStore(authState.state.keys, logger)
      },
      browser: ['Mac OS', 'Chrome', '124.0.0.0'],
      syncFullHistory: false,
      markOnlineOnConnect: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 25000
    });

    sock.ev.on('creds.update', authState.saveCreds);

    sock.ev.on('connection.update', function(update) {
      const connection = update.connection;
      const lastDisconnect = update.lastDisconnect;

      if (connection === 'open') {
        activeSockets[accountId] = sock;
        delete pairingCodes[accountId];

        const userName = (sock.user && sock.user.name) ? sock.user.name : ('+' + cleanNum);
        data.accounts[accountId] = {
          phone: '+' + cleanNum,
          name: userName + ' (+' + cleanNum + ')',
          connected: true
        };
        saveData();
        addLog('[+' + cleanNum + '] WhatsApp baglantisi basariyla kuruldu.', 'success');

        setTimeout(function() {
          fetchAccountGroups(accountId);
        }, 1500);

        if (!settled) {
          settled = true;
          resolve({ ok: true, connected: true, accountId: accountId });
        }
      }

      if (connection === 'close') {
        delete activeSockets[accountId];
        if (data.accounts[accountId]) {
          data.accounts[accountId].connected = false;
          saveData();
        }

        const statusCode = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
          ? lastDisconnect.error.output.statusCode
          : null;
        const loggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;

        if (loggedOut) {
          addLog('[+' + cleanNum + '] Oturum kapatildi. Yeni eslestirme kodu alinabilir.', 'warn');
          deleteSessionDir(accountId);
          delete accountGroups[accountId];
          if (!settled) {
            settled = true;
            reject(new Error('Oturum kapatildi, lutfen tekrar eslestirme kodu alin.'));
          }
        } else {
          addLog('[+' + cleanNum + '] Baglanti koptu (kod: ' + (statusCode || '?') + '), yeniden baglaniliyor...', 'warn');
          setTimeout(function() {
            if (data.accounts[accountId] || pairingCodes[accountId]) {
              connectWhatsAppAccount(accountId, cleanNum, false).catch(function() {});
            }
          }, 3000);
        }
      }
    });

    if (isNewPairing && !authState.state.creds.registered) {
      let pairingRequested = false;
      const triggerPairingCode = async function() {
        if (pairingRequested) return;
        pairingRequested = true;
        try {
          let rawCode = await sock.requestPairingCode(cleanNum);
          rawCode = String(rawCode || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
          if (!rawCode || rawCode.length < 6) {
            throw new Error('Eslestirme kodu alinamadi.');
          }
          const parts = rawCode.match(/.{1,4}/g);
          const formatted = parts ? parts.join('-') : rawCode;
          pairingCodes[accountId] = formatted;
          data.accounts[accountId] = {
            phone: '+' + cleanNum,
            name: '+' + cleanNum,
            connected: false
          };
          saveData();
          addLog('[+' + cleanNum + '] Eslestirme kodu uretildi: ' + formatted, 'success');
          if (!settled) {
            settled = true;
            resolve({ ok: true, pairingCode: formatted, accountId: accountId });
          }
        } catch (err) {
          addLog('[+' + cleanNum + '] Eslestirme kodu hatasi: ' + err.message, 'error');
          if (!settled) {
            settled = true;
            reject(err);
          }
        }
      };

      sock.ev.on('connection.update', function(upd) {
        if (upd.qr || upd.connection === 'connecting') {
          setTimeout(triggerPairingCode, 1200);
        }
      });

      setTimeout(triggerPairingCode, 3000);
    } else if (!isNewPairing && !settled) {
      settled = true;
      resolve({ ok: true, reconnecting: true, accountId: accountId });
    }
  });
}

async function autoConnectAll() {
  for (const accountId of Object.keys(data.accounts)) {
    const credsFile = path.join(getSessionDir(accountId), 'creds.json');
    if (fs.existsSync(credsFile)) {
      addLog('[' + accountId + '] Kayitli oturum yukleniyor...', 'info');
      connectWhatsAppAccount(accountId, data.accounts[accountId].phone, false).catch(function(err) {
        addLog('[' + accountId + '] Oturum yuklenemedi: ' + err.message, 'error');
      });
    } else {
      data.accounts[accountId].connected = false;
    }
  }
  saveData();

  for (const botName of Object.keys(data.bots)) {
    if (data.bots[botName].running) {
      data.botStates[botName] = { running: true };
      startBotLoop(botName);
      addLog('Gorev otomatik baslatildi: ' + botName, 'success');
    }
  }
}

async function keepAlive() {
  const domain = process.env.RAILWAY_PUBLIC_DOMAIN || process.env.RENDER_EXTERNAL_HOSTNAME;
  const url = domain
    ? 'https://' + domain + '/api/ping'
    : 'http://127.0.0.1:' + PORT + '/api/ping';
  try {
    await fetch(url);
  } catch (e) {}
}
setInterval(keepAlive, 20000);

app.get('/api/ping', function(_req, res) {
  res.json({ ok: true, uptime: Math.floor(process.uptime()) });
});

app.get('/api/status', function(_req, res) {
  const accounts = {};
  for (const [id, acc] of Object.entries(data.accounts)) {
    accounts[id] = {
      id: id,
      phone: acc.phone,
      name: acc.name || acc.phone,
      connected: Boolean(activeSockets[id]),
      pairingCode: pairingCodes[id] || null,
      groupsCount: (accountGroups[id] || []).length
    };
  }

  const bots = {};
  for (const [name, bot] of Object.entries(data.bots)) {
    bots[name] = {
      name: name,
      chatId: bot.chatId,
      chatName: bot.chatName || bot.chatId,
      messagesCount: (bot.messages || []).length,
      running: Boolean(data.botStates[name] && data.botStates[name].running),
      delay: bot.delay,
      typingDelay: bot.typingDelay,
      prefix: bot.prefix,
      usePrefix: bot.usePrefix,
      accountId: bot.accountId || null,
      stats: bot.stats || { sent: 0, errors: 0, loops: 0 }
    };
  }

  res.json({
    accounts: accounts,
    groups: accountGroups,
    bots: bots,
    logs: globalLogs.slice(0, 80)
  });
});

app.post('/api/account/pair', async function(req, res) {
  const cleanNum = cleanPhone(req.body && req.body.phone);
  if (!cleanNum || cleanNum.length < 10) {
    return res.json({ ok: false, error: 'Ulke kodu ile gecerli numara girin (Ornek: 905551234567)' });
  }

  const accountId = 'wp_' + cleanNum;
  deleteSessionDir(accountId);

  try {
    const result = await connectWhatsAppAccount(accountId, cleanNum, true);
    res.json(result);
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

app.post('/api/account/groups', async function(req, res) {
  const accountId = req.body && req.body.accountId;
  if (!accountId || !activeSockets[accountId]) {
    return res.json({ ok: false, error: 'Hesap bagli degil' });
  }
  const groups = await fetchAccountGroups(accountId);
  res.json({ ok: true, groups: groups });
});

app.post('/api/account/logout', async function(req, res) {
  const accountId = req.body && req.body.accountId;
  if (!accountId) {
    return res.json({ ok: false, error: 'accountId gerekli' });
  }

  const sock = activeSockets[accountId];
  if (sock) {
    try { await sock.logout(); } catch (e) {}
    try { sock.ev.removeAllListeners(); sock.end(); } catch (e) {}
    delete activeSockets[accountId];
  }

  delete pairingCodes[accountId];
  delete accountGroups[accountId];
  deleteSessionDir(accountId);

  for (const [name, bot] of Object.entries(data.bots)) {
    if (bot.accountId === accountId) {
      if (data.botStates[name]) data.botStates[name].running = false;
      bot.running = false;
    }
  }

  delete data.accounts[accountId];
  saveData();
  addLog('[' + accountId + '] Hesap silindi ve oturum temizlendi.', 'warn');
  res.json({ ok: true });
});

app.post('/api/bot/add', function(req, res) {
  const body = req.body || {};
  const cleanName = String(body.name || '').trim();
  if (!cleanName) return res.json({ ok: false, error: 'Gorev adi gerekli' });
  if (data.bots[cleanName]) return res.json({ ok: false, error: 'Bu isimde gorev zaten var' });
  if (!body.chatId) return res.json({ ok: false, error: 'Hedef grup veya numara girin' });
  if (!Array.isArray(body.messages) || body.messages.filter(function(m) { return String(m).trim(); }).length === 0) {
    return res.json({ ok: false, error: 'En az 1 mesaj girin' });
  }
  if (!body.accountId || !activeSockets[body.accountId]) {
    return res.json({ ok: false, error: 'Bagli bir WhatsApp hesabi secin' });
  }

  data.bots[cleanName] = {
    name: cleanName,
    chatId: formatJid(body.chatId),
    chatName: body.chatName || body.chatId,
    messages: body.messages.map(function(m) { return String(m).trim(); }).filter(Boolean),
    delay: Math.max(500, Number(body.delay) || 3000),
    typingDelay: Math.max(0, Number(body.typingDelay) || 1500),
    prefix: String(body.prefix || '').trim(),
    usePrefix: Boolean(body.usePrefix),
    accountId: body.accountId,
    running: false,
    stats: { sent: 0, errors: 0, loops: 0 }
  };
  saveData();
  addLog('Gorev eklendi: ' + cleanName, 'success');
  res.json({ ok: true });
});

app.post('/api/bot/remove', function(req, res) {
  const name = req.body && req.body.name;
  if (!data.bots[name]) return res.json({ ok: false, error: 'Gorev bulunamadi' });
  if (data.botStates[name]) data.botStates[name].running = false;
  delete data.bots[name];
  delete data.botStates[name];
  saveData();
  addLog('Gorev silindi: ' + name, 'warn');
  res.json({ ok: true });
});

app.post('/api/bot/start', function(req, res) {
  const name = req.body && req.body.name;
  const bot = data.bots[name];
  if (!bot) return res.json({ ok: false, error: 'Gorev bulunamadi' });
  if (!bot.accountId || !activeSockets[bot.accountId]) {
    return res.json({ ok: false, error: 'WhatsApp hesabi bagli degil' });
  }
  if (data.botStates[name] && data.botStates[name].running) {
    return res.json({ ok: false, error: 'Gorev zaten calisiyor' });
  }

  data.botStates[name] = { running: true };
  bot.running = true;
  saveData();
  addLog('Gorev baslatildi: ' + name, 'success');
  startBotLoop(name);
  res.json({ ok: true });
});

app.post('/api/bot/stop', function(req, res) {
  const name = req.body && req.body.name;
  const bot = data.bots[name];
  if (!bot) return res.json({ ok: false, error: 'Gorev bulunamadi' });
  if (data.botStates[name]) data.botStates[name].running = false;
  bot.running = false;
  saveData();
  addLog('Gorev durduruldu: ' + name, 'warn');
  res.json({ ok: true });
});

async function startBotLoop(botName) {
  const sleep = function(ms) { return new Promise(function(resolve) { setTimeout(resolve, ms); }); };
  const state = data.botStates[botName];
  if (!state || !state.running) return;

  while (state.running) {
    const bot = data.bots[botName];
    if (!bot || !bot.messages || !bot.messages.length || !bot.chatId) {
      await sleep(3000);
      continue;
    }

    const sock = activeSockets[bot.accountId];
    if (!sock) {
      addLog('[' + botName + '] WhatsApp baglantisi bekleniyor...', 'warn');
      await sleep(4000);
      continue;
    }

    bot.stats = bot.stats || { sent: 0, errors: 0, loops: 0 };
    bot.stats.loops += 1;

    for (let i = 0; i < bot.messages.length; i += 1) {
      if (!state.running) break;

      const currentSock = activeSockets[bot.accountId];
      if (!currentSock) break;

      let text = bot.messages[i];
      if (bot.usePrefix && bot.prefix) {
        text = bot.prefix + ' ' + text;
      }

      try {
        const jid = formatJid(bot.chatId);
        if (bot.typingDelay > 0) {
          try {
            await currentSock.presenceSubscribe(jid);
            await currentSock.sendPresenceUpdate('composing', jid);
          } catch (e) {}
          await sleep(bot.typingDelay);
          try {
            await currentSock.sendPresenceUpdate('paused', jid);
          } catch (e) {}
        }

        if (!state.running) break;

        await currentSock.sendMessage(jid, { text: text });
        bot.stats.sent += 1;
        addLog('[' + botName + '] Gonderildi: ' + text.slice(0, 45), 'success');
        saveData();
      } catch (err) {
        bot.stats.errors += 1;
        addLog('[' + botName + '] Hata: ' + err.message.slice(0, 70), 'error');
        await sleep(3000);
      }

      if (bot.delay > 0 && state.running) {
        await sleep(bot.delay);
      }
    }
  }
}

const HTML = [
  '<!DOCTYPE html>',
  '<html lang="tr">',
  '<head>',
  '<meta charset="UTF-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
  '<title>Wazer WP Manager v5.3</title>',
  '<style>',
  '*{margin:0;padding:0;box-sizing:border-box}',
  'body{font-family:system-ui,-apple-system,sans-serif;background:#050508;color:#e2e8f0;min-height:100vh}',
  '.header{text-align:center;padding:28px 16px 20px;background:linear-gradient(160deg,#080c0a,#0d1210);border-bottom:1px solid #16221c}',
  '.badge{display:inline-block;background:#10b98118;border:1px solid #10b98140;border-radius:100px;padding:5px 14px;font-size:11px;color:#10b981;margin-bottom:10px}',
  'h1{font-size:30px;background:linear-gradient(135deg,#fff,#10b981,#34d399);-webkit-background-clip:text;-webkit-text-fill-color:transparent}',
  '.sub{color:#64748b;font-size:12px;margin-top:6px}',
  '.stats{display:flex;justify-content:center;gap:22px;margin-top:18px;flex-wrap:wrap}',
  '.stat-value{font-size:22px;font-weight:800;color:#10b981}',
  '.stat-label{font-size:10px;color:#64748b;text-transform:uppercase;letter-spacing:.5px}',
  '.nav{display:flex;justify-content:center;gap:8px;padding:12px 14px;border-bottom:1px solid #161b22;flex-wrap:wrap;background:#08090d}',
  '.nav-btn{border:1px solid #1e2430;background:#0d1017;color:#94a3b8;border-radius:10px;padding:9px 16px;cursor:pointer;font-size:12px;font-weight:600}',
  '.nav-btn.active,.nav-btn:hover{background:#10b981;border-color:#10b981;color:#04120c}',
  '.tab{display:none;max-width:1100px;margin:20px auto;padding:0 14px}',
  '.tab.active{display:block}',
  '.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px}',
  '.card{background:#0b0d12;border:1px solid #181e29;border-radius:16px;padding:18px}',
  '.card-title{font-size:11px;font-weight:700;color:#94a3b8;text-transform:uppercase;letter-spacing:.5px;margin-bottom:14px;display:flex;align-items:center;justify-content:space-between}',
  'label{font-size:11px;font-weight:600;color:#94a3b8;display:block;margin-bottom:5px;margin-top:10px}',
  'input,textarea,select{width:100%;background:#11151f;border:1px solid #202838;border-radius:10px;padding:10px 12px;color:#f1f5f9;font-size:13px;outline:none}',
  'input:focus,textarea:focus,select:focus{border-color:#10b981}',
  'textarea{resize:vertical;min-height:95px;font-family:monospace}',
  'select option{background:#0b0d12}',
  '.btn{border:none;border-radius:10px;padding:10px 14px;font-weight:700;cursor:pointer;font-size:12px;display:inline-flex;align-items:center;gap:6px}',
  '.btn-primary{background:linear-gradient(135deg,#10b981,#059669);color:#fff}',
  '.btn-success{background:#10b981;color:#04120c}',
  '.btn-danger{background:#ef4444;color:#fff}',
  '.btn-warning{background:#f59e0b;color:#000}',
  '.btn-secondary{background:#1e2533;color:#cbd5e1}',
  '.btn-sm{padding:6px 10px;font-size:11px;border-radius:8px}',
  '.btn-full{width:100%;margin-top:12px;justify-content:center}',
  '.row{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;align-items:center}',
  '.acc-item,.bot-item{background:#11151f;border:1px solid #1e2636;border-radius:12px;padding:14px;margin-bottom:10px}',
  '.item-head{display:flex;justify-content:space-between;align-items:center;gap:8px}',
  '.item-name{font-weight:700;color:#34d399;font-size:13px;word-break:break-all}',
  '.item-meta{font-size:11px;color:#94a3b8;margin-top:6px;line-height:1.5}',
  '.pair-box{margin-top:14px;padding:16px;background:#071912;border:1px dashed #10b981;border-radius:12px;text-align:center}',
  '.pair-code{font-size:28px;font-weight:900;letter-spacing:4px;color:#34d399;font-family:monospace;margin:8px 0}',
  '.pair-hint{font-size:11px;color:#94a3b8;line-height:1.4}',
  '.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px}',
  '.dot-green{background:#10b981;box-shadow:0 0 8px #10b981}',
  '.dot-red{background:#ef4444}',
  '.dot-gray{background:#64748b}',
  '.badge-connected{display:inline-block;padding:3px 9px;border-radius:20px;font-size:10px;font-weight:700;background:#10b98120;color:#34d399;border:1px solid #10b98140}',
  '.badge-disconnected{display:inline-block;padding:3px 9px;border-radius:20px;font-size:10px;font-weight:700;background:#ef444420;color:#f87171;border:1px solid #ef444440}',
  '.logs-box{background:#07090d;border:1px solid #181e29;border-radius:12px;padding:12px;max-height:380px;overflow-y:auto;font-family:monospace;font-size:11px}',
  '.log-row{display:flex;gap:8px;padding:4px 6px;border-bottom:1px solid #0f131a}',
  '.log-time{color:#475569;min-width:64px}',
  '.log-success{color:#34d399}',
  '.log-error{color:#f87171}',
  '.log-warn{color:#fbbf24}',
  '.log-info{color:#94a3b8}',
  '.switch{position:relative;display:inline-block;width:38px;height:20px;flex-shrink:0}',
  '.switch input{opacity:0;width:0;height:0}',
  '.slider{position:absolute;cursor:pointer;inset:0;background:#1e2636;border-radius:20px;transition:.3s}',
  '.slider:before{position:absolute;content:"";height:14px;width:14px;left:3px;bottom:3px;background:#fff;border-radius:50%;transition:.3s}',
  'input:checked+.slider{background:#10b981}',
  'input:checked+.slider:before{transform:translateX(18px)}',
  '.empty{text-align:center;padding:30px;color:#475569;font-size:12px}',
  '.group-pill{background:#0d131d;border:1px solid #1e293b;border-radius:8px;padding:8px 10px;margin-bottom:6px;display:flex;justify-content:space-between;align-items:center;font-size:12px}',
  '</style>',
  '</head>',
  '<body>',
  '<div class="header">',
  '  <div class="badge">WAZER WHATSAPP v5.3</div>',
  '  <h1>Wazer WP Manager</h1>',
  '  <p class="sub">Eslesme Kodu · Otomatik Grup Cekme · Kalici Oturum · Railway Uyumlu</p>',
  '  <div class="stats">',
  '    <div class="stat"><div class="stat-value" id="sAccounts">0</div><div class="stat-label">WP Hesap</div></div>',
  '    <div class="stat"><div class="stat-value" id="sGroups">0</div><div class="stat-label">Cekilen Grup</div></div>',
  '    <div class="stat"><div class="stat-value" id="sBots">0</div><div class="stat-label">Gorev</div></div>',
  '    <div class="stat"><div class="stat-value" id="sRunning">0</div><div class="stat-label">Aktif</div></div>',
  '    <div class="stat"><div class="stat-value" id="sSent">0</div><div class="stat-label">Gonderilen</div></div>',
  '  </div>',
  '</div>',
  '<div class="nav">',
  '  <button class="nav-btn active" onclick="showTab('tab-accounts', this)">WP Hesaplar</button>',
  '  <button class="nav-btn" onclick="showTab('tab-bots', this)">Mesaj Gonderimi</button>',
  '  <button class="nav-btn" onclick="showTab('tab-groups', this)">Gruplar</button>',
  '  <button class="nav-btn" onclick="showTab('tab-logs', this)">Loglar</button>',
  '</div>',
  '<div class="tab active" id="tab-accounts">',
  '  <div class="grid2">',
  '    <div class="card">',
  '      <div class="card-title">Eslesme Kodu ile Baglan</div>',
  '      <label>Telefon Numarasi (Basinda + olmadan ulke koduyla)</label>',
  '      <input type="tel" id="inp-phone" placeholder="905551234567">',
  '      <button class="btn btn-primary btn-full" id="btn-pair" onclick="requestPairing()">Eslesme Kodu Al</button>',
  '      <div id="pair-result" style="display:none" class="pair-box">',
  '        <div style="font-size:11px;color:#10b981;font-weight:700">WHATSAPP ESLESTIRME KODUNUZ</div>',
  '        <div class="pair-code" id="pair-code-text">--------</div>',
  '        <div class="pair-hint">WhatsApp &gt; <b>Bagli Cihazlar</b> &gt; <b>Cihaz Bagla</b> &gt; <b>Telefon numarasiyla bagla</b> bolumune bu 8 haneli kodu girin.</div>',
  '      </div>',
  '    </div>',
  '    <div class="card">',
  '      <div class="card-title">Bagli WhatsApp Hesaplari</div>',
  '      <div id="acc-list"><div class="empty">Henuz hesap eklenmedi</div></div>',
  '    </div>',
  '  </div>',
  '</div>',
  '<div class="tab" id="tab-bots">',
  '  <div class="grid2">',
  '    <div class="card">',
  '      <div class="card-title">Yeni Mesaj Gorevi</div>',
  '      <label>Gorev Adi</label>',
  '      <input type="text" id="inp-bot-name" placeholder="grup_duyuru_1">',
  '      <label>Gonderen WhatsApp Hesabi</label>',
  '      <select id="inp-bot-acc" onchange="populateGroupDropdown()"><option value="">-- Hesap Secin --</option></select>',
  '      <label>Cekilen Gruplardan Sec (Otomatik)</label>',
  '      <div class="row" style="margin-top:0">',
  '        <select id="inp-bot-group-select" style="flex:1" onchange="onGroupSelect()"><option value="">-- Once hesap secin --</option></select>',
  '        <button class="btn btn-secondary btn-sm" onclick="refreshGroupsForSelectedAcc()">Yenile</button>',
  '      </div>',
  '      <label>Hedef Grup JID veya Telefon Numarasi</label>',
  '      <input type="text" id="inp-bot-chat" placeholder="120363...@g.us veya 905551234567">',
  '      <label>Mesajlar (Her satir bir mesaj)</label>',
  '      <textarea id="inp-bot-msgs" placeholder="Selam arkadaslar&#10;Yeni duyuru burada!&#10;Detaylar icin yazin"></textarea>',
  '      <div class="row">',
  '        <div style="flex:1"><label>Mesaj Araligi (ms)</label><input type="number" id="inp-bot-delay" value="3000"></div>',
  '        <div style="flex:1"><label>Yaziyor Efekti (ms)</label><input type="number" id="inp-bot-typing" value="1500"></div>',
  '      </div>',
  '      <div class="row">',
  '        <div style="flex:2"><label>Prefix (Istege Bagli)</label><input type="text" id="inp-bot-prefix" placeholder="[DUYURU]"></div>',
  '        <div style="flex:1"><label>Aktif</label><label class="switch"><input type="checkbox" id="inp-bot-useprefix"><span class="slider"></span></label></div>',
  '      </div>',
  '      <button class="btn btn-primary btn-full" onclick="addBot()">Gorevi Kaydet</button>',
  '    </div>',
  '    <div class="card" style="max-height:720px;overflow-y:auto">',
  '      <div class="card-title">Gorev Listesi</div>',
  '      <div id="bot-list"><div class="empty">Henuz gorev eklenmedi</div></div>',
  '    </div>',
  '  </div>',
  '</div>',
  '<div class="tab" id="tab-groups">',
  '  <div class="card">',
  '    <div class="card-title"><span>Hesaplardan Otomatik Cekilen Gruplar</span><button class="btn btn-secondary btn-sm" onclick="refreshAllGroups()">Tumunu Guncelle</button></div>',
  '    <div id="all-groups-list"><div class="empty">Bagli hesap yok veya gruplar henuz yuklenmedi</div></div>',
  '  </div>',
  '</div>',
  '<div class="tab" id="tab-logs">',
  '  <div class="card">',
  '    <div class="card-title">Canli Sistem Loglari</div>',
  '    <div class="logs-box" id="log-box"><div class="empty">Log bekleniyor...</div></div>',
  '  </div>',
  '</div>',
  '<script>',
  'var state = { accounts: {}, groups: {}, bots: {}, logs: [] };',
  'function esc(s) { return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }',
  'function showTab(id, btn) {',
  '  document.querySelectorAll(".tab").forEach(function(t) { t.classList.remove("active"); });',
  '  document.querySelectorAll(".nav-btn").forEach(function(b) { b.classList.remove("active"); });',
  '  document.getElementById(id).classList.add("active");',
  '  if (btn) btn.classList.add("active");',
  '}',
  'async function api(url, method, body) {',
  '  try {',
  '    var opt = { method: method || "GET", headers: { "Content-Type": "application/json" } };',
  '    if (body) opt.body = JSON.stringify(body);',
  '    var res = await fetch(url, opt);',
  '    return await res.json();',
  '  } catch (err) { return { ok: false, error: err.message }; }',
  '}',
  'async function requestPairing() {',
  '  var phone = document.getElementById("inp-phone").value.trim();',
  '  if (!phone) return alert("Telefon numarasi girin (Ornek: 905551234567)");',
  '  var btn = document.getElementById("btn-pair");',
  '  btn.disabled = true; btn.textContent = "Kod Uretiliyor...";',
  '  var res = await api("/api/account/pair", "POST", { phone: phone });',
  '  btn.disabled = false; btn.textContent = "Eslesme Kodu Al";',
  '  if (res.ok && res.pairingCode) {',
  '    document.getElementById("pair-result").style.display = "block";',
  '    document.getElementById("pair-code-text").textContent = res.pairingCode;',
  '    loadStatus();',
  '  } else if (res.ok && res.connected) {',
  '    document.getElementById("pair-result").style.display = "none";',
  '    loadStatus(); alert("Hesap baglandi!");',
  '  } else { alert("Hata: " + (res.error || "Kod alinamadi")); }',
  '}',
  'async function logoutAccount(accountId) {',
  '  if (!confirm("Bu WhatsApp hesabini silmek istediginize emin misiniz?")) return;',
  '  var res = await api("/api/account/logout", "POST", { accountId: accountId });',
  '  if (res.ok) loadStatus(); else alert("Hata: " + res.error);',
  '}',
  'async function refreshGroups(accountId) {',
  '  var res = await api("/api/account/groups", "POST", { accountId: accountId });',
  '  if (res.ok) loadStatus(); else alert("Hata: " + res.error);',
  '}',
  'async function refreshGroupsForSelectedAcc() {',
  '  var accId = document.getElementById("inp-bot-acc").value;',
  '  if (!accId) return alert("Once hesap secin!");',
  '  await refreshGroups(accId);',
  '}',
  'async function refreshAllGroups() {',
  '  var entries = Object.entries(state.accounts);',
  '  for (var i = 0; i < entries.length; i++) {',
  '    if (entries[i][1].connected) await api("/api/account/groups", "POST", { accountId: entries[i][0] });',
  '  }',
  '  loadStatus();',
  '}',
  'function rebuildAccountSelect() {',
  '  var sel = document.getElementById("inp-bot-acc");',
  '  var prev = sel.value;',
  '  var html = "<option value=\"\">-- Hesap Secin --</option>";',
  '  Object.entries(state.accounts).forEach(function(pair) {',
  '    var id = pair[0], acc = pair[1];',
  '    if (acc.connected) html += "<option value=\"" + esc(id) + "\">" + esc(acc.name) + "</option>";',
  '  });',
  '  sel.innerHTML = html;',
  '  if (prev && state.accounts[prev] && state.accounts[prev].connected) sel.value = prev;',
  '  populateGroupDropdown();',
  '}',
  'function populateGroupDropdown() {',
  '  var accId = document.getElementById("inp-bot-acc").value;',
  '  var gSel = document.getElementById("inp-bot-group-select");',
  '  var prev = gSel.value;',
  '  if (!accId) { gSel.innerHTML = "<option value=\"\">-- Once hesap secin --</option>"; return; }',
  '  var list = state.groups[accId] || [];',
  '  var html = "<option value=\"\">-- Grup Secin (" + list.length + " grup) --</option>";',
  '  list.forEach(function(g) {',
  '    html += "<option value=\"" + esc(g.id) + "\" data-name=\"" + esc(g.subject) + "\">" + esc(g.subject) + " (" + g.size + " uye)</option>";',
  '  });',
  '  gSel.innerHTML = html;',
  '  if (prev) gSel.value = prev;',
  '}',
  'function onGroupSelect() {',
  '  var gSel = document.getElementById("inp-bot-group-select");',
  '  if (gSel.value) document.getElementById("inp-bot-chat").value = gSel.value;',
  '}',
  'async function addBot() {',
  '  var name = document.getElementById("inp-bot-name").value.trim();',
  '  var accountId = document.getElementById("inp-bot-acc").value;',
  '  var chatId = document.getElementById("inp-bot-chat").value.trim();',
  '  var gSel = document.getElementById("inp-bot-group-select");',
  '  var chatName = (gSel.value === chatId && gSel.options[gSel.selectedIndex]) ? (gSel.options[gSel.selectedIndex].getAttribute("data-name") || chatId) : chatId;',
  '  var messages = document.getElementById("inp-bot-msgs").value.split("\n").map(function(m) { return m.trim(); }).filter(Boolean);',
  '  var delay = parseInt(document.getElementById("inp-bot-delay").value, 10) || 3000;',
  '  var typingDelay = parseInt(document.getElementById("inp-bot-typing").value, 10) || 1500;',
  '  var prefix = document.getElementById("inp-bot-prefix").value.trim();',
  '  var usePrefix = document.getElementById("inp-bot-useprefix").checked;',
  '  if (!name || !accountId || !chatId || !messages.length) return alert("Gorev adi, hesap, hedef grup/numara ve en az 1 mesaj zorunludur!");',
  '  var res = await api("/api/bot/add", "POST", { name: name, accountId: accountId, chatId: chatId, chatName: chatName, messages: messages, delay: delay, typingDelay: typingDelay, prefix: prefix, usePrefix: usePrefix });',
  '  if (res.ok) {',
  '    document.getElementById("inp-bot-name").value = "";',
  '    document.getElementById("inp-bot-chat").value = "";',
  '    document.getElementById("inp-bot-msgs").value = "";',
  '    loadStatus();',
  '  } else { alert("Hata: " + res.error); }',
  '}',
  'async function startBot(name) { var res = await api("/api/bot/start", "POST", { name: name }); if (!res.ok) alert("Hata: " + res.error); else loadStatus(); }',
  'async function stopBot(name) { var res = await api("/api/bot/stop", "POST", { name: name }); if (res.ok) loadStatus(); }',
  'async function removeBot(name) { if (!confirm("Bu gorevi silmek istiyor musunuz?")) return; var res = await api("/api/bot/remove", "POST", { name: name }); if (res.ok) loadStatus(); }',
  'function copyText(txt) { if (navigator.clipboard) navigator.clipboard.writeText(txt); }',
  'function render() {',
  '  var accList = document.getElementById("acc-list");',
  '  var accs = Object.values(state.accounts);',
  '  var activePairing = accs.find(function(a) { return !a.connected && a.pairingCode; });',
  '  if (activePairing) {',
  '    document.getElementById("pair-result").style.display = "block";',
  '    document.getElementById("pair-code-text").textContent = activePairing.pairingCode;',
  '  } else if (accs.some(function(a) { return a.connected; })) {',
  '    document.getElementById("pair-result").style.display = "none";',
  '  }',
  '  if (!accs.length) { accList.innerHTML = "<div class=\"empty\">Henuz hesap eklenmedi</div>"; }',
  '  else {',
  '    accList.innerHTML = accs.map(function(a) {',
  '      var grpBtn = a.connected ? "<button class=\"btn btn-sm btn-secondary\" onclick=\"refreshGroups('" + esc(a.id) + "')\">Gruplar (" + a.groupsCount + ")</button>" : "";',
  '      var statusBadge = a.connected ? "<span class=\"badge-connected\">Bagli &amp; Aktif</span>" : (a.pairingCode ? "<span class=\"badge-disconnected\">Kod Bekleniyor: " + esc(a.pairingCode) + "</span>" : "<span class=\"badge-disconnected\">Bagli degil</span>");',
  '      return "<div class=\"acc-item\"><div class=\"item-head\"><span class=\"item-name\"><span class=\"dot " + (a.connected ? "dot-green" : "dot-red") + "\"></span>" + esc(a.name) + "</span><div class=\"row\" style=\"margin-top:0\">" + grpBtn + "<button class=\"btn btn-sm btn-danger\" onclick=\"logoutAccount('" + esc(a.id) + "')\">Sil</button></div></div><div class=\"item-meta\">" + statusBadge + "</div></div>";',
  '    }).join("");',
  '  }',
  '  rebuildAccountSelect();',
  '  var botList = document.getElementById("bot-list");',
  '  var bots = Object.values(state.bots);',
  '  if (!bots.length) { botList.innerHTML = "<div class=\"empty\">Henuz gorev eklenmedi</div>"; }',
  '  else {',
  '    botList.innerHTML = bots.map(function(b) {',
  '      var accName = (state.accounts[b.accountId] && state.accounts[b.accountId].name) ? state.accounts[b.accountId].name : b.accountId;',
  '      var st = b.stats || { sent: 0, errors: 0, loops: 0 };',
  '      var toggleBtn = "<button class=\"btn btn-sm " + (b.running ? "btn-warning" : "btn-success") + "\" onclick=\"" + (b.running ? "stopBot" : "startBot") + "('" + esc(b.name) + "')\">" + (b.running ? "Durdur" : "Baslat") + "</button>";',
  '      return "<div class=\"bot-item\"><div class=\"item-head\"><span class=\"item-name\"><span class=\"dot " + (b.running ? "dot-green" : "dot-gray") + "\"></span>" + esc(b.name) + "</span><div class=\"row\" style=\"margin-top:0\">" + toggleBtn + "<button class=\"btn btn-sm btn-danger\" onclick=\"removeBot('" + esc(b.name) + "')\">Sil</button></div></div><div class=\"item-meta\">Hedef: <b>" + esc(b.chatName) + "</b><br>Hesap: " + esc(accName) + " | " + b.messagesCount + " mesaj | " + b.delay + "ms<br>Gonderilen: <b>" + (st.sent || 0).toLocaleString() + "</b> | Hata: " + (st.errors || 0) + " | Dongu: " + (st.loops || 0) + "</div></div>";',
  '    }).join("");',
  '  }',
  '  var allGroupsEl = document.getElementById("all-groups-list");',
  '  var totalGroups = 0;',
  '  var groupsHtml = "";',
  '  Object.entries(state.groups || {}).forEach(function(pair) {',
  '    var accId = pair[0], list = pair[1] || [];',
  '    totalGroups += list.length;',
  '    var accLabel = (state.accounts[accId] && state.accounts[accId].name) ? state.accounts[accId].name : accId;',
  '    if (list.length) {',
  '      groupsHtml += "<div style=\"margin:10px 0 6px;font-size:12px;font-weight:700;color:#10b981\">" + esc(accLabel) + " (" + list.length + " grup)</div>";',
  '      list.forEach(function(g) {',
  '        groupsHtml += "<div class=\"group-pill\"><div><b>" + esc(g.subject) + "</b> <span style=\"color:#64748b\">(" + g.size + " uye)</span><br><span style=\"font-family:monospace;font-size:10px;color:#64748b\">" + esc(g.id) + "</span></div><button class=\"btn btn-sm btn-secondary\" onclick=\"copyText('" + esc(g.id) + "');alert('Grup ID kopyalandi!')\">ID Kopyala</button></div>";',
  '      });',
  '    }',
  '  });',
  '  allGroupsEl.innerHTML = groupsHtml || "<div class=\"empty\">Henuz grup cekilmedi. Hesap baglandiginda otomatik yuklenir.</div>";',
  '  var running = bots.filter(function(b) { return b.running; }).length;',
  '  var sent = bots.reduce(function(s, b) { return s + ((b.stats && b.stats.sent) || 0); }, 0);',
  '  document.getElementById("sAccounts").textContent = accs.length;',
  '  document.getElementById("sGroups").textContent = totalGroups;',
  '  document.getElementById("sBots").textContent = bots.length;',
  '  document.getElementById("sRunning").textContent = running;',
  '  document.getElementById("sSent").textContent = sent.toLocaleString();',
  '  var logBox = document.getElementById("log-box");',
  '  if (!state.logs || !state.logs.length) { logBox.innerHTML = "<div class=\"empty\">Log bekleniyor...</div>"; }',
  '  else {',
  '    logBox.innerHTML = state.logs.slice(0, 80).map(function(l) {',
  '      var cls = "log-" + (l.type || "info");',
  '      return "<div class=\"log-row\"><span class=\"log-time\">[" + esc(l.time) + "]</span><span class=\"" + cls + "\">" + esc(l.msg) + "</span></div>";',
  '    }).join("");',
  '  }',
  '}',
  'async function loadStatus() {',
  '  var res = await api("/api/status");',
  '  if (res && !res.error) { state = res; render(); }',
  '}',
  'setInterval(loadStatus, 2500);',
  'loadStatus();',
  '</script>',
  '</body>',
  '</html>'
].join('\n');

app.get('/', function(_req, res) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(HTML);
});

autoConnectAll();

app.listen(PORT, '0.0.0.0', function() {
  console.log('Wazer WP Manager v5.3 calisiyor -> Port: ' + PORT);
});
