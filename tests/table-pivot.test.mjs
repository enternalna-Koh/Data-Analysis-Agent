import test from 'node:test';
import assert from 'node:assert/strict';
import { pivotAsTable, validatePivot } from '../packages/table-sdk/modules/pivot/model.mjs';
import { pivotFieldSignature, pivotHeaderLabel, pivotMeasureLabel, pivotPresentationReady, pivotSnapshot } from '../graphic-analysis/gw-adapter/tables/pivot-model.mjs';
import { applyTableSnapshot } from '../graphic-analysis/table-host/view.mjs';
const dimension = name => ({ fid: name, name, analyticType: 'dimension' });
const measure = name => ({ fid: name, name, analyticType: 'measure', aggName: 'sum' });
const node = (id, value, children = [], rest = {}) => ({ kind: 'value', uniqueKey: id, value, height: children.length ? 1 : 0, children, isCollapsed: false, path: [{ key: 'd', value }], ...rest });
const root = children => node('root', 'root', children, { kind: 'root' });
const formatters = { formatDimension: n => String(n.value), measureLabel: f => `sum(${f.name})`, cellValue: (r, f) => r[f.fid] === undefined ? '--' : String(r[f.fid]) };

test('GW matrix projection keeps row and column measures in exact GW order without aggregation', () => {
  const model = { leftTree: root([node('n', 'North')]), topTree: root([node('s', 'Station')]), metric: [[{ a: 10, b: 0, c: 99, d: null }]] };
  const original = JSON.stringify(model);
  const { snapshot } = pivotSnapshot({ model, rows: [dimension('region'), measure('a'), measure('b')], columns: [dimension('station'), measure('c'), measure('d')], ...formatters });
  assert.deepEqual(snapshot.values, [['10 , 99', '10 , null'], ['0 , 99', '0 , null']]);
  assert.deepEqual(snapshot.rowLevels, ['region', '指标']);
  assert.equal(pivotAsTable(snapshot).rows.length, 2);
  assert.equal(JSON.stringify(model), original);
});

test('collapsed and summary headers keep their precomputed values and span remaining levels', () => {
  const branch = node('north', 'North', [node('line', 'Line A')], { isCollapsed: true });
  const total = node('total', 'root(total)', [], { kind: 'summary', height: 1, isCollapsed: true });
  const model = { leftTree: root([total, branch]), topTree: root([]), metric: [[{ avg: 12.75 }], [{ avg: 9.5 }]] };
  const { snapshot, toggles } = pivotSnapshot({ model, rows: [dimension('region'), dimension('line'), measure('avg')], columns: [], enableCollapse: true, ...formatters });
  assert.deepEqual(snapshot.values, [['12.75'], ['9.5']]);
  assert.equal(snapshot.rowHeaders[0].span, 2);
  assert.equal(snapshot.rowHeaders[1].expanded, false);
  assert.equal(toggles.row.size, 1);
  assert.equal(toggles.row.get('row:north'), branch);
  const flat = pivotAsTable(snapshot);
  assert.deepEqual(Object.values(flat.rows[1]), ['North', '', 'sum(avg)', '9.5']);
});

test('measure-only tables, missing combinations and typed-identical labels retain distinct cells', () => {
  const model = { leftTree: root([]), topTree: root([node('number0', 0), node('string0', '0')]), metric: [[{ a: 0 }, undefined]] };
  const { snapshot } = pivotSnapshot({ model, rows: [measure('a')], columns: [dimension('code')], ...formatters });
  validatePivot(snapshot);
  assert.deepEqual(snapshot.values, [['0', '--']]);
  assert.notEqual(snapshot.columnHeaders[0].id, snapshot.columnHeaders[1].id);
  assert.equal(snapshot.columnHeaders[0].label, snapshot.columnHeaders[1].label);
});

test('dimension-only and column-measure projections preserve the native display contract', () => {
  const model = { leftTree: root([node('a', 'A')]), topTree: root([]), metric: [[{ x: 5, y: false }]] };
  const only = pivotSnapshot({ model, rows: [dimension('line')], columns: [], ...formatters }).snapshot;
  assert.deepEqual(validatePivot(only).values, [['True']]);
  const col = pivotSnapshot({ model, rows: [dimension('line')], columns: [measure('x'), measure('y')], ...formatters }).snapshot;
  assert.deepEqual(validatePivot(col).values, [['5', 'false']]);
});

test('SDK rejects mismatched matrix sizes, duplicate IDs and invalid header spans', () => {
  const snapshot = { rowLevels: ['r'], columnLevels: ['c'], rowHeaders: [{ id: 'r', label: 'R' }], columnHeaders: [{ id: 'c', label: 'C' }], values: [[1]] };
  assert.equal(validatePivot(snapshot), snapshot);
  assert.throws(() => validatePivot({ ...snapshot, values: [[1, 2]] }), /matrix/);
  assert.throws(() => validatePivot({ ...snapshot, rowHeaders: [{ id: 'r', label: 'R', span: 2 }] }), /span/);
  assert.throws(() => validatePivot({ ...snapshot, rowHeaders: [...snapshot.rowHeaders, ...snapshot.rowHeaders] }), /unique/);
  assert.throws(() => validatePivot({ ...snapshot, rowLevels: ['a', 'b'] }), /final level/);
});

test('rapid field changes cannot pair the previous asynchronous model with new headers or measures', () => {
  const tree = (fid, value) => ({ kind: 'root', path: [], height: 1, isCollapsed: false, children: [
    { kind: 'value', path: [{ key: fid, value }], fieldKey: fid, value, height: 0, isCollapsed: false, children: [] },
  ] });
  const rows = [dimension('Station')], columns = [dimension('Line'), measure('DT')];
  const model = { leftTree: tree('Station', 'A'), topTree: tree('Line', '08'), metric: [[{ DT_sum: 20 }]] };
  const input = { model, rows, columns, defaultAggregated: true, loading: false }, key = field => `${field.fid}_${field.aggName}`;
  const previous = { model, signature: pivotFieldSignature(rows, columns, true) };
  assert.equal(pivotPresentationReady(input, null, key), true);
  assert.equal(pivotPresentationReady({ ...input, loading: true }, previous, key), false, 'Do not project even structurally valid stale values while querying');
  assert.equal(pivotPresentationReady({ ...input, rows: [dimension('Issue')] }, previous, key), false);
  assert.equal(pivotPresentationReady({ ...input, rows: [dimension('Station'), dimension('Issue')] }, null, key), false, 'Guard the first frame before loading becomes true');
  assert.equal(pivotPresentationReady({ ...input, columns: [...columns, measure('count')] }, previous, key), false);
  const changedExpression = [{ ...dimension('Station'), computed: true, expression: { op: 'expr', params: ['new'] } }];
  assert.equal(pivotPresentationReady({ ...input, rows: changedExpression }, previous, key), false, 'Same-shaped expressions still wait for a new model identity');
  const ready = { ...model, metric: [[{ DT_sum: 20, count_sum: 2 }]] };
  assert.equal(pivotPresentationReady({ ...input, model: ready, columns: [...columns, measure('count')] }, previous, key), true);
  assert.equal(pivotPresentationReady({ ...input, model: { ...model, metric: [[{ DT_sum: 20 }, { DT_sum: 30 }]] } }, previous, key), false, 'Matrix shape must match the actual header tree');
  assert.equal(pivotPresentationReady({ ...input, model: { ...model, metric: [[undefined]] } }, previous, key), true, 'A missing dimension combination remains an empty cell');
});

test('pivot captions rename only structural totals and sum of the system record measure', () => {
  assert.equal(pivotHeaderLabel({ kind: 'summary', path: [], value: 'root(total)' }), '总计');
  assert.equal(pivotHeaderLabel({ kind: 'summary', path: [{ key: 'Station', value: 'A' }], value: 'A(total)' }), 'A 小计');
  assert.equal(pivotHeaderLabel({ kind: 'value', fieldKey: 'Station', value: 'root(total)' }), 'root(total)', 'Do not rename actual business values by matching their text');
  const label = (name, agg) => `${agg}(${name})`, count = { ...measure('行数'), fid: 'gw_count_fid' };
  assert.equal(pivotMeasureLabel(count, true, label), '记录数');
  assert.equal(pivotMeasureLabel({ ...count, aggName: 'mean' }, true, label), 'mean(行数)');
  assert.equal(pivotMeasureLabel(measure('次数'), true, label), 'sum(次数)');
});

test('a rejected SDK update disposes its instance and the next valid snapshot recovers without retry', () => {
  const valid = { rowLevels: ['r'], columnLevels: ['c'], rowHeaders: [{ id: 'r', label: 'R' }], columnHeaders: [{ id: 'c', label: 'C' }], values: [[1]] };
  let created = 0, disposed = 0;
  const state = { handle: null, element: { style: { display: '' } }, options: { module: 'pivot' }, sdk: {
    createTable(element, snapshot) {
      assert.equal(element.style.display, '', 'Recovered SDK mounts into a measurable surface');
      validatePivot(snapshot); created++;
      return { update: validatePivot, dispose: () => disposed++ };
    },
  } };
  assert.equal(applyTableSnapshot(state, valid), true);
  assert.throws(() => applyTableSnapshot(state, { ...valid, values: [[1, 2]] }), /matrix/);
  assert.equal(disposed, 1); assert.equal(state.handle, null);
  assert.equal(state.element.style.display, 'none', 'Repeated failures leave only the fallback visible');
  state.element.style.display = 'none';
  assert.equal(applyTableSnapshot(state, { ...valid, values: [[99]] }), true);
  assert.equal(created, 2); assert.ok(state.handle);
  const failedInitial = { ...state, handle: null };
  assert.throws(() => applyTableSnapshot(failedInitial, { ...valid, values: [] }), /matrix/);
  assert.equal(failedInitial.handle, null);
  assert.equal(applyTableSnapshot(failedInitial, valid), true, 'Initial creation errors recover on the next valid snapshot too');
});
