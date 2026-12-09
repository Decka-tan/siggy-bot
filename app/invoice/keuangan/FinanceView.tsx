'use client';

import { useMemo, useState } from 'react';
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
  const m = new Map<string, number>();
  for (const r of rows) m.set(key(r), (m.get(key(r)) || 0) + val(r));
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

const CAT_COLORS = ['#FFD700', '#10b981', '#8b5cf6', '#3b82f6', '#ec4899', '#f97316', '#14b8a6', '#ef4444', '#a3e635', '#e879f9'];
const UNCAT = 'belum dikategoriin';

export default function FinanceView({ data }: { data: FinanceData }) {
  const [txs, setTxs] = useState<Tx[]>(data.txs);
  const statements = data.statements;
  const bills: Bill[] = data.siggy ?? [];

  // Months that have anything, newest last; always include the current month.
  const months = useMemo(() => {
    const s = new Set<string>([monthOf(Date.now()), ...Object.keys(statements), ...txs.map(t => monthOf(t.at)), ...bills.map(b => monthOf(b.at)), ...(data.live ?? []).map(r => monthOf(r.at))]);
    return [...s].sort();
  }, [statements, txs, bills, data.live]);
  const [month, setMonth] = useState(months[months.length - 1]);
  const [tab, setTab] = useState<'keluar' | 'mutasi'>('keluar');
  const [q, setQ] = useState('');
  const [catFilter, setCatFilter] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [allBills, setAllBills] = useState(false);
  const [showEst, setShowEst] = useState(false);
  const est = data.estimate;

  // Months with no e-statement yet fall back to the myBCA agent's live rows,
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

  const st = statements[month] ?? liveByMonth[month];
  const stLive = !statements[month] && !!st;
  const monthTx = useMemo(() => txs.filter(t => t.ok && monthOf(t.at) === month), [txs, month]);
  const stIn = st?.rows.filter(r => r.dir === 'in') ?? [];
  const stOut = st?.rows.filter(r => r.dir === 'out') ?? [];
  const emailOut = sum(monthTx, t => t.amount);
  const inSum = st ? st.summary.inSum : null;
  // Siggy split bills: friends paying the owner back. Already inside the
  // e-statement's money in when there is one, so never added on top of it.
  const monthBills = bills.filter(b => monthOf(b.at) === month).sort((a, b) => b.at - a.at);
  const billPeople = monthBills.flatMap(b => b.people);
  const billPaid = sum(billPeople.filter(p => p.paid), p => p.amount);
  const billUnpaid = sum(billPeople.filter(p => !p.paid), p => p.amount);
  const billPayers = groupSum(billPeople.filter(p => p.paid), p => p.name, p => p.amount).slice(0, 6);
  // Live rows may start mid-month while emails cover all of it: show the larger.
  const outSum = st ? (stLive ? Math.max(st.summary.outSum, emailOut) : st.summary.outSum) : emailOut;

  const categories = useMemo(() => [...new Set(txs.map(t => t.category).filter(Boolean) as string[])].sort(), [txs]);
  // Hash of the name, so a category keeps its colour when others are added.
  const catColor = (c: string) => (c === UNCAT ? '#525252' : CAT_COLORS[[...c].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7) % CAT_COLORS.length]);
  const byCat = groupSum(monthTx, t => t.category || UNCAT, t => t.amount);
  const topIn = groupSum(stIn, r => r.party, r => r.amount).slice(0, 6);
  const topOut = groupSum(monthTx, t => t.payee, t => t.amount).slice(0, 6);

  // Last 12 months for the chart.
  const chart = months.slice(-12).map(k => {
    const s = statements[k] ?? liveByMonth[k];
    const eOut = sum(txs.filter(t => t.ok && monthOf(t.at) === k), t => t.amount);
    const bIn = sum(bills.filter(b => monthOf(b.at) === k).flatMap(b => b.people).filter(p => p.paid), p => p.amount);
    return { k, in: s ? s.summary.inSum : bIn, out: s ? Math.max(s.summary.outSum, eOut) : eOut, full: !!statements[k] };
  });
  const chartMax = Math.max(1, ...chart.map(c => Math.max(c.in, c.out)));

  const needle = q.trim().toLowerCase();
  const listTx = monthTx
    .filter(t => !catFilter || (t.category || UNCAT) === catFilter)
    .filter(t => !needle || `${t.payee} ${t.type} ${t.category || ''} ${t.remarks || ''}`.toLowerCase().includes(needle))
    .sort((a, b) => b.at - a.at);
  const listSt = (st?.rows ?? [])
    .filter(r => !needle || `${r.party} ${r.desc}`.toLowerCase().includes(needle))
    .slice()
    .reverse();

  async function saveCategory(t: Tx, value: string) {
    setEditing(null);
    const category = value.trim().toLowerCase() || null;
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
      setTxs(prev => prev.map(x => (x.id === t.id ? { ...x, category } : category && !x.category && x.payee.toUpperCase() === t.payee.toUpperCase() ? { ...x, category } : x)));
    } catch {
      setError('Kategori gagal disimpen. Coba lagi.');
    } finally {
      setSaving(null);
    }
  }

  const net = inSum == null ? null : inSum - outSum;
  const idx = months.indexOf(month);
  const sel = chart.find(c => c.k === month);
  const inShown = inSum ?? billPaid;
  const flowMax = Math.max(1, inShown, outSum);

  // Transactions grouped by WIB day, newest first.
  const days = useMemo(() => {
    const m = new Map<string, Tx[]>();
    for (const t of listTx) { const k = new Date(t.at + WIB).toISOString().slice(0, 10); m.set(k, [...(m.get(k) || []), t]); }
    return [...m.entries()];
  }, [listTx]);

  return (
    <div className="mx-auto max-w-3xl px-4 pb-24 pt-8 sm:pt-14">
      {/* Top bar */}
      <header className="inv-rise flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/siggy-girl-happy.png" alt="Siggy" className="h-8 w-8 rounded-full bg-white object-cover ring-1 ring-accent/50" />
          <p className="whitespace-nowrap text-sm font-semibold">Keuangan</p>
        </div>
        <div className="flex items-center rounded-full bg-white/[0.06] p-1">
          <button aria-label="Bulan sebelumnya" disabled={idx <= 0} onClick={() => setMonth(months[idx - 1])} className="grid h-8 w-8 place-items-center rounded-full text-lg leading-none transition hover:bg-white/10 active:scale-95 disabled:opacity-25">‹</button>
          <select value={month} onChange={e => setMonth(e.target.value)} aria-label="Pilih bulan" className="appearance-none bg-transparent px-2 text-center text-sm font-semibold outline-none">
            {months.slice().reverse().map(k => <option key={k} value={k} className="bg-[#101015]">{monthLabel(k, true)}</option>)}
          </select>
          <button aria-label="Bulan berikutnya" disabled={idx >= months.length - 1} onClick={() => setMonth(months[idx + 1])} className="grid h-8 w-8 place-items-center rounded-full text-lg leading-none transition hover:bg-white/10 active:scale-95 disabled:opacity-25">›</button>
        </div>
      </header>

      <SyncBar data={data} />

      {/* Balance now, estimated from the last e-statement */}
      {est && (
        <section className="inv-rise mt-8 rounded-2xl bg-white/[0.04] p-4 sm:p-5">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <p className="text-xs text-text-secondary">{est.source === 'live' ? 'Saldo sekarang, asli dari myBCA' : 'Saldo sekarang, perkiraan paling nggak'}</p>
            <button onClick={() => setShowEst(v => !v)} className="text-xs font-semibold text-accent">{showEst ? 'Tutup' : 'Hitungannya'}</button>
          </div>
          <p className="mt-1 text-3xl font-semibold tracking-[-0.03em] tabular-nums">{rp(est.estimate)}</p>
          {showEst && est.source === 'live' && (
            <dl className="mt-4 space-y-1.5 border-t border-white/[0.07] pt-4 text-sm">
              <EstRow label={`Saldo myBCA waktu sync ${dayLabel(est.liveAt!)} ${timeLabel(est.liveAt!)} WIB`} value={rp(est.liveBalance!)} />
              {est.out > 0 && <EstRow label={`Keluar myBCA sesudahnya (${est.outCount} transaksi)`} value={`−${rp(est.out)}`} />}
            </dl>
          )}
          {showEst && est.source !== 'live' && (
            <dl className="mt-4 space-y-1.5 border-t border-white/[0.07] pt-4 text-sm">
              <EstRow label={`Saldo akhir ${monthLabel(est.asOf!, true)} (e-statement)`} value={rp(est.closing ?? 0)} />
              {est.incomes.map(x => x.total > 0 ? (
                <EstRow key={x.payer} label={`Gaji ${x.months.map(k => monthLabel(k, true)).join(', ')} dari ${x.payer} (dianggap udah masuk)`} value={`+${rp(x.total)}`} tone="in" />
              ) : (
                <EstRow key={x.payer} label={`Gaji dari ${x.payer}, ${rp(x.amount)} tiap bulan (belum jatuh tempo)`} value="—" />
              ))}
              {est.siggyIn > 0 && <EstRow label="Tagihan Siggy yang udah dibayar" value={`+${rp(est.siggyIn)}`} tone="in" />}
              <EstRow label={`Keluar myBCA (${est.outCount} transaksi)`} value={`−${rp(est.out)}`} />
              <p className="pt-2 text-xs leading-relaxed text-text-secondary">
                Transfer masuk lain gak dikirim BCA lewat email, jadi saldo asli biasanya lebih gede dari ini. Gesek debit & ATM (biasanya &lt; Rp600 rb sebulan) juga belum keitung. Angka pastinya muncul pas e-statement bulan ini dikirim.
              </p>
            </dl>
          )}
        </section>
      )}

      {/* Hero: what went out this month, then money in and the difference */}
      <section className="inv-rise inv-rise-2 mt-12">
        <p className="text-sm text-text-secondary">Keluar {monthLabel(month, true)}</p>
        <p className="mt-1 text-[44px] font-bold leading-none tracking-[-0.035em] tabular-nums sm:text-6xl">{rp(outSum)}</p>
        <p className="mt-3 text-sm text-text-secondary">
          {stLive ? `${st!.summary.outCount} transaksi dari mutasi myBCA live (sebagian bulan, sampai e-statement dikirim)` : st ? `${st.summary.outCount} transaksi, angka resmi e-statement` : `${monthTx.length} transaksi myBCA. Gesek debit & ATM nunggu e-statement.`}
        </p>

        <div className="mt-8 grid grid-cols-2 gap-6 border-t border-white/[0.07] pt-6">
          <div>
            <p className="text-xs text-text-secondary">{inSum == null ? 'Masuk (baru sebagian)' : 'Masuk'}</p>
            <p className="mt-1 text-2xl font-semibold tracking-[-0.02em] tabular-nums text-emerald-300">{inShown ? rp(inShown) : '—'}</p>
            <p className="mt-1 text-xs leading-relaxed text-text-secondary">
              {inSum != null ? `${st!.summary.inCount} transaksi${stLive ? ' (mutasi live)' : ''}${billPaid ? `, ${rp(billPaid)} dari tagihan Siggy` : ''}` : billPaid ? 'Dari tagihan Siggy yang udah dibayar' : 'Belum ada e-statement'}
            </p>
          </div>
          <div>
            <p className="text-xs text-text-secondary">Selisih</p>
            <p className={`mt-1 text-2xl font-semibold tracking-[-0.02em] tabular-nums ${net == null ? 'text-text-secondary' : net >= 0 ? 'text-emerald-300' : 'text-text-primary'}`}>
              {net == null ? '—' : `${net >= 0 ? '+' : '−'}${rp(Math.abs(net))}`}
            </p>
            <p className="mt-1 text-xs leading-relaxed text-text-secondary">
              {net == null ? 'Muncul setelah e-statement bulan ini' : st?.summary.closing != null ? `Saldo akhir ${rp(st.summary.closing)}` : ''}
            </p>
          </div>
        </div>

        {/* In vs out on the same scale */}
        <div className="mt-5 space-y-1.5" aria-hidden>
          <div className="h-1.5 rounded-full bg-white/[0.05]"><div className="h-full rounded-full bg-emerald-400/80" style={{ width: `${(inShown / flowMax) * 100}%` }} /></div>
          <div className="h-1.5 rounded-full bg-white/[0.05]"><div className="h-full rounded-full bg-white/70" style={{ width: `${(outSum / flowMax) * 100}%` }} /></div>
        </div>
      </section>

      {/* 12 months */}
      <section className="inv-rise inv-rise-3 mt-14">
        <div className="flex items-baseline justify-between">
          <h2 className="text-base font-semibold">12 bulan</h2>
          <p className="text-xs text-text-secondary">
            <span className="mr-3"><i className="mr-1.5 inline-block h-2 w-2 rounded-full bg-emerald-400" />masuk</span>
            <span><i className="mr-1.5 inline-block h-2 w-2 rounded-full bg-white/60" />keluar</span>
          </p>
        </div>
        <div className="mt-5 flex h-36 items-end gap-1 sm:gap-2">
          {chart.map(c => {
            const on = c.k === month;
            return (
              <button key={c.k} onClick={() => setMonth(c.k)} aria-label={`${monthLabel(c.k, true)}: masuk ${rp(c.in)}, keluar ${rp(c.out)}`}
                className="group flex h-full min-w-0 flex-1 flex-col justify-end">
                <div className={`flex flex-1 items-end justify-center gap-[3px] ${c.full ? '' : 'opacity-50'}`}>
                  <div className={`w-full max-w-[10px] rounded-full transition ${on ? 'bg-emerald-400' : 'bg-emerald-400/35 group-hover:bg-emerald-400/60'}`} style={{ height: `${c.in ? Math.max(3, (c.in / chartMax) * 100) : 0}%` }} />
                  <div className={`w-full max-w-[10px] rounded-full transition ${on ? 'bg-white' : 'bg-white/25 group-hover:bg-white/45'}`} style={{ height: `${c.out ? Math.max(3, (c.out / chartMax) * 100) : 0}%` }} />
                </div>
                <span className={`mt-2 text-center text-[10px] ${on ? 'font-semibold text-text-primary' : 'text-text-secondary'}`}>{MONTHS[Number(c.k.slice(5, 7)) - 1]}</span>
              </button>
            );
          })}
        </div>
        {sel && !sel.full && <p className="mt-3 text-xs text-text-secondary">Batang pudar = belum ada e-statement, angkanya belum lengkap.</p>}
      </section>

      {/* Where it went, where it came from */}
      <section className="inv-rise inv-rise-4 mt-14 grid grid-cols-1 gap-12 sm:grid-cols-2 sm:gap-10">
        <div>
          <h2 className="text-base font-semibold">Per kategori</h2>
          <p className="mt-0.5 text-xs text-text-secondary">Transaksi myBCA. Ketuk buat nyaring daftar.</p>
          {byCat.length === 0 ? <Empty>Belum ada transaksi.</Empty> : (
            <ul className="mt-4 space-y-2">
              {byCat.map(([c, v]) => (
                <li key={c}>
                  <button onClick={() => { setTab('keluar'); setCatFilter(catFilter === c ? null : c); document.getElementById('daftar')?.scrollIntoView({ behavior: 'smooth' }); }}
                    className={`-mx-2 w-[calc(100%+1rem)] rounded-xl px-2 py-1.5 text-left transition hover:bg-white/[0.04] active:scale-[0.99] ${catFilter === c ? 'bg-white/[0.06]' : ''}`}>
                    <div className="flex items-baseline justify-between gap-3 text-sm">
                      <span className={`truncate ${c === UNCAT ? 'text-text-secondary' : 'font-medium'}`}>{c}</span>
                      <span className="shrink-0 tabular-nums">{rp(v)}</span>
                    </div>
                    <div className="mt-1.5 h-1 rounded-full bg-white/[0.05]"><div className="h-full rounded-full" style={{ width: `${(v / emailOut) * 100}%`, background: catColor(c) }} /></div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="space-y-10">
          <div>
            <h2 className="text-base font-semibold">Masuk dari</h2>
            <p className="mt-0.5 text-xs text-text-secondary">{stLive ? 'Mutasi myBCA live' : st ? 'E-statement' : 'Tagihan Siggy yang udah dibayar'}</p>
            {(st ? topIn : billPayers).length ? <People rows={(st ? topIn : billPayers).slice(0, 5)} sign="+" /> : <Empty>Kirim PDF e-statement {monthLabel(month, true)} ke DM Siggy.</Empty>}
          </div>
          <div>
            <h2 className="text-base font-semibold">Keluar ke</h2>
            <p className="mt-0.5 text-xs text-text-secondary">Transaksi myBCA</p>
            {topOut.length ? <People rows={topOut.slice(0, 5)} sign="−" /> : <Empty>Belum ada transaksi.</Empty>}
          </div>
        </div>
      </section>

      {/* Siggy split bills */}
      {monthBills.length > 0 && (
        <section className="mt-14">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <h2 className="text-base font-semibold">Tagihan Siggy</h2>
            <p className="text-xs text-text-secondary">
              <span className="text-emerald-300">{rp(billPaid)}</span> dibayar{billUnpaid > 0 && <> · <span className="text-amber-300">{rp(billUnpaid)}</span> belum</>}
            </p>
          </div>
          <p className="mt-0.5 text-xs text-text-secondary">Patungan yang lu talangin. Bagian lu sendiri gak diitung.</p>
          <ul className="mt-3">
            {(allBills ? monthBills : monthBills.slice(0, 5)).map(b => {
              const paid = sum(b.people.filter(p => p.paid), p => p.amount);
              const total = sum(b.people, p => p.amount);
              const owing = b.people.filter(p => !p.paid);
              return (
                <li key={b.id} className="flex items-center gap-3 py-2.5">
                  <div className="flex shrink-0 -space-x-2">
                    {b.people.slice(0, 3).map((p, i) => <span key={i} className="rounded-full ring-2 ring-[#07070a]"><Initial name={p.name} size={26} /></span>)}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{b.title}</p>
                    <p className="truncate text-xs text-text-secondary">
                      {dayLabel(b.at)} · {owing.length ? <span className="text-amber-300/90">belum: {owing.map(p => p.name).join(', ')}</span> : `${b.people.length} orang, lunas`}
                    </p>
                  </div>
                  <p className="shrink-0 text-right text-sm tabular-nums">
                    <span className="font-semibold text-emerald-300">+{rp(paid)}</span>
                    {owing.length > 0 && <span className="block text-[11px] text-text-secondary">dari {rp(total)}</span>}
                  </p>
                </li>
              );
            })}
          </ul>
          {monthBills.length > 5 && (
            <button onClick={() => setAllBills(v => !v)} className="-ml-3 mt-1 rounded-full px-3 py-1.5 text-xs font-semibold text-accent transition hover:bg-white/[0.05] active:scale-95">
              {allBills ? 'Ringkas' : `Lihat semua ${monthBills.length} tagihan`}
            </button>
          )}
        </section>
      )}

      {/* Transactions */}
      <section id="daftar" className="mt-14 scroll-mt-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex rounded-full bg-white/[0.06] p-1 text-sm">
            <TabBtn on={tab === 'keluar'} onClick={() => setTab('keluar')}>myBCA <span className="ml-1 opacity-60">{monthTx.length}</span></TabBtn>
            <TabBtn on={tab === 'mutasi'} onClick={() => setTab('mutasi')}>Mutasi lengkap <span className="ml-1 opacity-60">{st ? st.rows.length : 0}</span></TabBtn>
          </div>
          {catFilter && tab === 'keluar' && (
            <button onClick={() => setCatFilter(null)} className="rounded-full bg-accent/15 px-3 py-1.5 text-xs font-semibold text-accent transition active:scale-95">
              {catFilter} ✕
            </button>
          )}
        </div>
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Cari toko, jenis, kategori" type="search"
          className="mt-3 w-full rounded-xl bg-white/[0.06] px-4 py-2.5 text-sm outline-none ring-accent/40 placeholder:text-text-secondary/70 focus:ring-2" />
        {error && <p className="mt-3 rounded-xl bg-red-500/10 px-3 py-2 text-sm text-red-300">{error}</p>}

        {tab === 'keluar' ? (
          days.length === 0 ? <Empty>Gak ada transaksi yang cocok.</Empty> : (
            <div className="mt-4">
              {days.map(([day, rows]) => (
                <div key={day} className="mt-4 first:mt-0">
                  <div className="sticky top-0 z-10 -mx-4 flex items-baseline justify-between bg-[#07070a]/85 px-4 py-2 backdrop-blur">
                    <p className="text-xs font-semibold text-text-secondary">{weekdayLabel(rows[0].at)}</p>
                    <p className="text-xs tabular-nums text-text-secondary">−{rp(sum(rows, t => t.amount))}</p>
                  </div>
                  <ul>
                    {rows.map(t => (
                      <li key={t.id} className="flex items-center gap-3 py-2.5">
                        <Initial name={t.payee} size={36} />
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-medium">{t.payee}</p>
                          <div className="mt-1 flex min-w-0 items-center gap-2">
                            {editing === t.id ? (
                              <CatInput initial={t.category || ''} options={categories} onDone={v => saveCategory(t, v)} onCancel={() => setEditing(null)} />
                            ) : (
                              <CatChip cat={t.category} color={t.category ? catColor(t.category) : undefined} busy={saving === t.id} onClick={() => setEditing(t.id)} />
                            )}
                            <span className="truncate text-xs text-text-secondary">{timeLabel(t.at)} · {t.type}{t.remarks ? ` · "${t.remarks}"` : ''}</span>
                          </div>
                        </div>
                        <p className="shrink-0 text-right text-sm font-semibold tabular-nums">−{rp(t.amount)}</p>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )
        ) : !st ? (
          <Empty>Mutasi lengkap (uang masuk, gesek debit, ATM) muncul setelah Sync BCA jalan, atau setelah PDF e-statement {monthLabel(month, true)} dikirim ke DM Siggy.</Empty>
        ) : listSt.length === 0 ? <Empty>Gak ada baris yang cocok.</Empty> : (
          <ul className="mt-4">
            {listSt.map((r: StRow, i) => (
              <li key={i} className="flex items-center gap-3 py-2.5">
                <Initial name={r.party} size={36} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{r.party}</p>
                  <p className="truncate text-xs text-text-secondary">{dayLabel(r.at)} · {r.desc}</p>
                </div>
                <p className={`shrink-0 text-right text-sm font-semibold tabular-nums ${r.dir === 'in' ? 'text-emerald-300' : ''}`}>
                  {r.dir === 'in' ? '+' : '−'}{rp(r.amount)}
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>

      <p className="mt-16 text-center text-[11px] leading-relaxed text-text-secondary/70">
        myBCA dari email BCA, sinkron tiap 2 menit (terakhir {data.lastSyncMs ? `${dayLabel(data.lastSyncMs)} ${timeLabel(data.lastSyncMs)} WIB` : '—'}).
        <br />Masuk & mutasi lengkap dari e-statement (dicocokin ke ringkasan BCA), atau dari Sync BCA kalau e-statement-nya belum ada.
      </p>
    </div>
  );
}

const SYNC_STATUS: Record<string, string> = { ok: 'berhasil', login_required: 'myBCA belum login', error: 'gagal' };

// Sync BCA: asks the myBCA agent on the owner's PC for a fresh statement.
function SyncBar({ data }: { data: FinanceData }) {
  const router = useRouter();
  const [state, setState] = useState<'idle' | 'busy' | 'sent' | 'fail'>('idle');
  const last = data.lastLiveSync;
  const agent = data.liveSync;
  async function sync() {
    setState('busy');
    try {
      const res = await fetch('/invoice/keuangan/sync', { method: 'POST' });
      if (!res.ok) throw new Error(String(res.status));
      setState('sent');
      // The agent picks it up within seconds; read the page again twice.
      setTimeout(() => router.refresh(), 20_000);
      setTimeout(() => { router.refresh(); setState('idle'); }, 75_000);
    } catch {
      setState('fail');
    }
  }
  const lastTxt = last ? `${dayLabel(last.at)} ${timeLabel(last.at)} WIB · ${SYNC_STATUS[last.status] || last.status}${last.status === 'ok' ? `, ${last.added} baru` : ''}` : 'belum pernah';
  return (
    <div className="inv-rise mt-6 flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-white/[0.04] px-4 py-3">
      <div className="min-w-0 text-xs leading-relaxed text-text-secondary">
        <p>Sync BCA terakhir: <span className={last?.status && last.status !== 'ok' ? 'text-amber-300' : 'text-text-primary'}>{lastTxt}</span></p>
        <p>
          {agent?.agentOnline ? 'Agent nyambung' : agent?.lastPollMs ? `Agent terakhir nongol ${dayLabel(agent.lastPollMs)} ${timeLabel(agent.lastPollMs)} WIB` : 'Agent belum pernah nyambung'}
          {state === 'sent' && ' · diminta, halaman ke-refresh sendiri'}
          {state === 'fail' && <span className="text-red-300"> · gagal minta sync, coba lagi</span>}
        </p>
      </div>
      <button onClick={sync} disabled={state === 'busy' || state === 'sent'}
        className="shrink-0 rounded-full bg-accent px-4 py-1.5 text-sm font-semibold text-black transition active:scale-95 disabled:opacity-50">
        {state === 'busy' ? 'Minta…' : state === 'sent' ? 'Diminta' : 'Sync BCA'}
      </button>
    </div>
  );
}

function People({ rows, sign }: { rows: [string, number][]; sign: '+' | '−' }) {
  return (
    <ul className="mt-3 space-y-1">
      {rows.map(([name, v]) => (
        <li key={name} className="flex items-center gap-3 py-1.5">
          <Initial name={name} size={30} />
          <span className="min-w-0 flex-1 truncate text-sm">{name}</span>
          <span className={`shrink-0 text-sm tabular-nums ${sign === '+' ? 'text-emerald-300' : ''}`}>{sign}{rp(v)}</span>
        </li>
      ))}
    </ul>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="mt-4 text-sm leading-relaxed text-text-secondary">{children}</p>;
}

function TabBtn({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return <button onClick={onClick} className={`rounded-full px-4 py-1.5 font-medium transition active:scale-95 ${on ? 'bg-white text-black' : 'text-text-secondary hover:text-text-primary'}`}>{children}</button>;
}

function CatChip({ cat, color, busy, onClick }: { cat: string | null; color?: string; busy: boolean; onClick: () => void }) {
  return (
    <button onClick={onClick} disabled={busy}
      className={`max-w-[8rem] shrink-0 truncate rounded-full px-2 py-0.5 text-[11px] font-medium transition active:scale-95 disabled:opacity-50 ${cat ? '' : 'bg-white/[0.06] text-text-secondary hover:text-text-primary'}`}
      style={cat && color ? { background: `${color}26`, color } : undefined}>
      {busy ? '…' : cat || '+ kategori'}
    </button>
  );
}

function CatInput({ initial, options, onDone, onCancel }: { initial: string; options: string[]; onDone: (v: string) => void; onCancel: () => void }) {
  const [v, setV] = useState(initial);
  return (
    <form onSubmit={e => { e.preventDefault(); onDone(v); }} className="shrink-0">
      <input autoFocus list="siggy-cats" value={v} onChange={e => setV(e.target.value)} onKeyDown={e => e.key === 'Escape' && onCancel()} onBlur={() => onDone(v)}
        maxLength={40} placeholder="kategori" className="w-28 rounded-full bg-white/10 px-2.5 py-0.5 text-[11px] outline-none ring-2 ring-accent/50" />
      <datalist id="siggy-cats">{options.map(o => <option key={o} value={o} />)}</datalist>
    </form>
  );
}

// Same look as Initial in ../ui, which can't be imported here (ui.tsx pulls in fs).
const AVATAR_COLORS = ['#f59e0b', '#10b981', '#3b82f6', '#ec4899', '#8b5cf6', '#14b8a6', '#ef4444', '#eab308'];
function Initial({ name, size = 36 }: { name: string; size?: number }) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const color = AVATAR_COLORS[h % AVATAR_COLORS.length];
  return (
    <span className="inline-flex shrink-0 items-center justify-center rounded-full font-bold"
      style={{ width: size, height: size, fontSize: size * 0.42, background: `${color}26`, color, boxShadow: `inset 0 0 0 1px ${color}40` }}>
      {(name.trim().replace(/^(PT|CV)\.?\s+/i, '')[0] || '?').toUpperCase()}
    </span>
  );
}

function EstRow({ label, value, tone }: { label: string; value: string; tone?: 'in' }) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <dt className="min-w-0 text-text-secondary">{label}</dt>
      <dd className={`shrink-0 tabular-nums ${tone === 'in' ? 'text-emerald-300' : ''}`}>{value}</dd>
    </div>
  );
}
