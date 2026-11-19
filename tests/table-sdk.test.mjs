import test from 'node:test';
import assert from 'node:assert/strict';
import { validateSnapshot, displayRows, engineRecords, loadedTsv } from '../packages/table-sdk/core/contracts.mjs';
import { toolTable } from '../graphic-analysis/dsh-adapter/tables/model.mjs';

test('table boundary preserves literal keys, identifiers, null, zero, booleans and nested values without changing source', () => {
  const row = Object.freeze({ 'a.b': '00123', empty: null, n: 0, active: false, range: Object.freeze([1, 2]), html: '<img src=x onerror=alert(1)>' });
  const snapshot = { columns: Object.keys(row).map(key => ({ key })), rows: [row], offset: 50 };
  assert.equal(validateSnapshot(snapshot), snapshot);
  const values = displayRows(snapshot);
  assert.deepEqual(values[0], ['00123', '—', '0', 'false', '[1,2]', '<img src=x onerror=alert(1)>']);
  const records = engineRecords(values, 50);
  assert.equal(records[0]._row, 51); assert.equal(records[0].c0, '00123');
  assert.equal(row['a.b'], '00123'); assert.equal(Object.keys(row).length, 6);
  assert.throws(() => validateSnapshot({ columns: [{ key: 'a' }, { key: 'a' }], rows: [] }), /unique/);
  assert.throws(() => validateSnapshot({ columns: [], rows: [null] }), /records/);
  const notebook={...snapshot,showRowNumbers:false,textAlign:'left',showToolbar:false,fitWidth:true};
  assert.equal(validateSnapshot(notebook),notebook);
  assert.deepEqual(displayRows(notebook),values,'display options never remove real fields or alter source values');
  assert.throws(()=>validateSnapshot({...snapshot,showRowNumbers:'false'}),/boolean/);
  assert.throws(()=>validateSnapshot({...snapshot,showToolbar:'false'}),/boolean/);
  assert.throws(()=>validateSnapshot({...snapshot,fitWidth:'true'}),/boolean/);
  assert.throws(()=>validateSnapshot({...snapshot,textAlign:'justify'}),/textAlign/);
});

test('copy contains only supplied page and correctly escapes cells', () => {
  assert.equal(loadedTsv([{ key: 'name', label: '名称' }], [['a\tb'], ['a"b']]), '名称\n"a\tb"\n"a""b"');
});

const result = (value, rest = {}) => ({ kind: 'tool-result', isError: false, content: [{ type: 'text', text: JSON.stringify(value) }], ...rest });
test('DSH renders successful structured results with scope, complete column union and immutable historical values', () => {
  const output = result({ rows: [{ a: 1 }, { a: 2, b: 'x' }], offset: 500, hasMore: true });
  const table = toolTable(output, 'analysis_query');
  assert.deepEqual(table.columns, [{ key: 'a', label: 'a' }, { key: 'b', label: 'b' }]);
  assert.equal(table.offset, 500); assert.match(table.scopeLabel, /后面还有/);
  assert.equal(toolTable(output, 'analysis_update_chart'), null);
  assert.equal(toolTable(result({ rows: [] }, { isError: true }), 'analysis_query'), null);
  assert.equal(toolTable({ kind: 'tool-result', content: [{ type: 'text', text: 'not JSON' }] }, 'analysis_query'), null);
  const chart = toolTable(result({ rows: [], columns: [{ key: 'x', name: '产线' }] }), 'analysis_chart_data');
  assert.equal(chart.columns[0].label, '产线');
  assert.match(toolTable(result({ preview: { rows: [{ x: 1 }] } }), 'analysis_validate_chart').scopeLabel, /预览/);
  const inspect = toolTable(result({ fields: [{ fid: 'f1', name: '编号', dataType: 'text', missing: 0, sample: ['00123'] }] }), 'analysis_inspect');
  assert.equal(inspect.rows[0].name, '编号'); assert.deepEqual(inspect.rows[0].sample, ['00123']);
});
