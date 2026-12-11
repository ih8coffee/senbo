const sharp = require('sharp');
const { IMGCHEST_API_KEY } = require('./config');
const { downloadWithRetry } = require('./download');

/**
 * Downloads a single image source and uploads it to imgchest as its own post.
 * Returns the imgchest direct image (CDN) link.
 */
async function uploadToImgChest(source, message) {
  const form = new FormData();
  form.append('title', `Upload from ${message.author.username}`);
  form.append('privacy', 'hidden'); // 'public' | 'hidden' | 'secret' — unlisted by default

  let buffer = await downloadWithRetry(source.url, source.name);

  const isGif =
    source.contentType === 'image/gif' ||
    /\.gif(\?.*)?$/i.test(source.name || '') ||
    /\.gif(\?.*)?$/i.test(source.url || '');
  const isVideo =
    (source.contentType && source.contentType.startsWith('video/')) ||
    /\.(mp4|webm|mov)(\?.*)?$/i.test(source.url || '');

  let filename = source.name || 'image.png';
  let mimeType = source.contentType || 'image/png';

  if (isGif || isVideo) {
    // Keep GIFs/animated video sources as-is so animation is preserved.
    const ext = isVideo ? (filename.match(/\.(mp4|webm|mov)$/i)?.[0] || '.mp4') : '.gif';
    if (!filename.toLowerCase().endsWith(ext)) filename = filename.replace(/\.[^.]+$/, '') + ext;
    mimeType = isVideo ? 'video/mp4' : 'image/gif';
  } else {
    // Convert everything else to PNG.
    buffer = await sharp(buffer).png().toBuffer();
    filename = filename.replace(/\.[^.]+$/, '') + '.png';
    mimeType = 'image/png';
  }

  const blob = new Blob([buffer], { type: mimeType });
  form.append('images[]', blob, filename);

  const uploadRes = await fetch('https://api.imgchest.com/v1/post', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${IMGCHEST_API_KEY}`,
    },
    body: form,
  });

  const json = await uploadRes.json();

  if (!uploadRes.ok) {
    const msg = json?.message || JSON.stringify(json);
    throw new Error(`imgchest API error (${uploadRes.status}): ${msg}`);
  }

  const directLink = json?.data?.images?.[0]?.link;
  if (!directLink) {
    throw new Error('imgchest response did not include a direct image link.');
  }

  return directLink;
}

module.exports = { uploadToImgChest };
