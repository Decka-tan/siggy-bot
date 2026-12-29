const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const { setupLedgerEnv, resetLedger, wibAt } = require('./helpers.cjs');

setupLedgerEnv();
const fin = require('../lib/bca-finance.cjs');
const nud = require('../lib/bca-nudges.cjs');
const notif = require('../lib/bca-notif.cjs');
const proofs = require('../lib/proof-settle.cjs');
const { cardText } = require('../lib/money-card.cjs');
const OWNER = process.env.BCA_OWNER_ID;

// Every name and amount is invented. The wording is what third parties quote; BCA publishes none.
const TEXT = 'Pemasukan sebesar IDR 100,000.00 dari BUDI SANTOSO pada 24 Des';
const BILLS = [{ id: 'inv1', at: wibAt('2026-12-24'), title: 'Makan', people: [{ name: 'Budi', amount: 100000, paid: false, idx: 0 }] }];

test.beforeEach(() => { resetLedger(); notif._forgetDoor(); });

function issue() { return notif.setupMessages(true)[2].replace('Bearer ', ''); }

async function open(clock = { t: wibAt('2026-12-24', 10) }) {
  const dms = [];
  const finance = { ...fin, suggestBillMatches: (c, b, o) => fin.suggestBillMatches(c, b || BILLS, o) };
  const handle = notif.createHandler({ finance, notifyOwner: async (m) => { dms.push(typeof m === 'string' ? m : cardText(m)); }, now: () => clock.t });
  const server = http.createServer((q, s) => { if (!handle(q, s, new URL(q.url, 'http://x'))) { s.writeHead(404); s.end(); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const send = async (body, token) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${notif.PATHNAME}`, { method: 'POST', headers: token ? { 'x-notif-token': token } : {}, body: typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: res.status, ...(await res.json()) };
  };
  return { dms, send, clock, close: () => new Promise((r) => server.close(r)) };
}

test('reading a notification: amount, sender, and what is none of our business', () => {
  const read = (t) => notif.parseNotif(t, fin.parseAmount);
  assert.deepEqual(read(TEXT), { kind: 'in', amount: 100000, party: 'BUDI SANTOSO' });
  assert.deepEqual(read('Catatan Finansial\nPemasukan sebesar Rp1.250.000 dari PT. CONTOH JAYA ke rekening 1234567890.'), { kind: 'in', amount: 1250000, party: 'PT. CONTOH JAYA' });
  assert.deepEqual(read('Pemasukan sebesar IDR 7,000,000.00 telah masuk'), { kind: 'in', amount: 7000000, party: null });
  assert.equal(read('Kode OTP kamu 123456, jangan dibagikan').kind, 'other');
  assert.equal(read('Pengeluaran sebesar IDR 5,000.00 di TOKO').kind, 'other');
  assert.equal(read('Pemasukan sebesar IDR 0.00').kind, 'unclear');
  assert.equal(read('Pemasukan sebesar IDR 999,999,999,999,999.00').kind, 'unclear');
  assert.equal(read('  ').kind, 'empty');
  // The app in English. Only the "spent" wording has been seen for real.
  assert.equal(read('Financial Diary\nYou spent IDR 5,000.00 at Account Transfer.').kind, 'other');
  assert.equal(read('Financial Diary\nYou spent IDR 5,000.00 at INCOME TAX.').kind, 'other');
  assert.equal(read('Financial Diary\nYou spent IDR 5,000.00 at UANG MASUK CAFE.').kind, 'other');
  assert.deepEqual(read('Financial Diary\nYou received IDR 100,000.00 from BUDI SANTOSO at Account Transfer.'), { kind: 'in', amount: 100000, party: 'BUDI SANTOSO' });
  assert.deepEqual(read('Financial Diary\nYou received IDR 25,500.00 at Account Transfer.'), { kind: 'in', amount: 25500, party: null });
  assert.deepEqual(read('Pemasukan sebesar IDR 100,000.00 dari SITI AT TAHIRAH pada 24 Des'), { kind: 'in', amount: 100000, party: 'SITI AT TAHIRAH' });
  assert.equal(read('Financial Diary\nYou earned IDR 100,000.00.').kind, 'unclear'); // unknown wording: the owner gets to see it
  assert.equal(read('You received a code 123456').kind, 'other');
  // Not credits, however much they look like one.
  for (const t of ['Your payment of IDR 150,000.00 to TOKO CONTOH has been received.', 'You have received a bill of IDR 350,000.00 from PLN. Pay now.',
    'Invest in fixed income funds from IDR 100,000.00 only on myBCA!', 'You received IDR 2 million from BUDI', 'Pemasukan Rp 1,5 juta dari BUDI',
    'You earned IDR 100,000.00 from BUDI on 24 Dec 2026.', 'Pemasukan sebesar USD 100.00 pada 24 Des 2026', 'Dana masuk 100.000 dari BUDI ke rekening 1234567890']) {
    assert.deepEqual(read(t), { kind: 'unclear', money: true }, t);
  }
  for (const t of ['You have received OTP 4821 for a transaction of IDR 500,000.00', 'Kode OTP kamu 123456 untuk transaksi Rp100.000', 'Income & Expense\nYou spent IDR 5,000.00 at TOKO.']) {
    assert.equal(read(t).kind, 'other', t);
  }
  // The word next to the amount decides, and the amount comes after it.
  assert.deepEqual(read('Catatan Pengeluaran & Pemasukan\nPemasukan sebesar IDR 100,000.00 dari BUDI'), { kind: 'in', amount: 100000, party: 'BUDI' });
  assert.deepEqual(read('Saldo kamu IDR 1,500,000.00 setelah pemasukan IDR 50,000.00 dari BUDI'), { kind: 'in', amount: 50000, party: 'BUDI' });
  assert.deepEqual(read('Transfer masuk Rp. 100.000 dari BUDI SANTOSO'), { kind: 'in', amount: 100000, party: 'BUDI SANTOSO' });
  assert.deepEqual(read('You received IDR 100,000.00 at Account Transfer. See details from Financial Diary menu.'), { kind: 'in', amount: 100000, party: null });
});

test('the door: shut until a code is issued, one code at a time, hash only in the ledger', async () => {
  const s = await open();
  try {
    assert.equal((await s.send({ text: TEXT }, 'x'.repeat(43))).status, 401);
    const first = issue();
    assert.equal((await s.send({ text: TEXT })).status, 401);
    assert.equal((await s.send({ text: TEXT }, first.slice(1))).status, 401);
    assert.equal((await s.send({ text: TEXT }, first)).status, 200);
    const second = issue();
    assert.equal((await s.send({ text: 'x' }, first)).status, 401);
    assert.equal((await s.send({ text: 'x' }, second)).status, 200);
    assert.ok(!JSON.stringify(fin.loadLedger()).includes(second));
    notif._forgetDoor(); // bot restarted
    assert.equal((await s.send({ text: 'y' }, second)).status, 200);
    assert.match(notif.setupMessages(false)[0], /udah dipasang/); // asking again does not break it
    assert.equal((await s.send({ text: 'z' }, second)).status, 200);
  } finally { await s.close(); }
});

test('a credit is told once, counted in the balance, and hints at the bill without settling it', async () => {
  const s = await open();
  const code = issue();
  fin._updateLedger((l) => { l.live = { rows: [], balance: { amount: 500000, at: wibAt('2026-12-24', 8) } }; });
  try {
    assert.equal((await s.send({ title: 'Catatan Finansial', text: TEXT }, code)).notified, true);
    assert.equal((await s.send({ title: 'Catatan Finansial', text: TEXT }, code)).repeat, true);
    assert.equal(s.dms.length, 1);
    assert.match(s.dms[0], /\+Rp100\.000\nDari \*\*BUDI SANTOSO\*\*/);
    assert.match(s.dms[0], /bayaran tagihan \*\*Budi\*\*/);
    assert.match(s.dms[0], /Rp600\.000/);
    assert.equal(proofs.freeCredits(fin, fin.loadLedger()).length, 0);
    assert.equal(BILLS[0].people[0].paid, false);
    s.clock.t += 90e3; // another friend pays the same share
    assert.equal((await s.send({ title: 'Catatan Finansial', text: TEXT }, code)).notified, true);
    assert.equal(fin.estimateBalance(s.clock.t).estimate, 700000);
  } finally { await s.close(); }
});

test('hostile and odd input: nothing leaks into the DM, nothing crashes', async () => {
  const s = await open();
  const code = issue();
  try {
    assert.equal((await s.send('not json', code)).status, 400);
    assert.ok([413, 'closed'].includes((await s.send({ text: 'a'.repeat(9000) }, code).catch(() => ({ status: 'closed' }))).status));
    for (const b of ['null', '[]', '5', '{"a":{"b":{"c":{"d":"Pemasukan IDR 5.000"}}}}']) assert.equal((await s.send(b, code)).status, 200);
    s.dms.length = 0;
    assert.equal((await s.send({ text: 'Kode OTP kamu 123456' }, code)).ignored, 'other');
    assert.equal(s.dms.length, 0);
    assert.ok(!JSON.stringify(fin.loadLedger()).includes('123456'));
    assert.equal((await s.send({ text: 'Kode OTP kamu 123-456' }, code)).ignored, 'other');
    for (const note of ['[klik](https://evil.example/x) @everyone 1234567890', 'h*ttps://evil.example', 'https:/*/evil.example', 'xhttps://evil.example', 'discord.gg/evil 1234-5678-90']) {
      s.clock.t += 60e3;
      await s.send({ text: `Pemasukan sebesar IDR 1.00. Berita: ${note}` }, code);
      const dm = s.dms.pop();
      assert.match(dm, /### \+Rp1\n/);
      assert.doesNotMatch(dm, /evil|https?:|@|\]\(|1234/);
    }
  } finally { await s.close(); }
});

test('a broken ledger answers 503 or 500, it never throws out of the request', async () => {
  const s = await open();
  const code = issue();
  const file = process.env.BCA_LEDGER_FILE;
  const save = fin._updateLedger;
  try {
    notif._forgetDoor();
    fs.writeFileSync(file, 'garbage that is longer than the header of the file');
    assert.equal((await s.send({ text: TEXT }, code)).status, 503);
    resetLedger();
    const again = issue();
    fs.mkdirSync(`${file}.tmp`); // the write fails with a string error code
    assert.equal((await s.send({ text: TEXT }, again)).status, 500);
    fs.rmdirSync(`${file}.tmp`);
    assert.equal((await s.send({ text: TEXT }, again)).status, 200);
  } finally { fs.rmSync(`${file}.tmp`, { recursive: true, force: true }); assert.equal(fin._updateLedger, save); await s.close(); }
});

test('a flood stops at the limit', async () => {
  const s = await open();
  const code = issue();
  try {
    const codes = [];
    for (let i = 0; i < 25; i++) codes.push((await s.send({ text: `${TEXT} ${i}` }, code)).status);
    assert.deepEqual([codes.filter((c) => c === 200).length, codes.filter((c) => c === 429).length], [20, 5]);
    s.clock.t += 11 * 60e3;
    assert.equal((await s.send({ text: `${TEXT} later` }, code)).status, 200);
  } finally { await s.close(); }
});

test('an empty body is the test button, an unreadable one is reported once in a while', async () => {
  const s = await open();
  const code = issue();
  try {
    await s.send({ text: '' }, code);
    assert.match(s.dms.pop(), /udah nyambung/);
    await s.send({ text: 'Catatan Finansial' }, code);
    assert.match(s.dms.pop(), /gak ada nominal.*Catatan Finansial/);
    await s.send({ text: 'Catatan Finansial' }, code);
    assert.equal(s.dms.length, 0);
  } finally { await s.close(); }
});

const ntf = (at, amount, extra = {}) => ({ id: `ntf:${at}${amount}`, at, seenAt: at, day: new Date(at + 7 * 3600e3).toISOString().slice(0, 10), dir: 'in', amount, party: 'BUDI SANTOSO', named: true, desc: null, label: 'Notif myBCA', pending: false, hash: 'x', ...extra });
const statement = (start, end, rows, nowMs) => fin.ingestLiveStatement({ status: 'ok', start, end, balance: { amount: 900000 }, statement: { transactions: rows } }, { nowMs });

test('the bank wins: a sync that covers the day replaces the notification, one that does not leaves it', () => {
  const at = wibAt('2026-12-24', 10);
  const seed = () => { resetLedger(); fin._updateLedger((l) => { l.notifs = [ntf(at, 100000)]; }); };
  const row = { date: '24/12/2026', type: 'C', amount: '100,000.00', name: 'BUDI SANTOSO' };

  seed(); // minutes later, already on the statement: counted once, and not announced again
  const r = statement('2026-12-01', '2026-12-24', [row], at + 3 * 60e3);
  assert.equal(fin.notifRows().length, 0);
  assert.equal(fin.estimateBalance(at + 4 * 60e3).estimate, 900000);
  assert.equal(fin.liveDigest(r.added), null);

  seed(); // minutes later, not on the statement yet: still counted
  statement('2026-12-01', '2026-12-24', [], at + 3 * 60e3);
  assert.equal(fin.estimateBalance(at + 4 * 60e3).estimate, 1000000);

  seed(); // an hour later the statement is the truth
  statement('2026-12-01', '2026-12-24', [], at + 3600e3);
  assert.equal(fin.notifRows().length, 0);

  seed(); // yesterday's equal transfer is another transfer
  fin._updateLedger((l) => { l.notifs = []; });
  statement('2026-12-01', '2026-12-23', [{ ...row, date: '23/12/2026' }], at - 12 * 3600e3);
  fin._updateLedger((l) => { l.notifs = [ntf(at, 100000)]; });
  assert.equal(fin.notifRows().length, 1);
});

const balance = (now) => fin.estimateBalance(now).estimate;
const HOUR = 3600e3;
const row = (day, amount, name = 'BUDI SANTOSO') => ({ date: day.split('-').reverse().join('/'), type: 'C', amount: String(amount), name });
const put = (n) => fin._updateLedger((l) => fin.addNotif(l, n));
const liveBalance = (amount, at) => fin._updateLedger((l) => { l.live = { rows: [], balance: { amount, at } }; });

test('balance: a credit from last month is not added to a later bank balance that has it', () => {
  liveBalance(1e6, wibAt('2026-12-28'));
  put(ntf(wibAt('2026-12-31', 10), 5e6));
  assert.equal(balance(wibAt('2027-01-02')), 6e6);
  statement('2027-01-01', '2027-01-08', [], wibAt('2027-01-08')); // the window no longer reaches 31 Dec
  assert.equal(balance(wibAt('2027-01-08', 13)), 900000);
  assert.equal(fin.notifRows().length, 1); // still December's income in the lists, the bank never listed it here
});

test('balance: an e-statement or a sync without a balance does not take the credit away', () => {
  const at = wibAt('2026-12-31', 10);
  liveBalance(1e6, wibAt('2026-12-28'));
  put(ntf(at, 5e6));
  fin._updateLedger((l) => { l.statements = { '2026-12': { summary: { closing: 6e6 }, rows: [] } }; });
  assert.equal(balance(at + 48 * HOUR), 6e6);
  resetLedger();
  liveBalance(1e6, wibAt('2026-12-31', 8));
  put(ntf(at, 5e6));
  fin.ingestLiveStatement({ status: 'ok', start: '2026-12-01', end: '2026-12-31', statement: { transactions: [row('2026-12-31', 5e6)] } }, { nowMs: at + 2 * HOUR });
  assert.equal(balance(at + 3 * HOUR), 6e6);
  assert.equal(fin.notifRows().length, 0);
});

test('balance: a push that arrives after the sync that read the credit is not counted again', async () => {
  const at = wibAt('2026-12-24', 10);
  statement('2026-12-01', '2026-12-24', [row('2026-12-24', 100000)], at);
  put(ntf(at + 60e3, 100000));
  assert.equal(balance(at + 2 * 60e3), 900000);
  assert.equal(fin.webData().live.length, 1);
  put(ntf(at + 5 * HOUR, 100000)); // the row is taken: this is a second transfer
  assert.equal(balance(at + 6 * HOUR), 1000000);
});

test('balance: a push hours late is tied to its row by name, never to another friend\'s', () => {
  const at = wibAt('2026-12-24', 10);
  statement('2026-12-01', '2026-12-24', [row('2026-12-24', 50000, 'CITRA LESTARI')], at);
  put(ntf(at + 10 * 60e3, 50000, { party: 'EKO PRASETYO' }));
  assert.equal(balance(at + HOUR), 950000);
  put(ntf(at + 5 * HOUR, 50000, { party: 'CITRA LESTARI' }));
  assert.equal(balance(at + 6 * HOUR), 950000);
});

test('digest: names the friend nobody announced', () => {
  const at = wibAt('2026-12-24', 10);
  put(ntf(at, 50000, { party: 'EKO PRASETYO' }));
  const { added } = statement('2026-12-01', '2026-12-24', [row('2026-12-24', 50000, 'CITRA LESTARI'), row('2026-12-24', 50000, 'EKO PRASETYO')], at + HOUR);
  assert.match(cardText(fin.liveDigest(added)), /1 transaksi baru[^]*CITRA/);
});

test('a new row is not mistaken for an older one with the same text, newest first or not', () => {
  const at = wibAt('2026-12-20', 10);
  const old = row('2026-12-05', 25000);
  const fresh = { ...old, date: 'PEND' };
  for (const list of [[fresh, old], [old, fresh]]) {
    resetLedger();
    statement('2026-12-01', '2026-12-06', [old], wibAt('2026-12-06'));
    put(ntf(at, 25000));
    const { added } = statement('2026-12-01', '2026-12-20', list, at + 3 * 60e3);
    assert.deepEqual(added.map((r) => r.pending), [true]);
    assert.equal(balance(at + HOUR), 900000);
    // Posted the next day: still the same two rows.
    assert.equal(statement('2026-12-01', '2026-12-21', list.map((r) => (r === fresh ? { ...r, date: '20/12/2026' } : r)), wibAt('2026-12-21')).added.length, 0);
  }
});

test('a notification the bank answered stays answered when the window moves on', () => {
  const at = wibAt('2027-01-09', 10);
  put(ntf(at, 500000));
  statement('2027-01-01', '2027-01-09', [], at + HOUR);
  const { added } = statement('2027-01-01', '2027-01-11', [row('2027-01-11', 500000)], wibAt('2027-01-11')); // booked two days later
  assert.equal(fin.liveDigest(added), null);
  statement('2027-02-01', '2027-02-10', [], wibAt('2027-02-10'));
  assert.equal(fin.notifRows().length, 0);
  assert.equal(balance(wibAt('2027-02-10', 13)), 900000);
});

test('one notification hides one new row, in either list order', () => {
  const at = wibAt('2026-12-24', 10);
  put(ntf(at, 25000));
  assert.equal(fin.liveDigest(statement('2026-12-01', '2026-12-24', [row('2026-12-24', 25000)], at + HOUR).added), null);
  const later = statement('2026-12-01', '2026-12-24', [row('2026-12-24', 25000, 'CITRA'), row('2026-12-24', 25000)], at + 6 * HOUR);
  assert.match(cardText(fin.liveDigest(later.added)), /1 transaksi baru[^]*CITRA/);
  put(ntf(at + 7 * HOUR, 25000, { party: 'DEWI' }));
  statement('2026-12-01', '2026-12-24', [row('2026-12-24', 25000, 'DEWI'), row('2026-12-24', 25000, 'CITRA'), row('2026-12-24', 25000)], at + 7 * HOUR + 5 * 60e3);
  assert.equal(balance(at + 8 * HOUR), 900000);
});

test('recap: phone money on its own line, bank numbers say how far they go, the balance adds up', () => {
  const now = Date.now();
  liveBalance(500000, now - HOUR);
  fin._updateLedger((l) => { l.txs = [{ id: 'm1', at: now - 60e3, ok: true, amount: 150000, payee: 'TOKO', category: 'Makan', type: 'QRIS' }]; });
  put(ntf(now - 30e3, 100000));
  let text = fin.recapText('hari');
  assert.match(text, /Masuk dari notif iPhone.*Rp100\.000/);
  assert.match(text, /Rp450\.000[^]*Rp500\.000 \+ masuk dari notif iPhone Rp100\.000 − keluar myBCA sesudahnya Rp150\.000/);
  assert.doesNotMatch(text, /Keluar: \*\*Rp0|mutasi myBCA\*\*/);
  const day = new Date(now + 7 * HOUR).toISOString().slice(0, 10);
  statement(day, day, [{ ...row(day, 90000), type: 'D' }], now - 20e3);
  assert.match(fin.recapText('hari'), /Menurut mutasi myBCA\*\* \(kebaca sampai .*sesudahnya belum\)/);
});

test('salary announced by the phone starts the payday nudge, the later sync does not repeat it', async () => {
  const at = wibAt('2027-01-01', 9);
  const pay = (day) => ({ summary: { closing: 1000000 }, rows: [{ at: wibAt(day), dir: 'in', amount: 5e6, desc: 'PAYROLL PT CONTOH JAYA', party: 'PT CONTOH JAYA' }] });
  const run = async (now) => { const out = []; await nud.tick({ finance: fin, now, send: async (m) => { out.push(m.content); } }); return out; };
  const seed = (n) => { resetLedger(); fin._updateLedger((l) => {
    l.goal = { target: 10e6, start: '2027-01', living: 3e6, fixed: 1e6, plan: {}, monthly: 1e6, saves: [] };
    l.statements = { '2026-10': pay('2026-10-01'), '2026-11': pay('2026-11-01'), '2026-12': pay('2026-12-01') };
    l.live = { rows: [], balance: { amount: 1e6, at: wibAt('2026-12-31', 8) } };
    l.notifs = [n];
  }); };

  for (const n of [ntf(at, 5e6, { party: 'PT CONTOH JAYA' }), ntf(at, 5e6, { party: 'Pengirim gak kebaca', named: false })]) {
    seed(n);
    const [m, ...rest] = await run(at + 5 * 60e3);
    assert.equal(rest.length, 0);
    assert.match(m, /Gaji masuk Rp5\.000\.000\.\*\* Saldo lu Rp6\.000\.000/);
    assert.match(m, /Pindahin Rp2\.000\.000/);
    assert.match(m, /perkiraan.*gajian <saldo>/);
    assert.equal((await run(at + 10 * 60e3)).length, 0);
    statement('2027-01-01', '2027-01-01', [{ date: '01/01/2027', type: 'C', amount: '5,000,000.00', name: 'PT CONTOH JAYA' }], at + 3600e3);
    assert.equal((await run(at + 2 * 3600e3)).length, 0);
  }
  // A friend's transfer around payday with no readable sender is not a second salary.
  seed(ntf(at, 5e6, { party: 'PT CONTOH JAYA' }));
  await run(at + 5 * 60e3);
  fin._updateLedger((l) => { l.notifs.push(ntf(at + 24 * HOUR, 1.2e6, { named: false })); });
  assert.equal((await run(at + 25 * HOUR)).filter((x) => /Gaji masuk/.test(x)).length, 0);

  // The bank read it first, the push came 45 minutes later: one salary, one ask.
  seed(ntf(at - 90 * 24 * HOUR, 1));
  statement('2027-01-01', '2027-01-01', [{ date: '01/01/2027', type: 'C', amount: '5,000,000.00', name: 'PT CONTOH JAYA' }], at);
  assert.equal((await run(at + 60e3)).length, 1);
  put(ntf(at + 45 * 60e3, 5e6, { party: 'Pengirim gak kebaca', named: false }));
  assert.equal((await run(at + 50 * 60e3)).length, 0);

  // No bank balance for a week: ask for it, never invent an amount to save.
  seed(ntf(at, 5e6, { party: 'PT CONTOH JAYA' }));
  fin._updateLedger((l) => { l.live.balance.at = wibAt('2026-12-20'); });
  const [ask, ...none] = await run(at + 5 * 60e3);
  assert.equal(none.length, 0);
  assert.match(ask, /Gaji masuk Rp5\.000\.000[^]*gajian <saldo sekarang>/);
  assert.doesNotMatch(ask, /Pindahin|gak ada yang bisa ditabung/);
  assert.equal((await run(at + 10 * 60e3)).length, 0);
  // He answers; the next day the bank still lists that salary as pending.
  assert.match(nud.paydayCommand('8jt', { finance: fin, now: at + HOUR }).content, /Pindahin Rp4\.000\.000/);
  statement('2027-01-01', '2027-01-02', [{ date: 'PEND', type: 'C', amount: '5,000,000.00', name: 'PT CONTOH JAYA' }], at + 25 * HOUR);
  assert.equal((await run(at + 25 * HOUR)).filter((x) => /Gaji masuk/.test(x)).length, 0);

  seed(ntf(at, 5e6)); // a friend, not the employer
  assert.equal((await run(at + 5 * 60e3)).filter((x) => /Gaji masuk/.test(x)).length, 0);
});

test('"notif iphone" by DM: owner only, link and code as separate messages', async () => {
  const sent = [];
  const dm = (content, id = OWNER) => fin.handleOwnerDM({ author: { id }, content, attachments: new Map(), channel: { send: async (m) => { sent.push(m.content); } }, reply: async () => {} });
  assert.equal(await dm('notif iphone', '100000000000000002'), false);
  assert.equal(await dm('notif iphone'), true);
  assert.equal(sent.length, 3);
  assert.equal(sent[1], 'https://invoice.decka.my.id/api/finance/notif');
  assert.match(sent[2], /^Bearer [A-Za-z0-9_-]{43}$/);
  assert.ok(sent.every((m) => m.length < 2000));
});

test('a money text nobody can read always reaches the owner, a promo only now and then', async () => {
  const s = await open();
  try {
    const code = issue();
    const send = async (text) => { s.clock.t += 60e3; return (await s.send({ text }, code)).ignored; };
    assert.equal(await send('Diskon 50% akhir tahun!'), 'unclear');
    assert.equal(await send('Promo baru buat lu!'), 'unclear');
    assert.equal(s.dms.length, 1);
    await send('You earned IDR 100,000.00 at Account Transfer.');
    await send('You earned IDR 250,000.00 at Account Transfer.');
    assert.equal(s.dms.length, 3);
    assert.match(s.dms[2], /You earned IDR 250,000\.00/);
    assert.equal((fin.loadLedger().notifs || []).length, 0);
  } finally { await s.close(); }
});
