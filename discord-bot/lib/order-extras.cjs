/**
 * Extras people write in the note of an order: "+5k perkedel", "tambah nasi", "gak pake sayur, perkedel 5k".
 * Pure text work: the menu and the prices of earlier extras are handed in.
 *
 * An extra counts when it has a price: the one that was typed, the menu's, or what it cost last time.
 * One without a price is reported as `open` and never guessed, because a wrong guess lands on a bill.
 */
const { parseAmount } = require('../utils/amount-parse.cjs');

const MIN_PRICE = 500; // "tambah 2 nasi" is a count
const PRICE = '(?:rp\\.?\\s*)?\\d[\\d.,]*\\s*(?:k|rb|ribu)?';
const ADD = /^(?:(?:minta|mau|tolong|sama|dan)\s+)*(\+|(?:tambah(?:in|an)?|nambah(?:in)?|plus|ekstra|extra)(?![\w]))\s*/i;
const TAIL = /\s+(?:ya+|dong|deh|bang|kak|pls|please|aja|satu|1|porsi)$/i;
// Money that is not food, wishes and refusals: "gw bayar 50k", "yang 17k", "kalo ada".
const MONEY = /\b(?:ba?ya?r|uang\w*|duit\w*|kembali\w*|total|tf|transfer|dp|h?utang|qris|cash|gopay|ovo|dana|saldo|deposit|diskon|promo|budget|maks?|max|ongkir|parkir)\b/i;
const UNSURE = /\b(?:kalo|klo|kalau|kl|yang|yg|ganti|jadi|harga(?:nya)?|udah|sudah|dah|aja|atau|kurang\w*)\b/i;
const NOT = /\b(?:jangan|jgn|gak|ga|gk|nggak|ngga|enggak|usah|tanpa)\b/i;
// Asked for all the time and not charged for, unless the menu lists it.
const FREE = /^(?:(?:es|es batu|air)$|(?:sambe?a?l|bumbu|kuah|kecap|saos|saus|sayur|lalap\w*|bawang(?: goreng)?|pedas|pedes|dikit|sedikit|banyak|sendok|garpu|plastik)\b)/i;

const tidy = (s) => String(s).replace(/\s+/g, ' ').trim();
const amount = (raw) => { const n = parseAmount(raw); return n && n >= MIN_PRICE ? n : null; };
const isExtra = (l) => !!l.add || l.name.startsWith('+');
/** "+ Extra bakso (2 pcs)" -> "bakso": what someone would call it. */
const key = (name) => tidy(name.toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/^\+\s*/, '').replace(/^(?:extra|ekstra)\s+/, ''));

/** A note cut into its separate wishes. A comma inside a price (5,5k) is not a separator. */
function parts(text) {
  const out = [];
  const cuts = tidy(text).split(/(?<!\d),|,(?!\d)|;|\s+(?=\+)|(?<!\b(?:jangan|jgn|gak|ga|gk|nggak|ngga|enggak|usah|tanpa|minta|mau|tolong|sama|dan|kalo|klo|kalau|ada|bisa|boleh|\+))\s+(?=(?:tambah|nambah)(?:in|an)?\s)/i);
  for (const c of cuts.map(tidy).filter(Boolean)) {
    // "perkedel +5k": the price belongs to what is in front of it.
    if (out.length && new RegExp(`^\\+\\s*${PRICE}$`, 'i').test(c) && amount(c.slice(1))) out[out.length - 1] += ` ${tidy(c.slice(1))}`;
    else out.push(c);
  }
  return out;
}

/** The menu item an extra is called after. "nasi" is a plate of rice; a short name must fit one item only. */
function onMenu(menu, name, loose) {
  const items = menu?.items || [];
  const want = key(name);
  const exact = (k) => items.find((i) => i.name.startsWith('+') && key(i.name) === k) || items.find((i) => key(i.name) === k);
  const hit = exact(want) || (want === 'nasi' && exact('nasi putih'));
  if (hit || !loose || want.length < 4 || want === 'nasi' || FREE.test(want)) return hit || null;
  const near = items.filter((i) => key(i.name).startsWith(`${want} `));
  return near.length === 1 ? near[0] : null;
}

const own = (name) => `+ ${name[0].toUpperCase()}${name.slice(1)}`;
const fromMenu = (item, qty = 1) => ({ name: item.name, price: item.price, qty, ...(item.name.startsWith('+') ? {} : { add: true }) });

/** One wish: { extras, open } or null when it is just a note. */
function readPart(part, menu, lastPrice) {
  let rest = part;
  let word = null;
  for (let m = ADD.exec(rest); m; m = ADD.exec(rest)) { word = word && word !== '+' ? word : m[1].toLowerCase(); rest = rest.slice(m[0].length); }
  while (TAIL.test(rest)) rest = rest.replace(TAIL, '');

  const first = new RegExp(`^(${PRICE})\\s+(\\D.*)$`, 'i').exec(rest);
  const last = new RegExp(`^(.*\\S)\\s*[\\s@=]\\s*(${PRICE})$`, 'i').exec(rest);
  const [price, name] = first && amount(first[1]) ? [amount(first[1]), tidy(first[2])]
    : last && amount(last[2]) ? [amount(last[2]), tidy(last[1])] : [null, rest];
  const named = /[a-z]{2}/i.test(name);

  if (MONEY.test(part) || (!price && NOT.test(part))) return null;
  const sure = named && !NOT.test(part) && !UNSURE.test(name) && (word || name.split(' ').length <= 4);
  if (price && sure) {
    const item = onMenu(menu, name);
    return { extras: [item?.price === price ? fromMenu(item) : { name: own(name), price, qty: 1 }], open: [] };
  }
  if (price) return { extras: [], open: [{ text: part, name: named ? name : '', price }] };
  // "kalo ada tambah telor": somebody has to say whether it was there.
  if (!word) return /\b(?:tambah|nambah)(?:in|an)?\b/i.test(part) ? { extras: [], open: [{ text: part, name: tidy(part.replace(/^.*\b(?:tambah|nambah)(?:in|an)?\b/i, '')), price: null }] } : null;
  if (!named) return amount(rest) ? { extras: [], open: [{ text: part, name: '', price: amount(rest) }] } : null;

  const quiet = /^e[kx]s?tra$/.test(word); // "extra bawang goreng" is mostly a wish
  const extras = [];
  const open = [];
  for (const one of name.split(/\s+(?:sama|dan|&)\s+/i)) {
    const count = /^(\d{1,2})\s*(x)?\s*(\D.*)$/i.exec(one);
    // "+5 perkedel" may well mean 5k.
    const qty = count && (word !== '+' || count[2]) && Number(count[1]) >= 1 && Number(count[1]) <= 10 ? Number(count[1]) : 1;
    const what = count && (qty > 1 || Number(count[1]) === 1) ? tidy(count[3]) : one;
    const item = !UNSURE.test(what) && onMenu(menu, what, !quiet);
    const before = item || UNSURE.test(what) ? null : lastPrice(own(what));
    if (item) extras.push(fromMenu(item, qty));
    else if (before) extras.push({ name: own(what), price: before, qty });
    else if (!quiet && !FREE.test(what)) open.push({ text: name === one ? part : `tambah ${one}`, name: what, price: null });
    else open.push({ text: name === one ? part : `tambah ${one}`, wish: true });
  }
  return { extras, open };
}

/** { note, extras: [{ name, price, qty, add? }], open: [{ text, name, price }] }: what stays a note, what counts, what lacks a price. */
function readNote(text, menu, lastPrice = () => null) {
  const keep = [];
  const extras = [];
  const open = [];
  for (const part of parts(text)) {
    const r = readPart(part, menu, lastPrice);
    if (!r) { keep.push(part); continue; }
    extras.push(...r.extras);
    keep.push(...r.open.map((o) => o.text));
    open.push(...r.open.filter((o) => !o.wish));
  }
  return { note: extras.length || open.length ? keep.join(', ') : tidy(text), extras, open };
}

/** Every wish in a stored note as { text, count, name, price, qty }; count = it is an extra that is in no total. */
function wishes(note, menu, lastPrice = () => null) {
  return parts(note).flatMap((part) => {
    const r = readPart(part, menu, lastPrice);
    const all = r ? [...r.extras.map((x) => ({ ...x, extra: true })), ...r.open] : [];
    if (!all.length) return [{ text: part, count: false }];
    return all.map((x) => ({
      text: all.length === 1 ? part : x.extra ? `tambah ${x.qty > 1 ? `${x.qty} ` : ''}${x.name.replace(/^\+\s*/, '')}` : x.text,
      count: !x.wish, name: x.name, price: x.price || null, qty: x.qty || 1,
    }));
  });
}

module.exports = { isExtra, parts, readPart, readNote, wishes };
