# APEX Bot | Roadmap & Backlog

**Last updated:** 2026-05-22
**Current version:** 0.3.4

Dokumen ini melacak fitur/sprint yang sudah selesai dan yang masih pending.
Untuk arsitektur teknis aktual, lihat [ARCHITECTURE.md](ARCHITECTURE.md).

---

## ✅ Sudah Selesai (v0.3.4) — Config Audit, Recovery Semantics, Mutation Provenance

### Config Audit (5-phase Control Plane)
- **Validator drift fix** (`executor.js`): gate 12 sekarang mengecek `effectiveTpFloor` — `atrTpMin` saat ATR aktif, bukan `config.takeProfit` yang dormant saat `atrDynamicSlTp=true`
- **[config_effective] startup log** (`startup.js`): log semantic yang benar-benar aktif saat restart — tp/sl source (ATR vs flat), tpLadder state, dailyLoss source (pct vs flat), equitySizing
- **Comment rewrite** (`config.js`): tpLadder rule 4 (flat TP = fallback guarantee bukan independent trigger), atrDynamicSlTp section (config.takeProfit menjadi fallback-only saat aktif)
- **Dead function removed** (`config.js`): `reloadScreeningThresholds()` dihapus — confirmed zero consumers (alias getConfig() tanpa efek)

### Recovery Semantics — Gap A Fix
- **Partial TP false ORPHAN_SELL** (`startup.js`): `isLikelyPartial` heuristic — sell intent dengan `amount_coin < pos.amountCoin × 0.99` tidak salah trigger `ORPHAN_SELL`. Partial TP sell sekarang log canary `SELL_PARTIAL_FILL` dan lanjutkan tanpa pause bot

### Mutation Provenance (Lessons Observability)
- **`updateConfig(key, value, source)` param baru** (`config.js`): ketika `source='lessons'`, tulis `_mutations[key]={source, ts}` ke `user-config.json` berdampingan dengan nilai
- **`getConfig()` strip metadata** (`config.js`): `_mutations` di-delete dari merged object sebelum return — consumer tidak terpapar
- **`loadUserConfig` exported** (`config.js`): akses langsung ke provenance tanpa melalui getConfig()
- **`evolveThresholds` + `analyzeEntryPatterns`** (`lessons.js`): semua `updateConfig` calls sekarang pass `source='lessons'`
- **`generateAutoLesson` null guard** (`lessons.js`): skip lesson generation jika `trade.strategy` null/empty — mencegah noise "strategi undefined" di corpus LLM
- **Surface exposure**: `GET /api/config` mengembalikan field `mutations`; Telegram `/config` menampilkan "Lessons overrides" jika ada; `apex config` menampilkan section "Lessons Overrides" jika ada; `[config_effective]` startup log menampilkan `lessons_overrides: key@date`

---

## ✅ Sudah Selesai (v0.3.3) — LLM Dual-Provider, Web UI Config, & Bug Fixes

### LLM Dual-Provider Health Tracker
- Primary provider: SumoPod (OpenAI-compatible, `LLM_API_KEY` + `LLM_BASE_URL`) — diaktifkan jika kedua env var diset
- Backup provider: OpenRouter — otomatis dipakai bila primary down atau tidak dikonfigurasi
- Auto-swap setelah 3× kegagalan berturut (5xx/timeout); 429 rate limit tidak dihitung sebagai provider down
- Retry window 30 menit: setelah 30 menit, primary dicoba ulang sekali; jika berhasil, swap kembali ke primary
- Telegram alert saat primary down (pertama kali) dan saat kembali normal
- `getLLMStatus()` expose health state tanpa API key → `GET /api/llm-status`
- **Web UI**: section "LLM Provider Status" (read-only) — tampilkan primary type, base URL, status normal/down/retry countdown, dan backup status. API key tidak ditampilkan di UI.
- Wire `setAgentNotifier` ke CLI mode (`index.js`) — alert LLM down bekerja di semua mode (bukan hanya web+bot)

### Web UI Config — Field Baru
- **Exit Strategy Mode** — `exitStrategyMode` (global / per_category) + `strategyProfiles` editor visual (4 kartu: large_cap, mid_cap, small_cap, memecoin)
- **Seleksi Pair** — `maxDailyPriceDrop`
- **Jadwal Otomatis** — `notifyMarketHealthChange`, `enableFundingRate`
- **Modal & Risiko** — `maxPortfolioExposurePct`, `equityBasedSizing`, `riskPerTradePct`
- Spinner angka di semua input config di-hidden (`-webkit-appearance: none`)
- Judul sub-seksi lebih kontras dan mudah dibaca

### Notification
- MAX_HOLD Telegram alert kini dinamis: tampilkan durasi aktual posisi + batas per-kategori (bukan teks statis)

### Validasi API
- `POST /api/config` untuk `strategyProfiles`: validasi lengkap semua field — numeric (14 field), boolean (`atrDynamicSlTp`, `partialTpEnabled`), array (`tpLadder`, `roiTable`)

---

## ✅ Sudah Selesai (v0.3.2) — Screener Audit & Order Integrity

### Order Reconciliation
- Write-ahead intent log untuk BUY dan SELL order: intent tersimpan ke SQLite sebelum API call ke exchange
- Reconciliation matching saat order selesai: intent vs actual fill, detect partial fill
- `MANUAL_REVIEW` status untuk intent yang gagal match → bot auto-pause sampai resolved
- `/clearpending` Telegram command untuk resolve MANUAL_REVIEW intents secara manual
- `POST /api/intents/clear-pending` REST endpoint (sama dengan Telegram command)

### Execution Accuracy
- `partialClosePosition` pakai actual fill dari exchange (`receive_idr`), bukan fraction dari intent — fix P&L realized yang sebelumnya ~2× terlalu besar
- Alert Telegram saat under-fill >5% di partial sell

### Crash Resilience
- `uncaughtException` + `unhandledRejection` kirim Telegram alert sebelum exit — bot crash tidak lagi silent

### Screener Instrumentation
- `screener_decisions` tabel SQLite: capture LLM veto/approve/error per screener cycle
  - Fields: `cycle_id`, `candidate_pair`, `candidate_score`, `verdict`, `llm_call_count`, `all_candidates`, `prompt_hash`, `template_version`
- Prompt versioning dual-track:
  - `promptHash` — SHA256 8-char dari full rendered system prompt (termasuk dynamic context)
  - `PROMPT_VERSION` / `templateVersion` — semantic string (mulai `1.0.0`) untuk grep git history perubahan template
- `GET /api/screener-decisions` endpoint — query 15 keputusan terbaru + stats veto rate 14 hari
- Dashboard card **Screener Decisions** — tabel 15 baris terbaru + summary veto rate, muncul otomatis di halaman utama
- `/decisions` Telegram command — 8 keputusan screener terbaru + veto rate 14 hari langsung dari Telegram
- `/circuit` kini tampilkan jumlah intent `MANUAL_REVIEW` yang menunggu (jika ada) + hint `/clearpending`

### Learning System Fixes
- Fractional Kelly dampener tiered untuk position sizing berbasis sample size:
  - n<30: ×0.10 | n 30–99: ×0.25 | n 100–299: ×0.40 | n≥300: ×0.50
  - Mencegah `PENUH` (max deployment) dari win rate 2–3 trade yang belum bisa dibedakan dari luck
- Signal weight per-sinyal minimum dinaikkan dari n≥3 ke n≥10 (align dengan global guard)
- `noEntryHoursWIB` pakai rolling 90-hari (bukan all-time): jam yang pernah di-block tidak akan terkunci permanen karena WR tidak bisa update

### Diagnostic Scripts
- `scripts/check_decisions.js` — query screener_decisions, order_intents, dan trades untuk status check cepat
- `scripts/check_soak.js` — summary status soak: intent 48h, trades tertutup, posisi aktif

---

## ✅ Sudah Selesai (v0.3.1) — Survivability Audit

### Execution Integrity
- Deterministic lock release: semua buy/sell/partial_sell pakai try-finally — unlock terjadi meski side effects throw
- Lock lifecycle observability: `_pairExecutionLocks` upgrade Set → Map dengan metadata (`lockedAt`, `executionId`, `type`, `triggerSource`)
- Lock watchdog (setiap 30s): escalation WARN (>10s) / HIGH_WARN (>30s) / STUCK (>120s) + Telegram alert dengan cooldown 10 menit per pair

### State Integrity
- `FatalStateError` class dengan forensic context (pair, amountCoin, soldCoin, fraction, executionId, tpLevel, entryTime)
- Pre + post invariant guard di `partialClosePosition`: throw jika amountCoin ≤ 0 atau hasil negatif
- Telegram alert otomatis saat `FatalStateError` terdeteksi

### Capital Protection
- `maxPortfolioExposurePct` default `0 → 0.75` — exposure guard aktif by default
- Startup warning jika guard disabled (konfigurasi berbahaya terdeteksi saat boot)

### Market Data Observability
- `candleAgeMs` + `lastCandleTime` di `getIndicators()` return
- CANDLE_STALE warning di executor jika candle > 120 menit
- `candle_age_1h_min` disimpan ke `indicatorSnapshot` per-trade untuk analisis distribusi
- Candle age row di Web UI indicator panel (FRESH/AGING/STALE)

### Verification Integrity
- Test suite: 28/28 deterministik (sebelumnya 4 fail non-deterministik)
- `APEX_DB_PATH` env var untuk isolasi SQLite test dari production
- Snapshot & restore `decisions.json`, `lessons.json`, `state.json` setelah test — test data tidak bocor ke dashboard
- `POST /api/decisions/clear-cache` endpoint — invalidate in-memory cache tanpa restart

### UI/API/Telegram Gaps (disambungkan)
- `GET /api/locks` — query active execution locks real-time
- `maxPortfolioExposurePct` ditambah ke `SETCFG_SAFE_KEYS` — bisa diubah via `/setcfg`
- `POST /api/decisions/clear-cache` — clear decision log cache via HTTP

---

## ✅ Sudah Selesai (v0.3.0)

### Sprint 1 | Per-category exit strategy
- Strategy profiles per kategori (large_cap, mid_cap, small_cap, memecoin)
- Mode `'global'` vs `'per_category'` dengan `resolveExitConfig()`
- Validator harmonisasi per profile (BE < tier1 < tier_last < trailing < TP_flat)
- TP Ladder default 3-tier aktif

### Sprint 1.5 | Categorization system
- 3-layer manual mapping (data/pair-categories.json di-track git)
- Auto-classified file (background job daily 02:00 WIB)
- Live multi-signal classifier (mcap + ATR + name pattern) dengan confidence scoring
- Background discovery job + weekly Telegram digest Senin 08:00 WIB
- Telegram notif auto saat pair baru terdeteksi
- CLI `apex category` lengkap (list/add/remove/auto/discover/unmapped/digest)
- Manual mapping populated 87 pairs Indodax populer

### Sprint 2a | Signal granularity (tracking only)
- `rsiSlope3` numeric value di indicators output
- 3 signal baru di-track Darwinian:
  - `volume_strong_spike` (volume_ratio >= 2.0)
  - `rsi_rising` (rsiSlope3 > 0)
  - `multi_tf_oversold` (composite 1H + 4H)
- Total tracked signals: 10 boolean + 3 derived = 13
- Format weights di prompt: `'normal'` atau `'compact'` (hemat 60% token)
- AI prompt include numeric values (volume `2.50x`, RSI `slope3 +4.2`)

### Market Health & Pause Tracking
- Score 0-100 dari 4 komponen (breadth, BTC trend, F&G, bot WR)
- Recovery hints (berapa point lagi sampai unpause + komponen prioritas)
- Pause session tracking (current + max 30 history)
- Telegram auto-notif pause start/end (default ON, cooldown 2 jam)
- CLI `apex market` lengkap dengan history

### UI/UX Improvements
- Closed positions 4-column responsive grid (mobile/tablet/desktop)
- 3-row card layout (kategori + outcome + exit reason badges)
- Pagination Riwayat Tertutup (20/batch) & Keputusan Terbaru (5+10/batch)
- Calendar PnL detail modal dengan Win Rate, Avg %, Best/Worst, Avg Hold
- Day stats di /status Telegram (pindah dari spam SELL/Startup)
- BREAKEVEN_STOP dibedakan dari STOP_LOSS (emoji + label + warna)
- Banner title dinamis (Web UI / Web + Bot)
- ASCII fallback symbols di Windows CMD legacy

### Reliability & Bug Fixes
- Equity Curve Protection auto-bypass di dry-run
- CoinGecko funding rate disabled (Kominfo block)
- Double-screener startup fix (min 60s gap antar screener cycle)
- Pesan akurat saat MH PAUSE (bukan "tidak ada kandidat" generic)
- Em dash dihapus dari seluruh codebase (0 tersisa di tracked files)
- `apex equity` command (status + reset)

### Tooling
- 3 file `.bat` Windows launcher (start, start-dry, start-live) dengan safety guard
- CLI shortcuts banner expanded (18 commands)
- Telegram /help diperbarui (informasi + kontrol groups)
- Telegram /market command (pause history + recovery hints)

---

## ⏸️ Pending | Sprint 2b: Darwinian Numeric Bucketing

**Status:** Defer sampai dataset cukup (>500 trade)
**Risk:** Medium (mengubah cara bot menilai signal)
**Effort estimate:** 1-2 hari

### Yang akan dikerjakan
- Refactor `recalculateWeightsInData()` untuk handle numeric bucketing
  - `volume_ratio_low` (1-2x), `volume_ratio_med` (2-5x), `volume_ratio_high` (>5x)
  - `rsi_slope_negative`, `rsi_slope_flat`, `rsi_slope_positive`, `rsi_slope_strong`
  - Tiap bucket dapat weight sendiri
- Alternative: continuous correlation regression (numeric signal value vs win/loss)
- Re-train weight dari historical data
- Update prompt format supaya AI lihat weight per bucket

### Alasan defer
- Dataset 37 trade terlalu kecil untuk validasi statistik bucket weight
- Sprint 2a tracking infrastructure sudah siap (data terkumpul)
- Risiko behavior change tanpa baseline yang stabil
- Tunggu konvergence Sprint 1 dulu (2-3 minggu observasi)

### Pre-requisite
- 500+ trade tertutup
- Win rate Sprint 1 sudah stabilize
- Signal weight baseline sudah konvergence

---

## ⏸️ Pending | Pattern Memory / Similarity Search (Level 1)

**Status:** Discussed extensively, conceptually approved as "memory recall"
**Risk:** Low (informational, tidak override decision)
**Effort estimate:** 2-3 hari

### Yang akan dikerjakan
- Snapshot fitur 15-20 numeric values saat entry (RSI 1H/4H, slope, volume ratio,
  BB position, ATR%, FG, orderbook imbalance, distance from MA20, dll)
- Simpan ke `data/trade-context.db` per trade dengan position_id
- K-Nearest Neighbor lookup (euclidean distance, normalized features)
- Saat ada calon entry baru | cari 10 trade paling mirip historisnya
- Inject ke prompt AI sebagai "memory recall":
  ```
  Historical Analog: 10 trade dengan profile mirip,
  hasilnya 7W/3L, avg +4.2%, avg hold 2.1j,
  max drawdown selama hold -1.8%
  ```

### Alasan defer
- Dataset 37 trade terlalu kecil untuk meaningful similarity
- Curse of dimensionality dengan 15-20 fitur dan 37 sample
- User sendiri mengakui "berguna untuk refleksi, bukan oracle"

### Pre-requisite
- 200+ trade dengan indicatorSnapshot yang lengkap
- Journey data sudah di-record (maxAdverseExcursion, dll)
- Regime tagger sudah jalan (untuk filter by regime serupa)

### Important caveat (dari diskusi)
- BUKAN predictor | hanya memory aid
- Tampilkan **n + recency** di prompt: "n=12, 30 hari terakhir"
- Decay weight by recency (30 hari weight 1.0, 60 hari 0.5)
- Mulai dengan 5-7 fitur diskriminatif, bukan 20 (curse of dim)
- AI treat sebagai **one input among many**, bukan dominant signal

---

## ⏸️ Pending | Regime Tagger

**Status:** Discussed but not implemented (foundational untuk Sprint 3)
**Risk:** Low (passive logging)
**Effort estimate:** 1 hari

### Yang akan dikerjakan
- Daily job catat regime indicators:
  - BTC dominance (BTC.D) trend 7D
  - Total marketcap trend 7D
  - F&G level + 7D delta
  - VIX-crypto equivalent (ATR BTC 7D vs 30D average)
- Tag setiap trade existing dengan regime label saat entry
  - `bull_strong`, `bull_weak`, `sideways`, `bear_weak`, `bear_strong`
- Persist ke `data/regime-tags.json` + tambahkan field di trade record
- Saat similarity search/replay (Sprint 3) | filter trade dengan regime yang sama

### Alasan defer
- Tidak urgent karena similarity search & replay belum jalan
- Manual regime estimate cukup untuk sekarang (BTC trend + F&G)

### Pre-requisite
- Sprint 2b ready (signal weighting dengan numeric)
- Plan untuk implement Sprint 3 atau similarity search

---

## ⏸️ Pending | Journey Data Tracking

**Status:** Discussed, important untuk SL/TP calibration
**Risk:** Low (read-only telemetry)
**Effort estimate:** 1 hari

### Yang akan dikerjakan
Track **journey** posisi dari entry sampai exit, bukan cuma final outcome.
Tambah field di trade record:
- `maxAdverseExcursion`     | drawdown terdalam selama hold (% & ms)
- `maxFavorableExcursion`   | profit tertinggi selama hold (% & ms)
- `timeToFirstMove`         | menit sampai pnl pertama kali >= 1%
- `timeToBreakeven`         | menit sampai pnl pertama tembus 0%
- `priceVolatilityDuringHold` | std dev harga selama hold (relatif entry)
- `numberOfRetracements`    | berapa kali pnl drop > 1% lalu pulih

### Mengapa penting
- SL/TP calibration | kalau trade serupa max drawdown -1.8%, SL -4% terlalu lebar
- Identify "wash trade pattern" | high volatility journey, final ~0%
- Distinguish "smooth winner" vs "rollercoaster winner"

### Use cases
- Adaptive SL: hitung optimal SL per kategori dari historical max adverse excursion
- Trailing TP tuning: kalau MFE biasanya 3% sebelum drop, set trailing trigger di 2%
- Per-pair journey profile (Sprint 2b extension)

### Pre-requisite
- Position price stream stable (sudah ada)
- Per-cycle update tracking di MANAGER cycle

---

## ⏸️ Pending | Behavioral Validation Daily Job

**Status:** Helper sudah ada di `utils/category.js`, scheduler belum
**Risk:** Sangat rendah (notification only)
**Effort estimate:** 30 menit

### Yang sudah ada
```js
// utils/category.js
validateCategoryBehavior(pair, atrPercent) {
  // Return warning string kalau ATR pair tidak match expected range kategori
  // e.g., "BTC tagged large_cap tapi ATR 8% (expected <= 4%)"
}
```

### Yang missing
- Daily scheduler job (mis. setiap 06:00 WIB) yang:
  1. Loop semua pair yang pernah trade dalam 30 hari
  2. Hitung ATR 7D rata-rata per pair
  3. Panggil `validateCategoryBehavior()`
  4. Kalau ada warning, kumpulkan dalam batch
  5. Kirim Telegram sekali ringkasan
- Atau include di weekly digest yang sudah ada

### Manfaat
- Surface pair yang behaviour-nya shift (memecoin mature, atau large_cap volatile)
- Trigger user re-categorize manual
- Long-term hygiene mapping

---

## ⏸️ Pending | Sprint 3: Replay Engine + Recency Weighting

**Status:** Defer (kompleks, payoff long-term)
**Risk:** Medium-High (overfit risk dengan dataset kecil)
**Effort estimate:** 2-3 hari

### Yang akan dikerjakan
- Recency weighting di signal calculation
  - Trade 0-7 hari: weight 1.0
  - Trade 8-30 hari: weight 0.7
  - Trade 31-60 hari: weight 0.4
  - Trade 61-90 hari: weight 0.2
  - Trade > 90 hari: drop
- Replay engine batch process candle historis 60-90 hari
  - Tanpa real trade execution
  - Augment signal weight dataset
- Regime shift detector
  - BTC weekly move > 15% atau F&G shift > 40 point dalam 1 minggu
  - Auto-flush stale weights, rebuild dari window pendek (14 hari)
- Train/validation split window
  - Training: data > 60 hari lalu
  - Validation: data 30 hari terakhir
  - Reject weight update kalau validation drop

### Alasan defer
- Dataset terlalu kecil untuk replay meaningful
- Overfitting risk tinggi (replay window bisa overlap dengan training data)
- Behavior change dengan dampak signifikan, butuh A/B test serius

### Pre-requisite
- Sprint 2b sudah jalan dan stable
- 500+ trade real (selain replay)
- Regime tagger sudah ada (untuk segmentasi)

---

## ⏸️ Pending | ATR Dynamic SL/TP

**Status:** Infrastructure sudah ada di `config.js`, default OFF
**Risk:** Rendah (sudah tested di backtest)
**Effort untuk aktifkan:** 1 menit (flip config)

### Yang sudah ada
```js
atrDynamicSlTp: false,           // tinggal true
atrSlMultiplier: 2.5,            // SL = 2.5 x ATR
atrTpMultiplier: 3.5,            // TP = 3.5 x ATR
atrSlMin: -0.15,                 // floor SL -15%
atrSlMax: -0.03,                 // ceiling SL -3%
atrTpMin:  0.03,                 // floor TP +3%
atrTpMax:  0.25,                 // ceiling TP +25%
```

### Cara aktivasi
Edit `user-config.json`: `"atrDynamicSlTp": true`

### Trade-off
- Pro: SL/TP per-pair adaptive ke volatility actual (volatile pair dapat ruang lebih)
- Pro: Berguna untuk pair yang belum di-mapping kategori
- Con: Mungkin tidak perlu kalau per-category strategy sudah cukup baik
- Con: Tambah 1 dimensi yang harus di-tune (multiplier)

### Saran
Coba per-category mode dulu 3-4 minggu. Kalau ada pair specific yang
behavior-nya beda jauh dari kategorinya (misal SOL vs BTC walau keduanya
large_cap), baru aktifkan ATR dynamic sebagai layer tambahan.

---

## ⏸️ Pending | Auto-tune Harian

**Status:** Defer (premature dengan dataset kecil)
**Risk:** Tinggi (auto-adjust tanpa baseline = noise-driven)
**Effort estimate:** 1 hari

### Yang akan dikerjakan
- Daily scheduled job analisa performa kemarin
- Auto-adjust threshold dengan guardrails:
  - `minVolume24hIDR` adjust +/- 15% sesuai win rate (sudah ada)
  - `minEntryScore` adjust +/- 1 point sesuai LLM veto rate
  - Maks +/- 20% dari baseline default
- Detect regime shift sebelum adjust:
  - BTC daily change > +/- 5% = freeze adjustment
  - ATR BTC 7D > 2x ATR 30D average = volatile, freeze
- Reversible kalau performance turun:
  - Track win rate 3 hari sebelum & sesudah adjustment
  - Auto-rollback kalau turn > 10% (relative)
- Cooldown 7 hari antar adjustment per parameter
- Log decision ke Telegram (transparency)

### Pre-requisite
- 500+ trade tertutup dengan baseline win rate yang konsisten
- Regime detector reliable
- Sprint 2b weighting stable

---

## 💡 Backlog (nice-to-have)

### Web UI Enhancements
- Per-category win rate chart over time (line chart)
- Closed positions filter UI (by kategori, exit reason, date range)
- Calendar PnL detail dengan kategori breakdown per hari
- Position card click expand (detail signals saat entry)
- Backtest UI segmentasi hasil per kategori
- Click pause history row di Market Health untuk detail komponen saat pause itu

### CLI Enhancements
- `apex insights` segmentasi per kategori (top performer per bucket)
- `apex market --json` untuk pipe ke tool lain (jq, etc)
- `apex history --filter pair=PEPE` atau `--filter outcome=BAD`
- `apex backtest --quick` (run 30 hari default tanpa interactive)

### Telegram Enhancements
- `/insights` command (analisa pola entry)
- Weekly performance digest per kategori (Minggu malam)
- `/category PAIR` quick lookup
- Inline keyboard untuk pause/resume bot

### Operational
- Token usage tracking & cost monitor (kalau pindah paid model)
- Persistent `_lastNotifAt` ke file (cooldown survive restart)
- PM2 ecosystem yang include log rotation
- Auto-backup cloud (S3/Google Drive integration)
- Health check endpoint untuk monitoring uptime (Uptime Robot, dll)
- Telegram alert kalau bot stuck > 2 jam tanpa cycle

### AI Enhancements
- Context-aware system prompt (BULL/BEAR/SIDEWAYS regime specific instructions)
- Multi-model ensemble (claim primary + Mistral secondary, pick consensus)
- Reasoning trace logging (apa yang LLM pertimbangkan, untuk debug)
- Few-shot examples di prompt dari historical good trades

---

## 🚫 Tidak Akan Dikerjakan (decided against)

### CoinGecko categorization full-auto
- Reason: Unreliable dari Indonesia (user laporan timeout berulang)
- Alternative: Manual mapping primary (sustainable di volume Anda)

### Human-in-the-loop Telegram approval
- Reason: User explicit reject ("memakai perasaan padahal data sudah jelas")
- Alternative: Improve rule engine + numeric signals untuk distinguish real vs fake signal

### Sub-rupiah price predictions
- Reason: Out of scope, bot fokus eksekusi bukan forecasting
- Alternative: TA indikator existing sudah cukup

### Aggressive auto-tune setiap cycle
- Reason: Noise-driven adjustment risk di dataset kecil
- Alternative: Daily review dengan guardrails (kalau jadi nanti)

### Multi-exchange support
- Reason: Indodax fokus, complexity exchange-specific tinggi
- Alternative: Tetap single-exchange, optimize untuk Indodax

---

## 📊 Action items berdasarkan trigger

Sprint baru di-aktifkan saat trigger berikut tercapai:

| Trigger | Action |
|---|---|
| **Sekarang juga (~30 menit)** | Behavioral Validation Daily Job |
| 100+ trade dengan journey field | Aktifkan Journey Data Tracking |
| 200+ trade tertutup | Pattern Memory / Similarity Search (Level 1) |
| Plan akan implement Sprint 3 | Regime Tagger (foundational) |
| 500+ trade tertutup | Mulai Sprint 2b (Darwinian numeric) |
| 1000+ trade tertutup | Mulai Sprint 3 (replay + recency) |
| Win rate stagnan 45-50% selama 2 bulan | Aktifkan ATR Dynamic |
| Loss size > expected konsisten | Pertimbangkan ATR Dynamic |
| AI sering ambil entry "obvious bad" manual | Boost signal granularity (Sprint 2b) |
| Performa beda jauh antar kategori | Tune per-kategori profile lebih agresif |
| Pasar regime shift jelas | Aktifkan regime tagger + auto-flush |

---

## 📝 Maintenance Reminders

### Mingguan
- Cek Telegram weekly digest (pair baru auto-classified, low-confidence)
- Quick scan win rate per kategori via `apex stats`
- Cek `data/unmapped-pairs.json` kalau ada pair baru muncul

### Bulanan
- Review `data/pair-categories.json` (re-categorize kalau ada token mature)
- Backup database (`npm run backup`)
- Cek log size, archive kalau perlu

### Kuartalan
- Full audit per-category performance
- Re-evaluate threshold default (kalau market shift signifikan)
- Update `data/pair-categories.json` untuk pair baru listing
- Cek apakah trigger Sprint 2b sudah tercapai

---

## 🎯 Goal jangka panjang

**6 bulan ke depan:**
- Bot konsisten win rate >40%
- Dataset >300 trade untuk validasi statistik
- Sprint 2b ready to deploy

**1 tahun ke depan:**
- Dataset >1000 trade
- Per-category baseline stable
- Sprint 3 replay engine deployed
- Optional: scale ke multi-account (2 instance, 2 API key set)

**Indikator sukses:**
- Konsistensi win rate per-kategori (tidak boom-bust)
- Drawdown maksimum < 20% dari peak (equity protection bekerja)
- Bot tidak butuh intervensi manual selama 30 hari (auto-tune + categorization handle drift)

---

<sub>Update file ini saat selesai feature atau saat trigger Sprint baru tercapai.</sub>
