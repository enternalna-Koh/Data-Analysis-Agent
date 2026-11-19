import * as XLSX from 'xlsx';
import { check } from '../../analysis-contracts/index.mjs';
import { FILE_LIMITS, validateSheetOptions } from '../../analysis-contracts/files.mjs';
import { normalizeSheet } from './normalize.mjs';

// This is the only production module importing SheetJS. All outputs use plain data.
function open(bytes, options) {
  check(bytes?.length && bytes.length <= FILE_LIMITS.bytes, 'FILE_TOO_LARGE', '文件不能为空且不能超过 12 MB');
  try { return XLSX.read(bytes, { type: 'array', cellFormula: true, cellNF: true, cellText: true, cellDates: false, sheetStubs: true, ...options }); }
  catch (error) { throw Object.assign(new Error(`无法读取 Excel 文件：${error.message}`), { code: 'INVALID_EXCEL', details: {} }); }
}
function cellValue(cell, date1904) {
  if (!cell) return null;
  const formula = Boolean(cell.f);
  const missingFormula = formula && (cell.v === undefined || cell.v === null || cell.t === 'z');
  let value = missingFormula ? null : cell.v ?? null;
  let kind = typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : 'text';
  let text = cell.w ?? (value === null ? '' : String(value));
  if (typeof value === 'number' && XLSX.SSF.is_date(cell.z ?? '')) {
    const d = XLSX.SSF.parse_date_code(value, { date1904 });
    check(d && d.y >= 1 && d.y <= 9999, 'INVALID_DATE', 'Excel 日期超出支持范围');
    const pad = (n, width = 2) => String(n).padStart(width, '0');
    const day = `${pad(d.y,4)}-${pad(d.m)}-${pad(d.d)}`;
    check(new Date(`${day}T00:00:00Z`).toISOString().slice(0,10) === day, 'INVALID_DATE', `Excel 包含不存在的日期 ${day}`);
    value = d.H || d.M || d.S || d.u ? `${day}T${pad(d.H)}:${pad(d.M)}:${pad(d.S)}${d.u ? '.' + pad(Math.round(d.u * 1000),3) : ''}` : day;
    text = value; kind = 'date';
  } else if (typeof value === 'number' && (Number.isInteger(value) && !Number.isSafeInteger(value) || /^0\d/.test(text))) {
    value = text; kind = 'text';
  }
  return { value, text, kind, formula, missingFormula, error: cell.t === 'e' && !missingFormula };
}
export function inspectWorkbook(bytes, options = {}) {
  validateSheetOptions(options);
  const catalog = open(bytes, { bookSheets: true, bookProps: true });
  check(catalog.SheetNames?.length > 0 && catalog.SheetNames.length <= 100, 'INVALID_EXCEL', '工作簿应包含 1 到 100 个工作表');
  const sheets = catalog.SheetNames.map(name => ({ name }));
  const selectedSheet = options.sheet ?? (sheets.length === 1 ? sheets[0].name : null);
  if (!selectedSheet) return { sheets, selectedSheet: null, requiresSheet: true, warnings: [], rows: [], columns: [] };
  return { sheets, selectedSheet, ...readSheet(bytes, { ...options, sheet: selectedSheet }, true) };
}
function readSheet(bytes, options, preview) {
  const book = open(bytes, { sheets: options.sheet, sheetRows: FILE_LIMITS.rows + 2 });
  check(book.SheetNames.includes(options.sheet), 'SHEET_NOT_FOUND', '工作表不存在', { sheets: book.SheetNames });
  const sheet = book.Sheets[options.sheet];
  check(sheet?.['!ref'], 'EMPTY_SHEET', '工作表为空');
  const range = XLSX.utils.decode_range(sheet['!fullref'] ?? sheet['!ref']);
  check(range.e.r < FILE_LIMITS.rows + 1 && range.e.c < FILE_LIMITS.columns, 'SHEET_LIMIT', '工作表范围超过 100001 行或 256 列，请整理源文件');
  check((range.e.r + 1) * (range.e.c + 1) <= FILE_LIMITS.cells, 'CELL_LIMIT', '工作表范围超过 200 万个单元格');
  const matrix = Array.from({length: range.e.r + 1}, (_, r) => Array.from({length: range.e.c + 1}, (_, c) => cellValue(sheet[XLSX.utils.encode_cell({r,c})], Boolean(book.Workbook?.WBProps?.date1904))));
  const result = normalizeSheet(matrix, options, { preview });
  if (sheet['!merges']?.length) result.warnings.unshift('存在合并单元格：只读取左上角的实际值，不自动向其他单元格填充。');
  return result;
}
export function importSheet(bytes, options = {}) {
  validateSheetOptions(options);
  const catalog = open(bytes, { bookSheets: true });
  const sheet = options.sheet ?? (catalog.SheetNames.length === 1 ? catalog.SheetNames[0] : null);
  check(sheet, 'SHEET_REQUIRED', '工作簿有多个工作表，请先预览并明确选择 sheet', { sheets: catalog.SheetNames });
  return { ...readSheet(bytes, { ...options, sheet }, false), selectedSheet: sheet };
}
export function exportWorkbook({ columns, rows, sheetName = '数据' }) {
  check(rows.length <= FILE_LIMITS.rows && columns.length > 0 && columns.length <= FILE_LIMITS.columns && rows.length * columns.length <= FILE_LIMITS.cells, 'EXPORT_LIMIT', '导出超过行数、列数或单元格限制；请缩小查询范围');
  check(sheetName.length <= 31 && !/[\\/\[\]*?:]/.test(sheetName), 'INVALID_SHEET_NAME', '工作表名称最多 31 个字符，不能包含 \\ / [ ] * ? :');
  const matrix = [columns.map(c => ({ t: 's', v: c.name })), ...rows.map(row => columns.map(c => {
    const value = row[c.key];
    if (value === null || value === undefined) return null;
    if (c.type === 'date' && typeof value === 'string') {
      const date = new Date(value.length === 10 ? `${value}T00:00:00Z` : /(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? value : `${value}Z`);
      check(Number.isFinite(date.getTime()), 'INVALID_DATE', `字段 ${c.name} 包含无效日期`);
      return { t: 'd', v: date, z: value.length === 10 ? 'yyyy-mm-dd' : 'yyyy-mm-dd hh:mm:ss' };
    }
    return { t: typeof value === 'number' ? 'n' : typeof value === 'boolean' ? 'b' : 's', v: typeof value === 'object' ? JSON.stringify(value) : value };
  }))];
  const sheet = XLSX.utils.aoa_to_sheet(matrix, { cellDates: true, UTC: true });
  sheet['!cols'] = columns.map(c => ({ wch: Math.min(40, Math.max(14, c.name.length * 2 + 2)) }));
  const book = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(book, sheet, sheetName);
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx', compression: true });
}
