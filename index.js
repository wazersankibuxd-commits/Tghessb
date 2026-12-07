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

// Her slot ayrı bir chat döngüsünü yönetir:
// jobId -> { id, chatId, speedSec, lines, accountId, phone, sending, stopRequested, timer, loopCount, currentIndex, sentCount, lastLog }
const jobs = new Map();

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
    return true;
  } catch (err) {
    console.error(`Bağlantı hatası (${acc.phone}):`, err.message);
    return false;
  }
}

async function initOnStart() {
  loadAccounts();
  if (activeAccountId) {
    await connectAccount(activeAccountId);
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
  job.lastLog = `Durduruldu (Gönderilen: ${job.sentCount})`;
}

// Durum bilgisi
app.get('/api/status', (req, res) => {
  const activeAcc = accounts.find((a) => a.id === activeAccountId) || null;
  const jobList = Array.from(jobs.values()).map((j) => ({
    id: j.id,
    chatId: j.chatId,
    speedSec: j.speedSec,
    phone: j.phone,
    sending: j.sending,
    loopCount: j.loopCount,
    currentIndex: j.currentIndex,
    totalMessages: j.lines.length,
    sentCount: j.sentCount,
    lastLog: j.lastLog
  }));

  res.json({
    accounts: accounts.map((a) => ({ id: a.id, phone: a.phone })),
    activeAccountId,
    activePhone: activeAcc ? activeAcc.phone : '',
    loggedIn: Boolean(activeClient && activeAcc),
    awaitingCode: Boolean(pendingAuth && !pendingAuth.needs2FA),
    awaiting2FA: Boolean(pendingAuth && pendingAuth.needs2FA),
    jobs: jobList
  });
});

// Aktif hesabı değiştir
app.post('/api/select-account', async (req, res) => {
  const id = String(req.body.id || '');
  const ok = await connectAccount(id);
  if (!ok) {
    return res.status(400).json({ ok: false, error: 'Hesaba bağlanılamadı.' });
  }
  res.json({ ok: true });
});

// Hesabı sil
app.post('/api/delete-account', async (req, res) => {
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
    res.json({ ok: true });
  } catch (err) {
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
    res.json({ ok: true, needs2FA: false });
  } catch (err) {
    if (err.errorMessage === 'SESSION_PASSWORD_NEEDED') {
      pendingAuth.needs2FA = true;
      return res.json({ ok: true, needs2FA: true });
    }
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
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// Belirli bir chat slotu için sonsuz döngüyü başlat
app.post('/api/job/start', async (req, res) => {
  try {
    if (!activeClient || !activeAccountId) {
      return res.status(400).json({ ok: false, error: 'Önce bir hesap ekleyin veya seçin.' });
    }

    const jobId = String(req.body.jobId || '').trim() || `job_${Date.now()}`;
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

    if (jobs.has(jobId)) {
      stopJob(jobId);
    }

    const activeAcc = accounts.find((a) => a.id === activeAccountId);
    const clientForJob = activeClient;

    const job = {
      id: jobId,
      chatId: chatIdRaw,
      speedSec,
      lines,
      accountId: activeAccountId,
      phone: activeAcc ? activeAcc.phone : '',
      sending: true,
      stopRequested: false,
      timer: null,
      loopCount: 1,
      currentIndex: 0,
      sentCount: 0,
      lastLog: `Başladı (Tur 1, ${lines.length} mesaj, ${speedSec}s)`
    };

    jobs.set(jobId, job);
    res.json({ ok: true, jobId });

    const runStep = async (idx) => {
      if (job.stopRequested) {
        job.sending = false;
        job.lastLog = `Durduruldu (Gönderilen: ${job.sentCount})`;
        return;
      }

      if (idx >= job.lines.length) {
        job.loopCount += 1;
        idx = 0;
      }

      job.currentIndex = idx + 1;
      const msgText = job.lines[idx];

      try {
        await clientForJob.sendMessage(job.chatId, { message: msgText });
        job.sentCount += 1;
        job.lastLog = `[Tur ${job.loopCount} | ${idx + 1}/${job.lines.length}] Gönderildi: ${msgText}`;
      } catch (err) {
        job.lastLog = `[Tur ${job.loopCount} | ${idx + 1}/${job.lines.length}] Hata: ${err.message}`;
      }

      if (job.stopRequested) {
        job.sending = false;
        job.lastLog = `Durduruldu (Gönderilen: ${job.sentCount})`;
        return;
      }

      job.timer = setTimeout(() => runStep(idx + 1), job.speedSec * 1000);
    };

    runStep(0);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Belirli bir chat slotunu durdur
app.post('/api/job/stop', (req, res) => {
  const jobId = String(req.body.jobId || '');
  stopJob(jobId);
  res.json({ ok: true });
});

// Belirli bir chat slotunu kaldır
app.post('/api/job/remove', (req, res) => {
  const jobId = String(req.body.jobId || '');
  stopJob(jobId);
  jobs.delete(jobId);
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
<title>TG Multi-Chat Panel</title>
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
    padding: 16px;
  }
  .wrap {
    max-width: 820px;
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
  .slot-card {
    background: #0e0e11;
    border: 1px solid #26262e;
    border-radius: 10px;
    padding: 14px;
    margin-top: 12px;
  }
  .title {
    font-size: 15px;
    font-weight: 600;
    color: #ffffff;
  }
  .meta {
    font-size: 12px;
    color: #a1a1aa;
    margin-top: 4px;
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
    min-width: 140px;
  }
  textarea {
    width: 100%;
    min-height: 150px;
    resize: vertical;
    line-height: 1.5;
    white-space: pre;
    overflow-x: auto;
  }
  button {
    border: none;
    border-radius: 8px;
    padding: 10px 14px;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    color: #ffffff;
    background: #27272a;
  }
  button:hover {
    filter: brightness(1.08);
  }
  .btn-add {
    background: #1d4ed8;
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
  .badge.live {
    color: #60a5fa;
    border-color: #1e3a8a;
    background: #0c192e;
  }
  .status-box {
    background: #09090b;
    border: 1px solid #222228;
    border-radius: 8px;
    padding: 9px 12px;
    font-size: 13px;
    color: #d4d4d8;
    margin-top: 8px;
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
        <div class="title">Hesaplar</div>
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
      <div class="row" style="justify-content: space-between; align-items: center;">
        <div class="title">Eşzamanlı Chat Döngüleri</div>
        <button id="addSlotBtn" class="btn-add" type="button">+ Yeni Chat Ekle</button>
      </div>
      <div class="meta">İstediğin kadar chat kutusu açıp her birini aynı anda ayrı hız ve mesaj listesiyle başlatabilir/durdurabilirsin.</div>
      <div id="slotsContainer"></div>
    </div>
  </div>

<script>
  const $ = (id) => document.getElementById(id);
  let lastAccountsKey = '';
  let slotCounter = 0;

  async function api(url, body) {
    const res = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    return res.json();
  }

  function createSlotElement(presetJobId = null, presetChatId = '', presetSpeed = '2', presetText = '') {
    slotCounter += 1;
    const jobId = presetJobId || ('slot_' + Date.now().toString(36) + '_' + slotCounter);

    const div = document.createElement('div');
    div.className = 'slot-card';
    div.dataset.jobId = jobId;

    div.innerHTML = \`
      <div class="row" style="justify-content: space-between; align-items: center;">
        <span class="badge" data-role="badge">DURGUN</span>
        <button type="button" class="btn-del" data-role="remove">Kaldır</button>
      </div>
      <div class="row">
        <input type="text" data-role="chatId" placeholder="Chat ID (ör: -1001234567890 veya @kanal)" value="\${presetChatId}" />
        <input type="number" step="0.1" min="0.1" data-role="speed" placeholder="Hız (sn)" value="\${presetSpeed}" style="max-width: 140px;" />
      </div>
      <div class="row">
        <textarea data-role="messages" placeholder="Her satıra 1 mesaj (liste bitince başa döner):\nMesaj 1\nMesaj 2\nMesaj 3">\${presetText}</textarea>
      </div>
      <div class="row">
        <button type="button" class="btn-start" data-role="start">Başlat</button>
        <button type="button" class="btn-stop" data-role="stop">Durdur</button>
      </div>
      <div class="status-box" data-role="log">Hazır</div>
    \`;

    div.querySelector('[data-role="start"]').addEventListener('click', async () => {
      const chatId = div.querySelector('[data-role="chatId"]').value.trim();
      const speedSec = parseFloat(div.querySelector('[data-role="speed"]').value);
      const messagesText = div.querySelector('[data-role="messages"]').value;
      const r = await api('/api/job/start', { jobId, chatId, speedSec, messagesText });
      if (!r.ok) return alert(r.error);
      refreshStatus();
    });

    div.querySelector('[data-role="stop"]').addEventListener('click', async () => {
      await api('/api/job/stop', { jobId });
      refreshStatus();
    });

    div.querySelector('[data-role="remove"]').addEventListener('click', async () => {
      await api('/api/job/remove', { jobId });
      div.remove();
    });

    $('slotsContainer').appendChild(div);
    return div;
  }

  async function refreshStatus() {
    try {
      const s = await api('/api/status');
      const sel = $('accountSelect');
      const accKey = JSON.stringify(s.accounts) + '|' + (s.activeAccountId || '');

      if (accKey !== lastAccountsKey) {
        lastAccountsKey = accKey;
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

      const jobMap = new Map((s.jobs || []).map((j) => [j.id, j]));
      document.querySelectorAll('.slot-card').forEach((card) => {
        const jid = card.dataset.jobId;
        const j = jobMap.get(jid);
        const b = card.querySelector('[data-role="badge"]');
        const logEl = card.querySelector('[data-role="log"]');

        if (j && j.sending) {
          b.textContent = \`ÇALIŞIYOR (Tur \${j.loopCount})\`;
          b.className = 'badge live';
          logEl.textContent = \`Gönderilen: \${j.sentCount} | Satır: \${j.currentIndex}/\${j.totalMessages} | \${j.lastLog}\`;
        } else if (j) {
          b.textContent = 'DURGUN';
          b.className = 'badge';
          logEl.textContent = \`Gönderilen: \${j.sentCount} | \${j.lastLog}\`;
        }
      });
    } catch (_) {}
  }

  $('addSlotBtn').addEventListener('click', () => {
    createSlotElement();
  });

  $('selectAccBtn').addEventListener('click', async () => {
    const id = $('accountSelect').value;
    if (!id) return;
    const r = await api('/api/select-account', { id });
    if (!r.ok) return alert(r.error);
    lastAccountsKey = '';
    refreshStatus();
  });

  $('deleteAccBtn').addEventListener('click', async () => {
    const id = $('accountSelect').value;
    if (!id) return;
    const r = await api('/api/delete-account', { id });
    if (!r.ok) return alert(r.error);
    lastAccountsKey = '';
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
    lastAccountsKey = '';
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
    lastAccountsKey = '';
    refreshStatus();
  });

  createSlotElement();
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
