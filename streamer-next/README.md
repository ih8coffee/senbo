# Streamer-next

Your Discord bot says "play this URL". Streamer-next joins the voice channel and goes live with it, with instant pause and seek.

- Hardware encoding: Intel (`h264_qsv`), NVIDIA (`h264_nvenc`) or CPU (`libx264`)
- Seeks in about 50 ms, pause and resume without restarting anything
- Keeps 24 fps films at 24 fps
- Picks the English audio track automatically
- Burns in subtitles

> **Use a throwaway account.** Discord only lets user accounts stream video, so this runs as a selfbot, which breaks Discord's Terms of Service. That account can be banned at any time.

```
Your bot  ──HTTP──▶  Streamer (decode · encode · pace)  ──Go Live──▶  Discord voice channel
```

**Contents:** [Quick start](#quick-start) · [Control it](#control-it-from-your-bot) · [Settings](#settings) · [Read the log](#read-the-log) · [Fix problems](#when-something-looks-wrong) · [Run it for real](#run-it-for-real) · [Security and limits](#security-and-limits)

---

## Quick start

You need **Node.js 22.4+** and a second Discord account that's in your server and allowed to connect and use video in the voice channel.

**1. Install.** Run in this folder (about 150 MB, mostly FFmpeg):

```bash
npm ci
```

**2. Configure.** Copy `streamer.env.example` to `streamer.env` and set:

```ini
STREAMER_USER_TOKEN=paste-the-throwaway-account-token
STREAMER_CONTROL_SECRET=any-long-random-string
STREAMER_CONTROL_PORT=7700
STREAM_ENCODER=h264_nvenc        # h264_qsv for Intel, libx264 for CPU
STREAM_CONSTANT_FPS=false
```

A wrong encoder falls back to `libx264` on its own.

**3. Start it.** On Windows you can double-click `start-streamer.cmd` instead.

```bash
node index.js
```

You're good when you see:

```
Encoder h264_nvenc checked OK.
Streamer logged in as your-account. In-process encoding (node-av) …
Control server on 127.0.0.1:7700
```

**4. Play a video.** Turn on Developer Mode in Discord to copy the server and voice channel IDs:

```bash
curl -X POST http://127.0.0.1:7700/play \
  -H "x-streamer-secret: any-long-random-string" \
  -H "content-type: application/json" \
  -d '{"guildId":"SERVER_ID","channelId":"VOICE_CHANNEL_ID",
       "item":{"title":"Test","path":"https://example.com/video.mp4"}}'
```

Then make your bot send the same requests.

---

## Control it from your bot

Plain JSON over HTTP. Every request carries the header `x-streamer-secret`. Commands run one at a time, so button spam can't tangle them.

| Route | Body | Does |
| --- | --- | --- |
| `POST /play` | `{guildId, channelId, start, item}` | Starts an item, replacing whatever was playing |
| `POST /pause` | | Freezes in place; nothing is closed |
| `POST /resume` | | Carries on from the exact frame |
| `POST /seek` | `{to: 95}` or `{by: -10}` | Jumps, in seconds |
| `GET /status` | | `{state, title, itemId, position, duration, error, profile, …}` — poll every few seconds to see when an item ends |
| `POST /profile` | `{name: "A" \| "B"}` | Film quality (A) or lower latency (B), live |
| `POST /stop` | | Ends the stream and leaves voice |

### The item

Only `path` is required.

| Field | What it's for |
| --- | --- |
| `path` | Video URL (HLS or a file) or a local file path |
| `title`, `id` | Shown in logs and `/status` |
| `audioPath` | Separate audio URL, like YouTube's split streams |
| `headers` | Sent with every request, as `"Name: value\r\n"` lines |
| `subtitle` | `{data, ext}` burns in a subtitle file sent as base64 (or `{path}` on the streamer's machine, `{si}` for a stream inside the video) |
| `audioIndex` | Force an audio track; otherwise English is picked |
| `durationSeconds` | Lets seeks clamp to the end |

**The URL must work from the streamer's machine.** A `127.0.0.1` link only works if whatever serves it runs on the same machine as the streamer.

**Errors** come back as `400 {"error": "Nothing is playing"}` and similar. A wrong secret is `401`.

---

## Settings

Everything lives in `streamer.env`. Restart after editing.

### The ones you'll actually change

| Setting | Set it to | Why |
| --- | --- | --- |
| `STREAM_ENCODER` | `h264_nvenc`, `h264_qsv` or `libx264` | Hardware encoding keeps the CPU free |
| `STREAM_CONSTANT_FPS` | `false` | Films stay at 24 fps instead of juddering at 30 |
| `STREAM_BITRATE_KBPS` | 2000–4000 | Higher looks better; keep it well under your upload speed |
| `STREAM_HEIGHT` | `720` | 720 looks clean at 3000 kbps |
| `STREAMER_LISTEN_HOST` | `127.0.0.1` | Change to `0.0.0.0` only when the bot runs elsewhere |
| `STREAM_PLAYOUT_DELAY_MS` | `300` | Viewers keep a small buffer, so short hiccups don't show |

<details>
<summary>All other settings, with defaults</summary>

| Setting | Default | What it does |
| --- | --- | --- |
| `STREAMER_CONTROL_PORT` | `7701` | Port of the control API |
| `STREAM_FPS` | `30` | Frame-rate cap |
| `STREAM_PROFILE` | `A` | A = film quality, B = lower latency |
| `STREAM_KEYFRAME_SEC` | `1` | Seconds between keyframes. Raising it makes freezes after packet loss longer |
| `STREAM_KEYFRAME_ON_REQUEST` | `true` | Send a keyframe at once when a viewer asks |
| `STREAM_SYNC_TOLERANCE_MS` | `80` | Drift allowed before audio and video are realigned. Lower values cause stutter |
| `STREAM_RTP_GAP_MS` | `1000` | Pauses at least this long reset stream timing on both tracks |
| `STREAM_READAHEAD_SEC` | `5` | Input buffered ahead to ride out network drops |
| `STREAM_SEND_BUFFER_MS` | `300` | Encoded media queued per track |
| `STREAM_PLI_MIN_INTERVAL_MS` | `500` | At most one forced keyframe per this many ms |
| `STREAM_X264_TUNE` / `_PRESET` / `_PARAMS` | `film` / `veryfast` / none | x264 options for profile A |
| `STREAM_TYPE` | `go-live` | Or `camera`, for webcam-style video |
| `STREAM_IDLE_LEAVE_MINUTES` | `10` | Leave voice after this long idle |
| `STREAMER_ENV_FILE` | | (environment only) load settings from another file |

</details>

---

## Read the log

Every 10 seconds of playback prints one line:

```
stats: video 24.0fps, max gap 52ms, stalls 0, slow sends 0, max send 6ms, sync fixes 0 | audio 50.0pkt/s, max gap 31ms, stalls 0 | A/V drift -20ms | PLI 0 | read-ahead 5.7s
```

| Field | Healthy | Means |
| --- | --- | --- |
| `fps` | The source's rate | 24.0 for films, 30.0 for most web video |
| `max gap` | Under twice a frame (83 ms at 24 fps) | Bigger = a visible hitch |
| `stalls` | 0 | Above 0, the whole process paused; check what else the machine is doing |
| `sync fixes` | 0 | Each fix bends frame timing; raise the sync tolerance if they keep coming |

Clean stats but choppy picture for viewers? The problem is after the streamer: the network or the viewers' connections.

---

## When something looks wrong

| Symptom | Cause | Fix |
| --- | --- | --- |
| Judder on every camera pan | 24 fps film sent at 30 fps | `STREAM_CONSTANT_FPS=false` |
| Freezes up to a second, audio fine | Video packets lost on the way to Discord (usually Wi-Fi upload) | Wired connection, lower bitrate, keep `STREAM_KEYFRAME_SEC=1` |
| Small hitches every few seconds, `stalls` > 0 | The machine is too busy | Close heavy work; keep the 300 ms viewer buffer |
| Voice slowly drifts ahead of lips | Stream timing nudged on one track only | Keep `STREAM_RTP_GAP_MS` at 1000+ |
| Stuck at 0.0 fps, "connection refused" | The item's URL points at `127.0.0.1` on another machine | Hand the streamer a URL it can reach |
| Wrong audio language | `Probe:` shows one audio track: no English in the source | Different source, or set `audioIndex` |
| "Couldn't join the voice channel" | Account not in the server or can't connect / use video | Invite it, allow Connect and Video |
| "Falling back to libx264" | GPU encoder didn't start (often an old driver) | Update the driver, or use `libx264` |

---

## Run it for real

- **Best machine:** wired internet and a GPU encoder. The bot can live somewhere else.
- **Keep it alive** with what you already use for Node: `pm2 start index.js --name streamer`, a scheduled task at logon, or a systemd service. Run it as a normal user, not admin.
- **One streamer per account.** Two streamers with the same token fight over the voice connection.

### Bot on another machine

Set `STREAMER_LISTEN_HOST=0.0.0.0`, point the bot at `http://STREAMER_IP:7700`, and let only the bot's machine in. On Windows, in admin PowerShell:

```powershell
New-NetFirewallRule -DisplayName "Streamer (bot only)" -Direction Inbound -Protocol TCP -LocalPort 7700 -RemoteAddress BOT_MACHINE_IP -Action Allow -Profile Private
```

Send subtitles inline as `{data, ext}`: file paths on the bot's machine don't exist on the streamer's.

---

## Security and limits

**Keep safe**
- The token is a full login. Keep `streamer.env` out of git and out of chats.
- The secret is the API's only lock. Make it long and random, and firewall the port.
- Run as a normal user: it reads video from the internet all day.

**Limits**
- One stream and one voice channel per account; H.264 output only.
- On-request keyframes take about 0.8 s in profile A, 0.3 s in profile B.
- Burned-in subtitles can't be switched off by viewers.

**Not proven yet**
- Whether Discord sends keyframe requests on Go Live (watch `PLI` in the log).
- Resending lost packets to Discord.
- Sessions longer than about two hours.
- ARM machines like the Raspberry Pi.

For the design and test results, see [NOTES.md](NOTES.md).

---

Built on [@dank074/discord-video-stream](https://github.com/dank074/Discord-video-stream) 7.0 and [node-av](https://www.npmjs.com/package/node-av).
