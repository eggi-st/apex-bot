# Rencana setelan dry-run merpex (simulasi)

Dokumen ini merangkum audit setelan untuk Apex di merpex dalam **DRY_RUN saja**, plus hasil probe historis. Tujuannya mencari apakah rule engine + filter likuiditas bisa mengalahkan biaya PRO Indodax, bukan memaksimalkan jumlah trade.

File pendamping: [`user-config.dryrun-recommended.json`](./user-config.dryrun-recommended.json).

**Tidak untuk live.** Profile `dryrun` di `config.js` **tidak dipakai**: profile itu mematikan daily-loss, SL guard, dan equity-curve, serta menurunkan `minEntryScore` ke 4 dan cooldown ke 5 menit — itu menyembunyikan edge (atau ketiadaannya), bukan mengujinya.

## Anggaran virtual

| Variabel | Nilai | Alasan |
|---|---|---|
| `DRY_RUN=true` | wajib | Tidak ada order live ke Indodax |
| `DRY_RUN_VIRTUAL_IDR` | `2000000` | Modal kertas Rp 2 juta: cukup untuk cadangan Rp 50rb + 2–3 posisi berukuran equity-based, tanpa bergantung saldo nyata Indodax yang kecil |

Rumus kas virtual: anggaran − modal posisi simulasi terbuka + PnL bersih fee-adjusted posisi tertutup (termasuk porsi partial close). `minBalanceReserve` tetap berlaku. Live (`DRY_RUN=false`) mengabaikan variabel ini.

## Probe historis (bukan simulasi screener)

Sumber: API publik Indodax `tradingview/history_v2`, 500 candle 1H untuk BTC/ETH/SOL/XRP/BNB (sekitar 3 minggu). Entry **tanpa filter** di open candle, non-overlapping, exit SL/TP/max-hold. Ini menguji hambatan biaya, bukan kualitas sinyal Apex.

Asumsi biaya: tier PRO hardcoded di `utils/fees.js` — market round-trip **0,6322%** (taker+taker), limit **0,4322%** (maker+maker). Slippage taksiran: 0,05% BTC/ETH, 0,15% SOL/XRP/BNB (setengahnya jika limit).

**Hasil (rata-rata bobot sama, market + slippage):**

| Setup | Win rate | Avg PnL/trade | mean PF |
|---|---|---|---|
| Global SL −4% / TP +15% / hold 48h | 19,9% | −2,39% | 0,26 |
| Large-cap SL −3% / TP +8% / hold 24h | 26,5% | −1,52% | 0,31 |
| Mid SL −4% / TP +15% / hold 24h | 26,0% | −1,73% | 0,25 |
| Tight SL −3% / TP +10% / hold 36h | 19,7% | −1,76% | 0,30 |
| Wide SL −5% / TP +20% / hold 24h | 26,4% | −1,78% | 0,24 |

Limit order memperbaiki rata-rata sekitar **0,15 poin persentase** (contoh large-cap: −1,37%, PF 0,35), tetap negatif.

**Implikasi:** entry tanpa edge tidak bisa menutup biaya + slippage. Setelan dry-run harus **memperketat kualitas entry dan likuiditas**, menahan exit per-kategori + ATR yang sudah ada (bukan melebarkan TP), dan **wajib limit order**. Probe ini tidak dipakai untuk mengganti angka SL/TP per kategori — angka itu berasal dari riset multi-tahun di komentar `config.js`; tugas dry-run adalah mengukur apakah screener bisa melewati hambatan fee.

Keterbatasan probe: tidak ada rule engine/LLM/regime/crash guard; tidak ada order book nyata; high/low intra-candle mengasumsikan SL menang jika SL dan TP kena di candle yang sama; slippage hanya taksiran.

## Keputusan fitur (aktif / tidak)

| Fitur | Keputusan | Alasan |
|---|---|---|
| Screener + min score | **Aktif**, `minEntryScore` 5 → **6** | Tanpa filter, expectancy negatif setelah fee. Score 4 (profile dryrun) terlalu longgar. |
| BTC 1H crash guard | **Aktif** (hardcoded, RSI&lt;38 + MA bearish) | Sudah menahan entry saat downtrend BTC; jangan dilepas. |
| Funding-rate block | **Nonaktif** (`enableFundingRate=false`) | Endpoint Binance sering diblokir di Indonesia; jangan menambah timeout. |
| Filter volume 24h | **Aktif**, 500jt → **1 miliar IDR** | Slippage order book tidak dimodelkan di dry-run; hindari buku tipis. |
| maxSpread | **Aktif**, 0,5% → **0,3%** | Selaras `limitOrderSlipCap` 0,3%. |
| minPriceChange / volatilitas | **Aktif**, change min 0,8%; vol harian 0,5%–8% | Setup harus melebihi fee; cap 8% menahan pump kacau. |
| Pump / spike / drop | **Aktif**, spike 4×, naik 24h max 25%, drop max −15% | Lebih ketat dari default agar tidak kejar kaki akhir. |
| minMarketCapUSD | **Aktif**, 150jt → **250jt USD** | Kurangi mid/meme tipis di Indodax. |
| noEntryHoursWIB | **Aktif**, **01–04** | Buku malam sering tipis. |
| Limit order entry | **Aktif** | Selisih fee ~0,20% per round-trip vs market. |
| Slippage guard | **Aktif**, threshold **0,4%** | Jika estimasi slippage market sell besar, jatuhkan ke limit. |
| ATR dynamic SL/TP | **Aktif** | Menyesuaikan volatilitas; lantai/plafond per kategori tetap. |
| Exit per kategori | **Aktif** | Large lebih ketat, meme lebih lebar + hold lebih pendek. |
| TP ladder | **Aktif** | Mengunci sebagian profit; lebih baik daripada partial TP legacy. |
| Partial TP legacy | **Nonaktif** | Digantikan ladder; keduanya aktif bisa double-sell. |
| Breakeven | **Aktif** (trigger 2,5% global, lebih rendah di large cap) | Trigger di atas fee round-trip (~0,43–0,63%). |
| Trailing TP | **Aktif** | Mengamankan sisa posisi setelah ladder. |
| Max hold | **Aktif** (global 48h, per kategori 12–24h) | Mencegah modal tertahan di trade jalan di tempat. |
| ROI table | **Aktif** (sama dengan contoh) | Time-stop jika profit tidak berkembang. |
| Grid trading | **Tidak auto** | Hanya jika dipanggil manual; `gridStopLossPercent` 8% tetap sebagai pengaman. |
| Correlation group | **Aktif**, max 1 per grup BTC-beta | Cegah tumpukan risiko yang sama. |
| Equity-based sizing | **Aktif**, risk 1% / trade | Skala ke equity virtual 2jt (kira-kira 250–300rb per posisi, cap 300rb). |
| maxPositions | **3** (bukan 5) | Exposure 40% × 2jt ≈ 800rb; 3 posisi mencukupi tanpa overtrade. |
| minBalanceReserve | **Rp 50.000** | Perilaku sama dengan live. |
| Daily loss limit | **Aktif**, 5% equity (fallback Rp 100.000) | Profile dryrun mematikannya — kita tidak. |
| SL guard | **Aktif**, 3 hit / 1 jam | Cegah death spiral. |
| Equity curve | **Aktif**, 20% dari peak | Pengaman drawdown. |
| Cooldown | **90 m setelah SL / 15 m setelah TP** | Sedikit lebih cepat dari 120 m agar sampel bertambah, jauh dari 5 m profile dryrun. |
| Auto-blacklist | **Aktif**, 5 trade / WR ≤ 25% | Buang pair yang konsisten merugikan. |
| LLM veto | **Diinginkan, belum ada kunci** | Tanpa kunci, screener bisa berhenti setelah lolos guard. Perlu kunci provider terpisah. |
| Profile `dryrun` | **Tidak dipakai** | Mematikan pengaman dan merendahkan kualitas entry. `activeProfile=balanced`. |

## Tabel setelan (yang berubah vs contoh di merpex)

Merpex sebelumnya memakai `user-config.example.json` (termasuk kunci `_PETUNJUK`). Nilai yang tidak disebut di bawah **tetap**.

| Key | Lama | Baru | Alasan |
|---|---|---|---|
| `activeProfile` | (tidak di-set) | `balanced` | Jangan pakai profile `dryrun` |
| `maxDeploymentIDR` | 400000 | 300000 | Lebih konservatif vs slippage + ruang untuk 2–3 posisi |
| `dailyLossLimitIDR` | 50000 | 100000 | Fallback = 5% dari anggaran virtual 2jt (pct 5% tetap utama) |
| `minEntryScore` | 5 | 6 | Naikkan hambatan fee |
| `minVolume24hIDR` | 500000000 | 1000000000 | Likuiditas |
| `maxSpread` | 0.005 | 0.003 | Selaras cap limit |
| `maxVolatilityDay` | 0.10 | 0.08 | Kurangi chaos |
| `minPriceChangePercent` | 0.005 | 0.008 | Setup > fee + slip |
| `maxVolumeSpike` | 5 | 4 | Filter pump |
| `maxDailyPriceChange` | 0.35 | 0.25 | Jangan kejar pump 24h |
| `maxDailyPriceDrop` | -0.20 | -0.15 | Guard cascade lebih awal |
| `minMarketCapUSD` | 150000000 | 250000000 | Skip aset lebih tipis |
| `noEntryHoursWIB` | `[]` | `[1,2,3,4]` | Likuiditas malam |
| `cooldownAfterSlMinutes` | 120 | 90 | Sampel sedikit lebih cepat, tetap bijak |
| `slippageGuardThreshold` | 0.005 | 0.004 | Sedikit lebih ketat |
| `screenerIntervalMinutes` | 15 | 15 | Tetap (sudah cukup sering) |

`.env`: tambah `DRY_RUN_VIRTUAL_IDR=2000000`. `DRY_RUN` tetap `true`.

## Gap / risiko yang diketahui

Sudah diketahui sebelumnya (tidak diubah di PR ini, kecuali yang disebut):

- Dry-run **tidak memodelkan slippage order book**; fill pakai ticker/limit.
- Tarif fee tier **PRO di-hardcode** di `utils/fees.js` (bukan tier akun nyata).
- Respons order V2 kadang tanpa fill; ada dua format `orderId`; `recvWindow` vs jam server.

Temuan tambahan:

- `scripts/backtest.js` sekarang memotong fee PRO + slippage (default on; `--no-fees` untuk perilaku lama) tetapi entry setiap candle masih overlap kecuali `--non-overlap`. Jangan pakai hasil overlap sebagai bukti edge. Audit gerbang/setup: `docs/02-deployment/06-entry-setup-evidence.md` dan `node scripts/research-entry-gates.js`.
- `getConfig()` me-load `state.js` (equity peak). Tes yang tidak meng-invalidate cache bisa ketularan `state.json` lama — isolasi tes sudah diperbaiki.
- Tanpa kunci LLM, veto AI tidak jalan; setelah crash guard reda, siklus screener bisa error/berhenti.
- Ekuitas (`getTotalEquity`) memakai `harga × qty` tanpa potong fee jual (sedikit overstated).
- IPv6 ke `api.telegram.org` dari merpex bisa timeout; IPv4 / Node Happy Eyeballs OK.
- `user-config.json` merpex masih salinan contoh (kunci `_PETUNJUK`).

## Penerapan di merpex (setelah merge, dry-run only)

```bash
cd /opt/dryrun/apex
# pastikan DRY_RUN=true sebelum apa pun
git pull
# backup user-config, salin file recommended, set DRY_RUN_VIRTUAL_IDR=2000000 di .env (chmod 600)
# JANGAN pm2 start --env live
pm2 start ecosystem.config.js --only apex --env dry   # atau restart dengan env dry yang sama
pm2 save
pm2 logs apex --lines 80 --nostream
```

Verifikasi: log `DRY-RUN MODE AKTIF`, label **IDR (virtual)**, tidak ada order live.
