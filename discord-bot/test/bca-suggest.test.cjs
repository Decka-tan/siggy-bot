const test = require('node:test');
const assert = require('node:assert/strict');
const { setupLedgerEnv, resetLedger } = require('./helpers.cjs');

setupLedgerEnv();
const fin = require('../lib/bca-finance.cjs');
const sug = require('../lib/bca-suggest.cjs');

const OWNER = process.env.BCA_OWNER_ID;
const SUGGESTION = {
  credit: { dir: 'in', amount: 45000, day: '2026-12-09', party: 'ALICE CONTOH', label: 'TRSF E-BANKING CR', desc: '0912/FTSCY/WS95051 45000.00 ALICE CONTOH' },
  matches: [
    { name: 'Alice', nameHit: true, total: 45000, bills: [{ id: 'inv1', idx: 1, amount: 45000, title: 'Makan' }] },
    { name: 'Carol', nameHit: false, total: 45000, bills: [{ id: 'inv2', idx: 0, amount: 20000, title: 'Bensin' }, { id: 'inv2', idx: 2, amount: 25000, title: 'Tol' }] },
    { name: 'D', total: 45000, bills: [{ id: 'inv1', idx: 0, amount: 45000, title: 'x' }] },
    { name: 'E', total: 45000, bills: [{ id: 'inv1', idx: 0, amount: 45000, title: 'x' }] },
    { name: 'F', total: 45000, bills: [{ id: 'inv1', idx: 0, amount: 45000, title: 'x' }] },
  ],
};

// In-memory invoices standing in for invoice-db (locked writer is injected).
function world() {
  const invoices = {
    inv1: { id: 'inv1', guildId: 'g1', creator: { id: OWNER }, participants: [{ username: 'Owner', amount: 45000, paid: true }, { username: 'Alice', amount: 45000, paid: false, userId: '200000000000000001' }] },
    inv2: { id: 'inv2', guildId: 'g1', creator: { id: OWNER }, participants: [{ username: 'Carol', amount: 20000, paid: false }, { username: 'X', amount: 1, paid: false }, { username: 'Carol', amount: 25000, paid: true }] },
  };
  const calls = { marked: [], redraw: [], notified: [] };
  const deps = {
    finance: fin, ownerId: OWNER,
    getInvoice: (id) => invoices[id],
    markPaidByIndex: (id, idx) => { calls.marked.push([id, idx]); invoices[id].participants[idx].paid = true; return { success: true }; },
    refreshInvoice: async (id) => { calls.redraw.push(id); return { success: true }; },
    sendPaidNotification: async (inv, p) => { calls.notified.push(p.username); },
  };
  return { invoices, calls, deps };
}

function fakeInteraction(customId, userId = OWNER) {
  const it = { customId, user: { id: userId }, client: { guilds: { cache: new Map([['g1', { id: 'g1' }]]) } }, out: [], deferred: false, replied: false };
  it.reply = async (m) => { it.replied = true; it.out.push(['reply', m]); };
  it.update = async (m) => { it.replied = true; it.out.push(['update', m]); };
  it.deferUpdate = async () => { it.deferred = true; it.out.push(['defer']); };
  it.editReply = async (m) => { it.out.push(['edit', m]); };
  return it;
}

test.beforeEach(() => resetLedger());

test('embed shows sender, keterangan and max 4 Lunasi buttons + Abaikan', () => {
  const msg = sug.suggestionMessage(fin, SUGGESTION);
  const e = msg.embeds[0];
  assert.equal(e.title, '💰 Masuk +Rp45.000');
  assert.equal(e.fields[0].value, 'ALICE CONTOH');
  assert.equal(e.fields[2].value, 'TRSF E-BANKING CR · ref 0912/FTSCY/WS95051');
  const btns = msg.components[0].components;
  assert.equal(btns.length, 5);
  assert.equal(btns[4].label, 'Abaikan');
  assert.ok(btns.every((b) => !b.disabled && b.custom_id.length <= 100 && b.custom_id.startsWith('bcasug|')));
});

test('only the BCA owner can press it; nothing changes for anyone else', async () => {
  const { calls, deps } = world();
  const msg = sug.suggestionMessage(fin, SUGGESTION);
  const it = fakeInteraction(msg.components[0].components[0].custom_id, '300000000000000003');
  await sug.handleButton(it, deps);
  assert.equal(it.out[0][0], 'reply');
  assert.equal(it.out[0][1].ephemeral, true);
  assert.equal(calls.marked.length, 0);
  assert.equal(Object.values(fin.loadLedger().suggestions)[0].status, 'open');
});

test('Lunasi settles that candidate through the locked writer, redraws, disables buttons; second click does nothing', async () => {
  const { invoices, calls, deps } = world();
  const msg = sug.suggestionMessage(fin, SUGGESTION);
  const id = msg.components[0].components[1].custom_id; // Carol: two bills
  const it = fakeInteraction(id);
  await sug.handleButton(it, deps);
  // Carol's second bill (idx 2) was already paid: skipped, not re-marked.
  assert.deepEqual(calls.marked, [['inv2', 0]]);
  assert.equal(invoices.inv2.participants[0].paid, true);
  assert.deepEqual(calls.redraw, ['inv2']);
  assert.deepEqual(calls.notified, ['Carol']);
  const [kind, final] = it.out[it.out.length - 1];
  assert.equal(kind, 'edit');
  assert.match(final.embeds[0].description, /Carol: 1 tagihan \(Rp20\.000\) ditandai lunas/);
  assert.match(final.embeds[0].description, /udah lunas duluan/);
  assert.ok(final.components[0].components.every((b) => b.disabled));

  // The bank name that paid is remembered for this person.
  assert.equal(fin.loadLedger().payerNames['alice contoh'], 'Carol');

  const again = fakeInteraction(id);
  await sug.handleButton(again, deps);
  assert.equal(again.out[0][0], 'update');
  assert.equal(calls.marked.length, 1);
});

test('a bill that changed since the suggestion is not settled', async () => {
  const { invoices, calls, deps } = world();
  invoices.inv1.participants[1].amount = 50000;
  const msg = sug.suggestionMessage(fin, SUGGESTION);
  const it = fakeInteraction(msg.components[0].components[0].custom_id);
  await sug.handleButton(it, deps);
  assert.equal(calls.marked.length, 0);
  assert.match(it.out[it.out.length - 1][1].embeds[0].description, /tagihannya udah berubah/);
});

test('Abaikan closes it without touching bills', async () => {
  const { calls, deps } = world();
  const msg = sug.suggestionMessage(fin, SUGGESTION);
  const it = fakeInteraction(msg.components[0].components[4].custom_id);
  await sug.handleButton(it, deps);
  assert.equal(calls.marked.length, 0);
  const m = it.out[0][1];
  assert.match(m.embeds[0].description, /Diabaikan/);
  assert.ok(m.components[0].components.every((b) => b.disabled));
});

test('an error before anything is settled reopens the buttons', async () => {
  const { calls, deps } = world();
  deps.markPaidByIndex = () => { throw new Error('disk'); };
  const msg = sug.suggestionMessage(fin, SUGGESTION);
  const it = fakeInteraction(msg.components[0].components[0].custom_id);
  await sug.handleButton(it, deps);
  assert.equal(Object.values(fin.loadLedger().suggestions)[0].status, 'open');
  assert.equal(calls.marked.length, 0);
});

test('a candidate under its canonical name still settles the alias bill', async () => {
  const { invoices, calls, deps } = world();
  invoices.inv3 = { id: 'inv3', guildId: 'g1', creator: { id: OWNER }, participants: [{ username: 'clee', amount: 30000, paid: false }] };
  const msg = sug.suggestionMessage(fin, {
    credit: { dir: 'in', amount: 30000, day: '2026-12-09', party: 'STEFAN CONTOH', desc: '' },
    matches: [{ name: 'Stefan', nameHit: true, total: 30000, bills: [{ id: 'inv3', idx: 0, amount: 30000, title: 'Bensin', name: 'clee' }] }],
  });
  const it = fakeInteraction(msg.components[0].components[0].custom_id);
  await sug.handleButton(it, deps);
  assert.deepEqual(calls.marked, [['inv3', 0]]);
  assert.equal(fin.loadLedger().payerNames['stefan contoh'], 'Stefan');
});

// Payment-gateway path: one sure match is settled without a click.
const AUTO = (over = {}) => ({
  credit: { dir: 'in', amount: 45000, day: '2026-12-09', party: 'ALICE CONTOH', label: 'TRSF E-BANKING CR', desc: '' },
  matches: [{ name: 'Alice', nameHit: true, sure: true, total: 45000, bills: [{ id: 'inv1', idx: 1, amount: 45000, title: 'Makan', name: 'Alice' }] }],
  ...over,
});
const guildOf = (id) => (id === 'g1' ? { id: 'g1' } : undefined);

test('auto: a single sure match is settled, redrawn, told and learned', async () => {
  const { calls, deps } = world();
  const msg = await sug.autoSettle(deps, AUTO(), Date.now(), guildOf);
  assert.deepEqual(calls.marked, [['inv1', 1]]);
  assert.deepEqual(calls.redraw, ['inv1']);
  assert.deepEqual(calls.notified, ['Alice']);
  assert.match(msg.embeds[0].description, /Otomatis: ✅ Alice: 1 tagihan/);
  assert.ok(msg.components[0].components.every((b) => b.disabled));
  assert.equal(fin.loadLedger().payerNames['alice contoh'], 'Alice');
});

test('auto: a same-day (PEND) transfer is settled too', async () => {
  const { calls, deps } = world();
  await sug.autoSettle(deps, AUTO({ credit: { ...AUTO().credit, pending: true } }), Date.now(), guildOf);
  assert.deepEqual(calls.marked, [['inv1', 1]]);
});

test('auto: two candidates or a weak name stay as buttons', async () => {
  for (const s of [
    { ...AUTO(), matches: [...AUTO().matches, { name: 'Carol', nameHit: true, sure: true, total: 45000, bills: [{ id: 'inv2', idx: 0, amount: 20000, title: 'Bensin' }] }] },
    AUTO({ matches: [{ ...AUTO().matches[0], sure: false }] }),
  ]) {
    const { calls, deps } = world();
    const msg = await sug.autoSettle(deps, s, Date.now(), guildOf);
    assert.equal(calls.marked.length, 0);
    assert.ok(msg.components[0].components.some((b) => !b.disabled));
  }
});

test('auto: a bill that changed reopens the buttons instead of closing', async () => {
  const { invoices, calls, deps } = world();
  invoices.inv1.participants[1].amount = 50000;
  const msg = await sug.autoSettle(deps, AUTO(), Date.now(), guildOf);
  assert.equal(calls.marked.length, 0);
  assert.ok(msg.components[0].components.some((b) => !b.disabled));
});
