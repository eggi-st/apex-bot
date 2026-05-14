const axios = require('axios');
const { withRetry } = require('../utils/retry');
const { toFloat } = require('../utils/number');
const logger = require('../utils/logger');

// Cache 1 jam — data ini tidak berubah cepat
let fearGreedCache = null;
let fearGreedCachedAt = 0;
const CACHE_TTL = 3600000;

async function getFearGreedIndex() {
  if (fearGreedCache && Date.now() - fearGreedCachedAt < CACHE_TTL) {
    return fearGreedCache;
  }

  return withRetry(async () => {
    const res = await axios.get('https://api.alternative.me/fng/?limit=2', { timeout: 8000 });
    if (!res.data?.data || res.data.data.length < 2) {
      throw new Error(`Format respons Fear & Greed tidak valid: ${JSON.stringify(res.data).slice(0, 100)}`);
    }
    const current = res.data.data[0];
    const previous = res.data.data[1];

    const value = parseInt(current.value, 10);
    const prevValue = parseInt(previous.value, 10);
    if (isNaN(value) || isNaN(prevValue)) {
      throw new Error(`Nilai Fear & Greed tidak valid: current=${current.value}, previous=${previous.value}`);
    }
    const trend = value > prevValue ? 'naik' : value < prevValue ? 'turun' : 'stabil';

    let signal, advice;
    if (value <= 25) {
      signal = 'EXTREME_FEAR';
      advice = 'Peluang beli bagus — market panik berlebihan';
    } else if (value <= 45) {
      signal = 'FEAR';
      advice = 'Kondisi bearish, entry hati-hati dengan konfirmasi kuat';
    } else if (value <= 55) {
      signal = 'NEUTRAL';
      advice = 'Kondisi netral, ikuti sinyal teknikal';
    } else if (value <= 75) {
      signal = 'GREED';
      advice = 'Market mulai greedy, perketat take profit';
    } else {
      signal = 'EXTREME_GREED';
      advice = 'Hindari entry baru — pasar overbought secara sentimen';
    }

    const result = {
      value,
      classification: current.value_classification,
      signal,
      advice,
      trend,
      prevValue,
      updatedAt: (() => { const ts = parseInt(current.timestamp, 10); return isNaN(ts) ? new Date().toISOString() : new Date(ts * 1000).toISOString(); })(),
    };

    fearGreedCache = result;
    fearGreedCachedAt = Date.now();
    return result;
  }, { label: 'getFearGreedIndex', retries: 2 });
}

// Cache 30 menit per pair
const orderbookCache = new Map();
const OB_CACHE_TTL = 1800000;

async function getOrderbookDepth(pair, { getOrderBook } = {}) {
  const cacheKey = pair;
  const cached = orderbookCache.get(cacheKey);
  if (cached && Date.now() - cached.at < OB_CACHE_TTL) return cached.data;

  if (!getOrderBook) {
    getOrderBook = require('./exchange').getOrderBook;
  }

  try {
    const ob = await getOrderBook(pair);
    const bids = ob.bids || [];
    const asks = ob.asks || [];

    // Ambil 10 level teratas
    const topBids = bids.slice(0, 10);
    const topAsks = asks.slice(0, 10);

    // Total volume di 10 level teratas
    const bidVolume = topBids.reduce((s, [, v]) => s + toFloat(v), 0);
    const askVolume = topAsks.reduce((s, [, v]) => s + toFloat(v), 0);
    const totalVolume = bidVolume + askVolume;

    // Rasio bid/ask — > 1 berarti lebih banyak pembeli
    const bidAskRatio = askVolume > 0 ? bidVolume / askVolume : (bidVolume > 0 ? 99 : 1);

    // Deteksi bid wall — satu level yang volumenya > 40% total bid
    const bidWall = bidVolume > 0 ? topBids.find(([, v]) => toFloat(v) / bidVolume > 0.4) : null;
    const askWall = askVolume > 0 ? topAsks.find(([, v]) => toFloat(v) / askVolume > 0.4) : null;

    // Imbalance signal
    let signal, advice;
    if (bidAskRatio >= 1.5) {
      signal = 'BUY_PRESSURE';
      advice = 'Tekanan beli kuat — lebih banyak pembeli di orderbook';
    } else if (bidAskRatio <= 0.67) {
      signal = 'SELL_PRESSURE';
      advice = 'Tekanan jual kuat — lebih banyak penjual di orderbook';
    } else {
      signal = 'BALANCED';
      advice = 'Orderbook seimbang';
    }

    const result = {
      pair,
      bidVolume,
      askVolume,
      bidAskRatio: Math.round(bidAskRatio * 1000) / 1000,
      signal,
      advice,
      bidWall: bidWall ? { price: toFloat(bidWall[0]), volume: toFloat(bidWall[1]) } : null,
      askWall: askWall ? { price: toFloat(askWall[0]), volume: toFloat(askWall[1]) } : null,
      spread: ob.spread,
    };

    orderbookCache.set(cacheKey, { data: result, at: Date.now() });
    return result;
  } catch (err) {
    logger.warn(`[sentiment] Orderbook depth gagal untuk ${pair}: ${err.message}`);
    return null;
  }
}

function formatSentimentForLLM(fg, ob) {
  const lines = [];

  if (fg) {
    lines.push(`Market Sentiment:`);
    lines.push(`  Fear & Greed: ${fg.value}/100 — ${fg.classification} (${fg.signal})`);
    lines.push(`  Trend: ${fg.trend} dari ${fg.prevValue}`);
    lines.push(`  → ${fg.advice}`);
  }

  if (ob) {
    lines.push(`Orderbook ${ob.pair}:`);
    lines.push(`  Bid/Ask ratio: ${ob.bidAskRatio} (${ob.signal})`);
    if (ob.bidWall) lines.push(`  Bid wall: Rp ${ob.bidWall.price.toLocaleString('id-ID')} (support kuat)`);
    if (ob.askWall) lines.push(`  Ask wall: Rp ${ob.askWall.price.toLocaleString('id-ID')} (resistance kuat)`);
    lines.push(`  → ${ob.advice}`);
  }

  return lines.join('\n');
}

// Berikan skor dari sentiment (-1 sampai +1)
function getSentimentScore(fg, ob) {
  let score = 0;

  if (fg) {
    // Extreme Fear = bagus untuk beli (+0.3), Extreme Greed = buruk (-0.3)
    if (fg.signal === 'EXTREME_FEAR') score += 0.3;
    else if (fg.signal === 'FEAR') score += 0.15;
    else if (fg.signal === 'NEUTRAL') score += 0;
    else if (fg.signal === 'GREED') score -= 0.1;
    else if (fg.signal === 'EXTREME_GREED') score -= 0.3;
  }

  if (ob) {
    if (ob.signal === 'BUY_PRESSURE') score += 0.2;
    else if (ob.signal === 'SELL_PRESSURE') score -= 0.2;
  }

  return Math.max(-1, Math.min(1, score));
}

// ─── BTC Funding Rate (Binance Futures) ──────────────────────────────────────
// Cache 5 menit — funding rate berubah setiap 8 jam, tapi kita update lebih sering
let _fundingRateCache    = null;
let _fundingRateCachedAt = 0;
const FUNDING_CACHE_TTL  = 300000; // 5 menit

/**
 * Ambil funding rate BTC dari Binance Futures (public endpoint, tidak perlu API key).
 * Funding rate negatif = market terlalu short → potensi short squeeze → bullish spot.
 * Funding rate positif tinggi = pasar terlalu long → risiko long squeeze → waspada.
 *
 * @returns {{ rate, ratePercent, signal, advice } | null}
 */
async function getBTCFundingRate() {
  if (_fundingRateCache && Date.now() - _fundingRateCachedAt < FUNDING_CACHE_TTL) {
    return _fundingRateCache;
  }
  try {
    const res = await axios.get(
      'https://fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT',
      { timeout: 12000 }
    );
    const rate = parseFloat(res.data.lastFundingRate);
    if (isNaN(rate)) throw new Error('Funding rate tidak valid');

    let signal, advice;
    if (rate <= -0.0003) {
      signal = 'VERY_NEGATIVE';
      advice  = 'Funding sangat negatif — pasar terlalu short, potensi short squeeze → contrarian bullish';
    } else if (rate <= -0.0001) {
      signal = 'NEGATIVE';
      advice  = 'Funding negatif — sentimen bearish futures, bisa jadi contrarian signal';
    } else if (rate < 0.0001) {
      signal = 'NEUTRAL';
      advice  = 'Funding netral — tidak ada tekanan khusus dari futures';
    } else if (rate < 0.0003) {
      signal = 'POSITIVE';
      advice  = 'Funding positif — market long-heavy, waspadai potential long squeeze';
    } else {
      signal = 'VERY_POSITIVE';
      advice  = 'Funding sangat positif — pasar terlalu long, risiko dump tinggi → hindari entry';
    }

    const result = {
      rate,
      ratePercent: (rate * 100).toFixed(4) + '%',
      signal,
      advice,
      cachedAt: new Date().toISOString(),
    };
    _fundingRateCache    = result;
    _fundingRateCachedAt = Date.now();
    return result;
  } catch (err) {
    logger.warn(`[sentiment] BTC funding rate gagal: ${err.message}`);
    return null;
  }
}

module.exports = { getFearGreedIndex, getOrderbookDepth, formatSentimentForLLM, getSentimentScore, getBTCFundingRate };
