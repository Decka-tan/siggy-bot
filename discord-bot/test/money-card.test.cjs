const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { setupLedgerEnv, resetLedger, wibAt } = require('./helpers.cjs');

setupLedgerEnv();
const fin = require('../lib/bca-finance.cjs');
const { incomingCard } = require('../lib/bca-notif.cjs');
const { card, cardText, md } = require('../lib/money-card.cjs');

test.beforeEach(() => resetLedger());

// Every name and amount is invented.
const TX = { id: 'm1', at: wibAt('2026-12-08', 9), type: 'Transfer to BCA Account', payee: 'ANDI CONTOH', amount: 25000, ok: true, status: 'Successful', remarks: null, category: 'Transfer' };
const parts = (payload) => payload.components[0].toJSON().components;

test('a payment card: banner first, then who, facts and how to change the category', () => {
  const p = fin.txCard(TX);
  assert.equal(p.flags, 32768); // Components V2
  assert.equal(p.content, undefined); // Discord refuses content next to it
  assert.deepEqual(p.allowedMentions, { parse: [] });
  const [banner] = parts(p);
  assert.match(banner.items[0].media.url, /assets\/money\/out\.png$/);
  const text = cardText(p);
  assert.match(text, /### -Rp25\.000\nKe \*\*ANDI CONTOH\*\*/);
  assert.match(text, /\*\*Jenis\*\* Transfer to BCA Account\n\*\*Kategori\*\* Transfer\n\*\*Jam\*\* 8 Des/);
  assert.match(text, /ganti kategori/);
  assert.doesNotMatch(text, /Catatan|⚠️|undefined|null/);
});

test('a payment card: no category yet, a failed payment, a note', () => {
  const text = cardText(fin.txCard({ ...TX, ok: false, status: 'Failed', category: null, remarks: 'patungan' }));
  assert.match(text, /⚠️ Failed/);
  assert.match(text, /\*\*Kategori\*\* belum ada/);
  assert.match(text, /\*\*Catatan\*\* patungan/);
  assert.match(text, /ngasih kategori/);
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
