const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const pino = require('pino');

const app = express();
app.use(express.json({ strict: false, limit: '25mb' }));

const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';

const DATA_DIR = process.env.DATA_DIR || __dirname;
const AUTH_BASE_DIR = path.join(DATA_DIR, 'wa_sessions');
const ACCOUNTS_FILE = path.join(DATA_DIR, 'wa_accounts.json');
const UPLOADS_DIR = path.join(DATA_DIR, 'wa_uploads');

for (const dir of [DATA_DIR, AUTH_BASE_DIR, UPLOADS_DIR]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]:', err && err.message ? err.message : err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]:', reason && reason.message ? reason.message : reason);
});

// Railway healthcheck ve uptime izleme
app.get('/health', (req, res) => {
  res.status(200).json({ ok: true, uptime: Math.floor(process.uptime()) });
});

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '') || '.jpg';
    const safe = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`;
    cb(null, safe);
  }
});
const upload = multer({ storage, limits: { fileSize: 25 * 1024 * 1024 } });
app.use('/uploads', express.static(UPLOADS_DIR));

const logger = pino({ level: 'silent' });

let baileysCache = null;
async function loadBaileys() {
  if (baileysCache) return baileysCache;
  try {
    const mod = require('@whiskeysockets/baileys');
    baileysCache = mod;
    return mod;
  } catch (e) {
    if (e && e.code === 'ERR_REQUIRE_ESM') {
      const mod = await import('@whiskeysockets/baileys');
      baileysCache = mod;
      return mod;
    }
    throw e;
  }
}

function normalizePhone(input) {
  let digits = String(input || '').replace(/[^0-9]/g, '');
  if (!digits) {
    throw new Error('Lütfen ülke kodu ile telefon numarası girin (ör: 905551234567).');
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    digits = '90' + digits.slice(1);
  } else if (digits.length === 10 && digits.startsWith('5')) {
    digits = '90' + digits;
  }
  if (digits.length < 10) {
    throw new Error('Geçersiz telefon numarası. Ülke kodu dahil numara girin.');
  }
  return digits;
}

function formatPairingCode(rawCode) {
  const clean = String(rawCode || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (clean.length === 8) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  }
  return String(rawCode || '').trim().toUpperCase();
}

function getAccountAuthDir(accountId) {
  const dir = path.join(AUTH_BASE_DIR, accountId);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// waAccounts: [{ id, label, phone }]
let waAccounts = [];
// accountId -> { sock, connected, paired, pairingCode, user, groups: [{ id, name, members }], lastError, lastSync, manualStop, reconnecting }
const sessionsMap = new Map();
// jobId -> görev nesnesi
const jobs = new Map();

function loadAccounts() {
  try {
    if (fs.existsSync(ACCOUNTS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
      if (parsed && Array.isArray(parsed.accounts)) {
        waAccounts = parsed.accounts.filter((a) => a && a.id && a.phone);
      }
    }
  } catch (err) {
    console.error('[loadAccounts] hata:', err && err.message ? err.message : err);
  }
}

function saveAccounts() {
  try {
    fs.writeFileSync(
      ACCOUNTS_FILE,
      JSON.stringify({ accounts: waAccounts }, null, 2),
      'utf8'
    );
  } catch (err) {
    console.error('[saveAccounts] hata:', err && err.message ? err.message : err);
  }
}

function extractGroupMemberCount(g) {
  if (Array.isArray(g?.participants) && g.participants.length > 0) {
    return g.participants.length;
  }
  const num = Number(g?.size ?? g?.participantsCount ?? 0);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function mergeGroupEntry(mapById, rawItem) {
  if (!rawItem) return;
  const id = String(rawItem.id || rawItem.jid || rawItem.chatId || '').trim();
  if (!id || !id.endsWith('@g.us')) return;

  const prev = mapById.get(id);
  const candidateName = String(
    rawItem.subject || rawItem.name || rawItem.title || rawItem.notify || ''
  ).trim();
  const nextName =
    candidateName && !candidateName.endsWith('@g.us')
      ? candidateName
      : (prev && prev.name && !prev.name.endsWith('@g.us') ? prev.name : id);

  const nextMembers = Math.max(
    prev ? prev.members || 0 : 0,
    extractGroupMemberCount(rawItem)
  );

  mapById.set(id, {
    id,
    name: nextName,
    members: nextMembers
  });
}

async function refreshGroupsForAccount(accountId) {
  const acc = waAccounts.find((a) => a.id === accountId);
  const holder = sessionsMap.get(accountId);
  if (!acc || !holder || !holder.sock) {
    return holder ? holder.groups || [] : [];
  }

  // Bağlantı açıksa veya sock hazırsa grup çekmeyi dene
  if (!holder.connected && !holder.sock.user) {
    return holder.groups || [];
  }

  const merged = new Map();
  for (const existing of holder.groups || []) {
    mergeGroupEntry(merged, existing);
  }

  const errors = [];

  // 1) Tüm katılınan grupları tek seferde çek
  if (typeof holder.sock.groupFetchAllParticipating === 'function') {
    try {
      const rawMap = await holder.sock.groupFetchAllParticipating();
      const entries = Array.isArray(rawMap)
        ? rawMap
        : Object.values(rawMap || {});
      for (const g of entries) {
        mergeGroupEntry(merged, g);
      }
    } catch (err) {
      errors.push(err && err.message ? err.message : String(err));
    }
  }

  // 2) Store / chats üzerinden yakalanan @g.us grupları ekle
  try {
    const storeChats = holder.sock.store?.chats;
    if (storeChats) {
      const items = typeof storeChats.all === 'function'
        ? storeChats.all()
        : (typeof storeChats.values === 'function'
            ? Array.from(storeChats.values())
            : Object.values(storeChats));
      for (const ch of items || []) {
        if (ch && String(ch.id || '').endsWith('@g.us')) {
          mergeGroupEntry(merged, ch);
        }
      }
    }
  } catch (_) {}

  // 3) Eksik metadata veya 0 sonuç varsa tek tek groupMetadata ile zenginleştir
  if (typeof holder.sock.groupMetadata === 'function' && merged.size > 0) {
    const idsToCheck = Array.from(merged.values())
      .filter((g) => !g.name || g.name.endsWith('@g.us') || g.members === 0)
      .slice(0, 25);

    for (const item of idsToCheck) {
      try {
        const meta = await holder.sock.groupMetadata(item.id);
        if (meta) {
          mergeGroupEntry(merged, { ...meta, id: item.id });
        }
      } catch (_) {}
    }
  }

  const list = Array.from(merged.values()).sort((a, b) =>
    a.name.localeCompare(b.name, 'tr')
  );

  if (list.length > 0) {
    holder.groups = list;
    holder.lastError = '';
    holder.lastSync = new Date().toLocaleTimeString('tr-TR');
    return list;
  }

  // Hâlâ boşsa kısa süre sonra tekrar denemek için son hatayı kaydet
  if (errors.length > 0) {
    holder.lastError = `Gruplar alınıyor: ${errors[0]}`;
  } else if (!holder.groups || holder.groups.length === 0) {
    holder.lastError = 'Grup listesi senkronize ediliyor, bir kaç saniye sonra Gruplar butonuna bas.';
  }
  return holder.groups || [];
}

// Hesap bazında eşzamanlı bağlantı kilitleri ve zamanlayıcıları
const activeStartPromises = new Map();
const reconnectTimers = new Map();

function clearReconnectTimer(accountId) {
  const t = reconnectTimers.get(accountId);
  if (t) {
    clearTimeout(t);
    reconnectTimers.delete(accountId);
  }
}

function scheduleSafeReconnect(accountId, delayMs = 2500) {
  clearReconnectTimer(accountId);
  const holder = sessionsMap.get(accountId);
  if (!holder || holder.manualStop) return;
  holder.reconnecting = true;
  const timer = setTimeout(() => {
    reconnectTimers.delete(accountId);
    const cur = sessionsMap.get(accountId);
    if (!cur || cur.manualStop || cur.connected) {
      if (cur) cur.reconnecting = false;
      return;
    }
    startWhatsAppSocket(accountId, { requestPairingCode: false }).catch(() => {});
  }, delayMs);
  reconnectTimers.set(accountId, timer);
}

async function withTimeout(promise, ms, label = 'İşlem zaman aşımı') {
  let timerId;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => reject(new Error(label)), ms);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timerId);
  }
}

async function startWhatsAppSocket(accountId, opts = {}) {
  const acc = waAccounts.find((a) => a.id === accountId);
  if (!acc) return null;

  const requestCode = Boolean(opts.requestPairingCode);

  // Halihazırda devam eden bir başlatma varsa (kod istenmiyorsa) aynı promise'i paylaş
  if (activeStartPromises.has(accountId) && !requestCode) {
    return activeStartPromises.get(accountId);
  }

  const runPromise = (async () => {
    clearReconnectTimer(accountId);

    const holder = sessionsMap.get(accountId) || {
      sock: null,
      connected: false,
      paired: false,
      pairingCode: '',
      user: null,
      groups: [],
      lastError: '',
      lastSync: '',
      manualStop: false,
      reconnecting: false
    };

    holder.reconnecting = true;
    holder.manualStop = false;
    sessionsMap.set(accountId, holder);

    try {
      if (holder.sock) {
        try {
          holder.sock.ev.removeAllListeners();
          if (typeof holder.sock.end === 'function') {
            holder.sock.end(undefined);
          } else if (typeof holder.sock.ws?.close === 'function') {
            holder.sock.ws.close();
          }
        } catch (_) {}
        holder.sock = null;
      }

      const authDir = getAccountAuthDir(acc.id);
      if (requestCode) {
        try {
          holder.connected = false;
          holder.paired = false;
          holder.pairingCode = '';
          fs.rmSync(authDir, { recursive: true, force: true });
          fs.mkdirSync(authDir, { recursive: true });
        } catch (_) {}
      }

      const baileys = await withTimeout(loadBaileys(), 15000, 'Baileys yüklenemedi');
      const makeWASocket = baileys.default || baileys.makeWASocket;
      const {
        useMultiFileAuthState,
        DisconnectReason,
        fetchLatestBaileysVersion,
        makeCacheableSignalKeyStore
      } = baileys;

      const { state, saveCreds } = await withTimeout(
        useMultiFileAuthState(authDir),
        15000,
        'Oturum dosyaları okunamadı'
      );

      let version = undefined;
      try {
        if (typeof fetchLatestBaileysVersion === 'function') {
          const vRes = await withTimeout(
            fetchLatestBaileysVersion(),
            6000,
            'Sürüm sorgusu zaman aşımı'
          );
          if (vRes && vRes.version) version = vRes.version;
        }
      } catch (_) {}

      const authPayload =
        typeof makeCacheableSignalKeyStore === 'function'
          ? {
              creds: state.creds,
              keys: makeCacheableSignalKeyStore(state.keys, logger)
            }
          : state;

      const getMessage = async () => ({ conversation: '' });

      const sock = makeWASocket({
        version,
        auth: authPayload,
        logger,
        printQRInTerminal: false,
        browser: ['Mac OS', 'Chrome', '131.0.0.0'],
        syncFullHistory: false,
        markOnlineOnConnect: false,
        connectTimeoutMs: 45000,
        defaultQueryTimeoutMs: 45000,
        keepAliveIntervalMs: 20000,
        retryRequestDelayMs: 500,
        getMessage
      });

      holder.sock = sock;
      holder.paired = Boolean(state && state.creds && state.creds.registered);

      sock.ev.on('creds.update', async () => {
        try {
          await saveCreds();
          if (sock.authState && sock.authState.creds) {
            holder.paired = Boolean(sock.authState.creds.registered);
          }
        } catch (e) {
          console.error('[creds.update] hata:', e && e.message ? e.message : e);
        }
      });

      sock.ev.on('connection.update', async (update) => {
        // Eski soketten gelen geç olayları yoksay
        if (holder.sock !== sock) return;
        const { connection, lastDisconnect } = update || {};

        if (connection === 'open') {
          clearReconnectTimer(acc.id);
          holder.connected = true;
          holder.paired = true;
          holder.pairingCode = '';
          holder.lastError = '';
          holder.reconnecting = false;
          const me = sock.user || {};
          holder.user = {
            id: me.id || '',
            name: me.name || me.verifiedName || acc.phone
          };
          refreshGroupsForAccount(acc.id).catch(() => {});
          setTimeout(() => {
            if (holder.connected) {
              refreshGroupsForAccount(acc.id).catch(() => {});
            }
          }, 2500);
          return;
        }

        if (connection === 'close') {
          holder.connected = false;
          const errObj = lastDisconnect?.error;
          const statusCode =
            errObj?.output?.statusCode ??
            errObj?.statusCode ??
            0;
          const rawReason = String(
            errObj?.output?.payload?.message ||
            errObj?.message ||
            ''
          ).trim();

          const loggedOut =
            DisconnectReason && statusCode === DisconnectReason.loggedOut;
          const restartRequired =
            DisconnectReason && statusCode === DisconnectReason.restartRequired;

          if (restartRequired) {
            holder.reconnecting = false;
            if (!holder.manualStop) {
              holder.lastError = 'Eşleştirme tamamlanıyor, oturum yenileniyor...';
              scheduleSafeReconnect(acc.id, 1200);
            }
            return;
          }

          if (statusCode === 405 || loggedOut) {
            const wasPaired = holder.paired;
            holder.paired = false;
            holder.pairingCode = '';
            holder.reconnecting = false;
            clearReconnectTimer(acc.id);
            try {
              fs.rmSync(authDir, { recursive: true, force: true });
              fs.mkdirSync(authDir, { recursive: true });
            } catch (_) {}
            holder.lastError = loggedOut
              ? 'Oturum sıfırlandı. Yeni eşleştirme kodu alabilirsiniz.'
              : (wasPaired
                  ? 'WhatsApp bağlantıyı reddetti (Kod 405). Yeni eşleştirme kodu alın.'
                  : 'Bağlantı kapandı (Kod 405). Yeni Kod butonuna basıp tekrar deneyin.');
            return;
          }

          holder.reconnecting = false;
          if (!holder.manualStop) {
            const detail = rawReason ? ` (${rawReason})` : (statusCode ? ` (Kod ${statusCode})` : '');
            holder.lastError = `Bağlantı koptu${detail} — yeniden bağlanılıyor...`;
            scheduleSafeReconnect(acc.id, 3000);
          }
        }
      });

      if (requestCode && typeof sock.requestPairingCode === 'function') {
        // Soket açılana kadar en fazla 8 saniye bekle
        for (let w = 0; w < 16; w++) {
          if (holder.connected || holder.lastError) break;
          const wsReady = sock.ws && (sock.ws.isOpen || sock.ws.readyState === 1);
          if (wsReady) break;
          await sleep(500);
        }

        let codeGenerated = '';
        let lastCodeErr = null;
        for (let attempt = 1; attempt <= 4; attempt++) {
          if (holder.connected) break;
          try {
            const raw = await withTimeout(
              sock.requestPairingCode(acc.phone),
              10000,
              'Kod isteği zaman aşımı'
            );
            if (raw) {
              codeGenerated = formatPairingCode(raw);
              break;
            }
          } catch (err) {
            lastCodeErr = err;
            const st = err?.output?.statusCode || err?.statusCode || '';
            const msg = err?.message || String(err);
            holder.lastError = `Kod deneme ${attempt}/4: ${msg}${st ? ' (' + st + ')' : ''}`;
            await sleep(1200);
          }
        }

        if (!codeGenerated && lastCodeErr && !holder.connected) {
          const st = lastCodeErr?.output?.statusCode || lastCodeErr?.statusCode || '';
          const msg = lastCodeErr?.message || String(lastCodeErr);
          holder.lastError = `Eşleştirme kodu alınamadı: ${msg}${st ? ' [Kod: ' + st + ']' : ''}`;
        }
        holder.pairingCode = codeGenerated;
        if (codeGenerated) holder.lastError = '';
      }

      holder.reconnecting = false;
      return holder;
    } catch (err) {
      holder.reconnecting = false;
      holder.lastError = `Bağlantı hatası: ${err && err.message ? err.message : err}`;
      if (!holder.manualStop && holder.paired && !requestCode) {
        scheduleSafeReconnect(acc.id, 4000);
      }
      return holder;
    } finally {
      activeStartPromises.delete(accountId);
    }
  })();

  activeStartPromises.set(accountId, runPromise);
  return runPromise;
}

function initAllAccounts() {
  loadAccounts();
  for (const acc of waAccounts) {
    startWhatsAppSocket(acc.id, { requestPairingCode: false }).catch((e) => {
      console.error('[initAccount] hata:', e && e.message ? e.message : e);
    });
  }
}

setInterval(async () => {
  for (const acc of waAccounts) {
    try {
      const h = sessionsMap.get(acc.id);
      if (!h || (!h.connected && !h.reconnecting && !h.manualStop && h.paired)) {
        await startWhatsAppSocket(acc.id, { requestPairingCode: false });
      } else if (h && h.connected && (!h.groups || h.groups.length === 0)) {
        await refreshGroupsForAccount(acc.id);
      }
    } catch (e) {
      console.error('[keepAlive] hata:', e && e.message ? e.message : e);
    }
  }
}, 30 * 1000);

function normalizeGroupJid(rawTarget) {
  const val = String(rawTarget || '').trim();
  if (!val) throw new Error('Grup seçin veya Grup JID girin.');
  if (val.endsWith('@g.us')) return val;
  if (/^[0-9]+-[0-9]+$/.test(val) || /^[0-9]{15,}$/.test(val)) {
    return `${val}@g.us`;
  }
  return val;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendWhatsAppGroupMessage(accountId, targetGroupJid, textLine, photoPath, typingSec = 0) {
  let holder = sessionsMap.get(accountId);
  if (!holder || !holder.connected || !holder.sock) {
    holder = await startWhatsAppSocket(accountId, { requestPairingCode: false });
    for (let i = 0; i < 8; i++) {
      const cur = sessionsMap.get(accountId);
      if (cur && cur.connected && cur.sock) {
        holder = cur;
        break;
      }
      await sleep(1000);
    }
  }

  if (!holder || !holder.sock) {
    throw new Error('WhatsApp oturumu bağlı değil');
  }

  const jid = normalizeGroupJid(targetGroupJid);
  const waitTypingMs = Math.max(0, Number(typingSec) || 0) * 1000;

  // WhatsApp gerçek "yazıyor..." (composing) efekti
  if (waitTypingMs > 0 && typeof holder.sock.sendPresenceUpdate === 'function') {
    try {
      await holder.sock.presenceSubscribe(jid).catch(() => {});
      await holder.sock.sendPresenceUpdate('composing', jid);
      await sleep(waitTypingMs);
      await holder.sock.sendPresenceUpdate('paused', jid).catch(() => {});
    } catch (_) {}
  }

  let payload;
  if (photoPath && fs.existsSync(photoPath)) {
    payload = {
      image: fs.readFileSync(photoPath),
      caption: textLine || undefined
    };
  } else {
    payload = { text: textLine || ' ' };
  }

  await holder.sock.sendMessage(jid, payload);
}

function stopJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) return;
  job.stopRequested = true;
  job.sending = false;
  job.typingActive = false;
  if (job.timer) {
    clearTimeout(job.timer);
    job.timer = null;
  }
  job.lastLog = `Durduruldu (Gönderilen: ${job.sentCount})`;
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
  const accounts = waAccounts.map((acc) => {
    const info = sessionsMap.get(acc.id) || {};
    return {
      id: acc.id,
      label: acc.label,
      phone: acc.phone,
      connected: Boolean(info.connected),
      paired: Boolean(info.paired),
      pairingCode: info.pairingCode || '',
      user: info.user || null,
      groups: info.groups || [],
      lastError: info.lastError || '',
      lastSync: info.lastSync || ''
    };
  });

  const jobList = Array.from(jobs.values()).map((j) => ({
    id: j.id,
    accountId: j.accountId,
    accountLabel: j.accountLabel,
    targetGroupId: j.targetGroupId,
    targetLabel: j.targetLabel,
    speedSec: j.speedSec,
    typingSec: j.typingSec,
    typingActive: Boolean(j.typingActive),
    hasPhoto: Boolean(j.photoPath),
    photoUrl: j.photoUrl || '',
    sending: j.sending,
    loopCount: j.loopCount,
    currentIndex: j.currentIndex,
    totalMessages: j.lines.length,
    sentCount: j.sentCount,
    lastLog: j.lastLog
  }));

  res.json({ accounts, jobs: jobList });
});

app.post('/api/pair-account', async (req, res) => {
  try {
    const label = String(req.body.label || '').trim();
    const phone = normalizePhone(req.body.phone);

    let acc = waAccounts.find((a) => a.phone === phone);
    if (!acc) {
      acc = {
        id: `wa_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        label: label || `+${phone}`,
        phone
      };
      waAccounts.push(acc);
      saveAccounts();
    } else if (label) {
      acc.label = label;
      saveAccounts();
    }

    const holder = await startWhatsAppSocket(acc.id, { requestPairingCode: true });
    res.json({
      ok: true,
      accountId: acc.id,
      phone: acc.phone,
      pairingCode: (holder && holder.pairingCode) || '',
      connected: Boolean(holder && holder.connected),
      paired: Boolean(holder && holder.paired),
      error: (holder && holder.lastError) || ''
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: err && err.message ? err.message : String(err) });
  }
});

app.post('/api/refresh-groups', async (req, res) => {
  const accountId = String(req.body.accountId || '').trim();
  if (!accountId) {
    return res.status(400).json({ ok: false, error: 'Hesap seçin.' });
  }
  let holder = sessionsMap.get(accountId);
  if (!holder || (!holder.connected && !holder.reconnecting && !holder.sock)) {
    holder = await startWhatsAppSocket(accountId, { requestPairingCode: false });
  }
  const groups = await refreshGroupsForAccount(accountId);
  holder = sessionsMap.get(accountId) || holder;
  res.json({
    ok: true,
    groups,
    connected: Boolean(holder && (holder.connected || holder.sock?.user)),
    error: groups.length > 0 ? '' : ((holder && holder.lastError) || '')
  });
});

app.post('/api/delete-account', (req, res) => {
  const id = String(req.body.id || '');
  for (const [jid, job] of jobs.entries()) {
    if (job.accountId === id) {
      stopJob(jid);
      jobs.delete(jid);
    }
  }
  const holder = sessionsMap.get(id);
  if (holder) {
    holder.manualStop = true;
    try {
      holder.sock?.ev?.removeAllListeners();
      holder.sock?.ws?.close();
    } catch (_) {}
  }
  sessionsMap.delete(id);
  waAccounts = waAccounts.filter((a) => a.id !== id);
  saveAccounts();
  try {
    fs.rmSync(path.join(AUTH_BASE_DIR, id), { recursive: true, force: true });
  } catch (_) {}
  res.json({ ok: true });
});

app.post('/api/job/start', async (req, res) => {
  try {
    const jobId = String(req.body.jobId || '').trim() || `wajob_${Date.now()}`;
    const accountId = String(req.body.accountId || '').trim();
    const groupId = String(req.body.groupId || '').trim();
    const customGroupId = String(req.body.customGroupId || '').trim();
    const speedSec = Number(req.body.speedSec);
    const typingSec = Math.max(0, Number(req.body.typingSec) || 0);
    const rawText = String(req.body.messagesText || '');
    const photoFilename = String(req.body.photoFilename || '').trim();

    if (!accountId) {
      return res.status(400).json({ ok: false, error: 'Önce bir WhatsApp hesabı seçin.' });
    }
    const acc = waAccounts.find((a) => a.id === accountId);
    if (!acc) {
      return res.status(400).json({ ok: false, error: 'Hesap bulunamadı.' });
    }

    const rawTarget = groupId || customGroupId;
    if (!rawTarget) {
      return res.status(400).json({ ok: false, error: 'Listeden bir grup seçin veya Grup JID girin.' });
    }
    const targetGroupId = normalizeGroupJid(rawTarget);

    if (!Number.isFinite(speedSec) || speedSec <= 0) {
      return res.status(400).json({ ok: false, error: 'Geçerli bir gönderim aralığı (saniye) girin.' });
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

    const lines = rawText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    if (!photoPath && lines.length === 0) {
      return res.status(400).json({ ok: false, error: 'En az 1 mesaj satırı girin veya fotoğraf seçin.' });
    }

    const effectiveLines = lines.length > 0 ? lines : [''];
    const info = sessionsMap.get(accountId);
    const grp = ((info && info.groups) || []).find((g) => String(g.id) === String(targetGroupId));
    const targetLabel = grp ? `${grp.name}` : targetGroupId;

    if (jobs.has(jobId)) {
      stopJob(jobId);
    }

    const job = {
      id: jobId,
      accountId,
      accountLabel: acc.label,
      targetGroupId,
      targetLabel,
      speedSec,
      typingSec,
      typingActive: false,
      lines: effectiveLines,
      photoPath,
      photoUrl,
      sending: true,
      stopRequested: false,
      timer: null,
      loopCount: 1,
      currentIndex: 0,
      sentCount: 0,
      lastLog: `Başladı (${acc.label} -> ${targetLabel}, aralık: ${speedSec}s${typingSec > 0 ? ', yazıyor: ' + typingSec + 's' : ''})`
    };

    jobs.set(jobId, job);
    res.json({ ok: true, jobId });

    const scheduleNext = (nextIdx, delaySec) => {
      if (job.stopRequested) {
        job.sending = false;
        job.typingActive = false;
        return;
      }
      if (job.timer) clearTimeout(job.timer);
      const ms = Math.max(0.5, Number(delaySec) || job.speedSec) * 1000;
      job.timer = setTimeout(() => {
        runStep(nextIdx).catch((e) => {
          console.error('[runStep] hata:', e && e.message ? e.message : e);
          if (!job.stopRequested) {
            job.sending = true;
            scheduleNext(nextIdx + 1, job.speedSec);
          }
        });
      }, ms);
    };

    const runStep = async (idx) => {
      if (job.stopRequested) {
        job.sending = false;
        job.typingActive = false;
        return;
      }

      if (idx >= job.lines.length) {
        job.loopCount += 1;
        idx = 0;
      }

      job.currentIndex = idx + 1;
      const textLine = job.lines[idx];

      if (job.typingSec > 0) {
        job.typingActive = true;
        job.lastLog = `[Tur ${job.loopCount} | ${idx + 1}/${job.lines.length}] Yazıyor... (${job.typingSec}s)`;
      }

      try {
        await sendWhatsAppGroupMessage(
          job.accountId,
          job.targetGroupId,
          textLine,
          job.photoPath,
          job.typingSec
        );
        job.typingActive = false;
        if (job.stopRequested) return;
        job.sentCount += 1;
        const labelText = job.photoPath
          ? (textLine ? `Fotoğraf + Metin (${textLine})` : 'Fotoğraf')
          : textLine;
        job.lastLog = `[Tur ${job.loopCount} | ${idx + 1}/${job.lines.length}] Gönderildi: ${labelText}`;
      } catch (err) {
        job.typingActive = false;
        const reason = err && err.message ? err.message : String(err);
        job.lastLog = `[Tur ${job.loopCount} | ${idx + 1}/${job.lines.length}] Tekrar deneniyor (${reason})`;
      }

      if (!job.stopRequested) {
        job.sending = true;
        scheduleNext(idx + 1, job.speedSec);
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
  stopJob(String(req.body.jobId || ''));
  res.json({ ok: true });
});

app.post('/api/job/remove', (req, res) => {
  const jobId = String(req.body.jobId || '');
  stopJob(jobId);
  jobs.delete(jobId);
  res.json({ ok: true });
});

app.get('/', (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>WhatsApp Grup Mesaj Paneli</title>
<style>
  :root {
    --bg: #080c0a;
    --surface: #101713;
    --card: #151f19;
    --border: #233329;
    --border-hi: #34523f;
    --text: #f2f7f4;
    --muted: #94a89c;
    --wa: #16a34a;
    --wa-hi: #15803d;
    --wa-soft: rgba(22, 163, 74, 0.14);
    --stop: #dc2626;
    --stop-hi: #b91c1c;
    --code-bg: #0a140e;
    --code-fg: #4ade80;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  body {
    background: var(--bg);
    color: var(--text);
    min-height: 100vh;
    padding: 20px 14px 44px;
  }
  .wrap {
    max-width: 940px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .topbar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 12px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 16px 20px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .brand-dot {
    width: 11px;
    height: 11px;
    border-radius: 50%;
    background: var(--code-fg);
    box-shadow: 0 0 10px rgba(74, 222, 128, 0.6);
  }
  .brand h1 {
    font-size: 18px;
    font-weight: 700;
  }
  .chip {
    font-size: 12px;
    font-weight: 600;
    color: var(--code-fg);
    background: var(--wa-soft);
    border: 1px solid rgba(74, 222, 128, 0.3);
    padding: 6px 12px;
    border-radius: 999px;
  }
  .panel {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 18px;
  }
  .panel-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 10px;
    margin-bottom: 14px;
  }
  .panel-title {
    font-size: 15px;
    font-weight: 600;
  }
  .panel-sub {
    font-size: 12.5px;
    color: var(--muted);
    margin-top: 2px;
  }
  .acc-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
    margin-bottom: 14px;
  }
  .acc-card {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 10px;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 11px;
    padding: 12px 14px;
  }
  .acc-info {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: var(--code-fg);
  }
  .dot.wait {
    background: #facc15;
  }
  .code-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 12px;
    background: var(--code-bg);
    border: 1px solid var(--wa);
    border-radius: 12px;
    padding: 14px 16px;
    margin-bottom: 14px;
  }
  .code-value {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 22px;
    font-weight: 800;
    letter-spacing: 3px;
    color: var(--code-fg);
  }
  .form-row-2 {
    display: grid;
    grid-template-columns: 1fr 1.2fr;
    gap: 10px;
    margin-bottom: 10px;
  }
  @media (max-width: 640px) {
    .form-row-2 { grid-template-columns: 1fr; }
  }
  .row {
    display: flex;
    gap: 10px;
    flex-wrap: wrap;
    margin-bottom: 10px;
  }
  .row:last-child { margin-bottom: 0; }
  .field-col {
    display: flex;
    flex-direction: column;
    gap: 4px;
    flex: 1;
    min-width: 110px;
  }
  .field-lbl {
    font-size: 11.5px;
    color: var(--muted);
    padding-left: 2px;
  }
  input, select, textarea {
    background: var(--bg);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 10px 12px;
    font-size: 14px;
    outline: none;
    width: 100%;
  }
  input:focus, select:focus, textarea:focus {
    border-color: var(--border-hi);
  }
  input, select {
    flex: 1;
    min-width: 120px;
  }
  textarea {
    width: 100%;
    min-height: 105px;
    resize: vertical;
    line-height: 1.5;
  }
  button {
    border: none;
    border-radius: 10px;
    padding: 10px 15px;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    color: #fff;
    background: var(--card);
    transition: background 0.15s ease, opacity 0.15s ease;
  }
  button:disabled { opacity: 0.6; cursor: not-allowed; }
  .btn-wa { background: var(--wa); }
  .btn-wa:hover { background: var(--wa-hi); }
  .btn-stop { background: var(--stop); }
  .btn-stop:hover { background: var(--stop-hi); }
  .btn-ghost {
    background: var(--card);
    border: 1px solid var(--border);
    color: var(--text);
  }
  .btn-ghost:hover { border-color: var(--border-hi); }
  .jobs-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(400px, 1fr));
    gap: 14px;
  }
  @media (max-width: 500px) {
    .jobs-grid { grid-template-columns: 1fr; }
  }
  .job-card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 13px;
    padding: 15px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .job-card.running {
    border-color: var(--wa);
    box-shadow: 0 0 0 1px rgba(22, 163, 74, 0.25);
  }
  .job-top {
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
    background: var(--surface);
    border: 1px solid var(--border);
    color: var(--muted);
  }
  .badge.live {
    color: var(--code-fg);
    background: var(--wa-soft);
    border-color: rgba(74, 222, 128, 0.35);
  }
  .typing-dots {
    display: inline-flex;
    align-items: center;
    gap: 3px;
  }
  .typing-dots span {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--code-fg);
    animation: waBlink 1.1s infinite ease-in-out;
  }
  .typing-dots span:nth-child(2) { animation-delay: 0.18s; }
  .typing-dots span:nth-child(3) { animation-delay: 0.36s; }
  @keyframes waBlink {
    0%, 80%, 100% { opacity: 0.25; transform: translateY(0); }
    40% { opacity: 1; transform: translateY(-2px); }
  }
  .photo-bar {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    background: var(--bg);
    border: 1px dashed var(--border);
    border-radius: 10px;
    padding: 9px 12px;
  }
  .photo-thumb {
    width: 44px;
    height: 44px;
    object-fit: cover;
    border-radius: 7px;
    border: 1px solid var(--border);
  }
  .photo-text {
    font-size: 12.5px;
    color: var(--muted);
    flex: 1;
  }
  .log-line {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 9px;
    padding: 9px 11px;
    font-size: 12.5px;
    color: var(--muted);
    word-break: break-word;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .hidden { display: none !important; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="topbar">
      <div class="brand">
        <div class="brand-dot"></div>
        <h1>WhatsApp Grup Mesaj Paneli</h1>
      </div>
      <div class="chip">Eşleştirme Kodu &bull; Oto Grup &bull; Yazıyor Efekti &bull; Kesintisiz Döngü</div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <div>
          <div class="panel-title">WhatsApp Hesabı (Eşleştirme Kodu ile Giriş)</div>
          <div class="panel-sub">Telefon numaranı gir, 8 haneli eşleştirme kodunu WhatsApp &gt; Bağlı Cihazlar &gt; Cihaz Bağla &gt; Telefon numarasıyla bağla kısmına yaz.</div>
        </div>
      </div>

      <div id="codeBanner" class="code-banner hidden">
        <div>
          <div style="font-size: 12px; color: var(--muted);">Eşleştirme Kodu (<span id="codePhoneText"></span>)</div>
          <div id="pairingCodeDisplay" class="code-value">---- ----</div>
        </div>
        <button id="copyCodeBtn" class="btn-wa" type="button">Kodu Kopyala</button>
      </div>

      <div id="accountsList" class="acc-list"></div>

      <div class="form-row-2">
        <input id="labelInput" type="text" placeholder="Hesap adı (ör: Ana WP)" />
        <input id="phoneInput" type="tel" placeholder="Telefon (ör: 905551234567)" />
      </div>
      <div class="row">
        <button id="pairBtn" class="btn-wa" type="button">Eşleştirme Kodu Al</button>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <div>
          <div class="panel-title">Grup Mesaj Görevleri</div>
          <div class="panel-sub">Mesaj öncesi "Yazıyor..." efekti aktif; sen durdurmadıkça bot kendi kendine kapanmaz ve aralıklar düzenli çalışır.</div>
        </div>
        <button id="addJobBtn" class="btn-wa" type="button">+ Yeni Görev</button>
      </div>

      <div id="jobsGrid" class="jobs-grid"></div>
    </div>
  </div>

<script>
  const $ = (id) => document.getElementById(id);
  let accountsCache = [];
  let lastAccountsSig = '';
  let jobSeq = 0;

  async function reqJson(url, payload) {
    const res = await fetch(url, {
      method: payload ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: payload ? JSON.stringify(payload) : undefined
    });
    return res.json();
  }

  function showPairingCode(code, phone) {
    if (!code) return;
    $('pairingCodeDisplay').textContent = code;
    $('codePhoneText').textContent = phone ? ('+' + phone) : '';
    $('codeBanner').classList.remove('hidden');
  }

  $('copyCodeBtn').addEventListener('click', async () => {
    const txt = $('pairingCodeDisplay').textContent.trim();
    if (!txt || txt === '---- ----') return;
    try {
      await navigator.clipboard.writeText(txt);
      $('copyCodeBtn').textContent = 'Kopyalandı';
      setTimeout(() => { $('copyCodeBtn').textContent = 'Kodu Kopyala'; }, 1500);
    } catch (_) {}
  });

  function fillAccountSelect(selectEl) {
    const prev = selectEl.value;
    selectEl.innerHTML = '';
    if (!accountsCache.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'Önce eşleştirme kodu ile hesap bağlayın';
      selectEl.appendChild(opt);
      return;
    }
    for (const acc of accountsCache) {
      const opt = document.createElement('option');
      opt.value = acc.id;
      const st = acc.connected ? 'Bağlı' : (acc.paired ? 'Yeniden Bağlanıyor' : 'Kod Bekleniyor');
      opt.textContent = \`\${acc.label} (+\${acc.phone}) — \${st}\`;
      selectEl.appendChild(opt);
    }
    if (prev && accountsCache.some((a) => a.id === prev)) {
      selectEl.value = prev;
    }
  }

  function fillGroupSelect(groupEl, accountId, keepVal) {
    const prev = keepVal !== undefined ? keepVal : groupEl.value;
    const acc = accountsCache.find((a) => a.id === accountId);
    const groups = (acc && acc.groups) || [];
    groupEl.innerHTML = '';

    const firstOpt = document.createElement('option');
    firstOpt.value = '';
    firstOpt.textContent = groups.length
      ? \`Otomatik Çekilen Gruplar (\${groups.length})\`
      : 'Grup seçin veya aşağıya Grup JID yazın';
    groupEl.appendChild(firstOpt);

    for (const g of groups) {
      const opt = document.createElement('option');
      opt.value = g.id;
      opt.textContent = g.members ? \`\${g.name} (\${g.members} üye)\` : g.name;
      groupEl.appendChild(opt);
    }

    if (prev && groups.some((g) => String(g.id) === String(prev))) {
      groupEl.value = prev;
    }
  }

  function createJobCard(presetId = null) {
    jobSeq += 1;
    const jobId = presetId || ('wajob_' + Date.now().toString(36) + '_' + jobSeq);

    const card = document.createElement('div');
    card.className = 'job-card';
    card.dataset.jobId = jobId;
    card.dataset.photoFilename = '';

    card.innerHTML = \`
      <div class="job-top">
        <span class="badge" data-role="badge">HAZIR</span>
        <button type="button" class="btn-ghost" style="padding: 5px 10px; font-size: 12px;" data-role="remove">Sil</button>
      </div>

      <div class="row">
        <select data-role="accSelect"></select>
        <button type="button" class="btn-ghost" style="padding: 8px 12px; font-size: 12.5px;" data-role="syncGroups">Grupları Çek</button>
      </div>

      <div class="row">
        <select data-role="groupSelect"></select>
      </div>

      <div class="row">
        <div class="field-col" style="flex: 2;">
          <span class="field-lbl">Manuel Grup JID (İsteğe bağlı)</span>
          <input type="text" data-role="manualGroup" placeholder="1203630...@g.us" />
        </div>
        <div class="field-col">
          <span class="field-lbl">Aralık (sn)</span>
          <input type="number" step="0.5" min="0.5" data-role="interval" value="10" />
        </div>
        <div class="field-col">
          <span class="field-lbl">Yazıyor (sn)</span>
          <input type="number" step="0.5" min="0" max="30" data-role="typingSec" value="2" />
        </div>
      </div>

      <div class="photo-bar">
        <img class="photo-thumb hidden" data-role="thumb" alt="Önizleme" />
        <div class="photo-text" data-role="mediaLabel">Fotoğraf eklenmedi (İsteğe bağlı)</div>
        <input type="file" accept="image/*" class="hidden" data-role="fileInput" />
        <button type="button" class="btn-ghost" style="padding: 7px 11px; font-size: 12.5px;" data-role="pickFile">Fotoğraf Seç</button>
        <button type="button" class="btn-ghost hidden" style="padding: 7px 10px; font-size: 12.5px; color: #fca5a5;" data-role="clearFile">Kaldır</button>
      </div>

      <div class="row">
        <textarea data-role="msgInput" placeholder="Her satıra bir mesaj yaz (Liste bitince başa döner):&#10;Merhaba grup!&#10;Yeni mesaj sıradaki"></textarea>
      </div>

      <div class="row">
        <button type="button" class="btn-wa" style="flex: 1;" data-role="startBtn">Başlat</button>
        <button type="button" class="btn-stop" style="flex: 1;" data-role="stopBtn">Durdur</button>
      </div>

      <div class="log-line" data-role="log">Beklemede</div>
    \`;

    const accSelect = card.querySelector('[data-role="accSelect"]');
    const groupSelect = card.querySelector('[data-role="groupSelect"]');

    fillAccountSelect(accSelect);
    if (accountsCache.length >= jobSeq) {
      accSelect.value = accountsCache[jobSeq - 1].id;
    }
    fillGroupSelect(groupSelect, accSelect.value);

    accSelect.addEventListener('change', async () => {
      fillGroupSelect(groupSelect, accSelect.value, '');
      if (accSelect.value) {
        await reqJson('/api/refresh-groups', { accountId: accSelect.value });
        lastAccountsSig = '';
        await pollStatus();
        fillGroupSelect(groupSelect, accSelect.value);
      }
    });

    card.querySelector('[data-role="syncGroups"]').addEventListener('click', async () => {
      if (!accSelect.value) return;
      await reqJson('/api/refresh-groups', { accountId: accSelect.value });
      lastAccountsSig = '';
      await pollStatus();
      fillGroupSelect(groupSelect, accSelect.value);
    });

    const fileInput = card.querySelector('[data-role="fileInput"]');
    const pickFile = card.querySelector('[data-role="pickFile"]');
    const clearFile = card.querySelector('[data-role="clearFile"]');
    const thumb = card.querySelector('[data-role="thumb"]');
    const mediaLabel = card.querySelector('[data-role="mediaLabel"]');

    pickFile.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      mediaLabel.textContent = 'Yükleniyor...';
      const fd = new FormData();
      fd.append('photo', file);
      const res = await fetch('/api/upload-photo', { method: 'POST', body: fd });
      const data = await res.json();
      if (!data.ok) {
        mediaLabel.textContent = 'Yükleme hatası';
        return alert(data.error);
      }
      card.dataset.photoFilename = data.filename;
      thumb.src = data.photoUrl;
      thumb.classList.remove('hidden');
      clearFile.classList.remove('hidden');
      mediaLabel.textContent = file.name;
    });

    clearFile.addEventListener('click', () => {
      card.dataset.photoFilename = '';
      fileInput.value = '';
      thumb.src = '';
      thumb.classList.add('hidden');
      clearFile.classList.add('hidden');
      mediaLabel.textContent = 'Fotoğraf eklenmedi (İsteğe bağlı)';
    });

    card.querySelector('[data-role="startBtn"]').addEventListener('click', async () => {
      const r = await reqJson('/api/job/start', {
        jobId,
        accountId: accSelect.value,
        groupId: groupSelect.value.trim(),
        customGroupId: card.querySelector('[data-role="manualGroup"]').value.trim(),
        speedSec: parseFloat(card.querySelector('[data-role="interval"]').value),
        typingSec: parseFloat(card.querySelector('[data-role="typingSec"]').value),
        messagesText: card.querySelector('[data-role="msgInput"]').value,
        photoFilename: card.dataset.photoFilename || ''
      });
      if (!r.ok) return alert(r.error);
      pollStatus();
    });

    card.querySelector('[data-role="stopBtn"]').addEventListener('click', async () => {
      await reqJson('/api/job/stop', { jobId });
      pollStatus();
    });

    card.querySelector('[data-role="remove"]').addEventListener('click', async () => {
      await reqJson('/api/job/remove', { jobId });
      card.remove();
    });

    $('jobsGrid').appendChild(card);
    return card;
  }

  async function pollStatus() {
    try {
      const data = await reqJson('/api/status');
      accountsCache = data.accounts || [];
      const sig = JSON.stringify(accountsCache);

      const activeCodeAcc = accountsCache.find((a) => !a.connected && a.pairingCode);
      if (activeCodeAcc) {
        showPairingCode(activeCodeAcc.pairingCode, activeCodeAcc.phone);
      } else if (accountsCache.some((a) => a.connected)) {
        $('codeBanner').classList.add('hidden');
      }

      if (sig !== lastAccountsSig) {
        lastAccountsSig = sig;
        const list = $('accountsList');
        list.innerHTML = '';

        if (!accountsCache.length) {
          list.innerHTML = '<div style="font-size: 13px; color: var(--muted);">Henüz bağlı WhatsApp hesabı yok.</div>';
        } else {
          for (const acc of accountsCache) {
            const row = document.createElement('div');
            row.className = 'acc-card';
            const grpCount = (acc.groups && acc.groups.length) || 0;
            const statusText = acc.connected
              ? \`Bağlı • \${grpCount} Grup\`
              : (acc.pairingCode ? \`Kod: \${acc.pairingCode}\` : (acc.lastError || 'Bağlanıyor...'));

            row.innerHTML = \`
              <div class="acc-info">
                <span class="dot \${acc.connected ? '' : 'wait'}"></span>
                <strong>\${acc.label}</strong>
                <span style="font-size: 12.5px; color: var(--muted);">
                  +\${acc.phone} &bull; \${statusText}
                </span>
              </div>
              <div style="display: flex; gap: 6px;">
                <button type="button" class="btn-ghost" style="padding: 6px 10px; font-size: 12px;" data-act="code">Yeni Kod</button>
                <button type="button" class="btn-ghost" style="padding: 6px 10px; font-size: 12px;" data-act="sync">Gruplar</button>
                <button type="button" class="btn-ghost" style="padding: 6px 10px; font-size: 12px; color: #fca5a5;" data-act="del">Sil</button>
              </div>
            \`;

            row.querySelector('[data-act="code"]').addEventListener('click', async () => {
              const r = await reqJson('/api/pair-account', { accountId: acc.id, phone: acc.phone, label: acc.label });
              if (r && r.pairingCode) showPairingCode(r.pairingCode, acc.phone);
              lastAccountsSig = '';
              pollStatus();
            });

            row.querySelector('[data-act="sync"]').addEventListener('click', async (ev) => {
              const btn = ev.currentTarget;
              const oldTxt = btn.textContent;
              btn.disabled = true;
              btn.textContent = 'Çekiliyor...';
              try {
                const r = await reqJson('/api/refresh-groups', { accountId: acc.id });
                lastAccountsSig = '';
                await pollStatus();
                if (r && r.ok && (!r.groups || r.groups.length === 0) && r.error) {
                  alert(r.error);
                }
              } finally {
                btn.disabled = false;
                btn.textContent = oldTxt;
              }
            });

            row.querySelector('[data-act="del"]').addEventListener('click', async () => {
              await reqJson('/api/delete-account', { id: acc.id });
              lastAccountsSig = '';
              pollStatus();
            });

            list.appendChild(row);
          }
        }

        document.querySelectorAll('.job-card').forEach((card) => {
          const accSelect = card.querySelector('[data-role="accSelect"]');
          const groupSelect = card.querySelector('[data-role="groupSelect"]');
          fillAccountSelect(accSelect);
          fillGroupSelect(groupSelect, accSelect.value);
        });
      }

      const jobMap = new Map((data.jobs || []).map((j) => [j.id, j]));
      document.querySelectorAll('.job-card').forEach((card) => {
        const jid = card.dataset.jobId;
        const j = jobMap.get(jid);
        const badge = card.querySelector('[data-role="badge"]');
        const logEl = card.querySelector('[data-role="log"]');

        if (j && j.sending) {
          card.classList.add('running');
          badge.className = 'badge live';
          if (j.typingActive) {
            badge.innerHTML = \`YAZIYOR <span class="typing-dots"><span></span><span></span><span></span></span> &bull; \${j.accountLabel}\`;
          } else {
            badge.textContent = \`ÇALIŞIYOR • \${j.accountLabel} (Tur \${j.loopCount})\`;
          }
          logEl.textContent = \`Gönderilen: \${j.sentCount} | Aralık: \${j.speedSec}s | \${j.lastLog}\`;
        } else if (j) {
          card.classList.remove('running');
          badge.textContent = 'DURDURULDU';
          badge.className = 'badge';
          logEl.textContent = \`Gönderilen: \${j.sentCount} | \${j.lastLog}\`;
        }
      });
    } catch (_) {}
  }

  $('pairBtn').addEventListener('click', async () => {
    const label = $('labelInput').value.trim();
    const phone = $('phoneInput').value.trim();
    const btn = $('pairBtn');
    btn.disabled = true;
    btn.textContent = 'Kod Alınıyor...';
    try {
      const r = await reqJson('/api/pair-account', { label, phone });
      if (!r.ok) return alert(r.error);
      if (r.pairingCode) {
        showPairingCode(r.pairingCode, r.phone || phone);
      } else if (r.error) {
        alert(r.error);
      }
      lastAccountsSig = '';
      await pollStatus();
    } finally {
      btn.disabled = false;
      btn.textContent = 'Eşleştirme Kodu Al';
    }
  });

  $('addJobBtn').addEventListener('click', () => createJobCard());

  createJobCard();
  createJobCard();
  pollStatus();
  setInterval(pollStatus, 1000);
</script>
</body>
</html>`);
});

app.listen(PORT, HOST, () => {
  console.log(`WhatsApp Grup Mesaj Paneli çalışıyor: http://${HOST}:${PORT}`);
  initAllAccounts();
});
