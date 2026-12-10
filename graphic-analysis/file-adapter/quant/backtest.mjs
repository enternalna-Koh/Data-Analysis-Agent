import { AnalysisError, check } from '../../../analysis-contracts/index.mjs';
import { computePerformanceMetrics, mean, round, std } from './math-utils.mjs';
import { isSuspectedLookaheadName } from './schema-detector.mjs';

function buildSignals(series, strategy, params, signalColumn) {
  const n = series.length;
  const allowShort = Boolean(params.allowShort);
  const maxLev = params.maxLeverage ?? 1.0;
  const signals = new Array(n).fill(0);

  if (strategy === 'signal_column') {
    for (let t = 0; t < n; t++) {
      const v = series[t].extras?.[signalColumn];
      if (!Number.isFinite(v)) { signals[t] = 0; continue; }
      signals[t] = allowShort ? Math.max(-maxLev, Math.min(maxLev, v)) : Math.max(0, Math.min(maxLev, v));
    }
    return signals;
  }

  const closes = series.map(r => r.close);
  if (strategy === 'ma_cross') {
    const fast = params.fastWindow ?? 10;
    const slow = params.slowWindow ?? 30;
    for (let t = slow - 1; t < n; t++) {
      let sF = 0, sS = 0;
      for (let i = t - fast + 1; i <= t; i++) sF += closes[i];
      for (let i = t - slow + 1; i <= t; i++) sS += closes[i];
      const fMa = sF / fast, sMa = sS / slow;
      signals[t] = fMa > sMa ? maxLev : (allowShort ? -maxLev : 0);
    }
    return signals;
  }

  if (strategy === 'momentum') {
    const lb = params.lookbackWindow ?? 20;
    for (let t = lb; t < n; t++) {
      const mom = closes[t] / closes[t - lb] - 1;
      signals[t] = mom > 0 ? maxLev : (allowShort ? -maxLev : 0);
    }
    return signals;
  }

  if (strategy === 'mean_reversion') {
    const lb = params.lookbackWindow ?? 20;
    const entryZ = params.entryZ ?? 1.5;
    const exitZ = params.exitZ ?? 0.2;
    let state = 0;
    for (let t = lb - 1; t < n; t++) {
      const slice = closes.slice(t - lb + 1, t + 1);
      const m = mean(slice), s = std(slice, 1);
      if (m !== null && s !== null && s > 1e-12) {
        const z = (closes[t] - m) / s;
        if (state === 0) {
          if (z <= -entryZ) state = maxLev;
          else if (allowShort && z >= entryZ) state = -maxLev;
        } else if (state > 0 && z >= -exitZ) {
          state = 0;
        } else if (state < 0 && z <= exitZ) {
          state = 0;
        }
      }
      signals[t] = state;
    }
    return signals;
  }

  if (strategy === 'vol_target') {
    const lb = params.lookbackWindow ?? 20;
    const targetVol = params.targetVol ?? 0.15;
    const ann = params._ann ?? 252;
    const rets = series.map((r, i) => (i > 0 && r.close && series[i - 1].close ? r.close / series[i - 1].close - 1 : (r.ret ?? 0)));
    for (let t = lb; t < n; t++) {
      const s = std(rets.slice(t - lb + 1, t + 1), 1);
      const annVol = s !== null ? s * Math.sqrt(ann) : null;
      signals[t] = annVol && annVol > 1e-6 ? Math.max(0, Math.min(maxLev, targetVol / annVol)) : 0;
    }
    return signals;
  }

  throw new AnalysisError('INVALID_QUANT_PARAMS', `不支持的策略类型：${strategy}`);
}

/**
 * Mandatory Point-in-Time execution kernel:
 * Signal generated at close of bar t-1 takes effect strictly on bar t (shift(1) cannot be bypassed).
 */
function simulatePath(series, signals, { oneWayBps, annualizationFactor, riskFreeRate, benchmarkReturns }) {
  const n = series.length;
  const costRate = oneWayBps / 10000;
  const hasOpen = series.every(r => Number.isFinite(r.open) && r.open > 0 && Number.isFinite(r.close) && r.close > 0);
  const executionPriceMode = hasOpen ? 'next_open' : 'next_close_approx';

  const netReturns = new Array(n).fill(0);
  const grossReturns = new Array(n).fill(0);
  const positions = new Array(n).fill(0);
  const trades = [];
  let totalTurnover = 0;
  let totalCostDrag = 0;

  for (let t = 0; t < n; t++) {
    // Hardcoded shift(1): position active on bar t is decided strictly at close of bar t-1.
    const prevPos = t > 0 ? positions[t - 1] : 0;
    const newPos = t > 0 ? signals[t - 1] : 0;
    positions[t] = newPos;

    const turnover = Math.abs(newPos - prevPos);
    const fee = turnover * costRate;
    totalTurnover += turnover;
    totalCostDrag += fee;

    if (t === 0) {
      grossReturns[0] = 0;
      netReturns[0] = 0;
      continue;
    }

    let gross, net, execPrice;
    if (hasOpen) {
      const rOvernight = series[t].open / series[t - 1].close - 1;
      const rIntraday = series[t].close / series[t].open - 1;
      gross = (1 + prevPos * rOvernight) * (1 + newPos * rIntraday) - 1;
      net = (1 + prevPos * rOvernight) * (1 - fee) * (1 + newPos * rIntraday) - 1;
      execPrice = series[t].open;
    } else {
      const r = Number.isFinite(series[t].ret) ? series[t].ret : (series[t].close && series[t - 1].close ? series[t].close / series[t - 1].close - 1 : 0);
      gross = newPos * r;
      net = gross - fee;
      execPrice = series[t].close;
    }
    grossReturns[t] = gross;
    netReturns[t] = net;

    if (turnover > 0) {
      trades.push({
        date: series[t].date,
        prevPosition: prevPos,
        newPosition: newPos,
        turnover,
        execPrice: round(execPrice, 4),
        oneWayBps,
        feeImpact: fee,
      });
    }
  }

  const perf = computePerformanceMetrics(netReturns, { annualizationFactor, riskFreeRate, benchmarkReturns });
  const years = n / annualizationFactor;
  const annTurnover = years > 0 ? totalTurnover / years : 0;
  const sumTradeFees = trades.reduce((s, tr) => s + tr.feeImpact, 0);

  return {
    executionPriceMode,
    oneWayBps: round(oneWayBps, 2),
    metrics: {
      periods: perf.periods,
      totalReturn: perf.totalReturn,
      cagr: perf.cagr,
      annVol: perf.annVol,
      sharpe: perf.sharpe,
      sortino: perf.sortino,
      calmar: perf.calmar,
      maxDrawdown: perf.maxDrawdown,
      maxDrawdownDuration: perf.maxDrawdownDuration,
      winRate: perf.winRate,
      profitFactor: perf.profitFactor,
      var95: perf.var95,
      cvar95: perf.cvar95,
      var99: perf.var99,
      cvar99: perf.cvar99,
      tradeCount: trades.length,
      totalTurnover: round(totalTurnover, 6),
      annualizedTurnover: round(annTurnover, 6),
      totalFeeSum: totalCostDrag,
      tradeFeeReconciledDiff: Math.abs(totalCostDrag - sumTradeFees),
      benchmark: perf.benchmark,
    },
    netReturns,
    grossReturns,
    positions,
    equityCurve: perf.equityCurve,
    drawdownCurve: perf.drawdownCurve,
    trades,
  };
}

function buildSensitivityGrid(strategy, params) {
  if (strategy === 'ma_cross') {
    const f0 = params.fastWindow ?? 10, s0 = params.slowWindow ?? 30;
    const fasts = [...new Set([Math.max(2, Math.round(f0 * 0.7)), f0, Math.round(f0 * 1.3)])];
    const slows = [...new Set([Math.max(5, Math.round(s0 * 0.75)), s0, Math.round(s0 * 1.25)])];
    const grid = [];
    for (const fastWindow of fasts) {
      for (const slowWindow of slows) {
        if (fastWindow < slowWindow) grid.push({ ...params, fastWindow, slowWindow });
      }
    }
    return grid;
  }
  if (strategy === 'momentum' || strategy === 'vol_target') {
    const lb0 = params.lookbackWindow ?? 20;
    const lbs = [...new Set([Math.max(3, Math.round(lb0 * 0.5)), Math.max(4, Math.round(lb0 * 0.75)), lb0, Math.round(lb0 * 1.25), Math.round(lb0 * 1.5)])];
    return lbs.map(lookbackWindow => ({ ...params, lookbackWindow }));
  }
  if (strategy === 'mean_reversion') {
    const lb0 = params.lookbackWindow ?? 20;
    const z0 = params.entryZ ?? 1.5;
    const lbs = [...new Set([Math.max(5, Math.round(lb0 * 0.75)), lb0, Math.round(lb0 * 1.25)])];
    const zs = [...new Set([Math.max(0.5, round(z0 * 0.8, 2)), z0, round(z0 * 1.2, 2)])];
    const grid = [];
    for (const lookbackWindow of lbs) for (const entryZ of zs) grid.push({ ...params, lookbackWindow, entryZ });
    return grid;
  }
  return [];
}

function buildMonthlyReturns(series, returns) {
  const byMonth = new Map();
  for (let i = 0; i < series.length; i++) {
    const ym = series[i].date.slice(0, 7);
    byMonth.set(ym, (byMonth.get(ym) ?? 1) * (1 + (returns[i] ?? 0)));
  }
  return [...byMonth.entries()].map(([month, eq]) => ({ month, return: round(eq - 1, 6) }));
}

export function runBacktest(normalized, args = {}, benchmarkNormalized = null) {
  const cfg = args.backtest ?? {};
  const warnings = [];
  check(!normalized.isWide, 'UNSUPPORTED_QUANT_SCHEMA', '策略回测模式需要单标的行情或带标的列的长表面板（非宽表收益率矩阵）。');

  let targetSymbol = cfg.symbol ?? null;
  let series;
  if (normalized.symbols.length === 1) {
    targetSymbol = normalized.symbols[0];
    series = normalized.records;
  } else {
    if (targetSymbol) {
      series = normalized.records.filter(r => r.symbol === targetSymbol);
      check(series.length > 0, 'INVALID_QUANT_PARAMS', `指定标的 "${targetSymbol}" 在数据中不存在。`, { availableSymbols: normalized.symbols.slice(0, 20) });
    } else {
      targetSymbol = normalized.symbols[0];
      series = normalized.records.filter(r => r.symbol === targetSymbol);
      warnings.push(`多标的面板未指定 backtest.symbol，已默认选取按字典序首个标的 ${targetSymbol} 执行单标的回测审计。`);
    }
  }

  check(series.length >= 30, 'INSUFFICIENT_OBSERVATIONS', `回测至少需要 30 期有效观测，当前仅 ${series.length} 期。`);

  // Determine strategy & enforce static lookahead guard.
  const strategy = cfg.strategy ?? (cfg.signalColumn ? 'signal_column' : (normalized.schema.signalCandidates[0] ? 'signal_column' : 'ma_cross'));
  const signalColumn = strategy === 'signal_column' ? (cfg.signalColumn ?? normalized.schema.signalCandidates[0]) : null;
  if (strategy === 'signal_column') {
    check(signalColumn && normalized.profile.headers.includes(signalColumn), 'MISSING_REQUIRED_COLUMNS', `信号列 "${signalColumn}" 不存在。`, { headers: normalized.profile.headers });
    check(!isSuspectedLookaheadName(signalColumn), 'LOOKAHEAD_SUSPECTED', `信号列 "${signalColumn}" 名称命中未来函数高危规则（future/next/lead/target），已拒绝回测。`, { column: signalColumn });
  } else {
    check(series.every(r => Number.isFinite(r.close) && r.close > 0), 'MISSING_REQUIRED_COLUMNS', `策略模板 ${strategy} 需要完整有效的价格列（close/adj_close）。`);
  }

  const ann = normalized.profile.frequency.annualizationFactor;
  const riskFreeRate = cfg.riskFreeRate ?? 0.02;
  const commissionBps = cfg.commissionBps ?? 10;
  const slippageBps = cfg.slippageBps ?? 5;
  const stressMultiplier = cfg.stressMultiplier ?? 2;
  const baseBps = commissionBps + slippageBps;
  const stressBps = baseBps * stressMultiplier;
  const oosRatio = cfg.oosRatio ?? 0.30;
  const wfSplits = cfg.walkForwardSplits ?? 3;
  const params = { ...(cfg.params ?? {}), _ann: ann };

  // Align optional benchmark returns by date.
  let benchmarkReturns = null;
  if (benchmarkNormalized) {
    const bMap = new Map();
    const bRows = benchmarkNormalized.isWide ? benchmarkNormalized.wideReturns : benchmarkNormalized.records;
    for (const r of bRows) {
      const val = benchmarkNormalized.isWide ? r.values[benchmarkNormalized.wideAssetNames[0]] : r.ret;
      if (Number.isFinite(val)) bMap.set(r.date, val);
    }
    benchmarkReturns = series.map(r => bMap.get(r.date) ?? 0);
  } else if (normalized.schema.mapped.benchmark) {
    const bVals = series.map(r => r.benchmark);
    const isLevel = bVals.filter(Number.isFinite).some(v => Math.abs(v) > 1.5);
    benchmarkReturns = series.map((r, i) => {
      if (!Number.isFinite(r.benchmark)) return 0;
      if (!isLevel) return r.benchmark;
      return i > 0 && Number.isFinite(series[i - 1].benchmark) && series[i - 1].benchmark > 0
        ? r.benchmark / series[i - 1].benchmark - 1 : 0;
    });
  }

  const signals = buildSignals(series, strategy, params, signalColumn);
  const zeroRun = simulatePath(series, signals, { oneWayBps: 0, annualizationFactor: ann, riskFreeRate, benchmarkReturns });
  const baseRun = simulatePath(series, signals, { oneWayBps: baseBps, annualizationFactor: ann, riskFreeRate, benchmarkReturns });
  const stressRun = simulatePath(series, signals, { oneWayBps: stressBps, annualizationFactor: ann, riskFreeRate, benchmarkReturns });

  // Strict non-overlapping IS / OOS split.
  const splitIdx = Math.max(15, Math.min(series.length - 10, Math.floor(series.length * (1 - oosRatio))));
  const isRet = baseRun.netReturns.slice(0, splitIdx);
  const oosRet = baseRun.netReturns.slice(splitIdx);
  const isBench = benchmarkReturns ? benchmarkReturns.slice(0, splitIdx) : null;
  const oosBench = benchmarkReturns ? benchmarkReturns.slice(splitIdx) : null;
  const isMetrics = computePerformanceMetrics(isRet, { annualizationFactor: ann, riskFreeRate, benchmarkReturns: isBench });
  const oosMetrics = computePerformanceMetrics(oosRet, { annualizationFactor: ann, riskFreeRate, benchmarkReturns: oosBench });

  const oosSharpeDecay = (isMetrics.sharpe !== null && isMetrics.sharpe > 0.1 && oosMetrics.sharpe !== null)
    ? round(1 - oosMetrics.sharpe / isMetrics.sharpe, 6) : null;

  // Non-overlapping rolling Walk-Forward evaluation windows.
  const blockSize = Math.floor(series.length / (wfSplits + 1));
  const walkForwardWindows = [];
  if (blockSize >= 10) {
    for (let k = 1; k <= wfSplits; k++) {
      const trainStart = 0;
      const trainEnd = k * blockSize - 1;
      const testStart = k * blockSize;
      const testEnd = k === wfSplits ? series.length - 1 : (k + 1) * blockSize - 1;
      if (testEnd - testStart < 5) continue;
      const trPerf = computePerformanceMetrics(baseRun.netReturns.slice(trainStart, trainEnd + 1), { annualizationFactor: ann, riskFreeRate });
      const tePerf = computePerformanceMetrics(baseRun.netReturns.slice(testStart, testEnd + 1), { annualizationFactor: ann, riskFreeRate });
      walkForwardWindows.push({
        fold: k,
        trainRange: `${series[trainStart].date} ~ ${series[trainEnd].date}`,
        testRange: `${series[testStart].date} ~ ${series[testEnd].date}`,
        trainBars: trainEnd - trainStart + 1,
        testBars: testEnd - testStart + 1,
        trainSharpe: trPerf.sharpe,
        testSharpe: tePerf.sharpe,
        testReturn: tePerf.totalReturn,
        testMaxDrawdown: tePerf.maxDrawdown,
      });
    }
  }

  // Parameter neighborhood sensitivity scan for template strategies.
  let sensitivity = null;
  if (strategy !== 'signal_column' && (cfg.runSensitivity ?? true)) {
    const grid = buildSensitivityGrid(strategy, params);
    const items = grid.map(p => {
      const sig = buildSignals(series, strategy, p, null);
      const run = simulatePath(series, sig, { oneWayBps: baseBps, annualizationFactor: ann, riskFreeRate, benchmarkReturns: null });
      const { _ann, ...cleanParams } = p;
      return {
        params: cleanParams,
        totalReturn: run.metrics.totalReturn,
        sharpe: run.metrics.sharpe,
        maxDrawdown: run.metrics.maxDrawdown,
        tradeCount: run.metrics.tradeCount,
      };
    });
    const sharpes = items.map(x => x.sharpe).filter(Number.isFinite);
    const posRatio = sharpes.length ? sharpes.filter(s => s > 0).length / sharpes.length : 0;
    const sharpeStd = std(sharpes, 1) ?? 0;
    const meanSharpe = mean(sharpes);
    const stabilityScore = round(Math.max(0, Math.min(1, posRatio * (1 / (1 + sharpeStd)))), 4);
    sensitivity = {
      trialsCount: items.length,
      positiveSharpeRatio: round(posRatio, 4),
      neighborMeanSharpe: round(meanSharpe, 6),
      neighborMinSharpe: sharpes.length ? round(Math.min(...sharpes), 6) : null,
      neighborMaxSharpe: sharpes.length ? round(Math.max(...sharpes), 6) : null,
      parameterStabilityScore: stabilityScore,
      grid: items,
    };
  }

  let overfitRisk = 'low';
  if ((oosSharpeDecay !== null && oosSharpeDecay > 0.6) || (sensitivity && sensitivity.parameterStabilityScore < 0.35)) {
    overfitRisk = 'high';
    warnings.push('过拟合风险较高：样本外夏普显著衰减或参数邻域稳定性偏低，需谨慎评估真实边缘。');
  } else if ((oosSharpeDecay !== null && oosSharpeDecay > 0.3) || (sensitivity && sensitivity.parameterStabilityScore < 0.6)) {
    overfitRisk = 'medium';
  }
  if (baseRun.executionPriceMode === 'next_close_approx') {
    warnings.push('缺少完整的同口径开盘/收盘价，已按 T+1 期间收益近似执行（shift(1) 仍严格生效，但不单独分解隔夜收益）。');
  }

  // Build benchmark cumulative equity series for plotting.
  const benchEquity = [];
  if (benchmarkReturns) {
    let bEq = 1.0;
    for (let i = 0; i < series.length; i++) {
      bEq *= (1 + (benchmarkReturns[i] ?? 0));
      benchEquity.push(bEq);
    }
  }

  const equitySeries = series.map((r, i) => ({
    date: r.date,
    period: i < splitIdx ? 'IS' : 'OOS',
    position: round(baseRun.positions[i], 4),
    zero_friction_equity: round(zeroRun.equityCurve[i], 6),
    base_equity: round(baseRun.equityCurve[i], 6),
    stress_2x_equity: round(stressRun.equityCurve[i], 6),
    benchmark_equity: benchEquity.length ? round(benchEquity[i], 6) : null,
    base_drawdown: round(-baseRun.drawdownCurve[i], 6),
  }));

  const { _ann, ...effectiveParams } = params;
  return {
    symbol: targetSymbol,
    strategy,
    signalColumn,
    effectiveParams,
    executionPriceMode: baseRun.executionPriceMode,
    shiftEnforced: 1,
    frictionAssumptions: { commissionBps, slippageBps, baseOneWayBps: baseBps, stressMultiplier, stressOneWayBps: stressBps, riskFreeRate, annualizationFactor: ann },
    frictionTiers: {
      zero_friction: zeroRun.metrics,
      base_friction: baseRun.metrics,
      stress_2x_friction: stressRun.metrics,
    },
    inSample: {
      dateRange: { start: series[0].date, end: series[splitIdx - 1].date },
      periods: isMetrics.periods,
      totalReturn: isMetrics.totalReturn,
      cagr: isMetrics.cagr,
      annVol: isMetrics.annVol,
      sharpe: isMetrics.sharpe,
      maxDrawdown: isMetrics.maxDrawdown,
    },
    outOfSample: {
      dateRange: { start: series[splitIdx].date, end: series[series.length - 1].date },
      periods: oosMetrics.periods,
      totalReturn: oosMetrics.totalReturn,
      cagr: oosMetrics.cagr,
      annVol: oosMetrics.annVol,
      sharpe: oosMetrics.sharpe,
      maxDrawdown: oosMetrics.maxDrawdown,
    },
    oosSharpeDecay,
    walkForwardWindows,
    sensitivity,
    overfitRisk,
    monthlyReturns: buildMonthlyReturns(series, baseRun.netReturns),
    equitySeries,
    trades: baseRun.trades,
    warnings,
  };
}
