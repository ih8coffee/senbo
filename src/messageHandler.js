const { UPLOAD_CHANNEL_ID } = require('./config');
const { extractImageSources } = require('./imageSources');
const { uploadToImgChest } = require('./imgchest');
const logger = require('./logger');
const { titleFor, applyTitle } = require('./honorific');

// Tracks message IDs we've already replied to, so a message whose embed
// loads in multiple messageUpdate ticks doesn't get processed twice.
// Entries expire after 10 minutes so the set doesn't grow forever.
const processedMessages = new Set();
const PROCESSED_TTL_MS = 10 * 60 * 1000;

function markProcessed(id) {
  processedMessages.add(id);
  setTimeout(() => processedMessages.delete(id), PROCESSED_TTL_MS).unref();
}

/**
 * Whatever text is left in the message after stripping out any bare links
 * that were consumed as image sources. If someone attaches images and types
 * a character name alongside them (e.g. "caitlyn"), this pulls that name out.
 */
function extractCaption(message, sources) {
  let text = message.content || '';
  for (const src of sources) {
    text = text.split(src.url).join('');
  }
  return text.trim();
}

async function handleMessage(message) {
  if (processedMessages.has(message.id)) return;
  if (message.author?.bot) return;
  if (message.channelId !== UPLOAD_CHANNEL_ID) return;
  if ((message.content || '').includes('$')) return; // likely a command for another bot ($ai, $w, etc.) — leave it alone

  const sources = extractImageSources(message);
  if (sources.length === 0) return;

  markProcessed(message.id);

  try {
    const processingMsg = await message.reply('Uploading to imgchest...');

    const links = await Promise.all(
      sources.map((src) => uploadToImgChest(src, message))
    );

    const caption = extractCaption(message, sources);
    const reply = caption
      ? `$ai ${caption} $ ${links.join(' $ ')}`
      : ' $ ' + links.join(' $ ');

    await processingMsg.edit(reply);

    logger.info(
      `Uploaded ${links.length} image(s) from ${message.author.tag} in #${message.channel?.name ?? message.channelId}` +
        (caption ? ` (caption: "${caption}")` : '')
    );

    // Clean up the original upload now that it's safely hosted on imgchest.
    try {
      await message.delete();
    } catch (delErr) {
      logger.warn(`Could not delete original message ${message.id}:`, delErr.message);
    }
  } catch (err) {
    logger.error(`Error handling upload from ${message.author?.tag ?? 'unknown user'}:`, err);
    try {
      const title = await titleFor(message).catch(() => 'sir');
      await message.reply(applyTitle(`My apologies, sir, the upload failed: ${err.message}`, title));
    } catch (_) {}
  }
}

module.exports = { handleMessage };