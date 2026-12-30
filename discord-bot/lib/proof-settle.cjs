/**
 * PROOF SETTLE: a transfer screenshot whose amount fits settles the bill at
 * once; the BCA statement checks it afterwards.
 *
 * Only for bills of BCA_OWNER_ID, because only that account's statement can be
 * read. The proof is trusted first and verified later, so:
 *  - anything unclear (unreadable, old date, amount fits two bills, several
 *    images) goes to the normal Confirm button instead;
 *  - a screenshot or reference number that already settled something is refused;
 *  - the owner is told about every automatic settle, with an undo button;
 *  - each sync looks for the money. Found = done, and that credit can't settle
 *    another bill. Not found after GRACE_MS = DM the owner.
 *
 * Records live in the encrypted ledger (ledger.proofs), next to the statement.
 */
const crypto = require('crypto');
const { inspectProof } = require('./proof-amount.cjs');

const PREFIX = 'prf|';
const DAY_MS = 86400e3;
const GRACE_MS = 3 * 3600e3; // BI-FAST and BCA-BCA land at once; leave room for slow ones
const GIVE_UP_MS = 7 * DAY_MS;
const KEEP_MS = 90 * DAY_MS;
const FRESH_DAYS = 3;
const TRIES = { max: 5, perMs: 10 * 60e3 }; // OCR is the expensive part

const rp = (n) => `Rp ${Number(n || 0).toLocaleString('id-ID')}`;
const wibDay = (ms) => new Date(ms + 7 * 3600e3).toISOString().slice(0, 10);
const dayMs = (day) => Date.parse(`${day}T00:00:00Z`);
const lower = (s) => String(s || '').trim().toLowerCase();
/** What the money was for: bills, or a deposit made before there was a bill. */
const purpose = (rec) => (rec.deposit ? `• Bayar duluan ${rec.deposit.title}: ${rp(rec.amount)}` : itemLines(rec.items));
const itemLines = (items) => items.map((i) => `• ${i.title} (${i.name}): ${rp(i.amount)}`).join('\n').slice(0, 1200);

function defaultDeps() {
  const db = require('../utils/invoice-db.cjs');
  const inv = require('../commands/invoice-simple.cjs');
  return {
    finance: require('./bca-finance.cjs'),
    inspect: inspectProof,
    now: Date.now,
    getInvoice: db.getInvoice,
    canonical: (n) => db.getCanonicalName(n || '', db.readDB()),
    markPaid: db.markParticipantPaidByIndex,
    refreshInvoice: inv.refreshInvoiceMessage,
    sendPaidNotification: inv.sendPaidNotification,
    sendWithPaidSticker: inv.sendWithPaidSticker,
  };
}

const button = (label, id, style = 2) => ({ type: 2, style, label: label.slice(0, 80), custom_id: `${PREFIX}${id}` });
const undoRow = (id, label = '↩️ Balikin jadi belum lunas') => ({ type: 1, components: [button(label, `undo|${id}`, 4)] });
const undoFor = (rec) => undoRow(rec.id, rec.deposit ? '↩️ Batalin depositnya' : undefined);

// ============ which credits are still free ============

const signature = (r) => `${r.amount}|${String(r.desc || r.party || '').toUpperCase().replace(/\s+/g, ' ').trim()}`;
const creditOf = (r) => ({ amount: r.amount, day: r.day, party: r.party || null, desc: r.desc || null });

/** Incoming rows that no bill was settled with yet. Ids change when a pending row posts, so match on text. */
function freeCredits(finance, ledger) {
  const deposited = finance.depositedRows();
  const rows = finance.liveView(ledger).filter((r) => r.dir === 'in' && !deposited(r));
  const spent = [
    ...Object.values(ledger.suggestions || {})
      .filter((s) => s.status === 'paid' && !String(s.resultText || '').startsWith('⚠️ Gak ada')).map((s) => s.credit),
    ...Object.values(ledger.proofs || {}).filter((p) => p.status === 'verified' && p.credit).map((p) => p.credit),
  ];
  for (const c of spent) {
    const i = rows.findIndex((r) => signature(r) === signature(c) && Math.abs(dayMs(r.day) - dayMs(c.day)) <= 4 * DAY_MS);
    if (i >= 0) rows.splice(i, 1);
  }
  return rows;
}

function nameFits(finance, credit, names, nowMs) {
  return names.some((name) => finance.suggestBillMatches([credit],
    [{ id: 'x', at: 0, title: '', people: [{ name, amount: credit.amount, paid: false, idx: 0 }] }], { nowMs, maxAgeDays: 400 }).length > 0);
}

// ============ settle from a proof ============

const tries = new Map(); // payerId -> [ms]
function allowed(payerId, nowMs) {
  const recent = (tries.get(payerId) || []).filter((t) => nowMs - t < TRIES.perMs);
  if (recent.length >= TRIES.max) return false;
  tries.set(payerId, [...recent, nowMs]);
  return true;
}

/** Bills as they are on disk right now, or null when one is paid, gone or not the owner's. */
function readItems(deps, option, creatorId) {
  const items = [];
  for (const { invoiceId, index } of option) {
    const inv = deps.getInvoice(invoiceId);
    const p = inv?.participants?.[index];
    if (!p || p.paid || String(inv.creator?.id) !== String(creatorId) || !(Number(p.amount) > 0)) return null;
    items.push({ invoiceId, index, amount: Number(p.amount), name: p.username, userId: p.userId || null, title: inv.title || 'Untitled' });
  }
  return items.length ? items : null;
}
const sum = (items) => items.reduce((s, i) => s + i.amount, 0);

/**
 * options: the sets of bills this proof may be for, each [{ invoiceId, index }].
 * Returns 'settled', 'reused' (refuse it) or 'manual' (use the Confirm button).
 * Never throws: a failure here must not lose the proof.
 */
async function tryAutoSettle({ client, payer, creatorId, image, options, claimTotal = null }, deps = defaultDeps()) {
  let rec;
  try {
    const r = await decide({ payer, creatorId, image, options, claimTotal }, deps);
    if (typeof r === 'string') return r;
    rec = r;
  } catch (e) {
    console.error('[Proof settle] failed, falling back to confirm:', e.message);
    return 'manual';
  }
  console.log(`[Proof settle] ${rec.id}: ${rec.items.length} bill(s) settled from a proof`);
  await announce(client, payer, creatorId, image, rec, deps);
  return 'settled';
}

/** This screenshot, or another one of the same transfer, was used before. */
const isReused = (finance, proof) => Object.values(finance.loadLedger().proofs || {})
  .some((p) => p.hashes?.includes(proof.hash) || p.refs?.some((r) => proof.refs.includes(r)));

const leave = (why) => { console.log(`[Proof settle] left for confirm: ${why}`); return 'manual'; };

/** The screenshot, when it is good enough to trust before the bank confirms it. Else 'reused' or 'manual'. */
async function readTrusted({ payer, creatorId, image }, deps) {
  const { finance } = deps;
  if (!finance.isOwner(creatorId) || String(payer.id) === String(creatorId)) return 'manual';
  if (!allowed(payer.id, deps.now())) return 'manual';
  const proof = await deps.inspect(image);
  if (!proof) return 'manual';
  if (isReused(finance, proof)) return 'reused';
  if (!proof.receipt) return leave('not a receipt');
  const today = dayMs(wibDay(deps.now()));
  if (proof.dates.length && !proof.dates.some((d) => d <= today + DAY_MS && d >= today - FRESH_DAYS * DAY_MS)) return leave('old date');
  return proof;
}

/** The statement got here first and settled a bill of one of these people with this very amount. */
function paidByBank(ledger, amount, canon, nowMs, deps) {
  return Object.values(ledger.suggestions || {}).some((s) => s.status === 'paid' && s.credit?.amount === amount
    && dayMs(wibDay(nowMs)) - dayMs(s.credit.day) <= FRESH_DAYS * DAY_MS && canon.has(lower(deps.canonical(s.candidates?.[s.chosen]?.name))));
}

async function decide({ payer, creatorId, image, options, claimTotal }, deps) {
  const { finance } = deps;
  const proof = await readTrusted({ payer, creatorId, image }, deps);
  if (typeof proof === 'string') return proof;

  // From here to the last markPaid there is no await, so nothing can settle in between.
  const nowMs = deps.now();
  if (isReused(finance, proof)) return 'reused';
  const no = leave;

  const fits = options.map((o) => readItems(deps, o, creatorId)).filter((items) => items && proof.amounts.includes(sum(items)));
  if (fits.length !== 1) return no(`${fits.length} fitting choices`);
  const items = fits[0];
  if (claimTotal != null && sum(items) !== claimTotal) return no('bill changed');

  const names = [...new Set([...items.map((i) => i.name), payer.username].filter(Boolean))];
  const canon = new Set(names.map((n) => lower(deps.canonical(n))));
  const rec = {
    id: crypto.randomBytes(6).toString('hex'), at: nowMs, auto: true, status: 'open', payerId: String(payer.id), payerName: payer.username,
    names, amount: sum(items), items, hashes: [proof.hash], refs: proof.refs,
  };
  const blocked = finance._updateLedger((ledger) => {
    if (paidByBank(ledger, rec.amount, canon, nowMs, deps)) return 'the bank statement already settled this amount';
    save(ledger, rec, nowMs);
    return null;
  });
  if (blocked) return no(blocked);

  const done = [];
  try {
    for (const it of items) {
      if (deps.markPaid(it.invoiceId, it.index)?.success === false) throw new Error('could not save');
      done.push(it);
    }
  } catch (e) {
    for (const it of done) deps.markPaid(it.invoiceId, it.index, false);
    finance._updateLedger((ledger) => { delete ledger.proofs[rec.id]; });
    throw e;
  }
  return rec;
}

/**
 * Someone pays for an order before there is a bill (commands/prepay.cjs): the money goes into their
 * deposit, trusted on the same terms as a bill and checked against the statement afterwards.
 * Returns 'reused', 'manual', or { account, balance, seen } (seen = the phone already reported the money).
 * Never throws.
 */
async function tryAutoDeposit({ client, payer, creatorId, image, amount, name, title }, deps = defaultDeps()) {
  let done;
  try {
    const { finance } = deps;
    const D = require('../utils/deposit-db.cjs');
    const proof = await readTrusted({ payer, creatorId, image }, deps);
    if (typeof proof === 'string') return proof;
    // No await from here on.
    const nowMs = deps.now();
    if (isReused(finance, proof)) return 'reused';
    const key = `img:${proof.hash.slice(0, 24)}`;
    if (D.isUsed(key)) return 'reused';
    if (!(amount > 0) || !proof.amounts.includes(amount)) return leave('not the amount of the order');
    // The holder may have taken this transfer in already, from the bank card or by hand.
    const twin = D.entriesOf(creatorId).some((e) => e.userId === String(payer.id) && Number(e.amount) === amount
      && nowMs - e.at < DAY_MS && !(e.from || []).some((k) => k.startsWith('img:')));
    if (twin) return leave('the same amount is in the deposit already');
    const person = { userId: String(payer.id), name: D.nameFor(creatorId, payer.id, name || payer.username) };
    const credit = require('./bca-notif.cjs').creditFor(finance, person, amount, nowMs);
    const names = [...new Set([person.name, payer.username].filter(Boolean))];
    const rec = {
      id: crypto.randomBytes(6).toString('hex'), at: nowMs, auto: !credit, status: 'open', payerId: String(payer.id), payerName: payer.username,
      names, amount, items: [], deposit: { key, title }, hashes: [proof.hash], refs: proof.refs,
    };
    const canon = new Set(names.map((n) => lower(deps.canonical(n))));
    const blocked = finance._updateLedger((ledger) => {
      if (paidByBank(ledger, amount, canon, nowMs, deps)) return true;
      save(ledger, rec, nowMs);
      return false;
    });
    if (blocked) return leave('the bank statement already settled this amount');
    let r;
    try { r = D.addEntry(creatorId, person, amount, nowMs, [key, credit?.id].filter(Boolean)); }
    catch (e) { r = { error: e.message }; }
    if (r.error) {
      finance._updateLedger((ledger) => { delete ledger.proofs[rec.id]; });
      return r.error === 'used' ? 'reused' : leave(`deposit not saved: ${r.error}`);
    }
    done = { account: r.account, balance: r.balance, seen: !!credit, rec };
  } catch (e) {
    console.error('[Proof settle] deposit failed, falling back to confirm:', e.message);
    return 'manual';
  }
  console.log(`[Proof settle] ${done.rec.id}: deposit from a proof`);
  try {
    const owner = await client.users.fetch(creatorId);
    const dm = {
      content: `🤖 **Bayar duluan: ${rp(amount)} dari @${payer.username}**\nBuat **${title}**, udah masuk ke depositnya. Pas tagihannya jadi, langsung kepotong.\n\n${done.seen
        ? 'Nominal di bukti cocok, dan uangnya udah keliatan masuk di notif bank.'
        : 'Nominal di bukti cocok, tapi uangnya belum dicek ke bank. Bales `sync` besok biar Siggy cekin.'}`,
      components: done.seen ? [] : [undoRow(done.rec.id, '↩️ Batalin depositnya')], allowedMentions: { parse: [] },
    };
    await owner.send({ ...dm, files: [image.url] }).catch(() => owner.send(dm));
  } catch (e) { console.error('[Proof settle] owner DM failed:', e.message); }
  return done;
}

function save(ledger, rec, nowMs) {
  ledger.proofs = Object.fromEntries(Object.entries(ledger.proofs || {}).filter(([, p]) => nowMs - p.at < KEEP_MS));
  ledger.proofs[rec.id] = rec;
}

async function redraw(client, items, deps) {
  for (const id of new Set(items.map((i) => i.invoiceId))) {
    const guild = client.guilds?.cache?.get(deps.getInvoice(id)?.guildId);
    if (!guild) continue;
    try { await deps.refreshInvoice(id, guild); } catch (e) { console.error('[Proof settle] redraw failed:', e.message); }
  }
}

async function announce(client, payer, creatorId, image, rec, deps) {
  const quiet = (what) => (e) => console.error(`[Proof settle] ${what} failed:`, e.message);
  try {
    const owner = await client.users.fetch(creatorId);
    const dm = {
      content: `🤖 **Lunas otomatis: ${rp(rec.amount)} dari @${payer.username}**\n${itemLines(rec.items)}\n\n` +
        'Nominal di bukti cocok, tapi uangnya belum dicek ke bank. Bales `sync` besok biar Siggy cekin.',
      components: [undoRow(rec.id)], allowedMentions: { parse: [] },
    };
    // Without the picture is better than no message at all.
    await owner.send({ ...dm, files: [image.url] }).catch(() => owner.send(dm));
  } catch (e) { quiet('owner DM')(e); }
  await deps.sendWithPaidSticker(payer, `✅ **Lunas! ${rp(rec.amount)}**\n${itemLines(rec.items)}\n\nNominal di bukti cocok, makasih udah bayar! 🎉`).catch(quiet('payer DM'));
  await redraw(client, rec.items, deps);
  for (const it of rec.items) {
    if (!it.userId || String(it.userId) === String(payer.id)) continue;
    const inv = deps.getInvoice(it.invoiceId);
    if (inv) await Promise.resolve(deps.sendPaidNotification(inv, inv.participants[it.index], null, client)).catch(quiet('participant DM'));
  }
}

/** The owner pressed Confirm: remember the transfer so the statement can't settle a second bill with it. */
async function recordManual({ creatorId, payerId, names, amount, items, attachments }, deps = defaultDeps()) {
  try {
    if (!deps.finance.isOwner(creatorId) || !(amount > 0)) return;
    const read = [];
    for (const a of attachments) { const r = await deps.inspect(a); if (r) read.push(r); }
    const nowMs = deps.now();
    deps.finance._updateLedger((ledger) => save(ledger, {
      id: crypto.randomBytes(6).toString('hex'), at: nowMs, auto: false, status: 'open', payerId: String(payerId || ''),
      names: [...new Set(names.filter(Boolean))], amount, items: items.map((i) => ({ invoiceId: i.invoiceId, indices: i.indices })),
      hashes: read.map((r) => r.hash), refs: read.flatMap((r) => r.refs),
    }, nowMs));
  } catch (e) { console.error('[Proof settle] could not record a confirm:', e.message); }
}

// ============ check against the statement ============

/**
 * After a good sync. Returns the credit ids that belong to proofs (not to be
 * matched to other bills) and the DMs the owner should get.
 */
function reconcile(finance, nowMs = Date.now()) {
  if (!Object.values(finance.loadLedger().proofs || {}).some((p) => p.status === 'open' || p.status === 'missing')) return { usedIds: new Set(), messages: [] };
  return finance._updateLedger((ledger) => {
    const usedIds = new Set();
    const messages = [];
    const free = freeCredits(finance, ledger);
    const from = ledger.lastLiveSync?.start;
    const recs = Object.values(ledger.proofs).filter((p) => p.status === 'open' || p.status === 'missing').sort((a, b) => a.at - b.at);
    const near = (rec) => (r) => r.amount === rec.amount
      && dayMs(r.day) >= dayMs(wibDay(rec.at)) - FRESH_DAYS * DAY_MS && dayMs(r.day) <= dayMs(wibDay(rec.at)) + FRESH_DAYS * DAY_MS;

    const left = recs.filter((rec) => {
      const i = free.findIndex((r) => near(rec)(r) && nameFits(finance, r, rec.names, nowMs));
      if (i < 0) return true;
      const [hit] = free.splice(i, 1);
      usedIds.add(hit.id);
      if (rec.status === 'missing') messages.push({ content: `✅ Uang ${rp(rec.amount)} dari @${rec.payerName} ketemu di mutasi (${hit.day}). Yang tadi aman.`, allowedMentions: { parse: [] } });
      rec.status = 'verified'; rec.credit = creditOf(hit);
      return false;
    });

    for (const rec of left) {
      const age = nowMs - rec.at;
      if (rec.status === 'open' && rec.auto && age >= GRACE_MS && from && from <= wibDay(rec.at)) {
        rec.status = 'missing';
        rec.guesses = free.filter(near(rec)).slice(0, 3).map(creditOf);
        messages.push(missingMessage(rec));
      } else if (rec.status === 'open' && rec.auto && from && from <= wibDay(rec.at)) {
        // Too early to call it missing, but he synced to find out, and no other sync follows by itself.
        if (!rec.looked) messages.push(notYetMessage(rec));
        rec.looked = nowMs;
      } else if (age >= GIVE_UP_MS) {
        if (rec.status === 'open' && rec.auto) messages.push(uncheckedMessage(rec));
        rec.status = rec.status === 'missing' ? 'closed' : 'unchecked';
      }
    }
    return { usedIds, messages };
  });
}

const notYetMessage = (rec) => ({
  content: `⏳ **${rp(rec.amount)} dari @${rec.payerName} belum keliatan di mutasi.** Bisa jadi telat masuk. Bales \`sync\` lagi abis jam ${new Date(rec.at + GRACE_MS + 7 * 3600e3).toISOString().slice(11, 16).replace(':', '.')}, kalau tetep gak ada Siggy kasih tombol buat batalin ${rec.deposit ? 'depositnya' : 'lunasnya'}.`,
  allowedMentions: { parse: [] },
});

/** Settled on a screenshot, and no sync read the days around it once the money had to be there. */
const uncheckedMessage = (rec) => ({
  content: `❔ **${rp(rec.amount)} dari @${rec.payerName} belum kebukti masuk**\n${purpose(rec)}\n\n` +
    `${rec.deposit ? 'Depositnya udah masuk' : 'Tagihannya udah lunas'} dari bukti tanggal ${wibDay(rec.at)}, tapi ${rec.looked ? 'pas di-sync uangnya belum keliatan, dan ' : ''}sekarang mutasi hari itu udah gak kebaca. Cek sendiri di myBCA, kalau uangnya gak ada pencet tombol ini.`,
  components: [undoFor(rec)], allowedMentions: { parse: [] },
});

function missingMessage(rec) {
  const guess = rec.guesses.map((g) => `• ${g.party || 'tanpa nama'} (${g.day})`).join('\n');
  const row = undoFor(rec);
  row.components.unshift(...rec.guesses.map((g, i) => button(`Itu dia: ${g.party || 'tanpa nama'}`, `ok|${rec.id}|${i}`, 3)));
  return {
    content: `⚠️ **@${rec.payerName} udah ${rec.deposit ? 'bayar duluan' : 'lunas'}, tapi uangnya gak ketemu di mutasi: ${rp(rec.amount)}**\n${purpose(rec)}\n\n` +
      (guess ? `Ada uang masuk senilai itu, tapi Siggy gak kenal pengirimnya:\n${guess}` : 'Gak ada uang masuk senilai itu di sekitar tanggal buktinya.'),
    components: [row], allowedMentions: { parse: [] },
  };
}

// ============ buttons (owner only) ============

async function handleButton(interaction, deps = defaultDeps()) {
  const [, action, id, pick] = String(interaction.customId).split('|');
  const { finance } = deps;
  if (!finance.isOwner(interaction.user?.id)) return interaction.reply({ content: '❌ Tombol ini cuma buat pemilik rekening.', ephemeral: true });
  await interaction.deferUpdate();
  const finish = (line) => interaction.editReply({ content: `${interaction.message.content}\n\n${line}`.slice(-2000), components: [], allowedMentions: { parse: [] } });

  if (action === 'ok') {
    const rec = finance._updateLedger((ledger) => {
      const p = ledger.proofs?.[id];
      const g = p?.guesses?.[Number(pick)];
      if (!g || p.status !== 'missing') return null;
      if (!freeCredits(finance, ledger).some((r) => signature(r) === signature(g))) return null;
      p.status = 'verified'; p.credit = g;
      return p;
    });
    if (!rec) return finish('Udah gak berlaku, uangnya kepakai tagihan lain atau udah diproses.');
    // The payer's own transfers are recognised from now on.
    if (rec.credit.party) finance.rememberPayer(rec.credit.party, deps.canonical(rec.names[0]));
    return finish('✅ Oke, dicocokin. Nama rekeningnya Siggy inget.');
  }
  if (action !== 'undo') return finish('❌ Tombolnya gak dikenal.');

  const rec = finance._updateLedger((ledger) => {
    const p = ledger.proofs?.[id];
    if (!p || !p.auto || p.status === 'undone') return null;
    p.status = 'undone'; p.credit = null;
    return p;
  });
  if (!rec) return finish('Udah pernah dibalikin, atau datanya udah lewat 90 hari.');
  if (rec.deposit) return undoDeposit(interaction, rec, finish, deps);
  const back = [];
  for (const it of rec.items) {
    const p = deps.getInvoice(it.invoiceId)?.participants?.[it.index];
    if (!p?.paid || lower(p.username) !== lower(it.name) || Number(p.amount) !== it.amount) continue; // edited since
    if (deps.markPaid(it.invoiceId, it.index, false)?.success !== false) back.push(it);
  }
  if (!back.length) return finish('⚠️ Gak ada yang dibalikin, invoice-nya udah berubah. Cek langsung ya.');
  await finish(`↩️ Dibalikin jadi belum lunas:\n${itemLines(back)}`);
  await redraw(interaction.client, back, deps);
  try {
    const payer = await interaction.client.users.fetch(rec.payerId);
    await payer.send({ content: `⚠️ Tagihan ini dibalikin jadi **belum lunas** sama @${interaction.user.username}:\n${itemLines(back)}\n\nCek lagi transfernya, atau hubungi orangnya langsung.`, allowedMentions: { parse: [] } });
  } catch (e) { console.log('[Proof settle] could not tell the payer:', e.message); }
}

/** The money never came: out of the deposit again, and whatever it already paid is open again. */
async function undoDeposit(interaction, rec, finish, deps) {
  const r = require('../utils/deposit-db.cjs').dropEntry(interaction.user.id, rec.deposit.key);
  if (!r) return finish('⚠️ Depositnya udah gak ada. Cek `/deposit` ya.');
  const bills = r.reopened.map((b) => `• ${b.title}: ${rp(b.amount)}`).join('\n');
  await finish(`↩️ ${rp(rec.amount)} dikeluarin dari deposit, saldonya sekarang ${rp(r.balance)}.${bills ? `\nJadi belum lunas lagi:\n${bills}` : ''}`);
  await redraw(interaction.client, r.reopened, deps);
  try {
    const payer = await interaction.client.users.fetch(rec.payerId);
    await payer.send({ content: `⚠️ Bayaran duluan kamu **${rp(rec.amount)}** dibatalin sama @${interaction.user.username}, uangnya belum ketemu.${bills ? `\nTagihan ini jadi **belum lunas** lagi:\n${bills}` : ''}\n\nCek lagi transfernya, atau hubungi orangnya langsung.`, allowedMentions: { parse: [] } });
  } catch (e) { console.log('[Proof settle] could not tell the payer:', e.message); }
}

module.exports = { tryAutoSettle, tryAutoDeposit, isReused, recordManual, reconcile, handleButton, freeCredits, PREFIX, GRACE_MS };
