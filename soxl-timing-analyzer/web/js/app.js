/**
 * SOXL ETF 타이밍 분석기 메인 UI 컨트롤러 (v2.0)
 * - 라이브 로컬 서버 / HTTPS 터널 / 정적 PWA(snapshot.json) / 오프라인 HTML 자동 판별
 * - QR 코드 생성, Windows 방화벽 진단, QuickLook 차트 PNG 내장 스냅샷 저장
 * - 데이터 신뢰도·신선도 경고, 레짐별 성과 & Walk-Forward(IS/OOS) 검증, 바이낸스 물타기 선청산 경고
 */
(function () {
  'use strict';

  // Hide QuickLook JS-disabled notice & static fallback chart images immediately once JS runs
  const qlBanner = document.getElementById('quicklookBanner');
  if (qlBanner) qlBanner.classList.add('hidden');
  document.querySelectorAll('[data-quicklook-img]').forEach(el => el.remove());

  const LS_KEY = 'soxl_analyzer_state_v2';
  const LEGACY_LS_KEY = 'soxl_analyzer_state_v1';

  const state = {
    runtimeMode: 'live', // 'live' | 'static-pwa' | 'offline-file'
    rawPayload: null,
    analysis: null,
    btResult: null,
    activeTab: 'signal',
    dataRange: '10y',
    chartTimeframe: '1d',
    chartSpan: 126,
    chartIntradaySpan: 130,
    chartBinanceSpan: 288,
    intradayPayload: null,
    intradayAnalysis: null,
    isIntradayFetching: false,
    intradaySupported: true,
    binanceIntradayPayload: null,
    binanceIntradayAnalysis: null,
    isBinanceIntradayFetching: false,
    binanceQuote: null,
    binanceHybridSupported: true,
    chartOpts: { chartType: 'candle', showBB: true, showSMA: true, showMarkers: true, subMode: 'rsi' },
    btYears: 5,
    btLogScale: false,
    btPresetId: 'balanced',
    btConfig: Object.assign({}, window.SOXLBacktest.PRESETS.balanced),
    mm: {
      totalBudgetUsd: 10000,
      fxRate: 1380,
      tranches: 5,
      weightMode: 'pyramid',
      stepDropPct: 7.5,
      currentShares: 0,
      currentAvgPrice: 0,
      atrStopMult: 2.5,
      atrTrailMult: 2.6,
      tp1Pct: 16,
      tp2Pct: 30
    },
    lev: {
      side: 'LONG',
      marginMode: 'ISOLATED',
      mmrMode: 'auto_alt',
      leverage: 10,
      entryPrice: 30,
      marginUsdt: 1000,
      walletBalance: 3000,
      extraMargin: 0,
      tpPrice: 34.5,
      slPrice: 27.9,
      mmrPct: 0.5,
      feePct: 0.05,
      dcaStepPct: 5,
      userCustomizedPrice: false
    },
    lanUrls: [],
    firewallRulePresent: null,
    serverVersion: null,
    autoRefreshEnabled: true,
    autoRefreshIntervalSec: 60,
    nextRefreshAt: 0,
    isLiveFetching: false,
    liveQuoteSupported: true,
    lastSyncTimeText: '',
    lastSyncError: false,
    lastSoxlPrice: null,
    marketSession: 'CLOSED',
    marketSessionLabel: '장마감',
    extQuote: null,
    newsPayload: null,
    newsCategory: 'all',
    newsLang: 'all',
    isNewsFetching: false,
    newsSupported: true,
    newsRefreshIntervalSec: 3600,
    nextNewsRefreshAt: 0
  };

  let priceChart = null;
  let autoRefreshTicker = null;
  let priceFlashTimer = null;

  function $(id) { return document.getElementById(id); }
  function fmt(v, d = 2) { return (v === null || v === undefined || !Number.isFinite(v)) ? '-' : v.toFixed(d); }
  function fmtPct(v, d = 1) {
    if (v === null || v === undefined || !Number.isFinite(v)) return '-';
    return `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`;
  }
  function fmtUsd(v) {
    if (v === null || v === undefined || !Number.isFinite(v)) return '-';
    return '$' + Math.round(v).toLocaleString('en-US');
  }
  function fmtKrw(v) {
    if (v === null || v === undefined || !Number.isFinite(v)) return '-';
    return '₩' + Math.round(v).toLocaleString('ko-KR');
  }
  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    const isSecure = window.location.protocol === 'https:' ||
      window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1';
    if (!isSecure) return;
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  function loadSavedSettings() {
    try {
      const raw = localStorage.getItem(LS_KEY) || localStorage.getItem(LEGACY_LS_KEY) || '{}';
      const saved = JSON.parse(raw);
      if (saved.mm) Object.assign(state.mm, saved.mm);
      if (saved.lev) {
        Object.assign(state.lev, saved.lev);
        // Migrate legacy BTC 90000 default smoothly to SOXL auto-sync
        if (!saved.lev.userCustomizedPrice && state.lev.entryPrice === 90000) {
          state.lev.userCustomizedPrice = false;
        }
      }
      if (saved.btConfig) Object.assign(state.btConfig, saved.btConfig);
      if (saved.btYears) state.btYears = saved.btYears;
      if (typeof saved.autoRefreshEnabled === 'boolean') {
        state.autoRefreshEnabled = saved.autoRefreshEnabled;
      }
    } catch {}
  }

  function saveSettings() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({
        mm: state.mm,
        lev: state.lev,
        btConfig: state.btConfig,
        btYears: state.btYears,
        autoRefreshEnabled: state.autoRefreshEnabled
      }));
    } catch {}
  }

  function showWarning(msg) {
    const b = $('warningBanner');
    if (!msg) { b.classList.add('hidden'); return; }
    $('warningText').textContent = msg;
    b.classList.remove('hidden');
  }

  function switchTab(tabId) {
    state.activeTab = tabId;
    document.querySelectorAll('.tab-panel').forEach(el => {
      el.classList.toggle('hidden', el.id !== 'tab-' + tabId);
    });
    document.querySelectorAll('[data-tab]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === tabId);
    });

    if (tabId === 'chart') {
      requestAnimationFrame(() => {
        renderPriceChart();
        if (priceChart && priceChart.resize) priceChart.resize();
      });
    }
    if (tabId === 'backtest') {
      renderBacktestTab();
      requestAnimationFrame(() => renderBacktestCharts());
    }
    if (tabId === 'leverage') renderLeverageTab();
  }

  async function fetchHealth() {
    if (window.location.protocol === 'file:') {
      state.runtimeMode = 'offline-file';
      state.liveQuoteSupported = false;
      state.intradaySupported = false;
      state.newsSupported = false;
      return;
    }
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 3500);
      const r = await fetch('/api/health', { cache: 'no-store', signal: ctrl.signal });
      clearTimeout(t);
      if (!r.ok) {
        state.runtimeMode = 'static-pwa';
        state.liveQuoteSupported = false;
        state.intradaySupported = false;
        state.newsSupported = false;
        return;
      }
      const d = await r.json();
      state.runtimeMode = 'live';
      if (d.lanUrls) state.lanUrls = d.lanUrls;
      state.firewallRulePresent = (typeof d.firewallRulePresent === 'boolean') ? d.firewallRulePresent : null;
      state.serverVersion = d.serverVersion || '1.0';
      state.liveQuoteSupported = Boolean(d.liveQuoteSupported);
      state.intradaySupported = Boolean(d.intradaySupported);
      state.newsSupported = Boolean(d.newsSupported);
      state.binanceHybridSupported = Boolean(d.binanceHybridSupported);
    } catch {
      state.runtimeMode = 'static-pwa';
      state.liveQuoteSupported = false;
      state.intradaySupported = false;
      state.newsSupported = false;
    }
  }

  function extractTimeText(tsStr) {
    if (!tsStr) {
      const now = new Date();
      return now.toTimeString().slice(0, 8);
    }
    const m = String(tsStr).match(/(\d{2}:\d{2}:\d{2})/);
    return m ? m[1] : String(tsStr);
  }

  function flashLiveQuoteBox(direction) {
    const box = document.querySelector('.live-quote');
    if (!box) return;
    box.classList.remove('flash-up', 'flash-down');
    if (!direction) return;
    void box.offsetWidth;
    box.classList.add(direction > 0 ? 'flash-up' : 'flash-down');
    clearTimeout(priceFlashTimer);
    priceFlashTimer = setTimeout(() => {
      box.classList.remove('flash-up', 'flash-down');
    }, 950);
  }

  function scheduleNextAutoRefresh() {
    state.nextRefreshAt = Date.now() + state.autoRefreshIntervalSec * 1000;
    updateAutoRefreshUI();
  }

  function updateAutoRefreshUI() {
    const btn = $('btnAutoRefresh');
    const txt = $('autoRefreshText');
    if (!btn || !txt) return;

    if (state.runtimeMode === 'offline-file') {
      btn.className = 'btn btn-sm btn-live';
      btn.disabled = true;
      txt.textContent = '오프라인 스냅샷';
      return;
    }

    if (state.runtimeMode === 'static-pwa') {
      btn.className = 'btn btn-sm btn-live';
      btn.disabled = true;
      txt.textContent = '정적 PWA 스냅샷';
      return;
    }

    btn.disabled = false;
    if (state.rawPayload && state.rawPayload.range === 'csv') {
      btn.className = 'btn btn-sm btn-live';
      txt.textContent = 'CSV 모드';
      return;
    }

    if (state.isLiveFetching) {
      btn.className = 'btn btn-sm btn-live syncing';
      txt.textContent = '갱신 중...';
      return;
    }

    if (!state.autoRefreshEnabled) {
      btn.className = 'btn btn-sm btn-live';
      txt.textContent = '자동갱신 OFF';
      return;
    }

    const remainSec = Math.max(0, Math.ceil((state.nextRefreshAt - Date.now()) / 1000));
    if (state.lastSyncError) {
      btn.className = 'btn btn-sm btn-live error';
      txt.textContent = `재시도 ${remainSec}초`;
    } else {
      btn.className = 'btn btn-sm btn-live active';
      txt.textContent = `자동갱신 ${remainSec}초`;
    }
  }

  function mergeSeriesRecentBars(targetSeries, liveQuote) {
    if (!targetSeries || !Array.isArray(targetSeries.bars) || !liveQuote) return false;
    const recent = Array.isArray(liveQuote.recentBars) ? liveQuote.recentBars : [];
    let changed = false;

    for (const rb of recent) {
      if (!rb || !rb.d || !Number.isFinite(Number(rb.c)) || Number(rb.c) <= 0) continue;
      const cleanBar = {
        d: String(rb.d),
        o: Number(rb.o),
        h: Number(rb.h),
        l: Number(rb.l),
        c: Number(rb.c),
        rc: Number(rb.rc ?? rb.c),
        v: Number(rb.v || 0)
      };

      const bars = targetSeries.bars;
      const lastIdx = bars.length - 1;
      if (lastIdx < 0 || cleanBar.d > bars[lastIdx].d) {
        bars.push(cleanBar);
        changed = true;
      } else {
        const searchStart = Math.max(0, bars.length - 10);
        for (let i = lastIdx; i >= searchStart; i--) {
          if (bars[i].d === cleanBar.d) {
            const old = bars[i];
            if (old.c !== cleanBar.c || old.h !== cleanBar.h || old.l !== cleanBar.l || old.v !== cleanBar.v) {
              bars[i] = cleanBar;
              changed = true;
            }
            break;
          }
        }
      }
    }

    if (Number.isFinite(Number(liveQuote.regularMarketPrice)) && Number(liveQuote.regularMarketPrice) > 0) {
      targetSeries.regularMarketPrice = Number(liveQuote.regularMarketPrice);
    }
    if (Number.isFinite(Number(liveQuote.previousClose)) && Number(liveQuote.previousClose) > 0) {
      targetSeries.previousClose = Number(liveQuote.previousClose);
    }
    return changed;
  }

  function applyLiveQuotePayload(livePayload) {
    if (!state.rawPayload || !state.rawPayload.series || !livePayload || !livePayload.quotes) return;

    const prevPrice = state.analysis && state.analysis.latest ? state.analysis.latest.c : state.lastSoxlPrice;
    const quotes = livePayload.quotes;
    for (const key of Object.keys(quotes)) {
      if (state.rawPayload.series[key]) {
        mergeSeriesRecentBars(state.rawPayload.series[key], quotes[key]);
      }
    }

    state.rawPayload.fetchedAt = livePayload.fetchedAt || state.rawPayload.fetchedAt;
    state.lastSyncTimeText = extractTimeText(livePayload.fetchedAt);
    state.lastSyncError = false;
    state.marketSession = livePayload.marketSession || 'CLOSED';
    state.marketSessionLabel = livePayload.marketSessionLabel || '장마감';
    if (livePayload.binance) {
      state.binanceQuote = livePayload.binance;
    }

    const soxlQ = quotes.SOXL;
    if (soxlQ && Number.isFinite(Number(soxlQ.extPrice)) && Number(soxlQ.extPrice) > 0 && soxlQ.extSession) {
      const baseP = Number(soxlQ.regularMarketPrice) || (state.analysis ? state.analysis.latest.c : 0);
      const extP = Number(soxlQ.extPrice);
      const extChgPct = baseP > 0 ? ((extP / baseP) - 1) * 100 : null;
      state.extQuote = {
        price: extP,
        time: soxlQ.extTime || null,
        session: soxlQ.extSession,
        changePct: extChgPct
      };
    } else {
      state.extQuote = null;
    }

    state.analysis = window.SOXLIndicators.analyzeMarketData(state.rawPayload, { isIntraday: false });
    const newPrice = state.analysis.latest ? state.analysis.latest.c : null;
    if (prevPrice !== null && newPrice !== null && newPrice !== prevPrice) {
      flashLiveQuoteBox(newPrice > prevPrice ? 1 : -1);
    }
    state.lastSoxlPrice = newPrice;

    runAndRenderAll(true);
  }

  async function refreshLiveQuote(force = false, silent = true) {
    if (state.runtimeMode !== 'live') {
      if (!silent) await loadMarketData(true);
      return;
    }
    if (state.isLiveFetching) return;
    if (silent && state.rawPayload && state.rawPayload.range === 'csv') return;

    if (!state.rawPayload || state.rawPayload.isDemo || !state.rawPayload.series || !state.rawPayload.series.SOXL || state.rawPayload.range === 'csv') {
      await loadMarketData(true);
      return;
    }

    const btn = $('btnRefresh');
    state.isLiveFetching = true;
    if (!silent && btn) {
      btn.disabled = true;
      btn.textContent = '⏳ 갱신...';
    }
    updateAutoRefreshUI();

    try {
      if (state.liveQuoteSupported) {
        const url = `/api/live-quote?force=${force ? '1' : '0'}&_t=${Date.now()}`;
        const resp = await fetch(url, { cache: 'no-store' });
        if (resp.status === 404) {
          state.liveQuoteSupported = false;
        } else if (resp.ok) {
          const livePayload = await resp.json();
          if (livePayload && livePayload.ok && livePayload.quotes && livePayload.quotes.SOXL) {
            applyLiveQuotePayload(livePayload);
            if (!silent) showWarning('');
            if (state.chartTimeframe === '15m' && state.intradaySupported) {
              loadIntradayData(force, true);
            } else if (state.chartTimeframe === '15m_binance' && state.binanceHybridSupported) {
              loadBinanceIntradayData(force, true);
            }
            return;
          }
          throw new Error((livePayload && livePayload.error) || '실시간 시세 응답이 비어 있습니다.');
        } else {
          throw new Error(`HTTP ${resp.status}`);
        }
      }

      const fallbackUrl = `/api/market-data?range=${encodeURIComponent(state.dataRange)}&refresh=1&_t=${Date.now()}`;
      const fResp = await fetch(fallbackUrl, { cache: 'no-store' });
      const fPayload = await fResp.json();
      if (fPayload && fPayload.ok && fPayload.series && fPayload.series.SOXL) {
        const prevPrice = state.analysis && state.analysis.latest ? state.analysis.latest.c : state.lastSoxlPrice;
        state.lastSyncTimeText = extractTimeText(fPayload.fetchedAt);
        state.lastSyncError = false;
        applyPayload(fPayload, true);
        const newPrice = state.analysis && state.analysis.latest ? state.analysis.latest.c : null;
        if (prevPrice !== null && newPrice !== null && newPrice !== prevPrice) {
          flashLiveQuoteBox(newPrice > prevPrice ? 1 : -1);
        }
        state.lastSoxlPrice = newPrice;
      } else {
        throw new Error((fPayload && fPayload.error) || '시세 갱신 실패');
      }
    } catch (e) {
      state.lastSyncError = true;
      if (!silent) {
        showWarning('실시간 시세 갱신 실패: 기존 데이터를 유지하며 다음 1분 주기에 재시도합니다. (' + e.message + ')');
      }
    } finally {
      state.isLiveFetching = false;
      if (!silent && btn) {
        btn.disabled = false;
        btn.textContent = '🔄 갱신';
      }
      scheduleNextAutoRefresh();
    }
  }

  function scheduleNextNewsRefresh() {
    state.nextNewsRefreshAt = Date.now() + state.newsRefreshIntervalSec * 1000;
    updateNewsMetaUI();
  }

  function updateNewsMetaUI() {
    const metaEl = $('newsMetaText');
    if (!metaEl) return;
    if (state.runtimeMode !== 'live') {
      metaEl.textContent = state.newsPayload && state.newsPayload.fetchedAt
        ? `스냅샷 ${extractTimeText(state.newsPayload.fetchedAt)}`
        : '스냅샷 모드';
      return;
    }
    if (state.isNewsFetching) {
      metaEl.textContent = '최신 뉴스 검색 중...';
      return;
    }
    const remainMin = Math.max(0, Math.ceil((state.nextNewsRefreshAt - Date.now()) / 60000));
    const syncStr = state.newsPayload && state.newsPayload.fetchedAt
      ? `갱신 ${extractTimeText(state.newsPayload.fetchedAt)}`
      : '대기';
    metaEl.textContent = `${syncStr} · 다음 자동검색 ${remainMin}분 후`;
  }

  async function loadNewsData(force = false, silent = false) {
    const btn = $('btnRefreshNews');
    if (state.runtimeMode === 'offline-file') {
      const embNews = $('embeddedNewsData');
      if (embNews && embNews.textContent.trim()) {
        try {
          state.newsPayload = JSON.parse(embNews.textContent);
        } catch {}
      }
      renderNewsSection();
      updateNewsMetaUI();
      return;
    }

    if (state.runtimeMode === 'static-pwa') {
      try {
        const r = await fetch('./data/news.json?_t=' + Date.now(), { cache: 'no-store' });
        if (r.ok) state.newsPayload = await r.json();
      } catch {}
      renderNewsSection();
      updateNewsMetaUI();
      return;
    }

    if (state.isNewsFetching) return;
    state.isNewsFetching = true;
    if (btn && !silent) {
      btn.disabled = true;
      btn.textContent = '⏳ 검색 중...';
    }
    updateNewsMetaUI();

    try {
      const url = `/api/news?force=${force ? '1' : '0'}&_t=${Date.now()}`;
      const resp = await fetch(url, { cache: 'no-store' });
      if (resp.status === 404) {
        state.newsSupported = false;
        throw new Error('서버를 재시작해 최신 뉴스 API를 활성화해 주세요.');
      }
      const data = await resp.json();
      if (data && data.ok && Array.isArray(data.items)) {
        state.newsPayload = data;
        renderNewsSection();
      } else {
        throw new Error((data && data.error) || '뉴스를 불러오지 못했습니다.');
      }
    } catch (e) {
      if (!state.newsPayload) {
        const list = $('newsList');
        if (list) {
          list.innerHTML = `<div class="muted" style="font-size:13px;padding:10px 0;">⚠️ ${escapeHtml(e.message)}</div>`;
        }
        const sumEl = $('newsSentimentSummary');
        if (sumEl) {
          sumEl.className = 'pill pill-amber';
          sumEl.textContent = '조회 대기';
        }
      }
    } finally {
      state.isNewsFetching = false;
      if (btn && !silent) {
        btn.disabled = false;
        btn.textContent = '🔄 뉴스 갱신';
      }
      scheduleNextNewsRefresh();
    }
  }

  function renderNewsSection() {
    const list = $('newsList');
    const sumEl = $('newsSentimentSummary');
    if (!list) return;

    const payload = state.newsPayload;
    if (!payload || !Array.isArray(payload.items) || payload.items.length === 0) {
      list.innerHTML = '<div class="muted" style="font-size:13px;padding:12px 0;">표시할 뉴스가 없습니다. 우측 "뉴스 갱신" 버튼을 눌러 검색해 보세요.</div>';
      if (sumEl) {
        sumEl.className = 'pill pill-blue';
        sumEl.textContent = '뉴스 없음';
      }
      return;
    }

    const s = payload.summary || { total: payload.items.length, positive: 0, negative: 0, neutral: 0 };
    if (sumEl) {
      const toneCls = s.positive > s.negative ? 'pill-green' : (s.negative > s.positive ? 'pill-red' : 'pill-blue');
      sumEl.className = 'pill ' + toneCls;
      sumEl.textContent = `총 ${s.total}건 · 호재 ${s.positive} · 악재 ${s.negative}`;
    }

    const filtered = payload.items.filter(it => {
      if (state.newsCategory !== 'all' && it.category !== state.newsCategory) return false;
      if (state.newsLang !== 'all' && it.lang !== state.newsLang) return false;
      return true;
    });

    if (filtered.length === 0) {
      list.innerHTML = '<div class="muted" style="font-size:13px;padding:12px 0;">선택한 카테고리·언어 조건에 해당하는 최신 뉴스가 없습니다.</div>';
      return;
    }

    const catClsMap = { semi: 'pill-blue', ai: 'pill-green', bond: 'pill-amber', macro: 'pill-red' };
    list.innerHTML = filtered.map(it => {
      const sentCls = it.sentiment === 'positive' ? 'pill-green' : (it.sentiment === 'negative' ? 'pill-red' : 'pill-blue');
      const catCls = catClsMap[it.category] || 'pill-blue';
      const safeUrl = /^https?:\/\//i.test(it.link || '') ? it.link : '#';
      return `
        <a class="news-item ${escapeHtml(it.sentiment || 'neutral')}" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">
          <div class="news-item-top">
            <div class="news-badges">
              <span class="pill ${catCls}">${escapeHtml(it.categoryLabel || it.category)}</span>
              <span class="pill ${sentCls}">${escapeHtml(it.sentimentLabel || '속보')}</span>
              ${it.lang === 'en' ? '<span class="pill" style="background:rgba(148,163,184,0.14);color:#cbd5e1;">EN</span>' : ''}
            </div>
            <span class="muted num" style="font-size:11.5px;">${escapeHtml(it.pubTime || '')}</span>
          </div>
          <div class="news-title">${escapeHtml(it.title)}</div>
          <div class="news-meta">
            <span>${escapeHtml(it.source || '')}</span>
            <span class="info">원문 보기 ↗</span>
          </div>
        </a>
      `;
    }).join('');
  }

  async function loadIntradayData(force = false, silent = false) {
    const bar = $('intradayStatusBar');
    if (state.runtimeMode === 'static-pwa') {
      if (state.isIntradayFetching) return;
      state.isIntradayFetching = true;
      try {
        const resp = await fetch('./data/intraday.json?_t=' + Date.now(), { cache: 'no-store' });
        if (resp.ok) {
          const payload = await resp.json();
          if (payload && payload.ok && payload.series && payload.series.SOXL && payload.series.SOXL.bars && payload.series.SOXL.bars.length) {
            state.intradayPayload = payload;
            state.intradayAnalysis = window.SOXLIndicators.analyzeMarketData(payload, { isIntraday: true, interval: '15m', source: 'yahoo' });
            if (state.activeTab === 'chart' && state.chartTimeframe === '15m') renderPriceChart();
            return;
          }
        }
        if (bar) {
          bar.classList.remove('hidden');
          bar.textContent = '⚠️ 15분봉 정적 스냅샷(data/intraday.json)이 아직 생성되지 않았습니다.';
        }
      } catch {
        if (bar) {
          bar.classList.remove('hidden');
          bar.textContent = '⚠️ 15분봉 스냅샷을 불러오지 못했습니다.';
        }
      } finally {
        state.isIntradayFetching = false;
      }
      return;
    }
    if (state.runtimeMode !== 'live') {
      if (bar) {
        bar.classList.remove('hidden');
        bar.textContent = '⚠️ 15분봉 실시간 차트는 로컬 서버, HTTPS 터널 또는 GitHub Pages 연결 시 조회할 수 있습니다.';
      }
      return;
    }
    if (state.isIntradayFetching) return;
    state.isIntradayFetching = true;
    if (bar && !silent) {
      bar.classList.remove('hidden');
      bar.textContent = '⏳ SOXL · SOXX · VIX 15분봉 실시간 데이터를 불러오는 중...';
    }

    try {
      const url = `/api/intraday?interval=15m&range=60d&force=${force ? '1' : '0'}&_t=${Date.now()}`;
      const resp = await fetch(url, { cache: 'no-store' });
      if (resp.status === 404) {
        state.intradaySupported = false;
        throw new Error('서버를 재시작해야 15분봉 API를 사용할 수 있습니다.');
      }
      const payload = await resp.json();
      if (payload && payload.ok && payload.series && payload.series.SOXL && payload.series.SOXL.bars && payload.series.SOXL.bars.length) {
        state.intradayPayload = payload;
        state.intradayAnalysis = window.SOXLIndicators.analyzeMarketData(payload, { isIntraday: true, interval: '15m', source: 'yahoo' });
        if (state.activeTab === 'chart' && state.chartTimeframe === '15m') {
          renderPriceChart();
        }
      } else {
        throw new Error((payload && payload.error) || '15분봉 데이터를 가져오지 못했습니다.');
      }
    } catch (e) {
      if (bar) {
        bar.classList.remove('hidden');
        bar.textContent = '⚠️ 15분봉 조회 실패: ' + e.message;
      }
    } finally {
      state.isIntradayFetching = false;
    }
  }

  async function loadBinanceIntradayData(force = false, silent = false) {
    if (state.runtimeMode !== 'live') {
      const bar = $('intradayStatusBar');
      if (bar) {
        bar.classList.remove('hidden');
        bar.textContent = '⚠️ 바이낸스 24H 15분봉 차트는 실시간 서버 연결 시 조회할 수 있습니다.';
      }
      return;
    }
    if (state.isBinanceIntradayFetching) return;
    state.isBinanceIntradayFetching = true;
    const bar = $('intradayStatusBar');
    if (bar && !silent) {
      bar.classList.remove('hidden');
      bar.textContent = '⏳ 바이낸스 SOXLUSDT 24시간 15분봉 실시간 데이터를 불러오는 중...';
    }

    try {
      const url = `/api/intraday?source=binance&interval=15m&force=${force ? '1' : '0'}&_t=${Date.now()}`;
      const resp = await fetch(url, { cache: 'no-store' });
      const payload = await resp.json();
      if (payload && payload.ok && payload.series && payload.series.SOXL && payload.series.SOXL.bars && payload.series.SOXL.bars.length) {
        state.binanceIntradayPayload = payload;
        state.binanceIntradayAnalysis = window.SOXLIndicators.analyzeMarketData(payload, { isIntraday: true, interval: '15m', source: 'binance' });
        if (payload.binance) state.binanceQuote = payload.binance;
        renderHeader();
        if (state.activeTab === 'leverage') renderLeverageTab();
        if (state.activeTab === 'chart' && state.chartTimeframe === '15m_binance') {
          renderPriceChart();
        }
      } else {
        const reason = (payload && payload.error) || '바이낸스 15분봉 데이터를 가져오지 못했습니다.';
        if (payload && payload.blocked) {
          state.binanceQuote = { ok: false, blocked: true, status: 'blocked', reason };
          renderHeader();
          if (state.activeTab === 'leverage') renderLeverageTab();
          showWarning('현재 네트워크 방화벽에서 바이낸스 접속이 차단되어 Yahoo 15분봉으로 자동 전환합니다.');
          state.chartTimeframe = '15m';
          const tfGrp = $('chartTfGroup');
          if (tfGrp) {
            tfGrp.querySelectorAll('[data-tf]').forEach(b => b.classList.toggle('active', b.dataset.tf === '15m'));
          }
          renderPriceChart();
          return;
        }
        throw new Error(reason);
      }
    } catch (e) {
      if (bar) {
        bar.classList.remove('hidden');
        bar.textContent = '⚠️ 바이낸스 15분봉 조회 실패: ' + e.message;
      }
    } finally {
      state.isBinanceIntradayFetching = false;
    }
  }

  function startAutoRefreshTicker() {
    if (autoRefreshTicker) clearInterval(autoRefreshTicker);
    scheduleNextAutoRefresh();
    scheduleNextNewsRefresh();

    autoRefreshTicker = setInterval(() => {
      updateAutoRefreshUI();
      updateNewsMetaUI();
      if (state.runtimeMode !== 'live') return;

      const now = Date.now();
      if (state.autoRefreshEnabled && !state.isLiveFetching) {
        if (!(state.rawPayload && state.rawPayload.range === 'csv') && now >= state.nextRefreshAt) {
          refreshLiveQuote(false, true);
        }
      }
      if (state.newsSupported && !state.isNewsFetching && state.nextNewsRefreshAt > 0 && now >= state.nextNewsRefreshAt) {
        loadNewsData(true, true);
      }
    }, 1000);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        updateAutoRefreshUI();
        updateNewsMetaUI();
        if (state.runtimeMode === 'live') {
          const now = Date.now();
          if (state.autoRefreshEnabled && !state.isLiveFetching && state.rawPayload && state.rawPayload.range !== 'csv' && now >= state.nextRefreshAt) {
            refreshLiveQuote(false, true);
          }
          if (state.newsSupported && !state.isNewsFetching && state.nextNewsRefreshAt > 0 && now >= state.nextNewsRefreshAt) {
            loadNewsData(true, true);
          }
        }
      }
    });
  }

  async function loadMarketData(forceRefresh = false) {
    const btn = $('btnRefresh');
    btn.disabled = true;
    btn.textContent = '⏳ 조회...';
    state.isLiveFetching = true;
    updateAutoRefreshUI();

    const embeddedEl = $('embeddedMarketData');

    // 1. Offline file:// mode -> use embedded snapshot first
    if (!forceRefresh && state.runtimeMode === 'offline-file' && embeddedEl && embeddedEl.textContent.trim()) {
      try {
        const parsed = JSON.parse(embeddedEl.textContent);
        if (parsed && parsed.series && parsed.series.SOXL) {
          applyPayload(parsed);
          state.isLiveFetching = false;
          btn.disabled = false;
          btn.textContent = '🔄 갱신';
          updateAutoRefreshUI();
          return;
        }
      } catch {}
    }

    // 2. Live server mode
    if (state.runtimeMode === 'live') {
      try {
        const url = `/api/market-data?range=${encodeURIComponent(state.dataRange)}&refresh=${forceRefresh ? '1' : '0'}&_t=${Date.now()}`;
        const resp = await fetch(url, { cache: 'no-store' });
        const payload = await resp.json();
        if (payload && payload.ok && payload.series && payload.series.SOXL) {
          state.lastSyncTimeText = extractTimeText(payload.fetchedAt);
          state.lastSyncError = false;
          applyPayload(payload);
          state.isLiveFetching = false;
          btn.disabled = false;
          btn.textContent = '🔄 갱신';
          scheduleNextAutoRefresh();
          if (state.liveQuoteSupported) {
            refreshLiveQuote(forceRefresh, true);
          }
          return;
        }
        showWarning((payload && payload.error) || '시세 데이터를 가져오지 못해 오프라인 데모 모드로 전환했습니다.');
      } catch {
        showWarning('로컬 서버 시세 조회 실패 — 오프라인 데모 데이터가 표시됩니다. CSV 업로드로 최신 데이터를 반영할 수 있습니다.');
      }
    } else if (state.runtimeMode === 'static-pwa') {
      // 3. Static PWA mode (GitHub Pages / Cloudflare Pages) -> fetch ./data/snapshot.json
      try {
        const resp = await fetch('./data/snapshot.json?_t=' + Date.now(), { cache: 'no-store' });
        if (resp.ok) {
          const payload = await resp.json();
          if (payload && payload.series && payload.series.SOXL) {
            state.lastSyncTimeText = extractTimeText(payload.fetchedAt);
            applyPayload(payload);
            state.isLiveFetching = false;
            btn.disabled = false;
            btn.textContent = '🔄 갱신';
            updateAutoRefreshUI();
            return;
          }
        }
      } catch {}
    }

    // 4. Fallback to embedded snapshot or demo generator
    if (!state.rawPayload) {
      if (embeddedEl && embeddedEl.textContent.trim()) {
        try {
          applyPayload(JSON.parse(embeddedEl.textContent));
          state.isLiveFetching = false;
          btn.disabled = false;
          btn.textContent = '🔄 갱신';
          updateAutoRefreshUI();
          return;
        } catch {}
      }
      applyPayload(window.SOXLIndicators.generateFallbackDemoData());
    }

    state.isLiveFetching = false;
    btn.disabled = false;
    btn.textContent = '🔄 갱신';
    scheduleNextAutoRefresh();
  }

  function applyPayload(payload, isLiveUpdate = false) {
    state.rawPayload = payload;
    state.analysis = window.SOXLIndicators.analyzeMarketData(payload, { isIntraday: false });
    if (state.analysis && state.analysis.latest) {
      const p = state.analysis.latest.c;
      state.lastSoxlPrice = p;
      // Sync Binance Leverage Calculator default entry price to actual SOXL price unless user customized it!
      if (!state.lev.userCustomizedPrice && Number.isFinite(p) && p > 0) {
        state.lev.entryPrice = +p.toFixed(2);
        state.lev.tpPrice = +(p * (state.lev.side === 'LONG' ? 1.15 : 0.85)).toFixed(2);
        state.lev.slPrice = +(p * (state.lev.side === 'LONG' ? 0.93 : 1.07)).toFixed(2);
        syncLeverageInputsFromState();
      }
    }

    const meta = state.analysis ? state.analysis.meta : null;
    if (payload.isDemo) {
      showWarning('현재 오프라인 데모 시뮬레이션 데이터가 표시되고 있습니다. 인터넷 연결 후 "갱신"을 누르거나 CSV 파일을 업로드해 주세요.');
    } else if (meta && meta.isStale) {
      showWarning(`⚠️ 마지막 거래일(${meta.endDate})로부터 ${meta.ageDays}일이 경과한 오래된 스냅샷입니다. 최신 매매 판단 전 반드시 "갱신"을 눌러 주세요.`);
    } else if (payload.warnings && payload.warnings.length > 0) {
      showWarning('일부 보조 지표 조회 경고: ' + payload.warnings.slice(0, 2).join(' / '));
    } else {
      showWarning('');
    }

    runAndRenderAll(isLiveUpdate);
  }

  function runAndRenderAll(isLiveUpdate = false) {
    if (!state.analysis) return;
    try {
      state.btResult = window.SOXLBacktest.runBacktest(state.analysis.records, state.btConfig, state.btYears);
    } catch {
      state.btResult = null;
    }

    renderHeader();
    renderSignalTab();
    if (!isLiveUpdate || state.activeTab === 'chart') renderPriceChart();
    if (!isLiveUpdate || state.activeTab === 'backtest') renderBacktestTab();
    renderMoneyTab();
    if (!isLiveUpdate || state.activeTab === 'leverage') renderLeverageTab();
  }

  function renderHeader() {
    const rec = state.analysis.latest;
    const meta = state.analysis.meta;

    $('livePrice').textContent = '$' + fmt(rec.c, 2);
    const chgEl = $('liveChg');
    chgEl.textContent = fmtPct(rec.dayRet, 2);
    chgEl.className = 'live-chg num ' + (rec.dayRet >= 0 ? 'pos' : 'neg');

    const sessEl = $('marketSessionBadge');
    if (sessEl) {
      const sessClsMap = {
        REGULAR: 'session-regular',
        PRE: 'session-pre',
        POST: 'session-post',
        CLOSED: 'session-closed'
      };
      sessEl.textContent = state.marketSessionLabel || '장마감';
      sessEl.className = 'session-badge ' + (sessClsMap[state.marketSession] || 'session-closed');
    }

    const extEl = $('extQuoteText');
    if (extEl) {
      if (state.extQuote && Number.isFinite(state.extQuote.price)) {
        const prefix = state.extQuote.session === 'PRE' ? '프리' : '애프터';
        const chgStr = state.extQuote.changePct !== null ? ` (${fmtPct(state.extQuote.changePct, 2)})` : '';
        extEl.textContent = `${prefix} $${fmt(state.extQuote.price, 2)}${chgStr}`;
        extEl.className = 'ext-quote num ' + ((state.extQuote.changePct ?? 0) >= 0 ? 'pos' : 'neg');
      } else {
        extEl.className = 'ext-quote num hidden';
        extEl.textContent = '';
      }
    }

    const binEl = $('binanceQuoteBadge');
    if (binEl) {
      const bq = state.binanceQuote;
      if (bq && bq.ok && Number.isFinite(Number(bq.lastPrice))) {
        const bp = Number(bq.lastPrice);
        const basisPct = rec.c > 0 ? ((bp / rec.c) - 1) * 100 : null;
        const fundStr = (bq.fundingRatePct !== null && bq.fundingRatePct !== undefined)
          ? ` · 펀딩 ${bq.fundingRatePct >= 0 ? '+' : ''}${Number(bq.fundingRatePct).toFixed(3)}%`
          : '';
        const basisStr = basisPct !== null ? ` (${fmtPct(basisPct, 2)})` : '';
        binEl.textContent = `🟡 바이낸스 24H $${fmt(bp, 2)}${basisStr}${fundStr}`;
        binEl.className = 'binance-badge num';
        binEl.title = `바이낸스 SOXLUSDT 24H 선물 | 마크가 $${fmt(bq.markPrice, 2)} | 24h ${fmtPct(bq.priceChangePercent, 2)} (클릭하여 청산가 계산기 이동)`;
      } else if (bq && bq.blocked) {
        binEl.textContent = '바이낸스 차단망 · Yahoo 모드';
        binEl.className = 'binance-badge blocked';
        binEl.title = bq.reason || '현재 네트워크에서 바이낸스 접속이 차단되어 Yahoo Finance 모드로 자동 작동 중입니다.';
      } else {
        binEl.className = 'binance-badge hidden';
        binEl.textContent = '';
      }
    }

    const srcTxt = (meta.sources && meta.sources.length) ? meta.sources.join('+') : '로컬';
    const syncTxt = state.lastSyncTimeText ? ` · 갱신 ${state.lastSyncTimeText}` : '';
    $('dataMetaText').textContent = `${meta.endDate} 기준 · ${srcTxt} · ${meta.count.toLocaleString()}거래일${syncTxt}`;

    const rp = $('regimePill');
    rp.textContent = rec.regimeLabel;
    rp.className = 'pill ' + (rec.regime === 'BULL' ? 'pill-green' : (rec.regime === 'CORRECTION' ? 'pill-blue' : 'pill-amber'));
  }

  function renderSignalTab() {
    const rec = state.analysis.latest;
    const meta = state.analysis.meta;
    const T = window.SOXLIndicators.THRESHOLDS;

    const hero = $('actionHero');
    hero.className = 'action-hero ' + rec.actionTone;
    $('heroDatePill').textContent = `기준일 ${rec.d}`;
    const hrp = $('heroRegimePill');
    hrp.textContent = rec.regimeLabel;
    hrp.className = 'pill ' + (rec.regime === 'BULL' ? 'pill-green' : (rec.regime === 'CORRECTION' ? 'pill-blue' : 'pill-amber'));

    const confPill = $('dataConfidencePill');
    if (confPill) {
      if (meta.isDemo) {
        confPill.className = 'pill pill-amber';
        confPill.textContent = '데모 데이터 (참고용)';
      } else if (meta.isStale) {
        confPill.className = 'pill pill-red';
        confPill.textContent = `오래된 시세 (${meta.ageDays}일 전)`;
      } else if (rec.dataConfidence === 'HIGH') {
        confPill.className = 'pill pill-green';
        confPill.textContent = `데이터 신뢰도: 높음 (${rec.coveragePct}%)`;
      } else if (rec.dataConfidence === 'MEDIUM') {
        confPill.className = 'pill pill-amber';
        confPill.textContent = `신뢰도: 보통 (${rec.coveragePct}% 재정규화)`;
      } else {
        confPill.className = 'pill pill-red';
        confPill.textContent = `신뢰도: 낮음 (${rec.coveragePct}%)`;
      }
    }

    $('entryThresholdHint').textContent = `${T.SCOUT_BUY}+ 정찰 · ${T.BUY}+ 분할 · ${T.STRONG_BUY}+ 적극`;
    $('exitThresholdHint').textContent = `${T.PARTIAL_SELL}+ 1차익절 · ${T.STRONG_SELL}+ 적극매도`;

    $('heroActionTitle').textContent = rec.actionLabel;
    const guidance = [];
    if (rec.suggestedTranchePct > 0) {
      guidance.push(`권장 1회 투입 비중: 가용 예산의 약 ${rec.suggestedTranchePct}% 내외 분할 진입.`);
    }
    if (rec.vixSpiking) {
      guidance.push('VIX 공포지수가 급등 중이므로 추격 저점매수를 자제하고 반전 신호를 기다리세요.');
    } else if (rec.vixReversingDown) {
      guidance.push('VIX 공포 고점 후 하락 반전이 확인되어 역추세 반등 확률이 높아졌습니다.');
    }
    if (rec.exitScore >= T.PARTIAL_SELL) {
      guidance.push('보유 수익 중이라면 1차 분할익절(50%) 또는 ATR 트레일링 스탑 상향 조정을 권장합니다.');
    }
    if (!guidance.length) {
      guidance.push('극단적 과매도·과열 구간이 아니므로 기존 보유 물량을 유지하며 목표가 또는 분할매수 구간 도달을 기다리세요.');
    }
    $('heroActionDesc').textContent = guidance.join(' ');

    $('entryScoreNum').textContent = rec.entryScore;
    $('entryScoreBar').style.width = rec.entryScore + '%';
    $('exitScoreNum').textContent = rec.exitScore;
    $('exitScoreBar').style.width = rec.exitScore + '%';

    const kpis = [
      {
        k: 'SOXL RSI(14) / RSI(2)',
        v: `${fmt(rec.rsi14, 1)} / ${fmt(rec.rsi2, 0)}`,
        cls: rec.rsi14 <= 35 ? 'pos' : (rec.rsi14 >= 68 ? 'neg' : ''),
        s: `볼린저 %B ${rec.bbPctB !== null ? Math.round(rec.bbPctB * 100) + '%' : '-'} · MFI ${fmt(rec.mfi14, 0)}`
      },
      {
        k: '고점 대비 낙폭 (60일 / 52주)',
        v: `${fmt(rec.dd60, 1)}% / ${fmt(rec.dd252, 1)}%`,
        cls: rec.dd60 <= -20 ? 'pos' : '',
        s: `20일선 이격도 ${fmtPct(rec.disp20, 1)}`
      },
      {
        k: '기초지수 SOXX 추세',
        v: rec.soxxC ? `$${fmt(rec.soxxC, 2)}` : '데이터 없음',
        cls: rec.soxxAbove200 ? 'pos' : (rec.soxxAbove200 === false ? 'warn' : ''),
        s: rec.soxxAbove200 === null ? '보조지표 미수신' : `200일선 ${rec.soxxAbove200 ? '상회' : '하회'} (${fmtPct(rec.soxxDisp200, 1)}) · RSI ${fmt(rec.soxxRsi14, 1)}`
      },
      {
        k: 'VIX 공포 · 미 10년물 금리',
        v: `${fmt(rec.vix, 1)} · ${rec.tnx !== null ? fmt(rec.tnx, 2) + '%' : '-'}`,
        cls: rec.vixSpiking ? 'warn' : (rec.vixReversingDown ? 'pos' : ''),
        s: `금리 20일 ${rec.tnx20dBps !== null ? (rec.tnx20dBps >= 0 ? '+' : '') + Math.round(rec.tnx20dBps) + 'bp' : '-'} · 음의복리 연 ${fmt(rec.volDragAnnual, 1)}%`
      }
    ];
    $('kpiGrid').innerHTML = kpis.map(t => `
      <div class="stat-tile">
        <div class="stat-k">${t.k}</div>
        <div class="stat-v num ${t.cls}">${t.v}</div>
        <div class="stat-s">${t.s}</div>
      </div>
    `).join('');

    const eb = rec.entryBreakdown;
    const entryRows = [
      { name: 'SOXL 과매도 모멘텀 (RSI·StochRSI·MFI)', val: eb.momentum, max: eb.momentumMax || 30 },
      { name: '볼린저밴드 · 이격도 · 고점 낙폭', val: eb.bandDrawdown, max: eb.bandDrawdownMax || 25 },
      { name: '기초지수(SOXX) 동조 & 200일선 구조', val: eb.underlying, max: eb.underlyingMax || 0 },
      { name: '거시 · 변동성 레짐 (VIX · 10년물 금리)', val: eb.macro, max: eb.macroMax || 0 },
      { name: '바닥 반전 · 투매 거래량 확인', val: eb.confirm, max: eb.confirmMax || 10 }
    ];
    $('entryBreakdownBox').innerHTML = entryRows.map(r => {
      const pct = r.max > 0 ? Math.min(100, (r.val / r.max) * 100) : 0;
      const valTxt = r.max > 0 ? `<b>${r.val}</b> / ${r.max}` : '<span class="muted">미수신 (가중치 제외)</span>';
      return `
        <div class="factor-row">
          <div class="factor-head"><span>${r.name}</span><span class="num pos">${valTxt}</span></div>
          <div class="factor-track"><div class="factor-fill" style="width:${pct}%;background:var(--green);"></div></div>
        </div>
      `;
    }).join('');

    const xb = rec.exitBreakdown;
    const exitRows = [
      { name: 'SOXL 과매수 모멘텀 (RSI·StochRSI·MFI)', val: xb.momentum, max: xb.momentumMax || 32 },
      { name: '볼린저 상단 돌파 & 단기 이격 과열', val: xb.bandOverext, max: xb.bandOverextMax || 26 },
      { name: '기초지수(SOXX) 과열', val: xb.underlying, max: xb.underlyingMax || 0 },
      { name: '거시 역풍(금리 급등) & VIX 극단 저점', val: xb.macro, max: xb.macroMax || 0 },
      { name: '상승 모멘텀 둔화 · 분배 경고', val: xb.confirm, max: xb.confirmMax || 10 }
    ];
    $('exitBreakdownBox').innerHTML = exitRows.map(r => {
      const pct = r.max > 0 ? Math.min(100, (r.val / r.max) * 100) : 0;
      const valTxt = r.max > 0 ? `<b>${r.val}</b> / ${r.max}` : '<span class="muted">미수신 (가중치 제외)</span>';
      return `
        <div class="factor-row">
          <div class="factor-head"><span>${r.name}</span><span class="num neg">${valTxt}</span></div>
          <div class="factor-track"><div class="factor-fill" style="width:${pct}%;background:var(--red);"></div></div>
        </div>
      `;
    }).join('');

    const rats = window.SOXLIndicators.buildRationaleReport(rec);
    $('rationaleList').innerHTML = rats.map(it => {
      const badgeCls = it.status === 'buy' ? 'pill-green' : (it.status === 'sell' ? 'pill-red' : (it.status === 'warn' ? 'pill-amber' : 'pill-blue'));
      const badgeTxt = it.status === 'buy' ? '매수 우위' : (it.status === 'sell' ? '익절/과열' : (it.status === 'warn' ? '주의' : '중립'));
      return `
        <div class="rationale-item ${it.status}">
          <div class="rat-head">
            <span class="pill ${badgeCls}">${escapeHtml(it.category)} · ${badgeTxt}</span>
            <span>${escapeHtml(it.title)}</span>
          </div>
          <p class="rat-detail">${escapeHtml(it.detail)}</p>
        </div>
      `;
    }).join('');

    const snapRows = [
      ['SOXL 종가 / 20·50·200일선', `$${fmt(rec.c)}`, `20일 $${fmt(rec.sma20)} / 50일 $${fmt(rec.sma50)} / 200일 $${fmt(rec.sma200)}`],
      ['모멘텀 오실레이터', `RSI(14) ${fmt(rec.rsi14, 1)}`, `RSI(2) ${fmt(rec.rsi2, 1)} · StochRSI %K ${fmt(rec.stochK, 1)} · Williams %R ${fmt(rec.willR, 1)} · MFI ${fmt(rec.mfi14, 1)}`],
      ['볼린저밴드 (20, 2σ)', `%B ${rec.bbPctB !== null ? (rec.bbPctB * 100).toFixed(0) + '%' : '-'}`, `하단 $${fmt(rec.bbLower)} ~ 중심 $${fmt(rec.bbMid)} ~ 상단 $${fmt(rec.bbUpper)} (밴드폭 ${fmt(rec.bbWidth, 1)}%)`],
      ['추세 강도 (MACD / ADX)', `ADX ${fmt(rec.adx14, 1)}`, `MACD ${fmt(rec.macd, 2)} / Signal ${fmt(rec.macdSignal, 2)} / Hist ${fmt(rec.macdHist, 2)} (+DI ${fmt(rec.plusDI, 1)} / -DI ${fmt(rec.minusDI, 1)})`],
      ['변동성 & 레버리지 끌림', `ATR(14) $${fmt(rec.atr14)} (${fmt(rec.atrPct, 1)}%)`, `20일 실현변동성 연 ${fmt(rec.hv20, 1)}% · 변동성 끌림 연 ${fmt(rec.volDragAnnual, 1)}% (총 비용포함 ~${fmt(rec.totalDragAnnual, 1)}%) · 거래량비 ${fmt(rec.volRatio, 2)}x`],
      ['기초지수 SOXX & 상대강도', rec.soxxC ? `$${fmt(rec.soxxC)}` : '-', `SOXX RSI ${fmt(rec.soxxRsi14, 1)} · 60일낙폭 ${fmt(rec.soxxDd60, 1)}% · SOXX/QQQ 20일 상대모멘텀 ${fmtPct(rec.rsMom20, 1)}`],
      ['거시 레짐 (VIX / 미 10년물)', `VIX ${fmt(rec.vix, 1)} / TNX ${fmt(rec.tnx, 2)}%`, `VIX 20일평균 대비 ${rec.vixRatio20 ? (rec.vixRatio20 * 100).toFixed(0) + '%' : '-'} · 금리 20일 변화 ${rec.tnx20dBps !== null ? (rec.tnx20dBps >= 0 ? '+' : '') + Math.round(rec.tnx20dBps) + 'bp' : '-'}`]
    ];
    $('indicatorSnapshotTable').innerHTML = `
      <thead><tr><th>구분</th><th>핵심 수치</th><th style="text-align:left;">세부 지표 값</th></tr></thead>
      <tbody>${snapRows.map(r => `<tr><td><b>${r[0]}</b></td><td class="num info">${r[1]}</td><td style="text-align:left;color:#cbd5e1;">${r[2]}</td></tr>`).join('')}</tbody>
    `;
  }

  function renderPriceChart() {
    const dailySpanGroup = $('chartSpanGroup');
    const intraSpanGroup = $('chartIntradaySpanGroup');
    const binSpanGroup = $('chartBinanceSpanGroup');
    const statusBar = $('intradayStatusBar');
    const legendEl = $('chartLegendText');
    const is15mYahoo = state.chartTimeframe === '15m';
    const is15mBinance = state.chartTimeframe === '15m_binance';

    if (dailySpanGroup) dailySpanGroup.classList.toggle('hidden', is15mYahoo || is15mBinance);
    if (intraSpanGroup) intraSpanGroup.classList.toggle('hidden', !is15mYahoo);
    if (binSpanGroup) binSpanGroup.classList.toggle('hidden', !is15mBinance);

    if (!priceChart) {
      priceChart = new window.SOXLCharts.InteractivePriceChart(
        $('priceChartMount'),
        $('subChartMount'),
        $('chartTooltip')
      );
    }

    if (is15mBinance) {
      if (!state.binanceIntradayAnalysis) {
        if (statusBar) {
          statusBar.classList.remove('hidden');
          statusBar.textContent = '⏳ 바이낸스 SOXLUSDT 24시간 15분봉 실시간 차트를 불러오는 중...';
        }
        loadBinanceIntradayData(false, false);
        return;
      }

      const all = state.binanceIntradayAnalysis.records;
      const span = Math.min(all.length, state.chartBinanceSpan);
      const subSlice = all.slice(all.length - span);
      const latestB = state.binanceIntradayAnalysis.latest;
      const bq = state.binanceQuote;

      if (statusBar && latestB) {
        statusBar.classList.remove('hidden');
        const syncStr = state.binanceIntradayPayload && state.binanceIntradayPayload.fetchedAt
          ? extractTimeText(state.binanceIntradayPayload.fetchedAt) : '';
        const markTxt = (bq && bq.ok && bq.markPrice) ? ` · 마크가 $${fmt(bq.markPrice, 2)}` : '';
        const fundTxt = (bq && bq.ok && bq.fundingRatePct !== null && bq.fundingRatePct !== undefined)
          ? ` · 펀딩 ${bq.fundingRatePct >= 0 ? '+' : ''}${Number(bq.fundingRatePct).toFixed(4)}%` : '';
        statusBar.innerHTML = `
          <span>🟡 <b>바이낸스 SOXLUSDT 24H 15분봉</b> (KST · ${all.length.toLocaleString()}봉 · 갱신 ${escapeHtml(syncStr)})</span>
          <span class="num">최근봉 $${fmt(latestB.c, 2)}${markTxt}${fundTxt} · 15m RSI(14) <b>${fmt(latestB.rsi14, 1)}</b> · 단기점수 <b class="pos">${latestB.entryScore}</b>/<b class="neg">${latestB.exitScore}</b></span>
        `;
      }
      if (legendEl) {
        legendEl.textContent = '🟡 바이낸스 24H 15분봉 (가용 지표 재정규화 점수 · KST 기준 · 1분 자동갱신)';
      }

      let refLines = [];
      if (state.analysis) {
        const plan = window.SOXLBacktest.computePositionPlan(state.analysis.latest, state.analysis.records, state.mm);
        refLines = [
          { price: plan.levels.tp1Price, color: 'rgba(16,185,129,0.75)', label: `일봉 1차 익절 $${plan.levels.tp1Price}` },
          { price: plan.levels.atrStopFromBasis, color: 'rgba(244,63,94,0.75)', label: `일봉 ATR 손절 $${plan.levels.atrStopFromBasis}` }
        ];
      }

      priceChart.setData(subSlice, [], Object.assign({}, state.chartOpts, {
        showMarkers: false,
        isIntraday: true,
        tzLabel: 'KST',
        refLines
      }));
      return;
    }

    if (is15mYahoo) {
      if (!state.intradayAnalysis) {
        if (statusBar) {
          statusBar.classList.remove('hidden');
          statusBar.textContent = '⏳ 15분봉 실시간 차트 데이터를 불러오는 중...';
        }
        loadIntradayData(false, false);
        return;
      }

      const all = state.intradayAnalysis.records;
      const span = Math.min(all.length, state.chartIntradaySpan);
      const subSlice = all.slice(all.length - span);
      const latest15m = state.intradayAnalysis.latest;

      if (statusBar && latest15m) {
        statusBar.classList.remove('hidden');
        const syncStr = state.intradayPayload && state.intradayPayload.fetchedAt ? extractTimeText(state.intradayPayload.fetchedAt) : '';
        statusBar.innerHTML = `
          <span>⏱️ <b>Yahoo 15분봉 실시간 모드</b> (미국 동부 ET · ${all.length.toLocaleString()}봉 · 갱신 ${escapeHtml(syncStr)})</span>
          <span class="num">최근봉 $${fmt(latest15m.c, 2)} · 15m RSI(14) <b>${fmt(latest15m.rsi14, 1)}</b> · 단기점수 <b class="pos">${latest15m.entryScore}</b>/<b class="neg">${latest15m.exitScore}</b></span>
        `;
      }
      if (legendEl) {
        legendEl.textContent = '⏱️ Yahoo 15분봉 (분봉 전용 임계값·재정규화 점수 적용 · ET 기준 · 1분 자동갱신)';
      }

      let refLines = [];
      if (state.analysis) {
        const plan = window.SOXLBacktest.computePositionPlan(state.analysis.latest, state.analysis.records, state.mm);
        refLines = [
          { price: plan.levels.tp1Price, color: 'rgba(16,185,129,0.75)', label: `일봉 1차 익절 $${plan.levels.tp1Price}` },
          { price: plan.levels.atrStopFromBasis, color: 'rgba(244,63,94,0.75)', label: `일봉 ATR 손절 $${plan.levels.atrStopFromBasis}` }
        ];
      }

      priceChart.setData(subSlice, [], Object.assign({}, state.chartOpts, {
        showMarkers: false,
        isIntraday: true,
        tzLabel: 'ET',
        refLines
      }));
      return;
    }

    if (statusBar) statusBar.classList.add('hidden');
    if (legendEl) {
      legendEl.textContent = '▲ 초록: 분할매수 · ▼ 노랑: 1차익절 · ▼ 파랑: 전량익절 · ▼ 빨강: 손절 (모바일: 좌우 드래그 · 툴팁 탭 시 닫기)';
    }

    if (!state.analysis) return;
    const all = state.analysis.records;
    const span = Math.min(all.length, state.chartSpan);
    const subSlice = all.slice(all.length - span);
    const markers = state.btResult ? state.btResult.markers : [];

    const plan = window.SOXLBacktest.computePositionPlan(state.analysis.latest, all, state.mm);
    const refLines = [
      { price: plan.levels.tp1Price, color: 'rgba(16,185,129,0.75)', label: `1차 익절 $${plan.levels.tp1Price}` },
      { price: plan.levels.atrStopFromBasis, color: 'rgba(244,63,94,0.75)', label: `ATR 손절 $${plan.levels.atrStopFromBasis}` }
    ];

    priceChart.setData(subSlice, markers, Object.assign({}, state.chartOpts, {
      isIntraday: false,
      refLines
    }));
  }

  function renderBacktestTab() {
    const presets = Object.values(window.SOXLBacktest.PRESETS);
    $('presetRow').innerHTML = presets.map(p => `
      <button class="preset-card ${state.btPresetId === p.id ? 'active' : ''}" data-preset="${p.id}">
        <div class="preset-name">${p.name}</div>
        <div class="preset-desc">${p.desc}</div>
      </button>
    `).join('');

    $('presetRow').querySelectorAll('[data-preset]').forEach(btn => {
      btn.addEventListener('click', () => {
        const pid = btn.dataset.preset;
        state.btPresetId = pid;
        const keepSlip = state.btConfig.slippageBps;
        const keepYield = state.btConfig.cashYieldAnnualPct;
        const keepExec = state.btConfig.execMode;
        state.btConfig = Object.assign({}, window.SOXLBacktest.PRESETS[pid], {
          slippageBps: keepSlip,
          cashYieldAnnualPct: keepYield,
          execMode: keepExec
        });
        syncBacktestInputsFromState();
        saveSettings();
        runAndRenderAll();
      });
    });

    if (!state.btResult) return;
    const bt = state.btResult;
    const st = bt.stats.strategy;
    const bh = bt.stats.soxlBh;
    const sx = bt.stats.soxxBh;

    const eqTitle = $('btEquityTitle');
    if (eqTitle) {
      const execLbl = bt.config.execMode === 'close' ? '당일 종가 체결' : '익일 시가 체결';
      const costBps = (bt.config.feeBps || 0) + (bt.config.slippageBps || 0);
      eqTitle.textContent = `누적 자산 곡선 & MDD ($10,000 · ${execLbl} · 편도비용 ${(costBps / 100).toFixed(2)}%${bt.config.cashYieldAnnualPct > 0 ? ' · 현금이자 ' + bt.config.cashYieldAnnualPct + '%' : ''})`;
    }

    const cards = [
      {
        k: `전략 누적 수익률 (${bt.startDate.slice(0, 4)}~${bt.endDate.slice(0, 4)})`,
        v: fmtPct(st.totalReturnPct, 1),
        cls: st.totalReturnPct >= 0 ? 'pos' : 'neg',
        s: `최종자산 ${fmtUsd(st.finalEquity)} · CAGR ${fmtPct(st.cagrPct, 1)}`
      },
      {
        k: '최대낙폭 (MDD) 방어 효과',
        v: `${fmt(st.mddPct, 1)}%`,
        cls: Math.abs(st.mddPct) < Math.abs(bh.mddPct) ? 'pos' : 'warn',
        s: `SOXL 단순보유 MDD ${fmt(bh.mddPct, 1)}% 대비 ${fmt(Math.abs(bh.mddPct) - Math.abs(st.mddPct), 1)}%p 축소`
      },
      {
        k: '승률 · 손익비 (PF / 최대연패)',
        v: `${fmt(st.winRate, 1)}% · PF ${fmt(st.profitFactor, 2)}`,
        cls: st.winRate >= 60 ? 'pos' : 'info',
        s: `총 ${st.tradeCount}회 · 평균익절 ${fmtPct(st.avgWinPct, 1)} / 손절 ${fmtPct(st.avgLossPct, 1)} · 연패 ${st.maxConsecLoss}회`
      },
      {
        k: '위험조정 성과 & 거래비용',
        v: `Sharpe ${fmt(st.sharpe, 2)}`,
        cls: st.sharpe >= bh.sharpe ? 'pos' : 'info',
        s: `노출도 ${fmt(st.timeInMarket, 0)}% · 누적비용 ${fmtUsd(st.totalCostsPaid)}${st.totalCashInterest > 0 ? ' · 이자 +' + fmtUsd(st.totalCashInterest) : ''}`
      }
    ];
    $('btSummaryCards').innerHTML = cards.map(c => `
      <div class="stat-tile">
        <div class="stat-k">${c.k}</div>
        <div class="stat-v num ${c.cls}">${c.v}</div>
        <div class="stat-s">${c.s}</div>
      </div>
    `).join('');

    renderBacktestCharts();

    const compRows = [
      ['최종 자산 ($10,000 시작)', fmtUsd(st.finalEquity), fmtUsd(bh.finalEquity), sx ? fmtUsd(sx.finalEquity) : '-'],
      ['누적 수익률', fmtPct(st.totalReturnPct, 1), fmtPct(bh.totalReturnPct, 1), sx ? fmtPct(sx.totalReturnPct, 1) : '-'],
      ['연복리 수익률 (CAGR)', fmtPct(st.cagrPct, 1), fmtPct(bh.cagrPct, 1), sx ? fmtPct(sx.cagrPct, 1) : '-'],
      ['최대낙폭 (MDD)', `${fmt(st.mddPct, 1)}%`, `${fmt(bh.mddPct, 1)}%`, sx ? `${fmt(sx.mddPct, 1)}%` : '-'],
      ['샤프 비율 (Sharpe)', fmt(st.sharpe, 2), fmt(bh.sharpe, 2), sx ? fmt(sx.sharpe, 2) : '-'],
      ['소르티노 비율 (Sortino)', fmt(st.sortino, 2), fmt(bh.sortino, 2), sx ? fmt(sx.sortino, 2) : '-'],
      ['칼마 비율 (CAGR/|MDD|)', fmt(st.calmar, 2), fmt(bh.calmar, 2), sx ? fmt(sx.calmar, 2) : '-'],
      ['평균 보유일 / 회복계수', `${fmt(st.avgHoldDays, 1)}일 / ${fmt(st.recoveryFactor, 2)}x`, '-', '-']
    ];
    $('btCompareTable').innerHTML = `
      <thead><tr><th>성과 항목</th><th class="pos">분할역추세 전략</th><th>SOXL 단순보유</th><th>SOXX 단순보유</th></tr></thead>
      <tbody>${compRows.map(r => `<tr><td><b>${r[0]}</b></td><td class="pos"><b>${r[1]}</b></td><td>${r[2]}</td><td>${r[3]}</td></tr>`).join('')}</tbody>
    `;

    $('btYearlyTable').innerHTML = `
      <thead><tr><th>연도</th><th>전략</th><th>SOXL 단순</th><th>SOXX</th><th>SOXL 대비</th></tr></thead>
      <tbody>${bt.yearly.map(y => `
        <tr>
          <td><b>${y.year}</b></td>
          <td class="${y.stratRet >= 0 ? 'pos' : 'neg'}"><b>${fmtPct(y.stratRet, 1)}</b></td>
          <td class="${y.soxlRet >= 0 ? 'pos' : 'neg'}">${fmtPct(y.soxlRet, 1)}</td>
          <td class="${(y.soxxRet ?? 0) >= 0 ? 'pos' : 'neg'}">${y.soxxRet !== null ? fmtPct(y.soxxRet, 1) : '-'}</td>
          <td class="${y.alphaVsSoxl >= 0 ? 'pos' : 'neg'}">${fmtPct(y.alphaVsSoxl, 1)}</td>
        </tr>
      `).join('')}</tbody>
    `;

    // Regime Performance Table
    const regEl = $('btRegimeTable');
    if (regEl && bt.regimeStats) {
      regEl.innerHTML = `
        <thead><tr><th>진입 시점 레짐</th><th>사이클 수</th><th>승률</th><th>평균 수익률</th><th>누적 손익</th></tr></thead>
        <tbody>${bt.regimeStats.map(r => `
          <tr>
            <td><b>${r.label}</b></td>
            <td>${r.count}회</td>
            <td class="${r.winRate !== null && r.winRate >= 55 ? 'pos' : ''}">${r.winRate !== null ? fmt(r.winRate, 1) + '%' : '-'}</td>
            <td class="${r.avgRetPct !== null ? (r.avgRetPct >= 0 ? 'pos' : 'neg') : ''}">${r.avgRetPct !== null ? fmtPct(r.avgRetPct, 1) : '-'}</td>
            <td class="${r.totalPnl >= 0 ? 'pos' : 'neg'}">${r.count ? (r.totalPnl >= 0 ? '+' : '') + fmtUsd(r.totalPnl) : '-'}</td>
          </tr>
        `).join('')}</tbody>
      `;
    }

    // Walk-Forward In-Sample vs Out-of-Sample Check
    const wfEl = $('btWalkForwardBox');
    if (wfEl) {
      if (!bt.walkForward) {
        wfEl.innerHTML = '<div class="muted" style="font-size:13px;">기간이 짧아 전/후반 분할 검증을 수행할 수 없습니다 (3년 이상 권장).</div>';
      } else {
        const is = bt.walkForward.inSample;
        const oos = bt.walkForward.outOfSample;
        const oosHealthy = oos.sharpe >= 0.5 && oos.cagrPct > 0;
        const wfMsg = oosHealthy
          ? '✅ 최근 Out-of-Sample 구간에서도 양(+)의 연복리와 안정적 샤프 비율이 유지되어 과최적화 위험이 상대적으로 낮습니다.'
          : '⚠️ 최근 Out-of-Sample 구간 성과가 둔화되었습니다. 파라미터를 과도하게 맞추지 말고 보수적 방어형 프리셋과 비교해 보세요.';
        wfEl.innerHTML = `
          <div class="wf-grid">
            <div class="wf-card">
              <div class="wf-title">전반부 (In-Sample 60%)</div>
              <div class="wf-period">${is.start} ~ ${is.end}</div>
              <div class="wf-metrics num">
                <div>CAGR: <b class="${is.cagrPct >= 0 ? 'pos' : 'neg'}">${fmtPct(is.cagrPct, 1)}</b></div>
                <div>MDD: <b class="warn">${fmt(is.mddPct, 1)}%</b></div>
                <div>Sharpe: <b>${fmt(is.sharpe, 2)}</b></div>
                <div>수익률: <b>${fmtPct(is.totalReturnPct, 1)}</b></div>
              </div>
            </div>
            <div class="wf-card">
              <div class="wf-title">최근 구간 (Out-of-Sample 40%)</div>
              <div class="wf-period">${oos.start} ~ ${oos.end}</div>
              <div class="wf-metrics num">
                <div>CAGR: <b class="${oos.cagrPct >= 0 ? 'pos' : 'neg'}">${fmtPct(oos.cagrPct, 1)}</b></div>
                <div>MDD: <b class="warn">${fmt(oos.mddPct, 1)}%</b></div>
                <div>Sharpe: <b>${fmt(oos.sharpe, 2)}</b></div>
                <div>SOXL MDD: <span class="muted">${fmt(oos.soxlMdd, 1)}%</span></div>
              </div>
            </div>
          </div>
          <div class="muted" style="font-size:12.5px;">${wfMsg}</div>
        `;
      }
    }

    const openNote = bt.openPosition
      ? `<tr><td colspan="7" style="text-align:left;background:rgba(56,189,248,0.1);color:#bae6fd;">
           <b>현재 진행 중 포지션:</b> ${bt.openPosition.tranchesUsed}차 분할 보유${bt.openPosition.partialTaken ? ' (1차 익절 완료)' : ''} · 평단 $${bt.openPosition.avgCost} · 현재가 $${bt.openPosition.currentPrice} (${fmtPct(bt.openPosition.unrealizedPct, 1)})
         </td></tr>`
      : '';
    $('btTradesTable').innerHTML = `
      <thead><tr><th>진입일</th><th>청산일</th><th>보유일</th><th>분할</th><th>평균단가→청산가</th><th>수익률</th><th style="text-align:left;">청산 사유</th></tr></thead>
      <tbody>
        ${openNote}
        ${bt.trades.slice(0, 35).map(t => `
          <tr>
            <td>${t.entryDate}</td>
            <td>${t.exitDate}</td>
            <td>${t.holdDays}일</td>
            <td>${t.tranches}회</td>
            <td>$${fmt(t.avgCost)} → $${fmt(t.exitPrice)}</td>
            <td class="${t.retPct >= 0 ? 'pos' : 'neg'}"><b>${fmtPct(t.retPct, 1)}</b></td>
            <td style="text-align:left;color:#cbd5e1;">${escapeHtml(t.reason)}</td>
          </tr>
        `).join('')}
      </tbody>
    `;
  }

  function renderBacktestCharts() {
    if (!state.btResult) return;
    window.SOXLCharts.renderEquityChart($('equityCanvas'), state.btResult, state.btLogScale);
    window.SOXLCharts.renderDrawdownCompareChart($('ddCompareCanvas'), state.btResult);
  }

  function renderMoneyTab() {
    if (!state.analysis) return;
    const plan = window.SOXLBacktest.computePositionPlan(state.analysis.latest, state.analysis.records, state.mm);
    const lv = plan.levels;

    const cards = [
      {
        k: `ATR(${state.mm.atrStopMult}x) 방어 손절가`,
        v: `$${fmt(lv.atrStopFromBasis, 2)}`,
        cls: 'neg',
        s: `기준가($${fmt(plan.refBasis)}) 대비 ${fmt(lv.atrStopDropPct, 1)}% · 예상손실 ${fmtUsd(lv.estStopLossUsd)} (${fmtKrw(lv.estStopLossKrw)})`
      },
      {
        k: `샹들리에 트레일링 스탑 (${state.mm.atrTrailMult}x ATR)`,
        v: `$${fmt(lv.chandelierStop, 2)}`,
        cls: 'warn',
        s: `최근 10일 고점 $${fmt(lv.high10)} - (${state.mm.atrTrailMult} × ATR $${fmt(plan.atr)})`
      },
      {
        k: `1차 분할익절 (+${state.mm.tp1Pct}%) / 2차 익절 (+${state.mm.tp2Pct}%)`,
        v: `$${fmt(lv.tp1Price, 2)} / $${fmt(lv.tp2Price, 2)}`,
        cls: 'pos',
        s: `볼린저 상단 참고가 $${fmt(lv.bbUpperRef)} · 손익비(R:R) ${fmt(lv.rrRatio, 2)} : 1`
      },
      {
        k: plan.curShares > 0 ? '현재 보유 평가손익' : '가용 분할매수 예산',
        v: plan.curShares > 0 ? `${fmtPct(plan.currentPnlPct, 1)}` : fmtUsd(plan.remainingBudgetUsd),
        cls: plan.curShares > 0 ? (plan.currentPnlPct >= 0 ? 'pos' : 'neg') : 'info',
        s: plan.curShares > 0
          ? `${plan.curShares}주 · 평가손익 ${fmtUsd(plan.currentPnlUsd)} · 잔여예산 ${fmtUsd(plan.remainingBudgetUsd)}`
          : `원화 환산 ${fmtKrw(plan.remainingBudgetKrw)} · 일일 변동폭 ATR ${fmt(plan.atrPct, 1)}%`
      }
    ];
    $('mmLevelCards').innerHTML = cards.map(c => `
      <div class="stat-tile">
        <div class="stat-k">${c.k}</div>
        <div class="stat-v num ${c.cls}">${c.v}</div>
        <div class="stat-s">${c.s}</div>
      </div>
    `).join('');

    $('mmSpacingHint').textContent = plan.regimeSpacingMult > 1
      ? `하락/공포 레짐 감지: 분할 간격을 ${plan.effStepPct}%로 자동 확대 적용`
      : `정상/조정 레짐: 차수당 하락 간격 ${plan.effStepPct}% 적용`;

    $('mmLadderTable').innerHTML = `
      <thead>
        <tr>
          <th>분할 차수</th>
          <th>비중</th>
          <th>목표 매수가</th>
          <th>현재가 대비</th>
          <th>투입 금액 (USD)</th>
          <th>원화 환산</th>
          <th>예상 수량</th>
          <th>누적 평단가</th>
          <th>본전 필요 반등</th>
        </tr>
      </thead>
      <tbody>
        ${plan.ladder.map(row => `
          <tr>
            <td><b>${row.step}차 진입</b></td>
            <td>${row.weightPct}%</td>
            <td class="pos"><b>$${fmt(row.targetPrice, 2)}</b></td>
            <td class="${row.dropFromNowPct < 0 ? 'neg' : 'muted'}">${fmtPct(row.dropFromNowPct, 1)}</td>
            <td>${fmtUsd(row.allocUsd)}</td>
            <td>${fmtKrw(row.allocKrw)}</td>
            <td>${fmt(row.estShares, 2)}주</td>
            <td class="info"><b>$${fmt(row.cumAvgPrice, 2)}</b></td>
            <td>+${fmt(row.reboundToEvenPct, 1)}%</td>
          </tr>
        `).join('')}
      </tbody>
    `;
  }

  function syncBacktestInputsFromState() {
    const c = state.btConfig;
    $('btMaxTranches').value = c.maxTranches; $('lblMaxTranches').textContent = c.maxTranches + '회';
    $('btEntryThresh').value = c.entryThreshold; $('lblEntryThresh').textContent = c.entryThreshold + '점';
    $('btAddDrop').value = c.addDropPct; $('lblAddDrop').textContent = c.addDropPct + '%';
    $('btPartialTp').value = c.partialTpPct; $('lblPartialTp').textContent = '+' + c.partialTpPct + '%';
    $('btExitThresh').value = c.exitScoreThreshold; $('lblExitThresh').textContent = c.exitScoreThreshold + '점';
    $('btAtrTrail').value = c.atrTrailMult; $('lblAtrTrail').textContent = c.atrTrailMult + 'x';
    $('btHardStop').value = c.hardStopPct; $('lblHardStop').textContent = c.hardStopPct > 0 ? '-' + c.hardStopPct + '%' : '해제';
    $('btMacroFilter').value = c.useMacroFilter ? '1' : '0';
    if ($('btSlippage')) $('btSlippage').value = String(c.slippageBps ?? 5);
    if ($('btCashYield')) $('btCashYield').value = String(c.cashYieldAnnualPct ?? 0);
    if ($('btExecMode')) $('btExecMode').value = c.execMode || 'nextOpen';
    if ($('btInfiniteSplits')) {
      $('btInfiniteSplits').value = c.infiniteSplits ?? 40;
      $('lblInfiniteSplits').textContent = (c.infiniteSplits ?? 40) + '회';
    }
    if ($('btSmaBuffer')) {
      $('btSmaBuffer').value = c.smaBufferPct ?? 3.0;
      $('lblSmaBuffer').textContent = '±' + Number(c.smaBufferPct ?? 3.0).toFixed(1) + '%';
    }
    const isInf = (c.strategyType === 'infinite');
    const isSma = (c.strategyType === 'sma200_buffer');
    if ($('btInfiniteSplitsField')) $('btInfiniteSplitsField').style.opacity = isInf ? '1' : '0.45';
    if ($('btSmaBufferField')) $('btSmaBufferField').style.opacity = isSma ? '1' : '0.45';
  }

  function fmtPriceSmart(v) {
    if (v === null || v === undefined || !Number.isFinite(v)) return '-';
    if (v === 0) return '$0.00';
    if (v >= 1000) return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (v >= 1) return '$' + v.toFixed(2);
    return '$' + v.toFixed(5);
  }

  function renderLeverageTab() {
    const res = window.SOXLBacktest.computeBinanceLiquidation(state.lev);
    const cur = res.current;

    const bBar = $('binanceLevLiveBar');
    if (bBar) {
      const bq = state.binanceQuote;
      if (bq && bq.ok && Number.isFinite(Number(bq.lastPrice))) {
        bBar.className = 'binance-lev-bar num';
        const fStr = (bq.fundingRatePct !== null && bq.fundingRatePct !== undefined)
          ? `${bq.fundingRatePct >= 0 ? '+' : ''}${Number(bq.fundingRatePct).toFixed(4)}%` : '-';
        const nextF = bq.nextFundingKst ? ` (정산 ${escapeHtml(bq.nextFundingKst)} KST)` : '';
        bBar.innerHTML = `
          <span>🟡 <b>바이낸스 SOXLUSDT 24H 실시간</b> · 체결가 <b>$${fmt(bq.lastPrice, 2)}</b> (${fmtPct(bq.priceChangePercent, 2)})</span>
          <span>마크가격(청산기준) <b>$${fmt(bq.markPrice, 2)}</b> · 지수가 ${bq.indexPrice ? '$' + fmt(bq.indexPrice, 2) : '-'} · 펀딩비 <b>${fStr}</b>${nextF}</span>
        `;
      } else if (bq && bq.blocked) {
        bBar.className = 'binance-lev-bar blocked';
        bBar.innerHTML = `<span>🔒 현재 네트워크에서 바이낸스 API 접속이 차단되어 있습니다. (집·개인 인터넷이나 LTE에서는 자동 연동됩니다.)</span>`;
      } else {
        bBar.className = 'binance-lev-bar hidden';
      }
    }

    $('btnLevLong').className = 'seg-btn' + (res.side === 'LONG' ? ' active-long' : '');
    $('btnLevShort').className = 'seg-btn' + (res.side === 'SHORT' ? ' active-short' : '');
    $('btnLevIsolated').className = 'seg-btn' + (res.marginMode === 'ISOLATED' ? ' active-mode' : '');
    $('btnLevCross').className = 'seg-btn' + (res.marginMode === 'CROSS' ? ' active-mode' : '');
    $('lblLevMult').textContent = res.leverage + 'x';
    $('levQuickBar').querySelectorAll('[data-lev]').forEach(b => {
      b.classList.toggle('active', Number(b.dataset.lev) === res.leverage);
    });
    $('levWalletField').style.opacity = res.marginMode === 'CROSS' ? '1' : '0.45';
    $('levExtraField').style.opacity = res.marginMode === 'ISOLATED' ? '1' : '0.45';

    const alerts = [];
    if (res.marginMode === 'CROSS') {
      alerts.push('교차(Cross) 마진 모드: 청산가가 멀어지지만, 강제청산 발동 시 선물 지갑 잔고 전체가 소실됩니다. 초보자는 격리(Isolated) + 손절가(SL) 사용을 권장합니다.');
    }
    if (res.slStats && res.slStats.isLiquidatedBefore) {
      alerts.push(`⚠️ 위험! 설정한 손절가(${fmtPriceSmart(res.slStats.exitPrice)}) 도달 전에 먼저 강제청산(${fmtPriceSmart(cur.liqPrice)})이 발생합니다!`);
    }
    if (cur.absDistPct < 4 && cur.liqPrice > 0) {
      alerts.push(`🔥 고배율 경고: 진입가 대비 단 ${cur.absDistPct.toFixed(2)}%만 반대로 움직여도 강제청산됩니다 (1% 변동 = ROE ±${res.leverage}%).`);
    }
    const preLiqDca = res.dcaRows.find(r => r.liquidatedBeforeStep);
    if (preLiqDca) {
      alerts.push(`💀 물타기 선청산 경고: ${preLiqDca.step}차 추가진입가(${fmtPriceSmart(preLiqDca.stepPrice)})에 도달하기 전에 직전 포지션이 강제청산(${fmtPriceSmart(preLiqDca.prevLiqPrice)})됩니다! 배율을 낮추거나 진입 간격을 좁히세요.`);
    }
    const alertBox = $('levAlertBox');
    if (alerts.length) {
      alertBox.innerHTML = alerts.map(a => `<div>${a}</div>`).join('');
      alertBox.classList.remove('hidden');
    } else {
      alertBox.classList.add('hidden');
    }

    const tpText = res.tpStats
      ? `${res.tpStats.netPnl >= 0 ? '+' : ''}${fmtUsd(res.tpStats.netPnl)} (${fmtPct(res.tpStats.roePct, 1)})`
      : '미설정';
    const slText = res.slStats
      ? `${res.slStats.netPnl >= 0 ? '+' : ''}${fmtUsd(res.slStats.netPnl)} (${fmtPct(res.slStats.roePct, 1)})`
      : '미설정';

    const cards = [
      {
        k: `예상 청산가 (${res.side === 'LONG' ? '롱' : '숏'} · ${res.marginMode === 'ISOLATED' ? '격리' : '교차'})`,
        v: cur.liqPrice <= 0 && res.side === 'LONG' ? '청산 없음' : fmtPriceSmart(cur.liqPrice),
        cls: cur.riskTone,
        s: `진입가 대비 ${fmtPct(cur.distPct, 2)} · ${cur.tierLabel} · 파산가 ${fmtPriceSmart(cur.bankruptPrice)}`
      },
      {
        k: '총 포지션 규모 (Notional)',
        v: fmtUsd(cur.notional),
        cls: 'info',
        s: `수량 ${cur.qty >= 10 ? cur.qty.toFixed(2) : cur.qty.toFixed(4)} · 유효담보 ${fmtUsd(cur.collateral)} · 진입수수료 ${fmtUsd(cur.openFee)}`
      },
      {
        k: `목표가 도달 시 순수익 (ROE)`,
        v: tpText,
        cls: res.tpStats && res.tpStats.netPnl >= 0 ? 'pos' : 'muted',
        s: res.tpStats ? `목표가 ${fmtPriceSmart(res.tpStats.exitPrice)} (${fmtPct(res.tpStats.priceMovePct, 1)}) · 왕복 수수료 차감` : '목표 익절가를 입력해 보세요'
      },
      {
        k: `손절가 도달 시 예상 손실 / R:R`,
        v: slText,
        cls: res.slStats && res.slStats.isLiquidatedBefore ? 'neg' : 'warn',
        s: res.rrRatio !== null ? `손익비(R:R) ${res.rrRatio.toFixed(2)} : 1 · 1% 변동 시 ROE ±${res.leverage}%` : `1% 가격 변동 시 마진 ROE ±${res.leverage}% 변동`
      }
    ];
    $('levSummaryCards').innerHTML = cards.map(c => `
      <div class="stat-tile">
        <div class="stat-k">${c.k}</div>
        <div class="stat-v num ${c.cls}">${c.v}</div>
        <div class="stat-s">${c.s}</div>
      </div>
    `).join('');

    $('levCompareTable').innerHTML = `
      <thead>
        <tr>
          <th>배율</th>
          <th>총 포지션 규모</th>
          <th>적용 티어 (MMR·Cum)</th>
          <th>예상 청산가</th>
          <th>청산까지 여유폭</th>
          <th>1% 변동 ROE</th>
          <th>위험 등급</th>
        </tr>
      </thead>
      <tbody>
        ${res.comparisonTable.map(row => `
          <tr class="${row.leverage === res.leverage ? 'row-highlight' : ''}">
            <td><b>${row.leverage}x</b></td>
            <td>${fmtUsd(row.notional)}</td>
            <td class="muted" style="font-size:12px;">${escapeHtml(row.tierLabel)}</td>
            <td class="${row.riskTone}"><b>${row.liqPrice <= 0 && res.side === 'LONG' ? '청산 없음' : fmtPriceSmart(row.liqPrice)}</b></td>
            <td class="${row.riskTone}">${fmtPct(row.distPct, 2)}</td>
            <td>±${row.roePer1Pct}%</td>
            <td><span class="pill ${row.riskTone === 'pos' ? 'pill-green' : (row.riskTone === 'neg' ? 'pill-red' : (row.riskTone === 'warn' ? 'pill-amber' : 'pill-blue'))}">${row.riskLabel}</span></td>
          </tr>
        `).join('')}
      </tbody>
    `;

    $('levDcaTable').innerHTML = `
      <thead>
        <tr>
          <th>분할 진입 차수</th>
          <th>차수 진입가</th>
          <th>누적 평단가</th>
          <th>누적 증거금</th>
          <th>누적 포지션 규모</th>
          <th>변경된 청산가</th>
          <th>상태 / 여유폭</th>
        </tr>
      </thead>
      <tbody>
        ${res.dcaRows.map(r => {
          if (r.liquidatedBeforeStep) {
            return `
              <tr class="row-liquidated">
                <td><b>${r.step}차 진입 불가</b></td>
                <td>${fmtPriceSmart(r.stepPrice)}</td>
                <td colspan="3" style="text-align:center;">💀 도달 전 직전 포지션 강제청산 (청산가 ${fmtPriceSmart(r.prevLiqPrice)})</td>
                <td class="neg"><b>선청산</b></td>
                <td class="neg"><b>배율/간격 축소 필요</b></td>
              </tr>
            `;
          }
          return `
            <tr>
              <td><b>${r.step}차 진입 완료</b></td>
              <td>${fmtPriceSmart(r.stepPrice)}</td>
              <td class="info"><b>${fmtPriceSmart(r.avgEntry)}</b></td>
              <td>${fmtUsd(r.cumMargin)}</td>
              <td>${fmtUsd(r.cumNotional)}</td>
              <td class="warn"><b>${fmtPriceSmart(r.liqPrice)}</b></td>
              <td>${fmtPct(r.distPct, 2)}</td>
            </tr>
          `;
        }).join('')}
      </tbody>
    `;
  }

  function syncLeverageInputsFromState() {
    const l = state.lev;
    $('levMultiplier').value = l.leverage;
    $('levEntryPrice').value = l.entryPrice;
    $('levMargin').value = l.marginUsdt;
    $('levWallet').value = l.walletBalance;
    $('levExtraMargin').value = l.extraMargin;
    $('levTpPrice').value = l.tpPrice;
    $('levSlPrice').value = l.slPrice;
    $('levMmrSelect').value = l.mmrMode && l.mmrMode.startsWith('auto_') ? l.mmrMode : ('fixed_' + String(l.mmrPct));
    $('levFeeSelect').value = String(l.feePct);
    $('levDcaStep').value = l.dcaStepPct;
  }

  function syncMoneyInputsFromState() {
    const m = state.mm;
    $('mmBudget').value = m.totalBudgetUsd;
    $('mmFx').value = m.fxRate;
    $('mmTranches').value = m.tranches;
    $('mmWeightMode').value = m.weightMode;
    $('mmStepDrop').value = m.stepDropPct;
    $('mmCurShares').value = m.currentShares;
    $('mmCurAvg').value = m.currentAvgPrice;
    $('mmAtrStop').value = m.atrStopMult;
    $('mmAtrTrail').value = m.atrTrailMult;
    $('mmTp1').value = m.tp1Pct;
    $('mmTp2').value = m.tp2Pct;
  }

  /**
   * Bundle the entire web app + latest loaded market data + PNG chart snapshots (for iOS QuickLook!)
   * into a single self-contained HTML file without freezing button states.
   */
  async function exportStandaloneMobileHtml() {
    const btn = $('btnExportMobileHtml');
    const origLabel = btn.textContent;

    try {
      // Ensure TradingView chart is rendered once so we can capture crisp PNG snapshots for iOS QuickLook
      const prevTab = state.activeTab;
      const chartImages = { main: null, sub: null };
      try {
        const tabChart = $('tab-chart');
        const wasHidden = tabChart && tabChart.classList.contains('hidden');
        if (wasHidden) {
          tabChart.classList.remove('hidden');
          renderPriceChart();
        }
        if (priceChart && typeof priceChart.takeScreenshots === 'function') {
          const shots = priceChart.takeScreenshots();
          chartImages.main = shots.main;
          chartImages.sub = shots.sub;
        }
        if (wasHidden) tabChart.classList.add('hidden');
      } catch {}

      let cssText = '', lwcJs = '', qrJs = '', indJs = '', btJs = '', chJs = '', appJs = '';
      if (window.location.protocol !== 'file:') {
        [cssText, lwcJs, qrJs, indJs, btJs, chJs, appJs] = await Promise.all([
          fetch('styles.css').then(r => r.text()),
          fetch('js/vendor/lightweight-charts.standalone.production.js').then(r => r.text()),
          fetch('js/qr.js').then(r => r.text()),
          fetch('js/indicators.js').then(r => r.text()),
          fetch('js/backtest.js').then(r => r.text()),
          fetch('js/charts.js').then(r => r.text()),
          fetch('js/app.js').then(r => r.text())
        ]);
      } else {
        const styleEl = document.querySelector('style[data-bundled]');
        cssText = styleEl ? styleEl.textContent : '';
        const scripts = Array.from(document.querySelectorAll('script[data-bundled]')).map(s => s.textContent);
        [lwcJs, qrJs, indJs, btJs, chJs, appJs] = scripts;
      }

      // Clone BEFORE changing button to loading state so exported HTML never freezes the button!
      const cloneDoc = document.documentElement.cloneNode(true);
      btn.disabled = true;
      btn.textContent = '⏳ 스냅샷 파일 생성 중...';

      cloneDoc.querySelectorAll('link[rel="stylesheet"], link[rel="manifest"]').forEach(el => el.remove());
      cloneDoc.querySelectorAll('script[src]').forEach(el => el.remove());
      cloneDoc.querySelectorAll('style[data-bundled], script[data-bundled]').forEach(el => el.remove());
      // Clear live chart DOM inside cloned document so booted script mounts cleanly
      const cMainMount = cloneDoc.querySelector('#priceChartMount');
      if (cMainMount) cMainMount.innerHTML = '';
      const cSubMount = cloneDoc.querySelector('#subChartMount');
      if (cSubMount) cSubMount.innerHTML = '';

      // Reset modal & re-enable QuickLook notice (which JS auto-hides when JS is allowed)
      const modal = cloneDoc.querySelector('#iphoneModal');
      if (modal) modal.classList.add('hidden');
      const cloneQl = cloneDoc.querySelector('#quicklookBanner');
      if (cloneQl) cloneQl.classList.remove('hidden');
      const cloneExportBtn = cloneDoc.querySelector('#btnExportMobileHtml');
      if (cloneExportBtn) {
        cloneExportBtn.disabled = false;
        cloneExportBtn.textContent = origLabel;
      }

      // Inject PNG chart snapshot inside Signal tab for iOS QuickLook (auto-removed when JS boots)
      if (chartImages.main) {
        const sigTab = cloneDoc.querySelector('#tab-signal');
        if (sigTab) {
          const snapCard = document.createElement('div');
          snapCard.className = 'card';
          snapCard.setAttribute('data-quicklook-img', '1');
          snapCard.innerHTML = `<h3 class="card-title">📈 SOXL 차트 스냅샷 (미리보기 전용)</h3>` +
            `<img class="quicklook-chart-img" src="${chartImages.main}" alt="SOXL Price Chart">` +
            (chartImages.sub ? `<img class="quicklook-chart-img" style="margin-top:6px;" src="${chartImages.sub}" alt="SOXL Sub Chart">` : '');
          const kpiGrid = sigTab.querySelector('#kpiGrid');
          if (kpiGrid && kpiGrid.parentNode) {
            kpiGrid.parentNode.insertBefore(snapCard, kpiGrid.nextSibling);
          }
        }
      }

      const safeJson = JSON.stringify(state.rawPayload || {}).replace(/<\//g, '<\\/');
      const emb = cloneDoc.querySelector('#embeddedMarketData');
      if (emb) emb.textContent = safeJson;
      const embNews = cloneDoc.querySelector('#embeddedNewsData');
      if (embNews && state.newsPayload) {
        embNews.textContent = JSON.stringify(state.newsPayload).replace(/<\//g, '<\\/');
      }

      const styleTag = document.createElement('style');
      styleTag.setAttribute('data-bundled', '1');
      styleTag.textContent = cssText;
      cloneDoc.querySelector('head').appendChild(styleTag);

      const body = cloneDoc.querySelector('body');
      [lwcJs, qrJs, indJs, btJs, chJs, appJs].forEach(code => {
        if (!code) return;
        const sc = document.createElement('script');
        sc.setAttribute('data-bundled', '1');
        sc.textContent = code.replace(/<\/script>/gi, '<\\/script>');
        body.appendChild(sc);
      });

      const finalHtml = '<!DOCTYPE html>\n' + cloneDoc.outerHTML;
      const blob = new Blob([finalHtml], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const dStr = (state.analysis ? state.analysis.meta.endDate : new Date().toISOString().slice(0, 10)).replace(/-/g, '');
      a.href = url;
      a.download = `SOXL_분석기_스냅샷_${dStr}.html`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2500);
      if (prevTab !== state.activeTab) switchTab(prevTab);
    } catch (e) {
      alert('모바일 스냅샷 생성 중 오류가 발생했습니다: ' + e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = origLabel;
    }
  }

  function renderIphoneModal() {
    const fwBox = $('firewallStatusBox');
    if (fwBox) {
      if (state.runtimeMode === 'offline-file') {
        fwBox.innerHTML = `<div class="fw-status warn">📁 현재 오프라인 HTML 스냅샷 모드로 실행 중입니다.</div>`;
      } else if (window.location.protocol === 'https:') {
        fwBox.innerHTML = `<div class="fw-status ok">🔒 <b>보안 HTTPS 접속 중!</b> Safari 하단 공유 → <b>"홈 화면에 추가"</b>를 누르면 아이폰에서 네이티브 앱처럼 오프라인 캐시(PWA)까지 완벽 작동합니다.</div>`;
      } else if (state.firewallRulePresent === true) {
        fwBox.innerHTML = `<div class="fw-status ok">✅ <b>Windows 방화벽 포트(8765) 허용 확인됨</b> — 같은 Wi-Fi에서 아래 QR 코드로 아이폰 접속이 가능합니다.</div>`;
      } else if (state.firewallRulePresent === false) {
        fwBox.innerHTML = `<div class="fw-status warn">⚠️ <b>Windows 방화벽에서 8765 포트가 아직 허용되지 않았습니다!</b><br>아이폰 Wi-Fi 접속이 안 되는 가장 흔한 원인입니다. 프로젝트 폴더의 <b><code>아이폰_방화벽_허용.bat</code></b>을 1회 실행하거나, 기관/외부망이라면 아래 <b>방법 2(HTTPS 터널)</b>을 사용해 주세요.</div>`;
      } else {
        fwBox.innerHTML = '';
      }
    }

    const urls = (state.lanUrls && state.lanUrls.length)
      ? state.lanUrls
      : (window.location.protocol !== 'file:' ? [window.location.origin + '/'] : []);

    const qrWrap = $('iphoneQrWrap');
    const qrBox = $('iphoneQrBox');
    const list = $('lanUrlList');

    if (urls.length > 0) {
      if (qrWrap) qrWrap.classList.remove('hidden');
      const primaryUrl = window.location.protocol === 'https:' ? window.location.origin + '/' : urls[0];
      if (qrBox && window.SOXLQr) {
        qrBox.innerHTML = window.SOXLQr.renderSvg(primaryUrl, 148);
      }
      list.innerHTML = urls.map(u => `
        <div class="code-row">
          <div class="code-box">${escapeHtml(u)}</div>
          <button class="btn btn-sm btn-copy-url" data-url="${escapeHtml(u)}">복사</button>
        </div>
      `).join('');
      list.querySelectorAll('.btn-copy-url').forEach(b => {
        b.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(b.dataset.url);
            b.textContent = '복사됨!';
            setTimeout(() => { b.textContent = '복사'; }, 1500);
          } catch {
            b.textContent = '직접선택';
          }
        });
      });
    } else {
      if (qrWrap) qrWrap.classList.add('hidden');
      list.innerHTML = '<div class="code-box" style="color:#94a3b8;">현재 오프라인 HTML 모드로 실행 중입니다.</div>';
    }
  }

  function bindEvents() {
    document.querySelectorAll('[data-tab]').forEach(btn => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    $('btnDismissWarn').addEventListener('click', () => showWarning(''));

    $('dataRangeSelect').addEventListener('change', (e) => {
      state.dataRange = e.target.value;
      loadMarketData(true);
    });

    $('btnRefresh').addEventListener('click', () => refreshLiveQuote(true, false));

    const autoBtn = $('btnAutoRefresh');
    if (autoBtn) {
      autoBtn.addEventListener('click', () => {
        if (state.runtimeMode !== 'live') return;
        if (state.rawPayload && state.rawPayload.range === 'csv') {
          state.autoRefreshEnabled = true;
          saveSettings();
          loadMarketData(true);
          return;
        }
        state.autoRefreshEnabled = !state.autoRefreshEnabled;
        saveSettings();
        if (state.autoRefreshEnabled) {
          refreshLiveQuote(true, true);
        } else {
          updateAutoRefreshUI();
        }
      });
    }

    $('csvFileInput').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const bars = window.SOXLIndicators.parseOhlcvCsv(String(reader.result || ''));
          const baseSeries = (state.rawPayload && state.rawPayload.series) ? Object.assign({}, state.rawPayload.series) : {};
          baseSeries.SOXL = { symbol: 'SOXL', name: file.name, bars };
          state.marketSession = 'CLOSED';
          state.marketSessionLabel = 'CSV 로컬';
          state.extQuote = null;
          state.lastSyncTimeText = extractTimeText('');
          applyPayload({
            ok: true,
            isDemo: false,
            range: 'csv',
            fetchedAt: new Date().toLocaleString('ko-KR'),
            sources: ['사용자 CSV (' + file.name + ')'],
            warnings: [],
            series: baseSeries
          });
          updateAutoRefreshUI();
          showWarning('사용자 CSV 데이터가 적용되어 1분 자동갱신이 일시정지되었습니다. 실시간 시세로 돌아가려면 "CSV 모드" 또는 "갱신" 버튼을 누르세요.');
        } catch (err) {
          alert('CSV 불러오기 실패: ' + err.message);
        }
      };
      reader.readAsText(file, 'utf-8');
      e.target.value = '';
    });

    const btnRefreshNews = $('btnRefreshNews');
    if (btnRefreshNews) btnRefreshNews.addEventListener('click', () => loadNewsData(true, false));
    const newsCatGrp = $('newsCategoryGroup');
    if (newsCatGrp) {
      newsCatGrp.querySelectorAll('[data-cat]').forEach(btn => {
        btn.addEventListener('click', () => {
          newsCatGrp.querySelectorAll('[data-cat]').forEach(b => b.classList.remove('active'));
          btn.classList.add('active');
          state.newsCategory = btn.dataset.cat;
          renderNewsSection();
        });
      });
    }
    const newsLangGrp = $('newsLangGroup');
    if (newsLangGrp) {
      newsLangGrp.querySelectorAll('[data-lang]').forEach(btn => {
        btn.addEventListener('click', () => {
          newsLangGrp.querySelectorAll('[data-lang]').forEach(b => b.classList.remove('active'));
          btn.classList.add('active');
          state.newsLang = btn.dataset.lang;
          renderNewsSection();
        });
      });
    }

    const tfGrp = $('chartTfGroup');
    if (tfGrp) {
      tfGrp.querySelectorAll('[data-tf]').forEach(btn => {
        btn.addEventListener('click', () => {
          tfGrp.querySelectorAll('[data-tf]').forEach(b => b.classList.remove('active'));
          btn.classList.add('active');
          state.chartTimeframe = btn.dataset.tf;
          if (state.chartTimeframe === '15m' && !state.intradayAnalysis) {
            loadIntradayData(false, false);
          } else if (state.chartTimeframe === '15m_binance' && !state.binanceIntradayAnalysis) {
            loadBinanceIntradayData(false, false);
          }
          renderPriceChart();
        });
      });
    }

    const binBadge = $('binanceQuoteBadge');
    if (binBadge) {
      binBadge.addEventListener('click', () => {
        if (state.binanceQuote && state.binanceQuote.ok) switchTab('leverage');
      });
    }

    $('chartSpanGroup').querySelectorAll('[data-span]').forEach(btn => {
      btn.addEventListener('click', () => {
        $('chartSpanGroup').querySelectorAll('[data-span]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        state.chartSpan = Number(btn.dataset.span);
        renderPriceChart();
      });
    });

    const intraSpanGrp = $('chartIntradaySpanGroup');
    if (intraSpanGrp) {
      intraSpanGrp.querySelectorAll('[data-ibars]').forEach(btn => {
        btn.addEventListener('click', () => {
          intraSpanGrp.querySelectorAll('[data-ibars]').forEach(b => b.classList.remove('active'));
          btn.classList.add('active');
          state.chartIntradaySpan = Number(btn.dataset.ibars);
          renderPriceChart();
        });
      });
    }

    const binSpanGrp = $('chartBinanceSpanGroup');
    if (binSpanGrp) {
      binSpanGrp.querySelectorAll('[data-bbars]').forEach(btn => {
        btn.addEventListener('click', () => {
          binSpanGrp.querySelectorAll('[data-bbars]').forEach(b => b.classList.remove('active'));
          btn.classList.add('active');
          state.chartBinanceSpan = Number(btn.dataset.bbars);
          renderPriceChart();
        });
      });
    }

    $('subModeGroup').querySelectorAll('[data-sub]').forEach(btn => {
      btn.addEventListener('click', () => {
        $('subModeGroup').querySelectorAll('[data-sub]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        state.chartOpts.subMode = btn.dataset.sub;
        renderPriceChart();
      });
    });

    $('toggleCandle').addEventListener('click', (e) => {
      state.chartOpts.chartType = state.chartOpts.chartType === 'candle' ? 'line' : 'candle';
      e.target.textContent = state.chartOpts.chartType === 'candle' ? '캔들' : '라인';
      e.target.classList.toggle('active', state.chartOpts.chartType === 'candle');
      renderPriceChart();
    });
    $('toggleBB').addEventListener('click', (e) => {
      state.chartOpts.showBB = !state.chartOpts.showBB;
      e.target.classList.toggle('active', state.chartOpts.showBB);
      renderPriceChart();
    });
    $('toggleSMA').addEventListener('click', (e) => {
      state.chartOpts.showSMA = !state.chartOpts.showSMA;
      e.target.classList.toggle('active', state.chartOpts.showSMA);
      renderPriceChart();
    });
    $('toggleMarkers').addEventListener('click', (e) => {
      state.chartOpts.showMarkers = !state.chartOpts.showMarkers;
      e.target.classList.toggle('active', state.chartOpts.showMarkers);
      renderPriceChart();
    });

    $('btPeriodGroup').querySelectorAll('[data-years]').forEach(btn => {
      btn.addEventListener('click', () => {
        $('btPeriodGroup').querySelectorAll('[data-years]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        state.btYears = Number(btn.dataset.years);
        saveSettings();
        runAndRenderAll();
      });
    });

    const onBtParamChange = () => {
      if (state.btConfig.strategyType !== 'infinite' && state.btConfig.strategyType !== 'sma200_buffer') {
        state.btPresetId = 'custom';
      }
      state.btConfig.maxTranches = Number($('btMaxTranches').value);
      state.btConfig.entryThreshold = Number($('btEntryThresh').value);
      state.btConfig.addDropPct = Number($('btAddDrop').value);
      state.btConfig.partialTpPct = Number($('btPartialTp').value);
      state.btConfig.exitScoreThreshold = Number($('btExitThresh').value);
      state.btConfig.atrTrailMult = Number($('btAtrTrail').value);
      state.btConfig.hardStopPct = Number($('btHardStop').value);
      state.btConfig.useMacroFilter = $('btMacroFilter').value === '1';
      if ($('btSlippage')) state.btConfig.slippageBps = Number($('btSlippage').value) || 0;
      if ($('btCashYield')) state.btConfig.cashYieldAnnualPct = Number($('btCashYield').value) || 0;
      if ($('btExecMode')) state.btConfig.execMode = $('btExecMode').value || 'nextOpen';
      if ($('btInfiniteSplits')) state.btConfig.infiniteSplits = Number($('btInfiniteSplits').value) || 40;
      if ($('btSmaBuffer')) state.btConfig.smaBufferPct = Number($('btSmaBuffer').value) || 3.0;
      syncBacktestInputsFromState();
      saveSettings();
      runAndRenderAll();
    };
    ['btMaxTranches', 'btEntryThresh', 'btAddDrop', 'btPartialTp', 'btExitThresh', 'btAtrTrail', 'btHardStop', 'btMacroFilter', 'btSlippage', 'btCashYield', 'btExecMode', 'btInfiniteSplits', 'btSmaBuffer'].forEach(id => {
      const el = $(id);
      if (!el) return;
      el.addEventListener('input', onBtParamChange);
      el.addEventListener('change', onBtParamChange);
    });

    $('toggleLogScale').addEventListener('click', (e) => {
      state.btLogScale = !state.btLogScale;
      e.target.textContent = '로그 스케일: ' + (state.btLogScale ? 'ON' : 'OFF');
      e.target.classList.toggle('active', state.btLogScale);
      renderBacktestCharts();
    });

    const onMmChange = () => {
      state.mm.totalBudgetUsd = Number($('mmBudget').value) || 10000;
      state.mm.fxRate = Number($('mmFx').value) || 1380;
      state.mm.tranches = Number($('mmTranches').value) || 5;
      state.mm.weightMode = $('mmWeightMode').value;
      state.mm.stepDropPct = Number($('mmStepDrop').value) || 7.5;
      state.mm.currentShares = Number($('mmCurShares').value) || 0;
      state.mm.currentAvgPrice = Number($('mmCurAvg').value) || 0;
      state.mm.atrStopMult = Number($('mmAtrStop').value) || 2.5;
      state.mm.atrTrailMult = Number($('mmAtrTrail').value) || 2.6;
      state.mm.tp1Pct = Number($('mmTp1').value) || 16;
      state.mm.tp2Pct = Number($('mmTp2').value) || 30;
      saveSettings();
      renderMoneyTab();
      if (state.activeTab === 'chart') renderPriceChart();
    };
    ['mmBudget', 'mmFx', 'mmTranches', 'mmWeightMode', 'mmStepDrop', 'mmCurShares', 'mmCurAvg', 'mmAtrStop', 'mmAtrTrail', 'mmTp1', 'mmTp2'].forEach(id => {
      $(id).addEventListener('input', onMmChange);
      $(id).addEventListener('change', onMmChange);
    });

    const updateLev = (e) => {
      if (e && (e.target.id === 'levEntryPrice' || e.target.id === 'levTpPrice' || e.target.id === 'levSlPrice')) {
        state.lev.userCustomizedPrice = true;
      }
      state.lev.leverage = Number($('levMultiplier').value) || 10;
      state.lev.entryPrice = Number($('levEntryPrice').value) || 30;
      state.lev.marginUsdt = Number($('levMargin').value) || 1000;
      state.lev.walletBalance = Number($('levWallet').value) || 1000;
      state.lev.extraMargin = Number($('levExtraMargin').value) || 0;
      state.lev.tpPrice = Number($('levTpPrice').value) || 0;
      state.lev.slPrice = Number($('levSlPrice').value) || 0;
      const mmrVal = String($('levMmrSelect').value || 'auto_alt');
      if (mmrVal.startsWith('auto_')) {
        state.lev.mmrMode = mmrVal;
      } else {
        state.lev.mmrMode = 'fixed';
        state.lev.mmrPct = Number(mmrVal.replace(/^fixed_/, '')) || 0.5;
      }
      state.lev.feePct = Number($('levFeeSelect').value);
      state.lev.dcaStepPct = Number($('levDcaStep').value) || 5;
      saveSettings();
      renderLeverageTab();
    };
    ['levMultiplier', 'levEntryPrice', 'levMargin', 'levWallet', 'levExtraMargin', 'levTpPrice', 'levSlPrice', 'levMmrSelect', 'levFeeSelect', 'levDcaStep'].forEach(id => {
      $(id).addEventListener('input', updateLev);
      $(id).addEventListener('change', updateLev);
    });

    $('btnLevLong').addEventListener('click', () => { state.lev.side = 'LONG'; saveSettings(); renderLeverageTab(); });
    $('btnLevShort').addEventListener('click', () => { state.lev.side = 'SHORT'; saveSettings(); renderLeverageTab(); });
    $('btnLevIsolated').addEventListener('click', () => { state.lev.marginMode = 'ISOLATED'; saveSettings(); renderLeverageTab(); });
    $('btnLevCross').addEventListener('click', () => { state.lev.marginMode = 'CROSS'; saveSettings(); renderLeverageTab(); });
    $('levQuickBar').querySelectorAll('[data-lev]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.lev.leverage = Number(btn.dataset.lev);
        $('levMultiplier').value = state.lev.leverage;
        saveSettings();
        renderLeverageTab();
      });
    });

    $('btnFillSoxlPrice').addEventListener('click', () => {
      if (!state.analysis) return;
      const p = state.analysis.latest.c;
      state.lev.entryPrice = +p.toFixed(2);
      state.lev.tpPrice = +(p * (state.lev.side === 'LONG' ? 1.15 : 0.85)).toFixed(2);
      state.lev.slPrice = +(p * (state.lev.side === 'LONG' ? 0.93 : 1.07)).toFixed(2);
      state.lev.userCustomizedPrice = false;
      syncLeverageInputsFromState();
      saveSettings();
      renderLeverageTab();
    });

    const btnFillBtc = $('btnFillBtcPrice');
    if (btnFillBtc) {
      btnFillBtc.addEventListener('click', () => {
        const p = 90000;
        state.lev.entryPrice = p;
        state.lev.tpPrice = Math.round(p * (state.lev.side === 'LONG' ? 1.06 : 0.94));
        state.lev.slPrice = Math.round(p * (state.lev.side === 'LONG' ? 0.96 : 1.04));
        state.lev.mmrMode = 'auto_std';
        state.lev.mmrPct = 0.4;
        state.lev.userCustomizedPrice = true;
        syncLeverageInputsFromState();
        saveSettings();
        renderLeverageTab();
      });
    }

    const btnFillBin = $('btnFillBinanceMark');
    if (btnFillBin) {
      btnFillBin.addEventListener('click', async () => {
        if ((!state.binanceQuote || !state.binanceQuote.ok) && state.runtimeMode === 'live') {
          try {
            const r = await fetch(`/api/binance-quote?force=1&_t=${Date.now()}`, { cache: 'no-store' });
            if (r.ok) {
              state.binanceQuote = await r.json();
              renderHeader();
            }
          } catch {}
        }
        const bq = state.binanceQuote;
        if (bq && bq.ok && Number.isFinite(Number(bq.markPrice || bq.lastPrice))) {
          const p = Number(bq.markPrice || bq.lastPrice);
          state.lev.entryPrice = +p.toFixed(2);
          state.lev.tpPrice = +(p * (state.lev.side === 'LONG' ? 1.15 : 0.85)).toFixed(2);
          state.lev.slPrice = +(p * (state.lev.side === 'LONG' ? 0.93 : 1.07)).toFixed(2);
          state.lev.userCustomizedPrice = true;
          syncLeverageInputsFromState();
          saveSettings();
          renderLeverageTab();
        } else {
          showWarning((bq && bq.reason) || '바이낸스 시세에 연결할 수 없습니다. "SOXL가" 버튼을 이용해 주세요.');
          renderLeverageTab();
        }
      });
    }

    $('btnIphoneModal').addEventListener('click', () => {
      renderIphoneModal();
      $('iphoneModal').classList.remove('hidden');
    });
    $('btnCloseIphoneModal').addEventListener('click', () => $('iphoneModal').classList.add('hidden'));
    $('iphoneModal').addEventListener('click', (e) => {
      if (e.target === $('iphoneModal')) $('iphoneModal').classList.add('hidden');
    });
    $('btnExportMobileHtml').addEventListener('click', exportStandaloneMobileHtml);

    let resizeTimer = null;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (state.activeTab === 'chart') renderPriceChart();
        if (state.activeTab === 'backtest') renderBacktestCharts();
      }, 140);
    });
  }

  // Bootstrap
  registerServiceWorker();
  loadSavedSettings();
  syncBacktestInputsFromState();
  syncMoneyInputsFromState();
  syncLeverageInputsFromState();
  bindEvents();
  startAutoRefreshTicker();
  (async () => {
    await fetchHealth();
    await loadMarketData(false);
    loadNewsData(false, true);
  })();
})();
