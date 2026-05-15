/**
 * Biaya trading Indodax IDR Market (PRO tier)
 *
 * BUY  | Maker: 0.1111%  | Taker: 0.2111%
 * SELL | Maker: 0.3211%  | Taker: 0.4211%  (termasuk PPN 0.21%)
 *
 * Aturan:
 *   - Market order  → Taker
 *   - Limit order   → Maker (jika tidak langsung terisi)
 *
 * Break-even round-trip:
 *   - Market + Market : 0.2111% + 0.4211% = 0.6322%
 *   - Limit  + Limit  : 0.1111% + 0.3211% = 0.4322%
 */

const RATES = {
  buy:  { maker: 0.001111, taker: 0.002111 },
  sell: { maker: 0.003211, taker: 0.004211 },
};

/**
 * Biaya total round-trip (beli + jual) dalam desimal.
 * @param {'maker'|'taker'} buyType
 * @param {'maker'|'taker'} sellType
 */
function roundTripFee(buyType = 'taker', sellType = 'taker') {
  // BUG-FIX | invalid feeType fallback ke taker (worst case, safe assumption)
  // Sebelumnya invalid type return NaN, bisa propagate ke calcUnrealizedPnl
  const buyRate  = RATES.buy[buyType]  ?? RATES.buy.taker;
  const sellRate = RATES.sell[sellType] ?? RATES.sell.taker;
  return buyRate + sellRate;
}

/**
 * Kenaikan harga minimum agar break even setelah biaya.
 * Identik dengan roundTripFee untuk keperluan praktis.
 */
function breakEvenPercent(buyType = 'taker', sellType = 'taker') {
  return roundTripFee(buyType, sellType);
}

/**
 * Hitung PnL sesungguhnya setelah biaya.
 *
 * @param {number} entryPrice    - harga beli per coin
 * @param {number} exitPrice     - harga jual per coin
 * @param {number} amountCoin    - jumlah coin
 * @param {number} amountIDR     - modal IDR yang dikeluarkan saat beli
 * @param {'maker'|'taker'} buyType
 * @param {'maker'|'taker'} sellType
 * @returns {{ pnlIDR: number, pnlPercent: number }}
 */
function calcFeeAdjustedPnl(entryPrice, exitPrice, amountCoin, amountIDR, buyType = 'taker', sellType = 'taker') {
  if (!isFinite(entryPrice) || !isFinite(exitPrice) || !isFinite(amountCoin) || !isFinite(amountIDR)) {
    return { pnlIDR: 0, pnlPercent: 0 };
  }
  // Biaya beli sudah dikeluarkan saat entry, jadi total modal = amountIDR * (1 + buyFee)
  const totalCost = amountIDR * (1 + RATES.buy[buyType]);
  if (!totalCost) return { pnlIDR: 0, pnlPercent: 0 };
  // Hasil jual bersih setelah potong biaya jual
  const netProceeds = exitPrice * amountCoin * (1 - RATES.sell[sellType]);
  const pnlIDR = netProceeds - totalCost;
  const pnlPercent = pnlIDR / totalCost;
  return { pnlIDR, pnlPercent };
}

/**
 * PnL unrealized (posisi masih buka).
 * Identik dengan calcFeeAdjustedPnl tapi menggunakan harga sekarang.
 */
function calcUnrealizedPnl(entryPrice, currentPrice, amountCoin, amountIDR, buyType = 'taker', sellType = 'taker') {
  return calcFeeAdjustedPnl(entryPrice, currentPrice, amountCoin, amountIDR, buyType, sellType);
}

/**
 * Tipe fee berdasarkan tipe order.
 * @param {'market'|'limit'} orderType
 * @returns {'maker'|'taker'}
 */
function feeTypeFromOrder(orderType) {
  return orderType === 'limit' ? 'maker' : 'taker';
}

/**
 * String ringkas untuk ditampilkan ke LLM / UI.
 */
function feeSummaryText(buyType = 'taker', sellType = 'taker') {
  const buy  = (RATES.buy[buyType]  * 100).toFixed(4);
  const sell = (RATES.sell[sellType] * 100).toFixed(4);
  const rt   = (roundTripFee(buyType, sellType) * 100).toFixed(4);
  return `Biaya beli: ${buy}% | Biaya jual: ${sell}% | Break-even: +${rt}% (${buyType}+${sellType})`;
}

module.exports = { RATES, roundTripFee, breakEvenPercent, calcFeeAdjustedPnl, calcUnrealizedPnl, feeTypeFromOrder, feeSummaryText };
