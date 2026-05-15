'use strict';

/**
 * utils/autoCategorize.js | Multi-signal auto-classifier untuk pair.
 *
 * Tiga sinyal independent, di-vote dengan confidence:
 *   1. Market cap (CoinGecko top-250 cache, tolerant fail)
 *   2. ATR% behavioral (dari OHLCV 1H | selalu tersedia, no external dep)
 *   3. Name pattern (regex memecoin keywords)
 *
 * Output: { category, confidence, signals }
 *   - confidence 'high'   : 2+ sinyal sepakat
 *   - confidence 'medium' : 1 sinyal kuat (mcap atau name), sisanya ambigu
 *   - confidence 'low'    : sinyal disagreement atau cuma 1 lemah
 *
 * Dipakai oleh:
 *   - bot/categoryDiscovery.js (daily job, persist ke pair-categories-auto.json)
 *   - utils/category.js (live fallback bila pair tidak ada di file manual/auto)
 */

const logger = require('./logger');

const VALID_CATEGORIES = ['large_cap', 'mid_cap', 'small_cap', 'memecoin'];

// ─── Signal 1: Market Cap ─────────────────────────────────────────────────────

/**
 * Klasifikasi by market cap USD.
 *   > $10B   → large_cap
 *   $1-10B   → mid_cap
 *   $100M-1B → small_cap
 *   < $100M  → memecoin (low cap usually = high vol behavior)
 *
 * Threshold lebih ketat dari versi sebelumnya | DOGE ($20B) yang sebenarnya
 * memecoin behavior bisa terklasifikasi salah kalau threshold large_cap terlalu rendah.
 * Tapi karena DOGE biasanya di manual mapping, ini ok untuk fallback automatic.
 *
 * Return null bila marketCapUSD tidak valid.
 */
function classifyByMarketCap(marketCapUSD) {
  // BUG-FIX | reject non-number type explicitly (string compare di JS bisa tricky)
  if (typeof marketCapUSD !== 'number') return null;
  if (!marketCapUSD || !isFinite(marketCapUSD) || marketCapUSD <= 0) return null;
  if (marketCapUSD >= 10_000_000_000) return 'large_cap';
  if (marketCapUSD >= 1_000_000_000)  return 'mid_cap';
  if (marketCapUSD >= 100_000_000)    return 'small_cap';
  return 'memecoin';
}

// ─── Signal 2: ATR behavioral ─────────────────────────────────────────────────

/**
 * Klasifikasi by ATR% (Average True Range relatif harga).
 * Indikator volatilitas | semakin tinggi, semakin memecoin-like.
 *
 * Threshold dari empirical observation pair Indodax:
 *   ATR ≤ 2%   → large_cap behavior
 *   ATR 2-5%   → mid_cap
 *   ATR 5-10%  → small_cap
 *   ATR > 10%  → memecoin
 *
 * @param {number} atrPercent - ATR / lastClose (decimal, misal 0.05 = 5%)
 */
function classifyByATR(atrPercent) {
  // BUG-FIX | strict type check (sama dengan classifyByMarketCap)
  if (typeof atrPercent !== 'number') return null;
  if (!isFinite(atrPercent) || atrPercent <= 0) return null;
  if (atrPercent <= 0.02) return 'large_cap';
  if (atrPercent <= 0.05) return 'mid_cap';
  if (atrPercent <= 0.10) return 'small_cap';
  return 'memecoin';
}

// ─── Signal 3: Name pattern ───────────────────────────────────────────────────

// Keywords kuat memecoin | match HIGH confidence
const MEME_KEYWORDS_STRONG = [
  'PEPE', 'SHIB', 'DOGE', 'INU', 'FLOKI', 'BONK', 'WIF', 'BRETT',
  'POPCAT', 'MEW', 'MOG', 'NEIRO', 'TURBO', 'BABYDOGE', 'MOODENG',
  'PNUT', 'CHILLGUY', 'PONKE', 'FARTCOIN', 'ZEREBRO', 'GOAT',
  'AIXBT', 'VIRTUAL', 'JELLY', 'TROLL', 'WOJAK', 'CHAD',
];

// Pattern fuzzy | match MEDIUM confidence
const MEME_PATTERNS_FUZZY = [
  /\bMEME/i, /CAT$/i, /FROG/i, /MOON/i, /^BABY/i, /ELON/i, /TRUMP/i,
];

/**
 * Klasifikasi by name pattern.
 * Memecoin punya naming convention yang khas. Bukan signal definitive
 * (HBAR/IDR tidak mengandung pola meme, tapi DOGE juga "dog" reference).
 *
 * Return:
 *   { vote: 'memecoin', matched: 'PEPE', strength: 'strong'|'fuzzy' }
 *   atau null bila tidak match
 */
function classifyByName(pair) {
  if (!pair) return null;
  const base = pair.split('/')[0]?.toUpperCase() || '';

  // Strong match dulu
  for (const kw of MEME_KEYWORDS_STRONG) {
    if (base.includes(kw)) {
      return { vote: 'memecoin', matched: kw, strength: 'strong' };
    }
  }

  // Fuzzy pattern
  for (const re of MEME_PATTERNS_FUZZY) {
    if (re.test(base)) {
      return { vote: 'memecoin', matched: re.source, strength: 'fuzzy' };
    }
  }

  return null;
}

// ─── Signal fusion ────────────────────────────────────────────────────────────

/**
 * Combine semua sinyal jadi keputusan akhir dengan confidence score.
 *
 * Logika:
 *   - 2+ sinyal sepakat → confidence 'high'
 *   - Mcap & ATR sepakat di kategori non-memecoin, name pattern matched memecoin
 *     → confidence 'medium', kategori = memecoin (name pattern menang karena spesifik)
 *   - 1 sinyal saja → confidence 'medium' bila mcap, 'low' bila ATR/name saja
 *   - Tidak ada sinyal → null (caller pakai fallback)
 *
 * @param {object} inputs
 * @param {number} [inputs.marketCapUSD]
 * @param {number} [inputs.atrPercent]
 * @param {string} [inputs.pair]
 * @returns {{
 *   category: string, confidence: 'high'|'medium'|'low',
 *   signals: { marketCap?: object, atr?: object, name?: object }
 * } | null}
 */
function classify({ marketCapUSD, atrPercent, pair }) {
  const signals = {};

  const mcapVote = classifyByMarketCap(marketCapUSD);
  if (mcapVote) {
    signals.marketCap = { value: marketCapUSD, vote: mcapVote };
  }

  const atrVote = classifyByATR(atrPercent);
  if (atrVote) {
    signals.atr = { value: atrPercent, vote: atrVote };
  }

  const nameSig = classifyByName(pair);
  if (nameSig) {
    signals.name = nameSig;
  }

  // Count votes
  const votes = [];
  if (mcapVote) votes.push({ source: 'mcap', cat: mcapVote });
  if (atrVote)  votes.push({ source: 'atr',  cat: atrVote });
  if (nameSig)  votes.push({ source: 'name', cat: nameSig.vote });

  if (votes.length === 0) return null;

  // ── Special case: name pattern strong match → memecoin menang ────────────
  //    Alasan: nama spesifik sangat informatif. PEPE-mu tidak akan tiba-tiba
  //    jadi DeFi blue chip walau mcap pernah tembus $10B.
  if (nameSig && nameSig.strength === 'strong') {
    const consensus = votes.filter((v) => v.cat === 'memecoin').length;
    return {
      category   : 'memecoin',
      confidence : consensus >= 2 ? 'high' : 'medium',
      signals,
    };
  }

  // ── Hitung mayoritas dari semua votes ────────────────────────────────────
  const tally = {};
  for (const v of votes) tally[v.cat] = (tally[v.cat] || 0) + 1;
  const sorted = Object.entries(tally).sort((a, b) => b[1] - a[1]);
  const [winner, winnerCount] = sorted[0];

  // Confidence:
  //   3 vote sepakat → high
  //   2 vote sepakat (dari 2-3 votes) → high
  //   Mayoritas 1 (semua disagree) → low
  //   Cuma 1 sinyal → medium kalau mcap, low kalau lainnya
  let confidence;
  if (votes.length >= 2 && winnerCount === votes.length) {
    confidence = 'high';
  } else if (winnerCount >= 2) {
    confidence = 'high';
  } else if (votes.length === 1) {
    confidence = (votes[0].source === 'mcap') ? 'medium' : 'low';
  } else {
    confidence = 'low';
  }

  return { category: winner, confidence, signals };
}

module.exports = {
  classify,
  classifyByMarketCap,
  classifyByATR,
  classifyByName,
  VALID_CATEGORIES,
};
