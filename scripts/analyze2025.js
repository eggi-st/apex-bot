/**
 * Simulasi filter bot APEX untuk tahun 2025
 * Menganalisis berapa % siklus screener yang akan di-SKIP oleh tiap filter
 */

'use strict';
const axios = require('axios');

// ── Konstanta waktu ────────────────────────────────────────────────────────────
const START_2025 = 1735689600; // Jan 1, 2025 00:00:00 UTC
const END_2025   = 1767225599; // Dec 31, 2025 23:59:59 UTC
const TF_MINUTES = 60;         // 1H candles

// ── Helper: fetch OHLCV BTC/IDR dari Indodax ─────────────────────────────────
async function fetchOHLCV(from, to, tf = 60) {
  const res = await axios.get('https://indodax.com/tradingview/history_v2', {
    params: { symbol: 'BTCIDR', tf, from, to },
    timeout: 30000,
  });
  const d = res.data;
  if (Array.isArray(d)) {
    return d.map((c) => ({
      time: c.Time > 1e10 ? c.Time / 1000 : c.Time,
      open: c.Open, high: c.High, low: c.Low, close: c.Close,
      volume: parseFloat(c.Volume) || 0,
    }));
  }
  if (d.s !== 'ok') return [];
  return d.t.map((t, i) => ({
    time: t, open: d.o[i], high: d.h[i], low: d.l[i], close: d.c[i], volume: d.v[i],
  }));
}

// ── Helper: fetch Fear & Greed historical dari alternative.me ─────────────────
async function fetchFearGreed() {
  const res = await axios.get('https://api.alternative.me/fng/', {
    params: { limit: 400, date_format: 'us' },
    timeout: 15000,
  });
  // Map timestamp → value
  const map = {};
  for (const entry of (res.data?.data || [])) {
    const ts = parseInt(entry.timestamp);
    map[ts] = { value: parseInt(entry.value), signal: entry.value_classification };
  }
  return map;
}

// ── RSI(14) ──────────────────────────────────────────────────────────────────
function calcRSI(closes, period = 14) {
  if (closes.length < period + 1) return null;
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains  += diff;
    else          losses -= diff;
  }
  let avgGain = gains  / period;
  let avgLoss = losses / period;
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(diff, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-diff, 0)) / period;
  }
  if (avgLoss === 0) return 100;
  return 100 - (100 / (1 + avgGain / avgLoss));
}

// ── MA ────────────────────────────────────────────────────────────────────────
function calcMA(closes, period) {
  if (closes.length < period) return null;
  return closes.slice(-period).reduce((a, b) => a + b, 0) / period;
}

// ── Cek apakah MA signal bearish (close < MA50) ──────────────────────────────
function isMaBearish(closes) {
  const ma50 = calcMA(closes, 50);
  if (!ma50) return false;
  return closes[closes.length - 1] < ma50;
}

// ── MACD ──────────────────────────────────────────────────────────────────────
function calcEMA(closes, period) {
  if (closes.length < period) return null;
  const k = 2 / (period + 1);
  let ema = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < closes.length; i++) {
    ema = closes[i] * k + ema * (1 - k);
  }
  return ema;
}

// ── Main analysis ─────────────────────────────────────────────────────────────
async function main() {
  console.log('='.repeat(60));
  console.log('  ANALISIS FILTER BOT APEX — TAHUN 2025');
  console.log('='.repeat(60));
  console.log('');

  // Fetch OHLCV dalam 4 kuartal (API limit ~2000 candles per request)
  console.log('⏳ Fetching BTC/IDR 1H OHLCV 2025 dari Indodax...');
  const chunkSize = 90 * 24 * 3600; // ~90 hari per chunk
  let allCandles = [];
  for (let from = START_2025; from < END_2025; from += chunkSize) {
    const to = Math.min(from + chunkSize, END_2025);
    try {
      const chunk = await fetchOHLCV(from, to, 60);
      allCandles.push(...chunk);
      process.stdout.write(`   ${allCandles.length} candles...\r`);
    } catch (err) {
      console.error(`   Fetch gagal (${new Date(from * 1000).toLocaleDateString('id-ID')}): ${err.message}`);
    }
    await new Promise(r => setTimeout(r, 500)); // rate limit
  }

  // Deduplicate dan sort
  const seen = new Set();
  allCandles = allCandles
    .filter(c => { if (seen.has(c.time)) return false; seen.add(c.time); return true; })
    .sort((a, b) => a.time - b.time)
    .filter(c => c.time >= START_2025 && c.time <= END_2025);

  console.log(`\n✅ Total candles: ${allCandles.length} (diharapkan ~${365 * 24})`);
  if (allCandles.length === 0) {
    console.error('Tidak ada data candle — cek koneksi'); process.exit(1);
  }

  const firstDate = new Date(allCandles[0].time * 1000).toLocaleDateString('id-ID');
  const lastDate  = new Date(allCandles[allCandles.length - 1].time * 1000).toLocaleDateString('id-ID');
  console.log(`   Rentang data: ${firstDate} → ${lastDate}`);
  console.log('');

  // Fetch Fear & Greed
  console.log('⏳ Fetching Fear & Greed Index 2025 dari alternative.me...');
  let fgMap = {};
  try {
    fgMap = await fetchFearGreed();
    const fgCount = Object.keys(fgMap).length;
    console.log(`✅ Fear & Greed: ${fgCount} data points\n`);
  } catch (err) {
    console.warn(`⚠️  Fear & Greed gagal: ${err.message} — filter ini akan dilewati\n`);
  }

  // Bantu: cari F&G untuk hari tertentu (midnight UTC)
  function getFG(ts) {
    // Cari timestamp midnight UTC hari itu
    const dayStart = ts - (ts % 86400);
    // Coba ±1 hari tolerance
    for (let delta = 0; delta <= 86400; delta += 3600) {
      if (fgMap[dayStart + delta]) return fgMap[dayStart + delta];
      if (fgMap[dayStart - delta]) return fgMap[dayStart - delta];
    }
    return null;
  }

  // ── Simulasi per siklus screener (setiap 30 menit) ────────────────────────
  const SCREENER_INTERVAL = 30 * 60; // 30 menit
  const WINDOW = 60; // butuh 60 candle untuk RSI+MA+MACD

  // Counter
  const stats = {
    total:           0,
    crashGuard:      0,
    extremeGreed:    0,
    extremeFear:     0,  // F&G Extreme Fear (bonus: mode buy)
    fearMode:        0,  // F&G Fear (sentimen ×1.1)
    greedMode:       0,  // F&G Greed (sentimen ×0.85)
    bearRegime:      0,  // Regime BEAR → threshold +1
    bullRegime:      0,
    neutralRegime:   0,
    crashGuardDates: [],
    extremeGreedDates: [],
  };

  // Kategori jam (WIB = UTC+7): blokir jam 01:00–03:59 WIB (contoh default)
  const NO_ENTRY_HOURS_WIB = [1, 2, 3];
  stats.noEntryHours = 0;

  // Volatilitas harian (dari candle1D) — gunakan close harian untuk regime detection
  // Kita pakai window 20 hari MA dari close 1H (close per candle)
  const closes = allCandles.map(c => c.close);

  // Iterasi setiap 30 menit simulasi screener
  for (let i = WINDOW; i < allCandles.length; i++) {
    const candle = allCandles[i];
    const ts = candle.time;

    // Hanya proses setiap 30 menit (screener interval)
    const minuteOfHour = Math.floor((ts % 3600) / 60);
    if (minuteOfHour !== 0 && minuteOfHour !== 30) continue;

    stats.total++;

    const window   = closes.slice(i - WINDOW, i + 1);
    const rsi      = calcRSI(window, 14);
    const ma50     = calcMA(window, 50);
    const ma20     = calcMA(window, 20);
    const lastClose = closes[i];

    // ── Jam WIB blokir ──────────────────────────────────────────────────────
    const hourWIB = ((Math.floor(ts / 3600) % 24) + 7) % 24;
    if (NO_ENTRY_HOURS_WIB.includes(hourWIB)) {
      stats.noEntryHours++;
    }

    // ── BTC 1H Crash Guard ──────────────────────────────────────────────────
    // MA bearish = close < MA50, RSI < 38
    const maBearish = ma50 && lastClose < ma50;
    const rsiLow    = rsi != null && rsi < 38;
    if (maBearish && rsiLow) {
      stats.crashGuard++;
      const dateStr = new Date(ts * 1000).toLocaleDateString('id-ID', { day: '2-digit', month: 'short' });
      if (!stats.crashGuardDates.includes(dateStr)) stats.crashGuardDates.push(dateStr);
    }

    // ── Regime detection (sederhana: MA20 vs MA50) ──────────────────────────
    if (ma20 && ma50) {
      if (ma20 > ma50 && lastClose > ma50)       stats.bullRegime++;
      else if (ma20 < ma50 && lastClose < ma50)  stats.bearRegime++;
      else                                        stats.neutralRegime++;
    }

    // ── Fear & Greed ─────────────────────────────────────────────────────────
    const fg = getFG(ts);
    if (fg) {
      if (fg.value >= 80)      { stats.extremeGreed++; }
      else if (fg.value >= 60) { stats.greedMode++; }
      else if (fg.value <= 25) { stats.extremeFear++; }
      else if (fg.value <= 40) { stats.fearMode++; }
    }
  }

  // ── Monthly breakdown: crash guard ────────────────────────────────────────
  const monthlyGuard = {};
  const monthlyTotal = {};
  for (let i = WINDOW; i < allCandles.length; i++) {
    const candle = allCandles[i];
    const ts = candle.time;
    const minuteOfHour = Math.floor((ts % 3600) / 60);
    if (minuteOfHour !== 0 && minuteOfHour !== 30) continue;

    const d = new Date(ts * 1000);
    const mo = d.toLocaleDateString('id-ID', { month: 'short', year: 'numeric' });
    monthlyTotal[mo] = (monthlyTotal[mo] || 0) + 1;

    const window    = closes.slice(i - WINDOW, i + 1);
    const rsi       = calcRSI(window, 14);
    const ma50      = calcMA(window, 50);
    const lastClose = closes[i];
    if (ma50 && lastClose < ma50 && rsi != null && rsi < 38) {
      monthlyGuard[mo] = (monthlyGuard[mo] || 0) + 1;
    }
  }

  // ── Print hasil ──────────────────────────────────────────────────────────
  const pct = (n) => ((n / stats.total) * 100).toFixed(1) + '%';
  const regimeTotal = stats.bullRegime + stats.bearRegime + stats.neutralRegime;

  console.log('─'.repeat(60));
  console.log(`  Total siklus screener disimulasikan: ${stats.total.toLocaleString('id-ID')}`);
  console.log('─'.repeat(60));
  console.log('');

  console.log('🛑  HARD BLOCK (entry 100% diblokir):');
  console.log(`    BTC Crash Guard (MA50 bearish + RSI<38) : ${stats.crashGuard.toString().padStart(5)} siklus  →  ${pct(stats.crashGuard)}`);
  console.log(`    F&G Extreme Greed (>80)                 : ${stats.extremeGreed.toString().padStart(5)} siklus  →  ${pct(stats.extremeGreed)}`);
  console.log(`    Jam WIB blokir (01:00–03:59)            : ${stats.noEntryHours.toString().padStart(5)} siklus  →  ${pct(stats.noEntryHours)}`);
  console.log('');
  console.log('⚠️  SOFT RESTRICTION (masih jalan, lebih selektif):');
  console.log(`    Regime BEAR (MA20 < MA50, close < MA50) : ${stats.bearRegime.toString().padStart(5)} siklus  →  ${pct(stats.bearRegime)} (threshold +1)`);
  console.log(`    F&G Extreme Fear (<25)                  : ${stats.extremeFear.toString().padStart(5)} siklus  →  ${pct(stats.extremeFear)} (sentimen ×1.25, beli lebih agresif)`);
  console.log(`    F&G Fear (25–40)                        : ${stats.fearMode.toString().padStart(5)} siklus  →  ${pct(stats.fearMode)} (sentimen ×1.10)`);
  console.log(`    F&G Greed (60–80)                       : ${stats.greedMode.toString().padStart(5)} siklus  →  ${pct(stats.greedMode)} (sentimen ×0.85)`);
  console.log('');
  console.log('📊  REGIME PASAR:');
  if (regimeTotal > 0) {
    console.log(`    Bull (MA20>MA50, close>MA50)  : ${pct(stats.bullRegime).padStart(6)} dari waktu`);
    console.log(`    Bear (MA20<MA50, close<MA50)  : ${pct(stats.bearRegime).padStart(6)} dari waktu`);
    console.log(`    Neutral/transisi              : ${pct(stats.neutralRegime).padStart(6)} dari waktu`);
  }
  console.log('');

  // Monthly crash guard
  console.log('📅  CRASH GUARD PER BULAN (% siklus terblokir):');
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  for (const [mo, total] of Object.entries(monthlyTotal).sort()) {
    const guard = monthlyGuard[mo] || 0;
    const p = ((guard / total) * 100).toFixed(0);
    const bar = '█'.repeat(Math.round(guard / total * 20));
    console.log(`    ${mo.padEnd(12)} ${p.padStart(3)}%  ${bar}`);
  }
  console.log('');

  // Estimasi dampak gabungan
  const hardBlockPct = (stats.crashGuard + stats.extremeGreed) / stats.total * 100;
  const jamBlokir    = NO_ENTRY_HOURS_WIB.length / 24 * 100;
  console.log('─'.repeat(60));
  console.log('💡  KESIMPULAN:');
  console.log(`    Hard block teknikal (crash+extremeGreed) : ~${hardBlockPct.toFixed(1)}% siklus`);
  console.log(`    Jam blokir WIB (bawaan 3 jam/hari)       : ~${jamBlokir.toFixed(1)}% siklus`);
  const totalBlock = Math.min(100, hardBlockPct + jamBlokir * (1 - hardBlockPct / 100));
  console.log(`    Estimasi total siklus di-skip            : ~${totalBlock.toFixed(1)}% dari waktu`);
  console.log(`    Estimasi siklus yang MUNGKIN beli        : ~${(100 - totalBlock).toFixed(1)}% dari waktu`);
  console.log('    (belum termasuk: rule engine score, volume filter, auto-blacklist)');
  console.log('─'.repeat(60));
}

main().catch(err => {
  console.error('Fatal:', err.message);
  process.exit(1);
});
