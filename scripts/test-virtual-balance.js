/**
 * Unit tests for dry-run virtual IDR balance.
 * Offline only — no exchange calls, no secrets.
 */
'use strict';

const { calcFeeAdjustedPnl } = require('../utils/fees');
const {
  parseDryRunVirtualIDR,
  isVirtualBalanceEnabled,
  computeVirtualIdr,
  applyVirtualBalance,
  idrCaption,
} = require('../utils/virtualBalance');

module.exports = function registerVirtualBalanceTests(test, assert) {
  console.log('\n[Virtual Balance]');

  test('parseDryRunVirtualIDR: kosong / invalid → 0', () => {
    assert(parseDryRunVirtualIDR(undefined) === 0);
    assert(parseDryRunVirtualIDR(null) === 0);
    assert(parseDryRunVirtualIDR('') === 0);
    assert(parseDryRunVirtualIDR('0') === 0);
    assert(parseDryRunVirtualIDR('-1000') === 0);
    assert(parseDryRunVirtualIDR('abc') === 0);
  });

  test('parseDryRunVirtualIDR: angka positif, underscore, spasi', () => {
    assert(parseDryRunVirtualIDR('2000000') === 2000000);
    assert(parseDryRunVirtualIDR('2_000_000') === 2000000);
    assert(parseDryRunVirtualIDR(' 1500000 ') === 1500000);
  });

  test('isVirtualBalanceEnabled hanya jika dry-run dan anggaran > 0', () => {
    assert(isVirtualBalanceEnabled({ isDryRun: true, virtualIDR: 2_000_000 }) === true);
    assert(isVirtualBalanceEnabled({ isDryRun: true, virtualIDR: 0 }) === false);
    assert(isVirtualBalanceEnabled({ isDryRun: false, virtualIDR: 2_000_000 }) === false);
    assert(isVirtualBalanceEnabled({ isDryRun: false, virtualIDR: 0 }) === false);
    assert(isVirtualBalanceEnabled({}) === false);
  });

  test('computeVirtualIdr: tanpa posisi = anggaran', () => {
    assert(computeVirtualIdr(2_000_000, []) === 2_000_000);
    assert(computeVirtualIdr(2_000_000, null) === 2_000_000);
  });

  test('computeVirtualIdr: anggaran <= 0 → 0', () => {
    assert(computeVirtualIdr(0, []) === 0);
    assert(computeVirtualIdr(-1, [{ status: 'active', amountIDR: 100 }]) === 0);
  });

  test('computeVirtualIdr: modal posisi terbuka dikurangi', () => {
    const positions = [
      { status: 'active', amountIDR: 200000 },
      { status: 'active', amountIDR: 300000 },
    ];
    assert(computeVirtualIdr(2_000_000, positions) === 1_500_000);
  });

  test('computeVirtualIdr: posisi tertutup menambah PnL fee-adjusted (bukan proceeds kotor)', () => {
    // entry 1000, 200 coin, cost 200_000; exit 1100 taker+taker
    const realized = calcFeeAdjustedPnl(1000, 1100, 200, 200000, 'taker', 'taker');
    const positions = [{ status: 'closed', amountIDR: 200000, pnlIDR: realized.pnlIDR }];
    const virtual = computeVirtualIdr(2_000_000, positions);
    // Harus 2jt + pnl, BUKAN 2jt + net proceeds (itu double-count modal)
    assert(Math.abs(virtual - (2_000_000 + realized.pnlIDR)) < 1e-6, `got ${virtual} pnl=${realized.pnlIDR}`);
    assert(virtual < 2_000_000 + 1100 * 200, 'tidak boleh menambahkan proceeds kotor tanpa mengurangi modal');
    assert(realized.pnlIDR < (1100 * 200 - 200000), 'PnL harus sudah potong fee jual');
  });

  test('computeVirtualIdr: loss tertutup mengurangi anggaran', () => {
    const positions = [{ status: 'closed', amountIDR: 200000, pnlIDR: -20000 }];
    assert(computeVirtualIdr(2_000_000, positions) === 1_980_000);
  });

  test('computeVirtualIdr: campuran terbuka + tertutup + partial', () => {
    const positions = [
      { status: 'active', amountIDR: 250000, realizedPartialPnlIDR: 5000 },
      { status: 'closed', amountIDR: 100000, pnlIDR: 12000, realizedPartialPnlIDR: 3000 },
      { status: 'ignored', amountIDR: 999999, pnlIDR: 999999 },
    ];
    // 2_000_000 - 250000 + 5000 + 12000 + 3000 = 1_770_000
    assert(computeVirtualIdr(2_000_000, positions) === 1_770_000);
  });

  test('applyVirtualBalance: live (enabled=false) tidak mengubah objek', () => {
    const real = { idr: 2769, idrFrozen: 0, coins: { BTC: { available: 1, frozen: 0 } } };
    const out = applyVirtualBalance(real, { enabled: false, budget: 2_000_000, positions: [] });
    assert(out === real, 'harus mengembalikan objek yang sama');
    assert(out.virtual !== true);
    assert(out.idr === 2769);
  });

  test('applyVirtualBalance: dry-run overlay idr + metadata virtual', () => {
    const real = { idr: 2769, idrFrozen: 100, coins: { ETH: { available: 0.1, frozen: 0 } } };
    const positions = [{ status: 'active', amountIDR: 400000 }];
    const out = applyVirtualBalance(real, { enabled: true, budget: 2_000_000, positions });
    assert(out !== real, 'tidak boleh mutate objek asli');
    assert(out.virtual === true);
    assert(out.idr === 1_600_000);
    assert(out.virtualBudget === 2_000_000);
    assert(out.realIdr === 2769);
    assert(out.realIdrFrozen === 100);
    assert(out.coins.ETH.available === 0.1, 'saldo koin nyata tetap');
    assert(real.idr === 2769, 'objek asli tidak berubah');
  });

  test('idrCaption menandai virtual', () => {
    assert(idrCaption({ virtual: true }) === 'IDR (virtual)');
    assert(idrCaption({ idr: 1 }) === 'IDR');
    assert(idrCaption(null) === 'IDR');
  });
};
