/**
 * GIF COLLECTION (Daffa's rules, agreed 1 Dec 2026)
 *
 * 1. Every GIF Siggy sends someone in #siggy-spam goes into their collection.
 *    No lottery, no daily cap.
 * 2. The same GIF never counts twice. Each category (asset folder: kek-keong,
 *    kek-monyet, tepuk-tangan) holds 10 different GIFs.
 * 3. One winner per month (WIB): the first person to complete 10/10 in any
 *    category. Their share on the next lunch invoice Daffa creates in
 *    #invoice-makan-siang is marked paid, and that category starts over at 0.
 * 4. (7 Dec 2026) Every collection resets to 0 at the start of each month (WIB);
 *    nothing carries over. Last month's winner can't win this month but still collects.
 *    In #siggy-spam a reply carries a GIF 1 time in 10 (vps-server.cjs).
 * Cost cap: one lunch a month (~Rp13rb).
 *
 * data/gif-collection.json:
 *   { users: { <discordId>: { username, month, cards: { <folder>: [gif names] }, lastCardDay,
 *                             credits: [{ category, earnedAt }], redeemed: [...] } },
 *     winners: { "<YYYY-MM>": { userId, username, category, at } } }
 */
const fs = require('fs');
const path = require('path');
const { withFileLock, writeFileAtomic } = require('./file-lock.cjs');

const DB_FILE = process.env.GIF_COLLECTION_DB_PATH || path.join(__dirname, '../data/gif-collection.json');
const ASSETS = path.join(__dirname, '../assets');
const LUNCH_REWARD = {
  creatorId: '392321900577161219', // decka_tan
  channelId: '1459522899932086420', // #invoice-makan-siang
};

const wib = (ms) => new Date(ms + 7 * 3600 * 1000).toISOString();
const sizeOf = (category) => {
  try {
    return fs.readdirSync(path.join(ASSETS, category)).filter((f) => /\.gif$/i.test(f)).length;
  } catch {
    return 0;
  }
};

function readDB() {
  try {
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (db && typeof db.users === 'object') {
      db.winners ||= {};
      return db;
    }
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('[GIF Collection] Read error:', e.message);
  }
  return { users: {}, winners: {} };
}

function update(mutator) {
  return withFileLock(DB_FILE, () => {
    const db = readDB();
    const out = mutator(db);
    writeFileAtomic(DB_FILE, JSON.stringify(db, null, 2));
    return out;
  });
}

const userOf = (db, userId, username) => {
  const u = (db.users[userId] ||= { username: username || null, cards: {}, lastCardDay: null, credits: [], redeemed: [] });
  if (username) u.username = username;
  return u;
};

/**
 * Pure rule step on an in-memory db; the backfill replays history through it.
 * Returns null when nothing changed for the person, else one of:
 *   { kind: 'new', category, count, total }          a GIF they didn't have yet
 *   { kind: 'won', category, total, month }          this month's free lunch is theirs
 *   { kind: 'full', category, total, winner }        10/10, but the month is taken
 *   { kind: 'barred', category, total }               10/10, but they won last month
 */
const prevMonth = (month) => {
  const [y, m] = month.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
};

function applyGif(db, { userId, username, category, gifName, total, at = Date.now() }) {
  db.winners ||= {};
  const month = wib(at).slice(0, 7);
  const u = userOf(db, userId, username);
  // Monthly reset. Records from before 7 Dec 2026 have no month: use their last GIF day.
  const had = u.month || (u.lastCardDay || '').slice(0, 7);
  if (had && had !== month) u.cards = {};
  u.month = month;
  const have = (u.cards[category] ||= []);
  const isNew = !have.includes(gifName);
  if (isNew) {
    have.push(gifName);
    u.lastCardDay = wib(at).slice(0, 10);
  }
  const barred = db.winners[prevMonth(month)]?.userId === userId;
  // A full set in any category, the one just finished first.
  const fullCat = [category, ...Object.keys(u.cards).filter((c) => c !== category)]
    .find((c) => (u.cards[c] || []).length >= (c === category ? total : sizeOf(c) || total));
  if (fullCat && !db.winners[month] && !barred) {
    const size = u.cards[fullCat].length;
    db.winners[month] = { userId, username: u.username, category: fullCat, at };
    u.credits.push({ category: fullCat, earnedAt: at });
    u.cards[fullCat] = [];
    return { kind: 'won', category: fullCat, total: size, month };
  }
  if (!isNew) return null;
  if (have.length >= total) {
    if (barred && !db.winners[month]) return { kind: 'barred', category, total };
    return { kind: 'full', category, total, winner: db.winners[month]?.username || null };
  }
  return { kind: 'new', category, count: have.length, total };
}

/** Called after Siggy sent `gifName` from `category` (asset folder) to `userId`. */
function maybeDropCard({ userId, username, category, gifName, total }) {
  if (!userId || !category || !gifName || !total) return null;
  try {
    return update((db) => applyGif(db, { userId, username, category, gifName, total }));
  } catch (e) {
    console.error('[GIF Collection] Drop error:', e.message);
    return null;
  }
}

/**
 * Spend banked free lunches on a freshly created invoice. Only Daffa's invoices in
 * #invoice-makan-siang qualify; one credit pays one unpaid row of that person.
 * Marks the rows paid in invoices.json and in the `invoice` object passed in.
 * Returns [{ userId, username, amount, category }].
 */
function applyLunchRewards(invoice) {
  if (!invoice || invoice.creator?.id !== LUNCH_REWARD.creatorId || invoice.channelId !== LUNCH_REWARD.channelId) return [];
  const invoiceDb = require('./invoice-db.cjs');

  // 1. Take the credits first, under the collection lock.
  const taken = update((db) => {
    const out = [];
    const used = new Set();
    invoice.participants.forEach((p, idx) => {
      if (p.paid || !p.userId || String(p.userId).startsWith('unknown_') || used.has(p.userId)) return;
      const u = db.users[p.userId];
      if (!u || !u.credits?.length) return;
      const credit = u.credits.shift();
      used.add(p.userId);
      out.push({ idx, userId: p.userId, username: p.username, amount: Number(p.amount) || 0, category: credit.category, credit });
      u.redeemed.push({ category: credit.category, invoiceId: invoice.id, amount: Number(p.amount) || 0, at: Date.now() });
    });
    return out;
  });
  if (!taken.length) return [];

  // 2. Mark the rows paid. If that fails, hand the credits back.
  const ok = invoiceDb.updateDB((data) => {
    const inv = data.invoices[invoice.id];
    if (!inv) return false;
    for (const t of taken) {
      const p = inv.participants[t.idx];
      if (!p || p.userId !== t.userId) return false;
      p.paid = true;
      p.notes = [p.notes, `gratis: koleksi GIF ${t.category} lengkap`].filter(Boolean).join(' | ');
    }
  });
  if (!ok) {
    update((db) => {
      for (const t of taken) {
        const u = db.users[t.userId];
        u.credits.unshift(t.credit);
        u.redeemed = u.redeemed.filter((r) => r.invoiceId !== invoice.id);
      }
    });
    console.error(`[GIF Collection] Could not mark rewards paid on ${invoice.id}; credits returned`);
    return [];
  }
  for (const t of taken) {
    const p = invoice.participants[t.idx];
    p.paid = true;
    p.notes = [p.notes, `gratis: koleksi GIF ${t.category} lengkap`].filter(Boolean).join(' | ');
  }
  return taken.map(({ userId, username, amount, category }) => ({ userId, username, amount, category }));
}

/**
 * What `userId` holds this month, for /koleksi. Collections from an earlier month
 * count as empty (they reset on the next GIF anyway).
 * Returns { month, cats: [{ category, have, total }], winner, barred }.
 */
function summary(userId, categories, at = Date.now()) {
  const db = readDB();
  const month = wib(at).slice(0, 7);
  const u = db.users[userId];
  const had = u ? u.month || (u.lastCardDay || '').slice(0, 7) : null;
  const cards = u && had === month ? u.cards : {};
  return {
    month,
    cats: categories.map((c) => ({ category: c, have: (cards[c] || []).length, total: sizeOf(c) })),
    winner: db.winners[month] || null,
    barred: db.winners[prevMonth(month)]?.userId === userId,
  };
}

module.exports = { summary, maybeDropCard, applyGif, applyLunchRewards, LUNCH_REWARD, DB_FILE, readDB, update };
