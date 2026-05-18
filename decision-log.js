const fs = require('fs');
const path = require('path');
const { atomicWriteJSON } = require('./utils/atomicWrite');
const logger = require('./utils/logger');

const LOG_PATH = path.join(__dirname, 'data', 'decisions.json');
const MAX_ENTRIES = 100;

let _cache = null;

function load() {
  if (_cache) return _cache;
  try {
    if (fs.existsSync(LOG_PATH)) {
      _cache = JSON.parse(fs.readFileSync(LOG_PATH, 'utf8'));
      if (!Array.isArray(_cache)) {
        logger.warn('[decision-log] File bukan array, reset');
        _cache = [];
      }
      return _cache;
    }
  } catch {
    logger.warn('[decision-log] File corrupt, reset');
    _cache = []; // set agar tidak retry baca file rusak tiap call
  }
  _cache = [];
  return _cache;
}

function save(entries) {
  try {
    atomicWriteJSON(LOG_PATH, entries);
    _cache = entries;
  } catch (err) {
    logger.error(`[decision-log] Save gagal: ${err.message}`);
  }
}

function sanitize(text, maxLen = 280) {
  if (!text) return '';
  return String(text).replace(/[\r\n]+/g, ' ').trim().slice(0, maxLen);
}

function record({ actor, action, pair, reasoning, outcome, alternatives = [], dryRun = false, details = null }) {
  const entries = load();

  const entry = {
    id: `dec_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,  // BUG-05: ms-collision pada burst order
    timestamp: new Date().toISOString(),
    actor,          // SCREENER | MANAGER | GENERAL
    action,         // buy | sell | hold | skip
    pair: pair || null,
    reasoning: sanitize(reasoning),
    outcome: sanitize(outcome),
    alternatives: alternatives.slice(0, 8).map((a) => sanitize(a)),
    dryRun,
    details: details || null,  // data terstruktur untuk tampilan UI yang kaya
  };

  entries.unshift(entry);

  if (entries.length > MAX_ENTRIES) entries.splice(MAX_ENTRIES);
  save(entries);

  logger.info(`[decision] [${actor}] ${(action || '').toUpperCase()} ${pair || ''} | ${entry.reasoning}`);
  return entry;
}

function getRecent(count = 10, offset = 0) {
  // BUG-FIX | normalize negative count/offset, hindari Array.slice quirk
  // Sebelumnya slice(0, -5) return semua kecuali 5 terakhir | confusing
  const safeCount  = Math.max(0, Math.min(count, 1000));   // cap atas
  const safeOffset = Math.max(0, offset);
  return load().slice(safeOffset, safeOffset + safeCount);
}

function getTotalCount() {
  return load().length;
}

function formatForContext(count = 5) {
  const entries = getRecent(count);
  if (!entries.length) return 'Belum ada keputusan sebelumnya.';

  return entries
    .map((e) => `[${e.timestamp.slice(0, 16)}] ${e.actor} → ${(e.action || '').toUpperCase()} ${e.pair || ''}: ${e.reasoning}`)
    .join('\n');
}

function invalidateCache() {
  _cache = null;
}

module.exports = { record, getRecent, getTotalCount, formatForContext, invalidateCache };
