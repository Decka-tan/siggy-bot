/**
 * PROOF AMOUNT: read the transfer amount off a payment screenshot, so a creator
 * can't settle Rp 54.000 of bills with a Rp 16.000 proof by mis-clicking.
 *
 * OCR runs locally (tesseract on the VPS): proofs carry names and account
 * numbers, so they are never sent to an outside service. A proof that can't be
 * read never blocks a confirmation, and never settles a bill on its own
 * (lib/proof-settle.cjs decides that).
 */
const { spawn } = require('child_process');
const crypto = require('crypto');

const HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_PIXELS = 30e6;
const DOWNLOAD_MS = 8000;
const OCR_MS = 10000;

// Fees, balances and discounts are printed with a currency too, but are never
// what was transferred.
const NOT_TRANSFER = /biaya|admin|\bfee\b|saldo|balance|cashback|diskon|discount|promo/i;
const LABEL = /nominal|jumlah|amount|total/i;
const CURRENCY = /(?:\bIDR|\bR[pP])\s*[.:]?\s*(\d[\d.,]*)/g;
// No currency sign: only trusted on a labelled line and with thousands groups.
const GROUPED = /(?<![\d.,])(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{2})?)(?![\d])/g;

/** "16,000.00" | "16.000,00" | "16.000" | "16000" -> 16000 */
function toRupiah(raw) {
  const s = String(raw).replace(/[.,]+$/, '').replace(/[.,]\d{2}$/, '');
  const n = Number(s.replace(/[.,]/g, ''));
  return Number.isSafeInteger(n) && n >= 100 && n < 1e10 ? n : null;
}

/** Every amount in the text that could be the transfer. */
function parseAmounts(text) {
  const found = new Set();
  let previous = '';
  for (const line of String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    let hits = [...line.matchAll(CURRENCY)];
    if (!hits.length && LABEL.test(line)) hits = [...line.matchAll(GROUPED)];
    // Label and value often land on separate lines: "Biaya Admin" / "Rp 2.500".
    const labelAbove = !/\d/.test(previous) && NOT_TRANSFER.test(previous) && /^(?:IDR|Rp)/i.test(line);
    if (!NOT_TRANSFER.test(line) && !labelAbove) {
      for (const h of hits) { const n = toRupiah(h[1]); if (n) found.add(n); }
    }
    previous = line;
  }
  return [...found];
}

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, mei: 5, may: 5, jun: 6, jul: 7, agu: 8, ags: 8, agt: 8, aug: 8, sep: 9, okt: 10, oct: 10, nov: 11, des: 12, dec: 12 };
const MON = '(jan|feb|mar|apr|mei|may|jun|jul|agu|ags|agt|aug|sep|okt|oct|nov|des|dec)[a-z]*';

/** Every calendar date in the text, as UTC-midnight ms. 03/12/2026 counts as both readings. */
function parseDates(text) {
  const out = new Set();
  const add = (y, m, d) => {
    const year = Number(y) < 100 ? 2000 + Number(y) : Number(y);
    const t = Date.UTC(year, m - 1, d);
    if (year >= 2020 && year < 2100 && new Date(t).getUTCMonth() === m - 1 && new Date(t).getUTCDate() === Number(d)) out.add(t);
  };
  const s = String(text || '');
  for (const m of s.matchAll(new RegExp(`\\b(\\d{1,2})[\\s./-]*${MON}[\\s.,/-]*(20\\d{2}|\\d{2})\\b`, 'gi'))) add(m[3], MONTHS[m[2].toLowerCase()], m[1]);
  for (const m of s.matchAll(new RegExp(`\\b${MON}\\.?\\s+(\\d{1,2}),?\\s+(20\\d{2})\\b`, 'gi'))) add(m[3], MONTHS[m[1].toLowerCase()], m[2]);
  for (const m of s.matchAll(/\b(\d{1,2})[/-](\d{1,2})[/-](20\d{2}|\d{2})\b/g)) { add(m[3], Number(m[2]), m[1]); add(m[3], Number(m[1]), m[2]); }
  for (const m of s.matchAll(/\b(20\d{2})-(\d{2})-(\d{2})\b/g)) add(m[1], Number(m[2]), m[3]);
  return [...out];
}

const REF_LABEL = /\bref|\brrn\b|(?:id|no\.?|nomor)\s*transaksi|transaction\s*(?:id|no)/i;
/** Long transaction numbers next to a reference label: the same one twice is the same transfer. */
function parseRefs(text) {
  const out = new Set();
  let labelled = false;
  for (const line of String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    const here = REF_LABEL.test(line);
    if (here || labelled) for (const m of line.matchAll(/[A-Z0-9]{12,}/gi)) if (m[0].replace(/\D/g, '').length >= 8) out.add(m[0].toUpperCase());
    labelled = here && !/\d{8}/.test(line);
  }
  return [...out];
}

/** Reads like a finished transfer, not like Siggy's own bill message or a failed one. */
function isReceipt(text) {
  const s = String(text || '');
  return /berhasil|sukses|success|transfer|referen|\bqris\b/i.test(s)
    && !/tagihan|invoice|siggy|belum lunas|gagal|failed|pending|diproses|processing|dijadwalkan|scheduled/i.test(s);
}

/**
 * Compare the picked total with what the proofs say. `perFile` holds the
 * candidate amounts of each image; one image counts for at most one amount, and
 * several images may add up to the total.
 */
function compare(perFile, total) {
  const readable = perFile.filter((a) => a.length);
  if (!readable.length) return { status: 'unknown', proofTotal: null };
  let sums = new Set([0]);
  for (const amounts of readable) {
    const next = new Set(sums);
    for (const s of sums) for (const a of amounts) next.add(s + a);
    sums = next;
    if (sums.size > 20000) break;
  }
  if (total > 0 && sums.has(total)) return { status: 'match', proofTotal: total };
  return { status: 'mismatch', proofTotal: readable.reduce((s, a) => s + Math.max(...a), 0) };
}

function isImage(b) {
  return b.length > 12 && (
    b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) ||
    b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ||
    (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP')
  );
}

async function download(att, fetchImpl = fetch) {
  const url = new URL(att.url);
  if (url.protocol !== 'https:' || !HOSTS.has(url.hostname)) throw new Error('not a Discord file');
  // Discord reports the dimensions; without them a small file could still
  // unpack into gigabytes.
  if (!att.width || !att.height || att.width * att.height > MAX_PIXELS) throw new Error('unusable image size');
  if (att.size > MAX_BYTES) throw new Error('file too big');
  const res = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(DOWNLOAD_MS) });
  if (!res.ok) throw new Error(`download ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_BYTES || !isImage(buf)) throw new Error('not a readable image');
  return buf;
}

function ocr(buf, psm) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.TESSERACT_BIN || 'tesseract', ['-', '-', '--psm', String(psm)], {
      env: { PATH: process.env.PATH, OMP_THREAD_LIMIT: '1' },
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: OCR_MS,
      killSignal: 'SIGKILL',
    });
    const out = [];
    child.on('error', reject);
    child.stdin.on('error', () => {}); // killed mid-write; 'close' reports it
    child.stdout.on('data', (d) => out.push(d));
    child.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out).toString('utf8')) : reject(new Error(`tesseract exit ${code}`))));
    child.stdin.end(buf);
  });
}

// One image at a time: the VPS has 2 cores and little spare memory.
let queue = Promise.resolve();
const cache = new Map(); // attachment id -> { amounts, hash }

async function readOne(att, deps) {
  if (cache.has(att.id)) return cache.get(att.id);
  const buf = await (deps.download || download)(att);
  const run = deps.ocr || ocr;
  // 6 keeps "label  value" rows together, 11 catches the big stand-alone number.
  const text = `${await run(buf, 6)}\n\n${await run(buf, 11)}`;
  const result = {
    amounts: parseAmounts(text), hash: crypto.createHash('sha256').update(buf).digest('hex'),
    refs: parseRefs(text), dates: parseDates(text), receipt: isReceipt(text),
  };
  cache.set(att.id, result);
  if (cache.size > 200) cache.delete(cache.keys().next().value);
  return result;
}

/** attachments: the images on the creator's DM. Never throws. */
async function checkProof(attachments, total, deps = {}) {
  const job = queue.then(async () => {
    const perFile = [];
    const seen = new Set();
    for (const att of attachments) {
      try {
        const r = await readOne(att, deps);
        if (seen.has(r.hash)) continue; // same screenshot twice is one transfer
        seen.add(r.hash);
        perFile.push(r.amounts);
      } catch (err) {
        console.log('[Proof amount] could not read a proof:', err.message);
        perFile.push([]);
      }
    }
    return compare(perFile, Number(total) || 0);
  });
  queue = job.catch(() => {});
  try { return await job; } catch { return { status: 'unknown', proofTotal: null }; }
}

/** Everything read off one image, or null when it can't be read. Shares checkProof's queue and cache. */
async function inspectProof(att, deps = {}) {
  const job = queue.then(() => readOne(att, deps));
  queue = job.catch(() => {});
  try { return await job; } catch (err) { console.log('[Proof amount] could not read a proof:', err.message); return null; }
}

module.exports = { checkProof, inspectProof, parseDates, parseRefs, isReceipt, compare, parseAmounts, toRupiah, download, ocr };
