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

  // ROI Table — disesuaikan dengan TP 15% agar tidak keluar terlalu cepat.
  // Format: [{ minutes: N, roi: X }] — sorted ascending by minutes
  roiTable: [
    { minutes: 60,   roi: 0.10 },  // 10% dalam 1 jam  → exit (momentum sangat kuat)
    { minutes: 180,  roi: 0.07 },  // 7% dalam 3 jam   → exit
    { minutes: 360,  roi: 0.05 },  // 5% dalam 6 jam   → exit
    { minutes: 720,  roi: 0.03 },  // 3% dalam 12 jam  → exit (hindari overnight risk)
  ],

  // Breakeven — geser SL ke +0 saat profit menyentuh trigger.
  // Dipercepat ke 2.5% agar posisi yang sudah untung tidak balik rugi.
  breakevenTrigger: 0.025,

  // StoplossGuard — blokir entry baru jika terlalu banyak SL hit dalam window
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
  minPriceChangePercent: 0.005,  // 0.5% — stored as fraction (same convention as minVolatilityDay)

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
  // Default 50.000 IDR — aktif out of the box, bukan 0 (off).
  // Override via .env: DAILY_LOSS_LIMIT_IDR=200000
  dailyLossLimitIDR: (() => {
    const v = parseFloat(process.env.DAILY_LOSS_LIMIT_IDR);
    return isNaN(v) ? 50000 : v;
  })(),

  // Equity curve protection — default 20% drawdown dari peak → blokir entry baru.
  // 0 = disabled. Override dengan nilai lebih kecil untuk proteksi lebih ketat.
  equityCurveDrawdownLimit: (() => {
    const v = parseFloat(process.env.EQUITY_CURVE_DRAWDOWN_LIMIT);
    return isNaN(v) ? 0.20 : v;
  })(),

  // Trading hours filter — jam WIB yang diblokir untuk entry baru (low liquidity / high risk)
  // Kosong = tidak ada filter. Contoh: [1,2,3,4] untuk blokir 01:00-04:59 WIB
  noEntryHoursWIB: [],

  // Dynamic position sizing — min/max modal per posisi
  minDeploymentIDR: 50000,

  // Dynamic cooldown — waktu tunggu berbeda setelah SL vs TP
  cooldownAfterSlMinutes: 120,   // 2 jam setelah stop loss
  cooldownAfterTpMinutes: 15,    // 15 menit setelah take profit

  // Exchange
  exchange: 'indodax',

  // Volume quality & pump filter
  maxVolumeSpike: 5,          // reject jika volume hari ini > N× rata-rata 7 hari (0 = disabled)
  maxDailyPriceChange: 0.35,  // reject jika harga naik > X dalam 24 jam terakhir (0 = disabled)

  // Market cap filter via CoinGecko (0 = disabled)
  minMarketCapUSD: 150000000, // BUG-7 FIX: 150 juta USD (bukan 150 ribu)
  maxMarketCapUSD: 0,

  // Pairs yang di-whitelist (kosong = semua pair IDR)
  whitelistPairs: [],
  // Pairs yang di-blacklist
  blacklistPairs: ['USDT/IDR', 'USDC/IDR', 'BUSD/IDR'],

  // ── Korelasi antar posisi (Minggu 2) ──────────────────────────────────────
  // Kelompok pair yang bergerak searah — bot hanya boleh buka 1 posisi per grup.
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
  // 0 = disabled.  0.005 = 0.5% — nilai yang cukup konservatif untuk Indodax.
  slippageGuardThreshold: 0.005,

  // ── Partial Take Profit (scale-out) ────────────────────────────────────────
  // Jual sebagian posisi di TP awal, biarkan sisanya berjalan dengan trailing TP.
  // false = disabled (default — perilaku exit all-or-nothing seperti sebelumnya).
  partialTpEnabled: false,
  // P&L threshold untuk trigger partial exit (fee-adjusted). 0.05 = 5%.
  partialTpTrigger: 0.05,
  // Fraksi posisi yang dijual saat partial TP. 0.5 = jual 50%, sisakan 50%.
  partialTpFraction: 0.5,

  // ── N-tier Take Profit Ladder ──────────────────────────────────────────────
  // Jual posisi secara bertahap di beberapa level profit.
  // Format: [{ roi: 0.05, fraction: 0.25 }, { roi: 0.10, fraction: 0.33 }, ...]
  //   roi      — P&L fee-adjusted threshold untuk trigger tier ini (misal 0.05 = +5%)
  //   fraction — fraksi posisi SISA yang dijual pada tier ini (0.25 = 25% dari sisa)
  // Setelah tier terakhir, trailing TP otomatis aktif pada sisa posisi.
  // [] = disabled (pakai partialTp lama).
  tpLadder: [],

  // ── ATR Dynamic SL/TP (Bulan depan) ──────────────────────────────────────
  // Gunakan ATR(14) dari OHLCV 1H untuk hitung SL/TP yang proporsional
  // terhadap volatilitas pair — pair volatile dapat SL lebih lebar, pair quiet lebih ketat.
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
  const userConfig = loadUserConfig();
  _configCache    = { ...defaults, ...userConfig };
  _configCacheAt  = Date.now();
  return _configCache;
}

function updateConfig(key, value) {
  if (!(key in defaults)) throw new Error(`Config key tidak dikenal: ${key}`);

  // Validasi tipe agar array fields tidak diisi scalar (bisa menyebabkan .includes() crash)
  const defaultVal = defaults[key];
  if (Array.isArray(defaultVal) && !Array.isArray(value)) {
    throw new Error(`Config key '${key}' harus berupa array, diterima: ${typeof value}`);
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
  reloadScreeningThresholds,
  isDryRun,
  llmConfig,
  exchangeConfig,
  telegramConfig,
};
