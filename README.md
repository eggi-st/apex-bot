# APEX Bot — Autonomous AI Trading Bot for Indodax

Bot trading otomatis berbasis AI untuk exchange Indodax (IDR). Menggunakan LLM (SumoPod / OpenRouter / LM Studio lokal) untuk keputusan entry/exit, sistem pembelajaran adaptif dari histori trade, dan circuit breaker berlapis untuk perlindungan modal.

---

## Fitur Utama

- **AI Agent (Screener & Manager)** — LLM menjalankan agentic loop untuk screening kandidat entry dan monitoring exit posisi aktif
- **Multi-Provider LLM** — Pilih SumoPod, OpenRouter, atau LM Studio via `.env`; masing-masing punya fallback model jika model utama error
- **Market Health Scoring** — Skor 0–100 dari 4 komponen pasar; otomatis pause entry saat pasar buruk
- **Adaptive Learning** — Bobot 13 sinyal teknikal dievaluasi ulang setiap trade (Darwinian weighting)
- **Exit Management Real-time** — Trailing TP, breakeven, TP ladder N-tier, max hold duration via price stream
- **ATR Dynamic SL/TP** — SL/TP dihitung otomatis dari volatilitas pair (ATR 1H); pair volatile → SL lebih lebar, pair tenang → lebih ketat
- **Equity-Based Sizing** — Deploy modal proporsional terhadap equity & risiko: `equity × 1% / abs(SL)`; pair volatile otomatis dapat alokasi lebih kecil
- **Per-Category Exit** — Profil SL/TP/Ladder berbeda untuk large_cap, mid_cap, small_cap, memecoin
- **ATR Chaos Filter** — Kurangi deployment 50% saat volatilitas pair melonjak (panic market)
- **Max Portfolio Exposure** — Batasi total modal terbuka sekaligus (default 30% equity)
- **Circuit Breaker Berlapis** — Daily loss limit dinamis (% equity), equity curve drawdown, SL guard, market pause
- **TP Ladder (N-tier)** — Partial sell bertahap di beberapa level profit; aktif by default
- **Web Dashboard** — Real-time via WebSocket, auth password, mobile-friendly
- **Telegram** — Monitoring & kontrol penuh via command
- **CLI** — Trading manual, analytics, backtest, screener, config
- **Dry-Run Mode** — Simulasi tanpa order nyata ke exchange

---

## Dokumentasi

> Panduan lengkap tersedia di folder [`docs/`](docs/INDEX.md)

| Mulai dari... | Link |
|---|---|
| Install lokal pertama kali | [Getting Started](docs/01-getting-started/01-local-setup.md) |
| Deploy ke VPS | [Deployment Guide](docs/02-deployment/01-deployment.md) |
| Checklist go live | [Live Trading Checklist](docs/01-getting-started/02-live-trading-checklist.md) |
| Error / masalah | [Troubleshooting](docs/06-troubleshooting/01-troubleshooting.md) |
| Arsitektur sistem | [Architecture](docs/05-reference/01-architecture.md) |

---

## Cara Kerja

```
Setiap 15 menit (screener cycle):
  1. Ambil semua ticker Indodax (1 request)
  2. Filter pair berdasarkan volume, spread, cooldown, blacklist, jam WIB
  3. Scoring Darwinian (volume 25%, volatility 22%, momentum 22%, spread 16%, trend 15%)
  4. Rule engine (RSI, MA, BB, MACD, Volume) → skor /15
  5. LLM veto check + place_buy_order jika lolos

Setiap 2 menit (manager cycle):
  1. Cek semua posisi aktif
  2. Evaluasi SL / TP / trailing TP / breakeven / max hold
  3. LLM review → place_sell_order jika kondisi terpenuhi

Real-time (exit poller):
  Price stream per pair aktif → trigger exit conditions dengan confirmation window
```

---

## Market Health

Sistem scoring 4 komponen (masing-masing 0–25 poin):

| Komponen | Sumber Data | Logika |
|---|---|---|
| **Breadth** | Semua ticker Indodax | % pair IDR di upper half range 24 jam |
| **BTC/MA50** | Candle BTC/IDR | Posisi harga BTC vs MA50 |
| **Fear & Greed** | alternative.me API | Contrarian: Fear = bagus untuk beli |
| **Bot Win Rate** | 10 trade terakhir | Win rate aktual bot |

**Action berdasarkan score:**
- `>= 65` → **Normal** — entry seperti biasa
- `40–64` → **Cautious** — volume minimum dinaikkan 1.5x, AI diperingatkan
- `< 40` → **Pause** — semua entry baru ditahan, posisi existing tetap dimonitor

---

## Adaptive Learning

13 sinyal teknikal dilacak win rate-nya per trade:

`rsi_oversold`, `volume_above_ma`, `ma_bullish`, `bb_lower_touch`, `macd_bullish`, `fear_greed_low`, `orderbook_buy_pressure`, `tf4h_bullish`, `tf4h_oversold`, `tf4h_volume_spike`, `volume_strong_spike`, `rsi_rising`, `multi_tf_oversold`

Bobot masing-masing sinyal berkisar 0.3–2.5 dan diupdate otomatis berdasarkan outcome trade (GREAT/GOOD/NEUTRAL/POOR/BAD). Analisis dilakukan setiap 10 trade: jam no-entry WIB, RSI range profitability, dan perbandingan limit vs market order.

---

## Instalasi

### Prasyarat

- Node.js 18+
- Akun Indodax dengan API Key (permission: View + Trade, **jangan aktifkan Withdraw**)
- LLM Provider — pilih salah satu:
  - **SumoPod** — https://ai.sumopod.com (set `LLM_API_KEY` + `LLM_BASE_URL`)
  - **OpenRouter** — https://openrouter.ai (set `OPENROUTER_API_KEY`)
  - **LM Studio** — lokal, tidak butuh internet (set `LM_STUDIO_BASE_URL`)
- (Opsional) Telegram Bot Token

### Setup

```bash
# 1. Clone repository
git clone https://github.com/eggi-st/apex-bot.git
cd apex-bot

# 2. Install dependencies
npm install

# 3. Salin dan isi konfigurasi
cp .env.example .env

# 4. Setup wizard (panduan interaktif)
npm run setup

# 5. Jalankan dalam mode simulasi dulu
npm run web:bot:dry
```

---

## Konfigurasi

### `.env`

| Variable | Wajib | Keterangan |
|---|---|---|
| `INDODAX_API_KEY` | Ya | API key dari akun Indodax |
| `INDODAX_API_SECRET` | Ya | API secret dari akun Indodax |
| `LLM_API_KEY` | Tidak* | API key SumoPod / custom OpenAI-compatible (primary LLM) |
| `LLM_BASE_URL` | Tidak* | Base URL provider custom (contoh: `https://ai.sumopod.com/v1`) |
| `OPENROUTER_API_KEY` | Tidak* | API key OpenRouter — aktif jika `LLM_API_KEY` tidak diset |
| `TELEGRAM_BOT_TOKEN` | Tidak | Token bot Telegram (dari @BotFather) |
| `TELEGRAM_CHAT_ID` | Tidak | Chat ID untuk notifikasi |
| `DRY_RUN` | Tidak | `true` = simulasi, `false` = live (default: `true`) |
| `DAILY_LOSS_LIMIT_IDR` | Tidak | Fallback batas kerugian harian (IDR). Diabaikan jika `dailyLossLimitPct > 0` di config |
| `WEB_PASSWORD` | Tidak | Password dashboard web (wajib diisi sebelum live) |
| `HOST` | Tidak | Bind address (default: `127.0.0.1`) |
| `PORT` | Tidak | Port dashboard (default: `3000`) |
| `BOT_SCHEDULER` | Tidak | `true` = jalankan bot bersama web server |
| `LOG_LEVEL` | Tidak | Level log: `debug`/`info`/`warn`/`error` |

> \* Minimal salah satu LLM provider harus dikonfigurasi (`LLM_API_KEY`+`LLM_BASE_URL` atau `OPENROUTER_API_KEY`).

### `user-config.json` — Parameter Utama

#### Risk Management

| Key | Default | Keterangan |
|---|---|---|
| `maxPositions` | `3` | Jumlah posisi aktif maksimum |
| `maxDeploymentIDR` | `750000` | Modal maksimum per posisi (Rp 750rb untuk starter ~Rp2jt equity) |
| `minDeploymentIDR` | `50000` | Modal minimum per posisi |
| `minBalanceReserve` | `50000` | Saldo IDR minimum yang selalu dijaga |
| `equityBasedSizing` | `false` | Sizing otomatis: `equity × riskPerTradePct / abs(SL)` |
| `riskPerTradePct` | `0.01` | Risiko per trade sebagai % equity (1% = standar profesional) |
| `maxPortfolioExposurePct` | `0.75` | Maks total modal terbuka sekaligus (0.75 = 75% equity). 0 = disabled (tidak direkomendasikan) |
| `dailyLossLimitPct` | `0.05` | **Rekomendasi** — circuit breaker: stop jika loss >= X% equity hari ini. Otomatis skala dengan modal |
| `dailyLossLimitIDR` | `100000` | Fallback IDR saat pct = 0 atau equity belum tercatat |

#### Exit Conditions

| Key | Default | Keterangan |
|---|---|---|
| `stopLoss` | `-0.04` | Stop loss flat (-4%) — dipakai saat ATR Dynamic SL/TP nonaktif |
| `takeProfit` | `0.15` | Take profit flat (+15%) — safety net di atas TP Ladder |
| `trailingTpTrigger` | `0.08` | Trailing TP aktif setelah profit +8% |
| `trailingTpRetracement` | `0.025` | Close saat retrace -2.5% dari puncak |
| `breakevenTrigger` | `0.025` | Geser SL ke breakeven saat profit +2.5% |
| `maxHoldDurationHours` | `48` | Max durasi hold posisi (jam) |
| `exitStrategyMode` | `global` | `global` = satu profil semua pair; `per_category` = beda profil per kategori |

#### ATR Dynamic SL/TP

| Key | Default | Keterangan |
|---|---|---|
| `atrDynamicSlTp` | `true` | SL/TP dihitung dari ATR(14) 1H; otomatis menyesuaikan volatilitas pair |
| `atrSlMultiplier` | `1.5` | SL = 1.5× ATR di bawah entry |
| `atrTpMultiplier` | `5.0` | TP = 5× ATR di atas entry (RR ~3.3×) |
| `atrSlMin` | `-0.12` | Floor SL: tidak lebih dari -12% |
| `atrSlMax` | `-0.025` | Ceiling SL: minimal -2.5% (cover fee + spread) |
| `atrTpMin` | `0.12` | Floor TP: minimal 12% (harus > tier terakhir TP Ladder) |
| `atrTpMax` | `0.35` | Ceiling TP: tidak lebih dari 35% |
| `atrChaosMultiplier` | `2.5` | Deteksi chaos: ATR > 2.5× normal → kurangi deployment |
| `atrChaosDeployPct` | `0.5` | Kurangi deployment menjadi 50% saat chaos |

#### TP Ladder

| Key | Default | Keterangan |
|---|---|---|
| `tpLadder` | `[{roi:0.03,fraction:0.3},{roi:0.06,fraction:0.3},{roi:0.10,fraction:0.4}]` | Partial sell bertahap. `[]` = nonaktif |

#### Screening & Filter

| Key | Default | Keterangan |
|---|---|---|
| `minVolume24hIDR` | `500000000` | Min volume 24 jam (Rp 500 juta) |
| `minEntryScore` | `5` | Min rule engine score (0–15) untuk entry |
| `maxSpread` | `0.005` | Max bid-ask spread (0.5%) |
| `noEntryHoursWIB` | `[]` | Jam (0–23 WIB) tanpa entry baru |
| `whitelistPairs` | `[]` | Pair yang boleh di-trade (kosong = semua) |
| `blacklistPairs` | `[]` | Pair yang diblokir |
| `autoBlacklistMaxWinRate` | `0.25` | Auto-blacklist pair dengan WR < 25% |

#### Jadwal & Model

| Key | Default | Keterangan |
|---|---|---|
| `screenerIntervalMinutes` | `30` | Interval screener cycle |
| `managerIntervalMinutes` | `1` | Interval manager cycle |
| `sumopodModel` | `gpt-4o-mini` | Model dikirim ke SumoPod (aktif jika `LLM_API_KEY` diset) |
| `sumopodFallbackModel` | `''` | Fallback SumoPod jika `sumopodModel` error 404/5xx |
| `openrouterModel` | `openai/gpt-oss-120b:free` | Model dikirim ke OpenRouter |
| `fallbackModel` | `google/gemma-4-31b-it:free` | Fallback OpenRouter jika `openrouterModel` error 404/5xx |
| `limitOrderEntry` | `true` | Gunakan limit order saat entry (cegah slippage) |
| `activeProfile` | `balanced` | Profil aktif: `balanced`/`stabil`/`agresif`/`dryrun` |

#### Circuit Breaker

| Key | Default | Keterangan |
|---|---|---|
| `equityCurveDrawdownLimit` | `0.20` | Max drawdown dari equity peak (20%) |
| `stoplossGuardMaxHits` | `3` | Max SL dalam 1 jam sebelum entry diblokir sementara |
| `cooldownAfterSlMinutes` | `120` | Cooldown pair setelah kena SL |
| `cooldownAfterTpMinutes` | `15` | Cooldown pair setelah TP |

---

## Cara Menjalankan

### Mode Web + Bot (Rekomendasi)

```bash
# Live trading
npm run web:bot

# Simulasi
npm run web:bot:dry
```

Dashboard tersedia di `http://localhost:3000`

### Mode CLI

```bash
# Bot saja (tanpa dashboard)
npm start

# Dry-run
npm run dry-run
```

---

## CLI Commands

```bash
# Informasi
apex status              # Posisi aktif & portfolio
apex balance             # Saldo IDR & koin
apex stats               # Win rate, P&L, lessons
apex history [N]         # N keputusan terakhir (default: 10)
apex lessons [filter]    # Semua lessons AI
apex insights            # Analisis pola entry (jam WIB, RSI range, sinyal)

# Pasar
apex pairs [filter]      # Scan & ranking pair terbaik
apex ticker <pair>       # Harga & summary pair
apex chart <pair> [tf]   # Indikator teknikal (tf: 15m/1h/4h/1d)
apex squeeze [tf] [thr]  # BB Squeeze scan breakout
apex market              # Market Health score & pause history

# Trading
apex buy <pair> [idr]    # Beli manual (ada konfirmasi)
apex sell <pair>         # Jual posisi (ada konfirmasi)
apex screen [--verbose]  # Jalankan screener sekali
apex manage              # Jalankan manager sekali
apex ask "<pertanyaan>"  # Tanya AI agent bebas

# Konfigurasi
apex config              # Tampilkan semua setting
apex config <key> <val>  # Ubah setting

# Kategori pair
apex category list             # List semua kategori
apex category add <pair> <cat> # Tambah mapping manual
apex category remove <pair>    # Hapus mapping

# Equity curve
apex equity status       # Status proteksi equity
apex equity reset        # Reset equity peak

# Mode interaktif
apex run                 # REPL interaktif
```

---

## Telegram Commands

| Command | Keterangan |
|---|---|
| `/start`, `/help` | Daftar perintah |
| `/status` | Posisi aktif, statistik hari ini, pause info |
| `/balance` | Saldo IDR dan koin tersedia |
| `/stats` | Win rate, P&L total, jumlah lessons |
| `/history` | 10 trade terakhir |
| `/decisions` | Screener decisions terbaru + veto rate 14 hari |
| `/market` | Market Health score + breakdown komponen + pause history |
| `/circuit` | Status semua circuit breaker |
| `/cooldown` | Pair dalam cooldown + sisa waktu |
| `/config` | Config aktif + profil yang dipakai |
| `/log [N]` | N baris log terakhir (default: 20, max: 50) |
| `/pause` | Pause screener (entry baru ditahan) |
| `/resume` | Lanjutkan bot |
| `/screen` | Jalankan screener sekali |
| `/manage` | Jalankan manager sekali |
| `/squeeze` | Scan BB Squeeze breakout |
| `/stop <PAIR>` | Jual satu posisi (misal: `/stop BTC/IDR`) |
| `/stopall` | Jual semua posisi (emergency) |
| `/clearpending` | Resolve intent MANUAL_REVIEW yang tertahan (order reconciliation) |
| `/profile <nama>` | Ganti profil: `balanced`/`stabil`/`agresif`/`dryrun` |
| `/setcfg <key> <nilai>` | Ubah config runtime tanpa restart. Contoh: `/setcfg maxPortfolioExposurePct 0.6` |
| (teks bebas) | Kirim ke AI agent (GENERAL mode) |

---

## Circuit Breaker

Bot berhenti membuka posisi baru jika salah satu kondisi berikut terpenuhi:

| Circuit Breaker | Kondisi | Reset |
|---|---|---|
| **Daily Loss Limit** | Kerugian hari ini >= `dailyLossLimitPct` × equity (atau `dailyLossLimitIDR` jika pct=0) | Otomatis tengah malam |
| **Equity Curve** | Drawdown >= `equityCurveDrawdownLimit` dari peak | Manual (`apex equity reset`) |
| **SL Guard** | Kena SL >= `stoplossGuardMaxHits` dalam window jam | Otomatis setelah window berlalu |
| **Market Pause** | Market Health score < 40 | Otomatis saat score kembali >= 40 |
| **Bot Pause** | Manual via `/pause` atau dashboard | Manual via `/resume` |

---

## Jadwal Otomatis

| Job | Waktu | Keterangan |
|---|---|---|
| Screener | Setiap 15 menit | Cari pair entry terbaik |
| Manager | Setiap 2 menit | Monitor & exit posisi aktif |
| Health Check | Setiap 60 menit | Log saldo & statistik |
| Daily Report | 08:00 WIB | Laporan harian ke Telegram |
| Auto Backup | 00:00 WIB | Backup data (simpan 7 terakhir) |
| Category Discovery | 02:00 WIB | Auto-klasifikasi pair baru |
| Weekly Digest | Senin 08:00 WIB | Ringkasan kategori ke Telegram |
| BB Squeeze Scan | Setiap ~1 jam (4x screener) | Deteksi breakout opportunity |

---

## NPM Scripts

```bash
npm start              # Bot saja (CLI mode)
npm run dev            # Bot + auto-reload (development)
npm run dry-run        # Bot simulasi
npm run web            # Web dashboard saja
npm run web:dry        # Web + simulasi
npm run web:bot        # Web + bot scheduler (live)
npm run web:bot:dry    # Web + bot scheduler (simulasi)
npm run setup          # Setup wizard interaktif
npm run backtest       # Backtesting
npm run backup         # Backup manual
npm run fresh-start    # Reset data trading (preserve lessons & signal weights)
npm run migrate        # Migrasi database
npm run test           # Unit test
```

---

## Struktur File

```
apex-bot/
├── agent.js              # AI agent (screener, manager, general)
├── server.js             # Web server + WebSocket
├── index.js              # Entry point CLI mode
├── cli.js                # CLI commands
├── lessons.js            # Adaptive learning system
├── state.js              # State management (posisi, cooldown, lock)
├── bot/
│   └── scheduler.js      # Semua cron jobs & exit poller
├── tools/
│   ├── marketHealth.js   # Market Health scoring
│   ├── screening.js      # Pair screening & scoring
│   ├── executor.js       # Order execution (buy/sell)
│   ├── indicators.js     # RSI, MA, BB, MACD, Volume
│   └── ...               # Tool lainnya
├── interfaces/
│   └── telegram.js       # Telegram bot handler
├── routes/
│   └── api.js            # REST API endpoints
├── public/
│   ├── index.html        # Dashboard UI
│   ├── app.js            # Frontend logic
│   └── style.css         # Styling
├── utils/
│   ├── resolveExitConfig.js  # Merge per-category exit profile
│   └── ...
├── scripts/
│   ├── fresh-start.js    # Reset data trading (preserve lessons & weights)
│   └── backup.js         # Backup & restore
├── data/                 # Runtime data (state, lessons, db)
├── backups/              # Auto backup harian
├── logs/                 # Log files (rotasi otomatis, max 15 MB)
├── user-config.json      # Konfigurasi bot
└── .env                  # Environment variables (jangan di-commit)
```

---

## Kebutuhan VPS

| Resource | Minimum | Rekomendasi |
|---|---|---|
| CPU | 1 vCPU | 1 vCPU |
| RAM | 256 MB | 512 MB |
| Disk | 2 GB | 5 GB |
| Bandwidth | — | < 200 MB/bulan |

> Bottleneck utama bukan server, tapi biaya API OpenRouter (LLM calls ~23.000–46.000/bulan tergantung jumlah posisi aktif).

### Deployment VPS

Setelah clone, gunakan script yang sudah disediakan agar `.env` tidak world-readable:

```bash
# Setelah fresh clone — beri permission execute dulu (sekali saja)
chmod +x start.sh update.sh

# Start bot pertama kali
./start.sh

# Setiap kali ada update dari GitHub
./update.sh
```

> **Kenapa perlu `chmod 600 .env`?**
> `git clone` tidak menyimpan file permission. Di Linux, file baru default ke `644` (bisa dibaca semua user di server).
> `.env` berisi API key dan secret — wajib dibatasi hanya owner yang bisa baca.
> Kedua script di atas menjalankan `chmod 600 .env` otomatis setiap kali dipakai.

---

## Keamanan

- **Jangan commit `.env`** — berisi API key dan secret
- Set `WEB_PASSWORD` yang kuat sebelum live
- Gunakan `HOST=127.0.0.1` (default) agar dashboard tidak accessible dari jaringan luar
- API Indodax: aktifkan hanya permission **View + Trade** — jangan aktifkan Withdraw
- Jalankan `DRY_RUN=true` dulu minimal beberapa hari sebelum live trading
- Gunakan `./start.sh` dan `./update.sh` (bukan perintah manual) untuk memastikan `.env` selalu terlindungi

---

## Lisensi

Private — tidak untuk distribusi.
