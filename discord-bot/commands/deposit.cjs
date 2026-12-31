/**
 * /deposit: money handed over up front. Every new bill from the person holding it is taken off
 * the balance by itself (utils/deposit-db.cjs). Only the holder can add or take out money.
 * Custom ids: dep|<action>|<accountId>
 */
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, LabelBuilder, ModalBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const D = require('../utils/deposit-db.cjs');
const { parseAmount } = require('../utils/amount-parse.cjs');

const PREFIX = 'dep|';
const YELLOW = 0xf5b301;
const HISTORY = 10;
const depositCommands = [{ name: 'deposit', description: 'Titip duit di depan: tagihan berikutnya kepotong sendiri dari saldonya' }];

const id = (...parts) => PREFIX + parts.join('|');
const rp = (n) => `${n < 0 ? '-' : ''}Rp ${Math.abs(Number(n) || 0).toLocaleString('id-ID')}`;
const left = (n) => (n < 0 ? `kurang **${rp(-n)}**` : `sisa **${rp(n)}**`);
const md = (s) => String(s || '').replace(/([\\*_~`|<>#[\]()])/g, '\\$1');
const cut = (s, max) => { const c = [...String(s)]; return c.length > max ? `${c.slice(0, max - 1).join('')}…` : c.join(''); };
const day = (ms) => new Date(ms).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', timeZone: 'Asia/Jakarta' });
const row = (...c) => new ActionRowBuilder().addComponents(...c);
const button = (customId, label, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(customId).setLabel(cut(label, 80)).setStyle(style);
const panel = (embed, components) => ({ content: '', embeds: [embed.setColor(YELLOW)], components, allowedMentions: { parse: [] } });
const refuse = (interaction, content) => interaction.reply({ content, ephemeral: true, allowedMentions: { parse: [] } });

function homePanel(user, note = '') {
  const { held, mine } = D.summary(user.id, user.username);
  const embed = new EmbedBuilder().setTitle('💰 Deposit').setDescription(cut([
    note,
    `**Titipan orang di lo**\n${held.length ? held.map((a) => `${md(a.name)} · ${left(a.balance)}`).join('\n') : 'Belum ada.'}`,
    mine.length ? `**Titipan lo di orang**\n${mine.map((a) => `<@${a.ownerId}> · ${left(a.balance)}`).join('\n')}` : '',
    '-# Tiap lo bikin tagihan, saldonya langsung kepotong. Kalau kurang, yang ketagih cuma sisanya. Kalau minus, kurangannya ikut ke tagihan berikutnya.',
  ].filter(Boolean).join('\n\n'), 4000));
  const rows = [];
  if (held.length) {
    rows.push(row(new StringSelectMenuBuilder().setCustomId(id('pick')).setPlaceholder('Lihat riwayat atau ubah saldo')
      .addOptions(held.slice(0, 25).map((a) => ({ label: cut(a.name, 100), description: a.balance < 0 ? `Kurang ${rp(-a.balance)}` : `Sisa ${rp(a.balance)}`, value: a.id })))));
  }
  rows.push(row(button(id('new'), 'Isi deposit', ButtonStyle.Primary)));
  return panel(embed, rows);
}

function accountPanel(user, accountId, note = '') {
  const v = D.view(user.id, accountId);
  if (!v) return homePanel(user, 'Depositnya udah gak ada.');
  const lines = v.history.slice(0, HISTORY).map((h) => `${day(h.at)} · ${h.amount > 0 ? '+' : ''}${rp(h.amount)} · ${h.carried ? `kurangan ditagih di ${md(h.title)}` : h.title ? md(h.title) : h.amount > 0 ? 'deposit masuk' : 'diambil'}`);
  const more = v.history.length - lines.length;
  const embed = new EmbedBuilder().setTitle(cut(`💰 Deposit ${v.account.name}`, 256)).setDescription(cut([
    note,
    v.balance < 0 ? `Masih kurang **${rp(-v.balance)}**. Otomatis ikut ke tagihan berikutnya, atau kepotong pas dia deposit lagi.` : `Sisa saldo **${rp(v.balance)}**`,
    lines.join('\n') + (more > 0 ? `\n-# dan ${more} lagi sebelumnya` : ''),
    v.open.count ? `Tagihan lama yang belum dibayar: ${v.open.count}, total ${rp(v.open.total)}` : '',
  ].filter(Boolean).join('\n\n'), 4000));
  const buttons = [button(id('add', accountId), 'Tambah', ButtonStyle.Primary), button(id('take', accountId), 'Kurangi')];
  if (v.open.count && v.balance > 0) buttons.push(button(id('old', accountId), 'Potong tagihan lama'));
  return panel(embed, [row(...buttons, button(id('home'), 'Balik'))]);
}

const amountField = (title, hint, value = null) => {
  const input = new TextInputBuilder().setCustomId('amount').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(20).setPlaceholder('100k');
  if (value) input.setValue(Number(value).toLocaleString('id-ID'));
  return new LabelBuilder().setLabel(title).setDescription(cut(hint, 100)).setTextInputComponent(input);
};

const samePerson = (a, b) => (a.userId || b.userId ? a.userId === b.userId : a.name === b.name);

/** Who the money is from: a list, and a name for someone who is not on it. picked = already selected. */
function personFields(user, picked = null) {
  let people = D.knownPeople(user.id);
  if (picked) people = [picked, ...people.filter((p) => !samePerson(p, picked))].slice(0, 25);
  const fields = [];
  if (people.length) {
    fields.push(new LabelBuilder().setLabel('Siapa yang nitip duit?').setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId('person').setPlaceholder('Pilih orangnya').setRequired(false).setMinValues(0).setMaxValues(1)
        .addOptions(people.map((p) => ({ label: cut(p.name, 100), value: p.userId ? `u:${p.userId}` : cut(`n:${p.name}`, 100), default: !!picked && samePerson(p, picked) }))),
    ));
  }
  fields.push(
    new LabelBuilder().setLabel(people.length ? 'Gak ada di daftar? Ketik namanya' : 'Siapa yang nitip duit?').setDescription('Samain sama nama yang biasa dipakai di tagihan')
      .setTextInputComponent(new TextInputBuilder().setCustomId('name').setStyle(TextInputStyle.Short).setRequired(!people.length).setMaxLength(64)),
  );
  return fields;
}

const newForm = (user) => new ModalBuilder().setCustomId(id('newform')).setTitle('Isi deposit')
  .addLabelComponents(...personFields(user), amountField('Berapa?', 'Boleh 100k atau 100.000'));

/** The person from personFields, or { error }. typedWins: the list had someone selected beforehand. */
function readPerson(interaction, { typedWins = false } = {}) {
  const f = interaction.fields;
  const typed = (f.getTextInputValue('name') || '').trim();
  const picked = f.fields.has('person') && !(typedWins && typed) ? (f.getStringSelectValues('person') || [])[0] : null;
  if (picked && typed) return { error: 'Pilih dari daftar atau ketik namanya, jangan dua-duanya. Belum ada yang disimpen.' };
  if (!picked && !typed) return { error: 'Orangnya belum diisi. Belum ada yang disimpen.' };
  if (picked?.startsWith('u:')) return D.knownPeople(interaction.user.id, Infinity).find((p) => p.userId === picked.slice(2)) || { error: 'Orangnya udah gak ada di daftar. Coba buka /deposit lagi.' };
  return { userId: null, name: picked ? picked.slice(2) : typed };
}

const depositInText = (interaction, amount, balance) => {
  const holder = md(interaction.member?.displayName || interaction.user.username);
  return `💰 **Deposit masuk**\n\nDeposit kamu di **${holder}** nambah ${rp(amount)}${balance < amount ? `, kepotong kurangan sebelumnya ${rp(amount - balance)}` : ''}, saldonya sekarang **${rp(balance)}**.\nTagihan berikutnya dari ${holder} otomatis kepotong dari sini.`;
};

/** Tell the person whose money it is. Never throws: a closed DM must not undo a saved deposit. */
async function tell(client, account, content) {
  if (!D.isId(account.userId)) return false;
  try {
    const user = await client.users.fetch(account.userId);
    if (user.bot) return false;
    await user.send({ content, allowedMentions: { parse: [] } });
    return true;
  } catch (e) { console.log(`[Deposit] DM to ${account.name} failed: ${e.message}`); return false; }
}

/** Say on the panel whether the person got the DM, so the holder knows when to tell them. */
async function showDelivery(interaction, account, note, delivered) {
  const line = delivered ? `📨 ${md(account.name)} udah dikabarin lewat DM.` : `⚠️ DM ke ${md(account.name)} gak nyampe, kabarin sendiri ya.`;
  try { await interaction.editReply(accountPanel(interaction.user, account.id, `${note}\n${line}`)); }
  catch (e) { console.error('[Deposit] panel not updated:', e.message); }
}

/** Show the new balance first, then DM: the click must not wait for Discord to deliver it. */
async function saved(interaction, { account, balance }, amount) {
  const holder = md(interaction.member?.displayName || interaction.user.username);
  const note = amount > 0 ? `✅ ${rp(amount)} masuk ke deposit ${md(account.name)}.` : `✅ ${rp(-amount)} dikurangi dari deposit ${md(account.name)}.`;
  const payload = accountPanel(interaction.user, account.id, note);
  await (interaction.isFromMessage?.() ? interaction.update(payload) : interaction.reply({ ...payload, ephemeral: true }));
  const delivered = await tell(interaction.client, account, amount > 0
    ? depositInText(interaction, amount, balance)
    : `💰 **Deposit berkurang**\n\nDeposit kamu di **${holder}** dikurangi ${rp(-amount)}, saldonya sekarang **${rp(balance)}**.`);
  await showDelivery(interaction, account, note, delivered);
}

async function submitAmount(interaction, person, sign) {
  const amount = parseAmount(interaction.fields.getTextInputValue('amount'));
  if (!amount) return refuse(interaction, 'Nominalnya gak kebaca, belum ada yang disimpen. Contoh: 100k atau 100.000.');
  const r = D.addEntry(interaction.user.id, person, sign * amount);
  if (r.error === 'balance') return refuse(interaction, `Saldonya cuma ${rp(r.balance)}, gak bisa dikurangi ${rp(amount)}.`);
  if (r.error === 'self') return refuse(interaction, 'Itu lo sendiri. Belum ada yang disimpen.');
  if (r.error) return refuse(interaction, 'Gagal kesimpen, saldonya belum berubah. Coba lagi.');
  return saved(interaction, r, sign * amount);
}

function submitNew(interaction) {
  const person = readPerson(interaction);
  if (person.error) return refuse(interaction, person.error);
  return submitAmount(interaction, person, 1);
}

async function payOld(interaction, accountId) {
  await interaction.deferUpdate();
  const paid = D.payOpenRows(interaction.user.id, accountId);
  const total = paid.reduce((t, r) => t + r.amount, 0);
  const note = paid.length ? `✅ ${paid.length} tagihan lama lunas, kepotong ${rp(total)}.` : 'Saldonya gak cukup buat satu tagihan pun.';
  await interaction.editReply(accountPanel(interaction.user, accountId, note));
  if (!paid.length) return;
  const { redrawInvoice } = require('./invoice-simple.cjs');
  for (const invoiceId of new Set(paid.map((r) => r.invoiceId))) await redrawInvoice(interaction.client, invoiceId);
  const v = D.view(interaction.user.id, accountId);
  const holder = md(interaction.member?.displayName || interaction.user.username);
  const list = paid.slice(0, 15).map((r) => `• ${md(r.title || 'Tagihan')}: ${rp(r.amount)}`).join('\n') + (paid.length > 15 ? `\n• dan ${paid.length - 15} lagi` : '');
  const delivered = await tell(interaction.client, v.account, `💰 **Tagihan lama dibayar dari deposit**\n\n${list}\n\nSisa deposit kamu di **${holder}**: **${rp(v.balance)}**.`);
  await showDelivery(interaction, v.account, note, delivered);
}

const handleDeposit = (interaction) => interaction.reply({ ...homePanel(interaction.user), ephemeral: true });

async function handleDepositInteraction(interaction) {
  const [, action, arg] = interaction.customId.split('|');
  if (action === 'home') return interaction.update(homePanel(interaction.user));
  if (action === 'pick') return interaction.update(accountPanel(interaction.user, interaction.values[0]));
  if (action === 'new') return interaction.showModal(newForm(interaction.user));
  if (action === 'newform') return submitNew(interaction);

  // Everything below is about one account, and only its holder may touch it.
  const v = D.view(interaction.user.id, arg);
  if (!v) return refuse(interaction, 'Yang bisa ngubah deposit cuma yang megang duitnya.');
  if (action === 'add' || action === 'take') {
    return interaction.showModal(new ModalBuilder().setCustomId(id(`${action}form`, arg)).setTitle(cut(`${action === 'add' ? 'Tambah' : 'Kurangi'} deposit ${v.account.name}`, 45))
      .addLabelComponents(amountField('Berapa?', `Saldo sekarang ${rp(v.balance)}`)));
  }
  if (action === 'addform') return submitAmount(interaction, v.account, 1);
  if (action === 'takeform') return submitAmount(interaction, v.account, -1);
  if (action === 'old') return payOld(interaction, arg);
}

/** What happened to a new bill's rows, for the person who made it. */
const depositLines = (results) => (results || []).map((r) => (r.paid
  ? `\n💰 ${md(r.username)} kepotong ${rp(r.amount)} dari deposit, ${r.balance < 0 ? `kurang ${rp(-r.balance)} yang lo talangin. Otomatis masuk tagihan dia berikutnya.` : `sisa ${rp(r.balance)}.`}`
  : r.carried ? `\n➕ ${md(r.username)} ketagih ${rp(r.amount)}, udah termasuk kurangan sebelumnya ${rp(r.carried)}.`
  : r.split ? `\n💰 ${md(r.username)} kepotong ${rp(r.covered)} dari deposit, kurangnya **${rp(r.amount)}** ketagih.`
  : `\n💰 Deposit ${md(r.username)} tinggal ${rp(r.balance)}, gak cukup buat ${rp(r.amount)}. Belum kepotong.`)).join('');

module.exports = {
  PREFIX, depositCommands, handleDeposit, handleDepositInteraction, depositLines,
  // for commands/deposit-offers.cjs
  accountPanel, amountField, personFields, readPerson, depositInText, tell, rp, md, cut, day,
};
