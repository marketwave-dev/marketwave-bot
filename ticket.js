/**
 * ticket.js — MarketWave Support Ticket System
 *
 * Flow:
 *   1. Admin posts the "Talk to an Admin" button once (postTicketButton via !setup-tickets).
 *   2. If a PAID MEMBER clicks it → bot creates a private ticket channel visible
 *      only to that member + the admin role, and pings admins there.
 *   3. If an ADMIN clicks it → bot shows them a private dropdown of every current
 *      Member_Elite user; picking one opens a ticket with that member instead.
 *   4. Every ticket auto-closes (channel deleted) 24 hours after it was opened,
 *      OR immediately if anyone clicks "Close Ticket".
 *
 * Requires: discord.js v14, Node fs (built-in). No extra npm installs.
 *
 * ENV VARS NEEDED (add to your existing .env / Render environment):
 *   ADMIN_ROLE_ID       = the Discord role ID for your admins
 *   TICKET_CATEGORY_ID  = (optional) category to file ticket channels under
 *   ROLE_5K / ROLE_PLUS / ROLE_ELITE = already in your .env — reused here to
 *     decide who counts as "paid", and ROLE_ELITE specifically powers the
 *     admin-initiated dropdown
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

const PAID_ROLE_IDS = [process.env.ROLE_5K, process.env.ROLE_PLUS, process.env.ROLE_ELITE].filter(Boolean);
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

/**
 * Call this once when your bot starts, right after `client` is created.
 *   const { setupTicketSystem } = require('./ticket');
 *   setupTicketSystem(client);
 */
function setupTicketSystem(client) {
  client.on('interactionCreate', async (interaction) => {
    try {
      if (interaction.isButton()) {
        if (interaction.customId === 'open_ticket') {
          await handleOpenTicket(interaction);
        } else if (interaction.customId.startsWith('close_ticket_')) {
          await handleCloseTicket(interaction);
        }
      } else if (interaction.isStringSelectMenu() && interaction.customId === 'ticket_user_select') {
        await handleMemberSelect(interaction);
      }
    } catch (err) {
      console.error('Ticket interaction failed:', err.message);
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply('⚠️ Something went wrong. Please try again or contact an admin directly.').catch(() => {});
      } else {
        await interaction.reply({ content: '⚠️ Something went wrong.', ephemeral: true }).catch(() => {});
      }
    }
  });

  // Lets admins type `!setup-tickets` in any channel to post the button there
  client.on('messageCreate', async (message) => {
    if (message.author.bot) return;
    if (message.content.trim() === '!setup-tickets') {
      if (!message.member?.permissions.has(PermissionFlagsBits.Administrator)) {
        return message.reply('🚫 Admins only.');
      }
      await postTicketButton(message.channel);
      await message.delete().catch(() => {});
    }
  });

  // Periodic sweep — closes anything that's been open 24h+
  setInterval(() => sweepExpiredTickets(client), SWEEP_INTERVAL_MS);
  console.log('🎫 Ticket system ready (24h auto-close, sweeping every 5 min)');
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
    .setDescription('**Paid members** can click below to open a private ticket with our admin team.\nTickets close automatically after 24 hours.')
    .setColor(0x5865f2);

  await channel.send({ embeds: [embed], components: [row] });
}

/**
 * Builds the standard permission-overwrite set every ticket channel needs:
 * deny @everyone, allow the bot itself, allow every given member, allow the admin role.
 */
function buildTicketOverwrites(guild, members, botUserId) {
  const overwrites = [
    { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
    {
      id: botUserId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageChannels,
        PermissionFlagsBits.EmbedLinks,
      ],
    },
  ];

  for (const m of members) {
    overwrites.push({
      id: m.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.EmbedLinks,
      ],
    });
  }

  if (ADMIN_ROLE_ID) {
    overwrites.push({
      id: ADMIN_ROLE_ID,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.EmbedLinks,
      ],
    });
  }

  return overwrites;
}

/**
 * Creates a ticket channel for one or more members (used by both the
 * self-service flow and the admin-picks-from-dropdown flow).
 */
async function createTicketForMembers(guild, members, botUser) {
  const primary = members[0];
  const safeName = `ticket-${primary.user.username}`.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 90);

  const overwrites = buildTicketOverwrites(guild, members, botUser.id);

  const channel = await guild.channels.create({
    name: safeName || `ticket-${primary.id}`,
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

  const mentionList = members.map((m) => `${m}`).join(' ');
  const embed = new EmbedBuilder()
    .setTitle('🎫 Support Ticket')
    .setDescription(
      `Hi ${mentionList} 👋 How can we help you?\n\n` +
      `This ticket closes automatically **24 hours** after it was opened, or you can close it early with the button below.`
    )
    .setColor(0x00c8f0);

  await channel.send({
    content: ADMIN_ROLE_ID ? `<@&${ADMIN_ROLE_ID}> — ticket opened for ${mentionList}` : mentionList,
    embeds: [embed],
    components: [closeRow],
  });

  const tickets = loadTickets();
  tickets[channel.id] = {
    userId: primary.id,
    memberIds: members.map((m) => m.id),
    channelId: channel.id,
    openedAt: Date.now(),
    closed: false,
  };
  saveTickets(tickets);

  return channel;
}

/**
 * Button click handler. Branches on WHO clicked:
 *   - Admin  → private dropdown of Member_Elite users to start a ticket with
 *   - Paid member → their own self-service ticket (existing behavior)
 *   - Anyone else → rejected
 */
async function handleOpenTicket(interaction) {
  const member = interaction.member;

  if (member.permissions.has(PermissionFlagsBits.Administrator)) {
    await interaction.deferReply({ ephemeral: true });
    return sendMemberSelectMenuEphemeral(interaction);
  }

  const isPaid = PAID_ROLE_IDS.some((id) => member.roles.cache.has(id));

  if (!isPaid) {
    return interaction.reply({
      content: '🚫 Support tickets are for paid members only.',
      ephemeral: true,
    });
  }

  const tickets = loadTickets();
  const existing = Object.values(tickets).find((t) => t.userId === member.id && !t.closed);
  if (existing) {
    const stillExists = await interaction.guild.channels.fetch(existing.channelId).catch(() => null);
    if (stillExists) {
      return interaction.reply({
        content: `You already have an open ticket: <#${existing.channelId}>`,
        ephemeral: true,
      });
    }
    // Channel was deleted manually — clear the stale record and let them open a new one
    tickets[existing.channelId].closed = true;
    saveTickets(tickets);
  }

  await interaction.deferReply({ ephemeral: true });

  const channel = await createTicketForMembers(interaction.guild, [member], interaction.client.user);

  await interaction.editReply({ content: `✅ Ticket opened: ${channel}` });
}

/** Shows the admin a private (ephemeral) dropdown of current Member_Elite users. */
async function sendMemberSelectMenuEphemeral(interaction) {
  const guild = interaction.guild;
  await guild.members.fetch();

  const roleId = process.env.ROLE_ELITE;
  if (!roleId) {
    return interaction.editReply('⚠️ `ROLE_ELITE` is not set in environment variables.');
  }

  const role = guild.roles.cache.get(roleId);
  if (!role) {
    return interaction.editReply('⚠️ Could not find the Member_Elite role — check `ROLE_ELITE`.');
  }

  const eligible = [...role.members.values()];
  if (eligible.length === 0) {
    return interaction.editReply('No members currently have the Member_Elite role.');
  }

  const options = eligible.slice(0, 25).map((m) => ({
    label: m.displayName.slice(0, 100),
    description: m.user.tag,
    value: m.id,
  }));

  const menu = new StringSelectMenuBuilder()
    .setCustomId('ticket_user_select')
    .setPlaceholder('Select a Member_Elite user')
    .addOptions(options);

  const row = new ActionRowBuilder().addComponents(menu);
  const note = eligible.length > 25 ? `\n(Showing first 25 of ${eligible.length}.)` : '';

  await interaction.editReply({
    content: `Select a Member_Elite user to open a ticket with:${note}`,
    components: [row],
  });
}

/** Handles the admin picking someone from the dropdown. */
async function handleMemberSelect(interaction) {
  await interaction.deferUpdate();
  const memberId = interaction.values[0];
  const member = await interaction.guild.members.fetch(memberId).catch(() => null);

  if (!member) {
    return interaction.followUp({ content: '⚠️ Could not find that member.', ephemeral: true });
  }

  try {
    const channel = await createTicketForMembers(interaction.guild, [member], interaction.client.user);
    await interaction.followUp({ content: `✅ Ticket created: ${channel}`, ephemeral: true });
  } catch (err) {
    console.error('Admin select ticket creation failed:', err.message);
    await interaction.followUp({ content: '⚠️ Failed to create ticket.', ephemeral: true });
  }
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
        await channel.send('⏰ This ticket has been open for 24 hours and is now closing automatically.');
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
