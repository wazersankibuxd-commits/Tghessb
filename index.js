const express = require("express");
const fs = require("fs");
const path = require("path");
const pino = require("pino");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  fetchLatestBaileysVersion,
  DisconnectReason
} = require("@whiskeysockets/baileys");

const PORT = process.env.PORT || 3000;
const BASE_DIR = __dirname;
const SESSIONS_DIR = path.join(BASE_DIR, "sessions");
const STATE_FILE = path.join(BASE_DIR, "state.json");

if (!fs.existsSync(SESSIONS_DIR)) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

function loadPersistedState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      return {
        accounts: Array.isArray(raw.accounts) ? raw.accounts : [],
        messagesText: typeof raw.messagesText === "string" ? raw.messagesText : "",
        jobs: Array.isArray(raw.jobs) ? raw.jobs : []
      };
    }
  } catch (err) {
    console.error("State okuma hatası:", err);
  }
  return { accounts: [], messagesText: "", jobs: [] };
}

function savePersistedState() {
  try {
    const cleanAccounts = [...runtime.accounts.values()].map((acc) => ({
      id: acc.id,
      label: acc.label,
      phone: acc.phone,
      groups: acc.groups || []
    }));

    const cleanJobs = [...runtime.jobs.values()].map((job) => ({
      id: job.id,
      accountId: job.accountId,
      groupJid: job.groupJid,
      groupName: job.groupName,
      delayMs: job.delayMs,
      jitterMs: job.jitterMs,
      loop: true,
      cursor: job.cursor || 0,
      sentCount: job.sentCount || 0
    }));

    const payload = {
      accounts: cleanAccounts,
      messagesText: runtime.messagesText,
      jobs: cleanJobs
    };
    fs.writeFileSync(STATE_FILE, JSON.stringify(payload, null, 2), "utf8");
  } catch (err) {
    console.error("State kaydetme hatası:", err);
  }
}

const initialState = loadPersistedState();

const runtime = {
  accounts: new Map(),
  jobs: new Map(),
  messagesText: initialState.messagesText,
  logs: []
};

function addLog(level, message, meta = "") {
  const entry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    time: new Date().toLocaleTimeString("tr-TR"),
    level,
    message,
    meta
  };
  runtime.logs.unshift(entry);
  if (runtime.logs.length > 300) {
    runtime.logs.length = 300;
  }
  const line = `[${entry.time}] [${level.toUpperCase()}] ${message}${meta ? ` (${meta})` : ""}`;
  if (level === "error") console.error(line);
  else console.log(line);
}

function getLinesList() {
  return runtime.messagesText
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
}

function sanitizePhone(phone) {
  return String(phone || "").replace(/\D/g, "");
}

function createAccountRuntime(cfg) {
  return {
    id: cfg.id,
    label: cfg.label || cfg.phone || cfg.id,
    phone: sanitizePhone(cfg.phone),
    status: "initializing",
    pairingCode: null,
    pairingRequested: false,
    groups: Array.isArray(cfg.groups) ? cfg.groups : [],
    sock: null,
    reconnectTimer: null,
    stoppedManually: false
  };
}

function createJobRuntime(cfg) {
  return {
    id: cfg.id,
    accountId: cfg.accountId,
    groupJid: cfg.groupJid,
    groupName: cfg.groupName || cfg.groupJid,
    delayMs: Math.max(250, Number(cfg.delayMs) || 2000),
    jitterMs: Math.max(0, Number(cfg.jitterMs) || 0),
    loop: true,
    cursor: Number(cfg.cursor) || 0,
    sentCount: Number(cfg.sentCount) || 0,
    running: false,
    stoppedByUser: false,
    lastStatus: "Durduruldu (Başlatılmadı)",
    timer: null
  };
}

async function fetchAccountGroups(acc) {
  if (!acc || !acc.sock || acc.status !== "connected") {
    return acc?.groups || [];
  }
  try {
    const rawGroups = await acc.sock.groupFetchAllParticipating();
    const list = Object.values(rawGroups || {})
      .map((g) => ({
        jid: g.id,
        name: g.subject || g.id,
        participantsCount: Array.isArray(g.participants) ? g.participants.length : 0
      }))
      .sort((a, b) => a.name.localeCompare(b.name, "tr"));

    acc.groups = list;
    savePersistedState();
    addLog("info", `Gruplar çekildi (${list.length} grup)`, acc.label);
    return list;
  } catch (err) {
    addLog("error", `Gruplar çekilemedi: ${err.message}`, acc.label);
    return acc.groups || [];
  }
}

async function startAccountSocket(acc, isRestart = false) {
  if (acc.reconnectTimer) {
    clearTimeout(acc.reconnectTimer);
    acc.reconnectTimer = null;
  }
  if (acc.sock && isRestart) {
    try {
      acc.sock.ev.removeAllListeners();
      acc.sock.end(undefined);
    } catch (_) {}
    acc.sock = null;
  }

  acc.stoppedManually = false;
  acc.status = "connecting";

  const authDir = path.join(SESSIONS_DIR, acc.id);
  fs.mkdirSync(authDir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  let version;
  try {
    const latest = await fetchLatestBaileysVersion();
    version = latest.version;
  } catch (_) {
    version = [2, 3000, 1015901307];
  }

  const sock = makeWASocket({
    version,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    browser: ["Ubuntu", "Chrome", "20.0.04"],
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, pino({ level: "silent" }))
    },
    markOnlineOnConnect: false,
    syncFullHistory: false
  });

  acc.sock = sock;

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect } = update;

    if (connection === "open") {
      acc.status = "connected";
      acc.pairingCode = null;
      acc.pairingRequested = false;
      const jidUser = sock.user?.id ? sock.user.id.split(":")[0] : acc.phone;
      if (jidUser && !acc.phone) acc.phone = sanitizePhone(jidUser);
      addLog("success", "WhatsApp bağlantısı kuruldu", acc.label);
      savePersistedState();

      setTimeout(() => {
        fetchAccountGroups(acc);
      }, 1200);
    } else if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const reasonText = DisconnectReason[statusCode] || statusCode || "unknown";

      if (acc.stoppedManually) {
        acc.status = "disconnected";
        addLog("warn", "Hesap manuel durduruldu", acc.label);
        return;
      }

      if (statusCode === DisconnectReason.loggedOut) {
        acc.status = "logged_out";
        acc.pairingCode = null;
        addLog("error", "Oturum sonlandırıldı (loggedOut). Yeniden eşleştirme gerekebilir.", acc.label);
        pauseJobsForAccount(acc.id, "Hesap oturumu kapalı");
        return;
      }

      acc.status = "connecting";
      addLog("warn", `Bağlantı koptu (${reasonText}), 3 sn içinde yeniden bağlanıyor...`, acc.label);

      acc.reconnectTimer = setTimeout(() => {
        if (!acc.stoppedManually) {
          startAccountSocket(acc, true);
        }
      }, 3000);
    }
  });

  return sock;
}

async function requestPairingForAccount(acc, phoneOverride = null) {
  const cleanPhone = sanitizePhone(phoneOverride || acc.phone);
  if (!cleanPhone || cleanPhone.length < 8) {
    throw new Error("Geçerli bir telefon numarası girin (ülke kodu ile, örn: 905xxxxxxxxx).");
  }
  acc.phone = cleanPhone;
  acc.pairingRequested = true;
  acc.pairingCode = null;
  acc.status = "pairing";
  savePersistedState();

  // Temiz bir soket başlatarak pairing kodunun güvenilir şekilde üretilmesini sağla
  await startAccountSocket(acc, true);

  let attempts = 0;
  while (attempts < 40 && (!acc.sock || typeof acc.sock.requestPairingCode !== "function")) {
    await new Promise((r) => setTimeout(r, 250));
    attempts++;
  }

  if (!acc.sock || typeof acc.sock.requestPairingCode !== "function") {
    throw new Error("WhatsApp soketi henüz eşleşme koduna hazır değil, tekrar deneyin.");
  }

  // Baileys soketinin init adımlarını tamamlaması için kısa bekleme
  await new Promise((r) => setTimeout(r, 1000));

  const code = await acc.sock.requestPairingCode(cleanPhone);
  const formatted = code ? String(code).replace(/[^A-Za-z0-9]/g, "").toUpperCase().match(/.{1,4}/g)?.join("-") || String(code) : null;
  if (!formatted) {
    throw new Error("WhatsApp sunucusundan boş pairing kodu döndü.");
  }
  acc.pairingCode = formatted;
  acc.status = "pairing";
  addLog("info", `Pairing kodu üretildi: ${formatted}`, `${acc.label} (${cleanPhone})`);
  return formatted;
}

function stopJob(jobId, reason = "Durduruldu", byUser = true) {
  const job = runtime.jobs.get(jobId);
  if (!job) return;
  job.running = false;
  if (byUser) {
    job.stoppedByUser = true;
  }
  job.lastStatus = reason;
  if (job.timer) {
    clearTimeout(job.timer);
    job.timer = null;
  }
  savePersistedState();
}

function pauseJobsForAccount(accountId, reason = "Hesap bağlı değil") {
  for (const job of runtime.jobs.values()) {
    if (job.accountId === accountId && job.running) {
      stopJob(job.id, reason, false);
      addLog("warn", `Görev beklemeye alındı (${reason})`, `${job.groupName}`);
    }
  }
}

function scheduleNextMessage(jobId) {
  const job = runtime.jobs.get(jobId);
  if (!job || !job.running || job.stoppedByUser) return;

  const jitter = job.jitterMs > 0 ? Math.floor(Math.random() * job.jitterMs) : 0;
  const waitMs = job.delayMs + jitter;

  job.timer = setTimeout(async () => {
    const currentJob = runtime.jobs.get(jobId);
    if (!currentJob || !currentJob.running || currentJob.stoppedByUser) return;

    const acc = runtime.accounts.get(currentJob.accountId);
    if (!acc || acc.status !== "connected" || !acc.sock) {
      currentJob.lastStatus = "Hesap bağlı değil, bekleniyor...";
      scheduleNextMessage(jobId);
      return;
    }

    const lines = getLinesList();
    if (lines.length === 0) {
      currentJob.lastStatus = "Mesaj tablosu boş, bekleniyor...";
      scheduleNextMessage(jobId);
      return;
    }

    // Döngü her zaman açık: liste sonuna gelince başa döner
    if (currentJob.cursor >= lines.length) {
      currentJob.cursor = 0;
    }

    const textToSend = lines[currentJob.cursor];
    const lineIndexDisplay = currentJob.cursor + 1;

    try {
      await acc.sock.sendMessage(currentJob.groupJid, { text: textToSend });
      currentJob.cursor = (currentJob.cursor + 1) % lines.length;
      currentJob.sentCount += 1;
      currentJob.lastStatus = `Satır #${lineIndexDisplay} gönderildi (${waitMs}ms • Döngü Aktif)`;
      savePersistedState();
      addLog("info", `Satır #${lineIndexDisplay} gönderildi`, `${acc.label} -> ${currentJob.groupName}`);
    } catch (err) {
      currentJob.lastStatus = `Gönderim hatası: ${err.message}`;
      addLog("error", `Mesaj gönderilemedi: ${err.message}`, `${acc.label} -> ${currentJob.groupName}`);
    }

    if (currentJob.running && !currentJob.stoppedByUser) {
      scheduleNextMessage(jobId);
    }
  }, waitMs);
}

function startJob(jobId) {
  const job = runtime.jobs.get(jobId);
  if (!job) throw new Error("Görev bulunamadı.");

  const acc = runtime.accounts.get(job.accountId);
  if (!acc) throw new Error("Seçili hesap bulunamadı.");
  if (acc.status !== "connected") {
    throw new Error(`"${acc.label}" hesabı bağlı değil (Durum: ${acc.status}).`);
  }

  const lines = getLinesList();
  if (lines.length === 0) {
    throw new Error("Önce mesaj tablosuna en az 1 satır mesaj yazıp kaydedin.");
  }

  job.loop = true;
  job.stoppedByUser = false;

  if (job.cursor >= lines.length) {
    job.cursor = 0;
  }

  if (job.timer) {
    clearTimeout(job.timer);
    job.timer = null;
  }

  job.running = true;
  job.lastStatus = "Çalışıyor (Döngü Aktif)...";
  savePersistedState();
  addLog("success", `Görev başlatıldı (Hız: ${job.delayMs}ms${job.jitterMs ? ` +0..${job.jitterMs}ms` : ""} • Döngü Açık)`, `${acc.label} -> ${job.groupName}`);
  scheduleNextMessage(job.id);
}

for (const accCfg of initialState.accounts) {
  const acc = createAccountRuntime(accCfg);
  runtime.accounts.set(acc.id, acc);
}
for (const jobCfg of initialState.jobs) {
  const job = createJobRuntime(jobCfg);
  // Kullanıcı başlatmadan asla çalışmaz
  job.running = false;
  job.stoppedByUser = true;
  job.lastStatus = "Durduruldu (Başlatılmadı)";
  runtime.jobs.set(job.id, job);
}

(async () => {
  for (const acc of runtime.accounts.values()) {
    await startAccountSocket(acc, false);
    await new Promise((r) => setTimeout(r, 500));
  }
})();

const app = express();
app.use(express.json({ limit: "5mb" }));

function serializeState() {
  const accounts = [...runtime.accounts.values()].map((acc) => ({
    id: acc.id,
    label: acc.label,
    phone: acc.phone,
    status: acc.status,
    pairingCode: acc.pairingCode,
    groups: acc.groups || []
  }));

  const jobs = [...runtime.jobs.values()].map((job) => ({
    id: job.id,
    accountId: job.accountId,
    groupJid: job.groupJid,
    groupName: job.groupName,
    delayMs: job.delayMs,
    jitterMs: job.jitterMs,
    loop: true,
    cursor: job.cursor,
    sentCount: job.sentCount,
    running: Boolean(job.running && !job.stoppedByUser),
    lastStatus: job.lastStatus
  }));

  return {
    accounts,
    jobs,
    messagesText: runtime.messagesText,
    lineCount: getLinesList().length,
    logs: runtime.logs
  };
}

app.get("/api/state", (req, res) => {
  res.json(serializeState());
});

app.post("/api/accounts/pair", async (req, res) => {
  try {
    const { label, phone, existingAccountId } = req.body || {};
    const cleanPhone = sanitizePhone(phone);
    if (!cleanPhone || cleanPhone.length < 8) {
      return res.status(400).json({ error: "Geçerli bir telefon numarası girin (ülke kodu ile, örn: 905551112233)." });
    }

    let acc;
    if (existingAccountId && runtime.accounts.has(existingAccountId)) {
      acc = runtime.accounts.get(existingAccountId);
      if (label && String(label).trim()) acc.label = String(label).trim();
      acc.phone = cleanPhone;
    } else {
      const id = `acc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      acc = createAccountRuntime({
        id,
        label: String(label || "").trim() || `Hesap ${runtime.accounts.size + 1} (${cleanPhone})`,
        phone: cleanPhone,
        groups: []
      });
      runtime.accounts.set(acc.id, acc);
    }

    savePersistedState();
    const pairingCode = await requestPairingForAccount(acc, cleanPhone);
    res.json({ accountId: acc.id, pairingCode, state: serializeState() });
  } catch (err) {
    res.status(400).json({ error: err.message || "Pairing kodu alınamadı." });
  }
});

app.post("/api/accounts/:id/refresh-groups", async (req, res) => {
  try {
    const acc = runtime.accounts.get(req.params.id);
    if (!acc) return res.status(404).json({ error: "Hesap bulunamadı." });
    if (acc.status !== "connected") {
      return res.status(400).json({ error: "Grupları çekmek için önce hesap bağlı olmalıdır." });
    }
    const groups = await fetchAccountGroups(acc);
    res.json({ groups, state: serializeState() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/accounts/:id/reconnect", async (req, res) => {
  try {
    const acc = runtime.accounts.get(req.params.id);
    if (!acc) return res.status(404).json({ error: "Hesap bulunamadı." });
    await startAccountSocket(acc, true);
    res.json({ state: serializeState() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/accounts/:id", async (req, res) => {
  try {
    const accId = req.params.id;
    const acc = runtime.accounts.get(accId);
    if (!acc) return res.status(404).json({ error: "Hesap bulunamadı." });

    pauseJobsForAccount(accId, "Hesap silindi");
    for (const [jid, j] of runtime.jobs.entries()) {
      if (j.accountId === accId) runtime.jobs.delete(jid);
    }

    acc.stoppedManually = true;
    if (acc.reconnectTimer) clearTimeout(acc.reconnectTimer);
    if (acc.sock) {
      try {
        acc.sock.ev.removeAllListeners();
        acc.sock.end(undefined);
      } catch (_) {}
    }

    runtime.accounts.delete(accId);
    const sessionPath = path.join(SESSIONS_DIR, accId);
    fs.rmSync(sessionPath, { recursive: true, force: true });
    savePersistedState();
    addLog("warn", "Hesap ve oturumu silindi", acc.label);
    res.json({ state: serializeState() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/messages", (req, res) => {
  const { messagesText } = req.body || {};
  runtime.messagesText = typeof messagesText === "string" ? messagesText : "";
  savePersistedState();
  const count = getLinesList().length;
  addLog("info", `Mesaj tablosu kaydedildi (${count} satır)`);
  res.json({ ok: true, lineCount: count, state: serializeState() });
});

app.post("/api/jobs", (req, res) => {
  try {
    const { accountId, groupJid, groupName, delayMs, jitterMs, autoStart } = req.body || {};
    const acc = runtime.accounts.get(accountId);
    if (!acc) return res.status(400).json({ error: "Geçerli bir hesap seçin." });
    if (!groupJid) return res.status(400).json({ error: "Geçerli bir grup seçin." });

    const matchedGroup = (acc.groups || []).find((g) => g.jid === groupJid);
    const resolvedName = matchedGroup?.name || groupName || groupJid;

    const id = `job_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const job = createJobRuntime({
      id,
      accountId: acc.id,
      groupJid,
      groupName: resolvedName,
      delayMs: Number(delayMs) || 2000,
      jitterMs: Number(jitterMs) || 0,
      loop: true,
      cursor: 0,
      sentCount: 0
    });

    // Kullanıcı açıkça başlatmadıkça çalışmaz
    job.running = false;
    job.stoppedByUser = !autoStart;
    job.lastStatus = autoStart ? "Başlatılıyor..." : "Durduruldu (Başlatılmadı)";

    runtime.jobs.set(job.id, job);
    savePersistedState();
    addLog("info", "Yeni gönderim kanalı eklendi", `${acc.label} -> ${resolvedName}`);

    if (autoStart) {
      startJob(job.id);
    }

    res.json({ ok: true, jobId: job.id, state: serializeState() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/jobs/:id/start", (req, res) => {
  try {
    startJob(req.params.id);
    res.json({ ok: true, state: serializeState() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/jobs/:id/stop", (req, res) => {
  stopJob(req.params.id, "Kullanıcı tarafından durduruldu", true);
  addLog("warn", "Görev durduruldu", req.params.id);
  res.json({ ok: true, state: serializeState() });
});

app.post("/api/jobs/:id/reset", (req, res) => {
  const job = runtime.jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Görev bulunamadı." });
  job.cursor = 0;
  job.sentCount = 0;
  job.lastStatus = job.running ? "Çalışıyor (Sayaç sıfırlandı)" : "Durduruldu (Sayaç sıfırlandı)";
  savePersistedState();
  res.json({ ok: true, state: serializeState() });
});

app.delete("/api/jobs/:id", (req, res) => {
  stopJob(req.params.id, "Silindi", true);
  runtime.jobs.delete(req.params.id);
  savePersistedState();
  res.json({ ok: true, state: serializeState() });
});

app.post("/api/jobs/bulk", (req, res) => {
  const { action } = req.body || {};
  const errors = [];
  if (action === "start_all") {
    for (const job of runtime.jobs.values()) {
      try {
        startJob(job.id);
      } catch (err) {
        errors.push(err.message);
      }
    }
  } else if (action === "stop_all") {
    for (const job of runtime.jobs.values()) {
      stopJob(job.id, "Tümü durduruldu", true);
    }
  }
  res.json({ ok: true, errors, state: serializeState() });
});

app.get("/", (req, res) => {
  res.type("html").send(`<!DOCTYPE html>
<html lang="tr">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>WA Multi Sender</title>
  <style>
    :root {
      --bg: #09090b;
      --panel: #111114;
      --panel-2: #17171c;
      --border: #26262e;
      --text: #f4f4f6;
      --muted: #8e8e9b;
      --accent: #ffffff;
      --accent-ink: #09090b;
      --ok: #22c55e;
      --warn: #eab308;
      --err: #ef4444;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      font-size: 14px;
      line-height: 1.45;
      padding: 20px;
    }
    .wrap { max-width: 1280px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
    .topbar {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
      background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px 18px;
    }
    .brand { font-size: 16px; font-weight: 700; letter-spacing: 0.4px; }
    .sub { color: var(--muted); font-size: 12px; }
    .row-actions { display: flex; flex-wrap: wrap; gap: 8px; }
    .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
    @media (max-width: 920px) { .grid-2 { grid-template-columns: 1fr; } }
    .card {
      background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 16px;
      display: flex; flex-direction: column; gap: 12px;
    }
    .card-title { font-size: 14px; font-weight: 600; display: flex; align-items: center; justify-content: space-between; }
    label { font-size: 12px; color: var(--muted); display: block; margin-bottom: 4px; }
    input, select, textarea {
      width: 100%; background: var(--panel-2); color: var(--text); border: 1px solid var(--border);
      border-radius: 7px; padding: 8px 10px; font-size: 13px; outline: none;
    }
    input:focus, select:focus, textarea:focus { border-color: #525262; }
    textarea { min-height: 210px; resize: vertical; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    button {
      background: var(--panel-2); color: var(--text); border: 1px solid var(--border);
      border-radius: 7px; padding: 8px 12px; font-size: 12px; font-weight: 600; cursor: pointer;
      transition: background 0.15s, border-color 0.15s, opacity 0.15s;
    }
    button:hover:not(:disabled) { border-color: #5a5a6a; background: #1f1f26; }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    button.primary { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
    button.primary:hover:not(:disabled) { opacity: 0.9; }
    button.danger { border-color: rgba(239, 68, 68, 0.4); color: #fca5a5; }
    button.danger:hover:not(:disabled) { background: rgba(239, 68, 68, 0.14); }
    .form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px; align-items: end; }
    .list { display: flex; flex-direction: column; gap: 8px; }
    .item {
      background: var(--panel-2); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px;
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
    }
    .item-main { display: flex; flex-direction: column; gap: 2px; }
    .item-title { font-weight: 600; font-size: 13px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .badge {
      font-size: 11px; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--border);
      text-transform: uppercase; letter-spacing: 0.3px;
    }
    .b-ok { color: var(--ok); border-color: rgba(34, 197, 94, 0.35); background: rgba(34, 197, 94, 0.08); }
    .b-warn { color: var(--warn); border-color: rgba(234, 179, 8, 0.35); background: rgba(234, 179, 8, 0.08); }
    .b-err { color: var(--err); border-color: rgba(239, 68, 68, 0.35); background: rgba(239, 68, 68, 0.08); }
    .code-box {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 15px; font-weight: 700; letter-spacing: 2px;
      background: #09090b; border: 1px dashed #4a4a5a; padding: 4px 10px; border-radius: 6px;
      user-select: all;
    }
    .logs {
      background: #09090b; border: 1px solid var(--border); border-radius: 8px; padding: 10px;
      max-height: 220px; overflow-y: auto; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px;
      display: flex; flex-direction: column; gap: 4px;
    }
    .log-line { color: var(--muted); }
    .log-success { color: #86efac; }
    .log-warn { color: #fde047; }
    .log-error { color: #fca5a5; }
    .toast-banner {
      background: var(--panel-2); border: 1px solid #3f3f4d; border-radius: 8px; padding: 10px 14px;
      font-size: 13px; display: none; align-items: center; justify-content: space-between; gap: 10px;
    }
    .toast-banner.show { display: flex; }
    .toast-ok { border-color: rgba(34, 197, 94, 0.45); color: #bbf7d0; }
    .toast-err { border-color: rgba(239, 68, 68, 0.45); color: #fecaca; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="topbar">
      <div>
        <div class="brand">WHATSAPP MULTI SENDER</div>
        <div class="sub">Kalıcı oturum • Pairing kodu ile sınırsız hesap • Otomatik döngü • Manuel başlatma</div>
      </div>
      <div class="row-actions">
        <button id="btnStartAll" class="primary" type="button">Tüm Kanalları Başlat</button>
        <button id="btnStopAll" type="button">Tüm Kanalları Durdur</button>
      </div>
    </div>

    <div id="toastBanner" class="toast-banner">
      <span id="toastText"></span>
      <button id="toastClose" type="button">Kapat</button>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-title">
          <span>Hesaplar (Pairing Kodu)</span>
          <span class="sub" id="accCount">0 hesap</span>
        </div>

        <form id="pairForm" class="form-grid">
          <div>
            <label for="accLabel">Hesap Etiketi (Opsiyonel)</label>
            <input id="accLabel" type="text" placeholder="Örn: Hesap 1" />
          </div>
          <div>
            <label for="accPhone">Telefon (Ülke Kodu ile)</label>
            <input id="accPhone" type="text" placeholder="905xxxxxxxxx" required />
          </div>
          <div>
            <button id="btnPair" class="primary" style="width:100%" type="submit">Pairing Kodu Al</button>
          </div>
        </form>

        <div id="accountsList" class="list"></div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Mesaj Tablosu (Her Satır Bir Mesaj)</span>
          <span class="sub" id="lineCount">0 satır</span>
        </div>
        <textarea id="messagesArea" placeholder="1. satır mesaj buraya&#10;2. satır mesaj buraya&#10;3. satır mesaj buraya"></textarea>
        <div class="row-actions" style="justify-content: space-between; align-items: center;">
          <span class="sub">Döngü her zaman açıktır. Siz başlatmadan hiçbir kanal çalışmaz.</span>
          <button id="btnSaveMessages" class="primary" type="button">Tabloyu Kaydet</button>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>Aktif Grup Gönderim Kanalları</span>
        <span class="sub">Aynı hesabı birden fazla grupta ayrı ayrı açabilirsiniz</span>
      </div>

      <div class="form-grid">
        <div>
          <label for="jobAccount">Hesap Seç</label>
          <select id="jobAccount"></select>
        </div>
        <div>
          <label for="jobGroup">Grup Seç (Otomatik Çekilir)</label>
          <select id="jobGroup"></select>
        </div>
        <div>
          <label for="jobDelay">Hız / Bekleme (ms)</label>
          <input id="jobDelay" type="number" value="2500" min="250" step="100" />
        </div>
        <div>
          <label for="jobJitter">Rastgele Ek Sapma (ms)</label>
          <input id="jobJitter" type="number" value="500" min="0" step="100" />
        </div>
        <div>
          <button id="btnCreateChannel" class="primary" style="width:100%" type="button">Kanal Ekle (Durdurulmuş)</button>
        </div>
      </div>

      <div id="jobsList" class="list"></div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>İşlem Kayıtları</span>
        <span class="sub">Otomatik yenilenir</span>
      </div>
      <div id="logsBox" class="logs"></div>
    </div>
  </div>

  <script>
    let latestState = { accounts: [], jobs: [], messagesText: "", lineCount: 0, logs: [] };
    let messagesDirty = false;
    let isPolling = false;

    const msgArea = document.getElementById("messagesArea");
    const toastBanner = document.getElementById("toastBanner");
    const toastText = document.getElementById("toastText");

    function showToast(message, type = "ok") {
      toastText.textContent = message;
      toastBanner.className = "toast-banner show " + (type === "err" ? "toast-err" : "toast-ok");
    }

    document.getElementById("toastClose").addEventListener("click", () => {
      toastBanner.className = "toast-banner";
    });

    msgArea.addEventListener("input", () => {
      messagesDirty = true;
    });

    async function api(url, method = "GET", body = null) {
      const opts = {
        method,
        headers: { "Content-Type": "application/json" }
      };
      if (body !== null) {
        opts.body = JSON.stringify(body);
      }
      const res = await fetch(url, opts);
      let data = {};
      try {
        data = await res.json();
      } catch (_) {
        data = {};
      }
      if (!res.ok) {
        throw new Error(data.error || ("HTTP " + res.status + " hatası"));
      }
      return data;
    }

    function statusBadge(status) {
      if (status === "connected") return '<span class="badge b-ok">Bağlı</span>';
      if (status === "pairing" || status === "connecting" || status === "initializing") {
        return '<span class="badge b-warn">' + escapeHtml(status) + '</span>';
      }
      return '<span class="badge b-err">' + escapeHtml(status) + '</span>';
    }

    function renderAll() {
      const st = latestState || { accounts: [], jobs: [], messagesText: "", lineCount: 0, logs: [] };
      document.getElementById("accCount").textContent = (st.accounts?.length || 0) + " hesap";
      document.getElementById("lineCount").textContent = (st.lineCount || 0) + " satır";

      if (!messagesDirty) {
        msgArea.value = st.messagesText || "";
      }

      const accList = document.getElementById("accountsList");
      if (!st.accounts || !st.accounts.length) {
        accList.innerHTML = '<div class="sub">Henüz hesap eklenmedi. Numara girip Pairing Kodu Al butonuna basın.</div>';
      } else {
        accList.innerHTML = st.accounts.map((acc) => {
          const codeHtml = acc.pairingCode ? '<span class="code-box">' + escapeHtml(acc.pairingCode) + '</span>' : "";
          return (
            '<div class="item" data-acc-id="' + escapeAttr(acc.id) + '">' +
              '<div class="item-main">' +
                '<div class="item-title">' + escapeHtml(acc.label) + ' ' + statusBadge(acc.status) + ' ' + codeHtml + '</div>' +
                '<div class="sub">Tel: ' + escapeHtml(acc.phone || "-") + ' • Grup: ' + (acc.groups?.length || 0) + '</div>' +
              '</div>' +
              '<div class="row-actions">' +
                '<button type="button" data-action="refresh-groups" data-id="' + escapeAttr(acc.id) + '">Grupları Çek</button>' +
                '<button type="button" data-action="reconnect" data-id="' + escapeAttr(acc.id) + '">Yeniden Bağla</button>' +
                '<button type="button" class="danger" data-action="delete-acc" data-id="' + escapeAttr(acc.id) + '">Sil</button>' +
              '</div>' +
            '</div>'
          );
        }).join("");
      }

      const jobAccSel = document.getElementById("jobAccount");
      const prevAccId = jobAccSel.value;
      jobAccSel.innerHTML = (st.accounts || []).map((a) =>
        '<option value="' + escapeAttr(a.id) + '">' + escapeHtml(a.label) + ' (' + escapeHtml(a.status) + ')</option>'
      ).join("");
      if (prevAccId && (st.accounts || []).some((a) => a.id === prevAccId)) {
        jobAccSel.value = prevAccId;
      }
      populateGroupsForSelectedAccount();

      const jobsList = document.getElementById("jobsList");
      if (!st.jobs || !st.jobs.length) {
        jobsList.innerHTML = '<div class="sub">Henüz grup gönderim kanalı yok. Yukarıdan hesap ve grup seçip kanal ekleyebilirsiniz.</div>';
      } else {
        jobsList.innerHTML = st.jobs.map((job) => {
          const acc = (st.accounts || []).find((a) => a.id === job.accountId);
          const accName = acc ? acc.label : job.accountId;
          const runBadge = job.running
            ? '<span class="badge b-ok">Çalışıyor • Döngü Açık</span>'
            : '<span class="badge b-warn">Durduruldu</span>';
          return (
            '<div class="item" data-job-id="' + escapeAttr(job.id) + '">' +
              '<div class="item-main">' +
                '<div class="item-title">' + escapeHtml(accName) + ' → ' + escapeHtml(job.groupName) + ' ' + runBadge + '</div>' +
                '<div class="sub">Hız: ' + job.delayMs + 'ms (+0..' + job.jitterMs + 'ms) • Sıra: ' + (job.cursor + 1) + '. satır • Gönderilen: ' + job.sentCount + ' • ' + escapeHtml(job.lastStatus) + '</div>' +
              '</div>' +
              '<div class="row-actions">' +
                (job.running
                  ? '<button type="button" data-job-action="stop" data-id="' + escapeAttr(job.id) + '">Durdur</button>'
                  : '<button type="button" class="primary" data-job-action="start" data-id="' + escapeAttr(job.id) + '">Başlat</button>') +
                '<button type="button" data-job-action="reset" data-id="' + escapeAttr(job.id) + '">Sıfırla</button>' +
                '<button type="button" class="danger" data-job-action="delete" data-id="' + escapeAttr(job.id) + '">Kapat</button>' +
              '</div>' +
            '</div>'
          );
        }).join("");
      }

      const logsBox = document.getElementById("logsBox");
      logsBox.innerHTML = (st.logs || []).map((l) =>
        '<div class="log-line log-' + escapeAttr(l.level) + '">[' + escapeHtml(l.time) + '] ' + escapeHtml(l.message) + (l.meta ? ' — ' + escapeHtml(l.meta) : '') + '</div>'
      ).join("");
    }

    function populateGroupsForSelectedAccount() {
      const accId = document.getElementById("jobAccount").value;
      const grpSel = document.getElementById("jobGroup");
      const prevGrp = grpSel.value;
      const acc = (latestState.accounts || []).find((a) => a.id === accId);
      const groups = acc?.groups || [];
      if (!groups.length) {
        grpSel.innerHTML = '<option value="">Grup bulunamadı (Bağlanınca otomatik çekilir)</option>';
        return;
      }
      grpSel.innerHTML = groups.map((g) =>
        '<option value="' + escapeAttr(g.jid) + '">' + escapeHtml(g.name) + ' (' + g.participantsCount + ')</option>'
      ).join("");
      if (prevGrp && groups.some((g) => g.jid === prevGrp)) {
        grpSel.value = prevGrp;
      }
    }

    document.getElementById("jobAccount").addEventListener("change", populateGroupsForSelectedAccount);

    document.getElementById("pairForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("btnPair");
      btn.disabled = true;
      try {
        const label = document.getElementById("accLabel").value;
        const phone = document.getElementById("accPhone").value;
        const res = await api("/api/accounts/pair", "POST", { label, phone });
        latestState = res.state;
        renderAll();
        showToast("Pairing Kodu: " + res.pairingCode + " — WhatsApp > Bağlı Cihazlar > Telefon numarası ile bağla kısmına girin.", "ok");
      } catch (err) {
        showToast(err.message, "err");
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("accountsList").addEventListener("click", async (e) => {
      const target = e.target.closest("button[data-action]");
      if (!target) return;
      const action = target.getAttribute("data-action");
      const id = target.getAttribute("data-id");
      target.disabled = true;
      try {
        if (action === "refresh-groups") {
          const res = await api("/api/accounts/" + encodeURIComponent(id) + "/refresh-groups", "POST");
          latestState = res.state;
          renderAll();
          showToast("Gruplar güncellendi.", "ok");
        } else if (action === "reconnect") {
          const res = await api("/api/accounts/" + encodeURIComponent(id) + "/reconnect", "POST");
          latestState = res.state;
          renderAll();
          showToast("Yeniden bağlanma başlatıldı.", "ok");
        } else if (action === "delete-acc") {
          const res = await api("/api/accounts/" + encodeURIComponent(id), "DELETE");
          latestState = res.state;
          renderAll();
          showToast("Hesap silindi.", "ok");
        }
      } catch (err) {
        showToast(err.message, "err");
      } finally {
        target.disabled = false;
      }
    });

    document.getElementById("btnSaveMessages").addEventListener("click", async () => {
      const btn = document.getElementById("btnSaveMessages");
      btn.disabled = true;
      try {
        const res = await api("/api/messages", "POST", { messagesText: msgArea.value });
        messagesDirty = false;
        latestState = res.state;
        renderAll();
        showToast("Mesaj tablosu kaydedildi (" + res.lineCount + " satır).", "ok");
      } catch (err) {
        showToast(err.message, "err");
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("btnCreateChannel").addEventListener("click", async () => {
      const btn = document.getElementById("btnCreateChannel");
      btn.disabled = true;
      try {
        const accountId = document.getElementById("jobAccount").value;
        const groupSel = document.getElementById("jobGroup");
        const groupJid = groupSel.value;
        const groupName = groupSel.options[groupSel.selectedIndex]?.text || groupJid;
        const delayMs = Number(document.getElementById("jobDelay").value) || 2000;
        const jitterMs = Number(document.getElementById("jobJitter").value) || 0;

        // Her zaman durdurulmuş olarak eklenir; siz Başlat diyene kadar çalışmaz
        const res = await api("/api/jobs", "POST", {
          accountId,
          groupJid,
          groupName,
          delayMs,
          jitterMs,
          loop: true,
          autoStart: false
        });
        latestState = res.state;
        renderAll();
        showToast("Kanal eklendi (Durdurulmuş durumda). Başlatmak için Başlat butonuna basın.", "ok");
      } catch (err) {
        showToast(err.message, "err");
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("jobsList").addEventListener("click", async (e) => {
      const target = e.target.closest("button[data-job-action]");
      if (!target) return;
      const action = target.getAttribute("data-job-action");
      const id = target.getAttribute("data-id");
      target.disabled = true;
      try {
        if (action === "delete") {
          const res = await api("/api/jobs/" + encodeURIComponent(id), "DELETE");
          latestState = res.state;
          renderAll();
          showToast("Kanal kapatıldı.", "ok");
        } else {
          const res = await api("/api/jobs/" + encodeURIComponent(id) + "/" + encodeURIComponent(action), "POST");
          latestState = res.state;
          renderAll();
          showToast(action === "start" ? "Kanal başlatıldı (Döngü aktif)." : action === "stop" ? "Kanal durduruldu." : "Sayaç sıfırlandı.", "ok");
        }
      } catch (err) {
        showToast(err.message, "err");
      } finally {
        target.disabled = false;
      }
    });

    document.getElementById("btnStartAll").addEventListener("click", async () => {
      const btn = document.getElementById("btnStartAll");
      btn.disabled = true;
      try {
        const res = await api("/api/jobs/bulk", "POST", { action: "start_all" });
        latestState = res.state;
        renderAll();
        if (res.errors && res.errors.length) {
          showToast(res.errors[0], "err");
        } else {
          showToast("Tüm kanallar başlatıldı (Döngü aktif).", "ok");
        }
      } catch (err) {
        showToast(err.message, "err");
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("btnStopAll").addEventListener("click", async () => {
      const btn = document.getElementById("btnStopAll");
      btn.disabled = true;
      try {
        const res = await api("/api/jobs/bulk", "POST", { action: "stop_all" });
        latestState = res.state;
        renderAll();
        showToast("Tüm kanallar durduruldu.", "ok");
      } catch (err) {
        showToast(err.message, "err");
      } finally {
        btn.disabled = false;
      }
    });

    function escapeHtml(str) {
      return String(str || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function escapeAttr(str) {
      return String(str || "").replace(/"/g, "&quot;");
    }

    async function pollState() {
      if (isPolling) return;
      isPolling = true;
      try {
        const st = await api("/api/state");
        latestState = st;
        renderAll();
      } catch (_) {}
      finally {
        isPolling = false;
      }
    }

    pollState();
    setInterval(pollState, 2500);
  </script>
</body>
</html>`);
});

app.listen(PORT, () => {
  addLog("success", `Panel aktif: http://localhost:${PORT}`);
});
