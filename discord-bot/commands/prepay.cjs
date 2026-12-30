/**
 * PAYING BEFORE THE BILL. "Bayar duluan" on a nitip card shows what to transfer and opens the DM;
 * the proof sent there goes into the person's deposit with the opener (utils/deposit-db.cjs), and the
 * bill takes it off by itself. So there is no second kind of "paid" to keep in step with the bill.
 *
 * On the BCA owner's nitips a proof that fits counts at once (lib/proof-settle.cjs tryAutoDeposit).
 * Anything else goes to the opener, who takes it in or refuses (commands/deposit-offers.cjs).
 */
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } = require('discord.js');
const N = require('../lib/nitip.cjs');
const D = require('../utils/deposit-db.cjs');

const YELLOW = 0xf5b301;
const md = (s) => String(s || '').replace(/([\\*_~`|<>#[\]()])/g, '\\$1');
const titleOf = (s) => N.activePlaces(s).map((p) => p.name).join(' + ') || 'nitip';

/** What each of these orders still needs: [{ sum, due, unpriced }]. */
const duesOf = (s, orders) => N.dues(s, orders, D.balancesFor(s.creator.id, orders.map((o) => ({ userId: o.userId, name: o.name }))));

/** Keys of the orders that are covered already. The opener's own order never counts: they pay the seller. */
function coveredKeys(s) {
  try {
    const orders = N.people(s).filter((o) => o.userId !== s.creator.id);
    const due = duesOf(s, orders);
    return new Set(orders.filter((_, i) => !due[i].unpriced && due[i].sum > 0 && due[i].due === 0).map((o) => o.key));
  } catch (e) { console.error('[Prepay] could not read the deposits:', e.message); return new Set(); }
}

/** The button on the card. */
async function start(interaction, s) {
  const me = interaction.user;
  const refuse = (content) => interaction.reply({ content, ephemeral: true, allowedMentions: { parse: [] } });
  if (s.status === 'billed') return refuse('Udah jadi tagihan. Bayarnya dari tombol **Bayar** di tagihannya.');
  if (s.status === 'cancelled') return refuse('Nitip ini dibatalin, gak ada yang perlu dibayar.');
  if (me.id === s.creator.id) return refuse('Lo yang nalangin, jadi gak perlu bayar.');
  const order = N.findOrder(s, me.id);
  if (!order || !N.linesOf(s, order).length) return refuse('Lo belum pesen. Klik **Pesen** dulu, baru bayar.');
  const [{ sum, due, unpriced }] = duesOf(s, [order]);
  if (unpriced) return refuse('Ada pesenan lo yang harganya belum ketauan. Bayarnya nanti aja pas tagihannya jadi.');
  if (!due) return refuse(`✅ Pesenan lo **${N.rp(sum)}** udah ketutup deposit. Pas tagihannya jadi, langsung lunas.`);

  await interaction.deferReply({ ephemeral: true }); // the DM below may take longer than Discord waits
  const holder = md(s.creator.username);
  const info = require('../utils/payment-db.cjs').getCreatorPaymentInfo(s.creator.id, s.creator.username);
  if (!info?.number) return interaction.editReply({ content: `<@${s.creator.id}> belum ngisi rekeningnya di Siggy. Tanya langsung ke orangnya ya.`, allowedMentions: { parse: [] } });
  const where = `**${N.rp(due)}** ke ${holder}\n🏦 ${md(info.bank || 'Rekening')} \`${String(info.number).replace(/`/g, '')}\`${info.name ? `\n👤 ${md(info.name)}` : ''}`;
  const rest = due < sum ? `\n-# Pesenannya ${N.rp(sum)}, sisanya dari deposit.` : due > sum ? `\n-# Termasuk kekurangan deposit ${N.rp(due - sum)}.` : '';

  let dm;
  try {
    dm = await me.send({
      content: `💸 **Bayar duluan: ${md(titleOf(s))}**\n\nTransfer ${where}${rest}\n\n📸 Abis itu kirim **screenshot buktinya di sini**. Pas tagihannya jadi, kamu langsung lunas.\n-# Kalau nitipnya batal, uangnya jadi deposit kamu.`,
      allowedMentions: { parse: [] },
    });
  } catch (e) {
    console.log(`[Prepay] DM to ${me.username} failed: ${e.message}`);
    return interaction.editReply({ content: '⚠️ Siggy gak bisa DM lo, padahal buktinya dikirim lewat DM. Nyalain dulu DM dari anggota server di **Privacy Settings** server ini, terus klik **Bayar duluan** lagi.' });
  }
  N.askPrepay(s.id, me.id, due);
  require('./payment.cjs').dropClaim(me.id); // the last thing they pressed is what the next picture is for
  return interaction.editReply({
    embeds: [new EmbedBuilder().setColor(YELLOW).setTitle('Bayar duluan').setDescription(`Transfer ${where}${rest}\n\nAbis itu kirim screenshot buktinya ke DM Siggy.`)],
    components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Kirim bukti di DM').setEmoji('📸').setURL(`https://discord.com/channels/@me/${dm.channelId}/${dm.id}`))],
    allowedMentions: { parse: [] },
  });
}

/**
 * The money is in the deposit. If the bill was made in the meantime, pay it now; else the card gets
 * its tick. Returns the line for the person who paid.
 */
async function arrived(client, sid, userId) {
  N.markPrepaid(sid, userId);
  const s = N.getSession(sid);
  if (!s) return 'Uangnya masuk deposit kamu.';
  const title = `**${md(titleOf(s))}**`;
  if (s.status === 'billed') {
    const mine = (require('../utils/invoice-db.cjs').getInvoice(s.invoiceId)?.participants || []).map((p, i) => ({ p, i })).filter(({ p }) => p.userId === userId);
    if (!mine.length) return 'Uangnya masuk deposit kamu.'; // the bill is being made right now, or they are not on it
    const rows = mine.filter(({ p }) => !p.paid);
    const paid = rows.length ? D.applyDeposits(s.invoiceId, rows.map((r) => r.i)).filter((r) => r.paid) : [];
    if (paid.length) await require('./invoice-simple.cjs').redrawInvoice(client, s.invoiceId);
    if (rows.length > paid.length) return `Tagihan ${title} udah jadi dan depositnya belum cukup buat ngelunasin. Cek \`/bayar\`.`;
    return `Tagihan ${title} langsung lunas.`;
  }
  if (s.status === 'cancelled') return `${title} dibatalin, jadi uangnya nyimpen di deposit kamu.`;
  await require('./nitip.cjs').refreshCard(client, sid);
  const order = N.findOrder(s, userId);
  const due = order ? duesOf(s, [order])[0].due : 0;
  return due
    ? `Pesenan kamu di ${title} berubah, jadi masih kurang ${N.rp(due)}. Klik **Bayar duluan** lagi buat sisanya.`
    : `Pas tagihan ${title} jadi, kamu langsung lunas.`;
}

/** Proofs that came in while the bill was being made missed its deposits: pay those rows now. */
async function settleLate(client, sid) {
  const s = N.getSession(sid);
  const bill = s?.invoiceId && require('../utils/invoice-db.cjs').getInvoice(s.invoiceId);
  if (!bill) return;
  for (const [userId, p] of Object.entries(s.prepay || {})) {
    if (!p.paidAt || !bill.participants.some((x) => x.userId === userId && !x.paid)) continue;
    try {
      const said = await arrived(client, sid, userId);
      if (/langsung lunas/.test(said)) await (await client.users.fetch(userId)).send({ content: `✅ ${said}`, allowedMentions: { parse: [] } });
    } catch (e) { console.error('[Prepay] late proof:', e.message); }
  }
}

/**
 * A picture in the DM from someone who pressed the button. Returns false when it is not for this:
 * no order waiting, or another amount while they have open bills.
 */
async function fromProof(message, { files, image, hasBills, reusedReply }) {
  const payer = message.author;
  const claim = N.prepayClaim(payer.id);
  if (!claim) return false;
  const { client } = message;
  const { session: s, amount } = claim;
  const title = titleOf(s);
  const offers = require('./deposit-offers.cjs');
  const read = image ? await require('../lib/proof-amount.cjs').inspectProof(image) : null;
  const seen = read?.amounts.includes(amount) ? amount : read?.amounts.length === 1 ? read.amounts[0] : 0;
  if (seen && seen !== amount && hasBills) return false;

  if (image) {
    const r = await require('../lib/proof-settle.cjs').tryAutoDeposit({ client, payer, creatorId: s.creator.id, image, amount, name: N.findOrder(s, payer.id)?.name, title });
    if (r === 'reused') { await message.reply(reusedReply); return true; }
    if (r !== 'manual') {
      const line = await arrived(client, s.id, payer.id).catch((e) => { console.error('[Prepay] after a deposit:', e.message); return 'Uangnya masuk deposit kamu.'; });
      await require('./invoice-simple.cjs').sendWithPaidSticker(payer, `✅ **Bayaran masuk! ${N.rp(amount)}**\n\n${line}\n-# Deposit kamu di ${md(s.creator.username)} sekarang ${N.rp(D.balancesFor(s.creator.id, [{ userId: payer.id, name: payer.username }])[0])}.`);
      return true;
    }
  }
  const said = await offers.toHolder({ client, payer, holder: { id: s.creator.id, name: s.creator.username }, files, read, amount: seen, order: { sid: s.id, title, amount } });
  await message.reply({ content: said, allowedMentions: { parse: [] } });
  return true;
}

module.exports = { start, fromProof, arrived, settleLate, coveredKeys };
