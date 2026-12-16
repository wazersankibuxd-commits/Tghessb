const express = require('express');
const { Client } = require('discord.js-selfbot-v13');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());

const DATA_FILE = path.join(__dirname, 'data.json');

function loadData() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch {
    return {
      token: '',
      messages: [],
      targetChannels: [],
      delay: 5,
      randomDelay: 2,
      typing: true,
      prefix: '',
      loop: true
    };
  }
}

function saveData() {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

let data = loadData();
let client = null;
let running = false;
let stopFlag = false;
let logs = [];
let currentStatus = 'idle';

function addLog(msg, type = 'info') {
  const entry = { time: new Date().toLocaleTimeString('tr-TR'), msg, type };
  logs.unshift(entry);
  if (logs.length > 200) logs.pop();
  console.log(`[${entry.time}] ${msg}`);
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function connectClient(token) {
  if (client) {
    try { client.destroy(); } catch {}
    client = null;
  }

  return new Promise((resolve, reject) => {
    const c = new Client({ checkUpdate: false });

    const timeout = setTimeout(() => {
      try { c.destroy(); } catch {}
      reject(new Error('Bağlantı zaman aşımına uğradı (15s)'));
    }, 15000);

    c.once('ready', () => {
      clearTimeout(timeout);
      client = c;
      addLog(`Bağlandı: ${c.user.tag}`, 'success');
      resolve({ tag: c.user.tag, id: c.user.id });
    });

    c.once('error', err => {
      clearTimeout(timeout);
      reject(err);
    });

    c.login(token).catch(err => {
      clearTimeout(timeout);
      reject(new Error('Geçersiz token veya bağlantı hatası'));
    });
  });
}

async function sendLoop() {
  running = true;
  stopFlag = false;
  currentStatus = 'running';
  addLog('Döngü başlatıldı', 'success');

  let msgIndex = 0;

  while (!stopFlag) {
    const messages = data.messages.filter(m => m.trim());
    const channels = data.targetChannels;

    if (!messages.length || !channels.length) {
      addLog('Mesaj veya kanal listesi boş, bekleniyor...', 'warn');
      await sleep(3000);
      continue;
    }

    if (!client || !client.isReady()) {
      addLog('Hesap bağlı değil, yeniden bağlanıyor...', 'warn');
      try {
        await connectClient(data.token);
      } catch (err) {
        addLog(`Yeniden bağlanamadı: ${err.message}`, 'error');
        await sleep(10000);
        continue;
      }
    }

    const msg = messages[msgIndex % messages.length];
    msgIndex++;

    for (const channelId of channels) {
      if (stopFlag) break;

      try {
        const channel = await client.channels.fetch(channelId).catch(() => null);
        if (!channel) {
          addLog(`Kanal bulunamadı: ${channelId}`, 'error');
          continue;
        }

        if (data.typing) {
          await channel.sendTyping();
          const typingTime = Math.min(msg.length * 60 + 500, 5000);
          const extra = Math.floor(Math.random() * 1000);
          await sleep(typingTime + extra);
        }

        if (stopFlag) break;

        const finalMsg = data.prefix ? `${data.prefix}${msg}` : msg;
        await channel.send(finalMsg);

        addLog(`Gönderildi → #${channel.name || channelId}: ${finalMsg.slice(0, 60)}${finalMsg.length > 60 ? '...' : ''}`, 'success');
      } catch (err) {
        addLog(`Hata [${channelId}]: ${err.message}`, 'error');

        if (err.message && (err.message.includes('rate') || err.code === 429)) {
          addLog('Rate limit! 30 saniye bekleniyor...', 'warn');
          await sleep(30000);
        }
      }

      if (stopFlag) break;

      const baseDelay = (data.delay || 5) * 1000;
      const randomExtra = Math.floor(Math.random() * (data.randomDelay || 2) * 1000);
      await sleep(baseDelay + randomExtra);
    }

    if (stopFlag) break;

    if (!data.loop) {
      addLog('Tek tur tamamlandı, döngü kapalı.', 'info');
      break;
    }
  }

  running = false;
  currentStatus = 'stopped';
  addLog('Döngü durduruldu', 'warn');
}

/* ─── API ─────────────────────────────────────────────── */

app.post('/api/connect', async (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ error: 'Token gerekli' });
  try {
    const info = await connectClient(token);
    data.token = token;
    saveData();
    return res.json({ ok: true, tag: info.tag, id: info.id });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

app.get('/api/me', (req, res) => {
  if (!client || !client.isReady()) return res.json({ connected: false });
  return res.json({ connected: true, tag: client.user.tag, id: client.user.id });
});

app.get('/api/guilds', async (req, res) => {
  if (!client || !client.isReady()) return res.status(400).json({ error: 'Bağlı değil' });
  const guilds = client.guilds.cache.map(g => ({ id: g.id, name: g.name, icon: g.iconURL() }));
  return res.json(guilds);
});

app.get('/api/channels/:guildId', async (req, res) => {
  if (!client || !client.isReady()) return res.status(400).json({ error: 'Bağlı değil' });
  try {
    const guild = await client.guilds.fetch(req.params.guildId);
    await guild.channels.fetch();
    const TEXT_TYPES = ['GUILD_TEXT', 'GUILD_NEWS', 'GUILD_PUBLIC_THREAD', 'GUILD_PRIVATE_THREAD', 0, 5, 11, 12];
    const channels = guild.channels.cache
      .filter(c => TEXT_TYPES.includes(c.type))
      .map(c => ({ id: c.id, name: c.name, parentName: c.parent?.name || '' }))
      .sort((a, b) => a.parentName.localeCompare(b.parentName) || a.name.localeCompare(b.name));
    return res.json(channels);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

app.post('/api/config', (req, res) => {
  const { messages, targetChannels, delay, randomDelay, typing, prefix, loop } = req.body;
  if (messages !== undefined) data.messages = messages;
  if (targetChannels !== undefined) data.targetChannels = targetChannels;
  if (delay !== undefined) data.delay = Number(delay);
  if (randomDelay !== undefined) data.randomDelay = Number(randomDelay);
  if (typing !== undefined) data.typing = Boolean(typing);
  if (prefix !== undefined) data.prefix = prefix;
  if (loop !== undefined) data.loop = Boolean(loop);
  saveData();
  return res.json({ ok: true });
});

app.get('/api/config', (req, res) => res.json(data));

app.post('/api/start', async (req, res) => {
  if (running) return res.status(400).json({ error: 'Zaten çalışıyor' });
  if (!data.token) return res.status(400).json({ error: 'Token girilmemiş' });

  if (!client || !client.isReady()) {
    try { await connectClient(data.token); }
    catch (err) { return res.status(400).json({ error: err.message }); }
  }

  sendLoop();
  return res.json({ ok: true });
});

app.post('/api/stop', (req, res) => {
  stopFlag = true;
  return res.json({ ok: true });
});

app.get('/api/status', (req, res) => {
  return res.json({
    status: currentStatus,
    running,
    connected: !!(client && client.isReady()),
    tag: client?.user?.tag || null,
    logs: logs.slice(0, 50)
  });
});

/* ─── HTML ARAYÜZ ─────────────────────────────────────── */

app.get('/', (req, res) => res.send(`<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Discord Tool</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  :root {
    --bg: #0d1117; --bg2: #161b22; --bg3: #21262d;
    --border: #30363d; --text: #e6edf3; --muted: #848d97;
    --primary: #5865f2; --green: #3fb950; --red: #f85149;
    --yellow: #d29922; --radius: 6px; --font: 'Segoe UI', system-ui, sans-serif;
  }
  body { background: var(--bg); color: var(--text); font-family: var(--font); font-size: 14px; min-height: 100vh; }
  .container { max-width: 1200px; margin: 0 auto; padding: 24px 16px; }
  h1 { font-size: 20px; font-weight: 700; color: var(--text); display: flex; align-items: center; gap: 10px; margin-bottom: 24px; }
  h1 span.dot { width: 10px; height: 10px; border-radius: 50%; background: var(--primary); display: inline-block; }
  .grid { display: grid; grid-template-columns: 340px 1fr; gap: 16px; }
  @media(max-width:900px) { .grid { grid-template-columns: 1fr; } }
  .card { background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius); }
  .card-header { padding: 14px 16px; border-bottom: 1px solid var(--border); font-weight: 600; font-size: 13px; color: var(--muted); text-transform: uppercase; letter-spacing: .5px; display: flex; align-items: center; justify-content: space-between; }
  .card-body { padding: 16px; }
  label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 5px; font-weight: 500; }
  input[type=text], input[type=password], textarea, select {
    width: 100%; background: var(--bg3); border: 1px solid var(--border); border-radius: var(--radius);
    color: var(--text); padding: 8px 10px; font-size: 13px; outline: none; font-family: var(--font); resize: vertical;
    transition: border-color .15s;
  }
  input[type=text]:focus, input[type=password]:focus, textarea:focus, select:focus { border-color: var(--primary); }
  input[type=range] { width: 100%; accent-color: var(--primary); cursor: pointer; }
  .btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 8px 16px; border-radius: var(--radius); border: none; font-size: 13px; font-weight: 600; cursor: pointer; transition: opacity .15s; width: 100%; }
  .btn:hover { opacity: .85; } .btn:active { opacity: .7; }
  .btn:disabled { opacity: .4; cursor: not-allowed; }
  .btn-primary { background: var(--primary); color: #fff; }
  .btn-green { background: var(--green); color: #000; font-weight: 700; font-size: 15px; padding: 11px; }
  .btn-red { background: var(--red); color: #fff; font-weight: 700; font-size: 15px; padding: 11px; }
  .btn-outline { background: transparent; color: var(--text); border: 1px solid var(--border); }
  .badge { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 20px; font-size: 11px; font-weight: 600; }
  .badge-green { background: rgba(63,185,80,.15); color: var(--green); border: 1px solid rgba(63,185,80,.3); }
  .badge-red { background: rgba(248,81,73,.15); color: var(--red); border: 1px solid rgba(248,81,73,.3); }
  .badge-gray { background: rgba(132,141,151,.15); color: var(--muted); border: 1px solid rgba(132,141,151,.3); }
  .badge-pulse::before { content:''; width:6px; height:6px; border-radius:50%; background:currentColor; display:inline-block; animation: pulse 1.2s infinite; }
  @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:.3} }
  .toggle-row { display: flex; align-items: center; justify-content: space-between; padding: 6px 0; }
  .toggle { position: relative; width: 40px; height: 22px; cursor: pointer; }
  .toggle input { opacity: 0; width: 0; height: 0; }
  .toggle-slider { position: absolute; inset: 0; background: var(--bg3); border: 1px solid var(--border); border-radius: 22px; transition: .2s; }
  .toggle-slider:before { content:''; position:absolute; width:16px; height:16px; left:2px; top:2px; background:var(--muted); border-radius:50%; transition:.2s; }
  .toggle input:checked + .toggle-slider { background: var(--primary); border-color: var(--primary); }
  .toggle input:checked + .toggle-slider:before { transform: translateX(18px); background: #fff; }
  .space { margin-bottom: 14px; }
  .row { display: flex; gap: 8px; }
  .row > * { flex: 1; }
  .channel-list { max-height: 220px; overflow-y: auto; border: 1px solid var(--border); border-radius: var(--radius); background: var(--bg3); }
  .channel-list::-webkit-scrollbar { width: 5px; }
  .channel-list::-webkit-scrollbar-track { background: transparent; }
  .channel-list::-webkit-scrollbar-thumb { background: var(--border); border-radius: 3px; }
  .channel-item { display: flex; align-items: center; gap: 8px; padding: 7px 10px; cursor: pointer; transition: background .1s; font-size: 13px; }
  .channel-item:hover { background: rgba(255,255,255,.04); }
  .channel-item input[type=checkbox] { accent-color: var(--primary); width: 14px; height: 14px; cursor: pointer; }
  .channel-cat { padding: 5px 10px 3px; font-size: 10px; color: var(--muted); text-transform: uppercase; letter-spacing: .5px; font-weight: 700; background: rgba(0,0,0,.2); border-bottom: 1px solid var(--border); }
  .guild-select { margin-bottom: 10px; }
  .log-box { height: 280px; overflow-y: auto; font-family: 'Consolas', monospace; font-size: 12px; background: var(--bg3); border-radius: var(--radius); padding: 10px; border: 1px solid var(--border); }
  .log-box::-webkit-scrollbar { width: 5px; }
  .log-box::-webkit-scrollbar-thumb { background: var(--border); border-radius: 3px; }
  .log-entry { padding: 2px 0; border-bottom: 1px solid rgba(255,255,255,.04); }
  .log-entry:last-child { border-bottom: none; }
  .log-time { color: var(--muted); margin-right: 6px; }
  .log-success { color: var(--green); }
  .log-error { color: var(--red); }
  .log-warn { color: var(--yellow); }
  .log-info { color: #79c0ff; }
  .status-bar { display: flex; align-items: center; gap: 10px; padding: 10px 16px; background: var(--bg3); border: 1px solid var(--border); border-radius: var(--radius); margin-bottom: 16px; font-size: 13px; }
  .slider-row { display: flex; align-items: center; gap: 10px; }
  .slider-val { min-width: 36px; text-align: right; font-weight: 700; color: var(--primary); font-family: monospace; }
  .section-label { font-size: 11px; color: var(--muted); font-weight: 700; text-transform: uppercase; letter-spacing: .5px; margin-bottom: 8px; }
  .msg-count { font-size: 11px; color: var(--muted); text-align: right; margin-top: 4px; }
  select option { background: var(--bg2); }
</style>
</head>
<body>
<div class="container">
  <h1><span class="dot"></span> Discord Tool</h1>

  <div id="statusBar" class="status-bar">
    <span>Durum:</span>
    <span id="badgeStatus" class="badge badge-gray">Bağlı değil</span>
    <span id="userTag" style="color:var(--muted)"></span>
    <span style="flex:1"></span>
    <span id="loopStatus" class="badge badge-gray">Döngü durdu</span>
  </div>

  <div class="grid">
    <!-- SOL PANEL -->
    <div style="display:flex;flex-direction:column;gap:16px">

      <!-- TOKEN -->
      <div class="card">
        <div class="card-header">Hesap Token</div>
        <div class="card-body">
          <div class="space">
            <label>Discord Token</label>
            <input type="password" id="tokenInput" placeholder="Token yapıştır..." autocomplete="off">
          </div>
          <button class="btn btn-primary" id="btnConnect" onclick="connect()">Bağlan</button>
        </div>
      </div>

      <!-- SUNUCU & KANAL -->
      <div class="card">
        <div class="card-header">
          Sunucular &amp; Kanallar
          <button class="btn btn-outline" style="width:auto;padding:4px 10px;font-size:11px" onclick="loadGuilds()">Yenile</button>
        </div>
        <div class="card-body">
          <div class="space guild-select">
            <label>Sunucu seç</label>
            <select id="guildSelect" onchange="loadChannels(this.value)">
              <option value="">-- Sunucu --</option>
            </select>
          </div>
          <div class="section-label">Kanallar (çoklu seçim)</div>
          <div id="channelList" class="channel-list">
            <div style="padding:20px;text-align:center;color:var(--muted)">Önce sunucu seçin</div>
          </div>
          <div style="margin-top:8px;display:flex;gap:6px">
            <button class="btn btn-outline" style="font-size:11px;padding:5px" onclick="selectAllChannels()">Tümünü seç</button>
            <button class="btn btn-outline" style="font-size:11px;padding:5px" onclick="clearChannels()">Temizle</button>
          </div>
        </div>
      </div>

      <!-- AYARLAR -->
      <div class="card">
        <div class="card-header">Ayarlar</div>
        <div class="card-body">
          <div class="space">
            <label>Prefix (boş bırakabilirsin)</label>
            <input type="text" id="prefixInput" placeholder="Örn: !announce ">
          </div>

          <div class="space">
            <label>Mesaj gecikmesi (saniye) — temel bekleme</label>
            <div class="slider-row">
              <input type="range" id="delaySlider" min="1" max="120" value="5" oninput="updateSlider('delay',this.value)">
              <span class="slider-val" id="delayVal">5s</span>
            </div>
          </div>

          <div class="space">
            <label>Rastgele ek gecikme (0 = sabit hız)</label>
            <div class="slider-row">
              <input type="range" id="randSlider" min="0" max="30" value="2" oninput="updateSlider('rand',this.value)">
              <span class="slider-val" id="randVal">2s</span>
            </div>
          </div>

          <div class="toggle-row">
            <span style="font-size:13px">Typing efekti</span>
            <label class="toggle"><input type="checkbox" id="typingToggle" checked><span class="toggle-slider"></span></label>
          </div>
          <div class="toggle-row">
            <span style="font-size:13px">Sonsuz döngü</span>
            <label class="toggle"><input type="checkbox" id="loopToggle" checked><span class="toggle-slider"></span></label>
          </div>
        </div>
      </div>

    </div>

    <!-- SAĞ PANEL -->
    <div style="display:flex;flex-direction:column;gap:16px">

      <!-- MESAJLAR -->
      <div class="card">
        <div class="card-header">
          Mesaj Tablosu
          <span style="font-size:11px;color:var(--muted);font-weight:400">Her satır = 1 mesaj</span>
        </div>
        <div class="card-body">
          <textarea id="msgArea" rows="10" placeholder="Mesaj 1&#10;Mesaj 2&#10;Mesaj 3&#10;&#10;Her satır ayrı mesaj olarak gönderilir. Sonsuz döngüde başa döner."></textarea>
          <div id="msgCount" class="msg-count">0 mesaj</div>
        </div>
      </div>

      <!-- BAŞLAT / DURDUR -->
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
        <button class="btn btn-green" id="btnStart" onclick="startLoop()">▶ Başlat</button>
        <button class="btn btn-red" id="btnStop" onclick="stopLoop()" disabled>■ Durdur</button>
      </div>

      <!-- LOGLAR -->
      <div class="card">
        <div class="card-header">
          Canlı Log
          <button class="btn btn-outline" style="width:auto;padding:3px 10px;font-size:11px" onclick="clearLogs()">Temizle</button>
        </div>
        <div class="card-body" style="padding:0">
          <div id="logBox" class="log-box"></div>
        </div>
      </div>

    </div>
  </div>
</div>

<script>
let selectedChannels = new Set();
let logEntries = [];

// ─── YARDIMCI ──────────────────────────────────────────

function updateSlider(which, val) {
  if (which === 'delay') document.getElementById('delayVal').textContent = val + 's';
  if (which === 'rand') document.getElementById('randVal').textContent = val + 's';
}

function updateMsgCount() {
  const lines = document.getElementById('msgArea').value.split('\\n').filter(l => l.trim());
  document.getElementById('msgCount').textContent = lines.length + ' mesaj';
}
document.getElementById('msgArea').addEventListener('input', updateMsgCount);

// ─── CONNECT ──────────────────────────────────────────

async function connect() {
  const token = document.getElementById('tokenInput').value.trim();
  if (!token) return alert('Token girin');
  const btn = document.getElementById('btnConnect');
  btn.disabled = true; btn.textContent = 'Bağlanıyor...';
  try {
    const res = await fetch('/api/connect', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({token}) });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error);
    alert('Bağlandı: ' + d.tag);
    loadGuilds();
  } catch(e) {
    alert('Hata: ' + e.message);
  } finally {
    btn.disabled = false; btn.textContent = 'Bağlan';
  }
}

// ─── GUILDS & CHANNELS ────────────────────────────────

async function loadGuilds() {
  const res = await fetch('/api/guilds');
  if (!res.ok) return;
  const guilds = await res.json();
  const sel = document.getElementById('guildSelect');
  sel.innerHTML = '<option value="">-- Sunucu seç --</option>';
  guilds.forEach(g => {
    const o = document.createElement('option');
    o.value = g.id; o.textContent = g.name;
    sel.appendChild(o);
  });
}

async function loadChannels(guildId) {
  if (!guildId) return;
  const res = await fetch('/api/channels/' + guildId);
  if (!res.ok) return;
  const channels = await res.json();
  const box = document.getElementById('channelList');
  box.innerHTML = '';

  let lastCat = null;
  channels.forEach(ch => {
    if (ch.parentName !== lastCat) {
      lastCat = ch.parentName;
      if (ch.parentName) {
        const cat = document.createElement('div');
        cat.className = 'channel-cat';
        cat.textContent = ch.parentName;
        box.appendChild(cat);
      }
    }
    const item = document.createElement('label');
    item.className = 'channel-item';
    item.innerHTML = \`<input type="checkbox" value="\${ch.id}" onchange="toggleChannel(this)" \${selectedChannels.has(ch.id) ? 'checked' : ''}> #\${ch.name}\`;
    box.appendChild(item);
  });
}

function toggleChannel(el) {
  if (el.checked) selectedChannels.add(el.value);
  else selectedChannels.delete(el.value);
}

function selectAllChannels() {
  document.querySelectorAll('#channelList input[type=checkbox]').forEach(cb => { cb.checked = true; selectedChannels.add(cb.value); });
}
function clearChannels() {
  document.querySelectorAll('#channelList input[type=checkbox]').forEach(cb => { cb.checked = false; });
  selectedChannels.clear();
}

// ─── KAYDET & BAŞLAT ──────────────────────────────────

async function saveConfig() {
  const messages = document.getElementById('msgArea').value.split('\\n').filter(l => l.trim());
  const delay = parseInt(document.getElementById('delaySlider').value);
  const randomDelay = parseInt(document.getElementById('randSlider').value);
  const typing = document.getElementById('typingToggle').checked;
  const prefix = document.getElementById('prefixInput').value;
  const loop = document.getElementById('loopToggle').checked;

  await fetch('/api/config', {
    method: 'POST',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify({ messages, targetChannels: [...selectedChannels], delay, randomDelay, typing, prefix, loop })
  });
}

async function startLoop() {
  await saveConfig();
  const res = await fetch('/api/start', { method: 'POST' });
  const d = await res.json();
  if (!res.ok) return alert('Hata: ' + d.error);
  document.getElementById('btnStart').disabled = true;
  document.getElementById('btnStop').disabled = false;
}

async function stopLoop() {
  await fetch('/api/stop', { method: 'POST' });
  document.getElementById('btnStart').disabled = false;
  document.getElementById('btnStop').disabled = true;
}

// ─── STATUS POLL ──────────────────────────────────────

function renderLogs(logs) {
  const box = document.getElementById('logBox');
  box.innerHTML = logs.map(l => \`<div class="log-entry"><span class="log-time">\${l.time}</span><span class="log-\${l.type}">\${escHtml(l.msg)}</span></div>\`).join('');
}

function escHtml(t) { return t.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }

function clearLogs() { fetch('/api/status'); document.getElementById('logBox').innerHTML = ''; }

async function pollStatus() {
  try {
    const res = await fetch('/api/status');
    const d = await res.json();

    const badge = document.getElementById('badgeStatus');
    const tag = document.getElementById('userTag');
    const loopBadge = document.getElementById('loopStatus');

    if (d.connected) {
      badge.className = 'badge badge-green'; badge.textContent = 'Bağlı';
      tag.textContent = d.tag;
    } else {
      badge.className = 'badge badge-gray'; badge.textContent = 'Bağlı değil';
      tag.textContent = '';
    }

    if (d.running) {
      loopBadge.className = 'badge badge-green badge-pulse'; loopBadge.textContent = 'Döngü çalışıyor';
      document.getElementById('btnStart').disabled = true;
      document.getElementById('btnStop').disabled = false;
    } else {
      loopBadge.className = 'badge badge-gray'; loopBadge.textContent = 'Döngü durdu';
      document.getElementById('btnStart').disabled = false;
      document.getElementById('btnStop').disabled = true;
    }

    renderLogs(d.logs || []);
  } catch {}
}

// ─── BAŞLANGIÇ ────────────────────────────────────────

async function init() {
  const res = await fetch('/api/config');
  const cfg = await res.json();
  if (cfg.token) document.getElementById('tokenInput').value = cfg.token;
  if (cfg.messages) { document.getElementById('msgArea').value = cfg.messages.join('\\n'); updateMsgCount(); }
  if (cfg.targetChannels) cfg.targetChannels.forEach(id => selectedChannels.add(id));
  if (cfg.delay) { document.getElementById('delaySlider').value = cfg.delay; updateSlider('delay', cfg.delay); }
  if (cfg.randomDelay !== undefined) { document.getElementById('randSlider').value = cfg.randomDelay; updateSlider('rand', cfg.randomDelay); }
  if (cfg.typing !== undefined) document.getElementById('typingToggle').checked = cfg.typing;
  if (cfg.prefix) document.getElementById('prefixInput').value = cfg.prefix;
  if (cfg.loop !== undefined) document.getElementById('loopToggle').checked = cfg.loop;

  const me = await fetch('/api/me').then(r=>r.json());
  if (me.connected) loadGuilds();
}

init();
setInterval(pollStatus, 2000);
</script>
</body>
</html>`));

/* ─── BAŞLAT ─────────────────────────────────────────── */

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\n✅ Discord Tool açık → http://localhost:${PORT}`);
  console.log('   Tarayıcıda aç, token gir, bağlan.\n');

  if (data.token) {
    connectClient(data.token)
      .then(() => addLog('Önceki oturum yeniden bağlandı', 'success'))
      .catch(err => addLog('Önceki oturum bağlanamadı: ' + err.message, 'warn'));
  }
});
