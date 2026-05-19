const axios = require('axios');
const { getConfig, llmConfig } = require('./config');
const { getToolsForRole } = require('./tools/definitions');
const { executeTool } = require('./tools/executor');
const { buildSystemPrompt, PROMPT_VERSION } = require('./prompt');
const { insertScreenerDecision } = require('./utils/db');
const { sleep } = require('./utils/retry');
const logger = require('./utils/logger');

// ─── COMMAND: kumpulkan data dulu, LLM jawab tanpa tools ──────────────────────
async function runCommandDirect(userMessage) {
  const config = getConfig();

  // Kumpulkan semua data konteks yang relevan
  const contextParts = [];
  try {
    const balance = await executeTool('get_balance', {}, 'GENERAL');
    contextParts.push(`SALDO:\n${balance}`);
  } catch {}
  try {
    const positions = await executeTool('get_my_positions', {}, 'GENERAL');
    contextParts.push(`POSISI AKTIF:\n${positions}`);
  } catch {}
  try {
    const sentiment = await executeTool('get_sentiment', {}, 'GENERAL');
    contextParts.push(`SENTIMEN MARKET:\n${String(sentiment).slice(0, 300)}`);
  } catch {}

  const contextBlock = contextParts.join('\n\n');

  const systemPrompt = `Kamu adalah APEX, AI trading assistant untuk Indodax.
Jawab pertanyaan user secara langsung, ringkas, dan dalam bahasa Indonesia.
Gunakan data konteks di bawah untuk menjawab. Jangan meminta data tambahan.`;

  const userPrompt = contextBlock
    ? `DATA KONTEKS:\n${contextBlock}\n\nPERTANYAAN USER:\n${userMessage}`
    : userMessage;

  const messages = [{ role: 'user', content: userPrompt }];

  let response;
  try {
    response = await callLLM({ systemPrompt, messages, tools: [], config });
  } catch (err) {
    logger.error(`[command] LLM error: ${err.message}`);
    return 'Gagal mendapat respons dari AI.';
  }

  const textBlocks = (response.content || []).filter((b) => b.type === 'text');
  return textBlocks.filter((b) => b.text).map((b) => b.text).join('\n').trim() || 'Tidak ada respons.';
}

// ─── Rule engine: hitung skor entry deterministik dari indikator ──────────────
// Max 15 pts: 1H (RSI+MA+MACD+Vol+VWAP+ADX+BB=9) + 4H konfirmasi (MA+RSI+MACD=6)
function calcEntryScore(ind1h, ind4h) {
  if (!ind1h || ind1h.error) return { total: 0, max: 15, breakdown: ['1H N/A'] };

  let total = 0;
  const breakdown = [];

  // ── 1H signals ──────────────────────────────────────────────────────────────
  if (ind1h.rsi != null) {
    if (ind1h.rsi < 35)      { total += 2; breakdown.push(`RSI ${ind1h.rsi.toFixed(1)}<35 +2`); }
    else if (ind1h.rsi < 45) { total += 1; breakdown.push(`RSI ${ind1h.rsi.toFixed(1)}<45 +1`); }
  }
  if (ind1h.maSignal === 'bullish')              { total += 2; breakdown.push('MA1H bullish +2'); }
  if (ind1h.macd?.trend === 'bullish momentum')  { total += 1; breakdown.push('MACD1H +1'); }
  if ((ind1h.volume?.ratio ?? 0) > 1.5)          { total += 1; breakdown.push(`Vol ${(ind1h.volume.ratio).toFixed(1)}x +1`); }
  if (ind1h.vwapSignal?.includes('di atas'))     { total += 1; breakdown.push('VWAP+ +1'); }

  // ADX | kekuatan trend (pair ranging = signal MA tidak reliable)
  if (ind1h.adx?.adx != null) {
    if (ind1h.adx.adx >= 25 && ind1h.adx.pdi > ind1h.adx.mdi) {
      total += 2; breakdown.push(`ADX ${ind1h.adx.adx.toFixed(0)} uptrend +2`);
    } else if (ind1h.adx.adx >= 20) {
      total += 1; breakdown.push(`ADX ${ind1h.adx.adx.toFixed(0)} weak trend +1`);
    }
    // ADX < 20: 0 poin | pair ranging, sinyal tidak reliable
  }

  // Bollinger Bands | harga dekat lower band = oversold
  if (ind1h.bb?.lower != null && ind1h.bb?.upper != null && ind1h.lastClose != null) {
    const bbRange = ind1h.bb.upper - ind1h.bb.lower;
    if (bbRange > 0) {
      const bbPos = (ind1h.lastClose - ind1h.bb.lower) / bbRange;
      if (bbPos < 0.2) { total += 1; breakdown.push(`BB lower bounce +1`); }
    }
  }

  // ── 4H confirmation ─────────────────────────────────────────────────────────
  if (ind4h && !ind4h.error) {
    if (ind4h.maSignal === 'bullish')             { total += 2; breakdown.push('MA4H bullish +2'); }
    // RSI 4H: zona 35-60 = bullish tanpa overbought (lebih diskriminatif dari < 70)
    if (ind4h.rsi != null && ind4h.rsi >= 35 && ind4h.rsi < 60) {
      total += 2; breakdown.push(`RSI4H ${ind4h.rsi.toFixed(1)} zona bullish +2`);
    } else if (ind4h.rsi != null && ind4h.rsi < 35) {
      total += 1; breakdown.push(`RSI4H ${ind4h.rsi.toFixed(1)} oversold +1`);
    }
    if (ind4h.macd?.trend === 'bullish momentum') { total += 2; breakdown.push('MACD4H +2'); }
  }

  return { total, max: 15, breakdown };
}

// Amount sizing dari skor (fallback jika tidak ada Kelly data)
function _scoreToAmount(score, config) {
  const min = config.minDeploymentIDR || Math.round(config.maxDeploymentIDR * 0.5);
  const max = config.maxDeploymentIDR;
  if (score >= 8) return max;
  if (score >= 6) return Math.round(min + (max - min) * 0.75);
  return min;
}

// ─── SCREENER: hardcoded data collection, LLM hanya untuk keputusan ──────────
async function runScreenerDirect(config, extraContext = '') {
  const { detectMarketRegime, getIndicators, formatIndicatorsForLLM } = require('./tools/indicators');
  const { getBTCFundingRate } = require('./tools/sentiment');
  const { getPairStatsRecent } = require('./lessons');

  // ── Pre-step: paralel | regime 1D + BTC 1H momentum + funding rate (optional)
  const { getConfig } = require('./config');
  const fundingOn = !!getConfig().enableFundingRate;
  logger.info(`[screener] Pre-step: regime, BTC 1H${fundingOn ? ', funding rate' : ''}`);
  const [regimeResult, btc1hResult, fundingResult] = await Promise.allSettled([
    detectMarketRegime('BTC/IDR'),
    getIndicators('BTC/IDR', '1h'),
    getBTCFundingRate(),  // sudah self-aware feature flag (return null bila disabled)
  ]);

  const regime  = regimeResult.status  === 'fulfilled' ? regimeResult.value  : { regime: 'UNKNOWN', reason: 'fetch gagal' };
  const btc1h   = btc1hResult.status   === 'fulfilled' ? btc1hResult.value   : null;
  const funding = fundingResult.status === 'fulfilled' ? fundingResult.value : null;

  logger.info(`[screener] Regime: ${regime.regime} | ${regime.reason}`);
  if (funding) logger.info(`[screener] Funding rate BTC: ${funding.ratePercent} (${funding.signal})`);

  // ── BTC 1H Crash Guard | block semua entry jika BTC sedang crash ─────────────
  // Kondisi: MA bearish AND RSI < 38 (downtrend kuat jangka pendek)
  // Tambahan: funding VERY_POSITIVE juga blokir (pasar terlalu long, risiko dump)
  const btc1hCrash = btc1h && !btc1h.error
    && btc1h.maSignal === 'bearish'
    && btc1h.rsi != null && btc1h.rsi < 38;
  const fundingBlock = funding && funding.signal === 'VERY_POSITIVE'; // >0.03% = pump bubble

  if (btc1hCrash) {
    const info = `RSI=${btc1h.rsi.toFixed(1)}, MA=${btc1h.maSignal}, MACD=${btc1h.macd?.trend || 'N/A'}`;
    logger.warn(`[screener] BTC 1H crash guard aktif (${info}) | semua entry diblokir`);
    return `SCREENER skip: BTC/IDR 1H downtrend kuat (${info}). Entry semua pair ditahan | tunggu BTC stabil.`;
  }
  if (fundingBlock) {
    logger.warn(`[screener] Funding rate block aktif (${funding.ratePercent}) | risiko long squeeze tinggi`);
    return `SCREENER skip: Funding rate BTC ${funding.ratePercent} (${funding.signal}). ${funding.advice}`;
  }

  // ── Pre-step: Pair stats untuk Kelly sizing ──────────────────────────────────
  let pairStats = [];
  try {
    pairStats = getPairStatsRecent(30);
  } catch (err) {
    logger.warn(`[screener] getPairStats gagal: ${err.message}`);
  }

  // Langkah 1: ambil kandidat
  logger.info('[screener] Langkah 1: ambil top candidates');
  let candidatesRaw;
  try {
    candidatesRaw = await executeTool('get_top_candidates', { limit: 5, regime1D: regime.regime }, 'SCREENER');
  } catch (err) {
    logger.error(`[screener] get_top_candidates gagal: ${err.message}`);
    return 'Gagal ambil kandidat.';
  }

  // Parse nama pair dari hasil (format: "1. XRP/IDR\n   Harga...")
  const pairMatches = [...String(candidatesRaw).matchAll(/\d+\.\s+(\S+\/IDR)/g)];
  const topPairs = pairMatches.slice(0, 3).map((m) => m[1]);

  if (!topPairs.length) {
    // Deteksi alasan akurat | cek market health state, hindari "tidak ada kandidat"
    // misleading saat sebenarnya MH PAUSE yang menyebabkan filter agresif.
    let reason = 'tidak ada pair yang lolos screening';
    try {
      const { getMarketHealth } = require('./tools/marketHealth');
      const h = await getMarketHealth();
      if (h.action === 'pause') {
        const dur = h.currentPause ? ` (sudah ${h.currentPause.elapsedStr})` : '';
        reason = `Market Health PAUSE score ${h.score}/100${dur} | entry diblokir`;
      } else if (h.action === 'cautious' && h.score < 45) {
        reason = `Market Health Cautious score ${h.score}/100 | filter ketat`;
      }
    } catch { /* fallback ke default */ }
    logger.info(`[screener] Skip cycle: ${reason}`);
    return `Tidak ada kandidat: ${reason}.`;
  }

  // Langkah 2: ambil indikator 1H dan 4H untuk tiap pair
  logger.info(`[screener] Langkah 2: ambil indikator 1H+4H untuk ${topPairs.join(', ')}`);
  const indicatorResults = [];
  for (const pair of topPairs) {
    let ind1h = null;
    let ind4h = null;
    try {
      ind1h = await getIndicators(pair, '1h');
      logger.info(`[screener] Indikator 1H ${pair} OK`);
    } catch (err) {
      logger.warn(`[screener] Indikator 1H ${pair} gagal: ${err.message}`);
    }
    try {
      ind4h = await getIndicators(pair, '4h');
      logger.info(`[screener] Indikator 4H ${pair} OK`);
    } catch (err) {
      logger.warn(`[screener] Indikator 4H ${pair} gagal: ${err.message}`);
    }
    indicatorResults.push({ pair, ind1h, ind4h });
  }

  // ── Kelly sizing helper ──────────────────────────────────────────────────────
  function _kellySuggest(pair) {
    const stat = pairStats.find((s) => s.pair === pair);
    if (!stat || stat.total < 5) return null;
    const n   = stat.total;
    const wr  = stat.winRate || 0;
    const min = config.minDeploymentIDR || Math.round(config.maxDeploymentIDR * 0.5);
    const max = config.maxDeploymentIDR;

    let rawAmount, label;
    if (wr >= 0.65)      { rawAmount = max;                                   label = 'PENUH'; }
    else if (wr >= 0.50) { rawAmount = Math.round(min + (max - min) * 0.75); label = '75%'; }
    else if (wr >= 0.40) { rawAmount = min;                                   label = 'MIN'; }
    else                 { rawAmount = min;                                   label = 'HINDARI'; }

    // Fractional Kelly — dampen position size berdasarkan sample size.
    // Full Kelly optimal hanya jika WR diketahui exact; dengan n kecil, CI terlalu lebar.
    // Sumber: Thorp, "The Kelly Criterion in Blackjack, Sports Betting, and the Stock Market".
    // Cap 0.50 (Half-Kelly) berlaku bahkan untuk n besar — standar praktisi.
    // Hardcoded intentional: parameter risiko ini tidak boleh diubah tanpa review kode.
    // Catatan: floor di minDeploymentIDR berarti dampener efektif hanya ketika
    //   (rawAmount × dampener) > minDeploymentIDR. Untuk config default (min = 50% max),
    //   semua tier < n=300 akan ter-floor ke min — tapi ini masih benar karena mencegah
    //   full Kelly (max) di n kecil, yang adalah tujuan utama dampener ini.
    const dampener = n < 30 ? 0.10 : n < 100 ? 0.25 : n < 300 ? 0.40 : 0.50;
    const amount   = Math.max(Math.round(rawAmount * dampener), min);

    return { amount, label, wr, n, dampener };
  }

  // ── Langkah 3: Rule engine | skor entry deterministik ────────────────────────
  logger.info('[screener] Langkah 3: Rule engine scoring');

  // Naikkan threshold 1 poin saat BEAR
  const regimePenalty = regime.regime === 'BEAR' ? 1 : 0;
  const threshold     = (config.minEntryScore ?? 5) + regimePenalty;

  const scored = indicatorResults.map(({ pair, ind1h, ind4h }) => ({
    pair, ind1h, ind4h, entryScore: calcEntryScore(ind1h, ind4h),
  }));

  scored.forEach(({ pair, entryScore }) =>
    logger.info(`[screener] ${pair} score: ${entryScore.total}/${entryScore.max} | ${entryScore.breakdown.join(', ')}`),
  );

  const qualified = scored
    .filter(({ entryScore }) => entryScore.total >= threshold)
    .sort((a, b) => b.entryScore.total - a.entryScore.total);

  if (!qualified.length) {
    const summary = scored.map(({ pair, entryScore }) => `${pair}:${entryScore.total}pts`).join(' | ');
    logger.info(`[screener] Tidak ada pair lolos rule engine (threshold ${threshold}) | skip`);
    return `SCREENER skip: tidak ada kandidat yang memenuhi skor entry (threshold: ${threshold}/15). [${summary}]`;
  }

  // ── Langkah 4: LLM veto check | hanya untuk pair terbaik ────────────────────
  const best    = qualified[0];
  const kelly   = _kellySuggest(best.pair);
  // HINDARI: WR < 40% | pakai minimum deployment, bukan score-based (score bisa tinggi walau WR rendah)
  const amount  = kelly?.label === 'HINDARI'
    ? (config.minDeploymentIDR || Math.round(config.maxDeploymentIDR * 0.5))
    : (kelly?.amount ?? _scoreToAmount(best.entryScore.total, config));

  const kellyInfo = kelly
    ? `Kelly: ${kelly.label} (WR ${(kelly.wr * 100).toFixed(0)}%, n=${kelly.n}, dampener=${kelly.dampener})`
    : 'Kelly: belum cukup data historis';

  const fundingLine = funding
    ? `Funding Rate BTC: ${funding.ratePercent} (${funding.signal}) | ${funding.advice}`
    : '';

  const vetoPrompt = `PAIR LOLOS RULE ENGINE | VETO CHECK

Pair   : ${best.pair}
Skor   : ${best.entryScore.total}/${best.entryScore.max} (threshold: ${threshold})
Sinyal : ${best.entryScore.breakdown.join(' | ')}
Regime : ${regime.regime} | ${regime.reason}
${fundingLine}
${kellyInfo} → amount: Rp ${amount.toLocaleString('id-ID')}

INDIKATOR 1H:
${best.ind1h && !best.ind1h.error ? formatIndicatorsForLLM(best.ind1h) : '1H: N/A'}

INDIKATOR 4H:
${best.ind4h && !best.ind4h.error ? formatIndicatorsForLLM(best.ind4h) : '4H: N/A'}

TUGASMU (pilih salah satu):
1. Ada alasan kontekstual/fundamental untuk TIDAK entry? → tulis "VETO: [alasan singkat]" dan BERHENTI.
2. Tidak ada keberatan → LANGSUNG panggil place_buy_order:
   - pair: "${best.pair}"
   - amount_idr: ${amount}
   - reasoning: jelaskan sinyal yang terlihat (min 20 karakter)
   JANGAN isi stop_loss_percent atau take_profit_percent.`;

  const systemPrompt   = buildSystemPrompt('SCREENER', extraContext);
  const tools          = getToolsForRole('SCREENER').filter((t) => t.name === 'place_buy_order');
  const messages       = [{ role: 'user', content: vetoPrompt }];
  const sessionLocks   = new Set();

  const crypto         = require('crypto');
  const promptHash     = crypto.createHash('sha256').update(systemPrompt).digest('hex').slice(0, 8);
  const cycleId        = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  const allCandidatesJ = JSON.stringify(qualified.map((q) => ({ pair: q.pair, score: q.entryScore.total })));

  function _logDecision({ verdict, reasoning = null, errorType = null, callCount = 1 }) {
    const rowId = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    try {
      insertScreenerDecision({
        id              : rowId,
        cycleId,
        candidatePair   : best.pair,
        candidateScore  : best.entryScore.total,
        allCandidates   : allCandidatesJ,
        verdict,
        reasoning       : reasoning ? String(reasoning).slice(0, 500) : null,
        errorType       : errorType  ? String(errorType).slice(0, 200) : null,
        llmCallCount    : callCount,
        promptHash,
        templateVersion : PROMPT_VERSION,
      });
    } catch (e) {
      logger.warn(`[agent] screener_decision log gagal: ${e.message}`);
    }
  }

  logger.info(`[screener] Langkah 4: LLM veto check | ${best.pair} (score ${best.entryScore.total}/${best.entryScore.max})`);

  for (let iteration = 1; iteration <= 2; iteration++) {
    let response;
    try {
      response = await callLLM({ systemPrompt, messages, tools, config });
    } catch (err) {
      logger.error(`[screener] LLM error iterasi ${iteration}: ${err.message}`);
      const isRateLimit = err?.response?.status === 429;
      if (isRateLimit) {
        // 429 = rate limited — retry 2 detik tidak akan membantu, skip cycle ini
        logger.warn('[screener] LLM rate limited (429) — skip cycle, coba lagi di screener berikutnya');
        _logDecision({ verdict: 'skip_rate_limit', errorType: '429 rate limited', callCount: iteration });
        return 'SCREENER skip: LLM rate limited, coba lagi di cycle berikutnya';
      }
      if (iteration >= 2) {
        _logDecision({ verdict: 'error', errorType: err.message, callCount: iteration });
        return `SCREENER gagal: ${err.message}`;
      }
      await sleep(2000);
      continue;
    }

    const { content = [] } = response;
    const textBlocks = content.filter((b) => b.type === 'text');
    const toolBlocks = content.filter((b) => b.type === 'tool_use');

    for (const block of textBlocks) {
      if (block.text?.trim()) logger.info(`[screener] LLM: ${block.text.slice(0, 200)}`);
    }

    // LLM memilih VETO | tidak ada tool call
    if (!toolBlocks.length) {
      const finalText = textBlocks.filter((b) => b.text).map((b) => b.text.trim()).join('\n').trim();
      logger.info(`[screener] VETO / skip: ${finalText.length > 200 ? finalText.slice(0, 200) + '…' : finalText}`);
      _logDecision({ verdict: 'veto', reasoning: finalText, callCount: iteration });
      return finalText;
    }

    messages.push({ role: 'assistant', content });

    const toolResults = [];
    for (const tool of toolBlocks) {
      if (tool.name === 'place_buy_order') {
        const pair = tool.input?.pair;
        if (pair && sessionLocks.has(`buy_${pair}`)) {
          toolResults.push({ type: 'tool_result', tool_use_id: tool.id, content: `DITOLAK: buy ${pair} sudah dilakukan` });
          continue;
        }
        if (pair) sessionLocks.add(`buy_${pair}`);
      }
      if (tool.name === 'place_buy_order') {
        tool.input = { ...tool.input, _promptHash: promptHash, _templateVersion: PROMPT_VERSION };
        _logDecision({ verdict: 'approve', reasoning: tool.input.reasoning, callCount: iteration });
      }
      const inputStr = JSON.stringify(tool.input || {});
      logger.info(`[screener] Tool: ${tool.name}(${inputStr.length > 80 ? inputStr.slice(0, 80) + '…' : inputStr})`);
      let result;
      try {
        result = await executeTool(tool.name, tool.input || {}, 'SCREENER');
      } catch (err) {
        result = `Error: ${err.message}`;
      }
      logger.info(`[screener] Result: ${String(result).slice(0, 150)}`);
      toolResults.push({ type: 'tool_result', tool_use_id: tool.id, content: String(result) });
    }
    messages.push({ role: 'user', content: toolResults });
  }

  return 'SCREENER selesai.';
}

async function runAgent(role = 'GENERAL', userMessage = '', extraContext = '') {
  const config = getConfig();

  // SCREENER pakai flow hardcoded | tidak bergantung LLM untuk urutan tool calls
  if (role === 'SCREENER' && !userMessage) {
    return runScreenerDirect(config, extraContext);
  }

  const tools = getToolsForRole(role);
  const systemPrompt = buildSystemPrompt(role, extraContext);
  const sessionLocks = new Set();

  const messages = [];
  if (userMessage) {
    messages.push({ role: 'user', content: userMessage });
  } else {
    // Default trigger per role
    const defaultMessages = {
      SCREENER: 'Jalankan siklus screening. Cari pair terbaik dan deploy jika kondisi memenuhi kriteria.',
      MANAGER: 'Cek semua posisi aktif. Evaluasi apakah perlu exit atau tetap hold.',
      GENERAL: 'Siap menerima perintah.',
    };
    messages.push({ role: 'user', content: defaultMessages[role] || 'Mulai.' });
  }

  logger.info(`[agent] Menjalankan ${role} agent`);

  // Data sesi | simpan hasil candidates agar bisa di-inject ulang saat LLM looping
  const sessionData = {};
  // Tools yang tersedia per iterasi | bisa dikurangi setelah tool tertentu dipanggil
  let activeTools = [...tools];

  // Deduplication: catat tool+args yang sudah dipanggil agar tidak looping
  const calledToolKeys = new Map(); // key -> call count

  // BUG-06: counter untuk empty response berturut | cegah loop burns seluruh maxIterations
  let emptyResponseCount = 0;

  for (let iteration = 1; iteration <= config.maxIterations; iteration++) {
    logger.info(`[agent] Iterasi ${iteration}/${config.maxIterations}`);

    let response;
    try {
      response = await callLLM({ systemPrompt, messages, tools: activeTools, config });
    } catch (err) {
      logger.error(`[agent] LLM error: ${err.message}`);
      await sleep(2000);
      continue;
    }

    const { content = [], stop_reason } = response;
    if (!response.content || content.length === 0) {
      emptyResponseCount++;
      if (emptyResponseCount >= 3) {
        logger.error(`[agent] ${role} 3x empty response berturut | abort iterasi`);
        break;
      }
      logger.warn(`[agent] LLM response kosong (${emptyResponseCount}/3, stop_reason=${stop_reason}) | retry`);
      await sleep(1000);
      continue;
    }
    emptyResponseCount = 0; // reset saat ada response valid

    // Kumpulkan text dan tool_use dari response
    const textBlocks = content.filter((b) => b.type === 'text');
    const toolBlocks = content.filter((b) => b.type === 'tool_use');

    // Log text dari LLM
    for (const block of textBlocks) {
      if (block.text?.trim()) {
        const t = block.text;
        logger.info(`[agent] LLM: ${t.length > 200 ? t.slice(0, 200) + '…' : t}`);
      }
    }

    // Kalau tidak ada tool call, loop selesai
    if (!toolBlocks.length) {
      const finalText = textBlocks.filter((b) => b.text).map((b) => b.text).join('\n').trim();
      logger.info(`[agent] ${role} selesai${finalText ? `: ${finalText}` : ''}`);
      return finalText;
    }

    // Tambah assistant message ke history
    messages.push({ role: 'assistant', content });

    // Eksekusi semua tool call
    const toolResults = [];
    for (const tool of toolBlocks) {

      // ── Hard lock: get_top_candidates hanya boleh 1x per sesi SCREENER ──────
      if (role === 'SCREENER' && tool.name === 'get_top_candidates') {
        if (sessionLocks.has('get_top_candidates')) {
          // Seharusnya tidak tercapai karena tool sudah dihapus dari activeTools,
          // tapi jaga-jaga kalau model hallucinate tool call
          logger.warn('[agent] get_top_candidates dipanggil lagi | DIBLOKIR');
          const topPair = sessionData.topPair || 'XRP/IDR';
          toolResults.push({
            type: 'tool_result',
            tool_use_id: tool.id,
            content: `DITOLAK. Panggil get_technical_indicators({"pair":"${topPair}","timeframe":"1h"}) sekarang.`,
          });
          continue;
        }
        sessionLocks.add('get_top_candidates');
      }

      // ── Hard lock: get_technical_indicators maks 3x per sesi ────────────────
      if (role === 'SCREENER' && tool.name === 'get_technical_indicators') {
        sessionData.indicatorCount = (sessionData.indicatorCount || 0) + 1;
        if (sessionData.indicatorCount > 3) {
          logger.warn('[agent] get_technical_indicators >3x | DIBLOKIR');
          toolResults.push({
            type: 'tool_result',
            tool_use_id: tool.id,
            content: 'DITOLAK: sudah 3x get_technical_indicators. Tidak ada kandidat yang lolos. BERHENTI sekarang dan tulis kesimpulan.',
          });
          continue;
        }
      }

      // ── Deduplication: blokir tool+args yang persis sama dipanggil >2x ────────
      // Keyed by name+args agar tools yang sama dengan args berbeda tidak saling blokir
      const toolKey = `${tool.name}:${JSON.stringify(tool.input || {})}`;
      const callCount = (calledToolKeys.get(toolKey) || 0) + 1;
      calledToolKeys.set(toolKey, callCount);
      if (callCount > 2) {
        logger.warn(`[agent] ${tool.name} dipanggil ${callCount}x dengan args sama | DIBLOKIR, paksa text response`);
        toolResults.push({
          type: 'tool_result',
          tool_use_id: tool.id,
          content: `DITOLAK: tool ini sudah dipanggil ${callCount - 1}x dengan argumen yang sama dan hasilnya tidak berubah. Kamu HARUS memberikan jawaban teks sekarang berdasarkan data yang sudah kamu terima. Jangan panggil tool apapun lagi.`,
        });
        // Hapus tool dari activeTools hanya jika SEMUA arg-variant sudah >2x
        // (jangan blokir tool lain yang belum pernah dipanggil)
        continue;
      }

      // ── Hard lock: place_buy_order 1x per pair per sesi ──────────────────────
      if (tool.name === 'place_buy_order') {
        const pair = tool.input?.pair;
        if (pair && sessionLocks.has(`buy_${pair}`)) {
          logger.warn(`[agent] place_buy_order ${pair} di-lock dalam sesi ini`);
          toolResults.push({ type: 'tool_result', tool_use_id: tool.id, content: `DITOLAK: buy ${pair} sudah dilakukan dalam sesi ini` });
          continue;
        }
        if (pair) sessionLocks.add(`buy_${pair}`);
      }

      const agentInputStr = JSON.stringify(tool.input || {});
      logger.info(`[agent] Tool: ${tool.name}(${agentInputStr.length > 80 ? agentInputStr.slice(0, 80) + '…' : agentInputStr})`);

      let result;
      try {
        result = await executeTool(tool.name, tool.input || {}, role);
      } catch (err) {
        result = `Error: ${err.message}`;
        logger.error(`[agent] Tool ${tool.name} error: ${err.message}`);
      }

      // Simpan top pair dan hapus get_top_candidates dari tools aktif
      if (tool.name === 'get_top_candidates') {
        const match = String(result).match(/1\.\s+(\S+\/IDR)/);
        if (match && !sessionData.topPair) sessionData.topPair = match[1];
        // Hapus dari activeTools agar model tidak bisa memanggilnya lagi
        activeTools = activeTools.filter((t) => t.name !== 'get_top_candidates');
        logger.info(`[agent] get_top_candidates dihapus dari tools aktif | top pair: ${sessionData.topPair || '?'}`);
      }

      const agentResultStr = String(result);
      logger.info(`[agent] Tool result: ${agentResultStr}`);
      toolResults.push({ type: 'tool_result', tool_use_id: tool.id, content: String(result) });
    }

    // Tambah tool results ke history
    messages.push({ role: 'user', content: toolResults });
  }

  logger.warn(`[agent] ${role} mencapai batas iterasi ${config.maxIterations}`);
  return `Agent ${role} mencapai batas iterasi.`;
}

// ─── LLM Provider Health Tracker ─────────────────────────────────────────────
// Melacak kesehatan primary provider (SumoPod/custom).
// Saat primary gagal N kali berturut → tandai down, swap ke OpenRouter.
// Auto-recovery: izinkan retry primary setiap RETRY_INTERVAL_MS.

const _health = {
  primaryDown        : false,
  primaryDownSince   : null,
  consecutiveFailures: 0,
  FAILURE_THRESHOLD  : 3,
  RETRY_INTERVAL_MS  : 30 * 60 * 1000,  // 30 menit
};

let _agentNotifier = null;
function setAgentNotifier(fn) { _agentNotifier = fn; }

// Apakah primary harus di-skip untuk panggilan ini?
// Mengembalikan false saat sudah waktunya retry (tiap 30 menit) agar dicoba sekali.
function _isPrimaryDown() {
  if (!_health.primaryDown) return false;
  const elapsed = Date.now() - _health.primaryDownSince;
  if (elapsed >= _health.RETRY_INTERVAL_MS) return false;  // izinkan retry
  return true;
}

function _onPrimarySuccess() {
  if (_health.primaryDown) {
    logger.info('[agent] Primary LLM kembali normal, beralih kembali dari backup');
    _agentNotifier?.('✅ *[LLM]* Primary provider kembali normal — beralih kembali dari OpenRouter backup.');
  }
  _health.primaryDown         = false;
  _health.primaryDownSince    = null;
  _health.consecutiveFailures = 0;
}

// isProviderError: true = 5xx/timeout (tandai down), false = 429 rate limit (jangan tandai down)
function _onPrimaryFailure(isProviderError) {
  if (!isProviderError) return;  // rate limit tidak dihitung sebagai "down"
  _health.consecutiveFailures++;
  if (_health.consecutiveFailures >= _health.FAILURE_THRESHOLD) {
    const wasAlreadyDown = _health.primaryDown;
    _health.primaryDown      = true;
    _health.primaryDownSince = Date.now();  // reset window retry tiap kali gagal lagi
    if (!wasAlreadyDown) {
      const providerLabel = llmConfig.customBaseUrl
        ? new URL(llmConfig.customBaseUrl).hostname
        : 'Primary';
      logger.warn(`[agent] Primary LLM down (${_health.FAILURE_THRESHOLD}× gagal berturut) — swap ke OpenRouter backup`);
      _agentNotifier?.(
        `⚠️ *[LLM] Primary provider down!*\n` +
        `Provider: ${providerLabel}\n` +
        `Gagal: ${_health.FAILURE_THRESHOLD}× berturut-turut\n` +
        `Beralih ke OpenRouter sebagai backup. Auto-retry tiap 30 menit.`
      );
    }
  }
}

// ─── Helper: kirim ke OpenRouter sebagai fallback ────────────────────────────
// Coba OpenRouter dengan urutan: openrouterModel dulu, lalu fallbackModel jika berbeda.
async function _callOpenRouterFallback(body, openrouterModel, fallbackModel) {
  const fallbackKey = llmConfig.openrouterKey;
  if (!fallbackKey) {
    logger.warn('[agent] Fallback dilewati — OPENROUTER_API_KEY tidak dikonfigurasi');
    return null;
  }
  const url     = 'https://openrouter.ai/api/v1/chat/completions';
  const headers = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${fallbackKey}` };

  // Tahap 1: coba openrouterModel
  try {
    logger.warn(`[agent] Fallback ke OpenRouter: ${openrouterModel}`);
    const res = await axios.post(url, { ...body, model: openrouterModel }, { headers, timeout: 60000 });
    return parseOpenAIResponse(res.data);
  } catch (err1) {
    const s1 = err1?.response?.status;
    logger.error(`[agent] OpenRouter (${openrouterModel}) gagal | status: ${s1}`);

    // 429 = rate limit pada key yang sama → fallbackModel juga akan kena, langsung throw
    if (s1 === 429) throw err1;

    // Tahap 2: coba fallbackModel jika berbeda dari openrouterModel
    if (!fallbackModel || fallbackModel === openrouterModel) throw err1;
    try {
      logger.warn(`[agent] Last resort OpenRouter fallback: ${fallbackModel}`);
      const res2 = await axios.post(url, { ...body, model: fallbackModel }, { headers, timeout: 60000 });
      return parseOpenAIResponse(res2.data);
    } catch (err2) {
      const s2 = err2?.response?.status;
      logger.error(`[agent] OpenRouter fallback (${fallbackModel}) juga gagal | status: ${s2}`);
      throw err2;
    }
  }
}

async function callLLM({ systemPrompt, messages, tools, config }) {
  const useCustom     = !!llmConfig.customApiKey && !!llmConfig.customBaseUrl;
  const useOpenRouter = !!llmConfig.openrouterKey;
  const useLmStudio   = !!llmConfig.lmStudioUrl;

  if (!useCustom && !useOpenRouter && !useLmStudio) {
    throw new Error('Tidak ada LLM provider yang dikonfigurasi. Set LLM_API_KEY+LLM_BASE_URL, OPENROUTER_API_KEY, atau LM_STUDIO_BASE_URL di .env');
  }

  // Format request — sama untuk semua provider (OpenAI-compatible)
  const messagesWithSystem = [{ role: 'system', content: systemPrompt }, ...messages];
  const mappedTools = tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }));
  // Base body tanpa model — diisi per path
  const baseBody = {
    temperature: config.temperature,
    max_tokens : config.maxTokens,
    messages   : messagesWithSystem,
    ...(mappedTools.length ? { tools: mappedTools, tool_choice: 'auto' } : {}),
  };

  // ── Path A: SumoPod / custom provider ────────────────────────────────────
  if (useCustom) {
    const primaryDown   = _isPrimaryDown();
    const sumopodModel  = config.sumopodModel;
    const orModel       = config.openrouterModel;
    const fallback      = config.fallbackModel;

    if (primaryDown) {
      logger.warn('[agent] Primary LLM masih down — langsung ke OpenRouter backup');
      const result = await _callOpenRouterFallback(baseBody, orModel, fallback);
      if (result) return result;
      throw new Error('Primary LLM down dan OpenRouter backup tidak tersedia');
    }

    const primaryUrl     = `${llmConfig.customBaseUrl.replace(/\/+$/, '')}/chat/completions`;
    const primaryHeaders = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${llmConfig.customApiKey}` };
    const primaryBody    = { ...baseBody, model: sumopodModel };

    try {
      const res = await axios.post(primaryUrl, primaryBody, { headers: primaryHeaders, timeout: 60000 });
      _onPrimarySuccess();
      return parseOpenAIResponse(res.data);
    } catch (err) {
      const status  = err?.response?.status;
      const errBody = JSON.stringify(err?.response?.data || {}).slice(0, 300);
      logger.error(`[agent] Primary LLM error | status: ${status} | model: ${sumopodModel} | ${errBody}`);

      // 401: key SumoPod salah/expired — OpenRouter punya key sendiri, swap tetap bisa
      if (status === 401) {
        logger.warn('[agent] Primary LLM 401 (key invalid) — swap ke OpenRouter backup');
        _agentNotifier?.('⚠️ *[LLM] SumoPod key tidak valid (401)*\nPeriksa `LLM_API_KEY` di file `.env` — sementara beralih ke OpenRouter.');
        const result = await _callOpenRouterFallback(baseBody, orModel, fallback);
        if (result) return result;
        throw err;
      }

      // 4xx lain (403, 404, dll): config error model/endpoint — jangan swap
      if (status && status >= 400 && status < 500 && status !== 429) {
        throw err;
      }

      const isProviderError = !status || status >= 500;
      _onPrimaryFailure(isProviderError);

      if (status === 429) logger.warn('[agent] Primary rate limited (429) — fallback ke OpenRouter');

      const result = await _callOpenRouterFallback(baseBody, orModel, fallback);
      if (result) return result;
      throw err;
    }
  }

  // ── Path B: OpenRouter langsung (atau LM Studio) ──────────────────────────
  const baseUrl = useLmStudio && !useOpenRouter
    ? `${llmConfig.lmStudioUrl}/chat/completions`
    : 'https://openrouter.ai/api/v1/chat/completions';
  const apiKey  = useOpenRouter ? llmConfig.openrouterKey : null;
  const headers = {
    'Content-Type': 'application/json',
    ...(apiKey ? { 'Authorization': `Bearer ${apiKey}` } : {}),
  };

  // Coba openrouterModel, gagal → fallbackModel
  try {
    const res = await axios.post(baseUrl, { ...baseBody, model: config.openrouterModel }, { headers, timeout: 60000 });
    return parseOpenAIResponse(res.data);
  } catch (err) {
    const status  = err?.response?.status;
    const errBody = JSON.stringify(err?.response?.data || {}).slice(0, 300);
    logger.error(`[agent] LLM error | status: ${status} | model: ${config.openrouterModel} | ${errBody}`);

    if (!useOpenRouter) throw err; // LM Studio — tidak ada fallback
    // 401/403 = auth error → tidak ada gunanya coba model lain dengan key yang sama
    // 429 = rate limit → key yang sama, fallbackModel juga akan kena rate limit
    // 404 = model tidak ditemukan → fallbackModel mungkin ada, tetap coba
    if (status === 401 || status === 403 || status === 429) throw err;

    // Coba fallbackModel jika berbeda
    const fallback = config.fallbackModel;
    if (!fallback || fallback === config.openrouterModel) throw err;
    try {
      logger.warn(`[agent] OpenRouter fallback: ${fallback}`);
      const res2 = await axios.post(baseUrl, { ...baseBody, model: fallback }, { headers, timeout: 60000 });
      return parseOpenAIResponse(res2.data);
    } catch (err2) {
      logger.error(`[agent] OpenRouter fallback (${fallback}) juga gagal`);
      throw err2;
    }
  }
}

function parseOpenAIResponse(data) {
  const choice = data.choices?.[0];
  if (!choice) throw new Error('LLM response kosong');

  const msg = choice.message;
  if (!msg) throw new Error('LLM response tidak memiliki message field');
  const stop_reason = choice.finish_reason;

  // Convert ke format Anthropic-like untuk konsistensi internal
  const content = [];

  if (msg.content) {
    content.push({ type: 'text', text: msg.content });
  }

  if (msg.tool_calls?.length) {
    for (const tc of msg.tool_calls) {
      if (!tc.function) {
        logger.warn(`[agent] tool_call tanpa function field: ${JSON.stringify(tc)}`);
        continue;
      }
      let input = {};
      try {
        input = JSON.parse(tc.function.arguments || '{}');
      } catch {
        // Coba repair JSON
        try {
          input = JSON.parse((tc.function.arguments || '{}').replace(/,\s*}/, '}').replace(/,\s*]/, ']'));
        } catch {
          logger.warn(`[agent] Gagal parse tool args: ${tc.function.arguments}`);
        }
      }
      // tc.id bisa undefined dari beberapa OpenRouter model | generate fallback agar message history valid
      const toolId = tc.id || `tool_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      content.push({ type: 'tool_use', id: toolId, name: tc.function.name, input });
    }
  }

  return { content, stop_reason };
}

function getLLMStatus() {
  const useCustom     = !!llmConfig.customApiKey && !!llmConfig.customBaseUrl;
  const useOpenRouter = !!llmConfig.openrouterKey;
  const useLmStudio   = !!llmConfig.lmStudioUrl;
  const primaryDown   = _isPrimaryDown();
  const retryInMs     = primaryDown && _health.primaryDownSince
    ? Math.max(0, _health.RETRY_INTERVAL_MS - (Date.now() - _health.primaryDownSince))
    : null;
  return {
    primary: {
      type      : useCustom ? 'custom' : useOpenRouter ? 'openrouter' : useLmStudio ? 'lmstudio' : 'none',
      baseUrl   : useCustom ? llmConfig.customBaseUrl : useOpenRouter ? 'https://openrouter.ai/api/v1' : (llmConfig.lmStudioUrl || null),
      configured: useCustom || useOpenRouter || useLmStudio,
      down      : primaryDown,
      consecutiveFailures: _health.consecutiveFailures,
      downSince : _health.primaryDownSince,
      retryInMs,
    },
    backup: {
      configured: useCustom && useOpenRouter,  // backup hanya relevan kalau primary = custom
      type      : (useCustom && useOpenRouter) ? 'openrouter' : 'none',
    },
  };
}


module.exports = { runAgent, runCommandDirect, setAgentNotifier, getLLMStatus };
