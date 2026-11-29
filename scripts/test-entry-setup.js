/**
 * Tes murni setup entry (StochRSI Meridian, rezim, anti-pump, fee, TP/SL).
 * Tanpa jaringan.
 */
'use strict';

const {
  rsiWilder,
  stochRsi,
  bollinger,
  percentB,
  classifyPairRegime,
  antiPumpBlocked,
  evaluateEntrySetup,
  isCrashGuardActive,
  crashGuardException,
  feeAdjustedReturn,
  simulateExit,
  calcEntryScoreFromBar,
  computeBarFeatures,
  hourWIB,
  RATES,
} = require('../utils/entrySetup');

module.exports = function register(test, assert) {
  test('config: flag setup entry ada dan default mati', () => {
    const { getDefaults } = require('../config');
    const d = getDefaults();
    assert(d.entrySetupEnabled === false);
    assert(d.stochRsiEnabled === false);
    assert(d.crashGuardRelStrengthEnabled === false);
    assert(d.antiPumpFilterEnabled === false);
    assert(d.regimeEntryRulesEnabled === false);
    assert(d.crashGuardRsi === 38);
    assert(d.stochRsiOversold === 25);
  });

  test('RSI Wilder: deret datar → 100 setelah warmup, null di awal', () => {
    const closes = [];
    for (let i = 0; i < 30; i++) closes.push(100);
    // after a flat series, first change needed... actually all diffs 0 → loss=0 → RSI 100
    const r = rsiWilder(closes, 14);
    assert(r[13] === null, 'index 13 (sebelum period) harus null');
    assert(r[14] === 100, `RSI datar harus 100, dapat ${r[14]}`);
    assert(r[29] === 100);
  });

  test('RSI Wilder: penurunan murni → mendekati 0', () => {
    const closes = [];
    for (let i = 0; i < 40; i++) closes.push(100 - i);
    const r = rsiWilder(closes, 14);
    assert(r[14] != null && r[14] < 10, `RSI turun harus rendah, dapat ${r[14]}`);
  });

  test('StochRSI: jendela RSI datar → raw null, bukan 0 (konvensi Meridian)', () => {
    const closes = new Array(50).fill(100);
    const { k, d, rsi } = stochRsi(closes);
    // RSI becomes 100 and stays 100 → hi===lo → raw null → K/D null
    const tailK = k.slice(-5);
    const tailD = d.slice(-5);
    assert(tailK.every((v) => v == null), `K harus null saat RSI datar, dapat ${tailK}`);
    assert(tailD.every((v) => v == null), `D harus null saat RSI datar, dapat ${tailD}`);
    assert(rsi[20] === 100);
  });

  test('StochRSI 14/14/3/3: setelah tren turun lalu naik, K dan D terisi 0–100', () => {
    const closes = [];
    for (let i = 0; i < 40; i++) closes.push(100 - i);       // down
    for (let i = 0; i < 20; i++) closes.push(60 + i * 0.8);  // bounce
    const { k, d } = stochRsi(closes);
    const lastK = k[k.length - 1];
    const lastD = d[d.length - 1];
    assert(lastK != null && lastK >= 0 && lastK <= 100, `K di 0–100, dapat ${lastK}`);
    assert(lastD != null && lastD >= 0 && lastD <= 100, `D di 0–100, dapat ${lastD}`);
  });

  test('BB populasi + percentB: harga di mid → ~0.5, di lower → 0', () => {
    const closes = [];
    for (let i = 0; i < 30; i++) closes.push(100 + ((i % 2) ? 2 : -2));
    const bb = bollinger(closes, 20, 2);
    const i = 29;
    const midB = percentB(bb.middle[i], bb.lower[i], bb.upper[i]);
    assert(midB != null && Math.abs(midB - 0.5) < 1e-9, `%B mid harus 0.5, dapat ${midB}`);
    const loB = percentB(bb.lower[i], bb.lower[i], bb.upper[i]);
    assert(loB === 0, `%B di lower harus 0, dapat ${loB}`);
    assert(percentB(10, 10, 10) === null, 'range 0 → null');
  });

  test('classifyPairRegime: MA bull + MACD+ + ADX kuat → TREND_UP', () => {
    assert(classifyPairRegime({ adx: 28, maSignal: 'bullish', macdHist: 1, bbWidth: 0.1, bbWidthMedian: 0.08 }) === 'TREND_UP');
    assert(classifyPairRegime({ adx: 28, maSignal: 'bearish', macdHist: -1, bbWidth: 0.1, bbWidthMedian: 0.08 }) === 'TREND_DOWN');
    assert(classifyPairRegime({ adx: 12, maSignal: 'mixed', macdHist: 0, bbWidth: 0.04, bbWidthMedian: 0.08 }) === 'SIDEWAYS');
  });

  test('antiPump memblokir lonjakan lookback dan %B tinggi', () => {
    const a = antiPumpBlocked({ retLookback: 0.12, percentB: 0.5 }, { antiPumpMaxReturn: 0.08, antiPumpMaxPercentB: 0.85 });
    assert(a.blocked && a.reasons.some((r) => r.includes('pump')));
    const b = antiPumpBlocked({ retLookback: 0.01, percentB: 0.95 }, {});
    assert(b.blocked && b.reasons.some((r) => r.includes('pctB')));
    const c = antiPumpBlocked({ retLookback: 0.01, percentB: 0.4 }, {});
    assert(!c.blocked);
  });

  test('evaluateEntrySetup: disabled → ok/skipped, tidak memblokir', () => {
    const ev = evaluateEntrySetup({ regime: 'TREND_DOWN', percentB: 0.99, stochK: 90, retLookback: 0.2 }, { entrySetupEnabled: false });
    assert(ev.ok && ev.skipped);
  });

  test('evaluateEntrySetup: rezim SIDEWAYS butuh %B di zona mid/bawah + stoch', () => {
    const cfg = {
      entrySetupEnabled: true,
      stochRsiEnabled: true,
      pairRegimeEnabled: true,
      bbPercentBEnabled: true,
      antiPumpFilterEnabled: false,
      regimeEntryRulesEnabled: true,
    };
    const bad = evaluateEntrySetup({ regime: 'SIDEWAYS', percentB: 0.9, stochK: 80, stochD: 70, rsi: 65 }, cfg);
    assert(!bad.ok && bad.blockedBy.includes('sideways_bb'));
    const good = evaluateEntrySetup({ regime: 'SIDEWAYS', percentB: 0.3, stochK: 20, stochD: 18, rsi: 35 }, cfg);
    assert(good.ok, `harusnya lolos, blocked=${good.blockedBy} ${good.reasons}`);
  });

  test('evaluateEntrySetup: TREND_DOWN diblokir aturan rezim', () => {
    const ev = evaluateEntrySetup({ regime: 'TREND_DOWN', percentB: 0.2, stochK: 10 }, {
      entrySetupEnabled: true, pairRegimeEnabled: true, regimeEntryRulesEnabled: true,
    });
    assert(!ev.ok && ev.blockedBy.includes('regime_down'));
  });

  test('crash guard aktif hanya jika MA bearish dan RSI < 38', () => {
    assert(isCrashGuardActive({ maSignal: 'bearish', rsi: 30 }) === true);
    assert(isCrashGuardActive({ maSignal: 'bearish', rsi: 40 }) === false);
    assert(isCrashGuardActive({ maSignal: 'bullish', rsi: 20 }) === false);
    assert(isCrashGuardActive(null) === false);
  });

  test('crashGuardException: off → tidak mengizinkan saat guard aktif', () => {
    const ex = crashGuardException(
      { ret12: 0.05, percentB: 0.1, stochK: 10 },
      { maSignal: 'bearish', rsi: 30, ret12: -0.04 },
      { crashGuardRelStrengthEnabled: false },
    );
    assert(ex.allow === false && ex.reason === 'exception_off');
  });

  test('crashGuardException: RS + mean reversion mengizinkan', () => {
    const ex = crashGuardException(
      { ret12: 0.03, percentB: 0.15, stochK: 20 },
      { maSignal: 'bearish', rsi: 30, ret12: -0.02 },
      { crashGuardRelStrengthEnabled: true, stochRsiEnabled: true },
    );
    assert(ex.allow === true, `allow harus true, dapat ${JSON.stringify(ex)}`);
    assert(ex.rs > 0);
  });

  test('feeAdjustedReturn: flat price → kerugian sekitar fee beli+jual (maker)', () => {
    const r = feeAdjustedReturn(100, 100, { buyFee: RATES.buy.maker, sellFee: RATES.sell.maker, slip: 0 });
    const expected = (1 - RATES.buy.maker) * (1 - RATES.sell.maker) - 1;
    assert(Math.abs(r - expected) < 1e-12, `dapat ${r}, expect ${expected}`);
    assert(r < 0, 'flat harus negatif setelah fee');
  });

  test('simulateExit: SL intra-candle didahulukan jika TP dan SL kena di bar yang sama', () => {
    const candles = [
      { time: 1, open: 100, high: 100, low: 100, close: 100 },
      // entry at open 100; same bar hits both -5% and +20%
      { time: 2, open: 100, high: 120, low: 94, close: 110 },
    ];
    const r = simulateExit(candles, 1, { sl: -0.04, tp: 0.15, holdBars: 24, slip: 0, buyFee: 0, sellFee: 0 });
    assert(r.reason === 'SL', `harus SL dulu, dapat ${r.reason}`);
    assert(Math.abs(r.pnl - (-0.04)) < 1e-9, `pnl SL tanpa fee = -4%, dapat ${r.pnl}`);
  });

  test('simulateExit: TP jika high tembus, HOLD di close jika tidak kena', () => {
    const candles = [
      { time: 1, open: 100, high: 100, low: 100, close: 100 },
      { time: 2, open: 100, high: 101, low: 99, close: 100.5 },
      { time: 3, open: 100.5, high: 116, low: 100, close: 115 },
    ];
    const r = simulateExit(candles, 1, { sl: -0.04, tp: 0.15, holdBars: 24, slip: 0, buyFee: 0, sellFee: 0 });
    assert(r.reason === 'TP', `dapat ${r.reason}`);
    assert(Math.abs(r.pnl - 0.15) < 1e-9);
  });

  test('calcEntryScoreFromBar: RSI oversold + MA bull memberi poin', () => {
    const s = calcEntryScoreFromBar({
      rsi: 32, maSignal: 'bullish', macdHist: 1, volRatio: 2, adx: 30, pdi: 25, mdi: 10,
      percentB: 0.1, aboveVwap: true, close: 100,
    }, { maSignal: 'bullish', rsi: 50, macdHist: 1 });
    assert(s.total >= 10, `skor tinggi diharapkan, dapat ${s.total} ${s.breakdown}`);
    assert(s.max === 15);
  });

  test('computeBarFeatures: panjang selaras, warmup null, %B/stoch terisi di ekor', () => {
    const candles = [];
    let px = 100;
    for (let i = 0; i < 120; i++) {
      px = px * (1 + (i % 7 === 0 ? 0.01 : -0.004));
      candles.push({ time: i * 3600000, open: px, high: px * 1.01, low: px * 0.99, close: px, volume: 10 });
    }
    const feat = computeBarFeatures(candles);
    assert(feat.length === 120);
    assert(feat[0].rsi == null && feat[0].ma50 == null);
    const last = feat[119];
    assert(last.rsi != null && last.percentB != null, 'ekor harus punya RSI/%B');
    assert(last.stochK != null, 'ekor harus punya StochRSI K');
    assert(['TREND_UP', 'TREND_DOWN', 'SIDEWAYS', 'UNKNOWN'].includes(last.regime));
  });

  test('hourWIB: UTC 17:00 → 00:00 WIB', () => {
    // 2026-11-29 17:00 UTC = 30 Nov 00:00 WIB
    const ts = Date.UTC(2026, 10, 29, 17, 0, 0);
    assert(hourWIB(ts) === 0, `dapat jam ${hourWIB(ts)}`);
    const ts2 = Date.UTC(2026, 10, 29, 18, 0, 0); // 01:00 WIB
    assert(hourWIB(ts2) === 1, `dapat jam ${hourWIB(ts2)}`);
  });
};
