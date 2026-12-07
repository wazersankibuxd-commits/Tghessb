const express = require("express");
const fs = require("fs");
const path = require("path");
const { TelegramClient } = require("telegram");
const { StringSession } = require("telegram/sessions");
const { Api } = require("telegram/tl");

const app = express();
app.use(express.json({ limit: "2mb" }));

// Railway / production uyumlu
const PORT = process.env.PORT || 3000;
const HOST = "0.0.0.0";

const SESSION_FILE = path.join(__dirname, "session.txt");
const CONFIG_FILE = path.join(__dirname, "config.json");

let client = null;
let isSending = false;
let statusList = [];
let sendDone = false;

// Login state
let pendingApiId = null;
let pendingApiHash = null;
let pendingPhone = null;
let phoneCodeHash = null;

// ---------- HTML ----------
const HTML = `<!DOCTYPE html>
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
    h1 { font-size: 1.5rem; margin-bottom: 6px; color: #fff; }
    .sub { color: #888; font-size: 0.9rem; margin-bottom: 22px; }
    .card {
      background: #141414;
      border: 1px solid #222;
      border-radius: 12px;
      padding: 20px;
      margin-bottom: 18px;
    }
    .card h2 { font-size: 1.05rem; margin-bottom: 14px; color: #fff; }
    label { display: block; font-size: 0.85rem; color: #aaa; margin-bottom: 6px; }
    input, textarea {
      width: 100%;
      background: #0a0a0a;
      border: 1px solid #333;
      color: #e0e0e0;
      padding: 11px 12px;
      border-radius: 8px;
      font-size: 0.95rem;
      margin-bottom: 12px;
    }
    input:focus, textarea:focus { outline: none; border-color: #555; }
    textarea { min-height: 130px; resize: vertical; font-family: inherit; }
    .row { display: flex; gap: 12px; }
    .row > * { flex: 1; }
    button {
      border: none;
      border-radius: 8px;
      padding: 12px 18px;
      font-size: 0.95rem;
      font-weight: 600;
      cursor: pointer;
      transition: opacity 0.15s;
    }
    button:disabled { opacity: 0.4; cursor: not-allowed; }
    .btn-primary { background: #2a2a2a; color: #fff; border: 1px solid #444; width: 100%; }
    .btn-primary:hover:not(:disabled) { background: #333; }
    .btn-green { background: #0a3d0a; color: #4ade80; border: 1px solid #166534; flex: 1; }
    .btn-green:hover:not(:disabled) { background: #14532d; }
    .btn-red { background: #3d0a0a; color: #f87171; border: 1px solid #7f1d1d; flex: 1; }
    .btn-red:hover:not(:disabled) { background: #7f1d1d; }
    .btn-group { display: flex; gap: 12px; margin-top: 6px; }
    .status {
      font-size: 0.9rem;
      padding: 11px 14px;
      border-radius: 8px;
      margin-bottom: 16px;
      background: #1a1a1a;
      border: 1px solid #2a2a2a;
    }
    .status.ok { border-color: #166534; color: #4ade80; }
    .status.err { border-color: #7f1d1d; color: #f87171; }
    .status.info { border-color: #1e3a5f; color: #60a5fa; }
    table { width: 100%; border-collapse: collapse; margin-top: 10px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #222; font-size: 0.9rem; }
    th { color: #888; font-weight: 500; }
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
    <p class="sub">API ID + Hash • Kalıcı oturum • Hız kontrollü mesaj</p>

    <div id="statusBox" class="status info">Hazır. API bilgilerini girip kod gönderin.</div>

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

      <div id="codeSection" class="hidden" style="margin-top:14px;">
        <label>Gelen Kod</label>
        <input type="text" id="code" placeholder="12345" />
        <button class="btn-primary" onclick="doLogin()">Giriş Yap</button>
      </div>

      <div id="passSection" class="hidden" style="margin-top:14px;">
        <label>2FA Şifresi</label>
        <input type="password" id="password" placeholder="2FA şifreniz" />
        <button class="btn-primary" onclick="doLoginWithPass()">2FA ile Giriş</button>
      </div>
    </div>

    <div class="card">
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
      <table>
        <thead><tr><th>#</th><th>Mesaj</th><th>Durum</th></tr></thead>
        <tbody id="msgBody"></tbody>
      </table>
    </div>

    <div class="card">
      <h2>Log</h2>
      <div class="log" id="log"></div>
    </div>
  </div>

  <script>
    function setStatus(text, type) {
      const el = document.getElementById("statusBox");
      el.textContent = text;
      el.className = "status " + (type || "info");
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
      document.getElementById("btnSendCode").disabled = true;
      try {
        const data = await api("/send-code", { apiId, apiHash, phone });
        if (data.ok) {
          document.getElementById("codeSection").classList.remove("hidden");
          setStatus("Kod gönderildi. Gelen kodu girin.", "ok");
          log("Kod gönderildi → " + phone);
        } else {
          setStatus(data.error || "Hata", "err");
          log("Hata: " + (data.error || ""));
          document.getElementById("btnSendCode").disabled = false;
        }
      } catch (e) {
        setStatus("Bağlantı hatası", "err");
        document.getElementById("btnSendCode").disabled = false;
      }
    }

    async function doLogin() {
      const code = document.getElementById("code").value.trim();
      if (!code) return;
      setStatus("Giriş yapılıyor...", "info");
      try {
        const data = await api("/login", { code });
        if (data.ok) {
          setStatus("Giriş başarılı. Oturum kaydedildi.", "ok");
          log("Giriş OK – session kaydedildi");
          document.getElementById("loginCard").style.opacity = "0.55";
        } else if (data.needPassword) {
          document.getElementById("passSection").classList.remove("hidden");
          setStatus("2FA şifresi gerekli", "info");
          log("2FA isteniyor");
        } else {
          setStatus(data.error || "Giriş hatası", "err");
          log("Hata: " + (data.error || ""));
        }
      } catch (e) {
        setStatus("Bağlantı hatası", "err");
      }
    }

    async function doLoginWithPass() {
      const password = document.getElementById("password").value;
      if (!password) return;
      setStatus("2FA ile giriş yapılıyor...", "info");
      try {
        const data = await api("/login", { password });
        if (data.ok) {
          setStatus("Giriş başarılı (2FA). Oturum kaydedildi.", "ok");
          log("2FA giriş OK");
          document.getElementById("loginCard").style.opacity = "0.55";
        } else {
          setStatus(data.error || "2FA hatası", "err");
          log("Hata: " + (data.error || ""));
        }
      } catch (e) {
        setStatus("Bağlantı hatası", "err");
      }
    }

    function renderTable(list) {
      const body = document.getElementById("msgBody");
      body.innerHTML = "";
      list.forEach((m, i) => {
        const tr = document.createElement("tr");
        tr.innerHTML = "<td>" + (i + 1) + "</td><td>" + m + "</td><td id=\\"st-" + i + "\\">bekliyor</td>";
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
      const list = raw.split("\\n").map(t => t.trim()).filter(Boolean);
      renderTable(list);

      document.getElementById("btnStart").disabled = true;
      document.getElementById("btnStop").disabled = false;
      setStatus("Gönderim başladı...", "info");
      log("Başlatıldı → " + chatId + " | " + delay + "ms");

      const data = await api("/start-send", { chatId, delay, messages: list });
      if (!data.ok) {
        setStatus(data.error || "Başlatılamadı", "err");
        log("Hata: " + (data.error || ""));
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
    }, 700);
  </script>
</body>
</html>`;

// ---------- Helpers ----------
function loadSession() {
  if (process.env.SESSION_STRING && process.env.SESSION_STRING.trim()) {
    return process.env.SESSION_STRING.trim();
  }
  try {
    if (fs.existsSync(SESSION_FILE)) {
      return fs.readFileSync(SESSION_FILE, "utf8").trim();
    }
  } catch (e) {}
  return "";
}

function saveSession(str) {
  try {
    fs.writeFileSync(SESSION_FILE, str, "utf8");
  } catch (e) {
    console.warn("Session dosyaya yazılamadı:", e.message);
  }
  console.log("\n========== SESSION_STRING ==========");
  console.log(str);
  console.log("====================================");
  console.log("Yukarıdaki string'i Railway Variables → SESSION_STRING olarak ekle\n");
}

function saveConfig(apiId, apiHash) {
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify({ apiId: String(apiId), apiHash }, null, 2));
  } catch (e) {}
}

function loadConfig() {
  if (process.env.API_ID && process.env.API_HASH) {
    return { apiId: process.env.API_ID, apiHash: process.env.API_HASH };
  }
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    }
  } catch (e) {}
  return null;
}

async function createClient(apiId, apiHash, sessionStr = "") {
  if (client) {
    try { await client.disconnect(); } catch (e) {}
    client = null;
  }
  const session = new StringSession(sessionStr || "");
  client = new TelegramClient(session, parseInt(apiId, 10), apiHash, {
    connectionRetries: 5,
    useWSS: false,
  });
  await client.connect();
  return client;
}

// ---------- Routes ----------
app.get("/", (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(HTML);
});

app.get("/health", (req, res) => {
  res.json({ ok: true });
});

app.post("/send-code", async (req, res) => {
  try {
    const { apiId, apiHash, phone } = req.body;
    if (!apiId || !apiHash || !phone) {
      return res.json({ ok: false, error: "API ID, Hash ve telefon gerekli" });
    }

    pendingApiId = String(apiId).trim();
    pendingApiHash = String(apiHash).trim();
    pendingPhone = String(phone).trim();

    await createClient(pendingApiId, pendingApiHash, "");

    const result = await client.invoke(
      new Api.auth.SendCode({
        phoneNumber: pendingPhone,
        apiId: parseInt(pendingApiId, 10),
        apiHash: pendingApiHash,
        settings: new Api.CodeSettings({}),
      })
    );

    phoneCodeHash = result.phoneCodeHash;
    console.log("Kod gönderildi:", pendingPhone);
    res.json({ ok: true });
  } catch (err) {
    console.error("send-code error:", err);
    res.json({ ok: false, error: err.errorMessage || err.message || String(err) });
  }
});

app.post("/login", async (req, res) => {
  try {
    const { code, password } = req.body;

    if (!client || !pendingPhone || !phoneCodeHash) {
      return res.json({ ok: false, error: "Önce kod gönderin" });
    }

    // 2FA
    if (password) {
      await client.signInWithPassword(
        {
          apiId: parseInt(pendingApiId, 10),
          apiHash: pendingApiHash,
        },
        {
          password: async () => password,
          onError: (err) => {
            throw err;
          },
        }
      );

      const sessionStr = client.session.save();
      saveSession(sessionStr);
      saveConfig(pendingApiId, pendingApiHash);
      return res.json({ ok: true });
    }

    // Normal kod ile giriş
    if (code) {
      try {
        await client.invoke(
          new Api.auth.SignIn({
            phoneNumber: pendingPhone,
            phoneCodeHash: phoneCodeHash,
            phoneCode: String(code).trim(),
          })
        );

        const sessionStr = client.session.save();
        saveSession(sessionStr);
        saveConfig(pendingApiId, pendingApiHash);
        return res.json({ ok: true });
      } catch (err) {
        if (err.errorMessage === "SESSION_PASSWORD_NEEDED") {
          return res.json({ ok: false, needPassword: true });
        }
        throw err;
      }
    }

    res.json({ ok: false, error: "Kod veya 2FA şifresi gerekli" });
  } catch (err) {
    console.error("login error:", err);
    res.json({ ok: false, error: err.errorMessage || err.message || String(err) });
  }
});

app.post("/start-send", async (req, res) => {
  try {
    if (isSending) {
      return res.json({ ok: false, error: "Zaten gönderiliyor" });
    }

    const { chatId, delay, messages } = req.body;
    if (!chatId || !messages || !messages.length) {
      return res.json({ ok: false, error: "Chat ID ve mesaj listesi gerekli" });
    }

    const sessionStr = loadSession();
    if (!sessionStr) {
      return res.json({ ok: false, error: "Oturum yok. Önce giriş yapın." });
    }

    let apiId = pendingApiId;
    let apiHash = pendingApiHash;
    if (!apiId || !apiHash) {
      const cfg = loadConfig();
      if (cfg) {
        apiId = cfg.apiId;
        apiHash = cfg.apiHash;
      }
    }
    if (!apiId || !apiHash) {
      return res.json({ ok: false, error: "API ID/Hash bulunamadı. Tekrar giriş yapın." });
    }

    await createClient(apiId, apiHash, sessionStr);

    if (!(await client.isUserAuthorized())) {
      return res.json({ ok: false, error: "Oturum geçersiz. Tekrar giriş yapın." });
    }

    const delayMs = Math.max(300, parseInt(delay, 10) || 1500);
    statusList = messages.map(() => "bekliyor");
    sendDone = false;
    isSending = true;

    res.json({ ok: true });

    // Arka planda gönder
    (async () => {
      for (let i = 0; i < messages.length; i++) {
        if (!isSending) break;
        try {
          statusList[i] = "gönderiliyor...";
          await client.sendMessage(chatId, { message: messages[i] });
          statusList[i] = "gönderildi";
        } catch (err) {
          statusList[i] = "hata: " + (err.errorMessage || err.message || "bilinmeyen");
          console.error("send error:", err);
        }
        if (i < messages.length - 1 && isSending) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
      isSending = false;
      sendDone = true;
    })();
  } catch (err) {
    console.error("start-send error:", err);
    isSending = false;
    res.json({ ok: false, error: err.errorMessage || err.message || String(err) });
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

// Start
app.listen(PORT, HOST, () => {
  console.log(`Çalışıyor → http://\( {HOST}: \){PORT}`);
  if (process.env.SESSION_STRING) {
    console.log("SESSION_STRING ortam değişkeni yüklendi.");
  }
  if (process.env.API_ID && process.env.API_HASH) {
    console.log("API_ID / API_HASH ortam değişkenleri yüklendi.");
  }
});