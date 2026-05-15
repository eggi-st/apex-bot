/**
 * Backup data user sebelum update.
 * Menyimpan: data/, user-config.json, .env
 * Backup disimpan di backups/YYYY-MM-DD_HH-MM-SS/
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const BACKUPS_DIR = path.join(ROOT, 'backups');

function timestamp() {
  return new Date().toISOString().replace('T', '_').replace(/:/g, '-').slice(0, 19);
}

function copyDir(src, dest) {
  if (!fs.existsSync(src)) return 0;
  fs.mkdirSync(dest, { recursive: true });
  let count = 0;
  for (const file of fs.readdirSync(src)) {
    // Skip file .tmp yatim dari atomic write yang gagal
    if (file.endsWith('.tmp')) continue;
    const srcFile = path.join(src, file);
    const destFile = path.join(dest, file);
    const stat = fs.statSync(srcFile);
    if (stat.isDirectory()) {
      count += copyDir(srcFile, destFile);
    } else if (stat.isFile()) {
      fs.copyFileSync(srcFile, destFile);
      count++;
    }
  }
  return count;
}

function copyFile(src, dest) {
  if (!fs.existsSync(src)) return false;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  return true;
}

function createBackup(label = '') {
  const ts = timestamp();
  const name = label ? `${ts}_${label}` : ts;
  const backupDir = path.join(BACKUPS_DIR, name);

  fs.mkdirSync(backupDir, { recursive: true });

  // Backup data/
  const dataCount = copyDir(path.join(ROOT, 'data'), path.join(backupDir, 'data'));

  // Backup user-config.json
  const hasConfig = copyFile(
    path.join(ROOT, 'user-config.json'),
    path.join(backupDir, 'user-config.json')
  );

  // Backup .env (tanpa nilai sensitif | hanya struktur key)
  const envPath = path.join(ROOT, '.env');
  if (fs.existsSync(envPath)) {
    const envContent = fs.readFileSync(envPath, 'utf8');
    // Samarkan nilai | simpan hanya nama key
    const safeEnv = envContent
      .split('\n')
      .map((line) => {
        if (line.startsWith('#') || !line.includes('=')) return line;
        const key = line.split('=')[0];
        return `${key}=***`;
      })
      .join('\n');
    fs.writeFileSync(path.join(backupDir, '.env.keys'), safeEnv);
  }

  // Simpan metadata backup
  const meta = {
    createdAt: new Date().toISOString(),
    label,
    files: {
      dataFiles: dataCount,
      userConfig: hasConfig,
    },
  };
  fs.writeFileSync(path.join(backupDir, 'backup.json'), JSON.stringify(meta, null, 2));

  return { backupDir, name, dataCount, hasConfig };
}

function listBackups() {
  if (!fs.existsSync(BACKUPS_DIR)) return [];
  return fs.readdirSync(BACKUPS_DIR)
    .filter((d) => fs.statSync(path.join(BACKUPS_DIR, d)).isDirectory())
    .sort()
    .reverse()
    .map((d) => {
      const metaPath = path.join(BACKUPS_DIR, d, 'backup.json');
      let meta = {};
      try {
        if (fs.existsSync(metaPath)) meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      } catch { /* metadata corrupt | abaikan */ }
      return { name: d, ...meta };
    });
}

function restoreBackup(backupName) {
  // Validasi nama backup untuk cegah path traversal (../../etc/passwd, dll)
  if (!backupName || !/^[a-zA-Z0-9_\-.]+$/.test(backupName)) {
    throw new Error(`Nama backup tidak valid: '${backupName}' (hanya alfanumerik, _, -, . diperbolehkan)`);
  }
  const backupDir = path.join(BACKUPS_DIR, backupName);
  if (!fs.existsSync(backupDir)) {
    throw new Error(`Backup '${backupName}' tidak ditemukan`);
  }

  const dataBackup = path.join(backupDir, 'data');
  if (fs.existsSync(dataBackup)) {
    copyDir(dataBackup, path.join(ROOT, 'data'));
  }

  const configBackup = path.join(backupDir, 'user-config.json');
  if (fs.existsSync(configBackup)) {
    fs.copyFileSync(configBackup, path.join(ROOT, 'user-config.json'));
  }
}

// Hapus backup lama (simpan 10 terbaru)
function pruneOldBackups(keepCount = 10) {
  const backups = listBackups();
  const toDelete = backups.slice(keepCount);
  for (const b of toDelete) {
    const dir = path.join(BACKUPS_DIR, b.name);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return toDelete.length;
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

if (require.main === module) {
  const cmd = process.argv[2] || 'create';

  if (cmd === 'create') {
    const label = process.argv[3] || 'manual';
    console.log('\nMembuat backup...');
    const result = createBackup(label);
    console.log(`✅ Backup selesai: ${result.name}`);
    console.log(`   Data files : ${result.dataCount}`);
    console.log(`   user-config: ${result.hasConfig ? 'ya' : 'tidak ada'}`);
    console.log(`   Lokasi     : backups/${result.name}`);
  }

  else if (cmd === 'list') {
    const backups = listBackups();
    if (!backups.length) {
      console.log('Belum ada backup tersimpan.');
    } else {
      console.log(`\n${backups.length} backup tersimpan:\n`);
      for (const b of backups) {
        console.log(`  ${b.name}`);
        if (b.createdAt) console.log(`    Dibuat  : ${b.createdAt.slice(0, 16)}`);
        if (b.label)     console.log(`    Label   : ${b.label}`);
      }
    }
  }

  else if (cmd === 'restore') {
    const name = process.argv[3];
    if (!name) {
      console.error('Gunakan: node scripts/backup.js restore <nama-backup>');
      process.exit(1);
    }
    console.log(`\nMerestore dari backup '${name}'...`);
    try {
      restoreBackup(name);
      console.log('✅ Restore selesai. Restart bot untuk menerapkan perubahan.');
    } catch (err) {
      console.error(`❌ ${err.message}`);
      process.exit(1);
    }
  }

  else if (cmd === 'prune') {
    const deleted = pruneOldBackups(10);
    console.log(`Dihapus ${deleted} backup lama (menyimpan 10 terbaru).`);
  }

  else {
    console.log('Penggunaan:');
    console.log('  node scripts/backup.js create [label]   Buat backup baru');
    console.log('  node scripts/backup.js list             Lihat semua backup');
    console.log('  node scripts/backup.js restore <nama>   Restore dari backup');
    console.log('  node scripts/backup.js prune            Hapus backup lama');
  }
}

module.exports = { createBackup, listBackups, restoreBackup, pruneOldBackups };
