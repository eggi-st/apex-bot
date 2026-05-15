/**
 * Market Health | deteksi kondisi pasar secara agregat.
 *
 * Score 0–100 dari 4 komponen (masing-masing 0–25):
 *   breadth     | % pair IDR trading di upper half 24h range
 *   btcTrend    | BTC/IDR posisi vs MA50
 *   fearGreed   | Fear & Greed Index (contrarian: Fear = baik untuk beli)
 *   botPerform  | Win rate 10 trade terakhir bot
 *
 * Action:
 *   >= 65 → normal   | entry seperti biasa
 *   40–64 → cautious | lebih selektif, AI diperingatkan
 *   < 40  → pause    | skip semua entry baru
 */

const axios                       = require('axios');
const { getTickerAll }            = require('./exchange');
const { getFearGreedIndex }       = require('./sentiment');
const { getTradeHistory }         = require('../lessons');
const { toFloat }                 = require('../utils/number');
const logger                      = require('../utils/logger');

const CACHE_TTL = 15 * 60 * 1000; // 15 menit
let _cache   = null;
let _cacheAt = 0;

// ─── Breadth: % pair IDR di upper half 24h range ──────────────────────────────

function calcBreadth(tickers) {
  const STABLES = new Set(['usdt', 'usdc', 'busd', 'bidr', 'idrt', 'dai']);
  let bull = 0, total = 0;

  for (const [key, t] of Object.entries(tickers)) {
    if (!key.endsWith('_idr')) continue;
    const coin = key.replace('_idr', '');
    if (STABLES.has(coin)) continue;

    const h = toFloat(t.high);
    const l = toFloat(t.low);
    const c = toFloat(t.last);
    if (h <= l || h <= 0) continue;

    total++;
    if ((c - l) / (h - l) > 0.5) bull++;
  }

  const pct = total > 0 ? bull / total : 0.5;
  return { pct: +(pct * 100).toFixed(1), bull, total };
}

// ─── BTC Trend: posisi relatif vs MA50 ───────────────────────────────────────

async function calcBtcTrend() {
  try {
    // Indodax history_v2 pakai string '1D' untuk daily (bukan angka 1440)
    const res = await axios.get('https://indodax.com/tradingview/history_v2', {
      params: {
        symbol: 'BTCIDR',
        tf    : '1D',
        from  : Math.floor(Date.now() / 1000) - 86400 * 55,
        to    : Math.floor(Date.now() / 1000),
      },
      timeout: 10000,
    });
    const raw = res.data;
    if (!raw || raw.length < 30) return null;

    // Format: [{Time, Open, High, Low, Close, Volume}, ...]
    const closes = raw.map((c) => parseFloat(c.Close)).filter((v) => !isNaN(v));
    if (closes.length < 30) return null;
    const period = Math.min(50, closes.length);
    const ma     = closes.slice(-period).reduce((a, b) => a + b, 0) / period;
    const last   = closes[closes.length - 1];
    const dev    = ma > 0 ? (last - ma) / ma : 0;
    return { aboveMa50: last > ma, last: Math.round(last), ma50: Math.round(ma), deviationPct: +(dev * 100).toFixed(1), period };
  } catch {
    return null;
  }
}

// ─── Score dari komponen ──────────────────────────────────────────────────────

function scoreBreadth(b) {
  // < 30% bull → 0–7  |  30–50% → 8–12  |  50–70% → 13–20  |  > 70% → 21–25
  if (b.pct >= 70) return Math.round(21 + (b.pct - 70) / 30 * 4);
  if (b.pct >= 50) return Math.round(13 + (b.pct - 50) / 20 * 7);
  if (b.pct >= 30) return Math.round(8  + (b.pct - 30) / 20 * 4);
  return Math.round(b.pct / 30 * 7);
}

function scoreBtcTrend(btc) {
  if (!btc) return 12; // neutral jika data gagal
  const dev = btc.deviationPct;
  // Di atas MA50: 13–25  |  Di bawah: 0–12
  if (dev >= 0)  return Math.min(25, Math.round(13 + dev * 0.6));
  else           return Math.max(0,  Math.round(12 + dev * 0.6));
}

function scoreFearGreed(fg) {
  if (!fg) return 12;
  const v = fg.value; // 0–100
  // Contrarian: Fear → skor tinggi (beli saat orang takut), Greed → skor rendah
  if (v <= 20)       return Math.round(18 + (20 - v) / 20 * 7);   // 18–25 extreme fear
  if (v <= 40)       return Math.round(13 + (40 - v) / 20 * 5);   // 13–18 fear
  if (v <= 60)       return Math.round(10 + (60 - v) / 20 * 3);   // 10–13 neutral
  if (v <= 80)       return Math.round(4  + (80 - v) / 20 * 6);   // 4–10  greed
  return Math.round((100 - v) / 20 * 4);                           // 0–4   extreme greed
}

function scoreBotPerf(trades) {
  if (!trades || trades.length < 3) return 12;
  const wins = trades.filter((t) => (t.pnlPercent ?? t.pnl_percent ?? 0) > 0).length;
  const wr   = wins / trades.length;
  return Math.round(wr * 25);
}

// ─── Main ──────────────────────────────────────────────────────────────────────

async function getMarketHealth() {
  if (_cache && Date.now() - _cacheAt < CACHE_TTL) return _cache;

  const [tickerRes, fgRes, btcRes] = await Promise.allSettled([
    getTickerAll(),
    getFearGreedIndex(),
    calcBtcTrend(),
  ]);

  let recentTrades = [];
  try {
    const since30d = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    recentTrades = getTradeHistory(20, { since: since30d });
  } catch { /* non-fatal */ }

  // Breadth
  const breadthData = tickerRes.status === 'fulfilled' && tickerRes.value
    ? calcBreadth(tickerRes.value) : { pct: 50, bull: 0, total: 0 };
  const s1 = scoreBreadth(breadthData);

  // BTC trend
  const btcData = btcRes.status === 'fulfilled' ? btcRes.value : null;
  const s2 = scoreBtcTrend(btcData);

  // Fear & Greed
  const fgData = fgRes.status === 'fulfilled' ? fgRes.value : null;
  const s3 = scoreFearGreed(fgData);

  // Bot performance
  const s4 = scoreBotPerf(recentTrades);

  const score = s1 + s2 + s3 + s4;

  let action, reason;
  if (score >= 65) {
    action = 'normal';
    reason = 'Kondisi pasar baik';
  } else if (score >= 40) {
    action = 'cautious';
    reason = 'Kondisi pasar mixed | lebih selektif';
  } else {
    action = 'pause';
    reason = 'Kondisi pasar buruk | tahan entry baru';
  }

  // ── Recovery hint: apa yang harus naik supaya unpause/normal ──────────────
  // Tidak ada durasi tetap | bot recheck setiap screener cycle.
  // Hint ini membantu user paham mengapa pause masih aktif & komponen mana yang
  // paling realistic untuk recover.
  const POINTS_TO_CAUTIOUS = Math.max(0, 40 - score);
  const POINTS_TO_NORMAL   = Math.max(0, 65 - score);

  // Komponen dengan headroom terbesar = paling realistic naik
  // (semakin jauh dari max 25, semakin banyak ruang naik)
  const headrooms = [
    { name: 'breadth',    score: s1, max: 25, hint: 'pasar bullish (>50% pair di upper-half)' },
    { name: 'btcTrend',   score: s2, max: 25, hint: 'BTC naik di atas MA50' },
    { name: 'fearGreed',  score: s3, max: 25, hint: 'F&G makin Fear (<25 extreme)' },
    { name: 'botPerform', score: s4, max: 25, hint: 'win rate bot naik (butuh trade baru)' },
  ];
  headrooms.sort((a, b) => (b.max - b.score) - (a.max - a.score));
  const topRecovery = headrooms.slice(0, 2).map((h) => `${h.name}: +${h.max - h.score} headroom (${h.hint})`);

  const result = {
    score,
    action,
    reason,
    pointsToCautious: POINTS_TO_CAUTIOUS,  // 0 kalau sudah cautious/normal
    pointsToNormal  : POINTS_TO_NORMAL,    // 0 kalau sudah normal
    recoveryHints   : topRecovery,         // 2 komponen prioritas
    recheckIntervalMinutes: 15,            // re-evaluasi setiap screener cycle
    components: {
      breadth    : { score: s1, ...breadthData },
      btcTrend   : { score: s2, ...(btcData || { aboveMa50: null }) },
      fearGreed  : { score: s3, value: fgData?.value ?? null, signal: fgData?.signal ?? null },
      botPerform : { score: s4, recentTrades: recentTrades.length },
    },
    calculatedAt: new Date().toISOString(),
  };

  _cache   = result;
  _cacheAt = Date.now();

  logger.info(`[market-health] Score ${score}/100 (${action}) | breadth ${breadthData.pct}% | BTC ${btcData ? (btcData.aboveMa50 ? '▲' : '▼') + 'MA50' : '?'} | F&G ${fgData?.value ?? '?'} | botWR ${Math.round(s4 / 25 * 100)}%`);

  return result;
}

function invalidateCache() { _cache = null; _cacheAt = 0; }

module.exports = { getMarketHealth, invalidateCache };
