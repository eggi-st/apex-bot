'use strict';

/**
 * utils/dayStats.js | Ringkasan performa harian dari trade history.
 *
 * Dipakai untuk notifikasi Telegram (startup & after-SELL) agar user
 * dapat konteks: hari ini sudah berapa trade, win rate, avg %, dll.
 */

const { formatIDR, formatPercent } = require('./number');

function getTodayKey() {
  // WIB = UTC+7 | sinkron dengan state.getTodayKey()
  const wib = new Date(Date.now() + 7 * 3600000);
  return wib.toISOString().slice(0, 10); // 'YYYY-MM-DD'
}

/**
 * Hitung statistik trade hari ini dari trade history (WIB).
 *
 * @param {Array} history - hasil getTradeHistory() dengan field closedAt, pnlPercent, pnlIDR
 * @returns {object|null} - null bila belum ada trade hari ini
 */
function computeTodayStats(history = []) {
  // BUG-FIX | guard input non-array (null, undefined, etc)
  if (!Array.isArray(history)) return null;
  const today = getTodayKey();
  const trades = history.filter((t) => {
    if (!t || typeof t !== 'object') return false;
    const closed = t.closedAt || t.exitTime;
    if (!closed) return false;
    // closedAt biasanya ISO UTC; konversi ke WIB date
    // BUG-FIX | guard invalid date | new Date('invalid') -> NaN -> toISOString crash
    const ts = new Date(closed).getTime();
    if (!isFinite(ts)) return false;
    const wib = new Date(ts + 7 * 3600000);
    return wib.toISOString().slice(0, 10) === today;
  });

  if (trades.length === 0) return null;

  // BUG-06: `|| 0` mengubah string/non-number menjadi 0 tanpa type check, bisa mask data korup
  const pcts = trades.map((t) => typeof t.pnlPercent === 'number' ? t.pnlPercent : 0);
  const idrs = trades.map((t) => typeof t.pnlIDR     === 'number' ? t.pnlIDR     : 0);
  const wins = trades.filter((t) => (typeof t.pnlPercent === 'number' ? t.pnlPercent : 0) > 0).length;
  const losses = trades.length - wins;
  const totalIDR = idrs.reduce((a, b) => a + b, 0);
  const avgPct = pcts.reduce((a, b) => a + b, 0) / pcts.length;
  const best = Math.max(...pcts);
  const worst = Math.min(...pcts);
  const winRate = (wins / trades.length) * 100;

  return {
    count: trades.length,
    wins,
    losses,
    winRate,
    totalIDR,
    avgPct,
    best,
    worst,
  };
}

/**
 * Format statistik hari ini menjadi blok teks ringkas untuk Telegram.
 * Bila tidak ada trade hari ini → return string kosong.
 */
function formatTodayStatsLine(history = []) {
  const s = computeTodayStats(history);
  if (!s) return '';
  const pnlSign = s.totalIDR >= 0 ? '+' : '';
  const avgSign = s.avgPct >= 0 ? '+' : '';
  return (
    `\n📊 Hari ini: ${s.count} trade (${s.wins}W/${s.losses}L · ${s.winRate.toFixed(0)}%)` +
    `\n💵 Net: ${pnlSign}${formatIDR(s.totalIDR)} · Avg: ${avgSign}${formatPercent(s.avgPct)}` +
    `\n🏆 Best: ${s.best >= 0 ? '+' : ''}${formatPercent(s.best)} · Worst: ${s.worst >= 0 ? '+' : ''}${formatPercent(s.worst)}`
  );
}

module.exports = {
  computeTodayStats,
  formatTodayStatsLine,
  getTodayKey,
};
