/**
 * Indodax Trade API v2 helpers: HMAC-SHA256 signing and response mappers.
 * Pure functions — no network calls, no API keys at module load.
 *
 * Official private docs:
 * https://github.com/btcid/indodax-official-api-docs/blob/master/INDODAX-TradeAPI-2-Private.md
 */

const crypto = require('node:crypto');
const qs = require('node:querystring');

const V2_BASE = 'https://api.indodax.com';
const DEFAULT_RECV_WINDOW = 10000;

function signPayload(secret, payload) {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

/**
 * Build a stable application/x-www-form-urlencoded string.
 * The signature must be computed over this exact string.
 */
function encodeParams(params) {
  const entries = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => [k, String(v)]);
  return qs.stringify(Object.fromEntries(entries));
}

function buildSignedRequest(params, secret, recvWindow = DEFAULT_RECV_WINDOW) {
  const signed = { ...params, recvWindow, timestamp: params.timestamp };
  if (signed.timestamp == null) signed.timestamp = Date.now();
  if (signed.recvWindow == null) signed.recvWindow = recvWindow;
  const payload = encodeParams(signed);
  return { payload, sign: signPayload(secret, payload), params: signed };
}

/** 'SOL/IDR' | 'sol_idr' | 'solidr' → 'SOLIDR' */
function normalizeSymbol(pair) {
  if (typeof pair !== 'string') return '';
  return pair.toUpperCase().replace('/', '').replace('_', '');
}

function toFloat(v, fallback = 0) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : fallback;
}

/** V2 timestamps are ms; Apex callers (startup reconcile) treat submitTime as seconds. */
function toSubmitTimeSeconds(value) {
  const n = toFloat(value, 0);
  if (!n) return 0;
  return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
}

function extractNumericOrderId(value) {
  if (value == null || value === '') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const s = String(value);
  if (/^\d+$/.test(s)) return Number(s);
  const m = s.match(/-(\d+)$/);
  if (m) return Number(m[1]);
  return s;
}

function mapSide(side) {
  return String(side || '').toLowerCase();
}

function qtyOf(o) {
  return toFloat(o.origQty ?? o.oriQty ?? 0);
}

function executedQtyOf(o) {
  return toFloat(o.executedQty ?? 0);
}

/**
 * Normalize a V2 order (open, get, or history row) to the V1-shaped object
 * returned by the old parseOrder().
 */
function mapOrder(o, fallbackPair) {
  const side = mapSide(o.side);
  const price = toFloat(o.price);
  const origQty = qtyOf(o);
  const executed = executedQtyOf(o);
  const remainQty = Math.max(0, origQty - executed);
  const amountIDR = price > 0 ? origQty * price : 0;
  const remainIDR = price > 0 ? remainQty * price : 0;
  const symbol = o.symbol || '';
  return {
    orderId     : extractNumericOrderId(o.orderId),
    pair        : fallbackPair || String(symbol).toLowerCase(),
    type        : side,
    price,
    amount      : amountIDR,
    amountCoin  : origQty,
    remainAmount: remainIDR,
    status      : o.status,
    submitTime  : toSubmitTimeSeconds(o.time ?? o.submitTime),
    finishTime  : o.finishTime ? toSubmitTimeSeconds(o.finishTime) : undefined,
  };
}

function mapAccount(data) {
  const balances = Array.isArray(data?.balances) ? data.balances : [];
  const coins = {};
  let idr = 0;
  let idrFrozen = 0;

  for (const row of balances) {
    const asset = String(row.asset || '').toUpperCase();
    const free = toFloat(row.free);
    const locked = toFloat(row.locked);
    if (asset === 'IDR') {
      idr = free;
      idrFrozen = locked;
      continue;
    }
    if (!asset) continue;
    coins[asset] = { available: free, frozen: locked };
  }

  return { idr, idrFrozen, coins };
}

function mapOpenOrders(data, fallbackPair) {
  const list = Array.isArray(data) ? data : (data?.data || data?.orders || []);
  return list.map((o) => mapOrder(o, fallbackPair));
}

function mapOrderHistory(data, fallbackPair) {
  const list = Array.isArray(data) ? data : (data?.data || data?.orders || []);
  return list.map((o) => mapOrder(o, fallbackPair));
}

function formatQty(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num === 0) return '0';
  const s = num.toFixed(8).replace(/\.?0+$/, '');
  return s || '0';
}

function buildCreateOrderParams({ pair, side, orderType, amountIDR, amountCoin, limitPrice }) {
  const symbol = normalizeSymbol(pair);
  const sideUp = String(side || '').toUpperCase();
  const isLimit = orderType === 'limit' && limitPrice;
  const params = {
    symbol,
    side: sideUp,
    type: isLimit ? 'LIMIT' : 'MARKET',
  };

  if (isLimit) {
    params.price = String(limitPrice);
    if (sideUp === 'BUY') {
      params.quantity = formatQty(amountIDR / limitPrice);
    } else {
      params.quantity = formatQty(amountCoin);
    }
  } else if (sideUp === 'BUY') {
    params.quoteOrderQty = String(Math.round(toFloat(amountIDR)));
  } else {
    params.quantity = formatQty(amountCoin);
  }

  return params;
}

function mapCreateOrder(data, { pair, type, amountIDR, amountCoin, limitPrice } = {}) {
  const executed = toFloat(data?.executedQty);
  const origQty = toFloat(data?.origQty ?? data?.oriQty);
  const price = toFloat(data?.price) || toFloat(limitPrice);
  let outAmountCoin = executed > 0 ? executed : (origQty || toFloat(amountCoin));
  let outAmountIDR = toFloat(amountIDR);
  if (!outAmountIDR && price > 0 && outAmountCoin > 0) {
    outAmountIDR = price * outAmountCoin;
  }
  let actualPrice = price;
  if (type === 'buy' && outAmountCoin > 0 && outAmountIDR > 0) {
    actualPrice = outAmountIDR / outAmountCoin;
  }
  return {
    orderId    : extractNumericOrderId(data?.orderId),
    pair,
    type,
    price      : actualPrice,
    amountIDR  : outAmountIDR,
    amountCoin : outAmountCoin,
  };
}

function mapCancelOrder(data) {
  return {
    orderId     : extractNumericOrderId(data?.orderId),
    symbol      : data?.symbol,
    side        : mapSide(data?.side),
    type        : data?.type,
    price       : toFloat(data?.price),
    origQty     : toFloat(data?.origQty),
    executedQty : toFloat(data?.executedQty),
    fullOrderId : data?.fullOrderId,
  };
}

function isV2ErrorBody(data) {
  return data && typeof data === 'object' && !Array.isArray(data) && data.code != null && data.msg != null;
}

module.exports = {
  V2_BASE,
  DEFAULT_RECV_WINDOW,
  signPayload,
  encodeParams,
  buildSignedRequest,
  normalizeSymbol,
  toSubmitTimeSeconds,
  extractNumericOrderId,
  mapAccount,
  mapOpenOrders,
  mapOrderHistory,
  mapOrder,
  mapCreateOrder,
  mapCancelOrder,
  buildCreateOrderParams,
  formatQty,
  isV2ErrorBody,
};
