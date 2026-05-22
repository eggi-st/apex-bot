# Upgrade Guide — Update dan Rollback Bot

Panduan cara update APEX Bot ke versi terbaru, memeriksa perubahan, dan rollback jika diperlukan.

---

## Cara Update (Otomatis — Direkomendasikan)

```bash
cd ~/apex
./update.sh
```

Script `update.sh` otomatis melakukan:
1. **Backup** — simpan snapshot `data/`, `user-config.json`, `.env` sebelum apapun diubah
2. **`git pull`** — ambil kode terbaru dari GitHub
3. **`npm install --omit=dev`** — install dependencies baru jika ada
4. **Migrasi schema** — jalankan migrasi otomatis jika ada perubahan struktur database
5. **Restart PM2** — restart bot dengan kode baru

File yang **tidak pernah ditimpa** oleh update:
- `.env`
- `user-config.json`
- `data/`
- `logs/`
- `backups/`

---

## Cara Update (Manual)

Jika ingin kontrol lebih:

```bash
cd ~/apex

# 1. Backup manual dulu
npm run backup

# 2. Pull kode terbaru
git pull

# 3. Install dependencies
npm install --omit=dev

# 4. Restart bot
pm2 restart apex

# 5. Pantau log
pm2 logs apex --lines 30
```

---

## Setelah Update — Hal yang Perlu Dicek

### 1. Cek apakah ada key `.env` baru

Setiap update, cek apakah `.env.example` berubah:

```bash
git diff HEAD~1 .env.example
```

Jika ada key baru yang belum ada di `.env` kamu, tambahkan manual:

```bash
nano ~/apex/.env
```

### 2. Cek apakah ada key `user-config` baru

```bash
git diff HEAD~1 user-config.example.json
```

Key baru di `user-config.example.json` otomatis menggunakan nilai default dari `config.js` — tidak wajib ditambahkan, tapi bisa jika ingin mengontrol nilainya.

### 3. Verifikasi bot startup normal

```bash
pm2 logs apex --lines 50
```

Pastikan:
- Banner startup tampil tanpa error merah
- `[config_effective]` log tampil dengan konfigurasi yang benar
- Tidak ada `Error:` atau `FATAL` di baris pertama setelah restart

### 4. Test Telegram

Kirim `/status` ke bot — harus reply normal.

---

## Rollback jika Update Bermasalah

### Cara 1 — Restore dari Backup Otomatis

```bash
# Lihat daftar backup yang tersedia
npm run backup -- list

# Restore dari snapshot tertentu
npm run backup -- restore <nama-backup>

# Restart bot
pm2 restart apex
pm2 logs apex --lines 30
```

### Cara 2 — Rollback via Git

```bash
# Lihat commit sebelum update
git log --oneline -5

# Kembali ke commit sebelumnya
git checkout <commit-hash>

# Install ulang dependencies versi lama
npm install --omit=dev

# Restart
pm2 restart apex
```

> Catatan: rollback git hanya mengubah kode, bukan data. Data di `data/` tetap pada state saat ini.

---

## Migrasi antar Versi

### Dari versi lama yang tidak punya `user-config.json`

Buat dari template:
```bash
cp ~/apex/user-config.example.json ~/apex/user-config.json
```

Edit sesuai konfigurasi lama kamu. Semua parameter yang tidak ada di file ini otomatis menggunakan default dari `config.js`.

### Perubahan breaking yang perlu perhatian

Cek `ROADMAP.md` di repo untuk catatan perubahan per versi. Perubahan breaking (jika ada) akan dicatat di bagian atas dengan label **BREAKING**.

---

## Jadwal Update yang Disarankan

| Kondisi | Tindakan |
|---|---|
| Update minor (patch) | Update langsung, risiko rendah |
| Update fitur baru | Baca changelog dulu, test di dry-run sebelum live |
| Update ada perubahan config | Cek diff `.env.example` dan `user-config.example.json` dulu |
| Bot sedang punya posisi aktif | Tunggu posisi close dulu sebelum update |

---

## Tips

- Selalu backup manual sebelum update jika bot sedang live trading
- Update di jam pasar sepi untuk meminimalisir dampak downtime
- Gunakan `pm2 logs apex` untuk memantau stabilitas setelah update sebelum meninggalkan bot tanpa pengawasan
