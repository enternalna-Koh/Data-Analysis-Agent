import { check } from '../../../analysis-contracts/index.mjs';
import { decodeExcelDate } from '../excel.mjs';
import { median, round } from './math-utils.mjs';
import { detectQuantSchema, extractRawTable } from './schema-detector.mjs';

const NULL_TOKENS = new Set(['', '-', '--', 'n/a', 'na', 'null', 'nan', '#n/a', 'none']);

export function parseNullableNumber(raw) {
  if (raw === null || raw === undefined) return { value: null, invalid: false, wasPercent: false };
  if (typeof raw === 'number') return Number.isFinite(raw) ? { value: raw, invalid: false, wasPercent: false } : { value: null, invalid: true, wasPercent: false };
  const s = String(raw).normalize('NFKC').trim();
  if (NULL_TOKENS.has(s.toLowerCase())) return { value: null, invalid: false, wasPercent: false };
  const wasPercent = s.endsWith('%');
  const cleaned = s.replace(/%$/, '').replace(/,/g, '').replace(/^[$€£¥]/, '').trim();
  if (!cleaned) return { value: null, invalid: true, wasPercent: false };
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return { value: null, invalid: true, wasPercent: false };
  return { value: wasPercent ? num / 100 : num, invalid: false, wasPercent };
}

export function parseIsoDate(raw) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).normalize('NFKC').trim();
  if (!s || NULL_TOKENS.has(s.toLowerCase())) return null;
  // Strip time portion from ISO timestamps.
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}[T\s]/.test(s)) s = s.split(/[T\s]/)[0];
  let y, m, d;
  const sep = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(s);
  const compact = !sep && /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (sep) { y = Number(sep[1]); m = Number(sep[2]); d = Number(sep[3]); }
  else if (compact) { y = Number(compact[1]); m = Number(compact[2]); d = Number(compact[3]); }
  else return null;
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const iso = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const dt = new Date(`${iso}T00:00:00Z`);
  return Number.isFinite(dt.getTime()) && dt.toISOString().slice(0, 10) === iso ? iso : null;
}

function dayDiff(d1, d2) {
  return Math.round((Date.parse(`${d2}T00:00:00Z`) - Date.parse(`${d1}T00:00:00Z`)) / 86400000);
}

function inferFrequency(sortedUniqueDates, args) {
  let inferred = 'daily';
  let defaultAnn = 252;
  let weekendShare = 0;
  let medianGap = null;
  if (sortedUniqueDates.length >= 2) {
    const gaps = [];
    let weekendCount = 0;
    for (let i = 0; i < sortedUniqueDates.length; i++) {
      const dow = new Date(`${sortedUniqueDates[i]}T00:00:00Z`).getUTCDay();
      if (dow === 0 || dow === 6) weekendCount++;
      if (i > 0) gaps.push(dayDiff(sortedUniqueDates[i - 1], sortedUniqueDates[i]));
    }
    weekendShare = weekendCount / sortedUniqueDates.length;
    medianGap = median(gaps);
    if (medianGap <= 4) {
      inferred = 'daily';
      defaultAnn = weekendShare >= 0.10 ? 365 : 252;
    } else if (medianGap <= 10) {
      inferred = 'weekly';
      defaultAnn = 52;
    } else if (medianGap <= 35) {
      inferred = 'monthly';
      defaultAnn = 12;
    } else {
      inferred = 'irregular';
      defaultAnn = 252;
    }
  }
  const reqFreq = args.frequency && args.frequency !== 'auto' ? args.frequency : null;
  const effectiveFrequency = reqFreq ?? inferred;
  const freqAnn = effectiveFrequency === 'weekly' ? 52 : effectiveFrequency === 'monthly' ? 12 : (reqFreq === 'daily' ? (weekendShare >= 0.10 ? 365 : 252) : defaultAnn);
  const annualizationFactor = args.annualizationFactor ?? freqAnn;
  const frequencySource = args.annualizationFactor ? 'explicit_annualization' : reqFreq ? 'explicit_frequency' : 'inferred';
  return {
    inferredFrequency: inferred,
    effectiveFrequency,
    annualizationFactor,
    frequencySource,
    medianCalendarDayGap: round(medianGap, 2),
    weekendShare: round(weekendShare, 4),
  };
}

export function normalizeQuantDataset(input, args = {}, { sheet } = {}) {
  const meta = input.source ?? input;
  const rawTable = extractRawTable(input, sheet);
  const schema = detectQuantSchema(rawTable, args);
  const { mapped, detectedDatasetKind, headers } = schema;
  const warnings = [...rawTable.warnings];
  if (schema.duplicateHeaders.length) warnings.push(`表头存在重复列名（已按首次出现绑定）：${schema.duplicateHeaders.join('、')}`);
  if (schema.suspectedLookaheadColumns.length) {
    warnings.push(`检测到疑似未来函数列名（默认禁止作为信号或因子使用）：${schema.suspectedLookaheadColumns.join('、')}`);
  }
  if (mapped.close && !mapped.open) {
    warnings.push(`未找到与 ${mapped.close.header} 同复权口径的开盘价；回测使用收盘收益近似，因子前向收益使用期间收益复合，不混用开收盘价。`);
  }

  const dropReasons = {};
  const incDrop = reason => { dropReasons[reason] = (dropReasons[reason] ?? 0) + 1; };
  let totalRows = 0, droppedRows = 0, duplicateRows = 0, outOfOrderRows = 0, zeroVolumeRows = 0;
  const invalidCells = {};
  const incInvalid = col => { invalidCells[col] = (invalidCells[col] ?? 0) + 1; };

  const rawRecords = [];
  const seenKeys = new Map();
  const excelTimes = new Map();
  const lastDateByKey = new Map();

  const isWide = detectedDatasetKind === 'returns_matrix';
  const extraCols = schema.numericExtra;
  const inputMatrixKind = isWide ? args.matrixValueKind : undefined;
  check(inputMatrixKind === undefined || inputMatrixKind === 'price' || inputMatrixKind === 'return',
    'INVALID_QUANT_FILE', 'matrixValueKind 只接受 price 或 return。');

  for (const { rowNumber, cells } of rawTable.dataRows) {
    totalRows++;
    const allBlank = cells.every(c => c === null || c === undefined || String(c).trim() === '');
    if (allBlank) { droppedRows++; incDrop('empty_row'); continue; }

    const rawDate = cells[mapped.date.index];
    const stamp = String(rawDate ?? '').normalize('NFKC').trim();
    const time = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}[T\s]+(.+)$/i.exec(stamp)?.[1];
    check(!time || /^00:00(?::00(?:\.0+)?)?(?:Z|[+-]\d\d:?\d\d)?$/i.test(time),
      'QUANT_INTRADAY_UNSUPPORTED', `第 ${rowNumber} 行含日内时间。请先按交易日聚合为已收盘日线。`, { row: rowNumber });
    const date = parseIsoDate(rawDate) ?? (rawTable.format === 'xlsx' && typeof rawDate === 'number'
      ? parseIsoDate(decodeExcelDate(Math.floor(rawDate), rawTable.date1904)) : null);
    if (!date) { droppedRows++; incDrop(rawDate === null || String(rawDate).trim() === '' ? 'missing_date' : 'invalid_date'); continue; }
    // Excel may store a daily observation as a fractional serial. Never collapse distinct bars.
    if (rawTable.format === 'xlsx') {
      const key = `${mapped.symbol ? String(cells[mapped.symbol.index]).trim() : ''}\0${date}`;
      const fraction = typeof rawDate === 'number' ? rawDate % 1 : 0;
      check(!excelTimes.has(key) || excelTimes.get(key) === fraction, 'QUANT_INTRADAY_UNSUPPORTED',
        `第 ${rowNumber} 行含同一交易日的多个时点，请先聚合为日线。`, { row: rowNumber, date });
      excelTimes.set(key, fraction);
    }

    if (isWide) {
      const values = {};
      let validCount = 0;
      for (const col of extraCols) {
        const parsed = parseNullableNumber(cells[col.index]);
        if (parsed.invalid) incInvalid(col.header);
        if (inputMatrixKind === 'price' && parsed.value !== null) {
          check(parsed.value > 0, 'INVALID_QUANT_FILE', `宽表的价格/净值必须大于 0（第 ${rowNumber} 行，${col.header}）。`, {
            row: rowNumber, column: col.header,
          });
        }
        values[col.header] = parsed.value;
        if (parsed.value !== null) validCount++;
      }
      if (validCount === 0) { droppedRows++; incDrop('all_asset_values_missing'); continue; }
      const prev = lastDateByKey.get('__wide__');
      if (prev && date < prev) outOfOrderRows++;
      lastDateByKey.set('__wide__', date);
      if (seenKeys.has(date)) { duplicateRows++; continue; }
      seenKeys.set(date, true);
      rawRecords.push({ rowNumber, date, values });
      continue;
    }

    const symbol = mapped.symbol ? String(cells[mapped.symbol.index] ?? '').trim() : 'ASSET';
    if (mapped.symbol && !symbol) { droppedRows++; incDrop('missing_symbol'); continue; }

    const readNum = (field) => {
      if (!mapped[field]) return null;
      const p = parseNullableNumber(cells[mapped[field].index]);
      if (p.invalid) incInvalid(mapped[field].header);
      return p.value;
    };

    const open = readNum('open');
    const high = readNum('high');
    const low = readNum('low');
    const close = readNum('close');
    const volume = readNum('volume');
    const ret = readNum('return');
    const benchmark = readNum('benchmark');
    const sector = mapped.sector ? (String(cells[mapped.sector.index] ?? '').trim() || null) : null;

    if (close === null && ret === null) { droppedRows++; incDrop('missing_price_and_return'); continue; }
    if (close !== null && close <= 0) { droppedRows++; incDrop('non_positive_price'); continue; }

    const key = `${symbol}\0${date}`;
    const prevDate = lastDateByKey.get(symbol);
    if (prevDate && date < prevDate) outOfOrderRows++;
    lastDateByKey.set(symbol, date);
    if (seenKeys.has(key)) { duplicateRows++; continue; }
    seenKeys.set(key, true);

    if (volume === 0) zeroVolumeRows++;

    const extras = {};
    for (const col of extraCols) {
      const p = parseNullableNumber(cells[col.index]);
      if (p.invalid) incInvalid(col.header);
      extras[col.header] = p.value;
    }
    rawRecords.push({ rowNumber, date, symbol, open, high, low, close, volume, ret, benchmark, sector, extras });
  }

  check(rawRecords.length >= 2, 'INSUFFICIENT_OBSERVATIONS', '有效观测行不足（至少需要 2 条有效日期记录）。', { totalRows, droppedRows, duplicateRows });

  // Deterministic chronological sort (and symbol tie-breaker).
  if (isWide) {
    rawRecords.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.rowNumber - b.rowNumber));
  } else {
    rawRecords.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : a.rowNumber - b.rowNumber));
  }

  const uniqueDates = [...new Set(rawRecords.map(r => r.date))].sort();
  const freq = inferFrequency(uniqueDates, args);
  if (freq.inferredFrequency === 'irregular') {
    warnings.push(`日期间隔不规则（中位间隔 ${freq.medianCalendarDayGap} 天），当前按 annualizationFactor=${freq.annualizationFactor} 计算；可显式指定 annualizationFactor。`);
  }
  if (outOfOrderRows > 0) warnings.push(`原表存在 ${outOfOrderRows} 行日期乱序，已按时间升序确定性重排。`);
  if (duplicateRows > 0) warnings.push(`原表存在 ${duplicateRows} 行重复 (日期/标的) 键，已保留首次有效记录并计入对账。`);
  if (zeroVolumeRows > 0) warnings.push(`检测到 ${zeroVolumeRows} 行零成交量记录（可能停牌或无流动性），回测/因子评估需关注流动性风险。`);

  // Detect potential unadjusted split jumps & compute simple returns when missing.
  const splitJumpWarnings = [];
  const matrixValueKind = inputMatrixKind === 'price' ? 'price_converted_to_return' : inputMatrixKind ?? null;
  let wideReturns = null;
  let wideAssetNames = null;
  let symbols = [];

  if (isWide) {
    wideAssetNames = extraCols.map(c => c.header);
    if (inputMatrixKind === 'price') {
      wideReturns = [];
      for (let i = 1; i < rawRecords.length; i++) {
        const prev = rawRecords[i - 1], curr = rawRecords[i];
        const row = { date: curr.date, values: {} };
        for (const name of wideAssetNames) {
          const p0 = prev.values[name], p1 = curr.values[name];
          const r = p0 !== null && p1 !== null ? p1 / p0 - 1 : null;
          if (r !== null && Math.abs(r) > 0.45 && splitJumpWarnings.length < 20) {
            splitJumpWarnings.push({ symbol: name, date: curr.date, prevDate: prev.date, prevClose: p0, close: p1, pctChange: round(r, 4) });
          }
          row.values[name] = r;
        }
        wideReturns.push(row);
      }
    } else if (inputMatrixKind === 'return') {
      wideReturns = rawRecords;
    } else {
      warnings.push('宽表单位未确认；请先核对数据来源，再用 matrixValueKind 明确指定 price（价格/净值）或 return（收益率）。');
    }
    symbols = wideAssetNames.slice();
  } else {
    const bySymbol = new Map();
    for (const rec of rawRecords) {
      if (!bySymbol.has(rec.symbol)) bySymbol.set(rec.symbol, []);
      bySymbol.get(rec.symbol).push(rec);
    }
    symbols = [...bySymbol.keys()].sort();
    for (const sym of symbols) {
      const series = bySymbol.get(sym);
      for (let i = 0; i < series.length; i++) {
        const curr = series[i];
        const prev = i > 0 ? series[i - 1] : null;
        if (curr.ret === null && prev && prev.close !== null && curr.close !== null) {
          curr.ret = curr.close / prev.close - 1;
        }
        if (!schema.priceIsAdjusted && prev && prev.close !== null && curr.close !== null) {
          const jump = curr.close / prev.close - 1;
          if (Math.abs(jump) > 0.45 && splitJumpWarnings.length < 20) {
            splitJumpWarnings.push({ symbol: sym, date: curr.date, prevDate: prev.date, prevClose: prev.close, close: curr.close, pctChange: round(jump, 4) });
          }
        }
      }
    }
    if (splitJumpWarnings.length > 0) {
      warnings.push(`检测到 ${splitJumpWarnings.length} 处单期涨跌幅超过 45% 的未复权疑似除权/拆股跳空（未自动改写原价，请核实是否需使用复权价）。`);
    }
  }

  // Compute missing rates for mapped columns over valid records.
  const missingRates = {};
  if (isWide) {
    for (const name of wideAssetNames) {
      const miss = rawRecords.filter(r => r.values[name] === null).length;
      missingRates[name] = round(miss / rawRecords.length, 4);
    }
  } else {
    for (const field of ['open', 'high', 'low', 'close', 'volume', 'return', 'benchmark', 'sector']) {
      if (!mapped[field]) continue;
      const prop = field === 'return' ? 'ret' : field;
      const miss = rawRecords.filter(r => r[prop] === null).length;
      missingRates[mapped[field].header] = round(miss / rawRecords.length, 4);
    }
    for (const col of extraCols) {
      const miss = rawRecords.filter(r => r.extras[col.header] === null).length;
      missingRates[col.header] = round(miss / rawRecords.length, 4);
    }
  }

  const rowAudit = {
    totalRows,
    validRows: rawRecords.length,
    duplicateRows,
    droppedRows,
    dropReasons,
  };

  const samples = rawRecords.slice(0, 10).map(r => (
    isWide ? { date: r.date, ...r.values } : {
      date: r.date,
      ...(mapped.symbol ? { symbol: r.symbol } : {}),
      ...(mapped.open ? { open: r.open } : {}),
      ...(mapped.close ? { close: r.close } : {}),
      ...(mapped.volume ? { volume: r.volume } : {}),
      ...(r.ret !== null ? { return: round(r.ret, 6) } : {}),
      ...(mapped.sector ? { sector: r.sector } : {}),
    }
  ));

  const profile = {
    source: { fileId: meta.fileId, filename: meta.filename, sha256: meta.sha256, version: meta.version },
    format: rawTable.format,
    sheets: rawTable.sheets,
    selectedSheet: rawTable.selectedSheet,
    detectedDatasetKind,
    matrixValueKind,
    mappedColumns: schema.mappedColumns,
    headers,
    priceIsAdjusted: schema.priceIsAdjusted,
    detectedCurrency: schema.detectedCurrency,
    symbolCount: symbols.length,
    symbols: symbols.slice(0, 30),
    candidateFactorColumns: schema.candidateFactorColumns,
    signalCandidates: schema.signalCandidates,
    suspectedLookaheadColumns: schema.suspectedLookaheadColumns,
    dateRange: { start: uniqueDates[0], end: uniqueDates[uniqueDates.length - 1], uniqueDates: uniqueDates.length },
    frequency: freq,
    rowAudit,
    dataAudit: {
      outOfOrderRows,
      duplicateKeys: duplicateRows,
      zeroVolumeRows,
      splitJumpCount: splitJumpWarnings.length,
      splitJumpWarnings,
      invalidCells,
      missingRates,
    },
    warnings,
    samples,
  };

  return { profile, schema, records: rawRecords, uniqueDates, symbols, isWide, wideReturns, wideAssetNames };
}
