/**
 * Backtest sederhana BTC/IDR 2025
 * Mensimulasikan entry/exit berdasarkan kondisi teknikal (tanpa LLM veto)
 * sebagai proxy untuk estimasi profit bot APEX di tahun 2025.
 *
 * Kondisi entry (disederhanakan dari rule engine):
 *   - Regime BULL (MA20 > MA50, close > MA50)
 *   - RSI 14 antara 35–65 (tidak oversold ekstrem, tidak overbought)
 *   - Tidak dalam Crash Guard (MA50 bearish + RSI < 38)
 *   - Tidak dalam jam blokir WIB
 *   - Tidak sedang hold posisi lain (maxPositions = 3, tapi kita simulasi 1 posisi)
 *   - Cooldown 30 menit setelah SL, 15 menit setelah TP
 *
 * Exit:
 *   - Take Profit: +10%
 *   - Stop Loss: -10%
 *   - Max hold: 72 jam
 *   - ROI table: exit lebih awal jika profit cukup sesuai waktu hold
 */

'use strict';
const axios = require('axios');

const START_2025 = 1735689600;
const END_2025   = 1767225599;

// Config default (sama dengan config.js)
const CONFIG = {
  stopLoss:            -0.10,
  takeProfit:           0.10,
  maxHoldDurationHours: 72,
  noEntryHoursWIB:     [1, 2, 3],
  cooldownAfterSlMinutes: 120,
  cooldownAfterTpMinutes: 15,
  roiTable: [
    { minutes: 60,   roi: 0.06  },
    { minutes: 180,  roi: 0.04  },
    { minutes: 360,  roi: 0.025 },
    { minutes: 1440, roi: 0.015 },
  ],
  // Fee Indodax market order: 0.3% per sisi
  feeRate: 0.003,
};

// ── Fetch OHLCV ─────────────────────────────────────────────────────────────
async function fetchOHLCV(from, to, tf = 60) {
  const res = await axios.get('https://indodax.com/tradingview/history_v2', {
    params: { symbol: 'BTCIDR', tf, from, to },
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

// ── Indicators ───────────────────────────────────────────────────────────────
function calcRSI(closes, period = 14) {
  if (closes.length < period + 1) return null;
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains  += diff;
    else          losses -= diff;
  }
  let avgGain = gains  / period;
  let avgLoss = losses / period;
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

// ── ROI table exit check ─────────────────────────────────────────────────────
function shouldExitByRoiTable(pnlGross, holdMinutes) {
  // Sorted descending by minutes, cek dari yang paling cepat
  for (const row of CONFIG.roiTable) {
    if (holdMinutes >= row.minutes && pnlGross >= row.roi) return true;
  }
  return false;
}

// ── Simulasi P&L net (setelah fee) ─────────────────────────────────────────
function calcNetPnl(entryPrice, exitPrice) {
  const buyCost  = entryPrice  * (1 + CONFIG.feeRate);
  const sellNet  = exitPrice   * (1 - CONFIG.feeRate);
  return (sellNet - buyCost) / buyCost;
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  console.log('='.repeat(65));
  console.log('  BACKTEST SEDERHANA BTC/IDR — TAHUN 2025');
  console.log('  (proxy untuk estimasi profit bot APEX)');
  console.log('='.repeat(65));
  console.log('');

  // Fetch OHLCV
  console.log('⏳ Fetching BTC/IDR 1H OHLCV 2025 dari Indodax...');
  const chunkSize = 90 * 24 * 3600;
  let allCandles = [];
  for (let from = START_2025; from < END_2025; from += chunkSize) {
    const to = Math.min(from + chunkSize, END_2025);
    try {
      const chunk = await fetchOHLCV(from, to, 60);
      allCandles.push(...chunk);
      process.stdout.write(`   ${allCandles.length} candles...\r`);
    } catch (err) {
      console.error(`   Fetch gagal: ${err.message}`);
    }
    await new Promise(r => setTimeout(r, 500));
  }

  // Deduplicate & sort
  const seen = new Set();
  allCandles = allCandles
    .filter(c => { if (seen.has(c.time)) return false; seen.add(c.time); return true; })
    .sort((a, b) => a.time - b.time)
    .filter(c => c.time >= START_2025 && c.time <= END_2025);

  console.log(`\n✅ Total candles: ${allCandles.length}\n`);
  if (allCandles.length === 0) { console.error('Tidak ada data'); process.exit(1); }

  const closes = allCandles.map(c => c.close);
  const WINDOW = 60; // candle lookback

  // ── State backtest ─────────────────────────────────────────────────────────
  let position       = null; // { entryTime, entryPrice, entryIdx }
  let lastExitTime   = 0;
  let lastExitType   = null; // 'sl' | 'tp' | 'timeout' | 'roi'
  let trades         = [];

  // Monthly P&L tracker
  const monthly = {};

  function getMonth(ts) {
    const d = new Date(ts * 1000);
    return d.toLocaleDateString('id-ID', { month: 'short', year: 'numeric' });
  }

  // ── Iterasi setiap candle (exit check setiap candle, entry setiap 30 menit) ─
  for (let i = WINDOW; i < allCandles.length; i++) {
    const candle = allCandles[i];
    const ts     = candle.time;
    const close  = closes[i];

    // ── Cek exit posisi aktif ─────────────────────────────────────────────
    if (position) {
      const holdMinutes = Math.round((ts - position.entryTime) / 60);
      const pnlGross    = (close - position.entryPrice) / position.entryPrice;
      const pnlNet      = calcNetPnl(position.entryPrice, close);

      // Dalam candle ini, harga bisa menyentuh high dan low — simulasikan worst-case
      const highPnl = (candle.high  - position.entryPrice) / position.entryPrice;
      const lowPnl  = (candle.low   - position.entryPrice) / position.entryPrice;

      let exitReason = null;
      let exitPrice  = close;

      // Stop Loss hit?
      if (lowPnl <= CONFIG.stopLoss) {
        exitReason = 'sl';
        exitPrice  = position.entryPrice * (1 + CONFIG.stopLoss);
      }
      // Take Profit hit?
      else if (highPnl >= CONFIG.takeProfit) {
        exitReason = 'tp';
        exitPrice  = position.entryPrice * (1 + CONFIG.takeProfit);
      }
      // ROI table
      else if (shouldExitByRoiTable(pnlGross, holdMinutes)) {
        exitReason = 'roi';
      }
      // Max hold
      else if (holdMinutes >= CONFIG.maxHoldDurationHours * 60) {
        exitReason = 'timeout';
      }

      if (exitReason) {
        const netPnl = calcNetPnl(position.entryPrice, exitPrice);
        const mo = getMonth(ts);
        if (!monthly[mo]) monthly[mo] = { trades: 0, wins: 0, pnl: 0 };
        monthly[mo].trades++;
        if (netPnl > 0) monthly[mo].wins++;
        monthly[mo].pnl += netPnl;

        trades.push({
          entryTime:  position.entryTime,
          exitTime:   ts,
          entryPrice: position.entryPrice,
          exitPrice,
          holdHours:  holdMinutes / 60,
          netPnl,
          reason: exitReason,
        });

        lastExitTime  = ts;
        lastExitType  = exitReason;
        position      = null;
      }
    }

    // ── Cek entry (hanya setiap 30 menit) ────────────────────────────────
    if (position) continue; // sudah hold

    const minuteOfHour = Math.floor((ts % 3600) / 60);
    if (minuteOfHour !== 0 && minuteOfHour !== 30) continue;

    // Cooldown setelah exit
    if (lastExitType === 'sl') {
      if ((ts - lastExitTime) < CONFIG.cooldownAfterSlMinutes * 60) continue;
    } else if (lastExitType === 'tp' || lastExitType === 'roi') {
      if ((ts - lastExitTime) < CONFIG.cooldownAfterTpMinutes * 60) continue;
    }

    // Jam WIB blokir
    const hourWIB = ((Math.floor(ts / 3600) % 24) + 7) % 24;
    if (CONFIG.noEntryHoursWIB.includes(hourWIB)) continue;

    // Indicators
    const window  = closes.slice(i - WINDOW, i + 1);
    const rsi     = calcRSI(window, 14);
    const ma50    = calcMA(window, 50);
    const ma20    = calcMA(window, 20);

    if (!rsi || !ma50 || !ma20) continue;

    // Crash Guard — SKIP
    if (close < ma50 && rsi < 38) continue;

    // Regime BULL check
    const isBull = ma20 > ma50 && close > ma50;
    if (!isBull) continue;

    // RSI range: 35–65 (momentum ada, tidak overbought)
    if (rsi < 35 || rsi > 65) continue;

    // Entry!
    position = { entryTime: ts, entryPrice: close, entryIdx: i };
  }

  // ── Force-close posisi yang masih open di akhir tahun ─────────────────────
  if (position) {
    const lastCandle = allCandles[allCandles.length - 1];
    const netPnl = calcNetPnl(position.entryPrice, lastCandle.close);
    const holdMinutes = Math.round((lastCandle.time - position.entryTime) / 60);
    const mo = getMonth(lastCandle.time);
    if (!monthly[mo]) monthly[mo] = { trades: 0, wins: 0, pnl: 0 };
    monthly[mo].trades++;
    if (netPnl > 0) monthly[mo].wins++;
    monthly[mo].pnl += netPnl;
    trades.push({
      entryTime:  position.entryTime,
      exitTime:   lastCandle.time,
      entryPrice: position.entryPrice,
      exitPrice:  lastCandle.close,
      holdHours:  holdMinutes / 60,
      netPnl,
      reason: 'year-end',
    });
  }

  // ── Statistik ─────────────────────────────────────────────────────────────
  if (trades.length === 0) {
    console.log('Tidak ada trade yang ter-simulasikan.');
    return;
  }

  const wins     = trades.filter(t => t.netPnl > 0);
  const losses   = trades.filter(t => t.netPnl < 0);
  const breakEvens = trades.filter(t => t.netPnl === 0);
  const totalPnl = trades.reduce((s, t) => s + t.netPnl, 0);
  const avgPnl   = totalPnl / trades.length;
  const winRate  = wins.length / trades.length;
  const avgWin   = wins.length   ? wins.reduce((s, t)   => s + t.netPnl, 0) / wins.length   : 0;
  const avgLoss  = losses.length ? losses.reduce((s, t) => s + t.netPnl, 0) / losses.length : 0;
  const profitFactor = losses.length && avgLoss !== 0
    ? Math.abs(wins.reduce((s, t) => s + t.netPnl, 0) / losses.reduce((s, t) => s + t.netPnl, 0))
    : Infinity;

  // Compounded return (modal awal = 1, tiap trade pakai seluruh modal)
  let equity = 1.0;
  for (const t of trades) equity *= (1 + t.netPnl);
  const compoundedReturn = (equity - 1) * 100;

  // Exit reason breakdown
  const byReason = {};
  for (const t of trades) byReason[t.reason] = (byReason[t.reason] || 0) + 1;

  // Average hold time
  const avgHoldHours = trades.reduce((s, t) => s + t.holdHours, 0) / trades.length;

  // Max drawdown (equity curve)
  let peak = 1.0, eq2 = 1.0, maxDD = 0;
  for (const t of trades) {
    eq2 *= (1 + t.netPnl);
    if (eq2 > peak) peak = eq2;
    const dd = (peak - eq2) / peak;
    if (dd > maxDD) maxDD = dd;
  }

  console.log('─'.repeat(65));
  console.log('📊  STATISTIK BACKTEST BTC/IDR 2025');
  console.log('─'.repeat(65));
  console.log(`    Total trade                 : ${trades.length}`);
  console.log(`    Menang / Kalah / BE          : ${wins.length} / ${losses.length} / ${breakEvens.length}`);
  console.log(`    Win Rate                     : ${(winRate * 100).toFixed(1)}%`);
  console.log(`    Avg P&L per trade (net fee)  : ${(avgPnl * 100).toFixed(2)}%`);
  console.log(`    Avg profit trade             : +${(avgWin * 100).toFixed(2)}%`);
  console.log(`    Avg loss trade               : ${(avgLoss * 100).toFixed(2)}%`);
  console.log(`    Profit Factor                : ${profitFactor === Infinity ? '∞' : profitFactor.toFixed(2)}`);
  console.log(`    Avg hold duration            : ${avgHoldHours.toFixed(1)} jam`);
  console.log('');
  console.log(`    Return kumulatif (compound)  : ${compoundedReturn >= 0 ? '+' : ''}${compoundedReturn.toFixed(1)}%`);
  console.log(`    Max Drawdown (equity curve)  : ${(maxDD * 100).toFixed(1)}%`);
  console.log('');

  console.log('📤  EXIT REASON:');
  const reasonLabel = { sl: 'Stop Loss (-10%)', tp: 'Take Profit (+10%)', roi: 'ROI Table', timeout: 'Max Hold (72j)', 'year-end': 'Year-End Close' };
  for (const [r, n] of Object.entries(byReason).sort((a, b) => b[1] - a[1])) {
    console.log(`    ${(reasonLabel[r] || r).padEnd(22)}: ${String(n).padStart(3)} trade  (${((n / trades.length) * 100).toFixed(0)}%)`);
  }
  console.log('');

  // Monthly breakdown
  console.log('📅  BULANAN:');
  console.log(`    ${'Bulan'.padEnd(14)} ${'Trade'.padStart(5)} ${'WR'.padStart(5)} ${'P&L'.padStart(8)}  Status`);
  console.log('    ' + '─'.repeat(46));
  const sortedMonths = Object.entries(monthly).sort((a, b) => {
    const months = ['Jan','Feb','Mar','Apr','Mei','Jun','Jul','Agu','Sep','Okt','Nov','Des'];
    const getM = (k) => months.findIndex(m => k.startsWith(m));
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
  console.log('⚠️   CATATAN PENTING:');
  console.log('    • Ini hanya backtest BTC/IDR — bot nyata trading multi-pair');
  console.log('    • LLM veto tidak disimulasikan (bisa reject 10–40% kandidat)');
  console.log('    • Slippage nyata bisa lebih besar dari asumsi 0.3%/sisi');
  console.log('    • Kondisi entry disederhanakan (no volume filter, no market cap)');
  console.log('    • Hasil aktual bot bisa lebih baik (LLM filter noise) atau');
  console.log('      lebih buruk (missed entries karena false-negative LLM)');
  console.log('─'.repeat(65));
}

main().catch(err => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
