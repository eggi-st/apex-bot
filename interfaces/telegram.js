const { Telegraf } = require('telegraf');
const { telegramConfig, isDryRun } = require('../config');
const { runAgent } = require('../agent');
const { getPositions } = require('../state');
const { getStats } = require('../lessons');
const { getBalance } = require('../tools/exchange');
const { executeTool } = require('../tools/executor');
const { formatIDR, formatPercent } = require('../utils/number');
const logger = require('../utils/logger');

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
        '`/status` | Posisi aktif + day stats + pause info',
        '`/balance` | Saldo IDR & koin',
        '`/stats` | Statistik trading (WR, P&L)',
        '`/history` | 10 trade terakhir',
        '`/market` | Market Health + pause history',
        '',
        '*Kontrol Bot:*',
        '`/pause` | Pause bot',
        '`/resume` | Lanjutkan bot',
        '`/screen` | Screener manual',
        '`/manage` | Manager manual',
        '`/stop PAIR` | Paksa jual (misal: `/stop DOGE/IDR`)',
        '',
        'Atau ketik pesan bebas untuk tanya ke AI.',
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
        return `*${p.pair}* [${p.strategy}]${catTag}\nEntry: ${formatIDR(p.entryPrice)} | P&L: ${pnlSign}${formatPercent(p.pnlPercent)}\nSL: ${formatPercent(p.stopLoss)} | TP: ${formatPercent(p.takeProfit)}`;
      });

      const parts = [lines.join('\n\n')];
      if (pauseBlock)    { parts.push(''); parts.push(pauseBlock); }
      if (dayStatsBlock) { parts.push(''); parts.push(dayStatsBlock); }
      return send(parts.join('\n'));
    }

    if (text === '/balance') {
      send('⏳ Mengambil saldo...');
      const bal = await getBalance();
      const coinLines = Object.entries(bal.coins || {})
        .filter(([, v]) => v.available > 0)
        .map(([k, v]) => `  ${k}: ${v.available}`);
      return send([`IDR: *${formatIDR(bal.idr)}*`, ...coinLines].join('\n'));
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
        const lines = [
          `${icons[h.action] || ''} *Market Health: ${h.action.toUpperCase()}* (${h.score}/100)`,
          `_${h.reason}_`,
          '',
          '*Komponen:*',
          `  Breadth ${h.components.breadth?.pct}% | BTC ${h.components.btcTrend?.aboveMa50 ? '▲' : '▼'}MA50 | F&G ${h.components.fearGreed?.value} | Bot WR ${Math.round((h.components.botPerform?.score || 0) / 25 * 100)}%`,
        ];
        if (h.currentPause) {
          lines.push('');
          lines.push(`🛑 *Pause aktif:* sudah *${h.currentPause.elapsedStr}* sejak ${h.currentPause.startedAt.slice(0, 16).replace('T', ' ')}`);
          lines.push(`Butuh +${h.pointsToCautious} point untuk unpause.`);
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
      const result = await executeTool('place_sell_order', { pair: normalPair, reason: 'MANUAL_STOP' }, 'TELEGRAM');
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
        const date     = t.closedAt ? new Date(t.closedAt).toLocaleDateString('id-ID', { day:'2-digit', month:'short', timeZone: 'Asia/Jakarta' }) : '';
        return `${pnlSign}${formatPercent(t.pnlPercent || 0)}${pnlIdr} *${t.pair}* [${reason}] ${date}`;
      });
      return send('*10 Trade Terakhir:*\n' + lines.join('\n'));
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
    // Kalau Markdown parsing gagal (karakter spesial tidak di-escape), coba kirim plain text
    if (err.message?.includes('parse') || err.response?.description?.includes('parse')) {
      try {
        await bot.telegram.sendMessage(telegramConfig.chatId, msg);
      } catch (e2) {
        logger.warn(`[telegram] Gagal kirim notifikasi (plain fallback): ${e2.message}`);
      }
    } else {
      logger.warn(`[telegram] Gagal kirim notifikasi: ${err.message}`);
    }
  }
}

module.exports = { initTelegram, notify, setSharedAppState };
