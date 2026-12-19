import { PassThrough } from 'node:stream';
import ExcelJS from 'exceljs';
import { buildRedTeamAuditRows } from './result-format.mjs';

const scalar = value => (Array.isArray(value) ? value.map(item => item && typeof item === 'object' ? JSON.stringify(item) : item).join('；') : value && typeof value === 'object' ? JSON.stringify(value) : value);
const valueRows = value => Object.entries(value ?? {}).map(([key, item]) => ({ key, value: scalar(item) }));
const asRows = value => Array.isArray(value) ? value : [];
const fallbackDisclaimer = '声明：历史回测、因子 IC 与组合模拟均基于历史样本统计，不代表未来实盘收益；本工作台仅用于量化研究与风控审计，不构成投资建议，不执行自动交易。';

const columnLabels = {
  date: '日期', trade_date: '交易日', symbol: '标的', side: '方向', qty: '数量', quantity: '数量',
  price: '成交价', notional: '成交金额', turnover: '换手', nav: '净值', equity: '净值',
  dailyReturn: '单期收益', portfolioReturn: '组合收益', benchmarkReturn: '基准收益', excessReturn: '超额收益',
  styleAttribution: '风格归因', industryAttribution: '行业归因', residualAlpha: '残差 Alpha',
  factor: '因子', trialsCount: '试验次数', observations: '有效样本数', pValueNeweyWest: 'Newey-West p 值',
  tStatRaw: '原始 t 统计量', tStatNeweyWest: 'Newey-West t 统计量', fdrQValue: 'BH-FDR q 值',
  fdrSignificant: 'BH-FDR 显著', isSignificant: 'Newey-West 显著', psr: 'PSR', dsr: 'DSR',
  srObserved: '观察夏普', srExpectedMax: '预期最大夏普', method: '配置方法', scenario: '危机场景',
  startDate: '起始日', endDate: '结束日', overlapStartDate: '样本重叠起始日', overlapEndDate: '样本重叠结束日',
  tradingDays: '交易日数', capital: '资金规模', cagr: '年化收益', totalReturn: '累计收益', annVol: '年化波动',
  sharpe: '夏普比率', maxDrawdown: '最大回撤', seed: '随机种子', block_size: '区块长度', n_samples: 'Bootstrap 次数',
  p05: 'P05', p50: 'P50', p95: 'P95', totalCost: '总成本', totalCostPctOfInitial: '成本占初始资金',
  avgImpactBps: '平均冲击成本(bps)', avgSlippageBps: '平均滑点(bps)', liquidityBreachCount: '流动性超限次数',
  missingAdvConservativeCount: '缺少历史 ADV 的保守计价次数', maxParticipationRateObserved: '最高成交参与率',
  capacityDegradationBps: '容量收益衰减(bps)', filledTradeCount: '成交笔数', blockedBuyCount: '涨停拒买次数',
  lockedSellCount: '跌停/停牌锁仓次数', totalExcessReturn: '总超额收益', benchmarkTotalReturn: '基准累计收益',
  portfolioTotalReturn: '组合累计收益', identityError: '归因恒等式误差', linkingMethod: '跨期链接方法',
  pbo: 'CSCV-PBO', n_strategies: '策略数', n_slices: '时间切片数',
  experimentId: '实验 ID', status: '审查状态', reviewStatus: '审查状态', verdict: '红队结论',
  triggeredRules: '触发红线', insufficientEvidenceRules: '证据不足项', blockingRules: '阻断规则',
  reviewNotes: '审查意见', waiver: '风险豁免记录', reviewedAt: '审查时间',
};

const titleFor = key => columnLabels[key] ?? key;
const widthFor = key => /date|Date/.test(key) ? 16 : /At$/.test(key) ? 24 : /note|reason|explanation|warning|rule|说明/i.test(key) ? 46 : 18;

function flattenObjectRows(section, value) {
  return Object.entries(value ?? {}).map(([key, item]) => ({ section, key, value: scalar(item) }));
}

function addDynamicTable(addTable, sheetName, entries, emptyLabel = '暂无记录') {
  const rows = asRows(entries);
  const keys = [...new Set(rows.flatMap(row => Object.keys(row ?? {})))];
  const columns = keys.length
    ? keys.map(key => [key, titleFor(key), widthFor(key)])
    : [['note', '说明', 60]];
  addTable(sheetName, columns, keys.length ? rows : [{ note: emptyLabel }]);
}

function factorV2AuditRows(factor) {
  const rows = [];
  const mt = factor?.multipleTesting ?? {};
  rows.push(...flattenObjectRows('总体多重检验', {
    trialsCount: mt.trialsCount,
    pbo: mt.pbo ?? factor?.pbo,
    pboDetails: mt.pboDetails,
  }));
  for (const [name, qValue] of Object.entries(mt.fdrByFactor ?? {})) {
    rows.push({ section: 'BH-FDR 校正', factor: name, fdrQValue: qValue });
  }
  const metrics = ['factor', 'observations', 'trialsCount', 'tStatRaw', 'tStatNeweyWest', 'seNeweyWest',
    'pValueNeweyWest', 'isSignificant', 'fdrQValue', 'fdrSignificant', 'psr', 'dsr', 'srObserved', 'srExpectedMax'];
  for (const item of [...asRows(factor?.factors), ...(factor?.composite ? [factor.composite] : [])]) {
    rows.push({ section: item === factor.composite ? '合成因子审计' : '因子级审计',
      ...Object.fromEntries(metrics.map(key => [key, item[key] ?? null])) });
  }
  return rows;
}

function portfolioAuditRows(portfolio) {
  const rows = [];
  for (const item of asRows(portfolio?.stressScenarioRows)) rows.push({ section: '危机情景', ...item });
  for (const [method, summary] of Object.entries(portfolio?.stressScenarios ?? {})) {
    if (asRows(portfolio?.stressScenarioRows).length) break;
    rows.push({ section: '危机情景', scenario: method, detail: summary });
  }
  for (const [method, bootstrap] of Object.entries(portfolio?.bootstrap ?? {})) {
    for (const [metric, distribution] of Object.entries(bootstrap ?? {})) {
      if (distribution && typeof distribution === 'object' && ['p05', 'p50', 'p95'].some(key => key in distribution)) {
        rows.push({ section: 'Block Bootstrap', method, metric, ...distribution });
      } else {
        rows.push({ section: 'Block Bootstrap 参数', method, metric, value: scalar(distribution) });
      }
    }
  }
  return rows;
}

const pct = '0.00%';
const feePct = '0.000000%';
const dec2 = '0.00';
const dec4 = '0.0000';
const intFmt = '#,##0';

export async function exportQuantWorkbook(result) {
  const stream = new PassThrough();
  const chunks = [];
  stream.on('data', chunk => chunks.push(chunk));
  const book = new ExcelJS.stream.xlsx.WorkbookWriter({ stream, useStyles: true, creator: 'DSH 数据分析平台' });

  const addTable = (sheetName, columns, entries) => {
    const safeName = sheetName.slice(0, 31);
    const sheet = book.addWorksheet(safeName, { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = columns.map(([, , width, format]) => ({ width, style: format ? { numFmt: format } : {} }));
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, entries.length + 1), column: columns.length } };
    const header = sheet.addRow(columns.map(([, title]) => title));
    header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF19404D' } };
    header.commit();
    for (const item of entries) sheet.addRow(columns.map(([key]) => scalar(item[key]) ?? null)).commit();
    sheet.commit();
  };

  // Sheet 01: Common Executive Summary & Anti-Leakage Audit
  const p = result.profile ?? {};
  const source = p.source ?? {};
  const warnings = asRows(result.warnings);
  const cn = result.cnPortfolioBacktest;
  const v2 = result.format === 2 || Boolean(cn || result.factor?.multipleTesting || result.portfolio?.bootstrap);
  const summaryRows = [
    ...valueRows({
      '原文件 / fileId': source.fileId,
      '原文件 / filename': source.filename,
      '原文件 / sha256': source.sha256,
      '原文件 / version': source.version,
      '识别表型': p.detectedDatasetKind,
      '宽表单位': p.matrixValueKind ?? '不适用',
      '基准宽表单位': result.benchmarkProfile?.matrixValueKind ?? '不适用',
      '工作表': p.selectedSheet ?? 'CSV',
      '币种': p.detectedCurrency ?? '未确认',
      '日期范围': `${p.dateRange?.start ?? '未知'} ~ ${p.dateRange?.end ?? '未知'}（${p.dateRange?.uniqueDates ?? 0} 期）`,
      '标的数': p.symbolCount,
      '频率与年化系数': `${p.frequency?.effectiveFrequency ?? '未知'} / annualization=${p.frequency?.annualizationFactor ?? '未知'} (${p.frequency?.frequencySource ?? '未知'})`,
      '行对账': p.rowAudit,
      '数据质量审计': {
        outOfOrderRows: p.dataAudit?.outOfOrderRows,
        duplicateKeys: p.dataAudit?.duplicateKeys,
        zeroVolumeRows: p.dataAudit?.zeroVolumeRows,
        splitJumpCount: p.dataAudit?.splitJumpCount,
      },
      '运行模式': result.mode,
      '实际执行模块': result.executedModes,
      '防泄漏纪律': '策略回测强制 shift(1)（T 日信号 T+1 执行）；因子评估严格 Point-in-Time 截面标准化与历史已实现 ICIR 合成；组合配置采用 OOS 滚动历史窗口再平衡。',
      '告警与提示': warnings.length ? warnings : '无',
      '合规与免责声明': result.disclaimer || fallbackDisclaimer,
    }),
  ];

  const redTeamRows = v2 ? buildRedTeamAuditRows(result) : [];
  if (v2) summaryRows.push(...valueRows({
    '产物格式': 2,
    '数据源类型': source.kind ?? 'file',
    '数据湖 / sha256': source.lakeFingerprint ?? (source.kind === 'universe' ? source.sha256 : null),
    '数据湖 / 查询范围': source.universe ?? null,
    '宏观利率单位契约': source.rateUnits ?? result.portfolio?.config?.effectiveRiskFreeRateUnit ?? null,
    'V2 / 摩擦与约束': cn?.config ?? result.factor?.config ?? result.portfolio?.config ?? result.backtest?.frictionAssumptions,
    '实验 ID': redTeamRows[0]?.experimentId ?? '未登记',
    '实验登记状态': result.registryStatus ?? (redTeamRows[0]?.experimentId ? 'registered' : 'unregistered'),
    '红队审查状态': redTeamRows[0]?.status ?? 'pending_review',
  }));
  if (cn) summaryRows.push(...valueRows({
    'A股 / 价格与成交口径': cn.priceBasisDisclosure,
    'A股 / 微观结构': cn.microstructureSummary,
    'A股 / 费用与净值对账': cn.costReconciliation,
    'A股 / 参与率语义': 'maxParticipationRate 用于容量预警计数，当前引擎超限仍全额成交；资金容量结果不代表真实市场可成交量。',
    'A股 / 资金与摩擦': cn.config,
  }));

  if (result.backtest) {
    summaryRows.push(...valueRows({
      '回测 / 标的与策略': `${result.backtest.symbol} | ${result.backtest.strategy}${result.backtest.signalColumn ? ` (${result.backtest.signalColumn})` : ''}`,
      '回测 / 成交模式与 shift': `${result.backtest.executionPriceMode} / shift=${result.backtest.shiftEnforced}`,
      '回测 / 开盘与收盘列': `${p.mappedColumns?.open ?? '无同口径开盘列'} / ${p.mappedColumns?.close ?? '无收盘列'}`,
      '回测 / 摩擦假设': result.backtest.frictionAssumptions,
      '回测 / 费用对账口径': '包含首次建仓；逐笔费率以换手 × 单边费率计算并按原精度求和，不等于毛净收益差。',
      '回测 / OOS 夏普衰减': result.backtest.oosSharpeDecay ?? 'N/A',
      '回测 / 过拟合风险评级': result.backtest.overfitRisk,
    }));
  }
  if (result.factor) {
    summaryRows.push(...valueRows({
      '因子 / 配置': result.factor.config,
      '因子 / 持仓与缺失规则': '信号日定组；持仓次期缺失不重选、不填零，受影响的分组与涉及缺失腿的多空绩效留空；多空首次建仓计费。',
      '因子 / 共线性告警数': asRows(result.factor.collinearityAlerts).length,
      '因子 / 最新合成权重': result.factor.latestWeights?.weights ?? 'N/A',
    }));
  }
  if (result.portfolio) {
    summaryRows.push(...valueRows({
      '组合 / 配置': result.portfolio.config,
      '组合 / 换手费用口径': '从空仓首次建仓也计入换手和费用；再平衡次数不含首次建仓。',
      '组合 / 常态平均相关性': result.portfolio.tailRisk.avgNormalCorrelation,
      '组合 / 下跌日平均相关性': result.portfolio.tailRisk.avgDownsideCorrelation,
      '组合 / 尾部相关性跳升预警': result.portfolio.tailRisk.tailCorrelationSpike ? '是（存在暴跌共振风险）' : '否',
    }));
  }

  addTable('01_执行摘要与防泄漏审计', [['key', '审计项', 30], ['value', '值 / 说明', 120]], summaryRows);

  if (cn) {
    addTable('02_A股组合绩效与摩擦审计', [['key', '审计项', 34], ['value', '值 / 说明', 110]], [
      ...valueRows(cn.metrics),
      ...valueRows(cn.costReconciliation).map(row => ({ ...row, key: '费用对账 / ' + row.key })),
      ...valueRows(cn.microstructureSummary).map(row => ({ ...row, key: '微观结构 / ' + row.key })),
    ]);
    addDynamicTable(addTable, '03_A股成交与拦截事件', [
      ...asRows(cn.trades).map(row => ({ event: '成交', ...row })),
      ...asRows(cn.blockedBuyEvents).map(row => ({ event: '拒买', ...row })),
      ...asRows(cn.lockedSellEvents).map(row => ({ event: '锁仓', ...row })),
    ], '本区间无成交或拦截事件');
    addDynamicTable(addTable, '04_A股净值序列', cn.navCurve);
    addDynamicTable(addTable, '05_PurgedWalkForward审计', [
      ...asRows(cn.walkForward?.folds).map(row => ({ section: 'Purged WFO', ...row })),
      ...asRows(cn.sensitivity?.grid).map(row => ({ section: 'IS-only 敏感性', ...row })),
      { section: '隔离与边界', purgeHorizon: cn.walkForward?.purgeHorizon, embargoPeriods: cn.walkForward?.embargoPeriods,
        sensitivityScope: cn.sensitivityScope, isEndDate: cn.sensitivity?.isEndDate, oosStartDate: cn.sensitivity?.oosStartDate },
    ]);
  }

  // Direction 1 Sheets
  if (result.backtest) {
    const bt = result.backtest;
    const tierRows = [
      { tier: 'zero_friction (0 bps)', oneWayBps: 0, ...bt.frictionTiers.zero_friction },
      { tier: `base_friction (${bt.frictionAssumptions.baseOneWayBps} bps)`, oneWayBps: bt.frictionAssumptions.baseOneWayBps, ...bt.frictionTiers.base_friction },
      { tier: `stress_${bt.frictionAssumptions.stressMultiplier}x (${bt.frictionAssumptions.stressOneWayBps} bps)`, oneWayBps: bt.frictionAssumptions.stressOneWayBps, ...bt.frictionTiers.stress_2x_friction },
    ];
    addTable('02_策略绩效与压力测试', [
      ['tier', '摩擦档位', 26], ['oneWayBps', '单边成本(bps)', 14, dec2], ['periods', '期数', 10, intFmt],
      ['totalReturn', '累计收益', 14, pct], ['cagr', '年化收益(CAGR)', 16, pct], ['annVol', '年化波动率', 14, pct],
      ['sharpe', '夏普比率', 12, dec4], ['sortino', '索提诺比率', 12, dec4], ['calmar', '卡玛比率', 12, dec4],
      ['maxDrawdown', '最大回撤', 14, pct], ['maxDrawdownDuration', '最长修复期(bar)', 16, intFmt],
      ['winRate', '胜率', 12, pct], ['profitFactor', '利润因子', 12, dec4],
      ['var95', 'VaR(95%)', 12, pct], ['cvar95', 'CVaR(95%)', 12, pct],
      ['tradeCount', '交易次数', 12, intFmt], ['annualizedTurnover', '年化换手', 14, dec4],
      ['totalFeeSum', '单期费率合计', 18, feePct], ['tradeFeeReconciledDiff', '费用对账差', 16, '0.00E+00'],
    ], tierRows);

    const isOosRows = [
      { window: 'In-Sample (IS)', range: `${bt.inSample.dateRange.start} ~ ${bt.inSample.dateRange.end}`, bars: bt.inSample.periods, totalReturn: bt.inSample.totalReturn, sharpe: bt.inSample.sharpe, maxDrawdown: bt.inSample.maxDrawdown, note: '样本内' },
      { window: 'Out-of-Sample (OOS)', range: `${bt.outOfSample.dateRange.start} ~ ${bt.outOfSample.dateRange.end}`, bars: bt.outOfSample.periods, totalReturn: bt.outOfSample.totalReturn, sharpe: bt.outOfSample.sharpe, maxDrawdown: bt.outOfSample.maxDrawdown, note: `夏普衰减=${bt.oosSharpeDecay ?? 'N/A'} | 风险=${bt.overfitRisk}` },
      ...bt.walkForwardWindows.map(w => ({
        window: `Walk-Forward Fold ${w.fold}`,
        range: w.testRange,
        bars: w.testBars,
        totalReturn: w.testReturn,
        sharpe: w.testSharpe,
        maxDrawdown: w.testMaxDrawdown,
        note: `Train(${w.trainRange}) Sharpe=${w.trainSharpe ?? 'N/A'}`,
      })),
      ...(bt.sensitivity?.grid ?? []).map((g, idx) => ({
        window: `Sensitivity #${idx + 1}`,
        range: `${bt.inSample.dateRange.start} ~ ${bt.outOfSample.dateRange.end}`,
        bars: bt.frictionTiers.base_friction.periods,
        totalReturn: g.totalReturn,
        sharpe: g.sharpe,
        maxDrawdown: g.maxDrawdown,
        note: `params=${JSON.stringify(g.params)} | trades=${g.tradeCount}`,
      })),
    ];
    addTable('03_样本内外与WalkForward', [
      ['window', '窗口 / 敏感性组', 24], ['range', '日期区间', 28], ['bars', '观测期数', 12, intFmt],
      ['totalReturn', '区间收益', 14, pct], ['sharpe', '夏普比率', 12, dec4], ['maxDrawdown', '最大回撤', 14, pct], ['note', '说明', 48],
    ], isOosRows);

    const tradeByDate = new Map(bt.trades.map(trade => [trade.date, trade]));
    addTable('04_交易流水与净值序列', [
      ['date', '日期', 14], ['period', '区间', 10], ['position', '持仓(T-1信号)', 14, dec4],
      ['zero_friction_equity', '零摩擦净值', 16, dec4], ['base_equity', '基准摩擦净值', 16, dec4],
      ['stress_2x_equity', '2倍摩擦净值', 16, dec4], ['benchmark_equity', '基准净值', 14, dec4],
      ['base_drawdown', '动态回撤', 14, pct],
      ['turnover', '单期换手', 14, dec4], ['feeImpact', '基准档单期费率', 20, feePct],
    ], bt.equitySeries.map(row => ({ ...row, ...tradeByDate.get(row.date) })));
  }

  // Direction 2 Sheets
  if (result.factor) {
    const fc = result.factor;
    const fRows = [...fc.factors, ...(fc.composite ? [fc.composite] : [])];
    const pfx = result.mode === 'full' ? 'F' : '';
    addTable(`${pfx ? '05_' : '02_'}因子体检总表`, [
      ['factor', '因子名称', 24], ['observations', '有效截面数', 12, intFmt],
      ['meanIc', 'IC 均值', 12, dec4], ['meanRankIc', 'RankIC 均值', 14, dec4], ['icir', 'ICIR', 12, dec4],
      ['icWinRate', 'RankIC>0 胜率', 14, pct], ['tStat', 't 统计量', 12, dec4], ['isSignificant', '统计显著(|t|>=2)', 16],
      ['firstHalfRankIc', '前半期 RankIC', 14, dec4], ['secondHalfRankIc', '后半期 RankIC', 14, dec4],
      ['alphaDecayWarning', 'Alpha 衰减预警', 16], ['monotonicitySpearman', '分层单调性', 14, dec4],
      ['longShortNetCagr', '多空年化净收益', 16, pct], ['longShortNetSharpe', '多空净夏普', 14, dec4],
      ['longShortMaxDrawdown', '多空最大回撤', 14, pct], ['avgPeriodTurnover', '单期平均换手', 14, dec4],
      ['longShortMissingReturnPeriods', '多空缺失收益期数', 18, intFmt],
    ], fRows);

    const qRows = fRows.flatMap(f => f.quantileSummary);
    addTable(`${pfx ? '06_' : '03_'}分层回测与滚动IC`, [
      ['factor', '因子名称', 24], ['label', '分组', 10], ['periods', '可计价期数', 12, intFmt],
      ['missingReturnPeriods', '缺失收益期数', 14, intFmt],
      ['totalReturn', '累计收益', 14, pct], ['annReturn', '年化收益', 14, pct], ['annVol', '年化波动', 14, pct], ['sharpe', '夏普比率', 12, dec4],
    ], qRows);

    const corrRows = [];
    const names = fc.correlationMatrix.factors;
    for (let i = 0; i < names.length; i++) {
      const row = { factor: names[i], latest_weight: fc.latestWeights?.weights?.[names[i]] ?? null };
      for (let j = 0; j < names.length; j++) row[`corr_${names[j]}`] = fc.correlationMatrix.matrix[i][j];
      corrRows.push(row);
    }
    addTable(`${pfx ? '07_' : '04_'}因子相关性与合成权重`, [
      ['factor', '因子名称', 22], ['latest_weight', '最新历史合成权重', 18, dec4],
      ...names.map(n => [`corr_${n}`, `相关:${n}`, 14, dec4]),
    ], corrRows);
  }

  // Direction 3 Sheets
  if (result.portfolio) {
    const pf = result.portfolio;
    const isFull = result.mode === 'full';
    addTable(`${isFull ? '08_' : '02_'}组合配置方案对比`, [
      ['method', '配置方案', 18], ['oosStartDate', 'OOS 起始', 14], ['oosEndDate', 'OOS 结束', 14], ['oosPeriods', 'OOS 期数', 12, intFmt],
      ['totalReturn', 'OOS 累计收益', 14, pct], ['cagr', 'OOS 年化收益', 14, pct], ['annVol', 'OOS 年化波动', 14, pct],
      ['sharpe', '夏普比率', 12, dec4], ['sortino', '索提诺比率', 12, dec4], ['maxDrawdown', '最大回撤', 14, pct],
      ['var95', 'VaR(95%)', 12, pct], ['cvar95', 'CVaR(95%)', 12, pct], ['var99', 'VaR(99%)', 12, pct], ['cvar99', 'CVaR(99%)', 12, pct],
      ['annualizedTurnover', '年化换手', 14, dec4], ['totalCostDrag', '累计费用拖累', 14, pct],
      ['estimatedLatestAnnVol', '最新窗口估计波动', 16, pct], ['maxRiskContributionDeviation', '风险贡献最大偏离', 16, dec4],
      ['halfKellyCap', 'Half-Kelly 参考上限', 18, pct],
    ], pf.comparisonTable);

    addTable(`${isFull ? '09_' : '03_'}权重与风险贡献拆解`, [
      ['method', '配置方案', 18], ['asset', '资产', 22], ['weight', '目标权重', 14, pct], ['risk_contribution_pct', '风险贡献占比', 16, pct],
    ], pf.riskContributionRows);

    const tailRows = [];
    const assets = pf.tailRisk.normalCorrelation.assets;
    for (let i = 0; i < assets.length; i++) {
      for (let j = i + 1; j < assets.length; j++) {
        const norm = pf.tailRisk.normalCorrelation.matrix[i][j];
        const down = pf.tailRisk.downsideCorrelation.matrix[i][j];
        tailRows.push({
          section: '资产对尾部相关性',
          item: `${assets[i]} vs ${assets[j]}`,
          normal_val: norm,
          downside_val: down,
          delta: norm !== null && down !== null ? Number((down - norm).toFixed(4)) : null,
          note: down !== null && norm !== null && down - norm >= 0.15 ? '下跌共振跳升' : '常态区间',
        });
      }
    }
    for (const rb of pf.rebalanceComparison) {
      tailRows.push({
        section: '再平衡频率对照',
        item: `${rb.method} / ${rb.rebalance}`,
        normal_val: rb.cagr,
        downside_val: rb.sharpe,
        delta: rb.totalCostDrag,
        note: `rebalances=${rb.rebalanceCount} | annTurnover=${rb.annualizedTurnover} | maxDD=${rb.maxDrawdown}`,
      });
    }
    addTable(`${isFull ? '10_' : '04_'}尾部相关性与压力测试`, [
      ['section', '诊断模块', 20], ['item', '对象 / 方案', 32],
      ['normal_val', '常态相关性 / CAGR', 18, dec4], ['downside_val', '下跌相关性 / Sharpe', 18, dec4],
      ['delta', '跳升差 / 费用拖累', 18, dec4], ['note', '诊断说明', 46],
    ], tailRows);
  }

  if (v2) {
    const attr = cn?.styleAttribution;
    const exposureRows = [
      ...flattenObjectRows('跨期归因', attr ? Object.fromEntries(Object.entries(attr).filter(([key]) => !['daily', 'averageStyleExposures', 'styleBreakdown', 'industryBreakdown'].includes(key))) : null),
      ...flattenObjectRows('平均风格暴露', attr?.averageStyleExposures),
      ...flattenObjectRows('风格归因分解', attr?.styleBreakdown),
      ...flattenObjectRows('行业归因分解', attr?.industryBreakdown),
      ...asRows(attr?.daily).map(row => ({ section: '逐日归因', ...row, ...row.styleExposures })),
      ...flattenObjectRows('因子中性化审计', result.factor?.neutralizationAudit),
      ...flattenObjectRows('因子正交化审计', result.factor?.orthogonalizationAudit),
    ];
    addDynamicTable(addTable, '风格暴露与归因', exposureRows, '本模式未计算风格归因；无记录不代表暴露为零。');
    addDynamicTable(addTable, '资金容量压力测试', cn?.capacityTiers, '本模式不适用 A 股资金容量测试。');
    addDynamicTable(addTable, '多重检验与DSR审计', result.factor ? factorV2AuditRows(result.factor) : [], '本模式未执行多因子多重检验。');
    addDynamicTable(addTable, '危机情景与Bootstrap', portfolioAuditRows(result.portfolio), '本模式未计算危机切片或 Bootstrap；空结果不表示无风险。');
    addDynamicTable(addTable, '红队审查记录', redTeamRows, '尚未经 quant-critic 红队审查，禁止晋升模拟盘。');
    if (result.factor) addDynamicTable(addTable, '因子PIT合成审计', [
      ...asRows(result.factor.pitAuditTrail).map(row => ({ section: 'PIT 训练窗口', ...row })),
      ...asRows(result.factor.weightTimeline).map(row => ({ section: '历史合成权重', ...row })),
    ], '本次无因子合成训练窗口记录。');
  }

  await book.commit();
  return Buffer.concat(chunks);
}
