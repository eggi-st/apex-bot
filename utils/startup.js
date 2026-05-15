'use strict';

/**
 * utils/startup.js — Validasi prasyarat sebelum bot mulai trading.
 *
 * Dipanggil dari index.js dan server.js setelah Telegram aktif.
 * Tidak memblokir startup — hanya notifikasi.
 */

const logger   = require('./logger');
const { formatIDR } = require('./number');
const { formatTodayStatsLine } = require('./dayStats');
const { getConfig, isDryRun } = require('../config');
const {
  getPositions,
  getDailyLoss,
  isDailyLossLimitHit,
  getStoplossGuardStatus,
} = require('../state');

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
    logger.info(`[startup] ✓ Exchange — IDR: ${formatIDR(balIDR)}`);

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

  // ── 2. Posisi aktif saat restart ─────────────────────────────────────────────
  const active = getPositions().filter((p) => p.status === 'active');
  if (active.length > 0) {
    const pairList = active
      .map((p) => {
        const pnl = p.pnlPercent;
        return `${p.pair} (${pnl >= 0 ? '+' : ''}${(pnl * 100).toFixed(1)}%)`;
      })
      .join(', ');
    logger.info(`[startup] ${active.length} posisi aktif: ${pairList}`);

    // Notifikasi hanya mode live — dry-run tidak perlu
    if (!isDryRun && notify) {
      notify(
        `🔄 Bot restart — ${active.length} posisi masih aktif:\n${pairList}\n` +
        `Gunakan /manage untuk evaluasi ulang.`
      );
    }
  }

  // ── 3. Circuit breaker ───────────────────────────────────────────────────────
  if (isDailyLossLimitHit(config.dailyLossLimitIDR)) {
    const loss  = Math.abs(getDailyLoss());
    const limit = config.dailyLossLimitIDR;
    const msg   = `Circuit breaker aktif — loss hari ini ${formatIDR(loss)} dari limit ${formatIDR(limit)}`;
    issues.push(`🚨 ${msg}`);
    logger.warn(`[startup] ${msg}`);
  }

  // ── 4. StoplossGuard ─────────────────────────────────────────────────────────
  const guard = getStoplossGuardStatus(
    config.stoplossGuardMaxHits    || 3,
    config.stoplossGuardWindowHours || 1,
  );
  if (guard.active) {
    const msg = `StoplossGuard aktif — ${guard.hits} SL hit dalam ${guard.windowHours} jam terakhir`;
    issues.push(`⚠️ ${msg}`);
    logger.warn(`[startup] ${msg}`);
  }

  // ── 5. Ringkasan ke Telegram ─────────────────────────────────────────────────
  if (notify) {
    const mode    = isDryRun ? '[DRY-RUN] ' : '';
    const exchStr = exchOk ? `💰 Saldo: ${formatIDR(balIDR)}` : '🔴 Exchange tidak terjangkau';
    const posStr  = `📍 Posisi aktif: ${active.length}/${config.maxPositions}`;

    // Ringkasan performa hari ini (jika sudah ada trade tertutup)
    let todayStatsStr = '';
    try {
      const { getTradeHistory } = require('../lessons');
      todayStatsStr = formatTodayStatsLine(getTradeHistory(200));
    } catch (err) {
      logger.debug(`[startup] Gagal hitung stats hari ini: ${err.message}`);
    }

    // Layout dengan spacing: status → stats hari ini → issues/sistem normal.
    const lines = [
      `🤖 ${mode}APEX Bot aktif`,
      exchStr,
      posStr,
    ];
    if (todayStatsStr) {
      lines.push('');
      lines.push(todayStatsStr.replace(/^\n/, ''));
    }
    lines.push('');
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
