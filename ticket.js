/**
 * ticket.js — MarketWave Support Ticket System (Elite only)
 *
 * Flow:
 *   1. Admin posts the "Talk to an Admin" button once (!setup-tickets).
 *   2. Elite member clicks it → bot creates a private channel visible only
 *      to that member + your admin role, and pings admins there.
 *   3. Admins can also PULL any Elite member aside themselves:
 *        !pull                    — paged picker of ALL Elite members (25 per page,
 *                                   Prev/Next buttons — Discord caps a menu at 25)
 *        !pull @member            (or !pull <userID>)  — optional reason after it
 *        !elite-list              — lists every Elite member in the server
 *   4. Ticket auto-closes (channel deleted) 24 hours after it was opened,
 *      OR immediately if an admin/member clicks "Close Ticket".
 *
 * Requires: discord.js v14, Node fs (built-in). No extra npm installs.
 * !elite-list needs the "Server Members Intent" turned ON in the Discord
 * Developer Portal and GatewayIntentBits.GuildMembers in your client intents.
 *
 * ENV VARS NEEDED (add to your existing .env):
 *   ADMIN_ROLE_ID       = the Discord role ID for your admins
 *   TICKET_CATEGORY_ID  = (optional) category to file ticket channels under
 *   ROLE_ELITE          = already in your .env — only Elite members get tickets
 */

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ChannelType,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
} = require('discord.js');
const fs = require('fs');
const path = require('path');

const TICKETS_FILE = path.join(__dirname, 'tickets.json');
const TICKET_LIFETIME_MS = 24 * 60 * 60 * 1000; // 24 hours
const SWEEP_INTERVAL_MS = 5 * 60 * 1000; // check every 5 min

const PAID_ROLE_IDS = [process.env.ROLE_ELITE].filter(Boolean); // Elite only
const ADMIN_ROLE_ID = process.env.ADMIN_ROLE_ID;
const TICKET_CATEGORY_ID = process.env.TICKET_CATEGORY_ID;

// ── tiny JSON persistence so tickets survive a bot restart (not a redeploy) ──
function loadTickets() {
  try {
    return JSON.parse(fs.readFileSync(TICKETS_FILE, 'utf8'));
  } catch {
    return {};
  }
}
function saveTickets(tickets) {
  fs.writeFileSync(TICKETS_FILE, JSON.stringify(tickets, null, 2));
}

const isElite = (member) => PAID_ROLE_IDS.some((id) => member.roles.cache.has(id));
const isAdmin = (member) =>
  !!member &&
  (member.permissions.has(PermissionFlagsBits.Administrator) ||
    (ADMIN_ROLE_ID && member.roles.cache.has(ADMIN_ROLE_ID)));

/**
 * Call this once when your bot starts, right after `client` is created.
 *   const { setupTicketSystem } = require('./ticket');
 *   setupTicketSystem(client);
 */
function setupTicketSystem(client) {
  client.on('interactionCreate', async (interaction) => {
    try {
      await routeInteraction(interaction);
    } catch (err) {
      console.error('Ticket interaction failed:', err.message);
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply({ content: '⚠️ Something went wrong. Please try again or contact an admin directly.', components: [] }).catch(() => {});
      } else {
        await interaction.reply({ content: '⚠️ Something went wrong.', ephemeral: true }).catch(() => {});
      }
    }
  });

  async function routeInteraction(interaction) {
    // Paged Elite picker (from `!pull` with no args)
    if (interaction.isStringSelectMenu() && interaction.customId.startsWith('pull_select_')) {
      return handlePullSelect(interaction);
    }
    if (interaction.isButton() && interaction.customId.startsWith('pull_page_')) {
      if (!isAdmin(interaction.member)) return interaction.reply({ content: '🚫 Admins only.', ephemeral: true });
      const page = parseInt(interaction.customId.replace('pull_page_', ''), 10) || 0;
      await interaction.deferUpdate(); // member fetch can take >3s
      return interaction.editReply(await buildElitePage(interaction.guild, page));
    }
    if (!interaction.isButton()) return;

    if (interaction.customId === 'open_ticket') {
      await handleOpenTicket(interaction);
    } else if (interaction.customId.startsWith('close_ticket_')) {
      await handleCloseTicket(interaction);
    }
  }

  client.on('messageCreate', async (message) => {
    if (message.author.bot || !message.guild) return;
    const content = message.content.trim();

    // !setup-tickets — post the button in this channel
    if (content === '!setup-tickets') {
      if (!isAdmin(message.member)) return message.reply('🚫 Admins only.');
      await postTicketButton(message.channel);
      await message.delete().catch(() => {});
      return;
    }

    // !elite-list — show every Elite member
    if (content === '!elite-list') {
      if (!isAdmin(message.member)) return message.reply('🚫 Admins only.');
      await handleEliteList(message);
      return;
    }

    // !pull @member [reason] — admin pulls an Elite member into a private session
    if (content.startsWith('!pull')) {
      if (!isAdmin(message.member)) return message.reply('🚫 Admins only.');
      await handlePull(message);
      return;
    }
  });

  // Periodic sweep — closes anything that's been open 24h+
  setInterval(() => sweepExpiredTickets(client), SWEEP_INTERVAL_MS);
  console.log('🎫 Ticket system ready (Elite only, 24h auto-close, !pull + !elite-list)');
}

/** Post the "Talk to an Admin" button in a channel. Call once per channel you want it in. */
async function postTicketButton(channel) {
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('open_ticket')
      .setLabel('💬 Talk to an Admin')
      .setStyle(ButtonStyle.Primary)
  );
  const embed = new EmbedBuilder()
    .setTitle('Need help?')
    .setDescription('**Elite members** can click below to open a private ticket with our admin team.\nTickets close automatically after 24 hours.')
    .setColor(0x5865f2);

  await channel.send({ embeds: [embed], components: [row] });
}

/** Shared: create the private channel for `member`. `openedBy` is the admin when pulled. */
async function createTicketChannel(guild, member, { openedBy = null, reason = '' } = {}) {
  const safeName = `ticket-${member.user.username}`.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 90);

  const perms = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ReadMessageHistory,
  ];
  const overwrites = [
    { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
    { id: member.id, allow: perms },
  ];
  // The bot itself must be able to see, post in and later delete the channel
  overwrites.push({
    id: guild.members.me.id,
    allow: [...perms, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.EmbedLinks],
  });
  if (ADMIN_ROLE_ID) overwrites.push({ id: ADMIN_ROLE_ID, allow: perms });
  if (openedBy && openedBy.id !== member.id) overwrites.push({ id: openedBy.id, allow: perms });

  const channel = await guild.channels.create({
    name: safeName || `ticket-${member.id}`,
    type: ChannelType.GuildText,
    parent: TICKET_CATEGORY_ID || undefined,
    permissionOverwrites: overwrites,
  });

  const closeRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`close_ticket_${channel.id}`)
      .setLabel('Close Ticket')
      .setStyle(ButtonStyle.Danger)
  );

  const intro = openedBy
    ? `Hi ${member}, ${openedBy} from the admin team would like to talk with you privately.` +
      (reason ? `\n\n**Topic:** ${reason}` : '')
    : `Hi ${member}, thanks for reaching out — an admin will be with you shortly.`;

  const embed = new EmbedBuilder()
    .setTitle(openedBy ? '🎫 Private Session with Admin' : '🎫 Support Ticket')
    .setDescription(`${intro}\n\nThis session closes automatically **24 hours** after it was opened.`)
    .setColor(0x00c8f0);

  await channel.send({
    content: openedBy
      ? `${member}`
      : ADMIN_ROLE_ID ? `<@&${ADMIN_ROLE_ID}> — new ticket from ${member}` : `${member}`,
    embeds: [embed],
    components: [closeRow],
  });

  const tickets = loadTickets();
  tickets[channel.id] = {
    userId: member.id,
    channelId: channel.id,
    openedAt: Date.now(),
    openedBy: openedBy ? openedBy.id : member.id,
    closed: false,
  };
  saveTickets(tickets);

  return channel;
}

function findOpenTicket(userId) {
  return Object.values(loadTickets()).find((t) => t.userId === userId && !t.closed);
}

/** Like findOpenTicket, but clears the record if its channel was deleted manually. */
async function findLiveOpenTicket(guild, userId) {
  const t = findOpenTicket(userId);
  if (!t) return null;
  const ch = await guild.channels.fetch(t.channelId).catch(() => null);
  if (ch) return t;
  const tickets = loadTickets();
  if (tickets[t.channelId]) {
    tickets[t.channelId].closed = true;
    saveTickets(tickets);
  }
  return null;
}

async function handleOpenTicket(interaction) {
  const member = interaction.member;

  if (isAdmin(member)) {
    await interaction.deferReply({ ephemeral: true });
    return interaction.editReply(await buildElitePage(interaction.guild, 0));
  }

  if (!isElite(member)) {
    return interaction.reply({ content: '🚫 Support tickets are for Elite members only.', ephemeral: true });
  }

  const existing = await findLiveOpenTicket(interaction.guild, member.id);
  if (existing) {
    return interaction.reply({ content: `You already have an open ticket: <#${existing.channelId}>`, ephemeral: true });
  }

  await interaction.deferReply({ ephemeral: true });
  const channel = await createTicketChannel(interaction.guild, member);
  await interaction.editReply({ content: `✅ Ticket opened: ${channel}` });
}

/** !pull @member [reason]  or  !pull <userID> [reason] */
async function handlePull(message) {
  const args = message.content.trim().split(/\s+/).slice(1);
  if (!args.length) {
    // No member given → show the paged picker of every Elite member
    return message.channel.send(await buildElitePage(message.guild, 0));
  }

  let target = message.mentions.members.first();
  if (!target) {
    const id = args[0].replace(/[<@!>]/g, '');
    target = await message.guild.members.fetch(id).catch(() => null);
  }
  if (!target) return message.reply('❌ Could not find that member. Mention them or use their user ID.');

  if (!isElite(target)) return message.reply(`🚫 ${target.user.tag} is not an Elite member.`);

  const existing = await findLiveOpenTicket(message.guild, target.id);
  if (existing) return message.reply(`ℹ️ ${target.user.tag} already has an open session: <#${existing.channelId}>`);

  const reason = args.slice(1).join(' ').slice(0, 500);
  const channel = await createTicketChannel(message.guild, target, { openedBy: message.member, reason });
  await message.reply(`✅ Private session opened with ${target.user.tag}: ${channel}`);
}

const PAGE_SIZE = 25; // Discord's max options per select menu

/** Build one page of the Elite picker: a select menu + Prev/Next buttons. */
async function buildElitePage(guild, page) {
  const roleId = PAID_ROLE_IDS[0];
  await guild.members.fetch().catch(() => {}); // load ALL members (needs Server Members Intent)
  const role = roleId ? guild.roles.cache.get(roleId) : null;
  const elites = role ? [...role.members.values()].sort((a, b) => a.displayName.localeCompare(b.displayName)) : [];
  if (!elites.length) return { content: 'No Elite members found.', components: [] };

  const pages = Math.ceil(elites.length / PAGE_SIZE);
  page = Math.max(0, Math.min(page, pages - 1));
  const slice = elites.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

  const menu = new StringSelectMenuBuilder()
    .setCustomId(`pull_select_${page}`)
    .setPlaceholder('Select a Member_Elite user')
    .addOptions(
      slice.map((m) => ({
        label: m.displayName.slice(0, 100),
        description: `${m.user.tag}${findOpenTicket(m.id) ? ' • session open' : ''}`.slice(0, 100),
        value: m.id,
      }))
    );

  const nav = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`pull_page_${page - 1}`).setLabel('◀ Prev').setStyle(ButtonStyle.Secondary).setDisabled(page === 0),
    new ButtonBuilder().setCustomId(`pull_page_${page + 1}`).setLabel('Next ▶').setStyle(ButtonStyle.Secondary).setDisabled(page >= pages - 1)
  );

  const from = page * PAGE_SIZE + 1;
  const to = page * PAGE_SIZE + slice.length;
  return {
    content: `Select a Member_Elite user to open a ticket with:\n(Page ${page + 1} of ${pages} — showing ${from}–${to} of ${elites.length}.)`,
    components: [new ActionRowBuilder().addComponents(menu), nav],
  };
}

/** Admin picked someone from the paged menu → open a private session with them. */
async function handlePullSelect(interaction) {
  if (!isAdmin(interaction.member)) return interaction.reply({ content: '🚫 Admins only.', ephemeral: true });

  const target = await interaction.guild.members.fetch(interaction.values[0]).catch(() => null);
  if (!target || !isElite(target)) {
    return interaction.reply({ content: '🚫 That member is no longer Elite.', ephemeral: true });
  }
  const existing = await findLiveOpenTicket(interaction.guild, target.id);
  if (existing) {
    return interaction.reply({ content: `ℹ️ ${target.user.tag} already has an open session: <#${existing.channelId}>`, ephemeral: true });
  }

  await interaction.deferUpdate();
  const channel = await createTicketChannel(interaction.guild, target, { openedBy: interaction.member });
  await interaction.editReply({ content: `✅ Private session opened with ${target.user.tag}: ${channel}`, components: [] });
}

/** !elite-list — fetch every member and list the Elite ones (needs Server Members Intent). */
async function handleEliteList(message) {
  const roleId = PAID_ROLE_IDS[0];
  if (!roleId) return message.reply('❌ ROLE_ELITE is not set in .env');

  try {
    await message.guild.members.fetch(); // load ALL members, not just the cached few
  } catch (err) {
    return message.reply('❌ Could not load all members. Turn on "Server Members Intent" in the Developer Portal and add GatewayIntentBits.GuildMembers.');
  }

  const role = message.guild.roles.cache.get(roleId);
  const elites = role ? [...role.members.values()] : [];
  if (!elites.length) return message.reply('No Elite members found.');

  elites.sort((a, b) => a.displayName.localeCompare(b.displayName));
  const lines = elites.map((m, i) => {
    const open = findOpenTicket(m.id);
    return `${i + 1}. ${m.displayName} (${m.user.tag}) — \`${m.id}\`${open ? ` 🟢 <#${open.channelId}>` : ''}`;
  });

  // Discord messages max 2000 chars — send in chunks
  const header = `👑 **Elite members: ${elites.length}**  (use \`!pull <ID>\` to open a private session)\n`;
  let chunk = header;
  for (const line of lines) {
    if (chunk.length + line.length + 1 > 1900) {
      await message.channel.send(chunk);
      chunk = '';
    }
    chunk += line + '\n';
  }
  if (chunk) await message.channel.send(chunk);
}

async function handleCloseTicket(interaction) {
  const channelId = interaction.customId.replace('close_ticket_', '');
  const tickets = loadTickets();
  if (tickets[channelId]) {
    tickets[channelId].closed = true;
    saveTickets(tickets);
  }

  await interaction.reply('🔒 Closing this ticket in 5 seconds...');
  setTimeout(async () => {
    try {
      const channel = await interaction.guild.channels.fetch(channelId);
      if (channel) await channel.delete('Ticket closed by user/admin');
    } catch (err) {
      console.error('Failed to delete ticket channel:', err.message);
    }
  }, 5000);
}

async function sweepExpiredTickets(client) {
  const tickets = loadTickets();
  const now = Date.now();
  let changed = false;

  for (const [channelId, ticket] of Object.entries(tickets)) {
    if (ticket.closed) continue;
    if (now - ticket.openedAt < TICKET_LIFETIME_MS) continue;

    changed = true;
    ticket.closed = true;

    for (const guild of client.guilds.cache.values()) {
      const channel = await guild.channels.fetch(channelId).catch(() => null);
      if (!channel) continue;
      try {
        await channel.send('⏰ This session has been open for 24 hours and is now closing automatically.');
        setTimeout(() => channel.delete('Ticket expired after 24 hours').catch(() => {}), 5000);
      } catch (err) {
        console.error(`Failed to auto-close ticket ${channelId}:`, err.message);
      }
      break;
    }
  }

  if (changed) saveTickets(tickets);
}

module.exports = { setupTicketSystem, postTicketButton };
