const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, 'data');
const DB_PATH = path.join(DATA_DIR, 'bot.db');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Schema
db.exec(`
CREATE TABLE IF NOT EXISTS guild_settings (
  guild_id TEXT PRIMARY KEY,
  rpm REAL NOT NULL DEFAULT 0,
  verified_role_id TEXT,
  leaderboard_channel_id TEXT,
  video_mod_channel_id TEXT,
  progress_channel_id TEXT
);

CREATE TABLE IF NOT EXISTS verification_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  discord_user_id TEXT NOT NULL,
  tiktok_username TEXT NOT NULL,
  code TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','verified','expired','cancelled')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_verif_active
ON verification_sessions(guild_id, discord_user_id, tiktok_username, status)
WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS tiktok_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  tiktok_username TEXT NOT NULL,
  discord_user_id TEXT NOT NULL,
  verified_at INTEGER NOT NULL,
  last_checked_at INTEGER,
  UNIQUE(guild_id, tiktok_username)
);

CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  name TEXT NOT NULL,
  target_views INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_active_campaign
ON campaigns(guild_id)
WHERE completed_at IS NULL;

CREATE TABLE IF NOT EXISTS videos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  video_id TEXT NOT NULL,
  url TEXT NOT NULL,
  tiktok_username TEXT NOT NULL,
  discord_user_id TEXT NOT NULL,
  submitted_at INTEGER NOT NULL,
  first_view_count INTEGER NOT NULL DEFAULT 0,
  latest_view_count INTEGER NOT NULL DEFAULT 0,
  last_checked_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','rejected')),
  rejected_by TEXT,
  rejected_at INTEGER,
  moderation_message_id TEXT,
  UNIQUE(guild_id, video_id)
);

CREATE TABLE IF NOT EXISTS views_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id INTEGER NOT NULL,
  view_count INTEGER NOT NULL,
  checked_at INTEGER NOT NULL,
  FOREIGN KEY(video_id) REFERENCES videos(id) ON DELETE CASCADE
);
`);

// Guild settings
const getGuildSettingsStmt = db.prepare(`SELECT * FROM guild_settings WHERE guild_id = ?`);
const upsertGuildSettings = db.prepare(`
INSERT INTO guild_settings (guild_id, rpm, verified_role_id, leaderboard_channel_id, video_mod_channel_id, progress_channel_id)
VALUES (@guild_id, COALESCE(@rpm,0), @verified_role_id, @leaderboard_channel_id, @video_mod_channel_id, @progress_channel_id)
ON CONFLICT(guild_id) DO UPDATE SET
  rpm=COALESCE(@rpm, guild_settings.rpm),
  verified_role_id=COALESCE(@verified_role_id, guild_settings.verified_role_id),
  leaderboard_channel_id=COALESCE(@leaderboard_channel_id, guild_settings.leaderboard_channel_id),
  video_mod_channel_id=COALESCE(@video_mod_channel_id, guild_settings.video_mod_channel_id),
  progress_channel_id=COALESCE(@progress_channel_id, guild_settings.progress_channel_id)
`);
const setRPMStmt = db.prepare(`UPDATE guild_settings SET rpm = ? WHERE guild_id = ?`);

// Important: ensure row without requiring any "rpm" param
const ensureRowStmt = db.prepare(`INSERT OR IGNORE INTO guild_settings (guild_id, rpm) VALUES (?, 0)`);
const ensureGuildSettings = (guild_id) => ensureRowStmt.run(guild_id);

// Verification sessions
const createVerifSessionStmt = db.prepare(`
INSERT INTO verification_sessions (guild_id, discord_user_id, tiktok_username, code, status, created_at, expires_at)
VALUES (?, ?, ?, ?, 'pending', ?, ?)
`);
const getPendingVerifSessionById = db.prepare(`
SELECT * FROM verification_sessions WHERE id = ? AND status = 'pending'
`);
const markVerifSessionStatus = db.prepare(`
UPDATE verification_sessions SET status = ? WHERE id = ?
`);
const expireOldSessions = db.prepare(`
UPDATE verification_sessions SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?
`);

// Accounts
const getAccountStmt = db.prepare(`SELECT * FROM tiktok_accounts WHERE guild_id = ? AND tiktok_username = ?`);
const insertAccountStmt = db.prepare(`
INSERT INTO tiktok_accounts (guild_id, tiktok_username, discord_user_id, verified_at, last_checked_at)
VALUES (?, ?, ?, ?, NULL)
`);
const getUserAccountsStmt = db.prepare(`
SELECT * FROM tiktok_accounts WHERE guild_id = ? AND discord_user_id = ?
`);

// Campaigns
const getActiveCampaignStmt = db.prepare(`SELECT * FROM campaigns WHERE guild_id = ? AND completed_at IS NULL`);
const createCampaignStmt = db.prepare(`
INSERT INTO campaigns (guild_id, name, target_views, created_at, completed_at)
VALUES (?, ?, ?, ?, NULL)
`);
const completeCampaignStmt = db.prepare(`UPDATE campaigns SET completed_at = ? WHERE id = ?`);

// Videos
const getVideoByCompositeStmt = db.prepare(`SELECT * FROM videos WHERE guild_id = ? AND video_id = ?`);
const insertVideoStmt = db.prepare(`
INSERT INTO videos (guild_id, video_id, url, tiktok_username, discord_user_id, submitted_at, first_view_count, latest_view_count, last_checked_at, status, moderation_message_id)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'active', ?)
`);
const updateVideoCountsStmt = db.prepare(`
UPDATE videos SET latest_view_count = ?, last_checked_at = ? WHERE id = ?
`);
const setVideoRejectedStmt = db.prepare(`
UPDATE videos SET status='rejected', rejected_by=?, rejected_at=?, first_view_count=0, latest_view_count=0 WHERE id = ?
`);
const updateVideoModerationMessageStmt = db.prepare(`
UPDATE videos SET moderation_message_id = ? WHERE id = ?
`);
const listActiveVideosForWindowStmt = db.prepare(`
SELECT * FROM videos
WHERE guild_id = ?
  AND status = 'active'
  AND (? IS NULL OR submitted_at >= ?)
`);
const listActiveVideosForCampaignStmt = db.prepare(`
SELECT v.*
FROM videos v
JOIN campaigns c ON c.guild_id = v.guild_id AND c.completed_at IS NULL
WHERE v.guild_id = ?
  AND v.status = 'active'
  AND v.submitted_at >= c.created_at
`);

// Views history
const insertViewHistoryStmt = db.prepare(`
INSERT INTO views_history (video_id, view_count, checked_at) VALUES (?, ?, ?)
`);
const deleteViewHistoryForVideoStmt = db.prepare(`DELETE FROM views_history WHERE video_id = ?`);

// Stats and leaderboard
const userTotalsForCampaignStmt = db.prepare(`
SELECT v.discord_user_id AS user_id,
       COUNT(*) AS video_count,
       SUM(v.latest_view_count) AS total_views,
       SUM(CASE WHEN (v.latest_view_count - v.first_view_count) > 0 THEN (v.latest_view_count - v.first_view_count) ELSE 0 END) AS total_gained
FROM videos v
JOIN campaigns c ON c.guild_id = v.guild_id AND c.completed_at IS NULL
WHERE v.guild_id = ?
  AND v.status = 'active'
  AND v.submitted_at >= c.created_at
GROUP BY v.discord_user_id
ORDER BY total_views DESC
LIMIT ? OFFSET ?
`);
const userTotalsAllTimeStmt = db.prepare(`
SELECT v.discord_user_id AS user_id,
       COUNT(*) AS video_count,
       SUM(v.latest_view_count) AS total_views,
       SUM(CASE WHEN (v.latest_view_count - v.first_view_count) > 0 THEN (v.latest_view_count - v.first_view_count) ELSE 0 END) AS total_gained
FROM videos v
WHERE v.guild_id = ?
  AND v.status = 'active'
GROUP BY v.discord_user_id
ORDER BY total_views DESC
LIMIT ? OFFSET ?
`);
const userStatsForCampaignStmt = db.prepare(`
SELECT * FROM videos v
JOIN campaigns c ON c.guild_id = v.guild_id AND c.completed_at IS NULL
WHERE v.guild_id = ?
  AND v.discord_user_id = ?
  AND v.submitted_at >= c.created_at
ORDER BY v.submitted_at DESC
`);
const userStatsAllTimeStmt = db.prepare(`
SELECT * FROM videos
WHERE guild_id = ?
  AND discord_user_id = ?
ORDER BY submitted_at DESC
`);

function now() { return Date.now(); }

// Public API
module.exports = {
  // Guild settings
  ensureGuildSettings,
  getGuildSettings: (guild_id) => (ensureGuildSettings(guild_id), getGuildSettingsStmt.get(guild_id)),
  setRPM: (guild_id, rpm) => (ensureGuildSettings(guild_id), setRPMStmt.run(rpm, guild_id)),
  setVerifiedRoleId: (guild_id, role_id) => upsertGuildSettings.run({ guild_id, verified_role_id: role_id }),
  setLeaderboardChannelId: (guild_id, channel_id) => upsertGuildSettings.run({ guild_id, leaderboard_channel_id: channel_id }),
  setVideoModChannelId: (guild_id, channel_id) => upsertGuildSettings.run({ guild_id, video_mod_channel_id: channel_id }),
  setProgressChannelId: (guild_id, channel_id) => upsertGuildSettings.run({ guild_id, progress_channel_id: channel_id }),

  // Verification
  createVerificationSession: (guild_id, user_id, username, code, ttlMs) => {
    const created_at = now();
    const expires_at = created_at + ttlMs;
    expireOldSessions.run(now());
    const info = createVerifSessionStmt.run(guild_id, user_id, username, code, created_at, expires_at);
    return info.lastInsertRowid;
  },
  getPendingVerificationSessionById: (id) => {
    expireOldSessions.run(now());
    return getPendingVerifSessionById.get(id);
  },
  markVerificationSessionVerified: (id) => markVerifSessionStatus.run('verified', id),
  expireVerificationSession: (id) => markVerifSessionStatus.run('expired', id),
  cancelVerificationSession: (id) => markVerifSessionStatus.run('cancelled', id),

  // Accounts
  getAccount: (guild_id, username) => getAccountStmt.get(guild_id, username.toLowerCase()),
  insertAccount: (guild_id, username, discord_user_id) => {
    return insertAccountStmt.run(guild_id, username.toLowerCase(), discord_user_id, now());
  },
  getUserAccounts: (guild_id, discord_user_id) => getUserAccountsStmt.all(guild_id, discord_user_id),

  // Campaigns
  getActiveCampaign: (guild_id) => getActiveCampaignStmt.get(guild_id),
  createCampaign: (guild_id, name, target_views) => {
    const info = createCampaignStmt.run(guild_id, name, target_views, now());
    return info.lastInsertRowid;
  },
  completeCampaign: (campaign_id) => completeCampaignStmt.run(now(), campaign_id),

  // Videos
  getVideoByComposite: (guild_id, video_id) => getVideoByCompositeStmt.get(guild_id, video_id),
  insertVideo: (guild_id, video_id, url, username, discord_user_id, firstViews, moderation_message_id) => {
    const submitted_at = now();
    return insertVideoStmt.run(
      guild_id, video_id, url, username.toLowerCase(), discord_user_id, submitted_at,
      firstViews, firstViews, moderation_message_id || null
    );
  },
  updateVideoCounts: (video_row_id, latestViews) => updateVideoCountsStmt.run(latestViews, now(), video_row_id),
  setVideoRejected: (video_row_id, rejected_by) => setVideoRejectedStmt.run(rejected_by, now(), video_row_id),
  updateVideoModerationMessageId: (video_row_id, message_id) => updateVideoModerationMessageStmt.run(message_id, video_row_id),
  listActiveVideosForWindow: (guild_id, sinceMsNullable) => listActiveVideosForWindowStmt.all(guild_id, sinceMsNullable, sinceMsNullable),
  listActiveVideosForCampaign: (guild_id) => listActiveVideosForCampaignStmt.all(guild_id),

  // Views history
  insertViewHistory: (video_row_id, view_count) => insertViewHistoryStmt.run(video_row_id, view_count, now()),
  deleteViewsHistoryForVideo: (video_row_id) => deleteViewHistoryForVideoStmt.run(video_row_id),

  // Stats & leaderboard
  getLeaderboardForCampaign: (guild_id, page, pageSize) => userTotalsForCampaignStmt.all(guild_id, pageSize, (page-1)*pageSize),
  getLeaderboardAllTime: (guild_id, page, pageSize) => userTotalsAllTimeStmt.all(guild_id, pageSize, (page-1)*pageSize),
  getUserVideosForCampaign: (guild_id, discord_user_id) => userStatsForCampaignStmt.all(guild_id, discord_user_id),
  getUserVideosAllTime: (guild_id, discord_user_id) => userStatsAllTimeStmt.all(guild_id, discord_user_id),

  // Reset
  resetGuildExceptAccounts: (guild_id) => {
    const delViews = db.prepare(`
      DELETE FROM views_history WHERE video_id IN (SELECT id FROM videos WHERE guild_id = ?)
    `);
    const delVideos = db.prepare(`DELETE FROM videos WHERE guild_id = ?`);
    const delCampaigns = db.prepare(`DELETE FROM campaigns WHERE guild_id = ?`);
    const tx = db.transaction((gid) => {
      delViews.run(gid);
      delVideos.run(gid);
      delCampaigns.run(gid);
    });
    tx(guild_id);
  }
};
