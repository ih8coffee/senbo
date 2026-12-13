// Media source plugins. Drop a .js file in this folder and restart Jarvis: no other file changes.
// See _example.js for the contract. Files named index.js or starting with "_" are not loaded.
//
//   module.exports = { name, commands: ['word', ...], async resolve(query, opts) { return { title, url, ... } } }
//
// "jarvis, play <word> <query> [season N] [episode N]" → resolve(query, opts) → streamer item → /play.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const logger = require('../logger');
const { WATCH } = require('../config');

const sources = []; // loaded modules, in file-name order
const byCommand = new Map(); // command word (lower case) → module

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0']);
const streamerIsLocal = LOCAL_HOSTS.has(String(WATCH.streamerHost || '127.0.0.1').toLowerCase());

function load() {
  const files = fs.readdirSync(__dirname).filter((f) => f.endsWith('.js') && f !== 'index.js' && !f.startsWith('_')).sort();
  for (const file of files) {
    let mod;
    try {
      mod = require(path.join(__dirname, file));
    } catch (err) {
      logger.warn(`Media source ${file} failed to load: ${err.message}`);
      continue;
    }
    if (!mod || typeof mod.name !== 'string' || !mod.name.trim() || !Array.isArray(mod.commands) || typeof mod.resolve !== 'function') {
      logger.warn(`Media source ${file} skipped: it must export { name, commands: [...], async resolve(query, opts) }`);
      continue;
    }
    const claimed = [];
    for (const raw of mod.commands) {
      const cmd = String(raw).trim().toLowerCase();
      if (!/^[a-z0-9][\w-]*$/.test(cmd)) { logger.warn(`Media source ${mod.name}: command "${raw}" ignored (one word, letters/digits/-/_ only)`); continue; }
      if (byCommand.has(cmd)) { logger.warn(`Media source ${mod.name}: command "${cmd}" already belongs to ${byCommand.get(cmd).name}, ignored`); continue; }
      byCommand.set(cmd, mod);
      claimed.push(cmd);
    }
    if (!claimed.length) { logger.warn(`Media source ${mod.name} (${file}) has no usable commands, skipped`); continue; }
    sources.push({ mod, commands: claimed });
  }
  logger.info(`Media sources loaded: ${sources.length ? sources.map((s) => `${s.mod.name} (${s.commands.join(', ')})`).join('; ') : 'none'}`);
}

/** The source module that claims this command word, or null. */
function findSource(command) {
  return byCommand.get(String(command || '').trim().toLowerCase()) || null;
}

// ---------- result → streamer item ----------

function warnIfLocal(name, field, value) {
  if (!value) return;
  if (/^https?:\/\//i.test(value)) {
    let host = '';
    try { host = new URL(value).hostname.toLowerCase(); } catch { return; }
    if (LOCAL_HOSTS.has(host)) {
      logger.warn(`Media source ${name}: ${field} points at ${host}, which won't work if the streamer runs on another machine (streamer: ${WATCH.streamerHost}).`);
    }
  } else if (!streamerIsLocal) {
    logger.warn(`Media source ${name}: ${field} is a file path; the streamer on ${WATCH.streamerHost} opens it on ITS machine, so the path must exist there.`);
  }
}

function headerString(h) {
  if (!h) return undefined;
  if (typeof h === 'string') return h.trim() ? h : undefined;
  const s = Object.entries(h).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${k}: ${v}\r\n`).join('');
  return s || undefined;
}

function itemId(name, r) {
  const ids = r.ids && typeof r.ids === 'object' ? Object.entries(r.ids).filter(([, v]) => v !== undefined && v !== null && v !== '') : [];
  const part = ids.length
    ? ids.map(([k, v]) => `${k}=${v}`).join(',')
    : crypto.createHash('sha1').update(String(r.url)).digest('hex').slice(0, 12);
  return `${name}:${part}`;
}

const isEnglish = (lang) => /^(en|eng|english)\b/i.test(String(lang || '').trim()) || /english/i.test(String(lang || ''));
function pickSubtitle(list) {
  if (!Array.isArray(list)) return null;
  const usable = list.filter((s) => s && (s.url || s.file || s.text));
  return usable.find((s) => isEnglish(s.lang)) || usable[0] || null;
}

const SUB_DIR = path.join(os.tmpdir(), 'senbo-subs');
const SUB_EXT = ['.srt', '.vtt', '.ass', '.ssa'];
function sniffExt(text) {
  if (/^﻿?WEBVTT/.test(text)) return '.vtt';
  if (/^﻿?\s*\[Script Info\]/i.test(text)) return '.ass';
  return '.srt';
}
function cleanOldSubs() {
  try {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const f of fs.readdirSync(SUB_DIR)) {
      const p = path.join(SUB_DIR, f);
      if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
    }
  } catch { /* nothing to clean */ }
}

/** Subtitle entry → a local file path (the existing withInlineSubtitle() reads it and sends it inline). */
async function subtitleFile(sub, headers) {
  if (sub.file) return sub.file; // already on this machine
  let text = sub.text;
  let ext = '';
  if (!text) {
    const res = await fetch(sub.url, { headers: headers || {}, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`subtitle download answered ${res.status}`);
    text = await res.text();
    try { ext = path.extname(new URL(sub.url).pathname).toLowerCase(); } catch { /* keep sniffing */ }
  }
  if (!SUB_EXT.includes(ext)) ext = sniffExt(text);
  fs.mkdirSync(SUB_DIR, { recursive: true });
  cleanOldSubs();
  const file = path.join(SUB_DIR, crypto.createHash('sha1').update(text).digest('hex').slice(0, 16) + ext);
  fs.writeFileSync(file, text);
  return file;
}

async function toItem(name, r) {
  if (!r.url || typeof r.url !== 'string') throw new Error(`${name} returned no url`);
  warnIfLocal(name, 'url', r.url);
  warnIfLocal(name, 'audioUrl', r.audioUrl);
  const item = {
    id: itemId(name, r),
    title: String(r.title || path.basename(r.url.split('?')[0]) || r.url),
    path: r.url,
  };
  if (r.audioUrl) item.audioPath = r.audioUrl;
  const headers = headerString(r.headers);
  if (headers) item.headers = headers;
  if (Number.isFinite(r.durationSec)) item.durationSeconds = r.durationSec;
  if (Number.isFinite(r.fps)) item.fps = r.fps;
  const sub = pickSubtitle(r.subtitles);
  if (sub) {
    try {
      item.subtitle = { path: await subtitleFile(sub, r.headers && typeof r.headers === 'object' ? r.headers : undefined) };
    } catch (err) {
      logger.warn(`Media source ${name}: subtitle skipped (${err.message})`);
    }
  }
  return item;
}

/**
 * Runs the source that claims `command` and converts its result to the streamer item shape.
 * Resolves to { item, ids, source }. Throws (err.nothing = true) when the source found nothing.
 */
async function resolveItem(command, query, opts = {}) {
  const mod = findSource(command);
  if (!mod) throw new Error(`no media source handles "${command}"`);
  const r = await mod.resolve(query, opts);
  if (!r) throw Object.assign(new Error(`nothing came up on ${mod.name} for "${query}"`), { nothing: true });
  const item = await toItem(mod.name, r);
  return { item, ids: { [mod.name]: item.id, ...(r.ids || {}) }, source: mod.name };
}

load();

module.exports = { findSource, resolveItem, list: () => sources.map((s) => ({ name: s.mod.name, commands: s.commands })) };
