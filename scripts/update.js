/**
 * Update APEX Bot ke versi terbaru.
 *
 * Proses:
 * 1. Backup data & config user (SELALU, sebelum apapun)
 * 2. Cek apakah git tersedia
 * 3. git pull (kalau pakai git) atau tampilkan instruksi manual
 * 4. npm install (untuk dependency baru)
 * 5. Jalankan migrasi data otomatis
 * 6. Restart PM2 kalau sedang berjalan
 *
 * File yang TIDAK pernah ditimpa update:
 *   .env, user-config.json, data/, logs/, backups/
 */

const { execSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const { createBackup } = require('./backup');
const { runAllMigrations } = require('./migrate');

// ─── Helpers ──────────────────────────────────────────────────────────────────

function run(cmd, opts = {}) {
  try {
    return execSync(cmd, { cwd: ROOT, stdio: 'pipe', ...opts }).toString().trim();
  } catch (err) {
    return null;
  }
}

function isGitRepo() {
  return fs.existsSync(path.join(ROOT, '.git'));
}

function isGitAvailable() {
  return run('git --version') !== null;
}

const APEX_PM2_APPS = ['apex', 'apex-cli', 'apex-bot'];

function getRunningApexApps() {
  const raw = run('pm2 jlist');
  if (raw) {
    try {
      const list = JSON.parse(raw);
      return list
        .filter((proc) => APEX_PM2_APPS.includes(proc.name) && proc.pm2_env && proc.pm2_env.status !== 'stopped')
        .map((proc) => proc.name);
    } catch {
      // fallback ke output tabel
    }
  }
  const text = run('pm2 list 2>/dev/null || pm2 list') || '';
  return APEX_PM2_APPS.filter((name) => new RegExp(`\\b${name}\\b`).test(text));
}

function isPm2Running() {
  return getRunningApexApps().length > 0;
}

function confirm(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(`${question} (y/N): `, (ans) => {
      rl.close();
      resolve(ans.toLowerCase() === 'y');
    });
  });
}

function printStep(n, total, text) {
  console.log(`\n[${n}/${total}] ${text}`);
}

function printOk(msg)   { console.log(`  ✅ ${msg}`); }
function printWarn(msg) { console.log(`  ⚠️  ${msg}`); }
function printErr(msg)  { console.log(`  ❌ ${msg}`); }
function printInfo(msg) { console.log(`  ℹ  ${msg}`); }

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n══════════════════════════════════════════');
  console.log(`   APEX Bot Update | versi saat ini: v${pkg.version}`);
  console.log('══════════════════════════════════════════');

  const useGit = isGitRepo() && isGitAvailable();
  const TOTAL_STEPS = useGit ? 5 : 4;

  // ─── Step 1: Backup ─────────────────────────────────────────────────────────
  printStep(1, TOTAL_STEPS, 'Backup data & config user...');
  try {
    const result = createBackup('pre-update');
    printOk(`Backup tersimpan: backups/${result.name}`);
    printInfo(`${result.dataCount} file data + config dicadangkan`);
  } catch (err) {
    printErr(`Backup gagal: ${err.message}`);
    const proceed = await confirm('  Lanjutkan update tanpa backup?');
    if (!proceed) {
      console.log('\nUpdate dibatalkan. Selesaikan masalah backup terlebih dahulu.');
      process.exit(1);
    }
  }

  // ─── Step 2: Git pull atau instruksi manual ──────────────────────────────────
  if (useGit) {
    printStep(2, TOTAL_STEPS, 'Mengambil kode terbaru via git...');

    // Cek apakah ada perubahan local yang belum di-commit
    const localChanges = run('git status --porcelain');
    if (localChanges) {
      printWarn('Ada perubahan lokal yang belum di-commit:');
      localChanges.split('\n').slice(0, 5).forEach((l) => printInfo(l));
      const ok = await confirm('  Lanjutkan? (perubahan lokal akan di-stash)');
      if (!ok) { console.log('\nUpdate dibatalkan.'); process.exit(0); }
      run('git stash');
      printInfo('Perubahan lokal di-stash (git stash pop untuk kembalikan)');
    }

    const pullResult = run('git pull origin main') || run('git pull origin master') || run('git pull');
    if (!pullResult) {
      printErr('git pull gagal. Cek koneksi dan remote repository.');
      process.exit(1);
    }

    if (pullResult.includes('Already up to date')) {
      printOk('Kode sudah versi terbaru.');
    } else {
      printOk('Kode berhasil diperbarui.');
      // Tampilkan summary perubahan
      const log = run('git log --oneline -5');
      if (log) {
        printInfo('5 commit terbaru:');
        log.split('\n').forEach((l) => printInfo(`  ${l}`));
      }
    }
  } else {
    printStep(2, TOTAL_STEPS, 'Pembaruan kode manual...');
    printWarn('Proyek ini tidak menggunakan git.');
    console.log('\n  Untuk update manual:');
    console.log('  1. Download file terbaru dari sumber distribusi');
    console.log('  2. Salin SEMUA file kecuali: .env, user-config.json, data/, logs/, backups/');
    console.log('  3. Jalankan update ini lagi untuk migrasi dan dependency');
    console.log('\n  Inisialisasi git agar bisa auto-update di masa depan:');
    console.log('     cd ' + ROOT);
    console.log('     git init && git remote add origin <URL_REPO>');
    const proceed = await confirm('\n  Lanjutkan ke langkah instalasi dependency dan migrasi?');
    if (!proceed) { console.log('\nUpdate dibatalkan.'); process.exit(0); }
  }

  // ─── Step N-2: npm install ───────────────────────────────────────────────────
  printStep(TOTAL_STEPS - 2, TOTAL_STEPS, 'Menginstal dependency baru...');
  const npmResult = spawnSync('npm', ['install', '--omit=dev'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: true,
  });

  if (npmResult.status !== 0) {
    printErr('npm install gagal:');
    if (npmResult.stderr) console.log(npmResult.stderr.toString().slice(0, 500));
    const proceed = await confirm('  Lanjutkan meski npm install gagal?');
    if (!proceed) { process.exit(1); }
  } else {
    printOk('Dependency berhasil diperbarui');
  }

  // ─── Step N-1: Migrasi data ──────────────────────────────────────────────────
  printStep(TOTAL_STEPS - 1, TOTAL_STEPS, 'Migrasi schema data...');
  try {
    const migResults = runAllMigrations();
    let anyMigrated = false;
    for (const [file, result] of Object.entries(migResults)) {
      if (result.error) {
        printErr(`${file}: ${result.error}`);
      } else if (result.applied?.length) {
        anyMigrated = true;
        printOk(`${file}: ${result.applied.length} migrasi diaplikasikan`);
        result.applied.forEach((a) => printInfo(a));
      } else if (!result.skipped) {
        printOk(`${file}: up-to-date`);
      }
    }
    if (!anyMigrated) printOk('Semua data sudah format terbaru');
  } catch (err) {
    printErr(`Migrasi error: ${err.message}`);
  }

  // ─── Step N: Restart ─────────────────────────────────────────────────────────
  printStep(TOTAL_STEPS, TOTAL_STEPS, 'Restart bot...');
  const runningApps = getRunningApexApps();
  if (runningApps.length) {
    const restart = await confirm(`  Bot PM2 sedang berjalan (${runningApps.join(', ')}). Restart sekarang?`);
    if (restart) {
      for (const name of runningApps) {
        run(`pm2 restart ${name}`);
      }
      printOk(`Bot di-restart via PM2: ${runningApps.join(', ')}`);
      printInfo(`Pantau log: pm2 logs ${runningApps[0]}`);
    } else {
      printWarn(`Bot BELUM di-restart. Jalankan: pm2 restart ${runningApps.join(' ')}`);
    }
  } else {
    printInfo('Bot tidak sedang berjalan via PM2.');
    printInfo('Jalankan kembali dengan: pm2 start ecosystem.config.js --env dry');
  }

  // ─── Summary ─────────────────────────────────────────────────────────────────
  const newPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  console.log('\n══════════════════════════════════════════');
  console.log(`   Update selesai | versi baru: v${newPkg.version}`);
  console.log('══════════════════════════════════════════');
  console.log('\nKalau ada masalah setelah update, restore backup dengan:');
  console.log('   node scripts/backup.js list');
  console.log('   node scripts/backup.js restore <nama-backup>');
  console.log('');
}

main().catch((err) => {
  console.error(`\n❌ Update error: ${err.message}`);
  console.error('Backup tersedia di folder backups/ kalau perlu rollback.');
  process.exit(1);
});
