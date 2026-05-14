function toFloat(value, fallback = 0) {
  const n = parseFloat(value);
  return isNaN(n) ? fallback : n;
}

function toInt(value, fallback = 0) {
  const n = parseInt(value, 10);
  return isNaN(n) ? fallback : n;
}

function formatIDR(amount) {
  if (amount === undefined || amount === null || isNaN(amount)) return 'Rp 0';
  const abs = Math.abs(amount);
  if (abs > 0 && abs < 1) {
    const decimals = abs < 0.001 ? 6 : abs < 0.01 ? 5 : abs < 0.1 ? 4 : 2;
    return 'Rp ' + amount.toLocaleString('id-ID', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  }
  return new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', minimumFractionDigits: 0 }).format(amount);
}

function formatPercent(value, decimals = 2) {
  if (value === undefined || value === null || isNaN(value)) return '—';
  return `${(value * 100).toFixed(decimals)}%`;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function calcPnlPercent(entryPrice, currentPrice) {
  if (!entryPrice || entryPrice === 0) return 0;
  return (currentPrice - entryPrice) / entryPrice;
}

module.exports = { toFloat, toInt, formatIDR, formatPercent, clamp, calcPnlPercent };
