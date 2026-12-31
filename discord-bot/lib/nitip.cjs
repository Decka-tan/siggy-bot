/**
 * NITIP: group food orders. State, menus and sums; no Discord calls in here.
 *
 * data/nitip.json       { sessions: { <id>: session }, history: { <userId>: { <place>: lines } }, roles: { <guildId>: [ids] },
 *                         people: { <guildId>: [{ userId, name }] } }   people always offered in that server
 * data/food-menus.json  { "<Place>": { items: [{ name, price, category? }], options: [{ name, choices }] } }
 *
 * session: { id, guildId, channelId, messageId, creator: { id, username }, status, deadline, invoiceId,
 *            places: [{ name, off? }], orders: [{ key, userId, name, lines }], createdAt,
 *            prepay?: { <userId>: { at, amount, paidAt? } } }   asked to pay before the bill, and paid
 *   status: open | closed | cancelled | billed
 *   A place that is dropped gets `off` instead of being removed: button ids point at its index, and
 *   turning it back on brings its orders back.
 * line: { place, name, price (null = not known yet), qty, opts: [..], note, add? }
 *   An extra (perkedel, more rice) is a line of its own: named "+ Perkedel", or `add` when it is a menu item.
 *
 * Everything is written to disk on each change, so a restart loses nothing.
 */
const fs = require('fs');
const path = require('path');
const { withFileLock, writeFileAtomic } = require('../utils/file-lock.cjs');
const { parseAmount } = require('../utils/amount-parse.cjs');
const { isExtra, parts, readPart, readNote, wishes } = require('./order-extras.cjs');

const DATA = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const dbFile = () => process.env.NITIP_DB_PATH || path.join(DATA, 'nitip.json');
const menuFile = () => process.env.FOOD_MENU_PATH || path.join(DATA, 'food-menus.json');

const SELECT_MAX = 25;      // Discord: options per select
const MAX_PLACES = 5;       // one button each on the card
const KEEP_MS = 60 * 24 * 3600e3;
const MIN_PRICE = 500;      // "nasi 2" is a count, not two rupiah

// ---------- files ----------
function readJson(file, empty) {
  if (!fs.existsSync(file)) return empty;
  // A damaged file must throw: treating it as empty would overwrite every order on the next save.
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(data, null, 2));
}
const readDB = () => ({ sessions: {}, history: {}, roles: {}, people: {}, ...readJson(dbFile(), {}) });

/** Read, change and save in one locked step. Returns what the mutator returns. */
function update(mutator) {
  fs.mkdirSync(path.dirname(dbFile()), { recursive: true });
  return withFileLock(dbFile(), () => {
    const db = readDB();
    const out = mutator(db);
    writeJson(dbFile(), db);
    return out;
  });
}
const getSession = (id) => readDB().sessions[id] || null;

/** Change one session. `fn` may return { error } to refuse; nothing is saved then. */
function updateSession(id, fn) {
  return withFileLock(dbFile(), () => {
    const db = readDB();
    const s = db.sessions[id];
    if (!s) return { error: 'Nitip ini udah gak ada.' };
    const out = fn(s, db) || {};
    if (!out.error) writeJson(dbFile(), db);
    return { ...out, session: s };
  });
}

// ---------- menus ----------
const readMenus = () => readJson(menuFile(), {});
const getMenu = (place) => readMenus()[place] || null;

/** Places with a menu, the most used first. */
function placeNames() {
  const uses = {};
  for (const s of Object.values(readDB().sessions)) for (const p of s.places) uses[p.name] = (uses[p.name] || 0) + 1;
  return Object.keys(readMenus()).sort((a, b) => (uses[b] || 0) - (uses[a] || 0) || a.localeCompare(b));
}

/**
 * Split a menu over the selects a form has room for, keeping categories together.
 * Returns [{ label, items }], each at most 25 items.
 */
function menuGroups(menu, slots) {
  const items = menu?.items || [];
  if (!items.length) return [];
  const byCat = new Map();
  for (const it of items) {
    const c = it.category || 'Lainnya';
    if (!byCat.has(c)) byCat.set(c, []);
    byCat.get(c).push(it);
  }
  // A select per category when they all fit, so a short list isn't buried in a long one.
  if (byCat.size > 1 && byCat.size <= slots && [...byCat.values()].every((l) => l.length <= SELECT_MAX)) {
    return [...byCat].map(([c, list]) => ({ label: cut(c, 45), items: list }));
  }
  if (items.length <= SELECT_MAX) return [{ label: 'Menu', items }];
  const groups = [];
  for (const [cat, list] of byCat) {
    for (let i = 0; i < list.length; i += SELECT_MAX) {
      const part = list.slice(i, i + SELECT_MAX);
      const last = groups[groups.length - 1];
      if (last && last.items.length + part.length <= SELECT_MAX) { last.items.push(...part); last.cats.push(cat); }
      else groups.push({ cats: [cat], items: [...part] });
    }
  }
  if (groups.length <= slots) return groups.map((g) => ({ label: cut([...new Set(g.cats)].join(', '), 45), items: g.items }));
  // Categories don't pack into the room there is: fall back to plain slices.
  const out = [];
  for (let i = 0; i < items.length && out.length < slots; i += SELECT_MAX) {
    out.push({ label: `Menu bagian ${out.length + 1}`, items: items.slice(i, i + SELECT_MAX) });
  }
  return out;
}

/** The whole menu as text, one item per line, so it can be edited in one box. */
function menuToText(menu) {
  const out = [];
  let cat = null;
  for (const it of menu?.items || []) {
    if ((it.category || null) !== cat) { cat = it.category || null; out.push(`# ${cat || 'Lainnya'}`); }
    out.push(`${it.name} ${short(it.price)}`);
  }
  for (const o of menu?.options || []) out.push(`? ${o.name}${o.only?.length ? ` [${o.only.join(', ')}]` : ''}: ${o.choices.join(', ')}`);
  return out.join('\n');
}

/** Returns { menu } or { error } naming every line that can't be read. */
function textToMenu(text) {
  const items = [];
  const options = [];
  const bad = [];
  let category = null;
  for (const line of String(text || '').split('\n').map((l) => l.trim()).filter(Boolean)) {
    if (line.startsWith('#')) { category = cut(clean(line.slice(1)), 40) || null; continue; }
    if (line.startsWith('?')) {
      const m = /^\?\s*([^:[]+?)\s*(?:\[([^\]]*)\]\s*)?:\s*(.+)$/.exec(line);
      const only = (m?.[2] || '').split(',').map((c) => cut(clean(c), 40)).filter(Boolean);
      const choices = m ? [...new Set(m[3].split(',').map((c) => cut(clean(c), 60)).filter(Boolean))] : [];
      if (choices.length < 2 || choices.length > SELECT_MAX) bad.push(line);
      else options.push({ name: cut(clean(m[1]), 45), required: false, choices, ...(only.length ? { only } : {}) });
      continue;
    }
    const { name, price } = splitPrice(line);
    if (!name || !price) { bad.push(line); continue; }
    if (items.some((i) => i.name.toLowerCase() === name.toLowerCase())) { bad.push(`${line} (dobel)`); continue; }
    items.push({ name, price, ...(category && category !== 'Lainnya' ? { category } : {}) });
  }
  if (bad.length) return { error: `Baris ini gak kebaca:\n${bad.slice(0, 10).map((l) => `• ${cut(l, 80)}`).join('\n')}` };
  if (!items.length) return { error: 'Menunya masih kosong.' };
  if (options.length > 3) return { error: 'Pilihan (baris `?`) maksimal 3.' };
  const room = (4 - options.length) * SELECT_MAX;
  if (items.length > room) return { error: `Kebanyakan: ${items.length} menu, muatnya ${room}.` };
  return { menu: { items, options } };
}

function saveMenu(place, menu) {
  fs.mkdirSync(path.dirname(menuFile()), { recursive: true });
  withFileLock(menuFile(), () => { const all = readMenus(); all[place] = menu; writeJson(menuFile(), all); });
}

// ---------- text ----------
const cut = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
/** One line, no characters that would break a code block or turn into a ping. */
const clean = (s) => String(s || '').replace(/[`\r\n\t]+/g, ' ').replace(/@/g, '').replace(/<[#&:!]?[^>]*>/g, '').replace(/\s+/g, ' ').trim();
const rp = (n) => `Rp ${(Number(n) || 0).toLocaleString('id-ID')}`;
/** 15000 -> 15k, 12500 -> 12,5k, 15112 -> 15.112. parseAmount reads all of them back. */
const short = (n) => (n % 100 === 0 ? `${String(n / 1000).replace('.', ',')}k` : Number(n).toLocaleString('id-ID'));

/** "es teh manis 5k" -> { name: 'es teh manis', price: 5000 }; no price -> null. */
function splitPrice(text) {
  const t = clean(text);
  const m = /^(.*?\S)\s+((?:rp\.?\s*)?\d[\d.,]*\s*(?:k|rb|ribu)?)$/i.exec(t);
  const price = m ? parseAmount(m[2]) : null;
  if (!price || price < MIN_PRICE) return { name: cut(t, 80), price: null };
  return { name: cut(m[1], 80), price };
}

/** "11:45", "11.45", "1145", "12" (WIB, today) -> epoch ms. null = unreadable or already past. */
function parseDeadline(raw, now = Date.now()) {
  const m = /^(\d{1,2})(?:[:.]?(\d{2}))?$/.exec(String(raw || '').trim());
  if (!m || Number(m[1]) > 23 || Number(m[2] || 0) > 59) return null;
  const wib = new Date(now + 7 * 3600e3);
  const at = Date.UTC(wib.getUTCFullYear(), wib.getUTCMonth(), wib.getUTCDate(), Number(m[1]) - 7, Number(m[2] || 0));
  return at > now ? at : null;
}
const wibDate = (ms) => new Date(ms + 7 * 3600e3).toISOString().slice(0, 10);
const wibTime = (ms) => new Date(ms + 7 * 3600e3).toISOString().slice(11, 16);

// ---------- sessions ----------
function createSession({ guildId, channelId, creator, places, deadline = null, roles = [] }, now = Date.now()) {
  const id = now.toString(36) + Math.random().toString(36).slice(2, 5);
  return update((db) => {
    for (const [k, s] of Object.entries(db.sessions)) if (now - s.createdAt > KEEP_MS) delete db.sessions[k];
    db.roles[guildId] = roles;
    db.sessions[id] = {
      id, guildId, channelId, messageId: null, creator, status: 'open', deadline, invoiceId: null, roles,
      places: places.map((name) => ({ name })), orders: [], createdAt: now,
    };
    return db.sessions[id];
  });
}

const activePlaces = (s) => s.places.map((p, index) => ({ ...p, index })).filter((p) => !p.off);
const isActive = (s, place) => s.places.some((p) => p.name === place && !p.off);
const linesOf = (s, order) => order.lines.filter((l) => isActive(s, l.place));
/** People with at least one line at a place that is still on. */
const people = (s) => s.orders.map((o) => ({ ...o, lines: linesOf(s, o) })).filter((o) => o.lines.length);
const findOrder = (s, key) => s.orders.find((o) => o.key === key) || null;

const sum = (lines) => lines.reduce((t, l) => t + (l.price || 0) * l.qty, 0);
const unpriced = (lines) => lines.some((l) => l.price == null);
const total = (s) => people(s).reduce((t, o) => t + sum(o.lines), 0);

const sameLine = (a, b) => a.place === b.place && a.name.toLowerCase() === b.name.toLowerCase()
  && a.price === b.price && a.note === b.note && !a.add === !b.add && a.opts.join('|') === b.opts.join('|');

function lineText(l) {
  const extra = [...l.opts, l.note].filter(Boolean).join(', ');
  const many = l.qty > 1 ? `${l.qty}x ` : '';
  return `${isExtra(l) ? `+ ${many}${l.name.replace(/^\+\s*/, '')}` : many + l.name}${extra ? ` (${extra})` : ''}`;
}
/** Several lines as one text; an extra brings its own plus. */
const linesText = (lines, sep = ', ') => lines.map(lineText).reduce((t, l) => (t ? `${t}${l.startsWith('+') ? ' ' : sep}${l}` : l), '');

/** Who may change an order: the person while it's open, the opener at any time before billing. */
function mayEdit(s, userId, key) {
  if (s.status === 'billed') return 'Nitip ini udah jadi tagihan.';
  if (s.status === 'cancelled') return 'Nitip ini dibatalin.';
  if (userId === s.creator.id) return null;
  if (key !== userId) return 'Cuma yang buka nitip yang bisa ngubah pesenan orang.';
  if (s.status !== 'open') return `Nitipnya udah ditutup. Kalau mau nyusul, bilang ke <@${s.creator.id}>.`;
  return null;
}

/** Does this option go with this item? `only` lists words from the names it belongs to (geprek, penyet). */
const optionFits = (o, item) => !o.only?.length || o.only.some((w) => item.name.toLowerCase().includes(w.toLowerCase()));

/** The chosen options that belong to one item. If none of the picked items takes an option, it was meant for all. */
function optsFor(menu, item, items, opts) {
  return opts.filter((c) => {
    const o = menu?.options?.find((x) => x.choices.includes(c));
    return !o || optionFits(o, item) || !items.some((i) => optionFits(o, i));
  });
}

/** What this extra cost the last time it was on a bill here, or null. */
function lastPrice(place) {
  let old = null;
  return (name) => {
    old ||= Object.values(readDB().sessions).filter((s) => s.status === 'billed').sort((a, b) => b.createdAt - a.createdAt)
      .flatMap((s) => s.orders.flatMap((o) => o.lines)).filter((l) => l.place === place && l.price && l.name.startsWith('+'));
    return old.find((l) => l.name.toLowerCase() === name.toLowerCase())?.price ?? null;
  };
}
const extraLine = (place, x) => ({ place, name: cut(x.name, 80), price: x.price, qty: x.qty || 1, opts: [], note: '', ...(x.add ? { add: true } : {}) });
const readFor = (place, text) => readNote(clean(text), getMenu(place), lastPrice(place));

/** Orders from one typed line. "nasi ayam 17k, perkedel 5k" is two; "nasi ayam, pedes 17k" is one. */
function typedLines(place, text, opts) {
  const menu = getMenu(place);
  const one = (t) => {
    const s = splitPrice(t);
    // Typing the name of something on the menu still gets the menu's price.
    const known = s.price == null && menu?.items.find((i) => i.name.toLowerCase() === s.name.toLowerCase());
    return { place, name: known ? known.name : s.name, price: known ? known.price : s.price, qty: 1, opts, note: '' };
  };
  const whole = one(text);
  const onMenu = menu?.items.some((i) => i.name.toLowerCase() === whole.name.toLowerCase());
  if (!whole.name || onMenu) return whole.name ? [whole] : [];
  const cuts = parts(clean(text)).map((t) => ({ t, x: /^(?:\+|tambah|nambah)/i.test(t) ? readPart(t, menu, lastPrice(place)) : null, l: one(t) }));
  const adds = ({ x }) => !!x?.extras.length;
  if (cuts.length === 1 && cuts[0].x) {
    const { x, l } = cuts[0];
    return x.extras.length ? x.extras.map((e) => extraLine(place, e))
      : [{ ...l, name: x.open[0]?.name ? `+ ${x.open[0].name}` : l.name, price: x.open[0]?.price ?? l.price, opts: [] }];
  }
  if (cuts.filter((c) => adds(c) || c.l.price != null).length < 2) return [whole];
  const out = [];
  let before = [];
  for (const c of cuts) {
    if (adds(c)) out.push(...c.x.extras.map((e) => extraLine(place, e)));
    else if (c.l.price != null) { out.push({ ...c.l, note: cut(before.join(', '), 100) }); before = []; }
    else if (out.length) out[out.length - 1].note = cut([out[out.length - 1].note, c.t].filter(Boolean).join(', '), 100);
    else before.push(c.t);
  }
  return out;
}

/**
 * Lines from one submitted form. Picked menu items get the options and the text as a note, and the
 * extras in that text count once, as lines of their own;
 * with nothing picked, each line of the text is an order by itself ("es teh 5k").
 */
function linesFromForm({ place, picked = [], opts = [], text = '' }) {
  const menu = getMenu(place);
  const items = picked.map((name) => menu?.items.find((i) => i.name === name)).filter(Boolean);
  if (items.length) {
    const r = readFor(place, text);
    const note = cut(r.note, 100);
    return [...items.map((i) => ({ place, name: i.name, price: i.price, qty: 1, opts: optsFor(menu, i, items, opts), note })),
      ...r.extras.map((x) => extraLine(place, x))];
  }
  return String(text).split('\n').flatMap((t) => typedLines(place, t, opts)).slice(0, 10);
}

function mergeInto(order, lines) {
  for (const l of lines) {
    const same = order.lines.find((x) => sameLine(x, l));
    if (same) same.qty += l.qty;
    else order.lines.push({ ...l });
  }
}

/** People without Discord keep a last order too, under their name. */
const historyKey = (who) => who.userId || `n:${who.name.toLowerCase()}`;

function remember(db, s, order) {
  const mine = (db.history[historyKey(order)] ||= {});
  for (const p of s.places) {
    const lines = order.lines.filter((l) => l.place === p.name);
    if (lines.length) mine[p.name] = lines;
  }
}

/** who: { key, userId, name } */
function addLines(id, actorId, who, lines) {
  return updateSession(id, (s, db) => {
    const no = mayEdit(s, actorId, who.key);
    if (no) return { error: no };
    if (!lines.length) return { error: 'Belum ada yang dipilih.' };
    if (lines.some((l) => !isActive(s, l.place))) return { error: 'Tempat itu udah gak jadi. Pilih tempat lain.' };
    let order = findOrder(s, who.key);
    if (!order) s.orders.push((order = { ...who, lines: [] }));
    if (order.lines.length + lines.length > SELECT_MAX) return { error: 'Kebanyakan, maksimal 25 macam.' };
    if (actorId === who.key) delete order.byName;
    mergeInto(order, lines);
    remember(db, s, order);
    return { order };
  });
}

function removeLine(id, actorId, key, index, expectName) {
  return updateSession(id, (s) => {
    const no = mayEdit(s, actorId, key);
    if (no) return { error: no };
    const order = findOrder(s, key);
    const line = order?.lines[index];
    if (!line || line.name !== expectName) return { error: 'Pesenannya udah berubah, coba lagi.' };
    if (line.qty > 1) line.qty -= 1;
    else order.lines.splice(index, 1);
    return { order };
  });
}

/** Short fingerprint of a line, so a form opened a while ago can't change a different one. */
const lineTag = (l) => require('crypto').createHash('md5').update(JSON.stringify([l.place, l.name, l.price, l.qty, l.opts, l.note])).digest('hex').slice(0, 8);

/** What the edit form starts with: the menu item, or null and the order as typed when it isn't on the menu. */
function editStart(l) {
  const item = getMenu(l.place)?.items.find((i) => i.name.toLowerCase() === l.name.toLowerCase()) || null;
  return { item, text: item ? l.note : `${l.name}${l.price == null ? '' : ` ${short(l.price)}`}` };
}

/** One line after the edit form: { line, extras } or { error }. A new pick wins over the one that was already selected. */
function editedLine(l, { picked = [], opts = [], text = '' }) {
  const menu = getMenu(l.place);
  const start = editStart(l);
  const typed = String(text).trim();
  const fresh = picked.filter((p) => p !== start.item?.name);
  if (fresh.length > 1) return { error: 'Pilih satu menu aja. Mau nambah? Klik **Pesen**.' };
  const item = menu?.items.find((i) => i.name === (fresh[0] || picked[0]));
  if (item) {
    const same = item.name === start.item?.name;
    const fits = (c) => { const o = menu.options?.find((x) => x.choices.includes(c)); return !o || optionFits(o, item); };
    const { add, ...rest } = l;
    const r = readFor(l.place, !start.item && typed === start.text ? l.note : typed);
    return { extras: r.extras.map((x) => extraLine(l.place, x)), line: {
      ...rest, ...(add && same ? { add } : {}), name: item.name, price: same && l.price != null ? l.price : item.price,
      // An option left over from the old item goes when the new one doesn't take it.
      opts: opts.filter((c) => same || fits(c) || !l.opts.includes(c)),
      note: cut(r.note, 100),
    } };
  }
  if (!typed || (start.item && typed === start.text)) return { error: 'Pilih menunya, atau tulis sendiri di catatan.' };
  const [t, ...extras] = typedLines(l.place, typed.split('\n')[0], opts);
  if (!t) return { error: 'Pesenannya gak kebaca, coba lagi.' };
  const known = menu?.items.find((i) => i.name.toLowerCase() === t.name.toLowerCase());
  return { extras, line: { ...t, name: known ? known.name : t.name, qty: l.qty, note: t.note || (start.item ? '' : l.note) } };
}

/** Change one line in place. */
function editLine(id, actorId, key, index, tag, form) {
  return updateSession(id, (s, db) => {
    const no = mayEdit(s, actorId, key);
    if (no) return { error: no };
    const order = findOrder(s, key);
    const old = order?.lines[index];
    if (!old || lineTag(old) !== tag) return { error: 'Pesenannya udah berubah, coba lagi.' };
    const r = editedLine(old, form);
    if (r.error) return r;
    const lines = order.lines;
    order.lines = [];
    lines.forEach((l, i) => mergeInto(order, i === index ? [r.line, ...r.extras] : [l]));
    remember(db, s, order);
    return { order };
  });
}

/** What this person had last time at the places that are on now. */
function lastOrder(s, who) {
  const h = readDB().history[historyKey(who)] || {};
  return activePlaces(s).flatMap((p) => h[p.name] || []);
}

/**
 * People billed in this server lately, the most often billed first: [{ userId, name }].
 * `idOf` finds the Discord account a written name is linked to.
 */
function regulars(invoices, guildId, idOf, now = Date.now()) {
  const seen = new Map();
  for (const inv of invoices) {
    if (inv.guildId !== guildId || now - inv.createdAt > 90 * 24 * 3600e3) continue;
    for (const p of inv.participants || []) {
      const name = cut(clean(p.username), 32);
      if (!name) continue;
      const userId = /^\d+$/.test(String(p.userId)) ? String(p.userId) : idOf(name) || null;
      const k = userId || name.toLowerCase();
      const cur = seen.get(k) || { userId, name, n: 0, at: 0 };
      cur.n += 1;
      if (inv.createdAt >= cur.at) { cur.at = inv.createdAt; cur.name = name; }
      seen.set(k, cur);
    }
  }
  return [...seen.values()].sort((a, b) => b.n - a.n || b.at - a.at).map(({ userId, name }) => ({ userId, name }));
}

/** Who can be ordered for: this server's saved people, then everyone else from its past bills. */
function choices(invoices, guildId, idOf) {
  const saved = readDB().people[guildId] || [];
  const known = new Set(saved.map((p) => p.userId));
  return [...saved, ...regulars(invoices, guildId, idOf).filter((p) => !known.has(p.userId))];
}

/** Has anyone ordered from one of these places before? */
const hasHistory = (places) => Object.values(readDB().history).some((h) => places.some((p) => h[p]));

/** What was ordered at one place: [{ name, who: [names] }], in the order it came in. */
function orderedItems(s, place) {
  const items = new Map();
  for (const o of people(s)) for (const l of o.lines.filter((x) => x.place === place)) {
    const k = l.name.toLowerCase();
    if (!items.has(k)) items.set(k, { name: l.name, who: [] });
    if (!items.get(k).who.includes(o.name)) items.get(k).who.push(o.name);
  }
  return [...items.values()];
}

/** What a sold-out item becomes: a menu item, or typed text that takes the menu's price if it is on there. */
function replacementFor(place, picked, typed) {
  const menu = getMenu(place);
  const onMenu = (name) => menu?.items.find((i) => i.name.toLowerCase() === name.toLowerCase());
  if (picked) return onMenu(picked) || null;
  const t = splitPrice(typed);
  if (!t.name) return null;
  const known = onMenu(t.name);
  return { name: known ? known.name : t.name, price: t.price ?? known?.price ?? null };
}

/**
 * Sold out: turn `gone` items into `to`, or drop them when `to` is null. Only for `keys` when given.
 * Quantity, note and the options that still fit stay. "Last order" keeps what the person really wanted.
 */
function swapItems(id, actorId, { place, gone, to, keys = [] }) {
  return updateSession(id, (s) => {
    if (actorId !== s.creator.id) return { error: 'Cuma yang buka nitip yang bisa.' };
    const no = mayEdit(s, actorId, actorId);
    if (no) return { error: no };
    const names = gone.map((g) => g.toLowerCase());
    if (to && names.includes(to.name.toLowerCase())) return { error: `**${to.name}** itu yang habis, pilih gantinya yang lain.` };
    const menu = getMenu(place);
    const before = total(s);
    const changed = [];
    for (const o of s.orders) {
      if (keys.length && !keys.includes(o.key)) continue;
      const hit = (l) => l.place === place && names.includes(l.name.toLowerCase());
      if (!o.lines.some(hit)) continue;
      const lines = o.lines;
      o.lines = [];
      for (const l of lines) {
        if (!hit(l)) mergeInto(o, [l]);
        else if (to) {
          const opts = l.opts.filter((c) => { const x = menu?.options?.find((q) => q.choices.includes(c)); return !x || optionFits(x, to); });
          mergeInto(o, [{ ...l, name: to.name, price: to.price, opts }]);
        }
      }
      changed.push(o);
    }
    if (!changed.length) return { error: 'Gak ada yang mesen itu. Cek lagi orangnya.' };
    return { changed, before, after: total(s) };
  });
}

/**
 * Extras somebody wrote that are in no total yet: [{ id, place, text, name, price, who: [names], keys }],
 * one per wish and place. `price` is what they typed, if anything.
 */
function uncounted(s) {
  const found = new Map();
  for (const o of people(s)) for (const l of o.lines) {
    if (!l.note) continue;
    for (const x of wishes(l.note, getMenu(l.place), lastPrice(l.place)).filter((y) => y.count)) {
      const k = `${l.place}|${x.text.toLowerCase()}`;
      if (s.freeExtras?.includes(k)) continue;
      if (!found.has(k)) found.set(k, { id: require('crypto').createHash('md5').update(k).digest('hex').slice(0, 8), k, place: l.place, text: x.text, name: x.name, price: x.price && x.price * x.qty, who: [], keys: [] });
      const f = found.get(k);
      if (!f.keys.includes(o.key)) { f.keys.push(o.key); f.who.push(o.name); }
    }
  }
  return [...found.values()];
}

/** The opener priced them: prices = { <id>: rupiah, 0 = free }. Counts once per person who wrote it. */
function countExtras(id, actorId, prices) {
  return updateSession(id, (s, db) => {
    if (actorId !== s.creator.id) return { error: 'Cuma yang buka nitip yang bisa.' };
    const no = mayEdit(s, actorId, actorId);
    if (no) return { error: no };
    const before = total(s);
    const done = uncounted(s).filter((x) => prices[x.id] != null);
    if (!done.length) return { error: 'Belum ada harga yang diisi, atau pesenannya udah berubah.' };
    for (const x of done) {
      if (!prices[x.id]) { (s.freeExtras ||= []).push(x.k); continue; }
      for (const key of x.keys) {
        const order = findOrder(s, key);
        for (const l of order.lines) if (l.place === x.place && l.note) {
          l.note = wishes(l.note, getMenu(x.place), lastPrice(x.place)).map((w) => w.text).filter((t) => t.toLowerCase() !== x.text.toLowerCase()).join(', ');
        }
        const name = (x.name || 'tambahan').replace(/^\+\s*/, '');
        mergeInto(order, [extraLine(x.place, { name: `+ ${name[0].toUpperCase()}${name.slice(1)}`, price: prices[x.id] })]);
        remember(db, s, order);
      }
    }
    return { done, before, after: total(s) };
  });
}

/**
 * The place charges something else than when people ordered. priceOf(line) gives the new price, or
 * null to leave the line alone. Returns { changed: [orders], items: [names], before, after }.
 */
function reprice(id, actorId, place, priceOf) {
  return updateSession(id, (s, db) => {
    if (actorId !== s.creator.id) return { error: 'Cuma yang buka nitip yang bisa.' };
    const no = mayEdit(s, actorId, actorId);
    if (no) return { error: no };
    const before = total(s);
    const changed = [];
    const items = new Set();
    for (const o of s.orders) {
      const hits = o.lines.filter((l) => l.place === place).map((l) => ({ l, price: priceOf(l) })).filter(({ l, price }) => price != null && price !== l.price);
      if (!hits.length) continue;
      for (const { l, price } of hits) { l.price = price; items.add(l.name); }
      remember(db, s, o);
      changed.push(o);
    }
    if (!changed.length) return { error: 'Harganya udah segitu, gak ada yang berubah.' };
    return { changed, items: [...items], before, after: total(s) };
  });
}
/** The chosen items at one new price. */
function setPrice(id, actorId, { place, names, price }) {
  const want = names.map((n) => n.toLowerCase());
  return reprice(id, actorId, place, (l) => (want.includes(l.name.toLowerCase()) ? price : null));
}
const menuPrice = (menu, l) => menu?.items.find((i) => i.name.toLowerCase() === l.name.toLowerCase())?.price ?? null;
/** Everything still on the menu at the menu's price of now. */
function followMenu(id, actorId, place) {
  const menu = getMenu(place);
  return reprice(id, actorId, place, (l) => menuPrice(menu, l));
}

/** Set the price of these items on the menu too. Returns the names that were on it. */
function setMenuPrice(place, names, price) {
  const want = names.map((n) => n.toLowerCase());
  const done = [];
  withFileLock(menuFile(), () => {
    const all = readMenus();
    for (const i of all[place]?.items || []) if (want.includes(i.name.toLowerCase()) && i.price !== price) { i.price = price; done.push(i.name); }
    if (done.length) writeJson(menuFile(), all);
  });
  return done;
}

/**
 * This person's running nitips that a changed menu leaves behind: [{ session, index, moved, gone }].
 * moved = [{ name, from, to }], gone = names that were on the old menu and are not on the new one.
 */
function behindMenu(actorId, place, oldMenu, now = Date.now()) {
  const menu = getMenu(place);
  return Object.values(readDB().sessions).filter((s) => s.creator.id === actorId && isLive(s, now)).flatMap((s) => {
    const index = s.places.findIndex((p) => p.name === place && !p.off);
    if (index < 0) return [];
    const moved = new Map();
    const gone = new Set();
    for (const l of people(s).flatMap((o) => o.lines).filter((x) => x.place === place)) {
      const to = menuPrice(menu, l);
      if (to == null) { if (menuPrice(oldMenu, l) != null) gone.add(l.name); }
      else if (to !== l.price) moved.set(`${l.name}|${l.price}`, { name: l.name, from: l.price, to });
    }
    return moved.size || gone.size ? [{ session: s, index, moved: [...moved.values()], gone: [...gone] }] : [];
  });
}

/** Same as last time, at today's prices. Never doubles an order that is already there. */
function repeatLast(id, actorId, who) {
  return updateSession(id, (s, db) => {
    const no = mayEdit(s, actorId, who.key);
    if (no) return { error: no };
    const had = findOrder(s, who.key);
    if (had && linesOf(s, had).length) return { already: true, order: had };
    const lines = [];
    for (const p of activePlaces(s)) {
      const menu = getMenu(p.name);
      for (const l of db.history[historyKey(who)]?.[p.name] || []) {
        const now = menu?.items.find((i) => i.name === l.name);
        lines.push({ ...l, price: now ? now.price : l.price });
      }
    }
    if (!lines.length) return { error: 'Belum ada pesenan lama lo di tempat ini. Klik **Pesen** dulu, besok-besok tinggal klik ini.' };
    let order = had;
    if (!order) s.orders.push((order = { ...who, lines: [] }));
    mergeInto(order, lines);
    return { order };
  });
}

/** A person without Discord. The same name twice is the same person. */
function guestKey(id, actorId, rawName) {
  const name = cut(clean(rawName), 32);
  return updateSession(id, (s) => {
    if (actorId !== s.creator.id) return { error: 'Cuma yang buka nitip yang bisa.' };
    if (!name) return { error: 'Namanya kosong.' };
    const had = s.orders.find((o) => !o.userId && o.name.toLowerCase() === name.toLowerCase());
    if (had) return { key: had.key };
    const key = `g${s.orders.filter((o) => !o.userId).length + 1}`;
    s.orders.push({ key, userId: null, name, lines: [] });
    return { key };
  });
}

function ensurePerson(id, actorId, who) {
  return updateSession(id, (s) => {
    const no = mayEdit(s, actorId, who.key);
    if (no) return { error: no };
    if (!findOrder(s, who.key)) s.orders.push({ ...who, lines: [] });
    return {};
  });
}

function setStatus(id, actorId, status) {
  return updateSession(id, (s) => {
    if (actorId !== s.creator.id) return { error: 'Cuma yang buka nitip yang bisa.' };
    if (s.status === 'billed') return { error: 'Nitip ini udah jadi tagihan.' };
    s.status = status;
    // Reopening after the deadline would close again within a minute.
    if (status === 'open' && s.deadline && s.deadline <= Date.now()) s.deadline = null;
    return {};
  });
}

/** Set which places are on, and the deadline. Returns the people whose order was dropped with a place. */
function setPlaces(id, actorId, names, deadline) {
  return updateSession(id, (s) => {
    if (actorId !== s.creator.id) return { error: 'Cuma yang buka nitip yang bisa.' };
    if (s.status === 'billed') return { error: 'Nitip ini udah jadi tagihan.' };
    if (!names.length) return { error: 'Pilih minimal satu tempat.' };
    if (names.length > MAX_PLACES) return { error: `Maksimal ${MAX_PLACES} tempat sekaligus.` };
    const dropped = activePlaces(s).map((p) => p.name).filter((n) => !names.includes(n));
    const affected = s.orders.filter((o) => o.lines.some((l) => dropped.includes(l.place)));
    for (const p of s.places) { if (names.includes(p.name)) delete p.off; else p.off = true; }
    for (const n of names) if (!s.places.some((p) => p.name === n)) s.places.push({ name: n });
    s.deadline = deadline;
    return { dropped, affected };
  });
}

const REMIND_MS = 5 * 60e3;

/**
 * Sessions about to close whose roles should be pinged again, each at most once per deadline.
 * One that opened less than 10 minutes before its deadline is skipped: its first ping is still fresh.
 */
function remindDue(now = Date.now()) {
  const due = (s) => s && s.status === 'open' && s.messageId && s.roles?.length && s.deadline > now
    && s.deadline - now <= REMIND_MS && s.deadline - s.createdAt >= 2 * REMIND_MS && s.remindedFor !== s.deadline;
  const ids = Object.values(readDB().sessions).filter(due).map((s) => s.id);
  if (!ids.length) return [];
  return update((db) => ids.map((i) => db.sessions[i]).filter(due).map((s) => { s.remindedFor = s.deadline; return s; }));
}

/** Open cards that may have to move down, and cards with a replaced copy still to delete. */
function liveCards(maxAge, now = Date.now()) {
  return Object.values(readDB().sessions)
    .filter((s) => s.messageId && ((s.status === 'open' && now - s.createdAt < maxAge) || s.oldCards?.length
      || (s.pingCard && !s.pingCard.gone && s.pingCard.to !== s.messageId)));
}

/**
 * The card was posted again as `messageId`; the one it replaces still has to be deleted. Except the
 * first when it pinged roles: that one is kept as `pingCard` { id, to: card it links to, gone }.
 */
function replaceCard(sid, messageId) {
  updateSession(sid, (s) => {
    if (s.roles?.length && !s.pingCard) s.pingCard = { id: s.messageId };
    else s.oldCards = [...(s.oldCards || []), s.messageId];
    s.messageId = messageId;
    return {};
  });
}

const setPingCard = (sid, change) => updateSession(sid, (s) => { Object.assign(s.pingCard, change); return {}; });

function forgetCard(sid, messageId) {
  updateSession(sid, (s) => { s.oldCards = (s.oldCards || []).filter((m) => m !== messageId); if (!s.oldCards.length) delete s.oldCards; return {}; });
}

/** Remember the reminder message, so it can be deleted once its countdown is over. */
function setReminder(ids, messageId, deadline) {
  update((db) => { for (const i of ids) if (db.sessions[i]) db.sessions[i].reminder = { messageId, deadline }; });
}

/**
 * Reminder messages with nothing left to remind: every card they stand for is closed, past its
 * deadline, or moved to another time. [{ channelId, messageId }]
 */
function staleReminders(now = Date.now()) {
  const found = new Map();
  for (const s of Object.values(readDB().sessions)) {
    if (!s.reminder) continue;
    const r = found.get(s.reminder.messageId) || { channelId: s.channelId, messageId: s.reminder.messageId, live: false };
    if (s.status === 'open' && s.deadline === s.reminder.deadline && s.deadline > now) r.live = true;
    found.set(r.messageId, r);
  }
  return [...found.values()].filter((r) => !r.live);
}

function clearReminder(messageId) {
  update((db) => { for (const s of Object.values(db.sessions)) if (s.reminder?.messageId === messageId) delete s.reminder; });
}

/** Close everything whose deadline passed. Returns the sessions just closed. */
function closeDue(now = Date.now()) {
  const due = Object.values(readDB().sessions).filter((s) => s.status === 'open' && s.deadline && s.deadline <= now);
  if (!due.length) return [];
  return update((db) => due.map((d) => db.sessions[d.id])
    .filter((s) => s && s.status === 'open' && s.deadline && s.deadline <= now)
    .map((s) => { s.status = 'closed'; return s; }));
}

// ---------- shopping list ----------
/** [{ place, rows: [{ qty, text }], total }]: identical items added up across people. */
function shoppingList(s) {
  return activePlaces(s).map((p) => {
    const rows = new Map();
    let sub = 0;
    for (const o of people(s)) for (const l of o.lines.filter((x) => x.place === p.name)) {
      const text = lineText({ ...l, qty: 1 });
      const k = text.toLowerCase();
      if (!rows.has(k)) rows.set(k, { qty: 0, text });
      rows.get(k).qty += l.qty;
      sub += (l.price || 0) * l.qty;
    }
    return { place: p.name, rows: [...rows.values()].sort((a, b) => b.qty - a.qty || a.text.localeCompare(b.text)), total: sub };
  }).filter((p) => p.rows.length);
}

const shoppingText = (s) => shoppingList(s)
  .map((p) => `${p.place}\n${p.rows.map((r) => `${r.qty}x ${r.text}`).join('\n')}`).join('\n\n');

/** Dicampur -> CAMPUR, Bawang (of "Jenis sambel") -> Sambel Bawang: how it is said to the seller. */
function sayOption(menu, choice) {
  const how = /^di(campur|pisah)$/i.exec(choice);
  if (how) return how[1].toUpperCase();
  const kind = /^jenis\s+(.+)$/i.exec(menu?.options?.find((o) => o.choices.includes(choice))?.name || '');
  if (!kind || choice.toLowerCase().includes(kind[1].toLowerCase())) return choice;
  return `${kind[1][0].toUpperCase()}${kind[1].slice(1)} ${choice}`;
}

/** What to read out or send to each seller, no names: [{ place, qty, total, missing, text }]. Menu order. */
function sellerRecap(s) {
  return activePlaces(s).map((p) => {
    const menu = getMenu(p.name);
    const lines = [];
    const rows = new Map();
    const say1 = (l) => [lineText({ ...l, qty: isExtra(l) ? l.qty : 1, opts: [], note: '' }), ...l.opts.map((c) => sayOption(menu, c))].join(' ') + (l.note ? ` (${l.note})` : '');
    const said = [];
    for (const o of people(s)) {
      const mine = o.lines.filter((l) => l.place === p.name);
      lines.push(...mine);
      const dishes = mine.filter((l) => !isExtra(l));
      // With one dish it is clear which one the extras go on. Otherwise they are read out by themselves.
      if (dishes.length === 1 && dishes[0].qty === 1) said.push({ l: dishes[0], say: [...dishes, ...mine.filter(isExtra)].map(say1).join(' ') });
      else for (const l of mine) said.push({ l, say: say1({ ...l, qty: 1 }) });
    }
    for (const { l, say } of said) {
      const at = menu?.items.findIndex((i) => i.name === l.name) ?? -1;
      const row = rows.get(say.toLowerCase()) || { say, qty: 0, at: at < 0 ? 999 : at };
      row.qty += l.qty;
      rows.set(say.toLowerCase(), row);
    }
    const sorted = [...rows.values()].sort((a, b) => a.at - b.at || a.say.localeCompare(b.say));
    return {
      place: p.name, qty: sorted.reduce((t, r) => t + r.qty, 0), total: sum(lines), missing: unpriced(lines),
      text: sorted.map((r) => `${r.qty}x ${r.say}`).join('\n\n'),
    };
  }).filter((p) => p.qty);
}

// ---------- paying before the bill ----------
const PREPAY_MS = 12 * 3600e3; // after this a picture in the DM is no longer taken as payment for the order
const LIVE_MS = 24 * 3600e3;
const isLive = (s, now) => (s.status === 'open' || s.status === 'closed') && now - s.createdAt < LIVE_MS;

const askPrepay = (id, userId, amount, now = Date.now()) => updateSession(id, (s) => {
  (s.prepay ||= {})[userId] = { ...(s.prepay[userId]?.paidAt ? { paidAt: s.prepay[userId].paidAt } : {}), at: now, amount };
  return {};
});
/** The opener covers this much for that person when the bill is made; 0 takes it back. It only holds while it is enough. */
const setAdvance = (id, key, amount) => updateSession(id, (s) => {
  if (s.status !== 'open' && s.status !== 'closed') return { error: 'Nitip ini udah gak jalan.' };
  s.advance ||= {};
  if (amount) s.advance[key] = amount; else delete s.advance[key];
  return {};
});
/** The question is answered. `paidAt` keeps their money set aside for this order. */
const markPrepaid = (id, userId, now = Date.now()) => updateSession(id, (s) => { (s.prepay ||= {})[userId] = { paidAt: now }; return {}; });

/** The order this person last said they would pay up front: { session, amount }, or null. */
function prepayClaim(userId, now = Date.now()) {
  const open = Object.values(readDB().sessions)
    .filter((s) => (s.status === 'open' || s.status === 'closed') && now - (s.prepay?.[userId]?.at || 0) < PREPAY_MS)
    .sort((a, b) => b.prepay[userId].at - a.prepay[userId].at);
  return open.length ? { session: open[0], amount: open[0].prepay[userId].amount } : null;
}

/**
 * What each order still needs on top of the deposit its owner has with the opener. balances[i] belongs
 * to orders[i]. Money set aside for another running nitip of the same opener (an older one, or one
 * they paid up front) does not count twice. Returns [{ sum, due, gap, unpriced }]: gap is what is
 * missing, due what still has to be paid: nothing when the opener covers it.
 */
function dues(s, orders, balances, now = Date.now()) {
  const others = Object.values(readDB().sessions).filter((x) => x.id !== s.id && x.creator.id === s.creator.id && isLive(x, now));
  return orders.map((o, i) => {
    const reserved = !o.userId ? 0 : others
      .filter((x) => x.createdAt < s.createdAt || x.prepay?.[o.userId]?.paidAt)
      .reduce((t, x) => { const y = findOrder(x, o.key); return t + (y ? sum(linesOf(x, y)) : 0); }, 0);
    const left = balances[i] > 0 ? Math.max(0, balances[i] - reserved) : balances[i];
    const lines = linesOf(s, o);
    const gap = Math.max(0, sum(lines) - left);
    return { sum: sum(lines), due: gap && s.advance?.[o.key] >= gap ? 0 : gap, gap, unpriced: unpriced(lines) };
  });
}

// ---------- billing ----------
/** One name per person for the bill form; two people with the same name get a number. */
function billNames(s, nameOf = (o) => o.name) {
  const seen = new Set();
  return people(s).map((o) => {
    const base = cut(clean(nameOf(o)) || 'orang', 32);
    let name = base;
    for (let i = 2; seen.has(name.toLowerCase()); i++) name = `${base}#${i}`;
    seen.add(name.toLowerCase());
    return { key: o.key, userId: o.userId, name, lines: o.lines };
  });
}

/** "Nay 15k Paha atas (Dipisah)" per person; ? where a price is still missing. */
const billText = (names) => names
  .map((p) => `${p.name} ${unpriced(p.lines) ? '?' : short(sum(p.lines))} ${linesText(p.lines, ' + ')}`).join('\n');

/**
 * Read the edited bill back. `extra` (delivery, parking) is split evenly to the rupiah.
 * Returns { participants } or { error }.
 */
function parseBill(text, names, extraRaw, creatorId) {
  const known = [...names].sort((a, b) => b.name.length - a.name.length);
  const bad = [];
  const out = [];
  for (const line of String(text || '').split('\n').map((l) => l.trim()).filter(Boolean)) {
    const hit = known.find((p) => line.toLowerCase().startsWith(`${p.name.toLowerCase()} `));
    const rest = hit ? line.slice(hit.name.length).trim() : null;
    const m = hit
      ? /^()((?:rp\.?\s*)?\d[\d.,]*\s*(?:k|rb|ribu)?)(?=\s|$)\s*(.*)$/i.exec(rest)
      : /^(.+?)\s+((?:rp\.?\s*)?\d[\d.,]*\s*(?:k|rb|ribu)?)(?=\s|$)\s*(.*)$/i.exec(line);
    const amount = m ? parseAmount(m[2]) : null;
    if (!amount || amount < MIN_PRICE) { bad.push(line); continue; }
    const mention = !hit && /^<@!?(\d+)>$/.exec(m[1].trim());
    const name = hit ? hit.name : clean(mention ? mention[1] : m[1]);
    const userId = hit ? hit.userId : (mention ? mention[1] : null);
    const same = out.find((p) => (userId ? p.userId === userId : !p.userId && p.username.toLowerCase() === name.toLowerCase()));
    const notes = clean(m[3]);
    if (same) { same.amount += amount; same.notes = [same.notes, notes].filter(Boolean).join(' + '); }
    else out.push({ userId, username: name, amount, notes, paid: false });
  }
  if (bad.length) {
    return { error: `Baris ini belum ada harganya atau gak kebaca:\n${bad.slice(0, 10).map((l) => `• ${cut(clean(l), 90)}`).join('\n')}` };
  }
  if (!out.length) return { error: 'Gak ada orangnya.' };

  const extraText = String(extraRaw || '').trim();
  if (extraText && extraText !== '0') {
    const extra = parseAmount(extraText);
    if (!extra) return { error: `Ongkir "${cut(clean(extraText), 20)}" gak kebaca. Contoh: 10k` };
    const each = Math.floor(extra / out.length);
    let left = extra - each * out.length;
    for (const p of out) {
      const share = each + (left-- > 0 ? 1 : 0);
      p.amount += share;
      p.notes = [p.notes, `ongkir ${short(share)}`].filter(Boolean).join(' + ');
    }
  }
  // Whoever paid at the counter doesn't owe themself.
  for (const p of out) if (p.userId && p.userId === creatorId) p.paid = true;
  return { participants: out };
}

/** Claim the session for billing, so two quick clicks can't create two bills. */
function claimBilling(id, actorId, invoiceGone) {
  return updateSession(id, (s) => {
    if (actorId !== s.creator.id) return { error: 'Cuma yang buka nitip yang bisa.' };
    if (s.status === 'billed' && !(s.invoiceId && invoiceGone(s.invoiceId))) return { error: 'Nitip ini udah jadi tagihan.' };
    s.status = 'billed';
    s.invoiceId = null;
    return {};
  });
}
const finishBilling = (id, invoiceId) => updateSession(id, (s) => { s.invoiceId = invoiceId; delete s.draft; return {}; });
const releaseBilling = (id) => updateSession(id, (s) => { s.status = 'closed'; s.invoiceId = null; return {}; });

module.exports = {
  MAX_PLACES, SELECT_MAX, MIN_PRICE, readDB, update, getSession, updateSession,
  readMenus, getMenu, placeNames, menuGroups, menuToText, textToMenu, saveMenu,
  cut, clean, rp, short, splitPrice, parseDeadline, wibDate, wibTime,
  setPrice, followMenu, setMenuPrice, behindMenu,
  setAdvance, askPrepay, markPrepaid, prepayClaim, dues,
  createSession, activePlaces, people, findOrder, linesOf, sum, unpriced, total, lineText, linesText, mayEdit, uncounted, countExtras,
  liveCards, replaceCard, forgetCard, setPingCard,
  linesFromForm, addLines, removeLine, lineTag, editStart, editLine, hasHistory, lastOrder, regulars, choices, orderedItems, replacementFor, swapItems, repeatLast, guestKey, ensurePerson, setStatus, setPlaces, remindDue, setReminder, staleReminders, clearReminder, closeDue, sellerRecap,
  shoppingList, shoppingText, billNames, billText, parseBill, claimBilling, finishBilling, releaseBilling,
};
