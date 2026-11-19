import { check } from '../../analysis-contracts/index.mjs';
import { FILE_LIMITS, validateSheetOptions } from '../../analysis-contracts/files.mjs';

// Input cells are ordinary { value, text, kind, formula, missingFormula, error } records.
export function normalizeSheet(matrix, options = {}, { preview = false } = {}) {
  validateSheetOptions(options);
  const headerIndex = (options.headerRow ?? 1) - 1;
  const width = matrix.reduce((n, row) => Math.max(n, row.length), 0);
  check(width > 0 && width <= FILE_LIMITS.columns, 'INVALID_DATA', '工作表应包含 1 到 256 列');
  check(matrix.length - headerIndex - 1 <= FILE_LIMITS.rows, 'ROW_LIMIT', '工作表超过 100000 行，请拆分后导入');
  check(matrix.length * width <= FILE_LIMITS.cells, 'CELL_LIMIT', '工作表超过 200 万个单元格，请缩小数据范围');
  check(headerIndex < matrix.length, 'INVALID_HEADER', '所选表头行不在数据范围内');
  const warnings = [];
  const seen = new Set();
  const names = Array.from({ length: width }, (_, i) => {
    const base = String(matrix[headerIndex]?.[i]?.text ?? matrix[headerIndex]?.[i]?.value ?? '').trim() || `列${i + 1}`;
    let name = base, suffix = 2;
    while (seen.has(name)) name = `${base}_${suffix++}`;
    seen.add(name); if (name !== base) warnings.push(`重复表头 ${base} 已重命名为 ${name}`);
    return name;
  });
  const source = matrix.slice(headerIndex + 1).map((cells, i) => ({ cells, row: headerIndex + i + 2 })).filter(({cells}) => cells.some(c => c && (c.value !== null && c.value !== undefined && c.value !== '' || c.formula || c.error)));
  check(source.length > 0, 'EMPTY_SHEET', '所选表头下没有数据');
  const overrides = new Map((options.columnTypes ?? []).map(c => [c.column - 1, c.type]));
  for (const column of overrides.keys()) check(column < width, 'INVALID_FILE_OPTIONS', `第 ${column + 1} 列不存在`);
  const columns = names.map((name, i) => {
    const kinds = new Set(source.map(r => r.cells[i]).filter(c => c && c.value !== null && c.value !== undefined && c.value !== '').map(c => c.kind));
    return { name, type: overrides.get(i) ?? (kinds.size === 1 ? [...kinds][0] : 'text') ?? 'text', column: i + 1 };
  });
  let missing = 0, formulas = 0, errors = 0;
  const issues = [];
  const rows = source.map(({cells, row}) => Object.fromEntries(columns.map((column, i) => {
    const c = cells[i];
    if (c?.formula) formulas++;
    if (c?.missingFormula) { missing++; if (issues.length < 8) issues.push(`第 ${row} 行第 ${i + 1} 列公式缺少缓存结果`); }
    if (c?.error) { errors++; if (issues.length < 8) issues.push(`第 ${row} 行第 ${i + 1} 列包含 Excel 错误 ${c.text}`); }
    let value = c?.value ?? null;
    if (value === '') value = null;
    if (value !== null && !c?.error) {
      if (column.type === 'text') value = c.text ?? String(value);
      if (column.type === 'number') {
        const parsed = typeof value === 'number' ? value : typeof value === 'string' && /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(value.trim()) ? Number(value) : NaN;
        check(Number.isFinite(parsed) && !(Number.isInteger(parsed) && !Number.isSafeInteger(parsed)), 'TYPE_CONFLICT', `第 ${row} 行「${column.name}」不能安全转换为数值，请选择文本类型`); value = parsed;
      }
      if (column.type === 'boolean' && typeof value !== 'boolean') {
        check(/^(true|false)$/i.test(String(value)), 'TYPE_CONFLICT', `第 ${row} 行「${column.name}」不能转换为布尔值`); value = String(value).toLowerCase() === 'true';
      }
      if (column.type === 'date') check(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value) && Number.isFinite(Date.parse(value)), 'TYPE_CONFLICT', `第 ${row} 行「${column.name}」不是明确的日期`);
    }
    return [column.name, c?.error ? null : value];
  })));
  if (formulas) warnings.push(`包含 ${formulas} 个公式单元格，使用文件中已有的缓存结果，不重新计算；请确认源文件已在 Excel 中计算并保存。`);
  if (missing) warnings.push(`${missing} 个公式缺少缓存结果${options.missingFormula === 'blank' ? '，已按明确选择作为空值' : '，默认禁止导入'}`);
  if (errors) warnings.push(`${errors} 个单元格含 Excel 错误，需修正源文件后导入`);
  if (!preview) {
    check(!errors, 'EXCEL_CELL_ERROR', '存在 Excel 错误单元格', { issues });
    check(!missing || options.missingFormula === 'blank', 'FORMULA_RESULT_MISSING', '公式缺少缓存结果，请在 Excel 中计算保存，或明确选择 missingFormula=blank', { issues });
  }
  return { rows: preview ? rows.slice(0, FILE_LIMITS.previewRows) : rows, columnTypes: columns.map(({name,type}) => ({name,type})), columns, rowCount: rows.length, warnings, issues, canImport: !errors && (!missing || options.missingFormula === 'blank') };
}
