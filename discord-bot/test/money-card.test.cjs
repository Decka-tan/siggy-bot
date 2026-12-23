const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { setupLedgerEnv, resetLedger, wibAt } = require('./helpers.cjs');

setupLedgerEnv();
const fin = require('../lib/bca-finance.cjs');
const { incomingCard } = require('../lib/bca-notif.cjs');
const { card, cardText, handleCategory, md, CATEGORY } = require('../lib/money-card.cjs');
const OWNER = process.env.BCA_OWNER_ID;

test.beforeEach(() => resetLedger());

// Every name and amount is invented.
const TX = { id: 'm1', at: wibAt('2026-12-08', 9), type: 'Transfer to BCA Account', payee: 'ANDI CONTOH', amount: 25000, ok: true, status: 'Successful', remarks: null, category: 'Transfer' };
const parts = (payload) => payload.components[0].toJSON().components;
const menuOf = (payload) => parts(payload).flatMap((c) => c.components || []).find((c) => c.options);

test('a payment card: banner first, then who, facts and a menu for the category', () => {
  const p = fin.txCard(TX);
  assert.equal(p.flags, 32768); // Components V2
  assert.equal(p.content, undefined); // Discord refuses content next to it
  assert.deepEqual(p.allowedMentions, { parse: [] });
  const [banner] = parts(p);
  assert.match(banner.items[0].media.url, /assets\/money\/out\.png$/);
  const text = cardText(p);
  assert.match(text, /### -Rp25\.000\nKe \*\*ANDI CONTOH\*\*/);
  assert.match(text, /\*\*Jenis\*\* Transfer to BCA Account\n\*\*Kategori\*\* Transfer\n\*\*Jam\*\* 8 Des/);
  const menu = menuOf(p);
  assert.equal(menu.placeholder, 'Ganti kategori');
  assert.ok(!menu.options.some((o) => o.label === 'Transfer')); // already in it
  assert.equal(menu.options.at(-1).label, 'Kategori baru');
  assert.doesNotMatch(text, /kat </); // nothing to type
  assert.doesNotMatch(text, /Catatan|⚠️|undefined|null/);
});

test('a payment card: no category yet, a failed payment, a note', () => {
  assert.equal(menuOf(fin.txCard({ ...TX, category: null })).placeholder, 'Pilih kategori');
  const text = cardText(fin.txCard({ ...TX, ok: false, status: 'Failed', category: null, remarks: 'patungan' }));
  assert.match(text, /⚠️ Failed/);
  assert.match(text, /\*\*Kategori\*\* belum ada/);
  assert.match(text, /\*\*Catatan\*\* patungan/);
});

test('names cannot break the layout, ping anyone or make the card too big', () => {
  const evil = '**x** <@123> [klik](https://jahat.example) `y`\n### besar';
  const text = cardText(fin.txCard({ ...TX, payee: evil, remarks: evil, type: '', category: evil }));
  assert.doesNotMatch(text, /(?<!\\)<@|(?<!\\)\]\(|\n### besar/);
  for (const p of [fin.txCard({ ...TX, payee: '😀'.repeat(5000), remarks: '*'.repeat(5000) }), card('new', ['a'.repeat(9000), 'b'.repeat(9000), 'c'])]) {
    assert.ok(cardText(p).length <= 4000);
    parts(p); // discord.js validates while building the JSON
  }
  assert.equal(md(null), '');
  assert.match(cardText(fin.txCard({ ...TX, payee: '' })), /tanpa nama/);
});

test('an incoming card: sender, or the notification text when there is none', () => {
  const row = { amount: 100000, at: wibAt('2026-12-24', 10), day: '2026-12-24', dir: 'in', party: 'BUDI SANTOSO', named: true, desc: null };
  const named = incomingCard({ ...fin, suggestBillMatches: () => [] }, row, row.at);
  assert.match(parts(named)[0].items[0].media.url, /assets\/money\/in\.png$/);
  assert.match(cardText(named), /### \+Rp100\.000\nDari \*\*BUDI SANTOSO\*\*/);
  assert.doesNotMatch(cardText(named), /Saldo/); // no bank balance known
  assert.match(cardText(incomingCard({ ...fin, suggestBillMatches: () => [] }, { ...row, named: false, desc: 'You received IDR' }, row.at)), /Isi notifnya: You received IDR/);
});

test('every banner a card links to is in the repo', () => {
  for (const kind of ['in', 'out', 'new']) {
    const { url } = parts(card(kind, ['x']))[0].items[0].media;
    assert.ok(fs.existsSync(path.join(__dirname, '..', url.split('/discord-bot/')[1])), kind);
  }
});

function click(values, { user = OWNER, id = TX.id, typed = null } = {}) {
  const out = {};
  return { out, i: {
    customId: CATEGORY + id, user: { id: user }, values, isModalSubmit: () => typed !== null, fields: { getTextInputValue: () => typed },
    reply: async (m) => { out.reply = m; }, update: async (m) => { out.update = m; }, showModal: async (m) => { out.modal = m.toJSON(); },
  } };
}
const inLedger = (...txs) => fin._updateLedger((l) => { l.txs.push(...txs); });

test('picking a category changes the card in place and is remembered for that payee', async () => {
  inLedger({ ...TX, id: 'old', payee: 'WARUNG XYZ', category: null }, { ...TX, payee: 'WARUNG XYZ', category: null });
  const { i, out } = click(['c:Makan']);
  await handleCategory(i);
  assert.match(cardText(out.update), /\*\*Kategori\*\* Makan/);
  assert.match(cardText(out.update), /Berikutnya ke WARUNG XYZ otomatis masuk Makan, 1 transaksi lama ikut/);
  assert.equal(out.update.flags, 32768);
  assert.deepEqual(fin.loadLedger().txs.map((t) => t.category), ['Makan', 'Makan']);
});

test('a category that is not in the menu yet goes through a form', async () => {
  inLedger(TX);
  const ask = click(['new']);
  await handleCategory(ask.i);
  assert.equal(ask.out.modal.custom_id, CATEGORY + TX.id);
  assert.equal(fin.loadLedger().txs[0].category, 'Transfer'); // nothing changed yet
  const blank = click(null, { typed: '   ' });
  await handleCategory(blank.i);
  assert.match(blank.out.reply.content, /kosong/);
  assert.equal(fin.loadLedger().txs[0].category, 'Transfer');
  const { i, out } = click(null, { typed: 'Servis Motor' });
  await handleCategory(i);
  assert.match(cardText(out.update), /\*\*Kategori\*\* Servis Motor/);
  assert.ok(menuOf(fin.txCard({ ...TX, category: null })).options.some((o) => o.label === 'Servis Motor'));
});

test('the menu is the owner\'s only, and survives a vanished row and a long category list', async () => {
  inLedger(TX);
  const stranger = click(['c:Makan'], { user: '999' });
  await handleCategory(stranger.i);
  assert.match(stranger.out.reply.content, /pemilik/);
  assert.equal(fin.loadLedger().txs[0].category, 'Transfer');
  const gone = click(['c:Makan'], { id: 'nope' });
  await handleCategory(gone.i);
  assert.match(gone.out.reply.content, /gak ada/);
  inLedger(...Array.from({ length: 40 }, (_, n) => ({ ...TX, id: `x${n}`, category: `Kategori nomor ${n}` })));
  const { options } = menuOf(fin.txCard(TX));
  assert.equal(options.length, 25);
  assert.equal(options.at(-1).value, 'new');
});
