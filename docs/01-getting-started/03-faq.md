# FAQ — Pertanyaan yang Sering Ditanya

---

## Umum

### Apa itu APEX Bot?

APEX Bot adalah bot trading otomatis untuk exchange Indodax (pasar IDR). Bot menggunakan AI (LLM) untuk keputusan entry dan exit, digabungkan dengan sistem rule engine teknikal, circuit breaker berlapis, dan adaptive learning dari histori trade.

### Apakah bot ini profitable?

Tidak ada jaminan profit. Bot dirancang untuk:
- Mengurangi keputusan emosional
- Menegakkan disiplin SL/TP secara konsisten
- Belajar dari histori trade sendiri (adaptive)

Performa aktual tergantung kondisi pasar, konfigurasi risiko, dan modal yang digunakan.

### Berapa modal minimum yang disarankan?

| Modal | Keterangan |
|---|---|
| **< Rp 1 juta** | Terlalu kecil — fee makan profit, sizing tidak efektif |
| **Rp 1,5–2 juta** | Starter — `maxDeploymentIDR=150000`, exposure 30% |
| **Rp 3 juta** | Standard — nilai default `user-config.example.json` |
| **Rp 5 juta+** | Comfortable — bisa naikkan deployment dan exposure |

### Apakah harus online terus?

Bot perlu berjalan 24/7 untuk efektif — siklus screener setiap 15 menit dan manager setiap 1 menit. Direkomendasikan deploy ke VPS, bukan di komputer lokal.

---

## Konfigurasi

### Apa bedanya `.env` dan `user-config.json`?

| File | Isi | Kapan Diubah |
|---|---|---|
| `.env` | Credential & infrastruktur (API key, token, password, port) | Saat setup awal atau ganti credential |
| `user-config.json` | Parameter trading (SL, TP, sizing, filter) | Kapan saja — berlaku dalam 5 detik tanpa restart |

### Kenapa ada begitu banyak parameter di `user-config.json`?

Sebagian besar sudah punya nilai default yang baik. Kamu hanya perlu menyesuaikan:
- `maxDeploymentIDR` — modal per posisi (sesuai equity)
- `maxPortfolioExposurePct` — total exposure maksimum
- `blacklistPairs` — pair stablecoin yang tidak mau di-trade

Sisanya bisa dibiarkan default dulu.

### Bagaimana cara ubah config tanpa restart bot?

Ada 3 cara:
```bash
# Via CLI
apex config maxDeploymentIDR 300000

# Via Telegram
/setcfg maxDeploymentIDR 300000

# Edit langsung file (berlaku dalam 5 detik)
nano ~/apex/user-config.json
```

### Apa itu `exitStrategyMode: per_category`?

Bot mengkategorikan pair menjadi: `large_cap`, `mid_cap`, `small_cap`, `memecoin`. Dengan mode `per_category`, setiap kategori punya profil SL/TP/Ladder yang berbeda — misalnya memecoin punya SL lebih lebar (-6%) dan TP lebih tinggi (30%) dibanding large_cap (-3%, 8%).

---

## LLM & AI

### LLM provider mana yang direkomendasikan?

| Provider | Biaya | Kualitas |
|---|---|---|
| **SumoPod** | Berbayar | Stabil, latensi rendah, direkomendasikan untuk production |
| **OpenRouter (free models)** | Gratis | Cukup untuk testing, tapi rate limit dan model bisa berubah |
| **LM Studio** | Gratis (lokal) | Tidak butuh internet, tapi butuh hardware memadai |

### Berapa biaya API LLM per bulan?

Estimasi dengan SumoPod/OpenRouter berbayar: **Rp 15.000–50.000/bulan** tergantung jumlah posisi aktif dan frekuensi screener. Model gratis di OpenRouter tidak dikenakan biaya.

### Apa yang terjadi jika LLM error atau tidak tersedia?

Bot punya fallback mechanism:
1. Model utama error → coba `fallbackModel`
2. Semua LLM gagal → bot skip siklus tersebut, coba lagi di siklus berikutnya
3. Bot tidak crash karena LLM down

---

## Circuit Breaker & Risiko

### Bot tiba-tiba berhenti entry — kenapa?

Ada 5 kemungkinan:
1. **Daily Loss Limit** — kerugian hari ini sudah melebihi batas. Reset otomatis tengah malam
2. **Equity Curve** — drawdown dari peak melebihi `equityCurveDrawdownLimit`. Reset manual via `apex equity reset`
3. **SL Guard** — kena SL >= 3x dalam 1 jam. Reset otomatis setelah window berlalu
4. **Market Health < 40** — pasar dinilai terlalu buruk. Resume otomatis saat skor naik
5. **Bot Pause** — dipaused manual via `/pause`. Resume via `/resume`

Cek status via Telegram `/circuit`.

### Apakah bot bisa rugi lebih dari SL yang diset?

Dalam kondisi normal, tidak. SL ditegakkan oleh manager dan exit poller secara real-time. Namun ada risiko slippage — harga eksekusi bisa sedikit berbeda dari harga SL jika pasar bergerak cepat atau likuiditas tipis.

### Apa itu `equityBasedSizing`?

Jika aktif (`true`), ukuran posisi dihitung otomatis:
```
deploy = equity × riskPerTradePct / abs(SL%)
```
Contoh: equity Rp 3 juta, risk 1%, SL -10% → deploy = 3.000.000 × 0.01 / 0.10 = Rp 300.000 per posisi.

Hasil ini masih di-clamp oleh `minDeploymentIDR` dan `maxDeploymentIDR`.

---

## Keamanan

### Apa yang terjadi jika API key Indodax bocor?

Jika kamu mengikuti setup yang direkomendasikan:
- API key **tidak punya permission Withdraw** → attacker tidak bisa tarik saldo
- Bot hanya butuh permission: Get Info + Trade
- Segera revoke key yang bocor di dashboard Indodax

### Apakah aman menyimpan API key di `.env`?

Ya, selama:
- File `.env` tidak di-commit ke git (sudah ada di `.gitignore`)
- `chmod 600 .env` dijalankan di VPS
- VPS tidak dibagikan aksesnya ke orang lain

### Kenapa ada `start.sh` dan `update.sh`?

Git clone tidak menyimpan file permission. Di Linux, file baru default ke `644` (bisa dibaca semua user di server). Kedua script memastikan `chmod 600 .env` dijalankan otomatis setiap kali bot distart atau diupdate.

---

## Operasional

### Bagaimana cara reset posisi jika state kacau?

```bash
pm2 stop apex

# Backup dulu
cp ~/apex/data/state.json ~/apex/data/state.json.bak

# Reset state
echo '{"positions":[],"cooldowns":{},"sessionLocks":[]}' > ~/apex/data/state.json

pm2 start apex
```

**Pastikan semua order di Indodax sudah bersih sebelum reset.**

### Bagaimana cara lihat kenapa suatu pair tidak di-entry?

```bash
# Jalankan screener manual dengan output verbose
apex screen --verbose

# Atau via Telegram
/screen
```

Lihat `/decisions` di Telegram untuk riwayat keputusan screener termasuk alasan veto.

### Bot tidak pernah entry sama sekali — kenapa?

Kemungkinan:
- `minEntryScore` terlalu tinggi — coba turunkan ke 4
- `minVolume24hIDR` terlalu tinggi — pasar sepi
- Semua pair dalam cooldown
- Market Health < 40 (Pause mode)
- Jam masuk terblokir di `noEntryHoursWIB`

Cek log screener untuk alasan spesifik.

### Bagaimana cara update bot ke versi terbaru?

```bash
cd ~/apex
./update.sh
```

Script otomatis backup data, pull kode terbaru, install dependencies, dan restart bot. Lihat [Upgrade Guide](../02-deployment/04-upgrade-guide.md) untuk detail lengkap.
