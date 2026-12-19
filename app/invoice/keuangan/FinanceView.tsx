'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import type { Bill, FinanceData, Statement, StRow, Tx } from './lib';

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
function groupSum<T>(rows: T[], key: (r: T) => string, val: (r: T) => number) {
  const m = new Map<string, { v: number; n: number }>();
  for (const r of rows) { const k = key(r); const g = m.get(k) || { v: 0, n: 0 }; g.v += val(r); g.n++; m.set(k, g); }
  return [...m.entries()].map(([k, g]) => ({ k, v: g.v, n: g.n })).sort((a, b) => b.v - a.v);
}

// Pastel set from the references: lime, mint, lavender, sky, pink, peach...
const CAT_COLORS = ['#E8FF5A', '#7DF9C6', '#B9A6FF', '#7CC8FF', '#FF9ECF', '#FFB86B', '#5EEAD4', '#F87171', '#A3E635', '#E879F9'];
// Standard categories keep one colour each (same list as lib/bca-categorize.cjs).
const STANDARD = ['Makan', 'Jajan & Kopi', 'Transport', 'Belanja', 'Tagihan & Pulsa', 'Langganan & Digital', 'Lifestyle', 'Transfer'];
const STD_COLORS: Record<string, string> = { Makan: '#FFB86B', 'Jajan & Kopi': '#E8FF5A', Transport: '#7CC8FF', Belanja: '#FF9ECF', 'Tagihan & Pulsa': '#B9A6FF', 'Langganan & Digital': '#5EEAD4', Lifestyle: '#F0ABFC', Transfer: '#A1A1AA' };
const payeeKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const UNCAT = 'belum dikategoriin';
// BCA trailer without the amount and name the row already shows:
// "0912/FTSCY/WS95051 45000.00 ALICE" -> "0912/FTSCY/WS95051", "TGL: 0912 QR 123 12000.00TOKO" -> "TGL: 0912 QR 123".
const shortDesc = (d: string) => (d || '').replace(/\s+\d[\d.,]*\.\d{2}.*$/, '').trim();
const HIDE_KEY = 'siggy-keuangan-hide-balance';

const FIN_CSS = `
html, body { background-color: #09090B !important; }
.fin-root { min-height: 100dvh; background: #09090B; color: #FAFAFA;
  padding: calc(env(safe-area-inset-top) + 12px) max(16px, env(safe-area-inset-right)) calc(env(safe-area-inset-bottom) + 32px) max(16px, env(safe-area-inset-left));
  -webkit-tap-highlight-color: transparent; overflow-x: hidden; }
.fin-card { background: #121215; border: 1px solid rgba(255,255,255,0.07); border-radius: 22px; }
.fin-tile { background: #18181C; border: 1px solid rgba(255,255,255,0.06); border-radius: 18px; }
.fin-aurora { position: relative; overflow: hidden; border-radius: 24px; color: #09090B; background:
  radial-gradient(60% 90% at 8% 10%, #7DF9FF 0%, rgba(125,249,255,0) 70%),
  radial-gradient(55% 80% at 95% 5%, #B9A6FF 0%, rgba(185,166,255,0) 70%),
  radial-gradient(60% 80% at 15% 105%, #E8FF5A 0%, rgba(232,255,90,0) 70%),
  radial-gradient(55% 75% at 100% 100%, #7DF9C6 0%, rgba(125,249,198,0) 70%),
  radial-gradient(45% 60% at 55% 50%, #FFB3DA 0%, rgba(255,179,218,0) 75%),
  #C9C2FF; }
.fin-aurora::after { content: ''; position: absolute; inset: 0; pointer-events: none; opacity: .18; mix-blend-mode: soft-light;
  background-image: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='140' height='140'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='2'/></filter><rect width='100%' height='100%' filter='url(%23n)'/></svg>"); }
.fin-num { font-variant-numeric: tabular-nums; letter-spacing: -0.03em; }
.fin-press { transition: transform .15s ease, background-color .15s ease, opacity .15s ease; }
.fin-press:active { transform: scale(0.97); }
.fin-rise { animation: finRise .45s cubic-bezier(.2,.8,.2,1) both; }
@keyframes finRise { from { opacity: 0; transform: translateY(8px) } to { opacity: 1; transform: none } }
.fin-sheet { animation: finSheet .28s cubic-bezier(.2,.8,.2,1) both; }
@keyframes finSheet { from { transform: translateY(24px); opacity: 0 } to { transform: none; opacity: 1 } }
.fin-scroll::-webkit-scrollbar { width: 6px } .fin-scroll::-webkit-scrollbar-thumb { background: rgba(255,255,255,.12); border-radius: 9px }
@media (prefers-reduced-motion: reduce) { .fin-rise, .fin-sheet { animation: none } .fin-press { transition: none } }
`;

type Mode = 'keluar' | 'masuk';
type Row = { key: string; at: number; title: string; sub: string; amount: number; dir: 'in' | 'out'; tx?: Tx; color: string };

export default function FinanceView({ data }: { data: FinanceData }) {
  // Email rows plus live debits the email never showed (debit card, ATM...), so
  // categories cover every rupiah out. Duplicates of email rows are left out.
  const [txs, setTxs] = useState<Tx[]>(() => [
    ...data.txs,
    ...(data.live ?? []).filter(r => r.dir === 'out' && !r.dupEmail && !r.inStatement).map(r => ({
      id: r.id, at: r.at, type: r.label || 'Mutasi myBCA', payee: r.party, amount: r.amount, ok: true,
      remarks: r.pending ? 'pending' : null, category: r.category ?? null, categorySource: r.categorySource ?? null, live: true,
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
  const [allBills, setAllBills] = useState(false);
  const listRef = useRef<HTMLElement>(null);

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
  const catColor = (c: string) => (c === UNCAT ? '#52525B' : STD_COLORS[c] || CAT_COLORS[[...c].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7) % CAT_COLORS.length]);
  const byCat = groupSum(monthTx, t => t.category || UNCAT, t => t.amount);
  const inBy = st ? groupSum(stIn, r => r.party, r => r.amount) : groupSum(billPeople.filter(p => p.paid), p => p.name, p => p.amount);

  // Last 12 months for the chart, in the current direction.
  const chart = months.slice(-12).map(k => {
    const s = statements[k] ?? liveByMonth[k];
    const eOut = sum(txs.filter(t => t.ok && monthOf(t.at) === k), t => t.amount);
    const bIn = sum(bills.filter(b => monthOf(b.at) === k).flatMap(b => b.people).filter(p => p.paid), p => p.amount);
    return { k, in: s ? s.summary.inSum : bIn, out: s ? Math.max(s.summary.outSum, eOut) : eOut, full: !!statements[k] };
  });

  // List rows for the current mode.
  const needle = q.trim().toLowerCase();
  const rows: Row[] = useMemo(() => {
    let out: Row[];
    if (mode === 'keluar' && listKind === 'mybca') {
      out = monthTx
        .filter(t => !catFilter || (t.category || UNCAT) === catFilter)
        .map(t => ({ key: t.id, at: t.at, title: t.payee, sub: `${t.category || '+ kategori'} · ${timeLabel(t.at)} · ${t.type}${t.remarks ? ` · "${t.remarks}"` : ''}`, amount: t.amount, dir: 'out' as const, tx: t, color: t.category ? catColor(t.category) : '#52525B' }));
    } else {
      const src: StRow[] = mode === 'masuk' ? stIn : stOut;
      out = src
        .filter(r => mode !== 'masuk' || !catFilter || r.party === catFilter)
        .map((r, i) => ({ key: `${r.at}-${i}`, at: r.at, title: r.party, sub: shortDesc(r.desc), amount: r.amount, dir: r.dir, color: r.dir === 'in' ? '#7DF9C6' : '#B9A6FF' }));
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
  const pickFilter = (k: string) => {
    setCatFilter(catFilter === k ? null : k);
    if (mode === 'keluar') setListKind('mybca');
    if (window.matchMedia('(max-width: 1023px)').matches) listRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  const net = inSum == null ? null : inSum - outSum;
  const total = mode === 'keluar' ? outSum : inShown;
  const totalNote = mode === 'keluar'
    ? (stLive ? (emailOut > st!.summary.outSum ? `${monthTx.length} transaksi myBCA (email); mutasi live baru ${st!.summary.outCount} baris` : `${st!.summary.outCount} transaksi, mutasi myBCA live (sebagian bulan)`) : st ? `${st.summary.outCount} transaksi, angka resmi e-statement` : `${monthTx.length} transaksi myBCA. Gesek debit & ATM nunggu e-statement.`)
    : (inSum != null ? `${st!.summary.inCount} transaksi${stLive ? ', mutasi live' : ''}${billPaid ? ` · ${rp(billPaid)} dari tagihan Siggy` : ''}` : billPaid ? 'Dari tagihan Siggy yang udah dibayar' : 'Belum ada mutasi masuk bulan ini');

  return (
    <div className="fin-root">
      <style dangerouslySetInnerHTML={{ __html: FIN_CSS }} />
      <div className="mx-auto w-full max-w-[1120px]">
        {/* Top bar */}
        <header className="fin-rise flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/siggy-girl-happy.png" alt="" className="h-9 w-9 shrink-0 rounded-full bg-white object-cover" />
            <div className="min-w-0 leading-tight">
              <p className="text-[11px] text-zinc-400">Siggy</p>
              <p className="truncate text-[15px] font-semibold">Keuangan</p>
            </div>
          </div>
          <MonthSwitch months={months} month={month} idx={idx} setMonth={setMonth} />
        </header>

        <div className="mt-5 grid grid-cols-1 gap-5 lg:mt-7 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:gap-6">
          {/* LEFT: balance, analytics, categories, Siggy bills */}
          <div className="min-w-0 space-y-5">
            <HeroCard data={data} />

            <section className="fin-card fin-rise p-4 sm:p-5" aria-label="Ringkasan bulan">
              <Segmented<Mode> value={mode} onChange={pickMode} options={[['keluar', 'Keluar'], ['masuk', 'Masuk']]} />
              <div className="mt-5 flex items-end justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-xs text-zinc-400">{mode === 'keluar' ? 'Keluar' : 'Masuk'} {monthLabel(month, true)}</p>
                  <p className={`fin-num mt-1 text-[34px] font-semibold leading-none sm:text-[40px] ${mode === 'masuk' ? 'text-[#7DF9C6]' : ''}`}>{total ? rp(total) : '—'}</p>
                </div>
                {net != null && (
                  <div className="shrink-0 text-right">
                    <p className="text-[11px] text-zinc-400">Selisih</p>
                    <p className={`fin-num text-sm font-semibold ${net >= 0 ? 'text-[#7DF9C6]' : 'text-zinc-200'}`}>{net >= 0 ? '+' : '−'}{rpShort(Math.abs(net))}</p>
                  </div>
                )}
              </div>
              <p className="mt-2 text-xs leading-relaxed text-zinc-400">{totalNote}</p>
              <BarChart chart={chart} mode={mode} month={month} onPick={setMonth} />
            </section>

            {/* Categories (keluar) or senders (masuk) */}
            <section className="fin-card fin-rise p-4 sm:p-5">
              <div className="flex items-baseline justify-between gap-3">
                <h2 className="text-[15px] font-semibold">{mode === 'keluar' ? 'Per kategori' : 'Masuk dari'}</h2>
                <p className="text-[11px] text-zinc-500">{mode === 'keluar' ? 'Transaksi myBCA · ketuk buat nyaring' : stLive ? 'Mutasi myBCA live' : st ? 'E-statement' : 'Tagihan Siggy'}</p>
              </div>
              {mode === 'keluar' ? (
                byCat.length === 0 ? <Empty>Belum ada transaksi bulan ini.</Empty> : (
                  <>
                    <Donut parts={byCat.map(c => ({ label: c.k, value: c.v, color: catColor(c.k) }))} total={emailOut} />
                    <div className="mt-4 grid grid-cols-2 gap-2.5">
                      {byCat.map(c => (
                        <CategoryTile key={c.k} name={c.k} count={c.n} value={c.v} color={catColor(c.k)} active={catFilter === c.k} onClick={() => pickFilter(c.k)} />
                      ))}
                    </div>
                  </>
                )
              ) : inBy.length === 0 ? <Empty>Belum ada uang masuk yang keliatan. Tekan Sync BCA, atau kirim PDF e-statement ke DM Siggy.</Empty> : (
                <div className="mt-4 grid grid-cols-2 gap-2.5">
                  {inBy.slice(0, 8).map(c => (
                    <CategoryTile key={c.k} name={c.k} count={c.n} value={c.v} color="#7DF9C6" active={catFilter === c.k} onClick={() => pickFilter(c.k)} />
                  ))}
                </div>
              )}
            </section>

            {monthBills.length > 0 && (
              <section className="fin-card fin-rise p-4 sm:p-5">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <h2 className="text-[15px] font-semibold">Tagihan Siggy</h2>
                  <p className="fin-num text-xs text-zinc-400">
                    <span className="text-[#7DF9C6]">{rp(billPaid)}</span> dibayar{billUnpaid > 0 && <> · <span className="text-[#FFB86B]">{rp(billUnpaid)}</span> belum</>}
                  </p>
                </div>
                <p className="mt-0.5 text-xs text-zinc-500">Patungan yang lu talangin. Bagian lu sendiri gak diitung.</p>
                <ul className="mt-2">
                  {(allBills ? monthBills : monthBills.slice(0, 4)).map(b => {
                    const paid = sum(b.people.filter(p => p.paid), p => p.amount);
                    const all = sum(b.people, p => p.amount);
                    const owing = b.people.filter(p => !p.paid);
                    return (
                      <li key={b.id} className="flex min-h-[56px] items-center gap-3 py-2">
                        <Avatar name={b.title} color={owing.length ? '#FFB86B' : '#7DF9C6'} />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-medium">{b.title}</p>
                          <p className="truncate text-xs text-zinc-400">{dayLabel(b.at)} · {owing.length ? <span className="text-[#FFB86B]">belum: {owing.map(p => p.name).join(', ')}</span> : `${b.people.length} orang, lunas`}</p>
                        </div>
                        <p className="fin-num shrink-0 text-right text-sm">
                          <span className="font-semibold text-[#7DF9C6]">+{rp(paid)}</span>
                          {owing.length > 0 && <span className="block text-[11px] text-zinc-500">dari {rp(all)}</span>}
                        </p>
                      </li>
                    );
                  })}
                </ul>
                {monthBills.length > 4 && (
                  <button onClick={() => setAllBills(v => !v)} className="fin-press mt-1 min-h-[44px] rounded-full px-1 text-xs font-semibold text-[#E8FF5A]">
                    {allBills ? 'Ringkas' : `Lihat semua ${monthBills.length} tagihan`}
                  </button>
                )}
              </section>
            )}
          </div>

          {/* RIGHT: transactions */}
          <section ref={listRef} id="daftar" className="fin-card fin-rise min-w-0 scroll-mt-4 p-4 sm:p-5 lg:sticky lg:top-6 lg:flex lg:max-h-[calc(100dvh-3rem)] lg:flex-col">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-[15px] font-semibold">Transaksi</h2>
              {mode === 'keluar' ? (
                <Segmented<'mybca' | 'mutasi'> small value={listKind} onChange={setListKind} options={[['mybca', `myBCA ${monthTx.length}`], ['mutasi', `Mutasi ${stOut.length}`]]} />
              ) : <span className="text-xs text-zinc-500">{stIn.length} masuk</span>}
            </div>
            <div className="mt-3 flex items-center gap-2">
              <input value={q} onChange={e => setQ(e.target.value)} placeholder="Cari nama, kategori, keterangan" type="search" aria-label="Cari transaksi"
                className="min-h-[44px] w-full min-w-0 rounded-2xl border border-white/[0.06] bg-[#18181C] px-4 text-[15px] outline-none placeholder:text-zinc-500 focus:border-[#B9A6FF]/60" />
              {catFilter && (
                <button onClick={() => setCatFilter(null)} className="fin-press min-h-[44px] max-w-[45%] shrink-0 truncate rounded-2xl bg-[#E8FF5A] px-3 text-xs font-semibold text-black">
                  {catFilter} ✕
                </button>
              )}
            </div>
            {error && <p className="mt-3 rounded-xl bg-red-500/10 px-3 py-2 text-sm text-red-300">{error}</p>}

            <div className="fin-scroll mt-2 lg:-mr-2 lg:min-h-0 lg:flex-1 lg:overflow-y-auto lg:pr-2">
              {days.length === 0 ? (
                <Empty>
                  {mode === 'keluar' && listKind === 'mybca' ? 'Gak ada transaksi yang cocok.'
                    : st ? 'Gak ada baris yang cocok.'
                      : `Mutasi lengkap (uang masuk, gesek debit, ATM) muncul setelah Sync BCA jalan, atau setelah PDF e-statement ${monthLabel(month, true)} dikirim ke DM Siggy.`}
                </Empty>
              ) : days.map(([day, list]) => (
                <div key={day}>
                  <div className="sticky top-0 z-10 -mx-1 flex items-baseline justify-between bg-[#121215]/95 px-1 pb-1.5 pt-3 backdrop-blur">
                    <p className="text-xs font-semibold text-zinc-400">{weekdayLabel(list[0].at)}</p>
                    <p className="fin-num text-xs text-zinc-500">{mode === 'masuk' ? '+' : '−'}{rp(sum(list, r => r.amount))}</p>
                  </div>
                  <ul>
                    {list.map(r => {
                      const content = (
                        <>
                          <Avatar name={r.title} color={r.color} />
                          <div className="min-w-0 flex-1 text-left">
                            <p className="truncate text-[15px] font-medium">{r.title}</p>
                            <p className="truncate text-xs text-zinc-400">
                              {r.tx ? (
                                <>
                                  <span style={r.tx.category ? { color: catColor(r.tx.category) } : undefined} className={r.tx.category ? 'font-medium' : 'text-zinc-500'}>
                                    {saving === r.key ? 'nyimpen…' : r.tx.category || '+ kategori'}
                                  </span>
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
                              className="fin-press -mx-2 flex min-h-[60px] w-[calc(100%+1rem)] items-center gap-3 rounded-2xl px-2 py-2 hover:bg-white/[0.03]">
                              {content}
                            </button>
                          ) : <div className="flex min-h-[60px] items-center gap-3 py-2">{content}</div>}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>
          </section>
        </div>

        <p className="mt-10 text-center text-[11px] leading-relaxed text-zinc-500">
          myBCA dari email BCA, sinkron tiap 2 menit (terakhir {data.lastSyncMs ? `${dayLabel(data.lastSyncMs)} ${timeLabel(data.lastSyncMs)} WIB` : '—'}).
          <br />Masuk & mutasi lengkap dari Sync BCA, atau e-statement (dicocokin ke ringkasan BCA) kalau udah ada.
        </p>
      </div>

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
  const [state, setState] = useState<'idle' | 'busy' | 'sent' | 'fail'>('idle');
  useEffect(() => { try { setHidden(localStorage.getItem(HIDE_KEY) === '1'); } catch { setHidden(false); } }, []);
  const toggle = () => {
    const next = !hidden;
    setHidden(next);
    try { localStorage.setItem(HIDE_KEY, next ? '1' : '0'); } catch { /* private mode */ }
  };
  const last = data.lastLiveSync;
  // After "Sync BCA": re-read the page every 3 s until a newer sync shows up (or 90 s pass).
  const waitFrom = useRef<string | number | null | undefined>(undefined);
  const poll = useRef<{ timer?: ReturnType<typeof setInterval>; stop?: ReturnType<typeof setTimeout> }>({});
  const stopPolling = () => {
    clearInterval(poll.current.timer);
    clearTimeout(poll.current.stop);
    poll.current = {};
    waitFrom.current = undefined;
  };
  useEffect(() => stopPolling, []);
  useEffect(() => {
    if (waitFrom.current !== undefined && (last?.at ?? null) !== waitFrom.current) {
      stopPolling();
      setState('idle');
    }
  }, [last?.at]);
  async function sync() {
    setState('busy');
    try {
      const res = await fetch('/invoice/keuangan/sync', { method: 'POST' });
      if (!res.ok) throw new Error(String(res.status));
      setState('sent');
      stopPolling();
      waitFrom.current = last?.at ?? null;
      poll.current.timer = setInterval(() => router.refresh(), 3_000);
      poll.current.stop = setTimeout(() => { stopPolling(); router.refresh(); setState('idle'); }, 90_000);
    } catch {
      setState('fail');
    }
  }
  const agent = data.liveSync;
  const masked = hidden !== false;
  const lastTxt = last ? `${dayLabel(last.at)} ${timeLabel(last.at)} · ${SYNC_STATUS[last.status] || last.status}` : 'belum pernah sync';

  return (
    <div className="fin-rise">
      <section className="fin-aurora p-5 sm:p-6" aria-label="Saldo">
        <div className="relative z-[1] flex items-center justify-between gap-3">
          <div className="flex items-center gap-1.5">
            <span className="rounded-full bg-black/85 px-2.5 py-1 text-[11px] font-bold tracking-wide text-white">BCA</span>
            <span className="rounded-full bg-white/55 px-2.5 py-1 text-[11px] font-semibold backdrop-blur">{est ? (live ? 'Asli myBCA' : 'Perkiraan') : 'Belum ada data'}</span>
          </div>
          <button onClick={toggle} aria-label={masked ? 'Tampilkan saldo' : 'Sembunyikan saldo'} aria-pressed={masked}
            className="fin-press grid h-11 w-11 place-items-center rounded-full bg-white/45 backdrop-blur hover:bg-white/60">
            <EyeIcon off={masked} />
          </button>
        </div>
        <p className="relative z-[1] mt-6 text-[13px] font-medium text-black/65">{live ? 'Saldo sekarang' : 'Saldo sekarang, perkiraan paling nggak'}</p>
        <p className="fin-num relative z-[1] mt-1 min-h-[48px] text-[40px] font-semibold leading-[1.1] sm:text-[46px]" aria-live="polite">
          {est ? (masked ? 'Rp ••••••' : rp(est.estimate)) : '—'}
        </p>
        <div className="relative z-[1] mt-5 flex items-end justify-between gap-3">
          <div className="min-w-0 text-[11px] leading-snug text-black/70">
            <p className={last?.status && last.status !== 'ok' ? 'font-semibold text-[#7A1F00]' : ''}>Sync {lastTxt}</p>
            <p>
              {state === 'sent' ? 'Diminta, halaman ke-refresh sendiri'
                : state === 'fail' ? <span className="font-semibold text-[#7A1F00]">Gagal minta sync, coba lagi</span>
                  : agent?.agentOnline ? 'Agent nyambung' : agent?.lastPollMs ? `Agent terakhir ${dayLabel(agent.lastPollMs)} ${timeLabel(agent.lastPollMs)}` : 'Agent belum nyambung'}
            </p>
          </div>
          <button onClick={sync} disabled={state === 'busy' || state === 'sent'}
            className="fin-press flex min-h-[44px] shrink-0 items-center gap-2 rounded-full bg-[#09090B] px-4 text-sm font-semibold text-white disabled:opacity-60">
            <SyncIcon spin={state === 'busy'} />
            {state === 'busy' ? 'Minta…' : state === 'sent' ? 'Diminta' : 'Sync BCA'}
          </button>
        </div>
      </section>

      {est && (
        <div className="mt-2 px-1">
          <button onClick={() => setShowCalc(v => !v)} className="fin-press min-h-[44px] text-xs font-semibold text-zinc-400 hover:text-zinc-200" aria-expanded={showCalc}>
            {showCalc ? 'Tutup hitungan' : 'Hitungannya'} {showCalc ? '▴' : '▾'}
          </button>
          {showCalc && (
            <dl className="fin-card mt-1 space-y-2 p-4 text-sm">
              {live ? (
                <>
                  <EstRow label={`Saldo myBCA waktu sync ${dayLabel(est.liveAt!)} ${timeLabel(est.liveAt!)} WIB`} value={masked ? '••••' : rp(est.liveBalance!)} />
                  {est.out > 0 && <EstRow label={`Keluar myBCA sesudahnya (${est.outCount} transaksi)`} value={`−${rp(est.out)}`} />}
                </>
              ) : (
                <>
                  <EstRow label={`Saldo akhir ${monthLabel(est.asOf!, true)} (e-statement)`} value={masked ? '••••' : rp(est.closing ?? 0)} />
                  {est.incomes.map(x => x.total > 0 ? (
                    <EstRow key={x.payer} label={`Gaji ${x.months.map(k => monthLabel(k, true)).join(', ')} dari ${x.payer} (dianggap udah masuk)`} value={`+${rp(x.total)}`} tone="in" />
                  ) : (
                    <EstRow key={x.payer} label={`Gaji dari ${x.payer}, ${rp(x.amount)} tiap bulan (belum jatuh tempo)`} value="—" />
                  ))}
                  {est.siggyIn > 0 && <EstRow label="Tagihan Siggy yang udah dibayar" value={`+${rp(est.siggyIn)}`} tone="in" />}
                  <EstRow label={`Keluar myBCA (${est.outCount} transaksi)`} value={`−${rp(est.out)}`} />
                  <p className="pt-1 text-xs leading-relaxed text-zinc-500">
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
  return (
    <div className="flex shrink-0 items-center rounded-full border border-white/[0.07] bg-[#121215] p-1">
      <button aria-label="Bulan sebelumnya" disabled={idx <= 0} onClick={() => setMonth(months[idx - 1])} className="fin-press grid h-9 w-9 place-items-center rounded-full text-lg leading-none hover:bg-white/10 disabled:opacity-25">‹</button>
      <label className="relative">
        <span className="sr-only">Pilih bulan</span>
        <select value={month} onChange={e => setMonth(e.target.value)} className="h-9 max-w-[9.5rem] appearance-none truncate bg-transparent px-1 text-center text-[13px] font-semibold outline-none sm:max-w-none sm:px-2 sm:text-sm">
          {months.slice().reverse().map(k => <option key={k} value={k} className="bg-[#121215]">{monthLabel(k, true)}</option>)}
        </select>
      </label>
      <button aria-label="Bulan berikutnya" disabled={idx >= months.length - 1} onClick={() => setMonth(months[idx + 1])} className="fin-press grid h-9 w-9 place-items-center rounded-full text-lg leading-none hover:bg-white/10 disabled:opacity-25">›</button>
    </div>
  );
}

function Segmented<T extends string>({ value, onChange, options, small }: { value: T; onChange: (v: T) => void; options: [T, string][]; small?: boolean }) {
  return (
    <div role="tablist" className={`flex rounded-full border border-white/[0.06] bg-[#18181C] p-1 ${small ? '' : 'w-full'}`}>
      {options.map(([v, label]) => (
        <button key={v} role="tab" aria-selected={value === v} onClick={() => onChange(v)}
          className={`fin-press flex-1 whitespace-nowrap rounded-full font-semibold ${small ? 'min-h-[36px] px-3 text-xs' : 'min-h-[42px] px-4 text-sm'} ${value === v ? 'bg-white text-black' : 'text-zinc-400 hover:text-zinc-200'}`}>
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
          const h = v ? Math.max(6, (v / max) * 100) : 3;
          return (
            <button key={c.k} onClick={() => onPick(c.k)} onMouseEnter={() => setHover(c.k)} onFocus={() => setHover(c.k)} onBlur={() => setHover(null)}
              aria-label={`${monthLabel(c.k, true)}: ${mode} ${rp(v)}`} aria-pressed={on}
              className="group relative flex h-full min-w-0 flex-1 flex-col justify-end">
              {tipKey === c.k && v > 0 && (
                <span className="fin-num pointer-events-none absolute left-1/2 z-10 -translate-x-1/2 whitespace-nowrap rounded-lg bg-white px-2 py-1 text-[11px] font-semibold text-black shadow-lg"
                  style={{ bottom: `calc(${h}% + 6px)` }}>
                  {rpShort(v)}
                </span>
              )}
              <span className={`block w-full rounded-[10px] transition-[height,opacity] duration-500 ${on ? '' : c.full ? 'bg-[#2A2A31] group-hover:bg-[#34343C]' : 'bg-[#232329] group-hover:bg-[#2E2E35]'}`}
                style={{ height: `${h}%`, background: on ? (mode === 'keluar' ? 'linear-gradient(180deg,#C9BDFF,#8B7BFF)' : 'linear-gradient(180deg,#B7FFE2,#4FE0B0)') : undefined }} />
            </button>
          );
        })}
      </div>
      <div className="mt-2 flex gap-1.5 sm:gap-2">
        {chart.map(c => (
          <span key={c.k} className={`min-w-0 flex-1 truncate text-center text-[10px] ${c.k === month ? 'font-semibold text-white' : 'text-zinc-500'}`}>{MONTHS[Number(c.k.slice(5, 7)) - 1]}</span>
        ))}
      </div>
      {chart.some(c => !c.full) && <p className="mt-3 text-[11px] text-zinc-500">Bulan tanpa e-statement pakai mutasi live/email, angkanya bisa belum lengkap.</p>}
    </div>
  );
}

function Donut({ parts, total }: { parts: { label: string; value: number; color: string }[]; total: number }) {
  const R = 52;
  const C = 2 * Math.PI * R;
  const gap = parts.length > 1 ? 4 : 0;
  let acc = 0;
  return (
    <div className="mt-4 flex items-center gap-5">
      <svg viewBox="0 0 140 140" className="h-[124px] w-[124px] shrink-0 -rotate-90" role="img" aria-label="Komposisi pengeluaran per kategori">
        <circle cx="70" cy="70" r={R} fill="none" stroke="#1F1F24" strokeWidth="16" />
        {parts.map(p => {
          const len = total ? (p.value / total) * C : 0;
          const seg = (
            <circle key={p.label} cx="70" cy="70" r={R} fill="none" stroke={p.color} strokeWidth="16" strokeLinecap="round"
              strokeDasharray={`${Math.max(0.01, len - gap)} ${C}`} strokeDashoffset={-acc} />
          );
          acc += len;
          return seg;
        })}
      </svg>
      <div className="min-w-0">
        <p className="text-[11px] text-zinc-400">Total myBCA</p>
        <p className="fin-num text-xl font-semibold">{rp(total)}</p>
        <ul className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
          {parts.slice(0, 6).map(p => (
            <li key={p.label} className="flex min-w-0 items-center gap-1.5 text-[11px] text-zinc-400">
              <i className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: p.color }} />
              <span className="max-w-[7rem] truncate">{p.label}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function CategoryTile({ name, count, value, color, active, onClick }: { name: string; count: number; value: number; color: string; active: boolean; onClick: () => void }) {
  return (
    <button onClick={onClick} aria-pressed={active}
      className={`fin-tile fin-press min-h-[92px] min-w-0 p-3.5 text-left ${active ? '!border-[#E8FF5A] bg-[#1E1E14]' : 'hover:bg-[#1D1D22]'}`}>
      <div className="flex items-center gap-1.5">
        <i className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: color }} />
        <span className={`truncate text-xs ${name === UNCAT ? 'text-zinc-500' : 'text-zinc-300'}`}>{name}</span>
      </div>
      <p className="fin-num mt-2 truncate text-lg font-semibold">{rp(value)}</p>
      <p className="text-[11px] text-zinc-500">{count} transaksi</p>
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
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 backdrop-blur-sm sm:items-center sm:p-6" onClick={onCancel} role="dialog" aria-modal="true" aria-label="Ubah kategori">
      <div className="fin-sheet w-full max-w-md rounded-t-[28px] border border-white/[0.08] bg-[#141418] p-5 sm:rounded-[28px]"
        style={{ paddingBottom: 'calc(env(safe-area-inset-bottom) + 20px)' }} onClick={e => e.stopPropagation()}>
        <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-white/20 sm:hidden" />
        <p className="text-xs text-zinc-400">{dayLabel(tx.at)} {timeLabel(tx.at)} · {tx.type}</p>
        <div className="mt-1 flex items-baseline justify-between gap-3">
          <p className="min-w-0 truncate text-lg font-semibold">{tx.payee}</p>
          <p className="fin-num shrink-0 text-lg font-semibold">−{rp(tx.amount)}</p>
        </div>
        <form className="mt-4" onSubmit={e => { e.preventDefault(); onSave(v); }}>
          <label className="text-xs font-medium text-zinc-400" htmlFor="fin-cat">Kategori</label>
          <input id="fin-cat" ref={input} value={v} onChange={e => setV(e.target.value)} maxLength={40} placeholder="mis. makan, transport" autoComplete="off"
            className="mt-1.5 min-h-[48px] w-full rounded-2xl border border-white/[0.08] bg-[#1C1C21] px-4 text-base outline-none focus:border-[#B9A6FF]/70" />
          {shown.length > 0 && (
            <div className="mt-3 flex max-h-40 flex-wrap gap-2 overflow-y-auto">
              {shown.map(o => (
                <button type="button" key={o} onClick={() => onSave(o)}
                  className={`fin-press min-h-[40px] rounded-full border px-3.5 text-sm ${o === tx.category ? 'border-[#E8FF5A] text-white' : 'border-white/[0.08] text-zinc-300'}`}
                  style={{ background: `${color(o)}1F` }}>
                  <i className="mr-1.5 inline-block h-2 w-2 rounded-full align-middle" style={{ background: color(o) }} />{o}
                </button>
              ))}
            </div>
          )}
          <p className="mt-3 text-[11px] leading-relaxed text-zinc-500">Transaksi lain ke {tx.payee} yang belum ada kategorinya ikut pindah.</p>
          <div className="mt-4 grid grid-cols-[1fr_1fr_1.4fr] gap-2">
            <button type="button" onClick={onCancel} className="fin-press min-h-[50px] rounded-2xl bg-[#1F1F24] text-sm font-semibold">Batal</button>
            <button type="button" onClick={() => onSave('')} disabled={!tx.category} className="fin-press min-h-[50px] rounded-2xl bg-[#1F1F24] text-sm font-semibold text-zinc-300 disabled:opacity-40">Kosongin</button>
            <button type="submit" className="fin-press min-h-[50px] rounded-2xl bg-white text-sm font-semibold text-black">Simpan</button>
          </div>
        </form>
      </div>
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="mt-4 text-sm leading-relaxed text-zinc-400">{children}</p>;
}

function EstRow({ label, value, tone }: { label: string; value: string; tone?: 'in' }) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <dt className="min-w-0 text-zinc-400">{label}</dt>
      <dd className={`fin-num shrink-0 ${tone === 'in' ? 'text-[#7DF9C6]' : ''}`}>{value}</dd>
    </div>
  );
}

function Avatar({ name, color }: { name: string; color: string }) {
  return (
    <span className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[15px] font-bold"
      style={{ background: `${color}22`, color, boxShadow: `inset 0 0 0 1px ${color}38` }} aria-hidden>
      {(name.trim().replace(/^(PT|CV)\.?\s+/i, '')[0] || '?').toUpperCase()}
    </span>
  );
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
