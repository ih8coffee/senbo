const { IMAGE_EXT, URL_REGEX } = require('./constants');

function urlBasename(url) {
  try {
    const { pathname } = new URL(url);
    return decodeURIComponent(pathname.split('/').pop()) || 'image';
  } catch {
    return 'image';
  }
}

/**
 * Pulls every uploadable image/gif source out of a message:
 * - file attachments
 * - bare image links typed in the message content
 * - link embeds Discord has resolved (image embeds, and gifv embeds like Tenor)
 * Returns an array of { url, name, contentType }.
 */
function extractImageSources(message) {
  const sources = [];
  const seenUrls = new Set();

  const add = (url, name, contentType) => {
    if (!url || seenUrls.has(url)) return;
    seenUrls.add(url);
    sources.push({ url, name, contentType });
  };

  // 1. Attachments
  for (const att of message.attachments.values()) {
    const isImageType = att.contentType && att.contentType.startsWith('image/');
    const isImageExt = IMAGE_EXT.test(att.name || '');
    if (isImageType || isImageExt) {
      add(att.url, att.name, att.contentType);
    }
  }

  // 2. Embeds Discord has resolved for pasted links (images, and gifv like Tenor/Giphy)
  for (const embed of message.embeds) {
    if (embed.image?.url) {
      add(embed.image.url, urlBasename(embed.image.url), null);
    } else if (embed.video?.url && (embed.type === 'gifv' || IMAGE_EXT.test(embed.url || ''))) {
      add(embed.video.url, urlBasename(embed.video.url), null);
    } else if (embed.thumbnail?.url && embed.type === 'image') {
      add(embed.thumbnail.url, urlBasename(embed.thumbnail.url), null);
    }
  }

  // 3. Bare image links typed directly in the message (in case the embed hasn't loaded yet)
  const contentUrls = (message.content || '').match(URL_REGEX) || [];
  for (const url of contentUrls) {
    if (IMAGE_EXT.test(url)) {
      add(url, urlBasename(url), null);
    }
  }

  return sources;
}

module.exports = { extractImageSources, urlBasename };
