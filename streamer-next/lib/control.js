// Playback state + the local HTTP control API Senbo talks to. Discord-specific work (voice, Go Live,
// creating the library's senders) is behind `adapter`, so the tests can drive this exact API.
//
// API (unchanged from v1.7.0, minus the removed `source` resolver):
//   GET  /status  -> {state, title, itemId, position, duration, guildId, channelId, error, profile}
//   POST /play    {item, guildId, channelId, start}
//   POST /pause | /resume | /stop
//   POST /seek    {to} | {by}
//   POST /profile {name: 'A'|'B'}
// Header x-streamer-secret must match.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MediaSession } from './media.js';
import { stats } from './instrument.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param o.log
 * @param o.settings      MediaSession settings
 * @param o.profiles      { A: {...}, B: {...} }
 * @param o.profile       initial profile key
 * @param o.idleLeaveMs
 * @param o.pliMinIntervalMs
 * @param o.adapter       { ensureVoice(guildId, channelId), openOutput(info) -> {video, audio, close()}, endStream(), leaveVoice(), switchDelayMs }
 */
export function createController(o) {
  const { log, adapter } = o;
  let profile = o.profile;
  let state = 'idle'; // idle | playing | paused | ended | error
  let session = null; // { media, item, guildId, channelId, start, ready, output }
  let last = null; // { item, guildId, channelId, position }
  let lastError = null;
  let idleTimer = null;
  let lastForcedKey = 0;

  function position() {
    if (session) return session.media.position;
    return last?.position ?? 0;
  }

  function clearIdle() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
  }

  function scheduleIdleLeave() {
    clearIdle();
    idleTimer = setTimeout(async () => {
      if (state === 'playing') return;
      log('Idle for a while, leaving voice.');
      if (session) {
        if (last) last.position = position();
        await stopCurrent(false);
      }
      adapter.endStream();
      try { adapter.leaveVoice(); } catch {}
      state = 'idle';
    }, o.idleLeaveMs);
    idleTimer.unref?.();
  }

  async function stopCurrent(waitForDiscord = true) {
    const s = session;
    if (!s) return;
    session = null;
    await s.media.stop().catch(() => {});
    try { s.output?.close(); } catch {}
    if (waitForDiscord) await sleep(adapter.switchDelayMs ?? 700); // let Discord register the old stream ending
  }

  async function play(item, guildId, channelId, start = 0) {
    await stopCurrent();
    clearIdle();
    await adapter.ensureVoice(guildId, channelId);

    stats.reset('video');
    stats.reset('audio');
    const media = new MediaSession(item, { start, settings: o.settings, profile: o.profiles[profile], log });
    const s = { media, item, guildId, channelId, start, output: null };
    session = s;
    state = 'playing';
    lastError = null;
    last = { item, guildId, channelId, position: start };
    log(`Playing "${item.title}" from ${Math.round(start)}s in ${guildId}/${channelId}`);

    // Opening runs in the background like the old ffmpeg spawn: /play answers at once and any
    // failure shows up as state "error" in /status (Senbo's watcher retries from there).
    s.ready = (async () => {
      const t0 = performance.now();
      const info = await media.open();
      if (session !== s) throw new Error('superseded');
      log(`Opened in ${Math.round(performance.now() - t0)}ms: ${info.width}x${info.height} @ ${info.fps.toFixed(3)}fps, encoder ${info.encoder}, profile ${o.profiles[profile].label}, audio ${info.hasAudio ? 'yes' : 'no'}`);
      s.output = await adapter.openOutput(info);
      if (session !== s) { try { s.output.close(); } catch {} throw new Error('superseded'); }
      return media.run(s.output);
    })();
    s.ready
      .then(() => {
        if (session !== s) return;
        session = null;
        last.position = media.position;
        state = 'ended';
        log(`Finished "${item.title}"`);
        try { s.output?.close(); } catch {}
        scheduleIdleLeave();
      })
      .catch((err) => {
        if (session !== s) return;
        session = null;
        last.position = media.position;
        state = 'error';
        lastError = `${err?.message || err}`;
        log('Playback failed:', lastError);
        media.stop().catch(() => {});
        try { s.output?.close(); } catch {}
        scheduleIdleLeave();
      });
  }

  /** Waits until the current session has opened (pause/seek right after play). */
  async function opened() {
    const s = session;
    if (!s) return null;
    for (let i = 0; i < 600 && session === s && !s.output && !s.media.done; i++) await sleep(50);
    return session === s ? s : null;
  }

  /** Viewer asked for a keyframe (PLI/FIR). Throttled. */
  function requestKeyframe(ev) {
    const now = performance.now();
    if (!session || state !== 'playing' || now - lastForcedKey < o.pliMinIntervalMs) return false;
    lastForcedKey = now;
    session.media.requestKeyframe(ev?.type || 'pli');
    return true;
  }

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
      profile: o.profiles[profile].label,
    }),

    'POST /play': async (b) => {
      log(`Play request: "${b?.item?.title}"`);
      if (!b?.item?.path || !b.guildId || !b.channelId) {
        throw new Error('item.path, guildId and channelId are required');
      }
      // Subtitles sent inline (Senbo on another machine): write them to a local temp file.
      const sub = b.item.subtitle;
      if (sub?.data) {
        const ext = /^\.[a-z0-9]{2,4}$/i.test(sub.ext || '') ? sub.ext : '.ass';
        const file = path.join(os.tmpdir(), `senbo-sub-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
        fs.writeFileSync(file, Buffer.from(sub.data, 'base64'));
        b.item.subtitle = { path: file };
      }
      await play(b.item, b.guildId, b.channelId, Math.max(0, Number(b.start) || 0));
      return { ok: true };
    },

    'POST /pause': async () => {
      if (state !== 'playing' || !session) throw new Error('Nothing is playing');
      const s = await opened();
      if (!s) throw new Error('Nothing is playing');
      s.media.pause();
      last.position = position();
      state = 'paused';
      scheduleIdleLeave();
      log(`Paused at ${last.position.toFixed(1)}s.`);
      return { ok: true, position: Math.round(last.position) };
    },

    'POST /resume': async () => {
      if (state !== 'paused' || !last) throw new Error('Nothing is paused');
      if (session) {
        session.media.resume();
        state = 'playing';
        clearIdle();
        log(`Resumed at ${position().toFixed(1)}s.`);
      } else {
        await play(last.item, last.guildId, last.channelId, last.position);
      }
      return { ok: true, position: Math.round(last.position) };
    },

    'POST /seek': async (b) => {
      if (!last || !['playing', 'paused'].includes(state)) throw new Error('Nothing is playing');
      let target = b?.to != null ? Number(b.to) : position() + Number(b?.by || 0);
      const dur = last.item.durationSeconds;
      target = Math.max(0, dur ? Math.min(target, dur - 5) : target);
      const s = await opened();
      if (s && !s.media.pumpDone) {
        const t0 = performance.now();
        await s.media.seek(target);
        state = 'playing';
        clearIdle();
        last.position = target;
        log(`Seeked to ${target.toFixed(1)}s in ${Math.round(performance.now() - t0)}ms (same input, no restart).`);
      } else {
        await play(last.item, last.guildId, last.channelId, target);
      }
      return { ok: true, position: Math.round(target) };
    },

    'POST /profile': async (b) => {
      const name = String(b?.name || '').trim().toUpperCase();
      if (!o.profiles[name]) throw new Error('Profile must be A or B');
      const changed = name !== profile;
      profile = name;
      log(`Profile switched to ${o.profiles[profile].label}`);
      let restarted = false;
      if (changed && session) {
        const s = await opened();
        if (s && !s.media.pumpDone) {
          await s.media.setProfile(o.profiles[profile]); // new video encoder, same input and position
          restarted = state === 'playing';
        }
      }
      return { ok: true, profile: o.profiles[profile].label, restarted };
    },

    'POST /stop': async () => {
      await stopCurrent();
      state = 'idle';
      clearIdle();
      adapter.endStream();
      try { adapter.leaveVoice(); } catch {}
      return { ok: true };
    },
  };

  // Run state-changing calls one at a time, so button spam can't start two pipelines at once.
  let chain = Promise.resolve();
  const serial = (fn) => (b) => {
    const p = chain.then(() => fn(b));
    chain = p.catch(() => {});
    return p;
  };
  for (const k of Object.keys(handlers)) if (!k.startsWith('GET ')) handlers[k] = serial(handlers[k]);

  function createServer(secret) {
    return http.createServer(async (req, res) => {
      const send = (code, obj) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (req.headers['x-streamer-secret'] !== secret) return send(401, { error: 'unauthorized' });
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
  }

  function pipelineStats() {
    const m = session?.media;
    if (!m || !m.video) return '';
    const c = m.counters;
    const ra = m.inputs.map((i) => Math.max(...[...i.wanted].map((x) => i.queuedSec(x))).toFixed(1)).join('/');
    return `enc ${m.encoderName} ${o.profiles[profile].label}, send buffer v ${m.queuedMs('video')}ms a ${m.queuedMs('audio')}ms, read-ahead ${ra}s, IDR scheduled ${c.scheduledIdr} on-request ${c.forcedIdr}`;
  }

  return {
    handlers,
    createServer,
    requestKeyframe,
    pipelineStats,
    get state() { return state; },
    get session() { return session; },
  };
}
