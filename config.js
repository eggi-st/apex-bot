require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { atomicWriteJSON } = require('./utils/atomicWrite');

const USER_CONFIG_PATH = path.join(__dirname, 'user-config.json');

const defaults = {
  // Risk Management
  maxPositions: 3,
  maxDeploymentIDR: 100000,
  minBalanceReserve: 50000,

  // Exit Conditions
  // SL -4%: dari hasil backtest multi-pair 2021–2025, memotong loss lebih cepat
  //         tanpa terlalu sering kena noise pasar.
  // TP 15%: target lebih lebar agar avg win jauh di atas avg loss (risk-reward ~3.75:1).
  stopLoss: -0.04,
  takeProfit: 0.15,
  // Trailing TP aktif di 8% (>50% dari TP), mundur 2.5% dari puncak.
  trailingTpTrigger: 0.08,
  trailingTpRetracement: 0.025,
  maxHoldDurationHours: 48,

  // ROI Table | disesuaikan dengan TP 15% agar tidak keluar terlalu cepat.
  // Format: [{ minutes: N, roi: X }] | sorted ascending by minutes
  roiTable: [
    { minutes: 60,   roi: 0.10 },  // 10% dalam 1 jam  → exit (momentum sangat kuat)
    { minutes: 180,  roi: 0.07 },  // 7% dalam 3 jam   → exit
    { minutes: 360,  roi: 0.05 },  // 5% dalam 6 jam   → exit
    { minutes: 720,  roi: 0.03 },  // 3% dalam 12 jam  → exit (hindari overnight risk)
  ],

  // Breakeven | geser SL ke +0 saat profit menyentuh trigger.
  // Dipercepat ke 2.5% agar posisi yang sudah untung tidak balik rugi.
  breakevenTrigger: 0.025,

  // StoplossGuard | blokir entry baru jika terlalu banyak SL hit dalam window
  stoplossGuardMaxHits: 3,
  stoplossGuardWindowHours: 1,

  // Auto-blacklist pair yang konsisten rugi
  autoBlacklistMinTrades: 5,
  autoBlacklistMaxWinRate: 0.25,

  // Screening
  minEntryScore: 5,          // min skor rule engine (0–15) untuk lolos ke LLM veto check
  minVolume24hIDR: 500000000,
  maxSpread: 0.005,
  minVolatilityDay: 0.005,
  maxVolatilityDay: 0.10,
  minPriceChangePercent: 0.005,  // 0.5% | stored as fraction (same convention as minVolatilityDay)

  // Scheduling (menit)
  managerIntervalMinutes: 1,
  screenerIntervalMinutes: 30,
  healthCheckIntervalMinutes: 60,

  // LLM
  model: 'anthropic/claude-haiku-4-5-20251001',
  fallbackModel: 'mistralai/mistral-7b-instruct:free',
  temperature: 0.3,
  maxTokens: 4096,
  maxIterations: 15,

  // Safety circuit breakers
  // Default 50.000 IDR | aktif out of the box, bukan 0 (off).
  // Override via .env: DAILY_LOSS_LIMIT_IDR=200000
  dailyLossLimitIDR: (() => {
    const v = parseFloat(process.env.DAILY_LOSS_LIMIT_IDR);
    return isNaN(v) ? 50000 : v;
  })(),

  // Equity curve protection | default 20% drawdown dari peak → blokir entry baru.
  // 0 = disabled. Override dengan nilai lebih kecil untuk proteksi lebih ketat.
  equityCurveDrawdownLimit: (() => {
    const v = parseFloat(process.env.EQUITY_CURVE_DRAWDOWN_LIMIT);
    return isNaN(v) ? 0.20 : v;
  })(),

  // Trading hours filter | jam WIB yang diblokir untuk entry baru (low liquidity / high risk)
  // Kosong = tidak ada filter. Contoh: [1,2,3,4] untuk blokir 01:00-04:59 WIB
  noEntryHoursWIB: [],

  // Dynamic position sizing | min/max modal per posisi
  minDeploymentIDR: 50000,

  // Dynamic cooldown | waktu tunggu berbeda setelah SL vs TP
  cooldownAfterSlMinutes: 120,   // 2 jam setelah stop loss
  cooldownAfterTpMinutes: 15,    // 15 menit setelah take profit

  // Exchange
  exchange: 'indodax',

  // Volume quality & pump filter
  maxVolumeSpike: 5,          // reject jika volume hari ini > N× rata-rata 7 hari (0 = disabled)
  maxDailyPriceChange: 0.35,  // reject jika harga naik > X dalam 24 jam terakhir (0 = disabled)
  maxDailyPriceDrop: -0.20,   // reject jika harga turun > X dalam 24 jam (negatif; 0 = disabled) — guard rug/liquidation cascade

  // Market cap filter via CoinGecko (0 = disabled)
  minMarketCapUSD: 150000000, // BUG-7 FIX: 150 juta USD (bukan 150 ribu)
  maxMarketCapUSD: 0,

  // BTC Funding Rate dari Binance Futures (fapi.binance.com).
  // Default: false karena Binance/Bybit/OKX diblokir di Indonesia (Kominfo).
  // Aktifkan kalau pakai VPN/proxy yang bisa reach fapi.binance.com.
  // Saat off: bot skip call ke Binance, tidak ada timeout 6s tiap screener cycle.
  enableFundingRate: false,

  // ── Format signal weights di prompt LLM ──────────────────────────────────
  // 'normal' : satu signal per baris dengan bar visual + label "↑ terpercaya"
  //            Lebih readable manusia, ~180 token per cycle.
  // 'compact': kelompok 3 per baris, format key=value, ~70 token per cycle (hemat 60%).
  //            ⚠️  Risiko: behavior AI mungkin sedikit berbeda. Format kurang umum
  //            untuk weight context, belum di-validate via A/B test. Disarankan
  //            test 1 minggu di dry-run dulu sebelum pakai di live.
  // Default: 'normal' (aman, behavior stabil).
  signalWeightsFormat: 'normal',

  // Notif Telegram saat Market Health pause start/end.
  // Event-driven (hanya saat transition pause↔non-pause), bukan periodic.
  // Cooldown 2 jam tetap berlaku untuk cegah flapping di sekitar threshold.
  // Set false kalau benar-benar tidak butuh alert.
  notifyMarketHealthChange: true,

  // Pairs yang di-whitelist (kosong = semua pair IDR)
  whitelistPairs: [],
  // Pairs yang di-blacklist
  blacklistPairs: ['USDT/IDR', 'USDC/IDR', 'BUSD/IDR'],

  // ── Korelasi antar posisi (Minggu 2) ──────────────────────────────────────
  // Kelompok pair yang bergerak searah | bot hanya boleh buka 1 posisi per grup.
  // Kosong = tidak ada filter korelasi.
  correlationGroups: [
    ['BTC/IDR', 'ETH/IDR', 'BNB/IDR', 'SOL/IDR', 'AVAX/IDR', 'MATIC/IDR', 'ARB/IDR', 'OP/IDR'],
    ['USDT/IDR', 'USDC/IDR', 'DAI/IDR'],
  ],
  maxPerCorrelationGroup: 1,

  // ── Grid stop-loss (Minggu 2) ──────────────────────────────────────────────
  // Grid ditutup otomatis jika harga turun X% di bawah batas bawah range.
  // 0.08 = tutup jika harga jatuh 8% di bawah lower.  0 = disabled.
  gridStopLossPercent: 0.08,

  // ── Slippage guard (Minggu 4) ──────────────────────────────────────────────
  // Jika estimasi slippage market sell > threshold, otomatis pakai limit order.
  // 0 = disabled.  0.005 = 0.5% | nilai yang cukup konservatif untuk Indodax.
  slippageGuardThreshold: 0.005,

  // ── Partial Take Profit (scale-out, LEGACY) ────────────────────────────────
  // Jual sebagian posisi di TP awal, biarkan sisanya berjalan dengan trailing TP.
  // CATATAN: dilewati jika `tpLadder` di bawah aktif (non-empty). Biarkan false
  // selama tpLadder dipakai supaya tidak terjadi dua jalur partial-exit paralel.
  partialTpEnabled: false,
  partialTpTrigger: 0.05,   // 5% (hanya berlaku jika tpLadder kosong & partialTpEnabled=true)
  partialTpFraction: 0.5,   // jual 50% saat trigger

  // ── Per-Category Exit Strategy ─────────────────────────────────────────────
  // Mode 'global'       | pakai stopLoss/takeProfit/tpLadder/dll dari root config.
  // Mode 'per_category' | lookup kategori pair (utils/category.js) lalu apply
  //                       strategyProfiles[kategori] sebagai override.
  //                       Field yang tidak di-override di profile fallback ke global.
  // Field yang TIDAK pernah di-override (selalu global):
  //   maxPositions, dailyLossLimitIDR, cooldown*, minBalanceReserve, screening
  //   filters, circuit breakers, equity curve.
  // Hanya parameter EXIT yang per-kategori (SL/TP/Ladder/BE/Trailing/MaxHold).
  exitStrategyMode: 'global',

  // Default profile per kategori | di-tune kasar berdasarkan karakter umum:
  //   large_cap : pergerakan smooth, ladder rapat, exit cepat
  //   mid_cap   : balanced (paling dekat dengan default global)
  //   small_cap : volatile sedang, exit moderat
  //   memecoin  : volatile ekstrem, ladder lebar, hold pendek
  // Validator harmonisasi (validateTpLadder) di-apply ke setiap profile.
  strategyProfiles: {
    large_cap: {
      stopLoss: -0.03,
      takeProfit: 0.08,
      breakevenTrigger: 0.015,
      trailingTpTrigger: 0.05,
      trailingTpRetracement: 0.02,
      maxHoldDurationHours: 24,
      tpLadder: [
        { roi: 0.02, fraction: 0.30 },
        { roi: 0.04, fraction: 0.30 },
        { roi: 0.06, fraction: 0.40 },
      ],
    },
    mid_cap: {
      // Dekat dengan default global | minim override
      stopLoss: -0.04,
      takeProfit: 0.15,
      breakevenTrigger: 0.025,
      trailingTpTrigger: 0.08,
      trailingTpRetracement: 0.025,
      maxHoldDurationHours: 24,
      tpLadder: [
        { roi: 0.03, fraction: 0.30 },
        { roi: 0.06, fraction: 0.30 },
        { roi: 0.10, fraction: 0.40 },
      ],
    },
    small_cap: {
      stopLoss: -0.05,
      takeProfit: 0.20,
      breakevenTrigger: 0.03,
      trailingTpTrigger: 0.10,
      trailingTpRetracement: 0.03,
      maxHoldDurationHours: 18,
      tpLadder: [
        { roi: 0.04, fraction: 0.30 },
        { roi: 0.08, fraction: 0.30 },
        { roi: 0.14, fraction: 0.40 },
      ],
    },
    memecoin: {
      stopLoss: -0.06,
      takeProfit: 0.30,
      breakevenTrigger: 0.04,
      trailingTpTrigger: 0.15,
      trailingTpRetracement: 0.04,
      maxHoldDurationHours: 12,
      tpLadder: [
        { roi: 0.05, fraction: 0.40 },   // ambil agresif di awal | memecoin sering reverse
        { roi: 0.12, fraction: 0.35 },
        { roi: 0.20, fraction: 0.40 },
      ],
    },
  },

  // ── N-tier Take Profit Ladder (DIREKOMENDASIKAN) ───────────────────────────
  // Jual posisi bertahap di beberapa level profit. Setelah tier terakhir
  // selesai, trailing TP otomatis aktif pada sisa posisi.
  //
  // Format: [{ roi, fraction }, ...] | urut menanjak by roi.
  //   roi      | P&L fee-adjusted threshold (0.03 = +3%)
  //   fraction | fraksi dari posisi SISA yang dijual di tier ini (BUKAN total)
  //
  // [] = disabled (fallback ke partialTp legacy bila partialTpEnabled=true).
  //
  // ── Aturan harmonisasi dengan setting lain ─────────────────────────────────
  //   1. tpLadder[0].roi (+3%) > breakevenTrigger (+2.5%)
  //        → SL bergeser ke entry DULU, baru tier 1 mulai ambil profit.
  //   2. Tier roi harus naik monoton.
  //   3. Tier terakhir.roi (+10%) > trailingTpTrigger (+8%)
  //        → scheduler menahan trailing sampai semua tier ladder selesai,
  //          lalu trailing langsung aktif pada sisa (~29%).
  //   4. takeProfit (+15%) > tier terakhir
  //        → flat-TP jadi safety net untuk gap-up tiba-tiba.
  //   5. ROI Table tetap berlaku pada sisa setelah ladder selesai
  //        (lihat checkExitConditions). Berfungsi sebagai time-decay exit
  //        untuk posisi sisa yang stagnan.
  //   6. stopLoss (-4%) tidak terpengaruh | kalau crash sebelum tier 1,
  //        full SL seperti perilaku tanpa ladder.
  //
  // ── Realized fraction (untuk validasi mental) ──────────────────────────────
  //   Tier 1: 0.30 dari 100%        → realized 30.0%, sisa 70.0%
  //   Tier 2: 0.30 dari 70%         → realized 21.0%, sisa 49.0%
  //   Tier 3: 0.40 dari 49%         → realized 19.6%, sisa 29.4% → trailing TP
  //
  // ── Skenario contoh ────────────────────────────────────────────────────────
  //   Wash trade (peak +5% lalu balik ke BE 0%):
  //     T1 fire (+3% × 30%) + T2 fire (+5% × 21%) + sisa 49% kena BE
  //     = 0.9% + 1.05% + 0% = +1.95% (vs 0% tanpa ladder)
  //   Bullish (+15% rally lalu trailing):
  //     T1 + T2 + T3 + trailing exit ~+12.5%
  //     = 0.9% + 1.8% + 2.94% + 3.68% ≈ +9.3%
  //     Trade-off: kehilangan ~5% upside untuk konsistensi.
  tpLadder: [
    { roi: 0.03, fraction: 0.30 },  // Tier 1 | kunci profit cepat, hindari wash trade
    { roi: 0.06, fraction: 0.30 },  // Tier 2 | konfirmasi momentum
    { roi: 0.10, fraction: 0.40 },  // Tier 3 | sisa diserahkan ke trailing
  ],

  // ── ATR Dynamic SL/TP (Bulan depan) ──────────────────────────────────────
  // Gunakan ATR(14) dari OHLCV 1H untuk hitung SL/TP yang proporsional
  // terhadap volatilitas pair | pair volatile dapat SL lebih lebar, pair quiet lebih ketat.
  // false = pakai stopLoss/takeProfit flat dari config (perilaku lama).
  // true  = SL = -(atrSlMultiplier × ATR / entryPrice), TP = atrTpMultiplier × ATR / entryPrice.
  // Selalu dibatasi di antara atrSlMin/atrSlMax dan atrTpMin/atrTpMax.
  atrDynamicSlTp: false,
  atrSlMultiplier: 2.5,   // SL = 2.5× ATR di bawah entry
  atrTpMultiplier: 3.5,   // TP = 3.5× ATR di atas entry (risk-reward ~1.4×)
  atrSlMin: -0.15,        // floor: SL tidak lebih dari -15%
  atrSlMax: -0.03,        // ceiling: SL minimal -3% (lindungi dari spread noise)
  atrTpMin:  0.03,        // floor: TP minimal 3%
  atrTpMax:  0.25,        // ceiling: TP tidak lebih dari 25%

  // ── Limit Order Entry (Minggu ini) ────────────────────────────────────────
  // Gunakan limit order saat entry untuk mencegah slippage di order book tipis.
  // Limit price = best ask × limitOrderSlipCap (default 0.3% di atas ask).
  // Order tetap mengisi hampir seketika karena harga ≥ ask, tapi tidak akan
  // tereksekusi di atas batas ini jika pasar tiba-tiba bergerak.
  // true = aktif (disarankan), false = pakai market order seperti sebelumnya.
  limitOrderEntry: true,
  // Faktor pengaman: limitPrice = ask × (1 + limitOrderSlipCap).
  // 0.003 = max slippage +0.3% dari ask saat order ditempatkan.
  limitOrderSlipCap: 0.003,
};

// ─── Trading Profiles ─────────────────────────────────────────────────────────
// Preset siap pakai. Aktifkan via user-config.json: { "activeProfile": "stabil" }
// Priority merge: defaults → profile → user-config (user-config selalu menang).
// Profile hanya override field yang relevan; field lain tetap pakai defaults.

const PROFILES = {
  // balanced (tampil sebagai "Default"): tidak ada override — identik dengan defaults
  balanced: {},

  // stabil (tampil sebagai "Konservatif"): filter ketat, circuit breaker sensitif, LLM konservatif.
  // Cocok untuk: modal kecil, pasar sideways/bearish, pengguna baru.
  stabil: {
    maxPositions:               2,
    equityCurveDrawdownLimit:   0.15,
    stoplossGuardMaxHits:       2,
    minEntryScore:              6,
    minVolume24hIDR:            1_000_000_000,
    maxSpread:                  0.003,
    maxVolumeSpike:             4,
    maxDailyPriceChange:        0.25,
    maxDailyPriceDrop:          -0.15,
    minMarketCapUSD:            300_000_000,
    cooldownAfterSlMinutes:     180,
    cooldownAfterTpMinutes:     30,
    noEntryHoursWIB:            [1, 2, 3, 4],
    autoBlacklistMinTrades:     4,
    autoBlacklistMaxWinRate:    0.30,
    temperature:                0.2,
  },

  // dryrun: maksimalkan frekuensi trade simulasi agar bot cepat belajar.
  //   Circuit breaker & cooldown dilonggarkan — tidak ada uang nyata yang
  //   bergerak selama DRY_RUN=true di .env aktif.
  // CATATAN: profile ini TIDAK otomatis aktifkan DRY_RUN. Set DRY_RUN=true
  //   di .env untuk benar-benar blokir order nyata ke Indodax.
  dryrun: {
    minEntryScore:              4,    // lebih rendah → lebih banyak entry → lebih banyak data belajar
    cooldownAfterSlMinutes:     5,    // cooldown sangat pendek → bot cepat coba lagi
    cooldownAfterTpMinutes:     5,
    dailyLossLimitIDR:          0,    // nonaktif → tidak ada yg menghentikan simulasi
    stoplossGuardMaxHits:       0,    // nonaktif → biarkan bot terus belajar walau banyak SL
    equityCurveDrawdownLimit:   0,    // nonaktif → tidak ada equity protection saat simulasi
  },

  // agresif: ladder nonaktif, trailing TP penuh, filter lebih longgar.
  // Cocok untuk: bull market kuat, pengguna berpengalaman, modal lebih besar.
  // PERINGATAN: variance equity lebih tinggi, rugi per periode bisa lebih besar.
  agresif: {
    tpLadder:                   [],       // nonaktif — andalkan trailing TP saja
    trailingTpTrigger:          0.10,     // trailing mulai setelah +10%
    trailingTpRetracement:      0.02,     // exit saat turun 2% dari puncak
    maxHoldDurationHours:       72,       // hold lebih lama untuk tangkap rally penuh
    cooldownAfterSlMinutes:     90,       // re-entry lebih cepat setelah SL
    cooldownAfterTpMinutes:     10,       // kejar peluang berikutnya lebih cepat
    temperature:                0.35,     // LLM sedikit lebih berani ambil peluang
  },
};

const VALID_PROFILES = Object.keys(PROFILES);

// ─── In-memory config cache ────────────────────────────────────────────────────
// getConfig() dipanggil ratusan kali per menit (setiap tool call).
// Cache 5 detik mengurangi disk I/O ~95% tanpa delay yang terasa.

let _configCache    = null;
let _configCacheAt  = 0;
const CONFIG_CACHE_TTL = 5000; // 5 detik

function loadUserConfig() {
  try {
    if (fs.existsSync(USER_CONFIG_PATH)) {
      return JSON.parse(fs.readFileSync(USER_CONFIG_PATH, 'utf8'));
    }
  } catch (err) {
    console.warn(`[config] User config corrupt, pakai defaults: ${err.message}`);
  }
  return {};
}

function getConfig() {
  if (_configCache && Date.now() - _configCacheAt < CONFIG_CACHE_TTL) {
    return _configCache;
  }
  const userConfig    = loadUserConfig();
  const profileName   = userConfig.activeProfile;
  const profileValues = (profileName && PROFILES[profileName]) ? PROFILES[profileName] : {};
  if (profileName && !PROFILES[profileName]) {
    console.warn(`[config] activeProfile '${profileName}' tidak dikenal, diabaikan. Pilihan: ${VALID_PROFILES.join(', ')}`);
  }
  const merged        = { ...defaults, ...profileValues, ...userConfig };
  delete merged.activeProfile; // meta-key, bukan setting trading
  _configCache   = merged;
  _configCacheAt = Date.now();
  return _configCache;
}

/**
 * Validasi struktural & harmonisasi tpLadder.
 * Dipanggil saat updateConfig('tpLadder', ...) DAN saat key terkait diubah.
 * Throw Error dengan pesan jelas agar UI bisa tampilkan ke user.
 */
function validateTpLadder(ladder, fullCfg) {
  if (!Array.isArray(ladder)) throw new Error('tpLadder harus berupa array');
  if (ladder.length === 0) return; // disabled | skip semua aturan

  // 1. Setiap tier harus punya roi & fraction valid
  ladder.forEach((tier, i) => {
    if (!tier || typeof tier.roi !== 'number' || typeof tier.fraction !== 'number') {
      throw new Error(`tpLadder[${i}]: harus { roi: number, fraction: number }`);
    }
    if (tier.roi <= 0)          throw new Error(`tpLadder[${i}].roi harus > 0 (got ${tier.roi})`);
    if (tier.fraction <= 0 || tier.fraction >= 1) {
      throw new Error(`tpLadder[${i}].fraction harus di antara 0 dan 1 exclusive (got ${tier.fraction})`);
    }
  });

  // 2. roi harus naik monoton
  for (let i = 1; i < ladder.length; i++) {
    if (ladder[i].roi <= ladder[i - 1].roi) {
      throw new Error(`tpLadder[${i}].roi (${ladder[i].roi}) harus > tier sebelumnya (${ladder[i - 1].roi})`);
    }
  }

  // 3. Tier 1 > breakevenTrigger (BE harus duluan)
  const beTrigger = fullCfg.breakevenTrigger ?? 0.025;
  if (ladder[0].roi <= beTrigger) {
    throw new Error(
      `tpLadder[0].roi (${ladder[0].roi}) harus > breakevenTrigger (${beTrigger}) | ` +
      `Breakeven harus fire DULU sebelum partial sell pertama.`
    );
  }

  // 4. Tier terakhir > trailingTpTrigger (supaya ladder selesai sebelum trailing aktif)
  const trailTrigger = fullCfg.trailingTpTrigger ?? 0.08;
  const lastTier = ladder[ladder.length - 1];
  if (lastTier.roi <= trailTrigger) {
    throw new Error(
      `tpLadder tier terakhir.roi (${lastTier.roi}) harus > trailingTpTrigger (${trailTrigger}) | ` +
      `Trailing TP baru aktif setelah semua tier ladder selesai.`
    );
  }

  // 5. takeProfit flat harus > tier terakhir (safety net untuk gap-up)
  const flatTp = fullCfg.takeProfit ?? 0.15;
  if (lastTier.roi >= flatTp) {
    throw new Error(
      `tpLadder tier terakhir.roi (${lastTier.roi}) harus < takeProfit (${flatTp}) | ` +
      `Flat TP berfungsi sebagai safety net untuk gap-up.`
    );
  }
}

/**
 * Validasi sebuah strategy profile (per-kategori):
 *   - Aturan harmonisasi sama dengan global, tapi pakai field profile sendiri
 *     (jatuh ke global hanya bila profile tidak override).
 */
function validateStrategyProfile(name, profile, fullCfg) {
  if (!profile || typeof profile !== 'object') {
    throw new Error(`strategyProfiles.${name} harus berupa object`);
  }
  // Merge profile + global untuk dapat threshold efektif
  const merged = {
    breakevenTrigger : profile.breakevenTrigger  ?? fullCfg.breakevenTrigger,
    trailingTpTrigger: profile.trailingTpTrigger ?? fullCfg.trailingTpTrigger,
    takeProfit       : profile.takeProfit        ?? fullCfg.takeProfit,
  };
  if (Array.isArray(profile.tpLadder) && profile.tpLadder.length > 0) {
    try {
      validateTpLadder(profile.tpLadder, merged);
    } catch (err) {
      throw new Error(`strategyProfiles.${name}: ${err.message}`);
    }
  }
}

function validateAllStrategyProfiles(profiles, fullCfg) {
  if (!profiles || typeof profiles !== 'object') return;
  for (const [name, profile] of Object.entries(profiles)) {
    validateStrategyProfile(name, profile, fullCfg);
  }
}

function updateConfig(key, value) {
  if (key === 'activeProfile') {
    if (!VALID_PROFILES.includes(value)) {
      throw new Error(`activeProfile tidak valid: '${value}'. Pilihan: ${VALID_PROFILES.join(', ')}`);
    }
    const userConfig = loadUserConfig();
    userConfig.activeProfile = value;
    try {
      atomicWriteJSON(USER_CONFIG_PATH, userConfig);
    } catch (err) {
      throw new Error(`Gagal menyimpan config: ${err.message}`);
    }
    _configCache = null;
    return;
  }
  // Gunakan hasOwn (bukan `in`) untuk cegah prototype pollution via '__proto__' atau 'constructor'
  if (!Object.prototype.hasOwnProperty.call(defaults, key)) throw new Error(`Config key tidak dikenal: ${key}`);

  // Validasi tipe agar array fields tidak diisi scalar (bisa menyebabkan .includes() crash)
  const defaultVal = defaults[key];
  if (Array.isArray(defaultVal) && !Array.isArray(value)) {
    throw new Error(`Config key '${key}' harus berupa array, diterima: ${typeof value}`);
  }
  // Validasi tipe number agar string tidak korup perbandingan numerik (mis. maxPositions >= "abc" → NaN → selalu false)
  if (typeof defaultVal === 'number' && typeof value !== 'number') {
    throw new Error(`Config key '${key}' harus berupa number, diterima: ${typeof value} ('${value}')`);
  }

  // Validasi harmonisasi untuk key yang saling terkait dengan tpLadder
  const cfg = getConfig();
  if (key === 'tpLadder') {
    validateTpLadder(value, cfg);
  } else if (key === 'strategyProfiles') {
    validateAllStrategyProfiles(value, cfg);
  } else if (key === 'exitStrategyMode') {
    if (value !== 'global' && value !== 'per_category') {
      throw new Error(`exitStrategyMode harus 'global' atau 'per_category' (got '${value}')`);
    }
  } else if (key === 'signalWeightsFormat') {
    if (value !== 'normal' && value !== 'compact') {
      throw new Error(`signalWeightsFormat harus 'normal' atau 'compact' (got '${value}')`);
    }
  } else if (['breakevenTrigger', 'trailingTpTrigger', 'takeProfit'].includes(key)) {
    // Saat threshold terkait diubah, pastikan tpLadder existing masih valid
    const ladder = cfg.tpLadder;
    if (Array.isArray(ladder) && ladder.length > 0) {
      const simulated = { ...cfg, [key]: value };
      try {
        validateTpLadder(ladder, simulated);
      } catch (err) {
        throw new Error(`Perubahan ${key}=${value} melanggar harmonisasi tpLadder: ${err.message}`);
      }
    }
    // Juga re-validate semua profile (yang fallback ke global) saat key global berubah
    const simulatedCfg = { ...cfg, [key]: value };
    try {
      validateAllStrategyProfiles(cfg.strategyProfiles, simulatedCfg);
    } catch (err) {
      throw new Error(`Perubahan ${key}=${value} melanggar harmonisasi profile: ${err.message}`);
    }
  }

  const userConfig = loadUserConfig();
  userConfig[key] = value;
  try {
    atomicWriteJSON(USER_CONFIG_PATH, userConfig);
  } catch (err) {
    throw new Error(`Gagal menyimpan config: ${err.message}`);
  }

  // Invalidate cache agar perubahan langsung terlihat
  _configCache = null;
}

function reloadScreeningThresholds() {
  return getConfig();
}

function getActiveProfile() {
  const userConfig = loadUserConfig();
  const name = userConfig.activeProfile;
  return (name && PROFILES[name]) ? name : 'balanced';
}

const isDryRun = process.env.DRY_RUN === 'true';

const llmConfig = {
  openrouterKey: process.env.OPENROUTER_API_KEY,
  lmStudioUrl: process.env.LM_STUDIO_BASE_URL,
};

const exchangeConfig = {
  apiKey: process.env.INDODAX_API_KEY,
  apiSecret: process.env.INDODAX_API_SECRET,
};

const telegramConfig = {
  token: process.env.TELEGRAM_BOT_TOKEN,
  chatId: process.env.TELEGRAM_CHAT_ID,
};

function getDefaults() {
  return { ...defaults };
}

module.exports = {
  getConfig,
  getDefaults,
  updateConfig,
  validateTpLadder,
  validateStrategyProfile,
  validateAllStrategyProfiles,
  reloadScreeningThresholds,
  getActiveProfile,
  isDryRun,
  llmConfig,
  exchangeConfig,
  telegramConfig,
  PROFILES,
  VALID_PROFILES,
};
