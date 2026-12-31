/**
 * INVOICE DM NOTICES
 *
 * When an invoice is created Siggy DMs every participant. Three kinds, told apart by the
 * header, so nobody reads "please pay" on something that costs them nothing (Daffa, 30 Dec 2026):
 *   who has to pay, whose share is already paid (deposit, reward), and who made the bill.
 * When the invoice is deleted those DMs are edited to say it was cancelled, so
 * nobody pays a bill that no longer exists (Daffa, 26 Nov 2026).
 *
 * New invoices store where each DM went in `invoice.dmNotices`
 * ([{ userId, channelId, messageId }]). Invoices made before that have no record,
 * so their DM is found by reading the bot's recent DMs with the person and
 * matching the title, date and creator.
 */

const NEW_INVOICE_HEADER = '🧾 **Invoice Baru!**';
const DEPOSIT_HEADER = '✅ **Lunas, dipotong dari deposit!**';
const PAID_HEADER = '✅ **Udah lunas!**';
const CREATOR_HEADER = '🧾 **Invoice kamu udah jadi!**';
const HEADERS = [NEW_INVOICE_HEADER, DEPOSIT_HEADER, PAID_HEADER, CREATOR_HEADER];
const SEARCH_LIMIT = 100;

const isRealUser = (id) => id && !String(id).startsWith('unknown_');
const rupiah = (n) => (isNaN(n) ? 0 : Number(n)).toLocaleString('id-ID');

const PAY_NOTE = '_Silakan lunasi secepatnya. Terima kasih!_';
const DEPOSIT_NOTE = '_Gak perlu transfer lagi._';
const PAID_NOTE = '_Bagian kamu udah ditandai lunas, gak perlu bayar._';
const CREATOR_NOTE = '_Kamu yang nagih, jadi gak ada yang perlu kamu bayar._';

const TAKEN = 'udah kepotong dari deposit kamu';
const LATER = 'Otomatis ikut ke tagihan kamu berikutnya, atau kepotong pas kamu deposit lagi.';
const CARRIED = 'Udah termasuk kurangan kamu sebelumnya';

const money = (n) => `${n < 0 ? '-' : ''}Rp ${rupiah(Math.abs(n))}`;

/** For whoever made the bill: what it adds up to and how much is still out. */
function creatorText(invoice, row) {
  const rows = invoice.participants || [];
  const others = rows.filter((p) => !p.paid && p.userId !== row.userId);
  return `${CREATOR_HEADER}\n\n` +
    `**${invoice.title || 'Untitled'}**\n` +
    `💰 Total: ${money(rows.reduce((t, p) => t + (Number(p.amount) || 0), 0))}, ${require('./invoice-db.cjs').headcount(invoice)} orang\n` +
    `👤 Bagian kamu sendiri: ${money(row.amount)}\n` +
    `📅 Tanggal: ${invoice.date}\n` +
    (others.length ? `⏳ Yang belum bayar: ${others.length} orang, ${money(others.reduce((t, p) => t + (Number(p.amount) || 0), 0))}\n\n` : '✅ Semuanya udah lunas\n\n') +
    CREATOR_NOTE;
}

/** The share is paid already: nothing to do, and the header has to say so. */
function paidText(invoice, amount, deposit) {
  return `${deposit ? DEPOSIT_HEADER : PAID_HEADER}\n\n` +
    `Invoice: **${invoice.title || 'Untitled'}**\n` +
    `💰 Jumlah: Rp ${rupiah(amount)}\n` +
    (!deposit ? '' : deposit.balance < 0
      ? `💳 Deposit kamu kurang ${money(-deposit.balance)}, ditalangin ${invoice.creator.username} dulu. ${LATER}\n`
      : `💳 Sisa deposit: ${money(deposit.balance)}\n`) +
    `📅 Tanggal: ${invoice.date}\n` +
    `👤 Dibuat oleh: ${invoice.creator.username}\n\n` +
    (deposit ? DEPOSIT_NOTE : PAID_NOTE);
}

/** The DM for one row. deposit = its result from deposit-db applyDeposits, if the person has a deposit. */
function noticeText(invoice, row, deposit = null) {
  if (row.userId && row.userId === invoice.creator?.id) return creatorText(invoice, row);
  if (deposit?.paid) return paidText(invoice, row.amount, deposit);
  if (row.paid) return paidText(invoice, row.amount, null);
  return newInvoiceText(invoice, row.amount, deposit);
}

function newInvoiceText(invoice, amount, deposit = null) {
  const note = deposit && !deposit.split && !deposit.carried
    ? `💰 Deposit kamu tinggal ${money(deposit.balance)}, gak cukup, jadi belum kepotong.\n\n${PAY_NOTE}` : PAY_NOTE;
  return `${NEW_INVOICE_HEADER}\n\n` +
    `Kamu ditambahkan ke invoice: **${invoice.title || 'Untitled'}**\n` +
    (deposit?.split
      ? `💰 Tinggal bayar: **Rp ${rupiah(amount)}**\n💳 Totalnya Rp ${rupiah(amount + deposit.covered)}, yang Rp ${rupiah(deposit.covered)} ${TAKEN}\n`
      : `💰 Jumlah: Rp ${rupiah(amount)}\n${deposit?.carried ? `➕ ${CARRIED}: Rp ${rupiah(deposit.carried)}\n` : ''}`) +
    `📅 Tanggal: ${invoice.date}\n` +
    `👤 Dibuat oleh: ${invoice.creator.username}\n\n` +
    note;
}

const CANCELLED_NOTE = '_Invoice ini udah dihapus sama pembuatnya, gak perlu dibayar._';
const REFUNDED_NOTE = '_Invoice ini udah dihapus sama pembuatnya, deposit kamu balik lagi._';

/** Turn the original DM into the cancelled one, keeping the figures the person saw. */
function cancelledText(original) {
  const header = HEADERS.find((h) => original.startsWith(h));
  return (header ? original.replace(header, '🗑️ **Invoice Dihapus**') : original)
    .replace(/_Silakan lunasi[^\n]*_\s*$/, CANCELLED_NOTE)
    .replace(TAKEN, 'balik lagi ke deposit kamu')
    .replace(CARRIED, 'Yang ini pindah ke tagihan kamu berikutnya')
    .replace(/💳 Deposit kamu kurang [^\n]*\n/, '')
    .replace(PAID_NOTE, CANCELLED_NOTE)
    .replace(CREATOR_NOTE, '_Udah kamu hapus._')
    .replace(DEPOSIT_NOTE, REFUNDED_NOTE)
    .replace(/_Udah lunas, kepotong dari deposit[^\n]*_\s*$/, REFUNDED_NOTE);
}

/** Find the old "Invoice Baru" DM for an invoice that has no stored message id. */
async function findLegacyNotice(client, userId, invoice) {
  const user = await client.users.fetch(userId);
  const dm = await user.createDM();
  const messages = await dm.messages.fetch({ limit: SEARCH_LIMIT });
  const want = [
    NEW_INVOICE_HEADER,
    `invoice: **${invoice.title || 'Untitled'}**`,
    `Tanggal: ${invoice.date}`,
    `Dibuat oleh: ${invoice.creator.username}`,
  ];
  // Newest first; one DM per participant per invoice.
  return messages.find((m) => m.author.id === client.user.id && want.every((w) => m.content.includes(w))) || null;
}

/**
 * Edit every "Invoice Baru" DM of a deleted invoice. Never throws.
 * Returns { edited, missing }.
 */
async function retractInvoiceNotices(client, invoice) {
  let edited = 0;
  let missing = 0;
  if (!client || !invoice) return { edited, missing };
  const stored = new Map((invoice.dmNotices || []).map((n) => [n.userId, n]));
  const seen = new Set();

  for (const p of invoice.participants || []) {
    if (!isRealUser(p.userId) || seen.has(p.userId)) continue;
    seen.add(p.userId);
    try {
      let msg = null;
      const n = stored.get(p.userId);
      if (n) {
        const channel = await client.channels.fetch(n.channelId);
        msg = await channel.messages.fetch(n.messageId).catch(() => null);
      } else {
        msg = await findLegacyNotice(client, p.userId, invoice);
      }
      if (!msg || !HEADERS.some((h) => msg.content.startsWith(h))) { missing++; continue; }
      await msg.edit({ content: cancelledText(msg.content) });
      edited++;
    } catch (err) {
      missing++;
      console.log(`[Invoice DM] Could not retract notice for ${p.username} on ${invoice.id}:`, err.message);
    }
  }
  console.log(`[Invoice DM] ${invoice.id}: ${edited} DM edited, ${missing} not found`);
  return { edited, missing };
}

module.exports = { noticeText, cancelledText, retractInvoiceNotices, findLegacyNotice };
