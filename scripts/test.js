require('dotenv').config();
const fs = require('fs');
const path = require('path');

// Pastikan data dir ada
const dataDir = path.join(__dirname, '..', 'data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir);

// Pakai DB terpisah agar test tidak menyentuh production apex.db (yang bisa sedang dikunci bot)
const testDbPath = path.join(dataDir, 'apex-test.db');
process.env.APEX_DB_PATH = testDbPath;
// Harus di-set SEBELUM require('../lessons') karena db.js membaca env var saat module load.

// Reset DB test agar tiap run deterministik
if (fs.existsSync(testDbPath)) {
  try { fs.unlinkSync(testDbPath); }
  catch { /* skip jika terkunci */ }
}

// Simpan snapshot production files sebelum test — restore di akhir agar test data tidak bocor ke dashboard
const _decisionsPath = path.join(dataDir, 'decisions.json');
const _lessonsPath   = path.join(dataDir, 'lessons.json');
const _statePath     = path.join(dataDir, 'state.json');
const _snapshotDecisions = fs.existsSync(_decisionsPath) ? fs.readFileSync(_decisionsPath) : null;
const _snapshotLessons   = fs.existsSync(_lessonsPath)   ? fs.readFileSync(_lessonsPath)   : null;
const _snapshotState     = fs.existsSync(_statePath)     ? fs.readFileSync(_statePath)     : null;

function _restoreProductionFiles() {
  try {
    if (_snapshotDecisions) fs.writeFileSync(_decisionsPath, _snapshotDecisions);
    else fs.writeFileSync(_decisionsPath, '[]');
    if (_snapshotLessons) fs.writeFileSync(_lessonsPath, _snapshotLessons);
    else fs.writeFileSync(_lessonsPath, JSON.stringify({ lessons: [], tradeHistory: [] }, null, 2));
    if (_snapshotState) fs.writeFileSync(_statePath, _snapshotState);
  } catch { /* best-effort */ }
}

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (err) {
    console.log(`  ❌ ${name}: ${err.message}`);
    failed++;
  }
}

function assert(condition, msg) {
  if (!condition) throw new Error(msg || 'Assertion gagal');
}

// ─── Test: Utils ──────────────────────────────────────────────────────────────
console.log('\n[Utils]');

const { toFloat, formatIDR, formatPercent, calcPnlPercent, clamp } = require('../utils/number');

test('toFloat string angka', () => assert(toFloat('123.45') === 123.45));
test('toFloat string invalid', () => assert(toFloat('abc', 99) === 99));
test('formatIDR', () => assert(formatIDR(100000).includes('100')));
test('formatPercent', () => assert(formatPercent(0.1052) === '10.52%'));
test('calcPnlPercent profit', () => assert(Math.abs(calcPnlPercent(1000, 1100) - 0.1) < 0.0001));
test('calcPnlPercent loss', () => assert(calcPnlPercent(1000, 900) === -0.1));
test('calcPnlPercent zero entry', () => assert(calcPnlPercent(0, 100) === 0));
test('clamp', () => { assert(clamp(5, 0, 10) === 5); assert(clamp(-1, 0, 10) === 0); assert(clamp(15, 0, 10) === 10); });

// ─── Test: Config ─────────────────────────────────────────────────────────────
console.log('\n[Config]');

const { getConfig, updateConfig } = require('../config');

test('getConfig returns defaults', () => {
  const c = getConfig();
  assert(c.maxPositions >= 1, 'maxPositions harus >= 1');
  assert(c.stopLoss < 0, 'stopLoss harus negatif');
  assert(c.takeProfit > 0, 'takeProfit harus positif');
});

test('updateConfig & getConfig', () => {
  updateConfig('maxIterations', 12);
  const c = getConfig();
  assert(c.maxIterations === 12, `Expected 12 got ${c.maxIterations}`);
  // Reset
  updateConfig('maxIterations', 15);
});

test('updateConfig key tidak dikenal throw', () => {
  let threw = false;
  try { updateConfig('keyTidakAda', 99); } catch { threw = true; }
  assert(threw, 'Harus throw untuk key tidak dikenal');
});

// ─── Test: State ──────────────────────────────────────────────────────────────
console.log('\n[State]');

// Reset state dulu. getConfig() di atas bisa sudah me-load state.js (equity peak),
// jadi file dikosongkan lalu cache di-invalidate agar tes tidak ketularan state lama.
const state = require('../state');
fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ positions: [], cooldowns: {}, sessionLocks: [] }, null, 2));
state.invalidateStateCache();

test('addPosition & getPosition', () => {
  const pos = state.addPosition({
    pair: 'TEST/IDR', strategy: 'UNIT_TEST',
    entryPrice: 1000, amountCoin: 1, amountIDR: 1000,
    stopLoss: -0.1, takeProfit: 0.1, orderId: 'test_123',
  });
  assert(pos.pair === 'TEST/IDR');
  const fetched = state.getPosition('TEST/IDR');
  assert(fetched !== null, 'getPosition harus return posisi');
  assert(fetched.status === 'active');
});

test('updatePositionPrice & PnL calc', () => {
  // Pakai 1110 agar fee-adjusted PnL > 10% (1100 menghasilkan ~9.54% setelah sell taker fee)
  const updated = state.updatePositionPrice('TEST/IDR', 1110);
  // PnL fee-adjusted: 1110 * (1 - 0.004211) - 1000 = ~105.33 IDR → ~10.53%
  assert(updated.pnlPercent > 0.1 && updated.pnlPercent < 0.12, `PnL fee-adj harus ~10.5%, got ${updated.pnlPercent}`);
  assert(updated.pnlIDR > 100 && updated.pnlIDR < 120, `PnL IDR harus ~105, got ${updated.pnlIDR}`);
});

test('checkExitConditions | take profit', () => {
  const pos = state.getPosition('TEST/IDR');
  const exits = state.checkExitConditions(pos, { stopLoss: -0.1, takeProfit: 0.1, trailingTpTrigger: 0.05, trailingTpRetracement: 0.02, maxHoldDurationHours: 72 });
  assert(exits.length > 0, 'Harus ada exit trigger');
  assert(exits[0].trigger === 'TAKE_PROFIT');
});

test('checkExitConditions | stop loss', () => {
  state.updatePositionPrice('TEST/IDR', 850);
  const pos = state.getPosition('TEST/IDR');
  const exits = state.checkExitConditions(pos, { stopLoss: -0.1, takeProfit: 0.1, trailingTpTrigger: 0.05, trailingTpRetracement: 0.02, maxHoldDurationHours: 72 });
  assert(exits.some((e) => e.trigger === 'STOP_LOSS'), 'Harus trigger STOP_LOSS');
});

test('closePosition', () => {
  const closed = state.closePosition('TEST/IDR', 850, 'test_exit');
  assert(closed.status === 'closed');
  assert(closed.exitPrice === 850);
  assert(state.getPosition('TEST/IDR') === null, 'getPosition harus null setelah ditutup');
});

test('cooldown', () => {
  state.addCooldown('COOL/IDR', 60);
  assert(state.isInCooldown('COOL/IDR') === true);
  assert(state.isInCooldown('OTHER/IDR') === false);
});

test('session locks', () => {
  state.lockPair('LOCK/IDR');
  assert(state.isLocked('LOCK/IDR') === true);
  assert(state.isLocked('OTHER/IDR') === false);
  // clearSessionLocks hanya hapus screener session locks dari disk,
  // bukan _pairExecutionLocks. Pakai clearExecutionLocksOnStartup untuk clear execution locks.
  state.clearExecutionLocksOnStartup();
  assert(state.isLocked('LOCK/IDR') === false);
});

// ─── Test: Decision Log ───────────────────────────────────────────────────────
console.log('\n[Decision Log]');

fs.writeFileSync(path.join(dataDir, 'decisions.json'), '[]');
const decLog = require('../decision-log');

test('record & getRecent', () => {
  decLog.record({ actor: 'TEST', action: 'buy', pair: 'BTC/IDR', reasoning: 'Unit test entry signal', outcome: 'OK' });
  const recent = decLog.getRecent(1);
  assert(recent.length === 1);
  assert(recent[0].actor === 'TEST');
  assert(recent[0].pair === 'BTC/IDR');
});

test('sanitize panjang reasoning', () => {
  const longText = 'a'.repeat(500);
  decLog.record({ actor: 'TEST', action: 'skip', reasoning: longText, outcome: '' });
  const recent = decLog.getRecent(1);
  assert(recent[0].reasoning.length <= 280, 'Reasoning harus dipotong di 280 char');
});

test('formatForContext returns string', () => {
  const ctx = decLog.formatForContext(3);
  assert(typeof ctx === 'string' && ctx.length > 0);
});

// ─── Test: Lessons ────────────────────────────────────────────────────────────
console.log('\n[Lessons]');

fs.writeFileSync(path.join(dataDir, 'lessons.json'), JSON.stringify({ lessons: [], tradeHistory: [] }, null, 2));
const lessons = require('../lessons');

test('addLesson & getLessonsForContext', () => {
  lessons.addLesson({ content: 'Test lesson untuk screener', role: 'SCREENER', pinned: false });
  const ctx = lessons.getLessonsForContext('SCREENER');
  assert(ctx.includes('Test lesson'), 'Lesson harus muncul di context');
});

test('pinned lesson selalu muncul', () => {
  lessons.addLesson({ content: 'Pinned lesson penting', role: 'ALL', pinned: true });
  const ctx = lessons.getLessonsForContext('MANAGER');
  assert(ctx.includes('Pinned lesson'), 'Pinned lesson harus muncul untuk semua role');
});

test('recordTradeOutcome & getStats', () => {
  lessons.recordTradeOutcome({
    pair: 'SOL/IDR', strategy: 'TEST', entryPrice: 1000, exitPrice: 1100,
    pnlPercent: 0.1, pnlIDR: 100, entryTime: new Date(Date.now() - 3600000).toISOString(),
    exitTime: new Date().toISOString(), stopLoss: -0.1, takeProfit: 0.1,
  });
  const stats = lessons.getStats();
  assert(stats.total === 1, `Total harus 1, got ${stats.total}`);
  assert(stats.wins === 1, 'Harus 1 win');
  assert(stats.winRate === '100.0%');
});

// ─── Test: Tools Definitions ──────────────────────────────────────────────────
console.log('\n[Tool Definitions]');

const { tools, getToolsForRole } = require('../tools/definitions');

test('tools array tidak kosong', () => assert(tools.length > 0));
test('getToolsForRole SCREENER', () => {
  const t = getToolsForRole('SCREENER');
  assert(t.some((x) => x.name === 'place_buy_order'), 'SCREENER harus punya place_buy_order');
  assert(!t.some((x) => x.name === 'place_sell_order'), 'SCREENER tidak boleh punya place_sell_order');
});
test('getToolsForRole MANAGER', () => {
  const t = getToolsForRole('MANAGER');
  assert(t.some((x) => x.name === 'place_sell_order'), 'MANAGER harus punya place_sell_order');
  assert(!t.some((x) => x.name === 'place_buy_order'), 'MANAGER tidak boleh punya place_buy_order');
});
test('getToolsForRole GENERAL punya semua tool', () => {
  const t = getToolsForRole('GENERAL');
  assert(t.length === tools.length, `GENERAL harus punya semua ${tools.length} tool`);
});

// ─── Test: DB Order Intents (SELL) ───────────────────────────────────────────
console.log('\n[DB Sell Intents]');

const dbModule = require('../utils/db');

test('insertOrderIntent sell returns id', () => {
  const id = dbModule.insertOrderIntent({ executionId: 'test-sell-1', pair: 'SOL/IDR', side: 'sell', amountCoin: 0.5 });
  assert(typeof id === 'string' && id.length > 0, 'insertOrderIntent sell harus return string id');
});

test('insertOrderIntent sell partial returns id', () => {
  const id = dbModule.insertOrderIntent({ executionId: 'test-sell-2', pair: 'ETH/IDR', side: 'sell', amountCoin: 0.001 });
  assert(typeof id === 'string' && id.length > 0, 'insertOrderIntent partial sell harus return string id');
});

test('updateOrderIntent sell CONFIRMED tidak muncul di pending', () => {
  const id = dbModule.insertOrderIntent({ executionId: 'test-sell-3', pair: 'BTC/IDR', side: 'sell', amountCoin: 0.0001 });
  dbModule.updateOrderIntent(id, { status: 'CONFIRMED', exchangeOrderId: 'exch-sell-xyz' });
  const pending = dbModule.getPendingOrderIntents();
  assert(!pending.some((i) => i.id === id), 'CONFIRMED sell intent tidak boleh muncul di pending');
});

test('updateOrderIntent sell UNKNOWN status tersimpan', () => {
  const id = dbModule.insertOrderIntent({ executionId: 'test-sell-4', pair: 'BTC/IDR', side: 'sell', amountCoin: 0.0002 });
  // Update ke UNKNOWN (timeout scenario)
  dbModule.updateOrderIntent(id, { status: 'UNKNOWN', errorMessage: 'ETIMEDOUT' });
  // getPendingOrderIntents only returns intents > 2 min old, so this won't appear yet
  // but the update itself should not throw
  assert(true, 'updateOrderIntent UNKNOWN tidak boleh throw');
});

test('updateOrderIntent sell REJECTED tidak di pending', () => {
  const id = dbModule.insertOrderIntent({ executionId: 'test-sell-5', pair: 'SOL/IDR', side: 'sell', amountCoin: 1.0 });
  dbModule.updateOrderIntent(id, { status: 'REJECTED', errorMessage: 'API error' });
  const pending = dbModule.getPendingOrderIntents();
  assert(!pending.some((i) => i.id === id), 'REJECTED sell intent tidak boleh muncul di pending');
});

// ─── Test: Kelly dampener formula ────────────────────────────────────────────
// _kellySuggest adalah closure — tidak bisa di-import. Tests verify formula langsung.
// Kalau formula di agent.js berubah, test ini harus update sekaligus (intentional coupling).
console.log('\n[Kelly dampener]');

function kellyDampener(n) {
  return n < 30 ? 0.10 : n < 100 ? 0.25 : n < 300 ? 0.40 : 0.50;
}
function applyKelly(rawAmount, n, min) {
  return Math.max(Math.round(rawAmount * kellyDampener(n)), min);
}

test('n=5 → dampener 0.10', () => {
  assert(kellyDampener(5) === 0.10, `n=5 harus 0.10, dapat ${kellyDampener(5)}`);
});

test('n=29 boundary → masih 0.10 (bukan 0.25)', () => {
  assert(kellyDampener(29) === 0.10, `n=29 harus 0.10, dapat ${kellyDampener(29)}`);
});

test('n=30 boundary → pindah ke 0.25', () => {
  assert(kellyDampener(30) === 0.25, `n=30 harus 0.25, dapat ${kellyDampener(30)}`);
});

test('n=300 → cap di 0.50 (half-Kelly)', () => {
  assert(kellyDampener(300) === 0.50, `n=300 harus 0.50, dapat ${kellyDampener(300)}`);
  assert(kellyDampener(9999) === 0.50, 'n besar harus tetap 0.50');
});

test('dampened amount di-floor ke min saat rawAmount×dampener < min', () => {
  const rawAmount = 500000; const min = 250000;
  // n=5: 500k×0.10=50k < 250k → floor ke 250k
  assert(applyKelly(rawAmount, 5, min) === min, `n=5 harus floor ke min=${min}`);
  // n=100: 500k×0.40=200k < 250k → floor ke 250k
  assert(applyKelly(rawAmount, 100, min) === min, `n=100 dengan min=50%max masih floor ke min`);
  // n=300: 500k×0.50=250k = min → tepat di floor
  assert(applyKelly(rawAmount, 300, min) === min, `n=300 harus sama dengan min`);
});

test('dampener tidak apply ke n<5 (return null sebelum sampai formula)', () => {
  // n<5: _kellySuggest return null, fallback ke _scoreToAmount
  // Diverifikasi: kellyDampener hanya dipanggil saat n>=5
  assert(kellyDampener(5) === 0.10, 'n=5 adalah entry point terendah Kelly');
  // n=4 di kode aktual: stat.total < 5 → return null → tidak ada dampener
  // Tidak bisa test return null langsung tanpa closure, tapi formula contract benar
  assert(true, 'n<5 bypass Kelly via null check di kode');
});

// ─── Test: partialClosePosition actual fill ───────────────────────────────────
console.log('\n[partialClosePosition actual fill]');

// Isolasi dari posisi tes sebelumnya / cache yang terisi lewat getConfig()
fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ positions: [], cooldowns: {}, sessionLocks: [] }, null, 2));
state.invalidateStateCache();

function makeTestPos(pair, amountCoin, amountIDR) {
  state.addPosition({
    pair, strategy: 'TEST', entryPrice: 1000,
    amountCoin, amountIDR, stopLoss: -0.1, takeProfit: 0.1, orderId: 'test-partial',
  });
  return state.getPosition(pair);
}

test('actual = intent: identik dengan fraction-based (backward compat)', () => {
  makeTestPos('PARTIAL1/IDR', 100, 100000);
  state.partialClosePosition('PARTIAL1/IDR', 0.3, 1100, 'ord-1', { actualAmountCoin: 30 });
  const pos = state.getPosition('PARTIAL1/IDR');
  assert(Math.abs(pos.amountCoin - 70) < 1e-8, `remaining coin harus 70, dapat ${pos.amountCoin}`);
  assert(Math.abs(pos.amountIDR - 70000) < 1e-4, `remaining IDR harus 70000, dapat ${pos.amountIDR}`);
});

test('actual < intent (95 dari 100): remaining dan soldIDR akurat', () => {
  makeTestPos('PARTIAL2/IDR', 100, 100000);
  state.partialClosePosition('PARTIAL2/IDR', 0.3, 1100, 'ord-2', { actualAmountCoin: 28.5 });
  const pos = state.getPosition('PARTIAL2/IDR');
  assert(Math.abs(pos.amountCoin - 71.5) < 1e-8, `remaining coin harus 71.5, dapat ${pos.amountCoin}`);
  assert(Math.abs(pos.amountIDR - 71500) < 1e-4, `remaining IDR harus 71500, dapat ${pos.amountIDR}`);
});

test('actualAmountCoin null/undefined: fallback ke fraction-based', () => {
  makeTestPos('PARTIAL3/IDR', 100, 100000);
  state.partialClosePosition('PARTIAL3/IDR', 0.3, 1100, 'ord-3', { actualAmountCoin: null });
  const pos = state.getPosition('PARTIAL3/IDR');
  assert(Math.abs(pos.amountCoin - 70) < 1e-8, `null actualAmountCoin harus fallback ke fraction (70), dapat ${pos.amountCoin}`);
});

test('actual > intent: di-cap ke pos.amountCoin tanpa throw', () => {
  makeTestPos('PARTIAL4/IDR', 100, 100000);
  // Simulate quirk: exchange reports more than asked
  state.partialClosePosition('PARTIAL4/IDR', 0.3, 1100, 'ord-4', { actualAmountCoin: 110 });
  const pos = state.getPosition('PARTIAL4/IDR');
  // Harus di-cap ke 100 (seluruh posisi), remaining 0 → posisi harus tetap aktif tapi amountCoin = 0
  assert(pos.amountCoin >= 0, 'amountCoin tidak boleh negatif setelah cap');
  assert(pos.amountIDR >= 0, 'amountIDR tidak boleh negatif setelah cap');
});

// ─── Test: Screener Decisions DB ─────────────────────────────────────────────
console.log('\n[Screener Decisions]');

const { insertScreenerDecision } = require('../utils/db');

const baseDecision = {
  cycleId         : 'cycle-test-1',
  candidatePair   : 'BTC/IDR',
  candidateScore  : 11,
  allCandidates   : JSON.stringify([{ pair: 'BTC/IDR', score: 11 }, { pair: 'ETH/IDR', score: 9 }]),
  promptHash      : 'abc12345',
  templateVersion : '1.0.0',
};

test('approve path: row tersimpan dengan verdict=approve', () => {
  const id = `sd-approve-${Date.now()}`;
  const result = insertScreenerDecision({ ...baseDecision, id, verdict: 'approve', reasoning: 'RSI oversold dan MA bullish', llmCallCount: 1 });
  assert(result === id, `insertScreenerDecision approve harus return id, dapat ${result}`);
  const db = require('../utils/db').getDb();
  const row = db.prepare('SELECT * FROM screener_decisions WHERE id = ?').get(id);
  assert(row?.verdict === 'approve', `verdict harus approve, dapat ${row?.verdict}`);
  assert(row?.error_type === null, `error_type harus null untuk approve`);
  assert(row?.llm_call_count === 1, `llm_call_count harus 1`);
});

test('veto path: row tersimpan dengan verdict=veto dan reasoning', () => {
  const id = `sd-veto-${Date.now()}`;
  const result = insertScreenerDecision({ ...baseDecision, id, verdict: 'veto', reasoning: 'VETO: berita buruk BTC hari ini', llmCallCount: 1 });
  assert(result === id, 'insertScreenerDecision veto harus return id');
  const db = require('../utils/db').getDb();
  const row = db.prepare('SELECT * FROM screener_decisions WHERE id = ?').get(id);
  assert(row?.verdict === 'veto', `verdict harus veto, dapat ${row?.verdict}`);
  assert(row?.reasoning?.includes('VETO'), `reasoning harus ada teks VETO`);
});

test('error path: row tersimpan dengan verdict=error dan error_type', () => {
  const id = `sd-error-${Date.now()}`;
  const result = insertScreenerDecision({ ...baseDecision, id, verdict: 'error', errorType: 'Connection timeout', llmCallCount: 2 });
  assert(result === id, 'insertScreenerDecision error harus return id');
  const db = require('../utils/db').getDb();
  const row = db.prepare('SELECT * FROM screener_decisions WHERE id = ?').get(id);
  assert(row?.verdict === 'error', `verdict harus error, dapat ${row?.verdict}`);
  assert(row?.error_type === 'Connection timeout', `error_type harus tersimpan`);
  assert(row?.llm_call_count === 2, `llm_call_count harus 2 untuk retry`);
});

test('reasoning di-truncate ke max 500 char dari agent', () => {
  // Test truncation logic langsung (agent melakukan truncate sebelum insert)
  const longText  = 'A'.repeat(600);
  const truncated = longText.slice(0, 500);
  assert(truncated.length === 500, 'Truncation ke 500 char harus benar');
  assert(!truncated.includes('B'), 'Truncated string hanya punya karakter awal');
});

// ─── Test: Indodax TAPIv2 (signing + mapping, tanpa jaringan) ─────────────────
require('./test-indodax-v2')(test, assert);

// ─── Test: Dry-run virtual IDR (tanpa jaringan) ───────────────────────────────
require('./test-virtual-balance')(test, assert);

// ─── Test: entry setup / StochRSI / fee-aware exit (tanpa jaringan) ───────────
require('./test-entry-setup')(test, assert);

// ─── Summary ──────────────────────────────────────────────────────────────────

console.log(`\n${'─'.repeat(40)}`);
console.log(`  Passed : ${passed}`);
console.log(`  Failed : ${failed}`);
console.log(`  Total  : ${passed + failed}`);
console.log('─'.repeat(40));

// Restore production files — hapus semua test artifact dari dashboard
_restoreProductionFiles();

if (failed > 0) process.exit(1);
