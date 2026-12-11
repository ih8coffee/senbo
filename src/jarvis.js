const fs = require('fs');
const path = require('path');
const { IMAGE_EXT } = require('./constants');
const logger = require('./logger');
const { handleMinecraftCommand } = require('./minecraft');
const { handleWatchCommand } = require('./watch');

const MEMES_DIR = path.join(__dirname, '..', 'jarvis_memes');
const TRIGGER_REGEX = /\bjarvis\b/i;

function getRandomMeme() {
  let files;
  try {
    files = fs.readdirSync(MEMES_DIR).filter((f) => IMAGE_EXT.test(f));
  } catch (err) {
    logger.error(`Could not read jarvis_memes folder (${MEMES_DIR}):`, err.message);
    return null;
  }
  if (files.length === 0) return null;

  const pick = files[Math.floor(Math.random() * files.length)];
  return path.join(MEMES_DIR, pick);
}

/**
 * Not tied to the upload channel — fires on "jarvis" anywhere the bot can see.
 */
async function handleJarvisTrigger(message) {
  if (message.author?.bot) return;
  if (!TRIGGER_REGEX.test(message.content)) return;

  // "jarvis, start the minecraft server" etc. take priority over the meme reply.
  if (await handleMinecraftCommand(message)) return;
  // "jarvis, play One Piece 926", "jarvis, pause", etc.
  if (await handleWatchCommand(message)) return;

  const memePath = getRandomMeme();
  if (!memePath) {
    logger.warn(`"jarvis" was triggered but no images were found in ${MEMES_DIR}`);
    return;
  }

  try {
    await message.reply({ files: [memePath] });
    logger.info(`Sent jarvis meme "${path.basename(memePath)}" to ${message.author.tag} in #${message.channel?.name ?? message.channelId}`);
  } catch (err) {
    logger.error('Failed to send jarvis meme:', err.message);
  }
}

module.exports = { handleJarvisTrigger };