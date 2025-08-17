require('dotenv').config();

// Global error handlers so the process doesn't die on unexpected errors
process.on('unhandledRejection', (err) => {
  console.error('[UNHANDLED_REJECTION]', err);
});
process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT_EXCEPTION]', err);
});

require('./discord_tiktok_handler');
