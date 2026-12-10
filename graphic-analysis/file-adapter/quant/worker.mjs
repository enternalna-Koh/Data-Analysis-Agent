import { parentPort, workerData } from 'node:worker_threads';
import { AnalysisError } from '../../../analysis-contracts/index.mjs';
import { analyzeQuant, profileQuant } from './index.mjs';

const { method, sources, args } = workerData;

function buildNotebookTables(result) {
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
    tables.factor_summary = fAll.map(({ quantileSummary: _q, rollingSeries: _r, ...rest }) => rest);
    tables.factor_quantiles = fAll.flatMap(f => f.quantileSummary);
    tables.factor_rolling_ic = fAll.flatMap(f => f.rollingSeries);
  }
  if (result.portfolio) {
    tables.portfolio_comparison = result.portfolio.comparisonTable;
    tables.portfolio_risk_contrib = result.portfolio.riskContributionRows;
    tables.portfolio_equity = result.portfolio.equitySeries;
    tables.portfolio_frontier = result.portfolio.frontierPoints;
  }
  return tables;
}

function buildCompactSummary(result) {
  const { samples: _s, ...profile } = result.profile;
  return {
    mode: result.mode,
    executedModes: result.executedModes,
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
      config: result.factor.config,
      pointInTimeEnforced: result.factor.pointInTimeEnforced,
      factors: result.factor.factors.map(({ rollingSeries: _r, ...rest }) => rest),
      composite: result.factor.composite ? (({ rollingSeries: _r, ...rest }) => rest)(result.factor.composite) : null,
      correlationMatrix: result.factor.correlationMatrix,
      collinearityAlerts: result.factor.collinearityAlerts,
      latestWeights: result.factor.latestWeights,
    } : null,
    portfolio: result.portfolio ? {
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

try {
  if (method === 'quant.profile') {
    parentPort.postMessage({ ok: true, value: profileQuant(sources.current, args) });
  } else {
    const result = analyzeQuant(sources, args);
    const summary = buildCompactSummary(result);
    let bytes;
    if (method === 'quant.export') {
      const { exportQuantWorkbook } = await import('./workbook-export.mjs');
      bytes = await exportQuantWorkbook(result, args);
    } else {
      const tables = buildNotebookTables(result);
      bytes = Buffer.from(JSON.stringify({
        format: 1,
        ...summary,
        tables,
      }));
    }
    parentPort.postMessage({ ok: true, value: { summary, bytes } });
  }
} catch (error) {
  const safe = error instanceof AnalysisError
    ? { code: error.code, message: error.message, details: error.details, status: error.status }
    : { code: 'QUANT_PROCESSING_FAILED', message: '量化文件处理失败，未写入分析结果。', details: {}, status: 500 };
  parentPort.postMessage({ ok: false, error: safe });
}
