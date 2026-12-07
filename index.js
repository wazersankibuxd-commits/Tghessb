const express = require('express');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { Api } = require('telegram/tl');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json({ strict: false }));

const PORT = process.env.PORT || 3000;

// Fotoğraftaki sabit API bilgileri
const API_ID = 2040;
const API_HASH = 'b18441a1ff607e10a989891a5462e627';

const SESSION_FILE = path.join(__dirname, 'session.json');

// Aktif oturum ve gönderim durumu bellekte tutulur
let state = {
  sessionString: '',
  phone: '',
  loggedIn: false,
  pendingAuth: null, // { phone, phoneCodeHash, client }
  sending: false,
  currentIndex: 0,
  totalMessages: 0,
  sentCount: 0,
  lastLog: 'Hazır'
};

let activeClient = null;
let sendLoopTimer = null;
let stopRequested = false;

// Kalıcı oturumu yükle
function loadSession() {
  try {
    if (fs.existsSync(SESSION_FILE)) {
      const raw = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
      if (raw && raw.sessionString) {
        state.sessionString = raw.sessionString;
        state.phone = raw.phone || '';
      }
    }
  } catch (err) {
    console.error('Oturum okuma hatası:', err.message);
  }
}

// Kalıcı oturumu kaydet
function saveSession(sessionString, phone) {
  state.sessionString = sessionString || '';
  state.phone = phone || '';
  fs.writeFileSync(
    SESSION_FILE,
    JSON.stringify(
      {
        sessionString: state.sessionString,
        phone: state.phone
      },
      null,
      2
    ),
    'utf8'
  );
}

// Kayıtlı session varsa otomatik bağlan
async function initSavedClient() {
  loadSession();
  if (!state.sessionString) return;

  try {
    const client = new TelegramClient(
      new StringSession(state.sessionString),
      API_ID,
      API_HASH,
      { connectionRetries: 3 }
    );
    await client.connect();
    const isAuth = await client.isUserAuthorized();
    if (isAuth) {
      activeClient = client;
      state.loggedIn = true;
      state.lastLog = `Oturum aktif (${state.phone || 'Kayıtlı Hesap'})`;
    } else {
      state.loggedIn = false;
      state.lastLog = 'Kayıtlı oturum geçersiz, tekrar giriş yapın';
    }
  } catch (err) {
    state.loggedIn = false;
    state.lastLog = `Bağlantı hatası: ${err.message}`;
  }
}

// Durum bilgisi
app.get('/api/status', (req, res) => {
  res.json({
    loggedIn: state.loggedIn,
    phone: state.phone,
    awaitingCode: Boolean(state.pendingAuth && !state.pendingAuth.needs2FA),
    awaiting2FA: Boolean(state.pendingAuth && state.pendingAuth.needs2FA),
    sending: state.sending,
    currentIndex: state.currentIndex,
    totalMessages: state.totalMessages,
    sentCount: state.sentCount,
    lastLog: state.lastLog
  });
});

// 1. Adım: Numaraya doğrulama kodu gönder
app.post('/api/send-code', async (req, res) => {
  try {
    const phone = String(req.body.phone || '').trim();
    if (!phone) {
      return res.status(400).json({ ok: false, error: 'Telefon numarası gerekli.' });
    }

    // Varsa önceki yarım kalmış girişi kapat
    if (state.pendingAuth && state.pendingAuth.client) {
      try {
        await state.pendingAuth.client.disconnect();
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

    state.pendingAuth = {
      phone,
      phoneCodeHash: result.phoneCodeHash,
      client,
      needs2FA: false
    };
    state.lastLog = `Kod gönderildi: ${phone}`;

    res.json({ ok: true, message: 'Doğrulama kodu gönderildi.' });
  } catch (err) {
    state.lastLog = `Kod hatası: ${err.message}`;
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 2. Adım: Kodu doğrula (2FA gerekirse needs2FA: true döner)
app.post('/api/verify-code', async (req, res) => {
  try {
    if (!state.pendingAuth) {
      return res.status(400).json({ ok: false, error: 'Önce kod gönderin.' });
    }

    const code = String(req.body.code || '').trim();
    if (!code) {
      return res.status(400).json({ ok: false, error: 'Doğrulama kodu gerekli.' });
    }

    const { client, phone, phoneCodeHash } = state.pendingAuth;

    await client.invoke(
      new Api.auth.SignIn({
        phoneNumber: phone,
        phoneCodeHash,
        phoneCode: code
      })
    );

    const sessionString = client.session.save();
    saveSession(sessionString, phone);

    if (activeClient && activeClient !== client) {
      try {
        await activeClient.disconnect();
      } catch (_) {}
    }

    activeClient = client;
    state.pendingAuth = null;
    state.loggedIn = true;
    state.lastLog = `Giriş başarılı: ${phone}`;

    res.json({ ok: true, needs2FA: false, message: 'Giriş başarılı ve oturum kaydedildi.' });
  } catch (err) {
    if (err.errorMessage === 'SESSION_PASSWORD_NEEDED') {
      state.pendingAuth.needs2FA = true;
      state.lastLog = '2FA şifresi gerekli.';
      return res.json({ ok: true, needs2FA: true, message: '2FA şifrenizi girin.' });
    }
    state.lastLog = `Kod doğrulama hatası: ${err.message}`;
    res.status(400).json({ ok: false, error: err.message });
  }
});

// 3. Adım (Opsiyonel): 2FA şifresi ile girişi tamamla
app.post('/api/verify-2fa', async (req, res) => {
  try {
    if (!state.pendingAuth || !state.pendingAuth.client) {
      return res.status(400).json({ ok: false, error: 'Aktif 2FA oturumu bulunamadı.' });
    }

    const password = String(req.body.password || '');
    if (!password) {
      return res.status(400).json({ ok: false, error: '2FA şifresi gerekli.' });
    }

    const { client, phone } = state.pendingAuth;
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
    saveSession(sessionString, phone);

    if (activeClient && activeClient !== client) {
      try {
        await activeClient.disconnect();
      } catch (_) {}
    }

    activeClient = client;
    state.pendingAuth = null;
    state.loggedIn = true;
    state.lastLog = `2FA ile giriş başarılı: ${phone}`;

    res.json({ ok: true, message: '2FA doğrulandı ve oturum kaydedildi.' });
  } catch (err) {
    state.lastLog = `2FA hatası: ${err.message}`;
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Oturumu sıfırla
app.post('/api/logout', async (req, res) => {
  stopRequested = true;
  state.sending = false;
  if (sendLoopTimer) {
    clearTimeout(sendLoopTimer);
    sendLoopTimer = null;
  }
  if (activeClient) {
    try {
      await activeClient.disconnect();
    } catch (_) {}
    activeClient = null;
  }
  saveSession('', '');
  state.loggedIn = false;
  state.pendingAuth = null;
  state.lastLog = 'Oturum kapatıldı.';
  res.json({ ok: true });
});

// Mesaj gönderimini başlat (her satır 1 mesaj)
app.post('/api/start', async (req, res) => {
  try {
    if (!state.loggedIn || !activeClient) {
      return res.status(400).json({ ok: false, error: 'Önce Telegram hesabı ile giriş yapın.' });
    }
    if (state.sending) {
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

    // Her satır 1 mesaj olacak şekilde ayır (boş satırları atla)
    const lines = rawTable
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (lines.length === 0) {
      return res.status(400).json({ ok: false, error: 'En az 1 mesaj satırı girin.' });
    }

    // Sayısal chat ID ise Number'a veya BigInt'e çevir, kullanıcı adı/link ise string kalsın
    const targetPeer = /^-?\d+$/.test(chatIdRaw) ? chatIdRaw : chatIdRaw;

    stopRequested = false;
    state.sending = true;
    state.currentIndex = 0;
    state.totalMessages = lines.length;
    state.sentCount = 0;
    state.lastLog = `Gönderim başladı (${lines.length} mesaj, ${speedSec}s aralık)`;

    res.json({ ok: true, total: lines.length });

    const runStep = async (idx) => {
      if (stopRequested || idx >= lines.length) {
        state.sending = false;
        state.currentIndex = idx;
        state.lastLog = stopRequested
          ? `Durduruldu (${state.sentCount}/${lines.length} gönderildi)`
          : `Tamamlandı (${state.sentCount}/${lines.length} gönderildi)`;
        return;
      }

      state.currentIndex = idx + 1;
      const msgText = lines[idx];

      try {
        await activeClient.sendMessage(targetPeer, { message: msgText });
        state.sentCount += 1;
        state.lastLog = `[${idx + 1}/${lines.length}] Gönderildi: ${msgText}`;
      } catch (err) {
        state.lastLog = `[${idx + 1}/${lines.length}] Hata: ${err.message}`;
      }

      if (stopRequested || idx + 1 >= lines.length) {
        state.sending = false;
        state.lastLog = stopRequested
          ? `Durduruldu (${state.sentCount}/${lines.length} gönderildi)`
          : `Tamamlandı (${state.sentCount}/${lines.length} gönderildi)`;
        return;
      }

      sendLoopTimer = setTimeout(() => runStep(idx + 1), speedSec * 1000);
    };

    runStep(0);
  } catch (err) {
    state.sending = false;
    state.lastLog = `Başlatma hatası: ${err.message}`;
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Mesaj gönderimini durdur
app.post('/api/stop', (req, res) => {
  stopRequested = true;
  state.sending = false;
  if (sendLoopTimer) {
    clearTimeout(sendLoopTimer);
    sendLoopTimer = null;
  }
  state.lastLog = `Durduruldu (${state.sentCount}/${state.totalMessages} gönderildi)`;
  res.json({ ok: true });
});

// Tek sayfa siyah HTML arayüzü
app.get('/', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>TG Panel</title>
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
    padding: 20px;
  }
  .wrap {
    max-width: 720px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .card {
    background: #111114;
    border: 1px solid #222228;
    border-radius: 10px;
    padding: 16px;
  }
  .title {
    font-size: 16px;
    font-weight: 600;
    margin-bottom: 12px;
    color: #ffffff;
  }
  .meta {
    font-size: 12px;
    color: #a1a1aa;
    margin-bottom: 12px;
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
  input, textarea {
    background: #09090b;
    color: #f4f4f5;
    border: 1px solid #2a2a32;
    border-radius: 8px;
    padding: 10px 12px;
    font-size: 14px;
    outline: none;
  }
  input:focus, textarea:focus {
    border-color: #52525b;
  }
  input {
    flex: 1;
    min-width: 160px;
  }
  textarea {
    width: 100%;
    min-height: 200px;
    resize: vertical;
    line-height: 1.5;
    white-space: pre;
    overflow-x: auto;
  }
  button {
    border: none;
    border-radius: 8px;
    padding: 10px 16px;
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
    color: #ffffff;
  }
  .btn-stop {
    background: #dc2626;
    color: #ffffff;
  }
  .btn-muted {
    background: #27272a;
    color: #e4e4e7;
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
        <div class="title" style="margin-bottom: 0;">Telegram Hesap Girişi</div>
        <span id="loginBadge" class="badge">Oturum Yok</span>
      </div>
      <div class="meta">API ID: ${API_ID} | API Hash: ${API_HASH}</div>

      <div id="loginForm">
        <div class="row">
          <input id="phoneInput" type="text" placeholder="+905xxxxxxxxx" />
          <button id="sendCodeBtn" type="button">Kod Gönder</button>
        </div>

        <div id="codeBox" class="row hidden">
          <input id="codeInput" type="text" placeholder="Gelen doğrulama kodu" />
          <button id="verifyCodeBtn" type="button">Kodu Onayla</button>
        </div>

        <div id="tfaBox" class="row hidden">
          <input id="tfaInput" type="password" placeholder="2FA şifresi" />
          <button id="verify2faBtn" type="button">2FA ile Giriş</button>
        </div>
      </div>

      <div id="loggedInBox" class="row hidden" style="justify-content: space-between; align-items: center;">
        <span id="activePhoneText" style="font-size: 14px; color: #e4e4e7;"></span>
        <button id="logoutBtn" class="btn-muted" type="button">Çıkış Yap</button>
      </div>
    </div>

    <div class="card">
      <div class="title">Mesaj Gönderim Paneli</div>

      <div class="row">
        <input id="chatIdInput" type="text" placeholder="Chat ID (ör: -1001234567890 veya @kanal)" />
        <input id="speedInput" type="number" step="0.1" min="0.1" placeholder="Hız (saniye, ör: 2)" style="max-width: 180px;" />
      </div>

      <div class="row">
        <textarea id="messagesArea" placeholder="Her satıra 1 mesaj yazın:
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
      const badge = $('loginBadge');

      if (s.loggedIn) {
        badge.textContent = 'Kalıcı Oturum Aktif';
        badge.className = 'badge ok';
        $('loginForm').classList.add('hidden');
        $('loggedInBox').classList.remove('hidden');
        $('activePhoneText').textContent = 'Bağlı Numara: ' + (s.phone || 'Kayıtlı Hesap');
      } else {
        badge.textContent = 'Oturum Yok';
        badge.className = 'badge';
        $('loginForm').classList.remove('hidden');
        $('loggedInBox').classList.add('hidden');

        if (s.awaitingCode) $('codeBox').classList.remove('hidden');
        if (s.awaiting2FA) $('tfaBox').classList.remove('hidden');
      }

      const modeText = s.sending ? 'ÇALIŞIYOR' : 'DURGUN';
      $('statusBox').textContent =
        \`[\${modeText}] İlerleme: \${s.sentCount}/\${s.totalMessages} | \${s.lastLog}\`;
    } catch (_) {}
  }

  $('sendCodeBtn').addEventListener('click', async () => {
    const phone = $('phoneInput').value.trim();
    const r = await api('/api/send-code', { phone });
    if (!r.ok) return alert(r.error);
    $('codeBox').classList.remove('hidden');
    refreshStatus();
  });

  $('verifyCodeBtn').addEventListener('click', async () => {
    const code = $('codeInput').value.trim();
    const r = await api('/api/verify-code', { code });
    if (!r.ok) return alert(r.error);
    if (r.needs2FA) {
      $('tfaBox').classList.remove('hidden');
    }
    refreshStatus();
  });

  $('verify2faBtn').addEventListener('click', async () => {
    const password = $('tfaInput').value;
    const r = await api('/api/verify-2fa', { password });
    if (!r.ok) return alert(r.error);
    refreshStatus();
  });

  $('logoutBtn').addEventListener('click', async () => {
    await api('/api/logout', {});
    $('codeBox').classList.add('hidden');
    $('tfaBox').classList.add('hidden');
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

initSavedClient().then(() => {
  app.listen(PORT, () => {
    console.log(`Sunucu çalışıyor: http://localhost:${PORT}`);
  });
});
