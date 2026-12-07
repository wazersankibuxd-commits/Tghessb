const express = require("express");
const fs = require("fs");
const path = require("path");
const { TelegramClient } = require("telegram");
const { StringSession } = require("telegram/sessions");
const { Api } = require("telegram/tl");

const app = express();
app.use(express.json());

const PORT = 3000;
const SESSION_FILE = path.join(__dirname, "session.txt");

let client = null;
let isSending = false;
let sendInterval = null;
let currentChatId = null;
let messages = [];
let delayMs = 1000;
let msgIndex = 0;

// ---------- HTML (siyah tema) ----------
const HTML = `
<!DOCTYPE html>
<html lang="tr">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Telegram Panel</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: #0a0a0a;
      color: #e0e0e0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      min-height: 100vh;
      padding: 24px;
    }
    .container { max-width: 720px; margin: 0 auto; }
    h1 { font-size: 1.5rem; margin-bottom: 8px; color: #fff; }
    .sub { color: #888; font-size: 0.9rem; margin-bottom: 24px; }
    .card {
      background: #141414;
      border: 1px solid #222;
      border-radius: 12px;
      padding: 20px;
      margin-bottom: 20px;
    }
    .card h2 { font-size: 1.1rem; margin-bottom: 16px; color: #fff; }
    label { display: block; font-size: 0.85rem; color: #aaa; margin-bottom: 6px; }
    input, textarea, select {
      width: 100%;
      background: #0a0a0a;
      border: 1px solid #333;
      color: #e0e0e0;
      padding: 10px 12px;
      border-radius: 8px;
      font-size: 0.95rem;
      margin-bottom: 14px;
    }
    input:focus, textarea:focus { outline: none; border-color: #555; }
    textarea { min-height: 120px; resize: vertical; font-family: inherit; }
    .row { display: flex; gap: 12px; }
    .row > * { flex: 1; }
    button {
      border: none;
      border-radius: 8px;
      padding: 12px 20px;
      font-size: 0.95rem;
      font-weight: 600;
      cursor: pointer;
      transition: opacity 0.15s;
    }
    button:disabled { opacity: 0.4; cursor: not-allowed; }
    .btn-primary { background: #2a2a2a; color: #fff; border: 1px solid #444; }
    .btn-primary:hover:not(:disabled) { background: #333; }
    .btn-green { background: #0a3d0a; color: #4ade80; border: 1px solid #166534; }
    .btn-green:hover:not(:disabled) { background: #14532d; }
    .btn-red { background: #3d0a0a; color: #f87171; border: 1px solid #7f1d1d; }
    .btn-red:hover:not(:disabled) { background: #7f1d1d; }
    .btn-group { display: flex; gap: 12px; margin-top: 8px; }
    .status {
      font-size: 0.9rem;
      padding: 10px 14px;
      border-radius: 8px;
      margin-bottom: 16px;
      background: #1a1a1a;
      border: 1px solid #2a2a2a;
    }
    .status.ok { border-color: #166534; color: #4ade80; }
    .status.err { border-color: #7f1d1d; color: #f87171; }
    .status.info { border-color: #1e3a5f; color: #60a5fa; }
    #msgTable {
      width: 100%;
      border-collapse: collapse;
      margin-top: 8px;
    }
    #msgTable th, #msgTable td {
      text-align: left;
      padding: 8px 10px;
      border-bottom: 1px solid #222;
      font-size: 0.9rem;
    }
    #msgTable th { color: #888; font-weight: 500; }
    #msgTable tr:last-child td { border-bottom: none; }
    .hidden { display: none; }
    .log {
      background: #0a0a0a;
      border: 1px solid #222;
      border-radius: 8px;
      padding: 12px;
      font-family: monospace;
      font-size: 0.8rem;
      max-height: 180px;
      overflow-y: auto;
      color: #aaa;
      white-space: pre-wrap;
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>Telegram Panel</h1>
    <p class="sub">API ID + Hash ile giriş • Kalıcı oturum • Hız kontrollü mesaj</p>

    <div id="statusBox" class="status info">Hazır. Önce API bilgilerini girin.</div>

    <!-- GİRİŞ -->
    <div class="card" id="loginCard">
      <h2>Giriş</h2>
      <div class="row">
        <div>
          <label>API ID</label>
          <input type="number" id="apiId" placeholder="12345678" />
        </div>
        <div>
          <label>API Hash</label>
          <input type="text" id="apiHash" placeholder="abcdef123456..." />
        </div>
      </div>
      <label>Telefon (ülke kodu ile)</label>
      <input type="text" id="phone" placeholder="+905xxxxxxxxx" />
      <button class="btn-primary" id="btnSendCode" onclick="sendCode()">Kod Gönder</button>

      <div id="codeSection" class="hidden" style="margin-top:16px;">
        <label>Gelen Kod</label>
        <input type="text" id="code" placeholder="12345" />
        <button class="btn-primary" id="btnLogin" onclick="doLogin()">Giriş Yap</button>
      </div>

      <div id="passSection" class="hidden" style="margin-top:16px;">
        <label>2FA Şifresi</label>
        <input type="password" id="password" placeholder="2FA şifreniz" />
        <button class="btn-primary" onclick="doLoginWithPass()">2FA ile Giriş</button>
      </div>
    </div>

    <!-- GÖNDERME -->
    <div class="card" id="sendCard">
      <h2>Mesaj Gönderme</h2>
      <div class="row">
        <div>
          <label>Chat ID / Kullanıcı adı</label>
          <input type="text" id="chatId" placeholder="-100xxxxxxxxxx veya @kullanici" />
        </div>
        <div>
          <label>Gecikme (ms)</label>
          <input type="number" id="delay" value="1500" min="300" />
        </div>
      </div>

      <label>Mesajlar (her satır = 1 mesaj)</label>
      <textarea id="messages" placeholder="Merhaba&#10;İkinci mesaj&#10;Üçüncü mesaj"></textarea>

      <div class="btn-group">
        <button class="btn-green" id="btnStart" onclick="startSend()">Başlat</button>
        <button class="btn-red" id="btnStop" onclick="stopSend()" disabled>Durdur</button>
      </div>

      <table id="msgTable">
        <thead>
          <tr><th>#</th><th>Mesaj</th><th>Durum</th></tr>
        </thead>
        <tbody id="msgBody"></tbody>
      </table>
    </div>

    <div class="card">
      <h2>Log</h2>
      <div class="log" id="log"></div>
    </div>
  </div>

  <script>
    function setStatus(text, type = "info") {
      const el = document.getElementById("statusBox");
      el.textContent = text;
      el.className = "status " + type;
    }
    function log(msg) {
      const el = document.getElementById("log");
      el.textContent += new Date().toLocaleTimeString() + "  " + msg + "\\n";
      el.scrollTop = el.scrollHeight;
    }

    async function api(path, body) {
      const res = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body || {})
      });
      return res.json();
    }

    async function sendCode() {
      const apiId = document.getElementById("apiId").value.trim();
      const apiHash = document.getElementById("apiHash").value.trim();
      const phone = document.getElementById("phone").value.trim();
      if (!apiId || !apiHash || !phone) {
        setStatus("API ID, Hash ve telefon gerekli", "err");
        return;
      }
      setStatus("Kod gönderiliyor...", "info");
      const data = await api("/send-code", { apiId, apiHash, phone });
      if (data.ok) {
        document.getElementById("codeSection").classList.remove("hidden");
        setStatus("Kod gönderildi. Gelen kodu girin.", "ok");
        log("Kod gönderildi: " + phone);
      } else {
        setStatus(data.error || "Hata", "err");
        log("Hata: " + (data.error || "bilinmeyen"));
      }
    }

    async function doLogin() {
      const code = document.getElementById("code").value.trim();
      if (!code) return;
      setStatus("Giriş yapılıyor...", "info");
      const data = await api("/login", { code });
      if (data.ok) {
        setStatus("Giriş başarılı. Oturum kaydedildi.", "ok");
        log("Giriş OK. Session kaydedildi.");
        document.getElementById("loginCard").style.opacity = "0.6";
      } else if (data.needPassword) {
        document.getElementById("passSection").classList.remove("hidden");
        setStatus("2FA şifresi gerekli", "info");
        log("2FA isteniyor");
      } else {
        setStatus(data.error || "Giriş hatası", "err");
        log("Hata: " + (data.error || ""));
      }
    }

    async function doLoginWithPass() {
      const password = document.getElementById("password").value;
      if (!password) return;
      setStatus("2FA ile giriş...", "info");
      const data = await api("/login", { password });
      if (data.ok) {
        setStatus("Giriş başarılı (2FA). Oturum kaydedildi.", "ok");
        log("2FA giriş OK");
        document.getElementById("loginCard").style.opacity = "0.6";
      } else {
        setStatus(data.error || "2FA hatası", "err");
        log("Hata: " + (data.error || ""));
      }
    }

    function renderTable(list) {
      const body = document.getElementById("msgBody");
      body.innerHTML = "";
      list.forEach((m, i) => {
        const tr = document.createElement("tr");
        tr.innerHTML = \`<td>\${i + 1}</td><td>\${m.text}</td><td id="st-\${i}">\${m.status || "-"}</td>\`;
        body.appendChild(tr);
      });
    }

    async function startSend() {
      const chatId = document.getElementById("chatId").value.trim();
      const delay = parseInt(document.getElementById("delay").value, 10) || 1500;
      const raw = document.getElementById("messages").value.trim();
      if (!chatId || !raw) {
        setStatus("Chat ID ve en az bir mesaj gerekli", "err");
        return;
      }
      const list = raw.split("\\n").map(t => t.trim()).filter(Boolean).map(t => ({ text: t, status: "bekliyor" }));
      renderTable(list);

      document.getElementById("btnStart").disabled = true;
      document.getElementById("btnStop").disabled = false;
      setStatus("Gönderim başladı...", "info");
      log("Başlatıldı → " + chatId + " | gecikme " + delay + "ms");

      const data = await api("/start-send", { chatId, delay, messages: list.map(m => m.text) });
      if (!data.ok) {
        setStatus(data.error || "Başlatılamadı", "err");
        document.getElementById("btnStart").disabled = false;
        document.getElementById("btnStop").disabled = true;
      }
    }

    async function stopSend() {
      await api("/stop-send");
      document.getElementById("btnStart").disabled = false;
      document.getElementById("btnStop").disabled = true;
      setStatus("Durduruldu", "info");
      log("Durduruldu");
    }

    // durum güncellemesi için basit polling
    setInterval(async () => {
      try {
        const res = await fetch("/status");
        const data = await res.json();
        if (data.statuses) {
          data.statuses.forEach((s, i) => {
            const el = document.getElementById("st-" + i);
            if (el) el.textContent = s;
          });
        }
        if (data.done) {
          document.getElementById("btnStart").disabled = false;
          document.getElementById("btnStop").disabled = true;
        }
      } catch (e) {}
    }, 800);
  </script>
</body>
</html>
`;

// ---------- Telegram yardımcıları ----------
let pendingPhone = null;
let pendingApiId = null;
let pendingApiHash = null;
let phoneCodeHash = null;
let needPassword = false;

function loadSession() {
  if (fs.existsSync(SESSION_FILE)) {
    return fs.readFileSync(SESSION_FILE, "utf8").trim();
  }
  return "";
}

function saveSession(str) {
  fs.writeFileSync(SESSION_FILE, str, "utf8");
}

async function ensureClient(apiId, apiHash, sessionStr = "") {
  if (client) {
    try { await client.disconnect(); } catch (e) {}
  }
  const session = new StringSession(sessionStr);
  client = new TelegramClient(session, parseInt(apiId, 10), apiHash, {
    connectionRetries: 5,
  });
  await client.connect();
  return client;
}

// ---------- Routes ----------
app.get("/", (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(HTML);
});

app.post("/send-code", async (req, res) => {
  try {
    const { apiId, apiHash, phone } = req.body;
    if (!apiId || !apiHash || !phone) {
      return res.json({ ok: false, error: "Eksik bilgi" });
    }
    pendingApiId = apiId;
    pendingApiHash = apiHash;
    pendingPhone = phone;

    await ensureClient(apiId, apiHash, "");
    const result = await client.sendCode(
      { apiId: parseInt(apiId, 10), apiHash },
      phone
    );
    phoneCodeHash = result.phoneCodeHash;
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.json({ ok: false, error: err.message || String(err) });
  }
});

app.post("/login", async (req, res) => {
  try {
    const { code, password } = req.body;

    if (!client) {
      return res.json({ ok: false, error: "Önce kod gönderin" });
    }

    if (password) {
      // 2FA
      await client.signInWithPassword(
        { apiId: parseInt(pendingApiId, 10), apiHash: pendingApiHash },
        { password }
      );
      const sessionStr = client.session.save();
      saveSession(sessionStr);
      needPassword = false;
      return res.json({ ok: true });
    }

    if (code) {
      try {
        await client.invoke(
          new Api.auth.SignIn({
            phoneNumber: pendingPhone,
 co phoneCodeHash: phoneCodeHash,
            phoneCode: code,
          })
        );
        const sessionStr = client.session.save();
        saveSession(sessionStr);
        return res.json({ ok: true });
      } catch (err) {
        if (err.errorMessage === "SESSION_PASSWORD_NEEDED") {
          needPassword = true;
          return res.json({ ok: false, needPassword: true });
        }
        throw err;
      }
    }

    res.json({ ok: false, error: "Kod veya şifre gerekli" });
  } catch (err) {
    console.error(err);
    res.json({ ok: false, error: err.message || String(err) });
  }
});

// Oturum varsa otomatik yükle
app.post("/load-session", async (req, res) => {
  try {
    const sessionStr = loadSession();
    if (!sessionStr) return res.json({ ok: false, error: "Kayıtlı oturum yok" });
    // API bilgileri session içinde yok, kullanıcıdan tekrar istenir veya env ile
    res.json({ ok: true, hasSession: true });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

let statusList = [];
let sendDone = false;

app.post("/start-send", async (req, res) => {
  try {
    if (isSending) return res.json({ ok: false, error: "Zaten gönderiliyor" });

    const { chatId, delay, messages: msgs } = req.body;
    if (!chatId || !msgs || !msgs.length) {
      return res.json({ ok: false, error: "Chat ID ve mesaj listesi gerekli" });
    }

    // Oturum yükle
    const sessionStr = loadSession();
    if (!sessionStr) {
      return res.json({ ok: false, error: "Önce giriş yapın (session yok)" });
    }
    if (!pendingApiId || !pendingApiHash) {
      // Son girişteki değerler yoksa kullanıcıdan tekrar alması gerekir
      // Basitlik için session ile devam etmeye çalış
      return res.json({ ok: false, error: "API ID/Hash bu oturumda bilinmiyor. Tekrar giriş yapın." });
    }

    await ensureClient(pendingApiId, pendingApiHash, sessionStr);

    if (!(await client.isUserAuthorized())) {
      return res.json({ ok: false, error: "Oturum geçersiz, tekrar giriş yapın" });
    }

    currentChatId = chatId;
    messages = msgs;
    delayMs = Math.max(300, parseInt(delay, 10) || 1500);
    msgIndex = 0;
    statusList = msgs.map(() => "bekliyor");
    sendDone = false;
    isSending = true;

    res.json({ ok: true });

    // Arka planda gönder
    (async () => {
      for (let i = 0; i < messages.length; i++) {
        if (!isSending) break;
        try {
          statusList[i] = "gönderiliyor...";
          await client.sendMessage(currentChatId, { message: messages[i] });
          statusList[i] = "gönderildi";
        } catch (err) {
          statusList[i] = "hata: " + (err.message || "bilinmeyen");
          console.error(err);
        }
        if (i < messages.length - 1 && isSending) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
      isSending = false;
      sendDone = true;
    })();
  } catch (err) {
    console.error(err);
    isSending = false;
    res.json({ ok: false, error: err.message || String(err) });
  }
});

app.post("/stop-send", (req, res) => {
  isSending = false;
  res.json({ ok: true });
});

app.get("/status", (req, res) => {
  res.json({
    statuses: statusList,
    sending: isSending,
    done: sendDone,
  });
});

// Sunucuyu başlat
app.listen(PORT, () => {
  console.log(`Panel çalışıyor: http://localhost:${PORT}`);
  console.log("Tarayıcıdan açın. Session dosyası: " + SESSION_FILE);
});
