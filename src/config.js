const path = require('path');
require('dotenv').config();
// "jarvis, play ..." settings live in watch.env so .env (bot token etc.) stays untouched.
require('dotenv').config({ path: path.join(__dirname, '..', 'watch.env') });
 
const { DISCORD_TOKEN, IMGCHEST_API_KEY, UPLOAD_CHANNEL_ID, LOG_CHANNEL_ID } = process.env;
 
if (!DISCORD_TOKEN || !IMGCHEST_API_KEY || !UPLOAD_CHANNEL_ID) {
  console.error(
    'Missing required env vars. Check your .env file (DISCORD_TOKEN, IMGCHEST_API_KEY, UPLOAD_CHANNEL_ID).'
  );
  process.exit(1);
}
 
if (!LOG_CHANNEL_ID) {
  console.warn('LOG_CHANNEL_ID not set — logs will only go to the console, not to a Discord channel.');
}
 
// ---- Minecraft server control ("jarvis, start the minecraft server") ----
// Optional. Only enabled when MC_START_SCRIPT and MC_CHANNEL_IDS are both set.
const list = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);
const MC = {
  channelIds: list(process.env.MC_CHANNEL_IDS),
  allowedUserIds: list(process.env.MC_ALLOWED_USER_IDS), // empty = anyone in those channels
  serverDir: (process.env.MC_SERVER_DIR || '').trim(),
  startScript: (process.env.MC_START_SCRIPT || '').trim(),
  port: parseInt(process.env.MC_PORT || '25565', 10),
  readyDelaySeconds: parseInt(process.env.MC_READY_DELAY_SECONDS || '45', 10),
  javaAddress: (process.env.MC_JAVA_ADDRESS || '').trim(),
  bedrockAddress: (process.env.MC_BEDROCK_ADDRESS || '').trim(),
};
MC.enabled = Boolean(MC.startScript && MC.channelIds.length);

if (MC.startScript && !MC.channelIds.length) {
  console.warn('MC_START_SCRIPT is set but MC_CHANNEL_IDS is empty — Minecraft server commands are disabled.');
}
if (MC.enabled && (MC.startScript.includes('"') || MC.serverDir.includes('"'))) {
  console.error('MC_START_SCRIPT / MC_SERVER_DIR must not contain double quotes.');
  process.exit(1);
}
if (MC.enabled && !MC.serverDir) {
  MC.serverDir = path.dirname(MC.startScript);
}

// ---- Watching together ("jarvis, play <YouTube search or link>") ----
// Optional. Only enabled when STREAMER_CONTROL_SECRET is set (see watch.env).
const WATCH = {
  // Where the streamer runs: 127.0.0.1 = this machine; a LAN IP (e.g. the desktop) when it runs elsewhere.
  streamerHost: (process.env.STREAMER_CONTROL_HOST || '127.0.0.1').trim(),
  streamerPort: parseInt(process.env.STREAMER_CONTROL_PORT || '7700', 10),
  streamerSecret: (process.env.STREAMER_CONTROL_SECRET || '').trim(),
  allowedUserIds: list(process.env.WATCH_ALLOWED_USER_IDS), // empty = anyone
  autoplay: (process.env.WATCH_AUTOPLAY || 'true').trim().toLowerCase() !== 'false',
};
WATCH.enabled = Boolean(WATCH.streamerSecret);

module.exports = { DISCORD_TOKEN, IMGCHEST_API_KEY, UPLOAD_CHANNEL_ID, LOG_CHANNEL_ID, MC, WATCH };
 