// Deposits end to end with fake Discord and real files in a temp dir. All people and amounts are made up.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'siggy-deposit-'));
process.env.INVOICE_DB_PATH = path.join(dir, 'invoices.json');
process.env.GIF_COLLECTION_DB_PATH = path.join(dir, 'gif.json');
process.env.NITIP_DB_PATH = path.join(dir, 'nitip.json');
require('./helpers.cjs').setupLedgerEnv();

const { Collection } = require('discord.js');
const db = require('../utils/invoice-db.cjs');
const D = require('../utils/deposit-db.cjs');
const cmd = require('../commands/deposit.cjs');
const simple = require('../commands/invoice-simple.cjs');
const { noticeText, cancelledText } = require('../utils/invoice-dm.cjs');

const OWNER = { id: '100000000000000001', username: 'owner' };
const ANI = { id: '100000000000000002', username: 'ani' };
const BUDI = { id: '100000000000000003', username: 'budi' };

let dms; let edits; let n = 0;
const channel = (cid) => ({
  id: cid,
  send: async (p) => { const id = `9${++n}`; edits.set(id, p); return { id, channelId: cid }; },
  messages: { edit: async (id, p) => { edits.set(id, p); }, fetch: async (id) => ({ id, edit: async (p) => edits.set(id, p), delete: async () => edits.delete(id) }) },
});
const channels = { fetch: async (cid) => channel(cid) };
const users = { fetch: async (id) => ({ id, bot: false, send: async (p) => { dms.push([id, p.content]); return { id: `8${++n}`, channelId: `dm${id}` }; } }) };
const client = { channels, users };
const guild = { id: '1', client, channels, members: { cache: new Collection(), fetch: async () => new Collection() } };
const settle = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => { for (const f of ['invoices.json', 'gif.json']) fs.rmSync(path.join(dir, f), { force: true }); dms = []; edits = new Map(); });

const bill = async (people, creator = OWNER, title = 'Makan') => {
  const r = await simple.createAndPostInvoice({ guild, channelId: '55', creator, title, date: '2026-12-28', participants: people });
  await settle();
  return r;
};
const row = (u, amount) => ({ userId: u.id, username: u.username, amount });
const bal = (owner, name) => D.summary(owner.id, owner.username).held.find((a) => a.name === name)?.balance;
const flat = (p) => JSON.stringify([p.content, (p.embeds || []).map((e) => e.toJSON()), (p.components || []).map((c) => c.toJSON())]);

async function act(user, customId, { fields, values, fromMessage = true } = {}) {
  const out = { modal: null, reply: null, update: null, edit: null };
  await cmd.handleDepositInteraction({
    customId, values, user, client, guild, member: { displayName: user.username }, isFromMessage: () => fromMessage,
    fields: fields && { fields: new Map(Object.entries(fields)), getTextInputValue: (k) => fields[k] ?? '', getStringSelectValues: (k) => fields[k] },
    showModal: async (m) => { out.modal = m.toJSON(); }, reply: async (p) => { flat(p); out.reply = p; }, update: async (p) => { flat(p); out.update = p; },
    deferUpdate: async () => {}, editReply: async (p) => { flat(p); out.edit = p; },
  });
  return out;
}

test('a new bill is paid from the deposit, the DM says what is left, others still owe', async () => {
  D.addEntry(OWNER.id, { userId: ANI.id, name: 'ani' }, 100000);
  const { invoice, deposits } = await bill([row(ANI, 15000), row(BUDI, 13000), row(OWNER, 9000)]);
  const saved = db.getInvoice(invoice.id);
  assert.deepEqual(saved.participants.map((p) => !!p.paid), [true, false, false]);
  assert.equal(bal(OWNER, 'ani'), 85000);
  assert.match(cmd.depositLines(deposits), /ani kepotong Rp 15\.000 dari deposit, sisa Rp 85\.000/);
  assert.match(flat(edits.get(saved.messageId)), /✅ deposit/);
  const to = Object.fromEntries(dms);
  assert.match(to[ANI.id], /^✅ \*\*Lunas, dipotong dari deposit!\*\*[^]*Sisa deposit: Rp 85\.000[^]*Gak perlu transfer lagi/);
  assert.doesNotMatch(to[ANI.id], /Silakan lunasi/);
  assert.match(to[BUDI.id], /^🧾 \*\*Invoice Baru!\*\*[^]*Silakan lunasi/);
  // Whoever made it is not asked to pay themself.
  assert.match(to[OWNER.id], /^🧾 \*\*Invoice kamu udah jadi!\*\*[^]*Total: Rp 37\.000, 3 orang[^]*Bagian kamu sendiri: Rp 9\.000[^]*belum bayar: 1 orang, Rp 13\.000/);
  assert.doesNotMatch(to[OWNER.id], /Silakan lunasi/);
});

test('not enough balance: it pays its part and only the rest is asked, everywhere', async () => {
  D.addEntry(OWNER.id, { userId: ANI.id, name: 'ani' }, 16000);
  const { invoice, deposits } = await bill([row(ANI, 17000), row(BUDI, 5000)]);
  const saved = db.getInvoice(invoice.id);
  // What is still open keeps its place, so whatever looks a person up finds that one first.
  assert.deepEqual(saved.participants.map((p) => [p.username, p.amount, p.paid]), [['ani', 1000, false], ['budi', 5000, false], ['ani', 16000, true]]);
  assert.equal(saved.totalAmount, 22000);
  assert.equal(bal(OWNER, 'ani'), 0);
  assert.match(cmd.depositLines(deposits), /ani kepotong Rp 16\.000 dari deposit, kurangnya \*\*Rp 1\.000\*\* ketagih/);
  assert.match(flat(edits.get(saved.messageId)), /2 orang[^]*Sisa Rp 6\.000/);
  const mine = dms.filter(([id]) => id === ANI.id);
  assert.equal(mine.length, 1);
  assert.match(mine[0][1], /Invoice Baru[^]*Tinggal bayar: \*\*Rp 1\.000\*\*[^]*Totalnya Rp 17\.000, yang Rp 16\.000 udah kepotong[^]*Silakan lunasi/);
  assert.match(cancelledText(mine[0][1]), /Dihapus[^]*balik lagi ke deposit[^]*gak perlu dibayar/);
  assert.equal(db.getUserDebts(ANI.id)[0].amount, 1000);
  db.deleteInvoice(invoice.id);
  assert.equal(bal(OWNER, 'ani'), 16000);
});

test('a split row that goes to someone else goes there whole, and the deposit comes back', async () => {
  D.addEntry(OWNER.id, { userId: ANI.id, name: 'ani' }, 16000);
  const { invoice } = await bill([row(ANI, 17000)]);
  const r = db.editParticipant(invoice.id, 0, { username: 'citra', amount: 1000 });
  assert.deepEqual(r.rows, [0, 1]);
  assert.deepEqual(db.getInvoice(invoice.id).participants.map((p) => [p.username, p.amount, p.paid]), [['citra', 1000, false], ['citra', 16000, false]]);
  assert.equal(bal(OWNER, 'ani'), 16000);
  // Two open rows of one person are one choice when marking paid.
  let said;
  await simple.handleInvoiceButton({ customId: `invoice_pay_${invoice.id}`, user: OWNER, client, guild, guildId: '1', reply: async (p) => { said = p; } }, 'pay');
  assert.deepEqual(said.components[0].toJSON().components[0].options.map((o) => o.label), ['citra - Rp 17.000']);
});

test('the owner covers the rest: this bill is paid, the next one asks for it', async () => {
  D.addEntry(OWNER.id, { userId: ANI.id, name: 'ani' }, 16000);
  const { invoice } = await bill([row(ANI, 17000)]);
  assert.equal(D.coverRest(BUDI.id, invoice.id, 0, 1000), null);
  assert.equal(D.coverRest(OWNER.id, invoice.id, 0, 900), null);
  assert.equal(D.coverRest(OWNER.id, invoice.id, 0, 1000).amount, 1000);
  assert.equal(D.coverRest(OWNER.id, invoice.id, 0, 1000), null);
  assert.ok(db.getInvoice(invoice.id).participants.every((p) => p.paid));
  assert.equal(bal(OWNER, 'ani'), -1000);
  assert.equal(D.movedBetween(db.readDB(), OWNER.id, 0, Date.now() + 1), 16000);
  const acc = D.summary(OWNER.id, 'owner').held[0];
  assert.match(flat(cmd.accountPanel(OWNER, acc.id)), /Masih kurang \*\*Rp 1\.000\*\*[^]*tagihan berikutnya/);

  dms = [];
  const next = await bill([row(ANI, 15000), row(BUDI, 5000)], OWNER, 'Besok');
  const saved = db.getInvoice(next.invoice.id);
  assert.deepEqual(saved.participants.map((p) => [p.amount, p.paid]), [[16000, false], [5000, false]]);
  assert.equal(saved.totalAmount, 21000);
  assert.match(saved.participants[0].notes, /kurangan sebelumnya 1\.000/);
  assert.match(flat(edits.get(saved.messageId)), /ani\*\* · Rp 16\.000[^]*kurangan sebelumnya 1\.000[^]*Rp 21\.000/);
  assert.match(cmd.depositLines(next.deposits), /ani ketagih Rp 16\.000, udah termasuk kurangan sebelumnya Rp 1\.000/);
  const dm = Object.fromEntries(dms)[ANI.id];
  assert.match(dm, /Jumlah: Rp 16\.000\n➕ Udah termasuk kurangan kamu sebelumnya: Rp 1\.000[^]*Silakan lunasi/);
  assert.doesNotMatch(dm, /gak cukup/);
  assert.equal(bal(OWNER, 'ani'), 0);
  assert.match(flat(cmd.accountPanel(OWNER, acc.id)), /\+Rp 1\.000 · kurangan ditagih di Besok/);
  // Asked for once, and back on them when that bill goes.
  const third = await bill([row(ANI, 7000)]);
  assert.equal(db.getInvoice(third.invoice.id).participants[0].amount, 7000);
  db.deleteInvoice(next.invoice.id);
  assert.equal(bal(OWNER, 'ani'), -1000);
  assert.match(cancelledText(dm), /pindah ke tagihan kamu berikutnya: Rp 1\.000/);
});

/** ani owes the owner 1.000 from a bill that was covered. */
const owing = async () => {
  D.addEntry(OWNER.id, { userId: ANI.id, name: 'ani' }, 16000);
  const { invoice } = await bill([row(ANI, 17000)]);
  D.coverRest(OWNER.id, invoice.id, 0, 1000);
  dms = [];
};

test('a deposit makes up for what was covered first, then pays bills', async () => {
  await owing();
  const acc = D.summary(OWNER.id, 'owner').held[0];
  await act(OWNER, `dep|addform|${acc.id}`, { fields: { amount: '20k' } });
  assert.match(dms.at(-1)[1], /nambah Rp 20\.000, kepotong kurangan sebelumnya Rp 1\.000, saldonya sekarang \*\*Rp 19\.000/);
  const { invoice } = await bill([row(ANI, 15000)]);
  assert.deepEqual(db.getInvoice(invoice.id).participants.map((p) => [p.amount, p.paid]), [[15000, true]]);
  assert.equal(bal(OWNER, 'ani'), 4000);
});

test('what was owed also lands on people added later, never on somebody else', async () => {
  await owing();
  const { invoice } = await bill([row(BUDI, 5000)]);
  await simple.handleAddPeopleSubmit({
    customId: `add_people_modal_${invoice.id}`, user: OWNER, client, guild, deferReply: async () => {}, editReply: async () => {},
    fields: { getTextInputValue: (k) => ({ user_mentions: `<@${ANI.id}>`, amount: '7k', notes: 'es teh' })[k] },
  });
  assert.deepEqual(db.getInvoice(invoice.id).participants.map((p) => [p.amount, p.notes]), [[5000, undefined], [8000, 'es teh + kurangan sebelumnya 1.000']]);
  // The row turns out to be citra's: ani's 1.000 stays ani's.
  db.editParticipant(invoice.id, 1, { username: 'citra', amount: 8000 });
  const inv = db.getInvoice(invoice.id);
  assert.deepEqual([inv.participants[1].amount, inv.participants[1].notes, inv.totalAmount], [7000, 'es teh', 12000]);
  assert.equal(bal(OWNER, 'ani'), -1000);
  const other = await bill([row(ANI, 9000)], BUDI); // somebody else's bill
  assert.equal(db.getInvoice(other.invoice.id).participants[0].amount, 9000);
});

test('money that never came: only bills paid with it open again', async () => {
  D.addEntry(OWNER.id, { userId: ANI.id, name: 'ani' }, 16000, Date.now(), ['img:a']);
  const a = await bill([row(ANI, 17000)]);
  D.addEntry(OWNER.id, { userId: ANI.id, name: 'ani' }, 10000, Date.now(), ['img:b']);
  const b = await bill([row(ANI, 10000)]);
  D.coverRest(OWNER.id, a.invoice.id, 0, 1000); // the last thing that happened, and not img:b's doing
  assert.equal(bal(OWNER, 'ani'), -1000);
  const r = D.dropEntry(OWNER.id, 'img:b');
  assert.deepEqual(r.reopened.map((x) => x.amount), [10000]);
  assert.equal(r.balance, -1000);
  assert.equal(db.getInvoice(b.invoice.id).participants[0].paid, false);
  assert.ok(db.getInvoice(a.invoice.id).participants.every((p) => p.paid));
});

test('two rows on one bill never take more than the balance', async () => {
  D.addEntry(OWNER.id, { userId: ANI.id, name: 'ani' }, 20000);
  const { invoice } = await bill([row(ANI, 15000), row(ANI, 15000)]);
  assert.deepEqual(db.getInvoice(invoice.id).participants.map((p) => [p.amount, p.paid]), [[15000, true], [10000, false], [5000, true]]);
  assert.equal(bal(OWNER, 'ani'), 0);
});

test('a deposit only pays bills of the one who holds it', async () => {
  D.addEntry(OWNER.id, { userId: ANI.id, name: 'ani' }, 100000);
  const { invoice } = await bill([row(ANI, 15000)], BUDI);
  assert.equal(db.getInvoice(invoice.id).participants[0].paid, false);
  assert.equal(bal(OWNER, 'ani'), 100000);
});

test('deleting the bill, or unticking the row, gives the money back; ticking again does not take it', async () => {
  D.addEntry(OWNER.id, { userId: ANI.id, name: 'ani' }, 100000);
  const a = await bill([row(ANI, 15000)]);
  const b = await bill([row(ANI, 20000)]);
  assert.equal(bal(OWNER, 'ani'), 65000);
  db.deleteInvoice(a.invoice.id);
  assert.equal(bal(OWNER, 'ani'), 80000);
  db.markParticipantPaidByIndex(b.invoice.id, 0, false);
  assert.equal(bal(OWNER, 'ani'), 100000);
  db.markParticipantPaidByIndex(b.invoice.id, 0, true); // paid by transfer this time
  assert.equal(bal(OWNER, 'ani'), 100000);
  const inv = { title: 'x', date: 'd', creator: OWNER, participants: [row(ANI, 1000), row(OWNER, 500)] };
  const gone = (r, dep) => cancelledText(noticeText(inv, r, dep));
  assert.match(gone(row(ANI, 1000), { paid: true, balance: 5 }), /^🗑️ \*\*Invoice Dihapus[^]*deposit kamu balik lagi/);
  assert.match(gone({ ...row(ANI, 1000), paid: true }), /^🗑️ \*\*Invoice Dihapus[^]*gak perlu dibayar/);
  assert.match(gone(row(ANI, 1000)), /^🗑️ \*\*Invoice Dihapus[^]*gak perlu dibayar/);
  assert.match(gone(row(OWNER, 500)), /^🗑️ \*\*Invoice Dihapus[^]*Udah kamu hapus/);
  // DMs sent before the kinds were split.
  assert.match(cancelledText('🧾 **Invoice Baru!**\n\n_Udah lunas, kepotong dari deposit kamu. Sisa saldo: Rp 0_'), /Dihapus[^]*balik lagi/);
});

test('fixing the amount moves the balance; a new name hands the bill to that person', async () => {
  D.addEntry(OWNER.id, { userId: ANI.id, name: 'ani' }, 100000);
  const { invoice } = await bill([row(ANI, 15000)]);
  db.editParticipant(invoice.id, 0, { username: 'ani', amount: 25000 });
  assert.equal(bal(OWNER, 'ani'), 75000);
  const r = db.editParticipant(invoice.id, 0, { username: 'budi', amount: 25000 });
  assert.equal(r.depositReturned, true);
  assert.equal(db.getInvoice(invoice.id).participants[0].paid, false);
  assert.equal(bal(OWNER, 'ani'), 100000);
});

test('the edit form reports the balance after an amount fix', async () => {
  D.addEntry(OWNER.id, { userId: ANI.id, name: 'ani' }, 20000);
  const { invoice } = await bill([row(ANI, 15000)]);
  let said;
  await simple.handleInvoiceEditSubmit({
    customId: `invoice_edit_modal|${invoice.id}|0`, user: OWNER, client, guild, deferReply: async () => {}, editReply: async (p) => { said = p.content; },
    fields: { getTextInputValue: (k) => ({ name: 'ani', amount: '25k' })[k] },
  });
  assert.match(said, /sisa -Rp 5\.000/);
});

test('people added later are charged too, earlier open rows are not touched', async () => {
  const { invoice } = await bill([row(ANI, 15000), row(BUDI, 5000)]);
  D.addEntry(OWNER.id, { userId: ANI.id, name: 'ani' }, 100000);
  let said;
  await simple.handleAddPeopleSubmit({
    customId: `add_people_modal_${invoice.id}`, user: OWNER, client, guild, deferReply: async () => {}, editReply: async (p) => { said = p.content; },
    fields: { getTextInputValue: (k) => ({ user_mentions: `<@${ANI.id}>`, amount: '7k', notes: '' })[k] },
  });
  assert.deepEqual(db.getInvoice(invoice.id).participants.map((p) => !!p.paid), [false, false, true]);
  assert.match(said, /kepotong Rp 7\.000/);
});

test('a person without Discord is matched by name, and by alias', async () => {
  D.addEntry(OWNER.id, { userId: null, name: 'Pak Joko' }, 50000);
  db.addNameAlias('Pak Joko', 'Joko');
  await bill([{ username: 'joko', amount: 10000 }, { username: 'Jokowi', amount: 10000 }]);
  assert.equal(bal(OWNER, 'Pak Joko'), 40000);
});

test('/deposit: fill in, see it, add, take out, with a DM each time', async () => {
  await bill([row(ANI, 5000)]);
  dms = [];
  const home = [];
  await cmd.handleDeposit({ user: OWNER, reply: async (p) => home.push(p) });
  assert.ok(home[0].ephemeral);
  assert.match(flat(home[0]), /Belum ada/);
  const form = (await act(OWNER, 'dep|new')).modal;
  assert.match(JSON.stringify(form), new RegExp(`u:${ANI.id}`));

  const r = await act(OWNER, 'dep|newform', { fields: { person: [`u:${ANI.id}`], name: '', amount: '100k' } });
  assert.match(flat(r.update), /Rp 100\.000 masuk[^]*Tagihan lama yang belum dibayar: 1, total Rp 5\.000/);
  assert.match(dms[0][1], /nambah Rp 100\.000/);
  assert.match(flat(r.edit), /Rp 100\.000 masuk[^]*ani udah dikabarin lewat DM/);
  const [{ id }] = D.summary(OWNER.id, 'owner').held;
  assert.match(flat((await act(OWNER, 'dep|pick', { values: [id] })).update), /100\.000/);
  await act(OWNER, `dep|addform|${id}`, { fields: { amount: '50.000' } });
  assert.equal(bal(OWNER, 'ani'), 150000);
  assert.match((await act(OWNER, `dep|takeform|${id}`, { fields: { amount: '200k' } })).reply.content, /cuma Rp 150\.000/);
  await act(OWNER, `dep|takeform|${id}`, { fields: { amount: '150k' } });
  assert.equal(bal(OWNER, 'ani'), 0);
  assert.equal(D.summary(ANI.id, 'ani').mine.length, 1); // the depositor sees it as well
  dms = [];
  await bill([row(ANI, 5000)]);
  assert.doesNotMatch(dms[0][1], /Deposit/); // taken back in full: not mentioned any more
});

test('a DM that does not arrive is said on the panel, and the deposit stays saved', async () => {
  const { fetch } = users;
  users.fetch = async () => { throw new Error('Cannot send messages to this user'); };
  try {
    await bill([row(ANI, 5000)]);
    const r = await act(OWNER, 'dep|newform', { fields: { person: [`u:${ANI.id}`], name: '', amount: '10k' } });
    assert.match(flat(r.edit), /DM ke ani gak nyampe/);
    const [{ id }] = D.summary(OWNER.id, 'owner').held;
    assert.match(flat((await act(OWNER, `dep|old|${id}`)).edit), /1 tagihan lama lunas[^]*gak nyampe/);
  } finally { users.fetch = fetch; }
  assert.equal(bal(OWNER, 'ani'), 5000);
  const noId = await act(OWNER, 'dep|newform', { fields: { name: 'Pak Joko', amount: '10k' } });
  assert.match(flat(noId.edit), /DM ke Pak Joko gak nyampe/);
});

test('bad input saves nothing', async () => {
  for (const fields of [{ name: 'x', amount: 'seratus' }, { name: '', amount: '10k' }, { person: [`n:x`], name: 'y', amount: '10k' }]) {
    assert.ok((await act(OWNER, 'dep|newform', { fields })).reply.ephemeral);
  }
  assert.equal(D.summary(OWNER.id, 'owner').held.length, 0);
});

test('only the holder can change an account', async () => {
  const { account } = D.addEntry(OWNER.id, { userId: ANI.id, name: 'ani' }, 100000);
  for (const a of ['add', 'take', 'addform', 'takeform', 'old']) {
    const r = await act(ANI, `dep|${a}|${account.id}`, { fields: { amount: '10k' } });
    assert.match(r.reply.content, /cuma yang megang/);
  }
  assert.doesNotMatch(flat((await act(ANI, 'dep|pick', { values: [account.id] })).update), /riwayat|Tambah/);
  assert.equal(bal(OWNER, 'ani'), 100000);
});

test('older bills are only paid when asked, oldest first, and their cards are redrawn', async () => {
  const a = await bill([row(ANI, 15000)], OWNER, 'Satu');
  await settle();
  const b = await bill([row(ANI, 15000)], OWNER, 'Dua');
  const { account } = D.addEntry(OWNER.id, { userId: ANI.id, name: 'ani' }, 20000);
  assert.equal(db.getInvoice(a.invoice.id).participants[0].paid, false);
  dms = [];
  const r = await act(OWNER, `dep|old|${account.id}`);
  assert.match(flat(r.edit), /1 tagihan lama lunas, kepotong Rp 15\.000/);
  assert.equal(db.getInvoice(a.invoice.id).participants[0].paid, true);
  assert.equal(db.getInvoice(b.invoice.id).participants[0].paid, false);
  assert.match(flat(edits.get(a.invoice.messageId)), /✅ deposit/);
  assert.match(dms[0][1], /Satu: Rp 15\.000[^]*Rp 5\.000/);
});

test('balance estimate counts the deposit when it came in, not again when a bill eats it', async () => {
  const fin = require('../lib/bca-finance.cjs');
  const now = Date.UTC(2026, 11, 28, 5);
  const ledger = { txs: [], incomes: [], statements: { '2026-11': { rows: [], summary: { closing: 1000000 } } } };
  const est = () => fin.estimateBalance(now, ledger).siggyIn;
  assert.equal(est(), 0);
  D.addEntry(OWNER.id, { userId: ANI.id, name: 'ani' }, 100000, Date.UTC(2026, 11, 20));
  assert.equal(est(), 100000);
  await bill([row(ANI, 15000)]);
  assert.equal(est(), 100000);
});

test('one person billed with and without their Discord id is listed once; the owner is not listed', async () => {
  await bill([{ userId: ANI.id, username: 'Ani', amount: 1000 }, row(OWNER, 1000)]);
  await bill([{ userId: 'unknown_1', username: 'ani', amount: 1000 }]);
  assert.deepEqual(D.knownPeople(OWNER.id), [{ userId: ANI.id, name: 'ani' }]);
  assert.equal(D.addEntry(OWNER.id, { userId: OWNER.id, name: 'owner' }, 1000).error, 'self');
});

test('other writers of the bills file keep the deposits', () => {
  D.addEntry(OWNER.id, { userId: ANI.id, name: 'ani' }, 100000);
  db.createInvoice('1', '55', OWNER, 'x', '2026-12-28');
  db.addNameAlias('a', 'b');
  assert.equal(bal(OWNER, 'ani'), 100000);
});
