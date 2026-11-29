const express = require('express');
const router = express.Router();
const { getConfig, loadUserConfig, getDefaults, updateConfig, isDryRun, PROFILES, VALID_PROFILES, getActiveProfile } = require('../config');
const { getPositions, getPosition, clearSessionLocks, getDailyLoss, isDailyLossLimitHit, getActiveLocks } = require('../state');
const { getCategoryWithMeta } = require('../utils/category');

// Attach category info ke position/trade object | supaya frontend tidak perlu
// round-trip lookup terpisah untuk setiap item.
function enrichWithCategory(item) {
  if (!item || !item.pair) return item;
  try {
    const meta = getCategoryWithMeta(item.pair);
    return { ...item, category: meta.category, categorySource: meta.source };
  } catch {
    return item;
  }
}
function enrichManyWithCategory(items) {
  return Array.isArray(items) ? items.map(enrichWithCategory) : items;
}
const { getRecent: getRecentDecisions, getTotalCount: getDecisionsCount, invalidateCache: invalidateDecisionCache } = require('../decision-log');
const { getStats, getTradeHistory, getTradeHistoryCount } = require('../lessons');
const { getActiveGrids, getGridSummary, closeGrid } = require('../tools/grid');
const { runAgent, runCommandDirect } = require('../agent');
const { executeTool } = require('../tools/executor');
const logger = require('../utils/logger');

// Simpan ref ke wsBroadcast agar bisa dipakai di routes
let broadcast = () => {};
function setBroadcast(fn) { broadcast = fn; }

// ─── Status & Portfolio ───────────────────────────────────────────────────────

router.get('/status', (req, res) => {
  const positions = getPositions().filter((p) => p.status === 'active');
  const config = getConfig();
  const dailyLoss = getDailyLoss();
  const circuitBreakerHit = isDailyLossLimitHit(config.dailyLossLimitIDR);
  res.json({
    ok: true,
    dryRun: isDryRun,
    positions: positions.length,
    maxPositions: config.maxPositions,
    paused: req.app.locals.appState?.paused || false,
    dailyLossIDR: dailyLoss,
    dailyLossLimitIDR: config.dailyLossLimitIDR || 0,
    circuitBreakerHit,
    minBalanceReserve: config.minBalanceReserve || 50000,
  });
});

router.get('/positions', (req, res) => {
  const positions = getPositions().filter((p) => p.status === 'active');
  res.json({ ok: true, data: enrichManyWithCategory(positions) });
});

router.get('/positions/all', (req, res) => {
  res.json({ ok: true, data: enrichManyWithCategory(getPositions()) });
});

router.get('/balance', async (req, res) => {
  try {
    const { getBalance } = require('../tools/exchange');
    const bal = await getBalance();
    res.json({ ok: true, data: bal });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

router.get('/reconcile', async (req, res) => {
  if (isDryRun) return res.json({ ok: true, dryRun: true, data: [], message: 'Dry run | posisi simulasi, tidak ada coin nyata di Indodax.' });
  try {
    const { reconcilePositions } = require('../tools/exchange');
    const positions = getPositions().filter((p) => p.status === 'active');
    if (!positions.length) return res.json({ ok: true, data: [], message: 'Tidak ada posisi aktif' });
    const results = await reconcilePositions(positions);
    res.json({ ok: true, data: results });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

router.get('/stats', (req, res) => {
  res.json({ ok: true, data: getStats() });
});

router.get('/trade-history', (req, res) => {
  const limit  = Math.min(parseInt(req.query.limit)  || 20, 200);   // cap di 200 per request
  const offset = Math.max(parseInt(req.query.offset) || 0, 0);
  // Optional filter
  const outcome = req.query.outcome || null;
  const pair    = req.query.pair    || null;

  const rows  = getTradeHistory(limit, { offset, outcome, pair });
  const total = getTradeHistoryCount({ outcome, pair });

  res.json({
    ok: true,
    data: enrichManyWithCategory(rows),
    meta: {
      total,
      offset,
      limit,
      hasMore: (offset + rows.length) < total,
    },
  });
});

// Endpoint kategori | dipakai frontend untuk lookup tanpa per-pair API call.
// Return: { manualMapping, validCategories, defaultCategory }
router.get('/categories', (req, res) => {
  try {
    const fs = require('fs');
    const path = require('path');
    const CATEGORIES_PATH = path.join(__dirname, '..', 'data', 'pair-categories.json');
    const AUTO_PATH       = path.join(__dirname, '..', 'data', 'pair-categories-auto.json');
    const { VALID_CATEGORIES, DEFAULT_CATEGORY } = require('../utils/category');

    let manual = {};
    let auto   = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(CATEGORIES_PATH, 'utf8'));
      for (const [k, v] of Object.entries(parsed)) {
        if (!k.startsWith('_')) manual[k] = v;
      }
    } catch {}
    try {
      if (fs.existsSync(AUTO_PATH)) auto = JSON.parse(fs.readFileSync(AUTO_PATH, 'utf8'));
    } catch {}

    res.json({
      ok: true,
      data: {
        manual,
        auto,
        validCategories: VALID_CATEGORIES,
        defaultCategory: DEFAULT_CATEGORY,
      },
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/history', (req, res) => {
  const count  = Math.min(parseInt(req.query.count)  || 5, 100);   // cap di 100 per request
  const offset = Math.max(parseInt(req.query.offset) || 0, 0);
  const rows   = getRecentDecisions(count, offset);
  const total  = getDecisionsCount();
  res.json({
    ok: true,
    data: rows,
    meta: {
      total,
      offset,
      count,
      hasMore: (offset + rows.length) < total,
    },
  });
});

router.get('/lessons', (req, res) => {
  const fs = require('fs');
  const path = require('path');
  try {
    const raw = fs.readFileSync(path.join(__dirname, '..', 'data', 'lessons.json'), 'utf8');
    const { lessons } = JSON.parse(raw);
    res.json({ ok: true, data: lessons || [] });
  } catch {
    res.json({ ok: true, data: [] });
  }
});

router.get('/pnl-calendar', (req, res) => {
  try {
    // Pakai getTradeHistory() agar membaca dari SQLite (setelah migrasi),
    // bukan baca disk JSON langsung yang hanya punya data sebelum migrasi.
    const tradeHistory = getTradeHistory(2000);

    // Aggregate per hari (WIB: closedAt atau exitTime)
    const byDay = {};
    for (const t of tradeHistory) {
      const dateRaw = t.closedAt || t.exitTime;
      if (!dateRaw) continue;
      const day = dateRaw.slice(0, 10); // 'YYYY-MM-DD'
      if (!byDay[day]) byDay[day] = { pnlIDR: 0, trades: 0, wins: 0 };
      byDay[day].pnlIDR  += t.pnlIDR || 0;
      byDay[day].trades  += 1;
      byDay[day].wins    += (t.pnlIDR || 0) > 0 ? 1 : 0;
    }

    const data = Object.entries(byDay).map(([date, d]) => ({ date, ...d }));
    res.json({ ok: true, data });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─── Config ───────────────────────────────────────────────────────────────────

router.get('/config', (req, res) => {
  const userCfg = loadUserConfig();
  res.json({ ok: true, data: getConfig(), defaults: getDefaults(), mutations: userCfg._mutations || {} });
});

router.post('/config', (req, res) => {
  // BUG-FIX | guard req.body undefined (no Content-Type atau body kosong)
  if (!req.body || typeof req.body !== 'object') {
    return res.status(400).json({ ok: false, error: 'Body request kosong atau invalid JSON' });
  }
  const { key, value } = req.body;
  if (!key || value === undefined) return res.json({ ok: false, error: 'key dan value wajib diisi' });
  try {
    const stringKeys = ['model', 'sumopodModel', 'sumopodFallbackModel', 'openrouterModel', 'fallbackModel', 'exchange', 'exitStrategyMode', 'signalWeightsFormat'];
    const arrayKeys  = ['whitelistPairs', 'blacklistPairs', 'noEntryHoursWIB', 'roiTable', 'correlationGroups', 'tpLadder', 'strategyProfiles'];
    const boolKeys   = ['atrDynamicSlTp', 'partialTpEnabled', 'limitOrderEntry', 'enableFundingRate', 'equityCurveCheckInDryRun', 'notifyMarketHealthChange', 'equityBasedSizing', 'entrySetupEnabled', 'stochRsiEnabled', 'pairRegimeEnabled', 'bbPercentBEnabled', 'antiPumpFilterEnabled', 'regimeEntryRulesEnabled', 'mtfConfirmEnabled', 'crashGuardRelStrengthEnabled'];

    // Bounds untuk nilai numerik yang bisa berbahaya jika diset sembarangan
    const numericBounds = {
      stopLoss              : { min: -0.50, max: -0.001 },
      takeProfit            : { min: 0.001, max: 1.0 },
      trailingTpTrigger     : { min: 0.001, max: 0.5 },
      trailingTpRetracement : { min: 0.001, max: 0.2 },
      maxDeploymentIDR      : { min: 10000, max: 100000000 },
      minDeploymentIDR      : { min: 10000, max: 10000000 },
      minBalanceReserve     : { min: 0,     max: 10000000 },
      maxPositions          : { min: 1,     max: 20 },
      maxHoldDurationHours  : { min: 1,     max: 720 },
      minEntryScore         : { min: 1,     max: 15 },
      stochRsiOversold      : { min: 0,     max: 50 },
      stochRsiOverbought    : { min: 50,    max: 100 },
      antiPumpLookbackBars  : { min: 1,     max: 48 },
      antiPumpMaxReturn     : { min: 0.01,  max: 0.50 },
      antiPumpMaxPercentB   : { min: 0.5,   max: 1 },
      sidewaysPercentBMin   : { min: 0,     max: 0.5 },
      sidewaysPercentBMax   : { min: 0.3,   max: 1 },
      trendPullbackPercentBMax: { min: 0.1, max: 1 },
      crashGuardRsi         : { min: 20,    max: 50 },
      crashGuardRsBars      : { min: 1,     max: 48 },
      crashGuardRsMin       : { min: 0,     max: 0.20 },
      crashGuardMaxPercentB : { min: 0,     max: 0.5 },
      dailyLossLimitIDR     : { min: 0,     max: 100000000 },
      dailyLossLimitPct     : { min: 0,     max: 0.5 },
      equityCurveDrawdownLimit : { min: 0,  max: 0.9 },
    };

    let parsed;
    if (boolKeys.includes(key)) {
      parsed = value === true || value === 'true';
    } else if (Array.isArray(value) || arrayKeys.includes(key)) {
      parsed = typeof value === 'string' ? JSON.parse(value) : value;
    } else if (typeof value === 'string' && !stringKeys.includes(key)) {
      parsed = parseFloat(value);
      if (!isFinite(parsed)) {
        return res.json({ ok: false, error: `${key} harus berupa angka valid` });
      }
    } else {
      parsed = value;
    }

    if (typeof parsed === 'number' && numericBounds[key]) {
      const { min, max } = numericBounds[key];
      if (parsed < min || parsed > max) {
        return res.json({ ok: false, error: `${key} harus antara ${min} dan ${max}` });
      }
    }

    // Cross-validation: minDeploymentIDR tidak boleh melebihi maxDeploymentIDR
    if (key === 'minDeploymentIDR' || key === 'maxDeploymentIDR') {
      const cfg = getConfig();
      const minVal = key === 'minDeploymentIDR' ? parsed : cfg.minDeploymentIDR;
      const maxVal = key === 'maxDeploymentIDR' ? parsed : cfg.maxDeploymentIDR;
      if (minVal != null && maxVal != null && minVal > maxVal) {
        return res.json({ ok: false, error: `minDeploymentIDR (${minVal}) tidak boleh lebih besar dari maxDeploymentIDR (${maxVal})` });
      }
    }

    // Cross-validation: ATR Dynamic SL/TP + TP Ladder boleh aktif bersamaan
    // HANYA jika atrTpMin sudah di-set di atas tier terakhir ladder.
    // Jika atrTpMin > last tier → ATR TP tidak akan pernah memotong ladder → aman.
    if (key === 'atrDynamicSlTp' && parsed === true) {
      const cfg = getConfig();
      const ladder = cfg.tpLadder;
      if (Array.isArray(ladder) && ladder.length > 0) {
        const lastTierRoi = ladder[ladder.length - 1].roi;
        const atrTpFloor  = cfg.atrTpMin ?? 0.12;
        if (atrTpFloor <= lastTierRoi) {
          return res.json({ ok: false, error: `ATR Dynamic SL/TP tidak bisa diaktifkan: atrTpMin (${(atrTpFloor * 100).toFixed(1)}%) harus lebih besar dari tier terakhir TP Ladder (${(lastTierRoi * 100).toFixed(1)}%). Naikkan atrTpMin terlebih dahulu.` });
        }
      }
    }
    if (key === 'tpLadder' && Array.isArray(parsed) && parsed.length > 0) {
      const cfg = getConfig();
      if (cfg.atrDynamicSlTp === true) {
        const lastTierRoi = parsed[parsed.length - 1].roi;
        const atrTpFloor  = cfg.atrTpMin ?? 0.12;
        if (atrTpFloor <= lastTierRoi) {
          return res.json({ ok: false, error: `TP Ladder tier terakhir (${(lastTierRoi * 100).toFixed(1)}%) harus lebih kecil dari atrTpMin (${(atrTpFloor * 100).toFixed(1)}%) saat ATR Dynamic SL/TP aktif. Turunkan tier terakhir atau naikkan atrTpMin.` });
        }
      }
    }

    // Validasi strategyProfiles: object per kategori, nilai field harus angka
    if (key === 'strategyProfiles') {
      if (typeof parsed !== 'object' || Array.isArray(parsed) || parsed === null)
        return res.json({ ok: false, error: 'strategyProfiles harus berupa object' });
      const numericFields = [
        'stopLoss', 'takeProfit', 'breakevenTrigger',
        'trailingTpTrigger', 'trailingTpRetracement', 'maxHoldDurationHours',
        'partialTpTrigger', 'partialTpFraction',
        'atrSlMultiplier', 'atrTpMultiplier',
        'atrSlMin', 'atrSlMax', 'atrTpMin', 'atrTpMax',
      ];
      const boolFields  = ['atrDynamicSlTp', 'partialTpEnabled'];
      const arrayFields = ['tpLadder', 'roiTable'];
      for (const [cat, profile] of Object.entries(parsed)) {
        if (!profile || typeof profile !== 'object')
          return res.json({ ok: false, error: `strategyProfiles.${cat} harus berupa object` });
        for (const [field, val] of Object.entries(profile)) {
          if (arrayFields.includes(field)) {
            if (!Array.isArray(val))
              return res.json({ ok: false, error: `strategyProfiles.${cat}.${field} harus berupa array` });
          } else if (boolFields.includes(field)) {
            if (typeof val !== 'boolean')
              return res.json({ ok: false, error: `strategyProfiles.${cat}.${field} harus berupa boolean` });
          } else if (numericFields.includes(field) && (typeof val !== 'number' || !isFinite(val))) {
            return res.json({ ok: false, error: `strategyProfiles.${cat}.${field} harus berupa angka valid` });
          }
        }
      }
    }

    // Validasi format tpLadder: array of {roi, fraction}, roi naik, fraction 0–1
    if (key === 'tpLadder') {
      if (!Array.isArray(parsed)) return res.json({ ok: false, error: 'tpLadder harus berupa array' });
      for (let i = 0; i < parsed.length; i++) {
        const t = parsed[i];
        if (typeof t.roi !== 'number' || !isFinite(t.roi) || t.roi <= 0)
          return res.json({ ok: false, error: `tpLadder[${i}].roi harus angka positif (misal 0.05 = 5%)` });
        if (typeof t.fraction !== 'number' || t.fraction <= 0 || t.fraction >= 1)
          return res.json({ ok: false, error: `tpLadder[${i}].fraction harus antara 0 dan 1 (exclusive)` });
        if (i > 0 && t.roi <= parsed[i - 1].roi)
          return res.json({ ok: false, error: `tpLadder[${i}].roi harus lebih besar dari tier sebelumnya (urutan naik)` });
      }
    }

    updateConfig(key, parsed);
    broadcast({ type: 'config_updated', key, value });
    res.json({ ok: true });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─── Market Data ──────────────────────────────────────────────────────────────

router.get('/ticker/:pair', async (req, res) => {
  try {
    const { getTicker, getOrderBook } = require('../tools/exchange');
    // BUG-A6 FIX: replace('-','/') hanya replace kemunculan pertama. Pakai regex global.
    const pair = req.params.pair.replace(/-/g, '/');
    const [ticker, ob] = await Promise.all([getTicker(pair), getOrderBook(pair)]);
    res.json({ ok: true, data: { ...ticker, spread: ob.spread } });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

router.get('/chart/:pair', async (req, res) => {
  try {
    const { getIndicators } = require('../tools/indicators');
    // BUG-A6 FIX: regex global replace
    const pair = req.params.pair.replace(/-/g, '/');
    const timeframe = req.query.tf || '1h';
    const ind = await getIndicators(pair, timeframe);
    res.json({ ok: true, data: ind });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

router.get('/pairs', async (req, res) => {
  try {
    const { discoverPairs } = require('../tools/screening');
    const pairs = await discoverPairs();
    res.json({ ok: true, data: pairs.slice(0, 30) });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─── Agent Actions ────────────────────────────────────────────────────────────

let _screenRunning = false;
router.post('/screen', async (req, res) => {
  // Cek kedua flag: _screenRunning (API-level) DAN appState.isRunning (scheduler-level)
  // Agar tidak double-run jika cron dan manual button terpicu bersamaan
  if (_screenRunning || req.app.locals.appState?.isRunning) {
    return res.json({ ok: false, error: 'Screener sudah berjalan' });
  }
  res.json({ ok: true, message: 'Screener dimulai' });
  _screenRunning = true;
  const appState = req.app.locals.appState;
  if (appState) appState.isRunning = true;  // BUG-SC5: cegah cron overlap selama API screen berjalan
  clearSessionLocks();
  try {
    broadcast({ type: 'agent_start', role: 'SCREENER' });
    const result = await runAgent('SCREENER');
    broadcast({ type: 'agent_done', role: 'SCREENER', result });
  } catch (err) {
    broadcast({ type: 'agent_error', role: 'SCREENER', error: err.message });
  } finally {
    _screenRunning = false;
    if (appState) appState.isRunning = false;
  }
});

let _manageRunning = false;
router.post('/manage', async (req, res) => {
  if (_manageRunning) return res.json({ ok: false, error: 'Manager sudah berjalan' });
  res.json({ ok: true, message: 'Manager dimulai' });
  _manageRunning = true;
  try {
    broadcast({ type: 'agent_start', role: 'MANAGER' });
    const result = await runAgent('MANAGER');
    broadcast({ type: 'agent_done', role: 'MANAGER', result });
  } catch (err) {
    broadcast({ type: 'agent_error', role: 'MANAGER', error: err.message });
  } finally {
    _manageRunning = false;
  }
});

router.post('/ask', async (req, res) => {
  // BUG-A5 FIX: req.body bisa undefined jika request tanpa Content-Type: application/json
  if (!req.body || typeof req.body !== 'object') {
    return res.status(400).json({ ok: false, error: 'Body request kosong atau bukan JSON' });
  }
  const { message } = req.body;
  if (!message) return res.json({ ok: false, error: 'message wajib diisi' });
  try {
    broadcast({ type: 'agent_start', role: 'GENERAL' });
    const result = await runCommandDirect(message);
    broadcast({ type: 'agent_done', role: 'GENERAL', result });
    res.json({ ok: true, result });
  } catch (err) {
    broadcast({ type: 'agent_error', role: 'GENERAL', error: err.message });
    res.json({ ok: false, error: err.message });
  }
});

// ─── Trading ──────────────────────────────────────────────────────────────────

router.post('/buy', async (req, res) => {
  if (!req.body || typeof req.body !== 'object') return res.status(400).json({ ok: false, error: 'Body request kosong atau invalid JSON' });
  const { pair, amount_idr, reasoning, stop_loss_percent, take_profit_percent } = req.body;
  if (!pair || !amount_idr || !reasoning) {
    return res.json({ ok: false, error: 'pair, amount_idr, dan reasoning wajib diisi' });
  }
  // Strict numeric validation | Number() reject "100 abc", parseFloat() accept it
  const parsedAmount = Number(amount_idr);
  if (!isFinite(parsedAmount) || parsedAmount <= 0) {
    return res.json({ ok: false, error: 'amount_idr harus berupa angka positif' });
  }
  try {
    const config = getConfig();
    const result = await executeTool('place_buy_order', {
      pair,
      amount_idr: parsedAmount,
      strategy: 'MANUAL_WEB',
      stop_loss_percent: stop_loss_percent || config.stopLoss,
      take_profit_percent: take_profit_percent || config.takeProfit,
      reasoning,
    }, 'GENERAL');
    broadcast({ type: 'trade', action: 'buy', pair, result });
    res.json({ ok: true, result });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

router.post('/sell', async (req, res) => {
  if (!req.body || typeof req.body !== 'object') return res.status(400).json({ ok: false, error: 'Body request kosong atau invalid JSON' });
  const { pair, reason } = req.body;
  if (!pair) return res.json({ ok: false, error: 'pair wajib diisi' });
  try {
    const result = await executeTool('place_sell_order', {
      pair,
      reason: reason || 'MANUAL_WEB',
      attribution: { source: 'manual_web', fallback: false, confirmAgeMs: null },
    }, 'GENERAL');
    // BUG-A3 FIX: executeTool mengembalikan string 'DITOLAK: ...' saat validasi gagal — bukan throw.
    // Sebelumnya: { ok: true, result: 'DITOLAK: ...' } diterima client sebagai sukses.
    if (typeof result === 'string' && result.startsWith('DITOLAK:')) {
      return res.json({ ok: false, error: result });
    }
    broadcast({ type: 'trade', action: 'sell', pair, result });
    res.json({ ok: true, result });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─── Bot Control ──────────────────────────────────────────────────────────────

// ─── Grid Trading ─────────────────────────────────────────────────────────────

router.get('/grids', (req, res) => {
  try {
    const grids = getActiveGrids().map((g) => getGridSummary(g));
    res.json({ ok: true, data: grids });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post('/grids', async (req, res) => {
  // BUG-A1 FIX: validasi input sebelum pass ke executeTool
  const { pair, total_capital_idr, grid_count, lower_price, upper_price, reasoning } = req.body || {};
  if (!pair || typeof pair !== 'string') return res.json({ ok: false, error: 'pair wajib diisi (string)' });
  if (!total_capital_idr || Number(total_capital_idr) <= 0) return res.json({ ok: false, error: 'total_capital_idr harus angka positif' });
  if (!reasoning) return res.json({ ok: false, error: 'reasoning wajib diisi' });
  try {
    const result = await executeTool('setup_grid', { pair, total_capital_idr, grid_count, lower_price, upper_price, reasoning }, 'GENERAL');
    // executeTool mengembalikan string 'DITOLAK: ...' untuk validasi gagal | bukan throw
    if (typeof result === 'string' && result.startsWith('DITOLAK:')) {
      return res.json({ ok: false, error: result });
    }
    broadcast({ type: 'grid_created', pair });
    res.json({ ok: true, result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.delete('/grids/:id', async (req, res) => {
  try {
    const result = await executeTool('close_grid', { grid_id: req.params.id }, 'GENERAL');
    broadcast({ type: 'grid_closed', id: req.params.id });
    res.json({ ok: true, result });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ─── Backtest ─────────────────────────────────────────────────────────────────

router.post('/backtest', async (req, res) => {
  const { pair, days, tf, stop_loss, take_profit, min_score } = req.body;
  if (!pair) return res.json({ ok: false, error: 'pair wajib diisi' });

  const VALID_TF = ['15m', '30m', '1h', '4h', '1d'];
  const parsedDays = parseInt(days) || 30;
  const parsedTf   = tf || '1h';
  if (parsedDays < 1 || parsedDays > 365)   return res.json({ ok: false, error: 'days harus antara 1–365' });
  if (!VALID_TF.includes(parsedTf))          return res.json({ ok: false, error: `tf harus salah satu dari: ${VALID_TF.join(', ')}` });

  const sl = stop_loss   != null ? parseFloat(stop_loss)   : null;
  const tp = take_profit != null ? parseFloat(take_profit) : null;
  if (sl !== null && (sl < 0.1 || sl > 50)) return res.json({ ok: false, error: 'stop_loss harus antara 0.1%–50%' });
  if (tp !== null && (tp < 0.1 || tp > 100)) return res.json({ ok: false, error: 'take_profit harus antara 0.1%–100%' });

  try {
    const { runBacktest } = require('../tools/backtest');
    const result = await runBacktest({
      pair      : pair.replace(/-/g, '/'), // BUG-A6 FIX: regex global
      days      : parsedDays,
      tf        : parsedTf,
      stopLoss  : sl != null ? sl / 100 : undefined,
      takeProfit: tp != null ? tp / 100 : undefined,
      minScore  : Math.min(Math.max(parseInt(min_score) || 3, 1), 15),
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

router.post('/backtest/learn', async (req, res) => {
  const { trades, stats, pair } = req.body || {};
  if (!trades || !trades.length) return res.json({ ok: false, error: 'Tidak ada trade untuk dipelajari' });
  try {
    const { learnFromBacktest } = require('../lessons');
    const result = learnFromBacktest(trades, { pair: pair || stats?.pair || '?', stats: stats || {} });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

router.get('/backtest/top-pairs', async (req, res) => {
  const n = Math.min(parseInt(req.query.n) || 10, 30);
  try {
    const { getTopPairsByVolume } = require('../tools/backtest');
    const { pairs, meta } = await getTopPairsByVolume(n);
    res.json({ ok: true, pairs, meta });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

router.post('/backtest/auto', async (req, res) => {
  const { pairs, days, tf, sl_values, tp_values, score_values } = req.body;
  if (!pairs || !pairs.length) return res.json({ ok: false, error: 'pairs wajib diisi' });
  try {
    const { runAutoBacktest } = require('../tools/backtest');
    const slValues    = (sl_values    || [5, 7, 10]).map(Number).filter(n => n > 0 && n < 100).slice(0, 8);
    const tpValues    = (tp_values    || [10, 12, 15]).map(Number).filter(n => n > 0 && n < 100).slice(0, 8);
    const scoreValues = (score_values || [3, 4]).map(Number).filter(n => n >= 1 && n <= 10).slice(0, 5);
    const safePairs   = pairs.filter((p) => typeof p === 'string' && p.length > 0).slice(0, 20);
    if (!slValues.length || !tpValues.length || !scoreValues.length)
      return res.json({ ok: false, error: 'Nilai SL/TP/skor tidak valid' });
    logger.info(`[backtest/auto] ${safePairs.length} pairs × ${slValues.length} SL × ${tpValues.length} TP × ${scoreValues.length} score = ${safePairs.length * slValues.length * tpValues.length * scoreValues.length} kombinasi`);
    const results = await runAutoBacktest({
      pairs: safePairs,
      days      : parseInt(days) || 30,
      tf        : tf || '1h',
      slValues,
      tpValues,
      scoreValues,
    });
    res.json({ ok: true, results, total: results.length });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

router.get('/market-health', async (req, res) => {
  try {
    const { getMarketHealth, invalidateCache } = require('../tools/marketHealth');
    if (req.query.refresh === '1') invalidateCache();
    const health = await getMarketHealth();
    res.json({ ok: true, data: health });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

router.post('/lessons/repair', (req, res) => {
  try {
    const { cleanupLessons, getStats } = require('../lessons');
    const result = cleanupLessons();
    const stats  = getStats();
    res.json({ ok: true, ...result, lessonCount: stats.lessonCount });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

// ─── Trading Profiles ─────────────────────────────────────────────────────────

const _PROFILE_META = {
  balanced: { label: 'Default',           desc: 'Semua pakai nilai standar config.js. Cocok untuk kondisi pasar normal.',                                               warning: null },
  stabil:   { label: 'Konservatif',      desc: 'Filter ketat, circuit breaker sensitif, LLM konservatif. Cocok untuk modal kecil atau pasar sideways/bearish.',      warning: null },
  dryrun:   { label: 'Dry Run / Test',   desc: 'Maksimalkan frekuensi trade simulasi agar Darwinian weights cepat belajar. Circuit breaker & cooldown dilonggarkan karena tidak ada uang nyata bergerak.', warning: 'Profile ini TIDAK otomatis aktifkan DRY_RUN. Wajib set DRY_RUN=true di .env untuk blokir order nyata ke Indodax.' },
  agresif:  { label: 'Agresif',          desc: 'TP Ladder nonaktif, trailing TP penuh, filter lebih longgar. Cocok untuk bull market kuat dan pengguna berpengalaman.', warning: 'Variance equity lebih tinggi — aktifkan saat pasar sedang uptrend kuat.' },
};

const _PROFILE_KEY_LABELS = {
  maxPositions:              'Maks Posisi',
  equityCurveDrawdownLimit:  'Equity Drawdown Limit',
  stoplossGuardMaxHits:      'SL Guard (maks hits)',
  dailyLossLimitIDR:         'Daily Loss Limit',
  minEntryScore:             'Min Entry Score',
  minVolume24hIDR:           'Min Volume 24h',
  maxSpread:                 'Maks Spread',
  maxVolumeSpike:            'Maks Volume Spike',
  maxDailyPriceChange:       'Maks Price Change',
  maxDailyPriceDrop:         'Maks Price Drop',
  minMarketCapUSD:           'Min Market Cap',
  cooldownAfterSlMinutes:    'Cooldown setelah SL',
  cooldownAfterTpMinutes:    'Cooldown setelah TP',
  noEntryHoursWIB:           'Jam Blokir WIB',
  autoBlacklistMinTrades:    'Blacklist Min Trade',
  autoBlacklistMaxWinRate:   'Blacklist Max Win Rate',
  temperature:               'LLM Temperature',
  tpLadder:                  'TP Ladder',
  trailingTpTrigger:         'Trailing TP Trigger',
  trailingTpRetracement:     'Trailing TP Retracement',
  maxHoldDurationHours:      'Maks Hold (jam)',
};

// Profile yang hanya boleh aktif saat DRY_RUN=true
const _DRY_RUN_ONLY_PROFILES = new Set(['dryrun']);

router.get('/profiles', (req, res) => {
  const defaults = getDefaults();
  let   active   = getActiveProfile();

  // Auto-revert: jika profile yang aktif butuh DRY_RUN tapi bot sedang live, paksa ke balanced
  if (_DRY_RUN_ONLY_PROFILES.has(active) && !isDryRun) {
    try { updateConfig('activeProfile', 'balanced'); } catch { /* ignore */ }
    active = 'balanced';
    logger.warn('[profiles] activeProfile "dryrun" direset ke "balanced" — bot dalam mode live trading');
  }

  const result   = {};
  for (const name of VALID_PROFILES) {
    const changes = Object.entries(PROFILES[name]).map(([key, to]) => ({
      key,
      label: _PROFILE_KEY_LABELS[key] || key,
      from:  defaults[key],
      to,
    }));
    result[name] = {
      ...(_PROFILE_META[name] || { label: name, desc: '', warning: null }),
      changes,
      requiresDryRun: _DRY_RUN_ONLY_PROFILES.has(name),
    };
  }
  res.json({ ok: true, active, dryRunMode: isDryRun, profiles: result });
});

router.post('/profiles/activate', (req, res) => {
  const { profile } = req.body || {};
  if (!profile) return res.json({ ok: false, error: 'Field "profile" wajib diisi' });
  if (_DRY_RUN_ONLY_PROFILES.has(profile) && !isDryRun) {
    return res.json({ ok: false, error: 'Profile "dryrun" hanya bisa diaktifkan saat DRY_RUN=true di .env. Bot sedang dalam mode live trading.' });
  }
  try {
    updateConfig('activeProfile', profile);
    broadcast({ type: 'config_updated', key: 'activeProfile', value: profile });
    res.json({ ok: true, active: profile });
  } catch (err) {
    res.json({ ok: false, error: err.message });
  }
});

router.get('/screener-decisions', (req, res) => {
  const { getRecentScreenerDecisions, getScreenerDecisionStats } = require('../utils/db');
  const limit = Math.min(parseInt(req.query.limit) || 20, 100);
  const rows  = getRecentScreenerDecisions(limit);
  const stats = getScreenerDecisionStats(14);
  res.json({ ok: true, data: rows, stats });
});

router.post('/decisions/clear-cache', (req, res) => {
  invalidateDecisionCache();
  res.json({ ok: true, message: 'Decision log cache di-invalidate. Next read akan baca dari disk.' });
});

router.get('/locks', (req, res) => {
  const locks = getActiveLocks();
  const now = Date.now();
  res.json({
    ok: true,
    data: locks.map((l) => ({
      ...l,
      ageMs: l.lockedAt ? now - l.lockedAt : -1,
    })),
  });
});

router.post('/pause', (req, res) => {
  if (req.app.locals.appState) req.app.locals.appState.paused = true;
  broadcast({ type: 'bot_paused' });
  res.json({ ok: true });
});

router.post('/resume', (req, res) => {
  if (req.app.locals.appState) req.app.locals.appState.paused = false;
  broadcast({ type: 'bot_resumed' });
  res.json({ ok: true });
});

module.exports = { router, setBroadcast };
