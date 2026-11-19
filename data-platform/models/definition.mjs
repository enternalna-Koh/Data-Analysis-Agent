import { requireDataset, requireWorkspace } from '../contracts/index.mjs';

export const aggregates = ['sum', 'avg', 'min', 'max', 'count'];
export function checkModel(condition, message, code = 'INVALID_MODEL', status = 400) {
  if (!condition) throw Object.assign(new Error(message), {code, status});
}
export function validateModel(input, schema) {
  checkModel(input && typeof input === 'object' && schema, '需要模型定义与有效数据来源');
  requireWorkspace(input.workspaceId); requireDataset(input.datasetId);
  checkModel(typeof input.name === 'string' && input.name.trim() && input.name.trim().length <= 120, '模型名称须为 1–120 字符');
  checkModel(typeof (input.description ?? '') === 'string' && (input.description ?? '').length <= 2000, '模型说明最多 2000 字符');
  checkModel(input.businessDefinitions===undefined||typeof input.businessDefinitions==='string'&&input.businessDefinitions.length<=2000&&!input.businessDefinitions.includes('\0'),'业务口径最多 2000 字符且不能含空字符');
  checkModel(Number.isInteger(input.datasetVersion) && input.datasetVersion > 0 && schema.version === input.datasetVersion, '需要固定的数据集版本');
  checkModel(schema.workspaceId === input.workspaceId || schema.workspaceId === 'default', '数据集不属于当前工作区', 'MODEL_SCOPE_MISMATCH', 403);
  const fields = new Map(schema.columns.map(c => [c.name, c]));
  checkModel(Array.isArray(input.dimensions) && input.dimensions.length <= 200, '最多选择 200 个维度');
  checkModel(Array.isArray(input.measures) && input.measures.length > 0 && input.measures.length <= 20, '需要 1–20 个指标');
  checkModel(input.dimensions.every(name => fields.has(name)), '维度字段不存在');
  const descriptions=input.dimensionDescriptions??{};
  checkModel(descriptions&&typeof descriptions==='object'&&!Array.isArray(descriptions),'字段说明须为对象');
  for(const [field,description] of Object.entries(descriptions)){
    checkModel(input.dimensions.includes(field),'字段说明引用了未选择的维度');
    checkModel(typeof description==='string'&&description.length<=2000&&!description.includes('\0'),'字段说明最多 2000 字符且不能含空字符');
  }
  const names = [...input.dimensions];
  const measures = input.measures.map(m => {
    checkModel(m && typeof m.name === 'string' && m.name.trim() && m.name.length <= 120, '指标名称须为 1–120 字符');
    checkModel(aggregates.includes(m.aggregate), '不支持此聚合方式');
    checkModel(m.aggregate === 'count' || fields.get(m.field)?.type === 'number', '求和、平均值、最小值和最大值需要数值字段');
    const name = m.name.trim(); names.push(name);
    checkModel(m.description===undefined||typeof m.description==='string'&&m.description.length<=2000&&!m.description.includes('\0'),'指标业务描述最多 2000 字符且不能含空字符');
    checkModel(m.unit===undefined||typeof m.unit==='string'&&m.unit.length<=80&&!m.unit.includes('\0'),'指标单位最多 80 字符且不能含空字符');
    return {name, aggregate:m.aggregate, ...(m.aggregate === 'count' ? {} : {field:m.field}),...(m.description===undefined?{}:{description:m.description}),...(m.unit===undefined?{}:{unit:m.unit})};
  });
  checkModel(new Set(names).size === names.length && names.every(name => !name.includes('\0')), '维度与指标名称不能重复或含空字符');
  checkModel(input.sourceSql===undefined||typeof input.sourceSql==='string'&&input.sourceSql.trim()&&input.sourceSql.length<=20000,'SQL 须为 1–20000 字符');
  return {name:input.name.trim(), description:(input.description ?? '').trim(),...(input.businessDefinitions===undefined?{}:{businessDefinitions:input.businessDefinitions}), datasetId:input.datasetId, datasetVersion:input.datasetVersion, ...(input.sourceSql===undefined?{}:{sourceSql:input.sourceSql.trim()}), dimensions:input.dimensions,...(Object.keys(descriptions).length?{dimensionDescriptions:{...descriptions}}:{}), measures};
}
