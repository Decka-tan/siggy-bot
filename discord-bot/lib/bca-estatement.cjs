/**
 * BCA E-STATEMENT PARSER (rekening Tahapan, PDF from myBCA)
 *
 * The statement is the only source that has money COMING IN, plus everything
 * the emails miss (debit card, ATM, card subscriptions). Layout per row:
 *   x≈45  TANGGAL (dd/mm)       x≈89  KETERANGAN (e.g. "TRSF E-BANKING CR")
 *   x≈194 detail lines           x≈390-410 MUTASI amount, x≈442 "DB" flag
 *   x≥480 SALDO (only on some rows)
 * Continuation lines carry only x≈89/194 text. The last page ends with
 * SALDO AWAL / MUTASI CR (sum, count) / MUTASI DB (sum, count) / SALDO AKHIR,
 * which parseStatement() checks its own totals against.
 */

const MONTHS_ID = {
  JANUARI: 1, FEBRUARI: 2, MARET: 3, APRIL: 4, MEI: 5, JUNI: 6, JULI: 7,
  AGUSTUS: 8, SEPTEMBER: 9, OKTOBER: 10, NOVEMBER: 11, DESEMBER: 12,
};

let pdfjsPromise = null;
const pdfjs = () => (pdfjsPromise ||= import('pdfjs-dist/legacy/build/pdf.mjs'));

const num = (s) => Number(String(s).replace(/,/g, ''));
const MONEY = /^\d{1,3}(,\d{3})*\.\d{2}$/;

/** PDF bytes → array of pages, each an array of rows [{ y, items: [{x, s}] }] top to bottom. */
async function readPages(buf) {
  const { getDocument } = await pdfjs();
  const doc = await getDocument({ data: new Uint8Array(buf), verbosity: 0 }).promise;
  const pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const tc = await (await doc.getPage(p)).getTextContent();
    const rows = new Map();
    for (const it of tc.items) {
      const s = it.str.trim();
      if (!s) continue;
      const y = Math.round(it.transform[5]);
      // Same visual line can differ by a point; snap to an existing row nearby.
      const key = [...rows.keys()].find((k) => Math.abs(k - y) <= 2) ?? y;
      if (!rows.has(key)) rows.set(key, []);
      rows.get(key).push({ x: Math.round(it.transform[4]), s });
    }
    pages.push([...rows.entries()].sort((a, b) => b[0] - a[0])
      .map(([y, items]) => ({ y, items: items.sort((a, b) => a.x - b.x) })));
  }
  return pages;
}

/**
 * Parse one statement. Returns
 * { account4, year, month, rows: [{ day, dir: 'in'|'out', amount, desc, details[], party }],
 *   summary: { opening, inSum, inCount, outSum, outCount, closing }, check: { ok, problems[] } }
 */
async function parseStatement(buf) {
  const pages = await readPages(buf);
  let year = null; let month = null; let account4 = null;
  const rows = [];
  const summary = {};
  let cur = null;

  for (const page of pages) {
    let inTable = false;
    for (const { items } of page) {
      const text = items.map((i) => i.s).join(' ');
      if (!year) {
        const m = text.match(/PERIODE\s*:\s*([A-Z]+)\s+(\d{4})/);
        if (m && MONTHS_ID[m[1]]) { month = MONTHS_ID[m[1]]; year = Number(m[2]); }
      }
      if (!account4) {
        const a = text.match(/NO\. REKENING\s*:\s*(\d{6,})/);
        if (a) account4 = a[1].slice(-4);
      }
      // Closing summary (last page).
      const sm = text.match(/^(SALDO AWAL|MUTASI CR|MUTASI DB|SALDO AKHIR)\s*:\s*([\d,]+\.\d{2})(?:\s+(\d+))?$/);
      if (sm && items[0].x > 150) {
        const v = num(sm[2]); const n = sm[3] ? Number(sm[3]) : null;
        if (sm[1] === 'SALDO AWAL') summary.opening = v;
        if (sm[1] === 'MUTASI CR') { summary.inSum = v; summary.inCount = n; }
        if (sm[1] === 'MUTASI DB') { summary.outSum = v; summary.outCount = n; }
        if (sm[1] === 'SALDO AKHIR') summary.closing = v;
        inTable = false;
        continue;
      }
      if (/^TANGGAL\b.*KETERANGAN/.test(text)) { inTable = true; continue; }
      if (!inTable) continue;
      if (/Bersambung ke halaman/i.test(text)) { inTable = false; continue; }

      const first = items[0];
      const isNew = first.x < 70 && /^\d{2}\/\d{2}$/.test(first.s);
      if (isNew) {
        // "TARIKAN ATM 03/04" carries the ATM date inside the description; drop it.
        const desc = items.filter((i) => i.x >= 70 && i.x < 190).map((i) => i.s).join(' ').replace(/\s+\d{2}\/\d{2}$/, '');
        if (/^SALDO AWAL$/.test(desc)) { cur = null; continue; }
        const money = items.filter((i) => i.x >= 360 && i.x < 480 && MONEY.test(i.s));
        const isDb = items.some((i) => i.x >= 430 && i.x < 480 && i.s === 'DB');
        cur = {
          day: Number(first.s.slice(0, 2)),
          mon: Number(first.s.slice(3, 5)),
          dir: isDb ? 'out' : 'in',
          amount: money.length ? num(money[0].s) : null,
          desc,
          details: items.filter((i) => i.x >= 190 && i.x < 360).map((i) => i.s),
        };
        rows.push(cur);
      } else if (cur) {
        const more = items.filter((i) => i.x >= 70 && i.x < 360).map((i) => i.s).join(' ');
        if (more) cur.details.push(more);
      }
    }
  }

  for (const r of rows) r.party = partyOf(r);

  const problems = [];
  const sum = (dir) => rows.filter((r) => r.dir === dir).reduce((s, r) => s + (r.amount || 0), 0);
  const cnt = (dir) => rows.filter((r) => r.dir === dir).length;
  const near = (a, b) => Math.abs(a - b) < 0.005;
  if (!year) problems.push('periode gak kebaca');
  if (rows.some((r) => r.amount == null)) problems.push(`${rows.filter((r) => r.amount == null).length} baris tanpa nominal`);
  if (summary.inSum == null || summary.outSum == null) problems.push('ringkasan BCA gak ketemu');
  else {
    if (!near(sum('in'), summary.inSum) || cnt('in') !== summary.inCount) problems.push(`masuk kebaca ${sum('in')} (${cnt('in')}) ≠ BCA ${summary.inSum} (${summary.inCount})`);
    if (!near(sum('out'), summary.outSum) || cnt('out') !== summary.outCount) problems.push(`keluar kebaca ${sum('out')} (${cnt('out')}) ≠ BCA ${summary.outSum} (${summary.outCount})`);
    if (summary.opening != null && summary.closing != null && !near(summary.opening + summary.inSum - summary.outSum, summary.closing)) problems.push('saldo awal + masuk − keluar ≠ saldo akhir');
  }
  return { account4, year, month, rows, summary, check: { ok: problems.length === 0, problems } };
}

/** Best-effort name of the other side, for grouping in recaps. */
function partyOf(r) {
  const d = r.details;
  const nameLike = (s) => /^[A-Za-z][A-Za-z .,'&-]{2,}$/.test(s) && !/^(mybca|bif |dr |ke |tgl)/i.test(s);
  if (/TRSF E-BANKING CR|BI-FAST CR|SWITCHING CR|TRSF CR/.test(r.desc)) {
    const n = [...d].reverse().find(nameLike);
    return n || r.desc;
  }
  if (/BI-FAST DB/.test(r.desc)) return d.find((s) => nameLike(s) && !/BIAYA/.test(s)) || r.desc;
  if (/TRANSAKSI DEBIT/.test(r.desc)) {
    const m = d.join(' ').match(/0\.00(.+)$/);
    return m ? m[1].trim() : 'Gesek debit';
  }
  if (/DB INTERCHANGE|KR INTERCHANGE/.test(r.desc)) return d[0] || r.desc;
  if (/TARIKAN ATM/.test(r.desc)) return 'Tarik tunai ATM';
  if (/TRSF E-BANKING DB|KR OTOMATIS/.test(r.desc)) {
    const m = d.join(' ').match(/\d{5}\/(.+?)(?:\s+-|$)/);
    return m ? m[1].trim() : r.desc;
  }
  return r.desc;
}

module.exports = { parseStatement, readPages, partyOf };
