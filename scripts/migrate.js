/**
 * Data migration antar versi schema.
 * Dipanggil otomatis oleh update.js setelah git pull.
 *
 * Cara kerja: setiap file data punya field _schemaVersion.
 * Script ini menjalankan migrasi yang belum diaplikasikan secara berurutan.
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');

// ─── Migrations per file ──────────────────────────────────────────────────────

const migrations = {
  'state.json': [
    {
      version: 1,
      description: 'Tambah field dailyLoss untuk circuit breaker',
      up(data) {
        if (!data.dailyLoss) data.dailyLoss = {};
        return data;
      },
    },
    {
      version: 2,
      description: 'Pastikan sessionLocks adalah array',
      up(data) {
        if (!Array.isArray(data.sessionLocks)) data.sessionLocks = [];
        return data;
      },
    },
  ],

  'lessons.json': [
    {
      version: 1,
      description: 'Tambah field signalLog, signalHistory, signalWeights untuk Darwinian learning',
      up(data) {
        if (!data.signalLog)     data.signalLog = {};
        if (!data.signalHistory) data.signalHistory = [];
        if (!data.signalWeights) data.signalWeights = {};
        return data;
      },
    },
    {
      version: 2,
      description: 'Pastikan tradeHistory ada',
      up(data) {
        if (!data.tradeHistory) data.tradeHistory = [];
        return data;
      },
    },
  ],

  'grids.json': [
    {
      version: 1,
      description: 'Init file grids.json (format object)',
      up(data) {
        // Kalau format lama adalah array, convert ke object
        if (Array.isArray(data)) {
          return data.reduce((acc, g) => { if (g.id) acc[g.id] = g; return acc; }, {});
        }
        return data;
      },
    },
  ],
};

// ─── Engine ───────────────────────────────────────────────────────────────────

function readData(filename) {
  const filePath = path.join(DATA_DIR, filename);
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeData(filename, data) {
  const filePath = path.join(DATA_DIR, filename);
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

function migrateFile(filename) {
  const steps = migrations[filename];
  if (!steps) return { skipped: true };

  let data = readData(filename);
  if (data === null) return { skipped: true, reason: 'file tidak ada' };

  const currentVersion = data._schemaVersion || 0;
  const pending = steps.filter((m) => m.version > currentVersion);

  if (!pending.length) {
    return { upToDate: true, version: currentVersion };
  }

  const applied = [];
  for (const migration of pending) {
    try {
      data = migration.up(data);
      data._schemaVersion = migration.version;
      applied.push(`v${migration.version}: ${migration.description}`);
    } catch (err) {
      return { error: `Migrasi v${migration.version} gagal: ${err.message}`, applied };
    }
  }

  writeData(filename, data);
  return { applied, newVersion: data._schemaVersion };
}

function runAllMigrations() {
  const results = {};
  for (const filename of Object.keys(migrations)) {
    results[filename] = migrateFile(filename);
  }
  return results;
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

if (require.main === module) {
  console.log('\nMenjalankan migrasi data...\n');
  const results = runAllMigrations();

  let anyMigrated = false;
  for (const [file, result] of Object.entries(results)) {
    if (result.skipped) {
      console.log(`  ⏭  ${file} | dilewati (${result.reason || 'tidak perlu'})`);
    } else if (result.upToDate) {
      console.log(`  ✅ ${file} | sudah versi terbaru (v${result.version})`);
    } else if (result.error) {
      console.log(`  ❌ ${file} | ERROR: ${result.error}`);
      if (result.applied?.length) {
        result.applied.forEach((a) => console.log(`       ✓ ${a}`));
      }
    } else {
      anyMigrated = true;
      console.log(`  🔄 ${file} | dimigrasikan ke v${result.newVersion}:`);
      result.applied.forEach((a) => console.log(`       ✓ ${a}`));
    }
  }

  if (!anyMigrated) {
    console.log('\nSemua data sudah up-to-date.');
  } else {
    console.log('\nMigrasi selesai. Restart bot untuk menerapkan.');
  }
}

module.exports = { runAllMigrations, migrateFile };
