const express = require("express");
const fs = require("fs");
const path = require("path");
const QRCode = require("qrcode");
const { Client, LocalAuth } = require("whatsapp-web.js");

const PORT = process.env.PORT || 3000;
const BASE_DIR = __dirname;
const DATA_DIR = path.join(BASE_DIR, "data");
const SESSIONS_DIR = path.join(DATA_DIR, "sessions");
const STATE_FILE = path.join(DATA_DIR, "state.json");

for (const dir of [DATA_DIR, SESSIONS_DIR]) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

const runtime = {
  accounts: new Map(),
  chatJobs: new Map(),
  messagesText: "",
  logs: []
};

function addLog(level, message, meta = "") {
  const entry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    time: new Date().toLocaleTimeString("tr-TR"),
    level,
    message: String(message || ""),
    meta: String(meta || "")
  };
  runtime.logs.unshift(entry);
  if (runtime.logs.length > 400) {
    runtime.logs.length = 400;
  }
  const line = `[${entry.time}] [${level.toUpperCase()}] ${entry.message}${entry.meta ? ` (${entry.meta})` : ""}`;
  if (level === "error") console.error(line);
  else console.log(line);
}

process.on("uncaughtException", (err) => {
  addLog("error", `Yakalanmayan istisna (çökme engellendi): ${err?.message || err}`);
});

process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  addLog("error", `Yakalanmayan promise reddi (çökme engellendi): ${msg}`);
});

function sanitizePhone(phone) {
  return String(phone || "").replace(/\D+/g, "");
}

function loadPersistedState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      return {
        accounts: Array.isArray(raw.accounts) ? raw.accounts : [],
        messagesText: typeof raw.messagesText === "string" ? raw.messagesText : "",
        chatJobs: Array.isArray(raw.chatJobs) ? raw.chatJobs : []
      };
    }
  } catch (err) {
    console.error("State okuma hatası:", err);
  }
  return { accounts: [], messagesText: "", chatJobs: [] };
}

function savePersistedState() {
  try {
    const cleanAccounts = [...runtime.accounts.values()].map((acc) => ({
      id: acc.id,
      sessionId: acc.sessionId,
      label: acc.label || "",
      phone: acc.phone || "",
      pushname: acc.pushname || "",
      wid: acc.wid || "",
      groups: Array.isArray(acc.groups) ? acc.groups : []
    }));

    const cleanJobs = [...runtime.chatJobs.values()].map((job) => ({
      id: job.id,
      accountId: job.accountId,
      groupId: job.groupId,
      groupName: job.groupName,
      delayMs: job.delayMs,
      jitterMs: job.jitterMs,
      typingEffect: Boolean(job.typingEffect),
      cursor: job.cursor || 0,
      sentCount: job.sentCount || 0
    }));

    const payload = {
      accounts: cleanAccounts,
      messagesText: runtime.messagesText,
      chatJobs: cleanJobs
    };
    fs.writeFileSync(STATE_FILE, JSON.stringify(payload, null, 2), "utf8");
  } catch (err) {
    console.error("State kaydetme hatası:", err);
  }
}

const initialState = loadPersistedState();
runtime.messagesText = initialState.messagesText;

function getLinesList() {
  return runtime.messagesText
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
}

function getDisplayAccountName(acc) {
  if (!acc) return "Hesap";
  if (acc.pushname && acc.phone) return `${acc.pushname} (+${acc.phone})`;
  if (acc.pushname) return acc.pushname;
  if (acc.phone) return `+${acc.phone}`;
  if (acc.label) return acc.label;
  return acc.id;
}

function createAccountRuntime(cfg) {
  return {
    id: cfg.id,
    sessionId: cfg.sessionId || cfg.id,
    label: cfg.label || "",
    phone: sanitizePhone(cfg.phone || ""),
    pushname: cfg.pushname || "",
    wid: cfg.wid || "",
    status: "disconnected",
    pairingCode: "",
    pairingRequestedAt: 0,
    qrDataUrl: "",
    groups: Array.isArray(cfg.groups) ? cfg.groups : [],
    client: null,
    initInProgress: false,
    reconnectTimer: null,
    stoppedManually: false
  };
}

function createChatJobRuntime(cfg) {
  return {
    id: cfg.id,
    accountId: cfg.accountId,
    groupId: cfg.groupId,
    groupName: cfg.groupName || cfg.groupId,
    delayMs: Math.max(300, Number(cfg.delayMs) || 2500),
    jitterMs: Math.max(0, Number(cfg.jitterMs) || 0),
    typingEffect: cfg.typingEffect !== undefined ? Boolean(cfg.typingEffect) : true,
    cursor: Number(cfg.cursor) || 0,
    sentCount: Number(cfg.sentCount) || 0,
    running: false,
    stoppedByUser: true,
    lastStatus: "Durduruldu (Başlatılmadı)",
    timer: null
  };
}

async function syncWhatsAppGroups(acc) {
  if (!acc || !acc.client || acc.status !== "connected") {
    return acc?.groups || [];
  }

  try {
    const chats = await acc.client.getChats();
    const groups = [];
    for (const chat of chats || []) {
      const isGroup = Boolean(chat?.isGroup || (chat?.id?._serialized || "").endsWith("@g.us"));
      if (!isGroup) continue;
      const id = chat?.id?._serialized || "";
      if (!id) continue;
      groups.push({
        id,
        name: chat?.name || id,
        participantsCount: Array.isArray(chat?.participants) ? chat.participants.length : 0
      });
    }
    groups.sort((a, b) => a.name.localeCompare(b.name, "tr"));
    acc.groups = groups;
    savePersistedState();
    return groups;
  } catch (err) {
    addLog("warn", `Gruplar çekilemedi: ${err.message}`, getDisplayAccountName(acc));
    return acc.groups || [];
  }
}

function pauseChatJobsForAccount(accountId, reason = "Hesap bağlı değil") {
  for (const job of runtime.chatJobs.values()) {
    if (job.accountId === accountId && job.running) {
      stopChatJob(job.id, reason, false);
      addLog("warn", `Grup görevi beklemeye alındı (${reason})`, job.groupName);
    }
  }
}

async function destroyClientSafe(acc) {
  if (!acc || !acc.client) return;
  const oldClient = acc.client;
  acc.client = null;
  try {
    oldClient.removeAllListeners();
    await oldClient.destroy();
  } catch (_) {}
}

async function requestPairingCodeForAccount(acc, rawPhone) {
  const cleanPhone = sanitizePhone(rawPhone || acc.phone);
  if (!cleanPhone || cleanPhone.length < 8) {
    throw new Error("Ülke koduyla birlikte geçerli bir telefon numarası girin (ör. 905xxxxxxxxx).");
  }
  acc.phone = cleanPhone;
  savePersistedState();

  if (!acc.client || acc.initInProgress) {
    await initAccountClient(acc, true);
  }

  if (!acc.client || typeof acc.client.requestPairingCode !== "function") {
    throw new Error("Pairing kodu şu an üretilemiyor; istemci hazırlandığında tekrar deneyin.");
  }

  const code = await acc.client.requestPairingCode(cleanPhone);
  acc.pairingCode = String(code || "").trim();
  acc.pairingRequestedAt = Date.now();
  acc.status = "pairing";
  addLog("success", `Eşleşme (Pairing) kodu üretildi: ${acc.pairingCode}`, `+${cleanPhone}`);
  return acc.pairingCode;
}

async function initAccountClient(acc, forceRestart = false) {
  if (!acc) throw new Error("Hesap bulunamadı.");
  if (acc.initInProgress && !forceRestart) return;

  if (acc.reconnectTimer) {
    clearTimeout(acc.reconnectTimer);
    acc.reconnectTimer = null;
  }

  if (forceRestart && acc.client) {
    await destroyClientSafe(acc);
  }

  acc.initInProgress = true;
  acc.stoppedManually = false;
  acc.status = "connecting";

  const executablePath =
    process.env.PUPPETEER_EXECUTABLE_PATH ||
    (fs.existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" :
    fs.existsSync("/usr/bin/chromium-browser") ? "/usr/bin/chromium-browser" :
    fs.existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined);

  const puppeteerOpts = {
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-accelerated-2d-canvas",
      "--no-first-run",
      "--no-zygote",
      "--disable-gpu"
    ]
  };
  if (executablePath) {
    puppeteerOpts.executablePath = executablePath;
  }

  const client = new Client({
    authStrategy: new LocalAuth({
      clientId: acc.sessionId,
      dataPath: SESSIONS_DIR
    }),
    puppeteer: puppeteerOpts
  });

  acc.client = client;

  client.on("qr", async (qr) => {
    try {
      acc.qrDataUrl = await QRCode.toDataURL(qr);
      if (acc.status !== "pairing") {
        acc.status = "qr_ready";
      }
      addLog("info", "QR / Bağlantı hazır (Numara ile Pairing Kodu da alabilirsiniz)", getDisplayAccountName(acc));
    } catch (_) {}
  });

  client.on("authenticated", () => {
    acc.pairingCode = "";
    acc.qrDataUrl = "";
    addLog("success", "Kalıcı oturum doğrulandı ve dosyaya kaydedildi", getDisplayAccountName(acc));
  });

  client.on("auth_failure", (msg) => {
    acc.status = "auth_error";
    acc.initInProgress = false;
    pauseChatJobsForAccount(acc.id, "Oturum doğrulama hatası");
    addLog("error", `Oturum hatası: ${msg || "Kimlik doğrulanamadı"}`, getDisplayAccountName(acc));
  });

  client.on("ready", async () => {
    acc.status = "connected";
    acc.initInProgress = false;
    acc.pairingCode = "";
    acc.qrDataUrl = "";
    acc.pushname = client.info?.pushname || acc.pushname || "";
    acc.wid = client.info?.wid?._serialized || acc.wid || "";
    if (!acc.phone && client.info?.wid?.user) {
      acc.phone = sanitizePhone(client.info.wid.user);
    }
    if (!acc.label) {
      acc.label = getDisplayAccountName(acc);
    }

    const groups = await syncWhatsAppGroups(acc);
    savePersistedState();
    addLog("success", `Bağlandı • ${groups.length} grup otomatik çekildi`, getDisplayAccountName(acc));
  });

  client.on("disconnected", (reason) => {
    acc.initInProgress = false;
    acc.status = "disconnected";
    pauseChatJobsForAccount(acc.id, `Bağlantı koptu (${reason || "disconnected"})`);
    if (!acc.stoppedManually) {
      addLog("warn", `Bağlantı koptu (${reason || "disconnected"}), yeniden bağlanıyor...`, getDisplayAccountName(acc));
      acc.reconnectTimer = setTimeout(() => {
        if (!acc.stoppedManually) {
          initAccountClient(acc, true).catch(() => {});
        }
      }, 5000);
    }
  });

  try {
    await client.initialize();
  } catch (err) {
    acc.initInProgress = false;
    acc.status = "disconnected";
    addLog("error", `İstemci başlatma hatası: ${err.message}`, getDisplayAccountName(acc));
    throw err;
  }
}

function stopChatJob(jobId, reason = "Durduruldu", byUser = true) {
  const job = runtime.chatJobs.get(jobId);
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

async function sendTypingIndicator(chat, text) {
  if (!chat || typeof chat.sendStateTyping !== "function") return;
  try {
    await chat.sendStateTyping();
    const duration = Math.min(2000, Math.max(500, String(text || "").length * 35));
    await new Promise((r) => setTimeout(r, duration));
  } catch (_) {}
}

function scheduleNextMessage(jobId) {
  const job = runtime.chatJobs.get(jobId);
  if (!job || !job.running || job.stoppedByUser) return;

  const jitter = job.jitterMs > 0 ? Math.floor(Math.random() * job.jitterMs) : 0;
  const waitMs = job.delayMs + jitter;

  job.timer = setTimeout(async () => {
    const currentJob = runtime.chatJobs.get(jobId);
    if (!currentJob || !currentJob.running || currentJob.stoppedByUser) return;

    try {
      const acc = runtime.accounts.get(currentJob.accountId);
      if (!acc || acc.status !== "connected" || !acc.client) {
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

      if (currentJob.cursor >= lines.length) {
        currentJob.cursor = 0;
      }

      const textToSend = lines[currentJob.cursor];
      const lineNum = currentJob.cursor + 1;

      const chat = await acc.client.getChatById(currentJob.groupId);
      if (!chat || typeof chat.sendMessage !== "function") {
        throw new Error("Hedef WhatsApp grubuna erişilemedi.");
      }

      if (currentJob.typingEffect) {
        await sendTypingIndicator(chat, textToSend);
      }

      await chat.sendMessage(textToSend);

      currentJob.cursor = (currentJob.cursor + 1) % lines.length;
      currentJob.sentCount += 1;
      currentJob.lastStatus = `Satır #${lineNum} gönderildi (${waitMs}ms • Sonsuz Döngü${currentJob.typingEffect ? " • Typing Açık" : ""})`;
      savePersistedState();
      addLog("info", `Satır #${lineNum} gönderildi`, `${getDisplayAccountName(acc)} -> ${currentJob.groupName}`);
    } catch (err) {
      currentJob.lastStatus = `Gönderim hatası: ${err.message}`;
      addLog("error", `Mesaj gönderilemedi: ${err.message}`, currentJob.groupName);
    }

    if (currentJob.running && !currentJob.stoppedByUser) {
      scheduleNextMessage(jobId);
    }
  }, waitMs);
}

function startChatJob(jobId) {
  const job = runtime.chatJobs.get(jobId);
  if (!job) throw new Error("Görev bulunamadı.");

  const acc = runtime.accounts.get(job.accountId);
  if (!acc) throw new Error("Seçili hesap bulunamadı.");
  if (acc.status !== "connected") {
    throw new Error(`"${getDisplayAccountName(acc)}" hesabı bağlı değil (Durum: ${acc.status}).`);
  }

  const lines = getLinesList();
  if (lines.length === 0) {
    throw new Error("Önce mesaj tablosuna en az 1 satır mesaj yazıp kaydedin.");
  }

  job.stoppedByUser = false;
  if (job.cursor >= lines.length) {
    job.cursor = 0;
  }

  if (job.timer) {
    clearTimeout(job.timer);
    job.timer = null;
  }

  job.running = true;
  job.lastStatus = "Çalışıyor (Sonsuz Döngü Aktif)...";
  savePersistedState();
  addLog(
    "success",
    `Grup döngüsü başlatıldı (Hız: ${job.delayMs}ms${job.jitterMs ? ` +0..${job.jitterMs}ms` : ""} • Typing: ${job.typingEffect ? "Açık" : "Kapalı"} • Sonsuz Döngü)`,
    `${getDisplayAccountName(acc)} -> ${job.groupName}`
  );
  scheduleNextMessage(job.id);
}

for (const accCfg of initialState.accounts) {
  const acc = createAccountRuntime(accCfg);
  runtime.accounts.set(acc.id, acc);
}
for (const jobCfg of initialState.chatJobs) {
  const job = createChatJobRuntime(jobCfg);
  job.running = false;
  job.stoppedByUser = true;
  job.lastStatus = "Durduruldu (Başlatılmadı)";
  runtime.chatJobs.set(job.id, job);
}

(async () => {
  for (const acc of runtime.accounts.values()) {
    try {
      await initAccountClient(acc, false);
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 1200));
  }
})();

const app = express();
app.use(express.json({ limit: "5mb" }));

function serializeState() {
  const accounts = [...runtime.accounts.values()].map((acc) => ({
    id: acc.id,
    sessionId: acc.sessionId,
    label: acc.label,
    displayName: getDisplayAccountName(acc),
    phone: acc.phone,
    pushname: acc.pushname,
    status: acc.status,
    pairingCode: acc.pairingCode || "",
    qrDataUrl: acc.qrDataUrl || "",
    groups: acc.groups || []
  }));

  const chatJobs = [...runtime.chatJobs.values()].map((job) => ({
    id: job.id,
    accountId: job.accountId,
    groupId: job.groupId,
    groupName: job.groupName,
    delayMs: job.delayMs,
    jitterMs: job.jitterMs,
    typingEffect: Boolean(job.typingEffect),
    cursor: job.cursor,
    sentCount: job.sentCount,
    running: Boolean(job.running && !job.stoppedByUser),
    lastStatus: job.lastStatus
  }));

  return {
    accounts,
    chatJobs,
    messagesText: runtime.messagesText,
    lineCount: getLinesList().length,
    logs: runtime.logs
  };
}

app.get("/health", (req, res) => {
  res.json({ ok: true, accounts: runtime.accounts.size });
});

app.get("/api/state", (req, res) => {
  res.json(serializeState());
});

app.post("/api/accounts", async (req, res) => {
  try {
    const { label, phone, requestPairing } = req.body || {};
    const cleanPhone = sanitizePhone(phone);
    const id = `wa_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const acc = createAccountRuntime({
      id,
      sessionId: id,
      label: String(label || "").trim(),
      phone: cleanPhone,
      groups: []
    });

    runtime.accounts.set(acc.id, acc);
    savePersistedState();

    initAccountClient(acc, false).catch(() => {});

    let pairingCode = "";
    if (requestPairing && cleanPhone) {
      for (let i = 0; i < 12; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        if (acc.client && typeof acc.client.requestPairingCode === "function") {
          try {
            pairingCode = await requestPairingCodeForAccount(acc, cleanPhone);
            break;
          } catch (_) {}
        }
      }
    }

    res.json({ ok: true, accountId: acc.id, pairingCode, state: serializeState() });
  } catch (err) {
    res.status(400).json({ error: err.message || "Hesap eklenemedi." });
  }
});

app.post("/api/accounts/:id/pairing-code", async (req, res) => {
  try {
    const acc = runtime.accounts.get(req.params.id);
    if (!acc) return res.status(404).json({ error: "Hesap bulunamadı." });
    const { phone } = req.body || {};
    const code = await requestPairingCodeForAccount(acc, phone || acc.phone);
    res.json({ ok: true, pairingCode: code, state: serializeState() });
  } catch (err) {
    res.status(400).json({ error: err.message || "Pairing kodu alınamadı." });
  }
});

app.post("/api/accounts/:id/refresh-groups", async (req, res) => {
  try {
    const acc = runtime.accounts.get(req.params.id);
    if (!acc) return res.status(404).json({ error: "Hesap bulunamadı." });
    if (acc.status !== "connected") {
      return res.status(400).json({ error: "Grupları çekmek için hesap bağlı olmalıdır." });
    }
    const groups = await syncWhatsAppGroups(acc);
    addLog("info", `Gruplar yenilendi (${groups.length} grup)`, getDisplayAccountName(acc));
    res.json({ ok: true, state: serializeState() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/accounts/:id/reconnect", async (req, res) => {
  try {
    const acc = runtime.accounts.get(req.params.id);
    if (!acc) return res.status(404).json({ error: "Hesap bulunamadı." });
    initAccountClient(acc, true).catch(() => {});
    res.json({ ok: true, state: serializeState() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete("/api/accounts/:id", async (req, res) => {
  try {
    const accId = req.params.id;
    const acc = runtime.accounts.get(accId);
    if (!acc) return res.status(404).json({ error: "Hesap bulunamadı." });

    pauseChatJobsForAccount(accId, "Hesap silindi");
    for (const [jid, j] of runtime.chatJobs.entries()) {
      if (j.accountId === accId) runtime.chatJobs.delete(jid);
    }

    acc.stoppedManually = true;
    if (acc.reconnectTimer) clearTimeout(acc.reconnectTimer);
    await destroyClientSafe(acc);

    const sessionFolder = path.join(SESSIONS_DIR, `session-${acc.sessionId}`);
    if (fs.existsSync(sessionFolder)) {
      fs.rmSync(sessionFolder, { recursive: true, force: true });
    }

    runtime.accounts.delete(accId);
    savePersistedState();
    addLog("warn", "Hesap ve oturum dosyası silindi", acc.label || accId);
    res.json({ ok: true, state: serializeState() });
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

app.post("/api/chat-jobs", (req, res) => {
  try {
    const { accountId, groupId, delayMs, jitterMs, typingEffect } = req.body || {};
    const acc = runtime.accounts.get(accountId);
    if (!acc) return res.status(400).json({ error: "Geçerli bir hesap seçin." });
    if (!groupId) return res.status(400).json({ error: "Geçerli bir grup seçin." });

    const matchedGroup = (acc.groups || []).find((g) => g.id === groupId);
    const id = `wjob_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    const job = createChatJobRuntime({
      id,
      accountId: acc.id,
      groupId,
      groupName: matchedGroup?.name || groupId,
      delayMs: Number(delayMs) || 2500,
      jitterMs: Number(jitterMs) || 0,
      typingEffect: typingEffect !== undefined ? Boolean(typingEffect) : true,
      cursor: 0,
      sentCount: 0
    });

    job.running = false;
    job.stoppedByUser = true;
    job.lastStatus = "Durduruldu (Başlatılmadı)";

    runtime.chatJobs.set(job.id, job);
    savePersistedState();
    addLog("info", "Yeni WhatsApp grup görevi eklendi", `${getDisplayAccountName(acc)} -> ${job.groupName}`);
    res.json({ ok: true, jobId: job.id, state: serializeState() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch("/api/chat-jobs/:id", (req, res) => {
  const job = runtime.chatJobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Görev bulunamadı." });

  const { delayMs, jitterMs, typingEffect } = req.body || {};
  if (delayMs !== undefined) job.delayMs = Math.max(300, Number(delayMs) || 2500);
  if (jitterMs !== undefined) job.jitterMs = Math.max(0, Number(jitterMs) || 0);
  if (typingEffect !== undefined) job.typingEffect = Boolean(typingEffect);

  savePersistedState();
  addLog("info", `Grup ayarları güncellendi (${job.delayMs}ms • Typing: ${job.typingEffect ? "Açık" : "Kapalı"})`, job.groupName);
  res.json({ ok: true, state: serializeState() });
});

app.post("/api/chat-jobs/:id/start", (req, res) => {
  try {
    startChatJob(req.params.id);
    res.json({ ok: true, state: serializeState() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/chat-jobs/:id/stop", (req, res) => {
  stopChatJob(req.params.id, "Kullanıcı tarafından durduruldu", true);
  addLog("warn", "Grup görevi durduruldu", req.params.id);
  res.json({ ok: true, state: serializeState() });
});

app.post("/api/chat-jobs/:id/reset", (req, res) => {
  const job = runtime.chatJobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Görev bulunamadı." });
  job.cursor = 0;
  job.sentCount = 0;
  job.lastStatus = job.running ? "Çalışıyor (Sayaç sıfırlandı)" : "Durduruldu (Sayaç sıfırlandı)";
  savePersistedState();
  res.json({ ok: true, state: serializeState() });
});

app.delete("/api/chat-jobs/:id", (req, res) => {
  stopChatJob(req.params.id, "Silindi", true);
  runtime.chatJobs.delete(req.params.id);
  savePersistedState();
  res.json({ ok: true, state: serializeState() });
});

app.post("/api/chat-jobs/bulk", (req, res) => {
  const { action } = req.body || {};
  const errors = [];
  if (action === "start_all") {
    for (const job of runtime.chatJobs.values()) {
      try {
        startChatJob(job.id);
      } catch (err) {
        errors.push(err.message);
      }
    }
  } else if (action === "stop_all") {
    for (const job of runtime.chatJobs.values()) {
      stopChatJob(job.id, "Tümü durduruldu", true);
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
  <title>WhatsApp Multi Account Panel</title>
  <style>
    :root {
      --bg: #08080a;
      --panel: #101014;
      --panel-2: #16161c;
      --border: #25252e;
      --text: #f4f4f6;
      --muted: #8e8e9c;
      --accent: #ffffff;
      --accent-ink: #08080a;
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
      padding: 18px;
    }
    .wrap { max-width: 1320px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
    .topbar {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
      background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px 18px;
    }
    .brand { font-size: 16px; font-weight: 700; letter-spacing: 0.4px; }
    .sub { color: var(--muted); font-size: 12px; }
    .row-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
    @media (max-width: 960px) { .grid-2 { grid-template-columns: 1fr; } }
    .card {
      background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 16px;
      display: flex; flex-direction: column; gap: 12px;
    }
    .card-title { font-size: 14px; font-weight: 600; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    label { font-size: 12px; color: var(--muted); display: block; margin-bottom: 4px; }
    input, select, textarea {
      width: 100%; background: var(--panel-2); color: var(--text); border: 1px solid var(--border);
      border-radius: 7px; padding: 8px 10px; font-size: 13px; outline: none;
    }
    input:focus, select:focus, textarea:focus { border-color: #555566; }
    textarea { min-height: 220px; resize: vertical; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    button {
      background: var(--panel-2); color: var(--text); border: 1px solid var(--border);
      border-radius: 7px; padding: 8px 12px; font-size: 12px; font-weight: 600; cursor: pointer;
    }
    button:hover:not(:disabled) { border-color: #5b5b6d; background: #1e1e26; }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    button.primary { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
    button.danger { border-color: rgba(239, 68, 68, 0.45); color: #fca5a5; }
    button.danger:hover:not(:disabled) { background: rgba(239, 68, 68, 0.14); }
    .form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; align-items: end; }
    .list { display: flex; flex-direction: column; gap: 8px; }
    .item {
      background: var(--panel-2); border: 1px solid var(--border); border-radius: 8px; padding: 12px;
      display: flex; flex-direction: column; gap: 10px;
    }
    .item-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
    .item-main { display: flex; flex-direction: column; gap: 2px; }
    .item-title { font-weight: 600; font-size: 13px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .badge {
      font-size: 11px; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--border);
      text-transform: uppercase; letter-spacing: 0.3px;
    }
    .b-ok { color: var(--ok); border-color: rgba(34, 197, 94, 0.35); background: rgba(34, 197, 94, 0.08); }
    .b-warn { color: var(--warn); border-color: rgba(234, 179, 8, 0.35); background: rgba(234, 179, 8, 0.08); }
    .b-err { color: var(--err); border-color: rgba(239, 68, 68, 0.35); background: rgba(239, 68, 68, 0.08); }
    .sub-box {
      background: #0c0c0f; border: 1px solid var(--border); border-radius: 7px; padding: 10px;
      display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 8px; align-items: end;
    }
    .pair-code {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 15px; font-weight: 700; letter-spacing: 2px; color: #86efac;
      background: #08080a; border: 1px solid rgba(34, 197, 94, 0.35); border-radius: 6px; padding: 6px 10px;
      display: inline-block;
    }
    .qr-img { width: 132px; height: 132px; border-radius: 8px; border: 1px solid var(--border); background: #fff; }
    .check-row {
      display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text);
      padding: 7px 10px; background: var(--panel-2); border: 1px solid var(--border); border-radius: 7px;
      user-select: none;
    }
    .check-row input { width: auto; margin: 0; }
    .logs {
      background: #08080a; border: 1px solid var(--border); border-radius: 8px; padding: 10px;
      max-height: 240px; overflow-y: auto; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px;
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
        <div class="brand">WHATSAPP MULTI ACCOUNT CONTROLLER</div>
        <div class="sub">Sınırsız hesap • Eşleşme (Pairing) kodu • Kalıcı oturum dosyası • Otomatik grup çekme • Typing • Sonsuz döngü</div>
      </div>
      <div class="row-actions">
        <button id="btnStartAll" class="primary" type="button">Tüm Grupları Başlat</button>
        <button id="btnStopAll" type="button">Tüm Grupları Durdur</button>
      </div>
    </div>

    <div id="toastBanner" class="toast-banner">
      <span id="toastText"></span>
      <button id="toastClose" type="button">Kapat</button>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-title">
          <span>WhatsApp Hesapları (Pairing Eşleşme Kodu)</span>
          <span class="sub" id="accCount">0 hesap</span>
        </div>

        <form id="addAccountForm" class="form-grid">
          <div>
            <label for="accLabel">Etiket (Opsiyonel)</label>
            <input id="accLabel" type="text" placeholder="Örn: Hesap 1" />
          </div>
          <div>
            <label for="accPhone">Telefon (Ülke Koduyla)</label>
            <input id="accPhone" type="text" placeholder="905xxxxxxxxx" />
          </div>
          <div>
            <button id="btnAddAccount" class="primary" style="width:100%" type="submit">Hesap Ekle &amp; Kod Al</button>
          </div>
        </form>

        <div id="accountsList" class="list"></div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Mesaj Tablosu (Her Satır 1 Mesaj)</span>
          <span class="sub" id="lineCount">0 satır</span>
        </div>
        <textarea id="messagesArea" placeholder="1. satır mesaj&#10;2. satır mesaj&#10;3. satır mesaj"></textarea>
        <div class="row-actions" style="justify-content: space-between; align-items: center;">
          <span class="sub">Sonsuz döngü aktif. Siz başlatmadan hiçbir gruba mesaj atılmaz.</span>
          <button id="btnSaveMessages" class="primary" type="button">Tabloyu Kaydet</button>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>Grup Mesaj Görevleri (Hız • Typing Efekti • Sonsuz Döngü)</span>
        <span class="sub">Gruplar bağlı hesaptan otomatik çekilir</span>
      </div>

      <div class="form-grid">
        <div>
          <label for="jobAccount">Hesap Seç</label>
          <select id="jobAccount"></select>
        </div>
        <div>
          <label for="jobGroup">WhatsApp Grubu Seç</label>
          <select id="jobGroup"></select>
        </div>
        <div>
          <label for="jobDelay">Atma Hızı (ms)</label>
          <input id="jobDelay" type="number" value="2500" min="300" step="100" />
        </div>
        <div>
          <label for="jobJitter">Rastgele Sapma (ms)</label>
          <input id="jobJitter" type="number" value="500" min="0" step="100" />
        </div>
        <div>
          <label class="check-row">
            <input id="jobTyping" type="checkbox" checked />
            Typing Efekti (Yazıyor...)
          </label>
        </div>
        <div>
          <button id="btnCreateChatJob" class="primary" style="width:100%" type="button">Grup Görevi Ekle</button>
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
    let latestState = { accounts: [], chatJobs: [], messagesText: "", lineCount: 0, logs: [] };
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
      const opts = { method, headers: { "Content-Type": "application/json" } };
      if (body !== null) opts.body = JSON.stringify(body);
      const res = await fetch(url, opts);
      let data = {};
      try { data = await res.json(); } catch (_) { data = {}; }
      if (!res.ok) throw new Error(data.error || ("HTTP " + res.status + " hatası"));
      return data;
    }

    function statusBadge(status) {
      if (status === "connected") return '<span class="badge b-ok">Bağlı</span>';
      if (status === "pairing") return '<span class="badge b-warn">Pairing Kodu Hazır</span>';
      if (status === "connecting" || status === "qr_ready") return '<span class="badge b-warn">Bağlanıyor</span>';
      return '<span class="badge b-err">' + escapeHtml(status) + '</span>';
    }

    function renderAll() {
      const st = latestState || { accounts: [], chatJobs: [], messagesText: "", lineCount: 0, logs: [] };
      const accounts = st.accounts || [];
      const jobs = st.chatJobs || [];

      document.getElementById("accCount").textContent = accounts.length + " hesap";
      document.getElementById("lineCount").textContent = (st.lineCount || 0) + " satır";

      if (!messagesDirty) {
        msgArea.value = st.messagesText || "";
      }

      const accList = document.getElementById("accountsList");
      if (!accounts.length) {
        accList.innerHTML = '<div class="sub">Henüz hesap eklenmedi. Telefon numarası girip pairing kodu alabilirsiniz.</div>';
      } else {
        accList.innerHTML = accounts.map((acc) => {
          const groups = acc.groups || [];
          const pairingHtml = acc.pairingCode
            ? '<div><div class="sub">Eşleşme Kodu (Telefon &gt; Bağlı Cihazlar &gt; Telefon Numarası ile Bağla):</div><div class="pair-code">' + escapeHtml(acc.pairingCode) + '</div></div>'
            : "";
          const qrHtml = (acc.qrDataUrl && acc.status !== "connected")
            ? '<div><div class="sub">Alternatif QR:</div><img class="qr-img" src="' + escapeAttr(acc.qrDataUrl) + '" alt="QR" /></div>'
            : "";

          return (
            '<div class="item" data-acc-id="' + escapeAttr(acc.id) + '">' +
              '<div class="item-top">' +
                '<div class="item-main">' +
                  '<div class="item-title">' + escapeHtml(acc.displayName || acc.label) + ' ' + statusBadge(acc.status) + '</div>' +
                  '<div class="sub">Oturum: ' + escapeHtml(acc.sessionId) + ' • Çekilen Grup: ' + groups.length + '</div>' +
                '</div>' +
                '<div class="row-actions">' +
                  '<button type="button" data-acc-action="refresh" data-id="' + escapeAttr(acc.id) + '">Grupları Çek</button>' +
                  '<button type="button" data-acc-action="reconnect" data-id="' + escapeAttr(acc.id) + '">Yeniden Bağla</button>' +
                  '<button type="button" class="danger" data-acc-action="delete" data-id="' + escapeAttr(acc.id) + '">Sil</button>' +
                '</div>' +
              '</div>' +
              (acc.status !== "connected"
                ? ('<div class="sub-box">' +
                    '<div>' +
                      '<label>Telefon Numarası (Pairing Kodu)</label>' +
                      '<input type="text" value="' + escapeAttr(acc.phone || "") + '" placeholder="905xxxxxxxxx" data-pair-phone="' + escapeAttr(acc.id) + '" />' +
                    '</div>' +
                    '<div>' +
                      '<button type="button" class="primary" style="width:100%" data-acc-action="pairing" data-id="' + escapeAttr(acc.id) + '">Pairing Kodu Üret</button>' +
                    '</div>' +
                  '</div>')
                : "") +
              ((pairingHtml || qrHtml) ? ('<div class="row-actions" style="gap:14px">' + pairingHtml + qrHtml + '</div>') : "") +
            '</div>'
          );
        }).join("");
      }

      const jobAccSel = document.getElementById("jobAccount");
      const prevAccId = jobAccSel.value;
      jobAccSel.innerHTML = accounts.map((a) =>
        '<option value="' + escapeAttr(a.id) + '">' + escapeHtml(a.displayName || a.label) + ' (' + escapeHtml(a.status) + ')</option>'
      ).join("");
      if (prevAccId && accounts.some((a) => a.id === prevAccId)) {
        jobAccSel.value = prevAccId;
      }
      populateGroupsForSelectedAccount();

      const jobsList = document.getElementById("jobsList");
      if (!jobs.length) {
        jobsList.innerHTML = '<div class="sub">Henüz grup görevi yok. Hesap ve WhatsApp grubu seçip ekleyebilirsiniz.</div>';
      } else {
        jobsList.innerHTML = jobs.map((job) => {
          const acc = accounts.find((a) => a.id === job.accountId);
          const accName = acc ? (acc.displayName || acc.label) : job.accountId;
          const runBadge = job.running
            ? '<span class="badge b-ok">Çalışıyor • Sonsuz Döngü</span>'
            : '<span class="badge b-warn">Durduruldu</span>';
          const typingBadge = job.typingEffect
            ? '<span class="badge b-ok">Typing Açık</span>'
            : '<span class="badge">Typing Kapalı</span>';

          return (
            '<div class="item" data-job-id="' + escapeAttr(job.id) + '">' +
              '<div class="item-top">' +
                '<div class="item-main">' +
                  '<div class="item-title">' + escapeHtml(accName) + ' • ' + escapeHtml(job.groupName) + ' ' + runBadge + ' ' + typingBadge + '</div>' +
                  '<div class="sub">Hız: ' + job.delayMs + 'ms (+0..' + job.jitterMs + 'ms) • Sıra: ' + (job.cursor + 1) + '. satır • Gönderilen: ' + job.sentCount + ' • ' + escapeHtml(job.lastStatus) + '</div>' +
                '</div>' +
                '<div class="row-actions">' +
                  (job.running
                    ? '<button type="button" data-job-action="stop" data-id="' + escapeAttr(job.id) + '">Durdur</button>'
                    : '<button type="button" class="primary" data-job-action="start" data-id="' + escapeAttr(job.id) + '">Başlat</button>') +
                  '<button type="button" data-job-action="reset" data-id="' + escapeAttr(job.id) + '">Sıfırla</button>' +
                  '<button type="button" class="danger" data-job-action="delete" data-id="' + escapeAttr(job.id) + '">Kapat</button>' +
                '</div>' +
              '</div>' +
              '<div class="sub-box">' +
                '<div>' +
                  '<label>Atma Hızı (ms)</label>' +
                  '<input type="number" min="300" step="100" value="' + job.delayMs + '" data-job-delay="' + escapeAttr(job.id) + '" />' +
                '</div>' +
                '<div>' +
                  '<label>Rastgele Sapma (ms)</label>' +
                  '<input type="number" min="0" step="100" value="' + job.jitterMs + '" data-job-jitter="' + escapeAttr(job.id) + '" />' +
                '</div>' +
                '<div>' +
                  '<label class="check-row">' +
                    '<input type="checkbox" ' + (job.typingEffect ? "checked" : "") + ' data-job-typing="' + escapeAttr(job.id) + '" />' +
                    'Typing Efekti' +
                  '</label>' +
                '</div>' +
                '<div>' +
                  '<button type="button" style="width:100%" data-job-action="save-cfg" data-id="' + escapeAttr(job.id) + '">Hız / Typing Güncelle</button>' +
                '</div>' +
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
      const groupSel = document.getElementById("jobGroup");
      const prevGroupId = groupSel.value;
      const acc = (latestState.accounts || []).find((a) => a.id === accId);
      const groups = acc?.groups || [];

      if (!groups.length) {
        groupSel.innerHTML = '<option value="">Grup bulunamadı (Hesap bağlanınca otomatik çekilir)</option>';
        return;
      }

      groupSel.innerHTML = groups.map((g) =>
        '<option value="' + escapeAttr(g.id) + '">' + escapeHtml(g.name) + ' (' + (g.participantsCount || 0) + ' kişi)</option>'
      ).join("");
      if (prevGroupId && groups.some((g) => g.id === prevGroupId)) {
        groupSel.value = prevGroupId;
      }
    }

    document.getElementById("jobAccount").addEventListener("change", populateGroupsForSelectedAccount);

    document.getElementById("addAccountForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("btnAddAccount");
      btn.disabled = true;
      try {
        const label = document.getElementById("accLabel").value;
        const phone = document.getElementById("accPhone").value;
        const res = await api("/api/accounts", "POST", {
          label,
          phone,
          requestPairing: Boolean(String(phone || "").trim())
        });
        latestState = res.state;
        renderAll();
        showToast(
          res.pairingCode
            ? ("Hesap eklendi. Eşleşme kodunuz: " + res.pairingCode)
            : "Hesap eklendi. Bağlantı başlatıldı.",
          "ok"
        );
      } catch (err) {
        showToast(err.message, "err");
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("accountsList").addEventListener("click", async (e) => {
      const target = e.target.closest("button[data-acc-action]");
      if (!target) return;
      const action = target.getAttribute("data-acc-action");
      const id = target.getAttribute("data-id");
      target.disabled = true;
      try {
        if (action === "pairing") {
          const inp = document.querySelector('input[data-pair-phone="' + cssEscape(id) + '"]');
          const phone = inp ? inp.value : "";
          const res = await api("/api/accounts/" + encodeURIComponent(id) + "/pairing-code", "POST", { phone });
          latestState = res.state;
          renderAll();
          showToast("Eşleşme kodu üretildi: " + res.pairingCode, "ok");
        } else if (action === "refresh") {
          const res = await api("/api/accounts/" + encodeURIComponent(id) + "/refresh-groups", "POST");
          latestState = res.state;
          renderAll();
          showToast("WhatsApp grupları yenilendi.", "ok");
        } else if (action === "reconnect") {
          const res = await api("/api/accounts/" + encodeURIComponent(id) + "/reconnect", "POST");
          latestState = res.state;
          renderAll();
          showToast("Hesap yeniden bağlanıyor.", "ok");
        } else if (action === "delete") {
          const res = await api("/api/accounts/" + encodeURIComponent(id), "DELETE");
          latestState = res.state;
          renderAll();
          showToast("Hesap ve oturum dosyası silindi.", "ok");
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
        showToast("Mesaj tablosu kaydedildi (" + res.lineCount + " satır • Sonsuz döngü aktif).", "ok");
      } catch (err) {
        showToast(err.message, "err");
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById("btnCreateChatJob").addEventListener("click", async () => {
      const btn = document.getElementById("btnCreateChatJob");
      btn.disabled = true;
      try {
        const accountId = document.getElementById("jobAccount").value;
        const groupId = document.getElementById("jobGroup").value;
        const delayMs = Number(document.getElementById("jobDelay").value) || 2500;
        const jitterMs = Number(document.getElementById("jobJitter").value) || 0;
        const typingEffect = document.getElementById("jobTyping").checked;

        const res = await api("/api/chat-jobs", "POST", {
          accountId,
          groupId,
          delayMs,
          jitterMs,
          typingEffect
        });
        latestState = res.state;
        renderAll();
        showToast("Grup görevi eklendi. Başlatmak için Başlat butonuna basın.", "ok");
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
          const res = await api("/api/chat-jobs/" + encodeURIComponent(id), "DELETE");
          latestState = res.state;
          renderAll();
          showToast("Grup görevi silindi.", "ok");
        } else if (action === "save-cfg") {
          const delayInput = document.querySelector('input[data-job-delay="' + cssEscape(id) + '"]');
          const jitterInput = document.querySelector('input[data-job-jitter="' + cssEscape(id) + '"]');
          const typingInput = document.querySelector('input[data-job-typing="' + cssEscape(id) + '"]');
          const res = await api("/api/chat-jobs/" + encodeURIComponent(id), "PATCH", {
            delayMs: Number(delayInput?.value) || 2500,
            jitterMs: Number(jitterInput?.value) || 0,
            typingEffect: Boolean(typingInput?.checked)
          });
          latestState = res.state;
          renderAll();
          showToast("Hız ve typing ayarları güncellendi.", "ok");
        } else {
          const res = await api("/api/chat-jobs/" + encodeURIComponent(id) + "/" + encodeURIComponent(action), "POST");
          latestState = res.state;
          renderAll();
          showToast(
            action === "start" ? "Grup döngüsü başlatıldı (Sonsuz döngü aktif)." :
            action === "stop" ? "Grup döngüsü durduruldu." :
            "Sayaç sıfırlandı.",
            "ok"
          );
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
        const res = await api("/api/chat-jobs/bulk", "POST", { action: "start_all" });
        latestState = res.state;
        renderAll();
        if (res.errors && res.errors.length) showToast(res.errors[0], "err");
        else showToast("Tüm gruplar başlatıldı (Sonsuz döngü aktif).", "ok");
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
        const res = await api("/api/chat-jobs/bulk", "POST", { action: "stop_all" });
        latestState = res.state;
        renderAll();
        showToast("Tüm gruplar durduruldu.", "ok");
      } catch (err) {
        showToast(err.message, "err");
      } finally {
        btn.disabled = false;
      }
    });

    function cssEscape(str) {
      return String(str || "").replace(/["\\]/g, "\\$&");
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

app.listen(PORT, "0.0.0.0", () => {
  addLog("success", `WhatsApp panel aktif: http://0.0.0.0:${PORT}`);
});
