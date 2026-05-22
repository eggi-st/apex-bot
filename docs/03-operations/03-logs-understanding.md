# Logs Understanding — Cara Membaca Log Bot

Panduan memahami format log APEX Bot, level log, dan contoh log normal vs bermasalah.

---

## Cara Akses Log

```bash
# Realtime (Ctrl+C untuk keluar)
pm2 logs apex

# N baris terakhir
pm2 logs apex --lines 100

# File langsung
tail -f ~/apex/logs/apex.log
tail -f ~/apex/logs/pm2-error.log

# Via Telegram
/log        # 20 baris terakhir
/log 50     # 50 baris terakhir
```

---

## Format Log

Setiap baris log mengikuti format:

```
YYYY-MM-DDTHH:MM:SS.mmmZ [LEVEL] [TAG] pesan
```

Contoh:
```
2026-05-22T03:15:00.123Z [info]  [scheduler] Menjalankan SCREENER cycle #142
2026-05-22T03:15:01.456Z [info]  [screening] Kandidat: SOL/IDR skor 8/15
2026-05-22T03:15:02.789Z [info]  [executor]  BELI SOL/IDR Rp 87.500 @ 1.511.000
```

---

## Level Log

| Level | Warna | Keterangan |
|---|---|---|
| `debug` | Abu | Detail internal — hanya aktif jika `LOG_LEVEL=debug` |
| `info` | Putih | Aktivitas normal bot |
| `warn` | Kuning | Kondisi tidak ideal tapi bot masih jalan |
| `error` | Merah | Error yang perlu diperhatikan |

---

## Tag Utama

| Tag | Modul | Keterangan |
|---|---|---|
| `[scheduler]` | scheduler.js | Siklus screener, manager, cron jobs |
| `[screening]` | screening.js | Hasil scan pair, scoring, filter |
| `[executor]` | executor.js | Validasi gate, eksekusi order buy/sell |
| `[manager]` | agent.js | Monitoring posisi aktif, keputusan exit |
| `[agent]` | agent.js | LLM agentic loop — tool calls, iterasi |
| `[marketHealth]` | marketHealth.js | Scoring Market Health, perubahan status |
| `[telegram]` | telegram.js | Command masuk, notifikasi keluar |
| `[config]` | config.js | Reload konfigurasi, perubahan parameter |
| `[state]` | state.js | Perubahan posisi, cooldown, lock |
| `[lessons]` | lessons.js | Analisis trade, update signal weights |
| `[startup]` | startup.js | Inisialisasi bot, health check awal |
| `[reconcile]` | reconciliation.js | Rekonsiliasi order intent vs exchange |

---

## Contoh Log Normal

### Startup

```
[info]  [startup] ═══════════════════════════════════
[info]  [startup] APEX BOT v0.3.4 | Indodax | DRY-RUN
[info]  [startup] ═══════════════════════════════════
[info]  [config_effective] mode: ATR Dynamic SL/TP
[info]  [config_effective] exit: per_category
[info]  [config_effective] sizing: equity-based (1% risk)
[info]  [startup] Saldo IDR: Rp 2.850.000
[info]  [startup] Posisi aktif: 0
[info]  [startup] Market Health: 72 (Normal)
```

### Screener Cycle Normal

```
[info]  [scheduler] Menjalankan SCREENER cycle #142
[info]  [screening] Scan 87 pair Indodax
[info]  [screening] Lolos filter awal: 12 pair
[info]  [screening] Kandidat terbaik: BTC/IDR (skor 9), SOL/IDR (skor 7), HYPE/IDR (skor 6)
[info]  [screening] Veto BTC/IDR — korelasi (sudah ada ETH/IDR di portofolio)
[info]  [executor]  Gate check SOL/IDR...
[info]  [executor]  BELI SOL/IDR Rp 87.500 @ 1.511.000 [dry]
[info]  [state]     Posisi baru: pos_xxx | SOL/IDR
```

### Manager Cycle Normal

```
[info]  [scheduler] Menjalankan MANAGER cycle
[info]  [manager]   SOL/IDR | entry 1.511.000 | current 1.542.000 | PnL +2.12%
[info]  [manager]   SOL/IDR | belum ada kondisi exit
[info]  [manager]   Semua 2 posisi dimonitor. Tidak ada exit.
```

### Exit Normal

```
[info]  [manager]   SOL/IDR | PnL +8.3% — trailing TP aktif
[info]  [manager]   SOL/IDR | trailing TP trigger — peak 8.5%, current 5.8%, retrace 2.7%
[info]  [executor]  JUAL SOL/IDR — trailing TP | Rp 90.267 profit | +8.3% [dry]
[info]  [state]     Posisi ditutup: pos_xxx | SOL/IDR | GREAT
[info]  [lessons]   Lesson direkam: SOL/IDR GREAT — signal tf4h_bullish +
```

### TP Ladder

```
[info]  [manager]   SOL/IDR | PnL +3.1% — TP Ladder tier 1 (target 3%)
[info]  [executor]  PARTIAL SELL SOL/IDR tier 1 | 30% @ +3.1% | Rp 26.250 [dry]
[info]  [state]     tpLadderHit: 1 | amountCoin sisa 0.0405
```

---

## Contoh Log Bermasalah

### Circuit Breaker Aktif

```
[warn]  [manager]   Daily loss limit tercapai: Rp -52.000 >= Rp -50.000
[warn]  [manager]   CIRCUIT BREAKER: entry baru ditahan sampai midnight WIB
```
→ Normal jika pasar memang buruk. Bot resume otomatis tengah malam.

### Market Health Pause

```
[warn]  [marketHealth] Score: 35 → status berubah Normal → Pause
[warn]  [scheduler]    Market Health Pause — screener ditahan
```
→ Normal. Bot resume saat score kembali >= 40.

### LLM Error (Fallback)

```
[warn]  [agent]  Model openai/gpt-oss-120b:free error 429 (rate limit)
[warn]  [agent]  Mencoba fallback: google/gemma-4-31b-it:free
[info]  [agent]  Fallback berhasil
```
→ Normal. Bot otomatis pakai fallback model.

### LLM Semua Gagal

```
[error] [agent]  Semua LLM provider gagal. Skip siklus ini.
```
→ Bot lewati siklus ini, coba lagi di screener berikutnya. Jika sering terjadi, cek koneksi dan API key.

### API Key Indodax Error

```
[error] [executor] Indodax API error 403: Invalid API key
```
→ Cek `INDODAX_API_KEY` dan `INDODAX_API_SECRET` di `.env`. Pastikan tidak ada spasi.

### Order Gagal — Saldo Tidak Cukup

```
[warn]  [executor] Gate 1 GAGAL: saldo IDR Rp 45.000 < minBalanceReserve Rp 50.000
```
→ Saldo IDR di bawah cadangan minimum. Tambah modal atau turunkan `minBalanceReserve`.

### Reconciliation Alert

```
[warn]  [reconcile] Intent BUY SOL/IDR status MANUAL_REVIEW — order tidak terkonfirmasi
```
→ Ada order yang statusnya tidak jelas. Jalankan `/clearpending` di Telegram setelah cek manual di Indodax.

---

## Log yang Bisa Diabaikan

| Log | Keterangan |
|---|---|
| `[scheduler] Skip — bot paused` | Normal saat `/pause` aktif |
| `[screening] Tidak ada kandidat lolos` | Normal saat pasar sepi atau Market Health Pause |
| `[manager] Tidak ada posisi aktif` | Normal saat tidak ada trade terbuka |
| `[state] Cooldown aktif: HYPE/IDR` | Normal — pair dalam cooldown setelah SL/TP |
| `LF will be replaced by CRLF` | Warning git — tidak mempengaruhi runtime |

---

## Log Rotasi

Log file dirotasi otomatis:
- Max size per file: **15 MB**
- Backup: 5 file terakhir disimpan
- Lokasi: `~/apex/logs/`

Untuk hapus semua log PM2 (bukan file log):
```bash
pm2 flush
```
