/**
 * BCA SUGGESTIONS: "money came in, it looks like this unpaid Siggy bill".
 *
 * A live myBCA sync (lib/bca-sync.cjs) finds credits whose amount equals an
 * unpaid share (or everything one person owes) on the owner's own bills. Each
 * becomes one DM to the owner: an embed with the sender and the transfer text,
 * one "Lunasi" button per candidate (max 4) and "Abaikan".
 *
 * Nothing is marked paid until the owner presses a button. The press:
 *  - only counts from BCA_OWNER_ID;
 *  - claims the suggestion in the encrypted ledger first (open -> processing),
 *    so a double click or a second device can't settle it twice;
 *  - re-checks every bill on disk (owner's invoice, same person, same amount,
 *    still unpaid) and settles through invoice-db's locked
 *    markParticipantPaidByIndex, the same writer /bayar's Confirm & Lunasi uses;
 *  - redraws the invoice message and greys out the buttons.
 *
 * Embeds/components are plain Discord API objects (no discord.js builders) so
 * this file can be unit-tested without a Discord client.
 */

const crypto = require('crypto');

const MAX_CANDIDATES = 4;
const KEEP_DAYS = 30;
const PREFIX = 'bcasug|';
const COLORS = { open: 0xf5b700, paid: 0x10b981, ignored: 0x6b7280, processing: 0x3b82f6 };

const rp = (n) => 'Rp' + Math.round(Number(n || 0)).toLocaleString('id-ID');
const clip = (s, n) => { const t = String(s ?? '').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

/** Store one suggestion (from bca-finance.suggestBillMatches) and return its token. */
function saveSuggestion(finance, s, nowMs = Date.now()) {
  const token = crypto.randomBytes(6).toString('hex');
  const c = s.credit;
  const rec = {
    createdAt: nowMs,
    status: 'open',
    credit: { id: c.id || null, amount: c.amount, day: c.day, pending: !!c.pending, party: c.party || null, label: c.label || null, desc: c.desc || null },
    candidates: s.matches.slice(0, MAX_CANDIDATES).map((m) => ({
      name: m.name, nameHit: !!m.nameHit, total: m.total,
      items: m.bills.map((b) => ({ invoiceId: b.id, idx: b.idx, amount: b.amount, title: b.title, name: b.name || m.name })),
    })),
  };
  finance._updateLedger((ledger) => {
    const all = ledger.suggestions || {};
    for (const [k, v] of Object.entries(all)) if (nowMs - v.createdAt > KEEP_DAYS * 86400e3) delete all[k];
    all[token] = rec;
    ledger.suggestions = all;
  });
  return token;
}

/** Transfer text without the sender name and amount the embed already shows. */
function keterangan(credit) {
  const parts = [];
  if (credit.label) parts.push(credit.label);
  const d = String(credit.desc || '');
  const ref = /^(\d{4}\/[A-Z0-9]+\/[A-Z0-9]+)/i.exec(d);
  if (ref) parts.push(`ref ${ref[1]}`);
  else if (d && d !== credit.party) parts.push(d);
  return clip(parts.join(' · ') || '—', 200);
}

function buildEmbed(rec) {
  const c = rec.credit;
  const lines = rec.candidates.map((m, i) => {
    const what = m.items.length > 1 ? `${m.items.length} tagihan (${m.items.map((x) => x.title).join(', ')})` : m.items[0].title;
    const mark = rec.status === 'paid' && rec.chosen === i ? '✅ ' : '';
    return `${mark}**${i + 1}. ${clip(m.name, 40)}**${m.nameHit ? ' · nama cocok' : ''}\n${clip(what, 150)} · ${rp(m.total)}`;
  });
  const statusLine = {
    open: 'Cocok nominal sama tagihan yang belum lunas. Pilih yang bener buat dilunasin, atau Abaikan.',
    processing: 'Lagi dilunasin…',
    paid: rec.resultText || 'Udah dilunasin.',
    ignored: 'Diabaikan, gak ada yang ditandai lunas.',
  }[rec.status] || '';
  return {
    title: `💰 Masuk +${rp(c.amount)}`,
    description: statusLine,
    color: COLORS[rec.status] ?? COLORS.open,
    fields: [
      { name: 'Pengirim', value: clip(c.party || '—', 100), inline: true },
      { name: 'Tanggal', value: c.pending ? 'pending' : c.day, inline: true },
      { name: 'Keterangan', value: keterangan(c), inline: false },
      { name: 'Kandidat tagihan', value: clip(lines.join('\n\n'), 1024) || '—', inline: false },
    ],
    footer: { text: rec.status === 'open' ? 'Cuma saran. Gak ada yang lunas sebelum tombol dipencet.' : 'Saran BCA live sync' },
  };
}

function buildComponents(token, rec) {
  const disabled = rec.status !== 'open';
  const buttons = rec.candidates.map((m, i) => ({
    type: 2,
    style: rec.status === 'paid' && rec.chosen === i ? 3 : disabled ? 2 : 3,
    label: clip(`Lunasi ${i + 1}: ${m.name}`, 80),
    custom_id: `${PREFIX}${token}|${i}`,
    disabled,
  }));
  buttons.push({ type: 2, style: rec.status === 'ignored' ? 4 : 2, label: 'Abaikan', custom_id: `${PREFIX}${token}|x`, disabled });
  return [{ type: 1, components: buttons }];
}

function messageFor(token, rec) {
  return { embeds: [buildEmbed(rec)], components: buildComponents(token, rec), allowedMentions: { parse: [] } };
}

/** Save + build the DM for one suggestion. */
function suggestionMessage(finance, s, nowMs) {
  const token = saveSuggestion(finance, s, nowMs);
  return messageFor(token, finance.loadLedger().suggestions[token]);
}

function defaultDeps() {
  const db = require('../utils/invoice-db.cjs');
  const inv = require('../commands/invoice-simple.cjs');
  return {
    finance: require('./bca-finance.cjs'),
    ownerId: process.env.BCA_OWNER_ID,
    getInvoice: db.getInvoice,
    markPaidByIndex: db.markParticipantPaidByIndex,
    refreshInvoice: (invoiceId, guild) => inv.refreshInvoiceMessage(invoiceId, guild),
    sendPaidNotification: inv.sendPaidNotification,
  };
}

/** Button handler for `bcasug|<token>|<i|x>`. */
async function handleButton(interaction, deps = defaultDeps()) {
  const [, token, choice] = String(interaction.customId || '').split('|');
  const { finance } = deps;
  if (!deps.ownerId || String(interaction.user?.id) !== String(deps.ownerId)) {
    return interaction.reply({ content: '❌ Tombol ini cuma buat pemilik rekening.', ephemeral: true });
  }
  const ignore = choice === 'x';
  const pick = ignore ? null : Number(choice);

  // Claim first, synchronously (load -> mutate -> save with no await between):
  // the second click finds it no longer open.
  const claim = finance._updateLedger((ledger) => {
    const rec = ledger.suggestions?.[token];
    if (!rec) return { missing: true };
    if (rec.status !== 'open') return { rec, stale: true };
    if (!ignore && !(Number.isInteger(pick) && pick >= 0 && pick < rec.candidates.length)) return { rec, bad: true };
    rec.status = ignore ? 'ignored' : 'processing';
    rec.chosen = ignore ? null : pick;
    rec.resolvedAt = Date.now();
    return { rec: JSON.parse(JSON.stringify(rec)) };
  });
  if (claim.missing) return interaction.reply({ content: '❌ Saran ini udah gak ada (lebih dari 30 hari).', ephemeral: true });
  if (claim.bad) return interaction.reply({ content: '❌ Tombolnya gak dikenal.', ephemeral: true });
  if (claim.stale) return interaction.update(messageFor(token, claim.rec));
  if (ignore) return interaction.update(messageFor(token, claim.rec));

  const settled = [];
  try {
    return await settle(interaction, deps, token, claim.rec, pick, settled);
  } catch (e) {
    console.error('[BCA suggest] settle failed:', e.message);
    // Nothing settled yet: reopen so the buttons work again. Something settled:
    // keep it closed, the bills on disk are the truth.
    const rec = finance._updateLedger((ledger) => {
      const r = ledger.suggestions[token];
      if (settled.length) { r.status = 'paid'; r.resultText = `⚠️ Sebagian dilunasin (${settled.length}), terus error. Cek invoice-nya.`; }
      else { r.status = 'open'; r.chosen = null; }
      return JSON.parse(JSON.stringify(r));
    });
    const msg = messageFor(token, rec);
    return (interaction.deferred || interaction.replied ? interaction.editReply(msg) : interaction.update(msg)).catch(() => {});
  }
}

async function settle(interaction, deps, token, rec0, pick, settled) {
  await interaction.deferUpdate();
  const guildOf = (id) => interaction.client?.guilds?.cache?.get(id);
  const final = await settleCore(deps, token, rec0, pick, settled, guildOf);
  return interaction.editReply(messageFor(token, final));
}

/** Mark one candidate's bills paid, redraw them, learn the payer. Returns the saved record. */
async function settleCore(deps, token, rec0, pick, settled, guildOf, prefix = '', reopenIfNone = false) {
  const { finance } = deps;
  const cand = rec0.candidates[pick];
  const skipped = [];
  const touched = new Map(); // invoiceId -> participant list
  for (const it of cand.items) {
    const inv = deps.getInvoice(it.invoiceId);
    const p = inv?.participants?.[it.idx];
    if (!inv || String(inv.creator?.id) !== String(deps.ownerId)) { skipped.push(`${it.title}: invoice gak ketemu`); continue; }
    // Compare with the participant's own name: the candidate may be the canonical name of an alias.
    if (!p || String(p.username).trim().toLowerCase() !== String(it.name || cand.name).trim().toLowerCase() || Number(p.amount) !== Number(it.amount)) {
      skipped.push(`${it.title}: tagihannya udah berubah`); continue;
    }
    if (p.paid) { skipped.push(`${it.title}: udah lunas duluan`); continue; }
    const r = await deps.markPaidByIndex(it.invoiceId, it.idx);
    if (!r || r.success === false) { skipped.push(`${it.title}: gagal disimpen`); continue; }
    settled.push(it);
    if (!touched.has(it.invoiceId)) touched.set(it.invoiceId, []);
    touched.get(it.invoiceId).push(it.idx);
  }

  for (const [invoiceId, idxs] of touched) {
    const inv = deps.getInvoice(invoiceId);
    const guild = inv && guildOf(inv.guildId);
    if (!guild) continue;
    try { await deps.refreshInvoice(invoiceId, guild); } catch (e) { console.error('[BCA suggest] redraw failed:', e.message); }
    for (const i of idxs) {
      try { await deps.sendPaidNotification(inv, inv.participants[i], guild); } catch (e) { console.error('[BCA suggest] paid notice failed:', e.message); }
    }
  }

  // Next time this bank name pays, it matches this person without the name trick.
  if (settled.length && rec0.credit.party && finance.rememberPayer) {
    try { finance.rememberPayer(rec0.credit.party, cand.name); } catch (e) { console.error('[BCA suggest] remember payer failed:', e.message); }
  }
  const total = settled.reduce((s, it) => s + Number(it.amount || 0), 0);
  const resultText = settled.length
    ? `${prefix}✅ ${cand.name}: ${settled.length} tagihan (${rp(total)}) ditandai lunas.${skipped.length ? `\n⚠️ Dilewat: ${skipped.join('; ')}` : ''}`
    : `⚠️ Gak ada yang dilunasin: ${skipped.join('; ')}`;
  return finance._updateLedger((ledger) => {
    const rec = ledger.suggestions[token];
    // A click that settled nothing stays closed with the reason (the owner saw it); an automatic try
    // that settled nothing goes back to buttons so the owner can still decide.
    if (!settled.length && reopenIfNone) { rec.status = 'open'; rec.chosen = null; delete rec.auto; return JSON.parse(JSON.stringify(rec)); }
    rec.status = 'paid';
    rec.resultText = clip(resultText, 1000);
    return JSON.parse(JSON.stringify(rec));
  });
}

/**
 * One sure match only (whole-word or learned name, exact amount): settle it without a click.
 * Pending (PEND) rows count: myBCA shows every same-day transfer as PEND until it is booked that
 * night, and ingestLiveStatement does not report the booked copy as new, so it cannot settle twice.
 */
function canAutoSettle(s) {
  return s.matches.length === 1 && s.matches[0].sure === true;
}

/**
 * Payment-gateway path: save the suggestion, settle it right away, and return the DM telling the
 * owner what was settled. Anything that is not a single sure match falls back to the Lunasi buttons.
 */
async function autoSettle(deps, s, nowMs, guildOf) {
  const { finance } = deps;
  const token = saveSuggestion(finance, s, nowMs);
  if (!canAutoSettle(s)) return messageFor(token, finance.loadLedger().suggestions[token]);
  const rec0 = finance._updateLedger((ledger) => {
    const rec = ledger.suggestions[token];
    rec.status = 'processing'; rec.chosen = 0; rec.resolvedAt = nowMs; rec.auto = true;
    return JSON.parse(JSON.stringify(rec));
  });
  const settled = [];
  try {
    const final = await settleCore(deps, token, rec0, 0, settled, guildOf, '🤖 Otomatis: ', true);
    return messageFor(token, final);
  } catch (e) {
    console.error('[BCA suggest] auto settle failed:', e.message);
    const rec = finance._updateLedger((ledger) => {
      const r = ledger.suggestions[token];
      if (settled.length) { r.status = 'paid'; r.resultText = `⚠️ Sebagian dilunasin otomatis (${settled.length}), terus error. Cek invoice-nya.`; }
      else { r.status = 'open'; r.chosen = null; }
      return JSON.parse(JSON.stringify(r));
    });
    return messageFor(token, rec);
  }
}

module.exports = { saveSuggestion, suggestionMessage, autoSettle, canAutoSettle, settleCore, defaultDeps, buildEmbed, buildComponents, messageFor, handleButton, keterangan, PREFIX, MAX_CANDIDATES };
