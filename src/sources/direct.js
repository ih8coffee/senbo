// Built-in source: a direct video link or a file path.
//   "jarvis, play url https://example.com/video.mp4"
//   "jarvis, play file D:\Videos\clip.mkv"
// A file path is opened by the STREAMER, so it must exist on the machine the streamer runs on
// (the registry logs a warning when the streamer is on another machine).
const path = require('path');

const unquote = (s) => s.trim().replace(/^<(.+)>$/, '$1').replace(/^(["'])(.+)\1$/, '$2').trim();

module.exports = {
  name: 'direct',
  commands: ['url', 'file'],
  async resolve(query) {
    const q = unquote(query);
    if (/^https?:\/\//i.test(q)) {
      let u;
      try { u = new URL(q); } catch { throw new Error("that doesn't look like a valid link"); }
      const name = decodeURIComponent(path.posix.basename(u.pathname)) || u.hostname;
      return { title: name, url: u.href, ids: { url: u.href } };
    }
    if (/^([a-z]:[\\/]|\\\\|\/)/i.test(q)) {
      return { title: path.win32.basename(q), url: q, ids: { file: q } };
    }
    throw new Error('give me an http(s) link or a full file path (like D:\\Videos\\clip.mkv)');
  },
};
