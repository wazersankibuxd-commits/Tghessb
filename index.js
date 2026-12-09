const express = require('express');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { Api } = require('telegram/tl');
const multer = require('multer');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json({ strict: false, limit: '25mb' }));

const PORT = process.env.PORT || 3000;

// Sabit API bilgileri
const API_ID = 2040;
const API_HASH = 'b18441a1ff607e10a989891a5462e627';

const ACCOUNTS_FILE = path.join(__dirname, 'accounts.json');
const UPLOADS_DIR = path.join(__dirname, 'uploads');

if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// Yakalanmayan hatalarda sunucunun komple kapanmasını engelle
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException yakalandı, süreç ayakta]:', err && err.message ? err.message : err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection yakalandı, süreç ayakta]:', reason && reason.message ? reason.message : reason);
});

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '') || '.jpg';
    const safeName = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`;
    cb(null, safeName);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 20 * 1024 * 1024 }
});

app.use('/uploads', express.static(UPLOADS_DIR));

let accounts = [];
const clients = new Map();
const reconnectLocks = new Map();
let pendingAuth = null;

// jobId -> görev nesnesi
const jobs = new Map();

function loadAccounts() {
  try {
    if (fs.existsSync(ACCOUNTS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
      if (parsed && Array.isArray(parsed.accounts)) {
        accounts = parsed.accounts;
      }
    }
  } catch (err) {
    console.error('Hesaplar yüklenemedi:', err.message);
  }
}

function saveAccounts() {
  fs.writeFileSync(
    ACCOUNTS_FILE,
    JSON.stringify({ accounts }, null, 2),
    'utf8'
  );
}

// Bağlantı kopmuşsa veya hiç kurulmamışsa kilitli şekilde yeniden bağla
async function ensureAccountClient(accountId, forceReconnect = false) {
  const acc = accounts.find((a) => a.id === accountId);
  if (!acc || !acc.sessionString) return null;

  if (reconnectLocks.get(accountId)) {
    return reconnectLocks.get(accountId);
  }

  const task = (async () => {
    try {
      let client = clients.get(accountId);

      if (forceReconnect && client) {
        try {
          await client.disconnect();
        } catch (_) {}
        clients.delete(accountId);
        client = null;
      }

      if (!client) {
        client = new TelegramClient(
          new StringSession(acc.sessionString),
          API_ID,
          API_HASH,
          {
            connectionRetries: 10,
            retryDelay: 1500,
            autoReconnect: true
          }
        );
        clients.set(accountId, client);
      }

      if (!client.connected) {
        await client.connect();
      }

      const ok = await client.isUserAuthorized();
      if (!ok) {
        return null;
      }

      return client;
    } catch (err) {
      console.error(`Hesap bağlantı hatası (${acc.phone}):`, err.message);
      return null;
    } finally {
      reconnectLocks.delete(accountId);
    }
  })();

  reconnectLocks.set(accountId, task);
  return task;
}

async function initAllAccounts() {
  loadAccounts();
  for (const acc of accounts) {
    await ensureAccountClient(acc.id);
  }
}

function stopJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) return;
  job.stopRequested = true;
  job.sending = false;
  if (job.timer) {
    clearTimeout(job.timer);
    job.timer = null;
  }
  job.lastLog = `Kullanıcı tarafından durduruldu (Gönderilen: ${job.sentCount})`;
}

// Telegram FloodWait süresini (saniye) çek
function extractFloodWaitSeconds(err) {
  const msg = String((err && (err.errorMessage || err.message)) || '');
  const m = msg.match(/FLOOD_WAIT_(\d+)/i) || msg.match(/wait of (\d+) seconds/i);
  if (m && m[1]) {
    return Math.max(1, parseInt(m[1], 10));
  }
  return 0;
}

app.post('/api/upload-photo', upload.single('photo'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ ok: false, error: 'Fotoğraf seçilmedi.' });
  }
  res.json({
    ok: true,
    filename: req.file.filename,
    photoUrl: `/uploads/${req.file.filename}`
  });
});

app.get('/api/status', (req, res) => {
  const accountList = accounts.map((a) => ({
    id: a.id,
    phone: a.phone,
    connected: Boolean(clients.get(a.id)?.connected)
  }));

  const jobList = Array.from(jobs.values()).map((j) => ({
    id: j.id,
    accountId: j.accountId,
    phone: j.phone,
    chatId: j.chatId,
    speedSec: j.speedSec,
    hasPhoto: Boolean(j.photoPath),
    photoUrl: j.photoUrl || '',
    sending: j.sending,
    loopCount: j.loopCount,
    currentIndex: j.currentIndex,
    totalMessages: j.lines.length,
    sentCount: j.sentCount,
    lastLog: j.lastLog
  }));

  res.json({
    accounts: accountList,
    awaitingCode: Boolean(pendingAuth && !pendingAuth.needs2FA),
    awaiting2FA: Boolean(pendingAuth && pendingAuth.needs2FA),
    jobs: jobList
  });
});

app.post('/api/delete-account', async (req, res) => {
  const id = String(req.body.id || '');

  for (const [jid, job] of jobs.entries()) {
    if (job.accountId === id) {
      stopJob(jid);
      jobs.delete(jid);
    }
  }

  const cli = clients.get(id);
  if (cli) {
    try {
      await cli.disconnect();
    } catch (_) {}
    clients.delete(id);
  }

  accounts = accounts.filter((a) => a.id !== id);
  saveAccounts();
  res.json({ ok: true });
});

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
      connectionRetries: 5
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
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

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
    let finalId = id;
    const existingIdx = accounts.findIndex((a) => a.phone === phone);
    if (existingIdx >= 0) {
      finalId = accounts[existingIdx].id;
      accounts[existingIdx].sessionString = sessionString;
    } else {
      accounts.push({ id: finalId, phone, sessionString });
    }
    saveAccounts();

    clients.set(finalId, client);
    pendingAuth = null;
    res.json({ ok: true, needs2FA: false });
  } catch (err) {
    if (err.errorMessage === 'SESSION_PASSWORD_NEEDED') {
      pendingAuth.needs2FA = true;
      return res.json({ ok: true, needs2FA: true });
    }
    res.status(400).json({ ok: false, error: err.message });
  }
});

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
    let finalId = id;
    const existingIdx = accounts.findIndex((a) => a.phone === phone);
    if (existingIdx >= 0) {
      finalId = accounts[existingIdx].id;
      accounts[existingIdx].sessionString = sessionString;
    } else {
      accounts.push({ id: finalId, phone, sessionString });
    }
    saveAccounts();

    clients.set(finalId, client);
    pendingAuth = null;
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Hata alsa veya bağlantı kopsa bile döngüyü öldürmeyen dayanıklı gönderim motoru
app.post('/api/job/start', async (req, res) => {
  try {
    const jobId = String(req.body.jobId || '').trim() || `job_${Date.now()}`;
    const accountId = String(req.body.accountId || '').trim();
    const chatIdRaw = String(req.body.chatId || '').trim();
    const speedSec = Number(req.body.speedSec);
    const rawTable = String(req.body.messagesText || '');
    const photoFilename = String(req.body.photoFilename || '').trim();

    if (!accountId) {
      return res.status(400).json({ ok: false, error: 'Bu görev için bir hesap seçin.' });
    }
    const acc = accounts.find((a) => a.id === accountId);
    if (!acc) {
      return res.status(400).json({ ok: false, error: 'Seçilen hesap bulunamadı.' });
    }

    const initialClient = await ensureAccountClient(accountId);
    if (!initialClient) {
      return res.status(400).json({ ok: false, error: `${acc.phone} hesabına bağlanılamadı.` });
    }

    if (!chatIdRaw) {
      return res.status(400).json({ ok: false, error: 'Chat ID veya @kullaniciadi girin.' });
    }
    if (!Number.isFinite(speedSec) || speedSec <= 0) {
      return res.status(400).json({ ok: false, error: 'Geçerli bir hız (saniye) girin.' });
    }

    let photoPath = '';
    let photoUrl = '';
    if (photoFilename) {
      const safeBase = path.basename(photoFilename);
      const candidate = path.join(UPLOADS_DIR, safeBase);
      if (fs.existsSync(candidate)) {
        photoPath = candidate;
        photoUrl = `/uploads/${safeBase}`;
      }
    }

    const lines = rawTable
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (!photoPath && lines.length === 0) {
      return res.status(400).json({ ok: false, error: 'En az 1 mesaj satırı girin veya fotoğraf seçin.' });
    }

    const effectiveLines = lines.length > 0 ? lines : [''];

    if (jobs.has(jobId)) {
      stopJob(jobId);
    }

    const job = {
      id: jobId,
      accountId,
      phone: acc.phone,
      chatId: chatIdRaw,
      speedSec,
      lines: effectiveLines,
      photoPath,
      photoUrl,
      sending: true,
      stopRequested: false,
      timer: null,
      loopCount: 1,
      currentIndex: 0,
      sentCount: 0,
      lastLog: `Başladı (${acc.phone} -> ${chatIdRaw}, ${speedSec}s)`
    };

    jobs.set(jobId, job);
    res.json({ ok: true, jobId });

    const scheduleNext = (nextIdx, delaySec) => {
      if (job.stopRequested) {
        job.sending = false;
        return;
      }
      if (job.timer) {
        clearTimeout(job.timer);
      }
      job.timer = setTimeout(() => {
        runStep(nextIdx).catch((e) => {
          console.error('runStep beklenmeyen hata:', e && e.message ? e.message : e);
          if (!job.stopRequested) {
            scheduleNext(nextIdx, Math.max(2, job.speedSec));
          }
        });
      }, Math.max(0.1, delaySec) * 1000);
    };

    const runStep = async (idx) => {
      if (job.stopRequested) {
        job.sending = false;
        return;
      }

      if (idx >= job.lines.length) {
        job.loopCount += 1;
        idx = 0;
      }

      job.currentIndex = idx + 1;
      const captionOrText = job.lines[idx];
      let nextDelay = job.speedSec;
      let nextIndex = idx + 1;

      try {
        let client = await ensureAccountClient(job.accountId, false);
        if (!client) {
          client = await ensureAccountClient(job.accountId, true);
        }
        if (!client) {
          throw new Error('Telegram bağlantısı kurulamadı, yeniden denenecek');
        }

        if (job.photoPath && fs.existsSync(job.photoPath)) {
          await client.sendFile(job.chatId, {
            file: job.photoPath,
            caption: captionOrText || undefined
          });
          job.sentCount += 1;
          job.lastLog = `[Tur ${job.loopCount} | ${idx + 1}/${job.lines.length}] Fotoğraf${captionOrText ? ' + Metin' : ''} gönderildi${captionOrText ? ': ' + captionOrText : ''}`;
        } else {
          await client.sendMessage(job.chatId, { message: captionOrText });
          job.sentCount += 1;
          job.lastLog = `[Tur ${job.loopCount} | ${idx + 1}/${job.lines.length}] Gönderildi: ${captionOrText}`;
        }
      } catch (err) {
        const errMsg = (err && (err.errorMessage || err.message)) || String(err);
        const floodSec = extractFloodWaitSeconds(err);

        if (floodSec > 0) {
          // FloodWait gelirse durmak yerine bekle ve aynı satırı tekrar dene
          nextDelay = floodSec + 2;
          nextIndex = idx;
          job.lastLog = `[Tur ${job.loopCount} | ${idx + 1}/${job.lines.length}] Telegram hız sınırı (${floodSec}sn bekleme), durmadı devam edecek`;
        } else {
          // Bağlantı/socket hatasıysa client'ı tazeleyip döngüyü sürdür
          await ensureAccountClient(job.accountId, true);
          nextDelay = Math.max(2, job.speedSec);
          job.lastLog = `[Tur ${job.loopCount} | ${idx + 1}/${job.lines.length}] Hata (döngü durmadı): ${errMsg}`;
        }
      }

      if (!job.stopRequested) {
        job.sending = true;
        scheduleNext(nextIndex, nextDelay);
      } else {
        job.sending = false;
      }
    };

    runStep(0);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/job/stop', (req, res) => {
  const jobId = String(req.body.jobId || '');
  stopJob(jobId);
  res.json({ ok: true });
});

app.post('/api/job/remove', (req, res) => {
  const jobId = String(req.body.jobId || '');
  stopJob(jobId);
  jobs.delete(jobId);
  res.json({ ok: true });
});

// Gelişmiş Siyah Modern HTML Arayüz
app.get('/', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>TG Multi-Account & Media Panel</title>
<style>
  :root {
    --bg: #070709;
    --panel: #101014;
    --card: #14141a;
    --border: #24242e;
    --border-focus: #3f3f50;
    --text: #f4f4f6;
    --muted: #9898a6;
    --green: #16a34a;
    --green-hover: #15803d;
    --red: #dc2626;
    --red-hover: #b91c1c;
    --blue: #2563eb;
    --blue-hover: #1d4ed8;
  }
  * {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  body {
    background: var(--bg);
    color: var(--text);
    min-height: 100vh;
    padding: 18px;
  }
  .container {
    max-width: 960px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 10px;
    padding: 16px 20px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 12px;
  }
  .header h1 {
    font-size: 18px;
    font-weight: 700;
    letter-spacing: -0.2px;
  }
  .api-pill {
    font-size: 12px;
    color: var(--muted);
    background: #0a0a0d;
    border: 1px solid var(--border);
    padding: 6px 12px;
    border-radius: 999px;
  }
  .section {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 18px;
  }
  .section-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    margin-bottom: 14px;
  }
  .section-title {
    font-size: 15px;
    font-weight: 600;
  }
  .acc-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 14px;
  }
  .acc-chip {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    background: var(--card);
    border: 1px solid var(--border);
    padding: 7px 12px;
    border-radius: 999px;
    font-size: 13px;
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: #4ade80;
    box-shadow: 0 0 8px rgba(74, 222, 128, 0.6);
  }
  .dot.off {
    background: #f87171;
    box-shadow: none;
  }
  .chip-del {
    background: transparent;
    border: none;
    color: #fca5a5;
    cursor: pointer;
    font-size: 14px;
    font-weight: 700;
    padding: 0 2px;
  }
  .row {
    display: flex;
    gap: 10px;
    flex-wrap: wrap;
    margin-bottom: 10px;
  }
  .row:last-child {
    margin-bottom: 0;
  }
  input, select, textarea {
    background: #09090c;
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 9px;
    padding: 10px 12px;
    font-size: 14px;
    outline: none;
    transition: border-color 0.15s;
  }
  input:focus, select:focus, textarea:focus {
    border-color: var(--border-focus);
  }
  input, select {
    flex: 1;
    min-width: 150px;
  }
  textarea {
    width: 100%;
    min-height: 135px;
    resize: vertical;
    line-height: 1.5;
    white-space: pre;
    overflow-x: auto;
  }
  button {
    border: none;
    border-radius: 9px;
    padding: 10px 16px;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    color: #fff;
    background: #272730;
    transition: background 0.15s, transform 0.05s;
  }
  button:active {
    transform: translateY(1px);
  }
  .btn-blue { background: var(--blue); }
  .btn-blue:hover { background: var(--blue-hover); }
  .btn-start { background: var(--green); }
  .btn-start:hover { background: var(--green-hover); }
  .btn-stop { background: var(--red); }
  .btn-stop:hover { background: var(--red-hover); }
  .btn-ghost {
    background: #1c1c24;
    border: 1px solid var(--border);
    color: #d4d4dc;
  }
  .slots-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(400px, 1fr));
    gap: 14px;
  }
  @media (max-width: 500px) {
    .slots-grid {
      grid-template-columns: 1fr;
    }
  }
  .slot-card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 15px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .slot-card.running {
    border-color: #1d4ed8;
    box-shadow: 0 0 0 1px rgba(37, 99, 235, 0.25);
  }
  .slot-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    background: #1b1b22;
    border: 1px solid var(--border);
    color: var(--muted);
  }
  .badge.live {
    background: #0c1e3a;
    border-color: #1e40af;
    color: #60a5fa;
  }
  .photo-box {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    background: #0a0a0e;
    border: 1px dashed #2e2e3a;
    border-radius: 9px;
    padding: 9px 12px;
  }
  .photo-preview {
    width: 48px;
    height: 48px;
    object-fit: cover;
    border-radius: 7px;
    border: 1px solid var(--border);
  }
  .photo-label {
    font-size: 13px;
    color: var(--muted);
    flex: 1;
  }
  .log-box {
    background: #09090c;
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 9px 11px;
    font-size: 12.5px;
    color: #d4d4dc;
    word-break: break-word;
  }
  .hidden { display: none !important; }
</style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>Telegram Çoklu Hesap & Medya Gönderim Paneli</h1>
      <div class="api-pill">API ID: ${API_ID} &bull; Hash: ${API_HASH.slice(0, 8)}...</div>
    </div>

    <div class="section">
      <div class="section-head">
        <div class="section-title">Bağlı Hesaplar (Hepsi Aynı Anda Aktif Kalır)</div>
      </div>

      <div id="accountsChips" class="acc-chips"></div>

      <div class="row">
        <input id="phoneInput" type="text" placeholder="Yeni hesap numarası (+905xxxxxxxxx)" />
        <button id="sendCodeBtn" class="btn-blue" type="button">Kod Gönder</button>
      </div>

      <div id="codeBox" class="row hidden">
        <input id="codeInput" type="text" placeholder="Telegram doğrulama kodu" />
        <button id="verifyCodeBtn" class="btn-start" type="button">Kodu Onayla</button>
      </div>

      <div id="tfaBox" class="row hidden">
        <input id="tfaInput" type="password" placeholder="2FA (İki Adımlı Doğrulama) şifresi" />
        <button id="verify2faBtn" class="btn-start" type="button">2FA ile Giriş</button>
      </div>
    </div>

    <div class="section">
      <div class="section-head">
        <div>
          <div class="section-title">Eşzamanlı Gönderim Görevleri</div>
          <div style="font-size: 12px; color: var(--muted); margin-top: 3px;">
            Sadece sen "Durdur" diyene kadar çalışır. Hata veya FloodWait gelirse döngüyü kesmeden otomatik toparlar.
          </div>
        </div>
        <button id="addSlotBtn" class="btn-blue" type="button">+ Yeni Görev Kutusu Ekle</button>
      </div>

      <div id="slotsGrid" class="slots-grid"></div>
    </div>
  </div>

<script>
  const $ = (id) => document.getElementById(id);
  let cachedAccounts = [];
  let lastAccountsSig = '';
  let slotSeq = 0;

  async function api(url, body) {
    const res = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    return res.json();
  }

  function populateAccountSelect(selectEl, preserveValue) {
    const currentVal = preserveValue !== undefined ? preserveValue : selectEl.value;
    selectEl.innerHTML = '';
    if (!cachedAccounts.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'Önce yukarıdan hesap ekleyin';
      selectEl.appendChild(opt);
      return;
    }
    for (const acc of cachedAccounts) {
      const opt = document.createElement('option');
      opt.value = acc.id;
      opt.textContent = acc.phone + (acc.connected ? ' (Aktif)' : ' (Bağlanıyor)');
      selectEl.appendChild(opt);
    }
    if (currentVal && cachedAccounts.some((a) => a.id === currentVal)) {
      selectEl.value = currentVal;
    }
  }

  function createSlotCard(presetJobId = null) {
    slotSeq += 1;
    const jobId = presetJobId || ('job_' + Date.now().toString(36) + '_' + slotSeq);

    const card = document.createElement('div');
    card.className = 'slot-card';
    card.dataset.jobId = jobId;
    card.dataset.photoFilename = '';

    card.innerHTML = \`
      <div class="slot-top">
        <span class="badge" data-role="badge">DURGUN</span>
        <button type="button" class="btn-ghost" style="padding: 5px 10px; font-size: 12px;" data-role="remove">Kutuyu Sil</button>
      </div>

      <div class="row">
        <select data-role="accountSelect" title="Bu görevde kullanılacak hesap"></select>
      </div>

      <div class="row">
        <input type="text" data-role="chatId" placeholder="Chat ID / Grup (@grupadi veya -100...)" />
        <input type="number" step="0.1" min="0.2" data-role="speed" value="2" placeholder="Hız (sn)" style="max-width: 115px;" />
      </div>

      <div class="photo-box">
        <img class="photo-preview hidden" data-role="preview" alt="Önizleme" />
        <div class="photo-label" data-role="photoLabel">Fotoğraf seçilmedi (İsteğe bağlı)</div>
        <input type="file" accept="image/*" class="hidden" data-role="fileInput" />
        <button type="button" class="btn-ghost" style="padding: 7px 11px; font-size: 12.5px;" data-role="pickPhoto">Fotoğraf Seç</button>
        <button type="button" class="btn-ghost hidden" style="padding: 7px 10px; font-size: 12.5px; color: #fca5a5;" data-role="clearPhoto">Kaldır</button>
      </div>

      <div class="row">
        <textarea data-role="messages" placeholder="Her satıra 1 mesaj (Fotoğraf seçiliyse fotoğrafın altına açıklama olarak yazılır, liste bitince başa döner):&#10;Satır 1 mesaj&#10;Satır 2 mesaj"></textarea>
      </div>

      <div class="row">
        <button type="button" class="btn-start" style="flex: 1;" data-role="start">Başlat</button>
        <button type="button" class="btn-stop" style="flex: 1;" data-role="stop">Durdur</button>
      </div>

      <div class="log-box" data-role="log">Hazır</div>
    \`;

    const accSel = card.querySelector('[data-role="accountSelect"]');
    populateAccountSelect(accSel);
    if (cachedAccounts.length >= slotSeq) {
      accSel.value = cachedAccounts[slotSeq - 1].id;
    }

    const fileInput = card.querySelector('[data-role="fileInput"]');
    const pickBtn = card.querySelector('[data-role="pickPhoto"]');
    const clearBtn = card.querySelector('[data-role="clearPhoto"]');
    const previewImg = card.querySelector('[data-role="preview"]');
    const photoLabel = card.querySelector('[data-role="photoLabel"]');

    pickBtn.addEventListener('click', () => fileInput.click());

    fileInput.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      photoLabel.textContent = 'Yükleniyor...';
      const fd = new FormData();
      fd.append('photo', file);
      try {
        const res = await fetch('/api/upload-photo', { method: 'POST', body: fd });
        const data = await res.json();
        if (!data.ok) {
          photoLabel.textContent = 'Yükleme hatası';
          return alert(data.error);
        }
        card.dataset.photoFilename = data.filename;
        previewImg.src = data.photoUrl;
        previewImg.classList.remove('hidden');
        clearBtn.classList.remove('hidden');
        photoLabel.textContent = file.name;
      } catch (e) {
        photoLabel.textContent = 'Yükleme hatası';
      }
    });

    clearBtn.addEventListener('click', () => {
      card.dataset.photoFilename = '';
      fileInput.value = '';
      previewImg.src = '';
      previewImg.classList.add('hidden');
      clearBtn.classList.add('hidden');
      photoLabel.textContent = 'Fotoğraf seçilmedi (İsteğe bağlı)';
    });

    card.querySelector('[data-role="start"]').addEventListener('click', async () => {
      const accountId = accSel.value;
      const chatId = card.querySelector('[data-role="chatId"]').value.trim();
      const speedSec = parseFloat(card.querySelector('[data-role="speed"]').value);
      const messagesText = card.querySelector('[data-role="messages"]').value;
      const photoFilename = card.dataset.photoFilename || '';

      const r = await api('/api/job/start', {
        jobId,
        accountId,
        chatId,
        speedSec,
        messagesText,
        photoFilename
      });
      if (!r.ok) return alert(r.error);
      refreshStatus();
    });

    card.querySelector('[data-role="stop"]').addEventListener('click', async () => {
      await api('/api/job/stop', { jobId });
      refreshStatus();
    });

    card.querySelector('[data-role="remove"]').addEventListener('click', async () => {
      await api('/api/job/remove', { jobId });
      card.remove();
    });

    $('slotsGrid').appendChild(card);
    return card;
  }

  async function refreshStatus() {
    try {
      const s = await api('/api/status');
      cachedAccounts = s.accounts || [];
      const sig = JSON.stringify(cachedAccounts);

      if (sig !== lastAccountsSig) {
        lastAccountsSig = sig;
        const chipsBox = $('accountsChips');
        chipsBox.innerHTML = '';

        if (!cachedAccounts.length) {
          chipsBox.innerHTML = '<span style="font-size: 13px; color: var(--muted);">Henüz bağlı hesap yok.</span>';
        } else {
          for (const acc of cachedAccounts) {
            const chip = document.createElement('div');
            chip.className = 'acc-chip';
            chip.innerHTML = \`
              <span class="dot \${acc.connected ? '' : 'off'}"></span>
              <span>\${acc.phone}</span>
              <button type="button" class="chip-del" title="Hesabı Sil">&times;</button>
            \`;
            chip.querySelector('.chip-del').addEventListener('click', async () => {
              await api('/api/delete-account', { id: acc.id });
              lastAccountsSig = '';
              refreshStatus();
            });
            chipsBox.appendChild(chip);
          }
        }

        document.querySelectorAll('[data-role="accountSelect"]').forEach((sel) => {
          populateAccountSelect(sel);
        });
      }

      if (s.awaitingCode) $('codeBox').classList.remove('hidden');
      if (s.awaiting2FA) $('tfaBox').classList.remove('hidden');

      const jobMap = new Map((s.jobs || []).map((j) => [j.id, j]));
      document.querySelectorAll('.slot-card').forEach((card) => {
        const jid = card.dataset.jobId;
        const j = jobMap.get(jid);
        const badge = card.querySelector('[data-role="badge"]');
        const logEl = card.querySelector('[data-role="log"]');

        if (j && j.sending) {
          card.classList.add('running');
          badge.textContent = \`ÇALIŞIYOR • \${j.phone} (Tur \${j.loopCount})\`;
          badge.className = 'badge live';
          logEl.textContent = \`Gönderilen: \${j.sentCount} | Satır: \${j.currentIndex}/\${j.totalMessages} | \${j.lastLog}\`;
        } else if (j) {
          card.classList.remove('running');
          badge.textContent = 'DURGUN';
          badge.className = 'badge';
          logEl.textContent = \`Gönderilen: \${j.sentCount} | \${j.lastLog}\`;
        }
      });
    } catch (_) {}
  }

  $('addSlotBtn').addEventListener('click', () => createSlotCard());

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
    lastAccountsSig = '';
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
    lastAccountsSig = '';
    refreshStatus();
  });

  createSlotCard();
  createSlotCard();
  refreshStatus();
  setInterval(refreshStatus, 1000);
</script>
</body>
</html>`);
});

initAllAccounts().then(() => {
  app.listen(PORT, () => {
    console.log(`Sunucu çalışıyor: http://localhost:${PORT}`);
  });
});
