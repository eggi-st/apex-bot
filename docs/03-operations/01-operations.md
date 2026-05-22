# Operations Guide — Panduan Operasional Harian

Rutinitas monitoring, health check, dan pemeliharaan APEX Bot yang sedang berjalan.

---

## Monitoring Cepat (5 Menit)

Lakukan ini setiap hari atau setiap kali ingin cek kondisi bot:

### Via Telegram

```
/status    → posisi aktif + P&L realtime
/balance   → saldo IDR dan koin tersedia
/circuit   → status semua circuit breaker
/market    → Market Health score + breakdown
/cooldown  → pair yang sedang cooldown + sisa waktu
```

### Via Dashboard Web

Buka `http://localhost:3000` (lokal) atau via SSH tunnel / domain.

Yang perlu dicek:
- **Posisi aktif** — jumlah, P&L masing-masing, durasi hold
- **Portfolio exposure** — total % modal yang sedang terbuka
- **Market Health** — angka dan status (Normal/Cautious/Pause)
- **Log terbaru** — ada error merah atau tidak

### Via CLI

```bash
apex status          # posisi aktif + portfolio summary
apex balance         # saldo detail
apex market          # Market Health score
apex stats           # win rate, P&L total, jumlah trade
```

---

## Rutinitas Harian

### Pagi (sebelum jam trading ramai)

```
[ ] Cek /status — ada posisi yang hold lebih dari 24 jam?
[ ] Cek /circuit — ada circuit breaker yang aktif?
[ ] Cek /market — Market Health normal atau cautious?
[ ] Cek log semalam via pm2 logs apex --lines 100
```

### Malam (sebelum tidur)

```
[ ] Cek /stats — win rate dan P&L hari ini
[ ] Cek /balance — saldo sesuai ekspektasi?
[ ] Tidak ada error berulang di log
[ ] pm2 status — bot masih running
```

---

## Monitoring Log

### Log Realtime

```bash
pm2 logs apex
```

### Log N Baris Terakhir

```bash
pm2 logs apex --lines 100
```

### Log File Langsung

```bash
# Log utama
tail -f ~/apex/logs/apex.log

# Error log
tail -f ~/apex/logs/pm2-error.log
```

### Via Telegram

```
/log       → 20 baris log terakhir
/log 50    → 50 baris log terakhir (max)
```

Untuk cara membaca isi log, lihat [Logs Understanding](03-logs-understanding.md).

---

## Kontrol Bot

### Pause / Resume Entry

```bash
# Pause entry baru (posisi existing tetap dimonitor)
/pause     # via Telegram
apex pause # via CLI (jika tersedia)

# Resume
/resume    # via Telegram
```

Gunakan pause saat: pasar volatile ekstrem, kamu mau review manual, atau sebelum update.

### Jalankan Screener / Manager Manual

```bash
/screen    # via Telegram — jalankan screener sekali sekarang
/manage    # via Telegram — jalankan manager sekali sekarang

apex screen --verbose  # via CLI dengan output detail
apex manage            # via CLI
```

### Stop Posisi

```bash
/stop BTC/IDR    # jual satu posisi via Telegram
/stopall         # jual semua posisi (emergency) via Telegram

apex sell BTC/IDR  # via CLI (ada konfirmasi)
```

---

## Health Check Berkala

### Cek Memory & CPU

```bash
pm2 monit    # dashboard interaktif CPU/RAM per proses
```

Bot dikonfigurasi auto-restart jika melewati 400MB RAM. Jika sering auto-restart karena memory, investigasi atau naikkan batas di `ecosystem.config.js`.

### Cek Disk

```bash
df -h ~/apex    # cek penggunaan disk

# Ukuran folder utama
du -sh ~/apex/logs/
du -sh ~/apex/data/
du -sh ~/apex/backups/
```

Log dirotasi otomatis (max 15MB per file). Backup disimpan 7 hari terakhir.

### Cek PM2 Status

```bash
pm2 status              # status semua proses
pm2 list                # versi lebih ringkas
pm2 describe apex       # detail lengkap satu proses
```

---

## Backup & Restore

### Backup Manual

```bash
cd ~/apex
npm run backup
```

Backup disimpan di `~/apex/backups/` dengan nama timestamp.

### Backup Otomatis

Bot sudah jadwalkan backup otomatis setiap hari jam 00:00 WIB. Hasil backup disimpan 7 snapshot terakhir (yang lebih lama dihapus otomatis).

### Restore

```bash
npm run backup -- list              # lihat daftar snapshot
npm run backup -- restore <nama>    # restore dari snapshot
pm2 restart apex                    # restart setelah restore
```

---

## Jadwal Otomatis Bot

Bot sudah punya beberapa cron internal — tidak perlu setup manual:

| Job | Waktu | Keterangan |
|---|---|---|
| Screener | Setiap 15 menit | Cari kandidat entry pair terbaik |
| Manager | Setiap 1 menit | Monitor & exit posisi aktif |
| Health Check | Setiap 60 menit | Log saldo & statistik ke file |
| Daily Report | 08:00 WIB | Ringkasan harian ke Telegram |
| Auto Backup | 00:00 WIB | Backup data (simpan 7 terakhir) |
| Category Discovery | 02:00 WIB | Auto-klasifikasi pair baru |
| Weekly Digest | Senin 08:00 WIB | Ringkasan performa per kategori ke Telegram |
| BB Squeeze Scan | Setiap ~1 jam | Deteksi breakout opportunity |

---

## Ganti Konfigurasi Runtime

Perubahan `user-config.json` berlaku dalam 5 detik tanpa restart:

```bash
# Via Telegram
/setcfg maxDeploymentIDR 300000
/setcfg minEntryScore 6

# Via CLI
apex config maxDeploymentIDR 300000
apex config minEntryScore 6

# Edit langsung
nano ~/apex/user-config.json
```

Untuk melihat semua config aktif saat ini:
```bash
apex config    # tampilkan semua nilai + lessons overrides
/config        # via Telegram
```

---

## Analytics & Insights

### Statistik Trading

```bash
apex stats              # win rate, P&L total, jumlah trade
apex history 20         # 20 trade terakhir dengan detail
apex insights           # analisis pola: jam terbaik, RSI range profitabel
```

### Screener Decisions

```bash
apex history            # keputusan entry terakhir
/decisions              # via Telegram — keputusan + veto rate 14 hari
```

### Lessons (Adaptive Learning)

```bash
apex lessons            # semua lessons yang sudah direkam
apex lessons entry      # filter by topik
```

Bot otomatis merekam dan mengevaluasi lessons dari setiap trade selesai.

---

## Fresh Start (Reset Data Trading)

Jika ingin mulai ulang histori tanpa hapus lessons dan signal weights:

```bash
pm2 stop apex
npm run fresh-start
pm2 start apex
```

`fresh-start` menghapus: posisi, cooldown, daily loss log, equity peak.  
Yang **dipertahankan**: lessons, signal weights, categories, backups.

> **Hati-hati:** Pastikan tidak ada posisi terbuka di exchange sebelum fresh-start. Bot tidak akan tahu posisi lama setelah reset.
