// The friend's media server: "jarvis, stream frieren" for things that aren't in our own library.
// Titles are looked up on AniList (anime) or IMDb (everything else), then the endpoint is asked for
// that id + episode. Set the URLs in watch.env (see FRIEND_* there); placeholders get filled in:
//   {anilist} {mal} {imdb} {season} {episode} {title}
// The endpoint can either BE the video (mp4 / m3u8 / mkv), or answer with JSON that contains the
// video link in one of: url, stream, src, file, hls, link (subtitle link optional: subtitles / subtitle / vtt).
const { searchAnilist, searchImdb } = require('./mediaSearch');
const history = require('./history');

const env = (k) => (process.env[k] || '').trim();
const FRIEND = {
  animeUrl: env('FRIEND_ANIME_URL'), // e.g. http://friend:1234/api/anime/{anilist}/{episode}
  movieUrl: env('FRIEND_MOVIE_URL'), // e.g. http://friend:1234/api/movie/{imdb}
  tvUrl: env('FRIEND_TV_URL'), // e.g. http://friend:1234/api/tv/{imdb}/{season}/{episode}
  headers: env('FRIEND_HEADERS'), // optional, e.g. "Authorization: Bearer abc" (several: separate with ||)
};
FRIEND.enabled = Boolean(FRIEND.animeUrl || FRIEND.movieUrl || FRIEND.tvUrl);

const norm = (s) => (s || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** "frieren", "frieren 5", "frieren episode 5", "breaking bad s2e3", "breaking bad season 2 episode 3" */
function parseQuery(q) {
  q = q.trim();
  let m = q.match(/^(.*?)\s+s(?:eason)?\s*(\d{1,2})\s*e(?:p(?:isode)?)?\s*(\d{1,4})$/i) || q.match(/^(.*?)\s+season\s+(\d{1,2})\s+episode\s+(\d{1,4})$/i);
  if (m) return { title: m[1], season: +m[2], episode: +m[3] };
  m = q.match(/^(.*?)\s+(?:episode\s+|ep\.?\s*|#)(\d{1,4})$/i) || q.match(/^(.*?\D)\s+(\d{1,4})$/);
  if (m) return { title: m[1], season: null, episode: +m[2] };
  return { title: q, season: null, episode: null };
}

/** IMDb's ranking decides what the title means (it sorts by popularity); if that's an anime AniList
 *  knows too, the AniList entry is used (anime episode numbers). Returns { hit, exact }. */
async function lookup(title) {
  const [ani, imdb] = await Promise.all([searchAnilist(title, 6).catch(() => []), searchImdb(title, 5).catch(() => [])]);
  const t = norm(title);
  const top = imdb[0] || null;
  const sameAs = (x) =>
    ani.find((a) => a.isSeries === x.isSeries && (a.altTitles.some((n) => norm(n) === norm(x.title)) ||
      (a.year && x.year && Math.abs(a.year - x.year) <= 1 && a.altTitles.some((n) => norm(n).startsWith(t)))));
  let hit = top ? sameAs(top) || top : ani[0] || null;
  // IMDb's top hit doesn't even contain the words but an anime does: go with the anime.
  if (top && !norm(top.title).includes(t)) {
    const a = ani.find((x) => x.altTitles.some((n) => norm(n).includes(t)));
    if (a) hit = a;
  }
  if (!hit) return { hit: null, exact: false };
  const exact = [hit.title, ...(hit.altTitles || [])].some((n) => norm(n) === t) || (top && norm(top.title) === t);
  return { hit, exact };
}

/** Where to pick up a show: unfinished episode (with position), else the one after the last finished, else 1. */
function resumePoint(target) {
  const key = target.source === 'anilist' ? 'anilist' : 'imdb';
  const past = history.recent(200).filter((e) => String(e.ids?.[key]) === String(target.id));
  const lastEntry = past[0];
  if (!lastEntry) return { season: target.isSeries && target.source === 'imdb' ? 1 : null, episode: target.isSeries ? 1 : null, start: 0 };
  if (!target.isSeries) return { season: null, episode: null, start: lastEntry.finished ? 0 : lastEntry.positionSec || 0 };
  if (!lastEntry.finished && (lastEntry.positionSec || 0) > 60) return { season: lastEntry.season, episode: lastEntry.episode, start: lastEntry.positionSec };
  return { season: lastEntry.season, episode: (lastEntry.episode || 0) + 1, start: 0 };
}

/** "jarvis, stream frieren 5" → a target the streamer can play. */
async function resolveFriend(query) {
  // The whole query first, so "Blade Runner 2049" isn't read as episode 2049 of "Blade Runner".
  let q = { title: query.trim(), season: null, episode: null };
  let { hit, exact } = await lookup(q.title);
  const parsed = parseQuery(query);
  if (!exact && parsed.episode != null) {
    const again = await lookup(parsed.title);
    if (again.hit) { hit = again.hit; q = parsed; }
  }
  if (!hit) return null;
  const target = {
    source: hit.source, id: hit.id, malId: hit.malId || null, title: hit.title, year: hit.year,
    isSeries: hit.isSeries, totalEpisodes: hit.episodes || null, image: hit.image, url: hit.url,
    season: null, episode: null, start: 0,
  };
  if (hit.source === 'anilist' && !FRIEND.animeUrl) return { unsupported: 'anime' };
  if (hit.source === 'imdb' && !hit.isSeries && !FRIEND.movieUrl) return { unsupported: 'movies' };
  if (hit.source === 'imdb' && hit.isSeries && !FRIEND.tvUrl) return { unsupported: 'TV shows' };
  if (q.episode != null && target.isSeries) {
    target.season = target.source === 'imdb' ? q.season || 1 : null;
    target.episode = q.episode;
  } else {
    Object.assign(target, resumePoint(target));
  }
  return { target };
}

function fill(template, t) {
  const v = { anilist: t.id, mal: t.malId, imdb: t.id, season: t.season ?? 1, episode: t.episode ?? 1, title: t.title };
  return template.replace(/\{(\w+)\}/g, (m, k) => (v[k] == null ? m : encodeURIComponent(String(v[k]))));
}

function headerObj() {
  const h = {};
  for (const line of FRIEND.headers.split('||')) {
    const i = line.indexOf(':');
    if (i > 0) h[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return h;
}

/** Asks the friend's server for the video. Returns { url, subtitleUrl, headers } or throws. */
async function streamFor(t) {
  const template = t.source === 'anilist' ? FRIEND.animeUrl : t.isSeries ? FRIEND.tvUrl : FRIEND.movieUrl;
  const url = fill(template, t);
  const headers = headerObj();
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  if (res.status === 404) throw Object.assign(new Error('NOT_FOUND'), { notFound: true });
  if (!res.ok) throw new Error(`the friend's server answered ${res.status}`);
  const type = (res.headers.get('content-type') || '').toLowerCase();
  if (!type.includes('json')) {
    res.body?.cancel?.().catch(() => {}); // the link itself is the video
    return { url, subtitleUrl: null, headers };
  }
  const j = await res.json();
  const pick = (...keys) => {
    for (const k of keys) {
      const v = j?.[k] ?? j?.data?.[k];
      if (typeof v === 'string' && /^https?:\/\//i.test(v)) return v;
      if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
      if (Array.isArray(v) && v[0]?.url) return v[0].url;
    }
    return null;
  };
  const video = pick('url', 'stream', 'src', 'file', 'hls', 'link');
  if (!video) throw new Error("the friend's server didn't send a video link");
  return { url: video, subtitleUrl: pick('subtitles', 'subtitle', 'vtt', 'srt'), headers };
}

/** The episode before/after (step -1 / +1). null when there isn't one we know of. */
function neighbour(t, step) {
  if (!t.isSeries || t.episode == null) return null;
  const ep = t.episode + step;
  if (ep < 1) {
    if (t.source === 'imdb' && (t.season || 1) > 1) return null; // unknown length of the previous season
    return null;
  }
  if (t.source === 'anilist' && t.totalEpisodes && ep > t.totalEpisodes) return null;
  return { ...t, episode: ep, start: 0 };
}

/** IMDb shows: after the last episode of a season, try episode 1 of the next one. */
const nextSeason = (t) => (t.source === 'imdb' && t.isSeries ? { ...t, season: (t.season || 1) + 1, episode: 1, start: 0 } : null);

function headerString(h) {
  return Object.entries(h).map(([k, v]) => `${k}: ${v}`).join('\r\n');
}

module.exports = { FRIEND, resolveFriend, streamFor, neighbour, nextSeason, headerString };
