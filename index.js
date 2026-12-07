const express = require('express');
const fs = require('fs');
const path = require('path');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { computeCheck } = require('telegram/Password');

const app = express();
app.use(express.json());

// Telegram Desktop resmi API bilgileri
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

function getSavedSession() {
    if (fs.existsSync(SESSION_FILE)) {
        return fs.readFileSync(SESSION_FILE, 'utf8').trim();
    }
    return '';
}

function saveSession(sessionStr) {
    fs.writeFileSync(SESSION_FILE, sessionStr, 'utf8');
}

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
            console.error('Oturum yukleme hatasi:', e.message);
            client = null;
        }
    }
}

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
        button:hover:not(:disabled) { opacity: 0.9; }
        button:disabled { opacity: 0.5; cursor: not-allowed; }
        .btn-primary { background: #262626; color: #fff; border: 1px solid #3a3a3a; }
        .btn-start { background: #16a34a; color: #fff; }
        .btn-stop { background: #dc2626; color: #fff; }
        .btn-logout { background: transparent; color: #777; border: 1px solid #222; margin-top: 15px; font-size: 12px; padding: 7px; }
        .btn-logout:hover { color: #ef4444; border-color: #ef4444; }
        .row { display: flex; gap: 10px; }
        .row > div { flex: 1; }
        .hidden { display: none; }
        .status-box { margin-top: 15px; padding: 10px; background: #141414; border: 1px solid #222; border-radius: 6px; font-size: 13px; color: #aaa; word-break: break-word; min-height: 40px; }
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
                <button id="btnSendCode" class="btn-primary" type="button" onclick="sendCodeAction()">Kod Gönder</button>
            </div>

            <div id="stepCode" class="hidden">
                <div class="form-group">
                    <label>Telegram Uygulamasına Gelen Doğrulama Kodu</label>
                    <input type="text" id="code" placeholder="12345">
                </div>
                <button id="btnVerifyCode" class="btn-primary" type="button" onclick="verifyCodeAction()">Giriş Yap</button>
            </div>

            <div id="step2FA" class="hidden">
                <div class="form-group">
                    <label>2FA İki Adımlı Doğrulama Şifresi</label>
                    <input type="password" id="password" placeholder="Bulut şifreniz">
                </div>
                <button id="btnVerify2FA" class="btn-primary" type="button" onclick="verify2FAAction()">Şifreyi Onayla</button>
            </div>
        </div>

        <!-- ANA PANEL -->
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
                <input type="file" id="txtFile" accept=".txt,text/plain" onchange="handleTxtUpload(event)" style="margin-bottom: 8px; padding: 7px; font-size: 12px; color: #bbb;">
                <textarea id="messages" oninput="updateMessageCount()" placeholder="Merhaba 1&#10;Merhaba 2&#10;Merhaba 3"></textarea>
            </div>

            <div class="row">
                <button id="btnStart" class="btn-start" type="button" onclick="startSendingAction()">Başlat</button>
                <button id="btnStop" class="btn-stop" type="button" onclick="stopSendingAction()">Durdur</button>
            </div>

            <button id="btnLogout" class="btn-logout" type="button" onclick="logoutAction()">Oturumu Kapat ve Sil</button>
        </div>

        <div class="status-box" id="statusLog">Sistem hazır.</div>
    </div>

    <script>
        function log(msg) {
            document.getElementById('statusLog').innerText = msg;
        }

        function getParsedMessages() {
            var raw = document.getElementById('messages').value;
            var lines = raw.split(String.fromCharCode(10));
            var result = [];
            for (var i = 0; i < lines.length; i++) {
                var clean = lines[i].replace(/\r/g, '').trim();
                if (clean.length > 0) {
                    result.push(clean);
                }
            }
            return result;
        }

        function updateMessageCount() {
            var count = getParsedMessages().length;
            document.getElementById('msgCount').innerText = count + ' mesaj';
        }

        function handleTxtUpload(event) {
            var file = event.target.files[0];
            if (!file) return;
            var reader = new FileReader();
            reader.onload = function(e) {
                var content = e.target.result || '';
                var rawLines = content.split(String.fromCharCode(10));
                var cleanLines = [];
                for (var i = 0; i < rawLines.length; i++) {
                    var line = rawLines[i].replace(/\r/g, '').trim();
                    if (line.length > 0) cleanLines.push(line);
                }
                document.getElementById('messages').value = cleanLines.join(String.fromCharCode(10));
                updateMessageCount();
                log('"' + file.name + '" dosyasından ' + cleanLines.length + ' adet mesaj çekildi.');
            };
            reader.readAsText(file, 'utf-8');
        }

        async function checkStatus() {
            try {
                var res = await fetch('/api/status');
                var data = await res.json();
                var badge = document.getElementById('connBadge');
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
            } catch (err) {}
        }

        async function sendCodeAction() {
            var btn = document.getElementById('btnSendCode');
            var phone = document.getElementById('phone').value.trim();
            if (!phone) {
                log('Lütfen telefon numarasını +90... şeklinde girin.');
                return;
            }
            btn.disabled = true;
            btn.innerText = 'Gönderiliyor...';
            log('Telegram sunucularına bağlanılıyor, kod isteniyor...');

            try {
                var res = await fetch('/api/send-code', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ phone: phone })
                });
                var data = await res.json();
                if (data.success) {
                    document.getElementById('stepPhone').classList.add('hidden');
                    document.getElementById('stepCode').classList.remove('hidden');
                    log('Doğrulama kodu Telegram hesabınıza (uygulama içi mesajlara) gönderildi.');
                } else {
                    log('Kod gönderme hatası: ' + (data.error || 'Bilinmeyen hata'));
                }
            } catch (e) {
                log('Bağlantı hatası: ' + e.message);
            } finally {
                btn.disabled = false;
                btn.innerText = 'Kod Gönder';
            }
        }

        async function verifyCodeAction() {
            var btn = document.getElementById('btnVerifyCode');
            var code = document.getElementById('code').value.trim();
            if (!code) {
                log('Lütfen gelen kodu girin.');
                return;
            }
            btn.disabled = true;
            btn.innerText = 'Doğrulanıyor...';
            log('Kod doğrulanıyor...');

            try {
                var res = await fetch('/api/verify-code', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ code: code })
                });
                var data = await res.json();
                if (data.need2FA) {
                    document.getElementById('stepCode').classList.add('hidden');
                    document.getElementById('step2FA').classList.remove('hidden');
                    log('Hesapta 2FA aktif. Lütfen 2 adımlı doğrulama şifrenizi girin.');
                } else if (data.success) {
                    log('Giriş başarılı, kalıcı oturum kaydedildi.');
                    checkStatus();
                } else {
                    log('Giriş hatası: ' + (data.error || 'Kod hatalı'));
                }
            } catch (e) {
                log('Bağlantı hatası: ' + e.message);
            } finally {
                btn.disabled = false;
                btn.innerText = 'Giriş Yap';
            }
        }

        async function verify2FAAction() {
            var btn = document.getElementById('btnVerify2FA');
            var password = document.getElementById('password').value;
            if (!password) {
                log('Lütfen 2FA şifrenizi girin.');
                return;
            }
            btn.disabled = true;
            btn.innerText = 'Kontrol ediliyor...';
            log('2FA şifresi doğrulanıyor...');

            try {
                var res = await fetch('/api/verify-2fa', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password: password })
                });
                var data = await res.json();
                if (data.success) {
                    log('2FA doğrulandı, kalıcı oturum kaydedildi.');
                    checkStatus();
                } else {
                    log('2FA hatası: ' + (data.error || 'Şifre yanlış'));
                }
            } catch (e) {
                log('Bağlantı hatası: ' + e.message);
            } finally {
                btn.disabled = false;
                btn.innerText = 'Şifreyi Onayla';
            }
        }

        async function startSendingAction() {
            var chatId = document.getElementById('chatId').value.trim();
            var interval = parseFloat(document.getElementById('interval').value);
            var messages = getParsedMessages();

            if (!chatId) return log('Chat ID veya @kullaniciadi boş olamaz.');
            if (messages.length === 0) return log('En az 1 satır mesaj yazmalı veya txt yüklemelisiniz.');
            if (!interval || interval < 0.5) return log('Geçerli bir hız (en az 0.5 saniye) girin.');

            var res = await fetch('/api/start', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ chatId: chatId, interval: interval, messages: messages })
            });
            var data = await res.json();
            if (data.success) {
                log('Sonsuz gönderim döngüsü başlatıldı (' + messages.length + ' mesaj).');
                checkStatus();
            } else {
                log('Hata: ' + data.error);
            }
        }

        async function stopSendingAction() {
            var res = await fetch('/api/stop', { method: 'POST' });
            var data = await res.json();
            if (data.success) {
                log('Gönderim durduruldu.');
                checkStatus();
            }
        }

        async function logoutAction() {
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
    console.log('[API] /api/send-code istegi alindi:', req.body);
    try {
        const rawPhone = (req.body.phone || '').replace(/\s+/g, '');
        if (!rawPhone) {
            return res.json({ success: false, error: 'Telefon numarası boş.' });
        }
        phoneNumber = rawPhone.startsWith('+') ? rawPhone : '+' + rawPhone;

        if (client) {
            try { await client.disconnect(); } catch (e) {}
        }

        client = new TelegramClient(new StringSession(''), API_ID, API_HASH, {
            connectionRetries: 5,
        });

        await client.connect();

        const result = await client.invoke(
            new Api.auth.SendCode({
                phoneNumber: phoneNumber,
                apiId: API_ID,
                apiHash: API_HASH,
                settings: new Api.CodeSettings({}),
            })
        );

        phoneCodeHash = result.phoneCodeHash;
        console.log('[TELEGRAM] Kod gonderildi:', phoneNumber);
        res.json({ success: true });
    } catch (e) {
        console.error('[TELEGRAM] SendCode Hatasi:', e);
        res.json({ success: false, error: e.errorMessage || e.message || String(e) });
    }
});

app.post('/api/verify-code', async (req, res) => {
    try {
        if (!client || !phoneCodeHash) {
            return res.json({ success: false, error: 'Önce kod göndermelisiniz.' });
        }
        const code = (req.body.code || '').replace(/\s+/g, '');
        await client.invoke(
            new Api.auth.SignIn({
                phoneNumber: phoneNumber,
                phoneCodeHash: phoneCodeHash,
                phoneCode: code,
            })
        );
        saveSession(client.session.save());
        res.json({ success: true });
    } catch (e) {
        console.error('[TELEGRAM] VerifyCode Hatasi:', e);
        const errMsg = e.errorMessage || e.message || '';
        if (errMsg.includes('SESSION_PASSWORD_NEEDED')) {
            return res.json({ success: false, need2FA: true });
        }
        res.json({ success: false, error: errMsg || String(e) });
    }
});

app.post('/api/verify-2fa', async (req, res) => {
    try {
        if (!client) {
            return res.json({ success: false, error: 'Aktif bağlantı bulunamadı, baştan deneyin.' });
        }
        const password = req.body.password || '';
        const passwordSrpResult = await client.invoke(new Api.account.GetPassword());
        const passwordSrpCheck = await computeCheck(passwordSrpResult, password);
        await client.invoke(
            new Api.auth.CheckPassword({
                password: passwordSrpCheck,
            })
        );
        saveSession(client.session.save());
        res.json({ success: true });
    } catch (e) {
        console.error('[TELEGRAM] 2FA Hatasi:', e);
        res.json({ success: false, error: e.errorMessage || e.message || String(e) });
    }
});

app.post('/api/start', async (req, res) => {
    if (!client) return res.json({ success: false, error: 'Oturum açık değil.' });
    if (isSending) return res.json({ success: false, error: 'Zaten gönderim yapılıyor.' });

    const { chatId, interval, messages } = req.body;
    isSending = true;
    messageIndex = 0;

    let target = chatId;
    if (/^-?\d+$/.test(chatId)) {
        target = BigInt(chatId);
    }

    const delayMs = Math.max(500, Number(interval) * 1000);

    (async () => {
        let resolvedEntity = target;
        try {
            resolvedEntity = await client.getInputEntity(target);
        } catch (e) {
            try {
                await client.getDialogs({ limit: 50 });
                resolvedEntity = await client.getInputEntity(target);
            } catch (err2) {
                lastLog = `[${new Date().toLocaleTimeString()}] Hedef bulunamadı: ${err2.message}`;
            }
        }

        while (isSending) {
            const msg = messages[messageIndex % messages.length];
            try {
                await client.sendMessage(resolvedEntity, { message: msg });
                lastLog = `[${new Date().toLocaleTimeString()}] Döngü #${Math.floor(messageIndex / messages.length) + 1} | Mesaj ${(messageIndex % messages.length) + 1}/${messages.length}: ${msg}`;
            } catch (err) {
                lastLog = `[${new Date().toLocaleTimeString()}] Gönderim Hatası: ${err.errorMessage || err.message}`;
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
