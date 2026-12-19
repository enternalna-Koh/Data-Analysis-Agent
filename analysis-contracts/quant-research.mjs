import { check } from './index.mjs';
import { validate } from './schema.mjs';
import {
  cnPortfolioBacktestSchema,
  dslExpressionItemSchema,
  quantBlViewSchema,
  quantCustomStressScenarioSchema,
  quantGroupConstraintSchema,
  quantUniverseSchema,
  quantV2ExecutionTimings,
  quantV2FactorCombineMethods,
  quantV2FactorRebalanceModes,
  quantV2NeutralizeFactors,
  quantV2OrthogonalizeModes,
  quantV2PortfolioMethods,
  quantV2RiskFreeModes,
  quantV2RiskFreeRateUnits,
  quantV2StressScenarios,
  quantVolTargetOverlaySchema,
  validateCnPortfolioBacktest,
  validateDslItems,
  validatePortfolioV2Extensions,
  validateUniverse,
} from './quant-v2.mjs';

const shape = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required });
const text = (maxLength, description) => ({ type: 'string', minLength: 1, maxLength, description });
const number = (minimum, maximum, description) => ({ type: 'number', minimum, maximum, ...(description ? { description } : {}) });
const integer = (minimum, maximum, description) => ({ type: 'integer', minimum, maximum, ...(description ? { description } : {}) });

export const quantFileId = /^file_[a-f0-9]{32}$/;
export const quantModes = Object.freeze(['backtest', 'factor', 'portfolio', 'cn_portfolio_backtest', 'full']);
export const quantStrategies = Object.freeze(['signal_column', 'ma_cross', 'momentum', 'mean_reversion', 'vol_target']);
export const quantPortfolioMethods = Object.freeze([...quantV2PortfolioMethods]);
export const quantFrequencies = Object.freeze(['auto', 'daily', 'weekly', 'monthly']);
export const quantRebalanceModes = Object.freeze(['monthly', 'quarterly', 'drift_threshold']);

const fileId = { ...text(37, '当前项目持久文件的 fileId；不接受路径或 URL。'), pattern: quantFileId.source };
const sheet = text(31, '原始工作表名称；多工作表 Excel 必须明确指定。');
const colName = description => text(128, description);
const matrixKind = description => ({ type: 'string', enum: ['price', 'return'], description });

const commonSource = {
  fileId,
  universe: quantUniverseSchema,
  sheet,
  matrixValueKind: matrixKind('宽表的已确认单位：price（价格/净值水平）或 return（单期简单收益率，如 0.01 表示 1%）。宽表分析和导出必填，不猜测。'),
  benchmarkFileId: fileId,
  benchmarkSheet: sheet,
  benchmarkMatrixValueKind: matrixKind('基准文件为宽表时必填：price（价格/净值水平）或 return（单期简单收益率）。'),
  frequency: { type: 'string', enum: [...quantFrequencies], description: '数据频率：auto（按日期间隔推断）、daily、weekly 或 monthly。' },
  annualizationFactor: number(1, 366, '年化系数（如股票日频 252、加密 365、周频 52、月频 12）；省略则按频率推断并回显。'),
  currency: text(3, '已确认的报价币种三字母代码（如 USD、CNY）；未知时不填。'),
  dateColumn: colName('显式指定日期列名。'),
  symbolColumn: colName('显式指定标的代码列名。'),
  priceColumn: colName('显式指定收盘价/复权价列名。'),
  openColumn: colName('显式指定与收盘价同复权口径的开盘价列名。'),
  returnColumn: colName('显式指定收益率列名。'),
  benchmarkColumn: colName('显式指定基准价格或基准收益率列名。'),
  sectorColumn: colName('显式指定行业/板块分组列名。'),
};

export const quantProfileSchema = shape(commonSource, []);

const backtestParamsSchema = shape({
  fastWindow: integer(2, 200, '快速均线窗口（ma_cross）。'),
  slowWindow: integer(3, 400, '慢速均线窗口（ma_cross），必须大于 fastWindow。'),
  lookbackWindow: integer(2, 252, '动量或均值回归回看窗口。'),
  entryZ: number(0.2, 5, '均值回归入场 Z-score 阈值。'),
  exitZ: number(0, 3, '均值回归离场 Z-score 阈值。'),
  targetVol: number(0.02, 2, '目标年化波动率（vol_target），如 0.15 表示 15%。'),
  maxLeverage: number(0.1, 2, '最大仓位上限（默认 1.0，不放大杠杆）。'),
  allowShort: { type: 'boolean', description: '是否允许做空；默认 false（仅多头与现金）。' },
});

const backtestSchema = shape({
  strategy: { type: 'string', enum: [...quantStrategies], description: '策略类型：signal_column 或内置模板 ma_cross/momentum/mean_reversion/vol_target。' },
  symbol: colName('多标的面板做单标的回测时指定目标标的；省略时回测单标的或按等权组合提示。'),
  signalColumn: colName('strategy=signal_column 时的目标仓位/信号列名（内核强制 shift(1) 避免未来函数）。'),
  params: backtestParamsSchema,
  commissionBps: number(0, 500, '单边手续费（bps，默认 10 = 0.10%）。'),
  slippageBps: number(0, 500, '单边滑点（bps，默认 5 = 0.05%）。'),
  stressMultiplier: number(1, 10, '极端摩擦压力倍数（默认 2 倍）。'),
  oosRatio: number(0.15, 0.50, '样本外（OOS）占比，默认 0.30。'),
  walkForwardSplits: integer(2, 8, '滚动前向验证（Walk-Forward）折数，默认 3。'),
  embargoPeriods: integer(0, 60, '真 Purged Walk-Forward 训练与测试窗之间的隔离期数（默认 0）。'),
  riskFreeRate: number(-0.1, 0.3, '年化无风险利率，默认 0.02。'),
  runSensitivity: { type: 'boolean', description: '是否对模板策略执行样本内参数邻域稳健性扫描，默认 true。' },
});

const factorSchema = shape({
  factorColumns: { type: 'array', minItems: 1, maxItems: 50, items: colName('待检验因子列名。'), description: '待检验的截面因子列名列表；省略时自动识别面板中除 OHLCV/元数据外的数值列。' },
  dslExpressions: { type: 'array', minItems: 1, maxItems: 30, items: dslExpressionItemSchema, description: '通过安全 AST 因子 DSL 动态计算的纯因果因子列表。' },
  forwardHorizon: integer(1, 60, '前向持有期（默认 5 期，从 T+1 起算）。'),
  quantiles: { type: 'integer', enum: [3, 5, 10], description: '分层组数（3、5 或 10，默认 5）。' },
  standardize: { type: 'string', enum: ['rank', 'zscore'], description: '截面标准化方式（rank 或 zscore，默认 rank）。' },
  winsorizeMad: number(0, 20, '截面 MAD 去极值倍数（默认 5；传 0 关闭）。'),
  neutralizeBySector: { type: 'boolean', description: '是否按 sectorColumn 做截面组内去均值中性化，默认 false。' },
  neutralizeFactors: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'string', enum: [...quantV2NeutralizeFactors] }, description: 'V2 多元横截面回归中性化维度（size/industry/beta/vol）。' },
  orthogonalize: { type: 'string', enum: [...quantV2OrthogonalizeModes], description: '多因子截面正交化方式：none 或 symmetric（Löwdin 对称正交化）。' },
  rebalanceMode: { type: 'string', enum: [...quantV2FactorRebalanceModes], description: '分层回测换仓模式：daily、periodic 或 overlapping（重叠子账本）。' },
  bufferPct: number(0, 0.5, '分层换手缓冲带比例（0 表示关闭）。'),
  rollingIcWindow: integer(5, 120, '滚动 IC 窗口长度（默认 20 期），用于 Alpha Decay 监测。'),
  combineMethod: { type: 'string', enum: [...quantV2FactorCombineMethods], description: '多因子合成方式（equal、rolling_icir、ridge 或 lightgbm）。' },
  embargoPeriods: integer(0, 60, 'ML 滚动合成训练窗与预测日之间的隔离期数（默认 0）。'),
  trialsCountOverride: integer(1, 100000, '用于 DSR 多重检验校正的累计试验次数覆盖值。'),
  commissionBps: number(0, 500, '多空组合单边手续费（bps，默认 10）。'),
  slippageBps: number(0, 500, '多空组合单边滑点（bps，默认 5）。'),
});

const portfolioSchema = shape({
  assetColumns: { type: 'array', minItems: 2, maxItems: 60, items: colName('资产收益率或价格列名（宽表模式）。') },
  methods: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string', enum: [...quantPortfolioMethods] }, description: '对比的配置方案，V1 默认 4 法，V2 扩展至 8 法（新增 hrp/black_litterman/min_cvar/mvo_turnover）。' },
  lookbackWindow: integer(15, 504, '样本外滚动协方差估计窗口（默认 60 期）。'),
  rebalance: { type: 'string', enum: [...quantRebalanceModes], description: '再平衡方式：monthly、quarterly 或 drift_threshold（默认 monthly）。' },
  driftThreshold: number(0.01, 0.50, 'drift_threshold 模式下的单资产偏离阈值（默认 0.05）。'),
  minWeight: number(0, 0.5, '单资产权重下限（默认 0）。'),
  maxWeight: number(0.05, 1, '单资产权重上限（默认 0.40）。'),
  groupConstraints: { type: 'array', minItems: 1, maxItems: 20, items: quantGroupConstraintSchema, description: '大类资产组权重上下界约束。' },
  views: { type: 'array', minItems: 1, maxItems: 20, items: quantBlViewSchema, description: 'Black-Litterman 主观观点列表（绝对或相对收益 + Idzorek 置信度）。' },
  turnoverPenalty: number(0, 1, 'mvo_turnover 换手惩罚系数 gamma（默认 0.005）。'),
  riskAversion: number(0.1, 20, 'MVO / Black-Litterman 风险厌恶系数 lambda（默认 2.5）。'),
  tau: number(0.001, 1, 'Black-Litterman 先验不确定性缩放参数 tau（默认 0.05）。'),
  cvarAlpha: number(0.8, 0.99, 'min_cvar 置信水平（默认 0.95）。'),
  shrinkage: { type: 'string', enum: ['ledoit_wolf', 'none'], description: '协方差收缩方式（默认 ledoit_wolf）。' },
  riskFreeRate: number(-0.1, 0.3, '固定年化无风险利率（默认 0.02）。'),
  riskFreeMode: { type: 'string', enum: [...quantV2RiskFreeModes], description: '无风险利率口径：fixed 或 time_varying_us_3m。' },
  riskFreeRateUnit: { type: 'string', enum: [...quantV2RiskFreeRateUnits], description: '宏观无风险利率序列单位：decimal（小数，如 0.052）或 percent（百分点数，如 5.2）；省略时按静态列名契约解析（DGS3MO/*_pct 为 percent，us_rf_3m 为 decimal），不跨时间推断。' },
  volTargetOverlay: quantVolTargetOverlaySchema,
  stressScenarios: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string', enum: [...quantV2StressScenarios] }, description: '内置历史危机压力测试切片。' },
  customStressScenarios: { type: 'array', minItems: 1, maxItems: 10, items: quantCustomStressScenarioSchema, description: '自定义危机压力测试区间。' },
  bootstrapSamples: integer(0, 5000, '确定性 Block Bootstrap 路径数（默认 1000；传 0 关闭）。'),
  executionTiming: { type: 'string', enum: [...quantV2ExecutionTimings], description: '调仓成交时序：next_open（T+1 开盘）或 close_to_close。' },
  downsideQuantile: number(0.05, 0.40, '下跌日条件相关性分位阈值（默认 0.20）。'),
  commissionBps: number(0, 500, '再平衡单边手续费（bps，默认 10）。'),
  slippageBps: number(0, 500, '再平衡单边滑点（bps，默认 5）。'),
});

export const quantResearchSchema = shape({
  ...commonSource,
  mode: { type: 'string', enum: [...quantModes], description: '研究模式：backtest、factor、portfolio、cn_portfolio_backtest（A 股组合回测）或 full。' },
  hypothesis: text(1000, '本次量化研究假设说明（自动记入实验记忆库）。'),
  backtest: backtestSchema,
  factor: factorSchema,
  portfolio: portfolioSchema,
  cnPortfolioBacktest: cnPortfolioBacktestSchema,
}, ['mode']);

export function validateQuantResearch(args, { profile = false } = {}) {
  const hasFileId = args?.fileId !== undefined;
  const hasUniverse = args?.universe !== undefined;
  check(!(hasFileId && hasUniverse), 'INVALID_QUANT_PARAMS', 'fileId 与 universe 不能同时传入，请二选一指定数据源。');
  check(hasFileId || hasUniverse, 'INVALID_QUANT_PARAMS', '必须提供 fileId 或 universe 作为数据源。');

  if (hasUniverse) {
    validateUniverse(args.universe, 'universe');
  }

  if (!profile) {
    if (args?.backtest !== undefined) {
      validate(backtestSchema, args.backtest, 'backtest', 'INVALID_QUANT_PARAMS');
      const bt = args.backtest;
      if (bt.strategy === 'signal_column') {
        check(typeof bt.signalColumn === 'string' && bt.signalColumn.trim().length > 0, 'INVALID_QUANT_PARAMS', 'strategy=signal_column 必须指定 signalColumn。');
      }
      const fast = bt.params?.fastWindow ?? 10;
      const slow = bt.params?.slowWindow ?? 30;
      if (bt.params?.fastWindow !== undefined || bt.params?.slowWindow !== undefined) {
        check(fast < slow, 'INVALID_QUANT_PARAMS', 'fastWindow 必须严格小于 slowWindow。');
      }
      if (bt.params?.entryZ !== undefined && bt.params?.exitZ !== undefined) {
        check(bt.params.exitZ < bt.params.entryZ, 'INVALID_QUANT_PARAMS', 'exitZ 必须严格小于 entryZ。');
      }
    }
    if (args?.factor !== undefined) {
      validate(factorSchema, args.factor, 'factor', 'INVALID_QUANT_PARAMS');
      const cols = args.factor.factorColumns;
      if (cols) check(new Set(cols).size === cols.length, 'INVALID_QUANT_PARAMS', 'factorColumns 不能包含重复列名。');
      if (args.factor.dslExpressions) validateDslItems(args.factor.dslExpressions, 'factor.dslExpressions');
      if (args.factor.neutralizeFactors) {
        check(new Set(args.factor.neutralizeFactors).size === args.factor.neutralizeFactors.length, 'INVALID_QUANT_PARAMS', 'factor.neutralizeFactors 不能重复。');
      }
    }
    if (args?.portfolio !== undefined) {
      validate(portfolioSchema, args.portfolio, 'portfolio', 'INVALID_QUANT_PARAMS');
      const pf = args.portfolio;
      const minW = pf.minWeight ?? 0;
      const maxW = pf.maxWeight ?? 0.40;
      check(minW < maxW, 'INVALID_QUANT_PARAMS', 'minWeight 必须严格小于 maxWeight。');
      if (pf.methods) check(new Set(pf.methods).size === pf.methods.length, 'INVALID_QUANT_PARAMS', 'portfolio.methods 不能重复。');
      if (pf.assetColumns) check(new Set(pf.assetColumns).size === pf.assetColumns.length, 'INVALID_QUANT_PARAMS', 'assetColumns 不能重复。');
      if (pf.stressScenarios) check(new Set(pf.stressScenarios).size === pf.stressScenarios.length, 'INVALID_QUANT_PARAMS', 'portfolio.stressScenarios 不能重复。');
      validatePortfolioV2Extensions(pf);
    }
    if (args?.mode === 'cn_portfolio_backtest' || args?.cnPortfolioBacktest !== undefined) {
      validateCnPortfolioBacktest(args.cnPortfolioBacktest ?? {});
    }
  }
  validate(profile ? quantProfileSchema : quantResearchSchema, args, 'quant', 'INVALID_QUANT_FILE');
  for (const key of ['fileId', 'benchmarkFileId']) {
    check(args[key] === undefined || quantFileId.test(args[key]), 'INVALID_QUANT_FILE', `${key} 必须是当前项目的持久 fileId。`);
  }
  check(!args.benchmarkSheet || args.benchmarkFileId, 'INVALID_QUANT_FILE', 'benchmarkSheet 必须与 benchmarkFileId 同用。');
  check(!args.benchmarkMatrixValueKind || args.benchmarkFileId, 'INVALID_QUANT_FILE', 'benchmarkMatrixValueKind 必须与 benchmarkFileId 同用。');
  check(!args.currency || /^[a-z]{3}$/i.test(args.currency), 'INVALID_QUANT_FILE', '币种须为三字母代码，不接受货币符号。');
  return args;
}
