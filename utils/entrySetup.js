/**
 * Setup entry ala bacaan operator (Meridian indikator-chart + gaya Eggi).
 *
 * Stochastic RSI 14/14/3/3, %B, rezim pair (trend vs sideways), filter anti-pump,
 * dan aturan entry per rezim. Semua fungsi murni — aman untuk unit tes dan backtest.
 *
 * Parameter StochRSI/BB/MACD mengikuti chart operator di Meridian (indicators.js):
 * RSI Wilder 14, StochRSI 14/14/3/3, BB 20/2 (stddev populasi).
 * Nilai kurang data → null, bukan 0.
 */
'use strict';

const { RATES } = require('./fees');

function smaAt(a, i, n) {
  if (i + 1 < n) return null;
  let s = 0;
  for (let k = i - n + 1; k <= i; k++) {
    if (!Number.isFinite(a[k])) return null;
    s += a[k];
  }
  return s / n;
}

/** RSI Wilder (RMA), sama dengan Meridian / TradingView. */
function rsiWilder(closes, n = 14) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= n || !(n > 0)) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d; else loss -= d;
  }
  let ag = gain / n, al = loss / n;
  out[n] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const g = d > 0 ? d : 0, l = d < 0 ? -d : 0;
    ag = (ag * (n - 1) + g) / n;
    al = (al * (n - 1) + l) / n;
    out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }
  return out;
}

/**
 * Stochastic RSI 14/14/3/3 — stokastik dari deret RSI, bukan dari harga.
 * Meniru rumus Meridian indicators.js (konvensi TradingView).
 */
function stochRsi(closes, rsiLen = 14, stochLen = 14, kSmooth = 3, dSmooth = 3) {
  const r = rsiWilder(closes, rsiLen);
  const raw = new Array(closes.length).fill(null);
  for (let i = 0; i < closes.length; i++) {
    if (r[i] == null) continue;
    let hi = -Infinity, lo = Infinity, cukup = true;
    for (let k = i - stochLen + 1; k <= i; k++) {
      if (k < 0 || r[k] == null) { cukup = false; break; }
      if (r[k] > hi) hi = r[k];
      if (r[k] < lo) lo = r[k];
    }
    if (!cukup) continue;
    raw[i] = hi === lo ? null : ((r[i] - lo) / (hi - lo)) * 100;
  }
  const k = raw.map((_, i) => smaAt(raw, i, kSmooth));
  const d = k.map((_, i) => smaAt(k, i, dSmooth));
  return { k, d, rsi: r };
}

function bollinger(closes, n = 20, mult = 2) {
  const middle = new Array(closes.length).fill(null);
  const upper = new Array(closes.length).fill(null);
  const lower = new Array(closes.length).fill(null);
  for (let i = 0; i < closes.length; i++) {
    const m = smaAt(closes, i, n);
    if (m == null) continue;
    let v = 0;
    for (let k = i - n + 1; k <= i; k++) v += (closes[k] - m) ** 2;
    const sd = Math.sqrt(v / n); // populasi, seperti Meridian/TradingView
    middle[i] = m;
    upper[i] = m + mult * sd;
    lower[i] = m - mult * sd;
  }
  return { middle, upper, lower };
}

function percentB(close, lower, upper) {
  if (![close, lower, upper].every(Number.isFinite)) return null;
  const range = upper - lower;
  if (!(range > 0)) return null;
  return (close - lower) / range;
}

function classifyMaSignal(close, ma20, ma50) {
  if (![close, ma20, ma50].every(Number.isFinite)) return null;
  if (close > ma20 && ma20 > ma50) return 'bullish';
  if (close < ma20 && ma20 < ma50) return 'bearish';
  return 'mixed';
}

/**
 * Rezim PAIR (bukan rezim BTC 1D).
 * SIDEWAYS: ADX < 20, atau lebar BB di bawah median lookback (range).
 * TREND_UP / TREND_DOWN: MA terarah + (ADX>=20 atau MACD selaras).
 */
function classifyPairRegime({ adx, maSignal, macdHist, bbWidth, bbWidthMedian } = {}) {
  const widthSqueeze = Number.isFinite(bbWidth) && Number.isFinite(bbWidthMedian)
    && bbWidthMedian > 0 && bbWidth < bbWidthMedian;
  const rangingAdx = Number.isFinite(adx) && adx < 20;

  if (maSignal === 'bullish' && ((Number.isFinite(adx) && adx >= 20) || (Number.isFinite(macdHist) && macdHist > 0))) {
    if (rangingAdx && widthSqueeze) return 'SIDEWAYS';
    return 'TREND_UP';
  }
  if (maSignal === 'bearish' && ((Number.isFinite(adx) && adx >= 20) || (Number.isFinite(macdHist) && macdHist < 0))) {
    if (rangingAdx && widthSqueeze) return 'SIDEWAYS';
    return 'TREND_DOWN';
  }
  if (rangingAdx || widthSqueeze || maSignal === 'mixed' || maSignal == null) return 'SIDEWAYS';
  return 'UNKNOWN';
}

function defaultEntrySetupConfig() {
  return {
    entrySetupEnabled: false,
    stochRsiEnabled: false,
    pairRegimeEnabled: false,
    bbPercentBEnabled: false,
    antiPumpFilterEnabled: false,
    regimeEntryRulesEnabled: false,
    mtfConfirmEnabled: false,
    crashGuardRelStrengthEnabled: false,

    stochRsiOversold: 25,
    stochRsiOverbought: 75,
    antiPumpLookbackBars: 6,      // 6 jam di TF 1H
    antiPumpMaxReturn: 0.08,      // +8% dalam lookback
    antiPumpMaxPercentB: 0.85,
    sidewaysPercentBMin: 0.10,
    sidewaysPercentBMax: 0.55,
    trendPullbackPercentBMax: 0.50,
    crashGuardRsi: 38,
    crashGuardRsBars: 12,         // relative strength vs BTC, 12 jam
    crashGuardRsMin: 0.01,        // alt outperform BTC >= 1%
    crashGuardMaxPercentB: 0.25,  // mean reversion dekat/bawah pita bawah
  };
}

function mergeCfg(cfg) {
  return { ...defaultEntrySetupConfig(), ...(cfg || {}) };
}

function isCrashGuardActive(btc, cfg) {
  const c = mergeCfg(cfg);
  if (!btc) return false;
  return btc.maSignal === 'bearish' && btc.rsi != null && btc.rsi < c.crashGuardRsi;
}

/** Bear regime screening.js: MA20 < MA50 dan MA50 masih menurun. */
function isBearRegimeActive(btc) {
  if (!btc) return false;
  return Number.isFinite(btc.ma20) && Number.isFinite(btc.ma50) && Number.isFinite(btc.ma50prev)
    && btc.ma20 < btc.ma50 && btc.ma50 < btc.ma50prev;
}

/**
 * Pengecualian crash guard: pair relatif kuat vs BTC + mean reversion (%B rendah).
 * Hanya relevan jika crashGuardRelStrengthEnabled.
 */
function crashGuardException(alt, btc, cfg) {
  const c = mergeCfg(cfg);
  if (!c.crashGuardRelStrengthEnabled) return { allow: false, reason: 'exception_off' };
  if (!isCrashGuardActive(btc, c)) return { allow: true, reason: 'guard_inactive' };
  const altRet = Number.isFinite(alt?.ret12) ? alt.ret12 : alt?.retLookback;
  const btcRet = Number.isFinite(btc?.ret12) ? btc.ret12 : btc?.retLookback;
  const rs = Number.isFinite(altRet) && Number.isFinite(btcRet)
    ? altRet - btcRet
    : null;
  const pb = alt?.percentB;
  const stochOk = !c.stochRsiEnabled || (alt?.stochK != null && alt.stochK <= c.stochRsiOversold);
  const rsOk = rs != null && rs >= c.crashGuardRsMin;
  const mrOk = pb != null && pb <= c.crashGuardMaxPercentB;
  if (rsOk && mrOk && stochOk) {
    return { allow: true, reason: `rs=${(rs * 100).toFixed(2)}% pctB=${pb.toFixed(2)}`, rs, percentB: pb };
  }
  return { allow: false, reason: 'no_exception', rs, percentB: pb };
}

function antiPumpBlocked(bar, cfg) {
  const c = mergeCfg(cfg);
  const reasons = [];
  if (Number.isFinite(bar.retLookback) && bar.retLookback > c.antiPumpMaxReturn) {
    reasons.push(`pump +${(bar.retLookback * 100).toFixed(1)}%/${c.antiPumpLookbackBars}bar`);
  }
  if (Number.isFinite(bar.percentB) && bar.percentB > c.antiPumpMaxPercentB) {
    reasons.push(`pctB ${bar.percentB.toFixed(2)} > ${c.antiPumpMaxPercentB}`);
  }
  return { blocked: reasons.length > 0, reasons };
}

/**
 * Evaluasi setup entry pada satu bar (setelah indikator dihitung).
 * Komponen yang disabled dilewati (tidak memblokir).
 */
function evaluateEntrySetup(bar, cfg, { btc = null, mtf = null } = {}) {
  const c = mergeCfg(cfg);
  const reasons = [];
  const blockedBy = [];
  const metrics = {
    regime: bar.regime || null,
    percentB: bar.percentB ?? null,
    stochK: bar.stochK ?? null,
    stochD: bar.stochD ?? null,
    rsi: bar.rsi ?? null,
    retLookback: bar.retLookback ?? null,
    maSignal: bar.maSignal ?? null,
  };

  if (!c.entrySetupEnabled) {
    return { ok: true, skipped: true, reasons: ['entry_setup_off'], blockedBy, regime: metrics.regime, metrics };
  }

  if (c.antiPumpFilterEnabled) {
    const pump = antiPumpBlocked(bar, c);
    if (pump.blocked) {
      blockedBy.push('anti_pump');
      reasons.push(...pump.reasons);
    }
  }

  const regime = c.pairRegimeEnabled ? (bar.regime || 'UNKNOWN') : null;

  if (c.regimeEntryRulesEnabled && regime) {
    if (regime === 'TREND_DOWN') {
      blockedBy.push('regime_down');
      reasons.push('TREND_DOWN: long spot dilewati');
    } else if (regime === 'SIDEWAYS') {
      if (c.bbPercentBEnabled) {
        const pb = bar.percentB;
        if (pb == null || pb < c.sidewaysPercentBMin || pb > c.sidewaysPercentBMax) {
          blockedBy.push('sideways_bb');
          reasons.push(`SIDEWAYS butuh %B ${c.sidewaysPercentBMin}-${c.sidewaysPercentBMax}, dapat ${pb == null ? 'n/a' : pb.toFixed(2)}`);
        }
      }
      if (c.stochRsiEnabled) {
        const k = bar.stochK, d = bar.stochD, rsi = bar.rsi;
        const stochOk = k != null && (k <= c.stochRsiOversold || (d != null && k >= d && k < 50));
        const rsiOk = rsi == null || rsi < 60;
        if (!stochOk || !rsiOk) {
          blockedBy.push('sideways_stoch');
          reasons.push(`SIDEWAYS stoch/RSI belum konfirm (K=${k ?? 'n/a'} RSI=${rsi ?? 'n/a'})`);
        }
      }
    } else if (regime === 'TREND_UP') {
      if (c.bbPercentBEnabled) {
        const pb = bar.percentB;
        const nearMa = Number.isFinite(bar.close) && Number.isFinite(bar.ma20)
          && bar.close <= bar.ma20 * 1.01;
        if (pb == null || (pb > c.trendPullbackPercentBMax && !nearMa)) {
          blockedBy.push('trend_pullback');
          reasons.push(`TREND_UP butuh pullback %B<=${c.trendPullbackPercentBMax} atau dekat MA20`);
        }
      }
      if (c.stochRsiEnabled && bar.stochK != null && bar.stochK >= c.stochRsiOverbought) {
        blockedBy.push('trend_stoch_ob');
        reasons.push(`TREND_UP StochRSI overbought K=${bar.stochK.toFixed(1)}`);
      }
    }
  } else {
    // Tanpa aturan rezim: StochRSI/BB bisa jadi filter generik jika aktif
    if (c.stochRsiEnabled && !c.regimeEntryRulesEnabled) {
      const k = bar.stochK;
      if (k != null && k >= c.stochRsiOverbought) {
        blockedBy.push('stoch_overbought');
        reasons.push(`StochRSI overbought K=${k.toFixed(1)}`);
      }
    }
    if (c.bbPercentBEnabled && !c.regimeEntryRulesEnabled) {
      const pb = bar.percentB;
      if (pb != null && pb > 0.85) {
        blockedBy.push('bb_upper');
        reasons.push(`%B ${pb.toFixed(2)} dekat pita atas`);
      }
    }
  }

  if (c.mtfConfirmEnabled && mtf) {
    if (mtf.bias4h === 'bearish' && mtf.bias1d === 'bearish') {
      blockedBy.push('mtf');
      reasons.push(`MTF 1D+4H bearish`);
    }
  }

  const ok = blockedBy.length === 0;
  if (ok) {
    reasons.push(`setup ok regime=${regime || 'n/a'} %B=${metrics.percentB != null ? metrics.percentB.toFixed(2) : 'n/a'} K=${metrics.stochK != null ? metrics.stochK.toFixed(1) : 'n/a'}`);
  }
  return { ok, skipped: false, reasons, blockedBy, regime, metrics };
}

/**
 * Skor rule engine 1H (+4H opsional) — cermin calcEntryScore di agent.js,
 * plus poin %B / StochRSI jika data ada (tidak mengubah skala max 15 jika bonus 0).
 */
function calcEntryScoreFromBar(b, b4h) {
  if (!b) return { total: 0, max: 15, breakdown: ['1H N/A'] };
  let total = 0;
  const breakdown = [];
  if (b.rsi != null) {
    if (b.rsi < 35) { total += 2; breakdown.push(`RSI ${b.rsi.toFixed(1)}<35 +2`); }
    else if (b.rsi < 45) { total += 1; breakdown.push(`RSI ${b.rsi.toFixed(1)}<45 +1`); }
  }
  if (b.maSignal === 'bullish') { total += 2; breakdown.push('MA1H bullish +2'); }
  if (b.macdHist != null && b.macdHist > 0) { total += 1; breakdown.push('MACD1H +1'); }
  if ((b.volRatio ?? 0) > 1.5) { total += 1; breakdown.push('Vol +1'); }
  if (b.aboveVwap) { total += 1; breakdown.push('VWAP+ +1'); }
  if (b.adx != null) {
    if (b.adx >= 25 && b.pdi > b.mdi) { total += 2; breakdown.push(`ADX uptrend +2`); }
    else if (b.adx >= 20) { total += 1; breakdown.push('ADX weak +1'); }
  }
  if (b.percentB != null && b.percentB < 0.2) { total += 1; breakdown.push('BB lower +1'); }
  if (b4h) {
    if (b4h.maSignal === 'bullish') { total += 2; breakdown.push('MA4H bullish +2'); }
    if (b4h.rsi != null && b4h.rsi >= 35 && b4h.rsi < 60) { total += 2; breakdown.push('RSI4H zona +2'); }
    else if (b4h.rsi != null && b4h.rsi < 35) { total += 1; breakdown.push('RSI4H OS +1'); }
    if (b4h.macdHist != null && b4h.macdHist > 0) { total += 2; breakdown.push('MACD4H +2'); }
  }
  return { total, max: 15, breakdown };
}

function ema(values, n) {
  const out = new Array(values.length).fill(null);
  if (!(n > 0) || values.length < n) return out;
  const k = 2 / (n + 1);
  let prev = smaAt(values, n - 1, n);
  if (prev == null) return out;
  out[n - 1] = prev;
  for (let i = n; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) { out[i] = null; continue; }
    prev = v * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

function macdSeries(closes, cepat = 12, lambat = 26, sinyal = 9) {
  const eCepat = ema(closes, cepat);
  const eLambat = ema(closes, lambat);
  const line = closes.map((_, i) =>
    (eCepat[i] == null || eLambat[i] == null) ? null : eCepat[i] - eLambat[i]);
  const mulai = line.findIndex((v) => v != null);
  const sig = new Array(closes.length).fill(null);
  if (mulai >= 0) {
    const potong = line.slice(mulai);
    const s = ema(potong, sinyal);
    for (let i = 0; i < s.length; i++) sig[mulai + i] = s[i];
  }
  const hist = line.map((v, i) => (v == null || sig[i] == null) ? null : v - sig[i]);
  return { line, signal: sig, hist };
}

/** ATR(14) sederhana untuk rezim / info. */
function atrSeries(candles, n = 14) {
  const tr = new Array(candles.length).fill(null);
  for (let i = 1; i < candles.length; i++) {
    const h = candles[i].high, l = candles[i].low, pc = candles[i - 1].close;
    if (![h, l, pc].every(Number.isFinite)) continue;
    tr[i] = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
  }
  const out = new Array(candles.length).fill(null);
  let s = 0, cnt = 0;
  for (let i = 1; i < candles.length; i++) {
    if (tr[i] == null) continue;
    if (cnt < n) {
      s += tr[i];
      cnt++;
      if (cnt === n) out[i] = s / n;
    } else if (out[i - 1] != null) {
      out[i] = (out[i - 1] * (n - 1) + tr[i]) / n;
    }
  }
  return out;
}


/** ADX(14) Wilder — cukup untuk skor entry (poin ADX) dan rezim. */
function adxSeries(candles, n = 14) {
  const len = candles.length;
  const adx = new Array(len).fill(null);
  const pdi = new Array(len).fill(null);
  const mdi = new Array(len).fill(null);
  if (len < n + 1) return { adx, pdi, mdi };
  const tr = new Array(len).fill(null);
  const pdm = new Array(len).fill(null);
  const mdm = new Array(len).fill(null);
  for (let i = 1; i < len; i++) {
    const h = candles[i].high, l = candles[i].low;
    const ph = candles[i - 1].high, pl = candles[i - 1].low, pc = candles[i - 1].close;
    if (![h, l, ph, pl, pc].every(Number.isFinite)) continue;
    tr[i] = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    const up = h - ph, down = pl - l;
    pdm[i] = up > down && up > 0 ? up : 0;
    mdm[i] = down > up && down > 0 ? down : 0;
  }
  let str = 0, sp = 0, sm = 0, count = 0;
  const dx = new Array(len).fill(null);
  for (let i = 1; i < len; i++) {
    if (tr[i] == null) continue;
    if (count < n) {
      str += tr[i]; sp += pdm[i]; sm += mdm[i];
      count++;
      if (count < n) continue;
    } else {
      str = str - str / n + tr[i];
      sp = sp - sp / n + pdm[i];
      sm = sm - sm / n + mdm[i];
    }
    if (!(str > 0)) continue;
    const plus = 100 * sp / str;
    const minus = 100 * sm / str;
    pdi[i] = plus;
    mdi[i] = minus;
    const den = plus + minus;
    dx[i] = den > 0 ? 100 * Math.abs(plus - minus) / den : 0;
  }
  let sdx = 0, dc = 0;
  for (let i = 1; i < len; i++) {
    if (dx[i] == null) continue;
    if (dc < n) {
      sdx += dx[i];
      dc++;
      if (dc === n) adx[i] = sdx / n;
    } else if (adx[i - 1] != null && dx[i] != null) {
      adx[i] = (adx[i - 1] * (n - 1) + dx[i]) / n;
    }
  }
  return { adx, pdi, mdi };
}

/**
 * Deret fitur per candle (1H). lookback untuk anti-pump / RS.
 */
function computeBarFeatures(candles, { lookbackBars = 6, bbWidthLookback = 50 } = {}) {
  const closes = candles.map((c) => c.close);
  const vols = candles.map((c) => Number(c.volume) || 0);
  const sr = stochRsi(closes);
  const bb = bollinger(closes);
  const rsi = sr.rsi;
  const macd = macdSeries(closes);
  const ma20 = closes.map((_, i) => smaAt(closes, i, 20));
  const ma50 = closes.map((_, i) => smaAt(closes, i, 50));
  const volMa = vols.map((_, i) => smaAt(vols, i, 20));
  const adx = adxSeries(candles);
  const vwap24 = candles.map((_, i) => {
    const from = Math.max(0, i - 23);
    let pv = 0, vv = 0;
    for (let k = from; k <= i; k++) {
      const typ = (candles[k].high + candles[k].low + candles[k].close) / 3;
      const v = vols[k];
      if (!Number.isFinite(typ) || !(v >= 0)) continue;
      pv += typ * v;
      vv += v;
    }
    return vv > 0 ? pv / vv : null;
  });
  const widths = bb.middle.map((m, i) => (m > 0 && bb.upper[i] != null && bb.lower[i] != null)
    ? (bb.upper[i] - bb.lower[i]) / m : null);

  return candles.map((c, i) => {
    const pb = percentB(c.close, bb.lower[i], bb.upper[i]);
    const maSig = classifyMaSignal(c.close, ma20[i], ma50[i]);
    const retN = (n) => (i >= n && closes[i - n] > 0) ? (closes[i] - closes[i - n]) / closes[i - n] : null;
    const retLookback = retN(lookbackBars);
    const ret6 = retN(6);
    const ret12 = retN(12);
    const ret24 = retN(24);
    const wMed = (() => {
      const slice = [];
      for (let k = Math.max(0, i - bbWidthLookback + 1); k <= i; k++) {
        if (widths[k] != null) slice.push(widths[k]);
      }
      if (!slice.length) return null;
      slice.sort((a, b) => a - b);
      return slice[Math.floor(slice.length / 2)];
    })();
    const regime = classifyPairRegime({
      adx: adx.adx[i],
      maSignal: maSig,
      macdHist: macd.hist[i],
      bbWidth: widths[i],
      bbWidthMedian: wMed,
    });
    return {
      time: c.time,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: vols[i],
      rsi: rsi[i],
      stochK: sr.k[i],
      stochD: sr.d[i],
      ma20: ma20[i],
      ma50: ma50[i],
      ma50prev: i > 0 ? ma50[i - 1] : null,
      maSignal: maSig,
      bbUpper: bb.upper[i],
      bbMiddle: bb.middle[i],
      bbLower: bb.lower[i],
      bbWidth: widths[i],
      percentB: pb,
      macdHist: macd.hist[i],
      volRatio: volMa[i] > 0 ? vols[i] / volMa[i] : null,
      vwap: vwap24[i],
      aboveVwap: vwap24[i] != null ? c.close >= vwap24[i] : null,
      adx: adx.adx[i],
      pdi: adx.pdi[i],
      mdi: adx.mdi[i],
      retLookback,
      ret6,
      ret12,
      ret24,
      regime,
    };
  });
}

/** PnL fee-adjusted + slippage, long only. amountIDR=1 (return = fraction). */
function feeAdjustedReturn(entryPrice, exitPrice, { buyFee, sellFee, slip = 0 } = {}) {
  const buy = buyFee ?? RATES.buy.maker;
  const sell = sellFee ?? RATES.sell.maker;
  if (!Number.isFinite(entryPrice) || entryPrice <= 0 || !Number.isFinite(exitPrice) || exitPrice <= 0) {
    return 0;
  }
  const fillIn = entryPrice * (1 + (slip || 0));
  const fillOut = exitPrice * (1 - (slip || 0));
  // Fee beli dipotong dari koin (konvensi Apex): cash keluar = fillIn
  const amountIDR = fillIn;
  const amountCoin = (amountIDR / fillIn) * (1 - buy);
  const netProceeds = fillOut * amountCoin * (1 - sell);
  return (netProceeds - amountIDR) / amountIDR;
}

/**
 * Simulasi TP/SL intra-candle (SL menang jika keduanya kena), entry di open bar berikutnya.
 * Mengembalikan { exitPrice, reason, hold, pnl }.
 */
function simulateExit(candles, entryIndex, { sl = -0.04, tp = 0.15, holdBars = 24, slip = 0.001, buyFee, sellFee } = {}) {
  if (entryIndex >= candles.length) return null;
  const entry = candles[entryIndex].open;
  if (!(entry > 0)) return null;
  const last = Math.min(candles.length - 1, entryIndex + holdBars);
  for (let j = entryIndex; j <= last; j++) {
    const c = candles[j];
    const pnlLow = (c.low - entry) / entry;
    const pnlHigh = (c.high - entry) / entry;
    if (pnlLow <= sl) {
      const exitPrice = entry * (1 + sl);
      return {
        exitPrice, reason: 'SL', hold: j - entryIndex + 1,
        pnl: feeAdjustedReturn(entry, exitPrice, { buyFee, sellFee, slip }),
      };
    }
    if (pnlHigh >= tp) {
      const exitPrice = entry * (1 + tp);
      return {
        exitPrice, reason: 'TP', hold: j - entryIndex + 1,
        pnl: feeAdjustedReturn(entry, exitPrice, { buyFee, sellFee, slip }),
      };
    }
  }
  const c = candles[last];
  return {
    exitPrice: c.close, reason: 'HOLD', hold: last - entryIndex + 1,
    pnl: feeAdjustedReturn(entry, c.close, { buyFee, sellFee, slip }),
  };
}

function hourWIB(tsMs) {
  return new Date(tsMs + 7 * 3600 * 1000).getUTCHours();
}

module.exports = {
  smaAt,
  rsiWilder,
  stochRsi,
  bollinger,
  percentB,
  classifyMaSignal,
  classifyPairRegime,
  defaultEntrySetupConfig,
  mergeCfg,
  isCrashGuardActive,
  isBearRegimeActive,
  crashGuardException,
  antiPumpBlocked,
  evaluateEntrySetup,
  calcEntryScoreFromBar,
  computeBarFeatures,
  feeAdjustedReturn,
  simulateExit,
  hourWIB,
  RATES,
};
