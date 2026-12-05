'use client';

import { useMemo, useState } from 'react';
import type { Bill, FinanceData, StRow, Tx } from './lib';

// WIB helpers. Every timestamp is epoch ms; shift by +7h and read UTC fields.
const WIB = 7 * 3600 * 1000;
const monthOf = (ms: number) => new Date(ms + WIB).toISOString().slice(0, 7);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const MONTHS_LONG = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const monthLabel = (k: string, long = false) => `${(long ? MONTHS_LONG : MONTHS)[Number(k.slice(5, 7)) - 1]}${long ? ' ' + k.slice(0, 4) : " '" + k.slice(2, 4)}`;
const dayLabel = (ms: number) => { const d = new Date(ms + WIB); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; };
const timeLabel = (ms: number) => new Date(ms + WIB).toISOString().slice(11, 16);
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
    const s = new Set<string>([monthOf(Date.now()), ...Object.keys(statements), ...txs.map(t => monthOf(t.at)), ...bills.map(b => monthOf(b.at))]);
    return [...s].sort();
  }, [statements, txs, bills]);
  const [month, setMonth] = useState(months[months.length - 1]);
  const [tab, setTab] = useState<'keluar' | 'mutasi'>('keluar');
  const [q, setQ] = useState('');
  const [catFilter, setCatFilter] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [allBills, setAllBills] = useState(false);

  const st = statements[month];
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
  const outSum = st ? st.summary.outSum : emailOut;

  const categories = useMemo(() => [...new Set(txs.map(t => t.category).filter(Boolean) as string[])].sort(), [txs]);
  // Hash of the name, so a category keeps its colour when others are added.
  const catColor = (c: string) => (c === UNCAT ? '#525252' : CAT_COLORS[[...c].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7) % CAT_COLORS.length]);
  const byCat = groupSum(monthTx, t => t.category || UNCAT, t => t.amount);
  const topIn = groupSum(stIn, r => r.party, r => r.amount).slice(0, 6);
  const topOut = groupSum(monthTx, t => t.payee, t => t.amount).slice(0, 6);

  // Last 12 months for the chart.
  const chart = months.slice(-12).map(k => {
    const s = statements[k];
    const eOut = sum(txs.filter(t => t.ok && monthOf(t.at) === k), t => t.amount);
    const bIn = sum(bills.filter(b => monthOf(b.at) === k).flatMap(b => b.people).filter(p => p.paid), p => p.amount);
    return { k, in: s ? s.summary.inSum : bIn, out: s ? s.summary.outSum : eOut, full: !!s };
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

  return (
    <div className="mx-auto max-w-5xl px-4 pb-16 pt-6 sm:pt-10">
      {/* Header */}
      <header className="inv-rise flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/siggy-girl-happy.png" alt="Siggy" className="h-11 w-11 rounded-full bg-white object-cover ring-2 ring-accent/60" />
          <div>
            <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-accent">Siggy · BCA</p>
            <h1 className="text-2xl font-black tracking-tight">Keuangan</h1>
          </div>
        </div>
        <div className="flex items-center gap-1 rounded-xl border border-white/10 bg-black/30 p-1">
          <button aria-label="Bulan sebelumnya" disabled={idx <= 0} onClick={() => setMonth(months[idx - 1])} className="rounded-lg px-3 py-2 text-sm font-bold disabled:opacity-30 hover:bg-white/10">‹</button>
          <select value={month} onChange={e => setMonth(e.target.value)} className="bg-transparent px-1 text-sm font-bold outline-none">
            {months.slice().reverse().map(k => <option key={k} value={k} className="bg-[#101015]">{monthLabel(k, true)}</option>)}
          </select>
          <button aria-label="Bulan berikutnya" disabled={idx >= months.length - 1} onClick={() => setMonth(months[idx + 1])} className="rounded-lg px-3 py-2 text-sm font-bold disabled:opacity-30 hover:bg-white/10">›</button>
        </div>
      </header>

      {/* Stats */}
      <section className="inv-rise inv-rise-2 mt-6 grid grid-cols-1 gap-3 sm:grid-cols-3">
        {inSum != null ? (
          <Stat label="Masuk" value={rp(inSum)} tone="emerald"
            hint={`${st!.summary.inCount} transaksi · e-statement${billPaid ? ` · ${rp(billPaid)} dari tagihan Siggy` : ''}`} />
        ) : billPaid ? (
          <Stat label="Masuk (sebagian)" value={rp(billPaid)} tone="emerald"
            hint="Dari tagihan Siggy yang udah dibayar. Transfer lain nunggu e-statement." />
        ) : (
          <Stat label="Masuk" value="—" tone="emerald" hint="Belum ada e-statement bulan ini" />
        )}
        <Stat label="Keluar" value={rp(outSum)} tone="rose"
          hint={st ? `${st.summary.outCount} transaksi · e-statement` : `${monthTx.length} transaksi · email myBCA saja`} />
        <Stat label="Selisih" value={net == null ? '—' : `${net >= 0 ? '+' : '−'}${rp(Math.abs(net))}`} tone={net == null ? 'default' : net >= 0 ? 'emerald' : 'rose'}
          hint={net == null ? 'Butuh e-statement' : st?.summary.closing != null ? `Saldo akhir ${rp(st.summary.closing)}` : undefined} />
      </section>

      {/* Chart */}
      <section className="inv-rise inv-rise-3 inv-card mt-4 rounded-2xl p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-bold">12 bulan terakhir</h2>
          <div className="flex items-center gap-3 text-[11px] text-text-secondary">
            <span className="flex items-center gap-1.5"><i className="h-2 w-2 rounded-sm bg-emerald-400" /> Masuk</span>
            <span className="flex items-center gap-1.5"><i className="h-2 w-2 rounded-sm bg-rose-400" /> Keluar</span>
            <span className="flex items-center gap-1.5"><i className="h-2 w-2 rounded-sm border border-dashed border-white/50" /> Belum ada e-statement</span>
          </div>
        </div>
        <div className="mt-4 flex h-44 items-end gap-1.5 sm:gap-2.5">
          {chart.map(c => (
            <button key={c.k} onClick={() => setMonth(c.k)} title={`${monthLabel(c.k, true)}: masuk ${rp(c.in)}, keluar ${rp(c.out)}`}
              className={`group flex h-full min-w-0 flex-1 flex-col justify-end rounded-lg px-0.5 pb-1 transition ${c.k === month ? 'bg-white/[0.07]' : 'hover:bg-white/[0.04]'}`}>
              <div className="flex h-full items-end justify-center gap-0.5 sm:gap-1">
                <div className={`w-1/2 max-w-[18px] rounded-t ${c.full ? 'bg-emerald-400/90' : 'border border-b-0 border-dashed border-emerald-400/70 bg-emerald-400/15'}`} style={{ height: `${(c.in / chartMax) * 100}%` }} />
                <div className={`w-1/2 max-w-[18px] rounded-t ${c.full ? 'bg-rose-400/90' : 'border border-b-0 border-dashed border-rose-400/70 bg-rose-400/15'}`} style={{ height: `${(c.out / chartMax) * 100}%` }} />
              </div>
              <span className={`mt-1.5 truncate text-center text-[10px] ${c.k === month ? 'font-bold text-text-primary' : 'text-text-secondary'}`}>{monthLabel(c.k)}</span>
            </button>
          ))}
        </div>
      </section>

      {/* Breakdown */}
      <section className="inv-rise inv-rise-4 mt-4 grid grid-cols-1 gap-3 md:grid-cols-3">
        <Card title="Keluar per kategori" aside="email myBCA">
          {byCat.length === 0 ? <Empty>Belum ada transaksi.</Empty> : (
            <>
              <div className="flex h-2.5 overflow-hidden rounded-full bg-white/5">
                {byCat.map(([c, v]) => <div key={c} style={{ width: `${(v / emailOut) * 100}%`, background: catColor(c) }} />)}
              </div>
              <ul className="mt-3 space-y-1.5">
                {byCat.map(([c, v]) => (
                  <li key={c}>
                    <button onClick={() => { setTab('keluar'); setCatFilter(catFilter === c ? null : c); }}
                      className={`flex w-full items-center gap-2 rounded-lg px-1.5 py-1 text-left text-sm transition hover:bg-white/5 ${catFilter === c ? 'bg-white/[0.07]' : ''}`}>
                      <i className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: catColor(c) }} />
                      <span className={`min-w-0 flex-1 truncate ${c === UNCAT ? 'italic text-text-secondary' : ''}`}>{c}</span>
                      <span className="tabular-nums text-text-secondary">{rp(v)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </Card>
        <Card title="Masuk paling gede dari" aside={st ? 'e-statement' : 'tagihan Siggy'}>
          {st ? <Ranked rows={topIn} tone="emerald" />
            : billPayers.length ? <Ranked rows={billPayers} tone="emerald" />
            : <Empty>Kirim PDF e-statement {monthLabel(month, true)} ke DM Siggy.</Empty>}
        </Card>
        <Card title="Keluar paling gede ke" aside="email myBCA">
          {topOut.length === 0 ? <Empty>Belum ada transaksi.</Empty> : <Ranked rows={topOut} tone="rose" />}
        </Card>
      </section>

      {/* Siggy split bills */}
      {monthBills.length > 0 && (
        <section className="inv-card mt-4 rounded-2xl">
          <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-white/5 p-3 sm:p-4">
            <h2 className="text-sm font-bold">Tagihan Siggy <span className="ml-1 font-normal text-text-secondary">{monthBills.length}</span></h2>
            <p className="text-xs text-text-secondary">
              Dibayar balik <b className="text-emerald-300">{rp(billPaid)}</b>
              {billUnpaid > 0 && <> · belum <b className="text-amber-300">{rp(billUnpaid)}</b></>}
              <span className="hidden sm:inline"> · bagian lu gak diitung</span>
            </p>
          </div>
          <ul className="divide-y divide-white/5">
            {(allBills ? monthBills : monthBills.slice(0, 6)).map(b => {
              const paid = sum(b.people.filter(p => p.paid), p => p.amount);
              const total = sum(b.people, p => p.amount);
              const owing = b.people.filter(p => !p.paid);
              return (
                <li key={b.id} className="flex items-center gap-3 px-3 py-2.5 sm:px-4">
                  <div className="w-12 shrink-0 text-center"><p className="text-xs font-bold">{dayLabel(b.at)}</p></div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold">{b.title}</p>
                    <p className="truncate text-xs text-text-secondary">
                      {owing.length ? `Belum: ${owing.map(p => `${p.name} ${rpShort(p.amount)}`).join(', ')}` : `${b.people.length} orang, lunas semua`}
                    </p>
                  </div>
                  <p className={`shrink-0 text-right text-sm font-bold tabular-nums ${owing.length ? 'text-amber-300' : 'text-emerald-300'}`}>
                    +{rpShort(paid)}{owing.length ? <span className="font-normal text-text-secondary">/{rpShort(total)}</span> : null}
                  </p>
                </li>
              );
            })}
          </ul>
          {monthBills.length > 6 && (
            <button onClick={() => setAllBills(v => !v)} className="w-full border-t border-white/5 py-2.5 text-xs font-bold text-text-secondary hover:text-text-primary">
              {allBills ? 'Ringkas' : `Lihat semua ${monthBills.length} tagihan`}
            </button>
          )}
        </section>
      )}

      {/* Transactions */}
      <section className="inv-card mt-4 rounded-2xl">
        <div className="flex flex-wrap items-center gap-2 border-b border-white/5 p-3 sm:p-4">
          <div className="flex rounded-xl bg-black/30 p-1 text-sm font-bold">
            <TabBtn on={tab === 'keluar'} onClick={() => setTab('keluar')}>Keluar myBCA <span className="ml-1 text-text-secondary">{monthTx.length}</span></TabBtn>
            <TabBtn on={tab === 'mutasi'} onClick={() => setTab('mutasi')}>Mutasi lengkap <span className="ml-1 text-text-secondary">{st ? st.rows.length : 0}</span></TabBtn>
          </div>
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Cari nama, jenis, kategori…"
            className="min-w-0 flex-1 rounded-xl border border-white/10 bg-black/30 px-3 py-2 text-sm outline-none focus:border-accent/50" />
          {catFilter && tab === 'keluar' && (
            <button onClick={() => setCatFilter(null)} className="rounded-xl bg-white/10 px-3 py-2 text-xs font-bold hover:bg-white/15">
              {catFilter} ✕
            </button>
          )}
        </div>
        {error && <p className="mx-4 mt-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-300">{error}</p>}

        {tab === 'keluar' ? (
          listTx.length === 0 ? <div className="p-6"><Empty>Gak ada transaksi yang cocok.</Empty></div> : (
            <ul className="divide-y divide-white/5">
              {listTx.map(t => (
                <li key={t.id} className="flex items-center gap-3 px-3 py-2.5 sm:px-4">
                  <div className="w-12 shrink-0 text-center">
                    <p className="text-xs font-bold">{dayLabel(t.at)}</p>
                    <p className="text-[10px] text-text-secondary">{timeLabel(t.at)}</p>
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold">{t.payee}</p>
                    <p className="truncate text-xs text-text-secondary">{t.type}{t.remarks ? ` · "${t.remarks}"` : ''}</p>
                  </div>
                  <div className="hidden shrink-0 sm:block">
                    {editing === t.id ? (
                      <CatInput initial={t.category || ''} options={categories} onDone={v => saveCategory(t, v)} onCancel={() => setEditing(null)} />
                    ) : (
                      <CatChip cat={t.category} color={t.category ? catColor(t.category) : undefined} busy={saving === t.id} onClick={() => setEditing(t.id)} />
                    )}
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1 sm:w-28">
                    <p className="text-right text-sm font-bold tabular-nums text-rose-300">−{rpShort(t.amount)}</p>
                    <div className="sm:hidden">
                      {editing === t.id ? (
                        <CatInput initial={t.category || ''} options={categories} onDone={v => saveCategory(t, v)} onCancel={() => setEditing(null)} />
                      ) : (
                        <CatChip cat={t.category} color={t.category ? catColor(t.category) : undefined} busy={saving === t.id} onClick={() => setEditing(t.id)} compact />
                      )}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )
        ) : !st ? (
          <div className="p-6"><Empty>Mutasi lengkap (uang masuk, gesek debit, ATM) muncul setelah PDF e-statement {monthLabel(month, true)} dikirim ke DM Siggy. E-statement baru terbit setelah bulannya selesai.</Empty></div>
        ) : listSt.length === 0 ? <div className="p-6"><Empty>Gak ada baris yang cocok.</Empty></div> : (
          <ul className="divide-y divide-white/5">
            {listSt.map((r: StRow, i) => (
              <li key={i} className="flex items-center gap-3 px-3 py-2.5 sm:px-4">
                <p className="w-12 shrink-0 text-center text-xs font-bold">{dayLabel(r.at)}</p>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold">{r.party}</p>
                  <p className="truncate text-xs text-text-secondary">{r.desc}</p>
                </div>
                <p className={`w-24 shrink-0 text-right text-sm font-bold tabular-nums sm:w-28 ${r.dir === 'in' ? 'text-emerald-300' : 'text-rose-300'}`}>
                  {r.dir === 'in' ? '+' : '−'}{rpShort(r.amount)}
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>

      <p className="mt-6 text-center text-[11px] leading-relaxed text-text-secondary/70">
        Keluar myBCA dari email BCA ke artelamon (sinkron tiap 2 menit, terakhir {data.lastSyncMs ? `${dayLabel(data.lastSyncMs)} ${timeLabel(data.lastSyncMs)} WIB` : '—'}).
        Masuk &amp; mutasi lengkap dari e-statement, dicocokin ke ringkasan BCA.
      </p>
    </div>
  );
}

function Stat({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone: 'emerald' | 'rose' | 'default' }) {
  const color = { emerald: 'text-emerald-300', rose: 'text-rose-300', default: 'text-text-primary' }[tone];
  return (
    <div className="inv-card rounded-2xl p-4">
      <p className="text-[11px] font-medium uppercase tracking-wider text-text-secondary">{label}</p>
      <p className={`mt-1.5 text-2xl font-black tracking-tight tabular-nums ${color}`}>{value}</p>
      {hint && <p className="mt-0.5 text-xs text-text-secondary">{hint}</p>}
    </div>
  );
}

function Card({ title, aside, children }: { title: string; aside?: string; children: React.ReactNode }) {
  return (
    <div className="inv-card rounded-2xl p-4">
      <div className="mb-3 flex items-baseline justify-between gap-2">
        <h2 className="text-sm font-bold">{title}</h2>
        {aside && <span className="text-[10px] uppercase tracking-wider text-text-secondary">{aside}</span>}
      </div>
      {children}
    </div>
  );
}

function Ranked({ rows, tone }: { rows: [string, number][]; tone: 'emerald' | 'rose' }) {
  const max = Math.max(1, ...rows.map(r => r[1]));
  return (
    <ul className="space-y-2">
      {rows.map(([name, v]) => (
        <li key={name}>
          <div className="flex items-baseline justify-between gap-2 text-sm">
            <span className="min-w-0 truncate">{name}</span>
            <span className="shrink-0 tabular-nums text-text-secondary">{rp(v)}</span>
          </div>
          <div className="mt-1 h-1 rounded-full bg-white/5">
            <div className={`h-1 rounded-full ${tone === 'emerald' ? 'bg-emerald-400/80' : 'bg-rose-400/80'}`} style={{ width: `${(v / max) * 100}%` }} />
          </div>
        </li>
      ))}
    </ul>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="text-sm leading-relaxed text-text-secondary">{children}</p>;
}

function TabBtn({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return <button onClick={onClick} className={`rounded-lg px-3 py-1.5 transition ${on ? 'bg-white/10 text-text-primary' : 'text-text-secondary hover:text-text-primary'}`}>{children}</button>;
}

function CatChip({ cat, color, busy, onClick, compact }: { cat: string | null; color?: string; busy: boolean; onClick: () => void; compact?: boolean }) {
  return (
    <button onClick={onClick} disabled={busy}
      className={`max-w-[9rem] truncate rounded-full border font-semibold transition disabled:opacity-50 ${compact ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-1 text-xs'} ${cat ? 'border-transparent' : 'border-dashed border-white/20 text-text-secondary hover:border-white/40 hover:text-text-primary'}`}
      style={cat && color ? { background: `${color}22`, color } : undefined}>
      {busy ? '…' : cat || '+ kategori'}
    </button>
  );
}

function CatInput({ initial, options, onDone, onCancel }: { initial: string; options: string[]; onDone: (v: string) => void; onCancel: () => void }) {
  const [v, setV] = useState(initial);
  return (
    <form onSubmit={e => { e.preventDefault(); onDone(v); }} className="flex items-center gap-1">
      <input autoFocus list="siggy-cats" value={v} onChange={e => setV(e.target.value)} onKeyDown={e => e.key === 'Escape' && onCancel()} onBlur={() => onDone(v)}
        maxLength={40} placeholder="kategori" className="w-28 rounded-lg border border-accent/40 bg-black/40 px-2 py-1 text-xs outline-none" />
      <datalist id="siggy-cats">{options.map(o => <option key={o} value={o} />)}</datalist>
    </form>
  );
}
