# APEX | REST API Reference

Web server berjalan di `http://127.0.0.1:3000` (default). Semua endpoint di-protect dengan HTTP Basic Auth — password diset via `WEB_PASSWORD` di `.env`.

**Base URL:** `http://127.0.0.1:3000/api`

**Auth:** HTTP Basic Auth — username apa saja, password = `WEB_PASSWORD`.

**Response format:**
```json
{ "ok": true, "data": { ... } }
{ "ok": false, "error": "pesan error" }
```

---

## Daftar Isi

- [Status & Portfolio](#status--portfolio)
- [Config](#config)
- [Market Data](#market-data)
- [Agent Actions](#agent-actions)
- [Trading](#trading)
- [Grid Trading](#grid-trading)
- [Backtest](#backtest)
- [Bot Control](#bot-control)
- [WebSocket Events](#websocket-events)
- [Contoh Penggunaan](#contoh-penggunaan)

---

## Status & Portfolio

### `GET /api/status`

Ringkasan status bot — posisi aktif, circuit breaker, dry-run flag.

**Response:**
```json
{
  "ok": true,
  "dryRun": true,
  "positions": 2,
  "maxPositions": 3,
  "paused": false,
  "dailyLossIDR": -15000,
  "dailyLossLimitIDR": 50000,
  "circuitBreakerHit": false,
  "minBalanceReserve": 50000
}
```

---

### `GET /api/positions`

Daftar posisi **aktif** saja. Setiap item di-enrich dengan `category` dan `categorySource`.

**Response:**
```json
{
  "ok": true,
  "data": [
    {
      "id": "pos_1716000000000",
      "pair": "SOL/IDR",
      "entryPrice": 2850000,
      "currentPrice": 2940000,
      "amountCoin": 0.035,
      "amountIDR": 100000,
      "stopLoss": -0.04,
      "takeProfit": 0.15,
      "pnlPercent": 0.0298,
      "pnlIDR": 2900,
      "status": "active",
      "entryTime": "2026-05-16T08:00:00.000Z",
      "breakevenActive": false,
      "trailingTpActive": false,
      "tpLadderHit": 1,
      "category": "large_cap",
      "categorySource": "manual"
    }
  ]
}
```

---

### `GET /api/positions/all`

Semua posisi termasuk yang sudah ditutup (`status: "closed"`).

---

### `GET /api/balance`

Saldo IDR dan koin di Indodax (live request ke exchange).

**Response:**
```json
{
  "ok": true,
  "data": {
    "idr": 350000,
    "coins": {
      "SOL": "0.035",
      "BTC": "0.000015"
    }
  }
}
```

---

### `GET /api/stats`

Statistik trading all-time (win rate, P&L total, avg hold).

**Response:**
```json
{
  "ok": true,
  "data": {
    "total": 47,
    "wins": 31,
    "losses": 16,
    "winRate": "65.96%",
    "totalPnlIDR": 182000,
    "avgPnlPercent": 0.042,
    "avgHoldHours": 8.3,
    "lessonCount": 12
  }
}
```

---

### `GET /api/trade-history`

Riwayat trade tertutup dengan paginasi.

**Query params:**
| Param | Default | Keterangan |
|---|---|---|
| `limit` | 20 | Max item per page (maks 200) |
| `offset` | 0 | Offset untuk paginasi |
| `outcome` | — | Filter: `GREAT`, `GOOD`, `NEUTRAL`, `POOR`, `BAD` |
| `pair` | — | Filter by pair: `SOL/IDR` |

**Response:**
```json
{
  "ok": true,
  "data": [
    {
      "id": "pos_abc123",
      "pair": "SOL/IDR",
      "entryPrice": 2800000,
      "exitPrice": 3100000,
      "pnlPercent": 0.103,
      "pnlIDR": 10280,
      "holdHours": 12.5,
      "outcome": "GREAT",
      "exitReason": "TRAILING_TP",
      "closedAt": "2026-05-15T14:30:00.000Z",
      "category": "large_cap",
      "categorySource": "manual"
    }
  ],
  "meta": {
    "total": 47,
    "offset": 0,
    "limit": 20,
    "hasMore": true
  }
}
```

---

### `GET /api/history`

Decision log (BUY/SELL/SKIP) dari semua agent.

**Query params:**
| Param | Default | Keterangan |
|---|---|---|
| `count` | 5 | Item per page (maks 100) |
| `offset` | 0 | Offset |

---

### `GET /api/pnl-calendar`

Agregat P&L per hari (WIB) untuk heatmap kalender.

**Response:**
```json
{
  "ok": true,
  "data": [
    { "date": "2026-05-15", "pnlIDR": 25000, "trades": 3, "wins": 2 },
    { "date": "2026-05-14", "pnlIDR": -8000, "trades": 2, "wins": 0 }
  ]
}
```

---

### `GET /api/lessons`

Daftar pelajaran auto-generated & manual yang tersimpan.

---

### `GET /api/categories`

Mapping pair → kategori (manual + auto-classified).

**Response:**
```json
{
  "ok": true,
  "data": {
    "manual": {
      "BTC/IDR": "large_cap",
      "ETH/IDR": "large_cap",
      "PEPE/IDR": "memecoin"
    },
    "auto": {
      "HBAR/IDR": {
        "category": "mid_cap",
        "confidence": "high",
        "lastClassifiedAt": "2026-05-16T02:00:00.000Z"
      }
    },
    "validCategories": ["large_cap", "mid_cap", "small_cap", "memecoin"],
    "defaultCategory": "mid_cap"
  }
}
```

---

### `GET /api/reconcile`

Rekonsiliasi posisi aktif vs saldo koin nyata di exchange. Mendeteksi discrepancy (koin sudah terjual manual di luar bot, dsb). Tidak tersedia di dry-run.

---

## Config

### `GET /api/config`

Seluruh konfigurasi aktif beserta nilai default.

**Response:**
```json
{
  "ok": true,
  "data": {
    "maxPositions": 3,
    "stopLoss": -0.04,
    "takeProfit": 0.15,
    "exitStrategyMode": "global",
    ...
  },
  "defaults": { ... }
}
```

---

### `POST /api/config`

Update satu parameter config. Semua nilai divalidasi termasuk bounds numerik dan cross-validation.

**Body:**
```json
{ "key": "stopLoss", "value": -0.06 }
```

**Contoh nilai:**
```json
// Numeric
{ "key": "maxPositions", "value": 5 }
{ "key": "stopLoss", "value": -0.05 }
{ "key": "takeProfit", "value": 0.12 }

// Boolean
{ "key": "atrDynamicSlTp", "value": true }
{ "key": "enableFundingRate", "value": false }

// String
{ "key": "exitStrategyMode", "value": "per_category" }
{ "key": "model", "value": "anthropic/claude-haiku-4-5-20251001" }

// Array
{ "key": "blacklistPairs", "value": ["USDT/IDR", "USDC/IDR"] }
{ "key": "noEntryHoursWIB", "value": [1, 2, 3, 4] }
{ "key": "tpLadder", "value": [
    { "roi": 0.03, "fraction": 0.30 },
    { "roi": 0.06, "fraction": 0.30 },
    { "roi": 0.10, "fraction": 0.40 }
  ]
}
```

**Validasi otomatis:**
- Bounds numerik: `stopLoss` ∈ [-0.5, -0.001], `maxPositions` ∈ [1, 20], dll.
- `minDeploymentIDR ≤ maxDeploymentIDR`
- `atrDynamicSlTp` tidak bisa aktif bersamaan dengan `tpLadder` non-empty
- `tpLadder.roi` harus monoton naik, `fraction` ∈ (0, 1)

---

## Market Data

### `GET /api/ticker/:pair`

Harga dan spread real-time untuk satu pair.

**URL:** `/api/ticker/BTC-IDR` (gunakan `-` bukan `/` di URL)

**Response:**
```json
{
  "ok": true,
  "data": {
    "pair": "BTC/IDR",
    "last": 1650000000,
    "high": 1680000000,
    "low": 1620000000,
    "buy": 1649500000,
    "sell": 1650500000,
    "volume": 15000000000,
    "spread": 0.00061
  }
}
```

---

### `GET /api/chart/:pair`

Indikator teknikal lengkap untuk satu pair.

**URL:** `/api/chart/SOL-IDR?tf=1h`

**Query params:**
| Param | Default | Keterangan |
|---|---|---|
| `tf` | `1h` | Timeframe: `15m`, `30m`, `1h`, `4h`, `1d` |

**Response:**
```json
{
  "ok": true,
  "data": {
    "pair": "SOL/IDR",
    "timeframe": "1h",
    "lastClose": 2850000,
    "rsi": 42.3,
    "rsiSlope3": 2.1,
    "rsiSignal": "neutral",
    "ma20": 2820000,
    "ma50": 2750000,
    "maSignal": "bullish",
    "bb": {
      "upper": 3020000,
      "middle": 2850000,
      "lower": 2680000,
      "width": 0.119
    },
    "macd": {
      "macd": 12000,
      "signal": 8000,
      "histogram": 4000,
      "trend": "bullish momentum"
    },
    "volume": {
      "last": 5000000000,
      "ma20": 3200000000,
      "ratio": 1.56,
      "signal": "volume tinggi (konfirmasi kuat)"
    },
    "atr": 85000,
    "vwap": 2840000,
    "vwapSignal": "di atas VWAP (bullish bias)",
    "adx": {
      "adx": 28.4,
      "pdi": 31.2,
      "mdi": 18.7
    },
    "adxSignal": "strong uptrend (+DI > -DI)",
    "suggestedStopLoss": 2680000
  }
}
```

---

### `GET /api/pairs`

Top 30 pair IDR yang memenuhi filter volume & spread (kandidat screener).

---

### `GET /api/market-health`

Market Health score dengan komponen, pause tracking, dan recovery hints.

**Query params:**
| Param | Keterangan |
|---|---|
| `refresh=1` | Paksa refresh cache (bypass 15 menit cache) |

**Response:**
```json
{
  "ok": true,
  "data": {
    "score": 72,
    "action": "normal",
    "reason": "Kondisi pasar baik",
    "pointsToCautious": 0,
    "pointsToNormal": 0,
    "recoveryHints": [
      "fearGreed: +8 headroom (F&G makin Fear (<25 extreme))",
      "botPerform: +6 headroom (win rate bot naik (butuh trade baru))"
    ],
    "recheckIntervalMinutes": 15,
    "currentPause": null,
    "recentPauses": [
      {
        "startedAt": "2026-05-10T08:00:00.000Z",
        "endedAt": "2026-05-10T12:30:00.000Z",
        "durationStr": "4j 30m",
        "minScore": 35,
        "maxScore": 38
      }
    ],
    "components": {
      "breadth":    { "score": 20, "pct": 68.5, "bull": 95, "total": 138 },
      "btcTrend":   { "score": 18, "aboveMa50": true, "deviationPct": 3.8 },
      "fearGreed":  { "score": 17, "value": 52, "signal": "NEUTRAL" },
      "botPerform": { "score": 17, "recentTrades": 20 }
    },
    "calculatedAt": "2026-05-16T10:00:00.000Z"
  }
}
```

---

## Agent Actions

### `POST /api/screen`

Jalankan SCREENER agent secara manual. Response langsung, proses lanjut di background. Progress dapat dipantau via WebSocket.

**Response:** `{ "ok": true, "message": "Screener dimulai" }`

> Error `"Screener sudah berjalan"` jika ada run yang sedang aktif (baik dari API maupun cron scheduler).

---

### `POST /api/manage`

Jalankan MANAGER agent secara manual (cek semua posisi aktif).

**Response:** `{ "ok": true, "message": "Manager dimulai" }`

---

### `POST /api/ask`

Kirim perintah bebas ke GENERAL agent.

**Body:**
```json
{ "message": "Analisis SOL/IDR dan rekomendasikan apakah perlu jual sekarang" }
```

**Response:**
```json
{ "ok": true, "result": "Berdasarkan analisis indikator..." }
```

---

## Trading

> ⚠️ Endpoint ini melakukan order nyata ke Indodax jika `DRY_RUN=false`. Semua safety gate tetap berlaku (daily loss limit, equity curve, max positions, dll).

### `POST /api/buy`

Beli manual langsung melewati LLM, tetapi semua safety gate tetap aktif.

**Body:**
```json
{
  "pair": "SOL/IDR",
  "amount_idr": 100000,
  "reasoning": "RSI oversold, bounce dari support MA50, volume konfirmasi",
  "stop_loss_percent": -0.05,
  "take_profit_percent": 0.12
}
```

| Field | Wajib | Keterangan |
|---|---|---|
| `pair` | ✅ | Format `BTC/IDR` |
| `amount_idr` | ✅ | Modal dalam IDR (harus > 0) |
| `reasoning` | ✅ | Alasan entry (disimpan di decision log) |
| `stop_loss_percent` | ❌ | Default: config `stopLoss`. Misal `-0.05` = -5% |
| `take_profit_percent` | ❌ | Default: config `takeProfit`. Misal `0.12` = +12% |

**Response sukses:**
```json
{
  "ok": true,
  "result": "BUY SOL/IDR | Entry: Rp 2,850,000 | SL: -5.00% | TP: +12.00%"
}
```

**Response ditolak (safety gate):**
```json
{
  "ok": true,
  "result": "DITOLAK: Daily loss limit tercapai (Rp 50.000)"
}
```

---

### `POST /api/sell`

Jual posisi aktif secara manual.

**Body:**
```json
{ "pair": "SOL/IDR", "reason": "Manual exit - target tercapai" }
```

| Field | Wajib | Keterangan |
|---|---|---|
| `pair` | ✅ | Format `BTC/IDR` |
| `reason` | ❌ | Default: `"MANUAL_WEB"` |

---

## Grid Trading

### `GET /api/grids`

Daftar grid aktif beserta ringkasan (open orders, profit, ROI).

**Response:**
```json
{
  "ok": true,
  "data": [
    {
      "id": "grid_1716000000000",
      "pair": "SOL/IDR",
      "range": "Rp 2.700.000 | Rp 3.100.000",
      "gridStep": "Rp 80.000",
      "currentPrice": "Rp 2.850.000",
      "gridStopLoss": "Rp 2.484.000",
      "openOrders": 3,
      "completedCycles": 7,
      "totalProfit": 45000,
      "totalCapital": 500000,
      "roi": "9.00%",
      "status": "active"
    }
  ]
}
```

---

### `POST /api/grids`

Setup grid baru. Range auto dari ATR × 3 jika tidak diisi manual.

**Body:**
```json
{
  "pair": "SOL/IDR",
  "total_capital_idr": 500000,
  "grid_count": 5,
  "lower_price": 2700000,
  "upper_price": 3100000,
  "reasoning": "Pair sideways, volatilitas tinggi, cocok untuk grid"
}
```

| Field | Wajib | Keterangan |
|---|---|---|
| `pair` | ✅ | Format `BTC/IDR` |
| `total_capital_idr` | ✅ | Total modal grid |
| `grid_count` | ❌ | Default: 5 |
| `lower_price` | ❌ | Auto dari ATR jika kosong |
| `upper_price` | ❌ | Auto dari ATR jika kosong |
| `reasoning` | ❌ | Alasan (decision log) |

---

### `DELETE /api/grids/:id`

Tutup grid — cancel semua open orders, tandai sebagai closed.

**URL:** `/api/grids/grid_1716000000000`

---

## Backtest

### `POST /api/backtest`

Jalankan backtest untuk satu pair. Menggunakan data OHLCV historis dari Indodax.

**Body:**
```json
{
  "pair": "SOL/IDR",
  "days": 30,
  "tf": "1h",
  "stop_loss": 5,
  "take_profit": 12,
  "min_score": 4
}
```

| Field | Default | Keterangan |
|---|---|---|
| `pair` | — | ✅ Wajib |
| `days` | 30 | Rentang hari (1–365) |
| `tf` | `1h` | Timeframe: `15m`, `30m`, `1h`, `4h`, `1d` |
| `stop_loss` | config | Persen (misal `5` = 5%) |
| `take_profit` | config | Persen (misal `12` = 12%) |
| `min_score` | 3 | Minimum entry score rule engine (1–15) |

**Response:**
```json
{
  "ok": true,
  "pair": "SOL/IDR",
  "totalTrades": 18,
  "wins": 12,
  "losses": 6,
  "winRate": 66.67,
  "totalPnlPercent": 0.42,
  "avgPnlPercent": 0.023,
  "maxDrawdown": -0.08,
  "trades": [ ... ]
}
```

---

### `GET /api/backtest/top-pairs`

Top N pair berdasarkan volume 24h (kandidat untuk backtest batch).

**Query params:** `n` (default 10, maks 30)

---

### `POST /api/backtest/auto`

Backtest batch — sweep multiple pair × SL × TP × min_score kombinasi untuk temukan parameter optimal.

**Body:**
```json
{
  "pairs": ["SOL/IDR", "BTC/IDR", "ETH/IDR"],
  "days": 30,
  "tf": "1h",
  "sl_values": [4, 5, 7],
  "tp_values": [10, 12, 15],
  "score_values": [3, 4, 5]
}
```

Maks 20 pair, 8 nilai SL, 8 nilai TP, 5 nilai score per request.

---

### `POST /api/backtest/learn`

Simpan pelajaran dari hasil backtest ke learning system.

**Body:**
```json
{
  "pair": "SOL/IDR",
  "trades": [ ... ],
  "stats": { "winRate": 66.67, "totalPnlPercent": 0.42 }
}
```

---

## Bot Control

### `POST /api/pause`

Hentikan SCREENER dari membuka posisi baru. Posisi aktif tetap dipantau.

**Response:** `{ "ok": true }`

---

### `POST /api/resume`

Lanjutkan bot setelah pause.

**Response:** `{ "ok": true }`

---

### `POST /api/lessons/repair`

Bersihkan lessons duplikat / corrupt.

---

## WebSocket Events

Koneksi ke `ws://127.0.0.1:3000` (upgrade dari HTTP). Auth via header Basic Auth atau cookie sesi.

Setiap event adalah JSON dengan format:

```json
{ "type": "event_name", ...payload }
```

### Events dari server ke client

| Event | Payload | Keterangan |
|---|---|---|
| `price_update` | `{ pair, price, pnlPercent, pnlIDR }` | Update harga real-time posisi aktif (5 detik) |
| `agent_start` | `{ role: "SCREENER"/"MANAGER"/"GENERAL" }` | Agent mulai berjalan |
| `agent_log` | `{ role, message }` | Log output dari agent (streaming) |
| `agent_done` | `{ role, result }` | Agent selesai |
| `agent_error` | `{ role, error }` | Agent error |
| `trade` | `{ action: "buy"/"sell"/"partial_sell", pair, result }` | Trade dieksekusi |
| `position_update` | `{ data: Position }` | Update data posisi (harga, PnL, trailing peak) |
| `config_updated` | `{ key, value }` | Config diubah |
| `bot_paused` | — | Bot di-pause |
| `bot_resumed` | — | Bot dilanjutkan |
| `health` | `{ balance, stats }` | Health check tick (setiap jam) |
| `grid_created` | `{ pair }` | Grid baru dibuat |
| `grid_closed` | `{ id }` | Grid ditutup |

---

## Contoh Penggunaan

### curl

```bash
# Dengan password (HTTP Basic Auth)
PASS="your_web_password"

# Status bot
curl -u ":$PASS" http://127.0.0.1:3000/api/status

# Posisi aktif
curl -u ":$PASS" http://127.0.0.1:3000/api/positions

# Indikator SOL/IDR
curl -u ":$PASS" "http://127.0.0.1:3000/api/chart/SOL-IDR?tf=1h"

# Update config: stop loss ke 6%
curl -u ":$PASS" -X POST http://127.0.0.1:3000/api/config \
  -H "Content-Type: application/json" \
  -d '{"key":"stopLoss","value":-0.06}'

# Beli manual
curl -u ":$PASS" -X POST http://127.0.0.1:3000/api/buy \
  -H "Content-Type: application/json" \
  -d '{"pair":"SOL/IDR","amount_idr":100000,"reasoning":"RSI oversold + volume spike"}'

# Jual posisi
curl -u ":$PASS" -X POST http://127.0.0.1:3000/api/sell \
  -H "Content-Type: application/json" \
  -d '{"pair":"SOL/IDR"}'

# Jalankan screener
curl -u ":$PASS" -X POST http://127.0.0.1:3000/api/screen

# Market Health
curl -u ":$PASS" http://127.0.0.1:3000/api/market-health

# Trade history (page 2, filter outcome GREAT)
curl -u ":$PASS" "http://127.0.0.1:3000/api/trade-history?limit=20&offset=20&outcome=GREAT"

# Backtest SOL/IDR 30 hari
curl -u ":$PASS" -X POST http://127.0.0.1:3000/api/backtest \
  -H "Content-Type: application/json" \
  -d '{"pair":"SOL/IDR","days":30,"tf":"1h","stop_loss":5,"take_profit":12,"min_score":4}'
```

### JavaScript / Node.js

```javascript
const BASE = 'http://127.0.0.1:3000/api';
const AUTH = 'Basic ' + Buffer.from(':your_web_password').toString('base64');

const api = (path, opts = {}) =>
  fetch(`${BASE}${path}`, {
    ...opts,
    headers: { Authorization: AUTH, 'Content-Type': 'application/json', ...opts.headers },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  }).then((r) => r.json());

// GET
const status = await api('/status');
const positions = await api('/positions');
const indicators = await api('/chart/SOL-IDR?tf=1h');
const health = await api('/market-health');

// POST
await api('/config', { method: 'POST', body: { key: 'stopLoss', value: -0.05 } });
await api('/buy', {
  method: 'POST',
  body: { pair: 'SOL/IDR', amount_idr: 100000, reasoning: 'RSI oversold' },
});
await api('/sell', { method: 'POST', body: { pair: 'SOL/IDR' } });
await api('/screen', { method: 'POST' });
await api('/pause', { method: 'POST' });
await api('/resume', { method: 'POST' });
```

### Python

```python
import requests
import json

BASE = 'http://127.0.0.1:3000/api'
AUTH = ('', 'your_web_password')

def api_get(path, params=None):
    r = requests.get(f'{BASE}{path}', auth=AUTH, params=params)
    return r.json()

def api_post(path, body=None):
    r = requests.post(f'{BASE}{path}', auth=AUTH, json=body)
    return r.json()

# GET
status = api_get('/status')
positions = api_get('/positions')
indicators = api_get('/chart/SOL-IDR', params={'tf': '1h'})
history = api_get('/trade-history', params={'limit': 50, 'outcome': 'GREAT'})

# POST
api_post('/config', {'key': 'stopLoss', 'value': -0.05})
api_post('/buy', {'pair': 'SOL/IDR', 'amount_idr': 100000, 'reasoning': 'Manual entry'})
api_post('/sell', {'pair': 'SOL/IDR'})
api_post('/screen')
```

### WebSocket (JavaScript)

```javascript
const ws = new WebSocket('ws://127.0.0.1:3000');

ws.onopen = () => {
  // Kirim auth setelah connect (jika server memintanya)
  // Atau gunakan Basic Auth pada HTTP upgrade header
  console.log('WebSocket connected');
};

ws.onmessage = (event) => {
  const data = JSON.parse(event.data);

  switch (data.type) {
    case 'price_update':
      console.log(`${data.pair}: Rp ${data.price} | PnL: ${(data.pnlPercent * 100).toFixed(2)}%`);
      break;
    case 'trade':
      console.log(`Trade: ${data.action.toUpperCase()} ${data.pair}`);
      break;
    case 'agent_log':
      console.log(`[${data.role}] ${data.message}`);
      break;
    case 'agent_done':
      console.log(`Agent ${data.role} selesai: ${data.result}`);
      break;
  }
};
```

---

## Catatan Penting

### Response `ok: true` vs `ok: false`

Beberapa endpoint mengembalikan `ok: true` bahkan ketika operasi **ditolak oleh safety gate** — ini by design. Periksa field `result` untuk string yang diawali `"DITOLAK:"`:

```json
{ "ok": true, "result": "DITOLAK: Max positions tercapai (3/3)" }
```

Endpoint yang bisa mengembalikan DITOLAK: `/api/buy`, `/api/sell`, `/api/grids` (POST).

### Rate Limiting Internal

Bot sudah memiliki rate limiter internal untuk Indodax API (public: 3 req/detik burst 10, private: 1 req/detik burst 5). Endpoint yang melakukan live request ke exchange (balance, ticker, chart) bisa slow jika rate limit internal sedang jenuh.

### Pair Format di URL

Karakter `/` di pair name tidak valid di URL path. Gunakan `-` sebagai pengganti:
- `SOL/IDR` → `/api/ticker/SOL-IDR`
- `BTC/IDR` → `/api/chart/BTC-IDR`

Untuk POST body, gunakan format asli `SOL/IDR`.
