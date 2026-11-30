/**
 * HARI PEMBALASAN
 *
 * On the 1st of every month at 12:00 WIB Siggy posts the "hari pembalasan" GIF in
 * #invoice-makan-siang and tags everyone who still has an unpaid invoice share
 * (Clee's feature request, 30 Nov 2026).
 *
 * Who counts as owing: an unpaid participant who is not the invoice's creator
 * (a creator listed on their own bill does not owe themself). Identity is only
 * what was recorded: the userId stored on the invoice or a nameLinks entry, the
 * same rule as the DM reminders. Nobody is matched by a guessed name search.
 * Names with no recorded Discord account are listed in plain text, untagged.
 */

const path = require('path');
const { readDB, getCanonicalName } = require('./invoice-db.cjs');
const { resolveName } = require('./payment-db.cjs');

const CALLOUT = {
  guildId: '1455014277197860908',
  channelId: '1459522899932086420', // #invoice-makan-siang
  // The GIF flips the calendar through the last three days of the month that
  // just ended, so there is one per month length (28, 29, 30, 31).
  gifFor: (lastDay) => path.join(__dirname, '..', 'assets', 'hari-pembalasan', `${lastDay}.gif`),
};

/** Last day of the month before `now`, in Jakarta time. */
function previousMonthLastDay(now = new Date()) {
  const [y, m] = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit' })
    .format(now).split('-').map(Number);
  // Day 0 of month m (1-based) is the last day of month m-1.
  return new Date(Date.UTC(y, m - 1, 0)).getUTCDate();
}

const SNOWFLAKE = /^\d{17,20}$/;
const rupiah = (n) => `Rp${Math.round(n).toLocaleString('id-ID')}`;

/** Unpaid shares grouped per person: [{ id|null, name, total, invoices }], biggest first. */
function collectDebts(guildId) {
  const db = readDB();
  const people = new Map();
  // A name recorded with a Discord id on any invoice keeps that id where a later
  // share of the same (canonical) name was saved without one.
  const idByName = new Map();
  for (const inv of Object.values(db.invoices || {})) {
    for (const p of inv.participants || []) {
      if (!SNOWFLAKE.test(p.userId || '')) continue;
      const key = getCanonicalName(p.username || '', db).toLowerCase().trim();
      if (!idByName.has(key)) idByName.set(key, p.userId);
    }
  }
  for (const inv of Object.values(db.invoices || {})) {
    if (guildId && inv.guildId !== guildId) continue;
    const creatorId = inv.creator?.id || inv.creator?.userId;
    for (const p of inv.participants || []) {
      if (p.paid) continue;
      const amount = Number(p.amount) || 0;
      if (amount <= 0) continue;
      const canonical = getCanonicalName(p.username || '', db);
      let id = SNOWFLAKE.test(p.userId || '') ? p.userId : null;
      if (!id) id = resolveName(p.username || '') || resolveName(canonical) || idByName.get(canonical.toLowerCase().trim()) || null;
      if (id && !SNOWFLAKE.test(id)) id = null;
      if (id && id === creatorId) continue;
      const key = id || `name:${canonical.toLowerCase().trim()}`;
      const row = people.get(key) || { id, name: p.username || canonical, total: 0, invoices: 0 };
      row.total += amount;
      row.invoices += 1;
      people.set(key, row);
    }
  }
  return [...people.values()].sort((a, b) => b.total - a.total);
}

/**
 * Build the message lines. A stored id that is not a member of the server
 * (left, or a mistyped id) is shown by name instead of a dead mention.
 */
async function buildCallout(client, guildId = CALLOUT.guildId) {
  const debts = collectDebts(guildId);
  const guild = await client.guilds.fetch(guildId);
  const lines = [];
  const mentionIds = [];
  for (const d of debts) {
    let who = `**${d.name}**`;
    if (d.id) {
      const member = await guild.members.fetch(d.id).catch(() => null);
      if (member) { who = `<@${d.id}>`; mentionIds.push(d.id); }
    }
    lines.push(`• ${who}: ${rupiah(d.total)} (${d.invoices} invoice)`);
  }
  return { debts, lines, mentionIds };
}

/** Split into Discord-sized messages (2000 chars), header on the first one. */
function chunkMessages(header, lines, limit = 1900) {
  const out = [];
  let cur = header;
  for (const line of lines) {
    if ((cur + '\n' + line).length > limit) { out.push(cur); cur = line; } else cur += '\n' + line;
  }
  out.push(cur);
  return out;
}

const HEADER = '🔥 **HARI PEMBALASAN** 🔥\nTanggal 1, jam 12. Yang namanya ada di bawah, invoice-nya belum lunas. Lunasin ya, Siggy nungguin 😾\n';

async function postDebtCallout(client, { dryRun = false } = {}) {
  const { debts, lines, mentionIds } = await buildCallout(client);
  if (!debts.length) {
    if (!dryRun) {
      const channel = await client.channels.fetch(CALLOUT.channelId);
      await channel.send({ content: '🎉 Tanggal 1 dan semua invoice udah lunas. Gak ada pembalasan bulan ini.' });
    }
    return { posted: !dryRun, debtors: 0, tagged: 0, messages: [] };
  }
  const messages = chunkMessages(HEADER, lines);
  if (!dryRun) {
    const channel = await client.channels.fetch(CALLOUT.channelId);
    for (let i = 0; i < messages.length; i++) {
      await channel.send({
        content: messages[i],
        files: i === 0 ? [CALLOUT.gifFor(previousMonthLastDay())] : [],
        allowedMentions: { users: mentionIds.filter((id) => messages[i].includes(`<@${id}>`)) },
      });
    }
  }
  return { posted: !dryRun, debtors: debts.length, tagged: mentionIds.length, messages };
}

module.exports = { CALLOUT, previousMonthLastDay, collectDebts, buildCallout, chunkMessages, postDebtCallout };
