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

if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });

const logger = pino({ level: 'silent' });

// ─── Veri Yönetimi ───────────────────────────────────────────────────────────
const DEFAULT_DATA = {
  accounts: {},   // { accountId: { phone, name, connected } }
  bots: {},       // { botName: { ...config, accountId } }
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
  } catch (e) { console.error('Data okunamadı:', e.message); }
  return JSON.parse(JSON.stringify(DEFAULT_DATA));
}

function saveData() {
  data.logs = globalLogs;
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
  } catch (e) { console.error('Data kaydedilemedi:', e.message); }
}

let data = loadData();
let globalLogs = data.logs || [];

// ─── Log Sistemi ──────────────────────────────────────────────────────────────
function addLog(msg, type = 'info') {
  const entry = { msg: String(msg), type, time: new Date().toLocaleTimeString('tr-TR') };
  globalLogs.unshift(entry);
  if (globalLogs.length > 500) globalLogs.length = 500;
  saveData();
  console.log(`[${type.toUpperCase()}] ${msg}`);
}

// ─── Aktif Bağlantılar ve Grup Önbelleği ─────────────────────────────────────
const activeSockets = {};   // accountId -> WASocket
const accountGroups = {};   // accountId -> [{ id, subject, size }]
const pairingCodes = {};    // accountId -> code

function getSessionDir(accountId) {
  return path.join(SESSIONS_DIR, accountId);
}

function deleteSessionDir(accountId) {
  try {
    const dir = getSessionDir(accountId);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {}
}

function cleanPhone(phone) {
  return String(phone || '').replace(/\D/g, '');
}

// ─── Grupları Otomatik Çek ───────────────────────────────────────────────────
async function fetchAccountGroups(accountId) {
  const sock = activeSockets[accountId];
  if (!sock) return [];
  try {
    const groupsObj = await sock.groupFetchAllParticipating();
    const list = Object.values(groupsObj || {}).map(g => ({
      id: g.id,
      subject: g.subject || g.id,
      size: (g.participants || []).length
    })).sort((a, b) => a.subject.localeCompare(b.subject, 'tr'));
    accountGroups[accountId] = list;
    addLog(`📋 [${accountId}] ${list.length} grup otomatik çekildi.`, 'info');
    return list;
  } catch (e) {
    addLog(`⚠️ [${accountId}] Gruplar çekilemedi: ${e.message}`, 'warn');
    return accountGroups[accountId] || [];
  }
}

// ─── WhatsApp Bağlantı Yöneticisi (Eşleştirme Kodu + Kalıcı Oturum) ──────────
async function connectWhatsAppAccount(accountId, phone = null, isNewPairing = false) {
  const cleanNum = cleanPhone(phone || data.accounts[accountId]?.phone);
  if (!cleanNum) throw new Error('Geçersiz telefon numarası');

  if (activeSockets[accountId]) {
    try { activeSockets[accountId].end(); } catch (e) {}
    delete activeSockets[accountId];
  }

  const sessionPath = getSessionDir(accountId);
  if (!fs.existsSync(sessionPath)) fs.mkdirSync(sessionPath, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
  const { version } = await fetchLatestBaileysVersion();

  return new Promise((resolve, reject) => {
    let resolved = false;

    const sock = makeWASocket({
      version,
      logger,
      printQRInTerminal: false,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger)
      },
      browser: ['Ubuntu', 'Chrome', '20.0.04'],
      syncFullHistory: false,
      markOnlineOnConnect: true,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 25000
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect } = update;

      if (connection === 'open') {
        activeSockets[accountId] = sock;
        delete pairingCodes[accountId];

        const userName = sock.user?.name || '+' + cleanNum;
        data.accounts[accountId] = {
          phone: '+' + cleanNum,
          name: `${userName} (+${cleanNum})`,
          connected: true
        };
        saveData();
        addLog(`✅ [+${cleanNum}] WhatsApp bağlantısı kuruldu!`, 'success');

        // Bağlanır bağlanmaz grupları çek
        setTimeout(() => fetchAccountGroups(accountId), 1500);

        if (!resolved) {
          resolved = true;
          resolve({ ok: true, connected: true, accountId });
        }
      }

      if (connection === 'close') {
        delete activeSockets[accountId];
        if (data.accounts[accountId]) {
          data.accounts[accountId].connected = false;
          saveData();
        }

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;

        if (loggedOut) {
          addLog(`🚪 [+${cleanNum}] Oturum sonlandırıldı (Logged Out).`, 'warn');
          deleteSessionDir(accountId);
          delete accountGroups[accountId];
          if (!resolved) {
            resolved = true;
            reject(new Error('Oturum kapatıldı, tekrar eşleştirme kodu alın.'));
          }
        } else {
          addLog(`🔄 [+${cleanNum}] Bağlantı koptu (kod: ${statusCode || '?'}), 3sn içinde yeniden bağlanılıyor...`, 'warn');
          setTimeout(() => {
            if (data.accounts[accountId] || pairingCodes[accountId]) {
              connectWhatsAppAccount(accountId, cleanNum, false).catch(() => {});
            }
          }, 3000);
        }
      }
    });

    // Yeni hesap ekleniyorsa ve henüz kayıtlı değilse Eşleştirme Kodu iste
    if (isNewPairing && !state.creds.registered) {
      setTimeout(async () => {
        try {
          let code = await sock.requestPairingCode(cleanNum);
          code = code?.match(/.{1,4}/g)?.join('-') || code;
          pairingCodes[accountId] = code;
          data.accounts[accountId] = {
            phone: '+' + cleanNum,
            name: '+' + cleanNum,
            connected: false
          };
          saveData();
          addLog(`🔑 [+${cleanNum}] Eşleştirme kodu üretildi: ${code}`, 'success');
          if (!resolved) {
            resolved = true;
            resolve({ ok: true, pairingCode: code, accountId });
          }
        } catch (err) {
          addLog(`❌ Eşleştirme kodu hatası: ${err.message}`, 'error');
          if (!resolved) {
            resolved = true;
            reject(err);
          }
        }
      }, 2500);
    } else if (!isNewPairing && !resolved) {
      resolved = true;
      resolve({ ok: true, reconnecting: true, accountId });
    }
  });
}

// ─── Başlangıçta Kayıtlı Hesapları Bağla ─────────────────────────────────────
async function autoConnectAll() {
  for (const accountId of Object.keys(data.accounts)) {
    const dir = getSessionDir(accountId);
    if (fs.existsSync(path.join(dir, 'creds.json'))) {
      addLog(`🔄 [${accountId}] Kayıtlı oturum yükleniyor...`, 'info');
      connectWhatsAppAccount(accountId, data.accounts[accountId].phone, false).catch(e => {
        addLog(`❌ [${accountId}] Oturum yüklenemedi: ${e.message}`, 'error');
      });
    } else {
      data.accounts[accountId].connected = false;
    }
  }
  saveData();

  for (const botName of Object.keys(data.bots)) {
    if (data.bots[botName].running) {
      data.botStates[botName] = { running: true };
      startBotSpam(botName);
      addLog(`🤖 Otomatik başlatıldı: ${botName}`, 'success');
    }
  }
}

// ─── KEEP-ALIVE (Railway Uyku Önleyici) ──────────────────────────────────────
async function keepAlive() {
  const domain = process.env.RAILWAY_PUBLIC_DOMAIN || process.env.RENDER_EXTERNAL_HOSTNAME;
  const url = domain ? `https://${domain}/api/ping` : `http://127.0.0.1:${PORT}/api/ping`;
  try { await fetch(url); } catch (e) {}
}
setInterval(keepAlive, 15 * 1000);

app.get('/api/ping', (_req, res) => res.json({ ok: true, uptime: process.uptime() }));

// ═══════════════════════════════════════════════════════════════════════════════
// API ENDPOINTLERİ
// ═══════════════════════════════════════════════════════════════════════════════

app.get('/api/status', (_req, res) => {
  const accounts = {};
  for (const [id, acc] of Object.entries(data.accounts)) {
    accounts[id] = {
      id,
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
      name,
      chatId: bot.chatId,
      chatName: bot.chatName || bot.chatId,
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
    groups: accountGroups,
    bots,
    logs: globalLogs.slice(0, 80)
  });
});

// ── Eşleştirme Kodu İste ─────────────────────────────────────────────────────
app.post('/api/account/pair', async (req, res) => {
  const { phone } = req.body;
  const cleanNum = cleanPhone(phone);
  if (!cleanNum || cleanNum.length < 10) {
    return res.json({ ok: false, error: 'Ülke kodu ile geçerli numara girin (Örn: 905551234567)' });
  }

  const accountId = 'wp_' + cleanNum;
  deleteSessionDir(accountId);

  try {
    const result = await connectWhatsAppAccount(accountId, cleanNum, true);
    res.json(result);
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

// ── Grupları Yenile ──────────────────────────────────────────────────────────
app.post('/api/account/groups', async (req, res) => {
  const { accountId } = req.body;
  if (!accountId || !activeSockets[accountId]) {
    return res.json({ ok: false, error: 'Hesap bağlı değil' });
  }
  const groups = await fetchAccountGroups(accountId);
  res.json({ ok: true, groups });
});

// ── Hesap Çıkış / Sil ────────────────────────────────────────────────────────
app.post('/api/account/logout', async (req, res) => {
  const { accountId } = req.body;
  if (!accountId) return res.json({ ok: false, error: 'accountId gerekli' });

  const sock = activeSockets[accountId];
  if (sock) {
    try { await sock.logout(); } catch (e) {}
    try { sock.end(); } catch (e) {}
    delete activeSockets[accountId];
  }

  delete pairingCodes[accountId];
  delete accountGroups[accountId];
  deleteSessionDir(accountId);

  for (const [name, bot] of Object.entries(data.bots)) {
    if (bot.accountId === accountId && data.botStates[name]?.running) {
      data.botStates[name].running = false;
      bot.running = false;
    }
  }

  delete data.accounts[accountId];
  saveData();
  addLog(`🗑️ [${accountId}] Hesap silindi ve oturum temizlendi.`, 'warn');
  res.json({ ok: true });
});

// ── Bot Ekle ─────────────────────────────────────────────────────────────────
app.post('/api/bot/add', (req, res) => {
  const { name, chatId, chatName, messages, delay, typingDelay, prefix, usePrefix, accountId } = req.body;
  if (!name) return res.json({ ok: false, error: 'Görev adı gerekli' });
  if (data.bots[name]) return res.json({ ok: false, error: 'Bu isimde görev zaten var' });
  if (!chatId) return res.json({ ok: false, error: 'Hedef grup veya numara seçin' });
  if (!messages || messages.length === 0) return res.json({ ok: false, error: 'En az 1 mesaj girin' });
  if (!accountId || !activeSockets[accountId]) return res.json({ ok: false, error: 'Bağlı bir WhatsApp hesabı seçin' });

  data.bots[name] = {
    name,
    chatId: formatJid(chatId),
    chatName: chatName || chatId,
    messages: messages.filter(m => m.trim()),
    delay: Number(delay) || 2000,
    typingDelay: Number(typingDelay) || 1500,
    prefix: prefix || '',
    usePrefix: Boolean(usePrefix),
    accountId,
    running: false,
    stats: { sent: 0, errors: 0, loops: 0 }
  };
  saveData();
  addLog(`🤖 Görev eklendi: ${name}`, 'success');
  res.json({ ok: true });
});

// ── Bot Sil ──────────────────────────────────────────────────────────────────
app.post('/api/bot/remove', (req, res) => {
  const { name } = req.body;
  if (!data.bots[name]) return res.json({ ok: false, error: 'Görev bulunamadı' });
  if (data.botStates[name]?.running) data.botStates[name].running = false;
  delete data.bots[name];
  delete data.botStates[name];
  saveData();
  addLog(`🗑️ Görev silindi: ${name}`, 'warn');
  res.json({ ok: true });
});

// ── Bot Başlat ───────────────────────────────────────────────────────────────
app.post('/api/bot/start', (req, res) => {
  const { name } = req.body;
  if (!data.bots[name]) return res.json({ ok: false, error: 'Görev bulunamadı' });
  const bot = data.bots[name];

  if (!bot.accountId || !activeSockets[bot.accountId]) {
    return res.json({ ok: false, error: 'WhatsApp hesabı bağlı değil' });
  }
  if (data.botStates[name]?.running) {
    return res.json({ ok: false, error: 'Görev zaten çalışıyor' });
  }

  data.botStates[name] = { running: true };
  bot.running = true;
  saveData();
  addLog(`🚀 Başlatıldı: ${name}`, 'success');
  startBotSpam(name);
  res.json({ ok: true });
});

// ── Bot Durdur ───────────────────────────────────────────────────────────────
app.post('/api/bot/stop', (req, res) => {
  const { name } = req.body;
  if (!data.bots[name]) return res.json({ ok: false, error: 'Görev bulunamadı' });
  if (data.botStates[name]?.running) {
    data.botStates[name].running = false;
    data.bots[name].running = false;
    saveData();
    addLog(`⏹ Durduruldu: ${name}`, 'warn');
  }
  res.json({ ok: true });
});

// ─── JID Formatlayıcı ─────────────────────────────────────────────────────────
function formatJid(target) {
  const t = String(target || '').trim();
  if (t.endsWith('@g.us') || t.endsWith('@s.whatsapp.net')) return t;
  const digits = t.replace(/\D/g, '');
  return digits ? `${digits}@s.whatsapp.net` : t;
}

// ─── WhatsApp Mesaj Gönderim Döngüsü ──────────────────────────────────────────
async function startBotSpam(botName) {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const state = data.botStates[botName];
  if (!state?.running) return;

  while (state.running) {
    const bot = data.bots[botName];
    if (!bot || !bot.messages?.length || !bot.chatId) {
      await sleep(3000);
      continue;
    }

    const sock = activeSockets[bot.accountId];
    if (!sock) {
      addLog(`⏳ [${botName}] WhatsApp bağlantısı bekleniyor...`, 'warn');
      await sleep(4000);
      continue;
    }

    bot.stats.loops++;

    for (let i = 0; i < bot.messages.length; i++) {
      if (!state.running) break;

      const currentSock = activeSockets[bot.accountId];
      if (!currentSock) break;

      let msg = bot.messages[i];
      if (bot.usePrefix && bot.prefix) msg = `${bot.prefix} ${msg}`;

      try {
        const jid = formatJid(bot.chatId);

        // Yazıyor... (composing) göstergesi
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

        await currentSock.sendMessage(jid, { text: msg });
        bot.stats.sent++;
        addLog(`✓ [${botName}] ${msg.substring(0, 45)}`, 'success');
        saveData();
      } catch (e) {
        bot.stats.errors++;
        addLog(`✗ [${botName}] Hata: ${e.message.substring(0, 70)}`, 'error');
        await sleep(3000);
      }

      if (bot.delay > 0 && state.running) await sleep(bot.delay);
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// HTML ARAYÜZÜ (Siyah Tema · Mobil Uyumlu)
// ═══════════════════════════════════════════════════════════════════════════════
const HTML = `<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Wazer WP Manager v5</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:system-ui,-apple-system,sans-serif;background:#050508;color:#e2e8f0;min-height:100vh}
.header{text-align:center;padding:30px 16px 20px;background:linear-gradient(160deg,#080c0a,#0d1210);border-bottom:1px solid #16221c}
.badge{display:inline-block;background:#10b98118;border:1px solid #10b98140;border-radius:100px;padding:5px 14px;font-size:11px;color:#10b981;margin-bottom:10px}
h1{font-size:32px;background:linear-gradient(135deg,#fff,#10b981,#34d399);-webkit-background-clip:text;-webkit-text-fill-color:transparent}
.sub{color:#64748b;font-size:12px;margin-top:6px}
.stats{display:flex;justify-content:center;gap:24px;margin-top:18px;flex-wrap:wrap}
.stat-value{font-size:24px;font-weight:800;color:#10b981}
.stat-label{font-size:10px;color:#64748b;text-transform:uppercase;letter-spacing:.5px}
.nav{display:flex;justify-content:center;gap:8px;padding:12px 14px;border-bottom:1px solid #161b22;flex-wrap:wrap;background:#08090d}
.nav-btn{border:1px solid #1e2430;background:#0d1017;color:#94a3b8;border-radius:10px;padding:9px 16px;cursor:pointer;font-size:12px;font-weight:600;transition:all .2s}
.nav-btn.active,.nav-btn:hover{background:#10b981;border-color:#10b981;color:#04120c}
.tab{display:none;max-width:1100px;margin:20px auto;padding:0 14px}
.tab.active{display:block}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:16px}
.card{background:#0b0d12;border:1px solid #181e29;border-radius:16px;padding:18px}
.card-title{font-size:11px;font-weight:700;color:#94a3b8;text-transform:uppercase;letter-spacing:.5px;margin-bottom:14px;display:flex;align-items:center;justify-content:space-between}
label{font-size:11px;font-weight:600;color:#94a3b8;display:block;margin-bottom:5px;margin-top:10px}
input,textarea,select{width:100%;background:#11151f;border:1px solid #202838;border-radius:10px;padding:10px 12px;color:#f1f5f9;font-size:13px;outline:none}
input:focus,textarea:focus,select:focus{border-color:#10b981}
textarea{resize:vertical;min-height:95px;font-family:monospace}
select option{background:#0b0d12}
.btn{border:none;border-radius:10px;padding:10px 14px;font-weight:700;cursor:pointer;font-size:12px;transition:all .2s;display:inline-flex;align-items:center;gap:6px}
.btn-primary{background:linear-gradient(135deg,#10b981,#059669);color:#fff}
.btn-success{background:#10b981;color:#04120c}
.btn-danger{background:#ef4444;color:#fff}
.btn-warning{background:#f59e0b;color:#000}
.btn-secondary{background:#1e2533;color:#cbd5e1}
.btn-sm{padding:6px 10px;font-size:11px;border-radius:8px}
.btn-full{width:100%;margin-top:12px;justify-content:center}
.row{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;align-items:center}
.acc-item,.bot-item{background:#11151f;border:1px solid #1e2636;border-radius:12px;padding:14px;margin-bottom:10px}
.item-head{display:flex;justify-content:space-between;align-items:center;gap:8px}
.item-name{font-weight:700;color:#34d399;font-size:13px;word-break:break-all}
.item-meta{font-size:11px;color:#94a3b8;margin-top:6px;line-height:1.5}
.pair-box{margin-top:14px;padding:16px;background:#071912;border:1px dashed #10b981;border-radius:12px;text-align:center}
.pair-code{font-size:28px;font-weight:900;letter-spacing:4px;color:#34d399;font-family:monospace;margin:8px 0}
.pair-hint{font-size:11px;color:#94a3b8;line-height:1.4}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px}
.dot-green{background:#10b981;box-shadow:0 0 8px #10b981}
.dot-red{background:#ef4444}
.dot-gray{background:#64748b}
.badge-connected{display:inline-block;padding:3px 9px;border-radius:20px;font-size:10px;font-weight:700;background:#10b98120;color:#34d399;border:1px solid #10b98140}
.badge-disconnected{display:inline-block;padding:3px 9px;border-radius:20px;font-size:10px;font-weight:700;background:#ef444420;color:#f87171;border:1px solid #ef444440}
.logs-box{background:#07090d;border:1px solid #181e29;border-radius:12px;padding:12px;max-height:380px;overflow-y:auto;font-family:monospace;font-size:11px}
.log-row{display:flex;gap:8px;padding:4px 6px;border-bottom:1px solid #0f131a}
.log-time{color:#475569;min-width:58px}
.log-success{color:#34d399}
.log-error{color:#f87171}
.log-warn{color:#fbbf24}
.log-info{color:#94a3b8}
.switch{position:relative;display:inline-block;width:38px;height:20px;flex-shrink:0}
.switch input{opacity:0;width:0;height:0}
.slider{position:absolute;cursor:pointer;inset:0;background:#1e2636;border-radius:20px;transition:.3s}
.slider:before{position:absolute;content:"";height:14px;width:14px;left:3px;bottom:3px;background:#fff;border-radius:50%;transition:.3s}
input:checked+.slider{background:#10b981}
input:checked+.slider:before{transform:translateX(18px)}
.empty{text-align:center;padding:30px;color:#475569;font-size:12px}
.group-pill{background:#0d131d;border:1px solid #1e293b;border-radius:8px;padding:8px 10px;margin-bottom:6px;display:flex;justify-content:space-between;align-items:center;font-size:12px}
</style>
</head>
<body>

<div class="header">
  <div class="badge">💬 WAZER WHATSAPP v5.0</div>
  <h1>Wazer WP Manager</h1>
  <p class="sub">Eşleştirme Kodu · Otomatik Grup Çekme · Kalıcı Oturum · Railway Uyumlu</p>
  <div class="stats">
    <div class="stat"><div class="stat-value" id="sAccounts">0</div><div class="stat-label">WP Hesap</div></div>
    <div class="stat"><div class="stat-value" id="sGroups">0</div><div class="stat-label">Çekilen Grup</div></div>
    <div class="stat"><div class="stat-value" id="sBots">0</div><div class="stat-label">Görev</div></div>
    <div class="stat"><div class="stat-value" id="sRunning">0</div><div class="stat-label">Aktif</div></div>
    <div class="stat"><div class="stat-value" id="sSent">0</div><div class="stat-label">Gönderilen</div></div>
  </div>
</div>

<div class="nav">
  <button class="nav-btn active" onclick="showTab('tab-accounts', this)">📱 WP Hesaplar</button>
  <button class="nav-btn" onclick="showTab('tab-bots', this)">🚀 Mesaj Gönderimi</button>
  <button class="nav-btn" onclick="showTab('tab-groups', this)">👥 Gruplar</button>
  <button class="nav-btn" onclick="showTab('tab-logs', this)">📋 Loglar</button>
</div>

<!-- HESAPLAR -->
<div class="tab active" id="tab-accounts">
  <div class="grid2">
    <div class="card">
      <div class="card-title">🔑 Eşleştirme Kodu ile Bağlan</div>
      <label>📱 Telefon Numarası (Başında + olmadan ülke koduyla)</label>
      <input type="tel" id="inp-phone" placeholder="905551234567">
      <button class="btn btn-primary btn-full" id="btn-pair" onclick="requestPairing()">🔑 Eşleştirme Kodu Al</button>

      <div id="pair-result" style="display:none" class="pair-box">
        <div style="font-size:11px;color:#10b981;font-weight:700">WHATSAPP EŞLEŞTİRME KODUNUZ</div>
        <div class="pair-code" id="pair-code-text">--------</div>
        <div class="pair-hint">
          WhatsApp &gt; <b>Bağlı Cihazlar</b> &gt; <b>Cihaz Bağla</b> &gt; <b>Telefon numarasıyla bağla</b> bölümüne bu 8 haneli kodu girin.
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-title">📱 Bağlı WhatsApp Hesapları</div>
      <div id="acc-list"><div class="empty">Henüz hesap eklenmedi</div></div>
    </div>
  </div>
</div>

<!-- MESAJ GÖNDERİMİ -->
<div class="tab" id="tab-bots">
  <div class="grid2">
    <div class="card">
      <div class="card-title">➕ Yeni Mesaj Görevi</div>

      <label>📛 Görev Adı</label>
      <input type="text" id="inp-bot-name" placeholder="grup_reklam_1">

      <label>📱 Gönderen WhatsApp Hesabı</label>
      <select id="inp-bot-acc" onchange="populateGroupDropdown()">
        <option value="">-- Hesap Seçin --</option>
      </select>

      <label>👥 Çekilen Gruplardan Seç (Otomatik)</label>
      <div class="row" style="margin-top:0">
        <select id="inp-bot-group-select" style="flex:1" onchange="onGroupSelect()">
          <option value="">-- Önce hesap seçin --</option>
        </select>
        <button class="btn btn-secondary btn-sm" onclick="refreshGroupsForSelectedAcc()">🔄 Yenile</button>
      </div>

      <label>🎯 Hedef Grup JID veya Telefon Numarası</label>
      <input type="text" id="inp-bot-chat" placeholder="120363...@g.us veya 905551234567">

      <label>📝 Mesajlar (Her satır bir mesaj)</label>
      <textarea id="inp-bot-msgs" placeholder="Selam arkadaşlar&#10;Yeni duyuru burada!&#10;Detaylar için yazın"></textarea>

      <div class="row">
        <div style="flex:1"><label>⏱️ Mesaj Aralığı (ms)</label><input type="number" id="inp-bot-delay" value="3000"></div>
        <div style="flex:1"><label>✏️ Yazıyor Efekti (ms)</label><input type="number" id="inp-bot-typing" value="1500"></div>
      </div>

      <div class="row">
        <div style="flex:2"><label>🏷️ Prefix (İsteğe Bağlı)</label><input type="text" id="inp-bot-prefix" placeholder="[DUYURU]"></div>
        <div style="flex:1">
          <label>Aktif</label>
          <label class="switch"><input type="checkbox" id="inp-bot-useprefix"><span class="slider"></span></label>
        </div>
      </div>

      <button class="btn btn-primary btn-full" onclick="addBot()">➕ Görevi Kaydet</button>
    </div>

    <div class="card" style="max-height:720px;overflow-y:auto">
      <div class="card-title">🚀 Görev Listesi</div>
      <div id="bot-list"><div class="empty">Henüz görev eklenmedi</div></div>
    </div>
  </div>
</div>

<!-- GRUPLAR -->
<div class="tab" id="tab-groups">
  <div class="card">
    <div class="card-title">
      <span>👥 Hesaplardan Otomatik Çekilen Gruplar</span>
      <button class="btn btn-secondary btn-sm" onclick="refreshAllGroups()">🔄 Tümünü Güncelle</button>
    </div>
    <div id="all-groups-list"><div class="empty">Bağlı hesap yok veya gruplar henüz yüklenmedi</div></div>
  </div>
</div>

<!-- LOGLAR -->
<div class="tab" id="tab-logs">
  <div class="card">
    <div class="card-title">📋 Canlı Sistem Logları</div>
    <div class="logs-box" id="log-box"><div class="empty">Log bekleniyor...</div></div>
  </div>
</div>

<script>
let state = { accounts: {}, groups: {}, bots: {}, logs: [] };

function showTab(id, btn) {
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
  document.getElementById(id).classList.add('active');
  if (btn) btn.classList.add('active');
}

async function api(url, method = 'GET', body = null) {
  try {
    const opt = { method, headers: { 'Content-Type': 'application/json' } };
    if (body) opt.body = JSON.stringify(body);
    const r = await fetch(url, opt);
    return await r.json();
  } catch (e) { return { ok: false, error: e.message }; }
}

// ── Eşleştirme Kodu ──────────────────────────────────────────────────────────
async function requestPairing() {
  const phone = document.getElementById('inp-phone').value.trim();
  if (!phone) return alert('Telefon numarası girin (Örn: 905551234567)');
  const btn = document.getElementById('btn-pair');
  btn.disabled = true;
  btn.textContent = 'Kod Üretiliyor...';

  const res = await api('/api/account/pair', 'POST', { phone });
  btn.disabled = false;
  btn.textContent = '🔑 Eşleştirme Kodu Al';

  if (res.ok && res.pairingCode) {
    document.getElementById('pair-result').style.display = 'block';
    document.getElementById('pair-code-text').textContent = res.pairingCode;
    loadStatus();
  } else if (res.ok && res.connected) {
    document.getElementById('pair-result').style.display = 'none';
    loadStatus();
    alert('Hesap bağlandı!');
  } else {
    alert('Hata: ' + (res.error || 'Kod alınamadı'));
  }
}

async function logoutAccount(accountId) {
  if (!confirm('Bu WhatsApp hesabını silmek istediğinize emin misiniz?')) return;
  const res = await api('/api/account/logout', 'POST', { accountId });
  if (res.ok) loadStatus();
  else alert('Hata: ' + res.error);
}

async function refreshGroups(accountId) {
  const res = await api('/api/account/groups', 'POST', { accountId });
  if (res.ok) loadStatus();
  else alert('Hata: ' + res.error);
}

async function refreshGroupsForSelectedAcc() {
  const accId = document.getElementById('inp-bot-acc').value;
  if (!accId) return alert('Önce hesap seçin!');
  await refreshGroups(accId);
}

async function refreshAllGroups() {
  for (const [id, acc] of Object.entries(state.accounts)) {
    if (acc.connected) await api('/api/account/groups', 'POST', { accountId: id });
  }
  loadStatus();
}

// ── Seçim Kutuları ───────────────────────────────────────────────────────────
function rebuildAccountSelect() {
  const sel = document.getElementById('inp-bot-acc');
  const prev = sel.value;
  sel.innerHTML = '<option value="">-- Hesap Seçin --</option>';
  for (const [id, acc] of Object.entries(state.accounts)) {
    if (acc.connected) {
      sel.innerHTML += \`<option value="\${id}">📱 \${acc.name}</option>\`;
    }
  }
  if (prev && state.accounts[prev]?.connected) sel.value = prev;
  populateGroupDropdown();
}

function populateGroupDropdown() {
  const accId = document.getElementById('inp-bot-acc').value;
  const gSel = document.getElementById('inp-bot-group-select');
  const prev = gSel.value;

  if (!accId) {
    gSel.innerHTML = '<option value="">-- Önce hesap seçin --</option>';
    return;
  }

  const list = state.groups[accId] || [];
  gSel.innerHTML = '<option value="">-- Grup Seçin (' + list.length + ' grup) --</option>';
  for (const g of list) {
    gSel.innerHTML += \`<option value="\${g.id}" data-name="\${g.subject.replace(/"/g, '&quot;')}">👥 \${g.subject} (\${g.size} üye)</option>\`;
  }
  if (prev) gSel.value = prev;
}

function onGroupSelect() {
  const gSel = document.getElementById('inp-bot-group-select');
  if (gSel.value) {
    document.getElementById('inp-bot-chat').value = gSel.value;
  }
}

// ── Görev (Bot) İşlemleri ────────────────────────────────────────────────────
async function addBot() {
  const name = document.getElementById('inp-bot-name').value.trim();
  const accountId = document.getElementById('inp-bot-acc').value;
  const chatId = document.getElementById('inp-bot-chat').value.trim();
  const gSel = document.getElementById('inp-bot-group-select');
  const chatName = gSel.value === chatId ? (gSel.options[gSel.selectedIndex]?.dataset?.name || chatId) : chatId;
  const messages = document.getElementById('inp-bot-msgs').value.split('\\n').filter(m => m.trim());
  const delay = parseInt(document.getElementById('inp-bot-delay').value) || 3000;
  const typingDelay = parseInt(document.getElementById('inp-bot-typing').value) || 1500;
  const prefix = document.getElementById('inp-bot-prefix').value.trim();
  const usePrefix = document.getElementById('inp-bot-useprefix').checked;

  if (!name || !accountId || !chatId || !messages.length) {
    return alert('Görev adı, hesap, hedef grup/numara ve en az 1 mesaj zorunludur!');
  }

  const res = await api('/api/bot/add', 'POST', {
    name, accountId, chatId, chatName, messages, delay, typingDelay, prefix, usePrefix
  });

  if (res.ok) {
    document.getElementById('inp-bot-name').value = '';
    document.getElementById('inp-bot-chat').value = '';
    document.getElementById('inp-bot-msgs').value = '';
    loadStatus();
  } else {
    alert('Hata: ' + res.error);
  }
}

async function startBot(name) {
  const res = await api('/api/bot/start', 'POST', { name });
  if (!res.ok) alert('Hata: ' + res.error);
  else loadStatus();
}

async function stopBot(name) {
  const res = await api('/api/bot/stop', 'POST', { name });
  if (res.ok) loadStatus();
}

async function removeBot(name) {
  if (!confirm('Bu görevi silmek istiyor musunuz?')) return;
  const res = await api('/api/bot/remove', 'POST', { name });
  if (res.ok) loadStatus();
}

function copyText(txt) {
  navigator.clipboard?.writeText(txt);
}

// ── Ekranı Güncelle ──────────────────────────────────────────────────────────
function render() {
  const accList = document.getElementById('acc-list');
  const accs = Object.values(state.accounts);

  // Eğer bekleyen eşleştirme kodu bağlandıysa kutuyu gizle
  const activePairing = accs.find(a => !a.connected && a.pairingCode);
  if (activePairing) {
    document.getElementById('pair-result').style.display = 'block';
    document.getElementById('pair-code-text').textContent = activePairing.pairingCode;
  } else if (accs.some(a => a.connected)) {
    document.getElementById('pair-result').style.display = 'none';
  }

  if (!accs.length) {
    accList.innerHTML = '<div class="empty">Henüz hesap eklenmedi</div>';
  } else {
    accList.innerHTML = accs.map(a => \`
      <div class="acc-item">
        <div class="item-head">
          <span class="item-name"><span class="dot \${a.connected ? 'dot-green' : 'dot-red'}"></span>\${a.name}</span>
          <div class="row" style="margin-top:0">
            \${a.connected ? \`<button class="btn btn-sm btn-secondary" onclick="refreshGroups('\${a.id}')">🔄 Gruplar (\${a.groupsCount})</button>\` : ''}
            <button class="btn btn-sm btn-danger" onclick="logoutAccount('\${a.id}')">🗑 Sil</button>
          </div>
        </div>
        <div class="item-meta">
          \${a.connected
            ? '<span class="badge-connected">✅ Bağlı & Aktif</span>'
            : (a.pairingCode ? \`<span class="badge-disconnected">⏳ Kod Bekleniyor: \${a.pairingCode}</span>\` : '<span class="badge-disconnected">❌ Bağlı değil</span>')}
        </div>
      </div>\`).join('');
  }

  rebuildAccountSelect();

  // Bot Listesi
  const botList = document.getElementById('bot-list');
  const bots = Object.values(state.bots);
  if (!bots.length) {
    botList.innerHTML = '<div class="empty">Henüz görev eklenmedi</div>';
  } else {
    botList.innerHTML = bots.map(b => {
      const accName = state.accounts[b.accountId]?.name || b.accountId;
      return \`
        <div class="bot-item">
          <div class="item-head">
            <span class="item-name"><span class="dot \${b.running ? 'dot-green' : 'dot-gray'}"></span>\${b.name}</span>
            <div class="row" style="margin-top:0">
              <button class="btn btn-sm \${b.running ? 'btn-warning' : 'btn-success'}" onclick="\${b.running ? 'stopBot' : 'startBot'}('\${b.name}')">\${b.running ? '⏹ Durdur' : '▶ Başlat'}</button>
              <button class="btn btn-sm btn-danger" onclick="removeBot('\${b.name}')">🗑</button>
            </div>
          </div>
          <div class="item-meta">
            👥 <b>\${b.chatName}</b><br>
            📱 \${accName} &nbsp;|&nbsp; 📝 \${b.messagesCount} mesaj &nbsp;|&nbsp; ⏱️ \${b.delay}ms<br>
            📊 Gönderilen: <b>\${(b.stats?.sent || 0).toLocaleString()}</b> &nbsp;|&nbsp; Hata: \${b.stats?.errors || 0} &nbsp;|&nbsp; Döngü: \${b.stats?.loops || 0}
          </div>
        </div>\`;
    }).join('');
  }

  // Tüm Gruplar Sekmesi
  const allGroupsEl = document.getElementById('all-groups-list');
  let totalGroups = 0;
  let groupsHtml = '';
  for (const [accId, list] of Object.entries(state.groups || {})) {
    totalGroups += list.length;
    const accLabel = state.accounts[accId]?.name || accId;
    if (list.length) {
      groupsHtml += \`<div style="margin:10px 0 6px;font-size:12px;font-weight:700;color:#10b981">📱 \${accLabel} (\${list.length} grup)</div>\`;
      groupsHtml += list.map(g => \`
        <div class="group-pill">
          <div>
            <b>\${g.subject}</b> <span style="color:#64748b">(\${g.size} üye)</span><br>
            <span style="font-family:monospace;font-size:10px;color:#64748b">\${g.id}</span>
          </div>
          <button class="btn btn-sm btn-secondary" onclick="copyText('\${g.id}');alert('Grup ID kopyalandı!')">📋 ID Kopyala</button>
        </div>\`).join('');
    }
  }
  allGroupsEl.innerHTML = groupsHtml || '<div class="empty">Henüz grup çekilmedi. Hesap bağlandığında otomatik yüklenir.</div>';

  // Üst Sayaçlar
  const running = bots.filter(b => b.running).length;
  const sent = bots.reduce((s, b) => s + (b.stats?.sent || 0), 0);
  document.getElementById('sAccounts').textContent = accs.length;
  document.getElementById('sGroups').textContent = totalGroups;
  document.getElementById('sBots').textContent = bots.length;
  document.getElementById('sRunning').textContent = running;
  document.getElementById('sSent').textContent = sent.toLocaleString();

  // Loglar
  const logBox = document.getElementById('log-box');
  if (!state.logs?.length) {
    logBox.innerHTML = '<div class="empty">Log bekleniyor...</div>';
  } else {
    logBox.innerHTML = state.logs.slice(0, 80).map(l => {
      const cls = 'log-' + (l.type || 'info');
      return \`<div class="log-row"><span class="log-time">[\${l.time}]</span><span class="\${cls}">\${l.msg}</span></div>\`;
    }).join('');
  }
}

async function loadStatus() {
  const res = await api('/api/status');
  if (res && !res.error) {
    state = res;
    render();
  }
}

setInterval(loadStatus, 2500);
loadStatus();
</script>
</body>
</html>`;

app.get('/', (_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(HTML);
});

// ─── Başlangıç ────────────────────────────────────────────────────────────────
autoConnectAll();

app.listen(PORT, '0.0.0.0', () => {
  console.log(`
╔═══════════════════════════════════════════════╗
║     💬 WAZER WHATSAPP MANAGER v5.0            ║
║     Eşleştirme Kodu · Otomatik Grup · Railway ║
║     🚀 Port: ${PORT}                             ║
╚═══════════════════════════════════════════════╝
  `);
});
