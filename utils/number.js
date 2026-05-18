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
  // BUG-FIX | handle Infinity supaya tidak tampil "Rp∞"
  if (!isFinite(amount)) return amount > 0 ? 'Rp ∞' : '-Rp ∞';
  const abs = Math.abs(amount);
  if (abs > 0 && abs < 1) {
    const decimals = abs < 0.001 ? 6 : abs < 0.01 ? 5 : abs < 0.1 ? 4 : 2;
    // BUG-FIX | tampilkan minus di luar "Rp ", bukan di antara ("-Rp 0,001" bukan "Rp -0,001")
    const formatted = abs.toLocaleString('id-ID', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    return (amount < 0 ? '-' : '') + 'Rp ' + formatted;
  }
  return new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', minimumFractionDigits: 0 }).format(amount);
}

function formatPercent(value, decimals = 2) {
  // BUG-03: '|' masuk ke AI prompt seperti "SL | | TP |" yang membingungkan
  if (value === undefined || value === null || isNaN(value)) return 'N/A';
  // BUG-FIX | handle Infinity
  if (!isFinite(value)) return value > 0 ? '+∞%' : '-∞%';
  return `${(value * 100).toFixed(decimals)}%`;
}

function clamp(value, min, max) {
  // BUG-FIX | guard NaN, return midpoint untuk fail-safe
  if (typeof value !== 'number' || isNaN(value)) {
    return typeof min === 'number' ? min : 0;
  }
  return Math.min(Math.max(value, min), max);
}

function calcPnlPercent(entryPrice, currentPrice) {
  // BUG-FIX | validate kedua harga number positive
  if (typeof entryPrice !== 'number' || typeof currentPrice !== 'number') return 0;
  if (!isFinite(entryPrice) || !isFinite(currentPrice)) return 0;
  if (entryPrice <= 0) return 0;
  return (currentPrice - entryPrice) / entryPrice;
}

module.exports = { toFloat, toInt, formatIDR, formatPercent, clamp, calcPnlPercent };
