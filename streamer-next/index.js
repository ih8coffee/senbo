// Senbo streamer (next): a selfbot that Go Lives video into a voice channel.
// Runs as its own process (PM2 app) and only takes orders from Senbo over a local HTTP port
// protected by a shared secret.
//
// v2: video/audio are decoded, filtered and encoded INSIDE this process (node-av FFmpeg bindings)
// instead of in a separate ffmpeg.exe piped into it. That gives:
//   - keyframe on request: a viewer's PLI/FIR forces the next encoded frame to be an IDR
//   - instant pause/resume/seek on the same open input (no process restart)
//   - small, controlled buffers between encoder and sender, plus input read-ahead
//
// It logs in with a USER token (a throwaway account), because Discord does not allow bot accounts
// to stream video. If this account gets banned, Senbo's real bot token is untouched.

import './lib/threadpool.js';
import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import { Client } from '@lng2004/discord.js-selfbot-v13';
import { Streamer } from '@dank074/discord-video-stream';
import { Log, AV_LOG_ERROR } from 'node-av';
import { instrumentStreams, startStatsLogger } from './lib/instrument.js';
import { createController } from './lib/control.js';
import { resolveEncoderName } from './lib/media.js';

// Settings (incl. the throwaway account's token) live in streamer.env next to this file,
// or in the file named by STREAMER_ENV_FILE.
dotenv.config({ path: process.env.STREAMER_ENV_FILE || fileURLToPath(new URL('./streamer.env', import.meta.url)) });

const int = (v, d) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : d);
const num = (v, d) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : d);
const bool = (v, d) => (v == null || String(v).trim() === '' ? d : String(v).trim().toLowerCase() !== 'false');

const TOKEN = (process.env.STREAMER_USER_TOKEN || '').trim();
const SECRET = (process.env.STREAMER_CONTROL_SECRET || '').trim();
const PORT = int(process.env.STREAMER_CONTROL_PORT, 7701);
const LISTEN_HOST = (process.env.STREAMER_LISTEN_HOST || '127.0.0.1').trim();
const HEIGHT = int(process.env.STREAM_HEIGHT, 720);
const FPS = int(process.env.STREAM_FPS, 30);
const BITRATE = int(process.env.STREAM_BITRATE_KBPS, 3000);
// Encoder profiles, switchable live with "jarvis, profile a" / "jarvis, profile b".
//  A: the streaming library's own settings (tune film, half-size rate buffer)
//  B: our earlier low-latency settings (tune zerolatency, full-size buffer, fixed GOP)
const PROFILES = {
  A: { label: 'A (film)', tune: (process.env.STREAM_X264_TUNE || 'film').trim(), preset: (process.env.STREAM_X264_PRESET || 'veryfast').trim(), bufMult: 0.5, fixedGop: false },
  B: { label: 'B (zerolatency)', tune: 'zerolatency', preset: 'veryfast', bufMult: 1, fixedGop: true },
};
const PROFILE = (process.env.STREAM_PROFILE || 'A').trim().toUpperCase() === 'B' ? 'B' : 'A';
// true = constant STREAM_FPS output like a normal Discord screen share (24fps films get
// repeated frames). false = keep the source frame rate.
const CONSTANT_FPS = bool(process.env.STREAM_CONSTANT_FPS, true);
const ENCODER = (process.env.STREAM_ENCODER || 'libx264').trim(); // or h264_qsv (Intel Quick Sync) / h264_nvenc
// "go-live" (screen share) or "camera" (webcam-style video in the voice channel)
const STREAM_TYPE = (process.env.STREAM_TYPE || 'go-live').trim() === 'camera' ? 'camera' : 'go-live';
// How far video may drift from audio (ms) before the library corrects it.
const SYNC_TOLERANCE_MS = int(process.env.STREAM_SYNC_TOLERANCE_MS, 80);
// Seconds between scheduled keyframes. Kept at 1 until keyframe-on-request is proven on Discord.
const KEYFRAME_SEC = num(process.env.STREAM_KEYFRAME_SEC, 1);
// Viewer-side buffer we ask Discord clients for (RTP playout-delay hint). 0 = library's values.
const PLAYOUT_DELAY_MS = int(process.env.STREAM_PLAYOUT_DELAY_MS, 300);
const IDLE_LEAVE_MS = int(process.env.STREAM_IDLE_LEAVE_MINUTES, 10) * 60 * 1000;
// Encoded media waiting to be sent, per track. This is also the delay between a keyframe request
// and the IDR going out, so keep it small; network hiccups are absorbed by the read-ahead instead.
const SEND_BUFFER_MS = int(process.env.STREAM_SEND_BUFFER_MS, 300);
// Compressed input read ahead of playback (seconds, per input).
const READAHEAD_SEC = num(process.env.STREAM_READAHEAD_SEC, 5);
// Keyframe on request (viewer PLI/FIR) and the minimum time between two forced keyframes.
const KEYFRAME_ON_REQUEST = bool(process.env.STREAM_KEYFRAME_ON_REQUEST, true);
const PLI_MIN_INTERVAL_MS = int(process.env.STREAM_PLI_MIN_INTERVAL_MS, 500);
// Extra libx264 settings (x264-params syntax), e.g. "threads=4:rc-lookahead=5". Profile A's
// lookahead + frame threads hold frames inside x264, which delays an on-request IDR by that many
// frames (14 on a 2-core box, more on big CPUs). Profile B (zerolatency) has no such delay.
const X264_PARAMS = (process.env.STREAM_X264_PARAMS || '').trim();

if (!TOKEN || !SECRET) {
  console.error('Missing STREAMER_USER_TOKEN or STREAMER_CONTROL_SECRET in streamer.env');
  process.exit(1);
}

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);
Log.setLevel(AV_LOG_ERROR); // FFmpeg's own messages: errors only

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

let controller = null;
const lib = await instrumentStreams({
  log,
  syncToleranceMs: SYNC_TOLERANCE_MS,
  playoutDelayMs: PLAYOUT_DELAY_MS,
  keyframeSec: KEYFRAME_SEC,
  pli: KEYFRAME_ON_REQUEST,
  onKeyframeRequest: (ev) => controller?.requestKeyframe(ev),
});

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

// What playStream() used to do around its demuxer: get the connection, set up the packetizer and
// the senders. The senders (VideoStream/AudioStream) do the pacing and A/V sync as before.
async function openOutput(info) {
  if (!streamer.voiceConnection) throw new Error('Bot is not connected to a voice channel');
  let conn;
  if (STREAM_TYPE === 'go-live') {
    conn = await streamer.createStream();
  } else {
    conn = streamer.voiceConnection.webRtcConn;
    streamer.signalVideo(true);
  }
  conn.setPacketizer('H264');
  conn.mediaConnection.setSpeaking(true);
  conn.mediaConnection.setVideoAttributes(true, { width: info.width, height: info.height, fps: Math.round(info.fps) });
  const video = new lib.VideoStream(conn);
  const audio = info.hasAudio ? new lib.AudioStream(conn) : null;
  if (audio) video.syncStream = audio;
  let closed = false;
  return {
    video,
    audio,
    close() {
      if (closed) return;
      closed = true;
      try { video.end(); } catch {}
      try { audio?.end(); } catch {}
      if (STREAM_TYPE === 'go-live') streamer.stopStream(); // no-op unless endStream() allows it
      else streamer.signalVideo(false);
      try { conn.mediaConnection.setSpeaking(false); } catch {}
      try { conn.mediaConnection.setVideoAttributes(false); } catch {}
    },
  };
}

controller = createController({
  log,
  settings: {
    height: HEIGHT, fps: FPS, constantFps: CONSTANT_FPS, bitrateK: BITRATE, keyframeSec: KEYFRAME_SEC,
    sendBufferMs: SEND_BUFFER_MS, readaheadSec: READAHEAD_SEC, encoder: ENCODER, x264Params: X264_PARAMS,
  },
  profiles: PROFILES,
  profile: PROFILE,
  idleLeaveMs: IDLE_LEAVE_MS,
  pliMinIntervalMs: PLI_MIN_INTERVAL_MS,
  adapter: {
    ensureVoice,
    openOutput,
    endStream,
    leaveVoice: () => streamer.leaveVoice(),
    switchDelayMs: 700,
  },
});

startStatsLogger({ log, isPlaying: () => controller.state === 'playing', pipeline: () => controller.pipelineStats() });

// Check a hardware encoder once at startup (falls back to libx264 with a log line).
const encoderInUse = await resolveEncoderName(ENCODER, log);

const server = controller.createServer(SECRET);
streamer.client.on('ready', () => {
  log(`Streamer logged in as ${streamer.client.user.tag}. In-process encoding (node-av), mode: ${STREAM_TYPE}, encoder: ${encoderInUse}, profile ${PROFILES[PROFILE].label}, ${CONSTANT_FPS ? `constant ${FPS}fps` : 'source fps'}, send buffer ${SEND_BUFFER_MS}ms, read-ahead ${READAHEAD_SEC}s`);
  // 127.0.0.1 = only this machine. Set STREAMER_LISTEN_HOST=0.0.0.0 when Senbo runs on another
  // machine, and firewall the port to that machine's IP (the shared secret is the only other check).
  server.listen(PORT, LISTEN_HOST, () => log(`Control server on ${LISTEN_HOST}:${PORT}`));
});

await streamer.client.login(TOKEN);
