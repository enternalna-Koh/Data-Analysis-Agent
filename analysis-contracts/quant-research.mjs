import { check } from './index.mjs';
import { validate } from './schema.mjs';

const shape = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required });
const text = (maxLength, description) => ({ type: 'string', minLength: 1, maxLength, description });
const number = (minimum, maximum, description) => ({ type: 'number', minimum, maximum, ...(description ? { description } : {}) });
const integer = (minimum, maximum, description) => ({ type: 'integer', minimum, maximum, ...(description ? { description } : {}) });

export const quantFileId = /^file_[a-f0-9]{32}$/;
export const quantModes = Object.freeze(['backtest', 'factor', 'portfolio', 'full']);
export const quantStrategies = Object.freeze(['signal_column', 'ma_cross', 'momentum', 'mean_reversion', 'vol_target']);
export const quantPortfolioMethods = Object.freeze(['equal_weight', 'min_variance', 'risk_parity', 'max_sharpe']);
export const quantFrequencies = Object.freeze(['auto', 'daily', 'weekly', 'monthly']);
export const quantRebalanceModes = Object.freeze(['monthly', 'quarterly', 'drift_threshold']);

const fileId = { ...text(37, '当前项目持久文件的 fileId；不接受路径或 URL。'), pattern: quantFileId.source };
const sheet = text(31, '原始工作表名称；多工作表 Excel 必须明确指定。');
const colName = description => text(128, description);
const matrixKind = description => ({ type: 'string', enum: ['price', 'return'], description });

const commonSource = {
  fileId,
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

export const quantProfileSchema = shape(commonSource, ['fileId']);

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
  riskFreeRate: number(-0.1, 0.3, '年化无风险利率，默认 0.02。'),
  runSensitivity: { type: 'boolean', description: '是否对模板策略执行参数邻域稳健性扫描，默认 true。' },
});

const factorSchema = shape({
  factorColumns: { type: 'array', minItems: 1, maxItems: 50, items: colName('待检验因子列名。'), description: '待检验的截面因子列名列表；省略时自动识别面板中除 OHLCV/元数据外的数值列。' },
  forwardHorizon: integer(1, 60, '前向持有期（默认 5 期，从 T+1 起算）。'),
  quantiles: { type: 'integer', enum: [3, 5, 10], description: '分层组数（3、5 或 10，默认 5）。' },
  standardize: { type: 'string', enum: ['rank', 'zscore'], description: '截面标准化方式（rank 或 zscore，默认 rank）。' },
  winsorizeMad: number(0, 20, '截面 MAD 去极值倍数（默认 5；传 0 关闭）。'),
  neutralizeBySector: { type: 'boolean', description: '是否按 sectorColumn 做截面组内去均值中性化，默认 false。' },
  rollingIcWindow: integer(5, 120, '滚动 IC 窗口长度（默认 20 期），用于 Alpha Decay 监测。'),
  combineMethod: { type: 'string', enum: ['equal', 'rolling_icir'], description: '多因子合成方式（equal 或严格历史窗口 rolling_icir，默认 rolling_icir）。' },
  commissionBps: number(0, 500, '多空组合单边手续费（bps，默认 10）。'),
  slippageBps: number(0, 500, '多空组合单边滑点（bps，默认 5）。'),
});

const portfolioSchema = shape({
  assetColumns: { type: 'array', minItems: 2, maxItems: 60, items: colName('资产收益率或价格列名（宽表模式）。') },
  methods: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'string', enum: [...quantPortfolioMethods] }, description: '对比的配置方案，默认四套全部运行。' },
  lookbackWindow: integer(15, 504, '样本外滚动协方差估计窗口（默认 60 期）。'),
  rebalance: { type: 'string', enum: [...quantRebalanceModes], description: '再平衡方式：monthly、quarterly 或 drift_threshold（默认 monthly）。' },
  driftThreshold: number(0.01, 0.50, 'drift_threshold 模式下的单资产偏离阈值（默认 0.05）。'),
  minWeight: number(0, 0.5, '单资产权重下限（默认 0）。'),
  maxWeight: number(0.05, 1, '单资产权重上限（默认 0.40）。'),
  shrinkage: { type: 'string', enum: ['ledoit_wolf', 'none'], description: '协方差收缩方式（默认 ledoit_wolf）。' },
  riskFreeRate: number(-0.1, 0.3, '年化无风险利率（默认 0.02）。'),
  downsideQuantile: number(0.05, 0.40, '下跌日条件相关性分位阈值（默认 0.20）。'),
  commissionBps: number(0, 500, '再平衡单边手续费（bps，默认 10）。'),
  slippageBps: number(0, 500, '再平衡单边滑点（bps，默认 5）。'),
});

export const quantResearchSchema = shape({
  ...commonSource,
  mode: { type: 'string', enum: [...quantModes], description: '研究模式：backtest（策略回测审计）、factor（截面多因子体检）、portfolio（多资产组合风控）或 full（按数据自动执行适用模块）。' },
  backtest: backtestSchema,
  factor: factorSchema,
  portfolio: portfolioSchema,
}, ['fileId', 'mode']);

export function validateQuantResearch(args, { profile = false } = {}) {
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
    }
    if (args?.portfolio !== undefined) {
      validate(portfolioSchema, args.portfolio, 'portfolio', 'INVALID_QUANT_PARAMS');
      const pf = args.portfolio;
      const minW = pf.minWeight ?? 0;
      const maxW = pf.maxWeight ?? 0.40;
      check(minW < maxW, 'INVALID_QUANT_PARAMS', 'minWeight 必须严格小于 maxWeight。');
      if (pf.methods) check(new Set(pf.methods).size === pf.methods.length, 'INVALID_QUANT_PARAMS', 'portfolio.methods 不能重复。');
      if (pf.assetColumns) check(new Set(pf.assetColumns).size === pf.assetColumns.length, 'INVALID_QUANT_PARAMS', 'assetColumns 不能重复。');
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
