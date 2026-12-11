// Watch history: everything Jarvis has played, newest last, kept in data/watch-history.json.
const fs = require('fs');
const path = require('path');
const logger = require('./logger');

const FILE = path.join(__dirname, '..', 'data', 'watch-history.json');
const KEEP = 2000;

let entries = null;

function load() {
  if (entries) return entries;
  try {
    entries = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!Array.isArray(entries)) entries = [];
  } catch {
    entries = [];
  }
  return entries;
}

function save() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(entries.slice(-KEEP), null, 2));
    fs.renameSync(tmp, FILE);
  } catch (err) {
    logger.error('Could not save watch history:', err);
  }
}

/** Starts a history entry when something begins playing. Returns the entry (update it later). */
function begin(info) {
  load();
  const entry = {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    startedAt: new Date().toISOString(),
    endedAt: null,
    title: info.title,
    kind: info.kind, // 'movie' | 'episode'
    series: info.series || null,
    season: info.season ?? null,
    episode: info.episode ?? null,
    year: info.year ?? null,
    url: info.url || null,
    ids: info.ids || {}, // e.g. { youtube }
    by: info.by || null, // { id, name }
    guildId: info.guildId || null,
    durationSec: info.durationSec ?? null,
    positionSec: info.startSec || 0, // furthest point reached
    finished: false,
  };
  entries.push(entry);
  save();
  return entry;
}

/** Records progress. finished = it played to the end. */
function update(entry, { positionSec, finished, ended } = {}) {
  if (!entry) return;
  if (Number.isFinite(positionSec)) entry.positionSec = Math.max(entry.positionSec || 0, Math.round(positionSec));
  if (finished) entry.finished = true;
  if (ended || finished) entry.endedAt = new Date().toISOString();
  save();
}

/** Newest first. filter: optional text matched against title/series. */
function recent(limit = 10, filter = '') {
  const f = filter.trim().toLowerCase();
  return load()
    .filter((e) => !f || `${e.title} ${e.series || ''}`.toLowerCase().includes(f))
    .slice(-limit)
    .reverse();
}

module.exports = { begin, update, recent };
