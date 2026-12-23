'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { Bill, FinanceData, Statement, StRow, Tx } from './lib';
import { syncAnswered } from './sync-answered';
import { TAB_ICONS } from './tab-icons';

// WIB helpers. Every timestamp is epoch ms; shift by +7h and read UTC fields.
const WIB = 7 * 3600 * 1000;
const monthOf = (ms: number) => new Date(ms + WIB).toISOString().slice(0, 7);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const MONTHS_LONG = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const monthLabel = (k: string, long = false) => `${(long ? MONTHS_LONG : MONTHS)[Number(k.slice(5, 7)) - 1]}${long ? ' ' + k.slice(0, 4) : " '" + k.slice(2, 4)}`;
const dayLabel = (ms: number) => { const d = new Date(ms + WIB); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; };
const timeLabel = (ms: number) => new Date(ms + WIB).toISOString().slice(11, 16);
const WEEKDAYS = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const weekdayLabel = (ms: number) => { const d = new Date(ms + WIB); return `${WEEKDAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTHS_LONG[d.getUTCMonth()]}`; };
const rp = (n: number) => 'Rp' + Math.round(n).toLocaleString('id-ID');
const rpShort = (n: number) => {
  const a = Math.abs(n);
  if (a >= 1e9) return (n / 1e9).toLocaleString('id-ID', { maximumFractionDigits: 1 }) + 'M';
  if (a >= 1e6) return (n / 1e6).toLocaleString('id-ID', { maximumFractionDigits: 1 }) + 'jt';
  if (a >= 1e3) return Math.round(n / 1e3).toLocaleString('id-ID') + 'rb';
  return String(Math.round(n));
};
const sum = <T,>(rows: T[], f: (r: T) => number) => rows.reduce((s, r) => s + f(r), 0);
// What the owner spent himself: the payment minus friends' shares from Siggy bills.
const ownOf = (t: Tx) => t.amount - (t.friends?.friends ?? 0);
function groupSum<T>(rows: T[], key: (r: T) => string, val: (r: T) => number) {
  const m = new Map<string, { v: number; n: number }>();
  for (const r of rows) { const k = key(r); const g = m.get(k) || { v: 0, n: 0 }; g.v += val(r); g.n++; m.set(k, g); }
  return [...m.entries()].map(([k, g]) => ({ k, v: g.v, n: g.n })).sort((a, b) => b.v - a.v);
}

// Pastel set from the references: lime, mint, lavender, sky, pink, peach...
const CAT_COLORS = ['#C7B58A', '#7DF9C6', '#9FD8C0', '#7CC8FF', '#FF9ECF', '#FFB86B', '#5EEAD4', '#F87171', '#A3E635', '#E879F9'];
// Standard categories keep one colour each (same list as lib/bca-categorize.cjs).
const STANDARD = ['Makan', 'Jajan & Kopi', 'Transport', 'Belanja', 'Tagihan & Pulsa', 'Langganan & Digital', 'Lifestyle', 'Transfer'];
const STD_COLORS: Record<string, string> = { Makan: '#FFB86B', 'Jajan & Kopi': '#E8C77A', Transport: '#7CC8FF', Belanja: '#FF9ECF', 'Tagihan & Pulsa': '#D6C7A1', 'Langganan & Digital': '#5EEAD4', Lifestyle: '#F0ABFC', Transfer: '#B8B19D' };
const payeeKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const UNCAT = 'belum dikategoriin';
// BCA trailer without the amount and name the row already shows:
// "0912/FTSCY/WS95051 45000.00 ALICE" -> "0912/FTSCY/WS95051", "TGL: 0912 QR 123 12000.00TOKO" -> "TGL: 0912 QR 123".
const shortDesc = (d: string) => (d || '').replace(/\s+\d[\d.,]*\.\d{2}.*$/, '').trim();
const HIDE_KEY = 'siggy-keuangan-hide-balance';

// Siggy yellow: black + BTC-jersey yellow. Layout after Purrweb's "Finance Manager" shot (Dribbble 21892643).
const FIN_CSS = `
html, body { background-color: #0B0A07 !important; }
.fin-root { min-height: 100dvh; color: #FBF8EE; background: #0B0A07; font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Text', system-ui, sans-serif;
  padding: calc(env(safe-area-inset-top) + 12px) max(16px, env(safe-area-inset-right)) calc(env(safe-area-inset-bottom) + 112px) max(16px, env(safe-area-inset-left));
  -webkit-tap-highlight-color: transparent; overflow-x: clip; letter-spacing: -0.01em; }
.fin-root::before { content: ''; position: fixed; inset: 0 0 auto 0; height: env(safe-area-inset-top); background: #0B0A07; z-index: 40; pointer-events: none; }
.fin-root h2 { letter-spacing: -0.02em; }
.fin-card { background: rgba(255,232,160,0.045); border: 1px solid rgba(255,220,120,0.10); border-radius: 24px; }
.fin-tile { background: rgba(255,232,160,0.06); border: 1px solid rgba(255,220,120,0.08); border-radius: 16px; }
.fin-aurora { position: relative; overflow: hidden; border-radius: 24px; color: #141000; background: #FFD60A; }
/* Siggy fills the card as a background; one flat translucent yellow layer sits over her so the text stays readable. */
.fin-siggy-bg { position: absolute; top: 0; left: 42%; height: 100%; width: auto; max-width: none; pointer-events: none; user-select: none; }
.fin-siggy-veil { position: absolute; inset: 0; background: rgba(255,214,10,.62); pointer-events: none; }
.fin-side { border-radius: 24px; background: rgba(255,232,160,0.06); border: 1px solid rgba(255,220,120,0.12); }
.fin-side span.v { writing-mode: vertical-rl; transform: rotate(180deg); }
.fin-num { font-variant-numeric: tabular-nums; letter-spacing: -0.03em; }
.fin-press { transition: transform 160ms cubic-bezier(.23,1,.32,1), background-color 150ms ease, opacity 150ms ease; touch-action: manipulation; -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; }
.fin-press:active { transform: scale(0.97); }
.fin-tabbar { position: fixed; z-index: 30; left: 0; right: 0; margin: 0 auto; bottom: max(12px, calc(env(safe-area-inset-bottom) - 12px)); width: min(400px, calc(100% - 32px)); padding: 4px; border-radius: 999px;
  background: rgba(30,27,18,.78); -webkit-backdrop-filter: blur(24px) saturate(180%); backdrop-filter: blur(24px) saturate(180%);
  border: 1px solid rgba(255,236,170,.14); box-shadow: 0 10px 30px rgba(0,0,0,.45); }
.fin-tabbar-row { position: relative; display: grid; grid-template-columns: repeat(var(--n), minmax(0, 1fr)); }
/* The pill slides with a transition, so a second tap mid-slide redirects it from where it is. */
.fin-tabbar-pill { position: absolute; inset: 0 auto 0 0; width: calc(100% / var(--n)); transform: translateX(calc(var(--i) * 100%)); border-radius: 999px; background: rgba(255,214,10,.15); transition: transform .36s cubic-bezier(.22,1,.36,1); }
.fin-tab:focus-visible { outline: 2px solid #FFD60A; outline-offset: -2px; }
.fin-sheet { animation: finSheet .28s cubic-bezier(.2,.8,.2,1) both; }
@keyframes finSheet { from { transform: translateY(24px); opacity: 0 } to { transform: none; opacity: 1 } }
.fin-scroll::-webkit-scrollbar { width: 6px } .fin-scroll::-webkit-scrollbar-thumb { background: rgba(255,230,150,.2); border-radius: 9px }
@media (prefers-reduced-motion: reduce) { .fin-sheet { animation: none } .fin-press, .fin-tabbar-pill { transition: none } }
/* apple-design: small text gets slight positive tracking, big numbers negative; solid surfaces when the user asks for less transparency */
.fin-root .text-\[11px\], .fin-root .text-xs { letter-spacing: 0.01em; }
@media (prefers-reduced-transparency: reduce) { .fin-card, .fin-tile, .fin-side { background: #1A1810; backdrop-filter: none; } .fin-tabbar { background: #1E1B12; -webkit-backdrop-filter: none; backdrop-filter: none; } }
@media (prefers-contrast: more) { .fin-card, .fin-tile, .fin-side, .fin-tabbar { border-color: rgba(255,214,10,.45); } }
`;

type Mode = 'keluar' | 'masuk';
type Tab = keyof typeof TAB_ICONS;
const TABS: [Tab, string][] = [['ringkasan', 'Ringkasan'], ['transaksi', 'Transaksi'], ['budget', 'Budget'], ['tagihan', 'Tagihan']];
const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;
type Row = { key: string; at: number; title: string; sub: string; amount: number; dir: 'in' | 'out'; tx?: Tx; color: string };

export default function FinanceView({ data }: { data: FinanceData }) {
  // Email rows plus live debits the email never showed (debit card, ATM...), so
  // categories cover every rupiah out. Duplicates of email rows are left out.
  const [txs, setTxs] = useState<Tx[]>(() => [
    ...data.txs,
    ...(data.live ?? []).filter(r => r.dir === 'out' && !r.dupEmail && !r.inStatement).map(r => ({
      id: r.id, at: r.at, type: r.label || 'Mutasi myBCA', payee: r.party, amount: r.amount, ok: true,
      remarks: r.pending ? 'pending' : null, category: r.category ?? null, categorySource: r.categorySource ?? null, live: true, friends: r.friends ?? null,
    })),
  ]);
  const statements = data.statements;
  const bills: Bill[] = data.siggy ?? [];
  const est = data.estimate;

  // Months with no e-statement fall back to the myBCA agent's live rows,
  // shaped like a statement (partial: only the days the agent has read).
  const liveByMonth = useMemo(() => {
    const m: Record<string, Statement> = {};
    for (const r of data.live ?? []) {
      if (r.inStatement) continue;
      const k = monthOf(r.at);
      const s = (m[k] ||= { summary: { inSum: 0, inCount: 0, outSum: 0, outCount: 0 }, rows: [] });
      s.rows.push({ at: r.at, dir: r.dir, amount: r.amount, desc: r.pending ? `PENDING · ${r.desc}` : r.desc, party: r.party });
      if (r.dir === 'in') { s.summary.inSum += r.amount; s.summary.inCount++; } else { s.summary.outSum += r.amount; s.summary.outCount++; }
    }
    return m;
  }, [data.live]);

  const months = useMemo(() => {
    const s = new Set<string>([monthOf(Date.now()), ...Object.keys(statements), ...txs.map(t => monthOf(t.at)), ...bills.map(b => monthOf(b.at)), ...(data.live ?? []).map(r => monthOf(r.at))]);
    return [...s].sort();
  }, [statements, txs, bills, data.live]);
  const [month, setMonth] = useState(months[months.length - 1]);
  const [mode, setMode] = useState<Mode>('keluar');
  const [listKind, setListKind] = useState<'mybca' | 'mutasi'>('mybca');
  const [q, setQ] = useState('');
  const [catFilter, setCatFilter] = useState<string | null>(null);
  const [editing, setEditing] = useState<Tx | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [budgets, setBudgets] = useState<Record<string, number>>(() => data.budgets ?? {});
  const [budgetFor, setBudgetFor] = useState<string | null>(null);

  // One screen per tab. From 1024px the transaction list has its own column, so it needs no tab there.
  const [tabState, setTab] = useState<Tab>('ringkasan');
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const on = () => setWide(mq.matches);
    on(); mq.addEventListener('change', on);
    const fromHash = window.location.hash.slice(1);
    if (TABS.some(([t]) => t === fromHash)) setTab(fromHash as Tab);
    return () => mq.removeEventListener('change', on);
  }, []);
  const tabs = wide ? TABS.filter(([t]) => t !== 'transaksi') : TABS;
  const tab: Tab = wide && tabState === 'transaksi' ? 'ringkasan' : tabState;
  // Like iOS: each tab keeps its own scroll position, and tapping the open tab goes back to its top.
  const scrolls = useRef<Partial<Record<Tab, number>>>({});
  const goTab = (t: Tab, top = false) => {
    if (t === tab) { window.scrollTo({ top: 0, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); return; }
    scrolls.current[tab] = window.scrollY;
    if (top) scrolls.current[t] = 0;
    setTab(t);
    window.history.replaceState(window.history.state, '', `#${t}`);
  };
  useIsoLayoutEffect(() => { window.scrollTo(0, scrolls.current[tab] ?? 0); }, [tab]);

  const st = statements[month] ?? liveByMonth[month];
  const stLive = !statements[month] && !!st;
  const monthTx = useMemo(() => txs.filter(t => t.ok && monthOf(t.at) === month), [txs, month]);
  const stIn = st?.rows.filter(r => r.dir === 'in') ?? [];
  const stOut = st?.rows.filter(r => r.dir === 'out') ?? [];
  const emailOut = sum(monthTx, t => t.amount);
  const monthBills = bills.filter(b => monthOf(b.at) === month).sort((a, b) => b.at - a.at);
  const billPeople = monthBills.flatMap(b => b.people);
  const billPaid = sum(billPeople.filter(p => p.paid), p => p.amount);
  const billUnpaid = sum(billPeople.filter(p => !p.paid), p => p.amount);
  // Live rows may start mid-month while emails cover all of it: show the larger.
  const outSum = st ? (stLive ? Math.max(st.summary.outSum, emailOut) : st.summary.outSum) : emailOut;
  const inSum = st ? st.summary.inSum : null;
  const inShown = inSum ?? billPaid;

  const standard = data.standardCategories?.length ? data.standardCategories : STANDARD;
  const categories = useMemo(() => [...standard, ...[...new Set(txs.map(t => t.category).filter(Boolean) as string[])].filter(c => !standard.includes(c)).sort()], [txs, standard]);
  const catColor = (c: string) => (c === UNCAT ? '#6B6450' : STD_COLORS[c] || CAT_COLORS[[...c].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7) % CAT_COLORS.length]);
  const byCat = groupSum(monthTx, t => t.category || UNCAT, t => t.amount);
  const ownByCat = new Map(groupSum(monthTx, t => t.category || UNCAT, ownOf).map(c => [c.k, c.v]));
  const friendsOut = sum(monthTx, t => t.friends?.friends ?? 0);
  // The Budget tab is about his own money: friends' shares stay out of the donut and the tiles' main number.
  const ownCats = byCat.map(c => ({ ...c, own: ownByCat.get(c.k) ?? c.v })).sort((a, b) => b.own - a.own);
  const inBy = st ? groupSum(stIn, r => r.party, r => r.amount) : groupSum(billPeople.filter(p => p.paid), p => p.name, p => p.amount);

  const total = mode === 'keluar' ? outSum : inShown;

  // Last 12 months for the chart, in the current direction.
  const chart = months.slice(-12).map(k => {
    const s = statements[k] ?? liveByMonth[k];
    const eOut = sum(txs.filter(t => t.ok && monthOf(t.at) === k), t => t.amount);
    const bIn = sum(bills.filter(b => monthOf(b.at) === k).flatMap(b => b.people).filter(p => p.paid), p => p.amount);
    return { k, in: s ? s.summary.inSum : bIn, out: s ? Math.max(s.summary.outSum, eOut) : eOut, full: !!statements[k] };
  });

  // Previous month, for the "vs bulan lalu" chip and the trend lines.
  const prevKey = (() => { const [y, m] = month.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; })();
  const prevChart = chart.find(c => c.k === prevKey);
  const prevTotal = prevChart ? (mode === 'keluar' ? prevChart.out : prevChart.in) : 0;
  // A running month against a whole one says nothing; the trend card compares same-day instead.
  const delta = month !== monthOf(Date.now()) && prevTotal > 0 && total ? (total - prevTotal) / prevTotal : null;

  // Daily cumulative spend (myBCA rows, same set as the categories) for this month and the one before.
  const trend = useMemo(() => {
    const daysIn = (k: string) => new Date(Date.UTC(Number(k.slice(0, 4)), Number(k.slice(5, 7)), 0)).getUTCDate();
    const cumul = (k: string) => {
      const per = new Array(daysIn(k)).fill(0);
      for (const t of txs) if (t.ok && monthOf(t.at) === k) per[new Date(t.at + WIB).getUTCDate() - 1] += t.amount;
      let run = 0;
      return per.map(v => (run += v));
    };
    const cur = cumul(month);
    const prev = cumul(prevKey);
    const nowKey = monthOf(Date.now());
    const today = month === nowKey ? new Date(Date.now() + WIB).getUTCDate() : month < nowKey ? cur.length : 0;
    const spent = today ? cur[today - 1] : 0;
    const avg = today ? spent / today : 0;
    const prevSameDay = today ? prev[Math.min(today, prev.length) - 1] : 0;
    return { cur, prev, today, spent, avg, projection: month === nowKey ? avg * cur.length : null, prevSameDay };
  }, [txs, month, prevKey]);

  const budgetRows = useMemo(() => {
    const spent = ownByCat;
    const names = [...new Set([...Object.keys(budgets), ...byCat.map(c => c.k).filter(k => k !== UNCAT)])];
    return names.map(k => ({ k, v: spent.get(k) || 0, b: budgets[k] || 0 }))
      .sort((a, b) => (b.b ? 1 : 0) - (a.b ? 1 : 0) || (b.b && a.b ? b.v / b.b - a.v / a.b : b.v - a.v));
  }, [budgets, byCat, ownByCat]);
  const budgetTotal = sum(budgetRows.filter(r => r.b), r => r.b);
  const budgetUsed = sum(budgetRows.filter(r => r.b), r => r.v);

  async function saveBudget(category: string, amount: number | null) {
    setBudgetFor(null);
    setError(null);
    const before = budgets;
    setBudgets(prev => { const next = { ...prev }; if (amount && amount > 0) next[category] = amount; else delete next[category]; return next; });
    try {
      const res = await fetch('/invoice/keuangan/budget', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ category, amount }) });
      if (!res.ok) throw new Error(String(res.status));
      const saved = (await res.json().catch(() => ({}))) as { budgets?: Record<string, number> };
      if (saved.budgets) setBudgets(saved.budgets);
    } catch {
      setBudgets(before);
      setError('Budget gagal disimpen. Coba lagi.');
    }
  }

  // List rows for the current mode.
  const needle = q.trim().toLowerCase();
  const rows: Row[] = useMemo(() => {
    let out: Row[];
    if (mode === 'keluar' && listKind === 'mybca') {
      out = monthTx
        .filter(t => !catFilter || (t.category || UNCAT) === catFilter)
        .map(t => ({ key: t.id, at: t.at, title: t.payee, sub: `${t.category || '+ kategori'} · ${timeLabel(t.at)} · ${t.type}${t.remarks ? ` · "${t.remarks}"` : ''}`, amount: t.amount, dir: 'out' as const, tx: t, color: t.category ? catColor(t.category) : '#6B6450' }));
    } else {
      const src: StRow[] = mode === 'masuk' ? stIn : stOut;
      out = src
        .filter(r => mode !== 'masuk' || !catFilter || r.party === catFilter)
        .map((r, i) => ({ key: `${r.at}-${i}`, at: r.at, title: r.party, sub: shortDesc(r.desc), amount: r.amount, dir: r.dir, color: r.dir === 'in' ? '#7DF9C6' : '#E8C77A' }));
    }
    return out.filter(r => !needle || `${r.title} ${r.sub}`.toLowerCase().includes(needle)).sort((a, b) => b.at - a.at);
    // catColor is derived from constants only
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, listKind, monthTx, stIn, stOut, catFilter, needle]);
  const days = useMemo(() => {
    const m = new Map<string, Row[]>();
    for (const r of rows) { const k = new Date(r.at + WIB).toISOString().slice(0, 10); m.set(k, [...(m.get(k) || []), r]); }
    return [...m.entries()];
  }, [rows]);

  async function saveCategory(t: Tx, value: string) {
    setEditing(null);
    const typed = value.trim().replace(/\s+/g, ' ');
    // Same rule as the bot: standard names in their fixed form, custom names as typed
    // ("Transfer ke Ortu"), reusing an existing category that only differs in casing.
    const category = (typed && categories.find(c => c.toLowerCase() === typed.toLowerCase())) || typed || null;
    if ((t.category || null) === category) return;
    setSaving(t.id);
    setError(null);
    try {
      const res = await fetch('/invoice/keuangan/category', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ txId: t.id, category }),
      });
      if (!res.ok) throw new Error(String(res.status));
      // Same rule as the bot: this row, plus older uncategorised rows to the same payee.
      // Same rule as the bot: this row, plus the same merchant elsewhere unless set by hand.
      const saved = (await res.json().catch(() => ({}))) as { category?: string | null };
      const c = saved.category === undefined ? category : saved.category;
      setTxs(prev => prev.map(x => (x.id === t.id ? { ...x, category: c ?? null, categorySource: category ? 'manual' : c ? 'rule' : null }
        : c && x.categorySource !== 'manual' && !(x.category && !x.categorySource) && payeeKey(x.payee) === payeeKey(t.payee) ? { ...x, category: c, categorySource: 'manual' } : x)));
    } catch {
      setError('Kategori gagal disimpen. Coba lagi.');
    } finally {
      setSaving(null);
    }
  }

  const idx = months.indexOf(month);
  const pickMode = (m: Mode) => { setMode(m); setCatFilter(null); if (m === 'masuk') setListKind('mutasi'); else setListKind('mybca'); };
  const pickFilter = (k: string, m: Mode) => {
    const off = catFilter === k && mode === m;
    setMode(m);
    setListKind(m === 'keluar' ? 'mybca' : 'mutasi');
    setCatFilter(off ? null : k);
    if (!off && !wide) goTab('transaksi', true);
  };
  const net = inSum == null ? null : inSum - outSum;
  const totalNote = mode === 'keluar'
    ? (stLive ? (emailOut > st!.summary.outSum ? `${monthTx.length} transaksi myBCA (email); mutasi live baru ${st!.summary.outCount} baris` : `${st!.summary.outCount} transaksi, mutasi myBCA live (sebagian bulan)`) : st ? `${st.summary.outCount} transaksi, angka resmi e-statement` : `${monthTx.length} transaksi myBCA. Gesek debit & ATM nunggu e-statement.`)
    : (inSum != null ? `${st!.summary.inCount} transaksi${stLive ? ', mutasi live' : ''}${billPaid ? ` · ${rp(billPaid)} dari tagihan Siggy` : ''}` : billPaid ? 'Dari tagihan Siggy yang udah dibayar' : 'Belum ada mutasi masuk bulan ini');

  return (
    <div className="fin-root">
      <style dangerouslySetInnerHTML={{ __html: FIN_CSS }} />
      <div className="mx-auto w-full max-w-[1120px]">
        {/* Top bar */}
        <header className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/siggy-girl-happy.png" alt="" style={{ WebkitTouchCallout: 'none' }} className="h-9 w-9 shrink-0 rounded-full bg-[#FFD60A] object-cover" />
            <div className="min-w-0 leading-tight">
              <p className="whitespace-nowrap text-[16px] font-bold tracking-tight">Siggy <span className="text-[#FFD60A]">Finance</span></p>
            </div>
          </div>
          <MonthSwitch months={months} month={month} idx={idx} setMonth={setMonth} />
        </header>

        {error && <p role="alert" className="mt-4 rounded-xl bg-red-500/10 px-3 py-2 text-sm text-red-300">{error}</p>}

        <div className="mt-5 grid grid-cols-1 gap-5 lg:mt-7 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:gap-6">
          {/* LEFT: balance, analytics, categories, Siggy bills */}
          <div className={`min-w-0 space-y-5 ${tab === 'transaksi' ? 'hidden' : ''}`}>
            {/* Hidden, not unmounted: a running sync keeps polling while another tab is open. */}
            <div hidden={tab !== 'ringkasan'}><HeroCard data={data} /></div>

            <section hidden={tab !== 'ringkasan'} className="fin-card p-4 sm:p-5" aria-label="Ringkasan bulan">
              <Segmented<Mode> value={mode} onChange={pickMode} options={[['keluar', 'Keluar'], ['masuk', 'Masuk']]} />
              <div className="mt-5 flex items-end justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-xs text-[#B8B19D]">{mode === 'keluar' ? 'Keluar' : 'Masuk'} {monthLabel(month, true)}</p>
                  <p className={`fin-num mt-1 text-[34px] font-semibold leading-none sm:text-[40px]`}>{total ? rp(total) : '-'}</p>
                  {delta != null && (
                    <p className="mt-2 inline-flex items-center gap-1 rounded-full bg-white/[0.06] px-2.5 py-1 text-[11px] font-semibold">
                      <span className={(mode === 'keluar' ? delta > 0 : delta < 0) ? 'text-[#FFB86B]' : 'text-[#7DF9C6]'}><Arrow up={delta > 0} /> {Math.abs(Math.round(delta * 100))}%</span>
                      <span className="font-normal text-[#B8B19D]">vs {monthLabel(prevKey)} ({rpShort(prevTotal)})</span>
                    </p>
                  )}
                </div>
                {net != null && (
                  <div className="shrink-0 text-right">
                    <p className="text-[11px] text-[#B8B19D]">Selisih</p>
                    <p className={`fin-num text-sm font-semibold ${net >= 0 ? 'text-[#7DF9C6]' : 'text-[#EEE9DA]'}`}>{net >= 0 ? '+' : '−'}{rpShort(Math.abs(net))}</p>
                  </div>
                )}
              </div>
              <p className="mt-2 text-xs leading-relaxed text-[#B8B19D]">{totalNote}</p>
              {mode === 'keluar' && friendsOut > 0 && (
                <p className="mt-1.5 text-xs leading-relaxed text-[#B8B19D]">
                  <span className="fin-num font-semibold text-[#EEE9DA]">{rp(emailOut - friendsOut)}</span> buat lu sendiri · <span className="fin-num font-semibold text-[#FFB86B]">{rp(friendsOut)}</span> talangin temen (tagihan Siggy)
                </p>
              )}
              <BarChart chart={chart} mode={mode} month={month} onPick={setMonth} />
            </section>

            {tab === 'ringkasan' && mode === 'keluar' && trend.today > 0 && (
              <section className="fin-card p-4 sm:p-5" aria-label="Tren harian">
                <div className="flex items-baseline justify-between gap-3">
                  <h2 className="text-[15px] font-semibold">Tren harian</h2>
                  <p className="flex items-center gap-3 text-[11px] text-[#B8B19D]">
                    <span className="flex items-center gap-1.5"><i className="inline-block h-[3px] w-3 rounded-full bg-[#FFD60A]" />{monthLabel(month)}</span>
                    <span className="flex items-center gap-1.5"><i className="inline-block h-[3px] w-3 rounded-full bg-[#6B6450]" />{monthLabel(prevKey)}</span>
                  </p>
                </div>
                <TrendChart cur={trend.cur} prev={trend.prev} today={trend.today} />
                <div className="mt-4 grid grid-cols-3 gap-2.5">
                  <Stat label="Per hari" value={rpShort(trend.avg)} />
                  {trend.projection != null
                    ? <Stat label="Proyeksi" value={rpShort(trend.projection)} />
                    : <Stat label="Total" value={rpShort(trend.spent)} />}
                  <Stat label={`${monthLabel(prevKey)} tgl ${Math.min(trend.today, trend.prev.length)}`} value={rpShort(trend.prevSameDay)}
                    note={trend.prevSameDay ? `${trend.spent >= trend.prevSameDay ? '+' : '−'}${rpShort(Math.abs(trend.spent - trend.prevSameDay))}` : undefined} />
                </div>
              </section>
            )}

            {tab === 'budget' && (
              <section className="fin-card p-4 sm:p-5" aria-label="Budget">
                <div className="flex items-baseline justify-between gap-3">
                  <h2 className="text-[15px] font-semibold">Budget bulanan</h2>
                  {budgetTotal > 0 && <p className="fin-num text-xs text-[#B8B19D]"><span className={budgetUsed > budgetTotal ? 'text-[#FF8A8A]' : 'text-white'}>{rp(budgetUsed)}</span> / {rp(budgetTotal)}</p>}
                </div>
                <p className="mt-0.5 text-xs text-[#8A836F]">{budgetTotal ? 'Dihitung dari bagian lu sendiri. Siggy DM kalau udah 80%.' : 'Kasih batas per kategori, dihitung dari bagian lu sendiri. Siggy DM kalau udah 80%.'}</p>
                {budgetRows.length === 0 ? <Empty>Belum ada kategori bulan ini.</Empty> : (
                  <ul className="mt-3 space-y-1">
                    {budgetRows.slice(0, 10).map(r => (
                      <li key={r.k}>
                        <BudgetRow name={r.k} spent={r.v} budget={r.b} color={catColor(r.k)} onClick={() => setBudgetFor(r.k)} />
                      </li>
                    ))}
                  </ul>
                )}
                <button onClick={() => setBudgetFor('')} className="fin-press mt-2 min-h-[44px] rounded-full px-1 text-xs font-semibold text-[#FFD60A]">+ Budget kategori lain</button>
              </section>
            )}

            {tab === 'budget' && (
              <section className="fin-card p-4 sm:p-5" aria-label="Per kategori">
                <div className="flex items-baseline justify-between gap-3">
                  <h2 className="text-[15px] font-semibold">Per kategori</h2>
                  <p className="text-[11px] text-[#8A836F]">Ketuk buat liat transaksinya</p>
                </div>
                {byCat.length === 0 ? <Empty>Belum ada transaksi bulan ini.</Empty> : (
                  <>
                    <Donut parts={ownCats.filter(c => c.own > 0).map(c => ({ label: c.k, value: c.own, color: catColor(c.k) }))} total={emailOut - friendsOut} note={friendsOut > 0 ? `di luar ${rp(friendsOut)} talangin temen` : undefined} />
                    <div className="mt-4 grid grid-cols-2 gap-2.5">
                      {ownCats.map(c => (
                        <CategoryTile key={c.k} name={c.k} count={c.n} value={c.v} own={c.own} color={catColor(c.k)} budget={budgets[c.k]} active={mode === 'keluar' && catFilter === c.k} onClick={() => pickFilter(c.k, 'keluar')} />
                      ))}
                    </div>
                  </>
                )}
              </section>
            )}

            {tab === 'ringkasan' && mode === 'masuk' && (
              <section className="fin-card p-4 sm:p-5" aria-label="Masuk dari">
                <div className="flex items-baseline justify-between gap-3">
                  <h2 className="text-[15px] font-semibold">Masuk dari</h2>
                  <p className="text-[11px] text-[#8A836F]">{stLive ? 'Mutasi myBCA live' : st ? 'E-statement' : 'Tagihan Siggy'}</p>
                </div>
                {inBy.length === 0 ? <Empty>Belum ada uang masuk yang keliatan. Tekan Sync BCA, atau kirim PDF e-statement ke DM Siggy.</Empty> : (
                  <div className="mt-4 grid grid-cols-2 gap-2.5">
                    {inBy.slice(0, 8).map(c => (
                      <CategoryTile key={c.k} name={c.k} count={c.n} value={c.v} color="#7DF9C6" active={catFilter === c.k} onClick={() => pickFilter(c.k, 'masuk')} />
                    ))}
                  </div>
                )}
              </section>
            )}

            {tab === 'tagihan' && (
              <section className="fin-card p-4 sm:p-5" aria-label="Tagihan Siggy">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <h2 className="text-[15px] font-semibold">Tagihan Siggy</h2>
                  <p className="fin-num text-xs text-[#B8B19D]">
                    <span className="text-[#7DF9C6]">{rp(billPaid)}</span> dibayar{billUnpaid > 0 && <> · <span className="text-[#FFB86B]">{rp(billUnpaid)}</span> belum</>}
                  </p>
                </div>
                <p className="mt-0.5 text-xs text-[#8A836F]">Patungan yang lu talangin. Bagian lu sendiri gak diitung.</p>
                {monthBills.length === 0 && <Empty>Gak ada tagihan Siggy di {monthLabel(month, true)}.</Empty>}
                <ul className="mt-2">
                  {monthBills.map(b => {
                    const paid = sum(b.people.filter(p => p.paid), p => p.amount);
                    const all = sum(b.people, p => p.amount);
                    const owing = b.people.filter(p => !p.paid);
                    return (
                      <li key={b.id} className="flex min-h-[56px] items-center gap-3 py-2">
                        <Avatar name={b.title} color={owing.length ? '#FFB86B' : '#7DF9C6'} />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-medium">{b.title}</p>
                          <p className="truncate text-xs text-[#B8B19D]">{dayLabel(b.at)} · {owing.length ? <span className="text-[#FFB86B]">belum: {owing.map(p => p.name).join(', ')}</span> : `${b.people.length} orang, lunas`}</p>
                        </div>
                        <p className="fin-num shrink-0 text-right text-sm">
                          <span className="font-semibold text-[#7DF9C6]">+{rp(paid)}</span>
                          {owing.length > 0 && <span className="block text-[11px] text-[#8A836F]">dari {rp(all)}</span>}
                        </p>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
          </div>

          {/* RIGHT: transactions */}
          <section className={`fin-card min-w-0 p-4 sm:p-5 ${tab === 'transaksi' ? '' : 'hidden'} lg:sticky lg:top-6 lg:flex lg:max-h-[calc(100dvh-7rem)] lg:flex-col`}>
            <div className="flex items-center justify-between gap-3">
              <h2 className="flex items-center gap-2 text-[15px] font-semibold">Transaksi<span className="grid h-5 min-w-5 place-items-center rounded-full bg-[#FFD60A] px-1.5 text-[11px] font-bold text-[#17150D]">{rows.length}</span></h2>
              {mode === 'keluar' ? (
                <Segmented<'mybca' | 'mutasi'> small value={listKind} onChange={setListKind} options={[['mybca', `myBCA ${monthTx.length}`], ['mutasi', `Mutasi ${stOut.length}`]]} />
              ) : <span className="text-xs text-[#8A836F]">{stIn.length} masuk</span>}
            </div>
            <div className="mt-3 lg:hidden"><Segmented<Mode> value={mode} onChange={pickMode} options={[['keluar', 'Keluar'], ['masuk', 'Masuk']]} /></div>
            <div className="mt-3 flex items-center gap-2">
              <input value={q} onChange={e => setQ(e.target.value)} placeholder="Cari nama, kategori, keterangan" type="search" aria-label="Cari transaksi" enterKeyHint="search" autoCorrect="off" autoCapitalize="none"
                className="min-h-[44px] w-full min-w-0 appearance-none rounded-[16px] border border-white/[0.06] bg-white/[0.07] px-4 text-base outline-none placeholder:text-[#8A836F] focus:border-[#FFD60A]/60 [&::-webkit-search-cancel-button]:hidden" />
              {catFilter && (
                <button onClick={() => setCatFilter(null)} className="fin-press min-h-[44px] max-w-[45%] shrink-0 truncate rounded-[16px] bg-[#FFD60A] px-3 text-xs font-semibold text-[#141000]">
                  <span className="inline-flex items-center gap-1">{catFilter} <XIcon /></span>
                </button>
              )}
            </div>

            <div className="fin-scroll mt-2 lg:-mr-2 lg:min-h-0 lg:flex-1 lg:overflow-y-auto lg:pr-2">
              {days.length === 0 ? (
                <Empty>
                  {mode === 'keluar' && listKind === 'mybca' ? 'Gak ada transaksi yang cocok.'
                    : st ? 'Gak ada baris yang cocok.'
                      : `Mutasi lengkap (uang masuk, gesek debit, ATM) muncul setelah Sync BCA jalan, atau setelah PDF e-statement ${monthLabel(month, true)} dikirim ke DM Siggy.`}
                </Empty>
              ) : days.map(([day, list]) => (
                <div key={day}>
                  <div className="sticky top-[env(safe-area-inset-top)] z-10 -mx-1 flex items-baseline justify-between bg-[#0B0A07]/92 px-1 pb-1.5 pt-3 backdrop-blur [-webkit-backdrop-filter:blur(12px)] lg:top-0">
                    <p className="text-xs font-semibold text-[#B8B19D]">{weekdayLabel(list[0].at)}</p>
                    <p className="fin-num text-xs text-[#8A836F]">{mode === 'masuk' ? '+' : '−'}{rp(sum(list, r => r.amount))}</p>
                  </div>
                  <ul>
                    {list.map(r => {
                      const content = (
                        <>
                          <Avatar name={r.title} color={r.color} />
                          <div className="min-w-0 flex-1 text-left">
                            <p className="truncate text-[15px] font-medium">{r.title}</p>
                            <p className="truncate text-xs text-[#B8B19D]">
                              {r.tx ? (
                                <>
                                  <span style={r.tx.category ? { color: catColor(r.tx.category) } : undefined} className={r.tx.category ? 'font-medium' : 'text-[#8A836F]'}>
                                    {saving === r.key ? 'nyimpen…' : r.tx.category || '+ kategori'}
                                  </span>
                                  {r.tx.friends?.friends ? <span className="text-[#FFB86B]">{' · '}talangin {rpShort(r.tx.friends.friends)}</span> : null}
                                  {' · '}{timeLabel(r.at)} · {r.tx.type}{r.tx.remarks ? ` · "${r.tx.remarks}"` : ''}
                                </>
                              ) : r.sub || (r.dir === 'in' ? 'masuk' : 'keluar')}
                            </p>
                          </div>
                          <p className={`fin-num shrink-0 text-right text-[15px] font-semibold ${r.dir === 'in' ? 'text-[#7DF9C6]' : ''}`}>{r.dir === 'in' ? '+' : '−'}{rp(r.amount)}</p>
                        </>
                      );
                      return (
                        <li key={r.key}>
                          {r.tx ? (
                            <button onClick={() => setEditing(r.tx!)} aria-label={`Ubah kategori ${r.title}`}
                              className="fin-press mb-2 flex min-h-[64px] w-full items-center gap-3 rounded-[16px] bg-white/[0.07] px-3 py-2.5 hover:bg-white/[0.11]">
                              {content}
                            </button>
                          ) : <div className="mb-2 flex min-h-[64px] items-center gap-3 rounded-[16px] bg-white/[0.07] px-3 py-2.5">{content}</div>}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>
          </section>
        </div>

        <p className="mt-10 text-center text-[11px] leading-relaxed text-[#8A836F]">
          myBCA dari email BCA, sinkron tiap 2 menit (terakhir {data.lastSyncMs ? `${dayLabel(data.lastSyncMs)} ${timeLabel(data.lastSyncMs)} WIB` : '-'}).
          <br />Masuk & mutasi lengkap dari Sync BCA, atau e-statement (dicocokin ke ringkasan BCA) kalau udah ada.
          <br />Ikon: <a href="https://www.flaticon.com/uicons" target="_blank" rel="noreferrer" className="underline underline-offset-2">UIcons by Flaticon</a>
        </p>
      </div>

      <TabBar tabs={tabs} value={tab} onChange={goTab} />

      {budgetFor != null && (
        <BudgetSheet category={budgetFor} options={categories} current={budgetFor ? budgets[budgetFor] : undefined} spent={budgetFor ? (ownByCat.get(budgetFor) ?? 0) : 0}
          color={catColor} onCancel={() => setBudgetFor(null)} onSave={saveBudget} />
      )}

      {editing && (
        <CategorySheet tx={editing} options={categories} color={catColor} onCancel={() => setEditing(null)} onSave={v => saveCategory(editing, v)} />
      )}
    </div>
  );
}

// ============ Hero balance card ============

const SYNC_STATUS: Record<string, string> = { ok: 'berhasil', login_required: 'myBCA belum login', error: 'gagal' };

function HeroCard({ data }: { data: FinanceData }) {
  const router = useRouter();
  const est = data.estimate;
  const live = est?.source === 'live';
  // null = not read yet: keep the number masked until we know, so a "hide"
  // preference never flashes the balance on open.
  const [hidden, setHidden] = useState<boolean | null>(null);
  const [showCalc, setShowCalc] = useState(false);
  const [state, setState] = useState<'idle' | 'busy' | 'sent' | 'fail' | 'lost'>('idle');
  useEffect(() => { try { setHidden(localStorage.getItem(HIDE_KEY) === '1'); } catch { setHidden(false); } }, []);
  const toggle = () => {
    const next = !hidden;
    setHidden(next);
    try { localStorage.setItem(HIDE_KEY, next ? '1' : '0'); } catch { /* private mode */ }
  };
  const last = data.lastLiveSync;
  // After "Sync BCA": re-read the page every 3 s until the outcome of this click shows up.
  // A request waits up to 3 minutes for the agent, then the login takes a while.
  const askedAt = useRef<number | null>(null);
  const poll = useRef<{ timer?: ReturnType<typeof setInterval>; stop?: ReturnType<typeof setTimeout> }>({});
  const stopPolling = () => {
    clearInterval(poll.current.timer);
    clearTimeout(poll.current.stop);
    poll.current = {};
  };
  useEffect(() => stopPolling, []);
  useEffect(() => {
    if (askedAt.current !== null && syncAnswered(askedAt.current, data.liveSync, data.lastLiveSync)) {
      askedAt.current = null; // also when it comes in after "gak ada kabar"
      stopPolling();
      setState('idle');
    }
  }, [data]);
  async function sync() {
    setState('busy');
    try {
      const res = await fetch('/invoice/keuangan/sync', { method: 'POST' });
      if (!res.ok) throw new Error(String(res.status));
      const { requestedAt } = await res.json();
      setState('sent');
      stopPolling();
      askedAt.current = Number(requestedAt) || 0;
      poll.current.timer = setInterval(() => router.refresh(), 3_000);
      poll.current.stop = setTimeout(() => { stopPolling(); router.refresh(); setState('lost'); }, 6 * 60_000);
    } catch {
      setState('fail');
    }
  }
  const agent = data.liveSync;
  const masked = hidden !== false;
  // Syncs only run when asked for, so a failed one is the answer to a click: always show it.
  const failed = !!last && last.status !== 'ok';
  const lastTxt = !last ? 'belum pernah sync'
    : `${dayLabel(last.at)} ${timeLabel(last.at)} · ${SYNC_STATUS[last.status] || last.status}${failed && last.okAt ? `, terakhir berhasil ${dayLabel(last.okAt)} ${timeLabel(last.okAt)}` : ''}`;

  return (
    <div>
      <div className="flex items-stretch gap-2.5">
      <section className="fin-aurora min-w-0 flex-1" aria-label="Saldo">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/keuangan/siggy-btc-half.webp" alt="" width={600} height={491} className="fin-siggy-bg" />
        <span className="fin-siggy-veil" aria-hidden />
        <div className="relative flex min-h-[272px] flex-col p-5 sm:p-6">
        <div className="flex items-center gap-2">
          <span className="text-[15px] font-bold tracking-tight">BCA</span>
          <span className="rounded-full bg-[#141000]/10 px-2.5 py-1 text-[11px] font-semibold">{est ? (live ? 'Asli myBCA' : 'Perkiraan') : 'Belum ada data'}</span>
        </div>
        <div className="mt-auto pt-16">
        <p className="text-[13px] font-medium text-[#141000]/80">{live ? 'Saldo sekarang' : 'Saldo sekarang, perkiraan paling nggak'}</p>
        <p className="fin-num mt-1 min-h-[44px] whitespace-nowrap text-[clamp(28px,9.5vw,38px)] font-semibold leading-[1.1] sm:text-[44px]" aria-live="polite">
          {est ? (masked ? 'Rp ••••••' : rp(est.estimate)) : '-'}
        </p>
        <div className="mt-4 flex items-end justify-between gap-3">
          <div className="min-w-0 text-xs font-medium leading-snug text-[#141000]/85">
            {failed && live && est?.liveAt ? (
              // The balance keeps counting without a sync, so a refused one is no alarm.
              <>
                <p className="font-semibold">Dihitung dari saldo bank {dayLabel(est.liveAt)} {timeLabel(est.liveAt)} dan transaksi sesudahnya</p>
                <p>Sync {timeLabel(last.at)} gagal. {last.problem}</p>
              </>
            ) : (
              <>
                <p className={failed ? 'font-semibold text-[#8A1C00]' : ''}>Sync {lastTxt}</p>
                {failed && last.problem && <p>{last.problem}</p>}
              </>
            )}
            <p>
              {state === 'sent' ? (agent?.agentOnline === false && agent.pending ? 'Agent lagi gak nyambung, ditungguin 3 menit' : 'Diminta, halaman ke-refresh sendiri')
                : state === 'lost' ? <span className="font-semibold text-[#8A1C00]">Gak ada kabar dari agent, coba lagi nanti</span>
                : state === 'fail' ? <span className="font-semibold text-[#8A1C00]">Gagal minta sync, coba lagi</span>
                  : agent?.agentOnline ? 'Agent nyambung' : agent?.lastPollMs ? `Agent terakhir ${dayLabel(agent.lastPollMs)} ${timeLabel(agent.lastPollMs)}` : 'Agent belum nyambung'}
            </p>
          </div>
          <button onClick={toggle} aria-label={masked ? 'Tampilkan saldo' : 'Sembunyikan saldo'} aria-pressed={masked}
            className="fin-press grid h-11 w-11 shrink-0 place-items-center rounded-full bg-[#141000]/10 hover:bg-[#141000]/15">
            <EyeIcon off={masked} />
          </button>
        </div>
        </div>
        </div>
      </section>
      <button onClick={sync} disabled={state === 'busy' || state === 'sent'} aria-label="Sync BCA"
        className="fin-side fin-press flex w-[52px] shrink-0 flex-col items-center justify-center gap-3 py-4 text-sm font-semibold text-white disabled:border-[#FFD60A]/40">
        <span className="v whitespace-nowrap">{state === 'busy' ? 'Minta…' : state === 'sent' ? 'Diminta' : 'Sync BCA'}</span>
        <span className="grid h-7 w-7 place-items-center rounded-full border-2 border-[#FFD60A] text-[#FFD60A]"><SyncIcon spin={state === 'busy' || state === 'sent'} /></span>
      </button>
      </div>

      {est && (
        <div className="mt-2 px-1">
          <button onClick={() => setShowCalc(v => !v)} className="fin-press min-h-[44px] text-xs font-semibold text-[#B8B19D] hover:text-[#EEE9DA]" aria-expanded={showCalc}>
            <span className="inline-flex items-center gap-1">{showCalc ? 'Tutup hitungan' : 'Hitungannya'} <Chevron dir={showCalc ? 'up' : 'down'} size={12} /></span>
          </button>
          {showCalc && (
            <dl className="fin-card mt-1 space-y-2 p-4 text-sm">
              {live ? (
                <>
                  <EstRow label={`Saldo myBCA waktu sync ${dayLabel(est.liveAt!)} ${timeLabel(est.liveAt!)} WIB`} value={masked ? '••••' : rp(est.liveBalance!)} />
                  {!!est.notifIn && <EstRow label="Masuk sesudahnya (dari notif iPhone)" value={`+${rp(est.notifIn)}`} tone="in" />}
                  {est.out > 0 && <EstRow label={`Keluar myBCA sesudahnya (${est.outCount} transaksi)`} value={`−${rp(est.out)}`} />}
                </>
              ) : (
                <>
                  <EstRow label={`Saldo akhir ${monthLabel(est.asOf!, true)} (e-statement)`} value={masked ? '••••' : rp(est.closing ?? 0)} />
                  {est.incomes.map(x => x.total > 0 ? (
                    <EstRow key={x.payer} label={`Gaji ${x.months.map(k => monthLabel(k, true)).join(', ')} dari ${x.payer} (dianggap udah masuk)`} value={`+${rp(x.total)}`} tone="in" />
                  ) : (
                    <EstRow key={x.payer} label={`Gaji dari ${x.payer}, ${rp(x.amount)} tiap bulan (belum jatuh tempo)`} value="-" />
                  ))}
                  {est.siggyIn > 0 && <EstRow label="Tagihan Siggy yang udah dibayar" value={`+${rp(est.siggyIn)}`} tone="in" />}
                  <EstRow label={`Keluar myBCA (${est.outCount} transaksi)`} value={`−${rp(est.out)}`} />
                  <p className="pt-1 text-xs leading-relaxed text-[#8A836F]">
                    Transfer masuk lain belum keliatan, jadi saldo asli biasanya lebih gede. Angka pastinya muncul setelah Sync BCA jalan.
                  </p>
                </>
              )}
            </dl>
          )}
        </div>
      )}
    </div>
  );
}

// ============ Pieces ============

function MonthSwitch({ months, month, idx, setMonth }: { months: string[]; month: string; idx: number; setMonth: (k: string) => void }) {
  // Phone header is tight: "Des '26" there, "Desember 2026" from 640px up.
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 640px)');
    const on = () => setWide(mq.matches);
    on(); mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return (
    <div className="flex shrink-0 items-center rounded-full border border-white/[0.07] bg-[#15130C] p-0.5">
      <button aria-label="Bulan sebelumnya" disabled={idx <= 0} onClick={() => setMonth(months[idx - 1])} className="fin-press grid h-11 w-11 place-items-center rounded-full hover:bg-white/10 disabled:opacity-25"><Chevron dir="left" size={18} /></button>
      <label className="relative">
        <span className="sr-only">Pilih bulan</span>
        <select value={month} onChange={e => setMonth(e.target.value)} className="h-11 appearance-none bg-transparent px-1 text-center text-base font-semibold outline-none sm:max-w-none sm:px-2">
          {months.slice().reverse().map(k => <option key={k} value={k} className="bg-[#15130C]">{monthLabel(k, wide)}</option>)}
        </select>
      </label>
      <button aria-label="Bulan berikutnya" disabled={idx >= months.length - 1} onClick={() => setMonth(months[idx + 1])} className="fin-press grid h-11 w-11 place-items-center rounded-full hover:bg-white/10 disabled:opacity-25"><Chevron dir="right" size={18} /></button>
    </div>
  );
}

// iOS-style floating tab bar: line icon at rest, solid icon and yellow for the open tab.
function TabBar({ tabs, value, onChange }: { tabs: [Tab, string][]; value: Tab; onChange: (t: Tab) => void }) {
  const vars = { '--n': tabs.length, '--i': tabs.findIndex(([t]) => t === value) } as React.CSSProperties;
  return (
    <nav className="fin-tabbar" aria-label="Navigasi utama">
      <div className="fin-tabbar-row" style={vars}>
        <span className="fin-tabbar-pill" aria-hidden />
        {tabs.map(([t, label]) => {
          const on = t === value;
          return (
            <button key={t} onClick={() => onChange(t)} aria-current={on ? 'page' : undefined}
              className={`fin-tab fin-press relative flex min-h-[52px] flex-col items-center justify-center gap-1 rounded-full ${on ? 'text-[#FFD60A]' : 'text-[#CFC8B4] hover:text-[#FBF8EE]'}`}>
              <svg viewBox="0 0 24 24" width="21" height="21" fill="currentColor" aria-hidden><path d={TAB_ICONS[t][on ? 'solid' : 'line']} /></svg>
              <span className="text-[11px] font-semibold leading-none">{label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}

function Segmented<T extends string>({ value, onChange, options, small }: { value: T; onChange: (v: T) => void; options: [T, string][]; small?: boolean }) {
  return (
    <div role="tablist" className={`flex rounded-full border border-white/[0.06] bg-white/[0.07] p-1 ${small ? '' : 'w-full'}`}>
      {options.map(([v, label]) => (
        <button key={v} role="tab" aria-selected={value === v} onClick={() => onChange(v)}
          className={`fin-press flex-1 whitespace-nowrap rounded-full font-semibold ${small ? 'min-h-[44px] px-3 text-xs' : 'min-h-[42px] px-4 text-sm'} ${value === v ? 'bg-[#FBF8EE] text-[#141000]' : 'text-[#B8B19D] hover:text-[#EEE9DA]'}`}>
          {label}
        </button>
      ))}
    </div>
  );
}

function BarChart({ chart, mode, month, onPick }: { chart: { k: string; in: number; out: number; full: boolean }[]; mode: Mode; month: string; onPick: (k: string) => void }) {
  const [hover, setHover] = useState<string | null>(null);
  const val = (c: { in: number; out: number }) => (mode === 'keluar' ? c.out : c.in);
  const max = Math.max(1, ...chart.map(val));
  const tipKey = hover ?? month;
  return (
    <div className="mt-5">
      <div className="flex h-40 items-end gap-1.5 sm:gap-2" onMouseLeave={() => setHover(null)}>
        {chart.map(c => {
          const on = c.k === month;
          const v = val(c);
          const h = v ? Math.max(6, (v / max) * 100) : 0;
          return (
            <button key={c.k} onClick={() => onPick(c.k)} onMouseEnter={() => setHover(c.k)} onFocus={() => setHover(c.k)} onBlur={() => setHover(null)}
              aria-label={`${monthLabel(c.k, true)}: ${mode} ${rp(v)}`} aria-pressed={on}
              className="group relative flex h-full min-w-0 flex-1 flex-col justify-end">
              {tipKey === c.k && v > 0 && (
                <span className="fin-num pointer-events-none absolute left-1/2 z-10 -translate-x-1/2 whitespace-nowrap rounded-lg bg-[#FBF8EE] px-2 py-1 text-[11px] font-semibold text-[#141000] shadow-[0_2px_8px_rgba(0,0,0,.35)]"
                  style={{ bottom: `calc(${h}% + 6px)` }}>
                  {rpShort(v)}
                </span>
              )}
              <span className={`block w-full rounded-b-[2px] rounded-t-[6px] transition-[height,opacity] duration-300 ease-[cubic-bezier(.23,1,.32,1)] ${on ? '' : c.full ? 'bg-white/[0.14] group-hover:bg-white/[0.2]' : 'bg-white/[0.09] group-hover:bg-white/[0.15]'}`}
                style={{ height: v ? `${h}%` : '2px', background: on ? (mode === 'keluar' ? '#FFD60A' : '#7DF9C6') : v ? undefined : 'rgba(255,255,255,.06)' }} />
            </button>
          );
        })}
      </div>
      <div className="mt-2 flex gap-1.5 sm:gap-2">
        {chart.map(c => (
          <span key={c.k} className={`min-w-0 flex-1 truncate text-center text-[11px] ${c.k === month ? 'font-semibold text-white' : 'text-[#8A836F]'}`}>{MONTHS[Number(c.k.slice(5, 7)) - 1]}</span>
        ))}
      </div>
      {chart.some(c => !c.full) && <p className="mt-3 text-[11px] text-[#8A836F]">Bulan tanpa e-statement pakai mutasi live/email, angkanya bisa belum lengkap.</p>}
    </div>
  );
}

function Donut({ parts, total, note }: { parts: { label: string; value: number; color: string }[]; total: number; note?: string }) {
  const R = 52;
  const C = 2 * Math.PI * R;
  const gap = parts.length > 1 ? 2 : 0;
  let acc = 0;
  return (
    <div className="mt-4 flex items-center gap-5">
      <svg viewBox="0 0 140 140" className="h-[124px] w-[124px] shrink-0 -rotate-90" role="img" aria-label="Komposisi pengeluaran per kategori">
        <circle cx="70" cy="70" r={R} fill="none" stroke="rgba(255,230,150,.12)" strokeWidth="16" />
        {parts.map(p => {
          const len = total ? (p.value / total) * C : 0;
          const seg = (
            <circle key={p.label} cx="70" cy="70" r={R} fill="none" stroke={p.color} strokeWidth="16" strokeLinecap="butt"
              strokeDasharray={`${Math.max(0.01, len - gap)} ${C}`} strokeDashoffset={-acc} />
          );
          acc += len;
          return seg;
        })}
      </svg>
      <div className="min-w-0">
        <p className="text-[11px] text-[#B8B19D]">{note ? 'Pengeluaran lu sendiri' : 'Total myBCA'}</p>
        <p className="fin-num text-xl font-semibold">{rp(total)}</p>
        {note && <p className="fin-num text-[11px] text-[#FFB86B]">{note}</p>}
        <ul className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
          {parts.slice(0, 6).map(p => (
            <li key={p.label} className="flex min-w-0 items-center gap-1.5 text-[11px] text-[#B8B19D]">
              <i className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: p.color }} />
              <span className="max-w-[7rem] truncate">{p.label}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function CategoryTile({ name, count, value, own, color, budget, active, onClick }: { name: string; count: number; value: number; own?: number; color: string; budget?: number; active: boolean; onClick: () => void }) {
  const mine = own ?? value;
  return (
    <button onClick={onClick} aria-pressed={active}
      className={`fin-tile fin-press min-h-[92px] min-w-0 p-3.5 text-left ${active ? '!border-[#FFD60A] bg-[#2B2610]' : 'hover:bg-[#1F1C12]'}`}>
      <div className="flex items-center gap-1.5">
        <i className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: color }} />
        <span className={`truncate text-xs ${name === UNCAT ? 'text-[#8A836F]' : 'text-[#D9D3C1]'}`}>{name}</span>
      </div>
      <p className="fin-num mt-2 truncate text-lg font-semibold">{rp(mine)}</p>
      {mine < value && <p className="fin-num truncate text-[11px] text-[#FFB86B]">+ {rp(value - mine)} talangan</p>}
      <p className="text-[11px] text-[#8A836F]">{count} transaksi{budget ? ` · ${Math.round((mine / budget) * 100)}% budget` : ''}</p>
      {budget ? <Meter value={mine} max={budget} color={color} className="mt-2" /> : null}
    </button>
  );
}

function CategorySheet({ tx, options, color, onCancel, onSave }: { tx: Tx; options: string[]; color: (c: string) => string; onCancel: () => void; onSave: (v: string) => void }) {
  const [v, setV] = useState(tx.category || '');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onCancel(); };
    window.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', onKey); document.body.style.overflow = prev; };
  }, [onCancel]);
  const shown = options.filter(o => !v.trim() || o.includes(v.trim().toLowerCase())).slice(0, 18);
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center overscroll-none bg-black/70 backdrop-blur-sm sm:items-center sm:p-6" onClick={onCancel} role="dialog" aria-modal="true" aria-label="Ubah kategori">
      <div className="fin-sheet max-h-[calc(100dvh-env(safe-area-inset-top)-12px)] w-full max-w-md overflow-y-auto overscroll-contain rounded-t-[24px] border border-white/[0.08] bg-[#17150D] p-5 sm:rounded-[24px]"
        style={{ paddingBottom: 'calc(env(safe-area-inset-bottom) + 20px)' }} onClick={e => e.stopPropagation()}>
        <p className="text-xs text-[#B8B19D]">{dayLabel(tx.at)} {timeLabel(tx.at)} · {tx.type}</p>
        <div className="mt-1 flex items-baseline justify-between gap-3">
          <p className="min-w-0 truncate text-lg font-semibold">{tx.payee}</p>
          <p className="fin-num shrink-0 text-lg font-semibold">−{rp(tx.amount)}</p>
        </div>
        <form className="mt-4" onSubmit={e => { e.preventDefault(); onSave(v); }}>
          <label className="text-xs font-medium text-[#B8B19D]" htmlFor="fin-cat">Kategori</label>
          <input id="fin-cat" ref={input} value={v} onChange={e => setV(e.target.value)} maxLength={40} placeholder="mis. makan, transport" autoComplete="off" enterKeyHint="done" autoCapitalize="none" autoCorrect="off"
            className="mt-1.5 min-h-[48px] w-full rounded-[16px] border border-white/[0.08] bg-white/[0.07] px-4 text-base outline-none focus:border-[#FFD60A]/70" />
          {shown.length > 0 && (
            <div className="mt-3 flex max-h-40 flex-wrap gap-2 overflow-y-auto">
              {shown.map(o => (
                <button type="button" key={o} onClick={() => onSave(o)}
                  className={`fin-press min-h-[44px] rounded-full border px-3.5 text-sm ${o === tx.category ? 'border-[#FFD60A] text-white' : 'border-white/[0.08] text-[#D9D3C1]'}`}
                  style={{ background: `${color(o)}1F` }}>
                  <i className="mr-1.5 inline-block h-2 w-2 rounded-full align-middle" style={{ background: color(o) }} />{o}
                </button>
              ))}
            </div>
          )}
          {tx.friends?.friends ? (
            <p className="mt-3 rounded-xl bg-[#FFB86B]/10 px-3 py-2 text-xs leading-relaxed text-[#FFD3A1]">
              Talangin temen {rp(tx.friends.friends)} ({tx.friends.bills.map(b => b.title).join(', ')}), bagian lu {rp(tx.amount - tx.friends.friends)}.
            </p>
          ) : null}
          <p className="mt-3 text-[11px] leading-relaxed text-[#8A836F]">Transaksi lain ke {tx.payee} yang belum ada kategorinya ikut pindah.</p>
          <div className="mt-4 grid grid-cols-[1fr_1fr_1.4fr] gap-2">
            <button type="button" onClick={onCancel} className="fin-press min-h-[50px] rounded-2xl bg-white/[0.1] text-sm font-semibold">Batal</button>
            <button type="button" onClick={() => onSave('')} disabled={!tx.category} className="fin-press min-h-[50px] rounded-2xl bg-white/[0.1] text-sm font-semibold text-[#D9D3C1] disabled:opacity-40">Kosongin</button>
            <button type="submit" className="fin-press min-h-[50px] rounded-[16px] bg-[#FBF8EE] text-sm font-semibold text-[#141000]">Simpan</button>
          </div>
        </form>
      </div>
    </div>
  );
}

function Meter({ value, max, color, className = '' }: { value: number; max: number; color: string; className?: string }) {
  const pct = max ? value / max : 0;
  const over = pct > 1;
  return (
    <div className={`h-1.5 w-full overflow-hidden rounded-full bg-white/[0.07] ${className}`} role="meter" aria-valuemin={0} aria-valuemax={max} aria-valuenow={value}>
      <div className="h-full rounded-full" style={{ width: `${Math.min(100, pct * 100)}%`, background: over ? '#FF8A8A' : pct >= 0.8 ? '#FFB86B' : color }} />
    </div>
  );
}

function BudgetRow({ name, spent, budget, color, onClick }: { name: string; spent: number; budget: number; color: string; onClick: () => void }) {
  const left = budget - spent;
  return (
    <button onClick={onClick} aria-label={`Atur budget ${name}`} className="fin-press -mx-2 w-[calc(100%+1rem)] rounded-2xl px-2 py-2.5 text-left hover:bg-white/[0.03]">
      <div className="flex items-baseline justify-between gap-3">
        <span className="flex min-w-0 items-center gap-2 text-sm">
          <i className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: color }} />
          <span className="truncate">{name}</span>
        </span>
        <span className="fin-num shrink-0 text-xs text-[#B8B19D]">
          {budget ? (
            <>
              <span className={left < 0 ? 'font-semibold text-[#FF8A8A]' : 'text-[#EEE9DA]'}>{rpShort(spent)}</span> / {rpShort(budget)}
              <span className={`ml-2 ${left < 0 ? 'text-[#FF8A8A]' : 'text-[#8A836F]'}`}>{left < 0 ? `lewat ${rpShort(-left)}` : `sisa ${rpShort(left)}`}</span>
            </>
          ) : <><span className="text-[#EEE9DA]">{rpShort(spent)}</span><span className="ml-2 text-[#FFD60A]">+ budget</span></>}
        </span>
      </div>
      {budget ? <Meter value={spent} max={budget} color={color} className="mt-2" /> : null}
    </button>
  );
}

function Stat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="fin-tile min-w-0 p-3">
      <p className="truncate text-[11px] text-[#B8B19D]">{label}</p>
      <p className="fin-num mt-1 truncate text-base font-semibold">{value}</p>
      {note && <p className="fin-num truncate text-[11px] text-[#8A836F]">{note}</p>}
    </div>
  );
}

function TrendChart({ cur, prev, today }: { cur: number[]; prev: number[]; today: number }) {
  const W = 320, H = 120, P = 4;
  const days = Math.max(cur.length, prev.length);
  const max = Math.max(1, ...cur.slice(0, today), ...prev);
  const x = (i: number) => P + (i / Math.max(1, days - 1)) * (W - 2 * P);
  const y = (v: number) => H - P - (v / max) * (H - 2 * P);
  const path = (vals: number[]) => vals.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const shown = cur.slice(0, today);
  const last = shown.length - 1;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="mt-4 h-32 w-full" preserveAspectRatio="none" role="img" aria-label="Pengeluaran kumulatif per hari, bulan ini dibanding bulan lalu">
      <defs>
      </defs>
      {[0.25, 0.5, 0.75].map(f => <line key={f} x1={P} x2={W - P} y1={y(max * f)} y2={y(max * f)} stroke="rgba(255,255,255,.05)" vectorEffect="non-scaling-stroke" />)}
      <path d={path(prev)} fill="none" stroke="#6B6450" strokeWidth="1.5" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
      {last >= 0 && <path d={`${path(shown)} L${x(last).toFixed(1)},${H - P} L${x(0).toFixed(1)},${H - P} Z`} fill="#FFD60A" fillOpacity=".10" />}
      <path d={path(shown)} fill="none" stroke="#FFD60A" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function BudgetSheet({ category, options, current, spent, color, onCancel, onSave }: { category: string; options: string[]; current?: number; spent: number; color: (c: string) => string; onCancel: () => void; onSave: (c: string, amount: number | null) => void }) {
  const [c, setC] = useState(category);
  const [v, setV] = useState(current ? String(current) : '');
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onCancel(); };
    window.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', onKey); document.body.style.overflow = prev; };
  }, [onCancel]);
  const amount = Number(v.replace(/\D/g, '')) || 0;
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center overscroll-none bg-black/70 backdrop-blur-sm sm:items-center sm:p-6" onClick={onCancel} role="dialog" aria-modal="true" aria-label="Atur budget">
      <div className="fin-sheet max-h-[calc(100dvh-env(safe-area-inset-top)-12px)] w-full max-w-md overflow-y-auto overscroll-contain rounded-t-[24px] border border-white/[0.08] bg-[#17150D] p-5 sm:rounded-[24px]"
        style={{ paddingBottom: 'calc(env(safe-area-inset-bottom) + 20px)' }} onClick={e => e.stopPropagation()}>
        <p className="text-xs text-[#B8B19D]">Budget per bulan</p>
        {category ? (
          <p className="mt-1 flex items-center gap-2 text-lg font-semibold"><i className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: color(category) }} />{category}</p>
        ) : (
          <div className="mt-2 flex max-h-36 flex-wrap gap-2 overflow-y-auto">
            {options.map(o => (
              <button type="button" key={o} onClick={() => setC(o)}
                className={`fin-press min-h-[44px] rounded-full border px-3.5 text-sm ${o === c ? 'border-[#FFD60A] text-white' : 'border-white/[0.08] text-[#D9D3C1]'}`}
                style={{ background: `${color(o)}1F` }}>
                <i className="mr-1.5 inline-block h-2 w-2 rounded-full align-middle" style={{ background: color(o) }} />{o}
              </button>
            ))}
          </div>
        )}
        <form className="mt-4" onSubmit={e => { e.preventDefault(); if (c) onSave(c, amount || null); }}>
          <label className="text-xs font-medium text-[#B8B19D]" htmlFor="fin-budget">Batas</label>
          <div className="mt-1.5 flex min-h-[48px] items-center rounded-[16px] border border-white/[0.08] bg-white/[0.07] px-4 focus-within:border-[#FFD60A]/70">
            <span className="text-[#8A836F]">Rp</span>
            <input id="fin-budget" value={amount ? amount.toLocaleString('id-ID') : ''} onChange={e => setV(e.target.value)} inputMode="numeric" placeholder="1.500.000" autoComplete="off" autoFocus
              className="fin-num min-w-0 flex-1 bg-transparent px-2 text-base outline-none" />
          </div>
          {spent > 0 && <p className="mt-2 text-[11px] text-[#8A836F]">Bulan ini udah keluar {rp(spent)}.</p>}
          <div className="mt-4 grid grid-cols-[1fr_1fr_1.4fr] gap-2">
            <button type="button" onClick={onCancel} className="fin-press min-h-[50px] rounded-2xl bg-white/[0.1] text-sm font-semibold">Batal</button>
            <button type="button" onClick={() => c && onSave(c, null)} disabled={!current} className="fin-press min-h-[50px] rounded-2xl bg-white/[0.1] text-sm font-semibold text-[#D9D3C1] disabled:opacity-40">Hapus</button>
            <button type="submit" disabled={!c || !amount} className="fin-press min-h-[50px] rounded-[16px] bg-[#FBF8EE] text-sm font-semibold text-[#141000] disabled:opacity-40">Simpan</button>
          </div>
        </form>
      </div>
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="mt-4 text-sm leading-relaxed text-[#B8B19D]">{children}</p>;
}

function EstRow({ label, value, tone }: { label: string; value: string; tone?: 'in' }) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <dt className="min-w-0 text-[#B8B19D]">{label}</dt>
      <dd className={`fin-num shrink-0 ${tone === 'in' ? 'text-[#7DF9C6]' : ''}`}>{value}</dd>
    </div>
  );
}

function Avatar({ name, color }: { name: string; color: string }) {
  return (
    <span className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[12px] text-[15px] font-bold"
      style={{ background: 'rgba(255,225,140,0.09)', color, boxShadow: 'inset 0 0 0 1px rgba(255,225,140,0.10)' }} aria-hidden>
      {(name.trim().replace(/^(PT|CV)\.?\s+/i, '')[0] || '?').toUpperCase()}
    </span>
  );
}

function Chevron({ dir, size = 16 }: { dir: 'up' | 'down' | 'left' | 'right'; size?: number }) {
  const d = { up: 'M6 15l6-6 6 6', down: 'M6 9l6 6 6-6', left: 'M15 6l-6 6 6 6', right: 'M9 6l6 6-6 6' }[dir];
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={d} /></svg>;
}
function Arrow({ up }: { up: boolean }) {
  return <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={up ? 'M12 19V5M6 11l6-6 6 6' : 'M12 5v14M6 13l6 6 6-6'} /></svg>;
}
function XIcon() {
  return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden><path d="M6 6l12 12M18 6L6 18" /></svg>;
}

function EyeIcon({ off }: { off: boolean }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" />
      <circle cx="12" cy="12" r="3" />
      {off && <path d="M4 4l16 16" />}
    </svg>
  );
}

function SyncIcon({ spin }: { spin: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden className={spin ? 'animate-spin' : ''}>
      <path d="M21 12a9 9 0 0 1-15.5 6.2L3 16" /><path d="M3 12a9 9 0 0 1 15.5-6.2L21 8" /><path d="M21 3v5h-5" /><path d="M3 21v-5h5" />
    </svg>
  );
}
