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

// ─── Veto scope parser ────────────────────────────────────────────────────────
// Hanya token scope yang diparsing — summary dianggap opaque telemetry text.
// Scope → cascade: apakah veto ini pair-local (cascade OK) atau market-wide (stop cascade).
function _parseVetoScope(text) {
  const match   = text.match(/^VETO:\s*([a-z_]+)/im);
  const scope   = match ? match[1].toLowerCase() : 'unclear_setup';
  const cascade = ['pair_specific', 'unclear_setup', 'liquidity_risk'].includes(scope);
  return { scope, cascade };
}

// ─── SCREENER: hardcoded data collection, LLM hanya untuk keputusan ──────────
async function runScreenerDirect(config, extraContext = '') {
  const { detectMarketRegime, getIndicators, formatIndicatorsForLLM } = require('./tools/indicators');
  const { getBTCFundingRate } = require('./tools/sentiment');
  const { getPairStatsRecent } = require('./lessons');

  const cycleStartMs  = Date.now();
  const timing        = { preStep: 0, candidates: 0, indicators: 0, rules: 0, llm: 0, execution: 0 };
  let llmCallCount    = 0;
  let cascadeDepth    = 0; // ci value at approve/exhaust (0=primary approved, 1=fallback#1, ...)
  let indicatorPairs  = 0;
  const _logTEarly = (exit) => logger.info(
    `[screener_timing] exit=${exit}` +
    ` | preStepMs=${timing.preStep}` +
    ` | candidatesMs=${timing.candidates}` +
    ` | indicatorsMs=${timing.indicators}` +
    ` | indicatorPairs=${indicatorPairs}` +
    ` | rulesMs=${timing.rules}` +
    ` | totalMs=${Date.now() - cycleStartMs}`
  );

  // ── Pre-step: paralel | regime 1D + BTC 1H momentum + funding rate (optional)
  const { getConfig } = require('./config');
  const fundingOn = !!getConfig().enableFundingRate;
  logger.info(`[screener] Pre-step: regime, BTC 1H${fundingOn ? ', funding rate' : ''}`);
  const _preT = Date.now();
  const [regimeResult, btc1hResult, fundingResult] = await Promise.allSettled([
    detectMarketRegime('BTC/IDR'),
    getIndicators('BTC/IDR', '1h'),
    getBTCFundingRate(),  // sudah self-aware feature flag (return null bila disabled)
  ]);
  timing.preStep = Date.now() - _preT;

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

  // Pengecualian RS vs BTC + mean reversion hanya jika crashGuardRelStrengthEnabled
  // (default OFF — audit historis tidak mendukung, lihat 06-entry-setup-evidence.md).
  const crashExOn = !!config.crashGuardRelStrengthEnabled;
  let btcCrashActive = false;
  if (btc1hCrash) {
    const info = `RSI=${btc1h.rsi.toFixed(1)}, MA=${btc1h.maSignal}, MACD=${btc1h.macd?.trend || 'N/A'}`;
    if (!crashExOn) {
      logger.warn(`[screener] BTC 1H crash guard aktif (${info}) | semua entry diblokir`);
      _logTEarly('btc_crash');
      return `SCREENER skip: BTC/IDR 1H downtrend kuat (${info}). Entry semua pair ditahan | tunggu BTC stabil.`;
    }
    btcCrashActive = true;
    logger.warn(`[screener] BTC 1H crash guard aktif (${info}) | pengecualian RS/%B aktif, filter per pair`);
  }
  if (fundingBlock) {
    logger.warn(`[screener] Funding rate block aktif (${funding.ratePercent}) | risiko long squeeze tinggi`);
    _logTEarly('funding_block');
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
  const _candT = Date.now();
  try {
    candidatesRaw = await executeTool('get_top_candidates', { limit: 5, regime1D: regime.regime }, 'SCREENER');
  } catch (err) {
    timing.candidates = Date.now() - _candT;
    logger.error(`[screener] get_top_candidates gagal: ${err.message}`);
    _logTEarly('candidates_error');
    return 'Gagal ambil kandidat.';
  }
  timing.candidates = Date.now() - _candT;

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
    _logTEarly('no_candidates');
    return `Tidak ada kandidat: ${reason}.`;
  }

  // Langkah 2: ambil indikator 1H dan 4H untuk tiap pair
  logger.info(`[screener] Langkah 2: ambil indikator 1H+4H untuk ${topPairs.join(', ')}`);
  indicatorPairs = topPairs.length;
  const indicatorResults = [];
  const _indT = Date.now();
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
  timing.indicators = Date.now() - _indT;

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

  const _ruleT = Date.now();
  const { evaluateEntrySetup, crashGuardException } = require('./utils/entrySetup');

  function _barFromInd(ind) {
    if (!ind || ind.error) return null;
    return {
      regime: ind.pairRegime,
      percentB: ind.percentB,
      stochK: ind.stochRsi?.k,
      stochD: ind.stochRsi?.d,
      rsi: ind.rsi,
      retLookback: ind.ret6h,
      ret12: ind.ret12h,
      maSignal: ind.maSignal === 'N/A' ? null : ind.maSignal,
      close: ind.lastClose,
      ma20: ind.ma20,
      macdHist: ind.macd?.histogram,
    };
  }

  const scored = indicatorResults.map(({ pair, ind1h, ind4h }) => ({
    pair, ind1h, ind4h, entryScore: calcEntryScore(ind1h, ind4h),
  }));

  scored.forEach(({ pair, entryScore, ind1h }) => {
    const setupBits = [];
    if (ind1h && !ind1h.error) {
      if (ind1h.pairRegime) setupBits.push(`rezim=${ind1h.pairRegime}`);
      if (ind1h.percentB != null) setupBits.push(`%B=${ind1h.percentB.toFixed(2)}`);
      if (ind1h.stochRsi?.k != null) setupBits.push(`K=${ind1h.stochRsi.k.toFixed(1)}`);
      if (ind1h.ret6h != null) setupBits.push(`6h=${(ind1h.ret6h * 100).toFixed(1)}%`);
    }
    logger.info(`[screener] ${pair} score: ${entryScore.total}/${entryScore.max} | ${entryScore.breakdown.join(', ')}${setupBits.length ? ' | ' + setupBits.join(' ') : ''}`);
  });

  const btcBar = _barFromInd(btc1h);

  const afterSetup = scored.filter((row) => {
    if (btcCrashActive) {
      const ex = crashGuardException(_barFromInd(row.ind1h) || {}, btcBar, config);
      if (!ex.allow) {
        logger.info(`[screener] ${row.pair} ditolak crash guard (tidak lolos RS/mean-reversion: ${ex.reason})`);
        return false;
      }
      logger.info(`[screener] ${row.pair} lolos pengecualian crash guard (${ex.reason})`);
    }
    const ev = evaluateEntrySetup(_barFromInd(row.ind1h) || {}, config);
    if (row.ind1h && !row.ind1h.error && (config.entrySetupEnabled || ev.skipped)) {
      logger.info(`[screener] ${row.pair} setup: ${ev.reasons.join('; ')}`);
    }
    if (!ev.ok) {
      logger.info(`[screener] ${row.pair} ditolak entry setup: ${ev.blockedBy.join(', ')} | ${ev.reasons.join('; ')}`);
      return false;
    }
    return true;
  });

  const qualified = afterSetup
    .filter(({ entryScore }) => entryScore.total >= threshold)
    .sort((a, b) => b.entryScore.total - a.entryScore.total);
  timing.rules = Date.now() - _ruleT;

  if (!qualified.length) {
    const summary = scored.map(({ pair, entryScore }) => `${pair}:${entryScore.total}pts`).join(' | ');
    logger.info(`[screener] Tidak ada pair lolos rule engine (threshold ${threshold}) | skip`);
    _logTEarly('no_qualified');
    return `SCREENER skip: tidak ada kandidat yang memenuhi skor entry (threshold: ${threshold}/15). [${summary}]`;
  }

  // ── Langkah 4: LLM veto check dengan fallback cascade ───────────────────────
  const MAX_CASCADE  = 3;
  const systemPrompt = buildSystemPrompt('SCREENER', extraContext);
  const tools        = getToolsForRole('SCREENER').filter((t) => t.name === 'place_buy_order');

  const crypto         = require('crypto');
  const promptHash     = crypto.createHash('sha256').update(systemPrompt).digest('hex').slice(0, 8);
  const cycleId        = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  const allCandidatesJ = JSON.stringify(qualified.map((q) => ({ pair: q.pair, score: q.entryScore.total })));
  const _logT = (extra = '') => logger.info(
    `[screener_timing] cycle=${cycleId}` +
    ` | preStepMs=${timing.preStep}` +
    ` | candidatesMs=${timing.candidates}` +
    ` | indicatorsMs=${timing.indicators}` +
    ` | indicatorPairs=${indicatorPairs}` +
    ` | rulesMs=${timing.rules}` +
    ` | llmMs=${timing.llm}` +
    ` | llmCalls=${llmCallCount}` +
    ` | cascadeDepth=${cascadeDepth}` +
    ` | executionMs=${timing.execution}` +
    ` | totalMs=${Date.now() - cycleStartMs}` +
    (extra ? ` | ${extra}` : '')
  );

  function _logDecision({ candidatePair, candidateScore, verdict, reasoning = null, vetoScope = null, vetoSummary = null, errorType = null, callCount = 1, cascadeIndex = 0 }) {
    const rowId = `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    try {
      insertScreenerDecision({
        id: rowId, cycleId,
        candidatePair, candidateScore, allCandidates: allCandidatesJ,
        verdict,
        reasoning    : reasoning    ? String(reasoning).slice(0, 500)    : null,
        vetoScope,
        vetoSummary  : vetoSummary  ? String(vetoSummary).slice(0, 200)  : null,
        errorType    : errorType    ? String(errorType).slice(0, 200)    : null,
        llmCallCount : callCount,
        promptHash, templateVersion: PROMPT_VERSION,
        cascadeIndex,
      });
    } catch (e) {
      logger.warn(`[agent] screener_decision log gagal: ${e.message}`);
    }
  }

  let lastReturn      = 'SCREENER selesai.';
  let cascadeComplete = false;
  let prevVeto        = null; // { pair, scope, summary } — context minimal untuk kandidat berikutnya

  for (let ci = 0; ci < Math.min(qualified.length, MAX_CASCADE) && !cascadeComplete; ci++) {
    const candidate = qualified[ci];
    // HINDARI: WR < 40% | pakai minimum deployment, bukan score-based
    const kelly     = _kellySuggest(candidate.pair);
    const amount    = kelly?.label === 'HINDARI'
      ? (config.minDeploymentIDR || Math.round(config.maxDeploymentIDR * 0.5))
      : (kelly?.amount ?? _scoreToAmount(candidate.entryScore.total, config));
    const kellyInfo = kelly
      ? `Kelly: ${kelly.label} (WR ${(kelly.wr * 100).toFixed(0)}%, n=${kelly.n}, dampener=${kelly.dampener})`
      : 'Kelly: belum cukup data historis';
    const fundingLine = funding
      ? `Funding Rate BTC: ${funding.ratePercent} (${funding.signal}) | ${funding.advice}`
      : '';

    // Context minimal: hanya pair, scope, satu baris — hindari anchoring terlalu kuat
    const cascadeCtx = prevVeto
      ? `\nCASCADE: ${prevVeto.pair} diveto [${prevVeto.scope}]: "${prevVeto.summary}". Evaluasi kandidat alternatif.\n`
      : '';

    const vetoPrompt = `PAIR LOLOS RULE ENGINE | VETO CHECK${ci > 0 ? ` (CASCADE #${ci + 1})` : ''}
${cascadeCtx}
Pair   : ${candidate.pair}
Skor   : ${candidate.entryScore.total}/${candidate.entryScore.max} (threshold: ${threshold})
Sinyal : ${candidate.entryScore.breakdown.join(' | ')}
Regime : ${regime.regime} | ${regime.reason}
${fundingLine}
${kellyInfo} → amount: Rp ${amount.toLocaleString('id-ID')}

INDIKATOR 1H:
${candidate.ind1h && !candidate.ind1h.error ? formatIndicatorsForLLM(candidate.ind1h) : '1H: N/A'}

INDIKATOR 4H:
${candidate.ind4h && !candidate.ind4h.error ? formatIndicatorsForLLM(candidate.ind4h) : '4H: N/A'}

TUGASMU (pilih salah satu):
1. Ada alasan kontekstual/fundamental untuk TIDAK entry? → tulis "VETO: [scope] | [ringkasan]" dan BERHENTI.
   scope wajib salah satu: pair_specific | unclear_setup | liquidity_risk | market_condition | data_quality
2. Tidak ada keberatan → LANGSUNG panggil place_buy_order:
   - pair: "${candidate.pair}"
   - amount_idr: ${amount}
   - reasoning: jelaskan sinyal yang terlihat (min 20 karakter)
   JANGAN isi stop_loss_percent atau take_profit_percent.`;

    const messages     = [{ role: 'user', content: vetoPrompt }];
    const sessionLocks = new Set();
    let toolExecuted   = false;

    logger.info(`[screener] Langkah 4: LLM veto check | ${candidate.pair} (score ${candidate.entryScore.total}/${candidate.entryScore.max})${ci > 0 ? ` [cascade #${ci + 1}]` : ''}`);
    cascadeDepth = ci;

    for (let iteration = 1; iteration <= 2; iteration++) {
      let response;
      const _llmCallT = Date.now();
      try {
        llmCallCount++;
        response = await callLLM({ systemPrompt, messages, tools, config });
        timing.llm += Date.now() - _llmCallT;
      } catch (err) {
        timing.llm += Date.now() - _llmCallT;
        logger.error(`[screener] LLM error iterasi ${iteration}: ${err.message}`);
        const isRateLimit = err?.response?.status === 429;
        if (isRateLimit) {
          logger.warn('[screener] LLM rate limited (429) — skip cycle, coba lagi di screener berikutnya');
          _logDecision({ candidatePair: candidate.pair, candidateScore: candidate.entryScore.total, verdict: 'skip_rate_limit', errorType: '429 rate limited', callCount: iteration, cascadeIndex: ci });
          _logT('exit=rate_limit');
          return 'SCREENER skip: LLM rate limited, coba lagi di cycle berikutnya';
        }
        if (iteration >= 2) {
          _logDecision({ candidatePair: candidate.pair, candidateScore: candidate.entryScore.total, verdict: 'error', errorType: err.message, callCount: iteration, cascadeIndex: ci });
          _logT('exit=llm_error');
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

      // Text-only response: veto (jika belum ada tool) atau konfirmasi post-eksekusi
      if (!toolBlocks.length) {
        const finalText = textBlocks.filter((b) => b.text).map((b) => b.text.trim()).join('\n').trim();

        if (toolExecuted) {
          // Konfirmasi setelah place_buy_order — bukan veto, cascade sudah selesai
          lastReturn = finalText || lastReturn;
          cascadeComplete = true;
          break;
        }

        // Actual veto
        const vetoInfo    = _parseVetoScope(finalText);
        const vetoSummary = finalText.replace(/^VETO:\s*[a-z_]+\s*[|:]?\s*/i, '').slice(0, 200);

        logger.info(`[screener] VETO ${candidate.pair}: scope=${vetoInfo.scope} | ${vetoSummary.slice(0, 100)}`);
        _logDecision({ candidatePair: candidate.pair, candidateScore: candidate.entryScore.total, verdict: 'veto', reasoning: finalText, vetoScope: vetoInfo.scope, vetoSummary, callCount: iteration, cascadeIndex: ci });
        lastReturn = finalText;

        if (!vetoInfo.cascade) {
          logger.info(`[screener] Cascade stop: scope=${vetoInfo.scope} (market-wide) — tidak cascade ke kandidat lain`);
          cascadeComplete = true;
        } else {
          const remaining = Math.min(qualified.length, MAX_CASCADE) - ci - 1;
          if (remaining <= 0) {
            logger.info(`[screener] Cascade exhausted: ${ci + 1} kandidat dievaluasi, semua diveto`);
          } else {
            prevVeto = { pair: candidate.pair, scope: vetoInfo.scope, summary: vetoSummary };
            logger.info(`[screener] Cascade lanjut: ${candidate.pair} [${vetoInfo.scope}] → ${qualified[ci + 1].pair} (#${ci + 2})`);
          }
        }
        break; // keluar retry loop
      }

      // Tool call | LLM memilih EXECUTE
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
          tool.input = {
            ...tool.input,
            _promptHash       : promptHash,
            _templateVersion  : PROMPT_VERSION,
            _screenerCycleId  : cycleId,
            _candidateRank    : ci + 1,                    // 1-indexed: primary=1, fallback=2,3
            _ruleScore        : candidate.entryScore.total,
          };
          _logDecision({ candidatePair: candidate.pair, candidateScore: candidate.entryScore.total, verdict: 'approve', reasoning: tool.input.reasoning, cascadeIndex: ci, callCount: iteration });
          const depthLabel = ci === 0 ? 'primary' : `cascade depth=${ci}`;
          logger.info(`[screener] Approved (${depthLabel}): ${candidate.pair}`);
          toolExecuted    = true;
          cascadeComplete = true;
        }
        const inputStr = JSON.stringify(tool.input || {});
        logger.info(`[screener] Tool: ${tool.name}(${inputStr.length > 80 ? inputStr.slice(0, 80) + '…' : inputStr})`);
        let result;
        try {
          const _execT = Date.now();
          result = await executeTool(tool.name, tool.input || {}, 'SCREENER');
          if (tool.name === 'place_buy_order') timing.execution = Date.now() - _execT;
        } catch (err) {
          result = `Error: ${err.message}`;
        }
        logger.info(`[screener] Result: ${String(result).slice(0, 150)}`);
        toolResults.push({ type: 'tool_result', tool_use_id: tool.id, content: String(result) });
      }
      messages.push({ role: 'user', content: toolResults });
    }
  }

  _logT();
  return lastReturn;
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
  // Jika LLM_API_KEY + LLM_BASE_URL diset → pakai SumoPod, OpenRouter diabaikan
  if (useCustom) {
    const url     = `${llmConfig.customBaseUrl.replace(/\/+$/, '')}/chat/completions`;
    const headers = { 'Content-Type': 'application/json', 'Authorization': `Bearer ${llmConfig.customApiKey}` };
    try {
      const res = await axios.post(url, { ...baseBody, model: config.sumopodModel }, { headers, timeout: 60000 });
      return parseOpenAIResponse(res.data);
    } catch (err) {
      const status   = err?.response?.status;
      const errBody  = JSON.stringify(err?.response?.data || {}).slice(0, 300);
      logger.error(`[agent] SumoPod error | status: ${status} | model: ${config.sumopodModel} | ${errBody}`);

      // Network error (timeout/ECONNREFUSED) → tidak ada response, langsung throw
      if (!err?.response) throw err;
      // 401/403 = auth error, 429 = rate limit → key sama, fallback tidak ada gunanya
      if (status === 401 || status === 403 || status === 429) throw err;

      // 404/5xx → coba sumopodFallbackModel jika dikonfigurasi
      const fallback = config.sumopodFallbackModel;
      if (!fallback || fallback === config.sumopodModel) throw err;
      try {
        logger.warn(`[agent] SumoPod fallback: ${fallback}`);
        const res2 = await axios.post(url, { ...baseBody, model: fallback }, { headers, timeout: 60000 });
        return parseOpenAIResponse(res2.data);
      } catch (err2) {
        logger.error(`[agent] SumoPod fallback (${fallback}) juga gagal`);
        throw err2;
      }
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
    // Network error (timeout/ECONNREFUSED) → tidak ada response, langsung throw
    if (!err?.response) throw err;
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

module.exports = { runAgent, runCommandDirect };
