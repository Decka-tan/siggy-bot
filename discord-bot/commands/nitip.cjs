/**
 * NITIP in Discord: /nitip opens a card, people order from it, the opener turns it into a bill.
 * State and sums live in lib/nitip.cjs.
 *
 * Siggy can't read chat (no Message Content), so everything here is buttons and forms.
 * Custom ids: ntp|<action>|<sessionId>|<args...>
 *
 * The public card is a Components V2 message. Private replies stay classic embeds, because the
 * interaction guard may have to turn them into an edit, which can't switch a message to V2.
 */
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, EmbedBuilder, LabelBuilder, MediaGalleryBuilder, MessageFlags, ModalBuilder,
  RoleSelectMenuBuilder, SectionBuilder, SeparatorBuilder, StringSelectMenuBuilder, TextDisplayBuilder,
  TextInputBuilder, TextInputStyle, UserSelectMenuBuilder,
} = require('discord.js');
const N = require('../lib/nitip.cjs');

const PREFIX = 'ntp|';
const YELLOW = 0xf5b301;
const COLOR = { open: YELLOW, closed: 0x80848e, cancelled: 0x80848e, billed: 0x27ae60 };
const CARD_BUDGET = 3200;   // Discord allows 4000 characters of text on the whole card
// Banner per status, served from the public repo so redraws never upload a file.
const BANNER = {
  open: 'Siggy jaga warung: mau nitip apa?', closed: 'Siggy: udah tutup, otw beli',
  billed: 'Siggy: waktunya bayar', cancelled: 'Siggy: gak jadi nitip',
};
const bannerUrl = (status) => `https://raw.githubusercontent.com/Decka-tan/siggy-bot/main/discord-bot/assets/nitip/${status}.png`;
const ICONS = [
  [/bakso|mie|bakmi|ramen|gacoan/i, '🍜'], [/geprek|ayam|chicken|baput|kuruyuk/i, '🍗'], [/kopi|nescafe|coffee|jiwa/i, '☕'],
  [/mixue|es krim/i, '🍦'], [/\bteh\b|tea|tianlala|boba/i, '🧋'], [/ketoprak|gado/i, '🥗'], [/padang|naspad|warteg|nasi/i, '🍛'],
];
const icon = (place) => (ICONS.find(([re]) => re.test(place)) || [0, '🍱'])[1];
const SEP = '~';            // between the two parts of a select value
// Bills belong in this channel no matter where the order was opened.
const INVOICE_CHANNEL = { '1455014277197860908': '1459522899932086420' };
// Servers with their own places. They are offered no others, and no other server is offered these
// unless the place is in SHARED_PLACES.
// /nitip-menu lists every place, so their prices can still be edited.
const GUILD_PLACES = {
  '1296404516857708576': ['Nasi Padang Alpha Store', 'Ayam Geprek Alpha Store', 'Mie Ayam Pangeran Alpha Store'], // Kyou: Team Alpha Store
};
const SHARED_PLACES = ['Mie Ayam Pangeran Alpha Store'];
const OWNED_PLACES = new Set(Object.values(GUILD_PLACES).flat().filter((n) => !SHARED_PLACES.includes(n)));
function placesFor(guildId) {
  const names = N.placeNames();
  const own = GUILD_PLACES[guildId];
  return own ? own.filter((n) => names.includes(n)) : names.filter((n) => !OWNED_PLACES.has(n));
}

const nitipCommands = [
  { name: 'nitip', description: 'Buka nitip makan: orang tinggal klik dan pilih menu' },
  { name: 'nitip-menu', description: 'Ubah menu dan harga tempat makan, atau tambah tempat baru' },
];

const id = (...parts) => `${PREFIX}${parts.join('|')}`;
const button = (customId, label, style, emoji) => {
  const b = new ButtonBuilder().setCustomId(customId).setLabel(N.cut(label, 80)).setStyle(style);
  return emoji ? b.setEmoji(emoji) : b;
};
const row = (...c) => new ActionRowBuilder().addComponents(...c);
const text = (t) => new TextDisplayBuilder().setContent(t);
const line = () => new SeparatorBuilder();
const label = (title, description) => {
  const l = new LabelBuilder().setLabel(N.cut(title, 45));
  return description ? l.setDescription(N.cut(description, 100)) : l;
};
const input = (customId, style = TextInputStyle.Short) => new TextInputBuilder().setCustomId(customId).setStyle(style);
/** Names go into markdown; a stray * or _ must not eat the rest of the line. */
const md = (s) => String(s).replace(/([\\*_~|>#[\]()])/g, '\\$1');
// Someone ordered for by name may not be in this server, where a mention would show as unknown.
const who = (o) => (o.userId && !o.byName ? `<@${o.userId}>` : `**${md(o.name)}**`);
const problem = (msg) => ({ content: msg, embeds: [], components: [], ephemeral: true, allowedMentions: { parse: [] } });

/** "Nay (+5k perkedel), Budi (tambah telor)": extras that are in no total yet. */
const uncountedText = (list) => list.map((x) => `${x.who.join(', ')} (${x.text})`).join(', ');

// ---------- public card ----------
function orderLines(orders, budget, covered) {
  const out = [];
  let used = 0;
  for (const o of orders) {
    const price = N.unpriced(o.lines) ? 'harga nyusul' : N.short(N.sum(o.lines));
    const l = `${who(o)} **${price}**${covered.has(o.key) ? ' ✅' : ''} ${md(N.linesText(o.lines))}`;
    if (used + l.length > budget) { out.push(`dan ${orders.length - out.length} orang lagi, lengkapnya di **Atur**`); break; }
    out.push(l);
    used += l.length + 1;
  }
  return out.join('\n');
}

function statusLine(s) {
  if (!s.deadline) return 'Masih buka';
  const t = Math.floor(s.deadline / 1000);
  return `Tutup <t:${t}:t>, <t:${t}:R>`;
}

/** Link to the posted bill, or null when it was deleted since. */
function billUrl(s) {
  const inv = s.invoiceId && require('../utils/invoice-db.cjs').getInvoice(s.invoiceId);
  return inv?.messageId ? `https://discord.com/channels/${inv.guildId}/${inv.channelId}/${inv.messageId}` : null;
}

/** The bill of a nitip was deleted: redraw the card that linked to it, if there is one. */
async function refreshBilledCard(client, invoiceId) {
  const s = Object.values(N.readDB().sessions).find((x) => x.invoiceId === invoiceId);
  if (s) await refreshCard(client, s.id);
}

/** A taste of the menu, shown until someone orders there. */
function menuTeaser(place) {
  const items = N.getMenu(place)?.items || [];
  if (!items.length) return 'Tulis sendiri pesenannya';
  const some = items.slice(0, 3).map((i) => `${md(i.name)} ${N.short(i.price)}`).join(', ');
  return items.length > 3 ? `${some}, +${items.length - 3} lagi` : some;
}

function cardComponents(s) {
  const places = N.activePlaces(s);
  const all = N.people(s);
  const open = s.status === 'open';
  // On a bill the ticks are the bill's own business.
  const loose = open || s.status === 'closed' ? N.uncounted(s) : [];
  const covered = open || s.status === 'closed' ? require('./prepay.cjs').coveredKeys(s) : new Set();
  const box = new ContainerBuilder().setAccentColor(COLOR[s.status]);
  box.addMediaGalleryComponents(new MediaGalleryBuilder().addItems((i) => i.setURL(bannerUrl(s.status)).setDescription(BANNER[s.status])));
  box.addTextDisplayComponents(text(`Yang beli <@${s.creator.id}>${open ? `\n${statusLine(s)}` : ''}`));

  if (s.status !== 'cancelled') {
    for (const p of places) {
      const here = all.map((o) => ({ ...o, lines: o.lines.filter((l) => l.place === p.name) })).filter((o) => o.lines.length);
      if (!open && !here.length) continue;
      box.addSeparatorComponents(line());
      const title = `### ${icon(p.name)} ${md(p.name)}`;
      // The button sits next to the place it orders from.
      if (open) {
        box.addSectionComponents(new SectionBuilder()
          .addTextDisplayComponents(text(`${title}\n-# ${here.length ? `${here.length} orang` : menuTeaser(p.name)}`))
          .setButtonAccessory(button(id('form', s.id, p.index), 'Pesen', ButtonStyle.Success)));
      } else box.addTextDisplayComponents(text(title));
      if (here.length) box.addTextDisplayComponents(text(orderLines(here, CARD_BUDGET / places.length, covered)));
    }
    if (all.length) {
      const missing = all.filter((o) => N.unpriced(o.lines)).length;
      box.addSeparatorComponents(line());
      box.addTextDisplayComponents(text(`**${all.length} orang, ${N.rp(N.total(s))}**${missing ? `\n-# ${missing} orang harganya nyusul` : ''}${covered.size ? `\n-# ✅ ${covered.size} orang udah kebayar` : ''}${loose.length ? `\n-# ⚠️ Belum kehitung: ${N.cut(md(uncountedText(loose)), 300)}` : ''}`));
    }
  }

  // Up front: what the current stage needs. Only its main step is green, the rest stays quiet.
  if (open && N.hasHistory(places.map((p) => p.name))) box.addActionRowComponents(row(button(id('again', s.id), 'Ulang pesenan terakhir', ButtonStyle.Secondary, '🔁')));
  const buttons = open ? [button(id('people', s.id), 'Pesenin orang', ButtonStyle.Secondary, '👥')] : [];
  if (open && all.length) buttons.unshift(button(id('change', s.id), 'Ubah pesenan', ButtonStyle.Secondary, '✏️'));
  if (s.status === 'closed' && all.length) {
    box.addActionRowComponents(row(
      button(id('billform', s.id), 'Jadiin tagihan', ButtonStyle.Success, '🧾'),
      button(id('recap', s.id), 'Copy recap', ButtonStyle.Secondary, '📋'),
    ));
    buttons.push(button(id('soldform', s.id), 'Ada yang habis', ButtonStyle.Secondary, '🚫'));
    if (loose.length) buttons.unshift(button(id('extraform', s.id), 'Hitung tambahan', ButtonStyle.Primary, '➕'));
  }
  if ((open || s.status === 'closed') && all.some((o) => o.userId && o.userId !== s.creator.id)) buttons.push(button(id('prepay', s.id), 'Bayar duluan', ButtonStyle.Secondary, '💸'));
  const bill = s.status === 'billed' && billUrl(s);
  if (bill) buttons.push(new ButtonBuilder().setURL(bill).setLabel('Lihat tagihan').setStyle(ButtonStyle.Link).setEmoji('🧾'));
  buttons.push(button(id('manage', s.id), 'Atur', ButtonStyle.Secondary, '⚙️'));
  box.addActionRowComponents(row(...buttons));
  return [box];
}

// Unknown Channel, Unknown Message: somebody already removed it.
const GONE = [10003, 10008];

function cardPayload(s) {
  const ping = s.roles?.length ? [text(`${s.roles.map((r) => `<@&${r}>`).join(' ')}`)] : [];
  return { components: [...ping, ...cardComponents(s)], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
}

const BURIED = 3;                 // this many chat messages under an open card and it moves down
const FOLLOW_MS = 6 * 3600e3;     // a card nobody closes stops following the chat after this

/**
 * Has the chat pushed this open card up? Siggy's own messages don't count, or two open cards would
 * keep jumping over each other. A card somebody deleted by hand is not buried: it stays gone.
 */
async function isBuried(client, channel, s) {
  if (s.status !== 'open') return false;
  const from = await channel.messages.fetch({ after: String(BigInt(s.messageId) - 1n), limit: 20 });
  return from.has(s.messageId) && from.filter((m) => m.author.id !== client.user.id).size >= BURIED;
}

/**
 * The first card pinged the roles, and deleting it would take that ping out of everyone's inbox.
 * It stays as one line that links to wherever the card is now. Naming the roles on an edit keeps
 * the mention and notifies nobody; leaving them out strips it from the message.
 */
async function pointToCard(channel, s) {
  if (!s.pingCard || s.pingCard.gone || s.pingCard.to === s.messageId) return;
  const url = `https://discord.com/channels/${s.guildId}/${s.channelId}/${s.messageId}`;
  const content = `${s.roles.map((r) => `<@&${r}>`).join(' ')}\nMau nitip apa? Kartunya pindah ke bawah: ${url}`;
  try {
    await channel.messages.edit(s.pingCard.id, { components: [text(content)], flags: MessageFlags.IsComponentsV2, allowedMentions: { roles: s.roles } });
    N.setPingCard(s.id, { to: s.messageId });
  } catch (e) {
    if (GONE.includes(e.code)) N.setPingCard(s.id, { gone: true });
    else console.error(`[Nitip] pointing ${s.pingCard.id} to the card failed:`, e.message);
  }
}

/** Post the card again at the bottom, pinging nobody. The old one goes only once the new one is up. */
async function moveCard(channel, s) {
  const payload = cardPayload(s);
  const sent = await channel.send({ ...payload, flags: payload.flags | MessageFlags.SuppressNotifications });
  N.replaceCard(s.id, sent.id);
  await pointToCard(channel, N.getSession(s.id));
  await dropOldCards(channel, N.getSession(s.id));
}

/** Delete the cards this one replaced. One that fails stays on record for the next minute. */
async function dropOldCards(channel, s) {
  for (const messageId of s.oldCards || []) {
    try { await channel.messages.delete(messageId); }
    catch (e) {
      if (!GONE.includes(e.code)) { console.error(`[Nitip] deleting old card ${messageId} failed:`, e.message); continue; }
    }
    N.forgetCard(s.id, messageId);
  }
}

/** Every minute: bring buried cards back down. */
async function followChat(client) {
  for (const s of N.liveCards(FOLLOW_MS)) {
    try {
      const channel = await client.channels.fetch(s.channelId);
      await pointToCard(channel, s);
      if (s.oldCards?.length) await dropOldCards(channel, s);
      if (Date.now() - s.createdAt < FOLLOW_MS && await isBuried(client, channel, s)) await refreshCard(client, s.id);
    } catch (e) { console.error(`[Nitip] following the chat with ${s.id} failed:`, e.message); }
  }
}

/**
 * Redraw the card, at the bottom of the chat when it got buried.
 * Several people order in the same second, so redraws of one card run one after
 * the other and always draw the newest state; clicks that arrive meanwhile share the next redraw.
 */
const redraws = new Map();
function refreshCard(client, sid) {
  const cur = redraws.get(sid);
  if (cur) { cur.again = true; return cur.done; }
  const job = { again: false };
  redraws.set(sid, job);
  job.done = (async () => {
    do {
      job.again = false;
      try {
        const s = N.getSession(sid);
        if (s?.messageId) {
          const channel = await client.channels.fetch(s.channelId);
          // Not being able to move it must not cost the update itself.
          const buried = await isBuried(client, channel, s).catch((e) => { console.error(`[Nitip] reading chat for ${sid} failed:`, e.message); return false; });
          const moved = buried && await moveCard(channel, s).then(() => true, (e) => { console.error(`[Nitip] moving ${sid} failed:`, e.message); return false; });
          // Only the first card pinged; an edit has to name the roles again or it loses the mention.
          const now = N.getSession(sid);
          if (!moved) await channel.messages.edit(now.messageId, { ...cardPayload(s), allowedMentions: s.roles?.length && !now.pingCard ? { roles: s.roles } : { parse: [] } });
        }
      } catch (e) { console.error(`[Nitip] redraw ${sid} failed:`, e.message); }
    } while (job.again);
    redraws.delete(sid);
  })();
  return job.done;
}

// ---------- forms ----------
function openModal(guildId) {
  const names = placesFor(guildId).slice(0, N.SELECT_MAX);
  const menus = N.readMenus();
  const modal = new ModalBuilder().setCustomId(id('open')).setTitle('Buka nitip');
  if (names.length) {
    modal.addLabelComponents(label('Dari mana?', 'Boleh lebih dari satu').setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId('places').setPlaceholder('Pilih tempat').setRequired(false)
        .setMinValues(0).setMaxValues(Math.min(names.length, N.MAX_PLACES))
        .addOptions(names.map((n) => ({ label: N.cut(n, 100), value: N.cut(n, 100), description: `${menus[n].items.length} menu` })))));
  }
  modal.addLabelComponents(
    label('Tempat lain', 'Yang belum ada di daftar. Orang ngetik sendiri pesenannya')
      .setTextInputComponent(input('other').setRequired(false).setMaxLength(100).setPlaceholder('Warteg, Gacoan')),
    label('Tutup jam berapa?', 'Kosongin kalau mau nutup sendiri')
      .setTextInputComponent(input('deadline').setRequired(false).setMaxLength(5).setPlaceholder('11:45')),
  );
  const roles = new RoleSelectMenuBuilder().setCustomId('roles').setRequired(false).setMinValues(0).setMaxValues(5).setPlaceholder('Gak manggil siapa-siapa');
  const last = N.readDB().roles[guildId] || [];
  if (last.length) roles.setDefaultRoles(last);
  modal.addLabelComponents(label('Panggil siapa?', 'Di-ping pas dibuka, sama 5 menit sebelum tutup').setRoleSelectMenuComponent(roles));
  return modal;
}

function orderModal(s, place, targetKey) {
  const menu = N.getMenu(place.name);
  const options = (menu?.options || []).slice(0, 3);
  const groups = N.menuGroups(menu, 4 - options.length);
  const modal = new ModalBuilder().setCustomId(id('order', s.id, place.index, targetKey || '')).setTitle(N.cut(`Pesen ${place.name}`, 45));

  groups.forEach((g, i) => modal.addLabelComponents(label(g.label, i === 0 ? 'Boleh lebih dari satu' : null).setStringSelectMenuComponent(
    new StringSelectMenuBuilder().setCustomId(`m${i}`).setPlaceholder('Pilih menu').setRequired(false).setMinValues(0).setMaxValues(g.items.length)
      .addOptions(g.items.map((it) => ({ label: N.cut(it.name, 100), value: N.cut(it.name, 100), description: N.rp(it.price) }))))));
  options.forEach((o, i) => modal.addLabelComponents(label(o.name).setStringSelectMenuComponent(
    new StringSelectMenuBuilder().setCustomId(`o${i}`).setPlaceholder('Bebas').setRequired(false).setMinValues(0).setMaxValues(1)
      .addOptions(o.choices.map((c) => ({ label: N.cut(c, 100), value: N.cut(c, 100) }))))));

  modal.addLabelComponents(groups.length
    ? label('Catatan', 'Nambah, atau gak ada di menu? Tulis aja: tambah nasi, perkedel 5k')
      .setTextInputComponent(input('text').setRequired(false).setMaxLength(200).setPlaceholder('Gak pake sayur, perkedel 5k'))
    : label('Mau pesen apa?', 'Satu baris satu pesenan. Harganya boleh nyusul')
      .setTextInputComponent(input('text', TextInputStyle.Paragraph).setRequired(true).setMaxLength(400).setPlaceholder('Nasi ayam 18k\nEs teh 5k')));
  return modal;
}

/** The order form again, for one line, filled in with what it is now. */
function editModal(s, order, index) {
  const l = order.lines[index];
  const menu = N.getMenu(l.place);
  const start = N.editStart(l);
  const options = (menu?.options || []).slice(0, 3);
  const groups = N.menuGroups(menu, 4 - options.length);
  const modal = new ModalBuilder().setCustomId(id('editsave', s.id, order.key, index, N.lineTag(l))).setTitle(N.cut(`Ubah ${N.lineText(l)}`, 45));
  const pick = (customId, placeholder, list) => new StringSelectMenuBuilder().setCustomId(customId).setPlaceholder(placeholder)
    .setRequired(false).setMinValues(0).setMaxValues(1).addOptions(list);

  groups.forEach((g, i) => modal.addLabelComponents(label(g.label).setStringSelectMenuComponent(pick(`m${i}`, 'Ganti jadi', g.items.map((it) => (
    { label: N.cut(it.name, 100), value: N.cut(it.name, 100), description: N.rp(it.price), default: it.name === start.item?.name }))))));
  options.forEach((o, i) => modal.addLabelComponents(label(o.name).setStringSelectMenuComponent(pick(`o${i}`, 'Bebas', o.choices.map((c) => (
    { label: N.cut(c, 100), value: N.cut(c, 100), default: l.opts.includes(c) }))))));
  const box = input('text').setRequired(!groups.length).setMaxLength(200);
  if (start.text) box.setValue(N.cut(start.text, 200));
  modal.addLabelComponents((groups.length ? label('Catatan', 'Nambah, atau gak ada di menu? Tulis aja: tambah nasi, perkedel 5k') : label('Pesenannya', 'Nama sama harga: es teh 5k')).setTextInputComponent(box));
  return modal;
}

function setupModal(s) {
  const active = N.activePlaces(s).map((p) => p.name);
  const names = [...new Set([...active, ...placesFor(s.guildId)])].slice(0, N.SELECT_MAX);
  const deadline = input('deadline').setRequired(false).setMaxLength(5).setPlaceholder('11:45');
  if (s.deadline && s.deadline > Date.now()) deadline.setValue(N.wibTime(s.deadline));
  return new ModalBuilder().setCustomId(id('setup', s.id)).setTitle('Ganti tempat atau jam').addLabelComponents(
    label('Tempat', 'Kalau dicopot, yang udah pesen di situ dikasih tau').setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId('places').setRequired(false).setMinValues(0).setMaxValues(Math.min(names.length, N.MAX_PLACES))
        .addOptions(names.map((n) => ({ label: N.cut(n, 100), value: N.cut(n, 100), default: active.includes(n) })))),
    label('Tempat lain', 'Yang belum ada di daftar').setTextInputComponent(input('other').setRequired(false).setMaxLength(100).setPlaceholder('Warteg, Gacoan')),
    label('Tutup jam berapa?', 'Kosongin kalau mau nutup sendiri').setTextInputComponent(deadline),
  );
}

/** The name this person already goes by on bills, so recaps keep them as one person. */
function billNameOf() {
  const names = new Map();
  const { readDB } = require('../utils/invoice-db.cjs');
  for (const inv of Object.values(readDB().invoices).sort((a, b) => a.createdAt - b.createdAt)) {
    for (const p of inv.participants || []) if (/^\d+$/.test(String(p.userId))) names.set(String(p.userId), p.username);
  }
  return (o) => (o.userId && names.get(o.userId)) || o.name;
}

function billModal(s) {
  const names = N.billNames(s, billNameOf());
  const title = N.activePlaces(s).filter((p) => names.some((o) => o.lines.some((l) => l.place === p.name))).map((p) => p.name).join(' + ');
  let body = s.draft?.people || N.billText(names);
  if (body.length > 3900) body = body.split('\n').map((l) => N.cut(l, Math.floor(3900 / names.length) - 1)).join('\n');
  const loose = N.uncounted(s);
  const extra = input('extra').setRequired(false).setMaxLength(12).setPlaceholder('10k');
  if (s.draft?.extra) extra.setValue(s.draft.extra);
  return new ModalBuilder().setCustomId(id('bill', s.id)).setTitle('Jadiin tagihan').addLabelComponents(
    label('Judul').setTextInputComponent(input('title').setRequired(true).setMaxLength(100).setValue(N.cut(s.draft?.title || title || 'Makan siang', 100))),
    label('Orang dan harganya', loose.length ? `Belum kehitung: ${uncountedText(loose)}` : 'Betulin kalau harganya beda. Tanda ? wajib diganti harga')
      .setTextInputComponent(input('people', TextInputStyle.Paragraph).setRequired(true).setMaxLength(4000).setValue(body)),
    label('Ongkir atau parkir', 'Dibagi rata ke semua orang di atas').setTextInputComponent(extra),
  );
}

/** Something ran out: what, what instead, and optionally for whom. One form per place. */
function soldOutModal(s, place) {
  const items = N.orderedItems(s, place.name).slice(0, N.SELECT_MAX);
  const groups = N.menuGroups(N.getMenu(place.name), 2);
  const who = N.people(s).filter((o) => o.lines.some((l) => l.place === place.name)).slice(0, N.SELECT_MAX);
  const modal = new ModalBuilder().setCustomId(id('sold', s.id, place.index)).setTitle(N.cut(`Habis di ${place.name}`, 45));
  modal.addLabelComponents(label('Apa yang habis?', 'Boleh lebih dari satu').setStringSelectMenuComponent(
    new StringSelectMenuBuilder().setCustomId('gone').setPlaceholder('Pilih yang habis').setRequired(true).setMinValues(1).setMaxValues(items.length)
      .addOptions(items.map((i) => ({ label: N.cut(i.name, 100), value: N.cut(i.name, 100), description: N.cut(i.who.join(', '), 100) })))));
  groups.forEach((g, i) => modal.addLabelComponents(label(N.cut(groups.length > 1 ? `Ganti jadi: ${g.label}` : 'Ganti jadi', 45), i === 0 ? 'Harganya ikut menu' : null)
    .setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId(`to${i}`).setPlaceholder('Pilih gantinya').setRequired(false).setMinValues(0).setMaxValues(1)
      .addOptions(g.items.map((it) => ({ label: N.cut(it.name, 100), value: N.cut(it.name, 100), description: N.rp(it.price) }))))));
  modal.addLabelComponents(
    label(groups.length ? 'Atau tulis sendiri' : 'Ganti jadi', 'Gak ada gantinya? Tulis: hapus')
      .setTextInputComponent(input('text').setRequired(false).setMaxLength(100).setPlaceholder('Ayam bakar 18k')),
    label('Buat siapa?', 'Kosongin = semua yang mesen itu').setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId('who').setPlaceholder('Semua yang mesen').setRequired(false).setMinValues(0).setMaxValues(who.length)
        .addOptions(who.map((o) => ({ label: N.cut(o.name, 100), value: o.key, description: N.cut(N.linesText(o.lines.filter((l) => l.place === place.name)), 100) })))),
  );
  return modal;
}

/** The place charges something else now: which items, and the new price. */
function priceModal(s, place) {
  const lines = N.people(s).flatMap((o) => o.lines.filter((l) => l.place === place.name));
  const items = N.orderedItems(s, place.name).slice(0, N.SELECT_MAX).map((i) => {
    const prices = [...new Set(lines.filter((l) => l.name.toLowerCase() === i.name.toLowerCase()).map((l) => (l.price == null ? 'harga nyusul' : N.short(l.price))))];
    return { label: N.cut(i.name, 100), value: N.cut(i.name, 100), description: N.cut(`${prices.join(' / ')}: ${i.who.join(', ')}`, 100) };
  });
  if (items.length === 1) items[0].default = true;
  return new ModalBuilder().setCustomId(id('price', s.id, place.index)).setTitle(N.cut(`Harga ${place.name}`, 45)).addLabelComponents(
    label('Yang harganya berubah', 'Boleh lebih dari satu, asal harga barunya sama').setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId('items').setPlaceholder('Pilih menunya').setRequired(true).setMinValues(1).setMaxValues(items.length).addOptions(items)),
    label('Harga barunya', 'Per porsi').setTextInputComponent(input('amount').setRequired(true).setMaxLength(20).setPlaceholder('17k')),
  );
}

/** One price box per extra that is in no total yet, filled in with what the person typed. */
function extrasModal(s, list) {
  return new ModalBuilder().setCustomId(id('extras', s.id)).setTitle('Hitung tambahan').addLabelComponents(...list.slice(0, 5).map((x) => {
    const box = input(`x${x.id}`).setRequired(false).setMaxLength(12).setPlaceholder('5k');
    if (x.price) box.setValue(N.short(x.price));
    return label(`${x.text}: ${x.who.join(', ')}`, `${x.place}. Harga per orang, 0 = gratis, kosongin = nanti`).setTextInputComponent(box);
  }));
}

function menuModal(place) {
  const menu = place ? N.getMenu(place) : null;
  const body = input('body', TextInputStyle.Paragraph).setRequired(true).setMaxLength(4000)
    .setPlaceholder('# Makanan\nNasi goreng 15k\n# Minuman\nEs teh 5k\n? Pedas: Gak pedes, Sedeng, Pedes');
  if (menu) body.setValue(N.menuToText(menu).slice(0, 4000));
  const name = input('name').setRequired(true).setMaxLength(45);
  if (place) name.setValue(place);
  return new ModalBuilder().setCustomId(id('menusave')).setTitle(place ? N.cut(`Menu ${place}`, 45) : 'Tempat baru').addLabelComponents(
    label('Nama tempat').setTextInputComponent(name),
    label('Menu', 'Satu baris satu menu. # kategori, ? pilihan, [kata] = cuma buat menu itu').setTextInputComponent(body),
  );
}

// ---------- private panels ----------
function orderPanel(s, key, actorId, note) {
  const order = N.findOrder(s, key);
  const lines = order ? N.linesOf(s, order) : [];
  const mine = key === actorId;
  const locked = N.mayEdit(s, actorId, key);
  const loose = N.uncounted(s).filter((x) => x.keys.includes(key));
  const embed = new EmbedBuilder().setColor(YELLOW).setTitle(mine ? 'Pesenan lo' : N.cut(`Pesenan ${order?.name || 'orang'}`, 256));
  embed.setDescription(N.cut([
    note,
    lines.map((l) => `**${l.price == null ? 'harga nyusul' : N.short(l.price * l.qty)}** ${md(N.lineText(l))}`).join('\n') || 'Masih kosong.',
    lines.length > 1 ? `Total **${N.rp(N.sum(lines))}**` : null,
    loose.length ? `⚠️ Belum kehitung: ${md(loose.map((x) => x.text).join(', '))}\nTau harganya? Klik **Ubah pesenan**, tulis kayak gini: \`perkedel 5k\`` : null,
    locked,
  ].filter(Boolean).join('\n\n'), 4000));

  const components = [];
  if (!locked) {
    const places = N.activePlaces(s);
    components.push(row(...places.map((p) => button(id('form', s.id, p.index, mine ? '' : key),
      places.length > 1 ? p.name : (lines.length ? 'Tambah' : 'Pesen'), lines.length ? ButtonStyle.Secondary : ButtonStyle.Success))));
    if (lines.length) {
      const own = order.lines.map((l, i) => ({ l, i })).filter(({ l }) => lines.includes(l));
      components.unshift(row(own.length === 1
        ? button(id('edit', s.id, key, own[0].i, N.lineTag(own[0].l)), 'Ubah pesenan', ButtonStyle.Primary, '✏️')
        : new StringSelectMenuBuilder().setCustomId(id('edit', s.id, key)).setPlaceholder('Ubah yang mana?')
          .addOptions(own.map(({ l, i }) => ({ label: N.cut(N.lineText(l), 100), value: `${i}${SEP}${N.lineTag(l)}`, description: N.cut(l.place, 100) })))));
      components.push(row(new StringSelectMenuBuilder().setCustomId(id('rm', s.id, key)).setPlaceholder('Hapus yang mana?')
        .addOptions(own
          .map(({ l, i }) => ({ label: N.cut(N.lineText(l), 100), value: N.cut(`${i}${SEP}${l.name}`, 100), description: l.price == null ? 'Harga nyusul' : N.rp(l.price) })))));
    }
    const more = [];
    if (!mine && !lines.length && order && N.lastOrder(s, order).length) more.push(button(id('again', s.id, key), 'Ulang pesenan terakhir', ButtonStyle.Primary, '🔁'));
    if (!mine) more.push(button(id('people', s.id), 'Orang lain lagi', ButtonStyle.Secondary, '👥'));
    if (more.length) components.push(row(...more));
  }
  return { content: '', embeds: [embed], components, ephemeral: true };
}

function managePanel(s, note) {
  const all = N.people(s);
  const list = N.shoppingText(s);
  const missing = all.filter((o) => N.unpriced(o.lines));
  const loose = s.status === 'open' || s.status === 'closed' ? N.uncounted(s) : [];
  const short = require('./prepay.cjs').shorts(s).slice(0, N.SELECT_MAX);
  const named = (list) => list.map((p) => `**${md(p.name)}** ${N.rp(p.due)}`).join(', ');
  const [open, lent] = [short.filter((p) => !p.covered), short.filter((p) => p.covered)];
  const embed = new EmbedBuilder().setColor(COLOR[s.status])
    .setTitle(all.length ? `Belanjaan ${all.length} orang, ${N.rp(N.total(s))}` : 'Belum ada yang pesen')
    .setDescription(N.cut([
      note,
      list ? `\`\`\`\n${N.cut(list, 3000)}\n\`\`\`` : null,
      missing.length ? `Harganya belum ada: ${missing.map(who).join(', ')}` : null,
      loose.length ? `⚠️ Belum kehitung: ${N.cut(md(uncountedText(loose)), 500)}` : null,
      open.length ? N.cut(`⚠️ Udah bayar tapi kurang: ${named(open)}`, 400) : null,
      lent.length ? N.cut(`🤝 Lo talangin dulu, masuk ke tagihan mereka berikutnya: ${named(lent)}`, 400) : null,
    ].filter(Boolean).join('\n\n') || 'Pesenan orang bakal kejumlah di sini, tinggal dibaca pas mesen.', 4000));

  const rows = [];
  if (all.length && s.status !== 'cancelled') {
    const tools = [button(id('recap', s.id), 'Copy recap', ButtonStyle.Secondary, '📋')];
    if (s.status !== 'billed') tools.push(button(id('soldform', s.id), 'Ada yang habis', ButtonStyle.Secondary, '🚫'), button(id('priceform', s.id), 'Harga berubah', ButtonStyle.Secondary, '🏷️'));
    if (loose.length) tools.unshift(button(id('extraform', s.id), 'Hitung tambahan', ButtonStyle.Primary, '➕'));
    rows.push(row(...tools));
  }
  if (short.length) {
    rows.push(row(new StringSelectMenuBuilder().setCustomId(id('short', s.id)).setPlaceholder('Yang kurang: tagih atau talangin?')
      .addOptions(short.map((p) => ({ label: N.cut(`${p.name}, kurang ${N.rp(p.due)}`, 100), value: p.key, description: N.cut(`Udah masuk ${N.rp(p.have)} dari ${N.rp(p.sum)}${p.covered ? ', lo talangin' : p.asked ? ', udah ditagih' : ''}`, 100) })))));
  }
  if (s.status === 'billed') {
    embed.setFooter({ text: 'Udah jadi tagihan' });
    if (s.invoiceId && !require('../utils/invoice-db.cjs').getInvoice(s.invoiceId)) {
      embed.setFooter({ text: 'Tagihannya udah dihapus, bisa dibikin lagi' });
      rows.push(row(button(id('billform', s.id), 'Bikin tagihan lagi', ButtonStyle.Primary)));
    }
  } else if (s.status === 'cancelled') {
    rows.push(row(button(id('reopen', s.id), 'Buka lagi', ButtonStyle.Success)));
  } else {
    const first = s.status === 'open'
      ? [button(id('close', s.id), 'Tutup nitip', all.length ? ButtonStyle.Primary : ButtonStyle.Secondary)]
      : [button(id('billform', s.id), 'Jadiin tagihan', ButtonStyle.Success).setDisabled(!all.length), button(id('reopen', s.id), 'Buka lagi', ButtonStyle.Secondary)];
    rows.push(row(...first, button(id('people', s.id), 'Pesenin orang', ButtonStyle.Secondary)));
    rows.push(row(button(id('setupform', s.id), 'Ganti tempat atau jam', ButtonStyle.Secondary), button(id('cancel', s.id), 'Batalin', ButtonStyle.Danger)));
  }
  return { content: '', embeds: [embed], components: rows, ephemeral: true };
}

/** One person who is short, and the two ways out. The amount is in the ids, so an old panel can't act on a new one. */
function shortPanel(s, p) {
  const embed = new EmbedBuilder().setColor(YELLOW).setTitle(N.cut(`${p.name} kurang ${N.rp(p.due)}`, 256))
    .setDescription(`Pesenannya ${N.rp(p.sum)}, yang udah masuk ${N.rp(p.have)}.${p.covered ? '\nLo talangin dulu, kurangnya masuk ke tagihan dia berikutnya.'
      : `${p.row != null ? '\nKurangnya udah ditagih di tagihannya.' : p.asked ? '\nUdah ditagih lewat DM.' : ''}\n\n**Talangin** = tagihan ini lunas, kurangnya otomatis masuk ke tagihan dia berikutnya.`}`);
  const buttons = p.covered ? [] : [button(id('shortgift', s.id, p.key, p.due), `Talangin ${N.rp(p.due)}`, ButtonStyle.Secondary)];
  if (p.row == null) buttons.unshift(button(id('shortask', s.id, p.key, p.due), p.covered ? 'Gak jadi, tagih sekarang' : p.asked ? 'Tagih lagi' : `Tagih ${N.rp(p.due)}`, ButtonStyle.Primary));
  return { content: '', embeds: [embed], components: [row(...buttons, button(id('manage', s.id), 'Balik', ButtonStyle.Secondary))], ephemeral: true };
}

/**
 * One private message per seller. The order is the message text and nothing else, so
 * "Copy Text" gives exactly what goes to the seller; the rest sits in the embed.
 */
function recapMessages(s) {
  return N.sellerRecap(s).flatMap((p) => {
    const parts = [''];
    for (const r of p.text.split('\n\n')) {
      const cur = parts[parts.length - 1];
      if (cur.length + r.length > 1900) parts.push(r);
      else parts[parts.length - 1] = cur ? `${cur}\n\n${r}` : r;
    }
    return parts.map((content, i) => ({
      content,
      embeds: i < parts.length - 1 ? [] : [new EmbedBuilder().setColor(YELLOW).setTitle(N.cut(p.place, 256))
        .setDescription(`${p.qty} pesenan, ${N.rp(p.total)}${p.missing ? ', ada yang harganya nyusul' : ''}\nTahan atau klik kanan pesan ini, terus **Salin Teks**.`)],
      ephemeral: true, allowedMentions: { parse: [] },
    }));
  });
}

/** Who to order for: people who already ordered, then the saved people and the regulars from past bills. */
function peoplePanel(s) {
  const { readDB } = require('../utils/invoice-db.cjs');
  const { getDiscordIdByName } = require('../utils/payment-db.cjs');
  const had = N.people(s);
  const taken = (p) => p.userId === s.creator.id || had.some((o) => (p.userId ? o.userId === p.userId : o.name.toLowerCase() === p.name.toLowerCase()));
  const past = N.choices(Object.values(readDB().invoices), s.guildId, getDiscordIdByName).filter((p) => !taken(p));
  const option = (name, value, lines) => ({ label: N.cut(name, 100), value: N.cut(value, 100), ...(lines.length ? { description: N.cut(N.linesText(lines), 100) } : {}) });

  const rows = [];
  if (past.length) {
    rows.push(row(new StringSelectMenuBuilder().setCustomId(id('pickpast', s.id)).setPlaceholder('Siapa yang nitip?')
      .addOptions(past.slice(0, N.SELECT_MAX).map((p) => option(p.name, `${p.userId || ''}${SEP}${p.name}`, N.lastOrder(s, p))))));
  }
  if (had.length) {
    rows.push(row(new StringSelectMenuBuilder().setCustomId(id('pickhad', s.id)).setPlaceholder('Ubah pesenan yang udah masuk')
      .addOptions(had.slice(0, N.SELECT_MAX).map((o) => option(o.name, o.key, o.lines)))));
  }
  rows.push(row(new UserSelectMenuBuilder().setCustomId(id('pick', s.id)).setPlaceholder('Cari orang di server')));
  rows.push(row(button(id('guestform', s.id), 'Ketik nama baru', ButtonStyle.Secondary)));
  return { content: '', embeds: [new EmbedBuilder().setColor(YELLOW).setTitle('Pesenin siapa?').setDescription('Orangnya gak harus ada di server ini.')], components: rows, ephemeral: true };
}

// ---------- handlers ----------
const isPrivate = (i) => !!i.message?.flags?.has?.(MessageFlags.Ephemeral);
/** Answer in place when the click came from a private panel, otherwise open a new private panel. */
function show(interaction, payload) {
  if (!isPrivate(interaction)) return interaction.reply({ ...payload, allowedMentions: { parse: [] } });
  const { ephemeral, ...rest } = payload;
  return interaction.update({ ...rest, allowedMentions: { parse: [] } });
}
/** A refusal never replaces the panel the person was working in. */
const refuse = (interaction, msg) => interaction.reply(problem(msg));

const personOf = (user, member) => ({ key: user.id, userId: user.id, name: N.cut(N.clean(member?.displayName || user.globalName || user.username) || user.username, 32) });
const values = (interaction, field) => (interaction.fields.fields.has(field) ? interaction.fields.getStringSelectValues(field) || [] : []);

function placesFrom(interaction) {
  const picked = [...values(interaction, 'places')];
  const known = placesFor(interaction.guildId);
  for (const raw of (interaction.fields.getTextInputValue('other') || '').split(/[,\n]/)) {
    const name = N.cut(N.clean(raw), 45);
    if (!name) continue;
    const same = [...picked, ...known].find((k) => k.toLowerCase() === name.toLowerCase());
    if (!picked.includes(same || name)) picked.push(same || name);
  }
  return picked;
}
function submitSoldOut(interaction, s, [index]) {
  const place = s.places[Number(index)];
  const picked = [0, 1].flatMap((i) => values(interaction, `to${i}`));
  const typed = (interaction.fields.getTextInputValue('text') || '').trim();
  if (picked.length + (typed ? 1 : 0) !== 1) return refuse(interaction, 'Gantinya pilih satu aja: dari menu, atau tulis sendiri. Kalau gak ada gantinya, tulis `hapus`.');
  const drop = /^hapus$/i.test(typed);
  const to = drop ? null : N.replacementFor(place.name, picked[0], typed);
  if (!drop && !to) return refuse(interaction, 'Gantinya gak kebaca, coba lagi.');
  const gone = values(interaction, 'gone');
  const r = N.swapItems(s.id, interaction.user.id, { place: place.name, gone, to, keys: values(interaction, 'who') });
  if (r.error) return refuse(interaction, r.error);
  const note = `**${md(gone.join(', '))}** ${to ? `diganti **${md(to.name)}** ${to.price == null ? '(harga nyusul)' : N.short(to.price)}` : 'dihapus'} buat ${r.changed.map(who).join(', ')}.`
    + `\nTotal ${N.rp(r.before)}${r.before === r.after ? ', tetep' : ` jadi ${N.rp(r.after)}`}.`;
  return Promise.resolve(show(interaction, managePanel(r.session, note))).then(() => refreshCard(interaction.client, s.id));
}

/** What a price change did, for the opener. */
const priceNote = (r, what) => `${what} buat ${N.cut(r.changed.map(who).join(', '), 1000)}.\nTotal ${N.rp(r.before)} jadi ${N.rp(r.after)}.`;

function submitPrice(interaction, s, [index]) {
  const place = s.places[Number(index)];
  const names = values(interaction, 'items');
  const price = require('../utils/amount-parse.cjs').parseAmount(interaction.fields.getTextInputValue('amount'));
  if (!price || price < N.MIN_PRICE) return refuse(interaction, 'Harganya gak kebaca, belum ada yang berubah. Contoh: 17k');
  const r = N.setPrice(s.id, interaction.user.id, { place: place.name, names, price });
  if (r.error) return refuse(interaction, r.error);
  // The next order has to start from the new price, or this happens again tomorrow.
  const old = (N.getMenu(place.name)?.items || []).filter((i) => i.price !== price && names.some((n) => n.toLowerCase() === i.name.toLowerCase()));
  const menu = !old.length ? '' : mayEditMenu(interaction) ? (N.setMenuPrice(place.name, names, price), '\nHarga di menunya ikut diganti.')
    : '\n⚠️ Menunya masih harga lama, minta admin server ganti lewat `/nitip-menu`.';
  return Promise.resolve(show(interaction, managePanel(r.session, priceNote(r, `**${md(r.items.join(', '))}** jadi ${N.short(price)}`) + menu)))
    .then(() => refreshCard(interaction.client, s.id));
}

function submitExtras(interaction, s) {
  const { parseAmount } = require('../utils/amount-parse.cjs');
  const prices = {};
  for (const field of interaction.fields.fields.keys()) {
    const raw = (interaction.fields.getTextInputValue(field) || '').trim();
    if (!raw) continue;
    const price = /^0+$/.test(raw) ? 0 : parseAmount(raw);
    if (price == null || (price && price < N.MIN_PRICE)) return refuse(interaction, `Harga \`${N.cut(N.clean(raw), 20)}\` gak kebaca, belum ada yang berubah. Contoh: 5k`);
    prices[field.slice(1)] = price;
  }
  const r = N.countExtras(s.id, interaction.user.id, prices);
  if (r.error) return refuse(interaction, r.error);
  const what = r.done.map((x) => `**${md(x.text)}** ${prices[x.id] ? N.short(prices[x.id]) : 'gratis'} (${md(x.who.join(', '))})`).join(', ');
  return Promise.resolve(show(interaction, managePanel(r.session, `Kehitung: ${N.cut(what, 1000)}.\nTotal ${N.rp(r.before)}${r.before === r.after ? ', tetep' : ` jadi ${N.rp(r.after)}`}.`)))
    .then(() => refreshCard(interaction.client, s.id));
}

function deadlineFrom(interaction) {
  const raw = (interaction.fields.getTextInputValue('deadline') || '').trim();
  const at = raw ? N.parseDeadline(raw) : null;
  return { at, warn: raw && !at ? `Jam \`${N.clean(raw)}\` gak kebaca atau udah lewat, jadi nitipnya buka tanpa batas jam. Bisa diatur di **Atur**.` : null };
}

const handleNitip = (interaction) => interaction.showModal(openModal(interaction.guildId));

function handleNitipMenu(interaction) {
  if (!mayEditMenu(interaction)) return refuse(interaction, 'Yang bisa ngubah menu cuma admin server.');
  const names = N.placeNames().sort((a, b) => a.localeCompare(b)).slice(0, N.SELECT_MAX);
  const menus = N.readMenus();
  const rows = [];
  if (names.length) {
    rows.push(row(new StringSelectMenuBuilder().setCustomId(id('menupick')).setPlaceholder('Ubah menu yang mana?')
      .addOptions(names.map((n) => ({ label: N.cut(n, 100), value: N.cut(n, 100), description: `${menus[n].items.length} menu` })))));
  }
  rows.push(row(button(id('menunew'), 'Tempat baru', ButtonStyle.Success)));
  return interaction.reply({ embeds: [new EmbedBuilder().setColor(YELLOW).setTitle('Menu tempat makan').setDescription('Harga yang diubah kepake buat pesenan berikutnya. Kalau nitip lo ada yang lagi jalan, abis disimpen bisa disamain sekalian.')], components: rows, ephemeral: true });
}
// Prices here end up on people's bills.
const mayEditMenu = (interaction) => !!interaction.memberPermissions?.has('ManageGuild');

async function submitOpen(interaction) {
  const places = placesFrom(interaction);
  if (!places.length) return refuse(interaction, 'Pilih tempatnya dulu. Ketik `/nitip` lagi.');
  if (places.length > N.MAX_PLACES) return refuse(interaction, `Maksimal ${N.MAX_PLACES} tempat sekaligus. Ketik \`/nitip\` lagi.`);
  const { at, warn } = deadlineFrom(interaction);
  const roles = [...(interaction.fields.getSelectedRoles('roles')?.keys() || [])];
  const s = N.createSession({
    guildId: interaction.guildId, channelId: interaction.channelId, places, deadline: at, roles,
    creator: { id: interaction.user.id, username: interaction.user.username },
  });
  await interaction.reply({ ...cardPayload(s), allowedMentions: { roles } });
  const msg = await interaction.fetchReply();
  N.updateSession(s.id, (x) => { x.messageId = msg.id; return {}; });
  // Someone may have ordered before the message id was stored.
  if (N.getSession(s.id).orders.length) await refreshCard(interaction.client, s.id);
  if (warn) await interaction.followUp(problem(warn));
}

async function submitOrder(interaction, s, [index, target]) {
  const place = s.places[Number(index)];
  const picked = [0, 1, 2, 3].flatMap((i) => values(interaction, `m${i}`));
  const opts = [0, 1, 2].flatMap((i) => values(interaction, `o${i}`));
  const lines = N.linesFromForm({ place: place.name, picked, opts, text: interaction.fields.getTextInputValue('text') || '' });
  const person = target ? N.findOrder(s, target) : personOf(interaction.user, interaction.member);
  if (!person) return refuse(interaction, 'Orangnya gak ketemu, pilih ulang dari **Atur**.');
  const r = N.addLines(s.id, interaction.user.id, { key: person.key, userId: person.userId, name: person.name }, lines);
  if (r.error) return refuse(interaction, r.error);
  await show(interaction, orderPanel(r.session, person.key, interaction.user.id, 'Kecatet.'));
  return refreshCard(interaction.client, s.id);
}

async function submitSetup(interaction, s) {
  const { at, warn } = deadlineFrom(interaction);
  const r = N.setPlaces(s.id, interaction.user.id, placesFrom(interaction), at);
  if (r.error) return refuse(interaction, r.error);
  await show(interaction, managePanel(r.session, warn || 'Udah diganti.'));
  await refreshCard(interaction.client, s.id);
  const ids = r.affected.filter((o) => o.userId && o.userId !== s.creator.id).map((o) => o.userId);
  if (!ids.length) return;
  // They ordered something they will not get, so this one has to ping.
  const channel = await interaction.client.channels.fetch(s.channelId);
  await channel.send({
    content: `${ids.map((u) => `<@${u}>`).join(' ')} ${r.dropped.map(md).join(', ')} gak jadi. Pesen lagi di kartunya ya, sekarang: ${N.activePlaces(r.session).map((p) => md(p.name)).join(', ')}.`,
    allowedMentions: { users: ids },
    reply: s.messageId ? { messageReference: N.getSession(s.id).messageId, failIfNotExists: false } : undefined,
  });
}

async function submitBill(interaction, s) {
  const draft = { title: interaction.fields.getTextInputValue('title'), people: interaction.fields.getTextInputValue('people'), extra: interaction.fields.getTextInputValue('extra') || '' };
  const names = N.billNames(s, billNameOf());
  const parsed = N.parseBill(draft.people, names, draft.extra, s.creator.id);
  if (parsed.error) {
    // Keep what was typed; the button reopens the form with it.
    N.updateSession(s.id, (x) => { x.draft = draft; return {}; });
    return interaction.reply({ content: `${parsed.error}\n\nKetikan lo kesimpen.`, components: [row(button(id('billform', s.id), 'Lanjut betulin', ButtonStyle.Primary))], ephemeral: true });
  }
  await (isPrivate(interaction) ? interaction.deferUpdate() : interaction.deferReply({ ephemeral: true }));

  const { getInvoice } = require('../utils/invoice-db.cjs');
  const claim = N.claimBilling(s.id, interaction.user.id, (inv) => !getInvoice(inv));
  if (claim.error) return interaction.followUp(problem(claim.error));

  const channelId = INVOICE_CHANNEL[s.guildId] || s.channelId;
  try {
    const { invoice, rewards, deposits } = await require('./invoice-simple.cjs').createAndPostInvoice({
      guild: interaction.guild, channelId, creator: { id: interaction.user.id, username: interaction.user.username },
      title: N.clean(draft.title) || 'Makan siang', date: N.wibDate(s.createdAt), participants: parsed.participants,
      advances: require('./prepay.cjs').advancesOf(s, names),
    });
    const done = N.finishBilling(s.id, invoice.id);
    await require('./prepay.cjs').settleLate(interaction.client, s.id);
    await refreshCard(interaction.client, s.id);
    const link = `https://discord.com/channels/${s.guildId}/${channelId}/${invoice.messageId}`;
    const gifts = rewards.map((r) => `\n<@${r.userId}> gratis ${N.rp(r.amount)}, hadiah koleksi GIF ${r.category}.`).join('') + require('./deposit.cjs').depositLines(deposits);
    return interaction.editReply({ ...managePanel(done.session, `Tagihannya jadi: ${link}${gifts}`), ephemeral: undefined });
  } catch (e) {
    console.error(`[Nitip] bill for ${s.id} failed:`, e);
    N.releaseBilling(s.id);
    N.updateSession(s.id, (x) => { x.draft = draft; return {}; });
    return interaction.followUp(problem('Tagihannya gagal dibikin, belum ada yang ketagih. Coba klik **Jadiin tagihan** lagi, ketikan lo kesimpen.'));
  }
}

function submitMenu(interaction) {
  if (!mayEditMenu(interaction)) return refuse(interaction, 'Yang bisa ngubah menu cuma admin server.');
  const raw = N.cut(N.clean(interaction.fields.getTextInputValue('name')), 45);
  if (!raw) return refuse(interaction, 'Nama tempatnya kosong.');
  const name = N.placeNames().find((n) => n.toLowerCase() === raw.toLowerCase()) || raw;
  const { menu, error } = N.textToMenu(interaction.fields.getTextInputValue('body'));
  if (error) return refuse(interaction, `${error}\n\nMenunya belum kesimpen.`);
  const old = N.getMenu(name);
  N.saveMenu(name, menu);
  const extra = menu.options.length ? `, pilihan: ${menu.options.map((o) => md(o.name)).join(', ')}` : '';
  const saved = `Menu **${md(name)}** kesimpen: ${menu.items.length} menu${extra}.`;
  // Orders that are in already keep the price they were made at, unless the opener says so here.
  const behind = N.behindMenu(interaction.user.id, name, old).slice(0, 4);
  const notes = behind.map(({ moved, gone }) => [
    moved.length ? `Beda harga: ${moved.map((m) => `${md(m.name)} ${m.from == null ? '?' : N.short(m.from)} → ${N.short(m.to)}`).join(', ')}` : null,
    gone.length ? `Gak ada di menu baru: ${gone.map(md).join(', ')}` : null,
  ].filter(Boolean).join('\n'));
  return show(interaction, {
    content: N.cut([saved, behind.length ? '⚠️ **Pesenan di nitip lo yang lagi jalan masih harga lama.**' : null, ...notes].filter(Boolean).join('\n\n'), 2000),
    embeds: [], ephemeral: true,
    components: behind.map(({ session, index, moved, gone }) => row(
      ...(moved.length ? [button(id('samain', session.id, index), `Samain harga nitip jam ${N.wibTime(session.createdAt)}`, ButtonStyle.Primary)] : []),
      ...(gone.length ? [button(id('priceform', session.id, index), 'Ubah harga yang gak ada di menu', ButtonStyle.Secondary)] : []),
    )),
  });
}

/** Every button, select and form whose custom id starts with ntp|. */
async function handleNitipInteraction(interaction) {
  const [, action, sid, ...args] = interaction.customId.split('|');
  if (action === 'open') return submitOpen(interaction);
  if (action === 'menusave') return submitMenu(interaction);
  if (action === 'menunew' || action === 'menupick') {
    if (!mayEditMenu(interaction)) return refuse(interaction, 'Yang bisa ngubah menu cuma admin server.');
    return interaction.showModal(menuModal(action === 'menupick' ? interaction.values[0] : null));
  }

  const s = N.getSession(sid);
  if (!s) return refuse(interaction, 'Nitip ini udah gak ada.');
  const me = interaction.user.id;
  const client = interaction.client;

  switch (action) {
    case 'form': {
      const [index, target] = args;
      const place = s.places[Number(index)];
      const no = N.mayEdit(s, me, target || me) || (!place || place.off ? 'Tempat itu udah gak jadi.' : null);
      if (no) return refuse(interaction, no);
      // On the card, someone who already ordered here wants to see or change it; "Tambah" in the panel adds more.
      if (!isPrivate(interaction) && N.findOrder(s, me)?.lines.some((l) => l.place === place.name)) return show(interaction, orderPanel(s, me, me));
      return interaction.showModal(orderModal(s, { ...place, index: Number(index) }, target));
    }
    case 'order': return submitOrder(interaction, s, args);
    case 'again': {
      const person = args[0] ? N.findOrder(s, args[0]) : personOf(interaction.user, interaction.member);
      if (!person) return refuse(interaction, 'Orangnya gak ketemu, pilih ulang.');
      const r = N.repeatLast(sid, me, { key: person.key, userId: person.userId, name: person.name });
      if (r.error) return refuse(interaction, r.error);
      await show(interaction, orderPanel(r.session, person.key, me, r.already ? 'Udah pesen.' : 'Kecatet, sama kayak terakhir.'));
      return r.already ? undefined : refreshCard(client, sid);
    }
    case 'change': {
      const had = N.people(s);
      // The opener can fix anyone's order, so ask whose first.
      if (me === s.creator.id && had.some((o) => o.key !== me)) {
        return show(interaction, {
          content: '', ephemeral: true, embeds: [new EmbedBuilder().setColor(YELLOW).setTitle('Ubah pesenan siapa?')],
          components: [row(new StringSelectMenuBuilder().setCustomId(id('pickhad', s.id)).setPlaceholder('Pilih orangnya')
            .addOptions(had.slice(0, N.SELECT_MAX).map((o) => ({ label: N.cut(o.name, 100), value: o.key, description: N.cut(N.linesText(o.lines), 100) }))))],
        });
      }
      const order = N.findOrder(s, me);
      const no = N.mayEdit(s, me, me) || (order && N.linesOf(s, order).length ? null : 'Lo belum pesen. Klik **Pesen** di tempat yang lo mau.');
      if (no) return refuse(interaction, no);
      const lines = N.linesOf(s, order);
      return lines.length === 1 ? interaction.showModal(editModal(s, order, order.lines.indexOf(lines[0]))) : show(interaction, orderPanel(s, me, me));
    }
    case 'prepay': return require('./prepay.cjs').start(interaction, s);
    case 'edit': {
      const [index, tag] = interaction.values ? interaction.values[0].split(SEP) : args.slice(1);
      const order = N.findOrder(s, args[0]);
      const l = order?.lines[Number(index)];
      const no = N.mayEdit(s, me, args[0]) || (!l || N.lineTag(l) !== tag ? 'Pesenannya udah berubah, coba lagi.' : null);
      return no ? refuse(interaction, no) : interaction.showModal(editModal(s, order, Number(index)));
    }
    case 'editsave': {
      const [key, index, tag] = args;
      const r = N.editLine(sid, me, key, Number(index), tag, {
        picked: [0, 1, 2, 3].flatMap((i) => values(interaction, `m${i}`)), opts: [0, 1, 2].flatMap((i) => values(interaction, `o${i}`)),
        text: interaction.fields.getTextInputValue('text') || '',
      });
      if (r.error) return refuse(interaction, r.error);
      await show(interaction, orderPanel(r.session, key, me, 'Diubah.'));
      return refreshCard(client, sid);
    }
    case 'rm': {
      const [index, ...name] = interaction.values[0].split(SEP);
      const r = N.removeLine(sid, me, args[0], Number(index), name.join(SEP));
      if (r.error) return refuse(interaction, r.error);
      await show(interaction, orderPanel(r.session, args[0], me, 'Dihapus.'));
      return refreshCard(client, sid);
    }
  }

  if (action === 'recap') {
    const [first, ...rest] = recapMessages(s);
    if (!first) return refuse(interaction, 'Belum ada yang pesen.');
    await interaction.reply(first);
    for (const m of rest) await interaction.followUp(m);
    return undefined;
  }

  // "Atur" is the opener's panel; for anyone else it is their own order.
  if (action === 'manage' && me !== s.creator.id) return show(interaction, orderPanel(s, me, me));

  // Everything below is for whoever opened it.
  if (me !== s.creator.id) return refuse(interaction, `Ini cuma buat <@${s.creator.id}> yang buka nitipnya. Mau nitipin orang? Bilang aja ke situ.`);
  switch (action) {
    case 'manage': return show(interaction, managePanel(s));
    case 'close': case 'reopen': case 'cancel': {
      const r = N.setStatus(sid, me, { close: 'closed', reopen: 'open', cancel: 'cancelled' }[action]);
      if (r.error) return refuse(interaction, r.error);
      await show(interaction, managePanel(r.session, { close: 'Udah ditutup.', reopen: 'Dibuka lagi.', cancel: 'Dibatalin. Pesenannya masih kesimpen kalau mau dibuka lagi.' }[action]));
      return refreshCard(client, sid);
    }
    case 'soldform': {
      const places = N.activePlaces(s).filter((p) => N.orderedItems(s, p.name).length);
      const no = N.mayEdit(s, me, me);
      if (no || !places.length) return refuse(interaction, no || 'Belum ada yang pesen.');
      const place = args[0] ? places.find((p) => p.index === Number(args[0])) : places.length === 1 && places[0];
      if (place) return interaction.showModal(soldOutModal(s, place));
      return show(interaction, {
        content: '', ephemeral: true, embeds: [new EmbedBuilder().setColor(YELLOW).setTitle('Habisnya di mana?')],
        components: [row(...places.map((p) => button(id('soldform', s.id, p.index), N.cut(p.name, 80), ButtonStyle.Secondary)))],
      });
    }
    case 'sold': return submitSoldOut(interaction, s, args);
    case 'priceform': {
      const places = N.activePlaces(s).filter((p) => N.orderedItems(s, p.name).length);
      const no = N.mayEdit(s, me, me);
      if (no || !places.length) return refuse(interaction, no || 'Belum ada yang pesen.');
      const place = args[0] ? places.find((p) => p.index === Number(args[0])) : places.length === 1 && places[0];
      if (place) return interaction.showModal(priceModal(s, place));
      return show(interaction, {
        content: '', ephemeral: true, embeds: [new EmbedBuilder().setColor(YELLOW).setTitle('Harga di mana yang berubah?')],
        components: [row(...places.map((p) => button(id('priceform', s.id, p.index), N.cut(p.name, 80), ButtonStyle.Secondary)))],
      });
    }
    case 'price': return submitPrice(interaction, s, args);
    case 'extraform': {
      const list = N.uncounted(s);
      const no = N.mayEdit(s, me, me) || (list.length ? null : 'Semua tambahan udah kehitung.');
      return no ? refuse(interaction, no) : interaction.showModal(extrasModal(s, list));
    }
    case 'extras': return submitExtras(interaction, s);
    case 'samain': {
      const place = s.places[Number(args[0])];
      const r = N.followMenu(sid, me, place?.name);
      if (r.error) return refuse(interaction, r.error);
      await show(interaction, managePanel(r.session, priceNote(r, `**${md(r.items.join(', '))}** ikut harga menu`)));
      return refreshCard(client, sid);
    }
    case 'short': case 'shortask': case 'shortgift': {
      const [key, amount] = interaction.values || args;
      const prepay = require('./prepay.cjs');
      const p = prepay.shorts(s).find((x) => x.key === key && (action === 'short' || (x.due === Number(amount) && !(action === 'shortgift' && x.covered))));
      if (!p) return refuse(interaction, 'Yang ini udah beres atau jumlahnya udah berubah. Buka **Atur** lagi.');
      if (action === 'short') return show(interaction, shortPanel(s, p));
      const gift = action === 'shortgift';
      // The DM can take longer than Discord waits, and a second click must not land on the same button.
      await interaction.update({ embeds: [new EmbedBuilder().setColor(YELLOW).setTitle(gift ? 'Lagi dicatet…' : 'Lagi dikirim…')], components: [] });
      const why = await (gift ? prepay.coverRest : prepay.askRest)(client, s, p);
      const { ephemeral, ...panel } = managePanel(N.getSession(sid), why ? `⚠️ ${why}` : gift
        ? `✅ Kurangnya ${md(p.name)} ${N.rp(p.due)} lo talangin. Otomatis masuk tagihan dia berikutnya.` : `✅ ${md(p.name)} udah di-DM buat transfer ${N.rp(p.due)}.`);
      await interaction.editReply({ ...panel, allowedMentions: { parse: [] } });
      return refreshCard(client, sid);
    }
    case 'people': return show(interaction, peoplePanel(s));
    case 'pick': case 'pickhad': case 'pickpast': {
      let key = interaction.values[0];
      if (action === 'pickpast') {
        const [userId, ...rest] = key.split(SEP);
        const name = rest.join(SEP);
        const r = userId ? N.ensurePerson(sid, me, { key: userId, userId, name, byName: true }) : N.guestKey(sid, me, name);
        if (r.error) return refuse(interaction, r.error);
        key = userId || r.key;
      }
      if (action === 'pick') {
        const user = interaction.users.get(key);
        if (user.bot) return refuse(interaction, 'Itu bot, gak makan.');
        const r = N.ensurePerson(sid, me, personOf(user, interaction.members?.get(key)));
        if (r.error) return refuse(interaction, r.error);
      }
      const now = N.getSession(sid);
      const order = N.findOrder(now, key);
      const places = N.activePlaces(now);
      // One place and nothing to repeat: the menu form is the only sensible next step.
      if (places.length === 1 && !N.linesOf(now, order).length && !N.lastOrder(now, order).length) {
        return interaction.showModal(orderModal(now, places[0], key));
      }
      return show(interaction, orderPanel(now, key, me));
    }
    case 'guestform':
      return interaction.showModal(new ModalBuilder().setCustomId(id('guest', sid)).setTitle('Pesenin orang')
        .addLabelComponents(label('Namanya siapa?').setTextInputComponent(input('name').setRequired(true).setMaxLength(32))));
    case 'guest': {
      const typed = interaction.fields.getTextInputValue('name');
      const name = N.cut(N.clean(typed), 32);
      // A name that is already linked to a Discord account goes on that account's bill.
      const linked = name && !s.orders.some((o) => !o.userId && o.name.toLowerCase() === name.toLowerCase())
        && require('../utils/payment-db.cjs').getDiscordIdByName(name);
      const userId = /^\d+$/.test(linked || '') ? linked : null;
      const r = userId ? N.ensurePerson(sid, me, { key: userId, userId, name, byName: true }) : N.guestKey(sid, me, typed);
      return r.error ? refuse(interaction, r.error) : show(interaction, orderPanel(r.session, userId || r.key, me));
    }
    case 'setupform': return interaction.showModal(setupModal(s));
    case 'setup': return submitSetup(interaction, s);
    case 'billform':
      if (!N.people(s).length) return refuse(interaction, 'Belum ada yang pesen.');
      return interaction.showModal(billModal(s));
    case 'bill': return submitBill(interaction, s);
  }
}

/** Delete reminders whose countdown is over. One that fails stays on record for the next minute. */
async function dropReminders(client) {
  for (const { channelId, messageId } of N.staleReminders()) {
    try {
      const channel = await client.channels.fetch(channelId);
      await channel.messages.delete(messageId);
    } catch (e) {
      if (!GONE.includes(e.code)) { console.error(`[Nitip] deleting reminder ${messageId} failed:`, e.message); continue; }
    }
    N.clearReminder(messageId);
  }
}

/**
 * Every minute: bring buried cards down, ping the roles again 5 minutes before closing, close what
 * is past its deadline, and delete the reminders that are over.
 */
async function tick(client) {
  // First, so a card moved to another time loses its old reminder before it gets a new one.
  const closed = N.closeDue();
  await dropReminders(client);
  await followChat(client); // before the reminder, which points at the card
  // Cards closing at the same time in one channel share one ping.
  const batches = new Map();
  for (const s of N.remindDue()) {
    const k = `${s.channelId}|${s.deadline}`;
    batches.set(k, [...(batches.get(k) || []), s]);
  }
  for (const batch of batches.values()) {
    const s = batch[0];
    const roles = [...new Set(batch.flatMap((x) => x.roles))];
    const places = batch.flatMap((x) => N.activePlaces(x).map((p) => md(p.name))).join(', ');
    try {
      const channel = await client.channels.fetch(s.channelId);
      const sent = await channel.send({
        content: `${roles.map((r) => `<@&${r}>`).join(' ')} ${N.cut(places, 300)} tutup <t:${Math.floor(s.deadline / 1000)}:R>, yang belum pesen buruan!`,
        allowedMentions: { roles },
        reply: { messageReference: s.messageId, failIfNotExists: false },
      });
      N.setReminder(batch.map((x) => x.id), sent.id, s.deadline);
    } catch (e) { console.error(`[Nitip] reminder ${s.id} failed:`, e.message); }
  }
  for (const s of closed) {
    await refreshCard(client, s.id);
    try {
      const n = N.people(s).length;
      const channel = await client.channels.fetch(s.channelId);
      await channel.send({
        content: `<@${s.creator.id}> nitipnya udah tutup, ${n ? `${n} orang pesen. Belanjaannya ada di **Atur**.` : 'gak ada yang pesen.'}`,
        allowedMentions: { users: [s.creator.id] },
        reply: s.messageId ? { messageReference: s.messageId, failIfNotExists: false } : undefined,
      });
    } catch (e) { console.error(`[Nitip] close notice ${s.id} failed:`, e.message); }
  }
}

module.exports = { PREFIX, nitipCommands, handleNitip, handleNitipMenu, handleNitipInteraction, tick, refreshCard, refreshBilledCard, cardPayload };
