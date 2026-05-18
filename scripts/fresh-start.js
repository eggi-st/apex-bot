/**
 * scripts/fresh-start.js
 *
 * Reset data trading (tradeHistory, SQLite) untuk memulai production run
 * yang bersih setelah fase testing/debugging — tanpa kehilangan knowledge
 * yang sudah diakumulasi (signalWeights, lessons/patterns).
 *
 * Yang DIPRESERVE (tidak disentuh):
 *   - lessons[]          – pattern insights hasil analisis
 *   - signalWeights{}    – bobot sinyal adaptive (RSI, volume, dll)
 *   - evolveThresholds   – config yang sudah di-tune (di user-config.json)
 *
 * Yang DI-RESET:
 *   - tradeHistory[]     – riwayat trade (testing noise)
 *   - totalTradeCount    – counter trade
 *   - data/apex.db        – SQLite (di-rename ke .bak, beserta -shm/-wal)
 *   - data/decisions.json – log keputusan (opsional, tanya dulu)
 *
 * Backup otomatis dibuat di backups/ sebelum reset apapun.
 *
 * Usage:
 *   node scripts/fresh-start.js           Interaktif (tanya konfirmasi)
 *   node scripts/fresh-start.js --yes     Skip konfirmasi (untuk script/CI)
 *   node scripts/fresh-start.js --dry-run Simulasi tanpa mengubah file
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const readline = require('readline');

const ROOT         = path.join(__dirname, '..');
const LESSONS_PATH = path.join(ROOT, 'data', 'lessons.json');
const DB_PATH      = path.join(ROOT, 'data', 'apex.db');
const DECISIONS_PATH = path.join(ROOT, 'data', 'decisions.json');

const { createBackup } = require('./backup');

// ─── Helpers ─────────────────────────────────────────────────────────────────

function ts() {
  return new Date().toISOString().replace('T', '_').replace(/:/g, '-').slice(0, 19);
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (ans) => { rl.close(); resolve(ans.trim()); }));
}

function sizeOf(filePath) {
  try {
    const bytes = fs.statSync(filePath).size;
    return bytes > 1024 * 1024
      ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
      : `${(bytes / 1024).toFixed(1)} KB`;
  } catch { return 'tidak ada'; }
}

// ─── Core ─────────────────────────────────────────────────────────────────────

function analyzeLessons() {
  if (!fs.existsSync(LESSONS_PATH)) {
    return { exists: false, tradeCount: 0, lessonCount: 0, weightCount: 0 };
  }
  try {
    const data = JSON.parse(fs.readFileSync(LESSONS_PATH, 'utf8'));
    return {
      exists:       true,
      tradeCount:   (data.tradeHistory || []).length,
      lessonCount:  (data.lessons       || []).length,
      weightCount:  Object.keys(data.signalWeights || {}).length,
      totalCount:   data.totalTradeCount || 0,
    };
  } catch {
    return { exists: true, tradeCount: 0, lessonCount: 0, weightCount: 0, corrupt: true };
  }
}

function resetLessonsFile(dryRun) {
  let preserved = { lessons: [], signalWeights: {}, totalTradeCount: 0 };

  if (fs.existsSync(LESSONS_PATH)) {
    try {
      const data = JSON.parse(fs.readFileSync(LESSONS_PATH, 'utf8'));
      preserved = {
        lessons:         data.lessons        || [],
        signalWeights:   data.signalWeights  || {},
        // Reset counter — evolveThresholds butuh 5+ trade baru
        totalTradeCount: 0,
        // Preserve field lain yang mungkin ada (non-trade)
        ...(data.signalHistory ? { signalHistory: [] } : {}),
      };
    } catch {
      console.log('  ⚠  lessons.json corrupt — akan dibuat ulang dari nol');
    }
  }

  const fresh = {
    ...preserved,
    tradeHistory:    [],
    totalTradeCount: 0,   // override explicit agar tidak tertimpa sisa spread
  };

  if (!dryRun) {
    fs.writeFileSync(LESSONS_PATH, JSON.stringify(fresh, null, 2), 'utf8');
  }

  return {
    lessonsKept:  preserved.lessons.length,
    weightsKept:  Object.keys(preserved.signalWeights).length,
    tradesCleared: true,
  };
}

function archiveDB(dryRun) {
  if (!fs.existsSync(DB_PATH)) return { skipped: true, reason: 'tidak ada' };
  const suffix = `.bak_${ts()}`;
  const archived = [];
  // Rename apex.db beserta WAL files (-shm, -wal) agar SQLite tidak corrupt
  for (const file of [DB_PATH, DB_PATH + '-shm', DB_PATH + '-wal']) {
    if (!fs.existsSync(file)) continue;
    const dest = file + suffix;
    if (!dryRun) fs.renameSync(file, dest);
    archived.push(path.basename(dest));
  }
  return { archived: true, files: archived, dest: path.relative(ROOT, DB_PATH + suffix) };
}

function resetDecisions(dryRun) {
  if (!fs.existsSync(DECISIONS_PATH)) return { skipped: true, reason: 'tidak ada' };
  const dest = DECISIONS_PATH + `.bak_${ts()}`;
  if (!dryRun) {
    fs.renameSync(DECISIONS_PATH, dest);
    fs.writeFileSync(DECISIONS_PATH, '[]', 'utf8');
  }
  return { archived: true, dest: path.relative(ROOT, dest) };
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const args    = process.argv.slice(2);
  const autoYes = args.includes('--yes') || args.includes('-y');
  const dryRun  = args.includes('--dry-run');

  console.log('\n╔══════════════════════════════════════════════════╗');
  console.log('║         CEX-BOT  ·  Fresh Start Script          ║');
  console.log('╚══════════════════════════════════════════════════╝\n');

  if (dryRun) console.log('🔍  MODE: DRY RUN — tidak ada file yang diubah\n');

  // ── Analisis kondisi saat ini
  const info = analyzeLessons();

  console.log('📊  Kondisi saat ini:');
  if (!info.exists) {
    console.log('  lessons.json  : tidak ada');
  } else if (info.corrupt) {
    console.log('  lessons.json  : ⚠  CORRUPT');
  } else {
    console.log(`  Trade history : ${info.tradeCount} trade (yang akan di-reset)`);
    console.log(`  Lessons       : ${info.lessonCount} patterns (akan dipreserve ✅)`);
    console.log(`  Signal weights: ${info.weightCount} bobot (akan dipreserve ✅)`);
    console.log(`  Trade count   : ${info.totalCount} total`);
  }
  console.log(`  apex.db       : ${sizeOf(DB_PATH)} (akan di-archive)`);
  console.log(`  decisions.json: ${sizeOf(DECISIONS_PATH)}`);

  // ── Konfirmasi reset decisions.json
  let resetDec = false;
  if (!autoYes) {
    const ans = await ask('\nReset decisions.json juga? (log keputusan AI) [y/N]: ');
    resetDec = ans.toLowerCase() === 'y' || ans.toLowerCase() === 'yes';
  } else {
    resetDec = false; // default: preserve decisions saat --yes
  }

  // ── Konfirmasi final
  if (!autoYes) {
    console.log('\n🚀  Akan dilakukan:');
    console.log('  1. Backup semua data ke backups/');
    console.log('  2. Reset lessons.json → tradeHistory: [] (lessons & weights preserved)');
    console.log('  3. Archive apex.db (+shm/wal) → apex.db.bak_<timestamp>');
    if (resetDec) console.log('  4. Archive decisions.json → fresh []');
    console.log('');

    const confirm = await ask('Lanjutkan? [y/N]: ');
    if (confirm.toLowerCase() !== 'y' && confirm.toLowerCase() !== 'yes') {
      console.log('\nDibatalkan. Tidak ada perubahan.\n');
      process.exit(0);
    }
  }

  // ── Step 1: Backup
  console.log('\n📦  Membuat backup...');
  if (!dryRun) {
    try {
      const bak = createBackup('pre-fresh-start');
      console.log(`    ✅ Backup: backups/${bak.name} (${bak.dataCount} files)`);
    } catch (err) {
      console.error(`    ❌ Backup gagal: ${err.message}`);
      if (!autoYes) {
        const cont = await ask('    Lanjutkan tanpa backup? [y/N]: ');
        if (cont.toLowerCase() !== 'y') { process.exit(1); }
      }
    }
  } else {
    console.log('    [dry-run] backup dilewati');
  }

  // ── Step 2: Reset lessons.json
  console.log('\n🧹  Reset lessons.json...');
  const lessonResult = resetLessonsFile(dryRun);
  console.log(`    ✅ Trade history  : dihapus`);
  console.log(`    ✅ Lessons        : ${lessonResult.lessonsKept} patterns dipreserve`);
  console.log(`    ✅ Signal weights : ${lessonResult.weightsKept} bobot dipreserve`);

  // ── Step 3: Archive SQLite
  console.log('\n💾  Archive apex.db...');
  const dbResult = archiveDB(dryRun);
  if (dbResult.skipped) {
    console.log(`    ⏭  Dilewati: ${dbResult.reason}`);
  } else {
    console.log(`    ✅ Disimpan ke: ${dbResult.dest}`);
  }

  // ── Step 4: Reset decisions (opsional)
  if (resetDec) {
    console.log('\n📋  Reset decisions.json...');
    const decResult = resetDecisions(dryRun);
    if (decResult.skipped) {
      console.log(`    ⏭  Dilewati: ${decResult.reason}`);
    } else {
      console.log(`    ✅ Disimpan ke: ${decResult.dest}`);
    }
  }

  // ── Selesai
  console.log('\n══════════════════════════════════════════════════');
  if (dryRun) {
    console.log('✅  DRY RUN selesai. Tidak ada file yang diubah.');
  } else {
    console.log('✅  Fresh start selesai!');
    console.log('');
    console.log('   Signal weights & lessons sudah dipreserve.');
    console.log('   Restart bot untuk mulai production run yang bersih.');
    console.log('');
    console.log('   Untuk restore data lama:');
    console.log('   node scripts/backup.js restore <nama-backup>');
  }
  console.log('══════════════════════════════════════════════════\n');
}

main().catch((err) => {
  console.error(`\n❌ Error: ${err.message}`);
  process.exit(1);
});
