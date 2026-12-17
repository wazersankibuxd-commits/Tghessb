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
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const PORT = process.env.PORT || 3000;
const SESSIONS_DIR = process.env.SESSION_DIR || path.join(__dirname, 'sessions');
const DATA_FILE = path.join(__dirname, 'data.json');

if (!fs.existsSync(SESSIONS_DIR)) fs.mkdirSync(SESSIONS_DIR, { recursive: true });

let db = { accounts: [], bots: [], logs: [], groupsByAccount: {} };

if (fs.existsSync(DATA_FILE)) {
    try {
        const loaded = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
        db.accounts = loaded.accounts || [];
        db.bots = loaded.bots || [];
        db.logs = loaded.logs || [];
        db.groupsByAccount = loaded.groupsByAccount || {};
    } catch (e) { console.error("Data read error:", e); }
}

function saveDB() {
    const toSave = {
        accounts: db.accounts.map(a => ({
            id: a.id, phone: a.phone, name: a.name, sessionDir: a.sessionDir, status: a.status, pairCode: a.pairCode || null
        })),
        bots: db.bots.map(b => ({
            id: b.id, name: b.name, accountId: b.accountId, target: b.target,
            messages: b.messages, interval: b.interval, typing: b.typing,
            prefix: b.prefix, active: b.active, running: b.running, stats: b.stats || { sent: 0, error: 0, loop: 0 }
        })),
        groupsByAccount: db.groupsByAccount,
        logs: db.logs.slice(-200)
    };
    fs.writeFileSync(DATA_FILE, JSON.stringify(toSave, null, 2));
}

function addLog(msg) {
    const line = `[${new Date().toLocaleTimeString('tr-TR')}] ${msg}`;
    console.log(line);
    db.logs.push(line);
    if (db.logs.length > 500) db.logs.shift();
    saveDB();
}

const sockets = new Map();

async function fetchGroups(accountId) {
    const acc = db.accounts.find(a => a.id === accountId);
    const sock = sockets.get(accountId);
    if (!acc || !sock || !sock.user) {
        addLog(`Grup çekilemedi: Hesap bağlı değil (${accountId})`);
        return [];
    }
    try {
        const chats = await sock.groupFetchAllParticipating();
        const groups = Object.values(chats).map(g => ({
            id: g.id,
            subject: g.subject || 'İsimsiz Grup',
            size: g.participants?.length || 0
        }));
        db.groupsByAccount[accountId] = groups;
        saveDB();
        addLog(`${acc.name || acc.phone} hesabından ${groups.length} grup çekildi.`);
        return groups;
    } catch (err) {
        addLog(`Grup çekme hatası: ${err.message}`);
        return [];
    }
}

async function connectAccount(accountId, phoneNumber) {
    const acc = db.accounts.find(a => a.id === accountId);
    if (!acc) return;

    const sessionPath = path.join(SESSIONS_DIR, acc.sessionDir);
    if (!fs.existsSync(sessionPath)) fs.mkdirSync(sessionPath, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
    const { version } = await fetchLatestBaileysVersion();
    const logger = pino({ level: 'silent' });

    const sock = makeWASocket({
        version,
        logger,
        printQRInTerminal: false,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, logger)
        },
        browser: ["Ubuntu", "Chrome", "20.0.04"],
        generateHighQualityLinkPreview: false
    });

    sockets.set(accountId, sock);
    acc.status = 'connecting';
    saveDB();

    if (!sock.authState.creds.registered && phoneNumber) {
        setTimeout(async () => {
            try {
                const cleanPhone = phoneNumber.replace(/\D/g, '');
                const code = await sock.requestPairingCode(cleanPhone);
                acc.pairCode = code.match(/.{1,4}/g)?.join('-') || code;
                acc.status = 'pairing';
                addLog(`Hesap (${cleanPhone}) için Eşleşme Kodu: ${acc.pairCode}`);
                saveDB();
            } catch (err) {
                addLog(`Kod alma hatası: ${err.message}`);
            }
        }, 3000);
    }

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            acc.status = 'disconnected';
            acc.pairCode = null;
            saveDB();
            addLog(`Hesap bağlantısı kapandı (${acc.phone}). Yeniden bağlanıyor: ${shouldReconnect}`);
            if (shouldReconnect) setTimeout(() => connectAccount(accountId, null), 5000);
        } else if (connection === 'open') {
            acc.status = 'connected';
            acc.pairCode = null;
            const jidPhone = sock.user?.id?.split(':')[0];
            if (jidPhone) acc.phone = jidPhone;
            addLog(`Hesap bağlandı: ${acc.phone || acc.name}`);
            saveDB();
            setTimeout(() => fetchGroups(accountId), 1500);
        }
    });

    sock.ev.on('messages.upsert', () => {});
}

db.accounts.forEach(acc => {
    const sp = path.join(SESSIONS_DIR, acc.sessionDir);
    if (fs.existsSync(path.join(sp, 'creds.json'))) connectAccount(acc.id, null);
});

async function runBotLoop(botId) {
    const bot = db.bots.find(b => b.id === botId);
    if (!bot) return;

    bot.running = true;
    saveDB();

    const sock = sockets.get(bot.accountId);
    if (!sock || !sock.user) {
        addLog(`Bot "${bot.name}" başlatılamadı: Bağlı hesap yok.`);
        bot.running = false;
        saveDB();
        return;
    }

    const messages = bot.messages.split('\n').map(m => m.trim()).filter(Boolean);
    if (messages.length === 0) {
        addLog(`Bot "${bot.name}": Mesaj listesi boş.`);
        bot.running = false;
        saveDB();
        return;
    }

    let targetJid = bot.target.trim();
    if (!targetJid.endsWith('@g.us') && !targetJid.endsWith('@s.whatsapp.net')) {
        if (targetJid.startsWith('@')) targetJid = targetJid.substring(1);
        targetJid = /^\d+$/.test(targetJid) ? `${targetJid}@s.whatsapp.net` : `${targetJid}@g.us`;
    }

    addLog(`Bot "${bot.name}" başlatıldı -> Hedef: ${bot.target}`);

    while (bot.running) {
        for (const rawMsg of messages) {
            if (!bot.running) break;
            try {
                const finalMsg = bot.prefix ? `${bot.prefix} ${rawMsg}` : rawMsg;
                if (Number(bot.typing) > 0) {
                    await sock.sendPresenceUpdate('composing', targetJid);
                    await new Promise(r => setTimeout(r, Number(bot.typing)));
                }
                await sock.sendMessage(targetJid, { text: finalMsg });
                await sock.sendPresenceUpdate('paused', targetJid);
                bot.stats.sent = (bot.stats.sent || 0) + 1;
                saveDB();
            } catch (err) {
                bot.stats.error = (bot.stats.error || 0) + 1;
                addLog(`Bot "${bot.name}" hata: ${err.message}`);
                saveDB();
            }
            const interval = Number(bot.interval) || 1000;
            const startWait = Date.now();
            while (Date.now() - startWait < interval) {
                if (!bot.running) break;
                await new Promise(r => setTimeout(r, 200));
            }
        }
        if (bot.running) {
            bot.stats.loop = (bot.stats.loop || 0) + 1;
            saveDB();
        }
    }
    addLog(`Bot "${bot.name}" durduruldu.`);
}

app.get('/api/summary', (req, res) => {
    const totalSent = db.bots.reduce((a, b) => a + (b.stats?.sent || 0), 0);
    const activeBots = db.bots.filter(b => b.running).length;
    res.json({ accountCount: db.accounts.length, botCount: db.bots.length, activeBotCount: activeBots, totalSent });
});

app.get('/api/accounts', (req, res) => res.json(db.accounts));
app.post('/api/accounts', (req, res) => {
    const { phone, name } = req.body;
    if (!phone) return res.status(400).json({ error: 'Telefon numarası gerekli' });
    const cleanPhone = phone.replace(/\D/g, '');
    const id = Date.now().toString();
    const acc = {
        id, phone: cleanPhone, name: name || `Hesap_${cleanPhone.slice(-4)}`,
        sessionDir: `session_${cleanPhone}_${id}`, status: 'starting', pairCode: null
    };
    db.accounts.push(acc);
    saveDB();
    connectAccount(id, cleanPhone);
    res.json(acc);
});

app.delete('/api/accounts/:id', (req, res) => {
    const idx = db.accounts.findIndex(a => a.id === req.params.id);
    if (idx > -1) {
        const acc = db.accounts[idx];
        const sock = sockets.get(acc.id);
        if (sock) sock.end();
        sockets.delete(acc.id);
        const sp = path.join(SESSIONS_DIR, acc.sessionDir);
        if (fs.existsSync(sp)) fs.rmSync(sp, { recursive: true, force: true });
        delete db.groupsByAccount[acc.id];
        db.accounts.splice(idx, 1);
        saveDB();
    }
    res.json({ ok: true });
});

app.get('/api/groups/:accountId', (req, res) => {
    const groups = db.groupsByAccount[req.params.accountId] || [];
    res.json(groups);
});

app.post('/api/groups/:accountId/refresh', async (req, res) => {
    const groups = await fetchGroups(req.params.accountId);
    res.json(groups);
});

app.get('/api/bots', (req, res) => res.json(db.bots));
app.post('/api/bots', (req, res) => {
    const { name, accountId, target, messages, interval, typing, prefix, active } = req.body;
    const bot = {
        id: Date.now().toString(), name: name || 'Bot', accountId, target, messages,
        interval: Number(interval) || 1000, typing: Number(typing) || 2000,
        prefix: prefix || '', active: Boolean(active), running: false,
        stats: { sent: 0, error: 0, loop: 0 }
    };
    db.bots.push(bot);
    saveDB();
    if (bot.active) runBotLoop(bot.id);
    res.json(bot);
});

app.post('/api/bots/:id/toggle', (req, res) => {
    const bot = db.bots.find(b => b.id === req.params.id);
    if (!bot) return res.status(404).json({ error: 'Bot bulunamadı' });
    if (bot.running) { bot.running = false; saveDB(); res.json({ running: false }); }
    else { bot.running = true; saveDB(); runBotLoop(bot.id); res.json({ running: true }); }
});

app.delete('/api/bots/:id', (req, res) => {
    const idx = db.bots.findIndex(b => b.id === req.params.id);
    if (idx > -1) { db.bots[idx].running = false; db.bots.splice(idx, 1); saveDB(); }
    res.json({ ok: true });
});

app.get('/api/logs', (req, res) => res.json(db.logs));

app.get('/', (req, res) => {
    res.send(`<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>WA Bot Panel</title>
<style>
  :root { --bg:#0b0a10; --card:#13121c; --border:#221f35; --purple:#8b3dff; --orange:#e69500; --green:#17a673; --red:#e03e3e; --muted:#8c899e; }
  * { box-sizing:border-box; margin:0; padding:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; }
  body { background:var(--bg); color:#fff; padding:14px; max-width:500px; margin:0 auto; padding-bottom:80px; }
  .top-stats { text-align:center; padding:10px 0 20px; border-bottom:1px solid var(--border); }
  .stat-labels { display:flex; justify-content:space-around; font-size:10px; color:var(--muted); letter-spacing:0.5px; margin-bottom:14px; }
  .big-number { font-size:38px; font-weight:800; background:linear-gradient(90deg,#b05cff,#ffb347); -webkit-background-clip:text; color:transparent; }
  .big-sub { font-size:11px; color:var(--muted); letter-spacing:1px; }
  .nav-tabs { display:flex; gap:8px; margin:16px 0; flex-wrap:wrap; justify-content:center; }
  .tab-btn { background:#161522; border:1px solid var(--border); color:var(--muted); padding:9px 16px; border-radius:10px; font-weight:600; font-size:13px; cursor:pointer; }
  .tab-btn.active { background:var(--purple); color:#fff; border-color:var(--purple); }
  .card { background:var(--card); border:1px solid var(--border); border-radius:16px; padding:16px; margin-bottom:16px; }
  .card-title { font-size:13px; font-weight:700; color:var(--muted); margin-bottom:14px; letter-spacing:0.5px; display:flex; align-items:center; gap:6px; }
  label { display:block; font-size:12px; color:#ccc; margin:10px 0 6px; font-weight:600; }
  input, textarea, select { width:100%; background:#181724; border:1px solid #2b2840; border-radius:10px; padding:11px 12px; color:#fff; font-size:14px; outline:none; }
  textarea { resize:vertical; min-height:95px; font-family:inherit; }
  .row2 { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
  .row-toggle { display:flex; align-items:center; justify-content:space-between; margin-top:14px; }
  .btn-full { width:100%; background:var(--purple); color:#fff; border:none; padding:13px; border-radius:12px; font-weight:700; font-size:14px; cursor:pointer; margin-top:16px; }
  .bot-item { background:#12111b; border:1px solid #211f33; border-radius:14px; padding:14px; margin-bottom:12px; }
  .bot-header { display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; }
  .bot-title { font-size:15px; font-weight:700; color:#b57bff; display:flex; align-items:center; gap:6px; }
  .dot { width:8px; height:8px; border-radius:50%; display:inline-block; }
  .dot.green { background:var(--green); box-shadow:0 0 6px var(--green); }
  .dot.gray { background:#555; }
  .bot-actions { display:flex; gap:8px; }
  .btn-sm { border:none; border-radius:9px; padding:7px 12px; font-size:12px; font-weight:700; cursor:pointer; color:#fff; }
  .btn-start { background:var(--green); }
  .btn-stop { background:var(--orange); }
  .btn-del { background:var(--red); padding:7px 10px; }
  .bot-info { font-size:12px; color:#aaa; line-height:1.6; margin-top:8px; }
  .bot-stats { font-size:12px; color:#aaa; margin-top:6px; display:flex; gap:10px; }
  .log-box { background:#0e0d15; border:1px solid var(--border); border-radius:10px; padding:12px; height:320px; overflow-y:auto; font-family:monospace; font-size:12px; color:#9ae6b4; white-space:pre-wrap; }
  .hidden { display:none; }
  .code-badge { display:inline-block; background:#2a1f4a; border:1px solid var(--purple); color:#fff; padding:6px 12px; border-radius:8px; font-weight:800; font-size:18px; letter-spacing:2px; margin-top:8px; }
  .group-list { max-height:180px; overflow-y:auto; background:#181724; border:1px solid #2b2840; border-radius:10px; padding:8px; margin-top:8px; }
  .group-item { padding:8px; border-bottom:1px solid #2b2840; cursor:pointer; font-size:13px; }
  .group-item:hover { background:#252236; }
</style>
</head>
<body>
<div class="top-stats">
  <div class="stat-labels"><span>HESAP</span><span>BOT</span><span>AKTİF BOT</span></div>
  <div class="stat-labels" style="color:#fff;font-size:13px;font-weight:700;">
    <span id="cAcc">0</span><span id="cBot">0</span><span id="cAct">0</span>
  </div>
  <div class="big-number" id="totalSent">0</div>
  <div class="big-sub">TOPLAM GÖNDERİ</div>
</div>
<div class="nav-tabs">
  <button class="tab-btn active" onclick="showTab('bots',this)">🤖 Botlar</button>
  <button class="tab-btn" onclick="showTab('accounts',this)">👤 Hesaplar</button>
  <button class="tab-btn" onclick="showTab('logs',this)">📋 Loglar</button>
</div>

<div id="tab-bots">
  <div class="card">
    <div class="card-title">➕ YENİ BOT EKLE</div>
    <label>🔥 Bot Adı</label>
    <input type="text" id="botName" placeholder="ornek_bot">
    <label>👤 Bağlı Hesap</label>
    <select id="botAccount" onchange="loadGroups()"></select>
    <label>🎯 Hedef Chat ID / @username</label>
    <input type="text" id="botTarget" placeholder="-1001234567890 veya @username">
    <div id="groupSection" class="hidden">
      <label>📋 Hesabın Grupları (Tıkla ve seç)</label>
      <button class="btn-full" style="margin-top:4px; padding:8px; font-size:12px;" onclick="refreshGroups()">🔄 Grupları Yenile</button>
      <div id="groupList" class="group-list"></div>
    </div>
    <label>📝 Mesajlar (Her satır bir mesaj)</label>
    <textarea id="botMessages" placeholder="Mesaj 1&#10;Mesaj 2&#10;Mesaj 3"></textarea>
    <div class="row2">
      <div><label>⏱️ Aralık (ms)</label><input type="number" id="botInterval" value="1000"></div>
      <div><label>✏️ Typing (ms)</label><input type="number" id="botTyping" value="2000"></div>
    </div>
    <div class="row2" style="margin-top:10px;">
      <div><label>🏷️ Prefix</label><input type="text" id="botPrefix" placeholder="@tag"></div>
      <div class="row-toggle"><label style="margin:0;">Aktif</label><input type="checkbox" id="botActive" style="width:22px;height:22px;"></div>
    </div>
    <button class="btn-full" onclick="createBot()">+ Bot Ekle</button>
  </div>
  <div class="card">
    <div class="card-title">🤖 BOT LİSTESİ</div>
    <div id="botsContainer"></div>
  </div>
</div>

<div id="tab-accounts" class="hidden">
  <div class="card">
    <div class="card-title">➕ YENİ WHATSAPP HESABI EKLE (EŞLEŞME KODU)</div>
    <label>📱 Telefon Numarası (Ülke koduyla, örn: 905551234567)</label>
    <input type="text" id="accPhone" placeholder="905551234567">
    <label>🏷️ Hesap Adı (Opsiyonel)</label>
    <input type="text" id="accName" placeholder="Ana Hesap">
    <button class="btn-full" onclick="addAccount()">+ Eşleşme Kodu Al ve Bağlan</button>
  </div>
  <div class="card">
    <div class="card-title">👤 KAYITLI HESAPLAR</div>
    <div id="accountsContainer"></div>
  </div>
</div>

<div id="tab-logs" class="hidden">
  <div class="card">
    <div class="card-title">📋 SİSTEM LOGLARI</div>
    <div class="log-box" id="logContainer">Yükleniyor...</div>
  </div>
</div>

<script>
let accountsCache = [], botsCache = [];
function showTab(name, btn) {
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  ['bots','accounts','logs'].forEach(t => document.getElementById('tab-'+t).classList.toggle('hidden', t!==name));
  if (name === 'logs') loadLogs();
}
async function api(url, method='GET', body=null) {
  const opts = { method, headers:{'Content-Type':'application/json'} };
  if (body) opts.body = JSON.stringify(body);
  return (await fetch(url, opts)).json();
}

async function loadGroups() {
  const accId = document.getElementById('botAccount').value;
  const section = document.getElementById('groupSection');
  const list = document.getElementById('groupList');
  if (!accId) { section.classList.add('hidden'); return; }
  section.classList.remove('hidden');
  const groups = await api('/api/groups/' + accId);
  if (!groups.length) {
    list.innerHTML = '<div style="color:#777;font-size:12px;padding:4px;">Bu hesapta henüz grup çekilmedi veya hiç grup yok. Yenile butonuna basın.</div>';
    return;
  }
  list.innerHTML = '';
  groups.forEach(g => {
    const div = document.createElement('div');
    div.className = 'group-item';
    div.textContent = '👥 ' + g.subject + ' (' + g.size + ' üye)';
    div.onclick = function() {
      document.getElementById('botTarget').value = g.id;
      alert('Hedef grup seçildi: ' + g.subject);
    };
    list.appendChild(div);
  });
}

async function refreshGroups() {
  const accId = document.getElementById('botAccount').value;
  if (!accId) return alert('Hesap seçin!');
  await api('/api/groups/' + accId + '/refresh', 'POST');
  loadGroups();
}

async function refreshAll() {
  const [sum, accs, bots] = await Promise.all([api('/api/summary'), api('/api/accounts'), api('/api/bots')]);
  accountsCache = accs; botsCache = bots;
  document.getElementById('cAcc').textContent = sum.accountCount;
  document.getElementById('cBot').textContent = sum.botCount;
  document.getElementById('cAct').textContent = sum.activeBotCount;
  document.getElementById('totalSent').textContent = sum.totalSent.toLocaleString('tr-TR');

  const sel = document.getElementById('botAccount');
  const curVal = sel.value;
  sel.innerHTML = accs.length ? accs.map(a => '<option value="'+a.id+'">'+a.name+' ('+a.phone+') - '+a.status+'</option>').join('') : '<option value="">Önce Hesap Ekleyin</option>';
  if (curVal) sel.value = curVal;
  if (sel.value) loadGroups();

  const accCont = document.getElementById('accountsContainer');
  if (!accs.length) {
    accCont.innerHTML = '<div style="color:#777;font-size:13px;">Henüz hesap eklenmedi.</div>';
  } else {
    accCont.innerHTML = '';
    accs.forEach(a => {
      const div = document.createElement('div');
      div.className = 'bot-item';
      div.innerHTML =
        '<div class="bot-header">' +
          '<div class="bot-title"><span class="dot ' + (a.status==='connected'?'green':'gray') + '"></span>' + a.name + ' (' + a.phone + ')</div>' +
          '<button class="btn-sm btn-del" onclick="delAccount(\'' + a.id + '\')">🗑️</button>' +
        '</div>' +
        '<div class="bot-info">Durum: <b>' + a.status + '</b>' +
          (a.pairCode ? '<br>Eşleşme Kodu: <span class="code-badge">' + a.pairCode + '</span><br><small style="color:#aaa;">WhatsApp > Bağlı Cihazlar > Telefonla Bağlan yolundan bu kodu girin.</small>' : '') +
        '</div>';
      accCont.appendChild(div);
    });
  }

  const botCont = document.getElementById('botsContainer');
  if (!bots.length) {
    botCont.innerHTML = '<div style="color:#777;font-size:13px;">Henüz bot eklenmedi.</div>';
  } else {
    botCont.innerHTML = '';
    bots.forEach(b => {
      const acc = accs.find(a => a.id === b.accountId);
      const msgCount = (b.messages || '').split('\n').filter(x => x.trim()).length;
      const st = b.stats || { sent:0, error:0, loop:0 };
      const div = document.createElement('div');
      div.className = 'bot-item';
      div.innerHTML =
        '<div class="bot-header">' +
          '<div class="bot-title"><span class="dot ' + (b.running?'green':'gray') + '"></span>' + b.name + '</div>' +
          '<div class="bot-actions">' +
            (b.running
              ? '<button class="btn-sm btn-stop" onclick="toggleBot(\'' + b.id + '\')">⏹️ Durdur</button>'
              : '<button class="btn-sm btn-start" onclick="toggleBot(\'' + b.id + '\')">▶️ Başlat</button>') +
            '<button class="btn-sm btn-del" onclick="delBot(\'' + b.id + '\')">🗑️</button>' +
          '</div>' +
        '</div>' +
        '<div class="bot-info">🎯 ' + b.target + ' | 📝 ' + msgCount + ' mesaj | 👤 ' + (acc ? acc.phone : 'Hesap Yok') + '</div>' +
        '<div class="bot-stats">📊 Gönderilen: ' + (st.sent||0) + ' Hata: ' + (st.error||0) + ' Döngü: ' + (st.loop||0) + '</div>';
      botCont.appendChild(div);
    });
  }
}

async function addAccount() {
  const phone = document.getElementById('accPhone').value.trim();
  const name = document.getElementById('accName').value.trim();
  if (!phone) return alert('Telefon numarası girin!');
  const res = await api('/api/accounts', 'POST', { phone, name });
  if (res.error) return alert(res.error);
  document.getElementById('accPhone').value = '';
  document.getElementById('accName').value = '';
  await refreshAll();
}

async function delAccount(id) { if (!confirm('Silinsin mi?')) return; await api('/api/accounts/'+id, 'DELETE'); refreshAll(); }

async function createBot() {
  const name = document.getElementById('botName').value.trim();
  const accountId = document.getElementById('botAccount').value;
  const target = document.getElementById('botTarget').value.trim();
  const messages = document.getElementById('botMessages').value;
  const interval = document.getElementById('botInterval').value;
  const typing = document.getElementById('botTyping').value;
  const prefix = document.getElementById('botPrefix').value.trim();
  const active = document.getElementById('botActive').checked;
  if (!name || !accountId || !target || !messages.trim()) return alert('Zorunlu alanları doldurun!');
  await api('/api/bots', 'POST', { name, accountId, target, messages, interval, typing, prefix, active });
  document.getElementById('botName').value = '';
  document.getElementById('botTarget').value = '';
  document.getElementById('botMessages').value = '';
  await refreshAll();
}

async function toggleBot(id) { await api('/api/bots/'+id+'/toggle', 'POST'); refreshAll(); }
async function delBot(id) { if (!confirm('Bot silinsin mi?')) return; await api('/api/bots/'+id, 'DELETE'); refreshAll(); }

async function loadLogs() {
  const logs = await api('/api/logs');
  document.getElementById('logContainer').textContent = logs.length ? logs.slice().reverse().join('\n') : 'Henüz log yok.';
}

refreshAll();
setInterval(refreshAll, 3000);
setInterval(() => { if (!document.getElementById('tab-logs').classList.contains('hidden')) loadLogs(); }, 4000);
</script>
</body>
</html>`);
});

app.listen(PORT, () => console.log('Sunucu ' + PORT + ' portunda çalışıyor'));