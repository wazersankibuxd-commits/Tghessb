const express = require('express');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs-extra');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());

const DATA_DIR = path.join(__dirname, 'data');
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
const BOTS_FILE = path.join(DATA_DIR, 'bots.json');

fs.ensureDirSync(SESSIONS_DIR);
if (!fs.existsSync(BOTS_FILE)) fs.writeJsonSync(BOTS_FILE, []);

const activeSockets = new Map();

function loadBots() {
  return fs.readJsonSync(BOTS_FILE);
}

function saveBots(bots) {
  fs.writeJsonSync(BOTS_FILE, bots, { spaces: 2 });
}

async function startBot(bot) {
  if (activeSockets.has(bot.id)) return;

  const sessionPath = path.join(SESSIONS_DIR, bot.id);
  fs.ensureDirSync(sessionPath);

  const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    logger: pino({ level: 'silent' }),
    browser: ['WP Multi Bot', 'Chrome', '120.0.0'],
    syncFullHistory: false
  });

  activeSockets.set(bot.id, sock);
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;

    if (connection === 'open') {
      console.log(`[${bot.name}] Bağlandı`);
      bot.status = 'online';
      bot.pairingCode = null;
      saveBots(loadBots().map(b => b.id === bot.id ? { ...b, status: 'online', pairingCode: null } : b));
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      activeSockets.delete(bot.id);
      bot.status = 'offline';
      saveBots(loadBots().map(b => b.id === bot.id ? { ...b, status: 'offline' } : b));

      if (shouldReconnect && bot.enabled) {
        setTimeout(() => startBot(bot), 4000);
      }
    }
  });

  if (bot.enabled && bot.messages?.length) {
    runLoop(bot, sock);
  }
}

function runLoop(bot, sock) {
  if (!bot.enabled || !activeSockets.has(bot.id)) return;

  let i = 0;
  const next = async () => {
    if (!bot.enabled || !activeSockets.has(bot.id)) return;

    const msg = bot.messages[i % bot.messages.length];
    const jid = bot.target;

    try {
      if (bot.typingMs > 0) {
        await sock.sendPresenceUpdate('composing', jid);
        await new Promise(r => setTimeout(r, bot.typingMs));
        await sock.sendPresenceUpdate('paused', jid);
      }
      await sock.sendMessage(jid, { text: msg });
      bot.sent = (bot.sent || 0) + 1;
    } catch (e) {
      bot.errors = (bot.errors || 0) + 1;
      bot.lastError = e.message;
    }

    const bots = loadBots();
    const idx = bots.findIndex(b => b.id === bot.id);
    if (idx !== -1) {
      bots[idx] = { ...bots[idx], sent: bot.sent, errors: bot.errors, lastError: bot.lastError };
      saveBots(bots);
    }

    i++;
    setTimeout(next, bot.intervalMs || 3000);
  };
  next();
}

async function bootstrap() {
  const bots = loadBots();
  for (const bot of bots) {
    if (bot.enabled) await startBot(bot);
  }
}

// ========== API ==========

app.get('/api/bots', (req, res) => {
  res.json(loadBots());
});

app.post('/api/bots', (req, res) => {
  const { name, target, messages, intervalMs = 3000, typingMs = 0 } = req.body;
  if (!name || !target) return res.status(400).json({ error: 'İsim ve hedef zorunlu' });

  const bot = {
    id: uuidv4(),
    name,
    target: target.includes('@') ? target : `${target.replace(/\D/g, '')}@s.whatsapp.net`,
    messages: Array.isArray(messages) ? messages : String(messages || '').split('\n').filter(Boolean),
    intervalMs: Number(intervalMs) || 3000,
    typingMs: Number(typingMs) || 0,
    enabled: false,
    status: 'offline',
    sent: 0,
    errors: 0,
    createdAt: new Date().toISOString()
  };

  const bots = loadBots();
  bots.push(bot);
  saveBots(bots);
  res.json(bot);
});

app.post('/api/bots/:id/toggle', async (req, res) => {
  const bots = loadBots();
  const bot = bots.find(b => b.id === req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot bulunamadı' });

  bot.enabled = !bot.enabled;
  saveBots(bots);

  if (bot.enabled) {
    await startBot(bot);
  } else {
    const sock = activeSockets.get(bot.id);
    if (sock) {
      try { await sock.logout(); } catch {}
      activeSockets.delete(bot.id);
    }
    bot.status = 'offline';
    saveBots(bots);
  }
  res.json(bot);
});

app.post('/api/bots/:id/pairing', async (req, res) => {
  const { phone } = req.body;
  if (!phone) return res.status(400).json({ error: 'Telefon numarası gerekli' });

  const bots = loadBots();
  const bot = bots.find(b => b.id === req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot bulunamadı' });

  const sessionPath = path.join(SESSIONS_DIR, bot.id);
  await fs.emptyDir(sessionPath);

  const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    logger: pino({ level: 'silent' }),
    browser: ['WP Multi Bot', 'Chrome', '120.0.0']
  });

  activeSockets.set(bot.id, sock);
  sock.ev.on('creds.update', saveCreds);

  try {
    const code = await sock.requestPairingCode(phone.replace(/\D/g, ''));
    bot.pairingCode = code;
    bot.status = 'pairing';
    saveBots(bots);

    sock.ev.on('connection.update', (u) => {
      if (u.connection === 'open') {
        bot.status = 'online';
        bot.pairingCode = null;
        saveBots(loadBots().map(b => b.id === bot.id ? { ...b, status: 'online', pairingCode: null } : b));
      }
    });

    res.json({ pairingCode: code });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/bots/:id', async (req, res) => {
  let bots = loadBots();
  const bot = bots.find(b => b.id === req.params.id);
  if (!bot) return res.status(404).json({ error: 'Bot bulunamadı' });

  if (activeSockets.has(bot.id)) {
    try { await activeSockets.get(bot.id).logout(); } catch {}
    activeSockets.delete(bot.id);
  }
  await fs.remove(path.join(SESSIONS_DIR, bot.id)).catch(() => {});
  bots = bots.filter(b => b.id !== req.params.id);
  saveBots(bots);
  res.json({ ok: true });
});

// ========== SİYAH TEMA FRONTEND ==========
app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>WP Multi Bot</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#0b0b0f;color:#e4e4e7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;min-height:100vh}
.header{background:#121218;padding:14px 18px;border-bottom:1px solid #27272a;display:flex;justify-content:space-between;align-items:center}
.header h1{font-size:17px;font-weight:600;color:#a78bfa}
.container{max-width:860px;margin:0 auto;padding:18px}
.btn{border:none;border-radius:8px;padding:9px 15px;font-weight:600;cursor:pointer;font-size:13px;transition:.15s}
.btn-primary{background:#7c3aed;color:#fff}
.btn-primary:hover{background:#6d28d9}
.btn-success{background:#10b981;color:#fff}
.btn-danger{background:#ef4444;color:#fff}
.btn-warning{background:#f59e0b;color:#111}
.card{background:#121218;border:1px solid #27272a;border-radius:12px;padding:14px;margin-bottom:12px}
.bot-top{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px}
.dot{width:9px;height:9px;border-radius:50%;display:inline-block;margin-right:7px}
.online{background:#10b981}
.offline{background:#52525b}
.pairing{background:#f59e0b}
input,textarea{width:100%;background:#0b0b0f;border:1px solid #27272a;border-radius:8px;padding:9px 11px;color:#e4e4e7;margin:4px 0 11px;font-size:13px}
label{font-size:12px;color:#a1a1aa}
.form-row{display:flex;gap:10px}
.form-row>div{flex:1}
.stats{font-size:12px;color:#a1a1aa;margin-top:6px}
.modal{position:fixed;inset:0;background:rgba(0,0,0,.7);display:none;align-items:center;justify-content:center;z-index:50}
.modal.show{display:flex}
.modal-box{background:#121218;border:1px solid #27272a;border-radius:14px;padding:20px;width:92%;max-width:420px}
.pairing-code{font-size:28px;font-weight:700;letter-spacing:4px;text-align:center;margin:16px 0;color:#a78bfa}
</style>
</head>
<body>
<div class="header">
  <h1>WP Multi Bot</h1>
  <button class="btn btn-primary" onclick="openAdd()">+ Bot Ekle</button>
</div>
<div class="container" id="list"></div>

<!-- Ekle Modal -->
<div class="modal" id="addModal">
  <div class="modal-box">
    <h3 style="margin-bottom:14px">Yeni Bot Ekle</h3>
    <label>Bot Adı</label>
    <input id="name" placeholder="ornek_bot">
    <label>Hedef (numara veya grup JID)</label>
    <input id="target" placeholder="905xxxxxxxxx veya 120363...@g.us">
    <label>Mesajlar (her satır bir mesaj)</label>
    <textarea id="messages" rows="4" placeholder="Mesaj 1&#10;Mesaj 2"></textarea>
    <div class="form-row">
      <div><label>Aralık (ms)</label><input id="interval" type="number" value="3000"></div>
      <div><label>Typing (ms)</label><input id="typing" type="number" value="1500"></div>
    </div>
    <div style="display:flex;gap:8px;margin-top:8px">
      <button class="btn btn-primary" style="flex:1" onclick="addBot()">Kaydet</button>
      <button class="btn" style="background:#27272a;color:#fff" onclick="closeAdd()">İptal</button>
    </div>
  </div>
</div>

<!-- Pairing Modal -->
<div class="modal" id="pairModal">
  <div class="modal-box">
    <h3 style="margin-bottom:10px">Eşleştirme Kodu</h3>
    <p style="font-size:13px;color:#a1a1aa;margin-bottom:10px">WhatsApp → Bağlı Cihazlar → Cihaz Bağla → Telefon numarası ile bağla</p>
    <label>Telefon (ülke kodu ile)</label>
    <input id="phone" placeholder="905xxxxxxxxx">
    <div class="pairing-code" id="codeBox">------</div>
    <div style="display:flex;gap:8px">
      <button class="btn btn-primary" style="flex:1" onclick="getCode()">Kod Al</button>
      <button class="btn" style="background:#27272a;color:#fff" onclick="closePair()">Kapat</button>
    </div>
  </div>
</div>

<script>
let currentPairId = null;

async function load() {
  const res = await fetch('/api/bots');
  const bots = await res.json();
  const el = document.getElementById('list');
  if (!bots.length) {
    el.innerHTML = '<p style="text-align:center;color:#52525b;margin-top:40px">Henüz bot yok</p>';
    return;
  }
  el.innerHTML = bots.map(b => \`
    <div class="card">
      <div class="bot-top">
        <div>
          <span class="dot \${b.status}"></span>
          <strong>\${b.name}</strong>
          <span style="font-size:12px;color:#71717a;margin-left:6px">\${b.status}</span>
        </div>
        <div style="display:flex;gap:6px">
          <button class="btn \${b.enabled ? 'btn-warning' : 'btn-success'}" onclick="toggle('\${b.id}')">
            \${b.enabled ? 'Durdur' : 'Başlat'}
          </button>
          <button class="btn btn-primary" onclick="openPair('\${b.id}')">Eşleştir</button>
          <button class="btn btn-danger" onclick="del('\${b.id}')">Sil</button>
        </div>
      </div>
      <div class="stats">
        Hedef: \${b.target}<br>
        Gönderilen: \${b.sent || 0} | Hata: \${b.errors || 0} | Mesaj: \${(b.messages||[]).length}
        \${b.pairingCode ? '<br><span style="color:#a78bfa">Kod: '+b.pairingCode+'</span>' : ''}
      </div>
    </div>
  \`).join('');
}

function openAdd(){ document.getElementById('addModal').classList.add('show'); }
function closeAdd(){ document.getElementById('addModal').classList.remove('show'); }
function openPair(id){ currentPairId=id; document.getElementById('pairModal').classList.add('show'); document.getElementById('codeBox').textContent='------'; }
function closePair(){ document.getElementById('pairModal').classList.remove('show'); currentPairId=null; }

async function addBot(){
  const body = {
    name: document.getElementById('name').value.trim(),
    target: document.getElementById('target').value.trim(),
    messages: document.getElementById('messages').value,
    intervalMs: document.getElementById('interval').value,
    typingMs: document.getElementById('typing').value
  };
  await fetch('/api/bots', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});
  closeAdd();
  load();
}

async function toggle(id){
  await fetch('/api/bots/'+id+'/toggle', {method:'POST'});
  load();
}

async function del(id){
  if(!confirm('Bot silinsin mi?')) return;
  await fetch('/api/bots/'+id, {method:'DELETE'});
  load();
}

async function getCode(){
  const phone = document.getElementById('phone').value.trim();
  if(!phone) return alert('Telefon gir');
  const res = await fetch('/api/bots/'+currentPairId+'/pairing', {
    method:'POST',
    headers:{'Content-Type':'application/json'},
    body: JSON.stringify({phone})
  });
  const data = await res.json();
  if(data.pairingCode) document.getElementById('codeBox').textContent = data.pairingCode;
  else alert(data.error || 'Hata');
  load();
}

load();
setInterval(load, 4000);
</script>
</body>
</html>`);
});

app.listen(PORT, async () => {
  console.log('Panel → http://localhost:' + PORT);
  await bootstrap();
});