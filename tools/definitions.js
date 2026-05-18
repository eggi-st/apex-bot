const tools = [
  {
    name: 'get_market_summary',
    description: 'Ambil ringkasan kondisi market untuk pair tertentu: harga terkini, volume 24h, perubahan harga, spread order book.',
    input_schema: {
      type: 'object',
      properties: {
        pair: { type: 'string', description: 'Trading pair, contoh: SOL/IDR, BTC/IDR' },
      },
      required: ['pair'],
    },
  },
  {
    name: 'get_technical_indicators',
    description: 'Ambil indikator teknikal (RSI, MA20, MA50, Bollinger Bands, MACD, Volume MA) untuk pair dan timeframe tertentu.',
    input_schema: {
      type: 'object',
      properties: {
        pair: { type: 'string', description: 'Trading pair' },
        timeframe: { type: 'string', enum: ['15m', '1h', '4h', '1d'], description: 'Timeframe analisis' },
      },
      required: ['pair', 'timeframe'],  // BUG-7: timeframe wajib, tanpanya tool tidak tahu TF mana
    },
  },
  {
    name: 'discover_pairs',
    description: 'Scan semua trading pair aktif di exchange, filter yang memenuhi kriteria minimum volume dan spread.',
    input_schema: {
      type: 'object',
      properties: {
        min_volume_24h: { type: 'number', description: 'Minimum volume 24 jam dalam IDR (default: 500000000)' },
        max_spread: { type: 'number', description: 'Maksimum spread sebagai desimal (default: 0.005 = 0.5%)' },
      },
    },
  },
  {
    name: 'get_top_candidates',
    description: 'Ranking pair terbaik berdasarkan scoring formula (momentum, volume, volatilitas, trend). Gunakan setelah discover_pairs.',
    input_schema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Jumlah kandidat yang dikembalikan (default: 5)' },
      },
    },
  },
  {
    name: 'get_my_positions',
    description: 'Lihat semua posisi aktif saat ini beserta P&L unrealized, stop loss, take profit, dan durasi hold.',
    input_schema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'get_balance',
    description: 'Lihat saldo IDR tersedia dan semua koin yang dimiliki di exchange.',
    input_schema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'place_buy_order',
    description: 'Eksekusi order BELI. PERHATIAN: Selalu verifikasi kondisi entry yang valid sebelum memanggil tool ini. JANGAN klaim order berhasil tanpa benar-benar memanggil tool ini.',
    input_schema: {
      type: 'object',
      properties: {
        pair: { type: 'string', description: 'Trading pair, contoh: SOL/IDR' },
        amount_idr: { type: 'number', description: 'Jumlah IDR yang akan dibelikan' },
        strategy: { type: 'string', description: 'Nama strategi (opsional, default: RULE_ENGINE). Nilai: DCA_INTELLIGENT, GRID, TREND_FOLLOWING, MEAN_REVERSION, RULE_ENGINE' },
        stop_loss_percent: { type: 'number', minimum: -0.5, maximum: -0.01, description: 'Stop loss dalam persen negatif, contoh: -0.10 untuk -10%. Harus antara -0.01 (-1%) dan -0.50 (-50%)' },  // BUG-6: tambah range guard
        take_profit_percent: { type: 'number', description: 'Take profit dalam persen positif, contoh: 0.10 untuk +10%' },
        order_type: { type: 'string', enum: ['market', 'limit'], description: 'Tipe order (default: market)' },
        limit_price: { type: 'number', description: 'Harga limit (wajib jika order_type = limit)' },
        reasoning: { type: 'string', description: 'Alasan entry, min 20 karakter' },
      },
      required: ['pair', 'amount_idr', 'reasoning'],
    },
  },
  {
    name: 'place_sell_order',
    description: 'Eksekusi order JUAL posisi yang ada. JANGAN klaim berhasil tanpa benar-benar memanggil tool ini.',
    input_schema: {
      type: 'object',
      properties: {
        pair: { type: 'string', description: 'Trading pair yang akan dijual' },
        reason: { type: 'string', description: 'Alasan exit: STOP_LOSS, TAKE_PROFIT, TRAILING_TP, MAX_HOLD, MANUAL, dll' },
        order_type: { type: 'string', enum: ['market', 'limit'], description: 'Tipe order (default: market)' },
        limit_price: { type: 'number', description: 'Harga limit (opsional)' },
      },
      required: ['pair', 'reason'],
    },
  },
  {
    name: 'update_config',
    description: 'Ubah parameter konfigurasi bot seperti stop_loss, take_profit, max_positions, dll.',
    input_schema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Nama parameter config yang akan diubah' },
        value: { type: 'number', description: 'Nilai baru' },
        reason: { type: 'string', description: 'Alasan perubahan' },
      },
      required: ['key', 'value', 'reason'],
    },
  },
  {
    name: 'get_sentiment',
    description: 'Ambil Fear & Greed Index dan analisis orderbook depth untuk pair tertentu.',
    input_schema: {
      type: 'object',
      properties: {
        pair: { type: 'string', description: 'Trading pair untuk orderbook analysis (opsional)' },
      },
    },
  },
  {
    name: 'setup_grid',
    description: 'Setup grid trading | pasang jaring order buy/sell otomatis dalam range harga. Cocok untuk market sideways.',
    input_schema: {
      type: 'object',
      properties: {
        pair: { type: 'string', description: 'Trading pair, contoh: SOL/IDR' },
        total_capital_idr: { type: 'number', description: 'Total modal IDR untuk grid ini' },
        grid_count: { type: 'number', description: 'Jumlah level grid (default: 5)' },
        lower_price: { type: 'number', description: 'Harga batas bawah (opsional, default: auto dari ATR)' },
        upper_price: { type: 'number', description: 'Harga batas atas (opsional, default: auto dari ATR)' },
        reasoning: { type: 'string', description: 'Alasan setup grid ini' },
      },
      required: ['pair', 'total_capital_idr', 'reasoning'],
    },
  },
  {
    name: 'get_active_grids',
    description: 'Lihat semua grid trading yang sedang aktif beserta profit dan progress-nya.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'close_grid',
    description: 'Tutup grid trading dan cancel semua open orders.',
    input_schema: {
      type: 'object',
      properties: {
        grid_id: { type: 'string', description: 'ID grid yang akan ditutup' },
      },
      required: ['grid_id'],
    },
  },
  {
    name: 'add_lesson',
    description: 'Tambah pelajaran baru ke knowledge base berdasarkan observasi atau hasil trade.',
    input_schema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Isi pelajaran, min 20 karakter' },
        role: { type: 'string', enum: ['SCREENER', 'MANAGER', 'GENERAL', 'ALL'], description: 'Untuk agent mana pelajaran ini relevan' },
        pinned: { type: 'boolean', description: 'Apakah selalu disertakan dalam konteks (default: false)' },
      },
      required: ['content', 'role'],
    },
  },
];

function getToolsForRole(role) {
  const roleMap = {
    SCREENER: ['get_market_summary', 'get_technical_indicators', 'get_sentiment', 'discover_pairs', 'get_top_candidates', 'get_balance', 'place_buy_order', 'setup_grid', 'add_lesson', 'update_config'],
    MANAGER: ['get_my_positions', 'get_market_summary', 'get_technical_indicators', 'get_sentiment', 'get_balance', 'place_sell_order', 'get_active_grids', 'close_grid', 'add_lesson', 'update_config'],
    GENERAL: tools.map((t) => t.name),
  };
  const allowed = roleMap[role] || roleMap.GENERAL;
  return tools.filter((t) => allowed.includes(t.name));
}

module.exports = { tools, getToolsForRole };
