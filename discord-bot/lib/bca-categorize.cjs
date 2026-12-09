/**
 * BCA AUTO-CATEGORIES: give every outgoing row a spending category, so the
 * /invoice/keuangan donut and the recap don't pile up in "belum dikategoriin".
 *
 * Three layers, first hit wins; a manual choice is never overwritten:
 *   1. merchant memory  ledger.merchantCategories[key] = { category, manual, source }
 *      written by the owner ("kat X" in DM, the web sheet) and by layer 3;
 *   2. Indonesian keyword rules (instant, free);
 *   3. optional LLM fallback (OPENAI_API_KEY): only the merchant name and a short
 *      type are sent, never an amount or account; answers are cached in layer 1,
 *      "not sure" included, so a merchant is asked once.
 *
 * Rows carry `category` + `categorySource` ('manual' | 'memory' | 'rule' | 'ai').
 * A row with a category and no source predates this module and was set by hand,
 * so it counts as manual.
 */

const STANDARD = ['Makan', 'Jajan & Kopi', 'Transport', 'Belanja', 'Tagihan & Pulsa', 'Langganan & Digital', 'Lifestyle', 'Transfer'];
const STANDARD_BY_LOWER = new Map(STANDARD.map((c) => [c.toLowerCase(), c]));

/**
 * "makan" -> "Makan". A custom name keeps the casing it was typed with
 * ("Transfer ke Ortu"), unless the same name already exists in another casing
 * (`known`), then that one is reused so one category never splits in two.
 */
function canonicalCategory(raw, known = []) {
  const t = String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  if (!t) return null;
  const lower = t.toLowerCase();
  return STANDARD_BY_LOWER.get(lower) || known.find((k) => typeof k === 'string' && k.toLowerCase() === lower) || t;
}

/** Every category name already used in the ledger (for canonicalCategory). */
function knownCategories(ledger) {
  const set = new Set();
  for (const r of [...(ledger.txs || []), ...((ledger.live && ledger.live.rows) || [])]) if (r.category) set.add(r.category);
  for (const m of Object.values(ledger.merchantCategories || {})) if (m && m.category) set.add(m.category);
  return [...set];
}

const norm = (s) => ` ${String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim()} `;

// Bank labels and transfer types: describe the channel, not the merchant.
const GENERIC = [
  /^qris( payment| transfer)?$/, /^trsf e ?banking (cr|db)$/, /^transaksi debit$/, /^bi ?fast (cr|db)$/, /^biaya adm/,
  /^transfer to /, /^tarik tunai/, /^mybca$/, /^setoran tunai/, /^kartu debit/, /^flazz top up$/, /^pln prepaid$/,
  /^mobile data /, /^phone credit /, /^transaksi mybca$/,
];

/** Normalised merchant key, or null when the name is only a bank label. */
function merchantKey(name) {
  const k = norm(name).trim();
  if (k.length < 2 || GENERIC.some((re) => re.test(k))) return null;
  return k.slice(0, 80);
}

const W = (...words) => words.map((w) => norm(w));
// Checked in this order, first match wins: bills and subscriptions first, then food
// (gofood before gojek), drinks/snacks, transport, shops. Words match whole words only.
const RULES = [
  ['Tagihan & Pulsa', W('pln', 'listrik', 'token listrik', 'pulsa', 'paket data', 'mobile data', 'phone credit', 'telkomsel', 'mytelkomsel', 'xl', 'axis',
    'indosat', 'im3', 'tri', 'smartfren', 'by u', 'biznet', 'indihome', 'first media', 'myrepublic', 'cbn', 'wifi', 'pdam', 'bpjs', 'pbb', 'samsat', '3 prabayar', '3 pulsa')],
  ['Langganan & Digital', W('netflix', 'spotify', 'youtube', 'apple', 'icloud', 'google one', 'google play', 'openai', 'chatgpt', 'anthropic', 'claude', 'cursor',
    'github', 'discord', 'nitro', 'steam', 'playstation', 'nintendo', 'cloudflare', 'vercel', 'digitalocean', 'hetzner', 'vultr', 'aws', 'namecheap',
    'porkbun', 'canva', 'figma', 'notion', 'vidio', 'disney', 'prime video')],
  // Personal care and going out. Before food and shops: their broad words
  // ("food", "store", "toko") would otherwise catch e.g. a hotel restaurant.
  ['Lifestyle', W('barber', 'barbershop', 'cukur', 'pangkas', 'pangkas rambut', 'salon', 'haircut', 'hair studio', 'spa', 'massage', 'pijat', 'reflexology', 'refleksi',
    'laundry', 'dry clean', 'dry cleaning', 'skincare', 'klinik kecantikan', 'gym', 'fitness', 'pilates', 'yoga', 'bioskop', 'cgv', 'xxi', 'cinema', 'cinepolis',
    'karaoke', 'billiard', 'biliar', 'bowling', 'timezone', 'arcade', 'photobox', 'fotobox', 'tiket com', 'tix id', 'loket', 'konser', 'hotel', 'staycation')],
  ['Makan', W('gofood', 'grabfood', 'shopeefood', 'rumah makan', 'rm', 'warteg', 'warung nasi', 'geprek', 'nasi', 'ayam', 'bebek', 'bakmi', 'mie', 'soto',
    'bakso', 'sate', 'padang', 'ramen', 'sushi', 'udon', 'katsu', 'resto', 'restoran', 'restaurant', 'diner', 'bistro', 'pecel', 'penyetan', 'lalapan',
    'kfc', 'mcd', 'mcdonald', 'mcdonalds', 'hokben', 'solaria', 'marugame', 'yoshinoya', 'richeese', 'wingstop', 'pizza', 'burger', 'kebab', 'dimsum',
    'kwetiau', 'bihun', 'bubur', 'lontong', 'gado', 'ketoprak', 'seblak', 'nasi uduk', 'nasi goreng', 'bakmi gm', 'mie gacoan', 'gacoan', 'warung makan',
    'kantin', 'catering', 'steak', 'chicken', 'food', 'kitchen', 'dapur', 'makan')],
  ['Jajan & Kopi', W('kopi', 'coffee', 'warkop', 'cafe', 'caffe', 'starbucks', 'fore', 'kenangan', 'tomoro', 'tuku', 'janji jiwa', 'point coffee', 'mixue',
    'tebu', 'teh', 'tea', 'boba', 'chatime', 'haus', 'roti', 'bakery', 'holland bakery', 'breadtalk', 'jco', 'dunkin', 'es krim', 'gelato', 'nescafe',
    'matcha', 'snack', 'martabak', 'pisang', 'cireng', 'gorengan', 'kue', 'pastry', 'donat', 'juice', 'jus', 'minuman')],
  ['Transport', W('gojek', 'gopay ride', 'goride', 'gocar', 'grab', 'maxim', 'indrive', 'bluebird', 'taxi', 'taksi', 'mrt', 'transjakarta', 'krl', 'commuter',
    'kai', 'kereta', 'whoosh', 'parkir', 'parking', 'secure parking', 'spbu', 'pertamina', 'shell', 'bp', 'vivo', 'bensin', 'tol', 'jasa marga', 'flazz',
    'e money', 'emoney', 'brizzi', 'lrt', 'damri')],
  ['Belanja', W('indomaret', 'alfamart', 'alfamidi', 'familymart', 'lawson', 'circle k', 'superindo', 'hypermart', 'ranch market', 'farmers market',
    'sembako', 'minimarket', 'supermarket', 'tokopedia', 'shopee', 'blibli', 'lazada', 'tiktok shop', 'taobao', 'uniqlo', 'h and m', 'zara', 'ikea',
    'ace hardware', 'azko', 'mr diy', 'miniso', 'guardian', 'watsons', 'apotek', 'kimia farma', 'century', 'k24', 'mart', 'store', 'toko')],
];
// Bank types that mean money to a person / cash when no merchant rule matched.
const TRANSFER_RE = /^(transfer to |qris transfer|trsf e[ -]?banking db|bi[ -]?fast db|tarik tunai)/i;

/** Layer 2 for one row: { category } or null. `name` = merchant, `kind` = bank type/label, `note` = remarks/trailer. */
function ruleCategory({ name, kind, note }) {
  const hay = norm(`${name || ''} ${kind || ''} ${note || ''}`);
  for (const [cat, words] of RULES) if (words.some((w) => hay.includes(w))) return cat;
  if (/flazz top up/i.test(kind || '')) return 'Transport';
  if (TRANSFER_RE.test(String(kind || '').trim())) return 'Transfer';
  return null;
}

/** Ledger keys used here, created on first use. Old payee memory becomes manual merchant memory. */
function memory(ledger) {
  if (!ledger.merchantCategories) {
    ledger.merchantCategories = {};
    for (const [payee, cat] of Object.entries(ledger.categoryByPayee || {})) {
      const k = merchantKey(payee);
      if (k && cat) ledger.merchantCategories[k] = { category: canonicalCategory(cat), manual: true, source: 'manual' };
    }
  }
  return ledger.merchantCategories;
}

const isManual = (row) => row.categorySource === 'manual' || (row.category && !row.categorySource);

/** What a row looks like to the categorizer. Email tx: payee/type/remarks. Live row: party/label/desc. */
function viewOf(row) {
  if ('payee' in row) return { name: row.payee, kind: row.type, note: row.remarks, out: true };
  return { name: row.party, kind: row.label, note: row.desc, out: row.dir === 'out' };
}

/**
 * Fill or refresh the category of one row (layers 1 and 2). Manual rows and
 * money coming in are left alone. Returns the merchant key when nothing matched
 * (a candidate for layer 3), else null.
 */
function categorizeRow(ledger, row) {
  if (isManual(row)) return null;
  const v = viewOf(row);
  if (!v.out) return null;
  const key = merchantKey(v.name);
  const mem = key ? memory(ledger)[key] : null;
  if (mem && mem.category) { row.category = mem.category; row.categorySource = mem.manual ? 'manual' : 'memory'; return null; }
  const cat = ruleCategory(v);
  if (cat) { row.category = cat; row.categorySource = 'rule'; return null; }
  row.category = null; row.categorySource = null;
  return key && !(mem && mem.asked) ? key : null;
}

/** Layers 1+2 over every email and live row. Returns { changed, unknown: Map(key -> kind) }. */
function categorizeLedger(ledger) {
  memory(ledger);
  let changed = 0;
  const unknown = new Map();
  for (const row of [...ledger.txs, ...((ledger.live && ledger.live.rows) || [])]) {
    const before = `${row.category ?? null}|${row.categorySource ?? null}`;
    const key = categorizeRow(ledger, row);
    if (key) unknown.set(key, viewOf(row).kind || '');
    if (`${row.category ?? null}|${row.categorySource ?? null}` !== before) changed++;
  }
  return { changed, unknown };
}

/** The owner chose a category for this merchant: remember it as manual. */
function rememberManual(ledger, name, category) {
  const key = merchantKey(name);
  if (!key) return null;
  if (category) memory(ledger)[key] = { category, manual: true, source: 'manual' };
  else delete memory(ledger)[key];
  return key;
}

// ============ LAYER 3: LLM fallback ============

const AI_BATCH = 40;

/**
 * Ask the LLM about merchant names nothing else recognised. Returns
 * Map(key -> category|null); throws on transport errors (caller decides).
 */
async function askLlm(items, { apiKey = process.env.OPENAI_API_KEY, model = process.env.BCA_CATEGORY_MODEL || 'gpt-4o-mini', fetchImpl = fetch } = {}) {
  if (!apiKey || !items.length) return new Map();
  const list = items.slice(0, AI_BATCH).map(([key, kind], i) => `${i + 1}. ${key}${kind ? ` (${String(kind).slice(0, 30)})` : ''}`).join('\n');
  const res = await fetchImpl('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: `You sort Indonesian bank payment merchants into spending categories. Allowed: ${STANDARD.map((c) => JSON.stringify(c)).join(', ')}. "Lifestyle" = personal care and going out (barber, salon, laundry, gym, cinema, karaoke, hotel). Use null when the name could be several things or is a person's name. Answer JSON {"items":[{"n":<number>,"category":<allowed or null>}]}.` },
        { role: 'user', content: list },
      ],
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`llm http ${res.status}`);
  const j = await res.json();
  const parsed = JSON.parse(j.choices?.[0]?.message?.content || '{}');
  const out = new Map();
  for (const it of Array.isArray(parsed.items) ? parsed.items : []) {
    const item = items[Number(it.n) - 1];
    if (!item) continue;
    out.set(item[0], STANDARD.includes(it.category) ? it.category : null);
  }
  return out;
}

let aiRunning = false;

/**
 * Background layer 3 over everything still unknown, then re-apply memory.
 * `update` = bca-finance's updateLedger (load-mutate-save, no await inside).
 * Never throws; returns { asked, learned } for logs/tests.
 */
async function runAiFallback(update, opts = {}) {
  if (aiRunning || !(opts.apiKey || process.env.OPENAI_API_KEY)) return { asked: 0, learned: 0, skipped: true };
  aiRunning = true;
  try {
    const unknown = update((ledger) => [...categorizeLedger(ledger).unknown.entries()]);
    if (!unknown.length) return { asked: 0, learned: 0 };
    const batch = unknown.slice(0, AI_BATCH);
    let answers;
    try { answers = await askLlm(batch, opts); }
    catch (e) { console.error('[BCA categorize] llm failed:', e.message); return { asked: batch.length, learned: 0, error: true }; }
    return update((ledger) => {
      const mem = memory(ledger);
      let learned = 0;
      for (const [key] of batch) {
        if (mem[key] && mem[key].manual) continue; // owner decided meanwhile
        const category = answers.has(key) ? answers.get(key) : null;
        mem[key] = { category, manual: false, source: 'ai', asked: true };
        if (category) learned++;
      }
      categorizeLedger(ledger);
      return { asked: batch.length, learned };
    });
  } finally {
    aiRunning = false;
  }
}

/** Aggregate only (no merchant names, no amounts): rows per category for outgoing rows. */
function categoryStats(ledger) {
  const out = {};
  const rows = [...ledger.txs.filter((t) => t.ok !== false), ...((ledger.live && ledger.live.rows) || []).filter((r) => r.dir === 'out')];
  for (const r of rows) {
    const k = r.category || 'belum dikategoriin';
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

module.exports = {
  STANDARD, canonicalCategory, knownCategories, merchantKey, ruleCategory, categorizeRow, categorizeLedger, rememberManual,
  askLlm, runAiFallback, categoryStats, isManual, memory,
};
