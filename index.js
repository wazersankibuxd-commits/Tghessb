const express = require('express');
const fs = require('fs');
const path = require('path');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { computeCheck } = require('telegram/Password');

const app = express();
app.use(express.json({ limit: '5mb' }));

// Telegram resmi masaustu istemci bilgileri (Tum hesaplarda gecerli)
const API_ID = 2040;
const API_HASH = 'b18441a1ff607e10a989891a5462e627';
const SESSION_FILE = path.join(__dirname, 'session.txt');

let client = null;
let phoneNumber = '';
let phoneCodeHash = '';
let isSending = false;
let stopSignal = false;
let sleepTimer = null;
let sleepResolve = null;
let messageIndex = 0;
let cycleCount = 1;
let lastLog = 'Sistem hazir.';

function sleep(ms) {
    return new Promise((resolve) => {
        sleepResolve = resolve;
        sleepTimer = setTimeout(() => {
            sleepTimer = null;
            sleepResolve = null;
            resolve();
        }, ms);
    });
}

function cancelSleep() {
    if (sleepTimer) {
        clearTimeout(sleepTimer);
        sleepTimer = null;
    }
    if (sleepResolve) {
        const fn = sleepResolve;
        sleepResolve = null;
        fn();
    }
}

function readSession() {
    try {
        if (fs.existsSync(SESSION_FILE)) {
            return fs.readFileSync(SESSION_FILE, 'utf8').trim();
        }
    } catch (e) {}
    return '';
}

function writeSession(str) {
    fs.writeFileSync(SESSION_FILE, str, 'utf8');
}

async function restoreSession() {
    const saved = readSession();
    if (!saved) return;
    try {
        const c = new TelegramClient(new StringSession(saved), API_ID, API_HASH, {
            connectionRetries: 5,
        });
        await c.connect();
        const ok = await c.checkAuthorization();
        if (ok) {
            client = c;
            const me = await client.getMe();
            lastLog = 'Kalici oturum yuklendi: ' + (me.firstName || me.username || me.id);
            console.log(lastLog);
        } else {
            await c.disconnect();
            if (fs.existsSync(SESSION_FILE)) fs.unlinkSync(SESSION_FILE);
        }
    } catch (err) {
        console.error('Oturum geri yuklenemedi:', err.message);
    }
}

// ============================================================================
// ARAYUZ (SADE SIYAH TASARIM - ZERO INLINE JS - KUSURSUZ EVENT AKISI)
// ============================================================================
const HTML_PAGE = [
'<!DOCTYPE html>',
'<html lang="tr">',
'<head>',
'<meta charset="UTF-8">',
'<meta name="viewport" content="width=device-width, initial-scale=1.0">',
'<title>Telegram Panel</title>',
'<style>',
'* { box-sizing: border-box; margin: 0; padding: 0; font-family: system-ui, -apple-system, sans-serif; }',
'body { background: #000000; color: #f0f0f0; display: flex; justify-content: center; padding: 20px; }',
'.box { width: 100%; max-width: 500px; background: #0a0a0a; border: 1px solid #1f1f1f; border-radius: 10px; padding: 22px; }',
'.top { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #1f1f1f; padding-bottom: 12px; margin-bottom: 18px; }',
'.top h1 { font-size: 17px; font-weight: 600; color: #ffffff; }',
'.pill { font-size: 12px; padding: 4px 10px; border-radius: 99px; background: #181818; color: #888; border: 1px solid #2a2a2a; }',
'.pill.on { background: #092416; color: #22c55e; border-color: #154c2e; }',
'.field { margin-bottom: 14px; }',
'.field label { display: block; font-size: 12px; color: #9ca3af; margin-bottom: 6px; }',
'.label-row { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; }',
'.label-row label { margin-bottom: 0; }',
'.count-tag { font-size: 12px; color: #22c55e; font-weight: 600; }',
'input, textarea { width: 100%; background: #121212; border: 1px solid #262626; color: #ffffff; padding: 11px 12px; border-radius: 6px; font-size: 14px; outline: none; }',
'input:focus, textarea:focus { border-color: #4b5563; }',
'textarea { min-height: 150px; resize: vertical; font-family: monospace; line-height: 1.5; }',
'input[type="file"] { padding: 8px; font-size: 12px; color: #9ca3af; margin-bottom: 8px; cursor: pointer; }',
'.grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }',
'button { width: 100%; padding: 12px; border: none; border-radius: 6px; font-size: 14px; font-weight: 600; cursor: pointer; }',
'button:disabled { opacity: 0.5; cursor: wait; }',
'.btn-dark { background: #222222; color: #ffffff; border: 1px solid #333333; }',
'.btn-dark:hover:not(:disabled) { background: #2c2c2c; }',
'.btn-green { background: #16a34a; color: #ffffff; }',
'.btn-green:hover:not(:disabled) { background: #15803d; }',
'.btn-red { background: #dc2626; color: #ffffff; }',
'.btn-red:hover:not(:disabled) { background: #b91c1c; }',
'.btn-exit { background: transparent; color: #6b7280; border: 1px solid #1f1f1f; margin-top: 14px; padding: 8px; font-size: 12px; }',
'.btn-exit:hover { color: #ef4444; border-color: #7f1d1d; }',
'.hide { display: none !important; }',
'.log { margin-top: 16px; background: #111111; border: 1px solid #1f1f1f; border-radius: 6px; padding: 11px; font-size: 13px; color: #d1d5db; line-height: 1.4; word-break: break-word; }',
'</style>',
'</head>',
'<body>',
'<div class="box">',
'  <div class="top">',
'    <h1>Telegram Panel</h1>',
'    <span id="badge" class="pill">Bagli Degil</span>',
'  </div>',
'',
'  <div id="viewLogin">',
'    <div id="step1">',
'      <div class="field">',
'        <label>Telefon Numarasi (Ulke kodu ile: +905551234567)</label>',
'        <input type="tel" id="inpPhone" placeholder="+905xxxxxxxxx" autocomplete="off">',
'      </div>',
'      <button type="button" id="btnCode" class="btn-dark">Kod Gonder</button>',
'    </div>',
'',
'    <div id="step2" class="hide">',
'      <div class="field">',
'        <label>Telegram Uygulamasina Gelen Kod</label>',
'        <input type="text" id="inpCode" placeholder="12345" autocomplete="off">',
'      </div>',
'      <button type="button" id="btnVerify" class="btn-dark">Giris Yap</button>',
'    </div>',
'',
'    <div id="step3" class="hide">',
'      <div class="field">',
'        <label>2FA Iki Adimli Dogrulama Sifresi</label>',
'        <input type="password" id="inpPass" placeholder="Bulut sifreniz">',
'      </div>',
'      <button type="button" id="btn2FA" class="btn-dark">2FA Onayla</button>',
'    </div>',
'  </div>',
'',
'  <div id="viewPanel" class="hide">',
'    <div class="grid2">',
'      <div class="field">',
'        <label>Chat ID veya @kullaniciadi</label>',
'        <input type="text" id="inpChat" placeholder="-1001234567890">',
'      </div>',
'      <div class="field">',
'        <label>Hiz (Saniye)</label>',
'        <input type="number" id="inpSpeed" value="3" min="0.5" step="0.5">',
'      </div>',
'    </div>',
'',
'    <div class="field">',
'      <div class="label-row">',
'        <label>Mesaj Tablosu (Her satir 1 mesaj)</label>',
'        <span id="txtCount" class="count-tag">0 mesaj</span>',
'      </div>',
'      <input type="file" id="inpFile" accept=".txt,text/plain">',
'      <textarea id="inpMsgs" placeholder="Mesaj 1&#10;Mesaj 2&#10;Mesaj 3"></textarea>',
'    </div>',
'',
'    <div class="grid2">',
'      <button type="button" id="btnStart" class="btn-green">Baslat</button>',
'      <button type="button" id="btnStop" class="btn-red">Durdur</button>',
'    </div>',
'',
'    <button type="button" id="btnLogout" class="btn-exit">Oturumu Kapat ve Sil</button>',
'  </div>',
'',
'  <div id="logBox" class="log">Sistem hazir.</div>',
'</div>',
'',
'<script>',
'(function() {',
'  var logBox = document.getElementById("logBox");',
'  var badge = document.getElementById("badge");',
'  var viewLogin = document.getElementById("viewLogin");',
'  var viewPanel = document.getElementById("viewPanel");',
'  var step1 = document.getElementById("step1");',
'  var step2 = document.getElementById("step2");',
'  var step3 = document.getElementById("step3");',
'  var inpPhone = document.getElementById("inpPhone");',
'  var inpCode = document.getElementById("inpCode");',
'  var inpPass = document.getElementById("inpPass");',
'  var inpChat = document.getElementById("inpChat");',
'  var inpSpeed = document.getElementById("inpSpeed");',
'  var inpFile = document.getElementById("inpFile");',
'  var inpMsgs = document.getElementById("inpMsgs");',
'  var txtCount = document.getElementById("txtCount");',
'  var btnCode = document.getElementById("btnCode");',
'  var btnVerify = document.getElementById("btnVerify");',
'  var btn2FA = document.getElementById("btn2FA");',
'  var btnStart = document.getElementById("btnStart");',
'  var btnStop = document.getElementById("btnStop");',
'  var btnLogout = document.getElementById("btnLogout");',
'',
'  function setLog(text) {',
'    logBox.textContent = text;',
'  }',
'',
'  function parseLines(rawText) {',
'    var arr = rawText.split(String.fromCharCode(10));',
'    var out = [];',
'    for (var i = 0; i < arr.length; i++) {',
'      var s = arr[i].split(String.fromCharCode(13)).join("").trim();',
'      if (s.length > 0) out.push(s);',
'    }',
'    return out;',
'  }',
'',
'  function refreshCount() {',
'    var list = parseLines(inpMsgs.value);',
'    txtCount.textContent = list.length + " mesaj";',
'    return list;',
'  }',
'',
'  inpMsgs.addEventListener("input", refreshCount);',
'',
'  inpFile.addEventListener("change", function(ev) {',
'    var file = ev.target.files && ev.target.files[0];',
'    if (!file) return;',
'    var reader = new FileReader();',
'    reader.onload = function(e) {',
'      var list = parseLines(String(e.target.result || ""));',
'      inpMsgs.value = list.join(String.fromCharCode(10));',
'      refreshCount();',
'      setLog(file.name + " dosyasindan " + list.length + " adet mesaj cekildi.");',
'    };',
'    reader.readAsText(file, "utf-8");',
'  });',
'',
'  function postJSON(url, payload) {',
'    return fetch(url, {',
'      method: "POST",',
'      headers: { "Content-Type": "application/json" },',
'      body: JSON.stringify(payload || {})',
'    }).then(function(r) { return r.json(); });',
'  }',
'',
'  function syncState() {',
'    fetch("/api/status").then(function(r) { return r.json(); }).then(function(d) {',
'      if (d.authorized) {',
'        viewLogin.classList.add("hide");',
'        viewPanel.classList.remove("hide");',
'        badge.textContent = d.isSending ? "Gonderiliyor..." : "Aktif (" + d.user + ")";',
'        badge.classList.add("on");',
'        if (d.lastLog) setLog(d.lastLog);',
'      } else {',
'        viewLogin.classList.remove("hide");',
'        viewPanel.classList.add("hide");',
'        badge.textContent = "Bagli Degil";',
'        badge.classList.remove("on");',
'      }',
'    }).catch(function() {});',
'  }',
'',
'  btnCode.addEventListener("click", function() {',
'    var phone = inpPhone.value.trim();',
'    if (!phone) { setLog("Telefon numarasi girin."); return; }',
'    btnCode.disabled = true;',
'    btnCode.textContent = "Gonderiliyor...";',
'    setLog("Telegram sunucusuna baglaniliyor...");',
'    postJSON("/api/send-code", { phone: phone }).then(function(res) {',
'      if (res.success) {',
'        step1.classList.add("hide");',
'        step2.classList.remove("hide");',
'        setLog("Kod Telegram uygulamaniza gonderildi.");',
'      } else {',
'        setLog("Hata: " + res.error);',
'      }',
'    }).catch(function(err) {',
'      setLog("Ag hatasi: " + err.message);',
'    }).finally(function() {',
'      btnCode.disabled = false;',
'      btnCode.textContent = "Kod Gonder";',
'    });',
'  });',
'',
'  btnVerify.addEventListener("click", function() {',
'    var code = inpCode.value.trim();',
'    if (!code) { setLog("Dogrulama kodunu girin."); return; }',
'    btnVerify.disabled = true;',
'    btnVerify.textContent = "Kontrol ediliyor...";',
'    setLog("Kod dogrulaniyor...");',
'    postJSON("/api/verify-code", { code: code }).then(function(res) {',
'      if (res.need2FA) {',
'        step2.classList.add("hide");',
'        step3.classList.remove("hide");',
'        setLog("2FA sifresi gerekli. Lutfen sifrenizi girin.");',
'      } else if (res.success) {',
'        setLog("Giris basarili, kalici oturum acildi.");',
'        syncState();',
'      } else {',
'        setLog("Hata: " + res.error);',
'      }',
'    }).catch(function(err) {',
'      setLog("Ag hatasi: " + err.message);',
'    }).finally(function() {',
'      btnVerify.disabled = false;',
'      btnVerify.textContent = "Giris Yap";',
'    });',
'  });',
'',
'  btn2FA.addEventListener("click", function() {',
'    var password = inpPass.value;',
'    if (!password) { setLog("2FA sifresini girin."); return; }',
'    btn2FA.disabled = true;',
'    btn2FA.textContent = "Dogrulaniyor...";',
'    postJSON("/api/verify-2fa", { password: password }).then(function(res) {',
'      if (res.success) {',
'        setLog("2FA onaylandi, kalici oturum kaydedildi.");',
'        syncState();',
'      } else {',
'        setLog("Hata: " + res.error);',
'      }',
'    }).catch(function(err) {',
'      setLog("Ag hatasi: " + err.message);',
'    }).finally(function() {',
'      btn2FA.disabled = false;',
'      btn2FA.textContent = "2FA Onayla";',
'    });',
'  });',
'',
'  btnStart.addEventListener("click", function() {',
'    var chatId = inpChat.value.trim();',
'    var interval = parseFloat(inpSpeed.value);',
'    var messages = refreshCount();',
'    if (!chatId) { setLog("Chat ID girin."); return; }',
'    if (messages.length === 0) { setLog("En az 1 mesaj girin veya txt yukleyin."); return; }',
'    if (!interval || interval < 0.5) { setLog("Hiz en az 0.5 saniye olmali."); return; }',
'    postJSON("/api/start", { chatId: chatId, interval: interval, messages: messages }).then(function(res) {',
'      if (res.success) {',
'        setLog("Sonsuz dongu baslatildi (" + messages.length + " mesaj).");',
'        syncState();',
'      } else {',
'        setLog("Hata: " + res.error);',
'      }',
'    });',
'  });',
'',
'  btnStop.addEventListener("click", function() {',
'    postJSON("/api/stop", {}).then(function(res) {',
'      if (res.success) {',
'        setLog("Durduruldu.");',
'        syncState();',
'      }',
'    });',
'  });',
'',
'  btnLogout.addEventListener("click", function() {',
'    postJSON("/api/logout", {}).then(function() {',
'      window.location.reload();',
'    });',
'  });',
'',
'  syncState();',
'  setInterval(syncState, 2500);',
'})();',
'</script>',
'</body>',
'</html>'
].join('\n');

// ============================================================================
// BACKEND API ENDPOINTS
// ============================================================================
app.get('/', (req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(HTML_PAGE);
});

app.get('/api/status', async (req, res) => {
    try {
        if (client) {
            const auth = await client.checkAuthorization();
            if (auth) {
                const me = await client.getMe();
                return res.json({
                    authorized: true,
                    user: me.firstName || me.username || String(me.id),
                    isSending,
                    lastLog
                });
            }
        }
    } catch (e) {}
    res.json({ authorized: false });
});

app.post('/api/send-code', async (req, res) => {
    console.log('[ISTEK] /api/send-code:', req.body);
    try {
        const cleanPhone = String(req.body.phone || '').split(' ').join('').trim();
        if (!cleanPhone) {
            return res.json({ success: false, error: 'Telefon numarasi bos.' });
        }
        phoneNumber = cleanPhone.startsWith('+') ? cleanPhone : '+' + cleanPhone;

        if (client) {
            try { await client.disconnect(); } catch (e) {}
            client = null;
        }

        const newClient = new TelegramClient(new StringSession(''), API_ID, API_HASH, {
            connectionRetries: 5,
        });

        await newClient.connect();

        const sendResult = await newClient.invoke(
            new Api.auth.SendCode({
                phoneNumber: phoneNumber,
                apiId: API_ID,
                apiHash: API_HASH,
                settings: new Api.CodeSettings({}),
            })
        );

        client = newClient;
        phoneCodeHash = sendResult.phoneCodeHash;
        lastLog = 'Dogrulama kodu gonderildi: ' + phoneNumber;
        console.log('[BASARILI]', lastLog);
        res.json({ success: true });
    } catch (err) {
        const msg = err.errorMessage || err.message || String(err);
        console.error('[HATA] send-code:', msg);
        res.json({ success: false, error: msg });
    }
});

app.post('/api/verify-code', async (req, res) => {
    console.log('[ISTEK] /api/verify-code');
    try {
        if (!client || !phoneCodeHash) {
            return res.json({ success: false, error: 'Once telefon numarasi ile kod gonderin.' });
        }
        const code = String(req.body.code || '').split(' ').join('').trim();
        if (!code) {
            return res.json({ success: false, error: 'Kod bos olamaz.' });
        }

        await client.invoke(
            new Api.auth.SignIn({
                phoneNumber: phoneNumber,
                phoneCodeHash: phoneCodeHash,
                phoneCode: code,
            })
        );

        writeSession(client.session.save());
        lastLog = 'Giris yapildi ve kalici oturum kaydedildi.';
        console.log('[BASARILI]', lastLog);
        res.json({ success: true });
    } catch (err) {
        const msg = err.errorMessage || err.message || String(err);
        console.error('[HATA] verify-code:', msg);
        if (msg.indexOf('SESSION_PASSWORD_NEEDED') !== -1) {
            return res.json({ success: false, need2FA: true });
        }
        res.json({ success: false, error: msg });
    }
});

app.post('/api/verify-2fa', async (req, res) => {
    console.log('[ISTEK] /api/verify-2fa');
    try {
        if (!client) {
            return res.json({ success: false, error: 'Aktif baglanti yok, bastan deneyin.' });
        }
        const password = String(req.body.password || '');
        const srpInfo = await client.invoke(new Api.account.GetPassword());
        const srpCheck = await computeCheck(srpInfo, password);
        await client.invoke(
            new Api.auth.CheckPassword({
                password: srpCheck,
            })
        );

        writeSession(client.session.save());
        lastLog = '2FA onaylandi ve kalici oturum kaydedildi.';
        console.log('[BASARILI]', lastLog);
        res.json({ success: true });
    } catch (err) {
        const msg = err.errorMessage || err.message || String(err);
        console.error('[HATA] verify-2fa:', msg);
        res.json({ success: false, error: msg });
    }
});

app.post('/api/start', async (req, res) => {
    if (!client) return res.json({ success: false, error: 'Hesap bagli degil.' });
    if (isSending) return res.json({ success: false, error: 'Zaten gonderim aktif.' });

    const chatId = String(req.body.chatId || '').trim();
    const interval = Number(req.body.interval) || 3;
    const messages = Array.isArray(req.body.messages) ? req.body.messages : [];

    if (!chatId || messages.length === 0) {
        return res.json({ success: false, error: 'Chat ID ve mesaj listesi gerekli.' });
    }

    isSending = true;
    stopSignal = false;
    messageIndex = 0;
    cycleCount = 1;

    const delayMs = Math.max(500, interval * 1000);
    const isNumeric = /^-?\d+$/.test(chatId);
    const rawTarget = isNumeric ? BigInt(chatId) : chatId;

    (async () => {
        let entity = rawTarget;
        try {
            entity = await client.getInputEntity(rawTarget);
        } catch (e) {
            try {
                await client.getDialogs({ limit: 100 });
                entity = await client.getInputEntity(rawTarget);
            } catch (e2) {
                lastLog = 'Hedef sohbet cozulemedi: ' + (e2.errorMessage || e2.message);
            }
        }

        while (!stopSignal) {
            const idx = messageIndex % messages.length;
            if (messageIndex > 0 && idx === 0) {
                cycleCount++;
            }
            const textToSend = messages[idx];

            try {
                await client.sendMessage(entity, { message: textToSend });
                lastLog = '[' + new Date().toLocaleTimeString() + '] Tur #' + cycleCount + ' | Satir ' + (idx + 1) + '/' + messages.length + ' gonderildi: ' + textToSend;
                console.log(lastLog);
            } catch (sendErr) {
                lastLog = '[' + new Date().toLocaleTimeString() + '] Mesaj hatasi: ' + (sendErr.errorMessage || sendErr.message);
                console.error(lastLog);
            }

            messageIndex++;
            if (stopSignal) break;
            await sleep(delayMs);
        }

        isSending = false;
    })();

    res.json({ success: true });
});

app.post('/api/stop', (req, res) => {
    stopSignal = true;
    isSending = false;
    cancelSleep();
    lastLog = '[' + new Date().toLocaleTimeString() + '] Kullanici tarafindan durduruldu.';
    res.json({ success: true });
});

app.post('/api/logout', async (req, res) => {
    stopSignal = true;
    isSending = false;
    cancelSleep();
    if (client) {
        try { await client.disconnect(); } catch (e) {}
        client = null;
    }
    if (fs.existsSync(SESSION_FILE)) {
        fs.unlinkSync(SESSION_FILE);
    }
    lastLog = 'Oturum silindi.';
    res.json({ success: true });
});

const PORT = process.env.PORT || 3000;
restoreSession().then(() => {
    app.listen(PORT, '0.0.0.0', () => {
        console.log('Sunucu calisiyor: http://localhost:' + PORT);
    });
});
