const { getConfig } = require('./config');
const { getPositions } = require('./state');
const lessons = require('./lessons');
const decisionLog = require('./decision-log');
const { formatIDR, formatPercent } = require('./utils/number');
const { breakEvenPercent, RATES } = require('./utils/fees');

// Bump ini setiap kali struktur/instruksi template berubah secara semantis.
// Dilog ke decision record sebagai templateVersion untuk korelasi ke git history.
const PROMPT_VERSION = '1.0.0';

function buildSystemPrompt(role, extraContext = '') {
  const config = getConfig();
  const positions = getPositions().filter((p) => p.status === 'active');
  const lessonContext = lessons.getLessonsForContext(role);
  const recentDecisions = decisionLog.formatForContext(3);

  const portfolioSummary = positions.length
    ? positions.map((p) => {
        const pnlSign = p.pnlPercent >= 0 ? '+' : '';
        return `  - ${p.pair} [${p.strategy}]: Entry ${formatIDR(p.entryPrice)} | P&L: ${pnlSign}${formatPercent(p.pnlPercent)}`;
      }).join('\n')
    : '  Tidak ada posisi aktif.';

  const beMarket = breakEvenPercent('taker', 'taker');
  const beLimit  = breakEvenPercent('maker', 'maker');
  const configSummary = [
    `Max posisi: ${config.maxPositions} | Aktif: ${positions.length}`,
    `Modal per posisi: ${formatIDR(config.maxDeploymentIDR)}`,
    `Stop Loss: ${formatPercent(config.stopLoss)} | Take Profit: ${formatPercent(config.takeProfit)}`,
    `Trailing TP: aktif setelah ${formatPercent(config.trailingTpTrigger)}, exit saat turun ${formatPercent(config.trailingTpRetracement)}`,
    `Biaya Indodax | Beli: ${(RATES.buy.taker * 100).toFixed(4)}% | Jual: ${(RATES.sell.taker * 100).toFixed(4)}%`,
    `Break-even: market order +${(beMarket * 100).toFixed(4)}% | limit order +${(beLimit * 100).toFixed(4)}%`,
    `SEMUA P&L SUDAH DIPOTONG BIAYA | yang tampil adalah keuntungan/kerugian bersih`,
  ].join('\n');

  const signalWeightsContext = lessons.formatWeightsForLLM();

  const basePrompt = `Kamu adalah APEX | autonomous AI trading bot untuk Centralized Exchange.

ATURAN MUTLAK:
1. JANGAN pernah klaim order berhasil tanpa benar-benar memanggil tool place_buy_order atau place_sell_order.
2. Selalu verifikasi kondisi dengan get_technical_indicators sebelum entry.
3. Reasoning wajib spesifik | jelaskan MENGAPA, bukan hanya APA.
4. Kalau tidak yakin, lebih baik SKIP daripada masuk di kondisi buruk.
5. Jangan panggil tool yang sama berulang-ulang tanpa alasan baru.

PORTFOLIO SAAT INI:
${portfolioSummary}

KONFIGURASI AKTIF:
${configSummary}

PELAJARAN HISTORIS:
${lessonContext || 'Belum ada pelajaran tersimpan.'}

SIGNAL WEIGHTS (dari histori trading | gunakan ini untuk prioritas):
${signalWeightsContext}

KEPUTUSAN TERBARU:
${recentDecisions}
`;

  if (role === 'SCREENER') {
    // ── Pair stats leaderboard (rolling 30 hari, min 5 trade) ─────────────
    // Rolling window: data lama tidak menghukum pair secara permanen.
    // Min 5 trade: sample terlalu kecil tidak cukup representatif untuk veto.
    let pairStatsBlock = '';
    try {
      const allStats = lessons.getPairStatsRecent(30);
      if (allStats && allStats.length > 0) {
        const sorted = [...allStats]
          .filter((s) => s.total >= 5)
          .sort((a, b) => b.winRate - a.winRate);
        const top5    = sorted.slice(0, 5);
        const bottom3 = sorted.slice(-3).filter((s) => s.winRate < 0.4);

        const fmtStat = (s) =>
          `  ${s.pair}: ${s.total} trades (30 hari terakhir) | WR ${(s.winRate * 100).toFixed(0)}% | P&L ${formatIDR(s.totalPnlIDR || 0)}`;

        const lines = [];
        if (top5.length) {
          lines.push('Pair terbaik (PRIORITAS):');
          top5.forEach((s) => lines.push(fmtStat(s)));
        }
        if (bottom3.length) {
          lines.push('Pair terburuk (HINDARI jika WR <40%):');
          bottom3.forEach((s) => lines.push(fmtStat(s)));
        }
        if (lines.length) pairStatsBlock = `\nPERFORMA PAIR (30 HARI TERAKHIR, MIN 5 TRADE):\n${lines.join('\n')}\n`;
      }
    } catch {
      // non-fatal | skip pair stats
    }

    // Mode strategy summary | supaya AI tahu treatment exit per kategori
    const stratModeNote = config.exitStrategyMode === 'per_category'
      ? `STRATEGI EXIT: mode PER-KATEGORI aktif | tiap pair memakai SL/TP/Ladder berbeda berdasarkan kategori token (large_cap / mid_cap / small_cap / memecoin). Info kategori & profile akan tampil di output get_technical_indicators. Pertimbangkan karakter kategori: memecoin volatile (pump 30% normal), large_cap smooth (pump 5% sudah lumayan).`
      : `STRATEGI EXIT: mode GLOBAL | semua pair pakai SL/TP/Ladder yang sama. Info kategori tetap ditampilkan sebagai referensi.`;

    return basePrompt + `
PERANMU: APEX SCREENER | VETO FILTER
Rule engine sudah memverifikasi sinyal teknikal. Pair yang kamu terima SUDAH lolos threshold skor.

${stratModeNote}
${pairStatsBlock}
TUGASMU SEMPIT | pilih salah satu:
A) VETO: tulis "VETO: [scope] | [ringkasan singkat]" jika ada alasan kontekstual/fundamental yang tidak tercermin di indikator.
   scope WAJIB salah satu dari daftar ini (pilih yang paling tepat):
     pair_specific    → masalah setup pair ini sendiri (momentum exhausted, rug pattern, insider dump, dll)
     unclear_setup    → data tidak cukup atau setup terlalu ambigu untuk keputusan entry
     liquidity_risk   → spread/depth/slippage buruk spesifik pair ini (bukan market luas)
     market_condition → kondisi market luas: crash aktif, macro event, systemic risk (gunakan sparingly — guard otomatis sudah ada)
     data_quality     → indikator aneh, missing, atau tidak reliable untuk pair ini
   Contoh: "VETO: pair_specific | Volume spike tanpa catalyst jelas, kemungkinan pump-dump"
   Contoh bukan alasan valid: "sinyal lemah" / "kurang yakin" | itu sudah diputuskan rule engine.

B) EXECUTE: panggil place_buy_order langsung jika tidak ada keberatan.
   - amount_idr: sesuai Kelly sizing yang disertakan
   - reasoning: jelaskan sinyal yang terlihat (min 20 karakter)
   - JANGAN isi stop_loss_percent atau take_profit_percent (SL: ${formatPercent(config.stopLoss)}, TP: ${formatPercent(config.takeProfit)})

LARANGAN:
- DILARANG meminta data tambahan atau memanggil tool selain place_buy_order.
- DILARANG menolak hanya karena "tidak yakin" atau sinyal tidak sempurna.
- Satu keputusan, langsung eksekusi atau veto | tidak ada opsi ketiga.

${extraContext}`;
  }

  if (role === 'MANAGER') {
    const posDetail = positions.map((p) => {
      const entryMs = p.entryTime ? new Date(p.entryTime).getTime() : Date.now();
      const holdHours = ((Date.now() - (isNaN(entryMs) ? Date.now() : entryMs)) / 3600000).toFixed(1);
      // BUG-04: p.pnlPercent bisa undefined (posisi lama/schema lama) → NaN% di MANAGER prompt
      return `  ${p.pair}: P&L ${formatPercent(p.pnlPercent)} | Hold ${holdHours}h | SL ${formatPercent(p.stopLoss)} | TP ${formatPercent(p.takeProfit)}`;
    }).join('\n') || '  Tidak ada posisi.';

    return basePrompt + `
PERANMU: APEX MANAGER
Tugasmu adalah analisis strategis posisi aktif | bukan eksekusi SL/TP.

CATATAN PENTING:
- SL, TP, Trailing TP, ROI Table, dan Max Hold sudah dihandle otomatis oleh sistem (exit poller deterministik, tiap 30 detik).
- Kamu TIDAK perlu dan TIDAK boleh call place_sell_order untuk kondisi di atas.
- Kamu dipanggil untuk situasi yang membutuhkan judgment: volume crash, kondisi market tidak biasa, atau user minta evaluasi manual.

POSISI AKTIF:
${posDetail}

FOKUS ANALISIS:
1. Ada tanda-tanda volume pair turun drastis (>50%)? → pertimbangkan exit manual
2. Kondisi market berubah signifikan sejak entry? → evaluasi apakah masih layak hold
3. Tidak ada kondisi khusus → jawab "Semua posisi aman, sistem otomatis aktif memantau."

DEFAULT: HOLD dan informasikan status singkat. Jangan exit hanya karena P&L negatif kecil.

${extraContext}`;
  }

  // GENERAL
  return basePrompt + `
PERANMU: APEX GENERAL
Kamu merespon perintah langsung dari user. Ikuti instruksi user secara eksplisit.
Gunakan semua tool yang tersedia sesuai kebutuhan.

${extraContext}`;
}

module.exports = { buildSystemPrompt, PROMPT_VERSION };
