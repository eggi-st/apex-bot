# API Keys — Cara Mendapatkan dan Setup

Panduan lengkap untuk mendapatkan semua API key yang dibutuhkan APEX Bot.

---

## Ringkasan Kebutuhan

| Key | Wajib | Untuk Apa |
|---|---|---|
| `INDODAX_API_KEY` + `INDODAX_API_SECRET` | **Ya** | Akses exchange (baca saldo, kirim order) |
| `OPENROUTER_API_KEY` atau `LLM_API_KEY` | **Ya*** | AI untuk analisis entry/exit |
| `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` | Tidak | Monitoring & kontrol via chat |

> *Minimal satu LLM provider harus dikonfigurasi.

---

## 1. Indodax API Key (Trade API V2)

Apex memakai **Trade API V2**. Pembuatan kunci Trade API V1 sudah ditutup oleh Indodax. Kunci V1 tidak bisa dipakai di V2, dan sebaliknya.

Dokumentasi resmi:
- Private: [INDODAX-TradeAPI-2-Private.md](https://github.com/btcid/indodax-official-api-docs/blob/master/INDODAX-TradeAPI-2-Private.md)
- Public: [INDODAX-TradeAPI-2-Public.md](https://github.com/btcid/indodax-official-api-docs/blob/master/INDODAX-TradeAPI-2-Public.md)
- Pembuatan kunci: [indodax.com/trade_api](https://indodax.com/trade_api)

### Langkah-langkah

1. Login ke [indodax.com](https://indodax.com) lewat **website** (bukan aplikasi mobile)
2. Menu → **Trade API**, atau langsung ke [`/trade_api`](https://indodax.com/trade_api)
3. Pilih tab **Trade API V2**, lalu buat kunci baru
4. Beri label yang jelas, misal `apex-bot-dry` atau `apex-bot-live`
5. Atur izin sesuai fase:

| Fase | View / Enable Reading | Spot Trading | IDR & Crypto Withdrawal |
|---|---|---|---|
| **Dry-run** | ✅ Centang | ❌ Jangan | ❌ Jangan |
| **Live trading** | ✅ Centang | ✅ Centang | ❌ **JANGAN PERNAH** |

6. Setujui syarat, masukkan PIN, lalu konfirmasi lewat email yang dikirim Indodax
7. Salin `API Key` dan `Secret Key` — simpan di tempat aman, secret hanya ditampilkan sekali

> **Pembatas IP:** dokumen resmi V2 menyatakan IP Permission hanya tersedia (dan wajib) jika izin Withdrawal ikut dipilih. **Jangan nyalakan Withdraw hanya untuk mengunci IP.** Jika kolom IP tetap muncul tanpa Withdraw, isi IP VPS. Jika tidak muncul, kunci tetap bisa dipakai tanpa pembatas IP.

### Setup di `.env`

```env
INDODAX_API_KEY=isi_api_key_indodax
INDODAX_API_SECRET=isi_api_secret_indodax
INDODAX_API_VERSION=2
```

`INDODAX_API_VERSION` default-nya `2`. Set `1` hanya jika masih memakai kunci TAPI v1 lama.

Jalankan bot lewat `pm2 start ecosystem.config.js --env dry` (simulasi). Mode live hanya dengan `--env live` dan perintah yang disengaja.

### Workflow Aman Dry-Run → Live

1. Buat API key **baru** (bukan edit yang lama) dengan izin: View + Spot Trading — tanpa Withdrawal
2. Update `.env` VPS dengan key baru
3. Set `DRY_RUN=false` atau `pm2 start ecosystem.config.js --env live`, restart bot
4. Setelah stable, **revoke/delete** API key lama (yang View-only)

> **Kenapa buat key baru?** Karena kalau kamu edit permission key yang sama, ada jeda saat permission lama masih aktif. Lebih aman buat fresh key.

---

## 2. OpenRouter (LLM Provider Utama)

OpenRouter adalah agregator model AI. Bisa pakai model gratis atau berbayar.

### Langkah-langkah

1. Daftar di [openrouter.ai](https://openrouter.ai)
2. Masuk ke **API Keys** → **Create Key**
3. Beri nama, misal `apex-bot`
4. Salin key yang muncul

### Setup di `.env`

```env
OPENROUTER_API_KEY=sk-or-xxxxxxxxxx
```

### Model yang Direkomendasikan

Di `user-config.json`:

```json
"openrouterModel": "openai/gpt-oss-120b:free",
"fallbackModel": "google/gemma-4-31b-it:free"
```

Model `:free` tidak dikenakan biaya tapi punya rate limit. Untuk production stabil, pertimbangkan model berbayar.

### Estimasi Biaya

Dengan model berbayar (GPT-4o-mini level): **~Rp 15.000–40.000/bulan** tergantung jumlah posisi dan frekuensi screener.

---

## 3. SumoPod (Alternatif LLM Provider)

SumoPod adalah provider berbayar dengan latensi lebih rendah dan stabilitas lebih baik dibanding OpenRouter free.

### Langkah-langkah

1. Daftar di [ai.sumopod.com](https://ai.sumopod.com)
2. Masuk ke bagian API Keys
3. Generate API key baru
4. Catat `Base URL` yang diberikan (format: `https://ai.sumopod.com/v1`)

### Setup di `.env`

```env
LLM_API_KEY=isi_sumopod_api_key
LLM_BASE_URL=https://ai.sumopod.com/v1
```

### Model di `user-config.json`

```json
"sumopodModel": "gpt-4o-mini",
"sumopodFallbackModel": ""
```

> Jika `LLM_API_KEY` diset, SumoPod dipakai sebagai primary. OpenRouter hanya aktif jika `LLM_API_KEY` tidak ada.

---

## 4. LM Studio (LLM Lokal — Tanpa Internet)

Cocok untuk development atau jika tidak ingin bergantung pada cloud API.

### Langkah-langkah

1. Download [LM Studio](https://lmstudio.ai)
2. Download model (misal: Llama 3.1 8B atau Mistral 7B)
3. Di LM Studio, aktifkan **Local Server** (biasanya di port 1234)
4. Salin Server URL yang ditampilkan (format: `http://localhost:1234/v1`)

### Setup di `.env`

```env
LM_STUDIO_BASE_URL=http://localhost:1234/v1
```

> LM Studio hanya cocok untuk bot yang dijalankan di komputer lokal — tidak bisa diakses dari VPS.

---

## 5. Telegram Bot

### Langkah mendapat Bot Token

1. Buka Telegram, cari `@BotFather`
2. Kirim `/newbot`
3. Ikuti instruksi: beri nama bot dan username (harus diakhiri `bot`)
4. BotFather akan berikan token format: `123456789:ABCdef...`

### Langkah mendapat Chat ID

1. Cari `@userinfobot` di Telegram
2. Kirim `/start`
3. Bot akan reply dengan info akun kamu — catat angka di bagian `Id`

### Setup di `.env`

```env
TELEGRAM_BOT_TOKEN=123456789:ABCdef...
TELEGRAM_CHAT_ID=987654321
```

### Test koneksi

Setelah bot jalan, kirim `/start` ke bot kamu di Telegram. Harus reply dengan daftar command.

---

## Prioritas Provider

Bot menggunakan provider dalam urutan ini:

```
1. LLM_API_KEY diset?  → Pakai SumoPod/custom (LLM_BASE_URL)
2. Tidak?              → Pakai OpenRouter (OPENROUTER_API_KEY)
3. LM_STUDIO_BASE_URL? → Pakai LM Studio lokal
```

Jika primary gagal, bot coba `fallbackModel` pada provider yang sama.
