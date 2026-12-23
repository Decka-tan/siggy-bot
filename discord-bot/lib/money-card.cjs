/**
 * MONEY CARDS: the owner's DMs about money in, money out and new bank rows,
 * drawn like the /nitip card (banner, dividers, bold facts).
 *
 * Components V2: such a message can't carry `content` or embeds.
 */
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, MediaGalleryBuilder, MessageFlags, SeparatorBuilder, TextDisplayBuilder,
} = require('discord.js');

const COLOR = { in: 0x12965a, out: 0xcf3341, new: 0x2f6fd0 };
const WEB_URL = 'https://invoice.decka.my.id/invoice/keuangan';
const MAX_TEXT = 3500; // Discord allows 4000 characters on the whole card
// Served from the public repo, like the /nitip banners. No description: Discord
// puts an "ALT" badge over the headline when there is one.
const bannerUrl = (kind) => `https://raw.githubusercontent.com/Decka-tan/siggy-bot/main/discord-bot/assets/money/${kind}.png`;

const cut = (s, max) => { const c = [...String(s)]; return c.length > max ? c.slice(0, max - 1).join('') + '…' : c.join(''); };
/** Names go into markdown; a stray * or _ must not eat the rest of the line. */
const md = (s, max = 200) => cut(String(s ?? '').replace(/\s+/g, ' ').trim(), max).replace(/([\\*_~`|<>#[\]()])/g, '\\$1');

/** facts = [[label, ready markdown]]; empty ones are left out. */
const table = (facts) => facts.filter(([, v]) => v).map(([k, v]) => `**${k}** ${v}`).join('\n');

/** kind 'in' | 'out' | 'new'; blocks = texts split by a divider, empty ones are left out. */
function card(kind, blocks) {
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
  box.addActionRowComponents(new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(WEB_URL).setLabel('Buka keuangan')));
  return { components: [box], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
}

/** Every text on a card, for logs and tests. */
const cardText = (payload) => payload.components.flatMap((c) => (c.toJSON ? c.toJSON() : c).components || [])
  .map((c) => c.content).filter(Boolean).join('\n');

module.exports = { card, cardText, table, md };
