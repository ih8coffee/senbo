// Template for a media source. Files starting with "_" are NOT loaded.
// To add a source: copy this to src/sources/mysite.js, fill it in, restart "jarvis" in Hearth.
// The Jarvis log then shows "Media sources loaded: ..., mysite (mycmd)".
//
// Users say:  "jarvis, play mycmd <query> [season N] [episode N]"
//             (also "put on" / "stream" / "watch" instead of "play")
//
// module.exports = {
//   // Short id: used in item ids ("mysite:..."), history ids and log lines.
//   name: 'mysite',
//
//   // One-word commands this source claims (case-insensitive). A word claimed here takes
//   // priority over Jarvis' built-in play commands, e.g. claiming 'anime' replaces "play anime".
//   commands: ['mycmd'],
//
//   // query: the text after the command, with a trailing "season N" / "episode N" removed.
//   // opts:  { season: number|null, episode: number|null, user: { id, name }, guildId }
//   // Return null when nothing matches ("Nothing came up..."), throw an Error for real failures
//   // (its message is shown to the user).
//   async resolve(query, opts) {
//     return {
//       title: 'Something (2024)',                 // required: shown in Discord and history
//       url: 'https://cdn.example.com/master.m3u8', // required: video (or muxed) stream, or a file path
//                                                  //   on the STREAMER's machine
//       audioUrl: undefined,                       // optional: separate audio stream
//       headers: { Referer: 'https://example.com/', 'User-Agent': 'Mozilla/5.0' }, // optional,
//                                                  //   sent with url/audioUrl (and subtitle downloads)
//       subtitles: [                               // optional: English is picked if present, else the first
//         { lang: 'en', url: 'https://example.com/en.vtt' }, // downloaded by the bot
//         // { lang: 'en', file: 'C:\\subs\\ep1.srt' },      // a file on the BOT's machine
//         // { lang: 'en', text: '1\n00:00:01,000 --> 00:00:03,000\nHello\n' }, // the text itself
//       ],
//       durationSec: 1420,                         // optional
//       ids: { tmdb: 12345 },                      // optional: goes into the item id and watch history
//     };
//   },
// };
//
// Rules of thumb
// - Never return a 127.0.0.1/localhost url: the streamer may run on another machine
//   (the registry logs a warning if you do).
// - Links that expire are fine: playback can't be re-resolved later, same as play movie/tv/anime.
// - Keep secrets (API keys) in watch.env and read them with process.env.MY_KEY.
