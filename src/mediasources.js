// src/mediaSources.js — resolves Anivexa / Miruro / TMDB-Embed-API into the
// same `item` shape watch.js already sends to the streamer's /play.
const fs = require('fs');
const os = require('os');
const path = require('path');

const COORENLABS = (process.env.COORENLABS_BASE || 'http://localhost:3000').replace(/\/$/, '');
const TMDB_KEY = (process.env.TMDB_API_KEY || '').trim();
const TMDB_EMBED = (process.env.TMDB_EMBED_BASE || 'http://127.0.0.1:9090').replace(/\/$/, '');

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
    } else Object.assign(out, s);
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
  } catch { return undefined; }
}

function pickSubtitle(subs) {
  if (!Array.isArray(subs) || !subs.length) return undefined;
  const def = subs.find((s) => s.default) || subs[0];
  return { url: def.proxiedUrl || def.file || def.url };
}

// ---------- Anivexa ----------

async function resolveAnivexa({ anilistId, provider = 'senshi', audio = 'sub', episode = 1 }) {
  const p = String(provider).toLowerCase();
  const url = `${COORENLABS}/anime/anivexa/watch/${p}/${anilistId}/${audio}/${p}-${episode}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Anivexa watch failed: HTTP ${res.status}`);
  const data = await res.json();
  const streams = (data.streams || []).filter((s) => s.type !== 'embed' && s.isActive !== false);
  if (!streams.length) throw new Error('Anivexa returned no playable streams');
  const best = streams.sort((a, b) => (b.priority || 0) - (a.priority || 0))[0];
  const mediaUrl = best.proxiedUrl || best.url;
  const headers = best.proxiedUrl ? undefined : headersToLines(mergeHeaders(best.headers, best.referer ? { Referer: best.referer } : {}));
  const sub = pickSubtitle(best.subtitles || data.subtitles);
  const subPath = sub ? await downloadSubtitle(sub.url) : undefined;
  return {
    id: `anivexa:${anilistId}:${episode}`,
    title: data.title || `AniList ${anilistId} ep ${episode}`,
    path: mediaUrl,
    headers,
    subtitle: subPath ? { path: subPath } : undefined,
    durationSeconds: undefined,
  };
}

// ---------- Miruro ----------

async function resolveMiruro({ anilistId, episode = 1, category = 'all', provider = 'all' }) {
  const url = `${COORENLABS}/anime/miruro/watch/${provider}/${anilistId}/${category}/${episode}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Miruro watch failed: HTTP ${res.status}`);
  const data = await res.json();
  const tracks = data.tracks || [];
  const track = tracks.find((t) => t.track === category) || tracks[0];
  if (!track) throw new Error('Miruro returned no tracks');
  const flat = [];
  for (const p of track.providers || []) {
    for (const server of p.servers || []) {
      for (const s of server.streams || []) {
        if (s.format === 'hls' || s.format === 'mp4') {
          flat.push({ url: s.proxiedUrl || s.url, proxied: !!s.proxiedUrl, headers: server.headers, subtitle: pickSubtitle(p.subtitles) });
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

// ---------- TMDB-Embed-API (replaces the old VidSrc scraper) ----------
//
// Response shape: { success, streams: [ { name, title, url, quality, provider, subtitles? } ] }
// Real HLS is served via /m3u8-proxy?url=…; full-file downloads come through
// /ts-proxy?url=… (20-66 GB MKVs — unusable for live streaming). The picker
// below strongly prefers HLS over ts-proxy, prefers 1080p (matching the
// streamer's 720p output), and rewards streams with subtitles.

function pickBestStream(streams) {
  const candidates = (streams || [])
    .filter((s) => typeof s.url === 'string' && s.url.length > 0)
    .map((s) => {
      let score = 0;
      const url = s.url;

      // HLS (m3u8-proxy) is a real stream; ts-proxy is a whole-file download.
      if (/\/m3u8-proxy/.test(url)) score += 100;
      else if (/\/ts-proxy/.test(url)) score += 30;

      // Aim for 1080p — slightly above the streamer's 720p output but small enough to stream.
      const q = String(s.quality || '').toLowerCase();
      if (q.includes('1080')) score += 50;
      else if (q.includes('720')) score += 40;
      else if (q.includes('auto')) score += 20;
      else if (q.includes('480')) score += 15;
      else if (q.includes('360')) score += 5;
      else if (q.includes('2160') || q.includes('4k')) score += 10;

      if (Array.isArray(s.subtitles) && s.subtitles.length) score += 10;

      // Known decoy domain — fake proxy URL that never resolves to real media.
      if (/fzmovies\.cms/i.test(url)) score -= 500;

      return { s, score };
    })
    .sort((a, b) => b.score - a.score);

  return candidates[0]?.s;
}

async function resolveVidsrc({ tmdbId, type = 'movie', season = null, episode = null }) {
  const kind = type === 'tv' ? 'series' : 'movie';
  let url = `${TMDB_EMBED}/api/streams/${kind}/${tmdbId}`;
  if (type === 'tv') {
    if (!Number.isInteger(season) || !Number.isInteger(episode)) {
      throw new Error(`TV playback needs season and episode (got season=${season}, episode=${episode})`);
    }
    url += `?season=${season}&episode=${episode}`;
  }

  const res = await fetch(url, { signal: AbortSignal.timeout(90000) });
  if (!res.ok) throw new Error(`TMDB-Embed-API answered HTTP ${res.status} for ${url}`);
  const data = await res.json();

  if (data.success === false) {
    throw new Error(`TMDB-Embed-API reported failure for TMDB ${tmdbId}: ${data.error || 'no error text'}`);
  }

  const streams = Array.isArray(data.streams) ? data.streams : [];
  if (!streams.length) throw new Error(`No streams returned for TMDB ${tmdbId} (${kind}${type === 'tv' ? ` S${season}E${episode}` : ''})`);

  const best = pickBestStream(streams);
  if (!best) throw new Error('TMDB-Embed-API returned streams but none had a usable URL');

  const headers = best.headers ? headersToLines(best.headers) : undefined;

  // Prefer an English subtitle track, otherwise the first one offered.
  const sub = Array.isArray(best.subtitles)
    ? (best.subtitles.find((x) => /^en/i.test(x.lang || '')) || best.subtitles[0])
    : null;
  const subPath = sub?.url ? await downloadSubtitle(sub.url) : undefined;

  // Titles from some providers contain a newline and a size — keep just the first line.
  const cleanTitle = String(best.title || '').split('\n')[0].trim();
  const qualityTag = best.quality ? ` [${best.quality}]` : '';
  const providerTag = best.provider ? ` via ${best.provider}` : '';
  const fallback = type === 'movie' ? `Movie TMDB ${tmdbId}` : `S${season}E${episode} TMDB ${tmdbId}`;
  const title = (cleanTitle || fallback) + qualityTag + providerTag;

  return {
    id: `tmdbembed:${tmdbId}:${type}:${season ?? ''}:${episode ?? ''}:${best.provider || 'any'}:${best.quality || ''}`,
    title: title.slice(0, 256),
    path: best.url,
    headers,
    subtitle: subPath ? { path: subPath } : undefined,
    durationSeconds: undefined,
  };
}

// ---------- TMDB search (used by watch.js to resolve a title to an id) ----------

async function tmdbSearch(query) {
  if (!TMDB_KEY) throw new Error('TMDB_API_KEY is not set in watch.env');
  const url = `https://api.themoviedb.org/3/search/multi?api_key=${TMDB_KEY}&query=${encodeURIComponent(query)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`TMDB search failed: HTTP ${res.status}`);
  const data = await res.json();
  const hits = (data.results || []).filter((r) => r.media_type === 'movie' || r.media_type === 'tv');
  if (!hits.length) throw new Error(`No TMDB match for "${query}"`);
  return hits.slice(0, 5).map((r) => ({
    type: r.media_type,
    tmdbId: r.id,
    title: r.title || r.name,
    year: (r.release_date || r.first_air_date || '').slice(0, 4),
  }));
}

module.exports = { resolveAnivexa, resolveMiruro, resolveVidsrc, tmdbSearch };
