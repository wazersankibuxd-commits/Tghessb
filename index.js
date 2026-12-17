const express = require('express');
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '10mb' }));

// Railway healthcheck (girişte ve deploy sırasında sorun çıkmaması için)
app.get('/health', (req, res) => res.status(200).json({ ok: true, uptime: process.uptime() }));

// Sunucu çökme korumaları
process.on('uncaughtException', (err) => console.error('[UNCAUGHT]', err?.message || err));
process.on('unhandledRejection', (err) => console.error('[UNHANDLED]', err?.message || err));

// Kalıcı depolama (Railway Volume varsa DATA_DIR env ile ayarlanabilir, yoksa proje içi ./data)
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
const DATA_FILE = path.join(DATA_DIR, 'tasks.json');

if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });

const accounts = new Map(); // accountId -> { sock, status, phone, pairingCode, groups: [] }
const workers = new Map();  // taskId -> { timer, running, index }
let tasks = [];             // Kalıcı bot/görev listesi

function loadTasks() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      tasks = Array.isArray(parsed) ? parsed : [];
    }
  } catch {
    tasks = [];
  }
}

function saveTasks() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(tasks, null, 2));
  } catch (e) {
    console.error('[SAVE ERROR]', e.message);
  }
}

function cleanPhone(phone) {
  return String(phone || '').replace(/\D/g, '');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function connectAccount(accountId, phoneForPairing = null) {
  const safeId = String(accountId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) return;

  const sessionPath = path.join(SESSIONS_DIR, safeId);
  if (!fs.existsSync(sessionPath)) fs.mkdirSync(sessionPath, { recursive: true });

  const existing = accounts.get(safeId) || {};
  if (existing.sock) {
    try { existing.sock.ev.removeAllListeners(); existing.sock.end(); } catch {}
  }

  const accState = {
    id: safeId,
    phone: phoneForPairing ? cleanPhone(phoneForPairing) : (existing.phone || safeId),
    status: 'connecting',
    pairingCode: null,
    groups: existing.groups || [],
    sock: null
  };
  accounts.set(safeId, accState);

  try {
    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    let version;
    try {
      const v = await fetchLatestBaileysVersion();
      version = v.version;
    } catch {
      version = [2, 3000, 1015901307];
    }

    const sock = makeWASocket({
      version,
      logger: pino({ level: 'silent' }),
      auth: state,
      printQRInTerminal: false,
      browser: ['Ubuntu', 'Chrome', '20.0.04'],
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 25000,
      markOnlineOnConnect: true,
      syncFullHistory: false
    });

    accState.sock = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect } = update;

      if (connection === 'open') {
        accState.status = 'connected';
        accState.pairingCode = null;
        if (sock.user?.id) {
          accState.phone = sock.user.id.split(':')[0].split('@')[0];
        }
        console.log(`[BAĞLANDI] ${safeId} (${accState.phone})`);
        fetchGroups(safeId).catch(() => {});
        // Bu hesaba ait kullanıcı tarafından durdurulmamış tüm botları otomatik başlat
        tasks.filter((t) => t.accountId === safeId && t.active).forEach((t) => startWorker(t.id));
      } else if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        accState.status = shouldReconnect ? 'reconnecting' : 'logged_out';
        console.log(`[KOPTU] ${safeId} kod=${statusCode} reconnect=${shouldReconnect}`);

        if (shouldReconnect) {
          setTimeout(() => connectAccount(safeId), 4000);
        } else {
          try { fs.rmSync(sessionPath, { recursive: true, force: true }); } catch {}
        }
      }
    });

    // Pairing code isteği
    if (phoneForPairing && !sock.authState.creds.registered) {
      const cleaned = cleanPhone(phoneForPairing);
      setTimeout(async () => {
        try {
          if (accState.sock !== sock) return;
          const code = await sock.requestPairingCode(cleaned);
          accState.pairingCode = code?.match(/.{1,4}/g)?.join('-') || code;
          accState.status = 'pairing';
        } catch (err) {
          accState.status = 'error';
          accState.pairingCode = 'HATA: ' + (err?.message || 'Kod alınamadı');
        }
      }, 3000);
    }
  } catch (err) {
    accState.status = 'error';
    console.error(`[HATA] ${safeId}:`, err?.message || err);
    setTimeout(() => connectAccount(safeId), 6000);
  }
}

async function fetchGroups(accountId) {
  const acc = accounts.get(accountId);
  if (!acc || !acc.sock || acc.status !== 'connected') {
    throw new Error('Hesap bağlı değil.');
  }
  const all = await acc.sock.groupFetchAllParticipating();
  acc.groups = Object.values(all)
    .map((g) => ({
      id: g.id,
      subject: g.subject || g.id
    }))
    .sort((a, b) => a.subject.localeCompare(b.subject));
  return acc.groups;
}

function stopWorker(taskId) {
  const w = workers.get(taskId);
  if (w) {
    w.running = false;
    if (w.timer) clearTimeout(w.timer);
    workers.delete(taskId);
  }
}

function startWorker(taskId) {
  stopWorker(taskId);
  const task = tasks.find((t) => t.id === taskId);
  if (!task || !task.active) return;

  const w = { running: true, index: task.lastIndex || 0, timer: null };
  workers.set(taskId, w);

  const loop = async () => {
    if (!w.running) return;
    const currentTask = tasks.find((t) => t.id === taskId);
    if (!currentTask || !currentTask.active) {
      stopWorker(taskId);
      return;
    }

    const totalDelayMs = Math.max(1000, Number(currentTask.intervalSec || 5) * 1000);
    const acc = accounts.get(currentTask.accountId);
    const lines = String(currentTask.messages || '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);

    if (acc && acc.status === 'connected' && acc.sock && lines.length > 0 && currentTask.groupId) {
      const msgText = lines[w.index % lines.length];
      w.index = (w.index + 1) % lines.length;
      currentTask.lastIndex = w.index;

      // Mesaj hızına bağlı otomatik typing ("yazıyor...") süresi
      // Toplam sürenin %60'ı kadar (en az 700ms, en fazla 8000ms)
      const typingMs = currentTask.typingEnabled !== false
        ? Math.min(8000, Math.max(700, Math.floor(totalDelayMs * 0.6)))
        : 0;
      const waitAfterMs = Math.max(300, totalDelayMs - typingMs);

      try {
        if (typingMs > 0) {
          await acc.sock.sendPresenceUpdate('composing', currentTask.groupId);
          await sleep(typingMs);
        }

        // Kullanıcı typing sırasında botu durdurduysa gönderme
        if (!w.running || !currentTask.active) {
          try { await acc.sock.sendPresenceUpdate('paused', currentTask.groupId); } catch {}
          stopWorker(taskId);
          return;
        }

        await acc.sock.sendMessage(currentTask.groupId, { text: msgText });
        if (typingMs > 0) {
          try { await acc.sock.sendPresenceUpdate('paused', currentTask.groupId); } catch {}
        }

        currentTask.sentCount = (currentTask.sentCount || 0) + 1;
        currentTask.lastError = '';
        currentTask.lastSentAt = new Date().toISOString();
      } catch (err) {
        currentTask.lastError = err?.message || 'Gönderim hatası';
      }
      saveTasks();

      if (w.running) {
        w.timer = setTimeout(loop, waitAfterMs);
      }
    } else {
      if (w.running) {
        w.timer = setTimeout(loop, Math.min(totalDelayMs, 3000));
      }
    }
  };

  loop();
}

// Sunucu açıldığında eski oturumları ve aktif botları geri yükle
function restoreAll() {
  loadTasks();
  if (!fs.existsSync(SESSIONS_DIR)) return;
  const dirs = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  dirs.forEach((id) => connectAccount(id));
}

// --- API ROTALARI ---

app.get('/api/state', (req, res) => {
  const accList = Array.from(accounts.values()).map((a) => ({
    id: a.id,
    phone: a.phone,
    status: a.status,
    pairingCode: a.pairingCode,
    groups: a.groups
  }));
  res.json({ accounts: accList, tasks });
});

app.post('/api/accounts/pair', async (req, res) => {
  const { phone } = req.body;
  const cleaned = cleanPhone(phone);
  if (!cleaned || cleaned.length < 8) {
    return res.status(400).json({ error: 'Geçerli bir ülke kodlu numara girin (ör: 905551234567)' });
  }
  await connectAccount(cleaned, cleaned);
  res.json({ ok: true, id: cleaned });
});

app.post('/api/accounts/:id/groups', async (req, res) => {
  try {
    const groups = await fetchGroups(req.params.id);
    res.json({ ok: true, groups });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/accounts/:id/reconnect', async (req, res) => {
  await connectAccount(req.params.id);
  res.json({ ok: true });
});

app.delete('/api/accounts/:id', (req, res) => {
  const id = req.params.id;
  tasks.filter((t) => t.accountId === id).forEach((t) => stopWorker(t.id));
  tasks = tasks.filter((t) => t.accountId !== id);
  saveTasks();

  const acc = accounts.get(id);
  if (acc?.sock) {
    try { acc.sock.logout(); } catch {}
    try { acc.sock.end(); } catch {}
  }
  accounts.delete(id);

  const sessionPath = path.join(SESSIONS_DIR, id);
  try { fs.rmSync(sessionPath, { recursive: true, force: true }); } catch {}

  res.json({ ok: true });
});

app.post('/api/tasks', (req, res) => {
  const { accountId, groupId, groupName, intervalSec, messages, typingEnabled } = req.body;
  if (!accountId || !groupId || !messages) {
    return res.status(400).json({ error: 'Hesap, grup ve mesaj listesi zorunludur.' });
  }
  const task = {
    id: 'bot_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
    accountId,
    groupId,
    groupName: groupName || groupId,
    intervalSec: Math.max(1, Number(intervalSec) || 5),
    typingEnabled: typingEnabled !== false,
    messages: String(messages),
    active: false,
    sentCount: 0,
    lastIndex: 0,
    lastError: '',
    lastSentAt: null
  };
  tasks.unshift(task);
  saveTasks();
  res.json({ ok: true, task });
});

app.post('/api/tasks/:id/toggle', (req, res) => {
  const task = tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'Bot bulunamadı' });
  task.active = !task.active;
  saveTasks();
  if (task.active) startWorker(task.id);
  else stopWorker(task.id);
  res.json({ ok: true, active: task.active });
});

app.put('/api/tasks/:id', (req, res) => {
  const task = tasks.find((t) => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'Bot bulunamadı' });
  if (req.body.intervalSec !== undefined) task.intervalSec = Math.max(1, Number(req.body.intervalSec) || 5);
  if (req.body.messages !== undefined) task.messages = String(req.body.messages);
  if (req.body.typingEnabled !== undefined) task.typingEnabled = Boolean(req.body.typingEnabled);
  saveTasks();
  res.json({ ok: true, task });
});

app.delete('/api/tasks/:id', (req, res) => {
  stopWorker(req.params.id);
  tasks = tasks.filter((t) => t.id !== req.params.id);
  saveTasks();
  res.json({ ok: true });
});

// --- ARAYÜZ (SADE SİYAH TEMA + SEKMELİ YAPI) ---
const HTML = `<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>WhatsApp Bot Paneli</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  body { background: #000; color: #eaeaea; padding: 18px; max-width: 1100px; margin: 0 auto; }
  .header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; flex-wrap: wrap; gap: 10px; }
  h1 { font-size: 19px; font-weight: 600; letter-spacing: 0.3px; }
  .tabs { display: flex; gap: 8px; margin-bottom: 16px; border-bottom: 1px solid #1f1f1f; padding-bottom: 10px; }
  .tab-btn { background: #0d0d0d; color: #aaa; border: 1px solid #222; border-radius: 7px; padding: 9px 16px; font-size: 13px; font-weight: 600; cursor: pointer; }
  .tab-btn.active { background: #fff; color: #000; border-color: #fff; }
  .tab-content { display: none; }
  .tab-content.active { display: block; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
  @media (max-width: 768px) { .grid { grid-template-columns: 1fr; } }
  .card { background: #0d0d0d; border: 1px solid #222; border-radius: 10px; padding: 16px; margin-bottom: 16px; }
  h2 { font-size: 12px; font-weight: 600; color: #888; text-transform: uppercase; margin-bottom: 12px; letter-spacing: 0.7px; }
  input, select, textarea { width: 100%; background: #000; color: #fff; border: 1px solid #2a2a2a; border-radius: 6px; padding: 10px; font-size: 14px; margin-bottom: 10px; outline: none; }
  input:focus, select:focus, textarea:focus { border-color: #555; }
  textarea { min-height: 120px; resize: vertical; line-height: 1.5; }
  button { background: #fff; color: #000; border: none; border-radius: 6px; padding: 10px 14px; font-size: 13px; font-weight: 600; cursor: pointer; transition: opacity .15s; }
  button:hover { opacity: 0.85; }
  button.sec { background: #1a1a1a; color: #ddd; border: 1px solid #333; }
  button.danger { background: #2a0e0e; color: #ff6b6b; border: 1px solid #4d1919; }
  button.start { background: #0f2e1a; color: #4ade80; border: 1px solid #1b5230; }
  .row { display: flex; gap: 8px; align-items: center; }
  .check-row { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; font-size: 13px; color: #ccc; }
  .check-row input { width: auto; margin: 0; }
  .acc-item { display: flex; justify-content: space-between; align-items: center; background: #050505; border: 1px solid #1e1e1e; border-radius: 8px; padding: 10px 12px; margin-bottom: 8px; gap: 8px; flex-wrap: wrap; }
  .badge { font-size: 11px; padding: 3px 8px; border-radius: 4px; background: #1a1a1a; color: #aaa; margin-left: 6px; }
  .badge.connected { background: #0f2e1a; color: #4ade80; }
  .badge.pairing { background: #2e240f; color: #fbbf24; }
  .badge.reconnecting { background: #1e293b; color: #60a5fa; }
  .code-box { font-family: monospace; font-size: 17px; color: #fbbf24; letter-spacing: 2px; margin-top: 5px; }
  .task-item { background: #050505; border: 1px solid #1e1e1e; border-radius: 8px; padding: 14px; margin-bottom: 10px; }
  .task-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; }
  .muted { color: #777; font-size: 12px; margin-top: 4px; }
  .err { color: #ff6b6b; font-size: 12px; margin-top: 4px; }
</style>
</head>
<body>
  <div class="header">
    <h1>WhatsApp Çoklu Bot Paneli</h1>
    <div id="topStats" class="muted"></div>
  </div>

  <div class="tabs">
    <button class="tab-btn active" id="tabBtnSetup" onclick="switchTab('setup')">Hesaplar & Bot Ekle</button>
    <button class="tab-btn" id="tabBtnBots" onclick="switchTab('bots')">Botlarım (<span id="botCount">0</span>)</button>
  </div>

  <!-- SEKME 1: HESAPLAR & BOT EKLE -->
  <div id="tabSetup" class="tab-content active">
    <div class="grid">
      <div class="card">
        <h2>Hesap Ekle (Pairing Code)</h2>
        <div class="row">
          <input id="phoneInput" placeholder="905551234567" style="margin-bottom:0" />
          <button onclick="pairAccount()" style="white-space:nowrap;">Kod Al</button>
        </div>
        <div id="accountsList" style="margin-top:14px;"></div>
      </div>

      <div class="card">
        <h2>Yeni Bot Oluştur</h2>
        <label class="muted">Hesap Seç</label>
        <div class="row" style="margin-bottom:10px; margin-top:4px;">
          <select id="taskAccount" style="margin-bottom:0;" onchange="onAccountSelect()"></select>
          <button class="sec" onclick="refreshGroups()" style="white-space:nowrap;">Grupları Çek</button>
        </div>

        <label class="muted">Grup Seç</label>
        <select id="taskGroup" style="margin-top:4px;"></select>

        <label class="muted">Gönderim Hızı (Saniye - Mesaj ve Typing buna göre ayarlanır)</label>
        <input id="taskInterval" type="number" min="1" value="5" style="margin-top:4px;" />

        <div class="check-row">
          <input type="checkbox" id="taskTyping" checked />
          <label for="taskTyping">Otomatik "yazıyor..." (typing) efekti aktif</label>
        </div>

        <label class="muted">Mesaj Tablosu (Her satır 1 mesaj - sonsuz döngü)</label>
        <textarea id="taskMessages" style="margin-top:4px;" placeholder="Mesaj 1&#10;Mesaj 2&#10;Mesaj 3"></textarea>

        <button onclick="createTask()" style="width:100%;">Bot Olarak Ekle</button>
      </div>
    </div>
  </div>

  <!-- SEKME 2: BOTLARIM -->
  <div id="tabBots" class="tab-content">
    <div class="card">
      <h2>Açılan Botlar (İstediğin zaman aç / kapa)</h2>
      <div id="tasksList"></div>
    </div>
  </div>

<script>
let state = { accounts: [], tasks: [] };

function switchTab(name) {
  document.getElementById('tabSetup').classList.toggle('active', name === 'setup');
  document.getElementById('tabBots').classList.toggle('active', name === 'bots');
  document.getElementById('tabBtnSetup').classList.toggle('active', name === 'setup');
  document.getElementById('tabBtnBots').classList.toggle('active', name === 'bots');
}

async function loadState() {
  try {
    const res = await fetch('/api/state');
    state = await res.json();
    render();
  } catch (e) {}
}

function render() {
  const activeCount = state.tasks.filter(t => t.active).length;
  document.getElementById('botCount').textContent = state.tasks.length;
  document.getElementById('topStats').textContent =
    state.accounts.length + ' hesap · ' + activeCount + ' aktif bot';

  const accList = document.getElementById('accountsList');
  if (state.accounts.length === 0) {
    accList.innerHTML = '<div class="muted">Henüz ekli hesap yok.</div>';
  } else {
    accList.innerHTML = state.accounts.map(a => \`
      <div class="acc-item">
        <div>
          <strong>\${a.phone || a.id}</strong>
          <span class="badge \${a.status}">\${a.status}</span>
          \${a.pairingCode ? '<div class="code-box">' + a.pairingCode + '</div>' : ''}
        </div>
        <div class="row">
          <button class="sec" onclick="reconnectAcc('\${a.id}')">Yenile</button>
          <button class="danger" onclick="deleteAcc('\${a.id}')">Sil</button>
        </div>
      </div>
    \`).join('');
  }

  const sel = document.getElementById('taskAccount');
  const prevAcc = sel.value;
  sel.innerHTML = state.accounts.length === 0
    ? '<option value="">Hesap yok</option>'
    : state.accounts.map(a => \`<option value="\${a.id}">\${a.phone || a.id} (\${a.status})</option>\`).join('');
  if (prevAcc && state.accounts.some(a => a.id === prevAcc)) sel.value = prevAcc;
  onAccountSelect();

  const tasksDiv = document.getElementById('tasksList');
  if (state.tasks.length === 0) {
    tasksDiv.innerHTML = '<div class="muted">Henüz eklenmiş bot yok. "Hesaplar & Bot Ekle" sekmesinden ekleyebilirsin.</div>';
  } else {
    tasksDiv.innerHTML = state.tasks.map(t => \`
      <div class="task-item">
        <div class="task-head">
          <div>
            <strong>\${t.groupName}</strong>
            <span class="badge \${t.active ? 'connected' : ''}">\${t.active ? 'ÇALIŞIYOR' : 'DURDU'}</span>
            <div class="muted">
              Hesap: <strong>\${t.accountId}</strong> · Hız: \${t.intervalSec} sn · Typing: \${t.typingEnabled !== false ? 'Açık' : 'Kapalı'} · Gönderilen: \${t.sentCount || 0}
            </div>
            \${t.lastError ? '<div class="err">Son hata: ' + t.lastError + '</div>' : ''}
          </div>
          <div class="row">
            <button class="\${t.active ? 'danger' : 'start'}" onclick="toggleTask('\${t.id}')">\${t.active ? 'Durdur' : 'Başlat'}</button>
            <button class="sec" onclick="deleteTask('\${t.id}')">Sil</button>
          </div>
        </div>
      </div>
    \`).join('');
  }
}

function onAccountSelect() {
  const accId = document.getElementById('taskAccount').value;
  const groupSel = document.getElementById('taskGroup');
  const prevGrp = groupSel.value;
  const acc = state.accounts.find(a => a.id === accId);
  if (!acc || !acc.groups || acc.groups.length === 0) {
    groupSel.innerHTML = '<option value="">Grup yok ("Grupları Çek"e bas)</option>';
    return;
  }
  groupSel.innerHTML = acc.groups.map(g => \`<option value="\${g.id}">\${g.subject}</option>\`).join('');
  if (prevGrp && acc.groups.some(g => g.id === prevGrp)) groupSel.value = prevGrp;
}

async function pairAccount() {
  const phone = document.getElementById('phoneInput').value.trim();
  if (!phone) return alert('Numara girin (ör: 905551234567)');
  const res = await fetch('/api/accounts/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone })
  });
  const data = await res.json();
  if (data.error) return alert(data.error);
  document.getElementById('phoneInput').value = '';
  loadState();
}

async function refreshGroups() {
  const accId = document.getElementById('taskAccount').value;
  if (!accId) return;
  const res = await fetch('/api/accounts/' + encodeURIComponent(accId) + '/groups', { method: 'POST' });
  const data = await res.json();
  if (data.error) return alert(data.error);
  loadState();
}

async function reconnectAcc(id) {
  await fetch('/api/accounts/' + encodeURIComponent(id) + '/reconnect', { method: 'POST' });
  loadState();
}

async function deleteAcc(id) {
  if (!confirm('Hesap ve ona bağlı tüm botlar silinsin mi?')) return;
  await fetch('/api/accounts/' + encodeURIComponent(id), { method: 'DELETE' });
  loadState();
}

async function createTask() {
  const accountId = document.getElementById('taskAccount').value;
  const groupSel = document.getElementById('taskGroup');
  const groupId = groupSel.value;
  const groupName = groupSel.options[groupSel.selectedIndex]?.text || groupId;
  const intervalSec = document.getElementById('taskInterval').value;
  const typingEnabled = document.getElementById('taskTyping').checked;
  const messages = document.getElementById('taskMessages').value;

  if (!accountId || !groupId || !messages.trim()) {
    return alert('Hesap, grup ve en az 1 mesaj satırı girin.');
  }

  const res = await fetch('/api/tasks', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId, groupId, groupName, intervalSec, typingEnabled, messages })
  });
  const data = await res.json();
  if (data.error) return alert(data.error);
  document.getElementById('taskMessages').value = '';
  await loadState();
  switchTab('bots');
}

async function toggleTask(id) {
  await fetch('/api/tasks/' + encodeURIComponent(id) + '/toggle', { method: 'POST' });
  loadState();
}

async function deleteTask(id) {
  await fetch('/api/tasks/' + encodeURIComponent(id), { method: 'DELETE' });
  loadState();
}

loadState();
setInterval(loadState, 3000);
</script>
</body>
</html>`;

app.get('/', (req, res) => res.send(HTML));
app.use((req, res) => res.send(HTML));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Panel çalışıyor: http://0.0.0.0:${PORT}`);
  restoreAll();
});
