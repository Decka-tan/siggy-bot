/**
 * INVOICE COMMANDS - Simplified (NO MODALS)
 * Using slash command options instead of modals
 */

const {
  createInvoice,
  addParticipants,
  getInvoice,
  updateInvoiceMessage,
  getUserInvoices,
  getUserDebts,
  getAllParticipantNames,
  getDebtsByName,
  addNameAlias,
  markMultiplePaid,
  deleteInvoice,
  headcount,
} = require('../utils/invoice-db.cjs');
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle, StringSelectMenuBuilder, StringSelectMenuOptionBuilder, AttachmentBuilder } = require('discord.js');
const path = require('path');
const fs = require('fs');

// Sticker attached to every "payment confirmed" DM.
const PAID_STICKER_PATH = path.join(__dirname, '..', 'assets', 'payment-confirmed.png');
const PAID_STICKER_NAME = 'payment-confirmed.png';

/**
 * Build the paid sticker attachment. Returns [] when the file is missing so a
 * bad deploy degrades to a text-only DM instead of killing the notification.
 */
// Server sticker "siggy utang lunas" (Bang The Cry!). Bots may send it in DMs too.
const PAID_DISCORD_STICKER_ID = process.env.PAID_DISCORD_STICKER_ID || '1580801125693788320';

/** Send a paid notice with the Discord sticker; fall back to the image if Discord refuses it. */
async function sendWithPaidSticker(target, content) {
  if (PAID_DISCORD_STICKER_ID) {
    try { return await target.send({ content, stickers: [PAID_DISCORD_STICKER_ID] }); }
    catch (err) { console.log('[Invoice] Paid sticker refused, sending the image:', err.message); }
  }
  return target.send({ content, files: buildPaidStickerFiles() });
}

function buildPaidStickerFiles() {
  try {
    if (!fs.existsSync(PAID_STICKER_PATH)) {
      console.log(`[Invoice] Paid sticker missing at ${PAID_STICKER_PATH}`);
      return [];
    }
    return [new AttachmentBuilder(PAID_STICKER_PATH, { name: PAID_STICKER_NAME })];
  } catch (err) {
    console.log('[Invoice] Could not build paid sticker:', err.message);
    return [];
  }
}

/**
 * Parse participants from argument string
 * Format: "@user1 15000, @user2 13000" or multiple users
 */
function parseParticipantsFromArgs(args, guild) {
  const participants = [];

  // Handle multiple user mentions with amounts
  // Args could be like: ["@user1", "15000", "@user2", "13000"] or as a single string
  let inputString = args.join(' ');

  // Try to parse pattern: @mention amount, @mention amount, etc.
  const regex = /<@!?(\d+)>\s+(\d+[kK]?\s*)/g;
  const matches = [...inputString.matchAll(new RegExp(/<@!?(\d+)>\s+(\d+[kK]?\s*)/g))];

  for (const match of matches) {
    const userId = match[1];
    const amountStr = match[2].toLowerCase().replace('k', '000');
    const amount = parseInt(amountStr);

    if (amount > 0) {
      try {
        const member = guild.members.cache.get(userId);
        if (member) {
          participants.push({
            userId: member.id,
            username: member.user.username,
            amount: amount,
            paid: false,
          });
        }
      } catch (err) {
        // Member not found or error fetching, skip this participant
        console.error(`[Invoice] Error fetching member: ${err.message}`);
      }
    }
  }

  return participants;
}

/**
 * /invoice create — shows modal form
 */
async function handleInvoiceCreateSimple(interaction) {
  // Show modal instead of processing directly
  const modal = new ModalBuilder()
    .setCustomId('invoice_create_modal')
    .setTitle(safeModalTitle('🧾 Buat Invoice Baru', 'Buat Invoice Baru'));

  const titleInput = new TextInputBuilder()
    .setCustomId('title')
    .setLabel(safeInputLabel('Judul Invoice (opsional)', 'Judul Invoice'))
    .setPlaceholder(safeInputPlaceholder('Contoh: Makan Siang, Kopi, dll'))
    .setStyle(TextInputStyle.Short)
    .setRequired(false);

  const dateInput = new TextInputBuilder()
    .setCustomId('date')
    .setLabel(safeInputLabel('Tanggal', 'Tanggal'))
    .setPlaceholder(new Date().toISOString().split('T')[0])
    .setStyle(TextInputStyle.Short)
    .setRequired(false);

  const peopleInput = new TextInputBuilder()
    .setCustomId('people')
    .setLabel(safeInputLabel('Orang & Jumlah (satu per baris)', 'Orang & Jumlah'))
    .setPlaceholder(safeInputPlaceholder('@user1 15000\n@user2 20000\natau: username1 15k'))
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true);

  const row1 = new ActionRowBuilder().addComponents(titleInput);
  const row2 = new ActionRowBuilder().addComponents(dateInput);
  const row3 = new ActionRowBuilder().addComponents(peopleInput);

  modal.addComponents(row1, row2, row3);

  return interaction.showModal(modal);
}

/**
 * Process invoice creation modal submit
 */
async function processInvoiceCreateModal(interaction) {
  const title = interaction.fields.getTextInputValue('title') || '';
  const date = interaction.fields.getTextInputValue('date') || new Date().toISOString().split('T')[0];
  const people = interaction.fields.getTextInputValue('people') || '';

  const guild = interaction.guild;

  // Parse people input. Amounts go through parseAmount (10.5k, 10.000, 13rb),
  // the same person on several lines is merged, and lines that don't parse are
  // reported back instead of silently dropped.
  const { parsePersonLine, mergeSamePerson } = require('../utils/amount-parse.cjs');
  const parsed = [];
  const unreadable = [];
  for (const line of people.split('\n').map(l => l.trim()).filter(Boolean)) {
    const entry = parsePersonLine(line);
    if (!entry) {
      unreadable.push(line);
      continue;
    }
    entry.paid = /lunas|paid|bayar/i.test(entry.notes);
    parsed.push(entry);
  }

  const participants = mergeSamePerson(parsed).map((e, i) => {
    let finalUsername = e.name;
    let finalUserId = e.userId;
    if (e.userId) {
      const member = guild.members.cache.get(e.userId);
      if (member) finalUsername = member.user.username;
    }
    // A merged person counts as paid only if every one of their lines was.
    const lines = parsed.filter(p => (e.userId ? p.userId === e.userId : !p.userId && p.name.toLowerCase() === e.name.toLowerCase()));
    return {
      // Include the index so several "unknown" entries made in the same
      // millisecond can't collide (Date.now() alone isn't enough).
      userId: finalUserId || `unknown_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 5)}`,
      username: finalUsername,
      amount: e.amount,
      notes: e.notes || null,
      paid: lines.every(l => l.paid),
      mergedCount: e.count,
    };
  });

  if (participants.length === 0) {
    return interaction.reply({
      content: '❌ Format salah! Contoh: `/invoice-create people:"@user 15000"`',
      ephemeral: true
    });
  }

  // Discord kills the interaction token 3 seconds after the modal is submitted.
  // matchParticipantsToGuild below asks Discord to resolve every name typed
  // without an @mention, one REST call at a time — seven plain names at ~250ms
  // ping already blows the budget, the reply then died with 10062 and the
  // submitter saw Discord's "Something went wrong. Try again." even though the
  // invoice had been written to disk and only the channel message was missing.
  // Claiming the interaction first buys 15 minutes. Nothing has been created
  // yet, so an early parse error above can still answer ephemerally.
  await interaction.deferReply();

  // Create invoice
  const invoice = createInvoice(
    interaction.guildId,
    interaction.channelId,
    { id: interaction.user.id, username: interaction.user.username },
    title,
    date
  );

  const result = addParticipants(invoice.id, participants);

  if (!result.success) {
    return interaction.editReply({
      content: `❌ Error: ${result.error}`,
    });
  }

  const finalInvoice = result.invoice;

  // The invoice is on disk from here on. Anything that throws below must say so
  // out loud: the failure this replaces left the row saved with no message and
  // no warning, so the group thought the invoice had never been created and the
  // only trace was a null messageId nobody looks at.
  try {
    // Try to match participants to guild members for DM
    await matchParticipantsToGuild(finalInvoice, interaction.guild);

    // Free lunch for a finished GIF card set (utils/gif-collection.cjs). Only Daffa's
    // invoices in #invoice-makan-siang; marks the winner's row paid before rendering.
    let rewards = [];
    try { rewards = require('../utils/gif-collection.cjs').applyLunchRewards(finalInvoice); }
    catch (e) { console.error(`[Invoice] GIF reward on ${finalInvoice.id} failed:`, e.message); }

    const deposits = payFromDeposits(finalInvoice);

    const embed = renderInvoiceEmbed(finalInvoice);
    const buttons = buildInvoiceComponents(finalInvoice.id);

    await interaction.editReply({
      content: '✅ Invoice berhasil dibuat!' + (() => {
        const merged = participants.filter(p => p.mergedCount > 1).map(p => `${p.username} (${p.mergedCount} baris)`);
        let extra = '';
        if (merged.length) extra += `\n🔗 Digabung: ${merged.join(', ')}`;
        if (unreadable.length) extra += `\n⚠️ Baris gak kebaca, cek lagi lalu pakai ➕ Add:\n${unreadable.map(l => `• \`${l.slice(0, 80)}\``).join('\n')}`;
        for (const r of rewards) {
          extra += `\n🍱 <@${r.userId}> gratis Rp ${r.amount.toLocaleString('id-ID')}: hadiah koleksi GIF ${r.category} lengkap`;
        }
        extra += require('./deposit.cjs').depositLines(deposits);
        return extra.slice(0, 1900);
      })(),
      embeds: [embed],
      components: buttons
    });

    // Update message ID
    const message = await interaction.fetchReply();
    updateInvoiceMessage(finalInvoice.id, message.id);

    // Send DM notifications to participants
    await sendInvoiceNotifications(finalInvoice, interaction.guild, deposits);
  } catch (err) {
    console.error(`[Invoice] ${finalInvoice.id} tersimpan tapi gagal ditampilkan:`, err);
    await interaction.editReply({
      content: `⚠️ Invoice **${finalInvoice.title || 'Untitled'}** udah tersimpan (${finalInvoice.participants.length} orang), ` +
        `tapi Siggy gagal nampilin kartunya di channel.\n\n` +
        `Pakai \`/invoice-list\` buat lihat, atau tombol refresh buat munculin ulang.\n` +
        `_ID: ${finalInvoice.id}_`,
    }).catch(() => {});
  }
}

/**
 * Create an invoice and post its card in a channel, for callers that have no /invoice-create form
 * to answer (nitip). Throws when the card can't be posted, and then leaves no invoice behind.
 * advances = shortfalls the creator covers (utils/deposit-db.cjs). Returns { invoice, rewards, deposits }.
 */
async function createAndPostInvoice({ guild, channelId, creator, title, date, participants, advances = [] }) {
  // Reach the channel first: nothing has been written if this fails.
  const channel = await guild.channels.fetch(channelId);
  const { id } = createInvoice(guild.id, channelId, creator, title, date);
  let rewards = [];
  try {
    const added = addParticipants(id, participants);
    if (!added.success) throw new Error(added.error);
    await matchParticipantsToGuild(added.invoice, guild);
    const message = await channel.send({ embeds: [renderInvoiceEmbed(added.invoice)], components: buildInvoiceComponents(id) });
    updateInvoiceMessage(id, message.id);
  } catch (err) {
    deleteInvoice(id);
    throw err;
  }

  // From here the bill exists and is visible, so nothing below may undo it.
  const invoice = getInvoice(id);
  let deposits = [];
  try {
    rewards = require('../utils/gif-collection.cjs').applyLunchRewards(invoice);
  } catch (e) { console.error(`[Invoice] GIF reward on ${id} failed:`, e.message); }
  deposits = payFromDeposits(invoice, null, advances);
  if (rewards.length || deposits.some((d) => d.paid || d.split || d.carried)) {
    try { await channel.messages.edit(invoice.messageId, { embeds: [renderInvoiceEmbed(invoice)] }); }
    catch (e) { console.error(`[Invoice] card of ${id} not updated:`, e.message); }
  }
  // DMs go out one by one; don't keep the person who clicked waiting for them.
  sendInvoiceNotifications(invoice, guild, deposits).catch((e) => console.error(`[Invoice] DMs for ${id} failed:`, e.message));
  return { invoice, rewards, deposits };
}

/**
 * Pay a bill's open rows from deposits its creator holds (utils/deposit-db.cjs), after the free
 * lunches so those are not charged. One that is too small pays its part, and what someone still owed
 * is added. Updates `invoice` too. Never throws: without it the row just stays unpaid.
 */
function payFromDeposits(invoice, indexes = null, advances = []) {
  try {
    const results = require('../utils/deposit-db.cjs').applyDeposits(invoice.id, indexes, { fresh: true, advances });
    if (results.some((r) => r.paid || r.split || r.carried)) {
      const { participants, totalAmount } = getInvoice(invoice.id);
      Object.assign(invoice, { participants, totalAmount });
    }
    return results;
  } catch (e) {
    console.error(`[Invoice] deposit on ${invoice.id} failed:`, e.message);
    return [];
  }
}

/** Redraw a bill's card where it is. */
async function redrawInvoice(client, invoiceId) {
  const invoice = getInvoice(invoiceId);
  if (!invoice?.messageId || !invoice.channelId) return;
  try {
    const channel = await client.channels.fetch(invoice.channelId);
    await channel.messages.edit(invoice.messageId, { embeds: [renderInvoiceEmbed(invoice)], components: buildInvoiceComponents(invoiceId) });
  } catch (e) { console.error(`[Invoice] card of ${invoiceId} not updated:`, e.message); }
}

/**
 * Match invoice participants to guild members by username
 * This enables DM for users who were added without @mention
 */
async function matchParticipantsToGuild(invoice, guild) {
  const { updateInvoiceMessage: updateMsg, getInvoice: getInv, markMultiplePaid } = require('../utils/invoice-db.cjs');
  const { getCanonicalName, readDB } = require('../utils/invoice-db.cjs');
  const { getDiscordIdByName } = require('../utils/payment-db.cjs');

  const db = readDB();
  const eq = (a, b) => String(a || '').toLowerCase().trim() === String(b || '').toLowerCase().trim();

  // Matching a member against one written name. Nickname counts too — people are
  // billed by whatever they are called in the group, not by their Discord handle.
  const looksLike = (m, name) =>
    eq(m.user.username, name) || eq(m.displayName, name) || eq(m.nickname, name);

  // Names repeat across participants; resolve each one once per invoice.
  const resolved = new Map();

  async function resolveName(name) {
    if (resolved.has(name)) return resolved.get(name);
    let id = null;

    // 1. Whoever has already claimed this name. Free, exact, and survives a cold
    //    cache — which is the case this function kept losing to.
    const canonical = getCanonicalName(name, db);
    id = getDiscordIdByName(name) || getDiscordIdByName(canonical);

    // 2. Whatever the cache happens to hold.
    if (!id) {
      const hit = guild.members.cache.find(m => looksLike(m, name) || looksLike(m, canonical));
      if (hit) id = hit.id;
    }

    // 3. Ask Discord. The cache is only warm right after a restart on a small
    //    guild, so every name typed without an @mention used to fall through to
    //    unknown_ and stay invisible to /bayar forever. A query search costs one
    //    request and works cold.
    if (!id) {
      try {
        const found = await guild.members.fetch({ query: name, limit: 10 });
        const exact = [...found.values()].filter(m => looksLike(m, name) || looksLike(m, canonical));
        // Only one candidate may win: billing the wrong person is worse than
        // leaving the row unresolved for a human to sort out.
        if (exact.length === 1) id = exact[0].id;
        else if (exact.length > 1) {
          console.log(`[Invoice] "${name}" cocok ke ${exact.length} member, dibiarkan unknown_`);
        }
      } catch (err) {
        console.log(`[Invoice] Gagal cari member "${name}": ${err.message}`);
      }
    }

    resolved.set(name, id);
    return id;
  }

  let updated = false;

  for (const participant of invoice.participants) {
    // Skip if already has a valid userId
    if (participant.userId && !participant.userId.startsWith('unknown_')) {
      continue;
    }

    const id = await resolveName(participant.username);
    if (id) {
      participant.userId = id;
      updated = true;
    }
  }

  // Save updated participant data using DB function
  if (updated) {
    // Read-modify-write must happen under one lock — siggy-web writes this file too.
    const db = require('../utils/invoice-db.cjs');
    db.updateDB((data) => {
      if (!data.invoices[invoice.id]) return false;
      data.invoices[invoice.id].participants = invoice.participants;
    });
  }
}

/**
 * Send DM notifications to invoice participants
 */
async function sendInvoiceNotifications(invoice, guild, deposits = []) {
  const { noticeText } = require('../utils/invoice-dm.cjs');
  const notices = [];
  for (const [index, participant] of invoice.participants.entries()) {
    if (participant.partOf != null) continue; // the DM about the other half says it all
    if (participant.userId && participant.userId.startsWith && !participant.userId.startsWith('unknown_')) {
      try {
        const user = await guild.client.users.fetch(participant.userId);
        if (user && !user.bot) {
          const deposit = deposits.find((d) => d.index === index);
          const content = noticeText(invoice, participant, deposit);
          // Paid off a deposit = the same sticker as any other bill that gets settled.
          const sent = deposit?.paid ? await sendWithPaidSticker(user, content) : await user.send({ content });
          notices.push({ userId: participant.userId, channelId: sent.channelId, messageId: sent.id });
        }
      } catch (err) {
        // User has DMs disabled or doesn't exist, skip
        console.log(`[Invoice] Could not send DM to ${participant.username}:`, err.message);
      }
    }
  }
  // Remember where each DM went so deleting the invoice can edit them.
  if (notices.length) {
    try {
      require('../utils/invoice-db.cjs').updateDB((data) => {
        const inv = data.invoices[invoice.id];
        if (!inv) return false;
        inv.dmNotices = [...(inv.dmNotices || []), ...notices];
      });
    } catch (err) {
      console.log(`[Invoice] Could not store DM ids for ${invoice.id}:`, err.message);
    }
  }
}

/**
 * Delete invoices the user created and mark their "Invoice Baru" DMs as cancelled.
 * Returns the deleted invoices.
 */
function deleteOwnInvoices(userId, invoiceIds, client) {
  const { retractInvoiceNotices } = require('../utils/invoice-dm.cjs');
  const deleted = [];
  for (const id of invoiceIds) {
    const inv = getInvoice(id);
    if (!inv || inv.creator?.id !== userId) continue;
    if (deleteInvoice(id).success) deleted.push(inv);
  }
  // DMs are edited in the background; the interaction must answer within 3 s.
  (async () => {
    for (const inv of deleted) await retractInvoiceNotices(client, inv);
  })().catch((err) => console.error('[Invoice] DM retract failed:', err));
  return deleted;
}

/**
 * /invoice-delete select menu
 */
async function handleDeleteInvoiceSelect(interaction) {
  const deleted = deleteOwnInvoices(interaction.user.id, interaction.values || [], interaction.client);
  return interaction.update({
    content: deleted.length
      ? `🗑️ ${deleted.length} invoice dihapus:\n${deleted.map((i) => `• ${i.title || 'Untitled'} (${i.date})`).join('\n')}\n_DM ke peserta diganti jadi "Invoice Dihapus"._`
      : '❌ Gak ada invoice yang kehapus (udah dihapus, atau bukan punya lo).',
    components: [],
  });
}

/**
 * Send DM notification when marked as paid
 */
async function sendPaidNotification(invoice, participant, guild, client = guild?.client) {
  if (participant.userId && !participant.userId.startsWith('unknown_')) {
    try {
      // A confirm clicked inside a DM has no guild: the client must come from the interaction.
      const user = await client.users.fetch(participant.userId);
      if (user && !user.bot) {
        const amount = isNaN(participant.amount) ? 0 : participant.amount;
        await sendWithPaidSticker(user, `✅ **Pembayaran Dikonfirmasi!**\n\n` +
            `Invoice: **${invoice.title || 'Untitled'}**\n` +
            `💰 Jumlah: Rp ${amount.toLocaleString('id-ID')}\n` +
            `📅 Tanggal: ${invoice.date}\n\n` +
            `_Terima kasih sudah melunasi!_`);
      }
    } catch (err) {
      console.log(`[Invoice] Could not send paid DM to ${participant.username}:`, err.message);
    }
  }
}

function truncateText(value, max, fallback = 'Unknown') {
  if (!value) return fallback;
  const stringValue = String(value);
  return stringValue.length > max ? `${stringValue.slice(0, max - 3)}...` : stringValue;
}

function truncateSelectText(value, max = 100) {
  return truncateText(value, max, 'Unknown');
}

function safeInvoiceTitle(title, fallback = 'Untitled') {
  return truncateText(title || fallback, 256, fallback);
}

function safeEmbedDescription(value, fallback = '-') {
  return truncateText(value, 4096, fallback);
}

function safeFieldValue(value, fallback = '-') {
  return truncateText(value, 1024, fallback);
}

function safeModalTitle(value, fallback = 'Invoice') {
  return truncateText(value, 45, fallback);
}

function safeInputLabel(value, fallback = 'Input') {
  return truncateText(value, 45, fallback);
}

function safeInputPlaceholder(value, fallback = 'Isi di sini') {
  return truncateText(value, 100, fallback);
}

/**
 * Render invoice embed
 *
 * Who still owes comes first and on its own line, so nobody has to scan the
 * whole list for the few names without a tick.
 */
function formatInvoiceDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!m) return String(value || '-');
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
}

function renderInvoiceEmbed(invoice) {
  const rp = (n) => `Rp ${(Number(n) || 0).toLocaleString('id-ID')}`;
  const participants = invoice.participants || [];
  const unpaid = participants.filter(p => !p.paid);
  const unpaidTotal = unpaid.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
  const totalAmount = Number(invoice.totalAmount) || participants.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
  const paidTotal = totalAmount - unpaidTotal;
  const note = (p) => (p.notes ? ` *(${p.notes})*` : '');

  const creator = /^\d{17,20}$/.test(String(invoice.creator?.id || ''))
    ? `<@${invoice.creator.id}>`
    : `@${invoice.creator?.username || 'Unknown'}`;

  const cells = 10;
  const filled = totalAmount > 0 ? Math.round((paidTotal / totalAmount) * cells) : 0;

  // One list in entry order with a tick per person. The owed/settled columns
  // tried before read worse to the people using it (Discord, 2 Nov).
  const list = participants
    .map((p, i) => `${i + 1}. **${p.username || 'Unknown'}** · ${rp(p.amount)} ${p.paid ? (p.deposit ? '✅ deposit' : '✅') : '⏳'}${note(p)}`)
    .join('\n');

  return new EmbedBuilder()
    .setColor(unpaidTotal > 0 ? 0xf39c12 : 0x27ae60)
    .setTitle(safeInvoiceTitle(`🧾 ${invoice.title || 'Untitled'}`))
    .setDescription(safeEmbedDescription(
      `📅 ${formatInvoiceDate(invoice.date)}  ·  👤 ${creator}  ·  👥 ${headcount(invoice)} orang\n\n${list}`
    ))
    .addFields({
      name: unpaid.length ? `Sisa ${rp(unpaidTotal)} · ${unpaid.length} belum bayar` : '🎉 Lunas semua',
      value: `\`${'▰'.repeat(filled)}${'▱'.repeat(cells - filled)}\`  ${rp(paidTotal)} / ${rp(totalAmount)}`,
      inline: false,
    })
    .setFooter({ text: `ID ${invoice.id}` })
    .setTimestamp(invoice.createdAt);
}

/**
 * The buttons under an invoice message. Edit, Add and Delete are rarely needed,
 * so they sit behind Atur (buildInvoiceManageRow). Settle All left the card
 * (nobody used it); its handler stays for cards drawn before, like the others.
 */
function buildInvoiceComponents(invoiceId) {
  const base = (process.env.INVOICE_PUBLIC_URL || 'https://invoice.decka.my.id').replace(/\/+$/, '');
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`invoice_pay_${invoiceId}`).setLabel('Mark Paid').setEmoji('✅').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`invoice_bayar_${invoiceId}`).setLabel('Bayar').setEmoji('💵').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setURL(`${base}/invoice`).setLabel('Lihat di web').setEmoji('🌐').setStyle(ButtonStyle.Link),
    new ButtonBuilder().setCustomId(`invoice_atur_${invoiceId}`).setLabel('Atur').setEmoji('⚙️').setStyle(ButtonStyle.Secondary),
  )];
}

/** The private panel behind Atur. */
function buildInvoiceManageRow(invoiceId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`invoice_edit_${invoiceId}`).setLabel('Edit').setEmoji('✏️').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`invoice_add_${invoiceId}`).setLabel('Add').setEmoji('➕').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`invoice_del_${invoiceId}`).setLabel('Delete').setEmoji('🗑️').setStyle(ButtonStyle.Danger),
  );
}

/**
 * Render invoice recap embed
 */
function renderInvoiceRecapEmbed(invoices, creatorId) {
  const totalOwed = invoices
    .flatMap(inv => inv.participants)
    .filter(p => !p.paid)
    .reduce((sum, p) => sum + (isNaN(p.amount) ? 0 : p.amount), 0);

  let description = '';

  invoices.forEach((inv, i) => {
    const paid = inv.participants.filter(p => p.paid);
    const unpaid = inv.participants.filter(p => !p.paid);
    const creatorName = inv.creator.username;

    if (inv.participants.length > 0) {
      description += `**Invoice ${i + 1}:** ${inv.title || 'Untitled'}\n`;
      description += `  👤 Dibuat oleh: ${creatorName}\n`;
      const totalAmount = isNaN(inv.totalAmount) ? 0 : inv.totalAmount;
      description += `  📅 ${inv.date} | 💰 Total: Rp ${totalAmount.toLocaleString('id-ID')}\n`;

      // Show paid participants with "lunas ke creator"
      if (paid.length > 0) {
        description += `  ✅ **Lunas:**\n`;
        paid.forEach(p => {
          const amount = isNaN(p.amount) ? 0 : p.amount;
          description += `     • ${p.username}: Rp ${amount.toLocaleString('id-ID')} → ${creatorName}\n`;
        });
      }

      // Show unpaid participants with "hutang ke creator"
      if (unpaid.length > 0) {
        description += `  ⏳ **Belum Lunas:**\n`;
        unpaid.forEach(p => {
          const amount = isNaN(p.amount) ? 0 : p.amount;
          description += `     • ${p.username} hutang Rp ${amount.toLocaleString('id-ID')} ke ${creatorName}\n`;
        });
      }

      description += '\n';
    }
  });

  if (!description) {
    description = '🎉 Tidak ada invoice tertunda! Semua sudah lunas.';
  }

  const embed = new EmbedBuilder()
    .setColor(0x3498db)
    .setTitle(safeInvoiceTitle('💰 Invoice Recap'))
    .setDescription(safeEmbedDescription(description))
    .addFields({
      name: '💵 Total Tertunda',
      value: safeFieldValue(`Rp ${totalOwed.toLocaleString('id-ID')}`),
      inline: false
    })
    .setFooter({ text: `Showing ${invoices.length} invoice(s)` })
    .setTimestamp();

  return embed;
}

/**
 * Build component for marking participants as paid
 * Uses a select menu for choosing who paid with pagination support
 */
function buildMarkPaidComponent(invoiceId, unpaidRows, page = 0) {
  // Marking goes by person, so someone with two open rows is one option: Discord refuses the same value twice.
  const byPerson = new Map();
  for (const p of unpaidRows) {
    const had = p.userId && byPerson.get(p.userId);
    if (had) had.amount += Number(p.amount) || 0;
    else byPerson.set(p.userId || p, { ...p, amount: Number(p.amount) || 0 });
  }
  const unpaidParticipants = [...byPerson.values()];
  const pageSize = 20;
  const totalPages = Math.ceil(unpaidParticipants.length / pageSize);
  const start = page * pageSize;
  const pageItems = unpaidParticipants.slice(start, start + pageSize);

  const selectOptions = pageItems.map((p, index) => {
    const amountStr = `Rp ${(Number(p.amount) || 0).toLocaleString('id-ID')}`;
    const label = truncateSelectText(`${p.username} - ${amountStr}`, 100);
    const description = truncateSelectText(`ID: ${p.userId || 'Unknown'} | ${amountStr}`, 100);
    
    return new StringSelectMenuOptionBuilder()
      .setLabel(label)
      .setValue(String(p.userId || `idx_${start + index}`))
      .setDescription(description);
  });

  const selectMenu = new StringSelectMenuBuilder()
    .setCustomId(`mark_paid_select_${invoiceId}_${page}`)
    .setPlaceholder(truncateSelectText(`Pilih orang (Hal ${page + 1}/${totalPages || 1})`, 150))
    .setMinValues(1)
    .setMaxValues(pageItems.length)
    .addOptions(selectOptions);

  const rows = [new ActionRowBuilder().addComponents(selectMenu)];

  // Add pagination buttons if more than 1 page
  if (totalPages > 1) {
    const navRow = new ActionRowBuilder();
    
    navRow.addComponents(
      new ButtonBuilder()
        .setCustomId(`mark_paid_page_${invoiceId}_${page - 1}`)
        .setLabel('◀ Prev')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page === 0),
      new ButtonBuilder()
        .setCustomId(`mark_paid_page_${invoiceId}_${page + 1}`)
        .setLabel('Next ▶')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page >= totalPages - 1)
    );
    
    rows.push(navRow);
  }

  return rows;
}

/**
 * Build modal for adding participants to an invoice
 * Uses a modal with user mention and amount inputs
 */
function buildAddPeopleModal(invoiceId) {
  const modal = new ModalBuilder()
    .setCustomId(`add_people_modal_${invoiceId}`)
    .setTitle(safeModalTitle('Tambah Orang ke Invoice', 'Tambah Orang'));

  const userMentionInput = new TextInputBuilder()
    .setCustomId('user_mentions')
    .setLabel(safeInputLabel('User (@mention atau username, koma)', 'User'))
    .setPlaceholder(safeInputPlaceholder('@user1, @user2 atau username1, username2'))
    .setStyle(TextInputStyle.Short)
    .setRequired(true);

  const amountInput = new TextInputBuilder()
    .setCustomId('amount')
    .setLabel(safeInputLabel('Jumlah per orang', 'Jumlah'))
    .setPlaceholder(safeInputPlaceholder('15000 atau 15k'))
    .setStyle(TextInputStyle.Short)
    .setRequired(true);

  const notesInput = new TextInputBuilder()
    .setCustomId('notes')
    .setLabel(safeInputLabel('Catatan (opsional)', 'Catatan'))
    .setPlaceholder(safeInputPlaceholder('Catatan tambahan...'))
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(false);

  const row1 = new ActionRowBuilder().addComponents(userMentionInput);
  const row2 = new ActionRowBuilder().addComponents(amountInput);
  const row3 = new ActionRowBuilder().addComponents(notesInput);

  modal.addComponents(row1, row2, row3);

  return modal;
}

/**
 * Handle invoice button interactions
 */
async function handleInvoiceButton(interaction, action) {
  try {
    const customId = interaction.customId;
    let invoiceId;

    if (customId.startsWith('invoice_pay_')) invoiceId = customId.replace('invoice_pay_', '');
    else if (customId.startsWith('inv_pay_')) invoiceId = customId.replace('inv_pay_', '');
    else if (customId.startsWith('invoice_bayar_')) invoiceId = customId.replace('invoice_bayar_', '');
    else if (customId.startsWith('inv_bayar_')) invoiceId = customId.replace('inv_bayar_', '');
    else if (customId.startsWith('invoice_settle_')) invoiceId = customId.replace('invoice_settle_', '');
    else if (customId.startsWith('invoice_edit_')) invoiceId = customId.replace('invoice_edit_', '');
    else if (customId.startsWith('invoice_atur_')) invoiceId = customId.replace('invoice_atur_', '');
    else if (customId.startsWith('invoice_add_')) invoiceId = customId.replace('invoice_add_', '');
    else if (customId.startsWith('invoice_del_')) invoiceId = customId.replace('invoice_del_', '');
    else if (customId.startsWith('inv_del_')) invoiceId = customId.replace('inv_del_', '');

    const invoice = getInvoice(invoiceId);

    if (!invoice) {
      // Try with 'invoice_' prefix if not present
      if (!invoiceId.startsWith('invoice_')) {
        const altId = `invoice_${invoiceId}`;
        const altInvoice = getInvoice(altId);
        if (altInvoice) return handleInvoiceButton(interaction, action, altId);
      }
      
      return interaction.reply({
        content: '❌ Invoice tidak ditemukan. (ID: ' + invoiceId + ')',
        ephemeral: true
      });
    }

    // Permission check:
    // - bayar: Anyone can use (to claim they've paid)
    // - pay, settle, edit, add, delete: Only creator
    const actionsRequiringCreator = ['pay', 'settle', 'atur', 'edit', 'add', 'delete'];
    if (actionsRequiringCreator.includes(action) && invoice.creator.id !== interaction.user.id) {
      return interaction.reply({
        content: '❌ Hanya pembuat invoice yang bisa aksi ini.',
        ephemeral: true
      });
    }

    if (action === 'pay') {
      const participants = invoice.participants || [];
      const unpaid = participants.filter(p => !p.paid);
      if (unpaid.length === 0) {
        return interaction.reply({
          content: '✅ Semua orang sudah lunas!',
          ephemeral: true
        });
      }

      const components = buildMarkPaidComponent(invoiceId, unpaid, 0);

      return interaction.reply({
        content: `🔍 **Tandai Lunas - ${safeInvoiceTitle(invoice.title)}**\nSilakan pilih peserta yang sudah lunas dari daftar di bawah:`,
        components: components,
        ephemeral: true
      });

    } else if (action === 'bayar') {
      // Delegate to payment.cjs — pass the invoice this button belongs to so it
      // skips the invoice picker and goes straight to "who paid?".
      const { handleBayar } = require('./payment.cjs');
      return handleBayar(interaction, invoiceId);

    } else if (action === 'settle') {
      // Mark all participants as paid
      const participants = invoice.participants || [];
      const unpaid = participants.filter(p => !p.paid);
      if (unpaid.length === 0) {
        return interaction.reply({
          content: '✅ Semua orang sudah lunas!',
          ephemeral: true
        });
      }

      const { markMultiplePaid, updateInvoiceMessage } = require('../utils/invoice-db.cjs');
      const allUserIds = invoice.participants.map(p => p.userId);
      markMultiplePaid(invoiceId, allUserIds);

      // DELETE OLD, SEND NEW
      const updated = getInvoice(invoiceId);
      const newEmbed = renderInvoiceEmbed(updated);
      const newComponents = buildInvoiceComponents(invoiceId);
      
      if (invoice.messageId && invoice.channelId) {
        try {
          const channel = await interaction.guild.channels.fetch(invoice.channelId);
          try {
            const oldMsg = await channel.messages.fetch(invoice.messageId);
            await oldMsg.delete().catch(() => {});
          } catch (e) {}
          
          const newMsg = await channel.send({ embeds: [newEmbed], components: newComponents });
          updateInvoiceMessage(invoiceId, newMsg.id);
        } catch (e) { console.error('Settle re-send err:', e); }
      }

      return interaction.reply({
        content: `✅ Semua ${unpaid.length} orang ditandai lunas!`,
        ephemeral: true
      });

    } else if (action === 'atur') {
      return interaction.reply({
        content: `⚙️ **Atur ${safeInvoiceTitle(invoice.title)}**\n**Edit** buat benerin nama atau nominal, **Add** buat nambah orang, **Delete** buat hapus tagihannya.`,
        components: [buildInvoiceManageRow(invoiceId)],
        ephemeral: true,
      });

    } else if (action === 'edit') {
      const participants = invoice.participants || [];
      if (participants.length === 0) {
        return interaction.reply({ content: 'Invoice ini belum ada pesertanya.', ephemeral: true });
      }
      const options = participants.slice(0, 25).map((p, i) =>
        new StringSelectMenuOptionBuilder()
          .setLabel(truncateSelectText(`${p.username || 'Unknown'} — Rp ${(Number(p.amount) || 0).toLocaleString('id-ID')}`))
          .setDescription(p.paid ? 'Lunas' : 'Belum bayar')
          .setValue(String(i))
      );
      return interaction.reply({
        content: `✏️ **Edit — ${safeInvoiceTitle(invoice.title)}**\nPilih siapa yang nama atau nominalnya mau dibenerin:` +
          (participants.length > 25 ? `\n_(cuma 25 orang pertama yang bisa ditampilin)_` : ''),
        components: [
          new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId(`invoice_edit_pick|${invoiceId}`)
              .setPlaceholder('Pilih orangnya…')
              .addOptions(options)
          ),
        ],
        ephemeral: true,
      });

    } else if (action === 'add') {
      // Show modal for adding people
      const modal = buildAddPeopleModal(invoiceId);
      return interaction.showModal(modal);

    } else if (action === 'delete') {
      const deleted = deleteOwnInvoices(interaction.user.id, [invoice.id], interaction.client);

      if (!deleted.length) {
        return interaction.reply({
          content: '❌ Error: Invoice not found',
          ephemeral: true
        });
      }

      const gone = { content: '🗑️ Invoice dihapus.', embeds: [], components: [] };
      await interaction.update(gone);
      // Clicked in the private Atur panel: the update above only changed the panel, not the card.
      if (invoice.messageId && interaction.message?.id !== invoice.messageId) {
        try {
          const channel = await interaction.client.channels.fetch(invoice.channelId);
          await channel.messages.edit(invoice.messageId, gone);
        } catch (e) { console.error(`[Invoice] card of deleted ${invoice.id} not updated:`, e.message); }
      }
      // Its nitip card links to this bill.
      await require('./nitip.cjs').refreshBilledCard(interaction.client, invoice.id);
    }
  } catch (error) {
    console.error('[Invoice Button] Error:', error);
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({
        content: `❌ Error: ${error.message}`,
        ephemeral: true
      });
    }
  }
}

/**
 * /invoice-recap handler - Show invoices for THIS SERVER only
 */
async function handleInvoiceRecap(interaction) {
  const db = require('../utils/invoice-db.cjs');
  const allInvoices = db.readDB();
  const guildId = interaction.guildId;

  // Get invoices for THIS SERVER only
  const invoices = Object.values(allInvoices.invoices || {})
    .filter(inv => inv.guildId === guildId)
    .sort((a, b) => b.createdAt - a.createdAt);

  if (invoices.length === 0) {
    return interaction.reply({
      content: '📋 Belum ada invoice di server ini.',
      ephemeral: true
    });
  }

  const embed = renderInvoiceRecapEmbed(invoices, interaction.user.id);

  await interaction.reply({
    embeds: [embed],
    ephemeral: true
  });
}

/**
 * /invoice-owe handler - Show dropdown to find debts by name (PER-SERVER)
 */
async function handleInvoiceOwe(interaction) {
  const allNames = getAllParticipantNames(interaction.guildId);

  // Filter: only show people with unpaid debts
  const withUnpaid = allNames.filter(n => n.unpaidCount > 0);

  if (withUnpaid.length === 0) {
    return interaction.reply({
      content: '🎉 Semua orang udah lunas! Ga ada hutang.',
      ephemeral: true
    });
  }

  // Discord rejects the ENTIRE component if two options share a value, which
  // takes the whole command down with COMPONENT_OPTION_VALUE_DUPLICATED rather
  // than just dropping the offending row. getAllParticipantNames() now merges
  // names that differ only in case, but values are also truncated to 100 chars,
  // so two long names can still collide. Skip duplicates instead of crashing.
  const seenValues = new Set();
  const topNames = [];
  for (const nameInfo of withUnpaid) {
    const value = truncateSelectText(nameInfo.name, 100);
    if (seenValues.has(value)) {
      console.warn(`[invoice-owe] skipping duplicate dropdown value: "${value}"`);
      continue;
    }
    seenValues.add(value);
    topNames.push({ ...nameInfo, value });
    if (topNames.length === 25) break; // Discord select menu max
  }

  const options = topNames.map(nameInfo => {
    const hasUnpaid = nameInfo.unpaidCount > 0;
    const label = truncateSelectText(nameInfo.name);
    const description = hasUnpaid
      ? truncateSelectText(`Rp ${nameInfo.totalDebt.toLocaleString('id-ID')} | ${nameInfo.unpaidCount} belum lunas`)
      : truncateSelectText(`Rp ${nameInfo.totalDebt.toLocaleString('id-ID')} | Lunas`);

    return new StringSelectMenuOptionBuilder()
      .setLabel(truncateSelectText(label))
      .setValue(nameInfo.value)
      .setDescription(truncateSelectText(description));
  });

  const selectMenu = new StringSelectMenuBuilder()
    .setCustomId('find_debt_select')
    .setPlaceholder(truncateSelectText('Pilih nama kamu...', 150))
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(options);

  const row = new ActionRowBuilder().addComponents(selectMenu);

  await interaction.reply({
    content: '🔍 **Cari Hutang Berdasarkan Nama**\n\nPilih nama kamu dari daftar di bawah:',
    components: [row],
    ephemeral: true
  });
}

/**
 * /invoice-merge handler - Merge name aliases
 */
async function handleInvoiceMerge(interaction) {
  const canonicalName = interaction.options.getString('canonical');
  const aliasName = interaction.options.getString('alias');

  // Only creator can merge (for now)
  // In the future, you might want to add admin permission check
  const result = addNameAlias(canonicalName, aliasName);

  const embed = new EmbedBuilder()
    .setColor(result.success ? 0x27ae60 : 0xf39c12)
    .setTitle(safeInvoiceTitle('🔗 Merge Nama', 'Merge Nama'))
    .setDescription(safeEmbedDescription(`✅ "${aliasName}" sekarang digabung dengan "${canonicalName}"`))
    .addFields({
      name: 'Info',
      value: safeFieldValue(`Sekarang kalau ada invoice atas nama "${aliasName}", akan dihitung sebagai milik "${canonicalName}".`),
      inline: false
    })
    .setFooter({ text: 'Cek dengan /invoice-owe' })
    .setTimestamp();

  await interaction.reply({
    embeds: [embed],
    ephemeral: true
  });
}

/**
 * Process mark paid modal submit - marks selected users as paid
 */
async function processMarkPaidModal(interaction, invoiceId) {
  // Use the select-menu based handler instead for consistency
  return handleMarkPaidSelect(interaction, invoiceId);
}

/**
 * Handle mark paid select menu selection
 */
async function handleMarkPaidSelect(interaction, providedInvoiceId) {
  try {
    const customId = interaction.customId;
    let invoiceId = providedInvoiceId;
    
    if (!invoiceId && customId.startsWith('mark_paid_select_')) {
      const parts = customId.split('_');
      // mark_paid_select_ID_PAGE
      // Since ID can contain underscores, we need to be careful
      // The format is mark(0)_paid(1)_select(2)_...ID..._PAGE(last)
      invoiceId = parts.slice(3, -1).join('_');
    }

    let invoice = getInvoice(invoiceId);
    if (!invoice && invoiceId && !invoiceId.startsWith('invoice_')) {
      invoiceId = `invoice_${invoiceId}`;
      invoice = getInvoice(invoiceId);
    }

    // Same 3s trap as the create-invoice modal, and the worst offender of the
    // three: this redraws the channel message (fetch, fetch, delete, send) and
    // then DMs every newly paid person — each DM now carrying an image. Seven
    // people is four REST calls plus fourteen more before it could answer, so
    // the creator got "Siggy didn't respond in time" while the bills had in
    // fact been marked paid.
    await interaction.deferReply({ ephemeral: true });

    if (!invoice) {
      return interaction.editReply({ content: '❌ Invoice tidak ditemukan.' });
    }

    // Permission check
    if (invoice.creator.id !== interaction.user.id) {
      return interaction.editReply({ content: '❌ Hanya pembuat invoice yang bisa aksi ini.' });
    }

    const selectedUserIds = interaction.values;
    if (!selectedUserIds || selectedUserIds.length === 0) {
      return interaction.editReply({ content: '❌ Tidak ada peserta yang dipilih.' });
    }

    const { markMultiplePaid } = require('../utils/invoice-db.cjs');
    markMultiplePaid(invoiceId, selectedUserIds);

    // Update original message: DELETE OLD, SEND NEW
    const updated = getInvoice(invoiceId);
    const newEmbed = renderInvoiceEmbed(updated);
    const newComponents = buildInvoiceComponents(invoiceId);
    
    if (invoice.messageId && invoice.channelId) {
      try {
        const channel = await interaction.guild.channels.fetch(invoice.channelId);
        
        // 1. Delete old message
        try {
          const oldMsg = await channel.messages.fetch(invoice.messageId);
          await oldMsg.delete().catch(() => {});
        } catch (e) { /* ignore if already deleted */ }

        // 2. Send new message
        const newMsg = await channel.send({
          embeds: [newEmbed],
          components: newComponents
        });

        // 3. Update database with new messageId
        const { updateInvoiceMessage } = require('../utils/invoice-db.cjs');
        updateInvoiceMessage(invoiceId, newMsg.id);
        
      } catch (e) { 
        console.error('Re-send err:', e);
        // Fallback: if we can't delete/send, just reply
      }
    }

    // Answer before the DMs, not after. The bills are already marked paid and
    // the channel message already redrawn, so the creator has nothing left to
    // wait for — and the DMs are the slow part, one image upload per person.
    await interaction.editReply({
      content: `✅ Berhasil menandai ${selectedUserIds.length} orang sebagai LUNAS!`,
    });

    // Fan the notifications out instead of queueing them behind each other.
    // One unreachable recipient must not hold up the rest.
    await Promise.allSettled(selectedUserIds.map(pId => {
      const p = updated.participants.find(part => part.userId === pId);
      return p ? sendPaidNotification(updated, p, interaction.guild, interaction.client) : Promise.resolve();
    }));
    return;
  } catch (error) {
    console.error('Mark paid select error:', error);
    await (interaction.deferred || interaction.replied
      ? interaction.editReply({ content: `❌ Error: ${error.message}` })
      : interaction.reply({ content: `❌ Error: ${error.message}`, ephemeral: true })).catch(() => {});
  }
}

async function handleAddPeopleSubmit(interaction) {
  try {
    // Same 3s trap as processInvoiceCreateModal: the redraw below spends four
    // REST calls (fetch channel, fetch message, delete, send) before answering,
    // so on a slow link the reply landed after the token had already expired.
    // Every reply in this handler is ephemeral, so the defer is too.
    await interaction.deferReply({ ephemeral: true });

    const customId = interaction.customId;
    const invoiceId = customId.replace('add_people_modal_', '');

    const invoice = getInvoice(invoiceId);
    if (!invoice) return interaction.editReply({ content: '❌ Invoice tidak ditemukan.' });

    const userMentions = interaction.fields.getTextInputValue('user_mentions');
    const amountStr = interaction.fields.getTextInputValue('amount');
    const notes = interaction.fields.getTextInputValue('notes') || '';

    // Parse amount (support 15k, etc)
    const { parseAmount } = require('../utils/amount-parse.cjs');
    const amount = parseAmount(amountStr);
    if (!amount) return interaction.editReply({ content: '❌ Jumlah tidak valid. Contoh: 15k, 10.5k, 10.000' });

    // Parse users
    const users = userMentions.split(/,|\n/).map(u => u.trim()).filter(u => u);
    const participants = users.map(u => ({
      username: u.replace(/[<@!>]/g, ''),
      userId: u.match(/\d+/) ? u.match(/\d+/)[0] : null,
      amount: amount,
      notes: notes
    }));

    const { addParticipants, updateInvoiceMessage } = require('../utils/invoice-db.cjs');
    const result = addParticipants(invoiceId, participants);

    if (!result.success) return interaction.editReply({ content: `❌ Gagal: ${result.error}` });
    const before = invoice.participants.length;
    const deposits = payFromDeposits(result.invoice, result.invoice.participants.map((_, i) => i).filter((i) => i >= before));

    // DELETE OLD, SEND NEW
    const updated = getInvoice(invoiceId);
    const newEmbed = renderInvoiceEmbed(updated);
    const newComponents = buildInvoiceComponents(invoiceId);

    if (invoice.messageId && invoice.channelId) {
      try {
        const channel = await interaction.guild.channels.fetch(invoice.channelId);
        try {
          const oldMsg = await channel.messages.fetch(invoice.messageId);
          await oldMsg.delete().catch(() => {});
        } catch (e) {}
        
        const newMsg = await channel.send({ embeds: [newEmbed], components: newComponents });
        updateInvoiceMessage(invoiceId, newMsg.id);
      } catch (e) { console.error('Add re-send err:', e); }
    }

    return interaction.editReply({ content: `✅ Berhasil menambahkan ${participants.length} orang!${require('./deposit.cjs').depositLines(deposits)}`.slice(0, 1900) });
  } catch (error) {
    console.error('Add people submit error:', error);
    await interaction.reply({ content: `❌ Error: ${error.message}`, ephemeral: true }).catch(() => {});
  }
}

/**
 * Edit step 2: the creator picked a participant, ask for the corrected values.
 */
async function handleInvoiceEditPick(interaction) {
  const invoiceId = interaction.customId.split('|')[1];
  const index = Number(interaction.values[0]);
  const invoice = getInvoice(invoiceId);
  const p = invoice?.participants?.[index];
  if (!p) return interaction.update({ content: '❌ Peserta tidak ditemukan.', components: [] });
  if (invoice.creator.id !== interaction.user.id) {
    return interaction.update({ content: '❌ Hanya pembuat invoice yang bisa aksi ini.', components: [] });
  }

  const modal = new ModalBuilder()
    .setCustomId(`invoice_edit_modal|${invoiceId}|${index}`)
    .setTitle(safeModalTitle(`Edit ${p.username || 'peserta'}`))
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('name')
          .setLabel('Nama')
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(64)
          .setValue(String(p.username || '').slice(0, 64))
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('amount')
          .setLabel('Nominal (boleh 15k)')
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(20)
          .setValue(String(Number(p.amount) || ''))
      )
    );
  return interaction.showModal(modal);
}

/**
 * Edit step 3: save, then redraw the card in place (no repost, no channel bump).
 */
async function handleInvoiceEditSubmit(interaction) {
  await interaction.deferReply({ ephemeral: true });
  const [, invoiceId, rawIndex] = interaction.customId.split('|');
  const index = Number(rawIndex);
  const invoice = getInvoice(invoiceId);
  if (!invoice) return interaction.editReply({ content: '❌ Invoice tidak ditemukan.' });
  if (invoice.creator.id !== interaction.user.id) {
    return interaction.editReply({ content: '❌ Hanya pembuat invoice yang bisa aksi ini.' });
  }

  const name = interaction.fields.getTextInputValue('name');
  const { parseAmount } = require('../utils/amount-parse.cjs');
  const amount = parseAmount(interaction.fields.getTextInputValue('amount'));

  const { editParticipant, updateInvoiceMessage } = require('../utils/invoice-db.cjs');
  const result = editParticipant(invoiceId, index, { username: name, amount });
  if (!result.success) return interaction.editReply({ content: `❌ ${result.error}` });
  // The bill moved to another person, who may have a deposit of their own.
  const deposits = result.depositReturned ? payFromDeposits(result.invoice, result.rows) : [];

  const updated = getInvoice(invoiceId);
  if (updated.messageId && updated.channelId) {
    try {
      const channel = await interaction.client.channels.fetch(updated.channelId);
      const msg = await channel.messages.fetch(updated.messageId).catch(() => null);
      if (msg) {
        await msg.edit({ embeds: [renderInvoiceEmbed(updated)], components: buildInvoiceComponents(invoiceId) });
      } else {
        const sent = await channel.send({ embeds: [renderInvoiceEmbed(updated)], components: buildInvoiceComponents(invoiceId) });
        updateInvoiceMessage(invoiceId, sent.id);
      }
    } catch (e) {
      console.error('[Invoice Edit] redraw failed:', e.message);
    }
  }

  const rp = (n) => `Rp ${(Number(n) || 0).toLocaleString('id-ID')}`;
  const { before, after } = result;
  const changes = [];
  if (before.username !== after.username) changes.push(`nama **${before.username}** → **${after.username}**`);
  if (Number(before.amount) !== Number(after.amount)) changes.push(`nominal ${rp(before.amount)} → ${rp(after.amount)}`);
  const row = updated.participants[index];
  const left = row?.deposit && !result.depositReturned && Number(before.amount) !== Number(after.amount)
    ? require('../utils/deposit-db.cjs').view(invoice.creator.id, row.deposit) : null;
  if (left) changes.push(`deposit ikut nyesuain, sisa ${left.balance < 0 ? '-' : ''}${rp(Math.abs(left.balance))}`);
  const refund = result.depositReturned ? `\n💰 Deposit **${before.username}** balik lagi.` : '';
  return interaction.editReply({ content: changes.length ? `✅ Diubah: ${changes.join(', ')}.${refund}${require('./deposit.cjs').depositLines(deposits)}` : 'Gak ada yang berubah.' });
}

/**
 * Handle find debt select menu (PER-SERVER)
 */
async function handleFindDebtSelect(interaction) {
  const selectedName = interaction.values[0];
  const debts = getDebtsByName(selectedName, interaction.guildId);

  if (debts.length === 0) {
    return interaction.update({
      content: `🎉 **${selectedName} gak punya hutang!** Semua invoice lunas!`,
      components: []
    });
  }

  const totalOwed = debts.reduce((sum, debt) => sum + (Number(debt.amount) || 0), 0);

  let description = '';

  debts.forEach((debt, i) => {
    const inv = debt.invoice;
    const amount = Number(debt.amount) || 0;
    const creator = inv.creator.username;
    const title = inv.title || 'Untitled';
    const notes = debt.notes ? ` *(${debt.notes})*` : '';

    description += `**${i + 1}. ${title}**\n`;
    description += `   👤 Creator: ${creator}\n`;
    description += `   💰 Hutang: Rp ${amount.toLocaleString('id-ID')}${notes}\n`;
    description += `   📅 Tanggal: ${inv.date}\n\n`;
  });

  const embed = new EmbedBuilder()
    .setColor(0xf39c12)
    .setTitle(safeInvoiceTitle(`💳 Hutang Belum Dibayar: ${selectedName}`, 'Hutang Belum Dibayar'))
    .setDescription(safeEmbedDescription(description))
    .addFields({
      name: '💵 Total Hutang',
      value: safeFieldValue(`Rp ${totalOwed.toLocaleString('id-ID')}`),
      inline: false
    })
    .setFooter({ text: `${debts.length} invoice belum lunas` })
    .setTimestamp();

  await interaction.update({
    content: '',
    embeds: [embed],
    components: []
  });
}

/**
 * /invoice-delete handler - Show select menu to delete invoices
 */
async function handleInvoiceDelete(interaction) {
  const invoices = getUserInvoices(interaction.user.id);

  if (invoices.length === 0) {
    return interaction.reply({
      content: '📋 Belum ada invoice.',
      ephemeral: true
    });
  }

  // Limit to 25 (Discord select menu max)
  const recentInvoices = invoices.slice(0, 25);

  const options = recentInvoices.map(inv => {
    const unpaidCount = inv.participants.filter(p => !p.paid).length;
    const amount = isNaN(inv.totalAmount) ? 0 : inv.totalAmount;
    const label = `${inv.title || 'Untitled'} - ${inv.date}`;
    const description = `Rp ${amount.toLocaleString('id-ID')} | ${unpaidCount} belum lunas`;
    const value = inv.id;

    return new StringSelectMenuOptionBuilder()
      .setLabel(truncateSelectText(label))
      .setValue(value)
      .setDescription(truncateSelectText(description));
  });

  const selectMenu = new StringSelectMenuBuilder()
    .setCustomId('delete_invoice_select')
    .setPlaceholder(truncateSelectText('Pilih invoice yang ingin dihapus...', 150))
    .setMinValues(1)
    .setMaxValues(Math.min(recentInvoices.length, 10))
    .addOptions(options);

  const row = new ActionRowBuilder().addComponents(selectMenu);

  await interaction.reply({
    content: '🗑️ Pilih invoice yang ingin dihapus:',
    components: [row],
    ephemeral: true
  });
}

/**
 * /invoice-search handler - Search invoices with filters (PER-SERVER)
 */
async function handleInvoiceSearch(interaction) {
  const query = interaction.options.getString('query') || '';
  const period = interaction.options.getString('period') || 'all';

  const db = require('../utils/invoice-db.cjs');
  const allData = db.readDB();
  const guildId = interaction.guildId;

  // Get invoices for THIS SERVER only
  const invoices = Object.values(allData.invoices || {})
    .filter(inv => inv.guildId === guildId)
    .sort((a, b) => b.createdAt - a.createdAt);

  if (invoices.length === 0) {
    return interaction.reply({
      content: '📋 Belum ada invoice di server ini.',
      ephemeral: true
    });
  }

  let filtered = invoices;

  // Filter by period
  const now = new Date();
  if (period === 'week') {
    const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    filtered = filtered.filter(inv => new Date(inv.date) >= weekAgo);
  } else if (period === 'month') {
    const monthAgo = new Date(now.getFullYear(), now.getMonth(), 1);
    filtered = filtered.filter(inv => new Date(inv.date) >= monthAgo);
  }

  // Filter by query (username or title).
  // Resolve the query through the alias map too: searching "Stefan" has to find
  // the invoices where he is written as "Clee", otherwise the merge everything
  // else honours stops at this one screen.
  if (query) {
    const { getCanonicalName } = require('../utils/invoice-db.cjs');
    const lowerQuery = query.toLowerCase();
    const queryCanonical = getCanonicalName(query, allData).toLowerCase().trim();

    filtered = filtered.filter(inv =>
      inv.title?.toLowerCase().includes(lowerQuery) ||
      inv.participants.some(p => {
        const raw = (p.username || '').toLowerCase();
        if (raw.includes(lowerQuery)) return true;
        return getCanonicalName(p.username || '', allData).toLowerCase().trim() === queryCanonical;
      })
    );
  }

  if (filtered.length === 0) {
    return interaction.reply({
      content: `📋 Tidak ada invoice yang cocok dengan filter.`,
      ephemeral: true
    });
  }

  // Calculate stats
  const totalInvoices = filtered.length;
  const totalPeople = filtered.flatMap(inv => inv.participants).length;
  const paidPeople = filtered.flatMap(inv => inv.participants).filter(p => p.paid).length;
  const unpaidPeople = totalPeople - paidPeople;
  const totalAmount = filtered.reduce((sum, inv) => sum + (isNaN(inv.totalAmount) ? 0 : inv.totalAmount), 0);
  const unpaidAmount = filtered
    .flatMap(inv => inv.participants)
    .filter(p => !p.paid)
    .reduce((sum, p) => sum + (isNaN(p.amount) ? 0 : p.amount), 0);

  const embed = new EmbedBuilder()
    .setColor(0x3498db)
    .setTitle(safeInvoiceTitle(`🔍 Invoice Search${period !== 'all' ? ` (${period})` : ''}`, 'Invoice Search'))
    .addFields(
      { name: '📊 Total Invoice', value: safeFieldValue(`${totalInvoices}`), inline: true },
      { name: '👥 Total Orang', value: safeFieldValue(`${totalPeople}`), inline: true },
      { name: '✅ Lunas', value: safeFieldValue(`${paidPeople}`), inline: true },
      { name: '⏳ Belum Lunas', value: safeFieldValue(`${unpaidPeople}`), inline: true },
      { name: '💰 Total Amount', value: safeFieldValue(`Rp ${totalAmount.toLocaleString('id-ID')}`), inline: true },
      { name: '💵 Belum Dibayar', value: safeFieldValue(`Rp ${unpaidAmount.toLocaleString('id-ID')}`), inline: true }
    )
    .setFooter({ text: query ? `Query: ${query}` : '' })
    .setTimestamp();

  await interaction.reply({
    embeds: [embed],
    ephemeral: true
  });
}

// Analytics pagination state: userId -> { page, data, timestamp }
const analyticsState = new Map();
const ANALYTICS_STATE_TTL = 5 * 60 * 1000; // 5 minutes

/**
 * /invoice-analytics handler - Show weekly/monthly analytics (PER-SERVER with pagination)
 * Shows analytics for invoices in this server only
 */
async function handleInvoiceAnalytics(interaction) {
  const period = interaction.options.getString('period') || 'month';
  const db = require('../utils/invoice-db.cjs');
  const allData = db.readDB();

  // Get invoices for THIS SERVER ONLY
  const guildId = interaction.guildId;
  const invoices = Object.values(allData.invoices || {})
    .filter(inv => inv.guildId === guildId)
    .sort((a, b) => b.createdAt - a.createdAt);

  if (invoices.length === 0) {
    return interaction.reply({
      content: '📋 Belum ada invoice.',
      ephemeral: true
    });
  }

  const now = new Date();
  let startDate;
  let periodLabel;

  if (period === 'week') {
    startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    periodLabel = '7 Hari Terakhir';
  } else if (period === 'month') {
    startDate = new Date(now.getFullYear(), now.getMonth(), 1);
    periodLabel = 'Bulan Ini';
  } else {
    startDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const endDate = new Date(now.getFullYear(), now.getMonth(), 0);
    periodLabel = `Bulan Lalu (${endDate.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' })})`;
  }

  const filtered = invoices.filter(inv => new Date(inv.date) >= startDate);

  if (filtered.length === 0) {
    return interaction.reply({
      content: `📋 Tidak ada invoice untuk ${periodLabel}.`,
      ephemeral: true
    });
  }

  // Calculate per-person stats with creditors tracking and alias resolution
  // Uses case-insensitive grouping to handle "CINDY" vs "Cindy" automatically
  const personStats = {};
  const nameVariants = {}; // Track all case variants for each person

  filtered.forEach(inv => {
    const creatorName = inv.creator.username;
    inv.participants.forEach(p => {
      // Resolve alias to get canonical name (Abi -> Abimanyu)
      const { getCanonicalName } = require('../utils/invoice-db.cjs');
      const canonicalName = getCanonicalName(p.username, allData.nameAliases);
      const nameKey = canonicalName.toLowerCase(); // Case-insensitive key

      // Track all case variants for this person
      if (!nameVariants[nameKey]) {
        nameVariants[nameKey] = {};
      }
      nameVariants[nameKey][canonicalName] = (nameVariants[nameKey][canonicalName] || 0) + 1;

      if (!personStats[nameKey]) {
        personStats[nameKey] = {
          total: 0,
          paid: 0,
          unpaid: 0,
          count: 0,
          creditors: {} // Track who this person owes money to
        };
      }
      const amount = isNaN(p.amount) ? 0 : p.amount;
      personStats[nameKey].total += amount;
      personStats[nameKey].count += 1;
      if (p.paid) {
        personStats[nameKey].paid += amount;
      } else {
        personStats[nameKey].unpaid += amount;
        // Track creditor (who they owe money to)
        if (!personStats[nameKey].creditors[creatorName]) {
          personStats[nameKey].creditors[creatorName] = 0;
        }
        personStats[nameKey].creditors[creatorName] += amount;
      }
    });
  });

  // Determine display name (most common variant) for each person
  const displayNames = {};
  for (const [nameKey, variants] of Object.entries(nameVariants)) {
    // Sort by frequency, then alphabetically, take the first one
    displayNames[nameKey] = Object.entries(variants)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
  }

  // Sort by unpaid amount (highest first)
  // Use display names instead of lowercase keys
  const sortedPeople = Object.entries(personStats)
    .map(([nameKey, stats]) => [displayNames[nameKey] || nameKey, stats])
    .sort((a, b) => b[1].unpaid - a[1].unpaid);

  // Save state for pagination
  analyticsState.set(interaction.user.id, {
    page: 0,
    people: sortedPeople,
    periodLabel,
    filtered: filtered,
    timestamp: Date.now()
  });

  // Show first page
  await sendAnalyticsPage(interaction, sortedPeople, periodLabel, 0);
}

/**
 * Send analytics page with pagination buttons
 */
async function sendAnalyticsPage(interaction, people, periodLabel, page) {
  const pageSize = 10;
  const totalPages = Math.ceil(people.length / pageSize);
  const startIdx = page * pageSize;
  const endIdx = Math.min(startIdx + pageSize, people.length);
  const pagePeople = people.slice(startIdx, endIdx);

  // Build description for this page
  let description = '';
  pagePeople.forEach(([name, stats], i) => {
    const globalIndex = startIdx + i + 1;
    const status = stats.unpaid > 0 ? '⏳' : '✅';
    description += `${globalIndex}. **${name}** ${status}\n`;
    description += `   Total: Rp ${stats.total.toLocaleString('id-ID')} | `;
    description += `Lunas: Rp ${stats.paid.toLocaleString('id-ID')} | `;
    description += `Hutang: Rp ${stats.unpaid.toLocaleString('id-ID')}\n`;

    // Show breakdown of who they owe money to
    if (Object.keys(stats.creditors).length > 0) {
      const creditorList = Object.entries(stats.creditors)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3); // Top 3 creditors
      description += `   📎 Hutang ke: ${creditorList.map(([c, amt]) => `${c} (Rp ${amt.toLocaleString('id-ID')})`).join(', ')}\n`;
    }
  });

  const totalAmount = people.reduce((sum, [, stats]) => sum + stats.total, 0);
  const paidAmount = people.reduce((sum, [, stats]) => sum + stats.paid, 0);
  const unpaidAmount = totalAmount - paidAmount;

  const embed = new EmbedBuilder()
    .setColor(unpaidAmount > 0 ? 0xf39c12 : 0x27ae60)
    .setTitle(safeInvoiceTitle(`📊 Invoice Analytics - ${periodLabel}`, 'Invoice Analytics'))
    .setDescription(safeEmbedDescription(description || 'Tidak ada data'))
    .addFields(
      { name: truncateText(`👥 Total: ${people.length} orang`, 256, 'Total'), value: safeFieldValue(`Halaman ${page + 1}/${totalPages}`), inline: true },
      { name: '💰 Total Amount', value: safeFieldValue(`Rp ${totalAmount.toLocaleString('id-ID')}`), inline: true },
      { name: '💵 Belum Dibayar', value: safeFieldValue(`Rp ${unpaidAmount.toLocaleString('id-ID')}`), inline: true }
    )
    .setTimestamp();

  // Build pagination buttons
  const row = new ActionRowBuilder();
  if (page > 0) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`analytics_prev_${interaction.user.id}`)
        .setLabel('◀ Prev')
        .setStyle(ButtonStyle.Primary)
    );
  }

  row.addComponents(
    new ButtonBuilder()
      .setCustomId(`analytics_page_${interaction.user.id}_${page}`)
      .setLabel(`${page + 1}/${totalPages}`)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true)
  );

  if (page < totalPages - 1) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`analytics_next_${interaction.user.id}`)
        .setLabel('Next ▶')
        .setStyle(ButtonStyle.Primary)
    );
  }

  const components = row.components.length > 1 ? [row] : [];

  // Update or reply
  const method = interaction.replied || interaction.deferred ? 'update' : 'reply';

  if (method === 'update') {
    await interaction.update({ embeds: [embed], components });
  } else {
    await interaction.reply({ embeds: [embed], components, ephemeral: true });
  }
}

/**
 * Send analytics page with update (for pagination)
 */
async function sendAnalyticsPageUpdate(interaction, people, periodLabel, page) {
  const pageSize = 10;
  const totalPages = Math.ceil(people.length / pageSize);
  const startIdx = page * pageSize;
  const endIdx = Math.min(startIdx + pageSize, people.length);
  const pagePeople = people.slice(startIdx, endIdx);

  // Build description for this page
  let description = '';
  pagePeople.forEach(([name, stats], i) => {
    const globalIndex = startIdx + i + 1;
    const status = stats.unpaid > 0 ? '⏳' : '✅';
    description += `${globalIndex}. **${name}** ${status}\n`;
    description += `   Total: Rp ${stats.total.toLocaleString('id-ID')} | `;
    description += `Lunas: Rp ${stats.paid.toLocaleString('id-ID')} | `;
    description += `Hutang: Rp ${stats.unpaid.toLocaleString('id-ID')}\n`;

    // Show breakdown of who they owe money to
    if (Object.keys(stats.creditors).length > 0) {
      const creditorList = Object.entries(stats.creditors)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3);
      description += `   📎 Hutang ke: ${creditorList.map(([c, amt]) => `${c} (Rp ${amt.toLocaleString('id-ID')})`).join(', ')}\n`;
    }
  });

  const totalAmount = people.reduce((sum, [, stats]) => sum + stats.total, 0);
  const paidAmount = people.reduce((sum, [, stats]) => sum + stats.paid, 0);
  const unpaidAmount = totalAmount - paidAmount;

  const embed = new EmbedBuilder()
    .setColor(unpaidAmount > 0 ? 0xf39c12 : 0x27ae60)
    .setTitle(safeInvoiceTitle(`📊 Invoice Analytics - ${periodLabel}`, 'Invoice Analytics'))
    .setDescription(safeEmbedDescription(description || 'Tidak ada data'))
    .addFields(
      { name: truncateText(`👥 Total: ${people.length} orang`, 256, 'Total'), value: safeFieldValue(`Halaman ${page + 1}/${totalPages}`), inline: true },
      { name: '💰 Total Amount', value: `Rp ${totalAmount.toLocaleString('id-ID')}`, inline: true },
      { name: '💵 Belum Dibayar', value: `Rp ${unpaidAmount.toLocaleString('id-ID')}`, inline: true }
    )
    .setTimestamp();

  // Build pagination buttons
  const row = new ActionRowBuilder();
  if (page > 0) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`analytics_prev_${interaction.user.id}`)
        .setLabel('◀ Prev')
        .setStyle(ButtonStyle.Primary)
    );
  }

  row.addComponents(
    new ButtonBuilder()
      .setCustomId(`analytics_page_${interaction.user.id}_${page}`)
      .setLabel(`${page + 1}/${totalPages}`)
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(true)
  );

  if (page < totalPages - 1) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`analytics_next_${interaction.user.id}`)
        .setLabel('Next ▶')
        .setStyle(ButtonStyle.Primary)
    );
  }

  const components = row.components.length > 1 ? [row] : [];

  // ALWAYS use update for pagination
  await interaction.update({ embeds: [embed], components });
}

/**
 * Handle analytics pagination buttons
 */
async function handleAnalyticsPagination(interaction, action) {
  const state = analyticsState.get(interaction.user.id);

  if (!state || Date.now() - state.timestamp > ANALYTICS_STATE_TTL) {
    return interaction.reply({
      content: '❌ Sesi habis. Silakan jalankan /invoice-analytics lagi.',
      ephemeral: true
    });
  }

  let newPage = state.page;
  if (action === 'next') {
    newPage = Math.min(state.page + 1, Math.ceil(state.people.length / 10) - 1);
  } else if (action === 'prev') {
    newPage = Math.max(state.page - 1, 0);
  } else {
    return; // Invalid action
  }

  // Update state
  state.page = newPage;

  // Send new page (using update, not reply)
  await sendAnalyticsPageUpdate(interaction, state.people, state.periodLabel, newPage);
}

// Command definitions
const invoiceCommandsSimple = [
  {
    name: 'invoice-create',
    description: 'Buat invoice baru',
  },
  {
    name: 'invoice-recap',
    description: 'Lihat semua invoice kamu',
  },
  {
    name: 'invoice-search',
    description: 'Cari invoice dengan filter',
    options: [
      {
        name: 'query',
        description: 'Cari berdasarkan nama atau judul',
        type: 3, // STRING
        required: false,
      },
      {
        name: 'period',
        description: 'Filter periode waktu',
        type: 3, // STRING
        required: false,
        choices: [
          { name: 'Semua', value: 'all' },
          { name: 'Minggu Ini', value: 'week' },
          { name: 'Bulan Ini', value: 'month' },
        ],
      },
    ],
  },
  {
    name: 'invoice-analytics',
    description: 'Lihat analitik invoice (mingguan/bulanan)',
    options: [
      {
        name: 'period',
        description: 'Pilih periode',
        type: 3, // STRING
        required: false,
        choices: [
          { name: '7 Hari Terakhir', value: 'week' },
          { name: 'Bulan Ini', value: 'month' },
          { name: 'Bulan Lalu', value: 'last_month' },
        ],
      },
    ],
  },
  {
    name: 'invoice-delete',
    description: 'Hapus invoice (pilih dari daftar)',
  },
  {
    name: 'invoice-owe',
    description: 'Cek hutang yang belum kamu bayar',
  },
  {
    name: 'invoice-merge',
    description: 'Merge nama alias (Abi -> Abimanyu)',
    options: [
      {
        name: 'canonical',
        description: 'Nama asli yang benar',
        type: 3, // STRING
        required: true,
      },
      {
        name: 'alias',
        description: 'Nama alias yang mau di-merge',
        type: 3, // STRING
        required: true,
      },
    ],
  },
  {
    name: 'invoice-refresh',
    description: 'Refresh SEMUA invoice di server ini yang belum lunas (kirim ulang & hapus lama)',
  },
  {
    name: 'invoice-remind',
    description: 'Kirim PM pengingat ke semua penghutang yang sudah terhubung (LINKED)',
  },
];

/**
 * /invoice-refresh — Refresh all unpaid invoices (re-send and delete old)
 */
async function handleInvoiceRefreshAll(interaction) {
  try {
    await interaction.deferReply({ ephemeral: true });
    
    // Get ALL invoices for this guild, not just the user's
    const { getGuildInvoices } = require('../utils/invoice-db.cjs');
    const invoices = getGuildInvoices(interaction.guildId);
    
    // Filter for unpaid or partially paid invoices
    const unpaid = invoices.filter(inv => inv.participants.some(p => !p.paid));
    
    if (unpaid.length === 0) {
      return interaction.editReply({
        content: '📋 Tidak ada invoice yang belum lunas ditemukan.'
      });
    }

    let successCount = 0;
    let failCount = 0;

    for (const inv of unpaid) {
      try {
        const channel = await interaction.client.channels.fetch(inv.channelId);
        
        // 1. Try to delete old message if exists
        if (inv.messageId) {
          try {
            const oldMsg = await channel.messages.fetch(inv.messageId);
            await oldMsg.delete();
          } catch (err) {
            console.log(`[Invoice Refresh] Could not delete old message ${inv.messageId}: ${err.message}`);
          }
        }
        
        // 2. Send new message
        const newMsg = await channel.send({
          embeds: [renderInvoiceEmbed(inv)],
          components: buildInvoiceComponents(inv.id)
        });
        
        // 3. Update messageId in DB
        updateInvoiceMessage(inv.id, newMsg.id);
        successCount++;
        
      } catch (err) {
        console.error(`[Invoice Refresh] Failed to refresh invoice ${inv.id}:`, err.message);
        failCount++;
      }
    }
    
    await interaction.editReply({
      content: `✅ **Refresh Selesai!**\n\n🔄 Berhasil: **${successCount}**\n❌ Gagal: **${failCount}**\n\nSemua invoice lama sudah dihapus dan dikirim ulang dengan tombol versi terbaru.`
    });
    
  } catch (error) {
    console.error('[Invoice Refresh] Global Error:', error);
    if (interaction.deferred) {
      await interaction.editReply({ content: `❌ Error: ${error.message}` }).catch(() => {});
    }
  }
}

/**
 * Refresh an invoice message (Delete old, Send new) 
 * Can be called from API or other internal logic
 */
async function refreshInvoiceMessage(invoiceId, guild) {
  try {
    const { getInvoice } = require('../utils/invoice-db.cjs');
    const invoice = getInvoice(invoiceId);
    if (!invoice || !invoice.messageId || !invoice.channelId) return { success: false, error: 'Invoice or message info not found' };

    const channel = await guild.channels.fetch(invoice.channelId);
    if (!channel) return { success: false, error: 'Channel not found' };

    // 1. Delete old message
    try {
      const oldMsg = await channel.messages.fetch(invoice.messageId);
      await oldMsg.delete().catch(() => {});
    } catch (e) {}

    // 2. Send new message
    const updated = getInvoice(invoiceId);
    const newEmbed = renderInvoiceEmbed(updated);
    const newComponents = buildInvoiceComponents(invoiceId);

    const newMsg = await channel.send({
      embeds: [newEmbed],
      components: newComponents
    });

    // 3. Update database
    const { updateInvoiceMessage } = require('../utils/invoice-db.cjs');
    updateInvoiceMessage(invoiceId, newMsg.id);

    return { success: true, messageId: newMsg.id };
  } catch (error) {
    console.error('refreshInvoiceMessage error:', error);
    return { success: false, error: error.message };
  }
}

module.exports = {
  handleInvoiceCreateSimple,
  createAndPostInvoice,
  processInvoiceCreateModal,
  processMarkPaidModal,
  handleInvoiceRecap,
  handleInvoiceSearch,
  handleInvoiceAnalytics,
  handleAnalyticsPagination,
  handleInvoiceDelete,
  handleDeleteInvoiceSelect,
  handleInvoiceOwe,
  handleInvoiceMerge,
  handleFindDebtSelect,
  renderInvoiceEmbed,
  buildInvoiceComponents,
  handleInvoiceEditPick,
  handleInvoiceEditSubmit,
  renderInvoiceRecapEmbed,
  invoiceCommandsSimple,
  handleInvoiceButton,
  handleInvoiceRefreshAll, 
  handleMarkPaidSelect,
  handleAddPeopleSubmit,
  refreshInvoiceMessage,
  redrawInvoice,
  buildMarkPaidComponent,
  sendInvoiceNotifications,
  sendPaidNotification,
  buildPaidStickerFiles,
  sendWithPaidSticker,
  safeInvoiceTitle,
  truncateSelectText,
  // Also export empty handlers for backward compatibility
  handleInvoiceCreate: () => {},
  handleInvoiceModal: () => {},
  buildMarkPaidModal: () => {},
  buildAddPeopleModal: () => {},
  // Export tempInvoiceStorage for compatibility
  tempInvoiceStorage: new Map(),
  // Exposed so the name-resolution path can be tested without a live guild.
  __matchParticipantsToGuild: matchParticipantsToGuild,
};


