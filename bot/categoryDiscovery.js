'use strict';

/**
 * bot/categoryDiscovery.js | Background category discovery & classification.
 *
 * Daily job: untuk setiap pair IDR di Indodax yang TIDAK ada di manual mapping,
 * hitung classification multi-signal (mcap + ATR + name pattern) lalu persist
 * ke data/pair-categories-auto.json.
 *
 * Weekly digest: ringkasan pair baru terklasifikasi + low-confidence yang
 * butuh review, dikirim ke Telegram setiap Senin pagi.
 *
 * Penjadwalan: scheduler.js memanggil discoverAndClassify() pada cron tertentu.
 *
 * Mengapa hanya pair non-manual: manual selalu wins. Job ini tidak akan
 * meng-override mapping Anda. Pair manual juga di-skip computation untuk
 * efisiensi.
 */

const logger = require('../utils/logger');
const { getCoinMarketCaps } = require('../tools/screening');
const { getAllPairs, getOHLCV } = require('../tools/exchange');
const { getIndicators } = require('../tools/indicators');
const {
  listCategorizedPairs,
  writeAutoCategories,
  listAutoCategorizedPairs,
} = require('../utils/category');
const autoCat = require('../utils/autoCategorize');

const RECLASSIFY_AGE_MS = 30 * 24 * 3600 * 1000; // 30 hari | entries lebih lama di-recompute
const PAIR_BATCH_LIMIT  = 50;  // max pair di-classify per run (rate limit safety)
const ATR_CONCURRENCY   = 3;   // parallel fetch OHLCV agar tidak burst rate limit

/**
 * Hitung ATR% (ATR / lastClose) dari OHLCV 1H 100 candle.
 * Return null kalau data tidak cukup.
 */
async function _computeAtrPercent(pair) {
  try {
    const ind = await getIndicators(pair, '1h');
    if (!ind || ind.error || !ind.lastClose || !isFinite(ind.lastClose)) return null;
    // ATR sudah dihitung internal di getIndicators tapi tidak di-expose.
    // Fallback: hitung dari OHLCV langsung.
    const candles = await getOHLCV(pair, '1h', 50);
    if (!candles || candles.length < 15) return null;

    // Simple ATR(14) | sum of true ranges / 14
    const trs = [];
    for (let i = 1; i < candles.length; i++) {
      const c = candles[i], prev = candles[i - 1];
      const tr = Math.max(
        c.high - c.low,
        Math.abs(c.high - prev.close),
        Math.abs(c.low - prev.close),
      );
      trs.push(tr);
    }
    if (trs.length < 14) return null;
    const recent14 = trs.slice(-14);
    const atr = recent14.reduce((a, b) => a + b, 0) / 14;
    if (!isFinite(atr) || atr <= 0) return null;
    return atr / ind.lastClose;
  } catch (err) {
    logger.debug(`[categoryDiscovery] ATR ${pair} gagal: ${err.message}`);
    return null;
  }
}

/**
 * Process pair dalam batch dengan concurrency limit.
 */
async function _mapWithConcurrency(items, concurrency, fn) {
  const results = [];
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      try {
        results[idx] = await fn(items[idx]);
      } catch (err) {
        results[idx] = { error: err.message };
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results;
}

/**
 * Cek apakah pair perlu re-classify (entry di auto file sudah expired).
 */
function _isStale(entry) {
  if (!entry || !entry.lastClassifiedAt) return true;
  const age = Date.now() - new Date(entry.lastClassifiedAt).getTime();
  return age > RECLASSIFY_AGE_MS;
}

/**
 * Discover & classify semua pair IDR yang belum di manual mapping.
 * Skip yang sudah di auto file dan masih fresh (<30 hari).
 *
 * @returns {Promise<{ classified, skipped, errors }>}
 */
async function discoverAndClassify() {
  const startedAt = Date.now();
  logger.info('[categoryDiscovery] Mulai discovery cycle');

  // 1. Daftar pair IDR dari exchange
  let allPairs;
  try {
    const list = await getAllPairs();
    allPairs = list
      .filter((p) => p.pair.endsWith('/IDR'))
      .map((p) => p.pair);
  } catch (err) {
    logger.error(`[categoryDiscovery] Gagal fetch pair list: ${err.message}`);
    return { classified: 0, skipped: 0, errors: 1 };
  }

  // 2. Filter | skip manual & skip auto-fresh
  const manualPairs = new Set(listCategorizedPairs());
  const { writeAutoCategories: _w, ...rest } = require('../utils/category');
  // load existing auto entries
  const existingAutoMap = {};
  for (const p of listAutoCategorizedPairs()) {
    try {
      // Kita tidak punya direct getter untuk entry detail, jadi reload file
      const fs = require('fs');
      const path = require('path');
      const AUTO_PATH = path.join(__dirname, '..', 'data', 'pair-categories-auto.json');
      if (fs.existsSync(AUTO_PATH)) {
        const data = JSON.parse(fs.readFileSync(AUTO_PATH, 'utf8'));
        Object.assign(existingAutoMap, data);
        break; // satu kali load saja
      }
    } catch {}
  }

  const candidates = allPairs.filter((pair) => {
    if (manualPairs.has(pair)) return false;
    if (_isStale(existingAutoMap[pair])) return true;
    return false;
  }).slice(0, PAIR_BATCH_LIMIT);

  logger.info(
    `[categoryDiscovery] Total IDR pair: ${allPairs.length} | ` +
    `Manual: ${manualPairs.size} | Auto stale: ${candidates.length}`
  );

  if (candidates.length === 0) {
    logger.info('[categoryDiscovery] Tidak ada pair yang perlu classified');
    return { classified: 0, skipped: allPairs.length - candidates.length, errors: 0 };
  }

  // 3. Fetch market caps (single call, cached by screening)
  let mcapMap = {};
  try {
    mcapMap = await getCoinMarketCaps();
  } catch (err) {
    logger.warn(`[categoryDiscovery] Mcap fetch gagal: ${err.message} | lanjut tanpa mcap`);
  }

  // 4. Classify per pair
  const results = await _mapWithConcurrency(candidates, ATR_CONCURRENCY, async (pair) => {
    const symbol = pair.split('/')[0]?.toLowerCase();
    const mcapUSD = mcapMap[symbol] || null;
    const atrPercent = await _computeAtrPercent(pair);

    const verdict = autoCat.classify({
      marketCapUSD: mcapUSD,
      atrPercent,
      pair,
    });

    if (!verdict) return { pair, status: 'no_signal' };
    return {
      pair,
      status: 'classified',
      verdict,
    };
  });

  // 5. Persist hasil
  const entries = {};
  let classified = 0;
  let errors = 0;
  let noSignal = 0;
  for (const r of results) {
    if (!r) { errors++; continue; }
    if (r.error) { errors++; continue; }
    if (r.status === 'no_signal') { noSignal++; continue; }
    if (r.status === 'classified') {
      entries[r.pair] = r.verdict;
      classified++;
    }
  }

  if (Object.keys(entries).length > 0) {
    writeAutoCategories(entries);
  }

  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  logger.info(
    `[categoryDiscovery] Selesai dalam ${elapsed}s | ` +
    `classified: ${classified} | no_signal: ${noSignal} | errors: ${errors}`
  );

  return { classified, skipped: manualPairs.size, errors, noSignal, entries };
}

/**
 * Format weekly digest untuk Telegram.
 * Tampilkan: pair baru di-classified minggu ini, low-confidence yang perlu review.
 */
function buildWeeklyDigest() {
  const fs = require('fs');
  const path = require('path');
  const AUTO_PATH = path.join(__dirname, '..', 'data', 'pair-categories-auto.json');
  if (!fs.existsSync(AUTO_PATH)) return null;
  let data;
  try { data = JSON.parse(fs.readFileSync(AUTO_PATH, 'utf8')); }
  catch { return null; }

  const oneWeekAgo = Date.now() - 7 * 24 * 3600 * 1000;
  const recentlyClassified = [];
  const lowConfidence = [];

  for (const [pair, info] of Object.entries(data)) {
    const ts = info.lastClassifiedAt ? new Date(info.lastClassifiedAt).getTime() : 0;
    if (ts >= oneWeekAgo) recentlyClassified.push({ pair, ...info });
    if (info.confidence === 'low') lowConfidence.push({ pair, ...info });
  }

  if (recentlyClassified.length === 0 && lowConfidence.length === 0) return null;

  const lines = ['📊 *Weekly Category Discovery Digest*\n'];

  if (recentlyClassified.length) {
    lines.push(`🆕 Pair baru terklasifikasi minggu ini: ${recentlyClassified.length}`);
    const byCategory = {};
    for (const r of recentlyClassified) {
      byCategory[r.category] = byCategory[r.category] || [];
      byCategory[r.category].push(r.pair.split('/')[0]);
    }
    for (const [cat, pairs] of Object.entries(byCategory)) {
      lines.push(`  • ${cat}: ${pairs.slice(0, 8).join(', ')}${pairs.length > 8 ? ` (+${pairs.length - 8})` : ''}`);
    }
    lines.push('');
  }

  if (lowConfidence.length) {
    lines.push(`⚠️ Low-confidence (butuh review): ${lowConfidence.length}`);
    for (const r of lowConfidence.slice(0, 10)) {
      lines.push(`  • ${r.pair} → ${r.category}`);
    }
    if (lowConfidence.length > 10) lines.push(`  • ... +${lowConfidence.length - 10} lainnya`);
    lines.push('');
    lines.push(`Edit \`data/pair-categories.json\` untuk override manual.`);
  }

  return lines.join('\n');
}

module.exports = {
  discoverAndClassify,
  buildWeeklyDigest,
};
