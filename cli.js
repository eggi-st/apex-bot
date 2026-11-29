#!/usr/bin/env node
require('dotenv').config();

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { C, version, printLogo } = require('./utils/banner');

// Pastikan data dir ada sebelum module lain di-load
const dataDir = path.join(__dirname, 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir);

const { getConfig, loadUserConfig, updateConfig, isDryRun } = require('./config');
const { getPositions, clearSessionLocks } = require('./state');
const { getRecent: getRecentDecisions } = require('./decision-log');
const { getStats, addLesson } = require('./lessons');
const { formatIDR, formatPercent } = require('./utils/number');
const { idrCaption } = require('./utils/virtualBalance');
const logger = require('./utils/logger');

// Suppress logger ke console saat CLI berjalan interaktif (kecuali verbose mode)
const isVerbose = process.argv.includes('--verbose') || process.argv.includes('-v');
if (!isVerbose) {
  logger.transports.forEach((t) => {
    if (t.name === 'console') t.silent = true;
  });
}

const COMMANDS = {
  status:    'Lihat posisi aktif dan ringkasan portfolio',
  balance:   'Lihat saldo exchange',
  screen:    'Jalankan screener sekali (cari pair terbaik)',
  manage:    'Jalankan manager sekali (cek semua posisi)',
  ask:       'Kirim perintah bebas ke GENERAL agent',
  history:   'Lihat decision log terakhir',
  stats:     'Statistik trading (win rate, P&L, dll)',
  insights:  'Analisis pola entry dari histori | jam terbaik, RSI optimal, dll',
  today:     'Summary P&L hari ini (WIB)',
  lessons:   'Lihat / tambah lessons | lessons [filter] | lessons add <teks>',
  config:    'Lihat atau ubah konfigurasi',
  pairs:     'Scan pasangan trading yang tersedia',
  ticker:    'Lihat harga dan market summary pair tertentu',
  chart:     'Lihat indikator teknikal pair tertentu',
  squeeze:   'BB Squeeze scan | kandidat breakout (tf: 15m/1h/4h/1d, thr: 0.03)',
  buy:       'Beli manual (dengan konfirmasi)',
  sell:      'Jual posisi manual (dengan konfirmasi)',
  circuit:   'Status semua circuit breaker (daily loss, SL guard, equity, market)',
  cooldown:  'Pair yang masih dalam cooldown',
  blacklist: 'Pair yang masuk auto-blacklist (win rate rendah)',
  category:  'Manage pair categories (list/add/remove/auto/discover/unmapped/digest)',
  equity:    'Inspect/reset Equity Curve Protection (status|reset)',
  market:    'Market Health status + pause history',
  decisions: 'Attribution analytics | cascade performance, veto scope, candidate rank, candle age',
  run:       'Jalankan bot dalam mode interactive (CTRL+C untuk stop)',
  help:      'Tampilkan bantuan ini',
};

async function main() {
  const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const command = args[0];
  const params = args.slice(1);

  if (!command || command === 'help') {
    printHelp();
    return;
  }

  switch (command) {
    case 'status':   return cmdStatus();
    case 'balance':  return cmdBalance();
    case 'screen':   return cmdScreen();
    case 'manage':   return cmdManage();
    case 'ask':      return cmdAsk(params.join(' '));
    case 'history':   return cmdHistory(params[0]);
    case 'stats':     return cmdStats();
    case 'insights':  return cmdInsights();
    case 'today':     return cmdToday();
    case 'lessons':   return cmdLessons(params[0], params.slice(1).join(' '));
    case 'config':    return cmdConfig(params[0], params[1]);
    case 'pairs':    return cmdPairs(params[0]);
    case 'ticker':   return cmdTicker(params[0]);
    case 'chart':    return cmdChart(params[0], params[1]);
    case 'buy':      return cmdBuy(params[0], params[1]);
    case 'sell':      return cmdSell(params[0]);
    case 'circuit':   return cmdCircuit();
    case 'cooldown':  return cmdCooldown();
    case 'blacklist': return cmdBlacklist();
    case 'run':       return cmdRun();
    case 'category':  return cmdCategory(params[0], params[1], params[2]);
    case 'equity':   return cmdEquity(params[0]);
    case 'market':   return cmdMarket();
    case 'squeeze':  return cmdSqueeze(params[0], params[1]);
    case 'decisions': return cmdDecisions();
    default:
      print(`[ERR] Perintah tidak dikenal: "${command}"\nJalankan "apex help" untuk daftar perintah.`);
  }
}

// ─── Commands ──────────────────────────────────────────────────────────────────

async function cmdStatus() {
  const positions = getPositions().filter((p) => p.status === 'active');
  const config = getConfig();

  printHeader('PORTFOLIO STATUS');
  print(`  Mode         ${isDryRun ? `${C.yellow}DRY-RUN${C.reset}` : `${C.green}LIVE TRADING${C.reset}`}`);
  const posColor = positions.length >= config.maxPositions ? C.red : C.white;
  print(`  Posisi aktif ${posColor}${positions.length}${C.reset}${C.dim}/${config.maxPositions}${C.reset}`);

  // Market Health pause warning (kalau lagi aktif)
  try {
    const fs = require('fs');
    const path = require('path');
    const PATH = path.join(__dirname, 'data', 'market-health-pauses.json');
    if (fs.existsSync(PATH)) {
      const log = JSON.parse(fs.readFileSync(PATH, 'utf8'));
      if (log.current) {
        const elapsedMs = Date.now() - new Date(log.current.startedAt).getTime();
        const totalMin = Math.floor(elapsedMs / 60000);
        const h = Math.floor(totalMin / 60);
        const m = totalMin % 60;
        const dur = h === 0 ? `${m}m` : `${h}j ${m}m`;
        print(`  ${C.red}Pause aktif ${dur}${C.reset} ${C.dim}(entry diblokir | jalankan ${C.reset}${C.white}apex market${C.reset}${C.dim} untuk detail)${C.reset}`);
      }
    }
  } catch { /* non-fatal */ }
  print('');

  if (!positions.length) {
    print('Tidak ada posisi aktif.');
    return;
  }

  // Lazy-load category helper supaya import tidak fail kalau file belum siap
  let getCategoryWithMeta = () => ({ category: 'mid_cap', source: 'fallback' });
  try {
    getCategoryWithMeta = require('./utils/category').getCategoryWithMeta;
  } catch {}

  print('');
  for (const p of positions) {
    const holdHours = ((Date.now() - new Date(p.entryTime).getTime()) / 3600000).toFixed(1);
    const pnlSign = p.pnlPercent >= 0 ? '+' : '';
    const pnlClr  = p.pnlPercent >= 0 ? C.green : C.red;
    const dot     = p.pnlPercent >= 0 ? `${C.green}●${C.reset}` : `${C.red}●${C.reset}`;

    const meta = getCategoryWithMeta(p.pair);
    const catColor = meta.category === 'memecoin' ? C.magenta
                   : meta.category === 'large_cap' ? C.blue
                   : meta.category === 'mid_cap'   ? C.cyan
                   : C.yellow;
    const catBadge = `${catColor}[${meta.category}]${C.reset}`;

    print(`  ${dot} ${C.bold}${p.pair.padEnd(12)}${C.reset}${C.dim}[${p.strategy}]${C.reset} ${catBadge}`);
    print(`    Entry    ${C.white}${formatIDR(p.entryPrice)}${C.reset}`);
    print(`    Sekarang ${C.white}${formatIDR(p.currentPrice || p.entryPrice)}${C.reset}`);
    print(`    P&L      ${pnlClr}${pnlSign}${formatPercent(p.pnlPercent)}${C.reset}${C.dim} (${pnlSign}${formatIDR(p.pnlIDR || 0)})${C.reset}`);
    print(`    SL / TP  ${C.dim}${formatPercent(p.stopLoss)} / ${formatPercent(p.takeProfit)}${C.reset}`);
    print(`    Hold     ${C.dim}${holdHours} jam${C.reset}`);
    print('');
  }
}

async function cmdBalance() {
  printHeader('SALDO EXCHANGE');
  const { getBalance } = require('./tools/exchange');

  try {
    const bal = await getBalance();
    if (bal.virtual) {
      print(`${idrCaption(bal)} tersedia : ${formatIDR(bal.idr)}`);
      print(`Anggaran virtual  : ${formatIDR(bal.virtualBudget || 0)}`);
      print(`IDR nyata Indodax : ${formatIDR(bal.realIdr || 0)}`);
    } else {
      print(`IDR Tersedia : ${formatIDR(bal.idr)}`);
      print(`IDR Frozen   : ${formatIDR(bal.idrFrozen)}`);
    }

    const coins = Object.entries(bal.coins).filter(([, v]) => v.available > 0 || v.frozen > 0);
    if (coins.length) {
      print('');
      print('Koin:');
      for (const [k, v] of coins) {
        print(`  ${k.padEnd(8)} ${v.available} ${v.frozen > 0 ? `(frozen: ${v.frozen})` : ''}`);
      }
    }
  } catch (err) {
    print(`[ERR] Gagal ambil saldo: ${err.message}`);
    print('Pastikan INDODAX_API_KEY dan INDODAX_API_SECRET sudah diset di .env');
  }
}

async function cmdScreen() {
  printHeader('SCREENER');
  print('Menjalankan SCREENER agent\n');
  // In run mode the logger transport is already patched to use print(); toggle only in direct CLI.
  const needsToggle = !_runRl && !isVerbose;
  if (needsToggle) logger.transports.forEach((t) => { if (t.name === 'console') t.silent = false; });

  const { runAgent } = require('./agent');
  clearSessionLocks();
  try {
    const result = await runAgent('SCREENER');
    if (result) { print(''); print('─'.repeat(50)); print(result); }
  } catch (err) {
    print(`[ERR] ${err.message}`);
  } finally {
    if (needsToggle) logger.transports.forEach((t) => { if (t.name === 'console') t.silent = true; });
  }
}

async function cmdManage() {
  printHeader('MANAGER');
  const positions = getPositions().filter((p) => p.status === 'active');
  if (!positions.length) { print('Tidak ada posisi aktif untuk di-manage.'); return; }

  print(`Memeriksa ${positions.length} posisi aktif\n`);
  const needsToggle = !_runRl && !isVerbose;
  if (needsToggle) logger.transports.forEach((t) => { if (t.name === 'console') t.silent = false; });

  const { runAgent } = require('./agent');
  try {
    const result = await runAgent('MANAGER');
    if (result) { print(''); print(result); }
  } catch (err) {
    print(`[ERR] ${err.message}`);
  } finally {
    if (needsToggle) logger.transports.forEach((t) => { if (t.name === 'console') t.silent = true; });
  }
}

async function cmdAsk(message) {
  if (!message) {
    message = await askInput('Perintah untuk APEX: ');
  }
  if (!message) { print('Perintah kosong.'); return; }

  printHeader('GENERAL AGENT');
  print(`Perintah: "${message}"\n`);
  const needsToggle = !_runRl && !isVerbose;
  if (needsToggle) logger.transports.forEach((t) => { if (t.name === 'console') t.silent = false; });

  const { runAgent } = require('./agent');
  try {
    const result = await runAgent('GENERAL', message);
    if (result) { print(''); print('─'.repeat(50)); print(result); }
  } catch (err) {
    print(`[ERR] ${err.message}`);
  } finally {
    if (needsToggle) logger.transports.forEach((t) => { if (t.name === 'console') t.silent = true; });
  }
}

async function cmdHistory(countStr) {
  const count = parseInt(countStr) || 10;
  printHeader(`DECISION LOG (${count} terakhir)`);

  const decisions = getRecentDecisions(count);
  if (!decisions.length) { print('Belum ada keputusan tercatat.'); return; }

  // Lazy-load category helper | supaya tidak crash kalau modulnya bermasalah
  let getCategory = () => null;
  try { getCategory = require('./utils/category').getCategory; } catch {}

  // Color map per kategori | konsisten dengan apex status
  const catColor = (cat) =>
      cat === 'memecoin'  ? C.magenta
    : cat === 'large_cap' ? C.blue
    : cat === 'mid_cap'   ? C.cyan
    : cat === 'small_cap' ? C.yellow
    : C.dim;

  // Signal label map | konsisten dengan Telegram BUY dan Web Decision Log
  const SIGNAL_LABEL = {
    rsi_oversold       : 'RSI<35',
    volume_above_ma    : 'Vol↑',
    ma_bullish         : 'MA↑',
    bb_lower_touch     : 'BB-low',
    macd_bullish       : 'MACD↑',
    fear_greed_low     : 'F&G-Fear',
    tf4h_bullish       : '4H-MA↑',
    tf4h_bearish       : '4H-MA↓',
    tf4h_oversold      : '4H-RSI<40',
    // Sprint 2a
    volume_strong_spike: 'Vol≥2x',
    rsi_rising         : 'RSI↗',
    multi_tf_oversold  : '1H+4H os',
  };

  for (const d of decisions) {
    const icon = d.action === 'buy' ? `${C.green}[B]${C.reset}` : d.action === 'sell' ? `${C.red}[S]${C.reset}` : `${C.dim}[-]${C.reset}`;

    // Badge kategori | surface visual cepat saat scan history banyak entry
    let catBadge = '';
    if (d.pair) {
      const cat = getCategory(d.pair);
      if (cat) catBadge = ` ${catColor(cat)}[${cat}]${C.reset}`;
    }

    print(`${icon} [${d.timestamp.slice(0, 16)}] ${d.actor} → ${d.action.toUpperCase()} ${d.pair || ''}${catBadge}`);
    const reasoning = d.reasoning || '';
    print(`   ${reasoning}`);

    // ── Details block untuk BUY (signals + indikator) ─────────────────────
    // Field d.details ada di entry BUY dari executor.place_buy_order.
    // Tidak ada di entry SELL atau skip | so guard with check.
    if (d.details) {
      const dt = d.details;
      // Baris signal | tampilkan label pendek, konsisten dengan Web/Telegram
      if (Array.isArray(dt.signals) && dt.signals.length) {
        const labels = dt.signals.map((s) => SIGNAL_LABEL[s] || s);
        print(`   ${C.dim}${dt.signals.length} syarat:${C.reset} ${labels.join(' · ')}`);
      }
      // Baris indikator ringkas | RSI, MA direction, ADX, F&G
      const ind = dt.indicators || {};
      const indParts = [];
      if (ind.rsi1h != null)    indParts.push(`RSI1H ${C.white}${Math.round(ind.rsi1h)}${C.reset}`);
      if (ind.ma1h)             indParts.push(`MA ${C.white}${ind.ma1h === 'bullish' ? '▲' : '▼'}${C.reset}`);
      if (ind.adx1h != null)    indParts.push(`ADX ${C.white}${Math.round(ind.adx1h)}${C.reset}`);
      if (ind.rsi4h != null)    indParts.push(`RSI4H ${C.white}${Math.round(ind.rsi4h)}${C.reset}`);
      if (ind.fg != null)       indParts.push(`F&G ${C.white}${ind.fg}${C.reset}${ind.fg_signal ? ` ${C.dim}(${ind.fg_signal})${C.reset}` : ''}`);
      if (indParts.length)      print(`   ${C.dim}Indikator:${C.reset} ${indParts.join(' · ')}`);
    }

    if (d.outcome) print(`   → ${d.outcome}`);
    print('');
  }
}

async function cmdStats() {
  printHeader('STATISTIK TRADING');
  const stats = getStats();

  if (!stats.total) { print('Belum ada trade yang selesai.'); return; }

  print(`Total trades   : ${stats.total}`);
  print(`Wins / Losses  : ${stats.wins} / ${stats.losses}`);
  print(`Win rate       : ${stats.winRate}`);
  print(`Total P&L      : ${formatIDR(stats.totalPnlIDR || 0)}`);
  print(`Avg P&L/trade  : ${stats.avgPnlPercent}`);
  print(`Lessons        : ${stats.lessonCount} tersimpan`);
  print(`\n${C.dim}Jalankan ${C.reset}${C.white}apex insights${C.reset}${C.dim} untuk analisis pola entry${C.reset}`);
}

async function cmdToday() {
  printHeader('P&L HARI INI (WIB)');
  const { getTradeHistory } = require('./lessons');

  try {
    const todayWib = new Date().toLocaleDateString('id-ID', {
      timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit',
    });
    const history = getTradeHistory(200);
    const todayTrades = history.filter((t) => {
      if (!t.closedAt) return false;                           // BUG-10: skip trade aktif (belum closed)
      if (isNaN(new Date(t.closedAt).getTime())) return false; // BUG-2: skip closedAt invalid
      const wib = new Date(t.closedAt).toLocaleDateString('id-ID', {
        timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit',
      });
      return wib === todayWib;
    });

    if (!todayTrades.length) {
      print(`${C.dim}Belum ada trade selesai hari ini (${todayWib} WIB).${C.reset}`);
      return;
    }

    const wins     = todayTrades.filter((t) => (t.pnlPercent || 0) > 0);
    const losses   = todayTrades.filter((t) => (t.pnlPercent || 0) <= 0);
    const totalPnl = todayTrades.reduce((s, t) => s + (t.pnlIDR || 0), 0);
    const best     = todayTrades.reduce((b, t) => (t.pnlPercent || 0) > (b.pnlPercent || 0) ? t : b, todayTrades[0]);
    const worst    = todayTrades.reduce((b, t) => (t.pnlPercent || 0) < (b.pnlPercent || 0) ? t : b, todayTrades[0]);
    const wr       = Math.round((wins.length / todayTrades.length) * 100);
    const pnlClr   = totalPnl >= 0 ? C.green : C.red;
    const pnlSign  = totalPnl >= 0 ? '+' : '';

    print(`  Tanggal      ${C.white}${todayWib} WIB${C.reset}`);
    print(`  Trades       ${C.white}${todayTrades.length}${C.reset}${C.dim} (${wins.length}W / ${losses.length}L)${C.reset}`);
    print(`  Win Rate     ${C.white}${wr}%${C.reset}`);
    print(`  Total P&L    ${pnlClr}${pnlSign}${formatIDR(totalPnl)}${C.reset}`);
    print('');

    if (best) {
      const bSign = (best.pnlPercent || 0) >= 0 ? '+' : '';
      print(`  ${C.green}Best${C.reset}   ${C.white}${best.pair}${C.reset}  ${C.green}${bSign}${formatPercent(best.pnlPercent || 0)}${C.reset}  ${C.dim}(${bSign}${formatIDR(best.pnlIDR || 0)})${C.reset}`);
    }
    if (worst && worst !== best) {
      const wSign = (worst.pnlPercent || 0) >= 0 ? '+' : '';
      const wClr  = (worst.pnlPercent || 0) >= 0 ? C.green : C.red;
      print(`  ${C.red}Worst${C.reset}  ${C.white}${worst.pair}${C.reset}  ${wClr}${wSign}${formatPercent(worst.pnlPercent || 0)}${C.reset}  ${C.dim}(${wSign}${formatIDR(worst.pnlIDR || 0)})${C.reset}`);
    }

    print('');
    print(`  ${C.dim}Detail per trade:${C.reset}`);
    for (const t of todayTrades) {
      const sign = (t.pnlPercent || 0) >= 0 ? '+' : '';
      const clr  = (t.pnlPercent || 0) >= 0 ? C.green : C.red;
      const time = (t.closedAt || t.entryTime || '').slice(11, 16);
      print(`    ${C.dim}${time}${C.reset}  ${C.white}${(t.pair || '').padEnd(12)}${C.reset}  ${clr}${sign}${formatPercent(t.pnlPercent || 0)}${C.reset}  ${C.dim}(${sign}${formatIDR(t.pnlIDR || 0)})${C.reset}`);
    }
    print('');
  } catch (err) {
    print(`[ERR] Gagal ambil histori: ${err.message}`);
  }
}

async function cmdInsights() {
  printHeader('ENTRY PATTERN INSIGHTS');

  const db = require('./utils/db');
  const analytics = db.getIndicatorAnalytics();

  if (!analytics) {
    print(`${C.dim}Data belum cukup atau SQLite belum tersedia.${C.reset}`);
    print(`${C.dim}Insight otomatis tersedia setelah 10+ trade dengan snapshot indikator.${C.reset}`);
    return;
  }

  print(`${C.dim}Sampel: ${analytics.sampleSize} trade dengan snapshot indikator${C.reset}\n`);

  const wr = (s) => s.total > 0 ? `${(s.wins / s.total * 100).toFixed(0)}%` : '|';
  const bar = (s) => {
    const pct = s.total > 0 ? s.wins / s.total : 0;
    const filled = Math.round(pct * 10);
    const clr = pct >= 0.6 ? C.green : pct >= 0.4 ? C.yellow : C.red;
    return `${clr}${'█'.repeat(filled)}${C.dim}${'░'.repeat(10 - filled)}${C.reset}`;
  };

  // ── Jam WIB terbaik & terburuk ──────────────────────────────────────────
  print(`  ${C.bold}${C.cyan}Win Rate per Jam WIB${C.reset}`);
  const hours = Object.entries(analytics.hourly)
    .filter(([, s]) => s.total >= 2)
    .sort(([a], [b]) => parseInt(a) - parseInt(b));

  if (hours.length) {
    for (const [h, s] of hours) {
      const label = `${String(h).padStart(2, '0')}:00`;
      const wrStr = wr(s).padStart(4);
      const n     = `(${s.total})`;
      print(`    ${C.dim}${label}${C.reset}  ${bar(s)} ${wrStr} ${C.dim}${n}${C.reset}`);
    }
  } else {
    print(`    ${C.dim}Belum cukup data per jam.${C.reset}`);
  }

  // ── RSI ranges ──────────────────────────────────────────────────────────
  print(`\n  ${C.bold}${C.cyan}Win Rate per RSI Range (1H)${C.reset}`);
  const rsiOrder = ['<30', '30-40', '40-50', '50-60', '60-70', '>70'];
  for (const lbl of rsiOrder) {
    const s = analytics.rsiRanges[lbl];
    if (!s || s.total < 2) continue;
    const wrStr = wr(s).padStart(4);
    print(`    ${C.white}RSI ${lbl.padEnd(6)}${C.reset}  ${bar(s)} ${wrStr} ${C.dim}(${s.total} trade)${C.reset}`);
  }

  // ── MA Signal ────────────────────────────────────────────────────────────
  print(`\n  ${C.bold}${C.cyan}Win Rate per MA Signal (1H)${C.reset}`);
  for (const [sig, s] of Object.entries(analytics.maSignals)) {
    if (s.total < 2) continue;
    const wrStr = wr(s).padStart(4);
    print(`    ${C.white}${sig.padEnd(10)}${C.reset}  ${bar(s)} ${wrStr} ${C.dim}(${s.total})${C.reset}`);
  }

  // ── Fear & Greed ─────────────────────────────────────────────────────────
  if (Object.keys(analytics.fgSignals).length > 0) {
    print(`\n  ${C.bold}${C.cyan}Win Rate per Fear & Greed${C.reset}`);
    for (const [sig, s] of Object.entries(analytics.fgSignals)) {
      if (s.total < 2) continue;
      const wrStr = wr(s).padStart(4);
      print(`    ${C.white}${sig.padEnd(14)}${C.reset}  ${bar(s)} ${wrStr} ${C.dim}(${s.total})${C.reset}`);
    }
  }

  print('');
}

async function cmdDecisions() {
  printHeader('ATTRIBUTION ANALYTICS');
  const db = require('./utils/db');

  // ── 1. Decision Cadence ──────────────────────────────────────────────────
  print(`\n  ${C.bold}${C.cyan}Keputusan Screener${C.reset}`);
  const cadence = db.getDecisionCadence();
  if (!cadence || cadence.total === 0) {
    print(`  ${C.dim}Belum ada data. Screener perlu dijalankan minimal sekali.${C.reset}`);
  } else {
    print(`  ${C.dim}Total: ${cadence.total} keputusan${C.reset}`);
    for (const r of cadence.byVerdict) {
      const pct = ((r.n / cadence.total) * 100).toFixed(0);
      const clr = r.verdict === 'approve' ? C.green : r.verdict === 'veto' ? C.red : C.dim;
      print(`    ${clr}${(r.verdict || 'lain').padEnd(8)}${C.reset}  ${C.white}${String(r.n).padStart(4)}${C.reset}  ${C.dim}${pct}%${C.reset}`);
    }
    const approves = cadence.byCascade.filter((r) => r.verdict === 'approve');
    if (approves.length) {
      print(`\n  ${C.dim}Cascade depth (approve):${C.reset}`);
      for (const r of approves) {
        const label = r.cascade_index === 0 ? 'primary' : `fallback #${r.cascade_index}`;
        print(`    ${C.dim}depth ${r.cascade_index}${C.reset}  ${C.white}${String(r.n).padStart(3)}${C.reset}  ${C.dim}(${label})${C.reset}`);
      }
    }
  }

  // ── 2. Veto Scope ────────────────────────────────────────────────────────
  print(`\n  ${C.bold}${C.cyan}Veto Scope Breakdown${C.reset}`);
  const scopes = db.getVetoScopeBreakdown();
  if (!scopes.length) {
    print(`  ${C.dim}Belum ada veto dengan scope tercatat.${C.reset}`);
  } else {
    const CASCADE_SCOPES = new Set(['pair_specific', 'unclear_setup', 'liquidity_risk']);
    const totalVeto = scopes.reduce((s, r) => s + r.n, 0);
    for (const r of scopes) {
      const pct = ((r.n / totalVeto) * 100).toFixed(0);
      const tag = CASCADE_SCOPES.has(r.scope) ? `${C.green}[cascade✓]${C.reset}` : `${C.red}[stop]${C.reset}`;
      print(`    ${C.white}${(r.scope || 'unknown').padEnd(18)}${C.reset}  ${String(r.n).padStart(3)}  ${C.dim}${pct}%${C.reset}  ${tag}`);
    }
  }

  // ── 3. Candidate Rank Performance ────────────────────────────────────────
  print(`\n  ${C.bold}${C.cyan}Performa per Rank Kandidat${C.reset}`);
  const ranks = db.getCandidateRankPerformance();
  if (!ranks.length) {
    print(`  ${C.dim}Belum ada trade dengan lineage screener.${C.reset}`);
    print(`  ${C.dim}Tersedia setelah trade pertama dengan cascade aktif.${C.reset}`);
  } else {
    print(`  ${C.dim}  Rank          Trades  WinRate  AvgPnL${C.reset}`);
    for (const r of ranks) {
      const label   = r.candidate_rank === 1 ? 'primary  ' : `fallback#${r.candidate_rank - 1}`;
      const pnlClr  = (r.avg_pnl_pct ?? 0) >= 0 ? C.green : C.red;
      const pnlSign = (r.avg_pnl_pct ?? 0) >= 0 ? '+' : '';
      const wrClr   = (r.win_rate_pct ?? 0) >= 50 ? C.green : C.red;
      print(`    ${C.dim}R${r.candidate_rank}${C.reset} ${C.dim}(${label})${C.reset}  ${String(r.n).padStart(6)}  ${wrClr}${String(r.win_rate_pct ?? 0).padStart(5)}%${C.reset}  ${pnlClr}${pnlSign}${(r.avg_pnl_pct ?? 0).toFixed(2)}%${C.reset}`);
    }
  }

  // ── 4. Missed Opportunities ──────────────────────────────────────────────
  print(`\n  ${C.bold}${C.cyan}Missed Opportunities${C.reset}  ${C.dim}(primary diveto → fallback trade)${C.reset}`);
  const missed = db.getMissedOpportunities(10);
  if (!missed.length) {
    print(`  ${C.dim}Belum ada data. Butuh: primary veto + fallback trade dalam satu siklus.${C.reset}`);
  } else {
    for (const r of missed) {
      const ts      = (r.timestamp || '').slice(5, 16).replace('T', ' ');
      const pnlClr  = (r.pnl_pct ?? 0) >= 0 ? C.green : C.red;
      const pnlSign = (r.pnl_pct ?? 0) >= 0 ? '+' : '';
      const summary = r.veto_summary ? ` ${C.dim}| ${r.veto_summary.slice(0, 38)}${C.reset}` : '';
      print(`    ${C.dim}${ts}${C.reset}  ${C.red}✕${C.reset} ${C.white}${r.vetoed_pair}${C.reset} ${C.dim}(${r.veto_scope || '?'})${C.reset}${summary}`);
      print(`          ${C.dim}→${C.reset} ${C.white}${r.fallback_pair}${C.reset}  ${pnlClr}${pnlSign}${(r.pnl_pct ?? 0).toFixed(2)}%${C.reset}  ${C.dim}${r.outcome || ''}${C.reset}`);
    }
  }

  // ── 5. Candle Age Distribution ───────────────────────────────────────────
  print(`\n  ${C.bold}${C.cyan}Candle Age 1H saat Entry${C.reset}`);
  const candle = db.getCandleAgeDistribution();
  if (!candle.length) {
    print(`  ${C.dim}Belum ada data candle age di indicator_snapshot.${C.reset}`);
  } else {
    for (const r of candle) {
      const pnlClr  = (r.avg_pnl ?? 0) >= 0 ? C.green : C.red;
      const pnlSign = (r.avg_pnl ?? 0) >= 0 ? '+' : '';
      print(`    ${C.white}${(r.bucket || '').padEnd(8)}${C.reset}  ${C.dim}${String(r.n).padStart(3)} trade${C.reset}  avg PnL ${pnlClr}${pnlSign}${(r.avg_pnl ?? 0).toFixed(2)}%${C.reset}`);
    }
  }

  print('');
  print(`  ${C.dim}Data tumbuh seiring trade. Revisit setelah 20-30 trade dengan lineage.${C.reset}`);
  print('');
}

async function cmdLessons(sub, rest) {
  // apex lessons add <teks> | apex lessons [filter]
  if (sub === 'add') {
    const content = rest ? rest.trim() : '';
    if (!content || content.length < 5) {
      print('[ERR] Lesson terlalu pendek. Contoh: apex lessons add "Jangan beli saat volume spike 3x"');
      return;
    }
    try {
      addLesson({ content, role: 'ALL', pinned: false });
      print(`${C.green}✓${C.reset} Lesson ditambahkan: ${C.dim}${content}${C.reset}`);
    } catch (err) {
      print(`[ERR] Gagal tambah lesson: ${err.message}`);
    }
    return;
  }

  printHeader('LESSONS TERSIMPAN');
  const { load } = getLessonsRaw();
  const data = load();
  let lessons = data.lessons || [];

  // sub → used as filter if it's not a known subcommand
  const filter = sub && sub !== 'list' ? sub : undefined;
  if (filter) {
    const f = filter.toLowerCase();
    lessons = lessons.filter((l) =>
      (l.content || '').toLowerCase().includes(f) ||
      (l.role || '').toLowerCase() === f
    );
    print(`Filter: "${filter}" | ${lessons.length} hasil\n`);
  }

  if (!lessons.length) {
    print('Belum ada lessons.');
    print(`\n${C.dim}Tambah: ${C.reset}${C.white}apex lessons add "<teks>"${C.reset}`);
    return;
  }

  for (const l of lessons) {
    const pin = l.pinned ? `${C.yellow}*${C.reset} ` : '  ';
    print(`${pin} [${(l.role || 'ALL').padEnd(8)}] ${l.content}`);
    print(`      Dibuat: ${(l.createdAt || '').slice(0, 10) || '|'} | Dipakai: ${l.useCount || 0}x`);
    print('');
  }
  print(`${C.dim}Tambah lesson baru: ${C.reset}${C.white}apex lessons add "<teks>"${C.reset}`);
}

function getLessonsRaw() {
  const lessonsPath = path.join(__dirname, 'data', 'lessons.json');
  return {
    load: () => {
      try { return JSON.parse(fs.readFileSync(lessonsPath, 'utf8')); } catch { return { lessons: [], tradeHistory: [] }; }
    },
  };
}

async function cmdConfig(key, value) {
  printHeader('KONFIGURASI');
  const config = getConfig();

  if (!key) {
    const groups = [
      { title: 'Risk Management',
        keys: ['maxPositions', 'maxDeploymentIDR', 'minDeploymentIDR', 'minBalanceReserve', 'dailyLossLimitIDR'] },
      { title: 'Exit Conditions',
        keys: ['stopLoss', 'takeProfit', 'trailingTpTrigger', 'trailingTpRetracement', 'breakevenTrigger', 'maxHoldDurationHours', 'roiTable'] },
      { title: 'Partial Take Profit',
        keys: ['partialTpEnabled', 'partialTpTrigger', 'partialTpFraction'] },
      { title: 'ATR Dynamic SL/TP',
        keys: ['atrDynamicSlTp', 'atrSlMultiplier', 'atrTpMultiplier', 'atrSlMin', 'atrSlMax', 'atrTpMin', 'atrTpMax'] },
      { title: 'Order & Slippage',
        keys: ['limitOrderEntry', 'limitOrderSlipCap', 'slippageGuardThreshold'] },
      { title: 'Perlindungan',
        keys: ['stoplossGuardMaxHits', 'stoplossGuardWindowHours', 'equityCurveDrawdownLimit',
               'autoBlacklistMinTrades', 'autoBlacklistMaxWinRate', 'cooldownAfterSlMinutes', 'cooldownAfterTpMinutes'] },
      { title: 'Screening',
        keys: ['minVolume24hIDR', 'maxSpread', 'minVolatilityDay', 'maxVolatilityDay', 'minPriceChangePercent',
               'maxVolumeSpike', 'maxDailyPriceChange', 'minMarketCapUSD', 'maxMarketCapUSD', 'noEntryHoursWIB'] },
      { title: 'Grid Trading',
        keys: ['gridStopLossPercent'] },
      { title: 'Jadwal (menit)',
        keys: ['managerIntervalMinutes', 'screenerIntervalMinutes', 'healthCheckIntervalMinutes'] },
      { title: 'Model AI',
        keys: ['sumopodModel', 'sumopodFallbackModel', 'openrouterModel', 'fallbackModel', 'temperature', 'maxTokens', 'maxIterations'] },
      { title: 'Pair & Korelasi',
        keys: ['exchange', 'whitelistPairs', 'blacklistPairs', 'correlationGroups', 'maxPerCorrelationGroup'] },
    ];

    const idrKeys = ['maxDeploymentIDR', 'minDeploymentIDR', 'minBalanceReserve', 'dailyLossLimitIDR', 'minVolume24hIDR'];
    const pctKeys = ['stopLoss', 'takeProfit', 'trailingTpTrigger', 'trailingTpRetracement', 'breakevenTrigger',
                     'maxSpread', 'minVolatilityDay', 'maxVolatilityDay', 'autoBlacklistMaxWinRate',
                     'equityCurveDrawdownLimit', 'partialTpTrigger', 'partialTpFraction',
                     'atrSlMin', 'atrSlMax', 'atrTpMin', 'atrTpMax', 'limitOrderSlipCap', 'slippageGuardThreshold',
                     'gridStopLossPercent'];

    for (const g of groups) {
      print(`\n  ${C.bold}${C.cyan}${g.title}${C.reset}`);
      for (const k of g.keys) {
        const val = config[k];
        let display;
        if (Array.isArray(val)) {
          if (val.length === 0) {
            display = `${C.dim}(kosong)${C.reset}`;
          } else if (typeof val[0] === 'object') {
            // Array of arrays/objects (mis. correlationGroups, roiTable) | ringkas
            const json = JSON.stringify(val);
            display = `${C.dim}${json.length > 70 ? json.slice(0, 67) + '...' : json}${C.reset}`;
          } else {
            display = `[${val.join(', ')}]`;
          }
        } else if (typeof val === 'boolean') {
          display = val ? `${C.green}true${C.reset}` : `${C.dim}false${C.reset}`;
        } else if (idrKeys.includes(k)) {
          display = formatIDR(val);
        } else if (pctKeys.includes(k)) {
          display = formatPercent(val);
        } else {
          display = String(val ?? '|');
        }
        print(`    ${C.dim}${k.padEnd(32)}${C.reset}${C.white}${display}${C.reset}`);
      }
    }
    const muts = loadUserConfig()._mutations || {};
    const mutKeys = Object.keys(muts);
    if (mutKeys.length) {
      print(`\n  ${C.bold}${C.yellow}Lessons Overrides${C.reset}`);
      for (const k of mutKeys) {
        print(`    ${C.dim}${k.padEnd(32)}${C.reset}${C.yellow}[lessons @ ${muts[k].ts?.slice(0, 10)}]${C.reset}`);
      }
    }
    print('');
    print(`  ${C.dim}Untuk ubah: ${C.reset}${C.white}apex config <key> <value>${C.reset}`);
    print(`  ${C.dim}Contoh   :  ${C.reset}${C.white}apex config stopLoss -0.08${C.reset}`);
    print(`  ${C.dim}Boolean  :  ${C.reset}${C.white}apex config partialTpEnabled true${C.reset}\n`);
    return;
  }

  if (!value) { print(`Nilai untuk "${key}" tidak disediakan.\nContoh: apex config ${key} <value>`); return; }

  try {
    let parsed;
    if (value === 'true')       parsed = true;
    else if (value === 'false') parsed = false;
    else if (value.includes(',')) parsed = value.split(',').map((s) => s.trim()).filter(Boolean);
    else {
      const numValue = parseFloat(value);
      parsed = isNaN(numValue) ? value : numValue;
    }
    updateConfig(key, parsed);
    print(`${C.green}[ok]${C.reset} Config diperbarui: ${key} = ${JSON.stringify(parsed)}`);
  } catch (err) {
    print(`[ERR] ${err.message}`);
  }
}

async function cmdPairs(filter) {
  printHeader('PAIR TERSEDIA');
  const { discoverPairs } = require('./tools/screening');
  print('Scanning pairs\n');

  try {
    const pairs = await discoverPairs();

    let filtered = pairs;
    if (filter) {
      filtered = pairs.filter((p) => p.pair.toUpperCase().includes(filter.toUpperCase()));
    }

    if (!filtered.length) { print('Tidak ada pair yang memenuhi kriteria.'); return; }

    print(`Ditemukan ${filtered.length} pair${filter ? ` (filter: "${filter}")` : ''}:\n`);
    print('Pair       Vol 24h (M)    Spread    Harga');
    print('─'.repeat(55));
    for (const p of filtered.slice(0, 20)) {
      const vol = (p.ticker.volume / 1000000).toFixed(0).padStart(10);
      const spread = (p.spread * 100).toFixed(3).padStart(8) + '%';
      const harga = formatIDR(p.ticker.last).padStart(16);
      print(`${p.pair.padEnd(10)} ${vol}M  ${spread}  ${harga}`);
    }
    if (filtered.length > 20) print(`\n... dan ${filtered.length - 20} pair lainnya`);
  } catch (err) {
    print(`[ERR] Gagal scan pairs: ${err.message}`);
  }
}

async function cmdTicker(pair) {
  if (!pair) { print('Usage: apex ticker <PAIR>\nContoh: apex ticker SOL/IDR'); return; }

  printHeader(`MARKET: ${pair.toUpperCase()}`);
  const { getTicker, getOrderBook } = require('./tools/exchange');

  try {
    const [ticker, ob] = await Promise.all([
      getTicker(pair),
      getOrderBook(pair),
    ]);

    print(`Harga terakhir : ${formatIDR(ticker.last)}`);
    print(`Bid / Ask      : ${formatIDR(ticker.buy)} / ${formatIDR(ticker.sell)}`);
    print(`High 24h       : ${formatIDR(ticker.high)}`);
    print(`Low  24h       : ${formatIDR(ticker.low)}`);
    print(`Volume 24h     : ${formatIDR(ticker.volume)}`);
    print(`Spread         : ${(ob.spread * 100).toFixed(3)}%`);
  } catch (err) {
    print(`[ERR] Gagal ambil ticker: ${err.message}`);
  }
}

async function cmdChart(pair, timeframe) {
  if (!pair) { print('Usage: apex chart <PAIR> [timeframe]\nContoh: apex chart SOL/IDR 1h'); return; }

  const tf = timeframe || '1h';
  printHeader(`CHART: ${pair.toUpperCase()} (${tf})`);

  const { getIndicators, formatIndicatorsForLLM } = require('./tools/indicators');

  try {
    print('Mengambil data\n');
    const ind = await getIndicators(pair, tf);
    print(formatIndicatorsForLLM(ind));
  } catch (err) {
    print(`[ERR] Gagal ambil indikator: ${err.message}`);
  }
}

async function cmdSqueeze(tfArg, thrArg) {
  const VALID_TF  = ['15m', '1h', '4h', '1d'];
  const timeframe = VALID_TF.includes(tfArg) ? tfArg : '1h';
  const threshold = thrArg && /^0\.\d+$/.test(thrArg) ? parseFloat(thrArg) : 0.04;

  printHeader(`BB SQUEEZE  |  TF: ${timeframe}  |  BBW < ${(threshold * 100).toFixed(0)}%`);
  print('Scanning... (estimasi 2-4 menit tergantung jumlah pair aktif)\n');

  const { scanBBSqueeze, formatSqueezeForCLI } = require('./tools/squeeze');
  try {
    const results = await scanBBSqueeze({ timeframe, bbwThreshold: threshold, limit: 20 });
    print(formatSqueezeForCLI(results, { timeframe, bbwThreshold: threshold }));
  } catch (err) {
    print(`[ERR] Squeeze scan gagal: ${err.message}`);
  }
}

async function cmdBuy(pair, amountStr) {
  if (!pair) { print('Usage: apex buy <PAIR> [jumlah_idr]\nContoh: apex buy SOL/IDR 100000'); return; }

  // Auto-koreksi: 'SOL' → 'SOL/IDR'
  pair = pair.toUpperCase().includes('/') ? pair.toUpperCase() : `${pair.toUpperCase()}/IDR`;

  const config = getConfig();
  const amount = parseFloat(amountStr) || config.maxDeploymentIDR;

  printHeader(`MANUAL BUY: ${pair.toUpperCase()}`);

  // Tampilkan info dulu
  try {
    const { getTicker } = require('./tools/exchange');
    const ticker = await getTicker(pair);
    print(`Harga saat ini : ${formatIDR(ticker.last)}`);
    print(`Modal          : ${formatIDR(amount)}`);
    print(`Estimasi koin  : ~${(amount / ticker.last).toFixed(6)}`);
    print(`Stop Loss      : ${formatPercent(config.stopLoss)}`);
    print(`Take Profit    : ${formatPercent(config.takeProfit)}`);
    print(`Mode           : ${isDryRun ? `${C.yellow}[DRY-RUN]${C.reset}` : `${C.green}[LIVE]${C.reset}`}`);
    print('');

    const confirm = await askConfirm(`Lanjutkan beli ${pair} senilai ${formatIDR(amount)}? (y/N)`);
    if (!confirm) { print('Dibatalkan.'); return; }

    const reasoning = await askInput('Alasan entry (wajib): ');
    if (!reasoning || reasoning.length < 10) { print('Alasan terlalu pendek. Dibatalkan.'); return; }

    const needsToggle = !_runRl && !isVerbose;
    if (needsToggle) logger.transports.forEach((t) => { if (t.name === 'console') t.silent = false; });

    const { executeTool } = require('./tools/executor');
    const result = await executeTool('place_buy_order', {
      pair: pair.toUpperCase(),
      amount_idr: amount,
      strategy: 'MANUAL',
      stop_loss_percent: config.stopLoss,
      take_profit_percent: config.takeProfit,
      reasoning,
    }, 'GENERAL');

    if (needsToggle) logger.transports.forEach((t) => { if (t.name === 'console') t.silent = true; });
    print('');
    print(result);
  } catch (err) {
    print(`[ERR] ${err.message}`);
  }
}

async function cmdSell(pair) {
  if (!pair) {
    // Tampilkan posisi aktif untuk dipilih
    const positions = getPositions().filter((p) => p.status === 'active');
    if (!positions.length) { print('Tidak ada posisi aktif.'); return; }

    print('Posisi aktif:');
    positions.forEach((p, i) => {
      const pnlSign = p.pnlPercent >= 0 ? '+' : '';
      print(`  ${i + 1}. ${p.pair} | P&L: ${pnlSign}${formatPercent(p.pnlPercent)}`);
    });
    print('');
    print('Usage: apex sell <PAIR>\nContoh: apex sell SOL/IDR');
    return;
  }

  const { getPosition } = require('./state');
  // Auto-koreksi format: 'SOL' → 'SOL/IDR' agar user tidak perlu ingat format
  const normalizedPair = pair.toUpperCase().includes('/')
    ? pair.toUpperCase()
    : `${pair.toUpperCase()}/IDR`;
  const pos = getPosition(normalizedPair);
  if (!pos) {
    const active = getPositions().filter((p) => p.status === 'active');
    const hint = active.length
      ? `\nPosisi aktif: ${active.map((p) => p.pair).join(', ')}`
      : '\nTidak ada posisi aktif.';
    print(`[ERR] Tidak ada posisi aktif untuk ${normalizedPair}${hint}`);
    return;
  }
  // Gunakan normalizedPair untuk semua operasi selanjutnya
  pair = normalizedPair;

  printHeader(`MANUAL SELL: ${pair.toUpperCase()}`);

  try {
    const { getTicker } = require('./tools/exchange');
    const ticker = await getTicker(pair);
    if (!pos.entryPrice || pos.entryPrice <= 0) {
      print('[ERR] Harga entry tidak valid | tidak bisa hitung P&L.');
      return;
    }
    // Hitung P&L dengan fee (fee-adjusted) menggunakan harga live
    let pnl;
    try {
      const { calcUnrealizedPnl } = require('./utils/fees');
      const unrealized = calcUnrealizedPnl(
        pos.entryPrice, ticker.last,
        pos.amountCoin, pos.amountIDR,
        pos.buyFeeType || 'taker', pos.sellFeeType || 'taker',
      );
      pnl = unrealized ? unrealized.pnlPercent : ((ticker.last - pos.entryPrice) / pos.entryPrice);
    } catch {
      pnl = ((ticker.last - pos.entryPrice) / pos.entryPrice);
    }
    const pnlSign = pnl >= 0 ? '+' : '';

    print(`Entry          : ${formatIDR(pos.entryPrice)}`);
    print(`Harga saat ini : ${formatIDR(ticker.last)}`);
    const pnlClr = pnl >= 0 ? C.green : C.red;
    print(`Estimasi P&L   : ${pnlClr}${pnlSign}${formatPercent(pnl)}${C.reset}`);
    print(`Mode           : ${isDryRun ? `${C.yellow}[DRY-RUN]${C.reset}` : `${C.green}[LIVE]${C.reset}`}`);
    print('');

    const confirm = await askConfirm(`Jual semua posisi ${pair}? (y/N)`);
    if (!confirm) { print('Dibatalkan.'); return; }

    const reason = await askInput('Alasan exit: ') || 'MANUAL';

    const needsToggle = !_runRl && !isVerbose;
    if (needsToggle) logger.transports.forEach((t) => { if (t.name === 'console') t.silent = false; });

    const { executeTool } = require('./tools/executor');
    const result = await executeTool('place_sell_order', {
      pair: pair.toUpperCase(),
      reason,
      attribution: { source: 'manual_cli', fallback: false, confirmAgeMs: null },
    }, 'GENERAL');

    if (needsToggle) logger.transports.forEach((t) => { if (t.name === 'console') t.silent = true; });
    print('');
    print(result);
  } catch (err) {
    print(`[ERR] ${err.message}`);
  }
}

async function cmdRun() {
  print('');
  printLogo();
  print(`  Mode  : ${isDryRun ? `${C.yellow}DRY-RUN${C.reset}` : `${C.green}LIVE TRADING${C.reset}`}`);
  print(`  Ketik ${C.white}help${C.reset} untuk daftar perintah, ${C.white}quit${C.reset} untuk keluar`);
  print('');

  const PROMPT = `\n${isDryRun ? C.yellow : C.green}apex${C.reset}${C.dim}>${C.reset} `;
  _runPrompt = PROMPT;

  _runRl = readline.createInterface({ input: process.stdin, output: process.stdout });

  // Patch the logger's Console transport so its output goes through print() instead of
  // writing directly to stdout (which would corrupt the readline input area mid-typing).
  const _consoleTp = logger.transports.find((t) => t.name === 'console');
  let _origTpLog = null;
  if (_consoleTp) {
    _consoleTp.silent = false;
    _origTpLog = _consoleTp.log.bind(_consoleTp);
    _consoleTp.log = function(info, cb) {
      setImmediate(() => this.emit('logged', info));
      const msg = info[Symbol.for('message')] ?? `${info.level}: ${info.message}`;
      print(msg);
      if (cb) cb();
    };
  }

  if (process.stdout.isTTY) {
    process.stdout.write('\x1b[?2004h');
    process.on('exit', () => { try { process.stdout.write('\x1b[?2004l'); } catch {} });
  }

  let isProcessing = false;

  const doPrompt = () => process.stdout.write(PROMPT);

  const runCmd = async (cmd, rest, full) => {
    try {
      switch (cmd) {
        case 'status': case 'st':        await cmdStatus(); break;
        case 'balance': case 'bal':      await cmdBalance(); break;
        case 'screen': case 'sc':        await cmdScreen(); break;
        case 'manage': case 'mg':        await cmdManage(); break;
        case 'history': case 'h':        await cmdHistory(rest[0]); break;
        case 'stats': case 'ss':         await cmdStats(); break;
        case 'insights': case 'ins':     await cmdInsights(); break;
        case 'today': case 't':          await cmdToday(); break;
        case 'circuit': case 'cb':       await cmdCircuit(); break;
        case 'cooldown': case 'cd':      await cmdCooldown(); break;
        case 'blacklist': case 'bl':     await cmdBlacklist(); break;
        case 'ticker':    await cmdTicker(rest[0]); break;
        case 'chart':   await cmdChart(rest[0], rest[1]); break;
        case 'config':  await cmdConfig(rest[0], rest[1]); break;
        case 'pairs':    await cmdPairs(rest[0]); break;
        case 'lessons':   await cmdLessons(rest[0], rest.slice(1).join(' ')); break;
        case 'buy':       await cmdBuy(rest[0], rest[1]); break;
        case 'sell':     await cmdSell(rest[0]); break;
        case 'category': await cmdCategory(rest[0], rest[1], rest[2]); break;
        case 'equity':   await cmdEquity(rest[0]); break;
        case 'market':   await cmdMarket(); break;
        case 'decisions': await cmdDecisions(); break;
        case 'help':     printRunHelp(); break;
        default:         await cmdAsk(full); break;
      }
    } catch (err) {
      print(`[ERR] Error: ${err.message}`);
    }
  };

  // Semua input masuk sini | termasuk jawaban untuk askConfirm/askInput
  _runRl.on('line', (rawInput) => {
    const input = rawInput.replace(/\x1b\[200~/g, '').replace(/\x1b\[201~/g, '').trim();

    // Jika ada askConfirm/askInput menunggu, route ke resolver-nya
    if (_lineResolver) {
      const resolve = _lineResolver;
      _lineResolver = null;
      resolve(input);
      return;
    }

    if (!input) { doPrompt(); return; }

    if (input === 'quit' || input === 'exit') {
      print(`\n${C.dim}Sampai jumpa!${C.reset}\n`);
      _runRl.close();
      process.exit(0);
    }

    if (isProcessing) {
      print(`${C.dim}  [!] Bot sedang memproses | coba lagi setelah selesai${C.reset}`);
      doPrompt();
      return;
    }

    const parts = input.split(/\s+/);
    const cmd   = parts[0];
    const rest  = parts.slice(1);

    isProcessing = true;

    // screen & manage = long-running → fire-and-forget (prompt langsung, output belakangan via logger)
    // buy & sell = interaktif → sequential (pakai _lineResolver, jangan ada 2 reader aktif)
    // semua lain = cepat → sequential agar output tidak nabrak prompt
    const isFireAndForget = cmd === 'screen' || cmd === 'manage';
    const isInteractive   = cmd === 'buy'    || cmd === 'sell';

    if (isFireAndForget) {
      doPrompt();
      runCmd(cmd, rest, input).finally(() => { isProcessing = false; });
    } else if (isInteractive) {
      runCmd(cmd, rest, input).finally(() => { isProcessing = false; doPrompt(); });
    } else {
      // Sequential: tunggu output selesai, baru prompt
      runCmd(cmd, rest, input).finally(() => { isProcessing = false; doPrompt(); });
    }
  });

  _runRl.on('close', () => {
    if (_consoleTp && _origTpLog) _consoleTp.log = _origTpLog;
    process.exit(0);
  });
  doPrompt();
}

function printRunHelp() {
  const cmds = [
    ['status',            'Posisi aktif dan ringkasan portfolio'],
    ['balance',           'Saldo IDR dan koin di Indodax'],
    ['screen',            'Jalankan satu siklus screener'],
    ['manage',            'Jalankan satu siklus manager'],
    ['ticker <pair>',     'Harga dan summary pasar'],
    ['chart <pair> [tf]', 'Indikator teknikal (RSI, BB, MACD, dll)'],
    ['pairs [filter]',    'Scan pasangan trading terbaik'],
    ['buy <pair> [idr]',  'Beli manual dengan konfirmasi'],
    ['sell <pair>',       'Jual posisi aktif dengan konfirmasi'],
    ['history [n]',       'Decision log (default: 10 terakhir)'],
    ['stats',             'Win rate, total P&L, lessons tersimpan'],
    ['insights',          'Analisis pola entry | RSI, jam, MA, Fear&Greed'],
    ['today',             'P&L hari ini (WIB)'],
    ['lessons [filter]',  'Semua lessons | lessons add <teks> untuk tambah'],
    ['circuit',           'Status circuit breaker (daily loss, SL guard, equity)'],
    ['cooldown',          'Pair yang masih dalam cooldown'],
    ['blacklist',         'Pair dengan win rate rendah (auto-blacklist)'],
    ['config [key] [v]',  'Lihat atau ubah konfigurasi'],
    ['category <sub>',    'Manage pair categories (list/add/auto/discover/...)'],
    ['equity [status|reset]', 'Inspect/reset equity curve protection'],
    ['ask "<teks>"',      'Kirim perintah bebas ke AI agent'],
    ['help',              'Tampilkan daftar perintah ini'],
    ['quit',              'Keluar dari mode run'],
  ];
  print('');
  print(`  ${C.bold}${C.cyan}Perintah tersedia:${C.reset}`);
  for (const [cmd, desc] of cmds) {
    print(`    ${C.white}${cmd.padEnd(22)}${C.reset}${C.dim}${desc}${C.reset}`);
  }
  print('');
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Shared readline instance saat di dalam cmdRun | mencegah konflik multiple rl pada stdin
let _runRl = null;
// Current prompt string in run mode | used by print() to redraw after output
let _runPrompt = '';
// Resolver aktif dari askConfirm/askInput | intercept baris berikutnya dari rl.on('line')
let _lineResolver = null;

function printHeader(title) {
  print(`\n${C.cyan}┌─${C.reset}${C.bold} ${title} ${C.reset}${C.cyan}${'─'.repeat(Math.max(0, 46 - title.length))}${C.reset}`);
}

// Readline-safe print: clears the current input line, writes msg, then redraws the prompt+input.
// Without this, any stdout.write while readline waits for input corrupts the terminal display.
function print(msg = '') {
  if (_runRl && process.stdout.isTTY) {
    // Move to start of current line and clear to end (removes the prompt + any typed chars)
    process.stdout.write('\r\x1b[K');
    process.stdout.write(msg + '\n');
    // Only redraw the prompt+input when the user has already started typing.
    // For sequential commands, doPrompt() handles the prompt after the command finishes.
    // For fire-and-forget (screen/manage), this preserves the user's in-progress input
    // even when log lines stream in during background execution.
    const line = _runRl.line || '';
    if (line.length > 0) {
      process.stdout.write(_runPrompt + line);
      const backBy = line.length - (_runRl.cursor ?? line.length);
      if (backBy > 0) process.stdout.write(`\x1b[${backBy}D`);
    }
  } else {
    process.stdout.write(msg + '\n');
  }
}

// Tanya yes/no | dalam REPL mode, intercept line berikutnya via _lineResolver
async function askConfirm(question) {
  if (_runRl) {
    process.stdout.write(question + ' ');
    const answer = await new Promise((res) => { _lineResolver = res; });
    return answer.toLowerCase() === 'y' || answer.toLowerCase() === 'yes';
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((res) => rl.question(question + ' ', (a) => { rl.close(); res(a.trim().toLowerCase()); }));
  return answer === 'y' || answer === 'yes';
}

// Input teks bebas | dalam REPL mode, intercept line berikutnya via _lineResolver
async function askInput(question) {
  if (_runRl) {
    process.stdout.write(question);
    return new Promise((res) => { _lineResolver = (a) => res(a); });
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((res) => rl.question(question, (a) => { rl.close(); res(a.trim()); }));
}

function printHelp() {
  print('');
  printLogo();
  print(`  ${C.dim}Usage:${C.reset}  ${C.white}apex <command> [options]${C.reset}`);
  print('');

  const groups = [
    {
      title: 'Informasi',
      items: [
        ['status',                'Posisi aktif dan ringkasan portfolio'],
        ['balance',               'Saldo IDR dan koin di Indodax'],
        ['stats',                 'Win rate, total P&L, lessons tersimpan'],
        ['insights',              'Analisis pola entry | jam, RSI, MA, Fear&Greed'],
        ['decisions',             'Attribution analytics | cascade, veto scope, candidate rank'],
        ['today',                 'Summary P&L hari ini (WIB)'],
        ['history [n]',           'Decision log (default: 10 terakhir)'],
        ['lessons [filter]',      'Semua lessons tersimpan'],
        ['lessons add <teks>',    'Tambah lesson baru dari CLI'],
      ],
    },
    {
      title: 'Pasar',
      items: [
        ['pairs [filter]',         'Scan pasangan trading terbaik'],
        ['ticker <pair>',          'Harga dan summary pasar'],
        ['chart <pair> [tf]',      'Indikator teknikal (RSI, BB, MACD, dll)'],
        ['squeeze [tf] [thr]',     'BB Squeeze scan | kandidat breakout (contoh: squeeze 4h 0.03)'],
      ],
    },
    {
      title: 'Trading',
      items: [
        ['buy <pair> [idr]', 'Beli manual dengan konfirmasi'],
        ['sell <pair>',      'Jual posisi aktif dengan konfirmasi'],
        ['screen',           'Jalankan satu siklus screener'],
        ['manage',           'Jalankan satu siklus manager'],
        ['ask "<teks>"',     'Kirim perintah bebas ke AI agent'],
      ],
    },
    {
      title: 'Konfigurasi',
      items: [
        ['config',           'Tampilkan semua nilai konfigurasi'],
        ['config <key> <v>', 'Ubah satu nilai konfigurasi'],
      ],
    },
    {
      title: 'Proteksi',
      items: [
        ['circuit',          'Circuit breaker status (daily loss, SL guard, equity, market)'],
        ['cooldown',         'Pair yang masih dalam cooldown'],
        ['blacklist',        'Auto-blacklist | pair dengan win rate rendah'],
        ['equity [sub]',     'Equity Curve Protection | status (default), reset'],
        ['market',           'Market Health status + pause history'],
      ],
    },
    {
      title: 'Manajemen',
      items: [
        ['category <sub>',   'Pair categories | list, add, remove, auto, discover, unmapped, digest'],
      ],
    },
    {
      title: 'Mode Bot',
      items: [
        ['run',              'Bot interaktif loop (CTRL+C untuk berhenti)'],
      ],
    },
  ];

  for (const g of groups) {
    print(`  ${C.bold}${C.cyan}${g.title}${C.reset}`);
    for (const [cmd, desc] of g.items) {
      print(`    ${C.white}${cmd.padEnd(22)}${C.reset}${C.dim}${desc}${C.reset}`);
    }
    print('');
  }

  print(`  ${C.dim}Options:${C.reset}`);
  print(`    ${C.white}--verbose, -v${C.reset}${C.dim}           Tampilkan log detail dari agent${C.reset}`);
  print('');

  // ── Quick Reference ──────────────────────────────────────────────────────
  print(`  ${C.bold}${C.cyan}>> Quick Reference${C.reset}`);
  print(`  ${C.dim}${'─'.repeat(52)}${C.reset}`);
  const quick = [
    ['apex status',                   'Cek posisi & P&L sekarang'],
    ['apex balance',                   'Saldo IDR + koin di Indodax'],
    ['apex ticker BTC/IDR',            'Harga BTC saat ini'],
    ['apex buy SOL/IDR 100000',        'Beli SOL senilai Rp 100.000'],
    ['apex sell SOL/IDR',              'Jual posisi SOL'],
    ['apex config stopLoss -0.08',          'Set stop loss ke -8%'],
    ['apex config maxPositions 5',          'Izinkan 5 posisi sekaligus'],
    ['apex today',                          'P&L hari ini'],
    ['apex circuit',                        'Cek semua circuit breaker'],
    ['apex cooldown',                       'Pair yang masih cooldown'],
    ['apex blacklist',                      'Auto-blacklist berdasar win rate'],
    ['apex lessons add "teks lesson"',      'Tambah lesson baru'],
    ['apex screen --verbose',               'Scan pasar + tampilkan log'],
    ['apex ask "pair terbaik hari ini"',    'Tanya langsung ke AI agent'],
    ['apex run',                            'Mode bot interaktif'],
  ];
  for (const [cmd, desc] of quick) {
    print(`    ${C.gray}$${C.reset} ${C.white}${cmd.padEnd(36)}${C.reset}${C.dim}${desc}${C.reset}`);
  }
  print('');

  // ── apex run shortcuts ───────────────────────────────────────────────────
  print(`  ${C.bold}${C.cyan}>> Shortcut dalam apex run${C.reset}`);
  print(`  ${C.dim}${'─'.repeat(52)}${C.reset}`);
  const shortcuts = [
    ['status  / st',        'Ringkasan portfolio'],
    ['balance / bal',       'Cek saldo'],
    ['today   / t',         'P&L hari ini (WIB)'],
    ['screen  / sc',        'Jalankan screener sekarang'],
    ['manage  / mg',        'Jalankan manager sekarang'],
    ['ticker X',            'Harga pair X'],
    ['history / h',         'Log keputusan terakhir'],
    ['stats   / ss',        'Statistik trading'],
    ['insights / ins',      'Analisis pola entry'],
    ['decisions',           'Attribution analytics | cascade, veto scope, rank'],
    ['circuit / cb',        'Status semua circuit breaker'],
    ['cooldown / cd',       'Pair yang masih cooldown'],
    ['blacklist / bl',      'Auto-blacklist'],
    ['lessons add <teks>',  'Tambah lesson baru'],
    ['help',                'Daftar perintah ini'],
    ['quit',                'Keluar dari mode run'],
  ];
  for (const [key, desc] of shortcuts) {
    print(`    ${C.cyan}${key.padEnd(14)}${C.reset}${C.dim}${desc}${C.reset}`);
  }
  print('');
}

// ─── Circuit / Cooldown / Blacklist commands ──────────────────────────────────

async function cmdCircuit() {
  printHeader('CIRCUIT BREAKER STATUS');
  const config = getConfig();

  // Daily loss
  const { getDailyLoss, isDailyLossLimitHit, getStoplossGuardStatus, isEquityCurveDown, getEquityCurveStatus, getTotalEquity } = require('./state');
  const dailyLoss  = getDailyLoss();
  const dailyLimit = config.dailyLossLimitIDR || 0;
  const dailyHit   = isDailyLossLimitHit(dailyLimit);
  const dailySign  = dailyLoss >= 0 ? '+' : '';
  const dailyClr   = dailyHit ? C.red : C.green;
  const dailyIcon  = dailyHit ? `${C.red}✕${C.reset}` : `${C.green}✓${C.reset}`;
  print(`  ${dailyIcon} ${C.bold}Daily Loss${C.reset}   ${dailyClr}${dailySign}${formatIDR(dailyLoss)}${C.reset} ${C.dim}/ limit ${formatIDR(dailyLimit)}${dailyLimit <= 0 ? ' (disabled)' : ''}${C.reset}`);

  // Stoploss guard
  const sg     = getStoplossGuardStatus(config.stoplossGuardMaxHits ?? 3, config.stoplossGuardWindowHours || 1);
  const sgClr  = sg.active ? C.red : C.green;
  const sgIcon = sg.active ? `${C.red}✕${C.reset}` : `${C.green}✓${C.reset}`;
  print(`  ${sgIcon} ${C.bold}SL Guard${C.reset}     ${sgClr}${sg.hits}/${sg.maxHits}${C.reset} ${C.dim}SL dalam ${sg.windowHours}j terakhir${C.reset}`);

  // Equity curve
  const ecLimit = config.equityCurveDrawdownLimit || 0;
  if (ecLimit > 0) {
    try {
      const { getBalance } = require('./tools/exchange');
      const bal   = await getBalance();
      const peak  = getEquityCurveStatus().peak || 0;
      const eq    = getTotalEquity(bal.idr);
      const dd    = peak > 0 ? ((peak - eq) / peak * 100).toFixed(1) : '0.0';
      const ecHit = isEquityCurveDown(bal.idr, ecLimit);
      const ecClr = ecHit ? C.red : C.green;
      const ecIcon = ecHit ? `${C.red}✕${C.reset}` : `${C.green}✓${C.reset}`;
      print(`  ${ecIcon} ${C.bold}Equity Curve${C.reset} ${ecClr}drawdown ${dd}%${C.reset} ${C.dim}/ limit ${(ecLimit * 100).toFixed(0)}% (peak ${formatIDR(peak)})${C.reset}`);
    } catch { print(`  ${C.yellow}?${C.reset} ${C.bold}Equity Curve${C.reset} ${C.dim}gagal cek saldo${C.reset}`); }
  } else {
    print(`  ${C.dim}⬜ Equity Curve  disabled${C.reset}`);
  }

  // Market Health pause
  try {
    const hpPath = path.join(__dirname, 'data', 'market-health-pauses.json');
    if (fs.existsSync(hpPath)) {
      const hp = JSON.parse(fs.readFileSync(hpPath, 'utf8'));
      if (hp.current) {
        const dur = Math.round((Date.now() - new Date(hp.current.startedAt).getTime()) / 60000);
        const h = Math.floor(dur / 60);
        const m = dur % 60;
        const durStr = h > 0 ? `${h}j ${m}m` : `${m}m`;
        print(`  ${C.red}✕${C.reset} ${C.bold}Market Health${C.reset} ${C.red}pause aktif ${durStr}${C.reset}`);
      } else {
        print(`  ${C.green}✓${C.reset} ${C.bold}Market Health${C.reset} ${C.dim}normal${C.reset}`);
      }
    }
  } catch { /* non-fatal */ }

  print('');
  print(`  ${C.dim}Cooldown config: SL ${config.cooldownAfterSlMinutes}m | TP ${config.cooldownAfterTpMinutes}m${C.reset}`);
  print(`  ${C.dim}Untuk detail: ${C.reset}${C.white}apex cooldown${C.reset}${C.dim} | ${C.reset}${C.white}apex market${C.reset}${C.dim} | ${C.reset}${C.white}apex equity${C.reset}`);
  print('');
}

async function cmdCooldown() {
  printHeader('PAIR COOLDOWN');
  try {
    const statePath = path.join(__dirname, 'data', 'state.json');
    if (!fs.existsSync(statePath)) { print(`${C.dim}Tidak ada data state.${C.reset}`); return; }
    const raw       = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const cooldowns = raw.cooldowns || {};
    const now       = Date.now();

    const active = Object.entries(cooldowns)
      .filter(([, until]) => new Date(until).getTime() > now)
      .sort(([, a], [, b]) => new Date(a).getTime() - new Date(b).getTime());

    if (!active.length) {
      print(`${C.green}✓${C.reset} Tidak ada pair dalam cooldown saat ini.`);
      return;
    }

    print(`  ${C.yellow}${active.length} pair masih dalam cooldown:${C.reset}\n`);
    for (const [pair, until] of active) {
      const remMs  = new Date(until).getTime() - now;
      const remMin = Math.ceil(remMs / 60000);
      const h = Math.floor(remMin / 60);
      const m = remMin % 60;
      const durStr = h > 0 ? `${h}j ${m}m` : `${m}m`;
      const untilStr = new Date(until).toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit' });
      print(`  ${C.white}${pair.padEnd(14)}${C.reset}  ${C.yellow}${durStr} lagi${C.reset}  ${C.dim}s/d ${untilStr} WIB${C.reset}`);
    }
    print('');
  } catch (err) {
    print(`[ERR] Gagal baca cooldown: ${err.message}`);
  }
}

async function cmdBlacklist() {
  printHeader('AUTO-BLACKLIST');
  const config = getConfig();
  const { getAutoBlacklist, getPairStats } = require('./lessons');

  const minTrades = config.autoBlacklistMinTrades ?? 5;
  const maxWr     = config.autoBlacklistMaxWinRate ?? 0.25;

  let blacklisted, allStats;
  try {
    blacklisted = getAutoBlacklist(minTrades, maxWr);
    allStats    = getPairStats();
  } catch (err) {
    print(`[ERR] Gagal baca statistik pair: ${err.message}`);
    return;
  }
  const statsMap = Object.fromEntries((allStats || []).map((s) => [s.pair, s]));

  print(`  ${C.dim}Kriteria: ≥ ${minTrades} trade AND win rate ≤ ${(maxWr * 100).toFixed(0)}%${C.reset}\n`);

  if (!blacklisted.length) {
    print(`${C.green}✓${C.reset} Tidak ada pair yang masuk auto-blacklist saat ini.`);
    print('');
    return;
  }

  print(`  ${C.red}${blacklisted.length} pair di-blacklist otomatis:${C.reset}\n`);
  for (const pair of blacklisted) {
    const s = statsMap[pair];
    if (s) {
      const wrStr = `${(s.winRate * 100).toFixed(0)}%`;
      print(`  ${C.red}✕${C.reset} ${C.white}${pair.padEnd(14)}${C.reset}  ${C.red}WR ${wrStr}${C.reset}  ${C.dim}${s.wins}W/${s.losses}L dari ${s.total} trade${C.reset}`);
    } else {
      print(`  ${C.red}✕${C.reset} ${C.white}${pair}${C.reset}`);
    }
  }
  print('');
  print(`  ${C.dim}Untuk hapus dari blacklist: ${C.reset}${C.white}apex config blacklistPairs <nilai>${C.reset}`);
  print(`  ${C.dim}Auto-blacklist bersifat dinamis (re-evaluasi setiap screener).${C.reset}`);
  print('');
}

// ─── Category management commands ─────────────────────────────────────────────

async function cmdCategory(sub, arg1, arg2) {
  const cat = require('./utils/category');
  const fs = require('fs');
  const path = require('path');
  const { atomicWriteJSON } = require('./utils/atomicWrite');
  const CATEGORIES_PATH = path.join(__dirname, 'data', 'pair-categories.json');

  if (!sub || sub === 'help') {
    printHeader('CATEGORY MANAGEMENT');
    print(`  ${C.cyan}apex category list${C.reset}              ${C.dim}| tampilkan semua pair + kategori${C.reset}`);
    print(`  ${C.cyan}apex category add <pair> <cat>${C.reset}   ${C.dim}| tambah ke manual mapping${C.reset}`);
    print(`  ${C.cyan}apex category remove <pair>${C.reset}      ${C.dim}| hapus dari manual mapping${C.reset}`);
    print(`  ${C.cyan}apex category auto${C.reset}               ${C.dim}| tampilkan auto-classified pairs${C.reset}`);
    print(`  ${C.cyan}apex category discover${C.reset}           ${C.dim}| trigger discovery job sekarang${C.reset}`);
    print(`  ${C.cyan}apex category unmapped${C.reset}           ${C.dim}| tampilkan pair yang masih fallback${C.reset}`);
    print(`  ${C.cyan}apex category digest${C.reset}             ${C.dim}| preview weekly digest${C.reset}`);
    print('');
    print(`  ${C.dim}Kategori valid: large_cap, mid_cap, small_cap, memecoin${C.reset}`);
    return;
  }

  if (sub === 'list') {
    const all = JSON.parse(fs.readFileSync(CATEGORIES_PATH, 'utf8'));
    const pairs = Object.keys(all).filter((k) => !k.startsWith('_'));
    const byCategory = {};
    for (const p of pairs) {
      const c = all[p];
      byCategory[c] = byCategory[c] || [];
      byCategory[c].push(p);
    }
    printHeader(`MANUAL MAPPING (${pairs.length} pairs)`);
    for (const c of ['large_cap', 'mid_cap', 'small_cap', 'memecoin']) {
      const list = byCategory[c] || [];
      print(`\n  ${C.cyan}${c}${C.reset} ${C.dim}(${list.length})${C.reset}`);
      print(`    ${list.join(', ')}`);
    }
    return;
  }

  if (sub === 'auto') {
    const list = cat.listAutoCategorizedPairs();
    if (list.length === 0) {
      print(`${C.dim}Belum ada pair di pair-categories-auto.json. Jalankan: apex category discover${C.reset}`);
      return;
    }
    const AUTO_PATH = path.join(__dirname, 'data', 'pair-categories-auto.json');
    const data = JSON.parse(fs.readFileSync(AUTO_PATH, 'utf8'));
    printHeader(`AUTO-CLASSIFIED (${list.length} pairs)`);
    for (const pair of list.sort()) {
      const e = data[pair];
      const confColor = e.confidence === 'high' ? C.green : e.confidence === 'medium' ? C.yellow : C.red;
      print(`  ${pair.padEnd(20)} ${C.cyan}${e.category.padEnd(11)}${C.reset} ${confColor}[${e.confidence}]${C.reset} ${C.dim}${e.lastClassifiedAt?.slice(0, 10) || ''}${C.reset}`);
    }
    return;
  }

  if (sub === 'add') {
    if (!arg1 || !arg2) { print(`[ERR] Usage: apex category add <pair> <category>`); return; }
    const pair = arg1.toUpperCase();
    if (!pair.includes('/')) { print(`[ERR] Pair harus format X/Y (misal BTC/IDR)`); return; }
    if (!cat.VALID_CATEGORIES.includes(arg2)) {
      print(`[ERR] Kategori invalid. Valid: ${cat.VALID_CATEGORIES.join(', ')}`);
      return;
    }
    const all = JSON.parse(fs.readFileSync(CATEGORIES_PATH, 'utf8'));
    all[pair] = arg2;
    atomicWriteJSON(CATEGORIES_PATH, all);
    cat._invalidateCache();
    print(`${C.green}✓${C.reset} ${pair} → ${arg2}`);
    return;
  }

  if (sub === 'remove') {
    if (!arg1) { print(`[ERR] Usage: apex category remove <pair>`); return; }
    const pair = arg1.toUpperCase();
    const all = JSON.parse(fs.readFileSync(CATEGORIES_PATH, 'utf8'));
    if (!all[pair]) { print(`${C.yellow}!${C.reset} ${pair} tidak ada di manual mapping`); return; }
    delete all[pair];
    atomicWriteJSON(CATEGORIES_PATH, all);
    cat._invalidateCache();
    print(`${C.green}✓${C.reset} ${pair} dihapus`);
    return;
  }

  if (sub === 'discover') {
    print(`${C.dim}Menjalankan discovery job...${C.reset}`);
    const { discoverAndClassify } = require('./bot/categoryDiscovery');
    const result = await discoverAndClassify();
    print(`${C.green}✓${C.reset} Selesai: ${result.classified} classified, ${result.errors} errors, ${result.noSignal || 0} no signal`);
    return;
  }

  if (sub === 'unmapped') {
    const data = cat.listUnmappedPairs();
    const pairs = Object.keys(data);
    if (pairs.length === 0) {
      print(`${C.green}✓${C.reset} Tidak ada pair unmapped`);
      return;
    }
    printHeader(`UNMAPPED PAIRS (${pairs.length})`);
    for (const p of pairs) {
      const e = data[p];
      print(`  ${p.padEnd(20)} ${C.cyan}${e.assignedCategory}${C.reset} ${C.dim}(${e.source}, first: ${e.firstSeenAt?.slice(0, 10)})${C.reset}`);
    }
    return;
  }

  if (sub === 'digest') {
    const { buildWeeklyDigest } = require('./bot/categoryDiscovery');
    const msg = buildWeeklyDigest();
    if (!msg) {
      print(`${C.dim}Belum ada data untuk digest${C.reset}`);
      return;
    }
    print(msg);
    return;
  }

  print(`[ERR] Subcommand tidak dikenal: ${sub}\nJalankan: apex category help`);
}

// ─── Equity Curve management ──────────────────────────────────────────────────

async function cmdEquity(sub) {
  const state = require('./state');
  const config = getConfig();
  const fs = require('fs');
  const path = require('path');
  const { atomicWriteJSON } = require('./utils/atomicWrite');
  const STATE_PATH = path.join(__dirname, 'data', 'state.json');

  if (!sub || sub === 'status') {
    const peak = state.getEquityCurveStatus().peak || 0;
    const limit = config.equityCurveDrawdownLimit || 0;
    const triggerAt = peak * (1 - limit);

    let currentEquity = null;
    try {
      const { getBalance } = require('./tools/exchange');
      const bal = await getBalance();
      currentEquity = state.getTotalEquity(bal.idr);
    } catch { /* skip */ }

    printHeader('EQUITY CURVE PROTECTION');
    print(`  Peak tersimpan       ${C.white}${formatIDR(peak)}${C.reset}`);
    print(`  Drawdown limit       ${C.dim}${(limit * 100).toFixed(0)}%${C.reset}`);
    print(`  Trigger di equity ≤  ${C.yellow}${formatIDR(triggerAt)}${C.reset}`);
    if (currentEquity != null) {
      const drawdown = peak > 0 ? ((peak - currentEquity) / peak * 100) : 0;
      const ddColor = drawdown >= limit * 100 ? C.red : drawdown >= 10 ? C.yellow : C.green;
      print(`  Equity sekarang      ${C.white}${formatIDR(currentEquity)}${C.reset}`);
      print(`  Drawdown sekarang    ${ddColor}${drawdown.toFixed(2)}%${C.reset}`);
      if (drawdown >= limit * 100) {
        print('');
        print(`  ${C.red}⚠ Protection AKTIF | entry baru diblokir.${C.reset}`);
        print(`  ${C.dim}Reset peak: apex equity reset${C.reset}`);
        print(`  ${C.dim}Atau tunggu equity recover di atas trigger.${C.reset}`);
      } else {
        print(`  ${C.green}✓ Protection OK${C.reset}`);
      }
    }
    return;
  }

  if (sub === 'reset') {
    let newPeak = 0;
    try {
      const { getBalance } = require('./tools/exchange');
      const bal = await getBalance();
      newPeak = state.getTotalEquity(bal.idr);
    } catch (err) {
      print(`[ERR] Gagal ambil saldo: ${err.message}`);
      return;
    }
    const raw = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    const oldPeak = raw.equityPeak || 0;
    raw.equityPeak = newPeak;
    atomicWriteJSON(STATE_PATH, raw);
    print(`${C.green}✓${C.reset} Equity peak di-reset:`);
    print(`  ${C.dim}Lama:${C.reset} ${formatIDR(oldPeak)}`);
    print(`  ${C.dim}Baru:${C.reset} ${formatIDR(newPeak)} ${C.dim}(= equity sekarang)${C.reset}`);
    print('');
    print(`${C.dim}Bot bisa entry baru di siklus berikutnya.${C.reset}`);
    return;
  }

  if (sub === 'help') {
    printHeader('EQUITY MANAGEMENT');
    print(`  ${C.cyan}apex equity${C.reset}            ${C.dim}| tampilkan status protection${C.reset}`);
    print(`  ${C.cyan}apex equity status${C.reset}     ${C.dim}| sama dengan di atas${C.reset}`);
    print(`  ${C.cyan}apex equity reset${C.reset}      ${C.dim}| reset peak ke equity sekarang (recover dari trigger)${C.reset}`);
    return;
  }

  print(`[ERR] Subcommand tidak dikenal: ${sub}\nJalankan: apex equity help`);
}

// ─── Market Health command ────────────────────────────────────────────────────

async function cmdMarket() {
  printHeader('MARKET HEALTH');
  print(`${C.dim}Mengambil data...${C.reset}`);

  try {
    const { getMarketHealth } = require('./tools/marketHealth');
    const h = await getMarketHealth();

    // Score + action
    const actionColor = h.action === 'normal' ? C.green : h.action === 'cautious' ? C.yellow : C.red;
    const icons = { normal: '✓', cautious: '⚠', pause: '✕' };
    print('');
    print(`  ${actionColor}${icons[h.action] || '?'} ${h.action.toUpperCase()}${C.reset}  ${C.bold}${h.score}/100${C.reset}`);
    print(`  ${C.dim}${h.reason}${C.reset}`);

    // Components
    print('');
    print(`  ${C.bold}Komponen:${C.reset}`);
    const c = h.components;
    print(`    Breadth     ${C.white}${c.breadth?.pct}%${C.reset} ${C.dim}(${c.breadth?.bull}/${c.breadth?.total} pair bullish, score ${c.breadth?.score}/25)${C.reset}`);
    if (c.btcTrend?.aboveMa50 != null) {
      const arrow = c.btcTrend.aboveMa50 ? '▲' : '▼';
      print(`    BTC/MA${c.btcTrend.period || 50}    ${C.white}${arrow} ${c.btcTrend.deviationPct}%${C.reset} ${C.dim}(score ${c.btcTrend?.score}/25)${C.reset}`);
    }
    if (c.fearGreed?.value != null) {
      print(`    F&G         ${C.white}${c.fearGreed.value} ${c.fearGreed.signal || ''}${C.reset} ${C.dim}(score ${c.fearGreed?.score}/25)${C.reset}`);
    }
    print(`    Bot WR      ${C.white}${Math.round((c.botPerform?.score || 0) / 25 * 100)}%${C.reset} ${C.dim}(${c.botPerform?.recentTrades} recent trade, score ${c.botPerform?.score}/25)${C.reset}`);

    // Recovery message per action
    if (h.action === 'pause' && h.currentPause) {
      print('');
      print(`  ${C.red}⏱  Pause AKTIF:${C.reset} sudah ${C.bold}${h.currentPause.elapsedStr}${C.reset} sejak ${C.dim}${h.currentPause.startedAt.slice(0,16).replace('T',' ')}${C.reset}`);
      print(`  ${C.dim}Butuh +${h.pointsToCautious} point untuk unpause (score ≥ 40) | recheck setiap ${h.recheckIntervalMinutes}m${C.reset}`);
    } else if (h.action === 'cautious' && h.pointsToNormal > 0) {
      print('');
      print(`  ${C.yellow}⚠  Cautious mode:${C.reset} butuh ${C.bold}+${h.pointsToNormal} point${C.reset} untuk Normal ${C.dim}(score ≥ 65, saat ini ${h.score}) | recheck setiap ${h.recheckIntervalMinutes}m${C.reset}`);
    }

    // Recovery hints
    if (h.recoveryHints && h.recoveryHints.length) {
      print('');
      print(`  ${C.bold}${C.dim}Komponen prioritas naik:${C.reset}`);
      for (const r of h.recoveryHints) {
        print(`    ${C.dim}• ${r}${C.reset}`);
      }
    }

    // Pause history
    if (h.recentPauses && h.recentPauses.length) {
      print('');
      print(`  ${C.bold}📋 Pause history (${h.recentPauses.length} terakhir):${C.reset}`);
      for (const p of h.recentPauses) {
        const start = p.startedAt.slice(5, 16).replace('T', ' ');
        const end   = p.endedAt.slice(5, 16).replace('T', ' ');
        print(`    ${C.dim}${start} → ${end}${C.reset}  ${C.white}${p.durationStr}${C.reset}  ${C.dim}(min ${p.minScore}, max ${p.maxScore})${C.reset}`);
      }
    }
    print('');
  } catch (err) {
    print(`[ERR] Gagal ambil market health: ${err.message}`);
  }
}

main().catch((err) => {
  process.stdout.write(`\n[ERR] Fatal error: ${err.message}\n`);
  process.exit(1);
});
