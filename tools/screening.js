const axios = require('axios');
const { getTickerAll, getOrderBook, getOHLCV } = require('./exchange');
const { getIndicators, getMultiTFAlignment } = require('./indicators');
const { getFearGreedIndex, getOrderbookDepth, getSentimentScore } = require('./sentiment');
const { getConfig, isDryRun } = require('../config');
const { isInCooldown, getPositions } = require('../state');
const { getSignalWeights, getAutoBlacklist } = require('../lessons');
const { getMarketHealth } = require('./marketHealth');
const { toFloat } = require('../utils/number');
const logger = require('../utils/logger');

// ─── Cache helpers ─────────────────────────────────────────────────────────────

let cachedFG = null;
let cachedFGAt = 0;
const FG_CACHE_TTL = 3600000;
async function getCachedFearGreed() {
  if (cachedFG && Date.now() - cachedFGAt < FG_CACHE_TTL) return cachedFG;
  try {
    cachedFG = await getFearGreedIndex();
    cachedFGAt = Date.now();
  } catch (err) {
    logger.warn(`[screening] Fear & Greed fetch gagal: ${err.message}`);
    cachedFG = null;
  }
  return cachedFG;
}

// ─── Bear Regime: BTC/IDR 1H MA20 vs MA50 | cache 1 jam ─────────────────────
// Jika MA20 < MA50 → Bear Regime → blokir semua entry baru.

let _bearRegimeCache   = null;
let _bearRegimeCacheAt = 0;
const BEAR_REGIME_TTL  = 3600000; // 1 jam

async function getBtcBearRegime() {
  if (_bearRegimeCache !== null && Date.now() - _bearRegimeCacheAt < BEAR_REGIME_TTL) {
    return _bearRegimeCache;
  }
  try {
    const now  = Math.floor(Date.now() / 1000);
    const from = now - 70 * 3600; // 70 candle 1H ke belakang
    const res  = await axios.get('https://indodax.com/tradingview/history_v2', {
      params: { symbol: 'BTCIDR', tf: 60, from, to: now },
      timeout: 10000,
    });
    const raw = res.data;
    let closes = [];
    if (Array.isArray(raw)) {
      closes = raw.map((c) => parseFloat(c.Close)).filter((v) => !isNaN(v));
    } else if (raw?.s === 'ok' && Array.isArray(raw.c)) {
      closes = raw.c.map(parseFloat).filter((v) => !isNaN(v));
    }
    if (closes.length < 51) { _bearRegimeCache = null; return null; }

    const ma20    = closes.slice(-20).reduce((a, b) => a + b, 0) / 20;
    const ma50    = closes.slice(-50).reduce((a, b) => a + b, 0) / 50;
    // MA50 sebelumnya (1 jam lalu) untuk cek slope | cegah false bear dari spike sesaat
    const ma50prev = closes.slice(-51, -1).reduce((a, b) => a + b, 0) / 50;
    // Bear hanya jika MA20 < MA50 DAN MA50 sedang turun (slope negatif)
    const isBear  = ma20 < ma50 && ma50 < ma50prev;
    _bearRegimeCache   = { isBear, ma20: Math.round(ma20), ma50: Math.round(ma50) };
    _bearRegimeCacheAt = Date.now();
    return _bearRegimeCache;
  } catch (err) {
    logger.warn(`[screening] Bear Regime check gagal: ${err.message} | fail-open`);
    _bearRegimeCache = null;
    return null; // fail-open: jika fetch gagal, tidak blokir
  }
}

// CoinGecko top-250 coins by market cap | cache 1 jam
// Map: symbol lowercase → marketCapUSD
let cachedMcap = null;
let cachedMcapAt = 0;
const MCAP_CACHE_TTL = 3600000;
async function getCoinMarketCaps() {
  if (cachedMcap && Date.now() - cachedMcapAt < MCAP_CACHE_TTL) return cachedMcap;
  try {
    const res = await axios.get('https://api.coingecko.com/api/v3/coins/markets', {
      params: { vs_currency: 'usd', order: 'market_cap_desc', per_page: 250, page: 1, sparkline: false },
      timeout: 8000,
    });
    cachedMcap = {};
    for (const coin of res.data) {
      if (coin.symbol && coin.market_cap) {
        cachedMcap[coin.symbol.toLowerCase()] = coin.market_cap;
      }
    }
    cachedMcapAt = Date.now();
    logger.info(`[screening] CoinGecko market cap cache diperbarui (${Object.keys(cachedMcap).length} coins)`);
  } catch (err) {
    logger.warn(`[screening] CoinGecko fetch gagal: ${err.message}`);
    cachedMcap = cachedMcap || {}; // tetap pakai cache lama jika ada
  }
  return cachedMcap || {};
}

// Ambil volume spike ratio dan price change 24h dari OHLCV harian
// Return: { volumeSpike, priceChange24h } atau null jika data tidak cukup
async function getVolumeQuality(pair) {
  try {
    const candles = await getOHLCV(pair, '1d', 9);
    // Butuh minimum 8 candles agar perbandingan 7-day avg meaningful
    if (!candles || candles.length < 8) return null;

    const today = candles[candles.length - 1];
    const historical = candles.slice(-8, -1); // 7 candle sebelum hari ini
    const avgVol = historical.reduce((s, c) => s + (c.volume || 0), 0) / historical.length;

    // Skip pair dengan avgVol 0 (data koin baru list) supaya tidak random pass
    if (avgVol <= 0) return null;

    if (today.volume == null) return null;  // BUG-S4: exchange return candle tanpa volume → skip
    const volumeSpike = today.volume / avgVol;
    const priceChange24h = today.open > 0 ? (today.close - today.open) / today.open : null;

    return { volumeSpike, priceChange24h };
  } catch (err) {
    logger.debug(`[screening] getVolumeQuality error: ${err.message}`);
    return null;
  }
}

// Batch async helper | concurrency-limited untuk hindari rate limit
async function batchAsync(items, fn, concurrency = 3) {
  const results = [];
  for (let i = 0; i < items.length; i += concurrency) {
    const batch = items.slice(i, i + concurrency);
    const res = await Promise.all(batch.map(fn));
    results.push(...res);
  }
  return results;
}

async function discoverPairs(overrides = {}) {
  const config = getConfig();
  const minVolume = overrides.min_volume_24h || config.minVolume24hIDR;
  const maxSpread = overrides.max_spread || config.maxSpread;
  const autoBlacklist = getAutoBlacklist(config.autoBlacklistMinTrades || 5, config.autoBlacklistMaxWinRate || 0.25);
  const blacklist = [...(config.blacklistPairs || []), ...autoBlacklist];
  const whitelist = config.whitelistPairs || [];
  if (autoBlacklist.length) logger.info(`[screening] Auto-blacklist ${autoBlacklist.length} pair: ${autoBlacklist.join(', ')}`);

  // Time-of-day filter: blokir entry di jam low liquidity (WIB = UTC+7)
  const noEntryHours = config.noEntryHoursWIB || [];
  if (noEntryHours.length > 0) {
    const hourWIB = new Date(Date.now() + 7 * 3600000).getUTCHours();
    if (noEntryHours.includes(hourWIB)) {
      logger.info(`[screening] Skip: jam ${String(hourWIB).padStart(2, '0')}:00 WIB masuk no-entry window [${noEntryHours.join(', ')}]`);
      return [];
    }
  }

  // Ambil semua ticker sekaligus | 1 request, hemat rate limit
  let allTickers;
  try {
    allTickers = await getTickerAll();
  } catch (err) {
    logger.warn(`[screening] getTickerAll gagal (${err.message}) | skip cycle ini, coba lagi berikutnya`);
    return [];
  }
  if (!allTickers) return [];

  // Bangun daftar pair dari keys ticker_all (format: 'btc_idr', 'eth_idr', ...)
  const positions = getPositions();
  const results = [];

  for (const [symbol, t] of Object.entries(allTickers)) {
    // Hanya pair IDR
    if (!symbol.endsWith('_idr')) continue;

    // Bentuk nama pair standar: 'btc_idr' → 'BTC/IDR'
    const parts = symbol.split('_');
    const pair = `${parts[0].toUpperCase()}/${parts[1].toUpperCase()}`;

    if (blacklist.includes(pair)) continue;
    if (whitelist.length > 0 && !whitelist.includes(pair)) continue;
    if (isInCooldown(pair)) continue;
    if (positions.some((pos) => pos.pair === pair && pos.status === 'active')) continue;

    const ticker = {
      pair,
      high: toFloat(t.high),
      low: toFloat(t.low),
      last: toFloat(t.last),
      buy: toFloat(t.buy),
      sell: toFloat(t.sell),
      volume: toFloat(t.vol_idr || 0),
      volumeCoin: toFloat(t[`vol_${parts[0]}`] || 0),
    };

    if (ticker.volume < minVolume) continue;
    if (ticker.last <= 0) continue;
    // Sanity: high harus >= low (data corruption guard)
    if (ticker.high < ticker.low || ticker.high <= 0) continue;

    // Estimasi spread dari bid/ask ticker | hemat 1 orderbook request per pair.
    // ticker.sell = best ask, ticker.buy = best bid.
    // sell > buy → spread normal | sell == buy → spread 0% (valid, bukan korup)
    // sell < buy → inverted book (data korup) → tetap 1.0 agar dibuang
    let estimatedSpread = 1.0;
    if (ticker.sell > 0 && ticker.buy > 0) {
      if (ticker.sell >= ticker.buy) {
        estimatedSpread = (ticker.sell - ticker.buy) / ticker.sell;
      }
    }

    if (estimatedSpread > maxSpread) continue; // filter spread aktif

    results.push({ pair, ticker, spread: estimatedSpread });
  }

  logger.info(`[screening] Discovered ${results.length} pair IDR dari ticker_all`);
  return results;
}

async function getTopCandidates(limit = 5, regime1D = null) {
  const candidates = await discoverPairs();
  if (!candidates.length) return [];

  const config = getConfig();

  // Ambil Fear & Greed, signal weights, market cap, market health, dan Bear Regime sekaligus
  const [fg, signalWeights, marketCaps, health, bearRegime] = await Promise.all([
    getCachedFearGreed(),
    Promise.resolve(getSignalWeights()),
    (config.minMarketCapUSD > 0 || config.maxMarketCapUSD > 0) ? getCoinMarketCaps() : Promise.resolve({}),
    getMarketHealth().catch(() => null),
    getBtcBearRegime(),
  ]);

  // Market health pause | skip semua entry
  if (health?.action === 'pause') {
    logger.warn(`[screening] Market Health PAUSE (score ${health.score}/100) | skip semua entry baru`);
    return [];
  }

  // Bear Regime 1H: hard block hanya jika 1D bukan BULL
  // Jika 1D BULL tapi 1H bear → sinyal konflik, lanjut tapi catat warning (score sudah dikurangi regime penalty di agent.js)
  if (bearRegime?.isBear) {
    if (regime1D === 'BULL') {
      logger.warn(
        `[screening] Bear Regime 1H aktif (MA20=${bearRegime.ma20.toLocaleString('id-ID')} < MA50=${bearRegime.ma50.toLocaleString('id-ID')}) ` +
        `tapi 1D BULL | lanjut dengan selektifitas lebih tinggi`
      );
    } else {
      logger.warn(
        `[screening] Bear Regime aktif | BTC MA20(${bearRegime.ma20.toLocaleString('id-ID')}) < MA50(${bearRegime.ma50.toLocaleString('id-ID')}) ` +
        `[1D=${regime1D ?? 'UNKNOWN'}] | skip semua entry baru`
      );
      return [];
    }
  }

  // Hard block: kalau Extreme Greed, screener berhenti
  if (fg?.signal === 'EXTREME_GREED') {
    logger.warn('[screening] Fear & Greed EXTREME GREED | skip semua entry baru');
    return [];
  }

  // Cautious mode: naikkan ambang volume (lebih selektif)
  const minVolumeMultiplier = health?.action === 'cautious' ? 1.5 : 1.0;

  // Scoring setiap kandidat dengan Darwinian weighting
  const scored = candidates.map((p) => {
    const ticker = p.ticker;

    const midPrice = (ticker.high + ticker.low) / 2;
    const volatility = midPrice > 0 ? (ticker.high - ticker.low) / midPrice : 0;

    const volumeScore = Math.min(ticker.volume / 1000000000, 10);
    // Volatility scoring dengan decay curve untuk pair di luar batas atas.
    // Dalam range [min, max]: linear 0–10.
    // Di atas max: decay linear dari 10 menuju 0 sepanjang rentang max lagi (2×max = score 0).
    // Di bawah min: tetap 0 (pair terlalu stagnan).
    const volRange = config.maxVolatilityDay - config.minVolatilityDay;
    let volScore = 0;
    if (volRange > 0 && volatility >= config.minVolatilityDay) {
      if (volatility <= config.maxVolatilityDay) {
        volScore = Math.max(0, Math.min(10, ((volatility - config.minVolatilityDay) / volRange) * 10));
      } else {
        // Di atas max: decay — pair masih layak masuk tapi risikonya lebih tinggi
        const overshoot = volatility - config.maxVolatilityDay;
        volScore = Math.max(0, 10 * (1 - overshoot / config.maxVolatilityDay));
      }
    }
    // Momentum: seberapa jauh harga di atas midpoint harian.
    // ticker.buy (bid) bukan reference yang tepat | spread terlalu kecil (~0.1%), selalu 0.
    // Pakai midpoint (high+low)/2 sebagai referensi: bullish jika last > mid.
    const mid = (ticker.high + ticker.low) / 2;
    const priceChange = mid > 0 ? (ticker.last - mid) / mid : 0;
    const momentumScore = Math.min(Math.max(priceChange * 200, 0), 10);
    const spreadScore = Math.max(0, (0.005 - p.spread) / 0.005 * 10);

    const rangeSize = ticker.high - ticker.low;
    const rangePos = rangeSize > 0 ? (ticker.last - ticker.low) / rangeSize : 0.5;
    const trendScore = Math.max(0, (rangePos - 0.3) / 0.7) * 10;

    const wVolume   = signalWeights['volume_above_ma'] ?? 1.0;
    const wMomentum = signalWeights['ma_bullish'] ?? 1.0;
    const baseScore = (volumeScore * 0.25 * wVolume)
                    + (volScore * 0.22)
                    + (momentumScore * 0.22 * wMomentum)
                    + (spreadScore * 0.16)
                    + (trendScore * 0.15);

    // Sentiment multiplier simetris: Fear naik score (contrarian buy), Greed turun score (cautious).
    // EXTREME_GREED sudah di-hard-block di atas (return []) sehingga tidak sampai sini.
    let sentimentMult = 1.0;
    if (fg) {
      if      (fg.signal === 'EXTREME_FEAR') sentimentMult = 1.20;  // +20%: contrarian kuat
      else if (fg.signal === 'FEAR')         sentimentMult = 1.10;  // +10%: cautious bullish
      else if (fg.signal === 'GREED')        sentimentMult = 0.90;  // -10%: simetris dengan FEAR
    }

    // Market cap filter | fail-open: kalau data tidak ada, tetap lolos
    const symbol = p.pair.split('/')[0].toLowerCase();
    const mcap = marketCaps[symbol] ?? null;
    let mcapReject = false;
    if (mcap !== null) {
      if (config.minMarketCapUSD > 0 && mcap < config.minMarketCapUSD) mcapReject = true;
      if (config.maxMarketCapUSD > 0 && mcap > config.maxMarketCapUSD) mcapReject = true;
    }

    // Cautious mode: pair dengan volume < 1.5× minimum dibuang
    const effectiveMinVolume = config.minVolume24hIDR * minVolumeMultiplier;
    const volumeReject = health?.action === 'cautious' && p.ticker.volume < effectiveMinVolume;

    const totalScore = (mcapReject || volumeReject) ? -1 : baseScore * sentimentMult;

    return {
      ...p,
      scores: {
        volume: volumeScore, volatility: volScore,
        momentum: momentumScore, spread: spreadScore,
        trend: trendScore, sentiment: sentimentMult, total: totalScore,
      },
      sentiment: fg,
      marketHealth: health,
      mcap,
    };
  });

  // Sort, buang yang di-reject mcap (score -1), ambil buffer 2× untuk volume quality check
  scored.sort((a, b) => b.scores.total - a.scores.total);
  const preFiltered = scored.filter((p) => p.scores.total >= 0);

  const mcapRejected = scored.length - preFiltered.length;
  if (mcapRejected > 0) logger.info(`[screening] ${mcapRejected} pair ditolak market cap filter`);

  // Volume quality check + MTF alignment dijalankan paralel untuk sembunyikan overhead MTF.
  // MTF difetch untuk buffer yang sama (limit*3), hasilnya di-cache 15 menit per pair.
  const buffer = preFiltered.slice(0, limit * 3);
  const [qualityResults, mtfResults] = await Promise.all([
    batchAsync(buffer, (p) => getVolumeQuality(p.pair), 3),
    batchAsync(buffer, (p) => getMultiTFAlignment(p.pair).catch(() => ({ action: 'allow', reason: 'MTF error (fail-open)', bias1D: 'unknown', bias4H: 'unknown' })), 2),
  ]);

  const qualified = [];
  for (let i = 0; i < buffer.length; i++) {
    const p   = buffer[i];
    const q   = qualityResults[i];
    const mtf = mtfResults[i];

    if (q) {
      // Volume spike check
      if (config.maxVolumeSpike > 0 && q.volumeSpike !== null && q.volumeSpike > config.maxVolumeSpike) {
        logger.info(`[screening] ${p.pair} ditolak: volume spike ${q.volumeSpike.toFixed(1)}× (maks: ${config.maxVolumeSpike}×)`);
        continue;
      }
      // Price pump check
      if (config.maxDailyPriceChange > 0 && q.priceChange24h !== null && q.priceChange24h > config.maxDailyPriceChange) {
        logger.info(`[screening] ${p.pair} ditolak: price pump +${(q.priceChange24h * 100).toFixed(1)}% (maks: ${(config.maxDailyPriceChange * 100).toFixed(0)}%)`);
        continue;
      }
      // Sudden-drop filter: tolak pair yang crash dalam 24 jam — tanda rug pull / liquidation cascade.
      // maxDailyPriceDrop adalah nilai negatif (misal -0.20 = turun >20% → ditolak).
      if (config.maxDailyPriceDrop && config.maxDailyPriceDrop < 0 && q.priceChange24h !== null && q.priceChange24h < config.maxDailyPriceDrop) {
        logger.info(`[screening] ${p.pair} ditolak: price drop ${(q.priceChange24h * 100).toFixed(1)}% (batas: ${(config.maxDailyPriceDrop * 100).toFixed(0)}%)`);
        continue;
      }
      // Minimum price change | filter pair stagnan
      if (config.minPriceChangePercent > 0 && q.priceChange24h !== null && Math.abs(q.priceChange24h) < config.minPriceChangePercent) {
        logger.info(`[screening] ${p.pair} ditolak: perubahan harga ${(q.priceChange24h * 100).toFixed(2)}% terlalu kecil (min: ${(config.minPriceChangePercent * 100).toFixed(2)}%)`);
        continue;
      }
      p.volumeSpike    = q.volumeSpike;
      p.priceChange24h = q.priceChange24h;
    }

    // MTF Alignment filter | veto hanya jika 1D + 4H keduanya bearish
    if (mtf?.action === 'skip') {
      logger.info(`[screening] ${p.pair} ditolak MTF: ${mtf.reason}`);
      continue;
    }
    if (mtf) p.mtfAlignment = mtf;

    qualified.push(p);
    if (qualified.length >= limit) break;
  }

  const healthTag = health ? `MH:${health.score}(${health.action})` : 'MH:?';
  logger.info(`[screening] Top ${qualified.length} kandidat: ${qualified.map((p) => p.pair).join(', ')} | F&G: ${fg?.value ?? '?'}/${fg?.signal ?? '?'} | ${healthTag}`);
  return qualified;
}

function formatCandidatesForLLM(candidates) {
  if (!candidates.length) return 'Tidak ada kandidat yang memenuhi kriteria saat ini.';

  // Tampilkan sentiment sekali di atas (sama untuk semua)
  const fg = candidates[0]?.sentiment;
  const fgLine = fg
    ? `Market Sentiment: Fear & Greed ${fg.value}/100 | ${fg.signal} (${fg.advice})\n\n`
    : '';

  // Market health warning jika cautious
  const health = candidates[0]?.marketHealth;
  const healthLine = health && health.action === 'cautious'
    ? `⚠️ MARKET HEALTH CAUTIOUS (score ${health.score}/100) | ${health.reason}. Lebih selektif dalam entry.\n\n`
    : '';

  // Lazy require untuk hindari circular dep saat module load
  const { getCategoryWithMeta } = require('../utils/category');

  const list = candidates.map((c, i) => {
    const t = c.ticker;
    const sentMult = c.scores.sentiment !== 1.0
      ? ` | sentiment: ×${c.scores.sentiment.toFixed(2)}`
      : '';
    const mcapLine = c.mcap != null
      ? `\n   Mkt Cap : $${(c.mcap / 1000000).toFixed(1)}M`
      : '';
    const qualityLine = c.volumeSpike != null
      ? `\n   Vol spike: ${c.volumeSpike.toFixed(1)}× | Change 24h: ${c.priceChange24h != null ? (c.priceChange24h * 100).toFixed(1) + '%' : '?'}`
      : '';
    // Kategori | pass mcap supaya unknown pair bisa auto-classify
    let catLine = '';
    try {
      const meta = getCategoryWithMeta(c.pair, { marketCapUSD: c.mcap });
      catLine = `\n   Kategori: ${meta.category} (${meta.source})`;
    } catch { /* skip kalau gagal */ }
    return [
      `${i + 1}. ${c.pair}`,
      `   Harga   : Rp ${t.last.toLocaleString('id-ID')}`,
      `   Volume  : Rp ${(t.volume / 1000000).toFixed(1)}M`,
      `   Spread  : ${(c.spread * 100).toFixed(3)}%`,
      `   Score   : ${c.scores.total.toFixed(2)} (vol:${c.scores.volume.toFixed(1)} vola:${c.scores.volatility.toFixed(1)} mom:${c.scores.momentum.toFixed(1)} trend:${c.scores.trend.toFixed(1)}${sentMult})${mcapLine}${qualityLine}${catLine}`,
    ].join('\n');
  }).join('\n\n');

  return healthLine + fgLine + list;
}

module.exports = { discoverPairs, getTopCandidates, formatCandidatesForLLM, getCoinMarketCaps };
