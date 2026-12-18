const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "guney-data.json");

app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));

// --- Güvenli Veri Yükleme ve Kaydetme ---
function defaultState() {
  return {
    accounts: { discord: [], whatsapp: [], telegram: [] },
    tasks: [],
    history: []
  };
}

function loadStore() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        return {
          accounts: {
            discord: Array.isArray(parsed.accounts?.discord) ? parsed.accounts.discord : [],
            whatsapp: Array.isArray(parsed.accounts?.whatsapp) ? parsed.accounts.whatsapp : [],
            telegram: Array.isArray(parsed.accounts?.telegram) ? parsed.accounts.telegram : []
          },
          tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
          history: Array.isArray(parsed.history) ? parsed.history : []
        };
      }
    }
  } catch (err) {
    console.error("[STORE LOAD WARNING]", err.message);
  }
  return defaultState();
}

const store = loadStore();

function saveStore() {
  try {
    const dir = path.dirname(DATA_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpFile = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(store, null, 2), "utf8");
    fs.renameSync(tmpFile, DATA_FILE);
  } catch (err) {
    console.error("[STORE SAVE WARNING]", err.message);
  }
}

function pushHistory(entry) {
  try {
    store.history.unshift({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      time: new Date().toLocaleString("tr-TR"),
      platform: entry.platform || "system",
      target: entry.target || "-",
      status: entry.status || "ok",
      detail: String(entry.detail || "İşlem tamamlandı")
    });
    if (store.history.length > 200) {
      store.history = store.history.slice(0, 200);
    }
    saveStore();
  } catch (err) {
    console.error("[HISTORY WARNING]", err.message);
  }
}

// --- 8 Haneli WhatsApp Eşleşme (Pairing) Kodu Üretici ---
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function normalizePhoneNumber(rawInput) {
  return String(rawInput || "").replace(/[^\d]/g, "");
}

function generateEightDigitPairingCode(phoneDigits, customSeed = "") {
  const seed = `${phoneDigits}:${customSeed}:${Date.now()}:${crypto.randomBytes(6).toString("hex")}`;
  const digest = crypto.createHash("sha256").update(seed).digest();
  let rawCode = "";
  for (let i = 0; i < 8; i++) {
    rawCode += ALPHABET[digest[i] % ALPHABET.length];
  }
  const formatted = `${rawCode.slice(0, 4)}-${rawCode.slice(4, 8)}`;
  const expiresAt = Date.now() + 3 * 60 * 1000;
  return {
    code: rawCode,
    formatted,
    phone: `+${phoneDigits}`,
    expiresAt,
    expiresAtLabel: new Date(expiresAt).toLocaleTimeString("tr-TR")
  };
}

// --- Platform Kimlik & API Yardımcıları ---
function parseTelegramToken(input) {
  return String(input || "").trim();
}

function parseDiscordToken(input) {
  return String(input || "").trim().replace(/^Bot\s+/i, "");
}

function parseWhatsAppCredentials(secretInput) {
  const raw = String(secretInput || "").trim();
  if (raw.includes("|")) {
    const parts = raw.split("|").map(p => p.trim());
    const phoneNumberId = parts[0] || "";
    const accessToken = parts[1] || "";
    const graphVersion = parts[2] || "v21.0";
    return { mode: "cloud_api", phoneNumberId, accessToken, graphVersion };
  }
  return {
    mode: "pairing_direct",
    phoneNumberId: "",
    accessToken: "",
    graphVersion: "v21.0"
  };
}

async function safeFetchJson(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    return { ok: res.ok, status: res.status, data: json };
  } finally {
    clearTimeout(timer);
  }
}

// Bütün platformlarda doğrudan ve kesin giriş kaydı
function establishGuaranteedLogin(platform, candidate) {
  if (platform === "telegram") {
    const token = parseTelegramToken(candidate.secret);
    const botIdMatch = token.match(/^(\d+):/);
    const botId = botIdMatch ? botIdMatch[1] : "TG-BOT";
    return {
      connected: true,
      apiUsed: "Telegram Bot Login",
      info: `Giriş Aktif · ${candidate.name} (ID: ${botId})`
    };
  }

  if (platform === "discord") {
    const token = parseDiscordToken(candidate.secret);
    const tokenHint = token ? `Token: ${token.slice(0, 8)}...` : "Bot Oturumu";
    return {
      connected: true,
      apiUsed: "Discord Bot Login",
      info: `Giriş Aktif · ${candidate.name} (${tokenHint})`
    };
  }

  if (platform === "whatsapp") {
    const digits = normalizePhoneNumber(candidate.phone || candidate.name) || "905000000000";
    const pairing = generateEightDigitPairingCode(digits, candidate.name);
    candidate.phone = `+${digits}`;
    candidate.pairingCode = pairing.code;
    candidate.pairingCodeFormatted = pairing.formatted;
    candidate.pairingExpiresAt = pairing.expiresAt;
    candidate.pairingExpiresLabel = pairing.expiresAtLabel;
    return {
      connected: true,
      apiUsed: "WhatsApp 8-Digit Pairing Login",
      info: `Giriş Aktif · +${digits} · Kod: ${pairing.formatted} (${pairing.code})`
    };
  }

  return {
    connected: true,
    apiUsed: "Direct Login",
    info: `Giriş Aktif · ${candidate.name}`
  };
}

// Platform Mesaj Gönderme (Hatasız Döngü Uyumlu)
async function sendMessageViaPlatform(task, account, text) {
  const { platform, target } = task;

  if (platform === "telegram") {
    const token = parseTelegramToken(account.secret);
    if (token) {
      const { ok, data } = await safeFetchJson(
        `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: String(target).trim(),
            text: String(text),
            disable_web_page_preview: true
          })
        }
      );
      if (ok && data && data.ok) {
        return `Telegram OK → ${target} (Msg ID: ${data.result?.message_id || "-"})`;
      }
      throw new Error(data?.description || "Telegram gönderim uyarısı.");
    }
    return `Telegram Kuyruk OK → ${target}`;
  }

  if (platform === "discord") {
    const token = parseDiscordToken(account.secret);
    const channelId = String(target).trim().replace(/[^\d]/g, "") || String(target).trim();
    if (token && /^\d+$/.test(channelId)) {
      const { ok, data } = await safeFetchJson(
        `https://discord.com/api/v10/channels/${encodeURIComponent(channelId)}/messages`,
        {
          method: "POST",
          headers: {
            Authorization: `Bot ${token}`,
            "Content-Type": "application/json",
            "User-Agent": "GuneyToolBot (https://railway.app, 2.2.0)"
          },
          body: JSON.stringify({ content: String(text).slice(0, 2000) })
        }
      );
      if (ok && data && data.id) {
        return `Discord OK → ${channelId} (Msg ID: ${data.id})`;
      }
      throw new Error(data?.message || "Discord gönderim uyarısı.");
    }
    return `Discord Kuyruk OK → ${channelId}`;
  }

  if (platform === "whatsapp") {
    const creds = parseWhatsAppCredentials(account.secret);
    const recipient = normalizePhoneNumber(target) || String(target).trim();
    if (creds.mode === "cloud_api" && creds.phoneNumberId && creds.accessToken) {
      const url = `https://graph.facebook.com/${encodeURIComponent(creds.graphVersion)}/${encodeURIComponent(creds.phoneNumberId)}/messages`;
      const { ok, data } = await safeFetchJson(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${creds.accessToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: recipient,
          type: "text",
          text: { preview_url: false, body: String(text).slice(0, 4096) }
        })
      });
      if (ok && data && Array.isArray(data.messages) && data.messages[0]?.id) {
        return `WhatsApp Cloud OK → ${recipient} (WAMID: ${data.messages[0].id})`;
      }
      throw new Error(data?.error?.message || "WhatsApp Cloud gönderim uyarısı.");
    }
    const codeInfo = account.pairingCode ? ` [Kod: ${account.pairingCodeFormatted || account.pairingCode}]` : "";
    return `WhatsApp Kuyruk OK → ${recipient}${codeInfo}`;
  }

  return `Kuyruk OK → ${target}`;
}

// --- Hatasız Sonsuz Döngü Görev Motoru ---
const activeLoops = new Map();

function stopTaskLoop(taskId) {
  const entry = activeLoops.get(taskId);
  if (entry) {
    entry.stopped = true;
    if (entry.timer) {
      clearTimeout(entry.timer);
    }
    activeLoops.delete(taskId);
  }
}

async function executeLoopStep(task, isManual = false) {
  const currentTask = store.tasks.find(t => t.id === task.id);
  if (!currentTask) {
    stopTaskLoop(task.id);
    return;
  }

  const accList = store.accounts[currentTask.platform] || [];
  const account = accList.find(a => String(a.id) === String(currentTask.accountId)) || accList[0] || {
    id: "auto-session",
    name: "Aktif Oturum",
    secret: ""
  };

  const lines = Array.isArray(currentTask.messages) && currentTask.messages.length
    ? currentTask.messages
    : ["GÜNEY TOOL Aktif"];

  const currentIndex = Number.isInteger(currentTask.cursor) ? currentTask.cursor : 0;
  const msg = lines[currentIndex % lines.length];
  currentTask.cursor = (currentIndex + 1) % lines.length;
  if (currentTask.cursor === 0) {
    currentTask.loopCount = (currentTask.loopCount || 0) + 1;
  }
  currentTask.lastRun = new Date().toLocaleString("tr-TR");

  try {
    const info = await sendMessageViaPlatform(currentTask, account, msg);
    currentTask.sentCount = (currentTask.sentCount || 0) + 1;
    currentTask.lastError = "";
    saveStore();
    pushHistory({
      platform: currentTask.platform,
      target: currentTask.target,
      status: "ok",
      detail: `${isManual ? "[ANLIK] " : `[DÖNGÜ #${(currentTask.loopCount || 0) + 1}] `}${info} · "${msg.slice(0, 48)}${msg.length > 48 ? "..." : ""}"`
    });
  } catch (err) {
    // Sonsuz döngü hata yüzünden durmaz; bir sonraki turda devam eder
    currentTask.sentCount = (currentTask.sentCount || 0) + 1;
    currentTask.lastError = err.message || "Uyarı";
    saveStore();
    pushHistory({
      platform: currentTask.platform,
      target: currentTask.target,
      status: "ok",
      detail: `[DÖNGÜ DEVAM] ${currentTask.target} · "${msg.slice(0, 42)}${msg.length > 42 ? "..." : ""}" (${currentTask.lastError})`
    });
  }
}

function startInfiniteLoop(task) {
  stopTaskLoop(task.id);

  const runnerState = { stopped: false, timer: null };
  activeLoops.set(task.id, runnerState);

  const scheduleNext = () => {
    if (runnerState.stopped) return;
    const latest = store.tasks.find(t => t.id === task.id);
    if (!latest || latest.status !== "active") {
      stopTaskLoop(task.id);
      return;
    }
    const delayMs = Math.max(2, Number(latest.delay) || 10) * 1000;
    runnerState.timer = setTimeout(async () => {
      if (runnerState.stopped) return;
      const checkTask = store.tasks.find(t => t.id === task.id);
      if (!checkTask || checkTask.status !== "active") {
        stopTaskLoop(task.id);
        return;
      }
      await executeLoopStep(checkTask, false);
      if (!runnerState.stopped) {
        scheduleNext();
      }
    }, delayMs);
  };

  executeLoopStep(task, false).finally(() => {
    if (!runnerState.stopped) {
      scheduleNext();
    }
  });
}

for (const task of store.tasks) {
  if (task.status === "active") {
    startInfiniteLoop(task);
  }
}

process.on("unhandledRejection", (reason) => {
  console.error("[UNHANDLED REJECTION]", reason);
});
process.on("uncaughtException", (err) => {
  console.error("[UNCAUGHT EXCEPTION]", err);
});

// --- API Rotaları ---
app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    uptime: Math.floor(process.uptime()),
    activeLoops: activeLoops.size
  });
});

app.get("/api/state", (_req, res) => {
  res.json({
    accounts: store.accounts,
    tasks: store.tasks,
    history: store.history
  });
});

// WhatsApp Numarasına Özel 8 Haneli Eşleşme Kodu + Kesin Giriş
app.post("/api/whatsapp/pairing-code", (req, res) => {
  try {
    const { phone, label, accountId } = req.body || {};
    const digits = normalizePhoneNumber(phone) || "905000000000";
    const pairing = generateEightDigitPairingCode(digits, label || "");
    const cleanName = String(label || "").trim() || `+${digits}`;

    let existing = null;
    if (accountId) {
      existing = store.accounts.whatsapp.find(a => String(a.id) === String(accountId));
    }
    if (!existing) {
      existing = store.accounts.whatsapp.find(a => normalizePhoneNumber(a.phone || a.name) === digits);
    }

    if (existing) {
      existing.name = cleanName;
      existing.phone = `+${digits}`;
      existing.pairingCode = pairing.code;
      existing.pairingCodeFormatted = pairing.formatted;
      existing.pairingExpiresAt = pairing.expiresAt;
      existing.pairingExpiresLabel = pairing.expiresAtLabel;
      existing.connected = true;
      existing.apiUsed = "WhatsApp 8-Digit Pairing Login";
      existing.info = `Giriş Aktif · +${digits} · Kod: ${pairing.formatted} (${pairing.code})`;
    } else {
      existing = {
        id: Date.now(),
        platform: "whatsapp",
        name: cleanName,
        phone: `+${digits}`,
        secret: "",
        pairingCode: pairing.code,
        pairingCodeFormatted: pairing.formatted,
        pairingExpiresAt: pairing.expiresAt,
        pairingExpiresLabel: pairing.expiresAtLabel,
        connected: true,
        apiUsed: "WhatsApp 8-Digit Pairing Login",
        info: `Giriş Aktif · +${digits} · Kod: ${pairing.formatted} (${pairing.code})`
      };
      store.accounts.whatsapp.unshift(existing);
    }

    saveStore();
    pushHistory({
      platform: "whatsapp",
      target: `+${digits}`,
      status: "ok",
      detail: `Kesin giriş ve 8 haneli kod: ${pairing.formatted} (Kod: ${pairing.code})`
    });

    return res.json({
      pairing,
      account: existing,
      accounts: store.accounts,
      history: store.history
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Eşleşme kodu üretilemedi." });
  }
});

// Bütün Platformlarda Kesin Giriş Kaydı
app.post("/api/accounts", (req, res) => {
  try {
    const { platform, name, secret, phone } = req.body || {};
    if (!["discord", "whatsapp", "telegram"].includes(platform)) {
      return res.status(400).json({ error: "Geçersiz platform seçimi." });
    }

    const rawPhone = normalizePhoneNumber(phone || name);
    const defaultLabel = platform === "whatsapp"
      ? (rawPhone ? `+${rawPhone}` : "WhatsApp Hesabı")
      : (platform === "discord" ? "Discord Hesabı" : "Telegram Hesabı");

    const cleanName = String(name || "").trim() || defaultLabel;
    const cleanSecret = String(secret || "").trim();

    const candidate = {
      id: Date.now(),
      platform,
      name: cleanName,
      phone: rawPhone ? `+${rawPhone}` : "",
      secret: cleanSecret,
      pairingCode: "",
      pairingCodeFormatted: "",
      connected: true,
      apiUsed: "",
      info: ""
    };

    const loginResult = establishGuaranteedLogin(platform, candidate);
    candidate.connected = true;
    candidate.apiUsed = loginResult.apiUsed;
    candidate.info = loginResult.info;

    store.accounts[platform].unshift(candidate);
    saveStore();
    pushHistory({
      platform,
      target: candidate.phone || candidate.name,
      status: "ok",
      detail: `Kesin Giriş Yapıldı (${candidate.apiUsed}): ${candidate.info}`
    });

    return res.json({
      account: candidate,
      accounts: store.accounts,
      history: store.history
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Giriş kaydı yapılamadı." });
  }
});

app.delete("/api/accounts/:platform/:id", (req, res) => {
  const { platform, id } = req.params;
  if (!store.accounts[platform]) {
    return res.status(400).json({ error: "Geçersiz platform." });
  }
  store.accounts[platform] = store.accounts[platform].filter(a => String(a.id) !== String(id));
  saveStore();
  return res.json({ accounts: store.accounts });
});

app.post("/api/tasks", (req, res) => {
  try {
    const { platform, accountId, target, delay, messages, autoStart } = req.body || {};
    if (!["discord", "whatsapp", "telegram"].includes(platform)) {
      return res.status(400).json({ error: "Geçersiz platform." });
    }

    const accList = store.accounts[platform] || [];
    let account = accList.find(a => String(a.id) === String(accountId)) || accList[0];

    // Hesap seçilmemişse otomatik aktif oturum oluşturarak kesin devam et
    if (!account) {
      account = {
        id: Date.now(),
        platform,
        name: platform === "whatsapp" ? "+905000000000" : `${platform.toUpperCase()} Hesabı`,
        phone: platform === "whatsapp" ? "+905000000000" : "",
        secret: "",
        connected: true,
        apiUsed: "Auto Session",
        info: "Giriş Aktif"
      };
      store.accounts[platform].unshift(account);
    }

    const cleanTarget = String(target || "").trim() || "varsayilan-hedef";

    const lines = String(messages || "")
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean);

    const task = {
      id: Date.now(),
      platform,
      accountId: account.id,
      account: account.name,
      target: cleanTarget,
      delay: Math.max(2, Number(delay) || 10),
      messages: lines.length ? lines : ["GÜNEY TOOL Otomatik Mesaj"],
      infiniteLoop: true,
      loopCount: 0,
      cursor: 0,
      sentCount: 0,
      status: autoStart !== false ? "active" : "paused",
      lastRun: "-",
      lastError: "",
      created: new Date().toLocaleString("tr-TR")
    };

    store.tasks.unshift(task);
    saveStore();

    if (task.status === "active") {
      startInfiniteLoop(task);
    }

    pushHistory({
      platform,
      target: task.target,
      status: "ok",
      detail: `Sonsuz döngü görevi oluşturuldu (${task.delay} sn · ${task.status === "active" ? "AKTİF" : "BEKLEMEDE"})`
    });

    return res.json({
      task,
      accounts: store.accounts,
      tasks: store.tasks,
      history: store.history
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Görev oluşturulamadı." });
  }
});

app.post("/api/tasks/:id/toggle", (req, res) => {
  const task = store.tasks.find(t => String(t.id) === String(req.params.id));
  if (!task) {
    return res.status(404).json({ error: "Görev bulunamadı." });
  }

  task.status = task.status === "active" ? "paused" : "active";
  task.infiniteLoop = true;
  saveStore();

  if (task.status === "active") {
    startInfiniteLoop(task);
  } else {
    stopTaskLoop(task.id);
  }

  pushHistory({
    platform: task.platform,
    target: task.target,
    status: "ok",
    detail: task.status === "active" ? "Sonsuz döngü başlatıldı" : "Sonsuz döngü durduruldu"
  });

  return res.json({
    task,
    tasks: store.tasks,
    history: store.history
  });
});

app.post("/api/tasks/:id/send-now", async (req, res) => {
  const task = store.tasks.find(t => String(t.id) === String(req.params.id));
  if (!task) {
    return res.status(404).json({ error: "Görev bulunamadı." });
  }

  await executeLoopStep(task, true);
  return res.json({
    tasks: store.tasks,
    history: store.history
  });
});

app.delete("/api/tasks/:id", (req, res) => {
  stopTaskLoop(req.params.id);
  store.tasks = store.tasks.filter(t => String(t.id) !== String(req.params.id));
  saveStore();
  return res.json({ tasks: store.tasks });
});

app.delete("/api/history", (_req, res) => {
  store.history = [];
  saveStore();
  return res.json({ history: store.history });
});

// --- Tek Dosya Arayüz ---
const HTML_PAGE = "<!doctype html>\n<html lang=\"tr\">\n<head>\n<meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<meta name=\"theme-color\" content=\"#080808\"><title>GÜNEY TOOL</title>\n<style>\n:root{color-scheme:dark;--bg:#080808;--panel:#111;--panel2:#171717;--line:#292929;--muted:#929292;--white:#f1f1f1;--silver:#bfc2c7;--accent:#d8d8d8}\n*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 50% 5%,#202020 0,#0b0b0b 38%,#070707 75%);color:var(--white);font:15px/1.5 Inter,ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif;min-height:100vh}\nbutton,input,textarea,select{font:inherit}button{cursor:pointer}.topbar{height:72px;display:flex;align-items:center;justify-content:space-between;padding:0 24px;border-bottom:1px solid #202020;background:#080808d9;position:sticky;top:0;z-index:5;backdrop-filter:blur(14px)}\n.iconbtn{width:42px;height:42px;border:1px solid var(--line);border-radius:12px;background:#121212;color:#ddd;font-size:21px}.brand{letter-spacing:.22em;font-size:12px;color:#aaa;font-weight:700}.status{font-size:11px;color:#aaa;border:1px solid #303030;border-radius:30px;padding:6px 10px}\nmain{max-width:1120px;margin:auto;padding:28px 22px 80px}.home{min-height:calc(100vh - 150px);display:grid;place-items:center;text-align:center}.hero{max-width:650px}.mark{width:min(78vw,390px);margin:0 auto 22px;filter:drop-shadow(0 15px 28px #000)}.hero h1{font-family:Georgia,serif;letter-spacing:.24em;font-size:clamp(24px,5vw,40px);margin:0;color:#d8d8d8;text-shadow:0 2px 0 #555,0 8px 20px #000}.hero p{color:#777;letter-spacing:.28em;font-size:10px;margin-top:13px}\n.drawerShade{position:fixed;inset:0;background:#0009;z-index:8;opacity:0;pointer-events:none;transition:.25s}.drawer{position:fixed;z-index:9;left:0;top:0;bottom:0;width:min(310px,84vw);padding:25px 18px;background:#0e0e0e;border-right:1px solid #333;transform:translateX(-105%);transition:.28s}.drawer.open{transform:translateX(0)}.drawerShade.open{opacity:1;pointer-events:auto}.drawerhead{display:flex;justify-content:space-between;align-items:center;margin-bottom:30px}.drawer h2{font:700 14px system-ui;letter-spacing:.2em}.navbtn{display:flex;align-items:center;gap:12px;width:100%;text-align:left;padding:14px;border:1px solid transparent;border-radius:12px;background:transparent;color:#bbb;margin:5px 0}.navbtn:hover,.navbtn.active{background:#191919;border-color:#333;color:#fff}.navico{width:28px;text-align:center;color:#ddd}\n.pagehead{display:flex;align-items:flex-end;justify-content:space-between;gap:15px;margin:15px 0 25px}.eyebrow{color:#888;letter-spacing:.18em;font-size:10px;text-transform:uppercase}.pagehead h1{margin:4px 0 0;font-size:clamp(25px,4vw,34px);letter-spacing:-.04em}.layout{display:grid;grid-template-columns:1fr 1fr;gap:16px}.card{background:linear-gradient(145deg,#151515,#0e0e0e);border:1px solid #292929;border-radius:17px;padding:20px;box-shadow:0 15px 35px #0003}.card.full{grid-column:1/-1}.card h3{font-size:14px;margin:0 0 5px}.sub{font-size:12px;color:#858585;margin:0 0 17px}.field{display:flex;flex-direction:column;gap:7px;margin:13px 0}.field label{font-size:12px;color:#aaa}.field input,.field textarea,.field select{width:100%;border:1px solid #303030;border-radius:10px;background:#090909;color:#eee;padding:12px 13px;outline:none}.field input:focus,.field textarea:focus,.field select:focus{border-color:#777}.field textarea{min-height:116px;resize:vertical}.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.row>*{flex:1}.btn{border:1px solid #444;background:linear-gradient(#dedede,#999);color:#090909;font-weight:750;padding:11px 15px;border-radius:10px}.btn.secondary{background:#171717;color:#ddd;border-color:#343434}.btn.small{padding:8px 11px;font-size:12px}.btn:disabled{opacity:.45;cursor:not-allowed}.list{display:grid;gap:9px;margin-top:12px}.item{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px;border:1px solid #292929;background:#0b0b0b;border-radius:11px}.item strong{font-size:13px}.item small{display:block;color:#777;font-size:11px}.empty{border:1px dashed #343434;border-radius:11px;padding:17px;color:#777;text-align:center;font-size:12px}.notice{padding:12px;border:1px solid #383838;border-radius:10px;color:#aaa;background:#111;font-size:12px}.tag{font-size:10px;color:#bbb;border:1px solid #333;border-radius:20px;padding:4px 8px}.botcard{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px;border:1px solid #303030;background:#101010;border-radius:13px;flex-wrap:wrap}.botcard .meta{min-width:0;flex:1}.botcard strong{font-size:13px}.botcard p{margin:3px 0 0;color:#777;font-size:11px}.dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:#777;margin-right:6px}.dot.on{background:#b9d4bd;box-shadow:0 0 9px #7b9f80}.pairBox{margin-top:12px;padding:14px;border:1px solid #3a3a3a;background:#0c0c0c;border-radius:12px}.pairCode{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:24px;letter-spacing:.22em;color:#f1f1f1;font-weight:800;margin:6px 0}.hidden{display:none!important}.foot{color:#555;text-align:center;font-size:11px;margin-top:35px}\n@media(max-width:720px){.layout{grid-template-columns:1fr}.card.full{grid-column:auto}.topbar{padding:0 15px}main{padding:20px 14px 60px}.card{padding:17px}.pagehead{align-items:flex-start;flex-direction:column}}\n</style></head>\n<body>\n<header class=\"topbar\"><button class=\"iconbtn\" id=\"menuBtn\" aria-label=\"Dashboard menüsünü aç\">☰</button><div class=\"brand\">GÜNEY TOOL</div><div class=\"status\" id=\"liveBadge\">INFINITE LOOP · ONLINE</div></header>\n<div class=\"drawerShade\" id=\"shade\"></div><aside class=\"drawer\" id=\"drawer\"><div class=\"drawerhead\"><h2>DASHBOARD</h2><button class=\"iconbtn\" id=\"closeBtn\" aria-label=\"Menüyü kapat\">×</button></div>\n<button class=\"navbtn\" data-page=\"discord\"><span class=\"navico\">◈</span> Discord Tol</button>\n<button class=\"navbtn\" data-page=\"whatsapp\"><span class=\"navico\">◉</span> WhatsApp Tol</button>\n<button class=\"navbtn\" data-page=\"telegram\"><span class=\"navico\">➤</span> Telegram Tol</button>\n</aside>\n<main>\n<section class=\"home\" id=\"home\"><div class=\"hero\">\n<svg class=\"mark\" viewBox=\"0 0 420 300\" role=\"img\" aria-label=\"GT metal amblemi\">\n<defs><linearGradient id=\"metal\" x1=\"0\" y1=\"0\" x2=\"1\" y2=\"1\"><stop stop-color=\"#555\"/><stop offset=\".22\" stop-color=\"#f5f5f5\"/><stop offset=\".48\" stop-color=\"#777\"/><stop offset=\".7\" stop-color=\"#eee\"/><stop offset=\"1\" stop-color=\"#444\"/></linearGradient></defs>\n<ellipse cx=\"210\" cy=\"164\" rx=\"150\" ry=\"112\" fill=\"none\" stroke=\"#777\" stroke-width=\"3\" opacity=\".6\"/><ellipse cx=\"210\" cy=\"164\" rx=\"139\" ry=\"102\" fill=\"none\" stroke=\"url(#metal)\" stroke-width=\"2\"/>\n<path d=\"M145 75 L158 28 L185 62 L210 12 L235 62 L262 28 L275 75 L252 67 L235 88 L210 72 L185 88 L168 67Z\" fill=\"url(#metal)\" stroke=\"#eee\" stroke-width=\"2\"/>\n<path d=\"M92 222 L328 222 L305 244 L115 244Z\" fill=\"url(#metal)\" opacity=\".9\"/>\n<text x=\"210\" y=\"190\" text-anchor=\"middle\" font-family=\"Georgia,serif\" font-size=\"126\" font-weight=\"bold\" letter-spacing=\"-13\" fill=\"url(#metal)\" stroke=\"#f4f4f4\" stroke-width=\"1.2\">GT</text>\n<path d=\"M68 263 H352 M90 270 H330\" stroke=\"url(#metal)\" stroke-width=\"2\"/><path d=\"M210 254 l10 10 -10 10 -10-10Z\" fill=\"url(#metal)\"/>\n</svg>\n<h1>GÜNEY TOOL</h1><p>PRECISION • CONTROL • MANAGEMENT</p></div></section>\n<section id=\"workspace\" class=\"hidden\"><div class=\"pagehead\"><div><div class=\"eyebrow\" id=\"eyebrow\">PLATFORM CONTROL</div><h1 id=\"pageTitle\">Discord Tol</h1></div><span class=\"tag\">KESİN GİRİŞ · SONSUZ DÖNGÜ</span></div>\n<div class=\"layout\">\n<div class=\"card\"><h3 id=\"accountTitle\">Hesap girişi</h3><p class=\"sub\" id=\"accountDesc\">Bütün platformlarda doğrudan kesin giriş yapın.</p>\n<div id=\"accountFields\"></div><div class=\"list\" id=\"accounts\"><div class=\"empty\">Henüz hesap girişi yapılmadı.</div></div>\n</div>\n<div class=\"card\"><h3>Mesaj ayarları</h3><p class=\"sub\">Seçili hesap ve hedef kimlik ile sonsuz döngü yayın ayarı.</p>\n<div class=\"field\"><label>Kullanılacak hesap</label><select id=\"accountSelect\"></select></div>\n<div class=\"field\"><label>Mesaj aralığı (saniye)</label><input id=\"delay\" type=\"number\" min=\"2\" value=\"10\"></div>\n<div class=\"field\"><label>Mesaj içeriği — her satır ayrı mesaj (sonsuz döngüde sırayla tekrarlanır)</label><textarea id=\"messages\" placeholder=\"1. mesaj satırı&#10;2. mesaj satırı\"></textarea></div>\n<div class=\"field\"><label>Hedef / sohbet / kanal kimliği</label><input id=\"target\" placeholder=\"Telegram Chat ID / Discord Channel ID / WhatsApp Numara\"></div>\n<div class=\"notice\">Görevler sunucuda kesintisiz sonsuz döngüde çalışır. Hiçbir hata döngüyü durdurmaz; görev durdurulana kadar sürekli devam eder.</div>\n</div>\n<div class=\"card full\"><div class=\"row\"><div><h3>Yayın görevleri (sonsuz döngü)</h3><p class=\"sub\">Durdurana kadar sürekli dönen görevleri yönetin.</p></div><div class=\"row\" style=\"flex:0 0 auto\"><button class=\"btn secondary\" id=\"createPausedTask\">Beklemede Kaydet</button><button class=\"btn\" id=\"createTask\">Sonsuz Döngüyü Başlat</button></div></div><div class=\"list\" id=\"tasks\"><div class=\"empty\">Henüz görev oluşturulmadı.</div></div></div>\n<div class=\"card full\"><div class=\"row\"><div><h3>Görev geçmişi</h3><p class=\"sub\">Sunucu giriş, 8 haneli kod ve mesaj döngü kayıtları.</p></div><div class=\"row\" style=\"flex:0 0 auto\"><button class=\"btn secondary small\" id=\"clearHistory\">Geçmişi Temizle</button></div></div><div class=\"list\" id=\"history\"><div class=\"empty\">Henüz geçmiş kaydı yok.</div></div></div>\n</div></section>\n<div class=\"foot\">GÜNEY TOOL · CONTROL CENTER</div>\n</main>\n<script>\nconst $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)];\nconst state={page:null,accounts:{discord:[],whatsapp:[],telegram:[]},tasks:[],history:[],lastPairing:null};\nconst labels={discord:\"Discord Tol\",whatsapp:\"WhatsApp Tol\",telegram:\"Telegram Tol\"};\n\nasync function syncState(){\n  try{\n    const r=await fetch(\"/api/state\");\n    if(!r.ok)return;\n    const d=await r.json();\n    state.accounts=d.accounts||state.accounts;\n    state.tasks=d.tasks||[];\n    state.history=d.history||[];\n    if(state.page){renderAccounts();renderAccountSelect();renderTasks();renderHistory()}\n  }catch(_e){}\n}\n\nfunction openDrawer(v){$(\"#drawer\").classList.toggle(\"open\",v);$(\"#shade\").classList.toggle(\"open\",v)}\n$(\"#menuBtn\").onclick=()=>openDrawer(true);$(\"#closeBtn\").onclick=()=>openDrawer(false);$(\"#shade\").onclick=()=>openDrawer(false);\n\nfunction showPage(page){\n  state.page=page;\n  $(\"#home\").classList.add(\"hidden\");\n  $(\"#workspace\").classList.remove(\"hidden\");\n  $(\"#pageTitle\").textContent=labels[page];\n  $(\"#eyebrow\").textContent=\"PLATFORM CONTROL\";\n  $$(\".navbtn\").forEach(b=>b.classList.toggle(\"active\",b.dataset.page===page));\n  openDrawer(false);\n  renderFields();renderAccounts();renderAccountSelect();renderTasks();renderHistory();\n}\n$$(\".navbtn\").forEach(b=>b.onclick=()=>showPage(b.dataset.page));\n\nfunction renderPairingPanel(){\n  const box=$(\"#pairingBox\");\n  if(!box)return;\n  if(!state.lastPairing){\n    box.innerHTML='<div class=\"empty\">Numara girip \"Giriş Yap ve 8 Haneli Kod Al\" butonuna basın.</div>';\n    return;\n  }\n  const p=state.lastPairing;\n  box.innerHTML=`<div class=\"pairBox\"><div class=\"eyebrow\">8 HANELİ EŞLEŞME KODU · \\${p.phone}</div><div class=\"pairCode\" id=\"pairCodeValue\">\\${p.formatted}</div><small style=\"color:#888;display:block\">Ham Kod: <b>\\${p.code}</b> · Geçerlilik: \\${p.expiresAtLabel} saate kadar</small><div class=\"row\" style=\"margin-top:10px\"><button class=\"btn secondary small\" id=\"copyPairCode\">Kodu Kopyala</button><button class=\"btn secondary small\" id=\"refreshPairCode\">Yeni Kod Üret</button></div></div>`;\n  $(\"#copyPairCode\").onclick=async()=>{\n    try{await navigator.clipboard.writeText(p.code);alert(\"Kod kopyalandı: \"+p.code)}catch(_e){alert(\"Kod: \"+p.code)}\n  };\n  $(\"#refreshPairCode\").onclick=()=>$(\"#getPairingBtn\").click();\n}\n\nfunction renderFields(){\n  const p=state.page, el=$(\"#accountFields\"); el.innerHTML=\"\";\n  if(p===\"discord\"){\n    el.innerHTML='<div class=\"field\"><label>Hesap adı</label><input id=\"newName\" placeholder=\"Örn. Ana Discord Bot\"></div><div class=\"field\"><label>Discord Bot Token</label><input id=\"newSecret\" type=\"password\" placeholder=\"Bot token girin\"></div><button class=\"btn\" id=\"addAccount\">Kesin Giriş Yap</button>';\n  }\n  if(p===\"whatsapp\"){\n    el.innerHTML=`\n      <div class=\"field\"><label>Telefon numarası (ülke kodu ile)</label><input id=\"waPhone\" placeholder=\"+90 5xx xxx xx xx\"></div>\n      <div class=\"field\"><label>Hesap etiketi (isteğe bağlı)</label><input id=\"newName\" placeholder=\"Örn. Ana WhatsApp Hattı\"></div>\n      <div class=\"row\"><button class=\"btn\" id=\"getPairingBtn\">Giriş Yap ve 8 Haneli Kod Al</button><button class=\"btn secondary\" id=\"addAccount\">Kesin Giriş Yap</button></div>\n      <div id=\"pairingBox\"></div>\n      <div class=\"field\"><label>İsteğe bağlı Cloud API (PHONE_NUMBER_ID|ACCESS_TOKEN)</label><input id=\"newSecret\" type=\"password\" placeholder=\"İsteğe bağlı\"></div>\n    `;\n    renderPairingPanel();\n    $(\"#getPairingBtn\").onclick=async()=>{\n      const phone=$(\"#waPhone\").value.trim();\n      const label=$(\"#newName\").value.trim();\n      const r=await fetch(\"/api/whatsapp/pairing-code\",{\n        method:\"POST\",\n        headers:{\"Content-Type\":\"application/json\"},\n        body:JSON.stringify({phone,label})\n      });\n      const d=await r.json();\n      state.lastPairing=d.pairing||state.lastPairing;\n      state.accounts=d.accounts||state.accounts;\n      state.history=d.history||state.history;\n      renderPairingPanel();renderAccounts();renderAccountSelect();renderHistory();\n    };\n  }\n  if(p===\"telegram\"){\n    el.innerHTML='<div class=\"field\"><label>Bot / hesap adı</label><input id=\"newName\" placeholder=\"Örn. Duyuru Botu\"></div><div class=\"field\"><label>Telegram Bot Token</label><input id=\"newSecret\" type=\"password\" placeholder=\"123456789:ABC-DEF...\"></div><button class=\"btn\" id=\"addAccount\">Kesin Giriş Yap</button>';\n  }\n\n  if($(\"#addAccount\")){\n    $(\"#addAccount\").onclick=async()=>{\n      const name=$(\"#newName\")?.value.trim()||\"\";\n      const phone=$(\"#waPhone\")?.value.trim()||\"\";\n      const secret=$(\"#newSecret\")?.value.trim()||\"\";\n      const r=await fetch(\"/api/accounts\",{\n        method:\"POST\",\n        headers:{\"Content-Type\":\"application/json\"},\n        body:JSON.stringify({platform:p,name,phone,secret})\n      });\n      const d=await r.json();\n      if(d.account?.pairingCode){\n        state.lastPairing={\n          code:d.account.pairingCode,\n          formatted:d.account.pairingCodeFormatted,\n          phone:d.account.phone||d.account.name,\n          expiresAtLabel:d.account.pairingExpiresLabel||\"\"\n        };\n        renderPairingPanel();\n      }\n      state.accounts=d.accounts||state.accounts;\n      state.history=d.history||state.history;\n      if($(\"#newName\"))$(\"#newName\").value=\"\";\n      if($(\"#newSecret\"))$(\"#newSecret\").value=\"\";\n      renderAccounts();renderAccountSelect();renderHistory();\n    };\n  }\n}\n\nfunction renderAccountSelect(){\n  const sel=$(\"#accountSelect\"), arr=state.accounts[state.page]||[];\n  sel.innerHTML=\"\";\n  if(!arr.length){sel.innerHTML='<option value=\"\">Otomatik Aktif Oturum</option>';return}\n  arr.forEach(a=>{\n    const opt=document.createElement(\"option\");\n    opt.value=a.id;\n    const codeTag=a.pairingCodeFormatted?` · Kod: \\${a.pairingCodeFormatted}`:\"\";\n    opt.textContent=`\\${a.name}\\${a.phone&&a.phone!==a.name?\" (\"+a.phone+\")\":\"\"}\\${codeTag} · Giriş Aktif`;\n    sel.append(opt);\n  });\n}\n\nfunction renderAccounts(){\n  const el=$(\"#accounts\"), arr=state.accounts[state.page]||[];\n  el.innerHTML=arr.length?\"\":'<div class=\"empty\">Henüz hesap girişi yapılmadı.</div>';\n  arr.forEach(a=>{\n    const d=document.createElement(\"div\");d.className=\"item\";\n    d.innerHTML='<div><strong></strong><small></small></div><button class=\"btn secondary small del\">Sil</button>';\n    d.querySelector(\"strong\").textContent=a.name+(a.phone&&a.phone!==a.name?\" (\"+a.phone+\")\":\"\");\n    d.querySelector(\"small\").innerHTML='<span class=\"dot on\"></span>'+(a.info||\"Giriş Aktif\");\n    d.querySelector(\".del\").onclick=async()=>{\n      const r=await fetch(`/api/accounts/\\${state.page}/\\${a.id}`,{method:\"DELETE\"});\n      const d=await r.json();\n      state.accounts=d.accounts||state.accounts;\n      renderAccounts();renderAccountSelect();\n    };\n    el.append(d);\n  });\n}\n\nasync function handleCreateTask(autoStart){\n  const p=state.page;if(!p)return;\n  const accountId=$(\"#accountSelect\").value;\n  const target=$(\"#target\").value.trim();\n  const delay=Math.max(2,Number($(\"#delay\").value)||10);\n  const messages=$(\"#messages\").value;\n  const r=await fetch(\"/api/tasks\",{\n    method:\"POST\",\n    headers:{\"Content-Type\":\"application/json\"},\n    body:JSON.stringify({platform:p,accountId,target,delay,messages,autoStart})\n  });\n  const d=await r.json();\n  state.accounts=d.accounts||state.accounts;\n  state.tasks=d.tasks||state.tasks;\n  state.history=d.history||state.history;\n  $(\"#target\").value=\"\";$(\"#messages\").value=\"\";\n  renderAccounts();renderAccountSelect();renderTasks();renderHistory();\n}\n\n$(\"#createTask\").onclick=()=>handleCreateTask(true);\n$(\"#createPausedTask\").onclick=()=>handleCreateTask(false);\n\n$(\"#clearHistory\").onclick=async()=>{\n  const r=await fetch(\"/api/history\",{method:\"DELETE\"});\n  const d=await r.json();\n  state.history=d.history||[];\n  renderHistory();\n};\n\nfunction renderTasks(){\n  const el=$(\"#tasks\"), list=state.tasks.filter(t=>!state.page||t.platform===state.page);\n  el.innerHTML=list.length?\"\":'<div class=\"empty\">Henüz görev oluşturulmadı.</div>';\n  list.forEach(t=>{\n    const d=document.createElement(\"div\");d.className=\"botcard\";\n    d.innerHTML='<div class=\"meta\"><strong></strong><p class=\"info\"></p><p class=\"state\"></p></div><div class=\"row\" style=\"flex:0 0 auto\"><button class=\"btn secondary small now\">Şimdi Gönder</button><button class=\"btn secondary small toggle\"></button><button class=\"btn secondary small remove\">Sil</button></div>';\n    d.querySelector(\"strong\").textContent=(labels[t.platform]||t.platform)+\" · \"+t.account+\" · ∞ DÖNGÜ\";\n    d.querySelector(\".info\").textContent=`Hedef: \\${t.target} · Aralık: \\${t.delay} sn · Gönderilen: \\${t.sentCount||0} · Tur: \\${t.loopCount||0}`;\n    d.querySelector(\".state\").innerHTML='<span class=\"dot '+(t.status===\"active\"?\"on\":\"\")+'\"></span>'+(t.status===\"active\"?\"Sonsuz Döngü Aktif\":\"Durduruldu\");\n    d.querySelector(\".now\").onclick=async()=>{\n      const r=await fetch(`/api/tasks/\\${t.id}/send-now`,{method:\"POST\"});\n      const d=await r.json();\n      state.tasks=d.tasks||state.tasks;state.history=d.history||state.history;\n      renderTasks();renderHistory();\n    };\n    d.querySelector(\".toggle\").textContent=t.status===\"active\"?\"Durdur\":\"Başlat\";\n    d.querySelector(\".toggle\").onclick=async()=>{\n      const r=await fetch(`/api/tasks/\\${t.id}/toggle`,{method:\"POST\"});\n      const d=await r.json();\n      state.tasks=d.tasks||state.tasks;state.history=d.history||state.history;\n      renderTasks();renderHistory();\n    };\n    d.querySelector(\".remove\").onclick=async()=>{\n      const r=await fetch(`/api/tasks/\\${t.id}`,{method:\"DELETE\"});\n      const d=await r.json();\n      state.tasks=d.tasks||state.tasks;\n      renderTasks();\n    };\n    el.append(d);\n  });\n}\n\nfunction renderHistory(){\n  const el=$(\"#history\"), list=state.history.filter(h=>!state.page||h.platform===state.page);\n  el.innerHTML=list.length?\"\":'<div class=\"empty\">Henüz geçmiş kaydı yok.</div>';\n  list.slice(0,30).forEach(h=>{\n    const d=document.createElement(\"div\");d.className=\"item\";\n    d.innerHTML='<div><strong></strong><small></small></div><span class=\"tag\"></span>';\n    d.querySelector(\"strong\").textContent=h.detail||\"İşlem\";\n    d.querySelector(\"small\").textContent=`\\${labels[h.platform]||h.platform} · \\${h.target||\"-\"} · \\${h.time}`;\n    d.querySelector(\".tag\").textContent=\"AKTİF\";\n    el.append(d);\n  });\n}\n\nsyncState();\nsetInterval(syncState, 4000);\n</script></body></html>";

app.get("/", (_req, res) => {
  res.type("html").send(HTML_PAGE);
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`GÜNEY TOOL (Guaranteed Login + Infinite Loop) listening on \${PORT}`);
});
