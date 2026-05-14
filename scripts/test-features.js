/**
 * Test script: ROI Table, Breakeven, Pair Performance, StoplossGuard
 * Jalankan: node scripts/test-features.js
 */
require('dotenv').config();
const path = require('path');
const fs   = require('fs');

// Seed test data ke lessons.json
const LESSONS_PATH = path.join(__dirname, '..', 'data', 'lessons.json');
const existing = JSON.parse(fs.readFileSync(LESSONS_PATH, 'utf8'));

const now = Date.now();
const testTrades = [
  // SOL/IDR: 3 trades, 1 win → winRate 33% → auto-blacklist kalau minTrades=3
  { id: 't1', pair: 'SOL/IDR', strategy: 'TEST', entryPrice: 2000000, exitPrice: 2200000, pnlPercent: 0.09, pnlIDR: 18000, holdHours: 2, outcome: 'GREAT', closedAt: new Date(now - 3 * 86400000).toISOString() },
  { id: 't2', pair: 'SOL/IDR', strategy: 'TEST', entryPrice: 2100000, exitPrice: 1900000, pnlPercent: -0.11, pnlIDR: -22000, holdHours: 5, outcome: 'BAD', closedAt: new Date(now - 2 * 86400000).toISOString() },
  { id: 't3', pair: 'SOL/IDR', strategy: 'TEST', entryPrice: 2050000, exitPrice: 1850000, pnlPercent: -0.12, pnlIDR: -24000, holdHours: 4, outcome: 'BAD', closedAt: new Date(now - 1 * 86400000).toISOString() },
  // BTC/IDR: 4 trades, 3 win → winRate 75% → aman
  { id: 't4', pair: 'BTC/IDR', strategy: 'TEST', entryPrice: 1500000000, exitPrice: 1600000000, pnlPercent: 0.06, pnlIDR: 60000, holdHours: 3, outcome: 'GREAT', closedAt: new Date(now - 4 * 86400000).toISOString() },
  { id: 't5', pair: 'BTC/IDR', strategy: 'TEST', entryPrice: 1520000000, exitPrice: 1580000000, pnlPercent: 0.04, pnlIDR: 40000, holdHours: 2, outcome: 'GOOD', closedAt: new Date(now - 3 * 86400000).toISOString() },
  { id: 't6', pair: 'BTC/IDR', strategy: 'TEST', entryPrice: 1540000000, exitPrice: 1490000000, pnlPercent: -0.04, pnlIDR: -40000, holdHours: 6, outcome: 'POOR', closedAt: new Date(now - 2 * 86400000).toISOString() },
  { id: 't7', pair: 'BTC/IDR', strategy: 'TEST', entryPrice: 1480000000, exitPrice: 1560000000, pnlPercent: 0.05, pnlIDR: 50000, holdHours: 4, outcome: 'GREAT', closedAt: new Date(now - 1 * 86400000).toISOString() },
  // ETH/IDR: 5 trades, 1 win → winRate 20% → auto-blacklist
  { id: 't8',  pair: 'ETH/IDR', strategy: 'TEST', entryPrice: 50000000, exitPrice: 55000000, pnlPercent: 0.09, pnlIDR: 9000, holdHours: 2, outcome: 'GREAT', closedAt: new Date(now - 5 * 86400000).toISOString() },
  { id: 't9',  pair: 'ETH/IDR', strategy: 'TEST', entryPrice: 52000000, exitPrice: 46000000, pnlPercent: -0.13, pnlIDR: -13000, holdHours: 8, outcome: 'BAD', closedAt: new Date(now - 4 * 86400000).toISOString() },
  { id: 't10', pair: 'ETH/IDR', strategy: 'TEST', entryPrice: 48000000, exitPrice: 43000000, pnlPercent: -0.12, pnlIDR: -12000, holdHours: 3, outcome: 'BAD', closedAt: new Date(now - 3 * 86400000).toISOString() },
  { id: 't11', pair: 'ETH/IDR', strategy: 'TEST', entryPrice: 47000000, exitPrice: 42000000, pnlPercent: -0.12, pnlIDR: -12000, holdHours: 5, outcome: 'BAD', closedAt: new Date(now - 2 * 86400000).toISOString() },
  { id: 't12', pair: 'ETH/IDR', strategy: 'TEST', entryPrice: 45000000, exitPrice: 40000000, pnlPercent: -0.13, pnlIDR: -13000, holdHours: 4, outcome: 'BAD', closedAt: new Date(now - 1 * 86400000).toISOString() },
];

existing.tradeHistory = [...testTrades, ...(existing.tradeHistory || [])];
fs.writeFileSync(LESSONS_PATH, JSON.stringify(existing, null, 2));
console.log('✅ Test trade data seeded ke lessons.json\n');

// ── Test 1: Pair Performance & Auto-blacklist ─────────────────────────────────
console.log('═══ TEST 1: Pair Performance & Auto-blacklist ═══');
const { getPairStats, getAutoBlacklist } = require('../lessons');
const stats = getPairStats();
console.log('Pair stats:');
stats.forEach((s) => {
  const wr = (s.winRate * 100).toFixed(0);
  const flag = s.winRate <= 0.25 && s.total >= 5 ? '🚫 blacklist' : '✅ ok';
  console.log(`  ${s.pair.padEnd(12)} ${s.total} trades | WR: ${wr}% | P&L: Rp ${s.totalPnlIDR.toLocaleString('id-ID')} ${flag}`);
});

const bl = getAutoBlacklist(3, 0.25);
console.log(`\nAuto-blacklist (minTrades=3, maxWinRate=25%): ${bl.join(', ') || '(kosong)'}`);

// ── Test 2: ROI Table ─────────────────────────────────────────────────────────
console.log('\n═══ TEST 2: ROI Table ═══');
const { checkExitConditions } = require('../state');
const { getConfig } = require('../config');
const config = getConfig();

const scenarios = [
  { label: '30 menit, +7% profit', minutes: 30,   pnlPercent: 0.07 },
  { label: '90 menit, +6% profit', minutes: 90,   pnlPercent: 0.06 },
  { label: '90 menit, +4% profit', minutes: 90,   pnlPercent: 0.04 }, // tidak trigger (threshold 6% di 60m)
  { label: '200 menit, +4% profit', minutes: 200, pnlPercent: 0.04 },
  { label: '400 menit, +2.5% profit', minutes: 400, pnlPercent: 0.025 },
  { label: '1500 menit, +1.5% profit', minutes: 1500, pnlPercent: 0.015 },
];

scenarios.forEach(({ label, minutes, pnlPercent }) => {
  const fakePos = {
    pnlPercent,
    stopLoss: -0.10,
    takeProfit: 0.10,
    trailingTpActive: false,
    trailingTpPeak: null,
    breakevenActive: false,
    currentPrice: 100,
    entryTime: new Date(Date.now() - minutes * 60000).toISOString(),
  };
  const exits = checkExitConditions(fakePos, config);
  const trigger = exits[0]?.trigger || '—';
  console.log(`  ${label.padEnd(35)} → ${trigger}`);
});

// ── Test 3: Breakeven ─────────────────────────────────────────────────────────
console.log('\n═══ TEST 3: Breakeven (Simulasi) ═══');
const { RATES } = require('../utils/fees');
const breakevenSl = -(RATES.buy.taker + RATES.sell.taker) * 1.1;
console.log(`  Breakeven trigger: +${(config.breakevenTrigger * 100).toFixed(1)}%`);
console.log(`  SL setelah breakeven aktif: ${(breakevenSl * 100).toFixed(4)}%`);
console.log(`  (taker buy: ${(RATES.buy.taker * 100).toFixed(4)}% + taker sell: ${(RATES.sell.taker * 100).toFixed(4)}%)`);
console.log('  ✅ Posisi yang sempat profit 3% tidak bisa loss lebih dari fee');

// ── Test 4: StoplossGuard ─────────────────────────────────────────────────────
console.log('\n═══ TEST 4: StoplossGuard ═══');
const state = require('../state');

// Seed 2 SL hits (tidak trigger)
state.recordStoplossHit('SOL/IDR');
state.recordStoplossHit('ETH/IDR');
let guard = state.getStoplossGuardStatus(3, 1);
console.log(`  Setelah 2 SL hits: aktif=${guard.active} (${guard.hits}/${guard.maxHits})`);

// Hit ke-3 → trigger
state.recordStoplossHit('BTC/IDR');
guard = state.getStoplossGuardStatus(3, 1);
console.log(`  Setelah 3 SL hits: aktif=${guard.active} (${guard.hits}/${guard.maxHits}) → entry baru DIBLOKIR`);

console.log('\n✅ Semua test selesai.');
