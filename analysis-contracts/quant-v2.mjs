import { check } from './index.mjs';
import { validate } from './schema.mjs';

const shape = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required });
const text = (maxLength, description) => ({ type: 'string', minLength: 1, maxLength, description });
const number = (minimum, maximum, description) => ({ type: 'number', minimum, maximum, ...(description ? { description } : {}) });
const integer = (minimum, maximum, description) => ({ type: 'integer', minimum, maximum, ...(description ? { description } : {}) });

export const QUANT_V2_ERROR_CODES = Object.freeze({
  DSL_FORBIDDEN: 'QUANT_DSL_FORBIDDEN',
  DSL_LOOKAHEAD: 'QUANT_DSL_LOOKAHEAD',
  LAKE_UNAVAILABLE: 'QUANT_LAKE_UNAVAILABLE',
  UNIVERSE_EMPTY: 'QUANT_UNIVERSE_EMPTY',
  PIT_VIOLATION: 'QUANT_PIT_VIOLATION',
  ENGINE_UNAVAILABLE: 'QUANT_ENGINE_UNAVAILABLE',
  JOB_NOT_FOUND: 'QUANT_JOB_NOT_FOUND',
  JOB_QUEUE_FULL: 'QUANT_JOB_QUEUE_FULL',
  JOB_TIMEOUT: 'QUANT_JOB_TIMEOUT',
  JOB_MEMORY_EXCEEDED: 'QUANT_JOB_MEMORY_EXCEEDED',
  CRITIC_REJECTED: 'QUANT_CRITIC_REJECTED',
  INFEASIBLE_CONSTRAINTS: 'QUANT_INFEASIBLE_CONSTRAINTS',
});

export const quantMarkets = Object.freeze(['cn_a', 'us_etf', 'global_etf']);
export const quantUniversePools = Object.freeze(['csi300', 'csi500', 'csi1000', 'cn_all', 'us_core_etf', 'custom']);
export const quantV2NeutralizeFactors = Object.freeze(['size', 'industry', 'beta', 'vol']);
export const quantV2OrthogonalizeModes = Object.freeze(['none', 'symmetric']);
export const quantV2FactorRebalanceModes = Object.freeze(['daily', 'periodic', 'overlapping']);
export const quantV2FactorCombineMethods = Object.freeze(['equal', 'rolling_icir', 'ridge', 'lightgbm']);
export const quantV2PortfolioMethods = Object.freeze([
  'equal_weight',
  'min_variance',
  'risk_parity',
  'max_sharpe',
  'hrp',
  'black_litterman',
  'min_cvar',
  'mvo_turnover',
]);
export const quantV2RiskFreeModes = Object.freeze(['fixed', 'time_varying_us_3m']);
export const quantV2RiskFreeRateUnits = Object.freeze(['decimal', 'percent']);
export const quantV2ExecutionTimings = Object.freeze(['next_open', 'close_to_close']);
export const quantV2StressScenarios = Object.freeze([
  '2020_covid_crash',
  '2022_rate_hike_drawdown',
  '2023_regional_bank',
]);

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const colName = description => text(128, description);
const dateStr = description => text(10, `${description}（YYYY-MM-DD）`);
const dslName = text(64, '自定义因子名称，仅允许字母、数字与下划线。');

export const dslExpressionItemSchema = shape({
  name: dslName,
  expression: text(512, '纯因果因子 DSL 表达式（词法与 AST 严格禁止未来位移与任意代码执行）。'),
}, ['name', 'expression']);

export const quantUniverseSchema = shape({
  market: { type: 'string', enum: [...quantMarkets], description: '目标市场：cn_a（A股）、us_etf（美股ETF）或 global_etf（全球ETF）。' },
  pool: { type: 'string', enum: [...quantUniversePools], description: '历史成分股/标的池标识；指定 custom 时必须提供 symbols。' },
  symbols: { type: 'array', minItems: 1, maxItems: 6000, items: text(32, '标的代码'), description: '自定义标的代码列表。' },
  startDate: dateStr('起始交易日（含）'),
  endDate: dateStr('结束交易日（含）'),
  excludeSt: { type: 'boolean', description: 'A 股是否排除 ST/*ST 标的（默认 true）。' },
  excludeSuspended: { type: 'boolean', description: 'A 股是否排除停牌标的（默认 true）。' },
  minListDays: integer(0, 1000, 'A 股最小上市交易天数（次新过滤，默认 60）。'),
}, ['market', 'startDate', 'endDate']);

export const quantGroupConstraintSchema = shape({
  name: text(64, '大类资产组名称（如 Equity、Bond、Gold）。'),
  assets: { type: 'array', minItems: 1, maxItems: 60, items: colName('属于该大类组的资产代码或列名。') },
  minWeight: number(0, 1, '该大类资产组总权重下限。'),
  maxWeight: number(0, 1, '该大类资产组总权重上限。'),
}, ['name', 'assets', 'minWeight', 'maxWeight']);

export const quantBlViewSchema = shape({
  type: { type: 'string', enum: ['absolute', 'relative'], description: '观点类型：absolute（绝对收益）或 relative（相对跑赢）。' },
  longAssets: { type: 'array', minItems: 1, maxItems: 20, items: colName('看多资产列表。') },
  shortAssets: { type: 'array', minItems: 1, maxItems: 20, items: colName('相对观点中的看空资产列表。') },
  expectedReturn: number(-1, 2, '年化预期收益或年化相对超额收益（如 0.05 表示 +5%）。'),
  confidence: number(0.01, 0.99, 'Idzorek 观点置信度（0.01 ~ 0.99）。'),
}, ['type', 'longAssets', 'expectedReturn', 'confidence']);

export const quantVolTargetOverlaySchema = shape({
  enabled: { type: 'boolean', description: '是否启用 EWMA 波动率目标仓位叠层。' },
  targetVol: number(0.02, 1.0, '目标年化波动率（如 0.10 表示 10%）。'),
  ewmaLambda: number(0.7, 0.99, 'EWMA 衰减系数（默认 0.94）。'),
  maxLeverage: number(0.1, 2.0, '风险资产最大仓位上限（默认 1.0）。'),
  minLeverage: number(0, 1.0, '风险资产最小仓位下限（默认 0.0）。'),
});

export const quantCustomStressScenarioSchema = shape({
  name: text(64, '自定义压力情景名称。'),
  startDate: dateStr('情景开始日期'),
  endDate: dateStr('情景结束日期'),
}, ['name', 'startDate', 'endDate']);

export const cnPortfolioBacktestSchema = shape({
  factorColumns: { type: 'array', minItems: 1, maxItems: 50, items: colName('参与打分或合成的因子列名。') },
  dslExpressions: { type: 'array', minItems: 1, maxItems: 30, items: dslExpressionItemSchema, description: '通过安全因子 DSL 动态计算的因子列表。' },
  scoreColumn: colName('直接指定单一综合打分列名（可选）。'),
  topK: integer(1, 500, '每期等权或加权持有的目标股票数（默认 30）。'),
  weighting: { type: 'string', enum: ['equal', 'score_weighted'], description: 'Top-K 内加权方式：equal（等权，默认）或 score_weighted。' },
  rebalanceMode: { type: 'string', enum: ['periodic', 'overlapping'], description: '调仓模式：periodic（定期）或 overlapping（重叠子账本）。' },
  rebalanceDays: integer(1, 60, '调仓间隔交易日数（默认 5）。'),
  bufferPct: number(0, 0.5, '换手缓冲带比例（如 0.05 表示未跌出前 topK*(1+bufferPct) 不换出）。'),
  excludeSt: { type: 'boolean', description: '是否禁止买入 ST/*ST（默认 true）。' },
  excludeSuspended: { type: 'boolean', description: '是否禁止买入停牌股（默认 true）。' },
  minListDays: integer(0, 1000, '次新股最小上市天数（默认 60）。'),
  stampDutyBps: number(0, 100, 'A 股卖出单边印花税（bps，默认 5 = 0.05%）。'),
  commissionBps: number(0, 100, '双边单向佣金（bps，默认 2.5）。'),
  slippageBps: number(0, 200, '固定滑点基数（bps，默认 5）。'),
  impactCoeff: number(0, 5, '平方根市场冲击系数 k（默认 0.15）。'),
  impactCap: number(0.001, 0.2, '单笔冲击滑点上限（默认 0.05 = 5%）。'),
  maxParticipationRate: number(0.01, 1.0, '单票日成交额最大参与率（默认 0.10 = 10%）。'),
  capitalTiers: { type: 'array', minItems: 1, maxItems: 5, items: number(10000, 1e11, '资金容量测试档位（人民币元）'), description: '默认 [1e6, 1e7, 1e8]。' },
  combineMethod: { type: 'string', enum: [...quantV2FactorCombineMethods], description: '多因子合成方式（默认 rolling_icir）。' },
  neutralizeFactors: { type: 'array', minItems: 1, maxItems: 4, items: { type: 'string', enum: [...quantV2NeutralizeFactors] } },
  orthogonalize: { type: 'string', enum: [...quantV2OrthogonalizeModes] },
  forwardHorizon: integer(1, 60, '训练标签与 IC 前向持有期（默认 5）。'),
  walkForwardSplits: integer(2, 8, '真 Purged Walk-Forward 折数（默认 3）。'),
  embargoPeriods: integer(0, 60, '训练窗与测试窗之间的 Purge/Embargo 隔离期数（默认 5）。'),
  oosRatio: number(0.15, 0.5, 'IS/OOS 样本外占比（默认 0.30）。'),
  riskFreeRate: number(-0.1, 0.3, '年化无风险利率（默认 0.02）。'),
  runSensitivity: { type: 'boolean', description: '是否在 IS 内执行参数稳健性扫描（默认 true，严格不碰 OOS）。' },
});

export const quantSyncUniverseSchema = shape({
  market: { type: 'string', enum: [...quantMarkets], description: '待增量同步的市场。' },
  pool: { type: 'string', enum: [...quantUniversePools], description: '目标成分池。' },
  symbols: { type: 'array', minItems: 1, maxItems: 6000, items: text(32, '标的代码') },
  startDate: dateStr('同步起始日期'),
  endDate: dateStr('同步结束日期'),
  includeFinancialPit: { type: 'boolean', description: 'A 股是否同步 PIT 财报（按 ann_date 对齐）。' },
  includeMacroPit: { type: 'boolean', description: '是否同步 FRED 宏观时变利率与波动率。' },
}, ['market', 'startDate', 'endDate']);

export const quantLakeStatusSchema = shape({
  market: { type: 'string', enum: [...quantMarkets], description: '可选：按目标市场过滤数据湖状态。' },
});

export const quantJobStatusSchema = shape({
  jobId: text(128, '异步量化计算任务 ID（qjob_...）。'),
}, ['jobId']);

export const quantDslValidateSchema = shape({
  expressions: { type: 'array', minItems: 1, maxItems: 30, items: dslExpressionItemSchema },
  availableColumns: { type: 'array', minItems: 1, maxItems: 200, items: colName('当前面板可用列名列表。') },
}, ['expressions']);

export const quantWaiverSchema = shape({
  waivedRules: { type: 'array', minItems: 1, maxItems: 20, items: text(128, '被豁免的阻断规则标识') },
  riskJustification: { type: 'string', minLength: 20, maxLength: 2000, description: '实质性风险豁免理由（不少于 20 个有效字符）。' },
  acceptedBy: { type: 'string', minLength: 2, maxLength: 128, description: '风险接受人或审批主体。' },
  basis: { type: 'string', minLength: 8, maxLength: 1000, description: '风险接受依据、前提或止损停机条件（不少于 8 个有效字符）。' },
  expiresAt: dateStr('风险豁免到期日'),
  ruleExplanations: { type: 'object', description: '按规则标识逐项解释每条被豁免规则（每项不少于 12 个有效字符）。' },
}, ['waivedRules', 'riskJustification', 'acceptedBy', 'basis', 'expiresAt', 'ruleExplanations']);

export const quantExperimentQuerySchema = shape({
  action: { type: 'string', enum: ['list', 'get', 'check_duplicate', 'record_review'], description: '实验注册表操作类型。' },
  projectId: text(64, '项目 ID'),
  market: { type: 'string', enum: [...quantMarkets] },
  experimentId: text(64, '实验 ID'),
  limit: integer(1, 200, '返回条数上限'),
  verdict: { type: 'string', enum: ['approved', 'rejected', 'waived'], description: '红队审查结论（仅 record_review）。' },
  reviewNotes: text(4000, '红队审查逐项核查结论与触发红线。'),
  triggeredRules: { type: 'array', maxItems: 20, items: text(128, '触发红线标识') },
  waiver: quantWaiverSchema,
  dailyReturns: { type: 'array', minItems: 10, maxItems: 5000, items: number(-1, 5) },
  drawdownTolerance: number(-0.99, -0.01, '危机/尾部最大回撤容忍线（默认 -0.25）。'),
}, ['action']);

export const quantPaperActionSchema = shape({
  action: { type: 'string', enum: ['promote', 'update', 'status', 'signals', 'pause'], description: '盘后模拟盘操作（严禁实盘下单）。' },
  projectId: text(64, '项目 ID'),
  portfolioId: text(64, '模拟盘组合 ID'),
  experimentId: text(64, '已通过 quant-critic 审查的实验 ID（promote 必填）。'),
  asOfDate: dateStr('盘后结算基准日期'),
  initialCapital: number(10000, 1e10, '虚拟初始资金'),
}, ['action']);

export function assertIsoCalendarDate(value, label) {
  check(typeof value === 'string' && ISO_DATE_RE.test(value), 'INVALID_QUANT_PARAMS', `${label} 必须为 YYYY-MM-DD 格式。`);
  const [year, month, day] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(year, month - 1, day));
  check(
    month >= 1 &&
      month <= 12 &&
      day >= 1 &&
      day <= 31 &&
      Number.isFinite(dt.getTime()) &&
      dt.getUTCFullYear() === year &&
      dt.getUTCMonth() === month - 1 &&
      dt.getUTCDate() === day,
    'INVALID_QUANT_PARAMS',
    `${label} 不是合法日历日期（${value}）。`,
  );
  return value;
}

function assertIsoDateOrder(startDate, endDate, path) {
  assertIsoCalendarDate(startDate, `${path}.startDate`);
  assertIsoCalendarDate(endDate, `${path}.endDate`);
  check(startDate < endDate, 'INVALID_QUANT_PARAMS', `${path}.startDate 必须早于 endDate。`);
}

export function validateUniverse(universe, path = 'universe') {
  validate(quantUniverseSchema, universe, path, 'INVALID_QUANT_PARAMS');
  assertIsoDateOrder(universe.startDate, universe.endDate, path);
  if (universe.pool && universe.pool !== 'custom') {
    check(universe.market === 'cn_a' ? ['csi300', 'csi500', 'csi1000', 'cn_all'].includes(universe.pool) : universe.pool === 'us_core_etf',
      'INVALID_QUANT_PARAMS', path + '.market 与 pool 不匹配。');
  }
  if (universe.pool === 'custom' || !universe.pool) {
    check(Array.isArray(universe.symbols) && universe.symbols.length > 0, 'INVALID_QUANT_PARAMS', `${path} 未指定内置成分池时必须提供 symbols。`);
  }
  if (universe.symbols) {
    check(new Set(universe.symbols).size === universe.symbols.length, 'INVALID_QUANT_PARAMS', `${path}.symbols 不能包含重复标的。`);
  }
  return universe;
}

export function validateDslItems(items, path = 'dslExpressions') {
  const names = new Set();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    check(/^[A-Za-z_][A-Za-z0-9_]*$/.test(item.name), 'INVALID_QUANT_PARAMS', `${path}[${i}].name 必须是合法标识符。`);
    check(!names.has(item.name), 'INVALID_QUANT_PARAMS', `${path} 不能包含重复的自定义因子名 "${item.name}"。`);
    names.add(item.name);
  }
}

export function validatePortfolioV2Extensions(pf) {
  if (pf.groupConstraints) {
    const groupNames = new Set();
    let minSum = 0;
    for (let i = 0; i < pf.groupConstraints.length; i++) {
      const g = pf.groupConstraints[i];
      check(!groupNames.has(g.name), 'INVALID_QUANT_PARAMS', `groupConstraints 不能包含重复组名 "${g.name}"。`);
      groupNames.add(g.name);
      check(g.minWeight <= g.maxWeight, 'INVALID_QUANT_PARAMS', `groupConstraints[${i}] 的 minWeight 不能大于 maxWeight。`);
      check(new Set(g.assets).size === g.assets.length, 'INVALID_QUANT_PARAMS', `groupConstraints[${i}].assets 不能包含重复资产。`);
      minSum += g.minWeight;
    }
    check(minSum <= 1 + 1e-6, QUANT_V2_ERROR_CODES.INFEASIBLE_CONSTRAINTS, `大类资产组 minWeight 之和（${minSum}）超过 1，约束不可行。`);
  }
  if (pf.views) {
    for (let i = 0; i < pf.views.length; i++) {
      const v = pf.views[i];
      if (v.type === 'relative') {
        check(Array.isArray(v.shortAssets) && v.shortAssets.length > 0, 'INVALID_QUANT_PARAMS', `views[${i}] 为 relative 观点时必须提供 shortAssets。`);
      } else {
        check(v.shortAssets === undefined, 'INVALID_QUANT_PARAMS', `views[${i}] 为 absolute 观点时不能提供 shortAssets。`);
      }
    }
  }
  if (pf.volTargetOverlay?.minLeverage !== undefined && pf.volTargetOverlay?.maxLeverage !== undefined) {
    check(pf.volTargetOverlay.minLeverage <= pf.volTargetOverlay.maxLeverage, 'INVALID_QUANT_PARAMS', 'volTargetOverlay.minLeverage 不能大于 maxLeverage。');
  }
  if (pf.customStressScenarios) {
    for (let i = 0; i < pf.customStressScenarios.length; i++) {
      assertIsoDateOrder(pf.customStressScenarios[i].startDate, pf.customStressScenarios[i].endDate, `portfolio.customStressScenarios[${i}]`);
    }
  }
}

export function validateCnPortfolioBacktest(cfg) {
  validate(cnPortfolioBacktestSchema, cfg, 'cnPortfolioBacktest', 'INVALID_QUANT_PARAMS');
  check(Boolean(cfg.factorColumns?.length || cfg.dslExpressions?.length || cfg.scoreColumn?.trim()), 'INVALID_QUANT_PARAMS',
    'cnPortfolioBacktest 至少需有 factorColumns、dslExpressions 或 scoreColumn。');
  if (cfg.factorColumns) {
    check(new Set(cfg.factorColumns).size === cfg.factorColumns.length, 'INVALID_QUANT_PARAMS', 'cnPortfolioBacktest.factorColumns 不能重复。');
  }
  if (cfg.dslExpressions) validateDslItems(cfg.dslExpressions, 'cnPortfolioBacktest.dslExpressions');
  if (cfg.neutralizeFactors) {
    check(new Set(cfg.neutralizeFactors).size === cfg.neutralizeFactors.length, 'INVALID_QUANT_PARAMS', 'cnPortfolioBacktest.neutralizeFactors 不能重复。');
  }
  if (cfg.capitalTiers) {
    for (let i = 1; i < cfg.capitalTiers.length; i++) {
      check(cfg.capitalTiers[i] > cfg.capitalTiers[i - 1], 'INVALID_QUANT_PARAMS', 'cnPortfolioBacktest.capitalTiers 必须严格递增。');
    }
  }
  return cfg;
}

export function validateQuantSyncUniverse(args) {
  validate(quantSyncUniverseSchema, args, 'syncUniverse', 'INVALID_QUANT_PARAMS');
  assertIsoDateOrder(args.startDate, args.endDate, 'syncUniverse');
  if (args.pool === 'custom' || !args.pool) {
    check(Array.isArray(args.symbols) && args.symbols.length > 0, 'INVALID_QUANT_PARAMS', 'syncUniverse 未指定内置池时必须提供 symbols。');
  }
  return args;
}

export function validateQuantLakeStatus(args = {}) {
  validate(quantLakeStatusSchema, args, 'lakeStatus', 'INVALID_QUANT_PARAMS');
  return args;
}

export function validateQuantJobStatus(args) {
  validate(quantJobStatusSchema, args, 'jobStatus', 'INVALID_QUANT_PARAMS');
  check(/^[a-z0-9_-]{1,128}$/i.test(args.jobId), 'INVALID_QUANT_PARAMS', 'jobStatus.jobId 必须是合法的任务编号。');
  return args;
}

export function validateQuantDsl(args) {
  validate(quantDslValidateSchema, args, 'dslValidate', 'INVALID_QUANT_PARAMS');
  validateDslItems(args.expressions, 'dslValidate.expressions');
  return args;
}

export function validateQuantExperimentQuery(args) {
  validate(quantExperimentQuerySchema, args, 'experiments', 'INVALID_QUANT_PARAMS');
  if (args.action === 'get' || args.action === 'record_review') {
    check(typeof args.experimentId === 'string' && args.experimentId.trim().length > 0, 'INVALID_QUANT_PARAMS', `experiments action=${args.action} 必须指定 experimentId。`);
  }
  if (args.action === 'record_review') {
    check(Boolean(args.verdict), 'INVALID_QUANT_PARAMS', 'record_review 必须提供 verdict。');
    check(typeof args.reviewNotes === 'string' && args.reviewNotes.trim().length > 0, 'INVALID_QUANT_PARAMS', 'record_review 必须提供 reviewNotes。');
    if (args.verdict === 'waived') {
      const compactNotes = args.reviewNotes.replace(/\s+/g, '');
      check(compactNotes.length >= 20 && new Set(compactNotes).size >= 6, 'INVALID_QUANT_PARAMS', 'waived 的 reviewNotes 必须提供不少于 20 个有效字符的实质性说明。');
      check(Boolean(args.waiver && typeof args.waiver === 'object'), 'INVALID_QUANT_PARAMS', 'waived 结论必须提供结构化 waiver 风险豁免对象。');
      assertIsoCalendarDate(args.waiver.expiresAt, 'experiments.waiver.expiresAt');
      const rules = args.waiver.waivedRules;
      check(new Set(rules).size === rules.length, 'INVALID_QUANT_PARAMS', 'experiments.waiver.waivedRules 不能重复。');
      const exps = args.waiver.ruleExplanations;
      check(exps && typeof exps === 'object' && !Array.isArray(exps), 'INVALID_QUANT_PARAMS', 'experiments.waiver.ruleExplanations 必须为对象。');
      for (const rule of rules) {
        const textVal = typeof exps[rule] === 'string' ? exps[rule].replace(/\s+/g, '') : '';
        check(textVal.length >= 12 && new Set(textVal).size >= 5, 'INVALID_QUANT_PARAMS', `experiments.waiver.ruleExplanations["${rule}"] 至少需要 12 个有效字符。`);
      }
    } else {
      check(args.waiver === undefined, 'INVALID_QUANT_PARAMS', '仅 verdict="waived" 允许传入 waiver 对象。');
    }
  } else {
    check(args.waiver === undefined, 'INVALID_QUANT_PARAMS', '仅 record_review(verdict="waived") 允许传入 waiver 对象。');
  }
  if (args.action === 'check_duplicate') {
    check(Array.isArray(args.dailyReturns) && args.dailyReturns.length >= 10, 'INVALID_QUANT_PARAMS', 'check_duplicate 必须提供至少 10 期 dailyReturns。');
  }
  return args;
}

export function validateQuantPaperAction(args) {
  validate(quantPaperActionSchema, args, 'paper', 'INVALID_QUANT_PARAMS');
  if (args.action === 'promote') {
    check(Boolean(args.experimentId), 'INVALID_QUANT_PARAMS', 'paper promote 必须指定已审核的 experimentId。');
  } else {
    check(Boolean(args.portfolioId), 'INVALID_QUANT_PARAMS', `paper ${args.action} 必须指定 portfolioId。`);
  }
  if (args.asOfDate !== undefined) {
    assertIsoCalendarDate(args.asOfDate, 'paper.asOfDate');
  }
  return args;
}
