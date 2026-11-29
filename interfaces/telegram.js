const fs   = require('fs');
const path = require('path');
const { Telegraf } = require('telegraf');
const { telegramConfig, isDryRun, getConfig, loadUserConfig, updateConfig, getActiveProfile, VALID_PROFILES } = require('../config');
const { runAgent } = require('../agent');
const {
  getPositions,
  getDailyLoss, isDailyLossLimitHit,
  getStoplossGuardStatus,
  isEquityCurveDown, getEquityCurveStatus, getTotalEquity,
} = require('../state');
const { getStats, addLesson } = require('../lessons');
const { getBalance } = require('../tools/exchange');
const { executeTool } = require('../tools/executor');
const { formatIDR, formatPercent } = require('../utils/number');
const { idrCaption } = require('../utils/virtualBalance');
const logger = require('../utils/logger');

// BUG-T1 FIX: escape karakter Markdown v1 pada nilai dinamis (pair, strategy, dsb.)
// agar underscore dalam nama strategi (RULE_ENGINE) tidak memicu italic secara tidak sengaja.
function escMd(s) { return String(s || '').replace(/([_*`[])/g, '\\$1'); }

// ── /setcfg: key yang boleh diubah via Telegram (exclude key kompleks & kredensial) ──
const SETCFG_SAFE_KEYS = new Set([
  'maxPositions', 'maxDeploymentIDR', 'minBalanceReserve',
  'stopLoss', 'takeProfit', 'trailingTpTrigger', 'trailingTpRetracement',
  'maxHoldDurationHours', 'breakevenTrigger',
  'stoplossGuardMaxHits', 'stoplossGuardWindowHours',
  'minEntryScore', 'minVolume24hIDR', 'dailyLossLimitIDR', 'equityCurveDrawdownLimit',
  'screenerIntervalMinutes', 'managerIntervalMinutes',
  'activeProfile',
  'maxPortfolioExposurePct',
]);

function parseConfigValue(str) {
  if (str === 'true')  return true;
  if (str === 'false') return false;
  const n = Number(str);
  if (!isNaN(n) && str.trim() !== '') return n;
  return str;
}

let bot = null;
let _sharedAppState = null;

function setSharedAppState(state) {
  _sharedAppState = state;
}

async function initTelegram() {
  if (!telegramConfig.token || !telegramConfig.chatId) {
    throw new Error('TELEGRAM_BOT_TOKEN atau TELEGRAM_CHAT_ID tidak dikonfigurasi');
  }

  // Stop previous bot before reinitializing
  if (bot) {
    try { bot.stop('REINIT'); } catch { /* ignore */ }
    bot = null;
  }

  bot = new Telegraf(telegramConfig.token);

  bot.on('text', async (ctx) => {
    const chatId = String(ctx.chat.id);

    // Security: hanya terima dari chat ID yang terdaftar
    if (chatId !== String(telegramConfig.chatId)) {
      logger.warn(`[telegram] Pesan ditolak dari chat ID: ${chatId}`);
      return;
    }

    const text = (ctx.message.text || '').trim();
    logger.info(`[telegram] Pesan diterima: ${text}`);

    await handleCommand(chatId, text).catch((err) => {
      logger.error(`[telegram] Unhandled error di handleCommand: ${err.message}`);
    });
  });

  bot.catch((err) => {
    logger.error(`[telegram] Bot error: ${err.message}`);
  });

  // Launch polling (non-blocking)
  // dropPendingUpdates: skip pesan lama yang menumpuk saat bot mati/restart
  bot.launch({ dropPendingUpdates: true }).catch((err) => {
    logger.error(`[telegram] Launch gagal: ${err.message}`);
  });

  // Graceful shutdown hooks untuk telegraf
  process.once('SIGINT',  () => { try { bot.stop('SIGINT');  } catch {} });
  process.once('SIGTERM', () => { try { bot.stop('SIGTERM'); } catch {} });

  // Kirim notifikasi startup
  await notify(`🤖 APEX Bot aktif${isDryRun ? ' [DRY-RUN]' : ''}`);

  return { notify };
}

async function handleCommand(chatId, text) {
  // BUG-FIX | truncate msg ke 4000 char (Telegram API limit 4096, safe margin)
  const send = (msg) => {
    let m = String(msg || '');
    if (m.length > 4000) m = m.slice(0, 4000) + '\n\n... (truncated)';
    return bot.telegram.sendMessage(chatId, m, { parse_mode: 'Markdown' });
  };
  // BUG-FIX | normalize case kalau ada slash command, mobile keyboard sering auto-capitalize.
  // Cek apakah message dimulai dengan /, kalau ya lowercase part pertama.
  // Args setelah space tetap original case (untuk pair seperti BTC/IDR).
  if (typeof text === 'string' && text.startsWith('/')) {
    const spaceIdx = text.indexOf(' ');
    if (spaceIdx > 0) {
      text = text.slice(0, spaceIdx).toLowerCase() + text.slice(spaceIdx);
    } else {
      text = text.toLowerCase();
    }
  }

  try {
    if (text === '/start' || text === '/help') {
      return send([
        '*APEX Trading Bot*',
        '',
        '*Informasi:*',
        '`/status` | Posisi aktif + day stats + pause',
        '`/balance` | Saldo IDR & koin',
        '`/stats` | Win rate, P&L total',
        '`/today` | Summary P&L hari ini',
        '`/history` | 10 trade terakhir',
        '`/decisions` | Screener decisions terbaru + veto rate 14 hari',
        '`/market` | Market health score',
        '`/circuit` | Status circuit breaker',
        '`/cooldown` | Pair yang masih cooldown',
        '`/config` | Setting aktif + profil',
        '`/log [N]` | N baris log terakhir (default 20)',
        '`/lessons [N]` | N pelajaran tersimpan (default 5)',
        '',
        '*Kontrol Bot:*',
        '`/pause` | Pause screener',
        '`/resume` | Lanjutkan bot',
        '`/screen` | Screener manual',
        '`/manage` | Manager manual',
        '`/squeeze` | BB Squeeze scan manual',
        '`/stop PAIR` | Jual satu posisi',
        '`/stopall` | Jual semua posisi (emergency)',
        '`/profile NAMA` | Ganti profil: balanced stabil agresif dryrun',
        '`/setcfg KEY NILAI` | Ubah config (SL, TP, maxPositions, dll.)',
        '`/lesson add TEKS` | Tambah pelajaran manual',
        '`/clearpending` | List MANUAL\\_REVIEW intents',
        '`/clearpending <id>` | Resolve satu intent (resume bot jika sudah clear)',
        '',
        '_Ketik pesan bebas untuk tanya ke AI._',
      ].join('\n'));
    }

    if (text === '/status') {
      const positions = getPositions().filter((p) => p.status === 'active');

      // Day stats | pindah dari spam SELL/Startup ke sini (on-demand).
      let dayStatsBlock = '';
      try {
        const { formatTodayStatsLine } = require('../utils/dayStats');
        const { getTradeHistory } = require('../lessons');
        const s = formatTodayStatsLine(getTradeHistory(200));
        if (s) dayStatsBlock = s.replace(/^\n/, '');
      } catch { /* non-fatal */ }

      // Market Health pause info (on-demand)
      let pauseBlock = '';
      try {
        const fs = require('fs');
        const path = require('path');
        const PATH = path.join(__dirname, '..', 'data', 'market-health-pauses.json');
        if (fs.existsSync(PATH)) {
          const log = JSON.parse(fs.readFileSync(PATH, 'utf8'));
          if (log.current) {
            const elapsed = Date.now() - new Date(log.current.startedAt).getTime();
            const totalMin = Math.floor(elapsed / 60000);
            const h = Math.floor(totalMin / 60);
            const m = totalMin % 60;
            const dur = h === 0 ? `${m}m` : `${h}j ${m}m`;
            pauseBlock = `🛑 Market Health PAUSE aktif | sudah ${dur} berjalan`;
          } else if ((log.history || []).length) {
            const last = log.history[0];
            pauseBlock = `📊 Pause terakhir: ${last.durationStr} (selesai ${last.endedAt.slice(5, 16).replace('T', ' ')})`;
          }
        }
      } catch { /* non-fatal */ }

      // Kategori | surface di tiap posisi
      let getCategory = () => null;
      try { getCategory = require('../utils/category').getCategory; } catch {}

      if (!positions.length) {
        const parts = ['Tidak ada posisi aktif saat ini.'];
        if (pauseBlock)    { parts.push(''); parts.push(pauseBlock); }
        if (dayStatsBlock) { parts.push(''); parts.push(dayStatsBlock); }
        return send(parts.join('\n'));
      }

      const lines = positions.map((p) => {
        const pnlSign = p.pnlPercent >= 0 ? '+' : '';
        const cat = getCategory(p.pair);
        const catTag = cat ? ` · 🏷 ${cat}` : '';
        // BUG-T1 FIX: escMd() hindari underscore dalam strategy (RULE_ENGINE) memicu italic
        return `*${escMd(p.pair)}* [${escMd(p.strategy)}]${catTag}\nEntry: ${formatIDR(p.entryPrice)} | P&L: ${pnlSign}${formatPercent(p.pnlPercent)}\nSL: ${formatPercent(p.stopLoss)} | TP: ${formatPercent(p.takeProfit)}`;
      });

      const parts = [lines.join('\n\n')];
      if (pauseBlock)    { parts.push(''); parts.push(pauseBlock); }
      if (dayStatsBlock) { parts.push(''); parts.push(dayStatsBlock); }
      return send(parts.join('\n'));
    }

    if (text === '/balance') {
      send('⏳ Mengambil saldo...');
      const bal = await getBalance();
      // BUG-T3 FIX: format jumlah koin dengan presisi wajar, bukan raw float
      const coinLines = Object.entries(bal.coins || {})
        .filter(([, v]) => v.available > 0)
        .map(([k, v]) => {
          const amt = typeof v.available === 'number'
            ? v.available >= 1 ? v.available.toFixed(4) : v.available.toPrecision(6)
            : v.available;
          return `  ${k}: ${amt}`;
        });
      const idrLine = `${idrCaption(bal)}: *${formatIDR(bal.idr)}*`;
      return send([idrLine, ...coinLines].join('\n'));
    }

    if (text === '/stats') {
      const stats = getStats();
      return send([
        '*Statistik Trading APEX*',
        `Total trades: ${stats.total}`,
        `Wins: ${stats.wins} | Losses: ${stats.losses}`,
        `Win rate: *${stats.winRate || 'N/A'}*`,
        `Total P&L: *${formatIDR(stats.totalPnlIDR || 0)}*`,
        `Avg P&L: ${stats.avgPnlPercent || 'N/A'}`,
        `Lessons tersimpan: ${stats.lessonCount}`,
      ].join('\n'));
    }

    if (text === '/market') {
      send('⏳ Mengambil Market Health...');
      try {
        const { getMarketHealth } = require('../tools/marketHealth');
        const h = await getMarketHealth();
        const icons = { normal: '✓', cautious: '⚠', pause: '🛑' };
        const c = h.components || {};
        const btcArrow  = c.btcTrend?.aboveMa50 ? '▲' : '▼';
        const btcDev    = c.btcTrend?.deviationPct != null ? ` (${c.btcTrend.deviationPct > 0 ? '+' : ''}${c.btcTrend.deviationPct}%)` : '';
        const fgVal     = c.fearGreed?.value != null ? `${c.fearGreed.value} ${escMd(c.fearGreed.signal || '')}` : '?';
        const botWR     = Math.round((c.botPerform?.score || 0) / 25 * 100);
        const lines = [
          `${icons[h.action] || ''} *Market Health: ${h.action.toUpperCase()}* (${h.score}/100)`,
          `_${escMd(h.reason)}_`,
          '',
          '*Komponen (masing\\-masing /25):*',
          `  Breadth: *${c.breadth?.score ?? '?'}* — ${c.breadth?.pct ?? '?'}% pair bullish`,
          `  BTC/MA50: *${c.btcTrend?.score ?? '?'}* — ${btcArrow}MA50${btcDev}`,
          `  Fear&Greed: *${c.fearGreed?.score ?? '?'}* — index ${fgVal}`,
          `  Bot WR: *${c.botPerform?.score ?? '?'}* — ${botWR}% (${c.botPerform?.recentTrades ?? 0} trade)`,
        ];
        if (h.action === 'pause' && h.pointsToCautious > 0) {
          lines.push('');
          if (h.currentPause) {
            lines.push(`🛑 *Pause aktif:* sudah *${h.currentPause.elapsedStr}* sejak ${h.currentPause.startedAt.slice(0, 16).replace('T', ' ')}`);
          }
          lines.push(`Butuh *+${h.pointsToCautious} point* untuk unpause (score ≥ 40).`);
        } else if (h.action === 'cautious' && h.pointsToNormal > 0) {
          lines.push('');
          lines.push(`⚠ Butuh *+${h.pointsToNormal} point* untuk Normal (score ≥ 65, saat ini ${h.score}).`);
          lines.push(`_Bot tetap entry tapi lebih selektif. Recheck setiap ${h.recheckIntervalMinutes || 15} menit._`);
        }
        if (h.recoveryHints && h.recoveryHints.length) {
          lines.push('');
          lines.push('*Komponen prioritas naik:*');
          for (const r of h.recoveryHints) lines.push(`  • ${escMd(r)}`);
        }
        if (h.recentPauses && h.recentPauses.length) {
          lines.push('');
          lines.push(`📋 *${h.recentPauses.length} pause terakhir:*`);
          for (const p of h.recentPauses.slice(0, 5)) {
            const start = p.startedAt.slice(5, 16).replace('T', ' ');
            const end   = p.endedAt.slice(5, 16).replace('T', ' ');
            lines.push(`  ${start} → ${end} | *${p.durationStr}*`);
          }
        }
        return send(lines.join('\n'));
      } catch (err) {
        return send(`❌ Gagal ambil market health: ${err.message}`);
      }
    }

    if (text === '/pause') {
      // Pakai appState dari entry point yang aktif (index.js atau server.js)
      // require('../index') bekerja di kedua mode karena Node.js module cache
      // memberi object yang sama jika sudah di-require sebelumnya.
      // Jika server.js yang jalan, server.js sudah require index tidak langsung
      // tapi appState di-share via setSharedAppState saat initTelegram.
      if (_sharedAppState) _sharedAppState.paused = true;
      return send('⏸ Bot di-pause. Ketik /resume untuk melanjutkan.');
    }

    if (text === '/resume') {
      if (_sharedAppState) _sharedAppState.paused = false;
      return send('▶️ Bot dilanjutkan.');
    }

    if (text === '/screen') {
      if (_sharedAppState?.isRunning) return send('⚠️ Screener sedang berjalan | coba lagi sebentar.');
      send('🔍 Menjalankan screener...');
      _sharedAppState && (_sharedAppState.isRunning = true);
      try {
        const result = await runAgent('SCREENER');
        // Sync subscriptions agar posisi baru langsung terpantau exit poller
        _sharedAppState?.syncPriceSubscriptions?.();
        return send(result || 'Screener selesai.');
      } finally {
        _sharedAppState && (_sharedAppState.isRunning = false);
      }
    }

    if (text === '/manage') {
      if (_sharedAppState?.managerBusy) return send('⚠️ Manager sedang berjalan | coba lagi sebentar.');
      send('📊 Menjalankan manager...');
      _sharedAppState && (_sharedAppState.managerBusy = true);
      try {
        const result = await runAgent('MANAGER');
        return send(result || 'Manager selesai.');
      } finally {
        _sharedAppState && (_sharedAppState.managerBusy = false);
      }
    }

    // /stop PAIR | paksa jual posisi tertentu
    if (text.startsWith('/stop')) {
      const pair = text.replace('/stop', '').trim().toUpperCase();
      if (!pair) {
        const active = getPositions().filter((p) => p.status === 'active');
        if (!active.length) return send('Tidak ada posisi aktif.');
        return send('Gunakan: `/stop BTC/IDR`\n\nPosisi aktif:\n' + active.map((p) => `• ${p.pair}`).join('\n'));
      }
      // Normalisasi: BTCIDR → BTC/IDR, BTC/IDR → BTC/IDR, BTC → invalid
      let normalPair = pair;
      if (!pair.includes('/')) {
        if (pair.endsWith('IDR'))  normalPair = pair.slice(0, -3) + '/IDR';
        else if (pair.endsWith('USDT')) normalPair = pair.slice(0, -4) + '/USDT';
        else return send(`Format pair tidak valid. Gunakan: \`/stop BTC/IDR\` atau \`/stop BTCIDR\``);
      }
      const pos = getPositions().find((p) => p.status === 'active' && p.pair === normalPair);
      if (!pos) return send(`Tidak ada posisi aktif untuk *${normalPair}*`);
      send(`⏳ Menjual *${normalPair}*...`);
      const result = await executeTool('place_sell_order', { pair: normalPair, reason: 'MANUAL_STOP', attribution: { source: 'manual_telegram', fallback: false, confirmAgeMs: null } }, 'TELEGRAM');
      // Kirim hasil apapun ke user | termasuk kalau DITOLAK
      return send(result);
    }

    // /history | 10 trade terakhir
    if (text === '/history') {
      const { getTradeHistory } = require('../lessons');
      const history = (getTradeHistory?.() || []).slice(0, 10);
      if (!history.length) return send('Belum ada riwayat trade.');
      const reasonLabel = {
        STOP_LOSS   : 'SL',
        TAKE_PROFIT : 'TP',
        TRAILING_TP : 'Trailing',
        ROI_TABLE   : 'ROI',
        MAX_HOLD    : 'MaxHold',
        PARTIAL_TP  : 'Partial',
        MANUAL_STOP : 'Manual',
      };
      const lines = history.map((t) => {
        const pnlSign  = (t.pnlPercent || 0) >= 0 ? '🟢 +' : '🔴 ';
        const reason   = reasonLabel[t.exitReason] || t.exitReason || '?';
        const pnlIdr   = t.pnlIDR != null ? ` (${t.pnlIDR >= 0 ? '+' : ''}${formatIDR(t.pnlIDR)})` : '';
        const date     = t.closedAt ? new Date(t.closedAt).toLocaleDateString('id-ID', { day:'2-digit', month:'short' }) : '';
        return `${pnlSign}${formatPercent(t.pnlPercent || 0)}${pnlIdr} *${t.pair}* [${reason}] ${date}`;
      });
      return send('*10 Trade Terakhir:*\n' + lines.join('\n'));
    }

    // /decisions | screener decisions terbaru + veto rate 14 hari
    if (text === '/decisions') {
      try {
        const { getRecentScreenerDecisions, getScreenerDecisionStats } = require('../utils/db');
        const stats = getScreenerDecisionStats(14);
        const rows  = getRecentScreenerDecisions(8);

        const lines = ['*Screener Decisions*', ''];

        if (stats.length === 0) {
          lines.push('_Belum ada data. Muncul setelah siklus screener pertama._');
        } else {
          const total = stats.reduce((s, r) => s + r.n, 0);
          const statParts = stats.map((r) => {
            const pct  = Math.round(r.n / total * 100);
            const icon = r.verdict === 'approve' ? '✅' : r.verdict === 'veto' ? '❌' : '⚠️';
            return `${icon} ${r.verdict} ${r.n} (${pct}%)`;
          });
          lines.push(`14 hari: ${statParts.join(' | ')}`);
          lines.push('');

          if (rows.length === 0) {
            lines.push('_Tidak ada keputusan dalam 8 siklus terakhir._');
          } else {
            for (const r of rows) {
              const icon = r.verdict === 'approve' ? '✅' : r.verdict === 'veto' ? '❌' : '⚠️';
              const dt   = new Date(r.timestamp).toLocaleString('id-ID', {
                timeZone: 'Asia/Jakarta', month: '2-digit', day: '2-digit',
                hour: '2-digit', minute: '2-digit',
              });
              const pair  = r.candidate_pair ? escMd(r.candidate_pair) : '—';
              const score = r.candidate_score != null ? ` score=${r.candidate_score}` : '';
              lines.push(`${icon} \`${dt}\` *${pair}*${score}`);
            }
          }
        }

        return send(lines.join('\n'));
      } catch (err) {
        return send(`❌ Gagal ambil screener decisions: ${err.message}`);
      }
    }

    // /stopall | jual semua posisi aktif (emergency)
    if (text === '/stopall') {
      const active = getPositions().filter((p) => p.status === 'active');
      if (!active.length) return send('Tidak ada posisi aktif.');
      send(`⚠️ Menjual *${active.length}* posisi...`);
      const results = [];
      for (const pos of active) {
        const r = await executeTool('place_sell_order', { pair: pos.pair, reason: 'MANUAL_STOP', attribution: { source: 'manual_telegram', fallback: false, confirmAgeMs: null } }, 'TELEGRAM');
        const ok = typeof r !== 'string' || !r.startsWith('DITOLAK:');
        results.push(`${ok ? '✅' : '❌'} *${pos.pair}*: ${ok ? 'terjual' : r.replace('DITOLAK: ', '')}`);
      }
      return send(results.join('\n'));
    }

    // /circuit | status semua circuit breaker
    if (text === '/circuit') {
      const config = getConfig();
      const lines = ['*Circuit Breaker Status*', ''];

      // Daily loss
      const dailyLoss  = getDailyLoss();
      const dailyLimit = config.dailyLossLimitIDR || 0;
      const dailyHit   = isDailyLossLimitHit(dailyLimit);
      const dailySign  = dailyLoss >= 0 ? '+' : '';
      lines.push(`${dailyHit ? '🚨' : '✅'} *Daily Loss:* ${dailySign}${formatIDR(dailyLoss)} / limit ${formatIDR(dailyLimit)}${dailyLimit <= 0 ? ' (disabled)' : ''}`);

      // Stoploss guard
      const sg = getStoplossGuardStatus(config.stoplossGuardMaxHits ?? 3, config.stoplossGuardWindowHours || 1);
      lines.push(`${sg.active ? '🚨' : '✅'} *SL Guard:* ${sg.hits}/${sg.maxHits} SL dalam ${sg.windowHours}j terakhir`);

      // Equity curve
      const ecLimit = config.equityCurveDrawdownLimit || 0;
      if (ecLimit > 0) {
        try {
          const bal   = await getBalance();
          const peak  = getEquityCurveStatus().peak;
          const eq    = getTotalEquity(bal.idr);
          const dd    = peak > 0 ? ((peak - eq) / peak * 100).toFixed(1) : '0.0';
          const ecHit = isEquityCurveDown(bal.idr, ecLimit);
          lines.push(`${ecHit ? '🚨' : '✅'} *Equity Curve:* drawdown ${dd}% / limit ${(ecLimit * 100).toFixed(0)}% (peak ${formatIDR(peak)})`);
        } catch { lines.push(`⚠️ *Equity Curve:* gagal cek saldo`); }
      } else {
        lines.push(`⬜ *Equity Curve:* disabled`);
      }

      // Market pause
      try {
        const hpPath = path.join(__dirname, '..', 'data', 'market-health-pauses.json');
        if (fs.existsSync(hpPath)) {
          const hp = JSON.parse(fs.readFileSync(hpPath, 'utf8'));
          if (hp.current) {
            const dur = Math.round((Date.now() - new Date(hp.current.startedAt).getTime()) / 60000);
            lines.push(`🚨 *Market Health:* pause aktif ${dur} menit`);
          } else {
            lines.push(`✅ *Market Health:* normal`);
          }
        }
      } catch { /* non-fatal */ }

      // Bot pause
      const botPaused = _sharedAppState?.paused;
      lines.push(`${botPaused ? '⏸' : '✅'} *Bot Pause:* ${botPaused ? 'aktif (manual)' : 'tidak aktif'}`);

      // Manual review intents
      try {
        const { getManualReviewIntents } = require('../utils/db');
        const reviewIntents = getManualReviewIntents();
        if (reviewIntents.length > 0) {
          lines.push(`⚠️ *MANUAL\\_REVIEW:* ${reviewIntents.length} intent menunggu — ketik /clearpending untuk lihat detail`);
        }
      } catch { /* non-fatal */ }

      return send(lines.join('\n'));
    }

    // /cooldown | pair yang masih dalam cooldown
    if (text === '/cooldown') {
      try {
        const statePath = path.join(__dirname, '..', 'data', 'state.json');
        const raw       = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        const cooldowns = raw.cooldowns || {};
        const now       = Date.now();
        const active    = Object.entries(cooldowns)
          .filter(([, until]) => new Date(until).getTime() > now)
          .map(([pair, until]) => {
            const remMin = Math.ceil((new Date(until).getTime() - now) / 60000);
            const h = Math.floor(remMin / 60);
            const m = remMin % 60;
            return `• *${pair}*: ${h > 0 ? `${h}j ` : ''}${m}m lagi`;
          });
        if (!active.length) return send('Tidak ada pair dalam cooldown saat ini.');
        return send(`*Cooldown Aktif (${active.length} pair):*\n${active.join('\n')}`);
      } catch (err) {
        return send(`❌ Gagal baca cooldown: ${err.message}`);
      }
    }

    // /config | tampilkan setting aktif yang penting
    if (text === '/config') {
      const cfg     = getConfig();
      const profile = getActiveProfile();
      const ladder  = Array.isArray(cfg.tpLadder) && cfg.tpLadder.length
        ? cfg.tpLadder.map((t, i) => `  T${i + 1}: +${(t.roi * 100).toFixed(0)}% → jual ${(t.fraction * 100).toFixed(0)}%`).join('\n')
        : '  disabled';
      const lines = [
        `*Config Aktif* | Profil: \`${profile}\`${isDryRun ? ' | DRY-RUN' : ''}`,
        '',
        `*Risk:* max ${cfg.maxPositions} posisi | modal maks ${formatIDR(cfg.maxDeploymentIDR)}`,
        `*SL/TP:* ${formatPercent(cfg.stopLoss)} / ${formatPercent(cfg.takeProfit)}`,
        `*Breakeven:* trigger ${formatPercent(cfg.breakevenTrigger)}`,
        `*Trailing TP:* trigger ${formatPercent(cfg.trailingTpTrigger)} | mundur ${formatPercent(cfg.trailingTpRetracement)}`,
        `*Max Hold:* ${cfg.maxHoldDurationHours}j`,
        `*TP Ladder:*\n${ladder}`,
        '',
        `*Circuit Breaker:* daily loss ${formatIDR(cfg.dailyLossLimitIDR)} | SL guard ${cfg.stoplossGuardMaxHits}× per ${cfg.stoplossGuardWindowHours}j`,
        `*Cooldown:* SL ${cfg.cooldownAfterSlMinutes}m | TP ${cfg.cooldownAfterTpMinutes}m`,
        `*Screener:* setiap ${cfg.screenerIntervalMinutes}m | min score ${cfg.minEntryScore} | vol min ${formatIDR(cfg.minVolume24hIDR)}`,
        `*Exit mode:* ${cfg.exitStrategyMode}`,
      ];
      const muts = loadUserConfig()._mutations || {};
      const mutKeys = Object.keys(muts);
      if (mutKeys.length) {
        lines.push('', `⚙️ *Lessons overrides:* ${mutKeys.map((k) => `\`${k}\` (${muts[k].ts?.slice(0, 10)})`).join(', ')}`);
      }
      return send(lines.join('\n'));
    }

    // /profile NAMA | ganti trading profile
    if (text.startsWith('/profile')) {
      const name = text.replace('/profile', '').trim().toLowerCase();
      if (!name) {
        const current = getActiveProfile();
        return send(`*Profil aktif:* \`${current}\`\nPilihan: ${VALID_PROFILES.map((p) => `\`${p}\``).join(' ')}`);
      }
      try {
        updateConfig('activeProfile', name);
        return send(`✅ Profil diganti ke *${name}*. Ketik /config untuk lihat setting aktif.`);
      } catch (err) {
        return send(`❌ ${err.message}`);
      }
    }

    // /squeeze | BB Squeeze scan manual
    if (text === '/squeeze') {
      send('🔍 Menjalankan BB Squeeze scan...');
      try {
        const { scanBBSqueeze, formatSqueezeForTelegram } = require('../tools/squeeze');
        const cfg     = getConfig();
        const results = await scanBBSqueeze({ timeframe: '1h', bbwThreshold: 0.04 });
        const msg     = formatSqueezeForTelegram(results, { timeframe: '1h', bbwThreshold: 0.04 });
        return send(msg || `Tidak ada pair dalam squeeze saat ini (dari ${results.length || 0} eligible).`);
      } catch (err) {
        return send(`❌ Squeeze scan gagal: ${err.message}`);
      }
    }

    // /log [N] | N baris log terakhir dari file
    if (text.startsWith('/log')) {
      const nArg = parseInt(text.replace('/log', '').trim(), 10);
      const n    = (!isNaN(nArg) && nArg > 0 && nArg <= 50) ? nArg : 20;
      try {
        const logPath = path.join(__dirname, '..', 'logs', 'apex.log');
        if (!fs.existsSync(logPath)) return send('File log tidak ditemukan.');
        // Baca akhir file (maks 80KB agar cepat)
        const stat   = fs.statSync(logPath);
        const readSz = Math.min(stat.size, 80_000);
        const buf    = Buffer.alloc(readSz);
        const fd     = fs.openSync(logPath, 'r');
        fs.readSync(fd, buf, 0, readSz, stat.size - readSz);
        fs.closeSync(fd);
        const lines = buf.toString('utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            try { const j = JSON.parse(l); return `[${(j.timestamp || '').slice(11, 19)}] ${j.level}: ${j.message}`; }
            catch { return l; }
          });
        const tail = lines.slice(-n).join('\n');
        return send(`*Log terakhir (${n} baris):*\n\`\`\`\n${tail.slice(0, 3500)}\n\`\`\``);
      } catch (err) {
        return send(`❌ Gagal baca log: ${err.message}`);
      }
    }

    // /today | summary P&L hari ini (WIB)
    if (text === '/today') {
      try {
        const { getTradeHistory } = require('../lessons');
        const todayWib = new Date().toLocaleDateString('id-ID', {
          timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit',
        });
        const history = getTradeHistory(200);
        const todayTrades = history.filter((t) => {
          if (!t.closedAt) return false;
          if (isNaN(new Date(t.closedAt).getTime())) return false; // BUG-2: skip closedAt invalid
          const wib = new Date(t.closedAt).toLocaleDateString('id-ID', {
            timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit',
          });
          return wib === todayWib;
        });
        if (!todayTrades.length) return send('Belum ada trade selesai hari ini.');
        const wins      = todayTrades.filter((t) => (t.pnlPercent || 0) > 0);
        const losses    = todayTrades.filter((t) => (t.pnlPercent || 0) <= 0);
        const totalPnl  = todayTrades.reduce((s, t) => s + (t.pnlIDR || 0), 0);
        const best      = todayTrades.reduce((b, t) => (t.pnlPercent || 0) > (b.pnlPercent || 0) ? t : b, todayTrades[0]);
        const worst     = todayTrades.reduce((b, t) => (t.pnlPercent || 0) < (b.pnlPercent || 0) ? t : b, todayTrades[0]);
        const sign      = totalPnl >= 0 ? '+' : '';
        const wr        = Math.round((wins.length / todayTrades.length) * 100);
        return send([
          `*📊 Summary Hari Ini*`,
          `Total trades: *${todayTrades.length}* (${wins.length}W / ${losses.length}L)`,
          `Win rate: *${wr}%*`,
          `Total P&L: *${sign}${formatIDR(totalPnl)}*`,
          ``,
          `🟢 Best: *${escMd(best.pair)}* ${(best.pnlPercent || 0) >= 0 ? '+' : ''}${formatPercent(best.pnlPercent || 0)}`,
          `🔴 Worst: *${escMd(worst.pair)}* ${(worst.pnlPercent || 0) >= 0 ? '+' : ''}${formatPercent(worst.pnlPercent || 0)}`,
        ].join('\n'));
      } catch (err) {
        return send(`❌ Gagal ambil data hari ini: ${err.message}`);
      }
    }

    // /lessons [N] | tampilkan N pelajaran tersimpan
    if (text === '/lessons' || text.match(/^\/lessons\s+\d+$/)) {
      const nArg = parseInt(text.replace('/lessons', '').trim(), 10);
      const n    = (!isNaN(nArg) && nArg > 0) ? Math.min(nArg, 15) : 5;
      try {
        const lessonsPath = path.join(__dirname, '..', 'data', 'lessons.json');
        if (!fs.existsSync(lessonsPath)) return send('Belum ada lessons tersimpan.');
        const data    = JSON.parse(fs.readFileSync(lessonsPath, 'utf8'));
        const lessons = (data.lessons || []).slice(-n).reverse(); // terbaru di atas
        if (!lessons.length) return send('Belum ada lessons tersimpan.');
        const lines = lessons.map((l, i) => {
          const date = l.timestamp
            ? new Date(l.timestamp).toLocaleDateString('id-ID', { day: '2-digit', month: 'short', timeZone: 'Asia/Jakarta' })
            : '';
          const pin  = l.pinned ? '📌 ' : '';
          return `${i + 1}. ${pin}_${escMd(String(l.content || '').slice(0, 180))}_${date ? ` [${date}]` : ''}`;
        });
        return send(`*${n} Lesson Terakhir:*\n\n${lines.join('\n\n')}`);
      } catch (err) {
        return send(`❌ Gagal baca lessons: ${err.message}`);
      }
    }

    // /lesson add <teks> | tambah pelajaran manual via Telegram
    if (text.match(/^\/lesson\s+add\s+/i)) {
      const content = text.replace(/^\/lesson\s+add\s+/i, '').trim();
      if (!content || content.length < 5) return send('Usage: `/lesson add <teks pelajaran>` (min 5 karakter)');
      try {
        addLesson({ content, role: 'ALL', pinned: false });
        return send(`✅ Pelajaran disimpan:\n_${escMd(content.slice(0, 300))}_`);
      } catch (err) {
        return send(`❌ Gagal simpan lesson: ${err.message}`);
      }
    }

    // /setcfg KEY NILAI | ubah config value dari Telegram (key aman saja)
    if (text.startsWith('/setcfg')) {
      const parts  = text.replace('/setcfg', '').trim().split(/\s+/);
      const key    = parts[0] || '';
      const rawVal = parts.slice(1).join(' ');
      if (!key || !rawVal) {
        const keyList = [...SETCFG_SAFE_KEYS].join(', ');
        return send(`*Usage:* \`/setcfg <key> <nilai>\`\n\n*Key yang bisa diubah:*\n\`${keyList}\``);
      }
      if (!SETCFG_SAFE_KEYS.has(key)) {
        return send(`❌ Key tidak diizinkan via Telegram: \`${escMd(key)}\`\nUbah via Web UI untuk key kompleks.`);
      }
      try {
        const before = getConfig()[key];
        const value  = parseConfigValue(rawVal);
        updateConfig(key, value);
        const after  = getConfig()[key];
        return send(`✅ *${escMd(key)}* diperbarui\nSebelum: \`${before}\`\nSesudah: \`${after}\``);
      } catch (err) {
        return send(`❌ ${escMd(err.message)}`);
      }
    }

    // /clearpending [id] | list atau resolve MANUAL_REVIEW order intents
    if (text === '/clearpending' || text.startsWith('/clearpending ')) {
      const { getManualReviewIntents, updateOrderIntent: updateIntent, getDb } = require('../utils/db');
      const allReview = getManualReviewIntents();
      const intentArg = text.replace('/clearpending', '').trim();

      if (!intentArg) {
        if (!allReview.length) return send('✅ Tidak ada intent dalam MANUAL\\_REVIEW.');
        const lines = allReview.map((r, i) => {
          const ageMin = Math.round((Date.now() - new Date(r.created_at).getTime()) / 60000);
          const h = Math.floor(ageMin / 60);
          const m = ageMin % 60;
          const ageStr = h > 0 ? `${h}j ${m}m` : `${m}m`;
          const amt = r.side === 'sell'
            ? `${r.amount_coin ?? '-'} coin`
            : formatIDR(r.amount_idr || 0);
          return `${i + 1}. *${escMd(r.pair)}* ${r.side.toUpperCase()} ${amt} | \`${r.id.slice(0, 8)}\` | ${ageStr} lalu`;
        });
        return send(
          `*MANUAL\\_REVIEW Intents (${allReview.length}):*\n\n${lines.join('\n')}\n\n` +
          `Gunakan: \`/clearpending <id-prefix>\` untuk resolve (min 6 karakter).`
        );
      }

      if (intentArg.length < 6) {
        return send('❌ ID terlalu pendek — gunakan minimal 6 karakter dari intent ID.');
      }

      const target = allReview.find((r) => r.id.startsWith(intentArg));
      if (!target) {
        return send(`❌ Intent dengan prefix \`${escMd(intentArg)}\` tidak ditemukan dalam MANUAL\\_REVIEW.`);
      }

      updateIntent(target.id, {
        status: 'CANCELLED',
        errorMessage: 'Resolved manual oleh operator via /clearpending',
      });

      const remaining = getManualReviewIntents().length;
      const lines = [
        `✅ Intent *${escMd(target.pair)}* ${target.side.toUpperCase()} → CANCELLED`,
        `ID: \`${target.id.slice(0, 8)}\``,
      ];

      if (remaining === 0 && _sharedAppState?.paused) {
        _sharedAppState.paused = false;
        lines.push('', '▶️ Tidak ada lagi MANUAL\\_REVIEW — bot di-resume otomatis.');
      } else if (remaining > 0) {
        lines.push('', `⚠️ Masih ada *${remaining}* intent dalam MANUAL\\_REVIEW. Selesaikan sebelum resume.`);
      } else {
        lines.push('', '✅ Semua intent resolved.');
      }
      return send(lines.join('\n'));
    }

    // Free-text → GENERAL agent
    if (text && !text.startsWith('/')) {
      send('⏳ Memproses...');
      const result = await runAgent('GENERAL', text);
      return send(result || 'Selesai.');
    }

    return send('Perintah tidak dikenal. Ketik /help untuk bantuan.');
  } catch (err) {
    logger.error(`[telegram] Handler error: ${err.message}`);
    await send(`❌ Error: ${err.message}`).catch(() => {});
  }
}

async function notify(message) {
  if (!bot || !telegramConfig.chatId) return;
  // BUG-FIX | Telegram limit 4096 char per message, truncate kalau over
  // Sebelumnya pesan panjang (misal reasoning AI dengan signal list besar)
  // langsung error 400 dari API. Better truncate + indicator.
  let msg = String(message || '');
  if (msg.length > 4000) {
    msg = msg.slice(0, 4000) + '\n\n... (truncated, total: ' + message.length + ' chars)';
  }
  try {
    await bot.telegram.sendMessage(telegramConfig.chatId, msg, { parse_mode: 'Markdown' });
  } catch (err) {
    // Fallback: kirim tanpa Markdown jika parse gagal (karakter tidak berpasangan, dll.)
    // Ini mencegah notifikasi hilang diam-diam hanya karena format issue.
    try {
      await bot.telegram.sendMessage(telegramConfig.chatId, msg);
    } catch (err2) {
      logger.warn(`[telegram] Gagal kirim notifikasi: ${err2.message}`);
    }
  }
}

module.exports = { initTelegram, notify, setSharedAppState };
