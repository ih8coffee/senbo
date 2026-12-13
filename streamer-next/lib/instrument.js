// Patches to @dank074/discord-video-stream, carried over from streamer v1.7.0, plus the
// keyframe-request (PLI/FIR) hook. Everything here works on the library's prototypes, so it also
// applies to the VideoStream/AudioStream objects the test harness creates around a mock connection.
import { parseRtcp, injectSsrc } from './rtcp.js';

export const stats = {
  video: null,
  audio: null,
  pli: 0, // keyframe requests received from viewers since the last stats line
  reset(kind) {
    this[kind] = { syncFixes: 0, n: 0, last: 0, maxGap: 0, stalls: 0, worstStallFrames: 0, frametime: 0, maxSend: 0, sendSlow: 0, drifts: [] };
  },
};
stats.reset('video');
stats.reset('audio');

let sentVideoPts = 0; // ms (output clock) of the last video frame actually sent
export const getSentVideoPts = () => sentVideoPts;

/**
 * @param o.log
 * @param o.syncToleranceMs     STREAM_SYNC_TOLERANCE_MS
 * @param o.playoutDelayMs      STREAM_PLAYOUT_DELAY_MS
 * @param o.keyframeSec         for the log line only
 * @param o.pli                 true = map our SSRCs so viewer PLI/FIR reach us
 * @param o.onKeyframeRequest   (event) => void
 */
export async function instrumentStreams(o) {
  const { log } = o;
  try {
    const base = import.meta.resolve('@dank074/discord-video-stream');
    const { VideoStream } = await import(new URL('./media/VideoStream.js', base).href);
    const { AudioStream } = await import(new URL('./media/AudioStream.js', base).href);
    const { WebRtcConnWrapper } = await import(new URL('./client/voice/WebRtcWrapper.js', base).href);
    const { BaseMediaStream } = await import(new URL('./media/BaseMediaStream.js', base).href);

    // How far video may drift from audio before the library corrects it (its 20ms default is
    // tighter than one audio packet and made it "correct" a steady offset = stutter).
    Object.defineProperty(BaseMediaStream.prototype, 'syncTolerance', {
      configurable: true,
      get() { return o.syncToleranceMs; },
      set() {},
    });
    // Count how often A/V sync correction kicks in (each one bends frame timing).
    const originalReset = BaseMediaStream.prototype.resetTimingCompensation;
    BaseMediaStream.prototype.resetTimingCompensation = function () {
      if (this._startTime !== undefined && !this._quietReset) {
        const st = this.constructor.name === 'AudioStream' ? stats.audio : stats.video;
        if (st) st.syncFixes++;
      }
      this._quietReset = false;
      return originalReset.call(this);
    };

    // Keep RTP sequence/timestamps continuous when the Go Live stream is reused, and ask
    // viewers for a real playout buffer.
    const originalSetPacketizer = WebRtcConnWrapper.prototype.setPacketizer;
    WebRtcConnWrapper.prototype.setPacketizer = function (codec) {
      if (this._reusePacketizer && this._videoPacketizer) {
        this._reusePacketizer = false;
        return;
      }
      this._reusePacketizer = false;
      const r = originalSetPacketizer.call(this, codec);
      if (o.playoutDelayMs > 0) {
        const min = Math.round(o.playoutDelayMs / 10);
        const max = Math.round((o.playoutDelayMs + 200) / 10);
        for (const pk of [this._videoPacketizer, this._audioPacketizer]) {
          if (!pk) continue;
          pk.rtpConfig.playoutDelayMin = min;
          pk.rtpConfig.playoutDelayMax = max;
        }
        log(`Asked viewers for a ${min * 10}-${max * 10}ms playout buffer (audio and video).`);
      }
      return r;
    };

    // Keyframe requests. libdatachannel only hands RTCP feedback to a track when it can map one of
    // the packet's SSRCs to the track's mid via the SDP. The library never puts its send SSRCs in
    // the SDP, so PLI/FIR (and NACK) for our video are dropped inside libdatachannel. We add them
    // to the remote description the library builds itself (Discord never sees that SDP), then
    // listen for PLI/FIR on the video track.
    if (o.pli) {
      const originalInit = WebRtcConnWrapper.prototype.initWebRtc;
      WebRtcConnWrapper.prototype.initWebRtc = function () {
        const pc = originalInit.call(this);
        const wrapper = this;
        const originalSetRemote = pc.setRemoteDescription.bind(pc);
        // native method: inherited read-only, so define an own property instead of assigning
        Object.defineProperty(pc, 'setRemoteDescription', {
          configurable: true,
          value: (sdp, type) => {
            const p = wrapper.mediaConnection?.webRtcParams;
            if (p) {
              sdp = injectSsrc(sdp, '1', [p.videoSsrc, p.rtxSsrc].filter(Boolean));
              sdp = injectSsrc(sdp, '0', [p.audioSsrc].filter(Boolean));
            }
            return originalSetRemote(sdp, type);
          },
        });
        this._videoTrack?.onMessage((msg) => {
          try {
            const p = wrapper.mediaConnection?.webRtcParams;
            for (const e of parseRtcp(Buffer.from(msg))) {
              if (e.type !== 'pli' && e.type !== 'fir') continue;
              if (p?.videoSsrc && e.media !== p.videoSsrc >>> 0) continue;
              stats.pli++;
              o.onKeyframeRequest?.(e);
            }
          } catch {}
        });
        return pc;
      };
    }

    // RTP timestamps only advance per frame sent. Across a gap (switching videos, pause/resume,
    // seek) wall time moves on but the timestamps don't, so viewers' clients treat the new
    // frames as late and skip/rush to catch up. Advance each track's timestamp by the gap.
    // Only real timeline breaks (pause, seek, switching videos: 1 s+ with nothing sent on either
    // track). Short stalls must NOT advance timestamps: audio and video stall by slightly different
    // amounts, so advancing on ~250 ms stalls moved video's timeline but not audio's, and the
    // offset grew with every stall (audio drifting ahead on viewers' screens).
    const GAP_MS = Number.parseInt(process.env.STREAM_RTP_GAP_MS, 10) > 0 ? Number.parseInt(process.env.STREAM_RTP_GAP_MS, 10) : 1000;
    for (const [fn, key] of [['sendVideoFrame', '_videoPacketizer'], ['sendAudioFrame', '_audioPacketizer']]) {
      const original = WebRtcConnWrapper.prototype[fn];
      const lastKey = `_lastSendAt_${key}`;
      WebRtcConnWrapper.prototype[fn] = function (frame, frametime) {
        const now = performance.now();
        const pk = this[key];
        const last = this[lastKey];
        if (pk && last && now - last > GAP_MS) {
          const gap = now - last - frametime;
          if (gap > 0) pk.rtpConfig.timestamp += Math.round((gap * pk.rtpConfig.clockRate) / 1000);
          if (fn === 'sendVideoFrame') log(`Gap of ${Math.round(now - last)}ms before this video: RTP timestamps advanced to match.`);
        }
        this[lastKey] = now;
        return original.call(this, frame, frametime);
      };
    }

    let lastStallLog = 0;
    for (const [kind, Cls] of [['video', VideoStream], ['audio', AudioStream]]) {
      const original = Cls.prototype._sendFrame;
      Cls.prototype._sendFrame = async function (frame, frametime) {
        const t0 = performance.now();
        const st = stats[kind];
        st.frametime = frametime;
        if (st.last && !this._expectGap) {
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
        this._expectGap = false;
        st.last = t0;
        st.n++;
        try {
          return await original.call(this, frame, frametime);
        } finally {
          const send = performance.now() - t0;
          if (send > st.maxSend) st.maxSend = send;
          if (send > frametime) st.sendSlow++;
          if (kind === 'video' && this.pts !== undefined) sentVideoPts = this.pts;
          if (kind === 'video' && this.pts !== undefined && this.syncStream?.pts !== undefined) {
            st.drifts.push(this.pts - this.syncStream.pts);
          }
        }
      };
    }
    log(`Frame timing stats enabled. A/V sync tolerance ${o.syncToleranceMs}ms, keyframe every ${o.keyframeSec}s, playout buffer ${o.playoutDelayMs}ms, keyframe on request ${o.pli ? 'on' : 'off'}.`);
    return { VideoStream, AudioStream, BaseMediaStream, WebRtcConnWrapper };
  } catch (err) {
    log('Could not enable frame timing stats:', err.message);
    throw err;
  }
}

/** The 10 s stats line (same format as v1.7.0, plus an encoder/buffer part). */
export function startStatsLogger({ log, everyMs = 10000, isPlaying, pipeline }) {
  return setInterval(() => {
    if (!isPlaying()) return;
    const v = stats.video;
    const a = stats.audio;
    const secs = everyMs / 1000;
    const d = v.drifts;
    const drift = d.length
      ? `A/V drift ${Math.round(d[d.length - 1])}ms (range ${Math.round(Math.min(...d))}..${Math.round(Math.max(...d))})`
      : 'A/V drift ?';
    const p = pipeline?.() || '';
    log(
      `stats: video ${(v.n / secs).toFixed(1)}fps, max gap ${Math.round(v.maxGap)}ms, stalls ${v.stalls} (worst ~${v.worstStallFrames} frames), ` +
        `slow sends ${v.sendSlow}, max send ${Math.round(v.maxSend)}ms, sync fixes ${v.syncFixes} | audio ${(a.n / secs).toFixed(1)}pkt/s, max gap ${Math.round(a.maxGap)}ms, stalls ${a.stalls} | ${drift}` +
        ` | PLI ${stats.pli}${p ? ` | ${p}` : ''}`
    );
    const lv = v.last;
    const la = a.last;
    stats.reset('video');
    stats.reset('audio');
    stats.pli = 0;
    stats.video.last = lv;
    stats.audio.last = la;
  }, everyMs).unref();
}
