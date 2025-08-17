require('dotenv').config();
const { Client, GatewayIntentBits, PermissionFlagsBits, Partials, MessageFlags } = require('discord.js');
const cron = require('node-cron');
const tiktok = require('./tiktok_verification');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessageReactions
  ],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction]
});

// Helper to check admin
function isAdmin(member) {
  return member.permissions.has(PermissionFlagsBits.Administrator);
}

// Small helper to run commands safely with logging
async function runCmd(name, interaction, handler) {
  const user = `${interaction.user.tag} (${interaction.user.id})`;
  const guild = interaction.guild ? `${interaction.guild.name} (${interaction.guildId})` : 'DM';
  const started = Date.now();
  console.log(`[CMD] /${name} by ${user} in ${guild}`);
  try {
    await handler();
    console.log(`[CMD OK] /${name} in ${Date.now() - started}ms`);
  } catch (err) {
    console.error(`[CMD ERR] /${name} by ${user}`, err);
    try {
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply('Something went wrong. Please try again.');
      } else {
        await interaction.reply({ content: 'Something went wrong. Please try again.', flags: MessageFlags.Ephemeral });
      }
    } catch (_) {}
  }
}

// Register slash commands
client.once('ready', async () => {
  const commands = [
    {
      name: 'verify',
      description: 'Verify and link your TikTok account',
      options: [
        {
          name: 'account',
          description: 'TikTok username or profile URL',
          type: 3,
          required: true
        }
      ]
    },
    {
      name: 'submit',
      description: 'Submit a TikTok video (must belong to your verified account)',
      options: [
        {
          name: 'url',
          description: 'TikTok video URL',
          type: 3,
          required: true
        }
      ]
    },
    {
      name: 'stats',
      description: 'Show your stats (or another user if admin)',
      options: [
        {
          name: 'user',
          description: 'Optional: target user (admin only)',
          type: 6,
          required: false
        }
      ]
    },
    {
      name: 'leaderboard',
      description: 'Show top users by views (only in leaderboard channel)',
      options: [
        {
          name: 'page',
          description: 'Page number',
          type: 4,
          required: false
        }
      ]
    },
    {
      name: 'rpm',
      description: 'Get or set server RPM',
      options: [
        {
          type: 1,
          name: 'get',
          description: 'Show current RPM'
        },
        {
          type: 1,
          name: 'set',
          description: 'Set RPM (admin only)',
          options: [
            {
              name: 'value',
              description: 'RPM value',
              type: 10,
              required: true
            }
          ]
        }
      ]
    },
    {
      name: 'progress_bar',
      description: 'Manage campaign progress',
      options: [
        {
          type: 1,
          name: 'create',
          description: 'Create a new campaign and progress voice channel',
          options: [
            { name: 'name', description: 'Campaign name', type: 3, required: true },
            { name: 'target', description: 'Target views', type: 4, required: true }
          ]
        }
      ]
    },
    {
      name: 'reset',
      description: 'Reset campaign/videos (keep accounts) — admin only'
    }
  ];
  await client.application.commands.set(commands);
  console.log('✅ Commands registered');
});

// Route commands
client.on('interactionCreate', async interaction => {
  if (!interaction.isChatInputCommand()) return;
  const { commandName, member } = interaction;

  if (commandName === 'verify') {
    await runCmd('verify', interaction, () => tiktok.handleVerify(interaction));
  }
  else if (commandName === 'submit') {
    await runCmd('submit', interaction, () => tiktok.handleSubmit(interaction));
  }
  else if (commandName === 'stats') {
    await runCmd('stats', interaction, () => tiktok.handleStats(interaction));
  }
  else if (commandName === 'leaderboard') {
    await runCmd('leaderboard', interaction, () => tiktok.handleLeaderboard(interaction));
  }
  else if (commandName === 'rpm') {
    await runCmd('rpm', interaction, async () => {
      const sub = interaction.options.getSubcommand();
      if (sub === 'set' && !isAdmin(member)) {
        await interaction.reply({ content: '❌ Only administrators can use this subcommand.', flags: MessageFlags.Ephemeral });
        return;
      }
      await tiktok.handleRPM(interaction);
    });
  }
  else if (commandName === 'progress_bar') {
    await runCmd('progress_bar', interaction, async () => {
      if (!isAdmin(member)) {
        await interaction.reply({ content: '❌ Only administrators can use this command.', flags: MessageFlags.Ephemeral });
        return;
      }
      await tiktok.handleProgressBar(interaction);
    });
  }
  else if (commandName === 'reset') {
    await runCmd('reset', interaction, async () => {
      if (!isAdmin(member)) {
        await interaction.reply({ content: '❌ Only administrators can use this command.', flags: MessageFlags.Ephemeral });
        return;
      }
      await tiktok.handleReset(interaction);
    });
  }
});

// Schedules
cron.schedule('0 */6 * * *', async () => {
  try {
    await tiktok.cronJob({ hoursSince: 48 }); // last 48h videos
  } catch (e) {
    console.error('[cron 6h] error', e);
  }
});
cron.schedule('0 */10 * * *', async () => {
  try {
    await tiktok.cronJob({ hoursSince: Infinity }); // all videos
  } catch (e) {
    console.error('[cron 10h] error', e);
  }
});
cron.schedule('0 * * * *', async () => {
  try {
    await tiktok.hourlyProgressUpdate();
  } catch (e) {
    console.error('[cron 1h] error', e);
  }
});

tiktok.init(client);

client.login(process.env.DISCORD_TOKEN);
