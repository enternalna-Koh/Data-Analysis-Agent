import {pivotAsTable} from '../../../packages/table-sdk/modules/pivot/model.mjs';
/** A new field configuration can arrive before GW's asynchronous model does. */
export function pivotFieldSignature(rows, columns, defaultAggregated) {
  const fields = values => values.map(field => [field.fid, field.analyticType, field.aggName, field.computed, field.expression]);
  return JSON.stringify([fields(rows), fields(columns), defaultAggregated]);
}

export function pivotModelMatchesFields(model, rows, columns, measureKey) {
  if (!model || !Array.isArray(model.metric)) return false;
  const leaves = node => node.children.length && !node.isCollapsed ? node.children.reduce((sum, child) => sum + leaves(child), 0) : 1;
  const matches = (root, fields) => {
    const dimensions = fields.filter(field => field.analyticType === 'dimension');
    if (!root || root.height !== dimensions.length) return false;
    const visit = node => Array.isArray(node.path) && node.path.every((item, index) => item.key === dimensions[index]?.fid) &&
      Array.isArray(node.children) && node.children.every(visit);
    return visit(root);
  };
  if (!matches(model.leftTree, rows) || !matches(model.topTree, columns)) return false;
  const keys = [...rows, ...columns].filter(field => field.analyticType === 'measure').map(measureKey);
  return model.metric.length === leaves(model.leftTree) && model.metric.every(row => Array.isArray(row) && row.length === leaves(model.topTree) &&
    row.every(cell => cell == null || keys.every(key => Object.hasOwn(cell, key))));
}

export function pivotPresentationReady({ model, rows, columns, defaultAggregated, loading }, previous, measureKey) {
  const signature = pivotFieldSignature(rows, columns, defaultAggregated);
  return !loading && !(previous?.model === model && previous.signature !== signature) && pivotModelMatchesFields(model, rows, columns, measureKey);
}

export function pivotHeaderLabel(node, formatValue = value => String(value)) {
  if (node.kind !== 'summary') return formatValue(node.value, node.fieldKey);
  const parent = node.path?.at(-1);
  return parent ? `${formatValue(parent.value, parent.key)} 小计` : '总计';
}

export function pivotMeasureLabel(field, defaultAggregated, formatAggregate) {
  if (defaultAggregated && field.fid === 'gw_count_fid' && field.aggName === 'sum') return '记录数';
  return defaultAggregated ? formatAggregate(field.name, field.aggName) : field.name;
}

/** Convert the agreed GW display model into the SDK's generic header/matrix contract.
 * No queries or aggregation. IDs preserve typed paths, even when labels are identical.
 */
export function pivotSnapshot({ model, rows, columns, enableCollapse, formatDimension, measureLabel, cellValue, rawCellValue, theme }) {
  const toggles = { row: new Map(), column: new Map() };
  const paths = { row: new Map(), column: new Map() };
  function axisTree(root, fields, axis) {
    const dimensions = fields.filter(f => f.analyticType === 'dimension');
    const measures = fields.filter(f => f.analyticType === 'measure');
    const levels = [...dimensions.map(f => f.name), ...(measures.length ? ['指标'] : [])];
    if (!levels.length) levels.push('值');
    const remember = (id,path) => { if(Array.isArray(path)) paths[axis].set(id,path.map(item=>({...item}))); };
    const measureNodes = (parentId,path) => measures.map((f, i) => {const id=`${parentId}:measure:${i}`;remember(id,path);return {id,label:measureLabel(f)};});
    function nodeView(node, depth) {
      const id = `${axis}:${node.uniqueKey}`;
      const leaf = node.isCollapsed || !node.children.length;
      const item = { id, label: formatDimension(node, dimensions[depth]), span: leaf ? dimensions.length - depth : 1 };
      remember(id,node.path);
      if (enableCollapse && node.kind === 'value' && node.height > 0) { item.expanded = !node.isCollapsed; toggles[axis].set(id, node); }
      if (!leaf) item.children = node.children.map(child => nodeView(child, depth + 1));
      else if (measures.length) item.children = measureNodes(id,node.path);
      return item;
    }
    const headers = dimensions.length ? root.children.map(node => nodeView(node, 0))
      : measures.length ? measureNodes(`${axis}:root`,[]) : [{ id: `${axis}:value`, label: '值' }];
    if(!dimensions.length&&!measures.length)remember(`${axis}:value`,[]);
    return { levels, headers, measures };
  }
  const row = axisTree(model.leftTree, rows, 'row'), column = axisTree(model.topTree, columns, 'column');
  const matrix = format => model.metric.flatMap(cells => (row.measures.length ? row.measures : [null]).map(rm =>
    cells.flatMap(cell => (column.measures.length ? column.measures : [null]).map(cm => {
      const record = cell ?? {};
      if (rm && cm) return `${format(record, rm)} , ${format(record, cm)}`;
      if (rm || cm) return format(record, rm ?? cm);
      return 'True'; // Preserve GW's existing dimension-only table behavior.
    }))));
  const values=matrix(cellValue);
  return { snapshot: { rowLevels: row.levels, columnLevels: column.levels, rowHeaders: row.headers, columnHeaders: column.headers, values, theme, label: 'GW 透视表', scopeLabel: '当前汇总结果' }, toggles, paths, rawValues:rawCellValue?matrix(rawCellValue):undefined };
}
/** Every precomputed matrix row, not the viewport. Numeric cells remain numeric. */
export function pivotSummaryTable({snapshot,rawValues}) {
  const flat=pivotAsTable(snapshot);
  if(!Array.isArray(rawValues)||rawValues.length!==flat.rows.length||rawValues.some((row,i)=>row.length!==snapshot.values[i].length))throw new Error('无法确认完整汇总矩阵。');
  return {columns:flat.columns.map(column=>{
    if(!column.key.startsWith('v'))return {...column,type:'text'};
    const index=Number(column.key.slice(1)),values=rawValues.map(row=>row[index]).filter(value=>value!=null);
    return {...column,type:values.length&&values.every(value=>typeof value==='number')?'number':'text'};
  }),rows:flat.rows.map((row,index)=>({...row,...Object.fromEntries(rawValues[index].map((value,col)=>[`v${col}`,value??null]))}))};
}
