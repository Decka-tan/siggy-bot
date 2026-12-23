const fs = require('fs'), path = require('path');
const { setupLedgerEnv, resetLedger } = require('./helpers.cjs');
const dir = setupLedgerEnv();
process.env.DATA_DIR = dir;
process.env.INVOICE_DB_PATH = path.join(dir, 'invoices.json');
process.env.CONFIRM_STORE_PATH = path.join(dir, 'confirm-tokens.json');
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');

const OWNER = process.env.BCA_OWNER_ID, OTHER = '300000000000000003';
let PAYER, seq = 0;
const DAY = 86400e3;
const day = (off = 0) => new Date(Date.now() + 7 * 3600e3 + off * DAY).toISOString().slice(0, 10);
const dmy = (off = 0) => day(off).split('-').reverse().join('/');

// The image "contains" its own text: image id -> text the OCR would return.
const texts = new Map();
const amountLib = require('../lib/proof-amount.cjs');
const fake = { download: async (a) => Buffer.from(a.same || a.id), ocr: async (b) => texts.get(String(b)) ?? '' };
const { checkProof, inspectProof } = amountLib;
amountLib.checkProof = (a, t) => checkProof(a, t, fake);
amountLib.inspectProof = (a) => inspectProof(a, fake);

const fin = require('../lib/bca-finance.cjs');
const inv = require('../utils/invoice-db.cjs');
const settle = require('../lib/proof-settle.cjs');
const pay = require('../commands/payment.cjs');
const { createSyncQueue, createHandler } = require('../lib/bca-sync.cjs');

let sent; // [{ to, content, components, files }]
const client = {
  guilds: { cache: new Map() },
  users: { fetch: async (id) => ({ id, username: `u${id.slice(-2)}`, createDM: async () => ({}), send: async (p) => { const m = { to: id, id: `m${seq++}`, ...p }; sent.push(m); return m; } }) },
};
const to = (id) => sent.filter((m) => m.to === id);

function bills(list) {
  const db = inv.readDB();
  db.invoices = {}; db.nameAliases = {};
  list.forEach((b, i) => {
    db.invoices[`inv${i}`] = { id: `inv${i}`, guildId: 'g', channelId: 'c', messageId: 'x', creator: { id: b.creator || OWNER, username: 'owner' }, title: b.title || `Bill ${i}`, date: day(), createdAt: Date.now(),
      participants: [{ userId: PAYER, username: b.name || 'Budi', amount: b.amount, paid: !!b.paid }] };
  });
  fs.writeFileSync(process.env.INVOICE_DB_PATH, JSON.stringify(db));
}
const paid = () => Object.values(inv.readDB().invoices).map((i) => i.participants[0].paid);
const receipt = (amount, extra = '') => `Transfer berhasil\nRp ${amount.toLocaleString('id-ID')}\n${dmy()}\n${extra}`;

/** Payer DMs image(s) to Siggy. */
async function dm(text, { payer = PAYER, same, count = 1 } = {}) {
  const replies = [];
  const attachments = new Map();
  for (let i = 0; i < count; i++) {
    const a = { id: `att${seq++}`, same, url: 'https://cdn.discordapp.com/a.png', contentType: 'image/png' };
    texts.set(same || a.id, text);
    attachments.set(a.id, a);
  }
  await pay.handlePaymentProofDM({ author: { ...(await client.users.fetch(payer)), username: 'budi88' }, attachments, stickers: new Map(), reply: async (p) => { replies.push(typeof p === 'string' ? p : p.content); } }, client);
  return replies;
}
async function press(message, re) {
  const id = message.components.flatMap((r) => r.components).map((c) => c.custom_id).find((x) => re.test(x));
  assert.ok(id, `no button ${re}`);
  let out;
  await settle.handleButton({ customId: id, user: { id: OWNER, username: 'owner' }, client, message, deferUpdate: async () => {}, editReply: async (p) => { out = p.content; }, reply: async (p) => { out = p.content; } });
  return out;
}
/** One statement from the agent, `ahead` hours from now, through the real HTTP handler. */
async function sync(rows, ahead = 0) {
  const handle = createHandler({
    finance: fin, queue: createSyncQueue(), now: () => Date.now() + ahead * 3600e3, guildOf: () => null,
    notifyOwner: async (m) => { sent.push({ to: OWNER, ...(typeof m === 'string' ? { content: m } : m) }); },
  });
  const server = http.createServer((q, s) => handle(q, s, new URL(q.url, 'http://x')));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/finance/sync-statement`, { method: 'POST', body: JSON.stringify({
      status: 'ok', start: day(-20), end: day(), statement: { transactions: rows.map(([amount, name, off = 0]) => ({ date: dmy(off), type: 'C', amount: String(amount), name })) } }) });
    assert.equal(res.status, 200);
    return await res.json();
  } finally { server.close(); }
}
const record = () => Object.values(fin.loadLedger().proofs || {})[0];

beforeEach(() => { resetLedger(); sent = []; texts.clear(); PAYER = `2000000000000${String(10000 + seq++)}`; });

test('reading dates, reference numbers and what counts as a receipt', () => {
  const d = (y, m, x) => Date.UTC(y, m - 1, x);
  assert.deepEqual(amountLib.parseDates('22 Des 2026, 13:01'), [d(2026, 12, 22)]);
  assert.deepEqual(amountLib.parseDates('Dec 22, 2026'), [d(2026, 12, 22)]);
  assert.deepEqual(amountLib.parseDates('22/12/2026 19:56'), [d(2026, 12, 22)]);
  assert.deepEqual(amountLib.parseDates('Rp 16.000 rek 1234567890'), []);
  assert.deepEqual(amountLib.parseRefs('Rek 123456789012345\nReference No. 952712026121819565471'), ['952712026121819565471']);
  assert.equal(amountLib.isReceipt('Transfer Amount IDR 16,000.00\nReference No.'), true);
  assert.equal(amountLib.isReceipt('Tagihan kamu Rp 16.000\nTransfer ke: owner'), false);
  assert.equal(amountLib.isReceipt('Transfer gagal Rp 16.000'), false);
});

test('amount fits one bill: settled at once, owner told with undo, payer told', async () => {
  bills([{ amount: 16000 }, { amount: 20000 }]);
  await dm(receipt(16000));
  assert.deepEqual(paid(), [true, false]);
  assert.match(to(OWNER)[0].content, /Lunas otomatis: Rp 16\.000/);
  assert.match(to(PAYER)[0].content, /Lunas! Rp 16\.000/);
  assert.equal(sent.length, 2);
});
test('everything owed in one transfer', async () => {
  bills([{ amount: 16000 }, { amount: 20000 }]);
  await dm(receipt(36000));
  assert.deepEqual(paid(), [true, true]);
});
test('/bayar claim: right amount settles, wrong amount waits for Confirm', async () => {
  bills([{ amount: 16000 }, { amount: 16000 }]);
  const claim = () => pay.pendingClaims.set(PAYER, { invoiceId: 'inv1', participantIndices: [0], participantUserId: PAYER, participantName: 'Budi', amount: 16000, creatorId: OWNER, timestamp: Date.now() });
  claim();
  await dm(receipt(9000));
  assert.deepEqual(paid(), [false, false]);
  assert.match(to(OWNER)[0].content, /Bukti Transfer Diterima/);
  claim();
  await dm(receipt(16000));
  assert.deepEqual(paid(), [false, true]);
});
test('unclear proofs settle nothing and still reach the owner', async () => {
  const cases = {
    'two bills of the same amount': [[16000, 16000], receipt(16000)],
    'amount fits nothing': [[16000, 20000], receipt(5000)],
    'unreadable': [[16000], 'kek keong'],
    'last week': [[16000], `Transfer berhasil\nRp 16.000\n${dmy(-8)}`],
    'a screenshot of the bill itself': [[16000], 'Tagihan kamu\nTotal Rp 16.000\nTransfer ke owner'],
    'two images': [[16000], receipt(16000), { count: 2 }],
  };
  for (const [name, [amounts, text, opt]] of Object.entries(cases)) {
    sent = []; PAYER = `2000000000000${String(10000 + seq++)}`;
    bills(amounts.map((amount) => ({ amount })));
    await dm(text, opt);
    assert.ok(paid().every((p) => !p), name);
    assert.equal(to(OWNER).length, 1, name);
    assert.ok(to(OWNER)[0].components.length, name);
  }
});
test("someone else's invoice is never settled automatically", async () => {
  bills([{ amount: 16000, creator: OTHER }]);
  await dm(receipt(16000));
  assert.deepEqual(paid(), [false]);
  assert.equal(to(OTHER).length, 1);
});
test('the same screenshot, or a new screenshot of the same transfer, is refused', async () => {
  bills([{ amount: 16000 }, { amount: 20000 }]);
  await dm(receipt(16000, 'No. Ref 952712026121819565471'), { same: 'S' });
  bills([{ amount: 16000 }]);
  sent = [];
  assert.match((await dm(receipt(16000), { same: 'S' }))[0], /udah pernah dipakai/);
  assert.match((await dm(receipt(16000, 'Ref: 952712026121819565471')))[0], /udah pernah dipakai/);
  assert.deepEqual(paid(), [false]);
  assert.equal(sent.length, 0);
});
test('same proof sent twice at the same moment settles once', async () => {
  bills([{ amount: 16000 }, { amount: 20000 }]);
  await Promise.all([dm(receipt(16000), { same: 'Q' }), dm(receipt(16000), { same: 'Q' })]);
  assert.deepEqual(paid(), [true, false]);
  assert.equal(Object.keys(fin.loadLedger().proofs).length, 1);
});
test('a burst of images stops being read after five', async () => {
  bills([{ amount: 16000, creator: OWNER }]);
  let reads = 0;
  const deps = { finance: fin, now: Date.now, inspect: async () => { reads++; return null; } };
  for (let i = 0; i < 9; i++) await settle.tryAutoSettle({ client, payer: { id: PAYER }, creatorId: OWNER, image: {}, options: [] }, deps);
  assert.equal(reads, 5);
});

test('statement: money found = quiet, and the same money cannot settle a twin bill', async () => {
  bills([{ amount: 16000 }]);
  await dm(receipt(16000));
  const db = inv.readDB(); // a second Rp16.000 bill appears before the sync
  db.invoices.twin = { ...db.invoices.inv0, id: 'twin', participants: [{ userId: PAYER, username: 'Budi', amount: 16000, paid: false }] };
  fs.writeFileSync(process.env.INVOICE_DB_PATH, JSON.stringify(db));
  sent = [];
  const r = await sync([[16000, 'BUDI SANTOSO']], 4);
  assert.equal(r.suggestions, 0);
  assert.deepEqual(paid(), [true, false]);
  assert.equal(record().status, 'verified');
  assert.equal(sent.length, 0);
  // A second, real transfer of the same amount still settles the twin.
  await sync([[16000, 'BUDI SANTOSO'], [16000, 'BUDI SANTOSO']], 5);
  assert.deepEqual(paid(), [true, true]);
});
test('statement: a confirm pressed by hand uses up its transfer too', async () => {
  bills([{ amount: 16000 }, { amount: 16000 }]);
  pay.__confirmStore.set('t', { invoiceId: 'inv0', indices: [0], items: null, participantUserId: PAYER, participantName: 'Budi', amount: 16000, payerId: PAYER, timestamp: Date.now() });
  texts.set('hand', receipt(16000));
  const it = { customId: 'payment_confirm|t', user: { id: OWNER, username: 'owner' }, guild: null, message: { content: '', components: [], attachments: new Map([['a', { id: 'hand' }]]) },
    client: { ...client, channels: { fetch: async () => { throw new Error('none'); } } }, deferUpdate: async () => { it.deferred = true; }, editReply: async () => {}, reply: async (p) => { throw new Error(p.content); } };
  await pay.handlePaymentConfirm(it, 'confirm');
  assert.deepEqual(paid(), [true, false]);
  await sync([[16000, 'BUDI SANTOSO']], 4);
  assert.deepEqual(paid(), [true, false]);
  assert.equal(record().status, 'verified');
});
test('statement: no alarm in the first three hours, one alarm after, undo works', async () => {
  bills([{ amount: 16000 }]);
  await dm(receipt(16000));
  sent = [];
  await sync([], 1);
  await sync([], 2);
  assert.equal(sent.length, 1); // he asked, so he hears it is not there yet
  assert.match(sent.pop().content, /belum keliatan di mutasi.*abis jam \d\d\.\d\d/);
  await sync([], 4);
  await sync([], 5);
  assert.equal(sent.length, 1);
  assert.match(sent[0].content, /uangnya gak ketemu/);
  assert.match(await press(sent[0], /undo/), /Dibalikin jadi belum lunas/);
  assert.deepEqual(paid(), [false]);
  assert.match(to(PAYER)[0].content, /belum lunas/);
  await sync([], 6);
  assert.equal(to(OWNER).length, 1);
});
test('statement: a proof no sync could check in time is reported once, with undo', async () => {
  bills([{ amount: 16000 }]);
  await dm(receipt(16000));
  assert.match(to(OWNER)[0].content, /belum dicek ke bank. Bales `sync` besok/);
  sent = [];
  fin._updateLedger((l) => { for (const p of Object.values(l.proofs)) p.at -= 30 * 86400e3; }); // before the window of the sync
  await sync([]);
  await sync([]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].content, /Rp ?16\.000 dari @budi88 belum kebukti masuk/);
  assert.match(await press(sent[0], /undo/), /Dibalikin jadi belum lunas/);
  assert.deepEqual(paid(), [false]);
});

test('statement: right amount from an unknown name asks, and the answer is remembered', async () => {
  bills([{ amount: 16000 }]);
  await dm(receipt(16000));
  sent = [];
  await sync([[16000, 'SITI AMINAH'], [99000, 'SITI AMINAH']], 4);
  assert.match(sent[0].content, /SITI AMINAH/);
  assert.match(await press(sent[0], /ok/), /dicocokin/);
  assert.equal(record().status, 'verified');
  assert.deepEqual(Object.values(fin.loadLedger().payerNames), ['Budi']);
  assert.deepEqual(paid(), [true]);
});
test('statement: money that shows up late clears the alarm', async () => {
  bills([{ amount: 16000 }]);
  await dm(receipt(16000));
  await sync([], 4);
  sent = [];
  await sync([[16000, 'BUDI SANTOSO']], 6);
  assert.match(sent[0].content, /ketemu di mutasi/);
});
test('bank settled the bill first: its proof does not settle the other bill of that amount', async () => {
  bills([{ amount: 16000 }]);
  await sync([[16000, 'BUDI SANTOSO']]);
  assert.deepEqual(paid(), [true]);
  bills([{ amount: 16000, paid: true }, { amount: 16000 }]);
  await dm(receipt(16000));
  assert.deepEqual(paid(), [true, false]);
});
test('buttons: owner only', async () => {
  bills([{ amount: 16000 }]);
  await dm(receipt(16000));
  let out;
  await settle.handleButton({ customId: `prf|undo|${record().id}`, user: { id: PAYER }, reply: async (p) => { out = p.content; } });
  assert.match(out, /cuma buat pemilik/);
  assert.deepEqual(paid(), [true]);
});
