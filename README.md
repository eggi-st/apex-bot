# APEX — Autonomous CEX Trading Bot

Bot trading otomatis berbasis AI untuk Indodax. Menggunakan LLM (Claude/GPT via OpenRouter) sebagai "otak" pengambilan keputusan dengan loop ReAct (Reasoning + Acting).

> ⚠️ **Trading mengandung risiko kehilangan modal. Selalu mulai dengan DRY_RUN=true dan pahami cara kerja bot sebelum menggunakan uang nyata.**

---

## Fitur Utama

- **AI Agent Loop** — LLM menganalisis pasar dan membuat keputusan entry/exit secara otonom
- **3 Agent Role** — SCREENER (cari peluang), MANAGER (jaga posisi), GENERAL (perintah manual)
- **Indikator Teknikal** — RSI, MA20/50, Bollinger Bands, MACD, ATR, Volume MA
- **Fear & Greed Index** — Sentimen pasar dari alternative.me, mempengaruhi scoring kandidat
- **Grid Trading** — Pasang jaring order otomatis, cocok untuk pasar sideways
- **Darwinian Learning** — Bot belajar dari histori trade, sinyal yang terbukti profit diberi bobot lebih
- **Stop Loss / Take Profit / Trailing TP** — Manajemen risiko otomatis
- **Circuit Breaker Harian** — Bot berhenti entry baru kalau kerugian hari ini melewati batas
- **Web Dashboard** — UI di `localhost:3000` dengan real-time log via WebSocket
- **Telegram Bot** — Notifikasi dan kontrol via Telegram
- **DRY-RUN Mode** — Simulasi penuh tanpa order nyata

---

## Prasyarat

- **Node.js** ≥ 18 (`node --version`)
- **Akun Indodax** dengan API Key aktif
- **OpenRouter API Key** (gratis tersedia, daftar di openrouter.ai)
- (Opsional) **Telegram Bot Token** untuk notifikasi

---

## Setup Awal (5 Menit)

### 1. Install dependencies

```bash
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
4. Centang permission: `View`, `Trade` (jangan centang `Withdraw`!)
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

### Mode yang tersedia

| Perintah | Deskripsi |
|---|---|
| `npm run web:bot:dry` | **Mulai dari sini** — Web UI + Bot, DRY-RUN (aman) |
| `npm run web:bot` | Web UI + Bot, LIVE (uang nyata) |
| `npm run web:dry` | Hanya Web UI, tanpa bot scheduler |
| `npm run dry-run` | Hanya CLI, DRY-RUN |
| `npm start` | Hanya CLI, LIVE |

### Buka dashboard

```
http://127.0.0.1:3000
```

Masukkan password yang diset di wizard (atau di `WEB_PASSWORD` di `.env`).

### Background process (produksi)

```bash
npm install -g pm2
pm2 start ecosystem.config.js   # start web UI + bot scheduler
pm2 logs apex-bot               # lihat log real-time
pm2 stop apex-bot               # hentikan
pm2 restart apex-bot            # restart setelah update config
```

> `ecosystem.config.js` sudah dikonfigurasi untuk mode `web:bot` (server.js + BOT_SCHEDULER).

---

## CLI Commands

```bash
apex status           # lihat posisi aktif & saldo
apex screen           # jalankan screener manual sekali
apex manage           # jalankan manager manual sekali
apex ask "..."        # kirim perintah ke GENERAL agent
apex buy SOL/IDR 100000   # beli manual
apex sell SOL/IDR         # jual manual
apex config           # lihat config aktif
apex config set stopLoss -0.08   # ubah config
apex logs             # tail log terbaru
```

---

## Konfigurasi

Edit via web dashboard (halaman Config) atau langsung:

```bash
apex config set maxDeploymentIDR 200000   # modal per posisi
apex config set stopLoss -0.08            # stop loss 8%
apex config set takeProfit 0.12           # take profit 12%
apex config set maxPositions 3            # maks posisi bersamaan
```

Atau edit `user-config.json` secara manual. Nilai yang tidak diset akan menggunakan default.

### Default config penting

| Parameter | Default | Keterangan |
|---|---|---|
| `maxPositions` | 3 | Maks posisi aktif bersamaan |
| `maxDeploymentIDR` | 100.000 | Modal per posisi (Rp) |
| `minBalanceReserve` | 50.000 | Saldo IDR minimum yang tidak boleh dipakai |
| `stopLoss` | -0.10 | Stop loss 10% (sudah fee-adjusted) |
| `takeProfit` | 0.10 | Take profit 10% (sudah fee-adjusted) |
| `trailingTpTrigger` | 0.05 | Aktifkan trailing setelah profit 5% |
| `maxHoldDurationHours` | 72 | Jual paksa setelah 72 jam |
| `minVolume24hIDR` | 500.000.000 | Min volume pair yang dipertimbangkan |

> **Catatan biaya**: Semua P&L di dashboard dan notifikasi sudah dipotong biaya trading Indodax.
> Break-even minimum: **+0.6322%** (market order beli+jual), **+0.4322%** (limit order keduanya).
> Jangan set TP di bawah angka ini — order akan ditolak otomatis.

---

## Fitur Keamanan

### DRY-RUN Mode
Set `DRY_RUN=true` di `.env`. Semua order dicatat tapi **tidak** dikirim ke exchange. Gunakan ini untuk testing strategi tanpa risiko.

### Circuit Breaker Harian
Set `DAILY_LOSS_LIMIT_IDR=50000` di `.env`. Bot otomatis **memblokir semua entry baru** hari itu kalau kerugian harian sudah melewati batas. Reset otomatis tengah malam.

### Web Password
Set `WEB_PASSWORD=password_kamu` di `.env`. Tanpa ini, siapapun di jaringan yang sama bisa mengakses dashboard dan mengontrol bot.

### API Key Indodax
- Jangan pernah aktifkan permission **Withdraw** di API Key
- Jangan pernah bagikan API Secret ke siapapun
- API Key dan Secret disimpan di `.env` yang tidak di-commit ke git

### Batasan Modal
`maxDeploymentIDR` dan `minBalanceReserve` di config memastikan bot tidak menghabiskan semua saldo sekaligus.

---

## Update & Backup

### Update ke versi terbaru

```bash
npm run update
```

Script ini otomatis:
1. **Backup data & config** sebelum apapun diubah
2. **`git pull`** untuk ambil kode terbaru (atau tampilkan instruksi manual jika tidak pakai git)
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

Backup disimpan di `backups/YYYY-MM-DD_HH-MM-SS_label/`. Sistem menyimpan 10 backup terbaru dan otomatis menghapus yang lama.

### Rollback setelah update bermasalah

```bash
node scripts/backup.js list                # cari nama backup
node scripts/backup.js restore <nama>      # restore data & config
# Kemudian restart bot
```

---

## Struktur Data

```
data/
  state.json       # posisi aktif, cooldown, session locks
  lessons.json     # pelajaran & histori trade
  decisions.json   # log keputusan agent
  grids.json       # grid trading aktif

logs/
  combined.log     # semua log
  error.log        # error saja
```

> File `data/` dan `logs/` tidak di-commit ke git (sudah ada di `.gitignore`).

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
3. Cek port tidak dipakai proses lain: `netstat -ano | findstr :3000`

### LLM tidak merespons / timeout
1. Cek `OPENROUTER_API_KEY` valid dan punya kredit
2. Bot akan otomatis fallback ke model gratis (`mistral-7b-instruct:free`)
3. Cek koneksi internet server

---

## Cara Kerja (Ringkas)

```
Setiap 30 menit:  SCREENER agent
  → get_top_candidates (scan + scoring semua pair IDR)
  → get_technical_indicators (RSI, MA, BB, MACD)
  → get_sentiment (Fear & Greed + orderbook depth)
  → place_buy_order (kalau kondisi terpenuhi)

Setiap 5 menit:   MANAGER agent
  → cek semua posisi aktif
  → auto sell kalau SL/TP/trailing/max hold tercapai
  → monitor grid trading (fill detection + counter orders)

Real-time:        update harga & P&L posisi aktif
```

Setiap trade dicatat, dan bot belajar — sinyal yang historis menghasilkan profit otomatis diberi bobot lebih tinggi di screening berikutnya.

---

## Disclaimer

Bot ini dibuat untuk tujuan edukasi dan eksperimen pribadi. Tidak ada jaminan profit. Pasar kripto sangat volatil. Gunakan dengan modal yang siap kamu kehilangan sepenuhnya.
