import test from 'node:test';
import assert from 'node:assert/strict';
import { toDshSchema } from '../analysis-contracts/schema.mjs';
import {
  quantModes,
  quantPortfolioMethods,
  quantProfileSchema,
  quantResearchSchema,
  validateQuantResearch,
} from '../analysis-contracts/quant-research.mjs';
import {
  QUANT_V2_ERROR_CODES,
  assertIsoCalendarDate,
  quantV2RiskFreeRateUnits,
  validateQuantDsl,
  validateQuantExperimentQuery,
  validateQuantPaperAction,
  validateQuantSyncUniverse,
} from '../analysis-contracts/quant-v2.mjs';

const fileIdA = `file_${'a'.repeat(32)}`;

test('V2 contracts preserve V1 compatibility and enforce fileId vs universe mutual exclusion', () => {
  assert.ok(quantModes.includes('cn_portfolio_backtest'));
  for (const method of ['hrp', 'black_litterman', 'min_cvar', 'mvo_turnover']) {
    assert.ok(quantPortfolioMethods.includes(method));
  }

  // Missing both fileId and universe -> INVALID_QUANT_PARAMS
  assert.throws(
    () => validateQuantResearch({ mode: 'factor' }),
    { code: 'INVALID_QUANT_PARAMS' },
  );

  // Providing both fileId and universe -> INVALID_QUANT_PARAMS
  assert.throws(
    () => validateQuantResearch({
      fileId: fileIdA,
      universe: { market: 'cn_a', pool: 'csi300', startDate: '2024-01-01', endDate: '2024-12-31' },
      mode: 'factor',
    }),
    { code: 'INVALID_QUANT_PARAMS' },
  );

  // Valid universe request passes
  const validated = validateQuantResearch({
    universe: { market: 'cn_a', pool: 'csi300', startDate: '2024-01-01', endDate: '2024-12-31' },
    mode: 'cn_portfolio_backtest',
    cnPortfolioBacktest: {
      topK: 30,
      rebalanceMode: 'overlapping',
      rebalanceDays: 5,
      bufferPct: 0.05,
      capitalTiers: [1e6, 1e7, 1e8],
      neutralizeFactors: ['size', 'industry'],
      orthogonalize: 'symmetric',
      combineMethod: 'ridge',
      dslExpressions: [{ name: 'mom_20', expression: 'cs_zscore(close / delay(close, 20) - 1)' }],
    },
  });
  assert.equal(validated.mode, 'cn_portfolio_backtest');

  // Invalid date order or custom universe without symbols fails
  assert.throws(
    () => validateQuantResearch({
      universe: { market: 'cn_a', pool: 'csi300', startDate: '2024-12-31', endDate: '2024-01-01' },
      mode: 'factor',
    }),
    { code: 'INVALID_QUANT_PARAMS' },
  );
  assert.throws(
    () => validateQuantResearch({
      universe: { market: 'us_etf', pool: 'custom', startDate: '2022-01-01', endDate: '2024-12-31' },
      mode: 'portfolio',
    }),
    { code: 'INVALID_QUANT_PARAMS' },
  );
});

test('V2 portfolio, factor, and auxiliary schemas validate constraints strictly', () => {
  // Valid 8-method portfolio with group constraints, BL view, vol-target overlay
  const pfReq = validateQuantResearch({
    fileId: fileIdA,
    mode: 'portfolio',
    portfolio: {
      methods: ['equal_weight', 'min_variance', 'risk_parity', 'max_sharpe', 'hrp', 'black_litterman', 'min_cvar', 'mvo_turnover'],
      groupConstraints: [
        { name: 'Equity', assets: ['SPY', 'QQQ'], minWeight: 0.3, maxWeight: 0.6 },
        { name: 'Bond', assets: ['TLT', 'IEF'], minWeight: 0.25, maxWeight: 0.55 },
        { name: 'Gold', assets: ['GLD'], minWeight: 0.05, maxWeight: 0.2 },
      ],
      views: [
        { type: 'relative', longAssets: ['GLD'], shortAssets: ['TLT'], expectedReturn: 0.05, confidence: 0.8 },
      ],
      riskFreeMode: 'time_varying_us_3m',
      executionTiming: 'next_open',
      volTargetOverlay: { enabled: true, targetVol: 0.1, ewmaLambda: 0.94, maxLeverage: 1.0, minLeverage: 0.0 },
      stressScenarios: ['2020_covid_crash', '2022_rate_hike_drawdown'],
      bootstrapSamples: 1000,
    },
  });
  assert.equal(pfReq.portfolio.methods.length, 8);

  // Sum of group minWeight > 1 -> QUANT_INFEASIBLE_CONSTRAINTS
  assert.throws(
    () => validateQuantResearch({
      fileId: fileIdA,
      mode: 'portfolio',
      portfolio: {
        groupConstraints: [
          { name: 'Equity', assets: ['SPY'], minWeight: 0.7, maxWeight: 0.9 },
          { name: 'Bond', assets: ['TLT'], minWeight: 0.5, maxWeight: 0.7 },
        ],
      },
    }),
    { code: QUANT_V2_ERROR_CODES.INFEASIBLE_CONSTRAINTS },
  );

  // Relative BL view without shortAssets fails; absolute view with shortAssets fails
  assert.throws(
    () => validateQuantResearch({
      fileId: fileIdA,
      mode: 'portfolio',
      portfolio: { views: [{ type: 'relative', longAssets: ['GLD'], expectedReturn: 0.05, confidence: 0.8 }] },
    }),
    { code: 'INVALID_QUANT_PARAMS' },
  );
  assert.throws(
    () => validateQuantResearch({
      fileId: fileIdA,
      mode: 'portfolio',
      portfolio: { views: [{ type: 'absolute', longAssets: ['GLD'], shortAssets: ['TLT'], expectedReturn: 0.05, confidence: 0.8 }] },
    }),
    { code: 'INVALID_QUANT_PARAMS' },
  );

  // Auxiliary V2 schemas
  assert.ok(validateQuantSyncUniverse({ market: 'cn_a', pool: 'csi300', startDate: '2024-01-01', endDate: '2024-06-30', includeFinancialPit: true }));
  assert.ok(validateQuantDsl({ expressions: [{ name: 'f1', expression: 'cs_rank(close / delay(close, 5))' }] }));
  assert.throws(() => validateQuantDsl({ expressions: [{ name: '1bad', expression: 'close' }] }), { code: 'INVALID_QUANT_PARAMS' });
  assert.ok(validateQuantExperimentQuery({ action: 'record_review', experimentId: 'exp_1', verdict: 'rejected', reviewNotes: 'PBO > 0.5' }));
  assert.throws(() => validateQuantExperimentQuery({ action: 'record_review', experimentId: 'exp_1' }), { code: 'INVALID_QUANT_PARAMS' });
  assert.ok(validateQuantPaperAction({ action: 'promote', experimentId: 'exp_1', initialCapital: 1e6 }));
  assert.throws(() => validateQuantPaperAction({ action: 'update' }), { code: 'INVALID_QUANT_PARAMS' });

  // DSH schema projection stays clean and preserves properties
  const dshProfile = toDshSchema(quantProfileSchema);
  const dshResearch = toDshSchema(quantResearchSchema);
  assert.ok(dshProfile.properties.fileId && dshProfile.properties.universe);
  assert.ok(dshResearch.properties.cnPortfolioBacktest && dshResearch.properties.portfolio.properties.groupConstraints);
  assert.deepEqual(dshResearch.properties.portfolio.properties.riskFreeRateUnit.enum, [...quantV2RiskFreeRateUnits]);
});

test('F-06A: strict real calendar date validation, riskFreeRateUnit enum, and job error codes stay aligned', () => {
  // Error code alignment with Python quant_engine/errors.py
  assert.equal(QUANT_V2_ERROR_CODES.JOB_QUEUE_FULL, 'QUANT_JOB_QUEUE_FULL');
  assert.equal(QUANT_V2_ERROR_CODES.JOB_TIMEOUT, 'QUANT_JOB_TIMEOUT');
  assert.equal(QUANT_V2_ERROR_CODES.JOB_MEMORY_EXCEEDED, 'QUANT_JOB_MEMORY_EXCEEDED');

  const invalidDates = ['2024-02-30', '2023-02-29', '2024-04-31', '2024-13-01', '2024-00-10'];

  // Direct helper checks
  for (const bad of invalidDates) {
    assert.throws(() => assertIsoCalendarDate(bad, 'testDate'), { code: 'INVALID_QUANT_PARAMS' });
  }
  assert.equal(assertIsoCalendarDate('2024-02-29', 'leapDay'), '2024-02-29');

  // 1. universe.startDate & universe.endDate reject non-existent calendar dates
  assert.throws(
    () => validateQuantResearch({
      universe: { market: 'cn_a', pool: 'csi300', startDate: '2024-02-30', endDate: '2024-12-31' },
      mode: 'factor',
    }),
    { code: 'INVALID_QUANT_PARAMS' },
  );
  assert.throws(
    () => validateQuantResearch({
      universe: { market: 'cn_a', pool: 'csi300', startDate: '2023-01-01', endDate: '2023-02-29' },
      mode: 'factor',
    }),
    { code: 'INVALID_QUANT_PARAMS' },
  );
  for (const bad of ['2024-04-31', '2024-13-01', '2024-00-10']) {
    assert.throws(
      () => validateQuantResearch({
        universe: { market: 'cn_a', pool: 'csi300', startDate: bad, endDate: '2025-01-01' },
        mode: 'factor',
      }),
      { code: 'INVALID_QUANT_PARAMS' },
    );
  }
  // Leap year 2024-02-29 passes cleanly in universe (both startDate and endDate)
  assert.ok(
    validateQuantResearch({
      universe: { market: 'cn_a', pool: 'csi300', startDate: '2024-02-29', endDate: '2024-12-31' },
      mode: 'factor',
    }),
  );
  assert.ok(
    validateQuantResearch({
      universe: { market: 'cn_a', pool: 'csi300', startDate: '2024-01-01', endDate: '2024-02-29' },
      mode: 'factor',
    }),
  );

  // 2. portfolio.customStressScenarios rejects invalid calendar dates and accepts leap day
  for (const bad of invalidDates) {
    assert.throws(
      () => validateQuantResearch({
        fileId: fileIdA,
        mode: 'portfolio',
        portfolio: {
          customStressScenarios: [{ name: 'bad_stress', startDate: bad, endDate: '2025-01-01' }],
        },
      }),
      { code: 'INVALID_QUANT_PARAMS' },
    );
  }
  assert.ok(
    validateQuantResearch({
      fileId: fileIdA,
      mode: 'portfolio',
      portfolio: {
        customStressScenarios: [{ name: 'leap_stress', startDate: '2024-02-29', endDate: '2024-03-31' }],
      },
    }),
  );

  // 3. syncUniverse rejects invalid calendar dates and accepts leap day
  for (const bad of invalidDates) {
    assert.throws(
      () => validateQuantSyncUniverse({ market: 'cn_a', pool: 'csi300', startDate: bad, endDate: '2025-01-01' }),
      { code: 'INVALID_QUANT_PARAMS' },
    );
  }
  assert.ok(
    validateQuantSyncUniverse({ market: 'cn_a', pool: 'csi300', startDate: '2024-02-29', endDate: '2024-06-30' }),
  );

  // 4. paper.asOfDate rejects invalid calendar dates and accepts leap day
  for (const bad of invalidDates) {
    assert.throws(
      () => validateQuantPaperAction({ action: 'update', portfolioId: 'pf_1', asOfDate: bad }),
      { code: 'INVALID_QUANT_PARAMS' },
    );
  }
  assert.ok(
    validateQuantPaperAction({ action: 'update', portfolioId: 'pf_1', asOfDate: '2024-02-29' }),
  );

  // 5. portfolio.riskFreeRateUnit accepts 'decimal'/'percent' and rejects invalid values
  for (const unit of ['decimal', 'percent']) {
    const res = validateQuantResearch({
      fileId: fileIdA,
      mode: 'portfolio',
      portfolio: { riskFreeMode: 'time_varying_us_3m', riskFreeRateUnit: unit },
    });
    assert.equal(res.portfolio.riskFreeRateUnit, unit);
  }
  for (const badUnit of ['pct', 'bps', 'percentage', '']) {
    assert.throws(
      () => validateQuantResearch({
        fileId: fileIdA,
        mode: 'portfolio',
        portfolio: { riskFreeMode: 'time_varying_us_3m', riskFreeRateUnit: badUnit },
      }),
      { code: 'INVALID_QUANT_PARAMS' },
    );
  }
});
