export function buildRedTeamAuditRows(result) {
  const review = result?.redTeamReview ?? result?.criticReview ?? null;
  const precheck = result?.criticPrecheck ?? null;
  const registryUnavailable = result?.registryStatus === 'unavailable';
  const resolvedStatus = review?.reviewStatus ?? review?.verdict ?? (['approved', 'rejected', 'waived'].includes(review?.status) ? review.status : null);
  if (registryUnavailable && !['approved', 'rejected', 'waived'].includes(resolvedStatus)) {
    return [{
      experimentId: null,
      status: 'unregistered',
      reviewStatus: 'unregistered',
      verdict: null,
      triggeredRules: [],
      insufficientEvidenceRules: [],
      blockingRules: [],
      reviewNotes: result?.registryWarning || '实验注册表存储不可用，本次结果未登记、不可审查且禁止晋升模拟盘。',
      waiver: null,
      reviewedAt: null,
      trialsCount: null,
    }];
  }
  if (review && ['approved', 'rejected', 'waived'].includes(resolvedStatus)) {
    return [{
      experimentId: review.experimentId ?? result?.experimentId ?? null,
      status: resolvedStatus,
      reviewStatus: resolvedStatus,
      verdict: review.verdict ?? resolvedStatus,
      triggeredRules: review.triggeredRules ?? [],
      insufficientEvidenceRules: review.insufficientEvidenceRules ?? precheck?.insufficientEvidenceRules ?? [],
      blockingRules: review.blockingRules ?? precheck?.blockingRules ?? [],
      reviewNotes: review.reviewNotes ?? '',
      waiver: review.waiver ?? result?.waiver ?? null,
      reviewedAt: review.reviewedAt ?? null,
      trialsCount: result?.trialsCount ?? review.trialsCount ?? null,
    }];
  }
  return [{
    experimentId: result?.experimentId ?? review?.experimentId ?? null,
    status: 'pending_review',
    reviewStatus: 'pending',
    verdict: null,
    triggeredRules: precheck?.triggeredRules ?? review?.triggeredRules ?? [],
    insufficientEvidenceRules: precheck?.insufficientEvidenceRules ?? review?.insufficientEvidenceRules ?? [],
    blockingRules: precheck?.blockingRules ?? review?.blockingRules ?? [],
    reviewNotes: review?.reviewNotes || '尚未经 quant-critic 红队审查，禁止晋升模拟盘。',
    waiver: null,
    reviewedAt: null,
    trialsCount: result?.trialsCount ?? review?.trialsCount ?? null,
  }];
}

export function buildNotebookTables(result) {
  const tables = {};
  if (result.backtest) {
    const bt = result.backtest;
    tables.backtest_equity = bt.equitySeries;
    tables.backtest_tiers = [
      { tier: 'zero_friction', oneWayBps: 0, ...bt.frictionTiers.zero_friction },
      { tier: 'base_friction', oneWayBps: bt.frictionAssumptions.baseOneWayBps, ...bt.frictionTiers.base_friction },
      { tier: 'stress_2x_friction', oneWayBps: bt.frictionAssumptions.stressOneWayBps, ...bt.frictionTiers.stress_2x_friction },
    ];
  }
  if (result.factor) {
    const fAll = [...result.factor.factors, ...(result.factor.composite ? [result.factor.composite] : [])];
    tables.factor_summary = fAll.map(({ quantileSummary: _q, rollingSeries: _r, longShortDailyReturns: _ls, ...rest }) => rest);
    tables.factor_quantiles = fAll.flatMap(f => f.quantileSummary);
    tables.factor_rolling_ic = fAll.flatMap(f => f.rollingSeries);
  }
  if (result.portfolio) {
    tables.portfolio_comparison = result.portfolio.comparisonTable;
    tables.portfolio_risk_contrib = result.portfolio.riskContributionRows;
    tables.portfolio_equity = result.portfolio.equitySeries;
    tables.portfolio_frontier = result.portfolio.frontierPoints ?? [];
  }
  if (result.format === 2) {
    const cn = result.cnPortfolioBacktest;
    if (cn) {
      tables.backtest_equity = cn.navCurve.map(row => ({ ...row, base_equity: row.nav / cn.primaryCapital, period: 'full_sample' }));
      tables.backtest_tiers = cn.capacityTiers;
      tables.cn_trades = cn.trades;
      tables.cn_walk_forward = cn.walkForward?.folds ?? [];
      tables.style_attribution = cn.styleAttribution?.dailyAttribution ?? cn.styleAttribution?.daily ?? [];
      tables.style_attribution_summary = Object.entries(cn.styleAttribution ?? {})
        .filter(([key]) => !['daily', 'dailyAttribution'].includes(key))
        .map(([key, value]) => ({ key, value }));
      tables.capacity_stress = cn.capacityTiers;
    }
    const factors = [...(result.factor?.factors ?? []), ...(result.factor?.composite ? [result.factor.composite] : [])];
    tables.multiple_testing_dsr = factors.map(({ factor, tStatNeweyWest, fdrQValue, dsr, psr, trialsCount }) => ({ factor, tStatNeweyWest, fdrQValue, dsr, psr, trialsCount }));
    tables.factor_pit_audit = result.factor?.pitAuditTrail ?? [];
    tables.crisis_scenarios = result.portfolio?.stressScenarioRows ?? [];
    tables.block_bootstrap = Object.entries(result.portfolio?.bootstrap ?? {}).map(([method, value]) => ({ method, ...value }));
    tables.red_team_audit = buildRedTeamAuditRows(result);
  }
  return tables;
}

function compactCnPortfolioBacktest(cn) {
  if (!cn) return null;
  const {
    trades,
    navCurve,
    blockedBuyEvents,
    lockedSellEvents,
    styleAttribution,
    ...rest
  } = cn;
  const compactStyle = styleAttribution
    ? Object.fromEntries(Object.entries(styleAttribution).filter(([key]) => !['daily', 'dailyAttribution'].includes(key)))
    : null;
  return {
    ...rest,
    styleAttribution: compactStyle,
    tradeCount: Array.isArray(trades) ? trades.length : 0,
    navCurveLength: Array.isArray(navCurve) ? navCurve.length : 0,
    blockedBuyCount: Array.isArray(blockedBuyEvents) ? blockedBuyEvents.length : 0,
    lockedSellCount: Array.isArray(lockedSellEvents) ? lockedSellEvents.length : 0,
  };
}

export function buildCompactSummary(result) {
  const { samples: _s, ...profile } = result.profile;
  return {
    mode: result.mode,
    executedModes: result.executedModes ?? ['backtest', 'factor', 'portfolio', 'cnPortfolioBacktest'].filter(key => result[key]).map(key => key === 'cnPortfolioBacktest' ? 'cn_portfolio_backtest' : key),
    ...(result.format === 2 ? {
      format: 2,
      experimentId: result.experimentId ?? null,
      trialsCount: result.trialsCount ?? null,
      registryStatus: result.registryStatus ?? (result.experimentId ? 'registered' : 'unregistered'),
      ...(result.registryWarning ? { registryWarning: result.registryWarning } : {}),
      criticPrecheck: result.criticPrecheck ?? null,
      redTeamReview: buildRedTeamAuditRows(result)[0],
      cnPortfolioBacktest: compactCnPortfolioBacktest(result.cnPortfolioBacktest),
    } : {}),
    profile,
    benchmarkProfile: result.benchmarkProfile ? {
      source: result.benchmarkProfile.source,
      dateRange: result.benchmarkProfile.dateRange,
      matrixValueKind: result.benchmarkProfile.matrixValueKind,
    } : null,
    backtest: result.backtest ? {
      symbol: result.backtest.symbol,
      strategy: result.backtest.strategy,
      signalColumn: result.backtest.signalColumn,
      effectiveParams: result.backtest.effectiveParams,
      executionPriceMode: result.backtest.executionPriceMode,
      shiftEnforced: result.backtest.shiftEnforced,
      frictionAssumptions: result.backtest.frictionAssumptions,
      frictionTiers: result.backtest.frictionTiers,
      inSample: result.backtest.inSample,
      outOfSample: result.backtest.outOfSample,
      oosSharpeDecay: result.backtest.oosSharpeDecay,
      walkForwardWindows: result.backtest.walkForwardWindows,
      sensitivity: result.backtest.sensitivity,
      overfitRisk: result.backtest.overfitRisk,
    } : null,
    factor: result.factor ? {
      ...(result.format === 2 ? Object.fromEntries(Object.entries(result.factor).filter(([key]) => !['factors', 'composite'].includes(key))) : {}),
      config: result.factor.config,
      pointInTimeEnforced: result.factor.pointInTimeEnforced,
      factors: result.factor.factors.map(({ rollingSeries: _r, longShortDailyReturns: _ls, ...rest }) => rest),
      composite: result.factor.composite ? (({ rollingSeries: _r, longShortDailyReturns: _ls, ...rest }) => rest)(result.factor.composite) : null,
      correlationMatrix: result.factor.correlationMatrix,
      collinearityAlerts: result.factor.collinearityAlerts,
      latestWeights: result.factor.latestWeights,
    } : null,
    portfolio: result.portfolio ? {
      ...(result.format === 2 ? { bootstrap: result.portfolio.bootstrap, stressScenarioRows: result.portfolio.stressScenarioRows, effectiveExecutionTiming: result.portfolio.effectiveExecutionTiming ?? null } : {}),
      assets: result.portfolio.assets,
      config: result.portfolio.config,
      oosRollingEnforced: result.portfolio.oosRollingEnforced,
      comparisonTable: result.portfolio.comparisonTable,
      latestAllocations: result.portfolio.latestAllocations,
      tailRisk: result.portfolio.tailRisk,
      rebalanceComparison: result.portfolio.rebalanceComparison,
    } : null,
    warnings: result.warnings,
    disclaimer: result.disclaimer,
  };
}
