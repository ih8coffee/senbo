// "jarvis, play <YouTube search or link>" and friends.
// Finds the video with yt-dlp and tells the streamer (streamer/index.js) to Go Live with it
// in the voice channel of whoever asked. YouTube only: Jellyfin is for personal use.
//
// Media playback: "jarvis, play anime|movie|tv <title>" resolves via src/mediaSources.js
// (Anivexa / Miruro / VidSrc) and feeds the same streamer /play endpoint.
const { execFile } = require('child_process');
const path = require('path');
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { WATCH } = require('./config');
const logger = require('./logger');
const { titleFor, applyTitle } = require('./honorific');
const history = require('./history');
const { searchImdb, searchAnilist } = require('./mediaSearch');

// NEW: media source resolver. Optional — if missing, media commands reply politely.
let mediaSources = null;
try {
  mediaSources = require('./mediaSources');
} catch (err) {
  logger.warn('mediaSources not available — "play anime/movie/tv" disabled:', err.message);
}

// Source plugins (src/sources/*.js): "jarvis, play <command> <query>" for any command word a plugin claims.
let sources = null;
try {
  sources = require('./sources');
} catch (err) {
  logger.warn('Media source plugins not loaded:', err.message);
}

const PREFIX = String.raw`^\s*(?:hey\s+)?jarvis[\s,:!.-]*(?:please\s+)?(?:can\s+you\s+)?`;
const END = String.raw`[\s.!?]*$`;
const re = (body) => new RegExp(PREFIX + body + END, 'i');

const HISTORY_RE = re(String.raw`(?:(?:show\s+(?:me\s+)?)?(?:the\s+)?(?:watch\s+)?history|what\s+(?:have|did)\s+we\s+watch(?:ed)?(?:\s+lately|\s+recently)?)(?:\s+(?:for|of)\s+(.+?))?`);
const SEARCH_RE = re(String.raw`(?:search|look\s+up|find)(?:\s+(youtube|yt|imdb|anilist|anime))?(?:\s+for)?\s+(.+?)`);
const REMOTE_RE = re(String.raw`(?:show\s+(?:me\s+)?(?:the\s+)?)?(?:remote|controls)`);
const SHOW_QUEUE_RE = re(String.raw`(?:(?:show\s+(?:me\s+)?)?(?:the\s+)?queue|what(?:'s|\s+is)\s+(?:up\s+)?next)`);
const CLEAR_QUEUE_RE = re(String.raw`(?:clear|empty)\s+(?:the\s+)?queue`);
const QUEUE_RE = re(String.raw`(?:queue(?:\s+up)?|add)\s+(.+?)(?:\s+to\s+the\s+queue)?`);
const PREV_RE = re(String.raw`(?:previous(?:\s+(?:video|one))?|go\s+back(?:\s+a\s+video)?|play\s+the\s+(?:previous|last)\s+(?:one|video))`);
const NEXT_RE = re(String.raw`(?:next(?:\s+(?:video|one))?|skip(?:\s+(?:this|it|this\s+one|this\s+video))?|play\s+the\s+next\s+(?:one|video))`);
const SEEK_TO_RE = re(String.raw`(?:skip|jump|go|seek)\s+to\s+(\d{1,2}:\d{2}(?::\d{2})?|\d+\s*(?:m|min|mins|minutes?))`);
const SEEK_BY_RE = re(String.raw`(?:skip\s+|go\s+|jump\s+)?(forward|ahead|back|backwards|rewind)\s+(\d+)\s*(s|secs?|seconds?|m|mins?|minutes?)?`);
const PAUSE_RE = re(String.raw`pause(?:\s+(?:the\s+)?(?:stream|video))?`);
const RESUME_RE = re(String.raw`(?:resume|unpause|continue)(?:\s+(?:the\s+)?(?:stream|video))?`);
const STOP_RE = re(String.raw`(?:stop|end)(?:\s+(?:the\s+)?(?:stream|streaming|video|watching|playback))?`);
const NOW_RE = re(String.raw`(?:what(?:'s|\s+is)\s+(?:playing|on)|what\s+are\s+we\s+watching|now\s+playing)`);
const PROFILE_RE = re(String.raw`(?:use\s+|switch\s+to\s+)?(?:profile|encoder|mode)\s+(a|b)`);
const WHICH_PROFILE_RE = re(String.raw`(?:which|what)\s+(?:profile|encoder|mode)(?:\s+is\s+(?:it|on|this))?`);
// NEW: media play — "play anime X", "play movie Y", "play tv Z".
// Must be checked BEFORE PLAY_RE, otherwise the generic rule catches it and tries YouTube.
const MEDIA_PLAY_RE = re(String.raw`(?:play|put\s+on|stream|watch)\s+(anime|movie|tv)\s+(.+?)`);
// "jarvis, put on some random shit", "play something random", "surprise me", "random video about cats"
const RANDOM_RE = re(String.raw`(?:surprise\s+(?:me|us)|(?:(?:play|put\s+on|stream|show\s+(?:me|us))\s+)?(?:me\s+|us\s+)?(?:some(?:thing)?\s+|a\s+)?random(?:\s+(?:shit|stuff|crap|video|vid|thing|something))?)(?:\s+(?:about|on|with)\s+(.+?))?`);
const AUTOPLAY_RE = re(String.raw`(?:turn\s+)?(?:autoplay\s+(on|off)|(on|off)\s+autoplay)`);
const PLAY_RE = re(String.raw`(?:play|put\s+on|stream|watch)\s+(.+?)`);
// "play <word> <query>": only used when <word> is a command claimed by a source plugin.
const SOURCE_PLAY_RE = re(String.raw`(?:play|put\s+on|stream|watch)\s+(\S+)\s+(.+?)`);

// Remembered between commands.
let current = null; // { video, itemId?, textChannel, guildId, channelId, by, entry, remoteMsg, ticks, retried }
let watcher = null;
let queue = []; // [{ target, title, by }]
let played = []; // earlier videos this session, for "previous"

// ---------- helpers ----------

const pad = (n) => String(n ?? 0).padStart(2, '0');
const allowed = (userId) => !WATCH.allowedUserIds.length || WATCH.allowedUserIds.includes(userId);
const who = (user, member) => ({ id: user.id, name: member?.displayName || user.globalName || user.username });

function fmtTime(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function parseTime(text) {
  const t = text.trim().toLowerCase();
  if (t.includes(':')) return t.split(':').map(Number).reduce((acc, n) => acc * 60 + n, 0);
  return parseInt(t, 10) * 60; // "45m" / "45 minutes"
}

// ---------- YouTube (yt-dlp) ----------

const YTDLP = path.join(__dirname, '..', 'streamer', 'bin', 'yt-dlp.exe');
// 720p H.264 + AAC when YouTube has it (the streamer re-encodes to 720p anyway).
const FORMAT = 'bv*[height<=720][vcodec^=avc1]+ba[acodec^=mp4a]/bv*[height<=720]+ba/b[height<=720]/b';
const isUrl = (s) => /^https?:\/\//i.test(s.trim());
const watchUrl = (id) => `https://www.youtube.com/watch?v=${id}`;

function ytdlp(args, timeout = 60000) {
  return new Promise((resolve, reject) => {
    execFile(YTDLP, ['--no-warnings', '--js-runtimes', 'node', ...args], { maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || err.message).split('\n').find((l) => /ERROR/.test(l))?.replace(/^.*ERROR:\s*/, '') || 'YouTube lookup failed'));
      resolve(stdout);
    });
  });
}

/** A link or search words → playable stream URLs + details. */
async function ytResolve(target) {
  const t = isUrl(target) ? target.trim() : `ytsearch1:${target.trim()}`;
  let j = JSON.parse(await ytdlp(['--no-playlist', '-f', FORMAT, '-J', t]));
  if (j._type === 'playlist') j = j.entries?.[0];
  if (!j) return null;
  const formats = j.requested_formats || [j];
  const video = formats.find((f) => f.vcodec && f.vcodec !== 'none') || formats[0];
  const audio = formats.length > 1 ? formats.find((f) => f !== video && f.acodec && f.acodec !== 'none') : null;
  return {
    id: j.id, title: j.title, channel: j.channel || j.uploader || '', duration: j.duration || null,
    thumb: j.thumbnail || null, url: j.webpage_url || watchUrl(j.id), isLive: Boolean(j.is_live),
    video: video.url, audio: audio?.url || null, headers: video.http_headers || {}, fps: video.fps || null,
  };
}

// YouTube changes often and old yt-dlp versions stop working: update it shortly after start and daily.
function updateYtdlp() {
  execFile(YTDLP, ['-U'], { windowsHide: true, timeout: 120000 }, (err, stdout) => {
    const line = (stdout || '').split('\n').map((l) => l.trim()).filter(Boolean).pop();
    if (err) logger.warn('yt-dlp update check failed:', err.message);
    else if (/Updated yt-dlp to/i.test(stdout)) logger.info(`yt-dlp: ${line}`);
  });
}
setTimeout(updateYtdlp, 60 * 1000).unref();
setInterval(updateYtdlp, 24 * 60 * 60 * 1000).unref();

async function ytSearch(query, n = 5) {
  const j = JSON.parse(await ytdlp(['--flat-playlist', '-J', `ytsearch${n}:${query}`]));
  return (j.entries || []).map((e) => ({ id: e.id, title: e.title, duration: e.duration, channel: e.channel || e.uploader || '' }));
}

/** Playlist link (list=… without a specific video) → its videos. */
async function ytPlaylist(url, max = 100) {
  const j = JSON.parse(await ytdlp(['--flat-playlist', '--playlist-end', String(max), '-J', url]));
  return { title: j.title, items: (j.entries || []).filter((e) => e.id).map((e) => ({ target: watchUrl(e.id), title: e.title })) };
}
const isPlaylistLink = (s) => isUrl(s) && /[?&]list=/.test(s) && !/[?&]v=|youtu\.be\//.test(s);

// ---------- streamer control ----------

async function ctl(p, body) {
  let res;
  try {
    res = await fetch(`http://${WATCH.streamerHost}:${WATCH.streamerPort}${p}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', 'x-streamer-secret': WATCH.streamerSecret },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(45000),
    });
  } catch (err) {
    if (err?.name === 'TimeoutError') throw new Error('the streaming account took too long to respond');
    throw new Error('STREAMER_DOWN');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `streamer answered ${res.status}`);
  return data;
}

/** Plays a video (link or search words) in ctx's voice channel. Resolves to the video details. */
async function startPlayback(target, ctx, start = 0) {
  const v = await ytResolve(target);
  if (!v) throw Object.assign(new Error('NOTHING_FOUND'), { nothing: true });
  if (v.isLive) start = 0;
  await ctl('/play', {
    guildId: ctx.guildId,
    channelId: ctx.channelId,
    start,
    item: {
      id: `yt:${v.id}`,
      path: v.video,
      audioPath: v.audio,
      headers: Object.entries(v.headers).map(([k, val]) => `${k}: ${val}`).join('\r\n') || undefined,
      title: v.title,
      durationSeconds: v.duration,
      fps: v.fps,
    },
  });

  const prev = current;
  if (prev?.entry && !prev.entry.endedAt) history.update(prev.entry, { ended: true });
  if (prev && prev.video.id !== v.id && !ctx.goingBack) played.push({ target: prev.video.url, title: prev.video.title });
  if (played.length > 50) played.shift();

  current = {
    video: v, textChannel: ctx.textChannel, guildId: ctx.guildId, channelId: ctx.channelId,
    by: ctx.by || prev?.by || null, remoteMsg: prev?.remoteMsg || null, ticks: 0, retried: false, entry: null,
  };
  current.entry = history.begin({
    title: v.title, kind: 'youtube', series: v.channel, url: v.url, ids: { youtube: v.id },
    by: current.by, guildId: ctx.guildId, durationSec: v.duration, startSec: start,
  });
  startWatcher();
  postRemote({ fresh: true });
  return v;
}

// NEW: media item playback (Anivexa / Miruro / VidSrc). Item comes from mediaSources.js
// and already has the { id, title, path, headers?, subtitle?, durationSeconds? } shape the
// streamer expects. We set retried:true so the watcher skips the YouTube-specific retry path.
// The streamer may run on another machine and can't read our temp files: send subtitles inline.
function withInlineSubtitle(item) {
  const p = item?.subtitle?.path;
  if (!p) return item;
  try {
    const data = require('fs').readFileSync(p).toString('base64');
    return { ...item, subtitle: { data, ext: require('path').extname(p) || '.ass' } };
  } catch (err) {
    logger.warn(`Could not read subtitle file ${p}: ${err.message}`);
    return item;
  }
}

async function startMediaPlayback(item, ctx, start = 0, meta = {}) {
  await ctl('/play', {
    guildId: ctx.guildId,
    channelId: ctx.channelId,
    start,
    item: withInlineSubtitle(item),
  });

  const prev = current;
  if (prev?.entry && !prev.entry.endedAt) history.update(prev.entry, { ended: true });

  current = {
    itemId: item.id,
    video: {
      id: item.id,
      title: item.title,
      url: null,
      channel: '',
      duration: item.durationSeconds || null,
      isLive: false,
      thumb: null,
    },
    textChannel: ctx.textChannel,
    guildId: ctx.guildId,
    channelId: ctx.channelId,
    by: ctx.by || prev?.by || null,
    remoteMsg: prev?.remoteMsg || null,
    ticks: 0,
    retried: true, // media items can't be re-resolved from an expiring m3u8 URL
    entry: null,
  };
  try {
    current.entry = history.begin({
      title: item.title, kind: 'media', series: '', url: '', ids: meta.ids || { media: item.id },
      season: meta.season ?? null, episode: meta.episode ?? null,
      by: current.by, guildId: ctx.guildId, durationSec: item.durationSeconds || null, startSec: start,
    });
  } catch (err) {
    logger.warn('history.begin failed for media item:', err.message);
  }
  startWatcher();
  postRemote({ fresh: true });
  return item;
}

// ---------- autoplay (related videos when the queue runs out) ----------

let autoRelated = WATCH.autoplay;
const autoSeen = []; // YouTube ids autoplay already picked, so it doesn't loop

/** Plays something related to `video`. Resolves to the new video, or null. */
async function playRelated(video) {
  if (!video?.id || video.isLive) return null;
  const idOf = (t) => (t.match(/[?&]v=([\w-]{11})/) || [])[1];
  const recent = new Set([video.id, ...autoSeen, ...played.map((p) => idOf(p.target)).filter(Boolean)]);

  // 1) YouTube's Mix for the video (closest to YouTube's own autoplay). Often comes back empty.
  let pickId = null;
  try {
    const mix = await ytPlaylist(`https://www.youtube.com/watch?v=${video.id}&list=RD${video.id}`, 25);
    logger.info(`Autoplay mix for "${video.title}": ${mix.items.length} videos`);
    pickId = mix.items.map((i) => idOf(i.target)).find((id) => id && !recent.has(id)) || null;
  } catch (err) {
    logger.warn('Autoplay mix lookup failed:', err.message);
  }

  // 2) Fallback: search on the title's main words and pick one of the top results at random.
  if (!pickId) {
    const words = String(video.title || '').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 2).slice(0, 6).join(' ');
    const query = words || video.channel || '';
    if (!query) return null;
    const results = await ytSearch(query, 15);
    const pool = results.filter((r) => r.id && !recent.has(r.id) && r.duration >= 30 && r.duration <= 3600);
    logger.info(`Autoplay search "${query}": ${pool.length} candidates`);
    if (!pool.length) return null;
    pickId = pool[Math.floor(Math.random() * Math.min(pool.length, 8))].id;
  }

  const v = await startPlayback(watchUrl(pickId), { ...current });
  autoSeen.push(v.id);
  if (autoSeen.length > 100) autoSeen.shift();
  return v;
}

/** Next in the queue (1) or the previous video (-1). Resolves to the video, or null if there isn't one. */
async function advance(step) {
  if (!current) return null;
  if (step > 0) {
    const n = queue.shift();
    return n ? startPlayback(n.target, { ...current, by: n.by || current.by }) : null;
  }
  const p = played.pop();
  return p ? startPlayback(p.target, { ...current, goingBack: true }) : null;
}

// Watches for a video finishing (next in the queue starts on its own) or failing.
function startWatcher() {
  if (watcher) return;
  watcher = setInterval(async () => {
    let status;
    try {
      status = await ctl('/status');
    } catch {
      return;
    }
    if (!current) return stopWatcher();
    // CHANGED: media items report their own item.id; YouTube items use the "yt:<id>" prefix.
    const mine = status.itemId === (current.itemId ?? `yt:${current.video.id}`);
    if (current.entry && mine && Number.isFinite(status.position)) history.update(current.entry, { positionSec: status.position });
    if (['playing', 'paused'].includes(status.state) && ++current.ticks % 3 === 0) postRemote({ status });

    if (status.state === 'ended' && mine) {
      const finished = current.video;
      if (current.entry) history.update(current.entry, { finished: true, positionSec: finished.duration || status.position });
      let up = null;
      try {
        up = WATCH.autoplay ? await advance(1) : null;
      } catch (err) {
        logger.error('Autoplay failed:', err);
      }
      if (up) return current.textChannel?.send(`Up next: **${up.title}**.`).catch(() => {});
      // Queue is empty: keep going with something related (YouTube only; scraped items have no "related").
      if (autoRelated && !current.itemId) {
        try {
          const rel = await playRelated(finished);
          if (rel) return current.textChannel?.send(`Autoplay: **${rel.title}**${rel.channel ? ` (${rel.channel})` : ''}. Say "jarvis, autoplay off" to stop.`).catch(() => {});
        } catch (err) {
          logger.warn('Related autoplay failed:', err.message);
        }
      }
      current.textChannel?.send(`That's the end of **${finished.title}**.`).catch(() => {});
      await closeRemote('Finished');
      current = null;
      return stopWatcher();
    }
    if (status.state === 'error') {
      // YouTube links expire after a few hours (a long pause, say): fetch fresh ones once and carry on.
      // CHANGED: skip this for media items — their URL is an m3u8 with a CoorenLabs session baked in.
      if (!current.retried && !current.itemId) {
        const at = Math.max(0, (status.position || current.entry?.positionSec || 0) - 3);
        const ctx = { ...current, goingBack: true };
        const wasRetried = true;
        try {
          await startPlayback(current.video.url, ctx, at);
          current.retried = wasRetried;
          return;
        } catch (err) {
          logger.warn('Retry after stream error failed:', err.message);
        }
      }
      current.textChannel?.send(`The stream ran into trouble, I'm afraid: \`${(status.error || 'unknown error').slice(0, 300)}\``).catch(() => {});
      if (current.entry) history.update(current.entry, { ended: true });
      await closeRemote('Stream error');
      current = null;
      return stopWatcher();
    }
    if (status.state === 'idle') {
      if (current.entry) history.update(current.entry, { ended: true });
      await closeRemote('Stopped');
      current = null;
      stopWatcher();
    }
  }, 10000);
  watcher.unref?.();
}

function stopWatcher() {
  if (watcher) clearInterval(watcher);
  watcher = null;
}

async function stopAll() {
  await ctl('/stop', {});
  if (current) {
    if (current.entry) history.update(current.entry, { ended: true });
    await closeRemote('Stopped');
  }
  current = null;
  queue = [];
  stopWatcher();
}

// ---------- remote control message (buttons) ----------

function progressBar(pos, total, width = 16) {
  if (!total) return '';
  const filled = Math.min(width - 1, Math.round((pos / total) * (width - 1)));
  return '▬'.repeat(filled) + '🔘' + '▬'.repeat(width - 1 - filled);
}

const btn = (id, label, style = ButtonStyle.Secondary, disabled = false) =>
  new ButtonBuilder().setCustomId(`jr:${id}`).setLabel(label).setStyle(style).setDisabled(disabled);

function remoteView(status) {
  const v = current.video;
  const paused = status?.state === 'paused';
  const pos = status?.position ?? current.entry?.positionSec ?? 0;
  const total = status?.duration || v.duration || 0;
  const upNext = queue[0] ? `**Up next:** ${queue[0].title}${queue.length > 1 ? ` (+${queue.length - 1} more)` : ''}` : null;

  const embed = new EmbedBuilder()
    .setColor(paused ? 0xffb547 : 0xff0033)
    .setAuthor({ name: paused ? '⏸  Paused' : v.isLive ? '🔴  Live' : '▶  Now showing' })
    .setTitle(v.title.slice(0, 256));
  if (v.url) embed.setURL(v.url);
  embed
    .setDescription(
      [
        v.channel || null,
        total ? `${progressBar(pos, total)}\n\`${fmtTime(pos)} / ${fmtTime(total)}\`` : `\`${fmtTime(pos)}\``,
        upNext,
      ].filter(Boolean).join('\n\n')
    )
    .setFooter({ text: [current.by?.name ? `Requested by ${current.by.name}` : null, status?.profile ? `profile ${status.profile}` : null, 'updates every 30 s'].filter(Boolean).join(' · ') });
  if (v.thumb) embed.setThumbnail(v.thumb);

  const rows = [
    new ActionRowBuilder().addComponents(
      btn('prev', '⏮', ButtonStyle.Secondary, !played.length),
      btn('back10', '−10s', ButtonStyle.Secondary, v.isLive),
      btn('toggle', paused ? '▶ Resume' : '⏸ Pause', ButtonStyle.Primary),
      btn('fwd30', '+30s', ButtonStyle.Secondary, v.isLive),
      btn('next', '⏭', ButtonStyle.Secondary, !queue.length),
    ),
    new ActionRowBuilder().addComponents(
      btn('back300', '−5m', ButtonStyle.Secondary, v.isLive),
      btn('stop', '⏹ Stop', ButtonStyle.Danger),
      btn('fwd300', '+5m', ButtonStyle.Secondary, v.isLive),
      btn('refresh', '↻'),
    ),
  ];
  return { embeds: [embed], components: rows };
}

let remoteBusy = Promise.resolve();

/** Posts (fresh: new message at the bottom) or updates the remote. */
function postRemote({ fresh = false, status = null } = {}) {
  remoteBusy = remoteBusy.then(async () => {
    if (!current?.textChannel) return;
    const st = status || (await ctl('/status').catch(() => null));
    if (fresh || !current.remoteMsg) {
      const old = current.remoteMsg;
      current.remoteMsg = null;
      if (old) await old.delete().catch(() => {});
      current.remoteMsg = await current.textChannel.send(remoteView(st));
    } else {
      await current.remoteMsg.edit(remoteView(st)).catch(() => { current.remoteMsg = null; });
    }
  }).catch((err) => logger.warn('Remote update failed:', err.message));
  return remoteBusy;
}

async function closeRemote(label) {
  const msg = current?.remoteMsg;
  if (!msg) return;
  current.remoteMsg = null;
  const embed = EmbedBuilder.from(msg.embeds[0]).setAuthor({ name: `⏹  ${label}` }).setColor(0x5d6578).setFooter(null);
  await msg.edit({ embeds: [embed], components: [] }).catch(() => {});
}

// ---------- commands ----------

async function cmdPlay(message, query, reply, { toQueue = false } = {}) {
  const voice = message.member?.voice?.channel;
  const by = who(message.author, message.member);
  if (!voice && !(toQueue && current)) return reply("Do join a voice channel first, sir, and I'll put it on there.");
  await message.channel.sendTyping().catch(() => {});

  // A playlist link: queue it all.
  if (isPlaylistLink(query)) {
    const pl = await ytPlaylist(query);
    if (!pl.items.length) return reply("That playlist looks empty, sir.");
    const items = pl.items.map((i) => ({ ...i, by }));
    if (current && toQueue) {
      queue.push(...items);
      postRemote();
      return reply(`Added **${items.length}** videos from **${pl.title}** to the queue, sir.`);
    }
    queue = items.slice(1).concat(queue);
    const v = await startPlayback(items[0].target, { guildId: message.guildId, channelId: voice.id, textChannel: message.channel, by });
    return reply(`Right away, sir. Playing **${pl.title}**: starting with **${v.title}**, ${items.length - 1} more queued.`);
  }

  if (toQueue && current) {
    const v = await ytResolve(query);
    if (!v) return reply(`Nothing came up on YouTube for "${query}", sir.`);
    queue.push({ target: v.url, title: v.title, by });
    postRemote();
    return reply(`Queued **${v.title}**, sir. ${queue.length === 1 ? "It's up next." : `Number ${queue.length} in line.`}`);
  }

  logger.info(`${message.author.tag} asked to play "${query}"`);
  try {
    const v = await startPlayback(query, { guildId: message.guildId, channelId: voice.id, textChannel: message.channel, by });
    logger.info(`${message.author.tag} started "${v.title}" in #${voice.name}`);
    return reply(`Right away, sir. Now showing **${v.title}**${v.channel ? ` (${v.channel})` : ''} in ${voice}.`);
  } catch (err) {
    if (err.nothing) return reply(`Nothing came up on YouTube for "${query}", sir.`);
    throw err;
  }
}

// NEW: "jarvis, play anime|movie|tv <title> [season N] [episode N]"
async function cmdPlayMedia(message, match, reply) {
  if (!mediaSources) {
    return reply("Media playback isn't set up yet, sir — src/mediaSources.js is missing.");
  }
  const voice = message.member?.voice?.channel;
  if (!voice) return reply("Do join a voice channel first, sir, and I'll put it on there.");
  const by = who(message.author, message.member);
  const type = match[1].toLowerCase();
  let query = match[2].trim();

  // Extract "season N" and "episode N" from anywhere in the query (any order, optional).
  let season = 1;
  let episode = 1;
  let m;
  if ((m = query.match(/\s+season\s+(\d+)/i))) {
    season = parseInt(m[1], 10);
    query = query.replace(m[0], ' ').replace(/\s+/g, ' ').trim();
  }
  if ((m = query.match(/\s+(?:episode|ep)\.?\s*(\d+)/i))) {
    episode = parseInt(m[1], 10);
    query = query.replace(m[0], ' ').replace(/\s+/g, ' ').trim();
  }
  if (type === 'tv') query = query.replace(/^show\s+/i, '').trim();
  if (!query) return reply('What would you like me to play, sir?');

  await message.channel.sendTyping().catch(() => {});

  try {
    let item;
    if (type === 'anime') {
      const list = await searchAnilist(query).catch((e) => ({ error: e.message }));
      if (!Array.isArray(list)) throw new Error(`couldn't reach AniList: ${list.error}`);
      if (!list.length) return reply(`Nothing came up on AniList for "${query}", sir.`);
      const hit = list[0];
      try {
        item = await mediaSources.resolveMiruro({ anilistId: hit.id, episode });
      } catch (mirrorErr) {
        logger.warn('Miruro failed, trying Anivexa:', mirrorErr.message);
        item = await mediaSources.resolveAnivexa({ anilistId: hit.id, episode, audio: 'sub' });
      }
    } else {
      const hits = await mediaSources.tmdbSearch(query);
      if (!hits.length) return reply(`Nothing came up on TMDB for "${query}", sir.`);
      const hit = hits[0];
      if (type === 'movie') {
        item = await mediaSources.resolveVidsrc({ tmdbId: hit.tmdbId, type: 'movie' });
      } else {
        item = await mediaSources.resolveVidsrc({ tmdbId: hit.tmdbId, type: 'tv', season, episode });
      }
    }

    await startMediaPlayback(item, {
      guildId: message.guildId,
      channelId: voice.id,
      textChannel: message.channel,
      by,
    });
    logger.info(`${message.author.tag} started media "${item.title}" in #${voice.name}`);
    return reply(`Right away, sir. Now showing **${item.title}** in ${voice}.`);
  } catch (err) {
    logger.error('Media playback failed:', err);
    return reply(`I'm afraid I couldn't start that, sir: ${err.message}`);
  }
}

// "jarvis, play <command> <query> [season N] [episode N]" for a command claimed by a source plugin.
async function cmdPlaySource(message, match, reply) {
  const src = sources.findSource(match[1]);
  let query = match[2].trim();
  // YouTube keeps its own path: playlists, the queue, autoplay and retries.
  if (src.name === 'youtube') return cmdPlay(message, query, reply);

  const voice = message.member?.voice?.channel;
  if (!voice) return reply("Do join a voice channel first, sir, and I'll put it on there.");
  const by = who(message.author, message.member);

  // "season N" / "episode N" only at the end, so links and file paths stay intact.
  let season = null;
  let episode = null;
  let m;
  while ((m = query.match(/\s+(season|episode|ep)\.?\s*(\d+)\s*$/i))) {
    if (m[1].toLowerCase() === 'season') season = parseInt(m[2], 10);
    else episode = parseInt(m[2], 10);
    query = query.slice(0, m.index).trim();
  }
  if (!query) return reply('What would you like me to play, sir?');

  await message.channel.sendTyping().catch(() => {});
  logger.info(`${message.author.tag} asked ${src.name} for "${query}"${season ? ` season ${season}` : ''}${episode ? ` episode ${episode}` : ''}`);
  try {
    const { item, ids } = await sources.resolveItem(match[1], query, { season, episode, user: by, guildId: message.guildId });
    await startMediaPlayback(item, { guildId: message.guildId, channelId: voice.id, textChannel: message.channel, by }, 0, { ids, season, episode });
    logger.info(`${message.author.tag} started ${src.name} "${item.title}" in #${voice.name}`);
    return reply(`Right away, sir. Now showing **${item.title}** in ${voice}.`);
  } catch (err) {
    if (err.message === 'STREAMER_DOWN') throw err; // handled by handleWatchCommand
    if (err.nothing) return reply(`Nothing came up on ${src.name} for "${query}", sir.`);
    logger.error(`Media source ${src.name} failed:`, err);
    return reply(`I'm afraid I couldn't start that, sir: ${err.message}`);
  }
}

async function cmdSearch(message, query, where, reply) {
  await message.channel.sendTyping().catch(() => {});
  if (where === 'imdb' || where === 'anilist' || where === 'anime') {
    const isImdb = where === 'imdb';
    const list = await (isImdb ? searchImdb(query) : searchAnilist(query)).catch((e) => ({ error: e.message }));
    const name = isImdb ? 'IMDb' : 'AniList';
    if (!Array.isArray(list)) return reply(`Couldn't reach ${name}, sir: ${list.error}`);
    if (!list.length) return reply(`Nothing came up on ${name} for "${query}", sir.`);
    const e = new EmbedBuilder().setColor(isImdb ? 0xf5c518 : 0x3db4f2).setTitle(`${name}: "${query}"`);
    for (const r of list) {
      const bits = [r.kind, r.years, r.episodes ? `${r.episodes} eps` : null, r.score ? `${r.score}%` : null, r.status || null].filter(Boolean).join(' · ');
      e.addFields({ name: r.title.slice(0, 256), value: `${bits || '​'}\n[${isImdb ? r.id : `AniList ${r.id}`}](${r.url})`.slice(0, 1024) });
    }
    if (list[0]?.image) e.setThumbnail(list[0].image);
    return message.reply({ embeds: [e] });
  }

  const results = await ytSearch(query, 5);
  if (!results.length) return reply(`Nothing came up on YouTube for "${query}", sir.`);
  const e = new EmbedBuilder()
    .setColor(0xff0033)
    .setTitle(`YouTube: "${query}"`)
    .setDescription(results.map((r, i) => `**${i + 1}.** [${r.title}](${watchUrl(r.id)})\n${[r.channel, r.duration ? fmtTime(r.duration) : null].filter(Boolean).join(' · ')}`).join('\n\n').slice(0, 4000));
  const rows = [
    new ActionRowBuilder().addComponents(results.map((r, i) => btn(`yt:${r.id}`, `▶ ${i + 1}`, ButtonStyle.Success))),
    new ActionRowBuilder().addComponents(results.map((r, i) => btn(`q:${r.id}`, `＋ ${i + 1}`))),
  ];
  return message.reply({ embeds: [e], components: rows });
}

async function cmdHistory(message, filter) {
  const list = history.recent(10, filter);
  if (!list.length) return message.reply(filter ? `Nothing matching "${filter}" in the watch history yet.` : 'The watch history is empty so far.');
  const lines = list.map((e) => {
    const when = `<t:${Math.floor(new Date(e.startedAt).getTime() / 1000)}:R>`;
    const prog = e.finished ? '✓ finished' : e.durationSec ? `${fmtTime(e.positionSec)} / ${fmtTime(e.durationSec)}` : fmtTime(e.positionSec);
    const title = e.url ? `[${e.title}](${e.url})` : `**${e.title}**`;
    return `${when} ${title}\n${prog}${e.by?.name ? ` · ${e.by.name}` : ''}`;
  });
  const embed = new EmbedBuilder()
    .setColor(0xff8a3d)
    .setTitle(filter ? `Watch history: "${filter}"` : 'Watch history')
    .setDescription(lines.join('\n\n').slice(0, 4000));
  return message.reply({ embeds: [embed] });
}

// ---------- random video ----------

const RANDOM_SEEDS = [
  'funny video', 'satisfying video', 'weird video', 'cool science experiment', 'unexpected ending',
  'animal fails', 'cooking disaster', 'how it\'s made', 'tiny desk concert', 'skateboarding tricks',
  'retro commercial', 'obscure 2000s music video', 'documentary short', 'parkour', 'magic trick revealed',
  'world record attempt', 'insane engineering', 'nature footage 4k', 'stand up comedy clip', 'speedrun highlight',
  'movie scene breakdown', 'street food', 'factory process', 'cat compilation', 'drone footage',
  'one hit wonder', 'video essay', 'live performance', 'prank gone wrong', 'mini documentary',
];
const recentRandom = []; // last picks, so the same video doesn't come up twice in a row

async function cmdRandom(message, topic, reply) {
  const voice = message.member?.voice?.channel;
  if (!voice) return reply("Do join a voice channel first, sir, and I'll find you something.");
  await message.channel.sendTyping().catch(() => {});

  const query = topic?.trim() || RANDOM_SEEDS[Math.floor(Math.random() * RANDOM_SEEDS.length)];
  const results = await ytSearch(query, 20);
  // 30 s to 20 min, and not something we picked recently
  let pool = results.filter((r) => r.id && r.duration >= 30 && r.duration <= 1200 && !recentRandom.includes(r.id));
  if (!pool.length) pool = results.filter((r) => r.id);
  if (!pool.length) return reply('YouTube came up empty on that one, sir. Try again?');

  const pick = pool[Math.floor(Math.random() * pool.length)];
  recentRandom.push(pick.id);
  if (recentRandom.length > 50) recentRandom.shift();

  logger.info(`${message.author.tag} asked for something random ("${query}") -> "${pick.title}"`);
  const v = await startPlayback(watchUrl(pick.id), {
    guildId: message.guildId, channelId: voice.id, textChannel: message.channel, by: who(message.author, message.member),
  });
  return reply(`Something random it is, sir. Now showing **${v.title}**${v.channel ? ` (${v.channel})` : ''}.`);
}

async function handleWatchCommand(message) {
  if (!WATCH.enabled || !message.guildId) return false;
  const content = message.content || '';

  let command = null;
  let match = null;
  // Source plugins first, but only when the word after "play" is a command a plugin claims.
  const sourceMatch = sources ? content.match(SOURCE_PLAY_RE) : null;
  if (sourceMatch && sources.findSource(sourceMatch[1])) { command = 'playSource'; match = sourceMatch; }
  if (!command) for (const [name, regex] of [
    ['history', HISTORY_RE], ['search', SEARCH_RE], ['remote', REMOTE_RE], ['showQueue', SHOW_QUEUE_RE],
    ['clearQueue', CLEAR_QUEUE_RE], ['queue', QUEUE_RE], ['prev', PREV_RE], ['next', NEXT_RE],
    ['seekTo', SEEK_TO_RE], ['seekBy', SEEK_BY_RE], ['pause', PAUSE_RE], ['resume', RESUME_RE], ['stop', STOP_RE],
    ['now', NOW_RE], ['profile', PROFILE_RE], ['whichProfile', WHICH_PROFILE_RE],
    ['autoplay', AUTOPLAY_RE], ['random', RANDOM_RE], ['playMedia', MEDIA_PLAY_RE], ['play', PLAY_RE], // CHANGED: media before generic play
  ]) {
    match = content.match(regex);
    if (match) { command = name; break; }
  }
  if (!command) return false;

  const title = await titleFor(message).catch(() => 'sir');
  const reply = (text) => message.reply(applyTitle(text, title));

  if (!['search', 'history', 'showQueue', 'now', 'whichProfile'].includes(command) && !allowed(message.author.id)) {
    await reply("My apologies, sir, but I'm not authorised to take that order from you.");
    return true;
  }

  try {
    switch (command) {
      case 'play':
        await cmdPlay(message, match[1], reply);
        break;
      case 'random':
        await cmdRandom(message, match[1], reply);
        break;
      case 'autoplay':
        autoRelated = (match[1] || match[2]).toLowerCase() === 'on';
        await reply(autoRelated
          ? "Autoplay is on, sir. When the queue runs out I'll keep going with something related."
          : "Autoplay is off, sir. I'll stop when the queue runs out.");
        break;
      case 'playMedia': // NEW
        await cmdPlayMedia(message, match, reply);
        break;
      case 'playSource':
        await cmdPlaySource(message, match, reply);
        break;
      case 'queue':
        await cmdPlay(message, match[1], reply, { toQueue: true });
        break;
      case 'showQueue':
        await reply(queue.length
          ? `In the queue, sir:\n${queue.slice(0, 10).map((q, i) => `**${i + 1}.** ${q.title}`).join('\n')}${queue.length > 10 ? `\n…and ${queue.length - 10} more` : ''}`
          : 'The queue is empty, sir.');
        break;
      case 'clearQueue':
        queue = [];
        postRemote();
        await reply('Queue cleared, sir.');
        break;
      case 'pause': {
        const r = await ctl('/pause', {});
        postRemote();
        await reply(`Paused at ${fmtTime(r.position)}, sir. Say "jarvis, resume" when you're ready.`);
        break;
      }
      case 'resume': {
        const r = await ctl('/resume', {});
        startWatcher();
        postRemote();
        await reply(`Resuming from ${fmtTime(r.position)}, sir.`);
        break;
      }
      case 'stop':
        await stopAll();
        await reply('Stream ended, sir.');
        break;
      case 'seekTo': {
        const r = await ctl('/seek', { to: parseTime(match[1]) });
        postRemote();
        await reply(`Jumping to ${fmtTime(r.position)}, sir.`);
        break;
      }
      case 'seekBy': {
        const unit = (match[3] || 's').toLowerCase();
        const amount = parseInt(match[2], 10) * (unit.startsWith('m') ? 60 : 1);
        const sign = /back|rewind/i.test(match[1]) ? -1 : 1;
        const r = await ctl('/seek', { by: sign * amount });
        postRemote();
        await reply(`Now at ${fmtTime(r.position)}, sir.`);
        break;
      }
      case 'next': {
        let v = await advance(1);
        // Empty queue: with autoplay on, skip to something related instead.
        if (!v && autoRelated && current && !current.itemId) {
          v = await playRelated(current.video).catch((err) => { logger.warn('Skip to related failed:', err.message); return null; });
          if (!v) logger.warn(`Skip to related found nothing for "${current.video?.title}" (${current.video?.id})`);
        }
        await reply(v ? `Moving on to **${v.title}**, sir.` : 'Nothing is queued, sir. Say "jarvis, queue …" to add something.');
        break;
      }
      case 'prev': {
        const v = await advance(-1);
        await reply(v ? `Going back to **${v.title}**, sir.` : "There's nothing earlier this session, sir.");
        break;
      }
      case 'remote':
        if (!current) await reply('Nothing is playing at the moment, sir.');
        else await postRemote({ fresh: true });
        break;
      case 'search':
        await cmdSearch(message, match[2], (match[1] || 'youtube').toLowerCase(), reply);
        break;
      case 'history':
        await cmdHistory(message, match[1] || '');
        break;
      case 'profile': {
        const r = await ctl('/profile', { name: match[1].toUpperCase() });
        await reply(r.restarted ? `Switched to profile ${r.profile}, sir. Picking up right where we were.` : `Profile ${r.profile} is set, sir. It'll apply to the next thing I play.`);
        break;
      }
      case 'whichProfile': {
        const s = await ctl('/status');
        await reply(`We're on profile ${s.profile}, sir.`);
        break;
      }
      case 'now': {
        const s = await ctl('/status');
        if (!['playing', 'paused'].includes(s.state)) {
          await reply('Nothing is playing at the moment, sir.');
        } else {
          const total = s.duration ? ` / ${fmtTime(s.duration)}` : '';
          await reply(`${s.state === 'paused' ? 'Paused on' : 'Now showing'} **${s.title}** at ${fmtTime(s.position)}${total}, sir.`);
        }
        break;
      }
    }
  } catch (err) {
    if (err.message === 'STREAMER_DOWN') {
      await reply("The streaming account isn't online, sir. Someone may want to check senbo-streamer on the host machine.");
    } else {
      logger.error(`Watch command "${command}" failed:`, err);
      await reply(`I'm afraid that didn't work, sir: ${err.message}`);
    }
  }
  return true;
}

// ---------- button presses ----------

async function handleWatchInteraction(interaction) {
  if (!interaction.isButton() || !interaction.customId.startsWith('jr:')) return false;
  const action = interaction.customId.slice(3);
  const title = await titleFor({ author: interaction.user, member: interaction.member, client: interaction.client }).catch(() => 'sir');
  const say = (text) => interaction.followUp({ content: applyTitle(text, title), ephemeral: true }).catch(() => {});

  if (!allowed(interaction.user.id)) {
    await interaction.reply({ content: applyTitle("My apologies, sir, but I'm not authorised to take that order from you.", title), ephemeral: true }).catch(() => {});
    return true;
  }
  await interaction.deferUpdate().catch(() => {});
  const by = who(interaction.user, interaction.member);

  try {
    // From search results: ▶ play now / ＋ add to the queue
    if (action.startsWith('yt:') || action.startsWith('q:')) {
      const id = action.slice(action.indexOf(':') + 1);
      if (action.startsWith('q:') && current) {
        const v = await ytResolve(watchUrl(id));
        if (!v) return say('That video is no longer available, sir.'), true;
        queue.push({ target: v.url, title: v.title, by });
        postRemote();
        return say(`Queued **${v.title}**, sir.`), true;
      }
      const voice = interaction.member?.voice?.channel;
      if (!voice) return say("Do join a voice channel first, sir, and I'll put it on there."), true;
      const v = await startPlayback(watchUrl(id), { guildId: interaction.guildId, channelId: voice.id, textChannel: interaction.channel, by });
      logger.info(`${interaction.user.tag} started "${v.title}" from search`);
      return true;
    }

    if (!current) {
      await interaction.message.edit({ components: [] }).catch(() => {});
      return say('Nothing is playing at the moment, sir.'), true;
    }
    const seek = { back10: -10, fwd30: 30, back300: -300, fwd300: 300 }[action];
    if (seek) {
      await ctl('/seek', { by: seek });
    } else if (action === 'toggle') {
      const s = await ctl('/status');
      if (s.state === 'paused') { await ctl('/resume', {}); startWatcher(); } else await ctl('/pause', {});
    } else if (action === 'next' || action === 'prev') {
      const v = await advance(action === 'next' ? 1 : -1);
      if (!v) return say(action === 'next' ? 'Nothing is queued, sir.' : "There's nothing earlier this session, sir."), true;
      return true; // a fresh remote gets posted
    } else if (action === 'stop') {
      await stopAll();
      return true;
    }
    await postRemote({ fresh: interaction.message.id !== current.remoteMsg?.id });
  } catch (err) {
    if (err.message === 'STREAMER_DOWN') await say("The streaming account isn't online, sir.");
    else { logger.error(`Remote button "${action}" failed:`, err); await say(`I'm afraid that didn't work, sir: ${err.message}`); }
  }
  return true;
}

module.exports = { handleWatchCommand, handleWatchInteraction, ytResolve, ytSearch };