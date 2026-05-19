require('dotenv').config();
const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const readline = require('readline');
const { router: apiRouter, setBroadcast } = require('./routes/api');
const { setTelegramNotify } = require('./tools/executor');
const { setAgentNotifier }  = require('./agent');
const { runStartupChecks }  = require('./utils/startup');
const logger = require('./utils/logger');
const { printBanner, C, S } = require('./utils/banner');

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1';

// Init data dir
const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir);
const defaults = {
  'state.json': { positions: [], cooldowns: {}, sessionLocks: [] },
  'lessons.json': { lessons: [], tradeHistory: [] },
  'decisions.json': [],
  'grids.json': {},
};
for (const [file, content] of Object.entries(defaults)) {
  const p = path.join(dataDir, file);
  if (!fs.existsSync(p)) fs.writeFileSync(p, JSON.stringify(content, null, 2));
}

// App state (shared dengan bot scheduler jika dijalankan bersamaan)
const appState = { paused: false, isRunning: false, managerBusy: false, squeezeRunning: false };

// Telegram notify function | tersedia setelah initTelegramOptional()
let _telegramNotify = null;

const app = express();
const server = http.createServer(app);

// ─── CLI Quick Reference ──────────────────────────────────────────────────────

function printCliShortcuts() {
  const o = (s = '') => process.stdout.write(s + '\n');
  const W = 56;
  o(`${C.dim}  ${'─'.repeat(W)}${C.reset}`);
  o(`  ${C.bold}${C.cyan}>> CLI Shortcuts${C.reset}`);
  o(`${C.dim}  ${'─'.repeat(W)}${C.reset}`);
  const cmds = [
    ['apex status',              'Posisi aktif & P&L sekarang'],
    ['apex balance',             'Saldo IDR + koin di Indodax'],
    ['apex screen --verbose',    'Jalankan screener + tampilkan log'],
    ['apex manage',              'Cek semua posisi aktif (SL/TP)'],
    ['apex ticker BTC/IDR',      'Harga & summary pasar'],
    ['apex chart SOL/IDR',       'Indikator teknikal (RSI, BB, MACD)'],
    ['apex pairs',               'Scan pair terbaik saat ini'],
    ['apex buy SOL/IDR 100000',  'Beli manual dengan konfirmasi'],
    ['apex sell SOL/IDR',        'Jual posisi manual'],
    ['apex config',              'Tampilkan semua konfigurasi'],
    ['apex stats',               'Statistik trading & win rate'],
    ['apex history 20',          'Decision log (BUY/SELL/SKIP) terakhir'],
    ['apex insights',            'Analisis pola entry (RSI, jam, F&G)'],
    ['apex market',              'Market Health + pause history'],
    ['apex equity',              'Equity Curve Protection status/reset'],
    ['apex category list',       'Pair categories (large/mid/small/meme)'],
    ['apex run',                 'Mode bot interaktif (REPL)'],
    ['apex help',                'Daftar lengkap semua perintah'],
  ];
  for (const [cmd, desc] of cmds) {
    o(`    ${C.gray}$${C.reset} ${C.white}${cmd.padEnd(28)}${C.reset}${C.dim}${desc}${C.reset}`);
  }
  o(`${C.dim}  ${'─'.repeat(W)}${C.reset}`);
  o('');
}

// ─── WebSocket ────────────────────────────────────────────────────────────────

const wss = new WebSocket.Server({ server });
const clients = new Set();

wss.on('connection', (ws, req) => {
  // Validasi token WS (dari query string ?token=)
  if (AUTH_TOKEN) {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const token = url.searchParams.get('token');
    if (token !== AUTH_TOKEN) {
      ws.close(1008, 'Unauthorized');
      return;
    }
  }

  clients.add(ws);
  logger.info('[ws] Client terhubung');

  // Kirim state awal saat connect
  ws.send(JSON.stringify({ type: 'connected', dryRun: process.env.DRY_RUN === 'true' }));

  ws.on('close', () => {
    clients.delete(ws);
    logger.info('[ws] Client terputus');
  });

  ws.on('error', (err) => {
    logger.warn(`[ws] Error: ${err?.message || String(err)}`);
    clients.delete(ws);
  });
});

function broadcast(data) {
  const msg = JSON.stringify(data);
  for (const client of clients) {
    if (client.readyState === WebSocket.OPEN) {
      try { client.send(msg); } catch (err) { clients.delete(client); }
    }
  }
}

setBroadcast(broadcast);

// Intercept logger agar log juga dikirim ke WebSocket
// Guard isInLogger mencegah infinite recursion jika broadcast() / WebSocket
// internal trigger logger lagi (mis: ws library log on error)
const originalInfo = logger.info.bind(logger);
const originalWarn = logger.warn.bind(logger);
const originalError = logger.error.bind(logger);
let _isInLogger = false;

function safeLogBroadcast(level, msg) {
  if (_isInLogger) return;
  _isInLogger = true;
  try {
    broadcast({ type: 'log', level, message: typeof msg === 'string' ? msg : JSON.stringify(msg) });
  } catch (e) {
    // Jangan pakai logger.error (rekursi) — tulis langsung ke stderr
    try { process.stderr.write(`[ws-broadcast] error: ${e?.message}\n`); } catch {}
  }
  _isInLogger = false;
}

logger.info = (msg, ...args) => {
  originalInfo(msg, ...args);
  safeLogBroadcast('info', msg);
};
logger.warn = (msg, ...args) => {
  originalWarn(msg, ...args);
  safeLogBroadcast('warn', msg);
};
logger.error = (msg, ...args) => {
  originalError(msg, ...args);
  safeLogBroadcast('error', msg);
};

// ─── Middleware ───────────────────────────────────────────────────────────────

app.use(express.json());
app.locals.appState = appState;

// ── Rate limiting (Minggu 4) | proteksi API dari flood / abuse ────────────────
// express-rate-limit: npm install express-rate-limit
let rateLimit;
try {
  rateLimit = require('express-rate-limit');
} catch {
  rateLimit = null; // graceful degradation jika belum di-install
}

if (rateLimit) {
  // Global: 120 req/menit per IP (2/detik) | normal usage
  app.use('/api', rateLimit({
    windowMs: 60000, max: 120,
    standardHeaders: true, legacyHeaders: false,
    message: { ok: false, error: 'Terlalu banyak permintaan | coba lagi dalam 1 menit' },
  }));
  // Trading endpoints lebih ketat | cegah accident double-order
  app.use('/api/buy',  rateLimit({ windowMs: 60000, max: 5,  message: { ok: false, error: 'Batas 5 buy/menit' } }));
  app.use('/api/sell', rateLimit({ windowMs: 60000, max: 10, message: { ok: false, error: 'Batas 10 sell/menit' } }));
  logger.info('[server] Rate limiting aktif (global: 120/mnt, buy: 5/mnt, sell: 10/mnt)');
} else {
  logger.warn('[server] express-rate-limit belum diinstall | jalankan: npm install express-rate-limit');
}

// ─── Token Auth | menggantikan Basic Auth ─────────────────────────────────────
const WEB_PASSWORD = process.env.WEB_PASSWORD;
const WEAK_PASSWORDS = new Set([
  '123456','password','admin','12345678','qwerty','111111','123456789',
  '1234567890','abc123','iloveyou','1234567','sunshine','princess','welcome',
  'shadow','master','654321','000000','pass','letmein','monkey','dragon',
]);

const AUTH_TOKEN = (WEB_PASSWORD && WEB_PASSWORD !== 'ganti_password_ini')
  ? crypto.createHash('sha256').update(WEB_PASSWORD + 'apex').digest('hex').slice(0, 32)
  : null;

// Warning saat tidak ada password
if (!AUTH_TOKEN) {
  logger.warn('[server] [!] WEB_PASSWORD tidak diset | web UI dapat diakses tanpa autentikasi');
} else if (WEAK_PASSWORDS.has(WEB_PASSWORD.toLowerCase())) {
  logger.warn('[server] [!] WEB_PASSWORD terlalu lemah | ganti dengan password yang lebih kuat');
}

// Brute force protection — max percobaan login per IP
const LOGIN_ATTEMPTS = new Map(); // ip → { count, lockUntil }
const MAX_LOGIN_ATTEMPTS  = 5;
const LOGIN_LOCK_DURATION = 15 * 60 * 1000; // 15 menit

function getLoginState(ip) {
  let s = LOGIN_ATTEMPTS.get(ip);
  if (!s) { s = { count: 0, lockUntil: 0 }; LOGIN_ATTEMPTS.set(ip, s); }
  return s;
}

// POST /api/auth — validasi password, return token
app.post('/api/auth', (req, res) => {
  if (!AUTH_TOKEN) return res.json({ ok: true, token: null });

  const ip    = req.ip || req.socket.remoteAddress || 'unknown';
  const state = getLoginState(ip);

  // IP sedang dikunci?
  if (state.lockUntil > Date.now()) {
    const menit = Math.ceil((state.lockUntil - Date.now()) / 60000);
    return res.status(429).json({ ok: false, error: `Terlalu banyak percobaan. Coba lagi dalam ${menit} menit.` });
  }

  if (req.body && req.body.password === WEB_PASSWORD) {
    LOGIN_ATTEMPTS.delete(ip); // reset setelah berhasil
    return res.json({ ok: true, token: AUTH_TOKEN });
  }

  // Gagal → increment
  state.count++;
  if (state.count >= MAX_LOGIN_ATTEMPTS) {
    state.lockUntil = Date.now() + LOGIN_LOCK_DURATION;
    state.count     = 0;
    logger.warn(`[server] [!] Brute force dari ${ip} | IP dikunci 15 menit`);
    return res.status(429).json({ ok: false, error: 'Terlalu banyak percobaan. IP dikunci 15 menit.' });
  }

  const sisa = MAX_LOGIN_ATTEMPTS - state.count;
  return res.status(401).json({ ok: false, error: `Password salah (${sisa} percobaan tersisa)` });
});

// Auth middleware — cek x-auth-token header atau ?token= query
function authMiddleware(req, res, next) {
  if (!AUTH_TOKEN) return next(); // tidak ada password → terbuka
  const token = req.headers['x-auth-token'] || req.query.token;
  if (token === AUTH_TOKEN) return next();
  return res.status(401).json({ ok: false, error: 'Unauthorized' });
}

app.use('/api', authMiddleware);

// app.js dan style.css: no-cache agar perubahan langsung terlihat tanpa hard refresh
app.use('/app.js',    (req, res) => res.set('Cache-Control', 'no-store').sendFile(path.join(__dirname, 'public', 'app.js')));
app.use('/style.css', (req, res) => res.set('Cache-Control', 'no-store').sendFile(path.join(__dirname, 'public', 'style.css')));
app.use(express.static(path.join(__dirname, 'public')));

// ─── Routes ───────────────────────────────────────────────────────────────────

app.use('/api', apiRouter);

// Semua route lain → index.html (SPA)
app.get('/{*path}', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ─── Telegram ─────────────────────────────────────────────────────────────────

async function initTelegramOptional() {
  try {
    const { initTelegram, setSharedAppState } = require('./interfaces/telegram');
    setSharedAppState(appState);          // wire /pause dan /resume ke appState ini
    const { notify } = await initTelegram();
    if (typeof notify !== 'function') throw new Error('initTelegram tidak mengembalikan fungsi notify');
    // Combined notify: kirim ke Telegram + broadcast ke WebSocket clients
    const combined = (msg) => {
      broadcast({ type: 'notification', message: msg });
      return notify(msg);
    };
    setTelegramNotify(combined);
    setAgentNotifier(combined);           // inject ke health tracker LLM provider
    _telegramNotify = combined;           // simpan untuk startup checks + scheduler
    // Status "Telegram Aktif" sudah tampil di banner box | hindari log duplikat
    return true;
  } catch (err) {
    logger.warn(`[telegram] Tidak aktif: ${err.message}`);
    return false;
  }
}

// ─── Bot Scheduler (opsional, jalankan bersamaan dengan web) ──────────────────
//
// BUG-3 FIX: Sebelumnya index.js dan server.js masing-masing punya salinan
// exit poller yang independen → potensi double-sell jika keduanya aktif.
// Sekarang keduanya share satu module bot/scheduler.js dengan state tunggal.

async function startBotScheduler() {
  if (process.env.BOT_SCHEDULER !== 'true') return;

  const { isDryRun } = require('./config');
  const { createScheduler } = require('./bot/scheduler');
  const stateForStartup = require('./state');

  // Bersihkan lock yang mungkin tersisa dari sesi sebelumnya (crash, restart mendadak).
  // Sebelumnya lockPair disimpan ke disk | jika server crash saat sell berlangsung,
  // lock tersimpan permanen dan SEMUA upaya sell berikutnya di-DITOLAK selamanya.
  // clearSessionLocks() membersihkan legacy sessionLocks dari state.json DAN
  // mereset in-memory _pairExecutionLocks Set.
  stateForStartup.clearSessionLocks();
  stateForStartup.clearExecutionLocksOnStartup(); // BUG-3: server.js sebelumnya skip ini → execution lock permanen setelah crash
  logger.info('[startup] Session locks dibersihkan');

  // Sinkron totalTradeCount + cleanup lessons bertentangan setiap startup
  try {
    const { cleanupLessons, getStats } = require('./lessons');
    const before = getStats();
    const repair = cleanupLessons();
    if (repair.removed > 0)
      logger.info(`[startup] Lessons dibersihkan: ${repair.removed} dihapus | ${repair.changes.join(', ')}`);
    logger.info(`[startup] Knowledge: ${before.total} trade, ${before.lessonCount} lesson, WR ${before.winRate}`);
  } catch (err) {
    logger.warn(`[startup] Lessons repair gagal (non-fatal): ${err.message}`);
  }

  logger.info('[scheduler] Bot scheduler aktif');
  if (isDryRun) logger.warn('[!] DRY-RUN MODE AKTIF');

  // Pass broadcast ke scheduler agar WebSocket client dapat update realtime
  const scheduler = createScheduler({
    appState,
    broadcast,
    notify      : _telegramNotify,
    startDelayMs: 5000,  // 5 detik | lebih cepat dari index.js (120s) karena web sudah siap
  });

  appState.scheduler = scheduler;
  await scheduler.start();
}

// ─── Start ────────────────────────────────────────────────────────────────────

server.listen(PORT, HOST, async () => {
  try {
    const isDryRun = process.env.DRY_RUN === 'true';
    const hasBot   = process.env.BOT_SCHEDULER === 'true';
    const hasAuth  = !!AUTH_TOKEN;
    const pubUrl   = HOST === '0.0.0.0' ? `http://<IP_VPS>:${PORT}` : `http://${HOST}:${PORT}`;

    const tgOk = await initTelegramOptional();

    // Startup validation | cek exchange, posisi aktif, circuit breaker, order reconciliation
    const startupResult = await runStartupChecks({ notify: _telegramNotify }).catch((err) => {
      logger.warn(`[startup] Checks gagal (non-fatal): ${err.message}`);
      return {};
    });
    if ((startupResult?.manualReviewCount ?? 0) > 0) {
      appState.paused = true;
      logger.warn(`[server] Bot di-pause: ${startupResult.manualReviewCount} order intent perlu manual review`);
    }

    // Jalankan scheduler lebih dulu agar semua startup log (session locks,
    // knowledge stats, DRY-RUN warning) tampil SEBELUM banner box.
    await startBotScheduler();

    // Title dinamis sesuai mode aktif:
    //   Web UI            (cuma server, no bot scheduler)
    //   Web + Bot         (server + bot scheduler aktif)
    const bannerTitle = hasBot ? 'Web + Bot' : 'Web UI';

    // Banner tampil paling akhir → merangkum semua status setelah startup selesai
    printBanner(bannerTitle, [
      ['URL',       pubUrl,   C.bold + C.white],
      ['Mode',      isDryRun ? `${C.yellow}DRY-RUN${C.reset}  (simulasi)` : `${C.green}LIVE TRADING${C.reset}`],
      null,
      ['Auth',      hasAuth  ? `${C.green}${S.ok} Password aktif${C.reset}` : `${C.yellow}${S.warn} Tidak ada password${C.reset}`],
      ['Bot',       hasBot   ? `${C.green}${S.ok} Scheduler aktif${C.reset}` : `${C.gray}- Hanya Web UI${C.reset}`],
      ['Telegram',  tgOk     ? `${C.green}${S.ok} Aktif${C.reset}`          : `${C.gray}- Tidak dikonfigurasi${C.reset}`],
      null,
      ['Log',       'logs/apex.log', C.gray],
    ]);

    printCliShortcuts();
    startServerRepl();
  } catch (err) {
    logger.error(`[server] Startup gagal: ${err.message}`);
    process.exit(1);
  }
});

// ─── Server REPL ──────────────────────────────────────────────────────────────

function startServerRepl() {
  if (process.stdin.isTTY === false) return;

  const PROMPT = `\n${C.cyan}server${C.reset}${C.dim}>${C.reset} `;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  let isProcessing = false;

  const doPrompt = () => process.stdout.write(PROMPT);

  // Readline-safe print | same approach as cli.js to prevent display corruption
  function print(msg = '') {
    if (process.stdout.isTTY) {
      process.stdout.write('\r\x1b[K');
      process.stdout.write(msg + '\n');
      const line = rl.line || '';
      if (line.length > 0) {
        process.stdout.write(PROMPT + line);
        const backBy = line.length - (rl.cursor ?? line.length);
        if (backBy > 0) process.stdout.write(`\x1b[${backBy}D`);
      }
    } else {
      process.stdout.write(msg + '\n');
    }
  }

  // Patch logger Console transport so output goes through print() | prevents
  // logger writes from corrupting the readline input area mid-typing
  const consoleTp = logger.transports.find((t) => t.name === 'console');
  let origTpLog = null;
  if (consoleTp) {
    consoleTp.silent = false;
    origTpLog = consoleTp.log.bind(consoleTp);
    consoleTp.log = function(info, cb) {
      setImmediate(() => this.emit('logged', info));
      const msg = info[Symbol.for('message')] ?? `${info.level}: ${info.message}`;
      print(msg);
      if (cb) cb();
    };
  }

  const { formatIDR, formatPercent } = require('./utils/number');

  rl.on('line', (raw) => {
    // Strip bracketed paste markers and --flags
    const input = raw.replace(/\x1b\[200~/g, '').replace(/\x1b\[201~/g, '').trim();
    if (!input) { doPrompt(); return; }

    if (input === 'quit' || input === 'exit') {
      print(`\n${C.dim}[server] Dihentikan.${C.reset}`);
      server.close();
      process.exit(0);
    }

    if (isProcessing) {
      print(`${C.dim}  [!] Sedang memproses | coba lagi setelah selesai${C.reset}`);
      doPrompt();
      return;
    }

    // Strip flags (--verbose etc) from parts
    const parts = input.split(/\s+/).filter((p) => !p.startsWith('--'));
    const cmd   = parts[0];
    const rest  = parts.slice(1);

    const run = (fn) => {
      isProcessing = true;
      fn().catch((err) => print(`[ERR] ${err.message}`)).finally(() => { isProcessing = false; doPrompt(); });
    };

    switch (cmd) {

      case 'status': {
        const { getPositions } = require('./state');
        const positions = getPositions().filter((p) => p.status === 'active');
        if (!positions.length) {
          print('Tidak ada posisi aktif.');
        } else {
          positions.forEach((p) => {
            const sign = p.pnlPercent >= 0 ? '+' : '';
            const clr  = p.pnlPercent >= 0 ? C.green : C.red;
            print(`  ${p.pair.padEnd(12)} Entry: ${formatIDR(p.entryPrice)}  P&L: ${clr}${sign}${formatPercent(p.pnlPercent)}${C.reset}  Hold: ${((Date.now() - new Date(p.entryTime).getTime()) / 3600000).toFixed(1)}h`);
          });
        }
        doPrompt();
        break;
      }

      case 'balance':
        run(async () => {
          const { getBalance } = require('./tools/exchange');
          const bal = await getBalance();
          print(`IDR: ${formatIDR(bal.idr)}  Frozen: ${formatIDR(bal.idrFrozen)}`);
          const coins = Object.entries(bal.coins).filter(([, v]) => v.available > 0);
          coins.forEach(([k, v]) => print(`  ${k.padEnd(8)} ${v.available}`));
        });
        break;

      case 'stats': {
        const { getStats } = require('./lessons');
        const s = getStats();
        if (!s.total) { print('Belum ada trade selesai.'); doPrompt(); break; }
        print(`Total : ${s.total} | Wins: ${s.wins} | Losses: ${s.losses}`);
        print(`WR    : ${s.winRate} | Avg P&L: ${s.avgPnlPercent}`);
        print(`P&L   : ${formatIDR(s.totalPnlIDR || 0)}`);
        doPrompt();
        break;
      }

      case 'history': {
        const count = parseInt(rest[0]) || 10;
        const { getRecent } = require('./decision-log');
        const decisions = getRecent(count);
        if (!decisions.length) { print('Belum ada keputusan tercatat.'); doPrompt(); break; }
        decisions.forEach((d) => {
          const icon = d.action === 'buy' ? `${C.green}[B]${C.reset}` : d.action === 'sell' ? `${C.red}[S]${C.reset}` : `${C.dim}[-]${C.reset}`;
          print(`${icon} [${(d.timestamp || '').slice(0, 16)}] ${d.actor} → ${(d.action || '').toUpperCase()} ${d.pair || ''}`);
          if (d.reasoning) print(`   ${d.reasoning}`);
        });
        doPrompt();
        break;
      }

      case 'pairs':
        run(async () => {
          const { discoverPairs } = require('./tools/screening');
          print('Scanning pairs…');
          const pairs = await discoverPairs();
          if (!pairs.length) { print('Tidak ada pair memenuhi kriteria.'); return; }
          print(`Ditemukan ${pairs.length} pair:\n`);
          pairs.slice(0, 20).forEach((p) => {
            const vol = ((p.ticker.volume || 0) / 1000000).toFixed(0).padStart(6);
            print(`  ${p.pair.padEnd(10)} ${vol}M IDR  spread: ${(p.spread * 100).toFixed(3)}%  ${formatIDR(p.ticker.last)}`);
          });
          if (pairs.length > 20) print(`  … dan ${pairs.length - 20} pair lainnya`);
        });
        break;

      case 'ticker': {
        const pair = rest[0]?.toUpperCase().includes('/') ? rest[0].toUpperCase() : rest[0] ? `${rest[0].toUpperCase()}/IDR` : null;
        if (!pair) { print('Usage: ticker <PAIR>  contoh: ticker SOL/IDR'); doPrompt(); break; }
        run(async () => {
          const { getTicker, getOrderBook } = require('./tools/exchange');
          const [t, ob] = await Promise.all([getTicker(pair), getOrderBook(pair)]);
          print(`${C.bold}${pair}${C.reset}  ${formatIDR(t.last)}`);
          print(`  Bid/Ask  ${formatIDR(t.buy)} / ${formatIDR(t.sell)}  Spread: ${(ob.spread * 100).toFixed(3)}%`);
          print(`  24h H/L  ${formatIDR(t.high)} / ${formatIDR(t.low)}`);
          print(`  Vol 24h  ${formatIDR(t.volume)}`);
        });
        break;
      }

      case 'chart': {
        const pair = rest[0]?.toUpperCase().includes('/') ? rest[0].toUpperCase() : rest[0] ? `${rest[0].toUpperCase()}/IDR` : null;
        if (!pair) { print('Usage: chart <PAIR> [tf]  contoh: chart SOL/IDR 1h'); doPrompt(); break; }
        run(async () => {
          const { getIndicators, formatIndicatorsForLLM } = require('./tools/indicators');
          const ind = await getIndicators(pair, rest[1] || '1h');
          print(formatIndicatorsForLLM(ind));
        });
        break;
      }

      case 'insights': {
        const db = require('./utils/db');
        const analytics = db.getIndicatorAnalytics();
        if (!analytics) { print('Belum cukup data (butuh 10+ trade dengan snapshot).'); doPrompt(); break; }
        print(`Sampel: ${analytics.sampleSize} trade\n`);
        const wr = (s) => s.total > 0 ? `${(s.wins / s.total * 100).toFixed(0)}%` : '|';
        print(`${C.bold}Win Rate per Jam WIB:${C.reset}`);
        Object.entries(analytics.hourly).filter(([, s]) => s.total >= 2).sort(([a], [b]) => +a - +b)
          .forEach(([h, s]) => print(`  ${String(h).padStart(2,'0')}:00  ${wr(s).padStart(4)} (${s.total})`));
        print(`\n${C.bold}Win Rate per RSI Range (1H):${C.reset}`);
        ['<30','30-40','40-50','50-60','60-70','>70'].forEach((lbl) => {
          const s = analytics.rsiRanges[lbl];
          if (s?.total >= 2) print(`  RSI ${lbl.padEnd(6)}  ${wr(s).padStart(4)} (${s.total})`);
        });
        doPrompt();
        break;
      }

      case 'lessons': {
        const lessonsPath = require('path').join(__dirname, 'data', 'lessons.json');
        let data;
        try { data = JSON.parse(require('fs').readFileSync(lessonsPath, 'utf8')); } catch { data = { lessons: [] }; }
        const filter = rest[0]?.toLowerCase();
        let list = data.lessons || [];
        if (filter) list = list.filter((l) => l.content?.toLowerCase().includes(filter) || l.role?.toLowerCase() === filter);
        if (!list.length) { print('Tidak ada lessons.'); doPrompt(); break; }
        list.forEach((l) => {
          const pin = l.pinned ? `${C.yellow}*${C.reset} ` : '  ';
          print(`${pin}[${(l.role || '').padEnd(8)}] ${l.content}`);
        });
        doPrompt();
        break;
      }

      case 'config': {
        const { getConfig, updateConfig } = require('./config');
        if (rest[0] && rest[1]) {
          try {
            let val;
            if (rest[1] === 'true') val = true;
            else if (rest[1] === 'false') val = false;
            else { const n = parseFloat(rest[1]); val = isNaN(n) ? rest[1] : n; }
            updateConfig(rest[0], val);
            print(`${C.green}[ok]${C.reset} ${rest[0]} = ${JSON.stringify(val)}`);
          } catch (err) { print(`[ERR] ${err.message}`); }
        } else {
          const cfg = getConfig();
          const show = ['maxPositions','maxDeploymentIDR','stopLoss','takeProfit','trailingTpTrigger',
                        'breakevenTrigger','minEntryScore','minVolume24hIDR','model','dailyLossLimitIDR'];
          show.forEach((k) => print(`  ${k.padEnd(28)} ${JSON.stringify(cfg[k])}`));
          print(`\n  ${C.dim}config <key> <value> untuk mengubah${C.reset}`);
        }
        doPrompt();
        break;
      }

      case 'ask': {
        const msg = rest.join(' ');
        if (!msg) { print('Usage: ask <pesan>'); doPrompt(); break; }
        run(async () => {
          const { runCommandDirect } = require('./agent');
          const result = await runCommandDirect(msg);
          print('');
          print('─'.repeat(50));
          print(result);
        });
        break;
      }

      case 'screen': {
        if (appState.paused) { print(`${C.yellow}Bot di-pause.${C.reset}`); doPrompt(); break; }
        if (appState.isRunning) { print('Screener sudah berjalan.'); doPrompt(); break; }
        isProcessing = true;
        appState.isRunning = true;
        doPrompt();
        const { runAgent } = require('./agent');
        const { clearSessionLocks } = require('./state');
        clearSessionLocks();
        broadcast({ type: 'agent_start', role: 'SCREENER' });
        runAgent('SCREENER')
          .then((result) => {
            broadcast({ type: 'agent_done', role: 'SCREENER', result });
            if (result) { print(''); print('─'.repeat(50)); print(result); }
          })
          .catch((err) => { broadcast({ type: 'agent_error', role: 'SCREENER', error: err.message }); print(`[ERR] ${err.message}`); })
          .finally(() => { appState.isRunning = false; isProcessing = false; doPrompt(); });
        break;
      }

      case 'manage': {
        const { getPositions: gp } = require('./state');
        if (!gp().filter((p) => p.status === 'active').length) { print('Tidak ada posisi aktif.'); doPrompt(); break; }
        if (appState.paused) { print(`${C.yellow}Bot di-pause.${C.reset}`); doPrompt(); break; }
        isProcessing = true;
        const { runAgent: ra } = require('./agent');
        broadcast({ type: 'agent_start', role: 'MANAGER' });
        ra('MANAGER')
          .then((result) => {
            broadcast({ type: 'agent_done', role: 'MANAGER', result });
            if (result) { print(''); print(result); }
          })
          .catch((err) => { broadcast({ type: 'agent_error', role: 'MANAGER', error: err.message }); print(`[ERR] ${err.message}`); })
          .finally(() => { isProcessing = false; doPrompt(); });
        break;
      }

      case 'pause':
        appState.paused = true;
        broadcast({ type: 'bot_paused' });
        print(`${C.yellow}[||] Bot di-pause${C.reset}`);
        doPrompt();
        break;

      case 'resume':
        appState.paused = false;
        broadcast({ type: 'bot_resumed' });
        print(`${C.green}[>] Bot dilanjutkan${C.reset}`);
        doPrompt();
        break;

      case 'help':
        print([
          '',
          `  ${C.bold}${C.cyan}Perintah server terminal:${C.reset}`,
          `    ${C.white}status${C.reset}              Posisi aktif & P&L`,
          `    ${C.white}balance${C.reset}             Saldo IDR di Indodax`,
          `    ${C.white}stats${C.reset}               Win rate, P&L, statistik trading`,
          `    ${C.white}history [n]${C.reset}         Decision log (default: 10 terakhir)`,
          `    ${C.white}pairs${C.reset}               Scan pasangan trading terbaik`,
          `    ${C.white}ticker <pair>${C.reset}       Harga dan summary pasar`,
          `    ${C.white}chart <pair> [tf]${C.reset}   Indikator teknikal`,
          `    ${C.white}insights${C.reset}            Analisis pola entry dari histori`,
          `    ${C.white}lessons [filter]${C.reset}    Semua lessons tersimpan`,
          `    ${C.white}config [key] [v]${C.reset}    Lihat atau ubah konfigurasi`,
          `    ${C.white}ask <pesan>${C.reset}         Kirim perintah bebas ke AI agent`,
          `    ${C.white}screen${C.reset}              Jalankan screener sekali`,
          `    ${C.white}manage${C.reset}              Jalankan manager sekali`,
          `    ${C.white}pause${C.reset}               Pause bot scheduler`,
          `    ${C.white}resume${C.reset}              Resume bot scheduler`,
          `    ${C.white}quit${C.reset}                Hentikan server`,
          '',
        ].join('\n'));
        doPrompt();
        break;

      default:
        print(`Perintah tidak dikenal: "${cmd}". Ketik ${C.white}help${C.reset}.`);
        doPrompt();
    }
  });

  rl.on('close', () => {
    if (consoleTp && origTpLog) consoleTp.log = origTpLog;
    process.exit(0);
  });

  doPrompt();
}

function _gracefulShutdown(signal) {
  process.stdout.write(`\n${C.dim}[server]${C.reset} Web UI dihentikan (${signal}).\n\n`);
  appState.scheduler?.stop();   // cleanup scheduler (priceStream + cron + syncInterval)
  server.close();
  process.exit(0);
}
process.on('SIGINT',  () => _gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => _gracefulShutdown('SIGTERM')); // BUG-4: PM2/Docker kirim SIGTERM

function _crashAlert(label, err) {
  const text = err instanceof Error ? err.message : String(err);
  const stack = err instanceof Error ? (err.stack || '').slice(0, 400) : '';
  logger.error(`[server] ${label}: ${text}\n${stack}`);
  const notify = _telegramNotify;
  if (!notify) return Promise.resolve();
  return Promise.race([
    notify(`🚨 *BOT CRASH [${label}]*\n${text}\n\`${stack}\``).catch(() => {}),
    new Promise((r) => setTimeout(r, 5000)),
  ]);
}

process.on('uncaughtException', (err) => {
  _crashAlert('uncaughtException', err).finally(() => {
    appState.scheduler?.stop();
    server.close();
    process.exit(1);
  });
});

process.on('unhandledRejection', (reason) => {
  _crashAlert('unhandledRejection', reason).finally(() => {
    appState.scheduler?.stop();
    server.close();
    process.exit(1);
  });
});
