#!/usr/bin/env node
/**
 * Monthly invoice recap: one fixed text + one fixed banner, only the numbers change.
 *
 *   node scripts/invoice-recap/recap.cjs 2026-11 [path/to/invoices.json] [outDir]
 *   python -X utf8 scripts/invoice-recap/render.py <outDir>/banner.html
 *
 * Writes <outDir>/recap.txt (the Discord message, Siggy's voice), banner.html
 * and data.json. The wording lives in recap.txt.tpl and banner.html.tpl next to
 * this file; edit those, not this script, to change how the recap reads.
 *
 * Definitions (same as the first recap, posted 1 Dec 2026):
 * - A month's invoices = invoices dated in that month (stored "date", else
 *   createdAt in Asia/Jakarta).
 * - Ngutang = unpaid shares on that month's invoices, per person (aliases merged),
 *   a creator's own share on their own invoice excluded.
 * - Nalangin = per creator, the sum of everyone else's shares on their invoices
 *   that month; "sisa" = the part of that still unpaid.
 * - Lunas % = paid shares / all shares on that month's invoices.
 */

const fs = require('fs');
const path = require('path');

const [month, dbArg, outArg] = process.argv.slice(2);
if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month || '')) {
  console.error('usage: recap.cjs YYYY-MM [invoices.json] [outDir]');
  process.exit(1);
}
if (dbArg) process.env.INVOICE_DB_PATH = path.resolve(dbArg);
const { readDB, getCanonicalName } = require('../../discord-bot/utils/invoice-db.cjs');

const HERE = __dirname;
const OUT = path.resolve(outArg || path.join(HERE, 'out', month));
const db = readDB();

const MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const monthName = (key) => MONTHS[Number(key.slice(5, 7)) - 1];
const monthShort = (key) => monthName(key).slice(0, 3);
const shiftMonth = (key, n) => {
  const d = new Date(Date.UTC(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1 + n, 1));
  return d.toISOString().slice(0, 7);
};
const jakarta = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date(ms));
const monthOf = (inv) =>
  typeof inv.date === 'string' && /^\d{4}-\d{2}/.test(inv.date) ? inv.date.slice(0, 7) : inv.createdAt ? jakarta(Number(inv.createdAt)).slice(0, 7) : null;
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const nameOf = (raw) => cap(getCanonicalName(raw || '?', db));

const dots = (n) => Math.round(n).toLocaleString('id-ID');
const rp = (n) => `Rp${dots(n)}`;
// "Rp1,44jt" for the tile, "Rp2 juta" / "Rp450 ribu" for the prose.
const rpShort = (n) => (n >= 1e6 ? `Rp${(n / 1e6).toFixed(2).replace('.', ',').replace(/,?0+$/, '')}jt` : `Rp${Math.round(n / 1000)}rb`);
const rpAbout = (n) => (n >= 1e6 ? `Rp${Math.round(n / 1e6)} juta` : `Rp${Math.round(n / 1000)} ribu`);

function stats(key) {
  const invoices = Object.values(db.invoices || {}).filter((i) => monthOf(i) === key);
  let total = 0, rows = 0, paid = 0, open = 0;
  const people = new Set();
  const debt = new Map();
  const front = new Map();
  for (const inv of invoices) {
    total += Number(inv.totalAmount) || 0;
    const creator = nameOf(inv.creator?.username);
    for (const p of inv.participants || []) {
      const who = nameOf(p.username);
      const amt = Number(p.amount) || 0;
      people.add(who.toLowerCase());
      rows += 1;
      if (p.paid) paid += 1;
      if (who.toLowerCase() === creator.toLowerCase()) continue;
      const f = front.get(creator) || { name: creator, total: 0, open: 0 };
      f.total += amt;
      if (!p.paid) {
        f.open += amt;
        open += amt;
        debt.set(who, (debt.get(who) || 0) + amt);
      }
      front.set(creator, f);
    }
  }
  return {
    key,
    count: invoices.length,
    total,
    open,
    people: people.size,
    paidPct: rows ? Math.round((paid / rows) * 100) : 0,
    debtors: [...debt].map(([name, total]) => ({ name, total })).filter((d) => d.total > 0).sort((a, b) => b.total - a.total),
    fronters: [...front.values()].filter((f) => f.total > 0).sort((a, b) => b.total - a.total),
  };
}

const cur = stats(month);
const prev = stats(shiftMonth(month, -1));
const last6 = [0, 1, 2, 3, 4, 5].map((i) => stats(shiftMonth(month, -i)));
const biggest6 = cur.total > 0 && last6.every((m) => m.total <= cur.total);
const change = prev.total ? Math.round(((cur.total - prev.total) / prev.total) * 100) : null;

// Every sentence that depends on direction is picked here, so the same data
// always gives the same words.
const lines = {
  RANK_LINE: biggest6 ? ' Ini yang paling gede dalam 6 bulan terakhir,' : '',
  CHANGE_LINE:
    change === null
      ? ` ${biggest6 ? 'b' : 'B'}ulan lalu gak ada invoice.`
      : ` ${biggest6 ? (change >= 0 ? 'naik' : 'turun') : (change >= 0 ? 'Naik' : 'Turun')} sekitar ${Math.abs(change)}% dari ${monthName(prev.key)} (${rp(prev.total)}, ${prev.count} invoice).`,
  PAID_LINE:
    prev.count && prev.paidPct !== cur.paidPct
      ? cur.paidPct < prev.paidPct
        ? ` tapi yang udah lunas baru ${cur.paidPct}%. ${monthName(prev.key)} masih ${prev.paidPct}%.`
        : ` dan yang udah lunas ${cur.paidPct}%, lebih rapi dari ${monthName(prev.key)} (${prev.paidPct}%).`
      : ` yang udah lunas ${cur.paidPct}%.`,
  SPEND_LINE:
    prev.total && cur.total > prev.total
      ? `bulan ini jajannya lebih sekitar ${rpAbout(cur.total - prev.total)} dari ${monthName(prev.key)}`
      : prev.total
        ? `bulan ini jajannya turun sekitar ${rpAbout(prev.total - cur.total)} dari ${monthName(prev.key)}, mantap`
        : 'ini bulan pertama yang Siggy catat',
};

const listRows = (arr, fmt) => (arr.length ? arr.slice(0, 5).map((x, i) => `${i + 1}. ${fmt(x)}`).join('\n') : '(gak ada)');
const vars = {
  MONTH: monthName(month),
  NEXT_MONTH: monthName(shiftMonth(month, 1)),
  YEAR: month.slice(0, 4),
  COUNT: String(cur.count),
  TOTAL: rp(cur.total),
  PEOPLE: String(cur.people),
  OPEN: rp(cur.open),
  DEBTORS: listRows(cur.debtors, (d) => `${d.name}: ${rp(d.total)}`),
  FRONTERS: listRows(cur.fronters, (f, i) => `${f.name}: ${rp(f.total)} (${f === cur.fronters[0] ? 'sisa belum balik ' : 'sisa '}${rp(f.open)})`),
  ...lines,
};

const fill = (tpl, map) => tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => {
  if (!(k in map)) throw new Error(`template key ${k} has no value`);
  return map[k];
});

// Banner: top 3 each, a fixed layout.
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const bannerRows = (arr, cls) =>
  arr.slice(0, 3).map((x, i) => `<div class="row"><span><i>${i + 1}</i>${esc(x.name)}</span><em class="${cls}">${dots(x.total)}</em></div>`).join('\n        ') ||
  '<div class="row"><span>-</span></div>';
const banner = {
  MONTH: monthName(month),
  YEAR: month.slice(0, 4),
  TOTAL: rp(cur.total),
  BADGE: change === null ? '' : `<div class="badge ${change >= 0 ? 'up' : 'down'}">${change >= 0 ? '▲' : '▼'} ${Math.abs(change)}% vs ${monthShort(prev.key)}</div>`,
  SUBLINE: biggest6 ? 'Paling gede dalam 6 bulan terakhir' : `${cur.people} orang ikut patungan`,
  COUNT: String(cur.count),
  PAID_PCT: `${cur.paidPct}%`,
  OPEN_SHORT: rpShort(cur.open),
  DEBTOR_ROWS: bannerRows(cur.debtors, 'red'),
  FRONTER_ROWS: bannerRows(cur.fronters, 'amber'),
  BUBBLE: `${monthName(shiftMonth(month, 1))} cek dompet dulu ya sebelum ikut patungan 😾`,
  AS_OF: (() => {
    const [y, m, d] = jakarta(Date.now()).split('-');
    return `${Number(d)} ${monthShort(`${y}-${m}`)} ${y}`;
  })(),
};

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'recap.txt'), fill(fs.readFileSync(path.join(HERE, 'recap.txt.tpl'), 'utf8'), vars));
fs.writeFileSync(path.join(OUT, 'banner.html'), fill(fs.readFileSync(path.join(HERE, 'banner.html.tpl'), 'utf8'), banner));
fs.copyFileSync(path.join(HERE, 'siggy.png'), path.join(OUT, 'siggy.png'));
fs.writeFileSync(path.join(OUT, 'data.json'), JSON.stringify({ month: cur, previous: prev, biggestInSixMonths: biggest6, changePct: change }, null, 2));
console.log(`${OUT}\n  recap.txt, banner.html, data.json`);
