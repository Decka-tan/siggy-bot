const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { setupLedgerEnv, resetLedger, wibAt } = require('./helpers.cjs');

setupLedgerEnv();
const fin = require('../lib/bca-finance.cjs');
const { createSyncQueue, createHandler } = require('../lib/bca-sync.cjs');

const OWNER = process.env.BCA_OWNER_ID;
const today = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
const BILLS = [{ id: 'inv1', at: Date.now(), title: 'Makan', people: [{ name: 'Alice', amount: 45000, paid: false, idx: 0 }] }];

function start(opts = {}) {
  const dms = [];
  const queue = createSyncQueue({ debounceMs: 0, cooldownMs: 0 });
  let clock = opts.clock || null;
  const finance = { ...fin, suggestBillMatches: (c, _b, o) => fin.suggestBillMatches(c, BILLS, o) };
  const handle = createHandler({ finance, queue, notifyOwner: async (t) => { dms.push(t); }, now: () => (clock ? clock.t : Date.now()) });
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://local');
    if (!handle(req, res, u)) { res.writeHead(404); res.end(); }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    resolve({ base, dms, queue, close: () => new Promise((r) => server.close(r)) });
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
