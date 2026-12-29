const { ChannelType, PermissionFlagsBits, ActionRowBuilder, ButtonBuilder, ButtonStyle, Partials, MessageFlags } = require('discord.js');
const axios = require('axios');
const db = require('./tiktok_views_db');

const MAX_TIKTOK_REDIRECTS = 5;
const VERIFY_TTL_MS = 10 * 60 * 1000; // 10 minutes
const LEADERBOARD_PAGE_SIZE = 10;

const CONFIG = {
  VIEWS_CHANNEL_NAME: 'views', // kept for compatibility if needed
  LEADERBOARD_CHANNEL_NAME: 'leaderboard',
  VIDEO_MOD_CHANNEL_NAME: 'video',
  PROGRESS_VOICE_NAME: 'progress',
  RAPIDAPI_KEY: process.env.RAPIDAPI_KEY,
  RAPIDAPI_HOST: process.env.RAPIDAPI_HOST,
  RAPIDAPI_URL: process.env.RAPIDAPI_URL
};

let client;
function init(_client) {
  client = _client;

  // Reaction listener for moderation (:x:)
  client.on('messageReactionAdd', async (reaction, user) => {
    try {
      if (user.bot) return;
      if (reaction.partial) await reaction.fetch();
      const message = reaction.message;
      if (!message.guild) return;

      const guildId = message.guild.id;
      const settings = db.getGuildSettings(guildId);
      const modChannelId = settings.video_mod_channel_id;
      const isModChannel = modChannelId ? (message.channel.id === modChannelId) : (message.channel.name === CONFIG.VIDEO_MOD_CHANNEL_NAME);
      if (!isModChannel) return;

      // Check emoji is :x:
      const isX = (reaction.emoji.name === '❌') || (reaction.emoji.name === 'x');
      if (!isX) return;

      // Check permissions of the reactor
      const member = await message.guild.members.fetch(user.id).catch(() => null);
      if (!member) return;
      const canModerate = member.permissions.has(PermissionFlagsBits.Administrator) || member.permissions.has(PermissionFlagsBits.ManageMessages);
      if (!canModerate) return;

      // The moderation post content embeds the videoId; we also stored moderation_message_id in DB
      const videoRow = findVideoByModerationMessage(guildId, message.id);
      if (!videoRow) return;

      // Mark rejected, zero counts, delete history
      db.setVideoRejected(videoRow.id, user.id);
      db.deleteViewsHistoryForVideo(videoRow.id);

      // Edit message to show rejected
      await message.edit({ content: `${message.content}\nStatus: Rejected by <@${user.id}>` }).catch(() => {});
      // Optionally react to confirm
      await message.react('✅').catch(() => {});
    } catch (e) {
      console.error('[messageReactionAdd] error', e);
    }
  });

  // Button interactions for verification
  client.on('interactionCreate', async (interaction) => {
    if (!interaction.isButton()) return;
    if (!interaction.customId.startsWith('verify_tiktok:')) return;

    const parts = interaction.customId.split(':');
    const sessionId = Number(parts[1]);
    const session = db.getPendingVerificationSessionById(sessionId);
    if (!session) {
      await interaction.reply({ content: 'Verification session is not active or expired. Please run /verify again.', flags: MessageFlags.Ephemeral });
      return;
    }
    if (interaction.user.id !== session.discord_user_id) {
      await interaction.reply({ content: 'This verification session does not belong to you.', flags: MessageFlags.Ephemeral });
      return;
    }

    // Fetch profile and check bio for code
    const username = session.tiktok_username;
    const ok = await verifyTikTokBioHasCode(username, session.code);
    if (!ok) {
      await interaction.reply({ content: `Code not found in bio of @${username}. Make sure your bio contains: ${session.code} and try again before it expires.`, flags: MessageFlags.Ephemeral });
      return;
    }

    // Link account in DB with uniqueness: one TikTok account per Discord user in this guild
    const guildId = session.guild_id;
    const existing = db.getAccount(guildId, username);
    if (existing && existing.discord_user_id !== session.discord_user_id) {
      await interaction.reply({ content: `This TikTok account @${username} is already linked to another Discord user.`, flags: MessageFlags.Ephemeral });
      return;
    }
    if (!existing) {
      try {
        db.insertAccount(guildId, username, session.discord_user_id);
      } catch (e) {
        // Unique violation fallback
      }
    }
    db.markVerificationSessionVerified(sessionId);

    // Assign verified role
    const guild = interaction.guild;
    if (guild) {
      let settings = db.getGuildSettings(guildId);
      let role = settings.verified_role_id ? guild.roles.cache.get(settings.verified_role_id) : guild.roles.cache.find(r => r.name.toLowerCase() === 'verified');
      if (!role) {
        // Try create if possible
        if (guild.members.me.permissions.has(PermissionFlagsBits.ManageRoles)) {
          role = await guild.roles.create({ name: 'verified', color: 0x00ff99, reason: 'Verification role' }).catch(() => null);
          if (role) db.setVerifiedRoleId(guildId, role.id);
        }
      }
      const member = await guild.members.fetch(session.discord_user_id).catch(() => null);
      if (member && role) {
        await member.roles.add(role).catch(() => {});
      }
    }

    await interaction.reply({ content: `✅ Verified and linked TikTok account @${username}. You can now submit videos with /submit.`, flags: MessageFlags.Ephemeral });
  });
}

// Helpers
function delay(ms) { return new Promise(res => setTimeout(res, ms)); }

const TIKTOK_HOSTS = new Set(['tiktok.com', 'www.tiktok.com', 'm.tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com']);
function tiktokHostOk(url) {
  try { return TIKTOK_HOSTS.has(new URL(url).hostname.toLowerCase()); } catch { return false; }
}
async function resolveTikTokUrl(url, depth = 0) {
  if (depth > MAX_TIKTOK_REDIRECTS) return url;
  // Host must really be TikTok: the old unanchored regex made the bot
  // HEAD-request attacker hosts like evil.example/vm.tiktok.com/x (SSRF),
  // and followed redirect Locations to any host.
  if (tiktokHostOk(url) && /\/(t\/|video\/|@)/.test(new URL(url).pathname)) {
    try {
      let resp;
      try {
        resp = await axios.head(url, { maxRedirects: 0, validateStatus: s => s >= 300 && s < 400 });
      } catch (err) {
        if (err.response && err.response.status >= 300 && err.response.status < 400) resp = err.response;
        else throw err;
      }
      const loc = resp.headers?.location;
      if (loc && tiktokHostOk(new URL(loc, url).href)) return resolveTikTokUrl(new URL(loc, url).href, depth + 1);
      return url;
    } catch {
      return url;
    }
  }
  return url;
}

function extractVideoId(url) {
  if (!tiktokHostOk(url)) return null;
  const m = new URL(url).pathname.match(/\/video\/(\d+)/);
  return m ? m[1] : null;
}

function normalizeUsername(input) {
  if (!input) return null;
  let u = input.trim();
  // URLs like https://www.tiktok.com/@username or m.tiktok.com
  if (/^https?:\/\//i.test(u)) {
    if (!tiktokHostOk(u)) return null;
    const m = new URL(u).pathname.match(/^\/@([^/?#]+)/);
    if (!m) return null;
    u = decodeURIComponent(m[1]);
  }
  u = u.replace(/^@/, '').trim();
  return u.toLowerCase();
}

async function fetchTikTokVideoStats(videoId) {
  const url = `${CONFIG.RAPIDAPI_URL}/video/${videoId}`;
  const options = {
    method: 'GET',
    url,
    headers: {
      'x-rapidapi-key': CONFIG.RAPIDAPI_KEY,
      'x-rapidapi-host': CONFIG.RAPIDAPI_HOST
    }
  };
  try {
    const response = await axios.request(options);
    let videoResult = null;
    if (response.data && response.data.result) videoResult = response.data.result;
    else if (response.data && response.data.data && response.data.data.aweme_detail) videoResult = response.data.data.aweme_detail;

    if (!videoResult) return null;
    const stats = videoResult.statistics || {};
    const playCount = typeof stats.play_count === 'number' ? stats.play_count : (typeof stats.playCount === 'number' ? stats.playCount : 0);
    const author = videoResult.author?.unique_id || videoResult.author?.uniqueId || 'unknown';
    return {
      author: author?.toLowerCase?.() || 'unknown',
      playCount,
      canonicalUrl: `https://www.tiktok.com/@${author}/video/${videoId}`
    };
  } catch (e) {
    console.error('[fetchTikTokVideoStats] error', e?.response?.data || e.message);
    return null;
  }
}

async function fetchTikTokUserProfile(username) {
  const url = `${CONFIG.RAPIDAPI_URL}/user/${encodeURIComponent(username)}`;
  const options = {
    method: 'GET',
    url,
    headers: {
      'x-rapidapi-key': CONFIG.RAPIDAPI_KEY,
      'x-rapidapi-host': CONFIG.RAPIDAPI_HOST
    }
  };
  try {
    const response = await axios.request(options);
    const user = response.data?.data?.user || response.data?.user || response.data?.result?.user;
    if (!user) return null;
    const signature = user.signature || user.bio || '';
    const unique_id = user.unique_id || user.uniqueId || username;
    return { unique_id: unique_id.toLowerCase(), bio: signature || '' };
  } catch (e) {
    console.error('[fetchTikTokUserProfile] error', e?.response?.data || e.message);
    return null;
  }
}

async function verifyTikTokBioHasCode(username, code) {
  const prof = await fetchTikTokUserProfile(username);
  if (!prof) return false;
  return prof.bio?.includes(code);
}

function random4Digit() {
  return Math.floor(1000 + Math.random() * 9000).toString();
}

function findVideoByModerationMessage(guildId, messageId) {
  // Since better-sqlite3 is sync, simple query:
  const stmt = require('better-sqlite3')(require('path').join(__dirname, 'data', 'bot.db'));
  const row = stmt.prepare(`SELECT * FROM videos WHERE guild_id = ? AND moderation_message_id = ?`).get(guildId, messageId);
  stmt.close();
  return row || null;
}

// Slash command handlers

async function handleVerify(interaction) {
  const account = interaction.options.getString('account', true);
  const username = normalizeUsername(account);
  if (!username) {
    await interaction.reply({ content: 'Please provide a valid TikTok username or profile URL.', flags: MessageFlags.Ephemeral });
    return;
  }
  const guildId = interaction.guildId;
  db.ensureGuildSettings(guildId);

  // Check if already linked by another user
  const existing = db.getAccount(guildId, username);
  if (existing && existing.discord_user_id !== interaction.user.id) {
    await interaction.reply({ content: `@${username} is already linked to another Discord user.`, flags: MessageFlags.Ephemeral });
    return;
  }

  const code = random4Digit();
  const sessionId = db.createVerificationSession(guildId, interaction.user.id, username, code, VERIFY_TTL_MS);

  const instructions =
    `Verification for @${username}\n` +
    `1) Add this code to your TikTok bio: ${code}\n` +
    `2) Wait a few seconds for it to update\n` +
    `3) Click Verify below (expires in 10 minutes)`;

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`verify_tiktok:${sessionId}`)
      .setLabel('Verify')
      .setStyle(ButtonStyle.Success)
  );

  await interaction.reply({ content: instructions, components: [row], flags: MessageFlags.Ephemeral });
}

async function handleSubmit(interaction) {
  const guild = interaction.guild;
  const guildId = guild.id;
  db.ensureGuildSettings(guildId);

  // Check active campaign and completed
  const campaign = db.getActiveCampaign(guildId);
  if (!campaign) {
    await interaction.reply({ content: 'No active campaign. Ask an admin to create one with /progress_bar create.', flags: MessageFlags.Ephemeral });
    return;
  }
  // If completed, refuse
  if (campaign.completed_at) {
    await interaction.reply({ content: 'Current campaign is completed. Please wait for the next cycle.', flags: MessageFlags.Ephemeral });
    return;
  }

  const urlInput = interaction.options.getString('url', true);
  await interaction.deferReply({ ephemeral: true });
  const resolved = await resolveTikTokUrl(urlInput);
  const videoId = extractVideoId(resolved);
  if (!videoId) {
    await interaction.editReply({ content: 'Could not extract a TikTok video ID from that URL.' });
    return;
  }

  // Fetch video data to get author and initial views
  const videoData = await fetchTikTokVideoStats(videoId);
  if (!videoData) {
    await interaction.editReply({ content: 'Failed to fetch video details. Please try again later.' });
    return;
  }
  const author = videoData.author;

  // Ensure user owns this author (verified account)
  const accounts = db.getUserAccounts(guildId, interaction.user.id);
  const owns = accounts.some(a => a.tiktok_username.toLowerCase() === author);
  if (!owns) {
    await interaction.editReply({ content: `You have not verified @${author}. Verify it with /verify and then submit again.` });
    return;
  }

  // Check duplicate video
  const existingVideo = db.getVideoByComposite(guildId, videoId);
  if (existingVideo) {
    if (existingVideo.discord_user_id === interaction.user.id) {
      await interaction.editReply({ content: 'You already submitted this video.' });
    } else {
      await interaction.editReply({ content: 'This video was submitted by another user.' });
    }
    return;
  }

  // Insert video
  let insertInfo;
  try {
    insertInfo = db.insertVideo(guildId, videoId, videoData.canonicalUrl, author, interaction.user.id, videoData.playCount, null);
  } catch (e) {
    await interaction.editReply({ content: 'Failed to store video in database.' });
    return;
  }

  // Post to #video moderation channel
  const settings = db.getGuildSettings(guildId);
  const modChannel = settings.video_mod_channel_id
    ? guild.channels.cache.get(settings.video_mod_channel_id)
    : guild.channels.cache.find(ch => ch.type === ChannelType.GuildText && ch.name === CONFIG.VIDEO_MOD_CHANNEL_NAME);

  let modMsg;
  if (modChannel) {
    const content = `New submission: ${videoData.canonicalUrl}\nTikTok: @${author}\nDiscord: <@${interaction.user.id}>\nVideo ID: ${videoId}\nReact with :x: to reject.`;
    modMsg = await modChannel.send({ content }).catch(() => null);
  }

  if (modMsg) {
    db.updateVideoModerationMessageId(insertInfo.lastInsertRowid, modMsg.id);
  }

  await interaction.editReply({ content: `✅ Submitted! Tracked views will refresh automatically.` });
}

function fmtNum(n) { try { return Number(n).toLocaleString(); } catch { return `${n}`; } }

async function handleStats(interaction) {
  const guildId = interaction.guildId;
  const targetUser = interaction.options.getUser('user') || interaction.user;

  // If querying someone else's stats, require admin
  if (targetUser.id !== interaction.user.id) {
    const member = interaction.member;
    const isAdmin = member.permissions.has(PermissionFlagsBits.Administrator);
    if (!isAdmin) {
      await interaction.reply({ content: 'Only administrators can view other users’ stats.', flags: MessageFlags.Ephemeral });
      return;
    }
  }

  await interaction.deferReply({ ephemeral: false });

  const campaign = db.getActiveCampaign(guildId);
  const videos = campaign
    ? db.getUserVideosForCampaign(guildId, targetUser.id)
    : db.getUserVideosAllTime(guildId, targetUser.id);

  let totalViews = 0, totalGained = 0, totalActive = 0;
  for (const v of videos) {
    if (v.status === 'active') {
      totalViews += v.latest_view_count;
      totalGained += Math.max(0, v.latest_view_count - v.first_view_count);
      totalActive += 1;
    }
  }
  const rejected = videos.filter(v => v.status === 'rejected');
  const accounts = db.getUserAccounts(guildId, targetUser.id).map(a => a.tiktok_username);

  const lines = [
    `User: <@${targetUser.id}>`,
    `Accounts: ${accounts.map(a => '@'+a).join(', ') || 'none'}`,
    `Active videos: ${totalActive}`,
    `Total views: ${fmtNum(totalViews)}`,
    `Gained views: ${fmtNum(totalGained)}`
  ];

  if (videos.length) {
    lines.push('\nVideos:');
    for (const v of videos.slice(0, 15)) {
      const tag = v.status === 'rejected' ? '[REJECTED] ' : '';
      lines.push(`${tag}${v.url} — ${fmtNum(v.latest_view_count)} views`);
    }
    if (videos.length > 15) lines.push(`...and ${videos.length - 15} more`);
  }
  if (rejected.length) {
    lines.push(`\nRejected videos: ${rejected.length} (listed above with [REJECTED])`);
  }

  await interaction.editReply({ content: lines.join('\n') });
}

async function handleLeaderboard(interaction) {
  const guild = interaction.guild;
  const guildId = guild.id;
  const page = interaction.options.getInteger('page') || 1;
  const settings = db.getGuildSettings(guildId);

  // Enforce channel
  const allowed = settings.leaderboard_channel_id
    ? (interaction.channel.id === settings.leaderboard_channel_id)
    : (interaction.channel.name === CONFIG.LEADERBOARD_CHANNEL_NAME);
  if (!allowed) {
    await interaction.reply({ content: `Use this command in #${CONFIG.LEADERBOARD_CHANNEL_NAME} channel.`, flags: MessageFlags.Ephemeral });
    return;
  }

  await interaction.deferReply({ ephemeral: false });

  const campaign = db.getActiveCampaign(guildId);
  const rows = campaign
    ? db.getLeaderboardForCampaign(guildId, page, LEADERBOARD_PAGE_SIZE)
    : db.getLeaderboardAllTime(guildId, page, LEADERBOARD_PAGE_SIZE);

  const rpm = db.getGuildSettings(guildId).rpm || 0;
  const startRank = (page - 1) * LEADERBOARD_PAGE_SIZE + 1;

  if (!rows.length) {
    await interaction.editReply({ content: 'No entries yet.' });
    return;
  }

  const lines = rows.map((r, i) => {
    const earnings = ((r.total_views || 0) / 1_000_000) * rpm;
    return `${startRank + i}. <@${r.user_id}> — ${fmtNum(r.total_views || 0)} views — ${r.video_count} vids — $${earnings.toFixed(2)}`;
  });

  await interaction.editReply({ content: `Leaderboard (page ${page})\n` + lines.join('\n') });
}

async function handleRPM(interaction) {
  const sub = interaction.options.getSubcommand();
  const guildId = interaction.guildId;
  if (sub === 'set') {
    const value = interaction.options.getNumber('value', true);
    db.setRPM(guildId, value);
    await interaction.reply({ content: `RPM set to ${value}.`, flags: MessageFlags.Ephemeral });
  } else {
    const rpm = db.getGuildSettings(guildId).rpm || 0;
    await interaction.reply({ content: `Current RPM: ${rpm}` });
  }
}

async function handleProgressBar(interaction) {
  const sub = interaction.options.getSubcommand();
  if (sub !== 'create') {
    await interaction.reply({ content: 'Unsupported subcommand.', flags: MessageFlags.Ephemeral });
    return;
  }
  const guild = interaction.guild;
  const guildId = guild.id;
  const name = interaction.options.getString('name', true);
  const target = interaction.options.getInteger('target', true);

  // Create campaign (close any active by marking completed if exists)
  const active = db.getActiveCampaign(guildId);
  if (active) {
    await interaction.reply({ content: 'There is already an active campaign. Finish it or /reset before creating a new one.', flags: MessageFlags.Ephemeral });
    return;
  }
  db.createCampaign(guildId, name, target);

  // Ensure voice channel exists or create it
  let settings = db.getGuildSettings(guildId);
  let progressChannel = settings.progress_channel_id ? guild.channels.cache.get(settings.progress_channel_id) : null;
  if (!progressChannel) {
    if (!guild.members.me.permissions.has(PermissionFlagsBits.ManageChannels)) {
      await interaction.reply({ content: 'I need Manage Channels permission to create the progress voice channel.', flags: MessageFlags.Ephemeral });
      return;
    }
    progressChannel = await guild.channels.create({
      name: `${CONFIG.PROGRESS_VOICE_NAME}(0%/100)[rpm${(settings.rpm || 0)}$]`,
      type: ChannelType.GuildVoice,
      reason: 'Campaign progress channel'
    }).catch(() => null);
    if (!progressChannel) {
      await interaction.reply({ content: 'Failed to create progress channel.', flags: MessageFlags.Ephemeral });
      return;
    }
    db.setProgressChannelId(guildId, progressChannel.id);
  } else {
    // Update name to initial
    const rpm = (settings.rpm || 0);
    await progressChannel.setName(`${CONFIG.PROGRESS_VOICE_NAME}(0%/100)[rpm${rpm}$]`).catch(() => {});
  }

  await interaction.reply({ content: `Campaign "${name}" created with target ${fmtNum(target)} views. Progress channel ready.`, flags: 0 });
}

async function handleReset(interaction) {
  const guildId = interaction.guildId;
  db.resetGuildExceptAccounts(guildId);
  await interaction.reply({ content: 'Reset done. All campaign/videos cleared; accounts kept.', flags: MessageFlags.Ephemeral });
}

// Cron and updates

async function updateViewsForGuild(guild, windowHours) {
  const guildId = guild.id;
  const sinceMs = Number.isFinite(windowHours) ? (Date.now() - windowHours * 3600 * 1000) : null;
  const videos = db.listActiveVideosForWindow(guildId, sinceMs);
  for (const v of videos) {
    const videoId = v.video_id;
    const data = await fetchTikTokVideoStats(videoId);
    if (data) {
      db.updateVideoCounts(v.id, data.playCount);
      db.insertViewHistory(v.id, data.playCount);
      await delay(2000);
    }
  }
}

async function updateProgressForGuild(guild) {
  const guildId = guild.id;
  const settings = db.getGuildSettings(guildId);
  const campaign = db.getActiveCampaign(guildId);
  if (!campaign) return;

  // Sum views for videos submitted during campaign and active
  const videos = db.listActiveVideosForCampaign(guildId);
  const totalViews = videos.reduce((acc, v) => acc + (v.latest_view_count || 0), 0);
  const percent = Math.max(0, Math.min(100, Math.floor((totalViews / campaign.target_views) * 100)));

  // Update voice channel name
  const chId = settings.progress_channel_id;
  if (chId) {
    const ch = guild.channels.cache.get(chId);
    if (ch) {
      const rpm = settings.rpm || 0;
      const base = percent >= 100 ? `${CONFIG.PROGRESS_VOICE_NAME}(completed)` : `${CONFIG.PROGRESS_VOICE_NAME}(${percent}%/100)`;
      await ch.setName(`${base}[rpm${rpm}$]`).catch(() => {});
    }
  }

  // Mark completed if reached
  if (percent >= 100) {
    db.completeCampaign(campaign.id);
  }
}

async function cronJob({ hoursSince }) {
  // Update all guilds the bot is in
  for (const [guildId, guild] of client.guilds.cache) {
    await updateViewsForGuild(guild, Number.isFinite(hoursSince) ? hoursSince : null);
  }
}

async function hourlyProgressUpdate() {
  for (const [guildId, guild] of client.guilds.cache) {
    await updateProgressForGuild(guild);
  }
}

// Exported API for router
module.exports = {
  init,
  handleVerify,
  handleSubmit,
  handleStats,
  handleLeaderboard,
  handleRPM,
  handleProgressBar,
  handleReset,
  cronJob,
  hourlyProgressUpdate
};
