/**
 * Unit tests for Indodax Trade API v2 signing and response mapping.
 * No network calls and no user credentials — uses the published example
 * from the official TAPIv2 private documentation only.
 */

const v2 = require('../tools/indodaxV2');

// Published example from INDODAX-TradeAPI-2-Private.md "SIGNED Endpoint Examples".
// These values are public documentation test vectors, not a live account.
const DOCS_VECTOR = {
  query : 'symbol=btcidr&limit=100&timestamp=1578304294000&recvWindow=5000',
  secret: 'f60617a68fcce028f0a90bc9eb765d17379eb548cc935c01a7ee3186eecf870e9b68f27a31bcfe8d',
  sign  : '58b503019a8f2754af7097b4d981913a8dca9e5cb2b408061cbd48736a940558',
};

const SAMPLE_ACCOUNT = {
  canTrade: true,
  canWithdraw: false,
  canWithdrawFiat: true,
  accountType: 'individual',
  balances: [
    { asset: 'IDR', free: '1500000.00', locked: '25000.00' },
    { asset: 'BTC', free: '0.001', locked: '0.0002' },
    { asset: 'SOL', free: '2.5', locked: '0' },
  ],
  uid: 1776329213,
};

const SAMPLE_OPEN_ORDERS = [
  {
    symbol: 'BTCIDR',
    orderId: 6423,
    clientOrderId: 'clientx-sj82ks82j',
    side: 'SELL',
    price: '421004000',
    stopPrice: '135632',
    origQty: '0.02000000',
    executedQty: '0',
    status: 'NEW',
    type: 'LIMIT',
    time: 1723442692520,
    fullOrderId: 'btcidr-limit-6423',
  },
];

const SAMPLE_HISTORY = {
  data: [
    {
      orderId: 'aaveidr-limit-3568',
      clientOrderId: 'clientx-2',
      symbol: 'aaveidr',
      side: 'SELL',
      type: 'LIMIT',
      status: 'FILLED',
      price: '1564455',
      oriQty: '0.1',
      executedQty: '0.1',
      submitTime: 1723442692520,
      finishTime: 1723442692520,
    },
    {
      orderId: 'btcidr-limit-31695',
      clientOrderId: 'btcidr-limit-31695',
      symbol: 'btcidr',
      side: 'BUY',
      type: 'LIMIT',
      status: 'CANCELLED',
      price: '1000',
      oriQty: '10',
      executedQty: '0',
      submitTime: 1781153210349,
      finishTime: 1781153238386,
    },
  ],
};

const SAMPLE_CREATE = {
  symbol: 'BTCIDR',
  orderId: 6423,
  clientOrderId: 'btcidr-buy-1',
  side: 'BUY',
  type: 'MARKET',
  origQty: '0.001',
  executedQty: '0.001',
  fullOrderId: 'btcidr-market-6423',
};

module.exports = function runIndodaxV2Tests(test, assert) {
  console.log('\n[Indodax TAPIv2]');

  test('signPayload mencocokkan vektor resmi dokumen V2', () => {
    const got = v2.signPayload(DOCS_VECTOR.secret, DOCS_VECTOR.query);
    assert(got === DOCS_VECTOR.sign, `signature tidak cocok: ${got}`);
  });

  test('signPayload peka terhadap perubahan payload', () => {
    const got = v2.signPayload(DOCS_VECTOR.secret, DOCS_VECTOR.query + '&foo=1');
    assert(got !== DOCS_VECTOR.sign, 'payload berbeda harus menghasilkan signature berbeda');
  });

  test('encodeParams + signPayload konsisten untuk query yang sama', () => {
    const payload = v2.encodeParams({
      symbol: 'btcidr',
      limit: 100,
      timestamp: 1578304294000,
      recvWindow: 5000,
    });
    assert(payload === DOCS_VECTOR.query, `encodeParams merubah urutan/format: ${payload}`);
    assert(v2.signPayload(DOCS_VECTOR.secret, payload) === DOCS_VECTOR.sign);
  });

  test('DEFAULT_RECV_WINDOW adalah 10000', () => {
    assert(v2.DEFAULT_RECV_WINDOW === 10000);
  });

  test('normalizeSymbol menerima SOL/IDR, sol_idr, solidr', () => {
    assert(v2.normalizeSymbol('SOL/IDR') === 'SOLIDR');
    assert(v2.normalizeSymbol('sol_idr') === 'SOLIDR');
    assert(v2.normalizeSymbol('solidr') === 'SOLIDR');
    assert(v2.normalizeSymbol('BTCIDR') === 'BTCIDR');
  });

  test('toSubmitTimeSeconds mengubah milidetik V2 ke detik (untuk startup reconcile)', () => {
    assert(v2.toSubmitTimeSeconds(1723442692520) === 1723442692);
    assert(v2.toSubmitTimeSeconds(1723442692) === 1723442692);
    assert(v2.toSubmitTimeSeconds(0) === 0);
  });

  test('extractNumericOrderId mendukung ID numerik dan fullOrderId', () => {
    assert(v2.extractNumericOrderId(6423) === 6423);
    assert(v2.extractNumericOrderId('6423') === 6423);
    assert(v2.extractNumericOrderId('btcidr-limit-6423') === 6423);
    assert(v2.extractNumericOrderId('aaveidr-limit-3568') === 3568);
  });

  test('mapAccount menormalisasi balances ke bentuk getBalance lama', () => {
    const bal = v2.mapAccount(SAMPLE_ACCOUNT);
    assert(bal.idr === 1500000, `idr=${bal.idr}`);
    assert(bal.idrFrozen === 25000, `idrFrozen=${bal.idrFrozen}`);
    assert(bal.coins.BTC.available === 0.001, 'BTC available');
    assert(bal.coins.BTC.frozen === 0.0002, 'BTC frozen');
    assert(bal.coins.SOL.available === 2.5, 'SOL available');
    assert(bal.coins.IDR === undefined, 'IDR tidak boleh masuk coins');
  });

  test('mapOpenOrders: type huruf kecil, amount IDR, submitTime dalam detik', () => {
    const [o] = v2.mapOpenOrders(SAMPLE_OPEN_ORDERS, 'BTC/IDR');
    assert(o.type === 'sell', `type=${o.type}`);
    assert(o.orderId === 6423, `orderId=${o.orderId}`);
    assert(o.pair === 'BTC/IDR', `pair=${o.pair}`);
    assert(o.amountCoin === 0.02, `amountCoin=${o.amountCoin}`);
    assert(Math.abs(o.amount - (0.02 * 421004000)) < 1e-6, `amount=${o.amount}`);
    assert(o.submitTime === 1723442692, `submitTime=${o.submitTime}`);
    assert(o.status === 'NEW', `status=${o.status}`);
  });

  test('mapOrderHistory memakai oriQty dan mengekstrak orderId numerik', () => {
    const rows = v2.mapOrderHistory(SAMPLE_HISTORY, 'AAVE/IDR');
    assert(rows.length === 2);
    assert(rows[0].type === 'sell');
    assert(rows[0].orderId === 3568, `history orderId=${rows[0].orderId}`);
    assert(rows[0].amountCoin === 0.1);
    assert(rows[0].submitTime === 1723442692);
    assert(rows[1].type === 'buy');
    assert(rows[1].orderId === 31695);
    assert(Math.abs(rows[1].amount - 10000) < 1e-6, `buy amount IDR=${rows[1].amount}`);
  });

  test('mapCreateOrder mempertahankan orderId dan jumlah', () => {
    const mapped = v2.mapCreateOrder(SAMPLE_CREATE, {
      pair: 'BTC/IDR',
      type: 'buy',
      amountIDR: 500000,
    });
    assert(mapped.orderId === 6423);
    assert(mapped.type === 'buy');
    assert(mapped.pair === 'BTC/IDR');
    assert(mapped.amountCoin === 0.001);
    assert(mapped.amountIDR === 500000);
  });

  test('buildCreateOrderParams: market buy memakai quoteOrderQty', () => {
    const p = v2.buildCreateOrderParams({
      pair: 'BTC/IDR', side: 'BUY', orderType: 'market', amountIDR: 100000,
    });
    assert(p.symbol === 'BTCIDR');
    assert(p.side === 'BUY');
    assert(p.type === 'MARKET');
    assert(p.quoteOrderQty === '100000');
    assert(p.quantity === undefined);
    assert(p.price === undefined);
  });

  test('buildCreateOrderParams: limit buy menghitung quantity dari amountIDR/price', () => {
    const p = v2.buildCreateOrderParams({
      pair: 'SOL/IDR', side: 'BUY', orderType: 'limit', amountIDR: 200000, limitPrice: 20000,
    });
    assert(p.type === 'LIMIT');
    assert(p.price === '20000');
    assert(p.quantity === '10');
    assert(p.quoteOrderQty === undefined);
  });

  test('buildCreateOrderParams: market sell memakai quantity', () => {
    const p = v2.buildCreateOrderParams({
      pair: 'SOL/IDR', side: 'SELL', orderType: 'market', amountCoin: 1.25,
    });
    assert(p.type === 'MARKET');
    assert(p.side === 'SELL');
    assert(p.quantity === '1.25');
    assert(p.quoteOrderQty === undefined);
  });

  test('mapCancelOrder menormalisasi side dan orderId', () => {
    const mapped = v2.mapCancelOrder({
      symbol: 'BTCIDR',
      orderId: 6436,
      side: 'SELL',
      type: 'LIMIT',
      price: '421004000',
      origQty: '4988.0',
      executedQty: '0.0',
      fullOrderId: 'btcidr-limit-6423',
    });
    assert(mapped.orderId === 6436);
    assert(mapped.side === 'sell');
  });

  test('isV2ErrorBody mendeteksi {code,msg} dan menolak array sukses', () => {
    assert(v2.isV2ErrorBody({ code: -1121, msg: 'Invalid symbol.' }) === true);
    assert(v2.isV2ErrorBody([]) === false);
    assert(v2.isV2ErrorBody({ balances: [] }) === false);
  });
};
