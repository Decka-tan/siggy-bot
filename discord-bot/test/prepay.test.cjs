// "Bayar duluan" on a nitip card, from the click to the bill. All people and amounts are made up.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { setupLedgerEnv, resetLedger } = require('./helpers.cjs');

const dir = setupLedgerEnv();
for (const [k, f] of [['INVOICE_DB_PATH', 'invoices'], ['CONFIRM_STORE_PATH', 'confirm'], ['GIF_COLLECTION_DB_PATH', 'gif'], ['NITIP_DB_PATH', 'nitip'], ['FOOD_MENU_PATH', 'menus'], ['PAYMENT_DB_PATH', 'payment']]) process.env[k] = path.join(dir, `${f}.json`);

const texts = new Map();
const amounts = require('../lib/proof-amount.cjs');
const { inspectProof } = amounts;
amounts.inspectProof = (a) => inspectProof(a, { download: async (x) => Buffer.from(x.same || x.id), ocr: async (b) => texts.get(String(b)) ?? '' });

const { Collection } = require('discord.js');
const N = require('../lib/nitip.cjs');
const D = require('../utils/deposit-db.cjs');
const db = require('../utils/invoice-db.cjs');
const payDb = require('../utils/payment-db.cjs');
const fin = require('../lib/bca-finance.cjs');
const settle = require('../lib/proof-settle.cjs');
const nitip = require('../commands/nitip.cjs');
const offers = require('../commands/deposit-offers.cjs');
const pay = require('../commands/payment.cjs');
// The real module reads the picture through its own reference; give it the fake reader.
const autoDeposit = settle.tryAutoDeposit;
settle.tryAutoDeposit = (a) => autoDeposit(a, { finance: fin, inspect: amounts.inspectProof, now: Date.now, canonical: (n) => n });

const BANK = { id: process.env.BCA_OWNER_ID, username: 'owner' };
const CITRA = { id: '100000000000000009', username: 'citra' };
let seq = 0; let BUDI; let sent; let cards; let closedDM;
const json = (c) => (c || []).map((x) => (x.toJSON ? x.toJSON() : x));
const all = (v, out = []) => { if (Array.isArray(v)) v.forEach((x) => all(x, out)); else if (v && typeof v === 'object') { out.push(v); Object.values(v).forEach((x) => all(x, out)); } return out; };
const flat = (p) => [p?.content, JSON.stringify([json(p?.components), json(p?.embeds)])].join('\n');
const press = (p, word) => all(json(p.components)).find((x) => x.type === 2 && x.label?.includes(word));
const channel = (id) => ({ id, send: async (p) => { json(p.components); const m = { id: `${++seq}`, channelId: id, ...p }; cards.set(m.id, p); return m; }, messages: { fetch: async () => new Collection(), edit: async (mid, p) => { json(p.components); cards.set(mid, p); } } });
const user = (id) => ({ id, bot: false, username: [BANK, CITRA, BUDI].find((u) => u.id === id)?.username || id, send: async (p) => { if (closedDM === id) throw new Error('Cannot send messages to this user'); json(p.components); const m = { to: id, id: `${++seq}`, channelId: `dm${id}`, ...p }; sent.push(m); return m; } });
const client = { user: { id: 'siggy' }, channels: { fetch: async (id) => channel(id) }, users: { fetch: async (id) => user(id) }, guilds: { cache: new Map() } };
const guild = { id: '1', client, channels: client.channels, members: { cache: new Collection(), fetch: async () => new Collection() } };
const to = (u) => sent.filter((m) => m.to === u.id);
const balance = (holder) => D.balancesFor(holder.id, [{ userId: BUDI.id, name: 'budi' }])[0];
const settled = () => new Promise((r) => { setTimeout(r, 30); });

beforeEach(() => {
  resetLedger();
  for (const f of ['INVOICE_DB_PATH', 'NITIP_DB_PATH', 'PAYMENT_DB_PATH', 'GIF_COLLECTION_DB_PATH']) fs.rmSync(process.env[f], { force: true });
  fs.writeFileSync(process.env.FOOD_MENU_PATH, JSON.stringify({ Ayam: { items: [{ name: 'Paha', price: 15000 }, { name: 'Dada', price: 16000 }], options: [] } }));
  BUDI = { id: `2000000000000${10000 + ++seq}`, username: 'budi' }; // a fresh payer: some limits are per person
  sent = []; cards = new Map(); closedDM = null; texts.clear();
  for (const u of [BANK, CITRA]) payDb.setPaymentInfo(u.username, { bank: 'BCA', account: '0001112223', name: 'NAMA CONTOH' });
});

async function click(who, customId, { handler = nitip.handleNitipInteraction, fields, message = {} } = {}) {
  const out = {};
  await handler({
    customId, user: { ...user(who.id), username: who.username }, member: { displayName: who.username }, client, guild, guildId: '1', message, isModalSubmit: () => !!fields,
    fields: fields && { fields: new Map(Object.entries(fields)), getTextInputValue: (k) => fields[k] ?? '', getStringSelectValues: (k) => fields[k] || [] },
    deferReply: async () => { out.deferred = true; }, deferUpdate: async () => {}, followUp: async (p) => { out.follow = p; }, showModal: async (m) => { out.modal = m.toJSON(); },
    reply: async (p) => { json(p.components); out.reply = p; }, update: async (p) => { out.update = p; }, editReply: async (p) => { json(p.components); json(p.embeds); out.edit = p; },
  });
  return out;
}
function round(opener, item = 'Paha', place = 'Ayam') {
  const s = N.createSession({ guildId: '1', channelId: '55', places: [place], roles: [], creator: opener });
  N.updateSession(s.id, (x) => { x.messageId = '700'; return {}; });
  if (item) N.addLines(s.id, BUDI.id, { key: BUDI.id, userId: BUDI.id, name: 'budi' }, N.linesFromForm({ place, picked: [item] }));
  return s.id;
}
const card = (sid) => flat(nitip.cardPayload(N.getSession(sid)));
const today = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10).split('-').reverse().join('/');
const receipt = (n) => `Transfer berhasil\nRp ${n.toLocaleString('id-ID')}\n${today()}`;
async function proof(text, same) {
  const replies = [];
  const a = { id: `att${++seq}`, same, url: 'https://cdn.discordapp.com/a.png', contentType: 'image/png' };
  texts.set(same || a.id, text);
  await pay.handlePaymentProofDM({ author: { ...user(BUDI.id), username: 'budi' }, client, attachments: new Map([[a.id, a]]), stickers: new Map(), reply: async (p) => { replies.push(typeof p === 'string' ? p : p.content); } }, client);
  await settled();
  return { reply: replies.join('\n'), image: a };
}
async function makeBill(sid, opener, amount) {
  N.setStatus(sid, opener.id, 'closed');
  const advances = require('../commands/prepay.cjs').advancesOf(N.getSession(sid));
  N.claimBilling(sid, opener.id, () => false);
  const { invoice } = await require('../commands/invoice-simple.cjs').createAndPostInvoice({ guild, channelId: '55', creator: opener, title: 'Ayam', date: '2026-12-30', participants: [{ userId: BUDI.id, username: 'budi', amount }], advances });
  N.finishBilling(sid, invoice.id);
  await settled();
  return db.getInvoice(invoice.id).participants[0];
}

test('click, transfer, proof: the card ticks them, and the bill is paid when it is made', async () => {
  const sid = round(BANK);
  const button = press(nitip.cardPayload(N.getSession(sid)), 'Bayar duluan');
  const r = await click(BUDI, button.custom_id);
  assert.match(flat(r.edit), /Rp 15\.000[^]*0001112223/);
  assert.match(press(r.edit, 'Kirim bukti').url, new RegExp(`^https://discord\\.com/channels/@me/dm${BUDI.id}/\\d+$`));
  assert.match(to(BUDI)[0].content, /Bayar duluan: Ayam[^]*Rp 15\.000[^]*screenshot buktinya di sini/);
  assert.doesNotMatch(card(sid), /✅/);

  await proof(receipt(15000));
  assert.equal(balance(BANK), 15000);
  assert.match(to(BUDI)[1].content, /Bayaran masuk! Rp 15\.000[^]*langsung lunas/);
  assert.match(to(BANK)[0].content, /Bayar duluan: Rp 15\.000 dari @budi[^]*belum dicek ke bank/);
  assert.match(card(sid), /15k\*\* ✅[^]*✅ 1 orang udah kebayar/);
  assert.match((await click(BUDI, button.custom_id)).reply.content, /udah ketutup deposit/);

  const row = await makeBill(sid, BANK, 15000);
  assert.equal(row.paid, true);
  assert.equal(balance(BANK), 0);
  assert.match(to(BUDI).at(-1).content, /^✅ \*\*Lunas, dipotong dari deposit!/);
});

test('the same screenshot never counts twice', async () => {
  const a = round(BANK);
  await click(BUDI, `ntp|prepay|${a}`);
  await proof(receipt(15000), 'shot');
  const b = round(BANK);
  await click(BUDI, `ntp|prepay|${b}`);
  assert.match((await proof(receipt(15000), 'shot')).reply, /udah pernah dipakai/);
  assert.equal(balance(BANK), 15000);
  assert.doesNotMatch(card(b), /✅/); // the first order keeps its money
  assert.match(card(a), /✅/);
});

test('a wrong or unreadable amount goes to the opener, nothing is added by itself', async () => {
  const sid = round(BANK);
  await click(BUDI, `ntp|prepay|${sid}`);
  assert.match((await proof(receipt(12000))).reply, /Diterusin ke/);
  assert.match(to(BANK)[0].content, /bayar duluan Rp 15\.000[^]*Di buktinya \*\*Rp 12\.000/);
  assert.match((await proof('foto kucing')).reply, /Diterusin ke/);
  assert.match(to(BANK)[1].content, /gak kebaca/);
  assert.equal(balance(BANK), 0);
});

test('an opener without a readable bank takes it in by hand; the bill may be there already', async () => {
  for (const late of [false, true]) {
    sent = [];
    const sid = round(CITRA);
    await click(BUDI, `ntp|prepay|${sid}`);
    await proof(receipt(15000));
    const ask = to(CITRA)[0];
    const take = press(ask, 'Udah masuk').custom_id;
    assert.ok(take.length <= 100);
    let row = late ? await makeBill(sid, CITRA, 15000) : null;
    if (late) assert.equal(row.paid, false);
    await click(CITRA, take, { handler: offers.handleOffer, message: ask, fields: { amount: '15.000' } });
    await settled();
    if (!late) { assert.match(card(sid), /✅/); row = await makeBill(sid, CITRA, 15000); }
    assert.equal(db.getInvoice(N.getSession(sid).invoiceId).participants[0].paid, true);
    assert.equal(balance(CITRA), 0);
    assert.ok(to(BUDI).some((m) => (late ? /Tagihan \*\*Ayam\*\* langsung lunas/ : /Pas tagihan \*\*Ayam\*\* jadi, kamu langsung lunas/).test(m.content)));
  }
});

test('order changed after paying: only the difference is asked; a deposit counts first', async () => {
  const sid = round(BANK);
  await click(BUDI, `ntp|prepay|${sid}`);
  await proof(receipt(15000));
  N.updateSession(sid, (s) => { Object.assign(s.orders[0].lines[0], { name: 'Dada', price: 16000 }); return {}; });
  assert.doesNotMatch(card(sid), /✅/);
  const r = await click(BUDI, `ntp|prepay|${sid}`);
  assert.match(flat(r.edit), /\*\*Rp 1\.000\*\*[^]*sisanya dari deposit/);
  await proof(receipt(1000));
  assert.match(card(sid), /✅/);
  assert.equal((await makeBill(sid, BANK, 16000)).paid, true);
});

test('the money never came: undo takes it out and reopens the bill', async () => {
  const sid = round(BANK);
  await click(BUDI, `ntp|prepay|${sid}`);
  await proof(receipt(15000));
  const undo = press(to(BANK)[0], 'Batalin').custom_id;
  await makeBill(sid, BANK, 15000);
  const deps = { finance: fin, getInvoice: db.getInvoice, refreshInvoice: async () => {}, canonical: (n) => n };
  assert.match((await click(BUDI, undo, { handler: (i) => settle.handleButton(i, deps) })).reply.content, /pemilik rekening/);
  const r = await click(BANK, undo, { handler: (i) => settle.handleButton(i, deps), message: { content: 'x' } });
  assert.match(r.edit.content, /Rp 15\.000 dikeluarin[^]*belum lunas lagi[^]*Ayam/);
  assert.equal(balance(BANK), 0);
  assert.equal(db.getInvoice(N.getSession(sid).invoiceId).participants[0].paid, false);
  assert.match(to(BUDI).at(-1).content, /dibatalin[^]*belum lunas/);
});

test('the phone saw the money, or the statement does later: it is not counted or reported again', async () => {
  const at = Date.now();
  const n = { id: 'ntf:1', at, day: new Date(at + 7 * 3600e3).toISOString().slice(0, 10), dir: 'in', amount: 15000, party: 'BUDI SANTOSO', named: true, desc: null, label: 'Notif myBCA', pending: false, hash: 'h' };
  fin._updateLedger((l) => { fin.addNotif(l, n); });
  const sid = round(BANK);
  await click(BUDI, `ntp|prepay|${sid}`);
  await proof(receipt(15000));
  assert.match(to(BANK)[0].content, /udah keliatan masuk/);
  assert.equal(D.isUsed('ntf:1'), true);
  assert.equal(balance(BANK), 15000);
  assert.equal(settle.reconcile(fin, at + 5 * 3600e3).messages.length, 0);
});

test('not found on the statement: the owner hears about it with a way back', async () => {
  const sid = round(BANK);
  await click(BUDI, `ntp|prepay|${sid}`);
  await proof(receipt(15000));
  fin._updateLedger((l) => { l.lastLiveSync = { start: '2020-01-01' }; });
  const [m] = settle.reconcile(fin, Date.now() + 5 * 3600e3).messages;
  assert.match(m.content, /budi udah bayar duluan, tapi uangnya gak ketemu[^]*Bayar duluan Ayam: Rp 15\.000/);
  assert.equal(m.components[0].components.at(-1).label, '↩️ Batalin depositnya');
});

test('who cannot pay up front, and why', async () => {
  const sid = round(BANK);
  assert.match((await click(BANK, `ntp|prepay|${sid}`)).reply.content, /Lo yang nalangin/);
  assert.match((await click(CITRA, `ntp|prepay|${sid}`)).reply.content, /belum pesen/);
  assert.equal(press(nitip.cardPayload(N.getSession(round(BANK, null))), 'Bayar duluan'), undefined);
  N.updateSession(sid, (s) => { s.orders[0].lines[0].price = null; return {}; });
  assert.match((await click(BUDI, `ntp|prepay|${sid}`)).reply.content, /belum ketauan/);
  const other = round(BANK);
  closedDM = BUDI.id;
  assert.match((await click(BUDI, `ntp|prepay|${other}`)).edit.content, /gak bisa DM/);
  assert.equal(N.prepayClaim(BUDI.id), null);
  closedDM = null;
  N.setStatus(other, BANK.id, 'cancelled');
  assert.match((await click(BUDI, `ntp|prepay|${other}`)).reply.content, /dibatalin/);
});

test('an open bill of the exact amount on the proof is paid, not the order', async () => {
  const old = round(BANK, 'Dada');
  await makeBill(old, BANK, 9000);
  const sid = round(BANK);
  await click(BUDI, `ntp|prepay|${sid}`);
  await proof(receipt(9000));
  assert.equal(balance(BANK), 0);
  assert.doesNotMatch(to(BANK).map((m) => m.content).join('\n'), /bayar duluan/i);
});

test('a proof that lands while the bill is being made still pays it', async () => {
  const sid = round(BANK);
  await click(BUDI, `ntp|prepay|${sid}`);
  N.setStatus(sid, BANK.id, 'closed');
  N.claimBilling(sid, BANK.id, () => false);
  const { invoice } = await require('../commands/invoice-simple.cjs').createAndPostInvoice({ guild, channelId: '55', creator: BANK, title: 'Ayam', date: '2026-12-30', participants: [{ userId: BUDI.id, username: 'budi', amount: 15000 }] });
  await settled();
  D.addEntry(BANK.id, { userId: BUDI.id, name: 'budi' }, 15000);
  await require('../commands/prepay.cjs').arrived(client, sid, BUDI.id); // the bill has no id on the session yet
  assert.equal(db.getInvoice(invoice.id).participants[0].paid, false);
  N.finishBilling(sid, invoice.id);
  await require('../commands/prepay.cjs').settleLate(client, sid);
  assert.equal(db.getInvoice(invoice.id).participants[0].paid, true);
  assert.match(to(BUDI).at(-1).content, /langsung lunas/);
});

// ---------- the price goes up after people paid ----------
const pick = (who, sid, value) => clickWith(who, `ntp|short|${sid}`, [value]);
async function clickWith(who, customId, values) {
  const out = {};
  await nitip.handleNitipInteraction({ customId, values, user: { ...user(who.id), username: who.username }, client, guild, guildId: '1', message: {}, reply: async (p) => { json(p.components); out.reply = p; } });
  return out;
}
async function paid15(opener = BANK) {
  const sid = round(opener);
  await click(BUDI, `ntp|prepay|${sid}`);
  await proof(receipt(15000));
  return sid;
}
const newPrice = (who, sid, amount, items = ['Paha'], admin = true) => {
  const out = {};
  const fields = { items, amount };
  return nitip.handleNitipInteraction({
    customId: `ntp|price|${sid}|0`, user: { ...user(who.id), username: who.username }, client, guild, guildId: '1', message: {}, memberPermissions: { has: () => admin },
    fields: { fields: new Map(Object.entries(fields)), getTextInputValue: (k) => fields[k] ?? '', getStringSelectValues: (k) => fields[k] || [] },
    reply: async (p) => { json(p.components); json(p.embeds); out.reply = p; },
  }).then(() => out);
};

test('price up after paying: the opener asks for the rest, and only that is paid', async () => {
  const sid = await paid15();
  const form = await click(BANK, `ntp|priceform|${sid}`);
  assert.match(JSON.stringify(form.modal), /Paha[^]*15k: budi/);
  const r = await newPrice(BANK, sid, '17k');
  assert.match(flat(r.reply), /\*\*Paha\*\* jadi 17k[^]*Total Rp 15\.000 jadi Rp 17\.000[^]*menunya ikut diganti[^]*\*\*budi\*\* Rp 2\.000/);
  assert.equal(N.getMenu('Ayam').items[0].price, 17000);
  assert.doesNotMatch(card(sid), /✅/);
  const panel = (await pick(BANK, sid, BUDI.id)).reply;
  const ask = press(panel, 'Tagih Rp 2.000').custom_id;
  assert.ok(ask.length <= 100);
  const before = to(BUDI).length;
  assert.match(flat((await click(BANK, ask)).edit), /budi udah di-DM buat transfer Rp 2\.000/);
  assert.equal(to(BUDI).length, before + 1);
  assert.match(to(BUDI).at(-1).content, /Kurang Rp 2\.000: Ayam[^]*sekarang Rp 17\.000, yang udah masuk Rp 15\.000[^]*0001112223/);
  await proof(receipt(2000));
  assert.match(card(sid), /17k\*\* ✅/);
  assert.match((await click(BANK, ask)).reply.content, /udah beres/);
  assert.equal((await makeBill(sid, BANK, 17000)).paid, true);
});

test('price up after paying: the opener covers it, once', async () => {
  const sid = await paid15();
  await newPrice(BANK, sid, '17k');
  const gift = press((await pick(BANK, sid, BUDI.id)).reply, 'Talangin').custom_id;
  assert.match((await click(BUDI, gift)).reply.content, /cuma buat/);
  assert.match(flat((await click(BANK, gift)).edit), /Rp 2\.000 lo talangin[^]*🤝 Lo talangin dulu[^]*budi/);
  assert.match((await click(BANK, gift)).reply.content, /udah beres/);
  assert.match(card(sid), /✅/);
  assert.equal(balance(BANK), 15000); // nothing came in
  assert.match((await click(BUDI, `ntp|prepay|${sid}`)).reply.content, /Rp 2\.000 ditalangin[^]*tagihan lo berikutnya/);
  const before = to(BUDI).length;
  const row = await makeBill(sid, BANK, 17000);
  assert.deepEqual([row.amount, row.paid], [17000, true]);
  assert.equal(balance(BANK), -2000);
  assert.equal(to(BUDI).length, before + 1);
  assert.match(to(BUDI).at(-1).content, /^✅ \*\*Lunas[^]*kurang Rp 2\.000, ditalangin owner dulu[^]*tagihan kamu berikutnya/);
  // Next day: paying up front asks for both, and the bill is then covered.
  const next = round(BANK);
  assert.match(flat((await click(BUDI, `ntp|prepay|${next}`)).edit), /\*\*Rp 19\.000\*\*[^]*kekurangan deposit Rp 2\.000/);
  assert.equal((await makeBill(next, BANK, 17000)).amount, 19000); // or not paid up front: the bill asks for it
  assert.equal(balance(BANK), 0);
});

test('covering can be taken back, and stops counting when the price goes up again', async () => {
  const sid = await paid15();
  await newPrice(BANK, sid, '17k');
  await click(BANK, press((await pick(BANK, sid, BUDI.id)).reply, 'Talangin').custom_id);
  const panel = (await pick(BANK, sid, BUDI.id)).reply;
  assert.equal(press(panel, 'Talangin'), undefined);
  await click(BANK, press(panel, 'Gak jadi, tagih').custom_id);
  assert.match(to(BUDI).at(-1).content, /Kurang Rp 2\.000/);
  assert.doesNotMatch(card(sid), /✅/);
  await click(BANK, press((await pick(BANK, sid, BUDI.id)).reply, 'Talangin').custom_id);
  assert.match(card(sid), /✅/);
  assert.match(flat((await newPrice(BANK, sid, '18k')).reply), /⚠️ Udah bayar tapi kurang: \*\*budi\*\* Rp 3\.000/);
  await click(BANK, press((await pick(BANK, sid, BUDI.id)).reply, 'Talangin Rp 3.000').custom_id);
  // Delivery on top is not covered: that part is asked for.
  const row = await makeBill(sid, BANK, 20000);
  assert.deepEqual([row.amount, row.paid], [2000, false]);
  assert.equal(balance(BANK), -3000);
});

test('billed before it was settled: the bill asks for the rest, a proof or the opener closes it', async () => {
  for (const cover of [false, true]) {
    sent = [];
    const sid = await paid15();
    const row = await makeBill(sid, BANK, 17000); // the new price was only typed in the bill form
    assert.deepEqual([row.amount, row.paid], [2000, false]);
    assert.match(to(BUDI).at(-1).content, /Tinggal bayar: \*\*Rp 2\.000/);
    if (cover) {
      const panel = (await pick(BANK, sid, 'row0')).reply;
      assert.equal(press(panel, 'Tagih'), undefined);
      await click(BANK, press(panel, 'Talangin').custom_id);
      assert.match(to(BUDI).at(-1).content, /ditalangin owner dulu[^]*tagihan kamu berikutnya/);
    } else await proof(receipt(2000));
    assert.ok(db.getInvoice(N.getSession(sid).invoiceId).participants.every((p) => p.paid));
    assert.equal(balance(BANK), cover ? -2000 : 0);
    assert.doesNotMatch(flat((await click(BANK, `ntp|manage|${sid}`)).reply), /kurang/);
  }
});

test('saving a menu offers to bring the running order along; names that are gone go through the form', async () => {
  const sid = await paid15();
  N.addLines(sid, CITRA.id, { key: CITRA.id, userId: CITRA.id, name: 'citra' }, N.linesFromForm({ place: 'Ayam', picked: ['Dada'] }));
  const save = async (who, body) => { const out = {}; const f = { name: 'Ayam', body }; await nitip.handleNitipInteraction({ customId: 'ntp|menusave', user: { id: who.id }, memberPermissions: { has: () => true }, message: {}, fields: { getTextInputValue: (k) => f[k] }, reply: async (p) => { json(p.components); out.reply = p; } }); return out.reply; };
  const r = await save(BANK, 'Paha 17k\nNasi Dada 18k');
  assert.match(r.content, /masih harga lama[^]*Paha 15k → 17k[^]*Gak ada di menu baru: Dada/);
  assert.equal(N.findOrder(N.getSession(sid), BUDI.id).lines[0].price, 15000); // nothing moves by itself
  assert.match(press(r, 'Ubah harga').custom_id, /priceform/);
  const done = await click(BANK, press(r, 'Samain').custom_id);
  assert.match(flat(done.reply), /ikut harga menu[^]*budi\*\* Rp 2\.000/);
  assert.equal(N.findOrder(N.getSession(sid), CITRA.id).lines[0].price, 16000);
  assert.equal((await save(BANK, 'Paha 17k\nNasi Dada 18k')).components.length, 0);
  assert.equal((await save(CITRA, 'Paha 19k')).components.length, 0); // not their nitip
});

test('price form: refusals change nothing; without rights the menu stays', async () => {
  const sid = await paid15();
  assert.match((await newPrice(BANK, sid, 'mahal')).reply.content, /gak kebaca/);
  assert.match((await newPrice(BANK, sid, '15k')).reply.content, /udah segitu/);
  assert.match((await newPrice(BUDI, sid, '1k')).reply.content, /cuma buat/);
  assert.match(flat((await newPrice(BANK, sid, '17k', ['Paha'], false)).reply), /masih harga lama/);
  assert.equal(N.getMenu('Ayam').items[0].price, 15000);
  const guest = round(BANK, null);
  N.updateSession(guest, (s) => { s.orders.push({ key: 'g1', userId: null, name: 'Pak Joko', lines: [{ place: 'Ayam', name: 'Dada', price: 16000, qty: 1, opts: [], note: '' }] }); return {}; });
  D.addEntry(BANK.id, { userId: null, name: 'Pak Joko' }, 15000);
  const panel = (await pick(BANK, guest, 'g1')).reply;
  assert.match(flat((await click(BANK, press(panel, 'Tagih').custom_id)).edit), /tagih langsung ke orangnya/);
  closedDM = BUDI.id;
  assert.match(flat((await click(BANK, press((await pick(BANK, sid, BUDI.id)).reply, 'Tagih').custom_id)).edit), /gak nyampe/);
  assert.equal(N.prepayClaim(BUDI.id), null);
});
