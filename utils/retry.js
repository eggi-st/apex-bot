const logger = require('./logger');

async function withRetry(fn, options = {}) {
  const {
    retries: rawRetries = 3,
    baseDelayMs = 1000,
    maxDelayMs = 10000,
    label = 'operation',
  } = options;

  // BUG-FIX | guard retries invalid (negative/zero), minimal 1 attempt
  // Sebelumnya retries=0 atau negative -> for loop tidak masuk, return undefined silently
  const retries = Math.max(1, parseInt(rawRetries, 10) || 1);

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const isLast = attempt === retries;

      // Cek retry-after header (rate limit) | cap 30s agar tidak blocking terlalu lama
      const retryAfter = err?.response?.headers?.['retry-after'];
      if (retryAfter) {
        if (isLast) throw err;
        const retryAfterSec = parseInt(retryAfter, 10);
        // BUG-06: Retry-After: 0 → waitMs=0 → burst request langsung ke API yang rate-limit
        const waitMs = isNaN(retryAfterSec) ? 5000 : Math.max(1000, Math.min(retryAfterSec * 1000, 30000));
        logger.warn(`[retry] ${label} rate-limited, waiting ${Math.round(waitMs / 1000)}s`);
        await sleep(waitMs);
        continue;
      }

      // Invalid nonce: retry sekali dengan nonce yang sudah di-offset
      if (err.isInvalidNonce) {
        if (isLast) throw err;
        logger.warn(`[retry] ${label} invalid nonce | retry dengan nonce offset`);
        await sleep(500);
        continue;
      }

      // 403 HTTP: bisa rate limit (public endpoint) atau IP belum di-whitelist (private endpoint)
      const status = err?.response?.status;
      if (status === 403) {
        const isPrivate = label.includes('privateRequest') || label.includes('trade') || label.includes('getInfo');
        if (isPrivate) {
          logger.error(`[retry] ${label} HTTP 403 | Whitelist IP Anda di customer service Indodax (indodax.com/trade_api)`);
        } else {
          logger.warn(`[retry] ${label} HTTP 403 | rate limit sementara dari Indodax, skip`);
        }
        throw err;
      }

      // Jangan retry kalau bukan error sementara
      if (typeof status === 'number' && status < 500 && status !== 429) {
        throw err;
      }

      if (isLast) throw err;

      const delay = Math.min(baseDelayMs * Math.pow(2, attempt - 1), maxDelayMs);
      logger.warn(`[retry] ${label} failed (attempt ${attempt}/${retries}), retry in ${delay}ms: ${err.message}`);
      await sleep(delay);
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = { withRetry, sleep };
