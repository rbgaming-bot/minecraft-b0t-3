const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const mineflayer = require('mineflayer');
const autoEat = require('mineflayer-auto-eat').plugin;
const http = require('http');

// ==========================================
// 0. CONFIGURATIE
// ==========================================
// De server lanceert de speler nu rechtstreeks in de game. De oude
// lobby -> kompas -> 'Kies je server'-menu flow bestaat niet meer en
// wordt daarom niet meer uitgevoerd. De bot logt zich in, spawnt
// direct in de game en teleport daarna naar de AFK-plek.
//
// De status-rapportage is ook hersteld: 'Op SMP' wordt nu bepaald
// door de werkelijke verbinding i.p.v. door het (niet meer
// gebruikte) lobby-menu, dus de logs kloppen weer met de realiteit.
const MC_HOST = process.env.MC_HOST;
const MC_PORT = parseInt(process.env.MC_PORT) || 25565;
const MC_USERNAME = process.env.MC_USERNAME;
const PROFILES_FOLDER = process.env.MC_PROFILES_FOLDER || './';
const HOME_COMMAND = (process.env.MC_HOME_COMMAND === undefined ? '/home afk2' : process.env.MC_HOME_COMMAND).trim();
const HOME_COMMAND_ENABLED = !/^(0|false|no|off)$/i.test(process.env.MC_HOME_COMMAND_ENABLED || 'true');
const MC_VERSION = process.env.MC_VERSION || '1.21.11';
// Identity waarmee prismarine-auth zijn token-cache benoemt. Standaard de
// MC_USERNAME, maar een oudere cache-set kan via deze knop hergebruikt worden.
const MC_AUTH_IDENTITY = process.env.MC_AUTH_IDENTITY || MC_USERNAME;
const SMP_COMMAND = (process.env.MC_SMP_COMMAND === undefined ? '/smp' : process.env.MC_SMP_COMMAND).trim();
const DUPLICATE_LOGIN_ACTION = (process.env.MC_DUPLICATE_LOGIN_ACTION || 'stop').toLowerCase();
const DUPLICATE_LOGIN_DELAY_MS = parseInt(process.env.MC_DUPLICATE_LOGIN_DELAY_MS || '900000');
const RECONNECT_DELAY_MS = parseInt(process.env.MC_RECONNECT_DELAY_MS || '10000');
const MAX_RECONNECT_DELAY_MS = parseInt(process.env.MC_MAX_RECONNECT_DELAY_MS || '120000');

// ==========================================
// 1. GEAVANCEERD LOGGING SYSTEEM (MET TIJDSTIPPEN)
// ==========================================
const logDir = path.join(__dirname, 'logs');

try {
  if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
} catch (e) {
  // Logging naar bestand mag de bot nooit laten crashen.
}

const logFile = path.join(logDir, 'bot.log');

function getFormattedTimestamp() {
  return new Date().toISOString().replace('T', ' ').substring(0, 19);
}

function logNaarBestand(bericht) {
  try {
    fs.appendFileSync(logFile, `[${getFormattedTimestamp()}] ${bericht}\n`);
  } catch (e) {
    // Voorkom crash als schrijven faalt
  }
}

const origineleConsoleLog = console.log;
console.log = function (...args) {
  const tekst = args.join(' ');
  origineleConsoleLog.apply(console, args);
  logNaarBestand(tekst);
};

// ==========================================
// 2. HTTP-SERVER VOOR RAILWAY
// ==========================================
const PORT = process.env.PORT || 8080;
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Minecraft AFK Bot is actief!\n');
}).listen(PORT, () => {
  console.log(`[HTTP] Health-check server luistert op poort ${PORT}`);
});

console.log("[SYSTEM] Railway script is gestart. Bezig met opstarten van de bot...");

// ==========================================
// 3. STATE
// ==========================================
let bot = null;
let isOpSmp = false;             // staat de bot in de game (SMP)?
let spawnCount = 0;              // 1e spawn = lobby (legacy), 2e+ spawn = game
let statusInterval = null;
let reconnectTimer = null;
let watchdogTimer = null;
let reconnectAttempt = 0;
let shuttingDown = false;
let lobbyMenuGezien = false;
let homeCommandVerzonden = false;
let smpCommandoVerzonden = false;
let spawnPositie = null;
let afkPlekBevestigd = false;
let watchdogPogingen = 0;
let laatsteActiviteit = new Date();

function positie() {
  if (!bot || !bot.entity) return 'Onbekend';
  const p = bot.entity.position;
  return `X: ${Math.round(p.x)}, Y: ${Math.round(p.y)}, Z: ${Math.round(p.z)}`;
}

// Echte verbindingsstatus: na een 'end' blijft bot.player immers staan,
// waardoor de status-timer anders blijft loggen alsof de bot online is.
function isVerbonden() {
  try {
    if (!bot || !bot.player || !bot._client || !bot._client.socket) return false;
    if (bot._client.socket.destroyed || bot._client.socket.writableEnded) return false;
    return true;
  } catch (e) {
    return false;
  }
}

// Teleporteert naar de AFK-plek (3 seconden stilstaan).
function stuurHomeCommand() {
  if (homeCommandVerzonden) return;
  homeCommandVerzonden = true;

  if (!HOME_COMMAND_ENABLED) {
    console.log("[SMP] Home-commando overgeslagen (MC_HOME_COMMAND_ENABLED=false).");
    return;
  }
  if (!HOME_COMMAND) {
    console.log("[SMP] Geen home-commando ingesteld.");
    return;
  }

  const vooraf = positie();
  setTimeout(() => {
    try {
      bot.chat(HOME_COMMAND);
      console.log(`[SMP] Commando verzonden: ${HOME_COMMAND} (Start 3 seconden stilstaan voor teleportatie)`);
      setTimeout(() => {
        const na = positie();
        console.log(`[SMP] Positie na teleportatie: ${na} (was ${vooraf})`);
        if (na !== vooraf) afkPlekBevestigd = true;
      }, 6000);
    } catch (err) {
      console.log("[SMP] Fout bij verzenden home-commando:", err.message);
    }
  }, 2000);
}

// Watchdog: blijft de bot op dezelfde plek staan, dan is de teleport naar de
// AFK-plek mislukt. Dan proberen we het commando nog een keer.
function startWatchdog() {
  if (watchdogTimer) clearTimeout(watchdogTimer);
  watchdogTimer = setTimeout(() => {
    if (shuttingDown) return;
    if (afkPlekBevestigd) {
      console.log('[WATCHDOG] Bot staat op de AFK-plek; geen actie nodig.');
      return;
    }
    watchdogPogingen += 1;
    if (watchdogPogingen > 3) {
      console.log('[WATCHDOG] Meer dan 3 pogingen; stop met teleport proberen.');
      return;
    }
    const huidig = positie();
    console.log(`[WATCHDOG] Bot staat op ${huidig}; teleport opnieuw proberen (poging ${watchdogPogingen}).`);
    homeCommandVerzonden = false;
    stuurHomeCommand();
  }, 120000);
  if (watchdogTimer.unref) watchdogTimer.unref();
}

// ==========================================
// 4. BOT INITIALISATIE
// ==========================================
// prismarine-auth noemt zijn cache-bestanden naar een hash van de identity
// (`${sha1(username).substr(0,6)}_<flow>-cache.json`). Als de identity in de
// environment verandert, blijft de bestaande token-cache op het volume dus
// onbereikbaar en vraagt de bot elke start opnieuw om een device-code. Deze
// functie hernoemt een bestaande cache naar de hash die de huidige identity
// verwacht, zodat de bot zonder handmatige sign-in inlogt.
function herstelTokenCache() {
  try {
    console.log('[CACHE] Zoeken naar token-cache in ' + PROFILES_FOLDER + ' (identity ' + MC_AUTH_IDENTITY + ')');
    if (!fs.existsSync(PROFILES_FOLDER)) {
      console.log('[CACHE] Map ' + PROFILES_FOLDER + ' bestaat niet - geen cache beschikbaar.');
      return;
    }
    const verwacht = crypto.createHash('sha1').update(MC_AUTH_IDENTITY || '', 'binary').digest('hex').substr(0, 6);
    const regex = /^[0-9a-f]{6}_(live|msal|sisu|xbl|bed|mca|mcs|pfb)-cache\.json$/;
    const bestanden = fs.readdirSync(PROFILES_FOLDER).filter(f => regex.test(f));
    console.log('[CACHE] ' + bestanden.length + ' cache-bestand(en) gevonden, verwachte hash ' + verwacht);
    if (!bestanden.length) {
      console.log('[CACHE] Geen bruikbare token-cache in ' + PROFILES_FOLDER);
      return;
    }
    const eigen = bestanden.filter(f => f.startsWith(verwacht + '_'));
    if (eigen.length === bestanden.length) {
      console.log('[CACHE] Token-cache aanwezig voor identity ' + MC_USERNAME + ' (' + eigen.length + ' bestanden)');
      return;
    }
    // LET OP: geen cache-bestanden tussen verschillende hashes kopiëren; dat mengt
    // token-sets van twee accounts en breekt de sign-in.
    // NOOIT losse cache-bestanden uit verschillende hashes mengen: een set hoort
    // bij een Microsoft-account. Liever een nieuwe sign-in dan een gebroken set.
    const perHash = {};
    for (const f of bestanden) {
      const hash = f.split('_')[0];
      perHash[hash] = perHash[hash] || [];
      perHash[hash].push(f.split('_')[1]);
    }
    for (const hash of Object.keys(perHash)) {
      console.log('[CACHE] hash ' + hash + ' bevat: ' + perHash[hash].join(', '));
    }
    if (!Object.keys(perHash).includes(verwacht)) {
      console.log('[CACHE] Geen cache voor identity ' + verwacht + '; een nieuwe sign-in is nodig.');
    }
  } catch (err) {
    console.log('[CACHE] Kan token-cache niet herstellen:', err.message);
  }
}

function createBot() {
  if (shuttingDown) return;

  const newBot = mineflayer.createBot({
    host: MC_HOST,
    port: MC_PORT,
    username: MC_AUTH_IDENTITY,
    auth: 'microsoft',
    version: MC_VERSION,
    // Device-code flow: toon link + code duidelijk in de logs zodat er ingelogd kan worden.
    onMsaCode: (code) => {
      const link = code.verification_uri || code.verificationUri || 'https://www.microsoft.com/link';
      console.log('[SIGN IN VEREIST] Open ' + link + ' en gebruik code ' + (code.user_code || code.userCode || '?'));
    },
    // De token-cache moet op het Railway-volume staan (/app/.mcauth),
    // anders is er na elke redeploy opnieuw een Microsoft-sign-in nodig.
    profilesFolder: PROFILES_FOLDER
  });

  bot = newBot;
  bot.loadPlugin(autoEat);

  newBot.on('login', () => {
    console.log("[AUTH] SUCCESS: Ingelogd bij Microsoft/Minecraft!");
  });

  newBot.on('spawn', () => {
    spawnCount += 1;
    spawnPositie = positie();
    afkPlekBevestigd = false;
    watchdogPogingen = 0;
    console.log(`[GAME] Bot is ingelogd als ${bot && bot.username ? bot.username : 'onbekend'} (spawn #${spawnCount}) op ${spawnPositie}`);

    if (spawnCount === 1) {
      // Eerste spawn. Bij de nieuwe serverflow is dit al de game; bij de
      // oude lobby-flow opent hier het server-keuze-menu.
      setTimeout(() => {
        if (lobbyMenuGezien) {
          console.log("[LOBBY] Er opende een server-keuze-menu; de pickaxe-actie wordt afgehandeld.");
          return;
        }
        isOpSmp = true;
        console.log("[SMP] Direct in de game geland (geen lobby-menu meer nodig).");
        stuurHomeCommand();
        startWatchdog();
      }, 5000);

      // De server kent mogelijk een /smp-commando om naar de game te gaan.
      setTimeout(() => {
        if (smpCommandoVerzonden || !SMP_COMMAND) return;
        smpCommandoVerzonden = true;
        try {
          bot.chat(SMP_COMMAND);
          console.log(`[SMP] Commando verzonden: ${SMP_COMMAND}`);
        } catch (err) {
          console.log("[SMP] Fout bij verzenden commando:", err.message);
        }
      }, 2000);
    } else {
      // Tweede spawn = de bot is van de lobby naar de SMP verplaatst.
      isOpSmp = true;
      console.log("[SMP] Verplaatst naar de game (SMP).");
      stuurHomeCommand();
      startWatchdog();
    }

    // Auto-eat: eet automatisch vlees zodat de bot niet afgekapt wordt.
    try {
      if (bot.autoEat) {
        bot.autoEat.options.bannedFood = [];
        bot.autoEat.options.eatingTimeout = 3000;
        bot.autoEat.enable();
        console.log("[AUTOEAT] Auto-eat succesvol ingeschakeld. Zoekt automatisch naar vlees in de inventory.");
      }
    } catch (e) {
      console.log("[AUTOEAT] Fout bij inschakelen auto-eat:", e);
    }
  });

  // Fallback voor servers die toch een 'Kies je server'-menu tonen.
  newBot.on('windowOpen', async (window) => {
    if (isOpSmp) return;
    lobbyMenuGezien = true;
    console.log("[MENU] Server-keuze menu ('Kies je server') is geopend.");

    try {
      let targetSlot = window.slots.findIndex(item => item && item.name && item.name.includes('pickaxe'));

      if (targetSlot === -1 || targetSlot === null) {
        targetSlot = 13;
        console.log("[MENU] Pickaxe niet op naam gevonden, geklikt op fallback slot 13.");
      } else {
        console.log(`[MENU] Pickaxe (houweel) gevonden op slot ${targetSlot}!`);
      }

      await bot.clickWindow(targetSlot, 0, 0);
      console.log(`[MENU] Actie: Geklikt op de pickaxe in slot ${targetSlot}. Bezig met doorsturen naar de game...`);
    } catch (err) {
      console.log("[FATALE FOUT] Fout tijdens klikken op de pickaxe in het menu:", err);
    }
  });

  // Auto-eat logs
  newBot.on('autoeat_started', (item) => {
    console.log(`[AUTOEAT] Honger gedetecteerd! Bot is begonnen met het eten van vlees/food: ${item.name}`);
  });

  newBot.on('autoeat_stopped', () => {
    console.log("[AUTOEAT] Bot is klaar met eten en heeft zijn honger gestild.");
  });

  // Doodsoorzaak & chatscan
  newBot.on('death', () => {
    console.log(`[DOOD] 💀 De bot is doodgegaan op coördinaten [${positie()}]!`);
  });

  newBot.on('chat', (username, message) => {
    try {
      const msgLd = message.toLowerCase();
      // Bevestiging vanuit de server dat we op de SMP/AFK-plek staan.
      if (!isOpSmp && (msgLd.includes('teleport') || msgLd.includes('afk') || msgLd.includes('home'))) {
        console.log(`[SMP] Bevestiging vanuit de server: "${message}" -> de bot staat op de SMP/AFK-plek.`);
        isOpSmp = true;
        afkPlekBevestigd = true;
      }
      const naam = bot && bot.username ? bot.username.toLowerCase() : '';
      if (naam && msgLd.includes(naam) && (msgLd.includes('slain') || msgLd.includes('killed') || msgLd.includes('died') || msgLd.includes('vermoord') || msgLd.includes('dood'))) {
        console.log(`[DOODSBERICHT CHAT] Doodsoorzaak ontdekt in chat: "${message}" (Betrokken speler/entiteit: ${username})`);
      }
    } catch (e) {
      // chat-parser mag nooit de bot laten crashen
    }
  });

  // Kicks opvangen (inclusief duplicate login)
  newBot.on('kicked', (reason) => {
    console.log(`[GEKICKT] Bot is gekickt van de server. Reden:`, JSON.stringify(reason));
    const redenTekst = JSON.stringify(reason).toLowerCase();

    if (redenTekst.includes('duplicate_login')) {
      if (DUPLICATE_LOGIN_ACTION === 'reconnect') {
        console.log(`[GEKICKT] ⚠️ Dubbele login gedetecteerd! Opnieuw verbinden over ${Math.round(DUPLICATE_LOGIN_DELAY_MS / 1000)}s.`);
        scheduleReconnect(DUPLICATE_LOGIN_DELAY_MS);
        return;
      }
      console.log("[GEKICKT] ⚠️ Dubbele login gedetecteerd! Hetzelfde Minecraft-account is elders ingelogd (vaak je eigen lokale client); de bot stopt en Railway herstart hem.");
      console.log("[GEKICKT] Tip: zet MC_DUPLICATE_LOGIN_ACTION=reconnect om automatisch terug te komen.");
      if (statusInterval) clearInterval(statusInterval);
      try { bot.quit(); } catch (e) { /* ignore */ }
      // Exit met code 1 (niet 0): Railway herstart de container dan opnieuw
      // (restartPolicy ON_FAILURE). Met exit code 0 bleef de bot stil liggen.
      process.exit(1);
    }
  });

  newBot.on('error', (err) => {
    const melding = err && err.message ? err.message : String(err);
    console.log(`[CRASH/FOUT] ❌ Er is een fatale fout/crash opgetreden:`, melding);

    // Een mislukte Microsoft-sign-in (afgelopen device-code of time-out) mag de bot
    // niet stil laten staan: dan vraagt de bot opnieuw om een nieuwe code.
    if (/authentication failed|device code has expired|timed out|device_code/i.test(melding)) {
      console.log('[AUTH-HERSTEL] Sign-in mislukt; nieuwe device-code aanvragen over 30s.');
      try { bot.quit(); } catch (e) { /* ignore */ }
      scheduleReconnect(30000);
    }
  });

  newBot.on('end', (reason) => {
    console.log(`[VERBINDING VERBROKEN] De verbinding is verbroken. Reden: ${reason}`);
    isOpSmp = false;
    homeCommandVerzonden = false;
    smpCommandoVerzonden = false;
    if (!shuttingDown) scheduleReconnect();
  });

  newBot.on('game_state_change', () => {
    laatsteActiviteit = new Date();
  });
}

// ==========================================
// 5. STATUS-TIMER + HERVERBINDEN
// ==========================================
function startStatusTimer() {
  if (statusInterval) return;
  statusInterval = setInterval(() => {
    if (!bot || !bot.player) return;
    const gezondheid = bot.health !== undefined ? bot.health : 'Onbekend';
    const voedsel = bot.food !== undefined ? bot.food : 'Onbekend';
    const online = isVerbonden();
    const minuten = Math.round((Date.now() - laatsteActiviteit.getTime()) / 60000);
    console.log(`[STATUS-UPDATE 5M] Positie: [${positie()}] | Gezondheid: ${gezondheid}/20 | Voedsel: ${voedsel}/20 | Op SMP: ${isOpSmp} | Verbonden: ${online ? 'ja' : 'nee'} | Laatste activiteit: ${minuten} min geleden`);
  }, 5 * 60 * 1000);
}

function scheduleReconnect(vasteDelayMs) {
  if (shuttingDown) return;
  if (reconnectTimer) return;

  let delay;
  if (vasteDelayMs) {
    delay = vasteDelayMs;
  } else {
    reconnectAttempt += 1;
    delay = Math.min(MAX_RECONNECT_DELAY_MS, RECONNECT_DELAY_MS * Math.pow(2, Math.min(reconnectAttempt - 1, 4)));
  }

  console.log(`[VERBINDING] Opnieuw verbinden over ${Math.round(delay / 1000)}s (poging ${reconnectAttempt})`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    createBot();
  }, delay);
  if (reconnectTimer.unref) reconnectTimer.unref();
}

function shutdown(signaal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[SYSTEM] ${signaal} ontvangen, netjes afsluiten...`);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (watchdogTimer) clearTimeout(watchdogTimer);
  if (statusInterval) clearInterval(statusInterval);
  try { bot && bot.quit(); } catch (e) { /* ignore */ }
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// ==========================================
// 6. POTION-DRINKEN & AUTO-GG (GECOMBINEERD)
// ==========================================
let isDrinking = false;          
let lastVictoryAt = 0;           
const VICTORY_LOCKOUT_MS = 30 * 1000;
let ggCooldown = false;

async function drinkOminousBottle() {
  if (!bot || !bot.inventory || isDrinking) return;
  isDrinking = true;

  try {
    const bottle = bot.inventory.items().find(item => item.name.includes('ominous_bottle'));

    if (!bottle) {
      console.log('Geen Ominous Bottles meer gevonden in de inventory.');
      return;
    }

    await bot.equip(bottle, 'hand');
    console.log('Ominous Bottle vastgepakt, bezig met drinken...');

    bot.activateItem();
    await new Promise(resolve => setTimeout(resolve, 2000));
    bot.deactivateItem();

    console.log('Ominous Bottle succesvol gedronken!');
  } catch (err) {
    console.log('Fout bij het drinken van de Ominous Bottle:', err.message);
    try { bot.deactivateItem(); } catch (e) {}
  } finally {
    isDrinking = false;
  }
}

function checkRaidVictory(text) {
  if (!text) return;
  if (!text.toLowerCase().includes('raid - victory')) return;

  const nu = Date.now();
  if (nu - lastVictoryAt < VICTORY_LOCKOUT_MS) return;
  lastVictoryAt = nu;

  console.log('[POTION] Raid - Victory gedetecteerd!');
  drinkOminousBottle().catch(err => console.log('Fout bij victory-drinken:', err.message));
}

let victoryListenersBot = null;

function startPotionTimer() {
  if (!bot || victoryListenersBot === bot) return; 
  victoryListenersBot = bot;

  console.log('[POTION] Wacht op "Raid - Victory" om een Ominous Bottle te drinken.');

  // Bossbar voor raids
  bot.on('bossBarCreated', (bar) => checkRaidVictory(bar.title.toString()));
  bot.on('bossBarUpdated', (bar) => checkRaidVictory(bar.title.toString()));

  // Centrale bericht-listener voor zowel Raid Victory als Auto-GG
  bot.on('message', (jsonMsg) => {
    const rawText = jsonMsg.toString().replace(/§[0-9a-fk-or]/gi, '').trim();
    if (!rawText) return;

    // 1. Check Raid Victory in chat
    checkRaidVictory(rawText);

    // 2. Check GG-wave
    const lowerMsg = rawText.toLowerCase();
    if (lowerMsg.includes('gg wave') && (lowerMsg.includes('typ gg') || lowerMsg.includes('shards'))) {
      if (ggCooldown) return;
      ggCooldown = true;

      const delay = Math.floor(Math.random() * 1200) + 600;

      setTimeout(() => {
        bot.chat('GG');
        console.log('>>> GG Wave gedetecteerd! "GG" verstuurd.');
      }, delay);

      setTimeout(() => {
        ggCooldown = false;
      }, 15000);
    }
  });
}
// ==========================================
// 8. OPSTARTEN
// ==========================================
herstelTokenCache();
startStatusTimer();
createBot();
