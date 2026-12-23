const test = require('node:test');
const assert = require('node:assert/strict');
const { setupLedgerEnv, resetLedger, wibAt } = require('./helpers.cjs');

setupLedgerEnv();
const fin = require('../lib/bca-finance.cjs');
const nud = require('../lib/bca-nudges.cjs');
const OWNER = process.env.BCA_OWNER_ID;

// Every name and amount is invented.
const GOAL = { target: 10e6, start: '2027-01', living: 3e6, fixed: 1e6, plan: { '2027-01': 2e6 }, monthly: 1e6, saves: [] };
const stmt = (day) => ({ summary: {}, rows: [{ at: wibAt(day), dir: 'in', amount: 5e6, desc: 'PAYROLL PT CONTOH JAYA', party: 'PT CONTOH JAYA' }] });
const live = (day, dir, amount, desc, extra = {}) => ({ id: `live:${day}${amount}${desc}`, day, at: wibAt(day, 0), dir, amount, desc, party: desc, pending: false, category: null, ...extra });
const mail = (id, at, amount, payee, category = 'Makan') => ({ id, at, amount, payee, type: 'QRIS', ok: true, category, categorySource: 'manual', notified: true });

function seed(mutate) {
  resetLedger();
  fin._updateLedger((l) => {
    l.goal = structuredClone(GOAL);
    l.statements = { '2026-10': stmt('2026-10-01'), '2026-11': stmt('2026-11-01'), '2026-12': stmt('2026-12-01') };
    l.live = { rows: [], balance: null };
    mutate(l);
  });
}
async function run(now, sync) {
  const out = [];
  await nud.tick({ finance: fin, now, sync, send: async (m) => { out.push(m); } });
  return out;
}
const idOf = (m, i = 0) => m.components[0].components[i].custom_id;
function press(customId, now, user = OWNER) {
  const seen = {};
  const interaction = { customId, user: { id: user }, message: { content: 'baris satu\nbaris dua' }, update: async (m) => { seen.update = m; }, reply: async (m) => { seen.reply = m; } };
  return nud.handleButton(interaction, { finance: fin, now }).then(() => seen);
}
const payday = (l) => { l.live.rows.push(live('2027-01-01', 'in', 5e6, 'Payroll Des PT CONTOH JAYA')); l.live.balance = { amount: 6_504_000, at: wibAt('2027-01-01', 9) }; };

test('payday: asks to move the balance above living costs, once, quiet at night', async () => {
  seed(payday);
  assert.equal((await run(wibAt('2027-01-01', 6))).length, 0);
  const [m, ...rest] = await run(wibAt('2027-01-01', 10));
  assert.equal(rest.length, 0);
  assert.match(m.content, /Pindahin Rp2\.500\.000 ke tabungan/);
  assert.equal((await run(wibAt('2027-01-01', 11))).length, 0);
});

test('payday: chased on later days, at most 3 times, not after the button', async () => {
  seed(payday);
  await run(wibAt('2027-01-01', 10));
  for (const d of ['02', '03', '04']) assert.match((await run(wibAt(`2027-01-${d}`, 9)))[0].content, /belum liat Rp2\.500\.000/);
  assert.equal((await run(wibAt('2027-01-05', 9))).length, 0);

  seed(payday);
  const [m] = await run(wibAt('2027-01-01', 10));
  const r = await press(idOf(m), wibAt('2027-01-01', 11));
  assert.match(r.update.content, /Dicatet Rp2\.500\.000/);
  assert.equal(r.update.components.length, 0);
  assert.equal(fin.loadLedger().goal.saves.length, 1);
  await press(idOf(m), wibAt('2027-01-01', 11)); // double click
  assert.equal(fin.loadLedger().goal.saves.length, 1);
  assert.equal((await run(wibAt('2027-01-02', 9))).length, 0);
});

test('payday: bonus landing later replaces the open ask; small credits and other senders ask nothing', async () => {
  seed(payday);
  await run(wibAt('2027-01-01', 10));
  fin._updateLedger((l) => { l.live.rows.push(live('2027-01-02', 'in', 4e6, 'THR PT CONTOH JAYA')); l.live.balance = { amount: 10_500_000, at: wibAt('2027-01-02', 9) }; });
  const out = await run(wibAt('2027-01-02', 10));
  assert.equal(out.length, 1);
  assert.match(out[0].content, /Gaji masuk Rp4\.000\.000/);
  assert.match(out[0].content, /Pindahin Rp6\.500\.000/);
  assert.deepEqual(fin.loadLedger().nudges.paydays.map((p) => p.status), ['replaced', 'open']);

  seed((l) => { l.live.rows.push(live('2027-01-01', 'in', 90_000, 'KLAIM PT CONTOH JAYA'), live('2027-01-01', 'in', 5e6, 'ALICE CONTOH')); });
  assert.equal((await run(wibAt('2027-01-01', 10))).length, 0);
});

test('payday: nothing to save is said without buttons', async () => {
  seed((l) => { payday(l); l.live.balance.amount = 3.9e6; });
  const [m] = await run(wibAt('2027-01-01', 10));
  assert.match(m.content, /gak ada yang bisa ditabung/);
  assert.match(m.content, /kurang Rp2\.000\.000/);
  assert.equal(m.components.length, 0);
});

test('savings transfer is recognised by amount (fee included), closes the ask, is not spending', async () => {
  seed(payday);
  await run(wibAt('2027-01-01', 10));
  fin._updateLedger((l) => { l.txs.push(mail('a', wibAt('2027-01-01', 12), 2_502_500, 'SAYA SENDIRI', 'Transfer')); });
  const out = await run(wibAt('2027-01-01', 13));
  assert.equal(out.length, 1); // confirmed, not also asked as a big payment
  assert.match(out[0].content, /Kebaca Rp2\.500\.000 pindah/);
  assert.equal(nud.livingSpend(fin, fin.loadLedger(), wibAt('2027-01-01', 13)).total, 0);
  assert.equal((await run(wibAt('2027-01-02', 9))).length, 0);
});

test('button first, bank row later: counted once; the merchant itself is not learned', async () => {
  seed(payday);
  const [m] = await run(wibAt('2027-01-01', 10));
  await press(idOf(m), wibAt('2027-01-01', 11));
  fin._updateLedger((l) => { l.txs.push(mail('a', wibAt('2027-01-01', 11), 2_502_500, 'GOPAY TOPUP', 'Transfer')); });
  assert.equal((await run(wibAt('2027-01-01', 12))).length, 0);
  const l = fin.loadLedger();
  assert.deepEqual(l.goal.saves.map((s) => [s.amount, s.txId]), [[2.5e6, 'a']]);
  assert.equal(l.txs[0].category, nud.SAVINGS);
  assert.equal(l.merchantCategories?.['gopay topup'], undefined);
});

test('nabung batal undoes a bank-detected save for good; a small note never claims a small purchase', async () => {
  seed((l) => { l.txs.push(mail('a', wibAt('2027-01-05', 12), 700_000, 'BANK LAIN', nud.SAVINGS)); });
  await run(wibAt('2027-01-05', 13));
  assert.equal(fin.loadLedger().goal.saves.length, 1);
  assert.match(nud.command('batal', { now: wibAt('2027-01-05', 14) }), /Rp700\.000 dihapus/);
  await run(wibAt('2027-01-05', 15));
  assert.equal(fin.loadLedger().goal.saves.length, 0);

  seed((l) => { l.txs.push(mail('b', wibAt('2027-01-05', 12), 50_000, 'WARUNG CONTOH')); });
  nud.command('50rb', { now: wibAt('2027-01-05', 13) });
  await run(wibAt('2027-01-05', 14));
  assert.equal(fin.loadLedger().txs[0].category, 'Makan');
});

test('big payment: asked once even when the row id changes, fixed costs and old rows are not asked', async () => {
  seed((l) => {
    l.txs.push(mail('kos', wibAt('2027-01-05', 9), 700_000, 'IBU KOS', 'Kos'), mail('old', wibAt('2027-01-01', 9), 900_000, 'TOKO LAMA'));
    l.live.rows.push(live('2027-01-05', 'out', 400_000, 'TOKO CONTOH', { pending: true, category: 'Belanja' }));
  });
  const out = await run(wibAt('2027-01-05', 23)); // no quiet hours: he just paid
  assert.equal(out.length, 1);
  assert.match(out[0].content, /Rp400\.000.*TOKO CONTOH/);
  fin._updateLedger((l) => { l.live.rows[0].id = 'live:posted'; l.live.rows[0].pending = false; });
  assert.equal((await run(wibAt('2027-01-06', 9))).length, 0);
  fin._updateLedger((l) => { l.live.rows.push(live('2027-01-06', 'out', 400_000, 'TOKO CONTOH', { id: 'live:second', category: 'Belanja' })); });
  assert.equal((await run(wibAt('2027-01-06', 10))).length, 1); // a second real purchase
});

test('big payment answers: unplanned adds up, fronted money leaves the allowance, strangers are refused', async () => {
  const now = wibAt('2027-01-05', 13);
  seed((l) => { l.txs.push(mail('a', wibAt('2027-01-05', 12), 400_000, 'TOKO A', 'Belanja'), mail('b', wibAt('2027-01-05', 12), 600_000, 'RESTO B')); });
  const [a, b] = await run(now);
  assert.match((await press(idOf(a, 1), now, '999')).reply.content, /pemilik rekening/);
  assert.match((await press(idOf(a, 1), now)).update.content, /udah 1x, Rp400\.000/);
  assert.match((await press(idOf(b, 2), now)).update.content, /Nalangin/);
  assert.equal(nud.livingSpend(fin, fin.loadLedger(), now).total, 400_000);
});

test('weekly: Monday only, once, right share of the allowance, says so when it is gone', async () => {
  seed((l) => { l.txs.push(mail('a', wibAt('2027-01-02', 12), 200_000, 'WARUNG'), mail('o', wibAt('2027-01-02', 12), 250_000, 'IBU', 'Transfer ke Ortu')); });
  assert.equal((await run(wibAt('2027-01-03', 9))).length, 0); // Sunday
  const [m] = await run(wibAt('2027-01-04', 9)); // 28 days left, 2.8 jt left
  assert.match(m.content, /Jatah minggu ini: Rp700\.000\*\*, sekitar Rp100\.000 sehari/);
  assert.equal((await run(wibAt('2027-01-04', 10))).length, 0);
  fin._updateLedger((l) => { l.txs.push(mail('b', wibAt('2027-01-08', 12), 3e6, 'RESTO')); l.nudges.big.push({ id: 'x', txId: 'b', amount: 3e6, at: wibAt('2027-01-08', 12), answer: 'yes' }); });
  assert.match((await run(wibAt('2027-01-11', 9)))[0].content, /udah lewat Rp200\.000/);
});

test('month end: savings against the plan, only from the start month', async () => {
  seed(() => {});
  assert.equal((await run(wibAt('2026-12-31', 20))).length, 0);
  nud.command('1,5jt', { now: wibAt('2027-01-10') });
  assert.equal((await run(wibAt('2027-01-31', 19))).length, 0);
  const [m] = await run(wibAt('2027-01-31', 20));
  assert.match(m.content, /masuk Rp1\.500\.000, rencananya Rp2\.000\.000/);
  assert.match(m.content, /Telat Rp500\.000/);
  assert.match(m.content, /nyampe Oktober 2027/); // 1.5 + 9 x 1 jt
  assert.equal((await run(wibAt('2027-01-31', 21))).length, 0);
});

test('dead sync: told after half a day, not every tick, not when it works', async () => {
  const sync = (status) => (l) => { l.lastLiveSync = { at: wibAt('2027-01-12', 11), status, okAt: wibAt('2027-01-12', 8), failingSince: status === 'ok' ? null : wibAt('2027-01-12', 9), message: 'x' }; };
  seed(sync('error'));
  const auto = (agentOnline) => ({ status: () => ({ agentOnline }), autoSync: () => true });
  assert.equal((await run(wibAt('2027-01-12', 20), auto(false))).length, 0);
  // Syncs on request only: nothing is expected to run, so nothing is dead.
  assert.equal((await run(wibAt('2027-01-12', 21))).length, 0);
  assert.match((await run(wibAt('2027-01-12', 21), auto(false)))[0].content, /terakhir kebaca 12 Jan 08\.00/);
  assert.equal((await run(wibAt('2027-01-13', 21), auto(false))).length, 0);
  assert.equal((await run(wibAt('2027-01-15', 21), auto(false))).length, 1);
  seed(sync('ok'));
  assert.equal((await run(wibAt('2027-01-12', 21), auto(false))).length, 0);
  assert.equal((await run(wibAt('2027-01-14', 9), auto(true))).length, 0);
});

test('payday with the bank unreadable: asks for the balance, "gajian" gives the same ask, late sync does not repeat it', async () => {
  const dead = (l) => { l.lastLiveSync = { at: wibAt('2027-01-01', 9), status: 'error', okAt: wibAt('2026-12-31', 22), failingSince: wibAt('2027-01-01', 8), message: 'x' }; };
  seed(dead);
  assert.equal((await run(wibAt('2027-01-01', 11))).length, 0);
  const out = await run(wibAt('2027-01-01', 12));
  assert.equal(out.length, 1);
  assert.match(out[0].content, /Udah gajian/);
  assert.equal((await run(wibAt('2027-01-01', 13))).length, 0);
  const m = nud.paydayCommand('6,5jt', { now: wibAt('2027-01-01', 14) });
  assert.match(m.content, /Pindahin Rp2\.500\.000/);
  assert.equal(m.components[0].components.length, 2);
  fin._updateLedger(payday); // sync recovers and brings the salary row
  assert.equal((await run(wibAt('2027-01-01', 18))).length, 0);
  assert.match((await run(wibAt('2027-01-02', 9)))[0].content, /belum liat Rp2\.500\.000/);
  assert.match(nud.paydayCommand(''), /contoh/);
  seed((l) => { dead(l); l.lastLiveSync.okAt = wibAt('2027-01-01', 10); }); // read this morning: no need to ask
  assert.equal((await run(wibAt('2027-01-01', 13))).length, 0);
});

test('a failed DM is sent again next time', async () => {
  seed(payday);
  await assert.rejects(nud.tick({ finance: fin, now: wibAt('2027-01-01', 10), send: async () => { throw new Error('discord down'); } }));
  assert.equal((await run(wibAt('2027-01-01', 10))).length, 1);
});

test('no goal set: only big payments and dead sync work', async () => {
  seed((l) => { payday(l); delete l.goal; l.txs.push(mail('a', wibAt('2027-01-04', 8), 400_000, 'TOKO A', 'Belanja')); });
  assert.equal((await run(wibAt('2027-01-04', 9))).length, 1);
  assert.match(nud.command(''), /belum diisi/);
});

test('parseRupiah', () => {
  for (const [raw, n] of [['500rb', 5e5], ['1,5jt', 1.5e6], ['1.5 juta', 1.5e6], ['Rp 2.500.000', 2.5e6], ['250000', 250000], ['1.500rb', 1.5e6], ['abc', null], ['0', null], ['-5rb', null]]) assert.equal(nud.parseRupiah(raw), n, raw);
});

test('liveView: transfer + fee lines match one email; refunded card payments vanish and free the email', () => {
  seed((l) => {
    l.txs.push(mail('kos', wibAt('2027-01-05', 12), 702_500, 'IBU KOS', 'Kos'), mail('real', wibAt('2027-01-06', 12), 10_000, 'ALICE CONTOH', 'Transfer'));
    l.live.rows.push(
      live('2027-01-05', 'out', 700_000, 'TRANSFER KE 002 IBU KOS MyBCA'), live('2027-01-05', 'out', 2_500, 'BIAYA TXN KE 002 IBU KOS MyBCA'),
      live('2027-01-06', 'out', 10_000, 'TRN MASTERCARD DBT SHOPX *TES 1111222233334444/Y', { party: 'DB INTERCHANGE' }),
      live('2027-01-07', 'in', 10_000, 'TRN MASTERCARD DBT SHOPX *TES 1111222233334444/Y', { party: 'KR INTERCHANGE' }),
      live('2027-01-06', 'out', 10_000, 'TRSF E-BANKING DB ALICE CONTOH', { party: 'ALICE CONTOH' }),
      live('2027-01-06', 'out', 500_000, 'TRN MASTERCARD DBT CLOUDY123 1111222233334444/Y', { party: 'DB INTERCHANGE' }),
      live('2027-01-14', 'in', 500_000, 'KOR TRN MASTERCARD CLOUDY123 01/12', { party: 'KOR TRN MASTERCARD CLOUDY Q' }),
      live('2027-01-06', 'out', 500_000, 'TRN MASTERCARD DBT OTHERSHOP 1111222233334444/Y', { party: 'DB INTERCHANGE' }),
    );
  });
  const v = fin.liveView();
  assert.deepEqual(v.map((r) => r.dupEmail || (r.refunded ? 'refunded' : null)), ['kos', 'kos', 'refunded', 'refunded', 'real', 'refunded', 'refunded', null]);
  assert.deepEqual(fin.spendRows().map((r) => r.amount).sort((a, b) => a - b), [10_000, 500_000, 702_500]);
  assert.equal(fin.webData().live.filter((r) => r.dir === 'in').length, 0);
});
