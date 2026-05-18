/**
 * priceStream | real-time harga via polling ticker_all setiap 5 detik.
 *
 * Mengapa polling ticker_all bukan WebSocket per pair:
 *   1. ticker_all = 1 HTTP call untuk semua pair | lebih efisien dari N calls
 *   2. Indodax tidak punya WebSocket publik yang stabil & terdokumentasi
 *   3. Interval 5 detik cukup responsif untuk SL/TP exit detection
 *
 * Budget API:
 *   - Stream aktif  (ada posisi)  : 12 req/menit  (1 call ticker_all / 5s)
 *   - Stream tidak aktif           :  0 req/menit  (stop otomatis)
 *   - Stream dibanding polling lama: polling 30s + N×getTicker → HEMAT ~80%
 *
 * Penggunaan:
 *   const { subscribe, getLastPrice } = require('./priceStream');
 *   const unsub = subscribe('BTC/IDR', (price, pair) => { ... });
 *   // Ketika selesai:
 *   unsub();
 */

const axios  = require('axios');
const logger = require('./logger');
const { publicLimiter } = require('./rateLimiter');

const PUBLIC_BASE      = 'https://indodax.com/api';
const POLL_INTERVAL_MS = 5000; // 5 detik = 12 req/menit

/** pair → Set<callback(price, pair)> */
const subscribers  = new Map();
/** pair → harga terakhir yang diketahui */
const _lastPrices  = {};
/** ref ke setInterval */
let _pollInterval  = null;
/** flag mencegah concurrent poll */
let _polling       = false;

// ─── Internal polling ─────────────────────────────────────────────────────────

async function _poll() {
  if (_polling) return; // skip jika poll sebelumnya belum selesai
  _polling = true;
  try {
    await publicLimiter.consume(); // rate limit | 1 token per call
    const res = await axios.get(`${PUBLIC_BASE}/ticker_all`, { timeout: 10000 });
    const tickers = res.data?.tickers;
    if (!tickers) {
      // return di dalam try tetap eksekusi finally (_polling di-reset) — stream aman
      logger.warn('[priceStream] ticker_all: field tickers tidak ada dalam response');
      return;
    }

    for (const [pair, cbSet] of subscribers.entries()) {
      const key = pair.toLowerCase().replace('/', '_');
      const t   = tickers[key];
      if (!t) continue;

      const price = parseFloat(t.last);
      if (!price || price <= 0) continue;

      const prev = _lastPrices[pair];
      _lastPrices[pair] = price;

      // Panggil callbacks | setiap tick, bukan hanya saat harga berubah
      // (biar exit poller selalu jalan, tidak macet saat harga flat)
      for (const cb of cbSet) {
        try {
          Promise.resolve(cb(price, pair)).catch((err) => {
            // BUG-02: err bisa non-Error (string/null) → err.message crash atau undefined
            logger.warn(`[priceStream] Callback error ${pair}: ${String(err?.message ?? err)}`);
          });
        } catch (err) {
          logger.warn(`[priceStream] Callback sync error ${pair}: ${String(err?.message ?? err)}`);
        }
      }

      if (prev && prev !== price) {
        // Log hanya saat harga berubah agar tidak spammy
        // (debug level | dihilangkan dari prod log)
      }
    }
  } catch (err) {
    logger.warn(`[priceStream] Poll gagal: ${err.message}`);
  } finally {
    _polling = false;
  }
}

function _startPolling() {
  if (_pollInterval) return;
  // Langsung poll sekali agar harga tersedia sebelum interval pertama
  _poll().catch(() => {});
  _pollInterval = setInterval(_poll, POLL_INTERVAL_MS);
  logger.info(`[priceStream] Aktif | polling ticker_all setiap ${POLL_INTERVAL_MS / 1000}s (12 req/mnt)`);
}

function _stopPolling() {
  if (!_pollInterval) return;
  clearInterval(_pollInterval);
  _pollInterval = null;
  logger.info('[priceStream] Berhenti | tidak ada subscriber aktif');
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Subscribe ke update harga untuk satu pair.
 * @param {string}   pair  Contoh: 'BTC/IDR'
 * @param {Function} cb    Dipanggil (price: number, pair: string) setiap tick
 * @returns {Function}     Fungsi unsubscribe | panggil saat posisi ditutup
 */
function subscribe(pair, cb) {
  // BUG-FIX | validate pair string & callback function, hindari silent failure
  if (typeof pair !== 'string' || !pair) {
    logger.warn(`[priceStream] subscribe: pair invalid (${typeof pair}), abaikan`);
    return () => {}; // no-op unsubscribe
  }
  if (typeof cb !== 'function') {
    logger.warn(`[priceStream] subscribe ${pair}: callback bukan function (${typeof cb}), abaikan`);
    return () => {};
  }
  if (!subscribers.has(pair)) subscribers.set(pair, new Set());
  subscribers.get(pair).add(cb);
  _startPolling();
  return () => unsubscribe(pair, cb);
}

/**
 * Subscribe ke beberapa pair sekaligus dengan satu callback.
 * @param {string[]} pairs
 * @param {Function} cb    Dipanggil (price: number, pair: string)
 * @returns {Function}     Fungsi unsubscribe untuk semua pair sekaligus
 */
function subscribeMany(pairs, cb) {
  const unsubs = pairs.map((p) => subscribe(p, (price) => cb(price, p)));
  return () => unsubs.forEach((fn) => fn());
}

/**
 * Hapus satu subscriber.
 */
function unsubscribe(pair, cb) {
  const s = subscribers.get(pair);
  if (!s) return;
  s.delete(cb);
  if (s.size === 0) subscribers.delete(pair);
  if (subscribers.size === 0) _stopPolling();
}

/**
 * Harga terakhir yang diketahui untuk pair.
 * Null jika belum pernah ada data (stream belum jalan atau pair tidak ada di Indodax).
 * @param {string} pair
 * @returns {number|null}
 */
function getLastPrice(pair) {
  return _lastPrices[pair] ?? null;
}

/**
 * Berapa pair yang sedang disubscribe.
 */
function getSubscriberCount() {
  return subscribers.size;
}

/**
 * Bersihkan semua subscriber dan hentikan polling.
 * Panggil saat bot shutdown.
 */
function stopAll() {
  subscribers.clear();
  _stopPolling();
}

module.exports = { subscribe, subscribeMany, unsubscribe, getLastPrice, getSubscriberCount, stopAll };
