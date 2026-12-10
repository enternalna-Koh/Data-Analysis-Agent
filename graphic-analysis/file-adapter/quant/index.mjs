import { AnalysisError, check } from '../../../analysis-contracts/index.mjs';
import { normalizeQuantDataset } from './normalizer.mjs';
import { runBacktest } from './backtest.mjs';
import { runFactorResearch } from './factor.mjs';
import { runPortfolioResearch } from './portfolio.mjs';

export const QUANT_DISCLAIMER = '声明：历史回测、因子 IC 与组合模拟均基于历史样本统计，不代表未来实盘收益；本工作台仅用于量化研究与风控审计，不构成投资建议，不执行自动交易。';

export function profileQuant(source, args = {}) {
  return normalizeQuantDataset(source, args, { sheet: args.sheet }).profile;
}

export function analyzeQuant(sources, args = {}) {
  const normalized = normalizeQuantDataset(sources.current, args, { sheet: args.sheet });
  check(!normalized.isWide || normalized.profile.matrixValueKind !== null,
    'QUANT_MATRIX_VALUE_KIND_REQUIRED', '当前文件为宽表，请确认 matrixValueKind 是 price（价格/净值）还是 return（收益率）。');
  const benchmarkNormalized = sources.benchmark
    ? normalizeQuantDataset(sources.benchmark, { matrixValueKind: args.benchmarkMatrixValueKind }, { sheet: args.benchmarkSheet }) : null;
  check(!benchmarkNormalized?.isWide || benchmarkNormalized.profile.matrixValueKind !== null,
    'QUANT_MATRIX_VALUE_KIND_REQUIRED', '基准文件为宽表，请确认 benchmarkMatrixValueKind 是 price（价格/净值）还是 return（收益率）。');
  const mode = args.mode;
  const warnings = [...normalized.profile.warnings];
  const executedModes = [];

  let backtest = null;
  let factor = null;
  let portfolio = null;

  if (mode === 'backtest') {
    backtest = runBacktest(normalized, args, benchmarkNormalized);
    executedModes.push('backtest');
    warnings.push(...backtest.warnings);
  } else if (mode === 'factor') {
    factor = runFactorResearch(normalized, args);
    executedModes.push('factor');
    warnings.push(...factor.warnings);
  } else if (mode === 'portfolio') {
    portfolio = runPortfolioResearch(normalized, args);
    executedModes.push('portfolio');
    warnings.push(...portfolio.warnings);
  } else if (mode === 'full') {
    // Run every applicable module supported by the uploaded dataset kind.
    if (!normalized.isWide && normalized.uniqueDates.length >= 30) {
      backtest = runBacktest(normalized, args, benchmarkNormalized);
      executedModes.push('backtest');
      warnings.push(...backtest.warnings);
    }
    if (!normalized.isWide && normalized.symbols.length >= (args.factor?.quantiles ?? 5) && (args.factor?.factorColumns?.length || normalized.schema.candidateFactorColumns.length >= 1)) {
      factor = runFactorResearch(normalized, args);
      executedModes.push('factor');
      warnings.push(...factor.warnings);
    }
    if (normalized.symbols.length >= 2 && normalized.uniqueDates.length >= (args.portfolio?.lookbackWindow ?? 60) + 20) {
      portfolio = runPortfolioResearch(normalized, args);
      executedModes.push('portfolio');
      warnings.push(...portfolio.warnings);
    }
    check(executedModes.length > 0, 'INSUFFICIENT_OBSERVATIONS', '当前数据未能满足任一量化模块的最低观测或字段要求，请检查 profile 诊断信息。');
  } else {
    throw new AnalysisError('INVALID_QUANT_PARAMS', `不支持的量化研究模式：${mode}`);
  }

  return {
    mode,
    executedModes,
    profile: normalized.profile,
    benchmarkProfile: benchmarkNormalized?.profile ?? null,
    backtest,
    factor,
    portfolio,
    warnings: [...new Set(warnings)],
    disclaimer: QUANT_DISCLAIMER,
  };
}
