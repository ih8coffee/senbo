// Built-in source: YouTube, via the existing ytResolve() in watch.js (yt-dlp).
// Note: "jarvis, play youtube|yt <query>" is sent by watch.js to the normal YouTube path (cmdPlay),
// so playlists, the queue, autoplay and retries keep working exactly as before. This resolve() is
// here for anything that wants a YouTube item through the registry.
module.exports = {
  name: 'youtube',
  commands: ['youtube', 'yt'],
  async resolve(query) {
    const { ytResolve } = require('../watch'); // loaded on use: watch.js loads this folder at startup
    const v = await ytResolve(query);
    if (!v) return null;
    return {
      title: v.title,
      url: v.video,
      audioUrl: v.audio || undefined,
      headers: v.headers,
      durationSec: v.duration || undefined,
      fps: v.fps || undefined,
      ids: { youtube: v.id },
    };
  },
};
