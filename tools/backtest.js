/**
 * APEX Backtest Engine
 * Replay OHLCV historis dengan sinyal entry berbasis indikator teknikal.
 *
 * Cara kerja:
 *  1. Ambil candle historis dari Indodax (getOHLCV)
 *  2. Slide window 60 candle → hitung indikator → skor entry
 *  3. Kalau skor >= minScore → simulasi entry di close candle berikutnya
 *  4. Exit: TP, SL, atau max-hold timeout
 *  5. Return: stats, daftar trade, equity curve
 */

const ti = require('technicalindicators');
const { getOHLCV, getTickerAll } = require('./exchange');
const { getConfig } = require('../config');
const { toFloat } = require('../utils/number');
const logger = require('../utils/logger');

const FEE_RATE = 0.003161; // 0.3161% per side = round-trip 0.6322% (Indodax IDR: buy 0.2111% + sell 0.4211%)
const WARMUP   = 65;    // candle minimum sebelum indikator bisa dihitung (MA50 butuh 50)

// ─── Indikator cepat dari slice candle ────────────────────────────────────────

function calcIndicatorsFromSlice(candles) {
  if (!candles || candles.length < WARMUP) return null;

  const closes  = candles.map((c) => toFloat(c.close));
  const highs   = candles.map((c) => toFloat(c.high));
  const lows    = candles.map((c) => toFloat(c.low));
  const volumes = candles.map((c) => toFloat(c.volume));

  const rsiArr   = ti.RSI.calculate({ values: closes, period: 14 });
  const ma20Arr  = ti.SMA.calculate({ values: closes, period: 20 });
  const ma50Arr  = ti.SMA.calculate({ values: closes, period: 50 });
  const macdArr  = ti.MACD.calculate({
    values: closes, fastPeriod: 12, slowPeriod: 26, signalPeriod: 9,
    SimpleMAOscillator: false, SimpleMASignal: false,
  });
  const atrArr   = ti.ATR.calculate({ high: highs, low: lows, close: closes, period: 14 });
  const volMaArr = ti.SMA.calculate({ values: volumes, period: 20 });

  const rsi    = rsiArr.length   ? rsiArr[rsiArr.length - 1]     : null;
  const ma20   = ma20Arr.length  ? ma20Arr[ma20Arr.length - 1]   : null;
  const ma50   = ma50Arr.length  ? ma50Arr[ma50Arr.length - 1]   : null;
  const macd   = macdArr.length  ? macdArr[macdArr.length - 1]   : null;
  const atr    = atrArr.length   ? atrArr[atrArr.length - 1]     : null;
  const volMa  = volMaArr.length ? volMaArr[volMaArr.length - 1] : null;

  const lastClose = closes[closes.length - 1];
  const lastVol   = volumes[volumes.length - 1];
  const volRatio  = volMa > 0 ? lastVol / volMa : 1;

  const maSignal = (ma20 && ma50)
    ? (lastClose > ma20 && ma20 > ma50 ? 'bullish'
      : lastClose < ma20 && ma20 < ma50 ? 'bearish' : 'mixed')
    : 'N/A';

  return { rsi, ma20, ma50, macd, atr, volRatio, lastClose, maSignal };
}

// ─── Sinyal aktif saat entry (untuk signal weight learning) ──────────────────

function extractSignals(ind) {
  if (!ind) return [];
  const signals = [];
  if (ind.rsi != null && ind.rsi < 35)      signals.push('rsi_oversold');
  if (ind.maSignal === 'bullish')             signals.push('ma_bullish');
  if (ind.macd && ind.macd.histogram > 0)    signals.push('macd_bullish');
  if (ind.volRatio > 1.5)                    signals.push('volume_above_ma');
  return signals;
}

// ─── Skor sinyal entry (skala -5 … +8) ───────────────────────────────────────

function calcEntryScore(ind) {
  if (!ind) return 0;
  let score = 0;

  // RSI
  if (ind.rsi != null) {
    if      (ind.rsi < 25) score += 3;
    else if (ind.rsi < 35) score += 2;
    else if (ind.rsi < 45) score += 1;
    else if (ind.rsi > 75) score -= 2;
    else if (ind.rsi > 65) score -= 1;
  }

  // MA alignment
  if (ind.maSignal === 'bullish') score += 2;
  else if (ind.maSignal === 'bearish') score -= 2;

  // MACD histogram
  if (ind.macd) {
    if (ind.macd.histogram > 0) score += 2;
    else score -= 1;
  }

  // Volume confirmation
  if      (ind.volRatio > 1.5) score += 1;
  else if (ind.volRatio < 0.6) score -= 1;

  return score;
}

// ─── Candles per hari berdasarkan timeframe ───────────────────────────────────

function candlesPerDay(tf) {
  const map = { '15m': 96, '30m': 48, '1h': 24, '4h': 6, '1d': 1 };
  return map[tf] || 24;
}

// ─── Private: _runSimulation ──────────────────────────────────────────────────

/**
 * Inti simulasi backtest | dipanggil oleh runBacktest dan runAutoBacktest.
 * @param {Array}  allCandles - array candle OHLCV
 * @param {object} opts
 * @param {number} opts.sl        - stop loss sebagai desimal, e.g. 0.10
 * @param {number} opts.tp        - take profit sebagai desimal, e.g. 0.10
 * @param {number} opts.minScore  - minimum skor entry
 * @param {string} opts.tf        - timeframe
 * @param {number} opts.days      - periode hari
 * @param {string} opts.pair      - nama pair
 * @returns {{ stats, trades, equityCurve }}
 */
function _runSimulation(allCandles, { sl, tp, minScore, tf, days, pair }) {
  if (!allCandles || allCandles.length < WARMUP + 2) {
    throw new Error(`Candle tidak cukup untuk simulasi (butuh ≥ ${WARMUP + 2}, dapat ${allCandles?.length ?? 0})`);
  }
  const config = getConfig();
  const maxHoldHours = config.maxHoldDurationHours || 48;
  const cpd = candlesPerDay(tf);
  const maxHoldCandles = Math.round(maxHoldHours * cpd / 24);

  const trades      = [];
  let   equity      = 100; // dinormalisasi ke 100
  let   position    = null;

  // Equity curve dimulai dari titik WARMUP
  const equityCurve = [{ time: allCandles[WARMUP].time, equity: 100 }];

  for (let i = WARMUP; i < allCandles.length; i++) {
    const candle = allCandles[i];
    const high  = toFloat(candle.high);
    const low   = toFloat(candle.low);
    const close = toFloat(candle.close);

    if (position) {
      // ── Cek exit ──────────────────────────────────────────────────────────
      const slPrice = position.entryPrice * (1 - sl);
      const tpPrice = position.entryPrice * (1 + tp);

      let exitPrice  = null;
      let exitReason = null;

      if (high >= tpPrice) {
        exitPrice  = tpPrice;
        exitReason = 'TP';
      } else if (low <= slPrice) {
        exitPrice  = slPrice;
        exitReason = 'SL';
      } else if (i >= position.maxHoldIdx) {
        exitPrice  = close;
        exitReason = 'TIMEOUT';
      }

      if (exitPrice) {
        const grossPnl  = (exitPrice - position.entryPrice) / position.entryPrice;
        const netPnl    = grossPnl - FEE_RATE * 2; // fee masuk + fee keluar
        equity         *= (1 + netPnl);
        if (equity <= 0) equity = 0.0001;

        trades.push({
          entryTime          : allCandles[position.entryIdx].time,
          exitTime           : candle.time,
          entryPrice         : position.entryPrice,
          exitPrice,
          pnlPct             : +( netPnl    * 100).toFixed(3),
          grossPnlPct        : +(grossPnl   * 100).toFixed(3),
          reason             : exitReason,
          score              : position.score,
          holdCandles        : i - position.entryIdx,
          signals            : position.signals || [],
          indicatorSnapshot  : position.indicatorSnapshot || null,
        });

        equityCurve.push({ time: candle.time, equity: +equity.toFixed(4) });
        position = null;
      }

    } else {
      // ── Cek entry ─────────────────────────────────────────────────────────
      const slice = allCandles.slice(i - WARMUP, i + 1);
      const ind   = calcIndicatorsFromSlice(slice);
      const score = calcEntryScore(ind);

      if (score >= minScore) {
        // Entry di open candle berikutnya (simulasi market order)
        const entryIdx = i + 1;
        if (entryIdx >= allCandles.length) break;
        const entryOpen  = toFloat(allCandles[entryIdx].open);
        const entryPrice = entryOpen > 0 ? entryOpen : close; // BUG-2: open=0 jangan fallback ke close candle lain

        // Jam WIB saat entry (untuk analyzeEntryPatterns)
        const entryTs  = allCandles[entryIdx].time;
        const hourUtc  = new Date(typeof entryTs === 'number' && entryTs < 1e12 ? entryTs * 1000 : entryTs).getUTCHours();
        const hourWib  = (hourUtc + 7) % 24;

        position = {
          entryIdx,
          entryPrice,
          maxHoldIdx: entryIdx + maxHoldCandles,
          score,
          signals: extractSignals(ind),
          indicatorSnapshot: {
            rsi_1h    : ind.rsi   != null ? +ind.rsi.toFixed(2) : null,
            hour_wib  : hourWib,
            order_type: 'market',
          },
        };
        i = entryIdx; // lanjut dari candle entry
      }
    }
  }

  // Force-close posisi yang masih terbuka di akhir data
  if (position) {
    const lastC     = allCandles[allCandles.length - 1];
    const exitPrice = toFloat(lastC.close);
    const grossPnl  = (exitPrice - position.entryPrice) / position.entryPrice;
    const netPnl    = grossPnl - FEE_RATE * 2;
    equity         *= (1 + netPnl);
    if (equity <= 0) equity = 0.0001; // floor | hindari equity negatif dari data ekstrem
    trades.push({
      entryTime         : allCandles[position.entryIdx].time,
      exitTime          : lastC.time,
      entryPrice        : position.entryPrice,
      exitPrice,
      pnlPct            : +(netPnl   * 100).toFixed(3),
      grossPnlPct       : +(grossPnl * 100).toFixed(3),
      reason            : 'END',
      score             : position.score,
      holdCandles       : allCandles.length - 1 - position.entryIdx,
      signals           : position.signals || [],
      indicatorSnapshot : position.indicatorSnapshot || null,
    });
    equityCurve.push({ time: lastC.time, equity: +equity.toFixed(4) });
  }

  // ─── Statistik ─────────────────────────────────────────────────────────────

  const wins   = trades.filter((t) => t.pnlPct > 0);
  const losses = trades.filter((t) => t.pnlPct <= 0);

  const sumWin  = wins.reduce((s, t) => s + t.pnlPct, 0);
  const sumLoss = losses.reduce((s, t) => s + t.pnlPct, 0);
  const avgWin  = wins.length   ? sumWin  / wins.length   : 0;
  const avgLoss = losses.length ? sumLoss / losses.length : 0;

  // Max drawdown dari equity curve
  let peak = 100, maxDD = 0, runEq = 100;
  for (const t of trades) {
    runEq *= (1 + t.pnlPct / 100);
    if (runEq > peak) peak = runEq;
    const dd = (peak - runEq) / peak;
    if (dd > maxDD) maxDD = dd;
  }

  // Breakdown per exit reason
  const byReason = {};
  for (const t of trades) {
    if (!byReason[t.reason]) byReason[t.reason] = { count: 0, wins: 0, totalPnl: 0 };
    byReason[t.reason].count++;
    if (t.pnlPct > 0) byReason[t.reason].wins++;
    byReason[t.reason].totalPnl += t.pnlPct;
  }

  // Rata-rata hold duration
  const avgHoldCandles = trades.length
    ? trades.reduce((s, t) => s + (t.holdCandles || 0), 0) / trades.length
    : 0;
  const avgHoldHours = +(avgHoldCandles / cpd * 24).toFixed(1);

  const _pf = sumLoss < 0 ? Math.abs(sumWin / sumLoss) : null;
  const profitFactor = (_pf != null && isFinite(_pf)) ? +_pf.toFixed(2) : null;

  const stats = {
    pair,
    tf,
    days,
    sl      : +(sl * 100).toFixed(1),
    tp      : +(tp * 100).toFixed(1),
    minScore,
    candlesTotal : allCandles.length,
    totalTrades  : trades.length,
    wins         : wins.length,
    losses       : losses.length,
    winRate      : trades.length ? +(wins.length / trades.length * 100).toFixed(1) : 0,
    totalPnlPct  : +trades.reduce((s, t) => s + t.pnlPct, 0).toFixed(2),
    finalEquity  : +equity.toFixed(2),
    avgWinPct    : +avgWin.toFixed(2),
    avgLossPct   : +avgLoss.toFixed(2),
    maxDrawdownPct : +(maxDD * 100).toFixed(2),
    profitFactor,
    avgHoldHours,
    byReason,
  };

  // BUG-11: kalau 0 trade, equityCurve hanya punya 1 titik — tambah titik akhir agar UI bisa render garis
  if (equityCurve.length < 2 && allCandles.length > WARMUP) {
    const lastCandle = allCandles[allCandles.length - 1];
    equityCurve.push({ time: lastCandle.time, equity: +equity.toFixed(4) });
  }

  return {
    stats,
    trades     : trades.slice(-200), // maks 200 trade terakhir untuk UI
    equityCurve,
  };
}

// ─── Main: runBacktest ─────────────────────────────────────────────────────────

/**
 * @param {object} opts
 * @param {string}  opts.pair       - e.g. 'BTC/IDR'
 * @param {number}  opts.days       - berapa hari histori (default 30)
 * @param {string}  opts.tf         - timeframe: '15m'|'30m'|'1h'|'4h' (default '1h')
 * @param {number}  [opts.stopLoss]     - persen SL positif, e.g. 0.10 = 10% (default dari config)
 * @param {number}  [opts.takeProfit]   - persen TP positif, e.g. 0.10 (default dari config)
 * @param {number}  [opts.minScore]     - minimum skor entry (default 3)
 * @returns {Promise<{stats, trades, equityCurve}>}
 */
async function runBacktest({ pair, days = 30, tf = '1h', stopLoss, takeProfit, minScore = 3 }) {
  const config = getConfig();
  const sl = stopLoss  != null ? stopLoss  : Math.abs(config.stopLoss  || 0.10);
  const tp = takeProfit != null ? takeProfit : Math.abs(config.takeProfit || 0.15);
  const cpd = candlesPerDay(tf);
  const limit = Math.min(days * cpd + WARMUP + 10, 2000);
  logger.info(`[backtest] ${pair} ${tf} ${days}d | SL=${(sl*100).toFixed(1)}% TP=${(tp*100).toFixed(1)}% minScore=${minScore}`);
  let allCandles;
  try { allCandles = await getOHLCV(pair, tf, limit); }
  catch (err) { throw new Error(`Gagal mengambil OHLCV ${pair}: ${err.message}`); }
  if (!allCandles || allCandles.length < WARMUP + 5)
    throw new Error(`Data tidak cukup: ${allCandles?.length ?? 0} candle`);
  logger.info(`[backtest] ${allCandles.length} candles diterima`);
  return _runSimulation(allCandles, { sl, tp, minScore, tf, days, pair });
}

// ─── Auto Backtest ─────────────────────────────────────────────────────────────

function _compositeScore(s) {
  if (!s || s.totalTrades < 3) return -1;
  if (s.totalPnlPct <= 0) return 0;
  const pf = Math.min(s.profitFactor || 0, 5);
  return (s.winRate / 100) * pf;
}

async function runAutoBacktest({ pairs, days = 30, tf = '1h', slValues = [5, 7, 10], tpValues = [10, 12, 15], scoreValues = [3, 4] }) {
  const cpd   = candlesPerDay(tf);
  const limit = Math.min(days * cpd + WARMUP + 10, 2000);
  const totalCombos = pairs.length * slValues.length * tpValues.length * scoreValues.length;

  logger.info(`[autobacktest] Mulai: ${pairs.length} pair × ${slValues.length} SL × ${tpValues.length} TP × ${scoreValues.length} score = ${totalCombos} kombinasi | fetch paralel`);

  // ── Fase 1: Fetch semua OHLCV secara paralel ──────────────────────────────
  // Rate limiter (TokenBucket 3/10s) otomatis throttle | tidak perlu batching manual.
  // Waktu total ≈ ceil(pairs.length / 10) detik bukan pairs.length × latensi.
  const t0 = Date.now();
  const candleEntries = await Promise.all(
    pairs.map(async (pair) => {
      try {
        const candles = await getOHLCV(pair, tf, limit);
        return { pair, candles };
      } catch (err) {
        logger.warn(`[autobacktest] Skip ${pair} (fetch gagal): ${err.message}`);
        return { pair, candles: null };
      }
    })
  );
  logger.info(`[autobacktest] Fetch selesai dalam ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  // ── Fase 2: Simulasi semua kombinasi (CPU only, sangat cepat) ─────────────
  const results = [];
  for (const { pair, candles } of candleEntries) {
    if (!candles || candles.length < WARMUP + 5) {
      if (candles) logger.warn(`[autobacktest] Skip ${pair}: data tidak cukup (${candles.length} candle)`);
      continue;
    }
    for (const sl of slValues) {
      for (const tp of tpValues) {
        for (const score of scoreValues) {
          try {
            const { stats } = _runSimulation(candles, { sl: sl / 100, tp: tp / 100, minScore: score, tf, days, pair });
            results.push(stats);
          } catch (err) {
            logger.warn(`[autobacktest] ${pair} SL${sl} TP${tp} score${score}: ${err.message}`);
          }
        }
      }
    }
  }

  logger.info(`[autobacktest] Selesai: ${results.length}/${totalCombos} kombinasi dalam ${((Date.now() - t0) / 1000).toFixed(1)}s total`);

  results.sort((a, b) => _compositeScore(b) - _compositeScore(a));
  return results;
}

// ─── Top Pairs by Volume ───────────────────────────────────────────────────────

// Stablecoin & pair yang tidak cocok untuk backtest sinyal teknikal
const BACKTEST_EXCLUDE = new Set([
  'usdt', 'usdc', 'busd', 'dai', 'tusd', 'usdp', 'frax', 'lusd', 'usdd', 'gusd',
  'bidr', 'idrt',               // rupiah-pegged
  'btc2', 'eth2',               // derivative/wrapped
  'wbtc', 'weth', 'wbnb',
]);

// Minimum volume IDR 24 jam | cukup rendah agar pair mid-cap masuk
const MIN_VOL_IDR = 500_000_000; // 500 juta IDR

async function getTopPairsByVolume(n = 10) {
  let tickers;
  try {
    tickers = await getTickerAll();
  } catch (err) {
    logger.warn(`[backtest] getTopPairsByVolume gagal fetch ticker: ${err.message}`);
    return { pairs: [], meta: { error: err.message } };
  }
  if (!tickers) return { pairs: [], meta: {} };

  const candidates = Object.entries(tickers)
    .filter(([key]) => key.endsWith('_idr'))
    .map(([key, t]) => {
      const coin   = key.replace('_idr', '');
      const volIdr = parseFloat(t.vol_idr || 0);
      const high   = parseFloat(t.high   || 0);
      const low    = parseFloat(t.low    || 0);
      const last   = parseFloat(t.last   || 0);
      // Volatilitas 24h | high/low range dibagi harga terakhir
      const volatility = last > 0 ? (high - low) / last : 0;
      return { pair: `${coin.toUpperCase()}/IDR`, coin, volIdr, volatility };
    });

  const total      = candidates.filter(p => p.coin && p.volIdr > 0).length;
  const excluded   = candidates.filter(p => BACKTEST_EXCLUDE.has(p.coin)).length;
  const lowVol     = candidates.filter(p => !BACKTEST_EXCLUDE.has(p.coin) && p.volIdr < MIN_VOL_IDR).length;

  const filtered = candidates
    .filter((p) =>
      !BACKTEST_EXCLUDE.has(p.coin) &&
      p.volIdr >= MIN_VOL_IDR &&
      p.volatility >= 0.005           // volatilitas ≥ 0.5% (sangat longgar)
    )
    .sort((a, b) => b.volIdr - a.volIdr)
    .slice(0, n);

  logger.info(`[top-pairs] ${total} pair IDR total → ${excluded} stablecoin/wrapped dibuang, ${lowVol} volume rendah dibuang → ${filtered.length} tersedia (diminta ${n})`);

  return {
    pairs   : filtered.map(p => p.pair),
    meta    : { total, excluded, lowVol, returned: filtered.length, requested: n },
  };
}

module.exports = { runBacktest, runAutoBacktest, getTopPairsByVolume };
