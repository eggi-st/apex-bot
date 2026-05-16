# APEX | Autonomous CEX Trading Bot

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A518-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20Linux%20%7C%20macOS-blue)](#)
[![License](https://img.shields.io/badge/License-MIT-yellow.svg)](#lisensi)

Bot trading otomatis untuk **Indodax** dengan AI-assisted decision-making (LLM via OpenRouter) dan adaptive learning loop. Dilengkapi dashboard web real-time, integrasi Telegram, backtest engine, dan visual config editor.

> ⚠️ **Trading mengandung risiko kehilangan modal.** Selalu mulai dengan `DRY_RUN=true` dan pahami cara kerja bot sebelum menggunakan uang nyata.

---

## Daftar Isi

- [Fitur Utama](#fitur-utama)
- [Prasyarat](#prasyarat)
- [Setup Awal](#setup-awal-5-menit)
- [Menjalankan Bot](#menjalankan-bot)
- [CLI Commands](#cli-commands)
- [Konfigurasi](#konfigurasi)
- [Trading Profiles](#trading-profiles)
- [Fitur Keamanan](#fitur-keamanan)
- [Update & Backup](#update--backup)
- [Struktur Data](#struktur-data)
- [Cara Kerja](#cara-kerja-ringkas)
- [Troubleshooting](#troubleshooting)
- [Dokumentasi Lainnya](#dokumentasi-lainnya)
- [Lisensi](#lisensi)

---

## Fitur Utama

### 🧠 AI & Learning
- **AI Agent Loop** | LLM (Claude/GPT via OpenRouter) sebagai "otak" entry/exit decisions dengan loop ReAct (Reasoning + Acting)
- **3 Agent Role** | SCREENER (cari peluang), MANAGER (jaga posisi), GENERAL (perintah manual)
- **Darwinian Signal Weighting** | Bot belajar dari histori trade, sinyal yang historis profit diberi bobot lebih tinggi (13 signals dilacak)
- **Granular Signals** | Boolean + numeric (RSI slope, volume ratio) + composite (multi-TF aligned)
- **Adaptive Auto-Tuning** | `minVolume24hIDR` dan `noEntryHoursWIB` auto-adjust berdasarkan win rate
- **AI Context Aware** | AI tahu kategori pair + exit profile yang akan dipakai bot saat keputusan entry

### 📊 Indikator & Strategi
- **Indikator Teknikal** | RSI (+slope), MA20/50, Bollinger Bands, MACD, ATR, Volume MA, VWAP, ADX (1H + 4H multi-timeframe)
- **Fear & Greed Index** | Sentimen pasar dari alternative.me (CoinGecko)
- **ATR Dynamic SL/TP** | Stop loss & take profit otomatis menyesuaikan volatilitas pair
- **TP Ladder (N-tier Scale Out)** | Jual bertahap di multiple ROI threshold dengan validator harmonisasi
- **Per-Category Exit Strategy** | SL/TP/Ladder/MaxHold berbeda per kategori token (large_cap / mid_cap / small_cap / memecoin)
- **3-Layer Pair Categorization** | Manual mapping → Auto multi-signal (mcap+ATR+name pattern) → Fallback aman
- **Market Health Score** | Bot tahan entry saat pasar buruk (breadth, BTC trend, F&G, bot WR) dengan tracking durasi pause
- **ROI Table** | Trigger take profit berdasarkan kombinasi durasi hold + ROI
- **Correlation Groups** | Cegah double-bet di pair yang bergerak searah (BTC/ETH/SOL)
- **Trailing TP & Breakeven** | Manajemen exit otomatis setelah profit tertentu, BREAKEVEN_STOP dibedakan dari STOP_LOSS
- **Grid Trading** | Jaring order otomatis untuk pasar sideways

### 🛡️ Risk Management
- **Stop Loss / Take Profit / Max Hold** | Multiple exit conditions otomatis
- **Circuit Breaker Harian** | Bot stop entry baru kalau loss harian lewat batas
- **Stoploss Guard** | Pause entry kalau ≥3 SL hit dalam 1 jam (pasar volatile)
- **Equity Curve Protection** | Block entry baru kalau total equity drawdown melewati threshold (auto-bypass di dry-run)
- **Fee-Adjusted P&L** | Semua perhitungan P&L sudah dipotong biaya trading (round-trip 0.63% market / 0.43% limit)
- **Pause Duration Tracking** | Tracking otomatis berapa lama bot pause + history 30 session terakhir

### 🖥️ Interface
- **Web Dashboard** | UI di `localhost:3000` dengan real-time WebSocket
- **Visual Config Editor** | Edit Whitelist/Blacklist, Hours, TP Ladder, ROI Table, Strategy Profiles, Correlation Groups tanpa edit JSON manual
- **Trading Profiles** | Preset siap pakai (Default / Konservatif / Dry Run / Agresif) — switch mode tanpa restart, berlaku dalam 5 detik. Profile Dry Run terkunci otomatis saat live trading.
- **Closed Positions Grid 4-col Responsive** | Card layout dengan kategori + outcome + exit reason badges
- **Pagination** | "Tampilkan X lagi" untuk Riwayat Tertutup & Keputusan Terbaru, scalable ke ribuan trade
- **Mobile Responsive** | Dashboard penuh fungsi di HP via SSH tunnel (Termius) atau public access
- **PnL Calendar** | Heatmap kalender bulanan menampilkan P&L harian + detail modal per tanggal (Win Rate, Avg %, Best/Worst, Avg Hold)
- **Lessons & Backtest UI** | Browse pelajaran auto-generated, jalankan backtest dari browser
- **Telegram Bot** | Notifikasi entry/exit + Market Health alert + /market /status /history kontrol via chat
- **DRY-RUN Mode** | Simulasi penuh tanpa order nyata, Equity Curve auto-bypass

---

## Prasyarat

- **Node.js** ≥ 18 (`node --version`)
- **Akun Indodax** dengan API Key aktif (permission: View + Trade, **JANGAN Withdraw**)
- **OpenRouter API Key** | gratis tersedia di [openrouter.ai](https://openrouter.ai)
- (Opsional) **Telegram Bot Token** untuk notifikasi

---

## Setup Awal (5 Menit)

### 1. Install dependencies

```bash
git clone https://github.com/eggi-st/apex-bot.git
cd apex-bot
npm install
```

### 2. Jalankan wizard setup

```bash
npm run setup
```

Wizard akan menanyakan:
- Indodax API Key & Secret
- OpenRouter API Key (atau LM Studio URL)
- Telegram Bot Token & Chat ID (opsional)
- Password web dashboard (sangat direkomendasikan)
- Batas kerugian harian (circuit breaker)

File `.env` akan dibuat otomatis.

### 3. Cara dapat API Key Indodax

1. Login ke [indodax.com](https://indodax.com)
2. Pergi ke **Profile → API Management**
3. Klik **Create New API Key**
4. Centang permission **sesuai fase pemakaian**:

   | Fase | Get Info | Trade | Withdraw |
   |---|---|---|---|
   | **Testing (DRY-RUN)** | ✅ | ❌ | ❌ |
   | **LIVE trading** | ✅ | ✅ | ❌ **JANGAN PERNAH** |

   > 💡 Saat dry-run, pakai API key **View-only** dulu (Trade tidak dicentang). Ini "double safety": kalau bug membuat `DRY_RUN=false` aktif tanpa sengaja, exchange tetap REJECT order karena permission tidak ada. Setelah dry-run aman selama 24-72 jam, **buat API key baru** dengan Trade aktif untuk go-live, lalu revoke yang lama.

5. Salin API Key dan Secret ke wizard setup

### 4. Cara dapat OpenRouter API Key

1. Daftar di [openrouter.ai](https://openrouter.ai)
2. Pergi ke **Keys → Create Key**
3. Model default: `anthropic/claude-haiku-4-5-20251001` (berbayar, ~$0.001/request)
4. Alternatif gratis: `mistralai/mistral-7b-instruct:free` (set di `user-config.json`)

### 5. Cara dapat Telegram Bot Token

1. Chat [@BotFather](https://t.me/BotFather) di Telegram
2. Kirim `/newbot`, ikuti instruksi
3. Salin token yang diberikan
4. Untuk Chat ID: chat [@userinfobot](https://t.me/userinfobot), salin ID yang muncul

---

## Menjalankan Bot

### Cara cepat (Windows): double-click `.bat` file

| File | Mode | Use case |
|---|---|---|
| **`start-dry.bat`** | Web + Bot (DRY-RUN) | **Mulai dari sini.** Eksperimen tanpa uang real |
| `start.bat` | Web UI only | Lihat dashboard, tanpa bot auto-trade |
| `start-live.bat` | Web + Bot (LIVE) | Trading dengan uang real (butuh konfirmasi ketik `LIVE`) |

Semua `.bat` punya safety guard:
- Auto-kill `node.exe` lama (cegah double-instance bercampur log)
- Banner info di awal
- Pause di akhir kalau crash (window tidak tutup, error bisa dibaca)
- Title window beda-beda untuk identifikasi cepat di taskbar

### Mode yang tersedia via npm

| Perintah | Deskripsi |
|---|---|
| `npm run web:bot:dry` | Web UI + Bot, DRY-RUN (sama dengan `start-dry.bat`) |
| `npm run web:bot` | Web UI + Bot, LIVE (sama dengan `start-live.bat`) |
| `npm run web:dry` | Hanya Web UI, tanpa bot scheduler |
| `npm run dry-run` | Hanya CLI, DRY-RUN |
| `npm start` | Hanya CLI, LIVE |

### Buka dashboard

```
http://127.0.0.1:3000
```

Masukkan password yang diset di wizard (atau di `WEB_PASSWORD` di `.env`).

### Akses dari device lain (HP/laptop)

**Cara aman**: SSH Tunnel via Termius | port 3000 VPS tidak perlu dibuka ke publik. Koneksi terenkripsi via SSH, tidak butuh domain atau HTTPS setup.

**Konsep**: kamu buka `http://localhost:3000` di browser HP, request masuk ke Termius → diteruskan via SSH ke VPS → diterima oleh bot. Dari internet, port 3000 VPS tidak terlihat.

**Setup ringkas:**
1. Pastikan `HOST=127.0.0.1` di `.env` VPS (default sudah benar)
2. Install Termius (HP/laptop)
3. Tambah host VPS Anda
4. Edit host → **Port Forwarding** → Add Rule:
   ```
   Type: Local | Local Port: 3000 | Remote: 127.0.0.1:3000
   ```
5. Connect SSH via Termius → buka `http://localhost:3000` di browser

Bonus: bisa diakses dari mana saja (HP, laptop, tablet) selama Termius bisa konek SSH ke VPS. Detail lengkap (tips multi-device, troubleshooting, OpenSSH alternative): [DEPLOY.md §8](DEPLOY.md#8-akses-dashboard-dari-luar-vps)

### Background process (produksi)

```bash
npm install -g pm2
pm2 start ecosystem.config.js   # start web UI + bot scheduler
pm2 logs apex-bot               # lihat log real-time
pm2 stop apex-bot               # hentikan
pm2 restart apex-bot            # restart setelah update config
```

> `ecosystem.config.js` sudah dikonfigurasi untuk mode `web:bot` (server.js + BOT_SCHEDULER).

Detail deployment VPS, Nginx reverse proxy, dan systemd alternative: lihat [DEPLOY.md](DEPLOY.md).

---

## CLI Commands

### Informasi
```bash
apex status                       # posisi aktif + day stats + pause warning
apex balance                      # saldo IDR + koin di Indodax
apex stats                        # statistik trading (WR, P&L total)
apex history 20                   # decision log BUY/SELL/SKIP (signals + indicators)
apex insights                     # analisis pola entry (RSI, jam, F&G)
```

### Pasar & Analisis
```bash
apex pairs                        # scan pair terbaik saat ini
apex ticker BTC/IDR               # harga & summary pasar
apex chart SOL/IDR                # indikator teknikal (RSI, BB, MACD)
apex market                       # Market Health + pause history + recovery hint
```

### Trading
```bash
apex screen --verbose             # jalankan screener + tampilkan log
apex manage                       # jalankan manager (cek SL/TP semua posisi)
apex buy SOL/IDR 100000           # beli manual dengan konfirmasi
apex sell SOL/IDR                 # jual posisi manual
apex ask "..."                    # kirim perintah bebas ke GENERAL agent
```

### Manajemen
```bash
apex category list                # daftar pair categories (large/mid/small/meme)
apex category add NEWCOIN/IDR memecoin   # tambah manual mapping
apex category discover            # trigger auto-classify job manual
apex equity                       # status Equity Curve Protection
apex equity reset                 # reset peak (recovery dari trigger)
```

### Config & Mode
```bash
apex config                       # tampilkan semua nilai konfigurasi
apex config stopLoss -0.08        # ubah config (auto-validate harmonisasi)
apex run                          # mode bot interaktif (REPL)
apex help                         # daftar lengkap semua perintah
```

---

## Konfigurasi

Edit via **web dashboard halaman Config** (visual editor lengkap) atau CLI:

```bash
apex config set maxDeploymentIDR 200000   # modal per posisi
apex config set stopLoss -0.08            # stop loss 8%
apex config set takeProfit 0.12           # take profit 12%
apex config set maxPositions 3            # maks posisi bersamaan
```

Atau edit `user-config.json` secara manual. Nilai yang tidak diset akan menggunakan default.

### Default config penting

#### Risk & Position Sizing
| Parameter | Default | Keterangan |
|---|---|---|
| `maxPositions` | 3 | Maks posisi aktif bersamaan |
| `maxDeploymentIDR` | 100.000 | Modal max per posisi (Rp) |
| `minDeploymentIDR` | 50.000 | Modal min per posisi (Rp) |
| `minBalanceReserve` | 50.000 | Saldo IDR minimum yang tidak boleh dipakai |
| `dailyLossLimitIDR` | 50.000 | Circuit breaker daily loss |
| `equityCurveDrawdownLimit` | 0.20 | Block entry kalau equity turun 20% dari peak (auto-bypass di dry-run) |

#### Exit Conditions (Mode Global default)
| Parameter | Default | Keterangan |
|---|---|---|
| `stopLoss` | -0.04 | Stop loss 4% (fee-adjusted) |
| `takeProfit` | 0.15 | Take profit 15% (fee-adjusted) |
| `trailingTpTrigger` | 0.08 | Aktifkan trailing setelah profit 8% |
| `trailingTpRetracement` | 0.025 | Trailing turun 2.5% dari puncak |
| `breakevenTrigger` | 0.025 | SL geser ke entry saat profit 2.5% |
| `maxHoldDurationHours` | 24 | Jual paksa setelah 24 jam |
| `tpLadder` | 3-tier [3%/30%, 6%/30%, 10%/40%] | Jual bertahap dengan validator harmonisasi |

#### Per-Category Strategy (Opsional)
| Parameter | Default | Keterangan |
|---|---|---|
| `exitStrategyMode` | `'global'` | Set `'per_category'` untuk profile per kategori |
| `strategyProfiles.large_cap` | SL -3%, TP 8%, Ladder rapat, Hold 24h | Pair BTC/ETH/SOL/dll |
| `strategyProfiles.mid_cap` | SL -4%, TP 15%, Ladder 3/6/10%, Hold 24h | Pair mid (HBAR, FET, dll) |
| `strategyProfiles.small_cap` | SL -5%, TP 20%, Ladder 4/8/14%, Hold 18h | Pair growth-stage |
| `strategyProfiles.memecoin` | SL -6%, TP 30%, Ladder 5/12/20%, Hold 12h | Memecoin volatile |

#### Screening
| Parameter | Default | Keterangan |
|---|---|---|
| `minEntryScore` | 5 | Min skor rule engine (0-15) untuk lolos ke LLM veto |
| `minVolume24hIDR` | 500.000.000 | Min volume pair (auto-adapt by Darwinian) |
| `minMarketCapUSD` | 150.000.000 | Filter market cap min (via CoinGecko) |
| `screenerIntervalMinutes` | 30 | Frequency screening cycle |
| `managerIntervalMinutes` | 1 | Frequency cek posisi aktif |

#### AI & Misc
| Parameter | Default | Keterangan |
|---|---|---|
| `model` | `'anthropic/claude-haiku-4-5'` | Model LLM utama (OpenRouter) |
| `fallbackModel` | `'mistralai/mistral-7b:free'` | Fallback gratis |
| `signalWeightsFormat` | `'normal'` | Format weight di prompt: `normal` atau `compact` (hemat 60% token) |
| `enableFundingRate` | `false` | BTC funding Binance (off karena diblokir di Indonesia) |
| `notifyMarketHealthChange` | `true` | Telegram alert saat pause start/end (cooldown 2 jam) |

> **Catatan biaya**: Semua P&L di dashboard dan notifikasi sudah dipotong biaya trading Indodax.
> Break-even minimum: **+0.6322%** (market order beli+jual), **+0.4322%** (limit order keduanya).
> Jangan set TP di bawah angka ini | order akan ditolak otomatis.

---

## Trading Profiles

Preset siap pakai untuk ganti mode trading tanpa perlu edit `user-config.json` satu per satu. Tersedia di **web dashboard → Config** (bagian paling atas halaman), atau via file langsung.

### 4 Profile Tersedia

| Profile | Icon | Cocok untuk | Yang berubah dari default |
|---|---|---|---|
| **Default** | ⚖️ | Kondisi pasar normal, kontrol penuh manual | Tidak ada — identik dengan `config.js` defaults |
| **Konservatif** | 🛡️ | Modal kecil, pasar sideways/bearish, pemula | Filter lebih ketat, circuit breaker lebih sensitif, LLM temperature lebih rendah |
| **Dry Run / Test** | 🧪 | Simulasi & training Darwinian weights | Frekuensi trade dimaksimalkan, semua circuit breaker dinonaktifkan |
| **Agresif** | 🚀 | Bull market kuat, pengguna berpengalaman | TP Ladder off, trailing TP saja, cooldown pendek |

### Cara Switch Profile

**Via Web UI** (direkomendasikan — berlaku dalam 5 detik tanpa restart):
```
Buka dashboard → sidebar Config → bagian Trading Profile di atas form
→ Klik "Aktifkan" di card yang diinginkan
```

**Via file langsung** (berlaku dalam 5 detik tanpa restart):
```bash
# Konservatif
echo '{"activeProfile":"stabil"}' > user-config.json

# Agresif
echo '{"activeProfile":"agresif"}' > user-config.json

# Kembali ke default
echo '{"activeProfile":"balanced"}' > user-config.json
```

### Prioritas Setting

```
defaults (config.js)
    ↓
profile overrides        ← diset oleh activeProfile
    ↓
user-config.json         ← SELALU MENANG (setting manual kamu)
```

Setting yang kamu ubah manual via form Config atau `user-config.json` selalu menang atas profile. Jadi profile = **preset dasar**, user-config = **fine-tune di atasnya**.

Contoh: Profile Konservatif set `minEntryScore: 6`. Kalau kamu ubah manual ke `5` via form Config → yang berlaku `5`.

### Profile Default — Kontrol Penuh

Di profile **Default**, tidak ada lapisan profile di antara defaults dan user-config. Semua setting yang kamu ubah via form Config langsung menjadi konfigurasi final bot. Gunakan ini jika ingin kustomisasi penuh tanpa preset apapun.

### Dry Run Profile — Hanya untuk Mode Simulasi

Profile **Dry Run / Test** menonaktifkan semua circuit breaker (`dailyLossLimitIDR: 0`, `stoplossGuardMaxHits: 0`, `equityCurveDrawdownLimit: 0`) dan mempersingkat cooldown menjadi 5 menit. Tujuannya agar bot bisa **trade sebanyak mungkin** untuk mempercepat learning Darwinian signal weights.

> ⚠️ **Penting**: Profile ini **tidak otomatis mengaktifkan DRY_RUN**. Kamu wajib set `DRY_RUN=true` di `.env` secara terpisah agar order tidak dikirim ke Indodax. Jika `DRY_RUN=false`, tombol "Aktifkan" untuk profile ini akan **dikunci (disabled)** di web UI dan request API-nya akan ditolak.

### Alur yang Disarankan untuk Pengguna Baru

```
1. Set DRY_RUN=true di .env
2. Aktifkan profile "Dry Run / Test"
3. Jalankan 2–4 minggu → Darwinian weights terakumulasi (cek di halaman Lessons)
4. Switch ke profile "Konservatif" untuk live trading awal
5. Setelah familiar, switch ke "Default" untuk kontrol penuh
```

---

## Fitur Keamanan

### DRY-RUN Mode
Set `DRY_RUN=true` di `.env`. Semua order dicatat tapi **tidak** dikirim ke exchange. Gunakan untuk testing strategi tanpa risiko.

### Circuit Breaker Harian
Set `DAILY_LOSS_LIMIT_IDR=50000` di `.env`. Bot otomatis **memblokir semua entry baru** hari itu kalau kerugian harian sudah melewati batas. Reset otomatis tengah malam.

### Web Password
Set `WEB_PASSWORD=password_kamu` di `.env`. Tanpa ini, siapapun di jaringan yang sama bisa mengakses dashboard dan mengontrol bot.

### Equity Curve Protection
Set `equityCurveDrawdownLimit` di config. Bot stop entry baru kalau total equity (IDR + nilai koin) turun melewati threshold dari peak.

### API Key Indodax
- Jangan pernah aktifkan permission **Withdraw** di API Key
- Jangan pernah bagikan API Secret ke siapapun
- API Key dan Secret disimpan di `.env` yang tidak di-commit ke git

### Batasan Modal
`maxDeploymentIDR` dan `minBalanceReserve` memastikan bot tidak menghabiskan semua saldo sekaligus.

---

## Update & Backup

### Update ke versi terbaru

```bash
npm run update
```

Script ini otomatis:
1. **Backup data & config** sebelum apapun diubah
2. **`git pull`** untuk ambil kode terbaru
3. **`npm install`** untuk dependency baru
4. **Migrasi schema data** otomatis (tidak merusak data lama)
5. **Restart PM2** (kalau bot sedang berjalan via PM2)

File yang **tidak pernah ditimpa** update: `.env`, `user-config.json`, `data/`, `logs/`, `backups/`

### Backup manual

```bash
npm run backup                    # buat backup dengan label "manual"
npm run backup -- create "label"  # backup dengan label custom
npm run backup -- list            # lihat semua backup tersimpan
npm run backup -- restore <nama>  # restore dari backup
```

Backup disimpan di `backups/YYYY-MM-DD_HH-MM-SS_label/`. Sistem menyimpan 10 backup terbaru otomatis.

### Migrasi ke device lain

```bash
git clone https://github.com/eggi-st/apex-bot.git
cd apex-bot
npm install
```

Lalu copy file runtime (di luar git, secara manual):
- `.env` | API keys & password
- `data/` | trade history, posisi aktif, lessons
- `user-config.json` | config yang sudah Anda tuning

Detail lengkap: [DEPLOY.md](DEPLOY.md).

---

## Struktur Data

```
data/
  state.json                       # posisi aktif, cooldown, session locks, equity peak
  lessons.json                     # pelajaran & histori trade (legacy/index)
  decisions.json                   # log keputusan agent (BUY/SELL/SKIP)
  grids.json                       # grid trading aktif
  apex.db                          # SQLite | trade history, signal weights, stats (primary)
  pair-categories.json             # manual mapping pair → kategori (DI-TRACK git)
  pair-categories-auto.json        # auto-classified pairs (gitignored, regenerated)
  market-health-pauses.json        # pause session history (gitignored)
  unmapped-pairs.json              # pair yang belum di-mapping manual (gitignored)

logs/
  apex.log                         # gabungan log (info + error)

backups/
  YYYY-MM-DD_HH-MM-SS_label/       # backup snapshot (auto + manual)
```

> Semua file `data/*` tidak di-commit ke git, **kecuali `pair-categories.json`** yang di-whitelist supaya mapping kategori konsisten antar machine.

Detail arsitektur, modul, dan flow data: [ARCHITECTURE.md](ARCHITECTURE.md).

---

## Cara Kerja (Ringkas)

```
Setiap N menit (config):  SCREENER agent
  → Market Health check (skip cycle kalau pause)
  → get_top_candidates (scan + scoring + kategori per pair)
  → get_technical_indicators (RSI+slope, MA, BB, MACD, ATR, Volume ratio, VWAP, ADX)
  → AI veto check dengan kategori + exit profile context
  → place_buy_order (kalau scoring & filter terlewati)

Setiap N menit (config):  MANAGER agent
  → loop semua posisi aktif
  → resolve exit config per pair (mode global atau per-category)
  → auto sell kalau SL/TP/trailing/ROI table/max hold tercapai
  → BREAKEVEN_STOP dibedakan dari STOP_LOSS (visual + reasoning)
  → monitor grid trading (fill detection + counter orders)

Real-time:        WebSocket price stream
  → update harga & P&L unrealized
  → trigger exit kalau threshold tercapai (tanpa tunggu cycle)
  → TP Ladder tier-by-tier (partial sell)

Daily (02:00 WIB): Category Discovery
  → scan semua pair IDR Indodax
  → classify pair non-manual (mcap + ATR + name pattern)
  → persist ke pair-categories-auto.json

Weekly (Senin 08:00 WIB): Telegram digest
  → pair baru terklasifikasi minggu ini
  → low-confidence yang butuh review manual
```

Setiap trade dicatat ke SQLite. Bot **belajar otomatis**:
- 13 signals dilacak: 10 boolean + 3 baru (volume_strong_spike, rsi_rising, multi_tf_oversold)
- Sinyal yang historis profit diberi bobot lebih tinggi (Darwinian weighting)
- Pair dengan win rate rendah masuk auto-blacklist
- Jam dengan win rate < 30% masuk `noEntryHoursWIB`
- Threshold volume otomatis naik saat banyak loss, turun saat win rate pulih
- Pause sessions di-track dengan durasi (sekarang & history 30 terakhir)

---

## Troubleshooting

### Bot tidak beli apapun
1. Cek apakah ada error di Agent Log (web UI halaman Log)
2. Pastikan `OPENROUTER_API_KEY` valid
3. Cek apakah `DRY_RUN=true` (normal di awal)
4. Pastikan saldo IDR cukup (min: `maxDeploymentIDR + minBalanceReserve`)
5. Cek apakah circuit breaker aktif (dashboard muncul alert merah)

### Error "Indodax API error"
1. Pastikan API Key dan Secret benar
2. Pastikan IP server tidak diblokir Indodax (cek whitelist IP di pengaturan API)
3. Pastikan permission `Trade` sudah dicentang

### Web UI tidak bisa dibuka
1. Pastikan `npm run web:bot:dry` sudah berjalan
2. Coba `http://127.0.0.1:3000` (bukan `localhost`)
3. Cek port tidak dipakai proses lain: `netstat -ano | findstr :3000` (Windows) atau `lsof -i :3000` (Linux/Mac)

### LLM tidak merespons / timeout
1. Cek `OPENROUTER_API_KEY` valid dan punya kredit
2. Bot akan otomatis fallback ke model gratis (`mistral-7b-instruct:free`)
3. Cek koneksi internet server

---

## Dokumentasi Lainnya

- 📐 [ARCHITECTURE.md](ARCHITECTURE.md) | Detail modul, data flow, design decisions
- 🚀 [DEPLOY.md](DEPLOY.md) | Deployment VPS, Nginx, systemd, troubleshooting prod
- 🗺️ [ROADMAP.md](ROADMAP.md) | Sprint pending, backlog, & long-term goals

---

## Lisensi

MIT License | bebas dipakai, dimodifikasi, dan didistribusikan. Lihat detail di [LICENSE](LICENSE).

---

## Disclaimer

Bot ini dibuat untuk tujuan edukasi dan eksperimen pribadi. **Tidak ada jaminan profit.** Pasar kripto sangat volatil. Gunakan dengan modal yang siap kamu kehilangan sepenuhnya. Tanggung jawab atas keputusan trading sepenuhnya pada penggunanya.

---

<sub>Created by **Gereggi** · Built with Claude</sub>
