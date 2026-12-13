# streamer-next (2.0.0-next)

A rewrite of the Senbo streamer (v1.7.0, kept as `reference/index.current.js`). Video and audio are now decoded, filtered and encoded inside the Node process with `node-av` (FFmpeg 8.1 bindings). There is no `ffmpeg.exe` child process and no pipe. The control API Senbo uses has not changed.

## Design

```
            Input (demuxer + background reader, read-ahead per stream)
              |  YouTube: two Inputs (video URL, audio URL); otherwise one
              v
 Track video: Decoder -> FilterAPI [subtitles] scale=-2:H fps=F format -> Encoder (x264/QSV/NVENC)
 Track audio: Decoder -> FilterAPI aresample 48k stereo (lfe_mix_level=1)     -> Encoder (libopus 128k)
              |
              v   send queues (STREAM_SEND_BUFFER_MS of encoded media per track)
 feeders -> library VideoStream / AudioStream (its own pacing + A/V sync) -> WebRtcConnWrapper -> Discord
```

| File | What it does |
|---|---|
| `index.js` | Env settings, Windows 1 ms timers, selfbot login, Go Live reuse overrides (`stopStream`/`createStream`), Discord adapter (`ensureVoice`, `openOutput`), starts everything. |
| `lib/media.js` | `Input` (demux, read-ahead, seek, background reconnect), `MediaSession` (decode/filter/encode, pump, feeders, pause/resume/seek/profile/keyframe), probe, encoder selection with fallback. |
| `lib/control.js` | State machine plus the HTTP API (same routes, fields and errors as before, still serialized). It doesn't depend on Discord, so the tests drive this exact code. |
| `lib/instrument.js` | Library patches carried over from v1.7.0: sync tolerance, timing stats, RTP timestamp advance across gaps, playout-delay hint, packetizer reuse. Also the 10 s stats line and the new PLI hook. |
| `lib/rtcp.js` | PLI/FIR parsing, SDP SSRC injection, PLI/FIR builders for the tests. |

**Timelines.** Media time is seconds into the item. Output time is the encoder/sender clock and only ever moves forward. A seek starts a segment `{T, B}`, meaning media time T plays at output time B. B is placed after everything already fed to the encoder and aligned to the video frame grid, so audio and video get exactly the same offset.

- **Pause** stops the two feeders. The demuxer, decoders and encoders stay open. **Resume** re-anchors both senders to one shared clock origin and carries on with the next queued frame.
- **Seek** (same input, nothing reopened):
  1. Clear the send queues.
  2. `avformat_seek_file` to the keyframe at or before the target.
  3. Create fresh decoders, filters and Opus encoder. The video encoder keeps running.
  4. Decode and drop frames before the target (an accurate seek, like `ffmpeg -ss`).
  5. Force an IDR on the first frame. Stale frames still inside x264 from before the seek are dropped.
- **Profile switch** replaces only the video encoder, on the same input and position. The old encoder is flushed first, so its last frames aren't lost.
- **Timestamp discontinuities** of more than 10 s (HLS/MPEG-TS) are smoothed per track so the output stays continuous.

**Keyframes.** Scheduled keyframes come every `STREAM_KEYFRAME_SEC` of output time (default **1**; it was 3). On-request keyframes are forced with `Encoder.requestKeyframe()` (`pict_type=I` + `forced-idr`), throttled to one per `STREAM_PLI_MIN_INTERVAL_MS`.

### Keyframe requests: what was found

`@lng2004/node-datachannel` 0.33 (libdatachannel 0.24.5) has **no PliHandler binding**. Its exports are `RtcpReceivingSession`, `RtcpNackResponder`, `RtcpSrReporter`, `PacingHandler` and the packetizers. `Track.requestKeyframe()` exists only for the receiving side.

Incoming RTCP that the media handlers don't consume *is* delivered to `Track.onMessage()`. But libdatachannel only routes RTCP to a track when it can map one of the packet's SSRCs to that track's mid through the SDP. The streaming library never writes its send SSRCs into either SDP, so **every PLI/FIR (and NACK) for our video is dropped inside libdatachannel today**. That means the library's `RtcpNackResponder` never retransmits anything either.

The fix is in `lib/instrument.js`. It adds `a=ssrc:<video/rtx/audio ssrc>` to the **remote** description that the library builds itself (Discord never sees that SDP), then listens for PLI/FIR on the video track. Side effect: NACKs now reach the library's `RtcpNackResponder`, so Discord's retransmission requests start being answered too.

## What was verified (in a Linux container, no Discord)

How to run: `npm ci`, `npm run fixtures` (needs ffmpeg CLI, creates about 365 MB in `test/fixtures`), `npm run check`, `npm test`, `npm run test:pli`, `node test/soak.mjs 600`.

The test "output" is the library's real `VideoStream`/`AudioStream` (real pacing and sync). They write into a real `WebRtcConnWrapper` whose final `track.sendMessageBinary()` is recorded (`test/mock-conn.js`). So the SPS rewrite, RTP timestamp math and our gap patch all run. The HTTP API is called the same way `senbo-watch.js ctl()` calls it. Latest results are in `test/out/results.json`; all 47 checks pass.

| Area | Result |
|---|---|
| Cadence, local MKV, source fps kept (23.976) | 24.0 fps, mean 41.7 ms, sd 0.7 ms, p95 42.9 ms, max 45 ms. 0 stalls, 0 sync fixes. |
| Audio | 50 pkt/s (20 ms Opus), p95 21.4 ms |
| A/V alignment at the sender (same output time) | skew −0.2 ms (local), 0.0 ms (HLS), +0.1 ms (two-URL YouTube-like), +2.5 ms after seeks. Jitter p95 about 1 ms. |
| Start-up (`/play` until first frame sent) | 183 ms local MKV, 160 ms local HLS |
| Pause | 0 frames sent during a 3 s pause. Input not reopened. |
| Resume | First frame 3–5 ms after `/resume`. It is exactly the next frame (12.012 s → 12.054 s): no skip, no repeat. |
| Seek (local MKV, 2 s GOP) | HTTP reply 6–16 ms, first frame on the wire 150–230 ms later. Lands within 3–17 ms of the target (within one frame, not one GOP). First frame is an IDR. Input not reopened. |
| Seek (HTTP HLS) | Lands at 40.000 s, HTTP 13 ms, first frame about 240 ms later |
| English audio | `jpn` is stream 1 and `eng` is stream 2: stream 2 chosen. |
| HLS (MPEG-TS over HTTP) | 30.0 fps, A/V 0 ms. Seek, pause/resume and end of item ("ended", position 60/60) all work. |
| YouTube-like (separate mp4 video + webm/Opus audio URLs, `googlevideo.com` in the URL) | Both inputs play in sync. Headers go on every request. Seeks use byte ranges (`seekable`/`request_size` rules). `start=10` lands at 10.000 s. |
| Connection killed during pause (all sockets dropped plus three injected HTTP 503s) | The reader notices, reconnects in the background, and resumes just after the last packet it had. The read-ahead covers the reconnect: 0 stalls (max gap 35 ms) and 0 decode errors over 8 s. |
| Subtitle burn-in (embedded SRT, `si=0`, start 29 s) | Plays at 30 fps. The H.264 that was "sent" decodes cleanly. `test/out/subtitles-frame.png` shows the burned-in line and testsrc2's own clock at 00:00:30.989, confirming the start offset. |
| `STREAM_ENCODER=h264_qsv` with no Quick Sync | Logs `Encoder h264_qsv is not usable here (...); falling back to libx264.` and plays. NVENC falls back the same way. |
| API contract | 401/404, the nine `/status` keys in order, 400 messages, `/profile` live switch (`restarted:true`, no gap, max 35 ms), concurrent calls serialized, `/stop` → idle, bad input → state `error` (async, like the old ffmpeg exit). |
| Encode speed (2 container cores, 1280x720 output, libx264 veryfast) | Profile A 3.8x real time, profile B 3.2x |
| Memory | Soak with a seek or pause/resume every 3 s: see "Soak" below. |

### Keyframe on request (measured)

Settings: send buffer 300 ms, scheduled keyframes pushed out to 30 s so they don't interfere. "Wire" means the IDR leaving the sender. "e2e" means the IDR arriving at a real second `node-datachannel` peer over DTLS-SRTP loopback, after that peer sent PLI or FIR (`test/pli-e2e.mjs`).

| | Encoder delay | Wire latency | E2E (viewer PLI → viewer gets IDR) |
|---|---|---|---|
| Profile B (zerolatency, measured without its 1 s GOP) | **0 frames** (the very next frame is the IDR) | 298–329 ms | median 327 ms, max 329 ms |
| Profile A (film) | 14 frames (x264 lookahead + frame threads) | 765–818 ms | median 794 ms, max 796 ms |

- With the library as-is, 0 of 3 keyframe requests reached the video track. With the SSRC fix, all 3 arrived (PLI, libdatachannel's own receiver PLI, and FIR). See `test/pli-loopback.mjs`.
- The latency is roughly the send buffer plus the encoder delay. Profile B's own `-g FPS` already gives an IDR every second.
- Profile A's x264 delay grows with CPU threads; on a 16-thread CPU expect well over 14 frames (not measured). `STREAM_X264_PARAMS=threads=4:rc-lookahead=5` cut it to 10 frames here.
- **Consequence:** with profile A and `STREAM_KEYFRAME_SEC=1`, a forced IDR (~0.8 s) is no faster than waiting for the next scheduled one (0–1 s). Keyframe-on-request only pays off with profile B, or once `STREAM_KEYFRAME_SEC` is raised (e.g. 3–5 s) after it has been seen working on Discord.

### Soak

`node test/soak.mjs 600`: plays the 3-minute film with a seek or pause/resume every 3 s, prints RSS.

- 240 s run: RSS 222 → 326 MB in the first 2 minutes, then flat (+9 MB over the last 2 minutes). JS heap 14–31 MB and external memory 3–12 MB, both flat. Zero stalls. This looks like allocator warm-up from decoder/filter re-creation on seeks, not a leak.
- 600 s run (48 seeks, 48 pause/resume, 0 stalls): RSS by quarter 277 → 329 → 340 → 340 MB (averages). It was flat at 335–345 MB from about 4 to 9.5 minutes, then stepped +41 MB at 579 s (to 387 MB). JS heap and external memory stayed flat; the slow heap growth is the test's own recordings. This is not conclusive either way. Run a 1–2 h soak (or simply watch PM2 memory) on the laptop before switching over for good.

## What is NOT verified

1. **Discord delivering PLI/FIR to us.** Whether Discord's SFU forwards viewers' PLI/FIR (or sends its own) on the Go Live connection is unknown. So is whether it accepts the IDRs without side effects. The local half of the chain is proven: libdatachannel → our hook → encoder → IDR on the wire, with a real libdatachannel peer. The new stats line has a `PLI n` counter. The first real run will show whether any arrive.
2. **NACK retransmission now being active.** This is a behaviour change with Discord (an expected improvement) that has not been seen live.
3. **Quick Sync on Windows.** `h264_qsv` here is fed system-memory NV12 frames (no hardware context), with `forced_idr=1`. It could only be checked to *fail cleanly and fall back* here (no Intel GPU, Linux). The node-av Windows prebuilt is assumed to include QSV (the Linux one does). NVENC is the same.
4. **Real networks.** All HTTP was localhost. Not tested: googlevideo throttling, URL expiry, slow first bytes, real HLS CDNs, live HLS (YouTube live manifests), discontinuity-heavy HLS, AV1/VP9 YouTube sources at 1080p+ on the laptop's CPU.
5. **Windows runtime.** Nothing ran on Windows: the 1 ms timer boost, Windows paths in the subtitle filter (escaping is the same code as v1.7.0), the node-av/node-datachannel Windows prebuilts, and PM2.
6. **A real Discord login and Go Live session.** `index.js` was only syntax-checked and started to the point of "missing token". The Discord adapter (`openOutput`) follows what `playStream()` did, but has not run against Discord.
7. **Long sessions.** Tested up to 10 minutes, not a full film or a night of episodes.

## Running it side by side on Windows

1. Copy the folder next to the old streamer, e.g. `...\senbo\streamer-next\`, and run `npm ci` in it. That installs the Windows prebuilts for node-av and node-datachannel, so no ffmpeg.exe is needed.
2. Copy the old `streamer\streamer.env` into `streamer-next\streamer.env` and edit it:
   - set `STREAMER_CONTROL_PORT=7701`;
   - remove `COORENLABS_BASE`, `FFMPEG_PATH` and `FFPROBE_PATH` (unused);
   - `STREAM_KEYFRAME_SEC` now defaults to 1; set it only if you want something else.

   `STREAMER_ENV_FILE=C:\path\file.env` can point at a different file instead.
3. Start it with `pm2 start index.js --name senbo-streamer-next --cwd <folder>`.
4. Point Senbo at it by setting the streamer port to 7701 in Senbo's `config` (`WATCH.streamerPort`; the secret stays the same) and restarting Senbo. To go back, set it to 7700 again.
5. **Only one of the two may be in a voice channel at a time.** Both log in with the same throwaway token, and an account has one voice connection: whichever joins kicks the other out. Keep the idle one stopped (`pm2 stop senbo-streamer`), or use a second throwaway account for the new one.
6. What to look for in the logs:
   - `Opened in N ms: ... encoder ...`
   - `Seeked to Xs in N ms (same input, no restart)`
   - the stats line `... | PLI n | enc ..., send buffer v ..ms a ..ms, read-ahead ..s, IDR scheduled .. on-request ..`
   - if `PLI` stays 0 while people watch, Discord isn't sending keyframe requests: leave `STREAM_KEYFRAME_SEC=1`.

**Rollback:** `pm2 stop senbo-streamer-next`, set Senbo's port back to 7700, `pm2 start senbo-streamer`. The old streamer and its folder are untouched. Nothing is shared between the two except the token and secret.

## Settings (new or changed)

| Env | Default | Meaning |
|---|---|---|
| `STREAMER_CONTROL_PORT` | **7701** (was 7700) | Control API port |
| `STREAM_KEYFRAME_SEC` | **1** (was 3) | Scheduled keyframe interval |
| `STREAM_SEND_BUFFER_MS` | 300 | Encoded media queued per track. This is also the minimum delay for an on-request IDR. |
| `STREAM_READAHEAD_SEC` | 5 | Compressed input read ahead, per input. Absorbs network hiccups and background reconnects. |
| `STREAM_KEYFRAME_ON_REQUEST` | true | SSRC mapping + PLI/FIR → IDR. `false` leaves the library's SDP untouched. |
| `STREAM_PLI_MIN_INTERVAL_MS` | 500 | At most one forced IDR per interval |
| `STREAM_X264_PARAMS` | (empty) | Raw `x264-params`, e.g. `threads=4:rc-lookahead=5` |
| `STREAMER_ENV_FILE` | `./streamer.env` | Settings file |
| removed | | `COORENLABS_BASE`, `FFMPEG_PATH`, `FFPROBE_PATH`; the `source` field of `POST /play` (now a 400) |

Everything else (`STREAM_HEIGHT`, `STREAM_FPS`, `STREAM_BITRATE_KBPS`, `STREAM_PROFILE`, `STREAM_CONSTANT_FPS`, `STREAM_ENCODER`, `STREAM_TYPE`, `STREAM_SYNC_TOLERANCE_MS`, `STREAM_PLAYOUT_DELAY_MS`, `STREAM_IDLE_LEAVE_MINUTES`, `STREAM_X264_TUNE`, `STREAM_X264_PRESET`) works as before.

## Behaviour differences worth knowing

- **Pause** keeps the Go Live "speaking" state and video attributes on (no churn). The old version turned them off and back on with each pause.
- **Seek** always resumes playback, as before.
- **Seek is now frame-accurate.** Before, it landed on the keyframe-relative `-ss` result.
- **Corrupt packets** are skipped like the ffmpeg CLI did (`exitOnError: false`); they don't end playback.
- **Probe** runs in-process on the input that is opened anyway. There is no separate ffprobe run and no ffprobe dependency.
- **Opening errors** (bad URL, missing file) still show up as `state: "error"` in `/status`, not as an HTTP error, so Senbo's retry path is unchanged.
- **Pinned versions:** `@dank074/discord-video-stream` is pinned to exactly 7.0.0 and `node-av` to 6.2.0. Both are patched or used through internals: `BaseMediaStream._startTime/_startPts`, the `WebRtcConnWrapper` fields, and node-av's `Encoder.requestKeyframe()` / `audioFrameBuffer`.

## Known risks

1. **(Biggest) Discord-side unknowns.** The SSRC injection into the library's remote SDP is invisible to Discord, but it changes what libdatachannel does with Discord's RTCP: NACK retransmissions start, and RTCP reaches JS. If Discord's SFU never sends PLI/FIR on the stream connection, goal 1 brings nothing beyond the 1 s keyframe schedule. If it sends them very often, the 500 ms throttle bounds the extra keyframes. Escape hatch: `STREAM_KEYFRAME_ON_REQUEST=false`.
2. **QSV / Windows prebuilts are unproven.** If `h264_qsv` fails at startup it falls back to libx264 with a log line. A failure in the middle of a stream would end that playback with state `error` (Senbo retries).
3. **CPU on the laptop.** Decode, encode and filtering now share the Node process. The work runs on the libuv thread pool (set to 8 threads), not on the event loop. A slow encoder shows up as `STALL` lines and an empty send buffer in the stats line. The 300 ms send buffer is smaller than the old pipe buffering; raise `STREAM_SEND_BUFFER_MS` if it underruns. The cost is slower on-request IDRs.
4. **A native crash takes down the streamer** (it used to only kill ffmpeg). PM2 restarts it; Senbo sees `STREAMER_DOWN` briefly.
5. **HLS edge cases:** discontinuities are smoothed, but subtitles on an HLS item with a discontinuity can drift after it. Live HLS has not been tested.
6. **Memory:** about 340 MB RSS in a 10-minute soak, with one unexplained +41 MB step near the end. A slow native leak (decoder/filter re-creation on every seek) has not been ruled out beyond 10 minutes. A PM2 `max_memory_restart` (e.g. 1G) is a cheap safety net.
