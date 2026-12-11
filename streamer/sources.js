// sources.js — resolves Anivexa / Miruro / VidSrc into the item shape
// that index.js's ffmpegArgs() already understands.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scrapeVidsrc } from '@definisi/vidsrc-scraper';

const COORENLABS = (process.env.COORENLABS_BASE || 'http://localhost:3000').replace(/\/$/, '');

// ---------- helpers ----------

function headersToLines(obj) {
  if (!obj) return undefined;
  if (typeof obj === 'string') return obj;
  return Object.entries(obj)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\r\n') + '\r\n';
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

async function downloadSubtitle(url, label = 'sub') {
  if (!url) return undefined;
  try {
    const res = await fetch(url);
    if (!res.ok) return undefined;
    const ext = path.extname(new URL(url).pathname) || '.vtt';
    const file = path.join(os.tmpdir(), `senbo-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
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

// ---------- Anivexa ----------

async function resolveAnivexa({ anilistId, provider = 'senshi', audio = 'sub', episode = 1 }) {
  const p = String(provider).toLowerCase();
  const url = `${COORENLABS}/anime/anivexa/watch/${p}/${anilistId}/${audio}/${p}-${episode}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Anivexa watch failed: ${res.status}`);
  const data = await res.json();

  const streams = (data.streams || []).filter((s) => s.type !== 'embed' && s.isActive !== false);
  if (!streams.length) throw new Error('Anivexa returned no playable streams');

  // Prefer proxiedUrl (CoorenLabs rewrites HLS + headers for us).
  const best = streams.sort((a, b) => (b.priority || 0) - (a.priority || 0))[0];
  const mediaUrl = best.proxiedUrl || best.url;
  const headers = best.proxiedUrl
    ? undefined
    : headersToLines(mergeHeaders(best.headers, best.referer ? { Referer: best.referer } : {}));

  const sub = pickSubtitle(best.subtitles || data.subtitles);
  const subPath = sub ? await downloadSubtitle(sub.url, sub.label) : undefined;

  return {
    path: mediaUrl,
    headers,
    title: data.title || `AniList ${anilistId} ep ${episode}`,
    durationSeconds: undefined, // not reliably present in watch response
    subtitle: subPath ? { path: subPath } : undefined,
    intro: data.intro,
    outro: data.outro,
  };
}

// ---------- Miruro ----------

async function resolveMiruro({ anilistId, episode = 1, category = 'all', provider = 'all' }) {
  const url = `${COORENLABS}/anime/miruro/watch/${provider}/${anilistId}/${category}/${episode}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Miruro watch failed: ${res.status}`);
  const data = await res.json();

  const tracks = data.tracks || [];
  const track = tracks.find((t) => t.track === category) || tracks[0];
  if (!track) throw new Error('Miruro returned no tracks');

  const allStreams = [];
  for (const p of track.providers || []) {
    for (const server of p.servers || []) {
      for (const s of server.streams || []) {
        if (s.format === 'hls' || s.format === 'mp4') {
          allStreams.push({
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
  if (!allStreams.length) throw new Error('Miruro returned no playable streams');

  const best = allStreams[0];
  const headers = best.proxied ? undefined : headersToLines(best.headers);
  const subPath = best.subtitle ? await downloadSubtitle(best.subtitle.url, best.subtitle.label) : undefined;

  return {
    path: best.url,
    headers,
    title: data.title || `AniList ${anilistId} ep ${episode}`,
    durationSeconds: undefined,
    subtitle: subPath ? { path: subPath } : undefined,
  };
}

// ---------- VidSrc (movies / TV) ----------

async function resolveVidSrc({ tmdbId, type = 'movie', season = null, episode = null }) {
  const result = await scrapeVidsrc(
    String(tmdbId),
    type,
    type === 'tv' ? String(season) : null,
    type === 'tv' ? String(episode) : null,
    { timeout: 60000 }
  );
  if (!result.success || !result.hlsUrl) {
    throw new Error(`VidSrc scrape failed: ${result.error || 'no hlsUrl'}`);
  }

  // VidSrc HLS requires these headers — your input() already forwards them.
  const headers = headersToLines({
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
    Referer: 'https://cloudnestra.com/',
  });

  // subtitles[] are URL strings in the scraper's result.
  const subUrl = Array.isArray(result.subtitles) ? result.subtitles[0] : null;
  const subPath = subUrl ? await downloadSubtitle(subUrl, 'sub') : undefined;

  return {
    path: result.hlsUrl,
    headers,
    title: `${type === 'movie' ? 'Movie' : `S${season}E${episode}`} (TMDB ${tmdbId})`,
    durationSeconds: undefined,
    subtitle: subPath ? { path: subPath } : undefined,
  };
}

// ---------- dispatcher ----------

export async function resolveSource(source) {
  const type = String(source?.type || '').toLowerCase();
  switch (type) {
    case 'anivexa':
      return resolveAnivexa(source);
    case 'miruro':
      return resolveMiruro(source);
    case 'vidsrc':
      return resolveVidSrc(source);
    default:
      throw new Error(`Unknown source type "${type}" (use anivexa, miruro, or vidsrc)`);
  }
}