const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data.json');

app.use(express.json({ limit: '5mb' }));

// Kalıcı veri yükleme / kaydetme
const defaultData = {
  tokens: '',
  chatIds: '',
  messages: '',
  delayMs: 1000
};

function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      return { ...defaultData, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) };
    }
  } catch (e) {
    console.error('Veri okuma hatası:', e.message);
  }
  return { ...defaultData };
}

function saveData(data) {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
  } catch (e) {
    console.error('Veri yazma hatası:', e.message);
  }
}

let state = loadData();
let isRunning = false;
let stopFlag = false;
let logs = [];
let stats = { sent: 0, failed: 0 };

function addLog(text, type = 'info') {
  const time = new Date().toLocaleTimeString('tr-TR');
  logs.unshift({ time, text, type });
  if (logs.length > 100) logs.pop();
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

async function sendTelegramMessage(token, chatId, text) {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text })
  });
  const json = await res.json();
  if (!json.ok) {
    throw new Error(json.description || `HTTP ${res.status}`);
  }
  return json;
}

async function runBotLoop() {
  isRunning = true;
  stopFlag = false;
  stats = { sent: 0, failed: 0 };

  const tokens = state.tokens.split('\n').map(s => s.trim()).filter(Boolean);
  const chatIds = state.chatIds.split('\n').map(s => s.trim()).filter(Boolean);
  const messages = state.messages.split('\n').map(s => s.trim()).filter(Boolean);
  const delay = Math.max(50, Number(state.delayMs) || 1000);

  if (!tokens.length || !chatIds.length || !messages.length) {
    addLog('Token, Chat ID veya Mesaj listesi boş!', 'err');
    isRunning = false;
    return;
  }

  addLog(`Başlatıldı | ${tokens.length} token, ${chatIds.length} chat ID, ${messages.length} mesaj, ${delay}ms`, 'ok');

  let tIdx = 0;
  let mIdx = 0;

  while (!stopFlag) {
    const token = tokens[tIdx % tokens.length];
    const msg = messages[mIdx % messages.length];

    for (const chatId of chatIds) {
      if (stopFlag) break;
      try {
        await sendTelegramMessage(token, chatId, msg);
        stats.sent++;
        addLog(`Gönderildi -> ${chatId} (${msg.slice(0, 25)})`, 'ok');
      } catch (err) {
        stats.failed++;
        addLog(`Hata -> ${chatId}: ${err.message}`, 'err');
      }
      if (!stopFlag) await sleep(delay);
    }

    tIdx++;
    mIdx++;
  }

  isRunning = false;
  addLog('Durduruldu.', 'info');
}

// API Endpoints
app.get('/api/state', (req, res) => {
  res.json({ state, isRunning, stats, logs });
});

app.post('/api/save', (req, res) => {
  state = {
    tokens: String(req.body.tokens ?? ''),
    chatIds: String(req.body.chatIds ?? ''),
    messages: String(req.body.messages ?? ''),
    delayMs: Number(req.body.delayMs) || 1000
  };
  saveData(state);
  addLog('Ayarlar kalıcı olarak kaydedildi.', 'ok');
  res.json({ ok: true });
});

app.post('/api/start', (req, res) => {
  if (req.body && Object.keys(req.body).length) {
    state = {
      tokens: String(req.body.tokens ?? state.tokens),
      chatIds: String(req.body.chatIds ?? state.chatIds),
      messages: String(req.body.messages ?? state.messages),
      delayMs: Number(req.body.delayMs) || state.delayMs
    };
    saveData(state);
  }
  if (!isRunning) {
    runBotLoop();
  }
  res.json({ ok: true, isRunning: true });
});

app.post('/api/stop', (req, res) => {
  stopFlag = true;
  res.json({ ok: true });
});

app.post('/api/clear-logs', (req, res) => {
  logs = [];
  res.json({ ok: true });
});

// Sade Siyah Tema Arayüz
app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>TG Mesaj Botu</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: #0a0a0a;
    color: #e5e5e5;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    padding: 16px;
    max-width: 720px;
    margin: 0 auto;
  }
  h1 { font-size: 18px; font-weight: 600; margin-bottom: 14px; display: flex; justify-content: space-between; align-items: center; }
  .badge { font-size: 12px; padding: 3px 10px; border-radius: 999px; background: #1f1f1f; color: #aaa; }
  .badge.on { background: #0f2e1a; color: #4ade80; }
  .card { background: #121212; border: 1px solid #242424; border-radius: 10px; padding: 12px; margin-bottom: 12px; }
  label { display: block; font-size: 12px; color: #9a9a9a; margin-bottom: 6px; }
  textarea, input[type="number"] {
    width: 100%;
    background: #080808;
    color: #f0f0f0;
    border: 1px solid #2a2a2a;
    border-radius: 8px;
    padding: 10px;
    font-family: monospace;
    font-size: 13px;
    resize: vertical;
  }
  textarea:focus, input:focus { outline: none; border-color: #555; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .btn {
    padding: 10px 16px;
    border: none;
    border-radius: 8px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    background: #222;
    color: #fff;
  }
  .btn:hover { background: #303030; }
  .btn-start { background: #16a34a; }
  .btn-start:hover { background: #15803d; }
  .btn-stop { background: #dc2626; }
  .btn-stop:hover { background: #b91c1c; }
  .btn-chip { padding: 6px 10px; font-size: 12px; background: #1c1c1c; border: 1px solid #2e2e2e; }
  .stats { display: flex; gap: 16px; font-size: 13px; color: #bbb; margin-top: 8px; }
  .log-box {
    background: #080808;
    border: 1px solid #242424;
    border-radius: 8px;
    padding: 10px;
    height: 180px;
    overflow-y: auto;
    font-family: monospace;
    font-size: 12px;
  }
  .log-ok { color: #4ade80; margin-bottom: 4px; }
  .log-err { color: #f87171; margin-bottom: 4px; }
  .log-info { color: #a3a3a3; margin-bottom: 4px; }
</style>
</head>
<body>
  <h1>
    TG Mesaj Botu
    <span id="statusBadge" class="badge">Durdu</span>
  </h1>

  <div class="card">
    <label>Token Tablosu (alt alta, her satır 1 bot token)</label>
    <textarea id="tokens" rows="4" placeholder="123456:ABC-DEF...&#10;789012:GHI-JKL..."></textarea>
  </div>

  <div class="card">
    <label>Chat ID Tablosu (alt alta, her satır 1 chat ID)</label>
    <textarea id="chatIds" rows="4" placeholder="-1001234567890&#10;123456789"></textarea>
  </div>

  <div class="card">
    <label>Mesajlar (alt alta, her satır 1 mesaj)</label>
    <textarea id="messages" rows="4" placeholder="Selam&#10;Nasılsın?"></textarea>
  </div>

  <div class="card">
    <label>Mesaj Hızı (ms)</label>
    <div class="row">
      <input type="number" id="delayMs" min="50" step="50" value="1000" style="max-width: 140px;">
      <button class="btn btn-chip" onclick="setSpeed(100)">100ms</button>
      <button class="btn btn-chip" onclick="setSpeed(300)">300ms</button>
      <button class="btn btn-chip" onclick="setSpeed(500)">500ms</button>
      <button class="btn btn-chip" onclick="setSpeed(1000)">1000ms</button>
      <button class="btn btn-chip" onclick="setSpeed(2000)">2000ms</button>
    </div>
  </div>

  <div class="card">
    <div class="row">
      <button class="btn" onclick="saveSettings()">Kaydet</button>
      <button class="btn btn-start" onclick="startBot()">Başlat</button>
      <button class="btn btn-stop" onclick="stopBot()">Durdur</button>
      <button class="btn" onclick="clearLogs()">Log Temizle</button>
    </div>
    <div class="stats">
      <span>Gönderilen: <b id="sentCount">0</b></span>
      <span>Hata: <b id="failCount">0</b></span>
    </div>
  </div>

  <div class="card">
    <label>Loglar</label>
    <div id="logs" class="log-box"></div>
  </div>

<script>
  const els = {
    tokens: document.getElementById('tokens'),
    chatIds: document.getElementById('chatIds'),
    messages: document.getElementById('messages'),
    delayMs: document.getElementById('delayMs'),
    badge: document.getElementById('statusBadge'),
    sent: document.getElementById('sentCount'),
    fail: document.getElementById('failCount'),
    logs: document.getElementById('logs')
  };

  function getPayload() {
    return {
      tokens: els.tokens.value,
      chatIds: els.chatIds.value,
      messages: els.messages.value,
      delayMs: Number(els.delayMs.value) || 1000
    };
  }

  function setSpeed(ms) {
    els.delayMs.value = ms;
    saveSettings();
  }

  async function saveSettings() {
    await fetch('/api/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(getPayload())
    });
    fetchState(false);
  }

  async function startBot() {
    await fetch('/api/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(getPayload())
    });
    fetchState(false);
  }

  async function stopBot() {
    await fetch('/api/stop', { method: 'POST' });
    fetchState(false);
  }

  async function clearLogs() {
    await fetch('/api/clear-logs', { method: 'POST' });
    fetchState(false);
  }

  async function fetchState(loadInputs = false) {
    try {
      const res = await fetch('/api/state');
      const data = await res.json();
      if (loadInputs) {
        els.tokens.value = data.state.tokens || '';
        els.chatIds.value = data.state.chatIds || '';
        els.messages.value = data.state.messages || '';
        els.delayMs.value = data.state.delayMs || 1000;
      }
      els.badge.textContent = data.isRunning ? 'Çalışıyor' : 'Durdu';
      els.badge.className = 'badge' + (data.isRunning ? ' on' : '');
      els.sent.textContent = data.stats.sent;
      els.fail.textContent = data.stats.failed;
      els.logs.innerHTML = data.logs.map(l =>
        \`<div class="log-\${l.type}">[\${l.time}] \${l.text.replace(/</g, '&lt;')}</div>\`
      ).join('');
    } catch (e) {}
  }

  fetchState(true);
  setInterval(() => fetchState(false), 1500);
</script>
</body>
</html>`);
});

app.listen(PORT, () => {
  console.log(`Panel çalışıyor: http://localhost:${PORT}`);
});
