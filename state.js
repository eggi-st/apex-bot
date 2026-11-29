const fs = require('fs');
const path = require('path');
const { calcUnrealizedPnl, calcFeeAdjustedPnl, RATES } = require('./utils/fees');
const { atomicWriteJSON } = require('./utils/atomicWrite');
const logger = require('./utils/logger');

// Breakeven threshold: biaya beli + jual market order (taker+taker)
const BREAKEVEN_FEE_BUFFER = RATES.buy.taker + RATES.sell.taker;

class FatalStateError extends Error {
  constructor(message, context = {}) {
    super(message);
    this.name = 'FatalStateError';
    this.context = context;
  }
}

const STATE_PATH = path.join(__dirname, 'data', 'state.json');

// ─── In-memory state cache (BUG-M6 fix) ──────────────────────────────────────
//
// Problem sebelumnya: loadState() baca disk + JSON.parse setiap 5 detik per posisi.
// Dengan 3 posisi aktif = 36 disk reads/menit | bottleneck di VPS slow disk.
//
// Fix: simpan state di memori. loadState() return cache langsung.
// saveState() update cache DAN tulis ke disk (crash safety tetap terjaga).
// Node.js single-threaded → tidak ada race condition antar read/write.
//
// Dampak: read dari disk = 0/menit setelah startup.
// Write ke disk masih setiap kali saveState() dipanggil (untuk crash safety).

let _stateCache = null;

function loadState() {
  if (_stateCache) return _stateCache;           // in-memory hit | 0 disk I/O
  try {
    if (fs.existsSync(STATE_PATH)) {
      _stateCache = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
      return _stateCache;
    }
  } catch {
    logger.warn('[state] File corrupt, reset ke state kosong');
  }
  _stateCache = { positions: [], cooldowns: {}, sessionLocks: [] };
  return _stateCache;
}

function saveState(state) {
  _stateCache = state;                           // update cache dulu
  try {
    atomicWriteJSON(STATE_PATH, state);          // lalu persist ke disk
  } catch (err) {
    logger.error(`[state] Save gagal: ${err.message}`);
  }
}

/** Paksa reload dari disk (dipakai saat restart/restore backup). */
function invalidateStateCache() {
  _stateCache = null;
}

// ─── Positions ────────────────────────────────────────────────────────────────

function getPositions() {
  return loadState().positions || [];
}

function getPosition(pair) {
  return getPositions().find((p) => p.pair === pair && p.status === 'active') || null;
}

function addPosition({
  pair, strategy, entryPrice, amountCoin, amountIDR,
  stopLoss, takeProfit, orderId, buyFeeType = 'taker', sellFeeType = 'taker',
  indicatorSnapshot = null,
  screenerCycleId = null, candidateRank = null, ruleScore = null,
}) {
  const state = loadState();
  const pos = {
    id: `pos_${Date.now()}`,
    pair,
    strategy,
    entryPrice,
    amountCoin,
    amountIDR,
    buyFeeType,
    sellFeeType,
    stopLoss,
    takeProfit,
    trailingTpActive: false,
    trailingTpPeak: null,
    breakevenActive: false,
    partialTpHit: false,
    tpLadderHit: 0,
    entryTime: new Date().toISOString(),
    status: 'active',
    orderId,
    currentPrice: entryPrice,
    pnlPercent: 0,
    pnlIDR: 0,
    indicatorSnapshot,  // snapshot kondisi pasar saat entry | untuk analitik retroaktif
    screenerCycleId,    // kausal linkage ke screener_decisions.cycle_id
    candidateRank,      // posisi di qualified list (1=primary, 2=fallback#1, ...)
    ruleScore,          // skor rule engine saat dipilih
  };
  state.positions = state.positions || [];
  state.positions.push(pos);
  saveState(state);
  logger.info(`[state] Posisi ditambah: ${pair} @ Rp ${entryPrice}`);
  return pos;
}

function updatePositionPrice(pair, currentPrice) {
  if (!currentPrice || !isFinite(currentPrice) || currentPrice <= 0) return null;
  const state = loadState();
  const pos = (state.positions || []).find((p) => p.pair === pair && p.status === 'active');
  if (!pos) return null;

  pos.currentPrice = currentPrice;
  const unrealized = calcUnrealizedPnl(pos.entryPrice, currentPrice, pos.amountCoin, pos.amountIDR, pos.buyFeeType || 'taker', pos.sellFeeType || 'taker');
  if (unrealized && isFinite(unrealized.pnlPercent) && isFinite(unrealized.pnlIDR)) {
    pos.pnlPercent = unrealized.pnlPercent;
    pos.pnlIDR     = unrealized.pnlIDR;
  }

  // Update trailing TP peak
  if (pos.trailingTpActive && currentPrice > (pos.trailingTpPeak || 0)) {
    pos.trailingTpPeak = currentPrice;
  }

  saveState(state);
  return pos;
}

function activateTrailingTp(pair, currentPrice) {
  const state = loadState();
  const pos = (state.positions || []).find((p) => p.pair === pair && p.status === 'active');
  if (!pos) return;
  pos.trailingTpActive = true;
  // Gunakan harga live yang dikirim caller, bukan harga dari disk yang bisa sudah stale
  pos.trailingTpPeak = currentPrice || pos.currentPrice;
  saveState(state);
}

function activateBreakeven(pair) {
  const state = loadState();
  const pos = (state.positions || []).find((p) => p.pair === pair && p.status === 'active');
  if (!pos || pos.breakevenActive) return;
  pos.breakevenActive = true;
  // SL = 0 karena pnlPercent sudah fee-adjusted | true breakeven.
  pos.stopLoss = 0;
  saveState(state);
  logger.info(`[state] Breakeven aktif ${pair} | SL dipindah ke 0.00% (fee-adjusted breakeven)`);
}

function closePosition(pair, exitPrice, exitOrderId) {
  const state = loadState();
  const pos = (state.positions || []).find((p) => p.pair === pair && p.status === 'active');
  if (!pos) return null;

  // BUG-01: guard exitPrice <= 0 | closePosition dengan harga 0 menghasilkan PnL -100% tersimpan ke disk
  if (!exitPrice || exitPrice <= 0) {
    logger.error(`[state] closePosition ${pair}: exitPrice tidak valid (${exitPrice}) | fallback ke entryPrice`);
    exitPrice = pos.entryPrice; // cegah PnL corrupt, akurasi mungkin berkurang tapi lebih baik dari NaN
  }
  pos.status = 'closed';
  pos.exitPrice = exitPrice;
  pos.exitOrderId = exitOrderId;
  pos.exitTime = new Date().toISOString();
  const realized = calcFeeAdjustedPnl(pos.entryPrice, exitPrice, pos.amountCoin, pos.amountIDR, pos.buyFeeType || 'taker', pos.sellFeeType || 'taker');
  pos.pnlPercent = realized.pnlPercent;
  pos.pnlIDR     = realized.pnlIDR;

  saveState(state);
  logger.info(`[state] Posisi ditutup: ${pair} | PnL: ${(pos.pnlPercent * 100).toFixed(2)}%`);
  return pos;
}

/**
 * Tutup sebagian posisi (partial TP / scale-out).
 * Mengurangi amountCoin dan amountIDR sesuai fraction, lalu mengaktifkan trailing TP
 * agar sisa posisi berjalan otomatis.
 *
 * @param {string} pair
 * @param {number} fraction   - bagian yang dijual (0.5 = jual 50%)
 * @param {number} exitPrice  - harga fill aktual
 * @param {string} exitOrderId
 * @returns {object|null}     - posisi setelah partial close
 */
/**
 * @param {object} [opts]
 * @param {boolean} [opts.activateTrailing=true]     - aktifkan trailing TP setelah partial close
 * @param {boolean} [opts.markPartialHit=true]       - set pos.partialTpHit = true
 * @param {boolean} [opts.incrementTpLadderHit=false] - BUG-C2 FIX: increment tpLadderHit dalam
 *   saveState yang SAMA dengan partial close. Sebelumnya dilakukan via markLadderTierHit() terpisah
 *   → jika crash di antara dua saveState, tier tidak tercatat → tier yang sama bisa fire dua kali.
 */
function partialClosePosition(pair, fraction, exitPrice, exitOrderId, {
  activateTrailing = true, markPartialHit = true, incrementTpLadderHit = false,
  executionId = null, tpLevel = null,
  actualAmountCoin = null,  // actual fill dari exchange; null → fallback ke fraction-based
} = {}) {
  const state = loadState();
  const pos = (state.positions || []).find((p) => p.pair === pair && p.status === 'active');
  if (!pos) return null;

  // EX3: invariant — amountCoin must be positive before any partial close
  if (!(pos.amountCoin > 0)) {
    const ctx = { pair, amountCoin: pos.amountCoin, fraction, exitPrice, executionId, tpLevel, entryTime: pos.entryTime };
    logger.error(`[state] INVARIANT_VIOLATION amountCoin=${pos.amountCoin} pair=${pair} executionId=${executionId} tpLevel=${tpLevel}`);
    throw new FatalStateError(`partialClosePosition: amountCoin tidak valid (${pos.amountCoin}) untuk ${pair}`, ctx);
  }

  // Gunakan actual fill dari exchange jika tersedia, fallback ke intent (fraction-based).
  // TP ladder: setiap tier independen — tier N+1 pakai remaining aktual setelah tier N,
  // bukan original size. Partial fill di tier N otomatis ter-reflect di baseline tier N+1.
  // Caller wajib implementasi alert sendiri untuk partial fill signifikan (>5%); state
  // layer hanya enforce correctness, tidak punya akses ke Telegram.
  const rawActual = (actualAmountCoin != null && actualAmountCoin > 0) ? actualAmountCoin : null;
  // Cap di pos.amountCoin — defensive terhadap precision quirk exchange (rare, documented
  // di beberapa exchange saat fill sedikit melebihi order karena rounding).
  const soldCoin  = rawActual != null ? Math.min(rawActual, pos.amountCoin) : pos.amountCoin * fraction;
  if (rawActual != null && rawActual > pos.amountCoin) {
    logger.warn(`[state] partialClose ${pair}: actual (${rawActual}) > position (${pos.amountCoin}) — capped ke ${pos.amountCoin}`);
  }
  // soldIDR proporsional dengan coin yang terjual — amountIDR adalah cost basis (bukan
  // mark-to-market), hanya diubah di partialClosePosition dan addPosition, tidak di updatePositionPrice.
  const soldIDR = pos.amountIDR * (soldCoin / pos.amountCoin);

  // EX3: post-computation guard — result must not go negative (fraction validated in executor, but defense-in-depth)
  if (pos.amountCoin - soldCoin < 0) {
    const ctx = { pair, amountCoin: pos.amountCoin, soldCoin, fraction, exitPrice, executionId, tpLevel, entryTime: pos.entryTime };
    logger.error(`[state] INVARIANT_VIOLATION amountCoin_result=${pos.amountCoin - soldCoin} pair=${pair} executionId=${executionId}`);
    throw new FatalStateError(`partialClosePosition: hasil amountCoin negatif (${pos.amountCoin - soldCoin}) untuk ${pair}`, ctx);
  }

  // Akumulasi PnL fee-adjusted porsi yang dijual, untuk saldo virtual dry-run.
  // closePosition nanti hanya menghitung PnL sisa posisi, jadi porsi partial harus tercatat terpisah.
  const realizedPartial = calcFeeAdjustedPnl(
    pos.entryPrice, exitPrice, soldCoin, soldIDR,
    pos.buyFeeType || 'taker', pos.sellFeeType || 'taker'
  );
  const prevPartialPnl = Number(pos.realizedPartialPnlIDR);
  pos.realizedPartialPnlIDR = (Number.isFinite(prevPartialPnl) ? prevPartialPnl : 0) + (realizedPartial.pnlIDR || 0);

  pos.amountCoin         = pos.amountCoin - soldCoin;
  pos.amountIDR          = pos.amountIDR  - soldIDR;
  pos.partialTpExitPrice = exitPrice;
  pos.partialTpOrderId   = exitOrderId;
  pos.partialTpTime      = new Date().toISOString();

  if (markPartialHit) pos.partialTpHit = true;

  if (activateTrailing) {
    pos.trailingTpActive = true;
    pos.trailingTpPeak   = exitPrice;
  }

  // BUG-C2 FIX: increment ladder tier dalam saveState yang sama dengan partial close.
  // Ini memastikan kedua perubahan (amountCoin/IDR berkurang + tpLadderHit naik) ditulis atomik.
  if (incrementTpLadderHit) {
    pos.tpLadderHit = (pos.tpLadderHit ?? 0) + 1;
  }

  saveState(state);
  logger.info(
    `[state] Partial close: ${pair} | ${(fraction * 100).toFixed(0)}% sold @ Rp ${exitPrice}` +
    ` | Sisa: ${pos.amountCoin.toFixed(8)} coin` +
    (activateTrailing ? ', trailing TP aktif' : '') +
    (incrementTpLadderHit ? ` | ladder tier ${pos.tpLadderHit}` : '')
  );
  return pos;
}

function markLadderTierHit(pair) {
  const state = loadState();
  const pos = (state.positions || []).find((p) => p.pair === pair && p.status === 'active');
  if (!pos) return;
  pos.tpLadderHit = (pos.tpLadderHit ?? 0) + 1;
  saveState(state);
  logger.info(`[state] Ladder tier hit: ${pair} | total tiers hit: ${pos.tpLadderHit}`);
}

// ─── Exit Condition Checks ────────────────────────────────────────────────────

function checkExitConditions(pos, config) {
  const reasons = [];
  // BUG-FIX | guard null/undefined pos supaya tidak crash di null.entryTime access
  if (!pos || typeof pos !== 'object') return reasons;
  if (!config || typeof config !== 'object') return reasons;
  if (!pos.entryTime) return reasons;
  const entryMs = new Date(pos.entryTime).getTime();
  if (isNaN(entryMs)) return reasons;
  const holdMinutes = (Date.now() - entryMs) / 60000;
  const holdHours = holdMinutes / 60;

  // Stop Loss (pakai pos.stopLoss yang bisa sudah digeser ke breakeven)
  //
  // Saat breakeven aktif (slThreshold=0 fee-adjusted):
  //   - Kita ingin exit jika harga turun KEMBALI ke titik impas atau lebih rendah.
  //   - Buffer NEGATIF kecil (-0.001 = -0.1%) mencegah terpicu oleh jitter harga minor
  //     tepat di garis 0% (false trigger karena floating point atau spread kecil).
  //   - Artinya: exit jika pnlPercent <= -0.1%, bukan tepat di 0%.
  //     Selisih kecil ini jauh lebih baik dari BUG sebelumnya yang pakai
  //     -BREAKEVEN_FEE_BUFFER*0.5 = -0.316% (terlalu lebar).
  // BUG-03: undefined ?? undefined = undefined | pnlPercent <= undefined selalu false → SL tidak pernah terpicu
  const slThreshold = pos.stopLoss ?? config.stopLoss ?? -Infinity;
  const slEffective = pos.breakevenActive
    ? slThreshold - 0.001   // -0.1% noise buffer | mencegah false trigger di tepat 0%
    : slThreshold;
  if (pos.pnlPercent <= slEffective) {
    // Bedakan BREAKEVEN_STOP (protection success | exit di ~0%) vs STOP_LOSS asli (rugi).
    // User & AI butuh tahu konteks: BE hit bukan kegagalan, tapi proteksi yang bekerja.
    const trigger = pos.breakevenActive ? 'BREAKEVEN_STOP' : 'STOP_LOSS';
    const reasonText = pos.breakevenActive
      ? `Breakeven hit: PnL ${(pos.pnlPercent * 100).toFixed(2)}% | SL sudah di-geser ke entry, posisi keluar di ~0% (protection bekerja)`
      : `PnL ${(pos.pnlPercent * 100).toFixed(2)}% melewati SL ${(slThreshold * 100).toFixed(2)}%`;
    reasons.push({ trigger, reason: reasonText });
  }

  // TP Ladder | N-tier scale out (dicek sebelum legacy PARTIAL_TP)
  // Setiap tier dieksekusi satu per satu sesuai urutan roi naik.
  const tpLadder = config.tpLadder;
  if (Array.isArray(tpLadder) && tpLadder.length > 0) {
    // Guard tpLadderHit invalid (NaN/negatif/non-number).
    // Clamp ke tpLadder.length (semua tier dianggap selesai) daripada reset ke 0,
    // karena reset ke 0 berisiko eksekusi tier pertama ulang (double partial sell).
    let nextTierIdx = pos.tpLadderHit;
    if (typeof nextTierIdx !== 'number' || !Number.isFinite(nextTierIdx) || nextTierIdx < 0) {
      logger.warn(`[state] tpLadderHit tidak valid (${pos.tpLadderHit}) pada ${pos.pair} | clamp ke ${tpLadder.length} (skip sisa tier)`);
      nextTierIdx = tpLadder.length;
    }
    if (nextTierIdx < tpLadder.length) {
      const tier = tpLadder[nextTierIdx];
      // Extra guard | kalau tier somehow falsy (corrupt config), skip
      if (tier && pos.pnlPercent >= (tier.roi ?? 0)) {
        const isLastTier = nextTierIdx === tpLadder.length - 1;
        reasons.push({
          trigger  : 'LADDER_TP',
          reason   : `TP Ladder ${nextTierIdx + 1}/${tpLadder.length}: PnL +${(pos.pnlPercent * 100).toFixed(2)}% >= ${((tier.roi ?? 0) * 100).toFixed(2)}%`,
          tierIndex: nextTierIdx,
          tierNum  : nextTierIdx + 1,
          totalTiers: tpLadder.length,
          fraction : tier.fraction ?? 0.5,
          isLastTier,
        });
      }
    }
  } else if (config.partialTpEnabled && !pos.partialTpHit) {
    // Legacy Partial Take Profit | hanya aktif saat tpLadder tidak dikonfigurasi
    const ptpTrigger = config.partialTpTrigger ?? 0.05;
    if (pos.pnlPercent >= ptpTrigger) {
      reasons.push({ trigger: 'PARTIAL_TP', reason: `Partial TP: PnL +${(pos.pnlPercent * 100).toFixed(2)}% mencapai trigger ${(ptpTrigger * 100).toFixed(2)}%` });
    }
  }

  // ROI Table | exit lebih awal berdasarkan waktu hold.
  // Selalu dicek terlepas dari trailing TP aktif atau tidak — ROI table adalah time-based exit
  // yang harus bisa override trailing jika target waktu+profit sudah terpenuhi.
  // Karena ROI_TABLE diinsert sebelum TRAILING_TP di reasons array, ROI table menang saat keduanya trigger.
  if (config.roiTable?.length) {
    // BUG-FIX | filter entry null/invalid sebelum process, hindari crash di r.minutes
    const applicable = config.roiTable
      .filter((r) => r && typeof r === 'object' && typeof r.minutes === 'number' && holdMinutes >= r.minutes)
      .sort((a, b) => b.minutes - a.minutes)[0];
    if (applicable && pos.pnlPercent >= applicable.roi) {
      reasons.push({ trigger: 'ROI_TABLE', reason: `ROI table: +${(pos.pnlPercent * 100).toFixed(2)}% setelah ${holdMinutes.toFixed(0)} menit (target: ${(applicable.roi * 100).toFixed(1)}%)` });
    }
  }

  // Take Profit flat (hanya jika ROI table tidak berlaku)
  // BUG-02: undefined ?? undefined = undefined | pnlPercent >= undefined selalu false → TP tidak pernah terpicu
  const tpThreshold = pos.takeProfit ?? config.takeProfit ?? Infinity;
  if (!pos.trailingTpActive && !reasons.find((r) => r.trigger === 'ROI_TABLE') && pos.pnlPercent >= tpThreshold) {
    reasons.push({ trigger: 'TAKE_PROFIT', reason: `PnL ${(pos.pnlPercent * 100).toFixed(2)}% mencapai TP ${(tpThreshold * 100).toFixed(2)}%` });
  }

  // Trailing TP
  // BUG-04: NaN disimpan di trailingTpPeak (dari state corrupt) | NaN > 0 = false → OK, tapi isFinite lebih eksplisit
  if (pos.trailingTpActive && pos.trailingTpPeak > 0 && isFinite(pos.trailingTpPeak) && pos.currentPrice != null) {
    const dropFromPeak = (pos.currentPrice - pos.trailingTpPeak) / pos.trailingTpPeak;
    if (dropFromPeak <= -(config.trailingTpRetracement ?? 0.025)) {
      reasons.push({ trigger: 'TRAILING_TP', reason: `Trailing TP: turun ${(Math.abs(dropFromPeak) * 100).toFixed(2)}% dari peak` });
    }
  }

  // Max Hold Duration
  if (holdHours >= config.maxHoldDurationHours) {
    reasons.push({ trigger: 'MAX_HOLD', reason: `Hold ${holdHours.toFixed(1)} jam melebihi batas ${config.maxHoldDurationHours} jam` });
  }

  return reasons;
}

// ─── Cooldowns ────────────────────────────────────────────────────────────────

function addCooldown(pair, durationMinutes = 60) {
  const state = loadState();
  state.cooldowns = state.cooldowns || {};
  state.cooldowns[pair] = new Date(Date.now() + durationMinutes * 60000).toISOString();
  saveState(state);
}

function isInCooldown(pair) {
  const state = loadState();
  const until = (state.cooldowns || {})[pair];
  if (!until) return false;
  return new Date(until).getTime() > Date.now();
}

// ─── Session Locks ────────────────────────────────────────────────────────────
//
// DESAIN: Ada dua jenis lock yang dipakai:
//
//  1. sessionLocks (disimpan ke disk, di-reset tiap screener cycle)
//     → dipakai place_buy_order agar pasangan yang sama tidak dibeli 2x
//       dalam satu siklus screener.
//
//  2. _pairExecutionLocks (IN-MEMORY ONLY, tidak pernah disimpan ke disk)
//     → dipakai place_sell_order / place_partial_sell untuk cegah double-sell
//       saat exit-poller dan manager cycle berjalan bersamaan.
//     → Otomatis bersih saat server restart | tidak bisa "stuck" antar-restart.
//
// Bug sebelumnya: place_sell_order memakai sessionLocks (persisted). Jika sell
// gagal sebelum unlock (crash, exception tak tertangkap), lock tersimpan di disk
// dan SEMUA upaya sell berikutnya di-DITOLAK selamanya sampai server di-restart
// dan state.json diedit manual.

// Map: pair → { lockedAt, type, triggerSource, executionId }
const _pairExecutionLocks = new Map(); // in-memory only

function lockPair(pair, meta = {}) {
  // Sell/execution locks → in-memory Map (tidak disimpan ke disk)
  // Return true kalau acquired, false kalau sudah dikunci.
  if (_pairExecutionLocks.has(pair)) return false;
  const lockedAt = Date.now();
  _pairExecutionLocks.set(pair, { lockedAt, ...meta });
  logger.debug(
    `[state] PAIR_LOCK_ACQUIRED pair=${pair} executionId=${meta.executionId || '-'} type=${meta.type || '-'} src=${meta.triggerSource || '-'}`
  );
  return true;
}

function unlockPair(pair, meta = {}) {
  if (!_pairExecutionLocks.has(pair)) {
    logger.warn(`[state] unlockPair pair=${pair} sudah tidak terkunci (double-unlock atau lock tidak pernah acquired)`);
    return;
  }
  const lockData = _pairExecutionLocks.get(pair);
  const durationMs = lockData?.lockedAt ? Date.now() - lockData.lockedAt : -1;
  _pairExecutionLocks.delete(pair);
  logger.debug(
    `[state] PAIR_LOCK_RELEASED pair=${pair} executionId=${meta.executionId || lockData?.executionId || '-'} durationMs=${durationMs} outcome=${meta.outcome || '-'}`
  );
}

function isLocked(pair) {
  return _pairExecutionLocks.has(pair);
}

function getActiveLocks() {
  return Array.from(_pairExecutionLocks.entries()).map(([pair, meta]) => ({ pair, ...meta }));
}

// Screener session locks | disimpan ke disk agar tidak beli pair yang sama
// dua kali dalam satu siklus screener.
function addSessionLock(pair) {
  const state = loadState();
  state.sessionLocks = state.sessionLocks || [];
  if (!state.sessionLocks.includes(pair)) {
    state.sessionLocks.push(pair);
    saveState(state);
  }
}

function isSessionLocked(pair) {
  return (loadState().sessionLocks || []).includes(pair);
}

function clearSessionLocks() {
  // Hapus semua screener session locks dari disk
  const state = loadState();
  state.sessionLocks = [];
  saveState(state);
  // CATATAN: _pairExecutionLocks TIDAK dihapus di sini | bisa wipe lock sell yang sedang berjalan.
  // Gunakan clearExecutionLocksOnStartup() hanya saat proses pertama kali start.
}

function clearExecutionLocksOnStartup() {
  _pairExecutionLocks.clear();
}

// ─── Daily Loss Circuit Breaker ───────────────────────────────────────────────

function getTodayKey() {
  // WIB = UTC+7
  const wib = new Date(Date.now() + 7 * 3600000);
  return wib.toISOString().slice(0, 10); // 'YYYY-MM-DD'
}

function getDailyLoss() {
  const state = loadState();
  const today = getTodayKey();
  return state.dailyLoss?.[today] || 0;
}

function recordDailyLoss(pnlIDR) {
  // Catat semua P&L (positif dan negatif) agar net P&L harian akurat.
  // BUG-2 FIX: sebelumnya guard `if (pnlIDR >= 0) return` mencegah win
  // meng-offset loss → circuit breaker tidak bisa pulih dalam hari yang sama.
  const state = loadState();
  const today = getTodayKey();
  state.dailyLoss = state.dailyLoss || {};
  state.dailyLoss[today] = (state.dailyLoss[today] || 0) + pnlIDR;
  // Hapus data lama (>7 hari)
  for (const key of Object.keys(state.dailyLoss)) {
    if (key < new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10)) {
      delete state.dailyLoss[key];
    }
  }
  saveState(state);
}

function isDailyLossLimitHit(limitIDR) {
  if (!limitIDR || limitIDR <= 0) return false;
  // Hanya terpicu saat net loss | Math.abs() salah karena bisa terpicu di hari profit besar
  return getDailyLoss() <= -limitIDR;
}

// ─── StoplossGuard ────────────────────────────────────────────────────────────

function recordStoplossHit(pair) {
  const state = loadState();
  state.stoplossLog = state.stoplossLog || [];
  state.stoplossLog.push({ pair, time: new Date().toISOString() });
  // Trim | simpan max 100 entri terakhir
  if (state.stoplossLog.length > 100) state.stoplossLog.splice(0, state.stoplossLog.length - 100);
  saveState(state);
}

function isStoplossGuardActive(maxHits = 3, windowHours = 1) {
  if (maxHits <= 0) return false; // 0 = disabled
  const state = loadState();
  const log = state.stoplossLog || [];
  const cutoff = Date.now() - windowHours * 3600000;
  const recentHits = log.filter((e) => new Date(e.time).getTime() > cutoff);
  return recentHits.length >= maxHits;
}

function getStoplossGuardStatus(maxHits = 3, windowHours = 1) {
  if (maxHits <= 0) return { hits: 0, maxHits, windowHours, active: false };
  const state = loadState();
  const log = state.stoplossLog || [];
  const cutoff = Date.now() - windowHours * 3600000;
  const recent = log.filter((e) => new Date(e.time).getTime() > cutoff);
  return { hits: recent.length, maxHits, windowHours, active: recent.length >= maxHits };
}

// ─── Equity Curve Protection ──────────────────────────────────────────────────

/**
 * Hitung total ekuitas saat ini = saldo IDR + nilai posisi terbuka (coin × currentPrice).
 *
 * Equity peak HARUS pakai total equity, bukan saldo IDR saja:
 * - Saat user deploy 500k IDR ke koin, bal.idr turun 500k tapi coin_value naik 500k → equity stabil.
 * - Sebelumnya peak hanya track bal.idr → setelah deploy, currentBalance < peak → drawdown
 *   protection triggered palsu meski equity sebenarnya tidak turun.
 *
 * Fallback ke entryPrice kalau currentPrice belum diupdate (posisi baru atau stream offline).
 */
function getTotalEquity(balanceIDR) {
  // BUG-FIX | coerce balanceIDR ke number, hindari string concat ("string" + 0 = "string0")
  // Bila balance API somehow return string atau NaN, fallback ke 0.
  const idr = typeof balanceIDR === 'number' && Number.isFinite(balanceIDR) ? balanceIDR : 0;
  const positions = (loadState().positions || []).filter((p) => p.status === 'active');
  const coinValue = positions.reduce((sum, p) => {
    const px = p.currentPrice || p.entryPrice || 0;
    const qty = p.amountCoin || 0;
    return sum + (px * qty);
  }, 0);
  return idr + coinValue;
}

function recordEquityPeak(balanceIDR) {
  const state = loadState();
  const equity = getTotalEquity(balanceIDR);
  if (!state.equityPeak || equity > state.equityPeak) {
    state.equityPeak = equity;
    saveState(state);
  }
  return state.equityPeak;
}

function isEquityCurveDown(currentBalance, drawdownLimit) {
  if (!drawdownLimit || drawdownLimit <= 0) return false;
  const state = loadState();
  const peak = state.equityPeak;
  if (!peak || peak <= 0) return false;
  // Bandingkan TOTAL equity (IDR + nilai koin) ke peak | bukan saldo IDR saja
  const equity = getTotalEquity(currentBalance);
  return (peak - equity) / peak >= drawdownLimit;
}

function getEquityPeak() {
  return loadState().equityPeak || 0;
}

function getEquityCurveStatus() {
  const state = loadState();
  return { peak: state.equityPeak || 0 };
}

module.exports = {
  getPositions,
  getPosition,
  addPosition,
  updatePositionPrice,
  activateTrailingTp,
  activateBreakeven,
  closePosition,
  partialClosePosition,
  markLadderTierHit,
  checkExitConditions,
  addCooldown,
  isInCooldown,
  lockPair,
  unlockPair,
  isLocked,
  getActiveLocks,
  addSessionLock,
  isSessionLocked,
  clearSessionLocks,
  clearExecutionLocksOnStartup,
  getDailyLoss,
  recordDailyLoss,
  isDailyLossLimitHit,
  recordStoplossHit,
  isStoplossGuardActive,
  getStoplossGuardStatus,
  recordEquityPeak,
  getEquityPeak,
  isEquityCurveDown,
  getEquityCurveStatus,
  getTotalEquity,
  invalidateStateCache,
  FatalStateError,
};
