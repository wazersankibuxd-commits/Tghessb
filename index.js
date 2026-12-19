const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');
const QRCode = require('qrcode');
const pino = require('pino');
const fs = require('fs');
const path = require('path');

// --- ÇÖKME KORUMASI (Railway Crash Protection) ---
process.on('uncaughtException', (err) => {
  console.error('[KORUMA] Yakalanmayan Hata:', err?.message || err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[KORUMA] Yakalanmayan Promise Hatası:', reason?.message || reason);
});

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

app.use(express.json({ limit: '5mb' }));

const PORT = process.env.PORT || 3000;
const SESSIONS_DIR = process.env.SESSIONS_DIR || path.join(__dirname, 'sessions');
const STATE_FILE = path.join(SESSIONS_DIR, '_guney_state.json');

if (!fs.existsSync(SESSIONS_DIR)) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

// Bellek içi yöneticiler
const clients = new Map(); // id -> { sock, status, qr, phone, name, groups: [], bots: Map<groupId, BotConfig> }
const logger = pino({ level: 'silent' });

// Durum kaydetme (kalıcı oturum ve bot ayarları)
function saveState() {
  try {
    const data = {};
    for (const [id, c] of clients.entries()) {
      const botsObj = {};
      if (c.bots) {
        for (const [gid, b] of c.bots.entries()) {
          botsObj[gid] = {
            messages: b.messages,
            delayMs: b.delayMs,
            running: b.running,
            index: b.index || 0
          };
        }
      }
      data[id] = { name: c.name || id, bots: botsObj };
    }
    fs.writeFileSync(STATE_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error('[STATE] Kayıt hatası:', e.message);
  }
}

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
    }
  } catch (e) {
    console.error('[STATE] Okuma hatası:', e.message);
  }
  return {};
}

// Arayüze güncel hesap listesini gönder
function broadcastAccounts() {
  const list = [];
  for (const [id, c] of clients.entries()) {
    const activeBots = [];
    if (c.bots) {
      for (const [gid, b] of c.bots.entries()) {
        if (b.running) activeBots.push(gid);
      }
    }
    list.push({
      id,
      name: c.name || id,
      status: c.status,
      phone: c.phone || null,
      qr: c.qr || null,
      groupCount: c.groups ? c.groups.length : 0,
      activeBotCount: activeBots.length
    });
  }
  io.emit('accounts_update', list);
}

// Güvenli bekleme
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

// Arka plan sonsuz döngü + otomatik Typing Effect
function startBotLoop(accountId, groupId) {
  const c = clients.get(accountId);
  if (!c) return;
  const bot = c.bots.get(groupId);
  if (!bot || bot.loopActive) return;

  bot.loopActive = true;

  (async () => {
    while (bot.running) {
      try {
        if (!c.sock || c.status !== 'connected') {
          await sleep(3000);
          continue;
        }

        const lines = (bot.messages || [])
          .map((m) => m.trim())
          .filter((m) => m.length > 0);

        if (lines.length === 0) {
          await sleep(2000);
          continue;
        }

        if (bot.index >= lines.length) bot.index = 0;
        const text = lines[bot.index];
        bot.index = (bot.index + 1) % lines.length;

        const delayMs = Math.max(100, Number(bot.delayMs) || 3000);

        // Otomatik Typing Effect (verilen hıza göre arka planda ayarlanır)
        const typingDuration = Math.min(Math.max(Math.floor(delayMs * 0.45), 300), 3500);
        try {
          await c.sock.sendPresenceUpdate('composing', groupId);
        } catch (_) {}

        await sleep(typingDuration);

        if (!bot.running) {
          try { await c.sock.sendPresenceUpdate('paused', groupId); } catch (_) {}
          break;
        }

        await c.sock.sendMessage(groupId, { text });

        try {
          await c.sock.sendPresenceUpdate('paused', groupId);
        } catch (_) {}

        const remaining = Math.max(50, delayMs - typingDuration);
        await sleep(remaining);
      } catch (err) {
        console.error(`[BOT ${accountId} -> ${groupId}] Gönderim hatası:`, err?.message || err);
        await sleep(3000);
      }
    }
    bot.loopActive = false;
  })();
}

// Grupları otomatik çek
async function fetchGroupsForAccount(accountId) {
  const c = clients.get(accountId);
  if (!c || !c.sock || c.status !== 'connected') return [];
  try {
    const groupsObj = await c.sock.groupFetchAllParticipating();
    const groups = Object.values(groupsObj || {}).map((g) => ({
      id: g.id,
      subject: g.subject || 'İsimsiz Grup',
      size: g.participants ? g.participants.length : 0
    }));
    groups.sort((a, b) => a.subject.localeCompare(b.subject, 'tr'));
    c.groups = groups;
    io.emit('groups_update', { accountId, groups });
    return groups;
  } catch (err) {
    console.error(`[GRUP ${accountId}] Çekme hatası:`, err?.message || err);
    return c.groups || [];
  }
}

// Yeni veya mevcut WhatsApp oturumunu başlat
async function initSession(accountId, customName = null) {
  const authPath = path.join(SESSIONS_DIR, accountId);
  if (!fs.existsSync(authPath)) {
    fs.mkdirSync(authPath, { recursive: true });
  }

  const saved = loadState()[accountId];
  let existing = clients.get(accountId);

  if (!existing) {
    const botsMap = new Map();
    if (saved && saved.bots) {
      for (const [gid, b] of Object.entries(saved.bots)) {
        botsMap.set(gid, {
          messages: b.messages || [],
          delayMs: b.delayMs || 3000,
          running: !!b.running,
          index: b.index || 0,
          loopActive: false
        });
      }
    }
    existing = {
      id: accountId,
      name: customName || (saved && saved.name) || accountId,
      status: 'connecting',
      qr: null,
      phone: null,
      groups: [],
      sock: null,
      bots: botsMap
    };
    clients.set(accountId, existing);
  } else if (customName) {
    existing.name = customName;
  }

  saveState();
  broadcastAccounts();

  try {
    const { state, saveCreds } = await useMultiFileAuthState(authPath);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      logger,
      auth: state,
      printQRInTerminal: false,
      browser: ['Guney Toll', 'Chrome', '1.0.0'],
      syncFullHistory: false,
      markOnlineOnConnect: true
    });

    existing.sock = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          existing.qr = await QRCode.toDataURL(qr);
          existing.status = 'qr';
          broadcastAccounts();
        } catch (e) {
          console.error('[QR] Oluşturma hatası:', e.message);
        }
      }

      if (connection === 'open') {
        existing.status = 'connected';
        existing.qr = null;
        const userId = sock.user?.id || '';
        existing.phone = userId.split(':')[0] || userId.split('@')[0] || 'Bağlı';
        broadcastAccounts();
        await fetchGroupsForAccount(accountId);

        // Kalıcı çalışan botları otomatik devam ettir
        for (const [gid, b] of existing.bots.entries()) {
          if (b.running) startBotLoop(accountId, gid);
        }
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        if (shouldReconnect) {
          existing.status = 'reconnecting';
          broadcastAccounts();
          setTimeout(() => {
            if (clients.has(accountId)) {
              initSession(accountId);
            }
          }, 4000);
        } else {
          existing.status = 'logged_out';
          existing.qr = null;
          broadcastAccounts();
        }
      }
    });
  } catch (err) {
    console.error(`[SESSION ${accountId}] Başlatma hatası:`, err?.message || err);
    existing.status = 'error';
    broadcastAccounts();
    setTimeout(() => {
      if (clients.has(accountId)) initSession(accountId);
    }, 5000);
  }
}

// Sunucu açıldığında kayıtlı tüm oturumları otomatik yükle
function restoreAllSessions() {
  try {
    const entries = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('_')) {
        initSession(entry.name);
      }
    }
  } catch (e) {
    console.error('[RESTORE] Hata:', e.message);
  }
}

// --- API ENDPOINTLERİ ---

app.get('/api/accounts', (req, res) => {
  const list = [];
  for (const [id, c] of clients.entries()) {
    const activeBots = [];
    for (const [gid, b] of c.bots.entries()) {
      if (b.running) activeBots.push(gid);
    }
    list.push({
      id,
      name: c.name || id,
      status: c.status,
      phone: c.phone || null,
      qr: c.qr || null,
      groupCount: c.groups ? c.groups.length : 0,
      activeBotCount: activeBots.length
    });
  }
  res.json(list);
});

app.post('/api/accounts', async (req, res) => {
  const { name } = req.body || {};
  const id = 'hesap_' + Date.now();
  await initSession(id, name && name.trim() ? name.trim() : id);
  res.json({ ok: true, id });
});

app.delete('/api/accounts/:id', async (req, res) => {
  const id = req.params.id;
  const c = clients.get(id);
  if (c) {
    for (const b of c.bots.values()) b.running = false;
    try { await c.sock?.logout(); } catch (_) {}
    clients.delete(id);
  }
  const authPath = path.join(SESSIONS_DIR, id);
  try {
    if (fs.existsSync(authPath)) fs.rmSync(authPath, { recursive: true, force: true });
  } catch (_) {}
  saveState();
  broadcastAccounts();
  res.json({ ok: true });
});

app.get('/api/accounts/:id/groups', async (req, res) => {
  const id = req.params.id;
  const refresh = req.query.refresh === '1';
  const c = clients.get(id);
  if (!c) return res.status(404).json({ error: 'Hesap bulunamadı' });

  let groups = c.groups || [];
  if (refresh || groups.length === 0) {
    groups = await fetchGroupsForAccount(id);
  }

  const enriched = groups.map((g) => {
    const b = c.bots.get(g.id);
    return {
      ...g,
      running: b ? !!b.running : false,
      delayMs: b ? b.delayMs : 3000,
      messages: b ? b.messages : []
    };
  });

  res.json(enriched);
});

app.post('/api/bots/start', (req, res) => {
  const { accountId, groupId, messages, delayMs } = req.body || {};
  const c = clients.get(accountId);
  if (!c) return res.status(404).json({ error: 'Hesap bulunamadı' });

  const cleanLines = Array.isArray(messages)
    ? messages.map((m) => String(m).trim()).filter(Boolean)
    : [];

  if (cleanLines.length === 0) {
    return res.status(400).json({ error: 'En az 1 mesaj satırı girmelisiniz.' });
  }

  const bot = {
    messages: cleanLines,
    delayMs: Math.max(100, Number(delayMs) || 3000),
    running: true,
    index: 0,
    loopActive: false
  };

  c.bots.set(groupId, bot);
  saveState();
  startBotLoop(accountId, groupId);
  broadcastAccounts();
  res.json({ ok: true });
});

app.post('/api/bots/stop', (req, res) => {
  const { accountId, groupId } = req.body || {};
  const c = clients.get(accountId);
  if (!c) return res.status(404).json({ error: 'Hesap bulunamadı' });

  const bot = c.bots.get(groupId);
  if (bot) {
    bot.running = false;
    saveState();
  }
  broadcastAccounts();
  res.json({ ok: true });
});

// --- SADE SİYAH TEMALI ARAYÜZ (GÜNEY TOLL) ---
app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Güney Toll — WhatsApp Panel</title>
<script src="/socket.io/socket.io.js"></script>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: #000000;
    color: #e5e5e5;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    padding: 16px;
    max-width: 960px;
    margin: 0 auto;
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    border-bottom: 1px solid #222;
    padding-bottom: 14px;
    margin-bottom: 18px;
  }
  header h1 {
    font-size: 20px;
    letter-spacing: 1px;
    color: #fff;
  }
  header span {
    font-size: 11px;
    color: #666;
    display: block;
    margin-top: 2px;
  }
  .card {
    background: #0a0a0a;
    border: 1px solid #1f1f1f;
    border-radius: 10px;
    padding: 14px;
    margin-bottom: 16px;
  }
  .card-title {
    font-size: 13px;
    color: #999;
    text-transform: uppercase;
    letter-spacing: 0.6px;
    margin-bottom: 10px;
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  input, textarea, select {
    background: #050505;
    border: 1px solid #2a2a2a;
    color: #fff;
    padding: 10px 12px;
    border-radius: 8px;
    font-size: 14px;
    outline: none;
  }
  input:focus, textarea:focus, select:focus { border-color: #444; }
  textarea {
    width: 100%;
    min-height: 140px;
    resize: vertical;
    line-height: 1.6;
    font-family: monospace;
  }
  button {
    border: none;
    border-radius: 8px;
    padding: 10px 14px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    transition: opacity 0.15s;
  }
  button:active { opacity: 0.75; }
  .btn-white { background: #ffffff; color: #000000; }
  .btn-green { background: #16a34a; color: #fff; }
  .btn-red { background: #dc2626; color: #fff; }
  .btn-dark { background: #1a1a1a; color: #ccc; border: 1px solid #333; }
  .btn-sm { padding: 6px 10px; font-size: 12px; }

  .accounts-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
    gap: 10px;
    margin-top: 12px;
  }
  .acc-box {
    background: #050505;
    border: 1px solid #222;
    border-radius: 8px;
    padding: 12px;
    cursor: pointer;
    transition: border-color 0.15s;
  }
  .acc-box.active { border-color: #22c55e; }
  .acc-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; }
  .acc-name { font-weight: 600; font-size: 14px; color: #fff; }
  .badge {
    font-size: 10px;
    padding: 2px 6px;
    border-radius: 4px;
    font-weight: 600;
  }
  .b-green { background: #052e16; color: #4ade80; border: 1px solid #14532d; }
  .b-yellow { background: #2d1f00; color: #facc15; border: 1px solid #713f12; }
  .b-red { background: #2a0a0a; color: #f87171; border: 1px solid #7f1d1d; }
  .qr-img {
    width: 100%;
    max-width: 190px;
    display: block;
    margin: 8px auto 4px;
    border-radius: 6px;
    background: #fff;
    padding: 6px;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    margin-top: 8px;
    font-size: 13px;
  }
  th, td {
    text-align: left;
    padding: 10px 8px;
    border-bottom: 1px solid #1a1a1a;
  }
  th { color: #777; font-size: 11px; text-transform: uppercase; }
  .msg-preview {
    margin-top: 8px;
    border: 1px solid #1f1f1f;
    border-radius: 6px;
    max-height: 160px;
    overflow-y: auto;
  }
  .msg-line {
    padding: 6px 10px;
    border-bottom: 1px solid #151515;
    font-size: 12px;
    display: flex;
    gap: 8px;
  }
  .msg-line:last-child { border-bottom: none; }
  .msg-num { color: #555; min-width: 24px; }
  .hint { font-size: 11px; color: #666; margin-top: 6px; }
</style>
</head>
<body>

<header>
  <div>
    <h1>GÜNEY TOLL</h1>
    <span>WhatsApp Toll — Çoklu Hesap & Kalıcı Oturum</span>
  </div>
  <div id="conn-dot" class="badge b-green">CANLI</div>
</header>

<!-- 1. HESAP EKLEME & QR -->
<div class="card">
  <div class="card-title">
    <span>Hesaplar & QR Kod</span>
    <span id="acc-count">0 hesap</span>
  </div>
  <div class="row">
    <input type="text" id="new-acc-name" placeholder="Hesap adı (isteğe bağlı, örn: Ana Hesap)" style="flex:1; min-width:180px;">
    <button class="btn-white" onclick="addAccount()">+ Yeni Hesap Ekle (QR)</button>
  </div>
  <div id="accounts-grid" class="accounts-grid"></div>
</div>

<!-- 2. MESAJ TABLOSU & HIZ -->
<div class="card">
  <div class="card-title">
    <span>Mesaj Tablosu (Her Satır 1 Mesaj)</span>
    <span id="line-count">0 mesaj</span>
  </div>
  <textarea id="messages-box" placeholder="Her satıra bir mesaj yazın...&#10;Merhaba&#10;Nasılsınız?&#10;İyi akşamlar"></textarea>
  <div id="msg-table-preview" class="msg-preview" style="display:none;"></div>

  <div class="row" style="margin-top:12px;">
    <div style="display:flex; align-items:center; gap:6px;">
      <label style="font-size:12px; color:#888;">Hız:</label>
      <input type="number" id="delay-value" value="3" min="0.1" step="0.1" style="width:90px;">
      <select id="delay-unit">
        <option value="1000" selected>Saniye</option>
        <option value="1">Milisaniye</option>
      </select>
    </div>
    <span class="hint" style="margin-top:0;">(Typing effect ve sonsuz döngü arka planda otomatik çalışır.)</span>
  </div>
</div>

<!-- 3. SEÇİLİ HESABA GÖRE GRUPLAR -->
<div class="card">
  <div class="card-title">
    <span id="selected-acc-label">Gruplar (Önce yukarıdan hesap seçin)</span>
    <button class="btn-dark btn-sm" onclick="refreshGroups()">Grupları Yenile</button>
  </div>
  <div style="overflow-x:auto;">
    <table>
      <thead>
        <tr>
          <th>Grup Adı</th>
          <th>Üye</th>
          <th>Durum</th>
          <th style="text-align:right;">İşlem</th>
        </tr>
      </thead>
      <tbody id="groups-body">
        <tr><td colspan="4" style="color:#555; text-align:center; padding:18px;">Hesap seçilmedi.</td></tr>
      </tbody>
    </table>
  </div>
</div>

<script>
const socket = io();
let accounts = [];
let selectedAccountId = localStorage.getItem('guney_selected_acc') || null;

const msgBox = document.getElementById('messages-box');
const savedMsgs = localStorage.getItem('guney_messages');
if (savedMsgs) msgBox.value = savedMsgs;

function renderMsgPreview() {
  localStorage.setItem('guney_messages', msgBox.value);
  const lines = msgBox.value.split('\n').map(l => l.trim()).filter(Boolean);
  document.getElementById('line-count').textContent = lines.length + ' mesaj';
  const prev = document.getElementById('msg-table-preview');
  if (lines.length === 0) {
    prev.style.display = 'none';
    return;
  }
  prev.style.display = 'block';
  prev.innerHTML = lines.map((l, i) =>
    '<div class="msg-line"><span class="msg-num">' + (i + 1) + '.</span><span>' + escapeHtml(l) + '</span></div>'
  ).join('');
}
msgBox.addEventListener('input', renderMsgPreview);
renderMsgPreview();

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
}

function getDelayMs() {
  const val = parseFloat(document.getElementById('delay-value').value) || 3;
  const unit = parseInt(document.getElementById('delay-unit').value, 10) || 1000;
  return Math.max(100, Math.round(val * unit));
}

function statusBadge(status) {
  if (status === 'connected') return '<span class="badge b-green">Bağlı</span>';
  if (status === 'qr') return '<span class="badge b-yellow">QR Bekliyor</span>';
  if (status === 'reconnecting' || status === 'connecting') return '<span class="badge b-yellow">Bağlanıyor</span>';
  return '<span class="badge b-red">Çıkış / Hata</span>';
}

function renderAccounts() {
  document.getElementById('acc-count').textContent = accounts.length + ' hesap';
  const grid = document.getElementById('accounts-grid');
  if (accounts.length === 0) {
    grid.innerHTML = '<div style="color:#555; font-size:13px; padding:8px 0;">Henüz hesap eklenmedi.</div>';
    return;
  }

  grid.innerHTML = accounts.map(a => {
    const isSel = a.id === selectedAccountId;
    return \`
      <div class="acc-box \${isSel ? 'active' : ''}" onclick="selectAccount('\${a.id}')">
        <div class="acc-head">
          <span class="acc-name">\${escapeHtml(a.name)}</span>
          \${statusBadge(a.status)}
        </div>
        <div style="font-size:11px; color:#777; margin-bottom:6px;">
          \${a.phone ? '+' + escapeHtml(a.phone) : 'Oturum bekleniyor'} • \${a.groupCount} grup • \${a.activeBotCount} aktif bot
        </div>
        \${a.qr ? '<img class="qr-img" src="' + a.qr + '" alt="QR Kod">' : ''}
        <div style="display:flex; justify-content:flex-end; margin-top:6px;">
          <button class="btn-dark btn-sm" onclick="event.stopPropagation(); deleteAccount('\${a.id}')">Sil</button>
        </div>
      </div>
    \`;
  }).join('');

  const cur = accounts.find(a => a.id === selectedAccountId);
  if (cur) {
    document.getElementById('selected-acc-label').textContent = 'Gruplar — ' + cur.name;
  }
}

async function loadAccounts() {
  const res = await fetch('/api/accounts');
  accounts = await res.json();
  if (!selectedAccountId && accounts.length > 0) {
    selectedAccountId = accounts[0].id;
  }
  renderAccounts();
  if (selectedAccountId) loadGroups(selectedAccountId, false);
}

async function addAccount() {
  const input = document.getElementById('new-acc-name');
  const name = input.value.trim();
  input.value = '';
  const res = await fetch('/api/accounts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name })
  });
  const data = await res.json();
  if (data.ok) {
    selectedAccountId = data.id;
    localStorage.setItem('guney_selected_acc', selectedAccountId);
  }
}

async function deleteAccount(id) {
  if (!confirm('Bu hesabı ve kalıcı oturumunu silmek istiyor musunuz?')) return;
  await fetch('/api/accounts/' + id, { method: 'DELETE' });
  if (selectedAccountId === id) {
    selectedAccountId = null;
    localStorage.removeItem('guney_selected_acc');
    document.getElementById('groups-body').innerHTML = '<tr><td colspan="4" style="color:#555; text-align:center; padding:18px;">Hesap seçilmedi.</td></tr>';
  }
}

function selectAccount(id) {
  selectedAccountId = id;
  localStorage.setItem('guney_selected_acc', id);
  renderAccounts();
  loadGroups(id, false);
}

async function loadGroups(accId, refresh) {
  const tbody = document.getElementById('groups-body');
  if (!accId) return;
  const res = await fetch('/api/accounts/' + accId + '/groups' + (refresh ? '?refresh=1' : ''));
  if (!res.ok) return;
  const groups = await res.json();

  if (groups.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" style="color:#666; text-align:center; padding:16px;">Grup bulunamadı veya hesap henüz bağlanmadı.</td></tr>';
    return;
  }

  tbody.innerHTML = groups.map(g => \`
    <tr>
      <td style="color:#fff;">\${escapeHtml(g.subject)}</td>
      <td style="color:#888;">\${g.size}</td>
      <td>\${g.running ? '<span class="badge b-green">Çalışıyor</span>' : '<span class="badge b-red">Durduruldu</span>'}</td>
      <td style="text-align:right; white-space:nowrap;">
        \${g.running
          ? \`<button class="btn-red btn-sm" onclick="stopBot('\${g.id}')">Durdur</button>\`
          : \`<button class="btn-green btn-sm" onclick="startBot('\${g.id}')">Başlat</button>\`
        }
      </td>
    </tr>
  \`).join('');
}

function refreshGroups() {
  if (selectedAccountId) loadGroups(selectedAccountId, true);
}

async function startBot(groupId) {
  if (!selectedAccountId) return;
  const messages = msgBox.value.split('\n').map(l => l.trim()).filter(Boolean);
  if (messages.length === 0) {
    alert('Önce mesaj kutusuna en az 1 satır mesaj yazın.');
    return;
  }
  const delayMs = getDelayMs();
  const res = await fetch('/api/bots/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId: selectedAccountId, groupId, messages, delayMs })
  });
  if (res.ok) loadGroups(selectedAccountId, false);
}

async function stopBot(groupId) {
  if (!selectedAccountId) return;
  const res = await fetch('/api/bots/stop', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId: selectedAccountId, groupId })
  });
  if (res.ok) loadGroups(selectedAccountId, false);
}

socket.on('accounts_update', (list) => {
  accounts = list;
  renderAccounts();
});

socket.on('groups_update', (payload) => {
  if (payload.accountId === selectedAccountId) {
    loadGroups(selectedAccountId, false);
  }
});

loadAccounts();
</script>
</body>
</html>`);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[GÜNEY TOLL] Sunucu ${PORT} portunda çalışıyor...`);
  restoreAllSessions();
});
