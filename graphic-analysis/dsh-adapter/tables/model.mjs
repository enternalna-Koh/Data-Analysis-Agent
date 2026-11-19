/** Native DSH ToolCallBlock -> application TableSnapshot, never infer a table from prose. */
export const tableToolNames = ['analysis_query', 'analysis_chart_data', 'analysis_inspect', 'analysis_preview_file', 'analysis_validate_chart'];
export const tableToolLabels = { analysis_query: '查询结果', analysis_chart_data: '图表数据', analysis_inspect: '数据概览', analysis_preview_file: '文件预览', analysis_validate_chart: '图表预检查' };

export function resultText(block) {
  return (block.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n');
}
export function toolTable(block, name) {
  if (block.kind !== 'tool-result' || block.isError || !tableToolNames.includes(name)) return null;
  let value;
  try { value = JSON.parse(resultText(block)); } catch { return null; }
  if (!value || typeof value !== 'object') return null;
  const data = name === 'analysis_validate_chart' ? value.preview : value;
  let rows = data?.rows, columns = data?.columns;
  if (name === 'analysis_inspect' && Array.isArray(value.fields)) {
    columns = [{ key: 'name', name: '字段' }, { key: 'type', name: '类型' }, { key: 'missing', name: '缺失数' }, { key: 'sample', name: '样例' }];
    rows = value.fields.map(f => ({ name: f.name ?? f.fid, type: f.dataType ?? f.semanticType, missing: f.missing, sample: f.sample }));
  }
  if (!Array.isArray(rows) || !rows.every(row => row && typeof row === 'object' && !Array.isArray(row))) return null;
  const keys = [...new Set(rows.flatMap(row => Object.keys(row)))];
  columns = Array.isArray(columns) ? columns.map(c => ({ key: c.key ?? c.name, label: c.name ?? c.key })) : keys.map(key => ({ key, label: key }));
  // Invalid structured metadata falls back to the original result rather than dropping a column.
  if (columns.some(c => typeof c.key !== 'string') || new Set(columns.map(c => c.key)).size !== columns.length) return null;
  for (const key of keys) if (!columns.some(c => c.key === key)) columns.push({ key, label: key });
  return {
    label: tableToolLabels[name], columns, rows, offset: data.offset ?? 0,
    scopeLabel: name === 'analysis_inspect' ? '字段信息；样例最多 5 行' : data.hasMore ? '本次返回，后面还有数据' : name === 'analysis_preview_file' || name === 'analysis_validate_chart' ? '预览数据' : '本次查询结果',
  };
}
