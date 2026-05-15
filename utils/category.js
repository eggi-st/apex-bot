'use strict';

/**
 * utils/category.js — Pair categorization helper.
 *
 * Tiga layer resolution:
 *   1. Manual mapping (data/pair-categories.json) — source of truth
 *   2. Auto-classify  (market cap dari CoinGecko cache) — best-effort
 *   3. Fallback       'mid_cap' — aman, tidak ekstrem
 *
 * Pair yang tidak ada di manual mapping di-LOG + di-PERSIST ke
 * data/unmapped-pairs.json untuk review periodik. Telegram notifikasi
 * dikirim sekali per pair baru (lewat reportUnmappedPair).
 *
 * Tujuan: bot bisa apply strategy profile berbeda per kategori
 * (large_cap, mid_cap, small_cap, memecoin) lewat resolveExitConfig().
 *
 * Update manual: edit data/pair-categories.json langsung — perubahan
 * langsung terbaca karena di-load setiap call (cached 60 detik).
 */

const fs = require('fs');
const path = require('path');
const logger = require('./logger');
const { atomicWriteJSON } = require('./atomicWrite');

const CATEGORIES_PATH = path.join(__dirname, '..', 'data', 'pair-categories.json');
const UNMAPPED_PATH   = path.join(__dirname, '..', 'data', 'unmapped-pairs.json');
const VALID_CATEGORIES = ['large_cap', 'mid_cap', 'small_cap', 'memecoin'];
const DEFAULT_CATEGORY = 'mid_cap';

let _cache = null;
let _cacheAt = 0;
const CACHE_TTL_MS = 60_000; // 1 menit — manual edit ke JSON langsung terbaca cepat

// In-memory set pair yang sudah di-warn — hindari spam log dalam 1 sesi
const _warnedUnmapped = new Set();

// Optional notifier dependency injection (telegram). Di-set dari startup/scheduler.
let _telegramNotify = null;
function setNotifier(fn) { _telegramNotify = (typeof fn === 'function') ? fn : null; }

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
    logger.warn(`[category] Gagal load pair-categories.json: ${err.message} — pakai fallback`);
    _cache = {};
    _cacheAt = Date.now();
    return _cache;
  }
}

/**
 * Auto-classify berdasarkan market cap USD (dari CoinGecko top-250 cache).
 * Heuristic kasar — manual mapping tetap lebih akurat untuk membedakan
 * "memecoin yang mcap-nya besar" (PEPE $4B) dari altcoin mature.
 *
 *   > $5B    → large_cap
 *   $500M-$5B→ mid_cap
 *   $50M-$500M → small_cap
 *   < $50M   → memecoin (low cap = high vol assumption)
 *
 * Return null bila marketCapUSD tidak valid.
 */
function classifyByMarketCap(marketCapUSD) {
  if (!marketCapUSD || !isFinite(marketCapUSD) || marketCapUSD <= 0) return null;
  if (marketCapUSD >= 5_000_000_000) return 'large_cap';
  if (marketCapUSD >= 500_000_000)   return 'mid_cap';
  if (marketCapUSD >= 50_000_000)    return 'small_cap';
  return 'memecoin';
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
 * Lookup kategori untuk pair (3-layer resolution).
 *
 * @param {string} pair - misal 'BTC/IDR'
 * @param {object} [opts]
 * @param {number} [opts.marketCapUSD] - market cap USD (opsional, untuk auto-classify)
 * @returns {object} {
 *   category: 'large_cap'|'mid_cap'|'small_cap'|'memecoin',
 *   source: 'manual'|'auto'|'fallback',
 *   marketCapUSD: number|null,
 * }
 */
function getCategoryWithMeta(pair, opts = {}) {
  if (!pair) return { category: DEFAULT_CATEGORY, source: 'fallback', marketCapUSD: null };

  // Layer 1: manual mapping
  const map = _loadCategories();
  if (map[pair]) {
    return { category: map[pair], source: 'manual', marketCapUSD: opts.marketCapUSD ?? null };
  }

  // Layer 2: auto-classify by market cap (kalau data tersedia)
  const auto = classifyByMarketCap(opts.marketCapUSD);
  if (auto) {
    _trackUnmapped(pair, auto, opts.marketCapUSD);
    return { category: auto, source: 'auto', marketCapUSD: opts.marketCapUSD };
  }

  // Layer 3: fallback
  _trackUnmapped(pair, DEFAULT_CATEGORY, null);
  return { category: DEFAULT_CATEGORY, source: 'fallback', marketCapUSD: null };
}

/**
 * Convenience wrapper — return string kategori saja (backward compatible).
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
    `[category] Pair ${pair} belum di-mapping manual — assigned '${assignedCategory}' (${info.source}, ${mcapStr}). ` +
    `Edit data/pair-categories.json untuk override.`
  );

  if (_telegramNotify) {
    Promise.resolve(_telegramNotify(
      `🏷 Pair baru terdeteksi: *${pair}*\n` +
      `Kategori sementara: \`${assignedCategory}\` (${info.source})\n` +
      (marketCapUSD ? `Market cap: $${(marketCapUSD / 1e6).toFixed(1)}M\n` : '') +
      `Edit \`data/pair-categories.json\` untuk override permanen.`
    )).catch(() => {});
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
 * Hapus pair dari unmapped list — dipanggil saat user sudah add ke manual mapping.
 * (Optional helper untuk maintenance script.)
 */
function clearUnmapped(pair) {
  const data = _loadUnmapped();
  if (data[pair]) {
    delete data[pair];
    try { atomicWriteJSON(UNMAPPED_PATH, data); } catch {}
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
  _warnedUnmapped.clear();
}

module.exports = {
  getCategory,
  getCategoryWithMeta,
  classifyByMarketCap,
  listCategorizedPairs,
  listUnmappedPairs,
  clearUnmapped,
  validateCategoryBehavior,
  setNotifier,
  VALID_CATEGORIES,
  DEFAULT_CATEGORY,
  _invalidateCache,
};
