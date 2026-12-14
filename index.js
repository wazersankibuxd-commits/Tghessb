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
      loop: job.loop,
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
    loop: Boolean(cfg.loop),
    cursor: Number(cfg.cursor) || 0,
    sentCount: Number(cfg.sentCount) || 0,
    running: false,
    lastStatus: "Beklemede",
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

async function requestPairingForAccount(acc, phoneOverride = null) {
  const cleanPhone = sanitizePhone(phoneOverride || acc.phone);
  if (!cleanPhone || cleanPhone.length < 8) {
    throw new Error("Geçerli bir telefon numarası girin (ülke kodu ile, örn: 905xxxxxxxxx).");
  }
  acc.phone = cleanPhone;
  acc.pairingRequested = true;
  acc.pairingCode = null;
  savePersistedState();

  if (!acc.sock) {
    await startAccountSocket(acc);
  }

  let attempts = 0;
  while (attempts < 30 && (!acc.sock || !acc.sock.requestPairingCode)) {
    await new Promise((r) => setTimeout(r, 250));
    attempts++;
  }

  if (!acc.sock || typeof acc.sock.requestPairingCode !== "function") {
    throw new Error("WhatsApp soketi henüz eşleşme koduna hazır değil, tekrar deneyin.");
  }

  const code = await acc.sock.requestPairingCode(cleanPhone);
  const formatted = code ? code.match(/.{1,4}/g)?.join("-") || code : null;
  acc.pairingCode = formatted;
  acc.status = "pairing";
  addLog("info", `Pairing kodu üretildi: ${formatted}`, `${acc.label} (${cleanPhone})`);
  return formatted;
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
        stopJobsForAccount(acc.id, "Hesap oturumu kapalı");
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

  if (acc.pairingRequested && acc.phone && !state.creds.registered) {
    try {
      await new Promise((r) => setTimeout(r, 800));
      const code = await sock.requestPairingCode(acc.phone);
      acc.pairingCode = code ? code.match(/.{1,4}/g)?.join("-") || code : null;
      acc.status = "pairing";
    } catch (_) {}
  }
}

function stopJob(jobId, reason = "Durduruldu") {
  const job = runtime.jobs.get(jobId);
  if (!job) return;
  job.running = false;
  job.lastStatus = reason;
  if (job.timer) {
    clearTimeout(job.timer);
    job.timer = null;
  }
  savePersistedState();
}

function stopJobsForAccount(accountId, reason = "Hesap bağlı değil") {
  for (const job of runtime.jobs.values()) {
    if (job.accountId === accountId && job.running) {
      stopJob(job.id, reason);
      addLog("warn", `Görev durduruldu (${reason})`, `${job.groupName}`);
    }
  }
}

function scheduleNextMessage(jobId) {
  const job = runtime.jobs.get(jobId);
  if (!job || !job.running) return;

  const jitter = job.jitterMs > 0 ? Math.floor(Math.random() * job.jitterMs) : 0;
  const waitMs = job.delayMs + jitter;

  job.timer = setTimeout(async () => {
    const currentJob = runtime.jobs.get(jobId);
    if (!currentJob || !currentJob.running) return;

    const acc = runtime.accounts.get(currentJob.accountId);
    if (!acc || acc.status !== "connected" || !acc.sock) {
      currentJob.lastStatus = "Hesap bağlı değil, bekleniyor...";
      scheduleNextMessage(jobId);
      return;
    }

    const lines = getLinesList();
    if (lines.length === 0) {
      stopJob(jobId, "Mesaj listesi boş");
      addLog("warn", "Mesaj tablosunda gönderilecek satır yok, görev durduruldu.", currentJob.groupName);
      return;
    }

    if (currentJob.cursor >= lines.length) {
      if (currentJob.loop) {
        currentJob.cursor = 0;
      } else {
        stopJob(jobId, "Tüm satırlar gönderildi");
        addLog("success", `Tüm satırlar gönderildi (${currentJob.sentCount} mesaj)`, `${acc.label} -> ${currentJob.groupName}`);
        return;
      }
    }

    const textToSend = lines[currentJob.cursor];
    const lineIndexDisplay = currentJob.cursor + 1;

    try {
      await acc.sock.sendMessage(currentJob.groupJid, { text: textToSend });
      currentJob.cursor += 1;
      currentJob.sentCount += 1;
      currentJob.lastStatus = `Satır #${lineIndexDisplay} gönderildi (${waitMs}ms)`;
      savePersistedState();
      addLog("info", `Satır #${lineIndexDisplay} gönderildi`, `${acc.label} -> ${currentJob.groupName}`);
    } catch (err) {
      currentJob.lastStatus = `Gönderim hatası: ${err.message}`;
      addLog("error", `Mesaj gönderilemedi: ${err.message}`, `${acc.label} -> ${currentJob.groupName}`);
    }

    if (currentJob.running) {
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
    throw new Error("Mesaj tablosunda en az 1 satır mesaj olmalıdır.");
  }

  if (job.cursor >= lines.length) {
    job.cursor = 0;
  }

  if (job.timer) {
    clearTimeout(job.timer);
    job.timer = null;
  }

  job.running = true;
  job.lastStatus = "Çalışıyor...";
  savePersistedState();
  addLog("success", `Görev başlatıldı (Hız: ${job.delayMs}ms${job.jitterMs ? ` +0..${job.jitterMs}ms` : ""})`, `${acc.label} -> ${job.groupName}`);
  scheduleNextMessage(job.id);
}

for (const accCfg of initialState.accounts) {
  const acc = createAccountRuntime(accCfg);
  runtime.accounts.set(acc.id, acc);
}
for (const jobCfg of initialState.jobs) {
  const job = createJobRuntime(jobCfg);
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
    loop: job.loop,
    cursor: job.cursor,
    sentCount: job.sentCount,
    running: job.running,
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
      return res.status(400).json({ error: "Geçerli bir telefon numarası girin (örn: 905551112233)." });
    }

    let acc;
    if (existingAccountId && runtime.accounts.has(existingAccountId)) {
      acc = runtime.accounts.get(existingAccountId);
      if (label) acc.label = String(label).trim();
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

    stopJobsForAccount(accId, "Hesap silindi");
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
  addLog("info", `Mesaj tablosu güncellendi (${getLinesList().length} satır)`);
  res.json({ lineCount: getLinesList().length, state: serializeState() });
});

app.post("/api/jobs", (req, res) => {
  try {
    const { accountId, groupJid, groupName, delayMs, jitterMs, loop, autoStart } = req.body || {};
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
      loop: Boolean(loop),
      cursor: 0,
      sentCount: 0
    });

    runtime.jobs.set(job.id, job);
    savePersistedState();
    addLog("info", "Yeni gönderim kanalı eklendi", `${acc.label} -> ${resolvedName}`);

    if (autoStart) {
      startJob(job.id);
    }

    res.json({ jobId: job.id, state: serializeState() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/jobs/:id/start", (req, res) => {
  try {
    startJob(req.params.id);
    res.json({ state: serializeState() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/jobs/:id/stop", (req, res) => {
  stopJob(req.params.id, "Durduruldu");
  addLog("warn", "Görev durduruldu", req.params.id);
  res.json({ state: serializeState() });
});

app.post("/api/jobs/:id/reset", (req, res) => {
  const job = runtime.jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Görev bulunamadı." });
  job.cursor = 0;
  job.sentCount = 0;
  job.lastStatus = "Sayaç sıfırlandı";
  savePersistedState();
  res.json({ state: serializeState() });
});

app.delete("/api/jobs/:id", (req, res) => {
  stopJob(req.params.id, "Silindi");
  runtime.jobs.delete(req.params.id);
  savePersistedState();
  res.json({ state: serializeState() });
});

app.post("/api/jobs/bulk", (req, res) => {
  const { action } = req.body || {};
  if (action === "start_all") {
    for (const job of runtime.jobs.values()) {
      try {
        startJob(job.id);
      } catch (_) {}
    }
  } else if (action === "stop_all") {
    for (const job of runtime.jobs.values()) {
      stopJob(job.id, "Tümü durduruldu");
    }
  }
  res.json({ state: serializeState() });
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
    button:hover { border-color: #5a5a6a; background: #1f1f26; }
    button.primary { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
    button.primary:hover { opacity: 0.9; }
    button.danger { border-color: rgba(239, 68, 68, 0.4); color: #fca5a5; }
    button.danger:hover { background: rgba(239, 68, 68, 0.14); }
    .form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px; align-items: end; }
    .list { display: flex; flex-direction: column; gap: 8px; }
    .item {
      background: var(--panel-2); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px;
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
    }
    .item-main { display: flex; flex-direction: column; gap: 2px; }
    .item-title { font-weight: 600; font-size: 13px; display: flex; align-items: center; gap: 8px; }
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
    .check-inline { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text); margin-bottom: 6px; }
    .check-inline input { width: auto; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="topbar">
      <div>
        <div class="brand">WHATSAPP MULTI SENDER</div>
        <div class="sub">Kalıcı oturum • Pairing kodu ile sınırsız hesap • Çoklu grup & hız kontrolü</div>
      </div>
      <div class="row-actions">
        <button class="primary" onclick="bulkJobs('start_all')">Tüm Kanalları Başlat</button>
        <button onclick="bulkJobs('stop_all')">Tüm Kanalları Durdur</button>
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-title">
          <span>Hesaplar (Pairing Kodu)</span>
          <span class="sub" id="accCount">0 hesap</span>
        </div>

        <div class="form-grid">
          <div>
            <label>Hesap Etiketi (Opsiyonel)</label>
            <input id="accLabel" type="text" placeholder="Örn: Hesap 1" />
          </div>
          <div>
            <label>Telefon (Ülke Kodu ile)</label>
            <input id="accPhone" type="text" placeholder="905xxxxxxxxx" />
          </div>
          <div>
            <button class="primary" style="width:100%" onclick="pairAccount()">Pairing Kodu Al</button>
          </div>
        </div>

        <div id="accountsList" class="list"></div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Mesaj Tablosu (Her Satır Bir Mesaj)</span>
          <span class="sub" id="lineCount">0 satır</span>
        </div>
        <textarea id="messagesArea" placeholder="1. satır mesaj buraya&#10;2. satır mesaj buraya&#10;3. satır mesaj buraya"></textarea>
        <div class="row-actions" style="justify-content: space-between; align-items: center;">
          <span class="sub">Boş satırlar otomatik atlanır. Sırayla alt alta gönderilir.</span>
          <button class="primary" onclick="saveMessages()">Tabloyu Kaydet</button>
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
          <label>Hesap Seç</label>
          <select id="jobAccount" onchange="populateGroupsForSelectedAccount()"></select>
        </div>
        <div>
          <label>Grup Seç (Otomatik Çekilir)</label>
          <select id="jobGroup"></select>
        </div>
        <div>
          <label>Hız / Bekleme (ms)</label>
          <input id="jobDelay" type="number" value="2500" min="250" step="100" />
        </div>
        <div>
          <label>Rastgele Ek Sapma (ms)</label>
          <input id="jobJitter" type="number" value="500" min="0" step="100" />
        </div>
        <div>
          <label class="check-inline">
            <input id="jobLoop" type="checkbox" checked />
            Bittiğinde başa dön (Döngü)
          </label>
          <button class="primary" style="width:100%" onclick="createJob(true)">Kanal Aç ve Başlat</button>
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

    const msgArea = document.getElementById("messagesArea");
    msgArea.addEventListener("input", () => { messagesDirty = true; });

    async function api(url, method = "GET", body = null) {
      const opts = { method, headers: { "Content-Type": "application/json" } };
      if (body !== null) opts.body = JSON.stringify(body);
      const res = await fetch(url, opts);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "İşlem başarısız");
      return data;
    }

    function statusBadge(status) {
      if (status === "connected") return '<span class="badge b-ok">Bağlı</span>';
      if (status === "pairing" || status === "connecting" || status === "initializing") {
        return '<span class="badge b-warn">' + status + '</span>';
      }
      return '<span class="badge b-err">' + status + '</span>';
    }

    function renderAll() {
      const st = latestState;
      document.getElementById("accCount").textContent = st.accounts.length + " hesap";
      document.getElementById("lineCount").textContent = st.lineCount + " satır";

      if (!messagesDirty) {
        msgArea.value = st.messagesText || "";
      }

      const accList = document.getElementById("accountsList");
      if (!st.accounts.length) {
        accList.innerHTML = '<div class="sub">Henüz hesap eklenmedi. Numara girip Pairing Kodu Al butonuna basın.</div>';
      } else {
        accList.innerHTML = st.accounts.map((acc) => {
          const codeHtml = acc.pairingCode ? '<span class="code-box">' + acc.pairingCode + '</span>' : "";
          return (
            '<div class="item">' +
              '<div class="item-main">' +
                '<div class="item-title">' + escapeHtml(acc.label) + ' ' + statusBadge(acc.status) + ' ' + codeHtml + '</div>' +
                '<div class="sub">Tel: ' + escapeHtml(acc.phone || "-") + ' • Grup: ' + (acc.groups?.length || 0) + '</div>' +
              '</div>' +
              '<div class="row-actions">' +
                '<button onclick="refreshGroups(\'' + acc.id + '\')">Grupları Çek</button>' +
                '<button onclick="reconnectAcc(\'' + acc.id + '\')">Yeniden Bağla</button>' +
                '<button class="danger" onclick="deleteAcc(\'' + acc.id + '\')">Sil</button>' +
              '</div>' +
            '</div>'
          );
        }).join("");
      }

      const jobAccSel = document.getElementById("jobAccount");
      const prevAccId = jobAccSel.value;
      jobAccSel.innerHTML = st.accounts.map((a) =>
        '<option value="' + a.id + '">' + escapeHtml(a.label) + ' (' + a.status + ')</option>'
      ).join("");
      if (prevAccId && st.accounts.some((a) => a.id === prevAccId)) {
        jobAccSel.value = prevAccId;
      }
      populateGroupsForSelectedAccount();

      const jobsList = document.getElementById("jobsList");
      if (!st.jobs.length) {
        jobsList.innerHTML = '<div class="sub">Henüz açık grup gönderim kanalı yok. Yukarıdan hesap ve grup seçip kanal açabilirsiniz.</div>';
      } else {
        jobsList.innerHTML = st.jobs.map((job) => {
          const acc = st.accounts.find((a) => a.id === job.accountId);
          const accName = acc ? acc.label : job.accountId;
          const runBadge = job.running
            ? '<span class="badge b-ok">Gönderiyor</span>'
            : '<span class="badge b-warn">Durdu</span>';
          return (
            '<div class="item">' +
              '<div class="item-main">' +
                '<div class="item-title">' + escapeHtml(accName) + ' → ' + escapeHtml(job.groupName) + ' ' + runBadge + '</div>' +
                '<div class="sub">Hız: ' + job.delayMs + 'ms (+0..' + job.jitterMs + 'ms) • Sıra: ' + (job.cursor + 1) + '. satır • Gönderilen: ' + job.sentCount + ' • ' + escapeHtml(job.lastStatus) + '</div>' +
              '</div>' +
              '<div class="row-actions">' +
                (job.running
                  ? '<button onclick="jobAction(\'' + job.id + '\', \'stop\')">Durdur</button>'
                  : '<button class="primary" onclick="jobAction(\'' + job.id + '\', \'start\')">Başlat</button>') +
                '<button onclick="jobAction(\'' + job.id + '\', \'reset\')">Sıfırla</button>' +
                '<button class="danger" onclick="deleteJob(\'' + job.id + '\')">Kapat</button>' +
              '</div>' +
            '</div>'
          );
        }).join("");
      }

      const logsBox = document.getElementById("logsBox");
      logsBox.innerHTML = (st.logs || []).map((l) =>
        '<div class="log-line log-' + l.level + '">[' + l.time + '] ' + escapeHtml(l.message) + (l.meta ? ' — ' + escapeHtml(l.meta) : '') + '</div>'
      ).join("");
    }

    function populateGroupsForSelectedAccount() {
      const accId = document.getElementById("jobAccount").value;
      const grpSel = document.getElementById("jobGroup");
      const prevGrp = grpSel.value;
      const acc = latestState.accounts.find((a) => a.id === accId);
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

    async function pairAccount() {
      try {
        const label = document.getElementById("accLabel").value;
        const phone = document.getElementById("accPhone").value;
        const res = await api("/api/accounts/pair", "POST", { label, phone });
        latestState = res.state;
        renderAll();
        alert("Pairing Kodu: " + res.pairingCode + "\\nWhatsApp > Bağlı Cihazlar > Telefon numarası ile bağla kısmına girin.");
      } catch (err) {
        alert(err.message);
      }
    }

    async function refreshGroups(id) {
      try {
        const res = await api("/api/accounts/" + id + "/refresh-groups", "POST");
        latestState = res.state;
        renderAll();
      } catch (err) {
        alert(err.message);
      }
    }

    async function reconnectAcc(id) {
      try {
        const res = await api("/api/accounts/" + id + "/reconnect", "POST");
        latestState = res.state;
        renderAll();
      } catch (err) {
        alert(err.message);
      }
    }

    async function deleteAcc(id) {
      if (!confirm("Bu hesabı ve kalıcı oturumunu silmek istiyor musunuz?")) return;
      try {
        const res = await api("/api/accounts/" + id, "DELETE");
        latestState = res.state;
        renderAll();
      } catch (err) {
        alert(err.message);
      }
    }

    async function saveMessages() {
      try {
        const res = await api("/api/messages", "POST", { messagesText: msgArea.value });
        messagesDirty = false;
        latestState = res.state;
        renderAll();
      } catch (err) {
        alert(err.message);
      }
    }

    async function createJob(autoStart) {
      try {
        const accountId = document.getElementById("jobAccount").value;
        const groupSel = document.getElementById("jobGroup");
        const groupJid = groupSel.value;
        const groupName = groupSel.options[groupSel.selectedIndex]?.text || groupJid;
        const delayMs = Number(document.getElementById("jobDelay").value) || 2000;
        const jitterMs = Number(document.getElementById("jobJitter").value) || 0;
        const loop = document.getElementById("jobLoop").checked;

        const res = await api("/api/jobs", "POST", {
          accountId, groupJid, groupName, delayMs, jitterMs, loop, autoStart
        });
        latestState = res.state;
        renderAll();
      } catch (err) {
        alert(err.message);
      }
    }

    async function jobAction(jobId, action) {
      try {
        const res = await api("/api/jobs/" + jobId + "/" + action, "POST");
        latestState = res.state;
        renderAll();
      } catch (err) {
        alert(err.message);
      }
    }

    async function deleteJob(jobId) {
      try {
        const res = await api("/api/jobs/" + jobId, "DELETE");
        latestState = res.state;
        renderAll();
      } catch (err) {
        alert(err.message);
      }
    }

    async function bulkJobs(action) {
      try {
        const res = await api("/api/jobs/bulk", "POST", { action });
        latestState = res.state;
        renderAll();
      } catch (err) {
        alert(err.message);
      }
    }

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
      try {
        const st = await api("/api/state");
        latestState = st;
        renderAll();
      } catch (_) {}
    }

    pollState();
    setInterval(pollState, 2000);
  </script>
</body>
</html>`);
});

app.listen(PORT, () => {
  addLog("success", `Panel aktif: http://localhost:${PORT}`);
});
