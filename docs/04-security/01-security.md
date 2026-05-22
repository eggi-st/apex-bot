# Security Guide — Keamanan APEX Bot

Panduan keamanan untuk melindungi modal, API key, dan akses server.

---

## Prinsip Dasar

1. **Least privilege** — API key hanya punya permission yang dibutuhkan, tidak lebih
2. **Defense in depth** — lapisan keamanan berlapis, bukan satu titik perlindungan
3. **Secrets di luar repo** — `.env` tidak pernah masuk git
4. **Akses minimal** — dashboard tidak terbuka ke publik tanpa perlu

---

## API Key Indodax

### Permission yang Benar

| Fase | Get Info | Trade | Withdraw |
|---|---|---|---|
| **Dry-run** | ✅ | ❌ | ❌ |
| **Live trading** | ✅ | ✅ | ❌ **JANGAN PERNAH** |

Kenapa **Withdraw tidak boleh diaktifkan**:
- Bot tidak butuh permission Withdraw untuk trading
- Jika API key bocor, attacker tidak bisa menarik saldo ke wallet mereka
- Ini adalah layer keamanan paling penting

### IP Whitelist (Sangat Direkomendasikan)

Jika Indodax mendukung IP whitelist pada API key:
1. Login Indodax → API Management → edit API key
2. Isi IP Whitelist dengan IP VPS kamu
3. API key tidak akan berfungsi dari IP lain, bahkan jika keynya bocor

Cara cek IP VPS:
```bash
curl ifconfig.me
```

### Rotasi API Key

Ganti API key secara berkala atau segera setelah:
- Ada indikasi key bocor
- Berganti VPS atau server
- Setelah periode dry-run selesai (buat key baru untuk live)

Cara rotasi aman:
1. Buat API key **baru** di Indodax dengan permission yang diperlukan
2. Update `.env` di VPS dengan key baru
3. Restart bot dan verifikasi normal
4. **Delete/revoke** key lama

---

## File Sensitif

### `.env`

File ini berisi semua credential. Jangan pernah:
- Di-commit ke git
- Di-share via chat, email, atau screenshot
- Dibiarkan dengan permission default (644)

```bash
# Set permission hanya bisa dibaca owner
chmod 600 ~/apex/.env

# Verifikasi
ls -la ~/apex/.env
# Harus tampil: -rw------- (bukan -rw-r--r--)
```

### `user-config.json`

Tidak berisi credential tapi berisi parameter trading sensitif:

```bash
chmod 600 ~/apex/user-config.json
```

### `data/`

Berisi state posisi, lessons, dan database trading:

```bash
chmod 700 ~/apex/data
```

### Script Otomatis

`start.sh` dan `update.sh` sudah menjalankan `chmod 600 .env` otomatis. Gunakan selalu kedua script ini daripada perintah manual.

---

## Web Dashboard

### Konfigurasi Aman Default

```env
HOST=127.0.0.1    # hanya akses dari localhost VPS
PORT=3000
WEB_PASSWORD=password_kuat_minimal_16_karakter
```

Dengan `HOST=127.0.0.1`, port 3000 **tidak terbuka ke internet**. Akses dari luar hanya bisa via SSH tunnel.

### Password yang Kuat

`WEB_PASSWORD` harus:
- Minimal 12 karakter
- Kombinasi huruf besar, kecil, angka, simbol
- Unik (tidak dipakai di tempat lain)

Contoh generate password:
```bash
openssl rand -base64 16
```

### Akses dari Luar VPS

Pilihan A (Direkomendasikan): **SSH Tunnel**
```bash
# Di device lokal
ssh -L 3000:127.0.0.1:3000 user@ip-vps
# Buka http://localhost:3000 di browser
```

Pilihan B: **Nginx + HTTPS** — lihat [Deployment Guide](../02-deployment/01-deployment.md#9-nginx-reverse-proxy--https)

---

## VPS Hardening

### Firewall

```bash
# Allow hanya SSH, HTTP, HTTPS
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp     # hanya jika pakai nginx
sudo ufw allow 443/tcp    # hanya jika pakai nginx + HTTPS
sudo ufw enable
sudo ufw status
```

Port 3000 **tidak perlu** dibuka — nginx yang forward, atau akses via SSH tunnel.

### SSH Key Authentication (Rekomendasi)

Login SSH dengan key lebih aman dari password:

```bash
# Di komputer lokal — generate key pair (jika belum punya)
ssh-keygen -t ed25519 -C "apex-bot-vps"

# Copy public key ke VPS
ssh-copy-id user@ip-vps

# Test login dengan key
ssh user@ip-vps
```

Setelah key berfungsi, nonaktifkan password login di VPS:
```bash
sudo nano /etc/ssh/sshd_config
# Set: PasswordAuthentication no
sudo systemctl restart sshd
```

### Update Sistem

```bash
sudo apt update && sudo apt upgrade -y
```

Lakukan update berkala untuk patch keamanan sistem operasi.

---

## .gitignore — Pastikan Secrets Tidak Ter-commit

Cek `.gitignore` sudah mengecualikan:

```gitignore
.env
user-config.json
data/
logs/
backups/
node_modules/
*.log
```

Verifikasi tidak ada file sensitif yang ter-track:
```bash
git status        # tidak boleh tampilkan .env atau user-config.json
git ls-files | grep .env   # harus kosong
```

Jika `.env` sudah terlanjur di-commit:
```bash
git rm --cached .env
git commit -m "remove .env from tracking"
# Tambahkan .env ke .gitignore jika belum ada
```

> **Penting:** Meskipun sudah dihapus dari tracking, history git masih menyimpannya. Jika ini terjadi, anggap key tersebut sudah bocor dan rotasi semua credential.

---

## Checklist Keamanan

```
CREDENTIAL
[ ] API key Indodax tanpa permission Withdraw
[ ] IP Whitelist diisi dengan IP VPS (jika tersedia)
[ ] WEB_PASSWORD sudah diganti dari default — minimal 12 karakter
[ ] LLM API key hanya dipakai di satu tempat (tidak dishare)

FILE PERMISSION
[ ] chmod 600 .env
[ ] chmod 600 user-config.json
[ ] chmod 700 data/

NETWORK
[ ] HOST=127.0.0.1 di .env (bukan 0.0.0.0 kecuali sudah ada nginx)
[ ] Firewall (ufw) aktif
[ ] Port 3000 tidak terbuka ke publik

GIT
[ ] .env ada di .gitignore
[ ] git status tidak tampilkan .env atau user-config.json
[ ] Tidak ada credential hardcoded di kode

VPS
[ ] SSH key authentication aktif
[ ] Password SSH login dinonaktifkan (opsional tapi direkomendasikan)
[ ] Sistem operasi up to date
```

---

## Jika API Key Bocor

Lakukan langkah berikut **segera**:

1. **Login Indodax** → API Management → **Delete** API key yang bocor
2. Cek histori order di Indodax — ada transaksi yang tidak kamu lakukan?
3. Buat API key baru dengan permission yang benar
4. Update `.env` di VPS dengan key baru
5. Restart bot
6. Investigasi bagaimana key bisa bocor (screenshot, commit, shared terminal, dll)

Jika ada kerugian akibat key bocor:
- Indodax tidak menanggung kerugian akibat kebocoran API key oleh pengguna
- Pastikan permission **Withdraw selalu nonaktif** untuk meminimalisir damage
