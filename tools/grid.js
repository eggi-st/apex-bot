const { getTicker, placeBuyOrder, placeSellOrder, getOpenOrders, cancelOrder } = require('./exchange');
const { getIndicators } = require('./indicators');
const { getConfig, isDryRun } = require('../config');
const { toFloat, formatIDR } = require('../utils/number');

// Pembulatan harga yang aman untuk semua range | integer untuk harga ≥1 IDR,
// presisi desimal untuk coin sub-rupiah (PEPE, SHIB, dll).
function roundPrice(p) {
  if (!p || p <= 0) return 0;
  if (p >= 1) return Math.round(p);
  const exp = Math.floor(Math.log10(p));        // misal 0.07 → exp = -2
  const factor = Math.pow(10, -exp + 3);        // 10^5 = 100000
  return Math.round(p * factor) / factor;       // 0.07600 → 0.076
}
const { RATES } = require('../utils/fees');
const { atomicWriteJSON } = require('../utils/atomicWrite');
const logger = require('../utils/logger');
const fs = require('fs');
const path = require('path');

const GRID_STATE_PATH = path.join(__dirname, '..', 'data', 'grids.json');

// ─── Persistence ──────────────────────────────────────────────────────────────

function loadGrids() {
  try {
    if (fs.existsSync(GRID_STATE_PATH)) {
      return JSON.parse(fs.readFileSync(GRID_STATE_PATH, 'utf8'));
    }
  } catch (err) { logger.warn(`[grid] File corrupt, reset: ${err.message}`); }
  return {};
}

function saveGrids(grids) {
  try {
    atomicWriteJSON(GRID_STATE_PATH, grids);
  } catch (err) {
    logger.error(`[grid] Save grids gagal: ${err.message}`);
  }
}

// ─── Grid Setup ───────────────────────────────────────────────────────────────

/**
 * Setup grid otomatis berdasarkan volatilitas pair.
 * Pakai ATR untuk menentukan lebar grid yang realistis.
 */
async function setupGrid({ pair, totalCapitalIDR, gridCount = 5, manualLower, manualUpper } = {}) {
  const ticker = await getTicker(pair);
  const currentPrice = ticker.last;

  // BUG-01: currentPrice invalid (0/NaN) menyebabkan range kalkulasi salah atau grid zombie
  if (!currentPrice || currentPrice <= 0 || !isFinite(currentPrice)) {
    throw new Error(`Harga tidak valid untuk ${pair}: ${currentPrice}`);
  }

  let lower, upper;

  if (manualLower && manualUpper) {
    lower = manualLower;
    upper = manualUpper;
  } else {
    // Auto-range berdasarkan ATR × 3 ke bawah dan ke atas
    // BUG-08: getIndicators tidak di-guard → error tidak informatif, atr undefined tidak dicek
    let atr;
    try {
      const ind = await getIndicators(pair, '4h');
      atr = (ind && !ind.error && ind.atr > 0) ? ind.atr : null;
    } catch (err) {
      logger.warn(`[grid] getIndicators gagal untuk ${pair}: ${err.message} | fallback ATR 3%`);
      atr = null;
    }
    atr = atr || currentPrice * 0.03;
    lower = roundPrice(currentPrice - atr * 3);
    upper = roundPrice(currentPrice + atr * 3);
  }

  // Validasi range
  if (lower >= upper) throw new Error(`Range tidak valid: lower ${lower} >= upper ${upper}`);

  // Harga harus di dalam range | jika di luar, semua level jadi buy-only atau sell-only
  if (currentPrice < lower || currentPrice > upper) {
    throw new Error(
      `Harga saat ini ${formatIDR(currentPrice)} di luar range [${formatIDR(lower)}, ${formatIDR(upper)}]. ` +
      `Gunakan range yang mencakup harga sekarang.`
    );
  }

  const gridStep = (upper - lower) / gridCount;
  const capitalPerGrid = totalCapitalIDR / gridCount;

  // Buat level grid
  const levels = [];
  for (let i = 0; i <= gridCount; i++) {
    levels.push(roundPrice(lower + gridStep * i));
  }

  // Stop-loss level: harga yang memicu auto-close grid
  // Default: gridStopLossPercent% di bawah lower
  const config = getConfig();
  const slPct = config.gridStopLossPercent || 0;
  const gridStopLoss = slPct > 0 ? roundPrice(lower * (1 - slPct)) : null;

  const grid = {
    id: `grid_${Date.now()}`,
    pair,
    lower,
    upper,
    gridCount,
    gridStep,
    capitalPerGrid,
    totalCapital: totalCapitalIDR,
    levels,
    orders: [],
    status: 'active',
    createdAt: new Date().toISOString(),
    currentPrice,
    totalProfit: 0,
    completedCycles: 0,
    gridStopLoss,   // null = disabled
  };

  if (gridStopLoss) {
    logger.info(
      `[grid] Setup ${pair}: range ${formatIDR(lower)}|${formatIDR(upper)} | ` +
      `${gridCount} levels | step ${formatIDR(gridStep)} | SL @ ${formatIDR(gridStopLoss)}`
    );
  } else {
    logger.info(
      `[grid] Setup ${pair}: range ${formatIDR(lower)}|${formatIDR(upper)} | ` +
      `${gridCount} levels | step ${formatIDR(gridStep)}`
    );
  }

  // Tempatkan buy orders di semua level di bawah harga saat ini
  await placeGridOrders(grid, currentPrice);

  const grids = loadGrids();
  grids[grid.id] = grid;
  saveGrids(grids);

  return grid;
}

async function placeGridOrders(grid, currentPrice) {
  const buyLevels = grid.levels.filter((l) => l < currentPrice);
  const capitalPerOrder = grid.capitalPerGrid;

  if (!buyLevels.length) {
    logger.warn(`[grid] ${grid.pair}: tidak ada level buy di bawah harga ${currentPrice}, grid akan idle sampai harga turun`);
    return;
  }

  for (const price of buyLevels) {
    if (isDryRun) {
      const orderId = `dry_grid_${Date.now()}_${price}`;
      grid.orders.push({
        orderId,
        type: 'buy',
        price,
        capitalIDR: capitalPerOrder,
        status: 'open',
        createdAt: new Date().toISOString(),
      });
      logger.info(`[grid][DRY-RUN] BUY limit ${grid.pair} @ ${formatIDR(price)} | ${formatIDR(capitalPerOrder)}`);
      continue;
    }

    try {
      const result = await placeBuyOrder({
        pair: grid.pair,
        amountIDR: capitalPerOrder,
        orderType: 'limit',
        limitPrice: price,
      });
      grid.orders.push({
        orderId: result.orderId,
        type: 'buy',
        price,
        capitalIDR: capitalPerOrder,
        status: 'open',
        createdAt: new Date().toISOString(),
      });
      logger.info(`[grid] BUY limit ${grid.pair} @ ${formatIDR(price)} | ID: ${result.orderId}`);
    } catch (err) {
      logger.error(`[grid] Gagal place buy @ ${price}: ${err.message}`);
    }
  }
}

// ─── Grid Monitor ─────────────────────────────────────────────────────────────

let _monitorGridsRunning = false;
async function monitorGrids({ notify = null } = {}) {
  // Guard concurrent invocation | manager + screener cycles bisa overlap
  if (_monitorGridsRunning) {
    logger.warn('[grid] monitorGrids sudah berjalan, skip');
    return;
  }
  _monitorGridsRunning = true;
  try {
    const grids = loadGrids();
    const activeGrids = Object.values(grids).filter((g) => g.status === 'active');

    if (!activeGrids.length) return;

    for (const grid of activeGrids) {
      try {
        await monitorGrid(grid, grids, notify);
      } catch (err) {
        logger.error(`[grid] Monitor ${grid.pair} error: ${err.message}`);
      }
    }
  } finally {
    _monitorGridsRunning = false;
  }
}

async function monitorGrid(grid, grids, notify = null) {
  const ticker = await getTicker(grid.pair);
  const currentPrice = ticker.last;

  // BUG-01: currentPrice invalid → SL check 0 < gridStopLoss bisa trigger penutupan grid salah
  if (!currentPrice || currentPrice <= 0 || !isFinite(currentPrice)) {
    logger.warn(`[grid] ${grid.pair}: harga tidak valid (${currentPrice}) | skip monitor tick ini`);
    return;
  }

  grid.currentPrice = currentPrice;

  // ── Grid stop-loss: tutup otomatis jika harga jatuh di bawah SL level ──────
  if (grid.gridStopLoss && currentPrice < grid.gridStopLoss) {
    logger.warn(
      `[grid] STOP-LOSS triggered ${grid.pair}: ` +
      `harga ${formatIDR(currentPrice)} < SL ${formatIDR(grid.gridStopLoss)} ` +
      `(lower=${formatIDR(grid.lower)}) | menutup grid`
    );
    if (notify) {
      notify(
        `🔴 GRID STOP-LOSS: *${grid.pair}*\n` +
        `Harga: ${formatIDR(currentPrice)} < SL ${formatIDR(grid.gridStopLoss)}\n` +
        `Total profit grid: ${formatIDR(grid.totalProfit)} | Cycles: ${grid.completedCycles}\n` +
        `Grid ditutup otomatis.`
      ).catch(() => {});
    }
    try {
      await closeGrid(grid.id);
    } catch (err) {
      logger.error(`[grid] Gagal auto-close grid setelah SL: ${err.message}`);
    }
    // Reload grids setelah close agar status tersimpan
    const updated = loadGrids();
    if (updated[grid.id]) grids[grid.id] = updated[grid.id];
    return; // jangan proses fill
  }

  // Cek apakah harga keluar dari range (atas) | informational only
  if (currentPrice > grid.upper) {
    logger.warn(`[grid] ${grid.pair} di atas range! Harga: ${formatIDR(currentPrice)} | Upper: ${formatIDR(grid.upper)}`);
  }

  if (isDryRun) {
    await simulateGridFills(grid, currentPrice);
  } else {
    await checkRealGridFills(grid, currentPrice);
  }

  // Trim orders | simpan hanya 100 order terakhir yang sudah filled + semua yang masih open
  // Mencegah grids.json membengkak setelah ratusan siklus
  const openOrders   = grid.orders.filter((o) => o.status === 'open');
  const filledOrders = grid.orders.filter((o) => o.status !== 'open');
  if (filledOrders.length > 100) {
    grid.orders = [...filledOrders.slice(-100), ...openOrders];
  }

  grids[grid.id] = grid;
  saveGrids(grids);
}

async function simulateGridFills(grid, currentPrice) {
  // Snapshot sebelum iterasi | push ke grid.orders selama loop tidak boleh diproses di iterasi yang sama
  const snapshot = [...grid.orders];
  for (const order of snapshot) {
    if (order.status !== 'open') continue;

    // Simulasi: buy order terisi kalau harga turun ke level tersebut
    if (order.type === 'buy' && currentPrice <= order.price) {
      // Coins diterima sudah dikurangi buy fee (limit order = maker fee)
      const coinAmount = (order.capitalIDR / order.price) * (1 - RATES.buy.maker);
      order.status = 'filled';
      order.filledAt = new Date().toISOString();
      order.coinAmount = coinAmount;

      const sellPrice = roundPrice(order.price + grid.gridStep);
      grid.orders.push({
        orderId: `dry_grid_sell_${Date.now()}_${sellPrice}`,
        type: 'sell',
        price: sellPrice,
        coinAmount,
        capitalIDR: order.capitalIDR, // simpan untuk hitung profit akurat
        linkedBuyPrice: order.price,
        status: 'open',
        createdAt: new Date().toISOString(),
      });
      logger.info(`[grid][DRY-RUN] Buy filled @ ${formatIDR(order.price)} → Sell placed @ ${formatIDR(sellPrice)}`);
    }

    // Simulasi: sell order terisi kalau harga naik ke level tersebut
    if (order.type === 'sell' && currentPrice >= order.price) {
      if (!order.coinAmount || !order.capitalIDR) {
        logger.warn(`[grid] Sell order ${grid.pair} @ ${order.price} tidak punya coinAmount/capitalIDR, skip`);
        continue;
      }
      order.status = 'filled';
      order.filledAt = new Date().toISOString();

      // Profit = hasil jual bersih - IDR yang dikeluarkan saat beli
      const netProceeds = order.price * order.coinAmount * (1 - RATES.sell.maker);
      const profit = netProceeds - order.capitalIDR;
      grid.totalProfit += profit;
      grid.completedCycles++;

      logger.info(`[grid][DRY-RUN] Sell filled @ ${formatIDR(order.price)} | Cycle profit: ${formatIDR(profit)} | Total: ${formatIDR(grid.totalProfit)}`);

      const refillPrice = order.linkedBuyPrice || roundPrice(order.price - grid.gridStep);
      grid.orders.push({
        orderId: `dry_grid_${Date.now()}_${refillPrice}`,
        type: 'buy',
        price: refillPrice,
        capitalIDR: grid.capitalPerGrid,
        status: 'open',
        createdAt: new Date().toISOString(),
      });
    }
  }
}

async function checkRealGridFills(grid, currentPrice) {
  // Cek status order via exchange
  const openOrders = await getOpenOrders(grid.pair);
  const openOrderIds = new Set(openOrders.map((o) => o.orderId));

  // Snapshot sebelum iterasi | push ke grid.orders selama loop tidak boleh diproses di iterasi yang sama
  const snapshot = [...grid.orders];
  for (const order of snapshot) {
    if (order.status !== 'open') continue;

    // Kalau order tidak ada di exchange lagi → sudah ter-fill
    if (!openOrderIds.has(order.orderId)) {
      order.status = 'filled';
      order.filledAt = new Date().toISOString();

      if (order.type === 'buy') {
        const sellPrice = roundPrice(order.price + grid.gridStep);
        // Coins diterima setelah buy fee (limit = maker)
        const coinAmount = (order.capitalIDR / order.price) * (1 - RATES.buy.maker);
        order.coinAmount = coinAmount;

        try {
          const sellResult = await placeSellOrder({
            pair: grid.pair,
            amountCoin: coinAmount,
            orderType: 'limit',
            limitPrice: sellPrice,
          });
          grid.orders.push({
            orderId: sellResult.orderId,
            type: 'sell',
            price: sellPrice,
            coinAmount,
            capitalIDR: order.capitalIDR,
            linkedBuyPrice: order.price,
            status: 'open',
            createdAt: new Date().toISOString(),
          });
          logger.info(`[grid] Buy filled @ ${formatIDR(order.price)} → Sell @ ${formatIDR(sellPrice)}`);
        } catch (err) {
          logger.error(`[grid] Gagal buat sell order: ${err.message}`);
        }
      }

      if (order.type === 'sell') {
        if (!order.coinAmount || !order.capitalIDR) {
          logger.warn(`[grid] Sell order ${grid.pair} @ ${order.price} tidak punya coinAmount/capitalIDR, skip profit calc`);
        } else {
          // Profit = hasil jual bersih - IDR yang dikeluarkan saat beli
          const netProceeds = order.price * order.coinAmount * (1 - RATES.sell.maker);
          const profit = netProceeds - order.capitalIDR;
          grid.totalProfit += profit;
          grid.completedCycles++;
          logger.info(`[grid] Cycle selesai! Profit: ${formatIDR(profit)} | Total: ${formatIDR(grid.totalProfit)}`);
        }

        // Buat ulang buy order | gunakan linkedBuyPrice jika ada
        const refillPrice = order.linkedBuyPrice || roundPrice(order.price - grid.gridStep);
        if (!refillPrice || refillPrice <= 0) {
          logger.warn(`[grid] Sell order ${grid.pair} tidak punya linkedBuyPrice valid | skip refill`);
        } else {
          try {
            const buyResult = await placeBuyOrder({
              pair: grid.pair,
              amountIDR: grid.capitalPerGrid,
              orderType: 'limit',
              limitPrice: refillPrice,
            });
            grid.orders.push({
              orderId: buyResult.orderId,
              type: 'buy',
              price: refillPrice,
              capitalIDR: grid.capitalPerGrid,
              status: 'open',
              createdAt: new Date().toISOString(),
            });
          } catch (err) {
            logger.error(`[grid] Gagal buat ulang buy order: ${err.message}`);
          }
        }
      }
    }
  }
}

// ─── Grid Management ──────────────────────────────────────────────────────────

async function closeGrid(gridId) {
  const grids = loadGrids();
  const grid = grids[gridId];
  if (!grid) throw new Error(`Grid ${gridId} tidak ditemukan`);

  // Cancel semua open orders
  const openOrders = grid.orders.filter((o) => o.status === 'open');

  if (!isDryRun) {
    for (const order of openOrders) {
      try {
        await cancelOrder(grid.pair, order.orderId, order.type);
        logger.info(`[grid] Cancelled order ${order.orderId}`);
      } catch (err) {
        logger.warn(`[grid] Gagal cancel ${order.orderId}: ${err.message}`);
      }
    }
  }

  grid.status = 'closed';
  grid.closedAt = new Date().toISOString();
  grids[gridId] = grid;
  saveGrids(grids);

  logger.info(`[grid] Grid ${gridId} ditutup. Total profit: ${formatIDR(grid.totalProfit)} | Cycles: ${grid.completedCycles}`);
  return grid;
}

function getActiveGrids() {
  return Object.values(loadGrids()).filter((g) => g.status === 'active');
}

function getGridSummary(grid) {
  // BUG-FIX | guard grid null/undefined, hindari crash di .orders access
  if (!grid || typeof grid !== 'object') return null;
  const orders = Array.isArray(grid.orders) ? grid.orders : [];
  const openOrders = orders.filter((o) => o && o.status === 'open');
  return {
    id: grid.id,
    pair: grid.pair,
    range: `${formatIDR(grid.lower)} | ${formatIDR(grid.upper)}`,
    gridStep: formatIDR(grid.gridStep),
    currentPrice: formatIDR(grid.currentPrice || 0),
    gridStopLoss: grid.gridStopLoss ? formatIDR(grid.gridStopLoss) : 'disabled',
    openOrders: openOrders.length,
    completedCycles: grid.completedCycles,
    totalProfit: grid.totalProfit,
    totalCapital: grid.totalCapital,
    roi: grid.totalCapital > 0 ? ((grid.totalProfit / grid.totalCapital) * 100).toFixed(2) + '%' : '0%',
    status: grid.status,
  };
}

module.exports = { setupGrid, monitorGrids, closeGrid, getActiveGrids, getGridSummary };
