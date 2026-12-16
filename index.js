const express = require("express");
const fs = require("fs");
const path = require("path");
const { Client } = require("discord.js-selfbot-v13");

const PORT = process.env.PORT || 3000;
const BASE_DIR = __dirname;
const DATA_DIR = path.join(BASE_DIR, "data");
const STATE_FILE = path.join(DATA_DIR, "state.json");

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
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
      label: acc.label,
      token: acc.token,
      username: acc.username,
      globalName: acc.globalName,
      userId: acc.userId,
      guilds: acc.guilds || [],
      voiceChannelId: acc.voiceChannelId || "",
      voiceChannelName: acc.voiceChannelName || "",
      voiceGuildId: acc.voiceGuildId || "",
      voiceStayEnabled: Boolean(acc.voiceStayEnabled)
    }));

    const cleanJobs = [...runtime.chatJobs.values()].map((job) => ({
      id: job.id,
      accountId: job.accountId,
      guildId: job.guildId,
      guildName: job.guildName,
      channelId: job.channelId,
      channelName: job.channelName,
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

const runtime = {
  accounts: new Map(), // accountId -> accountRuntime
  chatJobs: new Map(), // jobId -> chatJobRuntime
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
  if (runtime.logs.length > 400) {
    runtime.logs.length = 400;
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

function getDisplayAccountName(acc) {
  if (!acc) return "Hesap";
  if (acc.globalName && acc.username) return `${acc.globalName} (@${acc.username})`;
  if (acc.username) return `@${acc.username}`;
  if (acc.label) return acc.label;
  return acc.id;
}

function createAccountRuntime(cfg) {
  return {
    id: cfg.id,
    label: cfg.label || "",
    token: String(cfg.token || "").trim(),
    username: cfg.username || "",
    globalName: cfg.globalName || "",
    userId: cfg.userId || "",
    status: "disconnected", // disconnected | connecting | connected | auth_error
    guilds: Array.isArray(cfg.guilds) ? cfg.guilds : [],
    voiceChannelId: cfg.voiceChannelId || "",
    voiceChannelName: cfg.voiceChannelName || "",
    voiceGuildId: cfg.voiceGuildId || "",
    voiceStayEnabled: Boolean(cfg.voiceStayEnabled),
    voiceConnected: false,
    client: null,
    voiceGuardTimer: null,
    reconnectTimer: null,
    stoppedManually: false
  };
}

function createChatJobRuntime(cfg) {
  return {
    id: cfg.id,
    accountId: cfg.accountId,
    guildId: cfg.guildId || "",
    guildName: cfg.guildName || cfg.guildId || "",
    channelId: cfg.channelId,
    channelName: cfg.channelName || cfg.channelId,
    delayMs: Math.max(200, Number(cfg.delayMs) || 2500),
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

function syncGuildsAndChannels(acc) {
  if (!acc || !acc.client || !acc.client.guilds || !acc.client.guilds.cache) {
    return acc?.guilds || [];
  }

  const guildsList = [];
  for (const guild of acc.client.guilds.cache.values()) {
    const textChannels = [];
    const voiceChannels = [];

    if (guild.channels && guild.channels.cache) {
      for (const ch of guild.channels.cache.values()) {
        const position = typeof ch.rawPosition === "number" ? ch.rawPosition : (ch.position || 0);
        if (ch.type === "GUILD_TEXT" || ch.type === "GUILD_ANNOUNCEMENT" || ch.type === 0 || ch.type === 5) {
          textChannels.push({
            id: ch.id,
            name: ch.name || ch.id,
            position
          });
        } else if (ch.type === "GUILD_VOICE" || ch.type === "GUILD_STAGE_VOICE" || ch.type === 2 || ch.type === 13) {
          voiceChannels.push({
            id: ch.id,
            name: ch.name || ch.id,
            type: ch.type,
            position
          });
        }
      }
    }

    textChannels.sort((a, b) => a.position - b.position || a.name.localeCompare(b.name, "tr"));
    voiceChannels.sort((a, b) => a.position - b.position || a.name.localeCompare(b.name, "tr"));

    guildsList.push({
      id: guild.id,
      name: guild.name || guild.id,
      memberCount: guild.memberCount || 0,
      textChannels,
      voiceChannels
    });
  }

  guildsList.sort((a, b) => a.name.localeCompare(b.name, "tr"));
  acc.guilds = guildsList;
  savePersistedState();
  return guildsList;
}

async function joinVoiceChannelPersistent(acc, channelId, guildId = null) {
  if (!acc) throw new Error("Hesap bulunamadı.");
  if (!channelId) throw new Error("Geçerli bir ses kanalı seçin.");

  if (!acc.client || acc.status !== "connected") {
    throw new Error(`"${getDisplayAccountName(acc)}" hesabı bağlı değil.`);
  }

  let targetChannel = acc.client.channels?.cache?.get(channelId);
  if (!targetChannel && acc.client.channels?.fetch) {
    try {
      targetChannel = await acc.client.channels.fetch(channelId);
    } catch (_) {}
  }
  if (!targetChannel) {
    throw new Error("Seçilen ses kanalına erişilemedi.");
  }

  const resolvedGuildId = guildId || targetChannel.guild?.id || acc.voiceGuildId || "";
  const resolvedChannelName = targetChannel.name || channelId;

  acc.voiceChannelId = channelId;
  acc.voiceChannelName = resolvedChannelName;
  acc.voiceGuildId = resolvedGuildId;
  acc.voiceStayEnabled = true;
  savePersistedState();

  await executeVoiceJoin(acc);
  addLog("success", `Ses kanalına girildi (Kapatana kadar seste kalacak): #${resolvedChannelName}`, getDisplayAccountName(acc));
  return {
    voiceChannelId: acc.voiceChannelId,
    voiceChannelName: acc.voiceChannelName,
    voiceStayEnabled: acc.voiceStayEnabled
  };
}

async function executeVoiceJoin(acc) {
  if (!acc || !acc.voiceStayEnabled || !acc.voiceChannelId) return;
  if (!acc.client || acc.status !== "connected") return;

  try {
    if (typeof acc.client.voice?.joinChannel === "function") {
      await acc.client.voice.joinChannel({
        guildId: acc.voiceGuildId || undefined,
        channelId: acc.voiceChannelId,
        selfMute: false,
        selfDeaf: false
      });
    } else {
      let ch = acc.client.channels?.cache?.get(acc.voiceChannelId);
      if (!ch && acc.client.channels?.fetch) {
        ch = await acc.client.channels.fetch(acc.voiceChannelId);
      }
      if (ch && typeof ch.join === "function") {
        await ch.join({ selfMute: false, selfDeaf: false });
      }
    }
    acc.voiceConnected = true;
  } catch (err) {
    acc.voiceConnected = false;
    addLog("warn", `Sese giriş denemesi başarısız, tekrar denenecek: ${err.message}`, getDisplayAccountName(acc));
  }
}

function startVoiceGuardLoop(acc) {
  if (acc.voiceGuardTimer) {
    clearInterval(acc.voiceGuardTimer);
    acc.voiceGuardTimer = null;
  }

  acc.voiceGuardTimer = setInterval(async () => {
    if (!acc.voiceStayEnabled || !acc.voiceChannelId || acc.stoppedManually) return;
    if (acc.status !== "connected" || !acc.client) return;

    const me = acc.client.user;
    const guild = acc.voiceGuildId ? acc.client.guilds?.cache?.get(acc.voiceGuildId) : null;
    const voiceStateChannelId = guild?.voiceStates?.cache?.get(me?.id)?.channelId || null;

    if (voiceStateChannelId !== acc.voiceChannelId) {
      await executeVoiceJoin(acc);
    } else {
      acc.voiceConnected = true;
    }
  }, 5000);
}

async function leaveVoiceChannel(acc, byUser = true) {
  if (!acc) return;
  if (byUser) {
    acc.voiceStayEnabled = false;
    acc.voiceChannelId = "";
    acc.voiceChannelName = "";
    acc.voiceGuildId = "";
  }
  acc.voiceConnected = false;

  try {
    if (acc.client?.voice?.disconnect) {
      await acc.client.voice.disconnect();
    } else if (acc.client?.voice?.joinChannel) {
      await acc.client.voice.joinChannel({
        guildId: acc.voiceGuildId || undefined,
        channelId: null,
        selfMute: false,
        selfDeaf: false
      });
    }
  } catch (_) {}

  savePersistedState();
  if (byUser) {
    addLog("warn", "Ses kanalından çıkıldı", getDisplayAccountName(acc));
  }
}

function pauseChatJobsForAccount(accountId, reason = "Hesap bağlı değil") {
  for (const job of runtime.chatJobs.values()) {
    if (job.accountId === accountId && job.running) {
      stopChatJob(job.id, reason, false);
      addLog("warn", `Mesaj kanalı beklemeye alındı (${reason})`, `#${job.channelName}`);
    }
  }
}

async function connectAccount(acc, isRestart = false) {
  if (!acc || !acc.token) {
    throw new Error("Geçerli bir Discord hesap tokeni gerekli.");
  }

  if (acc.reconnectTimer) {
    clearTimeout(acc.reconnectTimer);
    acc.reconnectTimer = null;
  }

  if (acc.client && isRestart) {
    try {
      acc.client.removeAllListeners();
      acc.client.destroy();
    } catch (_) {}
    acc.client = null;
  }

  acc.stoppedManually = false;
  acc.status = "connecting";

  const client = new Client({
    checkUpdate: false,
    syncStatus: false
  });

  acc.client = client;
  startVoiceGuardLoop(acc);

  client.once("ready", async () => {
    acc.status = "connected";
    acc.username = client.user?.username || acc.username || "";
    acc.globalName = client.user?.globalName || client.user?.displayName || acc.globalName || "";
    acc.userId = client.user?.id || acc.userId || "";
    if (!acc.label) {
      acc.label = getDisplayAccountName(acc);
    }

    const guilds = syncGuildsAndChannels(acc);
    const totalText = guilds.reduce((sum, g) => sum + g.textChannels.length, 0);
    const totalVoice = guilds.reduce((sum, g) => sum + g.voiceChannels.length, 0);

    addLog(
      "success",
      `Bağlandı (${guilds.length} sunucu • ${totalText} chat • ${totalVoice} ses)`,
      getDisplayAccountName(acc)
    );

    // Kapatılmamışsa seçilen ses kanalına otomatik gir ve kalıcı tut
    if (acc.voiceStayEnabled && acc.voiceChannelId) {
      setTimeout(() => {
        executeVoiceJoin(acc);
      }, 1200);
    }
  });

  client.on("guildCreate", () => {
    syncGuildsAndChannels(acc);
  });

  client.on("guildDelete", () => {
    syncGuildsAndChannels(acc);
  });

  client.on("channelCreate", () => {
    syncGuildsAndChannels(acc);
  });

  client.on("channelDelete", () => {
    syncGuildsAndChannels(acc);
  });

  client.on("channelUpdate", () => {
    syncGuildsAndChannels(acc);
  });

  client.on("voiceStateUpdate", (oldState, newState) => {
    if (!acc.voiceStayEnabled || !acc.voiceChannelId || acc.stoppedManually) return;
    if (newState?.id === acc.userId || oldState?.id === acc.userId) {
      if (newState?.channelId !== acc.voiceChannelId) {
        acc.voiceConnected = false;
        setTimeout(() => {
          executeVoiceJoin(acc);
        }, 1200);
      } else {
        acc.voiceConnected = true;
      }
    }
  });

  client.on("error", (err) => {
    addLog("error", `Discord istemci hatası: ${err.message}`, getDisplayAccountName(acc));
  });

  client.on("invalidated", () => {
    acc.status = "auth_error";
    pauseChatJobsForAccount(acc.id, "Token geçersiz/iptal");
    addLog("error", "Token geçersiz kılındı (invalidated).", getDisplayAccountName(acc));
  });

  client.on("disconnect", () => {
    if (acc.stoppedManually) {
      acc.status = "disconnected";
      return;
    }
    acc.status = "connecting";
    acc.voiceConnected = false;
    pauseChatJobsForAccount(acc.id, "Bağlantı kesildi");
    addLog("warn", "Bağlantı kesildi, yeniden bağlanıyor...", getDisplayAccountName(acc));
    acc.reconnectTimer = setTimeout(() => {
      if (!acc.stoppedManually) {
        connectAccount(acc, true).catch(() => {});
      }
    }, 4000);
  });

  try {
    await client.login(acc.token);
  } catch (err) {
    acc.status = "auth_error";
    addLog("error", `Giriş başarısız: ${err.message}`, acc.label || acc.id);
    throw new Error("Token ile giriş yapılamadı: " + err.message);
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

async function runTypingPulse(channel, text) {
  if (!channel || typeof channel.sendTyping !== "function") return;
  try {
    await channel.sendTyping();
    const typingDurationMs = Math.min(1800, Math.max(450, text.length * 35));
    await new Promise((r) => setTimeout(r, typingDurationMs));
  } catch (_) {}
}

function scheduleNextChatMessage(jobId) {
  const job = runtime.chatJobs.get(jobId);
  if (!job || !job.running || job.stoppedByUser) return;

  const jitter = job.jitterMs > 0 ? Math.floor(Math.random() * job.jitterMs) : 0;
  const waitMs = job.delayMs + jitter;

  job.timer = setTimeout(async () => {
    const currentJob = runtime.chatJobs.get(jobId);
    if (!currentJob || !currentJob.running || currentJob.stoppedByUser) return;

    const acc = runtime.accounts.get(currentJob.accountId);
    if (!acc || acc.status !== "connected" || !acc.client) {
      currentJob.lastStatus = "Hesap bağlı değil, bekleniyor...";
      scheduleNextChatMessage(jobId);
      return;
    }

    const lines = getLinesList();
    if (lines.length === 0) {
      currentJob.lastStatus = "Mesaj tablosu boş, bekleniyor...";
      scheduleNextChatMessage(jobId);
      return;
    }

    if (currentJob.cursor >= lines.length) {
      currentJob.cursor = 0;
    }

    const textToSend = lines[currentJob.cursor];
    const lineNum = currentJob.cursor + 1;

    try {
      let channel = acc.client.channels?.cache?.get(currentJob.channelId);
      if (!channel && acc.client.channels?.fetch) {
        channel = await acc.client.channels.fetch(currentJob.channelId);
      }
      if (!channel || typeof channel.send !== "function") {
        throw new Error("Hedef chat kanalı bulunamadı veya mesaj gönderilemiyor.");
      }

      if (currentJob.typingEffect) {
        await runTypingPulse(channel, textToSend);
      }

      await channel.send(textToSend);

      currentJob.cursor = (currentJob.cursor + 1) % lines.length;
      currentJob.sentCount += 1;
      currentJob.lastStatus = `Satır #${lineNum} gönderildi (${waitMs}ms • Sonsuz Döngü${currentJob.typingEffect ? " • Typing Açık" : ""})`;
      savePersistedState();
      addLog("info", `Satır #${lineNum} gönderildi`, `${getDisplayAccountName(acc)} -> #${currentJob.channelName}`);
    } catch (err) {
      currentJob.lastStatus = `Gönderim hatası: ${err.message}`;
      addLog("error", `Mesaj gönderilemedi: ${err.message}`, `${getDisplayAccountName(acc)} -> #${currentJob.channelName}`);
    }

    if (currentJob.running && !currentJob.stoppedByUser) {
      scheduleNextChatMessage(jobId);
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
    `Görev başlatıldı (Hız: ${job.delayMs}ms${job.jitterMs ? ` +0..${job.jitterMs}ms` : ""} • Typing: ${job.typingEffect ? "Açık" : "Kapalı"} • Sonsuz Döngü)`,
    `${getDisplayAccountName(acc)} -> #${job.channelName}`
  );
  scheduleNextChatMessage(job.id);
}

for (const accCfg of initialState.accounts) {
  const acc = createAccountRuntime(accCfg);
  runtime.accounts.set(acc.id, acc);
}
for (const jobCfg of initialState.chatJobs) {
  const job = createChatJobRuntime(jobCfg);
  // Kullanıcı başlatmadan asla mesaj atmaya başlamaz
  job.running = false;
  job.stoppedByUser = true;
  job.lastStatus = "Durduruldu (Başlatılmadı)";
  runtime.chatJobs.set(job.id, job);
}

(async () => {
  for (const acc of runtime.accounts.values()) {
    try {
      await connectAccount(acc, false);
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 700));
  }
})();

const app = express();
app.use(express.json({ limit: "5mb" }));

function serializeState() {
  const accounts = [...runtime.accounts.values()].map((acc) => ({
    id: acc.id,
    label: acc.label,
    displayName: getDisplayAccountName(acc),
    username: acc.username,
    globalName: acc.globalName,
    userId: acc.userId,
    status: acc.status,
    guilds: acc.guilds || [],
    voiceChannelId: acc.voiceChannelId || "",
    voiceChannelName: acc.voiceChannelName || "",
    voiceGuildId: acc.voiceGuildId || "",
    voiceStayEnabled: Boolean(acc.voiceStayEnabled),
    voiceConnected: Boolean(acc.voiceConnected)
  }));

  const chatJobs = [...runtime.chatJobs.values()].map((job) => ({
    id: job.id,
    accountId: job.accountId,
    guildId: job.guildId,
    guildName: job.guildName,
    channelId: job.channelId,
    channelName: job.channelName,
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

app.get("/api/state", (req, res) => {
  res.json(serializeState());
});

// Hesap tokeni ile yeni hesap ekle ve ismini/sunucularını/kanallarını çek
app.post("/api/accounts", async (req, res) => {
  try {
    const { token, label } = req.body || {};
    const cleanToken = String(token || "").trim();
    if (!cleanToken || cleanToken.length < 20) {
      return res.status(400).json({ error: "Geçerli bir Discord hesap tokeni girin." });
    }

    const id = `acc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const acc = createAccountRuntime({
      id,
      label: String(label || "").trim(),
      token: cleanToken,
      guilds: []
    });

    runtime.accounts.set(acc.id, acc);
    savePersistedState();

    await connectAccount(acc, false);
    savePersistedState();

    res.json({ ok: true, accountId: acc.id, state: serializeState() });
  } catch (err) {
    res.status(400).json({ error: err.message || "Hesap eklenemedi." });
  }
});

// Hesabın sunucularını, chat kanallarını ve ses kanallarını yenile
app.post("/api/accounts/:id/refresh", async (req, res) => {
  try {
    const acc = runtime.accounts.get(req.params.id);
    if (!acc) return res.status(404).json({ error: "Hesap bulunamadı." });
    if (acc.status !== "connected") {
      return res.status(400).json({ error: "Kanal çekmek için hesap bağlı olmalıdır." });
    }
    syncGuildsAndChannels(acc);
    addLog("info", "Sunucu, chat ve ses kanalları yenilendi", getDisplayAccountName(acc));
    res.json({ ok: true, state: serializeState() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Hesabı yeniden bağla
app.post("/api/accounts/:id/reconnect", async (req, res) => {
  try {
    const acc = runtime.accounts.get(req.params.id);
    if (!acc) return res.status(404).json({ error: "Hesap bulunamadı." });
    await connectAccount(acc, true);
    res.json({ ok: true, state: serializeState() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Seçilen ses kanalına gir ve kapatana kadar seste tut
app.post("/api/accounts/:id/voice/join", async (req, res) => {
  try {
    const acc = runtime.accounts.get(req.params.id);
    if (!acc) return res.status(404).json({ error: "Hesap bulunamadı." });
    const { channelId, guildId } = req.body || {};
    await joinVoiceChannelPersistent(acc, channelId, guildId);
    res.json({ ok: true, state: serializeState() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Seçilen ses kanalından çık (kapat)
app.post("/api/accounts/:id/voice/leave", async (req, res) => {
  try {
    const acc = runtime.accounts.get(req.params.id);
    if (!acc) return res.status(404).json({ error: "Hesap bulunamadı." });
    await leaveVoiceChannel(acc, true);
    res.json({ ok: true, state: serializeState() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Hesabı sil ve oturumunu kapat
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
    acc.voiceStayEnabled = false;
    if (acc.voiceGuardTimer) clearInterval(acc.voiceGuardTimer);
    if (acc.reconnectTimer) clearTimeout(acc.reconnectTimer);
    await leaveVoiceChannel(acc, false);

    if (acc.client) {
      try {
        acc.client.removeAllListeners();
        acc.client.destroy();
      } catch (_) {}
    }

    runtime.accounts.delete(accId);
    savePersistedState();
    addLog("warn", "Hesap silindi", acc.label || accId);
    res.json({ ok: true, state: serializeState() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Mesaj tablosunu kaydet
app.post("/api/messages", (req, res) => {
  const { messagesText } = req.body || {};
  runtime.messagesText = typeof messagesText === "string" ? messagesText : "";
  savePersistedState();
  const count = getLinesList().length;
  addLog("info", `Mesaj tablosu kaydedildi (${count} satır)`);
  res.json({ ok: true, lineCount: count, state: serializeState() });
});

// Yeni chat mesaj görevi ekle (kullanıcı başlatana kadar çalışmaz)
app.post("/api/chat-jobs", (req, res) => {
  try {
    const { accountId, guildId, channelId, delayMs, jitterMs, typingEffect } = req.body || {};
    const acc = runtime.accounts.get(accountId);
    if (!acc) return res.status(400).json({ error: "Geçerli bir hesap seçin." });
    if (!channelId) return res.status(400).json({ error: "Geçerli bir chat kanalı seçin." });

    const matchedGuild = (acc.guilds || []).find((g) => g.id === guildId);
    const matchedChannel = (matchedGuild?.textChannels || []).find((c) => c.id === channelId);

    const id = `cjob_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const job = createChatJobRuntime({
      id,
      accountId: acc.id,
      guildId: matchedGuild?.id || guildId || "",
      guildName: matchedGuild?.name || guildId || "Sunucu",
      channelId,
      channelName: matchedChannel?.name || channelId,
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
    addLog("info", "Yeni chat gönderim kanalı eklendi", `${getDisplayAccountName(acc)} -> #${job.channelName}`);
    res.json({ ok: true, jobId: job.id, state: serializeState() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Chat görev ayarlarını güncelle (hız, sapma, typing efekti)
app.patch("/api/chat-jobs/:id", (req, res) => {
  const job = runtime.chatJobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Görev bulunamadı." });

  const { delayMs, jitterMs, typingEffect } = req.body || {};
  if (delayMs !== undefined) job.delayMs = Math.max(200, Number(delayMs) || 2500);
  if (jitterMs !== undefined) job.jitterMs = Math.max(0, Number(jitterMs) || 0);
  if (typingEffect !== undefined) job.typingEffect = Boolean(typingEffect);

  savePersistedState();
  addLog("info", `Kanal ayarları güncellendi (${job.delayMs}ms • Typing: ${job.typingEffect ? "Açık" : "Kapalı"})`, `#${job.channelName}`);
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
  addLog("warn", "Chat görevi durduruldu", req.params.id);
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
  <title>Discord Multi Account Panel</title>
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
      padding: 20px;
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
      transition: background 0.15s, border-color 0.15s, opacity 0.15s;
    }
    button:hover:not(:disabled) { border-color: #5b5b6d; background: #1e1e26; }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    button.primary { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
    button.primary:hover:not(:disabled) { opacity: 0.9; }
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
    .voice-box {
      background: #0c0c0f; border: 1px solid var(--border); border-radius: 7px; padding: 10px;
      display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 8px; align-items: end;
    }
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
        <div class="brand">DISCORD MULTI ACCOUNT CONTROLLER</div>
        <div class="sub">Token ile sınırsız hesap • Otomatik hesap adı, sunucu, chat ve ses kanalı • Kalıcı ses • Typing efekti • Hız & sonsuz döngü</div>
      </div>
      <div class="row-actions">
        <button id="btnStartAll" class="primary" type="button">Tüm Chat Kanallarını Başlat</button>
        <button id="btnStopAll" type="button">Tüm Chat Kanallarını Durdur</button>
      </div>
    </div>

    <div id="toastBanner" class="toast-banner">
      <span id="toastText"></span>
      <button id="toastClose" type="button">Kapat</button>
    </div>

    <div class="grid-2">
      <!-- Hesap Ekleme & Ses Kanalları -->
      <div class="card">
        <div class="card-title">
          <span>Hesaplar (Token İle Bağlan)</span>
          <span class="sub" id="accCount">0 hesap</span>
        </div>

        <form id="addAccountForm" class="form-grid">
          <div>
            <label for="accLabel">Özel Etiket (Opsiyonel)</label>
            <input id="accLabel" type="text" placeholder="Örn: Ana Hesap" />
          </div>
          <div>
            <label for="accToken">Discord Hesap Tokeni</label>
            <input id="accToken" type="password" placeholder="Hesap tokenini yapıştırın..." required />
          </div>
          <div>
            <button id="btnAddAccount" class="primary" style="width:100%" type="submit">Hesabı Bağla</button>
          </div>
        </form>

        <div id="accountsList" class="list"></div>
      </div>

      <!-- Mesaj Tablosu -->
      <div class="card">
        <div class="card-title">
          <span>Mesaj Tablosu (Her Satır 1 Mesaj)</span>
          <span class="sub" id="lineCount">0 satır</span>
        </div>
        <textarea id="messagesArea" placeholder="1. satır mesaj&#10;2. satır mesaj&#10;3. satır mesaj"></textarea>
        <div class="row-actions" style="justify-content: space-between; align-items: center;">
          <span class="sub">Sonsuz döngü aktif. Siz başlatmadan hiçbir chat kanalına mesaj atılmaz.</span>
          <button id="btnSaveMessages" class="primary" type="button">Tabloyu Kaydet</button>
        </div>
      </div>
    </div>

    <!-- Seçilen Chat Kanalına Mesaj Gönderim Kanalları -->
    <div class="card">
      <div class="card-title">
        <span>Chat Mesaj Kanalları (Hız • Typing Efekti • Sonsuz Döngü)</span>
        <span class="sub">İstediğiniz hesap ve sunucu chat kanalını ekleyip başlatabilirsiniz</span>
      </div>

      <div class="form-grid">
        <div>
          <label for="jobAccount">Hesap Seç</label>
          <select id="jobAccount"></select>
        </div>
        <div>
          <label for="jobGuild">Sunucu Seç</label>
          <select id="jobGuild"></select>
        </div>
        <div>
          <label for="jobChannel">Chat Kanalı Seç</label>
          <select id="jobChannel"></select>
        </div>
        <div>
          <label for="jobDelay">Atma Hızı / Bekleme (ms)</label>
          <input id="jobDelay" type="number" value="2500" min="200" step="100" />
        </div>
        <div>
          <label for="jobJitter">Rastgele Ek Sapma (ms)</label>
          <input id="jobJitter" type="number" value="500" min="0" step="100" />
        </div>
        <div>
          <label class="check-row">
            <input id="jobTyping" type="checkbox" checked />
            Typing Efekti (Yazıyor...)
          </label>
        </div>
        <div>
          <button id="btnCreateChatJob" class="primary" style="width:100%" type="button">Chat Kanalı Ekle</button>
        </div>
      </div>

      <div id="jobsList" class="list"></div>
    </div>

    <!-- Canlı Kayıtlar -->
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
      const opts = {
        method,
        headers: { "Content-Type": "application/json" }
      };
      if (body !== null) {
        opts.body = JSON.stringify(body);
      }
      const res = await fetch(url, opts);
      let data = {};
      try {
        data = await res.json();
      } catch (_) {
        data = {};
      }
      if (!res.ok) {
        throw new Error(data.error || ("HTTP " + res.status + " hatası"));
      }
      return data;
    }

    function statusBadge(status) {
      if (status === "connected") return '<span class="badge b-ok">Bağlı</span>';
      if (status === "connecting") return '<span class="badge b-warn">Bağlanıyor</span>';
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

      // Hesaplar listesi + her hesapta ses kanalı seçimi ve kalıcı seste durma kontrolü
      const accList = document.getElementById("accountsList");
      if (!accounts.length) {
        accList.innerHTML = '<div class="sub">Henüz hesap eklenmedi. Token girip Hesabı Bağla butonuna basın.</div>';
      } else {
        accList.innerHTML = accounts.map((acc) => {
          const guilds = acc.guilds || [];
          const totalText = guilds.reduce((n, g) => n + (g.textChannels?.length || 0), 0);
          const totalVoice = guilds.reduce((n, g) => n + (g.voiceChannels?.length || 0), 0);

          const voiceOptions = [];
          for (const g of guilds) {
            for (const vc of (g.voiceChannels || [])) {
              const selected = acc.voiceChannelId === vc.id ? " selected" : "";
              voiceOptions.push(
                '<option value="' + escapeAttr(vc.id) + '" data-guild="' + escapeAttr(g.id) + '"' + selected + '>' +
                  escapeHtml(g.name + " / 🔊 " + vc.name) +
                '</option>'
              );
            }
          }

          const voiceBadge = acc.voiceStayEnabled
            ? (acc.voiceConnected
                ? '<span class="badge b-ok">Seste Kalıcı: #' + escapeHtml(acc.voiceChannelName || acc.voiceChannelId) + '</span>'
                : '<span class="badge b-warn">Sese Giriliyor: #' + escapeHtml(acc.voiceChannelName || acc.voiceChannelId) + '</span>')
            : '<span class="badge">Seste Değil</span>';

          return (
            '<div class="item" data-acc-id="' + escapeAttr(acc.id) + '">' +
              '<div class="item-top">' +
                '<div class="item-main">' +
                  '<div class="item-title">' + escapeHtml(acc.displayName || acc.label) + ' ' + statusBadge(acc.status) + ' ' + voiceBadge + '</div>' +
                  '<div class="sub">Sunucu: ' + guilds.length + ' • Chat: ' + totalText + ' • Ses: ' + totalVoice + '</div>' +
                '</div>' +
                '<div class="row-actions">' +
                  '<button type="button" data-acc-action="refresh" data-id="' + escapeAttr(acc.id) + '">Kanalları Çek</button>' +
                  '<button type="button" data-acc-action="reconnect" data-id="' + escapeAttr(acc.id) + '">Yeniden Bağla</button>' +
                  '<button type="button" class="danger" data-acc-action="delete" data-id="' + escapeAttr(acc.id) + '">Sil</button>' +
                '</div>' +
              '</div>' +
              '<div class="voice-box">' +
                '<div>' +
                  '<label>Ses Kanalı (Kapatana Kadar Seste Kalır)</label>' +
                  '<select class="voice-select" data-voice-select="' + escapeAttr(acc.id) + '">' +
                    (voiceOptions.length
                      ? voiceOptions.join("")
                      : '<option value="">Ses kanalı bulunamadı</option>') +
                  '</select>' +
                '</div>' +
                '<div class="row-actions">' +
                  '<button type="button" class="primary" data-acc-action="voice-join" data-id="' + escapeAttr(acc.id) + '">Sese Gir</button>' +
                  '<button type="button" class="danger" data-acc-action="voice-leave" data-id="' + escapeAttr(acc.id) + '">Sesten Çık</button>' +
                '</div>' +
              '</div>' +
            '</div>'
          );
        }).join("");
      }

      // Chat görev formundaki hesap -> sunucu -> chat kanalı seçimi
      const jobAccSel = document.getElementById("jobAccount");
      const prevAccId = jobAccSel.value;
      jobAccSel.innerHTML = accounts.map((a) =>
        '<option value="' + escapeAttr(a.id) + '">' + escapeHtml(a.displayName || a.label) + ' (' + escapeHtml(a.status) + ')</option>'
      ).join("");
      if (prevAccId && accounts.some((a) => a.id === prevAccId)) {
        jobAccSel.value = prevAccId;
      }
      populateGuildsForSelectedAccount();

      // Aktif chat görevleri listesi
      const jobsList = document.getElementById("jobsList");
      if (!jobs.length) {
        jobsList.innerHTML = '<div class="sub">Henüz chat gönderim kanalı yok. Yukarıdan hesap, sunucu ve chat kanalı seçip ekleyebilirsiniz.</div>';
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
                  '<div class="item-title">' + escapeHtml(accName) + ' • ' + escapeHtml(job.guildName) + ' / #' + escapeHtml(job.channelName) + ' ' + runBadge + ' ' + typingBadge + '</div>' +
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
              '<div class="voice-box">' +
                '<div>' +
                  '<label>Atma Hızı (ms)</label>' +
                  '<input type="number" min="200" step="100" value="' + job.delayMs + '" data-job-delay="' + escapeAttr(job.id) + '" />' +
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

    function populateGuildsForSelectedAccount() {
      const accId = document.getElementById("jobAccount").value;
      const guildSel = document.getElementById("jobGuild");
      const prevGuildId = guildSel.value;
      const acc = (latestState.accounts || []).find((a) => a.id === accId);
      const guilds = acc?.guilds || [];

      if (!guilds.length) {
        guildSel.innerHTML = '<option value="">Sunucu bulunamadı</option>';
      } else {
        guildSel.innerHTML = guilds.map((g) =>
          '<option value="' + escapeAttr(g.id) + '">' + escapeHtml(g.name) + ' (' + (g.textChannels?.length || 0) + ' chat)</option>'
        ).join("");
        if (prevGuildId && guilds.some((g) => g.id === prevGuildId)) {
          guildSel.value = prevGuildId;
        }
      }
      populateChannelsForSelectedGuild();
    }

    function populateChannelsForSelectedGuild() {
      const accId = document.getElementById("jobAccount").value;
      const guildId = document.getElementById("jobGuild").value;
      const chSel = document.getElementById("jobChannel");
      const prevChId = chSel.value;

      const acc = (latestState.accounts || []).find((a) => a.id === accId);
      const guild = (acc?.guilds || []).find((g) => g.id === guildId);
      const textChannels = guild?.textChannels || [];

      if (!textChannels.length) {
        chSel.innerHTML = '<option value="">Chat kanalı bulunamadı</option>';
        return;
      }

      chSel.innerHTML = textChannels.map((c) =>
        '<option value="' + escapeAttr(c.id) + '">#' + escapeHtml(c.name) + '</option>'
      ).join("");
      if (prevChId && textChannels.some((c) => c.id === prevChId)) {
        chSel.value = prevChId;
      }
    }

    document.getElementById("jobAccount").addEventListener("change", populateGuildsForSelectedAccount);
    document.getElementById("jobGuild").addEventListener("change", populateChannelsForSelectedGuild);

    document.getElementById("addAccountForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = document.getElementById("btnAddAccount");
      btn.disabled = true;
      try {
        const label = document.getElementById("accLabel").value;
        const token = document.getElementById("accToken").value;
        const res = await api("/api/accounts", "POST", { label, token });
        document.getElementById("accToken").value = "";
        latestState = res.state;
        renderAll();
        showToast("Hesap bağlandı, isim ve kanallar çekildi.", "ok");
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
        if (action === "refresh") {
          const res = await api("/api/accounts/" + encodeURIComponent(id) + "/refresh", "POST");
          latestState = res.state;
          renderAll();
          showToast("Sunucu, chat ve ses kanalları yenilendi.", "ok");
        } else if (action === "reconnect") {
          const res = await api("/api/accounts/" + encodeURIComponent(id) + "/reconnect", "POST");
          latestState = res.state;
          renderAll();
          showToast("Hesap yeniden bağlandı.", "ok");
        } else if (action === "voice-join") {
          const sel = document.querySelector('select[data-voice-select="' + cssEscape(id) + '"]');
          const channelId = sel ? sel.value : "";
          const opt = sel?.options?.[sel.selectedIndex];
          const guildId = opt ? opt.getAttribute("data-guild") : "";
          const res = await api("/api/accounts/" + encodeURIComponent(id) + "/voice/join", "POST", { channelId, guildId });
          latestState = res.state;
          renderAll();
          showToast("Ses kanalına girildi. Siz çıkarana kadar kalıcı olarak seste kalacak.", "ok");
        } else if (action === "voice-leave") {
          const res = await api("/api/accounts/" + encodeURIComponent(id) + "/voice/leave", "POST");
          latestState = res.state;
          renderAll();
          showToast("Ses kanalından çıkıldı.", "ok");
        } else if (action === "delete") {
          const res = await api("/api/accounts/" + encodeURIComponent(id), "DELETE");
          latestState = res.state;
          renderAll();
          showToast("Hesap silindi.", "ok");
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
        const guildId = document.getElementById("jobGuild").value;
        const channelId = document.getElementById("jobChannel").value;
        const delayMs = Number(document.getElementById("jobDelay").value) || 2500;
        const jitterMs = Number(document.getElementById("jobJitter").value) || 0;
        const typingEffect = document.getElementById("jobTyping").checked;

        const res = await api("/api/chat-jobs", "POST", {
          accountId,
          guildId,
          channelId,
          delayMs,
          jitterMs,
          typingEffect
        });
        latestState = res.state;
        renderAll();
        showToast("Chat kanalı eklendi (Durdurulmuş durumda). Başlatmak için Başlat butonuna basın.", "ok");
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
          showToast("Chat kanalı silindi.", "ok");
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
            action === "start" ? "Chat kanalı başlatıldı (Sonsuz döngü aktif)." :
            action === "stop" ? "Chat kanalı durduruldu." :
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
        if (res.errors && res.errors.length) {
          showToast(res.errors[0], "err");
        } else {
          showToast("Tüm chat kanalları başlatıldı (Sonsuz döngü aktif).", "ok");
        }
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
        showToast("Tüm chat kanalları durduruldu.", "ok");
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

app.listen(PORT, () => {
  addLog("success", `Discord panel aktif: http://localhost:${PORT}`);
});
