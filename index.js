const express = require('express');
const fs = require('fs');
const path = require('path');
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');

const app = express();
app.use(express.json());

// Telegram resmi demo / masaüstü varsayılan API bilgileri (Her hesapta çalışır)
const API_ID = 2040;
const API_HASH = 'b18441a1ff607e10a989891a5462e627';
const SESSION_FILE = path.join(__dirname, 'session.txt');

let client = null;
let phoneNumber = '';
let phoneCodeHash = '';
let isSending = false;
let sleepResolver = null;
let messageIndex = 0;
let lastLog = '';

function sleep(ms) {
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            sleepResolver = null;
            resolve();
        }, ms);
        sleepResolver = () => {
            clearTimeout(timer);
            sleepResolver = null;
            resolve();
        };
    });
}

// Kayıtlı oturum varsa yükle
function getSavedSession() {
    if (fs.existsSync(SESSION_FILE)) {
        return fs.readFileSync(SESSION_FILE, 'utf8').trim();
    }
    return '';
}

// Oturumu diske kaydet (Kalıcı oturum)
function saveSession(sessionStr) {
    fs.writeFileSync(SESSION_FILE, sessionStr, 'utf8');
}

// Başlangıçta mevcut oturumu kontrol et
async function initClient() {
    const saved = getSavedSession();
    if (saved) {
        try {
            client = new TelegramClient(new StringSession(saved), API_ID, API_HASH, {
                connectionRetries: 5,
            });
            await client.connect();
            const isAuth = await client.checkAuthorization();
            if (!isAuth) {
                client = null;
                if (fs.existsSync(SESSION_FILE)) fs.unlinkSync(SESSION_FILE);
            }
        } catch (e) {
            client = null;
        }
    }
}

// Arayüz HTML
const HTML_UI = `<!DOCTYPE html>
<html lang="tr">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Telegram Panel</title>
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
        body { background-color: #000000; color: #e5e5e5; display: flex; justify-content: center; padding: 20px; }
        .container { width: 100%; max-width: 520px; background: #0d0d0d; border: 1px solid #222; border-radius: 10px; padding: 24px; }
        h2 { font-size: 18px; margin-bottom: 18px; color: #fff; border-bottom: 1px solid #222; padding-bottom: 10px; display: flex; justify-content: space-between; align-items: center; }
        .badge { font-size: 12px; padding: 3px 8px; border-radius: 4px; background: #1a1a1a; color: #888; }
        .badge.online { background: #0f291e; color: #2ecc71; border: 1px solid #1e4635; }
        .form-group { margin-bottom: 15px; }
        label { display: block; font-size: 12px; color: #999; margin-bottom: 6px; }
        input, textarea { width: 100%; background: #141414; border: 1px solid #2a2a2a; color: #fff; padding: 10px 12px; border-radius: 6px; font-size: 14px; outline: none; }
        input:focus, textarea:focus { border-color: #555; }
        textarea { resize: vertical; min-height: 140px; line-height: 1.5; font-family: monospace; }
        button { width: 100%; padding: 11px; border: none; border-radius: 6px; font-size: 14px; font-weight: 600; cursor: pointer; transition: opacity 0.2s; }
        button:hover { opacity: 0.9; }
        .btn-primary { background: #262626; color: #fff; border: 1px solid #3a3a3a; }
        .btn-start { background: #16a34a; color: #fff; }
        .btn-stop { background: #dc2626; color: #fff; }
        .btn-logout { background: transparent; color: #777; border: 1px solid #222; margin-top: 15px; font-size: 12px; padding: 7px; }
        .btn-logout:hover { color: #ef4444; border-color: #ef4444; }
        .row { display: flex; gap: 10px; }
        .row > div { flex: 1; }
        .hidden { display: none; }
        .status-box { margin-top: 15px; padding: 10px; background: #141414; border: 1px solid #222; border-radius: 6px; font-size: 13px; color: #aaa; word-break: break-word; }
    </style>
</head>
<body>
    <div class="container">
        <h2>
            <span>Telegram Otomasyon</span>
            <span id="connBadge" class="badge">Bağlı Değil</span>
        </h2>

        <!-- GİRİŞ EKRANI -->
        <div id="authSection">
            <div id="stepPhone">
                <div class="form-group">
                    <label>Telefon Numarası (Ülke kodu ile, örn: +905551234567)</label>
                    <input type="text" id="phone" placeholder="+905xxxxxxxxx">
                </div>
                <button class="btn-primary" onclick="sendCode()">Kod Gönder</button>
            </div>

            <div id="stepCode" class="hidden">
                <div class="form-group">
                    <label>Telegram'a Gelen Doğrulama Kodu</label>
                    <input type="text" id="code" placeholder="12345">
                </div>
                <button class="btn-primary" onclick="verifyCode()">Giriş Yap</button>
            </div>

            <div id="step2FA" class="hidden">
                <div class="form-group">
                    <label>2FA İki Adımlı Doğrulama Şifresi</label>
                    <input type="password" id="password" placeholder="Bulut şifreniz">
                </div>
                <button class="btn-primary" onclick="verify2FA()">Şifreyi Onayla</button>
            </div>
        </div>

        <!-- ANA PANEL (OTURUM AÇIKSA) -->
        <div id="mainSection" class="hidden">
            <div class="row">
                <div class="form-group">
                    <label>Chat ID veya @kullaniciadi</label>
                    <input type="text" id="chatId" placeholder="-1001234567890 veya @grup">
                </div>
                <div class="form-group">
                    <label>Hız (Saniye)</label>
                    <input type="number" id="interval" value="3" min="0.5" step="0.5">
                </div>
            </div>

            <div class="form-group">
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                    <label style="margin-bottom: 0;">Mesaj Tablosu (Her satır 1 mesaj)</label>
                    <span id="msgCount" style="font-size: 12px; color: #2ecc71;">0 mesaj</span>
                </div>
                <input type="file" id="txtFile" accept=".txt,text/plain" onchange="loadTxtFile(event)" style="margin-bottom: 8px; padding: 7px; font-size: 12px; color: #bbb;">
                <textarea id="messages" oninput="updateMessageCount()" placeholder="Merhaba 1&#10;Merhaba 2&#10;Merhaba 3"></textarea>
            </div>

            <div class="row">
                <button class="btn-start" onclick="startSending()">Başlat</button>
                <button class="btn-stop" onclick="stopSending()">Durdur</button>
            </div>

            <button class="btn-logout" onclick="logout()">Oturumu Kapat ve Sil</button>
        </div>

        <div class="status-box" id="statusLog">Sistem hazır.</div>
    </div>

    <script>
        function log(msg) {
            document.getElementById('statusLog').innerText = msg;
        }

        function getParsedMessages() {
            const raw = document.getElementById('messages').value;
            return raw
                .split(/\r?\n/)
                .map(line => line.trim())
                .filter(line => line.length > 0);
        }

        function updateMessageCount() {
            const count = getParsedMessages().length;
            document.getElementById('msgCount').innerText = count + ' mesaj';
        }

        function loadTxtFile(event) {
            const file = event.target.files[0];
            if (!file) return;

            const reader = new FileReader();
            reader.onload = function(e) {
                const content = e.target.result || '';
                const lines = content
                    .split(/\r?\n/)
                    .map(line => line.trim())
                    .filter(line => line.length > 0);

                document.getElementById('messages').value = lines.join('\n');
                updateMessageCount();
                log('"' + file.name + '" dosyasından ' + lines.length + ' adet mesaj çekildi.');
            };
            reader.readAsText(file, 'utf-8');
        }

        async function checkStatus() {
            const res = await fetch('/api/status');
            const data = await res.json();
            const badge = document.getElementById('connBadge');
            if (data.authorized) {
                document.getElementById('authSection').classList.add('hidden');
                document.getElementById('mainSection').classList.remove('hidden');
                badge.innerText = data.isSending ? 'Gönderiliyor...' : 'Aktif (' + (data.user || 'Hesap') + ')';
                badge.classList.add('online');
                if (data.lastLog) log(data.lastLog);
            } else {
                document.getElementById('authSection').classList.remove('hidden');
                document.getElementById('mainSection').classList.add('hidden');
                badge.innerText = 'Bağlı Değil';
                badge.classList.remove('online');
            }
        }

        async function sendCode() {
            const phone = document.getElementById('phone').value.trim();
            if (!phone) return log('Lütfen telefon numarası girin.');
            log('Kod gönderiliyor...');
            const res = await fetch('/api/send-code', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ phone })
            });
            const data = await res.json();
            if (data.success) {
                document.getElementById('stepPhone').classList.add('hidden');
                document.getElementById('stepCode').classList.remove('hidden');
                log('Kod Telegram hesabınıza gönderildi.');
            } else {
                log('Hata: ' + data.error);
            }
        }

        async function verifyCode() {
            const code = document.getElementById('code').value.trim();
            if (!code) return log('Lütfen kodu girin.');
            log('Doğrulanıyor...');
            const res = await fetch('/api/verify-code', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ code })
            });
            const data = await res.json();
            if (data.need2FA) {
                document.getElementById('stepCode').classList.add('hidden');
                document.getElementById('step2FA').classList.remove('hidden');
                log('Hesapta 2FA aktif. Lütfen şifrenizi girin.');
            } else if (data.success) {
                log('Giriş başarılı, oturum kaydedildi.');
                checkStatus();
            } else {
                log('Hata: ' + data.error);
            }
        }

        async function verify2FA() {
            const password = document.getElementById('password').value;
            if (!password) return log('Lütfen şifrenizi girin.');
            log('2FA kontrol ediliyor...');
            const res = await fetch('/api/verify-2fa', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password })
            });
            const data = await res.json();
            if (data.success) {
                log('Giriş başarılı, oturum kaydedildi.');
                checkStatus();
            } else {
                log('Hata: ' + data.error);
            }
        }

        async function startSending() {
            const chatId = document.getElementById('chatId').value.trim();
            const interval = parseFloat(document.getElementById('interval').value);
            const messages = getParsedMessages();

            if (!chatId) return log('Chat ID boş olamaz.');
            if (messages.length === 0) return log('En az 1 satır mesaj yazmalısınız.');
            if (!interval || interval < 0.5) return log('Geçerli bir hız (saniye) girin.');

            const res = await fetch('/api/start', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ chatId, interval, messages })
            });
            const data = await res.json();
            if (data.success) {
                log('Sonsuz gönderim döngüsü başlatıldı (' + messages.length + ' mesaj).');
                checkStatus();
            } else {
                log('Hata: ' + data.error);
            }
        }

        async function stopSending() {
            const res = await fetch('/api/stop', { method: 'POST' });
            const data = await res.json();
            if (data.success) {
                log('Gönderim durduruldu.');
                checkStatus();
            }
        }

        async function logout() {
            await fetch('/api/logout', { method: 'POST' });
            location.reload();
        }

        checkStatus();
        setInterval(checkStatus, 3000);
    </script>
</body>
</html>`;

// Rotalar
app.get('/', (req, res) => {
    res.send(HTML_UI);
});

app.get('/api/status', async (req, res) => {
    try {
        if (client && await client.checkAuthorization()) {
            const me = await client.getMe();
            return res.json({
                authorized: true,
                user: me.firstName || me.username || 'Kullanıcı',
                isSending,
                lastLog
            });
        }
    } catch (e) {}
    res.json({ authorized: false });
});

app.post('/api/send-code', async (req, res) => {
    try {
        phoneNumber = req.body.phone;
        client = new TelegramClient(new StringSession(''), API_ID, API_HASH, {
            connectionRetries: 5,
        });
        await client.connect();
        const result = await client.sendCode({ apiId: API_ID, apiHash: API_HASH }, phoneNumber);
        phoneCodeHash = result.phoneCodeHash;
        res.json({ success: true });
    } catch (e) {
        res.json({ success: false, error: e.message });
    }
});

app.post('/api/verify-code', async (req, res) => {
    try {
        const { code } = req.body;
        const { Api } = require('telegram');
        await client.invoke(
            new Api.auth.SignIn({
                phoneNumber,
                phoneCodeHash,
                phoneCode: code,
            })
        );
        saveSession(client.session.save());
        res.json({ success: true });
    } catch (e) {
        if (e.errorMessage === 'SESSION_PASSWORD_NEEDED') {
            return res.json({ success: false, need2FA: true });
        }
        res.json({ success: false, error: e.message });
    }
});

app.post('/api/verify-2fa', async (req, res) => {
    try {
        const { password } = req.body;
        await client.signInWithPassword(
            { apiId: API_ID, apiHash: API_HASH },
            {
                password: async () => password,
                onError: (err) => { throw err; }
            }
        );
        saveSession(client.session.save());
        res.json({ success: true });
    } catch (e) {
        res.json({ success: false, error: e.message });
    }
});

app.post('/api/start', async (req, res) => {
    if (!client) return res.json({ success: false, error: 'Oturum açık değil.' });
    if (isSending) return res.json({ success: false, error: 'Zaten gönderim yapılıyor.' });

    const { chatId, interval, messages } = req.body;
    isSending = true;
    messageIndex = 0;

    const target = /^-?\d+$/.test(chatId) ? Number(chatId) : chatId;
    const delayMs = Math.max(500, Number(interval) * 1000);

    (async () => {
        while (isSending) {
            const msg = messages[messageIndex % messages.length];
            try {
                await client.sendMessage(target, { message: msg });
                lastLog = `[${new Date().toLocaleTimeString()}] Döngü #${Math.floor(messageIndex / messages.length) + 1} | Mesaj ${(messageIndex % messages.length) + 1}/${messages.length}: ${msg}`;
            } catch (err) {
                lastLog = `[${new Date().toLocaleTimeString()}] Hata: ${err.message}`;
            }
            messageIndex++;
            if (!isSending) break;
            await sleep(delayMs);
        }
    })();

    res.json({ success: true });
});

app.post('/api/stop', (req, res) => {
    isSending = false;
    if (sleepResolver) sleepResolver();
    lastLog = `[${new Date().toLocaleTimeString()}] Durduruldu.`;
    res.json({ success: true });
});

app.post('/api/logout', async (req, res) => {
    isSending = false;
    if (sleepResolver) sleepResolver();
    if (client) {
        try { await client.disconnect(); } catch (e) {}
        client = null;
    }
    if (fs.existsSync(SESSION_FILE)) {
        fs.unlinkSync(SESSION_FILE);
    }
    res.json({ success: true });
});

const PORT = process.env.PORT || 3000;
initClient().then(() => {
    app.listen(PORT, () => {
        console.log(`Sunucu http://localhost:${PORT} adresinde çalışıyor.`);
    });
});
