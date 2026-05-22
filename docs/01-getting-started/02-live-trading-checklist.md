# Live Trading Checklist

Lakukan checklist ini secara berurutan sebelum mengaktifkan live trading. Jangan skip satu pun.

---

## Fase 1 — Persiapan Infrastruktur

```
[ ] Node.js 18+ terinstall (verifikasi: node --version)
[ ] npm install selesai tanpa error
[ ] .env sudah diisi: API key, LLM key, Telegram token, WEB_PASSWORD
[ ] user-config.json sudah disesuaikan dengan modal yang dimiliki
[ ] Direktori data/ dan logs/ sudah ada (dibuat otomatis saat bot pertama jalan)
```

---

## Fase 2 — Dry-Run Verification

**API key Indodax yang dipakai saat ini harus: GET INFO ONLY (tanpa permission Trade)**

Ini layer keamanan ekstra — walaupun ada bug yang memaksa `DRY_RUN=false`, exchange akan reject order karena API key tidak punya permission Trade.

```
[ ] DRY_RUN=true di .env
[ ] API key Indodax saat ini: hanya "Get Info" (tanpa Trade, tanpa Withdraw)
[ ] Bot berhasil start tanpa error di log
[ ] Banner [config_effective] tampil normal di log startup
[ ] /balance di Telegram reply dengan saldo benar
[ ] /status di Telegram reply normal
[ ] /market di Telegram reply dengan Market Health score
[ ] /circuit di Telegram reply dengan status circuit breaker
[ ] Screener sudah jalan minimal 1 siklus penuh (cek log "[scheduler] Menjalankan SCREENER")
[ ] Manager sudah jalan minimal 1 siklus (cek log "[scheduler] Menjalankan MANAGER")
[ ] Dashboard web bisa dibuka dan login dengan WEB_PASSWORD
[ ] Dry-run berjalan stabil minimal 24–72 jam tanpa crash
```

---

## Fase 3 — Review Hasil Dry-Run

```
[ ] Cek log — tidak ada error merah yang berulang
[ ] Bot pernah menemukan kandidat entry (lihat /decisions di Telegram)
[ ] Bot pernah membuka posisi dry-run (lihat /status)
[ ] Tidak ada "REJECTED" aneh di executor log
[ ] Market Health score sudah pernah tampil Normal (>= 65)
[ ] Screener decisions log menampilkan kandidat dengan skor masuk akal
```

---

## Fase 4 — Security Check

```
[ ] WEB_PASSWORD sudah diganti dari default — bukan "password" atau kosong
[ ] chmod 600 .env sudah dijalankan (Linux/Mac/VPS)
[ ] chmod 600 user-config.json sudah dijalankan (Linux/Mac/VPS)
[ ] Firewall (ufw) sudah aktif jika di VPS
[ ] HOST=127.0.0.1 di .env (akses via SSH tunnel) ATAU nginx + HTTPS sudah terpasang
[ ] Port 3000 tidak terbuka langsung ke publik internet
[ ] .env tidak pernah di-commit ke git (cek: git status tidak tampilkan .env)
```

---

## Fase 5 — Go Live

```
[ ] Buat API KEY BARU di Indodax dengan: Get Info + Trade (TANPA Withdraw)
    → Jangan aktifkan permission yang sama, buat key baru yang bersih
[ ] Update INDODAX_API_KEY & INDODAX_API_SECRET di .env dengan key baru
[ ] Set DRY_RUN=false di .env
[ ] Restart bot (pm2 restart apex ATAU npm run web:bot)
[ ] Pantau log 15 menit pertama — tidak ada error fatal
[ ] /balance di Telegram — saldo sesuai
[ ] /status di Telegram — normal
[ ] Verifikasi 1 trade kecil berjalan normal (entry → monitoring → exit)
[ ] pm2 save && pm2 startup sudah dijalankan (agar bot auto-restart setelah reboot VPS)
[ ] Revoke / delete API key lama yang View-only
```

---

## Red Flags — Tunda Go Live Jika...

| Kondisi | Tindakan |
|---|---|
| Bot crash berulang kali selama dry-run | Investigasi log, perbaiki dulu |
| Screener tidak pernah menemukan kandidat | Cek `minVolume24hIDR` dan `minEntryScore` — mungkin terlalu ketat |
| Telegram tidak merespons sama sekali | Perbaiki konfigurasi Telegram sebelum go live |
| Market Health sering < 40 (Pause) | Normal saat pasar bearish — tunda entry, bukan crash |
| Log penuh dengan error API Indodax | Cek API key dan koneksi ke exchange |
| Memory terus naik tanpa batas | Investigasi memory leak sebelum go live |

---

## Setelah Go Live

- Pantau log beberapa jam pertama via `pm2 logs apex`
- Monitor posisi pertama dari entry sampai exit
- Cek `/stats` setelah 5–10 trade untuk melihat win rate awal
- Baca [Operations Guide](../03-operations/01-operations.md) untuk rutinitas harian
