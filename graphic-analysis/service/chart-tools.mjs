import { check } from '../../analysis-contracts/index.mjs';

export function datasetDrafts(service, projectId, datasetId) {
  return [...service.views.values()].filter(v => v.projectId === projectId && v.datasetId === datasetId && (v.dirty || v.pendingInput)).map(v => v.id);
}
export async function readChartData(service, dataset, args, { maximum = 100000 } = {}) {
  service.version(dataset, args.expectedRevision);
  check(args.datasetVersion === undefined || args.datasetVersion === dataset.datasetVersion, 'DATASET_VERSION_CONFLICT', '数据版本不匹配', {}, 409);
  const entry = dataset.charts.find(c => c.chart.visId === args.chartId);
  check(entry, 'CHART_NOT_FOUND', '图表不存在', {}, 404);
  const drafts = datasetDrafts(service, args.projectId, dataset.id);
  check(!drafts.length, 'DRAFT_CONFLICT', '当前数据集有未完成或未保存的图表编辑，请先保存再读取或导出当前图表', { viewIds: drafts }, 409);
  const result = await service.engine.chartData(dataset.rows, entry.chart, { limit: Math.min(args.limit ?? maximum, maximum), offset: args.offset ?? 0 });
  return { datasetId: dataset.id, datasetVersion: dataset.datasetVersion, chartId: entry.chart.visId, chartName: entry.chart.name, revision: dataset.revision, basedOn: 'saved', ...result };
}
export async function validateChart(service, dataset, args) {
  service.version(dataset, args.expectedRevision);
  let entry;
  if (args.spec !== undefined) entry = service.chartOperation(() => service.engine.createChart(args.spec, dataset.fields, 'preview'));
  else {
    const current = dataset.charts.find(c => c.chart.visId === args.chartId);
    check(current, 'CHART_NOT_FOUND', '图表不存在', {}, 404);
    entry = service.chartOperation(() => service.engine.updateChart(current.history, args.changes, dataset.fields));
  }
  service.chartOperation(() => service.engine.validateHistory(entry.history));
  const result = await service.engine.chartData(dataset.rows, entry.chart, { limit: 20, offset: 0 });
  return { valid: true, readOnly: true, datasetId: dataset.id, datasetVersion: dataset.datasetVersion, revision: dataset.revision, basedOn: 'saved', hasUncommittedEdits: datasetDrafts(service, args.projectId, dataset.id).length > 0, preview: result, note: '预检查未保存图表；正式提交仍需草稿协调和版本检查。' };
}
