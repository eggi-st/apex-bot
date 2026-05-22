# Troubleshooting — Error Umum dan Solusinya

---

## Cara Diagnosa Cepat

```bash
# 1. Cek status bot
pm2 status

# 2. Lihat log terakhir
pm2 logs apex --lines 50

# 3. Cek via Telegram
/status
/circuit
/balance
```

Jika bot tidak bisa diakses via Telegram sama sekali, langsung ke log di VPS.

---

## Startup & Crash

### Bot crash terus / restart loop

**Gejala:** PM2 terus restart, status `errored`

```bash
pm2 logs apex --lines 50
```

Penyebab umum:

| Error di Log | Penyebab | Solusi |
|---|---|---|
| `Invalid API key` | API key Indodax salah | Cek `.env`, tidak ada spasi/newline |
| `Cannot find module` | Dependencies belum diinstall | `npm install --omit=dev` |
| `ENOENT: no such file or directory` | File config tidak ada | `cp user-config.example.json user-config.json` |
| `SyntaxError: Unexpected token` | JSON rusak | Validasi JSON: `node -e "require('./user-config.json')"` |
| `EADDRINUSE: address already in use` | Port 3000 sudah dipakai | `kill $(lsof -t -i:3000)` atau ganti `PORT` di `.env` |
| `SQLITE_CANTOPEN` | Permission folder data/ | `chmod 700 data/ && chmod 600 data/*.db` |

### Bot start tapi langsung stop

```bash
pm2 logs apex --lines 20 --err
```

Biasanya karena environment variable wajib tidak diset. Pastikan `.env` sudah berisi `INDODAX_API_KEY` dan minimal satu LLM provider.

### Banner startup tidak muncul di log

Bot berjalan tapi tidak ada output sama sekali:
```bash
# Cek LOG_LEVEL
grep LOG_LEVEL ~/apex/.env

# Set ke debug sementara
# Di .env: LOG_LEVEL=debug
pm2 restart apex
```

---

## Koneksi & API

### Indodax API Error 403 / Invalid credentials

```
[error] Indodax API error 403: Invalid signature
```

Penyebab dan solusi:
1. **Spasi atau newline di API key** — buka `.env`, pastikan tidak ada karakter tersembunyi
2. **API key sudah direvoke** — buat API key baru di Indodax
3. **Waktu VPS tidak sync** — Indodax API sensitif terhadap timestamp:
   ```bash
   sudo timedatectl set-ntp true
   timedatectl status   # pastikan sync aktif
   ```

### Indodax API Error 429 / Rate Limit

```
[warn] Indodax API rate limit — retry in 5s
```

Normal jika screener interval terlalu pendek. Jika sering terjadi, naikkan:
```bash
apex config screenerIntervalMinutes 20
```

### Tidak bisa connect ke Indodax sama sekali

```bash
# Test koneksi dari VPS
curl -s https://indodax.com/api/ticker/btcidr | head -c 100
```

Jika timeout atau error → masalah jaringan VPS, bukan konfigurasi bot.

---

## LLM & AI

### LLM error terus / semua provider gagal

```
[error] Semua LLM provider gagal. Skip siklus ini.
```

**Langkah diagnosa:**

1. Cek API key masih valid:
   ```bash
   grep OPENROUTER_API_KEY ~/apex/.env
   ```

2. Test koneksi dari VPS:
   ```bash
   curl -s https://openrouter.ai/api/v1/models | head -c 200
   ```

3. Cek apakah model masih tersedia — model free di OpenRouter kadang dihapus:
   ```bash
   apex config openrouterModel "google/gemini-flash-1.5:free"
   ```

4. Jika SumoPod: cek quota/saldo di dashboard SumoPod

### LLM response lambat / timeout

Gejala: siklus screener memakan waktu > 2 menit

- Kurangi `maxIterations` di user-config: `apex config maxIterations 10`
- Ganti ke model yang lebih ringan/cepat
- Cek latensi ke provider dari VPS: `ping openrouter.ai`

### Screener selalu veto semua kandidat

Semua pair diveto oleh LLM meskipun score tinggi:

```bash
# Cek decisions dengan detail
apex history --verbose
/decisions   # via Telegram — lihat alasan veto
```

Kemungkinan: prompt terlalu konservatif karena Market Health Cautious atau Fear & Greed ekstrem. Ini perilaku normal, bukan bug.

---

## Telegram

### Telegram tidak merespons sama sekali

```bash
# Cek log Telegram
pm2 logs apex | grep telegram

# Cek konfigurasi
grep TELEGRAM ~/apex/.env
```

Penyebab umum:
- `TELEGRAM_BOT_TOKEN` salah → buat token baru di @BotFather
- `TELEGRAM_CHAT_ID` salah → cek ulang via @userinfobot
- Bot belum pernah di-`/start` → kirim `/start` ke bot di Telegram

### Telegram lambat merespons (> 5 detik)

Normal jika server Telegram sedang padat. Jika konsisten lambat:
- Cek koneksi VPS ke Telegram: `curl -s https://api.telegram.org`
- Restart bot: `pm2 restart apex`

### Notifikasi tidak masuk tapi command berfungsi

Kemungkinan `TELEGRAM_CHAT_ID` salah — notifikasi dikirim ke chat yang salah. Verifikasi ulang Chat ID via @userinfobot.

---

## Web Dashboard

### Dashboard tidak bisa dibuka

```bash
# Cek bot running
pm2 status

# Cek port listen
ss -tlnp | grep 3000

# Cek nginx (jika pakai)
sudo nginx -t
sudo systemctl status nginx
```

Jika pakai SSH tunnel, pastikan session SSH aktif dan tunnel rule ON di Termius.

### Login dashboard selalu gagal

Pastikan `WEB_PASSWORD` di `.env` sama persis dengan yang diketik — case sensitive, tidak ada spasi di depan/belakang.

```bash
grep WEB_PASSWORD ~/apex/.env
```

### Dashboard terbuka tapi data tidak update

WebSocket mungkin terputus. Refresh halaman (Ctrl+F5). Jika masih tidak update:
```bash
pm2 restart apex
```

---

## Trading & Posisi

### Bot tidak pernah entry sama sekali

Cek secara berurutan:

```bash
apex screen --verbose   # jalankan screener manual, lihat alasan filter
```

| Kemungkinan | Cara Cek | Solusi |
|---|---|---|
| Market Health Pause | `/market` | Tunggu skor naik, atau cek kondisi pasar |
| Circuit breaker aktif | `/circuit` | Lihat jenis CB yang aktif |
| `minEntryScore` terlalu tinggi | `apex config` | Turunkan ke 4 |
| `minVolume24hIDR` terlalu tinggi | `apex config` | Turunkan ke 300000000 |
| Semua pair cooldown | `/cooldown` | Tunggu cooldown habis |
| `noEntryHoursWIB` aktif | `apex config` | Cek jam yang diblokir |
| Korelasi terlalu ketat | log screener | Kurangi `maxPerCorrelationGroup` |

### Order masuk tapi posisi tidak muncul di `/status`

```bash
# Cek log executor
pm2 logs apex | grep executor

# Cek intent yang mungkin MANUAL_REVIEW
/clearpending   # via Telegram
```

Jika ada intent yang stuck, bot butuh rekonsiliasi manual. Cek order di Indodax → apakah order tereksekusi?

### Posisi ada di bot tapi tidak ada di Indodax (posisi hantu)

Ini bisa terjadi di dry-run (normal) atau jika ada bug rekonsiliasi:

```bash
pm2 stop apex

# Edit state.json manual — hapus posisi yang tidak ada
nano ~/apex/data/state.json

pm2 start apex
```

### SL tidak ter-trigger padahal harga sudah lewat

Kemungkinan:
- Exit poller sedang restart — tunggu beberapa menit
- Spread besar saat pasar volatile — harga bid/ask berbeda dari last price
- `maxHoldDurationHours` belum lewat dan kondisi SL dievaluasi per siklus manager (1 menit)

Cek log manager untuk konfirmasi:
```bash
pm2 logs apex | grep manager | tail -20
```

---

## Memory & Performance

### Memory terus naik (memory leak)

```bash
pm2 monit   # pantau RAM realtime
```

PM2 dikonfigurasi auto-restart jika RAM > 400MB. Jika sering restart karena memory:

```js
// ecosystem.config.js — naikkan batas
max_memory_restart: '600M'
```

Atau investigasi penyebab: biasanya akumulasi event listener yang tidak dibersihkan. Report issue ke developer.

### CPU tinggi terus

Normal saat:
- Screener sedang berjalan (spike sesaat)
- LLM sedang memproses (spike sesaat)

Tidak normal jika CPU tinggi terus-menerus:
```bash
# Cek proses apa yang makan CPU
top -p $(pm2 pid apex)
```

---

## Database

### apex.db corrupt / tidak bisa dibuka

```bash
# Test integritas
sqlite3 data/apex.db "PRAGMA integrity_check;"

# Jika error → restore dari backup
pm2 stop apex
npm run backup -- restore <backup-terbaru>
pm2 start apex
```

### Migrasi database gagal saat update

```bash
pm2 stop apex
npm run migrate   # jalankan migrasi manual
pm2 start apex
pm2 logs apex --lines 30
```

Jika migrasi masih gagal, restore dari backup sebelum update dan laporkan ke developer dengan output error lengkap.

---

## State & Data

### Cooldown tidak habis-habis

```bash
# Lihat cooldown aktif
/cooldown   # via Telegram

# Edit manual jika perlu
pm2 stop apex
nano data/state.json   # hapus entry di "cooldowns" untuk pair tersebut
pm2 start apex
```

### `equityPeak: null` — equity curve tidak aktif

Normal pada sesi baru atau setelah fresh-start. Equity peak diset otomatis setelah ada trade pertama yang mengupdate nilai equity. Tidak perlu tindakan apapun.

### Daily loss reset tidak terjadi

Daily loss direset otomatis tengah malam WIB (UTC+7). Jika tidak reset:
```bash
# Cek timezone VPS
timedatectl

# Cek log midnight
pm2 logs apex | grep "daily reset"
```

Jika VPS timezone bukan WIB, daily loss reset berjalan di tengah malam UTC — bukan bug, tapi perlu diketahui.

---

## Masih Tidak Bisa Solve?

1. Kumpulkan informasi:
   ```bash
   pm2 logs apex --lines 100 > /tmp/apex-log.txt
   node --version
   npm --version
   pm2 --version
   ```

2. Cek apakah sudah pakai versi terbaru:
   ```bash
   git log --oneline -3
   ```

3. Coba fresh install dependencies:
   ```bash
   rm -rf node_modules
   npm install --omit=dev
   pm2 restart apex
   ```
