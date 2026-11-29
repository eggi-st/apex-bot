const exchange = require('./exchange');
const db = require('../utils/db');
const screening = require('./screening');
const { getIndicators, formatIndicatorsForLLM, calcAtrSlTp } = require('./indicators');
const { getFearGreedIndex, getOrderbookDepth, formatSentimentForLLM } = require('./sentiment');
const { setupGrid, closeGrid, getActiveGrids, getGridSummary } = require('./grid');
const { getConfig, updateConfig, isDryRun } = require('../config');
const state = require('../state');
const decisionLog = require('../decision-log');
const lessons = require('../lessons');
const { formatIDR, formatPercent } = require('../utils/number');
const { idrCaption } = require('../utils/virtualBalance');
const { resolveExitConfig } = require('../utils/resolveExitConfig');
const { feeTypeFromOrder, breakEvenPercent, feeSummaryText, calcFeeAdjustedPnl, RATES } = require('../utils/fees');
const logger = require('../utils/logger');

// Notify telegram (lazy-loaded agar tidak circular dependency)
let telegramNotify = null;
function setTelegramNotify(fn) { telegramNotify = fn; }

// Cooldown untuk alert berulang | hindari spam Telegram saat screener loop
const _alertCooldown = new Map(); // key → last alert timestamp
function _canAlert(key, cooldownMs = 3600000) {
  const last = _alertCooldown.get(key) || 0;
  if (Date.now() - last < cooldownMs) return false;
  _alertCooldown.set(key, Date.now());
  return true;
}

async function executeTool(name, args, role) {
  const config = getConfig();

  switch (name) {
    case 'get_market_summary': {
      const ticker = await exchange.getTicker(args.pair);
      const ob = await exchange.getOrderBook(args.pair);
      return [
        `Market Summary: ${args.pair}`,
        `Harga terakhir: ${formatIDR(ticker.last)}`,
        `Buy: ${formatIDR(ticker.buy)} | Sell: ${formatIDR(ticker.sell)}`,
        `High 24h: ${formatIDR(ticker.high)} | Low 24h: ${formatIDR(ticker.low)}`,
        `Volume 24h: ${formatIDR(ticker.volume)}`,
        `Spread: ${(ob.spread * 100).toFixed(3)}%`,
      ].join('\n');
    }

    case 'get_technical_indicators': {
      const ind = await getIndicators(args.pair, args.timeframe || '1h');
      return formatIndicatorsForLLM(ind);
    }

    case 'discover_pairs': {
      const pairs = await screening.discoverPairs(args);
      if (!pairs || !pairs.length) return 'Tidak ada pair yang memenuhi kriteria.';
      return `Ditemukan ${pairs.length} pair: ${pairs.map((p) => p.pair).join(', ')}`;
    }

    case 'get_top_candidates': {
      const candidates = await screening.getTopCandidates(args.limit || 5, args.regime1D || null);
      return screening.formatCandidatesForLLM(candidates);
    }

    case 'get_my_positions': {
      const positions = state.getPositions().filter((p) => p.status === 'active');
      if (!positions.length) return 'Tidak ada posisi aktif saat ini.';

      return positions.map((p) => {
        const pnlColor = p.pnlPercent >= 0 ? '+' : '';
        return [
          `${p.pair} [${p.strategy}]`,
          `Entry: ${formatIDR(p.entryPrice)} | Sekarang: ${formatIDR(p.currentPrice || p.entryPrice)}`,
          `P&L: ${pnlColor}${formatPercent(p.pnlPercent)} (${pnlColor}${formatIDR(p.pnlIDR || 0)})`,
          `SL: ${formatPercent(p.stopLoss)} | TP: ${formatPercent(p.takeProfit)}`,
          `Hold: ${((Date.now() - new Date(p.entryTime).getTime()) / 3600000).toFixed(1)} jam`,
        ].join(' | ');
      }).join('\n');
    }

    case 'get_balance': {
      const bal = await exchange.getBalance();
      const coinLines = Object.entries(bal.coins)
        .filter(([, v]) => v.available > 0)
        .map(([k, v]) => `  ${k}: ${v.available} (frozen: ${v.frozen})`);
      const idrLine = bal.virtual
        ? `${idrCaption(bal)} tersedia: ${formatIDR(bal.idr)}`
        : `IDR tersedia: ${formatIDR(bal.idr)}`;
      return [idrLine, ...coinLines].join('\n');
    }

    case 'place_buy_order': {
      // BUG-FIX | guard args null/invalid supaya tidak crash di property access
      if (!args || typeof args !== 'object') {
        return 'DITOLAK: args tidak valid (null atau bukan object)';
      }
      // Safety gates
      if (state.isDailyLossLimitHit(config.dailyLossLimitIDR)) {
        return `DITOLAK: Batas kerugian harian ${formatIDR(config.dailyLossLimitIDR)} sudah tercapai (loss hari ini: ${formatIDR(Math.abs(state.getDailyLoss()))}). Entry baru diblokir sampai besok.`;
      }
      if (state.isStoplossGuardActive(config.stoplossGuardMaxHits ?? 3, config.stoplossGuardWindowHours || 1)) {
        const g = state.getStoplossGuardStatus(config.stoplossGuardMaxHits ?? 3, config.stoplossGuardWindowHours || 1);
        if (_canAlert('stoploss_guard')) {
          telegramNotify?.(`⚠️ StoplossGuard aktif!\n${g.hits} Stop Loss dalam ${g.windowHours} jam terakhir.\nEntry baru diblokir sementara | pasar mungkin volatile.`);
        }
        return `DITOLAK: StoplossGuard aktif | ${g.hits} SL hit dalam ${g.windowHours} jam terakhir (maks: ${g.maxHits}). Entry baru diblokir sementara.`;
      }
      // Equity Curve Protection | di-bypass di dry-run karena:
      //   1. Tidak ada uang real yang dilindungi.
      //   2. Tujuan dry-run = eksperimen bebas, protection malah jadi rintangan.
      //   3. Equity peak dari sesi simulasi sebelumnya tidak reflective.
      // User yang sengaja mau test protection di dry-run bisa override:
      //   user-config.json → "equityCurveCheckInDryRun": true
      const enforceEquityCheck = !isDryRun || config.equityCurveCheckInDryRun;
      if (config.equityCurveDrawdownLimit > 0 && enforceEquityCheck) {
        try {
          const balForEq = await exchange.getBalance();
          state.recordEquityPeak(balForEq.idr);
          if (state.isEquityCurveDown(balForEq.idr, config.equityCurveDrawdownLimit)) {
            const { peak } = state.getEquityCurveStatus();
            const equityNow = state.getTotalEquity(balForEq.idr);
            const drawdownPct = ((peak - equityNow) / peak * 100).toFixed(1);
            if (_canAlert('equity_curve')) {
              telegramNotify?.(
                `🚨 Equity Curve Protection aktif!\n` +
                `Drawdown: ${drawdownPct}% dari peak ${formatIDR(peak)}\n` +
                `Equity sekarang: ${formatIDR(equityNow)} (IDR ${formatIDR(balForEq.idr)} + koin)\n` +
                `Entry baru diblokir. Butuh recovery manual.`
              );
            }
            return `DITOLAK: Equity curve protection | total equity turun ${drawdownPct}% dari peak ${formatIDR(peak)}. Entry diblokir, butuh recovery manual.`;
          }
        } catch { /* non-fatal */ }
      }
      const positions = state.getPositions().filter((p) => p.status === 'active');
      if (positions.some((p) => p.pair === args.pair)) {
        return `DITOLAK: ${args.pair} sudah memiliki posisi aktif`;
      }
      if (positions.length >= config.maxPositions) {
        return `DITOLAK: Sudah ada ${positions.length} posisi aktif (maks: ${config.maxPositions})`;
      }

      // ── Korelasi check | jangan buka 2 posisi di grup pair yang sama ────────
      const corrGroups = config.correlationGroups || [];
      const maxPerGroup = config.maxPerCorrelationGroup ?? 1;
      for (const group of corrGroups) {
        if (!group.includes(args.pair)) continue;
        const existing = positions.filter((p) => group.includes(p.pair));
        if (existing.length >= maxPerGroup) {
          return `DITOLAK: Korelasi tinggi | sudah ada posisi ${existing.map((p) => p.pair).join(', ')} di grup yang sama dengan ${args.pair}`;
        }
      }

      if (state.isLocked(args.pair)) {
        return `DITOLAK: ${args.pair} sudah di-lock dalam sesi ini`;
      }
      if (state.isInCooldown(args.pair)) {
        return `DITOLAK: ${args.pair} masih dalam cooldown`;
      }
      if (args.amount_idr > config.maxDeploymentIDR) {
        return `DITOLAK: Amount ${formatIDR(args.amount_idr)} melebihi batas ${formatIDR(config.maxDeploymentIDR)}`;
      }

      // ── Max Portfolio Exposure ────────────────────────────────────────────
      // Blokir entry baru jika total deployed sudah melebihi threshold equity.
      // Altcoin sering highly correlated → banyak posisi = 1 bet besar.
      // Di dry run: skip — equity real bisa sangat kecil (saldo IDR kosong) dan tidak ada uang nyata bergerak.
      if (config.maxPortfolioExposurePct > 0 && !isDryRun) {
        try {
          const balForExp  = await exchange.getBalance();
          const equity     = state.getTotalEquity(balForExp.idr);
          if (equity > 0) {
            const activePos      = state.getPositions().filter((p) => p.status === 'active');
            const totalDeployed  = activePos.reduce((s, p) => s + (p.amountIDR || 0), 0);
            const thisDeploy     = args.amount_idr; // pre-sizing estimate (deploymentIDR belum dihitung di sini)
            const afterDeploy    = (totalDeployed + thisDeploy) / equity;
            if (afterDeploy > config.maxPortfolioExposurePct) {
              return (
                `DITOLAK: Max portfolio exposure ${(config.maxPortfolioExposurePct * 100).toFixed(0)}% terlampaui. ` +
                `Deployed: ${formatIDR(totalDeployed)} + ${formatIDR(thisDeploy)} = ` +
                `${(afterDeploy * 100).toFixed(1)}% dari equity ${formatIDR(equity)}.`
              );
            }
          }
        } catch (err) {
          logger.warn(`[executor] Max exposure check gagal (non-fatal): ${err.message}`);
        }
      }
      if (!args.reasoning || args.reasoning.length < 20) {
        return `DITOLAK: reasoning wajib diisi minimal 20 karakter`;
      }

      // ── Tentukan order type & limit price ─────────────────────────────────
      // Prioritas: (1) eksplisit dari args, (2) auto-limit via config, (3) market.
      // Auto-limit: fetch ticker dulu, pakai ask × (1 + slipCap) sebagai price cap.
      // Ini mencegah slippage di book tipis tanpa risiko order tidak terisi |
      // karena price ≥ ask, order hampir selalu fill seketika.
      let orderType   = args.order_type || null;
      let limitPrice  = args.limit_price || null;
      let buyFeeType  = 'taker'; // limit di-ask = taker fill; selalu taker untuk akurasi biaya

      // Fetch ticker SEBELUM order | dipakai untuk limit price DAN entryPrice nanti.
      // Pakai getFreshTicker (bypass cache 5 menit) agar limit price akurat saat entry.
      let ticker;
      try {
        ticker = await exchange.getFreshTicker(args.pair);
      } catch (tickerErr) {
        logger.warn(`[executor] getFreshTicker pra-order gagal: ${tickerErr.message} | fallback ke market order`);
        ticker = null;
      }

      if (!orderType) {
        // Auto-limit jika: config aktif, ticker berhasil, ask valid
        if (config.limitOrderEntry && ticker && ticker.sell > 0) {
          orderType  = 'limit';
          const cap  = 1 + (config.limitOrderSlipCap || 0.003);
          limitPrice = parseFloat((ticker.sell * cap).toFixed(8));
          logger.info(`[executor] Auto limit-order entry: ${args.pair} @ ${formatIDR(limitPrice)} (ask ${formatIDR(ticker.sell)} × ${cap})`);
        } else {
          orderType = 'market';
        }
      }

      // Validasi effective TP floor harus di atas break-even biaya trading.
      // Saat ATR aktif: runtime menggunakan ATR-computed TP (pos.takeProfit),
      // bukan config.takeProfit flat. Validasi pakai effective floor yang sesuai:
      //   ATR aktif  → atrTpMin (minimum ATR TP yang mungkin dihasilkan)
      //   ATR nonaktif → config.takeProfit (flat value yang akan dipakai)
      const sellFeeType = 'taker'; // exit biasanya market
      const minProfit = breakEvenPercent(buyFeeType, sellFeeType);
      const effectiveTpFloor = config.atrDynamicSlTp
        ? (config.atrTpMin ?? config.takeProfit)
        : config.takeProfit;
      if (effectiveTpFloor <= minProfit) {
        return `DITOLAK: TP floor ${formatPercent(effectiveTpFloor)} tidak cukup menutupi biaya trading. Minimum: ${formatPercent(minProfit, 4)} (${feeSummaryText(buyFeeType, sellFeeType)})`;
      }

      const bal = await exchange.getBalance();

      // ── Equity-based position sizing ──────────────────────────────────────
      // Hitung deployment dari: equity × riskPct / abs(SL_efektif).
      // Pair volatile → SL lebih lebar (dari ATR atau profil) → deploy lebih kecil.
      // Pair smooth   → SL lebih ketat → deploy lebih besar.
      // Pre-fetch indicator (cache-hit jika screener baru jalan) untuk ATR proxy.
      // Di-clamp ke [minDeploymentIDR, maxDeploymentIDR] sebagai safety net.
      let deploymentIDR = args.amount_idr;
      {
        const catCfgSizing   = resolveExitConfig(args.pair, config);
        const proxyPrice     = ticker?.last || ticker?.sell || 0;

        // Pre-fetch ATR (cached 5 menit — hampir selalu instant)
        let preAtr = null;
        if ((config.equityBasedSizing && config.riskPerTradePct > 0) || config.atrChaosMultiplier > 0) {
          try {
            const preInd = await getIndicators(args.pair, '1h');
            preAtr = preInd?.atr ?? null;
          } catch { /* non-fatal */ }
        }

        // SL efektif: pakai ATR-based jika aktif, fallback ke profil/global
        let sizingSl = catCfgSizing.stopLoss || config.stopLoss || -0.04;
        if (config.atrDynamicSlTp && preAtr && proxyPrice > 0) {
          const { stopLoss: atrSlProxy } = calcAtrSlTp(proxyPrice, preAtr, catCfgSizing);
          sizingSl = atrSlProxy;
        }

        // Equity sizing
        if (config.equityBasedSizing && config.riskPerTradePct > 0 && Math.abs(sizingSl) > 0) {
          const equity = state.getTotalEquity(bal.idr);
          if (equity > 0) {
            const riskIDR  = equity * config.riskPerTradePct;
            const rawDeploy = riskIDR / Math.abs(sizingSl);
            deploymentIDR  = Math.round(Math.max(
              config.minDeploymentIDR  || 50000,
              Math.min(rawDeploy, config.maxDeploymentIDR || 2000000)
            ));
            logger.info(
              `[executor] Equity sizing ${args.pair}: equity=${formatIDR(equity)} ` +
              `risk=${formatIDR(riskIDR)} SL=${(sizingSl * 100).toFixed(2)}% → deploy=${formatIDR(deploymentIDR)}`
            );
          }
        }

        // ATR Chaos filter — kurangi deployment jika market sedang panic/chaos
        if (config.atrChaosMultiplier > 0 && preAtr && proxyPrice > 0) {
          const atrRatio    = preAtr / proxyPrice;
          const normalCeil  = Math.abs(catCfgSizing.atrSlMax || config.atrSlMax || 0.025);
          const chaosThresh = normalCeil * config.atrChaosMultiplier; // mis. 0.025 × 2.5 = 6.25%
          if (atrRatio > chaosThresh) {
            const reduced = Math.round(deploymentIDR * (config.atrChaosDeployPct || 0.5));
            logger.warn(
              `[executor] ATR Chaos ${args.pair}: ATR=${(atrRatio * 100).toFixed(2)}% > ` +
              `threshold=${(chaosThresh * 100).toFixed(2)}% | ` +
              `deploy dikurangi: ${formatIDR(deploymentIDR)} → ${formatIDR(reduced)}`
            );
            deploymentIDR = Math.max(reduced, config.minDeploymentIDR || 50000);
          }
        }
      }

      if (bal.idr - deploymentIDR < config.minBalanceReserve) {
        return `DITOLAK: Saldo tidak cukup. IDR: ${formatIDR(bal.idr)}, dibutuhkan: ${formatIDR(deploymentIDR + config.minBalanceReserve)}`;
      }

      // Lock pair sebelum eksekusi | sertakan metadata untuk watchdog dan lifecycle log
      const executionId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

      // Write-ahead intent: ditulis ke disk (synchronous SQLite) SEBELUM API call.
      // Jika proses crash atau timeout di antara sini dan addPosition, startup
      // reconciliation bisa deteksi order yang tidak tercatat di state.json.
      const intentId = db.insertOrderIntent({
        executionId, pair: args.pair, side: 'buy', amountIDR: deploymentIDR,
      });

      state.lockPair(args.pair, { type: 'BUY', triggerSource: role, executionId });

      let order;
      try {
        order = await exchange.placeBuyOrder({
          pair: args.pair,
          amountIDR: deploymentIDR,
          orderType,
          limitPrice,
        });
        // Tandai intent berhasil — exchange sudah konfirmasi order ID
        db.updateOrderIntent(intentId, { status: 'CONFIRMED', exchangeOrderId: order.orderId });
      } catch (err) {
        // Bedakan timeout (UNKNOWN) vs error eksplisit (REJECTED)
        const isTimeout = err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT'
          || err.message?.toLowerCase().includes('timeout');
        db.updateOrderIntent(intentId, {
          status       : isTimeout ? 'UNKNOWN' : 'REJECTED',
          errorMessage : err.message,
        });
        state.unlockPair(args.pair, { executionId, outcome: 'ERROR' });
        telegramNotify?.(`❌ BUY GAGAL: *${args.pair}*\nError: ${err.message}`);
        throw err;
      }

      // Gunakan harga dari order fill, lalu ticker (sudah di-fetch), lalu re-fetch jika null
      let entryPrice = order.price || (ticker?.last) || 0;
      if (!entryPrice || entryPrice <= 0) {
        // Re-fetch hanya jika pre-fetch ticker tidak tersedia
        try {
          const freshTicker = await exchange.getTicker(args.pair);
          entryPrice = freshTicker.last;
          ticker = freshTicker;
        } catch (err) {
          // Jangan abandon posisi | gunakan limitPrice (harga yang sudah dikonfirmasi ke exchange)
          // sebagai fallback agar posisi tetap tercatat dan SL/TP tetap berjalan.
          entryPrice = limitPrice || 0;
          ticker = null;
          logger.warn(`[executor] getTicker gagal setelah buy ${order.orderId}: ${err.message} | pakai limitPrice ${entryPrice} sebagai fallback`);
        }
      }
      if (!entryPrice || entryPrice <= 0) {
        // Semua sumber harga gagal | jangan simpan posisi dengan harga 0 (SL/TP tidak bisa dihitung)
        state.unlockPair(args.pair, { executionId, outcome: 'ERROR' });
        logger.error(`[executor] Tidak bisa dapatkan harga untuk order ${order.orderId} | posisi tidak disimpan. Cek Indodax manual.`);
        return `PERINGATAN: Order ${order.orderId} tereksekusi di exchange tapi harga tidak bisa diverifikasi. Cek posisi manual di Indodax.`;
      }

      // Pakai amountCoin dari fill aktual exchange (receive_coin) jika tersedia — paling akurat.
      // Fallback: estimasi dengan fee-adjustment (IDR × (1 - fee) / fillPrice).
      // Tanpa fee-adjustment, fallback overstate coin ~0.2% karena fee belum dipotong.
      const amountCoin = (order.amountCoin && order.amountCoin > 0)
        ? order.amountCoin
        : (deploymentIDR * (1 - (RATES.buy[buyFeeType] ?? RATES.buy.taker))) / entryPrice;

      if (!(order.amountCoin > 0) && !order.dryRun) {
        logger.warn(`[executor] amountCoin fallback ke kalkulasi untuk ${args.pair} (exchange tidak return receive_coin) | estimasi: ${amountCoin.toFixed(8)}`);
      }

      if (!isFinite(amountCoin) || amountCoin <= 0) {
        state.unlockPair(args.pair, { executionId, outcome: 'ERROR' });
        logger.error(`[executor] amountCoin tidak valid: order.amountCoin=${order.amountCoin}, fallback=${args.amount_idr / entryPrice}`);
        return `GAGAL: Jumlah coin yang diterima dari exchange tidak valid (${amountCoin}). Cek posisi manual di Indodax.`;
      }

      // ── Fill cross-validation (observability only, tidak block execution) ──────
      // Cek: receive_coin × fill_price ≈ spent_IDR × (1 - fee)
      // Hanya jika exchange return amountCoin (bukan fallback kalkulasi — trivially pass).
      if (order.amountCoin > 0 && !order.dryRun && entryPrice > 0) {
        const impliedSpent  = order.amountCoin * entryPrice;
        const expectedSpent = deploymentIDR * (1 - (RATES.buy[buyFeeType] ?? RATES.buy.taker));
        const deltaPct      = Math.abs(impliedSpent - expectedSpent) / deploymentIDR * 100;
        if (deltaPct > 1) {
          logger.warn(
            `[executor] FILL_XVAL ${args.pair}: receive_coin×price=${Math.round(impliedSpent)} IDR` +
            ` vs expected=${Math.round(expectedSpent)} IDR | delta=${deltaPct.toFixed(2)}% | executionId=${executionId}`
          );
        } else {
          logger.debug(`[executor] fill_xval ${args.pair}: delta=${deltaPct.toFixed(2)}% OK`);
        }
      }

      // Fetch indikator SEBELUM addPosition | butuh untuk snapshot & signal weighting
      // Promise.allSettled: semua non-fatal, posisi tetap dibuka meski data partial
      let ind = null, ind4 = null, fgVal = null;
      try {
        const [ind1h, ind4h, fg] = await Promise.allSettled([
          getIndicators(args.pair, '1h'),
          getIndicators(args.pair, '4h'),
          getFearGreedIndex(),
        ]);
        ind   = ind1h.status === 'fulfilled' && !ind1h.value?.error  ? ind1h.value  : null;
        ind4  = ind4h.status === 'fulfilled' && !ind4h.value?.error  ? ind4h.value  : null;
        fgVal = fg.status   === 'fulfilled'                          ? fg.value     : null;
      } catch { /* non-fatal | lanjut tanpa snapshot */ }

      // ── Market data freshness check (EX4 observability) ─────────────────
      // Threshold: 2× timeframe. Soft warn saja — belum hard block.
      // Tujuan: kumpulkan data distribusi candle age di production sebelum
      // menentukan threshold rejection yang tepat.
      const STALE_1H_MS = 120 * 60 * 1000; // 120 menit
      const STALE_4H_MS = 480 * 60 * 1000; // 480 menit
      if (ind?.candleAgeMs > 0 && ind.candleAgeMs > STALE_1H_MS) {
        logger.warn(
          `[executor] CANDLE_STALE pair=${args.pair} tf=1h ageMin=${Math.round(ind.candleAgeMs / 60000)} executionId=${executionId}`
        );
      } else if (ind?.candleAgeMs > 0) {
        logger.debug(
          `[executor] candle_age pair=${args.pair} tf=1h ageMin=${Math.round(ind.candleAgeMs / 60000)} executionId=${executionId}`
        );
      }
      if (ind4?.candleAgeMs > 0 && ind4.candleAgeMs > STALE_4H_MS) {
        logger.warn(
          `[executor] CANDLE_STALE pair=${args.pair} tf=4h ageMin=${Math.round(ind4.candleAgeMs / 60000)} executionId=${executionId}`
        );
      }

      // ── Build indicator snapshot ──────────────────────────────────────────
      // Disimpan ke posisi dan ke tradeHistory agar bisa dianalisis nanti:
      // "pair mana yang profit saat RSI < 40?", "jam berapa win rate tertinggi?", dll.
      const hourWIB = (new Date().getUTCHours() + 7) % 24;
      const indicatorSnapshot = {
        // 1H
        rsi_1h:       ind?.rsi        ?? null,
        ma_signal_1h: ind?.maSignal   ?? null,
        adx_1h:       ind?.adx        ?? null,
        vwap_1h:      ind?.vwap       ?? null,
        macd_hist_1h: ind?.macd?.histogram ?? null,
        bb_pos_1h:    (ind?.bb?.upper && ind?.bb?.lower && ind.bb.upper !== ind.bb.lower && ticker)
                        ? parseFloat(((ticker.last - ind.bb.lower) / (ind.bb.upper - ind.bb.lower)).toFixed(3))
                        : null,
        // 4H
        rsi_4h:       ind4?.rsi       ?? null,
        ma_signal_4h: ind4?.maSignal  ?? null,
        adx_4h:       ind4?.adx       ?? null,
        // Market context
        fear_greed:         fgVal?.value  ?? null,
        fear_greed_signal:  fgVal?.signal ?? null,
        // Entry context
        hour_wib:        hourWIB,
        order_type:      orderType,
        spread_entry:    ticker ? parseFloat(((ticker.sell - ticker.buy) / ticker.sell).toFixed(5)) : null,
        candle_age_1h_min: ind?.candleAgeMs > 0 ? Math.round(ind.candleAgeMs / 60000) : null,
      };

      // ── ATR dynamic SL/TP ────────────────────────────────────────────────
      // Gunakan ATR dari 1H indicators jika atrDynamicSlTp aktif di config.
      // Pakai per-category resolved config agar atrTpMin/atrSlMax per profil berlaku.
      // entryPrice dari fill aktual → akurasi terbaik untuk SL/TP.
      // calcAtrSlTp fallback ke flat config jika ATR tidak tersedia.
      const exitCfgForAtr = resolveExitConfig(args.pair, config);
      let { stopLoss: dynSl, takeProfit: dynTp, method: slTpMethod } =
        calcAtrSlTp(entryPrice, ind?.atr ?? null, exitCfgForAtr);
      if (slTpMethod !== 'flat') {
        logger.info(`[executor] ATR SL/TP ${args.pair}: SL=${(dynSl * 100).toFixed(2)}% TP=${(dynTp * 100).toFixed(2)}% (${slTpMethod})`);
      }

      // Manual web trade: user bisa override SL/TP via API
      if (args.strategy === 'MANUAL_WEB') {
        const argSl = parseFloat(args.stop_loss_percent);
        const argTp = parseFloat(args.take_profit_percent);
        if (isFinite(argSl) && argSl > 0 && argSl < 1) { dynSl = argSl; }
        if (isFinite(argTp) && argTp > 0 && argTp < 1) { dynTp = argTp; }
      }

      // Daftarkan posisi dengan snapshot | wrap agar pair tidak stuck locked jika throw
      let pos;
      try {
        pos = state.addPosition({
          pair: args.pair,
          strategy: args.strategy || 'RULE_ENGINE',
          entryPrice,
          amountCoin,
          amountIDR: deploymentIDR,
          stopLoss:   dynSl,
          takeProfit: dynTp,
          orderId: order.orderId,
          buyFeeType,
          sellFeeType,
          indicatorSnapshot,
          screenerCycleId : args._screenerCycleId  || null,
          candidateRank   : args._candidateRank    ?? null,
          ruleScore       : args._ruleScore        ?? null,
        });
        // Posisi berhasil tercatat — intent selesai sepenuhnya
        db.updateOrderIntent(intentId, { status: 'CONFIRMED', exchangeOrderId: order.orderId });
      } catch (err) {
        state.unlockPair(args.pair, { executionId, outcome: 'ERROR' });
        throw err;
      }

      // EX1 FIX: sisi efek non-kritis (signal recording, decision log) dibungkus try-finally
      // agar lock SELALU dilepas meski terjadi exception tak terduga di antara langkah ini.
      // _lockOutcome diset ke 'SUCCESS' hanya jika semua langkah selesai normal.
      let _lockOutcome = 'ERROR';
      try {

      // Record active signals for Darwinian weighting.
      // Dideklarasikan di luar try agar bisa dipakai di notifikasi di bawah.
      let activeSignals = [];
      try {
        // ── Original 10 signals (1H) ──────────────────────────────────────
        if (ind) {
          if (ind.rsi > 0 && ind.rsi < 35)                                              activeSignals.push('rsi_oversold');
          if (ind.volume?.ma20 && ticker?.volume > ind.volume.ma20)                     activeSignals.push('volume_above_ma');
          if (ind.ma20 && ind.ma50 && ind.ma20 > ind.ma50)                              activeSignals.push('ma_bullish');
          if (ind.bb?.lower && ticker && ticker.last <= ind.bb.lower * 1.01)            activeSignals.push('bb_lower_touch');
          if (ind.macd?.macd && ind.macd?.signal && ind.macd.macd > ind.macd.signal)    activeSignals.push('macd_bullish');
        }
        if (fgVal && fgVal.value <= 45) activeSignals.push('fear_greed_low');
        if (ind4) {
          if (ind4.maSignal === 'bullish')         activeSignals.push('tf4h_bullish');
          if (ind4.maSignal === 'bearish')         activeSignals.push('tf4h_bearish');
          if (ind4.rsi != null && ind4.rsi < 40)  activeSignals.push('tf4h_oversold');
        }

        // ── Sprint 2a additions (boolean derived dari numeric) ────────────
        // volume_strong_spike: volume jauh di atas rata-rata (≥ 2x), bukan sekadar > MA.
        // Hipotesis: spike kuat lebih reliable sebagai konfirmasi momentum.
        if (ind?.volume?.ratio != null && ind.volume.ratio >= 2.0) {
          activeSignals.push('volume_strong_spike');
        }
        // rsi_rising: RSI naik dalam 2 candle terakhir. Membedakan "oversold yang masih jatuh"
        // dari "oversold yang mulai reversal". Slope3 > 0 = momentum naik.
        if (ind?.rsiSlope3 != null && ind.rsiSlope3 > 0) {
          activeSignals.push('rsi_rising');
        }
        // multi_tf_oversold: 1H oversold AND 4H oversold | alignment timeframe.
        // Hipotesis: kalau dua timeframe sepakat, peluang reversal lebih tinggi.
        if (activeSignals.includes('rsi_oversold') && activeSignals.includes('tf4h_oversold')) {
          activeSignals.push('multi_tf_oversold');
        }

        lessons.recordSignalsAtEntry(pos.id, activeSignals);
      } catch { /* non-fatal */ }

      // ── Build ringkasan indikator & sinyal untuk notifikasi ──────────────────
      const SIGNAL_LABELS = {
        rsi_oversold       : 'RSI<35',
        volume_above_ma    : 'Vol↑',
        ma_bullish         : 'MA↑',
        bb_lower_touch     : 'BB-low',
        macd_bullish       : 'MACD↑',
        fear_greed_low     : 'F&G-Fear',
        tf4h_bullish       : '4H-MA↑',
        tf4h_bearish       : '4H-MA↓',
        tf4h_oversold      : '4H-RSI<40',
        // Sprint 2a additions
        volume_strong_spike: 'Vol≥2x',
        rsi_rising         : 'RSI↗',
        multi_tf_oversold  : '1H+4H oversold',
      };
      const positiveSignals = activeSignals.filter((s) => s !== 'tf4h_bearish');
      const signalLabels    = activeSignals.map((s) => SIGNAL_LABELS[s] || s);

      const rsi1hStr = ind?.rsi   != null ? `RSI1H: ${ind.rsi.toFixed(0)}`  : null;
      const ma1hStr  = ind?.maSignal      ? `MA: ${ind.maSignal === 'bullish' ? '▲' : '▼'}` : null;
      const rsi4hStr = ind4?.rsi  != null ? `RSI4H: ${ind4.rsi.toFixed(0)}` : null;
      const ma4hStr  = ind4?.maSignal     ? `4H: ${ind4.maSignal === 'bullish' ? '▲' : '▼'}` : null;
      const fgStr    = fgVal?.value != null ? `F&G: ${fgVal.value} (${fgVal.signal || ''})` : null;
      const indSummary = [rsi1hStr, ma1hStr, rsi4hStr, ma4hStr, fgStr].filter(Boolean).join(' | ');

      const dryTag    = order.dryRun ? ' [DRY-RUN]' : '';
      const slTpTag   = slTpMethod !== 'flat' ? ` (${slTpMethod})` : '';

      // ── decisionLog (web agent log) ──────────────────────────────────────────
      decisionLog.record({
        actor   : role,
        action  : 'buy',
        pair    : args.pair,
        reasoning: args.reasoning,
        outcome : `Order ID: ${order.orderId}`,
        dryRun  : !!order.dryRun,
        details : {
          price    : entryPrice,
          modal    : deploymentIDR,
          sl       : pos.stopLoss,
          tp       : pos.takeProfit,
          slTpMethod,
          orderId  : order.orderId,
          promptHash      : args._promptHash      || null,
          templateVersion : args._templateVersion || null,
          signals  : activeSignals,          // array: ['rsi_oversold', 'ma_bullish', ...]
          indicators: {
            rsi1h    : ind?.rsi        ?? null,
            ma1h     : ind?.maSignal   ?? null,
            adx1h    : ind?.adx        ?? null,
            rsi4h    : ind4?.rsi       ?? null,
            ma4h     : ind4?.maSignal  ?? null,
            fg       : fgVal?.value    ?? null,
            fg_signal: fgVal?.signal   ?? null,
          },
        },
      });

        _lockOutcome = 'SUCCESS';
      } finally {
        // Lepaskan execution lock agar exit poller bisa menjual posisi ini nanti
        state.unlockPair(args.pair, { executionId, outcome: _lockOutcome });
      }
      // Tandai pair ini sebagai sudah dibeli dalam siklus screener ini
      state.addSessionLock(args.pair);

      // ── Telegram ─────────────────────────────────────────────────────────────
      const reasoningShort = (args.reasoning || '').length > 200
        ? args.reasoning.slice(0, 200) + '…'
        : (args.reasoning || '');

      // Resolve category + exit profile yang akan dipakai bot (jelas ke user)
      let categoryLine = '';
      try {
        const { getCategoryWithMeta } = require('../utils/category');
        const meta = getCategoryWithMeta(args.pair);
        const exitCfg = resolveExitConfig(args.pair, config);
        const ladderStr = Array.isArray(exitCfg.tpLadder) && exitCfg.tpLadder.length
          ? exitCfg.tpLadder.map((t) => `${(t.roi * 100).toFixed(0)}%`).join('→')
          : '|';
        const profileTag = config.exitStrategyMode === 'per_category'
          ? ` · Hold ${exitCfg.maxHoldDurationHours}h · Ladder ${ladderStr}`
          : '';
        categoryLine = `🏷 Kategori: ${meta.category} (${meta.source})${profileTag}`;
      } catch { /* non-fatal */ }

      // Layout dengan spacing: grup eksekusi → kategori/konteks → reasoning detail.
      // Blank line ('') antar grup biar baca lebih lega.
      const tgLines = [
        `🟢 BUY *${args.pair}*${dryTag}`,
        `💰 ${formatIDR(entryPrice)} | Modal ${formatIDR(deploymentIDR)}`,
        `🎯 SL: ${formatPercent(pos.stopLoss)} | TP: ${formatPercent(pos.takeProfit)}${slTpTag}`,
      ];
      if (categoryLine) {
        tgLines.push('');                 // ─ blank line ─
        tgLines.push(categoryLine);
      }
      if (signalLabels.length || indSummary || reasoningShort) {
        tgLines.push('');                 // ─ blank line ─
        if (signalLabels.length) tgLines.push(`✅ ${positiveSignals.length} syarat: ${signalLabels.join(' · ')}`);
        if (indSummary)          tgLines.push(`📊 ${indSummary}`);
        if (reasoningShort)      tgLines.push(`💬 ${reasoningShort}`);
      }
      telegramNotify?.(tgLines.join('\n'));

      // ── CLI return (juga dipakai agent log internal) ──────────────────────────
      const retLines = [
        `Order beli berhasil${dryTag}!`,
        `Pair: ${args.pair} | Harga: ${formatIDR(entryPrice)} | Modal: ${formatIDR(deploymentIDR)}`,
        `SL: ${formatPercent(pos.stopLoss)} | TP: ${formatPercent(pos.takeProfit)}${slTpTag}`,
      ];
      if (categoryLine)           retLines.push(categoryLine.replace(/^🏷\s*/, 'Kategori: '));
      if (positiveSignals.length) retLines.push(`Syarat terpenuhi (${positiveSignals.length}): ${activeSignals.join(', ')}`);
      if (indSummary)             retLines.push(indSummary);
      retLines.push(`Order ID: ${order.orderId}`);
      return retLines.join('\n');
    }

    case 'place_sell_order': {
      // BUG-FIX | guard args null/invalid
      if (!args || typeof args !== 'object') {
        return 'DITOLAK: args tidak valid (null atau bukan object)';
      }
      const pos = state.getPosition(args.pair);
      if (!pos) return `DITOLAK: Tidak ada posisi aktif untuk ${args.pair}`;

      // Guard: cegah double-sell dari exit poller + manager cycle yang berjalan bersamaan
      if (state.isLocked(args.pair)) {
        return `DITOLAK: ${args.pair} sedang diproses (locked)`;
      }
      const sellExecutionId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

      // Write-ahead intent: ditulis ke disk (synchronous SQLite) SEBELUM API call.
      // Jika proses crash atau timeout di antara sini dan closePosition, startup
      // reconciliation bisa deteksi sell order yang tidak tercatat di state.json.
      const sellIntentId = db.insertOrderIntent({
        executionId: sellExecutionId, pair: args.pair, side: 'sell', amountCoin: pos.amountCoin,
      });

      state.lockPair(args.pair, { type: 'SELL', triggerSource: role, executionId: sellExecutionId });

      const attribution = args.attribution || {};
      logger.info(
        `[exit_execution] pair=${args.pair} source=${attribution.source ?? role} fallback=${attribution.fallback ?? false} confirmAgeMs=${attribution.confirmAgeMs ?? null} reason=${args.reason}`
      );

      // Semua kode setelah lockPair dibungkus dalam try-finally agar lock SELALU
      // dilepas, bahkan jika ada exception tak terduga di antara langkah-langkah di bawah.
      const intendedCoin = pos.amountCoin; // capture sebelum closePosition memodifikasi pos
      let order;
      let closed;
      let fillPrice = 0;  // declared outside try so it's accessible for telegram/return below
      try {
        // ── Slippage guard | estimasi slippage dari orderbook sebelum market sell ─
        let sellOrderType = args.order_type || 'market';
        let sellLimitPrice = args.limit_price || null;
        const slippageThreshold = config.slippageGuardThreshold || 0;

        if (sellOrderType === 'market' && slippageThreshold > 0) {
          try {
            const ob = await exchange.getOrderBook(args.pair);
            const slippage = estimateSellSlippage(ob.bids, pos.amountCoin);
            if (slippage > slippageThreshold) {
              // Pakai limit order untuk membatasi slippage. Harga dipasang 1 bp DI BAWAH
              // bestBid agar order langsung cross-spread dan match sebagai TAKER |
              // konsisten dengan sellFeeType='taker' yang diset saat addPosition.
              // Limit TEPAT di bestBid bisa duduk di book sebagai MAKER kalau bid tipis,
              // sehingga: (a) tidak fill segera (bot tetap holding), atau (b) fee aktual
              // jadi maker (0.3211%) padahal accounting pakai taker (0.4211%) → PnL miring.
              sellOrderType = 'limit';
              sellLimitPrice = parseFloat((ob.bestBid * 0.9999).toFixed(8));
              logger.warn(
                `[executor] Slippage guard ${args.pair}: estimasi ${(slippage * 100).toFixed(2)}% > ` +
                `threshold ${(slippageThreshold * 100).toFixed(2)}% | pakai limit @ ${formatIDR(sellLimitPrice)} (bestBid ${formatIDR(ob.bestBid)} - 1bp untuk pastikan taker fill)`
              );
            }
          } catch (slipErr) {
            logger.warn(`[executor] Slippage estimation gagal: ${slipErr.message} | lanjut market order`);
          }
        }

        try {
          order = await exchange.placeSellOrder({
            pair: args.pair,
            amountCoin: pos.amountCoin,
            orderType: sellOrderType,
            limitPrice: sellLimitPrice,
          });
          db.updateOrderIntent(sellIntentId, { status: 'CONFIRMED', exchangeOrderId: order.orderId });
        } catch (err) {
          const isTimeout = err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT'
            || err.message?.toLowerCase().includes('timeout');
          db.updateOrderIntent(sellIntentId, {
            status      : isTimeout ? 'UNKNOWN' : 'REJECTED',
            errorMessage: err.message,
          });
          telegramNotify?.(`❌ SELL GAGAL: *${args.pair}*\nAlasan: ${args.reason}\nError: ${err.message}`);
          throw err;
        }

        // Gunakan harga fill aktual dari order, fallback ke ticker, lalu ke currentPrice posisi.
        // fillPrice TIDAK boleh 0 | closePosition akan hitung PnL salah (rugi 100%) jika 0.
        fillPrice = order.price || 0;
        if (!fillPrice) {
          try {
            const ticker = await exchange.getTicker(args.pair);
            fillPrice = ticker.last || 0;
          } catch (tickerErr) {
            logger.warn(`[executor] getTicker gagal setelah sell ${args.pair}: ${tickerErr.message}`);
          }
        }
        if (!fillPrice) {
          // Fallback terakhir: currentPrice dari stream, lalu entryPrice.
          // Mencegah closePosition menyimpan exitPrice=0 yang merusak PnL, circuit breaker, dan lessons.
          fillPrice = pos.currentPrice || pos.entryPrice;
          logger.warn(`[executor] fillPrice fallback ke ${fillPrice} untuk ${args.pair} | PnL mungkin tidak presisi`);
        }

        closed = state.closePosition(args.pair, fillPrice, order.orderId);

        // ── Sell fill-ratio logging (observability only, tidak block execution) ──
        // order.amountCoin = spend_<coin> dari exchange (actual fill).
        // intendedCoin = pos.amountCoin sebelum sell (intent).
        if (order.amountCoin > 0 && intendedCoin > 0 && !order.dryRun) {
          const fillRatio  = order.amountCoin / intendedCoin;
          const dustCoin   = intendedCoin - order.amountCoin;
          const dustIDR    = dustCoin * fillPrice;
          if (fillRatio < 0.99) {
            logger.warn(
              `[executor] SELL_PARTIAL_FILL ${args.pair}: ratio=${(fillRatio * 100).toFixed(2)}%` +
              ` | dust=${dustCoin.toFixed(8)} coin (≈ ${Math.round(dustIDR)} IDR) | executionId=${sellExecutionId}`
            );
          } else {
            logger.debug(`[executor] sell fill_ratio ${args.pair}: ${(fillRatio * 100).toFixed(2)}% OK`);
          }
        }
      } finally {
        // Lepaskan lock SELALU | termasuk saat exception tak terduga
        state.unlockPair(args.pair, { executionId: sellExecutionId });
      }

      if (!closed) {
        logger.error(`[executor] closePosition ${args.pair} return null | posisi mungkin sudah ditutup sebelumnya`);
        return `PERINGATAN: Order jual ${order.orderId} tereksekusi tapi posisi ${args.pair} tidak ditemukan di state (mungkin sudah ditutup).`;
      }
      const pnlSign = closed.pnlPercent >= 0 ? '+' : '';

      // Dynamic cooldown: lebih panjang setelah SL (biarkan market tenang)
      const cooldownMinutes = args.reason === 'STOP_LOSS'
        ? (config.cooldownAfterSlMinutes ?? 120)
        : (config.cooldownAfterTpMinutes ?? 15);
      state.addCooldown(args.pair, cooldownMinutes);

      // Label readable di decision log | frontend "Keputusan Terbaru" pakai field ini.
      // Format: "Stop Loss | Harga turun ke SL threshold" (label + 1-liner explainer).
      // Reason mentah (STOP_LOSS, BREAKEVEN_STOP, dst) tetap dipakai di tempat lain.
      const SELL_REASON_LABELS_LOG = {
        TRAILING_TP   : 'Trailing TP',
        STOP_LOSS     : 'Stop Loss',
        BREAKEVEN_STOP: 'Breakeven Exit',
        TAKE_PROFIT   : 'Take Profit',
        ROI_TABLE     : 'ROI Table',
        MAX_HOLD      : 'Batas Waktu Hold',
      };
      const REASON_HINT = {
        BREAKEVEN_STOP: 'protection aktif | SL geser ke entry, exit ~0%',
        STOP_LOSS     : 'harga turun ke SL threshold',
        TRAILING_TP   : 'profit terkunci setelah turun dari peak',
        TAKE_PROFIT   : 'target profit tercapai',
        ROI_TABLE     : 'time-decay exit',
        MAX_HOLD      : 'hold lewat batas waktu',
      };
      const sellLogLabel = SELL_REASON_LABELS_LOG[args.reason] || args.reason;
      const sellLogHint  = REASON_HINT[args.reason];
      const reasoningLog = sellLogHint ? `${sellLogLabel} | ${sellLogHint}` : sellLogLabel;

      decisionLog.record({
        actor: role,
        action: 'sell',
        pair: args.pair,
        reasoning: reasoningLog,
        exitReason: args.reason,         // mentah untuk frontend filtering/badge
        outcome: `P&L: ${pnlSign}${formatPercent(closed.pnlPercent)} | ${pnlSign}${formatIDR(closed.pnlIDR)}`,
        dryRun: !!order.dryRun,
      });

      lessons.recordTradeOutcome({ ...closed, positionId: closed.id, exitReason: args.reason });
      state.recordDailyLoss(closed.pnlIDR || 0);

      if (args.reason === 'STOP_LOSS') {
        state.recordStoplossHit(args.pair);
        // Alert jika StoplossGuard baru saja aktif (tepat saat mencapai maxHits)
        const guard = state.getStoplossGuardStatus(
          config.stoplossGuardMaxHits    ?? 3,
          config.stoplossGuardWindowHours || 1,
        );
        if (guard.active && guard.hits === (config.stoplossGuardMaxHits ?? 3)) {
          telegramNotify?.(
            `⚠️ StoplossGuard baru aktif!\n` +
            `${guard.hits} Stop Loss dalam ${guard.windowHours} jam | entry baru diblokir.\n` +
            `Pair terakhir SL: ${args.pair}`
          );
          _alertCooldown.set('stoploss_guard', Date.now()); // set cooldown agar tidak double-alert
        }
      }

      // Alert jika circuit breaker baru saja terpicu setelah trade ini
      if ((closed.pnlIDR || 0) < 0 && state.isDailyLossLimitHit(config.dailyLossLimitIDR)) {
        if (_canAlert('circuit_breaker')) {
          telegramNotify?.(
            `🚨 Circuit Breaker aktif!\n` +
            `Loss hari ini: ${formatIDR(Math.abs(state.getDailyLoss()))}\n` +
            `Limit: ${formatIDR(config.dailyLossLimitIDR)}\n` +
            `Entry baru diblokir sampai besok.`
          );
        }
      }

      // Update equity peak setelah sell agar protection tidak pakai nilai peak yang stale.
      // Skip di dry-run agar peak tidak terkontaminasi simulasi.
      const _doRecordPeak = (!isDryRun || config.equityCurveCheckInDryRun);
      if (config.equityCurveDrawdownLimit > 0 && _doRecordPeak) {
        try {
          const balAfter = await exchange.getBalance();
          state.recordEquityPeak(balAfter.idr);
        } catch { /* non-fatal */ }
      }

      const SELL_REASON_LABELS = {
        TRAILING_TP   : 'Trailing TP',
        STOP_LOSS     : 'Stop Loss',
        BREAKEVEN_STOP: 'Breakeven Exit (protection)',
        TAKE_PROFIT   : 'Take Profit',
        ROI_TABLE     : 'ROI Table',
        MAX_HOLD      : 'Batas Waktu Hold',
      };
      const sellReasonLabel = SELL_REASON_LABELS[args.reason] || args.reason;
      // Emoji per reason | BE hit pakai shield (protection success, bukan loss)
      const sellEmoji =
          args.reason === 'STOP_LOSS'      ? '🔴'
        : args.reason === 'BREAKEVEN_STOP' ? '🛡'
        : args.reason === 'TRAILING_TP'    ? '📉'
        : args.reason === 'MAX_HOLD'       ? '⏰'
        : args.reason === 'ROI_TABLE'      ? '⏱'
        : '✅';

      // Category info | konteks "wajar atau anomali" untuk reader
      let catLine = '';
      try {
        const { getCategoryWithMeta } = require('../utils/category');
        const meta = getCategoryWithMeta(args.pair);
        catLine = `🏷 Kategori: ${meta.category}`;
      } catch { /* non-fatal */ }

      // Penjelasan singkat per reason | supaya user paham konteksnya
      const REASON_EXPLAINER = {
        BREAKEVEN_STOP: 'SL sudah di-geser ke entry (BE aktif), exit di ~0% | protection bekerja',
        STOP_LOSS     : 'Harga turun ke SL | capital preservation',
        TRAILING_TP   : 'Profit terkunci setelah harga turun dari peak',
        TAKE_PROFIT   : 'Target profit tercapai',
        ROI_TABLE     : 'Time-decay exit | profit ada tapi durasi sudah lama',
      };
      let explainerText = REASON_EXPLAINER[args.reason] || '';
      if (args.reason === 'MAX_HOLD') {
        const holdHours = closed.entryTime
          ? ((Date.now() - new Date(closed.entryTime).getTime()) / 3_600_000).toFixed(1)
          : '?';
        const limitHours = resolveExitConfig(args.pair, config).maxHoldDurationHours ?? config.maxHoldDurationHours ?? '?';
        explainerText = `Posisi sudah ${holdHours} jam (batas: ${limitHours} jam) — dijual agar modal bisa dipakai untuk peluang baru`;
      }
      const explainerLine = explainerText ? `_${explainerText}_` : '';

      // Day stats sengaja TIDAK dimasukkan di sini | pindah ke /status (on-demand).
      // Alasan: SELL terjadi 4-10× sehari, day stats jadi spam visual.
      const sellLines = [
        // BUG-19 FIX: closed.dryRun tidak pernah di-set oleh closePosition → selalu undefined.
        // Gunakan isDryRun dari config (sudah di-import) sebagai sumber kebenaran.
        `${sellEmoji} SELL *${args.pair}*${isDryRun ? ' [DRY-RUN]' : ''}`,
        `Harga: ${formatIDR(fillPrice)}`,
        `P&L: ${pnlSign}${formatPercent(closed.pnlPercent)} (${pnlSign}${formatIDR(closed.pnlIDR)})`,
        `Alasan: ${sellReasonLabel}`,
      ];
      if (explainerLine) sellLines.push(explainerLine);
      if (catLine) {
        sellLines.push('');
        sellLines.push(catLine);
      }
      telegramNotify?.(sellLines.join('\n'));

      return `Order jual berhasil${order.dryRun ? ' [DRY-RUN]' : ''}!\nPair: ${args.pair}\nHarga: ${formatIDR(fillPrice)}\nP&L: ${pnlSign}${formatPercent(closed.pnlPercent)}\nAlasan: ${sellReasonLabel}\nOrder ID: ${order.orderId}`;
    }

    case 'place_partial_sell': {
      // BUG-FIX | guard args null/invalid
      if (!args || typeof args !== 'object') {
        return 'DITOLAK: args tidak valid (null atau bukan object)';
      }
      const pos = state.getPosition(args.pair);
      if (!pos) return `DITOLAK: Tidak ada posisi aktif untuk ${args.pair}`;

      const isLadder  = !!args.isLadder;
      const isLastTier = !!args.isLastTier;

      if (isLadder) {
        // Cegah eksekusi ganda: tier ini seharusnya belum pernah di-hit
        const expectedIdx = args.tierIndex ?? 0;
        if ((pos.tpLadderHit ?? 0) > expectedIdx) {
          return `DITOLAK: Ladder tier ${args.tierNum} sudah dieksekusi untuk ${args.pair}`;
        }
      } else {
        if (pos.partialTpHit) return `DITOLAK: Partial TP sudah dieksekusi untuk ${args.pair}`;
      }

      if (state.isLocked(args.pair)) return `DITOLAK: ${args.pair} sedang diproses (locked)`;
      const partialExecutionId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      state.lockPair(args.pair, { type: 'PARTIAL_SELL', triggerSource: role, executionId: partialExecutionId });

      // Untuk PARTIAL_TP legacy (non-ladder), fraction-nya harus dari resolved config
      // supaya per-kategori partialTpFraction terhormat.
      const resolvedCfg = resolveExitConfig(args.pair, config);
      const fraction = isLadder
        ? (args.fraction ?? 0.5)
        : (resolvedCfg.partialTpFraction ?? 0.5);
      if (fraction <= 0 || fraction >= 1) {
        state.unlockPair(args.pair, { executionId: partialExecutionId, outcome: 'REJECTED' });
        return `DITOLAK: fraction harus antara 0 dan 1 (exclusive), nilai: ${fraction}`;
      }
      const coinToSell = pos.amountCoin * fraction;

      // Write-ahead intent: ditulis ke disk (synchronous SQLite) SEBELUM API call.
      const partialSellIntentId = db.insertOrderIntent({
        executionId: partialExecutionId, pair: args.pair, side: 'sell', amountCoin: coinToSell,
      });

      let partialOrder;
      try {
        partialOrder = await exchange.placeSellOrder({
          pair: args.pair,
          amountCoin: coinToSell,
          orderType: 'market',
        });
        db.updateOrderIntent(partialSellIntentId, { status: 'CONFIRMED', exchangeOrderId: partialOrder.orderId });
      } catch (err) {
        const isTimeout = err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT'
          || err.message?.toLowerCase().includes('timeout');
        db.updateOrderIntent(partialSellIntentId, {
          status      : isTimeout ? 'UNKNOWN' : 'REJECTED',
          errorMessage: err.message,
        });
        state.unlockPair(args.pair, { executionId: partialExecutionId, outcome: 'ERROR' });
        telegramNotify?.(`❌ PARTIAL SELL GAGAL: *${args.pair}*\nError: ${err.message}`);
        throw err;
      }

      let partialFill = partialOrder.price || 0;
      if (!partialFill) {
        // BUG-09: empty catch menelan error getTicker | debug produksi jadi buta
        try { partialFill = (await exchange.getTicker(args.pair)).last; } catch (e) {
          logger.warn(`[executor] getTicker gagal untuk partial fill ${args.pair}: ${e.message}`);
        }
      }
      if (!partialFill) partialFill = pos.currentPrice;
      if (!partialFill || partialFill <= 0) {
        state.unlockPair(args.pair, { executionId: partialExecutionId, outcome: 'ERROR' });
        throw new Error(`Tidak bisa menentukan harga fill untuk partial sell ${args.pair}`);
      }

      // Actual fill dari exchange (spend_coin untuk sell, via parseTradeResult).
      // Dry-run returns coinToSell sebagai amountCoin — fallback-nya identik dengan intent.
      const actualCoinSold = (partialOrder.amountCoin > 0) ? partialOrder.amountCoin : coinToSell;
      const actualRatio    = actualCoinSold / coinToSell;

      // Alert untuk under-fill signifikan (>5% di bawah intent). Over-fill sudah di-cap
      // dan di-warn di state layer — tidak perlu alert kedua untuk kasus yang sama.
      if (actualRatio < 0.95) {
        logger.warn(
          `[executor] PARTIAL_FILL ${args.pair}: actual=${actualCoinSold.toFixed(8)} intent=${coinToSell.toFixed(8)} ratio=${(actualRatio * 100).toFixed(1)}%`
        );
        telegramNotify?.(
          `⚠️ *PARTIAL FILL* *${args.pair}*\n` +
          `Intent: ${coinToSell.toFixed(8)} coin\n` +
          `Actual: ${actualCoinSold.toFixed(8)} coin (${(actualRatio * 100).toFixed(1)}%)\n` +
          `State diupdate dengan actual fill — cek posisi jika perlu intervensi.`
        );
      }

      // soldIDR dihitung setelah order selesai tapi sebelum partialClosePosition —
      // partialClosePosition mutate pos.amountIDR in-place, jadi harus computed dulu.
      // Pakai actual fill ratio supaya cost basis reduction akurat, bukan asumsi intent.
      const soldIDR = pos.amountIDR * (actualCoinSold / pos.amountCoin);

      let updatedPos;
      try {
        updatedPos = state.partialClosePosition(args.pair, fraction, partialFill, partialOrder.orderId, {
          actualAmountCoin    : actualCoinSold,
          // Untuk ladder: trailing TP dan partialTpHit hanya diset pada tier terakhir
          activateTrailing    : !isLadder || isLastTier,
          markPartialHit      : !isLadder || isLastTier,
          // BUG-C2 FIX: increment tpLadderHit di dalam saveState yang sama dengan partial close
          // (atomic). Sebelumnya: markLadderTierHit() dipanggil terpisah → dua saveState → crash
          // di antara keduanya bisa buat tier yang sama fire dua kali di restart berikutnya.
          incrementTpLadderHit: isLadder,
          executionId         : partialExecutionId,
          tpLevel             : args.tp_level ?? null,
        });
      } catch (err) {
        if (err instanceof state.FatalStateError) {
          const ctx = err.context || {};
          Promise.resolve(telegramNotify?.(
            `🚨 *STATE CORRUPTION*\n` +
            `Pair: *${args.pair}*\n` +
            `${err.message}\n` +
            `amountCoin: ${ctx.amountCoin} | fraction: ${ctx.fraction}\n` +
            `executionId: ${partialExecutionId} | tpLevel: ${ctx.tpLevel ?? '-'}\n` +
            `⚠️ Cek posisi manual di Indodax.`
          )).catch(() => {});
        }
        throw err;
      } finally {
        // Selalu unlock | pastikan pair tidak stuck locked meski partialClosePosition throw
        state.unlockPair(args.pair, { executionId: partialExecutionId });
      }

      if (!updatedPos) {
        logger.error(`[executor] partialClosePosition ${args.pair} return null`);
        return `PERINGATAN: Partial sell tereksekusi tapi state tidak bisa diperbarui. Cek posisi manual.`;
      }

      // Hitung realized PnL dari bagian yang dijual | HARUS fee-adjusted, samakan dengan full-close
      // Sebelumnya: raw (exit-entry)*coin tanpa potong fee → realizedPnlIDR inflated → dailyLoss salah
      // → circuit breaker bisa salah tidak terpicu saat akumulasi rugi sudah lewat batas.
      // Partial sell selalu market order → sellFeeType = taker.
      // Pakai actualCoinSold (bukan coinToSell/intent) agar PnL dan daily loss akurat.
      const realized = calcFeeAdjustedPnl(
        pos.entryPrice,
        partialFill,
        actualCoinSold,
        soldIDR,
        pos.buyFeeType || 'taker',
        'taker',
      );
      const realizedPnlPercent = realized.pnlPercent;
      const realizedPnlIDR     = realized.pnlIDR;
      state.recordDailyLoss(realizedPnlIDR);

      // Catat ke trade history | exitReason berbeda per tier untuk analitik yang akurat
      const exitReason = isLadder ? `LADDER_TP_${args.tierNum}` : 'PARTIAL_TP';
      lessons.recordTradeOutcome({
        pair            : pos.pair,
        strategy        : pos.strategy,
        entryPrice      : pos.entryPrice,
        exitPrice       : partialFill,
        pnlPercent      : realizedPnlPercent,
        pnlIDR          : realizedPnlIDR,
        entryTime       : pos.entryTime,
        exitTime        : new Date().toISOString(),
        stopLoss        : pos.stopLoss,
        takeProfit      : pos.takeProfit,
        exitReason,
        indicatorSnapshot: pos.indicatorSnapshot || null,
        positionId      : pos.id,
      });

      // BUG-1 FIX: gunakan updatedPos (state setelah partial close), bukan pos (stale pre-sell)
      const pnlSign = updatedPos.pnlPercent >= 0 ? '+' : '';
      const dryTag  = partialOrder.dryRun ? ' [DRY-RUN]' : '';

      if (isLadder) {
        const tierLabel = isLastTier
          ? `🏁 Trailing TP aktif`
          : `🟡 Ladder TP ${args.tierNum}/${args.totalTiers}`;
        const trailingNote = isLastTier
          ? `Trailing TP aktif dari harga ${formatIDR(partialFill)}`
          : `Sisa posisi lanjut menunggu tier berikutnya`;
        telegramNotify?.(
          `${tierLabel} *${args.pair}*${dryTag}\n` +
          `${(fraction * 100).toFixed(0)}% dijual @ ${formatIDR(partialFill)}\n` +
          `P&L saat ini: ${pnlSign}${formatPercent(updatedPos.pnlPercent)}\n` +
          `Sisa: ${updatedPos.amountCoin.toFixed(8)} coin\n` +
          trailingNote
        );
        logger.info(`[executor] Ladder TP tier ${args.tierNum}/${args.totalTiers} ${args.pair}: ${(fraction * 100).toFixed(0)}% @ ${formatIDR(partialFill)}`);
        return (
          `Ladder TP tier ${args.tierNum}/${args.totalTiers} berhasil${dryTag}!\n` +
          `Pair: ${args.pair}\n` +
          `${(fraction * 100).toFixed(0)}% coin dijual @ ${formatIDR(partialFill)}\n` +
          `Sisa posisi: ${updatedPos.amountCoin.toFixed(8)} coin\n` +
          (isLastTier ? `Trailing TP: aktif dari harga ${formatIDR(partialFill)}` : `Tier berikutnya menunggu threshold berikutnya`)
        );
      }

      telegramNotify?.(
        `🟡 PARTIAL TP *${args.pair}*${dryTag}\n` +
        `${(fraction * 100).toFixed(0)}% dijual @ ${formatIDR(partialFill)}\n` +
        `P&L saat ini: ${pnlSign}${formatPercent(updatedPos.pnlPercent)}\n` +
        `Sisa: ${updatedPos.amountCoin.toFixed(8)} coin | trailing TP aktif`
      );

      logger.info(`[executor] Partial sell ${args.pair}: ${(fraction * 100).toFixed(0)}% @ ${formatIDR(partialFill)}`);
      return (
        `Partial sell berhasil${dryTag}!\n` +
        `Pair: ${args.pair}\n` +
        `${(fraction * 100).toFixed(0)}% coin dijual @ ${formatIDR(partialFill)}\n` +
        `Sisa posisi: ${updatedPos.amountCoin.toFixed(8)} coin\n` +
        `Trailing TP: aktif dari harga ${formatIDR(partialFill)}`
      );
    }

    case 'update_config': {
      updateConfig(args.key, args.value);
      decisionLog.record({ actor: role, action: 'config_update', reasoning: `${args.key} = ${args.value}: ${args.reason}`, outcome: 'Config diperbarui' });
      lessons.addLesson({ content: `Config ${args.key} diubah ke ${args.value}: ${args.reason}`, role: 'ALL', pinned: false });
      return `Config berhasil diperbarui: ${args.key} = ${args.value}`;
    }

    case 'add_lesson': {
      lessons.addLesson({ content: args.content, role: args.role, pinned: args.pinned || false });
      return `Pelajaran ditambahkan: "${args.content}"`;
    }

    case 'get_sentiment': {
      const [fg, ob] = await Promise.all([
        getFearGreedIndex().catch(() => null),
        args.pair ? getOrderbookDepth(args.pair).catch(() => null) : Promise.resolve(null),
      ]);
      return formatSentimentForLLM(fg, ob) || 'Tidak dapat mengambil data sentiment saat ini.';
    }

    case 'setup_grid': {
      if (!args.reasoning || args.reasoning.length < 20) {
        return 'DITOLAK: reasoning wajib diisi minimal 20 karakter';
      }
      if (!args.pair) return 'DITOLAK: pair wajib diisi';
      const capital = parseFloat(args.total_capital_idr);
      if (!isFinite(capital) || capital <= 0) return 'DITOLAK: total_capital_idr harus berupa angka positif';
      // BUG-11: AI bisa pass string → string comparison "1000" >= "200" = true (wrong)
      const _lp = parseFloat(args.lower_price);
      const _up = parseFloat(args.upper_price);
      if (_lp && _up && _lp >= _up) {
        return `DITOLAK: lower_price (${args.lower_price}) harus lebih kecil dari upper_price (${args.upper_price})`;
      }
      const gridCount = args.grid_count || 5;
      if (!Number.isInteger(gridCount) || gridCount < 2 || gridCount > 50) {
        return 'DITOLAK: grid_count harus integer antara 2 dan 50';
      }
      const bal = await exchange.getBalance();
      if (bal.idr < capital) {
        return `DITOLAK: Saldo IDR (${formatIDR(bal.idr)}) tidak cukup untuk modal grid ${formatIDR(capital)}`;
      }

      const grid = await setupGrid({
        pair: args.pair,
        totalCapitalIDR: capital,
        gridCount: gridCount,
        manualLower: args.lower_price || null,
        manualUpper: args.upper_price || null,
      });

      decisionLog.record({
        actor: role,
        action: 'setup_grid',
        pair: args.pair,
        reasoning: args.reasoning,
        outcome: `Grid ${grid.id} aktif | Range: ${formatIDR(grid.lower)}|${formatIDR(grid.upper)} | ${grid.gridCount} levels`,
      });

      telegramNotify?.(`📊 GRID SETUP ${args.pair}\nRange: ${formatIDR(grid.lower)} | ${formatIDR(grid.upper)}\nModal: ${formatIDR(capital)}\nLevels: ${grid.gridCount}\n${args.reasoning}`);

      return [
        `Grid berhasil di-setup${isDryRun ? ' [DRY-RUN]' : ''}!`,
        `ID: ${grid.id}`,
        `Pair: ${args.pair}`,
        `Range: ${formatIDR(grid.lower)} | ${formatIDR(grid.upper)}`,
        `Step: ${formatIDR(grid.gridStep)} per level`,
        `Modal per grid: ${formatIDR(grid.capitalPerGrid)}`,
        `Buy orders dipasang: ${grid.orders.filter((o) => o.type === 'buy').length}`,
      ].join('\n');
    }

    case 'get_active_grids': {
      const grids = getActiveGrids();
      if (!grids.length) return 'Tidak ada grid trading aktif saat ini.';
      return grids.map((g) => {
        const s = getGridSummary(g);
        return [
          `Grid ${s.id} | ${s.pair}`,
          `  Range: ${s.range} | Step: ${s.gridStep}`,
          `  Harga: ${s.currentPrice} | Open orders: ${s.openOrders}`,
          `  Cycles: ${s.completedCycles} | Profit: ${formatIDR(s.totalProfit)} (ROI: ${s.roi})`,
        ].join('\n');
      }).join('\n\n');
    }

    case 'close_grid': {
      const grid = await closeGrid(args.grid_id);
      const s = getGridSummary(grid);

      decisionLog.record({
        actor: role,
        action: 'close_grid',
        pair: grid.pair,
        reasoning: `Grid ${args.grid_id} ditutup`,
        outcome: `Profit: ${formatIDR(grid.totalProfit)} | Cycles: ${grid.completedCycles}`,
      });

      telegramNotify?.(`📊 GRID CLOSED ${grid.pair}\nProfit: ${formatIDR(grid.totalProfit)}\nCycles: ${grid.completedCycles}\nROI: ${s.roi}`);

      return [
        `Grid ${args.grid_id} berhasil ditutup.`,
        `Pair: ${grid.pair}`,
        `Total profit: ${formatIDR(grid.totalProfit)}`,
        `Completed cycles: ${grid.completedCycles}`,
        `ROI: ${s.roi}`,
      ].join('\n');
    }

    default:
      return `Tool tidak dikenal: ${name}`;
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Estimasi slippage jika menjual `amountCoin` coin ke bid side orderbook.
 * Return: rasio slippage (0.005 = 0.5%).  0 jika bids kosong atau data tidak cukup.
 */
function estimateSellSlippage(bids, amountCoin) {
  if (!bids?.length || !amountCoin) return 0;
  const bestBid = parseFloat(bids[0]?.[0] || bids[0]?.price || 0);
  if (!bestBid) return 0;

  let remaining = amountCoin;
  let totalIDR = 0;

  for (const bid of bids) {
    // bids bisa berupa [price, qty] array atau {price, qty} object (tergantung exchange)
    const price = parseFloat(Array.isArray(bid) ? bid[0] : bid.price || 0);
    const qty   = parseFloat(Array.isArray(bid) ? bid[1] : bid.qty || 0);
    if (!price || !qty) continue;

    const fill = Math.min(remaining, qty);
    totalIDR  += fill * price;
    remaining -= fill;
    if (remaining <= 0) break;
  }

  if (remaining > 0) {
    // Orderbook tidak cukup dalam | estimasi sisa dengan harga bid terakhir yang tersedia
    const lastBidRaw = Array.isArray(bids[bids.length - 1]) ? bids[bids.length - 1][0] : bids[bids.length - 1]?.price;
    const lastBid = parseFloat(lastBidRaw) || bestBid; // fallback to bestBid if NaN/zero
    totalIDR += remaining * lastBid;
  }

  const avgPrice = totalIDR / amountCoin;
  if (!isFinite(avgPrice)) return 0;
  return bestBid > 0 ? (bestBid - avgPrice) / bestBid : 0;
}

module.exports = { executeTool, setTelegramNotify };
