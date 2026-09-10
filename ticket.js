/**
 * ticket.js — MarketWave Support Ticket System
 *
 * Flow:
 *   1. Admin posts the "Talk to an Admin" button once (postTicketButton).
 *   2. Paid member clicks it → bot creates a private channel visible only
 *      to that member + your admin role, and pings admins there.
 *   3. Ticket auto-closes (channel deleted) 24 hours after it was opened,
 *      OR immediately if an admin/member clicks "Close Ticket".
 *
 * Requires: discord.js v14, Node fs (built-in). No extra npm installs.
 *
 * ENV VARS NEEDED (add to your existing .env):
 *   ADMIN_ROLE_ID       = the Discord role ID for your admins
 *   TICKET_CATEGORY_ID  = (optional) category to file ticket channels under
 *   ROLE_5K / ROLE_PLUS / ROLE_ELITE = already in your .env — reused here
 *     to decide who counts as "paid"
 */

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ChannelType,
  PermissionFlagsBits,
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
    if (!interaction.isButton()) return;

    try {
      if (interaction.customId === 'open_ticket') {
        await handleOpenTicket(interaction);
      } else if (interaction.customId.startsWith('close_ticket_')) {
        await handleCloseTicket(interaction);
      }
    } catch (err) {
      console.error('Ticket interaction failed:', err.message);
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply('⚠️ Something went wrong opening your ticket. Please try again or contact an admin directly.').catch(() => {});
      } else {
        await interaction.reply({ content: '⚠️ Something went wrong opening your ticket.', ephemeral: true }).catch(() => {});
      }
    }
  });

  // Optional: lets admins type `!setup-tickets` in any channel to post the button there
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

async function handleOpenTicket(interaction) {
  const member = interaction.member;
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

  const guild = interaction.guild;
  const safeName = `ticket-${member.user.username}`.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 90);

  const overwrites = [
    { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
    {
      id: member.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.EmbedLinks,
      ],
    },
    {
      id: interaction.client.user.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageChannels,
        PermissionFlagsBits.EmbedLinks,
      ],
    },
  ];
  if (ADMIN_ROLE_ID) {
    overwrites.push({
      id: ADMIN_ROLE_ID,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
      ],
    });
  }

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

  const embed = new EmbedBuilder()
    .setTitle('🎫 Support Ticket')
    .setDescription(
      `Hi ${member} 👋 How can we help you?\n\n` +
      `An admin will be with you shortly. This ticket closes automatically **24 hours** after it was opened, or you can close it early with the button below.`
    )
    .setColor(0x00c8f0);

  await channel.send({
    content: ADMIN_ROLE_ID ? `<@&${ADMIN_ROLE_ID}> — new ticket from ${member}` : `${member}`,
    embeds: [embed],
    components: [closeRow],
  });

  tickets[channel.id] = {
    userId: member.id,
    channelId: channel.id,
    openedAt: Date.now(),
    closed: false,
  };
  saveTickets(tickets);

  await interaction.editReply({ content: `✅ Ticket opened: ${channel}` });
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
