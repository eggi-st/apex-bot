# PRD — APEX CEX Trading Bot
**Version:** 0.1.0  
**Status:** Draft  
**Tanggal:** 2026-05-12

---

## 1. Ringkasan Eksekutif

APEX adalah autonomous AI-powered trading bot untuk Centralized Exchange (CEX) yang terinspirasi dari arsitektur Meridian. Bot ini menggunakan LLM sebagai otak keputusan dengan ReAct loop, dilengkapi sistem pembelajaran adaptif, manajemen risiko berlapis, dan multi-interface access.

**Tagline:** *"Bukan bot yang buta angka — tapi agent yang berpikir."*

---

## 2. Masalah yang Diselesaikan

| Masalah | Solusi APEX |
|---|---|
| Trading manual melelahkan, 24/7 tidak mungkin | Bot jalan otomatis di VPS |
| Bot sederhana tidak adaptif terhadap kondisi market | LLM evaluasi konteks sebelum keputusan |
| Susah tahu kenapa bot ambil keputusan tertentu | Decision log transparan setiap aksi |
| Parameter statik tidak berkembang | Learning system evolusi threshold otomatis |
| Tidak tahu kalau posisi rugi besar | Telegram notifikasi real-time |

---

## 3. Target Pengguna

- Pemula kripto yang ingin belajar trading otomatis
- Trader aktif yang ingin automate strategi sendiri
- Developer yang ingin eksplorasi LLM + trading

---

## 4. Ruang Lingkup (Scope)

### Exchange yang Didukung (Phase 1)
- **Indodax** (primary — target utama)
- **Pintu** (phase 2)
- **Tokocrypto** (phase 2)

### Aset yang Didukung (Phase 1)
- BTC/IDR
- ETH/IDR
- SOL/IDR
- BNB/IDR
- Pasangan mayor lainnya di Indodax

---

## 5. Fitur Utama

### 5.1 ReAct Agent Loop
Bot berpikir dalam siklus: **Observe → Reason → Act → Learn**

- Setiap siklus, LLM menerima state portfolio + kondisi market + pelajaran historis
- LLM memilih tool yang tepat (beli, jual, hold, analisa)
- Maksimal 15 iterasi per siklus
- Fallback ke model gratis jika provider error

### 5.2 Market Screener
- Scan semua pair aktif di exchange
- Filter berdasarkan volume 24h, spread, volatilitas
- Scoring formula untuk ranking pair terbaik
- Deteksi momentum dan trend awal

### 5.3 Position Manager
- Monitor semua open order / posisi aktif setiap 5 menit
- Cek 5 kondisi exit deterministik sebelum panggil LLM:
  1. Stop loss tercapai
  2. Take profit tercapai
  3. Trailing take profit terpicu
  4. Durasi hold melebihi batas
  5. Volume/likuiditas pair turun drastis
- Eksekusi exit otomatis tanpa intervensi

### 5.4 Learning System
- Setiap trade yang selesai dianalisis dan dikategorikan: **profit / breakeven / loss**
- Generate pelajaran teks dari pola yang ditemukan
- Setiap 5 trade selesai → evolusi parameter screening otomatis
- Perubahan threshold dibatasi max 20% per langkah
- 3-tier lesson retrieval: pinned → role-matched → recent

### 5.5 Risk Management
- Hard limit jumlah posisi aktif (default: 3)
- Hard limit modal per posisi (default: Rp 100.000)
- Minimum saldo cadangan wajib dijaga
- Validasi semua kondisi sebelum eksekusi order
- Dry-run mode untuk simulasi tanpa order nyata

### 5.6 Decision Logging
- Setiap keputusan direkam: pair, aksi, reasoning, alternatif yang ditolak
- Simpan 100 keputusan terakhir
- Export ke JSON untuk analisis

### 5.7 Telegram Interface
- Notifikasi: buy, sell, stop loss, take profit, error
- Kontrol: `/status`, `/pause`, `/resume`, `/balance`, `/positions`
- Laporan harian otomatis (P&L, trade count, win rate)

### 5.8 CLI Interface
- `apex status` — lihat posisi aktif
- `apex run` — jalankan satu siklus manual
- `apex dry-run` — simulasi tanpa eksekusi
- `apex history` — lihat decision log
- `apex config set <key> <value>` — ubah konfigurasi

---

## 6. Yang Tidak Ada di Scope (Non-Goals)

- ❌ Leverage / margin trading
- ❌ Futures / derivatives
- ❌ High-frequency trading (HFT)
- ❌ Arbitrase antar exchange (Phase 1)
- ❌ DEX / on-chain trading
- ❌ Web dashboard (Phase 1, bisa Phase 3)

---

## 7. Metrik Keberhasilan

| Metrik | Target |
|---|---|
| Win rate minimum | >50% trade profit |
| Max drawdown | <20% dari modal awal |
| Uptime bot | >99% |
| Waktu respons eksekusi | <3 detik dari keputusan ke order |
| Decision log accuracy | 100% (tidak ada keputusan tanpa log) |

---

## 8. Strategi Trading yang Didukung

### 8.1 DCA Intelligent
Bukan DCA buta — LLM evaluasi kondisi dulu:
- RSI oversold + volume naik → beli
- Harga di atas MA50 → skip

### 8.2 Grid Trading AI
- LLM tentukan range grid berdasarkan volatilitas terkini
- Otomatis sesuaikan grid jika range terlampaui

### 8.3 Trend Following
- Screener deteksi pair dengan momentum kuat
- Entry di pullback
- Exit trailing atau di tanda reversal

### 8.4 Mean Reversion
- Identifikasi pair yang overbought/oversold
- Entry saat harga jauh dari rata-rata historis
- Exit saat kembali ke mean

---

## 9. Roadmap

### Phase 1 — MVP (4-6 minggu)
- [ ] Integrasi Indodax API (baca + tulis)
- [ ] ReAct agent loop dasar
- [ ] 1 strategi (DCA Intelligent)
- [ ] Stop loss / take profit
- [ ] Telegram notifikasi
- [ ] Dry-run mode
- [ ] Decision logging

### Phase 2 — Smarter (4 minggu)
- [ ] Learning system
- [ ] Market screener dengan scoring
- [ ] Technical indicators (RSI, MA, BB)
- [ ] Grid trading strategy
- [ ] CLI lengkap
- [ ] Multi-pair support

### Phase 3 — Scale (ongoing)
- [ ] Tambah exchange (Pintu, Tokocrypto)
- [ ] Web dashboard
- [ ] Backtesting engine
- [ ] Multi-user support
- [ ] Arbitrase antar exchange

---

## 10. Risiko

| Risiko | Mitigasi |
|---|---|
| API Indodax down | Retry logic + notifikasi |
| LLM keputusan salah | Safety gates + hard limits |
| Modal habis karena bug | Dry-run mandatory sebelum live |
| API key dicuri | Enkripsi .env + VPS security |
| Market crash tiba-tiba | Stop loss wajib di semua posisi |
