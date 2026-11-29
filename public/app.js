// ─── Auth ─────────────────────────────────────────────────────────────────────
const AUTH_STORAGE_KEY = 'apex_auth_token';

function getAuthToken() {
  try { return localStorage.getItem(AUTH_STORAGE_KEY) || null; } catch { return null; }
}

function setAuthToken(token) {
  try {
    if (token) localStorage.setItem(AUTH_STORAGE_KEY, token);
    else localStorage.removeItem(AUTH_STORAGE_KEY);
  } catch { /* private browsing */ }
}

async function submitLogin() {
  const pwInput = document.getElementById('login-password');
  const pw      = pwInput ? pwInput.value : '';
  if (!pw) return;
  const errEl = document.getElementById('login-error');
  const btn   = document.getElementById('login-submit-btn');
  errEl.classList.add('hidden');
  if (btn)     { btn.disabled = true; btn.textContent = 'Memverifikasi...'; }
  if (pwInput) { pwInput.disabled = true; }
  let selectAfter = false;
  try {
    const res  = await fetch('/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pw }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) {
      setAuthToken(data.token); // null = server terbuka (no password)
      document.getElementById('login-overlay').classList.add('hidden');
      _setLogoutVisible(!!data.token);
      // Reconnect WS langsung dengan token baru, reset backoff
      _wsReconnectDelay = 3000;
      if (state.ws) { try { state.ws.onclose = null; state.ws.close(); } catch {} state.ws = null; }
      connectWebSocket();
      loadDashboard();
    } else {
      errEl.textContent = data.error || 'Password salah';
      errEl.classList.remove('hidden');
      if (res.status !== 429) selectAfter = true;
    }
  } catch {
    errEl.textContent = 'Server tidak terjangkau';
    errEl.classList.remove('hidden');
  } finally {
    if (btn)     { btn.disabled = false; btn.textContent = 'Masuk'; }
    if (pwInput) { pwInput.disabled = false; if (selectAfter) pwInput.select(); }
  }
}

function logout() {
  setAuthToken(null);
  _setLogoutVisible(false);
  // Null-kan onclose dulu agar tidak trigger reconnect loop setelah logout
  if (state.ws) { try { state.ws.onclose = null; state.ws.close(); } catch {} state.ws = null; state.wsReady = false; }
  document.getElementById('login-overlay').classList.remove('hidden');
  const pw = document.getElementById('login-password');
  if (pw) { pw.value = ''; pw.focus(); }
}

function _setLogoutVisible(show) {
  const btn = document.getElementById('btn-logout');
  if (btn) btn.classList.toggle('hidden', !show);
}

async function checkAuth() {
  // Coba token tersimpan dulu
  const saved = getAuthToken();
  if (saved) {
    const ok = await _verifyToken(saved);
    if (ok) {
      _setLogoutVisible(true); // token valid → tampilkan logout
      return;
    }
    setAuthToken(null); // token expired/invalid → hapus
  }
  // Coba tanpa token (server mungkin tidak pakai password)
  const res = await fetch('/api/status').catch(() => ({ status: 0 }));
  if (res.status === 0) return;   // server tidak terjangkau
  if (res.status !== 401) return; // server terbuka (no password)
  // Perlu login
  document.getElementById('login-overlay').classList.remove('hidden');
  document.getElementById('login-password').focus();
}

async function _verifyToken(token) {
  try {
    const res = await fetch('/api/status', { headers: { 'x-auth-token': token } });
    return res.status !== 401;
  } catch { return false; }
}

// ─── State ────────────────────────────────────────────────────────────────────
const state = {
  ws: null,
  wsReady: false,
  currentPage: 'dashboard',
  paused: false,
  isDryRun: false,
  config: {},
  defaults: {},
  pendingConfigChanges: {},
};

// ─── Dashboard position view mode (compact / detail) ─────────────────────────
let dashViewMode = (() => { try { return localStorage.getItem('dashViewMode') || 'compact'; } catch { return 'compact'; } })();

function setPosView(mode) {
  dashViewMode = mode;
  try { localStorage.setItem('dashViewMode', mode); } catch {}
  document.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.classList.toggle('pos-mode-active', btn.dataset.mode === mode);
  });
  if (state.currentPage === 'dashboard') loadDashboard();
}

// ─── Init ─────────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  applyConfigTipsState();
  // Init dashboard pos-view toggle buttons
  document.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.classList.toggle('pos-mode-active', btn.dataset.mode === dashViewMode);
  });
  await checkAuth();
  connectWebSocket();
  showPage('dashboard'); // showPage sudah memanggil loadDashboard() — tidak perlu panggil lagi (BUG-5)
  refreshMarketHealth();
  updateBotStatus('idle');
  setInterval(refreshPositionPrices, 15000);
  setInterval(refreshMarketHealth, 15 * 60 * 1000); // setiap 15 menit (sesuai cache TTL)
});

// ─── WebSocket ────────────────────────────────────────────────────────────────
// ─── Online / Offline detection ──────────────────────────────────────────────

let _offlineDismissTimer = null;

function updateConnectionBanner() {
  const banner  = document.getElementById('offline-banner');
  const icon    = document.getElementById('offline-icon');
  const msg     = document.getElementById('offline-msg');
  const spinner = document.getElementById('offline-spinner');
  if (!banner) return;

  const online  = navigator.onLine;
  const wsOk    = state.wsReady;

  if (!online) {
    // Internet benar-benar putus
    clearTimeout(_offlineDismissTimer);
    banner.style.background = '#450a0a';
    banner.style.color = '#fca5a5';
    banner.style.borderBottom = '1px solid #7f1d1d';
    icon.textContent    = '✕';
    msg.textContent     = 'Internet terputus | semua data berhenti diperbarui';
    spinner.classList.add('hidden');
    banner.classList.remove('hidden');
  } else if (!wsOk) {
    // Internet OK tapi server tidak bisa dijangkau
    clearTimeout(_offlineDismissTimer);
    banner.style.background = '#431407';
    banner.style.color = '#fdba74';
    banner.style.borderBottom = '1px solid #7c2d12';
    icon.textContent    = '⟳';
    msg.textContent     = 'Server tidak dapat dijangkau | mencoba reconnect...';
    spinner.classList.remove('hidden');
    banner.classList.remove('hidden');
  } else {
    // Kembali online | flash hijau sebentar lalu hilang
    if (banner.classList.contains('hidden')) return;
    banner.style.background = '#052e16';
    banner.style.color = '#86efac';
    banner.style.borderBottom = '1px solid #14532d';
    icon.textContent    = '✓';
    msg.textContent     = 'Koneksi kembali normal';
    spinner.classList.add('hidden');
    clearTimeout(_offlineDismissTimer);
    _offlineDismissTimer = setTimeout(() => banner.classList.add('hidden'), 2500);
  }
}

window.addEventListener('offline', () => {
  state.wsReady = false;
  setWsIndicator(false);
  updateConnectionBanner();
});

window.addEventListener('online', () => {
  // wsReady akan di-set true saat WebSocket onopen
  updateConnectionBanner();
});

let _wsReconnectDelay = 3000;

function connectWebSocket() {
  const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
  const token = getAuthToken();
  const wsUrl = `${protocol}://${location.host}${token ? '/?token=' + token : ''}`;
  state.ws = new WebSocket(wsUrl);

  state.ws.onopen = () => {
    state.wsReady = true;
    _wsReconnectDelay = 3000;
    setWsIndicator(true);
    updateConnectionBanner();
    logLine('system', 'WebSocket terhubung');
  };

  state.ws.onclose = () => {
    state.wsReady = false;
    setWsIndicator(false);
    updateConnectionBanner();
    // BUG-F13 FIX: reset busy flags saat WS putus agar tombol tidak stuck disabled selamanya.
    // agent_done/agent_error tidak akan datang jika koneksi terputus saat agent masih jalan.
    if (_screenerBusy) { _screenerBusy = false; logLine('warn', 'Screener flag direset (WS putus)'); }
    if (_managerBusy)  { _managerBusy  = false; logLine('warn', 'Manager flag direset (WS putus)'); }
    logLine('warn', `WebSocket terputus, reconnect dalam ${_wsReconnectDelay / 1000}s...`);
    setTimeout(connectWebSocket, _wsReconnectDelay);
    _wsReconnectDelay = Math.min(_wsReconnectDelay * 2, 60000);
  };

  state.ws.onerror = () => {
    state.wsReady = false;
    setWsIndicator(false);
    updateConnectionBanner();
  };

  state.ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      handleWsMessage(msg);
    } catch { /* ignore malformed */ }
  };
}

function handleWsMessage(msg) {
  switch (msg.type) {
    case 'position_update':
      updatePositionCard(msg.data);
      break;

    case 'connected':
      state.isDryRun = !!msg.dryRun;
      if (msg.dryRun) {
        document.getElementById('dry-run-label').classList.remove('hidden');
        document.getElementById('dry-run-badge').classList.remove('hidden');
      }
      break;

    case 'log':
      logLine(msg.level, msg.message);
      break;

    case 'agent_start':
      logLine('agent', `▶ ${msg.role} agent dimulai`);
      showToast(`${msg.role} agent berjalan...`, 'info');
      updateBotStatus(`${msg.role} running...`);
      break;

    case 'agent_done':
      logLine('agent', `✓ ${msg.role} selesai${msg.result ? ': ' + msg.result : ''}`);
      showToast(`${msg.role} selesai`, 'success');
      updateBotStatus('idle');
      // Reset busy flag | tombol "Run Screener/Manager" aktif kembali
      if (msg.role === 'SCREENER') _screenerBusy = false;
      if (msg.role === 'MANAGER')  _managerBusy  = false;
      if (msg.role === 'SCREENER' || msg.role === 'MANAGER') {
        loadDashboardDebounced();
      }
      break;

    case 'agent_error':
      logLine('error', `✗ ${msg.role} error: ${msg.error}`);
      showToast(`Error: ${msg.error}`, 'error');
      updateBotStatus('error');
      // Reset busy flag | pastikan tombol tidak stuck disabled setelah error
      if (msg.role === 'SCREENER') _screenerBusy = false;
      if (msg.role === 'MANAGER')  _managerBusy  = false;
      break;

    case 'trade': {
      const tradeType = msg.action === 'buy' ? 'trade-buy' : 'trade-sell';
      logLine(tradeType, `${msg.action.toUpperCase()} ${msg.pair}: ${msg.result}`);
      // Hanya tampilkan toast untuk sell yang nyata (bukan partial_sell tanpa pair, dll.)
      if (msg.pair) {
        showToast(`${msg.action.toUpperCase()} ${msg.pair}`, msg.action === 'buy' ? 'success' : 'warn');
      }
      // Debounced agar multiple trade events berurutan tidak memicu banyak fetch sekaligus
      loadDashboardDebounced();
      break;
    }

    case 'notification':
      logLine('system', msg.message);
      showToast(msg.message, 'info');
      break;

    case 'bot_paused':
      state.paused = true;
      updatePauseButton();
      showToast('Bot di-pause', 'warn');
      break;

    case 'bot_resumed':
      state.paused = false;
      updatePauseButton();
      showToast('Bot dilanjutkan', 'success');
      break;

    case 'config_updated':
      showToast(`Config: ${msg.key} = ${msg.value}`, 'info');
      break;

    case 'grid_created':
      showToast(`Grid setup: ${msg.pair}`, 'success');
      if (state.currentPage === 'grids') loadGrids();
      break;

    case 'grid_closed':
      showToast(`Grid ditutup`, 'warn');
      if (state.currentPage === 'grids') loadGrids();
      break;
  }
}

// ─── Page Navigation ──────────────────────────────────────────────────────────
function showPage(name) {
  document.querySelectorAll('.page').forEach((p) => {
    p.classList.add('hidden');
    p.style.display = 'none';
  });
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.remove('active'));

  const page = document.getElementById(`page-${name}`);
  if (page) {
    page.classList.remove('hidden');
    page.style.display = name === 'pnlcal' ? 'flex' : '';
  }

  const btn = document.querySelector(`[data-page="${name}"]`);
  if (btn) btn.classList.add('active');

  const titles = { dashboard: 'Dashboard', market: 'Market', log: 'Agent Log', lessons: 'Lessons', grids: 'Grid Trading', pnlcal: 'PnL Calendar', config: 'Config', backtest: 'Backtest' };
  document.getElementById('page-title').textContent = titles[name] || name;

  state.currentPage = name;

  if (name === 'config') loadConfig();
  if (name === 'dashboard') loadDashboard();
  if (name === 'grids') loadGrids();
  if (name === 'lessons') loadLessons();
  if (name === 'pnlcal') loadPnlCalendar();
}

// ─── Dashboard ────────────────────────────────────────────────────────────────

// Debounce helper | cegah multiple rapid-fire calls dari WebSocket events
// (misal: exit-poller + manager_done terpicu dalam < 1 detik)
let _dashDebounce = null;
function loadDashboardDebounced(delayMs = 600) {
  clearTimeout(_dashDebounce);
  _dashDebounce = setTimeout(() => loadDashboard(), delayMs);
}

// ── Pagination state untuk Riwayat Tertutup & Keputusan Terbaru ──────────────
// Initial load kecil (cepat), user klik "Tampilkan lebih banyak" untuk +batch.
// Cumulative | semua data yang sudah dimuat disimpan di memori, tidak refetch.
const PAGE_SIZE_CLOSED   = 20;
const PAGE_SIZE_DECISION = 5;
const _pagState = {
  closed:   { rows: [], total: 0, hasMore: false, loading: false },
  decision: { rows: [], total: 0, hasMore: false, loading: false },
};

async function loadDashboard() {
  try {
  const [statusRes, balanceRes, statsRes, historyRes, posRes_, tradeHistRes] = await Promise.allSettled([
    api('/status'),
    api('/balance'),
    api('/stats'),
    api(`/history?count=${PAGE_SIZE_DECISION}&offset=0`),
    api('/positions'),
    api(`/trade-history?limit=${PAGE_SIZE_CLOSED}&offset=0`),
  ]);
  const status    = statusRes.status    === 'fulfilled' ? statusRes.value    : { ok: false };
  const balance   = balanceRes.status   === 'fulfilled' ? balanceRes.value   : { ok: false };
  const stats     = statsRes.status     === 'fulfilled' ? statsRes.value     : { ok: false };
  const history   = historyRes.status   === 'fulfilled' ? historyRes.value   : { ok: false };
  const posRes    = posRes_.status      === 'fulfilled' ? posRes_.value      : { ok: false };
  const tradeHist = tradeHistRes.status === 'fulfilled' ? tradeHistRes.value : { ok: false };

  // Stats
  const isDry = !!(status.ok ? status.dryRun : false);
  state.isDryRun = isDry;
  const minReserve = status.ok ? (status.minBalanceReserve || 50000) : 50000;
  const availableIdr = balance.ok ? balance.data.idr : 0;
  const isVirtual = !!(balance.ok && balance.data && balance.data.virtual);

  // Badge: REAL vs VIRTUAL vs SIMULASI
  const idrBadge      = document.getElementById('stat-idr-badge');
  const deployedBadge = document.getElementById('stat-deployed-badge');
  const deployedLabel = document.getElementById('stat-deployed-label');
  const deployedNote  = document.getElementById('stat-deployed-note');
  const deployedCard  = document.getElementById('stat-deployed-card');

  if (isDry) {
    if (idrBadge) {
      idrBadge.innerHTML = isVirtual
        ? '<span class="badge badge-yellow" style="font-size:0.6rem;padding:1px 5px">VIRTUAL</span>'
        : '<span class="badge badge-green" style="font-size:0.6rem;padding:1px 5px">REAL</span>';
    }
    if (deployedBadge) deployedBadge.innerHTML = '<span class="badge badge-yellow" style="font-size:0.6rem;padding:1px 5px">SIMULASI</span>';
    if (deployedLabel) deployedLabel.textContent = 'Simulasi Terpakai';
    if (deployedCard) deployedCard.style.setProperty('--stat-accent', '#6b7280');
    const statDeployed = document.getElementById('stat-deployed');
    if (statDeployed) statDeployed.className = 'stat-value text-gray-400';
    if (deployedNote) {
      deployedNote.classList.remove('hidden');
      deployedNote.textContent = isVirtual
        ? 'Mengurangi saldo virtual, bukan saldo nyata Indodax'
        : 'Tidak mengurangi saldo nyata';
    }
  } else {
    if (idrBadge) idrBadge.innerHTML      = '';
    if (deployedBadge) deployedBadge.innerHTML = '<span class="badge badge-green" style="font-size:0.6rem;padding:1px 5px">REAL</span>';
    if (deployedLabel) deployedLabel.textContent = 'Modal Terpakai';
    if (deployedCard) deployedCard.style.setProperty('--stat-accent', '#eab308');
    const statDeployed = document.getElementById('stat-deployed');
    if (statDeployed) statDeployed.className = 'stat-value text-yellow-400';
    if (deployedNote) deployedNote.classList.add('hidden');
  }

  if (balance.ok) {
    document.getElementById('stat-idr').textContent = formatIDR(availableIdr);
    document.getElementById('stat-idr-sub').textContent = isVirtual
      ? 'saldo virtual'
      : (isDry ? 'saldo nyata Indodax' : 'tersedia');
    if (isDry && !isVirtual) document.getElementById('stat-idr-bar-wrap').classList.add('hidden');
  }
  if (status.ok) {
    document.getElementById('stat-positions').textContent = `${status.positions} / ${status.maxPositions}`;
    state.paused = status.paused;
    updatePauseButton();

    // Circuit breaker alert
    const alertEl = document.getElementById('circuit-breaker-alert');
    if (status.circuitBreakerHit) {
      alertEl.classList.remove('hidden');
      document.getElementById('circuit-breaker-msg').textContent =
        `Kerugian hari ini: ${formatIDR(Math.abs(status.dailyLossIDR))} dari limit ${formatIDR(status.dailyLossLimitIDR)}. Entry baru diblokir sampai besok.`;
    } else {
      alertEl.classList.add('hidden');
    }

    // Daily loss card | tampilkan hanya kalau limit diset
    const lossCard = document.getElementById('daily-loss-card');
    if (status.dailyLossLimitIDR > 0) {
      lossCard.style.display = '';
      const loss = Math.abs(status.dailyLossIDR || 0);
      const limit = status.dailyLossLimitIDR;
      const pct = Math.min(100, loss / limit * 100);
      document.getElementById('stat-daily-loss').textContent = formatIDR(loss);
      document.getElementById('stat-daily-loss-limit').textContent = `limit: ${formatIDR(limit)}`;
      const bar = document.getElementById('daily-loss-bar');
      bar.style.width = `${pct}%`;
      bar.className = `h-1.5 rounded-full transition-all ${pct >= 100 ? 'bg-red-500' : pct >= 70 ? 'bg-yellow-500' : 'bg-orange-500'}`;
    } else {
      lossCard.style.display = 'none';
    }
  }
  if (stats.ok && stats.data.total > 0) {
    const pnl = stats.data.totalPnlIDR || 0;
    const pnlEl = document.getElementById('stat-pnl');
    pnlEl.textContent = (pnl >= 0 ? '+' : '') + formatIDR(pnl);
    pnlEl.className = `stat-value ${pnl >= 0 ? 'pnl-positive' : 'pnl-negative'}`;
    document.getElementById('stat-winrate').textContent = stats.data.winRate || '|';
    // Mini stats in actions panel
    const ttEl = document.getElementById('dash-total-trades');
    const bestEl = document.getElementById('dash-best-trade');
    const avgEl = document.getElementById('dash-avg-pnl');
    if (ttEl) ttEl.textContent = stats.data.total;
    if (bestEl && stats.data.bestTrade != null) bestEl.textContent = `+${pct(stats.data.bestTrade)}`;
    if (avgEl && stats.data.avgPnlPercent != null) {
      const avg = stats.data.avgPnlPercent;
      avgEl.textContent = (avg >= 0 ? '+' : '') + pct(avg);
      avgEl.className = `dash-mini-value ${avg >= 0 ? 'pnl-positive' : 'pnl-negative'}`;
    }
  } else {
    document.getElementById('stat-pnl').textContent = '|';
    document.getElementById('stat-winrate').textContent = '|';
  }

  // Active positions mini
  const posEl = document.getElementById('dashboard-positions');
  if (posRes.ok && posRes.data.length) {
    const deployed = posRes.data.reduce((sum, p) => sum + (p.amountIDR || 0), 0);
    const upnlIDR  = posRes.data.reduce((sum, p) => sum + (p.pnlIDR   || 0), 0);
    const totalVal = deployed + upnlIDR;
    const upnlSign = upnlIDR >= 0 ? '+' : '';
    // Update portfolio detail di stat card
    const portfolioDetail = document.getElementById('stat-portfolio-detail');
    if (portfolioDetail) {
      portfolioDetail.classList.remove('hidden');
      const upnlEl = document.getElementById('stat-upnl');
      const portEl = document.getElementById('stat-portfolio-val');
      if (upnlEl) { upnlEl.textContent = `${upnlSign}${formatIDR(upnlIDR)}`; upnlEl.className = `font-semibold ${upnlIDR >= 0 ? 'pnl-positive' : 'pnl-negative'}`; upnlEl.style.fontSize = '0.72rem'; }
      if (portEl) portEl.textContent = formatIDR(totalVal);
    }

    document.getElementById('stat-deployed').textContent = formatIDR(deployed);
    document.getElementById('stat-deployed-sub').textContent = `${posRes.data.length} posisi${isDry ? ' (simulasi)' : ''}`;

    // Usage bar saldo | live, atau dry-run dengan saldo virtual (kas simulasi ikut berkurang)
    if ((!isDry || isVirtual) && balance.ok) {
      const total = availableIdr + deployed;
      const usedPct  = total > 0 ? Math.round(deployed / total * 100) : 0;
      const availPct = 100 - usedPct;
      const nearMin  = availableIdr <= minReserve * 1.5;
      const atMin    = availableIdr <= minReserve;

      const barWrap  = document.getElementById('stat-idr-bar-wrap');
      const barEl    = document.getElementById('stat-idr-bar');
      const warnEl   = document.getElementById('stat-idr-warn');
      const cardEl   = document.getElementById('stat-idr-card');

      barWrap.classList.remove('hidden');
      barEl.style.width = `${availPct}%`;
      document.getElementById('stat-idr-bar-label').textContent = `${availPct}% tersisa · ${usedPct}% terpakai`;
      barEl.className = `h-1 rounded-full transition-all ${atMin ? 'bg-red-500' : nearMin ? 'bg-yellow-500' : 'bg-blue-500'}`;
      warnEl.classList.toggle('hidden', !nearMin);
      warnEl.textContent = atMin
        ? '🚫 Saldo di bawah batas minimum | entry diblokir'
        : '⚠ Saldo mendekati batas minimum';
      cardEl.style.setProperty('--stat-accent', atMin ? '#ef4444' : nearMin ? '#eab308' : '#3b82f6');
    }

    posEl.className = dashViewMode === 'compact' ? 'positions-compact-grid' : 'positions-grid';
    posEl.innerHTML = posRes.data.map((p) => dashViewMode === 'compact' ? renderPositionMini(p) : renderPositionCard(p)).join('');
  } else {
    document.getElementById('stat-deployed').textContent = formatIDR(0);
    document.getElementById('stat-deployed-sub').textContent = 'tidak ada posisi';

    if ((!isDry || isVirtual) && balance.ok) {
      const nearMin = availableIdr <= minReserve * 1.5;
      const atMin   = availableIdr <= minReserve;
      const barWrap = document.getElementById('stat-idr-bar-wrap');
      const barEl   = document.getElementById('stat-idr-bar');
      const warnEl  = document.getElementById('stat-idr-warn');
      const cardEl  = document.getElementById('stat-idr-card');
      barWrap.classList.remove('hidden');
      barEl.style.width = '100%';
      document.getElementById('stat-idr-bar-label').textContent = '100% tersisa · 0% terpakai';
      barEl.className = `h-1 rounded-full transition-all ${atMin ? 'bg-red-500' : nearMin ? 'bg-yellow-500' : 'bg-blue-500'}`;
      warnEl.classList.toggle('hidden', !nearMin);
      warnEl.textContent = atMin
        ? '🚫 Saldo di bawah batas minimum | entry diblokir'
        : '⚠ Saldo mendekati batas minimum';
      cardEl.style.setProperty('--stat-accent', atMin ? '#ef4444' : nearMin ? '#eab308' : '#3b82f6');
    }

    posEl.innerHTML = '<span class="text-gray-600">Tidak ada posisi aktif.</span>';
    const portfolioDetail = document.getElementById('stat-portfolio-detail');
    if (portfolioDetail) portfolioDetail.classList.add('hidden');
  }

  // Closed positions (Riwayat Tertutup) | pagination state
  if (tradeHist.ok && tradeHist.data?.length) {
    _pagState.closed.rows    = tradeHist.data;
    _pagState.closed.total   = tradeHist.meta?.total   ?? tradeHist.data.length;
    _pagState.closed.hasMore = !!tradeHist.meta?.hasMore;
  } else {
    _pagState.closed.rows    = [];
    _pagState.closed.total   = 0;
    _pagState.closed.hasMore = false;
  }
  renderClosedSection();

  // Recent decisions | pagination state
  if (history.ok && history.data.length) {
    _pagState.decision.rows    = history.data;
    _pagState.decision.total   = history.meta?.total   ?? history.data.length;
    _pagState.decision.hasMore = !!history.meta?.hasMore;
  } else {
    _pagState.decision.rows    = [];
    _pagState.decision.total   = 0;
    _pagState.decision.hasMore = false;
  }

  renderDecisionSection();
  startHoldTimers(); // BUG-4: timer hold duration berjalan setiap 1 detik setelah render selesai
  loadScreenerDecisions();
  } catch (err) {
    console.error('[dashboard] loadDashboard error:', err);
    logLine('error', `Dashboard error: ${err.message}`);
    document.getElementById('dashboard-positions').innerHTML = '<span class="text-red-400">Error memuat data.</span>';
    document.getElementById('dashboard-history').innerHTML = '<span class="text-red-400">Error memuat data.</span>';
  }
}

// ─── Screener Decisions ───────────────────────────────────────────────────────
async function loadScreenerDecisions() {
  const listEl    = document.getElementById('screener-decisions-list');
  const summaryEl = document.getElementById('screener-decisions-summary');
  if (!listEl) return;

  const res = await api('/screener-decisions?limit=15');
  if (!res.ok) {
    listEl.innerHTML = '<span class="text-red-400 text-xs">Gagal memuat.</span>';
    return;
  }

  // Summary bar 14 hari
  const stats = res.stats || [];
  if (stats.length === 0) {
    if (summaryEl) summaryEl.textContent = '14 hari: belum ada data';
  } else {
    const total = stats.reduce((s, r) => s + r.n, 0);
    const parts = stats.map(r => {
      const pct = Math.round(r.n / total * 100);
      const color = r.verdict === 'approve' ? 'text-green-400' : r.verdict === 'veto' ? 'text-yellow-400' : 'text-red-400';
      return `<span class="${color}">${r.verdict} ${r.n} (${pct}%)</span>`;
    });
    if (summaryEl) summaryEl.innerHTML = `14 hari: ${parts.join(' &nbsp;/&nbsp; ')}`;
  }

  // Tabel rows
  const rows = res.data || [];
  if (rows.length === 0) {
    listEl.innerHTML = '<div class="text-gray-500 text-xs py-2">Belum ada keputusan screener. Data akan muncul setelah siklus screener pertama berjalan.</div>';
    return;
  }

  const verdictBadge = v => {
    if (v === 'approve') return '<span class="badge badge-green" style="font-size:0.6rem;padding:1px 6px">approve</span>';
    if (v === 'veto')    return '<span class="badge badge-yellow" style="font-size:0.6rem;padding:1px 6px">veto</span>';
    return '<span class="badge badge-red" style="font-size:0.6rem;padding:1px 6px">error</span>';
  };

  listEl.innerHTML = `
    <table class="w-full text-xs" style="border-collapse:collapse">
      <thead>
        <tr class="text-gray-500 border-b border-gray-800">
          <th class="text-left py-1 pr-2 font-normal">Waktu</th>
          <th class="text-left py-1 pr-2 font-normal">Pair</th>
          <th class="text-center py-1 pr-2 font-normal">Score</th>
          <th class="text-center py-1 pr-2 font-normal">Verdict</th>
          <th class="text-center py-1 font-normal">LLM calls</th>
        </tr>
      </thead>
      <tbody>
        ${rows.map(r => `
          <tr class="border-b border-gray-900 hover:bg-gray-900">
            <td class="py-1 pr-2 text-gray-500">${(() => { const d = new Date(r.timestamp); const dd = String(d.getDate()).padStart(2,'0'); const mm = String(d.getMonth()+1).padStart(2,'0'); const hh = String(d.getHours()).padStart(2,'0'); const mi = String(d.getMinutes()).padStart(2,'0'); return `${dd}/${mm}, ${hh}:${mi}`; })()}</td>
            <td class="py-1 pr-2 text-gray-300">${escHtml(r.candidate_pair || '—')}</td>
            <td class="py-1 pr-2 text-center text-gray-400">${r.candidate_score != null ? r.candidate_score : '—'}</td>
            <td class="py-1 pr-2 text-center">${verdictBadge(r.verdict)}</td>
            <td class="py-1 text-center text-gray-500">${r.llm_call_count != null ? r.llm_call_count : '—'}</td>
          </tr>`).join('')}
      </tbody>
    </table>`;
}

// ─── Positions ────────────────────────────────────────────────────────────────
async function loadPositions() { return loadDashboard(); }

async function syncWithIndodax() {
  const btn = document.getElementById('btn-sync-indodax');
  const panel = document.getElementById('reconcile-panel');
  if (!panel) return;

  // Cek dry-run di client side | tidak perlu hit API
  if (state.isDryRun) {
    panel.classList.remove('hidden');
    panel.innerHTML = `<div class="config-banner config-banner-gray">🧪 <strong>Mode Simulasi (Dry Run)</strong> | Tidak ada coin nyata di Indodax. Reconciliation hanya berlaku di mode real trading.</div>`;
    setTimeout(() => panel.classList.add('hidden'), 5000);
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Memeriksa...';
  panel.classList.remove('hidden');
  panel.innerHTML = '<div class="text-gray-500 text-sm py-2">Menghubungi Indodax...</div>';

  const res = await api('/reconcile');
  btn.disabled = false;
  btn.innerHTML = `<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/></svg> Sync Indodax`;

  if (!res.ok) {
    panel.innerHTML = `<div class="config-banner config-banner-orange"><strong>Error:</strong> ${escHtml(res.error || 'Gagal menghubungi Indodax.')}</div>`;
    return;
  }

  if (res.dryRun) {
    panel.innerHTML = `<div class="config-banner config-banner-gray">🧪 <strong>Mode Simulasi (Dry Run)</strong> | Tidak ada coin nyata di Indodax. Reconciliation hanya berlaku di mode real trading.</div>`;
    setTimeout(() => panel.classList.add('hidden'), 5000);
    return;
  }

  if (!res.data?.length) {
    panel.innerHTML = `<div class="config-banner config-banner-blue">Tidak ada posisi aktif untuk diverifikasi.</div>`;
    setTimeout(() => panel.classList.add('hidden'), 4000);
    return;
  }

  const allOk = res.data.every((r) => r.ok);
  const rows = res.data.map((r) => {
    const icon = r.ok ? '✓' : '⚠';
    const color = r.ok ? '#22c55e' : '#f59e0b';
    const detail = r.ok
      ? `${r.coinSymbol} tersedia: ${r.actualCoin.toFixed(6)} (ekspektasi ≥ ${(r.expectedCoin * 0.9).toFixed(6)})`
      : `${r.coinSymbol} di Indodax: ${r.actualCoin.toFixed(6)}, tapi posisi butuh ${r.expectedCoin.toFixed(6)} | kemungkinan dijual manual!`;
    return `<div style="display:flex;gap:8px;align-items:flex-start;padding:4px 0;border-bottom:1px solid #1f2937">
      <span style="color:${color};font-weight:600;min-width:16px">${icon}</span>
      <div><span style="color:#f3f4f6;font-weight:500">${r.pair}</span> <span style="color:#6b7280;font-size:0.75rem">${detail}</span></div>
    </div>`;
  }).join('');

  const bannerClass = allOk ? 'config-banner-blue' : 'config-banner-orange';
  const summary = allOk
    ? `Semua ${res.data.length} posisi terverifikasi | coin masih ada di Indodax.`
    : `${res.data.filter((r) => !r.ok).length} dari ${res.data.length} posisi tidak ditemukan di Indodax!`;

  panel.innerHTML = `<div class="config-banner ${bannerClass}" style="padding:12px">
    <div style="font-weight:600;margin-bottom:8px">Hasil Sync Indodax | ${new Date().toLocaleTimeString('id-ID')}</div>
    <p style="margin-bottom:8px">${summary}</p>
    <div style="font-size:0.78rem">${rows}</div>
    ${!allOk ? '<p style="margin-top:8px;font-size:0.78rem;color:#fbbf24">Posisi yang tidak ditemukan perlu ditutup manual dari halaman ini agar data bot tetap akurat.</p>' : ''}
  </div>`;
}

// Badge kategori token | dipakai di position card, closed row, dll.
// Return string kosong bila kategori tidak tersedia.
function renderCategoryBadge(category) {
  if (!category) return '';
  const classMap = {
    large_cap: 'badge-cat-large',
    mid_cap:   'badge-cat-mid',
    small_cap: 'badge-cat-small',
    memecoin:  'badge-cat-meme',
  };
  const labelMap = {
    large_cap: 'Large',
    mid_cap:   'Mid',
    small_cap: 'Small',
    memecoin:  'Meme',
  };
  const cls = classMap[category] || 'badge-gray';
  const label = labelMap[category] || category;
  return `<span class="badge ${cls}" title="Kategori token: ${category}">${label}</span>`;
}

function formatHoldDuration(ms) {
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}j ${m.toString().padStart(2,'0')}m ${s.toString().padStart(2,'0')}dtk`;
  return `${m}m ${s.toString().padStart(2,'0')}dtk`;
}

let holdTimerInterval = null;
function startHoldTimers() {
  if (holdTimerInterval) clearInterval(holdTimerInterval);
  holdTimerInterval = setInterval(() => {
    document.querySelectorAll('[data-entry-time]').forEach((el) => {
      const entry = new Date(el.dataset.entryTime).getTime();
      el.textContent = formatHoldDuration(Date.now() - entry);
    });
  }, 1000);
}

function calcProgressDot(current, slPrice, tpPrice) {
  const range = tpPrice - slPrice;
  if (range <= 0) return 50;
  return Math.max(2, Math.min(98, (current - slPrice) / range * 100));
}

function renderPositionCard(p) {
  const pnl = p.pnlPercent || 0;
  const pnlSign = pnl >= 0 ? '+' : '';
  const pnlClass = pnl >= 0 ? 'pnl-positive' : 'pnl-negative';
  const cardClass = pnl >= 0 ? 'profit' : 'loss';
  const holdInit = formatHoldDuration(Date.now() - new Date(p.entryTime).getTime());
  const pairId = p.pair.replace('/', '-');

  const breakevenBadge = p.breakevenActive
    ? `<span class="badge badge-blue" title="SL dipindah ke breakeven">BE</span>` : '';
  const trailingBadge = p.trailingTpActive
    ? `<span class="badge badge-yellow" title="Trailing TP aktif">TTp</span>` : '';
  const categoryBadge = renderCategoryBadge(p.category);

  const tpPrice  = p.entryPrice * (1 + (p.takeProfit || 0));
  const slPrice  = p.entryPrice * (1 + (p.stopLoss  || 0));
  const hasilTP  = (p.amountIDR || 0) * (1 + (p.takeProfit || 0));
  const current  = p.currentPrice || p.entryPrice;
  const dotPct   = calcProgressDot(current, slPrice, tpPrice);
  const entryPct = calcProgressDot(p.entryPrice, slPrice, tpPrice);

  return `
    <div class="pos-card ${cardClass}" id="pos-card-${pairId}">
      <!-- Header -->
      <div class="pos-card-header">
        <div class="flex items-center gap-2 flex-wrap">
          <span class="pos-pair">${p.pair}</span>
          ${categoryBadge}
          <span class="badge badge-gray">${p.strategy}</span>
          ${breakevenBadge}${trailingBadge}
        </div>
        <div class="flex items-center gap-2">
          <span class="pos-hold-timer" data-entry-time="${p.entryTime}">${holdInit}</span>
          <button onclick="showSellModal('${p.pair}')" class="pos-sell-btn">Jual</button>
        </div>
      </div>

      <!-- Body: PnL + info grid -->
      <div class="pos-card-body">
        <div class="pos-pnl-section">
          <div class="pos-pnl-pct ${pnlClass}" id="pnl-${pairId}">${pnlSign}${pct(pnl)}</div>
          <div class="pos-pnl-idr ${pnlClass}" id="pnlidr-${pairId}">${pnlSign}${formatIDR(p.pnlIDR || 0)}</div>
        </div>
        <div class="pos-divider"></div>
        <div class="pos-info-grid">
          <div class="pos-info-row">
            <span class="pos-info-label">Entry</span>
            <span class="pos-info-value">${formatIDR(p.entryPrice)}</span>
          </div>
          <div class="pos-info-row">
            <span class="pos-info-label">Sekarang</span>
            <span class="pos-info-value" id="price-${pairId}" data-raw="${current}">${formatIDR(current)}</span>
          </div>
          <div class="pos-info-row">
            <span class="pos-info-label">Modal</span>
            <span class="pos-info-value">${formatIDR(p.amountIDR)}</span>
          </div>
          <div class="pos-info-row">
            <span class="pos-info-label">Hasil TP</span>
            <span class="pos-info-value text-green-400">~${formatIDR(hasilTP)}</span>
          </div>
        </div>
      </div>

      <!-- Progress bar SL → TP -->
      <div class="pos-progress-section">
        <div class="pos-progress-labels">
          <span class="text-red-400">SL ${formatIDR(slPrice)}</span>
          <span class="text-gray-600">${p.breakevenActive ? 'BE &nbsp;·&nbsp; ' + pct(p.takeProfit) : pct(p.stopLoss) + ' &nbsp;·&nbsp; ' + pct(p.takeProfit)}</span>
          <span class="text-green-400">TP ${formatIDR(tpPrice)}</span>
        </div>
        <div class="pos-progress-track">
          <div class="pos-progress-entry" style="left:${entryPct}%" title="Harga entry"></div>
          <div class="pos-progress-dot" id="dot-${pairId}" style="left:${dotPct}%"></div>
        </div>
        <div class="pos-progress-footer">
          <span>← stop loss</span>
          <span id="curprice-bar-${pairId}" class="pos-curprice-label text-gray-400" style="left:${dotPct}%">${formatIDR(current)}</span>
          <span>take profit →</span>
        </div>
      </div>
    </div>`;
}

function renderPositionMini(p) {
  const pnl       = p.pnlPercent || 0;
  const pnlSign   = pnl >= 0 ? '+' : '';
  const pnlClass  = pnl >= 0 ? 'pnl-positive' : 'pnl-negative';
  const accentCls = pnl > 0 ? 'pm-win' : pnl < 0 ? 'pm-loss' : 'pm-neutral';
  const pairId    = p.pair.replace('/', '-');
  const current   = p.currentPrice || p.entryPrice;
  const tpPrice   = p.entryPrice * (1 + (p.takeProfit || 0));
  const slPrice   = p.entryPrice * (1 + (p.stopLoss  || 0));
  const dotPct    = calcProgressDot(current, slPrice, tpPrice);

  // SL / TP labels | include price for context
  const slPct  = pct(p.stopLoss);
  const tpPct  = pct(p.takeProfit);

  // P&L in IDR
  const pnlIdr     = p.pnlIDR != null ? (p.pnlIDR >= 0 ? '+' : '') + formatIDR(p.pnlIDR) : '';
  const pnlIdrCls  = (p.pnlIDR || 0) >= 0 ? 'pnl-positive' : 'pnl-negative';

  // Hold duration (live timer)
  const holdInit   = p.entryTime ? formatHoldDuration(Date.now() - new Date(p.entryTime).getTime()) : '|';
  const entryTime  = p.entryTime || '';

  // Badges
  const beBadge   = p.breakevenActive ? `<span class="pm-badge pm-badge-blue" title="SL dipindah ke breakeven">BE</span>` : '';
  const ttBadge   = p.trailingTpActive ? `<span class="pm-badge pm-badge-yellow" title="Trailing TP aktif">↑TP</span>` : '';
  const ptBadge   = p.partialTpHit ? `<span class="pm-badge pm-badge-gray" title="Partial TP sudah dieksekusi">½</span>` : '';
  const ladderCfg = (state.config?.tpLadder || []);
  const ladderBadge = (ladderCfg.length > 0 && (p.tpLadderHit ?? 0) > 0 && !p.trailingTpActive)
    ? `<span class="pm-badge pm-badge-orange" title="TP Ladder: ${p.tpLadderHit}/${ladderCfg.length} tier selesai">L${p.tpLadderHit}/${ladderCfg.length}</span>`
    : '';

  return `
    <div class="pos-mini ${accentCls}">
      <!-- Row 1: pair + badges | P&L besar | jual -->
      <div class="pm-row1">
        <div class="pm-left">
          <span class="pm-pair">${p.pair}</span>
          ${beBadge}${ttBadge}${ptBadge}${ladderBadge}
        </div>
        <div class="pm-pnl ${pnlClass}" id="mini-pnl-${pairId}">${pnlSign}${pct(pnl)}</div>
        <button onclick="showSellModal('${p.pair}')" class="pm-sell">Jual</button>
      </div>
      <!-- Row 2: progress bar SL → TP -->
      <div class="pm-bar-wrap">
        <div class="pos-mini-track">
          <div class="pos-mini-dot" style="left:${dotPct}%"></div>
        </div>
        <div class="pm-bar-labels">
          <span class="pm-sl-lbl">${slPct}</span>
          <span class="pm-tp-lbl">${tpPct}</span>
        </div>
      </div>
      <!-- Row 3: entry → current | hold | IDR P&L -->
      <div class="pm-row3">
        <span class="pm-prices">${formatIDR(p.entryPrice)} <span class="pm-arrow">→</span> ${formatIDR(current)}</span>
        <span class="pm-hold" data-entry-time="${entryTime}">${holdInit}</span>
        <!-- BUG-F12 FIX: tambah id agar WebSocket position_update bisa update IDR P&L di compact-view -->
        <span id="mini-pnlidr-${pairId}" class="pm-pnl-idr ${pnlIdrCls}">${pnlIdr}</span>
      </div>
    </div>`;
}

// Render section Riwayat Tertutup dari _pagState.closed (cumulative).
function renderClosedSection() {
  const closedEl = document.getElementById('closed-positions-list');
  const countEl  = document.getElementById('closed-count');
  if (!closedEl) return;

  const rows  = _pagState.closed.rows;
  const total = _pagState.closed.total;

  if (!rows.length) {
    if (countEl) countEl.textContent = '';
    closedEl.innerHTML = '<p class="text-gray-600 text-sm py-2">Belum ada riwayat transaksi.</p>';
    return;
  }

  // Count footer: "20 dari 145" supaya user tahu yang dimuat baru sebagian
  if (countEl) {
    countEl.textContent = total > rows.length
      ? `${rows.length} dari ${total} trade`
      : `${total} trade`;
  }

  const wins   = rows.filter(t => (t.pnlPercent || 0) > 0).length;
  const losses = rows.filter(t => (t.pnlPercent || 0) <= 0).length;
  const netPnl = rows.reduce((s, t) => s + (t.pnlIDR || 0), 0);
  const netSign = netPnl >= 0 ? '+' : '';
  const netCls  = netPnl >= 0 ? 'pnl-positive' : 'pnl-negative';
  const summary = `<div class="closed-summary">
    <span class="closed-summary-wins">✓ ${wins} menang</span>
    <span class="closed-summary-losses">✗ ${losses} kalah</span>
    <span class="closed-summary-net ${netCls}">${netSign}${formatIDR(netPnl)}</span>
  </div>`;

  const grid = `<div class="closed-grid">${rows.map(renderClosedRow).join('')}</div>`;

  const loadMoreBtn = _pagState.closed.hasMore
    ? `<div class="load-more-wrap">
         <button class="load-more-btn" onclick="loadMoreClosed()" ${_pagState.closed.loading ? 'disabled' : ''}>
           ${_pagState.closed.loading ? 'Memuat...' : `Tampilkan ${Math.min(PAGE_SIZE_CLOSED, total - rows.length)} lagi`}
         </button>
       </div>`
    : (total > PAGE_SIZE_CLOSED
        ? `<div class="load-more-wrap"><span class="text-gray-600 text-xs">Semua ${total} trade sudah ditampilkan</span></div>`
        : '');

  closedEl.innerHTML = summary + grid + loadMoreBtn;
}

async function loadMoreClosed() {
  if (_pagState.closed.loading || !_pagState.closed.hasMore) return;
  _pagState.closed.loading = true;
  renderClosedSection(); // refresh untuk show "Memuat..."

  try {
    const offset = _pagState.closed.rows.length;
    const res = await api(`/trade-history?limit=${PAGE_SIZE_CLOSED}&offset=${offset}`);
    if (res.ok && Array.isArray(res.data)) {
      _pagState.closed.rows.push(...res.data);
      _pagState.closed.total   = res.meta?.total   ?? _pagState.closed.rows.length;
      _pagState.closed.hasMore = !!res.meta?.hasMore;
    }
  } catch (err) {
    logLine('error', `Load more closed gagal: ${err.message}`);
  } finally {
    _pagState.closed.loading = false;
    renderClosedSection();
  }
}

// Render Keputusan Terbaru (decision log) dari _pagState.decision.
function renderDecisionSection() {
  const histEl = document.getElementById('dashboard-history');
  if (!histEl) return;

  const rows  = _pagState.decision.rows;
  const total = _pagState.decision.total;

  if (!rows.length) {
    histEl.innerHTML = '<span class="text-gray-600">Belum ada keputusan.</span>';
    return;
  }

  const rowsHtml = rows.map((d) => renderDecisionRow(d)).join('');
  const loadMoreBtn = _pagState.decision.hasMore
    ? `<div class="load-more-wrap">
         <button class="load-more-btn" onclick="loadMoreDecisions()" ${_pagState.decision.loading ? 'disabled' : ''}>
           ${_pagState.decision.loading ? 'Memuat...' : `Tampilkan ${Math.min(PAGE_SIZE_DECISION * 2, total - rows.length)} lagi`}
         </button>
       </div>`
    : (total > PAGE_SIZE_DECISION
        ? `<div class="load-more-wrap"><span class="text-gray-600 text-xs">Semua ${total} keputusan sudah ditampilkan</span></div>`
        : '');

  histEl.innerHTML = rowsHtml + loadMoreBtn;
}

async function loadMoreDecisions() {
  if (_pagState.decision.loading || !_pagState.decision.hasMore) return;
  _pagState.decision.loading = true;
  renderDecisionSection();

  try {
    const offset = _pagState.decision.rows.length;
    // Load 2x batch sekali | decision log lebih ringan
    const count = PAGE_SIZE_DECISION * 2;
    const res = await api(`/history?count=${count}&offset=${offset}`);
    if (res.ok && Array.isArray(res.data)) {
      _pagState.decision.rows.push(...res.data);
      _pagState.decision.total   = res.meta?.total   ?? _pagState.decision.rows.length;
      _pagState.decision.hasMore = !!res.meta?.hasMore;
    }
  } catch (err) {
    logLine('error', `Load more decisions gagal: ${err.message}`);
  } finally {
    _pagState.decision.loading = false;
    renderDecisionSection();
  }
}

function renderClosedRow(p) {
  const pnl      = p.pnlPercent || 0;
  const pnlSign  = pnl >= 0 ? '+' : '';
  const pnlClass = pnl >= 0 ? 'pnl-positive' : 'pnl-negative';
  const borderCls = pnl > 0 ? 'closed-win' : pnl < 0 ? 'closed-loss' : 'closed-neutral';

  // Hold duration | singkat: "24h 5m" atau "45m" (drop detik & 0-minute)
  let holdStr = '';
  let holdMs = null;
  if (p.holdHours != null && !isNaN(p.holdHours)) {
    holdMs = p.holdHours * 3600000;
  } else if (p.exitTime && p.entryTime) {
    const exit  = new Date(p.exitTime);
    const entry = new Date(p.entryTime);
    if (!isNaN(exit) && !isNaN(entry)) holdMs = exit - entry;
  }
  if (holdMs != null) {
    const totalMin = Math.floor(holdMs / 60000);
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    holdStr = h > 0 ? `${h}h${m > 0 ? ` ${m}m` : ''}` : `${m}m`;
  }

  // Tanggal singkat | "15 Mei 21:58" (tanpa detik & tanpa 'pukul')
  let closedDate = '|';
  const closedRaw = p.closedAt || p.exitTime;
  if (closedRaw) {
    const d = new Date(closedRaw);
    if (!isNaN(d)) {
      closedDate = d.toLocaleString('id-ID', { day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit' })
        .replace('.', ':');
    }
  }

  // Price direction arrow
  const hasPrice    = p.entryPrice > 0 && p.exitPrice > 0;
  const priceArrow  = hasPrice ? (p.exitPrice >= p.entryPrice ? '↑' : '↓') : '';
  const arrowCls    = hasPrice ? (p.exitPrice >= p.entryPrice ? 'cr-arrow-up' : 'cr-arrow-down') : '';

  // Exit reason badge | APA yang trigger exit (SL/BE/TP/MaxHold/dll)
  let exitBadge = '';
  if (p.exitReason) {
    const map = {
      STOP_LOSS      : 'SL',
      BREAKEVEN_STOP : 'BE',
      TAKE_PROFIT    : 'TP',
      TRAILING_TP    : 'Trail',
      PARTIAL_TP     : 'Partial',
      ROI_TABLE      : 'ROI',
      MAX_HOLD       : 'MaxHold',
      MANUAL         : 'Manual',
    };
    const titles = {
      STOP_LOSS      : 'Stop Loss | harga turun ke SL threshold',
      BREAKEVEN_STOP : 'Breakeven Exit | protection bekerja, exit di ~0%',
      TAKE_PROFIT    : 'Take Profit | target tercapai',
      TRAILING_TP    : 'Trailing TP | profit terkunci setelah turun dari peak',
      PARTIAL_TP     : 'Partial Take Profit | jual sebagian',
      ROI_TABLE      : 'ROI Table | time-decay exit',
      MAX_HOLD       : 'Batas waktu hold tercapai',
      MANUAL         : 'Manual sell',
    };
    const text  = map[p.exitReason] || p.exitReason.replace(/_/g, ' ');
    const title = titles[p.exitReason] || '';
    const cls = p.exitReason === 'STOP_LOSS' ? 'badge-red'
             : p.exitReason === 'BREAKEVEN_STOP' ? 'badge-yellow'
             : p.exitReason === 'MAX_HOLD' ? 'badge-yellow'
             : p.exitReason === 'ROI_TABLE' ? 'badge-blue'
             : 'badge-green';
    exitBadge = `<span class="badge ${cls} cc-badge" title="${title}">${text}</span>`;
  }

  // Outcome badge | kualitas trade dari Darwinian lessons (GREAT/GOOD/NEUTRAL/POOR/BAD)
  // Berbeda dari exitReason: outcome = "seberapa bagus hasilnya secara P&L",
  // exitReason = "trigger apa yang membuat exit terjadi".
  let outcomeBadge = '';
  if (p.outcome) {
    const cls = ['GREAT','GOOD'].includes(p.outcome) ? 'badge-green'
              : ['BAD','POOR'].includes(p.outcome)   ? 'badge-red'
              : 'badge-gray';
    outcomeBadge = `<span class="badge ${cls} cc-badge" title="Outcome quality: ${p.outcome}">${p.outcome}</span>`;
  }

  const pnlIDRStr = p.pnlIDR != null ? `${pnlSign}${formatIDR(p.pnlIDR)}` : '';

  // 3-row layout | breathable di card lebih lebar (grid 4 col):
  //   Row 1: Pair + Percent (prominent)
  //   Row 2: Category + Outcome + Exit badge + Date·Hold (di kanan)
  //   Row 3: Price arrow + entry→exit + IDR P&L
  return `
    <div class="closed-card ${borderCls}">
      <div class="cc-head">
        <span class="cc-pair">${p.pair}</span>
        <span class="cc-pnl ${pnlClass}">${pnlSign}${pct(pnl)}</span>
      </div>
      <div class="cc-meta">
        ${renderCategoryBadge(p.category)}
        ${outcomeBadge}
        ${exitBadge}
        <span class="cc-date">${closedDate}${holdStr ? ` · ${holdStr}` : ''}</span>
      </div>
      <div class="cc-foot">
        ${hasPrice ? `<span class="cc-price"><span class="${arrowCls}">${priceArrow}</span> ${formatIDR(p.entryPrice)} → ${formatIDR(p.exitPrice)}</span>` : '<span></span>'}
        <span class="cc-idr ${pnlClass}">${pnlIDRStr}</span>
      </div>
    </div>`;
}

function renderDecisionRow(d) {
  const action   = d.action || 'unknown';
  const dotClass = action === 'buy'  ? 'decision-dot-buy'  :
                   action === 'sell' ? 'decision-dot-sell' :
                   action === 'skip' ? 'decision-dot-skip' : 'decision-dot-other';
  const txtClass = action === 'buy'  ? 'decision-action-buy'  :
                   action === 'sell' ? 'decision-action-sell' :
                   action === 'skip' ? 'decision-action-skip' : 'decision-action-other';
  const time = d.timestamp
    ? new Date(d.timestamp).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })
    : '';
  const reason = d.reasoning || '';
  const modeBadge = (action === 'buy' || action === 'sell')
    ? (d.dryRun
        ? `<span class="badge badge-yellow" title="Simulasi">DRY</span>`
        : `<span class="badge badge-green"  title="Order nyata ke Indodax">LIVE</span>`)
    : '';

  // ── Blok detail terstruktur (hanya ada di buy dari executor baru) ──────────
  let detailsHtml = '';
  const dt = d.details;
  if (dt) {
    const SIGNAL_LABEL = {
      rsi_oversold       : 'RSI<35',
      volume_above_ma    : 'Vol↑',
      ma_bullish         : 'MA↑',
      bb_lower_touch     : 'BB-low',
      macd_bullish       : 'MACD↑',
      fear_greed_low     : 'F&G Fear',
      tf4h_bullish       : '4H-MA↑',
      tf4h_bearish       : '4H-MA↓',
      tf4h_oversold      : '4H-RSI<40',
      // Sprint 2a
      volume_strong_spike: 'Vol≥2x',
      rsi_rising         : 'RSI↗',
      multi_tf_oversold  : '1H+4H os',
    };

    // Baris harga / modal / SL / TP
    const priceLine = [
      dt.price  != null ? `<span class="dec-val">${formatIDR(dt.price)}</span>` : null,
      dt.modal  != null ? `Modal <span class="dec-val">${formatIDR(dt.modal)}</span>` : null,
      dt.sl     != null ? `SL <span class="dec-sl">${(dt.sl * 100).toFixed(2)}%</span>` : null,
      dt.tp     != null ? `TP <span class="dec-tp">${(dt.tp * 100).toFixed(2)}%</span>${dt.slTpMethod && dt.slTpMethod !== 'flat' ? ` <span class="dec-dim">(${dt.slTpMethod})</span>` : ''}` : null,
    ].filter(Boolean).join(' · ');

    // Baris sinyal
    let signalsLine = '';
    if (dt.signals && dt.signals.length) {
      const positive  = dt.signals.filter((s) => s !== 'tf4h_bearish');
      const badgesHtml = dt.signals.map((s) => {
        const isBear = s === 'tf4h_bearish';
        return `<span class="dec-signal${isBear ? ' dec-signal-warn' : ''}">${SIGNAL_LABEL[s] || s}</span>`;
      }).join('');
      signalsLine = `<div class="dec-signals"><span class="dec-dim">${positive.length} syarat:</span> ${badgesHtml}</div>`;
    }

    // Baris indikator
    const ind = dt.indicators || {};
    const indParts = [
      ind.rsi1h  != null ? `RSI1H <span class="dec-val">${Math.round(ind.rsi1h)}</span>` : null,
      ind.ma1h              ? `MA <span class="dec-val">${ind.ma1h === 'bullish' ? '▲' : '▼'}</span>` : null,
      ind.adx1h  != null ? `ADX <span class="dec-val">${Math.round(ind.adx1h)}</span>` : null,
      ind.rsi4h  != null ? `RSI4H <span class="dec-val">${Math.round(ind.rsi4h)}</span>` : null,
      ind.ma4h              ? `4H <span class="dec-val">${ind.ma4h === 'bullish' ? '▲' : '▼'}</span>` : null,
      ind.fg     != null ? `F&amp;G <span class="dec-val">${ind.fg}</span>${ind.fg_signal ? ` <span class="dec-dim">(${escHtml(ind.fg_signal)})</span>` : ''}` : null,
    ].filter(Boolean);
    const indLine = indParts.length
      ? `<div class="dec-indicators">${indParts.join(' · ')}</div>`
      : '';

    // Order ID
    const orderLine = dt.orderId
      ? `<div class="dec-orderid">Order ID: ${escHtml(String(dt.orderId))}</div>`
      : '';

    detailsHtml = `
      <div class="dec-trade-info">${priceLine}</div>
      ${signalsLine}
      ${indLine}
      ${orderLine}`;
  } else if (d.outcome) {
    // Fallback untuk entry lama yang tidak punya details
    detailsHtml = `<div class="decision-outcome">${d.outcome}</div>`;
  }

  // Exit reason badge untuk SELL | visual scan cepat (BE/SL/MaxHold/TP).
  // Konsisten dengan closed position card supaya warna sama.
  let exitBadge = '';
  if (action === 'sell' && d.exitReason) {
    const exitMap = {
      STOP_LOSS      : { text: 'SL',       cls: 'badge-red',    title: 'Stop Loss | loss nyata' },
      BREAKEVEN_STOP : { text: 'BE Exit',  cls: 'badge-yellow', title: 'Breakeven Exit | protection bekerja, exit ~0%' },
      TAKE_PROFIT    : { text: 'TP',       cls: 'badge-green',  title: 'Take Profit | target tercapai' },
      TRAILING_TP    : { text: 'Trail TP', cls: 'badge-green',  title: 'Trailing TP | profit terkunci' },
      PARTIAL_TP     : { text: 'Partial',  cls: 'badge-green',  title: 'Partial Take Profit' },
      ROI_TABLE      : { text: 'ROI',      cls: 'badge-blue',   title: 'Time-decay exit' },
      MAX_HOLD       : { text: 'Max Hold', cls: 'badge-yellow', title: 'Batas waktu hold tercapai' },
      MANUAL         : { text: 'Manual',   cls: 'badge-gray',   title: 'Manual sell' },
    };
    const ex = exitMap[d.exitReason];
    if (ex) {
      exitBadge = `<span class="badge ${ex.cls}" title="${ex.title}">${ex.text}</span>`;
    }
  }

  return `
    <div class="decision-row">
      <div class="decision-dot ${dotClass}"></div>
      <div class="decision-body">
        <div class="decision-meta">
          <span class="decision-action ${txtClass}">${action.toUpperCase()}</span>
          ${d.pair ? `<span class="decision-pair">${d.pair}</span>` : ''}
          ${exitBadge}
          ${modeBadge}
          ${d.actor ? `<span class="text-gray-700 text-xs">${d.actor}</span>` : ''}
          <span class="decision-time">${time}</span>
        </div>
        ${detailsHtml}
        ${reason ? `<div class="decision-reason">${reason}</div>` : ''}
      </div>
    </div>`;
}

function updatePositionCard(pos) {
  const key = pos.pair.replace('/', '-');
  const priceEl = document.getElementById(`price-${key}`);
  const pnlEl   = document.getElementById(`pnl-${key}`);
  const dotEl   = document.getElementById(`dot-${key}`);

  if (priceEl) {
    const prev = parseFloat(priceEl.dataset.raw || '0');
    const next = pos.currentPrice || 0;
    priceEl.dataset.raw = next;
    priceEl.textContent = formatIDR(next);
    if (prev && prev !== next) {
      priceEl.classList.remove('price-flash-up', 'price-flash-down');
      void priceEl.offsetWidth;
      priceEl.classList.add(next > prev ? 'price-flash-up' : 'price-flash-down');
    }
    // Update progress dot + footer price label
    if (dotEl && pos.entryPrice) {
      const tpPrice = pos.entryPrice * (1 + (pos.takeProfit || 0));
      const slPrice = pos.entryPrice * (1 + (pos.stopLoss  || 0));
      const dotLeft = `${calcProgressDot(next, slPrice, tpPrice)}%`;
      dotEl.style.left = dotLeft;
      const barPriceEl = document.getElementById(`curprice-bar-${key}`);
      if (barPriceEl) {
        barPriceEl.style.left = dotLeft;
        barPriceEl.textContent = formatIDR(next);
      }
    }
  }

  if (pnlEl) {
    const pnl = pos.pnlPercent || 0;
    const pnlSign = pnl >= 0 ? '+' : '';
    pnlEl.textContent = `${pnlSign}${pct(pnl)}`;
    pnlEl.className = `pos-pnl-pct ${pnl >= 0 ? 'pnl-positive' : 'pnl-negative'}`;

    // Update IDR P&L (same sign as pnlPercent)
    const pnlIdrEl = document.getElementById(`pnlidr-${key}`);
    if (pnlIdrEl) {
      pnlIdrEl.textContent = `${pnlSign}${formatIDR(pos.pnlIDR || 0)}`;
      pnlIdrEl.className = `pos-pnl-idr ${pnl >= 0 ? 'pnl-positive' : 'pnl-negative'}`;
    }
  }

  // Update mini card in dashboard too
  const miniPnl = document.getElementById(`mini-pnl-${key}`);
  if (miniPnl) {
    const pnl = pos.pnlPercent || 0;
    miniPnl.textContent = `${pnl >= 0 ? '+' : ''}${pct(pnl)}`;
    miniPnl.className = `pm-pnl ${pnl >= 0 ? 'pnl-positive' : 'pnl-negative'}`;
  }
  // BUG-F12 FIX: update IDR P&L di compact-view (pm-pnl-idr) yang sebelumnya tidak di-update
  // oleh position_update WebSocket — tampil stale antara 15-second refreshPositionPrices intervals.
  const miniPnlIdr = document.getElementById(`mini-pnlidr-${key}`);
  if (miniPnlIdr) {
    const pnl = pos.pnlPercent || 0;
    const pnlSign = pnl >= 0 ? '+' : '';
    miniPnlIdr.textContent = `${pnlSign}${formatIDR(pos.pnlIDR || 0)}`;
    miniPnlIdr.className = `pm-pnl-idr ${pnl >= 0 ? 'pnl-positive' : 'pnl-negative'}`;
  }
}

async function refreshPositionPrices() {
  if (state.currentPage !== 'dashboard') return;
  const res = await api('/positions');
  if (res.ok && Array.isArray(res.data)) res.data.forEach((p) => updatePositionCard(p));
}

// ─── Market ───────────────────────────────────────────────────────────────────
async function loadTicker() {
  const pair = document.getElementById('ticker-input').value.trim().toUpperCase() || 'BTC/IDR';
  const tf = document.getElementById('tf-select').value;
  document.getElementById('ticker-input').value = pair;

  // BUG-F1 FIX: tambah error handling agar ticker tidak diam saat network error
  let tickerRes, indRes;
  try {
    [tickerRes, indRes] = await Promise.all([
      api(`/ticker/${pair.replace('/', '-')}`),
      api(`/chart/${pair.replace('/', '-')}?tf=${tf}`),
    ]);
  } catch (err) {
    document.getElementById('ticker-result').innerHTML = `<span class="text-red-400">Gagal memuat data: ${err.message}</span>`;
    return;
  }

  const tickerEl = document.getElementById('ticker-result');
  if (tickerRes.ok) {
    const t = tickerRes.data;
    const spreadPct = t.spread != null ? (t.spread * 100).toFixed(3) : null;
    const spreadCls = t.spread == null ? 'text-gray-500' : t.spread < 0.002 ? 'text-green-400' : t.spread < 0.005 ? 'text-yellow-400' : 'text-red-400';
    tickerEl.className = 'mk-ticker-grid';
    tickerEl.innerHTML = [
      { label: 'Harga',     value: formatIDR(t.last),              cls: 'text-white',      big: true },
      { label: 'High 24h',  value: formatIDR(t.high),              cls: 'text-green-400' },
      { label: 'Low 24h',   value: formatIDR(t.low),               cls: 'text-red-400' },
      { label: 'Volume 24h',value: formatIDR(t.volume),            cls: 'text-blue-400' },
      { label: 'Bid / Ask', value: `${formatIDR(t.buy)} / ${formatIDR(t.sell)}`, cls: 'text-gray-300' },
      { label: 'Spread',    value: spreadPct ? spreadPct + '%' : '|', cls: spreadCls },
    ].map((i) => `
      <div class="mk-ticker-item${i.big ? ' mk-ticker-main' : ''}">
        <div class="mk-ticker-label">${i.label}</div>
        <div class="mk-ticker-value ${i.cls}">${i.value}</div>
      </div>`).join('');
    tickerEl.classList.remove('hidden');
  }

  if (indRes.ok && !indRes.data.error) {
    renderIndicators(indRes.data, pair);
  }
}

// ─── Market Sentiment ─────────────────────────────────────────────────────────
function calcSentiment(ind) {
  let bull = 0, bear = 0;
  const add = (b, br) => { bull += b; bear += br; };

  if (ind.rsi != null && !isNaN(ind.rsi)) {
    if (ind.rsi < 35)       add(2, 0);
    else if (ind.rsi < 50)  add(1, 0);
    else if (ind.rsi < 65)  add(0, 1);
    else                    add(0, 2);
  }
  if (ind.maSignal === 'bullish')      add(2, 0);
  else if (ind.maSignal === 'bearish') add(0, 2);
  else                                  add(1, 1);

  if (ind.macd?.trend === 'bullish')      add(1, 0);
  else if (ind.macd?.trend === 'bearish') add(0, 1);
  if (ind.macd?.histogram != null)        ind.macd.histogram > 0 ? add(1, 0) : add(0, 1);
  if (ind.volume?.ratio != null)          ind.volume.ratio > 1.3 ? add(1, 0) : ind.volume.ratio < 0.7 ? add(0, 1) : add(0, 0);

  const total = bull + bear;
  const score = total > 0 ? bull / total : 0.5;
  if (score >= 0.62) return { verdict: 'BULLISH',  color: '#22c55e', bg: 'rgba(20,83,45,0.5)',  score };
  if (score <= 0.38) return { verdict: 'BEARISH',  color: '#ef4444', bg: 'rgba(69,10,10,0.5)',  score };
  return                    { verdict: 'NEUTRAL',  color: '#eab308', bg: 'rgba(66,32,6,0.5)',   score };
}

function renderIndicators(ind, pair) {
  document.getElementById('ind-pair-label').textContent = `${pair} (${ind.timeframe || '?'})`;
  const sf = (v, d = 1) => (v != null && !isNaN(v)) ? Number(v).toFixed(d) : '|';
  const sent = calcSentiment(ind);
  const sentPct = Math.round(sent.score * 100);

  // RSI signal — BUG-3: guard null agar tidak tampil misleading saat data tidak ada
  const rsiSig = ind.rsi == null ? { t: '|',         c: 'sig-gray' }
               : ind.rsi < 30  ? { t: 'OVERSOLD',   c: 'sig-green' }
               : ind.rsi > 70  ? { t: 'OVERBOUGHT', c: 'sig-red' }
               : ind.rsi < 50  ? { t: 'RENDAH',      c: 'sig-yellow' }
               :                 { t: 'TINGGI',       c: 'sig-orange' };
  // MA signal
  const maSig = ind.maSignal === 'bullish' ? { t: 'BULLISH', c: 'sig-green' }
              : ind.maSignal === 'bearish' ? { t: 'BEARISH', c: 'sig-red' }
              :                              { t: 'FLAT',    c: 'sig-gray' };
  // MACD signal
  const macdTrend = ind.macd?.trend;
  const macdSig = macdTrend === 'bullish' ? { t: 'BULLISH', c: 'sig-green' }
                : macdTrend === 'bearish' ? { t: 'BEARISH', c: 'sig-red' }
                :                           { t: 'FLAT',    c: 'sig-gray' };
  const histVal = ind.macd?.histogram;
  const histSig = histVal == null ? { t: '|', c: 'sig-gray' }
                : histVal > 0     ? { t: '↑ NAIK',  c: 'sig-green' }
                :                   { t: '↓ TURUN', c: 'sig-red' };
  // Volume signal
  const volRatio = ind.volume?.ratio;
  const volSig = volRatio > 2.0 ? { t: 'SPIKE!',  c: 'sig-green' }
               : volRatio > 1.3 ? { t: 'TINGGI',  c: 'sig-green' }
               : volRatio > 0.7 ? { t: 'NORMAL',  c: 'sig-yellow' }
               :                  { t: 'SEPI',    c: 'sig-gray' };
  // BB position
  const bbSig = (() => {
    if (!ind.bb) return null;
    const { upper, lower } = ind.bb;
    const cur = ind.currentPrice || ind.ma20;
    if (!cur || upper == null || lower == null || upper === lower) return null; // BUG-8: div/zero kalau pair sangat flat
    const pos = (cur - lower) / (upper - lower);
    return pos > 0.8 ? { t: 'DEKAT UPPER', c: 'sig-red' }
         : pos < 0.2 ? { t: 'DEKAT LOWER', c: 'sig-green' }
         :             { t: 'TENGAH',       c: 'sig-yellow' };
  })();

  // Candle age signal
  const ageMin = ind.candleAgeMs > 0 ? Math.round(ind.candleAgeMs / 60000) : null;
  const ageSig = ageMin == null    ? { t: '|',      c: 'sig-gray'   }
               : ageMin < 90      ? { t: 'FRESH',   c: 'sig-green'  }
               : ageMin < 180     ? { t: 'AGING',   c: 'sig-yellow' }
               :                    { t: 'STALE',   c: 'sig-red'    };

  const rows = [
    { icon: '◑', label: 'RSI (14)',        value: sf(ind.rsi, 1),                          sig: rsiSig },
    { icon: '⟋', label: 'Moving Average',  value: `MA20 ${formatIDR(ind.ma20)}`,            sig: maSig },
    { icon: '⌲', label: 'MACD Trend',      value: `Histogram ${histVal > 0 ? '+' : ''}${sf(histVal, 0)}`, sig: macdSig },
    { icon: '≈', label: 'MACD Histogram',  value: `${histVal > 0 ? '↑' : '↓'} momentum`,  sig: histSig },
    { icon: '▲', label: 'Volume',          value: `${sf(volRatio, 1)}× rata-rata`,          sig: volSig },
    ...(bbSig ? [{ icon: '⊟', label: 'Bollinger Bands', value: `${formatIDR(ind.bb?.lower)} ~ ${formatIDR(ind.bb?.upper)}`, sig: bbSig }] : []),
    { icon: '≋', label: 'ATR Volatilitas', value: formatIDR(ind.atr),                       sig: { t: 'INFO', c: 'sig-blue' } },
    { icon: '⏱', label: 'Candle Age',      value: ageMin != null ? `${ageMin} menit lalu` : '|', sig: ageSig },
  ];

  const el = document.getElementById('indicators-result');
  el.className = ''; // override tailwind grid class dari HTML
  el.innerHTML = `
    <div class="mk-verdict" style="border-color:${sent.color};background:${sent.bg}">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px">
        <div>
          <div class="mk-verdict-label">Sentimen Pasar | ${pair}</div>
          <div class="mk-verdict-main" style="color:${sent.color}">${sent.verdict}</div>
        </div>
        <div style="text-align:right">
          <div style="font-size:2rem;font-weight:800;color:${sent.color};line-height:1">${sentPct}%</div>
          <div style="font-size:0.65rem;color:#6b7280;margin-top:2px">bullish signal</div>
        </div>
      </div>
      <div class="mk-verdict-bar-wrap" style="margin-top:10px">
        <div class="mk-verdict-bar" style="width:${sentPct}%;background:${sent.color}"></div>
      </div>
    </div>
    <div class="mk-signal-list">
      ${rows.map((r) => `
        <div class="mk-signal-row">
          <span class="mk-sig-icon">${r.icon}</span>
          <span class="mk-sig-label">${r.label}</span>
          <span class="mk-sig-value">${r.value}</span>
          <span class="mk-sig-badge ${r.sig.c}">${r.sig.t}</span>
        </div>`).join('')}
    </div>`;

  document.getElementById('indicators-card').classList.remove('hidden');
}

function scoreToRec(score) {
  if (score >= 7.5) return { label: 'STRONG BUY', cls: 'rec-strong' };
  if (score >= 5.5) return { label: 'BUY',        cls: 'rec-buy'    };
  if (score >= 3.5) return { label: 'WATCH',      cls: 'rec-watch'  };
  return                    { label: 'AVOID',      cls: 'rec-avoid'  };
}

function renderCandidateCard(p) {
  const score = p.scores?.total || 0;
  const rec   = scoreToRec(score);
  const chg   = p.priceChange24h;
  const chgTxt = chg != null ? `${chg >= 0 ? '+' : ''}${(chg * 100).toFixed(1)}%` : '|';
  const chgCls = chg > 0.20 ? 'text-yellow-400' : chg > 0 ? 'text-green-400' : 'text-red-400';
  const scorePct = Math.min(100, score / 10 * 100);
  const scoreColor = score >= 7.5 ? '#22c55e' : score >= 5.5 ? '#3b82f6' : score >= 3.5 ? '#eab308' : '#6b7280';
  const spikeTxt = p.volumeSpike != null ? `${p.volumeSpike.toFixed(1)}×` : '|';
  const spikeCls = p.volumeSpike > 3 ? 'text-yellow-400' : '';
  const mcapTxt = p.mcap != null ? `$${(p.mcap / 1000000).toFixed(0)}M` : '|';
  const volTxt  = p.ticker?.volume != null ? `${(p.ticker.volume / 1000000).toFixed(0)}M` : '|';
  const spreadTxt = p.spread != null ? `${(p.spread * 100).toFixed(2)}%` : '|'; // BUG-1: spread null → crash

  return `
    <div class="mk-cand-card" onclick="document.getElementById('ticker-input').value='${p.pair}'; document.getElementById('ticker-input').scrollIntoView({behavior:'smooth'}); loadTicker();" title="Klik untuk lihat analisa ${p.pair}">
      <div class="mk-cand-head">
        <div>
          <div class="mk-cand-pair">${p.pair}</div>
          <div class="mk-cand-price">${formatIDR(p.ticker.last)} <span class="${chgCls}" style="font-size:0.72rem">${chgTxt}</span></div>
        </div>
        <span class="mk-rec-chip ${rec.cls}">${rec.label}</span>
      </div>
      <div class="mk-score-wrap">
        <div class="mk-score-bar-track">
          <div class="mk-score-bar-fill" style="width:${scorePct}%;background:${scoreColor}"></div>
        </div>
        <span class="mk-score-num" style="color:${scoreColor}">${score.toFixed(1)}</span>
      </div>
      <div class="mk-cand-stats">
        <div class="mk-cand-stat"><span class="mk-stat-label">Vol 24h</span><span class="mk-stat-val text-blue-400">${volTxt}</span></div>
        <div class="mk-cand-stat"><span class="mk-stat-label">Spike</span><span class="mk-stat-val ${spikeCls}">${spikeTxt}</span></div>
        <div class="mk-cand-stat"><span class="mk-stat-label">Mkt Cap</span><span class="mk-stat-val">${mcapTxt}</span></div>
        <div class="mk-cand-stat"><span class="mk-stat-label">Spread</span><span class="mk-stat-val">${spreadTxt}</span></div>
      </div>
    </div>`;
}

async function loadPairs() {
  const el = document.getElementById('pairs-list');
  el.innerHTML = '<span class="text-gray-500 text-sm">Scanning pasar...</span>';
  // BUG-F2 FIX: tambah error handling agar spinner tidak stuck selamanya
  let res;
  try { res = await api('/pairs'); }
  catch (err) { el.innerHTML = `<span class="text-red-400">Gagal memuat pair: ${err.message}</span>`; return; }
  if (!res.ok || !res.data.length) {
    el.innerHTML = '<span class="text-gray-600">Tidak ada pair yang memenuhi kriteria saat ini.</span>';
    return;
  }
  const strong = res.data.filter((p) => (p.scores?.total || 0) >= 7.5).length;
  const buy    = res.data.filter((p) => { const s = p.scores?.total || 0; return s >= 5.5 && s < 7.5; }).length;
  const watch  = res.data.filter((p) => { const s = p.scores?.total || 0; return s >= 3.5 && s < 5.5; }).length;
  el.innerHTML = `
    <div class="mk-cand-summary">
      <span class="mk-sum-chip rec-strong">${strong} STRONG BUY</span>
      <span class="mk-sum-chip rec-buy">${buy} BUY</span>
      <span class="mk-sum-chip rec-watch">${watch} WATCH</span>
      <span style="color:#6b7280;font-size:0.7rem;margin-left:auto">${res.data.length} pair di-scan · klik kartu untuk analisa</span>
    </div>
    <div class="mk-cand-grid">${res.data.map(renderCandidateCard).join('')}</div>`;
}

// ─── Agent Log ────────────────────────────────────────────────────────────────
function logLine(type, message) {
  const el = document.getElementById('log-container');
  if (!el) return;

  const time = new Date().toTimeString().slice(0, 8);
  const classMap = {
    info: 'log-info', warn: 'log-warn', error: 'log-error',
    agent: 'log-agent', system: 'log-system',
    'trade-buy': 'log-trade-buy', 'trade-sell': 'log-trade-sell',
  };
  const cls = classMap[type] || 'log-info';

  const line = document.createElement('div');
  line.className = `log-line ${cls}`;
  line.innerHTML = `<span class="log-time">${time}</span>${escHtml(message)}`;
  el.appendChild(line);

  if (document.getElementById('autoscroll')?.checked) {
    el.scrollTop = el.scrollHeight;
  }

  // Max 500 lines
  while (el.children.length > 500) el.removeChild(el.firstChild);
}

function clearLog() {
  const el = document.getElementById('log-container');
  if (el) el.innerHTML = '';
}

async function sendAsk() {
  const input = document.getElementById('ask-input');
  const message = input.value.trim();
  if (!message) return;
  input.value = '';
  logLine('system', `> ${message}`);
  await api('/ask', 'POST', { message });
}

// ─── Quick-ask helper (dipakai oleh chip di Agent Log) ───────────────────────
function quickAsk(message) {
  showPage('log');
  const input = document.getElementById('ask-input');
  if (input) { input.value = message; sendAsk(); }
}

// ─── Config tips toggle ───────────────────────────────────────────────────────
function toggleConfigTips() {
  try {
    const hidden = localStorage.getItem('configTipsHidden') === '1';
    const nowHidden = !hidden;
    localStorage.setItem('configTipsHidden', nowHidden ? '1' : '0');
  } catch { /* private browsing */ }
  applyConfigTipsState();
}

function applyConfigTipsState() {
  let hidden = false;
  try { hidden = localStorage.getItem('configTipsHidden') === '1'; } catch { /* private browsing */ }
  const btn = document.getElementById('btn-toggle-tips');
  const label = document.getElementById('tip-toggle-label');

  if (hidden) {
    document.body.classList.add('tips-hidden');
    if (label) label.textContent = 'Show Tips';
    if (btn) { btn.style.color = '#4b5563'; btn.style.borderColor = '#1f2937'; btn.title = 'Tampilkan tips (i) di semua halaman'; }
  } else {
    document.body.classList.remove('tips-hidden');
    if (label) label.textContent = 'Hide Tips';
    if (btn) { btn.style.color = '#9ca3af'; btn.style.borderColor = '#374151'; btn.title = 'Sembunyikan tips (i) di semua halaman'; }
  }
}

// ─── Config Profiles ──────────────────────────────────────────────────────────

function _fmtProfileVal(key, val) {
  if (val === null || val === undefined) return '—';
  if (Array.isArray(val)) {
    if (val.length === 0) return 'Nonaktif';
    if (key === 'noEntryHoursWIB') return val.map(h => `${String(h).padStart(2,'0')}:00`).join(', ');
    return `[${val.length} item]`;
  }
  if (key.endsWith('IDR'))           return 'Rp ' + Number(val).toLocaleString('id-ID');
  if (key.endsWith('USD'))           return '$' + Number(val).toLocaleString('en-US');
  if (key === 'temperature')         return String(val);
  if (key.includes('Minutes'))       return val + ' mnt';
  if (key.includes('Hours'))         return val + ' jam';
  if (typeof val === 'number' && Math.abs(val) < 2 && val !== 0 && !Number.isInteger(val))
    return (val * 100).toFixed(1) + '%';
  return String(val);
}

async function loadProfileSection() {
  const el = document.getElementById('profile-section');
  if (!el) return;
  const res = await api('/profiles');
  if (!res.ok) { el.innerHTML = ''; return; }
  renderProfileSection(el, res);
}

function renderProfileSection(el, data) {
  const { active, dryRunMode, profiles } = data;

  const ICONS   = { balanced: '⚖️', stabil: '🛡️', dryrun: '🧪', agresif: '🚀' };
  const COLORS  = {
    balanced: { border: 'border-gray-600',   badge: 'bg-gray-700 text-gray-300',    btn: 'bg-gray-700 hover:bg-gray-600 text-gray-200' },
    stabil:   { border: 'border-blue-500',   badge: 'bg-blue-900 text-blue-300',    btn: 'bg-blue-800 hover:bg-blue-700 text-blue-200' },
    dryrun:   { border: 'border-purple-500', badge: 'bg-purple-900 text-purple-300', btn: 'bg-purple-800 hover:bg-purple-700 text-purple-200' },
    agresif:  { border: 'border-orange-500', badge: 'bg-orange-900 text-orange-300', btn: 'bg-orange-800 hover:bg-orange-700 text-orange-200' },
  };

  const cards = Object.entries(profiles).map(([name, p]) => {
    const isActive  = name === active;
    const isLocked  = p.requiresDryRun && !dryRunMode;
    const c = COLORS[name] || COLORS.balanced;
    const borderCls = isActive  ? c.border + ' border-2'
                    : isLocked  ? 'border border-gray-700 opacity-50'
                    :             'border border-gray-700';

    const changesHtml = p.changes.length === 0
      ? `<p class="text-xs text-gray-500 italic">Semua nilai pakai default.</p>`
      : p.changes.map(ch => `
          <div class="flex items-start gap-1 text-xs">
            <span class="text-gray-400 min-w-0 flex-1 truncate" title="${escHtml(ch.key)}">${escHtml(ch.label)}</span>
            <span class="text-gray-500 shrink-0">
              <span class="line-through">${escHtml(_fmtProfileVal(ch.key, ch.from))}</span>
              <span class="text-green-400 ml-1">→ ${escHtml(_fmtProfileVal(ch.key, ch.to))}</span>
            </span>
          </div>`).join('');

    const warningHtml = p.warning
      ? `<div class="mt-2 text-xs text-orange-400 flex gap-1"><span>⚠️</span><span>${escHtml(p.warning)}</span></div>`
      : '';

    const lockedHtml = isLocked
      ? `<div class="mt-2 text-xs text-red-400 flex gap-1 items-center">
           <span>🔒</span>
           <span>Tidak tersedia di mode <strong>live trading</strong>. Aktifkan <code>DRY_RUN=true</code> di .env terlebih dahulu.</span>
         </div>`
      : '';

    const actionHtml = isActive
      ? `<div class="mt-3">
           <span class="text-xs font-semibold px-2 py-1 rounded ${c.badge}">✓ Aktif</span>
         </div>`
      : isLocked
      ? `<div class="mt-3">
           <button disabled class="text-xs px-3 py-1 rounded bg-gray-800 text-gray-600 cursor-not-allowed" title="Set DRY_RUN=true di .env untuk membuka profile ini">
             🔒 Terkunci
           </button>
         </div>`
      : `<div class="mt-3">
           <button onclick="activateProfile('${name}')"
             class="text-xs px-3 py-1 rounded ${c.btn} transition font-medium">
             Aktifkan
           </button>
         </div>`;

    return `
      <div class="rounded-lg p-4 ${borderCls} bg-gray-900 flex flex-col gap-2">
        <div class="flex items-center justify-between">
          <span class="font-semibold text-sm ${isLocked ? 'text-gray-500' : 'text-white'}">${ICONS[name] || ''} ${escHtml(p.label)}</span>
          ${isActive ? `<span class="text-xs px-2 py-0.5 rounded-full ${c.badge} font-medium">AKTIF</span>` : ''}
          ${isLocked ? `<span class="text-xs px-2 py-0.5 rounded-full bg-gray-800 text-gray-500">TERKUNCI</span>` : ''}
        </div>
        <p class="text-xs ${isLocked ? 'text-gray-600' : 'text-gray-400'}">${escHtml(p.desc)}</p>
        ${lockedHtml}
        ${!isLocked ? warningHtml : ''}
        <details class="mt-1">
          <summary class="text-xs text-gray-500 cursor-pointer select-none hover:text-gray-300 transition">
            ${p.changes.length === 0 ? 'Tidak ada perubahan dari default' : `${p.changes.length} setting berubah dari default`}
          </summary>
          <div class="mt-2 space-y-1 pl-1">${changesHtml}</div>
        </details>
        ${actionHtml}
      </div>`;
  }).join('');

  el.innerHTML = `
    <div class="rounded-xl border border-gray-700 bg-gray-800/50 p-4">
      <div class="flex items-center gap-2 mb-3">
        <span class="text-sm font-semibold text-white">Trading Profile</span>
        <span class="text-xs text-gray-500">— pilih preset sesuai kondisi pasar. Berlaku dalam 5 detik tanpa restart.</span>
      </div>
      <div class="grid grid-cols-1 md:grid-cols-3 gap-3">${cards}</div>
    </div>`;
}

window.activateProfile = async function(name) {
  const res = await api('/profiles/activate', 'POST', { profile: name });
  if (!res.ok) { showToast(res.error || 'Gagal mengaktifkan profile', 'error'); return; }
  showToast(`Profile "${name}" diaktifkan`, 'success');
  await loadConfig();
};

// ─── Config ───────────────────────────────────────────────────────────────────
async function loadConfig() {
  const res = await api('/config');
  if (!res.ok) {
    const formEl = document.getElementById('config-form') || document.querySelector('[data-config-form]');
    if (formEl) formEl.innerHTML = `<div class="text-red-400 p-4">Gagal memuat konfigurasi: ${escHtml(res.error || 'Error tidak diketahui')}</div>`;
    return;
  }
  state.config   = res.data;
  state.defaults = res.defaults || {};
  state.pendingConfigChanges = {};
  await loadProfileSection();
  renderConfigForm(res.data, state.defaults);
}

function fmtIDRInput(n) {
  // Format angka jadi "100.000" (titik = pemisah ribuan, tanpa desimal)
  return Math.round(n).toLocaleString('id-ID');
}
function parseIDRInput(s) {
  // Strip semua titik dan spasi, parse integer
  return parseInt(s.replace(/[.\s]/g, ''), 10) || 0;
}
function parseDecimalInput(s) {
  // Terima koma ATAU titik sebagai desimal
  return parseFloat(String(s).replace(',', '.'));
}
function fmtPct(v) {
  // Desimal → persen: -0.07 → "-7", 0.15 → "15"
  if (v == null || isNaN(v)) return '';
  const p = parseFloat((v * 100).toPrecision(10));
  return String(p);
}
function parsePct(s) {
  // Persen → desimal: "-7" → -0.07, "15" → 0.15
  const n = parseFloat(String(s).replace(',', '.'));
  return isNaN(n) ? null : parseFloat((n / 100).toPrecision(10));
}

function renderConfigForm(config, defaults = {}) {
  // type: 'number' | 'idr' | 'text' | 'json'  |  danger: true = highlight merah
  const groups = [
    // ── 1. MODAL & RISIKO ─────────────────────────────────────────────────────
    {
      title: 'Modal & Risiko',
      desc: 'Batas modal, jumlah posisi, dan circuit breaker kerugian harian.',
      fields: [
        { key: 'maxPositions',      label: 'Maks Posisi Aktif',       type: 'number',
          tip: 'Jumlah maksimum posisi trading yang boleh terbuka sekaligus. Bot tidak akan membeli aset baru jika sudah mencapai batas ini.' },
        { key: 'maxDeploymentIDR',  label: 'Modal per Posisi (Maks)', type: 'idr',
          tip: 'Modal maksimum (IDR) yang dialokasikan untuk setiap satu posisi. Bot tidak akan memasang order melebihi nilai ini.' },
        { key: 'minDeploymentIDR',  label: 'Modal per Posisi (Min)',  type: 'idr',
          tip: 'Modal minimum per posisi untuk dynamic sizing. AI akan sizing antara min dan maks berdasarkan kekuatan sinyal | sinyal kuat ≥3 = posisi penuh, sinyal lemah 2 = posisi minimum.' },
        { key: 'minBalanceReserve', label: 'Cadangan Minimum IDR',    type: 'idr',
          tip: 'Saldo IDR minimum yang selalu dijaga dan tidak boleh digunakan untuk trading. Mencegah bot menghabiskan seluruh saldo.' },
        { key: 'dailyLossLimitPct', label: 'Batas Loss Harian (%)',    type: 'pct', danger: true,
          tip: 'Circuit breaker dinamis: bot berhenti entry baru jika loss hari ini ≥ X% equity. Otomatis skala dengan modal (5% equity Rp2jt = Rp100rb, equity Rp5jt = Rp250rb). Set 0 untuk pakai batas IDR flat di bawah.' },
        { key: 'dailyLossLimitIDR', label: 'Batas Loss Harian (IDR)',  type: 'idr', danger: true,
          tip: 'Fallback saat batas % di atas = 0, atau saat startup pertama (equity belum tercatat). Jika batas % aktif, nilai ini diabaikan.' },
        { key: 'maxPortfolioExposurePct', label: 'Maks Exposure Portfolio', type: 'pct',
          tip: 'Batas total modal yang boleh terbuka serentak sebagai % dari equity. Contoh: 75 = maks 75% equity bisa di-deploy ke posisi. 0 = nonaktif. Conservative: 50 | Balanced: 75 | Aggressive: 90.' },
        { key: 'equityBasedSizing', label: 'Equity-Based Sizing | Aktif', type: 'bool',
          tip: 'Hitung ukuran posisi dari equity × riskPerTradePct ÷ SL dinamis. Pair volatile → SL lebih lebar → posisi lebih kecil otomatis. Lebih profesional dibanding AI menentukan sendiri.' },
        { key: 'riskPerTradePct', label: 'Risk per Trade (%)', type: 'pct',
          tip: 'Persentase equity yang dirisiko per trade saat Equity-Based Sizing aktif. Standar profesional: 0.5–2%. Contoh: 1 = risiko 1% equity per posisi.' },
      ],
    },

    // ── 2. SELEKSI PAIR (ENTRY FILTER) ────────────────────────────────────────
    {
      title: 'Seleksi Pair',
      desc: 'Kriteria minimum agar sebuah pair layak dianalisis dan dibeli oleh bot.',
      fields: [
        { key: 'minEntryScore',         label: 'Min Entry Score',          type: 'number',
          tip: 'Skor minimum rule engine (0–12) agar pair diteruskan ke AI veto check. Nilai rendah = lebih agresif (lebih banyak pair lolos), nilai tinggi = lebih selektif. Default: 4.' },
        { key: 'minVolume24hIDR',       label: 'Min Volume 24 Jam',        type: 'idr',
          tip: 'Volume trading minimum dalam 24 jam (IDR). Pair dengan volume terlalu kecil biasanya tidak likuid dan rentan manipulasi harga.',
          adaptive: 'Dikelola otomatis oleh sistem adaptif: naik +15% saat loss rate >50%, turun -10% saat win rate ≥60%. Maksimal 3× nilai awal (Rp 1.500.000.000). Nilai saat ini bisa berbeda dari yang Anda set.' },
        { key: 'maxSpread',             label: 'Maks Spread Bid-Ask',      type: 'pct',
          tip: 'Selisih maksimum antara harga beli dan jual. Contoh: 0.5 = 0.5%. Spread besar menambah biaya implisit setiap transaksi.' },
        { key: 'minVolatilityDay',      label: 'Min Volatilitas Harian',   type: 'pct',
          tip: 'Volatilitas harga minimum dalam sehari. Pair terlalu datar tidak menghasilkan peluang profit yang cukup.' },
        { key: 'maxVolatilityDay',      label: 'Maks Volatilitas Harian',  type: 'pct',
          tip: 'Volatilitas harga maksimum. Pair terlalu liar berisiko tinggi dan susah diprediksi.' },
        { key: 'minPriceChangePercent', label: 'Min Perubahan Harga',      type: 'pct',
          tip: 'Persentase minimum perubahan harga agar pair dianggap "bergerak". Menyaring pair yang harganya stagnan.' },
        { key: 'maxVolumeSpike',        label: 'Maks Volume Spike (×)',    type: 'number',
          tip: 'Tolak pair jika volume hari ini lebih dari N× rata-rata 7 hari. Filter manipulasi volume / pump artifisial. Set 0 untuk menonaktifkan.' },
        { key: 'maxDailyPriceChange',   label: 'Maks Pump 24 Jam',         type: 'pct',
          tip: 'Tolak pair jika harga sudah naik melebihi nilai ini dalam 24 jam. Contoh: 35 = tolak jika sudah pump >35%. Mencegah masuk di puncak pump. Set 0 untuk menonaktifkan.' },
        { key: 'maxDailyPriceDrop',     label: 'Maks Drop 24 Jam',          type: 'pct', danger: true,
          tip: 'Tolak pair jika harga sudah turun melebihi nilai ini dalam 24 jam. Nilai negatif. Contoh: -20 = tolak jika sudah dump lebih dari 20%. Guard terhadap rug pull atau likuidasi cascade. Set 0 untuk menonaktifkan.' },
        { key: 'minMarketCapUSD',       label: 'Min Market Cap (USD)',      type: 'number',
          tip: 'Tolak pair jika market cap (dari CoinGecko) di bawah nilai ini. Mencegah masuk ke microcap rentan manipulasi. Set 0 untuk menonaktifkan.' },
        { key: 'maxMarketCapUSD',       label: 'Maks Market Cap (USD)',     type: 'number',
          tip: 'Tolak pair jika market cap di atas nilai ini. Berguna untuk fokus ke coin kecil/menengah. Set 0 untuk menonaktifkan.' },
        { key: 'noEntryHoursWIB',       label: 'Blokir Entry | Jam WIB',   type: 'hours',
          tip: 'Klik jam (WIB, 0–23) untuk memblokir entry pada jam tersebut. Berguna untuk menghindari jam likuiditas rendah dini hari.',
          adaptive: 'Dikelola otomatis: jam dengan win rate <30% dari ≥10 trade (90 hari terakhir) otomatis ditambahkan ke daftar blokir oleh sistem adaptif.' },
      ],
    },

    // ── 2b. SETUP ENTRY (indikator, default mati) ─────────────────────────────
    {
      title: 'Setup Entry (indikator)',
      desc: 'StochRSI, rezim pair, %B, dan anti-pump. Semua default mati — hanya nyalakan setelah meninjau bukti di docs/02-deployment/06-entry-setup-evidence.md. Tidak mengubah crash guard BTC kecuali pengecualian RS diaktifkan.',
      fields: [
        { key: 'entrySetupEnabled', label: 'Aktifkan setup entry', type: 'bool',
          tip: 'Master switch. Jika mati, filter StochRSI/rezim/%B/anti-pump tidak memblokir entry (nilai tetap muncul di log).' },
        { key: 'stochRsiEnabled', label: 'Filter StochRSI', type: 'bool',
          tip: 'Blokir overbought / minta konfirmasi oversold sesuai aturan rezim. Rumus 14/14/3/3 (TradingView / Meridian).' },
        { key: 'pairRegimeEnabled', label: 'Klasifikasi rezim pair', type: 'bool',
          tip: 'Tandai pair sebagai TREND_UP / TREND_DOWN / SIDEWAYS dari MA, MACD, ADX, dan lebar Bollinger.' },
        { key: 'bbPercentBEnabled', label: 'Filter %B Bollinger', type: 'bool',
          tip: 'Pakai posisi harga di pita Bollinger (%B) untuk zona entry sideways / pullback tren.' },
        { key: 'antiPumpFilterEnabled', label: 'Filter anti-pump', type: 'bool',
          tip: 'Tolak pair yang sudah naik tajam dalam beberapa jam atau menempel pita atas.' },
        { key: 'regimeEntryRulesEnabled', label: 'Aturan entry per rezim', type: 'bool',
          tip: 'Sideways: dekat mid/lower BB + konfirmasi Stoch/RSI. Tren naik: pullback. Tren turun: skip long.' },
        { key: 'mtfConfirmEnabled', label: 'Konfirmasi multi-TF (setup)', type: 'bool',
          tip: 'Veto tambahan di modul setup jika 1D dan 4H sama-sama bearish. Filter MTF di screening tetap jalan terpisah.' },
        { key: 'crashGuardRelStrengthEnabled', label: 'Pengecualian crash guard (RS)', type: 'bool', danger: true,
          tip: 'Jika nyala, crash guard BTC 1H tidak memblokir semua pair — hanya yang gagal tes relative strength vs BTC + mean reversion %B. Audit historis tidak mendukung; biarkan mati kecuali Anda sadar risikonya.' },
        { key: 'stochRsiOversold', label: 'StochRSI oversold', type: 'number',
          tip: 'Ambang %K oversold (default 25).' },
        { key: 'stochRsiOverbought', label: 'StochRSI overbought', type: 'number',
          tip: 'Ambang %K overbought (default 75).' },
        { key: 'antiPumpLookbackBars', label: 'Anti-pump lookback (bar 1H)', type: 'number',
          tip: 'Jumlah candle 1H untuk ukur lonjakan harga (default 6).' },
        { key: 'antiPumpMaxReturn', label: 'Anti-pump maks return', type: 'pct',
          tip: 'Tolak jika kenaikan dalam lookback melebihi nilai ini (default 8%).' },
        { key: 'crashGuardRsi', label: 'Crash guard RSI BTC', type: 'number',
          tip: 'Crash guard aktif jika MA BTC 1H bearish dan RSI di bawah nilai ini (default 38).' },
      ],
    },

    // ── 3. DAFTAR PAIR & KORELASI ─────────────────────────────────────────────
    {
      title: 'Daftar Pair & Korelasi',
      desc: 'Batasi pair yang boleh di-trading dan cegah posisi ganda pada pair yang bergerak searah.',
      fields: [
        { key: 'whitelistPairs',          label: 'Whitelist',            type: 'tags',
          tip: 'Hanya pair dalam daftar ini yang akan di-trading. Kosongkan untuk mengizinkan semua pair IDR.' },
        { key: 'blacklistPairs',          label: 'Blacklist',            type: 'tags',
          tip: 'Pair dalam daftar ini tidak akan pernah di-trading. Berguna untuk mengecualikan stablecoin atau pair bermasalah.' },
        { key: 'correlationGroups',       label: 'Kelompok Korelasi',    type: 'corr-groups',
          tip: 'Kelompok pair yang bergerak searah. Bot hanya membuka 1 posisi per kelompok agar tidak "double bet" pada arah yang sama. Contoh: BTC/IDR + ETH/IDR + SOL/IDR dalam satu kelompok.' },
        { key: 'maxPerCorrelationGroup',  label: 'Maks per Kelompok',    type: 'number',
          tip: 'Jumlah maksimum posisi terbuka dalam satu kelompok korelasi. Default 1 | artinya jika BTC/IDR sudah terbuka, ETH/IDR dan SOL/IDR tidak akan dibuka bersamaan.' },
      ],
    },

    // ── 4. ORDER ENTRY ────────────────────────────────────────────────────────
    {
      title: 'Order Entry & Slippage',
      desc: 'Cara bot menempatkan order beli | limit order mengurangi slippage di orderbook yang tipis.',
      fields: [
        { key: 'limitOrderEntry',        label: 'Limit Order Entry | Aktif',   type: 'bool',
          tip: 'Gunakan limit order saat membeli (bukan market order). Harga limit = best ask × (1 + limitOrderSlipCap). Terisi hampir seketika tapi melindungi dari spike harga.' },
        { key: 'limitOrderSlipCap',      label: 'Limit Order | Maks Slippage', type: 'pct',
          tip: 'Toleransi slippage dari best ask saat entry. 0.3 = maks +0.3% di atas ask. Semakin kecil = lebih aman, tapi risiko tidak terisi saat pasar bergerak cepat.' },
        { key: 'slippageGuardThreshold', label: 'Slippage Guard | Threshold',  type: 'pct',
          tip: 'Jika estimasi market-sell slippage melebihi ini, bot otomatis switch ke limit sell. 0.5 = 0.5%. Set 0 untuk menonaktifkan.' },
      ],
    },

    // ── 5. EXIT STRATEGY MODE ─────────────────────────────────────────────────
    {
      title: 'Exit Strategy Mode',
      desc: 'Pilih apakah semua pair pakai satu profil exit yang sama, atau tiap kategori pair punya aturan exit sendiri.',
      fields: [
        { key: 'exitStrategyMode', label: 'Mode Exit Strategy', type: 'enum',
          options: [
            { value: 'global',       label: 'Global — semua pair pakai satu profil (SL/TP/MaxHold dari atas)' },
            { value: 'per_category', label: 'Per Kategori — large/mid/small/meme punya profil exit sendiri' },
          ],
          tip: 'Global: simpel, satu aturan untuk semua pair. Per Kategori: large cap exit lebih cepat (24 jam), memecoin lebih agresif (12 jam). Aktifkan per_category agar strategyProfiles di bawah berlaku.' },
        { key: 'strategyProfiles', label: 'Profil Per Kategori', type: 'strategy-profiles',
          tip: 'Konfigurasi exit untuk tiap kategori pair saat mode per_category aktif. Kosongkan field untuk fallback ke nilai global. TP Ladder per kategori tidak bisa diedit di sini.' },
      ],
    },

    // ── 6. EXIT CONDITIONS ────────────────────────────────────────────────────
    {
      title: 'Exit Conditions',
      desc: 'Kapan bot menutup posisi | batas rugi, target untung, dan batas waktu.',
      fields: [
        { key: 'stopLoss',              label: 'Stop Loss',               type: 'pct', danger: true,
          tip: 'Batas kerugian per posisi. Contoh: -10 artinya posisi otomatis dijual jika harga turun 10% dari harga beli.' },
        { key: 'takeProfit',            label: 'Take Profit',             type: 'pct',
          tip: 'Target keuntungan per posisi. Contoh: 10 artinya posisi dijual saat profit mencapai 10%. Harus di atas break-even biaya transaksi.' },
        { key: 'breakevenTrigger',      label: 'Breakeven Trigger',       type: 'pct',
          tip: 'Saat profit menyentuh nilai ini, Stop Loss otomatis dipindahkan ke harga breakeven (~0%), mengamankan posisi dari kerugian.' },
        { key: 'trailingTpTrigger',     label: 'Trailing TP | Aktif di', type: 'pct',
          tip: 'Trailing TP mulai aktif saat profit mencapai nilai ini. Setelah aktif, TP mengikuti harga naik dan terpicu jika harga turun sebesar Trailing TP Retracement. Tidak relevan saat TP Ladder aktif | trailing diaktifkan otomatis dari tier terakhir.' },
        { key: 'trailingTpRetracement', label: 'Trailing TP | Tarik',    type: 'pct',
          tip: 'Seberapa jauh harga boleh turun dari puncak sebelum trailing TP terpicu. Contoh: 2 = jual jika harga turun 2% dari tertinggi.' },
        { key: 'maxHoldDurationHours',  label: 'Maks Hold (jam)',         type: 'number',
          tip: 'Batas waktu maksimum memegang satu posisi. Jika waktu ini terlampaui, bot akan menjual meskipun belum mencapai TP atau SL.' },
      ],
    },

    // ── 6. ATR DYNAMIC SL/TP ─────────────────────────────────────────────────
    {
      title: 'ATR Dynamic SL/TP',
      desc: 'Alternatif SL/TP flat: dihitung dari volatilitas pair (ATR) | lebih ketat untuk pair tenang, lebih lebar untuk pair volatile.',
      fields: [
        { key: 'atrDynamicSlTp',  label: 'ATR Dynamic | Aktif',        type: 'bool',
          tip: 'Aktifkan kalkulasi SL/TP berbasis ATR(14). Jika nonaktif, bot pakai stopLoss/takeProfit flat dari config.' },
        { key: 'atrSlMultiplier', label: 'ATR | Multiplier SL',         type: 'number',
          tip: 'SL ditempatkan di (ATR × multiplier) di bawah harga entry. Nilai lebih besar = SL lebih lebar. Default 1.5×.' },
        { key: 'atrTpMultiplier', label: 'ATR | Multiplier TP',         type: 'number',
          tip: 'TP ditempatkan di (ATR × multiplier) di atas harga entry. Default 5.0× (risk-reward ~3.3×).' },
        { key: 'atrSlMin',        label: 'ATR SL | Minimum (floor)',    type: 'pct', danger: true,
          tip: 'Batas bawah SL | SL tidak akan lebih lebar dari ini meski ATR besar. Contoh: -15 = maks 15% loss.' },
        { key: 'atrSlMax',        label: 'ATR SL | Maksimum (ceiling)', type: 'pct',
          tip: 'Batas atas SL | SL tidak lebih ketat dari ini. Contoh: -3 = minimal -3% untuk toleransi noise pasar.' },
        { key: 'atrTpMin',        label: 'ATR TP | Minimum (floor)',    type: 'pct',
          tip: 'TP minimal walau ATR sangat kecil. Contoh: 3 = TP setidaknya 3%.' },
        { key: 'atrTpMax',        label: 'ATR TP | Maksimum (ceiling)', type: 'pct',
          tip: 'TP tidak akan melebihi nilai ini walau ATR sangat besar. Contoh: 25 = maks 25%.' },
      ],
    },

    // ── 7. ROI TABLE ──────────────────────────────────────────────────────────
    {
      title: 'ROI Table | Exit Dini',
      desc: 'Bot keluar lebih awal jika profit sudah cukup sesuai lamanya hold. Berguna untuk menghindari reversal.',
      fields: [
        { key: 'roiTable', label: 'ROI Table', type: 'roi-table',
          tip: 'Keluar lebih awal jika profit sudah cukup sesuai lamanya hold. Contoh: hold ≥60 mnt dan profit ≥6% → jual. Diurutkan dari waktu terpendek.' },
      ],
    },

    // ── 8. PARTIAL TP (legacy) ────────────────────────────────────────────────
    {
      title: 'Partial Take Profit',
      desc: 'Jual sebagian posisi di profit awal, biarkan sisa berjalan dengan Trailing TP. Diabaikan otomatis jika TP Ladder aktif.',
      fields: [
        { key: 'partialTpEnabled',  label: 'Partial TP | Aktif',   type: 'bool',
          tip: 'Aktifkan scale-out otomatis. Bot menjual sebagian (partialTpFraction) saat profit menyentuh partialTpTrigger, lalu trailing TP mengawal sisa posisi.' },
        { key: 'partialTpTrigger',  label: 'Partial TP | Trigger', type: 'pct',
          tip: 'P&L (fee-adjusted) yang memicu partial exit. Contoh: 5 = jual sebagian saat profit +5%.' },
        { key: 'partialTpFraction', label: 'Partial TP | Fraksi',  type: 'pct',
          tip: 'Berapa bagian posisi yang dijual saat trigger terpenuhi. 50 = jual 50%, sisakan 50% untuk trailing TP.' },
      ],
    },

    // ── 9. TP LADDER ─────────────────────────────────────────────────────────
    {
      title: 'TP Ladder (N-tier Scale Out)',
      desc: 'Jual posisi secara bertahap di beberapa level profit. Setelah tier terakhir, trailing TP otomatis aktif pada sisa posisi. Mengambil alih Partial TP saat dikonfigurasi (tidak kosong).',
      fields: [
        { key: 'tpLadder', label: 'TP Ladder | Tiers', type: 'ladder',
          tip: 'Jual posisi secara bertahap. ROI Trigger = profit minimum untuk tier ini. Jual Sisa = persen dari posisi yang TERSISA yang dijual (bukan total posisi). Setelah tier terakhir, trailing TP aktif otomatis.' },
      ],
    },

    // ── 10. PERLINDUNGAN ─────────────────────────────────────────────────────
    {
      title: 'Perlindungan & Circuit Breaker',
      desc: 'Proteksi berlapis: blokir entry saat terlalu banyak rugi beruntun, equity turun jauh, atau pair konsisten merugi.',
      fields: [
        { key: 'equityCurveDrawdownLimit', label: 'Equity Curve | Maks Drawdown',   type: 'pct', danger: true,
          tip: 'Blokir semua entry baru jika saldo IDR turun melebihi persentase ini dari peak historis. Contoh: 15 = blokir jika equity turun >15% dari titik tertinggi. Set 0 untuk menonaktifkan.' },
        { key: 'stoplossGuardMaxHits',     label: 'StoplossGuard | Maks Hit',        type: 'number', danger: true,
          tip: 'Jika Stop Loss terpicu sebanyak ini dalam satu window waktu, bot memblokir entry baru sementara. Mencegah kerugian berantai.' },
        { key: 'stoplossGuardWindowHours', label: 'StoplossGuard | Window (jam)',    type: 'number',
          tip: 'Jangka waktu (jam) untuk menghitung jumlah SL hit. Contoh: 3 SL hit dalam 1 jam akan memblokir entry baru.' },
        { key: 'cooldownAfterSlMinutes',   label: 'Cooldown setelah Stop Loss',      type: 'number',
          tip: 'Berapa menit pair dikunci setelah kena Stop Loss. Lebih panjang dari cooldown TP untuk memberi waktu market tenang sebelum re-entry.' },
        { key: 'cooldownAfterTpMinutes',   label: 'Cooldown setelah Take Profit',    type: 'number',
          tip: 'Berapa menit pair dikunci setelah kena Take Profit. Lebih pendek karena exit profit tidak butuh waktu tunggu panjang.' },
        { key: 'autoBlacklistMinTrades',   label: 'Auto-Blacklist | Min Trade',      type: 'number',
          tip: 'Jumlah minimum trade yang dibutuhkan sebelum bot mempertimbangkan blacklist otomatis sebuah pair.' },
        { key: 'autoBlacklistMaxWinRate',  label: 'Auto-Blacklist | Maks Win Rate',  type: 'pct',
          tip: 'Jika win rate sebuah pair di bawah nilai ini (setelah cukup trade), pair tersebut otomatis di-blacklist. Contoh: 25 = blacklist jika menang kurang dari 25%.' },
        { key: 'gridStopLossPercent',      label: 'Grid | Stop Loss',                type: 'pct', danger: true,
          tip: 'Grid ditutup otomatis jika harga jatuh melebihi persentase ini di bawah batas bawah range grid. 8 = tutup jika harga 8% di bawah lower grid. Set 0 untuk menonaktifkan.' },
      ],
    },

    // ── 11. JADWAL & OPERASIONAL ─────────────────────────────────────────────
    {
      title: 'Jadwal Otomatis',
      desc: 'Seberapa sering bot menjalankan tugas-tugasnya secara otomatis.',
      restart: true,
      fields: [
        { key: 'managerIntervalMinutes',     label: 'Manager | Interval',      type: 'number',
          tip: 'Setiap berapa menit Manager Agent dijalankan untuk memantau posisi aktif (cek SL/TP, trailing, dll).' },
        { key: 'screenerIntervalMinutes',    label: 'Screener | Interval',     type: 'number',
          tip: 'Setiap berapa menit Screener Agent memindai pasar untuk mencari peluang beli baru.' },
        { key: 'healthCheckIntervalMinutes', label: 'Health Check | Interval', type: 'number',
          tip: 'Setiap berapa menit bot memeriksa kesehatan sistem: koneksi exchange, saldo, posisi tak tersinkronisasi.' },
        { key: 'notifyMarketHealthChange',   label: 'Notif Market Health | Aktif', type: 'bool',
          tip: 'Kirim notifikasi Telegram saat status Market Health berubah (misalnya dari normal ke pause, atau sebaliknya). Event-driven, bukan periodic. Cooldown 2 jam berlaku untuk mencegah notif berulang.' },
        { key: 'enableFundingRate',          label: 'Funding Rate | Aktif',    type: 'bool',
          tip: 'Ambil data funding rate BTC dari Binance Futures sebagai sinyal sentimen pasar. NONAKTIF default karena Binance diblokir di Indonesia. Aktifkan hanya jika memakai VPN/proxy yang bisa menjangkau fapi.binance.com. Saat nonaktif: bot skip call ke Binance, tidak ada timeout 6 detik tiap screener cycle.' },
      ],
    },

    // ── 12. MODEL AI ─────────────────────────────────────────────────────────
    {
      title: 'Model AI / Agent',
      desc: 'Model bahasa yang digunakan bot untuk menganalisis pasar dan mengambil keputusan.',
      fields: [
        { key: 'sumopodModel',         label: 'SumoPod Model', type: 'text',
          tip: 'Model yang dikirim ke SumoPod/custom provider (aktif jika LLM_API_KEY + LLM_BASE_URL diset di .env). Contoh: gpt-4o-mini.' },
        { key: 'sumopodFallbackModel', label: 'SumoPod Fallback Model', type: 'text',
          tip: 'Model SumoPod cadangan jika sumopodModel error (404/5xx). Kosongkan jika tidak ada. Contoh: gpt-3.5-turbo.' },
        { key: 'openrouterModel', label: 'OpenRouter Model', type: 'text',
          tip: 'Model OpenRouter — aktif jika OPENROUTER_API_KEY diset dan SumoPod tidak aktif. Format: "provider/model-name". Contoh: openai/gpt-oss-120b:free.' },
        { key: 'fallbackModel',   label: 'Fallback Model (Last Resort)', type: 'text',
          tip: 'Model OpenRouter last resort — dicoba jika openrouterModel gagal (404/5xx). Contoh: google/gemma-4-31b-it:free.' },
        { key: 'exchange',      label: 'Exchange',       type: 'text',
          tip: 'Nama exchange yang digunakan (contoh: "indodax"). Perlu restart setelah diubah.' },
        { key: 'temperature',   label: 'Temperature',    type: 'number',
          tip: 'Tingkat kreativitas/keacakan respons AI. 0 = sangat deterministik dan konsisten. 1 = lebih variatif. Disarankan 0.2–0.4 untuk trading.' },
        { key: 'maxTokens',     label: 'Maks Token',     type: 'number',
          tip: 'Batas maksimum token output per respons AI. Token lebih banyak = analisis lebih detail tapi lebih lambat dan mahal.' },
        { key: 'maxIterations', label: 'Maks Iterasi',   type: 'number',
          tip: 'Batas langkah (tool call) yang boleh dilakukan agent dalam satu sesi. Mencegah agent berjalan terlalu lama atau loop tak terbatas.' },
        { key: 'signalWeightsFormat', label: 'Format Signal Weights', type: 'enum',
          options: [
            { value: 'normal',  label: 'Normal (readable, ~180 token)' },
            { value: 'compact', label: 'Compact (hemat 60% token, ⚠ behavior bisa berubah)' },
          ],
          tip: 'Format signal weights di prompt LLM. Normal: 1 signal per baris dengan bar visual, paling readable. Compact: 3 signal per baris (key=value), hemat ~110 token per cycle. PERINGATAN: mode compact mungkin sedikit mengubah cara AI menilai weight | belum di-validate via A/B test. Disarankan test 1 minggu di dry-run dulu sebelum pakai live.' },
      ],
    },
  ];

  function renderField({ key, label, type, hint, tip, danger, adaptive }) {
    const val     = config[key];
    const defVal  = defaults[key];
    const hintHtml = hint ? `<span class="text-gray-500 text-xs ml-1">${hint}</span>` : '';
    const tipHtml  = tip ? `<i class="info-icon tip-down" data-tip="${tip.replace(/"/g, '&quot;')}">i</i>` : '';
    const adaptiveHtml = adaptive
      ? `<span class="cfg-adaptive-badge" title="${adaptive.replace(/"/g, '&quot;')}">⟳ Auto</span>`
      : '';
    const dangerCls = danger ? ' config-input-danger' : '';

    // Format nilai default untuk ditampilkan
    function fmtDefault(v, t) {
      if (v === undefined || v === null) return null;
      if (t === 'idr')    return `Rp ${Number(v).toLocaleString('id-ID')}`;
      if (t === 'pct')    return `${(v * 100 % 1 === 0 ? (v * 100).toFixed(0) : (v * 100).toFixed(1))}%`;
      if (t === 'bool')   return v ? 'Aktif' : 'Nonaktif';
      if (t === 'json' || t === 'tags' || t === 'hours' || t === 'ladder' || t === 'roi-table' || t === 'corr-groups') return null;
      return String(v);
    }
    const defDisplay = fmtDefault(defVal, type);
    // Cek apakah nilai saat ini sudah berbeda dari default (diubah user)
    const isModified = defVal !== undefined && JSON.stringify(val) !== JSON.stringify(defVal);
    const defHtml = defDisplay !== null
      ? `<span class="cfg-default-badge${isModified ? ' cfg-default-modified' : ''}">Default: ${defDisplay}</span>`
      : '';

    if (type === 'json') {
      const displayVal = JSON.stringify(val, null, 2);
      const lineCount = (displayVal.match(/\n/g) || []).length + 1;
      const rows = Math.min(Math.max(lineCount, 3), 12);
      return `
        <div class="config-row-col">
          <label class="config-key label-with-info" for="cfg-${key}">${label}${hintHtml}${tipHtml}${adaptiveHtml}</label>
          <textarea class="config-input font-mono text-xs resize-y${dangerCls}" id="cfg-${key}" rows="${rows}"
            onchange="try { state.pendingConfigChanges['${key}'] = JSON.parse(this.value); this.style.borderColor=''; } catch(e) { this.style.borderColor='#f87171'; }"
          >${displayVal}</textarea>
        </div>`;
    }
    if (type === 'bool') {
      return `
        <div class="config-row">
          <label class="config-key label-with-info" for="cfg-${key}">${label}${hintHtml}${tipHtml}${adaptiveHtml}${defHtml}</label>
          <select class="config-input${dangerCls}" id="cfg-${key}"
            onchange="state.pendingConfigChanges['${key}'] = this.value === 'true'">
            <option value="true" ${val === true ? 'selected' : ''}>✓ Aktif</option>
            <option value="false" ${val !== true ? 'selected' : ''}>✗ Nonaktif</option>
          </select>
        </div>`;
    }
    if (type === 'enum') {
      // Pakai field `options: [{value, label}]` dari config definition
      const opts = (arguments[0].options || []).map((o) => {
        const sel = String(val) === String(o.value) ? 'selected' : '';
        return `<option value="${o.value}" ${sel}>${o.label}</option>`;
      }).join('');
      return `
        <div class="config-row">
          <label class="config-key label-with-info" for="cfg-${key}">${label}${hintHtml}${tipHtml}${adaptiveHtml}${defHtml}</label>
          <select class="config-input${dangerCls}" id="cfg-${key}"
            onchange="state.pendingConfigChanges['${key}'] = this.value">
            ${opts}
          </select>
        </div>`;
    }
    if (type === 'text') {
      return `
        <div class="config-row">
          <label class="config-key label-with-info" for="cfg-${key}">${label}${hintHtml}${tipHtml}${adaptiveHtml}${defHtml}</label>
          <input class="config-input config-input-text${dangerCls}" id="cfg-${key}" type="text"
            value="${val ?? ''}"
            onchange="state.pendingConfigChanges['${key}'] = this.value" />
        </div>`;
    }
    if (type === 'idr') {
      const displayVal = val != null ? fmtIDRInput(val) : '';
      return `
        <div class="config-row">
          <label class="config-key label-with-info" for="cfg-${key}">${label}${hintHtml}${tipHtml}${adaptiveHtml}${defHtml}</label>
          <input class="config-input config-input-idr${dangerCls}" id="cfg-${key}" type="text" inputmode="numeric"
            value="${displayVal}"
            oninput="this.value=fmtIDRInput(parseIDRInput(this.value)||0)"
            onchange="state.pendingConfigChanges['${key}'] = parseIDRInput(this.value)" />
        </div>`;
    }
    if (type === 'pct') {
      const displayVal = fmtPct(val);
      const wrapDanger = danger ? ' config-input-pct-wrap-danger' : '';
      return `
        <div class="config-row">
          <label class="config-key label-with-info" for="cfg-${key}">${label}${hintHtml}${tipHtml}${adaptiveHtml}${defHtml}</label>
          <div class="config-input-pct-wrap${wrapDanger}">
            <input class="config-input-pct${dangerCls}" id="cfg-${key}" type="text" inputmode="decimal"
              value="${displayVal}"
              onchange="const v=parsePct(this.value); if(v!==null) state.pendingConfigChanges['${key}']=v;" />
            <span class="config-pct-suffix">%</span>
          </div>
        </div>`;
    }
    if (type === 'tags') {
      // Array of strings sebagai pill/tag input
      const tags = Array.isArray(val) ? val : [];
      const tagsJson = JSON.stringify(tags).replace(/"/g, '&quot;');
      const pills = tags.map((t, i) =>
        `<span class="cfg-tag">${escHtml(t)}<button type="button" onclick="cfgTagRemove('${key}',${i})" class="cfg-tag-del">×</button></span>`
      ).join('');
      return `
        <div class="config-row-col">
          <label class="config-key label-with-info">${label}${hintHtml}${tipHtml}${adaptiveHtml}</label>
          <div class="cfg-tags-wrap" id="cfg-${key}-wrap" data-key="${key}" data-tags="${tagsJson}">
            <div class="cfg-tags-pills" id="cfg-${key}-pills">${pills}</div>
            <div class="cfg-tags-input-row">
              <input class="cfg-tags-input" id="cfg-${key}-input" type="text" placeholder="Ketik pair lalu Enter (mis. XRP/IDR)"
                onkeydown="if(event.key==='Enter'||event.key===','){event.preventDefault();cfgTagAdd('${key}',this);}" />
              <button type="button" class="cfg-tags-add-btn" onclick="cfgTagAdd('${key}',document.getElementById('cfg-${key}-input'))">+</button>
            </div>
          </div>
        </div>`;
    }
    if (type === 'hours') {
      // Array of numbers (jam WIB 0–23) sebagai checkbox grid
      const selected = Array.isArray(val) ? val : [];
      const cells = Array.from({length: 24}, (_, h) => {
        const checked = selected.includes(h) ? 'checked' : '';
        return `<label class="cfg-hour-cell ${checked ? 'cfg-hour-on' : ''}">
          <input type="checkbox" ${checked} onchange="cfgHourToggle('${key}',${h},this.checked)" style="display:none">
          ${String(h).padStart(2,'0')}
        </label>`;
      }).join('');
      return `
        <div class="config-row-col">
          <label class="config-key label-with-info">${label}${hintHtml}${tipHtml}${adaptiveHtml}</label>
          <div class="cfg-hours-grid" id="cfg-${key}-grid">${cells}</div>
        </div>`;
    }
    if (type === 'ladder') {
      const tiers = Array.isArray(val) ? val : [];
      const rowsHtml = tiers.map((t, i) => `<tr>
        <td class="ld-num">#${i+1}</td>
        <td><div class="ld-cell"><input class="ld-input" type="number" step="0.5" min="0.1" max="100"
          value="${+(t.roi*100).toFixed(2)}" onchange="ladderSave('${key}')"><span class="ld-unit">%</span></div></td>
        <td><div class="ld-cell"><input class="ld-input" type="number" step="1" min="1" max="99"
          value="${Math.round(t.fraction*100)}" onchange="ladderSave('${key}')"><span class="ld-unit">%</span></div></td>
        <td><button class="ld-del" onclick="ladderDelRow('${key}',this)">✕</button></td>
      </tr>`).join('');
      return `
        <div class="config-row-col">
          <label class="config-key label-with-info">${label}${tipHtml}${adaptiveHtml}</label>
          <div class="ld-editor">
            <table class="ld-table">
              <thead><tr><th>#</th><th>ROI Trigger</th><th>Jual dari Sisa</th><th></th></tr></thead>
              <tbody id="ld-${key}-body">${rowsHtml}</tbody>
            </table>
            <div class="ld-footer">
              <button class="ld-add" onclick="ladderAddRow('${key}')">＋ Tambah Tier</button>
              <span class="ld-note" id="ld-${key}-note"${tiers.length ? ' style="display:none"' : ''}>Kosong = nonaktif</span>
            </div>
          </div>
        </div>`;
    }
    if (type === 'roi-table') {
      const rows = Array.isArray(val) ? val : [];
      const rowsHtml = rows.map((r, i) => `<tr>
        <td class="ld-num">#${i+1}</td>
        <td><div class="ld-cell"><input class="ld-input" type="number" step="15" min="1"
          value="${r.minutes}" onchange="roiSave('${key}')"><span class="ld-unit">mnt</span></div></td>
        <td><div class="ld-cell"><input class="ld-input" type="number" step="0.5" min="0"
          value="${+(r.roi*100).toFixed(2)}" onchange="roiSave('${key}')"><span class="ld-unit">%</span></div></td>
        <td><button class="ld-del" onclick="roiDelRow('${key}',this)">✕</button></td>
      </tr>`).join('');
      return `
        <div class="config-row-col">
          <label class="config-key label-with-info">${label}${tipHtml}${adaptiveHtml}</label>
          <div class="ld-editor">
            <table class="ld-table">
              <thead><tr><th>#</th><th>Hold ≥ (menit)</th><th>Profit ≥</th><th></th></tr></thead>
              <tbody id="ld-${key}-body">${rowsHtml}</tbody>
            </table>
            <div class="ld-footer">
              <button class="ld-add" onclick="roiAddRow('${key}')">＋ Tambah Baris</button>
              <span class="ld-note" id="ld-${key}-note"${rows.length ? ' style="display:none"' : ''}>Kosong = nonaktif</span>
            </div>
          </div>
        </div>`;
    }
    if (type === 'corr-groups') {
      const groups = Array.isArray(val) ? val.filter((g) => Array.isArray(g)) : [];
      const groupsJson = JSON.stringify(groups).replace(/"/g, '&quot;');
      const groupsHtml = groups.map((g, gi) => {
        const pills = g.map((pair, pi) =>
          `<span class="cfg-tag">${escHtml(pair)}<button type="button" onclick="cgRemovePair('${key}',${gi},${pi})" class="cfg-tag-del">×</button></span>`
        ).join('');
        return `<div class="cg-group" data-gi="${gi}">
          <div class="cg-group-head">
            <span class="cg-group-label">Kelompok #${gi+1}</span>
            <button type="button" class="cg-group-del" onclick="cgRemoveGroup('${key}',${gi})" title="Hapus kelompok">✕ Hapus</button>
          </div>
          <div class="cfg-tags-pills">${pills || '<span class="cg-empty">Belum ada pair</span>'}</div>
          <div class="cfg-tags-input-row">
            <input class="cfg-tags-input" type="text" placeholder="Ketik pair lalu Enter (mis. SOL/IDR)"
              onkeydown="if(event.key==='Enter'||event.key===','){event.preventDefault();cgAddPair('${key}',${gi},this);}" />
            <button type="button" class="cfg-tags-add-btn" onclick="cgAddPair('${key}',${gi},this.previousElementSibling)">+</button>
          </div>
        </div>`;
      }).join('');
      return `
        <div class="config-row-col">
          <label class="config-key label-with-info">${label}${hintHtml}${tipHtml}${adaptiveHtml}</label>
          <div class="cg-wrap" id="cfg-${key}-wrap" data-key="${key}" data-groups="${groupsJson}">
            <div class="cg-groups" id="cfg-${key}-groups">${groupsHtml}</div>
            <button type="button" class="ld-add" onclick="cgAddGroup('${key}')">＋ Tambah Kelompok</button>
            ${groups.length === 0 ? '<span class="ld-note">Kosong = tidak ada batasan korelasi</span>' : ''}
          </div>
        </div>`;
    }
    if (type === 'strategy-profiles') {
      const profiles = (val && typeof val === 'object' && !Array.isArray(val)) ? val : {};
      const cats = [
        { key: 'large_cap', label: 'Large Cap',  badge: 'BTC · ETH · SOL' },
        { key: 'mid_cap',   label: 'Mid Cap',    badge: 'ADA · XRP · MATIC' },
        { key: 'small_cap', label: 'Small Cap',  badge: 'altcoin menengah' },
        { key: 'memecoin',  label: 'Memecoin',   badge: 'DOGE · SHIB · BONK' },
      ];
      const spFields = [
        { id: 'stopLoss',              label: 'Stop Loss',        unit: '%',   mul: 100, step: '0.1' },
        { id: 'takeProfit',            label: 'Take Profit',      unit: '%',   mul: 100, step: '0.5' },
        { id: 'breakevenTrigger',      label: 'Breakeven',        unit: '%',   mul: 100, step: '0.1' },
        { id: 'trailingTpTrigger',     label: 'Trailing Trigger', unit: '%',   mul: 100, step: '0.5' },
        { id: 'trailingTpRetracement', label: 'Trailing Tarik',   unit: '%',   mul: 100, step: '0.1' },
        { id: 'maxHoldDurationHours',  label: 'Max Hold',         unit: 'jam', mul: 1,   step: '1'   },
      ];
      const cardsHtml = cats.map(cat => {
        const p = profiles[cat.key] || {};
        const rowsHtml = spFields.map(f => {
          const raw = p[f.id];
          const disp = raw != null ? +(raw * f.mul).toFixed(2) : '';
          return `<div class="sp-row">
            <label class="sp-label">${f.label}</label>
            <div class="sp-cell">
              <input class="sp-input" type="number" step="${f.step}"
                data-cat="${cat.key}" data-field="${f.id}" data-mul="${f.mul}"
                value="${disp}" placeholder="global"
                onchange="spSave()">
              <span class="sp-unit">${f.unit}</span>
            </div>
          </div>`;
        }).join('');
        return `<div class="sp-card">
          <div class="sp-card-head">${cat.label} <span class="sp-badge">${cat.badge}</span></div>
          ${rowsHtml}
        </div>`;
      }).join('');
      // Simpan tpLadder existing agar tidak hilang saat save
      const ladderData = {};
      cats.forEach(c => { ladderData[c.key] = profiles[c.key]?.tpLadder ?? null; });
      const ladderJson = JSON.stringify(ladderData).replace(/"/g, '&quot;');
      return `
        <div class="config-row-col">
          <label class="config-key label-with-info">${label}${tipHtml}</label>
          <div class="sp-wrap" id="cfg-strategyProfiles-wrap" data-ladders="${ladderJson}">
            <div class="sp-grid">${cardsHtml}</div>
            <p class="sp-note">Kosongkan field untuk pakai nilai global. TP Ladder per kategori: ubah via CLI <code>apex config set strategyProfiles …</code> atau edit <code>user-config.json</code>.</p>
          </div>
        </div>`;
    }
    // type === 'number' | gunakan text input agar bebas dari locale browser
    return `
      <div class="config-row">
        <label class="config-key label-with-info" for="cfg-${key}">${label}${hintHtml}${tipHtml}${adaptiveHtml}${defHtml}</label>
        <input class="config-input${dangerCls}" id="cfg-${key}" type="text" inputmode="decimal"
          value="${val ?? ''}"
          onchange="state.pendingConfigChanges['${key}'] = parseDecimalInput(this.value)" />
      </div>`;
  }

  // ── Helper functions untuk tags & hours (dipasang di window agar bisa dipanggil dari inline handler)
  window.cfgTagAdd = function(key, input) {
    const raw = input.value.trim().toUpperCase().replace(/\s/g,'');
    if (!raw) return;
    const wrap = document.getElementById(`cfg-${key}-wrap`);
    const tags = JSON.parse(wrap.dataset.tags || '[]');
    if (tags.includes(raw)) { input.value = ''; return; }
    tags.push(raw);
    wrap.dataset.tags = JSON.stringify(tags);
    state.pendingConfigChanges[key] = tags;
    const pillsEl = document.getElementById(`cfg-${key}-pills`);
    const idx = tags.length - 1;
    const pill = document.createElement('span');
    pill.className = 'cfg-tag';
    pill.innerHTML = `${escHtml(raw)}<button type="button" onclick="cfgTagRemove('${key}',${idx})" class="cfg-tag-del">×</button>`;
    pillsEl.appendChild(pill);
    input.value = '';
  };
  window.cfgTagRemove = function(key, idx) {
    const wrap = document.getElementById(`cfg-${key}-wrap`);
    const tags = JSON.parse(wrap.dataset.tags || '[]');
    tags.splice(idx, 1);
    wrap.dataset.tags = JSON.stringify(tags);
    state.pendingConfigChanges[key] = tags;
    // Re-render pills
    const pillsEl = document.getElementById(`cfg-${key}-pills`);
    pillsEl.innerHTML = tags.map((t, i) =>
      `<span class="cfg-tag">${escHtml(t)}<button type="button" onclick="cfgTagRemove('${key}',${i})" class="cfg-tag-del">×</button></span>`
    ).join('');
  };
  window.cfgHourToggle = function(key, hour, checked) {
    const grid = document.getElementById(`cfg-${key}-grid`);
    const cells = grid.querySelectorAll('.cfg-hour-cell');
    const selected = [];
    cells.forEach((cell, h) => {
      const cb = cell.querySelector('input');
      if (h === hour) { cb.checked = checked; cell.classList.toggle('cfg-hour-on', checked); }
      if (cb.checked) selected.push(h);
    });
    state.pendingConfigChanges[key] = selected;
  };

  // ── TP Ladder editor helpers ───────────────────────────────────────────────
  window.ladderSave = function(key) {
    const tbody = document.getElementById(`ld-${key}-body`);
    if (!tbody) return;
    const result = [];
    tbody.querySelectorAll('tr').forEach(row => {
      const inputs = row.querySelectorAll('input.ld-input');
      if (inputs.length >= 2) {
        const roi  = parseFloat(inputs[0].value);
        const frac = parseFloat(inputs[1].value);
        if (!isNaN(roi) && !isNaN(frac) && roi > 0 && frac > 0) {
          result.push({ roi: +(roi / 100).toFixed(4), fraction: +(frac / 100).toFixed(4) });
        }
      }
    });
    state.pendingConfigChanges[key] = result;
    const note = document.getElementById(`ld-${key}-note`);
    if (note) note.style.display = result.length === 0 ? '' : 'none';
  };
  window.ladderAddRow = function(key) {
    const tbody = document.getElementById(`ld-${key}-body`);
    if (!tbody) return;
    const i = tbody.querySelectorAll('tr').length;
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="ld-num">#${i+1}</td>
      <td><div class="ld-cell"><input class="ld-input" type="number" step="0.5" min="0.1" max="100"
        value="5" onchange="ladderSave('${key}')"><span class="ld-unit">%</span></div></td>
      <td><div class="ld-cell"><input class="ld-input" type="number" step="1" min="1" max="99"
        value="25" onchange="ladderSave('${key}')"><span class="ld-unit">%</span></div></td>
      <td><button class="ld-del" onclick="ladderDelRow('${key}',this)">✕</button></td>`;
    tbody.appendChild(tr);
    ladderSave(key);
  };
  window.ladderDelRow = function(key, btn) {
    btn.closest('tr').remove();
    const tbody = document.getElementById(`ld-${key}-body`);
    tbody.querySelectorAll('tr').forEach((row, i) => {
      const c = row.querySelector('.ld-num');
      if (c) c.textContent = `#${i+1}`;
    });
    ladderSave(key);
  };

  // ── ROI Table editor helpers ───────────────────────────────────────────────
  window.roiSave = function(key) {
    const tbody = document.getElementById(`ld-${key}-body`);
    if (!tbody) return;
    const result = [];
    tbody.querySelectorAll('tr').forEach(row => {
      const inputs = row.querySelectorAll('input.ld-input');
      if (inputs.length >= 2) {
        const minutes = parseInt(inputs[0].value);
        const roi     = parseFloat(inputs[1].value);
        if (!isNaN(minutes) && !isNaN(roi) && minutes > 0) {
          result.push({ minutes, roi: +(roi / 100).toFixed(4) });
        }
      }
    });
    state.pendingConfigChanges[key] = result;
    const note = document.getElementById(`ld-${key}-note`);
    if (note) note.style.display = result.length === 0 ? '' : 'none';
  };
  window.roiAddRow = function(key) {
    const tbody = document.getElementById(`ld-${key}-body`);
    if (!tbody) return;
    const i = tbody.querySelectorAll('tr').length;
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="ld-num">#${i+1}</td>
      <td><div class="ld-cell"><input class="ld-input" type="number" step="15" min="1"
        value="60" onchange="roiSave('${key}')"><span class="ld-unit">mnt</span></div></td>
      <td><div class="ld-cell"><input class="ld-input" type="number" step="0.5" min="0"
        value="5" onchange="roiSave('${key}')"><span class="ld-unit">%</span></div></td>
      <td><button class="ld-del" onclick="roiDelRow('${key}',this)">✕</button></td>`;
    tbody.appendChild(tr);
    roiSave(key);
  };
  window.roiDelRow = function(key, btn) {
    btn.closest('tr').remove();
    const tbody = document.getElementById(`ld-${key}-body`);
    tbody.querySelectorAll('tr').forEach((row, i) => {
      const c = row.querySelector('.ld-num');
      if (c) c.textContent = `#${i+1}`;
    });
    roiSave(key);
  };

  // ── Correlation Groups editor helpers ──────────────────────────────────────
  // Data shape: Array<Array<string>>, e.g. [["BTC/IDR","ETH/IDR"], ["USDT/IDR","USDC/IDR"]]
  function cgReadGroups(key) {
    const wrap = document.getElementById(`cfg-${key}-wrap`);
    return wrap ? JSON.parse(wrap.dataset.groups || '[]') : [];
  }
  function cgWriteGroups(key, groups) {
    const wrap = document.getElementById(`cfg-${key}-wrap`);
    if (!wrap) return;
    wrap.dataset.groups = JSON.stringify(groups);
    // Hanya simpan grup yang punya >= 2 pair (korelasi membutuhkan minimal 2 anggota)
    state.pendingConfigChanges[key] = groups.filter((g) => Array.isArray(g) && g.length >= 2);
  }
  function cgRender(key) {
    const groups = cgReadGroups(key);
    const container = document.getElementById(`cfg-${key}-groups`);
    if (!container) return;
    container.innerHTML = groups.map((g, gi) => {
      const pills = g.map((pair, pi) =>
        `<span class="cfg-tag">${escHtml(pair)}<button type="button" onclick="cgRemovePair('${key}',${gi},${pi})" class="cfg-tag-del">×</button></span>`
      ).join('');
      return `<div class="cg-group" data-gi="${gi}">
        <div class="cg-group-head">
          <span class="cg-group-label">Kelompok #${gi+1}</span>
          <button type="button" class="cg-group-del" onclick="cgRemoveGroup('${key}',${gi})" title="Hapus kelompok">✕ Hapus</button>
        </div>
        <div class="cfg-tags-pills">${pills || '<span class="cg-empty">Belum ada pair</span>'}</div>
        <div class="cfg-tags-input-row">
          <input class="cfg-tags-input" type="text" placeholder="Ketik pair lalu Enter (mis. SOL/IDR)"
            onkeydown="if(event.key==='Enter'||event.key===','){event.preventDefault();cgAddPair('${key}',${gi},this);}" />
          <button type="button" class="cfg-tags-add-btn" onclick="cgAddPair('${key}',${gi},this.previousElementSibling)">+</button>
        </div>
      </div>`;
    }).join('');
  }
  window.cgAddGroup = function(key) {
    const groups = cgReadGroups(key);
    groups.push([]);
    cgWriteGroups(key, groups);
    cgRender(key);
  };
  window.cgRemoveGroup = function(key, gi) {
    const groups = cgReadGroups(key);
    groups.splice(gi, 1);
    cgWriteGroups(key, groups);
    cgRender(key);
  };
  window.cgAddPair = function(key, gi, input) {
    const raw = input.value.trim().toUpperCase().replace(/\s/g, '');
    if (!raw) return;
    const groups = cgReadGroups(key);
    if (!groups[gi]) groups[gi] = [];
    // Cegah duplikat dalam kelompok yang sama
    if (groups[gi].includes(raw)) { input.value = ''; return; }
    groups[gi].push(raw);
    cgWriteGroups(key, groups);
    cgRender(key);
  };
  window.cgRemovePair = function(key, gi, pi) {
    const groups = cgReadGroups(key);
    if (!groups[gi]) return;
    groups[gi].splice(pi, 1);
    cgWriteGroups(key, groups);
    cgRender(key);
  };

  // ── Strategy Profiles editor helper ───────────────────────────────────────
  window.spSave = function() {
    const wrap = document.getElementById('cfg-strategyProfiles-wrap');
    if (!wrap) return;
    const ladders = JSON.parse((wrap.dataset.ladders || '').replace(/&quot;/g, '"') || '{}');
    const result = {};
    wrap.querySelectorAll('.sp-input').forEach(input => {
      const cat   = input.dataset.cat;
      const field = input.dataset.field;
      const mul   = parseFloat(input.dataset.mul);
      const raw   = input.value.trim();
      if (raw === '') return;
      const num = parseFloat(raw);
      if (isNaN(num)) return;
      if (!result[cat]) result[cat] = {};
      result[cat][field] = parseFloat((num / mul).toPrecision(10));
    });
    // Preserve tpLadder per kategori agar tidak hilang
    Object.keys(ladders).forEach(cat => {
      if (!ladders[cat]) return;
      if (!result[cat]) result[cat] = {};
      result[cat].tpLadder = ladders[cat];
    });
    state.pendingConfigChanges['strategyProfiles'] = result;
  };

  const atrActive    = config.atrDynamicSlTp === true;
  const ladderActive = Array.isArray(config.tpLadder) && config.tpLadder.length > 0;
  let conflictBanner = '';
  if (atrActive && ladderActive) {
    const lastTierRoi = config.tpLadder[config.tpLadder.length - 1].roi;
    const atrTpFloor  = config.atrTpMin ?? 0.12;
    if (atrTpFloor <= lastTierRoi) {
      // Konflik nyata: ATR TP floor di bawah atau sama dengan tier terakhir ladder
      conflictBanner = `<div class="cfg-conflict-banner">
        ⚠️ Konflik: <strong>ATR Dynamic SL/TP</strong> dan <strong>TP Ladder</strong> aktif bersamaan.
        atrTpMin (${(atrTpFloor * 100).toFixed(1)}%) ≤ tier terakhir ladder (${(lastTierRoi * 100).toFixed(1)}%) — ATR TP bisa menutup posisi sebelum ladder selesai.
        Naikkan <strong>atrTpMin</strong> di atas ${(lastTierRoi * 100).toFixed(1)}% untuk mengharmonisasi.
      </div>`;
    } else {
      // Harmonisasi terjaga: atrTpMin > last tier → keduanya aman berjalan bersamaan
      conflictBanner = `<div class="cfg-harmony-banner">
        ✅ ATR Dynamic SL/TP + TP Ladder aktif & terharmonisasi — atrTpMin (${(atrTpFloor * 100).toFixed(1)}%) sudah di atas tier terakhir ladder (${(lastTierRoi * 100).toFixed(1)}%).
      </div>`;
    }
  }

  const html = conflictBanner + groups.map(({ title, desc, fields, restart, type }) => {
    const badge = restart
      ? `<span class="config-status-badge config-status-restart">⟳ Perlu Restart</span>`
      : `<span class="config-status-badge config-status-live">● Langsung Berlaku</span>`;
    const body = fields.map(renderField).join('');
    return `
    <div class="config-group">
      <div class="config-group-header">
        <div class="config-group-title" style="margin-bottom:0">${title}</div>
        ${badge}
      </div>
      ${desc ? `<div class="config-group-desc">${desc}</div>` : ''}
      ${body}
    </div>`;
  }).join('');

  document.getElementById('config-form').innerHTML = html;
  document.querySelectorAll('#config-form textarea').forEach((el) => { el.scrollTop = 0; });
  applyConfigTipsState();
}

async function saveConfig() {
  const changes = Object.entries(state.pendingConfigChanges);
  if (!changes.length) { showToast('Tidak ada perubahan', 'warn'); return; }

  let ok = 0;
  for (const [key, value] of changes) {
    const res = await api('/config', 'POST', { key, value });
    if (res.ok) {
      ok++;
      delete state.pendingConfigChanges[key]; // hanya hapus yang berhasil
    }
  }

  showToast(`${ok}/${changes.length} config disimpan`, ok === changes.length ? 'success' : 'warn');
  await loadConfig();
}

// ─── Bot Controls ─────────────────────────────────────────────────────────────
async function togglePause() {
  const endpoint = state.paused ? '/resume' : '/pause';
  await api(endpoint, 'POST');
}

function updatePauseButton() {
  const btn = document.getElementById('btn-pause');
  const statusEl = document.getElementById('bot-status-label');
  if (!btn || !statusEl) return; // BUG-12: statusEl bisa null kalau HTML belum siap
  if (state.paused) {
    btn.textContent = 'Resume';
    btn.className = 'text-xs px-3 py-1 rounded bg-yellow-900 hover:bg-yellow-800 text-yellow-300 transition';
    statusEl.textContent = '⏸ paused';
    statusEl.className = 'text-xs text-yellow-500';
  } else {
    btn.textContent = 'Pause';
    btn.className = 'text-xs px-3 py-1 rounded bg-gray-800 hover:bg-gray-700 text-gray-300 transition';
    statusEl.textContent = '● running';
    statusEl.className = 'text-xs text-green-500';
  }
}

let _screenerBusy = false;
async function runScreener() {
  if (_screenerBusy) { showToast('Screener sudah berjalan', 'warn'); return; }
  _screenerBusy = true;
  logLine('agent', '▶ Manual Screener dipanggil');
  const res = await api('/screen', 'POST').catch(() => ({ ok: false, error: 'Network error' }));
  if (!res.ok) {
    // Server menolak (sudah berjalan atau error) | reset flag segera
    _screenerBusy = false;
    showToast(res.error || 'Screener gagal dimulai', 'warn');
    return;
  }
  // Screener diterima server | jangan reset _screenerBusy di sini.
  // Flag akan direset oleh event agent_done/agent_error dari WebSocket.
  showPage('log');
}

let _managerBusy = false;
async function runManager() {
  if (_managerBusy) { showToast('Manager sudah berjalan', 'warn'); return; }
  _managerBusy = true;
  logLine('agent', '▶ Manual Manager dipanggil');
  const res = await api('/manage', 'POST').catch(() => ({ ok: false, error: 'Network error' }));
  if (!res.ok) {
    _managerBusy = false;
    showToast(res.error || 'Manager gagal dimulai', 'warn');
    return;
  }
  // Sama seperti screener | tunggu agent_done/agent_error via WebSocket
  showPage('log');
}

// ─── Modals ───────────────────────────────────────────────────────────────────
async function showBuyModal() {
  // Config mungkin belum dimuat | fetch ulang agar nilai SL/TP/Amount yang ditampilkan akurat
  if (!state.config || !state.config.maxDeploymentIDR) {
    try { await loadConfig(); } catch { /* pakai defaults jika gagal */ }
  }
  const config = state.config || {};
  document.getElementById('buy-amount').value = fmtIDRInput(config.maxDeploymentIDR || 100000);
  document.getElementById('buy-sl').value = config.stopLoss ? config.stopLoss * 100 : -10;
  document.getElementById('buy-tp').value = config.takeProfit ? config.takeProfit * 100 : 10;
  document.getElementById('buy-error').classList.add('hidden');
  document.getElementById('modal-buy').classList.remove('hidden');
}

function showSellModal(pair) {
  document.getElementById('sell-pair-label').textContent = pair;
  document.getElementById('sell-pair-value').value = pair;
  document.getElementById('sell-reason').value = '';
  document.getElementById('sell-error').classList.add('hidden');
  document.getElementById('modal-sell').classList.remove('hidden');
}

function closeModal(id) {
  document.getElementById(id).classList.add('hidden');
}

async function submitBuy() {
  const pair = document.getElementById('buy-pair').value.trim().toUpperCase();
  // buy-amount value sudah diformat "100.000" oleh fmtIDRInput | harus diparse dulu
  const amount = parseIDRInput(document.getElementById('buy-amount').value);
  const sl = Number(document.getElementById('buy-sl').value) / 100;
  const tp = Number(document.getElementById('buy-tp').value) / 100;
  const reason = document.getElementById('buy-reason').value.trim();
  const errEl = document.getElementById('buy-error');

  if (!pair || !reason) {
    errEl.textContent = 'Pair dan alasan wajib diisi';
    errEl.classList.remove('hidden');
    return;
  }
  if (!isFinite(amount) || amount <= 0) {
    errEl.textContent = 'Amount harus angka valid > 0';
    errEl.classList.remove('hidden');
    return;
  }
  if (!isFinite(sl) || !isFinite(tp)) {
    errEl.textContent = 'Stop loss dan take profit harus angka valid';
    errEl.classList.remove('hidden');
    return;
  }

  errEl.classList.add('hidden');
  const submitBtn = document.getElementById('buy-submit-btn') || document.querySelector('#modal-buy button[onclick*="submitBuy"]');
  const origHtml = submitBtn ? submitBtn.innerHTML : null;
  if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Mengirim...'; }
  try {
    const res = await api('/buy', 'POST', { pair, amount_idr: amount, reasoning: reason, stop_loss_percent: sl, take_profit_percent: tp });
    if (res.ok) {
      closeModal('modal-buy');
      showToast(`Order beli ${pair} dikirim`, 'success');
      logLine('trade-buy', `BUY ${pair} | ${formatIDR(amount)}`);
      setTimeout(loadDashboard, 1500);
    } else {
      errEl.textContent = res.error || 'Gagal mengirim order';
      errEl.classList.remove('hidden');
    }
  } finally {
    if (submitBtn) { submitBtn.disabled = false; if (origHtml) submitBtn.innerHTML = origHtml; }
  }
}

async function submitSell() {
  const pair = document.getElementById('sell-pair-value').value;
  const reason = document.getElementById('sell-reason').value.trim() || 'MANUAL';
  const errEl = document.getElementById('sell-error');

  const submitBtn = document.getElementById('sell-submit-btn') || document.querySelector('#modal-sell button[onclick*="submitSell"]');
  const origHtml = submitBtn ? submitBtn.innerHTML : null;
  if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Mengirim...'; }
  try {
    const res = await api('/sell', 'POST', { pair, reason });
    if (res.ok) {
      closeModal('modal-sell');
      showToast(`Order jual ${pair} dikirim`, 'success');
      logLine('trade-sell', `SELL ${pair} | ${reason}`);
      setTimeout(() => loadDashboard(), 1500);
    } else {
      errEl.textContent = res.error || 'Gagal mengirim order';
      errEl.classList.remove('hidden');
    }
  } finally {
    if (submitBtn) { submitBtn.disabled = false; if (origHtml) submitBtn.innerHTML = origHtml; }
  }
}

// Close modal on backdrop click or Escape key
document.addEventListener('click', (e) => {
  if (e.target.classList.contains('modal-overlay')) {
    e.target.classList.add('hidden');
  }
});

document.addEventListener('keydown', (e) => {
  // ── Escape: tutup modal & day-detail (aktif di mana saja, termasuk saat mengetik) ──
  if (e.key === 'Escape') {
    document.querySelectorAll('.modal-overlay:not(.hidden)').forEach((m) => m.classList.add('hidden'));
    const ddm = document.getElementById('day-detail-modal');
    if (ddm && !ddm.classList.contains('hidden')) closeDayDetail();
    return;
  }

  // ── Jangan trigger shortcut saat mengetik di input / textarea / select ──────
  const t = e.target;
  if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable) return;

  // ── Jangan trigger jika login overlay aktif ───────────────────────────────
  const lo = document.getElementById('login-overlay');
  if (lo && !lo.classList.contains('hidden')) return;

  // ── Jangan trigger jika ada modal overlay terbuka ────────────────────────
  if (document.querySelector('.modal-overlay:not(.hidden)')) return;

  // ── Ctrl / Cmd + key ─────────────────────────────────────────────────────
  if (e.ctrlKey || e.metaKey) {
    switch (e.key.toLowerCase()) {
      case 'b':                          // Ctrl+B → Buy modal
        e.preventDefault();
        showBuyModal();
        break;
      case 's': {                        // Ctrl+S → Simpan config (hanya di halaman config)
        const cfg = document.getElementById('page-config');
        if (cfg && !cfg.classList.contains('hidden')) {
          e.preventDefault();
          saveConfig();
        }
        break;
      }
    }
    return;
  }

  // ── Single-key shortcuts (tanpa modifier) ────────────────────────────────
  if (e.altKey) return;

  switch (e.key) {
    // Navigasi halaman (angka 1-8)
    case '1': showPage('dashboard'); break;
    case '2': showPage('market');    break;
    case '3': showPage('grids');     break;
    case '4': showPage('log');       break;
    case '5': showPage('pnlcal');    break;
    case '6': showPage('lessons');   break;
    case '7': showPage('backtest');  break;
    case '8': showPage('config');    break;

    // Aksi cepat (huruf kecil / besar)
    case 'r': case 'R': loadDashboard(); break;          // Refresh dashboard
    case 'p': case 'P': togglePause();   break;          // Pause / Resume bot
    case 's': case 'S': runScreener();   break;          // Jalankan Screener
    case 'm': case 'M': runManager();    break;          // Jalankan Manager

    // Fokus ask-agent (buka halaman Log jika perlu)
    case '/':
      e.preventDefault();
      if (document.getElementById('page-log').classList.contains('hidden')) showPage('log');
      setTimeout(() => document.getElementById('ask-input')?.focus(), 50);
      break;
  }
});

// ─── Lessons ──────────────────────────────────────────────────────────────────
async function loadLessons() {
  // BUG-F3 FIX: tambah error handling agar halaman tidak stuck "Memuat..." saat network error
  let lessonsRes, statusRes, statsRes;
  try {
    [lessonsRes, statusRes, statsRes] = await Promise.all([api('/lessons'), api('/status'), api('/stats')]);
  } catch (err) {
    document.getElementById('lessons-list').innerHTML = `<span class="text-red-400">Gagal memuat: ${err.message}</span>`;
    return;
  }

  // Signal weights | fetch langsung dari stats (sudah ada di lessons endpoint)
  const weightsEl = document.getElementById('signal-weights');
  if (lessonsRes.ok) {
    document.getElementById('lessons-count').textContent = `${lessonsRes.data.length} pelajaran`;

    // Render lessons
    const listEl = document.getElementById('lessons-list');
    if (lessonsRes.data.length) {
      listEl.innerHTML = lessonsRes.data.map((l) => renderLessonRow(l)).join('');
    } else {
      listEl.innerHTML = '<span class="text-gray-600">Belum ada pelajaran tersimpan. Bot akan belajar setelah beberapa trade.</span>';
    }
  }

  // Signal weights (already fetched above)
  if (statsRes.ok && statsRes.data && statsRes.data.signalWeights) {
    const weights = statsRes.data.signalWeights;
    weightsEl.innerHTML = Object.entries(weights)
      .map(([k, v]) => `<span class="text-xs text-gray-400">${k}: <span class="text-white">${(v * 100).toFixed(0)}%</span></span>`)
      .join('<span class="text-gray-700 mx-1">·</span>');
  } else {
    weightsEl.innerHTML = '<span class="text-gray-600 text-xs">Signal weights akan muncul setelah bot memiliki histori trading.</span>';
  }

  // Circuit breaker status
  const cbEl = document.getElementById('circuit-breaker-status');
  if (statusRes.ok) {
    const { dailyLossIDR, dailyLossLimitIDR, circuitBreakerHit } = statusRes;
    if (!dailyLossLimitIDR) {
      cbEl.innerHTML = '<span class="text-gray-600">Circuit breaker tidak aktif. Set <code class="text-yellow-400">DAILY_LOSS_LIMIT_IDR</code> di .env untuk mengaktifkan.</span>';
    } else {
      const pct = dailyLossLimitIDR > 0 ? Math.min(100, Math.abs(dailyLossIDR) / dailyLossLimitIDR * 100) : 0;
      const barColor = pct >= 100 ? 'bg-red-500' : pct >= 70 ? 'bg-yellow-500' : 'bg-green-500';
      cbEl.innerHTML = `
        <div class="space-y-2">
          <div class="flex justify-between text-xs">
            <span class="text-gray-400">Kerugian hari ini</span>
            <span class="${circuitBreakerHit ? 'text-red-400 font-semibold' : 'text-gray-300'}">${formatIDR(Math.abs(dailyLossIDR))} / ${formatIDR(dailyLossLimitIDR)}</span>
          </div>
          <div class="w-full bg-gray-800 rounded-full h-2">
            <div class="${barColor} h-2 rounded-full transition-all" style="width: ${pct}%"></div>
          </div>
          <div class="text-xs ${circuitBreakerHit ? 'text-red-400' : 'text-gray-500'}">
            ${circuitBreakerHit ? '🚨 AKTIF | entry baru diblokir sampai besok' : `${pct.toFixed(0)}% dari limit harian`}
          </div>
        </div>`;
    }
  }
}

function renderLessonRow(l) {
  const roleColors = { SCREENER: 'text-blue-400', MANAGER: 'text-purple-400', ALL: 'text-gray-400', GENERAL: 'text-green-400' };
  const roleColor = roleColors[l.role] || 'text-gray-400';
  const pinIcon = l.pinned ? '<span class="text-yellow-400 mr-1" title="Pinned">📌</span>' : '';
  const autoTag = l.auto ? '<span class="text-xs text-gray-600 ml-1">[auto]</span>' : '';
  return `
    <div class="flex items-start gap-2 py-2 border-b border-gray-800 last:border-0">
      <span class="text-xs ${roleColor} font-mono mt-0.5 w-16 shrink-0">[${l.role}]</span>
      <div class="flex-1">
        ${pinIcon}<span class="text-gray-300">${escHtml(l.content)}</span>${autoTag}
        <div class="text-gray-600 text-xs mt-0.5">${l.createdAt?.slice(0, 16) || ''} · used ${l.useCount || 0}×</div>
      </div>
    </div>`;
}

// ─── Grid Trading ─────────────────────────────────────────────────────────────
async function loadGrids() {
  const el = document.getElementById('grids-list');
  el.innerHTML = '<span class="text-gray-500">Memuat...</span>';
  // BUG-F4 FIX: tambah error handling agar tidak diam saat network error
  let res;
  try { res = await api('/grids'); }
  catch (err) { el.innerHTML = `<span class="text-red-400">Gagal memuat grid: ${err.message}</span>`; return; }
  if (!res.ok || !res.data?.length) {
    el.innerHTML = '<span class="text-gray-600">Tidak ada grid aktif. Klik "+ Setup Grid" untuk mulai.</span>';
    return;
  }
  el.innerHTML = res.data.map((g) => renderGridCard(g)).join('');
}

function renderGridCard(g) {
  const roi = g.roi || '0%';
  const profit = g.totalProfit || 0;
  const profitClass = profit >= 0 ? 'pnl-positive' : 'pnl-negative';
  return `
    <div class="card mb-3 border border-gray-700">
      <div class="flex items-start justify-between">
        <div>
          <div class="flex items-center gap-2 mb-2">
            <span class="text-white font-semibold">${g.pair}</span>
            <span class="badge badge-gray">GRID</span>
            <span class="text-xs text-gray-500">${g.id}</span>
          </div>
          <div class="grid grid-cols-2 md:grid-cols-4 gap-x-8 gap-y-1 text-sm">
            <div><span class="text-gray-500">Range</span> <span class="text-gray-300">${g.range}</span></div>
            <div><span class="text-gray-500">Step</span> <span class="text-gray-300">${g.gridStep}</span></div>
            <div><span class="text-gray-500">Harga</span> <span class="text-gray-300">${formatIDR(g.currentPrice)}</span></div>
            <div><span class="text-gray-500">Open Orders</span> <span class="text-blue-400">${g.openOrders}</span></div>
            <div><span class="text-gray-500">Cycles</span> <span class="text-purple-400">${g.completedCycles}</span></div>
            <div><span class="text-gray-500">Modal</span> <span class="text-gray-300">${formatIDR(g.totalCapital)}</span></div>
          </div>
        </div>
        <div class="text-right ml-4">
          <div class="text-xl font-bold ${profitClass}">${roi}</div>
          <div class="text-sm ${profitClass}">${formatIDR(profit)}</div>
          <button onclick="closeGridConfirm('${g.id}', '${g.pair}')" class="mt-3 action-btn bg-red-900 hover:bg-red-800 text-red-200 text-xs">
            Tutup Grid
          </button>
        </div>
      </div>
    </div>`;
}

function showGridSetupModal() {
  document.getElementById('grid-pair').value = '';
  document.getElementById('grid-capital').value = '';
  document.getElementById('grid-count').value = '5';
  document.getElementById('grid-lower').value = '';
  document.getElementById('grid-upper').value = '';
  document.getElementById('grid-reason').value = '';
  document.getElementById('grid-error').classList.add('hidden');
  document.getElementById('modal-grid').classList.remove('hidden');
}

async function submitGrid() {
  const pair = document.getElementById('grid-pair').value.trim().toUpperCase();
  const capital = parseFloat(document.getElementById('grid-capital').value);
  const count = parseInt(document.getElementById('grid-count').value) || 5;
  const lower = parseFloat(document.getElementById('grid-lower').value) || null;
  const upper = parseFloat(document.getElementById('grid-upper').value) || null;
  const reason = document.getElementById('grid-reason').value.trim();
  const errEl = document.getElementById('grid-error');

  if (!pair || !capital || !reason || reason.length < 20) {
    errEl.textContent = 'Pair, modal, dan alasan (min 20 karakter) wajib diisi';
    errEl.classList.remove('hidden');
    return;
  }

  errEl.classList.add('hidden');
  const submitBtn = document.querySelector('#modal-grid .btn-confirm');
  if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Memproses...'; } // BUG-10: prevent duplicate submit
  try {
    const res = await api('/grids', 'POST', {
      pair,
      total_capital_idr: capital,
      grid_count: count,
      lower_price: lower,
      upper_price: upper,
      reasoning: reason,
    });
    if (res.ok) {
      closeModal('modal-grid');
      showToast(`Grid ${pair} berhasil di-setup`, 'success');
      loadGrids();
    } else {
      errEl.textContent = res.error || 'Gagal setup grid';
      errEl.classList.remove('hidden');
    }
  } finally {
    if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Setup Grid'; }
  }
}

async function closeGridConfirm(gridId, pair) {
  if (!confirm(`Tutup grid ${pair} (${gridId})? Semua open orders akan di-cancel.`)) return;
  const res = await api(`/grids/${gridId}`, 'DELETE');
  if (res.ok) {
    showToast(`Grid ${pair} ditutup`, 'warn');
    loadGrids();
  } else {
    showToast(res.error || 'Gagal menutup grid', 'error');
  }
}

// ─── PnL Calendar ─────────────────────────────────────────────────────────────
const pnlCalState = {
  data: {},           // { 'YYYY-MM-DD': { pnlIDR, trades, wins } }
  tradeHistory: [],   // full trade list untuk detail modal
  year: new Date().getFullYear(),
  month: new Date().getMonth(),
};

async function loadPnlCalendar() {
  // BUG-F21 FIX: limit default 20 tidak cukup untuk day-detail modal.
  // Minta lebih banyak agar semua hari di kalender punya data lengkap.
  const [res, histRes] = await Promise.all([api('/pnl-calendar'), api('/trade-history?limit=2000')]); // BUG-9: 500 bisa miss data hari lama
  if (!res.ok) return;

  pnlCalState.data = {};
  for (const d of res.data) pnlCalState.data[d.date] = d;
  pnlCalState.tradeHistory = histRes.ok ? histRes.data : [];

  renderPnlCalendarSidebar();
  renderPnlCalendar();
}

function pnlCalNav(delta) {
  pnlCalState.month += delta;
  if (pnlCalState.month > 11) { pnlCalState.month = 0; pnlCalState.year++; }
  if (pnlCalState.month < 0)  { pnlCalState.month = 11; pnlCalState.year--; }
  renderPnlCalendar();
}

function pnlCalToday() {
  const now = new Date();
  pnlCalState.year  = now.getFullYear();
  pnlCalState.month = now.getMonth();
  renderPnlCalendar();
}

function renderPnlCalendarSidebar() {
  const { data } = pnlCalState;
  const allEntries = Object.values(data);

  const totalPnl   = allEntries.reduce((s, v) => s + v.pnlIDR, 0);
  const totalTrades = allEntries.reduce((s, v) => s + v.trades, 0);
  const totalWins   = allEntries.reduce((s, v) => s + v.wins, 0);
  const tradingDays = allEntries.length;
  const winDays     = allEntries.filter(v => v.pnlIDR > 0).length;

  const bestEntry  = allEntries.reduce((b, v) => v.pnlIDR > (b?.pnlIDR ?? -Infinity) ? v : b, null);
  const worstEntry = allEntries.reduce((w, v) => v.pnlIDR < (w?.pnlIDR ?? Infinity) ? v : w, null);

  const avgTrade = totalTrades > 0 ? totalPnl / totalTrades : 0;
  const tradeWinRate = totalTrades > 0 ? (totalWins / totalTrades * 100).toFixed(1) + '%' : '|';
  const dayWinRate   = tradingDays > 0 ? (winDays / tradingDays * 100).toFixed(1) + '%' : '|';

  const set = (id, text, cls) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    if (cls) el.className = cls;
  };

  set('pnlcal-alltime-pnl', formatIDR(totalPnl),
      `pnlcal-stat-big ${totalPnl >= 0 ? 'pnl-positive' : 'pnl-negative'}`);
  set('pnlcal-total-trades', totalTrades + ' trades');
  set('pnlcal-winrate', dayWinRate + ' days');
  set('pnlcal-total-pnl', (totalPnl >= 0 ? '+' : '') + formatIDR(totalPnl),
      `pnlcal-stat-big ${totalPnl >= 0 ? 'pnl-positive' : 'pnl-negative'}`);
  set('pnlcal-avg-trade', formatIDR(avgTrade));
  set('pnlcal-trade-winrate', tradeWinRate);
  set('pnlcal-best-win',  bestEntry  ? '+' + formatIDR(bestEntry.pnlIDR)   : '|');
  set('pnlcal-worst-loss', worstEntry && worstEntry.pnlIDR < 0 ? formatIDR(worstEntry.pnlIDR) : '|');

  if (bestEntry) {
    set('pnlcal-best-day', '+' + formatIDR(bestEntry.pnlIDR));
    set('pnlcal-best-day-date', bestEntry.date || '');
  }
}

function renderPnlCalendar() {
  const { data, year, month } = pnlCalState;
  const MONTHS = ['Jan','Feb','Mar','Apr','Mei','Jun','Jul','Agu','Sep','Okt','Nov','Des'];

  document.getElementById('pnlcal-month-label').textContent = `${MONTHS[month]} ${year}`;

  // Monthly PnL
  const prefix = `${year}-${String(month + 1).padStart(2, '0')}`;
  const monthEntries = Object.entries(data).filter(([d]) => d.startsWith(prefix));
  const monthPnl = monthEntries.reduce((s, [, v]) => s + v.pnlIDR, 0);
  const mpEl = document.getElementById('pnlcal-month-pnl');
  mpEl.textContent = (monthPnl >= 0 ? '+' : '') + formatIDR(monthPnl);
  mpEl.className = `text-sm font-bold ${monthPnl >= 0 ? 'pnl-positive' : 'pnl-negative'}`;

  const today = new Date();
  const todayStr = `${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,'0')}-${String(today.getDate()).padStart(2,'0')}`;

  const firstDay = new Date(year, month, 1);
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  // Sun = 0 offset (getDay: 0=Sun ... 6=Sat)
  const startOffset = firstDay.getDay();

  const cells = [];

  for (let i = 0; i < startOffset; i++) {
    cells.push('<div class="pnlcal-empty"></div>');
  }

  for (let day = 1; day <= daysInMonth; day++) {
    const dateStr = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const entry   = data[dateStr];
    const isToday = dateStr === todayStr;

    let cellClass = 'pnlcal-cell pnlcal-zero';
    let pnlHtml = '';
    let tradesHtml = '';

    if (entry) {
      const p = entry.pnlIDR;
      cellClass = `pnlcal-cell ${p > 0 ? 'pnlcal-win' : p < 0 ? 'pnlcal-loss' : 'pnlcal-zero'} pnlcal-clickable`;
      pnlHtml    = `<div class="pnlcal-pnl">${p > 0 ? '+' : ''}${formatIDR(p)}</div>`;
      tradesHtml = `<div class="pnlcal-trades">${entry.trades} Posisi</div>`;
    }

    if (isToday) cellClass += ' pnlcal-today';

    const clickAttr = entry ? `onclick="showDayDetail('${dateStr}')" title="Klik untuk lihat detail transaksi"` : '';
    cells.push(`
      <div class="${cellClass}" ${clickAttr}>
        <div class="pnlcal-day-num">${day}</div>
        ${pnlHtml}
        ${tradesHtml}
      </div>`);
  }

  document.getElementById('pnlcal-grid').innerHTML = cells.join('');
}

function showDayDetail(dateStr) {
  const MONTHS = ['Januari','Februari','Maret','April','Mei','Juni','Juli','Agustus','September','Oktober','November','Desember'];
  const [y, m, d] = dateStr.split('-').map(Number);
  const label = `${d} ${MONTHS[m - 1]} ${y}`;

  const trades = pnlCalState.tradeHistory.filter((t) => {
    const tDate = (t.closedAt || t.exitTime || '').slice(0, 10);
    return tDate === dateStr;
  });

  const dayEntry = pnlCalState.data[dateStr];
  const totalPnl = dayEntry ? dayEntry.pnlIDR : 0;
  const pnlSign = totalPnl >= 0 ? '+' : '';
  const pnlClass = totalPnl >= 0 ? 'pnl-positive' : 'pnl-negative';

  // Hitung metrik agregat dari trade
  let avgPctStr = '|', bestStr = '|', worstStr = '|', avgHoldStr = '|', winRateStr = '|', expectStr = '|';
  let avgPctCls = '', bestCls = '', worstCls = '', expectCls = '';
  if (trades.length) {
    const pcts = trades.map(t => t.pnlPercent || 0);
    const avgPct = pcts.reduce((a, b) => a + b, 0) / pcts.length;
    const best = Math.max(...pcts);
    const worst = Math.min(...pcts);
    avgPctStr  = `${avgPct >= 0 ? '+' : ''}${pct(avgPct)}`;
    bestStr    = `${best  >= 0 ? '+' : ''}${pct(best)}`;
    worstStr   = `${worst >= 0 ? '+' : ''}${pct(worst)}`;
    avgPctCls  = avgPct >= 0 ? 'pnl-positive' : 'pnl-negative';
    bestCls    = best   >= 0 ? 'pnl-positive' : 'pnl-negative';
    worstCls   = worst  >= 0 ? 'pnl-positive' : 'pnl-negative';

    // Avg hold
    const holds = trades.map(t => {
      if (t.holdHours != null && !isNaN(t.holdHours)) return t.holdHours * 3600000;
      if (t.exitTime && t.entryTime) {
        const ms = new Date(t.exitTime) - new Date(t.entryTime);
        return isNaN(ms) ? null : ms;
      }
      return null;
    }).filter(v => v != null);
    if (holds.length) {
      const avgMs = holds.reduce((a, b) => a + b, 0) / holds.length;
      avgHoldStr = formatHoldDuration(avgMs);
    }
  }
  if (dayEntry && dayEntry.trades > 0) {
    const wr = (dayEntry.wins / dayEntry.trades) * 100;
    winRateStr = `${wr.toFixed(0)}%`;
    // Expectancy = rata-rata P&L IDR per trade
    const expVal = dayEntry.pnlIDR / dayEntry.trades;
    expectStr = `${expVal >= 0 ? '+' : ''}${formatIDR(expVal)}`;
    expectCls = expVal >= 0 ? 'pnl-positive' : 'pnl-negative';
  }

  const summaryHtml = dayEntry ? `
    <div class="flex gap-4 text-sm mb-3 pb-3 flex-wrap" style="border-bottom:1px solid #1f2937">
      <div><span class="text-gray-500">Total P&L</span><br><span class="font-bold ${pnlClass}">${pnlSign}${formatIDR(totalPnl)}</span></div>
      <div><span class="text-gray-500">Transaksi</span><br><span class="font-bold text-white">${dayEntry.trades}</span></div>
      <div><span class="text-gray-500">Win</span><br><span class="font-bold pnl-positive">${dayEntry.wins}</span></div>
      <div><span class="text-gray-500">Loss</span><br><span class="font-bold pnl-negative">${dayEntry.trades - dayEntry.wins}</span></div>
      <div><span class="text-gray-500">Win Rate</span><br><span class="font-bold text-white">${winRateStr}</span></div>
    </div>
    <div class="flex gap-4 text-sm mb-4 pb-3 flex-wrap" style="border-bottom:1px solid #1f2937">
      <div><span class="text-gray-500">Rata-rata %</span><br><span class="font-bold ${avgPctCls}">${avgPctStr}</span></div>
      <div><span class="text-gray-500">Best</span><br><span class="font-bold ${bestCls}">${bestStr}</span></div>
      <div><span class="text-gray-500">Worst</span><br><span class="font-bold ${worstCls}">${worstStr}</span></div>
      <div><span class="text-gray-500">Avg Hold</span><br><span class="font-bold text-white">${avgHoldStr}</span></div>
      <div><span class="text-gray-500">Avg P&L/Trade</span><br><span class="font-bold ${expectCls}">${expectStr}</span></div>
    </div>` : '';

  const tradesHtml = trades.length
    ? `<div class="space-y-1">${trades.map(renderClosedRow).join('')}</div>`
    : '<p class="text-gray-600 text-sm">Data detail tidak tersedia (mungkin dari sesi lama).</p>';

  document.getElementById('day-detail-title').textContent = label;
  document.getElementById('day-detail-body').innerHTML = summaryHtml + tradesHtml;
  document.getElementById('day-detail-modal').classList.remove('hidden');
}

function closeDayDetail() {
  document.getElementById('day-detail-modal').classList.add('hidden');
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
async function api(endpoint, method = 'GET', body = null) {
  try {
    const opts = { method, headers: { 'Content-Type': 'application/json' } };
    const token = getAuthToken();
    if (token) opts.headers['x-auth-token'] = token;
    if (body) opts.body = JSON.stringify(body);
    const res = await fetch(`/api${endpoint}`, opts);
    if (res.status === 401) return { ok: false, error: 'unauthorized' };
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return await res.json();
  } catch (err) {
    logLine('error', `API error: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

function formatIDR(n) {
  if (n === undefined || n === null || isNaN(n)) return '|';
  const abs = Math.abs(n);
  // Sub-rupiah: cukup desimal agar SL/TP bisa dibedakan dari harga entry (~1% move terlihat).
  if (abs > 0 && abs < 1) {
    const decimals = abs < 0.001 ? 6 : abs < 0.01 ? 5 : abs < 0.1 ? 4 : 2;
    return 'Rp ' + n.toLocaleString('id-ID', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  }
  return new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', minimumFractionDigits: 0 }).format(n);
}

function pct(v, decimals = 2) {
  if (v === undefined || v === null || isNaN(v)) return '|';
  return `${(v * 100).toFixed(decimals)}%`;
}

function escHtml(str) {
  if (str === undefined || str === null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function setWsIndicator(connected) {
  const el = document.getElementById('ws-indicator');
  if (!el) return;
  el.className = `w-2 h-2 rounded-full ${connected ? 'bg-green-500' : 'bg-red-500'}`;
  el.title = connected ? 'WebSocket connected' : 'WebSocket disconnected';
}

function updateBotStatus(msg) {
  // Top-bar label
  const el = document.getElementById('bot-status-label');
  if (el && !state.paused) el.textContent = msg;
  // Dashboard actions panel status dot + text
  const dot  = document.getElementById('dash-bot-dot');
  const text = document.getElementById('dash-bot-text');
  if (!dot || !text) return;
  if (state.paused) {
    dot.className = 'dash-bot-dot dash-bot-paused';
    text.textContent = 'Paused';
    return;
  }
  if (msg.includes('running')) {
    dot.className = 'dash-bot-dot dash-bot-running';
    text.textContent = msg;
  } else if (msg === 'error') {
    dot.className = 'dash-bot-dot dash-bot-error';
    text.textContent = 'Error terakhir';
  } else {
    dot.className = 'dash-bot-dot dash-bot-idle';
    text.textContent = 'Idle';
  }
}

function showToast(message, type = 'info') {
  const container = document.getElementById('toast');
  container.classList.remove('hidden');

  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.textContent = message;
  container.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transition = 'opacity 0.3s';
    setTimeout(() => {
      toast.remove();
      if (!container.children.length) container.classList.add('hidden');
    }, 300);
  }, 3000);
}

// ─── Backtest ─────────────────────────────────────────────────────────────────

let _btChartEquity = null;
let _btChartExit   = null;
let _btLastResult  = null;

async function runBacktest() {
  const pair     = (document.getElementById('bt-pair').value  || '').trim().toUpperCase() || 'BTC/IDR';
  const tf       = document.getElementById('bt-tf').value      || '1h';
  const days     = parseInt(document.getElementById('bt-days').value) || 30;
  const minScore = parseInt(document.getElementById('bt-minscore').value) || 3;
  const slVal    = document.getElementById('bt-sl').value.trim();
  const tpVal    = document.getElementById('bt-tp').value.trim();

  const btn    = document.getElementById('bt-run-btn');
  const status = document.getElementById('bt-status');

  btn.disabled = true;
  btn.classList.add('opacity-50');
  status.textContent = 'Mengambil data & menjalankan simulasi…';
  document.getElementById('bt-results').classList.add('hidden');

  const body = { pair, tf, days, min_score: minScore };
  if (slVal !== '') body.stop_loss  = parseFloat(slVal);
  if (tpVal !== '') body.take_profit = parseFloat(tpVal);

  const res = await api('/backtest', 'POST', body).catch((e) => ({ ok: false, error: e.message }));

  btn.disabled = false;
  btn.classList.remove('opacity-50');

  if (!res.ok) {
    status.textContent = 'Error: ' + (res.error || 'Backtest gagal');
    status.classList.add('text-red-400');
    return;
  }

  status.textContent = '';
  status.classList.remove('text-red-400');
  _btLastResult = res;
  renderBacktestResults(res);
}

function renderBacktestResults({ stats, trades, equityCurve }) {
  document.getElementById('bt-results').classList.remove('hidden');

  // ── Stat cards ─────────────────────────────────────────────────────────────
  const wineClass  = stats.winRate >= 55 ? 'bt-stat-good' : stats.winRate >= 40 ? '' : 'bt-stat-bad';
  const eqClass    = stats.finalEquity >= 110 ? 'bt-stat-good' : stats.finalEquity >= 95 ? '' : 'bt-stat-bad';
  const pfClass    = stats.profitFactor == null ? '' : stats.profitFactor >= 1.5 ? 'bt-stat-good' : stats.profitFactor >= 1.0 ? '' : 'bt-stat-bad';
  const ddClass    = stats.maxDrawdownPct <= 10 ? 'bt-stat-good' : stats.maxDrawdownPct <= 20 ? '' : 'bt-stat-bad';

  document.getElementById('bt-stat-cards').innerHTML = `
    <div class="bt-stat-card ${wineClass}">
      <div class="bt-stat-label">Win Rate</div>
      <div class="bt-stat-val">${stats.winRate}%</div>
      <div class="bt-stat-sub">${stats.wins}W / ${stats.losses}L · ${stats.totalTrades} trade</div>
    </div>
    <div class="bt-stat-card ${eqClass}">
      <div class="bt-stat-label">Final Equity</div>
      <div class="bt-stat-val">${stats.finalEquity}</div>
      <div class="bt-stat-sub">Mulai dari 100 · Total PnL ${stats.totalPnlPct > 0 ? '+' : ''}${stats.totalPnlPct}%</div>
    </div>
    <div class="bt-stat-card ${pfClass}">
      <div class="bt-stat-label">Profit Factor</div>
      <div class="bt-stat-val">${stats.profitFactor ?? '|'}</div>
      <div class="bt-stat-sub">Avg Win ${stats.avgWinPct > 0 ? '+' : ''}${stats.avgWinPct}% · Avg Loss ${stats.avgLossPct}%</div>
    </div>
    <div class="bt-stat-card ${ddClass}">
      <div class="bt-stat-label">Max Drawdown</div>
      <div class="bt-stat-val">${stats.maxDrawdownPct}%</div>
      <div class="bt-stat-sub">Avg Hold ${stats.avgHoldHours}h · ${stats.tf} · ${stats.days}d</div>
    </div>
    <div class="bt-stat-card">
      <div class="bt-stat-label">Konfigurasi</div>
      <div class="bt-stat-val text-base">${stats.pair}</div>
      <div class="bt-stat-sub">SL ${stats.sl}% · TP ${stats.tp}% · Score≥${stats.minScore} · ${stats.candlesTotal} candle</div>
    </div>`;

  // ── Equity curve chart ──────────────────────────────────────────────────────
  const eqCtx = document.getElementById('bt-equity-chart').getContext('2d');
  if (_btChartEquity) _btChartEquity.destroy();
  const eqLabels = equityCurve.map((p) => {
    const d = new Date(p.time * 1000);
    return `${d.getMonth()+1}/${d.getDate()} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
  });
  const eqData   = equityCurve.map((p) => p.equity);
  _btChartEquity = new Chart(eqCtx, {
    type: 'line',
    data: {
      labels  : eqLabels,
      datasets: [{
        label          : 'Equity',
        data           : eqData,
        borderColor    : eqData[eqData.length-1] >= 100 ? '#22c55e' : '#ef4444',
        backgroundColor: eqData[eqData.length-1] >= 100 ? 'rgba(34,197,94,0.08)' : 'rgba(239,68,68,0.08)',
        borderWidth    : 1.5,
        pointRadius    : equityCurve.length > 60 ? 0 : 3,
        tension        : 0.3,
        fill           : true,
      }],
    },
    options: {
      responsive: true,
      animation : { duration: 400 },
      plugins   : { legend: { display: false } },
      scales    : {
        x: { display: false },
        y: { ticks: { color: '#6b7280', font: { size: 10 } }, grid: { color: '#1f2937' } },
      },
    },
  });

  // ── Exit breakdown chart ────────────────────────────────────────────────────
  const exitCtx = document.getElementById('bt-exit-chart').getContext('2d');
  if (_btChartExit) _btChartExit.destroy();
  const reasons      = Object.keys(stats.byReason);
  const reasonCounts = reasons.map((r) => stats.byReason[r].count);
  const reasonColors = reasons.map((r) => r === 'TP' ? '#22c55e' : r === 'SL' ? '#ef4444' : r === 'TIMEOUT' ? '#f59e0b' : '#6b7280');
  _btChartExit = new Chart(exitCtx, {
    type: 'doughnut',
    data: {
      labels  : reasons.map((r) => {
        const b = stats.byReason[r];
        const wr = b.count ? Math.round(b.wins / b.count * 100) : 0;
        return `${r} (${b.count}× WR${wr}%)`;
      }),
      datasets: [{ data: reasonCounts, backgroundColor: reasonColors, borderWidth: 0 }],
    },
    options: {
      responsive : true,
      animation  : { duration: 400 },
      plugins    : {
        legend: { position: 'bottom', labels: { color: '#9ca3af', font: { size: 10 }, padding: 8 } },
      },
    },
  });

  // ── Apply bar (hanya kalau ada SL/TP custom) ────────────────────────────────
  const slInput = document.getElementById('bt-sl').value.trim();
  const tpInput = document.getElementById('bt-tp').value.trim();
  const applyBar = document.getElementById('bt-apply-bar');
  if (slInput !== '' || tpInput !== '') {
    applyBar.classList.remove('hidden');
    document.getElementById('bt-apply-status').textContent = '';
  } else {
    applyBar.classList.add('hidden');
  }

  // ── Trade list ─────────────────────────────────────────────────────────────
  document.getElementById('bt-trade-count').textContent = trades.length;
  const listEl = document.getElementById('bt-trade-list');
  if (!trades.length) {
    listEl.innerHTML = '<div class="text-gray-600 text-sm p-4 text-center">Tidak ada trade dalam periode ini</div>';
    return;
  }
  listEl.innerHTML = trades.slice().reverse().map((t) => {
    const pnlCls = t.pnlPct > 0 ? 'bt-td-win' : 'bt-td-loss';
    const reasonCls = t.reason === 'TP' ? 'badge-green' : t.reason === 'SL' ? 'badge-red' : 'badge-gray';
    const entry = new Date(t.entryTime * 1000);
    const exit  = new Date(t.exitTime  * 1000);
    const fmt   = (d) => `${d.getMonth()+1}/${d.getDate()} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
    return `
      <div class="bt-trade-row">
        <span class="bt-td-time">${fmt(entry)}</span>
        <span class="bt-td-arrow text-gray-600">→</span>
        <span class="bt-td-time">${fmt(exit)}</span>
        <span class="bt-td-price text-gray-400">${t.entryPrice.toLocaleString('id-ID')}</span>
        <span class="bt-td-arrow text-gray-600">→</span>
        <span class="bt-td-price text-gray-300">${t.exitPrice.toLocaleString('id-ID')}</span>
        <span class="badge ${reasonCls} ml-auto">${t.reason}</span>
        <span class="bt-td-pnl ${pnlCls}">${t.pnlPct > 0 ? '+' : ''}${t.pnlPct}%</span>
        <span class="bt-td-score text-gray-600">sc:${t.score}</span>
      </div>`;
  }).join('');
}

async function backtestLearn() {
  if (!_btLastResult) return;
  const { trades, stats } = _btLastResult;
  const applyStatus = document.getElementById('bt-apply-status');
  const btn         = document.getElementById('bt-learn-btn');

  if (!trades || !trades.length) {
    applyStatus.textContent = 'Tidak ada trade untuk dipelajari';
    return;
  }

  btn.disabled         = true;
  btn.textContent      = 'Memproses…';
  applyStatus.textContent = '';

  try {
    const res = await api('/backtest/learn', 'POST', {
      pair  : stats.pair,
      trades,
      stats,
    });

    if (!res.ok) throw new Error(res.error || 'Gagal');

    const { signalEntriesAdded = 0, weightsUpdated = 0, lessonsAdded = 0 } = res;
    applyStatus.textContent = `✓ ${signalEntriesAdded} sinyal dipelajari, ${weightsUpdated} bobot diperbarui, ${lessonsAdded} lesson baru`;
    applyStatus.classList.remove('text-red-400');
    applyStatus.classList.add('text-indigo-300');
    showToast(`Knowledge Base diperbarui dari backtest ${stats.pair}`, 'success');
  } catch (e) {
    applyStatus.textContent = 'Gagal: ' + e.message;
    applyStatus.classList.add('text-red-400');
  } finally {
    btn.disabled    = false;
    btn.innerHTML   = '<i class="info-icon" data-tip="Feed hasil backtest ke sistem pembelajaran bot: update bobot sinyal, deteksi jam buruk, tambah lesson otomatis. Tidak akan mengubah riwayat trade nyata.">i</i> Simpan ke Knowledge Base';
  }
}

async function backtestApply() {
  if (!_btLastResult) return;
  const { stats } = _btLastResult;
  const applyStatus = document.getElementById('bt-apply-status');

  // Hanya apply kalau user memang memasukkan custom SL/TP
  const slInput = document.getElementById('bt-sl').value.trim();
  const tpInput = document.getElementById('bt-tp').value.trim();
  const updates = [];
  if (slInput !== '') updates.push(api('/config', 'POST', { key: 'stopLoss',   value: -(stats.sl / 100) }));
  if (tpInput !== '') updates.push(api('/config', 'POST', { key: 'takeProfit', value:   stats.tp / 100  }));

  if (!updates.length) { applyStatus.textContent = 'Masukkan SL/TP terlebih dahulu'; return; }

  applyStatus.textContent = 'Menyimpan…';
  try {
    await Promise.all(updates);
    applyStatus.textContent = `Tersimpan: SL=${stats.sl}% TP=${stats.tp}%`;
    applyStatus.classList.add('text-green-400');
    showToast(`SL=${stats.sl}% TP=${stats.tp}% diterapkan ke bot`, 'success');
  } catch (e) {
    applyStatus.textContent = 'Gagal: ' + e.message;
    applyStatus.classList.add('text-red-400');
  }
}

// ─── Auto Backtest ────────────────────────────────────────────────────────────

let _autoResults = [];
let _autoSortKey = 'rank';
let _autoSortAsc = true;

function toggleAutoForm() {
  const body = document.getElementById('bt-auto-form-body');
  const btn  = document.getElementById('bt-auto-toggle');
  const hidden = body.style.display === 'none';
  body.style.display = hidden ? '' : 'none';
  btn.textContent = hidden ? '▲ Tutup' : '▼ Buka';
}

async function fillTopPairs() {
  const n      = Math.min(parseInt(document.getElementById('bt-top-n')?.value) || 10, 30);
  const status = document.getElementById('bt-auto-status');
  status.textContent = `Mengambil top ${n} pairs…`;
  try {
    const res = await api(`/backtest/top-pairs?n=${n}`, 'GET');
    if (!res.ok) throw new Error(res.error);
    document.getElementById('bt-auto-pairs').value = res.pairs.join(', ');

    const m = res.meta;
    if (m && m.returned < m.requested) {
      // Jelaskan kenapa lebih sedikit dari yang diminta
      const parts = [];
      if (m.excluded > 0) parts.push(`${m.excluded} stablecoin`);
      if (m.lowVol  > 0) parts.push(`${m.lowVol} volume rendah`);
      status.textContent = `${m.returned} pairs diisi | dari ${m.total} pair IDR di Indodax, ${parts.join(' + ')} difilter. Cukup untuk backtest.`;
    } else {
      status.textContent = `${res.pairs.length} pairs diisi.`;
    }
  } catch (e) {
    status.textContent = 'Gagal: ' + e.message;
  }
}

async function runAutoBacktest() {
  const pairsRaw = document.getElementById('bt-auto-pairs').value.trim();
  if (!pairsRaw) { showToast('Isi pairs terlebih dahulu', 'error'); return; }

  const pairs = pairsRaw.split(/[,\n]+/).map(s => s.trim().toUpperCase()).filter(Boolean);
  const slValues    = document.getElementById('bt-auto-sl').value.split(',').map(s => parseFloat(s.trim())).filter(n => !isNaN(n) && n > 0);
  const tpValues    = document.getElementById('bt-auto-tp').value.split(',').map(s => parseFloat(s.trim())).filter(n => !isNaN(n) && n > 0);
  const scoreValues = document.getElementById('bt-auto-score').value.split(',').map(s => parseInt(s.trim())).filter(n => !isNaN(n) && n > 0);
  const tf   = document.getElementById('bt-auto-tf').value;
  const days = parseInt(document.getElementById('bt-auto-days').value) || 30;

  const combos = pairs.length * slValues.length * tpValues.length * scoreValues.length;
  const btn    = document.getElementById('bt-auto-run-btn');
  const status = document.getElementById('bt-auto-status');

  // Estimasi waktu: fetch paralel ~ceil(pairs/10) detik + simulasi <1 detik
  const fetchSec = Math.ceil(pairs.length / 10);
  const estSec   = fetchSec + 1;

  btn.disabled   = true;
  status.textContent = `Mengambil data ${pairs.length} pair secara paralel… estimasi ~${estSec} detik (${combos} kombinasi)`;

  try {
    const res = await api('/backtest/auto', 'POST', {
      pairs, days, tf,
      sl_values   : slValues,
      tp_values   : tpValues,
      score_values: scoreValues,
    });
    if (!res.ok) throw new Error(res.error || 'Gagal');

    _autoResults = res.results || [];
    _autoSortKey = 'rank';
    _autoSortAsc = true;
    renderAutoResults();
    status.textContent = `Selesai: ${_autoResults.length} kombinasi diuji`;
    showToast(`Auto Backtest selesai | ${_autoResults.length} hasil`, 'success');
  } catch (e) {
    status.textContent = 'Gagal: ' + e.message;
    showToast('Auto Backtest gagal: ' + e.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

function _autoCompositeScore(s) {
  if (!s || s.totalTrades < 3) return -1;
  if (s.totalPnlPct <= 0) return 0;
  return (s.winRate / 100) * Math.min(s.profitFactor || 0, 5);
}

function sortAutoTable(key) {
  if (_autoSortKey === key) { _autoSortAsc = !_autoSortAsc; }
  else { _autoSortKey = key; _autoSortAsc = key === 'rank' || key === 'pair'; }
  renderAutoResults();
}

function toggleAutoTable() {
  const body   = document.getElementById('bt-auto-table-body');
  const toggle = document.getElementById('bt-auto-table-toggle');
  const hidden = body.classList.contains('hidden');
  body.classList.toggle('hidden', !hidden);
  toggle.textContent = hidden ? '▲ Sembunyikan' : '▼ Tampilkan';
}

function renderAutoResults() {
  const resultsDiv = document.getElementById('bt-auto-results');
  const countEl    = document.getElementById('bt-auto-result-count');
  const tbody      = document.getElementById('bt-auto-tbody');

  resultsDiv.classList.remove('hidden');
  countEl.textContent = _autoResults.length;

  // ── Best config card ────────────────────────────────────────────────────────
  const best = _autoResults[0];
  if (best) {
    const pf       = best.profitFactor;
    const pnlSign  = best.totalPnlPct > 0 ? '+' : '';
    const verdict  = best.totalPnlPct <= 0 ? '⚠️ Semua kombinasi merugi | coba ubah parameter'
      : pf >= 1.5 ? '✅ Konfigurasi ini layak diterapkan ke bot'
      : '⚠️ Profit factor rendah | pertimbangkan ubah SL/TP';

    document.getElementById('bt-best-stats').innerHTML =
      `<span class="bt-best-pair">${best.pair}</span>` +
      `<span class="bt-best-params">SL ${best.sl}% &nbsp;·&nbsp; TP ${best.tp}% &nbsp;·&nbsp; Min Skor ${best.minScore} &nbsp;·&nbsp; ${best.tf} ${best.days}d</span>`;

    document.getElementById('bt-best-metrics').innerHTML =
      `<div class="bt-best-metric-grid">` +
      `<div class="bt-best-metric"><div class="bt-best-metric-val ${best.winRate >= 50 ? 'text-green-400' : 'text-yellow-400'}">${best.winRate}%</div><div class="bt-best-metric-lbl">Win Rate</div></div>` +
      `<div class="bt-best-metric"><div class="bt-best-metric-val ${best.totalPnlPct > 0 ? 'text-green-400' : 'text-red-400'}">${pnlSign}${best.totalPnlPct}%</div><div class="bt-best-metric-lbl">Total PnL</div></div>` +
      `<div class="bt-best-metric"><div class="bt-best-metric-val ${pf >= 1.5 ? 'text-green-400' : 'text-gray-300'}">${pf != null ? pf.toFixed(2) : '-'}</div><div class="bt-best-metric-lbl">Profit Factor</div></div>` +
      `<div class="bt-best-metric"><div class="bt-best-metric-val text-gray-300">${best.totalTrades}</div><div class="bt-best-metric-lbl">Trade</div></div>` +
      `<div class="bt-best-metric"><div class="bt-best-metric-val ${best.maxDrawdownPct > 20 ? 'text-red-400' : 'text-gray-300'}">${best.maxDrawdownPct}%</div><div class="bt-best-metric-lbl">Max DD</div></div>` +
      `</div>` +
      `<div class="text-xs mt-2 ${best.totalPnlPct > 0 && pf >= 1.5 ? 'text-green-400' : 'text-yellow-400'}">${verdict}</div>`;

    // Disable apply button jika merugi
    const applyBtn = document.getElementById('bt-best-apply-btn');
    if (best.totalPnlPct <= 0) {
      applyBtn.disabled = true;
      applyBtn.classList.add('opacity-40', 'cursor-not-allowed');
    } else {
      applyBtn.disabled = false;
      applyBtn.classList.remove('opacity-40', 'cursor-not-allowed');
    }
  }

  // ── Tabel lengkap ──────────────────────────────────────────────────────────
  const sorted = [..._autoResults].map((r, i) => ({ ...r, _origRank: i + 1 }));
  sorted.sort((a, b) => {
    let va = a[_autoSortKey] ?? a._origRank;
    let vb = b[_autoSortKey] ?? b._origRank;
    if (_autoSortKey === 'pair') { va = String(va); vb = String(vb); return _autoSortAsc ? va.localeCompare(vb) : vb.localeCompare(va); }
    return _autoSortAsc ? va - vb : vb - va;
  });

  tbody.innerHTML = sorted.map((s) => {
    const rank   = s._origRank;
    const pf     = s.profitFactor;
    const isGood = pf != null && pf >= 1.5 && s.totalPnlPct > 0;
    const isBad  = s.totalPnlPct <= 0 || s.winRate < 35;
    const rowCls = isGood ? 'bt-auto-row-good' : isBad ? 'bt-auto-row-bad' : 'bt-auto-row';
    const pnlCls = s.totalPnlPct > 0 ? 'text-green-400' : 'text-red-400';
    const winCls = s.winRate >= 50 ? 'text-green-400' : s.winRate < 40 ? 'text-red-400' : 'text-yellow-400';

    return `<tr class="${rowCls}">
      <td class="text-gray-600">${rank === 1 ? '⭐' : rank}</td>
      <td class="font-semibold">${s.pair}</td>
      <td>${s.sl}%</td><td>${s.tp}%</td><td>${s.minScore}</td>
      <td>${s.totalTrades}</td>
      <td class="${winCls}">${s.winRate}%</td>
      <td class="${pnlCls}">${s.totalPnlPct > 0 ? '+' : ''}${s.totalPnlPct}%</td>
      <td class="${pf >= 1.5 ? 'text-green-400' : ''}">${pf != null ? pf.toFixed(2) : '-'}</td>
      <td class="${s.maxDrawdownPct > 20 ? 'text-red-400' : ''}">${s.maxDrawdownPct}%</td>
      <td class="flex gap-1">
        <button onclick="applyAutoConfig(${rank - 1})" class="action-btn bg-green-900 hover:bg-green-800 text-green-200 text-xs py-0.5">Apply</button>
        <button onclick="learnAutoConfig(${rank - 1})" class="action-btn bg-indigo-900 hover:bg-indigo-800 text-indigo-200 text-xs py-0.5">Learn</button>
      </td>
    </tr>`;
  }).join('');
}

async function applyAutoConfig(idx) {
  const s = _autoResults[idx];
  if (!s) return;
  const statusEl = idx === 0 ? document.getElementById('bt-best-status') : null;
  if (statusEl) statusEl.textContent = 'Menyimpan…';
  try {
    await Promise.all([
      api('/config', 'POST', { key: 'stopLoss',   value: -(s.sl / 100) }),
      api('/config', 'POST', { key: 'takeProfit', value:   s.tp / 100  }),
    ]);
    if (statusEl) { statusEl.textContent = `✓ SL=${s.sl}% TP=${s.tp}% tersimpan`; statusEl.className = 'text-xs text-green-400 self-center'; }
    showToast(`Config diterapkan: SL=${s.sl}% TP=${s.tp}% (${s.pair})`, 'success');
  } catch (e) {
    if (statusEl) statusEl.textContent = 'Gagal: ' + e.message;
    showToast('Gagal apply: ' + e.message, 'error');
  }
}

async function learnAutoConfig(idx) {
  const s = _autoResults[idx];
  if (!s) return;
  // Re-run single backtest to get trades, then learn
  const learnStatus = document.getElementById('bt-auto-learn-status');
  learnStatus.textContent = `Learning ${s.pair} SL${s.sl} TP${s.tp}…`;
  try {
    const btRes = await api('/backtest', 'POST', {
      pair: s.pair, days: s.days, tf: s.tf,
      stop_loss: s.sl, take_profit: s.tp, min_score: s.minScore,
    });
    if (!btRes.ok) throw new Error(btRes.error);
    const learnRes = await api('/backtest/learn', 'POST', {
      pair: s.pair, trades: btRes.trades, stats: btRes.stats,
    });
    if (!learnRes.ok) throw new Error(learnRes.error);
    learnStatus.textContent = `✓ ${learnRes.signalEntriesAdded} sinyal dipelajari`;
    showToast(`Knowledge Base diperbarui dari ${s.pair}`, 'success');
  } catch (e) {
    learnStatus.textContent = 'Gagal: ' + e.message;
  }
}

async function learnAllTop() {
  const top5 = _autoResults.slice(0, 5);
  if (!top5.length) return;
  const learnStatus = document.getElementById('bt-auto-learn-status');
  learnStatus.textContent = 'Learning top 5…';
  let totalSignals = 0;
  for (const s of top5) {
    try {
      const btRes = await api('/backtest', 'POST', {
        pair: s.pair, days: s.days, tf: s.tf,
        stop_loss: s.sl, take_profit: s.tp, min_score: s.minScore,
      });
      if (!btRes.ok) continue;
      const learnRes = await api('/backtest/learn', 'POST', {
        pair: s.pair, trades: btRes.trades, stats: btRes.stats,
      });
      if (learnRes.ok) totalSignals += learnRes.signalEntriesAdded || 0;
    } catch { /* skip one, continue others */ }
  }
  learnStatus.textContent = `✓ ${totalSignals} sinyal dari top 5 dipelajari`;
  showToast(`Knowledge Base diperbarui dari ${top5.length} konfigurasi terbaik`, 'success');
}

// ─── Market Health ─────────────────────────────────────────────────────────────

async function refreshMarketHealth(force = false) {
  const bar = document.getElementById('market-health-bar');
  if (!bar) return;
  try {
    const res = await api('/market-health' + (force ? '?refresh=1' : ''));
    if (!res.ok || !res.data) return;
    renderMarketHealth(res.data);
  } catch { /* non-fatal */ }
}

function renderMarketHealth(h) {
  const bar = document.getElementById('market-health-bar');
  if (!bar) return;

  // State classes
  bar.classList.remove('hidden', 'mh-normal', 'mh-cautious', 'mh-pause');
  bar.classList.add('mh-' + h.action);

  const icons = { normal: '✓', cautious: '⚠', pause: '✕' };
  const labels = { normal: 'Pasar Normal', cautious: 'Pasar Cautious', pause: 'Pasar Buruk | Entry Ditahan' };

  document.getElementById('mh-icon').textContent = icons[h.action] || '?';
  document.getElementById('mh-action-label').textContent = labels[h.action] || h.action;
  document.getElementById('mh-reason').textContent = h.reason || '';

  const badge = document.getElementById('mh-score-badge');
  badge.textContent = `${h.score}/100`;

  // Components
  const compEl = document.getElementById('mh-components');
  if (compEl && h.components) {
    const c = h.components;
    const items = [
      { label: 'Breadth', val: `${c.breadth?.pct ?? '?'}%` },
      { label: `BTC/MA${c.btcTrend?.period ?? 50}`, val: c.btcTrend?.aboveMa50 === true ? '▲' : c.btcTrend?.aboveMa50 === false ? '▼' : '?' },
      { label: 'F&G', val: c.fearGreed?.value ?? '?' },
      { label: 'Bot WR', val: c.botPerform?.score != null ? Math.round(c.botPerform.score / 25 * 100) + '%' : '?' },
    ];
    compEl.innerHTML = items.map((it) =>
      `<div class="mh-component"><span class="mh-comp-label">${it.label}</span><span class="mh-comp-val">${it.val}</span></div>`
    ).join('<div style="width:1px;height:24px;background:#374151"></div>');
  }

  // Recovery hint untuk pause/cautious state | bantu user paham durasi
  const recoveryEl = document.getElementById('mh-recovery');
  if (recoveryEl) {
    // Helper: format jam pendek untuk display ("16/05 21:58" lokal WIB)
    const fmtTime = (iso) => {
      try {
        const d = new Date(iso);
        return d.toLocaleString('id-ID', { day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit' }).replace('.', ':');
      } catch { return iso; }
    };

    // Pause history block (selalu render kalau ada history, supaya user bisa lihat track record)
    let historyBlock = '';
    if (Array.isArray(h.recentPauses) && h.recentPauses.length) {
      const rows = h.recentPauses.map((p) =>
        `<div class="mh-pause-row">
          <span class="mh-pause-date">${fmtTime(p.startedAt)} → ${fmtTime(p.endedAt)}</span>
          <span class="mh-pause-dur">${p.durationStr}</span>
        </div>`
      ).join('');
      historyBlock = `
        <div class="mh-history-box">
          <div class="mh-history-title">📋 ${h.recentPauses.length} pause terakhir:</div>
          ${rows}
        </div>`;
    }

    if (h.action === 'pause' && h.pointsToCautious > 0) {
      // Current pause duration (live)
      const cp = h.currentPause;
      const currentDur = cp
        ? `<div class="mh-pause-live">⏱ Pause aktif sejak <strong>${fmtTime(cp.startedAt)}</strong> | sudah <strong>${cp.elapsedStr}</strong> berjalan</div>`
        : '';
      const hints = (h.recoveryHints || []).map((s) => `• ${s}`).join('<br>');
      recoveryEl.innerHTML = `
        <div class="mh-recovery-box">
          <div class="mh-recovery-title">⏳ Entry tetap ditahan sampai score ≥ 40 (butuh +${h.pointsToCautious} point)</div>
          ${currentDur}
          <div class="mh-recovery-meta">Recheck otomatis setiap ${h.recheckIntervalMinutes || 15} menit. Tidak ada durasi tetap, tergantung kondisi pasar.</div>
          ${hints ? `<div class="mh-recovery-hints"><strong>Komponen paling realistic naik:</strong><br>${hints}</div>` : ''}
        </div>
        ${historyBlock}`;
      recoveryEl.classList.remove('hidden');
    } else if (h.action === 'cautious' && h.pointsToNormal > 0) {
      // Score breakdown per komponen (masing-masing max 25)
      const c = h.components || {};
      const comps = [
        { label: 'Breadth pasar',  score: c.breadth?.score   ?? '?', max: 25, detail: c.breadth?.pct != null    ? `${c.breadth.pct}% pair bullish`                     : '' },
        { label: 'Tren BTC/MA50',  score: c.btcTrend?.score  ?? '?', max: 25, detail: c.btcTrend?.aboveMa50 != null ? (c.btcTrend.aboveMa50 ? '▲ di atas MA50' : '▼ di bawah MA50') + (c.btcTrend.deviationPct != null ? ` (${c.btcTrend.deviationPct > 0 ? '+' : ''}${c.btcTrend.deviationPct}%)` : '') : '' },
        { label: 'Fear & Greed',   score: c.fearGreed?.score ?? '?', max: 25, detail: c.fearGreed?.value != null ? `index ${c.fearGreed.value} (${c.fearGreed.signal || ''})` : '' },
        { label: 'Win Rate bot',   score: c.botPerform?.score ?? '?', max: 25, detail: c.botPerform?.recentTrades != null ? `${c.botPerform.recentTrades} trade terakhir`  : '' },
      ];
      const compRows = comps.map((cp) => {
        const pct = typeof cp.score === 'number' ? Math.round(cp.score / cp.max * 100) : 0;
        return `<div class="mh-comp-row">
          <span class="mh-comp-name">${cp.label}</span>
          <div class="mh-comp-bar-wrap"><div class="mh-comp-bar-fill" style="width:${pct}%"></div></div>
          <span class="mh-comp-pts">${cp.score}/${cp.max}</span>
          ${cp.detail ? `<span class="mh-comp-detail">${cp.detail}</span>` : ''}
        </div>`;
      }).join('');
      const hints = (h.recoveryHints || []).map((s) => `• ${s}`).join('<br>');
      recoveryEl.innerHTML = `
        <div class="mh-recovery-box mh-recovery-cautious">
          <div class="mh-recovery-title">⚠ Cautious mode | butuh +${h.pointsToNormal} point untuk Normal (score ≥ 65)</div>
          <div class="mh-recovery-meta">Bot tetap entry tapi lebih selektif. AI di-warn tentang kondisi pasar. Recheck otomatis setiap ${h.recheckIntervalMinutes || 15} menit.</div>
          <div class="mh-comp-breakdown">${compRows}</div>
          ${hints ? `<div class="mh-recovery-hints"><strong>Komponen paling realistis naik:</strong><br>${hints}</div>` : ''}
        </div>
        ${historyBlock}`;
      recoveryEl.classList.remove('hidden');
    } else if (historyBlock) {
      // Normal mode tapi tetap tampilkan history untuk reference
      recoveryEl.innerHTML = historyBlock;
      recoveryEl.classList.remove('hidden');
    } else {
      recoveryEl.classList.add('hidden');
      recoveryEl.innerHTML = '';
    }
  }
}
