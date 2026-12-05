/**
 * BCA FINANCE TRACKER (Daffa only)
 *
 * myBCA emails every outgoing transaction ("Internet Transaction Journal",
 * "Cash Withdrawal Successful" / "Tarik Tunai Berhasil") to artelamon@gmail.com.
 * Siggy reads that mailbox with a READ-ONLY Gmail token, turns each email into a
 * ledger row, DMs the owner one line per transaction and answers "rekap" in DM.
 *
 * What this can NOT see: money coming in, debit card swipes, ATM withdrawals with
 * a card. BCA sends no email for those (checked in the mailbox, 5 Dec 2026).
 *
 * Privacy:
 *  - everything goes to the owner's DM only, never a channel;
 *  - the ledger is AES-256-GCM encrypted on disk (BCA_LEDGER_KEY);
 *  - account numbers are not stored, only the last 4 digits.
 *
 * Env: GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN, BCA_LEDGER_KEY
 * (64 hex chars), BCA_OWNER_ID (Discord user id). Missing any = feature off.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LEDGER_FILE = path.join(__dirname, '..', 'data', 'bca-ledger.enc');
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const QUERY = 'from:bca@bca.co.id (subject:"Internet Transaction Journal" OR subject:"Cash Withdrawal" OR subject:"Tarik Tunai")';
const BACKFILL_DAYS = 120;
const TZ = 'Asia/Jakarta';

const env = () => ({
  clientId: process.env.GMAIL_CLIENT_ID,
  clientSecret: process.env.GMAIL_CLIENT_SECRET,
  refreshToken: process.env.GMAIL_REFRESH_TOKEN,
  key: process.env.BCA_LEDGER_KEY,
  ownerId: process.env.BCA_OWNER_ID,
});

function enabled() {
  const e = env();
  return Boolean(e.clientId && e.clientSecret && e.refreshToken && e.ownerId && /^[0-9a-f]{64}$/i.test(e.key || ''));
}

// ============ LEDGER (encrypted JSON) ============

function emptyLedger() {
  return { version: 1, lastSyncMs: 0, txs: [], categoryByPayee: {}, dmToTx: {} };
}

function loadLedger() {
  if (!fs.existsSync(LEDGER_FILE)) return emptyLedger();
  const buf = fs.readFileSync(LEDGER_FILE);
  const key = Buffer.from(env().key, 'hex');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const json = Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
  return { ...emptyLedger(), ...JSON.parse(json) };
}

function saveLedger(ledger) {
  const key = Buffer.from(env().key, 'hex');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(ledger), 'utf8'), cipher.final()]);
  const tmp = LEDGER_FILE + '.tmp';
  fs.mkdirSync(path.dirname(LEDGER_FILE), { recursive: true });
  fs.writeFileSync(tmp, Buffer.concat([iv, cipher.getAuthTag(), enc]), { mode: 0o600 });
  fs.renameSync(tmp, LEDGER_FILE);
}

// ============ GMAIL ============

let accessToken = null;
let accessTokenExp = 0;

async function token() {
  if (accessToken && Date.now() < accessTokenExp - 60_000) return accessToken;
  const e = env();
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: e.clientId, client_secret: e.clientSecret,
      refresh_token: e.refreshToken, grant_type: 'refresh_token',
    }),
  });
  const j = await res.json();
  if (!j.access_token) throw new Error(`gmail token refresh failed: ${j.error || res.status} ${j.error_description || ''}`);
  accessToken = j.access_token;
  accessTokenExp = Date.now() + (j.expires_in || 3600) * 1000;
  return accessToken;
}

async function gmail(pathAndQuery) {
  const res = await fetch(`${GMAIL}${pathAndQuery}`, { headers: { Authorization: `Bearer ${await token()}` } });
  if (!res.ok) throw new Error(`gmail ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

/** Message ids (newest first) matching QUERY after a unix-seconds bound. */
async function listIds(afterSec) {
  const ids = [];
  let pageToken;
  do {
    const q = encodeURIComponent(`${QUERY} after:${afterSec}`);
    const j = await gmail(`/messages?q=${q}&maxResults=500${pageToken ? `&pageToken=${pageToken}` : ''}`);
    for (const m of j.messages || []) ids.push(m.id);
    pageToken = j.nextPageToken;
  } while (pageToken);
  return ids;
}

function decodePart(data) {
  return Buffer.from(String(data || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

function findBody(payload, mime) {
  if (!payload) return null;
  if (payload.mimeType === mime && payload.body?.data) return decodePart(payload.body.data);
  for (const p of payload.parts || []) {
    const got = findBody(p, mime);
    if (got) return got;
  }
  return null;
}

async function fetchMessage(id) {
  const m = await gmail(`/messages/${id}?format=full`);
  const headers = Object.fromEntries((m.payload?.headers || []).map((h) => [h.name.toLowerCase(), h.value]));
  const html = findBody(m.payload, 'text/html');
  const text = html ? htmlToText(html) : (findBody(m.payload, 'text/plain') || '');
  return { id: m.id, internalMs: Number(m.internalDate), subject: headers.subject || '', from: headers.from || '', text };
}

// ============ PARSING ============

const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'" };

function htmlToText(html) {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(tr|p|div|h\d|li)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e) => {
      if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t ]+/g, ' ')
    .split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
}

/** "Label : value" lines → { label: value }. First occurrence wins. */
function fields(text) {
  // Real myBCA mails put label, ":" and value in separate cells, so they land on
  // three lines ("Status" / ":" / "Successful"). Fold those back into one line.
  const raw = text.split('\n');
  const lines = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i + 1] === ':' && raw[i] !== ':') {
      let val = raw[i + 2] ?? '';
      let used = 2;
      // "Total Payment" / ":" / "RP" / "53.000": the currency sits in its own cell.
      if (/^(rp|idr)\.?$/i.test(val) && /^[\d.,]+$/.test(raw[i + 3] || '')) { val += ' ' + raw[i + 3]; used = 3; }
      lines.push(`${raw[i]} : ${val}`); i += used; continue;
    }
    if (/^:\s*\S/.test(raw[i + 1] || '') && !raw[i].includes(':')) { lines.push(`${raw[i]} ${raw[i + 1]}`); i += 1; continue; }
    lines.push(raw[i]);
  }
  const out = {};
  for (const line of lines) {
    const m = line.match(/^([A-Za-z][A-Za-z0-9 ./()&'-]{1,60}?)\s*:\s*(.*)$/);
    if (!m) continue;
    const k = m[1].trim().toLowerCase();
    if (!(k in out)) out[k] = m[2].trim();
  }
  return out;
}

/**
 * "IDR 800,000.00" (English mail) or "Rp 800.000,00" / "IDR 800.000,00"
 * (Indonesian mail) → 800000. Null when nothing that looks like money.
 */
function parseAmount(s) {
  if (!s) return null;
  const m = String(s).match(/(\d{1,3}(?:[.,]\d{3})+|\d+)(?:([.,])(\d{1,2}))?(?!\d)/);
  if (!m) return null;
  const whole = m[1].replace(/[.,]/g, '');
  return Number(whole);
}

// Totals first: they already include the fee / admin fee.
const TOTAL_KEYS = ['total payment', 'total pembayaran', 'total transfer', 'total amount', 'total', 'bill total'];
const AMOUNT_KEYS = [
  'transfer amount', 'jumlah transfer', 'payment amount', 'jumlah pembayaran', 'amount', 'nominal',
  'jumlah', 'withdrawal amount', 'jumlah penarikan', 'purchase amount', 'jumlah pembelian',
  'top up amount', 'jumlah top up',
];
const FEE_KEYS = ['fee', 'admin fee', 'biaya', 'biaya admin'];
const PAYEE_KEYS = [
  'beneficiary name', 'nama penerima', 'payment to', 'pembayaran ke', 'company/product name', 'name', 'merchant name', 'nama merchant', 'customer name',
  'nama pelanggan', 'company name', 'nama perusahaan', 'biller', 'nama biller', 'payee', 'to',
];
const TYPE_KEYS = ['product', 'produk', 'transfer type', 'type of transaction', 'jenis transfer', 'transaction type', 'jenis transaksi', 'payment type', 'jenis pembayaran'];
const DATE_KEYS = ['transaction date', 'tanggal transaksi', 'date/time', 'date', 'tanggal'];
const REF_KEYS = ['reference no.', 'reference no', 'no. referensi', 'nomor referensi', 'reference number', 'no referensi'];

const pick = (f, keys) => { for (const k of keys) if (f[k]) return f[k]; return null; };

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, mei: 4, jun: 5, jul: 6, aug: 7, agu: 7, agt: 7, sep: 8, oct: 9, okt: 9, nov: 10, dec: 11, des: 11 };

/** "05 Dec 2026 08:32:22" in WIB → epoch ms. Null when unreadable. */
function parseWibDate(s) {
  const n = String(s || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (n) return Date.UTC(+n[3], +n[2] - 1, +n[1], +(n[4] || 0) - 7, +(n[5] || 0), +(n[6] || 0));
  const m = String(s || '').match(/(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return null;
  const mon = MONTHS[m[2].toLowerCase()];
  if (mon === undefined) return null;
  return Date.UTC(+m[3], mon, +m[1], +(m[4] || 0) - 7, +(m[5] || 0), +(m[6] || 0));
}

/** One BCA email → ledger row, or { skip: reason }. */
function parseEmail(msg) {
  const f = fields(msg.text);
  const isCash = /cash withdrawal|tarik tunai/i.test(msg.subject);
  const status = f.status || f['status transaksi'] || '';
  let amount = parseAmount(pick(f, TOTAL_KEYS));
  if (amount == null) {
    amount = parseAmount(pick(f, AMOUNT_KEYS));
    const fee = parseAmount(pick(f, FEE_KEYS));
    if (amount != null && fee) amount += fee;
  }
  if (amount == null) return { skip: 'no amount' };
  const type = isCash ? 'Tarik tunai (myBCA)' : (pick(f, TYPE_KEYS) || guessType(msg.subject, f));
  let payee = pick(f, PAYEE_KEYS);
  if (!payee && isCash) payee = 'Tarik tunai';
  const acct = f['beneficiary account'] || f['rekening tujuan'] || f['customer id'] || f['nomor pelanggan'] || '';
  return {
    id: msg.id,
    ref: pick(f, REF_KEYS) || null,
    at: parseWibDate(pick(f, DATE_KEYS)) || msg.internalMs,
    type,
    payee: payee || type,
    acctLast4: acct.replace(/\D/g, '').slice(-4) || null,
    amount,
    ok: !status || /success|berhasil/i.test(status),
    status: status || null,
    remarks: (f.remarks || f.berita || f.keterangan || '').replace(/^-$/, '') || null,
    category: null,
    notified: false,
  };
}

function guessType(subject, f) {
  const keys = Object.keys(f).join(' ');
  if (/token|pln|listrik/i.test(keys + ' ' + Object.values(f).join(' '))) return 'Listrik prabayar';
  if (/qris/i.test(keys + ' ' + Object.values(f).join(' '))) return 'QRIS';
  return subject.replace(/^.*?:\s*/, '') || 'Transaksi myBCA';
}

// ============ SYNC ============

let syncing = false;

/**
 * Pull new BCA mails into the ledger. On the very first run it backfills
 * BACKFILL_DAYS silently (marked notified). Returns the rows that still need a DM.
 */
async function sync() {
  if (syncing) return [];
  syncing = true;
  try {
    const ledger = loadLedger();
    const firstRun = !ledger.lastSyncMs;
    const after = firstRun
      ? Math.floor(Date.now() / 1000) - BACKFILL_DAYS * 86400
      : Math.floor(ledger.lastSyncMs / 1000) - 2 * 86400; // overlap, dedupe by id
    const known = new Set(ledger.txs.map((t) => t.id));
    const ids = (await listIds(after)).filter((id) => !known.has(id));
    let skipped = 0;
    for (const id of ids.reverse()) { // oldest first
      const row = parseEmail(await fetchMessage(id));
      if (row.skip) { skipped++; console.warn(`[BCA] skipped ${id}: ${row.skip}`); continue; }
      row.category = ledger.categoryByPayee[payeeKey(row.payee)] || null;
      if (firstRun) row.notified = true;
      ledger.txs.push(row);
    }
    ledger.txs.sort((a, b) => a.at - b.at);
    ledger.lastSyncMs = Date.now();
    saveLedger(ledger);
    if (ids.length) console.log(`[BCA] synced ${ids.length - skipped} new, ${skipped} skipped${firstRun ? ' (backfill)' : ''}`);
    return ledger.txs.filter((t) => !t.notified);
  } finally {
    syncing = false;
  }
}

const payeeKey = (p) => String(p || '').trim().toUpperCase();
const rp = (n) => 'Rp' + Number(n || 0).toLocaleString('id-ID');
const wib = (ms, opts) => new Date(ms).toLocaleString('id-ID', { timeZone: TZ, ...opts });

function txLine(t) {
  const time = wib(t.at, { hour: '2-digit', minute: '2-digit' });
  const cat = t.category ? ` · 🏷️ ${t.category}` : '';
  const fail = t.ok ? '' : ` · ⚠️ ${t.status}`;
  const rem = t.remarks ? ` · "${t.remarks}"` : '';
  return `💸 **-${rp(t.amount)}** → ${t.payee} (${t.type}) · ${time}${rem}${cat}${fail}`;
}

/** Sync, then DM each new row to the owner. Safe to call on a timer. */
async function pollAndNotify(client) {
  if (!enabled()) return;
  const pending = await sync();
  if (!pending.length) return;
  const owner = await client.users.fetch(env().ownerId);
  const ledger = loadLedger();
  for (const p of pending) {
    const t = ledger.txs.find((x) => x.id === p.id);
    if (!t || t.notified) continue;
    const hint = t.category ? '' : '\n-# Bales pesan ini pakai `kat <nama>` buat ngasih kategori.';
    const sent = await owner.send({ content: txLine(t) + hint, allowedMentions: { parse: [] } });
    t.notified = true;
    ledger.dmToTx[sent.id] = t.id;
  }
  saveLedger(ledger);
}

// ============ RECAP ============

/** Start (inclusive) and end (exclusive) in epoch ms for a WIB calendar range. */
function wibRange(kind, now = Date.now()) {
  const d = new Date(now + 7 * 3600 * 1000); // shift so UTC getters read WIB
  const y = d.getUTCFullYear(); const mo = d.getUTCMonth(); const day = d.getUTCDate();
  const at = (yy, mm, dd) => Date.UTC(yy, mm, dd) - 7 * 3600 * 1000;
  if (kind === 'hari') return { start: at(y, mo, day), end: at(y, mo, day + 1), label: `hari ini (${wib(now, { day: 'numeric', month: 'short' })})` };
  if (kind === 'kemarin') return { start: at(y, mo, day - 1), end: at(y, mo, day), label: 'kemarin' };
  if (kind === 'minggu') return { start: at(y, mo, day - 6), end: at(y, mo, day + 1), label: '7 hari terakhir' };
  if (kind === 'bulanlalu') return { start: at(y, mo - 1, 1), end: at(y, mo, 1), label: wib(at(y, mo - 1, 15), { month: 'long', year: 'numeric' }) };
  return { start: at(y, mo, 1), end: at(y, mo + 1, 1), label: wib(now, { month: 'long', year: 'numeric' }) };
}

function recapText(kind) {
  const { start, end, label } = wibRange(kind);
  const txs = loadLedger().txs.filter((t) => t.ok && t.at >= start && t.at < end);
  if (!txs.length) return `📒 Rekap ${label}: belum ada transaksi keluar yang kecatet.`;
  const total = txs.reduce((s, t) => s + t.amount, 0);
  const by = (keyOf) => {
    const m = new Map();
    for (const t of txs) { const k = keyOf(t); m.set(k, (m.get(k) || 0) + t.amount); }
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  };
  const cats = by((t) => t.category || 'belum dikategoriin');
  const payees = by((t) => t.payee).slice(0, 5);
  const lines = [
    `📒 **Rekap ${label}** · keluar **${rp(total)}** dari ${txs.length} transaksi`,
    '',
    '**Per kategori**',
    ...cats.map(([k, v]) => `- ${k}: ${rp(v)}`),
    '',
    '**Paling gede ke**',
    ...payees.map(([k, v]) => `- ${k}: ${rp(v)}`),
    '',
    '-# Cuma uang keluar lewat myBCA + tarik tunai myBCA. Uang masuk & gesek debit gak ada emailnya dari BCA.',
  ];
  return lines.join('\n');
}

// ============ DM COMMANDS ============

const RECAP_RE = /^rekap(?:\s+(hari|hari ini|kemarin|minggu|bulan|bulan ini|bulan lalu|bulanlalu))?\s*$/i;
const CAT_RE = /^kat(?:egori)?\s+(.{1,40})$/i;

/**
 * Handle an owner DM if it is a finance command. Returns true when handled,
 * so the caller stops (the payment-proof DM flow must not see it).
 */
async function handleOwnerDM(message) {
  if (!enabled() || message.author.id !== env().ownerId) return false;
  const text = (message.content || '').trim();

  const r = text.match(RECAP_RE);
  if (r) {
    const k = (r[1] || 'bulan').toLowerCase().replace(/\s+/g, '').replace('hariini', 'hari').replace('bulanini', 'bulan');
    await message.reply({ content: recapText(k), allowedMentions: { parse: [] } });
    return true;
  }

  const c = text.match(CAT_RE);
  if (c && message.reference?.messageId) {
    const ledger = loadLedger();
    const txId = ledger.dmToTx[message.reference.messageId];
    const t = txId && ledger.txs.find((x) => x.id === txId);
    if (!t) return false;
    const cat = c[1].trim().toLowerCase();
    t.category = cat;
    ledger.categoryByPayee[payeeKey(t.payee)] = cat;
    // Same payee, still uncategorised → same category.
    let also = 0;
    for (const x of ledger.txs) if (!x.category && payeeKey(x.payee) === payeeKey(t.payee)) { x.category = cat; also++; }
    saveLedger(ledger);
    await message.reply({
      content: `🏷️ ${t.payee} → **${cat}**. Transaksi berikutnya ke ${t.payee} otomatis masuk kategori ini${also ? ` (+${also} transaksi lama ikut)` : ''}.`,
      allowedMentions: { parse: [] },
    });
    return true;
  }
  return false;
}

/** Daily DM at 21:00 WIB when there was spending today. */
async function sendDailyRecap(client) {
  if (!enabled()) return;
  await pollAndNotify(client).catch((e) => console.error('[BCA] poll before recap failed:', e.message));
  const { start, end } = wibRange('hari');
  if (!loadLedger().txs.some((t) => t.ok && t.at >= start && t.at < end)) return;
  const owner = await client.users.fetch(env().ownerId);
  await owner.send({ content: recapText('hari'), allowedMentions: { parse: [] } });
}

async function sendMonthlyRecap(client) {
  if (!enabled()) return;
  const owner = await client.users.fetch(env().ownerId);
  await owner.send({ content: recapText('bulanlalu'), allowedMentions: { parse: [] } });
}

module.exports = {
  enabled, sync, pollAndNotify, handleOwnerDM, sendDailyRecap, sendMonthlyRecap,
  recapText, loadLedger,
  // exported for tests
  htmlToText, fields, parseAmount, parseWibDate, parseEmail, wibRange, txLine,
  _listIds: listIds, _fetchMessage: fetchMessage,
};
