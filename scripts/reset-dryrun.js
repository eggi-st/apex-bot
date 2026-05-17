/**
 * Reset data dry-run — hapus semua histori simulasi agar bot mulai bersih.
 *
 * Yang direset:
 *   - apex.db           : trade history (SQLite) → DELETE FROM trades
 *   - state.json        : posisi, daily loss, equity peak, cooldown, SL guard
 *   - lessons.json      : learned lessons & signal weights
 *   - decisions.json    : decision log
 *   - market-health-pauses.json : pause history
 *
 * Yang TIDAK direset:
 *   - user-config.json  : konfigurasi bot
 *   - pair-categories*.json : kategorisasi pair
 *
 * Backup otomatis dibuat sebelum reset ke backups/pre-reset-TIMESTAMP/
 *
 * Usage:
 *   node scripts/reset-dryrun.js          (interaktif, ada konfirmasi)
 *   node scripts/reset-dryrun.js --force  (langsung reset tanpa tanya)
 */

'use strict';

const fs   = require('fs');
const path = require('path');

const ROOT      = path.join(__dirname, '..');
const DATA_DIR  = path.join(ROOT, 'data');
const BACKUP_DIR = path.join(ROOT, 'backups');

const FILES_TO_RESET = [
  { file: 'lessons.json',              emptyVal: { lessons: [], signalWeights: {}, adaptiveThresholds: {} } },
  { file: 'decisions.json',            emptyVal: [] },
  { file: 'market-health-pauses.json', emptyVal: { current: null, history: [] } },
];

const STATE_EMPTY = {
  positions:    [],
  cooldowns:    {},
  dailyLoss:    {},
  equityPeak:   null,
  stoplossLog:  [],
  sessionLocks: {},
  paused:       false,
};

// ── Warna terminal ─────────────────────────────────────────────────────────────
const C = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m', white: '\x1b[37m',
};

function log(msg)  { process.stdout.write(msg + '\n'); }
function ok(msg)   { log(`  ${C.green}✓${C.reset} ${msg}`); }
function warn(msg) { log(`  ${C.yellow}⚠${C.reset}  ${msg}`); }
function err(msg)  { log(`  ${C.red}✕${C.reset} ${msg}`); }
function head(msg) { log(`\n${C.bold}${msg}${C.reset}`); }

// ── Backup sebelum reset ───────────────────────────────────────────────────────
function backup() {
  const ts  = new Date().toISOString().replace('T', '_').replace(/:/g, '-').slice(0, 19);
  const dst = path.join(BACKUP_DIR, `pre-reset-${ts}`);
  fs.mkdirSync(dst, { recursive: true });

  let count = 0;
  for (const f of [...FILES_TO_RESET.map(x => x.file), 'state.json']) {
    const src = path.join(DATA_DIR, f);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(dst, f));
      count++;
    }
  }
  // backup db juga
  const db = path.join(DATA_DIR, 'apex.db');
  if (fs.existsSync(db)) { fs.copyFileSync(db, path.join(dst, 'apex.db')); count++; }

  return { dst, count };
}

// ── Reset SQLite ───────────────────────────────────────────────────────────────
function resetDb() {
  const dbPath = path.join(DATA_DIR, 'apex.db');
  if (!fs.existsSync(dbPath)) { warn('apex.db tidak ditemukan, skip'); return; }

  try {
    const Database = require('better-sqlite3');
    const db = new Database(dbPath);
    const result = db.prepare('DELETE FROM trades').run();
    db.close();
    ok(`apex.db — ${result.changes} trade dihapus`);
  } catch (e) {
    err(`apex.db gagal reset: ${e.message}`);
  }
}

// ── Reset JSON files ───────────────────────────────────────────────────────────
function resetJson() {
  // state.json
  const statePath = path.join(DATA_DIR, 'state.json');
  try {
    // Pertahankan field yang tidak perlu direset (jika ada)
    let existing = {};
    if (fs.existsSync(statePath)) {
      existing = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    }
    const fresh = { ...existing, ...STATE_EMPTY };
    fs.writeFileSync(statePath, JSON.stringify(fresh, null, 2), 'utf8');
    ok('state.json — posisi, daily loss, equity peak, cooldown, SL guard direset');
  } catch (e) {
    err(`state.json gagal reset: ${e.message}`);
  }

  // Files lainnya
  for (const { file, emptyVal } of FILES_TO_RESET) {
    const p = path.join(DATA_DIR, file);
    try {
      fs.writeFileSync(p, JSON.stringify(emptyVal, null, 2), 'utf8');
      ok(`${file} — direset`);
    } catch (e) {
      err(`${file} gagal reset: ${e.message}`);
    }
  }
}

// ── Main ───────────────────────────────────────────────────────────────────────
async function main() {
  const force = process.argv.includes('--force');

  head('APEX Bot — Reset Dry-Run Data');
  log(`${C.dim}Semua histori simulasi akan dihapus. User-config dan pair categories tidak tersentuh.${C.reset}`);

  if (!force) {
    log('');
    process.stdout.write(`${C.yellow}Lanjutkan reset? [y/N]: ${C.reset}`);
    const answer = await new Promise((resolve) => {
      process.stdin.setEncoding('utf8');
      process.stdin.once('data', (d) => resolve(d.trim().toLowerCase()));
    });
    if (answer !== 'y' && answer !== 'yes') {
      log(`\n${C.dim}Reset dibatalkan.${C.reset}\n`);
      process.exit(0);
    }
  }

  head('1. Backup data lama...');
  try {
    const { dst, count } = backup();
    ok(`${count} file dibackup ke ${path.relative(ROOT, dst)}`);
  } catch (e) {
    warn(`Backup gagal: ${e.message} — lanjutkan reset?`);
  }

  head('2. Reset data...');
  resetDb();
  resetJson();

  head('✅ Selesai');
  log(`${C.green}Bot siap mulai bersih. Restart bot untuk apply perubahan.${C.reset}\n`);
}

main().catch((e) => { err(`Fatal: ${e.message}`); process.exit(1); });
