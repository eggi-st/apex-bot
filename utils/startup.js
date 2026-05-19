'use strict';

/**
 * utils/startup.js | Validasi prasyarat sebelum bot mulai trading.
 *
 * Dipanggil dari index.js dan server.js setelah Telegram aktif.
 * Tidak memblokir startup | hanya notifikasi.
 */

const logger   = require('./logger');
const { formatIDR } = require('./number');
const { S }    = require('./banner');
const { getConfig, isDryRun } = require('../config');
const {
  getPositions,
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

  // ── 1. Koneksi exchange ──────────────────────────────────────────────────────
  try {
    const { getBalance } = require('../tools/exchange');
    const bal = await getBalance();
    balIDR = bal.idr;
    exchOk = true;
    logger.info(`[startup] ${S.ok} Exchange | IDR: ${formatIDR(balIDR)}`);

    if (balIDR < (config.minBalanceReserve || 50000)) {
      const msg = `Saldo ${formatIDR(balIDR)} di bawah minimum reserve ${formatIDR(config.minBalanceReserve)}`;
      issues.push(`⚠️ ${msg}`);
      logger.warn(`[startup] ${msg}`);
    }
  } catch (err) {
    const msg = `Koneksi exchange GAGAL: ${err.message}`;
    issues.push(`🔴 ${msg}`);
    logger.error(`[startup] ${msg}`);
  }

  // ── 2. Order intent reconciliation ──────────────────────────────────────────
  // Cari intent PENDING/UNKNOWN yang lebih dari 2 menit — artinya bot crash atau
  // timeout saat order placement. Kita perlu tahu apakah order masuk ke exchange.
  //
  // PENDING: crash SEBELUM API call dimulai → order pasti tidak ada → CANCELLED.
  // UNKNOWN: timeout/network error → order mungkin ada → perlu cek ke exchange.
  try {
    const pendingIntents = getPendingOrderIntents();
    if (pendingIntents.length > 0) {
      logger.warn(`[startup] ${pendingIntents.length} order intent belum resolved — mulai reconciliation`);

      const { getOrderHistory } = require('../tools/exchange');

      for (const intent of pendingIntents) {
        try {
          if (intent.status === 'PENDING') {
            // PENDING = crash sebelum API call → order tidak pernah terkirim ke exchange
            updateOrderIntent(intent.id, { status: 'CANCELLED', errorMessage: 'Bot crash sebelum API call' });
            logger.info(`[startup] Intent ${intent.id} (${intent.pair} ${intent.side}) → CANCELLED (crash pre-call)`);
            continue;
          }

          // UNKNOWN = timeout saat API call → cek riwayat order di exchange
          const history = await getOrderHistory(intent.pair, 20);
          const intentTime = new Date(intent.created_at).getTime();
          const WINDOW_MS  = 120 * 1000; // ±2 menit toleransi

          const match = history.find((o) => {
            if (o.type !== intent.side) return false;
            const orderTime = o.submitTime ? new Date(o.submitTime * 1000).getTime() : 0;
            const withinWindow = Math.abs(orderTime - intentTime) <= WINDOW_MS;
            // Amount match: order_idr dalam 10% dari amount_idr yang kita kirim
            const amountClose = intent.amount_idr > 0
              ? Math.abs(o.amount - intent.amount_idr) / intent.amount_idr <= 0.10
              : true;
            return withinWindow && amountClose;
          });

          if (match) {
            updateOrderIntent(intent.id, { status: 'CONFIRMED', exchangeOrderId: match.orderId });
            logger.warn(
              `[startup] Intent ${intent.id} (${intent.pair}) → CONFIRMED via history match | ` +
              `orderId=${match.orderId} | Cek apakah posisi sudah tercatat di state.json`
            );
            const msg =
              `⚠️ *Order reconciliation*\n` +
              `Pair: *${intent.pair}* | Side: ${intent.side}\n` +
              `Order ditemukan di exchange (ID: ${match.orderId})\n` +
              `tapi mungkin tidak tercatat di state bot (crash saat entry).\n` +
              `*Cek posisi manual di Indodax dan /positions.*`;
            if (notify) notify(msg);
          } else {
            updateOrderIntent(intent.id, { status: 'CANCELLED', errorMessage: 'Tidak ditemukan di order history exchange' });
            logger.info(`[startup] Intent ${intent.id} (${intent.pair}) → CANCELLED (tidak ada di exchange history)`);
          }
        } catch (intentErr) {
          logger.error(`[startup] Reconciliation gagal untuk intent ${intent.id}: ${intentErr.message}`);
        }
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

  return { exchOk, balIDR, activePositions: active.length, issues };
}

module.exports = { runStartupChecks };
