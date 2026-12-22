const fs = require('fs'), os = require('os'), path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'siggy-proof-test-'));
process.env.DATA_DIR = dir;
process.env.INVOICE_DB_PATH = path.join(dir, 'invoices.json');
process.env.CONFIRM_STORE_PATH = path.join(dir, 'confirm-tokens.json');
delete process.env.BCA_OWNER_ID;
const { test } = require('node:test');
const assert = require('node:assert/strict');
const lib = require('../lib/proof-amount.cjs');
const { parseAmounts, compare, toRupiah, download } = lib;

const BCA = 'Source of Fund 074 - OF - **55\nSource Currency IDR - Indonesian Rupiah\nTransfer Amount IDR 16,000.00\nRemarks.\nReference No. 952712026121819565471\n4TRF1905742839';

test('amount formats', () => {
  for (const [s, n] of [['16,000.00', 16000], ['16.000,00', 16000], ['16.000', 16000], ['16000', 16000], ['1.250.000', 1250000], ['0', null], ['00', null]]) assert.equal(toRupiah(s), n, s);
});
test('BCA receipt: only the transfer amount, not account or reference numbers', () => assert.deepEqual(parseAmounts(BCA), [16000]));
test('fees and balances are not the transfer, on the same line or the one above', () => {
  assert.deepEqual(parseAmounts('Nominal Transfer Rp 54.000,00\nBiaya Admin Rp 2.500,00\nTotal Transaksi Rp 56.500,00'), [54000, 56500]);
  assert.deepEqual(parseAmounts('Rp16.000\nBiaya Admin\nRp 2.500\nSaldo\nRp 900.000'), [16000]);
  assert.deepEqual(parseAmounts('Jumlah 16.000\n22.12.2026'), [16000]);
});
test('compare', () => {
  assert.equal(compare([[16000]], 54000).status, 'mismatch');
  assert.equal(compare([[16000]], 54000).proofTotal, 16000);
  assert.equal(compare([[16000]], 16000).status, 'match');
  assert.equal(compare([[54000, 56500]], 54000).status, 'match');
  assert.equal(compare([[16000], [38000]], 54000).status, 'match');
  assert.equal(compare([[]], 54000).status, 'unknown');
  assert.equal(compare([[16000], []], 54000).status, 'mismatch'); // an unreadable extra image is no way around it
});
test('same screenshot twice counts once', async () => {
  const deps = { download: async () => Buffer.from('same'), ocr: async () => 'Rp 16.000' };
  assert.equal((await lib.checkProof([{ id: 'd1' }, { id: 'd2' }], 32000, deps)).status, 'mismatch');
});
test('only Discord-hosted, normal-sized, real images are read', async () => {
  const ok = { url: 'https://cdn.discordapp.com/a/b.png', width: 10, height: 10, size: 10 };
  const never = async () => { throw new Error('fetched'); };
  for (const url of ['http://cdn.discordapp.com/a', 'https://cdn.discordapp.com.evil.test/a', 'https://127.0.0.1/a', 'file:///etc/passwd', 'https://evil.test/?cdn.discordapp.com'])
    await assert.rejects(download({ ...ok, url }, never), /not a Discord file/, url);
  await assert.rejects(download({ ...ok, width: 90000, height: 90000 }, never), /unusable/);
  await assert.rejects(download({ ...ok, width: null }, never), /unusable/);
  await assert.rejects(download(ok, async () => new Response('<svg/>'.repeat(9))), /not a readable image/);
});

// ---- the real click path: 3 bills, one 16k proof ----
let text = BCA;
const real = lib.checkProof;
require.cache[require.resolve('../lib/proof-amount.cjs')].exports = {
  ...lib, checkProof: (a, t) => real(a, t, { download: async (x) => Buffer.from(x.id), ocr: async () => text }),
};
const inv = require('../utils/invoice-db.cjs');
const pay = require('../commands/payment.cjs');
const OWNER = '200000000000000001', PAYER = '200000000000000002';
let n = 0;

function setup(amounts) {
  const db = inv.readDB();
  db.invoices = {};
  amounts.forEach((amount, i) => {
    db.invoices[`inv${i}`] = { id: `inv${i}`, guildId: 'g', channelId: 'c', messageId: null, creator: { id: OWNER, username: 'owner' }, title: `Bill ${i}`, date: '2026-12-18', createdAt: '2026-12-18T00:00:00Z', participants: [{ userId: PAYER, username: 'Payer', amount, paid: false }] };
  });
  fs.writeFileSync(path.join(dir, 'invoices.json'), JSON.stringify(db));
  const client = {
    users: { fetch: async (id) => ({ id, username: 'payer', send: async () => ({}) }) },
    channels: { fetch: async () => ({ messages: { fetch: async () => { throw new Error('none'); } }, send: async () => ({ id: 'm' }) }) },
  };
  const message = { content: '📸 Bukti', attachments: new Map([['a', { id: `att${n++}` }]]), components: [] };
  const click = (extra) => {
    const it = {
      user: { id: OWNER, username: 'owner' }, client, message, guild: null, deferred: false,
      deferUpdate: async () => { it.deferred = true; },
      reply: async (p) => { throw new Error('unexpected reply: ' + p.content); },
      update: async (p) => it.editReply(p),
      editReply: async (p) => {
        message.content = p.content;
        message.components = p.components.map((c) => (c.toJSON ? c.toJSON() : c))
          .map((r) => ({ ...r, components: r.components.map((c) => ({ ...c, customId: c.custom_id ?? c.customId })) }));
      },
      ...extra,
    };
    return it;
  };
  const button = (re) => message.components.flatMap((r) => r.components).find((c) => re.test(c.customId));
  const paid = () => Object.values(inv.readDB().invoices).map((i) => i.participants[0].paid);
  const pick = (ids) => pay.handleProofBillsSelect(click({ customId: `proof_bills|${PAYER}|${OWNER}`, values: ids.map((i) => `${i}#0`) }));
  const press = (re, opt, action = 'confirm') => pay.handlePaymentConfirm(click({ customId: button(re).customId }), action, opt);
  return { message, button, paid, pick, press };
}

test('Tegar case: 54k picked on a 16k proof settles nothing, then the right pick goes through', async () => {
  text = BCA;
  const s = setup([16000, 20000, 18000]);
  await s.pick(['inv0', 'inv1', 'inv2']);
  assert.match(s.message.content, /Nominalnya beda.*16\.000.*54\.000.*kurang Rp 38\.000/s);
  await s.press(/^payment_confirm/);
  assert.deepEqual(s.paid(), [false, false, false]);
  assert.match(s.message.content, /Belum ada yang dilunasin/);
  assert.equal(s.message.content.match(/Nominalnya beda/g).length, 1);
  assert.ok(s.button(/^proof_bills/) && s.button(/^payment_force/));
  await s.pick(['inv0']);
  assert.match(s.message.content, /cocok/);
  assert.ok(!s.button(/^payment_force/));
  await s.press(/^payment_confirm/);
  assert.deepEqual(s.paid(), [true, false, false]);
});
test('the red button settles a real mismatch', async () => {
  text = BCA;
  const s = setup([16000, 20000]);
  await s.pick(['inv0', 'inv1']);
  await s.press(/^payment_confirm/);
  await s.press(/^payment_force/, { force: true });
  assert.deepEqual(s.paid(), [true, true]);
});
test('an unreadable proof says so and still confirms', async () => {
  text = 'kek keong';
  const s = setup([16000]);
  await s.pick(['inv0']);
  assert.match(s.message.content, /gak kebaca/);
  await s.press(/^payment_confirm/);
  assert.deepEqual(s.paid(), [true]);
});
test('/bayar claim (no bill picker) is held too, and can be rejected', async () => {
  text = BCA;
  const s = setup([20000]);
  pay.__confirmStore.set('tok1', { invoiceId: 'inv0', indices: [0], items: null, participantUserId: PAYER, participantName: 'Payer', amount: 20000, payerId: PAYER, timestamp: Date.now() });
  s.message.components = [{ components: [{ customId: 'payment_confirm|tok1' }] }];
  await s.press(/^payment_confirm/);
  assert.deepEqual(s.paid(), [false]);
  assert.ok(s.button(/^payment_force\|tok1/));
  await s.press(/^payment_reject\|tok1/, undefined, 'reject');
  assert.deepEqual(s.paid(), [false]);
  assert.equal(pay.__confirmStore.get('tok1'), undefined);
});
