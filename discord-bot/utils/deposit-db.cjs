/**
 * DEPOSITS: money someone hands a bill maker up front, eaten by their later bills.
 *
 * Kept in invoices.json (`deposits`), because taking money off and ticking the bill have to be
 * one write under one lock:
 *   deposits: { <id>: { id, ownerId, userId|null, name, entries: [{ amount, at }] } }
 * ownerId = who holds the money (the bill's creator). entries = money in (+) and out (-).
 *
 * An entry with `gift` is money the owner put in themself to cover someone's shortfall: it pays
 * bills like the rest, but no transfer came in for it.
 *
 * A row is paid in full or not at all. When a deposit covers only part of a new bill's row, the row
 * is split: it keeps its place with what is left to pay (`fromDeposit` = the part that is covered),
 * and the covered part becomes a paid row at the end (`partOf` = the index it came from). So
 * everything that asks for money asks for the rest only.
 *
 * A bill row paid from a deposit carries `deposit: <id>`. The balance is never stored, it is
 * entries minus those rows. So deleting a bill, unticking a row or fixing its amount puts the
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

const balanceOf = (db, account) =>
  account.entries.reduce((t, e) => t + num(e.amount), 0) - rowsOf(db, account.id).reduce((t, r) => t + num(r.p.amount), 0);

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
function addEntry(ownerId, person, amount, at = Date.now(), from = [], { gift = false } = {}) {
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
    account.entries.push({ amount: value, at, ...(from.length ? { from } : {}), ...(gift ? { gift: true } : {}) });
    out = { account, balance: before + value };
  });
  return saved === false && !out?.error ? { error: 'save' } : out;
}

/**
 * Take back one entry by the key of the transfer behind it: the money never came. Bills already paid
 * with it are opened again, newest first, until the balance is not below zero.
 * Returns { account, balance, reopened: [{ invoiceId, title, amount }] } or null.
 */
function dropEntry(ownerId, key) {
  let out = null;
  invoiceDb.updateDB((db) => {
    const account = accountsOf(db, ownerId).find((a) => a.entries.some((e) => (e.from || []).includes(key)));
    if (!account) return false;
    account.entries = account.entries.filter((e) => !(e.from || []).includes(key));
    const reopened = [];
    for (const { invoice, p } of rowsOf(db, account.id).sort((a, b) => b.invoice.createdAt - a.invoice.createdAt)) {
      if (balanceOf(db, account) >= 0) break;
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
 * split: a deposit that is too small still pays its part (see the top). `amount` is then what is left.
 */
function payRow(db, invoice, index, same, split = false) {
  const p = invoice.participants[index];
  const ownerId = invoice.creator?.id;
  if (!p || p.paid || !isId(ownerId) || String(p.userId) === ownerId) return null;
  const account = accountsOf(db, ownerId).find((a) => same(a, personOf(p)));
  if (!account) return null;
  const balance = balanceOf(db, account);
  const row = { invoiceId: invoice.id, title: invoice.title, index, userId: p.userId, username: p.username, amount: num(p.amount), account: account.id };
  if (balance < row.amount) {
    // Taken back in full: they are done with deposits, don't mention it on every bill.
    if (balance <= 0 && account.entries[account.entries.length - 1]?.amount < 0) return null;
    if (split && balance > 0) {
      const { fromDeposit = 0, partOf, ...rest } = p;
      invoice.participants.push({ ...rest, amount: balance, paid: true, deposit: account.id, partOf: index });
      p.amount = row.amount - balance;
      p.fromDeposit = fromDeposit + balance;
      return { ...row, amount: p.amount, paid: false, split: true, covered: balance, balance: 0 };
    }
    return { ...row, paid: false, balance };
  }
  p.paid = true;
  p.deposit = account.id;
  return { ...row, paid: true, balance: balance - row.amount };
}

/**
 * Pay a bill's open rows from deposits held by its creator. A row is paid in full or left alone,
 * unless `split` (new rows). `indexes` limits it to those rows.
 * Returns [{ index, userId, username, amount, paid, balance, split?, covered? }].
 */
function applyDeposits(invoiceId, indexes = null, { split = false } = {}) {
  const out = [];
  const saved = invoiceDb.updateDB((db) => {
    const invoice = db.invoices[invoiceId];
    if (!invoice || !accountsOf(db, invoice.creator?.id).length) return false;
    const same = matcher(db);
    invoice.participants.forEach((_, i) => {
      const r = !indexes || indexes.includes(i) ? payRow(db, invoice, i, same, split) : null;
      if (r) out.push(r);
    });
    if (!out.some((r) => r.paid || r.split)) return false;
  });
  return saved === false ? out.filter((r) => !r.paid && !r.split) : out;
}

/**
 * The owner pays what is left of a split row themself. Returns the row's { amount, userId, username },
 * or null when it is not such a row, or no longer open at that amount.
 */
function coverRest(ownerId, invoiceId, index, amount, at = Date.now()) {
  let out = null;
  invoiceDb.updateDB((db) => {
    const invoice = db.invoices[invoiceId];
    const p = invoice?.participants?.[index];
    if (!p || p.paid || !p.fromDeposit || num(p.amount) !== num(amount) || invoice.creator?.id !== String(ownerId)) return false;
    const same = matcher(db);
    const account = accountsOf(db, ownerId).find((a) => same(a, personOf(p)));
    if (!account) return false;
    account.entries.push({ amount: num(p.amount), at, gift: true });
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
    ...account.entries.map((e) => ({ at: e.at, amount: num(e.amount), title: null, ...(e.gift ? { gift: true } : {}) })),
    ...rowsOf(db, account.id).map(({ invoice, p }) => ({ at: invoice.createdAt, amount: -num(p.amount), title: invoice.title || 'Tagihan' })),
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
  .flatMap((a) => a.entries).filter((e) => !e.gift && e.at >= since && e.at <= until).reduce((t, e) => t + num(e.amount), 0);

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

/** Money that came in for this owner, so without gifts: [{ amount, at, from, name, userId }]. */
const entriesOf = (ownerId) => { const db = invoiceDb.readDB(); return accountsOf(db, ownerId).flatMap((a) => a.entries.filter((e) => !e.gift).map((e) => ({ ...e, name: a.name, userId: a.userId }))); };

module.exports = { addEntry, dropEntry, balancesFor, entriesOf, accountFrom, isUsed, holdersFor, nameFor, recentlyPaid, openTotal, applyDeposits, coverRest, payOpenRows, view, summary, knownPeople, movedBetween, isId };
