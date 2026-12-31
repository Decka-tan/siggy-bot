/**
 * DEPOSITS: money someone hands a bill maker up front, eaten by their later bills.
 *
 * Kept in invoices.json (`deposits`), because taking money off and ticking the bill have to be
 * one write under one lock:
 *   deposits: { <id>: { id, ownerId, userId|null, name, entries: [{ amount, at }] } }
 * ownerId = who holds the money (the bill's creator). entries = money in (+) and out (-).
 *
 * BELOW ZERO. When the owner covers someone's shortfall, the bill is paid in full and the balance
 * goes below zero: that person owes it. The next deposit fills it up by itself, or the next bill
 * asks for it: the new row grows by `carry` and `carryFrom` says which account that settles.
 *
 * A row is paid in full or not at all. When a deposit covers only part of a new bill's row, the row
 * is split: it keeps its place with what is left to pay (`fromDeposit` = the part that is covered),
 * and the covered part becomes a paid row at the end (`partOf` = the index it came from). So
 * everything that asks for money asks for the rest only.
 *
 * A bill row paid from a deposit carries `deposit: <id>`. The balance is never stored, it is
 * entries minus those rows plus what was carried to a bill. So deleting a bill, unticking a row or fixing its amount puts the
 * balance right by itself, from the bot and from the web alike.
 */
const invoiceDb = require('./invoice-db.cjs');

const isId = (v) => /^\d{17,20}$/.test(String(v || ''));
const num = (v) => Number(v) || 0;
const lower = (s) => String(s || '').toLowerCase().trim();

function rowsOf(db, id) {
  const rows = [];
  for (const invoice of Object.values(db.invoices || {})) {
    (invoice.participants || []).forEach((p, index) => { if (p.paid && p.deposit === id) rows.push({ invoice, p, index }); });
  }
  return rows;
}

/** Rows that ask for what this account was short. */
const carriedRows = (db, id) => Object.values(db.invoices || {}).flatMap((invoice) => (invoice.participants || []).filter((p) => p.carryFrom === id).map((p) => ({ invoice, p })));

const balanceOf = (db, account) =>
  account.entries.reduce((t, e) => t + num(e.amount), 0) - rowsOf(db, account.id).reduce((t, r) => t + num(r.p.amount), 0)
  + carriedRows(db, account.id).reduce((t, r) => t + num(r.p.carry), 0);

/** Same person? By Discord id when both sides have one, else by name (aliases count). */
function matcher(db) {
  const ids = new Map();
  const idOf = (userId, name) => {
    if (isId(userId)) return String(userId);
    const key = lower(name);
    if (!ids.has(key)) ids.set(key, key ? invoiceDb.resolveUserIdFromName(key) : null);
    return ids.get(key);
  };
  const nameOf = (name) => lower(invoiceDb.getCanonicalName(String(name || ''), db));
  return (a, b) => {
    const [x, y] = [idOf(a.userId, a.name), idOf(b.userId, b.name)];
    return x && y ? x === y : !!nameOf(a.name) && nameOf(a.name) === nameOf(b.name);
  };
}

/** The account that a transfer went to, or undefined. */
const usedBy = (db, key) => Object.values(db.deposits || {}).find((a) => a.entries.some((e) => (e.from || []).includes(key)));
const personOf = (p) => ({ userId: p.userId, name: p.username });
const accountsOf = (db, ownerId) => Object.values(db.deposits || {}).filter((a) => a.ownerId === String(ownerId));

/**
 * Money in (+) or out (-). Opens the account on the first deposit. Returns { account, balance } or { error, balance }.
 * from = keys of the transfer behind it (ntf:<bank notification>, img:<proof>, msg:<Discord message>):
 * one that was used before is refused, so one transfer can never become two deposits.
 */
function addEntry(ownerId, person, amount, at = Date.now(), from = []) {
  const value = Math.round(num(amount));
  if (!value) return { error: 'amount' };
  if (!isId(person.userId) && !lower(person.name)) return { error: 'person' };
  if ((isId(person.userId) ? String(person.userId) : invoiceDb.resolveUserIdFromName(person.name)) === String(ownerId)) return { error: 'self' };
  let out;
  const saved = invoiceDb.updateDB((db) => {
    if (from.some((k) => usedBy(db, k))) { out = { error: 'used' }; return false; }
    db.deposits ||= {};
    const same = matcher(db);
    let account = accountsOf(db, ownerId).find((a) => same(a, person));
    if (!account) {
      if (value < 0) { out = { error: 'balance', balance: 0 }; return false; }
      const id = `dep_${at}_${Math.random().toString(36).slice(2, 7)}`;
      account = db.deposits[id] = { id, ownerId: String(ownerId), userId: isId(person.userId) ? String(person.userId) : invoiceDb.resolveUserIdFromName(person.name), name: String(person.name).trim(), entries: [] };
    }
    const before = balanceOf(db, account);
    if (value < 0 && before + value < 0) { out = { error: 'balance', balance: before }; return false; }
    account.entries.push({ amount: value, at, ...(from.length ? { from } : {}) });
    out = { account, balance: before + value };
  });
  return saved === false && !out?.error ? { error: 'save' } : out;
}

/**
 * Take back one entry by the key of the transfer behind it: the money never came. Bills already paid
 * with it are opened again, newest first, until the balance is not below zero (or not lower than it was).
 * Returns { account, balance, reopened: [{ invoiceId, title, amount }] } or null.
 */
function dropEntry(ownerId, key) {
  let out = null;
  invoiceDb.updateDB((db) => {
    const account = accountsOf(db, ownerId).find((a) => a.entries.some((e) => (e.from || []).includes(key)));
    if (!account) return false;
    const floor = Math.min(0, balanceOf(db, account));
    account.entries = account.entries.filter((e) => !(e.from || []).includes(key));
    const reopened = [];
    for (const { invoice, p } of rowsOf(db, account.id).sort((a, b) => b.invoice.createdAt - a.invoice.createdAt)) {
      if (balanceOf(db, account) >= floor) break;
      p.paid = false;
      delete p.deposit;
      reopened.push({ invoiceId: invoice.id, title: invoice.title || 'Tagihan', amount: num(p.amount) });
    }
    out = { account, balance: balanceOf(db, account), reopened };
  });
  return out;
}

/** What each of these people ({ userId, name }) has left with this owner, in the same order. */
function balancesFor(ownerId, persons) {
  const db = invoiceDb.readDB();
  const accounts = accountsOf(db, ownerId);
  if (!accounts.length) return persons.map(() => 0);
  const same = matcher(db);
  return persons.map((p) => { const a = accounts.find((x) => same(x, p)); return a ? balanceOf(db, a) : 0; });
}

/**
 * Take one unpaid row off its owner's deposit. Changes `db`; returns what happened, or null without a deposit.
 * fresh = a new bill: a deposit that is too small still pays its part, and one below zero is added to
 * the row (see the top); `amount` is then what is left to pay. advances = [{ userId, name, amount }]:
 * how far the owner lets these people go below zero on this bill.
 */
function payRow(db, invoice, index, same, fresh = false, advances = []) {
  const p = invoice.participants[index];
  const ownerId = invoice.creator?.id;
  if (!p || p.paid || !isId(ownerId) || String(p.userId) === ownerId) return null;
  const account = accountsOf(db, ownerId).find((a) => same(a, personOf(p)));
  if (!account) return null;
  const balance = balanceOf(db, account);
  const row = { invoiceId: invoice.id, title: invoice.title, index, userId: p.userId, username: p.username, amount: num(p.amount), account: account.id };
  const advance = num(advances.find((a) => same(a, personOf(p)))?.amount);
  if (fresh && balance < 0 && !advance) {
    const carried = -balance;
    p.amount = row.amount + carried;
    p.carry = carried;
    p.carryFrom = account.id;
    p.notes = [p.notes, invoiceDb.carryNote(carried)].filter(Boolean).join(' + ');
    return { ...row, amount: p.amount, paid: false, carried, balance: 0 };
  }
  const room = balance + advance;
  if (room < row.amount) {
    // Nothing in it: don't mention it on every bill.
    if (fresh && balance === 0 && !advance) return null;
    if (balance <= 0 && account.entries[account.entries.length - 1]?.amount < 0) return null;
    if (fresh && room > 0) {
      const { fromDeposit = 0, partOf, ...rest } = p;
      invoice.participants.push({ ...rest, amount: room, paid: true, deposit: account.id, partOf: index });
      p.amount = row.amount - room;
      p.fromDeposit = fromDeposit + room;
      return { ...row, amount: p.amount, paid: false, split: true, covered: room, balance: balance - room };
    }
    return { ...row, paid: false, balance };
  }
  p.paid = true;
  p.deposit = account.id;
  return { ...row, paid: true, balance: balance - row.amount };
}

/**
 * Pay a bill's open rows from deposits held by its creator. A row is paid in full or left alone,
 * unless `fresh` (new rows, see payRow). `indexes` limits it to those rows.
 * Returns [{ index, userId, username, amount, paid, balance, split?, covered?, carried? }].
 */
function applyDeposits(invoiceId, indexes = null, { fresh = false, advances = [] } = {}) {
  const changed = (r) => r.paid || r.split || r.carried;
  const out = [];
  const saved = invoiceDb.updateDB((db) => {
    const invoice = db.invoices[invoiceId];
    if (!invoice || !accountsOf(db, invoice.creator?.id).length) return false;
    const same = matcher(db);
    invoice.participants.forEach((_, i) => {
      const r = !indexes || indexes.includes(i) ? payRow(db, invoice, i, same, fresh, advances) : null;
      if (r) out.push(r);
    });
    if (!out.some(changed)) return false;
    invoice.totalAmount = invoice.participants.reduce((t, p) => t + num(p.amount), 0);
  });
  return saved === false ? out.filter((r) => !changed(r)) : out;
}

/**
 * The owner covers what is left of a split row: it is paid, and their balance goes below zero by it.
 * Returns the row's { amount, userId, username }, or null when it is not such a row, or no longer
 * open at that amount.
 */
function coverRest(ownerId, invoiceId, index, amount) {
  let out = null;
  invoiceDb.updateDB((db) => {
    const invoice = db.invoices[invoiceId];
    const p = invoice?.participants?.[index];
    if (!p || p.paid || !p.fromDeposit || num(p.amount) !== num(amount) || invoice.creator?.id !== String(ownerId)) return false;
    const same = matcher(db);
    const account = accountsOf(db, ownerId).find((a) => same(a, personOf(p)));
    if (!account) return false;
    p.paid = true;
    p.deposit = account.id;
    out = { amount: num(p.amount), userId: p.userId, username: p.username };
  });
  return out;
}

/** This person's open rows on the owner's bills, oldest first. */
function openRows(db, account) {
  const same = matcher(db);
  return Object.values(db.invoices || {})
    .filter((i) => i.creator?.id === account.ownerId)
    .sort((a, b) => a.createdAt - b.createdAt)
    .flatMap((invoice) => (invoice.participants || []).map((p, index) => ({ invoice, p, index })))
    .filter(({ p }) => !p.paid && String(p.userId) !== account.ownerId && same(account, personOf(p)));
}

/** Pay older bills too, oldest first, as far as the balance goes. Only when the owner asks for it. */
function payOpenRows(ownerId, accountId) {
  const out = [];
  const saved = invoiceDb.updateDB((db) => {
    const account = db.deposits?.[accountId];
    if (!account || account.ownerId !== String(ownerId)) return false;
    const same = matcher(db);
    for (const { invoice, index } of openRows(db, account)) {
      const r = payRow(db, invoice, index, same);
      if (r?.paid) out.push(r);
    }
    if (!out.length) return false;
  });
  return saved === false ? [] : out;
}

/** One account of this owner, with its balance, history (newest first) and open bills. */
function view(ownerId, accountId) {
  const db = invoiceDb.readDB();
  const account = db.deposits?.[accountId];
  if (!account || account.ownerId !== String(ownerId)) return null;
  const open = openRows(db, account);
  const history = [
    ...account.entries.map((e) => ({ at: e.at, amount: num(e.amount), title: null })),
    ...rowsOf(db, account.id).map(({ invoice, p }) => ({ at: invoice.createdAt, amount: -num(p.amount), title: invoice.title || 'Tagihan' })),
    ...carriedRows(db, account.id).map(({ invoice, p }) => ({ at: invoice.createdAt, amount: num(p.carry), title: invoice.title || 'Tagihan', carried: true })),
  ].sort((a, b) => b.at - a.at);
  return { account, balance: balanceOf(db, account), history, open: { count: open.length, total: open.reduce((t, r) => t + num(r.p.amount), 0) } };
}

/** Accounts this user holds for others, and what they have with others. */
function summary(userId, name) {
  const db = invoiceDb.readDB();
  const same = matcher(db);
  const withBalance = (a) => ({ ...a, balance: balanceOf(db, a) });
  const ownerNames = new Map(Object.values(db.invoices).map((i) => [i.creator?.id, i.creator?.username]));
  return {
    held: accountsOf(db, userId).map(withBalance).sort((a, b) => a.name.localeCompare(b.name)),
    mine: Object.values(db.deposits || {}).filter((a) => a.ownerId !== String(userId) && same(a, { userId, name }))
      .map((a) => ({ ...withBalance(a), ownerName: ownerNames.get(a.ownerId) || null })),
  };
}

/** People on this owner's bills, latest first: [{ userId|null, name }]. */
function knownPeople(ownerId, max = 25) {
  const db = invoiceDb.readDB();
  const same = matcher(db);
  const seen = [];
  const names = new Set(); // most rows repeat a name already handled
  const bills = Object.values(db.invoices).filter((i) => i.creator?.id === String(ownerId)).sort((a, b) => b.createdAt - a.createdAt);
  for (const i of bills) {
    for (const p of i.participants || []) {
      const key = `${isId(p.userId) ? p.userId : ''}|${lower(p.username)}`;
      if (!lower(p.username) || names.has(key)) continue;
      names.add(key);
      const userId = isId(p.userId) ? String(p.userId) : invoiceDb.resolveUserIdFromName(p.username);
      if (userId === String(ownerId)) continue; // the owner's own share, whatever name it was typed under
      const had = seen.find((x) => same(x, { userId, name: p.username }));
      if (had) had.userId ||= userId;
      else if (seen.length < max) seen.push({ userId, name: p.username });
    }
  }
  return seen;
}

/** Deposit money that came in (or went back) for this owner in a time window. */
const movedBetween = (db, ownerId, since, until) => accountsOf(db, ownerId)
  .flatMap((a) => a.entries).filter((e) => e.at >= since && e.at <= until).reduce((t, e) => t + num(e.amount), 0);

const accountFrom = (key) => usedBy(invoiceDb.readDB(), key) || null;
const isUsed = (key) => !!accountFrom(key);

/** Everyone who ever billed this person or holds their money, latest first: [{ id, name }]. */
function holdersFor(userId, name) {
  const db = invoiceDb.readDB();
  const same = matcher(db);
  const me = { userId, name };
  const out = new Map();
  for (const i of Object.values(db.invoices).sort((a, b) => b.createdAt - a.createdAt)) {
    const c = i.creator;
    if (!isId(c?.id) || c.id === String(userId) || out.has(c.id)) continue;
    if ((i.participants || []).some((p) => same(me, personOf(p)))) out.set(c.id, { id: c.id, name: c.username || 'tanpa nama' });
  }
  return [...out.values()];
}

/** What this owner's bills call that Discord user. */
const nameFor = (ownerId, userId, fallback) => knownPeople(ownerId, Infinity).find((p) => p.userId === String(userId))?.name || fallback;

/** Title of a recent bill of exactly this amount that they already paid, or null. */
function recentlyPaid(ownerId, person, amount, since) {
  const db = invoiceDb.readDB();
  const same = matcher(db);
  return Object.values(db.invoices).filter((i) => i.creator?.id === String(ownerId) && i.createdAt >= since)
    .find((i) => (i.participants || []).some((p) => p.paid && !p.deposit && num(p.amount) === num(amount) && same(person, personOf(p))))?.title || null;
}

/** What this person still owes the owner. */
const openTotal = (ownerId, person) => openRows(invoiceDb.readDB(), { ...person, ownerId: String(ownerId) }).reduce((t, r) => t + num(r.p.amount), 0);

/** Money put in for this owner: [{ amount, at, from, name, userId }]. */
const entriesOf = (ownerId) => { const db = invoiceDb.readDB(); return accountsOf(db, ownerId).flatMap((a) => a.entries.map((e) => ({ ...e, name: a.name, userId: a.userId }))); };

module.exports = { addEntry, dropEntry, balancesFor, entriesOf, accountFrom, isUsed, holdersFor, nameFor, recentlyPaid, openTotal, applyDeposits, coverRest, payOpenRows, view, summary, knownPeople, movedBetween, isId };
