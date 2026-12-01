#!/usr/bin/env node
/**
 * Rebuild data/gif-collection.json by replaying every GIF Siggy sent in
 * #siggy-spam since the collection started (25 Nov 2026) through the same
 * rule code the bot uses (utils/gif-collection.cjs applyGif). Run once on
 * 1 Dec 2026 when the rules changed; safe to re-run.
 *
 *   node discord-bot/scripts/rebuild-gif-collection.cjs [--apply]
 *
 * Dry run prints the result. --apply backs the file up and writes it,
 * keeping each person's redeemed history. Stop or restart the bot right after.
 */
const fs = require('fs');
const path = require('path');
const BOT = path.join(__dirname, '..');
require(require.resolve('dotenv', { paths: [BOT] })).config({ path: path.join(BOT, '.env'), quiet: true });
const { Client, GatewayIntentBits } = require(require.resolve('discord.js', { paths: [BOT] }));
const gc = require('../utils/gif-collection.cjs');
const { withFileLock, writeFileAtomic } = require('../utils/file-lock.cjs');

const APPLY = process.argv.includes('--apply');
const CHANNEL = '1575118797596266516'; // #siggy-spam
const SINCE = Date.parse('2026-11-25T00:00:00+07:00');
const CATS = ['kek-keong', 'kek-monyet', 'tepuk-tangan'];
const folderOf = new Map();
const sizes = {};
for (const c of CATS) {
  const files = fs.readdirSync(path.join(BOT, 'assets', c)).filter((f) => /\.gif$/i.test(f));
  sizes[c] = files.length;
  for (const f of files) folderOf.set(f, c);
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
client.once('clientReady', async () => {
  const ch = await client.channels.fetch(CHANNEL);
  const all = new Map();
  let before;
  for (;;) {
    const batch = await ch.messages.fetch({ limit: 100, before });
    if (!batch.size) break;
    for (const m of batch.values()) all.set(m.id, m);
    before = batch.last().id;
    if (batch.last().createdTimestamp < SINCE) break;
  }
  const events = [];
  for (const m of all.values()) {
    if (m.createdTimestamp < SINCE || m.author.id !== client.user.id || !m.reference?.messageId) continue;
    const gif = [...m.attachments.values()].map((a) => a.name).find((n) => folderOf.has(n));
    if (!gif) continue;
    const target = all.get(m.reference.messageId) || (await ch.messages.fetch(m.reference.messageId).catch(() => null));
    if (!target || target.author.bot) continue;
    events.push({ at: m.createdTimestamp, userId: target.author.id, username: target.author.username, gifName: gif, category: folderOf.get(gif) });
  }
  events.sort((a, b) => a.at - b.at);

  const db = { users: {}, winners: {} };
  const notable = [];
  for (const e of events) {
    const r = gc.applyGif(db, { ...e, total: sizes[e.category] });
    if (r && r.kind !== 'new') notable.push(`${new Date(e.at).toISOString()} ${e.username} ${r.kind} ${r.category}`);
  }
  console.log(`scanned ${all.size} messages, ${events.length} GIFs to people`);
  for (const u of Object.values(db.users)) {
    const cards = CATS.map((c) => `${c} ${(u.cards[c] || []).length}/${sizes[c]}`).join(', ');
    console.log(`  ${u.username}: ${cards}${u.credits.length ? `, makan gratis ${u.credits.length}` : ''}`);
  }
  console.log('winners', JSON.stringify(db.winners));
  notable.forEach((n) => console.log('  ' + n));

  if (APPLY) {
    withFileLock(gc.DB_FILE, () => {
      const cur = gc.readDB();
      fs.writeFileSync(`${gc.DB_FILE}.bak-${Date.now()}`, JSON.stringify(cur, null, 2));
      for (const [id, u] of Object.entries(cur.users)) {
        if (db.users[id]) db.users[id].redeemed = u.redeemed || [];
      }
      writeFileAtomic(gc.DB_FILE, JSON.stringify(db, null, 2));
    });
    console.log('APPLIED');
  }
  client.destroy();
});
client.login(process.env.DISCORD_BOT_TOKEN);
