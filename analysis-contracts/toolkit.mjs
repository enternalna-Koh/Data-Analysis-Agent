import { chartSpecSchema, chartChangesSchema, querySchema, validatePayload } from './operations.mjs';
import { sheetOptionsSchema, exportOptionsSchema, FILE_LIMITS } from './files.mjs';
import { validate, contractError } from './schema.mjs';

const id = description => ({ type: 'string', minLength: 1, description });
const revision = { type: 'integer', minimum: 1, description: '最新保存的图表集合 revision；读取前必须核对版本。' };
export const pageSchema = {
  limit: { type: 'integer', minimum: 1, maximum: 100000, description: '返回条数；DSH 工具最多 500 行。' },
  offset: { type: 'integer', minimum: 0, maximum: 100000, description: '结果偏移，从 0 开始；翻页沿用同一版本。' },
};
export const toolkitSchemas = {
  capabilities: { type: 'object', additionalProperties: false, properties: { topic: { type: 'string', enum: ['overview','charts','query','files'], description: '默认 overview；其他主题返回对应共享参数结构与示例。' } } },
  'chart.validate': { type: 'object', additionalProperties: false, required: ['datasetId','expectedRevision'], properties: {
    datasetId: id('数据集 ID'), expectedRevision: revision,
    spec: chartSpecSchema, chartId: id('预检查修改时指定目标图表'), changes: chartChangesSchema,
  } },
  'chart.data': { type: 'object', additionalProperties: false, required: ['datasetId','chartId','expectedRevision'], properties: {
    datasetId: id('数据集 ID'), chartId: id('已保存图表 ID'), expectedRevision: revision,
    datasetVersion: { type: 'integer', minimum: 1 }, ...pageSchema,
  } },
};
export function validateToolkit(method, args) {
  const schema = toolkitSchemas[method];
  if (!schema) return;
  const { projectId, ...input } = args;
  validate(schema, input, method, 'INVALID_ARGUMENT');
  if (method === 'chart.validate') {
    if (input.spec !== undefined && input.changes === undefined && input.chartId === undefined) validatePayload('create', input);
    else if (input.spec === undefined && input.changes !== undefined && input.chartId !== undefined) validatePayload('update', input);
    else throw contractError('INVALID_CHART','chart.validate','创建只传 spec；修改传 chartId 和 changes，不能混用',input);
  }
}
export function capabilities(topic = 'overview') {
  const common = {
    apiVersion: 1, toolkitVersion: 2,
    operations: ['analysis_capabilities','analysis_list_files','analysis_preview_file','analysis_import','analysis_inspect','analysis_query','analysis_validate_chart','analysis_create_chart','analysis_update_chart','analysis_chart_data','analysis_get_state','analysis_open','analysis_export'],
    note: '这是已安装接口能力；当前 Agent 可调用的工具仍由其角色权限决定。',
    limits: { modelRows: 500, queryRows: 100000, importBytes: FILE_LIMITS.bytes, excelRows: FILE_LIMITS.rows, fileTtlMinutes: 30, projectFilesPersistent:true },
    rules: ['先 inspect 获取真实字段 ID。','图表预检查不保存、不锁定版本、不证明页面已经渲染。','chart.data / scope=chart 读取指定保存版本，发现草稿时拒绝，不能代替显示回执。','查询返回 hasMore / nextOffset；不可把预览当全量。','Excel 不计算公式；图表导出为计算结果表，不是 Excel 原生图表。'],
  };
  if (topic === 'charts') return { ...common, schemas: { create: chartSpecSchema, update: chartChangesSchema, validate: toolkitSchemas['chart.validate'], data: toolkitSchemas['chart.data'] } };
  if (topic === 'query') return { ...common, schema: querySchema };
  if (topic === 'files') return { ...common, schemas: { options: sheetOptionsSchema, export: exportOptionsSchema } };
  return common;
}
