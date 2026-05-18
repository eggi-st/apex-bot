/**
 * Token Bucket Rate Limiter | throttle semua HTTP call ke Indodax API.
 *
 * Kapasitas berdasarkan observasi empiris Indodax:
 *   Public API  (ticker, OHLCV, orderbook) : ~3 req/detik, burst 10
 *   Private API (trade, balance, orders)   : ~1 req/detik, burst 5
 *
 * Semua HTTP call exchange.js WAJIB consume() dulu sebelum execute.
 *
 * ── Analisa budget API per skenario ──────────────────────────────────────────
 *   Idle (tidak ada posisi)          :  0 req/menit  (priceStream berhenti)
 *   3 posisi aktif (priceStream 5s)  : 12 req/menit  (1 ticker_all = semua pair)
 *   Screener jalan (burst ~60 detik) : ~35 public req  (getOHLCV per kandidat)
 *   Puncak (screener + 3 posisi)     : ~47 public/mnt  (jauh di bawah 180/mnt)
 *   Grid 3 aktif (getOpenOrders/mnt) :  +3 private/mnt
 * ─────────────────────────────────────────────────────────────────────────────
 */

class TokenBucket {
  /**
   * @param {number} refillPerSec  Token yang diisi ulang per detik
   * @param {number} burstCapacity Kapasitas maksimum (token awal = penuh)
   */
  constructor(refillPerSec, burstCapacity) {
    this.refillPerSec = refillPerSec;
    this.burst        = burstCapacity;
    this.tokens       = burstCapacity; // mulai penuh agar tidak throttle di startup
    this.lastRefill   = Date.now();
  }

  /**
   * Konsumsi `cost` token. Jika tidak cukup, tunggu sampai token tersedia.
   * @param {number} cost Default 1
   */
  async consume(cost = 1) {
    // BUG-3: cost > burst menyebabkan deficit tidak pernah terpenuhi (tokens spiral negatif).
    // Clamp ke burst agar always eventually satisfiable.
    if (cost > this.burst) cost = this.burst;

    this._refill();

    if (this.tokens >= cost) {
      this.tokens -= cost;
      return;
    }

    // Hitung berapa lama harus tunggu
    const deficit = cost - this.tokens;
    const waitMs  = Math.ceil((deficit / this.refillPerSec) * 1000);
    await new Promise((resolve) => setTimeout(resolve, waitMs));

    this._refill();
    this.tokens = Math.max(0, this.tokens - cost);
  }

  /** Isi ulang token berdasarkan waktu yang berlalu sejak refill terakhir */
  _refill() {
    const now     = Date.now();
    const elapsed = (now - this.lastRefill) / 1000; // detik
    this.tokens   = Math.min(this.burst, this.tokens + elapsed * this.refillPerSec);
    this.lastRefill = now;
  }

  /** Status saat ini | untuk logging / health check */
  status() {
    this._refill();
    return {
      tokens  : parseFloat(this.tokens.toFixed(2)),
      burst   : this.burst,
      fillRate: `${this.refillPerSec}/s`,
    };
  }
}

// Public API: 3 req/detik, burst 10  → aman untuk OHLCV burst screener
const publicLimiter  = new TokenBucket(3, 10);

// Private API: 1 req/detik, burst 5  → TAPI lebih ketat dari public
const privateLimiter = new TokenBucket(1, 5);

module.exports = { publicLimiter, privateLimiter };
