import { extname } from 'node:path';
import { AnalysisError, check } from '../../../analysis-contracts/index.mjs';
import { readCsvRows } from '../csv.mjs';
import { readWorkbookCells } from '../excel.mjs';

const LOOKAHEAD_RE = /(?:^|[_\-\s])(future|next|lead|target|forward|label)(?:$|[_\-\s\d])|t\+\d/i;

const ALIASES = Object.freeze({
  date: ['date', 'datetime', 'timestamp', 'trade_date', 'trading_date', 'dt', 'time', '日期', '交易日期', '时间'],
  symbol: ['symbol', 'ticker', 'asset', 'code', 'ts_code', 'instrument', 'security', '标的', '代码', '资产', '证券代码'],
  open: ['open', 'open_price', '开盘价', '开盘', 'adj_open', 'adjusted_open', 'adjopen', 'open_adj', '复权开盘价', '前复权开盘价', '后复权开盘价', 'qfq_open', 'hfq_open'],
  high: ['high', 'high_price', 'adj_high', '最高价', '最高'],
  low: ['low', 'low_price', 'adj_low', '最低价', '最低'],
  adj_close: ['adj_close', 'adjusted_close', 'adjclose', 'close_adj', '复权收盘价', '前复权收盘价', '后复权收盘价', 'qfq_close', 'hfq_close'],
  close: ['close', 'close_price', 'price', 'nav', 'last', '收盘价', '收盘', '净值', '价格'],
  volume: ['volume', 'vol', 'turnover_vol', 'share_volume', '成交量'],
  return: ['return', 'ret', 'daily_return', 'pct_change', 'pct_chg', 'simple_return', '收益率', '涨跌幅'],
  benchmark: ['benchmark', 'benchmark_close', 'benchmark_price', 'benchmark_return', 'benchmark_ret', 'bench_close', 'bench_ret', '基准', '基准收盘价', '基准收益率'],
  sector: ['sector', 'industry', 'group', 'category', 'bucket', '行业', '板块', '分类'],
});

const OHLC_ALIASES = new Set([...ALIASES.open, ...ALIASES.high, ...ALIASES.low, ...ALIASES.close, ...ALIASES.adj_close]);
const CURRENCY_RE = /\(([A-Z]{3})\)|(?:^|[_\s])(USD|EUR|GBP|CNY|HKD|JPY|CHF|AUD|CAD|USDT|USDC)(?:$|[_\s])/i;

export function normalizeHeaderKey(raw) {
  return String(raw ?? '').normalize('NFKC').trim().toLowerCase().replace(/[\s\-]+/g, '_');
}

function priceBasis(header) {
  const key = normalizeHeaderKey(header);
  if (/前复权|(?:^|_)qfq(?:_|$)/.test(key)) return 'front_adjusted';
  if (/后复权|(?:^|_)hfq(?:_|$)/.test(key)) return 'back_adjusted';
  if (/[不未]复权|(?:^|_)(?:raw|unadjusted)(?:_|$)/.test(key)) return 'raw';
  return /复权|(?:^|_)adj(?:usted)?(?:open|close)?(?:_|$)/.test(key) ? 'adjusted' : 'raw';
}

export function isSuspectedLookaheadName(header) {
  return LOOKAHEAD_RE.test(String(header ?? '').normalize('NFKC').trim());
}

export function extractRawTable(input, sheet) {
  const meta = input.source ?? input;
  const bytes = Buffer.isBuffer(input.bytes) ? input.bytes : Buffer.from(input.bytes);
  const ext = extname(meta.filename).toLowerCase();
  if (ext === '.csv') {
    check(sheet === undefined, 'INVALID_QUANT_FILE', 'CSV 文件不能指定工作表。');
    let rows;
    try { rows = readCsvRows(bytes, null); }
    catch (error) {
      throw new AnalysisError(error.code ?? 'INVALID_QUANT_FILE', 'CSV 无法安全解析，请核对 UTF-8 编码、引号或行列限制。', {}, 400);
    }
    check(rows.length >= 2, 'INVALID_QUANT_FILE', '文件至少需要包含表头和 1 行数据。');
    const headers = rows[0].map((h, i) => String(h ?? '').trim() || `col_${i + 1}`);
    const dataRows = rows.slice(1).map((cells, idx) => ({ rowNumber: idx + 2, cells }));
    return { format: 'csv', sheets: null, selectedSheet: null, headers, dataRows, warnings: [] };
  }
  if (ext === '.xlsx') {
    let book;
    try { book = readWorkbookCells(bytes, sheet); }
    catch (error) {
      if (error instanceof AnalysisError) throw error;
      throw new AnalysisError(error.code ?? 'INVALID_QUANT_FILE', error.message || 'Excel 工作簿无法安全解析。', error.details ?? {}, error.status ?? 400);
    }
    const { matrix, sheets, selectedSheet, hasMerges, date1904 } = book;
    check(matrix.length >= 2, 'INVALID_QUANT_FILE', '工作表至少需要包含表头和 1 行数据。');
    const headers = matrix[0].map((cell, i) => String(cell?.text ?? cell?.value ?? '').trim() || `col_${i + 1}`);
    const dataRows = [];
    for (let r = 1; r < matrix.length; r++) {
      const cells = matrix[r].map(cell => {
        if (!cell) return null;
        if (cell.missingFormula) throw new AnalysisError('INVALID_QUANT_FILE', `第 ${r + 1} 行包含无缓存值的公式单元格，请先在 Excel 中保存计算结果。`, { row: r + 1 });
        if (cell.error) throw new AnalysisError('INVALID_QUANT_FILE', `第 ${r + 1} 行包含 Excel 错误单元格，请先修正原文件。`, { row: r + 1 });
        return cell.kind === 'date' ? cell.value : (cell.value ?? cell.text);
      });
      dataRows.push({ rowNumber: r + 1, cells });
    }
    const warnings = hasMerges ? ['工作表包含合并单元格，仅读取左上角原始值，不自动向下填充。'] : [];
    return { format: 'xlsx', sheets, selectedSheet, headers, dataRows, warnings, date1904 };
  }
  throw new AnalysisError('INVALID_QUANT_FILE', '量化分析仅支持 CSV 或 XLSX 文件。');
}

export function detectQuantSchema(rawTable, args = {}) {
  const { headers, dataRows } = rawTable;
  const headerByNorm = new Map();
  const duplicateHeaders = [];
  headers.forEach((h, index) => {
    const norm = normalizeHeaderKey(h);
    if (headerByNorm.has(norm)) duplicateHeaders.push(h);
    else headerByNorm.set(norm, { index, header: h });
  });

  const findExplicit = (override, label) => {
    if (!override) return null;
    const exactIdx = headers.findIndex(h => h === override);
    if (exactIdx >= 0) return { index: exactIdx, header: headers[exactIdx] };
    const normHit = headerByNorm.get(normalizeHeaderKey(override));
    if (normHit) return normHit;
    throw new AnalysisError('MISSING_REQUIRED_COLUMNS', `指定的列 ${label}="${override}" 在表头中不存在。`, { column: override, headers });
  };

  const findByAlias = aliases => {
    for (const alias of aliases) {
      const hit = headerByNorm.get(normalizeHeaderKey(alias));
      if (hit) return hit;
    }
    return null;
  };

  const mapped = {};
  const assign = (field, hit) => { if (hit) mapped[field] = hit; };

  assign('date', findExplicit(args.dateColumn, 'dateColumn') ?? findByAlias(ALIASES.date));
  assign('symbol', findExplicit(args.symbolColumn, 'symbolColumn') ?? findByAlias(ALIASES.symbol));
  assign('close', findExplicit(args.priceColumn, 'priceColumn') ?? findByAlias(ALIASES.adj_close) ?? findByAlias(ALIASES.close));
  const closeBasis = mapped.close ? priceBasis(mapped.close.header) : null;
  const explicitOpen = findExplicit(args.openColumn, 'openColumn');
  const matchesClose = header => !closeBasis || priceBasis(header) === closeBasis;
  check(!explicitOpen || matchesClose(explicitOpen.header), 'PRICE_BASIS_MISMATCH', '开盘价和收盘价的复权口径不一致，请选择同口径列。', {
    openColumn: explicitOpen?.header, priceColumn: mapped.close?.header,
  });
  assign('open', explicitOpen ?? findByAlias(ALIASES.open.filter(matchesClose)));
  assign('high', findByAlias(ALIASES.high));
  assign('low', findByAlias(ALIASES.low));

  assign('volume', findByAlias(ALIASES.volume));
  assign('return', findExplicit(args.returnColumn, 'returnColumn') ?? findByAlias(ALIASES.return));
  assign('benchmark', findExplicit(args.benchmarkColumn, 'benchmarkColumn') ?? findByAlias(ALIASES.benchmark));
  assign('sector', findExplicit(args.sectorColumn, 'sectorColumn') ?? findByAlias(ALIASES.sector));

  check(Boolean(mapped.date), 'MISSING_REQUIRED_COLUMNS', '缺少日期列（如 date / trade_date / 日期），无法建立时间序列。', { headers });

  const mappedIndices = new Set(Object.values(mapped).map(m => m.index));
  const extraColumns = headers
    .map((header, index) => ({ header, index }))
    .filter(c => !mappedIndices.has(c.index));

  // Probe numeric density of extra columns over up to 50 non-empty rows.
  const sampleLimit = Math.min(dataRows.length, 50);
  const numericExtra = [];
  const signalCandidates = [];
  const suspectedLookaheadColumns = [];

  for (const col of extraColumns) {
    if (isSuspectedLookaheadName(col.header)) suspectedLookaheadColumns.push(col.header);
    let numericHits = 0, nonEmpty = 0;
    for (let r = 0; r < sampleLimit; r++) {
      const v = dataRows[r].cells[col.index];
      if (v === null || v === undefined || String(v).trim() === '' || /^(-|--|n\/a|na|null|nan)$/i.test(String(v).trim())) continue;
      nonEmpty++;
      const s = String(v).trim().replace(/,/g, '').replace(/%$/, '').replace(/^[$€£¥]/, '');
      if (s !== '' && Number.isFinite(Number(s))) numericHits++;
    }
    if (nonEmpty > 0 && numericHits / nonEmpty >= 0.7) {
      numericExtra.push(col);
      if (/signal|pos|position|weight|alloc|stance/i.test(col.header) && !isSuspectedLookaheadName(col.header)) {
        signalCandidates.push(col.header);
      }
    }
  }

  // Detect currency hint from headers only when unambiguous.
  const currencyHints = new Set();
  for (const h of headers) {
    const m = CURRENCY_RE.exec(h);
    if (m) currencyHints.add((m[1] ?? m[2]).toUpperCase());
  }
  const detectedCurrency = args.currency ? args.currency.toUpperCase() : (currencyHints.size === 1 ? [...currencyHints][0] : null);

  const candidateFactorColumns = numericExtra
    .filter(c => !OHLC_ALIASES.has(normalizeHeaderKey(c.header)) && !isSuspectedLookaheadName(c.header))
    .map(c => c.header);
  let detectedDatasetKind;
  if (!mapped.symbol && !mapped.close && !mapped.return && numericExtra.length >= 2) {
    detectedDatasetKind = 'returns_matrix';
  } else if (mapped.symbol && (mapped.close || mapped.return)) {
    detectedDatasetKind = candidateFactorColumns.length ? 'factor_panel' : 'multi_ohlcv_panel';
  } else if (!mapped.symbol && (mapped.close || mapped.return)) {
    detectedDatasetKind = (args.backtest?.signalColumn || signalCandidates.length > 0) ? 'signal_table' : 'single_ohlcv';
  } else {
    throw new AnalysisError(
      'MISSING_REQUIRED_COLUMNS',
      '无法识别有效的价格/收益率列或宽表多资产数值列，请检查表头或显式指定 priceColumn/returnColumn。',
      { headers, mappedColumns: Object.fromEntries(Object.entries(mapped).map(([k, v]) => [k, v.header])) },
    );
  }

  return {
    detectedDatasetKind,
    mapped,
    mappedColumns: Object.fromEntries(Object.entries(mapped).map(([k, v]) => [k, v.header])),
    priceIsAdjusted: closeBasis !== null && closeBasis !== 'raw',
    numericExtra,
    candidateFactorColumns,
    signalCandidates,
    suspectedLookaheadColumns,
    detectedCurrency,
    duplicateHeaders,
    headers,
  };
}
