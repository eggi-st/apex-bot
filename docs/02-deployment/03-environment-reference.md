# Environment Reference — Semua Variabel Konfigurasi

Referensi lengkap semua variabel di `.env` dan `user-config.json`.

---

## `.env` — Credential & Infrastruktur

File ini berisi data sensitif. **Jangan pernah commit ke git.**

### Exchange

| Variable | Wajib | Default | Keterangan |
|---|---|---|---|
| `INDODAX_API_KEY` | Ya | — | API key Trade API V2 dari akun Indodax |
| `INDODAX_API_SECRET` | Ya | — | API secret Trade API V2 dari akun Indodax |
| `INDODAX_API_VERSION` | Tidak | `2` | `2` = TAPI v2 (default). `1` hanya untuk kunci TAPI v1 lama |

### LLM Provider

| Variable | Wajib | Default | Keterangan |
|---|---|---|---|
| `LLM_API_KEY` | Tidak* | — | API key SumoPod atau provider OpenAI-compatible lain |
| `LLM_BASE_URL` | Tidak* | — | Base URL provider (contoh: `https://ai.sumopod.com/v1`) |
| `OPENROUTER_API_KEY` | Tidak* | — | API key OpenRouter — aktif jika `LLM_API_KEY` tidak diset |
| `LM_STUDIO_BASE_URL` | Tidak | — | URL LM Studio lokal (contoh: `http://localhost:1234/v1`) |

> *Minimal satu LLM provider harus dikonfigurasi.

### Telegram

| Variable | Wajib | Default | Keterangan |
|---|---|---|---|
| `TELEGRAM_BOT_TOKEN` | Tidak | — | Token bot dari @BotFather |
| `TELEGRAM_CHAT_ID` | Tidak | — | Chat ID untuk notifikasi |

### Mode & Safety

| Variable | Wajib | Default | Keterangan |
|---|---|---|---|
| `DRY_RUN` | Tidak | `true` | `true` = simulasi, `false` = live trading |
| `DRY_RUN_VIRTUAL_IDR` | Tidak | `0` (mati) | Anggaran saldo IDR virtual. Hanya aktif jika `DRY_RUN=true` dan nilai `> 0`. `getBalance` mengembalikan anggaran dikurangi modal posisi simulasi terbuka, ditambah PnL bersih fee-adjusted posisi yang sudah ditutup. Diabaikan di live. Dashboard/Telegram menandai saldo ini sebagai **virtual**. `minBalanceReserve` tetap berlaku. |
| `DAILY_LOSS_LIMIT_IDR` | Tidak | — | Fallback batas kerugian harian (IDR). Diabaikan jika `dailyLossLimitPct > 0` di user-config |
| `BOT_SCHEDULER` | Tidak | `false` | `true` = jalankan bot bersama web server (`npm run web:bot`) |

Rencana setelan dry-run (saldo virtual, filter likuiditas, keputusan fitur): [05-dry-run-settings.md](./05-dry-run-settings.md).

### Web Dashboard

| Variable | Wajib | Default | Keterangan |
|---|---|---|---|
| `WEB_PASSWORD` | Tidak | — | Password login dashboard. **Wajib diisi sebelum live** |
| `HOST` | Tidak | `127.0.0.1` | Bind address. `127.0.0.1` = lokal saja, `0.0.0.0` = publik |
| `PORT` | Tidak | `3000` | Port dashboard |

### App

| Variable | Wajib | Default | Keterangan |
|---|---|---|---|
| `LOG_LEVEL` | Tidak | `info` | Level log: `debug` / `info` / `warn` / `error` |
| `NODE_ENV` | Tidak | — | Set `production` di VPS |

---

## `user-config.json` — Parameter Trading

File ini bisa diedit kapan saja — perubahan berlaku dalam 5 detik tanpa restart.
Untuk mengubah via command: `apex config KEY VALUE` atau Telegram `/setcfg KEY VALUE`.

Salin dari `user-config.example.json` untuk memulai.

---

### Modal & Risiko

| Key | Default | Keterangan |
|---|---|---|
| `maxPositions` | `3` | Jumlah posisi aktif maksimum |
| `minBalanceReserve` | `50000` | Saldo IDR minimum yang selalu dijaga (Rp 50rb) |
| `minDeploymentIDR` | `100000` | Modal minimum per posisi (Rp 100rb) |
| `maxDeploymentIDR` | `400000` | Modal maksimum per posisi (Rp 400rb) |
| `maxPortfolioExposurePct` | `0.40` | Maks total modal terbuka sekaligus (40% equity) |
| `equityBasedSizing` | `true` | Sizing otomatis: `equity × riskPerTradePct / abs(SL%)` |
| `riskPerTradePct` | `0.01` | Risiko per trade sebagai % equity (1% = standar profesional) |

**Tier modal yang disarankan:**

| Modal | `maxDeploymentIDR` | `maxPortfolioExposurePct` |
|---|---|---|
| ~Rp 1,5 juta | 150.000 | 0.30 |
| ~Rp 3 juta *(default)* | 400.000 | 0.40 |
| ~Rp 5 juta | 600.000 | 0.50 |

---

### Circuit Breaker

| Key | Default | Keterangan |
|---|---|---|
| `dailyLossLimitPct` | `0.05` | Stop jika loss >= 5% equity hari ini. Reset tengah malam |
| `dailyLossLimitIDR` | `50000` | Fallback IDR jika `dailyLossLimitPct = 0` |
| `equityCurveDrawdownLimit` | `0.20` | Stop jika drawdown dari equity peak >= 20%. Reset manual |
| `stoplossGuardMaxHits` | `3` | Blokir entry sementara jika kena SL >= 3x dalam 1 jam |
| `stoplossGuardWindowHours` | `1` | Window waktu pengecekan SL guard |

---

### Exit Global

| Key | Default | Keterangan |
|---|---|---|
| `stopLoss` | `-0.04` | SL flat (-4%) — aktif saat ATR Dynamic SL/TP nonaktif |
| `takeProfit` | `0.15` | TP flat (+15%) — safety net di atas TP Ladder |
| `trailingTpTrigger` | `0.08` | Aktifkan trailing TP setelah profit +8% |
| `trailingTpRetracement` | `0.025` | Close saat retrace -2.5% dari puncak |
| `breakevenTrigger` | `0.025` | Geser SL ke breakeven saat profit +2.5% |
| `maxHoldDurationHours` | `48` | Durasi maksimum hold posisi |

**TP Ladder:**

```json
"tpLadder": [
  { "roi": 0.03, "fraction": 0.30 },
  { "roi": 0.06, "fraction": 0.30 },
  { "roi": 0.10, "fraction": 0.40 }
]
```

Partial sell bertahap: 30% di +3%, 30% di +6%, 40% di +10%. Set `[]` untuk nonaktifkan.

**ROI Table (time-based exit):**

```json
"roiTable": [
  { "minutes": 60,  "roi": 0.10 },
  { "minutes": 180, "roi": 0.07 },
  { "minutes": 360, "roi": 0.05 },
  { "minutes": 720, "roi": 0.03 }
]
```

Jual jika setelah 60 menit profit belum mencapai 10%, dst. Cegah posisi yang stagnan terlalu lama.

---

### ATR Dynamic SL/TP

| Key | Default | Keterangan |
|---|---|---|
| `atrDynamicSlTp` | `true` | SL/TP dihitung dari ATR(14) 1H — menyesuaikan volatilitas pair |
| `atrSlMultiplier` | `1.5` | SL = 1.5× ATR di bawah harga entry |
| `atrTpMultiplier` | `5.0` | TP = 5× ATR di atas harga entry (RR ~3.3×) |
| `atrSlMin` | `-0.12` | Floor SL: tidak lebih dari -12% |
| `atrSlMax` | `-0.025` | Ceiling SL: minimal -2.5% (cover fee + spread) |
| `atrTpMin` | `0.12` | Floor TP: minimal +12% |
| `atrTpMax` | `0.35` | Ceiling TP: tidak lebih dari +35% |
| `atrChaosMultiplier` | `2.5` | ATR > 2.5× normal → kondisi chaos |
| `atrChaosDeployPct` | `0.5` | Kurangi deployment menjadi 50% saat chaos |

> Saat ATR aktif, nilai `stopLoss` dan `takeProfit` flat di atas **tidak digunakan** — digantikan oleh hasil kalkulasi ATR.

---

### Exit Per Kategori

| Key | Default | Keterangan |
|---|---|---|
| `exitStrategyMode` | `per_category` | `global` = satu profil semua pair, `per_category` = profil per kategori |

Profil tersedia: `large_cap`, `mid_cap`, `small_cap`, `memecoin`. Masing-masing bisa punya SL, TP, Ladder, dan ATR override sendiri. Lihat `user-config.example.json` untuk nilai lengkapnya.

---

### Screening & Filter

| Key | Default | Keterangan |
|---|---|---|
| `minEntryScore` | `5` | Skor minimum rule engine (0–15) untuk entry |
| `minVolume24hIDR` | `500000000` | Min volume 24 jam (Rp 500 juta) |
| `maxSpread` | `0.005` | Max bid-ask spread (0.5%) |
| `minVolatilityDay` | `0.005` | Min volatilitas harian (0.5%) |
| `maxVolatilityDay` | `0.10` | Max volatilitas harian (10%) |
| `minPriceChangePercent` | `0.005` | Min pergerakan harga sejak kemarin |
| `maxVolumeSpike` | `5` | Max volume spike (5× normal) — filter pair yang abnormal |
| `maxDailyPriceChange` | `0.35` | Max kenaikan harga 24 jam (35%) |
| `maxDailyPriceDrop` | `-0.20` | Max penurunan harga 24 jam (-20%) |
| `minMarketCapUSD` | `150000000` | Min market cap dalam USD ($150 juta) |
| `maxMarketCapUSD` | `0` | Max market cap (0 = tidak dibatasi) |
| `noEntryHoursWIB` | `[]` | Jam WIB (0–23) tanpa entry baru |

---

### Cooldown & Blacklist

| Key | Default | Keterangan |
|---|---|---|
| `cooldownAfterSlMinutes` | `120` | Cooldown pair setelah kena SL (2 jam) |
| `cooldownAfterTpMinutes` | `15` | Cooldown pair setelah TP (15 menit) |
| `autoBlacklistMinTrades` | `5` | Min jumlah trade sebelum auto-blacklist bisa berlaku |
| `autoBlacklistMaxWinRate` | `0.25` | Auto-blacklist pair dengan win rate < 25% |

---

### Order

| Key | Default | Keterangan |
|---|---|---|
| `limitOrderEntry` | `true` | Gunakan limit order saat entry (cegah slippage) |
| `limitOrderSlipCap` | `0.003` | Batas slippage limit order (0.3%) |
| `slippageGuardThreshold` | `0.005` | Batalkan order jika slippage aktual > 0.5% |

---

### Pair & Korelasi

| Key | Default | Keterangan |
|---|---|---|
| `exchange` | `indodax` | Exchange yang digunakan |
| `whitelistPairs` | `[]` | Daftar pair yang boleh di-trade (kosong = semua) |
| `blacklistPairs` | `["USDT/IDR", ...]` | Daftar pair yang diblokir |
| `correlationGroups` | `[["BTC/IDR", ...]]` | Grup pair berkorelasi — batasi satu posisi per grup |
| `maxPerCorrelationGroup` | `1` | Max posisi dalam satu correlation group |

---

### Notifikasi & Jadwal

| Key | Default | Keterangan |
|---|---|---|
| `notifyMarketHealthChange` | `true` | Kirim notif Telegram saat Market Health status berubah |
| `enableFundingRate` | `false` | Aktifkan data funding rate (untuk exchange futures) |
| `signalWeightsFormat` | `normal` | Format tampilan signal weights di Telegram |
| `managerIntervalMinutes` | `1` | Interval manager cycle (menit) |
| `screenerIntervalMinutes` | `15` | Interval screener cycle (menit) |
| `healthCheckIntervalMinutes` | `60` | Interval health check log |

---

### LLM

| Key | Default | Keterangan |
|---|---|---|
| `sumopodModel` | `gpt-4o-mini` | Model untuk SumoPod |
| `sumopodFallbackModel` | `""` | Fallback SumoPod jika model utama error |
| `openrouterModel` | `openai/gpt-oss-120b:free` | Model untuk OpenRouter |
| `fallbackModel` | `google/gemma-4-31b-it:free` | Fallback OpenRouter |
| `temperature` | `0.3` | Kreativitas response LLM (0 = deterministik, 1 = kreatif) |
| `maxTokens` | `4096` | Max token per response LLM |
| `maxIterations` | `15` | Max iterasi agentic loop per siklus |
