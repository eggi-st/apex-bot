# APEX | Technical Architecture & System Design

**Version:** 0.3.3
**Last updated:** 2026-05-19

---

## Daftar Isi

1. [Gambaran Besar](#1-gambaran-besar)
2. [Struktur File](#2-struktur-file)
3. [Komponen Inti](#3-komponen-inti)
4. [Strategi Exit & Risk Management](#4-strategi-exit--risk-management)
5. [Learning System](#5-learning-system)
6. [Konfigurasi](#6-konfigurasi)
7. [Environment Variables](#7-environment-variables)
8. [Scheduling & Data Flow](#8-scheduling--data-flow)
9. [Tech Stack](#9-tech-stack)
10. [Security Considerations](#10-security-considerations)

---

## 1. Gambaran Besar

```
┌──────────────────────────────────────────────────────────────────────┐
│                              APEX BOT                                │
│                                                                      │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐  ┌──────────────────┐    │
│  │ Cron     │  │  CLI     │  │ Telegram │  │  Web UI (HTTP +  │    │
│  │ Schedule │  │ (apex)   │  │   Bot    │  │   WebSocket)     │    │
│  └────┬─────┘  └────┬─────┘  └────┬─────┘  └────────┬─────────┘    │
│       │             │             │                  │              │
│       └─────────────┼─────────────┼──────────────────┘              │
│                     │             │                                  │
│              ┌──────▼──────┐  ┌───▼──────────┐                     │
│              │ scheduler.js│  │   server.js  │                     │
│              │  Orchestr.  │  │   Express +  │                     │
│              └──────┬──────┘  │   WebSocket  │                     │
│                     │         └──────┬───────┘                     │
│                     │                │                              │
│      ┌──────────────┼────────────────┘                              │
│      │              │                                                │
│  ┌───▼────┐  ┌─────▼─────┐  ┌──────────┐                          │
│  │SCREENER│  │  MANAGER  │  │ GENERAL  │                          │
│  │ Agent  │  │  Agent    │  │  Agent   │                          │
│  └───┬────┘  └─────┬─────┘  └────┬─────┘                          │
│      │             │              │                                  │
│      └─────────────┼──────────────┘                                 │
│                    │                                                 │
│             ┌──────▼───────┐                                        │
│             │  agent.js    │                                        │
│             │  ReAct Loop  │                                        │
│             └──────┬───────┘                                        │
│                    │                                                 │
│   ┌────────────────┼─────────────────────────┐                      │
│   │                │                         │                      │
│ ┌─▼──┐  ┌──────────▼────────────┐  ┌────────▼────────┐            │
│ │LLM │  │      Tools Layer       │  │  Safety Gates    │            │
│ │    │  │                        │  │                  │            │
│ │Open│  │ exchange.js (Indodax)  │  │ executor.js      │            │
│ │Rout│  │ screening.js           │  │  - daily limit   │            │
│ │er  │  │ indicators.js          │  │  - circuit break │            │
│ └────┘  │ sentiment.js           │  │  - SL guard      │            │
│         │ marketHealth.js        │  │  - equity curve  │            │
│         │ grid.js                │  │  - cooldown      │            │
│         │ backtest.js            │  └──────────────────┘            │
│         └────────────┬───────────┘                                  │
│                      │                                              │
│           ┌──────────▼──────────┐                                   │
│           │  Indodax REST API   │                                   │
│           └─────────────────────┘                                   │
│                                                                      │
│  ┌──────────┐  ┌─────────────┐  ┌──────────────┐  ┌──────────────┐│
│  │state.js  │  │ lessons.js  │  │decision-log  │  │ utils/db.js  ││
│  │Portfolio │  │ Learning    │  │ Audit Trail  │  │ SQLite       ││
│  │Registry  │  │ Engine      │  │              │  │ (primary)    ││
│  └──────────┘  └─────────────┘  └──────────────┘  └──────────────┘│
└──────────────────────────────────────────────────────────────────────┘
```

**Karakteristik:**
- **Dual entry point** | `index.js` (CLI/cron only) atau `server.js` (web UI + bot)
- **Shared scheduler** | `bot/scheduler.js` dipakai oleh keduanya, tidak ada kode duplikat
- **Real-time stream** | `utils/priceStream.js` polling ticker_all setiap 5 detik untuk semua pair berposisi
- **SQLite primary** | trade history & signal weights di SQLite, JSON tetap untuk state aktif & log keputusan
- **WebSocket push** | semua event (price update, agent log, trade outcome) di-stream ke dashboard real-time

---

## 2. Struktur File

```
apex-bot/
├── index.js               # Entry: CLI mode only
├── server.js              # Entry: Web UI + WebSocket + Bot
├── agent.js               # ReAct loop engine
├── prompt.js              # Dynamic system prompt builder
├── config.js              # Config management (user-config.json + defaults)
├── state.js               # Portfolio & position registry + exit conditions
├── decision-log.js        # Structured decision tracking
├── lessons.js             # Learning engine + adaptive thresholds
├── cli.js                 # Command-line interface (apex command)
│
├── bot/
│   ├── scheduler.js          # Shared cron scheduler (screener/manager/health)
│   └── categoryDiscovery.js  # Daily auto-classify pair non-manual + weekly digest
│
├── tools/
│   ├── definitions.js     # LLM tool schemas
│   ├── exchange.js        # Indodax REST wrapper + ticker_all + getAllPairs
│   ├── screening.js       # Pair discovery + scoring + CoinGecko mcap
│   ├── indicators.js      # RSI + slope3, MA, BB, MACD, ATR, VWAP, ADX, Volume ratio
│   ├── sentiment.js       # Fear & Greed + funding rate (with circuit breaker)
│   ├── marketHealth.js    # Score + action + pause tracking + recovery hints
│   ├── grid.js            # Grid trading engine
│   ├── backtest.js        # Backtest engine library
│   └── executor.js        # Tool execution + safety gates + signal tracking
│
├── routes/
│   └── api.js             # REST endpoints (config, positions, trades, market-health, categories)
│
├── interfaces/
│   └── telegram.js        # Telegram bot (+ /market, /status, /history, dst)
│
├── utils/
│   ├── number.js          # formatIDR, formatPercent, clamp
│   ├── fees.js            # calcFeeAdjustedPnl, RATES (Indodax fees)
│   ├── db.js              # SQLite client + trade queries + pagination
│   ├── priceStream.js     # Real-time ticker polling
│   ├── atomicWrite.js     # Atomic JSON writes (anti-corruption)
│   ├── banner.js          # CLI banner + color codes + symbol auto-detect (CMD fallback)
│   ├── logger.js          # Winston structured logger
│   ├── rateLimiter.js     # Per-endpoint rate limits
│   ├── retry.js           # Exponential backoff
│   ├── startup.js         # Startup validation (balance, positions, locks)
│   ├── category.js        # 4-layer pair categorization (manual/auto-file/auto-live/fallback)
│   ├── autoCategorize.js  # Multi-signal classifier (mcap + ATR + name pattern)
│   ├── resolveExitConfig.js # Per-pair exit config merger (global vs per_category mode)
│   └── dayStats.js        # Today's trade stats helper (WR, avg %, best/worst)
│
├── public/                # Web dashboard frontend
│   ├── index.html         # Single-page app shell
│   ├── app.js             # All dashboard logic (vanilla JS)
│   ├── style.css          # Styling + responsive (mobile/tablet/desktop)
│   ├── icon-512.png
│   └── favicon.ico
│
├── data/                          # Runtime state (gitignored kecuali pair-categories.json)
│   ├── apex.db                    # SQLite | primary trade store
│   ├── apex.db-wal                # SQLite WAL journal
│   ├── apex.db-shm                # SQLite shared memory
│   ├── state.json                 # Active positions, cooldowns, locks, equity peak
│   ├── lessons.json               # Lessons + signal history + auto-tuning state
│   ├── decisions.json             # Last 100 decisions per agent
│   ├── grids.json                 # Active grid configurations
│   ├── pair-categories.json       # Manual pair → category mapping (TRACKED git)
│   ├── pair-categories-auto.json  # Auto-classified (regenerated daily)
│   ├── market-health-pauses.json  # Pause session history (current + max 30 last)
│   └── unmapped-pairs.json        # Pair unmapped first-seen tracking
│
├── scripts/
│   ├── setup.js           # Interactive wizard untuk .env
│   ├── update.js          # Git pull + backup + migrate + restart
│   ├── backup.js          # Create / list / restore backup
│   ├── migrate.js         # Schema migration (JSON → SQLite)
│   ├── backtest.js        # CLI backtest runner
│   └── test.js            # Quick sanity tests
│
├── start.bat              # Windows launcher: Web UI only
├── start-dry.bat          # Windows launcher: Web + Bot (DRY-RUN, recommended)
├── start-live.bat         # Windows launcher: Web + Bot (LIVE, with confirmation)
│
├── .env                   # Secrets (gitignored)
├── .env.example           # Template
├── user-config.json       # User-tuned config (gitignored)
├── ecosystem.config.js    # PM2 config
└── package.json
```

---

## 3. Komponen Inti

### 3.1 ReAct Loop (`agent.js`)

```
Per cycle:
  1. Build system prompt (state + lessons + config + indicators)
     → promptHash = SHA256 8-char dari rendered prompt (per-call uniqueness)
     → templateVersion = PROMPT_VERSION semantic string (bump manual saat template berubah)
  2. Send to LLM with tool definitions
  3. LLM response:
     a. Tool call → executor.js → result → back to step 2
     b. Text only → loop ends
  4. Max 15 iterations
  5. Log all decisions to decision-log.js
  6. SCREENER: log verdict ke screener_decisions (approve/veto/error) dengan cycle_id, candidate, all_candidates JSON
```

**Provider resolution LLM (agent.js `callLLM`):**
```
Path A — ada LLM_API_KEY + LLM_BASE_URL (SumoPod/custom OpenAI-compatible):
  Kirim ke sumopodModel
    → network error / 401 / 403 / 429 → throw langsung
    → 404 / 5xx → coba sumopodFallbackModel (jika dikonfigurasi)
  OpenRouter diabaikan sepenuhnya.

Path B — hanya OPENROUTER_API_KEY:
  Kirim ke openrouterModel
    → network error / 401 / 403 / 429 → throw langsung
    → 404 / 5xx → coba fallbackModel

Path C — hanya LM_STUDIO_BASE_URL:
  LM Studio lokal, tidak ada fallback
```

> Tidak ada auto-swap antar provider. User pilih satu provider via `.env`.

---

### 3.2 Tiga Mode Agent

| Mode | Role | Tools yang boleh | Trigger |
|---|---|---|---|
| **SCREENER** | Cari peluang, deploy entry | discover_pairs, get_top_candidates, get_technical_indicators, get_sentiment, place_buy_order | Setiap N menit (default 15), kalau posisi aktif < maxPositions |
| **MANAGER** | Monitor & exit posisi | get_my_positions, get_position_pnl, place_sell_order, place_partial_sell | Setiap N menit (default 2) + real-time price tick |
| **GENERAL** | Eksekusi perintah manual | Semua tools | User input via CLI/Telegram |

**MANAGER cek exit deterministik** (di `state.checkExitConditions`) sebelum LLM dipanggil | kalau SL/TP/trailing/ROI table sudah jelas terpicu, langsung jual tanpa konsultasi LLM (hemat token + latency rendah).

---

### 3.3 Safety Gates (`tools/executor.js`)

Setiap `place_buy_order` melewati gate berlapis:

```
1. Daily Loss Limit       → kalau loss hari ini ≥ DAILY_LOSS_LIMIT_IDR, REJECT
2. Stoploss Guard         → kalau ≥3 SL hit dalam 1 jam, REJECT (pasar volatile)
3. Equity Curve Prot      → kalau total equity < peak × (1-drawdownLimit), REJECT
4. Posisi check           → kalau pair sudah punya posisi aktif, REJECT
5. Max positions          → kalau ≥ maxPositions, REJECT
6. Portfolio exposure     → kalau total deployed ≥ maxPortfolioExposurePct × equity, REJECT
7. Correlation            → kalau pair se-grup sudah ada posisi, REJECT
8. Cooldown               → kalau pair dalam cooldown, REJECT
9. Session lock           → kalau pair sudah dieksekusi siklus ini, REJECT
10. Amount cap            → kalau amount > maxDeploymentIDR, REJECT
11. Balance check         → kalau saldo - amount < minBalanceReserve, REJECT
12. TP minimum            → kalau effectiveTpFloor < break-even fee, REJECT
                            effectiveTpFloor = atrTpMin (saat ATR aktif) atau config.takeProfit (flat mode)
                            — config.takeProfit dormant saat atrDynamicSlTp=true
```

Setiap `place_sell_order` melewati:
- Posisi exists check
- Coin amount ≤ holdings
- Slippage guard (kalau market sell + slippage > threshold → switch ke limit cross-spread)

---

### 3.4 Market Screener (`tools/screening.js`)

**Discovery pipeline:**
```
1. Fetch semua pair dari Indodax (cache 5 menit)
2. Hard filter:
   - Volume 24h ≥ minVolume24hIDR (default Rp 500 juta, auto-adapt)
   - Spread ≤ maxSpread (default 0.5%)
   - Tidak dalam cooldown
   - Tidak ada posisi aktif
   - Tidak di blacklistPairs (atau hanya di whitelistPairs kalau diset)
   - Jam saat ini tidak di noEntryHoursWIB (auto-tuned)
3. Score (0-100):
   score = (momentum × 40)
         + (volume_quality × 30)
         + (volatility × 20)
         + (trend_alignment × 10)
4. Apply Darwinian signal weights (signalWeights dari lessons.json)
5. Take top N candidates
6. Enrich dengan technical indicators + sentiment
7. Send ke LLM untuk final selection
```

**Volatility scoring:**
- < 0.5%/hari → score rendah (susah profit)
- 1–5%/hari → score tinggi (ideal)
- > 10%/hari → score rendah (terlalu berisiko)

---

### 3.5 Technical Indicators (`tools/indicators.js`)

Indikator dari OHLCV (multi-timeframe 1H + 4H):

| Indikator | Fungsi |
|---|---|
| RSI (14) + slope3 | Overbought/oversold + arah momentum 3 candle terakhir |
| MA20 / MA50 | Trend direction & crossover |
| Bollinger Bands | Volatilitas + support/resistance |
| MACD | Momentum + histogram |
| Volume MA + ratio | Konfirmasi volume + numeric ratio untuk granular signal |
| ATR (14) | Average True Range untuk SL/TP dinamis |
| VWAP | Volume-weighted average price |
| ADX (14) | Trend strength + DI direction |
| `candleAgeMs` / `lastCandleTime` | Umur candle terakhir (ms). Dipakai executor untuk CANDLE_STALE warning dan disimpan ke `indicatorSnapshot` per-trade untuk korelasi stale data vs outcome |

**ATR Dynamic SL/TP** (`calcAtrSlTp`):
- Hitung `atr_ratio = atr / price`
- SL = `max(minSL, atr_ratio × multiplier)`
- TP = `SL × risk_reward_ratio`
- Fallback ke flat `stopLoss`/`takeProfit` kalau ATR tidak tersedia

**AI Context Injection** | output `formatIndicatorsForLLM` sekarang include:
- Kategori token + source (manual/auto_file/auto_live/fallback)
- Exit profile yang akan dipakai bot (sesuai mode aktif: global atau per_category)
- RSI slope3 numeric value
- Volume ratio dalam format `2.50x MA`

---

### 3.7 Pair Categorization (`utils/category.js` + `utils/autoCategorize.js`)

**4-layer resolution chain:**

```
1. Manual mapping       data/pair-categories.json       (source of truth)
2. Auto-classified file data/pair-categories-auto.json  (background job)
3. Live multi-signal    autoCategorize.classify()       (on-demand)
4. Fallback             'mid_cap'                        (safety net)
```

**Multi-signal classifier** (Sprint 2a):
- **Market cap** (CoinGecko top-250, 7-day cache, tolerant fail)
  - `>$10B` large_cap | `$1-10B` mid_cap | `$100M-1B` small_cap | `<$100M` memecoin
- **ATR behavioral** (dari OHLCV, no external dep)
  - `≤2%` large_cap | `2-5%` mid_cap | `5-10%` small_cap | `>10%` memecoin
- **Name pattern** (regex memecoin keywords)
  - Strong keywords: PEPE, SHIB, DOGE, INU, FLOKI, BONK, dst (~26 patterns)
  - Strong match → memecoin menang walau mcap besar

**Confidence scoring:**
- `high` | 2+ signal sepakat atau strong name match
- `medium` | 1 sinyal kuat (mcap)
- `low` | sinyal tidak sepakat atau hanya 1 lemah

**Background discovery** (`bot/categoryDiscovery.js`):
- Daily 02:00 WIB | classify pair non-manual yang stale (>30 hari)
- Weekly Senin 08:00 WIB | Telegram digest: pair baru + low-confidence

---

### 3.8 Per-Category Exit Strategy (`utils/resolveExitConfig.js`)

Mode di-pilih via config `exitStrategyMode`:
- `'global'` (default) | semua pair pakai threshold yang sama dari root config
- `'per_category'` | resolve dari `strategyProfiles[category]`, fallback ke root

**Field yang OVERRIDABLE** per kategori:
- `stopLoss`, `takeProfit`, `breakevenTrigger`
- `trailingTpTrigger`, `trailingTpRetracement`
- `maxHoldDurationHours`
- `tpLadder`
- `partialTpEnabled`, `partialTpTrigger`, `partialTpFraction`
- `atrDynamicSlTp`, `atr*Multiplier`, `atr*Min/Max`
- `roiTable`

**Field yang TIDAK OVERRIDABLE** (selalu global):
- `maxPositions`, `dailyLossLimitIDR`, cooldown
- Screening filters, circuit breakers, equity curve
- `minBalanceReserve`, `minDeploymentIDR`

**Validator harmonisasi** (`validateTpLadder` + `validateStrategyProfile`):
- `breakevenTrigger < tier[0].roi` | BE harus geser dulu sebelum tier 1
- `tier.roi naik monoton` | ladder sequential
- `tier_last.roi > trailingTpTrigger` | trailing aktif setelah semua tier selesai
- `tier_last.roi < takeProfit` | flat TP jadi safety net gap-up
- `fraction ∈ (0, 1)` | mencegah jual 0% atau 100% sekaligus

---

### 3.9 Market Health & Pause Tracking (`tools/marketHealth.js`)

**Score 0-100** dari 4 komponen (max 25 each):
- **Breadth** | % pair IDR di upper-half 24h range
- **BTC Trend** | posisi vs MA50 (deviation)
- **Fear & Greed** | contrarian (Fear = baik buat beli)
- **Bot Performance** | win rate 20 trade terakhir

**Action thresholds:**
- `≥65` normal | entry seperti biasa
- `40-64` cautious | lebih selektif, AI di-warn
- `<40` pause | skip semua entry baru

**Pause tracking** (`data/market-health-pauses.json`):
- `current` | session aktif: startedAt, startScore, minScore, maxScore
- `history` | max 30 session terakhir dengan durationStr ("4j 3m"), startScore, endScore

**Recovery hints:**
- `pointsToCautious` & `pointsToNormal` | berapa point lagi untuk transition
- `recoveryHints` | 2 komponen dengan headroom terbesar (paling realistic naik)
- `recheckIntervalMinutes: 15` | re-evaluasi setiap screener cycle

**Telegram notif** (default `notifyMarketHealthChange: true`, cooldown 2 jam):
- 🛑 Pause start: "Score turun ke X/100, entry diblokir"
- ✅ Pause end: "Score naik ke Y/100, durasi pause: Xj Ym, bot mulai cari entry"

---

### 3.6 Web Dashboard (`server.js` + `public/`)

**Halaman:**
- **Dashboard** | Saldo, posisi aktif, action bar (Screener/Manager/Buy/Refresh), keputusan terbaru, screener decisions (veto rate 14 hari + 15 baris terbaru), riwayat tertutup
- **Market** | Health widget, sentiment, ticker strip, sinyal multi-indikator, kandidat ranking
- **Grids** | Grid trading aktif (status fill, P&L per grid)
- **Agent Log** | Stream real-time semua agent + quick-command chips
- **PnL Calendar** | Heatmap kalender bulanan (klik tanggal → list trade hari itu)
- **Lessons** | Browse lessons auto-generated + pinned + signal weights chart
- **Backtest** | Run backtest dari browser (pair, timeframe, hari, SL/TP, min score) + auto-tune
- **Config** | Visual editor (tags, hours, ladder, ROI table, correlation groups, ATR settings, dll)

**WebSocket events** (server → client):
- `price_update` | harga real-time per posisi
- `agent_log` | output stream agent
- `decision` | keputusan baru
- `trade_outcome` | trade ditutup
- `health` | health check tick

**Auth:** HTTP Basic Auth via `WEB_PASSWORD` di `.env`.

---

## 4. Strategi Exit & Risk Management

Posisi punya **multiple exit conditions** yang dicek berurutan. Yang terpicu lebih dulu menang.
Exit reason di-track terpisah untuk visualisasi & lessons:
`STOP_LOSS` | `BREAKEVEN_STOP` | `TAKE_PROFIT` | `TRAILING_TP` | `PARTIAL_TP` | `ROI_TABLE` | `MAX_HOLD` | `LADDER_TP`

### 4.1 Flat SL / TP
- `stopLoss` (default -4%) | exit kalau pnlPercent ≤ stopLoss → trigger `STOP_LOSS`
- `takeProfit` (default +15%) | exit kalau pnlPercent ≥ takeProfit → trigger `TAKE_PROFIT`
- Catatan: pnlPercent **sudah fee-adjusted** (round-trip 0.63% market / 0.43% limit). Jadi -4% benar-benar berarti rugi 4% setelah biaya.

### 4.2 Trailing TP
- Aktif setelah pnlPercent ≥ `trailingTpTrigger` (default +8%)
- Track `trailingTpPeak` = harga tertinggi sejak aktivasi
- Exit kalau harga turun ≥ `trailingTpRetracement` (default 2.5%) dari peak → trigger `TRAILING_TP`
- Saat TP Ladder aktif | trailing ditahan sampai semua tier ladder selesai

### 4.3 Breakeven (BREAKEVEN_STOP)
- Aktif setelah pnlPercent ≥ `breakevenTrigger` (default +2.5%)
- Set `stopLoss = 0` (true breakeven setelah fee)
- Kalau harga turun balik ke 0% setelah BE aktif | trigger `BREAKEVEN_STOP` (BUKAN `STOP_LOSS`)
- Pembedaan ini penting untuk reasoning: BE hit = protection bekerja, SL hit = loss nyata

### 4.4 ROI Table (Time-based TP)
- Array `{minutes, roi}` | kalau hold ≥ minutes DAN pnlPercent ≥ roi, exit → trigger `ROI_TABLE`
- Contoh: `[{minutes:60, roi:0.10}, {minutes:360, roi:0.05}, {minutes:720, roi:0.03}]`
  - 1 jam & profit 10% → exit (momentum kuat)
  - 6 jam & profit 5% → exit
  - 12 jam & profit 3% → exit (hindari overnight risk)

### 4.5 TP Ladder (N-tier Scale Out)
- Array `{roi, fraction}` | jual `fraction` posisi SISA saat pnlPercent ≥ roi
- Default 3-tier: `[{0.03, 0.30}, {0.06, 0.30}, {0.10, 0.40}]`
  - +3% → jual 30% (30% total)
  - +6% → jual 30% sisa (21% total, sisa 49%)
  - +10% → jual 40% sisa (19.6% total, sisa 29.4%)
- Sisa ~29.4% diserahkan ke trailing TP setelah tier terakhir
- **Validator harmonisasi** runtime: BE < tier[0] < tier_next < trailing < TP_flat
- Per-category bisa override default global lewat `strategyProfiles`

### 4.6 Max Hold
- Exit paksa setelah `maxHoldDurationHours` (default 24 jam) → trigger `MAX_HOLD`
- Mencegah posisi nyangkut tanpa batas, recycle capital

### 4.7 Daily Loss Circuit Breaker
- Track `dailyLoss` realisasi (reset tengah malam WIB)
- Kalau |dailyLoss| ≥ `dailyLossLimitIDR` → block entry baru hari itu

### 4.8 Stoploss Guard
- Track stoploss hits dalam rolling window (default 1 jam, max 3 hits)
- Kalau threshold tercapai → block entry baru sementara

### 4.9 Equity Curve Protection
- Track `equityPeak` = max(idr + Σ(coin × price))
- Kalau total equity sekarang turun ≥ `equityCurveDrawdownLimit` dari peak → block entry
- **Penting**: pakai total equity (IDR + coin value), bukan IDR cash saja
- **Auto-bypass di DRY-RUN** (default) | mode simulasi tidak butuh proteksi
  uang real. Override via `equityCurveCheckInDryRun: true` kalau mau test
  protection logic.

### 4.10 Correlation Filter
- Definisikan `correlationGroups: [[pair1, pair2, ...], ...]`
- Kalau salah satu pair se-grup sudah punya posisi → block entry pair lain di grup yang sama
- Mencegah "double bet" arah yang sama

---

## 5. Learning System

### 5.1 Trade Outcome Recording

```
Trade selesai (full close atau partial close)
  → recordTradeOutcome()
    → categorize: GREAT (>5%) / GOOD (1-5%) / NEUTRAL / POOR / BAD
    → save ke SQLite (apex.db.trades)
    → save ke lessons.json.tradeHistory (last 200)
    → resolve signal weights (Darwinian)
    → trigger evolveThresholds() setiap 5 trade
    → trigger analyzeEntryPatterns() setiap 10 trade
```

### 5.2 Darwinian Signal Weighting (13 signals)

Setiap sinyal yang aktif saat entry di-track di `signalHistory`. Setelah cukup data (≥10 sample per sinyal):

```
winRate = wins / total
weight = clamp(0.3 + winRate × 2.2, 0.3, 2.5)
```

**Original 10 (boolean):**
- `rsi_oversold` | RSI < 35
- `volume_above_ma` | volume > MA20
- `ma_bullish` | MA20 > MA50
- `bb_lower_touch` | harga ≤ BB lower × 1.01
- `macd_bullish` | MACD > signal line
- `fear_greed_low` | F&G ≤ 45
- `orderbook_buy_pressure` | bid imbalance
- `tf4h_bullish` / `tf4h_bearish` / `tf4h_oversold` | konfirmasi multi-timeframe

**Sprint 2a additions (boolean derived dari numeric):**
- `volume_strong_spike` | volume_ratio ≥ 2.0 (lebih ketat dari above_ma)
- `rsi_rising` | rsiSlope3 > 0 (RSI naik 2 candle | reversal momentum)
- `multi_tf_oversold` | composite rsi_oversold AND tf4h_oversold

Sinyal yang historis profit (winRate 0.8) → weight 2.06 (2× lebih kuat di scoring).
Sinyal yang historis loss (winRate 0.2) → weight 0.74 (skor dikurangi).

**Format display di prompt LLM** (config `signalWeightsFormat`):
- `'normal'` (default) | 1 signal per baris dengan bar visual `███` + label, ~180 token
- `'compact'` | 3 signal per baris key=value, ~70 token (hemat 60%, ⚠ behavior bisa beda)

### 5.3 Adaptive Thresholds (`evolveThresholds`)

Setiap 5 trade:

**minVolume24hIDR:**
- Kalau lossRate > 50% dalam 20 trade terakhir → naikkan 15% (max 3× base)
- Kalau winRate ≥ 60% DAN sudah di atas base × 1.1 → turunkan 10% (recovery)
- Base = 500 juta IDR (floor konstanta | tidak akan turun di bawah)
- Setiap mutasi ditulis ke `user-config.json` dengan `source='lessons'` → disimpan di `_mutations.minVolume24hIDR`

**Hold duration analysis:**
- Kalau avg loss hold < 2 jam DAN avg winner hold > 2× → tambah lesson "hindari exit terlalu cepat"

### 5.4 Pattern Discovery (`analyzeEntryPatterns`)

Setiap 10 trade:

**Hourly win rate (rolling 90-hari):**
- Hanya trade dalam 90 hari terakhir yang dihitung — mencegah permanent block karena jam yang pernah buruk tidak dapat update WR baru
- Jam dengan ≥10 trade & winRate < 30% → masuk `noEntryHoursWIB`
- Jam yang win rate sudah pulih ≥ 40% → keluar dari `noEntryHoursWIB`
- Setiap mutasi ditulis ke `user-config.json` dengan `source='lessons'` → disimpan di `_mutations.noEntryHoursWIB`

**RSI bucket analysis:**
- Bucket: `<30`, `30-40`, `40-50`, `50-60`, `60-70`, `>70`
- Bucket dengan winRate ≥ 65% & ≥4 trade → generate lesson "prioritaskan RSI range X"

**Order type comparison:**
- Bandingkan limit vs market WR
- Kalau selisih ≥ 15% → generate lesson preferensi order type

### 5.5 Lesson Retrieval

System prompt menyertakan max 15 lessons:
- **5 pinned** | pola high-confidence (manual atau auto-promoted)
- **5 role-matched** | relevan dengan agent yang aktif
- **5 recent** | sinyal terbaru

---

## 6. Konfigurasi

`config.js` merge `defaults → profileValues → user-config.json`. Edit via web UI (Config page), Telegram `/setcfg`, CLI `apex config`, atau langsung file.

**Mutation provenance (`_mutations`):**
`user-config.json` bisa mengandung `_mutations` — metadata yang mencatat key mana yang diubah oleh sistem adaptif (lessons) vs operator:
```json
"_mutations": {
  "minVolume24hIDR": { "source": "lessons", "ts": "2026-05-22T10:30:00.000Z" }
}
```
`getConfig()` strips `_mutations` sebelum return — downstream consumers tidak terpapar. Provenance visible via:
- `[config_effective]` startup log: baris `lessons_overrides: minVolume24hIDR@2026-05-22`
- `GET /api/config` → field `mutations`
- Telegram `/config` → section "Lessons overrides" (hanya tampil jika ada)
- `apex config` → section "Lessons Overrides" (hanya tampil jika ada)

**Semantics:** `_mutations` adalah mutation history (append-only), bukan ownership claim. Operator yang manual override tidak otomatis clear entri lama.

### Risk Management
```js
maxPositions: 3,
maxDeploymentIDR: 100_000,
minDeploymentIDR: 50_000,
minBalanceReserve: 50_000,
dailyLossLimitIDR: 50_000,
stoplossGuardMaxHits: 3,
stoplossGuardWindowHours: 1,
equityCurveDrawdownLimit: 0.20,         // 0 = disabled
equityCurveCheckInDryRun: false,        // bypass di dry-run by default
```

### Exit Conditions (Global mode)
```js
stopLoss: -0.04,
takeProfit: 0.15,
trailingTpTrigger: 0.08,
trailingTpRetracement: 0.025,
breakevenTrigger: 0.025,
maxHoldDurationHours: 24,
cooldownAfterSlMinutes: 120,
cooldownAfterTpMinutes: 15,
roiTable: [                              // time-based exit
  { minutes: 60,   roi: 0.10 },
  { minutes: 180,  roi: 0.07 },
  { minutes: 360,  roi: 0.05 },
  { minutes: 720,  roi: 0.03 },
],
tpLadder: [                              // default 3-tier
  { roi: 0.03, fraction: 0.30 },
  { roi: 0.06, fraction: 0.30 },
  { roi: 0.10, fraction: 0.40 },
],
partialTpEnabled: false,                 // dilewati kalau tpLadder non-empty
partialTpFraction: 0.5,
atrDynamicSlTp: false,
atrSlMultiplier: 2.5,
atrTpMultiplier: 3.5,
```

### Per-Category Strategy (opsional)
```js
exitStrategyMode: 'global',              // 'global' | 'per_category'
strategyProfiles: {
  large_cap: { stopLoss: -0.03, takeProfit: 0.08,  /* ladder rapat, hold 24h */ },
  mid_cap  : { stopLoss: -0.04, takeProfit: 0.15,  /* default, hold 24h    */ },
  small_cap: { stopLoss: -0.05, takeProfit: 0.20,  /* ladder lebar, hold 18h */ },
  memecoin : { stopLoss: -0.06, takeProfit: 0.30,  /* agresif, hold 12h     */ },
},
```

### Screening
```js
minEntryScore: 5,
minVolume24hIDR: 500_000_000,            // auto-adapt
minMarketCapUSD: 150_000_000,            // CoinGecko filter
maxSpread: 0.005,
minVolatilityDay: 0.005,
maxVolatilityDay: 0.10,
limitOrderEntry: true,
limitOrderSlipCap: 0.003,
slippageGuardThreshold: 0.005,
whitelistPairs: [],
blacklistPairs: ['USDT/IDR', 'USDC/IDR', 'BUSD/IDR'],
correlationGroups: [],
maxPerCorrelationGroup: 1,
noEntryHoursWIB: [],                     // auto-tuned
```

### Scheduling
```js
screenerIntervalMinutes: 30,
managerIntervalMinutes: 1,
healthCheckIntervalMinutes: 60,
```

### LLM
```js
sumopodModel: 'gpt-4o-mini',                  // model SumoPod (aktif jika LLM_API_KEY diset)
sumopodFallbackModel: '',                      // fallback SumoPod jika model utama 404/5xx (kosong = disabled)
openrouterModel: 'openai/gpt-oss-120b:free',  // model OpenRouter
fallbackModel: 'google/gemma-4-31b-it:free',  // fallback OpenRouter jika model utama 404/5xx
temperature: 0.3,
maxTokens: 4096,
signalWeightsFormat: 'normal',                // 'normal' | 'compact' (hemat 60% token)
```

### Notification & External APIs
```js
enableFundingRate: false,                // Binance Futures, default off (Kominfo block)
notifyMarketHealthChange: true,          // Telegram alert pause start/end (cooldown 2 jam)
```

---

## 7. Environment Variables

```bash
# ─── Wajib ───────────────────────────────────────────────────────
INDODAX_API_KEY=your_api_key
INDODAX_API_SECRET=your_api_secret

# ─── LLM Provider ────────────────────────────────────────────────
# Pilihan 1: SumoPod / custom OpenAI-compatible (PRIORITAS jika diset)
LLM_API_KEY=sk-your-key          # aktifkan path custom provider
LLM_BASE_URL=https://ai.sumopod.com/v1

# Pilihan 2: OpenRouter (primary jika LLM_API_KEY tidak diset; backup jika diset)
OPENROUTER_API_KEY=your_openrouter_key

# Pilihan 3: LM Studio lokal (fallback terakhir)
LM_STUDIO_BASE_URL=http://localhost:1234/v1

# ─── Web UI ──────────────────────────────────────────────────────
PORT=3000              # default 3000
HOST=127.0.0.1         # 0.0.0.0 untuk akses dari luar (HATI-HATI!)
WEB_PASSWORD=          # WAJIB diisi kalau HOST=0.0.0.0

# ─── Safety ──────────────────────────────────────────────────────
DRY_RUN=true                    # false untuk live trading
DAILY_LOSS_LIMIT_IDR=50000      # circuit breaker harian
BOT_SCHEDULER=false             # true = aktifkan scheduler di server.js

# ─── Opsional ────────────────────────────────────────────────────
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
DEBUG=                          # set ke "1" untuk stack trace
```

---

## 8. Scheduling & Data Flow

```
App start (server.js / index.js)
  │
  ├─ runStartupChecks()
  │    ├─ [config_effective] log: tp/sl source (ATR vs flat), tpLadder, dailyLoss source, equitySizing
  │    │    └─ [config_effective] lessons_overrides: key@date (hanya jika lessons pernah mutate config)
  │    ├─ Exchange check + balance
  │    ├─ Order intent reconciliation (PENDING/UNKNOWN → CONFIRMED/CANCELLED/MANUAL_REVIEW)
  │    ├─ Posisi aktif saat restart
  │    └─ Circuit breaker + StoplossGuard status
  ├─ initTelegramOptional()
  └─ createScheduler().start()
       │
       ├─ Health Check (60 min)
       │    └─ getBalance + recordEquityPeak(total_equity) + stats
       │
       ├─ Price Stream (5 sec)
       │    └─ getTickerAll → updatePositionPrice untuk semua posisi aktif
       │         └─ checkExitConditions deterministik
       │              └─ Kalau terpicu → placeSellOrder + log
       │
       ├─ Manager Cycle (2 min)
       │    ├─ Loop semua posisi aktif
       │    ├─ Cek exit deterministik (SL/TP/trailing/ROI/max hold)
       │    └─ Kalau ambigu → MANAGER agent dengan LLM
       │
       └─ Screener Cycle (15 min)
            ├─ Kalau posisi aktif < maxPositions:
            │    ├─ Cek market health & safety gates
            │    ├─ discoverPairs → top candidates
            │    └─ SCREENER agent decide
            └─ Sync price stream (un/subscribe sesuai posisi)
```

### Data flow saat buy:
```
1. SCREENER agent → place_buy_order
2. executor.js → safety gates
3. Write-ahead BUY intent → SQLite order_intents (status: PENDING)
4. exchange.placeBuyOrder → Indodax POST /tapi (trade)
5. Parse fill → entryPrice + amountCoin (from receive_coin)
6. Reconcile intent vs fill → update intent status (FILLED / MANUAL_REVIEW)
7. Fetch indicators → snapshot
8. state.addPosition() → state.json
9. lessons.recordSignalsAtEntry(signals)
10. WebSocket broadcast → dashboard
11. Telegram notify
```

### Data flow saat sell:
```
1. Trigger: deterministic exit OR MANAGER agent decision
2. (kalau market sell) slippage guard → switch ke limit cross-spread
3. Write-ahead SELL intent → SQLite order_intents (status: PENDING)
4. exchange.placeSellOrder → fillPrice (actual fill dari receive_idr)
5. Reconcile intent vs fill → update intent status (FILLED / MANUAL_REVIEW)
6. state.closePosition() → calcFeeAdjustedPnl → pnlIDR + pnlPercent
7. lessons.recordTradeOutcome() → SQLite + lessons.json
8. state.recordDailyLoss(pnlIDR)
9. Resolve signal weights (Darwinian)
10. evolveThresholds() jika trade ke-5/10/15/...
11. recordEquityPeak(total_equity_baru)
12. WebSocket broadcast + Telegram notify
```

---

## 9. Tech Stack

| Komponen | Teknologi |
|---|---|
| Runtime | Node.js ≥ 18 |
| Web framework | Express + ws (WebSocket) |
| Frontend | Vanilla JS + Tailwind CSS (CDN) + Chart.js |
| LLM Provider | OpenRouter API (primary) / LM Studio (local fallback) |
| Exchange | Indodax REST API (PRO tier fees) |
| Technical Analysis | `technicalindicators` npm package |
| Process Manager | PM2 (production) |
| Telegram | Custom long-poll wrapper |
| Scheduling | `node-cron` |
| Persistence | SQLite (`better-sqlite3`) | primary; JSON | state aktif & log |
| Logging | Winston structured logger |
| Atomic writes | Custom temp-file + rename |
| Backup | Custom rsync-style snapshot |

---

## 10. Security Considerations

1. **API Secret di `.env`** | chmod 600, JANGAN commit ke git (sudah di `.gitignore`)
2. **Indodax API permission** | hanya View + Trade, JANGAN Withdraw
3. **IP whitelist Indodax** | set di pengaturan API agar API key hanya jalan dari IP server
4. **Web auth** | `WEB_PASSWORD` WAJIB diisi kalau `HOST=0.0.0.0`. Pakai HTTPS via Nginx + Certbot.
5. **Akses jarak jauh aman** | pakai SSH tunnel (Termius) daripada buka port 3000 ke publik
6. **Rate limiting** | request ke Indodax pakai retry + exponential backoff + per-endpoint limiter
7. **Input validation** | semua parameter tool divalidasi (numeric, range, format) sebelum eksekusi
8. **Dry-run default** | `DRY_RUN=true` di `.env.example`, harus eksplisit di-set false untuk live
9. **Decision log sanitization** | trim teks panjang, strip newlines, prevent prompt injection
10. **Non-root** | jalankan PM2 sebagai user non-root, bukan sudo
11. **Fee-adjusted accounting** | semua P&L sudah dipotong biaya trading (mencegah salah baca profit)
12. **Atomic writes** | state.json & lessons.json pakai temp+rename agar crash tidak corrupt data
