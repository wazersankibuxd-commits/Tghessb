const express = require('express');
const {
  Client,
  GatewayIntentBits,
  ChannelType,
  Partials
} = require('discord.js');
const {
  joinVoiceChannel,
  getVoiceConnection,
  VoiceConnectionStatus
} = require('@discordjs/voice');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json({ limit: '2mb' }));

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data.json');

const DEFAULT = {
  tokens: {},
  bots: {},
  logs: [],
  botStates: {}
};

function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      for (const k of Object.keys(DEFAULT)) if (!(k in d)) d[k] = JSON.parse(JSON.stringify(DEFAULT[k]));
      return d;
    }
  } catch (e) { console.error('data.json okunamadi:', e.message); }
  return JSON.parse(JSON.stringify(DEFAULT));
}

function saveData() {
  try {
    data.logs = globalLogs.slice(0, 500);
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
  } catch (e) { console.error('Kayit hatasi:', e.message); }
}

let data = loadData();
let globalLogs = data.logs || [];
if (!data.botStates) data.botStates = {};

function addLog(msg, type = 'info') {
  const entry = { msg: String(msg), type, time: new Date().toLocaleTimeString('tr-TR') };
  globalLogs.unshift(entry);
  if (globalLogs.length > 500) globalLogs.length = 500;
  saveData();
  console.log(`[${type.toUpperCase()}] ${msg}`);
}

const active = {};

function clientOptions() {
  // Kullanici hesabi (self) icin intentler
  return {
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages
    ],
    partials: [Partials.Channel, Partials.Message],
    // Kullanici tokeni ile login uyarisini bastirma (discord.js)
    rest: { timeout: 30000 }
  };
}

async function connectToken(tokenId) {
  const info = data.tokens[tokenId];
  if (!info || !info.token) return false;
  if (active[tokenId]?.ready) return true;

  try {
    if (active[tokenId]?.client) {
      try { await active[tokenId].client.destroy(); } catch (_) {}
      delete active[tokenId];
    }

    const raw = String(info.token).trim().replace(/^["']|["']$/g, '');
    const client = new Client(clientOptions());
    active[tokenId] = { client, ready: false, user: null, guilds: [] };

    // Kullanici tokeni ile giris
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Baglanti zaman asimi (45s)')), 45000);

      client.once('clientReady', () => { clearTimeout(t); resolve(); });
      // discord.js v14 bazen 'ready' kullanir
      client.once('ready', () => { clearTimeout(t); resolve(); });

      client.once('error', (e) => { clearTimeout(t); reject(e); });

      client.login(raw).catch((e) => {
        clearTimeout(t);
        let msg = e.message || String(e);
        if (/TOKEN_INVALID|An invalid token|401/i.test(msg)) {
          msg = 'Token gecersiz. Hesap tokeni oldugundan emin ol (bot tokeni degil).';
        }
        reject(new Error(msg));
      });
    });

    if (!client.user) throw new Error('Giris basarisiz: kullanici bilgisi yok');

    active[tokenId].ready = true;
    active[tokenId].user = {
      id: client.user.id,
      tag: client.user.tag,
      username: client.user.username,
      bot: !!client.user.bot
    };
    data.tokens[tokenId].name = client.user.username;
    data.tokens[tokenId].botId = client.user.id;
    data.tokens[tokenId].isBot = !!client.user.bot;
    await refreshGuilds(tokenId);
    saveData();
    addLog(`Baglandi: ${client.user.tag}${client.user.bot ? ' (BOT)' : ' (HESAP)'}`, 'success');
    return true;
  } catch (e) {
    if (active[tokenId]?.client) {
      try { await active[tokenId].client.destroy(); } catch (_) {}
      delete active[tokenId];
    }
    addLog(`Token hata [${tokenId}]: ${e.message}`, 'error');
    return false;
  }
}

async function refreshGuilds(tokenId) {
  const a = active[tokenId];
  if (!a?.ready) return [];
  const guilds = [];
  // Cache dolu olmayabilir — fetch dene
  try {
    await a.client.guilds.fetch();
  } catch (_) {}

  for (const [, g] of a.client.guilds.cache) {
    const textChannels = [];
    const voiceChannels = [];
    try {
      await g.channels.fetch().catch(() => {});
    } catch (_) {}
    for (const [, ch] of g.channels.cache) {
      if (ch.type === ChannelType.GuildText || ch.type === ChannelType.GuildAnnouncement) {
        textChannels.push({ id: ch.id, name: ch.name });
      }
      if (ch.type === ChannelType.GuildVoice || ch.type === ChannelType.GuildStageVoice) {
        voiceChannels.push({ id: ch.id, name: ch.name });
      }
    }
    textChannels.sort((x, y) => x.name.localeCompare(y.name, 'tr'));
    voiceChannels.sort((x, y) => x.name.localeCompare(y.name, 'tr'));
    guilds.push({ id: g.id, name: g.name, textChannels, voiceChannels });
  }
  guilds.sort((x, y) => x.name.localeCompare(y.name, 'tr'));
  a.guilds = guilds;
  return guilds;
}

async function disconnectToken(tokenId) {
  for (const [name, bot] of Object.entries(data.bots)) {
    if (bot.tokenId === tokenId) {
      bot.running = false;
      if (data.botStates[name]) data.botStates[name].running = false;
    }
  }
  const a = active[tokenId];
  if (a?.client) {
    try { await a.client.destroy(); } catch (_) {}
  }
  delete active[tokenId];
}

async function autoConnectAll() {
  for (const id of Object.keys(data.tokens)) {
    await connectToken(id);
  }
  for (const [name, bot] of Object.entries(data.bots)) {
    if (bot.running) {
      data.botStates[name] = { running: true };
      startBotLoop(name);
      addLog(`Otomatik baslatildi: ${name}`, 'success');
    }
  }
}

function joinVoice(tokenId, guildId, channelId) {
  const a = active[tokenId];
  if (!a?.ready) throw new Error('Hesap bagli degil');
  const guild = a.client.guilds.cache.get(guildId);
  if (!guild) throw new Error('Sunucu bulunamadi (hesap bu sunucuda mi?)');
  const channel = guild.channels.cache.get(channelId);
  if (!channel || (channel.type !== ChannelType.GuildVoice && channel.type !== ChannelType.GuildStageVoice)) {
    throw new Error('Ses kanali bulunamadi');
  }
  const existing = getVoiceConnection(guildId);
  if (existing) existing.destroy();

  return joinVoiceChannel({
    channelId: channel.id,
    guildId: guild.id,
    adapterCreator: guild.voiceAdapterCreator,
    selfDeaf: false,
    selfMute: false
  });
}

function leaveVoice(guildId) {
  const conn = getVoiceConnection(guildId);
  if (conn) {
    try { conn.destroy(); } catch (_) {}
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startBotLoop(botName) {
  if (!data.botStates[botName]) data.botStates[botName] = { running: true };
  const state = data.botStates[botName];
  state.running = true;

  while (state.running) {
    const bot = data.bots[botName];
    if (!bot || !bot.messages?.length || !bot.channelId || !bot.tokenId) {
      await sleep(2000);
      continue;
    }

    const a = active[bot.tokenId];
    if (!a?.ready) {
      addLog(`[${botName}] Hesap bagli degil`, 'error');
      await sleep(5000);
      continue;
    }

    if (bot.voiceChannelId && bot.guildId) {
      try {
        const conn = getVoiceConnection(bot.guildId);
        if (!conn || conn.state.status === VoiceConnectionStatus.Destroyed) {
          joinVoice(bot.tokenId, bot.guildId, bot.voiceChannelId);
          addLog(`[${botName}] Ses kanalina girildi`, 'info');
          await sleep(800);
        }
      } catch (e) {
        addLog(`Ses hatasi [${botName}]: ${e.message}`, 'warn');
      }
    }

    bot.stats = bot.stats || { sent: 0, errors: 0, loops: 0 };
    bot.stats.loops++;

    for (let i = 0; i < bot.messages.length; i++) {
      if (!state.running) break;
      const text = bot.messages[i];
      if (!text?.trim()) continue;

      try {
        const channel = await a.client.channels.fetch(bot.channelId).catch(() => null);
        if (!channel || !channel.isTextBased()) {
          addLog(`[${botName}] Metin kanali yok`, 'error');
          bot.stats.errors++;
          break;
        }

        const typingMs = Math.max(0, Number(bot.typingDelay) || 0);
        if (typingMs > 0) {
          try { await channel.sendTyping(); } catch (_) {}
          await sleep(typingMs);
        }
        if (!state.running) break;

        await channel.send({ content: text.slice(0, 2000) });
        bot.stats.sent++;
        addLog(`[${botName}] ${text.substring(0, 50)}`, 'success');
        saveData();
      } catch (e) {
        bot.stats.errors++;
        addLog(`[${botName}] ${e.message.substring(0, 80)}`, 'error');
        if (/rate limit|429/i.test(e.message)) await sleep(5000);
      }

      const delay = Math.max(200, Number(bot.delay) || 1000);
      if (state.running) await sleep(delay);
    }
  }

  const bot = data.bots[botName];
  if (bot?.guildId) {
    try { leaveVoice(bot.guildId); } catch (_) {}
    addLog(`[${botName}] Ses kanalindan cikildi`, 'info');
  }
}

app.get('/api/status', (_req, res) => {
  const tokens = {};
  for (const [id, t] of Object.entries(data.tokens)) {
    const a = active[id];
    tokens[id] = {
      id,
      name: a?.user?.username || t.name || 'Hesap',
      tag: a?.user?.tag || t.name || '',
      botId: a?.user?.id || t.botId || null,
      connected: !!(a?.ready),
      isBot: a?.user?.bot ?? t.isBot ?? false
    };
  }

  const bots = {};
  for (const [name, bot] of Object.entries(data.bots)) {
    bots[name] = {
      name,
      tokenId: bot.tokenId,
      guildId: bot.guildId || null,
      channelId: bot.channelId || null,
      voiceChannelId: bot.voiceChannelId || null,
      messagesCount: (bot.messages || []).length,
      delay: bot.delay || 1000,
      typingDelay: bot.typingDelay || 1500,
      running: !!(data.botStates[name]?.running),
      stats: bot.stats || { sent: 0, errors: 0, loops: 0 }
    };
  }

  res.json({ tokens, bots, logs: globalLogs.slice(0, 100) });
});

app.get('/api/guilds/:tokenId', async (req, res) => {
  const { tokenId } = req.params;
  if (!active[tokenId]?.ready) return res.json({ ok: false, error: 'Hesap bagli degil', guilds: [] });
  try {
    const guilds = await refreshGuilds(tokenId);
    res.json({ ok: true, guilds });
  } catch (e) {
    res.json({ ok: false, error: e.message, guilds: [] });
  }
});

app.post('/api/token/add', async (req, res) => {
  try {
    let { token } = req.body || {};
    if (!token || typeof token !== 'string') return res.json({ ok: false, error: 'Hesap tokeni gerekli' });
    token = token.trim().replace(/^["']|["']$/g, '');
    if (token.length < 50) return res.json({ ok: false, error: 'Token cok kisa — tam hesap tokenini yapistir' });

    // Ayni token tekrar eklenmesin
    for (const [id, t] of Object.entries(data.tokens)) {
      if (t.token === token) {
        const ok = await connectToken(id);
        if (ok) return res.json({ ok: true, tokenId: id, name: active[id]?.user?.username || t.name });
        return res.json({ ok: false, error: 'Mevcut token yeniden baglanamadi' });
      }
    }

    const tokenId = 'acc_' + Date.now();
    data.tokens[tokenId] = { token, name: 'Baglaniyor...', botId: null };
    saveData();

    const ok = await connectToken(tokenId);
    if (!ok) {
      delete data.tokens[tokenId];
      saveData();
      return res.json({
        ok: false,
        error: 'Token gecersiz veya baglanti kurulamadi. Hesap tokeni kullandigindan emin ol (bot tokeni degil). Token sifirlanmis olabilir.'
      });
    }
    res.json({
      ok: true,
      tokenId,
      name: active[tokenId]?.user?.username || data.tokens[tokenId].name
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/token/remove', async (req, res) => {
  try {
    const { tokenId } = req.body || {};
    if (!tokenId || !data.tokens[tokenId]) return res.json({ ok: false, error: 'Hesap bulunamadi' });

    for (const [name, bot] of Object.entries(data.bots)) {
      if (bot.tokenId === tokenId) {
        if (data.botStates[name]) data.botStates[name].running = false;
        bot.running = false;
        if (bot.guildId) leaveVoice(bot.guildId);
        delete data.bots[name];
        delete data.botStates[name];
      }
    }
    await disconnectToken(tokenId);
    delete data.tokens[tokenId];
    saveData();
    addLog(`Hesap silindi: ${tokenId}`, 'warn');
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/bot/add', (req, res) => {
  try {
    const body = req.body || {};
    const { name, tokenId, guildId, channelId, voiceChannelId, delay, typingDelay } = body;
    let messages = body.messages;
    if (typeof messages === 'string') {
      messages = messages.split(/\r?\n/).map((m) => m.trim()).filter(Boolean);
    }
    if (!Array.isArray(messages)) messages = [];
    messages = messages.map((m) => String(m).trim()).filter(Boolean);

    if (!name) return res.json({ ok: false, error: 'Gorev adi gerekli' });
    if (data.bots[name]) return res.json({ ok: false, error: 'Bu isimde gorev zaten var' });
    if (!tokenId || !data.tokens[tokenId]) return res.json({ ok: false, error: 'Hesap secin' });
    if (!active[tokenId]?.ready) return res.json({ ok: false, error: 'Secilen hesap bagli degil' });
    if (!guildId) return res.json({ ok: false, error: 'Sunucu secin' });
    if (!channelId) return res.json({ ok: false, error: 'Metin kanali secin' });
    if (!messages.length) return res.json({ ok: false, error: 'En az 1 mesaj girin' });

    data.bots[name] = {
      name,
      tokenId,
      guildId,
      channelId,
      voiceChannelId: voiceChannelId || null,
      messages,
      delay: Math.max(200, Number(delay) || 1000),
      typingDelay: Math.max(0, Number(typingDelay) || 1500),
      running: false,
      stats: { sent: 0, errors: 0, loops: 0 }
    };
    saveData();
    addLog(`Gorev eklendi: ${name}`, 'success');
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/bot/remove', (req, res) => {
  try {
    const { name } = req.body || {};
    if (!data.bots[name]) return res.json({ ok: false, error: 'Gorev bulunamadi' });
    if (data.botStates[name]) data.botStates[name].running = false;
    const bot = data.bots[name];
    if (bot.guildId) leaveVoice(bot.guildId);
    delete data.bots[name];
    delete data.botStates[name];
    saveData();
    addLog(`Gorev silindi: ${name}`, 'warn');
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/bot/start', async (req, res) => {
  try {
    const { name } = req.body || {};
    const bot = data.bots[name];
    if (!bot) return res.json({ ok: false, error: 'Gorev bulunamadi' });
    if (!active[bot.tokenId]?.ready) return res.json({ ok: false, error: 'Hesap bagli degil' });
    if (data.botStates[name]?.running) return res.json({ ok: false, error: 'Zaten calisiyor' });

    if (bot.voiceChannelId && bot.guildId) {
      try {
        joinVoice(bot.tokenId, bot.guildId, bot.voiceChannelId);
        addLog(`[${name}] Ses kanalina girildi (baslangic)`, 'info');
      } catch (e) {
        return res.json({ ok: false, error: 'Ses kanalina girilemedi: ' + e.message });
      }
    }

    data.botStates[name] = { running: true };
    bot.running = true;
    saveData();
    addLog(`Gorev baslatildi: ${name}`, 'success');
    startBotLoop(name);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/bot/stop', (req, res) => {
  try {
    const { name } = req.body || {};
    if (!data.bots[name]) return res.json({ ok: false, error: 'Gorev bulunamadi' });
    if (data.botStates[name]) data.botStates[name].running = false;
    data.bots[name].running = false;
    if (data.bots[name].guildId) leaveVoice(data.bots[name].guildId);
    saveData();
    addLog(`Gorev durduruldu: ${name}`, 'warn');
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/api/ping', (_req, res) => res.json({ ok: true }));

const HTML = `<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Discord Hesap Panel</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:system-ui,-apple-system,sans-serif;background:#0b0d12;color:#e4e6eb;min-height:100vh}
.header{padding:28px 20px 18px;text-align:center;border-bottom:1px solid #1c2030;background:#0f1219}
.header h1{font-size:22px;font-weight:700}
.header p{color:#6b7280;font-size:12px;margin-top:4px}
.stats{display:flex;justify-content:center;gap:28px;margin-top:14px;flex-wrap:wrap}
.stat-v{font-size:22px;font-weight:700;color:#5865f2}
.stat-l{font-size:10px;color:#6b7280;text-transform:uppercase}
.nav{display:flex;justify-content:center;gap:6px;padding:12px;border-bottom:1px solid #1c2030;flex-wrap:wrap}
.nav button{background:#151922;border:1px solid #252a38;color:#9ca3af;border-radius:8px;padding:7px 14px;font-size:12px;font-weight:600;cursor:pointer}
.nav button.active,.nav button:hover{background:#5865f2;border-color:#5865f2;color:#fff}
.wrap{max-width:1100px;margin:0 auto;padding:18px 16px}
.tab{display:none}.tab.active{display:block}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:14px}
.card{background:#12151c;border:1px solid #1c2030;border-radius:12px;padding:16px}
.card h3{font-size:11px;color:#6b7280;text-transform:uppercase;letter-spacing:.4px;margin-bottom:12px}
label{display:block;font-size:11px;color:#9ca3af;margin:8px 0 4px;font-weight:600}
input,select,textarea{width:100%;background:#0b0d12;border:1px solid #252a38;border-radius:8px;padding:9px 11px;color:#e4e6eb;font-size:13px;outline:none}
input:focus,select:focus,textarea:focus{border-color:#5865f2}
textarea{min-height:100px;font-family:ui-monospace,monospace;resize:vertical}
.btn{border:none;border-radius:8px;padding:9px 14px;font-size:12px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:5px}
.btn-p{background:#5865f2;color:#fff}.btn-p:hover{background:#4752c4}
.btn-g{background:#23a559;color:#fff}.btn-r{background:#ed4245;color:#fff}.btn-s{background:#252a38;color:#9ca3af}
.btn-full{width:100%;justify-content:center;margin-top:10px}
.btn-sm{padding:5px 10px;font-size:11px}
.item{background:#0b0d12;border:1px solid #1c2030;border-radius:10px;padding:12px;margin-bottom:8px}
.item-h{display:flex;justify-content:space-between;align-items:center;gap:8px}
.item-n{font-weight:700;font-size:13px;color:#fff}
.item-m{font-size:11px;color:#6b7280;margin-top:6px;line-height:1.5}
.dot{width:7px;height:7px;border-radius:50%;display:inline-block;margin-right:5px}
.dot.on{background:#23a559;box-shadow:0 0 6px #23a559}
.dot.off{background:#ed4245}.dot.idle{background:#4b5563}
.badge{display:inline-block;padding:2px 8px;border-radius:20px;font-size:10px;font-weight:600}
.badge.on{background:#23a55922;color:#23a559}.badge.off{background:#ed424522;color:#ed4245}
.logs{background:#0b0d12;border:1px solid #1c2030;border-radius:10px;padding:12px;max-height:360px;overflow-y:auto;font-family:ui-monospace,monospace;font-size:11px}
.log-row{padding:2px 4px;display:flex;gap:8px}
.log-t{color:#4b5563;min-width:58px}
.log-success{color:#23a559}.log-error{color:#ed4245}.log-warn{color:#f0b232}.log-info{color:#9ca3af}
.empty{text-align:center;color:#4b5563;padding:28px;font-size:13px}
.row{display:flex;gap:8px;flex-wrap:wrap}.row>*{flex:1;min-width:120px}
.hint{font-size:10px;color:#4b5563;margin-top:4px}
.count{font-size:11px;color:#5865f2;font-weight:600;margin-top:4px}
.warnbox{background:#f0b23218;border:1px solid #f0b23244;border-radius:8px;padding:8px 10px;font-size:11px;color:#f0b232;margin-bottom:10px}
</style>
</head>
<body>
<div class="header">
  <h1>Discord Hesap Panel</h1>
  <p>Coklu hesap tokeni · Kalici oturum · Ses · Typing · Hiz</p>
  <div class="stats">
    <div><div class="stat-v" id="sTok">0</div><div class="stat-l">Hesap</div></div>
    <div><div class="stat-v" id="sOn">0</div><div class="stat-l">Bagli</div></div>
    <div><div class="stat-v" id="sBot">0</div><div class="stat-l">Gorev</div></div>
    <div><div class="stat-v" id="sRun">0</div><div class="stat-l">Aktif</div></div>
    <div><div class="stat-v" id="sSent">0</div><div class="stat-l">Gonderi</div></div>
  </div>
</div>
<div class="nav">
  <button class="active" onclick="tab('accounts',this)">Hesaplar</button>
  <button onclick="tab('bots',this)">Gorevler</button>
  <button onclick="tab('logs',this)">Loglar</button>
</div>
<div class="wrap">
<div class="tab active" id="tab-accounts">
  <div class="grid">
    <div class="card">
      <h3>Hesap Tokeni Ekle</h3>
      <div class="warnbox">Bot tokeni degil — Discord hesap (user) tokeni yapistir. Yanlis token baglanmaz.</div>
      <label>Hesap Tokeni</label>
      <input type="password" id="tok-input" placeholder="Hesap tokenini yapistir...">
      <p class="hint">Token uzun bir string olmali. Tirnak isareti olmadan yapistir.</p>
      <button class="btn btn-p btn-full" onclick="addToken()">Baglan ve Kaydet</button>
    </div>
    <div class="card">
      <h3>Bagli Hesaplar</h3>
      <div id="tok-list"><div class="empty">Henuz hesap yok</div></div>
    </div>
  </div>
</div>
<div class="tab" id="tab-bots">
  <div class="grid">
    <div class="card">
      <h3>Yeni Gorev</h3>
      <label>Gorev adi</label>
      <input id="b-name" placeholder="ornek_gorev">
      <label>Hesap</label>
      <select id="b-token" onchange="onTokenChange()"></select>
      <label>Sunucu</label>
      <select id="b-guild" onchange="onGuildChange()"></select>
      <label>Metin kanali (mesajlar buraya)</label>
      <select id="b-channel"></select>
      <label>Ses kanali (baslayinca girer, durunca cikar)</label>
      <select id="b-voice"><option value="">— Ses yok —</option></select>
      <label>Mesajlar (her satir = 1 mesaj)</label>
      <textarea id="b-msgs" placeholder="Mesaj 1&#10;Mesaj 2&#10;Mesaj 3" oninput="msgCount()"></textarea>
      <div class="count" id="msg-count">0 mesaj</div>
      <div class="row">
        <div>
          <label>Gonderim araligi (ms)</label>
          <input type="number" id="b-delay" value="1500" min="200" step="100">
        </div>
        <div>
          <label>Typing suresi (ms)</label>
          <input type="number" id="b-typing" value="1500" min="0" step="100">
        </div>
      </div>
      <button class="btn btn-p btn-full" onclick="addBot()">Gorevi Ekle</button>
    </div>
    <div class="card" style="max-height:640px;overflow-y:auto">
      <h3>Gorev Listesi</h3>
      <div id="bot-list"><div class="empty">Gorev yok</div></div>
    </div>
  </div>
</div>
<div class="tab" id="tab-logs">
  <div class="card">
    <h3>Loglar</h3>
    <div class="logs" id="log-box"><div class="empty">Log yok</div></div>
  </div>
</div>
</div>
<script>
let state = { tokens: {}, bots: {}, logs: [] };
let guildCache = {};

function tab(id, el) {
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.nav button').forEach(b => b.classList.remove('active'));
  document.getElementById('tab-' + id).classList.add('active');
  el.classList.add('active');
}

async function api(url, method, body) {
  try {
    const opt = { method: method || 'GET', headers: { 'Content-Type': 'application/json' } };
    if (body) opt.body = JSON.stringify(body);
    const r = await fetch(url, opt);
    const t = await r.text();
    try { return JSON.parse(t); }
    catch (_) { return { ok: false, error: 'Sunucu JSON donmedi (HTTP ' + r.status + ')' }; }
  } catch (e) { return { ok: false, error: e.message }; }
}

function msgCount() {
  const n = document.getElementById('b-msgs').value.split('\\n').filter(m => m.trim()).length;
  const el = document.getElementById('msg-count');
  el.textContent = n + ' mesaj';
  el.style.color = n ? '#23a559' : '#5865f2';
}

async function addToken() {
  const token = document.getElementById('tok-input').value.trim();
  if (!token) return alert('Hesap tokeni girin');
  const btn = event.target;
  btn.disabled = true; btn.textContent = 'Baglaniyor...';
  const res = await api('/api/token/add', 'POST', { token });
  btn.disabled = false; btn.textContent = 'Baglan ve Kaydet';
  if (res.ok) {
    document.getElementById('tok-input').value = '';
    await load();
    alert('Baglandi: ' + (res.name || ''));
  } else alert('Hata: ' + res.error);
}

async function removeToken(id) {
  if (!confirm('Bu hesabi ve bagli gorevleri sil?')) return;
  const res = await api('/api/token/remove', 'POST', { tokenId: id });
  if (res.ok) load(); else alert(res.error);
}

async function onTokenChange() {
  const tid = document.getElementById('b-token').value;
  const gSel = document.getElementById('b-guild');
  const cSel = document.getElementById('b-channel');
  const vSel = document.getElementById('b-voice');
  gSel.innerHTML = '<option value="">Yukleniyor...</option>';
  cSel.innerHTML = '';
  vSel.innerHTML = '<option value="">— Ses yok —</option>';
  if (!tid) { gSel.innerHTML = '<option value="">— Hesap sec —</option>'; return; }
  const res = await api('/api/guilds/' + tid);
  if (!res.ok) {
    gSel.innerHTML = '<option value="">Hata: ' + (res.error || '') + '</option>';
    return;
  }
  guildCache[tid] = res.guilds || [];
  gSel.innerHTML = '<option value="">— Sunucu sec —</option>' +
    guildCache[tid].map(g => '<option value="' + g.id + '">' + esc(g.name) + '</option>').join('');
}

function onGuildChange() {
  const tid = document.getElementById('b-token').value;
  const gid = document.getElementById('b-guild').value;
  const cSel = document.getElementById('b-channel');
  const vSel = document.getElementById('b-voice');
  const guilds = guildCache[tid] || [];
  const g = guilds.find(x => x.id === gid);
  if (!g) {
    cSel.innerHTML = '';
    vSel.innerHTML = '<option value="">— Ses yok —</option>';
    return;
  }
  cSel.innerHTML = '<option value="">— Kanal sec —</option>' +
    (g.textChannels || []).map(c => '<option value="' + c.id + '">#' + esc(c.name) + '</option>').join('');
  vSel.innerHTML = '<option value="">— Ses yok —</option>' +
    (g.voiceChannels || []).map(c => '<option value="' + c.id + '">Ses: ' + esc(c.name) + '</option>').join('');
}

async function addBot() {
  const name = document.getElementById('b-name').value.trim();
  const tokenId = document.getElementById('b-token').value;
  const guildId = document.getElementById('b-guild').value;
  const channelId = document.getElementById('b-channel').value;
  const voiceChannelId = document.getElementById('b-voice').value || null;
  const messages = document.getElementById('b-msgs').value.split('\\n').filter(m => m.trim());
  const delay = parseInt(document.getElementById('b-delay').value) || 1500;
  const typingDelay = parseInt(document.getElementById('b-typing').value) || 0;

  if (!name || !tokenId || !guildId || !channelId || !messages.length)
    return alert('Ad, hesap, sunucu, kanal ve en az 1 mesaj gerekli');

  const res = await api('/api/bot/add', 'POST', {
    name, tokenId, guildId, channelId, voiceChannelId, messages, delay, typingDelay
  });
  if (res.ok) {
    document.getElementById('b-name').value = '';
    document.getElementById('b-msgs').value = '';
    msgCount();
    load();
    alert('Gorev eklendi');
  } else alert('Hata: ' + res.error);
}

async function startBot(name) {
  const res = await api('/api/bot/start', 'POST', { name });
  if (!res.ok) alert(res.error); else load();
}
async function stopBot(name) {
  const res = await api('/api/bot/stop', 'POST', { name });
  if (res.ok) load();
}
async function removeBot(name) {
  if (!confirm('Gorev silinsin mi?')) return;
  const res = await api('/api/bot/remove', 'POST', { name });
  if (res.ok) load(); else alert(res.error);
}

function esc(s) {
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function fillTokenSelect() {
  const sel = document.getElementById('b-token');
  const prev = sel.value;
  const connected = Object.values(state.tokens).filter(t => t.connected);
  sel.innerHTML = '<option value="">— Hesap sec —</option>' +
    connected.map(t => '<option value="' + t.id + '">' + esc(t.name || t.tag) + '</option>').join('');
  if (prev) sel.value = prev;
}

function render() {
  const list = document.getElementById('tok-list');
  const toks = Object.values(state.tokens);
  if (!toks.length) list.innerHTML = '<div class="empty">Henuz hesap yok</div>';
  else list.innerHTML = toks.map(t =>
    '<div class="item"><div class="item-h"><span class="item-n"><span class="dot ' +
    (t.connected ? 'on' : 'off') + '"></span>' + esc(t.name || t.tag || t.id) +
    '</span><button class="btn btn-sm btn-r" onclick="removeToken(\\'' + t.id + '\\')">Sil</button></div>' +
    '<div class="item-m">' + (t.connected
      ? '<span class="badge on">Bagli</span>' + (t.tag ? ' · ' + esc(t.tag) : '')
      : '<span class="badge off">Bagli degil</span>') + '</div></div>'
  ).join('');

  fillTokenSelect();

  const bl = document.getElementById('bot-list');
  const bots = Object.values(state.bots);
  if (!bots.length) bl.innerHTML = '<div class="empty">Gorev yok</div>';
  else bl.innerHTML = bots.map(b => {
    const tok = state.tokens[b.tokenId];
    const tokName = tok ? (tok.name || tok.tag) : b.tokenId;
    return '<div class="item"><div class="item-h"><span class="item-n"><span class="dot ' +
      (b.running ? 'on' : 'idle') + '"></span>' + esc(b.name) +
      '</span><div class="row" style="flex:0">' +
      '<button class="btn btn-sm ' + (b.running ? 'btn-s' : 'btn-g') + '" onclick="' +
      (b.running ? 'stopBot' : 'startBot') + '(\\'' + esc(b.name).replace(/'/g, '') + '\\')">' +
      (b.running ? 'Durdur' : 'Baslat') + '</button>' +
      '<button class="btn btn-sm btn-r" onclick="removeBot(\\'' + esc(b.name).replace(/'/g, '') + '\\')">Sil</button></div></div>' +
      '<div class="item-m">Hesap: ' + esc(tokName) + ' · ' + b.messagesCount + ' mesaj · ' +
      (b.delay || 0) + 'ms · typing ' + (b.typingDelay || 0) + 'ms<br>' +
      'Gonderilen: ' + (b.stats?.sent || 0) + ' · Hata: ' + (b.stats?.errors || 0) +
      ' · Dongu: ' + (b.stats?.loops || 0) +
      (b.voiceChannelId ? ' · Ses acik' : '') + '</div></div>';
  }).join('');

  document.getElementById('sTok').textContent = toks.length;
  document.getElementById('sOn').textContent = toks.filter(t => t.connected).length;
  document.getElementById('sBot').textContent = bots.length;
  document.getElementById('sRun').textContent = bots.filter(b => b.running).length;
  document.getElementById('sSent').textContent = bots.reduce((s, b) => s + (b.stats?.sent || 0), 0).toLocaleString('tr-TR');

  const lb = document.getElementById('log-box');
  if (!state.logs?.length) lb.innerHTML = '<div class="empty">Log yok</div>';
  else lb.innerHTML = state.logs.slice(0, 80).map(l =>
    '<div class="log-row"><span class="log-t">[' + esc(l.time) + ']</span><span class="log-' +
    (l.type || 'info') + '">' + esc(l.msg) + '</span></div>'
  ).join('');
}

async function load() {
  const res = await api('/api/status');
  if (res && !res.error) { state = res; render(); }
}

setInterval(load, 2500);
load();
msgCount();
</script>
</body>
</html>`;

app.get('/', (_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(HTML);
});

app.use('/api', (req, res) => {
  res.status(404).json({ ok: false, error: 'API bulunamadi: ' + req.method + ' ' + req.path });
});

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ ok: false, error: err.message || 'Sunucu hatasi' });
});

autoConnectAll().catch((e) => addLog('Otomatik baglanti: ' + e.message, 'error'));

app.listen(PORT, () => {
  console.log('Discord Hesap Panel -> http://localhost:' + PORT);
});
