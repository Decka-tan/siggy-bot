/**
 * MONEY CARDS: the owner's DMs about money in, money out and new bank rows,
 * drawn like the /nitip card (banner, dividers, bold facts).
 *
 * Components V2: such a message can't carry `content` or embeds.
 */
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, LabelBuilder, MediaGalleryBuilder, MessageFlags, ModalBuilder,
  SeparatorBuilder, StringSelectMenuBuilder, TextDisplayBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');

const COLOR = { in: 0x12965a, out: 0xcf3341, new: 0x2f6fd0 };
const WEB_URL = 'https://invoice.decka.my.id/invoice/keuangan';
const CATEGORY = 'kat|'; // custom id: kat|<transaction id>
const NEW_CATEGORY = 'new';
const MAX_TEXT = 3500; // Discord allows 4000 characters on the whole card
// Served from the public repo, like the /nitip banners. No description: Discord
// puts an "ALT" badge over the headline when there is one.
const bannerUrl = (kind) => `https://raw.githubusercontent.com/Decka-tan/siggy-bot/main/discord-bot/assets/money/${kind}.png`;

const cut = (s, max) => { const c = [...String(s)]; return c.length > max ? c.slice(0, max - 1).join('') + '…' : c.join(''); };
/** Names go into markdown; a stray * or _ must not eat the rest of the line. */
const md = (s, max = 200) => cut(String(s ?? '').replace(/\s+/g, ' ').trim(), max).replace(/([\\*_~`|<>#[\]()])/g, '\\$1');

/** facts = [[label, ready markdown]]; empty ones are left out. */
const table = (facts) => facts.filter(([, v]) => v).map(([k, v]) => `**${k}** ${v}`).join('\n');

/** kind 'in' | 'out' | 'new'; blocks = texts split by a divider, empty ones are left out; menu = a select above the link, or a button next to it. */
function card(kind, blocks, menu = null) {
  const box = new ContainerBuilder().setAccentColor(COLOR[kind])
    .addMediaGalleryComponents(new MediaGalleryBuilder().addItems((i) => i.setURL(bannerUrl(kind))));
  let left = MAX_TEXT;
  blocks.filter(Boolean).forEach((b, i) => {
    if (left <= 0) return;
    const t = cut(b, left);
    left -= t.length;
    if (i) box.addSeparatorComponents(new SeparatorBuilder());
    box.addTextDisplayComponents(new TextDisplayBuilder().setContent(t));
  });
  const isButton = menu instanceof ButtonBuilder;
  if (menu && !isButton) box.addActionRowComponents(new ActionRowBuilder().addComponents(menu));
  box.addActionRowComponents(new ActionRowBuilder().addComponents(...(isButton ? [menu] : []), new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(WEB_URL).setLabel('Buka keuangan')));
  return { components: [box], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
}

/** Pick a category with two taps. Discord allows 25 options; the last one is for a name that is not there yet. */
function categoryMenu(tx, categories) {
  const names = categories.filter((c) => c && c !== tx.category).slice(0, 24);
  return new StringSelectMenuBuilder().setCustomId(CATEGORY + tx.id).setPlaceholder(tx.category ? 'Ganti kategori' : 'Pilih kategori')
    .addOptions([...names.map((c) => ({ label: cut(c, 100), value: `c:${c}`.slice(0, 100) })), { label: 'Kategori baru', value: NEW_CATEGORY, emoji: '✏️' }]);
}

/** The menu above, and the form behind "Kategori baru". The card itself shows the result. */
async function handleCategory(interaction, { finance = require('./bca-finance.cjs') } = {}) {
  const refuse = (content) => interaction.reply({ content, ephemeral: true });
  if (!finance.isOwner(interaction.user?.id)) return refuse('❌ Ini cuma buat pemilik rekening.');
  const id = interaction.customId.slice(CATEGORY.length);
  let name;
  if (interaction.isModalSubmit?.()) name = interaction.fields.getTextInputValue('name');
  else if (interaction.values[0] === NEW_CATEGORY) {
    return interaction.showModal(new ModalBuilder().setCustomId(CATEGORY + id).setTitle('Kategori baru').addLabelComponents(
      new LabelBuilder().setLabel('Namanya apa?').setTextInputComponent(new TextInputBuilder().setCustomId('name').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(40)),
    ));
  } else name = interaction.values[0].slice(2);
  if (!name.trim()) return refuse('Nama kategorinya kosong.');
  const res = finance.setCategory(id, name);
  const tx = res && finance.loadLedger().txs.find((t) => t.id === id);
  if (!tx) return refuse('Transaksinya udah gak ada.');
  return interaction.update(finance.txCard(tx, `-# Berikutnya ke ${md(res.payee)} otomatis masuk ${md(res.category)}${res.also ? `, ${res.also} transaksi lama ikut` : ''}.`));
}

/** Every text on a card, for logs and tests. */
const cardText = (payload) => payload.components.flatMap((c) => (c.toJSON ? c.toJSON() : c).components || [])
  .map((c) => c.content).filter(Boolean).join('\n');

module.exports = { card, cardText, categoryMenu, handleCategory, table, md, CATEGORY };
