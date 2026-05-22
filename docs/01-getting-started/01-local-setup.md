# Local Setup — Instalasi di Komputer Lokal

Panduan ini untuk menjalankan APEX Bot di komputer lokal (Windows/Mac/Linux) dalam mode dry-run (simulasi) sebelum deploy ke VPS.

---

## Prasyarat

Sebelum mulai, pastikan sudah punya:

| Kebutuhan | Keterangan |
|---|---|
| **Node.js 18+** | Download di [nodejs.org](https://nodejs.org) — pilih LTS |
| **Akun Indodax** | Dengan API Key (permission: Get Info saja untuk dry-run) |
| **LLM Provider** | Pilih salah satu: OpenRouter, SumoPod, atau LM Studio |
| **Telegram Bot** | Opsional tapi sangat direkomendasikan untuk monitoring |

---

## Langkah 1 — Clone Repository

```bash
git clone https://github.com/eggi-st/apex-bot.git
cd apex-bot
```

---

## Langkah 2 — Install Dependencies

```bash
npm install
```

---

## Langkah 3 — Konfigurasi `.env`

```bash
cp .env.example .env
```

Buka `.env` dan isi nilai berikut minimal:

```env
# Exchange
INDODAX_API_KEY=isi_api_key_indodax
INDODAX_API_SECRET=isi_api_secret_indodax

# LLM — pilih salah satu
OPENROUTER_API_KEY=isi_openrouter_key

# Telegram (opsional tapi direkomendasikan)
TELEGRAM_BOT_TOKEN=isi_token_bot
TELEGRAM_CHAT_ID=isi_chat_id

# Mode simulasi — jangan ubah sampai kamu yakin semua OK
DRY_RUN=true

# Dashboard
WEB_PASSWORD=ganti_dengan_password_kuat
PORT=3000
```

Untuk cara mendapatkan API key tiap provider, lihat [API Keys Guide](../02-deployment/02-api-keys.md).

---

## Langkah 4 — Konfigurasi Bot (user-config.json)

```bash
cp user-config.example.json user-config.json
```

`user-config.example.json` berisi semua parameter dengan nilai yang sudah direkomendasikan. Edit bagian penting sesuai modal kamu:

| Key | Keterangan |
|---|---|
| `maxDeploymentIDR` | Modal per posisi (default: 400rb untuk modal ~3jt) |
| `maxPortfolioExposurePct` | Batas total modal terbuka (default: 0.40 = 40%) |
| `blacklistPairs` | Tambahkan stablecoin yang ada di Indodax |

Lihat [Environment Reference](../02-deployment/03-environment-reference.md) untuk penjelasan semua parameter.

---

## Langkah 5 — Jalankan Bot (Dry-Run)

### Mode lengkap: Web Dashboard + Bot

```bash
npm run web:bot:dry
```

Dashboard tersedia di `http://localhost:3000`

### Mode bot saja (tanpa dashboard)

```bash
npm run dry-run
```

---

## Langkah 6 — Verifikasi

Setelah bot jalan, pastikan hal-hal berikut normal:

```
✅ Banner startup tampil di log tanpa error merah
✅ [config_effective] menampilkan konfigurasi yang benar
✅ /balance di Telegram reply dengan saldo IDR benar
✅ /status di Telegram reply normal
✅ Screener jalan minimal 1 siklus (log: "[scheduler] Menjalankan SCREENER")
✅ Dashboard web bisa dibuka dan login
```

---

## Setup Wizard (Alternatif)

Jika ingin panduan interaktif step-by-step:

```bash
npm run setup
```

Wizard akan memandu konfigurasi `.env` dan `user-config.json` secara interaktif.

---

## NPM Scripts Lengkap

```bash
npm run web:bot:dry    # Web dashboard + bot scheduler (simulasi) — REKOMENDASI
npm run web:bot        # Web dashboard + bot scheduler (live)
npm run dry-run        # Bot saja, simulasi
npm start              # Bot saja, live
npm run web            # Web dashboard saja
npm run setup          # Setup wizard interaktif
npm run backtest       # Backtesting
npm run fresh-start    # Reset data trading (preserve lessons & signal weights)
```

---

## Langkah Selanjutnya

- Baca [Live Trading Checklist](02-live-trading-checklist.md) sebelum switch ke live
- Untuk deploy ke VPS, ikuti [Deployment Guide](../02-deployment/01-deployment.md)
- Ada pertanyaan? Cek [FAQ](03-faq.md)
