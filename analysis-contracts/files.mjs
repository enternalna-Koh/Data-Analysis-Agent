import { check } from './index.mjs';
import { validate } from './schema.mjs';

// Plain-data boundary. No workbook, React, DSH or GW runtime types.
export const FILE_CONTRACT_VERSION = 1;
export const FILE_LIMITS = Object.freeze({ bytes: 12 * 1024 * 1024, rows: 100000, columns: 256, cells: 2000000, previewRows: 20, ttlMs: 30 * 60 * 1000 });
const str = description => ({ type: 'string', minLength: 1, description });
export const columnTypesSchema = { type: 'array', maxItems: 256, description: '按工作表列位置指定类型，column 从 1 开始。未指定列使用文件类型；编号建议 text。', items: { type: 'object', additionalProperties: false, required: ['column','type'], properties: { column: { type: 'integer', minimum: 1, maximum: 256 }, type: { type: 'string', enum: ['text','number','boolean','date'] } } } };
export const sheetOptionsSchema = { type: 'object', additionalProperties: false, properties: {
  sheet: str('工作表名称；多工作表时必须明确选择。'),
  headerRow: { type: 'integer', minimum: 1, maximum: 100001, description: '表头所在的 Excel 行号，从 1 开始，默认 1。' },
  columnTypes: columnTypesSchema,
  missingFormula: { type: 'string', enum: ['error','blank'], description: '公式缺少缓存结果时默认拒绝；blank 明确允许作为空值导入。不会重新计算公式。' }
} };
export const exportOptionsSchema = { type: 'object', additionalProperties: false, required: ['datasetId'], properties: {
  datasetId: str('已导入数据集 ID'),
  scope: { type: 'string', enum: ['dataset','query','chart'], description: 'dataset 导出完整数据集；query 按明确 workflow 导出完整结果；chart 导出已保存图表的计算结果，保留其数量限制。' },
  chartId: str('scope=chart 时指定图表 ID'),
  expectedRevision: { type: 'integer', minimum: 1, description: 'scope=chart 时必须传最新图表集合 revision' },
  filename: str('导出文件名，默认 数据集名称.xlsx。'),
  sheetName: str('Excel 工作表名称，默认 数据。'),
  query: { type: 'object', description: 'scope=query 时提供共享 GW workflow；导出完整结果，不接受分页 limit/offset。' },
  datasetVersion: { type: 'integer', minimum: 1 }
} };
export function validateSheetOptions(options = {}) {
  validate(sheetOptionsSchema, options, 'options', 'INVALID_FILE_OPTIONS');
  const columns = (options.columnTypes ?? []).map(c => c.column);
  check(new Set(columns).size === columns.length, 'INVALID_FILE_OPTIONS', '同一列不能重复指定类型');
  return options;
}
export function validateExportOptions(options) {
  validate(exportOptionsSchema, options, 'export', 'INVALID_EXPORT');
  check((options.scope === 'query') === Boolean(options.query), 'INVALID_EXPORT', 'query 仅在 scope=query 时提供，并且不能为空');
  if (options.scope === 'chart') check(Boolean(options.chartId) && Number.isSafeInteger(options.expectedRevision), 'INVALID_EXPORT', 'scope=chart 必须提供 chartId 和 expectedRevision');
  else check(options.chartId === undefined && options.expectedRevision === undefined, 'INVALID_EXPORT', 'chartId、expectedRevision 仅用于 scope=chart');
  return options;
}
