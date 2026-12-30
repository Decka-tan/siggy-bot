/**
 * MONEY WITHOUT A BILL, turned into a deposit (utils/deposit-db.cjs). Two ways in:
 *  - the owner's "Duit masuk" card (lib/bca-notif.cjs): a button when no bill fits;
 *  - someone DMs Siggy a transfer proof while owing nobody: they pick who holds the money,
 *    and that person takes it in or refuses. A screenshot alone never adds a balance.
 * Custom ids: din|<action>|...
 */
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, StringSelectMenuBuilder } = require('discord.js');
const D = require('../utils/deposit-db.cjs');
const { parseAmount } = require('../utils/amount-parse.cjs');
const ui = require('./deposit.cjs');

const PREFIX = 'din|';
const DAY_MS = 86400e3;
const KEEP_MS = 60 * 60e3; // how long the payer may take to answer
const OFFERS = { max: 5, perMs: 6 * 3600e3 }; // per payer: nobody gets flooded with pictures
const { rp, md, cut, day } = ui;

const id = (...parts) => PREFIX + parts.join('|');
const button = (customId, label, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(customId).setLabel(cut(label, 80)).setStyle(style);
const row = (...c) => new ActionRowBuilder().addComponents(...c);
const refuse = (interaction, content) => interaction.reply({ content, ephemeral: true, allowedMentions: { parse: [] } });
const openButton = (account) => button(id('open', account.id), `Deposit ${account.name}`);
const sent = (account, delivered) => (delivered ? `📨 ${md(account.name)} udah dikabarin lewat DM.` : `⚠️ DM ke ${md(account.name)} gak nyampe, kabarin sendiri ya.`);

const lib = () => ({ finance: require('../lib/bca-finance.cjs'), notif: require('../lib/bca-notif.cjs'), proofs: require('../lib/proof-settle.cjs'), amounts: require('../lib/proof-amount.cjs') });

// ============ FROM THE "DUIT MASUK" CARD ============

async function fromCard(interaction, notifId) {
  const { finance, notif } = lib();
  if (!finance.isOwner(interaction.user.id)) return refuse(interaction, '❌ Ini cuma buat pemilik rekening.');
  const credit = (finance.loadLedger().notifs || []).find((n) => n.id === notifId);
  if (!credit) return refuse(interaction, 'Catatan uang masuknya udah gak ada. Isi lewat /deposit aja.');
  // A bill or a proof may have turned up since the card was sent.
  const now = notif.readCredit(finance, credit);
  if (!now.offer) return interaction.update(notif.incomingCard(finance, credit, credit.at));

  if (!interaction.isModalSubmit?.()) {
    const modal = new ModalBuilder().setCustomId(id('card', notifId)).setTitle(cut(`Deposit ${rp(credit.amount)}`, 45));
    return interaction.showModal(modal.addLabelComponents(...ui.personFields(interaction.user, now.guess)));
  }
  const person = ui.readPerson(interaction, { typedWins: true });
  if (person.error) return refuse(interaction, person.error);
  const r = D.addEntry(interaction.user.id, person, credit.amount, credit.at, [notifId]);
  if (r.error === 'self') return refuse(interaction, 'Itu lo sendiri. Belum ada yang disimpen.');
  if (r.error && r.error !== 'used') return refuse(interaction, 'Gagal kesimpen, saldonya belum berubah. Coba lagi.');
  const draw = (note) => notif.incomingCard(finance, credit, credit.at, note);
  await interaction.update(draw());
  if (r.error) return; // pressed twice: the card already shows where it went
  // The bank spells this sender the same way next time.
  if (credit.named) finance.rememberPayer(credit.party, person.name);
  const delivered = await ui.tell(interaction.client, r.account, ui.depositInText(interaction, credit.amount, r.balance));
  try { await interaction.editReply(draw(sent(r.account, delivered))); } catch (e) { console.error('[Deposit] card not updated:', e.message); }
}

// ============ FROM A TRANSFER PROOF ============

const asked = new Map(); // token -> { payerId, holders, files, image, at }
const offers = new Map(); // payerId -> [ms]

/** Someone without open bills sent a picture. Returns false when there is nobody to offer it to. */
async function offerFromProof(message, files, image) {
  const { finance } = lib();
  const payer = message.author;
  let holders = D.holdersFor(payer.id, payer.username);
  const owner = process.env.BCA_OWNER_ID;
  if (!holders.length && D.isId(owner) && owner !== payer.id && finance.enabled()) {
    try { holders = [{ id: owner, name: (await message.client.users.fetch(owner)).username }]; } catch (e) { console.log('[Deposit] owner not reachable:', e.message); }
  }
  if (!holders.length) return false;
  const now = Date.now();
  for (const [k, v] of asked) if (now - v.at > KEEP_MS) asked.delete(k);
  const token = Math.random().toString(36).slice(2, 12);
  asked.set(token, { payerId: payer.id, holders: holders.slice(0, 25), files, image, at: now });
  await message.reply({
    content: '📸 Bukti diterima, tapi kamu gak punya tagihan yang belum lunas.\n\n**Mau dijadiin deposit?** Tagihan kamu berikutnya otomatis kepotong dari situ.\n-# Kalau ini bukti buat tagihan yang udah lunas, diemin aja.',
    components: [holders.length === 1
      ? row(button(id('ask', token, holders[0].id), `Titip ke ${holders[0].name}`, ButtonStyle.Primary))
      : row(new StringSelectMenuBuilder().setCustomId(id('ask', token)).setPlaceholder('Transfernya ke siapa?')
        .addOptions(holders.slice(0, 25).map((h) => ({ label: cut(h.name, 100), value: h.id }))))],
    allowedMentions: { parse: [] },
  });
  return true;
}

async function payerSaysYes(interaction, token, one) {
  const a = asked.get(token);
  if (!a || Date.now() - a.at > KEEP_MS) return interaction.update({ content: '❌ Udah kadaluarsa. Kirim ulang screenshot buktinya ya.', components: [] });
  if (a.payerId !== interaction.user.id) return refuse(interaction, '❌ Ini bukan bukti kamu.');
  const holder = a.holders.find((h) => h.id === (one || interaction.values?.[0]));
  if (!holder) return refuse(interaction, 'Orangnya gak ada di daftar.');
  if (tooMany(a.payerId)) return interaction.update({ content: TOO_MANY, components: [] });
  asked.delete(token); // a second click finds nothing
  await interaction.deferUpdate(); // reading the picture takes longer than Discord waits
  const read = a.image ? await lib().amounts.inspectProof(a.image) : null;
  const amount = read?.amounts.length === 1 ? read.amounts[0] : 0;
  const content = await toHolder({ client: interaction.client, payer: interaction.user, holder, files: a.files, read, amount });
  return interaction.editReply({ content, components: [], allowedMentions: { parse: [] } });
}

const TOO_MANY = '⏳ Udah banyak bukti yang kamu kirim barusan. Tunggu diproses dulu ya.';
const recentOffers = (payerId) => (offers.get(payerId) || []).filter((t) => Date.now() - t < OFFERS.perMs);
const tooMany = (payerId) => recentOffers(payerId).length >= OFFERS.max;

/**
 * Pass a proof on to whoever holds the money, to take in or refuse. Returns what to tell the payer.
 * order = { sid, title, amount } when it pays for a nitip up front (commands/prepay.cjs).
 */
async function toHolder({ client, payer, holder, files, read, amount, order = null }) {
  if (tooMany(payer.id)) return TOO_MANY;
  offers.set(payer.id, [...recentOffers(payer.id), Date.now()]);
  const { finance, proofs } = lib();
  const hash = read?.hash.slice(0, 24);
  if (hash && (D.isUsed(`img:${hash}`) || (finance.isOwner(holder.id) && proofs.isReused(finance, read)))) {
    return '❌ Bukti ini udah pernah dipakai, jadi gak Siggy proses lagi.';
  }
  const name = D.nameFor(holder.id, payer.id, payer.username);
  const paid = amount && !order ? D.recentlyPaid(holder.id, { userId: payer.id, name }, amount, Date.now() - 3 * DAY_MS) : null;
  try {
    const user = await client.users.fetch(holder.id);
    await user.send({
      content: (order ? [
        `📸 **${md(name)} bayar duluan ${rp(order.amount)} buat ${md(order.title)}**`,
        'Cek dulu duitnya beneran masuk. Begitu lo terima, dia langsung lunas pas tagihannya jadi.',
        amount && amount !== order.amount && `⚠️ Di buktinya **${rp(amount)}**, bukan ${rp(order.amount)}.`,
        !amount && '🔍 Nominal di bukti gak kebaca, cek sendiri ya.',
      ] : [
        `📸 **${md(name)} mau titip deposit${amount ? ` ${rp(amount)}` : ''}**`,
        'Dia gak punya tagihan yang belum lunas ke lo. Cek dulu duitnya beneran masuk.',
        paid && `⚠️ Nominalnya sama kayak tagihan **${md(paid)}** yang udah lunas. Pastiin ini transfer yang beda.`,
        !amount && '🔍 Nominal di bukti gak kebaca, nanti isi sendiri.',
      ]).filter(Boolean).join('\n'),
      files: files.slice(0, 10),
      components: [row(
        button(id('take', payer.id, amount || order?.amount || 0, hash || '', ...(order ? [order.sid] : [])), order ? 'Udah masuk' : 'Masukin deposit', ButtonStyle.Success),
        button(id('no', payer.id), 'Tolak', ButtonStyle.Danger),
      )],
      allowedMentions: { parse: [] },
    });
  } catch (e) {
    console.log('[Deposit] proof not delivered:', e.message);
    return `❌ Gagal nerusin ke ${md(holder.name)}. Coba kirim ulang, atau hubungi langsung.`;
  }
  if (finance.isOwner(holder.id)) require('../lib/bca-sync.cjs').requestForCreator(holder.id, 'proof');
  return `✅ Diterusin ke **${md(holder.name)}**. ${order ? 'Begitu dia terima, kamu langsung lunas pas tagihannya jadi.' : 'Saldo kamu nambah begitu dia terima.'}`;
}

/** The holder's side. The message sits in their own DM, so whoever presses it is the holder. */
async function holderTakes(interaction, payerId, amountText, hash, sid) {
  const me = interaction.user;
  const person = { userId: payerId, name: null };
  if (!D.isId(payerId) || payerId === me.id) return refuse(interaction, 'Tombolnya gak dikenal.');
  const known = Number(amountText) || 0;
  if (!interaction.isModalSubmit?.()) {
    // Easy to count the same transfer twice: once from the bank card, once from its proof.
    const twin = D.entriesOf(me.id).find((e) => e.userId === payerId && Number(e.amount) > 0 && (!known || Number(e.amount) === known) && Date.now() - e.at < DAY_MS);
    return interaction.showModal(new ModalBuilder().setCustomId(id('take', payerId, amountText, hash, ...(sid ? [sid] : []))).setTitle('Masukin deposit')
      .addLabelComponents(ui.amountField('Berapa yang masuk?', twin ? `Awas dobel: ${rp(twin.amount)} dari dia udah dicatet ${day(twin.at)}` : 'Samain sama yang masuk ke rekening', known || null)));
  }
  const amount = parseAmount(interaction.fields.getTextInputValue('amount'));
  if (!amount) return refuse(interaction, 'Nominalnya gak kebaca, belum ada yang disimpen. Contoh: 100k atau 100.000.');
  await interaction.deferUpdate();
  const { finance, notif, proofs } = lib();
  const payer = await interaction.client.users.fetch(payerId).catch(() => null);
  person.name = D.nameFor(me.id, payerId, payer?.username || 'tanpa nama');
  const mine = finance.isOwner(me.id);
  const credit = mine ? notif.creditFor(finance, person, amount) : null;
  const from = [`msg:${interaction.message.id}`, hash && `img:${hash}`, credit?.id].filter(Boolean);
  const r = D.addEntry(me.id, person, amount, Date.now(), from);
  const base = interaction.message.content;
  const finish = (line, components = []) => interaction.editReply({ content: cut(`${base}\n\n${line}`, 2000), components, allowedMentions: { parse: [] } });
  if (r.error === 'used') return finish('Bukti ini udah pernah dimasukin deposit.');
  if (r.error) return interaction.followUp({ content: 'Gagal kesimpen, saldonya belum berubah. Coba lagi.', ephemeral: true });
  const line = `✅ ${rp(amount)} masuk ke deposit **${md(r.account.name)}**, saldonya **${rp(r.balance)}**.`;
  await finish(line, [row(openButton(r.account))]);
  // The statement and this screenshot can't settle a bill with the same money later.
  if (mine) await proofs.recordManual({ creatorId: me.id, payerId, names: [person.name, payer?.username], amount, items: [], attachments: [...(interaction.message.attachments?.values() || [])] });
  const order = sid ? await require('./prepay.cjs').arrived(interaction.client, sid, payerId).catch((e) => { console.error('[Prepay] after a deposit:', e.message); return ''; }) : '';
  const delivered = await ui.tell(interaction.client, r.account, `${ui.depositInText(interaction, amount, r.balance)}${order ? `\n\n${order}` : ''}`);
  await finish(`${line}\n${sent(r.account, delivered)}`, [row(openButton(r.account))]);
}

async function holderRefuses(interaction, payerId) {
  await interaction.update({ content: cut(`${interaction.message.content}\n\n❌ Ditolak.`, 2000), components: [], allowedMentions: { parse: [] } });
  await ui.tell(interaction.client, { userId: payerId, name: payerId }, `⚠️ Deposit kamu gak diterima sama **${md(interaction.user.username)}**. Cek lagi transfernya, atau hubungi orangnya langsung.`);
}

async function handleOffer(interaction) {
  const [, action, a, b, c, d] = interaction.customId.split('|');
  if (action === 'card') return fromCard(interaction, a);
  if (action === 'ask') return payerSaysYes(interaction, a, b);
  if (action === 'take') return holderTakes(interaction, a, b, c, d);
  if (action === 'no') return holderRefuses(interaction, a);
  if (action === 'open') return interaction.reply({ ...ui.accountPanel(interaction.user, a), ephemeral: true });
}

module.exports = { PREFIX, toHolder, offerFromProof, handleOffer };
