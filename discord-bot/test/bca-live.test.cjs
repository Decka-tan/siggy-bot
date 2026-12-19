const test = require('node:test');
const assert = require('node:assert/strict');
const { setupLedgerEnv, resetLedger, wibAt } = require('./helpers.cjs');

setupLedgerEnv();
const fin = require('../lib/bca-finance.cjs');

const NOW = wibAt('2026-12-09', 15);

// Shapes the agent may send. Names and amounts are invented.
const apiPayload = (rows, extra = {}) => ({
  status: 'ok', start: '2026-12-03', end: '2026-12-09', account4: '0000',
  statement: { output_schema: { transactions: rows, ...extra } },
});
const R = (date, type, amount, name, trailer = '') => ({ date, type, amount, name, trailer });

test.beforeEach(() => resetLedger());

test('parses nested output_schema rows with C/D, dates and closing balance', () => {
  const p = fin.parseLiveStatement({ output_schema: { endingBalance: '1,500,000.00', transactions: [
    R('08/12', 'C', '250,000.00', 'ALICE CONTOH', 'TRSF E-BANKING CR'),
    R('2026-12-09', 'D', 75000, '', 'QRIS WARUNG CONTOH'),
    R('PEND', 'D', '10.000,00', 'TOKO CONTOH'),
  ] } }, { endKey: '2026-12-09', nowMs: NOW });
  assert.equal(p.error, undefined);
  assert.equal(p.invalid, 0);
  assert.deepEqual(p.rows.map((r) => [r.day, r.dir, r.amount, r.pending]), [
    ['2026-12-08', 'in', 250000, false], ['2026-12-09', 'out', 75000, false], ['2026-12-09', 'out', 10000, true]]);
  assert.equal(p.rows[0].party, 'ALICE CONTOH');
  assert.equal(p.balance, 1500000);
});

test('accepts the rendered-table form and other key spellings, rejects junk rows', () => {
  const p = fin.parseLiveStatement({ data: { mutasi: [
    { date: '05/12/2026', description: 'TRSF E-BANKING CR\n50000.00\nBOB CONTOH', amount: '50,000.00', balance: '200,000.00', direction: 'credit' },
    { TransactionDate: '06/12', TransactionType: 'DB', TransactionAmount: '-20,000.00', Trailer: 'BIAYA' },
    { date: '07/12', amount: '1,000.00', direction: 'unknown' },          // no direction
    { date: 'kemarin', type: 'C', amount: '1,000.00' },                   // bad date
    { date: '07/12', type: 'C', amount: 'abc' },                          // bad amount
  ] } }, { endKey: '2026-12-09', nowMs: NOW });
  assert.equal(p.rows.length, 2);
  assert.equal(p.invalid, 3);
  assert.equal(p.rows[0].party, 'BOB CONTOH');
  assert.equal(p.rows[1].dir, 'out');
});

test('"dd/mm" in early January belongs to last year when the window ends in January', () => {
  assert.deepEqual(fin.liveDay('30/12', '2027-01-02'), { day: '2026-12-30' });
  assert.deepEqual(fin.liveDay('02/01', '2027-01-02'), { day: '2027-01-02' });
});

test('unknown payload shape is refused; an empty known list is a valid empty window', () => {
  assert.ok(fin.parseLiveStatement({ foo: 1 }).error);
  assert.ok(fin.ingestLiveStatement({ statement: { weird: [{ x: 1 }] } }, { nowMs: NOW }).error);
  const e = fin.parseLiveStatement({ transactions: [] });
  assert.deepEqual(e.rows, []);
});

test('an unreadable payload does not wipe rows already stored', () => {
  fin.ingestLiveStatement(apiPayload([R('08/12', 'C', 1000, 'X')]), { nowMs: NOW });
  fin.ingestLiveStatement({ status: 'ok', start: '2026-12-03', end: '2026-12-09', statement: { nope: true } }, { nowMs: NOW });
  assert.equal(fin.loadLedger().live.rows.length, 1);
});

test('re-syncing an overlapping window does not double count', () => {
  const rows = [R('07/12', 'C', 100000, 'ALICE CONTOH'), R('08/12', 'D', 30000, 'TOKO CONTOH'), R('08/12', 'D', 30000, 'TOKO CONTOH')];
  const a = fin.ingestLiveStatement(apiPayload(rows), { nowMs: NOW });
  assert.equal(a.added.length, 3); // two identical debits on one day are two rows
  const b = fin.ingestLiveStatement(apiPayload([...rows, R('09/12', 'C', 5000, 'BOB CONTOH')]), { nowMs: NOW + 60e3 });
  assert.equal(b.added.length, 1);
  assert.equal(b.added[0].party, 'BOB CONTOH');
  const l = fin.loadLedger();
  assert.equal(l.live.rows.length, 4);
  assert.equal(l.lastLiveSync.status, 'ok');
  assert.equal(l.lastLiveSync.added, 1);
});

test('a pending row that later posts with its date is not new again', () => {
  fin.ingestLiveStatement(apiPayload([R('PEND', 'C', 42000, 'ALICE CONTOH')]), { nowMs: NOW });
  const b = fin.ingestLiveStatement(apiPayload([R('09/12', 'C', 42000, 'ALICE CONTOH')]), { nowMs: NOW + 3600e3 });
  assert.equal(b.added.length, 0);
  const rows = fin.loadLedger().live.rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].pending, false);
});

test('rows outside the new window are kept', () => {
  fin.ingestLiveStatement({ ...apiPayload([R('01/12', 'C', 7000, 'OLD CONTOH')]), start: '2026-11-25', end: '2026-12-01' }, { nowMs: NOW });
  fin.ingestLiveStatement(apiPayload([R('08/12', 'C', 8000, 'NEW CONTOH')]), { nowMs: NOW });
  assert.deepEqual(fin.loadLedger().live.rows.map((r) => r.party).sort(), ['NEW CONTOH', 'OLD CONTOH']);
});

test('a live debit that also came by email is marked dupEmail and not counted twice in the estimate', () => {
  fin._updateLedger((l) => {
    l.txs.push({ id: 'mail1', at: wibAt('2026-12-08', 9), type: 'Transfer', payee: 'TOKO CONTOH', amount: 30000, ok: true, notified: true });
    l.statements['2026-11'] = { account4: '0000', importedAt: NOW, summary: { inSum: 0, inCount: 0, outSum: 0, outCount: 0, closing: 1000000 }, rows: [] };
  });
  // No closing balance in this payload, so the estimate path (not live balance) is used.
  fin.ingestLiveStatement(apiPayload([R('08/12', 'D', 30000, 'TOKO CONTOH'), R('08/12', 'D', 12000, 'DEBIT CARD CONTOH')]), { nowMs: NOW });
  const view = fin.liveView();
  assert.equal(view.find((r) => r.amount === 30000).dupEmail, 'mail1');
  assert.equal(view.find((r) => r.amount === 12000).dupEmail, undefined);
  const est = fin.estimateBalance(NOW, fin.loadLedger(), []);
  assert.equal(est.source, 'estimate');
  assert.equal(est.out, 30000 + 12000); // email 30k once + the debit only the bank saw
});

test('a month with an e-statement uses the e-statement, not the live rows', () => {
  fin._updateLedger((l) => {
    l.statements['2026-12'] = { account4: '0000', importedAt: NOW, summary: { inSum: 1, inCount: 1, outSum: 0, outCount: 0, closing: 1 }, rows: [] };
  });
  fin.ingestLiveStatement(apiPayload([R('08/12', 'C', 9000, 'ALICE CONTOH')]), { nowMs: NOW });
  assert.equal(fin.liveView()[0].inStatement, true);
});

test('live balance becomes the balance now, minus email debits after the sync', () => {
  fin.ingestLiveStatement(apiPayload([R('08/12', 'C', 9000, 'ALICE CONTOH')], { endingBalance: 800000 }), { nowMs: NOW });
  fin._updateLedger((l) => { l.txs.push({ id: 'mail2', at: NOW + 60e3, type: 'QRIS', payee: 'X', amount: 50000, ok: true, notified: true }); });
  const est = fin.estimateBalance(NOW + 120e3, fin.loadLedger(), []);
  assert.equal(est.source, 'live');
  assert.equal(est.estimate, 750000);
});

test('recap and web data include live money in and out', () => {
  const day = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
  const [y, m, d] = day.split('-');
  fin.ingestLiveStatement({ status: 'ok', end: day, statement: { transactions: [R(`${d}/${m}`, 'C', 123000, 'ALICE CONTOH'), R(`${d}/${m}`, 'D', 4000, 'TOKO CONTOH')] } });
  const text = fin.recapText('hari');
  assert.match(text, /mutasi myBCA \(live\)/);
  assert.match(text, /Masuk: \*\*Rp123\.000\*\*/);
  const web = fin.webData();
  assert.equal(web.live.length, 2);
  assert.equal(web.lastLiveSync.status, 'ok');
  assert.ok(web.liveSync && typeof web.liveSync.agentOnline === 'boolean');
  assert.equal(y.length, 4);
});

test('credit matching an unpaid bill becomes a suggestion only; bills are untouched', () => {
  const bills = [
    { id: 'inv1', at: NOW, title: 'Makan', people: [{ name: 'Alice', amount: 45000, paid: false, idx: 0 }, { name: 'Bob', amount: 45000, paid: true, idx: 1 }] },
    { id: 'inv2', at: NOW, title: 'Bensin', people: [{ name: 'Carol', amount: 20000, paid: false }] },
    { id: 'inv3', at: NOW, title: 'Tol', people: [{ name: 'Carol', amount: 15000, paid: false }] },
  ];
  const before = JSON.stringify(bills);
  const credits = [
    { dir: 'in', amount: 45000, day: '2026-12-09', party: 'ALICE CONTOH', desc: '' },
    { dir: 'in', amount: 35000, day: '2026-12-09', party: 'SOMEONE', desc: '' },   // Carol's two bills summed
    { dir: 'in', amount: 99999, day: '2026-12-09', party: 'NOBODY', desc: '' },
    { dir: 'in', amount: 45000, day: '2026-11-01', party: 'ALICE', desc: '' },     // too old
    { dir: 'out', amount: 45000, day: '2026-12-09', party: 'ALICE', desc: '' },    // money out
  ];
  const s = fin.suggestBillMatches(credits, bills, { nowMs: NOW, aliases: {}, payerNames: {} });
  // SOMEONE sends Carol's exact total but is not Carol: no suggestion.
  assert.equal(s.length, 1);
  assert.equal(s[0].matches[0].name, 'Alice');
  assert.equal(s[0].matches[0].nameHit, true);
  assert.equal(JSON.stringify(bills), before);
  assert.equal(s[0].matches[0].bills[0].idx, 0);
});

test('login_required / error are recorded without touching rows', () => {
  fin.ingestLiveStatement(apiPayload([R('08/12', 'C', 1000, 'X')]), { nowMs: NOW });
  fin.recordLiveSyncStatus('login_required', 'tab not logged in\u0000', NOW + 1);
  const l = fin.loadLedger();
  assert.equal(l.lastLiveSync.status, 'login_required');
  assert.equal(l.lastLiveSync.message, 'tab not logged in');
  assert.equal(l.live.rows.length, 1);
});

test('failed syncs keep the last good time and when the failing started', () => {
  fin.ingestLiveStatement(apiPayload([R('08/12', 'C', 1000, 'X')]), { nowMs: NOW });
  fin.recordLiveSyncStatus('error', 'auto-login failed', NOW + 600e3);
  fin.recordLiveSyncStatus('error', 'auto-login failed', NOW + 1200e3);
  let l = fin.loadLedger().lastLiveSync;
  assert.equal(l.okAt, NOW);
  assert.equal(l.failingSince, NOW + 600e3);
  assert.equal(l.at, NOW + 1200e3);
  fin.ingestLiveStatement(apiPayload([R('08/12', 'C', 1000, 'X')]), { nowMs: NOW + 1800e3 });
  l = fin.loadLedger().lastLiveSync;
  assert.equal(l.okAt, NOW + 1800e3);
  assert.equal(l.failingSince, null);
});

// Shape of the real inquiryAccountStatement answer (keys only; values invented).
const realShape = (rows, start = '2026-12-01', end = '2026-12-09') => ({
  status: 'ok', start, end, account4: '0000',
  statement: { error_schema: { error_code: 'ESB-00-000' }, output_schema: { epoch: 1, currency: 'IDR', balance_sign: '+', starting_balance: '1000.00', transaction_data: rows } },
});
const T = (date, type, amount, name, trailer) => ({ trailer, type, amount, name, date_epoch: 0, date, date_day: date.slice(0, 2), date_month: date.slice(3, 5) });

test('real shape: sender comes from the trailer, not the bank label', () => {
  const p = fin.parseLiveStatement(realShape([
    T('08/12', 'C', '45000.00', 'TRSF E-BANKING CR', '0812/FTSCY/WS95051 45000.00 ALICE CONTOH'),
    T('08/12', 'D', '12000.00', 'TRANSAKSI DEBIT', 'TGL: 0812 QR 123 12000.00WARUNG CONTOH'),
    T('PEND', 'D', '5000.00', 'TRANSAKSI DEBIT', 'TGL: 0912 QR 123 5000.00TOKO CONTOH'),
    T('08/12', 'D', '7000.00', 'BIAYA ADM', ''),
  ]).statement, { endKey: '2026-12-09', nowMs: NOW });
  assert.equal(p.invalid, 0);
  assert.deepEqual(p.rows.map((r) => r.party), ['ALICE CONTOH', 'WARUNG CONTOH', 'TOKO CONTOH', 'BIAYA ADM']);
  assert.equal(p.rows[0].label, 'TRSF E-BANKING CR');
  assert.equal(p.balance, null); // starting_balance is not the closing balance
});

test('rows stored with the bank label as party are re-read from the trailer', () => {
  fin._updateLedger((l) => { l.live = { rows: [{ id: 'live:x', at: wibAt('2026-12-08', 0), day: '2026-12-08', dir: 'in', amount: 1, desc: '0812/FTSCY/WS1 1.00 ALICE CONTOH', party: 'TRSF E-BANKING CR' }], balance: null }; });
  assert.equal(fin.liveView()[0].party, 'ALICE CONTOH');
});

test('balance from the agent (balance API) is stored and drives the estimate', () => {
  const r = fin.ingestLiveStatement({ ...realShape([]), balance: { amount: 654321.5, currency: 'IDR' } }, { nowMs: NOW });
  assert.equal(r.hasBalance, true);
  const l = fin.loadLedger();
  assert.deepEqual(l.live.balance, { amount: 654321.5, at: NOW, source: 'api' });
  assert.equal(l.lastLiveSync.hasBalance, true);
  assert.equal(fin.estimateBalance(NOW + 1, l, []).estimate, 654321.5);
  // junk balance is ignored
  assert.equal(fin.ingestLiveStatement({ ...realShape([]), balance: { amount: 'lots' } }, { nowMs: NOW + 2 }).hasBalance, false);
});

test('a month window over an earlier 7-day window: no duplicates, nothing new twice', () => {
  const week = [T('03/12', 'C', '1000.00', 'TRSF E-BANKING CR', '0312/FTSCY/WS1 1000.00 ALICE CONTOH'),
    T('09/12', 'D', '2000.00', 'TRANSAKSI DEBIT', 'TGL: 0912 QR 1 2000.00TOKO CONTOH')];
  fin.ingestLiveStatement(realShape(week, '2026-12-03'), { nowMs: NOW });
  const month = [T('01/12', 'C', '9000.00', 'TRSF E-BANKING CR', '0112/FTSCY/WS2 9000.00 PAYROLL CONTOH'), ...week];
  const r = fin.ingestLiveStatement(realShape(month, '2026-12-01'), { nowMs: NOW + 60e3 });
  assert.equal(r.added.length, 1);
  assert.equal(r.added[0].party, 'PAYROLL CONTOH');
  assert.equal(fin.loadLedger().live.rows.length, 3);
  assert.equal(fin.ingestLiveStatement(realShape(month, '2026-12-01'), { nowMs: NOW + 120e3 }).added.length, 0);
});

test('amount alone is not enough; name, alias or learned bank name is', () => {
  const bills = [
    { id: 'i1', at: NOW, title: 'Kopi', people: [{ name: 'Reza', amount: 18000, paid: false, idx: 0 }, { name: 'Brian', amount: 18000, paid: false, idx: 1 }] },
    { id: 'i2', at: NOW, title: 'Bensin', people: [{ name: 'Valdo', amount: 25000, paid: false, idx: 0 }, { name: 'clee', amount: 30000, paid: false, idx: 1 }] },
    { id: 'i3', at: NOW, title: 'Tol', people: [{ name: 'Dian', amount: 12000, paid: false, idx: 0 }] },
  ];
  const aliases = { stefan: ['clee', 'clemor'] };
  const credit = (party, amount) => ({ dir: 'in', amount, day: '2026-12-09', party, desc: '0912/FTSCY/WS1' });
  const run = (c, payerNames = {}) => fin.suggestBillMatches([c], bills, { nowMs: NOW, aliases, payerNames });

  assert.equal(run(credit('SILVESTER AXELDIO', 18000)).length, 0); // the reported bug
  const v = run(credit('OSVALDO PRATAMA', 25000));
  assert.deepEqual(v[0].matches.map((m) => m.name), ['Valdo']);
  const st = run(credit('STEFAN CONTOH', 30000)); // alias of clee
  assert.deepEqual(st[0].matches.map((m) => m.name), ['Stefan']);
  assert.equal(st[0].matches[0].bills[0].name, 'clee');
  assert.equal(run(credit('PT ANEKA JAYA', 12000)).length, 0);
  const learned = run(credit('PT ANEKA JAYA', 12000), { 'pt aneka jaya': 'Dian' });
  assert.deepEqual(learned[0].matches.map((m) => m.name), ['Dian']);
  // a short bank word never counts as a name
  assert.equal(run(credit('TRSF E-BANKING CR', 18000)).length, 0);
});

test('a transfer covering the oldest few bills (not all) is matched', () => {
  const D = 86400e3;
  const bills = [
    { id: 'b9', at: NOW, title: 'Tea', people: [{ name: 'Hanan', amount: 5000, paid: false, idx: 8 }] },
    { id: 'b7', at: NOW - 2 * D, title: 'Nasi', people: [{ name: 'Hanan', amount: 5000, paid: false, idx: 6 }] },
    { id: 'b8', at: NOW - D, title: 'Geprek', people: [{ name: 'Hanan', amount: 5000, paid: false, idx: 8 }] },
  ];
  const run = (amount) => fin.suggestBillMatches([{ dir: 'in', amount, day: '2026-12-09', party: 'FAHIRA HANAN', desc: '' }],
    bills, { nowMs: NOW, aliases: {}, payerNames: {} });
  const two = run(10000);
  assert.equal(two[0].matches.length, 1);
  assert.deepEqual(two[0].matches[0].bills.map((b) => b.id), ['b7', 'b8']);
  assert.equal(run(15000)[0].matches[0].bills.length, 3); // all of them, as before
  assert.equal(run(7000).length, 0); // no exact sum
});

test('a whole-word name beats a name hidden inside a longer word', () => {
  const bills = [{ id: 's', at: NOW, title: 'Geprek', people: [
    { name: 'Shan', amount: 17000, paid: false, idx: 0 }, { name: 'Shandy', amount: 17000, paid: false, idx: 1 },
    { name: 'Accel', amount: 18000, paid: false, idx: 2 }] }];
  const run = (party, amount) => fin.suggestBillMatches([{ dir: 'in', amount, day: '2026-12-09', party, desc: '' }],
    bills, { nowMs: NOW, aliases: { accel: ['axel'] }, payerNames: {} });
  assert.deepEqual(run('SHANDY NUR RAMDHAN', 17000)[0].matches.map((m) => m.name), ['Shandy']);
  assert.deepEqual(run('SEBASTIAN SHAN REI', 17000)[0].matches.map((m) => m.name), ['Shan']);
  assert.deepEqual(run('SILVESTER AXELDIO', 18000)[0].matches.map((m) => m.name), ['Accel']); // inside a word still counts
  assert.equal(run('SILVESTER AXELDIO', 18000)[0].matches[0].sure, false); // never settled without a click
  assert.equal(run('SHANDY NUR RAMDHAN', 17000)[0].matches[0].sure, true);
  assert.equal(run('SHANDY NUR RAMDHAN', 99000).length, 0);
  // Shandy's transfer must not land on Shan even when only Shan owes that amount
  const onlyShan = fin.suggestBillMatches([{ dir: 'in', amount: 5000, day: '2026-12-09', party: 'SHANDY NUR RAMDHAN', desc: '' }],
    [{ id: 'z', at: NOW, title: 'Teh', people: [{ name: 'Shan', amount: 5000, paid: false, idx: 0 }, { name: 'Shandy', amount: 7000, paid: false, idx: 1 }] }],
    { nowMs: NOW, aliases: {}, payerNames: {} });
  assert.equal(onlyShan.length, 0);
});

test('rememberPayer stores the bank name, not bank labels', () => {
  assert.equal(fin.rememberPayer('TRSF E-BANKING CR', 'Reza'), null);
  assert.equal(fin.rememberPayer('PT Aneka Jaya', 'Dian'), 'pt aneka jaya');
  assert.deepEqual(fin.loadLedger().payerNames, { 'pt aneka jaya': 'Dian' });
});
