/**
 * TradingView Lightweight Charts (v4.2.1 로컬 내장) + HiDPI Canvas 하이브리드 차트 엔진 (v3.0)
 * - 아이폰 Safari 60fps 두 손가락 핀치 줌 · 관성 터치 스크롤 · 메인/서브 패널 실시간 시간축 동기화
 * - 캔들/라인, 볼린저밴드, SMA20/50/200, 매매 마커, ATR 손절/익절 기준선, 크로스헤어 툴팁
 * - takeScreenshots() 지원 (iOS QuickLook 오프라인 HTML 스냅샷용 PNG 캡처)
 * - 백테스트 누적 자산 곡선 & 언더워터 MDD 비교 차트
 */
(function (global) {
  'use strict';

  const COLORS = {
    bg: '#0b1220',
    grid: 'rgba(148, 163, 184, 0.10)',
    axisText: '#94a3b8',
    up: '#10b981',
    down: '#f43f5e',
    bbLine: 'rgba(56, 189, 248, 0.55)',
    sma20: '#38bdf8',
    sma50: '#f59e0b',
    sma200: '#a855f7',
    buyMarker: '#10b981',
    partialMarker: '#fbbf24',
    sellMarker: '#38bdf8',
    stopMarker: '#f43f5e'
  };

  function formatNum(v, d = 2) {
    if (v === null || v === undefined || !Number.isFinite(v)) return '-';
    return v.toFixed(d);
  }

  function toChartTime(dateStr, isIntraday) {
    const s = String(dateStr || '').trim();
    if (!isIntraday && /^\d{4}-\d{2}-\d{2}$/.test(s)) {
      return s; // Native LightweightCharts BusinessDay string
    }
    const iso = s.includes('T') ? s : s.replace(' ', 'T');
    const normalized = iso.length === 16 ? iso + ':00Z' : (iso.endsWith('Z') ? iso : iso + 'Z');
    const ms = Date.parse(normalized);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
  }

  function timeKey(t) {
    return typeof t === 'string' ? t : String(t);
  }

  function setupCanvas(canvas) {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const w = Math.max(260, Math.floor(rect.width));
    const h = Math.max(150, Math.floor(rect.height));
    if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }

  class InteractivePriceChart {
    constructor(mainContainer, subContainer, tooltipEl) {
      this.mainContainer = mainContainer;
      this.subContainer = subContainer;
      this.tooltipEl = tooltipEl;
      this.records = [];
      this.markers = [];
      this.recordByTime = new Map();
      this.options = {
        chartType: 'candle',
        showBB: true,
        showSMA: true,
        showMarkers: true,
        subMode: 'rsi',
        isIntraday: false,
        tzLabel: 'ET',
        refLines: []
      };
      this.mainChart = null;
      this.subChart = null;
      this.isSyncing = false;
      this.resizeObserver = null;

      if (this.tooltipEl) {
        this.tooltipEl.addEventListener('click', () => this._hideTooltip());
      }
      this._initResizeObserver();
    }

    _initResizeObserver() {
      if (typeof ResizeObserver === 'undefined' || !this.mainContainer) return;
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(this.mainContainer);
    }

    resize() {
      if (!this.mainChart || !this.mainContainer) return;
      const mw = Math.floor(this.mainContainer.clientWidth);
      const mh = Math.floor(this.mainContainer.clientHeight);
      if (mw > 50 && mh > 50) {
        this.mainChart.applyOptions({ width: mw, height: mh });
      }
      if (this.subChart && this.subContainer) {
        const sw = Math.floor(this.subContainer.clientWidth);
        const sh = Math.floor(this.subContainer.clientHeight);
        if (sw > 50 && sh > 50) {
          this.subChart.applyOptions({ width: sw, height: sh });
        }
      }
    }

    _destroyCharts() {
      if (this.mainChart) {
        try { this.mainChart.remove(); } catch {}
        this.mainChart = null;
      }
      if (this.subChart) {
        try { this.subChart.remove(); } catch {}
        this.subChart = null;
      }
      if (this.mainContainer) this.mainContainer.innerHTML = '';
      if (this.subContainer) this.subContainer.innerHTML = '';
    }

    setData(records, markers = [], options = {}) {
      this.records = records || [];
      this.markers = markers || [];
      Object.assign(this.options, options);
      this._hideTooltip();
      this.render();
    }

    updateOptions(partial) {
      Object.assign(this.options, partial);
      this.render();
    }

    _hideTooltip() {
      if (this.tooltipEl) this.tooltipEl.classList.add('hidden');
    }

    _showTooltipForRecord(r) {
      if (!this.tooltipEl || !r) {
        this._hideTooltip();
        return;
      }
      const isIntraday = Boolean(this.options.isIntraday || (r.d && r.d.length > 10));
      const tzLabel = this.options.tzLabel || 'ET';
      const retCls = r.dayRet >= 0 ? 'pos' : 'neg';
      const dateTxt = isIntraday ? `${r.d} (${tzLabel})` : r.d;
      const ddLbl = isIntraday ? '60봉낙폭' : '60일낙폭';
      this.tooltipEl.classList.remove('hidden');
      this.tooltipEl.innerHTML = `
        <div class="tt-head">
          <span class="tt-date">${dateTxt}</span>
          <span style="display:inline-flex;gap:8px;align-items:center;">
            <span class="tt-ret ${retCls}">${r.dayRet >= 0 ? '+' : ''}${formatNum(r.dayRet, 2)}%</span>
            <span class="tt-close" title="닫기">✕</span>
          </span>
        </div>
        <div class="tt-grid">
          <span>시가 <b>$${formatNum(r.o)}</b></span>
          <span>종가 <b>$${formatNum(r.c)}</b></span>
          <span>고가 <b>$${formatNum(r.h)}</b></span>
          <span>저가 <b>$${formatNum(r.l)}</b></span>
          <span>RSI(14) <b>${formatNum(r.rsi14, 1)}</b></span>
          <span>매수점수 <b class="pos">${r.entryScore}</b></span>
          <span>매도점수 <b class="neg">${r.exitScore}</b></span>
          <span>${ddLbl} <b>${formatNum(r.dd60, 1)}%</b></span>
        </div>
      `;
    }

    takeScreenshots() {
      const out = { main: null, sub: null };
      try {
        if (this.mainChart && typeof this.mainChart.takeScreenshot === 'function') {
          out.main = this.mainChart.takeScreenshot().toDataURL('image/png');
        }
        if (this.subChart && typeof this.subChart.takeScreenshot === 'function') {
          out.sub = this.subChart.takeScreenshot().toDataURL('image/png');
        }
      } catch {}
      return out;
    }

    render() {
      if (!this.mainContainer || !this.records.length) return;
      if (!global.LightweightCharts || typeof global.LightweightCharts.createChart !== 'function') {
        this._renderFallbackText();
        return;
      }

      this._destroyCharts();

      const LWC = global.LightweightCharts;
      const isIntraday = Boolean(this.options.isIntraday || (this.records[0].d && this.records[0].d.length > 10));

      // Build strictly ascending, deduplicated timeline
      const dedup = [];
      const seen = new Set();
      this.recordByTime = new Map();
      for (const r of this.records) {
        const t = toChartTime(r.d, isIntraday);
        if (!t) continue;
        const tk = timeKey(t);
        if (seen.has(tk)) continue;
        seen.add(tk);
        dedup.push({ t, r });
        this.recordByTime.set(tk, r);
      }
      if (!dedup.length) return;

      const mw = Math.max(280, Math.floor(this.mainContainer.clientWidth || 640));
      const mh = Math.max(220, Math.floor(this.mainContainer.clientHeight || 340));
      const sw = Math.max(280, Math.floor((this.subContainer && this.subContainer.clientWidth) || mw));
      const sh = Math.max(130, Math.floor((this.subContainer && this.subContainer.clientHeight) || 160));

      const commonOpts = {
        layout: {
          background: { type: 'solid', color: COLORS.bg },
          textColor: COLORS.axisText,
          fontFamily: '-apple-system, BlinkMacSystemFont, "Pretendard", "Segoe UI", sans-serif',
          fontSize: 11
        },
        grid: {
          vertLines: { color: COLORS.grid },
          horzLines: { color: COLORS.grid }
        },
        crosshair: {
          mode: LWC.CrosshairMode ? LWC.CrosshairMode.Normal : 0,
          vertLine: { color: 'rgba(226, 232, 240, 0.4)', width: 1, style: 2, labelBackgroundColor: '#1e293b' },
          horzLine: { color: 'rgba(226, 232, 240, 0.4)', width: 1, style: 2, labelBackgroundColor: '#1e293b' }
        },
        rightPriceScale: {
          borderColor: 'rgba(148, 163, 184, 0.18)',
          minimumWidth: 58
        },
        timeScale: {
          borderColor: 'rgba(148, 163, 184, 0.18)',
          timeVisible: isIntraday,
          secondsVisible: false,
          rightOffset: 4
        },
        handleScroll: {
          mouseWheel: true,
          pressedMouseMove: true,
          horzTouchDrag: true,
          vertTouchDrag: false
        },
        handleScale: {
          axisPressedMouseMove: true,
          mouseWheel: true,
          pinch: true
        }
      };

      // --- 1. MAIN CHART ---
      this.mainChart = LWC.createChart(this.mainContainer, Object.assign({}, commonOpts, {
        width: mw,
        height: mh,
        timeScale: Object.assign({}, commonOpts.timeScale, { visible: !this.subContainer })
      }));

      let primarySeries = null;
      if (this.options.chartType === 'candle') {
        primarySeries = this.mainChart.addCandlestickSeries({
          upColor: COLORS.up,
          downColor: COLORS.down,
          borderVisible: false,
          wickUpColor: COLORS.up,
          wickDownColor: COLORS.down
        });
        primarySeries.setData(dedup.map(x => ({
          time: x.t, open: x.r.o, high: x.r.h, low: x.r.l, close: x.r.c
        })));
      } else {
        primarySeries = this.mainChart.addAreaSeries({
          lineColor: '#38bdf8',
          topColor: 'rgba(56, 189, 248, 0.25)',
          bottomColor: 'rgba(56, 189, 248, 0.02)',
          lineWidth: 2
        });
        primarySeries.setData(dedup.map(x => ({ time: x.t, value: x.r.c })));
      }

      // Bollinger Bands
      if (this.options.showBB) {
        const bbUp = dedup.filter(x => x.r.bbUpper !== null).map(x => ({ time: x.t, value: x.r.bbUpper }));
        const bbLo = dedup.filter(x => x.r.bbLower !== null).map(x => ({ time: x.t, value: x.r.bbLower }));
        if (bbUp.length) {
          this.mainChart.addLineSeries({
            color: COLORS.bbLine, lineWidth: 1, lineStyle: 2,
            priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false
          }).setData(bbUp);
        }
        if (bbLo.length) {
          this.mainChart.addLineSeries({
            color: COLORS.bbLine, lineWidth: 1, lineStyle: 2,
            priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false
          }).setData(bbLo);
        }
      }

      // SMAs
      if (this.options.showSMA) {
        const addSma = (getter, color, lw) => {
          const pts = dedup.filter(x => getter(x.r) !== null).map(x => ({ time: x.t, value: getter(x.r) }));
          if (!pts.length) return;
          this.mainChart.addLineSeries({
            color, lineWidth: lw,
            priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false
          }).setData(pts);
        };
        addSma(r => r.sma20, COLORS.sma20, 1.4);
        addSma(r => r.sma50, COLORS.sma50, 1.4);
        if (!isIntraday) addSma(r => r.sma200, COLORS.sma200, 1.7);
      }

      // Reference Price Lines (TP1 / ATR Stop)
      if (this.options.refLines && this.options.refLines.length) {
        for (const rl of this.options.refLines) {
          if (!Number.isFinite(rl.price) || rl.price <= 0) continue;
          primarySeries.createPriceLine({
            price: rl.price,
            color: rl.color,
            lineWidth: 1,
            lineStyle: 2,
            axisLabelVisible: true,
            title: rl.label
          });
        }
      }

      // Trade Markers
      if (this.options.showMarkers && this.markers.length && !isIntraday) {
        const validSet = new Set(dedup.map(x => timeKey(x.t)));
        const tvMarkers = [];
        for (const m of this.markers) {
          const mt = toChartTime(m.d, false);
          if (!validSet.has(timeKey(mt))) continue;
          if (m.type === 'BUY') {
            tvMarkers.push({ time: mt, position: 'belowBar', color: COLORS.buyMarker, shape: 'arrowUp', text: '' });
          } else {
            const col = m.type === 'STOP' ? COLORS.stopMarker : (m.type === 'PARTIAL' ? COLORS.partialMarker : COLORS.sellMarker);
            tvMarkers.push({ time: mt, position: 'aboveBar', color: col, shape: 'arrowDown', text: '' });
          }
        }
        tvMarkers.sort((a, b) => String(a.time).localeCompare(String(b.time)));
        if (tvMarkers.length) primarySeries.setMarkers(tvMarkers);
      }

      // --- 2. SUB CHART (Synchronized TimeScale) ---
      if (this.subContainer) {
        this.subChart = LWC.createChart(this.subContainer, Object.assign({}, commonOpts, {
          width: sw,
          height: sh
        }));
        const mode = this.options.subMode || 'rsi';
        let subTitle = '';

        if (mode === 'rsi') {
          subTitle = 'RSI(14) 파랑 · RSI(2) 노랑';
          const sRsi2 = this.subChart.addLineSeries({ color: 'rgba(251, 191, 36, 0.55)', lineWidth: 1, priceLineVisible: false, lastValueVisible: false });
          sRsi2.setData(dedup.filter(x => x.r.rsi2 !== null).map(x => ({ time: x.t, value: x.r.rsi2 })));
          const sRsi14 = this.subChart.addLineSeries({ color: '#38bdf8', lineWidth: 2, priceLineVisible: false });
          sRsi14.setData(dedup.filter(x => x.r.rsi14 !== null).map(x => ({ time: x.t, value: x.r.rsi14 })));
          sRsi14.createPriceLine({ price: 70, color: 'rgba(244,63,94,0.45)', lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: '' });
          sRsi14.createPriceLine({ price: 30, color: 'rgba(16,185,129,0.45)', lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: '' });
        } else if (mode === 'score') {
          subTitle = '매수 매력도(초록) vs 매도 압력(빨강)';
          const sEn = this.subChart.addLineSeries({ color: '#10b981', lineWidth: 2, priceLineVisible: false });
          sEn.setData(dedup.map(x => ({ time: x.t, value: x.r.entryScore })));
          const sEx = this.subChart.addLineSeries({ color: '#f43f5e', lineWidth: 1.5, priceLineVisible: false });
          sEx.setData(dedup.map(x => ({ time: x.t, value: x.r.exitScore })));
          sEn.createPriceLine({ price: 55, color: 'rgba(16,185,129,0.4)', lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: '' });
          sEn.createPriceLine({ price: 72, color: 'rgba(245,158,11,0.45)', lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: '' });
        } else if (mode === 'drawdown') {
          subTitle = isIntraday ? 'SOXL 60봉 낙폭(%) · SOXX(보라)' : 'SOXL 60일 낙폭(%) · SOXX(보라)';
          const sDd = this.subChart.addAreaSeries({
            lineColor: '#f43f5e', topColor: 'rgba(244, 63, 94, 0.04)', bottomColor: 'rgba(244, 63, 94, 0.28)', lineWidth: 1.6, priceLineVisible: false
          });
          sDd.setData(dedup.map(x => ({ time: x.t, value: x.r.dd60 })));
          const soxxPts = dedup.filter(x => x.r.soxxDd60 !== null).map(x => ({ time: x.t, value: x.r.soxxDd60 }));
          if (soxxPts.length) {
            this.subChart.addLineSeries({ color: '#a855f7', lineWidth: 1.3, priceLineVisible: false, lastValueVisible: false }).setData(soxxPts);
          }
        } else if (mode === 'macro') {
          subTitle = 'VIX 공포지수(주황) · 20평균(점선)';
          const vixPts = dedup.filter(x => x.r.vix !== null).map(x => ({ time: x.t, value: x.r.vix }));
          if (vixPts.length) {
            const sVix = this.subChart.addLineSeries({ color: '#f59e0b', lineWidth: 2, priceLineVisible: false });
            sVix.setData(vixPts);
            sVix.createPriceLine({ price: 25, color: 'rgba(244,63,94,0.45)', lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: '' });
            const vmaPts = dedup.filter(x => x.r.vixSma20 !== null).map(x => ({ time: x.t, value: x.r.vixSma20 }));
            if (vmaPts.length) {
              this.subChart.addLineSeries({ color: 'rgba(148,163,184,0.6)', lineWidth: 1, lineStyle: 2, priceLineVisible: false, lastValueVisible: false }).setData(vmaPts);
            }
          }
        }

        // Compact pane label overlay
        const lbl = document.createElement('div');
        lbl.className = 'tv-sub-label';
        lbl.textContent = subTitle;
        this.subContainer.appendChild(lbl);

        // Bidirectional logical range sync (60fps pinch-zoom & pan lockstep!)
        this.mainChart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
          if (this.isSyncing || !range || !this.subChart) return;
          this.isSyncing = true;
          try { this.subChart.timeScale().setVisibleLogicalRange(range); } catch {}
          this.isSyncing = false;
        });
        this.subChart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
          if (this.isSyncing || !range || !this.mainChart) return;
          this.isSyncing = true;
          try { this.mainChart.timeScale().setVisibleLogicalRange(range); } catch {}
          this.isSyncing = false;
        });

        this.subChart.subscribeCrosshairMove((param) => {
          if (!param || !param.time) return;
          const rec = this.recordByTime.get(timeKey(param.time));
          if (rec) this._showTooltipForRecord(rec);
        });
      }

      // Crosshair tooltip on main chart
      this.mainChart.subscribeCrosshairMove((param) => {
        if (!param || !param.time || !param.point || param.point.x < 0 || param.point.y < 0) {
          this._hideTooltip();
          return;
        }
        const rec = this.recordByTime.get(timeKey(param.time));
        if (rec) this._showTooltipForRecord(rec);
        else this._hideTooltip();
      });

      this.mainChart.timeScale().fitContent();
      if (this.subChart) this.subChart.timeScale().fitContent();
    }

    _renderFallbackText() {
      if (this.mainContainer) {
        this.mainContainer.innerHTML = '<div style="padding:40px;text-align:center;color:#94a3b8;font-size:13px;">차트 라이브러리(lightweight-charts)를 불러오지 못했습니다. 페이지를 새로고침해 주세요.</div>';
      }
    }
  }

  function renderEquityChart(canvas, btResult, useLogScale = false) {
    if (!canvas || !btResult || !btResult.equityCurve.length) return;
    const { ctx, w, h } = setupCanvas(canvas);
    const pad = { left: 10, right: 64, top: 22, bottom: 24 };
    const plotW = w - pad.left - pad.right;
    const plotH = h - pad.top - pad.bottom;
    const curve = btResult.equityCurve;
    const n = curve.length;

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = COLORS.bg;
    ctx.fillRect(0, 0, w, h);

    const mapYVal = (v) => useLogScale ? Math.log10(Math.max(100, v)) : v;
    let yMin = Infinity, yMax = -Infinity;
    for (const pt of curve) {
      const vals = [pt.equity, pt.soxlBh];
      if (pt.soxxBh !== null) vals.push(pt.soxxBh);
      for (const v of vals) {
        const mv = mapYVal(v);
        if (mv < yMin) yMin = mv;
        if (mv > yMax) yMax = mv;
      }
    }
    const yPad = (yMax - yMin) * 0.08 || 1;
    yMin -= yPad; yMax += yPad;

    const xOf = (i) => pad.left + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW);
    const yOf = (v) => pad.top + plotH - ((mapYVal(v) - yMin) / (yMax - yMin)) * plotH;

    ctx.strokeStyle = COLORS.grid;
    ctx.lineWidth = 1;
    ctx.font = '11px -apple-system, sans-serif';
    ctx.fillStyle = COLORS.axisText;
    ctx.textAlign = 'left';

    for (let t = 0; t <= 4; t++) {
      const mv = yMin + ((yMax - yMin) * t) / 4;
      const rawV = useLogScale ? Math.pow(10, mv) : mv;
      const y = Math.round(pad.top + plotH - (t / 4) * plotH) + 0.5;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(w - pad.right, y);
      ctx.stroke();
      const lbl = rawV >= 1000 ? '$' + (rawV / 1000).toFixed(1) + 'k' : '$' + rawV.toFixed(0);
      ctx.fillText(lbl, w - pad.right + 6, y + 4);
    }

    const xTicks = w < 480 ? 4 : 6;
    ctx.textAlign = 'center';
    for (let t = 0; t < xTicks; t++) {
      const i = Math.floor((t / Math.max(1, xTicks - 1)) * (n - 1));
      ctx.fillText(curve[i].d.slice(0, 7), xOf(i), h - 6);
    }

    const drawSeries = (getter, color, width, dash = null) => {
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      if (dash) ctx.setLineDash(dash);
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < n; i++) {
        const v = getter(curve[i]);
        if (v === null || v === undefined) continue;
        const x = xOf(i), y = yOf(v);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.restore();
    };

    drawSeries(p => p.soxxBh, '#a855f7', 1.4, [4, 3]);
    drawSeries(p => p.soxlBh, '#64748b', 1.5);
    drawSeries(p => p.equity, '#10b981', 2.2);

    ctx.textAlign = 'left';
    ctx.font = '11px -apple-system, sans-serif';
    const items = [
      { label: '선택 전략', color: '#10b981' },
      { label: 'SOXL 단순보유', color: '#94a3b8' },
      { label: 'SOXX 단순보유', color: '#a855f7' }
    ];
    let lx = pad.left + 4;
    for (const it of items) {
      ctx.fillStyle = it.color;
      ctx.fillRect(lx, 7, 10, 3);
      ctx.fillStyle = '#e2e8f0';
      ctx.fillText(it.label, lx + 14, 12);
      lx += ctx.measureText(it.label).width + 26;
    }
  }

  function renderDrawdownCompareChart(canvas, btResult) {
    if (!canvas || !btResult || !btResult.equityCurve.length) return;
    const { ctx, w, h } = setupCanvas(canvas);
    const pad = { left: 10, right: 54, top: 20, bottom: 20 };
    const plotW = w - pad.left - pad.right;
    const plotH = h - pad.top - pad.bottom;
    const ddStrat = btResult.stats.strategy.drawdowns;
    const ddSoxl = btResult.stats.soxlBh.drawdowns;
    const n = ddStrat.length;

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = COLORS.bg;
    ctx.fillRect(0, 0, w, h);

    const yMin = -95, yMax = 0;
    const xOf = (i) => pad.left + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW);
    const yOf = (v) => pad.top + plotH - ((v - yMin) / (yMax - yMin)) * plotH;

    ctx.strokeStyle = COLORS.grid;
    ctx.font = '10px -apple-system, sans-serif';
    ctx.fillStyle = COLORS.axisText;
    ctx.textAlign = 'left';
    for (const tv of [0, -25, -50, -75]) {
      const y = Math.round(yOf(tv)) + 0.5;
      ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(w - pad.right, y); ctx.stroke();
      ctx.fillText(`${tv}%`, w - pad.right + 6, y + 3);
    }

    ctx.beginPath();
    ctx.moveTo(xOf(0), yOf(0));
    for (let i = 0; i < n; i++) ctx.lineTo(xOf(i), yOf(ddSoxl[i]));
    ctx.lineTo(xOf(n - 1), yOf(0));
    ctx.closePath();
    ctx.fillStyle = 'rgba(244, 63, 94, 0.18)';
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(xOf(0), yOf(0));
    for (let i = 0; i < n; i++) ctx.lineTo(xOf(i), yOf(ddStrat[i]));
    ctx.lineTo(xOf(n - 1), yOf(0));
    ctx.closePath();
    ctx.fillStyle = 'rgba(16, 185, 129, 0.28)';
    ctx.fill();

    const strokeArr = (arr, color, lw) => {
      ctx.strokeStyle = color; ctx.lineWidth = lw; ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const x = xOf(i), y = yOf(arr[i]);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    };
    strokeArr(ddSoxl, 'rgba(244, 63, 94, 0.65)', 1.2);
    strokeArr(ddStrat, '#10b981', 1.8);

    ctx.fillStyle = '#cbd5e1';
    ctx.font = '11px -apple-system, sans-serif';
    ctx.fillText('MDD 낙폭 비교: 전략(초록) vs SOXL 단순보유(빨강)', pad.left + 4, 13);
  }

  global.SOXLCharts = {
    InteractivePriceChart,
    renderEquityChart,
    renderDrawdownCompareChart
  };
})(window);
