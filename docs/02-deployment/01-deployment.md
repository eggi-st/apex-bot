# APEX CEX Bot | Panduan Deploy ke VPS

> Dokumen ini mencakup persiapan lokal, setup VPS, konfigurasi PM2, akses jarak jauh (SSH tunnel/Nginx), dan checklist sebelum go live.

**Last updated:** 2026-05-16

---

## Daftar Isi

1. [Spesifikasi VPS](#1-spesifikasi-vps)
2. [Persiapan Lokal](#2-persiapan-lokal)
3. [Upload ke VPS](#3-upload-ke-vps)
4. [Setup VPS](#4-setup-vps)
5. [Konfigurasi .env](#5-konfigurasi-env)
6. [Konfigurasi Bot (user-config.json)](#6-konfigurasi-bot-user-configjson)
7. [Jalankan dengan PM2](#7-jalankan-dengan-pm2)
8. [Akses Dashboard dari Luar VPS](#8-akses-dashboard-dari-luar-vps)
9. [Nginx Reverse Proxy + HTTPS](#9-nginx-reverse-proxy--https)
10. [Security Hardening](#10-security-hardening)
11. [Operasional Harian](#11-operasional-harian)
12. [Update Bot](#12-update-bot)
13. [Checklist Go Live](#13-checklist-go-live)
14. [Troubleshooting](#14-troubleshooting)

---

## 1. Spesifikasi VPS

| Komponen | Minimum | Rekomendasi |
|----------|---------|-------------|
| RAM      | 512 MB  | 1 GB        |
| CPU      | 1 vCore | 1–2 vCore   |
| Disk     | 5 GB    | 10 GB SSD   |
| OS       | Ubuntu 22.04 LTS | Ubuntu 22.04 LTS |
| Node.js  | >= 18   | 20 LTS      |

Provider yang umum dipakai: **DigitalOcean**, **Vultr**, **Contabo**, **RackH** (lokal), **Biznet Gio**.
Harga mulai $4–6/bulan sudah lebih dari cukup.

---

## 2. Persiapan Lokal

### File yang DIUPLOAD vs TIDAK

```
✅ Diupload:
   ├── agent.js
   ├── config.js
   ├── index.js
   ├── server.js
   ├── lessons.js
   ├── state.js
   ├── package.json
   ├── package-lock.json
   ├── ecosystem.config.js
   ├── .env.example          ← template, bukan .env asli
   ├── interfaces/
   ├── tools/
   ├── utils/
   ├── scripts/
   └── routes/               (jika ada)

❌ TIDAK diupload:
   ├── node_modules/         → install ulang di VPS
   ├── .env                  → RAHASIA, buat manual di VPS
   ├── data/                 → dibuat otomatis saat bot jalan
   ├── logs/                 → dibuat otomatis
   └── user-config.json      → konfigurasi di VPS
```

> **Penting:** File `.env` berisi API key dan secret. **Jangan pernah** commit atau upload file ini. Semua hal sensitif diisi langsung di VPS.

### Pastikan .gitignore sudah benar

File `.gitignore` sudah mengecualikan semua file sensitif:
```
node_modules/
.env
data/
logs/
user-config.json
*.log
```

---

## 3. Upload ke VPS

Ada dua cara, pilih salah satu.

### Cara A | Git (direkomendasikan)

Cocok kalau bot akan sering diupdate. Repo APEX sudah private di GitHub.

**Di komputer lokal** (kalau belum push perubahan terbaru):
```bash
git add .
git commit -m "perubahan deploy-ready"
git push
```

**Di VPS:**
```bash
# Kalau pakai HTTPS | minta Personal Access Token saat clone
git clone https://github.com/<username>/apex-bot.git ~/apex

# Atau pakai SSH (perlu tambah SSH key di GitHub Settings → SSH Keys)
git clone git@github.com:<username>/apex-bot.git ~/apex
```

### Cara B | rsync (tanpa git)

Cocok untuk upload sekali atau jarang update.

```bash
# Jalankan dari komputer lokal (Windows: pakai Git Bash atau WSL)
rsync -avz \
  --exclude='node_modules' \
  --exclude='.env' \
  --exclude='data' \
  --exclude='logs' \
  --exclude='user-config.json' \
  D:/Projects/cex-bot/ \
  user@ip-vps:~/apex/
```

---

## 4. Setup VPS

Jalankan semua perintah berikut di terminal VPS (SSH).

### Install Node.js 20 LTS

```bash
# Tambah repository NodeSource
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs

# Verifikasi
node --version    # harus: v20.x.x
npm --version     # harus: >= 10
```

### Install PM2

```bash
sudo npm install -g pm2

# Verifikasi
pm2 --version
```

### Install dependencies project

```bash
cd ~/apex

# --omit=dev: skip devDependencies, lebih ringan di production
npm install --omit=dev
```

### Buat direktori yang diperlukan

```bash
mkdir -p ~/apex/data
mkdir -p ~/apex/logs
```

---

## 5. Konfigurasi .env

File `.env` **wajib dibuat manual** di VPS. Jangan copy dari lokal.

```bash
cd ~/apex
cp .env.example .env
nano .env
```

Isi semua nilai berikut:

```env
# ── Exchange Indodax ──────────────────────────────────────
# Dapatkan dari: indodax.com → Akun → API Management
#
# REKOMENDASI PERMISSION per FASE:
#   • Fase DRY-RUN     → centang HANYA "Get Info" (View saja).
#                        Bot tidak akan kirim order beneran apapun yang terjadi.
#                        Kalau ternyata DRY_RUN=false bug, order tetap REJECTED
#                        oleh Indodax karena tidak ada permission Trade.
#   • Fase LIVE        → centang "Get Info" + "Trade".
#                        JANGAN PERNAH centang "Withdraw" | bot tidak butuh
#                        dan kalau API leaked, attacker bisa tarik saldo.
#
# Workflow aman:
#   1. Buat API key dengan View saja → testing dry-run minimal 24-72 jam
#   2. Setelah yakin → BUAT API KEY BARU dengan View + Trade → ganti di .env
#   3. Revoke/delete API key lama (yang View-only)
INDODAX_API_KEY=isi_api_key_indodax
INDODAX_API_SECRET=isi_api_secret_indodax

# ── LLM (AI untuk analisis) ───────────────────────────────
# Daftar di: openrouter.ai → API Keys → Create Key
OPENROUTER_API_KEY=isi_openrouter_key

# ── Telegram (monitoring & kontrol via chat) ──────────────
# Cara dapat token: chat @BotFather → /newbot → salin token
# Cara dapat chat ID: chat @userinfobot → salin "Id"
TELEGRAM_BOT_TOKEN=isi_token_bot_telegram
TELEGRAM_CHAT_ID=isi_chat_id_kamu

# ── Safety ────────────────────────────────────────────────
# WAJIB true saat pertama kali! Ubah false setelah yakin semua oke.
DRY_RUN=true

# Batas rugi harian dalam IDR. Bot pause otomatis jika tercapai.
# Rekomendasi: 5-10% dari modal. Contoh modal 500rb → limit 50rb
DAILY_LOSS_LIMIT_IDR=50000

# Aktifkan scheduler di server.js (kalau pakai mode web:bot)
BOT_SCHEDULER=true

# ── Web Dashboard ─────────────────────────────────────────
# WAJIB ganti! Jangan biarkan default.
WEB_PASSWORD=password_kuat_di_sini

# Pilih salah satu skenario:
#   HOST=127.0.0.1  → hanya akses lokal, butuh SSH tunnel / nginx untuk akses luar
#   HOST=0.0.0.0    → terbuka ke publik, WAJIB pakai nginx + HTTPS + WEB_PASSWORD kuat
HOST=127.0.0.1
PORT=3000

# ── App ───────────────────────────────────────────────────
LOG_LEVEL=info
NODE_ENV=production
```

Setelah selesai edit, amankan file:
```bash
chmod 600 ~/apex/.env
```

---

## 6. Konfigurasi Bot (user-config.json)

Salin file contoh yang sudah berisi semua parameter lengkap:

```bash
cp ~/apex/user-config.example.json ~/apex/user-config.json
nano ~/apex/user-config.json
```

`user-config.example.json` berisi **semua key** yang tersedia, dikelompokkan per fungsi, dengan nilai yang sudah direkomendasikan. Sesuaikan bagian berikut sebelum menjalankan bot:

### Yang wajib disesuaikan

| Key | Keterangan |
|---|---|
| `maxDeploymentIDR` | Modal per posisi. Lihat tabel tier di bawah. |
| `minDeploymentIDR` | Batas bawah deploy (default 100k). |
| `maxPortfolioExposurePct` | Maks % equity yang boleh terbuka serentak. |
| `dailyLossLimitIDR` | Fallback kalau equity belum tercatat (startup pertama). |
| `blacklistPairs` | Sesuaikan dengan pair stablecoin yang ada di exchange. |

### Tier modal yang disarankan

| Modal | `maxDeploymentIDR` | `maxPortfolioExposurePct` | Risk/trade |
|---|---|---|---|
| ~Rp1,5 juta | 150.000 | 0.30 | ~0,4% |
| ~Rp3 juta *(default file)* | 400.000 | 0.40 | ~0,5% |
| ~Rp5 juta | 600.000 | 0.50 | ~0,5% |

> Nilai yang tidak ditulis di `user-config.json` otomatis pakai default dari `config.js`.
> Perubahan aktif dalam 5 detik — tidak perlu restart bot.
> Bisa juga diubah via Telegram `/setcfg KEY VALUE` atau CLI `apex config KEY VALUE`.

---

## 7. Jalankan dengan PM2

### Pertama kali: dry-run dulu

```bash
cd ~/apex

# Start dalam mode dry-run (tidak ada order nyata)
pm2 start ecosystem.config.js --only apex --env dry

# Pantau log secara realtime
pm2 logs apex --lines 50
```

Pastikan tidak ada error. Bot akan menampilkan banner startup dan log health check setiap jam.

**Test via Telegram:**
- Kirim `/status` → harus reply
- Kirim `/balance` → harus tampil saldo
- Kirim `/stats` → harus tampil statistik

### Setelah dry-run oke → go live

```bash
# Stop mode dry-run
pm2 stop apex

# Edit .env: ubah DRY_RUN=true menjadi DRY_RUN=false
nano ~/apex/.env

# Start mode live
pm2 start ecosystem.config.js --only apex

# Pantau beberapa menit pertama
pm2 logs apex --lines 100
```

### Auto-start saat VPS reboot

```bash
pm2 save
pm2 startup
# Jalankan perintah sudo yang muncul dari output pm2 startup
```

### Referensi perintah PM2

```bash
pm2 status              # lihat status semua app
pm2 logs apex           # log realtime (Ctrl+C untuk keluar)
pm2 logs apex --lines N # N baris log terakhir
pm2 restart apex        # restart bot
pm2 stop apex           # stop bot
pm2 delete apex         # hapus dari PM2
pm2 monit               # dashboard CPU/RAM interaktif
pm2 flush               # hapus semua log PM2
```

---

## 8. Akses Dashboard dari Luar VPS

Ada **2 cara** mengakses dashboard dari luar VPS | pilih sesuai kebutuhan:

| Pilihan | Cara | Akses | Risiko |
|---|---|---|---|
| **A. SSH Tunnel (Recommended)** | Termius / OpenSSH | Hanya dari device yang punya akses SSH | Aman, port tidak terbuka publik |
| **B. Nginx + HTTPS** | Public via domain | Siapapun dari internet | Perlu domain + HTTPS + password kuat |

### Pilihan A | SSH Tunnel via Termius (Recommended)

#### Konsep SSH Tunnel

SSH Tunnel adalah "terowongan" terenkripsi dari device kamu ke VPS:

```
[Device Anda]                            [VPS]
  Browser                                  Web UI bot
    │                                      (port 3000, local only)
    ▼                                          ▲
  localhost:3000  ◄─── SSH Tunnel ───►  127.0.0.1:3000
                  (terenkripsi via SSH)
```

Kamu buka `http://localhost:3000` di browser HP/laptop, tapi yang dilayani sebenarnya adalah bot di VPS | request melewati koneksi SSH yang aman. Dari sisi internet, tidak ada port 3000 yang terbuka.

#### Setup di VPS (sekali saja)

Cukup pastikan `HOST=127.0.0.1` di `.env`:

```env
HOST=127.0.0.1
PORT=3000
WEB_PASSWORD=password_kuat_disini
```

Port 3000 **TIDAK perlu** dibuka di `ufw` firewall. Bot hanya mendengar dari localhost VPS | request dari internet langsung ditolak.

#### Setup di Termius (HP / laptop)

**1. Install Termius** dari App Store / Play Store / [termius.com](https://termius.com) (free tier cukup).

**2. Tambah host VPS** (sekali saja):
- Termius → **+ New Host**
- Address: `ip-vps-anda`
- Username: `user-ssh-anda`
- Password atau SSH Key

**3. Tambah Port Forwarding rule** di host yang sudah dibuat:
- Tap host → **Edit**
- Scroll ke **Port Forwarding** (atau **Tunnels**)
- **+ Add Rule**:
  ```
  Type:        Local
  Bind:        127.0.0.1
  Port:        3000          ← port di device Anda
  Destination: 127.0.0.1
  Port:        3000          ← port di VPS
  Label:       APEX Web UI   (opsional)
  ```
- **Save**

**4. Connect ke VPS** seperti biasa via Termius (tap host → Connect).

**5. Buka dashboard** | selama session SSH aktif, buka browser HP/laptop:
```
http://localhost:3000
```
Masukkan `WEB_PASSWORD`. Dashboard akan jalan sama persis seperti diakses dari VPS.

#### Tips Termius

| Skenario | Cara |
|---|---|
| Tunnel aktif terus tanpa buka SSH session | Termius PRO punya fitur "Background Tunnels" (berbayar). Free: tunnel hanya hidup selama session SSH terbuka. |
| Banyak device (HP + laptop) | Tambah host yang sama di semua device dengan rule yang sama. Setiap device punya tunnel sendiri. |
| Mau port lain di device (kalau 3000 dipakai) | Ubah Bind Port di Termius, contoh `8080`. Browser jadi `http://localhost:8080`. Bot di VPS tetap di 3000. |
| Akses bot logs cepat tanpa browser | SSH ke VPS → `pm2 logs apex` |

#### Keuntungan dibanding nginx publik

- ✅ Port 3000 VPS **tidak terbuka** ke publik | port scan tidak menemukan apapun
- ✅ Koneksi otomatis terenkripsi via SSH (tidak butuh setup HTTPS/Certbot)
- ✅ Bisa diakses dari mana saja yang ada internet (HP / laptop / tablet / cafe wifi)
- ✅ Tidak perlu domain, IP statis, atau DNS
- ✅ Tidak perlu pasang Nginx + Certbot
- ✅ Tetap aman kalau VPS belum punya domain

#### Alternatif: OpenSSH (Linux / Mac / Windows PowerShell)

Kalau tidak mau pakai Termius:

```bash
# Buka terminal di device lokal
ssh -L 3000:127.0.0.1:3000 user@ip-vps

# Jangan tutup terminal | biarkan terbuka selama mau akses dashboard
# Lalu buka http://localhost:3000 di browser lokal
```

Untuk Windows 10/11, OpenSSH sudah built-in di PowerShell | perintah sama persis.

#### Troubleshooting

| Masalah | Solusi |
|---|---|
| `http://localhost:3000` → "Connection refused" | Pastikan Termius SSH session AKTIF dan tunnel rule sudah ON di host config |
| `http://localhost:3000` → "Authentication required" | Normal | masukkan `WEB_PASSWORD` dari `.env` VPS |
| Port 3000 sudah dipakai aplikasi lain di device | Ubah Bind Port di Termius (mis: 8080) → akses `http://localhost:8080` |
| Tunnel mati tiap kali HP locked | Termius free: normal. Reconnect saat butuh, atau upgrade PRO untuk background tunnel |
| Mau akses dari banyak HP / shared dengan tim | Pertimbangkan Pilihan B (Nginx publik) | tunnel personal tidak scalable |

### Pilihan B | Nginx Reverse Proxy + HTTPS

Pakai ini kalau **butuh akses publik permanen** (misal untuk monitor tim atau dari banyak device tanpa setup tunnel).

Set `HOST=0.0.0.0` di `.env`. Pastikan `WEB_PASSWORD` sangat kuat. Lanjut ke section berikutnya untuk setup Nginx + Certbot.

---

## 9. Nginx Reverse Proxy + HTTPS

Agar dashboard bisa diakses via `https://domain.kamu.com` (port 443).

### Install Nginx

```bash
sudo apt install -y nginx
sudo systemctl enable nginx
```

### Buat konfigurasi site

```bash
sudo nano /etc/nginx/sites-available/apex
```

Isi dengan:

```nginx
server {
    listen 80;
    server_name ip-atau-domain-vps-kamu;

    # Keamanan dasar
    add_header X-Frame-Options "SAMEORIGIN";
    add_header X-Content-Type-Options "nosniff";

    location / {
        proxy_pass         http://127.0.0.1:3000;
        proxy_http_version 1.1;

        proxy_set_header   Upgrade    $http_upgrade;
        proxy_set_header   Connection 'upgrade';
        proxy_set_header   Host       $host;
        proxy_set_header   X-Real-IP  $remote_addr;
        proxy_set_header   X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_cache_bypass $http_upgrade;

        # Timeout lebih panjang untuk streaming/SSE jika ada
        proxy_read_timeout 300s;
    }
}
```

### Aktifkan dan reload

```bash
sudo ln -s /etc/nginx/sites-available/apex /etc/nginx/sites-enabled/
sudo nginx -t                      # test konfigurasi
sudo systemctl reload nginx        # apply
```

Dashboard sekarang bisa diakses di `http://ip-vps`.

### HTTPS via Certbot (Let's Encrypt, gratis)

Wajib kalau punya domain.

```bash
sudo apt install -y certbot python3-certbot-nginx

# Ganti domain.kamu.com dengan domain asli
sudo certbot --nginx -d domain.kamu.com

# Verifikasi auto-renewal
sudo certbot renew --dry-run
```

Setelah ini dashboard bisa diakses via `https://domain.kamu.com` dengan sertifikat SSL.

---

## 10. Security Hardening

### Firewall

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
# Port 3000 TIDAK perlu dibuka | nginx yang forward
sudo ufw enable
sudo ufw status
```

### Indodax API Key

**Defense-in-depth: permission sesuai fase**

| Fase | Get Info | Trade | Withdraw |
|---|---|---|---|
| **DRY-RUN testing** | ✅ Wajib | ❌ Mati | ❌ Mati |
| **LIVE trading** | ✅ Wajib | ✅ Wajib | ❌ JANGAN PERNAH |

Saat dry-run, kalau API key tidak punya permission Trade, **mustahil** ada order beneran walau bug terjadi | exchange akan REJECT request. Ini layer keamanan ekstra di luar `DRY_RUN=true` flag.

**Cara migrasi dari dry-run ke live (paling aman):**
1. Login Indodax → API Management
2. **Buat API key baru** dengan permission: Get Info + Trade
3. Ganti `INDODAX_API_KEY` & `INDODAX_API_SECRET` di `.env` VPS
4. Set `DRY_RUN=false`, restart bot
5. Setelah live trading berjalan stabil, **revoke/delete** API key lama (yang View-only)

**Tambahan keamanan:** kalau Indodax support IP Whitelist, isi dengan IP VPS kamu. API key tidak akan jalan dari IP lain walaupun keynya bocor.

### Proteksi file sensitif

```bash
chmod 600 ~/apex/.env
chmod 600 ~/apex/user-config.json
chmod 700 ~/apex/data
```

---

## 11. Operasional Harian

### Monitoring via Telegram

| Perintah | Fungsi |
|----------|--------|
| `/status`  | Lihat posisi aktif + P&L realtime |
| `/balance` | Lihat saldo IDR dan koin |
| `/stats`   | Statistik trading (win rate, total P&L) |
| `/pause`   | Pause bot sementara (tidak ada entry baru) |
| `/resume`  | Resume bot |
| `/screen`  | Jalankan screener manual sekarang |
| `/manage`  | Jalankan manager manual sekarang |

### Monitoring via dashboard web

Buka `https://domain-atau-ip-vps` di browser. Login dengan `WEB_PASSWORD` yang sudah diset di `.env`.

### Cek log

```bash
# Log realtime
pm2 logs apex

# 100 baris terakhir
pm2 logs apex --lines 100

# Log file langsung
tail -f ~/apex/logs/apex.log
tail -f ~/apex/logs/pm2-error.log
```

### Backup manual

```bash
cd ~/apex
node scripts/backup.js

# Hasil backup ada di: ~/apex/data/backups/
ls -la ~/apex/data/backups/
```

Backup otomatis berjalan setiap hari jam 00:00 via cron internal bot.

---

## 12. Update Bot

### Cara A | Otomatis (Recommended)

```bash
cd ~/apex
npm run update
```

Script otomatis:
1. **Backup** data & config sebelum apapun diubah
2. **`git pull`** ambil kode terbaru
3. **`npm install`** dependencies baru (jika ada)
4. **Migrasi schema** otomatis (kalau ada perubahan SQLite/JSON struct)
5. **Restart PM2** (kalau bot sedang berjalan)

File yang **tidak pernah ditimpa** update: `.env`, `user-config.json`, `data/`, `logs/`, `backups/`

### Cara B | Manual

```bash
cd ~/apex
git pull
npm install --omit=dev
pm2 restart apex
pm2 logs apex --lines 30   # verifikasi tidak ada error
```

> Jika ada perubahan `.env.example` saat update, cek apakah ada key baru yang perlu ditambahkan ke `.env`.

### Rollback jika update bermasalah

```bash
npm run backup -- list                # lihat daftar backup
npm run backup -- restore <nama>      # restore dari snapshot sebelumnya
pm2 restart apex
```

---

## 13. Checklist Go Live

Lakukan secara berurutan:

```
PERSIAPAN
[ ] VPS sudah di-setup, Node.js 20 terinstall
[ ] npm install --omit=dev selesai tanpa error
[ ] .env sudah diisi semua nilai (API key, token, password)
[ ] user-config.json sudah disesuaikan dengan modal

DRY-RUN VERIFICATION
[ ] API key Indodax saat ini: VIEW-ONLY (Get Info saja, tanpa Trade)
[ ] pm2 start ... --env dry berhasil
[ ] Banner startup tampil di log tanpa error
[ ] /balance di Telegram reply dengan saldo benar
[ ] /status di Telegram reply normal
[ ] Screener jalan minimal 1 siklus (cek log "[scheduler] Menjalankan SCREENER")
[ ] Dry-run berjalan minimal 24-72 jam tanpa crash

SECURITY
[ ] WEB_PASSWORD sudah diganti dari default
[ ] chmod 600 .env sudah dijalankan
[ ] Firewall (ufw) sudah aktif
[ ] HOST=127.0.0.1 (akses via SSH tunnel) ATAU nginx + HTTPS sudah terpasang
[ ] Port 3000 tidak terbuka dari luar (hanya lokal atau via nginx)

GO LIVE
[ ] Buat API KEY BARU di Indodax dengan: Get Info + Trade (TANPA Withdraw)
[ ] Update INDODAX_API_KEY & INDODAX_API_SECRET di .env dengan key baru
[ ] DRY_RUN=false di .env
[ ] pm2 restart apex
[ ] Pantau log 15 menit pertama: tidak ada error fatal
[ ] Verifikasi 1 trade kecil berjalan normal (entry + exit)
[ ] pm2 save + pm2 startup sudah dijalankan
[ ] Test /balance dan /status sekali lagi
[ ] Revoke API key lama (yang VIEW-only)
```

---

## 14. Troubleshooting

### Bot crash terus / restart loop

```bash
pm2 logs apex --lines 50   # lihat pesan error
```

Kemungkinan penyebab:
- **API key salah** → cek `.env`, pastikan tidak ada spasi atau karakter ekstra
- **Saldo tidak cukup** → cek `minBalanceReserve` di `user-config.json`
- **Module missing** → jalankan ulang `npm install --omit=dev`

### Telegram tidak merespons

1. Pastikan `TELEGRAM_BOT_TOKEN` dan `TELEGRAM_CHAT_ID` benar di `.env`
2. Cek log: `pm2 logs apex | grep telegram`
3. Pastikan bot sudah di-start di BotFather (`/start` ke bot kamu)

### Dashboard web tidak bisa diakses

```bash
# Cek apakah bot berjalan
pm2 status

# Cek apakah port 3000 listen
ss -tlnp | grep 3000

# Cek nginx
sudo nginx -t
sudo systemctl status nginx
```

### Memory terus naik

PM2 sudah dikonfigurasi restart otomatis jika melebihi 400MB:
```js
max_memory_restart: '400M'
```

Jika sering restart karena memory, naikkan batas atau investigasi leak:
```bash
pm2 monit   # pantau penggunaan RAM realtime
```

### Reset state (posisi/cooldown kacau)

```bash
pm2 stop apex

# Backup dulu
cp ~/apex/data/state.json ~/apex/data/state.json.bak

# Reset state
echo '{"positions":[],"cooldowns":{},"sessionLocks":[]}' > ~/apex/data/state.json

pm2 start apex
```

> **Hati-hati:** reset state berarti bot tidak tahu ada posisi terbuka. Pastikan semua order di Indodax sudah bersih sebelum reset.

---

*Dokumen ini dibuat untuk APEX CEX Bot. Perbarui jika ada perubahan konfigurasi atau dependensi.*
