/**
 * bot/scheduler.js | Shared bot scheduler untuk index.js dan server.js.
 *
 * FIX BUG-3: Sebelumnya index.js dan server.js masing-masing punya salinan
 * exit poller yang INDEPENDEN (variabel _processingPairs, _trailingConfirm,
 * _streamUnsubs terpisah). Jika keduanya aktif bersamaan, bisa terjadi double-sell.
 *
 * Fix: Semua state scheduler ada di sini (satu instance per proses).
 * index.js dan server.js cukup memanggil createScheduler() dan start().
 *
 * Penggunaan:
 *   const { createScheduler } = require('./bot/scheduler');
 *   const sched = createScheduler({ appState, broadcast });
 *   await sched.start();
 *   // saat shutdown:
 *   sched.stop();
 */

'use strict';

const cron       = require('node-cron');
const priceStream = require('../utils/priceStream');
const logger     = require('../utils/logger');
const { sleep }  = require('../utils/retry');

const { getConfig, isDryRun }          = require('../config');
const { resolveExitConfig }            = require('../utils/resolveExitConfig');
const { setNotifier: setCategoryNotifier } = require('../utils/category');
const { setNotifier: setMarketHealthNotifier } = require('../tools/marketHealth');
const { runAgent }                      = require('../agent');
const {
  getPositions, updatePositionPrice, checkExitConditions,
  activateTrailingTp, activateBreakeven, clearSessionLocks,
  markLadderTierHit, getActiveLocks,
} = require('../state');
const { executeTool }                   = require('../tools/executor');
const { getTicker }                     = require('../tools/exchange');
const { monitorGrids }                  = require('../tools/grid');
const { getStats }                      = require('../lessons');
const { getBalance }                    = require('../tools/exchange');
const { recordEquityPeak }              = require('../state');
const { createBackup, pruneOldBackups } = require('../scripts/backup');
const { scanBBSqueeze, formatSqueezeForTelegram } = require('../tools/squeeze');

/**
 * Factory | buat satu instance scheduler per proses.
 *
 * @param {object}   opts
 * @param {object}   opts.appState    - { paused, isRunning } | di-mutasi dari Telegram
 * @param {function} [opts.broadcast] - WebSocket broadcast (opsional, hanya dari server.js)
 * @param {function} [opts.notify]    - Telegram notify (opsional, untuk laporan & alert)
 * @param {number}   [opts.startDelayMs] - delay sebelum screener pertama (default 0)
 */
function createScheduler({ appState, broadcast = null, notify = null, startDelayMs = 0 }) {
  // BUG-SC1: pastikan semua flag mutex punya nilai awal yang pasti (caller mungkin tidak set)
  appState.isRunning      = appState.isRunning      ?? false;
  appState.managerBusy    = appState.managerBusy    ?? false;
  appState.squeezeRunning = appState.squeezeRunning ?? false;

  const _emit = broadcast || (() => {});  // no-op jika tidak ada WebSocket

  // Inject notify ke category helper supaya telegram notif dikirim saat
  // bot menemukan pair baru yang belum di-mapping manual.
  if (notify) setCategoryNotifier(notify);
  // Inject notify ke market health untuk pause start/end notification.
  if (notify) setMarketHealthNotifier(notify);

  // ── State EXIT POLLER | satu per proses, tidak duplikasi ─────────────────
  /** pair → { triggeredAt, positionId } | pending trailing TP confirmation */
  const _trailingConfirmPending = new Map();
  const TRAILING_CONFIRM_MS     = 10000; // 10 detik konfirmasi sebelum eksekusi

  /** pair → { triggeredAt, positionId } | pending breakeven confirmation */
  const _breakevenConfirmPending = new Map();
  const BREAKEVEN_CONFIRM_MS     = 10000; // 10 detik | cukup untuk filter noise, tidak terlalu lama di pair volatil

  /** pair → fungsi unsubscribe priceStream */
  const _streamUnsubs = new Map();

  /** Lock agar satu pair tidak diproses paralel di exit poller */
  const _processingPairs = new Set();

  /** Pair yang sudah dapat notifikasi breakeven | reset saat posisi tutup */
  const _notifiedBreakeven = new Set();

  /** Timestamp screener start terakhir | guard double-run startup vs cron */
  let _lastScreenerStartAt = 0;
  const MIN_SCREENER_GAP_MS = 60 * 1000; // min 60 detik antar screener cycle

  /** Cooldown notifikasi screener block | { reason: lastSentMs } agar tidak spam */
  const _screenerBlockNotified = new Map();
  const SCREENER_BLOCK_COOLDOWN_MS = 4 * 3600 * 1000; // 4 jam

  /** Cooldown alert lock stuck | { pair: lastSentMs } — alert 1x per pair per 10 menit */
  const _lockStuckNotified = new Map();
  const LOCK_STUCK_ALERT_COOLDOWN_MS = 10 * 60 * 1000; // 10 menit

  /** cronTask[] | untuk cleanup saat stop() */
  const _cronTasks = [];

  /** Counter screener cycles | untuk trigger squeeze setiap N cycle */
  let _squeezeCounter = 0;
  /** BUG-L3 FIX: simpan ref setTimeout squeeze agar bisa di-cancel saat stop() */
  let _squeezeTimer = null;

  // ── Exit poller | dipanggil setiap tick harga dari priceStream ──────────

  async function _onPriceTick(price, pair) {
    if (appState.paused)            return;
    if (_processingPairs.has(pair)) return;
    _processingPairs.add(pair);

    try {
      const rawConfig = getConfig();
      const config    = resolveExitConfig(pair, rawConfig);
      const updated   = updatePositionPrice(pair, price);
      if (!updated) {
        // Posisi sudah tutup | unsubscribe otomatis
        _unsubscribePair(pair);
        return;
      }

      // Broadcast update harga ke dashboard (hanya server.js)
      _emit({ type: 'position_update', data: updated });

      // Breakeven confirmation window (10 detik)
      // Setelah BE aktif (dari disk), kirim notifikasi sekali
      if (updated.breakevenActive && !_notifiedBreakeven.has(pair)) {
        _breakevenConfirmPending.delete(pair); // sudah aktif, bersihkan pending
        _notifiedBreakeven.add(pair);
        const pnlPct = (updated.pnlPercent * 100).toFixed(2);
        const msg = `🛡 Breakeven aktif: *${pair}*\nSL dipindah ke harga entry (${isDryRun ? '[DRY-RUN] ' : ''}0%)\nPnL saat ini: +${pnlPct}%`;
        logger.info(`[exit-poll] Breakeven notifikasi dikirim: ${pair}`);
        if (notify) Promise.resolve(notify(msg)).catch(() => {});
      } else if (!updated.breakevenActive) {
        // Pakai resolved config supaya breakevenTrigger per-kategori (kalau mode aktif)
        const breakevenTrigger = config.breakevenTrigger ?? 0.025;
        if (updated.pnlPercent >= breakevenTrigger) {
          // Harga di atas threshold | mulai atau lanjutkan penghitungan
          const pending = _breakevenConfirmPending.get(pair);
          if (!pending || pending.positionId !== updated.id) {
            _breakevenConfirmPending.set(pair, { triggeredAt: Date.now(), positionId: updated.id });
            logger.info(`[exit-poll] Breakeven pending ${pair} @ pnl +${(updated.pnlPercent * 100).toFixed(2)}% | konfirmasi dalam ${BREAKEVEN_CONFIRM_MS / 1000}s`);
          } else if (Date.now() - pending.triggeredAt >= BREAKEVEN_CONFIRM_MS) {
            // Sudah 10 detik di atas threshold | aktifkan
            _breakevenConfirmPending.delete(pair);
            activateBreakeven(pair);
            logger.info(`[exit-poll] Breakeven dikonfirmasi ${pair} setelah ${BREAKEVEN_CONFIRM_MS / 1000}s | SL dipindah ke 0%`);
          }
        } else {
          // Harga turun kembali di bawah threshold | reset pending
          if (_breakevenConfirmPending.has(pair)) {
            _breakevenConfirmPending.delete(pair);
            logger.info(`[exit-poll] Breakeven pending dibatalkan ${pair} | harga turun ke ${(updated.pnlPercent * 100).toFixed(2)}%`);
          }
        }
      }

      // Aktifkan trailing TP jika threshold tercapai.
      // Saat tpLadder aktif: hanya aktifkan setelah SEMUA tier ladder selesai.
      const _ladder = config.tpLadder;
      const _ladderEnabled = Array.isArray(_ladder) && _ladder.length > 0;
      const _ladderComplete = !_ladderEnabled || (updated.tpLadderHit ?? 0) >= _ladder.length;
      if (!updated.trailingTpActive && _ladderComplete && updated.pnlPercent >= (config.trailingTpTrigger ?? 0.08)) {
        activateTrailingTp(pair, price);
        logger.info(`[exit-poll] Trailing TP aktif: ${pair} @ ${(updated.pnlPercent * 100).toFixed(2)}%`);
        const msg = `📈 Trailing TP aktif: *${pair}*\nPnL saat ini: +${(updated.pnlPercent * 100).toFixed(2)}%\nBot akan jual jika turun ${((config.trailingTpRetracement ?? 0.025) * 100).toFixed(1)}% dari puncak`;
        if (notify) Promise.resolve(notify(msg)).catch(() => {});
      }

      const exits = checkExitConditions(updated, config);
      if (!exits.length) {
        _trailingConfirmPending.delete(pair);
        return;
      }

      const trigger = exits[0];

      // TP Ladder | jual sebagian bertahap, posisi tetap terbuka sampai tier terakhir
      if (trigger.trigger === 'LADDER_TP') {
        _trailingConfirmPending.delete(pair);
        logger.info(`[exit-poll] LADDER_TP tier ${trigger.tierNum}/${trigger.totalTiers} ${pair}: ${trigger.reason}`);
        const result = await executeTool('place_partial_sell', {
          pair,
          reason    : trigger.reason,
          isLadder  : true,
          tierIndex : trigger.tierIndex,
          tierNum   : trigger.tierNum,
          totalTiers: trigger.totalTiers,
          fraction  : trigger.fraction,
          isLastTier: trigger.isLastTier,
        }, 'EXIT_POLL');
        if (typeof result !== 'string' || !result.startsWith('DITOLAK:')) {
          _emit({ type: 'trade', action: 'partial_sell', pair, result });
        } else {
          logger.warn(`[exit-poll] Ladder TP ${pair} tier ${trigger.tierNum} ditolak: ${result}`);
        }
        return; // posisi masih aktif
      }

      // Partial TP (legacy) | jual sebagian, posisi tetap terbuka
      if (trigger.trigger === 'PARTIAL_TP') {
        _trailingConfirmPending.delete(pair);
        logger.info(`[exit-poll] PARTIAL_TP ${pair}: ${trigger.reason}`);
        const result = await executeTool('place_partial_sell', { pair, reason: trigger.reason }, 'EXIT_POLL');
        // Hanya broadcast jika sell benar-benar terjadi (bukan DITOLAK karena lock)
        if (typeof result !== 'string' || !result.startsWith('DITOLAK:')) {
          _emit({ type: 'trade', action: 'partial_sell', pair, result });
        } else {
          logger.warn(`[exit-poll] Partial sell ${pair} ditolak executor | tidak broadcast: ${result}`);
        }
        return; // jangan unsubscribe | posisi masih aktif
      }

      // Trailing TP: tunggu 10 detik konfirmasi untuk filter spike palsu
      let confirmAgeMs = null;
      if (trigger.trigger === 'TRAILING_TP') {
        const pending = _trailingConfirmPending.get(pair);
        if (!pending || pending.positionId !== updated.id) {
          _trailingConfirmPending.set(pair, {
            triggeredAt: Date.now(),
            positionId : updated.id,
            reason     : trigger.reason,
          });
          logger.info(`[exit-poll] Trailing TP pending ${pair} | tunggu ${TRAILING_CONFIRM_MS / 1000}s`);
          return;
        }
        if (Date.now() - pending.triggeredAt < TRAILING_CONFIRM_MS) return;
        confirmAgeMs = Date.now() - pending.triggeredAt;
        _trailingConfirmPending.delete(pair);
      } else {
        _trailingConfirmPending.delete(pair);
      }

      // Eksekusi sell | deterministik, bypass AI
      logger.info(`[exit-poll] ${trigger.trigger} ${pair}: ${trigger.reason}`);
      const result = await executeTool('place_sell_order', {
        pair,
        reason: trigger.trigger,
        attribution: { source: 'exit_poller', fallback: false, confirmAgeMs },
      }, 'EXIT_POLL');

      // BUG FIX: Jangan broadcast/unsubscribe kalau sell DITOLAK (misalnya karena
      // manager cycle sedang memegang lock pair yang sama). Jika di-emit, UI akan
      // menampilkan notifikasi "SELL X" berulang-ulang padahal posisi belum ditutup.
      // syncPriceSubscriptions() akan re-subscribe jika posisi masih aktif, sehingga
      // exit poller tetap berjalan di tick berikutnya tanpa loop notifikasi palsu.
      const isDitolak = typeof result === 'string' && result.startsWith('DITOLAK:');
      if (isDitolak) {
        logger.warn(`[exit-poll] Sell ${pair} ditolak | tidak unsubscribe, akan dicoba di tick berikutnya: ${result}`);
      } else {
        _emit({ type: 'trade', action: 'sell', pair, result });
        _unsubscribePair(pair);
      }

    } catch (err) {
      logger.error(`[exit-poll] Error ${pair}: ${err.message}`);
    } finally {
      _processingPairs.delete(pair);
    }
  }

  function _subscribePair(pair) {
    if (_streamUnsubs.has(pair)) return;
    const unsub = priceStream.subscribe(pair, (p) => _onPriceTick(p, pair));
    _streamUnsubs.set(pair, unsub);
    logger.info(`[exit-poll] Subscribe: ${pair}`);
  }

  function _unsubscribePair(pair) {
    const unsub = _streamUnsubs.get(pair);
    if (unsub) {
      unsub();
      _streamUnsubs.delete(pair);
      logger.info(`[exit-poll] Unsubscribe: ${pair}`);
    }
    _notifiedBreakeven.delete(pair);
    _breakevenConfirmPending.delete(pair);
    _trailingConfirmPending.delete(pair);
  }

  /**
   * Sinkronisasi priceStream subscriptions dengan posisi aktif.
   * Dipanggil setiap 10 detik oleh setInterval.
   */
  function syncPriceSubscriptions() {
    const activePairs = new Set(
      getPositions().filter((p) => p.status === 'active').map((p) => p.pair)
    );
    for (const pair of activePairs) {
      if (!_streamUnsubs.has(pair)) _subscribePair(pair);
    }
    for (const pair of _streamUnsubs.keys()) {
      if (!activePairs.has(pair)) _unsubscribePair(pair);
    }
  }

  // ── Manager cycle ─────────────────────────────────────────────────────────

  async function runManagerCycle() {
    if (appState.paused || appState.managerBusy) return;
    appState.managerBusy = true;
    try {
      const config = getConfig();

      // Grid monitoring
      try { await monitorGrids({ notify }); } catch (err) {
        logger.error(`[manager] Grid monitor error: ${err.message}`);
      }

      const positions = getPositions().filter((p) => p.status === 'active');
      if (!positions.length) return;

      logger.info('[scheduler] Menjalankan MANAGER cycle');

      for (const pos of positions) {
        try {
          // Pakai harga dari priceStream dulu | hemat HTTP call
          const streamPrice = priceStream.getLastPrice(pos.pair);
          const price = streamPrice || (await getTicker(pos.pair)).last;

          if (!price || !isFinite(price) || price <= 0) {
            logger.warn(`[manager] Harga tidak valid untuk ${pos.pair} (${price}), skip update`);
            continue;
          }

          const updated = updatePositionPrice(pos.pair, price);
          if (!updated) continue;

          _emit({ type: 'position_update', data: updated });

          // Per-kategori config resolution untuk pair ini
          const resolvedCfg = resolveExitConfig(pos.pair, config);

          // Trailing TP activation di manager loop | perlu juga cek ladder complete
          const _ladder = resolvedCfg.tpLadder;
          const _ladderEnabled = Array.isArray(_ladder) && _ladder.length > 0;
          const _ladderComplete = !_ladderEnabled || (updated.tpLadderHit ?? 0) >= _ladder.length;
          if (!updated.trailingTpActive && _ladderComplete && updated.pnlPercent >= (resolvedCfg.trailingTpTrigger ?? 0.08)) {
            activateTrailingTp(pos.pair, price);
            logger.info(`[manager] Trailing TP aktif: ${pos.pair}`);
          }

          const exits = checkExitConditions(updated, resolvedCfg);
          if (exits.length) {
            const trigger = exits[0];
            // TRAILING_TP: exit poller adalah primary executor (10s confirm window).
            // Manager sebagai fallback: jika pending sudah > 30 detik, artinya price stream
            // kemungkinan mati → execute langsung daripada posisi floating tanpa proteksi.
            const MANAGER_TRAILING_FALLBACK_MS = 30000;
            if (trigger.trigger === 'TRAILING_TP') {
              const tPending = _trailingConfirmPending.get(pos.pair);
              if (!tPending || tPending.positionId !== updated.id) {
                // Belum ada pending di exit poller → set agar exit poller pick up di tick berikutnya
                _trailingConfirmPending.set(pos.pair, {
                  triggeredAt: Date.now(),
                  positionId: updated.id,
                  reason: trigger.reason,
                });
                logger.info(`[manager] TRAILING_TP ${pos.pair} | set pending, exit poller akan eksekusi`);
              } else if (Date.now() - tPending.triggeredAt >= MANAGER_TRAILING_FALLBACK_MS) {
                // Pending sudah >30 detik tapi belum dieksekusi → price stream mati, fallback execute
                logger.warn(`[manager] TRAILING_TP ${pos.pair} | fallback setelah ${MANAGER_TRAILING_FALLBACK_MS / 1000}s (price stream tidak responsif)`);
                const fallbackConfirmAgeMs = Date.now() - tPending.triggeredAt;
                _trailingConfirmPending.delete(pos.pair);
                const result = await executeTool('place_sell_order', {
                  pair: pos.pair,
                  reason: 'TRAILING_TP',
                  attribution: { source: 'manager_fallback', fallback: true, confirmAgeMs: fallbackConfirmAgeMs },
                }, 'MANAGER');
                if (typeof result !== 'string' || !result.startsWith('DITOLAK:')) {
                  _emit({ type: 'trade', action: 'sell', pair: pos.pair, result });
                } else {
                  logger.warn(`[manager] Trailing TP fallback ${pos.pair} ditolak: ${result}`);
                }
              } else {
                logger.info(`[manager] TRAILING_TP ${pos.pair} | menunggu exit poller (${Math.round((Date.now() - tPending.triggeredAt) / 1000)}s/${MANAGER_TRAILING_FALLBACK_MS / 1000}s)`);
              }
            } else if (trigger.trigger === 'LADDER_TP') {
              // BUG-C4 FIX: manager cycle harus handle LADDER_TP sama seperti exit poller.
              // Sebelumnya: LADDER_TP jatuh ke else → place_sell_order → full close semua posisi.
              // Sekarang: kirim metadata ladder lengkap agar executor tahu ini partial ladder sell.
              logger.info(`[manager] LADDER_TP tier ${trigger.tierNum}/${trigger.totalTiers} ${pos.pair}: ${trigger.reason}`);
              const result = await executeTool('place_partial_sell', {
                pair      : pos.pair,
                reason    : trigger.reason,
                isLadder  : true,
                tierIndex : trigger.tierIndex,
                tierNum   : trigger.tierNum,
                totalTiers: trigger.totalTiers,
                fraction  : trigger.fraction,
                isLastTier: trigger.isLastTier,
              }, 'MANAGER');
              if (typeof result !== 'string' || !result.startsWith('DITOLAK:')) {
                _emit({ type: 'trade', action: 'partial_sell', pair: pos.pair, result });
              } else {
                logger.warn(`[manager] Ladder TP ${pos.pair} tier ${trigger.tierNum} ditolak: ${result}`);
              }
            } else if (trigger.trigger === 'PARTIAL_TP') {
              logger.info(`[manager] Exit trigger ${pos.pair}: ${trigger.trigger} | ${trigger.reason}`);
              const result = await executeTool('place_partial_sell', { pair: pos.pair, reason: trigger.reason }, 'MANAGER');
              if (typeof result !== 'string' || !result.startsWith('DITOLAK:')) {
                _emit({ type: 'trade', action: 'partial_sell', pair: pos.pair, result });
              } else {
                logger.warn(`[manager] Partial sell ${pos.pair} ditolak | tidak broadcast: ${result}`);
              }
            } else {
              logger.info(`[manager] Exit trigger ${pos.pair}: ${trigger.trigger} | ${trigger.reason}`);
              const result = await executeTool('place_sell_order', {
                pair: pos.pair,
                reason: trigger.trigger,
                attribution: { source: 'manager', fallback: false, confirmAgeMs: null },
              }, 'MANAGER');
              if (typeof result !== 'string' || !result.startsWith('DITOLAK:')) {
                _emit({ type: 'trade', action: 'sell', pair: pos.pair, result });
              } else {
                logger.warn(`[manager] Sell ${pos.pair} ditolak | tidak broadcast: ${result}`);
              }
            }
          }
        } catch (err) {
          logger.error(`[manager] Error cek posisi ${pos.pair}: ${err.message}`);
        }
      }
    } finally {
      appState.managerBusy = false;
    }
  }

  // ── Screener cycle ────────────────────────────────────────────────────────

  async function runScreenerCycle() {
    if (appState.paused) return;
    if (appState.isRunning) {
      logger.warn('[scheduler] Screener sudah berjalan, skip');
      return;
    }
    // Guard: jangan mulai screener saat manager sedang execute sell.
    // Jika manager hold execution lock sambil fetch balance, screener bisa lihat
    // balance yang belum ter-update → alokasi modal dobel.
    if (appState.managerBusy) {
      logger.info('[scheduler] Skip screener: manager cycle sedang berjalan (cegah race condition balance)');
      return;
    }

    // Guard: cegah double-run kalau dipanggil < 60 detik dari run sebelumnya.
    // Kasus tertangkap: startup manual run (after 5s delay) bertumbukan dengan
    // cron */15 yang trigger di menit kelipatan 15 (bisa selisih 2-10 detik saja).
    if (Date.now() - _lastScreenerStartAt < MIN_SCREENER_GAP_MS) {
      const sinceLastSec = Math.round((Date.now() - _lastScreenerStartAt) / 1000);
      logger.info(`[scheduler] Skip screener: baru dijalankan ${sinceLastSec}s lalu (min gap 60s)`);
      return;
    }

    const config = getConfig();
    const activePositions = getPositions().filter((p) => p.status === 'active');
    if (activePositions.length >= config.maxPositions) {
      logger.info(`[scheduler] Skip screener: ${activePositions.length}/${config.maxPositions} posisi aktif`);
      return;
    }

    _lastScreenerStartAt = Date.now();
    appState.isRunning = true;
    clearSessionLocks();
    _emit({ type: 'agent_start', role: 'SCREENER' });

    try {
      logger.info('[scheduler] Menjalankan SCREENER cycle');
      const result = await runAgent('SCREENER');
      _emit({ type: 'agent_done', role: 'SCREENER', result });

      // Notifikasi Telegram untuk hard block | cooldown 4 jam agar tidak spam
      if (notify && typeof result === 'string' && result.startsWith('SCREENER skip:')) {
        const blockReason = result.slice(0, 60); // key untuk cooldown
        const lastSent = _screenerBlockNotified.get(blockReason) || 0;
        if (Date.now() - lastSent > SCREENER_BLOCK_COOLDOWN_MS) {
          _screenerBlockNotified.set(blockReason, Date.now());
          Promise.resolve(notify(`⚠️ Screener diblokir:\n${result.replace('SCREENER skip: ', '')}`)).catch(() => {});
        }
      }
    } catch (err) {
      logger.error(`[scheduler] SCREENER error: ${err.message}`);
      _emit({ type: 'agent_error', role: 'SCREENER', error: err.message });
      if (notify) Promise.resolve(notify(`❌ Screener error: ${err.message}`)).catch(() => {});
    } finally {
      appState.isRunning = false;
      syncPriceSubscriptions(); // tangkap posisi baru yang baru dibuka
      _maybeTriggerSqueeze();   // trigger squeeze setiap N cycle (non-blocking)
    }
  }

  // ── BB Squeeze scan otomatis ──────────────────────────────────────────────

  async function runSqueezeCycle() {
    const config    = getConfig();
    const positions = getPositions().filter((p) => p.status === 'active');

    if (appState.paused)         { logger.info('[squeeze] Skip auto: bot paused'); return; }
    if (appState.squeezeRunning) { logger.info('[squeeze] Skip auto: sudah berjalan'); return; }
    if (appState.isRunning)      { logger.info('[squeeze] Skip auto: screener berjalan'); return; }
    if (appState.managerBusy)    { logger.info('[squeeze] Skip auto: manager busy'); return; }
    if (positions.length >= config.maxPositions) {
      logger.info(`[squeeze] Skip auto: posisi penuh ${positions.length}/${config.maxPositions}`);
      return;
    }

    appState.squeezeRunning = true;
    logger.info('[scheduler] Menjalankan SQUEEZE scan otomatis');
    try {
      const results = await scanBBSqueeze({ timeframe: '1h', bbwThreshold: 0.04, limit: 10 });
      logger.info(`[squeeze] Auto scan selesai: ${results.length} pair dalam squeeze`);
      if (notify && results.length) {
        const msg = formatSqueezeForTelegram(results, { timeframe: '1h', bbwThreshold: 0.04 });
        if (msg) Promise.resolve(notify(msg)).catch(() => {});
      }
    } catch (err) {
      logger.error(`[squeeze] Auto scan error: ${err.message}`);
    } finally {
      appState.squeezeRunning = false;
    }
  }

  /**
   * Dipanggil setiap kali screener selesai. Jalankan squeeze setiap N cycle,
   * 30 detik setelah screener agar rate limiter punya jeda.
   * squeezeEveryNCycles default 4 → sekali per jam jika screener tiap 15 menit.
   */
  function _maybeTriggerSqueeze() {
    _squeezeCounter++;
    const config  = getConfig();
    const everyN  = Math.max(1, parseInt(config.squeezeEveryNCycles) || 4);
    if (_squeezeCounter < everyN) return;
    _squeezeCounter = 0;
    // BUG-L3 FIX: simpan ref agar stop() bisa cancel timer sebelum fire
    _squeezeTimer = setTimeout(() => {
      _squeezeTimer = null;
      runSqueezeCycle().catch((err) => logger.error(`[squeeze] Auto error: ${err.message}`));
    }, 30_000);
    logger.info(`[squeeze] Dijadwalkan dalam 30 detik (setelah ${everyN} screener cycle)`);
  }

  // ── Health check ──────────────────────────────────────────────────────────

  async function runHealthCheck() {
    try {
      const bal   = await getBalance();
      const stats = getStats();
      // Skip equity peak update di dry-run | simulasi tidak boleh "menulis" peak nyata.
      const _cfg = getConfig();
      if (!isDryRun || _cfg.equityCurveCheckInDryRun) {
        recordEquityPeak(bal.idr);
      }

      const streamInfo = priceStream.getSubscriberCount() > 0
        ? ` | Stream: ${priceStream.getSubscriberCount()} pair`
        : '';

      logger.info(
        `[health] IDR: Rp ${bal.idr.toLocaleString('id-ID')} | ` +
        `Trades: ${stats.total} | Win rate: ${stats.winRate || 'N/A'}${streamInfo}`
      );

      _emit({ type: 'health', balance: bal, stats });
    } catch (err) {
      logger.error(`[health] Gagal: ${err.message}`);
    }
  }

  // ── Public API ────────────────────────────────────────────────────────────

  /**
   * Jalankan semua scheduler (cron, price stream sync, health check).
   * Dipanggil sekali dari index.js atau server.js.
   */
  async function start() {
    const config = getConfig();

    const managerMin  = Math.max(1, parseInt(config.managerIntervalMinutes)  || 1);
    const screenerMin = Math.max(1, parseInt(config.screenerIntervalMinutes) || 30);
    const hcMinutes   = config.healthCheckIntervalMinutes || 60;

    // Price stream sync setiap 10 detik
    appState.syncInterval = setInterval(syncPriceSubscriptions, 10000);
    appState.syncPriceSubscriptions = syncPriceSubscriptions; // expose untuk Telegram /screen
    syncPriceSubscriptions(); // langsung sync posisi yang sudah ada
    logger.info('[scheduler] Price stream sync aktif: setiap 10 detik');

    // Lock watchdog: deteksi pair yang stuck locked (cek setiap 30 detik)
    // Threshold: >10s = WARN, >30s = HIGH WARN, >120s = STUCK + Telegram alert
    const LOCK_WARN_MS       = 10_000;
    const LOCK_HIGH_WARN_MS  = 30_000;
    const LOCK_STUCK_MS      = 120_000;
    appState.lockWatchdogInterval = setInterval(() => {
      const now = Date.now();
      for (const lock of getActiveLocks()) {
        const ageMs = now - (lock.lockedAt || now);
        if (ageMs >= LOCK_STUCK_MS) {
          logger.error(
            `[watchdog] PAIR_LOCK_STUCK pair=${lock.pair} executionId=${lock.executionId || '-'} type=${lock.type || '-'} ageMs=${ageMs}`
          );
          if (notify) {
            const lastAlert = _lockStuckNotified.get(lock.pair) || 0;
            if (now - lastAlert >= LOCK_STUCK_ALERT_COOLDOWN_MS) {
              _lockStuckNotified.set(lock.pair, now);
              Promise.resolve(notify(
                `⚠️ Lock Stuck: *${lock.pair}*\nTipe: ${lock.type || '-'} | Sumber: ${lock.triggerSource || '-'}\nDurasi: ${Math.round(ageMs / 1000)}s\nExecution ID: ${lock.executionId || '-'}\nPair tidak bisa dieksekusi sampai bot di-restart atau lock hilang.`
              )).catch(() => {});
            }
          }
        } else if (ageMs >= LOCK_HIGH_WARN_MS) {
          logger.warn(
            `[watchdog] PAIR_LOCK_SLOW pair=${lock.pair} executionId=${lock.executionId || '-'} type=${lock.type || '-'} ageMs=${ageMs} (>30s)`
          );
        } else if (ageMs >= LOCK_WARN_MS) {
          logger.warn(
            `[watchdog] PAIR_LOCK_SLOW pair=${lock.pair} executionId=${lock.executionId || '-'} type=${lock.type || '-'} ageMs=${ageMs} (>10s)`
          );
        }
      }
    }, 30_000);
    logger.info('[scheduler] Lock watchdog aktif: cek setiap 30 detik (warn >10s, high-warn >30s, stuck >120s)');

    // Manager cycle
    _cronTasks.push(cron.schedule(`*/${managerMin} * * * *`, runManagerCycle));
    logger.info(`[scheduler] Manager cycle: setiap ${managerMin} menit`);

    // Screener cycle
    _cronTasks.push(cron.schedule(`*/${screenerMin} * * * *`, runScreenerCycle));
    logger.info(`[scheduler] Screener cycle: setiap ${screenerMin} menit`);

    // Health check
    // BUG-9 FIX: cron hourly form hanya valid untuk kelipatan 60.
    // Untuk interval non-kelipatan (mis. 90 mnt), gunakan minute form atau bulatkan ke jam terdekat.
    let hcCron;
    if (hcMinutes < 60) {
      hcCron = `*/${hcMinutes} * * * *`;
    } else if (hcMinutes % 60 === 0) {
      const hours = hcMinutes / 60;
      hcCron = hours === 1 ? '0 * * * *' : `0 */${hours} * * *`;
    } else {
      // Tidak bisa diekspresikan tepat dalam cron | bulatkan ke jam terdekat
      const hours = Math.max(1, Math.round(hcMinutes / 60));
      hcCron = hours === 1 ? '0 * * * *' : `0 */${hours} * * *`;
      logger.warn(`[scheduler] healthCheckIntervalMinutes=${hcMinutes} tidak bisa diekspresikan tepat dalam cron | dibulatkan ke ${hours * 60} menit`);
    }
    _cronTasks.push(cron.schedule(hcCron, runHealthCheck));
    logger.info(`[scheduler] Health check: setiap ${hcMinutes} menit`);

    // Daily stats log + Telegram report jam 08:00 WIB
    _cronTasks.push(cron.schedule('0 8 * * *', async () => {
      const stats    = getStats();
      const config   = getConfig();
      logger.info(`[daily] Trades: ${stats.total} | Win rate: ${stats.winRate} | Total P&L: Rp ${stats.totalPnlIDR?.toLocaleString('id-ID')}`);

      if (!notify) return;
      try {
        const { getBalance } = require('../tools/exchange');
        const { formatIDR, formatPercent } = require('../utils/number');
        const bal      = await getBalance();
        const active   = getPositions().filter((p) => p.status === 'active');
        const { isDryRun } = require('../config');

        // Kalkulasi P&L hari ini dari daily loss state
        const { getDailyLoss } = require('../state');
        const todayLoss = getDailyLoss(); // negatif = rugi
        const todayPnlStr = todayLoss === 0
          ? '|'
          : (todayLoss > 0 ? '+' : '') + formatIDR(todayLoss);

        const lines = [
          `📊 ${isDryRun ? '[DRY-RUN] ' : ''}Laporan Harian APEX`,
          `📅 ${new Date().toLocaleDateString('id-ID', { weekday: 'long', day: '2-digit', month: 'long' })}`,
          ``,
          `💰 Saldo IDR : ${formatIDR(bal.idr)}`,
          `📍 Posisi    : ${active.length}/${config.maxPositions} aktif`,
          ``,
          `📈 All-time  : ${stats.total} trades | Win rate: ${stats.winRate || '|'}`,
          `💵 Total P&L : ${formatIDR(stats.totalPnlIDR || 0)}`,
          `📉 P&L hari ini: ${todayPnlStr}`,
        ];

        if (active.length > 0) {
          lines.push(`\nPosisi aktif:`);
          for (const p of active) {
            const pnl = p.pnlPercent;
            lines.push(`  ${p.pair}: ${pnl >= 0 ? '+' : ''}${formatPercent(pnl)}`);
          }
        }

        // BUG-H1 FIX: tambah await agar error Telegram tertangkap oleh catch di bawah.
        // Sebelumnya: fire-and-forget → Promise rejection tidak masuk catch → error tertelan diam.
        await notify(lines.join('\n'));
      } catch (err) {
        logger.warn(`[daily] Gagal kirim laporan Telegram: ${err.message}`);
      }
    }));

    // Auto backup jam 00:00
    _cronTasks.push(cron.schedule('0 0 * * *', () => {
      try {
        const result = createBackup('auto');
        pruneOldBackups(7);
        logger.info(`[backup] Auto backup selesai: ${result.name} (${result.dataCount} files)`);
      } catch (err) {
        logger.error(`[backup] Auto backup gagal: ${err.message}`);
      }
    }));

    // ── Category Discovery | daily 02:00 WIB (= 19:00 UTC sebelumnya) ─────
    //    Background classify pair non-manual ke pair-categories-auto.json.
    //    Manual mapping selalu menang | job ini tidak meng-override.
    _cronTasks.push(cron.schedule('0 2 * * *', async () => {
      try {
        const { discoverAndClassify } = require('./categoryDiscovery');
        const result = await discoverAndClassify();
        logger.info(`[categoryDiscovery] Daily: ${JSON.stringify({ classified: result.classified, errors: result.errors })}`);
      } catch (err) {
        logger.error(`[categoryDiscovery] Daily job error: ${err.message}`);
      }
    }, { timezone: 'Asia/Jakarta' }));

    // ── Weekly digest | Senin 08:00 WIB ────────────────────────────────────
    _cronTasks.push(cron.schedule('0 8 * * 1', async () => {
      try {
        const { buildWeeklyDigest } = require('./categoryDiscovery');
        const msg = buildWeeklyDigest();
        if (msg && notify) {
          await notify(msg);
          logger.info('[categoryDiscovery] Weekly digest dikirim ke Telegram');
        }
      } catch (err) {
        logger.error(`[categoryDiscovery] Weekly digest error: ${err.message}`);
      }
    }, { timezone: 'Asia/Jakarta' }));

    // Health check pertama
    await runHealthCheck();

    // Delay sebelum screener pertama (index.js: 120s, server.js: 5s)
    if (startDelayMs > 0) {
      logger.info(`[scheduler] Screener pertama dalam ${startDelayMs / 1000}s`);
      await sleep(startDelayMs);
    }

    // Jalankan screener pertama kali
    await runScreenerCycle();
  }

  /**
   * Bersihkan semua cron task dan price stream subscriptions.
   * Dipanggil saat SIGINT.
   */
  function stop() {
    if (appState.syncInterval) clearInterval(appState.syncInterval);
    if (appState.lockWatchdogInterval) clearInterval(appState.lockWatchdogInterval);
    // BUG-L3 FIX: cancel pending squeeze setTimeout agar tidak fire setelah scheduler mati
    if (_squeezeTimer) { clearTimeout(_squeezeTimer); _squeezeTimer = null; }
    priceStream.stopAll();
    for (const task of _cronTasks) {
      try { task.stop(); } catch { /* ignore */ }
    }
    _cronTasks.length = 0;
    logger.info('[scheduler] Stopped.');
  }

  return {
    start,
    stop,
    syncPriceSubscriptions,
    runManagerCycle,
    runScreenerCycle,
    runSqueezeCycle,
    runHealthCheck,
  };
}

module.exports = { createScheduler };
