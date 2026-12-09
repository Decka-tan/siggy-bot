const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { setupLedgerEnv, resetLedger, wibAt } = require('./helpers.cjs');

setupLedgerEnv();
delete process.env.OPENAI_API_KEY; // never call a real LLM from tests
const fin = require('../lib/bca-finance.cjs');
const cat = require('../lib/bca-categorize.cjs');
const { createSyncQueue, createHandler } = require('../lib/bca-sync.cjs');

const NOW = wibAt('2026-12-09', 15);
const tx = (id, payee, type = 'QRIS Payment', extra = {}) => ({ id, at: wibAt('2026-12-08', 12), type, payee, amount: 10000, ok: true, remarks: null, category: null, notified: true, ...extra });

test.beforeEach(() => resetLedger());

test('layer 2 keywords', () => {
  const c = (name, kind = 'QRIS Payment', note) => cat.ruleCategory({ name, kind, note });
  assert.equal(c('AYAM GEPREK CONTOH'), 'Makan');
  assert.equal(c('RUMAH MAKAN SEDERHANA'), 'Makan');
  assert.equal(c('RM PADANG JAYA'), 'Makan');
  assert.equal(c('GOFOOD CONTOH'), 'Makan');
  assert.equal(c('KOPI KENANGAN'), 'Jajan & Kopi');
  assert.equal(c('NESCAFE SIANG'), 'Jajan & Kopi');
  assert.equal(c('GOJEK'), 'Transport');
  assert.equal(c('SPBU PERTAMINA 31'), 'Transport');
  assert.equal(c('INDOMARET CONTOH'), 'Belanja');
  assert.equal(c('PLN PREPAID', 'PLN PREPAID'), 'Tagihan & Pulsa');
  assert.equal(c('3 PRABAYAR', 'Mobile Data - 3 PRABAYAR'), 'Tagihan & Pulsa');
  assert.equal(c('NETFLIX.COM'), 'Langganan & Digital');
  assert.equal(c('BUDI CONTOH', 'Transfer to BCA Account'), 'Transfer');
  assert.equal(c('BUDI CONTOH', 'TRSF E-BANKING DB'), 'Transfer');
  assert.equal(c('Tarik tunai', 'Tarik tunai (myBCA)'), 'Transfer');
  assert.equal(c('TOKOPEDIA', 'Transfer to BCA Virtual Account'), 'Belanja'); // merchant beats transfer
  assert.equal(c('BARBERSHOP CONTOH'), 'Lifestyle');
  assert.equal(c('CUKUR RAMBUT PAK DIN'), 'Lifestyle');
  assert.equal(c('PANGKAS RAMBUT ASGAR'), 'Lifestyle');
  assert.equal(c('GOLD GYM CONTOH'), 'Lifestyle');
  assert.equal(c('CINEMA XXI CONTOH'), 'Lifestyle');
  assert.equal(c('CGV GRAND'), 'Lifestyle');
  assert.equal(c('LAUNDRY KILAT'), 'Lifestyle');
  assert.equal(c('HOTEL CONTOH RESTAURANT'), 'Lifestyle'); // before the broad food words
  assert.equal(c('SPAGHETTI HOUSE'), null); // "spa" only as a whole word
  assert.ok(cat.STANDARD.includes('Lifestyle') && cat.STANDARD.length === 8);
  assert.equal(c('PT ABC XYZ'), null);
  // whole words only: no false hits inside other words
  assert.equal(c('STEAKHOUSE'), null);
  assert.equal(c('TRIPLE A'), null);
});

test('merchant key never stores a bank label', () => {
  for (const g of ['QRIS Payment', 'TRSF E-BANKING DB', 'TRANSAKSI DEBIT', 'BI-FAST CR', 'Transfer to BCA Account', 'Tarik tunai']) assert.equal(cat.merchantKey(g), null, g);
  assert.equal(cat.merchantKey('Ayam Geprek, Contoh!'), 'ayam geprek contoh');
});

test('canonical names: standard ones capitalised, custom kept', () => {
  assert.equal(cat.canonicalCategory('makan'), 'Makan');
  assert.equal(cat.canonicalCategory('  jajan & KOPI '), 'Jajan & Kopi');
  assert.equal(cat.canonicalCategory('Transfer ke Ortu'), 'Transfer ke Ortu'); // custom keeps its casing
  assert.equal(cat.canonicalCategory('transfer KE ortu', ['Transfer ke Ortu']), 'Transfer ke Ortu'); // reuse existing
  assert.equal(cat.canonicalCategory('makan', ['makan']), 'Makan'); // standard wins over an old custom spelling
  assert.equal(cat.canonicalCategory(''), null);
});

test('layer 1: manual choice is remembered per merchant, follows auto rows, never overwritten by auto', () => {
  fin._updateLedger((l) => {
    l.txs.push(tx('a', 'WARUNG XYZ'), tx('b', 'WARUNG XYZ'), tx('c', 'KOPI KENANGAN'), tx('d', 'WARUNG XYZ', 'QRIS Payment', { category: 'ngopi', categorySource: 'manual' }));
    cat.categorizeLedger(l);
  });
  assert.equal(fin.loadLedger().txs.find((t) => t.id === 'c').category, 'Jajan & Kopi');
  const r = fin.setCategory('a', 'makan');
  assert.equal(r.category, 'Makan');
  assert.equal(r.also, 1); // b followed; d (manual) did not
  const l = fin.loadLedger();
  assert.deepEqual(l.merchantCategories['warung xyz'], { category: 'Makan', manual: true, source: 'manual' });
  assert.equal(l.txs.find((t) => t.id === 'd').category, 'ngopi');
  // A new row from the same merchant: memory beats rules.
  fin._updateLedger((led) => { const n = tx('e', 'Warung XYZ'); cat.categorizeRow(led, n); led.txs.push(n); });
  const e = fin.loadLedger().txs.find((t) => t.id === 'e');
  assert.deepEqual([e.category, e.categorySource], ['Makan', 'manual']);
  // Re-running the categorizer leaves manual rows alone.
  fin._updateLedger((led) => { led.merchantCategories['warung xyz'].category = 'Belanja'; cat.categorizeLedger(led); });
  assert.equal(fin.loadLedger().txs.find((t) => t.id === 'a').category, 'Makan');
});

test('old payee memory and old hand-set rows count as manual', () => {
  fin._updateLedger((l) => {
    l.categoryByPayee = { 'WARUNG LAMA': 'makan siang' };
    l.txs.push(tx('x', 'WARUNG LAMA'), tx('y', 'GEPREK CONTOH', 'QRIS Payment', { category: 'nescafe siang' }));
    cat.categorizeLedger(l);
  });
  const l = fin.loadLedger();
  assert.equal(l.txs.find((t) => t.id === 'x').category, 'makan siang');
  assert.equal(l.txs.find((t) => t.id === 'y').category, 'nescafe siang'); // not "Makan"
});

test('live sync rows get categories; a manual one survives the next sync; web data carries them', () => {
  const rows = [
    { date: '08/12', type: 'D', amount: '25000.00', name: 'TRANSAKSI DEBIT', trailer: 'TGL: 0812 QR 123 25000.00AYAM GEPREK CONTOH' },
    { date: '08/12', type: 'D', amount: '50000.00', name: 'TRSF E-BANKING DB', trailer: '0812/FTSCY/WS1 50000.00 BUDI CONTOH' },
    { date: '08/12', type: 'D', amount: '7000.00', name: 'TRANSAKSI DEBIT', trailer: 'TGL: 0812 QR 9 7000.00PT ABC XYZ' },
    { date: '08/12', type: 'C', amount: '9000.00', name: 'TRSF E-BANKING CR', trailer: '0812/FTSCY/WS2 9000.00 ALICE CONTOH' },
  ];
  const payload = { status: 'ok', start: '2026-12-01', end: '2026-12-09', statement: { output_schema: { transaction_data: rows } } };
  fin.ingestLiveStatement(payload, { nowMs: NOW });
  const byParty = () => Object.fromEntries(fin.loadLedger().live.rows.map((r) => [r.party, [r.category, r.categorySource]]));
  assert.deepEqual(byParty(), {
    'AYAM GEPREK CONTOH': ['Makan', 'rule'], 'BUDI CONTOH': ['Transfer', 'rule'], 'PT ABC XYZ': [null, null], 'ALICE CONTOH': [undefined, undefined],
  });
  const unknown = fin.loadLedger().live.rows.find((r) => r.party === 'PT ABC XYZ');
  assert.equal(fin.setCategory(unknown.id, 'Belanja').category, 'Belanja');
  fin.ingestLiveStatement(payload, { nowMs: NOW + 60e3 });
  assert.deepEqual(byParty()['PT ABC XYZ'], ['Belanja', 'manual']);
  const web = fin.webData();
  assert.ok(web.standardCategories.includes('Transfer'));
  assert.equal(web.live.find((r) => r.party === 'AYAM GEPREK CONTOH').category, 'Makan');
});

test('layer 3: only merchant names go to the LLM, answers are cached, failures are safe', async () => {
  fin._updateLedger((l) => { l.txs.push(tx('p', 'PT ABC XYZ', 'QRIS Payment', { amount: 123456 }), tx('q', 'TOKO SERBA ADA ZZZ')); });
  let sent = null; let calls = 0;
  const fakeFetch = async (url, init) => {
    calls++; sent = init.body;
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ items: [{ n: 1, category: 'Belanja' }, { n: 2, category: 'Bogus' }] }) } }] }) };
  };
  // Rule "toko" catches the second one, so only PT ABC XYZ is unknown.
  const r = await cat.runAiFallback(fin._updateLedger, { apiKey: 'test', fetchImpl: fakeFetch });
  assert.equal(r.asked, 1);
  assert.equal(r.learned, 1);
  assert.ok(sent.includes('pt abc xyz'));
  assert.ok(!sent.includes('123456') && !sent.includes('123.456'));
  const l = fin.loadLedger();
  assert.deepEqual([l.txs.find((t) => t.id === 'p').category, l.txs.find((t) => t.id === 'p').categorySource], ['Belanja', 'memory']);
  await cat.runAiFallback(fin._updateLedger, { apiKey: 'test', fetchImpl: fakeFetch });
  assert.equal(calls, 1); // cached: not asked again
  // failure: nothing changes, nothing thrown
  fin._updateLedger((led) => { led.txs.push(tx('z', 'QWERTY ASDF')); });
  const bad = await cat.runAiFallback(fin._updateLedger, { apiKey: 'test', fetchImpl: async () => { throw new Error('down'); } });
  assert.equal(bad.error, true);
  assert.equal(fin.loadLedger().txs.find((t) => t.id === 'z').category, null);
});

test('backfill fills uncategorised rows only and reports counts', async () => {
  fin._updateLedger((l) => { l.txs.push(tx('1', 'GOJEK'), tx('2', 'INDOMARET X'), tx('3', 'WARUNG LAMA', 'QRIS Payment', { category: 'makan siang' }), tx('4', 'PT ABC XYZ')); });
  const r = await fin.backfillCategories({ ai: false });
  assert.deepEqual(r.after, { Transport: 1, Belanja: 1, 'makan siang': 1, 'belum dikategoriin': 1 });
  assert.equal(r.changed, 2);
});

test('resend-suggestions sends embeds for credits since a date, once', async () => {
  const today = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
  const [, m, d] = today.split('-');
  fin.ingestLiveStatement({ status: 'ok', end: today, statement: { transactions: [{ date: `${d}/${m}`, type: 'C', amount: '45000.00', name: 'TRSF E-BANKING CR', trailer: `${d}${m}/FTSCY/WS1 45000.00 ALICE CONTOH` }] } });
  const dms = [];
  const bills = [{ id: 'inv1', at: Date.now(), title: 'Makan', people: [{ name: 'Alice', amount: 45000, paid: false, idx: 0 }] }];
  const finance = { ...fin, suggestBillMatches: (c, _b, o) => fin.suggestBillMatches(c, bills, o) };
  const handle = createHandler({ finance, queue: createSyncQueue(), notifyOwner: async (x) => { dms.push(x); } });
  const server = http.createServer((req, res) => { if (!handle(req, res, new URL(req.url, 'http://x'))) { res.writeHead(404); res.end(); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const post = (body) => fetch(`http://127.0.0.1:${server.address().port}/api/finance/resend-suggestions`, { method: 'POST', body: JSON.stringify(body) }).then((x) => x.json());
  try {
    assert.equal((await post({})).error, 'since must be YYYY-MM-DD');
    const first = await post({ since: '2026-12-01' });
    assert.equal(first.sent, 1);
    assert.equal(dms[0].embeds[0].fields[0].value, 'ALICE CONTOH');
    const again = await post({ since: '2026-12-01' });
    assert.equal(again.sent, 0);
  } finally { await new Promise((r) => server.close(r)); }
});

test('a custom category set by hand keeps its casing and is reused for the same merchant', () => {
  fin._updateLedger((l) => { l.txs.push(tx('k1', 'ANDI CONTOH', 'Transfer to BCA Account'), tx('k2', 'ANDI CONTOH', 'Transfer to BCA Account')); cat.categorizeLedger(l); });
  const r = fin.setCategory('k1', 'Kirim ke Keluarga');
  assert.equal(r.category, 'Kirim ke Keluarga');
  const l = fin.loadLedger();
  assert.equal(l.txs.find((t) => t.id === 'k2').category, 'Kirim ke Keluarga');
  assert.equal(l.merchantCategories['andi contoh'].category, 'Kirim ke Keluarga');
  assert.equal(fin.setCategory('k2', 'kirim KE keluarga').category, 'Kirim ke Keluarga');
});
