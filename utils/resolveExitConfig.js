'use strict';

/**
 * utils/resolveExitConfig.js
 *
 * Resolve effective EXIT config untuk sebuah pair berdasarkan mode:
 *   - 'global'       → return config apa adanya
 *   - 'per_category' → lookup kategori pair (utils/category), merge dengan
 *                      strategyProfiles[kategori] sebagai override.
 *                      Field yang tidak di-override di profile fallback ke global.
 *
 * Field yang DI-RESOLVE (per-kategori bila profile override):
 *   stopLoss, takeProfit, breakevenTrigger,
 *   trailingTpTrigger, trailingTpRetracement,
 *   maxHoldDurationHours, tpLadder,
 *   partialTpEnabled, partialTpTrigger, partialTpFraction,
 *   atrDynamicSlTp, atrSlMultiplier, atrTpMultiplier,
 *   atrSlMin, atrSlMax, atrTpMin, atrTpMax,
 *   roiTable.
 *
 * Field yang TIDAK PERNAH di-override (selalu global):
 *   maxPositions, dailyLossLimitIDR, cooldown*, screening filters,
 *   circuit breakers, equity curve, minBalanceReserve, minDeploymentIDR, dll.
 */

const { getCategory } = require('./category');

const OVERRIDABLE_KEYS = [
  'stopLoss', 'takeProfit',
  'breakevenTrigger',
  'trailingTpTrigger', 'trailingTpRetracement',
  'maxHoldDurationHours',
  'tpLadder',
  'partialTpEnabled', 'partialTpTrigger', 'partialTpFraction',
  'atrDynamicSlTp', 'atrSlMultiplier', 'atrTpMultiplier',
  'atrSlMin', 'atrSlMax', 'atrTpMin', 'atrTpMax',
  'roiTable',
];

/**
 * @param {string} pair - misal 'BTC/IDR'
 * @param {object} config - hasil getConfig()
 * @returns {object} - config dengan field exit di-merge dari profile (kalau mode per_category)
 */
function resolveExitConfig(pair, config) {
  if (!config || config.exitStrategyMode !== 'per_category') return config;
  const profiles = config.strategyProfiles;
  if (!profiles || typeof profiles !== 'object') return config;

  const category = getCategory(pair);
  const profile = profiles[category];
  if (!profile || typeof profile !== 'object') return config;

  const merged = { ...config };
  for (const key of OVERRIDABLE_KEYS) {
    if (key in profile && profile[key] !== undefined && profile[key] !== null) {
      merged[key] = profile[key];
    }
  }
  // Tag resolved category supaya logger / telegram bisa surface
  merged._resolvedCategory = category;
  return merged;
}

module.exports = {
  resolveExitConfig,
  OVERRIDABLE_KEYS,
};
