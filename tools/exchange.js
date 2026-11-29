const axios  = require('axios');
const crypto = require('node:crypto');
const qs     = require('node:querystring');
const { withRetry }               = require('../utils/retry');
const { toFloat }                 = require('../utils/number');
const { publicLimiter, privateLimiter } = require('../utils/rateLimiter');
const logger   = require('../utils/logger');
const { isDryRun, dryRunVirtualIDR, exchangeConfig } = require('../config');
const { isVirtualBalanceEnabled, applyVirtualBalance } = require('../utils/virtualBalance');
const v2 = require('./indodaxV2');

const PUBLIC_BASE  = 'https://indodax.com/api';
const PRIVATE_BASE = 'https://indodax.com/tapi';

function isV2() {
  return exchangeConfig.apiVersion !== 1;
}

// ─── Ticker-all cache (semua harga sekaligus, hemat request) ──────────────────
// Cache ini dipakai oleh screener & getTicker biasa.
// Untuk real-time exit detection, priceStream.js bypass cache ini dan poll langsung.

let tickerAllCache     = null;
let tickerAllCachedAt  = 0;
let tickerAllFetching  = null;
const TICKER_CACHE_TTL = 300000; // 5 menit | screener & manager tidak butuh lebih fresh

async function getTickerAll() {
  if (tickerAllCache && Date.now() - tickerAllCachedAt < TICKER_CACHE_TTL) {
    return tickerAllCache;
  }
  // Deduplicate concurrent fetches | return the same promise to all callers
  if (tickerAllFetching) return tickerAllFetching;
  tickerAllFetching = (async () => {
    await publicLimiter.consume();
    return withRetry(async () => {
      const r = await axios.get(`${PUBLIC_BASE}/ticker_all`, { timeout: 15000 });
      return r.data.tickers;
    }, { label: 'getTickerAll' });
  })().then((res) => {
    tickerAllCache    = res;
    tickerAllCachedAt = Date.now();
    tickerAllFetching = null;
    return res;
  }).catch((err) => {
    // BUG-05: error di-swallow tanpa log → rate limit melonjak silent saat ticker_all down
    logger.warn(`[exchange] getTickerAll gagal: ${err.message} | fallback ke individual endpoint`);
    tickerAllFetching = null;
    throw err;
  });
  return tickerAllFetching;
}

// ─── Public API (tidak perlu auth) ───────────────────────────────────────────

async function getTicker(pair) {
  const tickerKey = normalizePairUnderscore(pair);
  const urlSymbol = normalizePair(pair);
  const coinKey   = tickerKey.replace('_idr', '').replace('_usdt', '');
  try {
    const all = await getTickerAll();
    const t   = all?.[tickerKey];
    if (t) {
      return {
        pair,
        high      : toFloat(t.high),
        low       : toFloat(t.low),
        last      : toFloat(t.last),
        buy       : toFloat(t.buy),
        sell      : toFloat(t.sell),
        volume    : toFloat(t.vol_idr || t.vol_usdt || 0),
        volumeCoin: toFloat(t[`vol_${coinKey}`] || 0),
      };
    }
  } catch { /* fallback ke individual */ }

  // Fallback: individual endpoint (rate-limited)
  await publicLimiter.consume();
  return withRetry(async () => {
    const res = await axios.get(`${PUBLIC_BASE}/${urlSymbol}/ticker`, { timeout: 10000 });
    const t   = res.data?.ticker;
    if (!t) throw new Error(`Ticker data tidak tersedia untuk ${pair}`);
    return {
      pair,
      high      : toFloat(t.high),
      low       : toFloat(t.low),
      last      : toFloat(t.last),
      buy       : toFloat(t.buy),
      sell      : toFloat(t.sell),
      volume    : toFloat(t.vol_idr || t.vol_usdt || 0),
      volumeCoin: toFloat(t[`vol_${coinKey}`] || 0),
    };
  }, { label: `getTicker(${pair})` });
}

// Dedup concurrent getFreshTicker calls untuk pair yang sama.
// Mencegah 3 buy order simultan ke pair sama → 3× consume rate limit.
const _freshTickerPending = new Map();

async function getFreshTicker(pair) {
  if (_freshTickerPending.has(pair)) return _freshTickerPending.get(pair);

  const urlSymbol = normalizePair(pair);
  const coinKey   = normalizePairUnderscore(pair).replace('_idr', '').replace('_usdt', '');

  const promise = (async () => {
    await publicLimiter.consume();
    return withRetry(async () => {
      const res = await axios.get(`${PUBLIC_BASE}/${urlSymbol}/ticker`, { timeout: 10000 });
      const t   = res.data?.ticker;
      if (!t) throw new Error(`Ticker data tidak tersedia untuk ${pair}`);
      return {
        pair,
        high      : toFloat(t.high),
        low       : toFloat(t.low),
        last      : toFloat(t.last),
        buy       : toFloat(t.buy),
        sell      : toFloat(t.sell),
        volume    : toFloat(t.vol_idr || t.vol_usdt || 0),
        volumeCoin: toFloat(t[`vol_${coinKey}`] || 0),
      };
    }, { label: `getFreshTicker(${pair})` });
  })().finally(() => _freshTickerPending.delete(pair));

  _freshTickerPending.set(pair, promise);
  return promise;
}

async function getOrderBook(pair) {
  const symbol = normalizePair(pair);
  await publicLimiter.consume();
  try {
    return await withRetry(async () => {
      const res     = await axios.get(`${PUBLIC_BASE}/${symbol}/depth`, { timeout: 8000 });
      const bids    = res.data.buy  || [];
      const asks    = res.data.sell || [];
      const bestBid = toFloat(bids[0]?.[0] || 0);
      const bestAsk = toFloat(asks[0]?.[0] || 0);
      const spread  = (bestAsk > 0 && bestBid > 0 && bestAsk > bestBid)
        ? (bestAsk - bestBid) / bestAsk
        : 1.0;
      return { pair, bids, asks, bestBid, bestAsk, spread };
    }, { label: `getOrderBook(${pair})` });
  } catch (err) {
    // Fallback: estimasi spread dari ticker (sudah cached) jika /depth tidak tersedia
    try {
      const t = await getTicker(pair);
      const bestBid = t.buy  || 0;
      const bestAsk = t.sell || 0;
      const spread  = (bestAsk > 0 && bestBid > 0 && bestAsk > bestBid)
        ? (bestAsk - bestBid) / bestAsk
        : 0.005; // default 0.5% jika tidak ada data
      return { pair, bids: [], asks: [], bestBid, bestAsk, spread, fallback: true };
    } catch {
      throw err; // rethrow jika ticker juga gagal
    }
  }
}

async function getOHLCV(pair, timeframe = '1h', limit = 100) {
  const symbol = normalizePair(pair);
  // Indodax pakai string '1D' untuk daily, angka menit untuk timeframe lain
  const tfMap     = { '15m': 15, '1h': 60, '4h': 240, '1d': '1D' };
  const tf        = tfMap[timeframe] || 60;
  const tfMinutes = typeof tf === 'number' ? tf : 1440;

  await publicLimiter.consume();
  return withRetry(async () => {
    const res = await axios.get(`https://indodax.com/tradingview/history_v2`, {
      params: {
        symbol: symbol.toUpperCase(),
        tf,
        from: Math.floor(Date.now() / 1000) - tfMinutes * 60 * limit,
        to  : Math.floor(Date.now() / 1000),
      },
    });
    const d = res.data;

    // Format baru: array of objects {Time, Open, High, Low, Close, Volume}
    if (Array.isArray(d)) {
      return d.map((c) => ({
        // c.Time bisa dalam detik (Unix) atau milidetik tergantung versi API.
        // Jika > 1e10 → sudah milidetik; jika <= 1e10 → detik, kalikan 1000.
        time  : c.Time > 1e10 ? c.Time : c.Time * 1000,
        open  : c.Open,
        high  : c.High,
        low   : c.Low,
        close : c.Close,
        volume: parseFloat(c.Volume) || 0,
      }));
    }

    // Format lama: {s, t, o, h, l, c, v}
    if (d.s !== 'ok') {
      logger.warn(`[exchange] OHLCV ${symbol} tf=${tf} gagal: status="${d.s}"`);
      return [];
    }
    return d.t.map((time, i) => ({
      time  : time * 1000,
      open  : d.o[i],
      high  : d.h[i],
      low   : d.l[i],
      close : d.c[i],
      volume: d.v[i],
    }));
  }, { label: `getOHLCV(${pair})` });
}

let allPairsCache    = null;
let allPairsCachedAt = 0;
const PAIRS_CACHE_TTL = 3600000; // 1 jam

async function getAllPairs() {
  if (allPairsCache && Date.now() - allPairsCachedAt < PAIRS_CACHE_TTL) {
    return allPairsCache;
  }
  await publicLimiter.consume();
  const result = await withRetry(async () => {
    const res = await axios.get(`${PUBLIC_BASE}/pairs`);
    return res.data.map((p) => ({
      id            : p.id,
      symbol        : p.symbol,
      baseCurrency  : p.base_currency,
      tradedCurrency: p.traded_currency,
      pair          : `${p.traded_currency.toUpperCase()}/${p.base_currency.toUpperCase()}`,
      minOrder      : toFloat(p.trade_min_base_currency),
      priceDecimals : p.price_round,
    }));
  }, { label: 'getAllPairs' });
  allPairsCache    = result;
  allPairsCachedAt = Date.now();
  return result;
}

// ─── Private API (butuh auth) ─────────────────────────────────────────────────

function buildSignature(params) {
  const body = qs.stringify(params);
  const hmac = crypto.createHmac('sha512', exchangeConfig.apiSecret);
  return { body, sign: hmac.update(body).digest('hex') };
}

function assertKeys() {
  if (!exchangeConfig.apiKey || !exchangeConfig.apiSecret) {
    throw new Error('INDODAX_API_KEY dan INDODAX_API_SECRET belum diset di .env');
  }
}

async function privateRequestV1(method, params = {}) {
  assertKeys();
  params.method = method;

  await privateLimiter.consume(); // private lebih ketat: 1/detik, burst 5
  return withRetry(async () => {
    // Nonce harus fresh setiap attempt (Indodax tolak nonce yang stale saat retry)
    params.nonce = Date.now();
    const { body, sign } = buildSignature(params);

    const res = await axios.post(PRIVATE_BASE, body, {
      headers: {
        'Key'         : exchangeConfig.apiKey,
        'Sign'        : sign,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      timeout: 10000,
    });

    if (res.data.success !== 1) {
      const errMsg = res.data.error || JSON.stringify(res.data);

      // Invalid nonce: timestamp server tidak sinkron | tambah offset lalu retry
      // Docs resmi: "add 86400 to the nonce" (dalam detik); karena nonce kita ms, pakai 86400000
      if (errMsg.toLowerCase().includes('invalid nonce')) {
        const nonceErr = new Error(`INVALID_NONCE: ${errMsg}`);
        nonceErr.isInvalidNonce = true;
        throw nonceErr;
      }

      // 403-equivalent dari API level: IP belum di-whitelist
      if (errMsg.toLowerCase().includes('no permission') || errMsg.toLowerCase().includes('unauthorized')) {
        throw new Error(`Indodax API error: ${errMsg} | Pastikan izin kunci dan (jika diatur) IP sudah benar di indodax.com/trade_api.`);
      }

      throw new Error(`Indodax API error: ${errMsg}`);
    }

    const result = res.data.return;
    if (result == null) throw new Error(`Indodax API: ${method} sukses tapi return null`);
    return result;
  }, { label: `privateRequest(${method})` });
}

async function privateRequestV2(httpMethod, path, params = {}) {
  assertKeys();
  await privateLimiter.consume();
  return withRetry(async () => {
    const { payload, sign } = v2.buildSignedRequest(
      { ...params, timestamp: Date.now() },
      exchangeConfig.apiSecret,
      v2.DEFAULT_RECV_WINDOW,
    );

    const headers = {
      'Accept'  : 'application/json',
      'X-APIKEY': exchangeConfig.apiKey,
      'Sign'    : sign,
    };

    const method = httpMethod.toUpperCase();
    let url = `${v2.V2_BASE}${path}`;
    const axiosOpts = {
      headers,
      timeout: 10000,
      validateStatus: () => true,
    };

    let res;
    if (method === 'POST') {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      res = await axios.post(url, payload, axiosOpts);
    } else {
      url = `${url}?${payload}`;
      res = await axios.request({ method, url, ...axiosOpts });
    }

    const data = res.data;
    if (v2.isV2ErrorBody(data) || (res.status >= 400)) {
      const code = data?.code;
      const errMsg = data?.msg || (typeof data === 'string' ? data : JSON.stringify(data || { status: res.status }));

      if (code === -1021 || String(errMsg).toLowerCase().includes('invalid timestamp')) {
        const tsErr = new Error(`INVALID_TIMESTAMP: ${errMsg}`);
        tsErr.isInvalidTimestamp = true;
        throw tsErr;
      }
      if (code === -1022 || String(errMsg).toLowerCase().includes('invalid nonce') || String(errMsg).toLowerCase().includes('invalid') && String(errMsg).toLowerCase().includes('signature')) {
        const sigErr = new Error(`Indodax API error: ${errMsg}`);
        sigErr.isInvalidSignature = true;
        throw sigErr;
      }
      if (code === -2015 || /no permission|unauthorized|invalid tapi version/i.test(String(errMsg))) {
        throw new Error(`Indodax API error: ${errMsg} | Cek izin kunci (View/Trade), versi TAPIv2, dan (jika diatur) IP di indodax.com/trade_api.`);
      }
      throw new Error(`Indodax API error: ${errMsg}`);
    }

    return data;
  }, { label: `privateRequestV2(${httpMethod} ${path})` });
}

function overlayVirtualBalance(real) {
  // Hanya overlay IDR saat dry-run + anggaran > 0. Live tidak berubah.
  // Tetap memanggil API akun (di atas) untuk cek koneksi dan saldo koin nyata;
  // tidak menempatkan order.
  if (!isVirtualBalanceEnabled({ isDryRun, virtualIDR: dryRunVirtualIDR })) {
    return real;
  }
  const { getPositions } = require('../state');
  return applyVirtualBalance(real, {
    enabled: true,
    budget: dryRunVirtualIDR,
    positions: getPositions(),
  });
}

async function getBalance() {
  let real;
  if (isV2()) {
    const data = await privateRequestV2('GET', '/api/v2/account');
    real = v2.mapAccount(data);
  } else {
    const data          = await privateRequestV1('getInfo');
    const balance       = data.balance      || {};
    const balanceFrozen = data.balance_hold || {};

    // Gabung kunci dari balance DAN balance_hold | coin bisa ada di frozen tapi bukan di available
    const allCoinKeys = new Set([
      ...Object.keys(balance),
      ...Object.keys(balanceFrozen),
    ]);
    allCoinKeys.delete('idr');

    real = {
      idr      : toFloat(balance.idr),
      idrFrozen: toFloat(balanceFrozen.idr),
      coins    : [...allCoinKeys].reduce((acc, k) => {
        acc[k.toUpperCase()] = {
          available: toFloat(balance[k]       || 0),
          frozen   : toFloat(balanceFrozen[k] || 0),
        };
        return acc;
      }, {}),
    };
  }

  return overlayVirtualBalance(real);
}

async function getOpenOrders(pair) {
  if (isV2()) {
    const params = {};
    const symbol = v2.normalizeSymbol(pair);
    if (symbol) params.symbol = symbol;
    const data = await privateRequestV2('GET', '/api/v2/openOrders', params);
    return v2.mapOpenOrders(data, pair);
  }
  const symbol = normalizePairPrivate(pair);
  const data   = await privateRequestV1('openOrders', { pair: symbol });
  return (data.orders || []).map(parseOrder);
}

async function getOrderHistory(pair, count = 20) {
  if (isV2()) {
    const symbol = v2.normalizeSymbol(pair);
    const limit  = Math.max(10, Math.min(1000, count || 20));
    const data   = await privateRequestV2('GET', '/api/v2/order/histories', { symbol, limit });
    return v2.mapOrderHistory(data, pair);
  }
  const symbol = normalizePairPrivate(pair);
  const data   = await privateRequestV1('orderHistory', { pair: symbol, count });
  return (data.orders || []).map(parseOrder);
}

async function placeBuyOrder({ pair, amountIDR, orderType = 'market', limitPrice = null }) {
  if (isDryRun) {
    logger.info(`[DRY-RUN] BUY ${pair} | Rp ${amountIDR} | type: ${orderType} | price: ${limitPrice || 'market'}`);
    return {
      dryRun   : true,
      orderId  : `dry_${Date.now()}`,
      pair,
      type     : 'buy',
      amountIDR,
      orderType,
      price    : limitPrice,
    };
  }

  if (isV2()) {
    const params = v2.buildCreateOrderParams({
      pair, side: 'BUY', orderType, amountIDR, limitPrice,
    });
    const data = await privateRequestV2('POST', '/api/v2/order', params);
    logger.info(`[BUY] ${pair} | Rp ${amountIDR} | Order ID: ${data.orderId}`);
    return v2.mapCreateOrder(data, { pair, type: 'buy', amountIDR, limitPrice });
  }

  const symbol = normalizePairPrivate(pair);
  const params = { pair: symbol, type: 'buy', idr: amountIDR };

  if (orderType === 'limit' && limitPrice) {
    params.price = limitPrice;
  } else {
    params.price = 0; // market order di Indodax: price = 0
  }

  const data = await privateRequestV1('trade', params);
  logger.info(`[BUY] ${pair} | Rp ${amountIDR} | Order ID: ${data.order_id}`);
  return parseTradeResult(data, pair, 'buy');
}

async function placeSellOrder({ pair, amountCoin, orderType = 'market', limitPrice = null }) {
  if (isDryRun) {
    const ticker    = await getTicker(pair).catch(() => ({ last: null }));
    const fillPrice = limitPrice || ticker.last || null;
    logger.info(`[DRY-RUN] SELL ${pair} | ${amountCoin} coin | type: ${orderType} | price: ${fillPrice}`);
    return {
      dryRun   : true,
      orderId  : `dry_${Date.now()}`,
      pair,
      type     : 'sell',
      amountCoin,
      orderType,
      price    : fillPrice,
    };
  }

  // BUG-06: pair tanpa '/' menyebabkan coinSymbol = seluruh string → params API salah
  if (!pair || !pair.includes('/')) throw new Error(`Format pair tidak valid di placeSellOrder: "${pair}"`);

  if (isV2()) {
    const params = v2.buildCreateOrderParams({
      pair, side: 'SELL', orderType, amountCoin, limitPrice,
    });
    const data = await privateRequestV2('POST', '/api/v2/order', params);
    logger.info(`[SELL] ${pair} | ${amountCoin} | Order ID: ${data.orderId}`);
    return v2.mapCreateOrder(data, { pair, type: 'sell', amountCoin, limitPrice });
  }

  const symbol     = normalizePairPrivate(pair);
  const coinSymbol = pair.split('/')[0].toLowerCase();

  const params = { pair: symbol, type: 'sell', [coinSymbol]: amountCoin };

  if (orderType === 'limit' && limitPrice) {
    params.price = limitPrice;
  } else {
    params.price = 0;
  }

  const data = await privateRequestV1('trade', params);
  logger.info(`[SELL] ${pair} | ${amountCoin} | Order ID: ${data.order_id}`);
  return parseTradeResult(data, pair, 'sell');
}

async function cancelOrder(pair, orderId, orderType) {
  if (isDryRun) {
    logger.info(`[DRY-RUN] CANCEL order ${orderId} on ${pair}`);
    return { dryRun: true, orderId };
  }

  if (isV2()) {
    const params = {
      symbol : v2.normalizeSymbol(pair),
      orderId: v2.extractNumericOrderId(orderId),
    };
    const data = await privateRequestV2('DELETE', '/api/v2/order', params);
    return v2.mapCancelOrder(data);
  }

  const symbol = normalizePairPrivate(pair);
  return privateRequestV1('cancelOrder', {
    pair    : symbol,
    order_id: orderId,
    type    : orderType,
  });
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Public API URL: 'SOL/IDR' → 'solidr'
function normalizePair(pair) {
  // BUG-FIX | guard non-string input | hindari crash kalau caller pass null/number
  if (typeof pair !== 'string') return '';
  return pair.toLowerCase().replace('/', '').replace('_', '');
}

// ticker_all key: 'SOL/IDR' → 'sol_idr'
function normalizePairUnderscore(pair) {
  if (typeof pair !== 'string') return '';
  if (pair.includes('/')) return pair.toLowerCase().replace('/', '_');
  if (pair.includes('_')) return pair.toLowerCase();
  return pair.toLowerCase();
}

// Private API: 'SOL/IDR' → 'solidr'
function normalizePairPrivate(pair) {
  if (typeof pair !== 'string') return '';
  return pair.toLowerCase().replace('/', '').replace('_', '');
}

function parseOrder(o) {
  // Untuk sell orders, Indodax memakai field order_<coin> (mis. order_sol) bukan order_idr.
  // Ekstrak coin symbol dari pair name (mis. "solidr" → "sol") untuk reconciliation sell.
  const coinSymbol = (o.pair || '').replace(/idr$|usdt$/, '').toLowerCase();
  return {
    orderId    : o.order_id,
    pair       : o.pair,
    type       : o.type,
    price      : toFloat(o.price),
    amount     : toFloat(o.order_idr || o.order_rp || 0),
    amountCoin : toFloat(coinSymbol ? (o[`order_${coinSymbol}`] || 0) : 0),
    remainAmount: toFloat(o.remain_idr || o.remain_rp || 0),
    status     : o.status,
    submitTime : o.submit_time,
    finishTime : o.finish_time,
  };
}

function parseTradeResult(data, pair, type) {
  const coinSymbol  = normalizePairPrivate(pair).replace(/idr$/, '').replace(/usdt$/, '');
  const amountCoin  = toFloat(data[`receive_${coinSymbol}`] || data[`spend_${coinSymbol}`] || 0);
  const amountIDR   = toFloat(data.receive_idr || data.spend_idr || 0);

  // Hitung actual fill price dari spend/receive aktual (bukan data.price yang merupakan
  // harga limit yang disubmit | bisa beda dari fill aktual jika ada price improvement).
  // Fallback ke data.price hanya jika pembagian tidak bisa dihitung.
  const spendIDR    = type === 'buy'  ? toFloat(data.spend_idr  || 0) : 0;
  const receiveIDR  = type === 'sell' ? toFloat(data.receive_idr || 0) : 0;
  const spendCoin   = type === 'sell' ? toFloat(data[`spend_${coinSymbol}`]   || 0) : 0;
  const receiveCoin = type === 'buy'  ? toFloat(data[`receive_${coinSymbol}`] || 0) : 0;

  let actualPrice = toFloat(data.price);
  if (type === 'buy'  && receiveCoin > 0 && spendIDR   > 0) actualPrice = spendIDR   / receiveCoin;
  if (type === 'sell' && spendCoin   > 0 && receiveIDR > 0) actualPrice = receiveIDR / spendCoin;

  return {
    orderId  : data.order_id,
    pair,
    type,
    price    : actualPrice,
    amountIDR,
    amountCoin,
  };
}

// ─── Position Reconciliation ─────────────────────────────────────────────────

async function reconcilePositions(positions) {
  const balance = await getBalance();
  const results = [];

  for (const pos of positions) {
    if (pos.status !== 'active') continue;

    const coinSymbol = pos.pair.split('/')[0].toUpperCase();
    const coinData   = balance.coins[coinSymbol];
    const available  = coinData?.available || 0;
    const frozen     = coinData?.frozen    || 0;
    const total      = available + frozen;

    // Allow 10% tolerance (fees, rounding, partial fills)
    const expectedMin = pos.amountCoin * 0.90;
    const ok          = total >= expectedMin;

    results.push({
      pair       : pos.pair,
      positionId : pos.id,
      coinSymbol,
      expectedCoin: pos.amountCoin,
      actualCoin : total,
      available,
      frozen,
      ok,
      status     : ok ? 'ok' : 'missing',
    });
  }

  return results;
}

module.exports = {
  getTicker,
  getFreshTicker,
  getTickerAll,
  getOrderBook,
  getOHLCV,
  getAllPairs,
  getBalance,
  getOpenOrders,
  getOrderHistory,
  placeBuyOrder,
  placeSellOrder,
  cancelOrder,
  normalizePair,
  reconcilePositions,
};
