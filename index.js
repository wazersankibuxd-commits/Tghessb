const express = require('express');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { Api } = require('telegram/tl');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json({ strict: false }));

const PORT = process.env.PORT || 3000;

// Sabit API bilgileri
const API_ID = 2040;
const API_HASH = 'b18441a1ff607e10a989891a5462e627';

const ACCOUNTS_FILE = path.join(__dirname, 'accounts.json');

// accounts: [{ id, phone, sessionString }]
let accounts = [];
let activeAccountId = null;
let activeClient = null;
let pendingAuth = null; // { id, phone, phoneCodeHash, client, needs2FA }

let sending = false;
let stopRequested = false;
let sendLoopTimer = null;
let loopCount = 0;
let currentIndex = 0;
let totalMessages = 0;
let sentCount = 0;
let lastLog = 'Hazır';

function loadAccounts() {
  try {
    if (fs.existsSync(ACCOUNTS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
      if (parsed && Array.isArray(parsed.accounts)) {
        accounts = parsed.accounts;
        activeAccountId = parsed.activeAccountId || (accounts[0] ? accounts[0].id : null);
      }
    }
  } catch (err) {
    console.error('Hesaplar yüklenemedi:', err.message);
  }
}

function saveAccounts() {
  fs.writeFileSync(
    ACCOUNTS_FILE,
    JSON.stringify(
      {
        activeAccountId,
        accounts
      },
      null,
      2
    ),
    'utf8'
  );
}

async function connectAccount(accountId) {
  const acc = accounts.find((a) => a.id === accountId);
  if (!acc || !acc.sessionString) return false;

  if (activeClient) {
    try {
      await activeClient.disconnect();
    } catch (_) {}
    activeClient = null;
  }

  try {
    const client = new TelegramClient(
      new StringSession(acc.sessionString),
      API_ID,
      API_HASH,
      { connectionRetries: 3 }
    );
    await client.connect();
    const ok = await client.isUserAuthorized();
    if (!ok) return false;

    activeAccountId = acc.id;
    activeClient = client;
    saveAccounts();
    lastLog = `Aktif hesap: ${acc.phone}`;
    return true;
  } catch (err) {
    lastLog = `Bağlantı hatası (${acc.phone}): ${err.message}`;
    return false;
  }
}

async function initOnStart() {
  loadAccounts();
  if (activeAccountId) {
    await connectAccount(activeAccountId);
  }
}

// Durum bilgisi
app.get('/api/status', (req, res) => {
  const activeAcc = accounts.find((a) => a.id === activeAccountId) || null;
  res.json({
    accounts: accounts.map((a) => ({ id: a.id, phone: a.phone })),
    activeAccountId,
    activePhone: activeAcc ? activeAcc.phone : '',
    loggedIn: Boolean(activeClient && activeAcc),
    awaitingCode: Boolean(pendingAuth && !pendingAuth.needs2FA),
    awaiting2FA: Boolean(pendingAuth && pendingAuth.needs2FA),
    sending,
    loopCount,
    currentIndex,
    totalMessages,
    sentCount,
    lastLog
  });
});

// Aktif hesabı değiştir
app.post('/api/select-account', async (req, res) => {
  if (sending) {
    return res.status(400).json({ ok: false, error: 'Gönderim sırasında hesap değiştirme. Önce Durdur.' });
  }
  const id = String(req.body.id || '');
  const ok = await connectAccount(id);
  if (!ok) {
    return res.status(400).json({ ok: false, error: 'Hesaba bağlanılamadı.' });
  }
  res.json({ ok: true });
});

// Hesabı sil
app.post('/api/delete-account', async (req, res) => {
  if (sending) {
    return res.status(400).json({ ok: false, error: 'Gönderim sırasında hesap silme. Önce Durdur.' });
  }
  const id = String(req.body.id || '');
  accounts = accounts.filter((a) => a.id !== id);

  if (activeAccountId === id) {
    if (activeClient) {
      try {
        await activeClient.disconnect();
      } catch (_) {}
      activeClient = null;
    }
    activeAccountId = accounts[0] ? accounts[0].id : null;
    saveAccounts();
    if (activeAccountId) {
      await connectAccount(activeAccountId);
    } else {
      lastLog = 'Aktif hesap kalmadı.';
    }
  } else {
    saveAccounts();
  }

  res.json({ ok: true });
});

// Yeni hesap: 1. Adım kod gönder
app.post('/api/add-send-code', async (req, res) => {
  try {
    const phone = String(req.body.phone || '').trim();
    if (!phone) {
      return res.status(400).json({ ok: false, error: 'Telefon numarası gerekli.' });
    }

    if (pendingAuth && pendingAuth.client) {
      try {
        await pendingAuth.client.disconnect();
      } catch (_) {}
    }

    const client = new TelegramClient(new StringSession(''), API_ID, API_HASH, {
      connectionRetries: 3
    });
    await client.connect();

    const result = await client.invoke(
      new Api.auth.SendCode({
        phoneNumber: phone,
        apiId: API_ID,
        apiHash: API_HASH,
        settings: new Api.CodeSettings({
          allowFlashcall: false,
          currentNumber: true,
          allowAppHash: false
        })
      })
    );

    pendingAuth = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      phone,
      phoneCodeHash: result.phoneCodeHash,
      client,
      needs2FA: false
    };
    lastLog = `Kod gönderildi: ${phone}`;
    res.json({ ok: true });
  } catch (err) {
    lastLog = `Kod hatası: ${err.message}`;
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Yeni hesap: 2. Adım kod onayla
app.post('/api/add-verify-code', async (req, res) => {
  try {
    if (!pendingAuth) {
      return res.status(400).json({ ok: false, error: 'Önce kod gönderin.' });
    }
    const code = String(req.body.code || '').trim();
    if (!code) {
      return res.status(400).json({ ok: false, error: 'Kod gerekli.' });
    }

    const { id, client, phone, phoneCodeHash } = pendingAuth;
    await client.invoke(
      new Api.auth.SignIn({
        phoneNumber: phone,
        phoneCodeHash,
        phoneCode: code
      })
    );

    const sessionString = client.session.save();
    const existingIdx = accounts.findIndex((a) => a.phone === phone);
    if (existingIdx >= 0) {
      accounts[existingIdx].sessionString = sessionString;
      activeAccountId = accounts[existingIdx].id;
    } else {
      accounts.push({ id, phone, sessionString });
      activeAccountId = id;
    }
    saveAccounts();

    if (activeClient && activeClient !== client) {
      try {
        await activeClient.disconnect();
      } catch (_) {}
    }
    activeClient = client;
    pendingAuth = null;
    lastLog = `Hesap eklendi ve aktifleşti: ${phone}`;
    res.json({ ok: true, needs2FA: false });
  } catch (err) {
    if (err.errorMessage === 'SESSION_PASSWORD_NEEDED') {
      pendingAuth.needs2FA = true;
      lastLog = '2FA şifresi gerekli.';
      return res.json({ ok: true, needs2FA: true });
    }
    lastLog = `Kod hatası: ${err.message}`;
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Yeni hesap: 3. Adım 2FA
app.post('/api/add-verify-2fa', async (req, res) => {
  try {
    if (!pendingAuth || !pendingAuth.client) {
      return res.status(400).json({ ok: false, error: '2FA oturumu bulunamadı.' });
    }
    const password = String(req.body.password || '');
    if (!password) {
      return res.status(400).json({ ok: false, error: '2FA şifresi gerekli.' });
    }

    const { id, client, phone } = pendingAuth;
    await client.signInWithPassword(
      { apiId: API_ID, apiHash: API_HASH },
      {
        password: async () => password,
        onError: (e) => {
          throw e;
        }
      }
    );

    const sessionString = client.session.save();
    const existingIdx = accounts.findIndex((a) => a.phone === phone);
    if (existingIdx >= 0) {
      accounts[existingIdx].sessionString = sessionString;
      activeAccountId = accounts[existingIdx].id;
    } else {
      accounts.push({ id, phone, sessionString });
      activeAccountId = id;
    }
    saveAccounts();

    if (activeClient && activeClient !== client) {
      try {
        await activeClient.disconnect();
      } catch (_) {}
    }
    activeClient = client;
    pendingAuth = null;
    lastLog = `2FA ile hesap eklendi: ${phone}`;
    res.json({ ok: true });
  } catch (err) {
    lastLog = `2FA hatası: ${err.message}`;
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Sonsuz döngüde mesaj gönderimini başlat
app.post('/api/start', async (req, res) => {
  try {
    if (!activeClient || !activeAccountId) {
      return res.status(400).json({ ok: false, error: 'Önce bir hesap ekleyin veya seçin.' });
    }
    if (sending) {
      return res.status(400).json({ ok: false, error: 'Gönderim zaten çalışıyor.' });
    }

    const chatIdRaw = String(req.body.chatId || '').trim();
    const speedSec = Number(req.body.speedSec);
    const rawTable = String(req.body.messagesText || '');

    if (!chatIdRaw) {
      return res.status(400).json({ ok: false, error: 'Chat ID girin.' });
    }
    if (!Number.isFinite(speedSec) || speedSec <= 0) {
      return res.status(400).json({ ok: false, error: 'Geçerli bir hız (saniye) girin.' });
    }

    const lines = rawTable
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (lines.length === 0) {
      return res.status(400).json({ ok: false, error: 'En az 1 mesaj satırı girin.' });
    }

    stopRequested = false;
    sending = true;
    loopCount = 1;
    currentIndex = 0;
    totalMessages = lines.length;
    sentCount = 0;
    lastLog = `Sonsuz döngü başladı (Tur 1, ${lines.length} mesaj, ${speedSec}s)`;

    res.json({ ok: true, total: lines.length });

    const runStep = async (idx) => {
      if (stopRequested) {
        sending = false;
        lastLog = `Durduruldu (${sentCount} mesaj gönderildi, Tur ${loopCount})`;
        return;
      }

      // Liste sonuna gelince başa sar (sonsuz döngü)
      if (idx >= lines.length) {
        loopCount += 1;
        idx = 0;
      }

      currentIndex = idx + 1;
      const msgText = lines[idx];

      try {
        await activeClient.sendMessage(chatIdRaw, { message: msgText });
        sentCount += 1;
        lastLog = `[Tur ${loopCount} | ${idx + 1}/${lines.length}] Gönderildi: ${msgText}`;
      } catch (err) {
        lastLog = `[Tur ${loopCount} | ${idx + 1}/${lines.length}] Hata: ${err.message}`;
      }

      if (stopRequested) {
        sending = false;
        lastLog = `Durduruldu (${sentCount} mesaj gönderildi, Tur ${loopCount})`;
        return;
      }

      sendLoopTimer = setTimeout(() => runStep(idx + 1), speedSec * 1000);
    };

    runStep(0);
  } catch (err) {
    sending = false;
    lastLog = `Başlatma hatası: ${err.message}`;
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Durdur
app.post('/api/stop', (req, res) => {
  stopRequested = true;
  sending = false;
  if (sendLoopTimer) {
    clearTimeout(sendLoopTimer);
    sendLoopTimer = null;
  }
  lastLog = `Durduruldu (Toplam gönderilen: ${sentCount})`;
  res.json({ ok: true });
});

// Siyah HTML arayüz
app.get('/', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>TG Multi Panel</title>
<style>
  * {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  body {
    background: #09090b;
    color: #f4f4f5;
    min-height: 100vh;
    padding: 18px;
  }
  .wrap {
    max-width: 740px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .card {
    background: #111114;
    border: 1px solid #222228;
    border-radius: 10px;
    padding: 15px;
  }
  .title {
    font-size: 15px;
    font-weight: 600;
    margin-bottom: 10px;
    color: #ffffff;
  }
  .meta {
    font-size: 12px;
    color: #a1a1aa;
    margin-bottom: 10px;
  }
  .row {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    margin-bottom: 10px;
  }
  .row:last-child {
    margin-bottom: 0;
  }
  input, select, textarea {
    background: #09090b;
    color: #f4f4f5;
    border: 1px solid #2a2a32;
    border-radius: 8px;
    padding: 10px 12px;
    font-size: 14px;
    outline: none;
  }
  input:focus, select:focus, textarea:focus {
    border-color: #52525b;
  }
  input, select {
    flex: 1;
    min-width: 150px;
  }
  textarea {
    width: 100%;
    min-height: 190px;
    resize: vertical;
    line-height: 1.5;
    white-space: pre;
    overflow-x: auto;
  }
  button {
    border: none;
    border-radius: 8px;
    padding: 10px 15px;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    color: #ffffff;
    background: #27272a;
  }
  button:hover {
    filter: brightness(1.08);
  }
  .btn-start {
    background: #16a34a;
  }
  .btn-stop {
    background: #dc2626;
  }
  .btn-del {
    background: #3f1518;
    color: #fca5a5;
    border: 1px solid #7f1d1d;
  }
  .badge {
    display: inline-block;
    padding: 4px 10px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    background: #18181b;
    border: 1px solid #27272a;
    color: #d4d4d8;
  }
  .badge.ok {
    color: #4ade80;
    border-color: #14532d;
    background: #052e16;
  }
  .status-box {
    background: #09090b;
    border: 1px solid #222228;
    border-radius: 8px;
    padding: 10px 12px;
    font-size: 13px;
    color: #d4d4d8;
    margin-top: 10px;
    word-break: break-word;
  }
  .hidden {
    display: none;
  }
</style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="row" style="justify-content: space-between; align-items: center;">
        <div class="title" style="margin-bottom: 0;">Hesaplar</div>
        <span id="activeBadge" class="badge">Aktif Hesap Yok</span>
      </div>
      <div class="meta">API ID: ${API_ID} | API Hash: ${API_HASH}</div>

      <div class="row">
        <select id="accountSelect"></select>
        <button id="selectAccBtn" type="button">Seç</button>
        <button id="deleteAccBtn" class="btn-del" type="button">Sil</button>
      </div>

      <div class="row">
        <input id="phoneInput" type="text" placeholder="Yeni hesap numarası (+905xxxxxxxxx)" />
        <button id="sendCodeBtn" type="button">Kod Gönder</button>
      </div>

      <div id="codeBox" class="row hidden">
        <input id="codeInput" type="text" placeholder="Doğrulama kodu" />
        <button id="verifyCodeBtn" type="button">Kodu Onayla</button>
      </div>

      <div id="tfaBox" class="row hidden">
        <input id="tfaInput" type="password" placeholder="2FA şifresi" />
        <button id="verify2faBtn" type="button">2FA ile Giriş</button>
      </div>
    </div>

    <div class="card">
      <div class="title">Sonsuz Döngü Mesaj Paneli</div>

      <div class="row">
        <input id="chatIdInput" type="text" placeholder="Chat ID (ör: -1001234567890 veya @kanal)" />
        <input id="speedInput" type="number" step="0.1" min="0.1" placeholder="Hız (sn)" style="max-width: 150px;" />
      </div>

      <div class="row">
        <textarea id="messagesArea" placeholder="Her satıra 1 mesaj (liste bitince başa döner):
Mesaj 1
Mesaj 2
Mesaj 3"></textarea>
      </div>

      <div class="row">
        <button id="startBtn" class="btn-start" type="button">Başlat</button>
        <button id="stopBtn" class="btn-stop" type="button">Durdur</button>
      </div>

      <div id="statusBox" class="status-box">Durum bekleniyor...</div>
    </div>
  </div>

<script>
  const $ = (id) => document.getElementById(id);
  let lastRenderedAccountsKey = '';

  async function api(url, body) {
    const res = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    return res.json();
  }

  async function refreshStatus() {
    try {
      const s = await api('/api/status');
      const sel = $('accountSelect');
      const key = JSON.stringify(s.accounts) + '|' + (s.activeAccountId || '');

      if (key !== lastRenderedAccountsKey) {
        lastRenderedAccountsKey = key;
        sel.innerHTML = '';
        if (!s.accounts || s.accounts.length === 0) {
          const opt = document.createElement('option');
          opt.value = '';
          opt.textContent = 'Kayıtlı hesap yok';
          sel.appendChild(opt);
        } else {
          for (const acc of s.accounts) {
            const opt = document.createElement('option');
            opt.value = acc.id;
            opt.textContent = acc.phone;
            if (acc.id === s.activeAccountId) opt.selected = true;
            sel.appendChild(opt);
          }
        }
      }

      const badge = $('activeBadge');
      if (s.loggedIn && s.activePhone) {
        badge.textContent = 'Aktif: ' + s.activePhone;
        badge.className = 'badge ok';
      } else {
        badge.textContent = 'Aktif Hesap Yok';
        badge.className = 'badge';
      }

      if (s.awaitingCode) $('codeBox').classList.remove('hidden');
      if (s.awaiting2FA) $('tfaBox').classList.remove('hidden');

      const mode = s.sending ? \`SONSUZ DÖNGÜ (Tur \${s.loopCount})\` : 'DURGUN';
      $('statusBox').textContent =
        \`[\${mode}] Gönderilen: \${s.sentCount} | Satır: \${s.currentIndex}/\${s.totalMessages} | \${s.lastLog}\`;
    } catch (_) {}
  }

  $('selectAccBtn').addEventListener('click', async () => {
    const id = $('accountSelect').value;
    if (!id) return;
    const r = await api('/api/select-account', { id });
    if (!r.ok) return alert(r.error);
    lastRenderedAccountsKey = '';
    refreshStatus();
  });

  $('deleteAccBtn').addEventListener('click', async () => {
    const id = $('accountSelect').value;
    if (!id) return;
    const r = await api('/api/delete-account', { id });
    if (!r.ok) return alert(r.error);
    lastRenderedAccountsKey = '';
    refreshStatus();
  });

  $('sendCodeBtn').addEventListener('click', async () => {
    const phone = $('phoneInput').value.trim();
    const r = await api('/api/add-send-code', { phone });
    if (!r.ok) return alert(r.error);
    $('codeBox').classList.remove('hidden');
    refreshStatus();
  });

  $('verifyCodeBtn').addEventListener('click', async () => {
    const code = $('codeInput').value.trim();
    const r = await api('/api/add-verify-code', { code });
    if (!r.ok) return alert(r.error);
    if (r.needs2FA) {
      $('tfaBox').classList.remove('hidden');
    } else {
      $('codeBox').classList.add('hidden');
      $('tfaBox').classList.add('hidden');
      $('phoneInput').value = '';
      $('codeInput').value = '';
    }
    lastRenderedAccountsKey = '';
    refreshStatus();
  });

  $('verify2faBtn').addEventListener('click', async () => {
    const password = $('tfaInput').value;
    const r = await api('/api/add-verify-2fa', { password });
    if (!r.ok) return alert(r.error);
    $('codeBox').classList.add('hidden');
    $('tfaBox').classList.add('hidden');
    $('phoneInput').value = '';
    $('codeInput').value = '';
    $('tfaInput').value = '';
    lastRenderedAccountsKey = '';
    refreshStatus();
  });

  $('startBtn').addEventListener('click', async () => {
    const chatId = $('chatIdInput').value.trim();
    const speedSec = parseFloat($('speedInput').value);
    const messagesText = $('messagesArea').value;
    const r = await api('/api/start', { chatId, speedSec, messagesText });
    if (!r.ok) return alert(r.error);
    refreshStatus();
  });

  $('stopBtn').addEventListener('click', async () => {
    await api('/api/stop', {});
    refreshStatus();
  });

  refreshStatus();
  setInterval(refreshStatus, 1000);
</script>
</body>
</html>`);
});

initOnStart().then(() => {
  app.listen(PORT, () => {
    console.log(`Sunucu çalışıyor: http://localhost:${PORT}`);
  });
});
