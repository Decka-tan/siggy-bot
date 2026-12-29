/**
 * Siggy Discord bot (VPS, PM2).
 * Split bills, payment confirmation, scheduled posts, AutoMod word replies, fun commands.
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

const { sendAllReminders } = require('./utils/reminder-system.cjs');
const { postDebtCallout } = require('./utils/debt-callout.cjs');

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
const nitip = require('./commands/nitip.cjs');
const deposit = require('./commands/deposit.cjs');
const depositOffers = require('./commands/deposit-offers.cjs');
const moneyCard = require('./lib/money-card.cjs');

const {
  getInvoice,
  markMultiplePaid,
  addParticipants,
  deleteInvoice,
} = require('./utils/invoice-db.cjs');

// Commands every server gets (invoice/payment ones are per-guild, see registerCommands).
const generalCommands = [
  {
    name: 'koleksi',
    description: 'Lihat koleksi GIF Siggy bulan ini',
    options: [
      { name: 'user', description: 'Koleksi siapa (kosongin = punya kamu)', type: 6, required: false },
    ],
  },
  {
    name: 'mood',
    description: 'Share how you\'re feeling today',
    options: [{
      name: 'mood',
      description: 'How are you feeling?',
      type: 3,
      required: true,
      choices: ['Great', 'Good', 'Normal', 'Bad', 'Awful', 'Umazing', 'Down', 'Up'].map((m) => ({ name: m, value: m })),
    }],
  },
  { name: 'help', description: 'Daftar command Siggy' },
];

// ============ CONFIG ============
const CONFIG = {
  token: process.env.DISCORD_BOT_TOKEN,
  clientId: process.env.DISCORD_CLIENT_ID,
  guildId: process.env.DISCORD_GUILD_ID,
};

// Guild IDs allowed to use invoice commands
const INVOICE_GUILD_IDS = ['1455014277197860908', '1164825060440281128'];

// Guilds that only get some of those commands, and only in one channel.
const LIMITED_GUILDS = {
  // Kyou: Team Alpha Store, #pesen-naspad
  '1296404516857708576': { channelId: '1392359927418327060', commands: ['invoice-create', 'nitip'] },
};

// ============ COOLDOWN ============
// Cooldown settings (milliseconds)
const COOLDOWN_DURATION = 3000; // 3 seconds per user
const COOLDOWN_PER_COMMAND = {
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

// After an uncaught exception the process state is undefined; let PM2 restart us clean.
process.on('uncaughtException', (error) => {
  console.error('Uncaught exception:', error);
  process.exit(1);
});

client.on('error', (error) => {
  console.error('Discord client error:', error);
});

async function handleHelp(interaction) {
  const embed = new EmbedBuilder()
    .setColor(0xf5b301)
    .setTitle('Siggy')
    .addFields(
      { name: '🧾 Tagihan', value: '`/invoice-create` | `/bayar` | `/invoice-owe` | `/invoice-recap` | `/invoice-search` | `/invoice-analytics` | `/invoice-delete` | `/invoice-merge` | `/invoice-link` | `/payment-set` | `/invoice-refresh` | `/invoice-remind` | `/deposit`', inline: false },
      { name: '🍱 Nitip makan', value: '`/nitip` | `/nitip-menu`', inline: false },
      { name: '🐌 Lainnya', value: '`/mood` | `/koleksi` | `/help`', inline: false },
    )
    .setTimestamp();

  await interaction.reply({ embeds: [embed], ephemeral: true });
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

  const commands = generalCommands;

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
  const invoiceAndPaymentCommands = [...invoiceCommandsSimple, ...paymentCommands, ...nitip.nitipCommands, ...deposit.depositCommands];
  const SIGNATURE_FILE = path.join(
    process.env.DATA_DIR || path.join(__dirname, 'data'),
    'command-signature.json',
  );
  const signature = require('crypto')
    .createHash('sha256')
    .update(JSON.stringify({ commands, invoiceAndPaymentCommands, guildId: CONFIG.guildId, limited: LIMITED_GUILDS }))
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
    // DISCORD_GUILD_ID used to get its own copy of every command. Wipe that copy so
    // only the global set (and the invoice guilds below) remain.
    if (CONFIG.guildId && !INVOICE_GUILD_IDS.includes(CONFIG.guildId)) {
      await rest.put(Routes.applicationGuildCommands(CONFIG.clientId, CONFIG.guildId), { body: [] });
      console.log(`🧹 Cleared guild-only commands in ${CONFIG.guildId}`);
    }

    // Global set replaces whatever was there before (removed commands disappear).
    try {
      console.log(`🌐 Refreshing ${commands.length} global commands (replaces stale defs)...`);
      await rest.put(Routes.applicationCommands(CONFIG.clientId), { body: commands });
      console.log('✅ Global commands refreshed');
    } catch (e) {
      console.error('❌ Global command refresh failed:', e.message);
    }

    // Invoice & payment commands go to specific guilds only. Guilds in
    // FULL_COMMAND_GUILD_IDS also get the general set, so it updates instantly.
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
    for (const [guildId, limit] of Object.entries(LIMITED_GUILDS)) {
      try {
        const body = invoiceAndPaymentCommands.filter((c) => limit.commands.includes(c.name));
        await rest.put(Routes.applicationGuildCommands(CONFIG.clientId, guildId), { body });
        console.log(`✅ ${body.map((c) => `/${c.name}`).join(', ')} registered to guild: ${guildId}`);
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
  // Payday, big payments, weekly allowance, month-end savings, dead sync (lib/bca-nudges.cjs).
  cron.schedule('*/5 * * * *', () => {
    if (!client.isReady()) return;
    const send = async (msg) => (await client.users.fetch(process.env.BCA_OWNER_ID)).send(msg);
    require('./lib/bca-nudges.cjs').tick({ finance: bcaFinance, send, sync: bcaSync }).catch((e) => console.error('[BCA] nudges failed:', e.message));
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

// Nitip: close food orders at their deadline.
cron.schedule('* * * * *', () => {
  if (client.isReady()) nitip.tick(client).catch((e) => console.error('[Nitip] tick failed:', e.message));
}, { timezone: 'Asia/Jakarta' });

client.once('ready', () => {
  const instanceId = process.env.RENDER_SERVICE_ID || process.env.RAILWAY_SERVICE_NAME || 'LOCAL-' + Math.random().toString(36).substr(2, 5);
  console.log(`✅ ${client.user.tag} is online! [Instance: ${instanceId}]`);
  console.log(`📊 Serving ${client.guilds.cache.size} servers`);
  client.user.setActivity('/help', { type: 0 });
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

      const limit = LIMITED_GUILDS[guildId];
      if (limit?.commands.includes(commandName) && channelId !== limit.channelId) {
        return interaction.reply({ content: `\`/${commandName}\` cuma bisa dipakai di <#${limit.channelId}>.`, ephemeral: true });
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

      // Execute commands
      switch (commandName) {
        case 'help': await handleHelp(interaction); break;
        case 'mood': await handleMoodPost(interaction); break;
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
        case 'bayar': await handleBayar(interaction); break;
        case 'nitip': await nitip.handleNitip(interaction); break;
        case 'nitip-menu': await nitip.handleNitipMenu(interaction); break;
        case 'deposit': await deposit.handleDeposit(interaction); break;
        case 'koleksi':
          await handleKoleksi(interaction);
          break;
      }
      return;
    }

    // Food orders: every button, select and form of commands/nitip.cjs.
    if (interaction.customId?.startsWith(nitip.PREFIX)) return await nitip.handleNitipInteraction(interaction);
    // Deposits: every button, select and form of commands/deposit.cjs.
    if (interaction.customId?.startsWith(deposit.PREFIX)) return await deposit.handleDepositInteraction(interaction);
    // Money without a bill, offered as a deposit: commands/deposit-offers.cjs.
    if (interaction.customId?.startsWith(depositOffers.PREFIX)) return await depositOffers.handleOffer(interaction);
    // Category menu and form on the owner's money cards.
    if (interaction.customId?.startsWith(moneyCard.CATEGORY)) return await moneyCard.handleCategory(interaction);

    // 2. HANDLE BUTTONS
    if (interaction.isButton()) {
      const { customId } = interaction;

      // A button token is only valid for 3s after Discord stamps it. Log how
      // much of that budget was already gone before the event reached us: a big
      // number here means the delay is upstream (gateway delivery or the REST
      // queue), not in the handler below.
      console.log(`[btn] ${customId} age=${Date.now() - interaction.createdTimestamp}ms ping=${Math.round(client.ws.ping)}ms`);

      // Invoice & Payment Buttons
      if (customId.startsWith('invoice_pay_') || customId.startsWith('inv_pay_')) return handleInvoiceButton(interaction, 'pay');
      if (customId.startsWith('invoice_bayar_') || customId.startsWith('inv_bayar_')) return handleInvoiceButton(interaction, 'bayar');
      if (customId.startsWith('invoice_settle_')) return handleInvoiceButton(interaction, 'settle');
      if (customId.startsWith('invoice_edit_')) return handleInvoiceButton(interaction, 'edit');
      if (customId.startsWith('invoice_atur_')) return handleInvoiceButton(interaction, 'atur');
      if (customId.startsWith('invoice_add_')) return handleInvoiceButton(interaction, 'add');
      if (customId.startsWith('invoice_del_') || customId.startsWith('inv_del_')) return handleInvoiceButton(interaction, 'delete');
      if (customId.startsWith('mark_paid_page_')) return handleMarkPaidPage(interaction);
      if (customId.startsWith('analytics_prev_')) return handleAnalyticsPagination(interaction, 'prev');
      if (customId.startsWith('analytics_next_')) return handleAnalyticsPagination(interaction, 'next');
      if (customId.startsWith('bayar_confirm_bills|')) return handleBayarConfirmBills(interaction);
      if (customId.startsWith('payment_confirm|')) return handlePaymentConfirm(interaction, 'confirm');
      if (customId.startsWith('payment_force|')) return handlePaymentConfirm(interaction, 'confirm', { force: true });
      if (customId.startsWith('payment_reject|')) return handlePaymentConfirm(interaction, 'reject');
      if (customId.startsWith('proof_reject|')) return handleProofReject(interaction);
      // BCA live sync suggestion: Lunasi <kandidat> / Abaikan (owner only, lib/bca-suggest.cjs).
      if (customId.startsWith('prf|')) return require('./lib/proof-settle.cjs').handleButton(interaction);
      if (customId.startsWith('bcasug|')) return require('./lib/bca-suggest.cjs').handleButton(interaction);
      if (customId.startsWith('nud|')) return require('./lib/bca-nudges.cjs').handleButton(interaction);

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
  always: !!s.always, // the GIF is the whole point (the fool): never the text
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

async function replyKekKeong(channelOrId, messageId, { reply, replies, gifs, folder, always } = KEK_KEONG, user = {}) {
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
    const gifChance = always ? 1 : channel.id === CARD_DROP_CHANNEL ? COLLECTION_GIF_CHANCE : REPLY_GIF_CHANCE;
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
  notifyNewRows: process.env.BCA_LIVE_DIGEST === '0' ? null : async (card) => {
    const owner = await client.users.fetch(process.env.BCA_OWNER_ID);
    await owner.send(card);
  },
  // Lets a single sure match be settled without a click (lib/bca-suggest.cjs autoSettle).
  guildOf: (guildId) => client.guilds.cache.get(guildId),
});
// Incoming money forwarded from the owner's iPhone (lib/bca-notif.cjs).
const bcaNotifHandler = require('./lib/bca-notif.cjs').createHandler({
  finance: bcaFinance,
  // Plain text, or a ready money card.
  notifyOwner: async (msg) => {
    const owner = await client.users.fetch(process.env.BCA_OWNER_ID);
    await owner.send(typeof msg === 'string' ? { content: msg, allowedMentions: { parse: [] }, flags: 4 } : msg); // 4 = no link preview
  },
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
    if (bcaSyncHandler(req, res, u) || bcaNotifHandler(req, res, u)) return;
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

module.exports = { client };
