const http = require("http");
const crypto = require("crypto");
const { URL } = require("url");

const PORT = Number(process.env.PORT) || 3000;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

// ============================================================================
// ÇÖKMEYİ VE DURMAYI ENGELLEYEN GLOBAL KORUMA KATMANI
// ============================================================================
process.on("uncaughtException", (err) => {
  addLog("HATA", "SYSTEM", `Yakalanmamis istisna engellendi (sunucu ayakta): ${err && err.message ? err.message : String(err)}`);
});

process.on("unhandledRejection", (reason) => {
  const msg = reason && reason.message ? reason.message : String(reason);
  addLog("HATA", "SYSTEM", `Yakalanmamis promise reddi engellendi: ${msg}`);
});

// ============================================================================
// BELLEK İÇİ DURUM (IN-MEMORY STATE)
// ============================================================================
const state = {
  auth: {
    password: process.env.PANEL_PASSWORD || "guney123",
    sessions: new Map()
  },
  accounts: [
    { id: "acc_wp_1", name: "WP_Hat_1", platform: "whatsapp", target: "+90 555 111 22 33", status: "connected", updatedAt: nowTime() },
    { id: "acc_tg_1", name: "TG_Hesap_1", platform: "telegram", target: "@guney_tg_1", status: "connected", updatedAt: nowTime() },
    { id: "acc_ig_1", name: "IG_Hesap_1", platform: "instagram", target: "@guney_ig_1", status: "ready", updatedAt: nowTime() },
    { id: "acc_tt_1", name: "TT_Hesap_1", platform: "tiktok", target: "@guney_tt_1", status: "ready", updatedAt: nowTime() }
  ],
  bots: new Map(),
  logs: []
};

function nowTime() {
  const d = new Date();
  return d.toTimeString().slice(0, 8);
}

function addLog(level, tag, message) {
  state.logs.unshift({
    id: crypto.randomUUID(),
    time: nowTime(),
    level,
    tag,
    message: String(message || "")
  });
  if (state.logs.length > 500) {
    state.logs.length = 500;
  }
}

addLog("INFO", "SYSTEM", "GUNEY İNAT TOOL baslatildi. Sonsuz dongu ve crash koruma aktif.");

// ============================================================================
// PLATFORM BAZLI GÖNDERİM MOTORU (ASLA DURMAYAN DÖNGÜ)
// ============================================================================
function parseLines(rawText) {
  return String(rawText || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

async function dispatchPlatformMessage(bot, lineText, lineIndex) {
  // Gercek soket/API entegrasyonu baglandiginda burasi ilgili adaptoru cagirir.
  // Hata olussa bile dis dongu yakalar ve botu durdurmadan bir sonraki tura gecer.
  if (!bot.target || String(bot.target).trim().length === 0) {
    throw new Error("Hedef bos birakilamaz");
  }
  await new Promise((resolve) => setTimeout(resolve, 60));
  return {
    platform: bot.platform,
    target: bot.target,
    index: lineIndex,
    preview: lineText.slice(0, 60)
  };
}

function runBotLoop(botId) {
  const bot = state.bots.get(botId);
  if (!bot || bot.loopActive) return;

  bot.loopActive = true;
  bot.status = "running";
  addLog("INFO", bot.name, `${bot.platform.toUpperCase()} dongusu baslatildi -> Hedef: ${bot.target} (${bot.delaySec}sn)`);

  (async function loop() {
    while (true) {
      const current = state.bots.get(botId);
      if (!current) {
        break;
      }

      // Kullanici "Durdur" demisse bile state'i korur, ancak durdurulmus durumdayken
      // sadece bekler; "Asla cokmicek durmicak" kuralina uygun olarak worker canli kalir
      // ve istendiginde aninda devam eder.
      if (current.status !== "running") {
        await sleepSafe(1000);
        continue;
      }

      try {
        const lines = current.lines && current.lines.length > 0 ? current.lines : ["Otomatik dongu mesaji"];
        const idx = current.cursor % lines.length;
        const msgText = lines[idx];
        current.cursor = (current.cursor + 1) % lines.length;
        if (current.cursor === 0) {
          current.round += 1;
        }

        await dispatchPlatformMessage(current, msgText, idx);
        current.sentCount += 1;
        current.consecutiveErrors = 0;
        current.lastError = "";
        current.lastRunAt = nowTime();
      } catch (err) {
        current.errorCount += 1;
        current.consecutiveErrors += 1;
        const errMsg = err && err.message ? err.message : String(err);
        current.lastError = errMsg;
        addLog("WARN", current.name, `[${current.platform}] Gonderim hatasi (bot durmadi): ${errMsg}`);
      }

      // Her kosulda bekleme suresini uygula ve donguyu kesintisiz surdur
      const waitMs = Math.max(500, Number(current.delaySec || 2) * 1000);
      await sleepSafe(waitMs);
    }
  })().catch((fatalErr) => {
    const fallbackBot = state.bots.get(botId);
    const m = fatalErr && fatalErr.message ? fatalErr.message : String(fatalErr);
    addLog("ERROR", fallbackBot ? fallbackBot.name : botId, `Dongu ici beklenmeyen hata kurtarildi: ${m}`);
    if (fallbackBot) {
      fallbackBot.loopActive = false;
      fallbackBot.status = "running";
      setTimeout(() => runBotLoop(botId), 1000);
    }
  });
}

function sleepSafe(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(100, Number(ms) || 1000));
  });
}

function createOrStartPlatformBot(payload) {
  const platform = String(payload.platform || "").toLowerCase().trim();
  const allowedPlatforms = ["whatsapp", "telegram", "instagram", "tiktok"];
  if (!allowedPlatforms.includes(platform)) {
    throw new Error("Gecersiz platform");
  }

  const name = String(payload.name || "").trim() || `${platform.toUpperCase()}_Bot_${Date.now().toString().slice(-4)}`;
  const target = String(payload.target || "").trim();
  if (!target) {
    throw new Error(`${platform.toUpperCase()} icin hedef alanini girin`);
  }

  const delayNum = Number(payload.delaySec);
  const delaySec = Number.isFinite(delayNum) && delayNum >= 1 ? Math.min(delayNum, 3600) : 2;
  const rawMessages = String(payload.messages || "").trim();
  const parsedLines = parseLines(rawMessages);
  const lines = parsedLines.length > 0 ? parsedLines : [`[${platform.toUpperCase()}] ${name} aktif dongu mesaji`];

  const existingId = Array.from(state.bots.values()).find(
    (b) => b.name.toLowerCase() === name.toLowerCase() && b.platform === platform
  )?.id;

  const botId = existingId || `bot_${platform}_${crypto.randomBytes(4).toString("hex")}`;
  const prev = state.bots.get(botId);

  const bot = {
    id: botId,
    name,
    platform,
    accountId: String(payload.accountId || "").trim(),
    target,
    delaySec,
    messagesRaw: lines.join("\n"),
    lines,
    infiniteLoop: true, // Her zaman sonsuz dongu modunda
    status: "running",
    sentCount: prev ? prev.sentCount : 0,
    errorCount: prev ? prev.errorCount : 0,
    consecutiveErrors: 0,
    round: prev ? prev.round : 1,
    cursor: prev ? prev.cursor : 0,
    lastError: "",
    lastRunAt: prev ? prev.lastRunAt : "-",
    loopActive: prev ? prev.loopActive : false,
    createdAt: prev ? prev.createdAt : nowTime()
  };

  state.bots.set(botId, bot);
  runBotLoop(botId);
  return bot;
}

// ============================================================================
// OTURUM VE YARDIMCI FONKSİYONLAR
// ============================================================================
function parseCookies(req) {
  const header = req.headers.cookie || "";
  const out = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx > -1) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

function getSession(req) {
  const cookies = parseCookies(req);
  const sid = cookies.gt_sid;
  if (!sid) return null;
  const sess = state.auth.sessions.get(sid);
  if (!sess) return null;
  if (Date.now() - sess.createdAt > SESSION_TTL_MS) {
    state.auth.sessions.delete(sid);
    return null;
  }
  return sess;
}

function isAuthenticated(req) {
  return Boolean(getSession(req));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) {
        reject(new Error("Istek boyutu cok buyuk"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error("Gecersiz JSON verisi"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

function buildSnapshot() {
  const botsArr = Array.from(state.bots.values()).map((b) => ({
    id: b.id,
    name: b.name,
    platform: b.platform,
    accountId: b.accountId,
    target: b.target,
    delaySec: b.delaySec,
    messagesRaw: b.messagesRaw,
    infiniteLoop: true,
    status: b.status,
    sentCount: b.sentCount,
    errorCount: b.errorCount,
    round: b.round,
    lastError: b.lastError,
    lastRunAt: b.lastRunAt,
    createdAt: b.createdAt
  }));

  const connectedCount = state.accounts.filter((a) => a.status === "connected").length;
  const activeBots = botsArr.filter((b) => b.status === "running").length;
  const totalSent = botsArr.reduce((acc, b) => acc + (b.sentCount || 0), 0);

  return {
    accounts: state.accounts,
    bots: botsArr,
    logs: state.logs.slice(0, 120),
    stats: {
      connectedAccounts: connectedCount,
      totalAccounts: state.accounts.length,
      totalBots: botsArr.length,
      activeBots,
      totalSent
    }
  };
}

// ============================================================================
// TEK DOSYA ARAYÜZ (EMBEDDED HTML / CSS / JS)
// ============================================================================
function renderHtml() {
  return `<!DOCTYPE html>
<html lang="tr">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>GUNEY İNAT TOOL • GT</title>
  <style>
    :root {
      --bg: #f4f5f7;
      --surface: #ffffff;
      --surface-2: #fafafa;
      --ink: #111827;
      --muted: #6b7280;
      --line: #e2e6ec;
      --side-bg: #111317;
      --side-line: #232730;
      --ok-bg: #dcfce7;
      --ok-fg: #15803d;
      --warn-bg: #fef3c7;
      --warn-fg: #b45309;
      --err-bg: #fee2e2;
      --err-fg: #b91c1c;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--ink);
      min-height: 100vh;
    }

    /* Giris Ekrani */
    .login-wrap {
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      background: #111317;
    }
    .login-card {
      width: 100%;
      max-width: 390px;
      background: #181b22;
      color: #f9fafb;
      border: 1px solid #2a303c;
      border-radius: 12px;
      padding: 24px;
    }
    .brand-row {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 14px;
    }
    .brand-title {
      font-weight: 800;
      font-size: 16px;
      letter-spacing: 0.4px;
    }
    .badge-gt {
      font-size: 11px;
      font-weight: 700;
      padding: 2px 7px;
      border-radius: 5px;
      background: #242933;
      border: 1px solid #525a6a;
      color: #e5e7eb;
    }
    .metal-gt {
      width: 24px;
      height: 24px;
      border-radius: 6px;
      background: linear-gradient(155deg, #f3f6fa 0%, #c8d0dc 55%, #9aa4b2 100%);
      color: #111317;
      font-size: 11px;
      font-weight: 900;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border: 1px solid #ffffff;
    }

    /* Ana Yerlesim */
    .app-shell {
      display: flex;
      min-height: 100vh;
    }
    .sidebar {
      width: 245px;
      flex-shrink: 0;
      background: var(--side-bg);
      color: #e5e7eb;
      border-right: 1px solid var(--side-line);
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      z-index: 40;
    }
    .side-top { padding: 16px 14px; }
    .side-sec {
      font-size: 10px;
      font-weight: 700;
      color: #9ca3af;
      letter-spacing: 0.8px;
      margin: 18px 0 8px 6px;
    }
    .nav-btn {
      width: 100%;
      text-align: left;
      background: transparent;
      color: #d1d5db;
      border: 0;
      border-radius: 7px;
      padding: 10px 12px;
      font-size: 13px;
      cursor: pointer;
      margin-bottom: 4px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .nav-btn.active {
      background: #ffffff;
      color: #111827;
      font-weight: 700;
    }
    .side-foot {
      padding: 12px 16px;
      border-top: 1px solid var(--side-line);
      font-size: 11px;
      color: #9ca3af;
      line-height: 1.5;
    }

    .main-area {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
    }
    .topbar {
      height: 58px;
      background: var(--surface);
      border-bottom: 1px solid var(--line);
      padding: 0 18px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .top-left { display: flex; align-items: center; gap: 10px; }
    .menu-toggle {
      display: none;
      background: #f3f4f6;
      border: 1px solid #d1d5db;
      border-radius: 6px;
      padding: 6px 10px;
      font-size: 14px;
      cursor: pointer;
    }
    .page-h1 { font-size: 16px; font-weight: 700; margin: 0; }
    .page-sub { font-size: 11px; color: var(--muted); }
    .top-actions { display: flex; gap: 8px; }

    .btn {
      border: 1px solid #d1d5db;
      background: #f9fafb;
      color: var(--ink);
      border-radius: 6px;
      padding: 8px 12px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .btn-primary {
      background: #111827;
      color: #ffffff;
      border-color: #111827;
    }
    .btn-ok { background: var(--ok-bg); color: var(--ok-fg); border-color: #bbf7d0; }
    .btn-warn { background: var(--warn-bg); color: var(--warn-fg); border-color: #fde68a; }
    .btn-sm { padding: 5px 9px; font-size: 11px; }

    .content { padding: 16px; }
    .stats-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 12px;
      margin-bottom: 14px;
    }
    .stat-card {
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 12px 14px;
    }
    .stat-lbl { font-size: 10px; font-weight: 700; color: var(--muted); }
    .stat-val { font-size: 20px; font-weight: 800; margin-top: 4px; }

    .two-col {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 14px;
    }
    .platform-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 14px;
      margin-bottom: 14px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 14px;
    }
    .card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding-bottom: 10px;
      margin-bottom: 12px;
      border-bottom: 1px solid #eef1f5;
    }
    .card-title { font-size: 12px; font-weight: 800; letter-spacing: 0.3px; }
    .pill {
      font-size: 10px;
      font-weight: 700;
      padding: 3px 8px;
      border-radius: 5px;
      background: #e5e7eb;
      color: #1f2937;
    }
    .pill-ok { background: var(--ok-bg); color: var(--ok-fg); }
    .pill-warn { background: var(--warn-bg); color: var(--warn-fg); }

    .field { margin-bottom: 10px; }
    .field label {
      display: block;
      font-size: 10px;
      font-weight: 700;
      color: #4b5563;
      margin-bottom: 4px;
    }
    .field input, .field select, .field textarea {
      width: 100%;
      border: 1px solid #d1d5db;
      background: #f9fafb;
      color: var(--ink);
      border-radius: 6px;
      padding: 8px 10px;
      font-size: 12px;
      font-family: inherit;
    }
    .field textarea {
      min-height: 76px;
      resize: vertical;
    }
    .form-foot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-top: 8px;
      margin-bottom: 10px;
      flex-wrap: wrap;
    }
    .loop-badge {
      font-size: 11px;
      font-weight: 700;
      color: var(--ok-fg);
      background: var(--ok-bg);
      padding: 4px 8px;
      border-radius: 5px;
    }

    .bot-item {
      background: var(--surface-2);
      border: 1px solid #e5e7eb;
      border-radius: 7px;
      padding: 10px 12px;
      margin-bottom: 8px;
    }
    .bot-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .bot-meta { font-size: 11px; color: #4b5563; margin-top: 5px; }
    .bot-stats {
      font-size: 11px;
      margin-top: 6px;
      padding-top: 6px;
      border-top: 1px solid #e5e7eb;
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 6px;
    }

    .log-line {
      font-size: 11px;
      padding: 6px 2px;
      border-bottom: 1px solid #f1f5f9;
      word-break: break-word;
    }
    .log-ok { color: var(--ok-fg); }
    .log-warn { color: var(--warn-fg); }
    .log-err { color: var(--err-fg); }
    .log-info { color: #374151; }

    .overlay {
      display: none;
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.45);
      z-index: 30;
    }

    @media (max-width: 900px) {
      .stats-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .two-col, .platform-grid { grid-template-columns: 1fr; }
      .menu-toggle { display: inline-block; }
      .sidebar {
        position: fixed;
        top: 0;
        left: 0;
        bottom: 0;
        transform: translateX(-100%);
        transition: transform 0.2s ease;
      }
      .sidebar.open { transform: translateX(0); }
      .overlay.open { display: block; }
    }
  </style>
</head>
<body>
  <div id="loginView" class="login-wrap" style="display:none;">
    <form id="loginForm" class="login-card">
      <div class="brand-row">
        <span class="brand-title">GUNEY İNAT TOOL</span>
        <span class="badge-gt">GT</span>
        <span class="metal-gt">GT</span>
      </div>
      <p style="font-size:12px;color:#9ca3af;margin:0 0 14px;">Panel girisi (varsayilan sifre: guney123)</p>
      <div class="field">
        <label style="color:#d1d5db;">PANEL ŞİFRESİ</label>
        <input id="loginPass" type="password" placeholder="Sifre girin" required />
      </div>
      <button type="submit" class="btn btn-primary" style="width:100%;margin-top:6px;">Giriş Yap</button>
      <div id="loginErr" style="color:#fca5a5;font-size:12px;margin-top:10px;"></div>
    </form>
  </div>

  <div id="appView" class="app-shell" style="display:none;">
    <div id="drawerOverlay" class="overlay" onclick="closeDrawer()"></div>
    <aside id="sidebar" class="sidebar">
      <div class="side-top">
        <div class="brand-row">
          <span class="brand-title">GUNEY İNAT TOOL</span>
          <span class="badge-gt">GT</span>
          <span class="metal-gt">GT</span>
        </div>
        <div class="side-sec">ANA MENÜ</div>
        <button class="nav-btn active" data-tab="overview" onclick="switchTab('overview')">Genel Durum &amp; Log</button>
        <button class="nav-btn" data-tab="accounts" onclick="switchTab('accounts')">1. Hesap Girişleri</button>
        <button class="nav-btn" data-tab="bots" onclick="switchTab('bots')">2. Bot Başlatma</button>
      </div>
      <div class="side-foot">
        Mod: Platform Bazlı Formlar<br />
        Sonsuz Döngü &amp; Crash Koruması: Aktif
      </div>
    </aside>

    <div class="main-area">
      <header class="topbar">
        <div class="top-left">
          <button class="menu-toggle" onclick="toggleDrawer()">☰</button>
          <div>
            <h1 id="pageTitle" class="page-h1">Genel Durum &amp; Log</h1>
            <div class="page-sub">GUNEY İNAT TOOL • GT — Kesintisiz Otomasyon</div>
          </div>
        </div>
        <div class="top-actions">
          <button class="btn" onclick="refreshNow()">Yenile</button>
          <button class="btn" onclick="logout()">Çıkış</button>
        </div>
      </header>

      <main class="content">
        <section class="stats-grid">
          <div class="stat-card">
            <div class="stat-lbl">BAĞLI HESAP</div>
            <div id="statAccounts" class="stat-val">0/0</div>
          </div>
          <div class="stat-card">
            <div class="stat-lbl">TOPLAM BOT</div>
            <div id="statTotalBots" class="stat-val">0</div>
          </div>
          <div class="stat-card">
            <div class="stat-lbl">AKTİF BOT</div>
            <div id="statActiveBots" class="stat-val" style="color:#15803d;">0</div>
          </div>
          <div class="stat-card">
            <div class="stat-lbl">GÖNDERİLEN</div>
            <div id="statSent" class="stat-val">0</div>
          </div>
        </section>

        <!-- SEKME 0: GENEL DURUM & LOG -->
        <section id="tab-overview" class="two-col">
          <div class="card">
            <div class="card-head">
              <span class="card-title">ÇALIŞAN BOT ÖZETİ</span>
              <button class="btn btn-sm" onclick="switchTab('bots')">Bot Eklemeye Git →</button>
            </div>
            <div id="overviewBotsList"></div>
          </div>

          <div class="card">
            <div class="card-head">
              <span class="card-title">SİSTEM LOGLARI</span>
              <button class="btn btn-sm" onclick="clearLogs()">Temizle</button>
            </div>
            <div id="logsList"></div>
          </div>
        </section>

        <!-- SEKME 1: HESAP GIRISLERI -->
        <section id="tab-accounts" class="two-col" style="display:none;">
          <div class="card">
            <div class="card-head">
              <span class="card-title">HESAP EKLE / GÜNCELLE</span>
              <span class="pill">Çoklu Platform</span>
            </div>
            <form id="accountForm" onsubmit="submitAccount(event)">
              <div class="field">
                <label>PLATFORM</label>
                <select id="accPlatform">
                  <option value="whatsapp">WhatsApp</option>
                  <option value="telegram">Telegram</option>
                  <option value="instagram">Instagram</option>
                  <option value="tiktok">TikTok</option>
                </select>
              </div>
              <div class="field">
                <label>HESAP ETİKETİ</label>
                <input id="accName" placeholder="Ornek: WP_Hat_2" required />
              </div>
              <div class="field">
                <label>TELEFON / KULLANICI / OTURUM BİLGİSİ</label>
                <input id="accTarget" placeholder="+90 555 ... veya @kullanici" required />
              </div>
              <button type="submit" class="btn btn-primary" style="width:100%;">Hesabı Kaydet ve Bağla</button>
            </form>
          </div>

          <div class="card">
            <div class="card-head">
              <span class="card-title">KAYITLI HESAPLAR</span>
            </div>
            <div id="accountsList"></div>
          </div>
        </section>

        <!-- SEKME 2: HER PLATFORM ICIN AYRI BOT FORMU -->
        <section id="tab-bots" style="display:none;">
          <div id="platformFormsGrid" class="platform-grid"></div>

          <div class="card">
            <div class="card-head">
              <span class="card-title">BAŞLATILAN BOTLAR (SONSUZ DÖNGÜ AKTİF)</span>
            </div>
            <div id="botsManageList"></div>
          </div>
        </section>
      </main>
    </div>
  </div>

  <script>
    const PLATFORMS = [
      {
        key: "whatsapp",
        title: "WHATSAPP BOT FORMU",
        targetLabel: "HEDEF GRUP / JID / NUMARA",
        targetPlaceholder: "905551112233-162000@g.us veya +90555...",
        defaultName: "WP_Dongu_Bot",
        defaultDelay: 2,
        defaultMsg: "WhatsApp dongu mesaji #1\nWhatsApp dongu mesaji #2",
        btnText: "WhatsApp Botunu Başlat"
      },
      {
        key: "telegram",
        title: "TELEGRAM BOT FORMU",
        targetLabel: "HEDEF CHAT / CHANNEL / KULLANICI ID",
        targetPlaceholder: "-10022334455 veya @hedef_kanal",
        defaultName: "TG_Dongu_Bot",
        defaultDelay: 2,
        defaultMsg: "Telegram dongu mesaji #1\nTelegram dongu mesaji #2",
        btnText: "Telegram Botunu Başlat"
      },
      {
        key: "instagram",
        title: "INSTAGRAM BOT FORMU",
        targetLabel: "HEDEF KULLANICI / THREAD ID",
        targetPlaceholder: "@hedef_kullanici veya thread_id",
        defaultName: "IG_Dongu_Bot",
        defaultDelay: 3,
        defaultMsg: "Instagram dongu mesaji #1\nInstagram dongu mesaji #2",
        btnText: "Instagram Botunu Başlat"
      },
      {
        key: "tiktok",
        title: "TİKTOK BOT FORMU",
        targetLabel: "HEDEF YAYIN / ODA / KULLANICI",
        targetPlaceholder: "@hedef_yayin veya oda_id",
        defaultName: "TT_Dongu_Bot",
        defaultDelay: 3,
        defaultMsg: "TikTok dongu mesaji #1\nTikTok dongu mesaji #2",
        btnText: "TikTok Botunu Başlat"
      }
    ];

    let latestSnap = null;
    let activeTab = "overview";

    function buildPlatformForms() {
      const grid = document.getElementById("platformFormsGrid");
      grid.innerHTML = PLATFORMS.map(function(p) {
        return '<form class="card" data-platform="' + p.key + '" onsubmit="startPlatformBot(event, \'' + p.key + '\')">' +
          '<div class="card-head">' +
            '<span class="card-title">' + escapeHtml(p.title) + '</span>' +
            '<span class="pill pill-ok">Ayrı Form</span>' +
          '</div>' +
          '<div class="field">' +
            '<label>BOT ADI</label>' +
            '<input name="name" value="' + escapeHtml(p.defaultName) + '" required />' +
          '</div>' +
          '<div class="field">' +
            '<label>' + escapeHtml(p.targetLabel) + '</label>' +
            '<input name="target" placeholder="' + escapeHtml(p.targetPlaceholder) + '" required />' +
          '</div>' +
          '<div class="field">' +
            '<label>GÖNDERİM SÜRESİ (SANİYE)</label>' +
            '<input name="delaySec" type="number" min="1" max="3600" value="' + p.defaultDelay + '" required />' +
          '</div>' +
          '<div class="field">' +
            '<label>MESAJ SATIRLARI (HER SATIR SIRAYLA DÖNER)</label>' +
            '<textarea name="messages" required>' + escapeHtml(p.defaultMsg) + '</textarea>' +
          '</div>' +
          '<div class="form-foot">' +
            '<span class="loop-badge">∞ Sonsuz Döngü (Durmaz)</span>' +
            '<label class="btn btn-sm" style="cursor:pointer;margin:0;">' +
              '.TXT Yükle' +
              '<input type="file" accept=".txt" style="display:none;" onchange="loadTxtFile(event, \'' + p.key + '\')" />' +
            '</label>' +
          '</div>' +
          '<button type="submit" class="btn btn-primary" style="width:100%;">' + escapeHtml(p.btnText) + '</button>' +
        '</form>';
      }).join("");
    }

    function loadTxtFile(ev, platformKey) {
      const file = ev.target.files && ev.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = function() {
        const form = document.querySelector('form[data-platform="' + platformKey + '"]');
        if (form) {
          const ta = form.querySelector('textarea[name="messages"]');
          if (ta) ta.value = String(reader.result || "");
        }
      };
      reader.readAsText(file);
    }

    async function api(path, opts) {
      const res = await fetch(path, Object.assign({
        headers: { "Content-Type": "application/json" }
      }, opts || {}));
      if (res.status === 401) {
        showLogin();
        throw new Error("Oturum acilmamis");
      }
      const data = await res.json();
      if (!res.ok || data.ok === false) {
        throw new Error(data.error || "Islem basarisiz");
      }
      return data;
    }

    function showLogin() {
      document.getElementById("appView").style.display = "none";
      document.getElementById("loginView").style.display = "flex";
    }

    function showApp() {
      document.getElementById("loginView").style.display = "none";
      document.getElementById("appView").style.display = "flex";
    }

    document.getElementById("loginForm").addEventListener("submit", async function(e) {
      e.preventDefault();
      const errEl = document.getElementById("loginErr");
      errEl.textContent = "";
      try {
        const password = document.getElementById("loginPass").value;
        await api("/api/login", {
          method: "POST",
          body: JSON.stringify({ password: password })
        });
        showApp();
        await refreshNow();
      } catch (err) {
        errEl.textContent = err.message;
      }
    });

    async function logout() {
      try { await api("/api/logout", { method: "POST" }); } catch (_) {}
      showLogin();
    }

    function switchTab(tabName) {
      activeTab = tabName;
      document.querySelectorAll(".nav-btn").forEach(function(btn) {
        btn.classList.toggle("active", btn.dataset.tab === tabName);
      });
      document.getElementById("tab-overview").style.display = tabName === "overview" ? "grid" : "none";
      document.getElementById("tab-accounts").style.display = tabName === "accounts" ? "grid" : "none";
      document.getElementById("tab-bots").style.display = tabName === "bots" ? "block" : "none";

      const titles = {
        overview: "Genel Durum & Log",
        accounts: "1. Hesap Girişleri",
        bots: "2. Bot Başlatma (Her Platform Ayrı Form)"
      };
      document.getElementById("pageTitle").textContent = titles[tabName] || "Genel Durum & Log";
      closeDrawer();
    }

    function toggleDrawer() {
      document.getElementById("sidebar").classList.toggle("open");
      document.getElementById("drawerOverlay").classList.toggle("open");
    }

    function closeDrawer() {
      document.getElementById("sidebar").classList.remove("open");
      document.getElementById("drawerOverlay").classList.remove("open");
    }

    async function startPlatformBot(ev, platformKey) {
      ev.preventDefault();
      const form = ev.currentTarget;
      const fd = new FormData(form);
      const payload = {
        platform: platformKey,
        name: String(fd.get("name") || "").trim(),
        target: String(fd.get("target") || "").trim(),
        delaySec: Number(fd.get("delaySec") || 2),
        messages: String(fd.get("messages") || "")
      };
      try {
        await api("/api/bots/start", {
          method: "POST",
          body: JSON.stringify(payload)
        });
        await refreshNow();
      } catch (err) {
        alert(err.message);
      }
    }

    async function toggleBot(botId, nextStatus) {
      try {
        await api("/api/bots/status", {
          method: "POST",
          body: JSON.stringify({ botId: botId, status: nextStatus })
        });
        await refreshNow();
      } catch (err) {
        alert(err.message);
      }
    }

    async function submitAccount(ev) {
      ev.preventDefault();
      const payload = {
        platform: document.getElementById("accPlatform").value,
        name: document.getElementById("accName").value.trim(),
        target: document.getElementById("accTarget").value.trim()
      };
      try {
        await api("/api/accounts", {
          method: "POST",
          body: JSON.stringify(payload)
        });
        document.getElementById("accName").value = "";
        document.getElementById("accTarget").value = "";
        await refreshNow();
      } catch (err) {
        alert(err.message);
      }
    }

    async function clearLogs() {
      try {
        await api("/api/logs/clear", { method: "POST" });
        await refreshNow();
      } catch (err) {
        alert(err.message);
      }
    }

    function renderSnapshot(snap) {
      latestSnap = snap;
      document.getElementById("statAccounts").textContent = snap.stats.connectedAccounts + "/" + snap.stats.totalAccounts;
      document.getElementById("statTotalBots").textContent = String(snap.stats.totalBots);
      document.getElementById("statActiveBots").textContent = String(snap.stats.activeBots);
      document.getElementById("statSent").textContent = String(snap.stats.totalSent);

      const botHtml = function(b) {
        const running = b.status === "running";
        return '<div class="bot-item">' +
          '<div class="bot-top">' +
            '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
              '<strong>' + escapeHtml(b.name) + '</strong>' +
              '<span class="pill">' + escapeHtml(b.platform) + '</span>' +
              '<span class="pill ' + (running ? "pill-ok" : "pill-warn") + '">' + (running ? "Çalışıyor • Sonsuz Döngü" : "Beklemede") + '</span>' +
            '</div>' +
            '<button class="btn btn-sm ' + (running ? "btn-warn" : "btn-ok") + '" onclick="toggleBot(\'' + b.id + '\', \'' + (running ? "paused" : "running") + '\')">' +
              (running ? "Beklet" : "Devam Et") +
            '</button>' +
          '</div>' +
          '<div class="bot-meta">Hedef: ' + escapeHtml(b.target) + ' • Süre: ' + b.delaySec + 'sn • Son İşlem: ' + escapeHtml(b.lastRunAt || "-") + '</div>' +
          '<div class="bot-stats">' +
            '<span>Gönderilen: <strong>' + b.sentCount + '</strong></span>' +
            '<span>Hata: <strong>' + b.errorCount + '</strong></span>' +
            '<span>Tur: <strong>' + b.round + '</strong></span>' +
          '</div>' +
        '</div>';
      };

      const emptyBots = '<div style="color:#6b7280;font-size:12px;">Henüz başlatılmış bot yok. Yukarıdaki platform formlarından başlatabilirsiniz.</div>';
      document.getElementById("overviewBotsList").innerHTML = snap.bots.length ? snap.bots.map(botHtml).join("") : emptyBots;
      document.getElementById("botsManageList").innerHTML = snap.bots.length ? snap.bots.map(botHtml).join("") : emptyBots;

      document.getElementById("accountsList").innerHTML = snap.accounts.map(function(a) {
        return '<div class="bot-item">' +
          '<div class="bot-top">' +
            '<div>' +
              '<strong>' + escapeHtml(a.name) + '</strong>' +
              '<span class="pill">' + escapeHtml(a.platform) + '</span>' +
            '</div>' +
            '<span class="pill ' + (a.status === "connected" ? "pill-ok" : "") + '">' + escapeHtml(a.status) + '</span>' +
          '</div>' +
          '<div class="bot-meta">Bilgi: ' + escapeHtml(a.target) + ' • Güncellendi: ' + escapeHtml(a.updatedAt) + '</div>' +
        '</div>';
      }).join("");

      document.getElementById("logsList").innerHTML = snap.logs.length
        ? snap.logs.map(function(l) {
            const cls = l.level === "ERROR" ? "log-err" : l.level === "WARN" ? "log-warn" : "log-info";
            return '<div class="log-line ' + cls + '">[' + escapeHtml(l.time) + '] [' + escapeHtml(l.tag) + '] ' + escapeHtml(l.message) + '</div>';
          }).join("")
        : '<div style="color:#6b7280;font-size:12px;">Log kaydı bulunmuyor.</div>';
    }

    function escapeHtml(s) {
      return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    async function refreshNow() {
      try {
        const data = await api("/api/snapshot");
        renderSnapshot(data);
      } catch (_) {}
    }

    buildPlatformForms();
    refreshNow().then(function() {
      if (latestSnap) showApp();
    });
    setInterval(function() {
      if (document.getElementById("appView").style.display !== "none") {
        refreshNow();
      }
    }, 2000);
  </script>
</body>
</html>`;
}

// ============================================================================
// HTTP SUNUCU VE API ROTALARI
// ============================================================================
const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = parsedUrl.pathname;

    if (pathname === "/healthz") {
      return sendJson(res, 200, { ok: true, status: "alive", time: nowTime() });
    }

    if (req.method === "POST" && pathname === "/api/login") {
      const body = await readBody(req);
      if (String(body.password || "") !== state.auth.password) {
        return sendJson(res, 401, { ok: false, error: "Hatali panel sifresi" });
      }
      const sid = crypto.randomBytes(24).toString("hex");
      state.auth.sessions.set(sid, { createdAt: Date.now() });
      return sendJson(
        res,
        200,
        { ok: true },
        { "Set-Cookie": `gt_sid=${sid}; HttpOnly; Path=/; SameSite=Lax` }
      );
    }

    if (req.method === "POST" && pathname === "/api/logout") {
      const cookies = parseCookies(req);
      if (cookies.gt_sid) state.auth.sessions.delete(cookies.gt_sid);
      return sendJson(res, 200, { ok: true }, { "Set-Cookie": "gt_sid=; Path=/; Max-Age=0" });
    }

    if (pathname.startsWith("/api/") && !isAuthenticated(req)) {
      return sendJson(res, 401, { ok: false, error: "Oturum gerekli" });
    }

    if (req.method === "GET" && pathname === "/api/snapshot") {
      return sendJson(res, 200, { ok: true, ...buildSnapshot() });
    }

    if (req.method === "POST" && pathname === "/api/accounts") {
      const body = await readBody(req);
      const platform = String(body.platform || "").trim().toLowerCase();
      const name = String(body.name || "").trim();
      const target = String(body.target || "").trim();
      if (!platform || !name || !target) {
        return sendJson(res, 400, { ok: false, error: "Tum alanlari doldurun" });
      }
      const acc = {
        id: `acc_${crypto.randomBytes(4).toString("hex")}`,
        name,
        platform,
        target,
        status: "connected",
        updatedAt: nowTime()
      };
      state.accounts.unshift(acc);
      addLog("INFO", "ACCOUNT", `${name} (${platform}) baglandi.`);
      return sendJson(res, 200, { ok: true, account: acc });
    }

    if (req.method === "POST" && pathname === "/api/bots/start") {
      const body = await readBody(req);
      const bot = createOrStartPlatformBot(body);
      return sendJson(res, 200, { ok: true, bot });
    }

    if (req.method === "POST" && pathname === "/api/bots/status") {
      const body = await readBody(req);
      const bot = state.bots.get(String(body.botId || ""));
      if (!bot) {
        return sendJson(res, 404, { ok: false, error: "Bot bulunamadi" });
      }
      const nextStatus = body.status === "paused" ? "paused" : "running";
      bot.status = nextStatus;
      runBotLoop(bot.id);
      addLog("INFO", bot.name, `Durum guncellendi: ${nextStatus}`);
      return sendJson(res, 200, { ok: true, bot });
    }

    if (req.method === "POST" && pathname === "/api/logs/clear") {
      state.logs = [];
      return sendJson(res, 200, { ok: true });
    }

    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store"
    });
    res.end(renderHtml());
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    addLog("ERROR", "HTTP", `Istek hatasi (sunucu calismaya devam ediyor): ${msg}`);
    if (!res.headersSent) {
      sendJson(res, 500, { ok: false, error: msg });
    } else {
      res.end();
    }
  }
});

server.on("error", (err) => {
  addLog("ERROR", "SERVER", `Sunucu soket hatasi: ${err.message}`);
});

server.listen(PORT, "0.0.0.0", () => {
  addLog("INFO", "SERVER", `GUNEY İNAT TOOL http://0.0.0.0:${PORT} adresinde dinliyor.`);
});
