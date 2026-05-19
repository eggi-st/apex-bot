require('dotenv').config();
const fs   = require('fs');
const path = require('path');

const { getConfig, isDryRun }      = require('./config');
const { setTelegramNotify }         = require('./tools/executor');
const { setAgentNotifier }          = require('./agent');
const { initTelegram, setSharedAppState } = require('./interfaces/telegram');
const { createScheduler }           = require('./bot/scheduler');
const { runStartupChecks }          = require('./utils/startup');
const { printBanner, C }            = require('./utils/banner');
const priceStream                   = require('./utils/priceStream');
const logger                        = require('./utils/logger');

// Module-level notify ref — diisi setelah Telegram init, dipakai oleh crash handlers
let _fatalNotify = null;

// State | di-mutasi dari Telegram pause/resume
const appState = {
  paused         : false,
  isRunning      : false,
  managerBusy    : false,
  squeezeRunning : false,
};

// ─── Start ────────────────────────────────────────────────────────────────────

async function start() {
  const config  = getConfig();
  const modeLabel = isDryRun
    ? `${C.yellow}DRY-RUN${C.reset}  (simulasi | tidak ada order nyata)`
    : `${C.green}LIVE TRADING${C.reset}`;
  const hcMin = config.healthCheckIntervalMinutes || 60;

  printBanner('CEX Bot', [
    ['Mode',           modeLabel],
    ['Exchange',       config.exchange || 'Indodax',    C.white],
    null,
    ['Max posisi',     String(config.maxPositions),     C.white],
    ['Modal max/pos',  `Rp ${(config.maxDeploymentIDR || 0).toLocaleString('id-ID')}`, C.white],
    ['Daily loss SL',  config.dailyLossLimitIDR > 0
      ? `Rp ${config.dailyLossLimitIDR.toLocaleString('id-ID')}`
      : `${C.yellow}disabled${C.reset}`,                C.white],
    ['Equity protect', config.equityCurveDrawdownLimit > 0
      ? `${(config.equityCurveDrawdownLimit * 100).toFixed(0)}% drawdown`
      : `${C.yellow}disabled${C.reset}`,                C.white],
    null,
    ['Screener',       `setiap ${config.screenerIntervalMinutes} menit`,   C.white],
    ['Manager',        `setiap ${config.managerIntervalMinutes} menit`,    C.white],
    ['Price stream',   'setiap 5 detik (12 req/mnt)',                      C.white],
    ['Health check',   `setiap ${hcMin} menit`,                            C.white],
    null,
    ['Log',            'logs/apex.log',  C.gray],
  ]);

  // Pastikan data directory dan default files ada
  const dataDir = path.join(__dirname, 'data');
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir);

  const defaults = {
    'state.json'    : { positions: [], cooldowns: {}, sessionLocks: [] },
    'lessons.json'  : { lessons: [], tradeHistory: [] },
    'decisions.json': [],
    'grids.json'    : {},
  };
  for (const [file, content] of Object.entries(defaults)) {
    const filePath = path.join(dataDir, file);
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, JSON.stringify(content, null, 2));
    }
  }

  // Init Telegram
  let notifyFn = null;
  try {
    setSharedAppState(appState);          // wire pause/resume ke appState ini
    const { notify } = await initTelegram();
    setTelegramNotify(notify);
    setAgentNotifier(notify);
    notifyFn = notify;
    _fatalNotify = notify; // wire ke crash handler
    logger.info('[telegram] Telegram interface aktif');
  } catch (err) {
    logger.warn(`[telegram] Tidak aktif: ${err.message}`);
  }

  // Startup validation | cek exchange, posisi aktif, circuit breaker, order reconciliation
  const startupResult = await runStartupChecks({ notify: notifyFn }).catch((err) => {
    logger.warn(`[startup] Checks gagal (non-fatal): ${err.message}`);
    return {};
  });
  // Pause bot jika ada order intent yang perlu konfirmasi manual.
  // Operator harus resolve via Telegram sebelum trading dilanjutkan.
  if ((startupResult?.manualReviewCount ?? 0) > 0) {
    appState.paused = true;
    logger.warn(`[apex] Bot di-pause: ${startupResult.manualReviewCount} order intent perlu manual review`);
  }

  // Bersihkan lock sisa dari sesi sebelumnya (lihat komentar di server.js)
  const stateModule = require('./state');
  stateModule.clearSessionLocks();
  stateModule.clearExecutionLocksOnStartup();
  logger.info('[startup] Session locks dibersihkan');

  // Buat dan jalankan shared scheduler
  // startDelayMs=120000 | tunggu 2 menit agar koneksi stabil sebelum screener pertama
  const scheduler = createScheduler({ appState, notify: notifyFn, startDelayMs: 120000 });
  logger.info('[apex] Bot berjalan. Tekan Ctrl+C untuk berhenti.');
  await scheduler.start();
  appState.scheduler = scheduler; // BUG-12: set setelah start() agar SIGINT tidak dapat ref sebelum ready
}

function _gracefulShutdown(signal) {
  process.stdout.write(`\n${C.dim}[apex]${C.reset} Bot dihentikan (${signal}). Sampai jumpa!\n\n`);
  appState.scheduler?.stop();
  process.exit(0);
}
process.on('SIGINT',  () => _gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => _gracefulShutdown('SIGTERM')); // BUG-4: PM2/Docker kirim SIGTERM

function _crashAlert(label, err) {
  const text = err instanceof Error ? err.message : String(err);
  const stack = err instanceof Error ? (err.stack || '').slice(0, 400) : '';
  logger.error(`[apex] ${label}: ${text}\n${stack}`);
  const notify = _fatalNotify;
  if (!notify) return Promise.resolve();
  return Promise.race([
    notify(`🚨 *BOT CRASH [${label}]*\n${text}\n\`${stack}\``).catch(() => {}),
    new Promise((r) => setTimeout(r, 5000)), // 5s timeout agar tidak block exit
  ]);
}

process.on('uncaughtException', (err) => {
  _crashAlert('uncaughtException', err).finally(() => {
    appState.scheduler?.stop();
    process.exit(1);
  });
});

process.on('unhandledRejection', (reason) => {
  _crashAlert('unhandledRejection', reason).finally(() => {
    appState.scheduler?.stop();
    process.exit(1);
  });
});

module.exports = { appState, start };

if (require.main === module) {
  start().catch((err) => {
    logger.error(`[apex] Fatal error saat startup: ${err.message}`);
    process.exit(1);
  });
}
