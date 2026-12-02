/**
 * SOXL 멀티전략 백테스트 & 자금관리 & 바이낸스 계단식 티어 청산가 엔진 (v3.0)
 * - 3가지 전략 엔진 통합 (모두 단일 원장 불변식 · 슬리피지 · 현금이자 · 레짐분석 · Walk-Forward 검증 지원):
 *   1) oversold      : 멀티지표 과매도 분할매수 · ATR 트레일링 (balanced / sniper / defensive)
 *   2) infinite      : 라오어 무한매수법 (40분할 LOC · 목표익절 · 40회차 소진 시 쿼터손절)
 *   3) sma200_buffer : 기초지수 SOXX 200일선 ±3% 버퍼 레짐 스위칭 (LETF 휩소 방지 전략)
 * - 바이낸스 USDⓈ-M 선물 계단식 유지증거금(Tiered MMR + Maintenance Amount Cum) 자동 역산 + 물타기 선청산 경고
 */
(function (global) {
  'use strict';

  function parseDateSafe(dateStr) {
    if (global.SOXLIndicators && global.SOXLIndicators.parseIsoDateSafe) {
      return global.SOXLIndicators.parseIsoDateSafe(dateStr);
    }
    const s = String(dateStr || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return new Date(s + 'T00:00:00Z');
    return new Date(s.replace(' ', 'T'));
  }

  // Binance USD-M Futures official-style Maintenance Margin Tier Tables: [maxNotional, mmrPct, maintAmount(cum)]
  const BINANCE_TIERS = {
    auto_std: {
      label: 'BTC·ETH 표준 계단식 티어',
      brackets: [
        { tier: 1,  maxNotional: 50000,     mmrPct: 0.4,  cum: 0 },
        { tier: 2,  maxNotional: 250000,    mmrPct: 0.5,  cum: 50 },
        { tier: 3,  maxNotional: 1000000,   mmrPct: 1.0,  cum: 1300 },
        { tier: 4,  maxNotional: 10000000,  mmrPct: 2.5,  cum: 16300 },
        { tier: 5,  maxNotional: 20000000,  mmrPct: 5.0,  cum: 266300 },
        { tier: 6,  maxNotional: 50000000,  mmrPct: 10.0, cum: 1266300 },
        { tier: 7,  maxNotional: 100000000, mmrPct: 12.5, cum: 2516300 },
        { tier: 8,  maxNotional: 200000000, mmrPct: 15.0, cum: 5016300 },
        { tier: 9,  maxNotional: 300000000, mmrPct: 25.0, cum: 25016300 },
        { tier: 10, maxNotional: Infinity,  mmrPct: 50.0, cum: 100016300 }
      ]
    },
    auto_alt: {
      label: '알트·고변동 선물 계단식 티어',
      brackets: [
        { tier: 1, maxNotional: 10000,    mmrPct: 0.5,  cum: 0 },
        { tier: 2, maxNotional: 50000,    mmrPct: 1.0,  cum: 50 },
        { tier: 3, maxNotional: 250000,   mmrPct: 2.0,  cum: 550 },
        { tier: 4, maxNotional: 1000000,  mmrPct: 5.0,  cum: 8050 },
        { tier: 5, maxNotional: 5000000,  mmrPct: 10.0, cum: 58050 },
        { tier: 6, maxNotional: 10000000, mmrPct: 15.0, cum: 308050 },
        { tier: 7, maxNotional: 25000000, mmrPct: 25.0, cum: 1308050 },
        { tier: 8, maxNotional: Infinity, mmrPct: 50.0, cum: 7558050 }
      ]
    }
  };

  const PRESETS = {
    balanced: {
      id: 'balanced',
      strategyType: 'oversold',
      name: '균형 역추세 분할매수 (권장)',
      desc: '과매도 55+ 5분할 · VIX/SOXX 필터 · +16% 1차 익절 + ATR 2.6x 트레일링',
      initialCapital: 10000,
      maxTranches: 5,
      entryThreshold: 55,
      addDropPct: 7.5,
      minCooldownDays: 2,
      useMacroFilter: true,
      partialTpPct: 16,
      partialSellRatio: 50,
      exitScoreThreshold: 66,
      atrTrailMult: 2.6,
      hardStopPct: 28,
      infiniteSplits: 40,
      smaBufferPct: 3.0,
      feeBps: 10,
      slippageBps: 5,
      cashYieldAnnualPct: 0,
      execMode: 'nextOpen'
    },
    sniper: {
      id: 'sniper',
      strategyType: 'oversold',
      name: '공격적 저점 스나이퍼',
      desc: '과매도 50+ 4분할 빠른 회전 · +13% 1차 익절 · 높은 회전율',
      initialCapital: 10000,
      maxTranches: 4,
      entryThreshold: 50,
      addDropPct: 6.0,
      minCooldownDays: 1,
      useMacroFilter: true,
      partialTpPct: 13,
      partialSellRatio: 50,
      exitScoreThreshold: 62,
      atrTrailMult: 2.2,
      hardStopPct: 32,
      infiniteSplits: 40,
      smaBufferPct: 3.0,
      feeBps: 10,
      slippageBps: 5,
      cashYieldAnnualPct: 0,
      execMode: 'nextOpen'
    },
    defensive: {
      id: 'defensive',
      strategyType: 'oversold',
      name: '보수적 방어형 분할',
      desc: '강한 과매도 60+ 6분할 · 엄격한 하락장 필터 · MDD 최소화',
      initialCapital: 10000,
      maxTranches: 6,
      entryThreshold: 60,
      addDropPct: 9.0,
      minCooldownDays: 3,
      useMacroFilter: true,
      partialTpPct: 14,
      partialSellRatio: 60,
      exitScoreThreshold: 60,
      atrTrailMult: 2.2,
      hardStopPct: 22,
      infiniteSplits: 40,
      smaBufferPct: 3.0,
      feeBps: 10,
      slippageBps: 5,
      cashYieldAnnualPct: 0,
      execMode: 'nextOpen'
    },
    infinite: {
      id: 'infinite',
      strategyType: 'infinite',
      name: '♾️ 라오어 무한매수법 (40분할)',
      desc: '40분할 매일 LOC 매수(평단/목표가) · +10% 전량익절 · 소진 시 쿼터손절',
      initialCapital: 10000,
      maxTranches: 40,
      entryThreshold: 55,
      addDropPct: 7.5,
      minCooldownDays: 0,
      useMacroFilter: false,
      partialTpPct: 10,
      partialSellRatio: 100,
      exitScoreThreshold: 70,
      atrTrailMult: 2.6,
      hardStopPct: 0,
      infiniteSplits: 40,
      smaBufferPct: 3.0,
      feeBps: 10,
      slippageBps: 5,
      cashYieldAnnualPct: 0,
      execMode: 'nextOpen'
    },
    sma200_buffer: {
      id: 'sma200_buffer',
      strategyType: 'sma200_buffer',
      name: '🛡️ 200일선 ±3% 버퍼 스위칭',
      desc: '기초지수 SOXX 200일선 +3% 돌파 매수 / -3% 이탈 현금화 (하락장 방어)',
      initialCapital: 10000,
      maxTranches: 1,
      entryThreshold: 55,
      addDropPct: 7.5,
      minCooldownDays: 1,
      useMacroFilter: true,
      partialTpPct: 16,
      partialSellRatio: 50,
      exitScoreThreshold: 70,
      atrTrailMult: 2.6,
      hardStopPct: 0,
      infiniteSplits: 40,
      smaBufferPct: 3.0,
      feeBps: 10,
      slippageBps: 5,
      cashYieldAnnualPct: 3.5,
      execMode: 'nextOpen'
    }
  };

  function runBacktest(records, userConfig = {}, periodYears = 5) {
    const basePreset = PRESETS[userConfig.id] || PRESETS.balanced;
    const cfg = Object.assign({}, basePreset, userConfig);
    const stratType = cfg.strategyType || 'oversold';

    if (!records || records.length < 60) {
      throw new Error('백테스트를 실행하기에 가격 데이터가 부족합니다.');
    }

    const lastDate = parseDateSafe(records[records.length - 1].d);
    let startIdx = Math.min(stratType === 'sma200_buffer' ? 200 : 50, Math.floor(records.length * 0.15));
    if (periodYears && periodYears > 0 && periodYears < 50 && !Number.isNaN(lastDate.getTime())) {
      const cutoff = new Date(lastDate.getTime());
      cutoff.setUTCFullYear(cutoff.getUTCFullYear() - periodYears);
      const cutStr = cutoff.toISOString().slice(0, 10);
      const found = records.findIndex(r => r.d >= cutStr);
      if (found > startIdx) startIdx = found;
    }

    const slice = records.slice(startIdx);
    const n = slice.length;
    if (n < 30) throw new Error('선택한 기간에 충분한 거래일이 없습니다.');

    const totalCostRate = ((Number(cfg.feeBps) || 0) + (Number(cfg.slippageBps) || 0)) / 10000;
    const dailyCashYield = (Math.max(0, Number(cfg.cashYieldAnnualPct) || 0) / 100) / 252;

    const ledger = {
      cash: cfg.initialCapital,
      shares: 0,
      avgCost: 0,
      tranchesUsed: 0,
      lastBuyIdx: -999,
      lastBuyPrice: Infinity,
      partialTaken: false,
      peakSinceEntry: 0,
      cycleStartIdx: -1,
      cycleEntryRegime: 'BULL',
      cycleInvestedPeak: 0,
      cycleRealizedPnl: 0,
      cycleBudget: cfg.initialCapital,
      totalCostsPaid: 0,
      totalCashInterest: 0
    };

    const firstSoxl = slice[0].c;
    const firstSoxx = slice[0].soxxC || null;

    const equityCurve = new Array(n);
    const markers = [];
    const trades = [];
    let investedExposureSum = 0;

    function buyAmount(budget, rec, price, localIdx, label, isFullTrancheInc = 1) {
      const actualBudget = Math.min(ledger.cash, budget);
      if (actualBudget < 20 || !Number.isFinite(price) || price <= 0) return false;
      const fillPrice = price * (1 + totalCostRate);
      const qty = actualBudget / fillPrice;
      ledger.totalCostsPaid += Math.max(0, actualBudget - qty * price);

      const prevCost = ledger.shares * ledger.avgCost;
      ledger.shares += qty;
      ledger.avgCost = (prevCost + actualBudget) / ledger.shares;
      ledger.cash -= actualBudget;

      if (ledger.cycleStartIdx < 0) {
        ledger.cycleStartIdx = localIdx;
        ledger.cycleEntryRegime = rec.regime || 'BULL';
        ledger.cycleInvestedPeak = actualBudget;
        ledger.cycleRealizedPnl = 0;
        ledger.peakSinceEntry = rec.h;
        ledger.partialTaken = false;
      } else {
        ledger.cycleInvestedPeak += actualBudget;
        if (rec.h > ledger.peakSinceEntry) ledger.peakSinceEntry = rec.h;
      }
      ledger.tranchesUsed = +(ledger.tranchesUsed + isFullTrancheInc).toFixed(2);
      ledger.lastBuyIdx = localIdx;
      ledger.lastBuyPrice = price;

      markers.push({
        globalIdx: rec.idx,
        d: rec.d,
        type: 'BUY',
        price: fillPrice,
        label
      });
      return true;
    }

    function sellPartial(ratio, rec, price, label, tag = 'PARTIAL') {
      if (ledger.shares <= 0 || !Number.isFinite(price) || price <= 0) return false;
      const sellQty = ledger.shares * ratio;
      const fillPrice = price * (1 - totalCostRate);
      const proceeds = sellQty * fillPrice;
      ledger.totalCostsPaid += Math.max(0, sellQty * (price - fillPrice));

      const costBasis = sellQty * ledger.avgCost;
      const pnl = proceeds - costBasis;
      ledger.shares -= sellQty;
      ledger.cash += proceeds;
      ledger.cycleRealizedPnl += pnl;

      markers.push({
        globalIdx: rec.idx,
        d: rec.d,
        type: tag,
        price: fillPrice,
        label
      });
      return true;
    }

    function sellAll(rec, price, localIdx, reason, tag = 'SELL') {
      if (ledger.shares <= 0 || !Number.isFinite(price) || price <= 0) return false;
      const fillPrice = price * (1 - totalCostRate);
      const proceeds = ledger.shares * fillPrice;
      ledger.totalCostsPaid += Math.max(0, ledger.shares * (price - fillPrice));

      const costBasis = ledger.shares * ledger.avgCost;
      const totalPnl = ledger.cycleRealizedPnl + (proceeds - costBasis);
      const retPct = ledger.cycleInvestedPeak > 0 ? (totalPnl / ledger.cycleInvestedPeak) * 100 : 0;

      trades.push({
        entryDate: slice[ledger.cycleStartIdx] ? slice[ledger.cycleStartIdx].d : rec.d,
        exitDate: rec.d,
        entryRegime: ledger.cycleEntryRegime,
        holdDays: Math.max(1, localIdx - ledger.cycleStartIdx),
        tranches: Math.max(1, Math.round(ledger.tranchesUsed)),
        avgCost: +ledger.avgCost.toFixed(2),
        exitPrice: +fillPrice.toFixed(2),
        pnl: +totalPnl.toFixed(2),
        retPct: +retPct.toFixed(2),
        reason,
        tag
      });

      markers.push({
        globalIdx: rec.idx,
        d: rec.d,
        type: tag,
        price: fillPrice,
        label: tag === 'STOP' ? '손절' : '전량익절'
      });

      ledger.cash += proceeds;
      ledger.shares = 0;
      ledger.avgCost = 0;
      ledger.tranchesUsed = 0;
      ledger.partialTaken = false;
      ledger.peakSinceEntry = 0;
      ledger.lastBuyPrice = Infinity;
      ledger.cycleStartIdx = -1;
      ledger.cycleInvestedPeak = 0;
      ledger.cycleRealizedPnl = 0;
      ledger.cycleBudget = ledger.cash;
      return true;
    }

    // --- STRATEGY DISPATCH ---
    if (stratType === 'infinite') {
      // 라오어 무한매수법 (N분할 LOC · 목표익절 · 소진 시 쿼터손절)
      const splits = clamp(Math.round(Number(cfg.infiniteSplits) || 40), 10, 80);
      const tpPct = clamp(Number(cfg.partialTpPct) || 10, 4, 40);

      for (let i = 0; i < n; i++) {
        const rec = slice[i];
        if (i > 0 && dailyCashYield > 0 && ledger.cash > 0) {
          const interest = ledger.cash * dailyCashYield;
          ledger.cash += interest;
          ledger.totalCashInterest += interest;
        }

        if (ledger.shares === 0) {
          // Start a fresh infinite-buying cycle with 1 tranche at open (or close)
          ledger.cycleBudget = ledger.cash;
          const unitBudget = ledger.cycleBudget / splits;
          const entryP = cfg.execMode === 'close' ? rec.c : rec.o;
          buyAmount(unitBudget, rec, entryP, i, '1회차 시작', 1);
        } else {
          const targetSell = ledger.avgCost * (1 + tpPct / 100);
          // 1) Check Limit Take-Profit (intraday High hits target, or gap above target at Open)
          const tpHit = cfg.execMode === 'close' ? (rec.c >= targetSell) : (rec.h >= targetSell);
          if (tpHit) {
            const fillSell = cfg.execMode === 'close' ? rec.c : Math.max(rec.o, targetSell);
            sellAll(rec, fillSell, i, `무한매수 목표익절 (+${tpPct}%)`, 'SELL');
          } else {
            const unitBudget = ledger.cycleBudget / splits;
            // 2) Quarter-Loss Defense if all tranches exhausted (or cash too low for 0.5 tranche)
            if (ledger.tranchesUsed >= splits - 0.1 || ledger.cash < unitBudget * 0.45) {
              sellPartial(0.25, rec, rec.c, '쿼터손절(25%)', 'STOP');
              ledger.tranchesUsed = Math.max(0, +(ledger.tranchesUsed * 0.75).toFixed(2));
            } else {
              // 3) Standard Daily LOC 2-part buy (at Close)
              const progressRatio = ledger.tranchesUsed / splits;
              // Star-point % tapers from +tpPct% down toward 0% as cycle approaches half-point (Laoh v2.2 style)
              const starPct = Math.max(0, tpPct * (1 - progressRatio * 2));
              const starLimit = ledger.avgCost * (1 + starPct / 100);

              if (progressRatio < 0.5) {
                // First half of cycle: 0.5 tranche at avgCost LOC + 0.5 tranche at starLimit LOC
                let boughtUnits = 0;
                if (rec.c <= ledger.avgCost) boughtUnits += 0.5;
                if (rec.c <= starLimit) boughtUnits += 0.5;
                if (boughtUnits > 0) {
                  buyAmount(unitBudget * boughtUnits, rec, rec.c, i, `LOC ${Math.ceil(ledger.tranchesUsed + boughtUnits)}회`, boughtUnits);
                }
              } else {
                // Second half of cycle: full 1 tranche ONLY if close <= starLimit (strictly below avgCost)
                if (rec.c <= starLimit) {
                  buyAmount(unitBudget, rec, rec.c, i, `후반 LOC ${Math.ceil(ledger.tranchesUsed + 1)}회`, 1);
                }
              }
            }
          }
        }

        const posVal = ledger.shares * rec.c;
        const equity = ledger.cash + posVal;
        if (!Number.isFinite(equity) || equity < 0) throw new Error('백테스트 원장 무결성 오류');
        investedExposureSum += equity > 0 ? (posVal / equity) : 0;
        equityCurve[i] = {
          d: rec.d, globalIdx: rec.idx, equity, cash: ledger.cash, posVal,
          soxlBh: cfg.initialCapital * (rec.c / firstSoxl),
          soxxBh: (firstSoxx && rec.soxxC) ? cfg.initialCapital * (rec.soxxC / firstSoxx) : null,
          tranchesUsed: ledger.tranchesUsed
        };
      }
    } else if (stratType === 'sma200_buffer') {
      // 기초지수 SOXX 200일선 ±Buffer% 레짐 스위칭 (Andre0512 LETF 방식)
      const buf = clamp(Number(cfg.smaBufferPct) || 3.0, 0.5, 8.0) / 100;
      let pendingAction = null;

      for (let i = 0; i < n; i++) {
        const rec = slice[i];
        if (i > 0 && dailyCashYield > 0 && ledger.cash > 0) {
          const interest = ledger.cash * dailyCashYield;
          ledger.cash += interest;
          ledger.totalCashInterest += interest;
        }

        if (cfg.execMode === 'nextOpen' && pendingAction) {
          if (pendingAction === 'ENTER' && ledger.shares === 0) {
            buyAmount(ledger.cash, rec, rec.o, i, `200일선 +${(buf * 100).toFixed(1)}% 돌파`, 1);
          } else if (pendingAction === 'EXIT' && ledger.shares > 0) {
            sellAll(rec, rec.o, i, `200일선 -${(buf * 100).toFixed(1)}% 이탈 현금화`, 'STOP');
          }
          pendingAction = null;
        }

        // Determine underlying trend reference (SOXX preferred, fallback SOXL)
        const basePrice = (rec.soxxC !== null && rec.soxxSma200 !== null) ? rec.soxxC : rec.c;
        const baseSma200 = (rec.soxxC !== null && rec.soxxSma200 !== null) ? rec.soxxSma200 : rec.sma200;

        let desired = null;
        if (baseSma200 !== null && baseSma200 > 0) {
          if (ledger.shares === 0 && basePrice >= baseSma200 * (1 + buf)) {
            desired = 'ENTER';
          } else if (ledger.shares > 0 && basePrice <= baseSma200 * (1 - buf)) {
            desired = 'EXIT';
          }
        }

        if (desired) {
          if (cfg.execMode === 'close') {
            if (desired === 'ENTER') buyAmount(ledger.cash, rec, rec.c, i, `200일선 +${(buf * 100).toFixed(1)}% 돌파`, 1);
            else if (desired === 'EXIT') sellAll(rec, rec.c, i, `200일선 -${(buf * 100).toFixed(1)}% 이탈 현금화`, 'STOP');
          } else if (i < n - 1) {
            pendingAction = desired;
          }
        }

        const posVal = ledger.shares * rec.c;
        const equity = ledger.cash + posVal;
        if (!Number.isFinite(equity) || equity < 0) throw new Error('백테스트 원장 무결성 오류');
        investedExposureSum += equity > 0 ? (posVal / equity) : 0;
        equityCurve[i] = {
          d: rec.d, globalIdx: rec.idx, equity, cash: ledger.cash, posVal,
          soxlBh: cfg.initialCapital * (rec.c / firstSoxl),
          soxxBh: (firstSoxx && rec.soxxC) ? cfg.initialCapital * (rec.soxxC / firstSoxx) : null,
          tranchesUsed: ledger.tranchesUsed
        };
      }
    } else {
      // 기본 전략: 멀티지표 과매도 분할매수 · ATR 트레일링 역추세
      let pendingOrder = null;

      const evaluateOversoldSignals = (rec, localIdx) => {
        if (ledger.shares > 0 && ledger.avgCost > 0) {
          const pnlPct = ((rec.c / ledger.avgCost) - 1) * 100;
          const atr = rec.atr14 || (rec.c * 0.06);
          const trailStopPrice = ledger.peakSinceEntry - cfg.atrTrailMult * atr;

          const minStopTranches = Math.max(2, Math.ceil(cfg.maxTranches * 0.5));
          const emergencyStopPct = cfg.hardStopPct + 8;
          if (cfg.hardStopPct > 0) {
            if (pnlPct <= -cfg.hardStopPct && ledger.tranchesUsed >= minStopTranches) {
              return { side: 'SELL_ALL', reason: `방어 손절 (${pnlPct.toFixed(1)}%)`, tag: 'STOP' };
            }
            if (pnlPct <= -emergencyStopPct) {
              return { side: 'SELL_ALL', reason: `비상 급락 손절 (${pnlPct.toFixed(1)}%)`, tag: 'STOP' };
            }
          }
          if ((ledger.partialTaken || pnlPct >= 10) && rec.c <= trailStopPrice && pnlPct > 1.5) {
            return { side: 'SELL_ALL', reason: `ATR 트레일링 익절 (+${pnlPct.toFixed(1)}%)`, tag: 'SELL' };
          }
          if (rec.exitScore >= (cfg.exitScoreThreshold + 10) && pnlPct >= 5) {
            return { side: 'SELL_ALL', reason: `극단 과열 전량익절 (매도점수 ${rec.exitScore})`, tag: 'SELL' };
          }
          if (!ledger.partialTaken && (pnlPct >= cfg.partialTpPct || (rec.exitScore >= cfg.exitScoreThreshold && pnlPct >= 7))) {
            return {
              side: 'SELL_PARTIAL',
              ratio: clamp(cfg.partialSellRatio / 100, 0.2, 0.9),
              reason: pnlPct >= cfg.partialTpPct
                ? `1차 목표가 분할익절 (+${pnlPct.toFixed(1)}%)`
                : `과열 1차 분할익절 (매도점수 ${rec.exitScore})`,
              tag: 'PARTIAL'
            };
          }
          if (ledger.partialTaken && rec.exitScore >= cfg.exitScoreThreshold && pnlPct >= 6) {
            return { side: 'SELL_ALL', reason: `2차 과열 잔여익절 (+${pnlPct.toFixed(1)}%)`, tag: 'SELL' };
          }
        }

        if (!ledger.partialTaken && ledger.tranchesUsed < cfg.maxTranches && ledger.cash > 50) {
          if (localIdx - ledger.lastBuyIdx < cfg.minCooldownDays) return null;

          let reqScore = cfg.entryThreshold;
          let reqDrop = cfg.addDropPct;
          let sizeMult = 1.0;

          if (cfg.useMacroFilter) {
            if (rec.vixSpiking) return null;
            if (rec.regime === 'BEAR') { reqScore += 7; reqDrop *= 1.3; sizeMult = 0.78; }
            else if (rec.regime === 'PANIC') { reqScore += 10; reqDrop *= 1.4; sizeMult = 0.65; }
            if (rec.tnx20dBps !== null && rec.tnx20dBps >= 40) reqScore += 4;
          }

          const isFirst = ledger.shares === 0;
          const scoreOk = rec.entryScore >= reqScore || (rec.rsi2 !== null && rec.rsi2 <= 6 && rec.entryScore >= reqScore - 6);
          if (!scoreOk) return null;

          if (!isFirst) {
            const dropFromLast = ((rec.c / ledger.lastBuyPrice) - 1) * 100;
            const dropFromAvg = ((rec.c / ledger.avgCost) - 1) * 100;
            if (dropFromLast > -reqDrop && dropFromAvg > -(reqDrop * 1.15)) return null;
          }

          const remTranches = Math.max(1, cfg.maxTranches - ledger.tranchesUsed);
          const allocRatio = Math.min(1, (1 / remTranches) * sizeMult);
          return { side: 'BUY', allocRatio, trancheNo: Math.round(ledger.tranchesUsed) + 1 };
        }
        return null;
      };

      const execOversold = (order, rec, price, localIdx) => {
        if (order.side === 'BUY') {
          buyAmount(ledger.cash * order.allocRatio, rec, price, localIdx, `${order.trancheNo}차 매수`, 1);
        } else if (order.side === 'SELL_PARTIAL') {
          if (sellPartial(order.ratio, rec, price, '1차 익절', 'PARTIAL')) ledger.partialTaken = true;
        } else if (order.side === 'SELL_ALL') {
          sellAll(rec, price, localIdx, order.reason, order.tag);
        }
      };

      for (let i = 0; i < n; i++) {
        const rec = slice[i];
        if (i > 0 && dailyCashYield > 0 && ledger.cash > 0) {
          const interest = ledger.cash * dailyCashYield;
          ledger.cash += interest;
          ledger.totalCashInterest += interest;
        }

        if (cfg.execMode === 'nextOpen' && pendingOrder) {
          execOversold(pendingOrder, rec, rec.o, i);
          pendingOrder = null;
        }

        if (ledger.shares > 0 && rec.h > ledger.peakSinceEntry) {
          ledger.peakSinceEntry = rec.h;
        }

        const posVal = ledger.shares * rec.c;
        const equity = ledger.cash + posVal;
        if (!Number.isFinite(equity) || equity < 0) throw new Error('백테스트 원장 무결성 오류');
        investedExposureSum += equity > 0 ? (posVal / equity) : 0;

        equityCurve[i] = {
          d: rec.d, globalIdx: rec.idx, equity, cash: ledger.cash, posVal,
          soxlBh: cfg.initialCapital * (rec.c / firstSoxl),
          soxxBh: (firstSoxx && rec.soxxC) ? cfg.initialCapital * (rec.soxxC / firstSoxx) : null,
          tranchesUsed: ledger.tranchesUsed
        };

        const order = evaluateOversoldSignals(rec, i);
        if (order) {
          if (cfg.execMode === 'close') {
            execOversold(order, rec, rec.c, i);
            const newPos = ledger.shares * rec.c;
            equityCurve[i].equity = ledger.cash + newPos;
            equityCurve[i].cash = ledger.cash;
            equityCurve[i].posVal = newPos;
            equityCurve[i].tranchesUsed = ledger.tranchesUsed;
          } else if (i < n - 1) {
            pendingOrder = order;
          }
        }
      }
    }

    // Core series stats
    const eqVals = equityCurve.map(e => e.equity);
    const eqDates = equityCurve.map(e => e.d);
    const statsStrategy = computeSeriesStats(eqVals, eqDates, cfg.initialCapital);
    const statsSoxlBh = computeSeriesStats(equityCurve.map(e => e.soxlBh), eqDates, cfg.initialCapital);
    const hasSoxx = equityCurve.every(e => e.soxxBh !== null);
    const statsSoxxBh = hasSoxx
      ? computeSeriesStats(equityCurve.map(e => e.soxxBh), eqDates, cfg.initialCapital)
      : null;

    // Trade statistics
    const wins = trades.filter(t => t.pnl > 0);
    const losses = trades.filter(t => t.pnl <= 0);
    const grossWin = wins.reduce((a, b) => a + b.pnl, 0);
    const grossLoss = Math.abs(losses.reduce((a, b) => a + b.pnl, 0));
    const winRate = trades.length ? (wins.length / trades.length) * 100 : 0;
    const profitFactor = grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? 99.9 : 0);
    const avgHoldDays = trades.length ? trades.reduce((a, b) => a + b.holdDays, 0) / trades.length : 0;
    const avgRetPct = trades.length ? trades.reduce((a, b) => a + b.retPct, 0) / trades.length : 0;
    const avgWinPct = wins.length ? wins.reduce((a, b) => a + b.retPct, 0) / wins.length : 0;
    const avgLossPct = losses.length ? losses.reduce((a, b) => a + b.retPct, 0) / losses.length : 0;
    const payoffRatio = avgLossPct < 0 ? Math.abs(avgWinPct / avgLossPct) : (avgWinPct > 0 ? 99.9 : 0);
    const timeInMarket = (investedExposureSum / n) * 100;
    const recoveryFactor = statsStrategy.mddPct < 0 ? statsStrategy.totalReturnPct / Math.abs(statsStrategy.mddPct) : 0;

    let maxConsecLoss = 0, curConsecLoss = 0;
    for (const t of trades) {
      if (t.pnl <= 0) { curConsecLoss++; if (curConsecLoss > maxConsecLoss) maxConsecLoss = curConsecLoss; }
      else curConsecLoss = 0;
    }

    const regimeOrder = [
      { key: 'BULL', label: '상승 추세 (BULL)' },
      { key: 'CORRECTION', label: '조정 국면 (CORRECTION)' },
      { key: 'BEAR', label: '하락 레짐 (BEAR)' },
      { key: 'PANIC', label: '공포 투매 (PANIC)' }
    ];
    const regimeStats = regimeOrder.map(rg => {
      const list = trades.filter(t => t.entryRegime === rg.key);
      const w = list.filter(t => t.pnl > 0).length;
      const avgR = list.length ? list.reduce((a, b) => a + b.retPct, 0) / list.length : 0;
      const sumPnl = list.reduce((a, b) => a + b.pnl, 0);
      return {
        regime: rg.key,
        label: rg.label,
        count: list.length,
        winRate: list.length ? (w / list.length) * 100 : null,
        avgRetPct: list.length ? avgR : null,
        totalPnl: sumPnl
      };
    });

    const splitIdx = Math.floor(n * 0.6);
    let walkForward = null;
    if (splitIdx >= 40 && n - splitIdx >= 40) {
      const isVals = eqVals.slice(0, splitIdx);
      const isDates = eqDates.slice(0, splitIdx);
      const oosVals = eqVals.slice(splitIdx);
      const oosDates = eqDates.slice(splitIdx);
      const isStats = computeSeriesStats(isVals, isDates, isVals[0]);
      const oosStats = computeSeriesStats(oosVals, oosDates, oosVals[0]);
      const oosSoxl = computeSeriesStats(equityCurve.slice(splitIdx).map(e => e.soxlBh), oosDates, equityCurve[splitIdx].soxlBh);
      walkForward = {
        inSample: { start: isDates[0], end: isDates[isDates.length - 1], ...isStats },
        outOfSample: { start: oosDates[0], end: oosDates[oosDates.length - 1], ...oosStats, soxlCagr: oosSoxl.cagrPct, soxlMdd: oosSoxl.mddPct }
      };
    }

    const yearly = computeYearlyReturns(equityCurve);

    return {
      config: cfg,
      startDate: slice[0].d,
      endDate: slice[n - 1].d,
      tradingDays: n,
      openPosition: ledger.shares > 0 ? {
        shares: +ledger.shares.toFixed(2),
        avgCost: +ledger.avgCost.toFixed(2),
        currentPrice: slice[n - 1].c,
        unrealizedPct: +(((slice[n - 1].c / ledger.avgCost) - 1) * 100).toFixed(2),
        tranchesUsed: ledger.tranchesUsed,
        partialTaken: ledger.partialTaken
      } : null,
      stats: {
        strategy: {
          ...statsStrategy,
          winRate,
          profitFactor,
          avgHoldDays,
          avgRetPct,
          avgWinPct,
          avgLossPct,
          payoffRatio,
          maxConsecLoss,
          recoveryFactor,
          tradeCount: trades.length,
          timeInMarket,
          totalCostsPaid: +ledger.totalCostsPaid.toFixed(2),
          totalCashInterest: +ledger.totalCashInterest.toFixed(2)
        },
        soxlBh: statsSoxlBh,
        soxxBh: statsSoxxBh
      },
      regimeStats,
      walkForward,
      equityCurve,
      markers,
      trades: trades.slice().reverse(),
      yearly
    };
  }

  function computeSeriesStats(values, dates, initialCapital) {
    const n = values.length;
    const baseCap = initialCapital > 0 ? initialCapital : Math.max(1e-6, values[0]);
    const finalVal = values[n - 1];
    const totalRet = ((finalVal / baseCap) - 1) * 100;
    const d0 = parseDateSafe(dates[0]);
    const d1 = parseDateSafe(dates[n - 1]);
    const years = Math.max(0.1, (d1 - d0) / (365.25 * 86400 * 1000));
    const cagr = (Math.pow(Math.max(1e-6, finalVal / baseCap), 1 / years) - 1) * 100;

    let peak = values[0];
    let maxDd = 0;
    let peakDate = dates[0];
    let ddStart = dates[0];
    let ddEnd = dates[0];
    const drawdowns = new Array(n).fill(0);

    const rets = [];
    for (let i = 0; i < n; i++) {
      if (values[i] > peak) {
        peak = values[i];
        peakDate = dates[i];
      }
      const dd = peak > 0 ? ((values[i] / peak) - 1) * 100 : 0;
      drawdowns[i] = dd;
      if (dd < maxDd) {
        maxDd = dd;
        ddStart = peakDate;
        ddEnd = dates[i];
      }
      if (i > 0 && values[i - 1] > 0) {
        rets.push((values[i] / values[i - 1]) - 1);
      }
    }

    const rfDaily = 0.03 / 252;
    const mean = rets.reduce((a, b) => a + b, 0) / Math.max(1, rets.length);
    const varSum = rets.reduce((a, r) => a + Math.pow(r - mean, 2), 0);
    const std = Math.sqrt(varSum / Math.max(1, rets.length - 1));
    const downSum = rets.reduce((a, r) => a + (r < rfDaily ? Math.pow(r - rfDaily, 2) : 0), 0);
    const downStd = Math.sqrt(downSum / Math.max(1, rets.length - 1));

    const sharpe = std > 0 ? ((mean - rfDaily) / std) * Math.sqrt(252) : 0;
    const sortino = downStd > 0 ? ((mean - rfDaily) / downStd) * Math.sqrt(252) : 0;
    const calmar = maxDd < 0 ? cagr / Math.abs(maxDd) : 0;

    return {
      finalEquity: finalVal,
      totalReturnPct: totalRet,
      cagrPct: cagr,
      mddPct: maxDd,
      mddPeriod: `${ddStart} ~ ${ddEnd}`,
      sharpe,
      sortino,
      calmar,
      drawdowns
    };
  }

  function computeYearlyReturns(equityCurve) {
    const byYear = new Map();
    for (const pt of equityCurve) {
      const y = pt.d.slice(0, 4);
      if (!byYear.has(y)) byYear.set(y, { first: pt, last: pt });
      else byYear.get(y).last = pt;
    }
    const rows = [];
    let prevEnd = null;
    for (const [year, span] of byYear.entries()) {
      const base = prevEnd || span.first;
      const stratRet = ((span.last.equity / base.equity) - 1) * 100;
      const soxlRet = ((span.last.soxlBh / base.soxlBh) - 1) * 100;
      const soxxRet = (base.soxxBh && span.last.soxxBh) ? ((span.last.soxxBh / base.soxxBh) - 1) * 100 : null;
      rows.push({
        year,
        stratRet: +stratRet.toFixed(1),
        soxlRet: +soxlRet.toFixed(1),
        soxxRet: soxxRet !== null ? +soxxRet.toFixed(1) : null,
        alphaVsSoxl: +(stratRet - soxlRet).toFixed(1)
      });
      prevEnd = span.last;
    }
    return rows.reverse();
  }

  /**
   * 자금관리 · 분할매수 비중 · ATR 손절 / 트레일링 스탑 시뮬레이터
   */
  function computePositionPlan(latestRec, recentRecords, params) {
    const price = latestRec.c;
    const atr = latestRec.atr14 || price * 0.065;
    const totalBudgetUsd = Math.max(100, Number(params.totalBudgetUsd) || 10000);
    const fxRate = Math.max(500, Number(params.fxRate) || 1380);
    const totalTranches = clamp(Math.round(Number(params.tranches) || 5), 2, 10);
    const weightMode = params.weightMode || 'pyramid';
    const stepDropPct = clamp(Number(params.stepDropPct) || 7.5, 2, 20);
    const curShares = Math.max(0, Number(params.currentShares) || 0);
    const curAvgPrice = Math.max(0, Number(params.currentAvgPrice) || 0);
    const atrStopMult = clamp(Number(params.atrStopMult) || 2.5, 1, 5);
    const atrTrailMult = clamp(Number(params.atrTrailMult) || 2.6, 1, 5);
    const tp1Pct = clamp(Number(params.tp1Pct) || 16, 5, 60);
    const tp2Pct = clamp(Number(params.tp2Pct) || 30, 10, 100);

    const weights = [];
    for (let k = 1; k <= totalTranches; k++) {
      weights.push(weightMode === 'pyramid' ? (0.7 + 0.3 * k) : 1);
    }
    const wSum = weights.reduce((a, b) => a + b, 0);
    const normWeights = weights.map(w => w / wSum);

    const ladder = [];
    let cumShares = curShares;
    let cumCost = curShares * curAvgPrice;
    const remainingBudget = Math.max(0, totalBudgetUsd - cumCost);

    const regimeSpacingMult = (latestRec.regime === 'BEAR' || latestRec.regime === 'PANIC') ? 1.25 : 1.0;
    const effStepPct = +(stepDropPct * regimeSpacingMult).toFixed(1);

    for (let k = 0; k < totalTranches; k++) {
      const targetPrice = Math.max(0.5, price * Math.pow(1 - effStepPct / 100, k));
      const allocUsd = remainingBudget * normWeights[k];
      const estShares = allocUsd / targetPrice;
      cumShares += estShares;
      cumCost += allocUsd;
      const newAvg = cumShares > 0 ? cumCost / cumShares : targetPrice;
      const reboundNeededPct = ((newAvg / targetPrice) - 1) * 100;

      ladder.push({
        step: k + 1,
        weightPct: +(normWeights[k] * 100).toFixed(1),
        targetPrice: +targetPrice.toFixed(2),
        dropFromNowPct: +(((targetPrice / price) - 1) * 100).toFixed(1),
        allocUsd: +allocUsd.toFixed(0),
        allocKrw: Math.round(allocUsd * fxRate),
        estShares: +estShares.toFixed(2),
        cumAvgPrice: +newAvg.toFixed(2),
        reboundToEvenPct: +reboundNeededPct.toFixed(1)
      });
    }

    const refBasis = curShares > 0 && curAvgPrice > 0 ? curAvgPrice : price;
    const refShares = curShares > 0 ? curShares : (ladder[0] ? ladder[0].estShares : 0);

    const last10 = recentRecords.slice(-10);
    const high10 = last10.reduce((m, r) => Math.max(m, r.h), price);

    const atrStopFromPrice = Math.max(0.5, price - atrStopMult * atr);
    const atrStopFromBasis = Math.max(0.5, refBasis - atrStopMult * atr);
    const chandelierStop = Math.max(0.5, high10 - atrTrailMult * atr);
    const tp1Price = refBasis * (1 + tp1Pct / 100);
    const tp2Price = refBasis * (1 + tp2Pct / 100);
    const bbUpperRef = latestRec.bbUpper || tp1Price;

    const riskPerShare = Math.max(0.01, refBasis - atrStopFromBasis);
    const reward1PerShare = Math.max(0, tp1Price - refBasis);
    const rrRatio = reward1PerShare / riskPerShare;

    const currentPnlUsd = curShares > 0 ? (price - curAvgPrice) * curShares : 0;
    const currentPnlPct = curShares > 0 && curAvgPrice > 0 ? ((price / curAvgPrice) - 1) * 100 : 0;

    return {
      price,
      atr: +atr.toFixed(2),
      atrPct: +((atr / price) * 100).toFixed(2),
      regimeSpacingMult,
      effStepPct,
      remainingBudgetUsd: +remainingBudget.toFixed(0),
      remainingBudgetKrw: Math.round(remainingBudget * fxRate),
      curShares,
      curAvgPrice,
      currentPnlUsd: +currentPnlUsd.toFixed(2),
      currentPnlPct: +currentPnlPct.toFixed(2),
      refBasis: +refBasis.toFixed(2),
      levels: {
        atrStopFromPrice: +atrStopFromPrice.toFixed(2),
        atrStopFromBasis: +atrStopFromBasis.toFixed(2),
        atrStopDropPct: +(((atrStopFromBasis / refBasis) - 1) * 100).toFixed(1),
        chandelierStop: +chandelierStop.toFixed(2),
        high10: +high10.toFixed(2),
        tp1Price: +tp1Price.toFixed(2),
        tp2Price: +tp2Price.toFixed(2),
        bbUpperRef: +bbUpperRef.toFixed(2),
        rrRatio: +rrRatio.toFixed(2),
        estStopLossUsd: Math.round(riskPerShare * refShares),
        estStopLossKrw: Math.round(riskPerShare * refShares * fxRate)
      },
      ladder
    };
  }

  /**
   * 바이낸스 USDⓈ-M 선물 계단식 유지증거금(Tiered MMR + Maintenance Amount Cum) 자동 청산가 시뮬레이터
   */
  function computeBinanceLiquidation(params) {
    const side = params.side === 'SHORT' ? 'SHORT' : 'LONG';
    const marginMode = params.marginMode === 'CROSS' ? 'CROSS' : 'ISOLATED';
    const entryPrice = Math.max(0.000001, Number(params.entryPrice) || 30);
    const leverage = clamp(Number(params.leverage) || 10, 1, 125);
    const marginUsdt = Math.max(1, Number(params.marginUsdt) || 1000);
    const walletBalance = Math.max(marginUsdt, Number(params.walletBalance) || marginUsdt);
    const extraMargin = Math.max(0, Number(params.extraMargin) || 0);
    const mmrMode = params.mmrMode || 'auto_alt'; // 'auto_std' | 'auto_alt' | 'fixed'
    const fixedMmrRaw = Number(params.mmrPct);
    const fixedMmrPct = Number.isFinite(fixedMmrRaw) ? clamp(fixedMmrRaw, 0.1, 25) : 0.5;
    const feeRaw = Number(params.feePct);
    const feeRate = params.includeFees !== false ? clamp((Number.isFinite(feeRaw) ? feeRaw : 0.05) / 100, 0, 0.01) : 0;
    const tpPrice = Number(params.tpPrice) || 0;
    const slPrice = Number(params.slPrice) || 0;

    function solveTieredLiquidation(qty, ep, collateral) {
      const tierTable = BINANCE_TIERS[mmrMode];
      if (!tierTable) {
        // Fixed manual MMR mode (cum = 0)
        const mmr = fixedMmrPct / 100;
        const effMmr = mmr + feeRate;
        const liqPrice = side === 'LONG'
          ? ((qty * (1 - effMmr)) > 0 ? (qty * ep - collateral) / (qty * (1 - effMmr)) : 0)
          : ((qty * (1 + effMmr)) > 0 ? (qty * ep + collateral) / (qty * (1 + effMmr)) : ep * 10);
        return {
          liqPrice: Math.max(0, liqPrice),
          tierNo: null,
          tierLabel: `수동 ${fixedMmrPct}%`,
          mmrPct: fixedMmrPct,
          cum: 0
        };
      }

      // Walk official bracket table: find first bracket where notional at liquidation <= maxNotional
      let chosen = tierTable.brackets[tierTable.brackets.length - 1];
      let solvedLiq = 0;
      for (const b of tierTable.brackets) {
        const mmr = b.mmrPct / 100;
        const effMmr = mmr + feeRate;
        let candLiq = 0;
        if (side === 'LONG') {
          const denom = qty * (1 - effMmr);
          candLiq = denom > 0 ? (qty * ep - collateral - b.cum) / denom : 0;
        } else {
          const denom = qty * (1 + effMmr);
          candLiq = denom > 0 ? (qty * ep + collateral + b.cum) / denom : ep * 10;
        }
        candLiq = Math.max(0, candLiq);
        const liqNotional = candLiq * qty;
        chosen = b;
        solvedLiq = candLiq;
        if (liqNotional <= b.maxNotional) break;
      }
      return {
        liqPrice: solvedLiq,
        tierNo: chosen.tier,
        tierLabel: `티어${chosen.tier} (${chosen.mmrPct}% · Cum $${chosen.cum.toLocaleString('en-US')})`,
        mmrPct: chosen.mmrPct,
        cum: chosen.cum
      };
    }

    function calcForLeverage(lev, customEntry, customMargin, customExtra, customWallet) {
      const ep = customEntry || entryPrice;
      const mg = customMargin || marginUsdt;
      const ex = customExtra !== undefined ? customExtra : extraMargin;
      const notional = mg * lev;
      const qty = notional / ep;
      const openFee = notional * feeRate;
      const collateral = marginMode === 'CROSS'
        ? Math.max(0, (customWallet || walletBalance) - openFee)
        : Math.max(0, mg + ex);

      const solved = solveTieredLiquidation(qty, ep, collateral);
      const liqPrice = solved.liqPrice;
      const bankruptPrice = Math.max(0, side === 'LONG'
        ? (qty * ep - collateral) / qty
        : (qty * ep + collateral) / qty);

      const distPct = ((liqPrice / ep) - 1) * 100;
      const absDistPct = Math.abs(distPct);

      let riskLabel = '보통', riskTone = 'info';
      if (liqPrice <= 0 && side === 'LONG') { riskLabel = '청산 없음(1x이하)'; riskTone = 'pos'; }
      else if (absDistPct >= 25) { riskLabel = '안전 구간'; riskTone = 'pos'; }
      else if (absDistPct >= 12) { riskLabel = '보통'; riskTone = 'info'; }
      else if (absDistPct >= 6) { riskLabel = '주의'; riskTone = 'warn'; }
      else if (absDistPct >= 2.5) { riskLabel = '고위험'; riskTone = 'neg'; }
      else { riskLabel = '극위험 (스치면 청산)'; riskTone = 'neg'; }

      return {
        leverage: lev,
        notional,
        qty,
        collateral,
        openFee,
        liqPrice,
        bankruptPrice,
        tierNo: solved.tierNo,
        tierLabel: solved.tierLabel,
        mmrPct: solved.mmrPct,
        cum: solved.cum,
        distPct,
        absDistPct,
        roePer1Pct: lev,
        riskLabel,
        riskTone
      };
    }

    const current = calcForLeverage(leverage);

    const calcExitStats = (exitP) => {
      if (!exitP || exitP <= 0) return null;
      const rawPnl = side === 'LONG'
        ? (exitP - entryPrice) * current.qty
        : (entryPrice - exitP) * current.qty;
      const closeFee = exitP * current.qty * feeRate;
      const netPnl = rawPnl - current.openFee - closeFee;
      const roePct = (netPnl / marginUsdt) * 100;
      const priceMovePct = ((exitP / entryPrice) - 1) * 100;
      const isLiquidatedBefore = side === 'LONG'
        ? (current.liqPrice > 0 && exitP <= current.liqPrice)
        : (exitP >= current.liqPrice);
      return { exitPrice: exitP, netPnl, roePct, priceMovePct, isLiquidatedBefore };
    };

    const tpStats = calcExitStats(tpPrice);
    const slStats = calcExitStats(slPrice);
    const rrRatio = (tpStats && slStats && slStats.netPnl < 0 && tpStats.netPnl > 0)
      ? tpStats.netPnl / Math.abs(slStats.netPnl)
      : null;

    const tiers = [2, 3, 5, 7, 10, 15, 20, 25, 50, 75, 100];
    const comparisonTable = tiers.map(lv => calcForLeverage(lv));

    // Scaled-in (DCA) 3-step simulation WITH pre-liquidation check & dynamic tier escalation!
    const dcaStepPct = clamp(Number(params.dcaStepPct) || 5, 1, 25);
    const dcaRows = [];
    let cumQty = 0;
    let cumNotional = 0;
    let cumMargin = 0;
    let prevLiqPrice = null;
    let alreadyLiquidated = false;

    for (let step = 1; step <= 3; step++) {
      const factor = side === 'LONG'
        ? Math.pow(1 - dcaStepPct / 100, step - 1)
        : Math.pow(1 + dcaStepPct / 100, step - 1);
      const stepPrice = entryPrice * factor;

      let liquidatedBeforeStep = alreadyLiquidated;
      if (!liquidatedBeforeStep && prevLiqPrice !== null) {
        if (side === 'LONG' && prevLiqPrice > 0 && stepPrice <= prevLiqPrice) liquidatedBeforeStep = true;
        else if (side === 'SHORT' && stepPrice >= prevLiqPrice) liquidatedBeforeStep = true;
      }
      if (liquidatedBeforeStep) alreadyLiquidated = true;

      const stepNotional = marginUsdt * leverage;
      const stepQty = stepNotional / stepPrice;
      cumQty += stepQty;
      cumNotional += stepNotional;
      cumMargin += marginUsdt;
      const avgEntry = cumNotional / cumQty;
      const sim = calcForLeverage(leverage, avgEntry, cumMargin, extraMargin, Math.max(walletBalance, cumMargin));

      dcaRows.push({
        step,
        stepPrice,
        avgEntry,
        cumMargin,
        cumNotional,
        liqPrice: sim.liqPrice,
        distPct: sim.distPct,
        tierLabel: sim.tierLabel,
        liquidatedBeforeStep,
        prevLiqPrice
      });
      if (!liquidatedBeforeStep) prevLiqPrice = sim.liqPrice;
    }

    return {
      side,
      marginMode,
      mmrMode,
      entryPrice,
      leverage,
      marginUsdt,
      walletBalance,
      extraMargin,
      mmrPct: current.mmrPct,
      feePct: feeRate * 100,
      current,
      tpStats,
      slStats,
      rrRatio,
      comparisonTable,
      dcaStepPct,
      dcaRows
    };
  }

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  global.SOXLBacktest = {
    PRESETS,
    BINANCE_TIERS,
    runBacktest,
    computePositionPlan,
    computeBinanceLiquidation
  };
})(window);
