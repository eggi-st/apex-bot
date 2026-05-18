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
const fs                          = require('fs');
const path                        = require('path');
const { getTickerAll }            = require('./exchange');
const { getFearGreedIndex }       = require('./sentiment');
const { getTradeHistory }         = require('../lessons');
const { toFloat }                 = require('../utils/number');
const { atomicWriteJSON }         = require('../utils/atomicWrite');
const logger                      = require('../utils/logger');

const CACHE_TTL = 15 * 60 * 1000; // 15 menit
let _cache    = null;
let _cacheAt  = 0;
let _inFlight = null; // BUG-05: dedup concurrent calls | cegah _updatePauseTracking dipanggil 2x

// File terpisah untuk pause history (tidak campur dengan state.json yang sering ditulis)
const PAUSE_LOG_PATH = path.join(__dirname, '..', 'data', 'market-health-pauses.json');
const MAX_HISTORY    = 30; // simpan 30 pause session terakhir

// Optional Telegram notifier (DI dari scheduler.start)
let _telegramNotify = null;
function setNotifier(fn) { _telegramNotify = (typeof fn === 'function') ? fn : null; }

// Cooldown anti-spam | hanya kirim notif transition kalau >2 jam sejak notif terakhir.
// Cegah flapping kalau score osilasi di sekitar threshold 40 (39 → 41 → 38 → 40).
let _lastNotifAt = 0;
const NOTIF_COOLDOWN_MS = 2 * 60 * 60 * 1000;

function _emitTelegram(message) {
  if (!_telegramNotify) return;
  // Check config flag | default OFF supaya tidak spam
  let enabled = false;
  try {
    enabled = !!require('../config').getConfig().notifyMarketHealthChange;
  } catch { /* fallback off */ }
  if (!enabled) return;
  // Cooldown anti-flapping
  if (Date.now() - _lastNotifAt < NOTIF_COOLDOWN_MS) return;
  _lastNotifAt = Date.now();
  Promise.resolve(_telegramNotify(message)).catch(() => {});
}

function _loadPauseLog() {
  try {
    if (fs.existsSync(PAUSE_LOG_PATH)) {
      return JSON.parse(fs.readFileSync(PAUSE_LOG_PATH, 'utf8'));
    }
  } catch (err) {
    logger.warn(`[market-health] Load pause log gagal: ${err.message}`);
  }
  return { current: null, history: [] };
}

function _savePauseLog(data) {
  try {
    atomicWriteJSON(PAUSE_LOG_PATH, data);
  } catch (err) {
    logger.warn(`[market-health] Save pause log gagal: ${err.message}`);
  }
}

/**
 * Update pause tracking saat action berubah (transition).
 * Skema:
 *   current = { startedAt, startScore } | null jika tidak sedang pause
 *   history = [ { startedAt, endedAt, durationMs, durationStr,
 *                 startScore, endScore, maxScore, minScore } ]
 */
function _updatePauseTracking(action, score) {
  const log = _loadPauseLog();
  const now = new Date().toISOString();
  const isPause = action === 'pause';
  const wasPause = !!log.current;

  if (isPause && !wasPause) {
    // Transition: non-pause → pause | mulai session baru
    log.current = {
      startedAt:  now,
      startScore: score,
      minScore:   score,
      maxScore:   score,
      lastSeenAt: now,
    };
    logger.info(`[market-health] Pause session dimulai (score ${score})`);
    _savePauseLog(log);
    _emitTelegram(
      `🛑 *Market Health PAUSE aktif*\n` +
      `Score turun ke ${score}/100 (threshold 40).\n` +
      `Entry baru diblokir sampai pasar membaik.`
    );
  } else if (isPause && wasPause) {
    // Masih pause | update tracking min/max & lastSeenAt
    if (score < log.current.minScore) log.current.minScore = score;
    if (score > log.current.maxScore) log.current.maxScore = score;
    log.current.lastSeenAt = now;
    _savePauseLog(log);
  } else if (!isPause && wasPause) {
    // Transition: pause → non-pause | tutup session & push ke history
    const startMs = new Date(log.current.startedAt).getTime();
    const durationMs = Date.now() - startMs;
    const session = {
      startedAt:   log.current.startedAt,
      endedAt:     now,
      durationMs,
      durationStr: _formatDuration(durationMs),
      startScore:  log.current.startScore,
      endScore:    score,
      maxScore:    log.current.maxScore,
      minScore:    log.current.minScore,
    };
    log.history.unshift(session);
    if (log.history.length > MAX_HISTORY) log.history.splice(MAX_HISTORY);
    log.current = null;
    logger.info(`[market-health] Pause session selesai (durasi ${session.durationStr}, score akhir ${score})`);
    _savePauseLog(log);
    _emitTelegram(
      `✅ *Market Health UNPAUSE*\n` +
      `Score naik ke ${score}/100 (action: ${action}).\n` +
      `Durasi pause: *${session.durationStr}*\n` +
      `Bot mulai cari entry lagi.`
    );
  }
  // !isPause && !wasPause | no-op
  return log;
}

function _formatDuration(ms) {
  // BUG-FIX | handle negative duration (clock drift atau corrupted file)
  if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '<1m';
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;  // BUG-04: typo 'd' (hari) → 's' (detik)
  const totalMin = Math.floor(ms / 60_000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) return `${m}m`;
  return `${h}j ${m}m`;
}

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
  // BUG-05: dua caller concurrent melewati cache check → keduanya panggil _updatePauseTracking
  // → duplicate pause log entry untuk transisi yang sama.
  if (_inFlight) return _inFlight;
  _inFlight = _computeMarketHealth().finally(() => { _inFlight = null; });
  return _inFlight;
}

async function _computeMarketHealth() {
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

  // ── Update pause tracking (detect transition) ─────────────────────────────
  const pauseLog = _updatePauseTracking(action, score);

  // Current pause duration (live, hitung di sini supaya konsisten)
  let currentPauseDuration = null;
  if (pauseLog.current) {
    const elapsed = Date.now() - new Date(pauseLog.current.startedAt).getTime();
    currentPauseDuration = {
      startedAt:   pauseLog.current.startedAt,
      elapsedMs:   elapsed,
      elapsedStr:  _formatDuration(elapsed),
      minScore:    pauseLog.current.minScore,
      maxScore:    pauseLog.current.maxScore,
    };
  }

  // Last 5 pause sessions untuk reference user
  const recentPauses = (pauseLog.history || []).slice(0, 5).map((s) => ({
    startedAt:  s.startedAt,
    endedAt:    s.endedAt,
    durationStr: s.durationStr,
    minScore:   s.minScore,
    maxScore:   s.maxScore,
  }));

  const result = {
    score,
    action,
    reason,
    pointsToCautious: POINTS_TO_CAUTIOUS,  // 0 kalau sudah cautious/normal
    pointsToNormal  : POINTS_TO_NORMAL,    // 0 kalau sudah normal
    recoveryHints   : topRecovery,         // 2 komponen prioritas
    recheckIntervalMinutes: 15,            // re-evaluasi setiap screener cycle
    // Pause history & current session info
    currentPause    : currentPauseDuration,  // null kalau tidak sedang pause
    recentPauses    : recentPauses,          // 5 session terakhir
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

module.exports = { getMarketHealth, invalidateCache, setNotifier };
