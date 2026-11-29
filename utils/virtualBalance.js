/**
 * Saldo IDR virtual untuk mode dry-run.
 *
 * Aktif hanya jika DRY_RUN=true dan DRY_RUN_VIRTUAL_IDR > 0.
 * Tidak dipakai di live (DRY_RUN=false) dan tidak menempatkan order ke Indodax.
 *
 * Rumus kas yang tersedia:
 *   anggaran - modal posisi simulasi yang masih terbuka
 *            + hasil bersih fee-adjusted posisi yang sudah ditutup
 *
 * "Hasil bersih fee-adjusted" = PnL setelah biaya (net proceeds jual − cost basis),
 * sama dengan `pnlIDR` dari utils/fees.calcFeeAdjustedPnl. Ini setara dengan
 * mengurangi modal semua posisi (terbuka+tertutup) lalu menambahkan proceeds
 * jual bersih posisi tertutup.
 *
 * Partial close: akumulasi PnL porsi yang sudah dijual dicatat di
 * `realizedPartialPnlIDR` pada objek posisi (lihat state.partialClosePosition).
 *
 * Catatan dry-run (bukan hanya fitur ini):
 *   - Slippage order book tidak dimodelkan (fill pakai harga ticker/limit).
 *   - Tarif fee memakai tier PRO yang di-hardcode di utils/fees.js.
 */

'use strict';

function parseDryRunVirtualIDR(raw) {
  if (raw == null || raw === '') return 0;
  const n = Number(String(raw).trim().replace(/[_\s]/g, ''));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n;
}

function isVirtualBalanceEnabled({ isDryRun, virtualIDR } = {}) {
  return isDryRun === true && Number(virtualIDR) > 0;
}

/**
 * @param {number} budget
 * @param {Array<{status?: string, amountIDR?: number, pnlIDR?: number, realizedPartialPnlIDR?: number}>} positions
 * @returns {number}
 */
function computeVirtualIdr(budget, positions = []) {
  const b = Number(budget);
  if (!Number.isFinite(b) || b <= 0) return 0;

  let openCapital = 0;
  let realizedPnl = 0;

  for (const p of positions || []) {
    if (!p || typeof p !== 'object') continue;
    const partial = Number(p.realizedPartialPnlIDR);
    if (Number.isFinite(partial)) realizedPnl += partial;

    if (p.status === 'active') {
      const cap = Number(p.amountIDR);
      if (Number.isFinite(cap) && cap > 0) openCapital += cap;
    } else if (p.status === 'closed') {
      const pnl = Number(p.pnlIDR);
      if (Number.isFinite(pnl)) realizedPnl += pnl;
    }
  }

  return b - openCapital + realizedPnl;
}

/**
 * Overlay saldo virtual ke objek hasil getBalance. Objek asli tidak diubah.
 * Jika tidak enabled, objek asli dikembalikan apa adanya (perilaku live tetap).
 */
function applyVirtualBalance(realBalance, { enabled, budget, positions } = {}) {
  if (!enabled) return realBalance;
  const virtualBudget = Number(budget);
  if (!Number.isFinite(virtualBudget) || virtualBudget <= 0) return realBalance;

  const realIdr = realBalance && Number.isFinite(Number(realBalance.idr))
    ? Number(realBalance.idr)
    : 0;
  const realIdrFrozen = realBalance && Number.isFinite(Number(realBalance.idrFrozen))
    ? Number(realBalance.idrFrozen)
    : 0;

  return {
    ...(realBalance || {}),
    idr: computeVirtualIdr(virtualBudget, positions),
    virtual: true,
    virtualBudget,
    realIdr,
    realIdrFrozen,
  };
}

/** Label singkat untuk UI/Telegram/CLI/log. */
function idrCaption(bal) {
  return bal && bal.virtual ? 'IDR (virtual)' : 'IDR';
}

module.exports = {
  parseDryRunVirtualIDR,
  isVirtualBalanceEnabled,
  computeVirtualIdr,
  applyVirtualBalance,
  idrCaption,
};
