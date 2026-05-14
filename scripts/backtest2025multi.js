/**
 * Multi-pair backtest BTC/IDR + top altcoin 2025 — KONSERVATIF
 * Parameter lebih ketat: SL -5%, max hold 24j, breakeven aktif,
 * RSI entry lebih selektif (40–58), cooldown lebih panjang.
 */

'use strict';
const axios = require('axios');

// Tahun bisa diset via argumen: node backtest2025multi.js 2023
const YEAR = parseInt(process.argv[2]) || 2025;
const YEAR_RANGES = {
  2021: { start: 1609459200, end: 1640995199 },
  2022: { start: 1640995200, end: 1672531199 },
  2023: { start: 1672531200, end: 1704067199 },
  2024: { start: 1704067200, end: 1735603199 },
  2025: { start: 1735689600, end: 1767225599 },
};
if (!YEAR_RANGES[YEAR]) { console.error(`Tahun tidak didukung: ${YEAR}. Pilihan: 2021–2025`); process.exit(1); }
const START_2025 = YEAR_RANGES[YEAR].start;
const END_2025   = YEAR_RANGES[YEAR].end;

const PAIRS = [
  { pair: 'BTC/IDR',  symbol: 'BTCIDR'  },
  { pair: 'ETH/IDR',  symbol: 'ETHIDR'  },
  { pair: 'BNB/IDR',  symbol: 'BNBIDR'  },
  { pair: 'SOL/IDR',  symbol: 'SOLIDR'  },
  { pair: 'XRP/IDR',  symbol: 'XRPIDR'  },
  { pair: 'DOGE/IDR', symbol: 'DOGEIDR' },
  { pair: 'ADA/IDR',  symbol: 'ADAIDR'  },
  { pair: 'AVAX/IDR', symbol: 'AVAXIDR' },
  { pair: 'LINK/IDR', symbol: 'LINKIDR' },
  { pair: 'MATIC/IDR',symbol: 'MATIDR'  },
];

// Sinkron dengan config.js defaults yang sudah diupdate
const CONFIG = {
  stopLoss:              -0.05,
  takeProfit:             0.12,
  maxHoldDurationHours:   48,
  noEntryHoursWIB:       [1, 2, 3],
  cooldownAfterSlMinutes: 180,
  cooldownAfterTpMinutes: 30,
  maxPositions:           3,
  minVolatilityDay:       0.005,
  maxVolatilityDay:       0.10,
  feeRate:                0.003,
  breakevenTrigger:       0.025,
  breakevenSl:            0.003,
  roiTable: [
    { minutes: 60,   roi: 0.08  },
    { minutes: 180,  roi: 0.06  },
    { minutes: 360,  roi: 0.04  },
    { minutes: 720,  roi: 0.025 },
  ],
};

// ── Fetch OHLCV ──────────────────────────────────────────────────────────────
async function fetchOHLCV(symbol, from, to, tf = 60) {
  const res = await axios.get('https://indodax.com/tradingview/history_v2', {
    params: { symbol, tf, from, to },
    timeout: 30000,
  });
  const d = res.data;
  if (Array.isArray(d)) {
    return d.map((c) => ({
      time: c.Time > 1e10 ? c.Time / 1000 : c.Time,
      open: c.Open, high: c.High, low: c.Low, close: c.Close,
      volume: parseFloat(c.Volume) || 0,
    }));
  }
  if (d.s !== 'ok') return [];
  return d.t.map((t, i) => ({
    time: t, open: d.o[i], high: d.h[i], low: d.l[i], close: d.c[i], volume: d.v[i],
  }));
}

async function fetchAllOHLCV(symbol) {
  const chunkSize = 90 * 24 * 3600;
  let all = [];
  for (let from = START_2025; from < END_2025; from += chunkSize) {
    const to = Math.min(from + chunkSize, END_2025);
    try {
      const chunk = await fetchOHLCV(symbol, from, to, 60);
      all.push(...chunk);
    } catch (err) {
      // skip chunk gagal
    }
    await new Promise(r => setTimeout(r, 400));
  }
  const seen = new Set();
  return all
    .filter(c => { if (seen.has(c.time)) return false; seen.add(c.time); return true; })
    .sort((a, b) => a.time - b.time)
    .filter(c => c.time >= START_2025 && c.time <= END_2025);
}

// ── Indicators ───────────────────────────────────────────────────────────────
function calcRSI(closes, period = 14) {
  if (closes.length < period + 1) return null;
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains  += diff;
    else          losses -= diff;
  }
  let avgGain = gains / period, avgLoss = losses / period;
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(diff, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-diff, 0)) / period;
  }
  if (avgLoss === 0) return 100;
  return 100 - (100 / (1 + avgGain / avgLoss));
}

function calcMA(closes, period) {
  if (closes.length < period) return null;
  return closes.slice(-period).reduce((a, b) => a + b, 0) / period;
}

function shouldExitByRoiTable(pnlGross, holdMinutes) {
  for (const row of CONFIG.roiTable) {
    if (holdMinutes >= row.minutes && pnlGross >= row.roi) return true;
  }
  return false;
}

function calcNetPnl(entryPrice, exitPrice) {
  const buyCost = entryPrice * (1 + CONFIG.feeRate);
  const sellNet = exitPrice  * (1 - CONFIG.feeRate);
  return (sellNet - buyCost) / buyCost;
}

// ── Scoring pair di satu candle (adaptasi screening.js getTopCandidates) ────
// Menggunakan window closes untuk MA/RSI, dan 24 candle terakhir sebagai proxy hari
function scorePair(closes, volumes, idx) {
  const WINDOW = 60;
  if (idx < WINDOW) return null;

  const window  = closes.slice(idx - WINDOW, idx + 1);
  const rsi     = calcRSI(window, 14);
  const ma50    = calcMA(window, 50);
  const ma20    = calcMA(window, 20);
  const close   = closes[idx];

  if (!rsi || !ma50 || !ma20) return null;

  // Crash Guard — pair ini tidak boleh di-entry
  if (close < ma50 && rsi < 38) return null;

  // Volume 24h estimasi (sum 24 candle terakhir)
  const vol24 = volumes.slice(Math.max(0, idx - 23), idx + 1).reduce((a, b) => a + b, 0);

  // High/Low 24 jam terakhir (untuk volatility dan trend scoring)
  const candles24 = volumes.slice(Math.max(0, idx - 23), idx + 1);
  // Kita butuh high & low — tapi kita hanya punya closes & volumes di sini
  // Approximasi: pakai max/min closes 24 jam terakhir
  const closes24 = closes.slice(Math.max(0, idx - 23), idx + 1);
  const high24   = Math.max(...closes24);
  const low24    = Math.min(...closes24);
  const midPrice = (high24 + low24) / 2;

  const volatility = midPrice > 0 ? (high24 - low24) / midPrice : 0;
  const volRange   = CONFIG.maxVolatilityDay - CONFIG.minVolatilityDay;
  const volScore   = (volatility >= CONFIG.minVolatilityDay && volatility <= CONFIG.maxVolatilityDay && volRange > 0)
    ? Math.max(0, Math.min(10, ((volatility - CONFIG.minVolatilityDay) / volRange) * 10)) : 0;

  const volumeScore   = Math.min(vol24 / 1e9, 10); // normalized ke 1T IDR
  const priceChange   = midPrice > 0 ? (close - midPrice) / midPrice : 0;
  const momentumScore = Math.min(Math.max(priceChange * 200, 0), 10);

  const rangeSize = high24 - low24;
  const rangePos  = rangeSize > 0 ? (close - low24) / rangeSize : 0.5;
  const trendScore = Math.max(0, (rangePos - 0.3) / 0.7) * 10;

  // RSI lebih selektif: 40–58 ideal, 38–62 acceptable
  const rsiScore = rsi >= 40 && rsi <= 58 ? 5 : (rsi >= 38 && rsi <= 62 ? 2 : 0);
  if (rsiScore === 0) return null;

  const total = (volumeScore * 0.25) + (volScore * 0.20) + (momentumScore * 0.20)
              + (trendScore * 0.15) + (rsiScore * 0.20);

  // Regime: bull hanya kalau MA20 > MA50 dan close > MA50
  const isBull = ma20 > ma50 && close > ma50;
  // Neutral: satu dari dua terpenuhi
  const isNeutral = (ma20 > ma50) !== (close > ma50);

  return { total, isBull, isNeutral, rsi, ma20, ma50, vol24 };
}

function getMonth(ts) {
  return new Date(ts * 1000).toLocaleDateString('id-ID', { month: 'short', year: 'numeric' });
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  console.log('='.repeat(65));
  console.log(`  MULTI-PAIR BACKTEST BOT APEX — TAHUN ${YEAR}`);
  console.log('  SL -5% | TP 12% | Max Hold 48j | Breakeven +2.5% | ROI updated');
  console.log('='.repeat(65));
  console.log('');

  // Fetch semua pair
  const pairData = {}; // symbol → { pair, candles, closes, volumes }
  for (const p of PAIRS) {
    process.stdout.write(`⏳ Fetching ${p.pair}... `);
    const candles = await fetchAllOHLCV(p.symbol);
    if (candles.length < 100) {
      console.log(`❌ Tidak cukup data (${candles.length} candle) — skip`);
      continue;
    }
    pairData[p.pair] = {
      pair:    p.pair,
      candles,
      closes:  candles.map(c => c.close),
      volumes: candles.map(c => c.volume),
      timeMap: new Map(candles.map((c, i) => [c.time, i])),
    };
    console.log(`✅ ${candles.length} candles`);
  }
  console.log('');

  const activePairs = Object.keys(pairData);
  if (activePairs.length === 0) { console.error('Tidak ada data pair'); process.exit(1); }

  // Kumpulkan semua timestamp unik (30-min cycles)
  const allTimes = new Set();
  for (const pd of Object.values(pairData)) {
    for (const c of pd.candles) {
      const min = Math.floor((c.time % 3600) / 60);
      if (min === 0 || min === 30) allTimes.add(c.time);
    }
  }
  const sortedTimes = [...allTimes].sort((a, b) => a - b);

  // ── State ─────────────────────────────────────────────────────────────────
  // positions: Map<pair, { entryTime, entryPrice, currentSl, breakevenActive }>
  const positions = new Map();
  // cooldown: Map<pair, { until, type }>
  const cooldowns = new Map();
  const trades = [];
  const monthly = {};

  function recordTrade(pair, entryTime, exitTime, entryPrice, exitPrice, reason) {
    const pnl = calcNetPnl(entryPrice, exitPrice);
    const holdHours = (exitTime - entryTime) / 3600;
    const mo = getMonth(exitTime);
    if (!monthly[mo]) monthly[mo] = { trades: 0, wins: 0, losses: 0, pnl: 0, pairs: {} };
    monthly[mo].trades++;
    if (pnl > 0)      monthly[mo].wins++;
    else if (pnl < 0) monthly[mo].losses++;
    monthly[mo].pnl += pnl;
    monthly[mo].pairs[pair] = (monthly[mo].pairs[pair] || 0) + 1;
    trades.push({ pair, entryTime, exitTime, entryPrice, exitPrice, holdHours, pnl, reason });
  }

  // ── Iterasi tiap siklus ───────────────────────────────────────────────────
  let cycleCount = 0;

  for (const ts of sortedTimes) {
    // ── 1. Cek exit semua posisi aktif ─────────────────────────────────────
    for (const [pair, pos] of positions.entries()) {
      const pd = pairData[pair];
      const idx = pd.timeMap.get(ts);
      if (idx == null) continue;

      const candle     = pd.candles[idx];
      const holdMinutes = Math.round((ts - pos.entryTime) / 60);
      const pnlGross    = (candle.close - pos.entryPrice) / pos.entryPrice;
      const highPnl     = (candle.high  - pos.entryPrice) / pos.entryPrice;
      const lowPnl      = (candle.low   - pos.entryPrice) / pos.entryPrice;

      // Breakeven: update SL ke +breakevenSl jika profit sudah cukup
      if (!pos.breakevenActive && highPnl >= CONFIG.breakevenTrigger) {
        pos.breakevenActive = true;
        pos.currentSl = CONFIG.breakevenSl; // SL baru = +0.3% (tutup fee)
      }
      const effectiveSl = pos.breakevenActive ? pos.currentSl : CONFIG.stopLoss;

      let exitReason = null;
      let exitPrice  = candle.close;

      if (lowPnl <= effectiveSl) {
        exitReason = pos.breakevenActive ? 'breakeven' : 'sl';
        exitPrice  = pos.entryPrice * (1 + effectiveSl);
      } else if (highPnl >= CONFIG.takeProfit) {
        exitReason = 'tp';
        exitPrice  = pos.entryPrice * (1 + CONFIG.takeProfit);
      } else if (shouldExitByRoiTable(pnlGross, holdMinutes)) {
        exitReason = 'roi';
      } else if (holdMinutes >= CONFIG.maxHoldDurationHours * 60) {
        // Time-stop: keluar di close, berapapun harganya
        exitReason = 'timeout';
      }

      if (exitReason) {
        recordTrade(pair, pos.entryTime, ts, pos.entryPrice, exitPrice, exitReason);
        positions.delete(pair);
        const cooldownMins = exitReason === 'sl'
          ? CONFIG.cooldownAfterSlMinutes
          : CONFIG.cooldownAfterTpMinutes;
        cooldowns.set(pair, { until: ts + cooldownMins * 60, type: exitReason });
      }
    }

    // ── 2. Check if maxPositions reached ───────────────────────────────────
    if (positions.size >= CONFIG.maxPositions) continue;

    // ── 3. Jam WIB blokir ──────────────────────────────────────────────────
    const hourWIB = ((Math.floor(ts / 3600) % 24) + 7) % 24;
    if (CONFIG.noEntryHoursWIB.includes(hourWIB)) continue;

    cycleCount++;

    // ── 4. Score semua pair yang tersedia ─────────────────────────────────
    const candidates = [];
    for (const pair of activePairs) {
      if (positions.has(pair)) continue; // sudah hold
      const cd = cooldowns.get(pair);
      if (cd && ts < cd.until) continue; // masih cooldown

      const pd  = pairData[pair];
      const idx = pd.timeMap.get(ts);
      if (idx == null || idx < 60) continue;

      const score = scorePair(pd.closes, pd.volumes, idx);
      if (!score) continue;
      if (!score.isBull && !score.isNeutral) continue; // require minimal neutral

      candidates.push({ pair, idx, score, close: pd.closes[idx] });
    }

    if (!candidates.length) continue;

    // Sort by score total — ambil yang terbaik
    candidates.sort((a, b) => b.score.total - a.score.total);
    const best = candidates[0];

    // ── 5. Entry posisi ────────────────────────────────────────────────────
    positions.set(best.pair, {
      entryTime:       ts,
      entryPrice:      best.close,
      currentSl:       CONFIG.stopLoss,
      breakevenActive: false,
    });
  }

  // ── Force close sisa posisi aktif di akhir tahun ─────────────────────────
  for (const [pair, pos] of positions.entries()) {
    const pd = pairData[pair];
    const lastCandle = pd.candles[pd.candles.length - 1];
    recordTrade(pair, pos.entryTime, lastCandle.time, pos.entryPrice, lastCandle.close, 'year-end');
  }

  // ── Statistik ─────────────────────────────────────────────────────────────
  if (!trades.length) { console.log('Tidak ada trade.'); return; }

  const wins    = trades.filter(t => t.pnl > 0);
  const losses  = trades.filter(t => t.pnl < 0);
  const totalPnl = trades.reduce((s, t) => s + t.pnl, 0);
  const winRate  = wins.length / trades.length;
  const avgWin   = wins.length   ? wins.reduce((s, t)   => s + t.pnl, 0) / wins.length   : 0;
  const avgLoss  = losses.length ? losses.reduce((s, t) => s + t.pnl, 0) / losses.length : 0;
  const avgPnl   = totalPnl / trades.length;
  const profitFactor = losses.length && avgLoss !== 0
    ? Math.abs(wins.reduce((s, t) => s + t.pnl, 0) / losses.reduce((s, t) => s + t.pnl, 0))
    : Infinity;
  const avgHold = trades.reduce((s, t) => s + t.holdHours, 0) / trades.length;

  // Compounded return
  let equity = 1.0;
  for (const t of trades) equity *= (1 + t.pnl);
  const compoundReturn = (equity - 1) * 100;

  // Max drawdown
  let peak = 1.0, eq2 = 1.0, maxDD = 0;
  for (const t of trades) {
    eq2 *= (1 + t.pnl);
    if (eq2 > peak) peak = eq2;
    const dd = (peak - eq2) / peak;
    if (dd > maxDD) maxDD = dd;
  }

  // Exit reason breakdown
  const byReason = {};
  for (const t of trades) byReason[t.reason] = (byReason[t.reason] || 0) + 1;

  // Per pair breakdown
  const byPair = {};
  for (const t of trades) {
    if (!byPair[t.pair]) byPair[t.pair] = { trades: 0, wins: 0, pnl: 0 };
    byPair[t.pair].trades++;
    if (t.pnl > 0) byPair[t.pair].wins++;
    byPair[t.pair].pnl += t.pnl;
  }

  console.log('─'.repeat(65));
  console.log('📊  STATISTIK BACKTEST MULTI-PAIR 2025');
  console.log('─'.repeat(65));
  console.log(`    Total siklus dievaluasi      : ${cycleCount.toLocaleString('id-ID')}`);
  console.log(`    Total trade                  : ${trades.length}`);
  console.log(`    Menang / Kalah               : ${wins.length} / ${losses.length}`);
  console.log(`    Win Rate                     : ${(winRate * 100).toFixed(1)}%`);
  console.log(`    Avg P&L per trade (net fee)  : ${avgPnl >= 0 ? '+' : ''}${(avgPnl * 100).toFixed(2)}%`);
  console.log(`    Avg profit trade             : +${(avgWin * 100).toFixed(2)}%`);
  console.log(`    Avg loss trade               : ${(avgLoss * 100).toFixed(2)}%`);
  console.log(`    Profit Factor                : ${profitFactor === Infinity ? '∞' : profitFactor.toFixed(2)}`);
  console.log(`    Avg hold duration            : ${avgHold.toFixed(1)} jam`);
  console.log('');
  console.log(`    Return kumulatif (compound)  : ${compoundReturn >= 0 ? '+' : ''}${compoundReturn.toFixed(1)}%`);
  console.log(`    Max Drawdown (equity curve)  : ${(maxDD * 100).toFixed(1)}%`);
  console.log('');

  console.log('📤  EXIT REASON:');
  const rl = { sl: 'Stop Loss (-5%)', tp: 'Take Profit (+12%)', roi: 'ROI Table', timeout: 'Max Hold (48j)', breakeven: 'Breakeven Exit', 'year-end': 'Year-End' };
  for (const [r, n] of Object.entries(byReason).sort((a, b) => b[1] - a[1])) {
    const pct = ((n / trades.length) * 100).toFixed(0);
    const winOfReason = trades.filter(t => t.reason === r && t.pnl > 0).length;
    const wrR = (winOfReason / n * 100).toFixed(0);
    console.log(`    ${(rl[r] || r).padEnd(22)}: ${String(n).padStart(3)} trade  (${pct}%)  WR: ${wrR}%`);
  }
  console.log('');

  console.log('📦  PER PAIR:');
  console.log(`    ${'Pair'.padEnd(12)} ${'Trade'.padStart(5)} ${'WR'.padStart(5)} ${'Total P&L'.padStart(10)}`);
  console.log('    ' + '─'.repeat(36));
  for (const [pair, s] of Object.entries(byPair).sort((a, b) => b[1].pnl - a[1].pnl)) {
    const wr = (s.wins / s.trades * 100).toFixed(0);
    const pnlStr = (s.pnl * 100).toFixed(1) + '%';
    const flag = s.pnl > 0 ? '✅' : (s.pnl < 0 ? '❌' : '➖');
    console.log(`    ${pair.padEnd(12)} ${String(s.trades).padStart(5)} ${(wr + '%').padStart(5)} ${pnlStr.padStart(10)}  ${flag}`);
  }
  console.log('');

  console.log('📅  BULANAN:');
  console.log(`    ${'Bulan'.padEnd(14)} ${'Trade'.padStart(5)} ${'WR'.padStart(5)} ${'P&L'.padStart(8)}  Status`);
  console.log('    ' + '─'.repeat(46));
  const monthOrder = ['Jan','Feb','Mar','Apr','Mei','Jun','Jul','Agu','Sep','Okt','Nov','Des'];
  const sortedMonths = Object.entries(monthly).sort((a, b) => {
    const getM = k => monthOrder.findIndex(m => k.startsWith(m));
    return getM(a[0]) - getM(b[0]);
  });
  for (const [mo, m] of sortedMonths) {
    const wr = m.trades ? (m.wins / m.trades * 100).toFixed(0) : '—';
    const pnlStr = (m.pnl * 100).toFixed(1);
    const status = m.pnl > 0 ? '✅ profit' : (m.pnl < 0 ? '❌ rugi' : '➖ impas');
    console.log(`    ${mo.padEnd(14)} ${String(m.trades).padStart(5)} ${(wr + '%').padStart(5)} ${(pnlStr + '%').padStart(8)}  ${status}`);
  }

  console.log('');
  console.log('─'.repeat(65));
  console.log('⚠️   CATATAN:');
  console.log('    • LLM veto tidak disimulasikan (estimasi ~20% trade ditolak)');
  console.log('    • Volume Indodax dipakai apa adanya dari OHLCV (IDR/candle)');
  console.log('    • Spread diasumsikan 0 — bot nyata bayar spread ~0.1–0.3%');
  console.log('    • Slippage tidak disimulasikan');
  console.log('    • Hasil nyata bisa berbeda ±30% karena faktor di atas');
  console.log('─'.repeat(65));
}

main().catch(err => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
