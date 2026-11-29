#!/usr/bin/env node
/**
 * scripts/backtest.js | Backtesting sederhana berbasis OHLCV historis.
 *
 * Cara kerja:
 *   1. Fetch N candle OHLCV untuk pair yang dipilih (via exchange.getOHLCV)
 *   2. Simulasi entry di setiap candle open price
 *   3. Cek exit conditions (SL/TP/ROI table/MaxHold) di candle-candle berikutnya
 *   4. Catat P&L, win rate, max drawdown per run
 *   5. Print ringkasan ke console
 *
 * Keterbatasan (by design, bukan bug):
 *   - Entry di open candle i, exit di intra-candle SL/TP (SL didahulukan) atau close
 *   - Default sekarang MEMOTONG biaya PRO maker (limit) + slippage estimasi
 *   - Default entry-every=1 menghasilkan trade yang overlap — jangan dipakai sebagai
 *     bukti edge. Pakai --non-overlap agar posisi berikutnya menunggu exit sebelumnya.
 *   - Untuk audit gerbang/setup fee-aware: node scripts/research-entry-gates.js
 *   - Untuk insight, bukan untuk keputusan produksi
 *
 * Penggunaan:
 *   node scripts/backtest.js --pair BTC/IDR --tf 1h --candles 200
 *   node scripts/backtest.js --pair SOL/IDR --tf 4h --candles 300 --sl -0.08 --tp 0.12
 *   node scripts/backtest.js --pair ETH/IDR --tf 1h --entry-every 3
 *   node scripts/backtest.js --pair BTC/IDR --tf 1h --candles 500 --non-overlap
 *
 * Options:
 *   --pair         Pair yang ditest (default: BTC/IDR)
 *   --tf           Timeframe: 15m | 1h | 4h | 1d (default: 1h)
 *   --candles      Jumlah candle historis (default: 200, max ~500 tergantung API)
 *   --sl           Stop loss threshold, angka negatif (default: dari config)
 *   --tp           Take profit threshold (default: dari config)
 *   --entry-every  Entry tiap N candle, bukan setiap candle (default: 1)
 *   --non-overlap  Tunggu posisi sebelumnya exit sebelum entry baru
 *   --no-fees      Matikan potongan biaya + slippage (perilaku lama, jangan untuk bukti edge)
 *   --taker        Pakai fee taker (market) bukan maker (limit)
 *   --slip         Slippage desimal per sisi (default: 0.0005 BTC/ETH, 0.0015 lainnya)
 *   --no-roi-table Disable ROI table, pakai TP flat saja
 *   --no-trailing  Disable trailing TP
 *   --quiet        Hanya print summary, tidak print per-trade
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const { getOHLCV } = require('../tools/exchange');
const { checkExitConditions } = require('../state');
const { getConfig }           = require('../config');
const { C }                   = require('../utils/banner');
const { feeAdjustedReturn, RATES } = require('../utils/entrySetup');

// ─── Parse CLI args ──────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = {
    pair:       'BTC/IDR',
    tf:         '1h',
    candles:    200,
    sl:         null,   // null = pakai config
    tp:         null,
    entryEvery: 1,
    roiTable:   true,
    trailing:   true,
    quiet:      false,
    nonOverlap: false,
    fees:       true,
    taker:      false,
    slip:       null,
  };

  for (let i = 2; i < argv.length; i++) {
    switch (argv[i]) {
      case '--pair':         args.pair       = argv[++i]; break;
      case '--tf':           args.tf         = argv[++i]; break;
      case '--candles':      args.candles    = parseInt(argv[++i]) || 200; break;
      case '--sl':           args.sl         = parseFloat(argv[++i]); break;
      case '--tp':           args.tp         = parseFloat(argv[++i]); break;
      case '--entry-every':  args.entryEvery = parseInt(argv[++i]) || 1; break;
      case '--no-roi-table': args.roiTable   = false; break;
      case '--no-trailing':  args.trailing   = false; break;
      case '--quiet':        args.quiet      = true; break;
      case '--non-overlap':  args.nonOverlap = true; break;
      case '--no-fees':      args.fees       = false; break;
      case '--taker':        args.taker      = true; break;
      case '--slip':         args.slip       = parseFloat(argv[++i]); break;
    }
  }
  return args;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function formatPct(n) {
  const pct = (n * 100).toFixed(2);
  const col = n >= 0 ? C.green : C.red;
  return `${col}${pct}%${C.reset}`;
}

const { formatIDR } = require('../utils/number');

/**
 * Buat "posisi virtual" dari candle entry untuk checkExitConditions.
 * entryTime diset ke waktu candle agar MaxHold dan ROI table berjalan.
 */
function makeVirtualPosition(candle, config, overrides = {}) {
  return {
    id:               `bt_${candle.time}`,
    pair:             overrides.pair || 'BACKTEST/IDR',
    entryPrice:       candle.open,
    currentPrice:     candle.close,
    pnlPercent:       0,
    stopLoss:         overrides.sl ?? config.stopLoss,
    takeProfit:       overrides.tp ?? config.takeProfit,
    trailingTpActive: false,
    trailingTpPeak:   null,
    breakevenActive:  false,
    entryTime:        new Date(candle.time).toISOString(),
  };
}

/**
 * Simulasi P&L posisi berdasarkan harga close vs entry.
 */
function calcPnl(entryPrice, exitPrice) {
  return (exitPrice - entryPrice) / entryPrice;
}

function defaultSlip(pair) {
  const p = String(pair || '').toUpperCase();
  return (p.startsWith('BTC') || p.startsWith('ETH')) ? 0.0005 : 0.0015;
}

/**
 * Cari intra-candle exit: cek apakah SL/TP sudah terpicu di high/low candle.
 * Konservatif: low untuk SL, high untuk TP (bukan sebaliknya).
 * Returns { exitPrice, reason } atau null.
 */
function checkIntraCandle(entryPrice, candle, sl, tp) {
  // SL | hit low
  if (sl != null) {
    const pnlLow = (candle.low - entryPrice) / entryPrice;
    if (pnlLow <= sl) {
      return { exitPrice: entryPrice * (1 + sl), reason: 'STOP_LOSS' };
    }
  }
  // TP | hit high
  if (tp != null) {
    const pnlHigh = (candle.high - entryPrice) / entryPrice;
    if (pnlHigh >= tp) {
      return { exitPrice: entryPrice * (1 + tp), reason: 'TAKE_PROFIT' };
    }
  }
  return null;
}

// ─── Core backtest ───────────────────────────────────────────────────────────

async function runBacktest(args) {
  const baseConfig = getConfig();

  // Override config untuk backtest
  const btConfig = {
    ...baseConfig,
    stopLoss:              args.sl  ?? baseConfig.stopLoss,
    takeProfit:            args.tp  ?? baseConfig.takeProfit,
    roiTable:              args.roiTable ? baseConfig.roiTable : [],
    trailingTpTrigger:     args.trailing ? baseConfig.trailingTpTrigger : Infinity,
    trailingTpRetracement: baseConfig.trailingTpRetracement,
    maxHoldDurationHours:  baseConfig.maxHoldDurationHours,
  };

  console.log(`\n${C.bold}[backtest] Fetching ${args.candles} candles ${args.pair} ${args.tf}…${C.reset}`);

  const candles = await getOHLCV(args.pair, args.tf, args.candles);
  if (!candles || candles.length < 10) {
    console.error(`${C.red}[backtest] Tidak cukup candle (dapat ${candles?.length || 0})${C.reset}`);
    process.exit(1);
  }

  console.log(`${C.dim}[backtest] ${candles.length} candle loaded. Simulasi mulai…${C.reset}`);

  const trades  = [];
  const tfMs    = { '15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000 };
  const candleMs = tfMs[args.tf] || 3600000;

  let nextFree = 0;
  // Iterasi setiap candle sebagai titik entry
  for (let i = 0; i < candles.length - 1; i += args.entryEvery) {
    if (args.nonOverlap && i < nextFree) continue;
    const entryCandle = candles[i];
    if (!entryCandle.open || entryCandle.open <= 0) continue;

    // Posisi virtual | buka di open candle i
    const pos = makeVirtualPosition(entryCandle, btConfig, {
      pair: args.pair,
      sl:   btConfig.stopLoss,
      tp:   btConfig.takeProfit,
    });

    let exitCandle = null;
    let exitPrice  = null;
    let exitReason = null;

    // Update posisi di tiap candle berikutnya
    for (let j = i + 1; j < candles.length; j++) {
      const c = candles[j];

      // Cek intra-candle (high/low) sebelum close
      const intra = checkIntraCandle(entryCandle.open, c, btConfig.stopLoss, btConfig.takeProfit);
      if (intra) {
        exitPrice  = intra.exitPrice;
        exitReason = intra.reason;
        exitCandle = c;
        break;
      }

      // Update harga saat ini ke close candle
      pos.currentPrice = c.close;
      pos.pnlPercent   = calcPnl(entryCandle.open, c.close);

      // Trailing TP activation
      if (!pos.trailingTpActive && pos.pnlPercent >= btConfig.trailingTpTrigger) {
        pos.trailingTpActive = true;
        pos.trailingTpPeak   = c.close;
      }
      if (pos.trailingTpActive && c.close > pos.trailingTpPeak) {
        pos.trailingTpPeak = c.close;
      }

      // Cek exit via checkExitConditions (deterministik, sama persis dengan produksi)
      const exits = checkExitConditions(pos, btConfig);
      if (exits.length) {
        exitPrice  = c.close; // simplifikasi: exit di close
        exitReason = exits[0].trigger;
        exitCandle = c;
        break;
      }
    }

    // Jika tidak ada exit | tutup paksa di candle terakhir (max hold)
    if (!exitCandle) {
      const last = candles[candles.length - 1];
      exitPrice  = last.close;
      exitReason = 'END_OF_DATA';
      exitCandle = last;
    }

    const rawPnl   = calcPnl(entryCandle.open, exitPrice);
    const pnl      = args.fees
      ? feeAdjustedReturn(entryCandle.open, exitPrice, {
          buyFee: args.taker ? RATES.buy.taker : RATES.buy.maker,
          sellFee: args.taker ? RATES.sell.taker : RATES.sell.maker,
          slip: args.slip != null ? args.slip : defaultSlip(args.pair),
        })
      : rawPnl;
    const holdMs   = exitCandle.time - entryCandle.time;
    const holdHrs  = holdMs / 3600000;

    trades.push({
      entryTime:  new Date(entryCandle.time).toISOString(),
      exitTime:   new Date(exitCandle.time).toISOString(),
      entryPrice: entryCandle.open,
      exitPrice,
      pnl,
      holdHours: holdHrs,
      reason:     exitReason,
      rawPnl,
    });

    if (args.nonOverlap) {
      const exitIdx = candles.indexOf(exitCandle);
      if (exitIdx >= 0) nextFree = exitIdx + 1;
    }

    if (!args.quiet) {
      const col = pnl >= 0 ? C.green : C.red;
      const ts  = new Date(entryCandle.time).toISOString().slice(0, 16);
      console.log(
        `  ${C.dim}${ts}${C.reset}  entry ${entryCandle.open.toLocaleString('id-ID')}` +
        `  exit ${exitPrice.toFixed(0).padStart(12)}` +
        `  ${col}${(pnl * 100).toFixed(2).padStart(7)}%${C.reset}` +
        `  ${holdHrs.toFixed(1).padStart(5)}h  ${exitReason}`
      );
    }
  }

  return { trades, config: btConfig };
}

// ─── Report ───────────────────────────────────────────────────────────────────

function printReport(args, trades, btConfig) {
  if (!trades.length) {
    console.log(`${C.yellow}[backtest] Tidak ada trade yang dihasilkan.${C.reset}`);
    return;
  }

  const feeNote = args.fees
    ? `PnL sudah potong fee ${args.taker ? 'taker' : 'maker'} PRO + slippage`
    : 'PnL KOTOR (tanpa fee) — jangan dipakai sebagai bukti edge';
  console.log(`${C.dim}[backtest] ${feeNote}${args.nonOverlap ? ' | non-overlap' : ' | overlap (entry-every=' + args.entryEvery + ')'}${C.reset}`);

  const wins      = trades.filter((t) => t.pnl > 0);
  const losses    = trades.filter((t) => t.pnl <= 0);
  const totalPnl  = trades.reduce((s, t) => s + t.pnl, 0);
  const avgPnl    = totalPnl / trades.length;
  const winRate   = wins.length / trades.length;
  const avgWin    = wins.length  ? wins.reduce((s, t)  => s + t.pnl, 0) / wins.length  : 0;
  const avgLoss   = losses.length ? losses.reduce((s, t) => s + t.pnl, 0) / losses.length : 0;
  const profitFactor = avgLoss !== 0 ? Math.abs(avgWin * wins.length) / Math.abs(avgLoss * losses.length) : Infinity;

  // Max drawdown (sequence of consecutive losses)
  let maxDrawdown = 0, runningDrawdown = 0;
  for (const t of trades) {
    if (t.pnl < 0) {
      runningDrawdown += t.pnl;
      if (runningDrawdown < maxDrawdown) maxDrawdown = runningDrawdown;
    } else {
      runningDrawdown = 0;
    }
  }

  // Breakdown by exit reason
  const byReason = {};
  for (const t of trades) {
    if (!byReason[t.reason]) byReason[t.reason] = { count: 0, pnl: 0 };
    byReason[t.reason].count++;
    byReason[t.reason].pnl += t.pnl;
  }

  const sep = `${C.dim}${'─'.repeat(60)}${C.reset}`;

  console.log(`\n${sep}`);
  console.log(`${C.bold}  BACKTEST RESULT | ${args.pair} ${args.tf} (${args.candles} candles)${C.reset}`);
  console.log(sep);
  console.log(`  SL: ${(btConfig.stopLoss * 100).toFixed(1)}%   TP: ${(btConfig.takeProfit * 100).toFixed(1)}%   MaxHold: ${btConfig.maxHoldDurationHours}h   ROI table: ${btConfig.roiTable?.length ? 'aktif' : 'off'}   Trailing: ${args.trailing ? 'aktif' : 'off'}`);
  console.log(sep);
  console.log(`  Total trades  : ${C.white}${trades.length}${C.reset}`);
  console.log(`  Win rate      : ${winRate >= 0.5 ? C.green : C.yellow}${(winRate * 100).toFixed(1)}%${C.reset}  (${wins.length}W / ${losses.length}L)`);
  console.log(`  Total PnL     : ${formatPct(totalPnl)}`);
  console.log(`  Avg PnL/trade : ${formatPct(avgPnl)}`);
  console.log(`  Avg win       : ${formatPct(avgWin)}`);
  console.log(`  Avg loss      : ${formatPct(avgLoss)}`);
  console.log(`  Profit factor : ${profitFactor === Infinity ? '∞' : profitFactor.toFixed(2)}`);
  console.log(`  Max drawdown  : ${C.red}${(maxDrawdown * 100).toFixed(2)}%${C.reset}  (consecutive)`);

  const bestTrade  = trades.reduce((best, t) => t.pnl > best.pnl ? t : best, trades[0]);
  const worstTrade = trades.reduce((worst, t) => t.pnl < worst.pnl ? t : worst, trades[0]);
  console.log(`  Best trade    : ${formatPct(bestTrade.pnl)}  @ ${bestTrade.entryTime?.slice(0, 16)} (${bestTrade.reason})`);
  console.log(`  Worst trade   : ${formatPct(worstTrade.pnl)}  @ ${worstTrade.entryTime?.slice(0, 16)} (${worstTrade.reason})`);

  console.log(`\n  Exit breakdown:`);
  for (const [reason, stat] of Object.entries(byReason).sort((a, b) => b[1].count - a[1].count)) {
    const avgR = stat.pnl / stat.count;
    const col  = avgR >= 0 ? C.green : C.red;
    console.log(`    ${reason.padEnd(16)} ${String(stat.count).padStart(4)}x  avg ${col}${(avgR * 100).toFixed(2)}%${C.reset}`);
  }

  console.log(sep);

  // Simple grading
  let grade, suggestion;
  if (winRate >= 0.55 && profitFactor >= 1.5 && maxDrawdown > -0.30) {
    grade      = `${C.green}BAGUS${C.reset}`;
    suggestion = 'Parameter bisa dipakai live.';
  } else if (winRate >= 0.45 && profitFactor >= 1.0) {
    grade      = `${C.yellow}CUKUP${C.reset}`;
    suggestion = 'Perlu tuning | coba ketatkan SL atau longgarkan TP.';
  } else {
    grade      = `${C.red}BURUK${C.reset}`;
    suggestion = 'Parameter tidak cocok untuk pair/timeframe ini.';
  }
  console.log(`  Verdict       : ${grade}  | ${suggestion}`);
  console.log(sep + '\n');
}

// ─── Entry point ─────────────────────────────────────────────────────────────

(async () => {
  const args = parseArgs(process.argv);
  try {
    const { trades, config: btConfig } = await runBacktest(args);
    printReport(args, trades, btConfig);
  } catch (err) {
    console.error(`${C.red}[backtest] Error: ${err.message}${C.reset}`);
    if (process.env.DEBUG) console.error(err.stack);
    process.exit(1);
  }
})();
