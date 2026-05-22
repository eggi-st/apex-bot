# Strategy Guide — Panduan Strategi Trading

Penjelasan mendalam tentang sistem exit, sizing, screening, dan market health APEX Bot.

---

## Alur Keputusan Entry

```
Setiap 15 menit (screener cycle):
  1. Ambil semua ticker Indodax
  2. Filter awal: volume, spread, cooldown, blacklist, jam WIB, market health
  3. Darwinian scoring: volume 25%, volatility 22%, momentum 22%, spread 16%, trend 15%
  4. Rule engine: RSI, MA, BB, MACD, Volume → skor 0–15
  5. LLM veto check: AI review konteks + sinyal
  6. Entry jika skor >= minEntryScore dan lolos semua gate executor
```

Untuk melihat keputusan screener terakhir:
```bash
apex history --verbose
/decisions    # via Telegram
```

---

## Market Health

Sistem scoring 0–100 dari 4 komponen:

| Komponen | Sumber | Logika |
|---|---|---|
| **Breadth** | Semua ticker Indodax | % pair IDR di upper half range 24 jam |
| **BTC/MA50** | Candle BTC/IDR 1H | Posisi harga BTC vs MA50 |
| **Fear & Greed** | alternative.me API | Contrarian: Fear = bagus untuk beli |
| **Bot Win Rate** | 10 trade terakhir | Win rate aktual bot sendiri |

**Aksi berdasarkan score:**

| Score | Status | Efek |
|---|---|---|
| >= 65 | **Normal** | Entry seperti biasa |
| 40–64 | **Cautious** | `minVolume24hIDR` dinaikkan 1.5×, AI diperingatkan |
| < 40 | **Pause** | Semua entry baru ditahan; posisi existing tetap dimonitor |

Market Health Pause **tidak menutup posisi yang sudah buka** — hanya mencegah entry baru.

---

## ATR Dynamic SL/TP

Saat `atrDynamicSlTp: true`, SL dan TP dihitung dari ATR(14) 1H pair masing-masing:

```
SL = entry_price × (1 - atrSlMultiplier × ATR%)
TP = entry_price × (1 + atrTpMultiplier × ATR%)
```

Contoh pair dengan ATR 3%:
- SL = 1 - (1.5 × 0.03) = **-4.5%**
- TP = 1 + (5.0 × 0.03) = **+15%**
- Risk/Reward = 15% / 4.5% = **~3.3×**

### Batasan (clamp)

| Parameter | Fungsi |
|---|---|
| `atrSlMin = -0.12` | SL tidak boleh lebih dari -12% |
| `atrSlMax = -0.025` | SL tidak boleh kurang dari -2.5% (cover fee + spread) |
| `atrTpMin = 0.12` | TP minimal +12% |
| `atrTpMax = 0.35` | TP tidak boleh lebih dari +35% |

### ATR Chaos Filter

Jika ATR pair > `atrChaosMultiplier` × ATR normal:
- Pair dianggap dalam kondisi "chaos" (panic market, volatilitas ekstrem)
- Deployment dikurangi menjadi `atrChaosDeployPct` × nilai normal (default: 50%)

---

## Exit Per Kategori

Dengan `exitStrategyMode: per_category`, setiap kategori pair punya profil sendiri:

| Kategori | SL | TP | Hold Max |
|---|---|---|---|
| `large_cap` | -3% | +8% | 24 jam |
| `mid_cap` | -4% | +15% | 24 jam |
| `small_cap` | -5% | +20% | 18 jam |
| `memecoin` | -6% | +30% | 12 jam |

Profil per kategori juga punya `tpLadder` sendiri dan bisa override `atrSlMax` / `atrTpMin`.

Kategori ditentukan otomatis berdasarkan market cap. Bisa di-override manual:
```bash
apex category add HYPE/IDR mid_cap
apex category list
```

---

## TP Ladder (Multi-Tier Partial Sell)

Daripada sell semua di satu titik, TP Ladder partial sell bertahap:

```json
"tpLadder": [
  { "roi": 0.03, "fraction": 0.30 },   → sell 30% saat +3%
  { "roi": 0.06, "fraction": 0.30 },   → sell 30% lagi saat +6%
  { "roi": 0.10, "fraction": 0.40 }    → sell sisa 40% saat +10%
]
```

**Keunggulan:** Mengamankan sebagian profit lebih awal, biarkan sebagian posisi jalan lebih jauh.

**Catatan:** Tier terakhir TP Ladder harus lebih kecil dari `atrTpMin` — kalau tidak, TP final (ATR) tidak akan pernah tercapai sebelum ladder selesai.

---

## Trailing TP

Setelah posisi mencapai `trailingTpTrigger` (default +8%):
1. Trailing TP aktif — bot mulai tracking harga tertinggi (peak)
2. Jika harga turun > `trailingTpRetracement` (2.5%) dari peak → **sell**

Contoh: posisi mencapai +10%, lalu turun ke +7.5% → trailing TP trigger (10% - 2.5% = 7.5%).

Trailing TP dan TP Ladder berjalan bersamaan — trailing aktif setelah semua tier ladder selesai, atau dari awal jika tidak ada ladder.

---

## Breakeven Trigger

Jika posisi mencapai `breakevenTrigger` (default +2.5%):
- SL otomatis digeser ke harga entry (breakeven)
- Posisi tidak bisa rugi lebih dari fee transaksi

---

## ROI Table (Time-Based Exit)

Cegah posisi yang stagnan terlalu lama tanpa progres:

```json
"roiTable": [
  { "minutes": 60,  "roi": 0.10 },   → setelah 1 jam, butuh minimal +10%
  { "minutes": 180, "roi": 0.07 },   → setelah 3 jam, butuh minimal +7%
  { "minutes": 360, "roi": 0.05 },   → setelah 6 jam, butuh minimal +5%
  { "minutes": 720, "roi": 0.03 }    → setelah 12 jam, butuh minimal +3%
]
```

Jika posisi tidak memenuhi threshold ROI pada durasi tersebut → exit.

---

## Equity-Based Sizing

Dengan `equityBasedSizing: true`:

```
deploy = equity × riskPerTradePct / abs(SL%)
```

Contoh:
- Equity: Rp 3.000.000
- riskPerTradePct: 1% (0.01)
- SL dari ATR: -10%

```
deploy = 3.000.000 × 0.01 / 0.10 = Rp 300.000
```

Hasil ini di-clamp oleh `minDeploymentIDR` dan `maxDeploymentIDR`. Pair dengan SL lebih ketat (lebih kecil %) otomatis dapat alokasi lebih besar, pair volatile lebih kecil.

---

## Adaptive Learning (Darwinian)

13 sinyal teknikal dilacak win rate-nya per trade:

`rsi_oversold`, `volume_above_ma`, `ma_bullish`, `bb_lower_touch`, `macd_bullish`, `fear_greed_low`, `orderbook_buy_pressure`, `tf4h_bullish`, `tf4h_oversold`, `tf4h_volume_spike`, `volume_strong_spike`, `rsi_rising`, `multi_tf_oversold`

Bobot masing-masing (0.3–2.5) diupdate otomatis berdasarkan outcome trade:

| Outcome | Kondisi |
|---|---|
| `GREAT` | Profit >= 8% |
| `GOOD` | Profit >= 3% |
| `NEUTRAL` | Profit -1% hingga +3% |
| `POOR` | Loss -1% hingga -4% |
| `BAD` | Loss > -4% |

Setiap 10 trade, bot juga analisis: jam no-entry yang optimal, RSI range profitabel, dan efektivitas limit vs market order.

---

## Profil Preset

Bot punya 4 profil bawaan yang bisa diaktifkan via:
```bash
/profile balanced    # via Telegram
apex config activeProfile balanced  # via CLI
```

| Profil | Karakter |
|---|---|
| `balanced` | Default — keseimbangan risk/reward |
| `stabil` | Konservatif — SL lebih ketat, TP lebih kecil |
| `agresif` | Agresif — exposure lebih besar, TP target lebih tinggi |
| `dryrun` | Simulasi tanpa modal nyata |

Nilai individual di `user-config.json` selalu override profil aktif.
