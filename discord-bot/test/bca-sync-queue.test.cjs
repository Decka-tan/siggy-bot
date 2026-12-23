const test = require('node:test');
const assert = require('node:assert/strict');
const { createSyncQueue } = require('../lib/bca-sync.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('poll with nothing pending times out cleanly', async () => {
  const q = createSyncQueue({ debounceMs: 0, cooldownMs: 0 });
  const t0 = Date.now();
  const v = await q.wait(80).promise;
  assert.deepEqual(v, { triggered: false });
  assert.ok(Date.now() - t0 >= 70);
  assert.equal(q._waiters.size, 0);
});

test('pending trigger returns immediately to the next poll', async () => {
  const q = createSyncQueue({ debounceMs: 0, cooldownMs: 0 });
  q.request('dm');
  const t0 = Date.now();
  const v = await q.wait(5000).promise;
  assert.equal(v.triggered, true);
  assert.deepEqual(v.reasons, ['dm']);
  assert.ok(Date.now() - t0 < 200);
  assert.equal(q.status().pending, false);
});

test('a waiting poll wakes up when a trigger arrives', async () => {
  const q = createSyncQueue({ debounceMs: 0, cooldownMs: 0 });
  const w = q.wait(5000);
  setTimeout(() => q.request('email'), 30);
  const v = await w.promise;
  assert.equal(v.triggered, true);
  assert.deepEqual(v.reasons, ['email']);
});

test('a burst inside the debounce window is coalesced into one trigger', async () => {
  const q = createSyncQueue({ debounceMs: 60, cooldownMs: 0 });
  const w = q.wait(2000);
  q.request('email'); q.request('bayar'); q.request('email'); q.request('web');
  const v = await w.promise;
  assert.deepEqual(v.reasons, ['bayar', 'email', 'web']);
  const again = await q.wait(100).promise; // nothing left over
  assert.equal(again.triggered, false);
});

test('cooldown keeps two triggers apart; the second is held, not dropped', async () => {
  const q = createSyncQueue({ debounceMs: 0, cooldownMs: 150 });
  q.request('dm');
  assert.equal((await q.wait(1000).promise).triggered, true);
  q.request('web');
  const early = await q.wait(50).promise; // still inside cooldown
  assert.equal(early.triggered, false);
  assert.equal(q.status().pending, true);
  await sleep(120);
  const late = await q.wait(1000).promise;
  assert.equal(late.triggered, true);
  assert.deepEqual(late.reasons, ['web']);
});

test('cancelled poll (client gone) leaves the trigger for the next poll', async () => {
  const q = createSyncQueue({ debounceMs: 50, cooldownMs: 0 });
  const w = q.wait(1000);
  q.request('dm');
  w.cancel();
  assert.equal((await w.promise).cancelled, true);
  const next = await q.wait(1000).promise;
  assert.equal(next.triggered, true);
});

test('unknown reasons are recorded as manual and agentOnline follows polls', async () => {
  const q = createSyncQueue({ debounceMs: 0, cooldownMs: 0 });
  assert.equal(q.status().agentOnline, false);
  const w = q.wait(1000);
  assert.equal(q.status().agentOnline, true);
  q.request('<script>');
  assert.deepEqual((await w.promise).reasons, ['manual']);
});

test('without BCA_SYNC_AUTO only the owner starts a sync', () => {
  const sync = require('../lib/bca-sync.cjs');
  sync.queue.reset();
  delete process.env.BCA_SYNC_AUTO;
  process.env.BCA_OWNER_ID = '100000000000000001';
  for (const r of ['email', 'bayar', 'proof', 'manual', undefined]) assert.equal(sync.request(r), null);
  assert.equal(sync.requestForCreator('100000000000000001', 'proof'), null);
  assert.equal(sync.status().pending, false);
  assert.ok(sync.request('dm'));
  assert.ok(sync.request('web'));
  assert.deepEqual(sync.status().pendingReasons, ['dm', 'web']);
  sync.queue.reset();
});

test('requestForCreator only fires for the BCA owner', (t) => {
  const sync = require('../lib/bca-sync.cjs');
  sync.queue.reset();
  process.env.BCA_SYNC_AUTO = '1';
  t.after(() => { delete process.env.BCA_SYNC_AUTO; });
  process.env.BCA_OWNER_ID = '100000000000000001';
  assert.equal(sync.requestForCreator('100000000000000002', 'bayar'), null);
  assert.equal(sync.status().pending, false);
  assert.ok(sync.requestForCreator('100000000000000001', 'bayar'));
  assert.deepEqual(sync.status().pendingReasons, ['bayar']);
  sync.queue.reset();
});
