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
const estatement = require('./bca-estatement.cjs');
const cat = require('./bca-categorize.cjs');

// BCA_LEDGER_FILE only for tests, so they never touch the real ledger.
const LEDGER_FILE = process.env.BCA_LEDGER_FILE || path.join(__dirname, '..', 'data', 'bca-ledger.enc');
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
  // statements: { 'YYYY-MM': { account4, importedAt, summary, rows: [{ at, dir, amount, desc, party }] } }
  return { version: 1, lastSyncMs: 0, txs: [], categoryByPayee: {}, dmToTx: {}, statements: {} };
}

/**
 * Load → mutate → save with no await in between, so two async jobs (mail sync,
 * a DM command, a statement import) never overwrite each other's writes.
 */
function updateLedger(mutate) {
  const ledger = loadLedger();
  const out = mutate(ledger);
  saveLedger(ledger);
  return out;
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
    const snap = loadLedger();
    const firstRun = !snap.lastSyncMs;
    const startedAt = Date.now();
    const after = firstRun
      ? Math.floor(startedAt / 1000) - BACKFILL_DAYS * 86400
      : Math.floor(snap.lastSyncMs / 1000) - 2 * 86400; // overlap, dedupe by id
    const known = new Set(snap.txs.map((t) => t.id));
    const ids = (await listIds(after)).filter((id) => !known.has(id));
    const fresh = [];
    let skipped = 0;
    for (const id of ids.reverse()) { // oldest first
      const row = parseEmail(await fetchMessage(id));
      if (row.skip) { skipped++; console.warn(`[BCA] skipped ${id}: ${row.skip}`); continue; }
      if (firstRun) row.notified = true;
      fresh.push(row);
    }
    if (ids.length) console.log(`[BCA] synced ${ids.length - skipped} new, ${skipped} skipped${firstRun ? ' (backfill)' : ''}`);
    const pending = updateLedger((ledger) => {
      const have = new Set(ledger.txs.map((t) => t.id));
      for (const row of fresh) {
        if (have.has(row.id)) continue;
        row.category = null;
        cat.categorizeRow(ledger, row); // merchant memory, then keyword rules
        ledger.txs.push(row);
      }
      ledger.txs.sort((a, b) => a.at - b.at);
      ledger.lastSyncMs = startedAt;
      return ledger.txs.filter((t) => !t.notified);
    });
    if (fresh.length) scheduleAiCategories();
    return pending;
  } finally {
    syncing = false;
  }
}

const payeeKey = (p) => String(p || '').trim().toUpperCase();
const rp = (n) => 'Rp' + Math.round(Number(n || 0)).toLocaleString('id-ID');
const wib = (ms, opts) => new Date(ms).toLocaleString('id-ID', { timeZone: TZ, ...opts });

/** The DM for one payment from the BCA mail, with a menu for its category; note = what a pick just did. */
function txCard(t, note = null) {
  const { card, table, md, categoryMenu } = require('./money-card.cjs');
  return card('out', [
    `### -${rp(t.amount)}\nKe **${md(t.payee || 'tanpa nama')}**${t.ok ? '' : `\n⚠️ ${md(t.status || 'gagal')}`}`,
    table([
      ['Jenis', md(t.type)],
      ['Kategori', t.category ? md(t.category) : 'belum ada'],
      ['Jam', wib(t.at, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })],
      ['Catatan', md(t.remarks)],
    ]),
    note,
  ], categoryMenu(t, [...new Set([...cat.knownCategories(loadLedger()), ...cat.STANDARD])]));
}

/**
 * One DM listing the rows a live sync just added (newest first, max 10).
 * Skips outgoing rows the myBCA email already DM'd (same amount, within a day)
 * and credits that already got a DM (bill match, or the phone's notification).
 * Returns the card to send, or null when nothing is left.
 */
function liveDigest(added, { skip = new Set(), nowMs = Date.now() } = {}) {
  const { card, md } = require('./money-card.cjs');
  const emailed = (loadLedger().txs || []).filter((t) => t.notified);
  const fromEmail = (r) => r.dir === 'out' && emailed.some((t) => Math.abs(Number(t.amount) - r.amount) < 1
    && Math.abs((Number(t.at) || 0) - (r.at || dayStart(r.day))) <= DAY_MS * 1.5);
  const told = new Set(emailed.map((t) => t.id));
  const dup = new Set(liveView().filter((r) => r.dupEmail && told.has(r.dupEmail)).map((r) => r.id));
  const rows = (added || []).filter((r) => !skip.has(r) && !dup.has(r.id) && !fromEmail(r) && !r.announced)
    .sort((a, b) => (b.at || 0) - (a.at || 0) || (b.seenAt || 0) - (a.seenAt || 0));
  if (!rows.length) return null;
  const line = (r) => {
    const who = r.party || r.label || (r.desc ? r.desc.slice(0, 40) : 'tanpa keterangan');
    const tag = r.category ? `, ${md(r.category)}` : '';
    const when = r.pending ? 'pending' : wib(r.at || dayStart(r.day), { day: 'numeric', month: 'short' });
    return `${r.dir === 'in' ? '🟢 **+' : '🔴 **-'}${rp(r.amount)}** ${md(who, 60)}\n-# ${when}${tag}`;
  };
  const shown = rows.slice(0, 10).map(line);
  const more = rows.length > 10 ? `\ndan ${rows.length - 10} lagi` : '';
  const inSum = rows.filter((r) => r.dir === 'in').reduce((n, r) => n + r.amount, 0);
  const outSum = rows.filter((r) => r.dir === 'out').reduce((n, r) => n + r.amount, 0);
  const sums = [inSum ? `Masuk **${rp(inSum)}**` : '', outSum ? `Keluar **${rp(outSum)}**` : ''].filter(Boolean).join('\n');
  return card('new', [`### ${rows.length} transaksi baru di BCA\n${sums}`, shown.join('\n') + more, budgetWarnings(nowMs).join('\n')]);
}

/** Sync, then DM each new row to the owner. Safe to call on a timer. */
async function pollAndNotify(client) {
  if (!enabled()) return;
  const pending = await sync();
  if (!pending.length) return;
  // New myBCA email = money just moved (only syncs with BCA_SYNC_AUTO=1).
  require('./bca-sync.cjs').request('email');
  const owner = await client.users.fetch(env().ownerId);
  for (const t of pending) {
    const sent = await owner.send(txCard(t));
    updateLedger((ledger) => {
      const x = ledger.txs.find((y) => y.id === t.id);
      if (x) x.notified = true;
      ledger.dmToTx[sent.id] = t.id;
    });
  }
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
  const ym = /^(\d{4})-(\d{2})$/.exec(kind);
  if (ym) {
    const yy = +ym[1]; const mm = +ym[2] - 1;
    return { start: at(yy, mm, 1), end: at(yy, mm + 1, 1), label: wib(at(yy, mm, 15), { month: 'long', year: 'numeric' }) };
  }
  if (kind === 'bulanlalu') return { start: at(y, mo - 1, 1), end: at(y, mo, 1), label: wib(at(y, mo - 1, 15), { month: 'long', year: 'numeric' }) };
  return { start: at(y, mo, 1), end: at(y, mo + 1, 1), label: wib(now, { month: 'long', year: 'numeric' }) };
}

const sumBy = (rows, keyOf) => {
  const m = new Map();
  for (const t of rows) { const k = keyOf(t); m.set(k, (m.get(k) || 0) + t.amount); }
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
};

function recapText(kind) {
  const { start, end, label } = wibRange(kind);
  const ledger = loadLedger();
  const view = liveView(ledger);
  const txs = ledger.txs.filter((t) => t.ok && t.at >= start && t.at < end);
  const stRows = Object.values(ledger.statements || {}).flatMap((s) => s.rows).filter((r) => r.at >= start && r.at < end);
  const stIn = stRows.filter((r) => r.dir === 'in');
  const stOut = stRows.filter((r) => r.dir === 'out');
  const bills = siggyBills().filter((b) => b.at >= start && b.at < end);
  const liveRows = view.filter((r) => !r.inStatement && !r.refunded && r.at >= start && r.at < end);
  const phoneRows = notifRows(ledger).filter((r) => r.at >= start && r.at < end);
  if (!txs.length && !stRows.length && !bills.length && !liveRows.length && !phoneRows.length) return `📒 Rekap ${label}: belum ada transaksi yang kecatet.`;

  const lines = [`📒 **Rekap ${label}**`, ''];
  if (stRows.length) {
    const inSum = stIn.reduce((s, r) => s + r.amount, 0);
    const outSum = stOut.reduce((s, r) => s + r.amount, 0);
    const net = inSum - outSum;
    lines.push(
      '**Menurut e-statement BCA** (lengkap, termasuk uang masuk & gesek debit)',
      `- Masuk: **${rp(inSum)}** dari ${stIn.length} transaksi`,
      `- Keluar: **${rp(outSum)}** dari ${stOut.length} transaksi`,
      `- Selisih: **${net >= 0 ? '+' : '-'}${rp(Math.abs(net))}**`,
      '',
      '**Masuk paling gede dari**',
      ...sumBy(stIn, (r) => r.party).slice(0, 5).map(([k, v]) => `- ${k}: ${rp(v)}`),
      '',
    );
  }
  const readTo = ledger.lastLiveSync?.okAt;
  if (liveRows.length) {
    const lIn = liveRows.filter((r) => r.dir === 'in');
    const lOut = liveRows.filter((r) => r.dir === 'out');
    const inSum = lIn.reduce((s, r) => s + r.amount, 0);
    const outSum = lOut.reduce((s, r) => s + r.amount, 0);
    const extra = lOut.filter((r) => !r.dupEmail);
    lines.push(
      `**Menurut mutasi myBCA**${readTo && readTo < end ? ` (kebaca sampai ${wib(readTo, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}, sesudahnya belum)` : ''}`,
      `- Masuk: **${rp(inSum)}** dari ${lIn.length} transaksi`,
      `- Keluar: **${rp(outSum)}** dari ${lOut.length} transaksi${extra.length ? ` (${extra.length} gak ada emailnya, ${rp(extra.reduce((s, r) => s + r.amount, 0))})` : ''}`,
      ...(lIn.length ? ['', '**Masuk paling gede dari**', ...sumBy(lIn, (r) => r.party).slice(0, 5).map(([k, v]) => `- ${k}: ${rp(v)}`)] : []),
      '',
    );
  }
  if (phoneRows.length) {
    lines.push(
      `**Masuk dari notif iPhone** (belum kebaca di mutasi) · **${rp(phoneRows.reduce((s, r) => s + r.amount, 0))}** dari ${phoneRows.length} transaksi`,
      ...sumBy(phoneRows, (r) => r.party).slice(0, 5).map(([k, v]) => `- ${k}: ${rp(v)}`),
      '',
    );
  }
  if (txs.length) {
    const total = txs.reduce((s, t) => s + t.amount, 0);
    lines.push(
      `**Keluar lewat myBCA (dari email)** · **${rp(total)}** dari ${txs.length} transaksi`,
      '',
      '**Per kategori**',
      ...sumBy(txs, (t) => t.category || 'belum dikategoriin').map(([k, v]) => `- ${k}: ${rp(v)}`),
      '',
      '**Paling gede ke**',
      ...sumBy(txs, (t) => t.payee).slice(0, 5).map(([k, v]) => `- ${k}: ${rp(v)}`),
      '',
    );
  }
  if (bills.length) {
    const s = billSums(bills);
    lines.push(
      `**Tagihan Siggy** (${bills.length} tagihan, bagian lu gak diitung)`,
      `- Udah dibayar balik: **${rp(s.paid)}** (${s.paidN} orang)`,
      ...(s.unpaidN ? [`- Belum bayar: **${rp(s.unpaid)}** (${s.unpaidN} orang)`] : []),
      '',
    );
  }
  const est = end > Date.now() ? estimateBalance() : null;
  if (est?.source === 'live') {
    lines.push(
      `**Saldo sekarang: ${rp(est.estimate)}**`,
      `-# Saldo myBCA ${wib(est.liveAt, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} ${rp(est.liveBalance)}${est.notifIn ? ` + masuk dari notif iPhone ${rp(est.notifIn)}` : ''}${est.out ? ` − keluar myBCA sesudahnya ${rp(est.out)}` : ''}.`,
      '',
    );
  } else if (est) {
    lines.push(
      `**Saldo sekarang, perkiraan paling nggak: ${rp(est.estimate)}**`,
      `-# Saldo akhir ${est.asOf} ${rp(est.closing)}${est.incomes.filter((x) => x.total).map((x) => ` + ${x.payer} ${rp(x.total)}`).join('')}${est.siggyIn ? ` + tagihan Siggy ${rp(est.siggyIn)}` : ''} − myBCA ${rp(est.out)}. Transfer masuk lain belum keliatan, jadi saldo asli biasanya lebih gede.`,
      '',
    );
  }
  lines.push(stRows.length
    ? '-# E-statement = angka resmi BCA. Data email cuma uang keluar lewat myBCA.'
    : liveRows.length ? '-# Mutasi live = daftar dari myBCA langsung, kepake sampai e-statement bulannya dikirim. Data email cuma uang keluar lewat myBCA.'
    : `-# Mutasi periode ini belum kebaca, jadi cuma yang keliatan dari email myBCA${phoneRows.length ? ' sama notif iPhone' : ''}. Sisanya baru keliatan setelah \`sync\` atau PDF e-statement dikirim ke sini.`);
  return lines.join('\n').slice(0, 1990);
}

// ============ E-STATEMENT IMPORT ============

const MONTH_WORDS = {
  jan: 1, januari: 1, january: 1, feb: 2, februari: 2, february: 2, mar: 3, maret: 3, march: 3,
  apr: 4, april: 4, mei: 5, may: 5, jun: 6, juni: 6, june: 6, jul: 7, juli: 7, july: 7,
  agu: 8, agt: 8, agustus: 8, aug: 8, august: 8, sep: 9, september: 9, okt: 10, oktober: 10,
  oct: 10, october: 10, nov: 11, november: 11, des: 12, desember: 12, dec: 12, december: 12,
};

/** "nov", "november 2025", "2026-11", "11/2026" → "YYYY-MM" (current year by default). */
function monthKey(s) {
  const t = s.toLowerCase().trim();
  let m = /^(\d{4})-(\d{1,2})$/.exec(t);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}`;
  m = /^(\d{1,2})\/(\d{4})$/.exec(t);
  if (m) return `${m[2]}-${m[1].padStart(2, '0')}`;
  m = /^([a-z]+)(?:\s+(\d{4}))?$/.exec(t);
  if (m && MONTH_WORDS[m[1]]) {
    const y = m[2] || new Date(Date.now() + 7 * 3600e3).getUTCFullYear();
    return `${y}-${String(MONTH_WORDS[m[1]]).padStart(2, '0')}`;
  }
  return null;
}

const isPdf = (a) => a.contentType === 'application/pdf' || /\.pdf$/i.test(a.name || '');

/** Parse every PDF on the message, store the ones whose totals match BCA's own summary. */
async function importStatements(message) {
  const out = [];
  for (const a of [...message.attachments.values()].filter(isPdf)) {
    let st;
    try {
      const buf = Buffer.from(await (await fetch(a.url)).arrayBuffer());
      st = await estatement.parseStatement(buf);
    } catch (e) {
      out.push(`❌ ${a.name}: gak bisa dibaca (${/password/i.test(e.message) ? 'PDF-nya dikunci password' : e.message.slice(0, 80)})`);
      continue;
    }
    if (!st.year || !st.month) { out.push(`❌ ${a.name}: bukan e-statement BCA yang Siggy kenal`); continue; }
    const key = `${st.year}-${String(st.month).padStart(2, '0')}`;
    const lbl = wib(Date.UTC(st.year, st.month - 1, 15), { month: 'short', year: 'numeric' });
    if (!st.check.ok) { out.push(`❌ ${lbl}: angka gak cocok sama ringkasan BCA, gak disimpen (${st.check.problems.join('; ')})`); continue; }
    const at = (d) => Date.UTC(st.year, st.month - 1, d) - 7 * 3600e3; // WIB midnight
    const rows = st.rows.map((r) => ({ at: at(r.day), dir: r.dir, amount: r.amount, desc: r.desc, party: r.party }));
    const replaced = updateLedger((ledger) => {
      ledger.statements ||= {};
      const had = Boolean(ledger.statements[key]);
      ledger.statements[key] = { account4: st.account4, importedAt: Date.now(), summary: st.summary, rows };
      return had;
    });
    out.push(`📄 ${lbl}: masuk ${rp(st.summary.inSum)} (${st.summary.inCount}) · keluar ${rp(st.summary.outSum)} (${st.summary.outCount}) · cocok sama ringkasan BCA ✅${replaced ? ' (gantiin yang lama)' : ''}`);
  }
  return out;
}

// ============ LIVE MUTATIONS (myBCA agent, see lib/bca-sync.cjs) ============
// A small agent on the owner's own PC reads myBCA's account statement through
// the logged-in Chrome tab (cli-anything-mybca siggy-agent) and posts it here.
// Unlike the email feed this has money IN and debit swipes, within minutes.
//
// Stored as ledger.live = { rows, balance, account4 } and ledger.lastLiveSync.
// Each sync covers a whole date window, so rows inside that window are
// replaced by the new list (no double count from overlapping syncs); rows
// outside it stay. Overlap with the email feed and with e-statements is
// resolved when reading (liveView): a month with an e-statement uses the
// e-statement only, and a debit that matches an email row is marked dupEmail.

const LIVE_MAX_ROWS = 2000;
const DAY_MS = 86400 * 1000;
const WIB_MS = 7 * 3600 * 1000;

const normKey = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, '');
const KEYSET = (arr) => new Set(arr.map(normKey));
const LIVE_KEYS = {
  date: KEYSET(['date', 'transactionDate', 'txnDate', 'trxDate', 'tanggal', 'tgl', 'postingDate', 'valueDate', 'dateTime']),
  amount: KEYSET(['amount', 'transactionAmount', 'txnAmount', 'trxAmount', 'nominal', 'mutasi', 'mutation', 'jumlah']),
  type: KEYSET(['type', 'transactionType', 'txnType', 'trxType', 'dbCr', 'drCr', 'crDb', 'dc', 'mutationType', 'direction', 'flag']),
  name: KEYSET(['name', 'transactionName', 'beneficiaryName', 'nama', 'counterparty', 'party', 'partyName']),
  trailer: KEYSET(['trailer', 'description', 'desc', 'remark', 'remarks', 'berita', 'keterangan', 'detail', 'details', 'narrative']),
  balance: KEYSET(['balance', 'saldo', 'runningBalance']),
};
// Containers that legitimately hold the row list, so an empty one means "no
// transactions in this window" rather than "format not understood".
const LIST_KEYS = KEYSET(['transactions', 'transaction', 'mutasi', 'mutations', 'rows', 'data', 'items', 'list', 'records', 'details', 'accountStatement', 'statement', 'statements', 'transactionList', 'transaction_data', 'outputSchema', 'output_schema']);
const CLOSING_KEYS = KEYSET(['closingBalance', 'endingBalance', 'endBalance', 'saldoAkhir', 'currentBalance', 'availableBalance', 'lastBalance']);

function fieldOf(o, set) {
  for (const k of Object.keys(o)) if (set.has(normKey(k)) && o[k] != null && o[k] !== '') return o[k];
  return null;
}

/** Number or "1,234,567.89" / "1.234.567,89" / "Rp 50.000" / "-50,000.00" → { value, negative }. */
function liveAmount(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? { value: Math.round(Math.abs(v)), negative: v < 0 } : null;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  const value = parseAmount(s);
  if (value == null) return null;
  return { value, negative: /^-|\(.*\)$|-$/.test(s) };
}

function liveDir(v, negative) {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (/^(c|cr|credit|kredit|k|in|masuk)$/.test(s)) return 'in';
  if (/^(d|db|dr|debit|debet|out|keluar)$/.test(s)) return 'out';
  if (!s && negative) return 'out';
  return null;
}

const dayKey = (ms) => new Date(ms + WIB_MS).toISOString().slice(0, 10);
const dayStart = (key) => { const [y, m, d] = key.split('-').map(Number); return Date.UTC(y, m - 1, d) - WIB_MS; };
const validDay = (y, m, d) => m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 2000 && y <= 2100;

/** WIB calendar day "YYYY-MM-DD" of a myBCA date, { pending } for PEND rows, or null. */
function liveDay(v, endKey) {
  if (typeof v === 'number' && Number.isFinite(v)) return { day: dayKey(v < 1e12 ? v * 1000 : v) };
  const s = String(v ?? '').trim();
  if (!s || /^pend/i.test(s)) return { pending: true };
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m && validDay(+m[1], +m[2], +m[3])) return { day: `${m[1]}-${m[2]}-${m[3]}` };
  m = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/.exec(s);
  if (m && validDay(+m[3], +m[2], +m[1])) return { day: `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` };
  m = /^(\d{1,2})[/-](\d{1,2})$/.exec(s); // "09/12": year from the window end
  if (m && endKey) {
    let y = Number(endKey.slice(0, 4));
    const key = (yy) => `${yy}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    if (!validDay(y, +m[2], +m[1])) return null;
    if (key(y) > endKey) y -= 1;
    return { day: key(y) };
  }
  const ms = parseWibDate(s);
  return ms ? { day: dayKey(ms) } : null;
}

/** First readable party name in a BCA trailer ("TRSF E-BANKING CR 0912/FTSCY/WS95051 50000.00 BUDI SANTOSO"). */
// myBCA's `name` is the bank's label ("TRSF E-BANKING CR", "TRANSAKSI DEBIT"),
// the counterparty sits at the end of `trailer`:
//   transfer: "0912/FTSCY/WS95051 50000.00 BUDI SANTOSO"
//   QR debit: "TGL: 0912 QR 123 50000.00NAMA MERCHANT"
const TRAILER_PARTY = [
  /^\d{4}\/[A-Z0-9]+\/[A-Z0-9]+\s+[\d.,]+\s+(.+)$/i,
  /^TGL:\s*\d{4}\s+QR\s+\d+\s+[\d.,]*\d\s*(.+)$/i,
];
const BANK_LABEL = /^(TRSF|TRANSAKSI|BI-?FAST|SETORAN|TARIK|BIAYA|BUNGA|PAJAK|KR OTOMATIS|DB OTOMATIS|SWITCHING|FLAZZ|QRIS|KARTU|BYR|PEMBAYARAN|TOP ?UP)\b/i;

function partyFromTrailer(trailer) {
  const t = String(trailer || '').replace(/\s+/g, ' ').trim();
  for (const re of TRAILER_PARTY) {
    const m = re.exec(t);
    if (m && m[1].trim().length >= 2) return m[1].trim().slice(0, 80);
  }
  return null;
}

function partyFrom(name, trailer) {
  const fromTrailer = partyFromTrailer(trailer);
  if (fromTrailer) return fromTrailer;
  if (typeof name === 'string' && name.trim() && !BANK_LABEL.test(name.trim())) return name.trim().replace(/\s+/g, ' ').slice(0, 80);
  const lines = String(trailer || '').split(/\n+/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const words = lines[i].replace(/[\d.,/:-]+/g, ' ').replace(/\b(TRSF|E-?BANKING|CR|DB|KR|BIF|TRANSFER|SWITCHING|QRIS|FTSCY|FTFVA|WS\w*|TANGGAL)\b/gi, ' ').replace(/\s+/g, ' ').trim();
    if (words.length >= 3) return words.slice(0, 80);
  }
  return (lines[0] || (typeof name === 'string' && name.trim()) || 'myBCA').slice(0, 80);
}

/** Every array of objects in the payload, with whether its key is a known list key. */
function arraysIn(node, depth = 0, key = '', out = []) {
  if (depth > 6 || node == null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    if (node.length === 0 || node.every((x) => x && typeof x === 'object' && !Array.isArray(x))) out.push({ arr: node, known: LIST_KEYS.has(normKey(key)) });
    return out;
  }
  for (const [k, v] of Object.entries(node)) arraysIn(v, depth + 1, k, out);
  return out;
}

function closingIn(node, depth = 0) {
  if (depth > 3 || node == null || typeof node !== 'object' || Array.isArray(node)) return null;
  for (const [k, v] of Object.entries(node)) {
    if (CLOSING_KEYS.has(normKey(k))) { const a = liveAmount(v); if (a) return a.negative ? -a.value : a.value; }
  }
  for (const v of Object.values(node)) { const got = closingIn(v, depth + 1); if (got != null) return got; }
  return null;
}

const looksLikeRow = (o) => fieldOf(o, LIVE_KEYS.amount) != null && (fieldOf(o, LIVE_KEYS.type) != null || fieldOf(o, LIVE_KEYS.date) != null);

/**
 * Raw myBCA statement JSON (inquiryAccountStatement response, its rendered-table
 * form, or any wrapper around them) → { rows, invalid, balance } or { error }.
 * Never throws on bad input; never keeps the raw payload.
 */
function parseLiveStatement(statement, { endKey, nowMs = Date.now() } = {}) {
  if (statement == null || typeof statement !== 'object') return { error: 'statement missing' };
  const arrays = arraysIn(statement);
  const rowArrays = arrays.filter((a) => a.arr.length && a.arr.some(looksLikeRow));
  const pickArr = rowArrays.sort((a, b) => b.arr.length - a.arr.length)[0] || arrays.find((a) => a.known && a.arr.length === 0);
  if (!pickArr) return { error: 'no transaction list found' };

  const end = endKey || dayKey(nowMs);
  const rows = [];
  let invalid = 0;
  for (const o of pickArr.arr) {
    if (!o || typeof o !== 'object' || !looksLikeRow(o)) { invalid++; continue; }
    const amt = liveAmount(fieldOf(o, LIVE_KEYS.amount));
    const dir = amt && liveDir(fieldOf(o, LIVE_KEYS.type), amt.negative);
    const when = liveDay(fieldOf(o, LIVE_KEYS.date), end);
    if (!amt || !(amt.value > 0) || amt.value > 1e12 || !dir || !when) { invalid++; continue; }
    const trailer = String(fieldOf(o, LIVE_KEYS.trailer) ?? '').replace(/[\t ]+/g, ' ').trim().slice(0, 300);
    const bal = liveAmount(fieldOf(o, LIVE_KEYS.balance));
    const day = when.pending ? dayKey(nowMs) : when.day;
    rows.push({
      day, pending: !!when.pending, dir, amount: amt.value,
      desc: trailer.replace(/\n+/g, ' · ').slice(0, 200) || null,
      party: partyFrom(fieldOf(o, LIVE_KEYS.name), trailer),
      label: typeof fieldOf(o, LIVE_KEYS.name) === 'string' ? String(fieldOf(o, LIVE_KEYS.name)).trim().slice(0, 60) : null,
      balance: bal ? (bal.negative ? -bal.value : bal.value) : null,
    });
  }
  return { rows, invalid, balance: closingIn(statement) ?? closingFromRows(rows) };
}

/**
 * Closing balance from per-row balances. The list may be oldest or newest
 * first: take the order in which balance[i] = balance[i-1] ± amount[i] holds.
 */
function closingFromRows(rows) {
  const withBal = rows.filter((r) => r.balance != null);
  if (!withBal.length) return null;
  const fits = (list) => {
    let n = 0;
    for (let i = 1; i < list.length; i++) {
      const delta = list[i].dir === 'in' ? list[i].amount : -list[i].amount;
      if (Math.abs(list[i - 1].balance + delta - list[i].balance) < 1) n++;
    }
    return n;
  };
  const fwd = fits(withBal);
  const rev = fits([...withBal].reverse());
  if (fwd !== rev) return fwd > rev ? withBal[withBal.length - 1].balance : withBal[0].balance;
  const byDay = [...withBal].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  return byDay[byDay.length - 1].balance;
}

const normDesc = (r) => `${r.dir}|${r.amount}|${String(r.desc || r.party || '').toUpperCase().replace(/\s+/g, ' ').trim()}`;

function assignLiveIds(rows) {
  const seen = new Map();
  for (const r of rows) {
    const base = `${r.day}|${r.pending ? 'P' : ''}|${normDesc(r)}`;
    const occ = seen.get(base) || 0;
    seen.set(base, occ + 1);
    r.id = 'live:' + crypto.createHash('sha256').update(`${base}|${occ}`).digest('hex').slice(0, 16);
  }
  return rows;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Merge one agent sync into the ledger. Returns { added, total, invalid,
 * balance, window } where `added` are rows never seen before (a pending row that
 * later posts with its real date is not "new" again).
 */
function ingestLiveStatement(payload, { nowMs = Date.now() } = {}) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const endKey = typeof p.end === 'string' && DAY_RE.test(p.end) ? p.end : dayKey(nowMs);
  const parsed = parseLiveStatement(p.statement, { endKey, nowMs });
  if (parsed.error) return { error: parsed.error };
  const rows = assignLiveIds(parsed.rows);
  if (rows.length > LIVE_MAX_ROWS) return { error: 'too many rows' };
  const days = rows.filter((r) => !r.pending).map((r) => r.day).sort();
  const given = typeof p.start === 'string' && DAY_RE.test(p.start) ? p.start : null;
  // The window must cover every row it brings, or an older copy of a row
  // outside the stated window would survive next to the new one.
  const start = [given, days[0]].filter(Boolean).sort()[0] || endKey;
  const end = endKey >= (days[days.length - 1] || '') ? endKey : days[days.length - 1];
  const account4 = /^\d{4}$/.test(String(p.account4 || '')) ? String(p.account4) : null;

  const result = updateLedger((ledger) => {
    const live = ledger.live || { rows: [], balance: null, account4: null };
    const inWindow = (r) => r.pending || (r.day >= start && r.day <= end);
    const prev = live.rows.filter(inWindow);
    const keep = live.rows.filter((r) => !inWindow(r));
    // Multiset match against the previous copy of this window: same direction,
    // amount and text. Rows that did not move go first, then the closest day
    // (pending rows move to their posting date), so that a new row can't take
    // the place of an older one with the same text, whatever the list order.
    const pool = prev.map((r) => ({ r, used: false }));
    const hits = new Map();
    const match = (list, days) => {
      for (const r of list) {
        if (hits.has(r)) continue;
        const gap = (x) => Math.abs(dayStart(x.r.day) - dayStart(r.day));
        const hit = pool.filter((x) => !x.used && normDesc(x.r) === normDesc(r) && gap(x) <= days(x.r, r) * DAY_MS).sort((a, b) => gap(a) - gap(b))[0];
        if (hit) { hit.used = true; hits.set(r, hit); }
      }
    };
    const booked = rows.filter((r) => !r.pending);
    match(booked, (a) => (a.pending ? -1 : 0));
    match([...booked, ...rows.filter((r) => r.pending)], (a, b) => (a.pending || b.pending ? 7 : 3));
    const added = [];
    for (const r of rows) {
      const hit = hits.get(r);
      if (hit) { r.seenAt = hit.r.seenAt;
        if (hit.r.announced) r.announced = true;
        if (hit.r.notif) r.notif = hit.r.notif;
        if (cat.isManual(hit.r)) { r.category = hit.r.category; r.categorySource = 'manual'; }
      }
      else { r.seenAt = nowMs; added.push(r); }
      r.at = dayStart(r.day);
    }
    settleNotifs(ledger, added, { start, end, nowMs });
    for (const r of rows) cat.categorizeRow(ledger, r);
    live.rows = [...keep, ...rows].sort((a, b) => a.at - b.at).slice(-LIVE_MAX_ROWS);
    // myBCA's own balance API (sent by the agent) beats anything derived.
    const apiBal = p.balance && typeof p.balance === 'object' ? Number(p.balance.amount) : NaN;
    const hasApiBal = Number.isFinite(apiBal) && Math.abs(apiBal) < 1e13;
    if (hasApiBal) live.balance = { amount: Math.round(apiBal * 100) / 100, at: nowMs, source: 'api' };
    else if (parsed.balance != null) live.balance = { amount: parsed.balance, at: nowMs, source: 'statement' };
    if (account4) live.account4 = account4;
    ledger.live = live;
    ledger.lastLiveSync = { at: nowMs, status: 'ok', okAt: nowMs, failingSince: null, added: added.length, total: rows.length, invalid: parsed.invalid, start, end, hasBalance: hasApiBal, message: null };
    return { added, total: rows.length, invalid: parsed.invalid, balance: hasApiBal ? apiBal : parsed.balance, hasBalance: hasApiBal, window: { start, end } };
  });
  if (!result.error) scheduleAiCategories();
  return result;
}

/** Record a sync that did not bring data (login_required / error). */
function recordLiveSyncStatus(status, message, nowMs = Date.now()) {
  const msg = typeof message === 'string' ? message.replace(/[^\x20-\x7E]/g, '').slice(0, 160) : null;
  return updateLedger((ledger) => {
    const prev = ledger.lastLiveSync || {};
    // okAt: last sync that brought data (older ledgers: the previous ok attempt).
    // failingSince: first failure after it, so the page can tell a blip from a stuck agent.
    const okAt = prev.okAt ?? (prev.status === 'ok' ? prev.at : null);
    const failingSince = prev.status === 'ok' || !prev.failingSince ? nowMs : prev.failingSince;
    ledger.lastLiveSync = { ...prev, at: nowMs, status, okAt, failingSince, added: 0, message: msg || null };
    return ledger.lastLiveSync;
  });
}

/** Why the last sync failed, in words for the owner; null when it worked. */
function syncProblem(last, nowMs = Date.now()) {
  if (!last || last.status === 'ok') return null;
  if (last.status === 'login_required') return 'myBCA belum login.';
  const m = String(last.message || '');
  const held = /on hold until (\d{2}):(\d{2})/.exec(m);
  if (held || /auto-login failed/.test(m)) {
    // The agent does not try again for an hour after a refusal; nothing retries by itself, so this text can get old.
    // The agent cuts the seconds off its time, so name the next full minute.
    let until = Math.ceil((last.at + 3600e3) / 60e3) * 60e3;
    if (held) {
      until = dayStart(dayKey(last.at)) + (Number(held[1]) * 60 + Number(held[2]) + 1) * 60e3;
      if (until < last.at - DAY_MS / 2) until += DAY_MS;
    }
    const clock = new Date(until + 7 * 3600e3).toISOString().slice(11, 16).replace(':', '.');
    return `myBCA nolak login otomatis, ${nowMs < until ? `coba lagi jam ${clock} WIB` : 'sekarang udah bisa dicoba lagi'}.`;
  }
  return 'Mutasinya gak kebaca, coba lagi sebentar lagi.';
}

/**
 * Live rows with their overlaps resolved: inStatement when an e-statement
 * covers that month (the e-statement wins), dupEmail = id of the email row a
 * debit matches (same amount, within a day; each email row used once).
 * refunded = this debit was given back, or this credit is what gave it back.
 */
function liveView(ledger = loadLedger()) {
  // Re-derive the sender from the trailer: rows stored before the trailer
  // parser carry the bank label ("TRSF E-BANKING CR") as party.
  const rows = (ledger.live?.rows || []).map((r) => ({ ...r, party: partyFromTrailer(r.desc) || r.party }));
  const stMonths = new Set(Object.keys(ledger.statements || {}));
  const emails = ledger.txs.filter((t) => t.ok).map((t) => ({ t, used: false }));
  markRefunds(rows);
  for (const r of rows) {
    r.inStatement = stMonths.has(r.day.slice(0, 7));
    // BCA never emails card payments, so a refunded one must not use up another payment's email.
    if (r.dir !== 'out' || r.refunded) continue;
    const hit = emails.find((e) => !e.used && e.t.amount === r.amount && Math.abs(dayStart(dayKey(e.t.at)) - dayStart(r.day)) <= DAY_MS);
    if (hit) { hit.used = true; r.dupEmail = hit.t.id; }
  }
  // The email shows amount + fee as one number, the statement as two lines
  // ("TRANSFER KE 002 X" and "BIAYA TXN KE 002 X"): both belong to that email.
  const receiver = (r, re) => { const m = re.exec(String(r.desc || '').toUpperCase().replace(/\s+/g, ' ').trim()); return m ? m[1] : null; };
  for (const fee of rows) {
    const to = fee.dir === 'out' && !fee.dupEmail ? receiver(fee, /^BIAYA TXN KE (.+)$/) : null;
    if (!to) continue;
    const main = rows.find((r) => r.dir === 'out' && !r.dupEmail && r.day === fee.day && receiver(r, /^TRANSFER KE (.+)$/) === to);
    const hit = main && emails.find((e) => !e.used && e.t.amount === main.amount + fee.amount && Math.abs(dayStart(dayKey(e.t.at)) - dayStart(main.day)) <= DAY_MS);
    if (hit) { hit.used = true; main.dupEmail = hit.t.id; fee.dupEmail = hit.t.id; }
  }
  return rows;
}

// ============ MONEY IN ANNOUNCED BY THE PHONE (lib/bca-notif.cjs) ============
// ledger.notifs: { at, day, amount, ... } plus what the bank said about it later:
//   bankAt - when the matching bank credit was first read
//   gone   - when a sync covered that day without showing the credit
// Both are stored, not re-derived: the next sync may only look at a later window.

// A sync this soon after a notification may have read the statement before the credit was on it.
const NOTIF_LAG_MS = 10 * 60e3;
// A push this late may still be about a credit the bank already showed: soon after for an unknown
// sender, half a day for a known one or for salary-sized money, which must never count twice.
const NOTIF_LATE_MS = 30 * 60e3;
const NOTIF_LATE_SURE_MS = 12 * 3600e3;

/** Could this notification be about this bank row? The bank may book it up to 3 days later. */
function announces(n, r) {
  const later = dayStart(r.day) - dayStart(n.day);
  return r.dir === 'in' && !r.announced && n.amount === r.amount && later >= -DAY_MS && later <= 3 * DAY_MS;
}

/** 1 = the names agree, -1 = two different names, 0 = one of them is unknown. */
function sameSender(n, r) {
  const words = (s) => String(s || '').toUpperCase().match(/\p{L}{3,}/gu) || [];
  const a = n.named === false ? [] : words(n.party);
  const b = words(partyFromTrailer(r.desc) || r.party);
  if (!a.length || !b.length) return 0;
  return a.some((w) => b.includes(w)) ? 1 : -1;
}

/** Store a notification; one that arrives after its bank row is tied to it at once. */
function addNotif(ledger, n) {
  const row = (ledger.live?.rows || []).filter((r) => announces(n, r) && n.at >= r.seenAt)
    .map((r) => ({ r, s: sameSender(n, r) }))
    .filter(({ r, s }) => s >= 0 && n.at - r.seenAt <= (s > 0 || n.amount >= 1e6 ? NOTIF_LATE_SURE_MS : NOTIF_LATE_MS))
    .sort((a, b) => b.s - a.s || b.r.seenAt - a.r.seenAt)[0]?.r;
  if (row) { row.announced = true; row.notif = n.id; n.bankAt = row.seenAt; }
  ledger.notifs = [...(ledger.notifs || []), n];
}

/** After a good sync of start..end: tie new credits to their notifications, retire the ones the bank never showed. */
function settleNotifs(ledger, added, { start, end, nowMs }) {
  const notifs = ledger.notifs || [];
  // Matching names first. Different names last, not never: BCA's wording is not documented, so a name can be misread.
  for (const sure of [1, 0, -1]) {
    for (const r of added) {
      const gap = (x) => Math.abs(dayStart(x.day) - dayStart(r.day));
      const n = notifs.filter((x) => !x.bankAt && x.at <= nowMs && announces(x, r) && sameSender(x, r) === sure).sort((a, b) => gap(a) - gap(b) || b.at - a.at)[0];
      if (n) { n.bankAt = nowMs; r.announced = true; r.notif = n.id; }
    }
  }
  for (const n of notifs) if (!n.bankAt && !n.gone && n.day >= start && n.day <= end && nowMs - n.at >= NOTIF_LAG_MS) n.gone = nowMs;
}

/**
 * Money in that only the phone knows about, for lists and month totals: the
 * bank's own row or e-statement replaces it.
 * Not part of liveView on purpose: proofs and bill matching settle bills from
 * real bank rows only, or one transfer could settle two bills.
 */
const notifRows = (ledger = loadLedger()) => (ledger.notifs || []).filter((n) => !n.bankAt && !n.gone && !ledger.statements?.[n.day.slice(0, 7)]);

/** Announced money that a balance read at balanceAt cannot include yet, whatever was read or imported since. */
const notifsSince = (ledger, balanceAt, now) => (ledger.notifs || []).filter((n) => n.at <= now && n.at > balanceAt - NOTIF_LAG_MS
  && (n.bankAt ? n.bankAt > balanceAt : !n.gone));

const REFUND_DAYS = 45;
/** "KOR TRN MASTERCARD SHOPX 12/15" and "TRN MASTERCARD DBT SHOPX <card>/Y" -> "SHOPX". */
const cardShop = (desc) => String(desc || '').toUpperCase().replace(/^KOR\s+/, '').replace(/\bTRN (MASTERCARD|VISA|GPN)\b|\bDBT\b/g, ' ')
  .replace(/\b\d{12,}\S*/g, ' ').replace(/\b\d{2}\/\d{2}\b/g, ' ').replace(/\s+/g, ' ').trim();

/** Card payments the bank reversed (test charges, cancelled orders): pair each with its debit, once. */
function markRefunds(rows) {
  for (const c of rows) {
    if (c.dir !== 'in' || !/^(KR INTERCHANGE|KOR TRN)\b/i.test(String(c.party || '').trim())) continue;
    const shop = cardShop(c.desc);
    if (!shop) continue;
    const debit = rows.filter((r) => r.dir === 'out' && !r.refunded && r.amount === c.amount && cardShop(r.desc) === shop
      && dayStart(c.day) >= dayStart(r.day) && dayStart(c.day) - dayStart(r.day) <= REFUND_DAYS * DAY_MS)
      .sort((a, b) => dayStart(b.day) - dayStart(a.day))[0];
    if (debit) { debit.refunded = true; c.refunded = true; }
  }
}

/**
 * Credits that are a friend paying back one of the owner's unpaid Siggy bills:
 * same amount as one unpaid share (or everything one person still owes) AND the
 * sender's name matches that person. An amount alone is never enough (an
 * Rp18.000 transfer from a stranger is not Reza's Rp18.000 share).
 *
 * A person's names: the participant name on the bill, its canonical name and
 * every alias from invoices.json nameAliases, and bank account names the owner
 * confirmed before (ledger.payerNames, learned by the Lunasi button).
 * Suggestion only; nothing is marked paid.
 */
function suggestBillMatches(credits, bills = siggyBills(), opts = {}) {
  const { nowMs = Date.now(), maxAgeDays = 3 } = opts;
  const aliases = opts.aliases || readAliases();
  const payerNames = opts.payerNames || loadLedger().payerNames || {};
  const canonical = (n) => canonicalName(n, aliases);

  const owed = new Map(); // canonical lower -> { name, items, tokens }
  for (const b of bills) for (const p of b.people) {
    if (p.paid || !(p.amount > 0)) continue;
    const canon = canonical(p.name);
    const k = canon.toLowerCase();
    if (!owed.has(k)) owed.set(k, { name: cap(canon), items: [], names: new Set([canon]) });
    const o = owed.get(k);
    o.names.add(String(p.name || '').trim());
    o.items.push({ title: b.title, id: b.id, idx: p.idx, amount: p.amount, name: p.name, at: Number(b.at) || 0 });
  }
  for (const [k, o] of owed) {
    for (const [canon, list] of Object.entries(aliases)) {
      if (canon.toLowerCase() === k || (list || []).some((a) => String(a).toLowerCase() === k)) { o.names.add(canon); for (const a of list || []) o.names.add(a); }
    }
    o.tokens = nameTokens([...o.names]);
  }

  const out = [];
  for (const c of credits) {
    if (c.dir !== 'in' || dayStart(c.day) < dayStart(dayKey(nowMs)) - maxAgeDays * DAY_MS) continue;
    const text = ` ${lettersOnly(`${c.party || ''} ${c.desc || ''}`)} `;
    const learned = payerNames[cat.merchantKey(c.party || '') || ''];
    // How sure the name is: 3 = bank name learned from Lunasi, 2 = whole word ("SHANDY" -> Shandy),
    // 1 = inside a longer word ("AXELDIO" -> alias axel). Only people at the strongest level found for
    // this sender are considered, so "SHANDY NUR RAMDHAN" never suggests Shan's bills.
    const strengthOf = (k, tokens) => (learned && canonical(learned).toLowerCase() === k ? 3
      : tokens.some((t) => text.includes(` ${t} `)) ? 2
        : tokens.some((t) => text.includes(t)) ? 1 : 0);
    const scored = [...owed].map(([k, o]) => ({ o, strength: strengthOf(k, o.tokens) })).filter((x) => x.strength);
    const best = Math.max(0, ...scored.map((x) => x.strength));
    const matches = [];
    for (const { o: { name, items } } of scored.filter((x) => x.strength === best)) {
      // sure = whole-word or learned name: strong enough to settle on its own when it is the only match
      const push = (m) => matches.push({ ...m, name, nameHit: true, sure: best >= 2 });
      for (const it of items) if (it.amount === c.amount) push({ bills: [it], total: it.amount });
      const total = items.reduce((s, it) => s + it.amount, 0);
      if (items.length > 1 && total === c.amount) push({ bills: items, total });
      // Paying several (not all) bills at once: the oldest unpaid ones first, in order,
      // whose sum is exactly the transfer (Hanan 10 Dec 2026: Rp10.000 = two Rp5.000 bills of three).
      const oldest = [...items].sort((a, b) => a.at - b.at);
      let run = 0;
      for (let n = 1; n < oldest.length; n++) {
        run += oldest[n - 1].amount;
        if (run > c.amount) break;
        if (n > 1 && run === c.amount) push({ bills: oldest.slice(0, n), total: run });
      }
    }
    const kept = matches;
    if (kept.length) out.push({ credit: c, matches: kept.slice(0, 5) });
  }
  return out;
}

const lettersOnly = (s) => String(s || '').toUpperCase().replace(/[^A-Z]+/g, ' ').trim();
const cap = (s) => { const t = String(s || '').trim(); return t ? t.charAt(0).toUpperCase() + t.slice(1) : t; };
/** Words of at least 3 letters from every name, uppercase. */
function nameTokens(names) {
  const set = new Set();
  for (const n of names) for (const w of lettersOnly(n).split(' ')) if (w.length >= 3) set.add(w);
  return [...set];
}
function readAliases() {
  try { return require('../utils/invoice-db.cjs').readDB().nameAliases || {}; } catch { return {}; }
}
function canonicalName(n, aliases) {
  const lower = String(n || '').trim().toLowerCase();
  for (const [canon, list] of Object.entries(aliases || {})) {
    if (lower === canon.toLowerCase() || (list || []).some((a) => String(a).toLowerCase() === lower)) return canon;
  }
  return String(n || '').trim();
}

/** The owner confirmed this bank name is that person (Lunasi button): remember it. */
function rememberPayer(party, name) {
  const key = cat.merchantKey(party || '');
  if (!key || !name) return null;
  return updateLedger((ledger) => {
    ledger.payerNames = ledger.payerNames || {};
    ledger.payerNames[key] = String(name).trim();
    return key;
  });
}

// Layer 3 (LLM) runs in the background after new rows; never blocks a sync.
let aiTimer = null;
function scheduleAiCategories(delayMs = 5_000) {
  if (!process.env.OPENAI_API_KEY || aiTimer) return;
  aiTimer = setTimeout(() => {
    aiTimer = null;
    cat.runAiFallback(updateLedger).then((r) => { if (r.asked) console.log(`[BCA categorize] asked ${r.asked}, learned ${r.learned}`); });
  }, delayMs);
  aiTimer.unref?.();
}

/**
 * One-off fill of every uncategorised row (manual ones untouched), then the
 * LLM pass for what is left. Returns aggregate counts only.
 */
async function backfillCategories({ ai = true } = {}) {
  const before = cat.categoryStats(loadLedger());
  const changed = updateLedger((ledger) => {
    // Live rows stored before the trailer parser carry the bank label as party.
    for (const r of (ledger.live && ledger.live.rows) || []) r.party = partyFromTrailer(r.desc) || r.party;
    return cat.categorizeLedger(ledger).changed;
  });
  let aiResult = { asked: 0, learned: 0, skipped: true };
  if (ai) {
    // Up to a few batches; each asks only merchants not asked before.
    for (let i = 0; i < 5; i++) {
      const r = await cat.runAiFallback(updateLedger);
      aiResult = { asked: (aiResult.asked || 0) + r.asked, learned: (aiResult.learned || 0) + r.learned, error: r.error, skipped: r.skipped };
      if (!r.asked || r.error || r.skipped) break;
    }
  }
  return { before, after: cat.categoryStats(loadLedger()), changed, ai: aiResult };
}

const isValidSyncStatus = (s) => s === 'ok' || s === 'login_required' || s === 'error';

// ============ DM COMMANDS ============

const RECAP_RE = /^rekap(?:\s+(.+?))?\s*$/i;
const RECAP_WORDS = new Set(['hari', 'kemarin', 'minggu', 'bulan', 'bulanlalu']);
const CAT_RE = /^kat(?:egori)?\s+(.{1,40})$/i;
const SYNC_RE = /^sync(?:\s+bca)?$/i;
const SAVE_RE = /^nabung(?:\s+(.{1,40}))?$/i;
const PAYDAY_RE = /^gajian(?:\s+(.{1,40}))?$/i;
const NOTIF_RE = /^notif\s+iphone(\s+baru)?$/i;

/** "sync" / "sync bca" in DM: queue a live sync and say how the agent is doing. */
function syncCommandText(nowMs = Date.now()) {
  const q = require('./bca-sync.cjs');
  q.request('dm');
  updateLedger((l) => { l.syncAsk = nowMs; }); // answered by bca-sync.cjs, or by bca-nudges.cjs when nothing comes back
  const st = q.status(nowMs);
  const last = loadLedger().lastLiveSync;
  const lastTxt = last ? `${wib(last.at, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} (${last.status === 'ok' ? `berhasil, ${last.added} baru` : 'gagal'})` : 'belum pernah';
  const agent = st.agentOnline ? 'agent nyambung' : st.lastPollMs ? `agent terakhir nongol ${wib(st.lastPollMs, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}, kayaknya lagi mati` : 'agent belum pernah nyambung';
  return `🔄 Sync BCA diminta (${agent}). Sync terakhir: ${lastTxt}. Hasilnya gw kabarin di sini.${st.agentOnline ? '' : ' Kalau agent-nya gak nyambung dalam 3 menit, permintaan ini batal.'}`;
}

/**
 * Handle an owner DM if it is a finance command. Returns true when handled,
 * so the caller stops (the payment-proof DM flow must not see it).
 */
// ============ RECURRING INCOME ============
// Income the e-statement can't predict yet (a new side job): kept in the
// encrypted ledger, never in code, since this repo is public.
//   gaji                          -> list
//   gaji Shan 700000 tgl 30       -> add or replace (name matched to e-statement senders)
//   gaji hapus Shan               -> remove
const INCOME_RE = /^gaji(?:\s+(.+))?$/i;

function incomeCommand(arg) {
  const a = arg.trim();
  const list = (incomes) => (incomes.length
    ? ['💼 **Pemasukan rutin** (ikut keitung di perkiraan saldo)', ...incomes.map((x) => `- ${x.payer}: ${rp(x.amount)} tiap tgl ${x.day}`)].join('\n')
    : '💼 Belum ada pemasukan rutin tambahan. Contoh: `gaji Shan 700000 tgl 30`');
  if (!a) return list(loadLedger().incomes || []);

  const del = a.match(/^hapus\s+(.+)$/i);
  if (del) {
    const needle = del[1].trim().toUpperCase();
    let removed = null;
    const left = updateLedger((ledger) => {
      const before = ledger.incomes || [];
      removed = before.find((x) => x.payer.includes(needle)) || null;
      ledger.incomes = before.filter((x) => x !== removed);
      return ledger.incomes;
    });
    return removed ? `🗑️ ${removed.payer} dihapus.\n${list(left)}` : `Gak nemu "${del[1]}" di daftar.\n${list(left)}`;
  }

  const m = a.match(/^(.+?)\s+(?:rp\.?\s*)?([\d.,]+)\s*(rb|k|jt)?\s+(?:tgl|tanggal)\s*(\d{1,2})$/i);
  if (!m) return 'Formatnya: `gaji <nama> <nominal> tgl <tanggal>`, contoh `gaji Shan 700000 tgl 30`. Hapus: `gaji hapus Shan`.';
  const mult = { rb: 1e3, k: 1e3, jt: 1e6 }[(m[3] || '').toLowerCase()] || 1;
  const amount = Math.round(Number(m[2].replace(/[.,](?=\d{3}\b)/g, '').replace(',', '.')) * mult);
  const day = Number(m[4]);
  if (!(amount > 0) || day < 1 || day > 31) return 'Nominal atau tanggalnya gak kebaca.';
  // Use the sender name exactly as the e-statement prints it, so a later
  // statement can be matched to this income.
  const name = m[1].trim().toUpperCase();
  const ledger = loadLedger();
  const parties = [...new Set(Object.values(ledger.statements || {}).flatMap((s) => s.rows.filter((r) => r.dir === 'in').map((r) => r.party)))];
  const words = parties.filter((p) => p.toUpperCase().split(/\s+/).includes(name) || p.toUpperCase() === name);
  const hits = words.length ? words : parties.filter((p) => p.toUpperCase().startsWith(name));
  const payer = hits.length === 1 ? hits[0] : name;
  const all = updateLedger((l) => {
    l.incomes = [...(l.incomes || []).filter((x) => x.payer !== payer), { payer, amount, day }];
    return l.incomes;
  });
  const note = hits.length > 1 ? `\n-# "${m[1]}" cocok ke ${hits.length} pengirim (${hits.slice(0, 3).join(', ')}), jadi disimpen apa adanya. Pakai nama yang lebih lengkap biar pas.` : '';
  return `✅ ${payer}: ${rp(amount)} tiap tgl ${day}.\n${list(all)}${note}`;
}

async function handleOwnerDM(message) {
  if (!enabled() || message.author.id !== env().ownerId) return false;
  const text = (message.content || '').trim();

  if ([...message.attachments.values()].some(isPdf)) {
    await message.channel.sendTyping().catch(() => {});
    const lines = await importStatements(message);
    await message.reply({ content: lines.join('\n').slice(0, 1990) || 'Gak ada PDF yang kebaca.', allowedMentions: { parse: [] } });
    return true;
  }

  const r = text.match(RECAP_RE);
  if (r) {
    const arg = (r[1] || 'bulan').toLowerCase().trim();
    const word = arg.replace(/\s+/g, '').replace('hariini', 'hari').replace('bulanini', 'bulan');
    const k = RECAP_WORDS.has(word) ? word : monthKey(arg);
    if (!k) return false;
    await message.reply({ content: recapText(k), allowedMentions: { parse: [] } });
    return true;
  }

  if (SYNC_RE.test(text)) {
    await message.reply({ content: syncCommandText(), allowedMentions: { parse: [] } });
    return true;
  }

  const phone = text.match(NOTIF_RE);
  if (phone) {
    for (const content of require('./bca-notif.cjs').setupMessages(!!phone[1])) await message.channel.send({ content, allowedMentions: { parse: [] }, flags: 4 }); // 4 = no link preview
    return true;
  }

  const g = text.match(INCOME_RE);
  if (g) {
    await message.reply({ content: incomeCommand(g[1] || ''), allowedMentions: { parse: [] } });
    return true;
  }

  const n = text.match(SAVE_RE);
  if (n) {
    await message.reply({ content: require('./bca-nudges.cjs').command(n[1] || ''), allowedMentions: { parse: [] } });
    return true;
  }

  const pay = text.match(PAYDAY_RE);
  if (pay) {
    const res = require('./bca-nudges.cjs').paydayCommand(pay[1] || '');
    await message.reply(typeof res === 'string' ? { content: res, allowedMentions: { parse: [] } } : res);
    return true;
  }

  const c = text.match(CAT_RE);
  if (c && message.reference?.messageId) {
    const txId = loadLedger().dmToTx[message.reference.messageId];
    const res = txId && setCategory(txId, c[1]);
    if (!res) return false;
    await message.reply({
      content: `🏷️ ${res.payee} → **${res.category}**. Transaksi berikutnya ke ${res.payee} otomatis masuk kategori ini${res.also ? ` (+${res.also} transaksi lama ikut)` : ''}.`,
      allowedMentions: { parse: [] },
    });
    return true;
  }
  return false;
}

/**
 * Put a transaction in a category and remember it for the payee: later mails to
 * the same payee get it automatically, older uncategorised ones follow now.
 * Empty category clears this one row only. Returns null for an unknown id.
 */
function setCategory(txId, raw) {
  return updateLedger((ledger) => {
    const c = cat.canonicalCategory(raw, cat.knownCategories(ledger));
    const live = (ledger.live && ledger.live.rows) || [];
    const t = ledger.txs.find((x) => x.id === txId) || live.find((x) => x.id === txId);
    if (!t) return null;
    const name = 'payee' in t ? t.payee : (partyFromTrailer(t.desc) || t.party);
    t.category = c;
    t.categorySource = c ? 'manual' : null;
    const key = cat.rememberManual(ledger, name, c);
    let also = 0;
    if (c && 'payee' in t) ledger.categoryByPayee[payeeKey(t.payee)] = c; // older readers
    if (!c && 'payee' in t) delete ledger.categoryByPayee[payeeKey(t.payee)];
    if (key) {
      // Same merchant elsewhere follows, unless set by hand already.
      for (const x of [...ledger.txs, ...live]) {
        if (x === t || cat.isManual(x)) continue;
        const n = 'payee' in x ? x.payee : (partyFromTrailer(x.desc) || x.party);
        if (cat.merchantKey(n) !== key) continue;
        const before = x.category;
        if (c) { x.category = c; x.categorySource = 'manual'; } else cat.categorizeRow(ledger, x);
        if (x.category !== before) also++;
      }
    }
    if (!c) cat.categorizeRow(ledger, t);
    return { payee: name, category: t.category, also };
  });
}

/**
 * The owner's Siggy split bills: he paid up front, friends pay him back to his
 * BCA. His own share is not income, so it is left out. Paid time is not stored
 * for most rows, so a bill is dated by its own date (WIB midnight).
 */
function siggyBills() {
  let db;
  try { db = require('../utils/invoice-db.cjs').readDB(); } catch (e) { console.error('[BCA] invoices read failed:', e.message); return []; }
  const owner = String(env().ownerId || '');
  return Object.values(db.invoices || {})
    .filter((i) => String(i.creator?.id) === owner)
    .map((i) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(i.date || ''));
      const at = m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) - 7 * 3600 * 1000 : i.createdAt;
      const people = (i.participants || [])
        .map((p, idx) => ({ p, idx }))
        .filter(({ p }) => String(p.userId || '') !== owner)
        .map(({ p, idx }) => ({ name: p.username, amount: Number(p.amount) || 0, paid: !!p.paid, idx, ...(p.deposit ? { deposit: true } : {}), ...(p.carry ? { carry: Number(p.carry) } : {}) }));
      return { id: i.id, at, title: i.title || '(tanpa judul)', people, total: Number(i.totalAmount) || 0 };
    })
    .filter((b) => b.people.length);
}

function depositsIn(since, until) {
  try { return require('../utils/deposit-db.cjs').movedBetween(require('../utils/invoice-db.cjs').readDB(), env().ownerId, since, until); }
  catch (e) { console.error('[BCA] deposits read failed:', e.message); return 0; }
}

/** For bank rows: true when the owner already turned that money into a deposit, so it can't settle a bill too. */
function depositedRows() {
  try {
    const used = new Set(require('../utils/deposit-db.cjs').entriesOf(env().ownerId).flatMap((e) => e.from || []));
    return (r) => !!r.notif && used.has(r.notif);
  } catch (e) { console.error('[BCA] deposits read failed:', e.message); return () => false; }
}

function billSums(bills) {
  let paid = 0; let unpaid = 0; let paidN = 0; let unpaidN = 0;
  for (const b of bills) for (const p of b.people) { if (p.paid) { paid += p.amount; paidN++; } else { unpaid += p.amount; unpaidN++; } }
  return { paid, unpaid, paidN, unpaidN };
}

const nextMonth = (k) => { const [y, m] = k.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; };

/**
 * Salary = the party that sent >= Rp3 jt in the most months. It lands around
 * the 1st; a payment dated the 25th or later counts for the next month.
 * Returns { payer, paid: Map(month the pay is for -> row) } or null.
 */
function salaryPayer(ledger = loadLedger()) {
  const monthsBy = new Map();
  for (const k of Object.keys(ledger.statements || {}).sort()) {
    for (const r of ledger.statements[k].rows) {
      if (r.dir !== 'in' || r.amount < 3e6) continue;
      const d = new Date(r.at + WIB_MS);
      const ym = d.toISOString().slice(0, 7);
      if (!monthsBy.has(r.party)) monthsBy.set(r.party, new Map());
      monthsBy.get(r.party).set(d.getUTCDate() >= 25 ? nextMonth(ym) : ym, r);
    }
  }
  const [payer, paid] = [...monthsBy.entries()].sort((a, b) => b[1].size - a[1].size)[0] || [];
  return payer && paid.size >= 3 ? { payer, paid } : null;
}

/**
 * Balance right now, estimated: last e-statement closing balance, plus the
 * salary expected since then, plus Siggy repayments since then, minus myBCA
 * spending since then. Debit card, ATM and other transfers in are not seen
 * until the next e-statement, so this is a guide, not the bank's number.
 */
function estimateBalance(now = Date.now(), ledger = loadLedger(), bills = siggyBills()) {
  // myBCA's own balance from the live sync beats any estimate: only what moved
  // after that moment is applied (email debits, credits the phone announced).
  const lb = ledger.live?.balance;
  if (lb && Number.isFinite(lb.amount) && lb.at <= now && now - lb.at < 7 * DAY_MS) {
    const after = ledger.txs.filter((t) => t.ok && t.at > lb.at && t.at <= now);
    const out = after.reduce((s, t) => s + t.amount, 0);
    const notifIn = notifsSince(ledger, lb.at, now).reduce((s, n) => s + n.amount, 0);
    const keys0 = Object.keys(ledger.statements || {}).sort();
    const lastKey0 = keys0[keys0.length - 1] || null;
    return {
      source: 'live', liveBalance: lb.amount, liveAt: lb.at, asOf: lastKey0, closing: lastKey0 ? ledger.statements[lastKey0].summary?.closing ?? null : null,
      incomes: [], siggyIn: 0, notifIn, out, outCount: after.length, estimate: lb.amount + notifIn - out,
    };
  }
  const keys = Object.keys(ledger.statements || {}).sort();
  if (!keys.length) return null;
  const lastKey = keys[keys.length - 1];
  const last = ledger.statements[lastKey];
  if (last.summary?.closing == null) return null;
  const WIBMS = 7 * 3600 * 1000;
  const nextKey = nextMonth;
  const startOf = (k) => { const [y, m] = k.split('-').map(Number); return Date.UTC(y, m - 1, 1) - WIBMS; };
  const since = startOf(nextKey(lastKey));

  const { payer, paid } = salaryPayer(ledger) || {};
  const manual = ledger.incomes || [];
  const incomes = [];
  if (payer && !manual.some((x) => x.payer === payer)) {
    const latest = [...paid.values()].sort((a, b) => b.at - a.at)[0];
    const months = [];
    for (let k = nextKey(lastKey); startOf(k) <= now; k = nextKey(k)) if (!paid.has(k)) months.push(k);
    incomes.push({ payer, amount: latest.amount, months, total: latest.amount * months.length, auto: true });
  }
  // Incomes the owner told Siggy about: one payment per month on its day
  // (the last day when the month is shorter), counted once that day passes.
  for (const x of manual) {
    const months = [];
    for (let k = nextKey(lastKey); startOf(k) <= now; k = nextKey(k)) {
      const [y, m] = k.split('-').map(Number);
      const due = Date.UTC(y, m - 1, Math.min(x.day, new Date(Date.UTC(y, m, 0)).getUTCDate())) - WIBMS;
      if (due <= now) months.push(k);
    }
    incomes.push({ payer: x.payer, amount: x.amount, months, total: x.amount * months.length, auto: false });
  }
  const incomeTotal = incomes.reduce((s, x) => s + x.total, 0);

  const view = liveView(ledger);
  const outRows = ledger.txs.filter((t) => t.ok && t.at >= since && t.at <= now);
  // Debits the bank listed that never came by email (debit card, ATM, auto-debit).
  const liveOut = view.filter((r) => r.dir === 'out' && !r.dupEmail && !r.refunded && !r.inStatement && r.at >= since && r.at <= now);
  const out = outRows.reduce((s, t) => s + t.amount, 0) + liveOut.reduce((s, r) => s + r.amount, 0);
  // A bill paid from a deposit brought no money in that day; the deposit itself did.
  const siggyIn = billSums(bills.filter((b) => b.at >= since && b.at <= now).map((b) => ({ ...b, people: b.people.filter((p) => !p.deposit) }))).paid + depositsIn(since, now);
  const estimate = last.summary.closing + incomeTotal + siggyIn - out;
  return { source: 'estimate', asOf: lastKey, closing: last.summary.closing, incomes, siggyIn, out, outCount: outRows.length + liveOut.length, estimate };
}

/** What the web page needs: no account digits, no Gmail/Discord bookkeeping. */
function webData() {
  const ledger = loadLedger();
  const siggy = siggyBills();
  const shares = friendsShares(ledger, siggy);
  const fr = (id) => shares.get(id) || null;
  // A payment that was given back and its refund cancel out: neither is spending nor income.
  const view = liveView(ledger);
  return {
    estimate: estimateBalance(Date.now(), ledger, siggy),
    siggy,
    lastSyncMs: ledger.lastSyncMs,
    txs: ledger.txs.map(({ id, at, type, payee, amount, ok, remarks, category, categorySource }) => ({ id, at, type, payee, amount, ok, remarks, category, categorySource: categorySource || (category ? 'manual' : null), friends: fr(id) })),
    standardCategories: cat.STANDARD,
    statements: Object.fromEntries(Object.entries(ledger.statements || {}).map(([k, s]) => [k, { summary: s.summary, rows: s.rows }])),
    live: [...view, ...notifRows(ledger)].filter((r) => !r.refunded).map(({ id, at, dir, amount, desc, party, label, pending, inStatement, dupEmail, category, categorySource }) => ({ id, at, dir, amount, desc: desc || '', party, label: label || null, pending: !!pending, inStatement: !!inStatement, dupEmail: dupEmail || null, category: category || null, categorySource: categorySource || null, friends: fr(id) })),
    lastLiveSync: ledger.lastLiveSync ? { ...ledger.lastLiveSync, problem: syncProblem(ledger.lastLiveSync) } : null,
    budgets: ledger.budgets || {},
    liveSync: require('./bca-sync.cjs').status(),
  };
}

// ============ BUDGET ============

const BUDGET_MAX = 1e11;
const wibMonth = (ms) => new Date(Number(ms) + 7 * 3600e3).toISOString().slice(0, 7);

/** Owner's monthly budget per category. amount null/0 removes it. Returns the whole map. */
function setBudget(raw, amount) {
  return updateLedger((ledger) => {
    const c = cat.canonicalCategory(raw, cat.knownCategories(ledger));
    if (!c) return null;
    const n = Math.round(Number(amount));
    const budgets = { ...(ledger.budgets || {}) };
    if (!Number.isFinite(n) || n <= 0) delete budgets[c];
    else budgets[c] = Math.min(n, BUDGET_MAX);
    ledger.budgets = budgets;
    return { budgets };
  });
}

const wibDayOf = (ms) => new Date(Number(ms) + 7 * 3600e3).toISOString().slice(0, 10);
const FOOD_FIRST = ['Makan', 'Jajan & Kopi'];

/** Money out as the web page counts it: myBCA email rows plus live debits the email never showed. */
function spendRows(ledger = loadLedger()) {
  const view = liveView(ledger);
  return [
    ...ledger.txs.filter((t) => t.ok).map((t) => ({ id: t.id, at: t.at, amount: t.amount, category: t.category || null, name: t.payee })),
    ...view.filter((r) => r.dir === 'out' && !r.dupEmail && !r.refunded && !r.inStatement).map((r) => ({ id: r.id, at: r.at, amount: r.amount, category: r.category || null, name: r.party })),
  ];
}

/** Smallest set of 1..max rows whose amounts add up to total, or null. */
function exactRows(rows, total, max) {
  const walk = (from, left, need) => {
    for (let i = from; i < rows.length; i++) {
      const rest = left - rows[i].amount;
      if (need === 1) { if (rest === 0) return [rows[i]]; continue; }
      if (rest <= 0) continue;
      const tail = walk(i + 1, rest, need - 1);
      if (tail) return [rows[i], ...tail];
    }
    return null;
  };
  for (let n = 1; n <= max; n++) { const hit = walk(0, total, n); if (hit) return hit; }
  return null;
}

/**
 * Which payments were the owner paying for friends: each Siggy bill he made is
 * pinned to Makan / Jajan & Kopi debits on the bill's date or the day before,
 * and friends' shares come off those debits. One bill is often paid in two or
 * three goes (food here, drinks there), so in order:
 *   1. debits that add up to exactly the bill's total (his own share included),
 *   2. one debit with room for the friends' part (same day, then Makan, then smallest leftover),
 *   3. the friends' part spread over several debits, same day first.
 * A bill that still has no room (cash, another account) is left out, so it
 * never lowers spending that BCA did not show.
 * Returns Map debitId -> { friends, bills: [{ id, title, amount }] }.
 */
function friendsShares(ledger = loadLedger(), bills = siggyBills()) {
  // Patungan is food: only Makan / Jajan & Kopi debits can carry it (an uncategorised
  // debit can be an ATM pull or card payment, which would swallow any bill).
  const rows = spendRows(ledger).filter((r) => FOOD_FIRST.includes(r.category)).map((r) => ({ ...r, day: wibDayOf(r.at), left: r.amount }));
  const out = new Map();
  const near = (day) => {
    const prev = wibDayOf(dayStart(day) - DAY_MS);
    const rank = (r) => [r.day === day ? 0 : 1, FOOD_FIRST.indexOf(r.category)];
    return rows.filter((r) => r.day === day || r.day === prev)
      .sort((x, y) => { const a = rank(x); const c = rank(y); return a[0] - c[0] || a[1] - c[1] || y.amount - x.amount; });
  };
  const pin = (b, share, onto) => {
    let rest = share;
    for (const r of onto) {
      const part = Math.min(rest, r.left);
      if (part <= 0) continue;
      r.left -= part; rest -= part;
      const o = out.get(r.id) || { friends: 0, bills: [] };
      o.friends += part; o.bills.push({ id: b.id, title: b.title, amount: part });
      out.set(r.id, o);
    }
  };
  // What someone still owed from an earlier bill is asked for here, but was not paid to this seller.
  const before = (b) => b.people.reduce((n, p) => n + (p.carry || 0), 0);
  const list = bills.map((b) => ({ b: { ...b, total: b.total - before(b) }, share: b.people.reduce((n, p) => n + p.amount, 0) - before(b), day: wibDayOf(b.at) }))
    .filter((x) => x.share > 0).sort((a, b) => b.share - a.share);

  // Exact totals first, for every bill, fewest debits first, so a loose match cannot take a debit that belongs to another bill.
  let open = list;
  for (const max of [1, 2, 3]) {
    open = open.filter(({ b, share, day }) => {
      if (!(b.total >= share)) return true;
      const free = near(day).filter((r) => r.left === r.amount);
      const hit = exactRows(free.filter((r) => r.day === day), b.total, max) || (max < 3 ? exactRows(free, b.total, max) : null);
      if (!hit) return true;
      pin(b, share, hit);
      return false;
    });
  }
  open = open.filter(({ b, share, day }) => {
    const fits = near(day).filter((r) => r.left >= share);
    if (!fits.length) return true;
    const rank = (r) => [r.day === day ? 0 : 1, FOOD_FIRST.indexOf(r.category), r.left - share];
    fits.sort((x, y) => { const a = rank(x); const c = rank(y); return a[0] - c[0] || a[1] - c[1] || a[2] - c[2]; });
    pin(b, share, [fits[0]]);
    return false;
  });
  for (const { b, share, day } of open) {
    const around = near(day);
    if (around.reduce((n, r) => n + r.left, 0) >= share) pin(b, share, around);
  }
  return out;
}

/** Money out per category in one WIB month. own=true leaves out what friends owe back (Siggy bills). */
function monthCategorySpend(month, ledger = loadLedger(), { own = false, bills } = {}) {
  const shares = own ? friendsShares(ledger, bills) : new Map();
  const out = new Map();
  for (const r of spendRows(ledger)) {
    if (wibMonth(r.at) !== month) continue;
    const c = r.category || null;
    out.set(c, (out.get(c) || 0) + r.amount - (shares.get(r.id)?.friends || 0));
  }
  return out;
}

/** Budget lines worth a DM: categories at 80%+ of their budget this month. */
function budgetWarnings(nowMs = Date.now(), ledger = loadLedger(), bills) {
  const budgets = ledger.budgets || {};
  // Budgets are for the owner's own spending: friends' shares from Siggy bills don't count.
  const spend = monthCategorySpend(wibMonth(nowMs), ledger, { own: true, bills });
  return Object.entries(budgets)
    .map(([c, b]) => ({ c, b, v: spend.get(c) || 0 }))
    .filter((x) => x.b > 0 && x.v / x.b >= 0.8)
    .sort((a, b) => b.v / b.b - a.v / a.b)
    .map((x) => `${x.v > x.b ? '🚨' : '⚠️'} ${x.c}: ${rp(x.v)} dari budget ${rp(x.b)} (${Math.round((x.v / x.b) * 100)}%)`);
}

const isOwner = (id) => enabled() && String(id || '') === String(env().ownerId);

/** Daily DM at 21:00 WIB when there was spending today. */
async function sendDailyRecap(client) {
  if (!enabled()) return;
  await pollAndNotify(client).catch((e) => console.error('[BCA] poll before recap failed:', e.message));
  const { start, end } = wibRange('hari');
  const l = loadLedger();
  if (!l.txs.some((t) => t.ok && t.at >= start && t.at < end) && ![...liveView(l), ...notifRows(l)].some((r) => r.at >= start && r.at < end)) return;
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
  recapText, loadLedger, importStatements, monthKey, setCategory, webData, isOwner, estimateBalance, incomeCommand,
  ingestLiveStatement, recordLiveSyncStatus, syncProblem, liveView, notifRows, addNotif, depositedRows, liveDigest, setBudget, budgetWarnings, monthCategorySpend, spendRows, salaryPayer, friendsShares, suggestBillMatches, siggyBills, isValidSyncStatus, syncCommandText,
  parseLiveStatement, liveDay, partyFrom, partyFromTrailer,
  backfillCategories, scheduleAiCategories, rememberPayer, canonicalName,
  // exported for tests
  htmlToText, fields, parseAmount, parseWibDate, parseEmail, wibRange, txCard,
  _listIds: listIds, _fetchMessage: fetchMessage, _updateLedger: updateLedger,
};
