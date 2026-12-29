// Money without a bill, offered as a deposit: from the bank card and from a transfer proof. All people and amounts are made up.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { setupLedgerEnv, resetLedger } = require('./helpers.cjs');

const dir = setupLedgerEnv();
process.env.INVOICE_DB_PATH = path.join(dir, 'invoices.json');
process.env.CONFIRM_STORE_PATH = path.join(dir, 'confirm.json');
process.env.GIF_COLLECTION_DB_PATH = path.join(dir, 'gif.json');

const texts = new Map();
const amounts = require('../lib/proof-amount.cjs');
const { inspectProof, checkProof } = amounts;
const fake = { download: async (a) => Buffer.from(a.same || a.id), ocr: async (b) => texts.get(String(b)) ?? '' };
amounts.inspectProof = (a) => inspectProof(a, fake);
amounts.checkProof = (a, t) => checkProof(a, t, fake);

const fin = require('../lib/bca-finance.cjs');
const notif = require('../lib/bca-notif.cjs');
const db = require('../utils/invoice-db.cjs');
const D = require('../utils/deposit-db.cjs');
const offers = require('../commands/deposit-offers.cjs');
const pay = require('../commands/payment.cjs');
const settle = require('../lib/proof-settle.cjs');
const { cardText } = require('../lib/money-card.cjs');

const OWNER = { id: process.env.BCA_OWNER_ID, username: 'owner' };
const OTHER = { id: '100000000000000009', username: 'citra' };
let seq = 0; let BUDI; let SITI; let sent; let now;
const client = {
  guilds: { cache: new Map() },
  users: { fetch: async (id) => ({ id, username: [OWNER, OTHER, BUDI, SITI].find((u) => u.id === id)?.username || `u${id}`, bot: false, createDM: async () => ({}), send: async (p) => { const m = { to: id, id: `m${++seq}`, ...p }; sent.push(m); return m; } }) },
};
const to = (u) => sent.filter((m) => m.to === u.id);
const day = (ms) => new Date(ms + 7 * 3600e3).toISOString().slice(0, 10);

beforeEach(() => {
  resetLedger(); fs.rmSync(process.env.INVOICE_DB_PATH, { force: true });
  sent = []; texts.clear(); now = Date.now();
  BUDI = { id: `2000000000000${10000 + ++seq}`, username: 'budi' }; // a fresh payer: some limits are per person
  SITI = { id: `2100000000000${10000 + ++seq}`, username: 'siti' };
});

/** [creator, person, amount, paid] */
function bills(...list) {
  const data = db.readDB();
  data.invoices = {}; data.nameAliases = {};
  list.forEach(([creator, u, amount, paid], i) => {
    data.invoices[`inv${i}`] = { id: `inv${i}`, guildId: 'g', channelId: 'c', messageId: 'x', creator, title: `Makan ${i}`, date: day(now), createdAt: now - 1000 + i, participants: [{ userId: u.id, username: u.username, amount, paid: !!paid }] };
  });
  fs.writeFileSync(process.env.INVOICE_DB_PATH, JSON.stringify(data));
}
function credit(amount, party, over = {}) {
  const at = over.at || now;
  const n = { id: `ntf:${++seq}`, at, day: day(at), dir: 'in', amount, party, named: true, desc: null, label: 'Notif myBCA', pending: false, hash: `h${seq}`, ...over };
  fin._updateLedger((l) => { fin.addNotif(l, n); });
  return n;
}
const card = (n) => notif.incomingCard(fin, n, n.at);
const json = (p) => (p.components || []).map((c) => (c.toJSON ? c.toJSON() : c));
const buttons = (p) => json(p).flatMap((c) => (c.type === 17 ? c.components.flatMap((r) => r.components || []) : c.components)).filter((c) => c?.custom_id);
const offered = (p) => buttons(p).find((b) => b.custom_id.startsWith('din|card|'))?.custom_id;
const balance = (u, owner = OWNER) => { const a = D.summary(owner.id, owner.username).held.find((x) => x.userId === u.id); return a?.balance; };

async function act(user, customId, { fields, values, message = {} } = {}) {
  const out = {};
  const check = (p) => { json(p); return p; };
  await offers.handleOffer({
    customId, user, client, values, message, isModalSubmit: () => !!fields, isFromMessage: () => true,
    fields: fields && { fields: new Map(Object.entries(fields)), getTextInputValue: (k) => fields[k] ?? '', getStringSelectValues: (k) => fields[k] || [] },
    showModal: async (m) => { out.modal = m.toJSON(); }, reply: async (p) => { out.reply = check(p); }, update: async (p) => { out.update = check(p); },
    deferUpdate: async () => {}, editReply: async (p) => { out.edit = check(p); }, followUp: async (p) => { out.follow = p; },
  });
  return out;
}
const picked = (modal) => modal.components.map((l) => l.component).find((c) => c.options)?.options.filter((o) => o.default).map((o) => o.label);

test('no bill fits: the card offers it, the sender is already selected, one tap saves it and tells them', async () => {
  bills([OWNER, BUDI, 20000, true], [OWNER, SITI, 9000, false]);
  const n = credit(50000, 'BUDI SANTOSO');
  const c = card(n);
  assert.match(cardText(c), /Dari \*\*budi\*\*, gak ada tagihan yang belum dibayar\. Mau dijadiin deposit\?/);
  const { modal } = await act(OWNER, offered(c));
  assert.deepEqual(picked(modal), ['budi']);
  assert.match(modal.title, /50\.000/);
  const done = await act(OWNER, modal.custom_id, { fields: { person: [`u:${BUDI.id}`], name: '' } });
  assert.equal(balance(BUDI), 50000);
  assert.match(cardText(done.update), /Masuk deposit \*\*budi\*\*, saldonya \*\*Rp50\.000/);
  assert.equal(offered(done.update), undefined);
  assert.match(cardText(done.edit), /dikabarin lewat DM/);
  assert.match(to(BUDI)[0].content, /Deposit masuk[^]*Rp 50\.000/);
  // Pressed again, on this card or on another device.
  const again = await act(OWNER, modal.custom_id, { fields: { person: [`u:${BUDI.id}`], name: '' } });
  assert.match(cardText(again.update), /Masuk deposit/);
  assert.equal(balance(BUDI), 50000);
  assert.equal(to(BUDI).length, 1);
});

test('a name typed by hand wins over the selected one', async () => {
  bills([OWNER, BUDI, 20000, true]);
  const n = credit(50000, 'BUDI SANTOSO');
  await act(OWNER, `din|card|${n.id}`, { fields: { person: [`u:${BUDI.id}`], name: 'Tono' } });
  assert.deepEqual(D.summary(OWNER.id, 'owner').held.map((a) => [a.name, a.balance]), [['Tono', 50000]]);
});

test('a bill of that person: no offer, also when the bank cut the name short', () => {
  bills([OWNER, BUDI, 16000, false]);
  for (const [party, word] of [['BUDI SANTOSO', 'Kayaknya'], ['BUDIAN TOSO', 'Mungkin']]) {
    const c = card(credit(16000, party));
    assert.match(cardText(c), new RegExp(`${word} bayaran tagihan \\*\\*Budi\\*\\*`));
    assert.equal(offered(c), undefined);
  }
});

test('an unreadable name with a bill of the same amount: the bill is named, the choice stays', () => {
  bills([OWNER, BUDI, 16000, false]);
  const c = card(credit(16000, 'DI NTOSO'));
  assert.match(cardText(c), /Nominalnya sama kayak tagihan \*\*budi\*\*/);
  assert.ok(offered(c));
});

test('a half-read name is a guess, not somebody else\'s bill; nobody known at all still gets the offer', () => {
  bills([OWNER, BUDI, 20000, true], [OWNER, SITI, 16000, false]);
  assert.match(cardText(card(credit(16000, 'BUDIAN TOSO'))), /Kayaknya dari \*\*budi\*\*, gak ada tagihan/);
  assert.match(cardText(card(credit(33000, 'XX YY'))), /Gak cocok ke tagihan mana pun\. Mau dijadiin deposit\?/);
  assert.equal(offered(card(credit(23324, 'Pengirim gak kebaca', { named: false, desc: 'bunga' }))), undefined);
});

test('they owe another amount: the card says so', () => {
  bills([OWNER, BUDI, 16000, false]);
  assert.match(cardText(card(credit(50000, 'BUDI SANTOSO'))), /Dari \*\*budi\*\*, tagihannya masih Rp16\.000 tapi nominalnya beda/);
});

test('already paid by proof, before or after the card: no deposit, and the second transfer is still free', async () => {
  bills([OWNER, BUDI, 16000, true]);
  const n = credit(16000, 'XX YY');
  const press = offered(card(n));
  assert.ok(press);
  fin._updateLedger((l) => { l.proofs = { p: { id: 'p', at: now + 1000, status: 'open', amount: 16000, names: ['budi'], items: [{}] } }; });
  const out = await act(OWNER, press);
  assert.match(cardText(out.update), /bayaran \*\*budi\*\* yang udah lunas dari bukti/);
  assert.equal(out.modal, undefined);
  assert.ok(offered(card(credit(16000, 'ZZ WW', { at: now + 60e3 }))));
});

test('put into /deposit by hand first: the card does not offer it again', () => {
  bills([OWNER, BUDI, 20000, true]);
  D.addEntry(OWNER.id, { userId: BUDI.id, name: 'budi' }, 25000);
  const c = card(credit(25000, 'BUDI SANTOSO'));
  assert.match(cardText(c), /udah dicatet ke deposit \*\*budi\*\*/);
  assert.equal(offered(c), undefined);
});

test('salary and routine income are not offered; strangers cannot press', async () => {
  fin._updateLedger((l) => { l.incomes = [{ payer: 'PT CONTOH JAYA', amount: 700000, day: 30 }]; });
  for (const n of [credit(700000, 'XX YY'), credit(650000, 'CONTOH JAYA'), credit(8000000, 'ZZ WW')]) assert.equal(offered(card(n)), undefined);
  const n = credit(50000, 'BUDI SANTOSO');
  assert.match((await act(BUDI, `din|card|${n.id}`)).reply.content, /pemilik rekening/);
  assert.match((await act(OWNER, 'din|card|ntf:gone')).reply.content, /udah gak ada/);
});

test('the statement cannot settle a bill with money that is in a deposit, and the balance counts it once', async () => {
  bills([OWNER, BUDI, 20000, true]);
  fin._updateLedger((l) => { l.live = { rows: [], balance: { amount: 500000, at: now - 3600e3 } }; });
  const n = credit(50000, 'BUDI SANTOSO');
  assert.equal(fin.estimateBalance(now).estimate, 550000);
  await act(OWNER, `din|card|${n.id}`, { fields: { person: [`u:${BUDI.id}`], name: '' } });
  assert.equal(fin.estimateBalance(now).estimate, 550000);
  const dmy = day(now).split('-').reverse().join('/');
  const statement = { status: 'ok', start: day(now - 5 * 86400e3), end: day(now), statement: { transactions: [{ date: dmy, type: 'C', amount: '50000', name: 'BUDI SANTOSO' }] } };
  for (let i = 0; i < 2; i++) { // the link survives the next sync
    assert.equal(fin.ingestLiveStatement(statement, { nowMs: now + (i + 1) * 3600e3 }).error, undefined);
    assert.equal(fin.liveView().length, 1);
    assert.equal(settle.freeCredits(fin, fin.loadLedger()).length, 0);
  }
});

const receipt = (amount) => `Transfer berhasil\nRp ${amount.toLocaleString('id-ID')}\n${day(now).split('-').reverse().join('/')}`;
async function sendProof(user, text, { same, stickerOnly } = {}) {
  const replies = [];
  const a = { id: `att${++seq}`, same, url: 'https://cdn.discordapp.com/a.png', contentType: 'image/png' };
  texts.set(same || a.id, text);
  await pay.handlePaymentProofDM({ author: user, client, attachments: new Map(stickerOnly ? [] : [[a.id, a]]), stickers: new Map(stickerOnly ? [['s', { url: 'https://cdn.discordapp.com/s.png' }]] : []), reply: async (p) => { json(p); replies.push(typeof p === 'string' ? { content: p } : p); } }, client);
  return { reply: replies[0], image: a };
}

test('a proof from someone who owes nothing: they choose, the holder takes it in, both see the balance', async () => {
  bills([OWNER, BUDI, 20000, true]);
  const { reply, image } = await sendProof(BUDI, receipt(50000));
  assert.match(reply.content, /gak punya tagihan[^]*Mau dijadiin deposit/);
  const [yes] = buttons(reply);
  assert.equal(yes.label, 'Titip ke owner');
  assert.match((await act(SITI, yes.custom_id)).reply.content, /bukan bukti kamu/);
  assert.match((await act(BUDI, yes.custom_id)).edit.content, /Diterusin ke \*\*owner/);
  assert.match((await act(BUDI, yes.custom_id)).update.content, /kadaluarsa/); // clicked twice
  assert.equal(balance(BUDI), undefined); // a picture alone adds nothing
  const [ask] = to(OWNER);
  assert.equal(to(OWNER).length, 1);
  assert.match(ask.content, /budi mau titip deposit Rp 50\.000/);
  assert.deepEqual(ask.files, [image.url]);
  const message = { ...ask, attachments: new Map([['f', { ...image, id: 'fwd', same: image.id }]]) };
  const take = buttons(ask)[0].custom_id;
  assert.ok(take.length <= 100);
  const { modal } = await act(OWNER, take, { message });
  assert.equal(modal.components[0].component.value, '50.000');
  const done = await act(OWNER, take, { message, fields: { amount: '50.000' } });
  assert.equal(balance(BUDI), 50000);
  assert.match(done.edit.content, /masuk ke deposit \*\*budi\*\*, saldonya \*\*Rp 50\.000[^]*dikabarin/);
  assert.match(to(BUDI)[0].content, /Deposit masuk/);
  assert.match((await act(OWNER, take, { message, fields: { amount: '50.000' } })).edit.content, /udah pernah/);
  assert.equal(balance(BUDI), 50000);
  // The same screenshot again: refused as a deposit and as payment for a new bill.
  const second = await sendProof(BUDI, receipt(50000), { same: image.id });
  assert.match((await act(BUDI, buttons(second.reply)[0].custom_id)).edit.content, /udah pernah dipakai/);
  assert.equal(await settle.tryAutoSettle({ client, payer: BUDI, creatorId: OWNER.id, image: { ...image, id: 'again', same: image.id }, options: [] }), 'reused');
});

test('proof and bank card of one transfer: whichever comes second does not add it again', async () => {
  bills([OWNER, BUDI, 20000, true]);
  const n = credit(50000, 'BUDI SANTOSO');
  const { reply } = await sendProof(BUDI, receipt(50000));
  await act(BUDI, buttons(reply)[0].custom_id);
  const [ask] = to(OWNER);
  await act(OWNER, buttons(ask)[0].custom_id, { message: ask, fields: { amount: '50000' } });
  const late = await act(OWNER, `din|card|${n.id}`);
  assert.match(cardText(late.update), /Masuk deposit \*\*budi/);
  // The other way round: the form warns.
  const m = credit(70000, 'BUDI SANTOSO');
  await act(OWNER, `din|card|${m.id}`, { fields: { person: [`u:${BUDI.id}`], name: '' } });
  const { modal } = await act(OWNER, `din|take|${BUDI.id}|70000|`, { message: { id: 'zz', content: 'x' } });
  assert.match(modal.components[0].description, /Awas dobel: Rp 70\.000/);
  assert.equal(balance(BUDI), 120000);
});

test('several people billed them before: they pick; the holder may refuse', async () => {
  bills([OWNER, BUDI, 20000, true], [OTHER, BUDI, 30000, true]);
  const { reply } = await sendProof(BUDI, 'foto kucing');
  const menu = buttons(reply)[0];
  assert.deepEqual(menu.options.map((o) => o.label), ['citra', 'owner']);
  await act(BUDI, menu.custom_id, { values: [OTHER.id] });
  const [ask] = to(OTHER);
  assert.match(ask.content, /Nominal di bukti gak kebaca/);
  assert.equal(to(OWNER).length, 0);
  assert.match((await act(OTHER, buttons(ask)[1].custom_id, { message: ask })).update.content, /Ditolak/);
  assert.match(to(BUDI)[0].content, /gak diterima/);
  assert.equal(balance(BUDI, OTHER), undefined);
});

test('a proof for a bill that is already paid is pointed out to the holder', async () => {
  bills([OWNER, BUDI, 21000, true]);
  const { reply } = await sendProof(BUDI, receipt(21000));
  await act(BUDI, buttons(reply)[0].custom_id);
  assert.match(to(OWNER)[0].content, /sama kayak tagihan \*\*Makan 0\*\* yang udah lunas/);
});

test('never billed before: offered to the account owner; a sticker is not a proof; a payer with bills keeps the old flow', async () => {
  bills([OWNER, SITI, 15000, false]);
  assert.equal(buttons((await sendProof(BUDI, receipt(5000))).reply)[0].label, 'Titip ke owner');
  assert.match((await sendProof(BUDI, '', { stickerOnly: true })).reply.content, /gak punya tagihan yang belum lunas, jadi/);
  await sendProof(SITI, receipt(15000));
  assert.equal(db.getInvoice('inv0').participants[0].paid, true);
  assert.equal(balance(SITI), undefined);
});

test('one payer cannot flood a holder', async () => {
  bills([OWNER, BUDI, 20000, true]);
  let last;
  for (let i = 0; i < 6; i++) last = await act(BUDI, buttons((await sendProof(BUDI, receipt(1000 * (i + 1)))).reply)[0].custom_id);
  assert.match(last.update.content, /Tunggu diproses/);
  assert.equal(to(OWNER).length, 5);
});
