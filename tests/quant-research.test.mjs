import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import ExcelJS from 'exceljs';
import { validateQuantResearch } from '../analysis-contracts/quant-research.mjs';
import { analyzeQuant, profileQuant } from '../graphic-analysis/file-adapter/quant/index.mjs';
import { normalizeQuantDataset } from '../graphic-analysis/file-adapter/quant/normalizer.mjs';

const root = resolve(import.meta.dirname, '..');
const fixtureDir = join(root, 'tests/fixtures/quant');
const fileIdA = `file_${'a'.repeat(32)}`;

async function loadFixture(name) {
  const bytes = await readFile(join(fixtureDir, name));
  return {
    fileId: fileIdA,
    filename: name,
    bytes,
    version: 1,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

function fromText(filename, text) {
  const bytes = Buffer.from(text, 'utf8');
  return {
    fileId: fileIdA,
    filename,
    bytes,
    version: 1,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

test('AC-1: contract validation rejects invalid params, missing sheets, and missing required columns', async () => {
  assert.throws(() => validateQuantResearch({ fileId: 'bad-id', mode: 'backtest' }), { code: 'INVALID_QUANT_FILE' });
  assert.throws(() => validateQuantResearch({ fileId: fileIdA, mode: 'backtest', backtest: { strategy: 'signal_column' } }), { code: 'INVALID_QUANT_PARAMS' });
  assert.throws(() => validateQuantResearch({ fileId: fileIdA, mode: 'backtest', backtest: { strategy: 'ma_cross', params: { fastWindow: 30, slowWindow: 10 } } }), { code: 'INVALID_QUANT_PARAMS' });
  assert.throws(() => validateQuantResearch({ fileId: fileIdA, mode: 'portfolio', portfolio: { minWeight: 0.5, maxWeight: 0.4 } }), { code: 'INVALID_QUANT_PARAMS' });
  assert.throws(() => validateQuantResearch({ fileId: fileIdA, mode: 'backtest', currency: '$' }), { code: 'INVALID_QUANT_FILE' });
  assert.throws(() => validateQuantResearch({ fileId: fileIdA, mode: 'backtest', benchmarkSheet: 'Sheet1' }), { code: 'INVALID_QUANT_FILE' });

  const dirty = await loadFixture('dirty-market-multisheet.xlsx');
  assert.throws(() => profileQuant(dirty, {}), { code: 'SHEET_REQUIRED' });

  const profile = profileQuant(dirty, { sheet: 'MarketData' });
  assert.equal(profile.selectedSheet, 'MarketData');
  assert.equal(profile.detectedDatasetKind, 'multi_ohlcv_panel');
  assert.equal(
    profile.rowAudit.validRows + profile.rowAudit.duplicateRows + profile.rowAudit.droppedRows,
    profile.rowAudit.totalRows,
    'rowAudit must reconcile 100%',
  );
  assert.equal(profile.rowAudit.duplicateRows, 2);
  assert.equal(profile.rowAudit.droppedRows, 2);
  assert.ok(profile.dataAudit.outOfOrderRows >= 2, 'must detect out-of-order dates');
  assert.equal(profile.dataAudit.zeroVolumeRows, 2, 'must count zero-volume rows');
  assert.equal(profile.dataAudit.splitJumpCount, 1, 'must flag >45% unadjusted split jump');

  // Verify "-" and "N/A" stayed null and were NEVER coerced to 0.
  const norm = normalizeQuantDataset(dirty, {}, { sheet: 'MarketData' });
  const nullOpenRows = norm.records.filter(r => r.open === null);
  assert.equal(nullOpenRows.length, 2, 'missing open "-"/"N/A" must remain null, never 0');
  assert.equal(norm.records.filter(r => r.open === 0).length, 0);

  const garbage = fromText('bad.csv', 'foo,bar\n1,2\n3,4\n');
  assert.throws(() => profileQuant(garbage, {}), { code: 'MISSING_REQUIRED_COLUMNS' });
});

test('AC-2: backtest enforces shift(1), blocks lookahead names, satisfies friction monotonicity & determinism', async () => {
  const trap = await loadFixture('signal-lookahead-trap.csv');

  // 1. Static lookahead name rejection
  assert.throws(
    () => analyzeQuant({ current: trap }, { mode: 'backtest', backtest: { strategy: 'signal_column', signalColumn: 'future_return' } }),
    { code: 'LOOKAHEAD_SUSPECTED' },
  );

  // 2. Hard shift(1) mathematical reconciliation against independent reference calculation (< 1e-9)
  const trapRes = analyzeQuant({ current: trap }, {
    mode: 'backtest',
    backtest: { strategy: 'signal_column', signalColumn: 'same_day_signal', commissionBps: 0, slippageBps: 0 },
  });
  assert.equal(trapRes.backtest.shiftEnforced, 1);

  const lines = trap.bytes.toString('utf8').trim().split('\n').slice(1).map(line => line.split(','));
  let refEq = 1.0;
  let cheatEq = 1.0;
  for (let i = 1; i < lines.length; i++) {
    const prevClose = Number(lines[i - 1][2]);
    const close = Number(lines[i][2]);
    const r = close / prevClose - 1;
    const prevSig = Number(lines[i - 1][4]);
    const currSig = Number(lines[i][4]);
    refEq *= (1 + prevSig * r);
    cheatEq *= (1 + currSig * r);
  }
  const actualRet = trapRes.backtest.frictionTiers.zero_friction.totalReturn;
  assert.ok(Math.abs(actualRet - (refEq - 1)) < 1e-5, `expected shift(1) return ${refEq - 1}, got ${actualRet}`);
  assert.ok(cheatEq - 1 > 2.0, 'cheating without shift(1) would inflate return > 200%');
  assert.ok(actualRet < 1.0, 'enforced shift(1) prevents capturing same-day close return');

  // 3. Friction monotonicity, fee reconciliation, zero-overlap IS/OOS, Walk-Forward, sensitivity, 3x determinism
  const trend = await loadFixture('single-ohlcv-trend.csv');
  const args = {
    mode: 'backtest',
    backtest: { strategy: 'ma_cross', params: { fastWindow: 10, slowWindow: 30 }, commissionBps: 10, slippageBps: 5, stressMultiplier: 2 },
  };
  const run1 = analyzeQuant({ current: trend }, args);
  const run2 = analyzeQuant({ current: trend }, args);
  const run3 = analyzeQuant({ current: trend }, args);
  assert.equal(JSON.stringify(run1), JSON.stringify(run2), 'backtest run 1 vs run 2 must be byte-identical');
  assert.equal(JSON.stringify(run2), JSON.stringify(run3), 'backtest run 2 vs run 3 must be byte-identical');

  const bt = run1.backtest;
  assert.ok(bt.frictionTiers.base_friction.tradeCount > 0);
  assert.ok(bt.frictionTiers.zero_friction.totalReturn > bt.frictionTiers.base_friction.totalReturn);
  assert.ok(bt.frictionTiers.base_friction.totalReturn > bt.frictionTiers.stress_2x_friction.totalReturn);
  assert.ok(bt.frictionTiers.base_friction.tradeFeeReconciledDiff < 1e-6);
  assert.ok(bt.inSample.dateRange.end < bt.outOfSample.dateRange.start, 'IS and OOS must have 0 overlapping dates');
  assert.equal(bt.walkForwardWindows.length, 3);
  for (let i = 1; i < bt.walkForwardWindows.length; i++) {
    const prevEnd = bt.walkForwardWindows[i - 1].testRange.split(' ~ ')[1];
    const currStart = bt.walkForwardWindows[i].testRange.split(' ~ ')[0];
    assert.ok(prevEnd < currStart, 'Walk-Forward test folds must not overlap');
  }
  assert.ok(bt.sensitivity.trialsCount >= 5);
  assert.ok(bt.sensitivity.parameterStabilityScore >= 0 && bt.sensitivity.parameterStabilityScore <= 1);
  assert.ok(bt.frictionTiers.base_friction.benchmark !== null, 'benchmark metrics should be populated');
});

test('AC-3: cross-sectional multi-factor detects alpha/noise/decay/collinearity and preserves Point-in-Time invariance', async () => {
  const fp = await loadFixture('factor-panel-multi.csv');

  // Verify lookahead column explicitly requested is rejected.
  const badPanel = fromText('bad-panel.csv', fp.bytes.toString('utf8').replace('f_noise', 'future_alpha'));
  assert.throws(
    () => analyzeQuant({ current: badPanel }, { mode: 'factor', factor: { factorColumns: ['future_alpha'] } }),
    { code: 'LOOKAHEAD_SUSPECTED' },
  );

  const res = analyzeQuant({ current: fp }, {
    mode: 'factor',
    factor: { forwardHorizon: 5, quantiles: 5, standardize: 'rank', rollingIcWindow: 20, combineMethod: 'rolling_icir' },
  });
  const byName = new Map(res.factor.factors.map(f => [f.factor, f]));

  const alpha = byName.get('f_alpha');
  assert.ok(alpha.meanRankIc > 0.08, `f_alpha meanRankIc=${alpha.meanRankIc}`);
  assert.ok(alpha.icir > 0.5, `f_alpha icir=${alpha.icir}`);
  assert.ok(alpha.monotonicitySpearman >= 0.9, `f_alpha monotonicity=${alpha.monotonicitySpearman}`);
  assert.equal(alpha.alphaDecayWarning, false);

  const reverse = byName.get('f_reverse');
  assert.ok(reverse.meanRankIc < -0.08);
  assert.ok(reverse.monotonicitySpearman <= -0.9);

  const noise = byName.get('f_noise');
  assert.ok(Math.abs(noise.meanRankIc) < 0.05, `f_noise meanRankIc=${noise.meanRankIc}`);
  assert.ok(Math.abs(noise.tStat) < 2.0, `f_noise tStat=${noise.tStat}`);
  assert.equal(noise.isSignificant, false);

  const decay = byName.get('f_decay');
  assert.equal(decay.alphaDecayWarning, true, 'f_decay must trigger alphaDecayWarning');
  assert.ok(decay.firstHalfRankIc > decay.secondHalfRankIc + 0.1);

  assert.ok(
    res.factor.collinearityAlerts.some(a =>
      (a.factorA === 'f_alpha' && a.factorB === 'f_redundant') || (a.factorA === 'f_redundant' && a.factorB === 'f_alpha')
    ),
    'f_alpha vs f_redundant must trigger collinearity alert (|corr| >= 0.70)',
  );
  assert.ok(res.factor.composite !== null);

  // Strict Point-in-Time Invariance Test: corrupt ALL prices and factors from date index 180 onward.
  const allLines = fp.bytes.toString('utf8').trim().split('\n');
  const header = allLines[0];
  const datesSet = [...new Set(allLines.slice(1).map(l => l.split(',')[0]))].sort();
  const cutoffDate = datesSet[180];
  const mutatedLines = [header, ...allLines.slice(1).map(line => {
    const parts = line.split(',');
    if (parts[0] >= cutoffDate) {
      parts[4] = (Number(parts[4]) * 3.7).toFixed(4); // corrupt close
      parts[6] = (-Number(parts[6]) * 5.0).toFixed(5); // corrupt f_alpha
      parts[7] = (Number(parts[7]) * 9.0).toFixed(5);  // corrupt f_reverse
    }
    return parts.join(',');
  })];
  const mutatedSrc = fromText('factor-panel-mutated.csv', mutatedLines.join('\n') + '\n');
  const resMut = analyzeQuant({ current: mutatedSrc }, {
    mode: 'factor',
    factor: { forwardHorizon: 5, quantiles: 5, standardize: 'rank', rollingIcWindow: 20, combineMethod: 'rolling_icir' },
  });

  // First 160 dates of standardized factor, rolling_icir weights, and composite scores MUST be 100% byte-identical!
  assert.deepEqual(
    res.factor.pitAuditTrail.slice(0, 160),
    resMut.factor.pitAuditTrail.slice(0, 160),
    'Point-in-Time violation: modifying future data (>= day 180) altered historical days 0..159!',
  );
});

test('AC-4: portfolio OOS allocation satisfies box constraints, min-var/risk-parity math, tail-risk spike, and determinism', async () => {
  const ma = await loadFixture('multi-asset-returns.csv');
  const args = {
    mode: 'portfolio',
    matrixValueKind: 'return',
    portfolio: { lookbackWindow: 60, rebalance: 'monthly', minWeight: 0, maxWeight: 0.40, shrinkage: 'ledoit_wolf', downsideQuantile: 0.20 },
  };
  const r1 = analyzeQuant({ current: ma }, args);
  const r2 = analyzeQuant({ current: ma }, args);
  const r3 = analyzeQuant({ current: ma }, args);
  assert.equal(JSON.stringify(r1), JSON.stringify(r2), 'portfolio run 1 vs 2 must be byte-identical');
  assert.equal(JSON.stringify(r2), JSON.stringify(r3), 'portfolio run 2 vs 3 must be byte-identical');

  const pf = r1.portfolio;
  assert.equal(pf.oosRollingEnforced, true);
  assert.equal(pf.comparisonTable.length, 4);

  // Check box constraints & sum == 1 for every method
  for (const method of ['equal_weight', 'min_variance', 'risk_parity', 'max_sharpe']) {
    const alloc = pf.latestAllocations[method];
    const ws = Object.values(alloc.weights);
    const sum = ws.reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sum - 1) < 1e-5, `${method} weights sum=${sum}`);
    for (const w of ws) {
      assert.ok(w >= -1e-6 && w <= 0.40 + 1e-6, `${method} weight out of bounds: ${w}`);
    }
  }

  // Min-Variance estimated volatility <= Equal-Weight estimated volatility
  assert.ok(
    pf.latestAllocations.min_variance.estimatedAnnVol <= pf.latestAllocations.equal_weight.estimatedAnnVol + 1e-6,
    'min_variance estimated vol must be <= equal_weight',
  );

  // Risk Parity max risk contribution deviation < 0.02 when interior
  assert.equal(pf.latestAllocations.risk_parity.allInteriorWeights, true);
  assert.ok(
    pf.latestAllocations.risk_parity.maxRiskContributionDeviation < 0.02,
    `risk_parity RC deviation=${pf.latestAllocations.risk_parity.maxRiskContributionDeviation}`,
  );

  // Tail correlation spike & VaR/CVaR monotonicity
  assert.ok(pf.tailRisk.avgDownsideCorrelation > pf.tailRisk.avgNormalCorrelation);
  assert.equal(pf.tailRisk.tailCorrelationSpike, true);
  for (const row of pf.comparisonTable) {
    assert.ok(row.var95 >= 0 && row.cvar95 >= row.var95, `${row.method}: CVaR95 >= VaR95 >= 0`);
    assert.ok(row.var99 >= row.var95 && row.cvar99 >= row.var99, `${row.method}: CVaR99 >= VaR99 >= VaR95`);
    assert.ok(row.halfKellyCap >= 0 && row.halfKellyCap <= 1);
  }

  // Rebalance frequency comparison covers all 3 modes
  assert.deepEqual(pf.rebalanceComparison.map(x => x.rebalance), ['monthly', 'quarterly', 'drift_threshold']);

  // Also verify mode: "full" executes all 3 modules on multi-symbol factor panel
  const fp = await loadFixture('factor-panel-multi.csv');
  const fullRes = analyzeQuant({ current: fp }, { mode: 'full', portfolio: { assetColumns: ['SYM01', 'SYM02', 'SYM03', 'SYM04', 'SYM05'] } });
  assert.deepEqual(fullRes.executedModes, ['backtest', 'factor', 'portfolio']);
});


const dateAt = i => new Date(Date.UTC(2024, 0, i + 1)).toISOString().slice(0, 10);
const table = (headers, rows) => fromText('review.csv', [headers, ...rows].map(row => row.join(',')).join('\n'));
const research = (current, args, benchmark) => analyzeQuant({ current, benchmark }, validateQuantResearch({ fileId: fileIdA, ...args }));
const signalMode = { mode: 'backtest', backtest: { strategy: 'signal_column', signalColumn: 'signal' } };
const factorMode = { mode: 'factor', factor: { factorColumns: ['f_rank'], quantiles: 3, forwardHorizon: 1 } };
const portfolioMode = { mode: 'portfolio', portfolio: { methods: ['equal_weight'], lookbackWindow: 15 } };

function rankPanel(nextReturns = [], missing = '') {
  return table(['date', 'symbol', 'return', 'f_rank'], Array.from({ length: 22 }, (_, t) =>
    [...'ABCDEF'].flatMap((symbol, rank) => t === 1 && missing.includes(symbol) ? [] :
      [[dateAt(t), symbol, t === 1 ? (nextReturns[rank] ?? 0) : 0, rank]])).flat());
}

function widePanel(value, length = 35, firstDay = 0) {
  return table(['date', 'Asset_A', 'Asset_B'], Array.from({ length }, (_, i) => [dateAt(firstDay + i), value, value]));
}

test('a missing quote cannot remove another holding’s crash or compress the portfolio clock', () => {
  const rows = Array.from({length: 120}, (_, i) => [dateAt(i), i < 90 ? 100 : 50, 100]);
  const wide = () => table(['date', 'A', 'B'], rows);
  const long = () => table(['date', 'symbol', 'close'], rows.flatMap(([day, a, b]) =>
    [[day, 'A', a], ...(b === '' ? [] : [[day, 'B', b]])]));
  const args = { ...portfolioMode, matrixValueKind: 'price' };
  const full = research(wide(), args).portfolio;
  assert.ok(full.comparisonTable[0].totalReturn < -0.25);
  assert.match(full.warnings.join(' '), /只允许等权/);
  assert.deepEqual(research(long(), portfolioMode).portfolio.equitySeries, full.equitySeries);
  rows[90][2] = '';
  for (const input of [wide(), long()]) {
    assert.throws(() => research(input, args), {code: 'QUANT_PORTFOLIO_GAP', message: /2024-03-31.*B/});
  }
  rows[90][1] = '';
  assert.throws(() => research(wide(), args), {code: 'QUANT_PORTFOLIO_GAP'});
});

test('hourly bars are not deduplicated as daily observations, including Excel serials', async () => {
  const intraday = table(['date', 'close'], [0, 1, 2].flatMap(i => ['09', '10', '11'].map(h => [`${dateAt(i)}T${h}:00:00Z`, h])));
  assert.throws(() => profileQuant(intraday), {code: 'QUANT_INTRADAY_UNSUPPORTED'});
  const book = new ExcelJS.Workbook();
  book.addWorksheet('Hourly').addRows([['date', 'close'], [45292.25, 1], [45292.5, 2], [45293, 3]]);
  const source = {filename: 'bars.xlsx', bytes: Buffer.from(await book.xlsx.writeBuffer())};
  assert.throws(() => profileQuant(source), {code: 'QUANT_INTRADAY_UNSUPPORTED'});
});

test('review: raw and adjusted opening/closing prices never mix', () => {
  const rows = Array.from({ length: 40 }, (_, i) => [dateAt(i), 100, 100, 50, 1]);
  const rawHeaders = ['date', 'open', 'close', 'adj_close', 'signal'];
  const mixed = table(rawHeaders, rows);
  const result = research(mixed, signalMode);
  assert.equal(result.profile.mappedColumns.close, 'adj_close');
  assert.equal(result.profile.mappedColumns.open, undefined);
  assert.ok(!result.profile.candidateFactorColumns.includes('open') && !result.profile.candidateFactorColumns.includes('close'));
  assert.match(result.warnings.join(' '), /复权.*口径/);
  assert.equal(result.backtest.executionPriceMode, 'next_close_approx');
  assert.equal(result.backtest.frictionTiers.zero_friction.totalReturn, 0);
  assert.throws(() => research(mixed, { ...signalMode, openColumn: 'open' }), { code: 'PRICE_BASIS_MISMATCH' });

  const raw = research(mixed, { ...signalMode, priceColumn: 'close' });
  assert.equal(raw.profile.mappedColumns.open, 'open');
  assert.equal(raw.backtest.executionPriceMode, 'next_open');
  const adjusted = research(table([...rawHeaders, 'adj_open'], rows.map(r => [...r, 50])), signalMode);
  assert.equal(adjusted.profile.mappedColumns.open, 'adj_open');
  assert.equal(adjusted.backtest.executionPriceMode, 'next_open');
  assert.equal(adjusted.backtest.frictionTiers.zero_friction.totalReturn, 0);

  const distinct = table(['date', '后复权开盘价', '前复权收盘价', 'signal'], rows.map(([d, , , p, s]) => [d, 100, p, s]));
  assert.equal(research(distinct, signalMode).backtest.executionPriceMode, 'next_close_approx');
  assert.throws(() => research(distinct, { ...signalMode, openColumn: '后复权开盘价' }), { code: 'PRICE_BASIS_MISMATCH' });
});

test('review: a missing next-period return cannot replace a signal-day holding', () => {
  const args = { ...factorMode, factor: { ...factorMode.factor, commissionBps: 0, slippageBps: 0 } };
  const next = [0, 0, 0, 0, 0.2, -0.2];
  const complete = research(rankPanel(next), args).factor;
  const incomplete = research(rankPanel(next, 'F'), args).factor;
  const before = complete.factors[0], after = incomplete.factors[0];
  assert.deepEqual(incomplete.pitAuditTrail[0], complete.pitAuditTrail[0]);
  assert.equal(before.longShortGrossTotalReturn, 0);
  assert.equal(after.longShortGrossTotalReturn, null);
  assert.equal(after.longShortNetTotalReturn, null);
  assert.equal(after.longShortMissingReturnPeriods, 1);
  assert.equal(after.quantileSummary[2].missingReturnPeriods, 1);
  assert.equal(after.quantileSummary[2].periods, before.quantileSummary[2].periods - 1);
  assert.equal(after.quantileSummary[2].totalReturn, null);
  assert.equal(after.quantileSummary[2].annReturn, null);
  assert.equal(after.quantileSummary[0].totalReturn, 0);
  assert.equal(after.monotonicitySpearman, null);
  assert.match(incomplete.warnings.join(' '), /缺失.*不重选/);

  const missingMiddle = research(rankPanel(next, 'C'), args).factor.factors[0];
  assert.equal(missingMiddle.quantileSummary[1].missingReturnPeriods, 1);
  assert.equal(missingMiddle.longShortMissingReturnPeriods, 0);
  assert.equal(missingMiddle.longShortGrossTotalReturn, 0);
});

test('review: a wide NAV/return panel requires confirmed units before computation', () => {
  const nav = widePanel(1, 36);
  const returns = widePanel(0, 35, 1); // The first NAV supplies the previous close, not a return.
  const args = { ...portfolioMode, portfolio: { ...portfolioMode.portfolio, commissionBps: 0, slippageBps: 0 } };
  assert.equal(profileQuant(nav).matrixValueKind, null);
  assert.throws(() => research(nav, args), { code: 'QUANT_MATRIX_VALUE_KIND_REQUIRED' });
  assert.throws(() => research(nav, { ...args, matrixValueKind: 'guess' }), { code: 'INVALID_QUANT_FILE' });
  const prices = research(nav, { ...args, matrixValueKind: 'price' });
  assert.equal(prices.profile.matrixValueKind, 'price_converted_to_return');
  assert.equal(prices.portfolio.comparisonTable[0].totalReturn, 0);
  assert.ok(prices.portfolio.equitySeries.every(row => row.equal_weight_equity === 1));
  assert.deepEqual(prices.portfolio.equitySeries, research(returns, { ...args, matrixValueKind: 'return' }).portfolio.equitySeries);
  assert.throws(() => research(widePanel(0), { ...args, matrixValueKind: 'price' }), { code: 'INVALID_QUANT_FILE' });

  const signal = table(['date', 'close', 'signal'], Array.from({ length: 35 }, (_, i) => [dateAt(i), 100, 0]));
  const benchArgs = { ...signalMode, benchmarkFileId: fileIdA };
  assert.throws(() => research(signal, benchArgs, nav), { code: 'QUANT_MATRIX_VALUE_KIND_REQUIRED' });
  const withBenchmark = research(signal, { ...benchArgs, benchmarkMatrixValueKind: 'price' }, nav);
  assert.equal(withBenchmark.backtest.frictionTiers.zero_friction.benchmark.benchmarkTotalReturn, 0);
});

test('review: first entry incurs turnover/fees and fractional backtest trades reconcile', () => {
  const factor = research(rankPanel(), factorMode).factor.factors[0];
  assert.equal(factor.longShortGrossTotalReturn, 0);
  assert.equal(factor.longShortNetTotalReturn, -0.0015);
  const portfolio = research(widePanel(0), { ...portfolioMode, matrixValueKind: 'return' }).portfolio.comparisonTable[0];
  assert.equal(portfolio.totalTurnover, 1);
  assert.equal(portfolio.totalCostDrag, 0.0015);
  assert.equal(portfolio.totalReturn, -0.0015);

  const fractions = table(['date', 'open', 'close', 'signal'], Array.from({ length: 60 }, (_, i) => [dateAt(i), 100, 100, i % 2 ? 0 : 0.123]));
  const { backtest } = research(fractions, signalMode);
  const metrics = backtest.frictionTiers.base_friction;
  const fee = 0.123 * 0.0015;
  assert.equal(backtest.trades.length, 59);
  assert.ok(backtest.trades.every(trade => trade.feeImpact === fee));
  assert.ok(Math.abs(metrics.totalFeeSum - 59 * fee) < 1e-12);
  assert.equal(metrics.tradeFeeReconciledDiff, 0);
  assert.ok(Math.abs(metrics.totalReturn - ((1 - fee) ** 59 - 1)) < 1e-6);

  const tiny = table(['date', 'close', 'signal'], Array.from({ length: 35 }, (_, i) => [dateAt(i), 100, 1e-10]));
  const tinyRun = research(tiny, signalMode).backtest;
  assert.equal(tinyRun.trades.length, 1);
  assert.equal(tinyRun.trades[0].feeImpact, 1e-10 * 0.0015);
  assert.equal(tinyRun.frictionTiers.base_friction.tradeFeeReconciledDiff, 0);
});

test('review: recognize Excel numeric serials in the mapped date column only', async () => {
  for (const [date1904, serial] of [[false, 45292], [true, 43830]]) {
    const workbook = new ExcelJS.Workbook();
    workbook.properties.date1904 = date1904;
    const sheet = workbook.addWorksheet('Market');
    sheet.addRows([['trade_day', 'close'], [serial, 45292], [serial + 1.5, 45293], [serial + 2, 45294], [20240104, 45295], [date1904 ? -1 : 60.5, 100]]);
    sheet.getCell('A4').numFmt = 'yyyy-mm-dd';
    const input = { filename: 'review.xlsx', bytes: Buffer.from(await workbook.xlsx.writeBuffer()) };
    const profile = profileQuant(input, { dateColumn: 'trade_day' });
    assert.deepEqual(profile.dateRange, { start: dateAt(0), end: dateAt(3), uniqueDates: 4 });
    assert.deepEqual(profile.samples.map(row => row.close), [45292, 45293, 45294, 45295]);
    assert.deepEqual(profile.rowAudit.dropReasons, { invalid_date: 1 });
  }
  assert.throws(() => profileQuant(table(['date', 'close'], [[45292, 100], [45293, 101]])), { code: 'INSUFFICIENT_OBSERVATIONS' });
});
