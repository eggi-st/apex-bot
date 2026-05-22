# Backup & Recovery — Panduan Backup dan Pemulihan Data

Panduan backup data bot, prosedur restore, dan recovery dari berbagai skenario kegagalan.

---

## Apa yang Perlu Di-backup

| File/Folder | Keterangan | Prioritas |
|---|---|---|
| `data/state.json` | Posisi aktif, cooldown, daily loss, equity peak | Kritis |
| `data/apex.db` | Database trade history, lessons, signal weights, decisions | Kritis |
| `user-config.json` | Konfigurasi bot | Tinggi |
| `.env` | Credential dan environment | Tinggi |
| `data/lessons/` | File lessons individual (jika ada) | Sedang |

> **Jangan backup** `node_modules/`, `logs/`, `backups/` (sudah ada di gitignore).

---

## Backup Otomatis

Bot menjalankan backup otomatis setiap hari jam **00:00 WIB**.

- Menyimpan snapshot `data/` dan `user-config.json`
- Lokasi: `~/apex/backups/`
- Retensi: 7 snapshot terakhir (yang lebih lama dihapus otomatis)

### Cek Backup Otomatis

```bash
ls -la ~/apex/backups/
```

Output seperti:
```
backup_2026-05-22_000001.tar.gz
backup_2026-05-21_000001.tar.gz
backup_2026-05-20_000001.tar.gz
```

---

## Backup Manual

Lakukan sebelum update besar atau perubahan konfigurasi penting:

```bash
cd ~/apex
npm run backup
```

### Lihat Daftar Backup

```bash
npm run backup -- list
```

---

## Backup Off-VPS (Direkomendasikan)

Backup di VPS saja tidak cukup — jika VPS hilang atau dihapus, backup ikut hilang.

### Opsi 1: Copy ke Komputer Lokal

```bash
# Jalankan dari komputer lokal
scp user@ip-vps:~/apex/backups/backup_2026-05-22*.tar.gz ~/Desktop/

# Atau semua backup sekaligus
rsync -avz user@ip-vps:~/apex/backups/ ~/Desktop/apex-backups/
```

### Opsi 2: Upload ke Google Drive / Dropbox

```bash
# Install rclone
curl https://rclone.org/install.sh | sudo bash

# Konfigurasi (ikuti wizard)
rclone config

# Upload backup
rclone copy ~/apex/backups/ gdrive:apex-backups/
```

Jadwalkan via cron untuk backup otomatis ke cloud:
```bash
# Crontab — setiap hari jam 01:00 WIB
0 1 * * * rclone copy ~/apex/backups/ gdrive:apex-backups/ --max-age 7d
```

---

## Restore dari Backup

### Restore Otomatis via Script

```bash
# Lihat snapshot yang tersedia
npm run backup -- list

# Restore dari snapshot tertentu
pm2 stop apex
npm run backup -- restore backup_2026-05-22_000001
pm2 start apex

# Verifikasi
pm2 logs apex --lines 30
```

### Restore Manual

Jika script tidak tersedia atau backup dalam format tar.gz:

```bash
pm2 stop apex

# Ekstrak backup
cd ~/apex
tar -xzf backups/backup_2026-05-22_000001.tar.gz -C /tmp/apex-restore/

# Restore file
cp /tmp/apex-restore/state.json data/state.json
cp /tmp/apex-restore/apex.db data/apex.db
cp /tmp/apex-restore/user-config.json user-config.json

pm2 start apex
pm2 logs apex --lines 30
```

---

## Skenario Recovery

### Skenario 1: Bot Crash, Data Aman

```bash
pm2 restart apex
pm2 logs apex --lines 50   # cek error penyebab crash
```

Jika terus crash, lihat [Troubleshooting](../06-troubleshooting/01-troubleshooting.md).

### Skenario 2: State Kacau (posisi/cooldown tidak konsisten)

Pastikan dulu tidak ada posisi terbuka di Indodax, lalu:

```bash
pm2 stop apex

# Backup state lama
cp data/state.json data/state.json.bak

# Reset ke state bersih
echo '{"positions":[],"cooldowns":{},"sessionLocks":[],"stoplossLog":[],"dailyLoss":{},"equityPeak":null,"paused":false}' > data/state.json

pm2 start apex
```

### Skenario 3: Database Rusak (apex.db corrupt)

```bash
pm2 stop apex

# Cek apakah DB bisa dibuka
sqlite3 data/apex.db ".tables"

# Jika error → restore dari backup
npm run backup -- restore <nama-backup-terbaru>
pm2 start apex
```

Jika tidak ada backup bersih:
```bash
# Hapus DB dan buat ulang (kehilangan histori trade)
mv data/apex.db data/apex.db.corrupt
pm2 start apex   # bot akan buat DB baru otomatis
```

### Skenario 4: VPS Hilang atau Harus Pindah Server

1. Provision VPS baru
2. Clone repo ke VPS baru:
   ```bash
   git clone https://github.com/eggi-st/apex-bot.git ~/apex
   cd ~/apex
   npm install --omit=dev
   ```
3. Copy `.env` dari backup atau buat ulang:
   ```bash
   # Dari komputer lokal ke VPS baru
   scp ~/Desktop/.env user@ip-vps-baru:~/apex/.env
   chmod 600 ~/apex/.env
   ```
4. Restore data dari backup:
   ```bash
   scp ~/Desktop/backup_terbaru.tar.gz user@ip-vps-baru:~/apex/backups/
   npm run backup -- restore backup_terbaru
   ```
5. Setup PM2 dan start:
   ```bash
   pm2 start ecosystem.config.js
   pm2 save
   pm2 startup
   ```

### Skenario 5: Fresh Start (Reset Bersih)

Jika ingin mulai ulang tanpa histori trade tapi tetap simpan lessons:

```bash
pm2 stop apex
npm run fresh-start
pm2 start apex
```

`fresh-start` menghapus: posisi, cooldown, daily loss, equity peak.  
Yang **dipertahankan**: lessons, signal weights, kategori pair, backups.

---

## Verifikasi Setelah Recovery

Setelah restore apapun, verifikasi hal berikut:

```
[ ] pm2 logs apex --lines 30 — tidak ada error fatal
[ ] /balance via Telegram — saldo sesuai
[ ] /status via Telegram — posisi aktif konsisten dengan Indodax
[ ] /circuit via Telegram — circuit breaker tidak salah aktif
[ ] Cek open orders di Indodax — tidak ada order orphan yang tidak diketahui bot
```

Jika bot punya posisi berbeda dari yang ada di Indodax, **jangan biarkan berjalan** — investigasi dulu atau close posisi manual di exchange sebelum restart bot.
