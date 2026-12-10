import { AnalysisError, check } from '../../../analysis-contracts/index.mjs';
import {
  averageRanks, computePerformanceMetrics, mean, olsSlope, pearson, round, spearman, std, tStatOneSample, winsorizeMad,
} from './math-utils.mjs';
import { isSuspectedLookaheadName } from './schema-detector.mjs';

/**
 * Cross-sectional Point-in-Time standardization for a single date t (NEVER uses data from any other date).
 */
function standardizeCrossSection(entries, { winsorizeMadMult, neutralizeBySector, standardize }) {
  // entries: [{ symbol, sector, raw }]
  const valid = entries.filter(e => Number.isFinite(e.raw));
  if (valid.length < 3) return new Map();

  let vals = winsorizeMad(valid.map(e => e.raw), winsorizeMadMult);

  if (neutralizeBySector) {
    const bySector = new Map();
    valid.forEach((e, i) => {
      const sec = e.sector ?? '__UNKNOWN__';
      if (!bySector.has(sec)) bySector.set(sec, []);
      bySector.get(sec).push(i);
    });
    const neutralized = vals.slice();
    for (const idxs of bySector.values()) {
      const m = mean(idxs.map(i => vals[i]));
      if (m !== null) for (const i of idxs) neutralized[i] = vals[i] - m;
    }
    vals = neutralized;
  }

  let standardized;
  if (standardize === 'zscore') {
    const m = mean(vals), s = std(vals, 1);
    standardized = s && s > 1e-12 ? vals.map(v => (v - m) / s) : vals.map(() => 0);
  } else {
    // Symmetric rank standardization in [-1, 1] (zero mean, outlier-robust).
    const ranks = averageRanks(vals);
    const n = ranks.length;
    const mid = (n + 1) / 2;
    const halfSpan = Math.max(1, (n - 1) / 2);
    standardized = ranks.map(r => (r - mid) / halfSpan);
  }

  const out = new Map();
  valid.forEach((e, i) => out.set(e.symbol, standardized[i]));
  return out;
}

function evaluateSingleFactor(name, stdByDate, dates, symbols, fwdRetByDate, nextBarRetByDate, {
  quantiles, rollingIcWindow, annualizationFactor, oneWayBps,
}) {
  const T = dates.length;
  const icDaily = [];
  const rankIcDaily = [];
  const icTimeline = [];

  for (let t = 0; t < T; t++) {
    const fMap = stdByDate[t];
    const rMap = fwdRetByDate[t];
    if (!fMap || !rMap) continue;
    const xs = [], ys = [];
    for (const sym of symbols) {
      const fv = fMap.get(sym), rv = rMap.get(sym);
      if (Number.isFinite(fv) && Number.isFinite(rv)) { xs.push(fv); ys.push(rv); }
    }
    if (xs.length < Math.max(4, quantiles)) continue;
    const ic = pearson(xs, ys);
    const ric = spearman(xs, ys);
    if (ic !== null && ric !== null) {
      icDaily.push(ic);
      rankIcDaily.push(ric);
      icTimeline.push({ date: dates[t], ic: round(ic, 6), rank_ic: round(ric, 6), cross_section_n: xs.length });
    }
  }

  const meanIc = mean(icDaily);
  const meanRankIc = mean(rankIcDaily);
  const stdRankIc = std(rankIcDaily, 1);
  const icir = meanRankIc !== null && stdRankIc !== null && stdRankIc > 1e-12 ? meanRankIc / stdRankIc : null;
  const icWinRate = rankIcDaily.length ? rankIcDaily.filter(v => v > 0).length / rankIcDaily.length : null;
  const tStat = tStatOneSample(rankIcDaily);
  const isSignificant = tStat !== null && Math.abs(tStat) >= 2.0;

  // Rolling IC & Alpha Decay detection (first half vs second half).
  const rollingSeries = [];
  for (let i = 0; i < icTimeline.length; i++) {
    const start = Math.max(0, i - rollingIcWindow + 1);
    const slice = rankIcDaily.slice(start, i + 1);
    const rollMean = i + 1 >= Math.min(rollingIcWindow, 5) ? mean(slice) : null;
    rollingSeries.push({
      date: icTimeline[i].date,
      factor: name,
      rank_ic: icTimeline[i].rank_ic,
      rolling_rank_ic: round(rollMean, 6),
    });
  }

  let firstHalfRankIc = null, secondHalfRankIc = null, alphaDecayWarning = false, rollingIcSlope = null;
  if (rankIcDaily.length >= 20) {
    const mid = Math.floor(rankIcDaily.length / 2);
    firstHalfRankIc = mean(rankIcDaily.slice(0, mid));
    secondHalfRankIc = mean(rankIcDaily.slice(mid));
    rollingIcSlope = olsSlope(rollingSeries.map(r => r.rolling_rank_ic).filter(Number.isFinite));
    if (firstHalfRankIc !== null && secondHalfRankIc !== null && Math.abs(firstHalfRankIc) >= 0.05) {
      const retention = secondHalfRankIc / firstHalfRankIc;
      const dropMag = Math.abs(firstHalfRankIc) - Math.sign(firstHalfRankIc) * secondHalfRankIc;
      if (retention < 0.45 && dropMag >= 0.05) alphaDecayWarning = true;
    }
  }

  // Strictly causal Quantile Backtest (buckets formed at close of t, realized on bar t+1).
  const qReturns = Array.from({ length: quantiles }, () => []);
  const missingReturnPeriods = new Array(quantiles).fill(0);
  const lsGross = [];
  const lsNet = [];
  const lsTurnovers = [];
  let longShortMissingReturnPeriods = 0;
  let prevWeights = new Map();
  const costRate = oneWayBps / 10000;

  for (let t = 0; t < T - 1; t++) {
    const fMap = stdByDate[t];
    const nextRet = nextBarRetByDate[t + 1];
    if (!fMap) continue;
    const ranked = [...fMap].filter(([, score]) => Number.isFinite(score));
    if (ranked.length < quantiles) continue;
    // Deterministic ascending sort (symbol tie-breaker).
    ranked.sort(([a, x], [b, y]) => x - y || (a < b ? -1 : 1));
    const bucketRets = new Array(quantiles).fill(0);
    const bucketCounts = new Array(quantiles).fill(0);
    const newWeights = new Map();
    const qTopSyms = [], qBotSyms = [];

    for (let i = 0; i < ranked.length; i++) {
      const q = Math.min(quantiles - 1, Math.floor((i * quantiles) / ranked.length));
      const [sym] = ranked[i];
      const rv = nextRet.get(sym);
      if (!Number.isFinite(rv)) bucketRets[q] = null;
      else if (bucketRets[q] !== null) bucketRets[q] += rv;
      bucketCounts[q]++;
      if (q === 0) qBotSyms.push(sym);
      if (q === quantiles - 1) qTopSyms.push(sym);
    }
    for (let q = 0; q < quantiles; q++) {
      if (bucketRets[q] === null) missingReturnPeriods[q]++;
      else {
        bucketRets[q] /= bucketCounts[q];
        qReturns[q].push(bucketRets[q]);
      }
    }
    for (const s of qTopSyms) newWeights.set(s, 0.5 / qTopSyms.length);
    for (const s of qBotSyms) newWeights.set(s, (newWeights.get(s) ?? 0) - 0.5 / qBotSyms.length);

    const allSyms = new Set([...prevWeights.keys(), ...newWeights.keys()]);
    let to = 0;
    for (const s of allSyms) to += Math.abs((newWeights.get(s) ?? 0) - (prevWeights.get(s) ?? 0));
    prevWeights = newWeights;
    lsTurnovers.push(to);
    const top = bucketRets[quantiles - 1], bottom = bucketRets[0];
    if (top === null || bottom === null) { longShortMissingReturnPeriods++; continue; }
    const gross = 0.5 * (top - bottom);
    const net = gross - to * costRate;
    lsGross.push(gross);
    lsNet.push(net);
  }

  const quantileSummary = qReturns.map((rets, idx) => {
    // A partial path is not a valid return history for compounding or annualizing.
    const perf = missingReturnPeriods[idx] ? null : computePerformanceMetrics(rets, { annualizationFactor, riskFreeRate: 0 });
    return {
      factor: name,
      quantile: idx + 1,
      label: `Q${idx + 1}`,
      periods: rets.length,
      missingReturnPeriods: missingReturnPeriods[idx],
      totalReturn: perf?.totalReturn ?? null,
      annReturn: perf?.cagr ?? null,
      annVol: perf?.annVol ?? null,
      sharpe: perf?.sharpe ?? null,
    };
  });

  const qIdx = quantileSummary.map(q => q.quantile);
  const qAnn = quantileSummary.map(q => q.annReturn);
  const monotonicitySpearman = missingReturnPeriods.some(n => n > 0) ? null : spearman(qIdx, qAnn);
  const lsPerf = longShortMissingReturnPeriods ? null : computePerformanceMetrics(lsNet, { annualizationFactor, riskFreeRate: 0 });
  const lsGrossPerf = longShortMissingReturnPeriods ? null : computePerformanceMetrics(lsGross, { annualizationFactor, riskFreeRate: 0 });

  return {
    factor: name,
    observations: icDaily.length,
    meanIc: round(meanIc, 6),
    meanRankIc: round(meanRankIc, 6),
    icir: round(icir, 6),
    icWinRate: round(icWinRate, 4),
    tStat: round(tStat, 4),
    isSignificant,
    firstHalfRankIc: round(firstHalfRankIc, 6),
    secondHalfRankIc: round(secondHalfRankIc, 6),
    rollingIcSlope: round(rollingIcSlope, 6),
    alphaDecayWarning,
    monotonicitySpearman: round(monotonicitySpearman, 4),
    longShortMissingReturnPeriods,
    longShortGrossTotalReturn: lsGrossPerf?.totalReturn ?? null,
    longShortNetTotalReturn: lsPerf?.totalReturn ?? null,
    longShortNetCagr: lsPerf?.cagr ?? null,
    longShortNetSharpe: lsPerf?.sharpe ?? null,
    longShortMaxDrawdown: lsPerf?.maxDrawdown ?? null,
    avgPeriodTurnover: round(mean(lsTurnovers), 4),
    quantileSummary,
    rollingSeries,
    _rankIcByDate: new Map(icTimeline.map(item => [item.date, item.rank_ic])),
  };
}

export function runFactorResearch(normalized, args = {}) {
  const cfg = args.factor ?? {};
  const warnings = [];
  check(!normalized.isWide && normalized.symbols.length >= 3, 'UNSUPPORTED_QUANT_SCHEMA', '截面多因子体检需要包含多个标的（至少 3 个）的面板数据。');

  const quantiles = cfg.quantiles ?? 5;
  check(normalized.symbols.length >= quantiles, 'INSUFFICIENT_OBSERVATIONS', `标的数量（${normalized.symbols.length}）小于分组数（${quantiles}）。`);

  const forwardHorizon = cfg.forwardHorizon ?? 5;
  const standardize = cfg.standardize ?? 'rank';
  const winsorizeMadMult = cfg.winsorizeMad ?? 5;
  const neutralizeBySector = Boolean(cfg.neutralizeBySector);
  const rollingIcWindow = cfg.rollingIcWindow ?? 20;
  const combineMethod = cfg.combineMethod ?? 'rolling_icir';
  const oneWayBps = (cfg.commissionBps ?? 10) + (cfg.slippageBps ?? 5);
  const ann = normalized.profile.frequency.annualizationFactor;

  if (neutralizeBySector) {
    check(Boolean(normalized.schema.mapped.sector), 'MISSING_REQUIRED_COLUMNS', '启用行业中性化需要数据包含 sector/行业列。');
  }

  let factorColumns = cfg.factorColumns ?? normalized.schema.candidateFactorColumns;
  check(factorColumns.length >= 1, 'MISSING_REQUIRED_COLUMNS', '面板中未检测到可用的数值因子列，请显式指定 factor.factorColumns。');

  for (const col of factorColumns) {
    check(normalized.profile.headers.includes(col), 'MISSING_REQUIRED_COLUMNS', `指定因子列 "${col}" 不存在。`, { headers: normalized.profile.headers });
    check(!isSuspectedLookaheadName(col), 'LOOKAHEAD_SUSPECTED', `因子列 "${col}" 名称命中未来函数高危规则（future/next/lead/target），已拒绝分析。`, { column: col });
  }

  const dates = normalized.uniqueDates;
  const symbols = normalized.symbols;
  const T = dates.length;
  check(T >= forwardHorizon + 15, 'INSUFFICIENT_OBSERVATIONS', `日期期数不足（当前 ${T} 期，至少需要 ${forwardHorizon + 15} 期）。`);

  // Index records by [dateIndex][symbol].
  const dateIdx = new Map(dates.map((d, i) => [d, i]));
  const grid = Array.from({ length: T }, () => new Map());
  for (const rec of normalized.records) {
    grid[dateIdx.get(rec.date)].set(rec.symbol, rec);
  }

  // Compute strictly causal next-bar return (for quantile backtest) & forwardHorizon return starting at t+1.
  const nextBarRetByDate = Array.from({ length: T }, () => new Map());
  const fwdRetByDate = Array.from({ length: T }, () => new Map());
  for (let t = 1; t < T; t++) {
    for (const sym of symbols) {
      const curr = grid[t].get(sym), prev = grid[t - 1].get(sym);
      if (!curr) continue;
      let r = null;
      if (Number.isFinite(curr.ret)) r = curr.ret;
      else if (prev && Number.isFinite(prev.close) && prev.close > 0 && Number.isFinite(curr.close)) r = curr.close / prev.close - 1;
      if (Number.isFinite(r)) nextBarRetByDate[t].set(sym, r);
    }
  }
  for (let t = 0; t + forwardHorizon < T; t++) {
    for (const sym of symbols) {
      const startBar = grid[t + 1].get(sym);
      const endBar = grid[t + forwardHorizon].get(sym);
      if (startBar && endBar && Number.isFinite(startBar.open) && startBar.open > 0 && Number.isFinite(endBar.close)) {
        fwdRetByDate[t].set(sym, endBar.close / startBar.open - 1);
      } else {
        // Fallback: compound strictly from bar t+1 through t+forwardHorizon (never includes bar t!).
        let eq = 1, valid = true;
        for (let k = 1; k <= forwardHorizon; k++) {
          const r = nextBarRetByDate[t + k].get(sym);
          if (!Number.isFinite(r)) { valid = false; break; }
          eq *= (1 + r);
        }
        if (valid) fwdRetByDate[t].set(sym, eq - 1);
      }
    }
  }

  // Strictly Point-in-Time per-date cross-sectional standardization for every factor.
  const stdByFactor = new Map();
  for (const col of factorColumns) {
    const perDate = new Array(T);
    for (let t = 0; t < T; t++) {
      const entries = [];
      for (const sym of symbols) {
        const rec = grid[t].get(sym);
        if (rec) entries.push({ symbol: sym, sector: rec.sector, raw: rec.extras?.[col] ?? null });
      }
      perDate[t] = standardizeCrossSection(entries, { winsorizeMadMult, neutralizeBySector, standardize });
    }
    stdByFactor.set(col, perDate);
  }

  // Evaluate each factor independently.
  const evaluated = factorColumns.map(col => evaluateSingleFactor(
    col, stdByFactor.get(col), dates, symbols, fwdRetByDate, nextBarRetByDate,
    { quantiles, rollingIcWindow, annualizationFactor: ann, oneWayBps },
  ));

  // Cross-sectional average factor correlation matrix & collinearity alerts.
  const corrMatrix = Array.from({ length: factorColumns.length }, () => new Array(factorColumns.length).fill(null));
  const collinearityAlerts = [];
  for (let i = 0; i < factorColumns.length; i++) {
    corrMatrix[i][i] = 1;
    for (let j = i + 1; j < factorColumns.length; j++) {
      const dailyCorrs = [];
      const mapI = stdByFactor.get(factorColumns[i]);
      const mapJ = stdByFactor.get(factorColumns[j]);
      for (let t = 0; t < T; t++) {
        const xs = [], ys = [];
        for (const sym of symbols) {
          const a = mapI[t].get(sym), b = mapJ[t].get(sym);
          if (Number.isFinite(a) && Number.isFinite(b)) { xs.push(a); ys.push(b); }
        }
        const c = pearson(xs, ys);
        if (c !== null) dailyCorrs.push(c);
      }
      const avgC = round(mean(dailyCorrs), 4);
      corrMatrix[i][j] = avgC;
      corrMatrix[j][i] = avgC;
      if (avgC !== null && Math.abs(avgC) >= 0.70) {
        collinearityAlerts.push({ factorA: factorColumns[i], factorB: factorColumns[j], avgCorrelation: avgC });
      }
    }
  }
  if (collinearityAlerts.length > 0) {
    warnings.push(`检测到 ${collinearityAlerts.length} 对高相关共线性因子（|corr| >= 0.70），合成前建议正交化或剔除冗余因子。`);
  }

  // Strict Point-in-Time multi-factor combination (NO future leakage!).
  // At date t, only ICs for factor dates u <= t - forwardHorizon have realized forward returns (u + forwardHorizon <= t).
  const compositeStdByDate = new Array(T);
  const weightTimeline = [];
  const compositeScoresPitSnapshot = [];

  for (let t = 0; t < T; t++) {
    const weights = new Array(factorColumns.length);
    if (combineMethod === 'equal' || factorColumns.length === 1) {
      weights.fill(1 / factorColumns.length);
    } else {
      const latestRealizedIdx = t - forwardHorizon;
      const rawWeights = new Array(factorColumns.length).fill(0);
      if (latestRealizedIdx >= 4) {
        const startIdx = Math.max(0, latestRealizedIdx - rollingIcWindow + 1);
        for (let fi = 0; fi < factorColumns.length; fi++) {
          const icMap = evaluated[fi]._rankIcByDate;
          const hist = [];
          for (let u = startIdx; u <= latestRealizedIdx; u++) {
            const val = icMap.get(dates[u]);
            if (Number.isFinite(val)) hist.push(val);
          }
          if (hist.length >= 5) {
            const m = mean(hist), s = std(hist, 1);
            // Positive-only or signed ICIR weight strictly from past realized window.
            rawWeights[fi] = s && s > 1e-12 ? (m / s) : 0;
          }
        }
      }
      const absSum = rawWeights.reduce((s, w) => s + Math.abs(w), 0);
      if (absSum > 1e-9) {
        for (let fi = 0; fi < factorColumns.length; fi++) weights[fi] = rawWeights[fi] / absSum;
      } else {
        weights.fill(1 / factorColumns.length);
      }
    }

    const weightObj = Object.fromEntries(factorColumns.map((c, fi) => [c, round(weights[fi], 6)]));
    weightTimeline.push({ date: dates[t], weights: weightObj });

    const scoreMap = new Map();
    for (const sym of symbols) {
      let sum = 0, wAbs = 0;
      for (let fi = 0; fi < factorColumns.length; fi++) {
        const v = stdByFactor.get(factorColumns[fi])[t].get(sym);
        if (Number.isFinite(v)) { sum += weights[fi] * v; wAbs += Math.abs(weights[fi]); }
      }
      if (wAbs > 1e-9) scoreMap.set(sym, sum / wAbs);
    }
    compositeStdByDate[t] = scoreMap;

    // Record compact deterministic Point-in-Time audit snapshot for verification.
    const firstSym = symbols[0];
    compositeScoresPitSnapshot.push({
      date: dates[t],
      weights: weightObj,
      sampleSymbol: firstSym,
      standardizedFirstFactor: round(stdByFactor.get(factorColumns[0])[t].get(firstSym) ?? null, 6),
      compositeScore: round(scoreMap.get(firstSym) ?? null, 6),
    });
  }

  let composite = null;
  if (factorColumns.length >= 2) {
    const evalComp = evaluateSingleFactor(
      `composite_${combineMethod}`, compositeStdByDate, dates, symbols, fwdRetByDate, nextBarRetByDate,
      { quantiles, rollingIcWindow, annualizationFactor: ann, oneWayBps },
    );
    const { _rankIcByDate: _c, ...cleanComp } = evalComp;
    composite = cleanComp;
  }

  const factorReports = evaluated.map(({ _rankIcByDate: _r, ...rest }) => rest);
  const incomplete = [...factorReports, composite]
    .filter(f => f?.quantileSummary.some(q => q.missingReturnPeriods > 0)).map(f => f.factor);
  if (incomplete.length) {
    warnings.push(`因子 ${incomplete.join('、')} 的持仓次期收益缺失；不重选标的、不填零，不报告受影响分组及涉及缺失腿的多空绩效。`);
  }
  const decayFactors = factorReports.filter(f => f.alphaDecayWarning).map(f => f.factor);
  if (decayFactors.length) warnings.push(`检测到 Alpha 衰减预警因子：${decayFactors.join('、')}（后半期 RankIC 较前半期显著下滑）。`);
  if (factorColumns.length >= 4) {
    warnings.push(`本次同时检验 ${factorColumns.length} 个因子，请注意多重检验（Multiple Testing）带来的偶然显著风险。`);
  }

  return {
    config: { factorColumns, forwardHorizon, quantiles, standardize, winsorizeMad: winsorizeMadMult, neutralizeBySector, rollingIcWindow, combineMethod, oneWayBps, annualizationFactor: ann },
    pointInTimeEnforced: true,
    factors: factorReports,
    composite,
    correlationMatrix: {
      factors: factorColumns,
      matrix: corrMatrix,
    },
    collinearityAlerts,
    latestWeights: weightTimeline[weightTimeline.length - 1] ?? null,
    weightTimeline,
    pitAuditTrail: compositeScoresPitSnapshot,
    warnings,
  };
}
