const db = require('../utils/db').getDb();

console.log('\n[screener_decisions all-time]:');
const v = db.prepare('SELECT verdict, COUNT(*) as n FROM screener_decisions GROUP BY verdict').all();
console.table(v.length ? v : [{ note: 'kosong' }]);

console.log('\n[screener_decisions recent 5]:');
const r = db.prepare('SELECT id, timestamp, candidate_pair, candidate_score, verdict, llm_call_count FROM screener_decisions ORDER BY timestamp DESC LIMIT 5').all();
console.table(r.length ? r : [{ note: 'kosong' }]);

console.log('\n[order_intents 7d]:');
const oi = db.prepare("SELECT status, COUNT(*) as n FROM order_intents WHERE created_at >= datetime('now', '-7 days') GROUP BY status").all();
console.table(oi.length ? oi : [{ note: 'kosong' }]);

console.log('\n[trades all-time]:');
const t = db.prepare('SELECT pair, exit_reason, ROUND(pnl_percent*100,2) as pnl_pct, pnl_idr, closed_at FROM trades ORDER BY closed_at DESC').all();
console.table(t.length ? t : [{ note: 'kosong' }]);
