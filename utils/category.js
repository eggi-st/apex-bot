'use strict';

/**
 * utils/category.js — Pair categorization helper.
 *
 * Sumber: data/pair-categories.json (manual maintenance).
 * Fallback: 'mid_cap' (aman, tidak ekstrem).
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

const CATEGORIES_PATH = path.join(__dirname, '..', 'data', 'pair-categories.json');
const VALID_CATEGORIES = ['large_cap', 'mid_cap', 'small_cap', 'memecoin'];
const DEFAULT_CATEGORY = 'mid_cap';

let _cache = null;
let _cacheAt = 0;
const CACHE_TTL_MS = 60_000; // 1 menit — manual edit ke JSON langsung terbaca cepat

function _loadCategories() {
  if (_cache && Date.now() - _cacheAt < CACHE_TTL_MS) return _cache;
  try {
    const raw = fs.readFileSync(CATEGORIES_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    // Filter out keys yang diawali underscore (komentar/metadata)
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
 * Lookup kategori untuk pair.
 * @param {string} pair - misal 'BTC/IDR'
 * @returns {'large_cap'|'mid_cap'|'small_cap'|'memecoin'} - fallback 'mid_cap' bila tidak ada di file
 */
function getCategory(pair) {
  if (!pair) return DEFAULT_CATEGORY;
  const map = _loadCategories();
  return map[pair] || DEFAULT_CATEGORY;
}

/**
 * List semua pair yang sudah di-categorize.
 * @returns {string[]}
 */
function listCategorizedPairs() {
  return Object.keys(_loadCategories());
}

/**
 * Behavioral validation passive: bandingkan ATR% pair dengan expected range
 * untuk kategorinya. Return warning string bila mismatch, atau null bila OK.
 *
 * Dipanggil dari job harian untuk surface kategori yang mungkin salah tag.
 * Bot TIDAK auto-re-tag — keputusan manual untuk hindari false adjustment
 * di volatile periode pendek.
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
}

module.exports = {
  getCategory,
  listCategorizedPairs,
  validateCategoryBehavior,
  VALID_CATEGORIES,
  DEFAULT_CATEGORY,
  _invalidateCache,  // untuk testing
};
