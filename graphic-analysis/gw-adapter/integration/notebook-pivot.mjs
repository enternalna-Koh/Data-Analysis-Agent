/** Notebook view operations use GW's public, undoable store methods. */
export const isRawTableChart = chart => chart?.config?.geoms?.[0] === 'table' && chart.config.defaultAggregated === false;
export const isPivotChart = chart => chart?.config?.geoms?.[0] === 'table' && !isRawTableChart(chart);
export const notebookViewKind = (chart, dataPreview = false) => dataPreview || isRawTableChart(chart) ? 'data' : isPivotChart(chart) ? 'pivot' : 'chart';
/** Keep encoded column order, including measures interleaved with dimensions. */
export function notebookTableColumns(fields, aggregated, measureKey, columnOrder = []) {
  const seen = new Set();
  const ordered = columnOrder.length ? [...fields].sort((a,b) => {
    const position = field => { const index=columnOrder.indexOf(field.fid);return index<0?Infinity:index; };
    return position(a)-position(b);
  }) : fields;
  return ordered.flatMap(field => {
    const key = aggregated && field.analyticType === 'measure' ? measureKey(field.fid, field.aggName) : field.fid;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ key, label: field.name ?? field.fid }];
  });
}
const copy = value => JSON.parse(JSON.stringify(value));
const unique = fields => fields.filter((field, index) => fields.findIndex(other => other.fid === field.fid && other.aggName === field.aggName) === index);

export function toNotebookPivot(chart) {
  const next = copy(chart), enc = next.encodings;
  const dimensions = fields => fields.filter(field => field.analyticType === 'dimension');
  let rows = dimensions(enc.rows), columns = dimensions(enc.columns);
  if (!rows.length) { rows = columns; columns = []; }
  if (!rows.length && !columns.length && chart.config.geoms[0] === 'arc') rows = dimensions(enc.color);
  const measures = unique([...enc.rows, ...enc.columns, ...(chart.config.geoms[0] === 'arc' ? enc.theta : [])]
    .filter(field => field.analyticType === 'measure')
    .map(field => field.fid === 'gw_count_fid' ? { ...field, aggName: 'sum' } : field));
  // A chart's Top N must never truncate a new cross-tab. The source chart is kept separately.
  next.config = { ...next.config, geoms: ['table'], coordSystem: 'generic', defaultAggregated: true, limit: -1 };
  next.encodings = { ...enc, rows, columns: [...columns, ...measures] };
  return next;
}

export function selectNotebookView(store, kind, { preferredId, forceNew = false } = {}) {
  if (!['chart', 'pivot'].includes(kind)) throw new Error('Unknown Notebook view');
  const matches = chart => kind === 'pivot' ? isPivotChart(chart) : chart.config.geoms[0] !== 'table';
  const charts = store.exportCode();
  if (!forceNew) {
    if (matches(store.currentVis)) return store.currentVis.visId;
    let index = charts.findIndex(chart => chart.visId === preferredId && matches(chart));
    if (index < 0) index = charts.findIndex(matches);
    if (index >= 0) { store.selectVisualization(index); return store.currentVis.visId; }
  }
  store.duplicateVisualization(store.visIndex);
  const next = kind === 'pivot' ? toNotebookPivot(store.currentVis) : copy(store.currentVis);
  next.name = kind === 'pivot' ? '新透视表' : '新图表';
  if (kind === 'chart') next.config = { ...next.config, geoms: ['bar'], coordSystem: 'generic' };
  store.applyChart(next);
  return store.currentVis.visId;
}

/** Retain native indexes: dimensions and measures can be interleaved in imported charts. */
export function pivotEntries(encodings, role) {
  const channels = role === 'metrics' ? ['rows', 'columns'] : [role];
  const type = role === 'metrics' ? 'measure' : 'dimension';
  return channels.flatMap(channel => encodings[channel].map((field, index) => ({ field, channel, index })).filter(entry => entry.field.analyticType === type));
}

export function movePivotEntry(store, role, position, delta) {
  const entries = pivotEntries(store.currentEncodings, role), from = entries[position], to = entries[position + delta];
  if (!from || !to || from.channel !== to.channel) return false;
  store.reorderField(from.channel, from.index, to.index);
  return true;
}

export function movePivotMetrics(store, axis) {
  if (!['rows', 'columns'].includes(axis)) throw new Error('Unknown metric axis');
  const next = copy(store.currentVis), enc = next.encodings;
  const metrics = pivotEntries(enc, 'metrics').map(entry => entry.field);
  enc.rows = enc.rows.filter(field => field.analyticType !== 'measure');
  enc.columns = enc.columns.filter(field => field.analyticType !== 'measure');
  enc[axis].push(...metrics);
  store.applyChart(next);
}
