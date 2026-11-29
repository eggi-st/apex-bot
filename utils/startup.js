'use strict';

/**
 * utils/startup.js | Validasi prasyarat sebelum bot mulai trading.
 *
 * Dipanggil dari index.js dan server.js setelah Telegram aktif.
 * Tidak memblokir startup | hanya notifikasi.
 */

const logger   = require('./logger');
const { formatIDR } = require('./number');
const { idrCaption } = require('./virtualBalance');
const { S }    = require('./banner');
const { getConfig, isDryRun, loadUserConfig } = require('../config');
const {
  getPositions,
  getPosition,
  getDailyLoss,
  isDailyLossLimitHit,
  getStoplossGuardStatus,
} = require('../state');
const { getPendingOrderIntents, updateOrderIntent } = require('./db');

/**
 * Jalankan semua startup checks dan kirim ringkasan ke Telegram.
 *
 * @param {object}   opts
 * @param {function} [opts.notify]  - fungsi telegram notify (opsional)
 */
async function runStartupChecks({ notify = null } = {}) {
  const config  = getConfig();
  const issues  = [];
  let   balIDR  = 0;
  let   exchOk  = false;

  // ── 0. Effective config summary ──────────────────────────────────────────────
  // Log semantic yang benar-benar aktif, bukan raw config values.
  // Membedakan dormant config dari operational config secara eksplisit.
  {
    const pct = (v) => v != null ? `${(v * 100).toFixed(1)}%` : '?';
    const tpSrc = config.atrDynamicSlTp
      ? `ATR(floor=${pct(config.atrTpMin)},ceil=${pct(config.atrTpMax)})`
      : `flat(${pct(config.takeProfit)})`;
    const slSrc = config.atrDynamicSlTp
      ? `ATR(ceil=${pct(config.atrSlMax)},floor=${pct(config.atrSlMin)})`
      : `flat(${pct(config.stopLoss)})`;
    const dailyLossEff = config.dailyLossLimitPct > 0
      ? `${formatIDR(config.dailyLossLimitIDR)}(from_pct_${pct(config.dailyLossLimitPct)})`
      : `${formatIDR(config.dailyLossLimitIDR)}(flat)`;
    logger.info(
      `[config_effective]` +
      ` tp=${tpSrc}` +
      ` | sl=${slSrc}` +
      ` | tpLadder=${config.tpLadder?.length ? `${config.tpLadder.length}-tier` : 'disabled'}` +
      ` | profiles=${config.exitStrategyMode === 'per_category' ? 'per_category' : 'inactive(global)'}` +
      ` | dailyLoss=${dailyLossEff}` +
      ` | exposure=${config.maxPortfolioExposurePct > 0 ? `${pct(config.maxPortfolioExposurePct)}` : 'disabled'}` +
      ` | equitySizing=${config.equityBasedSizing ? 'on' : 'off'}`
    );
    const userCfg = loadUserConfig();
    const mutations = userCfg._mutations || {};
    const mutatedKeys = Object.keys(mutations);
    if (mutatedKeys.length) {
      logger.info(`[config_effective] lessons_overrides: ${mutatedKeys.map((k) => `${k}@${mutations[k].ts?.slice(0, 10)}`).join(', ')}`);
    }
  }

  // ── 1. Koneksi exchange ──────────────────────────────────────────────────────
  try {
    const { getBalance } = require('../tools/exchange');
    const bal = await getBalance();
    balIDR = bal.idr;
    exchOk = true;
    if (bal.virtual) {
      logger.info(`[startup] ${S.ok} Exchange | ${idrCaption(bal)}: ${formatIDR(balIDR)} | nyata: ${formatIDR(bal.realIdr || 0)}`);
    } else {
      logger.info(`[startup] ${S.ok} Exchange | IDR: ${formatIDR(balIDR)}`);
    }

    if (balIDR < (config.minBalanceReserve || 50000)) {
      const msg = `Saldo${bal.virtual ? ' virtual' : ''} ${formatIDR(balIDR)} di bawah minimum reserve ${formatIDR(config.minBalanceReserve)}`;
      issues.push(`⚠️ ${msg}`);
      logger.warn(`[startup] ${msg}`);
    }
  } catch (err) {
    const msg = `Koneksi exchange GAGAL: ${err.message}`;
    issues.push(`🔴 ${msg}`);
    logger.error(`[startup] ${msg}`);
  }

  // ── 2. Order intent reconciliation ──────────────────────────────────────────
  // PENDING: crash SEBELUM API call → order tidak pernah terkirim → CANCELLED (aman).
  // UNKNOWN: timeout/network error → order mungkin ada di exchange → perlu verifikasi.
  //
  // Matching criteria (ketat, bukan heuristik longgar):
  //   - Open orders dulu (deterministik, tidak perlu time window)
  //   - Order history: one-sided window [intentTime, intentTime+75s] + amount ±0.5%
  //   - Tidak match setelah semua upaya → MANUAL_REVIEW (bukan CANCELLED)
  //     karena false negative lebih berbahaya dari false positive di sini.
  //
  // Jika ada MANUAL_REVIEW atau orphan order terdeteksi, return manualReviewCount > 0
  // dan caller HARUS pause bot sampai operator resolve.
  const RECONCILE_WINDOW_MS = 75 * 1000; // axios timeout 60s + 15s buffer (one-sided)
  const AMOUNT_TOLERANCE    = 0.005;     // ±0.5% — cukup cover floating point, tidak cover order lain
  let   manualReviewCount   = 0;

  try {
    const pendingIntents = getPendingOrderIntents();
    if (pendingIntents.length > 0) {
      logger.warn(`[startup] ${pendingIntents.length} order intent belum resolved — mulai reconciliation`);
      const { getOrderHistory, getOpenOrders } = require('../tools/exchange');

      for (const intent of pendingIntents) {
        try {
          // PENDING: crash sebelum API call — order tidak pernah dikirim ke exchange
          if (intent.status === 'PENDING') {
            updateOrderIntent(intent.id, { status: 'CANCELLED', errorMessage: 'Bot crash sebelum API call' });
            logger.info(`[startup] Intent ${intent.id} (${intent.pair} ${intent.side}) → CANCELLED (crash pre-call)`);
            continue;
          }

          // UNKNOWN: timeout saat API call — query exchange untuk verifikasi
          // Retry 3x dengan backoff jika exchange sedang down
          let exchangeAvailable = false;
          let openOrders        = [];
          let history           = [];
          for (let attempt = 1; attempt <= 3; attempt++) {
            try {
              [openOrders, history] = await Promise.all([
                getOpenOrders(intent.pair),
                getOrderHistory(intent.pair, 30),
              ]);
              exchangeAvailable = true;
              break;
            } catch (exErr) {
              logger.warn(`[startup] Exchange query attempt ${attempt}/3 gagal: ${exErr.message}`);
              if (attempt < 3) await new Promise((r) => setTimeout(r, 3000 * attempt));
            }
          }

          if (!exchangeAvailable) {
            // Exchange tidak bisa dihubungi — tolak tebak, minta operator
            updateOrderIntent(intent.id, {
              status: 'MANUAL_REVIEW', errorMessage: 'Exchange tidak bisa dihubungi saat reconciliation',
            });
            manualReviewCount++;
            logger.error(`[startup] Intent ${intent.id} → MANUAL_REVIEW (exchange unavailable)`);
            notify?.(`🚨 *MANUAL REVIEW*\nOrder tidak bisa diverifikasi — exchange down saat startup.\nPair: *${intent.pair}* | Amount: ${formatIDR(intent.amount_idr || 0)}\nBot di-pause sampai resolved.`);
            continue;
          }

          // Step 1: open orders (limit order yang belum terisi) — match paling deterministik
          // Matching strategy berbeda untuk buy vs sell:
          //   - buy:  cocokkan amount_idr (IDR yang dibelanjakan), field o.amount = order_idr
          //   - sell: cocokkan amount_coin (coin yang dijual), field o.amountCoin = order_<coin>
          const amountMatchBuy  = (o) => intent.amount_idr > 0 && o.amount > 0
            && Math.abs(o.amount - intent.amount_idr) / intent.amount_idr <= AMOUNT_TOLERANCE;
          const amountMatchSell = (o) => intent.amount_coin > 0 && o.amountCoin > 0
            && Math.abs(o.amountCoin - intent.amount_coin) / intent.amount_coin <= AMOUNT_TOLERANCE;
          const amountMatch = intent.side === 'sell' ? amountMatchSell : amountMatchBuy;

          const openMatch = openOrders.find((o) => o.type === intent.side && amountMatch(o));

          // Step 2: order history (filled orders) — one-sided time window
          const histMatch = !openMatch && (() => {
            const intentTime = new Date(intent.created_at).getTime();
            return history.find((o) => {
              if (o.type !== intent.side) return false;
              const orderMs = o.submitTime ? o.submitTime * 1000 : 0;
              if (!orderMs) return false;
              // Order harus muncul SETELAH intent ditulis, dalam batas timeout
              const inWindow = orderMs >= intentTime && orderMs <= intentTime + RECONCILE_WINDOW_MS;
              return inWindow && amountMatch(o);
            });
          })();

          const matchedOrder = openMatch || histMatch;

          if (matchedOrder) {
            const matchSource = openMatch ? 'open_orders' : 'order_history';
            updateOrderIntent(intent.id, { status: 'CONFIRMED', exchangeOrderId: matchedOrder.orderId });
            logger.warn(`[startup] Intent ${intent.id} (${intent.pair} ${intent.side}) → CONFIRMED via ${matchSource} | orderId=${matchedOrder.orderId}`);

            const existingPos = getPosition(intent.pair);
            if (intent.side === 'buy') {
              // BUY confirmed: posisi harus ada di state.json — kalau tidak, modal orphan di exchange
              if (!existingPos) {
                manualReviewCount++;
                logger.error(`[startup] ORPHAN ORDER: orderId=${matchedOrder.orderId} pair=${intent.pair} tidak ada di state.json`);
                notify?.(
                  `🚨 *ORPHAN ORDER*\n` +
                  `Order ada di exchange tapi tidak tercatat di bot.\n` +
                  `Pair: *${intent.pair}* | Order ID: ${matchedOrder.orderId}\n` +
                  `Amount: ${formatIDR(intent.amount_idr || 0)}\n` +
                  `*Tutup order di Indodax atau tambah posisi manual.*\n` +
                  `Bot di-pause sampai resolved.`
                );
              }
            } else {
              // SELL confirmed: posisi seharusnya TIDAK ada di state.json —
              // jika masih ada, berarti closePosition/partialClosePosition belum jalan sebelum crash.
              //
              // Exception: partial TP sell — amount_coin jauh lebih kecil dari pos.amountCoin
              // karena hanya menjual sebagian. Posisi masih aktif adalah state yang benar.
              // Gap B (accepted): partialClosePosition belum jalan → canary SELL_PARTIAL_FILL
              // akan mendeteksi anomali di sell berikutnya, tidak perlu manual review.
              const isLikelyPartial = intent.amount_coin > 0 && existingPos
                && intent.amount_coin < existingPos.amountCoin * 0.99;

              if (existingPos && !isLikelyPartial) {
                manualReviewCount++;
                logger.error(`[startup] ORPHAN SELL: orderId=${matchedOrder.orderId} pair=${intent.pair} — sell tereksekusi tapi posisi masih aktif di state.json`);
                notify?.(
                  `🚨 *ORPHAN SELL*\n` +
                  `Sell order tereksekusi di exchange tapi posisi masih aktif di bot.\n` +
                  `Pair: *${intent.pair}* | Order ID: ${matchedOrder.orderId}\n` +
                  `AmountCoin: ${intent.amount_coin ?? '-'}\n` +
                  `*State tidak di-update sebelum crash — verifikasi & tutup posisi manual.*\n` +
                  `Bot di-pause sampai resolved.`
                );
              } else if (existingPos && isLikelyPartial) {
                logger.warn(
                  `[startup] Partial sell confirmed (orderId=${matchedOrder.orderId} pair=${intent.pair})` +
                  ` — posisi masih aktif, normal untuk partial TP.` +
                  ` intentCoin=${intent.amount_coin} posCoin=${existingPos.amountCoin}` +
                  ` | canary: SELL_PARTIAL_FILL`
                );
              }
            }
          } else {
            // Tidak ditemukan di open orders maupun history — JANGAN auto-CANCELLED.
            // False negative (order ada tapi kita tidak detect) jauh lebih berbahaya
            // dari false positive. Wajibkan konfirmasi manual operator.
            updateOrderIntent(intent.id, {
              status: 'MANUAL_REVIEW', errorMessage: 'Tidak ditemukan di open orders maupun order history',
            });
            manualReviewCount++;
            logger.warn(`[startup] Intent ${intent.id} (${intent.pair}) → MANUAL_REVIEW (tidak ditemukan di exchange)`);
            notify?.(
              `⚠️ *MANUAL REVIEW*\n` +
              `Order timeout dan tidak ditemukan di exchange — perlu konfirmasi manual.\n` +
              `Pair: *${intent.pair}* | Side: ${intent.side}\n` +
              `Amount: ${formatIDR(intent.amount_idr || 0)} | Dikirim: ${intent.created_at}\n` +
              `Jika yakin tidak ada order: hapus intent via Telegram /clearpending.\n` +
              `Bot di-pause sampai resolved.`
            );
          }
        } catch (intentErr) {
          logger.error(`[startup] Reconciliation gagal untuk intent ${intent.id}: ${intentErr.message}`);
        }
      }

      if (manualReviewCount > 0) {
        issues.push(`🚨 ${manualReviewCount} order intent perlu manual review — bot di-pause`);
      }
    }
  } catch (reconcileErr) {
    logger.error(`[startup] Order reconciliation error: ${reconcileErr.message}`);
  }

  // ── 3. Posisi aktif saat restart ─────────────────────────────────────────────
  const active = getPositions().filter((p) => p.status === 'active');
  if (active.length > 0) {
    const pairList = active
      .map((p) => {
        const pnl = p.pnlPercent ?? 0;  // BUG-8: undefined → NaN% tanpa guard ini
        return `${p.pair} (${pnl >= 0 ? '+' : ''}${(pnl * 100).toFixed(1)}%)`;
      })
      .join(', ');
    logger.info(`[startup] ${active.length} posisi aktif: ${pairList}`);

    // Notifikasi hanya mode live | dry-run tidak perlu
    if (!isDryRun && notify) {
      notify(
        `🔄 Bot restart | ${active.length} posisi masih aktif:\n${pairList}\n` +
        `Gunakan /manage untuk evaluasi ulang.`
      );
    }
  }

  // ── 4. Circuit breaker ───────────────────────────────────────────────────────
  if (isDailyLossLimitHit(config.dailyLossLimitIDR)) {
    const loss  = Math.abs(getDailyLoss());
    const limit = config.dailyLossLimitIDR;
    const msg   = `Circuit breaker aktif | loss hari ini ${formatIDR(loss)} dari limit ${formatIDR(limit)}`;
    issues.push(`🚨 ${msg}`);
    logger.warn(`[startup] ${msg}`);
  }

  // ── 4. StoplossGuard ─────────────────────────────────────────────────────────
  const guard = getStoplossGuardStatus(
    config.stoplossGuardMaxHits    || 3,
    config.stoplossGuardWindowHours || 1,
  );
  if (guard.active) {
    const msg = `StoplossGuard aktif | ${guard.hits} SL hit dalam ${guard.windowHours} jam terakhir`;
    issues.push(`⚠️ ${msg}`);
    logger.warn(`[startup] ${msg}`);
  }

  // ── 6. Ringkasan ke Telegram ─────────────────────────────────────────────────
  if (notify) {
    const mode    = isDryRun ? '[DRY-RUN] ' : '';
    const exchStr = exchOk ? `💰 Saldo: ${formatIDR(balIDR)}` : '🔴 Exchange tidak terjangkau';
    const posStr  = `📍 Posisi aktif: ${active.length}/${config.maxPositions}`;

    // Day stats sengaja TIDAK di-include | pindah ke /status (on-demand).
    // Startup juga sering, jadi keep singkat & to-the-point.
    const lines = [
      `🤖 ${mode}APEX Bot aktif`,
      exchStr,
      posStr,
      '',
    ];
    if (issues.length) {
      lines.push(...issues);
    } else {
      lines.push('✅ Semua sistem normal');
    }

    notify(lines.join('\n'));
  }

  logger.info(
    `[startup] Checks selesai | Exchange: ${exchOk ? 'OK' : 'GAGAL'}` +
    ` | Posisi: ${active.length} | Issues: ${issues.length}`
  );

  return { exchOk, balIDR, activePositions: active.length, issues, manualReviewCount };
}

module.exports = { runStartupChecks };
