const express = require('express');
const fs = require('fs');
const path = require('path');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { computeCheck } = require('telegram/Password');

const app = express();
app.use(express.json({ limit: '10mb' }));

// Telegram Desktop varsayilan API ID ve Hash (her hesapta gecerli)
const API_ID = 2040;
const API_HASH = 'b18441a1ff607e10a989891a5462e627';
const SESSION_FILE = path.join(__dirname, 'session.txt');

let client = null;
let phoneNumber = '';
let phoneCodeHash = '';
let isRunning = false;
let stopFlag = false;
let waitResolve = null;
let waitTimer = null;
let statusText = 'SISTEM HAZIR // BEKLEMEDE';

function sleep(ms) {
    return new Promise((resolve) => {
        waitResolve = resolve;
        waitTimer = setTimeout(() => {
            waitTimer = null;
            waitResolve = null;
            resolve();
        }, ms);
    });
}

function wakeUp() {
    if (waitTimer) {
        clearTimeout(waitTimer);
        waitTimer = null;
    }
    if (waitResolve) {
        const r = waitResolve;
        waitResolve = null;
        r();
    }
}

function loadSavedSession() {
    try {
        if (fs.existsSync(SESSION_FILE)) {
            return fs.readFileSync(SESSION_FILE, 'utf8').trim();
        }
    } catch (e) {}
    return '';
}

function saveSavedSession(str) {
    fs.writeFileSync(SESSION_FILE, str, 'utf8');
}

function createTgClient(sessionStr) {
    return new TelegramClient(new StringSession(sessionStr || ''), API_ID, API_HASH, {
        connectionRetries: 5,
        deviceModel: 'Desktop',
        systemVersion: 'Windows 10',
        appVersion: '5.12.3',
    });
}

async function bootSession() {
    const saved = loadSavedSession();
    if (!saved) return;
    try {
        const c = createTgClient(saved);
        await c.connect();
        if (await c.checkAuthorization()) {
            client = c;
            const me = await client.getMe();
            statusText = 'OTURUM AKTIF // ' + (me.firstName || me.username || me.id);
            console.log(statusText);
        } else {
            await c.disconnect();
            if (fs.existsSync(SESSION_FILE)) fs.unlinkSync(SESSION_FILE);
        }
    } catch (e) {
        console.log('Kayitli oturum acilamadi:', e.message);
    }
}

const HTML_UI = `<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>TG // Siyah Konsol</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    background: #000000;
    color: #e4e4e7;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 18px;
  }
  .shell {
    width: 100%;
    max-width: 540px;
    background: #050505;
    border: 1px solid #1e1e22;
    box-shadow: 0 0 0 1px #0c0c0e, 0 24px 60px rgba(0, 0, 0, 0.95);
  }
  .bar {
    background: #0c0c0e;
    border-bottom: 1px solid #1e1e22;
    padding: 12px 16px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .bar-left {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    font-weight: 700;
    letter-spacing: 0.06em;
    color: #ffffff;
  }
  .dot {
    width: 8px;
    height: 8px;
    background: #52525b;
    display: inline-block;
  }
  .dot.live {
    background: #22c55e;
    box-shadow: 0 0 10px #22c55e;
  }
  .state-chip {
    font-size: 11px;
    color: #a1a1aa;
    background: #121215;
    border: 1px solid #242429;
    padding: 4px 8px;
    max-width: 230px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .state-chip.live {
    color: #4ade80;
    border-color: #14532d;
    background: #05180d;
  }
  .body {
    padding: 18px 16px;
  }
  .block {
    margin-bottom: 14px;
  }
  .lbl {
    display: block;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: #71717a;
    margin-bottom: 6px;
  }
  .lbl-bar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 6px;
  }
  .lbl-bar .lbl {
    margin-bottom: 0;
  }
  .counter {
    font-size: 11px;
    color: #22c55e;
    background: #071b10;
    border: 1px solid #14532d;
    padding: 2px 7px;
  }
  input[type="text"],
  input[type="password"],
  input[type="number"],
  textarea {
    width: 100%;
    background: #000000;
    color: #f4f4f5;
    border: 1px solid #232328;
    padding: 10px 12px;
    font-family: inherit;
    font-size: 13px;
    outline: none;
    transition: border-color 0.15s ease;
  }
  input:focus,
  textarea:focus {
    border-color: #52525b;
  }
  .file-row {
    border: 1px dashed #27272c;
    background: #08080a;
    padding: 8px 10px;
    margin-bottom: 8px;
  }
  input[type="file"] {
    width: 100%;
    font-family: inherit;
    font-size: 12px;
    color: #a1a1aa;
    cursor: pointer;
  }
  textarea {
    min-height: 165px;
    resize: vertical;
    line-height: 1.55;
  }
  .split {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
  }
  button {
    width: 100%;
    padding: 11px 14px;
    font-family: inherit;
    font-size: 12px;
    font-weight: 700;
    letter-spacing: 0.07em;
    text-transform: uppercase;
    cursor: pointer;
    border: 1px solid transparent;
    transition: all 0.15s ease;
  }
  button:disabled {
    opacity: 0.5;
    cursor: wait;
  }
  .btn-neutral {
    background: #111114;
    color: #f4f4f5;
    border-color: #2b2b32;
  }
  .btn-neutral:hover:not(:disabled) {
    background: #19191e;
    border-color: #52525b;
  }
  .btn-start {
    background: #092213;
    color: #4ade80;
    border-color: #16a34a;
  }
  .btn-start:hover:not(:disabled) {
    background: #16a34a;
    color: #000000;
  }
  .btn-stop {
    background: #240808;
    color: #f87171;
    border-color: #dc2626;
  }
  .btn-stop:hover:not(:disabled) {
    background: #dc2626;
    color: #ffffff;
  }
  .btn-ghost {
    margin-top: 12px;
    padding: 8px 10px;
    font-size: 11px;
    background: transparent;
    color: #71717a;
    border-color: #1c1c20;
  }
  .btn-ghost:hover:not(:disabled) {
    color: #f87171;
    border-color: #7f1d1d;
    background: #120505;
  }
  .btn-back {
    margin-top: 8px;
    padding: 8px 10px;
    font-size: 11px;
    background: transparent;
    color: #71717a;
    border-color: #1c1c20;
  }
  .btn-back:hover:not(:disabled) {
    color: #e4e4e7;
    border-color: #3f3f46;
  }
  .hidden {
    display: none;
  }
  .console-out {
    border-top: 1px solid #1e1e22;
    background: #08080a;
    padding: 11px 16px;
    font-size: 12px;
    color: #a1a1aa;
    line-height: 1.45;
    word-break: break-word;
  }
  .console-out span.prompt {
    color: #22c55e;
    margin-right: 6px;
  }
</style>
</head>
<body>
<div class="shell">
  <div class="bar">
    <div class="bar-left">
      <span id="ledDot" class="dot"></span>
      <span>TG // KONSOL</span>
    </div>
    <div id="stateTag" class="state-chip">OFFLINE</div>
  </div>

  <div class="body">
    <!-- GIRIS ADIMLARI -->
    <div id="loginBox">
      <div id="boxPhone">
        <div class="block">
          <label class="lbl">Telefon Numarasi (+90...)</label>
          <input type="text" id="txtPhone" placeholder="+905xxxxxxxxx">
        </div>
        <button type="button" id="btnSendCode" class="btn-neutral" onclick="doSendCode()">Kod Gonder</button>
      </div>

      <div id="boxCode" class="hidden">
        <div class="block">
          <label class="lbl">Dogrulama Kodu</label>
          <input type="text" id="txtCode" placeholder="12345">
        </div>
        <button type="button" id="btnVerifyCode" class="btn-neutral" onclick="doVerifyCode()">Giris Yap</button>
        <button type="button" class="btn-back" onclick="resetLoginView()">Numarayi Degistir</button>
      </div>

      <div id="box2FA" class="hidden">
        <div class="block">
          <label class="lbl">2FA Bulut Sifresi</label>
          <input type="password" id="txtPass" placeholder="••••••••">
        </div>
        <button type="button" id="btnVerify2FA" class="btn-neutral" onclick="doVerify2FA()">2FA Onayla</button>
        <button type="button" class="btn-back" onclick="resetLoginView()">Bastan Basla</button>
      </div>
    </div>

    <!-- ANA KONTROL PANELI -->
    <div id="panelBox" class="hidden">
      <div class="split">
        <div class="block">
          <label class="lbl">Hedef Chat ID / @Kullanici</label>
          <input type="text" id="txtChat" placeholder="-1001234567890">
        </div>
        <div class="block">
          <label class="lbl">Aralik (Saniye)</label>
          <input type="number" id="txtSpeed" value="3" min="0.5" step="0.5">
        </div>
      </div>

      <div class="block">
        <div class="lbl-bar">
          <label class="lbl">Mesaj Tablosu (Her Satir = 1 Mesaj)</label>
          <span id="msgCount" class="counter">0 MESAJ</span>
        </div>
        <div class="file-row">
          <input type="file" id="fileInput" accept=".txt" onchange="doLoadFile(event)">
        </div>
        <textarea id="txtMsgs" oninput="countMsgs()" placeholder="1. satir mesaji&#10;2. satir mesaji&#10;3. satir mesaji"></textarea>
      </div>

      <div class="split">
        <button type="button" class="btn-start" onclick="doStart()">Baslat</button>
        <button type="button" class="btn-stop" onclick="doStop()">Durdur</button>
      </div>

      <button type="button" class="btn-ghost" onclick="doLogout()">Oturumu Kapat ve Sil</button>
    </div>
  </div>

  <div class="console-out">
    <span class="prompt">&gt;_</span><span id="logOut">SISTEM HAZIR // BEKLEMEDE</span>
  </div>
</div>

<script>
function showLog(m) {
  document.getElementById('logOut').innerText = m;
}

function resetLoginView() {
  document.getElementById('box2FA').classList.add('hidden');
  document.getElementById('boxCode').classList.add('hidden');
  document.getElementById('boxPhone').classList.remove('hidden');
  document.getElementById('txtCode').value = '';
  document.getElementById('txtPass').value = '';
  showLog('Telefon numarasini girip Kod Gonder butonuna basin.');
}

function getLines() {
  var v = document.getElementById('txtMsgs').value || '';
  return v.split('\n').map(function(x) { return x.replace(/\r/g, '').trim(); }).filter(function(x) { return x.length > 0; });
}

function countMsgs() {
  var n = getLines().length;
  document.getElementById('msgCount').innerText = n + ' MESAJ';
  return n;
}

function doLoadFile(ev) {
  var f = ev.target.files[0];
  if (!f) return;
  var r = new FileReader();
  r.onload = function(e) {
    var txt = String(e.target.result || '');
    var arr = txt.split('\n').map(function(x) { return x.replace(/\r/g, '').trim(); }).filter(function(x) { return x.length > 0; });
    document.getElementById('txtMsgs').value = arr.join('\n');
    countMsgs();
    showLog(f.name + ' -> ' + arr.length + ' mesaj yuklendi.');
  };
  r.readAsText(f, 'utf-8');
}

async function apiPost(url, body) {
  var res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });
  return await res.json();
}

async function checkState() {
  try {
    var r = await fetch('/api/status');
    var d = await r.json();
    var tag = document.getElementById('stateTag');
    var dot = document.getElementById('ledDot');
    if (d.authorized) {
      document.getElementById('loginBox').classList.add('hidden');
      document.getElementById('panelBox').classList.remove('hidden');
      tag.innerText = d.isRunning ? 'DONGU AKTIF' : (d.user || 'ONLINE');
      tag.classList.add('live');
      dot.classList.add('live');
      if (d.statusText) showLog(d.statusText);
    } else {
      document.getElementById('loginBox').classList.remove('hidden');
      document.getElementById('panelBox').classList.add('hidden');
      tag.innerText = 'OFFLINE';
      tag.classList.remove('live');
      dot.classList.remove('live');
    }
  } catch (e) {}
}

async function doSendCode() {
  var btn = document.getElementById('btnSendCode');
  var phone = document.getElementById('txtPhone').value.trim();
  if (!phone) return showLog('Telefon numarasi girin (+90...).');
  btn.disabled = true;
  btn.innerText = 'GONDERILIYOR...';
  showLog('Kod gonderiliyor...');
  try {
    var d = await apiPost('/api/send-code', { phone: phone });
    if (d.ok) {
      document.getElementById('boxPhone').classList.add('hidden');
      document.getElementById('box2FA').classList.add('hidden');
      document.getElementById('boxCode').classList.remove('hidden');
      document.getElementById('txtCode').focus();
      showLog('Dogrulama kodu Telegram hesabina gonderildi.');
    } else {
      showLog('Hata: ' + d.error);
    }
  } catch (e) {
    showLog('Baglanti hatasi: ' + e.message);
  } finally {
    btn.disabled = false;
    btn.innerText = 'KOD GONDER';
  }
}

async function doVerifyCode() {
  var btn = document.getElementById('btnVerifyCode');
  var code = document.getElementById('txtCode').value.trim();
  if (!code) return showLog('Gelen kodu girin.');
  btn.disabled = true;
  btn.innerText = 'KONTROL EDILIYOR...';
  showLog('Giris yapiliyor...');
  try {
    var d = await apiPost('/api/verify-code', { code: code });
    if (d.need2FA) {
      document.getElementById('boxCode').classList.add('hidden');
      document.getElementById('box2FA').classList.remove('hidden');
      document.getElementById('txtPass').focus();
      showLog('2FA sifresi gerekli. Sifrenizi girip onaylayin.');
    } else if (d.ok) {
      showLog('Giris basarili, oturum kaydedildi.');
      await checkState();
    } else {
      showLog('Hata: ' + d.error);
    }
  } catch (e) {
    showLog('Baglanti hatasi: ' + e.message);
  } finally {
    btn.disabled = false;
    btn.innerText = 'GIRIS YAP';
  }
}

async function doVerify2FA() {
  var btn = document.getElementById('btnVerify2FA');
  var password = document.getElementById('txtPass').value;
  if (!password) return showLog('2FA sifresini girin.');
  btn.disabled = true;
  btn.innerText = 'DOGRULANIYOR...';
  showLog('2FA dogrulaniyor...');
  try {
    var d = await apiPost('/api/verify-2fa', { password: password });
    if (d.ok) {
      showLog('2FA basarili, oturum kaydedildi.');
      await checkState();
    } else {
      showLog('Hata: ' + d.error);
    }
  } catch (e) {
    showLog('Baglanti hatasi: ' + e.message);
  } finally {
    btn.disabled = false;
    btn.innerText = '2FA ONAYLA';
  }
}

async function doStart() {
  var chatId = document.getElementById('txtChat').value.trim();
  var interval = parseFloat(document.getElementById('txtSpeed').value);
  var messages = getLines();
  if (!chatId) return showLog('Chat ID girin.');
  if (messages.length === 0) return showLog('Mesaj listesi bos.');
  if (!interval || interval < 0.5) return showLog('Hiz en az 0.5 sn olmali.');

  var d = await apiPost('/api/start', { chatId: chatId, interval: interval, messages: messages });
  if (d.ok) {
    showLog('Sonsuz dongu baslatildi (' + messages.length + ' mesaj).');
    checkState();
  } else {
    showLog('Hata: ' + d.error);
  }
}

async function doStop() {
  await apiPost('/api/stop', {});
  showLog('Dongu durduruldu.');
  checkState();
}

async function doLogout() {
  await apiPost('/api/logout', {});
  location.reload();
}

document.getElementById('txtPhone').addEventListener('keydown', function(e) {
  if (e.key === 'Enter') doSendCode();
});
document.getElementById('txtCode').addEventListener('keydown', function(e) {
  if (e.key === 'Enter') doVerifyCode();
});
document.getElementById('txtPass').addEventListener('keydown', function(e) {
  if (e.key === 'Enter') doVerify2FA();
});

checkState();
setInterval(checkState, 2500);
</script>
</body>
</html>`;

app.get('/', (req, res) => {
    res.send(HTML_UI);
});

app.get('/api/status', async (req, res) => {
    try {
        if (client && await client.checkAuthorization()) {
            const me = await client.getMe();
            return res.json({
                authorized: true,
                user: me.firstName || me.username || String(me.id),
                isRunning,
                statusText
            });
        }
    } catch (e) {}
    res.json({ authorized: false });
});

app.post('/api/send-code', async (req, res) => {
    try {
        const raw = String(req.body.phone || '').replace(/[^\d+]/g, '');
        if (!raw) return res.json({ ok: false, error: 'Numara bos.' });
        phoneNumber = raw.startsWith('+') ? raw : '+' + raw;

        if (client) {
            try { await client.disconnect(); } catch (e) {}
            client = null;
        }
        const tempClient = createTgClient('');
        await tempClient.connect();
        const sent = await tempClient.sendCode(
            { apiId: API_ID, apiHash: API_HASH },
            phoneNumber
        );
        client = tempClient;
        phoneCodeHash = sent.phoneCodeHash;
        statusText = 'KOD GONDERILDI // ' + phoneNumber;
        res.json({ ok: true });
    } catch (e) {
        res.json({ ok: false, error: e.errorMessage || e.message || String(e) });
    }
});

app.post('/api/verify-code', async (req, res) => {
    try {
        if (!client || !phoneCodeHash) {
            return res.json({ ok: false, error: 'Once kod gonderin.' });
        }
        const code = String(req.body.code || '').replace(/\D/g, '').trim();
        if (!code) {
            return res.json({ ok: false, error: 'Kod bos olamaz.' });
        }

        await client.invoke(
            new Api.auth.SignIn({
                phoneNumber,
                phoneCodeHash,
                phoneCode: code,
            })
        );

        saveSavedSession(client.session.save());
        const me = await client.getMe();
        statusText = 'GIRIS BASARILI // ' + (me.firstName || me.username || me.id);
        res.json({ ok: true });
    } catch (e) {
        const msg = e.errorMessage || e.message || '';
        if (msg.includes('SESSION_PASSWORD_NEEDED') || (e.code === 401 && msg.includes('PASSWORD'))) {
            statusText = '2FA SIFRESI BEKLENIYOR';
            return res.json({ ok: false, need2FA: true });
        }
        res.json({ ok: false, error: msg || String(e) });
    }
});

app.post('/api/verify-2fa', async (req, res) => {
    try {
        if (!client) {
            return res.json({ ok: false, error: 'Baglanti bulunamadi, bastan deneyin.' });
        }
        const password = String(req.body.password || '');
        if (!password) {
            return res.json({ ok: false, error: '2FA sifresi bos olamaz.' });
        }

        try {
            await client.signInWithPassword(
                { apiId: API_ID, apiHash: API_HASH },
                {
                    password: async () => password,
                    onError: (err) => { throw err; }
                }
            );
        } catch (err) {
            const pwdInfo = await client.invoke(new Api.account.GetPassword());
            const srpCheck = await computeCheck(pwdInfo, password);
            await client.invoke(new Api.auth.CheckPassword({ password: srpCheck }));
        }

        const authOk = await client.checkAuthorization();
        if (!authOk) {
            return res.json({ ok: false, error: '2FA dogrulanamadi.' });
        }

        saveSavedSession(client.session.save());
        const me = await client.getMe();
        statusText = '2FA ONAYLANDI // ' + (me.firstName || me.username || me.id);
        res.json({ ok: true });
    } catch (e) {
        res.json({ ok: false, error: e.errorMessage || e.message || String(e) });
    }
});

app.post('/api/start', async (req, res) => {
    if (!client) return res.json({ ok: false, error: 'Giris yapilmamis.' });
    if (isRunning) return res.json({ ok: false, error: 'Zaten calisiyor.' });

    const chatId = String(req.body.chatId || '').trim();
    const interval = Math.max(0.5, Number(req.body.interval) || 3);
    const messages = Array.isArray(req.body.messages) ? req.body.messages : [];
    if (!chatId || !messages.length) return res.json({ ok: false, error: 'Eksik bilgi.' });

    isRunning = true;
    stopFlag = false;
    const target = /^-?\d+$/.test(chatId) ? BigInt(chatId) : chatId;

    (async () => {
        let entity = target;
        try {
            entity = await client.getInputEntity(target);
        } catch (e) {
            try {
                await client.getDialogs({ limit: 100 });
                entity = await client.getInputEntity(target);
            } catch (err) {}
        }

        let i = 0;
        let round = 1;
        while (!stopFlag) {
            const idx = i % messages.length;
            if (i > 0 && idx === 0) round++;
            const msg = messages[idx];
            try {
                await client.sendMessage(entity, { message: msg });
                statusText = '[' + new Date().toLocaleTimeString() + '] Tur #' + round + ' (' + (idx + 1) + '/' + messages.length + '): ' + msg;
            } catch (err) {
                statusText = '[' + new Date().toLocaleTimeString() + '] Hata: ' + (err.errorMessage || err.message);
            }
            i++;
            if (stopFlag) break;
            await sleep(interval * 1000);
        }
        isRunning = false;
    })();

    res.json({ ok: true });
});

app.post('/api/stop', (req, res) => {
    stopFlag = true;
    isRunning = false;
    wakeUp();
    statusText = 'DONGU DURDURULDU.';
    res.json({ ok: true });
});

app.post('/api/logout', async (req, res) => {
    stopFlag = true;
    isRunning = false;
    wakeUp();
    if (client) {
        try { await client.disconnect(); } catch (e) {}
        client = null;
    }
    if (fs.existsSync(SESSION_FILE)) fs.unlinkSync(SESSION_FILE);
    res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
bootSession().then(() => {
    app.listen(PORT, '0.0.0.0', () => {
        console.log('Calisiyor -> http://localhost:' + PORT);
    });
});
