const express = require('express');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  delay
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
if (!globalThis.crypto) globalThis.crypto = crypto.webcrypto;

const app = express();
app.use(express.json({ strict: false, limit: '25mb' }));

const PORT = process.env.PORT || 3000;

const ACCOUNTS_FILE = path.join(__dirname, 'wa_accounts.json');
const AUTH_BASE_DIR = path.join(__dirname, 'wa_sessions');
const UPLOADS_DIR = path.join(__dirname, 'wa_uploads');

if (!fs.existsSync(AUTH_BASE_DIR)) fs.mkdirSync(AUTH_BASE_DIR, { recursive: true });
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

process.on('uncaughtException', (err) => {
  console.error('[uncaughtException yakalandı]:', err && err.message ? err.message : err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection yakalandı]:', reason && reason.message ? reason.message : reason);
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

// waAccounts: [{ id, phone, label }]
let waAccounts = [];
// accountId -> { sock, connected, pairingCode, groups: [{ jid, subject, participantsCount }], lastError }
const socketsMap = new Map();
const startLocks = new Map();

// jobId -> görev durumu
const jobs = new Map();

function sanitizePhone(raw) {
  return String(raw || '').replace(/[^0-9]/g, '');
}

function loadAccounts() {
  try {
    if (fs.existsSync(ACCOUNTS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
      if (parsed && Array.isArray(parsed.accounts)) {
        waAccounts = parsed.accounts;
      }
    }
  } catch (err) {
    console.error('WhatsApp hesapları okunamadı:', err.message);
  }
}

function saveAccounts() {
  fs.writeFileSync(
    ACCOUNTS_FILE,
    JSON.stringify({ accounts: waAccounts }, null, 2),
    'utf8'
  );
}

function getAuthDir(accountId) {
  const dir = path.join(AUTH_BASE_DIR, accountId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function fetchAccountGroups(accountId) {
  const entry = socketsMap.get(accountId);
  if (!entry || !entry.sock || !entry.connected) return [];
  try {
    const rawGroups = await entry.sock.groupFetchAllParticipating();
    const list = Object.values(rawGroups || {})
      .map((g) => ({
        jid: g.id,
        subject: g.subject || g.id,
        participantsCount: Array.isArray(g.participants) ? g.participants.length : 0
      }))
      .sort((a, b) => a.subject.localeCompare(b.subject, 'tr'));
    entry.groups = list;
    return list;
  } catch (err) {
    entry.lastError = `Grup çekme hatası: ${err.message}`;
    return entry.groups || [];
  }
}

// Kalıcı oturum (multi-file auth state) ile bağlan; opsiyonel olarak eşleşme kodu üret
async function startWhatsAppAccount(accountId, options = {}) {
  const { requestPairing = false, phoneForPairing = '' } = options;
  const acc = waAccounts.find((a) => a.id === accountId);
  if (!acc) return null;

  if (startLocks.get(accountId)) {
    return startLocks.get(accountId);
  }

  const task = (async () => {
    try {
      const prev = socketsMap.get(accountId);
      if (prev && prev.sock) {
        try {
          prev.sock.ev.removeAllListeners();
          prev.sock.end(undefined);
        } catch (_) {}
      }

      const authDir = getAuthDir(accountId);
      const { state, saveCreds } = await useMultiFileAuthState(authDir);
      const { version } = await fetchLatestBaileysVersion();

      const holder = {
        sock: null,
        connected: Boolean(state.creds && state.creds.registered),
        pairingCode: prev ? prev.pairingCode : '',
        groups: prev ? prev.groups : [],
        lastError: ''
      };
      socketsMap.set(accountId, holder);

      const sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        auth: state,
        printQRInTerminal: false,
        browser: ['Chrome (Linux)', '', ''],
        syncFullHistory: false,
        markOnlineOnConnect: false,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000
      });

      holder.sock = sock;

      sock.ev.on('creds.update', saveCreds);

      const cleanPhone = sanitizePhone(phoneForPairing || acc.phone);
      let pairingRequested = false;

      const askPairingCode = async () => {
        if (pairingRequested || !cleanPhone || state.creds.registered) return;
        pairingRequested = true;
        try {
          await delay(2000);
          const code = await sock.requestPairingCode(cleanPhone);
          holder.pairingCode = code || '';
          if (code) holder.lastError = '';
        } catch (pErr) {
          pairingRequested = false;
          holder.lastError = `Eşleşme kodu hatası: ${pErr.message}`;
        }
      };

      if (requestPairing && cleanPhone) {
        setTimeout(() => askPairingCode(), 1500);
      }

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr && (requestPairing || !state.creds.registered)) {
          await askPairingCode();
        }

        if (connection === 'open') {
          holder.connected = true;
          holder.pairingCode = '';
          holder.lastError = '';
          await fetchAccountGroups(accountId);
        } else if (connection === 'close') {
          holder.connected = false;
          const errObj = lastDisconnect && lastDisconnect.error;
          const statusCode =
            errObj && errObj.output
              ? errObj.output.statusCode
              : 0;
          const errDetail = (errObj && errObj.message) || `Kod: ${statusCode || 'bilinmiyor'}`;

          const loggedOut = statusCode === DisconnectReason.loggedOut;
          if (!loggedOut) {
            // 515 (stream errored / restart required) eşleşme sonrası normaldir, hemen yeniden bağlar
            holder.lastError = `Bağlantı (${errDetail}), yeniden deneniyor...`;
            setTimeout(() => {
              startWhatsAppAccount(accountId, { requestPairing: false }).catch(() => {});
            }, 2500);
          } else {
            holder.lastError = 'Oturum reddedildi/çıkış yapıldı. Hesabı silip tekrar deneyin.';
          }
        }
      });

      return holder;
    } catch (err) {
      const existing = socketsMap.get(accountId);
      if (existing) existing.lastError = err.message;
      return null;
    } finally {
      startLocks.delete(accountId);
    }
  })();

  startLocks.set(accountId, task);
  return task;
}

async function initAllAccounts() {
  loadAccounts();
  for (const acc of waAccounts) {
    await startWhatsAppAccount(acc.id, { requestPairing: false });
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

// Fotoğraf yükleme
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

// Durum + hesaplar + her hesabın otomatik çekilen grupları
app.get('/api/status', (req, res) => {
  const accountList = waAccounts.map((acc) => {
    const info = socketsMap.get(acc.id) || {};
    return {
      id: acc.id,
      phone: acc.phone,
      connected: Boolean(info.connected),
      pairingCode: info.pairingCode || '',
      groups: info.groups || [],
      lastError: info.lastError || ''
    };
  });

  const jobList = Array.from(jobs.values()).map((j) => ({
    id: j.id,
    accountId: j.accountId,
    phone: j.phone,
    targetJid: j.targetJid,
    targetLabel: j.targetLabel,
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
    jobs: jobList
  });
});

// Yeni numara ekle ve eşleşme kodu (pairing code) üret
app.post('/api/add-account', async (req, res) => {
  try {
    const rawPhone = String(req.body.phone || '').trim();
    const cleanPhone = sanitizePhone(rawPhone);
    if (!cleanPhone || cleanPhone.length < 8) {
      return res.status(400).json({ ok: false, error: 'Ülke koduyla geçerli telefon numarası girin (ör: 905xxxxxxxxx).' });
    }

    let acc = waAccounts.find((a) => sanitizePhone(a.phone) === cleanPhone);
    if (!acc) {
      acc = {
        id: `wa_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        phone: cleanPhone
      };
      waAccounts.push(acc);
      saveAccounts();
    }

    const holder = await startWhatsAppAccount(acc.id, {
      requestPairing: true,
      phoneForPairing: cleanPhone
    });

    // Kodun oluşması için kısa bekleme
    for (let i = 0; i < 12; i++) {
      const cur = socketsMap.get(acc.id);
      if (cur && (cur.pairingCode || cur.connected)) break;
      await delay(500);
    }

    const latest = socketsMap.get(acc.id) || {};
    res.json({
      ok: true,
      accountId: acc.id,
      phone: acc.phone,
      pairingCode: latest.pairingCode || '',
      connected: Boolean(latest.connected),
      error: latest.lastError || ''
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Seçili hesabın gruplarını anlık yenile
app.post('/api/refresh-groups', async (req, res) => {
  const accountId = String(req.body.accountId || '').trim();
  if (!accountId) {
    return res.status(400).json({ ok: false, error: 'Hesap ID gerekli.' });
  }
  const groups = await fetchAccountGroups(accountId);
  res.json({ ok: true, groups });
});

// Hesabı sil ve oturum klasörünü temizle
app.post('/api/delete-account', async (req, res) => {
  const id = String(req.body.id || '');

  for (const [jid, job] of jobs.entries()) {
    if (job.accountId === id) {
      stopJob(jid);
      jobs.delete(jid);
    }
  }

  const info = socketsMap.get(id);
  if (info && info.sock) {
    try {
      info.sock.ev.removeAllListeners();
      info.sock.end(undefined);
    } catch (_) {}
  }
  socketsMap.delete(id);

  try {
    const dir = path.join(AUTH_BASE_DIR, id);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch (_) {}

  waAccounts = waAccounts.filter((a) => a.id !== id);
  saveAccounts();
  res.json({ ok: true });
});

// Gönderim başlat (grup seçimi veya manuel JID, fotoğraf + alt metin, sonsuz döngü)
app.post('/api/job/start', async (req, res) => {
  try {
    const jobId = String(req.body.jobId || '').trim() || `wajob_${Date.now()}`;
    const accountId = String(req.body.accountId || '').trim();
    const groupJid = String(req.body.groupJid || '').trim();
    const customTarget = String(req.body.customTarget || '').trim();
    const speedSec = Number(req.body.speedSec);
    const rawTable = String(req.body.messagesText || '');
    const photoFilename = String(req.body.photoFilename || '').trim();

    if (!accountId) {
      return res.status(400).json({ ok: false, error: 'Önce bir WhatsApp hesabı seçin.' });
    }
    const acc = waAccounts.find((a) => a.id === accountId);
    if (!acc) {
      return res.status(400).json({ ok: false, error: 'Hesap bulunamadı.' });
    }

    let targetJid = groupJid || customTarget;
    if (!targetJid) {
      return res.status(400).json({ ok: false, error: 'Listeden bir grup seçin veya Chat/Grup JID girin.' });
    }
    if (!targetJid.includes('@')) {
      const digits = sanitizePhone(targetJid);
      if (digits) targetJid = `${digits}@s.whatsapp.net`;
    }

    const info = socketsMap.get(accountId);
    const grp = (info && info.groups || []).find((g) => g.jid === targetJid);
    const targetLabel = grp ? `${grp.subject} (${targetJid})` : targetJid;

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
      targetJid,
      targetLabel,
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
      lastLog: `Başladı (+${acc.phone} -> ${targetLabel}, ${speedSec}s)`
    };

    jobs.set(jobId, job);
    res.json({ ok: true, jobId });

    const scheduleNext = (nextIdx, delaySec) => {
      if (job.stopRequested) {
        job.sending = false;
        return;
      }
      if (job.timer) clearTimeout(job.timer);
      job.timer = setTimeout(() => {
        runStep(nextIdx).catch((e) => {
          console.error('WA runStep hata:', e && e.message ? e.message : e);
          if (!job.stopRequested) {
            scheduleNext(nextIdx, Math.max(2, job.speedSec));
          }
        });
      }, Math.max(0.2, delaySec) * 1000);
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
      const textLine = job.lines[idx];
      let nextDelay = job.speedSec;
      let nextIndex = idx + 1;

      try {
        let cur = socketsMap.get(job.accountId);
        if (!cur || !cur.sock || !cur.connected) {
          cur = await startWhatsAppAccount(job.accountId, { requestPairing: false });
          await delay(2000);
          cur = socketsMap.get(job.accountId);
        }

        if (!cur || !cur.sock) {
          throw new Error('WhatsApp soketi bağlı değil');
        }

        if (job.photoPath && fs.existsSync(job.photoPath)) {
          await cur.sock.sendMessage(job.targetJid, {
            image: fs.readFileSync(job.photoPath),
            caption: textLine || undefined
          });
          job.sentCount += 1;
          job.lastLog = `[Tur ${job.loopCount} | ${idx + 1}/${job.lines.length}] Fotoğraf${textLine ? ' + Metin' : ''} gönderildi${textLine ? ': ' + textLine : ''}`;
        } else {
          await cur.sock.sendMessage(job.targetJid, { text: textLine });
          job.sentCount += 1;
          job.lastLog = `[Tur ${job.loopCount} | ${idx + 1}/${job.lines.length}] Gönderildi: ${textLine}`;
        }
      } catch (err) {
        const msg = (err && err.message) || String(err);
        nextDelay = Math.max(3, job.speedSec);
        job.lastLog = `[Tur ${job.loopCount} | ${idx + 1}/${job.lines.length}] Hata (döngü durmadı): ${msg}`;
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

// Siyah WhatsApp Eşleşme Kodu + Oto Grup + Çoklu Hesap Paneli
app.get('/', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>WhatsApp Çoklu Hesap & Grup Paneli</title>
<style>
  :root {
    --bg: #070908;
    --panel: #0f1311;
    --card: #141916;
    --border: #222b26;
    --border-focus: #37473e;
    --text: #f3f6f4;
    --muted: #94a39a;
    --wa: #16a34a;
    --wa-hover: #15803d;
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
    max-width: 980px;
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
  }
  .pill {
    font-size: 12px;
    color: #86efac;
    background: #071b10;
    border: 1px solid #14532d;
    padding: 6px 12px;
    border-radius: 999px;
    font-weight: 600;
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
  .acc-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin-bottom: 14px;
  }
  .acc-item {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 10px;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 10px 14px;
  }
  .acc-left {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: #4ade80;
    box-shadow: 0 0 8px rgba(74, 222, 128, 0.6);
  }
  .dot.off {
    background: #facc15;
    box-shadow: none;
  }
  .pair-box {
    background: #062112;
    border: 1px solid #166534;
    color: #4ade80;
    padding: 5px 11px;
    border-radius: 8px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 14px;
    font-weight: 700;
    letter-spacing: 1.5px;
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
    background: #080a09;
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 9px;
    padding: 10px 12px;
    font-size: 14px;
    outline: none;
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
    min-height: 130px;
    resize: vertical;
    line-height: 1.5;
    white-space: pre;
    overflow-x: auto;
  }
  button {
    border: none;
    border-radius: 9px;
    padding: 10px 15px;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    color: #fff;
    background: #222b26;
  }
  .btn-wa { background: var(--wa); }
  .btn-wa:hover { background: var(--wa-hover); }
  .btn-stop { background: var(--red); }
  .btn-stop:hover { background: var(--red-hover); }
  .btn-blue { background: var(--blue); }
  .btn-blue:hover { background: var(--blue-hover); }
  .btn-ghost {
    background: #181f1b;
    border: 1px solid var(--border);
    color: #d1dbd5;
  }
  .slots-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(410px, 1fr));
    gap: 14px;
  }
  @media (max-width: 500px) {
    .slots-grid { grid-template-columns: 1fr; }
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
    border-color: #16a34a;
    box-shadow: 0 0 0 1px rgba(22, 163, 74, 0.25);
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
    padding: 4px 10px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    background: #1b221e;
    border: 1px solid var(--border);
    color: var(--muted);
  }
  .badge.live {
    background: #062112;
    border-color: #166534;
    color: #4ade80;
  }
  .photo-box {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    background: #090c0a;
    border: 1px dashed #2b3830;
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
    background: #080a09;
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 9px 11px;
    font-size: 12.5px;
    color: #d1dbd5;
    word-break: break-word;
  }
  .hidden { display: none !important; }
</style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>WhatsApp Eşleşme Kodu & Çoklu Hesap Paneli</h1>
      <div class="pill">Kalıcı Oturum &bull; Oto Grup Çekme &bull; Sonsuz Döngü</div>
    </div>

    <!-- Hesap Ekleme & Eşleşme Kodu -->
    <div class="section">
      <div class="section-head">
        <div class="section-title">WhatsApp Hesapları (İstediğin Kadar Numara Ekle)</div>
      </div>

      <div id="accountsList" class="acc-list"></div>

      <div class="row">
        <input id="phoneInput" type="text" placeholder="Numara girin (ör: 905xxxxxxxxx)" />
        <button id="addPhoneBtn" class="btn-wa" type="button">Eşleşme Kodu Al</button>
      </div>
      <div style="font-size: 12px; color: var(--muted); margin-top: 6px;">
        Telefonunda WhatsApp &gt; Bağlı Cihazlar &gt; Cihaz Bağla &gt; "Telefon numarasıyla bağlan" kısmına çıkan kodu gir. Oturum kalıcı kaydedilir.
      </div>
    </div>

    <!-- Eşzamanlı Görev Kutuları -->
    <div class="section">
      <div class="section-head">
        <div>
          <div class="section-title">Eşzamanlı Gönderim Görevleri</div>
          <div style="font-size: 12px; color: var(--muted); margin-top: 3px;">
            Hesap seçince gruplar otomatik gelir. Fotoğraf + alt açıklama metni ekleyip aynı anda birden fazla hesap/grup başlatabilirsin.
          </div>
        </div>
        <button id="addSlotBtn" class="btn-blue" type="button">+ Yeni Görev Kutusu</button>
      </div>

      <div id="slotsGrid" class="slots-grid"></div>
    </div>
  </div>

<script>
  const $ = (id) => document.getElementById(id);
  let cachedAccounts = [];
  let lastAccSig = '';
  let slotSeq = 0;

  async function api(url, body) {
    const res = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    return res.json();
  }

  function fillAccountSelect(sel, keepVal) {
    const prev = keepVal !== undefined ? keepVal : sel.value;
    sel.innerHTML = '';
    if (!cachedAccounts.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'Önce numara bağlayın';
      sel.appendChild(opt);
      return;
    }
    for (const acc of cachedAccounts) {
      const opt = document.createElement('option');
      opt.value = acc.id;
      opt.textContent = \`+\${acc.phone} (\${acc.connected ? 'Bağlı' : 'Eşleşme/Bekleniyor'})\`;
      sel.appendChild(opt);
    }
    if (prev && cachedAccounts.some((a) => a.id === prev)) {
      sel.value = prev;
    }
  }

  function fillGroupSelect(grpSel, accountId, keepJid) {
    const prev = keepJid !== undefined ? keepJid : grpSel.value;
    const acc = cachedAccounts.find((a) => a.id === accountId);
    const groups = (acc && acc.groups) || [];

    grpSel.innerHTML = '';
    const defOpt = document.createElement('option');
    defOpt.value = '';
    defOpt.textContent = groups.length
      ? \`Otomatik Çekilen Gruplar (\${groups.length} grup)\`
      : 'Grup bulunamadı / manuel JID girin';
    grpSel.appendChild(defOpt);

    for (const g of groups) {
      const opt = document.createElement('option');
      opt.value = g.jid;
      opt.textContent = \`\${g.subject} (\${g.participantsCount} kişi)\`;
      grpSel.appendChild(opt);
    }

    if (prev && groups.some((g) => g.jid === prev)) {
      grpSel.value = prev;
    }
  }

  function createSlotCard(presetJobId = null) {
    slotSeq += 1;
    const jobId = presetJobId || ('wajob_' + Date.now().toString(36) + '_' + slotSeq);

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
        <select data-role="accountSelect"></select>
        <button type="button" class="btn-ghost" style="padding: 8px 11px; font-size: 12px;" data-role="refreshGrp">Grupları Çek</button>
      </div>

      <div class="row">
        <select data-role="groupSelect"></select>
      </div>

      <div class="row">
        <input type="text" data-role="customTarget" placeholder="Veya manuel Grup/Kişi JID (ör: 120363...@g.us)" />
        <input type="number" step="0.1" min="0.5" data-role="speed" value="3" placeholder="Hız (sn)" style="max-width: 115px;" />
      </div>

      <div class="photo-box">
        <img class="photo-preview hidden" data-role="preview" alt="Önizleme" />
        <div class="photo-label" data-role="photoLabel">Fotoğraf seçilmedi (İsteğe bağlı)</div>
        <input type="file" accept="image/*" class="hidden" data-role="fileInput" />
        <button type="button" class="btn-ghost" style="padding: 7px 11px; font-size: 12.5px;" data-role="pickPhoto">Fotoğraf Seç</button>
        <button type="button" class="btn-ghost hidden" style="padding: 7px 10px; font-size: 12.5px; color: #fca5a5;" data-role="clearPhoto">Kaldır</button>
      </div>

      <div class="row">
        <textarea data-role="messages" placeholder="Her satıra 1 mesaj (Fotoğraf seçiliyse fotoğraf altına açıklama yazılır, liste bitince başa döner):&#10;Mesaj 1&#10;Mesaj 2"></textarea>
      </div>

      <div class="row">
        <button type="button" class="btn-wa" style="flex: 1;" data-role="start">Başlat</button>
        <button type="button" class="btn-stop" style="flex: 1;" data-role="stop">Durdur</button>
      </div>

      <div class="log-box" data-role="log">Hazır</div>
    \`;

    const accSel = card.querySelector('[data-role="accountSelect"]');
    const grpSel = card.querySelector('[data-role="groupSelect"]');

    fillAccountSelect(accSel);
    if (cachedAccounts.length >= slotSeq) {
      accSel.value = cachedAccounts[slotSeq - 1].id;
    }
    fillGroupSelect(grpSel, accSel.value);

    accSel.addEventListener('change', () => {
      fillGroupSelect(grpSel, accSel.value, '');
    });

    card.querySelector('[data-role="refreshGrp"]').addEventListener('click', async () => {
      if (!accSel.value) return;
      const r = await api('/api/refresh-groups', { accountId: accSel.value });
      if (r.ok) {
        lastAccSig = '';
        await refreshStatus();
        fillGroupSelect(grpSel, accSel.value);
      }
    });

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
      const groupJid = grpSel.value.trim();
      const customTarget = card.querySelector('[data-role="customTarget"]').value.trim();
      const speedSec = parseFloat(card.querySelector('[data-role="speed"]').value);
      const messagesText = card.querySelector('[data-role="messages"]').value;
      const photoFilename = card.dataset.photoFilename || '';

      const r = await api('/api/job/start', {
        jobId,
        accountId,
        groupJid,
        customTarget,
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

      if (sig !== lastAccSig) {
        lastAccSig = sig;
        const listEl = $('accountsList');
        listEl.innerHTML = '';

        if (!cachedAccounts.length) {
          listEl.innerHTML = '<div style="font-size: 13px; color: var(--muted);">Henüz bağlı WhatsApp hesabı yok.</div>';
        } else {
          for (const acc of cachedAccounts) {
            const row = document.createElement('div');
            row.className = 'acc-item';
            const grpCount = (acc.groups && acc.groups.length) || 0;
            row.innerHTML = \`
              <div class="acc-left">
                <span class="dot \${acc.connected ? '' : 'off'}"></span>
                <strong>+\${acc.phone}</strong>
                <span style="font-size: 12px; color: var(--muted);">
                  \${acc.connected ? \`Bağlı • \${grpCount} Grup\` : (acc.lastError || 'Bağlantı bekleniyor')}
                </span>
                \${acc.pairingCode ? \`<span class="pair-box">KOD: \${acc.pairingCode}</span>\` : ''}
              </div>
              <div style="display: flex; gap: 6px;">
                \${!acc.connected ? '<button type="button" class="btn-ghost" style="padding: 6px 10px; font-size: 12px;" data-act="repair">Yeni Kod</button>' : ''}
                <button type="button" class="btn-ghost" style="padding: 6px 10px; font-size: 12px; color: #fca5a5;" data-act="del">Sil</button>
              </div>
            \`;

            const repBtn = row.querySelector('[data-act="repair"]');
            if (repBtn) {
              repBtn.addEventListener('click', async () => {
                repBtn.textContent = 'Alınıyor...';
                await api('/api/add-account', { phone: acc.phone });
                lastAccSig = '';
                refreshStatus();
              });
            }

            row.querySelector('[data-act="del"]').addEventListener('click', async () => {
              await api('/api/delete-account', { id: acc.id });
              lastAccSig = '';
              refreshStatus();
            });

            listEl.appendChild(row);
          }
        }

        document.querySelectorAll('.slot-card').forEach((card) => {
          const accSel = card.querySelector('[data-role="accountSelect"]');
          const grpSel = card.querySelector('[data-role="groupSelect"]');
          fillAccountSelect(accSel);
          fillGroupSelect(grpSel, accSel.value);
        });
      }

      const jobMap = new Map((s.jobs || []).map((j) => [j.id, j]));
      document.querySelectorAll('.slot-card').forEach((card) => {
        const jid = card.dataset.jobId;
        const j = jobMap.get(jid);
        const badge = card.querySelector('[data-role="badge"]');
        const logEl = card.querySelector('[data-role="log"]');

        if (j && j.sending) {
          card.classList.add('running');
          badge.textContent = \`ÇALIŞIYOR • +\${j.phone} (Tur \${j.loopCount})\`;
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

  $('addPhoneBtn').addEventListener('click', async () => {
    const phone = $('phoneInput').value.trim();
    if (!phone) return alert('Telefon numarası girin.');
    const btn = $('addPhoneBtn');
    btn.disabled = true;
    btn.textContent = 'Kod Alınıyor...';
    try {
      const r = await api('/api/add-account', { phone });
      if (!r.ok) return alert(r.error);
      $('phoneInput').value = '';
      lastAccSig = '';
      await refreshStatus();
    } finally {
      btn.disabled = false;
      btn.textContent = 'Eşleşme Kodu Al';
    }
  });

  $('addSlotBtn').addEventListener('click', () => createSlotCard());

  createSlotCard();
  createSlotCard();
  refreshStatus();
  setInterval(refreshStatus, 1500);
</script>
</body>
</html>`);
});

initAllAccounts().then(() => {
  app.listen(PORT, () => {
    console.log(`WhatsApp Paneli çalışıyor: http://localhost:${PORT}`);
  });
});
