import { AnalysisError, check } from '../../../analysis-contracts/index.mjs';
import {
  averageOffDiagonal, clamp, computePerformanceMetrics, correlationMatrix, dot, ledoitWolfCovariance,
  mean, portfolioVariance, projectCappedSimplex, riskContributions, round, solveMaxSharpeAndFrontier,
  solveMinVariance, solveRiskParity,
} from './math-utils.mjs';

function buildWideReturnPanel(normalized, assetColumns) {
  const warnings = [];
  if (normalized.isWide) {
    const assets = assetColumns ?? normalized.wideAssetNames;
    for (const a of assets) {
      check(normalized.wideAssetNames.includes(a), 'MISSING_REQUIRED_COLUMNS', `指定资产列 "${a}" 不存在。`, { availableAssets: normalized.wideAssetNames });
    }
    const dates = [];
    const matrix = [];
    let droppedPartial = 0;
    for (const row of normalized.wideReturns) {
      const vec = assets.map(a => row.values[a]);
      if (vec.every(Number.isFinite)) {
        dates.push(row.date);
        matrix.push(vec);
      } else {
        droppedPartial++;
      }
    }
    if (droppedPartial > 0) warnings.push(`宽表中有 ${droppedPartial} 期存在部分资产缺失值，已按完整截面日期对齐剔除（未用 0 填补）。`);
    return { assets, dates, matrix, warnings };
  }

  // Pivot long multi-symbol panel into complete-case wide return matrix.
  const assets = assetColumns ?? normalized.symbols;
  check(assets.length >= 2, 'UNSUPPORTED_QUANT_SCHEMA', '多资产组合配置至少需要 2 个资产。');
  for (const a of assets) {
    check(normalized.symbols.includes(a), 'MISSING_REQUIRED_COLUMNS', `指定资产 "${a}" 在面板中不存在。`, { availableSymbols: normalized.symbols.slice(0, 30) });
  }
  const byDate = new Map();
  for (const rec of normalized.records) {
    if (!assets.includes(rec.symbol)) continue;
    if (!byDate.has(rec.date)) byDate.set(rec.date, new Map());
    byDate.get(rec.date).set(rec.symbol, rec.ret);
  }
  const sortedDates = [...byDate.keys()].sort();
  const dates = [];
  const matrix = [];
  let droppedPartial = 0;
  for (const d of sortedDates) {
    const map = byDate.get(d);
    const vec = assets.map(a => map.get(a));
    if (vec.every(Number.isFinite)) {
      dates.push(d);
      matrix.push(vec);
    } else {
      droppedPartial++;
    }
  }
  if (droppedPartial > 0) warnings.push(`长表透视为资产收益矩阵时有 ${droppedPartial} 期缺失部分标的收益，已按完整截面日期对齐。`);
  return { assets, dates, matrix, warnings };
}

function solveWeightsForMethod(method, means, cov, { minWeight, maxWeight, rfPerPeriod }) {
  const n = means.length;
  if (method === 'equal_weight') return projectCappedSimplex(new Array(n).fill(1 / n), minWeight, maxWeight);
  if (method === 'min_variance') return solveMinVariance(cov, minWeight, maxWeight);
  if (method === 'risk_parity') return solveRiskParity(cov, minWeight, maxWeight);
  if (method === 'max_sharpe') return solveMaxSharpeAndFrontier(means, cov, minWeight, maxWeight, rfPerPeriod).weights;
  throw new AnalysisError('INVALID_QUANT_PARAMS', `未知组合配置方法：${method}`);
}

function isCalendarRebalance(prevDate, currDate, mode) {
  if (mode === 'monthly') return prevDate.slice(0, 7) !== currDate.slice(0, 7);
  if (mode === 'quarterly') {
    const q = d => `${d.slice(0, 4)}-Q${Math.floor((Number(d.slice(5, 7)) - 1) / 3) + 1}`;
    return q(prevDate) !== q(currDate);
  }
  return false;
}

function simulateOosPortfolio(method, dates, matrix, {
  lookbackWindow, rebalance, driftThreshold, minWeight, maxWeight, useShrinkage, riskFreeRate, annualizationFactor, oneWayBps,
}) {
  const T = dates.length;
  const N = matrix[0].length;
  const rfPerPeriod = riskFreeRate / annualizationFactor;
  const costRate = oneWayBps / 10000;

  const oosDates = [];
  const netReturns = [];
  const grossReturns = [];
  const weightHistory = [];
  let currentWeights = null;
  let targetWeights = null;
  let totalTurnover = 0;
  let totalCostDrag = 0;
  let rebalanceCount = 0;

  for (let t = lookbackWindow; t < T; t++) {
    let shouldRebalance = false;
    if (currentWeights === null) {
      shouldRebalance = true;
    } else if (rebalance === 'drift_threshold') {
      const maxDrift = Math.max(...currentWeights.map((w, i) => Math.abs(w - targetWeights[i])));
      if (maxDrift >= driftThreshold) shouldRebalance = true;
    } else {
      shouldRebalance = isCalendarRebalance(dates[t - 1], dates[t], rebalance);
    }

    let periodCost = 0;
    if (shouldRebalance) {
      // Strictly historical window [t - lookbackWindow, t - 1] (NEVER includes day t!).
      const hist = matrix.slice(t - lookbackWindow, t);
      const { means, cov } = ledoitWolfCovariance(hist, { useShrinkage });
      const nextTarget = solveWeightsForMethod(method, means, cov, { minWeight, maxWeight, rfPerPeriod });
      let turnover = 0;
      for (let i = 0; i < N; i++) turnover += Math.abs(nextTarget[i] - (currentWeights?.[i] ?? 0));
      periodCost = turnover * costRate;
      totalTurnover += turnover;
      totalCostDrag += periodCost;
      if (currentWeights !== null) rebalanceCount++;
      targetWeights = nextTarget;
      currentWeights = nextTarget.slice();
      weightHistory.push({ date: dates[t], weights: nextTarget.map(w => round(w, 6)), turnover: round(turnover, 6) });
    }

    const rVec = matrix[t];
    const gross = dot(currentWeights, rVec);
    const net = gross - periodCost;
    oosDates.push(dates[t]);
    grossReturns.push(gross);
    netReturns.push(net);

    // Drift weights according to realized returns on day t.
    const denom = 1 + gross;
    if (denom > 1e-9) {
      currentWeights = currentWeights.map((w, i) => (w * (1 + rVec[i])) / denom);
    }
  }

  const perf = computePerformanceMetrics(netReturns, { annualizationFactor, riskFreeRate });
  const years = netReturns.length / annualizationFactor;
  const annTurnover = years > 0 ? totalTurnover / years : 0;

  // Statistical Half-Kelly cap reference based on OOS realized excess return and variance.
  const avgNet = mean(netReturns);
  const periodVar = netReturns.length > 1 ? netReturns.reduce((s, r) => s + (r - avgNet) ** 2, 0) / (netReturns.length - 1) : null;
  const rawFullKelly = periodVar && periodVar > 1e-12 ? (avgNet - rfPerPeriod) / periodVar : 0;
  const halfKellyCap = round(clamp(0.5 * rawFullKelly, 0, 1), 4);

  return {
    method,
    rebalance,
    metrics: {
      oosPeriods: perf.periods,
      oosStartDate: oosDates[0],
      oosEndDate: oosDates[oosDates.length - 1],
      totalReturn: perf.totalReturn,
      cagr: perf.cagr,
      annVol: perf.annVol,
      sharpe: perf.sharpe,
      sortino: perf.sortino,
      calmar: perf.calmar,
      maxDrawdown: perf.maxDrawdown,
      maxDrawdownDuration: perf.maxDrawdownDuration,
      var95: perf.var95,
      cvar95: perf.cvar95,
      var99: perf.var99,
      cvar99: perf.cvar99,
      rebalanceCount,
      totalTurnover: round(totalTurnover, 6),
      annualizedTurnover: round(annTurnover, 6),
      totalCostDrag: round(totalCostDrag, 6),
      halfKellyCap,
    },
    oosDates,
    equityCurve: perf.equityCurve,
    drawdownCurve: perf.drawdownCurve,
    weightHistory,
  };
}

export function runPortfolioResearch(normalized, args = {}) {
  const cfg = args.portfolio ?? {};
  const { assets, dates, matrix, warnings } = buildWideReturnPanel(normalized, cfg.assetColumns);
  const N = assets.length;
  const T = dates.length;
  const minWeight = cfg.minWeight ?? 0;
  const maxWeight = cfg.maxWeight ?? Math.max(0.40, Math.ceil((1 / N) * 100) / 100);
  check(N * minWeight <= 1 + 1e-9 && N * maxWeight >= 1 - 1e-9, 'INVALID_QUANT_PARAMS',
    `权重约束不可行：${N} 个资产无法同时满足 minWeight=${minWeight} 与 maxWeight=${maxWeight} 且权重和为 1。`);

  const lookbackWindow = cfg.lookbackWindow ?? 60;
  check(T >= lookbackWindow + 20, 'INSUFFICIENT_OBSERVATIONS',
    `多资产组合 OOS 回测至少需要 lookbackWindow + 20 = ${lookbackWindow + 20} 期完整数据，当前仅 ${T} 期。`);

  const methods = cfg.methods ?? ['equal_weight', 'min_variance', 'risk_parity', 'max_sharpe'];
  const rebalance = cfg.rebalance ?? 'monthly';
  const driftThreshold = cfg.driftThreshold ?? 0.05;
  const useShrinkage = (cfg.shrinkage ?? 'ledoit_wolf') === 'ledoit_wolf';
  const riskFreeRate = cfg.riskFreeRate ?? 0.02;
  const downsideQuantile = cfg.downsideQuantile ?? 0.20;
  const oneWayBps = (cfg.commissionBps ?? 10) + (cfg.slippageBps ?? 5);
  const ann = normalized.profile.frequency.annualizationFactor;
  const rfPerPeriod = riskFreeRate / ann;

  // Run OOS rolling rebalance simulations for all requested methods.
  const simulations = methods.map(method => simulateOosPortfolio(method, dates, matrix, {
    lookbackWindow, rebalance, driftThreshold, minWeight, maxWeight, useShrinkage, riskFreeRate, annualizationFactor: ann, oneWayBps,
  }));

  // Latest estimation window snapshot: exact weights, estimated volatility, risk contribution & efficient frontier.
  const latestWindow = matrix.slice(T - lookbackWindow, T);
  const { means: latestMeans, cov: latestCov, shrinkageIntensity } = ledoitWolfCovariance(latestWindow, { useShrinkage });
  const { frontier } = solveMaxSharpeAndFrontier(latestMeans, latestCov, minWeight, maxWeight, rfPerPeriod);

  const latestAllocations = {};
  for (const method of methods) {
    const w = solveWeightsForMethod(method, latestMeans, latestCov, { minWeight, maxWeight, rfPerPeriod });
    const estVolPeriod = Math.sqrt(portfolioVariance(w, latestCov));
    const rc = riskContributions(w, latestCov);
    const targetRc = 1 / N;
    const interior = w.every(wi => wi > minWeight + 1e-4 && wi < maxWeight - 1e-4);
    const maxRcDev = Math.max(...rc.map(r => Math.abs(r - targetRc)));
    latestAllocations[method] = {
      weights: Object.fromEntries(assets.map((a, i) => [a, round(w[i], 6)])),
      riskContributionPct: Object.fromEntries(assets.map((a, i) => [a, round(rc[i], 6)])),
      estimatedAnnVol: round(estVolPeriod * Math.sqrt(ann), 6),
      estimatedAnnReturn: round(dot(w, latestMeans) * ann, 6),
      allInteriorWeights: interior,
      maxRiskContributionDeviation: round(maxRcDev, 6),
    };
  }

  // Tail / Downside Correlation Analysis: normal vs worst downsideQuantile equal-weight market days.
  const mktReturns = matrix.map((row, idx) => ({ idx, r: mean(row) }));
  const sortedMkt = mktReturns.slice().sort((a, b) => a.r - b.r || a.idx - b.idx);
  const tailCount = Math.max(10, Math.floor(T * downsideQuantile));
  const tailIndices = new Set(sortedMkt.slice(0, tailCount).map(x => x.idx));
  const downsideMatrix = matrix.filter((_, idx) => tailIndices.has(idx));

  const normalCorrelation = correlationMatrix(matrix).map(row => row.map(v => round(v, 4)));
  const downsideCorrelation = correlationMatrix(downsideMatrix).map(row => row.map(v => round(v, 4)));
  const avgNormalCorrelation = round(averageOffDiagonal(normalCorrelation), 4);
  const avgDownsideCorrelation = round(averageOffDiagonal(downsideCorrelation), 4);
  const tailCorrelationDelta = (avgNormalCorrelation !== null && avgDownsideCorrelation !== null)
    ? round(avgDownsideCorrelation - avgNormalCorrelation, 4) : null;
  const tailCorrelationSpike = tailCorrelationDelta !== null && tailCorrelationDelta >= 0.15;
  if (tailCorrelationSpike) {
    warnings.push(`尾部相关性坍塌预警：最差 ${Math.round(downsideQuantile * 100)}% 下跌日平均相关性（${avgDownsideCorrelation}）较常态（${avgNormalCorrelation}）上升 +${tailCorrelationDelta}，存在暴跌共振风险。`);
  }

  // Rebalance frequency sensitivity comparison on risk_parity (or first requested method).
  const baseRebalMethod = methods.includes('risk_parity') ? 'risk_parity' : methods[0];
  const rebalanceComparison = ['monthly', 'quarterly', 'drift_threshold'].map(mode => {
    const sim = simulateOosPortfolio(baseRebalMethod, dates, matrix, {
      lookbackWindow, rebalance: mode, driftThreshold, minWeight, maxWeight, useShrinkage, riskFreeRate, annualizationFactor: ann, oneWayBps,
    });
    return {
      method: baseRebalMethod,
      rebalance: mode,
      totalReturn: sim.metrics.totalReturn,
      cagr: sim.metrics.cagr,
      annVol: sim.metrics.annVol,
      sharpe: sim.metrics.sharpe,
      maxDrawdown: sim.metrics.maxDrawdown,
      rebalanceCount: sim.metrics.rebalanceCount,
      annualizedTurnover: sim.metrics.annualizedTurnover,
      totalCostDrag: sim.metrics.totalCostDrag,
    };
  });

  // Build aligned OOS equity table across methods for Notebook / Graphic Walker.
  const oosDates = simulations[0].oosDates;
  const equitySeries = oosDates.map((date, i) => {
    const row = { date };
    for (const sim of simulations) {
      row[`${sim.method}_equity`] = round(sim.equityCurve[i], 6);
      row[`${sim.method}_drawdown`] = round(-sim.drawdownCurve[i], 6);
    }
    return row;
  });

  const comparisonTable = simulations.map(sim => ({
    method: sim.method,
    ...sim.metrics,
    estimatedLatestAnnVol: latestAllocations[sim.method].estimatedAnnVol,
    maxRiskContributionDeviation: latestAllocations[sim.method].maxRiskContributionDeviation,
  }));

  const frontierPoints = frontier.map((pt, idx) => ({
    point: idx + 1,
    annVol: round(pt.periodVol * Math.sqrt(ann), 6),
    annReturn: round(pt.periodReturn * ann, 6),
    sharpe: pt.periodVol > 1e-12 ? round(((pt.periodReturn - rfPerPeriod) / pt.periodVol) * Math.sqrt(ann), 6) : null,
  }));

  // Tidy risk contribution table for Graphic Walker bar chart.
  const riskContributionRows = [];
  for (const method of methods) {
    const alloc = latestAllocations[method];
    for (const asset of assets) {
      riskContributionRows.push({
        method,
        asset,
        weight: alloc.weights[asset],
        risk_contribution_pct: alloc.riskContributionPct[asset],
      });
    }
  }

  return {
    assets,
    config: { methods, lookbackWindow, rebalance, driftThreshold, minWeight, maxWeight, shrinkage: useShrinkage ? 'ledoit_wolf' : 'none', shrinkageIntensity, riskFreeRate, downsideQuantile, oneWayBps, annualizationFactor: ann },
    oosRollingEnforced: true,
    comparisonTable,
    latestAllocations,
    riskContributionRows,
    tailRisk: {
      downsideQuantile,
      downsideDaysCount: downsideMatrix.length,
      totalDaysCount: T,
      avgNormalCorrelation,
      avgDownsideCorrelation,
      tailCorrelationDelta,
      tailCorrelationSpike,
      normalCorrelation: { assets, matrix: normalCorrelation },
      downsideCorrelation: { assets, matrix: downsideCorrelation },
    },
    rebalanceComparison,
    frontierPoints,
    equitySeries,
    warnings,
  };
}
