// Extras in a note, as people type them. Places and prices are made up.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readNote, parts } = require('../lib/order-extras.cjs');

const menu = { items: [['Nasi Putih', 6000], ['Nasi Rendang', 18000], ['Tahu Goreng', 3000], ['Extra bakso (2 pcs)', 5000], ['Rendang', 10000], ['+ Rendang', 5000], ['Es Teh Manis', 5000], ['Es Teh Tarik', 8000]].map(([name, price]) => ({ name, price })) };
const last = (n) => (n.toLowerCase() === '+ telor' ? 4000 : null);
const read = (t) => {
  const r = readNote(t, menu, last);
  return [r.note, r.extras.map((x) => `${x.qty}x${x.name}${x.add ? '*' : ''} ${x.price}`), r.open.map((o) => o.text)];
};

test('an extra with a price counts, however it is written', () => {
  for (const t of ['+5k perkedel', '+ 5k perkedel', '+perkedel 5k', 'perkedel 5k', 'tambah perkedel 5k', 'nambah perkedel 5.000', 'perkedel +5k', 'minta tambah perkedel 5rb ya', '5k perkedel']) {
    assert.deepEqual(read(t), ['', ['1x+ Perkedel 5000'], []], t);
  }
  assert.deepEqual(read('gak pake sayur, perkedel 5,5k'), ['gak pake sayur', ['1x+ Perkedel 5500'], []]);
  assert.deepEqual(read('less ice +5k perkedel + kerupuk 2k'), ['less ice', ['1x+ Perkedel 5000', '1x+ Kerupuk 2000'], []]);
});

test('without a price: the menu, then what it cost last time', () => {
  assert.deepEqual(read('tambah nasi'), ['', ['1xNasi Putih* 6000'], []]);
  assert.deepEqual(read('tambah nasi satu ya'), ['', ['1xNasi Putih* 6000'], []]);
  assert.deepEqual(read('tambah 2 nasi'), ['', ['2xNasi Putih* 6000'], []]);
  assert.deepEqual(read('+ rendang'), ['', ['1x+ Rendang 5000'], []]);
  assert.deepEqual(read('extra bakso'), ['', ['1xExtra bakso (2 pcs)* 5000'], []]);
  assert.deepEqual(read('tambah tahu'), ['', ['1xTahu Goreng* 3000'], []]);
  assert.deepEqual(read('tambah telor'), ['', ['1x+ Telor 4000'], []]);
  assert.deepEqual(read('pedes tambah nasi'), ['pedes', ['1xNasi Putih* 6000'], []]);
});

test('no price anywhere: reported, never guessed', () => {
  assert.deepEqual(read('tambah perkedel'), ['tambah perkedel', [], ['tambah perkedel']]);
  assert.deepEqual(read('tambah es teh'), ['tambah es teh', [], ['tambah es teh']]); // two on the menu
  assert.deepEqual(read('tambah nasi sama perkedel'), ['tambah perkedel', ['1xNasi Putih* 6000'], ['tambah perkedel']]);
  assert.deepEqual(read('+5 perkedel'), ['+5 perkedel', [], ['+5 perkedel']]);
  assert.deepEqual(read('+5k'), ['+5k', [], ['+5k']]);
  assert.deepEqual(read('kalo ada tambah nasi'), ['kalo ada tambah nasi', [], ['kalo ada tambah nasi']]);
  assert.deepEqual(read('yang 17k'), ['yang 17k', [], ['yang 17k']]);
});

test('a plain note stays exactly that', () => {
  for (const t of ['Mozarella klo ad', 'extra bawang goreng, kalo chili oil gaada, sambel bawang', 'komplit', 'minta bumbu rendang,', 'less ice', 'ak bayar skrng yang ini',
    'Gak pake sambel. minta bumbu rendang sama kuah', 'gw bayar 50k', 'uangnya 20k', 'jangan tambah nasi', 'gak usah tambah nasi', 'tambah sambel', 'level 5', 'nasi 2', '']) {
    assert.deepEqual(read(t), [t, [], []], t);
  }
});

test('a comma inside a price does not cut the note', () => assert.deepEqual(parts('nasi 5,5k,es 3k, pedes'), ['nasi 5,5k', 'es 3k', 'pedes']));
