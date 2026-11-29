#!/usr/bin/env node
/**
 * Audit gerbang entry Apex + perbandingan setup indikator (fee-aware, non-overlap).
 *
 * Sumber: OHLCV publik Indodax history_v2 (di-cache di data/ohlcv-cache).
 * Biaya: limit/maker PRO (0.1111% + 0.3211%) + slippage estimasi.
 * Entry di open candle berikutnya (tanpa lookahead). SL intra-candle didahulukan.
 *
 *   node scripts/research-entry-gates.js
 *   node scripts/research-entry-gates.js --skip-fetch   # pakai cache saja
 *
 * Output: data/research-entry-gates-report.json dan stdout ringkasan.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const axios = require('axios');

const {
  computeBarFeatures,
  calcEntryScoreFromBar,
  isCrashGuardActive,
  isBearRegimeActive,
  crashGuardException,
  evaluateEntrySetup,
  defaultEntrySetupConfig,
  feeAdjustedReturn,
  simulateExit,
  hourWIB,
  RATES,
  classifyMaSignal,
} = require('../utils/entrySetup');

const CACHE_DIR = path.join(__dirname, '..', 'data', 'ohlcv-cache');
const REPORT_PATH = path.join(__dirname, '..', 'data', 'research-entry-gates-report.json');

const PAIRS = [
  'BTCIDR', 'ETHIDR', 'SOLIDR', 'XRPIDR', 'BNBIDR',
  'ADAIDR', 'DOGEIDR', 'TRXIDR', 'AVAXIDR', 'DOTIDR',
  'LINKIDR', 'LTCIDR', 'ATOMIDR', 'UNIIDR', 'SUIIDR',
  'NEARIDR', 'APTIDR', 'TONIDR', 'BCHIDR',
];

const BARS_PER_WINDOW = 500;
const WINDOWS = 3; // ~63 hari 1H
const WARMUP = 80;
const HOLD = 24;
const SL = -0.04;
const TP = 0.15;
const BUY_FEE = RATES.buy.maker;
const SELL_FEE = RATES.sell.maker;
const MIN_SCORE = 6; // merpex recommended / balanced

function slipFor(symbol) {
  return (symbol === 'BTCIDR' || symbol === 'ETHIDR') ? 0.0005 : 0.0015;
}

function ensureDir(d) {
  fs.mkdirSync(d, { recursive: true });
}

function cachePath(symbol, from, to) {
  return path.join(CACHE_DIR, `${symbol}_${from}_${to}.json`);
}

async function fetchWindow(symbol, from, to) {
  const file = cachePath(symbol, from, to);
  if (fs.existsSync(file)) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  const res = await axios.get('https://indodax.com/tradingview/history_v2', {
    params: { symbol, tf: 60, from, to },
    timeout: 20000,
  });
  const d = res.data;
  let candles = [];
  if (Array.isArray(d)) {
    candles = d.map((c) => ({
      time: c.Time > 1e10 ? c.Time : c.Time * 1000,
      open: c.Open,
      high: c.High,
      low: c.Low,
      close: c.Close,
      volume: parseFloat(c.Volume) || 0,
    }));
  } else if (d && d.s === 'ok' && Array.isArray(d.t)) {
    candles = d.t.map((time, i) => ({
      time: time * 1000,
      open: d.o[i],
      high: d.h[i],
      low: d.l[i],
      close: d.c[i],
      volume: d.v[i],
    }));
  }
  fs.writeFileSync(file, JSON.stringify(candles));
  return candles;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function loadAll(skipFetch) {
  ensureDir(CACHE_DIR);
  const now = Math.floor(Date.now() / 1000);
  const span = BARS_PER_WINDOW * 3600;
  const windows = [];
  for (let w = 0; w < WINDOWS; w++) {
    windows.push({
      from: now - (w + 1) * span,
      to: now - w * span,
      label: `W${w + 1}`,
    });
  }
  const byPair = {};
  for (const symbol of PAIRS) {
    const parts = [];
    for (const win of windows) {
      if (skipFetch && !fs.existsSync(cachePath(symbol, win.from, win.to))) {
        console.warn(`cache miss ${symbol} ${win.label}`);
        continue;
      }
      try {
        const c = await fetchWindow(symbol, win.from, win.to);
        parts.push({ ...win, candles: c });
        process.stdout.write(`  ${symbol} ${win.label}: ${c.length} bars\n`);
      } catch (err) {
        console.warn(`  FAIL ${symbol} ${win.label}: ${err.message}`);
      }
      if (!skipFetch) await sleep(180);
    }
    // merge chronological, dedupe by time
    const map = new Map();
    for (const p of parts.sort((a, b) => a.from - b.from)) {
      for (const c of p.candles) {
        if (c && Number.isFinite(c.close) && c.time) map.set(c.time, c);
      }
    }
    const candles = [...map.values()].sort((a, b) => a.time - b.time);
    byPair[symbol] = candles;
  }
  return { byPair, windows };
}

function aggregate(candles, hours) {
  const period = hours * 3600 * 1000;
  const buckets = new Map();
  for (const c of candles) {
    const b = Math.floor(c.time / period);
    const prev = buckets.get(b);
    if (!prev) {
      buckets.set(b, {
        time: b * period,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume || 0,
        bucket: b,
      });
    } else {
      prev.high = Math.max(prev.high, c.high);
      prev.low = Math.min(prev.low, c.low);
      prev.close = c.close;
      prev.volume += c.volume || 0;
    }
  }
  return [...buckets.values()].sort((a, b) => a.time - b.time);
}

function lastClosedHigher(featHigher, periodHours, t1h) {
  const period = periodHours * 3600 * 1000;
  const bucket = Math.floor(t1h / period);
  // selalu pakai bucket sebelumnya (bar higher TF yang sudah close)
  const target = (bucket - 1) * period;
  // binary-ish scan from end
  for (let i = featHigher.length - 1; i >= 0; i--) {
    if (featHigher[i].time <= target && featHigher[i].ma20 != null) return featHigher[i];
  }
  return null;
}

function maBias(bar) {
  if (!bar || !Number.isFinite(bar.ma20) || !Number.isFinite(bar.ma50)) return 'unknown';
  if (bar.ma20 > bar.ma50 * 1.001) return 'bullish';
  if (bar.ma20 < bar.ma50 * 0.999) return 'bearish';
  return 'neutral';
}

function regime1d(bar) {
  if (!bar) return 'UNKNOWN';
  const sig = classifyMaSignal(bar.close, bar.ma20, bar.ma50);
  if (sig === 'bullish' && bar.rsi != null && bar.rsi > 50) return 'BULL';
  if (sig === 'bearish' && bar.rsi != null && bar.rsi < 45) return 'BEAR';
  return 'SIDEWAYS';
}

function stats(pnls) {
  const n = pnls.length;
  if (!n) return { n: 0, wins: 0, wr: null, sum: 0, exp: null, pf: null, se: null };
  const wins = pnls.filter((x) => x > 0);
  const losses = pnls.filter((x) => x <= 0);
  const sum = pnls.reduce((a, b) => a + b, 0);
  const exp = sum / n;
  const grossWin = wins.reduce((a, b) => a + b, 0);
  const grossLoss = Math.abs(losses.reduce((a, b) => a + b, 0));
  const pf = grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? Infinity : 0);
  const mean = exp;
  const var_ = pnls.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  const se = Math.sqrt(var_ / n);
  return { n, wins: wins.length, wr: wins.length / n, sum, exp, pf, se };
}

function fmtPct(x, d = 2) {
  if (x == null || !Number.isFinite(x)) return 'n/a';
  if (x === Infinity) return '∞';
  return `${(x * 100).toFixed(d)}%`;
}

function emptyGate() {
  return {
    rejected: 0,
    rejectedProfitTpsl: 0,
    rejectedLossTpsl: 0,
    rejectedProfitFwd4: 0,
    rejectedLossFwd4: 0,
    rejectedProfitFwd24: 0,
    rejectedLossFwd24: 0,
    missedTpslSum: 0,
    missedFwd4Sum: 0,
    missedFwd24Sum: 0,
  };
}

function addReject(g, out) {
  g.rejected++;
  if (out.tpsl > 0) g.rejectedProfitTpsl++; else g.rejectedLossTpsl++;
  if (out.fwd4 > 0) g.rejectedProfitFwd4++; else g.rejectedLossFwd4++;
  if (out.fwd24 > 0) g.rejectedProfitFwd24++; else g.rejectedLossFwd24++;
  g.missedTpslSum += out.tpsl;
  g.missedFwd4Sum += out.fwd4;
  g.missedFwd24Sum += out.fwd24;
}

function run(byPair) {
  const btc1h = byPair.BTCIDR;
  if (!btc1h || btc1h.length < 200) throw new Error('BTCIDR candles kurang');

  const btcFeat1h = computeBarFeatures(btc1h, { lookbackBars: 6 });
  const btcFeat4h = computeBarFeatures(aggregate(btc1h, 4), { lookbackBars: 6 });
  const btcFeat1d = computeBarFeatures(aggregate(btc1h, 24), { lookbackBars: 6 });
  const btcByTime = new Map(btcFeat1h.map((b) => [b.time, b]));

  const prepared = {};
  let volLooksLikeQuote = 0;
  let volLooksLikeBase = 0;

  for (const [symbol, candles] of Object.entries(byPair)) {
    if (!candles || candles.length < WARMUP + HOLD + 10) {
      console.warn(`skip ${symbol}: ${candles?.length || 0} bars`);
      continue;
    }
    const feat1h = computeBarFeatures(candles, { lookbackBars: 6 });
    const feat4h = computeBarFeatures(aggregate(candles, 4), { lookbackBars: 6 });
    const feat1d = computeBarFeatures(aggregate(candles, 24), { lookbackBars: 6 });
    prepared[symbol] = { candles, feat1h, feat4h, feat1d };
    // probe volume unit on a mid bar
    const mid = candles[Math.floor(candles.length / 2)];
    const v = mid.volume || 0;
    if (v > mid.close * 10) volLooksLikeQuote++;
    else volLooksLikeBase++;
  }

  const volumeIsQuote = volLooksLikeQuote > volLooksLikeBase;
  console.log(`volume unit heuristic: ${volumeIsQuote ? 'quote/IDR' : 'base'} (quoteVotes=${volLooksLikeQuote} baseVotes=${volLooksLikeBase})`);

  const slip = {};
  for (const s of Object.keys(prepared)) slip[s] = slipFor(s);

  const feeOpts = (symbol) => ({ sl: SL, tp: TP, holdBars: HOLD, slip: slip[symbol], buyFee: BUY_FEE, sellFee: SELL_FEE });

  // Precompute outcomes + scores for every eligible index
  const rows = [];
  for (const [symbol, { candles, feat1h, feat4h, feat1d }] of Object.entries(prepared)) {
    const last = candles.length - 1 - HOLD;
    for (let i = WARMUP; i <= last; i++) {
      const b = feat1h[i];
      if (!b || b.rsi == null || b.ma20 == null) continue;
      if (i + 1 >= candles.length) continue;
      const btc = btcByTime.get(b.time) || btcFeat1h.find((x) => x.time === b.time);
      if (!btc || btc.rsi == null) continue;
      const h4 = lastClosedHigher(feat4h, 4, b.time);
      const d1 = lastClosedHigher(feat1d, 24, b.time);
      const btc4 = lastClosedHigher(btcFeat4h, 4, b.time);
      const btcD = lastClosedHigher(btcFeat1d, 24, b.time);
      const score = calcEntryScoreFromBar(b, h4);
      const entryIdx = i + 1;
      const fo = feeOpts(symbol);
      const tpsl = simulateExit(candles, entryIdx, fo);
      if (!tpsl) continue;
      const entryPx = candles[entryIdx].open;
      const c4 = candles[Math.min(candles.length - 1, entryIdx + 3)];
      const c24 = candles[Math.min(candles.length - 1, entryIdx + 23)];
      const fwd4 = feeAdjustedReturn(entryPx, c4.close, { buyFee: BUY_FEE, sellFee: SELL_FEE, slip: slip[symbol] });
      const fwd24 = feeAdjustedReturn(entryPx, c24.close, { buyFee: BUY_FEE, sellFee: SELL_FEE, slip: slip[symbol] });

      // 24h quote volume
      let vol24 = 0;
      const from = Math.max(0, i - 23);
      for (let k = from; k <= i; k++) {
        const v = candles[k].volume || 0;
        vol24 += volumeIsQuote ? v : v * candles[k].close;
      }
      // volume spike ≈ today (24h) / avg previous 7 days
      let spike = null;
      if (i >= 24 * 8) {
        const days = [];
        for (let d = 1; d <= 7; d++) {
          let s = 0;
          for (let k = i - 24 * (d + 1) + 1; k <= i - 24 * d; k++) {
            const v = candles[k].volume || 0;
            s += volumeIsQuote ? v : v * candles[k].close;
          }
          days.push(s);
        }
        const avg = days.reduce((a, c) => a + c, 0) / days.length;
        if (avg > 0) spike = vol24 / avg;
      }

      const hour = hourWIB(candles[entryIdx].time);
      const mtfBias4 = maBias(h4);
      const mtfBias1d = maBias(d1);
      const r1d = regime1d(btcD);

      rows.push({
        symbol, i, time: b.time, hour, score: score.total,
        tpsl: tpsl.pnl, tpslReason: tpsl.reason, fwd4, fwd24,
        crash: isCrashGuardActive(btc),
        bear: isBearRegimeActive(btc),
        regime1d: r1d,
        ret24: b.ret24, ret6: b.ret6, ret12: b.ret12,
        percentB: b.percentB, stochK: b.stochK, regime: b.regime,
        rs12: (Number.isFinite(b.ret12) && Number.isFinite(btc.ret12)) ? b.ret12 - btc.ret12 : null,
        vol24, spike,
        mtfSkip: mtfBias4 === 'bearish' && mtfBias1d === 'bearish',
        btc, bar: b, h4,
      });
    }
  }

  console.log(`universe bars (ready): ${rows.length}`);

  const candidates = rows.filter((r) => r.score >= MIN_SCORE);
  console.log(`candidates score>=${MIN_SCORE}: ${candidates.length}`);

  // Independent gates on score>=6 universe (crash/bear/hours/pump/etc. not yet applied)
  const gates = {
    crash_guard: emptyGate(),
    bear_regime_unless_1d_bull: emptyGate(),
    no_entry_hours_1_4_wib: emptyGate(),
    max_daily_pump_25pct: emptyGate(),
    max_daily_drop_15pct: emptyGate(),
    min_price_change_0_5pct: emptyGate(),
    volume_spike_4x: emptyGate(),
    min_volume_1b_idr: emptyGate(),
    mtf_1d_and_4h_bearish: emptyGate(),
    anti_pump_6h_8pct_or_pctb: emptyGate(),
    min_entry_score_7_vs_6: emptyGate(),
  };

  // Crash-guard exception slices among crash-blocked candidates
  const cgSlices = {
    all_block: emptyGate(),
    ex_rs_pctb: emptyGate(),          // would still block if exception (rs+pctB) applied — i.e. no exception
    ex_rs_pctb_stoch: emptyGate(),
    deeper_rsi30: emptyGate(),        // blocked only if rsi already < 30? wait: "rejected by deeper" means still blocked when threshold is 30
    h4_still_bull: emptyGate(),
  };
  // We'll also count how many crash-blocked WOULD be allowed by each exception, and their PnL.

  const exceptionAllowed = {
    ex_rs_pctb: [],
    ex_rs_pctb_stoch: [],
    deeper_rsi30_allowed: [], // crash with 38 but rsi>=30 so allowed if threshold 30
    h4_ma_bull: [],
    penalty_not_block: [], // all crash candidates (score still >=6, would trade)
  };

  for (const r of candidates) {
    const out = { tpsl: r.tpsl, fwd4: r.fwd4, fwd24: r.fwd24 };
    if (r.crash) addReject(gates.crash_guard, out);
    if (r.bear && r.regime1d !== 'BULL') addReject(gates.bear_regime_unless_1d_bull, out);
    if ([1, 2, 3, 4].includes(r.hour)) addReject(gates.no_entry_hours_1_4_wib, out);
    if (r.ret24 != null && r.ret24 > 0.25) addReject(gates.max_daily_pump_25pct, out);
    if (r.ret24 != null && r.ret24 < -0.15) addReject(gates.max_daily_drop_15pct, out);
    if (r.ret24 != null && Math.abs(r.ret24) < 0.005) addReject(gates.min_price_change_0_5pct, out);
    if (r.spike != null && r.spike > 4) addReject(gates.volume_spike_4x, out);
    if (r.vol24 < 1_000_000_000) addReject(gates.min_volume_1b_idr, out);
    if (r.mtfSkip) addReject(gates.mtf_1d_and_4h_bearish, out);
    if ((r.ret6 != null && r.ret6 > 0.08) || (r.percentB != null && r.percentB > 0.85)) {
      addReject(gates.anti_pump_6h_8pct_or_pctb, out);
    }
    if (r.score < 7) addReject(gates.min_entry_score_7_vs_6, out);

    if (r.crash) {
      addReject(cgSlices.all_block, out);
      const rsOk = r.rs12 != null && r.rs12 >= 0.01;
      const mrOk = r.percentB != null && r.percentB <= 0.25;
      const stochOk = r.stochK != null && r.stochK <= 25;
      if (!(rsOk && mrOk)) addReject(cgSlices.ex_rs_pctb, out);
      else exceptionAllowed.ex_rs_pctb.push(r);
      if (!(rsOk && mrOk && stochOk)) addReject(cgSlices.ex_rs_pctb_stoch, out);
      else exceptionAllowed.ex_rs_pctb_stoch.push(r);
      if (r.btc.rsi < 30) addReject(cgSlices.deeper_rsi30, out);
      else exceptionAllowed.deeper_rsi30_allowed.push(r);
      const h4bull = r.h4 && r.h4.maSignal === 'bullish';
      if (!h4bull) addReject(cgSlices.h4_still_bull, out);
      else exceptionAllowed.h4_ma_bull.push(r);
      exceptionAllowed.penalty_not_block.push(r);
    }
  }

  // Also score>=5 universe for minEntryScore=6 vs 5
  const score5 = rows.filter((r) => r.score >= 5);
  const blockedByScore6 = score5.filter((r) => r.score < 6);
  const scoreGate = emptyGate();
  for (const r of blockedByScore6) addReject(scoreGate, { tpsl: r.tpsl, fwd4: r.fwd4, fwd24: r.fwd24 });
  gates.min_entry_score_6_vs_5 = scoreGate;

  function summarizeException(list) {
    const sT = stats(list.map((r) => r.tpsl));
    const s4 = stats(list.map((r) => r.fwd4));
    const s24 = stats(list.map((r) => r.fwd24));
    return { n: list.length, tpsl: sT, fwd4: s4, fwd24: s24 };
  }

  // Non-overlap strategy comparison
  function backtestStrategy(name, acceptFn) {
    // group rows by symbol, walk in time, non-overlap
    const bySym = new Map();
    for (const r of rows) {
      if (!bySym.has(r.symbol)) bySym.set(r.symbol, []);
      bySym.get(r.symbol).push(r);
    }
    const trades = [];
    for (const [symbol, list] of bySym) {
      list.sort((a, b) => a.i - b.i);
      let nextFree = -1;
      for (const r of list) {
        if (r.i < nextFree) continue;
        if (!acceptFn(r)) continue;
        trades.push(r);
        nextFree = r.i + (HOLD); // conservative: skip hold window; actual SL/TP may exit earlier but we don't have hold in accept
        // Use actual hold from... we only stored pnl not hold. 24h max is conservative (under-counts trades slightly).
      }
    }
    return { name, ...stats(trades.map((t) => t.tpsl)), fwd4: stats(trades.map((t) => t.fwd4)), fwd24: stats(trades.map((t) => t.fwd24)) };
  }

  const merpexQuality = (r) => {
    if ([1, 2, 3, 4].includes(r.hour)) return false;
    if (r.ret24 != null && r.ret24 > 0.25) return false;
    if (r.ret24 != null && r.ret24 < -0.15) return false;
    if (r.ret24 != null && Math.abs(r.ret24) < 0.005) return false;
    if (r.spike != null && r.spike > 4) return false;
    if (r.vol24 < 1_000_000_000) return false;
    if (r.mtfSkip) return false;
    return true;
  };

  const strategies = [
    backtestStrategy('baseline_score6_no_crash_no_quality', (r) => r.score >= 6),
    backtestStrategy('merpex_current_score6_quality_crash_hard', (r) => r.score >= 6 && merpexQuality(r) && !r.crash),
    backtestStrategy('merpex_plus_bear_regime', (r) => r.score >= 6 && merpexQuality(r) && !r.crash && !(r.bear && r.regime1d !== 'BULL')),
    backtestStrategy('quality_score6_no_crash_guard', (r) => r.score >= 6 && merpexQuality(r)),
    backtestStrategy('quality_score6_crash_ex_rs_pctb', (r) => {
      if (!(r.score >= 6 && merpexQuality(r))) return false;
      if (!r.crash) return true;
      return r.rs12 != null && r.rs12 >= 0.01 && r.percentB != null && r.percentB <= 0.25;
    }),
    backtestStrategy('quality_score6_crash_ex_rs_pctb_stoch', (r) => {
      if (!(r.score >= 6 && merpexQuality(r))) return false;
      if (!r.crash) return true;
      return r.rs12 != null && r.rs12 >= 0.01 && r.percentB != null && r.percentB <= 0.25 && r.stochK != null && r.stochK <= 25;
    }),
    backtestStrategy('quality_score6_crash_rsi30', (r) => {
      if (!(r.score >= 6 && merpexQuality(r))) return false;
      if (!r.crash) return true;
      return r.btc.rsi >= 30; // only block when rsi<30
    }),
    backtestStrategy('quality_score6_crash_h4_bull_ex', (r) => {
      if (!(r.score >= 6 && merpexQuality(r))) return false;
      if (!r.crash) return true;
      return r.h4 && r.h4.maSignal === 'bullish';
    }),
    backtestStrategy('quality_score6_antiPump', (r) => {
      if (!(r.score >= 6 && merpexQuality(r) && !r.crash)) return false;
      if ((r.ret6 != null && r.ret6 > 0.08) || (r.percentB != null && r.percentB > 0.85)) return false;
      return true;
    }),
    backtestStrategy('quality_score6_stoch_not_ob', (r) => {
      if (!(r.score >= 6 && merpexQuality(r) && !r.crash)) return false;
      if (r.stochK != null && r.stochK >= 75) return false;
      return true;
    }),
    backtestStrategy('quality_score6_regime_rules', (r) => {
      if (!(r.score >= 6 && merpexQuality(r) && !r.crash)) return false;
      const ev = evaluateEntrySetup(r.bar, {
        entrySetupEnabled: true,
        stochRsiEnabled: true,
        pairRegimeEnabled: true,
        bbPercentBEnabled: true,
        antiPumpFilterEnabled: true,
        regimeEntryRulesEnabled: true,
        mtfConfirmEnabled: false,
      });
      return ev.ok;
    }),
    backtestStrategy('quality_score5_quality_crash_hard', (r) => r.score >= 5 && merpexQuality(r) && !r.crash),
    backtestStrategy('quality_score6_no_night_filter', (r) => {
      if (r.score < 6 || r.crash) return false;
      if (r.ret24 != null && r.ret24 > 0.25) return false;
      if (r.ret24 != null && r.ret24 < -0.15) return false;
      if (r.ret24 != null && Math.abs(r.ret24) < 0.005) return false;
      if (r.spike != null && r.spike > 4) return false;
      if (r.vol24 < 1_000_000_000) return false;
      if (r.mtfSkip) return false;
      return true; // hours allowed
    }),
  ];

  // Crash guard: does it zero out all entries in recent window?
  const lastTime = Math.max(...rows.map((r) => r.time));
  const dayMs = 24 * 3600 * 1000;
  const recent14 = candidates.filter((r) => r.time >= lastTime - 14 * dayMs);
  const recent14Crash = recent14.filter((r) => r.crash);
  const recent14Allowed = recent14.filter((r) => !r.crash);

  // Relative-strength profile of crash-blocked candidates
  const crashCands = candidates.filter((r) => r.crash);
  const rsPos = crashCands.filter((r) => r.rs12 != null && r.rs12 > 0);
  const belowBB = crashCands.filter((r) => r.percentB != null && r.percentB <= 0);
  const lowBB = crashCands.filter((r) => r.percentB != null && r.percentB <= 0.25);

  return {
    meta: {
      pairs: Object.keys(prepared),
      barsPerPair: Object.fromEntries(Object.entries(prepared).map(([s, v]) => [s, v.candles.length])),
      universe: rows.length,
      candidatesScore6: candidates.length,
      candidatesScore5: score5.length,
      volumeIsQuote,
      fees: { buy: BUY_FEE, sell: SELL_FEE, sl: SL, tp: TP, holdHours: HOLD },
      windows: WINDOWS,
      generatedAt: new Date().toISOString(),
    },
    merpexLogNote: 'Semua siklus screener merpex keluar di crash guard (exit=btc_crash, candidatesMs=0). Tidak ada log reject volume/spread/score. Audit angka di bawah dari simulasi historis.',
    gates: Object.fromEntries(Object.entries(gates).map(([k, g]) => [k, {
      ...g,
      pctProfitTpsl: g.rejected ? g.rejectedProfitTpsl / g.rejected : null,
      pctProfitFwd4: g.rejected ? g.rejectedProfitFwd4 / g.rejected : null,
      pctProfitFwd24: g.rejected ? g.rejectedProfitFwd24 / g.rejected : null,
      avgMissedTpsl: g.rejected ? g.missedTpslSum / g.rejected : null,
      avgMissedFwd4: g.rejected ? g.missedFwd4Sum / g.rejected : null,
      avgMissedFwd24: g.rejected ? g.missedFwd24Sum / g.rejected : null,
    }])),
    crashGuard: {
      blockedScore6: crashCands.length,
      rsPositive: rsPos.length,
      percentB_le_0: belowBB.length,
      percentB_le_0_25: lowBB.length,
      recent14d_score6: recent14.length,
      recent14d_blocked: recent14Crash.length,
      recent14d_allowed: recent14Allowed.length,
      exceptions: Object.fromEntries(Object.entries(exceptionAllowed).map(([k, v]) => [k, summarizeException(v)])),
    },
    strategies,
  };
}

function printReport(report) {
  const pad = (s, n) => String(s).padStart(n);
  console.log('\n=== GERBANG (kandidat score>=6, gerbang independen) ===');
  console.log(
    pad('gerbang', 32),
    pad('tolak', 7),
    pad('TP/SL+', 8),
    pad('TP/SL-', 8),
    pad('avgTP/SL', 10),
    pad('fwd4+', 7),
    pad('avg4h', 9),
    pad('fwd24+', 8),
    pad('avg24h', 9),
  );
  for (const [k, g] of Object.entries(report.gates)) {
    console.log(
      String(k).padEnd(32),
      pad(g.rejected, 7),
      pad(g.rejectedProfitTpsl, 8),
      pad(g.rejectedLossTpsl, 8),
      pad(fmtPct(g.avgMissedTpsl), 10),
      pad(g.rejectedProfitFwd4, 7),
      pad(fmtPct(g.avgMissedFwd4), 9),
      pad(g.rejectedProfitFwd24, 8),
      pad(fmtPct(g.avgMissedFwd24), 9),
    );
  }
  console.log('\n=== CRASH GUARD ===');
  console.log(JSON.stringify(report.crashGuard, null, 2));
  console.log('\n=== STRATEGI (non-overlap, fee+slip, SL-4/TP15/hold24) ===');
  for (const s of report.strategies) {
    console.log(
      String(s.name).padEnd(46),
      `n=${pad(s.n, 4)}`,
      `WR=${fmtPct(s.wr)}`,
      `exp=${fmtPct(s.exp)}`,
      `PF=${s.pf == null ? 'n/a' : (s.pf === Infinity ? '∞' : s.pf.toFixed(2))}`,
      `sum=${fmtPct(s.sum)}`,
      `se=${fmtPct(s.se)}`,
    );
  }
}

async function main() {
  const skipFetch = process.argv.includes('--skip-fetch');
  console.log(`fetching OHLCV (${WINDOWS} windows × ${PAIRS.length} pairs)...`);
  const { byPair } = await loadAll(skipFetch);
  for (const [s, c] of Object.entries(byPair)) {
    console.log(`merged ${s}: ${c.length} bars`);
  }
  const report = run(byPair);
  ensureDir(path.dirname(REPORT_PATH));
  // Don't dump raw bars into the report (huge). Strategies/gates only.
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  printReport(report);
  console.log(`\nreport: ${REPORT_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
