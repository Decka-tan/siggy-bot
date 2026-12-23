/**
 * BCA NUDGES: the few DMs that ask the owner to do something about his money.
 *
 *   payday    salary landed: move everything above a month's living costs to
 *             savings now; asked again on the next days until it is done.
 *             No sync around the 1st: asks for the balance instead ("gajian 8jt")
 *   big       a payment of Rp300 rb or more: planned, not planned, fronted for
 *             friends, or savings
 *   weekly    Monday morning: what is left of the monthly allowance this week
 *   monthly   last evening of the month: savings against the plan
 *   sync      only with BCA_SYNC_AUTO=1: the myBCA sync has been dead for half a
 *             day (shorter gaps recover by themselves and are not worth a DM)
 *
 * tick() runs every few minutes. What was sent is kept in the encrypted ledger
 * (ledger.nudges), so a restart neither repeats nor loses a message.
 *
 * Every personal number (target, living costs, monthly plan) lives in
 * ledger.goal, never here: this repo is public.
 *   goal = { target, start: 'YYYY-MM', living, fixed, plan: { 'YYYY-MM': n }, monthly, saves: [{ id, at, amount, txId, source }] }
 *   living = allowance per month without FIXED categories; fixed = those categories per month.
 */

const crypto = require('crypto');

const PREFIX = 'nud|';
const DAY_MS = 86400e3;
const WIB_MS = 7 * 3600e3;
const BIG = 300_000;
const SALARY_MIN = 1_000_000; // reimbursements from the same payer are smaller
const FEE_MAX = 6_500; // transfer fee the myBCA email adds to the amount
const ROUND = 10_000;
const MAX_REMINDERS = 3;
const SYNC_DEAD_MS = 12 * 3600e3;
const SYNC_LOST_MS = 6 * 60e3; // longer than a request waits plus a slow login
const KEEP_MS = 120 * DAY_MS;
const SAVINGS = 'Tabungan';
const FIXED = ['Transfer ke Ortu', 'Kos', SAVINGS];

const rp = (n) => 'Rp' + Math.round(Number(n || 0)).toLocaleString('id-ID');
const newId = () => crypto.randomBytes(4).toString('hex');
const wib = (ms) => new Date(ms + WIB_MS);
const dayOf = (ms) => wib(ms).toISOString().slice(0, 10);
const monthOf = (ms) => dayOf(ms).slice(0, 7);
const hourOf = (ms) => wib(ms).getUTCHours();
const daysIn = (k) => { const [y, m] = k.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };
const nextMonth = (k) => { const [y, m] = k.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; };
const MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const monthName = (k) => `${MONTHS[Number(k.slice(5)) - 1]} ${k.slice(0, 4)}`;
const letters = (s) => String(s || '').toUpperCase().replace(/[^A-Z]+/g, ' ').trim();
const clip = (s, n) => { const t = String(s || '').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

const button = (label, id, style = 2) => ({ type: 2, style, label, custom_id: PREFIX + id });
const message = (content, buttons = []) => ({ content, components: buttons.length ? [{ type: 1, components: buttons }] : [], allowedMentions: { parse: [] } });

function stateOf(ledger) {
  const n = ledger.nudges || (ledger.nudges = {});
  n.paydays = n.paydays || [];
  n.big = n.big || [];
  return n;
}

/**
 * Pair records with the bank rows they are about. A pending row gets a new id
 * when it posts and an email row can replace a live one, so: same id first,
 * then the same amount (give or take a transfer fee) within 3 days, each row
 * used once. Map(record -> row).
 */
function pairRows(records, rows) {
  const out = new Map();
  const free = new Set(rows);
  for (const rec of records) {
    const row = rec.txId ? rows.find((r) => r.id === rec.txId) : null;
    if (row && free.delete(row)) out.set(rec, row);
  }
  for (const rec of records) {
    if (out.has(rec)) continue;
    const row = [...free].filter((r) => Math.abs(r.amount - rec.amount) <= FEE_MAX && Math.abs(r.at - rec.at) <= 3 * DAY_MS)
      .sort((a, b) => Math.abs(a.amount - rec.amount) - Math.abs(b.amount - rec.amount))[0];
    if (row) { free.delete(row); out.set(rec, row); }
  }
  return out;
}

// ============ SAVINGS ============

const savedTotal = (goal) => (goal.saves || []).reduce((s, x) => s + x.amount, 0);
const planOf = (goal, k) => (k < goal.start ? 0 : goal.plan?.[k] ?? goal.monthly ?? 0);

function plannedUntil(goal, month) {
  let sum = 0;
  for (let k = goal.start; k <= month; k = nextMonth(k)) sum += planOf(goal, k);
  return sum;
}

/** Month the target is reached when the rest of the plan is kept, or null. */
function finishMonth(goal, month) {
  let have = savedTotal(goal);
  if (have >= goal.target) return month;
  let k = month < goal.start ? goal.start : nextMonth(month);
  for (let i = 0; i < 240; i++, k = nextMonth(k)) {
    have += planOf(goal, k);
    if (have >= goal.target) return k;
  }
  return null;
}

function progressLines(goal, now) {
  const have = savedTotal(goal);
  const month = monthOf(now);
  const lines = [`Terkumpul **${rp(have)}** dari ${rp(goal.target)} (${Math.floor((have / goal.target) * 100)}%).`];
  if (month < goal.start) lines.push(`Mulai dihitung ${monthName(goal.start)}.`);
  else {
    const gap = have - plannedUntil(goal, month);
    lines.push(gap >= 0 ? `✅ Sesuai rencana${gap >= ROUND ? `, lebih ${rp(gap)}` : ''}.` : `⚠️ Telat ${rp(-gap)} dari rencana sampai bulan ini.`);
  }
  const end = finishMonth(goal, month);
  if (end && have < goal.target) lines.push(`Kalau sisanya sesuai rencana, nyampe ${monthName(end)}.`);
  return lines;
}

/** Put one payment (not its merchant: that may be a wallet he also shops with) in or out of savings. */
function markSavings(ledger, txId, on = true) {
  const row = txId && [...ledger.txs, ...(ledger.live?.rows || [])].find((r) => r.id === txId);
  if (!row) return;
  if (on) row.category = SAVINGS;
  else if (row.category === SAVINGS) row.category = null;
  row.categorySource = 'manual';
}

/**
 * Tie goal.saves to the bank: a save noted by button or DM gets its payment
 * once that shows up, and a savings payment nobody noted gets added.
 * Returns { added, changed }.
 */
function collectSaves(ledger, rows, now) {
  const goal = ledger.goal;
  if (!goal) return { added: [], changed: false };
  goal.saves = goal.saves || [];
  const open = stateOf(ledger).paydays.filter((p) => p.status === 'open');
  const askFor = (r) => open.find((p) => r.amount >= p.ask && r.amount - p.ask <= FEE_MAX && dayOf(r.at) >= dayOf(p.at));
  // Without the Tabungan category only large payments can be savings: a noted Rp50 rb must not claim a Rp50 rb lunch.
  const recent = rows.filter((r) => now - r.at <= 45 * DAY_MS && (r.category === SAVINGS || (r.amount >= BIG && !FIXED.includes(r.category))));
  const known = pairRows(goal.saves, recent);
  let changed = false;
  for (const [rec, row] of known) {
    if (rec.txId !== row.id) { rec.txId = row.id; changed = true; }
    if (row.category !== SAVINGS) { markSavings(ledger, row.id); changed = true; }
  }
  const used = new Set(known.values());
  const added = [];
  for (const row of recent) {
    const ask = askFor(row);
    if (used.has(row) || (row.category !== SAVINGS && !ask)) continue;
    const rec = { id: newId(), at: row.at, amount: ask ? ask.ask : row.amount, txId: row.id, source: 'bank' };
    goal.saves.push(rec);
    markSavings(ledger, row.id);
    added.push(rec);
  }
  if (added.length) for (const p of open) p.status = 'done';
  return { added, changed: changed || added.length > 0 };
}

// ============ ALLOWANCE ============

/** Own spending this month that the allowance covers: no fixed costs, no money fronted for friends. */
function livingSpend(finance, ledger, now) {
  const rows = finance.spendRows(ledger).filter((r) => monthOf(r.at) === monthOf(now));
  const shares = finance.friendsShares(ledger);
  const fronted = new Set(pairRows(stateOf(ledger).big.filter((b) => b.answer === 'front'), rows).values());
  const byCat = new Map();
  let total = 0;
  for (const r of rows) {
    if (FIXED.includes(r.category) || fronted.has(r)) continue;
    const own = r.amount - (shares.get(r.id)?.friends || 0);
    total += own;
    byCat.set(r.category || 'Belum dikategoriin', (byCat.get(r.category || 'Belum dikategoriin') || 0) + own);
  }
  return { total, top: [...byCat].sort((a, b) => b[1] - a[1])[0] || null };
}

function weeklyText(finance, ledger, now) {
  const goal = ledger.goal;
  const { total, top } = livingSpend(finance, ledger, now);
  const left = goal.living - total;
  const days = daysIn(monthOf(now)) - Number(dayOf(now).slice(8)) + 1;
  const used = `Bulan ini kepake ${rp(total)} dari ${rp(goal.living)}, di luar ortu sama kos.${top ? ` Paling banyak: ${top[0]} ${rp(top[1])}.` : ''}`;
  if (left <= 0) return `📅 **Jatah bulan ini udah lewat ${rp(-left)}**, masih ${days} hari lagi. Tahan yang gak wajib dulu.\n${used}`;
  const n = Math.min(7, days);
  return `📅 **Jatah ${n === 7 ? 'minggu ini' : `${n} hari sampai akhir bulan`}: ${rp((left / days) * n)}**, sekitar ${rp(left / days)} sehari.\n${used}`;
}

// ============ WHAT IS DUE ============

const payButtons = (p) => [button('Udah dipindahin', `pay|${p.id}|done`, 3), button('Lewatin bulan ini', `pay|${p.id}|skip`)];
const bigButtons = (b) => [
  button('Masuk rencana', `big|${b.id}|yes`, 3), button('Di luar rencana', `big|${b.id}|no`, 4),
  button('Nalangin temen', `big|${b.id}|front`), button('Ini tabungan', `big|${b.id}|save`),
];

/** Salary credits of the last days that no payday message covered yet. */
function newSalary(finance, ledger, now) {
  const found = finance.salaryPayer(ledger);
  if (!found) return [];
  const payer = letters(found.payer);
  // A phone notification without a readable sender counts when it lands around payday and is salary-sized.
  const usual = [...found.paid.values()].sort((a, b) => b.at - a.at)[0].amount;
  const looksPaid = (r) => { const d = Number(dayOf(r.at).slice(8)); return r.named === false && r.amount >= usual / 2 && (d <= 3 || d >= daysIn(monthOf(r.at)) - 1); };
  const credits = [...finance.liveView(ledger), ...finance.notifRows(ledger)].filter((r) => r.dir === 'in' && r.amount >= SALARY_MIN && now - r.at <= 5 * DAY_MS
    && (` ${letters(`${r.party || ''} ${r.desc || ''}`)} `.includes(` ${payer} `) || looksPaid(r)));
  const paydays = stateOf(ledger).paydays;
  const seen = new Set(pairRows(paydays.flatMap((p) => p.credits), credits).values());
  // "gajian <balance>" already counted whatever had landed by that day.
  const told = (r) => paydays.some((p) => p.manual && dayOf(r.at) <= dayOf(p.at) && p.at - r.at <= 5 * DAY_MS);
  return credits.filter((r) => !seen.has(r) && !told(r));
}

/** The payday record and its DM for a given balance. */
function paydayAsk(goal, balance, now, credits = [], { guess = false, manual = false } = {}) {
  const keep = goal.living + goal.fixed;
  const ask = Math.max(0, Math.floor((balance - keep) / ROUND) * ROUND);
  const plan = planOf(goal, monthOf(now));
  const p = { id: newId(), at: now, credits: credits.map((c) => ({ txId: c.id, amount: c.amount, at: c.at })), manual, ask, status: ask ? 'open' : 'none', reminders: 0, lastAt: now };
  const head = credits.length ? `💰 **Gaji masuk ${rp(credits.reduce((s, c) => s + c.amount, 0))}.** Saldo lu ${rp(balance)}.` : `💰 **Gajian.** Saldo lu ${rp(balance)}.`;
  const short = plan > ask ? `\nRencana bulan ini ${rp(plan)}, jadi kurang ${rp(plan - ask)}.` : '';
  const body = ask
    ? `Sisain ${rp(keep)} buat hidup sebulan (harian, kos, ortu).\n**Pindahin ${rp(ask)} ke tabungan sekarang**, sebelum kepake.${short}`
    : `Hidup sebulan butuh ${rp(keep)}, jadi bulan ini gak ada yang bisa ditabung.${short}`;
  const check = guess ? '\n-# Saldonya perkiraan. Kalau beda, bales `gajian <saldo>`, gw itung ulang.' : '';
  const commit = (l) => { const s = stateOf(l); for (const x of s.paydays) if (x.status === 'open') x.status = 'replaced'; s.paydays.push(p); };
  return { msg: message(`${head}\n${body}${check}`, ask ? payButtons(p) : []), commit };
}

/**
 * Everything to send now: [{ msg, commit(ledger) }]. commit runs only after the
 * DM went out, so a failed send is tried again on the next tick.
 */
function due(finance, ledger, now, { agentOnline = false, autoSync = false } = {}) {
  const out = [];
  const goal = ledger.goal;
  const n = stateOf(ledger);
  const hour = hourOf(now);
  const today = dayOf(now);
  const month = monthOf(now);
  const awake = hour >= 8 && hour < 22;
  const rows = finance.spendRows(ledger);

  if (goal && awake) {
    const credits = newSalary(finance, ledger, now);
    const est = credits.length ? finance.estimateBalance(now, ledger) : null;
    if (est?.source === 'live') {
      out.push(paydayAsk(goal, est.estimate, now, credits, { guess: now - est.liveAt >= 6 * 3600e3 }));
    } else if (credits.length) {
      // No bank balance to add the salary to: any amount to save would be made up.
      if (n.payAsk !== today) {
        out.push({
          msg: message(`💰 **Gaji masuk ${rp(credits.reduce((s, c) => s + c.amount, 0))}.** Saldo lu sekarang gw gak tau, mutasinya udah lama gak kebaca. Bales \`gajian <saldo sekarang>\`, contoh \`gajian 8jt\`, atau \`sync\`, nanti gw itungin yang harus dipindahin ke tabungan.`),
          commit: (l) => { stateOf(l).payAsk = today; },
        });
      }
    } else if (hour >= 9) {
      const p = n.paydays.find((x) => x.status === 'open' && x.reminders < MAX_REMINDERS && dayOf(x.lastAt) < today);
      if (p) {
        out.push({
          msg: message(`⏰ Gw belum liat ${rp(p.ask)} pindah ke tabungan. Pindahin sekarang, atau pencet kalau udah.`, payButtons(p)),
          commit: (l) => { const x = stateOf(l).paydays.find((y) => y.id === p.id); if (x) { x.reminders++; x.lastAt = now; } },
        });
      }
      // Payday, but nobody synced: he has to say it himself.
      const okAt = ledger.lastLiveSync?.okAt || 0;
      if (Number(today.slice(8)) <= 3 && hour >= 12 && now - okAt >= 6 * 3600e3 && n.payAsk !== today && !n.paydays.some((x) => now - x.at <= 5 * DAY_MS)) {
        out.push({
          msg: message('💰 **Udah gajian?** Kalau udah, bales `gajian <saldo sekarang>`, contoh `gajian 8jt`, nanti gw itungin yang harus dipindahin ke tabungan. Bales `sync` juga bisa, gw baca sendiri dari myBCA.'),
          commit: (l) => { stateOf(l).payAsk = today; },
        });
      }
    }
  }

  // Only recent payments: turning this on must not ask about old ones.
  const bigRows = rows.filter((r) => r.amount >= BIG && now - r.at <= 2 * DAY_MS && !FIXED.includes(r.category));
  const asked = new Set(pairRows(n.big, bigRows).values());
  const saved = new Set(pairRows(goal?.saves || [], bigRows).values());
  for (const r of bigRows) {
    if (asked.has(r) || saved.has(r)) continue;
    const b = { id: newId(), txId: r.id, amount: r.amount, at: r.at, name: clip(r.name, 60), askedAt: now, answer: null };
    out.push({
      msg: message(`🧾 **${rp(r.amount)}** ke ${b.name || 'tanpa nama'}. Ini masuk rencana?`, bigButtons(b)),
      commit: (l) => { stateOf(l).big.push(b); },
    });
  }

  if (goal && wib(now).getUTCDay() === 1 && hour >= 9 && awake && n.weekly !== today) {
    out.push({ msg: message(weeklyText(finance, ledger, now)), commit: (l) => { stateOf(l).weekly = today; } });
  }

  if (goal && month >= goal.start && Number(today.slice(8)) === daysIn(month) && hour >= 20 && n.monthly !== month) {
    const inMonth = (x) => monthOf(x.at) === month;
    const put = (goal.saves || []).filter(inMonth).reduce((s, x) => s + x.amount, 0);
    const extra = n.big.filter((b) => b.answer === 'no' && inMonth(b));
    const lines = [`💍 **Tabungan nikah, ${monthName(month)}**`, `Bulan ini masuk ${rp(put)}, rencananya ${rp(planOf(goal, month))}.`, ...progressLines(goal, now)];
    if (extra.length) lines.push(`Belanja di luar rencana: ${extra.length}x, ${rp(extra.reduce((s, b) => s + b.amount, 0))}.`);
    out.push({ msg: message(lines.join('\n')), commit: (l) => { stateOf(l).monthly = month; } });
  }

  // He was promised an answer to his `sync`, and none came (agent down, bot restarted, upload lost).
  if (ledger.syncAsk && now - ledger.syncAsk >= SYNC_LOST_MS) {
    out.push({ msg: message('❌ Hasil sync BCA yang lu minta gak nyampe. Bales `sync` buat coba lagi.'), commit: (l) => { l.syncAsk = null; } });
  }

  const sync = ledger.lastLiveSync;
  if (autoSync && sync && awake) {
    // login_required already has its own DM (bca-sync.cjs).
    const failing = sync.status === 'error' && now - (sync.failingSince || now) >= SYNC_DEAD_MS;
    const silent = sync.status === 'ok' && !agentOnline && now - (sync.okAt || sync.at) >= 36 * 3600e3;
    const nearPayday = Number(today.slice(8)) <= 3 || Number(today.slice(8)) >= daysIn(month) - 1;
    if ((failing || silent) && now - (n.syncAt || 0) >= (nearPayday ? 1 : 3) * DAY_MS) {
      const at = wib(sync.okAt || sync.failingSince || sync.at);
      const since = `${at.getUTCDate()} ${MONTHS[at.getUTCMonth()].slice(0, 3)} ${String(at.getUTCHours()).padStart(2, '0')}.${String(at.getUTCMinutes()).padStart(2, '0')}`;
      const why = failing
        ? 'myBCA nolak login otomatis gw. Biasanya nyambung lagi sendiri, gw coba terus.'
        : 'Agent myBCA di VPS gak nyambung, perlu dicek.';
      out.push({
        msg: message(`🔌 **Mutasi BCA terakhir kebaca ${since}.** ${why}\nSelama ini mati, uang masuk sama gesek kartu gak kebaca.`),
        commit: (l) => { stateOf(l).syncAt = now; },
      });
    }
  }
  return out;
}

let running = false;

/**
 * Send what is due. deps: { finance, send(message) -> Promise, sync? (bca-sync),
 * now? }. Returns how many went out.
 */
async function tick({ finance, send, sync, now = Date.now() }) {
  if (running || !finance.enabled()) return 0;
  running = true;
  try {
    let sent = 0;
    // Saved money first, so a finished transfer is confirmed instead of chased.
    const ledger = finance.loadLedger();
    if (collectSaves(ledger, finance.spendRows(ledger), now).changed) {
      const { added } = finance._updateLedger((l) => collectSaves(l, finance.spendRows(l), now));
      if (added.length) {
        await send(message([`✅ Kebaca ${rp(added.reduce((s, x) => s + x.amount, 0))} pindah ke tabungan.`, ...progressLines(finance.loadLedger().goal, now)].join('\n')));
        sent++;
      }
    }
    for (const item of due(finance, finance.loadLedger(), now, { agentOnline: !!sync?.status(now).agentOnline, autoSync: !!sync?.autoSync() })) {
      await send(item.msg);
      finance._updateLedger((l) => {
        item.commit(l);
        const s = stateOf(l);
        s.big = s.big.filter((b) => now - b.at <= KEEP_MS);
        s.paydays = s.paydays.filter((p) => now - p.at <= KEEP_MS);
      });
      sent++;
    }
    return sent;
  } finally {
    running = false;
  }
}

// ============ BUTTONS ============

/** `nud|pay|<id>|done|skip` and `nud|big|<id>|yes|no|front|save`. Owner only. */
async function handleButton(interaction, { finance = require('./bca-finance.cjs'), now = Date.now() } = {}) {
  if (!finance.isOwner(interaction.user?.id)) return interaction.reply({ content: '❌ Tombol ini cuma buat pemilik rekening.', ephemeral: true });
  const [, kind, id, choice] = String(interaction.customId || '').split('|');
  const before = String(interaction.message?.content || '').split('\n')[0];
  const done = (text) => interaction.update(message(`${before}\n${text}`));

  if (kind === 'pay' && (choice === 'done' || choice === 'skip')) {
    const r = finance._updateLedger((l) => {
      const p = stateOf(l).paydays.find((x) => x.id === id);
      if (!p || p.status !== 'open' || !l.goal) return { stale: true };
      p.status = choice === 'done' ? 'done' : 'skip';
      if (choice === 'done') (l.goal.saves = l.goal.saves || []).push({ id: newId(), at: now, amount: p.ask, txId: null, source: 'button' });
      return { p, goal: l.goal };
    });
    if (r.stale) return done('Udah dijawab sebelumnya.');
    if (choice === 'skip') return done('Oke, bulan ini dilewatin.');
    return done([`✅ Dicatet ${rp(r.p.ask)} masuk tabungan. Kalau nominalnya beda: \`nabung batal\`, terus \`nabung <nominal>\`.`, ...progressLines(r.goal, now)].join('\n'));
  }

  if (kind === 'big' && ['yes', 'no', 'front', 'save'].includes(choice)) {
    const r = finance._updateLedger((l) => {
      const b = stateOf(l).big.find((x) => x.id === id);
      if (!b || b.answer || (choice === 'save' && !l.goal)) return { stale: true };
      b.answer = choice;
      const extra = stateOf(l).big.filter((x) => x.answer === 'no' && monthOf(x.at) === monthOf(b.at));
      if (choice === 'save') {
        (l.goal.saves = l.goal.saves || []).push({ id: newId(), at: b.at, amount: b.amount, txId: b.txId, source: 'button' });
        for (const p of stateOf(l).paydays) if (p.status === 'open') p.status = 'done';
        markSavings(l, b.txId);
      }
      return { b, goal: l.goal, count: extra.length, sum: extra.reduce((s, x) => s + x.amount, 0) };
    });
    if (r.stale) return done('Udah dijawab sebelumnya.');
    if (choice === 'save') {
      return done(['✅ Dicatet sebagai tabungan.', ...progressLines(r.goal, now)].join('\n'));
    }
    if (choice === 'yes') return done('✅ Masuk rencana.');
    if (choice === 'front') return done('🤝 Nalangin temen, gak ngurangin jatah lu.');
    return done(`📝 Di luar rencana. Bulan ini udah ${r.count}x, ${rp(r.sum)}.`);
  }
  return interaction.reply({ content: '❌ Tombolnya gak dikenal.', ephemeral: true });
}

// ============ DM COMMAND ============

function parseRupiah(raw) {
  const m = /^(?:rp\.?\s*)?([\d.,]+)\s*(rb|ribu|k|jt|juta)?$/i.exec(String(raw || '').trim());
  if (!m) return null;
  const mult = { rb: 1e3, ribu: 1e3, k: 1e3, jt: 1e6, juta: 1e6 }[(m[2] || '').toLowerCase()] || 1;
  const n = Math.round(Number(m[1].replace(/[.,](?=\d{3}(?:\D|$))/g, '').replace(',', '.')) * mult);
  return n > 0 && n < 1e11 ? n : null;
}

/** `nabung` = status, `nabung 500rb` = add, `nabung batal` = undo the last one. */
function command(arg, { finance = require('./bca-finance.cjs'), now = Date.now() } = {}) {
  const a = String(arg || '').trim();
  const ledger = finance.loadLedger();
  if (!ledger.goal) return 'Target tabungannya belum diisi.';
  if (!a) {
    const { total } = livingSpend(finance, ledger, now);
    return ['💍 **Tabungan nikah**', ...progressLines(ledger.goal, now), `Jatah harian bulan ini: kepake ${rp(total)} dari ${rp(ledger.goal.living)}.`].join('\n');
  }
  if (/^batal$/i.test(a)) {
    const r = finance._updateLedger((l) => {
      const gone = (l.goal.saves || []).pop() || null;
      if (gone) markSavings(l, gone.txId, false); // or the next tick would add it again
      return { gone, goal: l.goal };
    });
    return r.gone ? [`↩️ ${rp(r.gone.amount)} dihapus dari catatan.`, ...progressLines(r.goal, now)].join('\n') : 'Belum ada catatan tabungan.';
  }
  const amount = parseRupiah(a);
  if (!amount) return 'Formatnya: `nabung`, `nabung 500rb`, atau `nabung batal`.';
  const goal = finance._updateLedger((l) => {
    (l.goal.saves = l.goal.saves || []).push({ id: newId(), at: now, amount, txId: null, source: 'dm' });
    for (const p of stateOf(l).paydays) if (p.status === 'open') p.status = 'done';
    return l.goal;
  });
  return [`✅ Dicatet ${rp(amount)} masuk tabungan.`, ...progressLines(goal, now)].join('\n');
}

/** `gajian 8jt`: salary is in and the balance is now 8 jt. Returns a message with the payday buttons, or text. */
function paydayCommand(arg, { finance = require('./bca-finance.cjs'), now = Date.now() } = {}) {
  const ledger = finance.loadLedger();
  const goal = ledger.goal;
  if (!goal) return 'Target tabungannya belum diisi.';
  const balance = parseRupiah(arg);
  if (!balance) return 'Tulis saldo lu sekarang, contoh `gajian 8jt`.';
  // Keep what is already known to have landed, or the bank's row for it asks again tomorrow.
  const { msg, commit } = paydayAsk(goal, balance, now, newSalary(finance, ledger, now), { manual: true });
  finance._updateLedger(commit);
  return msg;
}

module.exports = { tick, due, handleButton, command, paydayCommand, collectSaves, livingSpend, finishMonth, plannedUntil, parseRupiah, FIXED, SAVINGS };
