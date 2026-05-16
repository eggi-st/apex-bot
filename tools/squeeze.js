'use strict';
/**
 * BB Squeeze Scanner
 *
 * Hanya scan pair yang ELIGIBLE untuk dibeli bot:
 *   - Lolos blacklist / whitelist
 *   - Volume per kategori: large/mid/small/memecoin punya threshold berbeda
 *   - Tidak perlu semua pair Indodax | hanya yang relevan
 *
 * BBW = (BB_upper - BB_lower) / BB_middle
 * Rendah → konsolidasi ketat → kandidat breakout
 */

const ti = require('technicalindicators');
const { getTickerAll, getOHLCV } = require('./exchange');
const { getConfig }               = require('../config');
const { getCategoryWithMeta }     = require('../utils/category');
const { toFloat }                 = require('../utils/number');
const logger                      = require('../utils/logger');

// Volume minimum per kategori (IDR/24h)
// Memecoin dan small_cap butuh volume lebih tinggi agar squeeze bukan sekadar
// tidak ada yang trading (illiquidity), tapi benar-benar akumulasi/distribusi.
const VOL_THRESHOLD = {
  large_cap : 1_000_000_000,   // 1 miliar
  mid_cap   :   875_000_000,   // 875 juta (ikut config default bot)
  small_cap : 1_500_000_000,   // 1.5 miliar
  memecoin  : 2_000_000_000,   // 2 miliar (paling selektif)
};

const DEFAULT_BBW_THRESHOLD = 0.04;
const DEFAULT_LIMIT         = 20;

async function _batchLimit(items, fn, concurrency = 2) {
  const results = [];
  for (let i = 0; i < items.length; i += concurrency) {
    const batch = items.slice(i, i + concurrency);
    const res   = await Promise.all(batch.map(fn));
    results.push(...res);
  }
  return results;
}

async function calcPairBBW(pair, timeframe = '1h') {
  try {
    const candles = await getOHLCV(pair, timeframe, 30);
    if (!candles || candles.length < 25) return null;

    const closes = candles.map((c) => toFloat(c.close));
    const bb     = ti.BollingerBands.calculate({ values: closes, period: 20, stdDev: 2 });
    if (!bb.length) return null;

    const last = bb[bb.length - 1];
    const bbw  = last.middle > 0 ? (last.upper - last.lower) / last.middle : null;
    if (bbw === null) return null;

    return {
      pair,
      timeframe,
      bbw      : +bbw.toFixed(4),
      bb_upper : +last.upper.toFixed(2),
      bb_middle: +last.middle.toFixed(2),
      bb_lower : +last.lower.toFixed(2),
      lastClose: +closes[closes.length - 1].toFixed(2),
    };
  } catch {
    return null;
  }
}

/**
 * Bangun daftar pair yang eligible | sama logikanya dengan screener.
 * Tidak fetch OHLCV, hanya pakai ticker_all (sudah cached).
 *
 * @returns {{ pair, volume, category }[]}
 */
async function _getEligiblePairs() {
  const config    = getConfig();
  const blacklist = new Set(config.blacklistPairs || []);
  const whitelist = config.whitelistPairs || [];

  const tickers = await getTickerAll();
  if (!tickers) return [];

  const eligible = [];
  let fallbackCount = 0;

  for (const [key, t] of Object.entries(tickers)) {
    if (!key.endsWith('_idr')) continue;

    const coin = key.replace('_idr', '');
    const pair = `${coin.toUpperCase()}/IDR`;

    // Filter blacklist
    if (blacklist.has(pair)) continue;

    // Filter whitelist (jika ada)
    if (whitelist.length > 0 && !whitelist.includes(pair)) continue;

    const volume = parseFloat(t.vol_idr || 0);
    if (volume <= 0) continue;

    // Cek kategori → tentukan threshold volume yang berlaku
    const { category, source } = getCategoryWithMeta(pair);
    if (source === 'fallback') fallbackCount++;
    const minVol = VOL_THRESHOLD[category] ?? VOL_THRESHOLD.mid_cap;

    if (volume < minVol) continue;

    eligible.push({ pair, volume, category });
  }

  // Sort volume desc agar pair paling liquid diprioritaskan
  eligible.sort((a, b) => b.volume - a.volume);

  if (fallbackCount > 0) {
    logger.debug(`[category] ${fallbackCount} pair menggunakan fallback mid_cap (belum di-mapping). Cek data/unmapped-pairs.json.`);
  }

  return eligible;
}

/**
 * Scan pair eligible, kembalikan yang BBW-nya di bawah threshold.
 *
 * @param {object} opts
 * @param {string}  [opts.timeframe='1h']
 * @param {number}  [opts.bbwThreshold=0.04]
 * @param {number}  [opts.limit=20]
 * @returns {Promise<Array>} Sorted by BBW asc (tightest squeeze first)
 */
async function scanBBSqueeze({
  timeframe    = '1h',
  bbwThreshold = DEFAULT_BBW_THRESHOLD,
  limit        = DEFAULT_LIMIT,
} = {}) {
  const eligible = await _getEligiblePairs();
  if (!eligible.length) return [];

  logger.info(
    `[squeeze] ${eligible.length} pair eligible | TF=${timeframe} BBW<${(bbwThreshold * 100).toFixed(0)}%` +
    ` | Vol threshold: large=${(VOL_THRESHOLD.large_cap/1e9).toFixed(1)}B mid=${(VOL_THRESHOLD.mid_cap/1e9).toFixed(2)}B` +
    ` small=${(VOL_THRESHOLD.small_cap/1e9).toFixed(1)}B meme=${(VOL_THRESHOLD.memecoin/1e9).toFixed(0)}B IDR`
  );

  // Fetch BBW concurrency 2 | konservatif agar tidak ganggu proses lain
  const results = await _batchLimit(
    eligible,
    (p) => calcPairBBW(p.pair, timeframe).then((r) => r ? { ...r, category: p.category, volume: p.volume } : null),
    2,
  );

  const squeezed = results
    .filter((r) => r !== null && r.bbw < bbwThreshold)
    .sort((a, b) => a.bbw - b.bbw)
    .slice(0, limit);

  logger.info(`[squeeze] Selesai: ${squeezed.length}/${eligible.length} pair dalam squeeze`);
  return squeezed;
}

/**
 * Format hasil untuk CLI.
 */
function formatSqueezeForCLI(results, { timeframe, bbwThreshold } = {}) {
  if (!results.length) {
    return `\nTidak ada pair eligible dengan BBW < ${(bbwThreshold * 100).toFixed(0)}% pada TF ${timeframe}.\n`;
  }

  const catLabel = { large_cap: 'Large', mid_cap: 'Mid', small_cap: 'Small', memecoin: 'Meme' };

  const header  = `BB Squeeze  |  TF: ${timeframe}  |  BBW < ${(bbwThreshold * 100).toFixed(0)}%  |  ${results.length} pair`;
  const divider = '─'.repeat(Math.max(header.length, 60));

  const lines = results.map((r, i) => {
    const bbwPct  = (r.bbw * 100).toFixed(2);
    const tighten = r.bbw < 0.02 ? ' ◀ SANGAT KETAT' : r.bbw < 0.03 ? ' ◀ ketat' : '';
    const cat     = catLabel[r.category] ?? r.category;
    const volB    = (r.volume / 1e9).toFixed(2);
    return (
      `${String(i + 1).padStart(2)}. ${r.pair.padEnd(12)} [${cat.padEnd(5)}]` +
      `  BBW: ${bbwPct.padStart(5)}%${tighten}\n` +
      `    Harga: ${r.lastClose.toLocaleString('id-ID').padStart(14)}` +
      `  Vol: Rp ${volB}B` +
      `  Band: [${r.bb_lower.toLocaleString('id-ID')} – ${r.bb_upper.toLocaleString('id-ID')}]`
    );
  });

  return [
    '',
    header,
    divider,
    ...lines,
    divider,
    `Hanya pair eligible (lolos blacklist + volume threshold per kategori)`,
    `Pantau untuk konfirmasi arah breakout sebelum entry`,
    '',
  ].join('\n');
}

/**
 * Format ringkas untuk notifikasi Telegram.
 */
function formatSqueezeForTelegram(results, { timeframe, bbwThreshold } = {}) {
  // BUG-FIX | guard results null/non-array
  if (!Array.isArray(results) || !results.length) return null; // null = tidak kirim notif

  const catLabel = { large_cap: 'Large', mid_cap: 'Mid', small_cap: 'Small', memecoin: 'Meme' };

  const lines = results.slice(0, 10).map((r) => {
    const bbwPct  = (r.bbw * 100).toFixed(2);
    const tighten = r.bbw < 0.02 ? '🔴' : r.bbw < 0.03 ? '🟡' : '🟢';
    const cat     = catLabel[r.category] ?? r.category;
    return `${tighten} *${r.pair}* [${cat}]  BBW: ${bbwPct}%`;
  });

  return [
    `🔍 *BB Squeeze Alert* | TF: ${timeframe} | BBW < ${(bbwThreshold * 100).toFixed(0)}%`,
    '',
    ...lines,
    '',
    `_Hanya pair eligible bot. Pantau potensi breakout ↑↓_`,
  ].join('\n');
}

module.exports = { scanBBSqueeze, calcPairBBW, formatSqueezeForCLI, formatSqueezeForTelegram, _getEligiblePairs };
