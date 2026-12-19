const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const fs = require('fs');
const path = require('path');

// === ÇÖKME ÖNLEYİCİ KALKAN ===
process.on('uncaughtException', (err) => {
  console.error('[SİSTEM KORUMA] uncaughtException:', err.message);
});
process.on('unhandledRejection', (reason) => {
  console.error('[SİSTEM KORUMA] unhandledRejection:', reason);
});

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.json({ limit: '5mb' }));

const AUTH_DIR = path.join(__dirname, '.wwebjs_auth');
const DATA_FILE = path.join(__dirname, 'sessions.json');
const MESSAGES_FILE = path.join(__dirname, 'messages.json');

if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });

const clients = new Map();
const accountState = new Map();
const activeTasks = new Map();

function loadSavedAccounts() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    }
  } catch (e) {
    console.error('sessions.json okunamadı:', e.message);
  }
  return [];
}

function saveAccountsList() {
  try {
    const list = Array.from(accountState.values()).map((a) => ({
      id: a.id,
      name: a.name
    }));
    fs.writeFileSync(DATA_FILE, JSON.stringify(list, null, 2));
  } catch (e) {
    console.error('sessions.json yazılamadı:', e.message);
  }
}

function loadMessagesTable() {
  try {
    if (fs.existsSync(MESSAGES_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(MESSAGES_FILE, 'utf8'));
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (e) {
    console.error('messages.json okunamadı:', e.message);
  }
  return ['Merhaba', 'GÜNEY TOOL aktif'];
}

function saveMessagesTable(messages) {
  try {
    const clean = (Array.isArray(messages) ? messages : [])
      .map((m) => String(m || '').trim())
      .filter(Boolean);
    fs.writeFileSync(MESSAGES_FILE, JSON.stringify(clean, null, 2));
    return clean;
  } catch (e) {
    console.error('messages.json yazılamadı:', e.message);
    return [];
  }
}

let messagesTable = loadMessagesTable();

function emitState() {
  const accounts = Array.from(accountState.values()).map((a) => ({
    id: a.id,
    name: a.name,
    status: a.status,
    qr: a.qr,
    phone: a.phone,
    groups: a.groups
  }));
  const tasks = Array.from(activeTasks.values()).map((t) => ({
    id: t.id,
    accountId: t.accountId,
    accountName: t.accountName,
    groupId: t.groupId,
    groupName: t.groupName,
    intervalMs: t.intervalMs,
    typingMs: t.typingMs,
    sentCount: t.sentCount,
    running: t.running,
    lastError: t.lastError
  }));
  io.emit('state_update', { accounts, tasks, messages: messagesTable });
}

function initWhatsAppAccount(id, name) {
  if (clients.has(id)) return;

  accountState.set(id, {
    id,
    name: name || id,
    status: 'initializing',
    qr: null,
    phone: null,
    groups: []
  });
  saveAccountsList();
  emitState();

  const client = new Client({
    authStrategy: new LocalAuth({ clientId: id, dataPath: AUTH_DIR }),
    puppeteer: {
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--no-first-run',
        '--no-zygote',
        '--disable-gpu'
      ]
    }
  });

  clients.set(id, client);

  client.on('qr', async (qr) => {
    try {
      const qrDataUrl = await qrcode.toDataURL(qr);
      const st = accountState.get(id);
      if (st) {
        st.status = 'qr';
        st.qr = qrDataUrl;
        emitState();
      }
    } catch (e) {
      console.error('QR üretim hatası:', e.message);
    }
  });

  client.on('authenticated', () => {
    const st = accountState.get(id);
    if (st) {
      st.status = 'authenticated';
      st.qr = null;
      emitState();
    }
  });

  client.on('ready', async () => {
    const st = accountState.get(id);
    if (st) {
      st.status = 'ready';
      st.qr = null;
      st.phone = client.info && client.info.wid ? client.info.wid.user : 'Bağlı';
      emitState();
      await fetchGroupsForAccount(id);
    }
  });

  client.on('auth_failure', (msg) => {
    const st = accountState.get(id);
    if (st) {
      st.status = 'error';
      st.qr = null;
      emitState();
    }
    console.error(`[${id}] Auth hatası:`, msg);
  });

  client.on('disconnected', (reason) => {
    const st = accountState.get(id);
    if (st) {
      st.status = 'disconnected';
      st.qr = null;
      emitState();
    }
    console.warn(`[${id}] Bağlantı koptu (${reason}), 5 sn içinde yeniden bağlanılıyor...`);
    clients.delete(id);
    setTimeout(() => {
      try {
        initWhatsAppAccount(id, name);
      } catch (e) {}
    }, 5000);
  });

  client.initialize().catch((err) => {
    console.error(`[${id}] Başlatma hatası:`, err.message);
    const st = accountState.get(id);
    if (st) {
      st.status = 'error';
      emitState();
    }
  });
}

async function fetchGroupsForAccount(id) {
  const client = clients.get(id);
  const st = accountState.get(id);
  if (!client || !st || st.status !== 'ready') return [];
  try {
    const chats = await client.getChats();
    const groups = chats
      .filter((c) => c.isGroup)
      .map((g) => ({
        id: g.id._serialized,
        name: g.name || 'İsimsiz Grup'
      }));
    st.groups = groups;
    emitState();
    return groups;
  } catch (e) {
    console.error(`[${id}] Grup çekme hatası:`, e.message);
    return [];
  }
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

// === SONSUZ DÖNGÜ MESAJ MOTORU ===
async function runLoopTask(taskId) {
  const task = activeTasks.get(taskId);
  if (!task) return;

  let msgIndex = 0;

  while (task.running && !task.stopFlag) {
    const cycleStart = Date.now();
    try {
      const client = clients.get(task.accountId);
      const st = accountState.get(task.accountId);

      if (!client || !st || st.status !== 'ready') {
        task.lastError = 'Hesap hazır değil, yeniden bekleniyor...';
        emitState();
        await sleep(2500);
        continue;
      }

      const pool = messagesTable.length > 0 ? messagesTable : task.messages;
      const text = pool[msgIndex % pool.length];
      msgIndex++;

      const chat = await client.getChatById(task.groupId);

      if (task.typingMs > 0) {
        try {
          await chat.sendStateTyping();
          await sleep(task.typingMs);
        } catch (typingErr) {}
      }

      if (task.stopFlag) break;

      await chat.sendMessage(text);
      try {
        await chat.clearState();
      } catch (e) {}

      task.sentCount++;
      task.lastError = null;
      emitState();
    } catch (err) {
      task.lastError = err && err.message ? err.message : 'Gönderim hatası (tekrar deneniyor)';
      emitState();
      await sleep(1000);
    }

    const elapsed = Date.now() - cycleStart;
    const waitTime = Math.max(50, task.intervalMs - elapsed);
    if (task.running && !task.stopFlag) {
      await sleep(waitTime);
    }
  }

  task.running = false;
  emitState();
}

// === API ENDPOINTS ===
app.post('/api/messages/save', (req, res) => {
  const { messages } = req.body || {};
  messagesTable = saveMessagesTable(messages);
  emitState();
  res.json({ ok: true, messages: messagesTable });
});

app.post('/api/accounts/add', (req, res) => {
  const { name } = req.body || {};
  const cleanName = (name || 'WP Hesap ' + (accountState.size + 1)).trim();
  const id = 'wp_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
  initWhatsAppAccount(id, cleanName);
  res.json({ ok: true, id, name: cleanName });
});

app.post('/api/accounts/groups', async (req, res) => {
  const { accountId } = req.body || {};
  const groups = await fetchGroupsForAccount(accountId);
  res.json({ ok: true, groups });
});

app.post('/api/accounts/remove', async (req, res) => {
  const { accountId } = req.body || {};
  for (const [tid, t] of activeTasks.entries()) {
    if (t.accountId === accountId) {
      t.running = false;
      t.stopFlag = true;
      activeTasks.delete(tid);
    }
  }
  const client = clients.get(accountId);
  if (client) {
    try { await client.logout(); } catch (e) {}
    try { await client.destroy(); } catch (e) {}
    clients.delete(accountId);
  }
  accountState.delete(accountId);
  saveAccountsList();
  emitState();
  res.json({ ok: true });
});

app.post('/api/tasks/start', (req, res) => {
  const { accountId, groupId, messages, intervalSec, typingMs } = req.body || {};
  const st = accountState.get(accountId);
  if (!st || st.status !== 'ready') {
    return res.status(400).json({ ok: false, error: 'Seçili hesap henüz bağlı değil.' });
  }
  if (!groupId) {
    return res.status(400).json({ ok: false, error: 'Lütfen bir hedef grup seçin.' });
  }

  const savedMsgs = saveMessagesTable(messages || messagesTable);
  messagesTable = savedMsgs.length ? savedMsgs : messagesTable;

  if (!messagesTable.length) {
    return res.status(400).json({ ok: false, error: 'Mesaj tablosuna en az 1 satır girin.' });
  }

  const grp = st.groups.find((g) => g.id === groupId);
  const taskId = 'task_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
  const intervalMs = Math.max(200, Math.round((Number(intervalSec) || 2) * 1000));
  const safeTypingMs = Math.max(0, Math.round(Number(typingMs) || 0));

  activeTasks.set(taskId, {
    id: taskId,
    accountId,
    accountName: st.name,
    groupId,
    groupName: grp ? grp.name : groupId,
    messages: [...messagesTable],
    intervalMs,
    typingMs: safeTypingMs,
    sentCount: 0,
    running: true,
    stopFlag: false,
    lastError: null
  });

  emitState();
  runLoopTask(taskId);
  res.json({ ok: true, taskId });
});

app.post('/api/tasks/stop', (req, res) => {
  const { taskId } = req.body || {};
  const t = activeTasks.get(taskId);
  if (t) {
    t.running = false;
    t.stopFlag = true;
    emitState();
  }
  res.json({ ok: true });
});

app.post('/api/tasks/stop-all', (req, res) => {
  for (const t of activeTasks.values()) {
    t.running = false;
    t.stopFlag = true;
  }
  emitState();
  res.json({ ok: true });
});

// === SİYAH SADE GÜNEY TOOL ARAYÜZÜ ===
app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
<title>GÜNEY TOOL — WhatsApp</title>
<script src="/socket.io/socket.io.js"></script>
<style>
  :root {
    --bg: #050505;
    --panel: #0c0c0c;
    --row: #111111;
    --border: #222222;
    --text: #f3f4f6;
    --muted: #8a8f98;
    --green: #16a34a;
    --red: #dc2626;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  body { background: var(--bg); color: var(--text); min-height: 100vh; padding-bottom: 40px; }
  .topbar {
    display: flex; align-items: center; justify-content: space-between;
    padding: 13px 16px; border-bottom: 1px solid var(--border);
    background: #050505; position: sticky; top: 0; z-index: 50;
  }
  .brand { font-size: 14px; font-weight: 800; letter-spacing: 2px; }
  .pill {
    font-size: 10px; font-weight: 700; letter-spacing: 0.7px;
    padding: 5px 10px; border-radius: 999px;
    border: 1px solid #262626; background: #0f0f0f; color: #d4d4d8;
  }
  .container { max-width: 520px; margin: 0 auto; padding: 14px; }
  .card {
    background: var(--panel); border: 1px solid var(--border);
    border-radius: 12px; padding: 14px; margin-bottom: 12px;
  }
  .card-title { font-size: 14px; font-weight: 700; margin-bottom: 10px; color: #fff; }
  label { display: block; font-size: 11px; color: var(--muted); margin: 8px 0 5px; font-weight: 600; }
  input, select {
    width: 100%; background: var(--bg); border: 1px solid var(--border);
    border-radius: 8px; color: var(--text); padding: 10px 12px; font-size: 13px; outline: none;
  }
  input:focus, select:focus { border-color: #52525b; }
  .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .btn-row { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 10px; }
  button {
    border: none; border-radius: 8px; padding: 11px 12px;
    font-size: 13px; font-weight: 700; cursor: pointer; color: #fff;
  }
  button:active { opacity: 0.85; }
  .btn-start { background: var(--green); }
  .btn-stop { background: var(--red); }
  .btn-neutral { background: #18181b; border: 1px solid #27272a; color: #e4e4e7; }

  /* Kutucuk içinde alt alta mesaj tablosu */
  .msg-box {
    border: 1px solid var(--border); border-radius: 10px;
    background: var(--bg); padding: 8px; max-height: 320px; overflow-y: auto;
  }
  .msg-row {
    display: grid; grid-template-columns: 32px 1fr 36px; gap: 6px; align-items: center;
    background: var(--row); border: 1px solid #1f1f1f; border-radius: 8px;
    padding: 6px; margin-bottom: 6px;
  }
  .msg-row:last-child { margin-bottom: 0; }
  .msg-idx { text-align: center; font-size: 11px; color: var(--muted); font-weight: 700; }
  .msg-input { padding: 7px 9px; font-size: 13px; background: #070707; }
  .msg-del { padding: 7px 0; font-size: 12px; background: var(--red); }

  .item {
    border: 1px solid #1e1e1e; background: var(--bg); border-radius: 9px;
    padding: 10px; margin-top: 8px;
  }
  .item-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .meta { font-size: 11px; color: var(--muted); margin-top: 4px; }
  .qr-wrap { margin-top: 8px; text-align: center; }
  .qr-wrap img { width: 190px; height: 190px; background: #fff; padding: 8px; border-radius: 8px; }
  .empty { font-size: 12px; color: var(--muted); text-align: center; padding: 10px 0; }
</style>
</head>
<body>
  <div class="topbar">
    <div class="brand">GÜNEY TOOL</div>
    <div class="pill">KALICI OTURUM · WP</div>
  </div>

  <div class="container">
    <!-- HESAP EKLE -->
    <div class="card">
      <div class="card-title">Hesap Girişi (Sınırsız QR)</div>
      <input id="accName" placeholder="Hesap adı (örn. WP 1)" />
      <div class="btn-row">
        <button class="btn-start" onclick="addAccount()">QR Getir</button>
        <button class="btn-neutral" onclick="refreshGroups()">Grupları Çek</button>
      </div>
      <div id="accountsContainer"><div class="empty">Henüz hesap yok.</div></div>
    </div>

    <!-- GÖREV & HIZ -->
    <div class="card">
      <div class="card-title">Görev Ayarları</div>
      <label>Hesap</label>
      <select id="taskAccount" onchange="populateGroups()"></select>

      <label>Grup</label>
      <select id="taskGroup"></select>

      <div class="grid-2">
        <div>
          <label>Hız (sn)</label>
          <input id="intervalSec" type="number" step="0.1" min="0.2" value="2" />
        </div>
        <div>
          <label>Typing (ms)</label>
          <input id="typingMs" type="number" step="100" min="0" value="800" />
        </div>
      </div>

      <div class="btn-row">
        <button class="btn-start" onclick="startTask()">Başlat</button>
        <button class="btn-stop" onclick="stopAll()">Durdur</button>
      </div>
    </div>

    <!-- KALICI MESAJ TABLOSU -->
    <div class="card">
      <div class="card-title">Mesaj Tablosu (Kalıcı · Her Satır 1 Mesaj)</div>
      <div id="msgTable" class="msg-box"></div>
      <div class="btn-row">
        <button class="btn-neutral" onclick="addMsgRow()">+ Satır Ekle</button>
        <button class="btn-start" onclick="saveMessages()">Tabloyu Kaydet</button>
      </div>
    </div>

    <!-- AKTİF DÖNGÜLER -->
    <div class="card">
      <div class="card-title">Aktif Döngüler</div>
      <div id="tasksContainer"><div class="empty">Çalışan döngü yok.</div></div>
    </div>
  </div>

<script>
  const socket = io();
  let state = { accounts: [], tasks: [], messages: [] };
  let draftMessages = [];
  let initializedDraft = false;

  socket.on('state_update', (data) => {
    state = data;
    if (!initializedDraft || document.activeElement?.dataset?.msgRow === undefined) {
      draftMessages = Array.isArray(data.messages) && data.messages.length ? [...data.messages] : [''];
      initializedDraft = true;
      renderMessageTable();
    }
    renderAccounts();
    renderSelectors();
    renderTasks();
  });

  function renderMessageTable() {
    const box = document.getElementById('msgTable');
    if (!draftMessages.length) draftMessages = [''];
    box.innerHTML = draftMessages.map((msg, i) => \`
      <div class="msg-row">
        <div class="msg-idx">\${i + 1}</div>
        <input class="msg-input" data-msg-row="\${i}" value="\${escapeHtml(msg)}" oninput="draftMessages[\${i}] = this.value" placeholder="Mesaj satırı..." />
        <button class="msg-del" onclick="removeMsgRow(\${i})">✕</button>
      </div>
    \`).join('');
  }

  function escapeHtml(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  }

  function addMsgRow() {
    draftMessages.push('');
    renderMessageTable();
  }

  function removeMsgRow(i) {
    draftMessages.splice(i, 1);
    if (!draftMessages.length) draftMessages = [''];
    renderMessageTable();
    saveMessages();
  }

  async function saveMessages() {
    const clean = draftMessages.map(m => String(m || '').trim()).filter(Boolean);
    const res = await fetch('/api/messages/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: clean })
    });
    const data = await res.json();
    if (data.ok) {
      draftMessages = data.messages.length ? [...data.messages] : [''];
      renderMessageTable();
    }
  }

  async function addAccount() {
    const input = document.getElementById('accName');
    const name = input.value.trim();
    input.value = '';
    await fetch('/api/accounts/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name })
    });
  }

  async function refreshGroups() {
    const accountId = document.getElementById('taskAccount').value;
    if (!accountId) return alert('Önce bağlı bir hesap seçin.');
    await fetch('/api/accounts/groups', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId })
    });
  }

  async function removeAccount(accountId) {
    await fetch('/api/accounts/remove', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId })
    });
  }

  async function startTask() {
    const cleanMsgs = draftMessages.map(m => String(m || '').trim()).filter(Boolean);
    const body = {
      accountId: document.getElementById('taskAccount').value,
      groupId: document.getElementById('taskGroup').value,
      intervalSec: document.getElementById('intervalSec').value,
      typingMs: document.getElementById('typingMs').value,
      messages: cleanMsgs
    };
    const res = await fetch('/api/tasks/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    if (!data.ok) alert(data.error || 'Başlatılamadı');
  }

  async function stopTask(taskId) {
    await fetch('/api/tasks/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId })
    });
  }

  async function stopAll() {
    await fetch('/api/tasks/stop-all', { method: 'POST' });
  }

  function renderAccounts() {
    const box = document.getElementById('accountsContainer');
    if (!state.accounts.length) {
      box.innerHTML = '<div class="empty">Henüz hesap yok.</div>';
      return;
    }
    box.innerHTML = state.accounts.map(a => \`
      <div class="item">
        <div class="item-head">
          <div>
            <b>\${a.name}</b>
            <div class="meta">\${a.status === 'ready' ? 'Aktif · ' + (a.phone || '') : a.status.toUpperCase()} · Grup: \${(a.groups || []).length}</div>
          </div>
          <button class="btn-stop" style="padding:6px 10px;font-size:11px;" onclick="removeAccount('\${a.id}')">Sil</button>
        </div>
        \${a.qr ? '<div class="qr-wrap"><img src="' + a.qr + '" /></div>' : ''}
      </div>
    \`).join('');
  }

  function renderSelectors() {
    const accSel = document.getElementById('taskAccount');
    const prevAcc = accSel.value;
    const readyAccs = state.accounts.filter(a => a.status === 'ready');
    if (!readyAccs.length) {
      accSel.innerHTML = '<option value="">Bağlı hesap yok</option>';
    } else {
      accSel.innerHTML = readyAccs.map(a => \`<option value="\${a.id}">\${a.name} (\${a.phone || 'Bağlı'})</option>\`).join('');
      if (readyAccs.some(a => a.id === prevAcc)) accSel.value = prevAcc;
    }
    populateGroups();
  }

  function populateGroups() {
    const accId = document.getElementById('taskAccount').value;
    const grpSel = document.getElementById('taskGroup');
    const prevGrp = grpSel.value;
    const acc = state.accounts.find(a => a.id === accId);
    if (!acc || !acc.groups || !acc.groups.length) {
      grpSel.innerHTML = '<option value="">Grup yok</option>';
      return;
    }
    grpSel.innerHTML = acc.groups.map(g => \`<option value="\${g.id}">\${g.name}</option>\`).join('');
    if (acc.groups.some(g => g.id === prevGrp)) grpSel.value = prevGrp;
  }

  function renderTasks() {
    const box = document.getElementById('tasksContainer');
    if (!state.tasks.length) {
      box.innerHTML = '<div class="empty">Çalışan döngü yok.</div>';
      return;
    }
    box.innerHTML = state.tasks.map(t => \`
      <div class="item">
        <div class="item-head">
          <div>
            <b>\${t.accountName} → \${t.groupName}</b>
            <div class="meta">Gönderilen: \${t.sentCount} · Hız: \${(t.intervalMs/1000).toFixed(1)}s · Typing: \${t.typingMs}ms</div>
            \${t.lastError ? '<div class="meta" style="color:#fca5a5;">' + t.lastError + '</div>' : ''}
          </div>
          \${t.running
            ? '<button class="btn-stop" style="padding:7px 11px;font-size:12px;" onclick="stopTask(\\'' + t.id + '\\')">Durdur</button>'
            : '<span class="pill">DURDU</span>'}
        </div>
      </div>
    \`).join('');
  }
</script>
</body>
</html>`);
});

const saved = loadSavedAccounts();
saved.forEach((acc) => {
  if (acc && acc.id) initWhatsAppAccount(acc.id, acc.name);
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log('GÜNEY TOOL çalışıyor: http://localhost:' + PORT);
});
