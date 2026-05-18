'use strict';

/**
 * utils/category.js | Pair categorization helper.
 *
 * Tiga layer resolution (priority desc):
 *   1. Manual mapping       data/pair-categories.json       | source of truth
 *   2. Auto-classified file data/pair-categories-auto.json  | hasil bg job
 *   3. Live multi-signal    autoCategorize.classify()       | best-effort
 *   4. Fallback             'mid_cap'                       | aman
 *
 * Background job (bot/categoryDiscovery.js) update pair-categories-auto.json
 * harian: untuk semua pair Indodax yang tidak ada di manual file, hitung
 * classification multi-signal (mcap + ATR + name pattern) lalu persist.
 *
 * Pair yang masuk fallback di-LOG + di-PERSIST ke data/unmapped-pairs.json
 * untuk review periodik. Telegram notifikasi dikirim sekali per pair baru.
 *
 * Update manual: edit data/pair-categories.json langsung | perubahan
 * langsung terbaca karena di-load setiap call (cached 60 detik).
 */

const fs = require('fs');
const path = require('path');
const logger = require('./logger');
const { atomicWriteJSON } = require('./atomicWrite');

const CATEGORIES_PATH = path.join(__dirname, '..', 'data', 'pair-categories.json');
const AUTO_PATH       = path.join(__dirname, '..', 'data', 'pair-categories-auto.json');
const UNMAPPED_PATH   = path.join(__dirname, '..', 'data', 'unmapped-pairs.json');
const VALID_CATEGORIES = ['large_cap', 'mid_cap', 'small_cap', 'memecoin'];
const DEFAULT_CATEGORY = 'mid_cap';

let _cache = null;
let _cacheAt = 0;
let _autoCache = null;
let _autoCacheAt = 0;
const CACHE_TTL_MS = 60_000; // 1 menit | manual edit ke JSON langsung terbaca cepat

// In-memory set pair yang sudah di-warn | hindari spam log dalam 1 sesi
const _warnedUnmapped = new Set();

// Optional notifier dependency injection (telegram). Di-set dari startup/scheduler.
let _telegramNotify = null;
function setNotifier(fn) { _telegramNotify = (typeof fn === 'function') ? fn : null; }

// Batch notifier | kumpulkan pair baru, kirim satu ringkasan setelah 15 detik diam
const _pendingNewPairs = [];
let _batchTimer = null;
const BATCH_DEBOUNCE_MS = 15000;

function _flushNewPairNotif() {
  _batchTimer = null;
  if (!_pendingNewPairs.length || !_telegramNotify) return;
  const pairs = [..._pendingNewPairs];
  _pendingNewPairs.length = 0;

  // Group by category | list simbol saja (tanpa /IDR) agar ringkas
  const byCategory = {};
  for (const p of pairs) {
    const cat = p.assignedCategory || 'mid_cap';
    (byCategory[cat] = byCategory[cat] || []).push(p.pair.replace('/IDR', ''));
  }

  const lines = [`🏷 *${pairs.length} pair baru* belum di-mapping manual:`];
  const CAT_LABEL = { large_cap: 'Large', mid_cap: 'Mid', small_cap: 'Small', memecoin: 'Meme' };
  for (const [cat, symbols] of Object.entries(byCategory)) {
    const label = CAT_LABEL[cat] || cat;
    // Potong kalau simbol terlalu banyak | sisakan ruang untuk label & truncation note
    const MAX_SYMBOLS = 60;
    const shown = symbols.slice(0, MAX_SYMBOLS).join(', ');
    const more  = symbols.length > MAX_SYMBOLS ? ` +${symbols.length - MAX_SYMBOLS} lagi` : '';
    lines.push(`*${label} (/IDR):* ${shown}${more}`);
  }
  lines.push(`_Edit \`data/pair-categories.json\` untuk override._`);

  // Guard panjang pesan Telegram (maks 4096 char)
  let msg = lines.join('\n');
  if (msg.length > 3800) {
    msg = msg.slice(0, 3750) + `\n…_(pesan terpotong)_`;
  }
  Promise.resolve(_telegramNotify(msg)).catch(() => {});
}

function _loadCategories() {
  if (_cache && Date.now() - _cacheAt < CACHE_TTL_MS) return _cache;
  try {
    const raw = fs.readFileSync(CATEGORIES_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    const map = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (k.startsWith('_')) continue;
      if (typeof v !== 'string' || !VALID_CATEGORIES.includes(v)) {
        logger.warn(`[category] Pair ${k} punya kategori invalid '${v}', skip`);
        continue;
      }
      map[k] = v;
    }
    _cache = map;
    _cacheAt = Date.now();
    return map;
  } catch (err) {
    logger.warn(`[category] Gagal load pair-categories.json: ${err.message} | pakai fallback`);
    _cache = {};
    _cacheAt = Date.now();
    return _cache;
  }
}

// Auto-classifier | wrapped untuk backward compat (test masih reference fungsi ini).
// Implementasi pindah ke utils/autoCategorize.js untuk modularisasi.
const { classifyByMarketCap: _classifyMcap, classify: _classifyMulti } =
  require('./autoCategorize');

/**
 * Auto-classify by market cap saja | lightweight legacy helper.
 * Untuk classifier penuh (multi-signal), pakai utils/autoCategorize.classify().
 */
function classifyByMarketCap(marketCapUSD) {
  return _classifyMcap(marketCapUSD);
}

/**
 * Load auto-classified file (data/pair-categories-auto.json).
 * Format: { "PAIR/IDR": { category, confidence, lastClassifiedAt, signals } }
 */
function _loadAutoCategories() {
  if (_autoCache && Date.now() - _autoCacheAt < CACHE_TTL_MS) return _autoCache;
  try {
    if (!fs.existsSync(AUTO_PATH)) {
      _autoCache = {};
      _autoCacheAt = Date.now();
      return _autoCache;
    }
    const parsed = JSON.parse(fs.readFileSync(AUTO_PATH, 'utf8'));
    _autoCache = parsed || {};
    _autoCacheAt = Date.now();
    return _autoCache;
  } catch (err) {
    logger.warn(`[category] Gagal load pair-categories-auto.json: ${err.message}`);
    _autoCache = {};
    _autoCacheAt = Date.now();
    return _autoCache;
  }
}

function _loadUnmapped() {
  try {
    if (!fs.existsSync(UNMAPPED_PATH)) return {};
    return JSON.parse(fs.readFileSync(UNMAPPED_PATH, 'utf8'));
  } catch (err) {
    logger.warn(`[category] Gagal load unmapped-pairs.json: ${err.message}`);
    return {};
  }
}

function _persistUnmapped(pair, info) {
  try {
    const data = _loadUnmapped();
    data[pair] = info;
    atomicWriteJSON(UNMAPPED_PATH, data);
  } catch (err) {
    logger.warn(`[category] Gagal write unmapped-pairs.json: ${err.message}`);
  }
}

/**
 * Lookup kategori untuk pair (4-layer resolution).
 *
 *   1. Manual mapping       (data/pair-categories.json)
 *   2. Auto-classified file (data/pair-categories-auto.json, hasil bg job)
 *   3. Live multi-signal    (autoCategorize.classify dari opts)
 *   4. Fallback             ('mid_cap')
 *
 * @param {string} pair
 * @param {object} [opts]
 * @param {number}  [opts.marketCapUSD] - mcap USD untuk live classify
 * @param {number}  [opts.atrPercent]   - ATR/price ratio untuk live classify
 * @param {boolean} [opts.silent]       - bila true, skip warn log & unmapped tracking (bulk scan)
 * @returns {object} {
 *   category: 'large_cap'|'mid_cap'|'small_cap'|'memecoin',
 *   source: 'manual'|'auto_file'|'auto_live'|'fallback',
 *   confidence?: 'high'|'medium'|'low',
 *   marketCapUSD: number|null,
 * }
 */
function getCategoryWithMeta(pair, opts = {}) {
  // BUG-FIX | type guard string only, hindari "[object Object]" di log/tracking
  if (typeof pair !== 'string' || !pair) {
    return { category: DEFAULT_CATEGORY, source: 'fallback', marketCapUSD: null };
  }

  // Layer 1: manual mapping
  const map = _loadCategories();
  if (map[pair]) {
    return {
      category: map[pair],
      source: 'manual',
      marketCapUSD: opts.marketCapUSD ?? null,
    };
  }

  // Layer 2: auto-classified file
  const autoMap = _loadAutoCategories();
  const autoEntry = autoMap[pair];
  if (autoEntry && VALID_CATEGORIES.includes(autoEntry.category)) {
    return {
      category: autoEntry.category,
      source: 'auto_file',
      confidence: autoEntry.confidence || 'medium',
      marketCapUSD: autoEntry.signals?.marketCap?.value ?? opts.marketCapUSD ?? null,
    };
  }

  // Layer 3: live multi-signal classify (kalau ada opts data)
  if (opts.marketCapUSD || opts.atrPercent) {
    const live = _classifyMulti({
      marketCapUSD: opts.marketCapUSD,
      atrPercent:   opts.atrPercent,
      pair,
    });
    if (live) {
      if (!opts.silent) _trackUnmapped(pair, live.category, opts.marketCapUSD);
      return {
        category: live.category,
        source: 'auto_live',
        confidence: live.confidence,
        marketCapUSD: opts.marketCapUSD ?? null,
      };
    }
  }

  // Layer 4: fallback
  if (!opts.silent) _trackUnmapped(pair, DEFAULT_CATEGORY, null);
  return { category: DEFAULT_CATEGORY, source: 'fallback', marketCapUSD: null };
}

/**
 * Convenience wrapper | return string kategori saja (backward compatible).
 * @param {string} pair
 * @param {object} [opts] - sama dengan getCategoryWithMeta
 */
function getCategory(pair, opts = {}) {
  return getCategoryWithMeta(pair, opts).category;
}

function _trackUnmapped(pair, assignedCategory, marketCapUSD) {
  if (_warnedUnmapped.has(pair)) return;
  _warnedUnmapped.add(pair);

  const info = {
    firstSeenAt:      new Date().toISOString(),
    assignedCategory,
    source:           marketCapUSD ? 'auto_marketcap' : 'fallback_default',
    marketCapUSD:     marketCapUSD || null,
  };
  _persistUnmapped(pair, info);

  const mcapStr = marketCapUSD
    ? `mcap $${(marketCapUSD / 1e6).toFixed(1)}M`
    : 'mcap tidak tersedia';
  logger.warn(
    `[category] Pair ${pair} belum di-mapping manual | assigned '${assignedCategory}' (${info.source}, ${mcapStr}). ` +
    `Edit data/pair-categories.json untuk override.`
  );

  if (_telegramNotify) {
    _pendingNewPairs.push({ pair, assignedCategory, source: info.source, marketCapUSD: marketCapUSD || null });
    if (_batchTimer) clearTimeout(_batchTimer);
    _batchTimer = setTimeout(_flushNewPairNotif, BATCH_DEBOUNCE_MS);
  }
}

/**
 * List semua pair yang sudah di-categorize manual.
 */
function listCategorizedPairs() {
  return Object.keys(_loadCategories());
}

/**
 * List semua pair unmapped yang pernah ditemukan.
 * Untuk surface di CLI/Telegram review.
 */
function listUnmappedPairs() {
  return _loadUnmapped();
}

/**
 * Hapus pair dari unmapped list | dipanggil saat user sudah add ke manual mapping.
 * (Optional helper untuk maintenance script.)
 */
function clearUnmapped(pair) {
  const data = _loadUnmapped();
  if (data[pair]) {
    delete data[pair];
    try { atomicWriteJSON(UNMAPPED_PATH, data); } catch (err) {
      logger.warn(`[category] clearUnmapped gagal write: ${err.message}`);  // BUG-05: empty catch
    }
  }
}

/**
 * Behavioral validation passive: bandingkan ATR% pair dengan expected range
 * untuk kategorinya. Return warning string bila mismatch, atau null bila OK.
 */
const EXPECTED_ATR_RANGE = {
  large_cap: [0.005, 0.04],   // 0.5%-4%
  mid_cap:   [0.02,  0.08],   // 2%-8%
  small_cap: [0.04,  0.15],   // 4%-15%
  memecoin:  [0.05,  0.30],   // 5%-30%
};

function validateCategoryBehavior(pair, atrPercent) {
  if (atrPercent == null || isNaN(atrPercent)) return null;
  const cat = getCategory(pair);
  const range = EXPECTED_ATR_RANGE[cat];
  if (!range) return null;
  const [min, max] = range;
  if (atrPercent < min) {
    return `${pair} tagged ${cat} tapi ATR ${(atrPercent * 100).toFixed(1)}% (expected ≥${(min * 100).toFixed(1)}%)`;
  }
  if (atrPercent > max * 1.5) {
    return `${pair} tagged ${cat} tapi ATR ${(atrPercent * 100).toFixed(1)}% (expected ≤${(max * 100).toFixed(1)}%)`;
  }
  return null;
}

function _invalidateCache() {
  _cache = null;
  _cacheAt = 0;
  _autoCache = null;
  _autoCacheAt = 0;
  _warnedUnmapped.clear();
}

/**
 * Tulis hasil auto-classify ke file. Dipanggil dari bot/categoryDiscovery.js.
 * Format entry: { category, confidence, lastClassifiedAt, signals }
 *
 * @param {object} entries - { 'PAIR/IDR': { category, confidence, signals } }
 */
function writeAutoCategories(entries) {
  if (!entries || typeof entries !== 'object') return;
  try {
    const existing = _loadAutoCategories();
    const merged = { ...existing };
    const now = new Date().toISOString();
    for (const [pair, info] of Object.entries(entries)) {
      if (!VALID_CATEGORIES.includes(info.category)) continue;
      merged[pair] = {
        category:        info.category,
        confidence:      info.confidence || 'medium',
        lastClassifiedAt: now,
        signals:         info.signals || {},
      };
    }
    atomicWriteJSON(AUTO_PATH, merged);
    _autoCache = null; // invalidate cache
    _autoCacheAt = 0;
    logger.info(`[category] Auto file updated: ${Object.keys(entries).length} pair(s) classified`);
  } catch (err) {
    logger.warn(`[category] Gagal write pair-categories-auto.json: ${err.message}`);
  }
}

/**
 * List semua pair yang ada di auto file.
 */
function listAutoCategorizedPairs() {
  return Object.keys(_loadAutoCategories());
}

module.exports = {
  getCategory,
  getCategoryWithMeta,
  classifyByMarketCap,
  listCategorizedPairs,
  listAutoCategorizedPairs,
  writeAutoCategories,
  listUnmappedPairs,
  clearUnmapped,
  validateCategoryBehavior,
  setNotifier,
  VALID_CATEGORIES,
  DEFAULT_CATEGORY,
  _invalidateCache,
};
