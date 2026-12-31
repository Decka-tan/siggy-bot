const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { setupLedgerEnv, resetLedger, wibAt } = require('./helpers.cjs');

setupLedgerEnv();
const fin = require('../lib/bca-finance.cjs');
const { cardText } = require('../lib/money-card.cjs');
const { createSyncQueue, createHandler } = require('../lib/bca-sync.cjs');

const OWNER = process.env.BCA_OWNER_ID;
const today = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
const BILLS = [{ id: 'inv1', at: Date.now(), title: 'Makan', people: [{ name: 'Alice', amount: 45000, paid: false, idx: 0 }] }];

function start(opts = {}) {
  const dms = [];
  const queue = createSyncQueue({ debounceMs: 0, cooldownMs: 0 });
  let clock = opts.clock || null;
  const finance = { ...fin, suggestBillMatches: (c, _b, o) => fin.suggestBillMatches(c, BILLS, o) };
  const digests = [];
  const handle = createHandler({ finance, queue, notifyOwner: async (t) => { dms.push(t); }, ...(opts.digest ? { notifyNewRows: async (t) => { digests.push(cardText(t)); } } : {}), now: () => (clock ? clock.t : Date.now()) });
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://local');
    if (!handle(req, res, u)) { res.writeHead(404); res.end(); }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    resolve({ base, dms, digests, queue, close: () => new Promise((r) => server.close(r)) });
  }));
}

const post = (base, path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });

test.beforeEach(() => resetLedger());

test('sync-poll: times out with triggered=false, returns at once when a trigger is pending', async () => {
  const s = await start();
  try {
    let r = await (await fetch(`${s.base}/api/finance/sync-poll?wait=0`)).json();
    assert.deepEqual(r, { triggered: false, reasons: [] });
    s.queue.request('dm');
    const t0 = Date.now();
    r = await (await fetch(`${s.base}/api/finance/sync-poll?wait=25`)).json();
    assert.equal(r.triggered, true);
    assert.ok(Date.now() - t0 < 1000);
  } finally { await s.close(); }
});

test('sync-trigger: owner only', async () => {
  const s = await start();
  try {
    assert.equal((await post(s.base, '/api/finance/sync-trigger', { viewer: '100000000000000002' })).status, 403);
    assert.equal(s.queue.status().pending, false);
    const ok = await post(s.base, '/api/finance/sync-trigger', { viewer: OWNER });
    assert.equal(ok.status, 202);
    assert.equal(s.queue.status().pending, true);
  } finally { await s.close(); }
});

test('sync-statement: new credit matching an unpaid bill = one suggestion DM, nothing marked paid', async () => {
  const s = await start();
  try {
    const [, m, d] = today().split('-');
    const body = { status: 'ok', end: today(), account4: '0000', statement: { transactions: [{ date: `${d}/${m}`, type: 'C', amount: '45,000.00', name: 'ALICE CONTOH' }] } };
    const res = await post(s.base, '/api/finance/sync-statement', body);
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.added, 1);
    assert.equal(j.suggestions, 1);
    assert.equal(s.dms.length, 1);
    const embed = s.dms[0].embeds[0];
    assert.equal(embed.fields.find((f) => f.name === 'Pengirim').value, 'ALICE CONTOH');
    assert.match(embed.fields.find((f) => f.name === 'Kandidat tagihan').value, /Alice/);
    assert.deepEqual(s.dms[0].components[0].components.map((b) => b.label), ['Lunasi 1: Alice', 'Abaikan']);
    assert.equal(BILLS[0].people[0].paid, false);
    // Same statement again: no new rows, no second DM.
    const again = await (await post(s.base, '/api/finance/sync-statement', body)).json();
    assert.equal(again.added, 0);
    assert.equal(s.dms.length, 1);
  } finally { await s.close(); }
});

test('sync-statement: login_required DMs the owner at most once an hour', async () => {
  const clock = { t: wibAt('2026-12-09', 10) };
  const s = await start({ clock });
  try {
    for (const step of [0, 10 * 60e3, 30 * 60e3]) {
      clock.t += step;
      const r = await post(s.base, '/api/finance/sync-statement', { status: 'login_required', message: 'not logged in' });
      assert.equal(r.status, 200);
    }
    assert.equal(s.dms.length, 1);
    clock.t += 61 * 60e3;
    await post(s.base, '/api/finance/sync-statement', { status: 'login_required' });
    assert.equal(s.dms.length, 2);
    assert.equal(fin.loadLedger().lastLiveSync.status, 'login_required');
  } finally { await s.close(); }
});

test('sync-statement: bad status / bad json / unreadable statement are rejected', async () => {
  const s = await start();
  try {
    assert.equal((await post(s.base, '/api/finance/sync-statement', { status: 'hacked' })).status, 400);
    assert.equal((await post(s.base, '/api/finance/sync-statement', '{nope')).status, 400);
    assert.equal((await post(s.base, '/api/finance/sync-statement', { status: 'ok', statement: { x: 1 } })).status, 422);
    assert.equal(fin.loadLedger().lastLiveSync.status, 'error');
  } finally { await s.close(); }
});

test('sync-statement: oversized body is refused', async () => {
  const s = await start();
  try {
    const big = JSON.stringify({ status: 'ok', pad: 'x'.repeat(600 * 1024) });
    const r = await post(s.base, '/api/finance/sync-statement', big).catch(() => ({ status: 413 }));
    assert.equal(r.status, 413);
  } finally { await s.close(); }
});


test('sync-statement: digest DM lists new rows once, skips credits that got a bill DM', async () => {
  const s = await start({ digest: true });
  try {
    const [, m, d] = today().split('-');
    const tx = [
      { date: `${d}/${m}`, type: 'C', amount: '45,000.00', name: 'ALICE CONTOH' },
      { date: `${d}/${m}`, type: 'C', amount: '250,000.00', name: 'BOB CONTOH' },
      { date: `${d}/${m}`, type: 'D', amount: '32,500.00', name: 'KEDAI CONTOH' },
    ];
    const body = { status: 'ok', end: today(), account4: '0000', statement: { transactions: tx } };
    const j = await (await post(s.base, '/api/finance/sync-statement', body)).json();
    assert.equal(j.added, 3);
    assert.equal(s.dms.length, 1); // Alice: bill suggestion
    assert.equal(s.digests.length, 1);
    const text = s.digests[0];
    assert.match(text, /2 transaksi baru/);
    assert.match(text, /\+Rp250\.000.*BOB CONTOH/);
    assert.match(text, /-Rp32\.500.*KEDAI CONTOH/);
    assert.doesNotMatch(text, /ALICE/);
    assert.match(text, /Masuk \*\*Rp250\.000\*\*\nKeluar \*\*Rp32\.500\*\*/);
    await post(s.base, '/api/finance/sync-statement', body);
    assert.equal(s.digests.length, 1); // nothing new, no second digest
  } finally { await s.close(); }
});

test('liveDigest: caps the list at 10 lines', () => {
  const rows = Array.from({ length: 13 }, (_, i) => ({ dir: 'out', amount: 1000 + i, day: today(), party: `TOKO ${i}` }));
  const text = cardText(fin.liveDigest(rows));
  assert.match(text, /13 transaksi baru/);
  assert.equal((text.match(/TOKO/g) || []).length, 10);
  assert.match(text, /dan 3 lagi/);
});

test('budget: setBudget stores per category, digest warns at 80%+, null removes it', async () => {
  const r = fin.setBudget('makan', 50000);
  assert.deepEqual(r.budgets, { Makan: 50000 });
  const s = await start({ digest: true });
  try {
    const [, m, d] = today().split('-');
    const tx = [{ date: `${d}/${m}`, type: 'D', amount: '45,000.00', name: 'KEDAI CONTOH' }];
    await post(s.base, '/api/finance/sync-statement', { status: 'ok', end: today(), account4: '0000', statement: { transactions: tx } });
    // The row only counts once it is in Makan.
    const row = fin.loadLedger().live.rows[0];
    fin.setCategory(row.id, 'Makan');
    assert.deepEqual(fin.budgetWarnings(Date.now()), ['⚠️ Makan: Rp45.000 dari budget Rp50.000 (90%)']);
    fin.setBudget('Makan', 40000);
    assert.match(fin.budgetWarnings(Date.now())[0], /^🚨 Makan: Rp45\.000 dari budget Rp40\.000 \(113%\)$/);
    assert.deepEqual(fin.setBudget('Makan', null).budgets, {});
    assert.deepEqual(fin.budgetWarnings(Date.now()), []);
  } finally { await s.close(); }
});

test('friendsShares: a Siggy bill lands on a food debit that day, never on other spending', () => {
  const day = today();
  const at = wibAt(day, 13);
  fin._updateLedger((l) => {
    l.txs = [
      { id: 't-food', at, type: 'QRIS', payee: 'KEDAI CONTOH', amount: 177000, ok: true, category: 'Makan' },
      { id: 't-bill', at, type: 'Transfer', payee: 'PT CICILAN', amount: 462913, ok: true, category: 'Tagihan & Pulsa' },
      { id: 't-kopi', at, type: 'QRIS', payee: 'WARKOP CONTOH', amount: 15000, ok: true, category: 'Jajan & Kopi' },
    ];
  });
  const billAt = wibAt(day, 0);
  const bills = [
    { id: 'b1', at: billAt, title: 'makan bareng', people: [{ name: 'Alice', amount: 100000, paid: true, idx: 0 }, { name: 'Bob', amount: 53000, paid: false, idx: 1 }] },
    { id: 'b2', at: billAt, title: 'kekurangan', people: [{ name: 'Alice', amount: 9000, paid: false, idx: 0 }] },
    { id: 'b3', at: billAt, title: 'kegedean', people: [{ name: 'Bob', amount: 300000, paid: false, idx: 0 }] },
  ];
  const sh = fin.friendsShares(fin.loadLedger(), bills);
  assert.equal(sh.get('t-food').friends, 162000);
  assert.deepEqual(sh.get('t-food').bills.map((b) => b.id), ['b1', 'b2']);
  assert.equal(sh.has('t-bill'), false); // 300k bill does not land on the cicilan
  assert.equal(sh.has('t-kopi'), false);
  const own = fin.monthCategorySpend(day.slice(0, 7), fin.loadLedger(), { own: true, bills });
  assert.equal(own.get('Makan'), 15000);
  assert.equal(fin.monthCategorySpend(day.slice(0, 7)).get('Makan'), 177000);
});

test('friendsShares: one bill paid in several goes', () => {
  const day = today();
  const at = wibAt(day, 13);
  const row = (id, amount, category = 'Makan') => ({ id, at, type: 'QRIS', payee: id, amount, ok: true, category });
  const bill = (id, total, share) => ({ id, at: wibAt(day, 0), title: id, total, people: [{ name: 'Alice', amount: share, paid: false, idx: 0 }] });
  const run = (txs, bills) => { fin._updateLedger((l) => { l.txs = txs; }); return fin.friendsShares(fin.loadLedger(), bills); };

  // 192k bill = 153k + 39k, friends owe 174k: no single debit has room, the pair does
  let sh = run([row('a', 153000), row('b', 39000), row('c', 60000)], [bill('b1', 192000, 174000)]);
  assert.equal(sh.get('a').friends + sh.get('b').friends, 174000);
  assert.equal(sh.has('c'), false);

  // the exact pair wins even when a bigger bill could squeeze into one of its debits
  sh = run([row('a', 96000), row('b', 20000, 'Jajan & Kopi'), row('c', 105000)], [bill('b1', 116000, 100000), bill('b2', 105000, 92000)]);
  assert.equal(sh.get('a').friends + (sh.get('b')?.friends || 0), 100000);
  assert.equal(sh.get('c').friends, 92000);

  // no exact total: spread over the day's food, never past what was paid
  sh = run([row('a', 70000), row('b', 50000)], [bill('b1', 130000, 110000)]);
  assert.deepEqual([sh.get('a').friends, sh.get('b').friends], [70000, 40000]);

  // 1.000 still owed from an earlier bill is asked for along with this one, but the seller never got it
  sh = run([row('a', 31000), row('b', 30000)], [{ ...bill('b1', 31000, 18000), people: [{ name: 'Alice', amount: 18000, carry: 1000, paid: false, idx: 0 }] }]);
  assert.equal(sh.get('b').friends, 17000);
  assert.equal(sh.has('a'), false);

  // not enough food spending that day: paid some other way, nothing is deducted
  sh = run([row('a', 70000), row('b', 20000), row('x', 500000, 'Belanja')], [bill('b1', 130000, 110000)]);
  assert.equal(sh.size, 0);
});

test('a sync asked for by DM is answered: refused login, hold, then success; a web click is not', async () => {
  const s = await start();
  const ask = async (reason) => { if (reason === 'dm') fin._updateLedger((l) => { l.syncAsk = Date.now(); }); s.queue.request(reason); return (await fetch(`${s.base}/api/finance/sync-poll?wait=1`)).json(); };
  const fail = (message) => post(s.base, '/api/finance/sync-statement', { status: 'error', message });
  try {
    await ask('dm');
    await fail('auto-login failed: Auto-login did not reach dashboard: login_required');
    assert.match(s.dms.pop(), /gagal\. myBCA nolak login otomatis, coba lagi jam \d\d\.\d\d WIB/);
    await ask('dm');
    const clock = (ms) => new Date(ms + 7 * 3600e3).toISOString().slice(11, 16);
    const until = Date.now() + 40 * 60e3;
    await fail(`auto-login failed: auto-login on hold until ${clock(until)} after myBCA refused it; log in by hand to resume now`);
    const told = new RegExp(`coba lagi jam ${clock(until + 60e3).replace(':', '\\.')} WIB`);
    assert.match(s.dms.pop(), told);
    assert.match(fin.webData().lastLiveSync.problem, told);
    await ask('dm');
    await post(s.base, '/api/finance/sync-statement', { status: 'ok', end: today(), statement: { transactions: [] } });
    assert.match(s.dms.pop(), /beres, gak ada transaksi baru/);
    assert.equal(fin.webData().lastLiveSync.problem, null);
    await ask('web');
    await fail('auto-login failed: x');
    await fail('auto-login failed: x'); // nobody asked
    assert.equal(s.dms.length, 0);
  } finally { await s.close(); }
});

test('sync: a forgotten request expires, and "sync" by DM always gets one answer', async () => {
  const nud = require('../lib/bca-nudges.cjs');
  const clock = { t: Date.now() };
  const q = createSyncQueue({ debounceMs: 0, cooldownMs: 0, now: () => clock.t });
  q.request('web');
  clock.t += 10 * 3600e3;
  assert.equal((await q.wait(0).promise).triggered, false);
  assert.equal(q.status().pending, false);

  const s = await start();
  const told = [];
  const tick = (now) => nud.tick({ finance: fin, now, send: async (m) => { told.push(m.content); } });
  const refused = { status: 'login_required' };
  try {
    assert.match(fin.syncCommandText(), /Hasilnya gw kabarin/);
    require('../lib/bca-sync.cjs').queue.reset();
    await tick(Date.now() + 60e3);
    assert.equal(told.length, 0); // still time to answer
    await post(s.base, '/api/finance/sync-statement', { status: 'error', message: 'auto-login failed' }); // this queue never handed it out: bot restarted
    assert.match(s.dms.pop(), /gagal.*coba lagi jam \d\d\.\d\d WIB/);
    await tick(Date.now() + 3600e3);
    assert.equal(told.length, 0);

    fin.syncCommandText();
    require('../lib/bca-sync.cjs').queue.reset();
    await tick(Date.now() + 7 * 60e3);
    await tick(Date.now() + 12 * 60e3);
    assert.equal(told.length, 1);
    assert.match(told[0], /gak nyampe/);

    // The login DM is held back for an hour, but not when he just asked.
    for (const by of ['web', 'dm']) {
      if (by === 'dm') fin._updateLedger((l) => { l.syncAsk = Date.now(); });
      s.queue.request(by);
      await fetch(`${s.base}/api/finance/sync-poll?wait=1`);
      await post(s.base, '/api/finance/sync-statement', refused);
    }
    assert.equal(s.dms.filter((m) => /belum login/.test(m)).length, 2);
  } finally { await s.close(); }
});

test('sync: requests that overlap or fail to report still give a DM exactly one true answer', async () => {
  const nud = require('../lib/bca-nudges.cjs');
  const clock = { t: Date.now() };
  const q = createSyncQueue({ debounceMs: 0, cooldownMs: 0, now: () => clock.t });
  q.request('web');
  clock.t += 150e3;
  q.request('dm'); // a fresh request does not inherit the age of the old one
  clock.t += 35e3;
  assert.equal((await q.wait(0).promise).triggered, true);

  const ok = { status: 'ok', end: today(), statement: { transactions: [] } };
  const askDm = () => fin._updateLedger((l) => { l.syncAsk = Date.now(); });
  const hand = async (s, by) => { s.queue.request(by); await fetch(`${s.base}/api/finance/sync-poll?wait=1`); };
  const late = async () => { const out = []; await nud.tick({ finance: fin, now: Date.now() + 10 * 60e3, send: async (m) => { out.push(m.content); } }); return out; };
  const s = await start();
  try {
    askDm(); // lapsed or lost, then a web click works: that is his answer
    await hand(s, 'web');
    await post(s.base, '/api/finance/sync-statement', ok);
    assert.match(s.dms.pop(), /beres/);
    assert.deepEqual(await late(), []);

    await hand(s, 'web'); // already running when he asks: its result is not his
    await new Promise((r) => setTimeout(r, 5));
    askDm();
    await post(s.base, '/api/finance/sync-statement', ok);
    assert.equal(s.dms.length, 0);
    await hand(s, 'dm');
    await post(s.base, '/api/finance/sync-statement', ok);
    assert.equal(s.dms.length, 1);
    assert.deepEqual(await late(), []);
  } finally { await s.close(); }

  // The answer could not be sent: he still hears about it.
  const handle = createHandler({ finance: fin, queue: createSyncQueue(), notifyOwner: async () => { throw new Error('Discord down'); } });
  const server = http.createServer((a, b) => handle(a, b, new URL(a.url, 'http://x')));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    askDm();
    assert.equal((await post(`http://127.0.0.1:${server.address().port}`, '/api/finance/sync-statement', ok)).status, 200);
    assert.match((await late())[0], /gak nyampe/);
  } finally { await new Promise((r) => server.close(r)); }
});

test('syncProblem: the retry time is a clock time and runs out', () => {
  const at = wibAt('2026-12-21', 8);
  for (const [message, time] of [['auto-login failed: please try again', /coba lagi jam 09\.00 WIB/], ['on hold until 09:00', /coba lagi jam 09\.01 WIB/]]) {
    assert.match(fin.syncProblem({ status: 'error', message, at }, at + 60e3), time);
    assert.match(fin.syncProblem({ status: 'error', message, at }, at + 6 * 3600e3), /udah bisa dicoba lagi/);
  }
  assert.match(fin.syncProblem({ status: 'error', message: 'on hold until 00:20', at: wibAt('2026-12-21', 23.5) }, wibAt('2026-12-21', 23.6)), /00\.21/);
  // He retries a few seconds early: the hold ends within this minute, not tomorrow.
  assert.match(fin.syncProblem({ status: 'error', message: 'on hold until 09:00', at: wibAt('2026-12-21', 9) + 5e3 }, wibAt('2026-12-21', 9) + 90e3), /udah bisa/);
});
