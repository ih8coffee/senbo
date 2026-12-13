import fs from 'node:fs';
// In-process media pipeline: input(s) -> decode -> filter -> encode (H.264 + Opus) -> paced sender.
//
//   Input ──reader (read-ahead)──> Track.decoder ─> Track.filter ─> encoder ─> send queue ─> feeder ─> sink
//
// One MediaSession plays one item. It owns the demuxer(s), decoders, filters and encoders, and
// writes encoded packets into two Writables (the streaming library's VideoStream/AudioStream in
// production, a recorder in the tests), which do the real-time pacing and A/V sync.
//
// Timelines:
//   media time  - seconds into the item (container start_time removed)
//   output time - seconds on the encoder/sender clock; only ever moves forward
// Every seek starts a "segment" {T, B}: media time T is played at output time B. Pause/resume does
// not touch the timelines at all; the feeders just stop writing.
import {
  Demuxer, Decoder, Encoder, FilterAPI, Packet, Rational, Frame,
  AV_NOPTS_VALUE, AVMEDIA_TYPE_VIDEO, AVMEDIA_TYPE_AUDIO, AVSEEK_FLAG_BACKWARD,
  AVERROR_EOF, AVERROR_EAGAIN, AV_PIX_FMT_NV12, AV_PIX_FMT_YUV420P, FFmpegError,
} from 'node-av';

const INT64_MIN = -(2n ** 63n);
const DISCONT_SEC = 10; // like ffmpeg's dts_delta_threshold

export const isNet = (src) => /^https?:\/\//i.test(src);
export const isGoogleVideo = (src) => /googlevideo\.com/i.test(src);
// HLS-only demuxer options. Never pass them for googlevideo or local files.
export const isHls = (src) => isNet(src) && !isGoogleVideo(src);

/** Demuxer (avformat) options for one input, mirroring the old ffmpeg CLI input() flags. */
export function inputOptions(src, item) {
  const o = {};
  if (isNet(src)) {
    Object.assign(o, {
      reconnect: '1', reconnect_on_network_error: '1', reconnect_streamed: '1', reconnect_delay_max: '5',
      // a dead connection must error out instead of blocking a worker thread forever
      rw_timeout: '15000000',
    });
    if (item.headers) o.headers = String(item.headers).replace(/\r?\n?$/, '\r\n');
  }
  // YouTube (googlevideo) throttles open-ended downloads and doesn't advertise seeking:
  // ask in 10 MB pieces and seek with byte ranges.
  if (isGoogleVideo(src)) Object.assign(o, { seekable: '1', request_size: '10485760' });
  if (isHls(src)) Object.assign(o, { allowed_extensions: 'ALL', allowed_segment_extensions: 'ALL', extension_picky: '0' });
  return o;
}

// Escapes a file path for the subtitles filter (filter option value, then filtergraph).
export function escapeFilterPath(p) {
  let s = p.replace(/\\/g, '/');
  s = s.replace(/[\\':]/g, (m) => '\\' + m);
  s = s.replace(/[\\'[\],;]/g, (m) => '\\' + m);
  return s;
}

/** 23.976 -> {24000,1001}, 29.97 -> {30000,1001}, 25 -> {25,1}. */
export function toRational(fps) {
  if (fps && typeof fps === 'object' && fps.num > 0 && fps.den > 0) return { num: fps.num, den: fps.den };
  const f = Number(fps);
  if (!(f > 0)) return null;
  for (const base of [24, 30, 48, 60, 120]) if (Math.abs(f - (base * 1000) / 1001) < 0.01) return { num: base * 1000, den: 1001 };
  if (Math.abs(f - Math.round(f)) < 0.01) return { num: Math.round(f), den: 1 };
  return { num: Math.round(f * 1000), den: 1000 };
}
const rv = (r) => r.num / r.den;
const sec = (ts, tb) => (Number(ts) * tb.num) / tb.den;

// ---------------------------------------------------------------------------------------------
// Input: one demuxer with a background reader and a bounded read-ahead per stream.

export class Input {
  constructor(url, item, { readaheadSec = 5, maxBytes = 256 * 1024 * 1024, log = () => {} } = {}) {
    this.url = url;
    this.item = item;
    this.readaheadSec = readaheadSec;
    this.maxBytes = maxBytes;
    this.log = log;
    this.wanted = new Set();
    this.queues = new Map(); // streamIndex -> Packet[]
    this.bytes = 0;
    this.eof = false;
    this.error = null;
    this.waiters = 0;
    this._wake = null;
    this._dataWaiters = [];
    this.reader = null;
    this.stopReader = false;
    this.closed = false;
    this.aborted = false;
    this.lastDts = new Map(); // streamIndex -> last packet dts read (stream time base)
    this.skipUntil = new Map(); // after a background reconnect: drop packets already read
    this.reconnects = 0;
  }

  /** Makes waiting next() calls return null at once (session stop). */
  abort() {
    this.aborted = true;
    this.stopReader = true;
    if (this._wake) this._wake();
    this._notifyData();
  }

  async open() {
    const t0 = performance.now();
    this.demuxer = await Demuxer.open(this.url, { options: inputOptions(this.url, this.item) });
    this.fc = this.demuxer.getFormatContext();
    const st = this.fc.startTime;
    this.startSec = st === AV_NOPTS_VALUE ? 0 : Number(st) / 1e6;
    this.openMs = Math.round(performance.now() - t0);
    return this;
  }

  get streams() { return this.fc.streams; }

  want(index) { this.wanted.add(index); this.queues.set(index, []); }

  queuedSec(index) {
    const q = this.queues.get(index);
    if (!q || q.length < 2) return 0;
    const a = q[0], b = q[q.length - 1];
    const ta = a.dts !== AV_NOPTS_VALUE ? a.dts : a.pts;
    const tb = b.dts !== AV_NOPTS_VALUE ? b.dts : b.pts;
    if (ta === AV_NOPTS_VALUE || tb === AV_NOPTS_VALUE) return 0;
    return sec(tb - ta, a.timeBase);
  }

  _full() {
    if (this.bytes > this.maxBytes) return true;
    let min = Infinity;
    for (const i of this.wanted) min = Math.min(min, this.queuedSec(i));
    return min >= this.readaheadSec;
  }

  _startReader() {
    if (this.reader || this.eof || this.closed) return;
    this.stopReader = false;
    this.reader = (async () => {
      try {
        while (!this.stopReader && !this.closed) {
          if (this._full() && this.waiters === 0) {
            await new Promise((r) => { this._wake = r; });
            this._wake = null;
            continue;
          }
          const pkt = new Packet();
          pkt.alloc();
          const ret = await this.fc.readFrame(pkt);
          if (ret < 0) {
            pkt.free();
            if (ret === AVERROR_EAGAIN) { await new Promise((r) => setTimeout(r, 10)); continue; }
            if (!FFmpegError.is(ret, AVERROR_EOF)) {
              // A network input that died (e.g. during a long pause): reconnect right away, in
              // the background, while the read-ahead keeps playback going.
              if (isNet(this.url) && this.reconnects < 3 && !this.stopReader && (await this._reconnect(new FFmpegError(ret)))) continue;
              this.error = new FFmpegError(ret);
            }
            this.eof = true;
            break;
          }
          if (!this.wanted.has(pkt.streamIndex) || this.stopReader) { pkt.free(); continue; }
          const skip = this.skipUntil.get(pkt.streamIndex);
          if (skip !== undefined) {
            if (pkt.dts !== AV_NOPTS_VALUE && pkt.dts <= skip) { pkt.free(); continue; }
            this.skipUntil.delete(pkt.streamIndex);
          }
          if (pkt.dts !== AV_NOPTS_VALUE) this.lastDts.set(pkt.streamIndex, pkt.dts);
          pkt.timeBase = this.fc.streams[pkt.streamIndex].timeBase;
          this.queues.get(pkt.streamIndex).push(pkt);
          this.bytes += pkt.size;
          this._notifyData();
        }
      } catch (e) {
        this.error = e;
        this.eof = true;
      } finally {
        this.reader = null;
        this._notifyData();
      }
    })();
  }

  /** Reopen and continue right after the last packet read (no decoder reset needed). */
  async _reconnect(err) {
    this.reconnects++;
    // the packet read just before the failure may be truncated: drop it and read it again
    for (const i of this.wanted) {
      const q = this.queues.get(i);
      if (q.length < 2) continue;
      const p = q.pop();
      this.bytes -= p.size;
      p.free();
      const t = q[q.length - 1];
      if (t.dts !== AV_NOPTS_VALUE) this.lastDts.set(i, t.dts);
    }
    let resume = Infinity;
    for (const i of this.wanted) {
      const d = this.lastDts.get(i);
      if (d !== undefined) resume = Math.min(resume, sec(d, this.fc.streams[i].timeBase) - this.startSec);
    }
    if (!Number.isFinite(resume)) resume = 0;
    this.log(`Input read failed (${err.message}); reconnecting in the background at ${resume.toFixed(1)}s (read-ahead keeps playing).`);
    try {
      try { await this.demuxer.close(); } catch {}
      await this.open();
      const ts = BigInt(Math.round((resume + this.startSec) * 1e6));
      const ret = await this.fc.seekFile(-1, INT64_MIN, ts, ts, 0);
      if (ret < 0) throw new FFmpegError(ret);
      this.skipUntil = new Map(this.lastDts);
      this.log('Input reconnected.');
      return true;
    } catch (e) {
      this.log(`Background reconnect failed: ${e?.message || e}`);
      return false;
    }
  }

  _notifyData() {
    const w = this._dataWaiters;
    this._dataWaiters = [];
    for (const r of w) r();
  }

  /** Next packet of a stream; null at end of input. Throws if the input failed. */
  async next(index) {
    const q = this.queues.get(index);
    for (;;) {
      if (this.aborted) return null;
      if (q.length) {
        const p = q.shift();
        this.bytes -= p.size;
        if (this._wake) this._wake();
        return p;
      }
      if (this.eof) {
        if (this.error) throw this.error;
        return null;
      }
      this._startReader();
      this.waiters++;
      if (this._wake) this._wake();
      await new Promise((r) => this._dataWaiters.push(r));
      this.waiters--;
    }
  }

  async _haltReader() {
    this.stopReader = true;
    if (this._wake) this._wake();
    if (this.reader) await this.reader;
  }

  _clear() {
    for (const q of this.queues.values()) { for (const p of q) p.free(); q.length = 0; }
    this.bytes = 0;
  }

  /** Seek so that the next packets start at the keyframe at or before media time t (seconds). */
  async seek(t) {
    await this._haltReader();
    this._clear();
    this.eof = false;
    this.error = null;
    this.skipUntil.clear();
    this.lastDts.clear();
    const ts = BigInt(Math.round((t + this.startSec) * 1e6));
    let ret = await this.fc.seekFile(-1, INT64_MIN, ts, ts, 0);
    if (ret < 0) ret = await this.fc.seekFrame(-1, ts, AVSEEK_FLAG_BACKWARD);
    if (ret < 0) this.log(`Seek to ${t.toFixed(2)}s failed on ${this.url.slice(0, 60)} (${new FFmpegError(ret).message}); continuing from where it is.`);
    this._startReader();
    return ret;
  }

  /** Close and open again (a network input that died during a long pause). */
  async reopen() {
    await this._haltReader();
    this._clear();
    try { await this.demuxer.close(); } catch {}
    this.eof = false;
    this.error = null;
    await this.open();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this._haltReader();
    this._clear();
    try { await this.demuxer?.close(); } catch {}
  }
}

// ---------------------------------------------------------------------------------------------
// Probe: English audio track + source frame rate, from the already opened input.

const isEng = (s) => /^(en|eng|english)$/i.test(s.lang) || /english/i.test(s.title);

export function probeStreams(input, item, log) {
  const streams = input.streams;
  const meta = (s) => {
    const m = s.metadata?.getAll?.() || {};
    return { index: s.index, lang: m.language || '', title: m.title || '' };
  };
  const v = streams.find((s) => s.codecpar.codecType === AVMEDIA_TYPE_VIDEO && !(s.disposition & 0x400 /* attached pic */));
  if (v && !item.fps) {
    const r = v.rFrameRate?.num > 0 ? v.rFrameRate : v.avgFrameRate;
    if (r?.num > 0 && r.den > 0) item.fps = r.num / r.den;
    if (r?.num > 0 && r.den > 0) item._fpsRational = { num: r.num, den: r.den };
  }
  const audio = streams.filter((s) => s.codecpar.codecType === AVMEDIA_TYPE_AUDIO).map(meta);
  let eng = null;
  if (!item.audioPath && !Number.isInteger(item.audioIndex)) {
    eng = audio.find((s) => isEng(s) && !/commentary/i.test(s.title)) || audio.find(isEng) || null;
    if (eng) item.audioIndex = eng.index;
    log(`Probe: ${item.fps ? Number(item.fps).toFixed(3) + 'fps' : 'fps ?'}, ${audio.length} audio track(s), ${eng ? `English = stream ${eng.index}` : 'no English tag, using first'}`);
  }
  return { video: v, audioTracks: audio, english: eng };
}

// ---------------------------------------------------------------------------------------------
// Encoders

/** Video encoder settings for an encoder name + profile (same flags as the old ffmpeg args). */
export function videoEncoderConfig(name, prof, s) {
  const common = {
    bitrate: `${s.bitrateK}k`,
    maxRate: `${Math.round(s.bitrateK * 1.5)}k`,
    bufSize: `${Math.round(s.bitrateK * prof.bufMult)}k`,
    maxBFrames: 0,
    ...(prof.fixedGop ? { gopSize: s.gop } : {}),
  };
  if (name === 'h264_qsv') {
    return { name, pixFmt: 'nv12', ...common, options: { preset: 'veryfast', profile: 'high', look_ahead: 0, async_depth: 2, forced_idr: 1 } };
  }
  if (name === 'h264_nvenc') {
    return { name, pixFmt: 'yuv420p', ...common, options: { preset: 'p4', tune: 'll', rc: 'cbr', 'forced-idr': 1 } };
  }
  return {
    name: 'libx264', pixFmt: 'yuv420p', ...common,
    options: { preset: prof.preset, tune: prof.tune, 'forced-idr': 1, ...(s.x264Params ? { 'x264-params': s.x264Params } : {}) },
  };
}

export async function createVideoEncoder(cfg, fps) {
  const { name, pixFmt, options, ...rest } = cfg;
  return Encoder.create(name, {
    ...rest,
    options,
    preserveFramePictType: false, // decoded I/P/B hints must not drive our GOP; requestKeyframe() still works
    configure: (ctx) => {
      ctx.framerate = new Rational(fps.num, fps.den);
      ctx.timeBase = new Rational(fps.den, fps.num);
    },
  });
}

export async function createAudioEncoder() {
  // maxGapFill 0: a timestamp gap is a jump, never a burst of late silence
  return Encoder.create('libopus', { bitrate: '128k', audioFrameBuffer: { maxGapFill: 0 } });
}

/**
 * Checks once that a hardware encoder really opens on this machine (encodes one small frame).
 * Returns the encoder name to use; falls back to libx264 and logs why.
 */
const encoderCheck = new Map();
export async function resolveEncoderName(name, log) {
  if (name === 'libx264') return name;
  if (encoderCheck.has(name)) return encoderCheck.get(name);
  let ok = false;
  let why = '';
  try {
    const pixFmt = name === 'h264_qsv' ? AV_PIX_FMT_NV12 : AV_PIX_FMT_YUV420P;
    const enc = await Encoder.create(name, { bitrate: '1000k', maxBFrames: 0, configure: (ctx) => { ctx.framerate = new Rational(30, 1); ctx.timeBase = new Rational(1, 30); } });
    const f = new Frame();
    f.alloc();
    f.width = 320; f.height = 192; f.format = pixFmt;
    f.allocBuffer();
    f.timeBase = new Rational(1, 30);
    f.pts = 0n;
    const pk = [...(await enc.encodeAll(f)), ...(await enc.encodeAll(null))];
    ok = pk.length > 0;
    for (const p of pk) p.free();
    f.free();
    enc.close();
    if (!ok) why = 'no packets came out';
  } catch (e) {
    why = e?.message || String(e);
  }
  const use = ok ? name : 'libx264';
  if (!ok) log(`Encoder ${name} is not usable here (${why}); falling back to libx264.`);
  else log(`Encoder ${name} checked OK.`);
  encoderCheck.set(name, use);
  return use;
}

// ---------------------------------------------------------------------------------------------
// Annex B helpers: make sure every IDR carries SPS/PPS (the library needs in-band parameter sets)
// and drop access unit delimiters (the library strips them too).

function nalUnits(buf) {
  const out = [];
  let i = 0;
  let start = -1;
  while (i + 2 < buf.length) {
    if (buf[i] === 0 && buf[i + 1] === 0 && (buf[i + 2] === 1 || (buf[i + 2] === 0 && buf[i + 3] === 1))) {
      const sc = buf[i + 2] === 1 ? 3 : 4;
      if (start >= 0) out.push(buf.subarray(start, i));
      start = i + sc;
      i += sc;
    } else i++;
  }
  if (start >= 0) out.push(buf.subarray(start));
  return out;
}
const SC = Buffer.from([0, 0, 0, 1]);

export class H264Fixer {
  constructor() { this.sps = null; this.pps = null; }
  fix(data) {
    const nals = nalUnits(data);
    let hasSps = false, idr = false, aud = false;
    for (const n of nals) {
      const t = n[0] & 0x1f;
      if (t === 7) { hasSps = true; this.sps = Buffer.from(n); }
      else if (t === 8) this.pps = Buffer.from(n);
      else if (t === 5) idr = true;
      else if (t === 9) aud = true;
    }
    if (!aud && (hasSps || !idr || !this.sps || !this.pps)) return { data, idr };
    const keep = nals.filter((n) => (n[0] & 0x1f) !== 9);
    const parts = idr && !hasSps && this.sps && this.pps ? [this.sps, this.pps, ...keep] : keep;
    return { data: Buffer.concat(parts.flatMap((n) => [SC, n])), idr };
  }
}

// ---------------------------------------------------------------------------------------------
// MediaSession

export class MediaSession {
  /**
   * @param item     {id,title,path,audioPath?,headers?,subtitle?,audioIndex?,fps?,durationSeconds?}
   * @param opts     { start, settings, profile, sink:{video,audio} (Writables), log, onKeyframeOut? }
   * settings: { height, fps, constantFps, bitrateK, keyframeSec, sendBufferMs, readaheadSec, encoder }
   */
  constructor(item, opts) {
    this.item = item;
    this.start = Math.max(0, Number(opts.start) || 0);
    this.s = opts.settings;
    this.profile = opts.profile;
    this.log = opts.log || (() => {});
    this.sink = null;
    this.tracks = [];
    this.inputs = [];
    this.q = { video: [], audio: [] };
    this.paused = false;
    this.stopped = false;
    this.request = null;
    this._pumpWaiter = null;
    this._feedWaiters = { video: null, audio: null };
    this.seg = { T: this.start, B: 0 };
    this.lastSentVideoOut = -1;
    this.nextKeyAt = 0;
    this.encoderName = null;
    this.counters = { framesIn: 0, framesOut: 0, encFrames: 0, forcedIdr: 0, scheduledIdr: 0, keyReqs: 0, reopens: 0, discont: 0, dropped: 0 };
    this._keyReq = null; // { at, frame } of a pending on-demand keyframe
    this.keyLatency = []; // encoder frames from request to IDR out
    this.feedIdle = { video: true, audio: true };
    this.resetTiming = { video: true, audio: true };
    this._origin = null;
    this.atEnd = false;
    this.pumpDone = false;
    this.done = null;
    this._stopP = new Promise((r) => { this._stopResolve = r; });
  }

  get position() {
    const p = this.lastSentVideoOut >= this.seg.B ? this.seg.T + (this.lastSentVideoOut - this.seg.B) : this.seg.T;
    return Math.max(0, p);
  }

  queuedMs(kind) {
    const q = this.q[kind];
    if (!q.length) return 0;
    return Math.round((q[q.length - 1].outSec - q[0].outSec) * 1000 + q[q.length - 1].frametime);
  }

  // ---- setup ----

  async open() {
    const { item, s } = this;
    const main = await new Input(item.path, item, { readaheadSec: s.readaheadSec, log: this.log }).open();
    this.inputs.push(main);
    const pr = probeStreams(main, item, this.log);
    if (!pr.video) throw new Error('No video stream in media');
    let audioInput = main;
    let aStream = null;
    if (item.audioPath) {
      audioInput = await new Input(item.audioPath, item, { readaheadSec: s.readaheadSec, log: this.log }).open();
      this.inputs.push(audioInput);
      aStream = audioInput.streams.find((x) => x.codecpar.codecType === AVMEDIA_TYPE_AUDIO) || null;
    } else if (Number.isInteger(item.audioIndex)) {
      aStream = main.streams[item.audioIndex] || null;
      if (aStream && aStream.codecpar.codecType !== AVMEDIA_TYPE_AUDIO) aStream = null;
    } else {
      aStream = main.streams.find((x) => x.codecpar.codecType === AVMEDIA_TYPE_AUDIO) || null;
    }

    // output frame rate: constant STREAM_FPS, or the source rate when it is not faster than that
    const srcFps = item._fpsRational || toRational(item.fps);
    const keepSource = !s.constantFps && srcFps && rv(srcFps) <= s.fps + 0.5;
    this.outFps = keepSource ? srcFps : { num: s.fps, den: 1 };

    const vpar = pr.video.codecpar;
    this.outHeight = s.height;
    this.outWidth = vpar.width && vpar.height ? Math.round((vpar.width * s.height) / vpar.height / 2) * 2 : Math.round((s.height * 16) / 9 / 2) * 2;

    this.encoderName = await resolveEncoderName(s.encoder, this.log);
    const track = (kind, input, index) => ({ kind, input, index, get stream() { return this.input.streams[this.index]; } });
    const vt = track('video', main, pr.video.index);
    this.tracks.push(vt);
    main.want(pr.video.index);
    if (aStream) {
      const at = track('audio', audioInput, aStream.index);
      this.tracks.push(at);
      audioInput.want(aStream.index);
    }
    for (const tr of this.tracks) { tr.producedOut = 0; tr.done = false; }
    this.video = vt;
    this.audio = this.tracks.find((t) => t.kind === 'audio') || null;
    this.h264 = new H264Fixer();
    this.video.encoder = await createVideoEncoder(videoEncoderConfig(this.encoderName, this.profile, this._encSettings()), this.outFps);
    if (this.audio) this.audio.encoder = await createAudioEncoder();
    await this._startSegment(this.start, 0, { seekInputs: this.start > 0 });
    return { width: this.outWidth, height: this.outHeight, fps: rv(this.outFps), hasAudio: !!this.audio, encoder: this.encoderName };
  }

  _encSettings() {
    return { bitrateK: this.s.bitrateK, gop: this.s.fps, x264Params: this.s.x264Params };
  }

  _videoFilterDesc() {
    const { item } = this;
    const vf = [];
    // A subtitle file written on another machine (Senbo on the laptop, streamer on the desktop)
    // isn't reachable here: play without burned-in subtitles instead of failing.
    if (item.subtitle?.path && !/^https?:\/\//i.test(item.subtitle.path) && !fs.existsSync(item.subtitle.path)) {
      if (!item._subWarned) { item._subWarned = true; this.log?.(`Subtitle file not found on this machine (${item.subtitle.path}); playing without subtitles.`); }
    } else if (item.subtitle) {
      const file = item.subtitle.path || item.path;
      let sub = `subtitles=filename=${escapeFilterPath(file)}`;
      if (!item.subtitle.path && Number.isInteger(item.subtitle.si)) sub += `:si=${item.subtitle.si}`;
      vf.push(sub); // frames carry media time, so no setpts shifting is needed after a seek
    }
    vf.push(`scale=-2:${this.outHeight}`);
    vf.push(`fps=${this.outFps.num}/${this.outFps.den}`);
    vf.push(this.encoderName === 'h264_qsv' ? 'format=nv12' : 'format=yuv420p');
    return vf.join(',');
  }

  async _makeDecoderAndFilter(tr) {
    try { tr.decoder?.close(); } catch {}
    try { tr.filter?.close(); } catch {}
    // like the ffmpeg CLI: skip a corrupt packet instead of failing the whole playback
    tr.decoder = await Decoder.create(tr.stream, { exitOnError: false });
    tr.filter = FilterAPI.create(
      tr.kind === 'video'
        ? this._videoFilterDesc()
        : 'aresample=osr=48000:ochl=stereo:osf=flt:lfe_mix_level=1,aformat=sample_fmts=flt:sample_rates=48000:channel_layouts=stereo'
    );
  }

  /** Start a segment: media time T plays at output time B (at or after minB). */
  async _startSegment(T, minB, { seekInputs = true, reopen = false } = {}) {
    // Make B - T a whole number of output frames: the fps filter puts video on a grid of media
    // time, so audio and video then get exactly the same offset (no half-frame rounding skew).
    const { num, den } = this.outFps;
    const frames = Math.ceil(((minB - T) * num) / den - 1e-9);
    const B = T + (frames * den) / num;
    for (const inp of this.inputs) {
      if (reopen && isNet(inp.url)) {
        await inp.reopen();
      }
      if (seekInputs || reopen) await inp.seek(T);
    }
    for (const tr of this.tracks) {
      await this._makeDecoderAndFilter(tr);
      tr.offset = B - T; // output = continuous media + offset
      tr.shift = 0; // continuous media = media + shift (changes on timestamp discontinuities)
      tr.expectedNext = null;
      tr.dropUntil = T;
      tr.done = false;
      tr.decEof = false;
    }
    if (this.audio) {
      // fresh Opus encoder: its frame buffer would otherwise "smooth" the jump for 0.2 s
      if (this.audio.encoder && (this.audio.flushed || minB > 0)) { try { this.audio.encoder.close(); } catch {} this.audio.encoder = await createAudioEncoder(); }
      this.audio.flushed = false;
    }
    if (this.video.flushed) {
      try { this.video.encoder.close(); } catch {}
      this.video.encoder = await createVideoEncoder(videoEncoderConfig(this.encoderName, this.profile, this._encSettings()), this.outFps);
      this.video.flushed = false;
    }
    this.seg = { T, B };
    this.segFirstPts = minB > 0 ? null : undefined; // undefined = nothing to drop
    if (minB > 0) this.video.encoder.requestKeyframe();
    this.nextKeyAt = B + this.s.keyframeSec;
  }

  // ---- run ----

  /** Starts pumping into the sink. Resolves {ended:true} at the end, rejects on failure. */
  run(sink) {
    this.sink = sink;
    const pump = this._pump();
    // a pump failure must also stop the feeders
    pump.catch(() => { this.stopped = true; this._stopResolve(); this._wakeFeeders(); });
    const feeders = Promise.all([this._feed('video'), this.audio && sink.audio ? this._feed('audio') : Promise.resolve()]);
    this.finished = Promise.all([pump, feeders]).then(() => ({ ended: !this.stopped }));
    this.done = this.finished.finally(() => {
      this.stopped = true;
      // closing can wait on a blocked network read (rw_timeout); never make callers wait for it
      this._closeAll().catch(() => {});
    });
    return this.done;
  }

  _wakePump() { const w = this._pumpWaiter; this._pumpWaiter = null; if (w) w(); }
  _wakeFeeders() { for (const k of ['video', 'audio']) { const w = this._feedWaiters[k]; this._feedWaiters[k] = null; if (w) w(); } }
  _waitPump(ms = 200) { return new Promise((r) => { this._pumpWaiter = r; setTimeout(r, ms); }); }

  async _pump() {
    try {
      while (!this.stopped) {
        if (this.request) { await this._handleRequest(); continue; }
        const live = this.tracks.filter((t) => !t.done);
        if (!live.length) {
          // end of item: stay responsive to a late seek until everything queued has been sent
          if (!this.atEnd) { this.atEnd = true; this._wakeFeeders(); } // wake only on the transition
          if (!this.q.video.length && !this.q.audio.length && this.feedIdle.video && this.feedIdle.audio) break;
          await this._waitPump();
          continue;
        }
        this.atEnd = false;
        const tr = live.reduce((a, b) => (b.producedOut < a.producedOut ? b : a));
        if (this.queuedMs(tr.kind) >= this.s.sendBufferMs) { await this._waitPump(); continue; }
        await this._step(tr);
      }
    } catch (e) {
      if (!this.stopped) throw e;
    } finally {
      this.pumpDone = true;
      this._wakeFeeders();
    }
  }

  async _step(tr) {
    let pkt;
    try {
      pkt = await tr.input.next(tr.index);
    } catch (e) {
      if (isNet(tr.input.url) && (this.counters.reopens < 3)) {
        this.counters.reopens++;
        const at = this.position;
        this.log(`Input failed (${e?.message || e}); reopening at ${at.toFixed(1)}s.`);
        await this._seekNow(at, { reopen: true });
        return;
      }
      throw e;
    }
    if (pkt === null) {
      // An HTTP source that ends far before its known duration died: reopen once where we are.
      const dur = Number(this.item.durationSeconds) || 0;
      const at = tr.expectedNext != null ? tr.expectedNext - tr.shift : this.position;
      if (isNet(tr.input.url) && dur > 0 && at < dur - 10 && this.counters.reopens < 3) {
        this.counters.reopens++;
        this.log(`Input ended early at ${at.toFixed(1)}s of ${dur}s; reopening.`);
        await this._seekNow(this.position, { reopen: true });
        return;
      }
      await this._decode(tr, null);
      if (!tr.flushed) await this._encode(tr, null);
      tr.done = true;
      return;
    }
    await this._decode(tr, pkt);
  }

  async _decode(tr, pkt) {
    const frames = await tr.decoder.decodeAll(pkt);
    pkt?.free();
    for (const f of frames) await this._frame(tr, f);
    if (pkt === null) {
      const rest = await tr.filter.processAll(null).catch(() => []);
      for (const o of rest) await this._filtered(tr, o);
    }
  }

  async _frame(tr, f) {
    const tb = f.timeBase;
    let ts = f.pts !== AV_NOPTS_VALUE ? f.pts : f.bestEffortTimestamp;
    let mediaSec;
    if (ts === AV_NOPTS_VALUE) {
      if (tr.expectedNext == null) { f.free(); return; }
      mediaSec = tr.expectedNext - tr.shift;
    } else mediaSec = sec(ts, tb) - tr.input.startSec;
    const durSec = tr.kind === 'audio'
      ? f.nbSamples / (f.sampleRate || 48000)
      : (f.duration > 0n ? sec(f.duration, tb) : 1 / rv(this.outFps));

    // accurate seek: drop what decodes before the target
    if (tr.dropUntil != null) {
      const before = tr.kind === 'audio' ? mediaSec + durSec <= tr.dropUntil + 1e-6 : mediaSec < tr.dropUntil - durSec / 2;
      if (before) { this.counters.dropped++; f.free(); return; }
      tr.dropUntil = null;
    }
    let cont = mediaSec + tr.shift;
    if (tr.expectedNext != null && Math.abs(cont - tr.expectedNext) > DISCONT_SEC) {
      this.counters.discont++;
      this.log(`${tr.kind}: timestamp jump of ${(cont - tr.expectedNext).toFixed(1)}s, keeping playback continuous.`);
      tr.shift = tr.expectedNext - mediaSec;
      cont = tr.expectedNext;
    }
    tr.expectedNext = cont + durSec;
    this.counters.framesIn++;
    f.pts = BigInt(Math.round((cont * tb.den) / tb.num));
    const outs = await tr.filter.processAll(f);
    f.free();
    for (const o of outs) await this._filtered(tr, o);
  }

  async _filtered(tr, o) {
    const outSec = sec(o.pts, o.timeBase) + tr.offset;
    if (tr.kind === 'video') {
      o.pts = BigInt(Math.round((outSec * this.outFps.num) / this.outFps.den));
      o.timeBase = new Rational(this.outFps.den, this.outFps.num);
      if (this.segFirstPts === null) this.segFirstPts = o.pts; // first frame of this segment
      if (outSec + 1e-6 >= this.nextKeyAt) {
        this.video.encoder.requestKeyframe();
        this.counters.scheduledIdr++;
        this.nextKeyAt = outSec + this.s.keyframeSec;
      }
      if (this._keyReq && this._keyReq.frame == null) this._keyReq.frame = this.counters.encFrames;
      this.counters.encFrames++;
    } else {
      o.pts = BigInt(Math.round(outSec * 48000));
      o.timeBase = new Rational(1, 48000);
    }
    this.counters.framesOut++;
    // output time fed into the encoder so far (packets can lag far behind: x264 lookahead)
    tr.fedOut = Math.max(tr.fedOut || 0, outSec + (tr.kind === 'video' ? this.outFps.den / this.outFps.num : o.nbSamples / 48000));
    await this._encode(tr, o);
    o.free();
  }

  async _encode(tr, frame) {
    const pkts = await tr.encoder.encodeAll(frame);
    if (frame === null) tr.flushed = true;
    for (const p of pkts) {
      const tb = p.timeBase && p.timeBase.num ? p.timeBase : (tr.kind === 'video' ? new Rational(this.outFps.den, this.outFps.num) : new Rational(1, 48000));
      const duration = p.duration > 0n ? p.duration : (tr.kind === 'video' ? 1n : 960n);
      let data = Buffer.from(p.data);
      let key = p.isKeyframe;
      if (tr.kind === 'video') {
        const fx = this.h264.fix(data);
        data = fx.data;
        key = key || fx.idr;
        if (key && this._keyReq) {
          this.keyLatency.push({ frames: this.counters.encFrames - 1 - (this._keyReq.frame ?? this.counters.encFrames - 1), ms: Math.round(performance.now() - this._keyReq.at), reason: this._keyReq.reason });
          this._keyReq = null;
        }
      }
      const outSec = sec(p.pts, tb);
      if (tr.kind === 'video' && this.segFirstPts != null && p.pts < this.segFirstPts) {
        // frames from before the seek that were still inside the encoder (x264 lookahead /
        // frame threads): drop them, the requested IDR follows
        this.counters.staleDropped = (this.counters.staleDropped || 0) + 1;
        p.free();
        continue;
      }
      const frametime = (Number(duration) * tb.num * 1000) / tb.den;
      this.q[tr.kind].push({
        data, pts: p.pts, duration, timeBase: { num: tb.num, den: tb.den }, key, outSec, frametime, seg: this.seg,
        free() {},
      });
      tr.producedOut = Math.max(tr.producedOut, outSec + frametime / 1000);
      p.free();
    }
    if (pkts.length) this._wakeFeeders();
  }

  async _feed(kind) {
    const stream = this.sink[kind];
    const q = this.q[kind];
    for (;;) {
      if (this.stopped) break;
      if (this.paused || !q.length) {
        const wasIdle = this.feedIdle[kind];
        this.feedIdle[kind] = !q.length;
        if (!q.length && this.pumpDone) break;
        // tell the pump once when this feeder runs dry at the end (never ping-pong wake-ups)
        if (!wasIdle && !q.length && this.atEnd) this._wakePump();
        await new Promise((r) => { this._feedWaiters[kind] = r; setTimeout(r, 100); });
        continue;
      }
      this.feedIdle[kind] = false;
      const item = q.shift();
      this._wakePump();
      if (this.resetTiming[kind]) {
        this.resetTiming[kind] = false;
        // (Re)start the sender's pacing on a clock origin shared by audio and video, so both
        // tracks are scheduled against the same wall time after start/resume/seek. The library
        // anchors each stream at its own first frame otherwise, leaving a startup skew.
        if (!this._origin) this._origin = { t: performance.now(), p: item.outSec * 1000 };
        stream._startTime = this._origin.t;
        stream._startPts = this._origin.p;
        stream._expectGap = true; // not a stall in the stats
      }
      // The library's sender transmits at once and calls back when the frame's time slot is over.
      if (kind === 'video' && item.seg === this.seg) this.lastSentVideoOut = item.outSec;
      await Promise.race([new Promise((resolve) => stream.write(item, () => resolve())), this._stopP]);
      this.onSent?.(kind, item);
    }
    this.feedIdle[kind] = true;
  }

  // ---- control (all of these are called serialized from the HTTP layer) ----

  pause() {
    this.paused = true;
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    // wall time moved on while the pts did not: restart the senders' pacing reference
    this._origin = null;
    this.resetTiming.video = this.resetTiming.audio = true;
    this._wakeFeeders();
  }

  /** On-demand IDR (viewer PLI/FIR). Applies to the next frame that enters the encoder. */
  requestKeyframe(reason = 'request') {
    if (!this.video?.encoder) return;
    this.counters.keyReqs++;
    this.counters.forcedIdr++;
    this._keyReq = { at: performance.now(), frame: null, reason };
    this.video.encoder.requestKeyframe();
    // the forced IDR restarts the keyframe schedule
    this.nextKeyAt = this.video.producedOut + this.s.keyframeSec;
  }

  async _request(r) {
    if (this.stopped || this.pumpDone) throw new Error('Playback has stopped');
    this.request = r;
    this._wakePump();
    return r.promise;
  }

  /** Seek: demuxer seek + fresh decoders, encoders keep running. Playback continues (unpauses). */
  seek(to) {
    const r = { type: 'seek', to };
    r.promise = new Promise((res, rej) => { r.res = res; r.rej = rej; });
    return this._request(r);
  }

  setProfile(profile) {
    const r = { type: 'profile', profile };
    r.promise = new Promise((res, rej) => { r.res = res; r.rej = rej; });
    return this._request(r);
  }

  async _handleRequest() {
    const r = this.request;
    this.request = null;
    try {
      if (r.type === 'seek') {
        await this._seekNow(r.to);
        this.paused = false;
        this._wakeFeeders();
      } else if (r.type === 'profile') {
        this.profile = r.profile;
        const old = this.video.encoder;
        if (!this.video.flushed) await this._encode(this.video, null); // keep its delayed frames
        try { old.close(); } catch {}
        this.video.encoder = await createVideoEncoder(videoEncoderConfig(this.encoderName, this.profile, this._encSettings()), this.outFps);
        this.video.flushed = false;
      }
      r.res(true);
    } catch (e) {
      r.rej(e);
      throw e;
    }
  }

  async _seekNow(T, { reopen = false } = {}) {
    // drop what is queued for sending; the output clock continues after the latest produced packet
    const produced = Math.max(0, ...this.tracks.map((t) => Math.max(t.producedOut, t.fedOut || 0)), ...['video', 'audio'].map((k) => {
      const q = this.q[k];
      return q.length ? q[q.length - 1].outSec + q[q.length - 1].frametime / 1000 : 0;
    }));
    this.q.video.length = 0;
    this.q.audio.length = 0;
    await this._startSegment(T, produced + 0.001, { seekInputs: true, reopen });
    for (const tr of this.tracks) tr.producedOut = this.seg.B;
    this._origin = null;
    this.resetTiming.video = this.resetTiming.audio = true;
  }

  /** Stops at once (does not wait for inputs to close). */
  async stop() {
    this.stopped = true;
    this._stopResolve();
    this._wakePump();
    this._wakeFeeders();
    for (const inp of this.inputs) inp.abort();
    if (this.finished) await Promise.race([this.finished.catch(() => {}), new Promise((r) => setTimeout(r, 3000))]);
    else this._closeAll().catch(() => {});
  }

  async _closeAll() {
    if (this._closed) return;
    this._closed = true;
    for (const tr of this.tracks) {
      try { tr.decoder?.close(); } catch {}
      try { tr.filter?.close(); } catch {}
      try { tr.encoder?.close(); } catch {}
    }
    for (const inp of this.inputs) await inp.close().catch(() => {});
  }
}
