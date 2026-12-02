/**
 * SOXL ETF 멀티지표 분석 및 과매도 분할매수·역추세 스코어링 엔진 (v2.0)
 * - 순수 바닐라 JS (외부 의존성 없음, PC/iPhone Safari 100% 동작)
 * - SOXL(3x 레버리지) + SOXX/SOX(기초지수) + VIX(공포지수) + TNX(미 10년물 국채금리) + QQQ(나스닥100) 통합 분석
 * - v2.0 업그레이드:
 *   1) 결측치(null) 0 오염 제거 (볼린저/변동성 null-safe 연산)
 *   2) 보조지표 결측 시 동적 가중치 재정규화 + 데이터 신뢰도(HIGH/MEDIUM/LOW) 산출
 *   3) 일봉 vs 15분봉(Yahoo 정규장 / Binance 24H) 연율화·파라미터 분리
 *   4) UI·로직 단일 임계값 상수(THRESHOLDS) 통합 및 매수/매도 충돌 방지
 *   5) iOS Safari 호환 ISO 날짜 파서(parseIsoDateSafe) 및 데이터 신선도(Stale) 판정
 */
(function (global) {
  'use strict';

  const THRESHOLDS = Object.freeze({
    STRONG_BUY: 72,
    BUY: 55,
    SCOUT_BUY: 46,
    PARTIAL_SELL: 55,
    STRONG_SELL: 72
  });

  function parseIsoDateSafe(dateStr) {
    if (!dateStr) return new Date(NaN);
    const s = String(dateStr).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      return new Date(s + 'T00:00:00Z');
    }
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(s)) {
      const iso = s.replace(' ', 'T');
      return new Date(iso.length === 16 ? iso + ':00Z' : iso + 'Z');
    }
    return new Date(s.replace(' ', 'T'));
  }

  function sma(values, period) {
    const out = new Array(values.length).fill(null);
    let sum = 0;
    let validCount = 0;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v !== null && Number.isFinite(v)) {
        sum += v;
        validCount++;
      }
      if (i >= period) {
        const old = values[i - period];
        if (old !== null && Number.isFinite(old)) {
          sum -= old;
          validCount--;
        }
      }
      if (i >= period - 1 && validCount === period) {
        out[i] = sum / period;
      }
    }
    return out;
  }

  function ema(values, period) {
    const out = new Array(values.length).fill(null);
    const k = 2 / (period + 1);
    let sum = 0;
    let count = 0;
    let prev = null;

    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (v === null || !Number.isFinite(v)) continue;
      if (prev === null) {
        sum += v;
        count++;
        if (count === period) {
          prev = sum / period;
          out[i] = prev;
        }
      } else {
        prev = v * k + prev * (1 - k);
        out[i] = prev;
      }
    }
    return out;
  }

  function rsiWilder(closes, period) {
    const out = new Array(closes.length).fill(null);
    if (closes.length <= period) return out;
    let gainSum = 0;
    let lossSum = 0;

    for (let i = 1; i <= period; i++) {
      const diff = closes[i] - closes[i - 1];
      if (diff >= 0) gainSum += diff;
      else lossSum -= diff;
    }

    let avgGain = gainSum / period;
    let avgLoss = lossSum / period;
    out[period] = avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss);

    for (let i = period + 1; i < closes.length; i++) {
      const diff = closes[i] - closes[i - 1];
      const gain = diff > 0 ? diff : 0;
      const loss = diff < 0 ? -diff : 0;
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
      out[i] = avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss);
    }
    return out;
  }

  function computeSparseRsi(vals, period) {
    const out = new Array(vals.length).fill(null);
    const validIndices = [];
    const validVals = [];
    for (let i = 0; i < vals.length; i++) {
      if (vals[i] !== null && Number.isFinite(vals[i]) && vals[i] > 0) {
        validIndices.push(i);
        validVals.push(vals[i]);
      }
    }
    if (validVals.length <= period) return out;
    const sub = rsiWilder(validVals, period);
    for (let k = 0; k < validIndices.length; k++) {
      out[validIndices[k]] = sub[k];
    }
    return out;
  }

  function stochRsi(rsiArr, stochPeriod = 14, kSmooth = 3, dSmooth = 3) {
    const raw = new Array(rsiArr.length).fill(null);
    for (let i = stochPeriod - 1; i < rsiArr.length; i++) {
      let minV = Infinity;
      let maxV = -Infinity;
      let ok = true;
      for (let j = i - stochPeriod + 1; j <= i; j++) {
        if (rsiArr[j] === null) { ok = false; break; }
        if (rsiArr[j] < minV) minV = rsiArr[j];
        if (rsiArr[j] > maxV) maxV = rsiArr[j];
      }
      if (!ok) continue;
      raw[i] = maxV === minV ? 50 : ((rsiArr[i] - minV) / (maxV - minV)) * 100;
    }
    const k = sma(raw, kSmooth);
    const d = sma(k, dSmooth);
    return { k, d };
  }

  function williamsR(bars, period = 14) {
    const out = new Array(bars.length).fill(null);
    for (let i = period - 1; i < bars.length; i++) {
      let hi = -Infinity;
      let lo = Infinity;
      for (let j = i - period + 1; j <= i; j++) {
        if (bars[j].h > hi) hi = bars[j].h;
        if (bars[j].l < lo) lo = bars[j].l;
      }
      out[i] = hi === lo ? -50 : -100 * ((hi - bars[i].c) / (hi - lo));
    }
    return out;
  }

  function mfi(bars, period = 14) {
    const out = new Array(bars.length).fill(null);
    if (bars.length <= period) return out;
    const tp = bars.map(b => (b.h + b.l + b.c) / 3);
    const pos = new Array(bars.length).fill(0);
    const neg = new Array(bars.length).fill(0);

    for (let i = 1; i < bars.length; i++) {
      const rmf = tp[i] * Math.max(0, bars[i].v || 0);
      if (tp[i] > tp[i - 1]) pos[i] = rmf;
      else if (tp[i] < tp[i - 1]) neg[i] = rmf;
    }

    let posSum = 0;
    let negSum = 0;
    for (let i = 1; i < bars.length; i++) {
      posSum += pos[i];
      negSum += neg[i];
      if (i > period) {
        posSum -= pos[i - period];
        negSum -= neg[i - period];
      }
      if (i >= period) {
        if (posSum === 0 && negSum === 0) out[i] = 50;
        else if (negSum === 0) out[i] = 100;
        else out[i] = 100 - 100 / (1 + posSum / negSum);
      }
    }
    return out;
  }

  /**
   * Null-safe Bollinger Bands (never coerces missing values to 0).
   */
  function bollinger(closes, period = 20, mult = 2.0) {
    const mid = sma(closes, period);
    const upper = new Array(closes.length).fill(null);
    const lower = new Array(closes.length).fill(null);
    const pctB = new Array(closes.length).fill(null);
    const width = new Array(closes.length).fill(null);

    for (let i = period - 1; i < closes.length; i++) {
      const m = mid[i];
      if (m === null || closes[i] === null || !Number.isFinite(closes[i])) continue;
      let varSum = 0;
      let valid = true;
      for (let j = i - period + 1; j <= i; j++) {
        if (closes[j] === null || !Number.isFinite(closes[j])) { valid = false; break; }
        const d = closes[j] - m;
        varSum += d * d;
      }
      if (!valid) continue;
      const sd = Math.sqrt(varSum / period);
      upper[i] = m + mult * sd;
      lower[i] = m - mult * sd;
      const span = upper[i] - lower[i];
      pctB[i] = span === 0 ? 0.5 : (closes[i] - lower[i]) / span;
      width[i] = m === 0 ? 0 : (span / m) * 100;
    }
    return { mid, upper, lower, pctB, width };
  }

  function macd(closes, fast = 12, slow = 26, sig = 9) {
    const eFast = ema(closes, fast);
    const eSlow = ema(closes, slow);
    const line = closes.map((_, i) => (eFast[i] !== null && eSlow[i] !== null ? eFast[i] - eSlow[i] : null));
    const signal = ema(line, sig);
    const hist = line.map((v, i) => (v !== null && signal[i] !== null ? v - signal[i] : null));
    return { line, signal, hist };
  }

  function atrWilder(bars, period = 14) {
    const tr = new Array(bars.length).fill(0);
    for (let i = 0; i < bars.length; i++) {
      if (i === 0) {
        tr[i] = bars[i].h - bars[i].l;
      } else {
        const hl = bars[i].h - bars[i].l;
        const hc = Math.abs(bars[i].h - bars[i - 1].c);
        const lc = Math.abs(bars[i].l - bars[i - 1].c);
        tr[i] = Math.max(hl, hc, lc);
      }
    }
    const atr = new Array(bars.length).fill(null);
    if (bars.length <= period) return atr;
    let sum = 0;
    for (let i = 1; i <= period; i++) sum += tr[i];
    let prev = sum / period;
    atr[period] = prev;
    for (let i = period + 1; i < bars.length; i++) {
      prev = (prev * (period - 1) + tr[i]) / period;
      atr[i] = prev;
    }
    return atr;
  }

  function adxWilder(bars, period = 14) {
    const len = bars.length;
    const adx = new Array(len).fill(null);
    const plusDI = new Array(len).fill(null);
    const minusDI = new Array(len).fill(null);
    if (len < period * 2 + 1) return { adx, plusDI, minusDI };

    const tr = new Array(len).fill(0);
    const pdm = new Array(len).fill(0);
    const mdm = new Array(len).fill(0);

    for (let i = 1; i < len; i++) {
      const upMove = bars[i].h - bars[i - 1].h;
      const downMove = bars[i - 1].l - bars[i].l;
      pdm[i] = upMove > downMove && upMove > 0 ? upMove : 0;
      mdm[i] = downMove > upMove && downMove > 0 ? downMove : 0;
      tr[i] = Math.max(
        bars[i].h - bars[i].l,
        Math.abs(bars[i].h - bars[i - 1].c),
        Math.abs(bars[i].l - bars[i - 1].c)
      );
    }

    let trS = 0, pS = 0, mS = 0;
    for (let i = 1; i <= period; i++) {
      trS += tr[i]; pS += pdm[i]; mS += mdm[i];
    }

    const dx = new Array(len).fill(null);
    for (let i = period; i < len; i++) {
      if (i > period) {
        trS = trS - trS / period + tr[i];
        pS = pS - pS / period + pdm[i];
        mS = mS - mS / period + mdm[i];
      }
      const pdi = trS === 0 ? 0 : (100 * pS) / trS;
      const mdi = trS === 0 ? 0 : (100 * mS) / trS;
      plusDI[i] = pdi;
      minusDI[i] = mdi;
      const denom = pdi + mdi;
      dx[i] = denom === 0 ? 0 : (100 * Math.abs(pdi - mdi)) / denom;
    }

    let dxSum = 0;
    for (let i = period; i < period * 2; i++) dxSum += dx[i] || 0;
    let prevAdx = dxSum / period;
    adx[period * 2 - 1] = prevAdx;
    for (let i = period * 2; i < len; i++) {
      prevAdx = (prevAdx * (period - 1) + (dx[i] || 0)) / period;
      adx[i] = prevAdx;
    }
    return { adx, plusDI, minusDI };
  }

  function rollingDrawdown(bars, window) {
    const out = new Array(bars.length).fill(0);
    for (let i = 0; i < bars.length; i++) {
      const start = window ? Math.max(0, i - window + 1) : 0;
      let peak = -Infinity;
      for (let j = start; j <= i; j++) {
        if (bars[j].h > peak) peak = bars[j].h;
      }
      out[i] = peak > 0 ? ((bars[i].c / peak) - 1) * 100 : 0;
    }
    return out;
  }

  /**
   * Null-safe annualized historical volatility with timeframe-aware barsPerYear.
   */
  function historicalVolatility(closes, period = 20, barsPerYear = 252) {
    const out = new Array(closes.length).fill(null);
    const rets = new Array(closes.length).fill(null);
    for (let i = 1; i < closes.length; i++) {
      const cur = closes[i];
      const prev = closes[i - 1];
      if (cur !== null && prev !== null && Number.isFinite(cur) && Number.isFinite(prev) && cur > 0 && prev > 0) {
        rets[i] = Math.log(cur / prev);
      }
    }
    const annScale = Math.sqrt(Math.max(1, barsPerYear)) * 100;
    for (let i = period; i < closes.length; i++) {
      let sum = 0, cnt = 0;
      for (let j = i - period + 1; j <= i; j++) {
        if (rets[j] !== null) { sum += rets[j]; cnt++; }
      }
      if (cnt < period) continue;
      const mean = sum / cnt;
      let sq = 0;
      for (let j = i - period + 1; j <= i; j++) {
        const d = rets[j] - mean;
        sq += d * d;
      }
      const barStd = Math.sqrt(sq / (cnt - 1));
      out[i] = barStd * annScale;
    }
    return out;
  }

  function alignSeriesByDate(targetDates, auxBars) {
    if (!auxBars || !auxBars.length) return new Array(targetDates.length).fill(null);
    const sortedAux = auxBars.slice().sort((a, b) => String(a.d).localeCompare(String(b.d)));
    const map = new Map();
    for (const b of sortedAux) map.set(b.d, b);

    const aligned = new Array(targetDates.length).fill(null);
    let lastBar = null;
    let auxIdx = 0;
    for (let i = 0; i < targetDates.length; i++) {
      const dt = targetDates[i];
      while (auxIdx < sortedAux.length && sortedAux[auxIdx].d <= dt) {
        lastBar = sortedAux[auxIdx];
        auxIdx++;
      }
      if (map.has(dt)) {
        lastBar = map.get(dt);
      }
      aligned[i] = lastBar;
    }
    return aligned;
  }

  function computeAlignedDrawdown(alignedBars, window) {
    const out = new Array(alignedBars.length).fill(null);
    for (let i = 0; i < alignedBars.length; i++) {
      if (!alignedBars[i]) continue;
      const start = Math.max(0, i - window + 1);
      let peak = -Infinity;
      for (let j = start; j <= i; j++) {
        if (alignedBars[j] && alignedBars[j].h > peak) peak = alignedBars[j].h;
      }
      out[i] = peak > 0 ? ((alignedBars[i].c / peak) - 1) * 100 : null;
    }
    return out;
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  /**
   * Build complete aligned analytical dataset + daily/intraday entry & exit scores + dynamic renormalization.
   */
  function analyzeMarketData(rawPayload, options = {}) {
    const soxlBars = rawPayload.series.SOXL.bars;
    const n = soxlBars.length;
    const isIntraday = Boolean(options.isIntraday || rawPayload.isIntraday || (n > 0 && String(soxlBars[0].d).length > 10));
    const isBinance24h = Boolean(options.source === 'binance' || rawPayload.source === 'binance');
    const interval = options.interval || rawPayload.interval || (isIntraday ? '15m' : '1d');

    // Timeframe-accurate annualization factor
    let barsPerYear = 252;
    if (isIntraday) {
      const minMap = { '5m': 5, '15m': 15, '30m': 30, '60m': 60, '1h': 60 };
      const mins = minMap[interval] || 15;
      barsPerYear = isBinance24h ? Math.round((365 * 24 * 60) / mins) : Math.round((252 * 390) / mins);
    }

    const dates = soxlBars.map(b => b.d);
    const closes = soxlBars.map(b => b.c);
    const vols = soxlBars.map(b => b.v || 0);

    // Core SOXL indicators
    const sma5 = sma(closes, 5);
    const sma20 = sma(closes, 20);
    const sma50 = sma(closes, 50);
    const sma200 = sma(closes, 200);
    const rsi14 = rsiWilder(closes, 14);
    const rsi2 = rsiWilder(closes, 2);
    const sRsi = stochRsi(rsi14, 14, 3, 3);
    const willR = williamsR(soxlBars, 14);
    const mfi14 = mfi(soxlBars, 14);
    const bb = bollinger(closes, 20, 2.0);
    const macdObj = macd(closes, 12, 26, 9);
    const atr14 = atrWilder(soxlBars, 14);
    const adxObj = adxWilder(soxlBars, 14);
    const dd60 = rollingDrawdown(soxlBars, 60);
    const dd252 = rollingDrawdown(soxlBars, isIntraday ? 130 : 252);
    const hv20 = historicalVolatility(closes, 20, barsPerYear);
    const volSma20 = sma(vols, 20);

    // Underlying SOXX (fallback to SOX) — null-safe, ZERO pollution prevented!
    const soxxSource = rawPayload.series.SOXX || rawPayload.series.SOX || null;
    const soxxAligned = soxxSource ? alignSeriesByDate(dates, soxxSource.bars) : null;
    const soxxCloses = soxxAligned ? soxxAligned.map(b => (b && Number.isFinite(b.c) && b.c > 0 ? b.c : null)) : null;
    const soxxSma50 = soxxCloses ? sma(soxxCloses, 50) : null;
    const soxxSma200 = soxxCloses ? sma(soxxCloses, 200) : null;
    const soxxRsi14 = soxxCloses ? computeSparseRsi(soxxCloses, 14) : new Array(n).fill(null);
    const soxxBb = soxxCloses ? bollinger(soxxCloses, 20, 2.0) : null;
    const soxxDd60 = soxxAligned ? computeAlignedDrawdown(soxxAligned, 60) : new Array(n).fill(null);
    const soxxDd252 = soxxAligned ? computeAlignedDrawdown(soxxAligned, isIntraday ? 130 : 252) : new Array(n).fill(null);
    const soxxHv20 = soxxCloses ? historicalVolatility(soxxCloses, 20, barsPerYear) : new Array(n).fill(null);

    // VIX
    const vixAligned = rawPayload.series.VIX ? alignSeriesByDate(dates, rawPayload.series.VIX.bars) : null;
    const vixCloses = vixAligned ? vixAligned.map(b => (b && Number.isFinite(b.c) ? b.c : null)) : new Array(n).fill(null);
    const vixSma20 = sma(vixCloses, 20);

    // TNX (US 10Y yield)
    const tnxAligned = rawPayload.series.TNX ? alignSeriesByDate(dates, rawPayload.series.TNX.bars) : null;
    const tnxYield = tnxAligned ? tnxAligned.map(b => {
      if (!b || !Number.isFinite(b.c)) return null;
      return b.c > 20 ? b.c / 10 : b.c;
    }) : new Array(n).fill(null);
    const tnxSma50 = sma(tnxYield, 50);

    // QQQ for Semiconductor Relative Strength (SOXX / QQQ)
    const qqqAligned = rawPayload.series.QQQ ? alignSeriesByDate(dates, rawPayload.series.QQQ.bars) : null;
    const rsRatio = new Array(n).fill(null);
    for (let i = 0; i < n; i++) {
      if (soxxAligned && soxxAligned[i] && qqqAligned && qqqAligned[i] && qqqAligned[i].c > 0) {
        rsRatio[i] = soxxAligned[i].c / qqqAligned[i].c;
      }
    }

    // Intraday thresholds are naturally tighter per-bar than daily moves
    const ddScale = isIntraday ? 0.35 : 1.0;
    const dispScale = isIntraday ? 0.40 : 1.0;

    const records = new Array(n);

    for (let i = 0; i < n; i++) {
      const b = soxlBars[i];
      const prevC = i > 0 ? soxlBars[i - 1].c : b.c;
      const dayRet = prevC > 0 ? ((b.c / prevC) - 1) * 100 : 0;
      const disp20 = sma20[i] ? ((b.c / sma20[i]) - 1) * 100 : null;
      const disp50 = sma50[i] ? ((b.c / sma50[i]) - 1) * 100 : null;
      const disp200 = sma200[i] ? ((b.c / sma200[i]) - 1) * 100 : null;
      const atrPct = atr14[i] && b.c > 0 ? (atr14[i] / b.c) * 100 : null;
      const volRatio = volSma20[i] && volSma20[i] > 0 ? (b.v / volSma20[i]) : null;

      // VIX peak/reversal check over last 3 bars
      const vixVal = vixCloses[i];
      const vixRatio20 = (vixVal !== null && vixSma20[i]) ? vixVal / vixSma20[i] : null;
      let vixHigh3 = vixVal;
      for (let k = Math.max(0, i - 3); k <= i; k++) {
        if (vixCloses[k] !== null && (vixHigh3 === null || vixCloses[k] > vixHigh3)) vixHigh3 = vixCloses[k];
      }
      const vixReversingDown = vixVal !== null && vixHigh3 !== null && i > 0 && vixCloses[i - 1] !== null
        && vixHigh3 >= 24 && vixVal < vixHigh3 * 0.94 && vixVal < vixCloses[i - 1];
      const vixSpiking = vixVal !== null && vixRatio20 !== null && vixVal >= 26 && vixRatio20 >= 1.22 && !vixReversingDown;

      // TNX 20-bar bps change (daily only meaningful)
      const tnxVal = tnxYield[i];
      const tnx20dBps = (!isIntraday && tnxVal !== null && i >= 20 && tnxYield[i - 20] !== null)
        ? (tnxVal - tnxYield[i - 20]) * 100
        : null;

      // Relative strength 20-bar momentum
      const rsMom20 = (!isIntraday && rsRatio[i] !== null && i >= 20 && rsRatio[i - 20] !== null && rsRatio[i - 20] > 0)
        ? ((rsRatio[i] / rsRatio[i - 20]) - 1) * 100
        : null;

      // SOXX metrics
      const soxxC = soxxAligned && soxxAligned[i] ? soxxAligned[i].c : null;
      const soxxAbove200 = (!isIntraday && soxxC !== null && soxxSma200 && soxxSma200[i] !== null) ? soxxC >= soxxSma200[i] : null;
      const soxxDisp200 = (!isIntraday && soxxC !== null && soxxSma200 && soxxSma200[i]) ? ((soxxC / soxxSma200[i]) - 1) * 100 : null;
      const soxxSma50Falling = (soxxSma50 && i >= 5 && soxxSma50[i] !== null && soxxSma50[i - 5] !== null)
        ? soxxSma50[i] < soxxSma50[i - 5]
        : false;
      const soxxPctB = (soxxBb && soxxC !== null) ? soxxBb.pctB[i] : null;

      // Estimated annualized 3x daily volatility drag = 3 * sigma_underlying^2 + ETF fee/swap drag
      const uHv = soxxHv20[i] !== null ? soxxHv20[i] : (hv20[i] !== null ? hv20[i] / 3 : null);
      const volDragAnnual = uHv !== null ? 3 * Math.pow(uHv / 100, 2) * 100 : null;
      const expenseFinancingDrag = tnxVal !== null ? (0.75 + Math.max(0, tnxVal * 0.75)) : 3.8;
      const totalDragAnnual = volDragAnnual !== null ? volDragAnnual + expenseFinancingDrag : null;

      // --- 1. REGIME CLASSIFICATION ---
      let regime = 'BULL';
      let regimeLabel = isIntraday ? '단기 상승 흐름' : '상승 추세 (우호적)';
      let regimeRiskLevel = 1;

      if (vixSpiking && (soxxAbove200 === false || dd60[i] <= -28 * ddScale)) {
        regime = 'PANIC';
        regimeLabel = '공포 급등 · 투매 경계';
        regimeRiskLevel = 4;
      } else if (!isIntraday && soxxAbove200 === false && soxxSma50Falling) {
        regime = 'BEAR';
        regimeLabel = '하락 레짐 (SOXX 200일선 하회)';
        regimeRiskLevel = 3;
      } else if (isIntraday && sma50[i] !== null && b.c < sma50[i] && dd60[i] <= -10) {
        regime = 'BEAR';
        regimeLabel = '단기 하락 압력 (50봉선 하회)';
        regimeRiskLevel = 3;
      } else if (soxxAbove200 === false || dd60[i] <= -18 * ddScale || (vixVal !== null && vixVal >= 22)) {
        regime = 'CORRECTION';
        regimeLabel = isIntraday ? '단기 조정 구간' : '조정 국면 (변동성 확대)';
        regimeRiskLevel = 2;
      }

      // --- 2. ENTRY OPPORTUNITY SCORE (Dynamic Weight Renormalization to 0~100) ---
      let entryMaxPossible = 0;
      const missingFactors = [];

      // Factor A: SOXL Oversold Momentum (max 30)
      let fEntryMom = 0;
      let fEntryMomMax = 0;
      const r14 = rsi14[i];
      if (r14 !== null) {
        fEntryMomMax += 14;
        if (r14 <= 25) fEntryMom += 14;
        else if (r14 <= 30) fEntryMom += 12;
        else if (r14 <= 35) fEntryMom += 9;
        else if (r14 <= 40) fEntryMom += 5.5;
        else if (r14 <= 45) fEntryMom += 2.5;
      }
      const r2 = rsi2[i];
      if (r2 !== null) {
        fEntryMomMax += 8;
        if (r2 <= 5) fEntryMom += 8;
        else if (r2 <= 10) fEntryMom += 6.5;
        else if (r2 <= 20) fEntryMom += 4;
        else if (r2 <= 30) fEntryMom += 2;
      }
      const sk = sRsi.k[i];
      const wr = willR[i];
      const mf = mfi14[i];
      let auxMom = 0;
      if (sk !== null || wr !== null || mf !== null) {
        fEntryMomMax += 8;
        if (sk !== null && sk <= 15) auxMom += 3;
        else if (sk !== null && sk <= 25) auxMom += 1.5;
        if (wr !== null && wr <= -85) auxMom += 2.5;
        else if (wr !== null && wr <= -75) auxMom += 1;
        if (mf !== null && mf <= 25) auxMom += 2.5;
        else if (mf !== null && mf <= 35) auxMom += 1.2;
        fEntryMom += Math.min(8, auxMom);
      }
      entryMaxPossible += fEntryMomMax;

      // Factor B: Bollinger Band, Disparity & Drawdown (max 25)
      let fEntryBand = 0;
      let fEntryBandMax = 0;
      const pb = bb.pctB[i];
      if (pb !== null) {
        fEntryBandMax += 10;
        if (pb <= -0.05) fEntryBand += 10;
        else if (pb <= 0.05) fEntryBand += 8.5;
        else if (pb <= 0.15) fEntryBand += 6;
        else if (pb <= 0.25) fEntryBand += 3.5;
        else if (pb <= 0.35) fEntryBand += 1.5;
      }
      const d60 = dd60[i];
      const d252 = dd252[i];
      fEntryBandMax += 10;
      let ddPts = 0;
      if (d60 <= -38 * ddScale) ddPts += 9;
      else if (d60 <= -28 * ddScale) ddPts += 7.5;
      else if (d60 <= -20 * ddScale) ddPts += 5.5;
      else if (d60 <= -13 * ddScale) ddPts += 3;
      else if (d60 <= -8 * ddScale) ddPts += 1.5;
      if (d252 <= -45 * ddScale) ddPts += 1.5;
      fEntryBand += Math.min(10, ddPts);

      if (disp20 !== null) {
        fEntryBandMax += 5;
        if (disp20 <= -18 * dispScale) fEntryBand += 5;
        else if (disp20 <= -12 * dispScale) fEntryBand += 3.5;
        else if (disp20 <= -7 * dispScale) fEntryBand += 2;
      }
      entryMaxPossible += fEntryBandMax;

      // Factor C: Underlying SOXX Alignment (max 20) — ONLY counted if SOXX is present!
      let fEntryUnder = 0;
      let fEntryUnderMax = 0;
      const sr14 = soxxRsi14[i];
      if (soxxC !== null && sr14 !== null) {
        fEntryUnderMax += 10;
        if (sr14 <= 28) fEntryUnder += 10;
        else if (sr14 <= 34) fEntryUnder += 8;
        else if (sr14 <= 40) fEntryUnder += 5;
        else if (sr14 <= 46) fEntryUnder += 2.5;
        if (soxxPctB !== null) {
          fEntryUnderMax += 4;
          if (soxxPctB <= 0.05) fEntryUnder += 4;
          else if (soxxPctB <= 0.20) fEntryUnder += 2.5;
        }
        if (soxxDd60[i] !== null) {
          fEntryUnderMax += 2;
          if (soxxDd60[i] <= -15 * ddScale) fEntryUnder += 2;
          else if (soxxDd60[i] <= -9 * ddScale) fEntryUnder += 1;
        }
        if (!isIntraday && soxxAbove200 !== null) {
          fEntryUnderMax += 4;
          if (soxxAbove200 === true) fEntryUnder += 4;
          else if (soxxDisp200 !== null && soxxDisp200 <= -14) fEntryUnder += 2;
        }
        fEntryUnder = Math.min(fEntryUnderMax, fEntryUnder);
        entryMaxPossible += fEntryUnderMax;
      } else {
        missingFactors.push('SOXX 기초지수');
      }

      // Factor D: Macro & Volatility Regime (max 15) — ONLY counted if present!
      let fEntryMacro = 0;
      let fEntryMacroMax = 0;
      if (vixVal !== null) {
        fEntryMacroMax += 9;
        if (vixReversingDown) fEntryMacro += 9;
        else if (vixVal >= 22 && vixVal < 28) fEntryMacro += 6;
        else if (vixVal >= 28 && !vixSpiking) fEntryMacro += 5.5;
        else if (vixSpiking) fEntryMacro += 2.5;
        else if (vixVal >= 16) fEntryMacro += 4;
        else fEntryMacro += 2;
      } else {
        missingFactors.push('VIX 공포지수');
      }
      if (tnx20dBps !== null) {
        fEntryMacroMax += 4;
        if (tnx20dBps <= -15) fEntryMacro += 4;
        else if (tnx20dBps <= 15) fEntryMacro += 2.5;
        else if (tnx20dBps <= 35) fEntryMacro += 1;
      } else if (!isIntraday) {
        missingFactors.push('미 10년물 금리');
      }
      if (rsMom20 !== null) {
        fEntryMacroMax += 2;
        if (rsMom20 <= -6 && dayRet > 0) fEntryMacro += 2;
        else if (rsMom20 >= 0) fEntryMacro += 1.5;
      }
      fEntryMacro = Math.min(fEntryMacroMax, fEntryMacro);
      entryMaxPossible += fEntryMacroMax;

      // Factor E: Reversal / Capitulation Confirmation (max 10)
      let fEntryConfirm = 0;
      const fEntryConfirmMax = 10;
      const prevR2 = i > 0 ? rsi2[i - 1] : null;
      const bullishTurn = (b.c > b.o) || (r2 !== null && prevR2 !== null && prevR2 <= 15 && r2 > prevR2 + 3);
      const lowerWickRatio = (b.h > b.l) ? (Math.min(b.o, b.c) - b.l) / (b.h - b.l) : 0;
      if (bullishTurn && (r14 !== null && r14 <= 42)) fEntryConfirm += 4;
      else if (lowerWickRatio >= 0.45 && (r14 !== null && r14 <= 40)) fEntryConfirm += 3;

      const hist = macdObj.hist[i];
      const prevHist = i > 0 ? macdObj.hist[i - 1] : null;
      if (hist !== null && prevHist !== null && hist < 0 && hist > prevHist) {
        fEntryConfirm += 3;
      }
      if (volRatio !== null && volRatio >= 1.55 && (r14 !== null && r14 <= 40)) {
        fEntryConfirm += 3;
      }
      fEntryConfirm = Math.min(10, fEntryConfirm);
      entryMaxPossible += fEntryConfirmMax;

      const rawEntrySum = fEntryMom + fEntryBand + fEntryUnder + fEntryMacro + fEntryConfirm;
      const entryScore = entryMaxPossible > 0
        ? Math.round(clamp((rawEntrySum / entryMaxPossible) * 100, 0, 100))
        : 0;

      // --- 3. EXIT / OVERBOUGHT SCORE (Dynamic Weight Renormalization to 0~100) ---
      let exitMaxPossible = 0;

      // Factor A: SOXL Overbought Momentum (max 32)
      let fExitMom = 0;
      let fExitMomMax = 0;
      if (r14 !== null) {
        fExitMomMax += 16;
        if (r14 >= 76) fExitMom += 16;
        else if (r14 >= 70) fExitMom += 13;
        else if (r14 >= 65) fExitMom += 9;
        else if (r14 >= 60) fExitMom += 5;
      }
      if (r2 !== null) {
        fExitMomMax += 8;
        if (r2 >= 95) fExitMom += 8;
        else if (r2 >= 88) fExitMom += 6;
        else if (r2 >= 80) fExitMom += 3;
      }
      if (sk !== null || wr !== null || mf !== null) {
        fExitMomMax += 8;
        let auxExitMom = 0;
        if (sk !== null && sk >= 85) auxExitMom += 3;
        else if (sk !== null && sk >= 75) auxExitMom += 1.5;
        if (wr !== null && wr >= -12) auxExitMom += 2.5;
        if (mf !== null && mf >= 76) auxExitMom += 2.5;
        else if (mf !== null && mf >= 68) auxExitMom += 1.2;
        fExitMom += Math.min(8, auxExitMom);
      }
      exitMaxPossible += fExitMomMax;

      // Factor B: Band & Disparity Overextension (max 26)
      let fExitBand = 0;
      let fExitBandMax = 0;
      if (pb !== null) {
        fExitBandMax += 12;
        if (pb >= 1.05) fExitBand += 12;
        else if (pb >= 0.95) fExitBand += 9;
        else if (pb >= 0.85) fExitBand += 5.5;
        else if (pb >= 0.75) fExitBand += 2.5;
      }
      if (disp20 !== null) {
        fExitBandMax += 10;
        if (disp20 >= 22 * dispScale) fExitBand += 10;
        else if (disp20 >= 15 * dispScale) fExitBand += 7;
        else if (disp20 >= 10 * dispScale) fExitBand += 4;
      }
      if (disp50 !== null) {
        fExitBandMax += 4;
        if (disp50 >= 28 * dispScale) fExitBand += 4;
        else if (disp50 >= 20 * dispScale) fExitBand += 2;
      }
      fExitBand = Math.min(fExitBandMax, fExitBand);
      exitMaxPossible += fExitBandMax;

      // Factor C: Underlying SOXX Overbought (max 18)
      let fExitUnder = 0;
      let fExitUnderMax = 0;
      if (soxxC !== null && sr14 !== null) {
        fExitUnderMax += 10;
        if (sr14 >= 74) fExitUnder += 10;
        else if (sr14 >= 68) fExitUnder += 7.5;
        else if (sr14 >= 62) fExitUnder += 4;
        if (soxxPctB !== null) {
          fExitUnderMax += 8;
          if (soxxPctB >= 1.0) fExitUnder += 8;
          else if (soxxPctB >= 0.88) fExitUnder += 5;
          else if (soxxPctB >= 0.78) fExitUnder += 2.5;
        }
        fExitUnder = Math.min(fExitUnderMax, fExitUnder);
        exitMaxPossible += fExitUnderMax;
      }

      // Factor D: Macro Complacency / Rate Shock (max 14)
      let fExitMacro = 0;
      let fExitMacroMax = 0;
      if (vixVal !== null) {
        fExitMacroMax += 6;
        if (vixVal <= 13.5) fExitMacro += 6;
        else if (vixVal <= 15.5) fExitMacro += 3;
      }
      if (tnx20dBps !== null) {
        fExitMacroMax += 5;
        if (tnx20dBps >= 35) fExitMacro += 5;
        else if (tnx20dBps >= 20) fExitMacro += 2.5;
      }
      if (rsMom20 !== null) {
        fExitMacroMax += 3;
        if (rsMom20 >= 10) fExitMacro += 3;
      }
      fExitMacro = Math.min(fExitMacroMax, fExitMacro);
      exitMaxPossible += fExitMacroMax;

      // Factor E: Momentum Exhaustion / Distribution (max 10)
      let fExitConfirm = 0;
      const fExitConfirmMax = 10;
      const prev2Hist = i > 1 ? macdObj.hist[i - 2] : null;
      if (hist !== null && prevHist !== null && prev2Hist !== null && hist > 0 && hist < prevHist && prevHist < prev2Hist) {
        fExitConfirm += 4;
      }
      const upperWickRatio = (b.h > b.l) ? (b.h - Math.max(b.o, b.c)) / (b.h - b.l) : 0;
      if ((b.c < b.o || upperWickRatio >= 0.45) && volRatio !== null && volRatio >= 1.4 && (r14 !== null && r14 >= 60)) {
        fExitConfirm += 4;
      }
      if (sma5[i] !== null && b.c < sma5[i] && (r14 !== null && r14 >= 60)) {
        fExitConfirm += 2;
      }
      fExitConfirm = Math.min(10, fExitConfirm);
      exitMaxPossible += fExitConfirmMax;

      const rawExitSum = fExitMom + fExitBand + fExitUnder + fExitMacro + fExitConfirm;
      const exitScore = exitMaxPossible > 0
        ? Math.round(clamp((rawExitSum / exitMaxPossible) * 100, 0, 100))
        : 0;

      // Data confidence based on available factor weight coverage
      const coveragePct = Math.round(entryMaxPossible);
      const dataConfidence = coveragePct >= 88 ? 'HIGH' : (coveragePct >= 65 ? 'MEDIUM' : 'LOW');

      // --- 4. ACTION CLASSIFICATION (Unified with THRESHOLDS + conflict guard) ---
      let actionCode = 'HOLD';
      let actionLabel = '관망 · 기존 포지션 유지';
      let actionTone = 'neutral';
      let suggestedTranchePct = 0;

      const netScore = entryScore - exitScore;
      const buyDominant = netScore >= 0;

      if (buyDominant && entryScore >= THRESHOLDS.STRONG_BUY && !vixSpiking) {
        actionCode = 'STRONG_BUY';
        actionLabel = '3단계 적극 분할매수 (강한 과매도)';
        actionTone = 'buy-strong';
        suggestedTranchePct = regime === 'BEAR' ? 15 : 25;
      } else if (buyDominant && entryScore >= THRESHOLDS.BUY) {
        if (vixSpiking) {
          actionCode = 'CAUTION_BUY';
          actionLabel = '과매도 도달 · VIX 급등 경계(소액 정찰만)';
          actionTone = 'warn';
          suggestedTranchePct = 10;
        } else {
          actionCode = 'BUY';
          actionLabel = '2단계 분할매수 적기';
          actionTone = 'buy';
          suggestedTranchePct = regime === 'BEAR' ? 12 : 20;
        }
      } else if (!buyDominant && exitScore >= THRESHOLDS.STRONG_SELL) {
        actionCode = 'STRONG_SELL';
        actionLabel = '과열 경보 · 적극 분할매도/익절';
        actionTone = 'sell-strong';
      } else if (!buyDominant && exitScore >= THRESHOLDS.PARTIAL_SELL) {
        actionCode = 'PARTIAL_SELL';
        actionLabel = '1차 분할익절 권장 (단기 과열)';
        actionTone = 'sell';
      } else if (buyDominant && entryScore >= THRESHOLDS.SCOUT_BUY && exitScore < THRESHOLDS.PARTIAL_SELL) {
        actionCode = 'SCOUT_BUY';
        actionLabel = '1단계 정찰 분할매수 구간';
        actionTone = 'buy-light';
        suggestedTranchePct = regime === 'BEAR' ? 8 : 12;
      } else if (regime === 'PANIC') {
        actionCode = 'DEFEND';
        actionLabel = '공포 급등장 · 현금 비중 유지 및 반전 대기';
        actionTone = 'warn';
      }

      records[i] = {
        idx: i,
        d: b.d,
        o: b.o, h: b.h, l: b.l, c: b.c, rc: b.rc ?? b.c, v: b.v,
        dayRet,
        sma5: sma5[i], sma20: sma20[i], sma50: sma50[i], sma200: sma200[i],
        rsi14: r14, rsi2: r2,
        stochK: sk, stochD: sRsi.d[i],
        willR: wr, mfi14: mf,
        bbMid: bb.mid[i], bbUpper: bb.upper[i], bbLower: bb.lower[i], bbPctB: pb, bbWidth: bb.width[i],
        macd: macdObj.line[i], macdSignal: macdObj.signal[i], macdHist: hist,
        atr14: atr14[i], atrPct,
        adx14: adxObj.adx[i], plusDI: adxObj.plusDI[i], minusDI: adxObj.minusDI[i],
        dd60: d60, dd252: d252,
        disp20, disp50, disp200,
        hv20: hv20[i], volDragAnnual, totalDragAnnual, volRatio,
        soxxC, soxxSma50: soxxSma50 ? soxxSma50[i] : null, soxxSma200: soxxSma200 ? soxxSma200[i] : null,
        soxxRsi14: sr14, soxxPctB, soxxDd60: soxxDd60[i], soxxDd252: soxxDd252[i],
        soxxAbove200, soxxDisp200,
        vix: vixVal, vixSma20: vixSma20[i], vixRatio20, vixReversingDown, vixSpiking,
        tnx: tnxVal, tnxSma50: tnxSma50[i], tnx20dBps,
        rsRatio: rsRatio[i], rsMom20,
        regime, regimeLabel, regimeRiskLevel,
        entryScore, exitScore,
        netScore,
        coveragePct,
        dataConfidence,
        missingFactors,
        entryBreakdown: {
          momentum: Math.round(fEntryMom * 10) / 10,
          momentumMax: fEntryMomMax,
          bandDrawdown: Math.round(fEntryBand * 10) / 10,
          bandDrawdownMax: fEntryBandMax,
          underlying: Math.round(fEntryUnder * 10) / 10,
          underlyingMax: fEntryUnderMax,
          macro: Math.round(fEntryMacro * 10) / 10,
          macroMax: fEntryMacroMax,
          confirm: Math.round(fEntryConfirm * 10) / 10,
          confirmMax: fEntryConfirmMax
        },
        exitBreakdown: {
          momentum: Math.round(fExitMom * 10) / 10,
          momentumMax: fExitMomMax,
          bandOverext: Math.round(fExitBand * 10) / 10,
          bandOverextMax: fExitBandMax,
          underlying: Math.round(fExitUnder * 10) / 10,
          underlyingMax: fExitUnderMax,
          macro: Math.round(fExitMacro * 10) / 10,
          macroMax: fExitMacroMax,
          confirm: Math.round(fExitConfirm * 10) / 10,
          confirmMax: fExitConfirmMax
        },
        actionCode, actionLabel, actionTone, suggestedTranchePct
      };
    }

    // Freshness check (calendar days elapsed since latest trading bar)
    const latestDateObj = parseIsoDateSafe(dates[n - 1]);
    const ageDays = Number.isNaN(latestDateObj.getTime())
      ? 0
      : Math.max(0, Math.floor((Date.now() - latestDateObj.getTime()) / 86400000));
    const isStale = !isIntraday && !rawPayload.isDemo && ageDays >= 6;

    return {
      records,
      latest: records[n - 1],
      meta: {
        fetchedAt: rawPayload.fetchedAt,
        sources: rawPayload.sources || [],
        warnings: rawPayload.warnings || [],
        range: rawPayload.range || '10y',
        isIntraday,
        interval,
        count: n,
        startDate: dates[0],
        endDate: dates[n - 1],
        ageDays,
        isStale,
        isDemo: Boolean(rawPayload.isDemo),
        hasSOXX: Boolean(soxxSource),
        hasVIX: Boolean(vixAligned),
        hasTNX: Boolean(tnxAligned),
        hasQQQ: Boolean(qqqAligned)
      }
    };
  }

  /**
   * Generate structured Korean rationale bullets for the latest (or any selected) trading day.
   */
  function buildRationaleReport(rec) {
    const items = [];
    const fmt = (v, d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? '-' : v.toFixed(d));

    // 0. Confidence notice if partial indicators
    if (rec.dataConfidence !== 'HIGH' && rec.missingFactors && rec.missingFactors.length) {
      items.push({
        category: '데이터 신뢰도',
        status: 'warn',
        title: `보조지표 일부 미수신 (가용 가중치 ${rec.coveragePct}% 재정규화 적용)`,
        detail: `${rec.missingFactors.join(', ')} 데이터가 없어 현재 가용 지표만으로 100점 환산 점수를 계산했습니다. 매매 판단 시 참고용으로 활용하세요.`
      });
    }

    // 1. RSI & Short-term Sniper
    if (rec.rsi14 !== null) {
      let status = 'neutral', msg = `SOXL RSI(14) ${fmt(rec.rsi14)} / RSI(2) ${fmt(rec.rsi2)} — 중립 모멘텀 구간입니다.`;
      if (rec.rsi14 <= 32 || (rec.rsi2 !== null && rec.rsi2 <= 10)) {
        status = 'buy';
        msg = `SOXL 과매도 포착: RSI(14) ${fmt(rec.rsi14)}, 단기 RSI(2) ${fmt(rec.rsi2)}. 단기 반등 탄력이 높아지는 분할매수 우위 구간입니다.`;
      } else if (rec.rsi14 >= 68 || (rec.rsi2 !== null && rec.rsi2 >= 90)) {
        status = 'sell';
        msg = `SOXL 과매수 경계: RSI(14) ${fmt(rec.rsi14)}, 단기 RSI(2) ${fmt(rec.rsi2)}. 추격 매수를 자제하고 분할익절을 검토할 구간입니다.`;
      }
      items.push({ category: '모멘텀', status, title: `RSI(14) ${fmt(rec.rsi14)} · RSI(2) ${fmt(rec.rsi2)}`, detail: msg });
    }

    // 2. Bollinger & Drawdown
    if (rec.bbPctB !== null) {
      let status = 'neutral';
      let msg = `볼린저 %B ${fmt(rec.bbPctB * 100, 0)}% · 60일 고점 대비 ${fmt(rec.dd60)}% · 20일선 이격 ${fmt(rec.disp20)}%.`;
      if (rec.bbPctB <= 0.12 || rec.dd60 <= -22) {
        status = 'buy';
        msg = `볼린저 하단 근접/이탈(%B ${fmt(rec.bbPctB * 100, 0)}%) 및 최근 60일 고점 대비 ${fmt(rec.dd60)}% 하락. 통계적 평균회귀 분할진입 구간입니다.`;
      } else if (rec.bbPctB >= 0.92 || (rec.disp20 !== null && rec.disp20 >= 15)) {
        status = 'sell';
        msg = `볼린저 상단 돌파(%B ${fmt(rec.bbPctB * 100, 0)}%) 및 20일선 이격 +${fmt(rec.disp20)}%. 단기 과열로 되돌림 가능성이 높습니다.`;
      }
      items.push({ category: '밴드·낙폭', status, title: `BB %B ${fmt(rec.bbPctB * 100, 0)}% · 60일 낙폭 ${fmt(rec.dd60)}%`, detail: msg });
    }

    // 3. Underlying SOXX Structure
    if (rec.soxxC !== null) {
      let status = rec.soxxAbove200 ? 'buy' : (rec.soxxAbove200 === false ? 'warn' : 'neutral');
      const trendTxt = rec.soxxAbove200 === null
        ? '단기 흐름'
        : (rec.soxxAbove200 ? '200일선 상회(상승 구조)' : '200일선 하회(하락/조정 구조)');
      let msg = `기초 반도체 ETF(SOXX) $${fmt(rec.soxxC, 2)}, ${trendTxt}, SOXX RSI(14) ${fmt(rec.soxxRsi14)}.`;
      if (rec.soxxAbove200 && rec.soxxRsi14 !== null && rec.soxxRsi14 <= 40) {
        status = 'buy';
        msg += ' 장기 상승장 내 건전한 반도체 섹터 눌림목으로 역추세 매수 성공 확률이 높은 구간입니다.';
      } else if (rec.soxxAbove200 === false) {
        status = 'warn';
        msg += ' 3배 레버리지 음의 복리 위험이 커지는 하락 레짐이므로 분할 차수 간격을 넓히고 보수적으로 접근해야 합니다.';
      } else if (rec.soxxRsi14 !== null && rec.soxxRsi14 >= 70) {
        status = 'sell';
        msg += ' 기초 반도체 지수 자체가 과열 구간에 진입했습니다.';
      }
      items.push({ category: '기초지수(SOXX)', status, title: `SOXX $${fmt(rec.soxxC, 2)} · ${trendTxt}`, detail: msg });
    }

    // 4. Macro: VIX & US 10Y Treasury
    if (rec.vix !== null || rec.tnx !== null) {
      let status = 'neutral';
      const parts = [];
      if (rec.vix !== null) {
        if (rec.vixReversingDown) {
          status = 'buy';
          parts.push(`VIX ${fmt(rec.vix)} (공포 고점 형성 후 하락 반전 — 강력한 역발상 매수 시그널)`);
        } else if (rec.vixSpiking) {
          status = 'warn';
          parts.push(`VIX ${fmt(rec.vix)} (20일 평균 대비 ${fmt((rec.vixRatio20 - 1) * 100, 0)}% 급등 중 — 떨어지는 칼날 주의, 반전 확인 필요)`);
        } else if (rec.vix <= 14) {
          status = 'sell';
          parts.push(`VIX ${fmt(rec.vix)} (시장 안도감 극대화 — 변동성 저점 부근 익절 고려)`);
        } else {
          parts.push(`VIX ${fmt(rec.vix)} (정상 변동성 구간)`);
        }
      }
      if (rec.tnx !== null) {
        const bpsTxt = rec.tnx20dBps !== null ? `20일 ${rec.tnx20dBps >= 0 ? '+' : ''}${fmt(rec.tnx20dBps, 0)}bp` : '';
        if (rec.tnx20dBps !== null && rec.tnx20dBps >= 35) {
          if (status !== 'warn') status = 'warn';
          parts.push(`미 10년물 금리 ${fmt(rec.tnx, 2)}% (${bpsTxt} 급등 — 성장·반도체주 밸류에이션 역풍)`);
        } else {
          parts.push(`미 10년물 금리 ${fmt(rec.tnx, 2)}% (${bpsTxt})`);
        }
      }
      items.push({
        category: '거시·변동성',
        status,
        title: `VIX ${fmt(rec.vix)} · 미 10년물 ${fmt(rec.tnx, 2)}%`,
        detail: parts.join(' / ')
      });
    }

    // 5. Volatility Decay & ATR Risk
    if (rec.atrPct !== null) {
      const highVol = rec.atrPct >= 8.5;
      const totDragStr = rec.totalDragAnnual !== null ? ` (운용보수·스왑비용 포함 총 연 ~${fmt(rec.totalDragAnnual)}%)` : '';
      items.push({
        category: '레버리지 리스크',
        status: highVol ? 'warn' : 'neutral',
        title: `일일 변동폭(ATR) ${fmt(rec.atrPct)}% · 추정 음의복리 연 ${fmt(rec.volDragAnnual)}%`,
        detail: `최근 14봉 평균 변동폭은 $${fmt(rec.atr14, 2)}(${fmt(rec.atrPct)}%)입니다. 기초지수 변동성 기반 3배 레버리지 연율화 변동성 끌림(Volatility Decay)은 약 ${fmt(rec.volDragAnnual)}%${totDragStr}로 추정되므로 횡보장 장기 보유보다 목표 수익 도달 시 분할익절이 유리합니다.`
      });
    }

    return items;
  }

  /**
   * Realistic built-in fallback dataset (only used if zero internet AND no cache AND no CSV).
   */
  function generateFallbackDemoData() {
    const n = 1260;
    const start = new Date('2021-11-29T00:00:00Z');
    const soxl = [], soxx = [], vix = [], tnx = [], qqq = [];
    let pSoxx = 175, pSoxl = 52, pVix = 19, pTnx = 1.55, pQqq = 395;
    let seed = 421337;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    const randn = () => {
      const u1 = Math.max(1e-7, rand());
      const u2 = rand();
      return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    };

    const cur = new Date(start);
    let generated = 0;
    while (generated < n) {
      const dow = cur.getUTCDay();
      if (dow !== 0 && dow !== 6) {
        const dt = cur.toISOString().slice(0, 10);
        let drift = 0.00055;
        let vol = 0.019;
        if (generated < 230) { drift = -0.0018; vol = 0.026; }
        else if (generated < 640) { drift = 0.0014; vol = 0.020; }
        else if (generated >= 710 && generated < 765) { drift = -0.0030; vol = 0.032; }
        else if (generated >= 920 && generated < 960) { drift = -0.0025; vol = 0.029; }

        const rSoxx = drift + vol * randn();
        const rSoxl = clamp(3 * rSoxx - 0.00018 + 0.003 * randn(), -0.24, 0.26);
        const rQqq = 0.55 * rSoxx + 0.007 * randn();

        const nextSoxx = Math.max(60, pSoxx * (1 + rSoxx));
        const nextSoxl = Math.max(4, pSoxl * (1 + rSoxl));
        const nextQqq = Math.max(200, pQqq * (1 + rQqq));

        pVix = clamp(pVix + 0.08 * (18.5 - pVix) - 110 * rSoxx + 1.1 * randn(), 11.5, 52);
        const targetTnx = generated < 260 ? 3.9 : 4.25;
        pTnx = clamp(pTnx + 0.015 * (targetTnx - pTnx) + 0.055 * randn(), 1.3, 5.1);

        const mkBar = (prev, next, baseVol) => {
          const o = prev * (1 + 0.25 * ((next / prev) - 1));
          const spread = Math.abs(next - o) * (0.4 + 0.8 * rand()) + prev * 0.012;
          const h = Math.max(o, next) + spread * 0.55;
          const l = Math.max(0.5, Math.min(o, next) - spread * 0.55);
          const v = Math.round(baseVol * (0.7 + 1.1 * rand() + Math.abs((next / prev) - 1) * 18));
          return {
            d: dt,
            o: +o.toFixed(2), h: +h.toFixed(2), l: +l.toFixed(2), c: +next.toFixed(2), rc: +next.toFixed(2), v
          };
        };

        soxx.push(mkBar(pSoxx, nextSoxx, 1200000));
        soxl.push(mkBar(pSoxl, nextSoxl, 58000000));
        qqq.push(mkBar(pQqq, nextQqq, 42000000));
        vix.push({ d: dt, o: +pVix.toFixed(2), h: +(pVix * 1.04).toFixed(2), l: +(pVix * 0.96).toFixed(2), c: +pVix.toFixed(2), rc: +pVix.toFixed(2), v: 0 });
        tnx.push({ d: dt, o: +pTnx.toFixed(3), h: +(pTnx + 0.04).toFixed(3), l: +(pTnx - 0.04).toFixed(3), c: +pTnx.toFixed(3), rc: +pTnx.toFixed(3), v: 0 });

        pSoxx = nextSoxx; pSoxl = nextSoxl; pQqq = nextQqq;
        generated++;
      }
      cur.setUTCDate(cur.getUTCDate() + 1);
    }

    return {
      ok: true,
      isDemo: true,
      range: '5y',
      fetchedAt: new Date().toLocaleString('ko-KR'),
      sources: ['오프라인 데모 시뮬레이션 데이터'],
      warnings: ['실시간 시세 연결 전 오프라인 데모 데이터가 표시되고 있습니다. 상단의 "지금 갱신" 또는 CSV 업로드를 이용해 주세요.'],
      series: {
        SOXL: { symbol: 'SOXL', name: 'SOXL (Demo)', bars: soxl },
        SOXX: { symbol: 'SOXX', name: 'SOXX (Demo)', bars: soxx },
        VIX:  { symbol: '^VIX', name: 'VIX (Demo)', bars: vix },
        TNX:  { symbol: '^TNX', name: 'TNX (Demo)', bars: tnx },
        QQQ:  { symbol: 'QQQ',  name: 'QQQ (Demo)', bars: qqq }
      }
    };
  }

  /**
   * Parse user-uploaded CSV (Yahoo Finance / Investing.com / Stooq) into standard OHLCV bars.
   */
  function parseOhlcvCsv(csvText) {
    const lines = csvText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').filter(l => l.trim());
    if (lines.length < 20) throw new Error('CSV 행 수가 너무 적습니다 (최소 20일 이상 필요).');

    const header = lines[0].split(',').map(s => s.replace(/^"|"$/g, '').trim().toLowerCase());
    const findCol = (patterns) => header.findIndex(h => patterns.some(p => h.includes(p)));

    const iDate = findCol(['date', '날짜', 'time']);
    const iOpen = findCol(['open', '시가']);
    const iHigh = findCol(['high', '고가']);
    const iLow  = findCol(['low', '저가']);
    const iAdj  = findCol(['adj close', 'adj_close', '수정종가']);
    const iClose = findCol(['close', 'price', '종가']);
    const iVol  = findCol(['vol', '거래량']);

    if (iDate < 0 || (iClose < 0 && iAdj < 0)) {
      throw new Error('CSV 헤더에서 Date 및 Close(종가) 컬럼을 찾을 수 없습니다.');
    }

    const parseNum = (s) => {
      if (!s) return NaN;
      let clean = s.replace(/^"|"$/g, '').replace(/,/g, '').trim();
      let mult = 1;
      if (clean.endsWith('M')) { mult = 1e6; clean = clean.slice(0, -1); }
      else if (clean.endsWith('K')) { mult = 1e3; clean = clean.slice(0, -1); }
      else if (clean.endsWith('B')) { mult = 1e9; clean = clean.slice(0, -1); }
      return parseFloat(clean) * mult;
    };

    const normalizeDate = (s) => {
      const clean = s.replace(/^"|"$/g, '').trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) return clean;
      const d = parseIsoDateSafe(clean);
      if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
      return clean;
    };

    const splitCsvLine = (line) => {
      const res = [];
      let cur = '', inQ = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') inQ = !inQ;
        else if (ch === ',' && !inQ) { res.push(cur); cur = ''; }
        else cur += ch;
      }
      res.push(cur);
      return res;
    };

    const bars = [];
    for (let i = 1; i < lines.length; i++) {
      const cols = splitCsvLine(lines[i]);
      const d = normalizeDate(cols[iDate] || '');
      const rawC = iClose >= 0 ? parseNum(cols[iClose]) : NaN;
      const adjC = iAdj >= 0 ? parseNum(cols[iAdj]) : NaN;
      const c = Number.isFinite(adjC) && adjC > 0 ? adjC : rawC;
      if (!d || !Number.isFinite(c) || c <= 0) continue;

      const factor = (Number.isFinite(rawC) && rawC > 0 && Number.isFinite(adjC) && adjC > 0) ? (adjC / rawC) : 1;
      const o = iOpen >= 0 && Number.isFinite(parseNum(cols[iOpen])) ? parseNum(cols[iOpen]) * factor : c;
      const h = iHigh >= 0 && Number.isFinite(parseNum(cols[iHigh])) ? parseNum(cols[iHigh]) * factor : Math.max(o, c);
      const l = iLow >= 0 && Number.isFinite(parseNum(cols[iLow])) ? parseNum(cols[iLow]) * factor : Math.min(o, c);
      const v = iVol >= 0 && Number.isFinite(parseNum(cols[iVol])) ? Math.round(parseNum(cols[iVol])) : 0;

      bars.push({ d, o: +o.toFixed(4), h: +h.toFixed(4), l: +l.toFixed(4), c: +c.toFixed(4), rc: +(Number.isFinite(rawC) ? rawC : c).toFixed(4), v });
    }

    bars.sort((a, b) => a.d.localeCompare(b.d));
    if (bars.length < 20) throw new Error('유효한 가격 데이터가 20일 미만입니다.');
    return bars;
  }

  global.SOXLIndicators = {
    THRESHOLDS,
    parseIsoDateSafe,
    analyzeMarketData,
    buildRationaleReport,
    generateFallbackDemoData,
    parseOhlcvCsv
  };
})(window);
