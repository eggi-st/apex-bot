const db = require('../utils/db').getDb();

console.log('\n[order_intents] last 48h:');
const rows = db.prepare(`
  SELECT status, COUNT(*) as n,
    MIN(created_at) as first, MAX(created_at) as last
  FROM order_intents
  WHERE created_at >= datetime('now', '-48 hours')
  GROUP BY status
`).all();
console.table(rows);

console.log('\n[order_intents] all-time:');
const all = db.prepare(`
  SELECT status, COUNT(*) as n FROM order_intents GROUP BY status
`).all();
console.table(all);

console.log('\n[trades closed during soak - last 48h]:');
const trades = db.prepare(`
  SELECT pair, exit_reason, pnl_percent, pnl_idr, closed_at
  FROM trades
  WHERE closed_at >= datetime('now', '-48 hours')
  ORDER BY closed_at DESC
  LIMIT 20
`).all();
console.table(trades);

console.log('\n[active positions]:');
try {
  const state = require('../state');
  const active = state.getPositions().filter(p => p.status === 'active');
  console.table(active.length
    ? active.map(p => ({ pair: p.pair, strategy: p.strategy, entryPrice: p.entryPrice, entryTime: p.entryTime }))
    : [{ note: 'none' }]);
} catch (e) {
  console.log('(state unavailable:', e.message, ')');
}
