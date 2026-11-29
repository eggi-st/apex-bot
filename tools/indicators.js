const ti = require('technicalindicators');
const { getOHLCV } = require('./exchange');
const { toFloat } = require('../utils/number');
const { stochRsi, percentB, classifyPairRegime } = require('../utils/entrySetup');

async function getIndicators(pair, timeframe = '1h') {
  const candles = await getOHLCV(pair, timeframe, 100);
  if (!candles || candles.length < 60) {
    return { error: `Data OHLCV tidak cukup untuk kalkulasi indikator: ${candles?.length ?? 0} candle (min 60)` };
  }

  const closes = candles.map((c) => toFloat(c.close));
  const highs = candles.map((c) => toFloat(c.high));
  const lows = candles.map((c) => toFloat(c.low));
  const volumes = candles.map((c) => toFloat(c.volume));

  const lastClose = closes[closes.length - 1];
  // Timestamp candle terbaru (bisa candle yang sedang berjalan / belum closed)
  const lastCandleTime = candles[candles.length - 1]?.time || 0;
  const candleAgeMs    = lastCandleTime > 0 ? Date.now() - lastCandleTime : -1;

  // RSI
  const rsiValues = ti.RSI.calculate({ values: closes, period: 14 });
  const rsi = rsiValues.length ? rsiValues[rsiValues.length - 1] : null;

  // RSI slope 3 candle | rate of change RSI 2 candle ke belakang | sekarang.
  // Positif = RSI naik (momentum reversal bullish potentially), Negatif = masih turun.
  // Berguna untuk bedakan "RSI oversold + masih jatuh" vs "RSI oversold + mulai naik".
  let rsiSlope3 = null;
  if (rsiValues.length >= 3) {
    const rsiNow  = rsiValues[rsiValues.length - 1];
    const rsiPrev = rsiValues[rsiValues.length - 3];
    if (typeof rsiNow === 'number' && typeof rsiPrev === 'number') {
      rsiSlope3 = rsiNow - rsiPrev;
    }
  }

  // MA
  const ma20Values = ti.SMA.calculate({ values: closes, period: 20 });
  const ma50Values = ti.SMA.calculate({ values: closes, period: 50 });
  const ma20 = ma20Values.length ? ma20Values[ma20Values.length - 1] : null;
  const ma50 = ma50Values.length ? ma50Values[ma50Values.length - 1] : null;

  // Bollinger Bands
  const bbValues = ti.BollingerBands.calculate({ values: closes, period: 20, stdDev: 2 });
  const bb = bbValues.length ? bbValues[bbValues.length - 1] : null;

  // MACD
  const macdValues = ti.MACD.calculate({
    values: closes,
    fastPeriod: 12,
    slowPeriod: 26,
    signalPeriod: 9,
    SimpleMAOscillator: false,
    SimpleMASignal: false,
  });
  const macd = macdValues.length ? macdValues[macdValues.length - 1] : null;

  // Volume MA
  const volMaValues = ti.SMA.calculate({ values: volumes, period: 20 });
  const volMa = volMaValues.length ? volMaValues[volMaValues.length - 1] : null;
  const lastVol = volumes[volumes.length - 1];
  const volRatio = volMa > 0 ? lastVol / volMa : 1;

  // ATR untuk stop loss dinamis
  const atrValues = ti.ATR.calculate({ high: highs, low: lows, close: closes, period: 14 });
  const atr = atrValues.length ? atrValues[atrValues.length - 1] : null;

  // VWAP | typical price × volume / cumulative volume, hanya 24 candle terakhir (≈1 hari)
  // VWAP adalah indikator intraday | tidak bermakna jika dihitung lintas hari.
  let vwap = null;
  try {
    const vwapCandles = candles.slice(-24);
    const vwapVols    = volumes.slice(-24);
    let sumPV = 0, sumV = 0;
    for (let i = 0; i < vwapCandles.length; i++) {
      const tp = (toFloat(vwapCandles[i].high) + toFloat(vwapCandles[i].low) + toFloat(vwapCandles[i].close)) / 3;
      sumPV += tp * vwapVols[i];
      sumV  += vwapVols[i];
    }
    vwap = sumV > 0 ? sumPV / sumV : null;
  } catch { /* non-fatal */ }
  const vwapSignal = vwap != null
    ? (lastClose >= vwap ? 'di atas VWAP (bullish bias)' : 'di bawah VWAP (bearish bias)')
    : 'N/A';

  // ADX (14) | kekuatan trend
  // ADX < 20 = ranging/lemah; 20-25 = transisi; > 25 = trend kuat
  let adx = null;
  let _adxCalcError = false;
  try {
    const adxValues = ti.ADX.calculate({ high: highs, low: lows, close: closes, period: 14 });
    const adxRaw = adxValues.length ? adxValues[adxValues.length - 1] : null;
    if (adxRaw) {
      adx = {
        adx : toFloat(adxRaw.adx),
        pdi : toFloat(adxRaw.pdi),
        mdi : toFloat(adxRaw.mdi),
      };
    }
  } catch { _adxCalcError = true; }
  // Bedakan tiga state: (1) data terhitung → sinyal normal, (2) data tidak cukup → explicit,
  // (3) library error → explicit. LLM dan logging bisa pakai info ini untuk diagnosis.
  const adxSignal = adx
    ? (adx.adx >= 25
        ? (adx.pdi > adx.mdi ? 'strong uptrend (+DI > -DI)' : 'strong downtrend (-DI > +DI)')
        : adx.adx >= 20 ? 'weak trend / transitioning' : 'ranging / no trend')
    : (_adxCalcError ? 'N/A (calculation error)' : 'N/A (data insufficient)');

  // Analisis sentiment
  const rsiSignal = rsi == null ? 'N/A' : rsi < 30 ? 'oversold (bullish)' : rsi > 70 ? 'overbought (bearish)' : 'neutral';
  const maSignal = (ma20 && ma50) ? (lastClose > ma20 && ma20 > ma50 ? 'bullish' : lastClose < ma20 && ma20 < ma50 ? 'bearish' : 'mixed') : 'N/A';
  const volSignal = volRatio > 1.5 ? 'volume tinggi (konfirmasi kuat)' : volRatio < 0.7 ? 'volume rendah (sinyal lemah)' : 'volume normal';


  // StochRSI 14/14/3/3, %B, rezim pair, return 6h/12h — selalu dihitung untuk log/UI;
  // filter entry hanya aktif jika flag config menyala (lihat agent.js / entrySetup).
  const sr = stochRsi(closes);
  const lastK = sr.k[sr.k.length - 1];
  const lastD = sr.d[sr.d.length - 1];
  const pb = bb ? percentB(lastClose, bb.lower, bb.upper) : null;
  const retN = (n) => (closes.length > n && closes[closes.length - 1 - n] > 0)
    ? (lastClose - closes[closes.length - 1 - n]) / closes[closes.length - 1 - n]
    : null;
  const ret6 = retN(6);
  const ret12 = retN(12);
  const bbWidths = (bbValues || []).map((x) => (x && x.middle > 0) ? (x.upper - x.lower) / x.middle : null).filter((v) => v != null);
  const widthSlice = bbWidths.slice(-50).sort((a, b) => a - b);
  const widthMed = widthSlice.length ? widthSlice[Math.floor(widthSlice.length / 2)] : null;
  const pairRegime = classifyPairRegime({
    adx: adx?.adx,
    maSignal: maSignal === 'N/A' ? null : maSignal,
    macdHist: macd ? macd.histogram : null,
    bbWidth: bb && bb.middle > 0 ? (bb.upper - bb.lower) / bb.middle : null,
    bbWidthMedian: widthMed,
  });

  return {
    pair,
    timeframe,
    lastClose,
    lastCandleTime,
    candleAgeMs,
    rsi: rsi != null ? toFloat(rsi) : null,
    rsiSignal,
    rsiSlope3: rsiSlope3 != null ? toFloat(rsiSlope3) : null,
    ma20: ma20 != null ? toFloat(ma20) : null,
    ma50: ma50 != null ? toFloat(ma50) : null,
    maSignal,
    bb: bb ? {
      upper: toFloat(bb.upper),
      middle: toFloat(bb.middle),
      lower: toFloat(bb.lower),
      width: bb.middle > 0 ? toFloat((bb.upper - bb.lower) / bb.middle) : null,
    } : null,
    macd: macd ? {
      macd: toFloat(macd.MACD),
      signal: toFloat(macd.signal),
      histogram: toFloat(macd.histogram),
      trend: macd.histogram > 0 ? 'bullish momentum' : 'bearish momentum',
    } : null,
    volume: {
      last: toFloat(lastVol),
      ma20: toFloat(volMa),
      ratio: toFloat(volRatio),
      signal: volSignal,
    },
    atr: atr != null ? toFloat(atr) : null,
    suggestedStopLoss: lastClose > 0 && atr > 0 && (lastClose - atr * 2) > 0 ? toFloat(lastClose - atr * 2) : null,
    vwap: vwap != null ? toFloat(vwap) : null,
    vwapSignal,
    adx,
    adxSignal,
    stochRsi: {
      k: lastK != null ? toFloat(lastK) : null,
      d: lastD != null ? toFloat(lastD) : null,
    },
    percentB: pb != null ? toFloat(pb) : null,
    pairRegime,
    ret6h: ret6 != null ? toFloat(ret6) : null,
    ret12h: ret12 != null ? toFloat(ret12) : null,
  };
}

function formatIndicatorsForLLM(ind) {
  if (!ind || ind.error) return `Error: ${ind?.error || 'Data tidak tersedia'}`;

  const bb = ind.bb
    ? `BB: Lower ${ind.bb.lower.toLocaleString('id-ID')} / Mid ${ind.bb.middle.toLocaleString('id-ID')} / Upper ${ind.bb.upper.toLocaleString('id-ID')}`
    : 'BB: tidak tersedia';

  const macd = ind.macd
    ? `MACD: ${ind.macd.macd} | Signal: ${ind.macd.signal} | Histogram: ${ind.macd.histogram} (${ind.macd.trend})`
    : 'MACD: tidak tersedia';

  const adxLine = ind.adx
    ? `ADX(14): ${ind.adx.adx.toFixed(1)} | +DI: ${ind.adx.pdi.toFixed(1)} | -DI: ${ind.adx.mdi.toFixed(1)} → ${ind.adxSignal}`
    : 'ADX: tidak tersedia';

  const vwapLine = ind.vwap != null
    ? `VWAP: Rp ${ind.vwap.toLocaleString('id-ID')} → ${ind.vwapSignal}`
    : 'VWAP: tidak tersedia';

  // ── Inject kategori + exit profile yang akan dipakai bila bot entry pair ini.
  //    Penting agar AI sadar karakter pair (memecoin pump 30% ≠ large cap pump 30%)
  //    dan exit profile-nya berbeda → ekspektasi & reasoning lebih akurat.
  let categoryLine = '';
  try {
    const { getCategoryWithMeta } = require('../utils/category');
    const { resolveExitConfig } = require('../utils/resolveExitConfig');
    const { getConfig } = require('../config');

    const cfg  = getConfig();
    const meta = getCategoryWithMeta(ind.pair);
    // Resolve EFFECTIVE exit config | ikut mode aktif (global vs per_category)
    // supaya AI lihat profile yang BENAR-BENAR dipakai bot, bukan referensi.
    const resolved = resolveExitConfig(ind.pair, cfg);
    const slPct = (resolved.stopLoss * 100).toFixed(1);
    const tpPct = (resolved.takeProfit * 100).toFixed(1);
    const holdH = resolved.maxHoldDurationHours;
    const ladderStr = Array.isArray(resolved.tpLadder) && resolved.tpLadder.length
      ? resolved.tpLadder.map((t) => `${(t.roi * 100).toFixed(0)}%/${(t.fraction * 100).toFixed(0)}%`).join(' → ')
      : '-';
    const activeProfile = cfg.exitStrategyMode === 'per_category'
      ? ` (per-category aktif)`
      : ` (mode global, semua pair sama)`;
    categoryLine =
      `- Kategori token: ${meta.category} (${meta.source})\n` +
      `- Exit yang akan dipakai${activeProfile}: SL ${slPct}% | TP ${tpPct}% | Hold ${holdH}h | Ladder: ${ladderStr}`;
  } catch { /* non-fatal, skip block kalau gagal */ }

  return [
    `${ind.pair} Indicators (${ind.timeframe}):`,
    `- Harga: Rp ${(ind.lastClose || 0).toLocaleString('id-ID')}`,
    `- RSI(14): ${ind.rsi != null ? ind.rsi.toFixed(1) : 'N/A'} | ${ind.rsiSignal}${ind.rsiSlope3 != null ? ` | slope3: ${ind.rsiSlope3 >= 0 ? '+' : ''}${ind.rsiSlope3.toFixed(1)}` : ''}`,
    `- MA20: ${ind.ma20 != null ? ind.ma20.toLocaleString('id-ID') : 'N/A'} | MA50: ${ind.ma50 != null ? ind.ma50.toLocaleString('id-ID') : 'N/A'} → ${ind.maSignal}`,
    `- ${vwapLine}`,
    `- ${adxLine}`,
    `- ${bb}`,
    `- ${macd}`,
    `- Volume: ${ind.volume?.ratio != null ? ind.volume.ratio.toFixed(2) + 'x' : 'N/A'} MA | ${ind.volume?.signal ?? 'N/A'}`,
    `- StochRSI(14,14,3,3): K=${ind.stochRsi?.k != null ? ind.stochRsi.k.toFixed(1) : 'N/A'} | D=${ind.stochRsi?.d != null ? ind.stochRsi.d.toFixed(1) : 'N/A'}`,
    `- %B: ${ind.percentB != null ? ind.percentB.toFixed(2) : 'N/A'} | rezim pair: ${ind.pairRegime || 'N/A'}`,
    `- Return 6h: ${ind.ret6h != null ? ((ind.ret6h >= 0 ? '+' : '') + (ind.ret6h * 100).toFixed(1) + '%') : 'N/A'} | 12h: ${ind.ret12h != null ? ((ind.ret12h >= 0 ? '+' : '') + (ind.ret12h * 100).toFixed(1) + '%') : 'N/A'}`,
    ind.suggestedStopLoss ? `- Stop Loss Dinamis (ATR×2): Rp ${ind.suggestedStopLoss.toLocaleString('id-ID')}` : '',
    categoryLine,
  ].filter(Boolean).join('\n');
}

/**
 * Deteksi market regime berdasarkan BTC/IDR 1D.
 * Regime: BULL | BEAR | SIDEWAYS | UNKNOWN
 *
 * BULL    : MA20 > MA50 AND RSI > 50 (uptrend confirmed)
 * BEAR    : MA20 < MA50 AND RSI < 45 (downtrend confirmed)
 * SIDEWAYS: kondisi lainnya
 */
async function detectMarketRegime(pair = 'BTC/IDR') {
  try {
    const ind = await getIndicators(pair, '1d');
    if (ind.error) return { regime: 'UNKNOWN', reason: ind.error };

    const { rsi, maSignal, macd, ma20, ma50 } = ind;
    const bull = maSignal === 'bullish' && rsi != null && rsi > 50;
    const bear = maSignal === 'bearish' && rsi != null && rsi < 45;

    return {
      regime   : bull ? 'BULL' : bear ? 'BEAR' : 'SIDEWAYS',
      rsi      : rsi  != null ? +rsi.toFixed(1)  : null,
      ma20     : ma20 != null ? +ma20.toFixed(0) : null,
      ma50     : ma50 != null ? +ma50.toFixed(0) : null,
      maSignal : maSignal  || 'N/A',
      macdTrend: macd?.trend || 'N/A',
      reason   : `${pair} 1D: RSI=${rsi?.toFixed(1) ?? 'N/A'}, MA=${maSignal ?? 'N/A'}, MACD=${macd?.trend ?? 'N/A'}`,
    };
  } catch (err) {
    return { regime: 'UNKNOWN', reason: err.message };
  }
}

/**
 * Hitung SL/TP dinamis berbasis ATR.
 *
 * @param {number} entryPrice  - harga entry
 * @param {number} atr         - ATR(14) dari getIndicators().atr
 * @param {object} config      - getConfig() | untuk multiplier & batas min/max
 * @returns {{ stopLoss: number, takeProfit: number, method: string }}
 *          stopLoss  = negatif (misal -0.075 = -7.5%)
 *          takeProfit = positif (misal 0.105 = +10.5%)
 *
 * Jika ATR tidak tersedia atau config.atrDynamicSlTp = false,
 * mengembalikan nilai dari config flat.
 */
function calcAtrSlTp(entryPrice, atr, config) {
  // Selalu sediakan nilai flat sebagai fallback
  const fallback = { stopLoss: config.stopLoss, takeProfit: config.takeProfit, method: 'flat' };

  if (!config.atrDynamicSlTp || !atr || atr <= 0 || !entryPrice || entryPrice <= 0) {
    return fallback;
  }

  const atrRatio = atr / entryPrice; // ATR sebagai % dari harga

  const rawSl = -(atrRatio * (config.atrSlMultiplier || 2.5));
  const rawTp =  (atrRatio * (config.atrTpMultiplier || 3.5));

  // Clamp ke batas keamanan
  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
  const stopLoss  = +clamp(rawSl, config.atrSlMin || -0.15, config.atrSlMax || -0.03).toFixed(4);
  const takeProfit = +clamp(rawTp, config.atrTpMin || 0.03,  config.atrTpMax || 0.25).toFixed(4);

  return { stopLoss, takeProfit, method: `atr(${atrRatio.toFixed(4)})` };
}

// ── Multi-Timeframe Alignment ──────────────────────────────────────────────────
// Cache per pair+TF, TTL 5 menit | screener jalan tiap 15-30 menit, cache 15 menit
// berarti data bisa stale di setiap cycle. 5 menit cukup untuk dedup request dalam
// satu screener cycle (buffer ~15 pair) tanpa terlalu stale antar cycle.
const _mtfCache    = new Map();
const MTF_CACHE_MS = 5 * 60 * 1000;

async function _calcMaBias(pair, timeframe) {
  const key = `${pair}|${timeframe}`;
  const hit = _mtfCache.get(key);
  if (hit && Date.now() - hit.at < MTF_CACHE_MS) return hit.bias;

  try {
    // 55 candle cukup untuk MA50 + 5 buffer, lebih ringan dari getIndicators (100)
    const candles = await getOHLCV(pair, timeframe, 55);
    if (!candles || candles.length < 52) return 'unknown';

    const closes = candles.map((c) => toFloat(c.close));
    const ma20   = closes.slice(-20).reduce((a, b) => a + b, 0) / 20;
    const ma50   = closes.slice(-50).reduce((a, b) => a + b, 0) / 50;

    // Buffer 0.1% untuk hindari false signal akibat MA yang hampir sama
    const bias = ma20 > ma50 * 1.001 ? 'bullish'
               : ma20 < ma50 * 0.999 ? 'bearish'
               : 'neutral';

    _mtfCache.set(key, { bias, at: Date.now() });
    return bias;
  } catch {
    return 'unknown';
  }
}

/**
 * Cek alignment trend 1D + 4H untuk satu pair.
 * Skip entry hanya jika KEDUANYA bearish | veto parsial tidak memblokir.
 *
 * @param {string} pair  e.g. 'SOL/IDR'
 * @returns {{ bias1D, bias4H, action: 'allow'|'skip', reason: string }}
 */
async function getMultiTFAlignment(pair) {
  const [bias1D, bias4H] = await Promise.all([
    _calcMaBias(pair, '1d'),
    _calcMaBias(pair, '4h'),
  ]);

  const skip = bias1D === 'bearish' && bias4H === 'bearish';

  return {
    bias1D,
    bias4H,
    action: skip ? 'skip' : 'allow',
    reason: `MTF 1D=${bias1D} 4H=${bias4H}`,
  };
}

module.exports = { getIndicators, formatIndicatorsForLLM, detectMarketRegime, calcAtrSlTp, getMultiTFAlignment };
