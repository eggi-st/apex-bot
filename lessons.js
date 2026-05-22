const fs = require('fs');
const path = require('path');
const { updateConfig, getConfig } = require('./config');
const { clamp } = require('./utils/number');
const { atomicWriteJSON } = require('./utils/atomicWrite');
const logger = require('./utils/logger');
const db = require('./utils/db');

const LESSONS_PATH = path.join(__dirname, 'data', 'lessons.json');

/** Flag agar auto-migration hanya jalan sekali per proses */
let _migrationDone = false;
let _useCountSaveTimer = null; // BUG-P4: debounce disk write untuk useCount increment

function load() {
  try {
    if (fs.existsSync(LESSONS_PATH)) {
      return JSON.parse(fs.readFileSync(LESSONS_PATH, 'utf8'));
    }
  } catch {
    logger.warn('[lessons] File corrupt, reset');
  }
  return { lessons: [], tradeHistory: [] };
}

/**
 * Auto-migrasi JSON → SQLite sekali saat pertama kali lessons.js digunakan.
 * Idempotent: tidak akan jalan lagi jika SQLite sudah punya data.
 */
function _ensureMigration() {
  if (_migrationDone) return;
  _migrationDone = true;

  try {
    const sqlCount = db.getTradeCount();

    // Migrasi JSON → SQLite jika SQLite kosong
    if (sqlCount === 0) {
      const data = load();
      const history = data.tradeHistory || [];
      if (history.length) {
        const result = db.migrateFromJSON(history);
        if (result.migrated > 0) logger.info(`[lessons] Auto-migrasi ke SQLite: ${result.migrated} trade`);
      }
    }

    // Fix #1: Sinkron totalTradeCount dengan SQLite agar trigger evolve/analyze benar
    const currentCount = db.getTradeCount();
    if (currentCount > 0) {
      const data = load();
      const oldCount = data.totalTradeCount || 0;
      if (oldCount < currentCount) {
        data.totalTradeCount = currentCount;
        save(data);
        logger.info(`[lessons] totalTradeCount disinkron: ${oldCount} → ${currentCount}`);
      }
    }
  } catch (err) {
    logger.warn(`[lessons] _ensureMigration gagal (non-fatal): ${err.message}`);
  }
}

function save(data) {
  try {
    atomicWriteJSON(LESSONS_PATH, data);
  } catch (err) {
    logger.error(`[lessons] Save gagal: ${err.message}`);
  }
}

// ─── Lessons CRUD ─────────────────────────────────────────────────────────────

function addLesson({ content, role = 'ALL', pinned = false }) {
  const data = load();
  const lesson = {
    id: `les_${Date.now()}`,
    content: (content || '').trim().slice(0, 500),
    role,
    pinned,
    createdAt: new Date().toISOString(),
    useCount: 0,
  };
  data.lessons.unshift(lesson);
  save(data);
  const preview = lesson.content;
  logger.info(`[lessons] Pelajaran baru: "${preview.length > 60 ? preview.slice(0, 60) + '…' : preview}"`);
  return lesson;
}

function getLessonsForContext(role, maxTotal = 15) {
  const data = load();
  const all = data.lessons || [];

  const pinned = all.filter((l) => l.pinned).slice(0, 5);
  const roleMatched = all
    .filter((l) => !l.pinned && (l.role === role || l.role === 'ALL'))
    .slice(0, 5);
  const recentLimit = Math.max(0, maxTotal - pinned.length - roleMatched.length);
  const recent = all
    .filter((l) => !l.pinned && l.role !== role && l.role !== 'ALL')
    .slice(0, recentLimit);

  const selected = [...pinned, ...roleMatched, ...recent];

  // Increment use count — write di-debounce 5s agar tidak spike disk I/O setiap buildSystemPrompt
  const selectedIds = new Set(selected.map((l) => l.id));
  data.lessons = data.lessons.map((l) =>
    selectedIds.has(l.id) ? { ...l, useCount: (l.useCount || 0) + 1 } : l
  );
  if (_useCountSaveTimer) clearTimeout(_useCountSaveTimer);
  _useCountSaveTimer = setTimeout(() => { try { save(data); } catch { /* non-fatal */ } _useCountSaveTimer = null; }, 5000);

  if (!selected.length) return '';
  // BUG-P1: sanitize content sebelum inject ke system prompt — cegah prompt injection via newline
  const sanitize = (s) => String(s || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 250);
  return selected.map((l, i) => `${i + 1}. [${l.role}] ${sanitize(l.content)}`).join('\n');
}

// ─── Trade Outcome Recording ──────────────────────────────────────────────────

const OUTCOME_THRESHOLDS = {
  GREAT: 0.05,
  GOOD: 0.01,
  NEUTRAL: -0.01,
  POOR: -0.05,
  // BAD: < -0.05
};

function categorizeOutcome(pnlPercent) {
  if (pnlPercent >= OUTCOME_THRESHOLDS.GREAT) return 'GREAT';
  if (pnlPercent >= OUTCOME_THRESHOLDS.GOOD) return 'GOOD';
  if (pnlPercent >= OUTCOME_THRESHOLDS.NEUTRAL) return 'NEUTRAL';
  if (pnlPercent >= OUTCOME_THRESHOLDS.POOR) return 'POOR';
  return 'BAD';
}

function recordTradeOutcome(closedPosition) {
  // BUG-FIX | reject input invalid supaya tidak pollute trade history dengan
  // pair=undefined atau pnlPercent=NaN yang menyebabkan stats salah.
  if (!closedPosition || typeof closedPosition !== 'object') {
    logger.warn('[lessons] recordTradeOutcome: input null/invalid, skip');
    return null;
  }
  const data = load();
  const { pair, strategy, entryPrice, exitPrice, pnlPercent, pnlIDR, entryTime, exitTime, stopLoss, takeProfit, exitReason, indicatorSnapshot, screenerCycleId, candidateRank, ruleScore } = closedPosition;

  // Required field validation
  if (!pair || typeof pair !== 'string') {
    logger.warn(`[lessons] recordTradeOutcome: pair missing/invalid (${pair}), skip`);
    return null;
  }
  if (typeof pnlPercent !== 'number' || !isFinite(pnlPercent)) {
    logger.warn(`[lessons] recordTradeOutcome: pnlPercent missing/invalid (${pnlPercent}) untuk ${pair}, skip`);
    return null;
  }

  const exitMs = new Date(exitTime).getTime();
  const entryMs = new Date(entryTime).getTime();
  const holdHours = (!isNaN(exitMs) && !isNaN(entryMs)) ? (exitMs - entryMs) / 3600000 : 0;
  const outcome = categorizeOutcome(pnlPercent);

  const record = {
    id: `trade_${Date.now()}`,
    pair,
    strategy,
    entryPrice,
    exitPrice,
    pnlPercent,
    pnlIDR,
    holdHours,
    outcome,
    exitReason:  exitReason || null,
    stopLoss,
    takeProfit,
    entryTime,
    closedAt:    exitTime,
    // Snapshot kondisi indikator saat entry | untuk analitik retroaktif
    // null untuk trade lama yang belum punya data ini
    indicatorSnapshot: indicatorSnapshot || null,
    // Kausal linkage ke screener session yang membuka posisi ini
    screenerCycleId: screenerCycleId || null,
    candidateRank:   candidateRank   ?? null,
    ruleScore:       ruleScore       ?? null,
  };

  // Simpan ke SQLite (primary) | non-blocking, tidak blok alur utama jika gagal
  try { db.insertTrade(record); } catch (err) {
    logger.warn(`[lessons] SQLite insertTrade gagal (non-fatal): ${err.message}`);
  }

  data.tradeHistory = data.tradeHistory || [];
  data.tradeHistory.unshift(record);
  if (data.tradeHistory.length > 200) data.tradeHistory.splice(200);

  // Sinkron counter dengan SQLite (source of truth).
  // getTradeCount() sudah include trade yang baru di-insert | tidak perlu increment manual.
  // Fallback ke +1 hanya jika SQLite tidak tersedia.
  try {
    const sqlCount = db.getTradeCount();
    data.totalTradeCount = Math.max(data.totalTradeCount || 0, sqlCount);
  } catch {
    data.totalTradeCount = (data.totalTradeCount || 0) + 1;
  }

  // Generate pelajaran otomatis untuk outcome yang menarik
  if (outcome === 'GREAT' || outcome === 'BAD') {
    generateAutoLesson(record, data);
  }

  // Resolve signal weights berdasarkan outcome | gunakan data yang sama (hindari load() ganda)
  const won = pnlPercent > 0;
  const posId = closedPosition.positionId || closedPosition.id;
  if (posId) {
    resolveSignalOutcomeInData(data, posId, won);
  }

  // Cek apakah perlu evolusi threshold (modifies data in-place; updateConfig writes ke file lain)
  // Dibungkus try/catch agar trade record + PnL tidak hilang jika evolveThresholds throw
  if (data.totalTradeCount % 5 === 0) {
    try { evolveThresholds(data); } catch (err) { logger.error(`[lessons] evolveThresholds error: ${err.message}`); }
  }

  // Learning loop: setiap 10 trade, analisis snapshot indikator untuk pola entry
  if (data.totalTradeCount % 10 === 0) {
    try { analyzeEntryPatterns(data); } catch (err) { logger.error(`[lessons] analyzeEntryPatterns error: ${err.message}`); }
  }

  // Single save di akhir | atomic write, tidak ada lost-update antar nested save
  save(data);
  logger.info(`[lessons] Trade dicatat: ${pair} | ${outcome} | P&L: ${(pnlPercent * 100).toFixed(2)}%`);

  return record;
}

// Internal: modifies data in-place, tidak load/save sendiri. Dipanggil dari recordTradeOutcome.
function resolveSignalOutcomeInData(data, positionId, won) {
  const entry = data.signalLog?.[positionId];
  if (!entry) return;

  data.signalHistory = data.signalHistory || [];
  for (const signal of (entry.signals || [])) {
    data.signalHistory.push({ signal, won, time: new Date().toISOString() });
  }
  delete data.signalLog[positionId];
  if (data.signalHistory.length > 500) data.signalHistory.splice(500);

  // Recalculate weights | modifies data.signalWeights in-place
  recalculateWeightsInData(data);
}

/**
 * Analisis snapshot indikator dari tradeHistory untuk menemukan pola entry.
 * Dipanggil setiap 10 trade | memodifikasi data in-place.
 *
 * Yang dianalisis:
 *   1. Jam WIB dengan win rate konsisten rendah → update noEntryHoursWIB
 *   2. RSI range yang paling profitabel → buat lesson otomatis
 *   3. Order type yang lebih baik (limit vs market)
 */
/**
 * @param {object} data
 * @param {object} [opts]
 * @param {boolean} [opts.skipConfigWrite=false] - BUG-15 FIX: bila true, skip updateConfig
 *   agar data simulasi (learnFromBacktest) tidak mencemari konfigurasi live (noEntryHoursWIB).
 */
function analyzeEntryPatterns(data, { skipConfigWrite = false } = {}) {
  // Kumpulkan trade yang punya indicatorSnapshot (trade baru post-implementasi)
  // Rolling 90-hari: trades lama tidak influence block/unblock.
  // Konsisten dengan getPairStatsRecent(30) — time-based, bukan count-based.
  // Tanpa ini: circular dependency — hour di-block → tidak ada trade baru →
  // WR tidak update → permanent block.
  const cutoff90d = Date.now() - 90 * 24 * 60 * 60 * 1000;
  const history = (data.tradeHistory || []).filter((t) => {
    if (!t.indicatorSnapshot) return false;
    const ts = t.closedAt ? new Date(t.closedAt).getTime() : NaN;
    return !isNaN(ts) && ts >= cutoff90d;
  });
  if (history.length < 10) return; // tidak cukup data

  const changes = [];

  // ── 1. Hourly win rate analysis ──────────────────────────────────────────
  // Kumpulkan data per jam WIB
  const hourStats = {};
  for (const t of history) {
    if (!t.indicatorSnapshot) continue;
    const h = t.indicatorSnapshot.hour_wib;
    if (h == null) continue;
    if (!hourStats[h]) hourStats[h] = { wins: 0, total: 0, totalPnl: 0 };
    hourStats[h].total++;
    hourStats[h].totalPnl += t.pnlPercent || 0;
    if ((t.pnlPercent || 0) > 0) hourStats[h].wins++;
  }

  // Jam dengan >= 10 trade dan win rate < 30% → masuk no-entry window
  // Jam dengan >= 10 trade dan win rate >= 40% → keluar dari no-entry window (recovery)
  // Minimal 10 trade untuk signifikansi statistik | 3 trade terlalu kecil (bias tinggi).
  const badHours  = Object.entries(hourStats)
    .filter(([, s]) => s.total >= 10 && s.wins / s.total < 0.30)
    .map(([h]) => parseInt(h, 10));
  const goodHours = Object.entries(hourStats)
    .filter(([, s]) => s.total >= 10 && s.wins / s.total >= 0.40)
    .map(([h]) => parseInt(h, 10));

  if (badHours.length > 0 || goodHours.length > 0) {
    const { getConfig, updateConfig } = require('./config');
    const config  = getConfig();
    const existing = config.noEntryHoursWIB || [];

    // Tambah jam buruk, hapus jam yang sudah pulih
    let newHours = [...new Set([...existing, ...badHours])].filter((h) => !goodHours.includes(h)).sort((a, b) => a - b);

    if (JSON.stringify(newHours) !== JSON.stringify(existing)) {
      // BUG-15 FIX: skip config write jika dipanggil dari learnFromBacktest (data simulasi)
      if (!skipConfigWrite) updateConfig('noEntryHoursWIB', newHours, 'lessons');
      const addedHours   = badHours.filter((h) => !existing.includes(h));
      const removedHours = goodHours.filter((h) => existing.includes(h));
      if (addedHours.length) {
        const lesson = `Auto no-entry: jam ${addedHours.join(', ')}:00 WIB ditambahkan ke noEntryHoursWIB karena win rate < 30% dari ${addedHours.map((h) => hourStats[h]?.total).join('/')} trade.`;
        addLessonToData(data, { content: lesson, role: 'SCREENER', pinned: true });
      }
      if (removedHours.length) {
        const lesson = `Auto recovery: jam ${removedHours.join(', ')}:00 WIB dihapus dari noEntryHoursWIB karena win rate sudah pulih >= 40% dari ${removedHours.map((h) => hourStats[h]?.total).join('/')} trade.`;
        addLessonToData(data, { content: lesson, role: 'SCREENER', pinned: false });
      }
      changes.push(`noEntryHoursWIB → [${newHours.join(', ')}]${removedHours.length ? ` (hapus jam ${removedHours.join(', ')})` : ''}`);
    }
  }

  // ── 2. RSI pattern analysis ───────────────────────────────────────────────
  // Temukan RSI bucket yang paling profitabel
  const rsiBuckets = { '<30': [], '30-40': [], '40-50': [], '50-60': [], '60-70': [], '>70': [] };
  for (const t of history) {
    const rsi = t.indicatorSnapshot.rsi_1h;
    if (rsi == null) continue;
    const bucket = rsi < 30 ? '<30' : rsi < 40 ? '30-40' : rsi < 50 ? '40-50' : rsi < 60 ? '50-60' : rsi < 70 ? '60-70' : '>70';
    rsiBuckets[bucket].push(t.pnlPercent || 0);
  }

  let bestBucket = null, bestWr = 0;
  for (const [bucket, pnls] of Object.entries(rsiBuckets)) {
    if (pnls.length < 4) continue;
    const wr = pnls.filter((p) => p > 0).length / pnls.length;
    if (wr > bestWr) { bestWr = wr; bestBucket = bucket; }
  }

  if (bestBucket && bestWr >= 0.65) {
    const n = rsiBuckets[bestBucket].length;
    const lesson = `Pattern: Entry saat RSI ${bestBucket} memiliki win rate ${(bestWr * 100).toFixed(0)}% dari ${n} trade. Prioritaskan range ini.`;
    // Hindari duplikasi | cek apakah lesson serupa sudah ada
    const isDup = (data.lessons || []).some((l) => l.content.includes(`RSI ${bestBucket}`) && l.auto);
    if (!isDup) {
      addLessonToData(data, { content: lesson, role: 'SCREENER', pinned: false });
      changes.push(`RSI best bucket: ${bestBucket} (WR ${(bestWr * 100).toFixed(0)}%)`);
    }
  }

  // ── 3. Limit vs Market order comparison ──────────────────────────────────
  const orderTypeStats = { limit: { wins: 0, total: 0 }, market: { wins: 0, total: 0 } };
  for (const t of history) {
    const ot = t.indicatorSnapshot.order_type || 'market';
    const key = ot === 'limit' ? 'limit' : 'market';
    orderTypeStats[key].total++;
    if ((t.pnlPercent || 0) > 0) orderTypeStats[key].wins++;
  }
  const lim = orderTypeStats.limit;
  const mkt = orderTypeStats.market;
  if (lim.total >= 5 && mkt.total >= 5) {
    const limWr = lim.wins / lim.total;
    const mktWr = mkt.wins / mkt.total;
    if (Math.abs(limWr - mktWr) >= 0.15) {
      const better = limWr > mktWr ? 'limit' : 'market';
      const lesson = `Order type: ${better} order menghasilkan win rate lebih tinggi (limit: ${(limWr*100).toFixed(0)}% vs market: ${(mktWr*100).toFixed(0)}% dari ${lim.total}/${mkt.total} trade).`;
      const isDup = (data.lessons || []).some((l) => l.content.includes('Order type:') && l.auto);
      if (!isDup) addLessonToData(data, { content: lesson, role: 'SCREENER', pinned: false });
    }
  }

  if (changes.length) {
    logger.info(`[lessons] analyzeEntryPatterns: ${changes.join(' | ')}`);
  }
}

// BUG-4 FIX: konstanta dideklarasikan di sini | sebelum recalculateWeightsInData
// yang pertama kali menggunakannya. Sebelumnya ada di bawah (~50 baris kemudian)
// sehingga dalam urutan source, fungsi mendahului konstanta yang digunakan.
// Sinyal yang dilacak | harus di-record saat entry
// Signal tracked untuk Darwinian weighting:
//   Original 10 (boolean): rsi_oversold, volume_above_ma, ma_bullish, bb_lower_touch,
//     macd_bullish, fear_greed_low, orderbook_buy_pressure, tf4h_*
//   Sprint 2a additions (boolean derived dari numeric):
//     volume_strong_spike : volume_ratio >= 2.0 (lebih kuat dari volume_above_ma yang cuma >MA)
//     rsi_rising          : rsiSlope3 > 0 (RSI naik 2 candle terakhir, momentum reversal)
//     multi_tf_oversold   : rsi_oversold AND tf4h_oversold (alignment 1H+4H)
//   Total: 13 signal. Weight default 1.0 sampai konvergen.
const TRACKED_SIGNALS = [
  // Original 10
  'rsi_oversold', 'volume_above_ma', 'ma_bullish', 'bb_lower_touch', 'macd_bullish',
  'fear_greed_low', 'orderbook_buy_pressure',
  'tf4h_bullish', 'tf4h_bearish', 'tf4h_oversold',
  // Sprint 2a | granular & composite
  'volume_strong_spike', 'rsi_rising', 'multi_tf_oversold',
];
const WEIGHT_MIN    = 0.3;
const WEIGHT_MAX    = 2.5;
const LOOKBACK_DAYS = 60;

function recalculateWeightsInData(data) {
  const cutoff = Date.now() - LOOKBACK_DAYS * 86400000;
  const history = (data.signalHistory || []).filter((h) => new Date(h.time).getTime() > cutoff);
  if (history.length < 10) return;

  const stats = {};
  for (const h of history) {
    if (!stats[h.signal]) stats[h.signal] = { wins: 0, total: 0 };
    stats[h.signal].total++;
    if (h.won) stats[h.signal].wins++;
  }

  const weights = {};
  for (const [signal, s] of Object.entries(stats)) {
    // n=10 minimum: di bawah ini, CI terlalu lebar untuk weight bermakna.
    // Contoh: 2/3 wins → WR 67%, CI 95% = [9%, 99%] — tidak actionable.
    // n=10 sejajarkan dengan global guard (history.length < 10) untuk konsistensi.
    if (s.total < 10) { weights[signal] = 1.0; continue; }
    const winRate = s.wins / s.total;
    const raw = 0.3 + winRate * 2.2;
    weights[signal] = parseFloat(clamp(raw, WEIGHT_MIN, WEIGHT_MAX).toFixed(3));
  }
  data.signalWeights = weights;
}

function generateAutoLesson(trade, data) {
  const strategy = trade.strategy?.trim() || null;
  if (!strategy) return;

  let content = '';

  if (trade.outcome === 'GREAT') {
    content = `PREFER: ${trade.pair} dengan strategi ${strategy} | menghasilkan +${(trade.pnlPercent * 100).toFixed(1)}% dalam ${trade.holdHours.toFixed(1)} jam.`;
    addLessonToData(data, { content, role: 'SCREENER', pinned: false });
  }

  if (trade.outcome === 'BAD') {
    content = `AVOID: ${trade.pair} dengan strategi ${strategy} | menghasilkan ${(trade.pnlPercent * 100).toFixed(1)}% dalam ${trade.holdHours.toFixed(1)} jam. Evaluasi ulang kondisi entry.`;
    addLessonToData(data, { content, role: 'SCREENER', pinned: false });
  }
}

function addLessonToData(data, { content, role, pinned }) {
  data.lessons = data.lessons || [];
  data.lessons.unshift({
    id: `les_${Date.now()}_auto`,
    content,
    role,
    pinned,
    createdAt: new Date().toISOString(),
    useCount: 0,
    auto: true,
  });
  // BUG-10 FIX: batasi ukuran lessons agar tidak tumbuh tanpa batas.
  // Pertahankan 200 lesson terbaru; pinned lesson lebih tahan karena biasanya sedikit.
  if (data.lessons.length > 200) data.lessons.splice(200);
}

// ─── Adaptive Threshold Evolution ────────────────────────────────────────────

function evolveThresholds(data) {
  const history = (data.tradeHistory || []).slice(0, 20);
  if (history.length < 5) return;

  const winners = history.filter((t) => t.outcome === 'GREAT' || t.outcome === 'GOOD');
  const losers = history.filter((t) => t.outcome === 'BAD' || t.outcome === 'POOR');

  const config = getConfig();
  const changes = [];
  const lossRate = losers.length / history.length;
  const winRate  = winners.length / history.length;

  // BUG-M3 FIX: threshold bisa naik (saat banyak loss) DAN turun (saat win rate pulih).
  // Ini mencegah bot makin konservatif tanpa batas setelah periode drawdown.
  // userBase HARUS konstanta | jika pakai Math.max(BASE, current), maka saat current sudah
  // naik ke 760M, userBase=760M dan cek recovery (current > userBase*1.1) selalu FALSE.
  const BASE_VOLUME = 500000000; // 500 juta IDR | floor dari user-config default
  const userBase    = BASE_VOLUME;

  if (lossRate > 0.5) {
    // Banyak loss → perketat volume minimum (naik 15%, max 3× base)
    const newMinVolume = clamp(
      config.minVolume24hIDR * 1.15,
      config.minVolume24hIDR,
      userBase * 3
    );
    updateConfig('minVolume24hIDR', Math.round(newMinVolume), 'lessons');
    changes.push(`minVolume24hIDR naik 15% ke ${Math.round(newMinVolume).toLocaleString('id-ID')}`);
  } else if (winRate >= 0.6 && config.minVolume24hIDR > userBase * 1.1) {
    // Win rate bagus dan threshold sudah naik → turunkan 10% ke arah base (recovery)
    const newMinVolume = clamp(
      config.minVolume24hIDR * 0.90,
      userBase,                  // tidak turun di bawah base
      config.minVolume24hIDR     // tidak naik
    );
    updateConfig('minVolume24hIDR', Math.round(newMinVolume), 'lessons');
    changes.push(`minVolume24hIDR turun 10% ke ${Math.round(newMinVolume).toLocaleString('id-ID')} (win rate ${(winRate * 100).toFixed(0)}%)`);
  }

  if (!losers.length) {
    if (changes.length) logger.info(`[lessons] Threshold evolution: ${changes.join(' | ')}`);
    return;
  }

  // Kalau losers punya hold duration pendek → naikkan batas minimum
  const avgLossHold = losers.reduce((s, t) => s + t.holdHours, 0) / losers.length;
  const avgWinHold = winners.length
    ? winners.reduce((s, t) => s + t.holdHours, 0) / winners.length
    : 0;

  if (avgLossHold < 2 && (winners.length === 0 || avgWinHold > avgLossHold * 2)) {
    const lesson = `Hindari exit terlalu cepat | rata-rata loss terjadi dalam ${avgLossHold.toFixed(1)} jam, sedangkan winner butuh ${avgWinHold.toFixed(1)} jam.`;
    addLessonToData(data, { content: lesson, role: 'MANAGER', pinned: true });
    changes.push('Tambah lesson: hindari exit terlalu cepat');
  }

  if (changes.length) {
    logger.info(`[lessons] Threshold evolution: ${changes.join(' | ')}`);
  }
}

// ─── Darwinian Signal Weighting ──────────────────────────────────────────────
// TRACKED_SIGNALS / WEIGHT_MIN / WEIGHT_MAX / LOOKBACK_DAYS dideklarasikan lebih
// atas (sebelum recalculateWeightsInData) | BUG-4 FIX.
// recalculateWeights (standalone, call save() sendiri) dihapus | BUG-11 FIX:
// dead code yang tidak pernah dipanggil + path save berbeda dari recalculateWeightsInData.

function recordSignalsAtEntry(positionId, signals = []) {
  const data = load();
  data.signalLog = data.signalLog || {};
  data.signalLog[positionId] = { signals, entryTime: new Date().toISOString() };
  save(data);
}

function getSignalWeights() {
  const data = load();
  const weights = data.signalWeights || {};
  // Default weight 1.0 untuk sinyal yang belum punya data
  return TRACKED_SIGNALS.reduce((acc, s) => {
    acc[s] = weights[s] ?? 1.0;
    return acc;
  }, {});
}

/**
 * Format signal weights untuk LLM context.
 *
 * Mode (dikontrol oleh config.signalWeightsFormat):
 *   'normal'  : satu signal per baris dengan bar visual + label interpretive.
 *               Lebih readable manusia, total ~180 token.
 *   'compact' : kelompok per baris, format key=value. Hemat ~60% token.
 *               Risiko: AI behavior bisa sedikit berbeda (format kurang biasa
 *               untuk weight context). Belum di-validate via A/B test.
 *
 * Default: 'normal' (aman, behavior stabil).
 */
function formatWeightsForLLM() {
  const weights = getSignalWeights();
  const sorted = Object.entries(weights).sort((a, b) => b[1] - a[1]);

  // Lazy require config untuk hindari circular dep
  let mode = 'normal';
  try {
    const { getConfig } = require('./config');
    mode = getConfig().signalWeightsFormat || 'normal';
  } catch { /* fallback ke normal */ }

  if (mode === 'compact') {
    // Format compact: 3 signal per baris, key=value, sorted desc.
    // Hemat ~60% token tapi behavior AI mungkin sedikit berbeda.
    const lines = [];
    const PER_LINE = 3;
    for (let i = 0; i < sorted.length; i += PER_LINE) {
      const chunk = sorted.slice(i, i + PER_LINE);
      lines.push('  ' + chunk.map(([s, w]) => `${s}=${w.toFixed(2)}`).join('  '));
    }
    return 'SIGNAL WEIGHTS (sort desc, dari Darwinian learning):\n' + lines.join('\n');
  }

  // Mode 'normal' (default): satu signal per baris dengan bar visual + label
  return 'Signal weights (dari histori trading):\n' +
    sorted.map(([s, w]) => {
      const bar = '█'.repeat(Math.round(w * 2));
      const label = w >= 1.5 ? '↑ terpercaya' : w <= 0.6 ? '↓ lemah' : '';
      return `  ${s.padEnd(28)} ${w.toFixed(2)} ${bar} ${label}`;
    }).join('\n');
}

// ─── Stats ────────────────────────────────────────────────────────────────────

function getStats({ since = null } = {}) {
  _ensureMigration();

  // Coba SQLite dulu | jauh lebih cepat untuk dataset besar
  const sqlStats = db.getTradeStats({ since });
  const data = load(); // masih dibutuhkan untuk lessonCount

  if (sqlStats && sqlStats.total > 0) {
    const { total, wins, total_pnl_idr, avg_pnl_percent } = sqlStats;
    return {
      total,
      wins:          wins || 0,
      losses:        total - (wins || 0),
      winRate:       total > 0 ? ((wins || 0) / total * 100).toFixed(1) + '%' : 'N/A',
      totalPnlIDR:   total_pnl_idr || 0,
      avgPnlPercent: avg_pnl_percent != null ? (avg_pnl_percent * 100).toFixed(2) + '%' : '0.00%',
      lessonCount:   (data.lessons || []).length,
      source:        'sqlite',
    };
  }

  // Fallback ke JSON
  const history = data.tradeHistory || [];
  if (!history.length) return { total: 0, lessonCount: (data.lessons || []).length };

  const wins = history.filter((t) => t.pnlPercent > 0).length;
  const totalPnl = history.reduce((s, t) => s + (t.pnlIDR || 0), 0);
  const avgPnl = history.reduce((s, t) => s + (t.pnlPercent || 0), 0) / history.length;

  return {
    total: history.length,
    wins,
    losses: history.length - wins,
    winRate: (wins / history.length * 100).toFixed(1) + '%',
    totalPnlIDR: totalPnl,
    avgPnlPercent: (avgPnl * 100).toFixed(2) + '%',
    lessonCount: (data.lessons || []).length,
    source: 'json',
  };
}

// ─── Pair Performance & Auto-blacklist ───────────────────────────────────────

function getPairStats() {
  _ensureMigration();

  // Coba SQLite dulu
  const sqlRows = db.getPairStats();
  if (sqlRows && sqlRows.length > 0) {
    return sqlRows.map((r) => ({
      pair:        r.pair,
      total:       r.total,
      wins:        r.wins || 0,
      losses:      r.total - (r.wins || 0),
      winRate:     r.total > 0 ? (r.wins || 0) / r.total : 0,
      totalPnlIDR: r.total_pnl_idr || 0,
      avgPnlIDR:   r.total > 0 ? (r.total_pnl_idr || 0) / r.total : 0,
      lastTrade:   r.last_trade,
    }));
  }

  // Fallback ke JSON
  const data = load();
  const history = data.tradeHistory || [];

  const map = {};
  for (const t of history) {
    if (!map[t.pair]) map[t.pair] = { wins: 0, total: 0, pnlIDR: 0, lastTrade: null };
    map[t.pair].total++;
    map[t.pair].pnlIDR += t.pnlIDR || 0;
    if ((t.pnlPercent || 0) > 0) map[t.pair].wins++;
    if (!map[t.pair].lastTrade || t.closedAt > map[t.pair].lastTrade) {
      map[t.pair].lastTrade = t.closedAt;
    }
  }

  return Object.entries(map).map(([pair, s]) => ({
    pair,
    total: s.total,
    wins: s.wins,
    losses: s.total - s.wins,
    winRate: s.total > 0 ? s.wins / s.total : 0,
    totalPnlIDR: s.pnlIDR,
    avgPnlIDR: s.total > 0 ? s.pnlIDR / s.total : 0,
    lastTrade: s.lastTrade,
  })).sort((a, b) => b.total - a.total);
}

// Pair stats rolling window | hanya trade dalam windowDays hari terakhir.
// Digunakan di system prompt agar LLM tidak menghukum pair berdasarkan data basi.
function getPairStatsRecent(windowDays = 30) {
  _ensureMigration();

  // Coba SQLite dulu
  const sqlRows = db.getPairStatsRecent(windowDays);
  if (sqlRows && sqlRows.length > 0) {
    return sqlRows.map((r) => ({
      pair:        r.pair,
      total:       r.total,
      wins:        r.wins || 0,
      losses:      r.total - (r.wins || 0),
      winRate:     r.total > 0 ? (r.wins || 0) / r.total : 0,
      totalPnlIDR: r.total_pnl_idr || 0,
      avgPnlIDR:   r.total > 0 ? (r.total_pnl_idr || 0) / r.total : 0,
      lastTrade:   r.last_trade,
    }));
  }

  // Fallback ke JSON dengan filter tanggal
  const data = load();
  const since = Date.now() - windowDays * 86400000;
  const history = (data.tradeHistory || []).filter((t) => {
    const ts = t.closedAt ? new Date(t.closedAt).getTime() : 0;
    return ts >= since;
  });

  const map = {};
  for (const t of history) {
    if (!map[t.pair]) map[t.pair] = { wins: 0, total: 0, pnlIDR: 0, lastTrade: null };
    map[t.pair].total++;
    map[t.pair].pnlIDR += t.pnlIDR || 0;
    if ((t.pnlPercent || 0) > 0) map[t.pair].wins++;
    if (!map[t.pair].lastTrade || t.closedAt > map[t.pair].lastTrade) {
      map[t.pair].lastTrade = t.closedAt;
    }
  }

  return Object.entries(map).map(([pair, s]) => ({
    pair,
    total: s.total,
    wins: s.wins,
    losses: s.total - s.wins,
    winRate: s.total > 0 ? s.wins / s.total : 0,
    totalPnlIDR: s.pnlIDR,
    avgPnlIDR: s.total > 0 ? s.pnlIDR / s.total : 0,
    lastTrade: s.lastTrade,
  })).sort((a, b) => b.total - a.total);
}

function getAutoBlacklist(minTrades = 5, maxWinRate = 0.25) {
  // BUG-FIX | JavaScript default parameter tidak fallback kalau caller pass null.
  // getAutoBlacklist(null, null) -> minTrades=null, lalu `s.total >= null` coerce
  // ke 0 -> match semua pair. Pakai eksplisit null check.
  if (minTrades == null)  minTrades = 5;
  if (maxWinRate == null) maxWinRate = 0.25;
  const stats = getPairStats();
  return stats
    .filter((s) => s.total >= minTrades && s.winRate <= maxWinRate)
    .map((s) => s.pair);
}

function getTradeHistory(limit = 200, { offset = 0, pair = null, outcome = null, since = null } = {}) {
  _ensureMigration();

  // Coba SQLite dulu | support filtering + offset
  const sqlRows = db.getTrades({ limit, offset, pair, outcome, since });
  if (sqlRows && sqlRows.length > 0) {
    // Normalize snake_case → camelCase untuk kompatibilitas
    return sqlRows.map((r) => ({
      id:         r.id,
      pair:       r.pair,
      strategy:   r.strategy,
      entryPrice: r.entry_price,
      exitPrice:  r.exit_price,
      pnlPercent: r.pnl_percent,
      pnlIDR:     r.pnl_idr,
      holdHours:  r.hold_hours,
      outcome:    r.outcome,
      stopLoss:   r.stop_loss,
      takeProfit: r.take_profit,
      entryTime:  r.entry_time,
      closedAt:   r.closed_at,
    }));
  }

  // Fallback ke JSON | apply same filters as SQLite version
  const data = load();
  let history = data.tradeHistory || [];
  if (pair)    history = history.filter((t) => t.pair === pair);
  if (outcome) history = history.filter((t) => t.outcome === outcome);
  if (since)   history = history.filter((t) => t.closedAt && t.closedAt >= since);
  return history.slice(offset, offset + limit);
}

/**
 * Hitung total trade history (untuk pagination metadata).
 * Cepat | pakai SQL COUNT, no row scan.
 */
function getTradeHistoryCount({ pair = null, outcome = null, since = null } = {}) {
  _ensureMigration();
  const n = db.getTradesCount({ pair, outcome, since });
  if (n != null) return n;
  // Fallback ke JSON
  const data = load();
  let history = data.tradeHistory || [];
  if (pair)    history = history.filter((t) => t.pair === pair);
  if (outcome) history = history.filter((t) => t.outcome === outcome);
  if (since)   history = history.filter((t) => t.closedAt && t.closedAt >= since);
  return history.length;
}

// ─── Cleanup: hapus lessons bertentangan & duplikat ──────────────────────────

/**
 * Bersihkan lessons yang:
 *  1. Kontradiksi: pair yang sama ada di AVOID sekaligus PREFER
 *     → cek pair stats sekarang, hapus yang salah
 *  2. Duplikat: AVOID/PREFER untuk pair yang sama lebih dari 1
 *     → simpan hanya yang paling baru (index 0 = paling atas = paling baru)
 *
 * @returns {{ removed: number, changes: string[] }}
 */
function cleanupLessons() {
  const data = load();
  const lessons = data.lessons || [];
  const changes = [];
  const toRemove = new Set();

  // Kumpulkan indeks AVOID dan PREFER per pair
  const avoidMap  = new Map(); // pair → [idx, ...]
  const preferMap = new Map();

  lessons.forEach((l, i) => {
    if (!l.auto) return;
    const av = l.content.match(/^AVOID:\s+([\w/]+)/i);
    const pr = l.content.match(/^PREFER:\s+([\w/]+)/i);
    if (av) {
      const p = av[1].toUpperCase();
      if (!avoidMap.has(p))  avoidMap.set(p, []);
      avoidMap.get(p).push(i);
    }
    if (pr) {
      const p = pr[1].toUpperCase();
      if (!preferMap.has(p)) preferMap.set(p, []);
      preferMap.get(p).push(i);
    }
  });

  // Ambil pair stats untuk keputusan kontradiksi
  const pairStats = getPairStats();
  const statByPair = Object.fromEntries(pairStats.map(s => [s.pair, s]));

  // 1. Kontradiksi AVOID vs PREFER untuk pair yang sama
  for (const [pair, avIdxs] of avoidMap) {
    if (!preferMap.has(pair)) continue;
    const prIdxs = preferMap.get(pair);
    const s      = statByPair[pair];
    const wr     = s ? s.winRate : 0;
    const pnl    = s ? s.totalPnlIDR : 0;

    if (!s || s.total < 3) {
      // Data belum cukup | hapus keduanya
      [...avIdxs, ...prIdxs].forEach(i => toRemove.add(i));
      changes.push(`${pair}: hapus AVOID+PREFER (trade < 3, belum cukup data)`);
    } else if (wr < 0.45 || pnl < 0) {
      // Lebih banyak rugi → hapus PREFER, pertahankan AVOID terbaru
      prIdxs.forEach(i => toRemove.add(i));
      avIdxs.slice(1).forEach(i => toRemove.add(i)); // dedup: simpan hanya index 0
      changes.push(`${pair}: hapus PREFER (WR ${(wr*100).toFixed(0)}%, PnL ${pnl.toFixed(0)})`);
    } else if (wr >= 0.55 && pnl > 0) {
      // Lebih banyak untung → hapus AVOID, pertahankan PREFER terbaru
      avIdxs.forEach(i => toRemove.add(i));
      prIdxs.slice(1).forEach(i => toRemove.add(i));
      changes.push(`${pair}: hapus AVOID (WR ${(wr*100).toFixed(0)}%, PnL ${pnl.toFixed(0)})`);
    } else {
      // Borderline | hapus semua, biarkan bot tulis ulang setelah lebih banyak data
      [...avIdxs, ...prIdxs].forEach(i => toRemove.add(i));
      changes.push(`${pair}: hapus AVOID+PREFER (borderline WR ${(wr*100).toFixed(0)}%)`);
    }
  }

  // 2. Dedup: AVOID/PREFER untuk pair yang sama tanpa kontradiksi (simpan index 0 = terbaru)
  for (const [pair, idxs] of avoidMap) {
    if (idxs.length > 1) {
      idxs.slice(1).filter(i => !toRemove.has(i)).forEach(i => {
        toRemove.add(i);
        changes.push(`${pair}: hapus AVOID duplikat (#${i})`);
      });
    }
  }
  for (const [pair, idxs] of preferMap) {
    if (idxs.length > 1) {
      idxs.slice(1).filter(i => !toRemove.has(i)).forEach(i => {
        toRemove.add(i);
        changes.push(`${pair}: hapus PREFER duplikat (#${i})`);
      });
    }
  }

  if (toRemove.size > 0) {
    data.lessons = lessons.filter((_, i) => !toRemove.has(i));
    save(data);
    logger.info(`[lessons] cleanupLessons: hapus ${toRemove.size} lesson | ${changes.join(' | ')}`);
  } else {
    logger.info('[lessons] cleanupLessons: tidak ada yang perlu dibersihkan');
  }

  return { removed: toRemove.size, changes };
}

// ─── Batch learning dari backtest ────────────────────────────────────────────

/**
 * Feed hasil backtest ke sistem pembelajaran tanpa mencemari tradeHistory/SQLite.
 *
 * Yang di-update:
 *  1. signalHistory  → recalculate signalWeights
 *  2. analyzeEntryPatterns (jam buruk, RSI bucket) atas trade simulasi
 *  3. Auto-lesson ringkasan backtest
 *
 * Yang TIDAK di-update: tradeHistory, SQLite, totalTradeCount, evolveThresholds.
 *
 * @param {Array}  btTrades  - array trade dari runBacktest() (sudah ada signals + indicatorSnapshot)
 * @param {object} meta      - { pair, stats } dari runBacktest()
 * @returns {{ signalEntriesAdded, weightsUpdated, lessonsAdded }}
 */
function learnFromBacktest(btTrades, { pair, stats }) {
  if (!btTrades || !btTrades.length) return { signalEntriesAdded: 0, weightsUpdated: 0, lessonsAdded: 0 };

  const data = load();
  data.signalHistory = data.signalHistory || [];

  // 1. Kumpulkan sinyal dari semua trade simulasi
  const newEntries = [];
  for (const t of btTrades) {
    if (t.reason === 'END') continue; // jangan hitung trade yang dipaksa tutup
    const won = t.pnlPct > 0;
    for (const sig of (t.signals || [])) {
      newEntries.push({ signal: sig, won, time: new Date().toISOString(), source: 'backtest' });
    }
  }

  // Prepend ke signalHistory (maks 200 dari backtest agar tidak mendominasi trade nyata)
  if (newEntries.length) {
    data.signalHistory = [...newEntries.slice(0, 200), ...data.signalHistory].slice(0, 500);
    recalculateWeightsInData(data);
  }

  // 2. Analisis pola entry atas trade simulasi
  const simulatedHistory = btTrades
    .filter((t) => t.reason !== 'END')
    .map((t) => ({
      pair,
      pnlPercent       : t.pnlPct / 100,
      indicatorSnapshot: t.indicatorSnapshot || null,
      strategy         : 'backtest',
      outcome          : categorizeOutcome(t.pnlPct / 100),
      holdHours        : t.holdCandles && stats.tf
        ? +(t.holdCandles / ({ '15m': 96, '30m': 48, '1h': 24, '4h': 6, '1d': 1 }[stats.tf] || 24) * 24).toFixed(1)
        : 0,
    }));

  // Jalankan analyzeEntryPatterns atas data simulasi saja (tidak campur tradeHistory)
  // BUG-15 FIX: skipConfigWrite=true agar noEntryHoursWIB tidak ditulis ke user-config.json
  // berdasarkan data simulasi. Sebelumnya: simulasi bisa block jam entry live secara permanen.
  const origHistory  = data.tradeHistory;
  data.tradeHistory  = simulatedHistory;
  try { analyzeEntryPatterns(data, { skipConfigWrite: true }); } catch (err) { logger.warn(`[lessons] learnFromBacktest analyzeEntryPatterns: ${err.message}`); }
  data.tradeHistory  = origHistory;

  // 3. Auto-lesson ringkasan backtest
  let lessonsAdded = 0;
  const realTrades = btTrades.filter((t) => t.reason !== 'END');
  if (realTrades.length >= 5) {
    const wr       = realTrades.length ? (realTrades.filter((t) => t.pnlPct > 0).length / realTrades.length * 100).toFixed(0) : 0;
    const totalPnl = realTrades.reduce((s, t) => s + t.pnlPct, 0).toFixed(1);
    const content  = `Backtest ${pair} ${stats.tf} ${stats.days}d (SL ${stats.sl}% TP ${stats.tp}% minScore ${stats.minScore}): ${realTrades.length} trade, win rate ${wr}%, total P&L ${totalPnl > 0 ? '+' : ''}${totalPnl}%.`;
    // Cegah duplikasi | cek apakah ringkasan pair+tf+days sudah ada
    const dupKey = `Backtest ${pair} ${stats.tf} ${stats.days}d`;
    const isDup  = (data.lessons || []).some((l) => l.auto && l.content.startsWith(dupKey));
    if (!isDup) {
      addLessonToData(data, { content, role: 'SCREENER', pinned: false });
      lessonsAdded++;
    }
  }

  save(data);
  logger.info(`[lessons] learnFromBacktest: ${newEntries.length} sinyal, ${Object.keys(data.signalWeights || {}).length} bobot diperbarui, ${lessonsAdded} lesson baru`);

  return {
    signalEntriesAdded: newEntries.length,
    weightsUpdated    : Object.keys(data.signalWeights || {}).length,
    lessonsAdded,
  };
}

module.exports = {
  addLesson,
  getLessonsForContext,
  recordTradeOutcome,
  learnFromBacktest,
  cleanupLessons,
  getStats,
  getPairStats,
  getPairStatsRecent,
  getAutoBlacklist,
  recordSignalsAtEntry,
  getSignalWeights,
  formatWeightsForLLM,
  getTradeHistory,
  getTradeHistoryCount,
  TRACKED_SIGNALS,
};
