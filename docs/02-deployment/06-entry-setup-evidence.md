# Bukti setup entry & audit gerbang Apex

Tanggal audit: 29 Nov 2026, sekitar 17:44 WIB (Asia/Jakarta).  
Script: `node scripts/research-entry-gates.js` (fee-aware, entry di open candle berikutnya, SL intra-candle didahulukan jika TP dan SL kena di bar yang sama).  
Laporan mentah (gitignored, bisa dihasilkan ulang): `data/research-entry-gates-report.json`.

## Metode

- Sumber: OHLCV publik Indodax `history_v2`, 18 pair likuid IDR (BTC, ETH, SOL, XRP, BNB, ADA, DOGE, TRX, AVAX, DOT, LINK, LTC, ATOM, UNI, SUI, NEAR, TON, BCH). APTIDR tidak tersedia di API (0 bar).
- Jendela: 3 × 500 candle 1H (~63 hari), digabung 1.501 bar/pair.
- Biaya: limit/maker PRO (beli 0,1111% + jual 0,3211%) + slippage 0,05% (BTC/ETH) atau 0,15% (lainnya) per sisi.
- Exit simulasi: SL −4% / TP +15% / hold 24 jam.
- Return maju 4 jam dan 24 jam diukur dari harga entry yang sama, setelah fee+slip.
- Kandidat utama: skor rule engine ≥ 6 (ambang merpex recommended), 1H+4H, tanpa lookahead higher-TF (hanya bar 4H/1D yang sudah close).
- Backtest strategi: non-overlap (tunggu hold 24 jam).
- **Jangan klaim edge dari sampel kecil atau dari PnL tanpa fee.** Semua strategi di bawah tetap merugi setelah biaya; perbedaan antar filter sering di dalam error standar.

## Log merpex (saat audit)

Semua siklus screener Apex di `/opt/dryrun/apex` keluar di crash guard (`exit=btc_crash`, `candidatesMs=0`). Tidak ada baris `[screening] … ditolak:` untuk volume, spread, skor, pump, MTF, atau cooldown. Saat itu RSI BTC 1H sekitar 29–34, MA bearish, rezim 1D BEAR. Audit angka gerbang di bawah berasal dari simulasi historis, bukan hitungan log reject (log tidak meraih tahap itu).

## Ringkasan strategi (non-overlap, fee+slip, SL/TP/hold 24 jam)

| Variasi | n | Win rate | Expectancy | Profit factor | Jumlah PnL |
|---|---:|---:|---:|---:|---:|
| Skor ≥6, tanpa crash/quality | 890 | 26,7% | −1,49% | 0,29 | −1.327% |
| Merpex saat ini (skor 6 + quality + crash keras) | 232 | 19,0% | −1,90% | 0,12 | −441% |
| Ditambah bear regime 1H | 165 | 22,4% | −1,90% | 0,15 | −314% |
| Quality, **tanpa** crash guard | 268 | 20,9% | −1,80% | 0,15 | −483% |
| Pengecualian crash: RS 12h ≥1% + %B ≤0,25 | 236 | 18,6% | −1,93% | 0,12 | −455% |
| Pengecualian + StochRSI oversold | 234 | 18,8% | −1,90% | 0,12 | −445% |
| Crash hanya jika RSI BTC < 30 | 259 | 20,5% | −1,80% | 0,15 | −467% |
| Pengecualian jika MA 4H masih bullish | 235 | 19,6% | −1,87% | 0,14 | −438% |
| + anti-pump 6h / %B | 216 | 20,8% | −1,93% | 0,13 | −418% |
| + StochRSI tidak overbought | 198 | 22,2% | −1,78% | 0,19 | −353% |
| + aturan rezim lengkap | 99 | 19,2% | −1,91% | 0,18 | −189% |
| Skor ≥5 (longgarkan ambang) | 273 | 22,7% | −1,77% | 0,16 | −482% |
| Tanpa filter jam malam 01–04 WIB | 237 | 19,0% | −1,86% | 0,14 | −442% |

Tidak ada variasi yang mendekati expectancy ≥ 0 atau PF ≥ 1. Perbaikan kecil (mis. StochRSI tidak overbought: exp −1,78% vs −1,90%, PF 0,19 vs 0,12) **tidak signifikan** dibanding error standar (~0,16–0,19%) dan tetap jauh di bawah break-even. Komponen baru **tidak diaktifkan**.

## Tabel gerbang (kandidat skor ≥6, gerbang diuji mandiri)

Universe siap-fitur: 25.146 bar. Kandidat skor ≥6: 12.910.

| Gerbang | Ditolak | TP/SL untung (setelah fee) | Rata-rata TP/SL terlewat | Fwd 4 jam + / rata-rata | Fwd 24 jam + / rata-rata | Keputusan |
|---|---:|---:|---:|---|---|---|
| Crash guard BTC 1H (MA bear + RSI < 38) | 1.883 | 564 (30,0%) | −1,37% | 605 (32,1%) / −0,58% | 657 (34,9%) / −1,35% | **Tetap keras.** Rata-rata yang diblokir merugi. Melepas guard menambah jumlah loss (sum −483% vs −441%). |
| Bear regime 1H (kecuali 1D BULL) | 6.002 | 1.639 (27,3%) | −1,44% | 23,0% / −0,82% | 29,9% / −1,40% | **Tetap.** Melindungi secara rata-rata; tidak dilonggarkan. |
| Jam malam 01–04 WIB | 2.077 | 581 (28,0%) | −1,62% | 20,2% / −0,89% | 30,8% / −1,59% | **Tetap.** Yang diblokir lebih jelek dari rata-rata. |
| Pump 24 jam > 25% | 0 | — | — | — | — | **Tetap** (hampir tidak pernah memicu di pair likuid ini). |
| Drop 24 jam < −15% | 2 | 1 (50%) | +4,40% | 2/2 / +5,30% | 2/2 / +4,17% | **Tetap.** n=2, tidak cukup untuk longgarkan. |
| Perubahan 24 jam < 0,5% | 2.132 | 495 (23,2%) | −1,47% | 16,4% / −0,78% | 23,8% / −1,44% | **Tetap.** |
| Volume spike > 4× | 134 | 29 (21,6%) | −2,31% | 29,1% / −0,98% | 21,6% / −2,77% | **Tetap.** Termasuk yang paling protektif. |
| Min volume 24 jam Rp 1 miliar | 8.268 | 2.147 (26,0%) | −1,61% | 22,3% / −0,86% | 28,8% / −1,56% | **Tetap.** Banyak jam mid-cap (ATOM, TRX, UNI, dll.) di bawah 1 miliar IDR; rata-rata yang diblokir tetap merugi. |
| MTF 1D+4H bearish | 2.958 | 932 (31,5%) | −1,34% | 23,0% / −0,80% | 34,3% / −1,44% | **Tetap.** WR sedikit lebih tinggi, expectancy tetap negatif. |
| Anti-pump 6 jam >8% atau %B >0,85 | 2.176 | 431 (19,8%) | −2,13% | 18,1% / −0,98% | 20,8% / −2,28% | **Kode ada, default OFF.** Set yang diblokir jelek, tapi menyalakan filter tidak memperbaiki expectancy strategi secara konsisten. |
| Naikkan ambang skor 6→7 | 4.787 | 1.269 (26,5%) | −1,53% | 22,5% / −0,84% | 29,7% / −1,38% | **Tidak dikencangkan** tanpa bukti PF > 1. |
| Ambang skor 6 vs 5 (yang di-blokir skor 5) | 5.174 | 1.352 (26,1%) | −1,41% | 21,7% / −0,79% | 29,3% / −1,20% | **Tetap 6.** Menurunkan ke 5 menambah trade rugi (sum lebih dalam). |

Gerbang yang tidak bisa diukur dari OHLCV atau dari log merpex (crash guard memotong siklus sebelum kandidat): **spread**, **market cap CoinGecko**, **korelasi**, **cadangan saldo**, **Fear & Greed**, **market health pause**, **cooldown setelah SL/TP**, **funding rate**. Tidak dilonggarkan.

## Fokus crash guard BTC 1H

Apakah guard memblokir pair yang relatif kuat (RS vs BTC, mean reversion di bawah pita bawah) sampai tidak ada entry sama sekali?

- Dari 1.883 kandidat skor ≥6 yang kena crash guard: 706 (37,5%) punya RS 12 jam vs BTC > 0; 1.409 punya %B ≤ 0,25; 584 di bawah pita bawah (%B ≤ 0).
- Irisan yang lolos syarat pengecualian RS ≥1% + %B ≤ 0,25: **n=103**, wr TP/SL 28,2%, exp −1,33%, PF 0,28 — masih merugi.
- Ditambah StochRSI oversold: **n=46**, wr 21,7%, exp −1,62%, PF 0,12 — lebih jelek, sampel kecil.
- Longgarkan ambang RSI 38→30 (izinkan RSI 30–38): **n=1.130** tambahan, exp −1,33%, PF 0,38 — sampel besar, tetap merugi.
- Pengecualian MA 4H bullish: **n=115**, exp −2,17% — lebih jelek.
- 14 hari terakhir pada sampel historis: 3.439 bar skor ≥6, 499 diblokir crash (14,5%), 2.940 tidak diblokir. Jadi secara historis guard **tidak** mematikan semua entry. Nol entry di merpex saat ini karena BTC **sedang** di kondisi crash (RSI ~29, MA bearish, 1D BEAR), bukan karena bug filter lain.
- **Keputusan: biarkan crash guard memblokir semua pair. `crashGuardRelStrengthEnabled` default `false`.**

## Komponen indikator yang ditambahkan (semua toggle, default mati)

| Komponen | Flag | Status produksi |
|---|---|---|
| Master setup entry | `entrySetupEnabled` | OFF |
| Stochastic RSI 14/14/3/3 (rumus Meridian / TradingView; RSI datar → null, bukan 0) | `stochRsiEnabled` | OFF |
| Rezim pair (TREND_UP / TREND_DOWN / SIDEWAYS) | `pairRegimeEnabled` | OFF |
| %B Bollinger | `bbPercentBEnabled` | OFF |
| Anti-pump (return N-jam / %B atas) | `antiPumpFilterEnabled` | OFF |
| Aturan entry per rezim (sideways di mid/lower + konfirmasi; trend = pullback) | `regimeEntryRulesEnabled` | OFF |
| Konfirmasi MTF di modul setup | `mtfConfirmEnabled` | OFF (filter MTF di `screening.js` tetap jalan) |
| Pengecualian crash guard RS + mean reversion | `crashGuardRelStrengthEnabled` | OFF |

Nilai StochRSI, %B, rezim pair, dan return 6 jam/12 jam **tetap dihitung dan ditulis di log / format indikator** (LLM, Telegram) meskipun filternya mati, supaya operator bisa melihat konteks tanpa mengubah gerbang.

`scripts/backtest.js` kini memotong fee+slippage secara default; pakai `--non-overlap` untuk hasil yang tidak tumpang-tindih.

## Reproduksi

```bash
node scripts/research-entry-gates.js              # fetch + audit (cache di data/ohlcv-cache)
node scripts/research-entry-gates.js --skip-fetch # ulang dari cache
node scripts/test.js
```
