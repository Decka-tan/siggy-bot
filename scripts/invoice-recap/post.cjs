#!/usr/bin/env node
/**
 * Post a generated recap (recap.txt + banner.png in <dir>) to Discord as Siggy.
 *
 *   node scripts/invoice-recap/post.cjs <dir> [--dry-run]
 *
 * Nobody is pinged: names in the recap are plain text. A "posted" marker in
 * <dir> stops the same month going out twice; delete it to post again.
 */

const fs = require('fs');
const path = require('path');

const CHANNEL_ID = '1455014277847973984'; // #obrolan-pecundang, Bang The Cry

const dir = path.resolve(process.argv[2] || '');
const dryRun = process.argv.includes('--dry-run');
const text = fs.readFileSync(path.join(dir, 'recap.txt'), 'utf8');
const banner = path.join(dir, 'banner.png');
const marker = path.join(dir, 'posted');
if (!fs.existsSync(banner)) throw new Error(`no banner.png in ${dir}`);
if (fs.existsSync(marker)) {
  console.log(`already posted (${fs.readFileSync(marker, 'utf8').trim()}), skipping`);
  process.exit(0);
}
if (dryRun) {
  console.log(`[dry-run] would post ${text.length} chars + banner.png to ${CHANNEL_ID}`);
  process.exit(0);
}

// Resolve the bot's own dependencies, wherever npm put them.
const BOT_DIR = path.join(__dirname, '../../discord-bot');
const need = (name) => require(require.resolve(name, { paths: [BOT_DIR] }));
need('dotenv').config({ path: path.join(BOT_DIR, '.env'), quiet: true });
need('dotenv').config({ path: path.join(BOT_DIR, '../.env'), quiet: true }); // fills only what is still unset
const { Client, GatewayIntentBits } = need('discord.js');
const client = new Client({ intents: [GatewayIntentBits.Guilds] });
client.once('clientReady', async () => {
  try {
    const channel = await client.channels.fetch(CHANNEL_ID);
    const msg = await channel.send({ content: text, files: [banner], allowedMentions: { parse: [] } });
    fs.writeFileSync(marker, `${msg.id} ${new Date().toISOString()}\n`);
    console.log(`posted ${msg.id}`);
  } catch (err) {
    console.error('post failed:', err.message);
    process.exitCode = 1;
  } finally {
    client.destroy();
  }
});
client.login(process.env.DISCORD_BOT_TOKEN);
