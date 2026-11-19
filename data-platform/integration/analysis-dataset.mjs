import { createHash } from 'node:crypto';

const fail = (message, code = 'INVALID_ANALYSIS_DATASET') => Object.assign(new Error(message), { code, status:400 });

/** Convert a public analysis export. Never read a component's private state. */
export function sharedDatasetPayload(projectId, dataset) {
  if (!dataset?.id || !Number.isInteger(dataset.datasetVersion) || !Array.isArray(dataset.fields) || !Array.isArray(dataset.rows)) throw fail('分析数据导出不完整');
  const columns = dataset.fields.map(field => {
    const values = dataset.rows.map(row => row[field.fid]).filter(value => value !== null && value !== undefined);
    const inferred = values.length && values.every(value => typeof value === 'boolean') ? 'boolean'
      : field.semanticType === 'quantitative' ? 'number' : field.semanticType === 'temporal' ? 'date' : 'text';
    return { name:field.name || field.fid, type:field.dataType ?? inferred, sourceFieldId:field.fid };
  });
  if (new Set(columns.map(column => column.name)).size !== columns.length) throw fail('存在重复的显示列名；请先明确字段名称，未覆盖任何列');
  const rows = dataset.rows.map(row => Object.fromEntries(columns.map(column => [column.name, row[column.sourceFieldId] ?? null])));
  const contentSha256 = createHash('sha256').update(JSON.stringify({ columns, rows })).digest('hex');
  const identity = `${projectId}:${dataset.id}:${dataset.datasetVersion}:${contentSha256}`;
  return {
    workspaceId:projectId, name:dataset.name, columns, rows,
    operationId:`analysis-shared:${createHash('sha256').update(identity).digest('hex')}`,
    source:{ kind:'analysis-snapshot', projectId, datasetId:dataset.id, datasetVersion:dataset.datasetVersion, contentSha256 },
  };
}

export async function registerAnalysisDataset({ analysis, shared, projectId, datasetId, datasetVersion }) {
  const { dataset } = await analysis.call('export', { projectId, datasetId });
  if (dataset.datasetVersion !== datasetVersion) throw fail('分析数据版本已变化，请重新读取后登记', 'DATASET_VERSION_CONFLICT');
  return shared.ingestDataset(sharedDatasetPayload(projectId, dataset));
}
