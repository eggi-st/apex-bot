# APEX — Technical Architecture & System Design
**Version:** 0.1.0  
**Tanggal:** 2026-05-12

---

## 1. Gambaran Besar

```
┌─────────────────────────────────────────────────────────┐
│                        APEX BOT                         │
│                                                         │
│  ┌──────────┐   ┌──────────┐   ┌──────────────────┐   │
│  │  CRON    │   │  CLI     │   │  TELEGRAM        │   │
│  │Scheduler │   │Interface │   │  Interface       │   │
│  └────┬─────┘   └────┬─────┘   └────────┬─────────┘   │
│       │              │                   │              │
│       └──────────────┼───────────────────┘              │
│                      │                                  │
│              ┌───────▼────────┐                        │
│              │   index.js     │                        │
│              │  Orchestrator  │                        │
│              └───────┬────────┘                        │
│                      │                                  │
│         ┌────────────┼────────────┐                    │
│         │            │            │                    │
│    ┌────▼────┐  ┌────▼────┐  ┌───▼─────┐             │
│    │SCREENER │  │MANAGER  │  │ GENERAL │             │
│    │  Agent  │  │  Agent  │  │  Agent  │             │
│    └────┬────┘  └────┬────┘  └───┬─────┘             │
│         │            │           │                     │
│         └────────────┼───────────┘                     │
│                      │                                  │
│              ┌───────▼────────┐                        │
│              │   agent.js     │                        │
│              │  ReAct Loop    │                        │
│              └───────┬────────┘                        │
│                      │                                  │
│    ┌─────────────────┼─────────────────────┐           │
│    │                 │                     │           │
│ ┌──▼──┐  ┌──────────▼──────────┐  ┌──────▼──────┐   │
│ │LLM  │  │     Tools Layer     │  │  Safety     │   │
│ │     │  │                     │  │  Gates      │   │
│ │Open │  │ exchange.js         │  │             │   │
│ │Route│  │ screening.js        │  │ executor.js │   │
│ │r    │  │ indicators.js       │  │             │   │
│ └─────┘  │ wallet.js           │  └─────────────┘   │
│          └──────────┬──────────┘                     │
│                     │                                 │
│          ┌──────────▼──────────┐                     │
│          │   Indodax REST API  │                     │
│          └─────────────────────┘                     │
│                                                       │
│  ┌──────────┐  ┌────────────┐  ┌──────────────────┐ │
│  │state.js  │  │lessons.js  │  │decision-log.js   │ │
│  │Portfolio │  │Learning    │  │Audit Trail       │ │
│  │Registry  │  │Engine      │  │                  │ │
│  └──────────┘  └────────────┘  └──────────────────┘ │
└─────────────────────────────────────────────────────────┘
```

---

## 2. Struktur File

```
apex/
├── index.js              # Entry point & orchestration
├── agent.js              # ReAct loop engine
├── prompt.js             # Dynamic system prompt builder
├── config.js             # Configuration management
├── state.js              # Portfolio & position registry
├── decision-log.js       # Structured decision tracking
├── lessons.js            # Learning engine & threshold evolution
├── cli.js                # Command-line interface
│
├── tools/
│   ├── definitions.js    # Tool schema (nama, deskripsi, parameter)
│   ├── exchange.js       # Indodax API wrapper (baca + tulis)
│   ├── screening.js      # Market pair discovery & ranking
│   ├── indicators.js     # Technical analysis (RSI, MA, BB, dll)
│   ├── executor.js       # Tool execution + safety gates
│   └── formatter.js      # Format data untuk LLM context
│
├── interfaces/
│   └── telegram.js       # Telegram bot interface
│
├── utils/
│   ├── number.js         # Type-safe number conversion
│   ├── retry.js          # Retry logic dengan exponential backoff
│   └── logger.js         # Structured logging
│
├── data/
│   ├── lessons.json      # Persistent lessons & performance records
│   ├── decisions.json    # Last 100 decision logs
│   └── state.json        # Current portfolio state
│
├── scripts/
│   └── setup.js          # Interactive setup wizard
│
├── .env.example          # Template environment variables
├── user-config.json      # User-defined thresholds
├── ecosystem.config.js   # PM2 configuration
└── package.json
```

---

## 3. Komponen Inti

### 3.1 ReAct Loop (`agent.js`)

```
Siklus per eksekusi:
1. Build system prompt (state + lessons + config)
2. Kirim ke LLM dengan tool definitions
3. LLM response:
   a. Tool call → executor.js → hasil → kembali ke step 2
   b. Text only → loop selesai
4. Repeat maksimal 15 iterasi
5. Log semua keputusan ke decision-log.js
```

**Fallback chain LLM:**
```
OpenRouter (primary)
  → model gratis ("mistralai/mistral-7b-instruct:free")
  → LM Studio lokal (kalau dikonfigurasi)
```

**Contoh flow SCREENER:**
```
[LLM] Saya perlu cari pair terbaik untuk di-trade hari ini
[TOOL] discover_pairs() → 45 pair aktif
[LLM] Saya perlu filter yang punya volume > 1M dan volatilitas sedang
[TOOL] get_top_candidates() → 8 kandidat terbaik
[LLM] SOL/IDR punya momentum terkuat, RSI 42 (tidak oversold), volume naik
[TOOL] get_technical_indicators("SOL/IDR") → RSI: 42, MA20: bullish cross
[LLM] Kondisi baik. Deploy DCA entry.
[TOOL] place_buy_order("SOL/IDR", amount=100000, type="market")
[RESULT] Order ID: 12345, executed at Rp 2.450.000
```

---

### 3.2 Tiga Mode Agent

#### SCREENER
- Tugas: cari pair terbaik, tentukan strategi, deploy entry
- Tools yang boleh diakses: discover_pairs, get_top_candidates, get_technical_indicators, place_buy_order
- Berjalan: setiap 30 menit (configurable)
- Trigger: `maxPositions` belum tercapai

#### MANAGER  
- Tugas: monitor posisi aktif, claim profit, eksekusi exit
- Tools: get_my_positions, get_position_pnl, place_sell_order
- Berjalan: setiap 5 menit
- Cek exit deterministik dulu sebelum LLM dipanggil

#### GENERAL
- Tugas: respon perintah manual dari user via Telegram/CLI
- Tools: semua tools tersedia
- Trigger: user input

---

### 3.3 Tool Definitions (`tools/definitions.js`)

```javascript
// Contoh struktur tool definition
{
  name: "discover_pairs",
  description: "Scan semua trading pair aktif di exchange dan filter berdasarkan kriteria dasar",
  parameters: {
    min_volume_24h: { type: "number", description: "Minimum volume 24 jam dalam IDR" },
    min_liquidity: { type: "number", description: "Minimum likuiditas order book" }
  }
},
{
  name: "get_technical_indicators",
  description: "Ambil indikator teknikal untuk pair tertentu: RSI, MA, Bollinger Bands",
  parameters: {
    pair: { type: "string", description: "Trading pair, contoh: SOL/IDR" },
    timeframe: { type: "string", description: "Timeframe: 15m, 1h, 4h, 1d" }
  }
},
{
  name: "place_buy_order",
  description: "Eksekusi order beli. JANGAN panggil tool ini tanpa konfirmasi kondisi entry yang valid.",
  parameters: {
    pair: { type: "string" },
    amount_idr: { type: "number", description: "Jumlah IDR yang akan dibelikan" },
    order_type: { type: "string", enum: ["market", "limit"] },
    limit_price: { type: "number", description: "Harga limit (wajib jika order_type = limit)" }
  }
},
{
  name: "place_sell_order",
  description: "Eksekusi order jual posisi yang ada",
  parameters: {
    pair: { type: "string" },
    amount_coin: { type: "number", description: "Jumlah koin yang dijual" },
    order_type: { type: "string", enum: ["market", "limit"] },
    limit_price: { type: "number" }
  }
},
{
  name: "get_my_positions",
  description: "Lihat semua posisi aktif saat ini beserta P&L unrealized"
},
{
  name: "get_market_summary",
  description: "Rangkuman kondisi market: harga, volume, perubahan 24h untuk pair tertentu",
  parameters: {
    pair: { type: "string" }
  }
},
{
  name: "update_config",
  description: "Ubah parameter konfigurasi seperti stop_loss, take_profit, max_positions",
  parameters: {
    key: { type: "string" },
    value: { type: "number" }
  }
},
{
  name: "add_lesson",
  description: "Tambah pelajaran baru ke knowledge base",
  parameters: {
    content: { type: "string" },
    role: { type: "string", enum: ["SCREENER", "MANAGER", "GENERAL", "ALL"] },
    pinned: { type: "boolean" }
  }
}
```

---

### 3.4 Safety Gates (`tools/executor.js`)

Sebelum setiap eksekusi order:

```
1. Apakah tool terdaftar di toolMap? → jika tidak, reject
2. Untuk place_buy_order:
   a. Apakah posisi aktif < maxPositions?
   b. Apakah saldo cukup + gas reserve terjaga?
   c. Apakah pair tidak dalam cooldown?
   d. Apakah amount tidak melebihi maxDeployment?
   e. Apakah pair sudah punya posisi aktif?
3. Untuk place_sell_order:
   a. Apakah posisi ini benar-benar ada?
   b. Apakah amount tidak melebihi yang dimiliki?
4. Eksekusi jika semua lolos
5. Post-eksekusi: kirim notifikasi Telegram + catat di decision log
```

**Once-per-session locks:**
- `place_buy_order` → lock setelah dipanggil (tidak bisa retry pair yang sama dalam satu siklus)
- `place_sell_order` → lock hanya jika sukses

---

### 3.5 Market Screener (`tools/screening.js`)

**Pipeline discovery:**
```
1. Ambil semua pair dari exchange
2. Hard filter:
   - Volume 24h minimum (default: Rp 500 juta)
   - Spread maksimum (default: 0.5%)
   - Exclude pair dalam cooldown
   - Exclude pair dengan posisi aktif
3. Scoring formula:
   score = (momentum_score × 40)
         + (volume_score × 30)
         + (volatility_score × 20)
         + (trend_score × 10)
4. Ambil top 5 kandidat
5. Enrich dengan technical indicators
6. Kirim ke LLM untuk final selection
```

**Volatility scoring:**
- Terlalu rendah (< 0.5% per hari) → skor rendah, susah profit
- Ideal (1–5% per hari) → skor tinggi
- Terlalu tinggi (> 10% per hari) → skor rendah, terlalu berisiko

---

### 3.6 Technical Indicators (`tools/indicators.js`)

Indikator yang dihitung dari OHLCV data:

| Indikator | Fungsi |
|---|---|
| RSI (14) | Deteksi overbought/oversold |
| MA20 / MA50 | Trend direction |
| Bollinger Bands | Volatilitas + support/resistance |
| MACD | Momentum dan crossover signal |
| Volume MA | Konfirmasi volume di atas rata-rata |
| ATR (14) | Average True Range untuk stop loss dinamis |

Semua diformat sebagai teks ringkas untuk LLM:
```
SOL/IDR Indicators (1h):
- RSI: 42 (neutral, approaching oversold)
- MA20: 2.445.000 (price below, bearish)
- MA50: 2.380.000 (price above, bullish)
- BB: Lower 2.320.000 / Mid 2.450.000 / Upper 2.580.000
- MACD: -2.100 (bearish momentum)
- Volume: 1.2x MA (above average)
```

---

### 3.7 Learning System (`lessons.js`)

**Siklus belajar:**
```
Trade selesai (profit/loss)
  → record_trade_outcome()
    → kategorisasi: GREAT / GOOD / NEUTRAL / POOR / BAD
    → generate pelajaran teks
    → simpan ke lessons.json

Setiap 5 trade selesai:
  → analyze_performance_cluster()
    → bandingkan winner vs loser patterns
    → adjust thresholds (max 20% per step):
      - min_volume_24h
      - max_volatility
      - min_rsi_entry
      - max_spread
```

**Kategori outcome:**
```
GREAT  → profit > 5%
GOOD   → profit 1–5%
NEUTRAL → profit/loss < 1%
POOR   → loss 1–5%
BAD    → loss > 5%
```

**Contoh lesson yang di-generate:**
```
[SCREENER] AVOID: pair dengan spread > 0.3% saat volume rendah — 
  4 dari 5 trade di kondisi ini menghasilkan loss karena slippage besar.

[MANAGER] PREFER: exit sebagian (50%) saat profit mencapai 3%, 
  hold sisanya dengan trailing stop — strategi ini +40% lebih 
  efisien dari full exit di take profit.
```

**3-tier lesson retrieval:**
1. **Pinned** (5 lessons) — pola high-confidence, selalu disertakan
2. **Role-matched** (5 lessons) — relevan dengan SCREENER/MANAGER/GENERAL
3. **Recent** (5 lessons) — sinyal terbaru

---

### 3.8 System Prompts (`prompt.js`)

**SCREENER prompt inti:**
```
Kamu adalah APEX SCREENER — spesialis pencarian peluang trading.

PRINSIP UTAMA:
- Sabar adalah keuntungan. Lebih baik tidak trade daripada trade di kondisi buruk.
- Selalu konfirmasi minimal 2 indikator sebelum entry.
- JANGAN pernah klaim order terjadi tanpa benar-benar memanggil tool.

STATE SAAT INI:
{current_portfolio}

PELAJARAN HISTORIS:
{lessons}

KONFIGURASI AKTIF:
{config}
```

**MANAGER prompt inti:**
```
Kamu adalah APEX MANAGER — spesialis manajemen posisi aktif.

ATURAN EXIT (cek urutan ini):
1. Stop loss tercapai? → jual SEKARANG
2. Take profit tercapai? → jual atau set trailing
3. Durasi hold > batas? → evaluasi hold/jual
4. Volume pair turun >50%? → pertimbangkan exit
5. Semua aman? → hold, pantau terus

POSISI AKTIF:
{active_positions}

PELAJARAN HISTORIS:
{lessons}
```

---

### 3.9 State Management (`state.js`)

```javascript
// Struktur state
{
  positions: [
    {
      id: "pos_001",
      pair: "SOL/IDR",
      strategy: "DCA_INTELLIGENT",
      entry_price: 2450000,
      amount_coin: 0.0408,
      amount_idr: 100000,
      entry_time: "2026-05-12T10:00:00Z",
      stop_loss: 2205000,        // -10%
      take_profit: 2695000,      // +10%
      trailing_tp_active: false,
      trailing_tp_peak: null,
      status: "active",
      order_id: "12345"
    }
  ],
  balance: {
    IDR: 900000,
    reserved: 100000             // modal di posisi aktif
  },
  cooldowns: {
    "SOL/IDR": "2026-05-12T11:00:00Z"
  },
  session_locks: []              // pair yang locked dalam sesi ini
}
```

---

## 4. Konfigurasi (`config.js` + `user-config.json`)

```javascript
// Default config
{
  // Risk Management
  maxPositions: 3,
  maxDeploymentIDR: 100000,      // Rp 100.000 per posisi
  minBalanceReserve: 50000,      // Rp 50.000 cadangan gas

  // Exit Conditions
  stopLoss: -0.10,               // -10%
  takeProfit: 0.10,              // +10%
  trailingTpTrigger: 0.05,       // aktifkan trailing setelah +5%
  trailingTpRetracement: 0.02,   // exit kalau turun 2% dari peak
  maxHoldDurationHours: 72,      // max hold 3 hari

  // Screening
  minVolume24hIDR: 500000000,    // Rp 500 juta
  maxSpread: 0.005,              // 0.5%
  minVolatilityDay: 0.005,       // min 0.5% per hari
  maxVolatilityDay: 0.10,        // max 10% per hari

  // Scheduling
  managerIntervalMinutes: 5,
  screenerIntervalMinutes: 30,
  healthCheckIntervalMinutes: 60,

  // LLM
  model: "anthropic/claude-haiku-4-5-20251001",  // model utama
  fallbackModel: "mistralai/mistral-7b-instruct:free",
  temperature: 0.3,
  maxTokens: 4096,

  // Exchange
  exchange: "indodax",
  dryRun: false
}
```

---

## 5. Environment Variables (`.env`)

```bash
# Wajib
INDODAX_API_KEY=your_api_key
INDODAX_API_SECRET=your_api_secret

# LLM (pilih salah satu)
OPENROUTER_API_KEY=your_openrouter_key
# LM_STUDIO_BASE_URL=http://localhost:1234/v1  # alternatif lokal

# Opsional
TELEGRAM_BOT_TOKEN=your_bot_token
TELEGRAM_CHAT_ID=your_chat_id

# Safety
DRY_RUN=true   # set false kalau sudah siap live
```

---

## 6. Alur Schedulling

```
App Start
  │
  ├── Health Check (setiap 60 menit)
  │     └── Cek koneksi exchange, saldo, posisi
  │
  ├── MANAGER Loop (setiap 5 menit)
  │     ├── Cek exit conditions deterministik
  │     └── Jika ada yang perlu dievaluasi → panggil MANAGER agent
  │
  └── SCREENER Loop (setiap 30 menit)
        ├── Apakah posisi aktif < maxPositions?
        ├── Ya → jalankan SCREENER agent
        └── Tidak → skip, log "max positions reached"
```

---

## 7. Tech Stack

| Komponen | Teknologi |
|---|---|
| Runtime | Node.js 18+ |
| LLM Provider | OpenRouter API (primary) / LM Studio (local) |
| Exchange API | Indodax REST API |
| Technical Analysis | `technicalindicators` npm package |
| Process Manager | PM2 |
| Telegram | `node-telegram-bot-api` |
| Scheduling | `node-cron` |
| Config Storage | JSON files (lessons.json, state.json) |
| Logging | `winston` atau custom logger |

---

## 8. Security Considerations

1. **Private key / API secret** — simpan di `.env`, chmod 600, jangan pernah commit ke git
2. **Rate limiting** — semua request ke exchange pakai retry dengan exponential backoff
3. **Input validation** — semua parameter tool divalidasi sebelum eksekusi
4. **Dry-run default** — `DRY_RUN=true` secara default sampai user aktif set ke false
5. **Decision log sanitization** — trim teks panjang, strip newlines, prevent injection
6. **No root on VPS** — jalankan dengan user non-root, bukan sudo

---

## 9. Perbedaan dengan Meridian

| Aspek | Meridian | APEX |
|---|---|---|
| Exchange | Meteora DEX (Solana) | Indodax CEX |
| Aset deployment | SOL + DLMM LP | IDR + spot orders |
| Kompleksitas posisi | LP bins, range management | Buy/sell orders |
| Wallet | Solana keypair (on-chain) | Exchange API key |
| Fee mechanism | Claim dari LP pool | Spread + trading fee |
| Learning trigger | 5 posisi closed | 5 trade closed |
| Architecture | Sama (ReAct, lessons, safety gates) | Sama |

---

## 10. Estimasi Waktu Pengembangan

| Phase | Durasi | Output |
|---|---|---|
| Setup & boilerplate | 3 hari | Struktur file, config, logger |
| Indodax API wrapper | 3 hari | exchange.js lengkap + dry-run |
| ReAct loop dasar | 4 hari | agent.js + prompt.js |
| Stop loss / take profit | 2 hari | state.js + exit logic |
| Telegram notifikasi | 2 hari | telegram.js |
| **MVP siap test** | **~2 minggu** | |
| Technical indicators | 3 hari | indicators.js |
| Market screener | 4 hari | screening.js |
| Learning system | 5 hari | lessons.js |
| CLI lengkap | 2 hari | cli.js |
| **Full v1.0** | **~4 minggu tambahan** | |
