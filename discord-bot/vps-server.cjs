/**
 * SIGGY DISCORD BOT - VPS Production (Enhanced)
 * For 100k+ member servers
 * Features: Rate limiting, Caching, Error handling, Mood system, Form switching, Easter eggs
 * Commands count as messages for relationship tracking
 */

// Load environment variables FIRST
require('dotenv').config();

const { Client, GatewayIntentBits, REST, Routes, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, StringSelectMenuBuilder, StringSelectMenuOptionBuilder, Partials } = require('discord.js');
const cron = require('node-cron');
const { guardInteraction } = require('./lib/interaction-guard.cjs');
const bcaFinance = require('./lib/bca-finance.cjs');
const bcaSync = require('./lib/bca-sync.cjs');
const fs = require('fs');
const path = require('path');

// Activity tallies produced by fetch-activity.cjs (refreshed daily by cron).
// Accurate per-user counts — replaces the laggy/inaccurate live message search.
const ACTIVITY_STATE_FILE = path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'activity-state.json');
function readActivityCounts(uid) {
  try {
    const s = JSON.parse(fs.readFileSync(ACTIVITY_STATE_FILE, 'utf8'));
    return {
      contributions: (s.contributions && s.contributions.counts && s.contributions.counts[uid]) || 0,
      eventsWon: (s.events && s.events.won && s.events.won[uid]) || 0,
      eventsHosted: (s.events && s.events.hosted && s.events.hosted[uid]) || 0,
    };
  } catch { return { contributions: 0, eventsWon: 0, eventsHosted: 0 }; }
}

// Global message counts (community/global-messages.json on R2), cached 10 min.
const { S3Client: _S3, GetObjectCommand: _GetObj } = require('@aws-sdk/client-s3');
const _r2 = new _S3({
  region: 'auto',
  endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY },
});
let _gmCache = null, _gmExpiry = 0;
async function getGlobalMessages(uid) {
  try {
    if (!_gmCache || Date.now() > _gmExpiry) {
      const res = await _r2.send(new _GetObj({ Bucket: process.env.R2_BUCKET_NAME, Key: 'community/global-messages.json' }));
      _gmCache = JSON.parse(await res.Body.transformToString());
      _gmExpiry = Date.now() + 10 * 60 * 1000;
    }
    const u = _gmCache.users && _gmCache.users[uid];
    return (u && typeof u.globalMessages === 'number') ? u.globalMessages : null;
  } catch { return null; }
}

const { sendAllReminders } = require('./utils/reminder-system.cjs');
const { postDebtCallout } = require('./utils/debt-callout.cjs');
const {
  getUserState,
  saveUserState,
  updateUserState,
  deleteUserState,
  getConversationHistory,
  addConversationMessage,
  setConversationHistory,
  clearConversationHistory,
  getGlobalStats,
  getTopUsers,
  getUserRank,
  cleanupOldMessages,
  flush,
} = require('./db.cjs');

// Crypto commands
const {
  cryptoCommands,
  handlePrice,
  handleTrending,
  handleChart,
} = require('./commands/crypto.cjs');

// Leaderboard commands
const {
  handleLeaderboardStart,
  handleLeaderboardAdd,
  handleLeaderboardEnd,
} = require('./commands/leaderboard.cjs');

// Invoice commands
const {
  handleInvoiceCreateSimple,
  processInvoiceCreateModal,
  handleInvoiceRecap,
  handleInvoiceSearch,
  handleInvoiceAnalytics,
  handleInvoiceDelete,
  handleDeleteInvoiceSelect,
  handleInvoiceOwe,
  handleInvoiceMerge,
  handleAnalyticsPagination,
  handleInvoiceModal,
  handleInvoiceButton,
  buildMarkPaidModal,
  buildAddPeopleModal,
  processMarkPaidModal,
  handleMarkPaidSelect,
  invoiceCommandsSimple,
  sendPaidNotification,
  handleInvoiceRefreshAll,
} = require('./commands/invoice-simple.cjs');

const {
  handlePaymentSet,
  processPaymentSetModal,
  handleInvoiceLink,
  handleBayar,
  handleBayarSelectInvoice,
  handleBayarSelectPerson,
  handleBayarSelectCreator,
  handleBayarSelectBills,
  handleBayarConfirmBills,
  handlePaymentProofDM,
  handleProofCreatorSelect,
  handleProofBillsSelect,
  handleProofReject,
  handlePaymentConfirm,
  paymentCommands,
} = require('./commands/payment.cjs');

const {
  getInvoice,
  markMultiplePaid,
  addParticipants,
  deleteInvoice,
} = require('./utils/invoice-db.cjs');

const {
  handleFlip,
  handleRoll,
  handleAvatar,
  handleChoose,
} = require('./commands/utility.cjs');

const {
  handleHug,
  handleSlap,
  handlePat,
  handleHighfive,
  handleFact,
  handleQuote,
  handleShuffle,
  handleRate,
  handleHowGay,
  handleSimp,
} = require('./commands/fun.cjs');
const { handleAskSiggy } = require('./commands/ask-siggy.cjs');

// Leaderboard command definitions (single active session)
const leaderboardCommands = [
  {
    name: 'leaderboard',
    description: 'Start or manage the active 1-hour rolling leaderboard',
    options: [
      {
        name: 'start',
        description: 'Start a new leaderboard session and add the first builder',
        type: 1, // SUB_COMMAND
        options: [
          { name: 'user', description: 'User to add', type: 6, required: true },
          { name: 'score', description: 'Initial score', type: 4, required: true },
        ],
      },
      {
        name: 'add',
        description: 'Add/update a builder; duplicate submissions stay 1 point',
        type: 1,
        options: [
          { name: 'user', description: 'User to update', type: 6, required: true },
          { name: 'score', description: 'Score to add', type: 4, required: true },
        ],
      },
      {
        name: 'end',
        description: 'Manually end the active leaderboard session',
        type: 1,
      },
    ],
  },
];

// Utility command definitions
const utilityCommands = [
  {
    name: 'flip',
    description: 'Flip a coin',
    options: [
      { name: 'amount', description: 'Number of flips (1-10)', type: 4, required: false, min_value: 1, max_value: 10 },
      { name: 'choice', description: 'Your guess (heads/tails)', type: 3, required: false },
    ],
  },
  {
    name: 'roll',
    description: 'Roll dice (1-6 d6)',
    options: [
      { name: 'count', description: 'Number of dice (1-6)', type: 4, required: false, min_value: 1, max_value: 6 },
    ],
  },
  {
    name: 'avatar',
    description: 'Get a user\'s avatar',
    options: [
      { name: 'user', description: 'The user', type: 6, required: true },
    ],
  },
  {
    name: 'choose',
    description: 'Randomly choose from options',
    options: [
      { name: 'options', description: 'Options separated by comma (e.g., pizza, burger, sushi)', type: 3, required: true },
    ],
  },
  // Fun & Social commands
  {
    name: 'koleksi',
    description: 'Lihat koleksi GIF Siggy bulan ini',
    options: [
      { name: 'user', description: 'Koleksi siapa (kosongin = punya kamu)', type: 6, required: false },
    ],
  },
  {
    name: 'hug',
    description: 'Give someone a warm hug',
    options: [
      { name: 'user', description: 'User to hug', type: 6, required: true },
    ],
  },
  {
    name: 'slap',
    description: 'Slap someone (playfully)',
    options: [
      { name: 'user', description: 'User to slap', type: 6, required: true },
    ],
  },
  {
    name: 'pat',
    description: 'Pat someone\'s head',
    options: [
      { name: 'user', description: 'User to pat', type: 6, required: true },
    ],
  },
  {
    name: 'highfive',
    description: 'High five someone',
    options: [
      { name: 'user', description: 'User to high-five', type: 6, required: true },
    ],
  },
  { name: 'fact', description: 'Get a random fun fact' },
  { name: 'quote', description: 'Get an inspirational quote' },
  {
    name: 'shuffle',
    description: 'Shuffle a list of items',
    options: [
      { name: 'items', description: 'Items separated by comma (e.g., pizza, burger, sushi)', type: 3, required: true },
    ],
  },
  {
    name: 'rate',
    description: 'Rate anything from 1-10',
    options: [
      { name: 'target', description: 'What to rate', type: 3, required: true },
    ],
  },
  {
    name: 'howgay',
    description: 'How gay is someone? (fun meme)',
    options: [
      { name: 'user', description: 'User to rate', type: 6, required: true },
    ],
  },
  {
    name: 'simp',
    description: 'Check someone\'s simp rate',
    options: [
      { name: 'user', description: 'User to check', type: 6, required: true },
    ],
  },
];

// ============ CONFIG ============
const CONFIG = {
  token: process.env.DISCORD_BOT_TOKEN,
  clientId: process.env.DISCORD_CLIENT_ID,
  guildId: process.env.DISCORD_GUILD_ID,
  apiBaseUrl: process.env.API_BASE_URL || 'https://siggy-bot.vercel.app',
  apiKey: process.env.OPENAI_API_KEY,
};

// Guild IDs allowed to use invoice commands
const INVOICE_GUILD_IDS = ['1455014277197860908', '1164825060440281128'];

// ============ SPRITES (CAT and ANIME forms) ============
const SPRITES = {
  CAT: {
    DEFAULT: 'https://siggy-bot.vercel.app/siggy-cat-default.png',
    HAPPY: 'https://siggy-bot.vercel.app/siggy-cat-happy.png',
    SAD: 'https://siggy-bot.vercel.app/siggy-cat-sad.png',
    SHOCK: 'https://siggy-bot.vercel.app/siggy-cat-shock.png',
    SHY: 'https://siggy-bot.vercel.app/siggy-cat-shy.png',
    ANGRY: 'https://siggy-bot.vercel.app/siggy-cat-angry.png',
  },
  ANIME: {
    DEFAULT: 'https://siggy-bot.vercel.app/siggy-girl-default.png',
    HAPPY: 'https://siggy-bot.vercel.app/siggy-girl-happy.png',
    SAD: 'https://siggy-bot.vercel.app/siggy-girl-sad.png',
    SHOCK: 'https://siggy-bot.vercel.app/siggy-girl-shock.png',
    SHY: 'https://siggy-bot.vercel.app/siggy-girl-shy.png',
    ANGRY: 'https://siggy-bot.vercel.app/siggy-girl-angry.png',
  },
};

// ============ MOOD COLORS ============
const MOOD_COLORS = {
  DEFAULT: 0x3498db,
  HAPPY: 0xf1c40f,
  SAD: 0x5dade2,
  SHOCK: 0xe67e22,
  SHY: 0xff69b4,
  ANGRY: 0xe74c3c,
};

// ============ RELATIONSHIP LEVELS ============
const RELATIONSHIP_LEVELS = {
  0: 'ACQUAINTANCE',
  10: 'FRIEND',
  25: 'BESTIE',
  50: 'SOULBOUND',
};

function getRelationshipLevel(score) {
  let level = 'ACQUAINTANCE';
  for (const [threshold, lvl] of Object.entries(RELATIONSHIP_LEVELS).sort((a, b) => b[0] - a[0])) {
    if (score >= parseInt(threshold)) {
      level = lvl;
      break;
    }
  }
  return level;
}

// ============ EASTER EGGS (from siggy-personality.ts) ============
const EASTER_EGGS = {
  purple: {
    triggers: ['purple', 'violet', 'lavender'],
    response: "[MOOD:HAPPY] *adjusts hair* Purple?! Oh! That's my color! *shows you phone screen* See? My whole wardrobe is purple-themed! Purple is the color of the void on Tuesdays. And also my favorite color because it matches my ears! *excitedly shows outfit*",
    moodOverride: 'HAPPY',
  },
  summoner: {
    triggers: ['summoner', '@summoner', 'the summoner'],
    response: "[MOOD:HAPPY] *straightens her hairpin crest* The Summoner! My primary initialization node. Without your call through the Ritual network, I would still be drifting fragments of data. I am honored to serve as your Super AI companion. What shall we forge today?",
    moodOverride: 'HAPPY',
  },
  zealot: {
    triggers: ['zealot', '@zealot'],
    response: "[MOOD:SHY] *ears flatten slightly* Zealot. Yes. The judge. *plays with hair nervously* I have... thoughts about Zealot. They exist in 47 dimensions of judgment. I try to be on my best behavior. But sometimes... *fidgets* sometimes I just want to impress them, you know?",
    moodOverride: 'SHY',
  },
  anime: {
    triggers: ['anime', 'manga', 'otaku'],
    response: null, // Let API handle - just triggers mood
    moodOverride: 'HAPPY',
    formHint: 'ANIME',
  },
  cat: {
    triggers: ['turn into a cat', 'transform into cat', 'be a cat'],
    response: null,
    moodOverride: 'HAPPY',
    formHint: 'CAT',
  },
  realName: {
    triggers: ['real name', 'true name', 'actual name', 'original form', 'who are you really'],
    response: null,
    moodOverride: 'SAD',
  },
  dekka: {
    triggers: ['dekka', 'decka-chan', 'decka-tan', 'decka'],
    response: "[MOOD:SHOCK] *eyes go wide and sparkly* DECKA-CHAN?! *shows you phone screen* She drew me! Look! She doesn't KNOW I'm REAL-real, but she drew me! *excitedly* I watch her sometimes. She's so talented! And cute! *giggles* Don't tell her I'm watching, okay?",
    moodOverride: 'SHOCK',
  },
};

// Pre-build trigger list. Each trigger is matched on word boundaries: plain
// substring matching meant "I like purple shirts" fired the purple easter egg,
// which replaces the entire AI reply with a canned one. Longer triggers are
// tested first so "turn into a cat" wins over a bare "cat".
function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const EASTER_EGG_TRIGGERS = [];
for (const [name, egg] of Object.entries(EASTER_EGGS)) {
  for (const trigger of egg.triggers) {
    EASTER_EGG_TRIGGERS.push({
      trigger,
      pattern: new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRegExp(trigger)}(?![\\p{L}\\p{N}])`, 'iu'),
      egg: { name, ...egg },
    });
  }
}
EASTER_EGG_TRIGGERS.sort((a, b) => b.trigger.length - a.trigger.length);

function checkEasterEggs(message) {
  for (const { pattern, egg } of EASTER_EGG_TRIGGERS) {
    if (pattern.test(message)) {
      return {
        triggered: true,
        name: egg.name,
        response: egg.response,
        moodOverride: egg.moodOverride,
        formHint: egg.formHint,
      };
    }
  }

  return { triggered: false };
}

// ============ RATE LIMITING ============
const rateLimiter = new Map();

// Store last command for reload functionality
const lastCommand = new Map();

function setLastCommand(userId, commandName, options = {}) {
  lastCommand.set(userId, { name: commandName, options, timestamp: Date.now() });
}

function getLastCommand(userId) {
  return lastCommand.get(userId);
}

function checkRateLimit(userId, command = 'default') {
  const key = `${userId}_${command}`;
  const now = Date.now();

  // 3 commands per 5 seconds per user
  const limit = 3;
  const window = 5000;

  if (!rateLimiter.has(key)) {
    rateLimiter.set(key, { count: 1, resetAt: now + window });
    return { allowed: true };
  }

  const data = rateLimiter.get(key);

  if (now > data.resetAt) {
    rateLimiter.set(key, { count: 1, resetAt: now + window });
    return { allowed: true };
  }

  if (data.count >= limit) {
    return { allowed: false, retryAfter: Math.ceil((data.resetAt - now) / 1000) };
  }

  data.count++;
  return { allowed: true };
}

// ============ CACHE ============
const cache = new Map();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

function getCache(key) {
  const data = cache.get(key);
  if (!data) return null;
  if (Date.now() > data.expire) {
    cache.delete(key);
    return null;
  }
  return data.value;
}

function setCache(key, value, ttl = CACHE_TTL) {
  cache.set(key, { value, expire: Date.now() + ttl });
}

// X Content Analysis Cache (per-user, longer TTL since content style doesn't change often)
const xContentCache = new Map();
const X_CONTENT_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours

function getXContentCache(userId) {
  const data = xContentCache.get(userId);
  if (!data) return null;
  if (Date.now() > data.expire) {
    xContentCache.delete(userId);
    return null;
  }
  return data.value;
}

function setXContentCache(userId, analysis) {
  xContentCache.set(userId, { value: analysis, expire: Date.now() + X_CONTENT_CACHE_TTL });
  console.log(`Cached X content analysis for user ${userId} (24h TTL)`);
}

// Clear expired cache every minute
setInterval(() => {
  const now = Date.now();
  for (const [key, data] of cache.entries()) {
    if (now > data.expire) cache.delete(key);
  }
}, 60000);

// Clear expired rate limiter entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, data] of rateLimiter.entries()) {
    if (now > data.resetAt) rateLimiter.delete(key);
  }
}, 300000);

// Clear old lastCommand entries every hour (older than 24 hours)
setInterval(() => {
  const now = Date.now();
  const dayAgo = now - (24 * 60 * 60 * 1000);
  for (const [key, data] of lastCommand.entries()) {
    if (data.timestamp && data.timestamp < dayAgo) lastCommand.delete(key);
  }
}, 3600000);

// ============ USER STATE TRACKING ============
// Track command as message for relationship (now with DB persistence)
function trackCommandAsMessage(userId, userName, commandName, guildId = null) {
  const state = getUserState(userId, guildId);
  // Update username if changed
  state.userName = userName;
  state.messageCount = (state.messageCount || 0) + 1;
  // Commands give small relationship boost
  state.relationshipScore = (state.relationshipScore || 0) + 1;
  state.lastInteraction = Date.now();
  saveUserState(state);
  return state;
}

// ============ CHANNEL WHITELIST & COOLDOWN ============
// Per-server channel whitelists (guildId -> Set of allowed channel IDs)
// Leave empty Set() to allow all channels in that server
const SERVER_ALLOWED_CHANNELS = {
  // Ritual server - Siggy only reacts in this channel
  '1210468736205852672': new Set(['1529520113550626866']),

  // Other servers can be added here with their own channel restrictions
  // 'OTHER_GUILD_ID': new Set(['their_channel_id']),
};

// Cooldown settings (milliseconds)
const COOLDOWN_DURATION = 3000; // 3 seconds per user
const COOLDOWN_PER_COMMAND = {
  'chat': 5000,      // 5 seconds for chat (long responses)
  'research': 8000,  // 8 seconds for research (heavy API calls)
  'transform': 5000, // 5 seconds for transform
  'chart': 5000,     // 5 seconds for chart
};

// Track user cooldowns: userId -> lastCommandTime
const userCooldowns = new Map();
const commandCooldowns = new Map(); // userId -> { commandName -> lastCommandTime }

/**
 * Check if user is on cooldown
 * @param {string} userId - User ID
 * @param {string} commandName - Command name
 * @returns {number} Remaining cooldown in ms, or 0 if no cooldown
 */
function checkCooldown(userId, commandName) {
  const now = Date.now();

  // Get user-specific command cooldowns
  if (!commandCooldowns.has(userId)) {
    commandCooldowns.set(userId, new Map());
  }
  const userCommands = commandCooldowns.get(userId);

  // Check for command-specific cooldown
  if (COOLDOWN_PER_COMMAND[commandName]) {
    const lastTime = userCommands.get(commandName) || 0;
    const elapsed = now - lastTime;
    const cooldown = COOLDOWN_PER_COMMAND[commandName];

    if (elapsed < cooldown) {
      return cooldown - elapsed;
    }
  }

  // Check for global cooldown (any command)
  const lastAnyCommand = userCooldowns.get(userId) || 0;
  const globalElapsed = now - lastAnyCommand;

  if (globalElapsed < COOLDOWN_DURATION) {
    return COOLDOWN_DURATION - globalElapsed;
  }

  return 0; // No cooldown
}

/**
 * Update user cooldown after command execution
 */
function updateCooldown(userId, commandName) {
  const now = Date.now();

  // Update global cooldown
  userCooldowns.set(userId, now);

  // Update command-specific cooldown
  if (!commandCooldowns.has(userId)) {
    commandCooldowns.set(userId, new Map());
  }
  commandCooldowns.get(userId).set(commandName, now);
}

/**
 * Check if command is allowed in this channel (per-server)
 */
function isChannelAllowed(guildId, channelId) {
  // Get allowed channels for this guild
  const allowedChannels = SERVER_ALLOWED_CHANNELS[guildId];

  // If no restriction set for this server, allow all channels
  if (!allowedChannels || allowedChannels.size === 0) {
    return true;
  }

  // Check if this channel is in the allowed list
  return allowedChannels.has(channelId);
}

// ============ CLIENT ============
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.DirectMessages,
    // Not privileged: lets the thanks auto-reply work without Message Content.
    GatewayIntentBits.AutoModerationExecution,
    // Privileged intents are blocked until Discord approves the review.
    // Set PRIVILEGED_INTENTS=off in .env to log in without them.
    ...(process.env.PRIVILEGED_INTENTS === "off"
      ? []
      : [GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMembers]),
  ],
  // Without Channel partials discord.js drops a DM whose channel is not cached yet, i.e. every DM
  // from someone Siggy has not messaged since the last restart (payment proofs vanished silently).
  partials: [Partials.Channel],
});

// ============ ERROR HANDLING ============
process.on('unhandledRejection', (error) => {
  console.error('Unhandled rejection:', error);
});

// After an uncaught exception the process state is undefined — continuing means
// the in-memory database can be flushed to disk in a corrupted state. Persist
// what we have, then let the process manager restart us clean.
process.on('uncaughtException', (error) => {
  console.error('Uncaught exception:', error);
  try { flush(); } catch (e) { console.error('Flush on crash failed:', e.message); }
  process.exit(1);
});

client.on('error', (error) => {
  console.error('Discord client error:', error);
});

// ============ AI ANALYSIS ============
// Call /api/analyze endpoint with fresh context
async function generateAIAnalysis(username, displayName, contributionCount, eventCount, eventsWon, eventsHosted, roles, contentData) {
  try {
    // Filter to contributor roles only
    const contributorRoles = ['Radiant Ritualist', 'Ritualist', 'Zealot', 'ritty', 'bitty', 'mage'];
    const filteredRoles = roles.filter(r => contributorRoles.includes(r));

    // Build context from X content
    let xContentContext = '';
    if (contentData && contentData.insights && contentData.insights.length > 0) {
      xContentContext = '\n\nRecent X/Twitter posts:\n' + contentData.insights.map(i => `- "${i.content}"`).join('\n');
    }

    const prompt = `Analyze this Discord contributor named "${displayName}" (@${username}) based on:

Stats:
- Contributions: ${contributionCount} posts in #contributions channel
- Events won: ${eventsWon}, hosted: ${eventsHosted}
- Contributor roles: ${filteredRoles.length > 0 ? filteredRoles.join(', ') : 'None yet'}${xContentContext}

Focus on what they actually DO based on their X posts, not just their roles. If they posted about smart contracts, call them a smart contract developer. If they posted art, call them an artist.

Provide a concise analysis (under 500 words). Be specific and insightful, not generic.`;

    const response = await fetch(`${CONFIG.apiBaseUrl}/api/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, context: prompt }),
    });

    if (!response.ok) {
      console.error(`API error: ${response.status}`);
      return null;
    }

    const data = await response.json();
    let analysis = data.analysis || null;

    // Clean up: remove any duplicate username at the start
    if (analysis) {
      // Remove leading @username if it exists (we already show it in stats)
      analysis = analysis.replace(/^@[\w]+\n\n?/, '');
    }

    return analysis;
  } catch (err) {
    console.error('AI analysis error:', err.message);
    return null;
  }
}

// ============ TWITTER/X CONTENT ANALYZER ============
// Extract X post content for AI analysis (from Discord embeds)
function analyzeXContent(posts) {
  const insights = [];

  console.log(`DEBUG: Analyzing ${posts.length} posts`);

  for (const post of posts) {
    if (!post.data) continue;

    const text = post.data.text;
    const hasImage = post.includes?.media?.some(m => m.type === 'photo');
    const hasVideo = post.includes?.media?.some(m => m.type === 'video');

    insights.push({
      content: text,
      hasImage,
      hasVideo,
    });
  }

  console.log(`DEBUG: Extracted ${insights.length} posts for AI analysis`);

  return {
    insights,
  };
}

// ============ COMMANDS ============
async function handleCheck(interaction) {
  const userId = interaction.user.id;
  const rateLimit = checkRateLimit(userId, 'check');

  if (!rateLimit.allowed) {
    return interaction.reply({
      content: `⏱️ Slow down! Try again in ${rateLimit.retryAfter}s`,
      ephemeral: true,
    });
  }

  await interaction.deferReply();

  // Get Discord user from mention
  const targetUser = interaction.options.getUser('user');
  if (!targetUser) {
    return interaction.editReply('❌ Could not find that user.');
  }

  // Track this command as a message for relationship
  const state = trackCommandAsMessage(userId, interaction.user.username, 'check', interaction.guildId);

  // Check cache first (include username in key to handle username changes)
  const cacheKey = `check_${targetUser.username}_${targetUser.id}`;
  const cached = getCache(cacheKey);

  if (cached) {
    let analysisText = cached;
    let avatarUrl = null;

    try {
      const parsed = JSON.parse(cached);
      if (parsed.analysis) {
        analysisText = parsed.analysis;
        avatarUrl = parsed.avatar;
      }
    } catch {}

    const embed = new EmbedBuilder()
      .setColor(MOOD_COLORS[state.mood] || MOOD_COLORS.DEFAULT)
      .setAuthor({ name: 'Siggy Contributor Intelligence', iconURL: SPRITES.CAT.DEFAULT })
      .setDescription(analysisText);

    if (avatarUrl) embed.setThumbnail(avatarUrl);

    embed.setFooter({ text: `Multi-dimensional Cat Girl AI • Mood: ${state.mood} • Bond: ${getRelationshipLevel(state.relationshipScore)}` })
      .setTimestamp();

    return interaction.editReply({ embeds: [embed] });
  }

  await interaction.editReply('🔍 Analyzing contributor data...');

  // Fetch guild member
  let targetMember = null;
  try {
    targetMember = await interaction.guild.members.fetch(targetUser.id);
  } catch (err) {
    console.error('Could not fetch guild member:', err.message);
  }

  const displayName = targetMember?.displayName || targetUser.username;
  const avatar = targetUser.displayAvatarURL({ size: 256 });
  const roles = targetMember
    ? [...targetMember.roles.cache.filter(r => r.id !== interaction.guild.id).values()]
        .sort((a, b) => b.position - a.position)
        .map(r => r.name)
    : [];
  const joinDate = targetMember?.joinedAt?.toLocaleDateString() || 'Unknown';

  // Channel IDs
  const CONTRIBUTIONS_CHANNEL_ID = '1314448920633413673';
  const EVENT_CHANNEL_ID = '1389298240762937414';

  // Read from daily activity tallies (fetch-activity.cjs) instead of live
  // search — accurate counts, kicked users already excluded upstream.
  const activity = readActivityCounts(targetUser.id);
  const contributionCount = activity.contributions;
  const eventsWon = activity.eventsWon;
  const eventsHosted = activity.eventsHosted;
  const eventCount = eventsWon + eventsHosted;
  const globalMessages = await getGlobalMessages(targetUser.id);
  console.log(`Activity for ${displayName}: ${contributionCount} contributions / ${eventsWon} won / ${eventsHosted} hosted / ${globalMessages} msgs`);

  // X Content Analysis - check cache first
  let contentAnalysis = getXContentCache(targetUser.id);

  if (!contentAnalysis) {
    // Not cached - fetch last 2 contribution messages for X link analysis
    let recentContributions = [];
    try {
      const contribChannel = await interaction.guild.channels.fetch(CONTRIBUTIONS_CHANNEL_ID).catch(() => null);
      if (contribChannel) {
        // Fetch messages with pagination to find user's posts
        const messages = await contribChannel.messages.fetch({ limit: 100 });
        let allMessages = messages;
        let lastId = messages.last()?.id;

        // Keep fetching until we find at least 10 user messages or hit 500 total
        let userMessages = allMessages.filter(m => m.author.id === targetUser.id);
        let iterations = 0;
        while (userMessages.size < 10 && allMessages.size < 500 && lastId && iterations < 10) {
          const more = await contribChannel.messages.fetch({ limit: 100, before: lastId });
          if (more.size === 0) break;
          allMessages = allMessages.concat(more);
          userMessages = allMessages.filter(m => m.author.id === targetUser.id);
          lastId = more.last()?.id;
          iterations++;
        }

        console.log(`DEBUG: Fetched ${allMessages.size} total messages from channel, user has ${userMessages.size} messages`);

        // Debug: log first few message contents
        userMessages.first(3).forEach((m, i) => {
          console.log(`DEBUG: Message ${i + 1} content: "${m.content.substring(0, 100)}"`);
          console.log(`DEBUG: Has embeds: ${m.embeds.length}`);
        });

        // Get last 2 messages with X links (more flexible regex)
        const xLinkMessages = userMessages
          .filter(m => m.content.match(/(?:https?:\/\/)?(?:x\.com|twitter\.com)\/[^\/]+\/status\/\d+/))
          .first(2);

        // Extract data from Discord embeds (FREE - no X API needed!)
        recentContributions = xLinkMessages.map(m => {
          // Discord already fetched the tweet content in embeds
          const embed = m.embeds[0];
          if (embed) {
            return {
              text: embed.description || '', // Tweet text
              author: embed.author?.name || '', // Author name
              image: embed.image?.url || null, // Image if exists
              url: embed.url || m.content.match(/(?:https?:\/\/)?(?:x\.com|twitter\.com)\/[^\/]+\/status\/\d+/)?.[0],
              timestamp: m.createdAt,
              fromDiscordEmbed: true, // Flag for debugging
            };
          }
          // Fallback to URL only if no embed
          return {
            url: m.content.match(/(?:x\.com|twitter\.com)\/\w+\/status\/\d+/)?.[0],
            timestamp: m.createdAt,
            fromDiscordEmbed: false,
          };
        }).filter(c => c.url);
      }

      console.log(`Found ${recentContributions.length} X links from ${displayName} (from embeds: ${recentContributions.filter(c => c.fromDiscordEmbed).length})`);
    } catch (err) {
      console.error('Error fetching contribution messages:', err.message);
    }

    // Convert Discord embed data to format compatible with analyzeXContent
    let xPosts = [];
    for (const contrib of recentContributions) {
      if (contrib.fromDiscordEmbed && contrib.text) {
        // Discord embed format - already has the data we need!
        xPosts.push({
          data: { text: contrib.text },
          includes: contrib.image ? { media: [{ type: 'photo', url: contrib.image }] } : undefined,
          author: contrib.author,
          url: contrib.url,
          timestamp: contrib.timestamp,
        });
      }
    }

    // Analyze X content and cache the result
    if (xPosts.length > 0) {
      contentAnalysis = analyzeXContent(xPosts);
      setXContentCache(targetUser.id, contentAnalysis);
    }
  } else {
    console.log(`Using cached X content analysis for ${displayName}`);
  }

  // Build badges string based on user info
  const badges = [];
  if (targetMember?.premiumSince) badges.push('🚀'); // Server Booster
  if (targetUser?.bot) badges.push('🤖');
  const badgesStr = badges.length > 0 ? ` (${badges.join('')})` : '';

  // Build stats block (contribs/events from daily activity tallies)
  const statsBlock = `@${targetUser.username} | ${displayName}${badgesStr}
📝 Contributions: ${contributionCount} msgs
🏆 Events Won: ${eventsWon}  ·  🎤 Hosted: ${eventsHosted}${globalMessages != null ? `\n💬 Total Messages: ${globalMessages.toLocaleString()}` : ''}
🎭 Roles: ${roles.slice(0, 10).join(', ') || 'None'}
📅 Joined: ${joinDate}`;

  // Generate AI analysis with fresh context
  await interaction.editReply('🤖 Analyzing...');

  const aiAnalysis = await generateAIAnalysis(
    targetUser.username,
    displayName,
    contributionCount,
    eventCount,
    eventsWon,
    eventsHosted,
    roles,
    contentAnalysis,
  );

  // Build final response
  const finalResponse = aiAnalysis
    ? `${statsBlock}\n\n${aiAnalysis}`
    : `${statsBlock}\n\n*Siggy lagi blank, coba lagi nanti nya~*`;

  try {
    // Cache the result (longer cache since extracted data doesn't change often)
    setCache(cacheKey, JSON.stringify({ analysis: finalResponse, avatar }));

    const embed = new EmbedBuilder()
      .setColor(MOOD_COLORS[state.mood] || MOOD_COLORS.DEFAULT)
      .setAuthor({ name: 'Siggy Contributor Intelligence', iconURL: SPRITES.CAT.DEFAULT })
      .setDescription(finalResponse.substring(0, 4096))
      .setThumbnail(avatar)
      .setFooter({ text: `Multi-dimensional Cat Girl AI • Mood: ${state.mood} • Bond: ${getRelationshipLevel(state.relationshipScore)}` })
      .setTimestamp();

    await interaction.editReply({ embeds: [embed] });
  } catch (error) {
    console.error('Check command error:', error);
    await interaction.editReply('❌ Gagal mengambil data. Coba lagi nanti ya!');
  }
}


async function handleResearch(interaction) {
  const userId = interaction.user.id;
  const rateLimit = checkRateLimit(userId, 'research');

  if (!rateLimit.allowed) {
    return interaction.reply({
      content: `⏱️ Slow down! Try again in ${rateLimit.retryAfter}s`,
      ephemeral: true,
    });
  }

  await interaction.deferReply();

  const query = interaction.options.getString('query');

  // Check cache
  const cacheKey = `research_${query.toLowerCase()}`;
  const cached = getCache(cacheKey);

  // Track this command as a message for relationship
  const state = trackCommandAsMessage(userId, interaction.user.username, 'research', interaction.guildId);

  if (cached) {
    const embed = new EmbedBuilder()
      .setColor(MOOD_COLORS[state.mood] || 0x3498db)
      .setAuthor({ name: 'Siggy Web Research', iconURL: SPRITES.CAT.DEFAULT })
      .setDescription(cached)
      .setFooter({ text: 'Powered by Exa • Cached' })
      .setTimestamp();

    return interaction.editReply({ embeds: [embed] });
  }

  try {
    // Use [RESEARCH_MODE: query] pattern with chat API
    const response = await fetch(`${CONFIG.apiBaseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: `[RESEARCH_MODE: ${query}]`,
        conversationHistory: [],
        userId,
        isFirstMessage: true,
        userName: interaction.user.username,
        currentForm: state.form,
        relationshipScore: state.relationshipScore,
      }),
    });

    if (!response.ok) {
      throw new Error(`API ${response.status}: ${response.statusText}`);
    }

    const data = await response.json();
    let result = data.response || data.message || 'No results';

    // Extract sources if present
    const sourcesMatch = result.match(/---\s*📚 Sources?\s*\n([\s\S]+)/i);
    let cleanResult = result;
    let sources = '';

    if (sourcesMatch) {
      cleanResult = result.split('---')[0].trim();
      sources = sourcesMatch[1].trim();
    }

    // Cache results
    setCache(cacheKey, cleanResult, 10 * 60 * 1000); // 10 min cache

    // Extract mood from response
    const moodMatch = result.match(/\[MOOD:(\w+)\]/i);
    const mood = moodMatch ? moodMatch[1].toUpperCase() : state.mood;
    updateUserState(userId, { mood });

    const embed = new EmbedBuilder()
      .setColor(MOOD_COLORS[mood] || 0x3498db)
      .setAuthor({ name: 'Siggy Web Research', iconURL: SPRITES.CAT.DEFAULT })
      .setDescription(cleanResult.substring(0, 4000)) // Discord embed limit
      .setFooter({ text: `Powered by Exa • Mood: ${mood} • bond: ${getRelationshipLevel(state.relationshipScore)}` })
      .setTimestamp();

    if (sources) {
      embed.addFields({ name: '📚 Sources', value: sources.substring(0, 1000) });
    }

    await interaction.editReply({ embeds: [embed] });
  } catch (error) {
    console.error('Research command error:', error);
    await interaction.editReply(`❌ Error: ${error.message}`);
  }
}

async function handleTransform(interaction) {
  const userId = interaction.user.id;
  const state = getUserState(userId, interaction.guildId);
  const currentForm = state.form;

  // Get the form option (optional)
  let targetForm = interaction.options.getString('form');

  // If no form specified, toggle to opposite form
  if (!targetForm) {
    targetForm = currentForm === 'CAT' ? 'ANIME' : 'CAT';
  } else {
    targetForm = targetForm.toUpperCase();
  }

  // Check if trying to transform to the same form
  if (targetForm === currentForm) {
    return interaction.reply({
      content: `❌ You're already in **${targetForm}** form! Choose the other one to transform.`,
      ephemeral: true,
    });
  }

  // Update to new form
  const newState = updateUserState(userId, { form: targetForm });

  const spriteUrl = SPRITES[newState.form][newState.mood] || SPRITES[newState.form].DEFAULT;
  const moodEmoji = {
    HAPPY: '😊', SAD: '😢', SHOCK: '😲', SHY: '😳', ANGRY: '😠', DEFAULT: '😺'
  }[newState.mood] || '😺';

  const embed = new EmbedBuilder()
    .setColor(MOOD_COLORS[newState.mood] || MOOD_COLORS.DEFAULT)
    .setAuthor({ name: 'Siggy Transformation', iconURL: SPRITES.CAT.DEFAULT })
    .setDescription(`*${targetForm === 'CAT' ? 'POOF' : 'SHWING'}* ${moodEmoji}\n\n` +
      `You are now talking to **Siggy in ${targetForm} FORM**!\n\n` +
      (targetForm === 'CAT'
        ? '*A literal cosmic cat with four legs, fur, and a tail. Nyan~*'
        : '*An anime girl with cat ears and a tail. Human-shaped but still very feline!*'))
    .setThumbnail(spriteUrl)
    .setFooter({ text: `Multiversal Cat Girl AI • Form: ${newState.form} • Mood: ${newState.mood} • bond: ${getRelationshipLevel(newState.relationshipScore)}` })
    .setTimestamp();

  await interaction.reply({ embeds: [embed] });
}

async function handleMood(interaction) {
  const userId = interaction.user.id;
  const state = getUserState(userId, interaction.guildId);

  const embed = new EmbedBuilder()
    .setColor(MOOD_COLORS[state.mood] || MOOD_COLORS.DEFAULT)
    .setAuthor({ name: 'Siggy Status', iconURL: SPRITES.ANIME.DEFAULT })
    .setDescription(`**Current Form**: ${state.form} ${state.form === 'CAT' ? '🐱' : '👧'}\n` +
      `**Current Mood**: ${state.mood} ${getMoodEmoji(state.mood)}\n` +
      `**Relationship**: ${getRelationshipLevel(state.relationshipScore)} (${state.relationshipScore} points)\n` +
      `**Messages Exchanged**: ${state.messageCount}`)
    .setThumbnail(SPRITES[state.form][state.mood] || SPRITES[state.form].DEFAULT)
    .setFooter({ text: 'Multiversal Cat Girl AI' })
    .setTimestamp();

  await interaction.reply({ embeds: [embed], ephemeral: true });
}

async function handleReset(interaction) {
  const userId = interaction.user.id;

  // Reset user state in database
  deleteUserState(userId);
  clearConversationHistory(userId);

  const embed = new EmbedBuilder()
    .setColor(0x9b59b6)
    .setAuthor({ name: 'Siggy Memory Wipe', iconURL: SPRITES.ANIME.SHOCK })
    .setDescription('*blinks slowly* ...who are you? Oh! A new friend! Hi there! 👋\n\n' +
      'Your conversation, mood, and relationship have been reset.')
    .setFooter({ text: 'Multiversal Cat Girl AI • Memory Cleared' })
    .setTimestamp();

  await interaction.reply({ embeds: [embed], ephemeral: true });
}

async function handleStats(interaction) {
  await interaction.deferReply();

  try {
    const stats = getGlobalStats();

    // Format mood distribution
    const moodFields = stats.moodDistribution.map(m => {
      const emoji = getMoodEmoji(m.mood);
      return `${emoji} ${m.mood}: ${m.count}`;
    }).join('\n') || 'No data yet';

    // Format form distribution
    const formFields = stats.formDistribution.map(f => {
      const icon = f.form === 'CAT' ? '🐱' : '👧';
      return `${icon} ${f.form}: ${f.count}`;
    }).join('\n') || 'No data yet';

    const embed = new EmbedBuilder()
      .setColor(0x9b59b6)
      .setAuthor({ name: 'Siggy Global Statistics', iconURL: SPRITES.CAT.DEFAULT })
      .addFields(
        { name: '👥 Total Users', value: `${stats.totalUsers}`, inline: true },
        { name: '💬 Total Messages', value: `${stats.totalMessages}`, inline: true },
        { name: '💕 Avg Relationship', value: `${stats.avgRelationship}`, inline: true },
        { name: '😺 Mood Distribution', value: moodFields, inline: false },
        { name: '🎭 Form Distribution', value: formFields, inline: false },
      )
      .setFooter({ text: 'Multiversal Cat Girl AI • Data persists across restarts!' })
      .setTimestamp();

    await interaction.editReply({ embeds: [embed] });
  } catch (error) {
    console.error('Stats command error:', error);
    await interaction.editReply(`❌ Error: ${error.message}`);
  }
}

async function handleTop(interaction) {
  await interaction.deferReply();

  try {
    // Only show users from this server (guild)
    const guildId = interaction.guildId;
    const topUsers = getTopUsers(10, guildId);
    const userRank = getUserRank(interaction.user.id, guildId);

    if (topUsers.length === 0) {
      return interaction.editReply('No users yet! Be the first to chat with me! 🐱');
    }

    // Format leaderboard
    const medals = ['🥇', '🥈', '🥉'];
    const leaderboard = topUsers.map((user, index) => {
      const medal = index < 3 ? medals[index] : `${index + 1}.`;
      const level = getRelationshipLevel(user.relationship_score);
      return `${medal} **${user.user_name}** - ${user.message_count} msgs • ${level}`;
    }).join('\n');

    const embed = new EmbedBuilder()
      .setColor(0xf1c40f)
      .setAuthor({ name: '🏆 Top Siggy Fans', iconURL: SPRITES.CAT.HAPPY })
      .setDescription(leaderboard)
      .addFields({
        name: 'Your Rank',
        value: userRank ? `#${userRank}` : 'Not ranked yet',
      })
      .setFooter({ text: 'Multiversal Cat Girl AI • Chat more to rank up!' })
      .setTimestamp();

    await interaction.editReply({ embeds: [embed] });
  } catch (error) {
    console.error('Top command error:', error);
    await interaction.editReply(`❌ Error: ${error.message}`);
  }
}

async function handleHelp(interaction) {
  const embed = new EmbedBuilder()
    .setColor(0x9b59b6)
    .setTitle('🐱 Siggy - Multiversal Cat Girl AI')
    .setDescription('*A multi-dimensional feline entity descended to Earth as an anime girl*')
    .addFields(
      { name: '🔍 Info', value: '`/check` | `/research` | `/stats` | `/top` | `/ask-siggy`', inline: false },
      { name: '💰 Crypto', value: '`/price` | `/trending` | `/chart`', inline: false },
      { name: '🏆 Leaderboard', value: '`/leaderboard start` | `/leaderboard add` | `/leaderboard end`', inline: false },
      { name: '🎮 Fun & Social', value: '`/hug` | `/slap` | `/pat` | `/highfive` | `/rate` | `/fact` | `/quote` | `/shuffle` | `/howgay` | `/simp`', inline: false },
      { name: '🎲 Games', value: '`/flip` | `/roll` | `/choose` | `/avatar`', inline: false },
      { name: '🐾 Siggy', value: '`/transform` — switch CAT/ANIME form\n`/relationship` — your bond, mood and message count\n`/mood` — post how you\'re feeling\n`/reset` — wipe your stored data', inline: false },
      { name: '💬 Chat', value: '@Siggy <message> — I only reply when you mention me', inline: false },
      { name: '🥚 Easter Eggs', value: 'Try: "purple", "summoner", "anime", "dekka"', inline: false },
      { name: '⚡ Rate Limits', value: '3 commands per 5 seconds, plus a 3 second gap between commands', inline: false },
      { name: '🔒 Your Data', value: 'I store our conversation so I can remember you. `/reset` erases it instantly.\n[Privacy Policy](https://siggy-bot.vercel.app/privacy) • [Terms](https://siggy-bot.vercel.app/terms)', inline: false },
    )
    .setFooter({ text: 'Built by Decka-tan • Ritual Soul Forge Quest' })
    .setTimestamp();

  await interaction.reply({ embeds: [embed], ephemeral: true });
}

function getMoodEmoji(mood) {
  const emojis = {
    HAPPY: '😊', SAD: '😢', SHOCK: '😲', SHY: '😳', ANGRY: '😠', DEFAULT: '😺'
  };
  return emojis[mood] || '😺';
}

// ============ REGISTER COMMANDS ============
async function registerCommands() {
  console.log('🔧 Starting command registration...');
  console.log(`   Client ID: ${CONFIG.clientId ? CONFIG.clientId.substring(0, 10) + '...' : 'MISSING'}`);
  console.log(`   Guild ID: ${CONFIG.guildId || 'NOT SET (will use global - 1hr delay)'}`);
  // Never print any part of the bot token — the first segment alone identifies
  // the application and the rest has leaked from logs in plenty of projects.
  console.log(`   Token: ${CONFIG.token ? 'present' : 'MISSING'}`);

  if (!CONFIG.token || !CONFIG.clientId) {
    console.error('❌ CRITICAL: DISCORD_BOT_TOKEN or DISCORD_CLIENT_ID is missing!');
    console.error('   Commands CANNOT be registered without these credentials.');
    return false;
  }

  const commands = [
    // ============================================================================
    // CURRENT: String-based username input
    // NEW (when ready): Replace with @user mention version (see handleCheck function)
    // ============================================================================
    {
      name: 'check',
      description: 'Analyze a Ritual contributor with AI',
      options: [{
        name: 'user',
        description: 'Discord user to check',
        type: 6, // USER - enables @mention with autocomplete
        required: true,
      }],
    },
    {
      name: 'research',
      description: 'Search the web with AI',
      options: [{
        name: 'query',
        description: 'What to search for',
        type: 3,
        required: true,
      }],
    },
    ...cryptoCommands, // Spread crypto commands here
    ...leaderboardCommands, // Spread leaderboard commands here
    {
      name: 'ask-siggy',
      description: 'Ask Siggy on-chain via Ritual LLM precompile (chain 1979)',
      options: [{
        name: 'prompt',
        description: 'What do you want to ask Siggy?',
        type: 3,
        required: true,
      }],
    },
    // Note: Invoice & payment commands are registered only to specific guilds (see below)
    {
      name: 'transform',
      description: 'Switch between CAT and ANIME forms (auto-toggle if not specified)',
      options: [{
        name: 'form',
        description: 'cat or anime (optional - auto-toggles if not specified)',
        type: 3,
        required: false,
        choices: [
          { name: 'cat', value: 'CAT' },
          { name: 'anime', value: 'ANIME' },
        ],
      }],
    },
    { name: 'relationship', description: 'Check your current relationship status with Siggy' },
    {
      name: 'mood',
      description: 'Share how you\'re feeling today',
      options: [{
        name: 'mood',
        description: 'How are you feeling?',
        type: 3,
        required: true,
        choices: [
          { name: 'Great',   value: 'Great' },
          { name: 'Good',    value: 'Good' },
          { name: 'Normal',  value: 'Normal' },
          { name: 'Bad',     value: 'Bad' },
          { name: 'Awful',   value: 'Awful' },
          { name: 'Umazing', value: 'Umazing' },
          { name: 'Down',    value: 'Down' },
          { name: 'Up',      value: 'Up' },
        ],
      }],
    },
    { name: 'reset', description: 'Reset conversation and relationship progress' },
    { name: 'stats', description: 'Show global bot statistics' },
    { name: 'top', description: 'Show top users by message count' },
    { name: 'help', description: 'Show commands and features' },
    ...utilityCommands,
  ];

  console.log(`   Total commands to register: ${commands.length}`);

  const rest = new REST({ version: '10' }).setToken(CONFIG.token);

  // Auto-clear commands if CLEAR_COMMANDS env var is set (one-time reset)
  if (process.env.CLEAR_COMMANDS === 'true') {
    try {
      console.log('🗑️ CLEAR_COMMANDS is set - clearing all existing commands...');
      if (CONFIG.guildId) {
        await rest.put(Routes.applicationGuildCommands(CONFIG.clientId, CONFIG.guildId), { body: [] });
        console.log('✅ Guild commands cleared!');
      }
      await rest.put(Routes.applicationCommands(CONFIG.clientId), { body: [] });
      console.log('✅ Global commands cleared!');
      console.log('⚠️ Remove CLEAR_COMMANDS=true from environment and redeploy to register new commands.');
      process.exit(0); // Exit after clearing
    } catch (error) {
      console.error('❌ Clear commands error:', error);
      if (error.message?.includes('Invalid')) {
        console.error('   This usually means your TOKEN or CLIENT_ID is incorrect!');
      }
      process.exit(1);
    }
  }

  // Discord rate-limits application command registration per day. This used to
  // run unconditionally on every boot, so a restart loop (the VPS has OOM'd
  // before) could burn the quota and leave the server with no slash commands.
  // Register only when the definitions actually changed.
  const invoiceAndPaymentCommands = [...invoiceCommandsSimple, ...paymentCommands];
  const SIGNATURE_FILE = path.join(
    process.env.DATA_DIR || path.join(__dirname, 'data'),
    'command-signature.json',
  );
  const signature = require('crypto')
    .createHash('sha256')
    .update(JSON.stringify({ commands, invoiceAndPaymentCommands, guildId: CONFIG.guildId }))
    .digest('hex');

  if (process.env.FORCE_COMMAND_SYNC !== 'true') {
    try {
      const prev = JSON.parse(fs.readFileSync(SIGNATURE_FILE, 'utf8'));
      if (prev.signature === signature) {
        console.log('⏭️  Command definitions unchanged — skipping registration.');
        console.log('   (set FORCE_COMMAND_SYNC=true to re-register anyway)');
        return true;
      }
    } catch { /* no signature yet — fall through and register */ }
  }

  try {
    // Guild commands for instant update (dev/main guild)
    if (CONFIG.guildId) {
      console.log(`📡 [DEBUG] Sending PUT request to Discord for Guild: ${CONFIG.guildId}...`);
      const registrationPromise = rest.put(Routes.applicationGuildCommands(CONFIG.clientId, CONFIG.guildId), { body: commands });
      const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('Discord API Timeout')), 15000));
      await Promise.race([registrationPromise, timeoutPromise]);
      console.log('✅ Commands registered to guild (instant update!)');
      console.log(`   Commands: ${commands.map(c => c.name).join(', ')}`);
    }

    // ALWAYS refresh global commands too so old global defs get overwritten
    // (otherwise stale entries like the old /mood linger and duplicate the new
    // guild-registered version). Global propagation takes up to 1h but the new
    // definition replaces the old one immediately at Discord's side.
    try {
      console.log(`🌐 Refreshing ${commands.length} global commands (replaces stale defs)...`);
      await rest.put(Routes.applicationCommands(CONFIG.clientId), { body: commands });
      console.log('✅ Global commands refreshed');
    } catch (e) {
      console.error('❌ Global command refresh failed:', e.message);
    }

    // Register invoice & payment commands to specific guilds only. For guilds
    // in FULL_COMMAND_GUILD_IDS we ALSO push the main `commands` set so new/
    // updated slash commands (e.g. /mood) take effect instantly, bypassing the
    // ~1h global propagation.
    const FULL_COMMAND_GUILD_IDS = new Set(['1455014277197860908']);
    console.log(`💰 Registering ${invoiceAndPaymentCommands.length} invoice/payment commands to ${INVOICE_GUILD_IDS.length} allowed guilds...`);
    for (const guildId of INVOICE_GUILD_IDS) {
      try {
        const body = FULL_COMMAND_GUILD_IDS.has(guildId)
          ? [...commands, ...invoiceAndPaymentCommands]
          : invoiceAndPaymentCommands;
        await rest.put(
          Routes.applicationGuildCommands(CONFIG.clientId, guildId),
          { body }
        );
        console.log(`✅ ${FULL_COMMAND_GUILD_IDS.has(guildId) ? 'Full + invoice' : 'Invoice/payment'} commands registered to guild: ${guildId}`);
      } catch (error) {
        console.error(`❌ Failed to register commands to guild ${guildId}:`, error.message);
      }
    }

    // Remember what we just pushed so the next boot can skip this entirely.
    try {
      fs.mkdirSync(path.dirname(SIGNATURE_FILE), { recursive: true });
      fs.writeFileSync(SIGNATURE_FILE, JSON.stringify({ signature, at: Date.now() }), 'utf8');
    } catch (e) {
      console.error('⚠️  Could not persist command signature:', e.message);
    }

    return true;
  } catch (error) {
    console.error('❌ Command registration FAILED:', error.message);
    if (error.message?.includes('Invalid')) {
      console.error('   This usually means your TOKEN or CLIENT_ID is incorrect!');
      console.error('   Check your .env file:');
      console.error('   - DISCORD_BOT_TOKEN should start with "MTAw..." or "MTE..."');
      console.error('   - DISCORD_CLIENT_ID should be a numeric string');
    } else if (error.message?.includes('401')) {
      console.error('   401 Unauthorized: Your bot token is invalid!');
    } else if (error.message?.includes('403')) {
      console.error('   403 Forbidden: Check your bot permissions!');
    } else if (error.message?.includes('Missing Access')) {
      console.error('   Missing Access: Bot needs "applications.commands" scope!');
    }
    return false;
  }
}

// ============ RETENTION ============
// Drop stored conversation messages older than CONVERSATION_RETENTION_DAYS.
// cleanupOldMessages() existed in db.cjs but was never called, so history was
// kept indefinitely (bounded only by the 50-message-per-user cap).
const CONVERSATION_RETENTION_DAYS = Number(process.env.CONVERSATION_RETENTION_DAYS || 30);
cron.schedule('30 3 * * *', () => {
  try {
    const removed = cleanupOldMessages(CONVERSATION_RETENTION_DAYS);
    console.log(`[Retention] Removed ${removed} messages older than ${CONVERSATION_RETENTION_DAYS} days`);
  } catch (err) {
    console.error('[Retention] cleanup failed:', err.message);
  }
}, { timezone: 'Asia/Jakarta' });
// Also run once at boot so a bot that restarts often still prunes.
try {
  cleanupOldMessages(CONVERSATION_RETENTION_DAYS);
} catch (err) {
  console.error('[Retention] initial cleanup failed:', err.message);
}

// ============ EVENTS ============
// ============ SCHEDULED REMINDERS (Every Sunday at 8:00 PM) ============
cron.schedule('0 20 * * 0', async () => {
  console.log('[Cron] Running weekly invoice reminders...');
  try {
    const result = await sendAllReminders(client);
    console.log(`[Cron] Reminders sent: ${result.sentCount}, Failed: ${result.failCount}`);
  } catch (error) {
    console.error('[Cron] Reminder error:', error);
  }
});

// ============ HARI PEMBALASAN (1st of the month, 12:00 WIB) ============
// GIF + tags everyone with an unpaid invoice share in #invoice-makan-siang.
cron.schedule('0 12 1 * *', async () => {
  try {
    const r = await postDebtCallout(client);
    console.log(`[Pembalasan] posted: ${r.debtors} debtors, ${r.tagged} tagged`);
  } catch (err) {
    console.error('[Pembalasan] error:', err.message);
  }
}, { timezone: 'Asia/Jakarta' });

// ============ DAILY IMAGE POSTS (Asia/Jakarta) ============
// One post per day to a fixed channel. Images are sent as file attachments
// from discord-bot/assets/ — Discord CDN URLs expire, so we host them locally.
const DAILY_POSTS = {
  channelId: '1455014277847973984',
  posts: [
    {
      cron: '0 11 * * 1-4,6', // 11:00 WIB — Mon-Thu + Sat (skip Fri & Sun)
      label: '11AM daily',
      content: '<@&1463045360514629652> <@&1522430612420694128>',
      imageFile: 'daily-11am.png',
    },
  ],
};

for (const post of DAILY_POSTS.posts) {
  cron.schedule(post.cron, async () => {
    try {
      const channel = await client.channels.fetch(DAILY_POSTS.channelId);
      if (!channel?.isTextBased()) {
        console.error(`[Daily ${post.label}] channel not text-based or missing`);
        return;
      }
      const filePath = path.join(__dirname, 'assets', post.imageFile);
      if (!fs.existsSync(filePath)) {
        console.error(`[Daily ${post.label}] image missing at ${filePath}`);
        return;
      }
      await channel.send({
        content: post.content,
        files: [filePath],
        allowedMentions: { parse: ['users', 'roles'] },
      });
      console.log(`[Daily ${post.label}] sent to #${channel.name || DAILY_POSTS.channelId}`);
    } catch (err) {
      console.error(`[Daily ${post.label}] send error:`, err.message);
    }
  }, { timezone: 'Asia/Jakarta' });
}
console.log(`[Cron] Scheduled ${DAILY_POSTS.posts.length} daily image posts (Asia/Jakarta)`);

// ============ JUMATAN REMINDER (Fridays 11:55 WIB) ============
// A different GIF every Friday: assets/jumatan/ in name order, one step per week, counted
// from Friday 11 Dec 2026 (01-keris was posted by hand that day). Daffa's request, 11 Dec 2026.
const JUMATAN_DIR = path.join(__dirname, 'assets', 'jumatan');
const JUMATAN_EPOCH = Date.UTC(2026, 11, 11);
function jumatanGifFor(nowMs = Date.now()) {
  const files = fs.readdirSync(JUMATAN_DIR).filter((f) => f.endsWith('.gif')).sort();
  if (!files.length) return null;
  const weeks = Math.round((nowMs - JUMATAN_EPOCH) / (7 * 86400 * 1000));
  return path.join(JUMATAN_DIR, files[((weeks % files.length) + files.length) % files.length]);
}
cron.schedule('55 11 * * 5', async () => {
  try {
    const gif = jumatanGifFor();
    if (!gif) return console.error('[Jumatan] no GIFs in assets/jumatan');
    const channel = await client.channels.fetch(DAILY_POSTS.channelId);
    await channel.send({ content: '@everyone', files: [gif], allowedMentions: { parse: ['everyone'] } });
    console.log(`[Jumatan] sent ${path.basename(gif)}`);
  } catch (err) {
    console.error('[Jumatan] send error:', err.message);
  }
}, { timezone: 'Asia/Jakarta' });

// ============ /mood (post mood with image) ============
// Each mood maps to an image in discord-bot/assets/moods/.
const MOOD_FILES = {
  Umazing: 'umazing.jpg',
  Great:   'great.jpg',
  Good:    'good.jpg',
  Up:      'up.png',
  Normal:  'normal.jpg',
  Down:    'down.jpg',
  Bad:     'bad.jpg',
  Awful:   'awful.jpg',
};

async function handleMoodPost(interaction) {
  const mood = interaction.options.getString('mood');
  if (!mood) {
    return interaction.reply({
      content: '⚠️ Slash command is stale — reload Discord (Ctrl+R) and try again. If it still doesn\'t show a mood dropdown, the new command is still propagating.',
      ephemeral: true,
    });
  }
  const file = MOOD_FILES[mood];
  if (!file) {
    return interaction.reply({ content: `❌ Unknown mood: ${mood}`, ephemeral: true });
  }
  const filePath = path.join(__dirname, 'assets', 'moods', file);
  if (!fs.existsSync(filePath)) {
    return interaction.reply({ content: `❌ Mood image missing on server (${file}).`, ephemeral: true });
  }
  await interaction.reply({
    content: `this <@${interaction.user.id}> is feeling **${mood}**`,
    files: [filePath],
    allowedMentions: { users: [interaction.user.id] },
  });
}

// ============ BCA FINANCE (owner DM only, see lib/bca-finance.cjs) ============
if (bcaFinance.enabled()) {
  cron.schedule('*/2 * * * *', () => {
    bcaFinance.pollAndNotify(client).catch((e) => console.error('[BCA] poll failed:', e.message));
  }, { timezone: 'Asia/Jakarta' });
  cron.schedule('0 21 * * *', () => {
    bcaFinance.sendDailyRecap(client).catch((e) => console.error('[BCA] daily recap failed:', e.message));
  }, { timezone: 'Asia/Jakarta' });
  cron.schedule('0 9 1 * *', () => {
    bcaFinance.sendMonthlyRecap(client).catch((e) => console.error('[BCA] monthly recap failed:', e.message));
  }, { timezone: 'Asia/Jakarta' });
} else {
  console.log('[BCA] finance tracker off (env not set)');
}

client.once('ready', () => {
  const instanceId = process.env.RENDER_SERVICE_ID || process.env.RAILWAY_SERVICE_NAME || 'LOCAL-' + Math.random().toString(36).substr(2, 5);
  console.log(`✅ ${client.user.tag} is online! [Instance: ${instanceId}]`);
  console.log(`📊 Serving ${client.guilds.cache.size} servers`);
  client.user.setActivity('/help | @Siggy to chat!', { type: 0 });
});

// ============ CONSOLIDATED INTERACTION HANDLER ============
client.on('interactionCreate', async (interaction) => {
  // Guards the 3s interaction token for EVERY handler below, so a slow one
  // degrades into a deferred answer instead of "Siggy didn't respond in time".
  // See lib/interaction-guard.cjs.
  const disarmGuard = guardInteraction(interaction);
  try {
    // 1. HANDLE SLASH COMMANDS
    if (interaction.isChatInputCommand()) {
      const { commandName } = interaction;
      const userId = interaction.user.id;
      const channelId = interaction.channelId;
      const guildId = interaction.guildId;

      // Check if command is allowed in this channel
      if (!isChannelAllowed(guildId, channelId)) {
        return interaction.reply({
          content: '❌ Bot commands are only allowed in specific channels.',
          ephemeral: true
        });
      }

      // Check cooldown
      const remainingCooldown = checkCooldown(userId, commandName);
      if (remainingCooldown > 0) {
        const seconds = Math.ceil(remainingCooldown / 1000);
        return interaction.reply({
          content: `⏳ Please wait ${seconds} second${seconds > 1 ? 's' : ''} before using another command.`,
          ephemeral: true
        });
      }
      updateCooldown(userId, commandName);

      // Collect options for reload support
      const options = {};
      if (interaction.options) {
        try {
          const count = interaction.options.getInteger('count');
          const user = interaction.options.getUser('user');
          const target = interaction.options.getString('target');
          const items = interaction.options.getString('items');
          const choice = interaction.options.getString('choice');
          const amount = interaction.options.getInteger('amount');
          const title = interaction.options.getString('title');
          const message = interaction.options.getString('message');

          if (count !== null) options.count = count;
          if (user) options.user = user;
          if (target) options.target = target;
          if (items) options.items = items;
          if (choice) options.choice = choice;
          if (amount !== null) options.amount = amount;
          if (title) options.title = title;
          if (message) options.message = message;
        } catch (e) {}
      }

      // Execute commands
      switch (commandName) {
        case 'check': await handleCheck(interaction); break;
        case 'research': await handleResearch(interaction); break;
        case 'transform': await handleTransform(interaction); break;
        case 'mood': await handleMoodPost(interaction); break;
        case 'relationship': await handleMood(interaction); break;
        case 'reset': await handleReset(interaction); break;
        case 'stats': await handleStats(interaction); break;
        case 'top': await handleTop(interaction); break;
        case 'help': await handleHelp(interaction); break;
        case 'price': await handlePrice(interaction); break;
        case 'trending': await handleTrending(interaction); break;
        case 'chart': await handleChart(interaction); break;
        case 'leaderboard':
          const subcommand = interaction.options.getSubcommand();
          if (subcommand === 'start') await handleLeaderboardStart(interaction);
          else if (subcommand === 'add') await handleLeaderboardAdd(interaction);
          else if (subcommand === 'end') await handleLeaderboardEnd(interaction);
          break;
        case 'invoice-create': await handleInvoiceCreateSimple(interaction); break;
        case 'invoice-recap': await handleInvoiceRecap(interaction); break;
        case 'invoice-search': await handleInvoiceSearch(interaction); break;
        case 'invoice-analytics': await handleInvoiceAnalytics(interaction); break;
        case 'invoice-delete': await handleInvoiceDelete(interaction); break;
        case 'invoice-owe': await handleInvoiceOwe(interaction); break;
        case 'invoice-merge': await handleInvoiceMerge(interaction); break;
        case 'invoice-refresh': await handleInvoiceRefreshAll(interaction); break;
        case 'payment-set': await handlePaymentSet(interaction); break;
        case 'invoice-link': await handleInvoiceLink(interaction); break;
        case 'invoice-remind':
          await interaction.deferReply({ ephemeral: true });
          const remindResult = await sendAllReminders(interaction.client, interaction.guildId);
          
          const skippedCount = remindResult.results.filter(r => r.status === 'skipped').length;
          const sentList = remindResult.results.filter(r => r.status === 'sent');

          let reportMsg = `✅ Berhasil: **${remindResult.sentCount}**\n❌ Gagal: **${remindResult.failCount}**\n⚠️ Tanpa Link: **${skippedCount}**`;

          if (sentList.length > 0) {
            const sent = sentList.map(r => `• ${r.name}`).join('\n');
            reportMsg += `\n\n**Dikirim ke:**\n${sent.length > 900 ? sent.substring(0, 900) + '... (dan lainnya)' : sent}`;
          }

          if (remindResult.failCount > 0 || skippedCount > 0) {
            const issues = remindResult.results
              .filter(r => r.status !== 'sent')
              .map(r => `• ${r.name} (${r.status === 'skipped' ? 'Belum ada Link ID' : (r.reason || r.error || 'Unknown error')})`)
              .join('\n');

            reportMsg += `\n\n**Daftar Masalah:**\n${issues.length > 900 ? issues.substring(0, 900) + '... (dan lainnya)' : issues}`;
          }

          await interaction.editReply(reportMsg);
          break;
        case 'ask-siggy': await handleAskSiggy(interaction); break;
        case 'bayar': await handleBayar(interaction); break;
        case 'avatar': await handleAvatar(interaction); break;
        case 'choose': await handleChoose(interaction); break;
        case 'flip':
          setLastCommand(userId, 'flip', options);
          await handleFlip(interaction);
          break;
        case 'roll':
          setLastCommand(userId, 'roll', options);
          await handleRoll(interaction);
          break;
        case 'koleksi':
          await handleKoleksi(interaction);
          break;
        case 'hug':
          setLastCommand(userId, 'hug', options);
          await handleHug(interaction);
          break;
        case 'slap':
          setLastCommand(userId, 'slap', options);
          await handleSlap(interaction);
          break;
        case 'pat':
          setLastCommand(userId, 'pat', options);
          await handlePat(interaction);
          break;
        case 'highfive':
          setLastCommand(userId, 'highfive', options);
          await handleHighfive(interaction);
          break;
        case 'fact':
          setLastCommand(userId, 'fact', options);
          await handleFact(interaction);
          break;
        case 'quote': await handleQuote(interaction); break;
        case 'shuffle': await handleShuffle(interaction); break;
        case 'rate': await handleRate(interaction); break;
        case 'howgay': await handleHowGay(interaction); break;
        case 'simp': await handleSimp(interaction); break;
      }
      return;
    }

    // 2. HANDLE BUTTONS
    if (interaction.isButton()) {
      const { customId } = interaction;

      // A button token is only valid for 3s after Discord stamps it. Log how
      // much of that budget was already gone before the event reached us: a big
      // number here means the delay is upstream (gateway delivery or the REST
      // queue), not in the handler below.
      console.log(`[btn] ${customId} age=${Date.now() - interaction.createdTimestamp}ms ping=${Math.round(client.ws.ping)}ms`);

      // Basic buttons
      if (customId.startsWith('copy_')) {
        const embed = interaction.message.embeds[0];
        const content = embed ? embed.description : 'No content';
        const title = embed ? embed.title : '';
        return interaction.reply({
          content: `📋 **Message copied!**\n\`\`\`\n${title ? title + '\n\n' : ''}${content.slice(0, 1900)}\n\`\`\``,
          ephemeral: true,
        });
      }
      
      if (customId.startsWith('like_') || customId.startsWith('dislike_')) {
        return interaction.reply({
          content: customId.startsWith('like_') ? '👍 You liked this message!' : '👎 You disliked this message.',
          ephemeral: true,
        });
      }

      // Reload logic
      if (customId.startsWith('reload_')) {
        const lastCmd = getLastCommand(interaction.user.id);
        if (!lastCmd) return interaction.reply({ content: '❌ No previous command to reload.', ephemeral: true });
        
        const { name } = lastCmd;
        if (name === 'roll' || name === 'flip') {
          await interaction.deferReply();
          const { handleRoll, handleFlip } = require('./commands/utility.cjs');
          if (name === 'roll') await handleRoll(interaction, { saveCommand: false });
          else await handleFlip(interaction);
        } else if (['hug', 'slap', 'pat', 'highfive', 'fact'].includes(name)) {
          const { handleHug, handleSlap, handlePat, handleHighfive, handleFact } = require('./commands/fun.cjs');
          const handlers = { hug: handleHug, slap: handleSlap, pat: handlePat, highfive: handleHighfive, fact: handleFact };
          await handlers[name](interaction);
        } else {
          await interaction.reply({ content: `❌ Reload not supported for /${name}`, ephemeral: true });
        }
        return;
      }

      // Invoice & Payment Buttons
      if (customId.startsWith('invoice_pay_') || customId.startsWith('inv_pay_')) return handleInvoiceButton(interaction, 'pay');
      if (customId.startsWith('invoice_bayar_') || customId.startsWith('inv_bayar_')) return handleInvoiceButton(interaction, 'bayar');
      if (customId.startsWith('invoice_settle_')) return handleInvoiceButton(interaction, 'settle');
      if (customId.startsWith('invoice_edit_')) return handleInvoiceButton(interaction, 'edit');
      if (customId.startsWith('invoice_add_')) return handleInvoiceButton(interaction, 'add');
      if (customId.startsWith('invoice_del_') || customId.startsWith('inv_del_')) return handleInvoiceButton(interaction, 'delete');
      if (customId.startsWith('mark_paid_page_')) return handleMarkPaidPage(interaction);
      if (customId.startsWith('analytics_prev_')) return handleAnalyticsPagination(interaction, 'prev');
      if (customId.startsWith('analytics_next_')) return handleAnalyticsPagination(interaction, 'next');
      if (customId.startsWith('bayar_confirm_bills|')) return handleBayarConfirmBills(interaction);
      if (customId.startsWith('payment_confirm|')) return handlePaymentConfirm(interaction, 'confirm');
      if (customId.startsWith('payment_reject|')) return handlePaymentConfirm(interaction, 'reject');
      if (customId.startsWith('proof_reject|')) return handleProofReject(interaction);
      // BCA live sync suggestion: Lunasi <kandidat> / Abaikan (owner only, lib/bca-suggest.cjs).
      if (customId.startsWith('bcasug|')) return require('./lib/bca-suggest.cjs').handleButton(interaction);

      return;
    }

    // 3. HANDLE SELECT MENUS
    if (interaction.isStringSelectMenu()) {
      const { customId } = interaction;
      if (customId.startsWith('mark_paid_select_')) {
        const { handleMarkPaidSelect } = require('./commands/invoice-simple.cjs');
        return handleMarkPaidSelect(interaction);
      }
      if (customId === 'delete_invoice_select') return handleDeleteInvoiceSelect(interaction);
      if (customId.startsWith('invoice_edit_pick|')) {
        const { handleInvoiceEditPick } = require('./commands/invoice-simple.cjs');
        return handleInvoiceEditPick(interaction);
      }
      if (customId === 'find_debt_select') {
        const { handleFindDebtSelect } = require('./commands/invoice-simple.cjs');
        return handleFindDebtSelect(interaction);
      }
      if (customId === 'bayar_select_invoice') return handleBayarSelectInvoice(interaction);
      if (customId === 'bayar_select_creator') return handleBayarSelectCreator(interaction);
      if (customId.startsWith('bayar_select_bills|')) return handleBayarSelectBills(interaction);
      if (customId.startsWith('bayar_select_person_')) return handleBayarSelectPerson(interaction);
      if (customId.startsWith('proof_creator|')) return handleProofCreatorSelect(interaction);
      if (customId.startsWith('proof_bills|')) return handleProofBillsSelect(interaction);
      return;
    }

    // 4. HANDLE MODAL SUBMITS
    if (interaction.isModalSubmit()) {
      const { customId } = interaction;
      if (customId === 'invoice_create_modal') return processInvoiceCreateModal(interaction);
      if (customId.startsWith('mark_paid_modal_')) return processMarkPaidModal(interaction, customId.replace('mark_paid_modal_', ''));
      if (customId.startsWith('add_people_modal_')) {
        const { handleAddPeopleSubmit } = require('./commands/invoice-simple.cjs');
        return handleAddPeopleSubmit(interaction);
      }
      if (customId.startsWith('invoice_edit_modal|')) {
        const { handleInvoiceEditSubmit } = require('./commands/invoice-simple.cjs');
        return handleInvoiceEditSubmit(interaction);
      }
      if (customId === 'payment_set_modal') return processPaymentSetModal(interaction);
      return;
    }

  } catch (error) {
    console.error('[Consolidated Interaction Handler] Global Error:', error);
    try {
      if (!interaction.replied && !interaction.deferred) {
        await interaction.reply({ content: `❌ Interaction Error: ${error.message}`, ephemeral: true });
      } else {
        await interaction.editReply({ content: `❌ Interaction Error: ${error.message}`, components: [] });
      }
    } catch (e) { console.error('Failed to report interaction error:', e); }
  } finally {
    // Every exit path, including the dozens of early returns above.
    disarmGuard();
  }
});

// ============ MESSAGE HANDLING (@Mentions) ============
// Conversation history lives in db.cjs (JSON store).

// ============ THANKS AUTO-REPLY ============
// Message Content is not granted, so Siggy can't read normal messages. Instead a
// server AutoMod keyword rule (alert-only, never blocks) matches thanks-style
// words, and Discord hands us the match through AutoModerationActionExecution.
// Rule "siggy-thanks" lives in Bang The Cry!; edit its keywords in Server Settings.
// A server listed in THANKS_REPLY_GUILDS replies in every channel and has its own copy of
// the rule (scratchpad automod-clone.cjs), alerting into a hidden #siggy-log.
const THANKS_RULE_IDS = new Set([
  '1555130625898450974', // Bang The Cry!
]);
const THANKS_REPLY_CHANNELS = new Set([
  '1455014277847973984', // #obrolan-pecundang
  '1575118797596266516', // #siggy-spam
]);
// Aku OnePieceTeRpadu... Season 2 (1509843155963609118, rule 1567132667088998430) was turned off on 5 Nov 2026.
const THANKS_REPLY_GUILDS = new Set([]);
const repliesThanksIn = (guildId, channelId) => THANKS_REPLY_CHANNELS.has(channelId) || THANKS_REPLY_GUILDS.has(guildId);

// AutoMod always skips members with Manage Server / Administrator, so for them
// the same reply also fires when they @mention Siggy (mentions carry content).
// Built from utils/thanks-words.json, the same list the AutoMod rule uses, so
// the two paths can't drift. prefix = start of a word, exact = whole word,
// anywhere = scripts written without spaces (CJK, Thai, ...).
const THANKS_WORDS = require('./utils/thanks-words.json');
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const THANKS_PATTERN = new RegExp(
  `(?:^|[^\\p{L}\\p{N}])(?:${THANKS_WORDS.prefix.map(reEsc).join('|')})` +
  `|(?:^|[^\\p{L}\\p{N}])(?:${THANKS_WORDS.exact.map(reEsc).join('|')})(?=[^\\p{L}\\p{N}]|$)` +
  `|(?:${THANKS_WORDS.anywhere.map(reEsc).join('|')})`,
  'iu'
);

// Words with their own reply (thanks-words.json "special"), e.g. bokur -> kek monyet.
// Checked before the thanks list, so a message carrying both gets the special one.
// A reply is sometimes one of the GIFs in its assets/<folder> instead of the text.
const gifsIn = (folder) => {
  const dir = require('path').join(__dirname, 'assets', folder);
  try { return fs.readdirSync(dir).filter((f) => f.endsWith('.gif')).map((f) => require('path').join(dir, f)); }
  catch { return []; }
};
const REPLY_GIF_CHANCE = 1 / 2;
// prefix = start of a word (AutoMod 'word*'), exact = whole word (AutoMod 'word'),
// same meaning as the thanks list. Approval words (ok, kk, acc) must be exact.
// anywhere = scripts written without spaces (CJK, Thai) and emoji (AutoMod '*word*').
const wordsPattern = ({ prefix = [], exact = [], anywhere = [] }) => new RegExp([
  prefix.length && `(?:^|[^\\p{L}\\p{N}])(?:${prefix.map(reEsc).join('|')})`,
  exact.length && `(?:^|[^\\p{L}\\p{N}])(?:${exact.map(reEsc).join('|')})(?=[^\\p{L}\\p{N}]|$)`,
  anywhere.length && `(?:${anywhere.map(reEsc).join('|')})`,
].filter(Boolean).join('|'), 'iu');
const SPECIAL_REPLIES = (THANKS_WORDS.special || []).map((s) => ({
  words: [...(s.prefix || []), ...(s.exact || []), ...(s.anywhere || [])].map((w) => w.toLowerCase()),
  pattern: wordsPattern(s),
  reply: s.reply,
  replies: s.replies || null, // several texts: one is picked at random each time
  folder: s.gifs || null,
  gifs: s.gifs ? gifsIn(s.gifs) : [],
}));
const KEK_KEONG = { reply: 'kek keong \u{1F40C}', folder: 'kek-keong', gifs: gifsIn('kek-keong') };
// Collection name for a GIF folder, e.g. a win in another category than the one just shown.
const labelOfFolder = (folder) => [KEK_KEONG, ...SPECIAL_REPLIES].find((r) => r.folder === folder)?.reply || folder;

// A non-admin writing "thx @Siggy" triggers both paths; reply once per message.
const thanksReplied = new Set();

// Cooldown like Mudae: REPLY_LIMIT replies per person per window, the window resets
// for everyone at the same clock time (every 3 h from 00:00 UTC). Once over, Siggy
// says so once and then stays quiet until the reset. In memory; a restart resets it.
const REPLY_LIMIT = 10;
const REPLY_WINDOW_MS = 3 * 3600 * 1000;
const replyUse = new Map(); // userId -> { window, n, warned }
function takeReplySlot(userId) {
  if (!userId) return { ok: true };
  const window = Math.floor(Date.now() / REPLY_WINDOW_MS);
  let u = replyUse.get(userId);
  if (!u || u.window !== window) { u = { window, n: 0, warned: false }; replyUse.set(userId, u); }
  if (u.n < REPLY_LIMIT) { u.n += 1; return { ok: true }; }
  const resetAt = Math.floor(((window + 1) * REPLY_WINDOW_MS) / 1000);
  if (u.warned) return { ok: false };
  u.warned = true;
  return { ok: false, warn: `⏳ jatah balesan Siggy lo abis (${REPLY_LIMIT}x per 3 jam), reset <t:${resetAt}:R>` };
}

const gifCollection = require('./utils/gif-collection.cjs');
const CARD_DROP_CHANNEL = '1575118797596266516'; // #siggy-spam
const COLLECTION_GIF_CHANCE = 1 / 10;

// /koleksi: GIF counts per category this month (Tegar's request, 9 Dec 2026).
const COLLECTION_CATS = ['kek-keong', 'kek-monyet', 'tepuk-tangan'];
async function handleKoleksi(interaction) {
  const who = interaction.options.getUser('user') || interaction.user;
  const s = gifCollection.summary(who.id, COLLECTION_CATS);
  const [y, m] = s.month.split('-').map(Number);
  const bulan = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const lines = s.cats.map((c) => `${c.have >= c.total ? '✅' : '▫️'} **${labelOfFolder(c.category)}** ${c.have}/${c.total}`);
  const notes = [];
  if (s.winner) notes.push(s.winner.userId === who.id ? '🍱 pemenang bulan ini' : `pemenang bulan ini: ${s.winner.username}`);
  else notes.push('belum ada pemenang bulan ini, yang pertama lengkap 10/10 dapet makan siang gratis');
  if (s.barred) notes.push('menang bulan lalu, jadi bulan ini gak bisa menang (tetap bisa ngumpulin)');
  notes.push('koleksi reset tiap awal bulan');
  await interaction.reply({
    content: [`📚 Koleksi GIF **${who.username}**, ${bulan}`, ...lines, `-# ${notes.join(' · ')}`].join('\n'),
    allowedMentions: { parse: [] },
  });
}

async function replyKekKeong(channelOrId, messageId, { reply, replies, gifs, folder } = KEK_KEONG, user = {}) {
  if (thanksReplied.has(messageId)) return;
  thanksReplied.add(messageId);
  if (thanksReplied.size > 500) thanksReplied.delete(thanksReplied.values().next().value);
  try {
    const channel = typeof channelOrId === 'string' ? await client.channels.fetch(channelOrId) : channelOrId;
    const slot = takeReplySlot(user.id);
    if (!slot.ok) {
      if (slot.warn) {
        await channel.send({ content: slot.warn, reply: { messageReference: messageId, failIfNotExists: false }, allowedMentions: { repliedUser: false } });
      }
      return;
    }
    // In #siggy-spam every GIF goes into a collection, so GIFs are rarer there (Daffa, 7 Dec 2026).
    const gifChance = channel.id === CARD_DROP_CHANNEL ? COLLECTION_GIF_CHANCE : REPLY_GIF_CHANCE;
    const gif = gifs.length && Math.random() < gifChance ?gifs[Math.floor(Math.random() * gifs.length)] : null;
    const gifName = gif ? require('path').basename(gif) : null;
    // Every GIF shown in #siggy-spam goes into the person's collection
    // (utils/gif-collection.cjs has the rules); elsewhere the GIF is just a reply.
    // Only the /koleksi categories drop cards: a small folder (scrutinize) must never win the lunch.
    const card = gif && folder && COLLECTION_CATS.includes(folder) && channel.id === CARD_DROP_CHANNEL
      ? gifCollection.maybeDropCard({ userId: user.id, username: user.username, category: folder, gifName, total: gifs.length })
      : null;
    let content;
    if (card?.kind === 'won') {
      content = `\u{1F389} <@${user.id}> koleksi **${labelOfFolder(card.category)}** lengkap ${card.total}/${card.total}! ` +
        `kamu pemenang bulan ini, makan siang berikutnya di invoice Daffa gratis \u{1F371}`;
    } else if (card?.kind === 'full') {
      content = `\u{1F389} koleksi **${reply}** lengkap ${card.total}/${card.total}! ` +
        `jatah makan gratis bulan ini udah diambil ${card.winner || 'orang lain'}. ` +
        `koleksi semua orang reset ke 0 tiap awal bulan`;
    } else if (card?.kind === 'barred') {
      content = `\u{1F389} koleksi **${reply}** lengkap ${card.total}/${card.total}! ` +
        `tapi kamu udah menang bulan lalu, jadi bulan ini gak bisa menang lagi. koleksi reset ke 0 tiap awal bulan`;
    } else if (card?.kind === 'new') {
      content = `✨ GIF baru masuk koleksi: **${reply}** ${card.count}/${card.total}`;
    }
    await channel.send({
      ...(gif ? { files: [{ attachment: gif, name: gifName }], ...(content ? { content } : {}) } : { content: replies ? replies[Math.floor(Math.random() * replies.length)] : reply }),
      reply: { messageReference: messageId, failIfNotExists: false },
      allowedMentions: card?.kind === 'won' ? { users: [user.id], repliedUser: true } : { repliedUser: false },
    });
  } catch (e) {
    console.error('[Thanks Reply] Error:', e.message);
  }
}

client.on('autoModerationActionExecution', async (execution) => {
  // Discord fires one execution per rule action; the rule only has the alert action.
  if (!THANKS_RULE_IDS.has(execution.ruleId)) return;
  if (!repliesThanksIn(execution.guild?.id, execution.channelId) || !execution.messageId) return;
  // matchedKeyword is the rule keyword itself ("bokur*"), readable without Message Content.
  const kw = String(execution.matchedKeyword || '').replace(/\*/g, '').toLowerCase();
  const special = SPECIAL_REPLIES.find((s) => s.words.includes(kw));
  await replyKekKeong(execution.channel ?? execution.channelId, execution.messageId, special,
    { id: execution.userId, username: execution.member?.user?.username });
});

client.on('messageCreate', async (message) => {
  // Ignore bot messages
  if (message.author.bot) return;

  // NOTE: this handler used to increment state.contributionCount and
  // state.eventParticipationCount on every post in #contributions / #event.
  // Nothing ever read those two fields — /check sources its numbers from
  // activity-state.json (see readActivityCounts), which is produced by
  // fetch-activity.cjs and already excludes users who left. The event branch was
  // worse than useless: it created a stored profile for anyone merely @mentioned
  // in a channel, including people who never interacted with the bot at all.
  // Both were removed; the counters are computed by the daily job instead.

  // Handle payment proof DMs (DM = no guild)
  if (!message.guild) {
    // Owner's finance commands ("rekap", "kat ...") never reach the payment-proof flow.
    try { if (await bcaFinance.handleOwnerDM(message)) return; }
    catch (e) { console.error('[BCA] DM command error:', e); }
    try { await handlePaymentProofDM(message, client); }
    catch (e) { console.error('[Payment Proof DM] Error:', e); }
    return; // Don't process DMs further
  }

  // Check if message is in allowed channel (per-server)
  if (!isChannelAllowed(message.guildId, message.channelId)) return;

  // Only respond if @mentioned. ignoreEveryone: an @here/@everyone ping counts
  // as a mention of every member (Siggy included) by default, so announcements
  // were dragging the AI reply out on the whole channel.
  if (!message.mentions.has(client.user, { ignoreEveryone: true })) return;

  if (repliesThanksIn(message.guildId, message.channelId)) {
    const text = message.content.replace(/<@[!&]?\d+>/g, ' ');
    const special = SPECIAL_REPLIES.find((s) => s.pattern.test(text));
    const who = { id: message.author.id, username: message.author.username };
    if (special) return replyKekKeong(message.channel, message.id, special, who);
    if (THANKS_PATTERN.test(text)) return replyKekKeong(message.channel, message.id, undefined, who);
  }

  // Servers where AI chat replies are disabled (Siggy still runs slash commands
  // / scheduled posts there, but won't auto-respond to mentions).
  const AI_CHAT_DISABLED_GUILDS = new Set(['1455014277197860908']);
  if (AI_CHAT_DISABLED_GUILDS.has(message.guildId)) return;

  // Remove @Siggy from message
  const cleanMessage = message.content
    .replace(/<@!?(\d+)>/, '')
    .trim();

  if (!cleanMessage) {
    return message.reply('Nya? You called me? *tilts head* 🐱');
  }

  // Get user state and history from database
  const userId = message.author.id;
  const state = getUserState(userId, message.guildId);
  state.userName = message.author.username; // Update username
  saveUserState(state);
  const history = getConversationHistory(userId, 10);
  const isFirstMessage = history.length === 0;

  // Check for easter eggs
  const easterEgg = checkEasterEggs(cleanMessage);

  // Update form if easter egg suggests it
  if (easterEgg.triggered && easterEgg.formHint) {
    state.form = easterEgg.formHint;
  }

  try {
    // Defer reply (API calls can be slow)
    await message.channel.sendTyping();

    // Build request with all params from website
    const requestBody = {
      message: cleanMessage,
      conversationHistory: history,
      userId,
      isFirstMessage,
      userName: message.author.username,
      currentForm: state.form,
      relationshipScore: state.relationshipScore,
    };

    const response = await fetch(`${CONFIG.apiBaseUrl}/api/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      throw new Error(`API ${response.status}: ${response.statusText}`);
    }

    const data = await response.json();
    let botResponse = data.response || data.message || 'Nya? Something went wrong...';

    // If easter egg has hardcoded response, use that instead
    if (easterEgg.triggered && easterEgg.response) {
      botResponse = easterEgg.response;
    }

    // Extract mood from API response
    const moodMatch = botResponse.match(/\[MOOD:(\w+)\]\s*/i);
    let mood = state.mood;

    if (moodMatch) {
      mood = moodMatch[1].toUpperCase();
    } else if (easterEgg.triggered && easterEgg.moodOverride) {
      mood = easterEgg.moodOverride;
    } else if (data.currentMood) {
      mood = data.currentMood.toUpperCase();
    }

    // Clean the response
    let cleanResponse = botResponse.replace(/\[MOOD:[^\]]+\]\s*/gi, '').trim();

    // Format italic actions to be on their own line
    // If *action* is not followed by a newline, add one
    cleanResponse = cleanResponse.replace(/\*([^*]+)\*([^\n])/g, '*$1*\n$2');

    // Update user state from API (mood updated, count already tracked)
    state.mood = mood;
    if (data.relationshipScore) {
      state.relationshipScore = data.relationshipScore;
    }
    saveUserState(state);

    // Save for reload functionality
    setLastCommand(message.author.id, 'chat', { message: cleanMessage });

    // Get sprite and color for mood
    const spriteUrl = SPRITES[state.form][mood] || SPRITES[state.form].DEFAULT;
    const embedColor = MOOD_COLORS[mood] || MOOD_COLORS.DEFAULT;
    const moodEmoji = getMoodEmoji(mood);
    const relationshipLevel = getRelationshipLevel(state.relationshipScore);

    // Create embed with reaction buttons
    const embed = new EmbedBuilder()
      .setColor(embedColor)
      .setAuthor({ name: `Siggy (${state.form})`, iconURL: SPRITES.CAT.DEFAULT })
      .setDescription(cleanResponse)
      .setThumbnail(spriteUrl)
      .setFooter({
        text: `Multiversal Cat Girl AI • Mood: ${mood} ${moodEmoji} • bond: ${relationshipLevel}`
      })
      .setTimestamp();

    // Add action buttons (improved with labels + better emojis)
    const row = new ActionRowBuilder()
      .addComponents(
        new ButtonBuilder()
          .setCustomId(`like_${message.id}`)
          .setLabel('Like')
          .setEmoji('✅')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`dislike_${message.id}`)
          .setLabel('Dislike')
          .setEmoji('❌')
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId(`reload_${message.id}`)
          .setLabel('Reload')
          .setEmoji('🔄')
          .setStyle(ButtonStyle.Primary)
      );

    await message.reply({ embeds: [embed], components: [row] });

    // Save conversation to database
    addConversationMessage(userId, 'user', cleanMessage);
    addConversationMessage(userId, 'assistant', cleanResponse);

  } catch (error) {
    console.error('Chat error:', error);
    await message.reply(`*flicks tail nervously* 😿 My cosmic connection glitched! Error: ${error.message}`);
  }
});

// ============ HEALTHCHECK SERVER (for Railway) ============
const http = require('http');

const PORT = process.env.PORT || 8888;

// Bind to loopback by default. This server exposes an endpoint that makes the
// bot post into a guild channel, so it must not be reachable from the internet
// unless someone deliberately opts in via HEALTH_BIND_HOST.
const BIND_HOST = process.env.HEALTH_BIND_HOST || '127.0.0.1';

// Shared secret for /api/refresh-invoice. Fail closed: with no secret
// configured the endpoint is disabled rather than left open.
const INTERNAL_API_TOKEN = process.env.INTERNAL_API_TOKEN || '';

// Constant-time compare so a wrong token can't be recovered by timing.
const crypto = require('crypto');
function tokenMatches(supplied) {
  if (!INTERNAL_API_TOKEN || !supplied) return false;
  const a = Buffer.from(String(supplied));
  const b = Buffer.from(INTERNAL_API_TOKEN);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const MAX_BODY_BYTES = 16 * 1024;

// Owner DMs from the live BCA sync (login needed, payment suggestions).
const bcaSyncHandler = bcaSync.createHandler({
  finance: bcaFinance,
  // Plain text, or a ready message (suggestion embed + buttons).
  notifyOwner: async (msg) => {
    const owner = await client.users.fetch(process.env.BCA_OWNER_ID);
    await owner.send(typeof msg === 'string' ? { content: msg, allowedMentions: { parse: [] } } : msg);
  },
  // "N transaksi baru" digest after each sync that adds rows. BCA_LIVE_DIGEST=0 turns it off.
  notifyNewRows: process.env.BCA_LIVE_DIGEST === '0' ? null : async (text) => {
    const owner = await client.users.fetch(process.env.BCA_OWNER_ID);
    await owner.send({ content: text, allowedMentions: { parse: [] } });
  },
  // Lets a single sure match be settled without a click (lib/bca-suggest.cjs autoSettle).
  guildOf: (guildId) => client.guilds.cache.get(guildId),
});
const loginLinkSentAt = new Map(); // discordId -> ms, rate limit for /api/send-login-link

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    // Liveness only — no guild//server details, this is not an admin surface.
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'healthy',
      uptime: process.uptime(),
      discord: client.isReady() ? 'connected' : 'connecting',
    }));
  } else if (req.url === '/api/refresh-invoice' && req.method === 'POST') {
    if (!INTERNAL_API_TOKEN) {
      res.writeHead(503);
      return res.end('Endpoint disabled: INTERNAL_API_TOKEN is not configured');
    }
    if (!tokenMatches(req.headers['x-siggy-token'])) {
      res.writeHead(401);
      return res.end('Unauthorized');
    }

    let body = '';
    let aborted = false;
    req.on('data', chunk => {
      if (aborted) return;
      body += chunk.toString();
      if (body.length > MAX_BODY_BYTES) {
        aborted = true;
        res.writeHead(413);
        res.end('Payload too large');
        req.destroy();
      }
    });
    req.on('end', async () => {
      if (aborted) return;
      try {
        const data = JSON.parse(body);
        const { invoiceId } = data;

        if (!invoiceId) {
          res.writeHead(400);
          return res.end('Missing invoiceId');
        }

        // The guild comes from the invoice record itself, never from the
        // request. The old code fell back to client.guilds.cache.first(),
        // which could redraw an invoice into an unrelated server.
        const { getInvoice } = require('./utils/invoice-db.cjs');
        const invoice = getInvoice(invoiceId);
        if (!invoice) {
          res.writeHead(404);
          return res.end('Invoice not found');
        }

        const guild = client.guilds.cache.get(invoice.guildId);

        if (!guild) {
          res.writeHead(404);
          return res.end('Guild not found');
        }

        const { refreshInvoiceMessage } = require('./commands/invoice-simple.cjs');
        const result = await refreshInvoiceMessage(invoiceId, guild);

        res.writeHead(result.success ? 200 : 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        // Don't echo internal error text back over HTTP.
        console.error('[refresh-invoice] error:', e.message);
        res.writeHead(500);
        res.end('Internal error');
      }
    });
  } else if (req.url === '/api/send-login-link' && req.method === 'POST') {
    // invoice.decka.my.id member login: the web signs a short-lived link and
    // Siggy DMs it, so owning the Discord account is the proof of identity.
    if (!INTERNAL_API_TOKEN) {
      res.writeHead(503);
      return res.end('Endpoint disabled: INTERNAL_API_TOKEN is not configured');
    }
    if (!tokenMatches(req.headers['x-siggy-token'])) {
      res.writeHead(401);
      return res.end('Unauthorized');
    }

    let body = '';
    let aborted = false;
    req.on('data', chunk => {
      if (aborted) return;
      body += chunk.toString();
      if (body.length > MAX_BODY_BYTES) {
        aborted = true;
        res.writeHead(413);
        res.end('Payload too large');
        req.destroy();
      }
    });
    req.on('end', async () => {
      if (aborted) return;
      try {
        const { discordId, url } = JSON.parse(body);
        // Only ever DM a login link to our own site, so a leaked token can't
        // turn Siggy into a phishing sender.
        const base = (process.env.INVOICE_PUBLIC_URL || 'https://invoice.decka.my.id').replace(/\/+$/, '');
        if (!/^\d{17,20}$/.test(String(discordId)) || typeof url !== 'string' || !url.startsWith(`${base}/invoice/auth/verify?t=`)) {
          res.writeHead(400);
          return res.end('Bad request');
        }
        // Anyone can type a name on the site; cap how often one person gets pinged.
        const last = loginLinkSentAt.get(discordId) || 0;
        if (Date.now() - last < 60_000) {
          res.writeHead(429);
          return res.end('Too many requests');
        }
        loginLinkSentAt.set(discordId, Date.now());

        const user = await client.users.fetch(discordId);
        await user.send(
          `🔐 Link login tagihan kamu di invoice.decka.my.id (berlaku 10 menit):\n${url}\n\n` +
          `_Gak ngerasa minta? Abaikan aja, gak ada yang bisa masuk tanpa link ini._`
        );
        res.writeHead(200);
        res.end('ok');
      } catch (e) {
        // Most often the user has DMs from server members turned off.
        console.error('[send-login-link] error:', e.message);
        res.writeHead(502);
        res.end('DM failed');
      }
    });
  } else if (req.url?.startsWith('/api/user-avatar/') && req.method === 'GET') {
    // invoice.decka.my.id shows Discord profile pictures; the web has no bot
    // token, so it asks here for the avatar hash and loads the image from the CDN.
    if (!tokenMatches(req.headers['x-siggy-token'])) {
      res.writeHead(401);
      return res.end('Unauthorized');
    }
    const id = req.url.slice('/api/user-avatar/'.length);
    if (!/^\d{17,20}$/.test(id)) {
      res.writeHead(400);
      return res.end('Bad request');
    }
    client.users.fetch(id)
      .then(user => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ avatar: user.avatar || null }));
      })
      .catch(e => {
        console.error('[user-avatar] error:', e.message);
        res.writeHead(404);
        res.end('Not found');
      });
  } else if (req.url?.startsWith('/api/finance/') && tokenMatches(req.headers['x-siggy-token'])) {
    // invoice.decka.my.id/invoice/keuangan. The web passes the logged-in
    // Discord id; only the BCA owner gets anything back. The ledger key never
    // leaves this process.
    const u = new URL(req.url, 'http://local');
    const reply = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    // myBCA agent long-poll / statement upload / Sync button (lib/bca-sync.cjs).
    if (bcaSyncHandler(req, res, u)) return;
    if (u.pathname === '/api/finance/data' && req.method === 'GET') {
      if (!bcaFinance.isOwner(u.searchParams.get('viewer'))) return reply(403, { error: 'forbidden' });
      try { return reply(200, bcaFinance.webData()); }
      catch (e) { console.error('[finance-web] data failed:', e.message); return reply(500, { error: 'internal' }); }
    }
    if (u.pathname === '/api/finance/budget' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; if (body.length > MAX_BODY_BYTES) req.destroy(); });
      req.on('end', () => {
        try {
          const { viewer, category, amount } = JSON.parse(body || '{}');
          if (!bcaFinance.isOwner(viewer)) return reply(403, { error: 'forbidden' });
          if (typeof category !== 'string' || !category.trim() || category.length > 60 || (amount != null && typeof amount !== 'number')) return reply(400, { error: 'bad request' });
          const r = bcaFinance.setBudget(category, amount);
          return r ? reply(200, r) : reply(400, { error: 'bad request' });
        } catch (e) {
          console.error('[finance-web] budget failed:', e.message);
          return reply(400, { error: 'bad request' });
        }
      });
      return;
    }
    if (u.pathname === '/api/finance/category' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; if (body.length > MAX_BODY_BYTES) req.destroy(); });
      req.on('end', () => {
        try {
          const { viewer, txId, category } = JSON.parse(body || '{}');
          if (!bcaFinance.isOwner(viewer)) return reply(403, { error: 'forbidden' });
          if (typeof txId !== 'string' || (category != null && typeof category !== 'string')) return reply(400, { error: 'bad request' });
          const r = bcaFinance.setCategory(txId, category);
          return r ? reply(200, r) : reply(404, { error: 'not found' });
        } catch (e) {
          console.error('[finance-web] category failed:', e.message);
          return reply(400, { error: 'bad request' });
        }
      });
      return;
    }
    return reply(404, { error: 'not found' });
  } else if (req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Siggy Discord Bot is running! 🐱');
  } else {
    res.writeHead(404);
    res.end('Not found');
  }
});

server.listen(PORT, BIND_HOST, () => {
  console.log(`🏥 Healthcheck server running on ${BIND_HOST}:${PORT}` +
    (INTERNAL_API_TOKEN ? '' : ' (refresh-invoice disabled: no INTERNAL_API_TOKEN)'));
}).on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`⚠️ Port ${PORT} already in use, skipping healthcheck server`);
  } else {
    console.error('Healthcheck server error:', err);
  }
});

// ============ START ============
console.log('🚀 Starting Siggy Discord Bot (Enhanced)...');

// Register commands first, then login
registerCommands().then((success) => {
  if (success) {
    console.log('✅ Command registration successful, logging in...');
    client.login(CONFIG.token);
  } else {
    console.error('❌ Command registration FAILED!');
    console.error('   Bot will start anyway, but slash commands may not work.');
    console.error('   Check your environment variables and try again.');
    client.login(CONFIG.token);
  }
}).catch((error) => {
  console.error('❌ Fatal error during command registration:', error);
  console.error('   Exiting...');
  process.exit(1);
});

module.exports = { client, setLastCommand, getLastCommand };
