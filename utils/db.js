/**
 * SQLite wrapper | penyimpanan trade history yang efisien dan bisa di-query.
 *
 * Mengapa SQLite bukan JSON:
 *   - JSON: baca file penuh setiap query, tidak bisa filter/aggregate
 *   - SQLite: index, query per pair/tanggal, tidak ada file-read O(n)
 *   - better-sqlite3: synchronous API, tidak ada callback hell, performa tinggi
 *
 * Install: npm install better-sqlite3
 *
 * File database: data/apex.db
 * Backward-compatible: jika module belum diinstall, semua fungsi return null/[]
 * sehingga lessons.js tetap berjalan dengan fallback ke JSON.
 */

const path   = require('path');
const logger = require('./logger');

const DB_PATH = process.env.APEX_DB_PATH || path.join(__dirname, '..', 'data', 'apex.db');

let _db = null;

// BUG-8 FIX: cache kolom yang sudah di-ensure agar PRAGMA tidak dijalankan tiap insertTrade
const _ensuredColumnsCache = new Set();

function getDb() {
  if (_db) return _db;

  let Database;
  try {
    Database = require('better-sqlite3');
  } catch {
    // Module belum diinstall | graceful degradation
    return null;
  }

  try {
    _db = new Database(DB_PATH);
    _db.pragma('journal_mode = WAL');   // Write-Ahead Logging: lebih cepat & safe untuk concurrent reads
    _db.pragma('foreign_keys = ON');
    _db.pragma('synchronous = NORMAL'); // trade off: sedikit lebih cepat, masih crash-safe
    _migrate(_db);
    logger.info('[db] SQLite aktif: data/apex.db');
  } catch (err) {
    logger.error(`[db] Gagal inisialisasi SQLite: ${err.message}`);
    _db = null;
  }

  return _db;
}

function _migrate(db) {
  db.exec(`
    -- Trade history (migrasi dari lessons.json tradeHistory)
    CREATE TABLE IF NOT EXISTS trades (
      id                  TEXT    PRIMARY KEY,
      pair                TEXT    NOT NULL,
      strategy            TEXT,
      entry_price         REAL,
      exit_price          REAL,
      pnl_percent         REAL,
      pnl_idr             REAL,
      hold_hours          REAL,
      outcome             TEXT,   -- GREAT | GOOD | NEUTRAL | POOR | BAD
      exit_reason         TEXT,   -- STOP_LOSS | TAKE_PROFIT | TRAILING_TP | MANUAL | ...
      stop_loss           REAL,
      take_profit         REAL,
      entry_time          TEXT,
      closed_at           TEXT    NOT NULL,
      indicator_snapshot  TEXT,   -- JSON blob: rsi_1h, ma_signal_1h, adx, vwap, hour_wib, dll
      created_at          TEXT    DEFAULT (datetime('now'))
    );

    -- Index untuk query umum
    CREATE INDEX IF NOT EXISTS idx_trades_pair      ON trades(pair);
    CREATE INDEX IF NOT EXISTS idx_trades_closed_at ON trades(closed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_trades_outcome   ON trades(outcome);
    CREATE INDEX IF NOT EXISTS idx_trades_pnl       ON trades(pnl_percent);

    -- Lessons (migrasi dari lessons.json lessons)
    CREATE TABLE IF NOT EXISTS lessons (
      id         TEXT    PRIMARY KEY,
      content    TEXT    NOT NULL,
      role       TEXT    NOT NULL DEFAULT 'ALL',
      pinned     INTEGER NOT NULL DEFAULT 0,
      auto       INTEGER NOT NULL DEFAULT 0,
      use_count  INTEGER NOT NULL DEFAULT 0,
      created_at TEXT    NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_lessons_role   ON lessons(role);
    CREATE INDEX IF NOT EXISTS idx_lessons_pinned ON lessons(pinned DESC);

    -- Signal log: sinyal yang aktif saat entry
    CREATE TABLE IF NOT EXISTS signal_log (
      position_id TEXT NOT NULL,
      signal      TEXT NOT NULL,
      entry_time  TEXT NOT NULL
    );

    -- Signal history: outcome per sinyal (untuk weight calculation)
    CREATE TABLE IF NOT EXISTS signal_history (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      signal     TEXT    NOT NULL,
      won        INTEGER NOT NULL, -- 0 atau 1
      recorded_at TEXT   NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_signal_history_signal ON signal_history(signal);
    CREATE INDEX IF NOT EXISTS idx_signal_history_time   ON signal_history(recorded_at DESC);

    -- Order intents: write-ahead log sebelum API call ke exchange.
    -- Tujuan: jika bot crash/timeout di antara API call dan state.addPosition,
    -- startup reconciliation bisa deteksi order yang tidak tercatat.
    --
    -- Status lifecycle:
    --   PENDING  → intent ditulis, API call belum dimulai (crash sebelum call → aman, order tidak ada)
    --   CONFIRMED → API return sukses, exchange_order_id tercatat
    --   REJECTED  → API return error eksplisit (insufficient balance, dll)
    --   UNKNOWN   → API timeout/network error (order mungkin ada atau tidak di exchange)
    --   CANCELLED → reconciliation memastikan order tidak ada di exchange
    CREATE TABLE IF NOT EXISTS order_intents (
      id                TEXT PRIMARY KEY,  -- kita generate sendiri (UUID-like)
      execution_id      TEXT NOT NULL,
      pair              TEXT NOT NULL,
      side              TEXT NOT NULL,     -- 'buy' | 'sell'
      amount_idr        REAL,              -- untuk buy orders
      amount_coin       REAL,              -- untuk sell orders
      status            TEXT NOT NULL DEFAULT 'PENDING',
      exchange_order_id TEXT,
      error_message     TEXT,
      created_at        TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at        TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_order_intents_status     ON order_intents(status);
    CREATE INDEX IF NOT EXISTS idx_order_intents_created_at ON order_intents(created_at DESC);

    -- Screener decision log: capture LLM verdict per screener cycle.
    -- Tujuan: hitung veto rate, analisis pair #1 miss, debug prompt regressions.
    -- id = per LLM call, cycle_id = per screener cycle (1:1 saat ini, 1:N jika multi-pair LLM nanti).
    CREATE TABLE IF NOT EXISTS screener_decisions (
      id               TEXT PRIMARY KEY,
      cycle_id         TEXT NOT NULL,
      timestamp        TEXT NOT NULL,
      candidate_pair   TEXT NOT NULL,
      candidate_score  INTEGER,
      all_candidates   TEXT,              -- JSON [{pair, score}] semua pair yang lolos rule engine
      verdict          TEXT NOT NULL,     -- 'approve' | 'veto' | 'error'
      reasoning        TEXT,             -- LLM text mentah, max 500 char
      veto_scope       TEXT,             -- taxonomy: pair_specific|unclear_setup|liquidity_risk|market_condition|data_quality
      veto_summary     TEXT,             -- ringkasan veto (tanpa scope token), max 200 char
      cascade_index    INTEGER NOT NULL DEFAULT 0, -- 0=primary, 1=fallback#1, 2=fallback#2
      error_type       TEXT,             -- isi jika verdict='error'
      llm_call_count   INTEGER NOT NULL DEFAULT 1,
      prompt_hash      TEXT,
      template_version TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_sd_timestamp ON screener_decisions(timestamp);
    CREATE INDEX IF NOT EXISTS idx_sd_verdict   ON screener_decisions(verdict);
    CREATE INDEX IF NOT EXISTS idx_sd_pair      ON screener_decisions(candidate_pair);
  `);

  // Migrasi kolom baru untuk DB yang sudah ada (ALTER TABLE IF NOT EXISTS tidak ada di SQLite).
  // PENTING: index pada kolom baru harus dibuat SETELAH ALTER TABLE — bukan di blok exec() di atas,
  // karena CREATE INDEX gagal jika kolom belum ada dan akan melempar exception ke getDb() catch.
  const migrations = [
    `ALTER TABLE screener_decisions ADD COLUMN veto_scope    TEXT`,
    `ALTER TABLE screener_decisions ADD COLUMN veto_summary  TEXT`,
    `ALTER TABLE screener_decisions ADD COLUMN cascade_index INTEGER NOT NULL DEFAULT 0`,
    `CREATE INDEX IF NOT EXISTS idx_sd_cascade_index ON screener_decisions(cascade_index)`,
  ];
  for (const sql of migrations) {
    try { db.exec(sql); } catch { /* kolom/index sudah ada — normal */ }
  }
}

// ─── Trade CRUD ───────────────────────────────────────────────────────────────

function insertTrade(record) {
  const db = getDb();
  if (!db) return null;
  try {
    // ALTER TABLE untuk database lama yang belum punya kolom baru (idempotent)
    _ensureColumns(db, 'trades', [
      { name: 'exit_reason',        def: 'TEXT' },
      { name: 'indicator_snapshot', def: 'TEXT' },
      { name: 'screener_cycle_id',  def: 'TEXT' },
      { name: 'candidate_rank',     def: 'INTEGER' },
      { name: 'rule_score',         def: 'INTEGER' },
    ]);

    const stmt = db.prepare(`
      INSERT OR IGNORE INTO trades
        (id, pair, strategy, entry_price, exit_price, pnl_percent, pnl_idr,
         hold_hours, outcome, exit_reason, stop_loss, take_profit,
         entry_time, closed_at, indicator_snapshot,
         screener_cycle_id, candidate_rank, rule_score)
      VALUES
        (@id, @pair, @strategy, @entry_price, @exit_price, @pnl_percent, @pnl_idr,
         @hold_hours, @outcome, @exit_reason, @stop_loss, @take_profit,
         @entry_time, @closed_at, @indicator_snapshot,
         @screener_cycle_id, @candidate_rank, @rule_score)
    `);
    stmt.run({
      id                 : record.id,
      pair               : record.pair,
      strategy           : record.strategy || null,
      entry_price        : record.entryPrice ?? null,
      exit_price         : record.exitPrice  ?? null,
      pnl_percent        : record.pnlPercent ?? 0,
      pnl_idr            : record.pnlIDR     ?? 0,
      hold_hours         : record.holdHours  ?? 0,
      outcome            : record.outcome    ?? null,
      exit_reason        : record.exitReason ?? null,
      stop_loss          : record.stopLoss   ?? null,
      take_profit        : record.takeProfit ?? null,
      entry_time         : record.entryTime  || null,
      closed_at          : record.closedAt   || new Date().toISOString(),
      indicator_snapshot : record.indicatorSnapshot
                             ? JSON.stringify(record.indicatorSnapshot)
                             : null,
      screener_cycle_id  : record.screenerCycleId || null,
      candidate_rank     : record.candidateRank   ?? null,
      rule_score         : record.ruleScore       ?? null,
    });
    return record.id;
  } catch (err) {
    logger.error(`[db] insertTrade gagal: ${err.message}`);
    return null;
  }
}

/**
 * Pastikan kolom ada di tabel | ALTER TABLE IF NOT EXISTS (SQLite tidak support ini,
 * jadi kita cek dulu lewat PRAGMA, lalu ALTER jika belum ada).
 * Idempotent | aman dipanggil setiap kali insertTrade.
 */
function _ensureColumns(db, table, columns) {
  // Cek cache dulu | hanya jalankan PRAGMA sekali per session per kombinasi kolom
  const cacheKey = `${table}:${columns.map((c) => c.name).join(',')}`;
  if (_ensuredColumnsCache.has(cacheKey)) return;

  // BUG-03: table & name diinterpolasi ke SQL tanpa sanitasi → injection jika data dinamis
  const SAFE_IDENT = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
  try {
    if (!SAFE_IDENT.test(table)) {
      logger.warn(`[db] _ensureColumns: table identifier tidak valid: "${table}" | skip`);
      return;
    }
    const existing = db.pragma(`table_info(${table})`).map((c) => c.name);
    for (const { name, def } of columns) {
      if (!SAFE_IDENT.test(name)) {
        logger.warn(`[db] _ensureColumns: column identifier tidak valid: "${name}" | skip`);
        continue;
      }
      if (!existing.includes(name)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
        logger.info(`[db] Kolom ditambahkan: ${table}.${name}`);
      }
    }
    _ensuredColumnsCache.add(cacheKey); // tandai sudah selesai | skip PRAGMA di call berikutnya
  } catch (err) {
    // Non-fatal | jika gagal, insertTrade akan tetap berjalan dengan kolom lama
    logger.warn(`[db] _ensureColumns gagal: ${err.message}`);
  }
}

function getTrades({ limit = 200, offset = 0, pair = null, outcome = null, since = null } = {}) {
  const db = getDb();
  if (!db) return null; // null = fallback ke JSON

  try {
    // BUG-FIX | guard negative limit/offset
    // SQLite LIMIT -1 = "no limit" (return all rows), bukan empty | bahaya kalau dataset besar
    const safeLimit  = Math.max(0, Math.min(limit, 10000));   // cap atas juga, hindari OOM
    const safeOffset = Math.max(0, offset);

    const conditions = [];
    const params     = {};

    if (pair)    { conditions.push('pair = @pair');           params.pair    = pair; }
    if (outcome) { conditions.push('outcome = @outcome');     params.outcome = outcome; }
    if (since)   { conditions.push('closed_at >= @since');    params.since   = since; }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    params.limit  = safeLimit;
    params.offset = safeOffset;

    return db.prepare(`
      SELECT * FROM trades ${where} ORDER BY closed_at DESC LIMIT @limit OFFSET @offset
    `).all(params);
  } catch (err) {
    logger.error(`[db] getTrades gagal: ${err.message}`);
    return null;
  }
}

function getTradesCount({ pair = null, outcome = null, since = null } = {}) {
  const db = getDb();
  if (!db) return null;
  try {
    const conditions = [];
    const params     = {};
    if (pair)    { conditions.push('pair = @pair');           params.pair    = pair; }
    if (outcome) { conditions.push('outcome = @outcome');     params.outcome = outcome; }
    if (since)   { conditions.push('closed_at >= @since');    params.since   = since; }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const row = db.prepare(`SELECT COUNT(*) AS n FROM trades ${where}`).get(params);
    return row ? row.n : 0;
  } catch (err) {
    logger.error(`[db] getTradesCount gagal: ${err.message}`);
    return null;
  }
}

function getTradeStats({ since = null } = {}) {
  const db = getDb();
  if (!db) return null;

  try {
    const where  = since ? 'WHERE closed_at >= ?' : '';
    const params = since ? [since] : [];

    return db.prepare(`
      SELECT
        COUNT(*)                                   AS total,
        SUM(CASE WHEN pnl_percent > 0 THEN 1 END) AS wins,
        SUM(pnl_idr)                               AS total_pnl_idr,
        AVG(pnl_percent)                           AS avg_pnl_percent,
        AVG(hold_hours)                            AS avg_hold_hours,
        MIN(pnl_percent)                           AS worst_trade,
        MAX(pnl_percent)                           AS best_trade
      FROM trades ${where}
    `).get(...params);
  } catch (err) {
    logger.error(`[db] getTradeStats gagal: ${err.message}`);
    return null;
  }
}

function getPairStats() {
  const db = getDb();
  if (!db) return null;

  try {
    return db.prepare(`
      SELECT
        pair,
        COUNT(*)                                   AS total,
        SUM(CASE WHEN pnl_percent > 0 THEN 1 END) AS wins,
        SUM(pnl_idr)                               AS total_pnl_idr,
        AVG(pnl_percent)                           AS avg_pnl_percent,
        MAX(closed_at)                             AS last_trade
      FROM trades
      GROUP BY pair
      ORDER BY total DESC
    `).all();
  } catch (err) {
    logger.error(`[db] getPairStats gagal: ${err.message}`);
    return null;
  }
}

// Pair stats hanya untuk trade dalam N hari terakhir (rolling window)
function getPairStatsRecent(windowDays = 30) {
  const db = getDb();
  if (!db) return null;

  const since = new Date(Date.now() - windowDays * 86400000).toISOString();
  try {
    return db.prepare(`
      SELECT
        pair,
        COUNT(*)                                   AS total,
        SUM(CASE WHEN pnl_percent > 0 THEN 1 END) AS wins,
        SUM(pnl_idr)                               AS total_pnl_idr,
        AVG(pnl_percent)                           AS avg_pnl_percent,
        MAX(closed_at)                             AS last_trade
      FROM trades
      WHERE closed_at >= ?
      GROUP BY pair
      ORDER BY total DESC
    `).all(since);
  } catch (err) {
    logger.error(`[db] getPairStatsRecent gagal: ${err.message}`);
    return null;
  }
}

// ─── Migration dari JSON ──────────────────────────────────────────────────────

/**
 * Import trade history dari lessons.json ke SQLite (one-time migration).
 * Idempotent: menggunakan INSERT OR REPLACE sehingga aman dijalankan berulang.
 * @returns {{ migrated: number, skipped: number }}
 */
function migrateFromJSON(tradeHistory = []) {
  const db = getDb();
  if (!db || !tradeHistory.length) return { migrated: 0, skipped: 0 };

  let migrated = 0;
  let skipped  = 0;

  const insertMany = db.transaction((records) => {
    const stmt = db.prepare(`
      INSERT OR IGNORE INTO trades
        (id, pair, strategy, entry_price, exit_price, pnl_percent, pnl_idr,
         hold_hours, outcome, stop_loss, take_profit, entry_time, closed_at)
      VALUES
        (@id, @pair, @strategy, @entry_price, @exit_price, @pnl_percent, @pnl_idr,
         @hold_hours, @outcome, @stop_loss, @take_profit, @entry_time, @closed_at)
    `);

    for (const r of records) {
      if (!r.id || !r.pair || !r.closedAt) { skipped++; continue; }
      const info = stmt.run({
        id         : r.id,
        pair       : r.pair,
        strategy   : r.strategy   || null,
        entry_price: r.entryPrice || null,
        exit_price : r.exitPrice  || null,
        pnl_percent: r.pnlPercent || 0,
        pnl_idr    : r.pnlIDR     || 0,
        hold_hours : r.holdHours  || 0,
        outcome    : r.outcome    || null,
        stop_loss  : r.stopLoss   || null,
        take_profit: r.takeProfit || null,
        entry_time : r.entryTime  || null,   // BUG-S8 FIX: entryTime hilang di migrasi sebelumnya
        closed_at  : r.closedAt,
      });
      if (info.changes > 0) migrated++; else skipped++;
    }
  });

  try {
    insertMany(tradeHistory);
    logger.info(`[db] Migrasi selesai: ${migrated} trade diimport, ${skipped} sudah ada`);
  } catch (err) {
    logger.error(`[db] Migrasi gagal: ${err.message}`);
  }

  return { migrated, skipped };
}

/**
 * Cek apakah SQLite sudah punya data (untuk skip migration).
 */
function getTradeCount() {
  const db = getDb();
  if (!db) return 0;
  try {
    return db.prepare('SELECT COUNT(*) AS n FROM trades').get().n;
  } catch {
    return 0;
  }
}

/**
 * Analitik dari indicator_snapshot | menjawab pertanyaan:
 * "Di kondisi apa bot paling sering profit?"
 *
 * Mengembalikan:
 *   { hourly, rsiRanges, maSignals, regimes }
 *
 * Hanya trade yang punya indicator_snapshot yang dianalisis.
 */
function getIndicatorAnalytics() {
  const db = getDb();
  if (!db) return null;

  try {
    // Ambil semua trade dengan snapshot
    const trades = db.prepare(`
      SELECT pnl_percent, indicator_snapshot
      FROM trades
      WHERE indicator_snapshot IS NOT NULL
      ORDER BY closed_at DESC
      LIMIT 500
    `).all();

    if (trades.length < 5) return null;

    const parsed = trades.map((t) => {
      try { return { pnl: t.pnl_percent, snap: JSON.parse(t.indicator_snapshot) }; }
      catch { return null; }
    }).filter(Boolean);

    // ── Hourly win rate ───────────────────────────────────────────────────
    const hourly = {};
    for (const { pnl, snap } of parsed) {
      const h = snap.hour_wib;
      if (h == null) continue;
      if (!hourly[h]) hourly[h] = { wins: 0, total: 0, pnlSum: 0 };
      hourly[h].total++;
      hourly[h].pnlSum += pnl;
      if (pnl > 0) hourly[h].wins++;
    }

    // ── RSI ranges ────────────────────────────────────────────────────────
    const rsiRanges = {};
    const rsiLabel = (r) => r < 30 ? '<30' : r < 40 ? '30-40' : r < 50 ? '40-50' : r < 60 ? '50-60' : r < 70 ? '60-70' : '>70';
    for (const { pnl, snap } of parsed) {
      if (snap.rsi_1h == null) continue;
      const lbl = rsiLabel(snap.rsi_1h);
      if (!rsiRanges[lbl]) rsiRanges[lbl] = { wins: 0, total: 0, pnlSum: 0 };
      rsiRanges[lbl].total++;
      rsiRanges[lbl].pnlSum += pnl;
      if (pnl > 0) rsiRanges[lbl].wins++;
    }

    // ── MA signal performance ─────────────────────────────────────────────
    const maSignals = {};
    for (const { pnl, snap } of parsed) {
      const sig = snap.ma_signal_1h;
      if (!sig) continue;
      if (!maSignals[sig]) maSignals[sig] = { wins: 0, total: 0, pnlSum: 0 };
      maSignals[sig].total++;
      maSignals[sig].pnlSum += pnl;
      if (pnl > 0) maSignals[sig].wins++;
    }

    // ── Fear & Greed performance ──────────────────────────────────────────
    const fgSignals = {};
    for (const { pnl, snap } of parsed) {
      const sig = snap.fear_greed_signal;
      if (!sig) continue;
      if (!fgSignals[sig]) fgSignals[sig] = { wins: 0, total: 0, pnlSum: 0 };
      fgSignals[sig].total++;
      fgSignals[sig].pnlSum += pnl;
      if (pnl > 0) fgSignals[sig].wins++;
    }

    return { hourly, rsiRanges, maSignals, fgSignals, sampleSize: parsed.length };
  } catch (err) {
    logger.error(`[db] getIndicatorAnalytics gagal: ${err.message}`);
    return null;
  }
}

// ─── Screener Decisions ───────────────────────────────────────────────────────

function insertScreenerDecision({ id, cycleId, candidatePair, candidateScore, allCandidates, verdict, reasoning, vetoScope, vetoSummary, errorType, llmCallCount, promptHash, templateVersion, cascadeIndex }) {
  const db = getDb();
  if (!db) return null;
  try {
    db.prepare(`
      INSERT INTO screener_decisions
        (id, cycle_id, timestamp, candidate_pair, candidate_score, all_candidates,
         verdict, reasoning, veto_scope, veto_summary, cascade_index,
         error_type, llm_call_count, prompt_hash, template_version)
      VALUES
        (?, ?, datetime('now'), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, cycleId, candidatePair, candidateScore ?? null, allCandidates ?? null,
      verdict, reasoning ?? null, vetoScope ?? null, vetoSummary ?? null, cascadeIndex ?? 0,
      errorType ?? null, llmCallCount ?? 1, promptHash ?? null, templateVersion ?? null,
    );
    return id;
  } catch (err) {
    logger.error(`[db] insertScreenerDecision gagal: ${err.message}`);
    return null;
  }
}

// ─── Order Intents ────────────────────────────────────────────────────────────

function _genId() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/**
 * Tulis intent sebelum API call ke exchange.
 * Harus commit (synchronous better-sqlite3) sebelum caller memanggil API.
 * @returns {string} id intent
 */
function insertOrderIntent({ executionId, pair, side, amountIDR = null, amountCoin = null }) {
  const db = getDb();
  if (!db) return null;
  const id = _genId();
  try {
    db.prepare(`
      INSERT INTO order_intents (id, execution_id, pair, side, amount_idr, amount_coin, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'PENDING', datetime('now'))
    `).run(id, executionId, pair, side, amountIDR, amountCoin);
    return id;
  } catch (err) {
    logger.error(`[db] insertOrderIntent gagal: ${err.message}`);
    return null;
  }
}

/**
 * Update status intent setelah API call selesai (sukses, error, atau timeout).
 */
function updateOrderIntent(id, { status, exchangeOrderId = null, errorMessage = null }) {
  if (!id) return;
  const db = getDb();
  if (!db) return;
  try {
    db.prepare(`
      UPDATE order_intents
      SET status = ?, exchange_order_id = ?, error_message = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(status, exchangeOrderId, errorMessage, id);
  } catch (err) {
    logger.error(`[db] updateOrderIntent gagal: ${err.message}`);
  }
}

/**
 * Ambil semua intent yang perlu direconcile saat startup.
 * PENDING > 2 menit: crash sebelum API call selesai — perlu dicek ke exchange.
 * UNKNOWN: timeout/network error — order mungkin ada di exchange.
 */
function getPendingOrderIntents() {
  const db = getDb();
  if (!db) return [];
  try {
    return db.prepare(`
      SELECT * FROM order_intents
      WHERE status IN ('PENDING', 'UNKNOWN')
        AND created_at < datetime('now', '-2 minutes')
      ORDER BY created_at ASC
    `).all();
  } catch (err) {
    logger.error(`[db] getPendingOrderIntents gagal: ${err.message}`);
    return [];
  }
}

/**
 * Ambil semua intent berstatus MANUAL_REVIEW untuk ditampilkan ke operator.
 */
function getManualReviewIntents() {
  const db = getDb();
  if (!db) return [];
  try {
    return db.prepare(`
      SELECT * FROM order_intents
      WHERE status = 'MANUAL_REVIEW'
      ORDER BY created_at ASC
    `).all();
  } catch (err) {
    logger.error(`[db] getManualReviewIntents gagal: ${err.message}`);
    return [];
  }
}

/**
 * Ambil N keputusan screener terbaru untuk dashboard.
 */
function getRecentScreenerDecisions(limit = 20) {
  const db = getDb();
  if (!db) return [];
  try {
    return db.prepare(`
      SELECT id, timestamp, candidate_pair, candidate_score, verdict, llm_call_count, template_version
      FROM screener_decisions
      ORDER BY timestamp DESC
      LIMIT ?
    `).all(limit);
  } catch (err) {
    logger.error(`[db] getRecentScreenerDecisions gagal: ${err.message}`);
    return [];
  }
}

/**
 * Hitung veto/approve/error rate dalam N hari terakhir.
 */
function getScreenerDecisionStats(days = 14) {
  const db = getDb();
  if (!db) return [];
  try {
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    return db.prepare(`
      SELECT verdict, COUNT(*) as n
      FROM screener_decisions
      WHERE timestamp >= ?
      GROUP BY verdict
    `).all(cutoff);
  } catch (err) {
    logger.error(`[db] getScreenerDecisionStats gagal: ${err.message}`);
    return [];
  }
}

// ─── Attribution Analytics ────────────────────────────────────────────────────

/** Distribusi verdict + cascade per kedalaman. */
function getDecisionCadence() {
  const db = getDb();
  if (!db) return null;
  try {
    const byVerdict = db.prepare(`
      SELECT verdict, COUNT(*) as n
      FROM screener_decisions
      GROUP BY verdict
      ORDER BY n DESC
    `).all();

    const byCascade = db.prepare(`
      SELECT cascade_index, verdict, COUNT(*) as n
      FROM screener_decisions
      WHERE verdict IN ('approve', 'veto') AND cascade_index IS NOT NULL
      GROUP BY cascade_index, verdict
      ORDER BY cascade_index, verdict
    `).all();

    const total = byVerdict.reduce((s, r) => s + r.n, 0);
    return { byVerdict, byCascade, total };
  } catch (err) {
    logger.error(`[db] getDecisionCadence gagal: ${err.message}`);
    return null;
  }
}

/** Distribusi veto_scope dari semua keputusan veto. */
function getVetoScopeBreakdown() {
  const db = getDb();
  if (!db) return [];
  try {
    return db.prepare(`
      SELECT COALESCE(veto_scope, 'unknown') as scope, COUNT(*) as n
      FROM screener_decisions
      WHERE verdict = 'veto'
      GROUP BY veto_scope
      ORDER BY n DESC
    `).all();
  } catch (err) {
    logger.error(`[db] getVetoScopeBreakdown gagal: ${err.message}`);
    return [];
  }
}

/** Win rate dan avg PnL per candidate_rank (dari trades dengan lineage). */
function getCandidateRankPerformance() {
  const db = getDb();
  if (!db) return [];
  try {
    return db.prepare(`
      SELECT
        candidate_rank,
        COUNT(*) as n,
        ROUND(AVG(pnl_percent) * 100, 2) as avg_pnl_pct,
        SUM(CASE WHEN pnl_percent > 0 THEN 1 ELSE 0 END) as wins,
        ROUND(SUM(CASE WHEN pnl_percent > 0 THEN 1.0 ELSE 0 END) / COUNT(*) * 100, 0) as win_rate_pct
      FROM trades
      WHERE candidate_rank IS NOT NULL
      GROUP BY candidate_rank
      ORDER BY candidate_rank
    `).all();
  } catch (err) {
    logger.error(`[db] getCandidateRankPerformance gagal: ${err.message}`);
    return [];
  }
}

/**
 * Siklus di mana kandidat utama (rank 1) diveto, tapi fallback masuk → link ke trade outcome.
 * Menjawab: "Apakah keputusan veto primary terlalu agresif?"
 */
function getMissedOpportunities(limit = 20) {
  const db = getDb();
  if (!db) return [];
  try {
    return db.prepare(`
      SELECT
        sd.candidate_pair  as vetoed_pair,
        sd.veto_scope,
        sd.veto_summary,
        t.pair             as fallback_pair,
        t.candidate_rank   as fallback_rank,
        ROUND(t.pnl_percent * 100, 2) as pnl_pct,
        t.outcome,
        sd.timestamp
      FROM screener_decisions sd
      JOIN trades t ON t.screener_cycle_id = sd.cycle_id AND t.candidate_rank > 1
      WHERE sd.verdict = 'veto' AND sd.cascade_index = 0
      ORDER BY sd.timestamp DESC
      LIMIT ?
    `).all(limit);
  } catch (err) {
    logger.error(`[db] getMissedOpportunities gagal: ${err.message}`);
    return [];
  }
}

/** Distribusi candle age 1H saat entry (dari indicator_snapshot di trades). */
function getCandleAgeDistribution() {
  const db = getDb();
  if (!db) return [];
  try {
    return db.prepare(`
      SELECT
        CASE
          WHEN CAST(json_extract(indicator_snapshot, '$.candle_age_1h_min') AS REAL) < 30  THEN '0–30m'
          WHEN CAST(json_extract(indicator_snapshot, '$.candle_age_1h_min') AS REAL) < 60  THEN '30–60m'
          WHEN CAST(json_extract(indicator_snapshot, '$.candle_age_1h_min') AS REAL) < 90  THEN '60–90m'
          WHEN CAST(json_extract(indicator_snapshot, '$.candle_age_1h_min') AS REAL) < 120 THEN '90–120m'
          ELSE '≥120m'
        END as bucket,
        COUNT(*) as n,
        ROUND(AVG(pnl_percent) * 100, 2) as avg_pnl
      FROM trades
      WHERE json_extract(indicator_snapshot, '$.candle_age_1h_min') IS NOT NULL
      GROUP BY bucket
      ORDER BY MIN(CAST(json_extract(indicator_snapshot, '$.candle_age_1h_min') AS REAL))
    `).all();
  } catch (err) {
    logger.error(`[db] getCandleAgeDistribution gagal: ${err.message}`);
    return [];
  }
}

module.exports = {
  getDb,
  insertScreenerDecision,
  insertTrade,
  getTrades,
  getTradesCount,
  getTradeStats,
  getPairStats,
  getPairStatsRecent,
  migrateFromJSON,
  getTradeCount,
  getIndicatorAnalytics,
  insertOrderIntent,
  updateOrderIntent,
  getPendingOrderIntents,
  getManualReviewIntents,
  getRecentScreenerDecisions,
  getScreenerDecisionStats,
  getDecisionCadence,
  getVetoScopeBreakdown,
  getCandidateRankPerformance,
  getMissedOpportunities,
  getCandleAgeDistribution,
};
