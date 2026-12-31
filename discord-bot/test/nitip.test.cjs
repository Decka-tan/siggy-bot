// Nitip end to end with fake interactions: real builders, real files in a temp dir, fake Discord.
// All people, places and prices are made up.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'siggy-nitip-'));
process.env.NITIP_DB_PATH = path.join(dir, 'nitip.json');
process.env.FOOD_MENU_PATH = path.join(dir, 'menus.json');
process.env.INVOICE_DB_PATH = path.join(dir, 'invoices.json');
process.env.GIF_COLLECTION_DB_PATH = path.join(dir, 'gif.json');
process.env.PAYMENT_DB_PATH = path.join(dir, 'payment.json');

const { MessageFlags, MessageFlagsBitField, Collection } = require('discord.js');
const N = require('../lib/nitip.cjs');
const nitip = require('../commands/nitip.cjs');
const invoiceDb = require('../utils/invoice-db.cjs');

const MENUS = {
  Ayam: { items: [{ name: 'Paha', price: 15000 }, { name: 'Dada', price: 16000 }], options: [{ name: 'Sambel', choices: ['Pisah', 'Campur'] }] },
  Kopi: { items: [{ name: 'Latte', price: 10000 }], options: [] },
  Besar: { items: Array.from({ length: 40 }, (_, i) => ({ name: `Item ${i}`, price: 5000 + i * 100, category: i < 18 ? 'Teh' : 'Es' })), options: [{ name: 'Gula', choices: ['Normal', 'Dikit'] }, { name: 'Es', choices: ['Normal', 'Dikit'] }] },
};
const OWNER = { id: '100000000000000001', username: 'owner' };
const ANI = { id: '100000000000000002', username: 'ani' };
const BUDI = { id: '100000000000000003', username: 'budi' };

const json = (c) => c.map((x) => (x.toJSON ? x.toJSON() : x));
const all = (v, out = []) => { if (Array.isArray(v)) v.forEach((x) => all(x, out)); else if (v && typeof v === 'object') { out.push(v); Object.values(v).forEach((x) => all(x, out)); } return out; };
const textOf = (p) => all([json(p.components || []), (p.embeds || []).map((e) => e.toJSON())]).map((x) => [x.content, x.title, x.description].filter((t) => typeof t === 'string').join('\n')).join('\n') + (p.content || '');
const buttonsOf = (p) => all(json(p.components || [])).filter((x) => x.type === 2);

let sent; let cards; let failSend; let deleted; let failDelete; let chat; let nextId;
function world() {
  sent = []; cards = new Map(); failSend = false; deleted = []; failDelete = null;
  chat = []; // [{ id, by }] as the channel shows it; the first card is message 700
  let n = 9000; // ids only go up, like Discord's
  nextId = () => String(++n);
  const channel = (cid) => ({
    id: cid,
    send: async (p) => { if (failSend) throw new Error('Missing Access'); const m = { id: nextId(), channelId: cid, payload: p }; json(p.components || []); sent.push(m); chat.push({ id: m.id, by: 'siggy' }); return m; },
    messages: { fetch: async ({ after, limit }) => new Collection([{ id: '700', by: 'siggy' }, ...chat].filter((m) => !deleted.includes(m.id) && BigInt(m.id) > BigInt(after)).slice(0, limit).map((m) => [m.id, { id: m.id, author: { id: m.by } }])),
      edit: async (mid, p) => { json(p.components || []); cards.set(mid, p); }, delete: async (mid) => { if (failDelete) throw failDelete; deleted.push(mid); } },
  });
  const channels = { fetch: async (cid) => channel(cid) };
  const users = { fetch: async (uid) => ({ id: uid, bot: false, send: async (p) => { const m = { id: `8${++n}`, channelId: `dm${uid}`, payload: p }; sent.push(m); return m; } }) };
  const client = { channels, users, user: { id: 'siggy' } };
  const guild = { id: '1', client, channels, members: { cache: new Collection(), fetch: async () => new Collection() } };
  return { client, guild };
}
let w;
/** Click, pick or submit. `from`: 'card' (public) or 'panel' (private). */
async function act(user, customId, { fields, values, roles, from = 'card', users, admin } = {}) {
  const out = { replies: [], updates: [], edits: [], follow: [], modal: null };
  const i = {
    customId, values, user: { ...user, bot: false }, member: { displayName: user.username }, client: w.client, guild: w.guild, guildId: '1', channelId: '55',
    users, memberPermissions: { has: () => !!admin },
    message: customId === 'ntp|open' ? null : { flags: new MessageFlagsBitField(from === 'panel' ? MessageFlags.Ephemeral : 0) },
    fields: fields && {
      fields: new Map(Object.entries(fields)),
      getTextInputValue: (k) => { assert.ok(k in fields, `no field ${k}`); return fields[k]; },
      getStringSelectValues: (k) => fields[k],
      getSelectedRoles: () => (roles ? new Map(roles.map((r) => [r, {}])) : null),
    },
    showModal: async (m) => { out.modal = m.toJSON(); assert.ok(out.modal.components.length <= 5); },
    reply: async (p) => { json(p.components || []); out.replies.push(p); },
    update: async (p) => { assert.equal(from, 'panel'); json(p.components || []); out.updates.push(p); },
    deferUpdate: async () => {}, deferReply: async () => {},
    editReply: async (p) => { json(p.components || []); out.edits.push(p); },
    followUp: async (p) => { out.follow.push(p); },
    fetchReply: async () => ({ id: '700' }),
  };
  await nitip.handleNitipInteraction(i);
  return out;
}
async function open(places, extra = {}) {
  const o = await act(OWNER, 'ntp|open', { fields: { places, other: '', deadline: '', ...extra }, roles: extra.roles });
  const s = Object.values(N.readDB().sessions).at(-1);
  return { o, s, sid: s.id };
}
const order = (user, sid, idx, fields, target = '', from = 'card') => act(user, `ntp|order|${sid}|${idx}|${target}`, { fields: { text: '', ...fields }, from });

beforeEach(() => {
  for (const f of ['nitip.json', 'invoices.json', 'gif.json']) fs.rmSync(path.join(dir, f), { force: true });
  fs.writeFileSync(process.env.FOOD_MENU_PATH, JSON.stringify(MENUS));
  w = world();
});

test('from opening to a bill', async () => {
  const { o, sid } = await open(['Ayam'], { roles: ['77'] });
  assert.deepEqual(o.replies[0].allowedMentions, { roles: ['77'] });
  assert.match(textOf(o.replies[0]), /Paha 15k, Dada 16k/);

  const form = await act(ANI, `ntp|form|${sid}|0`);
  assert.deepEqual(form.modal.components.map((c) => c.label), ['Menu', 'Sambel', 'Catatan']);

  const a = await order(ANI, sid, 0, { m0: ['Paha'], o0: ['Pisah'], text: 'yang gede' });
  assert.match(textOf(a.replies[0]), /Paha \\\(Pisah, yang gede\\\)/);
  await order(BUDI, sid, 0, { m0: ['Paha'], o0: ['Pisah'], text: 'yang gede' });
  await order(BUDI, sid, 0, { m0: [], o0: [], text: 'es teh 5k' });
  await order(OWNER, sid, 0, { m0: ['Dada'], o0: [] });
  const card = textOf(cards.get('700'));
  assert.match(card, /3 orang, Rp 51\.000/);
  assert.match(card, new RegExp(`<@${BUDI.id}> \\*\\*20k\\*\\*`));
  assert.match(N.shoppingText(N.getSession(sid)), /^Ayam\n2x Paha \(Pisah, yang gede\)/);

  await act(OWNER, `ntp|close|${sid}`, { from: 'panel' });
  assert.match((await order(ANI, sid, 0, { m0: ['Dada'], o0: [] })).replies[0].content, /udah ditutup/);

  const bill = await act(OWNER, `ntp|billform|${sid}`, { from: 'panel' });
  const people = bill.modal.components[1].component.value;
  assert.match(people, /^ani 15k Paha \(Pisah, yang gede\)\nbudi 20k/);
  const done = await act(OWNER, `ntp|bill|${sid}`, { from: 'panel', fields: { title: 'Ayam', people: people.replace('ani 15k', 'ani 17k'), extra: '10k' } });
  assert.match(textOf(done.edits[0]), /Tagihannya jadi/);

  const [inv] = Object.values(invoiceDb.readDB().invoices);
  assert.deepEqual(inv.participants.map((p) => [p.userId, p.amount, p.paid]), [[ANI.id, 20334, false], [BUDI.id, 23333, false], [OWNER.id, 19333, true]]);
  assert.equal(inv.totalAmount, 17000 + 20000 + 16000 + 10000);
  assert.ok(inv.messageId);
  assert.match(textOf(cards.get('700')), /waktunya bayar/);

  // A second submit must not bill everyone twice.
  const twice = await act(OWNER, `ntp|bill|${sid}`, { from: 'panel', fields: { title: 'Ayam', people, extra: '' } });
  assert.match(twice.follow[0].content, /udah jadi tagihan/);
  assert.equal(Object.keys(invoiceDb.readDB().invoices).length, 1);
});

test('a failed bill leaves nothing behind and keeps what was typed', async () => {
  const { sid } = await open(['Ayam']);
  await order(ANI, sid, 0, { m0: ['Paha'], o0: [] });
  failSend = true;
  const r = await act(OWNER, `ntp|bill|${sid}`, { from: 'panel', fields: { title: 'X', people: 'ani 19k Paha', extra: '' } });
  assert.match(r.follow[0].content, /belum ada yang ketagih/);
  assert.equal(Object.keys(invoiceDb.readDB().invoices).length, 0);
  assert.equal(N.getSession(sid).status, 'closed');
  const again = await act(OWNER, `ntp|billform|${sid}`, { from: 'panel' });
  assert.equal(again.modal.components[1].component.value, 'ani 19k Paha');
});

test('missing price has to be filled in before billing', async () => {
  const { sid } = await open([], { other: 'Warteg' });
  const form = await act(ANI, `ntp|form|${sid}|0`);
  assert.deepEqual(form.modal.components.map((c) => c.label), ['Mau pesen apa?']);
  await order(ANI, sid, 0, { text: 'nasi 2 sama ayam\nes teh 5k' });
  assert.match(textOf(cards.get('700')), /harga nyusul/);
  const people = (await act(OWNER, `ntp|billform|${sid}`)).modal.components[1].component.value;
  assert.equal(people, 'ani ? nasi 2 sama ayam + es teh');
  const r = await act(OWNER, `ntp|bill|${sid}`, { fields: { title: 'W', people, extra: '' } });
  assert.match(r.replies[0].content, /belum ada harganya/);
  assert.equal(Object.keys(invoiceDb.readDB().invoices).length, 0);
});

test('repeat the last order at the new price, once', async () => {
  const first = await open(['Ayam', 'Kopi']);
  const again = (p) => buttonsOf(p).some((b) => b.label === 'Ulang pesenan terakhir');
  assert.equal(again(first.o.replies[0]), false);
  assert.match((await act(ANI, `ntp|again|${first.sid}`)).replies[0].content, /Belum ada pesenan lama/);
  await order(ANI, first.sid, 0, { m0: ['Paha'], o0: ['Campur'] });
  await order(ANI, first.sid, 1, { m0: ['Latte'] });
  fs.writeFileSync(process.env.FOOD_MENU_PATH, JSON.stringify({ ...MENUS, Ayam: { ...MENUS.Ayam, items: [{ name: 'Paha', price: 17000 }] } }));
  await new Promise((r) => setTimeout(r, 2));
  const { o: opened, sid } = await open(['Ayam']);
  assert.equal(again(opened.replies[0]), true);
  await act(ANI, `ntp|again|${sid}`);
  await act(ANI, `ntp|again|${sid}`);
  const [o] = N.people(N.getSession(sid));
  assert.deepEqual(o.lines.map((l) => [l.name, l.price, l.qty, l.opts]), [['Paha', 17000, 1, ['Campur']]]);
});

test('only the opener changes other people and settings', async () => {
  const { sid } = await open(['Ayam']);
  await order(ANI, sid, 0, { m0: ['Paha'], o0: [] });
  for (const a of ['close', 'cancel', 'people', 'billform', 'setupform']) {
    assert.match((await act(BUDI, `ntp|${a}|${sid}`)).replies[0].content, /cuma buat/);
  }
  // "Atur" shows anyone else their own order, and "Pesen" does too once they have one.
  const own = await act(BUDI, `ntp|manage|${sid}`);
  assert.match(textOf(own.replies[0]), /Pesenan lo/);
  assert.deepEqual(buttonsOf(own.replies[0]).map((b) => b.label), ['Pesen']);
  assert.match(textOf((await act(ANI, `ntp|form|${sid}|0`)).replies[0]), /Pesenan lo[^]*Paha/);
  assert.ok((await act(ANI, `ntp|form|${sid}|0`, { from: 'panel' })).modal);
  assert.match((await order(BUDI, sid, 0, { m0: ['Dada'], o0: [] }, ANI.id)).replies[0].content, /Cuma yang buka/);
  assert.match((await act(BUDI, `ntp|rm|${sid}|${ANI.id}`, { values: ['0~Paha'], from: 'panel' })).replies[0].content, /Cuma yang buka/);
  assert.match((await act(BUDI, 'ntp|menusave', { fields: { name: 'Ayam', body: 'Paha 1k' } })).replies[0].content, /admin/);
  assert.equal(N.getMenu('Ayam').items[0].price, 15000);
});

test('order for someone without Discord, and remove one of two', async () => {
  const { sid } = await open(['Ayam']);
  await act(OWNER, `ntp|guest|${sid}`, { fields: { name: 'Pak Joko' }, from: 'panel' });
  await order(OWNER, sid, 0, { m0: ['Paha'], o0: [] }, 'g1', 'panel');
  const two = await order(OWNER, sid, 0, { m0: ['Paha'], o0: [] }, 'g1', 'panel');
  assert.match(textOf(two.updates[0]), /30k.*2x Paha/);
  await act(OWNER, `ntp|rm|${sid}|g1`, { values: ['0~Paha'], from: 'panel' });
  const s = N.getSession(sid);
  assert.equal(N.total(s), 15000);
  const r = N.parseBill(N.billText(N.billNames(s)), N.billNames(s), '', OWNER.id);
  assert.deepEqual(r.participants, [{ userId: null, username: 'Pak Joko', amount: 15000, notes: 'Paha', paid: false }]);
});

test('dropping a place pings the people who ordered there', async () => {
  const { sid } = await open(['Ayam']);
  await order(ANI, sid, 0, { m0: ['Paha'], o0: [] });
  await act(OWNER, `ntp|setup|${sid}`, { fields: { places: ['Kopi'], other: '', deadline: '' }, from: 'panel' });
  assert.deepEqual(sent.at(-1).payload.allowedMentions, { users: [ANI.id] });
  assert.match(sent.at(-1).payload.content, /Ayam gak jadi.*Kopi/);
  assert.equal(N.people(N.getSession(sid)).length, 0);
  assert.match((await act(ANI, `ntp|form|${sid}|0`)).replies[0].content, /gak jadi/);
  assert.ok((await act(ANI, `ntp|form|${sid}|1`)).modal);
  await act(OWNER, `ntp|setup|${sid}`, { fields: { places: ['Ayam', 'Kopi'], other: '', deadline: '' }, from: 'panel' });
  assert.equal(N.people(N.getSession(sid)).length, 1);
});

test('deadline closes it and tells the opener once', async () => {
  const { sid } = await open(['Ayam']);
  N.updateSession(sid, (s) => { s.deadline = Date.now() - 1; return {}; });
  await nitip.tick(w.client);
  await nitip.tick(w.client);
  assert.equal(sent.length, 1);
  assert.equal(N.getSession(sid).status, 'closed');
  await act(OWNER, `ntp|reopen|${sid}`, { from: 'panel' });
  await nitip.tick(w.client);
  assert.equal(N.getSession(sid).status, 'open');
});

test('many people at once: nobody is lost and the card shows everyone', async () => {
  const { sid } = await open(['Ayam', 'Kopi']);
  const crowd = Array.from({ length: 30 }, (_, i) => ({ id: `2000000000000000${10 + i}`, username: `orang${i}` }));
  await Promise.all(crowd.map((u) => order(u, sid, 0, { m0: ['Paha'], o0: ['Pisah'], text: 'x'.repeat(90) })));
  assert.equal(N.people(N.getSession(sid)).length, 30);
  const card = textOf(cards.get('700'));
  assert.match(card, /30 orang, Rp 450\.000/);
  assert.ok(card.length < 4000, `card is ${card.length}`);
});

test('big menus fit in one form', async () => {
  const { sid } = await open(['Besar']);
  const { modal } = await act(ANI, `ntp|form|${sid}|0`);
  assert.deepEqual(modal.components.map((c) => c.label), ['Teh', 'Es', 'Gula', 'Es', 'Catatan']);
  assert.equal(modal.components.slice(0, 2).reduce((t, c) => t + c.component.options.length, 0), 40);
});

test('menu text round trip and refusals', () => {
  for (const m of Object.values(MENUS)) {
    const back = N.textToMenu(N.menuToText(m));
    assert.deepEqual(back.menu.items, m.items);
    assert.deepEqual(back.menu.options.map((o) => o.choices), m.options.map((o) => o.choices));
  }
  assert.match(N.textToMenu('Nasi').error, /gak kebaca/);
  assert.match(N.textToMenu('Nasi 5k\nnasi 6k').error, /dobel/);
});

test('hostile text cannot ping or break the card', async () => {
  const { sid } = await open([], { other: 'Warteg @everyone' });
  await order(ANI, sid, 0, { text: '```@everyone <@&77> **x** 5k' });
  const card = cards.get('700');
  assert.deepEqual(card.allowedMentions, { parse: [] });
  assert.doesNotMatch(textOf(card), /@everyone|<@&77>|```/);
  assert.doesNotMatch(N.shoppingText(N.getSession(sid)), /`/);
});

test('prices and deadlines as people type them', () => {
  assert.deepEqual(N.splitPrice('es teh 5k'), { name: 'es teh', price: 5000 });
  assert.deepEqual(N.splitPrice('ayam Rp 12.500'), { name: 'ayam', price: 12500 });
  assert.deepEqual(N.splitPrice('nasi 2'), { name: 'nasi 2', price: null });
  const now = Date.UTC(2026, 11, 23, 3, 0); // 10:00 WIB
  assert.equal(N.wibTime(N.parseDeadline('11.45', now)), '11:45');
  assert.equal(N.wibTime(N.parseDeadline('12', now)), '12:00');
  assert.equal(N.parseDeadline('09:00', now), null);
  assert.equal(N.parseDeadline('siang', now), null);
});

test('someone who is not in the server: picked from past bills, repeated the next day', async () => {
  const past = invoiceDb.createInvoice('1', '55', OWNER, 'Lama', '2026-01-01');
  invoiceDb.addParticipants(past.id, [{ userId: BUDI.id, username: 'Budi', amount: 15000 }, { username: 'Pak Joko', amount: 15000 }, { userId: OWNER.id, username: 'owner', amount: 1000 }]);
  const day1 = await open(['Ayam']);
  assert.ok(buttonsOf(day1.o.replies[0]).some((b) => b.label === 'Pesenin orang'));
  const panel = await act(OWNER, `ntp|people|${day1.sid}`);
  const options = json(panel.replies[0].components)[0].components[0].options;
  assert.deepEqual(options.map((x) => x.label), ['Budi', 'Pak Joko']);

  // One place, nothing to repeat: straight to the menu.
  for (const x of options) {
    const form = (await act(OWNER, `ntp|pickpast|${day1.sid}`, { values: [x.value], from: 'panel' })).modal;
    const target = form.custom_id.split('|')[4];
    await order(OWNER, day1.sid, 0, { m0: ['Paha'], o0: [] }, target, 'panel');
  }
  // By name, not as a mention that shows up as unknown.
  assert.match(textOf(cards.get('700')), /\*\*Budi\*\* \*\*15k\*\*/);
  // The bill still lands on Budi's account.
  assert.equal(N.billNames(N.getSession(day1.sid))[0].userId, BUDI.id);

  await new Promise((r) => setTimeout(r, 2));
  const day2 = await open(['Ayam']);
  for (const x of options) {
    const p = await act(OWNER, `ntp|pickpast|${day2.sid}`, { values: [x.value], from: 'panel' });
    const again = buttonsOf(p.updates[0]).find((b) => b.label === 'Ulang pesenan terakhir');
    await act(OWNER, again.custom_id, { from: 'panel' });
  }
  assert.equal(N.total(N.getSession(day2.sid)), 30000);
  assert.match((await act(ANI, `ntp|again|${day2.sid}|${BUDI.id}`)).replies[0].content, /Cuma yang buka/);
});

test('five minutes before closing the roles are pinged once, as a reply to the card', async () => {
  const { sid } = await open(['Ayam']);
  const at = (min, ageMin = 30) => N.updateSession(sid, (s) => {
    s.roles = ['55']; s.createdAt = Date.now() - ageMin * 60e3; s.deadline = Date.now() + min * 60e3; return {};
  });
  at(6); await nitip.tick(w.client);
  assert.equal(sent.length, 0);
  at(4.9); await nitip.tick(w.client); await nitip.tick(w.client);
  assert.equal(sent.length, 1);
  assert.match(sent[0].payload.content, /<@&55> Ayam tutup <t:\d+:R>/);
  assert.deepEqual(sent[0].payload.allowedMentions, { roles: ['55'] });
  assert.equal(sent[0].payload.reply.messageReference, N.getSession(sid).messageId);
  // Moved to a later time: that deadline gets its own reminder. A card opened just now does not.
  at(4.5); await nitip.tick(w.client);
  assert.equal(sent.length, 2);
  at(4, 1); await nitip.tick(w.client);
  assert.equal(sent.length, 2);
});

test('two cards closing at the same time share one reminder', async () => {
  const deadline = Date.now() + 4 * 60e3;
  for (const place of ['Ayam', 'Kopi']) {
    const { sid } = await open([place]);
    N.updateSession(sid, (s) => { s.roles = ['55']; s.createdAt = Date.now() - 30 * 60e3; s.deadline = deadline; return {}; });
  }
  await nitip.tick(w.client);
  assert.equal(sent.length, 1);
  assert.match(sent[0].payload.content, /^<@&55> Ayam, Kopi tutup/);
});

test('the reminder is deleted once its countdown is over', async () => {
  const remind = async (places, deadline = Date.now() + 4 * 60e3) => {
    const sids = [];
    for (const place of places) {
      const { sid } = await open([place]);
      N.updateSession(sid, (s) => { s.roles = ['55']; s.createdAt = Date.now() - 30 * 60e3; s.deadline = deadline; return {}; });
      sids.push(sid);
      await new Promise((r) => setTimeout(r, 2));
    }
    await nitip.tick(w.client);
    return { sids, msg: sent.at(-1).id };
  };
  // Time passes for the card and its reminder alike.
  const expire = (sid) => N.updateSession(sid, (s) => { s.deadline = s.reminder.deadline = Date.now() - 1; return {}; });

  const a = await remind(['Ayam']);
  await nitip.tick(w.client);
  assert.deepEqual(deleted, []);
  expire(a.sids[0]);
  // Discord hiccup: tried again the next minute, then never again.
  failDelete = new Error('503'); await nitip.tick(w.client);
  assert.deepEqual(deleted, []);
  failDelete = null; await nitip.tick(w.client); await nitip.tick(w.client);
  assert.deepEqual(deleted, [a.msg]);
  assert.equal(N.getSession(a.sids[0]).status, 'closed');

  // Shared by two cards: stays while one of them is still counting down.
  const b = await remind(['Ayam', 'Kopi']);
  await act(OWNER, `ntp|close|${b.sids[0]}`, { from: 'panel' }); await nitip.tick(w.client);
  assert.equal(deleted.length, 1);
  await act(OWNER, `ntp|close|${b.sids[1]}`, { from: 'panel' }); await nitip.tick(w.client);
  assert.deepEqual(deleted, [a.msg, b.msg]);

  // Moved to another time inside the reminder window: the old one goes, the new one stays.
  const c = await remind(['Ayam']);
  N.updateSession(c.sids[0], (s) => { s.deadline += 30e3; return {}; });
  await nitip.tick(w.client);
  assert.equal(deleted.at(-1), c.msg);
  assert.equal(N.getSession(c.sids[0]).reminder.messageId, sent.at(-1).id);

  // Somebody already deleted it by hand.
  expire(c.sids[0]);
  failDelete = Object.assign(new Error('Unknown Message'), { code: 10008 }); await nitip.tick(w.client);
  assert.deepEqual(N.staleReminders(), []);
});

test('recap for the seller: said the way they expect, sambel only on the chicken, one message per place', async () => {
  const { menu } = N.textToMenu('# Nasi geprek\nNasi Geprek Dada 16k\nNasi Geprek Sayap 16k\n# Ala carte\nGeprek Dada tanpa nasi 11k\nEs Teh Manis 5k\n? Jenis sambel [geprek, penyet]: Bawang, Ijo\n? Cara sambel [geprek, penyet]: Dipisah, Dicampur');
  assert.deepEqual(N.textToMenu(N.menuToText(menu)).menu, menu);
  N.saveMenu('Bunkan', menu);
  const { sid } = await open(['Bunkan', 'Kopi']);
  const form = (await act(ANI, `ntp|form|${sid}|0`)).modal;
  assert.deepEqual(form.components.map((c) => c.label).slice(0, 2), ['Nasi geprek', 'Ala carte']);
  await order(ANI, sid, 0, { m0: ['Nasi Geprek Sayap'], m1: ['Es Teh Manis'], o0: ['Ijo'], o1: ['Dicampur'] });
  await order(BUDI, sid, 0, { m0: ['Nasi Geprek Sayap'], m1: [], o0: ['Ijo'], o1: ['Dicampur'] });
  await order(OWNER, sid, 0, { m0: [], m1: ['Geprek Dada tanpa nasi'], o0: ['Bawang'], o1: ['Dipisah'] });
  let out = await act(ANI, `ntp|recap|${sid}`);
  assert.equal(out.replies[0].content, '2x Nasi Geprek Sayap Sambel Ijo CAMPUR\n\n1x Geprek Dada tanpa nasi Sambel Bawang PISAH\n\n1x Es Teh Manis');
  assert.equal(out.replies[0].ephemeral, true);
  assert.match(textOf(out.replies[0]), /4 pesenan, Rp 48\.000/);
  assert.equal(out.follow.length, 0);
  await order(BUDI, sid, 1, { text: 'x' });
  out = await act(OWNER, `ntp|recap|${sid}`, { from: 'panel' });
  assert.equal(out.follow.length, 1);
  await act(OWNER, `ntp|close|${sid}`, { from: 'panel' });
  assert.ok(buttonsOf(cards.get('700')).some((b) => b.label === 'Copy recap'));
});

test('sold out: swap for everyone, for one person, typed, or dropped', async () => {
  const { menu } = N.textToMenu('# Nasi geprek\nPaha Atas 15k\nDada 16k\nSayap 16k\n# Ala carte\nSayap aja 11k\nEs Teh 5k\n? Jenis sambel [paha, dada, sayap]: Bawang, Ijo');
  N.saveMenu('Bunkan', menu);
  const { sid } = await open(['Bunkan']);
  await order(ANI, sid, 0, { m0: ['Dada'], m1: ['Es Teh'], o0: ['Ijo'] });
  await order(BUDI, sid, 0, { m0: ['Paha Atas'], m1: [], o0: ['Bawang'], text: 'pedes' });
  await order(OWNER, sid, 0, { m0: ['Paha Atas'], m1: [], o0: ['Bawang'] });
  await act(OWNER, `ntp|close|${sid}`, { from: 'panel' });
  const sold = (fields, user = OWNER) => act(user, `ntp|sold|${sid}|0`, { fields: { gone: [], to0: [], to1: [], who: [], text: '', ...fields }, from: 'panel' });
  const has = (u) => N.linesOf(N.getSession(sid), N.findOrder(N.getSession(sid), u.id)).map((l) => `${N.lineText(l)} ${l.price}`);

  assert.match((await act(ANI, `ntp|soldform|${sid}`)).replies[0].content, /Cuma|cuma/);
  const form = (await act(OWNER, `ntp|soldform|${sid}`, { from: 'panel' })).modal;
  assert.deepEqual(form.components[0].component.options.map((x) => [x.label, x.description]), [['Dada', 'ani'], ['Es Teh', 'ani'], ['Paha Atas', 'budi, owner']]);
  // One person gets something else first, the rest follow in one go.
  await sold({ gone: ['Paha Atas'], to1: ['Sayap aja'], who: [BUDI.id] });
  assert.deepEqual(has(BUDI), ['Sayap aja (Bawang, pedes) 11000']);
  const out = await sold({ gone: ['Paha Atas', 'Dada'], to0: ['Sayap'] });
  assert.deepEqual(has(ANI), ['Es Teh 5000', 'Sayap (Ijo) 16000'].sort((a, b) => has(ANI).indexOf(a) - has(ANI).indexOf(b)));
  assert.deepEqual(has(OWNER), ['Sayap (Bawang) 16000']);
  assert.match(textOf(out.updates[0]), /Total Rp 47\.000 jadi Rp 48\.000/);
  assert.match(textOf(cards.get('700')), /Rp 48\.000/);

  assert.match((await sold({ gone: ['Sayap'], to0: ['Sayap'] })).replies[0].content, /yang habis/);
  assert.match((await sold({ gone: ['Sayap'] })).replies[0].content, /pilih satu/);
  assert.match((await sold({ gone: ['Sayap'], to0: ['Dada'], text: 'x 5k' })).replies[0].content, /pilih satu/);
  await sold({ gone: ['Es Teh'], text: 'hapus' });
  assert.deepEqual(has(ANI), ['Sayap (Ijo) 16000']);
  await sold({ gone: ['Sayap'], text: 'Ayam bakar 18k', who: [ANI.id] });
  assert.deepEqual(has(ANI), ['Ayam bakar 18000']);
  assert.deepEqual(has(OWNER), ['Sayap (Bawang) 16000']);
  // What they really wanted is still their "last order".
  assert.equal(N.lastOrder(N.getSession(sid), { userId: OWNER.id, name: 'owner' })[0].name, 'Paha Atas');
  assert.ok((await sold({ gone: ['Sayap'], to0: ['Dada'] }, ANI)).replies[0]);
  assert.deepEqual(has(OWNER), ['Sayap (Bawang) 16000']);
});

test('the card shows what each stage needs, and billing works straight from it', async () => {
  const { sid } = await open(['Ayam']);
  const labels = () => buttonsOf(cards.get('700')).map((b) => b.label);
  await order(ANI, sid, 0, { m0: ['Paha'], o0: [] });
  assert.ok(!labels().includes('Jadiin tagihan'));
  await act(OWNER, `ntp|close|${sid}`, { from: 'panel' });
  assert.deepEqual(labels(), ['Jadiin tagihan', 'Copy recap', 'Ada yang habis', 'Bayar duluan', 'Atur']);

  assert.match((await act(ANI, `ntp|billform|${sid}`)).replies[0].content, /cuma buat/);
  assert.ok((await act(OWNER, `ntp|soldform|${sid}`)).modal);
  const form = (await act(OWNER, `ntp|billform|${sid}`)).modal;
  const val = (k) => form.components.map((c) => c.component).find((c) => c.custom_id === k).value;
  await act(OWNER, `ntp|bill|${sid}`, { fields: { title: val('title'), people: val('people'), extra: '' } });
  assert.equal(N.getSession(sid).status, 'billed');
  assert.deepEqual(labels(), ['Lihat tagihan', 'Atur']);
  const inv = invoiceDb.getInvoice(N.getSession(sid).invoiceId);
  assert.equal(buttonsOf(cards.get('700'))[0].url, `https://discord.com/channels/1/${inv.channelId}/${inv.messageId}`);
  // A deleted bill leaves no dead link behind.
  fs.rmSync(path.join(dir, 'invoices.json'));
  assert.deepEqual(buttonsOf(nitip.cardPayload(N.getSession(sid))).map((b) => b.label), ['Atur']);
});

test('every bill shows four buttons, the rest sits in a private panel', async () => {
  const { handleInvoiceButton, buildInvoiceComponents } = require('../commands/invoice-simple.cjs');
  const { sid } = await open(['Ayam']);
  await order(ANI, sid, 0, { m0: ['Paha'], o0: [] });
  await act(OWNER, `ntp|close|${sid}`, { from: 'panel' });
  await act(OWNER, `ntp|bill|${sid}`, { fields: { title: 'x', people: 'ani 15k Paha', extra: '' }, from: 'panel' });
  const inv = invoiceDb.getInvoice(N.getSession(sid).invoiceId);
  const names = (components) => buttonsOf({ components }).map((b) => b.label);
  assert.deepEqual(names(sent.find((m) => m.id === inv.messageId).payload.components), ['Mark Paid', 'Bayar', 'Lihat di web', 'Atur']);
  const typed = invoiceDb.createInvoice('1', '55', OWNER, 'manual', '2026-01-01');
  assert.deepEqual(names(buildInvoiceComponents(typed.id)), ['Mark Paid', 'Bayar', 'Lihat di web', 'Atur']);

  const click = async (user, customId, action) => {
    const out = {};
    await handleInvoiceButton({ customId, user, client: w.client, guild: w.guild, message: { id: 'panel' }, reply: async (p) => { out.reply = p; }, update: async (p) => { out.update = p; } }, action);
    return out;
  };
  assert.match((await click(ANI, `invoice_atur_${inv.id}`, 'atur')).reply.content, /pembuat/);
  const panel = (await click(OWNER, `invoice_atur_${inv.id}`, 'atur')).reply;
  assert.equal(panel.ephemeral, true);
  assert.deepEqual(names(panel.components), ['Edit', 'Add', 'Delete']);
  // Deleting from the panel also clears the public bill and the link on the nitip card.
  await click(OWNER, buttonsOf(panel)[2].custom_id, 'delete');
  assert.equal(invoiceDb.getInvoice(inv.id), null);
  assert.match(cards.get(inv.messageId).content, /dihapus/);
  assert.deepEqual(buttonsOf(cards.get('700')).map((b) => b.label), ['Atur']);
});

test('the Kyou server only picks from its own short list', async () => {
  const item = { items: [{ name: 'Nasi', price: 10000 }], options: [] };
  N.saveMenu('Nasi Padang Alpha Store', item);
  N.saveMenu('Ayam Geprek Alpha Store', item);
  N.saveMenu('Mie Ayam Pangeran Alpha Store', item); // offered on both
  const offered = async (guildId) => {
    let modal;
    await nitip.handleNitip({ guildId, showModal: async (m) => { modal = m.toJSON(); } });
    return modal.components[0].component.options.map((o) => o.value);
  };
  assert.deepEqual(await offered('1296404516857708576'), ['Nasi Padang Alpha Store', 'Ayam Geprek Alpha Store', 'Mie Ayam Pangeran Alpha Store']);
  assert.deepEqual((await offered('1')).sort(), ['Ayam', 'Besar', 'Kopi', 'Mie Ayam Pangeran Alpha Store']);

  // The same list when the places are changed later.
  const { sid } = await open(['Nasi Padang Alpha Store']);
  N.updateSession(sid, (s) => { s.guildId = '1296404516857708576'; return {}; });
  const setup = await act(OWNER, `ntp|setupform|${sid}`, { from: 'panel' });
  assert.deepEqual(setup.modal.components[0].component.options.map((o) => o.value), ['Nasi Padang Alpha Store', 'Ayam Geprek Alpha Store', 'Mie Ayam Pangeran Alpha Store']);
});

test('saved people can be picked before the server has any bill, and only once after', async () => {
  const { sid } = await open(['Ayam']);
  const db = N.readDB();
  db.people = { 1: [{ userId: OWNER.id, name: 'Bos' }, { userId: BUDI.id, name: 'Budi' }, { userId: ANI.id, name: 'Ani' }], 2: [{ userId: '9', name: 'Other server' }] };
  fs.writeFileSync(process.env.NITIP_DB_PATH, JSON.stringify(db));
  const names = async () => json((await act(OWNER, `ntp|people|${sid}`)).replies[0].components)[0].components[0].options;
  const options = await names();
  assert.deepEqual(options.map((x) => x.label), ['Budi', 'Ani']); // the opener orders on the card

  const past = invoiceDb.createInvoice('1', '55', OWNER, 'Lama', '2026-01-01');
  invoiceDb.addParticipants(past.id, [{ userId: BUDI.id, username: 'budi_handle', amount: 15000 }, { username: 'Pak Joko', amount: 15000 }]);
  assert.deepEqual((await names()).map((x) => x.label), ['Budi', 'Ani', 'Pak Joko']);

  const form = (await act(OWNER, `ntp|pickpast|${sid}`, { values: [options[0].value], from: 'panel' })).modal;
  await order(OWNER, sid, 0, { m0: ['Paha'], o0: [] }, form.custom_id.split('|')[4], 'panel');
  assert.equal(N.billNames(N.getSession(sid))[0].userId, BUDI.id);
  assert.equal(N.readDB().people['1'].length, 3);
});

test('change an order: own from the card, someone else\'s by the opener, custom lines too', async () => {
  const { sid } = await open(['Ayam', 'Kopi', 'Warung']);
  const S = () => N.getSession(sid);
  const has = (u) => N.findOrder(S(), u).lines.map((l) => `${N.lineText(l)} ${l.price}`);
  const comp = (m, k) => m.components.map((c) => c.component).find((c) => c.custom_id === k);
  const picked = (m, k) => comp(m, k).options.filter((o) => o.default).map((o) => o.value);
  const save = (user, m, fields, from = 'panel') => act(user, m.custom_id, { fields: { m0: [], o0: [], text: '', ...fields }, from });

  assert.match((await act(ANI, `ntp|change|${sid}`)).replies[0].content, /belum pesen/);
  await order(ANI, sid, 0, { m0: ['Paha'], o0: ['Pisah'], text: 'extra bawang' });
  assert.ok(buttonsOf(cards.get('700')).some((b) => b.label === 'Ubah pesenan'));

  // One line: straight to the form, filled in with what it is now.
  const form = (await act(ANI, `ntp|change|${sid}`)).modal;
  assert.deepEqual([picked(form, 'm0'), picked(form, 'o0'), comp(form, 'text').value], [['Paha'], ['Pisah'], 'extra bawang']);
  const done = await save(ANI, form, { m0: ['Dada'], o0: ['Campur'], text: 'extra bawang goreng' }, 'card');
  assert.match(textOf(done.replies[0]), /Diubah/);
  assert.deepEqual(has(ANI.id), ['Dada (Campur, extra bawang goreng) 16000']);
  assert.match(textOf(cards.get('700')), /\*\*16k\*\* Dada/);
  // The same form again is out of date and must not touch the new line.
  assert.match((await save(ANI, form, { m0: ['Paha'] })).replies[0].content, /udah berubah/);
  assert.equal(N.lastOrder(S(), { userId: ANI.id, name: 'ani' })[0].name, 'Dada');

  // Several lines: pick one, the other stays.
  await order(ANI, sid, 1, { m0: ['Latte'] });
  const panel = (await act(ANI, `ntp|change|${sid}`)).replies[0];
  const select = all(json(panel.components)).find((c) => c.placeholder === 'Ubah yang mana?');
  assert.deepEqual(select.options.map((o) => o.label), ['Dada (Campur, extra bawang goreng)', 'Latte']);
  const second = (await act(ANI, select.custom_id, { values: [select.options[1].value], from: 'panel' })).modal;
  await save(ANI, second, { m0: ['Latte'], text: 'less sugar' });
  assert.deepEqual(has(ANI.id), ['Dada (Campur, extra bawang goreng) 16000', 'Latte (less sugar) 10000']);
  // Nothing picked and the old note still there is not an order called "less sugar".
  const third = (await act(ANI, `ntp|edit|${sid}|${ANI.id}|1|${N.lineTag(N.findOrder(S(), ANI.id).lines[1])}`, { from: 'panel' })).modal;
  assert.match((await save(ANI, third, { text: 'less sugar' })).replies[0].content, /Pilih menunya/);

  // The opener is asked whose; nobody else can touch it.
  await act(OWNER, `ntp|guest|${sid}`, { fields: { name: 'Joko' }, from: 'panel' });
  await order(OWNER, sid, 2, { text: 'nasi ayam 17k' }, 'g1', 'panel');
  const whose = json((await act(OWNER, `ntp|change|${sid}`)).replies[0].components)[0].components[0];
  assert.deepEqual(whose.options.map((o) => o.label), ['ani', 'Joko']);
  const his = (await act(OWNER, whose.custom_id, { values: ['g1'], from: 'panel' })).updates[0];
  const btn = buttonsOf(his).find((b) => b.label === 'Ubah pesenan');
  assert.match((await act(BUDI, btn.custom_id)).replies[0].content, /Cuma yang buka/);
  const custom = (await act(OWNER, btn.custom_id, { from: 'panel' })).modal;
  assert.equal(comp(custom, 'text').value, 'nasi ayam 17k');
  await save(OWNER, custom, { text: 'nasi jeruk ayam 18k' });
  assert.deepEqual(has('g1'), ['nasi jeruk ayam 18000']);

  await act(OWNER, `ntp|close|${sid}`, { from: 'panel' });
  assert.match((await act(ANI, `ntp|change|${sid}`)).replies[0].content, /udah ditutup/);
  assert.ok(!buttonsOf(cards.get('700')).some((b) => b.label === 'Ubah pesenan'));
});

test('change an order: a new pick wins in a split menu, options that no longer fit go', async () => {
  const { menu } = N.textToMenu('# Nasi geprek\nPaha 15k\nDada 16k\n# Minum\nEs Teh 5k\nJeruk 6k\n? Sambel [paha, dada]: Bawang, Ijo');
  N.saveMenu('Bunkan', menu);
  const { sid } = await open(['Bunkan']);
  const lines = () => N.findOrder(N.getSession(sid), ANI.id).lines;
  const edit = async (fields) => act(ANI, `ntp|editsave|${sid}|${ANI.id}|0|${N.lineTag(lines()[0])}`, { fields: { m0: [], m1: [], o0: [], text: '', ...fields }, from: 'panel' });
  await order(ANI, sid, 0, { m0: ['Paha'], m1: [], o0: ['Ijo'] });
  assert.match((await edit({ m0: ['Dada'], m1: ['Jeruk'] })).replies[0].content, /satu menu aja/);
  await edit({ m0: ['Paha'], m1: ['Es Teh'], o0: ['Ijo'] });
  assert.deepEqual(lines().map(N.lineText), ['Es Teh']);
  await edit({ text: 'es kelapa 8k' });
  assert.deepEqual(lines().map((l) => [l.name, l.price]), [['es kelapa', 8000]]);
  await edit({ m0: ['Dada'], text: 'es kelapa 8k' });
  assert.deepEqual(lines().map((l) => [N.lineText(l), l.price]), [['Dada', 16000]]);
});

test('typing a name that is linked to an account bills that account', async () => {
  fs.writeFileSync(process.env.PAYMENT_DB_PATH, JSON.stringify({ payments: {}, nameLinks: { budi: { discordId: BUDI.id, discordUsername: 'budi', aliases: [] } } }));
  const { sid } = await open(['Ayam']);
  await act(OWNER, `ntp|guest|${sid}`, { fields: { name: 'Budi' }, from: 'panel' });
  await order(OWNER, sid, 0, { m0: ['Paha'], o0: [] }, BUDI.id, 'panel');
  assert.match(textOf(cards.get('700')), /\*\*Budi\*\* \*\*15k\*\*/);
  assert.equal(N.billNames(N.getSession(sid))[0].userId, BUDI.id);
  fs.rmSync(process.env.PAYMENT_DB_PATH);
});

// ---------- following the chat ----------
const talk = (count, by = 'someone') => { for (let k = 0; k < count; k++) chat.push({ id: nextId(), by }); };
const cardsSent = () => sent.filter((m) => m.payload.flags & MessageFlags.IsComponentsV2);

test('an open card moves under the chat once three messages bury it, without pinging', async () => {
  const { sid } = await open(['Ayam'], { roles: ['77'] });
  talk(2); await nitip.tick(w.client);
  assert.equal(cardsSent().length, 0);
  talk(1); await nitip.tick(w.client); await nitip.tick(w.client);
  assert.equal(cardsSent().length, 1); // once, not every minute
  const [card] = cardsSent();
  assert.deepEqual(card.payload.allowedMentions, { parse: [] });
  assert.ok(card.payload.flags & MessageFlags.SuppressNotifications);
  assert.equal(N.getSession(sid).messageId, card.id);
  // The message that pinged stays, still naming the role, and links to the card.
  assert.deepEqual(deleted, []);
  assert.match(textOf(cards.get('700')), new RegExp(`<@&77>[^]*/1/55/${card.id}`));
  assert.deepEqual(cards.get('700').allowedMentions, { roles: ['77'] });
  assert.equal(buttonsOf(cards.get('700')).length, 0);
  // Buried again: the copy in between is deleted, and the link follows.
  talk(3); await nitip.tick(w.client);
  assert.deepEqual(deleted, [card.id]);
  const last = N.getSession(sid).messageId;
  assert.match(textOf(cards.get('700')), new RegExp(`/55/${last}`));
  await order(ANI, sid, 0, { m0: ['Paha'] });
  assert.deepEqual(cards.get(last).allowedMentions, { parse: [] });
});

test('an order moves a buried card at once, shows the order, and later edits go to the new card', async () => {
  const { sid } = await open(['Ayam']);
  await order(ANI, sid, 0, { m0: ['Paha'] });
  assert.equal(cardsSent().length, 0); // nothing below: edited in place
  assert.match(textOf(cards.get('700')), /Paha/);
  talk(5);
  await Promise.all([order(BUDI, sid, 0, { m0: ['Dada'] }), order(OWNER, sid, 0, { m0: ['Paha'] })]);
  assert.equal(cardsSent().length, 1);
  const { messageId } = N.getSession(sid);
  assert.match(textOf(cards.get(messageId) || cardsSent()[0].payload), /3 orang/);
});

test('an order on the first card keeps its role mention', async () => {
  const { sid } = await open(['Ayam'], { roles: ['77'] });
  await order(ANI, sid, 0, { m0: ['Paha'] });
  assert.deepEqual(cards.get('700').allowedMentions, { roles: ['77'] });
});

test('a card without roles leaves nothing behind when it moves', async () => {
  const { sid } = await open(['Ayam']);
  talk(3); await nitip.tick(w.client);
  assert.deepEqual(deleted, ['700']);
  assert.equal(N.getSession(sid).pingCard, undefined);
  assert.equal(N.getSession(sid).oldCards, undefined);
});

test('a closed card, or one somebody deleted, is not posted again', async () => {
  const { sid } = await open(['Ayam']);
  talk(5);
  await act(OWNER, `ntp|close|${sid}`, { from: 'panel' }); await nitip.tick(w.client);
  const b = await open(['Kopi']);
  deleted.push('700'); talk(5); await nitip.tick(w.client);
  assert.equal(cardsSent().length, 0);
  assert.equal(N.getSession(b.sid).messageId, '700');
});

test('several open cards do not bury each other', async () => {
  for (let k = 0; k < 4; k++) await open(['Ayam']);
  Object.values(N.readDB().sessions).forEach((s) => N.updateSession(s.id, (x) => { x.messageId = nextId(); chat.push({ id: x.messageId, by: 'siggy' }); return {}; }));
  talk(3); await nitip.tick(w.client);
  const after = cardsSent().length;
  await nitip.tick(w.client); await nitip.tick(w.client);
  assert.equal(after, 4);
  assert.equal(cardsSent().length, 4);
});

test('if posting fails the old card is still updated; if deleting fails it is retried', async () => {
  const { sid } = await open(['Ayam']);
  talk(4); failSend = true;
  await order(ANI, sid, 0, { m0: ['Paha'] });
  assert.match(textOf(cards.get('700')), /Paha/);
  assert.deepEqual(deleted, []);
  failSend = false; failDelete = new Error('503');
  await nitip.tick(w.client);
  assert.deepEqual(N.getSession(sid).oldCards, ['700']);
  failDelete = null; await nitip.tick(w.client);
  assert.deepEqual(deleted, ['700']);
  assert.equal(cardsSent().length, 1);
});

test('a card left open for hours stops following the chat', async () => {
  const { sid } = await open(['Ayam']);
  N.updateSession(sid, (s) => { s.createdAt = Date.now() - 7 * 3600e3; return {}; });
  talk(9); await nitip.tick(w.client);
  assert.equal(cardsSent().length, 0);
});

const PADANG = '# Nasi\nNasi Putih 6k\nNasi Kikil 22k\nNasi Ayam 17k\n? Kuah: Banyak, Dikit';
const padang = () => { N.saveMenu('Padang', N.textToMenu(PADANG).menu); return open(['Padang', 'Warung']); };
const has = (sid, key) => N.findOrder(N.getSession(sid), key).lines.map((l) => `${N.lineText(l)} ${l.price}`);

test('extras in the note are counted all the way to the bill', async () => {
  const { sid } = await padang();
  const a = await order(ANI, sid, 0, { m0: ['Nasi Kikil'], o0: ['Banyak'], text: '+5k perkedel' });
  assert.match(textOf(a.replies[0]), /Total \*\*Rp 27\.000/);
  assert.deepEqual(has(sid, ANI.id), ['Nasi Kikil (Banyak) 22000', '+ Perkedel 5000']);
  // One note over two dishes: the extra counts once.
  await order(BUDI, sid, 0, { m0: ['Nasi Ayam', 'Nasi Kikil'], o0: [], text: 'pedes, tambah nasi' });
  assert.deepEqual(has(sid, BUDI.id), ['Nasi Ayam (pedes) 17000', 'Nasi Kikil (pedes) 22000', '+ Nasi Putih 6000']);
  assert.match(textOf(cards.get('700')), /\*\*27k\*\* Nasi Kikil \\\(Banyak\\\) \+ Perkedel/);
  assert.doesNotMatch(textOf(cards.get('700')), /Belum kehitung/);
  // The seller hears which dish it goes on when there is just one.
  const recap = N.sellerRecap(N.getSession(sid))[0];
  assert.deepEqual(recap.text.split('\n\n').sort(), ['1x + Nasi Putih', '1x Nasi Ayam (pedes)', '1x Nasi Kikil (pedes)', '1x Nasi Kikil Banyak + Perkedel']);
  assert.equal(recap.total, 72000);

  await act(OWNER, `ntp|close|${sid}`, { from: 'panel' });
  const people = (await act(OWNER, `ntp|billform|${sid}`, { from: 'panel' })).modal.components[1].component.value;
  assert.match(people, /^ani 27k Nasi Kikil \(Banyak\) \+ Perkedel\nbudi 45k /);
  await act(OWNER, `ntp|bill|${sid}`, { from: 'panel', fields: { title: 'Padang', people, extra: '' } });
  assert.deepEqual(Object.values(invoiceDb.readDB().invoices)[0].participants.map((p) => p.amount), [27000, 45000]);

  // The next day the price is known.
  const next = await open(['Padang']);
  await order(ANI, next.sid, 0, { m0: ['Nasi Ayam'], o0: [], text: 'nambah perkedel' });
  assert.deepEqual(has(next.sid, ANI.id), ['Nasi Ayam 17000', '+ Perkedel 5000']);
});

test('an extra nobody knows the price of: shown, priced once by the opener, counted for everyone', async () => {
  const { sid } = await padang();
  const a = await order(ANI, sid, 0, { m0: ['Nasi Ayam'], o0: [], text: 'pedes, tambah telor' });
  assert.match(textOf(a.replies[0]), /Belum kehitung: tambah telor/);
  await order(BUDI, sid, 0, { m0: ['Nasi Ayam', 'Nasi Kikil'], o0: [], text: 'tambah telor' });
  await order(OWNER, sid, 0, { m0: ['Nasi Ayam'], o0: [], text: 'tambah kerupuk' });
  await act(OWNER, `ntp|close|${sid}`, { from: 'panel' });
  const card = cards.get('700');
  assert.match(textOf(card), /Belum kehitung: ani, budi \\\(tambah telor\\\), owner \\\(tambah kerupuk\\\)/);
  const btn = buttonsOf(card).find((b) => b.label === 'Hitung tambahan');
  assert.match((await act(ANI, btn.custom_id)).replies[0].content, /Ini cuma buat/);
  const form = (await act(OWNER, btn.custom_id)).modal;
  assert.deepEqual(form.components.map((c) => c.label), ['tambah telor: ani, budi', 'tambah kerupuk: owner']);
  const [telor, kerupuk] = form.components.map((c) => c.component.custom_id);
  assert.match((await act(OWNER, form.custom_id, { fields: { [telor]: 'lima', [kerupuk]: '' } })).replies[0].content, /gak kebaca/);
  const done = await act(OWNER, form.custom_id, { fields: { [telor]: '5k', [kerupuk]: '0' } });
  assert.match(textOf(done.replies[0]), /Total Rp 73\.000 jadi Rp 83\.000/);
  assert.deepEqual(has(sid, ANI.id), ['Nasi Ayam (pedes) 17000', '+ Telor 5000']);
  assert.deepEqual(has(sid, BUDI.id), ['Nasi Ayam 17000', 'Nasi Kikil 22000', '+ Telor 5000']);
  assert.deepEqual(has(sid, OWNER.id), ['Nasi Ayam (tambah kerupuk) 17000']);
  assert.doesNotMatch(textOf(cards.get('700')), /Belum kehitung/);
  // The same form sent again adds nothing.
  assert.match((await act(OWNER, form.custom_id, { fields: { [telor]: '5k', [kerupuk]: '0' } })).replies[0].content, /udah berubah/);
  assert.equal(N.total(N.getSession(sid)), 83000);
});

test('an order from before extras were read: saving the form or the price form counts it', async () => {
  const { sid } = await padang();
  const old = (note) => N.updateSession(sid, (s) => { s.orders = [{ key: ANI.id, userId: ANI.id, name: 'ani', lines: [{ place: 'Padang', name: 'Nasi Kikil', price: 22000, qty: 1, opts: [], note }] }]; return {}; });
  old('+5k perkedel');
  const [x] = N.uncounted(N.getSession(sid));
  assert.deepEqual([x.text, x.price], ['+5k perkedel', 5000]);
  const form = (await act(ANI, `ntp|change|${sid}`)).modal;
  await act(ANI, form.custom_id, { fields: { m0: ['Nasi Kikil'], o0: [], text: '+5k perkedel' } });
  assert.deepEqual(has(sid, ANI.id), ['Nasi Kikil 22000', '+ Perkedel 5000']);
  old('tambah nasi sama perkedel');
  const list = N.uncounted(N.getSession(sid));
  assert.deepEqual(list.map((y) => [y.text, y.price]), [['tambah Nasi Putih', 6000], ['tambah perkedel', null]]);
  N.countExtras(sid, OWNER.id, { [list[0].id]: 6000, [list[1].id]: 5000 });
  assert.deepEqual(has(sid, ANI.id), ['Nasi Kikil 22000', '+ Nasi Putih 6000', '+ Perkedel 5000']);
  assert.deepEqual(N.uncounted(N.getSession(sid)), []);
});

test('typed orders: several prices in one line are several orders, a name with a plus is not', async () => {
  const { sid } = await padang();
  await order(ANI, sid, 1, { text: 'nasi ayam 17k, pedes, perkedel 5k\nbakso + tahu 20k\nsoto, gak pake kol 15k' });
  assert.deepEqual(has(sid, ANI.id), ['nasi ayam (pedes) 17000', 'perkedel 5000', 'bakso + tahu 20000', 'soto, gak pake kol 15000']);
  await order(BUDI, sid, 0, { m0: [], o0: [], text: '+5k perkedel' });
  assert.deepEqual(has(sid, BUDI.id), ['+ Perkedel 5000']);
  await order(BUDI, sid, 0, { m0: [], o0: [], text: 'tambah kerupuk' });
  assert.deepEqual(has(sid, BUDI.id), ['+ Perkedel 5000', '+ kerupuk null']);
  // An extra can be changed like any other line, and repeated.
  await act(BUDI, `ntp|editsave|${sid}|${BUDI.id}|0|${N.lineTag(N.findOrder(N.getSession(sid), BUDI.id).lines[0])}`, { fields: { m0: [], o0: [], text: '+ Perkedel 6k' }, from: 'panel' });
  assert.equal(has(sid, BUDI.id)[0], '+ Perkedel 6000');
});
