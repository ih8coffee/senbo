// Senbo streamer: a selfbot that Go Lives video files into a voice channel.
// Runs as its own process (PM2 app "senbo-streamer") and only takes orders from
// Senbo over a local HTTP port protected by a shared secret.
//
// It logs in with a USER token (a throwaway account), because Discord does not
// allow bot accounts to stream video. If this account gets banned, Senbo's real
// bot token is untouched.

import dotenv from 'dotenv';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Client } from '@lng2004/discord.js-selfbot-v13';
import { Streamer, playStream } from '@dank074/discord-video-stream';
import { fileURLToPath } from 'node:url';

// Settings (incl. the throwaway account's token) live in streamer.env next to this file.
dotenv.config({ path: fileURLToPath(new URL('./streamer.env', import.meta.url)) });

const int = (v, d) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : d);

const TOKEN = (process.env.STREAMER_USER_TOKEN || '').trim();
const SECRET = (process.env.STREAMER_CONTROL_SECRET || '').trim();
const PORT = int(process.env.STREAMER_CONTROL_PORT, 7700);
const HEIGHT = int(process.env.STREAM_HEIGHT, 720);
const FPS = int(process.env.STREAM_FPS, 30);
const BITRATE = int(process.env.STREAM_BITRATE_KBPS, 3000);
// true = constant STREAM_FPS output like a normal Discord screen share (24fps films get
// repeated frames). false = keep the source frame rate.
// Encoder profiles, switchable live with "jarvis, profile a" / "jarvis, profile b".
//  A: the streaming library's own settings (tune film, half-size rate buffer)
//  B: our earlier low-latency settings (tune zerolatency, full-size buffer, fixed GOP)
const PROFILES = {
  A: { label: 'A (film)', tune: (process.env.STREAM_X264_TUNE || 'film').trim(), preset: (process.env.STREAM_X264_PRESET || 'veryfast').trim(), bufMult: 0.5, fixedGop: false },
  B: { label: 'B (zerolatency)', tune: 'zerolatency', preset: 'veryfast', bufMult: 1, fixedGop: true },
};
let profile = (process.env.STREAM_PROFILE || 'A').trim().toUpperCase() === 'B' ? 'B' : 'A';
const CONSTANT_FPS = (process.env.STREAM_CONSTANT_FPS || 'true').trim().toLowerCase() !== 'false';
const ENCODER = (process.env.STREAM_ENCODER || 'libx264').trim(); // or h264_qsv (Intel Quick Sync) / h264_nvenc
// "go-live" (screen share) or "camera" (webcam-style video in the voice channel)
const STREAM_TYPE = (process.env.STREAM_TYPE || 'go-live').trim() === 'camera' ? 'camera' : 'go-live';
const IDLE_LEAVE_MS = int(process.env.STREAM_IDLE_LEAVE_MINUTES, 10) * 60 * 1000;

const JELLYFIN_FFMPEG = 'C:\\Program Files\\Jellyfin\\Server\\ffmpeg.exe';
const FFMPEG =
  (process.env.FFMPEG_PATH || '').trim() || (fs.existsSync(JELLYFIN_FFMPEG) ? JELLYFIN_FFMPEG : 'ffmpeg');

// CoorenLabs proxy for Anivexa/Miruro (see https://github.com/CoorenLabs/Anime-API).
const COORENLABS = (process.env.COORENLABS_BASE || 'http://localhost:3000').replace(/\/$/, '');

if (!TOKEN || !SECRET) {
  console.error('Missing STREAMER_USER_TOKEN or STREAMER_CONTROL_SECRET in streamer/streamer.env');
  process.exit(1);
}

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);

// Windows timers tick every ~15.6ms by default, which makes audio (20ms packets) and
// video (33ms frames) go out in uneven bursts: choppy, drifting playback. Ask Windows
// for 1ms timers for this process, including while it runs in the background.
async function boostWindowsTimers() {
  if (process.platform !== 'win32') return;
  try {
    const { default: koffi } = await import('koffi');
    const kernel32 = koffi.load('kernel32.dll');
    const winmm = koffi.load('winmm.dll');
    const GetCurrentProcess = kernel32.func('void* __stdcall GetCurrentProcess()');
    const SetProcessInformation = kernel32.func('int __stdcall SetProcessInformation(void*, int, void*, uint32)');
    const timeBeginPeriod = winmm.func('uint32 __stdcall timeBeginPeriod(uint32)');
    // PROCESS_POWER_THROTTLING_STATE { Version=1, ControlMask=IGNORE_TIMER_RESOLUTION(4), StateMask=0 }
    const state = Buffer.alloc(12);
    state.writeUInt32LE(1, 0);
    state.writeUInt32LE(4, 4);
    state.writeUInt32LE(0, 8);
    SetProcessInformation(GetCurrentProcess(), 4 /* ProcessPowerThrottling */, state, 12);
    const r = timeBeginPeriod(1);
    log(r === 0 ? 'Windows timer resolution set to 1ms.' : `timeBeginPeriod returned ${r}`);
  } catch (err) {
    log('Could not raise Windows timer resolution:', err.message);
  }
}
await boostWindowsTimers();

// ---------- frame timing stats ----------
// Wraps the library's internal video/audio senders to measure real send timing:
// effective fps, gaps between frames (stutters), time spent sending, and A/V drift.
const stats = {
  video: null,
  audio: null,
  reset(kind) {
    this[kind] = { n: 0, last: 0, maxGap: 0, stalls: 0, worstStallFrames: 0, frametime: 0, maxSend: 0, sendSlow: 0, drifts: [] };
  },
};
stats.reset('video');
stats.reset('audio');
let lastStallLog = 0;

async function instrumentStreams() {
  try {
    const base = await import.meta.resolve('@dank074/discord-video-stream');
    const { VideoStream } = await import(new URL('./media/VideoStream.js', base).href);
    const { AudioStream } = await import(new URL('./media/AudioStream.js', base).href);
    const { WebRtcConnWrapper } = await import(new URL('./client/voice/WebRtcWrapper.js', base).href);
    const originalSetPacketizer = WebRtcConnWrapper.prototype.setPacketizer;
    WebRtcConnWrapper.prototype.setPacketizer = function (codec) {
      if (this._reusePacketizer && this._videoPacketizer) {
        this._reusePacketizer = false;
        return;
      }
      this._reusePacketizer = false;
      return originalSetPacketizer.call(this, codec);
    };

    for (const [kind, Cls] of [['video', VideoStream], ['audio', AudioStream]]) {
      const original = Cls.prototype._sendFrame;
      Cls.prototype._sendFrame = async function (frame, frametime) {
        const t0 = performance.now();
        const st = stats[kind];
        st.frametime = frametime;
        if (st.last) {
          const gap = t0 - st.last;
          if (gap > st.maxGap) st.maxGap = gap;
          if (gap > frametime * 2.5) {
            st.stalls++;
            const frames = Math.round(gap / frametime) - 1;
            if (frames > st.worstStallFrames) st.worstStallFrames = frames;
            if (kind === 'video' && gap > 120 && t0 - lastStallLog > 2000) {
              lastStallLog = t0;
              const drift = this.pts !== undefined && this.syncStream?.pts !== undefined ? Math.round(this.pts - this.syncStream.pts) : '?';
              log(`STALL: video gap ${Math.round(gap)}ms (~${frames} frames missing) at ${(this.pts / 1000).toFixed(1)}s, A/V drift ${drift}ms`);
            }
          }
        }
        st.last = t0;
        st.n++;
        try {
          return await original.call(this, frame, frametime);
        } finally {
          const send = performance.now() - t0;
          if (send > st.maxSend) st.maxSend = send;
          if (send > frametime) st.sendSlow++;
          if (kind === 'video' && this.pts !== undefined && this.syncStream?.pts !== undefined) {
            st.drifts.push(this.pts - this.syncStream.pts);
          }
        }
      };
    }
    log('Frame timing stats enabled.');
  } catch (err) {
    log('Could not enable frame timing stats:', err.message);
  }
}
await instrumentStreams();

const STATS_EVERY_MS = 10000;
setInterval(() => {
  if (state !== 'playing') return;
  const v = stats.video;
  const a = stats.audio;
  const secs = STATS_EVERY_MS / 1000;
  const d = v.drifts;
  const drift = d.length
    ? `A/V drift ${Math.round(d[d.length - 1])}ms (range ${Math.round(Math.min(...d))}..${Math.round(Math.max(...d))})`
    : 'A/V drift ?';
  log(
    `stats: video ${(v.n / secs).toFixed(1)}fps, max gap ${Math.round(v.maxGap)}ms, stalls ${v.stalls} (worst ~${v.worstStallFrames} frames), ` +
      `slow sends ${v.sendSlow}, max send ${Math.round(v.maxSend)}ms | audio ${(a.n / secs).toFixed(1)}pkt/s, max gap ${Math.round(a.maxGap)}ms, stalls ${a.stalls} | ${drift}`
  );
  const keepLast = (st) => st.last;
  const lv = keepLast(v);
  const la = keepLast(a);
  stats.reset('video');
  stats.reset('audio');
  stats.video.last = lv;
  stats.audio.last = la;
}, STATS_EVERY_MS).unref();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const streamer = new Streamer(new Client());

// Keep one Go Live stream open across seeks, pauses, profile switches and episodes, so viewers
// never get kicked out of it. It only really ends on "stop", channel change or idle timeout.
let allowStop = false;
const originalStopStream = streamer.stopStream.bind(streamer);
streamer.stopStream = () => {
  if (allowStop) originalStopStream();
};
function endStream() {
  allowStop = true;
  try { originalStopStream(); } catch {} finally { allowStop = false; }
}
const originalCreateStream = streamer.createStream.bind(streamer);
streamer.createStream = async (...args) => {
  const existing = streamer.voiceConnection?.streamConnection?.webRtcConn;
  if (existing?.ready) {
    existing._reusePacketizer = true; // keep RTP sequence/timestamps continuous
    log('Reusing the open Go Live stream.');
    return existing;
  }
  return originalCreateStream(...args);
};

// What is happening right now.
let state = 'idle'; // idle | playing | paused | ended | error
let session = null; // the running playback
let last = null; // { item, guildId, channelId, position } of the most recent playback
let lastError = null;
let idleTimer = null;

// ---------- source resolver (Anivexa / Miruro / VidSrc) ----------
//
// Turns a catalogue reference into the same `item` shape ffmpegArgs() already
// consumes (path, headers, subtitle, title, durationSeconds, ...). Anivexa and
// Miruro need a CoorenLabs instance (COORENLABS_BASE, default localhost:3000).
// VidSrc uses @definisi/vidsrc-scraper and is lazy-loaded so its absence does
// not break the other two.

function headersToLines(obj) {
  if (!obj) return undefined;
  if (typeof obj === 'string') return obj.endsWith('\r\n') ? obj : obj + '\r\n';
  return Object.entries(obj).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n';
}

function mergeHeaders(...sources) {
  const out = {};
  for (const s of sources) {
    if (!s) continue;
    if (typeof s === 'string') {
      for (const line of s.split(/\r?\n/)) {
        const i = line.indexOf(':');
        if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
      }
    } else {
      Object.assign(out, s);
    }
  }
  return out;
}

async function downloadSubtitle(url) {
  if (!url) return undefined;
  try {
    const res = await fetch(url);
    if (!res.ok) return undefined;
    let ext = '.vtt';
    try { ext = path.extname(new URL(url).pathname) || '.vtt'; } catch {}
    const file = path.join(os.tmpdir(), `senbo-sub-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    return file;
  } catch {
    return undefined;
  }
}

function pickSubtitle(subs) {
  if (!Array.isArray(subs) || !subs.length) return undefined;
  const def = subs.find((s) => s.default) || subs[0];
  return { url: def.proxiedUrl || def.file || def.url, label: def.label || def.language || 'sub' };
}

async function resolveAnivexa({ anilistId, provider = 'senshi', audio = 'sub', episode = 1 }) {
  const p = String(provider).toLowerCase();
  const url = `${COORENLABS}/anime/anivexa/watch/${p}/${anilistId}/${audio}/${p}-${episode}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Anivexa watch failed: HTTP ${res.status} (${url})`);
  const data = await res.json();

  const streams = (data.streams || []).filter((s) => s.type !== 'embed' && s.isActive !== false);
  if (!streams.length) throw new Error('Anivexa returned no playable streams');

  const best = streams.sort((a, b) => (b.priority || 0) - (a.priority || 0))[0];
  const mediaUrl = best.proxiedUrl || best.url;
  const headers = best.proxiedUrl
    ? undefined
    : headersToLines(mergeHeaders(best.headers, best.referer ? { Referer: best.referer } : {}));

  const sub = pickSubtitle(best.subtitles || data.subtitles);
  const subPath = sub ? await downloadSubtitle(sub.url) : undefined;

  return {
    id: `anivexa:${anilistId}:${episode}`,
    title: data.title || `AniList ${anilistId} ep ${episode}`,
    path: mediaUrl,
    headers,
    subtitle: subPath ? { path: subPath } : undefined,
    durationSeconds: undefined,
    intro: data.intro,
    outro: data.outro,
  };
}

async function resolveMiruro({ anilistId, episode = 1, category = 'all', provider = 'all' }) {
  const url = `${COORENLABS}/anime/miruro/watch/${provider}/${anilistId}/${category}/${episode}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Miruro watch failed: HTTP ${res.status} (${url})`);
  const data = await res.json();

  const tracks = data.tracks || [];
  const track = tracks.find((t) => t.track === category) || tracks[0];
  if (!track) throw new Error('Miruro returned no tracks');

  const flat = [];
  for (const p of track.providers || []) {
    for (const server of p.servers || []) {
      for (const s of server.streams || []) {
        if (s.format === 'hls' || s.format === 'mp4') {
          flat.push({
            url: s.proxiedUrl || s.url,
            proxied: !!s.proxiedUrl,
            headers: server.headers,
            subtitle: pickSubtitle(p.subtitles),
            quality: s.quality,
          });
        }
      }
    }
  }
  if (!flat.length) throw new Error('Miruro returned no playable streams');

  const best = flat[0];
  const headers = best.proxied ? undefined : headersToLines(best.headers);
  const subPath = best.subtitle ? await downloadSubtitle(best.subtitle.url) : undefined;

  return {
    id: `miruro:${anilistId}:${episode}`,
    title: data.title || `AniList ${anilistId} ep ${episode}`,
    path: best.url,
    headers,
    subtitle: subPath ? { path: subPath } : undefined,
    durationSeconds: undefined,
  };
}

async function resolveVidSrc({ tmdbId, type = 'movie', season = null, episode = null }) {
  let scrapeVidsrc;
  try {
    ({ scrapeVidsrc } = await import('@definisi/vidsrc-scraper'));
  } catch {
    throw new Error('VidSrc needs the @definisi/vidsrc-scraper package: npm install @definisi/vidsrc-scraper');
  }

  const result = await scrapeVidsrc(
    String(tmdbId),
    type,
    type === 'tv' ? String(season) : null,
    type === 'tv' ? String(episode) : null,
    { timeout: 60000 }
  );
  if (!result?.success || !result?.hlsUrl) {
    throw new Error(`VidSrc scrape failed: ${result?.error || 'no hlsUrl'}`);
  }

  const headers = headersToLines({
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
    Referer: 'https://cloudnestra.com/',
  });

  const subUrl = Array.isArray(result.subtitles) ? result.subtitles[0] : null;
  const subPath = subUrl ? await downloadSubtitle(subUrl) : undefined;

  return {
    id: `vidsrc:${tmdbId}:${type}:${season ?? ''}:${episode ?? ''}`,
    title: type === 'movie' ? `Movie (TMDB ${tmdbId})` : `S${season}E${episode} (TMDB ${tmdbId})`,
    path: result.hlsUrl,
    headers,
    subtitle: subPath ? { path: subPath } : undefined,
    durationSeconds: undefined,
  };
}

async function resolveSource(source) {
  const type = String(source?.type || '').toLowerCase();
  switch (type) {
    case 'anivexa': return resolveAnivexa(source);
    case 'miruro':  return resolveMiruro(source);
    case 'vidsrc':  return resolveVidSrc(source);
    default: throw new Error(`Unknown source type "${type}" (use anivexa, miruro, or vidsrc)`);
  }
}

// ---------- ffmpeg ----------

// Escapes a file path for ffmpeg's subtitles filter (two levels of escaping:
// the filter option value, then the filtergraph).
function escapeFilterPath(p) {
  let s = p.replace(/\\/g, '/');
  s = s.replace(/[\\':]/g, (m) => '\\' + m);
  s = s.replace(/[\\'[\],;]/g, (m) => '\\' + m);
  return s;
}

// One ffmpeg input. Network sources (YouTube) ride out short drops and get the headers they need.
function input(src, item, start) {
  const net = /^https?:\/\//i.test(src);
  return [
    ...(start > 0 ? ['-ss', String(start)] : []),
    // YouTube (googlevideo) throttles open-ended downloads and doesn't advertise seeking:
    // ask in 10 MB pieces and seek with byte ranges (tested: 5:00 seek in ~8 s instead of hanging).
    ...(/googlevideo\.com/i.test(src) ? ['-seekable', '1', '-request_size', '10485760'] : []),
    ...(net
      ? ['-reconnect', '1', '-reconnect_on_network_error', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5', '-allowed_extensions', 'ALL', '-allowed_segment_extensions', 'ALL', '-extension_picky', '0',
         ...(item.headers ? ['-headers', String(item.headers).replace(/\r?\n?$/, '\r\n')] : [])]
      : []),
    '-i', src,
  ];
}

function ffmpegArgs(item, start) {
  const prof = PROFILES[profile];
  const vf = [];
  if (item.subtitle) {
    const file = item.subtitle.path || item.path;
    let sub = `subtitles=filename=${escapeFilterPath(file)}`;
    if (!item.subtitle.path && Number.isInteger(item.subtitle.si)) sub += `:si=${item.subtitle.si}`;
    // After a seek the video restarts at 0; shift it back so the subtitles line up.
    if (start > 0) vf.push(`setpts=PTS+${start}/TB`);
    vf.push(sub);
    if (start > 0) vf.push('setpts=PTS-STARTPTS');
  }
  vf.push(`scale=-2:${HEIGHT}`);
  // Keep the source frame rate (films are ~24fps; forcing 30 makes motion judder).
  // Only cap it when the source is faster than FPS.
  const srcFps = Number(item.fps) || 0;
  const keepSource = !CONSTANT_FPS && srcFps && srcFps <= FPS + 0.5;
  if (!keepSource) vf.push(`fps=${FPS}`);
  vf.push(ENCODER === 'h264_qsv' ? 'format=nv12' : 'format=yuv420p');

  const encoder =
    ENCODER === 'h264_qsv'
      ? ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-profile:v', 'high', '-look_ahead', '0', '-async_depth', '2', '-forced_idr', '1']
      : ENCODER === 'h264_nvenc'
      ? ['-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'll', '-rc', 'cbr', '-forced-idr', '1']
      : ['-c:v', 'libx264', '-preset', prof.preset, '-tune', prof.tune, '-forced-idr', '1'];

  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-progress', 'pipe:2', '-stats_period', '10',
    ...input(item.path, item, start),
    // YouTube serves video and audio separately: second input for the audio.
    ...(item.audioPath ? input(item.audioPath, item, start) : []),
    '-map', '0:v:0',
    '-fps_mode', 'cfr',
    '-map', item.audioPath ? '1:a:0' : Number.isInteger(item.audioIndex) ? `0:${item.audioIndex}` : '0:a:0?',
    '-vf', vf.join(','),
    ...encoder,
    '-b:v', `${BITRATE}k`, '-maxrate', `${Math.round(BITRATE * 1.5)}k`, '-bufsize', `${Math.round(BITRATE * prof.bufMult)}k`,
    '-bf', '0', ...(prof.fixedGop ? ['-g', String(FPS)] : []), '-force_key_frames', 'expr:gte(t,n_forced*1)',
    '-c:a', 'libopus', '-b:a', '128k', '-ac', '2', '-lfe_mix_level', '1', '-ar', '48000',
    '-sn', '-dn',
    '-f', 'nut', 'pipe:1',
  ];
}

// ---------- playback ----------

function position() {
  if (session) return session.start + (Date.now() - session.startedAt) / 1000;
  return last?.position ?? 0;
}

function clearIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
}

function scheduleIdleLeave() {
  clearIdle();
  idleTimer = setTimeout(() => {
    if (session) return;
    log('Idle for a while, leaving voice.');
    endStream();
    try { streamer.leaveVoice(); } catch {}
    state = 'idle';
  }, IDLE_LEAVE_MS);
}

async function ensureVoice(guildId, channelId) {
  const vc = streamer.voiceConnection;
  if (vc && vc.guildId === guildId && vc.channelId === channelId) return;
  if (vc) {
    endStream();
    try { streamer.leaveVoice(); } catch {}
    await sleep(500);
  }
  log(`Joining voice channel ${channelId} in ${guildId}...`);
  await Promise.race([
    streamer.joinVoice(guildId, channelId),
    sleep(20000).then(() => {
      throw new Error("Couldn't join the voice channel within 20 seconds. Is the streaming account in the server, and allowed to connect and stream there?");
    }),
  ]);
  log('Joined voice.');
}

async function stopCurrent() {
  const s = session;
  if (!s) return;
  session = null;
  s.abort.abort();
  try { s.ff.kill('SIGKILL'); } catch {}
  await sleep(700); // let Discord register the old stream ending
}

async function play(item, guildId, channelId, start = 0) {
  await stopCurrent();
  clearIdle();
  await ensureVoice(guildId, channelId);

  const abort = new AbortController();
  const ff = spawn(FFMPEG, ffmpegArgs(item, start), { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  let progress = {};
  ff.stderr.setEncoding('utf8');
  ff.stderr.on('data', (chunk) => {
    for (const line of chunk.split(/\r?\n/)) {
      const m = line.match(/^(\w+)=(.*)$/);
      if (m) {
        // -progress output: log encode speed every 10s so slowdowns are visible.
        progress[m[1]] = m[2].trim();
        if (m[1] === 'progress') {
          log(`ffmpeg: ${progress.out_time?.split('.')[0] ?? '?'} encoded, speed ${progress.speed ?? '?'}, ${progress.fps ?? '?'} fps`);
          progress = {};
        }
      } else if (line.trim()) {
        stderr = (stderr + line + '\n').slice(-4000);
      }
    }
  });
  const exited = new Promise((resolve) => {
    ff.on('close', (code) => resolve(code));
    ff.on('error', (err) => { stderr += `\n${err.message}`; resolve(-1); });
  });

  stats.reset('video');
  stats.reset('audio');
  const s = { item, guildId, channelId, start, startedAt: Date.now(), abort, ff };
  session = s;
  state = 'playing';
  lastError = null;
  last = { item, guildId, channelId, position: start };
  log(`Playing "${item.title}" from ${Math.round(start)}s in ${guildId}/${channelId}`);

  playStream(ff.stdout, streamer, { type: STREAM_TYPE, format: 'nut' }, abort.signal)
    .then(async () => {
      const code = await exited;
      if (session !== s) return;
      const endPos = s.start + (Date.now() - s.startedAt) / 1000;
      session = null;
      last.position = endPos;
      if (code && code !== 0) {
        state = 'error';
        lastError = `ffmpeg exited with code ${code}: ${stderr.trim().slice(-500)}`;
        log(lastError);
      } else {
        state = 'ended';
        log(`Finished "${item.title}"`);
      }
      scheduleIdleLeave();
    })
    .catch(async (err) => {
      if (abort.signal.aborted || session !== s) return;
      const endPos = s.start + (Date.now() - s.startedAt) / 1000;
      session = null;
      last.position = endPos;
      state = 'error';
      lastError = `${err?.message || err}${stderr ? `\n${stderr.trim().slice(-500)}` : ''}`;
      log('Playback failed:', lastError);
      try { ff.kill('SIGKILL'); } catch {}
      scheduleIdleLeave();
    });
}

// ---------- control server (Senbo talks to this) ----------

const handlers = {
  'GET /status': async () => ({
    state,
    title: (session?.item || last?.item)?.title ?? null,
    itemId: (session?.item || last?.item)?.id ?? null,
    position: Math.round(position()),
    duration: (session?.item || last?.item)?.durationSeconds ?? null,
    guildId: (session || last)?.guildId ?? null,
    channelId: (session || last)?.channelId ?? null,
    error: lastError,
    profile: PROFILES[profile].label,
  }),

  'POST /play': async (b) => {
    if (b?.source && !b.item) {
      log(`Play request: source ${b.source.type}`);
      b.item = await resolveSource(b.source);
      log(`Resolved source -> "${b.item.title}" @ ${b.item.path.slice(0, 80)}${b.item.path.length > 80 ? 'â€¦' : ''}`);
    } else {
      log(`Play request: "${b?.item?.title}"`);
    }
    if (!b?.item?.path || !b.guildId || !b.channelId) {
      throw new Error('item.path (or a resolvable source), guildId and channelId are required');
    }
    await play(b.item, b.guildId, b.channelId, Math.max(0, Number(b.start) || 0));
    return { ok: true };
  },

  'POST /pause': async () => {
    if (state !== 'playing' || !session) throw new Error('Nothing is playing');
    last.position = position();
    await stopCurrent();
    state = 'paused';
    scheduleIdleLeave();
    return { ok: true, position: Math.round(last.position) };
  },

  'POST /resume': async () => {
    if (state !== 'paused' || !last) throw new Error('Nothing is paused');
    await play(last.item, last.guildId, last.channelId, last.position);
    return { ok: true, position: Math.round(last.position) };
  },

  'POST /seek': async (b) => {
    if (!last || !['playing', 'paused'].includes(state)) throw new Error('Nothing is playing');
    let target = b?.to != null ? Number(b.to) : position() + Number(b?.by || 0);
    const dur = last.item.durationSeconds;
    target = Math.max(0, dur ? Math.min(target, dur - 5) : target);
    await play(last.item, last.guildId, last.channelId, target);
    return { ok: true, position: Math.round(target) };
  },

  'POST /profile': async (b) => {
    const name = String(b?.name || '').trim().toUpperCase();
    if (!PROFILES[name]) throw new Error('Profile must be A or B');
    const changed = name !== profile;
    profile = name;
    log(`Profile switched to ${PROFILES[profile].label}`);
    let restarted = false;
    if (changed && state === 'playing' && session) {
      await play(session.item, session.guildId, session.channelId, position());
      restarted = true;
    }
    return { ok: true, profile: PROFILES[profile].label, restarted };
  },

  'POST /stop': async () => {
    await stopCurrent();
    state = 'idle';
    clearIdle();
    endStream();
    try { streamer.leaveVoice(); } catch {}
    return { ok: true };
  },
};

const server = http.createServer(async (req, res) => {
  const send = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (req.headers['x-streamer-secret'] !== SECRET) return send(401, { error: 'unauthorized' });
  const handler = handlers[`${req.method} ${req.url.split('?')[0]}`];
  if (!handler) return send(404, { error: 'not found' });
  try {
    let body = '';
    for await (const chunk of req) body += chunk;
    send(200, await handler(body ? JSON.parse(body) : {}));
  } catch (err) {
    send(400, { error: err?.message || String(err) });
  }
});

streamer.client.on('ready', () => {
  log(`Streamer logged in as ${streamer.client.user.tag}. ffmpeg: ${FFMPEG}, mode: ${STREAM_TYPE}, encoder: ${ENCODER}, profile ${PROFILES[profile].label}, ${CONSTANT_FPS ? `constant ${FPS}fps` : 'source fps'}`);
  server.listen(PORT, '127.0.0.1', () => log(`Control server on 127.0.0.1:${PORT}`));
});

await streamer.client.login(TOKEN);
