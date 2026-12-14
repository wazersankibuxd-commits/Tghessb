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
app.use(express.json({ limit: '5mb' }));

const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
const DB_FILE = path.join(DATA_DIR, 'db.json');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });

// Kalıcı Veritabanı Yapısı
let db = {
    accounts: [], // { id, name, phone, status }
    bots: [],     // { id, name, accountId, targetJid, messages, intervalMs, typingMs, prefix, prefixActive, active, sent, errors, loops }
    logs: []
};

function loadDB() {
    try {
        if (fs.existsSync(DB_FILE)) {
            const raw = fs.readFileSync(DB_FILE, 'utf8');
            const parsed = JSON.parse(raw);
            db.accounts = parsed.accounts || [];
            db.bots = parsed.bots || [];
            db.logs = (parsed.logs || []).slice(0, 100);
        }
    } catch (e) {
        console.error('DB okuma hatası:', e.message);
    }
}

function saveDB() {
    try {
        fs.writeFileSync(DB_FILE, JSON.stringify({
            accounts: db.accounts,
            bots: db.bots,
            logs: db.logs.slice(0, 100)
        }, null, 2));
    } catch (e) {
        console.error('DB yazma hatası:', e.message);
    }
}

function addLog(text, type = 'info') {
    const time = new Date().toLocaleTimeString('tr-TR', { timeZone: 'Europe/Istanbul' });
    db.logs.unshift({ time, text, type });
    if (db.logs.length > 100) db.logs.pop();
}

loadDB();

// Aktif WhatsApp Socket ve Bot Döngü Havuzları
const sockets = new Map();       // accountId -> sock
const pairingCodes = new Map();  // accountId -> code
const botWorkers = new Map();    // botId -> { running: boolean, msgIndex: number }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Hedef Numara veya Grup JID Formatlayıcı
function formatJid(target) {
    const clean = target.trim();
    if (clean.endsWith('@g.us') || clean.endsWith('@s.whatsapp.net')) return clean;
    if (clean.includes('-')) return `${clean}@g.us`;
    const digits = clean.replace(/\D/g, '');
    return `${digits}@s.whatsapp.net`;
}

// WhatsApp Hesabı Başlatma / Eşleştirme Kodu Alma
async function connectAccount(accountId, requestPairing = false) {
    const acc = db.accounts.find(a => a.id === accountId);
    if (!acc) return;

    const sessionPath = path.join(SESSIONS_DIR, accountId);
    if (!fs.existsSync(sessionPath)) fs.mkdirSync(sessionPath, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' }))
        },
        browser: ['Ubuntu', 'Chrome', '20.0.04'],
        syncFullHistory: false,
        markOnlineOnConnect: true
    });

    sockets.set(accountId, sock);
    acc.status = 'connecting';
    saveDB();

    if (requestPairing && !sock.authState.creds.registered) {
        setTimeout(async () => {
            try {
                const cleanPhone = acc.phone.replace(/\D/g, '');
                const code = await sock.requestPairingCode(cleanPhone);
                const formattedCode = code?.match(/.{1,4}/g)?.join('-') || code;
                pairingCodes.set(accountId, formattedCode);
                addLog(`[${acc.name}] Eşleştirme kodu üretildi: ${formattedCode}`, 'success');
            } catch (err) {
                addLog(`[${acc.name}] Kod alma hatası: ${err.message}`, 'error');
            }
        }, 2500);
    }

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;

        if (connection === 'open') {
            acc.status = 'online';
            pairingCodes.delete(accountId);
            saveDB();
            addLog(`[${acc.name}] WhatsApp bağlantısı aktif!`, 'success');

            db.bots.filter(b => b.accountId === accountId && b.active).forEach(b => {
                startBotWorker(b.id);
            });
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            acc.status = 'offline';
            saveDB();
            sockets.delete(accountId);

            if (shouldReconnect) {
                addLog(`[${acc.name}] Bağlantı koptu, 5sn içinde yeniden bağlanılıyor...`, 'warn');
                setTimeout(() => connectAccount(accountId, false), 5000);
            } else {
                addLog(`[${acc.name}] Oturum kapatıldı (Logged Out). Tekrar eşleştirin.`, 'error');
                fs.rmSync(sessionPath, { recursive: true, force: true });
            }
        }
    });
}

// Kalıcı Bot Gönderim Döngüsü
async function startBotWorker(botId) {
    const bot = db.bots.find(b => b.id === botId);
    if (!bot || !bot.active) return;
    if (botWorkers.get(botId)?.running) return;

    const worker = { running: true, msgIndex: 0 };
    botWorkers.set(botId, worker);
    addLog(`▶ [${bot.name}] Bot başlatıldı.`, 'success');

    while (worker.running) {
        const currentBot = db.bots.find(b => b.id === botId);
        if (!currentBot || !currentBot.active) break;

        const sock = sockets.get(currentBot.accountId);
        const acc = db.accounts.find(a => a.id === currentBot.accountId);

        if (!sock || acc?.status !== 'online') {
            await sleep(3000);
            continue;
        }

        const lines = currentBot.messages.split('\n').map(l => l.trim()).filter(Boolean);
        if (lines.length === 0) {
            await sleep(2000);
            continue;
        }

        const jid = formatJid(currentBot.targetJid);
        const rawText = lines[worker.msgIndex % lines.length];
        const finalText = (currentBot.prefixActive && currentBot.prefix)
            ? `${currentBot.prefix} ${rawText}`
            : rawText;

        try {
            if (currentBot.typingMs > 0) {
                await sock.sendPresenceUpdate('composing', jid);
                await sleep(Math.min(currentBot.typingMs, 15000));
                await sock.sendPresenceUpdate('paused', jid);
            }

            if (!worker.running || !currentBot.active) break;

            await sock.sendMessage(jid, { text: finalText });

            currentBot.sent = (currentBot.sent || 0) + 1;
            worker.msgIndex++;
            if (worker.msgIndex >= lines.length) {
                worker.msgIndex = 0;
                currentBot.loops = (currentBot.loops || 0) + 1;
            }
            saveDB();
        } catch (err) {
            currentBot.errors = (currentBot.errors || 0) + 1;
            saveDB();
            addLog(`⚠ [${currentBot.name}] Gönderim hatası: ${err.message}`, 'error');
            await sleep(2000);
        }

        await sleep(Math.max(200, Number(currentBot.intervalMs) || 1000));
    }

    worker.running = false;
    botWorkers.delete(botId);
    addLog(`⏹ [${bot.name}] Bot durduruldu.`, 'warn');
}

function stopBotWorker(botId) {
    const worker = botWorkers.get(botId);
    if (worker) worker.running = false;
}

// Sunucu Başladığında Kayıtlı Tüm Hesapları Otomatik Ayağa Kaldır
(async () => {
    for (const acc of db.accounts) {
        await connectAccount(acc.id, false);
    }
})();

// --- API ROTALARI ---

app.get('/api/state', (req, res) => {
    const totalSent = db.bots.reduce((sum, b) => sum + (b.sent || 0), 0);
    const activeBots = db.bots.filter(b => b.active).length;
    const accountsWithCodes = db.accounts.map(a => ({
        ...a,
        pairingCode: pairingCodes.get(a.id) || null
    }));

    res.json({
        stats: {
            accounts: db.accounts.length,
            totalBots: db.bots.length,
            activeBots,
            totalSent
        },
        accounts: accountsWithCodes,
        bots: db.bots,
        logs: db.logs
    });
});

app.post('/api/accounts', async (req, res) => {
    const { name, phone } = req.body;
    if (!phone) return res.status(400).json({ error: 'Telefon numarası gerekli' });

    const id = 'acc_' + Date.now();
    const cleanPhone = phone.replace(/\D/g, '');
    const acc = {
        id,
        name: name?.trim() || `+${cleanPhone}`,
        phone: cleanPhone,
        status: 'connecting'
    };

    db.accounts.push(acc);
    saveDB();
    await connectAccount(id, true);

    res.json({ ok: true, account: acc });
});

app.post('/api/accounts/:id/pair', async (req, res) => {
    const { id } = req.params;
    const acc = db.accounts.find(a => a.id === id);
    if (!acc) return res.status(404).json({ error: 'Hesap bulunamadı' });

    const sessionPath = path.join(SESSIONS_DIR, id);
    fs.rmSync(sessionPath, { recursive: true, force: true });
    await connectAccount(id, true);

    res.json({ ok: true });
});

app.delete('/api/accounts/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const sock = sockets.get(id);
        if (sock) sock.end();
    } catch (_) {}
    sockets.delete(id);
    pairingCodes.delete(id);

    const sessionPath = path.join(SESSIONS_DIR, id);
    fs.rmSync(sessionPath, { recursive: true, force: true });

    db.accounts = db.accounts.filter(a => a.id !== id);
    saveDB();
    res.json({ ok: true });
});

app.get('/api/accounts/:id/groups', async (req, res) => {
    const sock = sockets.get(req.params.id);
    if (!sock) return res.status(400).json({ error: 'Hesap çevrimiçi değil' });
    try {
        const groups = await sock.groupFetchAllParticipating();
        const list = Object.values(groups).map(g => ({ id: g.id, subject: g.subject }));
        res.json({ groups: list });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/bots', (req, res) => {
    const { name, accountId, targetJid, messages, intervalMs, typingMs, prefix, prefixActive } = req.body;
    if (!name || !accountId || !targetJid || !messages) {
        return res.status(400).json({ error: 'Tüm zorunlu alanları doldurun' });
    }

    const bot = {
        id: 'bot_' + Date.now(),
        name: name.trim(),
        accountId,
        targetJid: targetJid.trim(),
        messages,
        intervalMs: Number(intervalMs) || 1000,
        typingMs: Number(typingMs) || 1500,
        prefix: prefix || '',
        prefixActive: Boolean(prefixActive),
        active: false,
        sent: 0,
        errors: 0,
        loops: 0
    };

    db.bots.unshift(bot);
    saveDB();
    addLog(`[${bot.name}] Yeni bot oluşturuldu.`, 'info');
    res.json({ ok: true, bot });
});

app.post('/api/bots/:id/toggle', (req, res) => {
    const bot = db.bots.find(b => b.id === req.params.id);
    if (!bot) return res.status(404).json({ error: 'Bot bulunamadı' });

    bot.active = !bot.active;
    saveDB();

    if (bot.active) {
        startBotWorker(bot.id);
    } else {
        stopBotWorker(bot.id);
    }

    res.json({ ok: true, active: bot.active });
});

app.delete('/api/bots/:id', (req, res) => {
    const { id } = req.params;
    stopBotWorker(id);
    db.bots = db.bots.filter(b => b.id !== id);
    saveDB();
    res.json({ ok: true });
});

// --- ÖN YÜZ (GÖRSELDEKİ SİYAH/MOR MOBİL PANEL TASARIMI) ---
app.get('/', (req, res) => {
    res.send(`<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
<title>WAZER WP PANEL</title>
<style>
  :root {
    --bg: #0b0b10;
    --card: #13131c;
    --card-inner: #181824;
    --border: #252536;
    --purple: #8b5cf6;
    --purple-hover: #7c3aed;
    --green: #10b981;
    --amber: #f59e0b;
    --red: #ef4444;
    --text: #f3f4f6;
    --muted: #8b8fa3;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  body { background: var(--bg); color: var(--text); padding: 14px; max-width: 540px; margin: 0 auto; padding-bottom: 50px; }

  .top-bar { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; text-align: center; font-size: 11px; color: var(--muted); letter-spacing: .5px; margin-bottom: 14px; }
  .top-bar span b { display: block; color: var(--text); font-size: 14px; margin-top: 2px; }

  .hero-stat { text-align: center; margin: 16px 0 20px; }
  .hero-stat .num { font-size: 40px; font-weight: 800; color: #f59e0b; letter-spacing: -1px; }
  .hero-stat .lbl { font-size: 11px; color: var(--muted); letter-spacing: 1.5px; margin-top: 2px; }

  .nav-tabs { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; margin-bottom: 18px; }
  .tab-btn { background: var(--card); border: 1px solid var(--border); color: var(--text); padding: 10px 16px; border-radius: 10px; font-size: 13px; font-weight: 600; cursor: pointer; display: flex; align-items: center; gap: 6px; transition: .2s; }
  .tab-btn.active { background: var(--purple); border-color: var(--purple); color: #fff; }

  .panel { background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 16px; margin-bottom: 16px; }
  .panel-title { font-size: 12px; font-weight: 700; color: var(--muted); letter-spacing: .8px; margin-bottom: 14px; display: flex; align-items: center; gap: 6px; text-transform: uppercase; }

  .form-group { margin-bottom: 12px; }
  .form-group label { display: block; font-size: 12px; color: #cbd5e1; margin-bottom: 6px; font-weight: 600; }
  input, select, textarea { width: 100%; background: var(--bg); border: 1px solid var(--border); color: var(--text); padding: 11px 12px; border-radius: 10px; font-size: 13px; outline: none; }
  input:focus, select:focus, textarea:focus { border-color: var(--purple); }
  textarea { min-height: 95px; resize: vertical; font-family: monospace; }

  .row-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }

  .switch-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .switch { position: relative; display: inline-block; width: 44px; height: 24px; flex-shrink: 0; }
  .switch input { opacity: 0; width: 0; height: 0; }
  .slider { position: absolute; cursor: pointer; inset: 0; background: #2d2d42; border-radius: 24px; transition: .2s; }
  .slider:before { position: absolute; content: ""; height: 18px; width: 18px; left: 3px; bottom: 3px; background: white; border-radius: 50%; transition: .2s; }
  input:checked + .slider { background: var(--purple); }
  input:checked + .slider:before { transform: translateX(20px); }

  .btn-primary { width: 100%; background: var(--purple); color: #fff; border: none; padding: 13px; border-radius: 12px; font-size: 14px; font-weight: 700; cursor: pointer; margin-top: 4px; }
  .btn-primary:active { transform: scale(.99); }

  .item-card { background: var(--card-inner); border: 1px solid var(--border); border-radius: 14px; padding: 14px; margin-bottom: 12px; }
  .item-header { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 10px; }
  .item-name { font-size: 15px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: #64748b; display: inline-block; }
  .dot.on { background: var(--green); box-shadow: 0 0 8px var(--green); }
  .dot.wait { background: var(--amber); }

  .actions { display: flex; gap: 6px; }
  .btn-sm { border: none; padding: 7px 12px; border-radius: 8px; font-size: 12px; font-weight: 700; cursor: pointer; color: #fff; display: flex; align-items: center; gap: 4px; }
  .btn-start { background: var(--green); }
  .btn-stop { background: var(--amber); color: #111; }
  .btn-del { background: var(--red); padding: 7px 10px; }
  .btn-pair { background: var(--purple); }

  .meta-line { font-size: 12px; color: var(--muted); line-height: 1.6; word-break: break-all; }
  .stat-line { font-size: 12px; color: #94a3b8; margin-top: 6px; padding-top: 6px; border-top: 1px solid var(--border); }

  .pair-box { background: #1e1b4b; border: 1px dashed var(--purple); color: #c4b5fd; padding: 10px; border-radius: 10px; text-align: center; margin-top: 10px; font-family: monospace; font-size: 18px; font-weight: 800; letter-spacing: 2px; }

  .log-item { font-size: 11px; font-family: monospace; padding: 6px 0; border-bottom: 1px solid var(--border); color: #cbd5e1; }
  .log-item span { color: var(--muted); margin-right: 6px; }
  .hidden { display: none; }
</style>
</head>
<body>

  <div class="top-bar">
    <span>HESAP<b id="st-acc">0</b></span>
    <span>DURUM<b>KALICI</b></span>
    <span>TOPLAM BOT<b id="st-tot">0</b></span>
    <span>AKTİF BOT<b id="st-act">0</b></span>
  </div>

  <div class="hero-stat">
    <div class="num" id="st-sent">0</div>
    <div class="lbl">TOPLAM GÖNDERİ</div>
  </div>

  <div class="nav-tabs">
    <button class="tab-btn active" onclick="switchTab('bots', this)">🤖 Botlar</button>
    <button class="tab-btn" onclick="switchTab('accounts', this)">👤 WP Hesaplar</button>
    <button class="tab-btn" onclick="switchTab('logs', this)">📋 Loglar</button>
  </div>

  <div id="tab-bots">
    <div class="panel">
      <div class="panel-title">+ YENİ BOT EKLE</div>
      <div class="form-group">
        <label>👑 Bot Adı</label>
        <input id="b-name" placeholder="ornek_bot">
      </div>
      <div class="form-group">
        <label>📱 WhatsApp Hesabı</label>
        <select id="b-acc"></select>
      </div>
      <div class="form-group">
        <label>🎯 Hedef Numara veya Grup JID</label>
        <input id="b-target" placeholder="905551234567 veya 12036302...@g.us">
      </div>
      <div class="form-group">
        <label>📝 Mesajlar (Her satır bir mesaj)</label>
        <textarea id="b-msgs" placeholder="Mesaj 1&#10;Mesaj 2&#10;Mesaj 3"></textarea>
      </div>
      <div class="row-2">
        <div class="form-group">
          <label>⏱ Aralık (ms)</label>
          <input id="b-int" type="number" value="1000">
        </div>
        <div class="form-group">
          <label>✏️ Typing (ms)</label>
          <input id="b-typ" type="number" value="1500">
        </div>
      </div>
      <div class="form-group">
        <label>🏷 Prefix (İsteğe bağlı)</label>
        <div class="switch-row">
          <input id="b-pref" placeholder="@duyuru">
          <label class="switch">
            <input id="b-pref-on" type="checkbox">
            <span class="slider"></span>
          </label>
        </div>
      </div>
      <button class="btn-primary" onclick="createBot()">+ Bot Ekle</button>
    </div>

    <div class="panel">
      <div class="panel-title">🤖 BOT LİSTESİ</div>
      <div id="bot-list"></div>
    </div>
  </div>

  <div id="tab-accounts" class="hidden">
    <div class="panel">
      <div class="panel-title">+ PAIRING KODU İLE WP HESABI EKLE</div>
      <div class="form-group">
        <label>🏷 Hesap Etiketi</label>
        <input id="a-name" placeholder="Ana Hesap / Bot 1">
      </div>
      <div class="form-group">
        <label>📞 Telefon Numarası (Ülke koduyla, + olmadan)</label>
        <input id="a-phone" placeholder="905551234567">
      </div>
      <button class="btn-primary" onclick="addAccount()">🔑 Eşleştirme Kodu Al</button>
    </div>

    <div class="panel">
      <div class="panel-title">👤 BAĞLI WHATSAPP HESAPLARI</div>
      <div id="acc-list"></div>
    </div>

    <div class="panel">
      <div class="panel-title">📂 GRUP JID BULUCU</div>
      <div class="form-group">
        <select id="g-acc"></select>
      </div>
      <button class="btn-primary" style="background:#252536" onclick="fetchGroups()">Grupları Getir</button>
      <div id="group-list" style="margin-top:10px"></div>
    </div>
  </div>

  <div id="tab-logs" class="hidden">
    <div class="panel">
      <div class="panel-title">📋 SİSTEM LOGLARI</div>
      <div id="log-list"></div>
    </div>
  </div>

<script>
let state = { accounts: [], bots: [], logs: [], stats: {} };

function switchTab(tab, btn) {
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  ['bots', 'accounts', 'logs'].forEach(t => {
    document.getElementById('tab-' + t).classList.toggle('hidden', t !== tab);
  });
}

async function fetchState() {
  try {
    const res = await fetch('/api/state');
    state = await res.json();
    render();
  } catch (e) {}
}

function render() {
  document.getElementById('st-acc').innerText = state.stats.accounts || 0;
  document.getElementById('st-tot').innerText = state.stats.totalBots || 0;
  document.getElementById('st-act').innerText = state.stats.activeBots || 0;
  document.getElementById('st-sent').innerText = (state.stats.totalSent || 0).toLocaleString('tr-TR');

  const accOptions = state.accounts.length
    ? state.accounts.map(a => \`<option value='\${a.id}'>\${a.name} (+\${a.phone}) - \${a.status}</option>\`).join('')
    : '<option value="">Önce WP Hesabı Ekleyin</option>';

  const bAcc = document.getElementById('b-acc');
  const gAcc = document.getElementById('g-acc');
  const prevB = bAcc.value;
  const prevG = gAcc.value;
  bAcc.innerHTML = accOptions;
  gAcc.innerHTML = accOptions;
  if (prevB) bAcc.value = prevB;
  if (prevG) gAcc.value = prevG;

  const botList = document.getElementById('bot-list');
  botList.innerHTML = state.bots.map(b => {
    const acc = state.accounts.find(a => a.id === b.accountId);
    const msgCount = b.messages.split('\n').filter(Boolean).length;
    return \`
      <div class="item-card">
        <div class="item-header">
          <div class="item-name">
            <span class="dot \${b.active ? 'on' : ''}"></span>
            <span style="color:#a78bfa">\${b.name}</span>
          </div>
          <div class="actions">
            <button class="btn-sm \${b.active ? 'btn-stop' : 'btn-start'}" onclick="toggleBot('\${b.id}')">
              \${b.active ? '⏹ Durdur' : '▶ Başlat'}
            </button>
            <button class="btn-sm btn-del" onclick="deleteBot('\${b.id}')">🗑</button>
          </div>
        </div>
        <div class="meta-line">
          🎯 \${b.targetJid} &nbsp;|&nbsp; 📝 \${msgCount} mesaj &nbsp;|&nbsp; 📱 \${acc ? acc.name : 'Silinmiş Hesap'}
        </div>
        <div class="stat-line">
          📊 Gönderilen: <b>\${(b.sent||0).toLocaleString('tr-TR')}</b> &nbsp; Hata: <b>\${b.errors||0}</b> &nbsp; Döngü: <b>\${b.loops||0}</b>
        </div>
      </div>
    \`;
  }).join('') || '<div class="meta-line">Henüz bot eklenmedi.</div>';

  const accList = document.getElementById('acc-list');
  accList.innerHTML = state.accounts.map(a => \`
    <div class="item-card">
      <div class="item-header">
        <div class="item-name">
          <span class="dot \${a.status === 'online' ? 'on' : (a.status === 'connecting' ? 'wait' : '')}"></span>
          <span>\${a.name}</span>
        </div>
        <div class="actions">
          <button class="btn-sm btn-pair" onclick="rePair('\${a.id}')">🔑 Kod Al</button>
          <button class="btn-sm btn-del" onclick="deleteAcc('\${a.id}')">🗑</button>
        </div>
      </div>
      <div class="meta-line">📞 +\${a.phone} &nbsp;|&nbsp; Durum: <b>\${a.status.toUpperCase()}</b></div>
      \${a.pairingCode ? \`<div class="pair-box">\${a.pairingCode}<div style="font-size:10px;font-weight:400;letter-spacing:0;margin-top:4px">WhatsApp > Bağlı Cihazlar > Telefon Numarası ile Bağla</div></div>\` : ''}
    </div>
  \`).join('') || '<div class="meta-line">Bağlı WhatsApp hesabı yok.</div>';

  document.getElementById('log-list').innerHTML = state.logs.map(l =>
    \`<div class="log-item"><span>[\${l.time}]</span>\${l.text}</div>\`
  ).join('');
}

async function addAccount() {
  const name = document.getElementById('a-name').value;
  const phone = document.getElementById('a-phone').value;
  if (!phone) return alert('Telefon numarası girin');
  await fetch('/api/accounts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, phone })
  });
  document.getElementById('a-name').value = '';
  document.getElementById('a-phone').value = '';
  fetchState();
}

async function rePair(id) {
  await fetch('/api/accounts/' + id + '/pair', { method: 'POST' });
  fetchState();
}

async function deleteAcc(id) {
  if (!confirm('Hesap ve oturum dosyası silinsin mi?')) return;
  await fetch('/api/accounts/' + id, { method: 'DELETE' });
  fetchState();
}

async function createBot() {
  const body = {
    name: document.getElementById('b-name').value,
    accountId: document.getElementById('b-acc').value,
    targetJid: document.getElementById('b-target').value,
    messages: document.getElementById('b-msgs').value,
    intervalMs: document.getElementById('b-int').value,
    typingMs: document.getElementById('b-typ').value,
    prefix: document.getElementById('b-pref').value,
    prefixActive: document.getElementById('b-pref-on').checked
  };
  if (!body.name || !body.accountId || !body.targetJid || !body.messages) {
    return alert('Bot adı, hesap, hedef ve mesaj alanları zorunludur.');
  }
  await fetch('/api/bots', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  document.getElementById('b-name').value = '';
  fetchState();
}

async function toggleBot(id) {
  await fetch('/api/bots/' + id + '/toggle', { method: 'POST' });
  fetchState();
}

async function deleteBot(id) {
  if (!confirm('Bot silinsin mi?')) return;
  await fetch('/api/bots/' + id, { method: 'DELETE' });
  fetchState();
}

async function fetchGroups() {
  const id = document.getElementById('g-acc').value;
  if (!id) return;
  const res = await fetch('/api/accounts/' + id + '/groups');
  const data = await res.json();
  if (data.error) return alert(data.error);
  document.getElementById('group-list').innerHTML = data.groups.map(g =>
    \`<div class="log-item" onclick="navigator.clipboard.writeText('\${g.id}');alert('Kopyalandı: \${g.id}')">
      <b>\${g.subject}</b><br><span>\${g.id} (Kopyalamak için dokun)</span>
    </div>\`
  ).join('') || '<div class="meta-line">Grup bulunamadı.</div>';
}

fetchState();
setInterval(fetchState, 2000);
</script>
</body>
</html>`);
});

app.listen(PORT, () => {
    console.log('WAZER WP Panel çalışıyor: http://localhost:' + PORT);
});
