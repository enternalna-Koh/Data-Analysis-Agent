import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {defaultMetric,metricQuery,metricValue,metricNumberInput,metricNumberResult} from '../briefer-integration/native-ui/metric-model.mjs';
import {validate} from '../briefer-integration/contracts/index.mjs';
import {createGwConfig} from '../briefer-integration/service/notebook-workflow.mjs';
import {metricSize} from '../briefer-integration/native-ui/metric-layout.mjs';
const engine=createRequire(import.meta.url)('../graphic-analysis/dist/engine.cjs');
const columns=[{key:'amount',type:'number'},{key:'customer',type:'text'}];
const metric={...defaultMetric,field:'amount'};

test('metric card sizes preserve saved dimensions and constrain resize to the notebook width',()=>{
  assert.deepEqual(metricSize(),{width:420,height:200});
  assert.deepEqual(metricSize(null),{width:420,height:200});
  assert.deepEqual(metricSize({width:560,height:240}),{width:560,height:240});
  assert.deepEqual(metricSize({width:1400,height:950},680),{width:680,height:800});
  assert.deepEqual(metricSize({width:-10,height:0}),{width:220,height:120});
  assert.deepEqual(metricSize({width:NaN,height:Infinity}),{width:420,height:200});
});
test('metric aggregation uses the complete input, ignores nulls, and keeps zero distinct from no data',async()=>{
  const rows=[{amount:10},{amount:null},{amount:0},{amount:20}];
  assert.equal(metricValue(await engine.query(rows,metricQuery(metric,columns))),30);
  assert.equal(metricValue(await engine.query(rows,metricQuery({...metric,aggregation:'mean'},columns))),10);
  assert.equal(metricValue(await engine.query(rows,metricQuery({...metric,aggregation:'count'},columns))),3);
  assert.equal(metricValue(await engine.query([{amount:0}],metricQuery(metric,columns))),0);
  assert.equal(metricValue(await engine.query([{amount:null}],metricQuery(metric,columns))),null);
  assert.equal(metricValue(await engine.query([],metricQuery(metric,columns))),null);
});
test('metrics reject missing and unsafe numeric fields without coercing strings',()=>{
  assert.throws(()=>metricQuery({...metric,field:'missing'},columns),/有效/);
  assert.throws(()=>metricQuery({...metric,field:'customer'},columns),/数值/);
  assert.throws(()=>metricQuery(metric,[{key:'amount',type:'int64'}]),/数值/);
  assert.throws(()=>metricValue([{metric_value:'1234'}]),/有效数值/);
  assert.throws(()=>metricValue([{metric_value:Infinity}]),/有效数值/);
});
test('metric text count and distinct count are non-null counts',async()=>{
  const data=[{customer:'A'},{customer:'A'},{customer:'B'},{customer:null}];
  for(const [aggregation,expected] of [['count',3],['distinctCount',2]])assert.equal(metricValue(await engine.query(data,metricQuery({...metric,field:'customer',aggregation},columns))),expected);
});
test('metric formatting maps to the native Briefer Number contract',()=>{
  const input=metricNumberInput({...metric,prefix:'¥',suffix:' CNY',decimals:2});
  assert.equal(input.chartType,'number');
  const result=metricNumberResult(7799);assert.equal(result.dataset[0].source[0].metric_value,7799);
  for(const axis of ['series','xAxis','yAxis'])assert(Array.isArray(result[axis]),'native renderer needs '+axis+' even for a number card');
  assert.deepEqual(input.yAxes[0].series[0].numberFormat,{style:'normal',separatorStyle:'999,999.99',decimalPlaces:2,multiplier:1,prefix:'¥',suffix:' CNY'});
  assert.equal(metricNumberInput({...metric,separator:false}).yAxes[0].series[0].numberFormat.separatorStyle,'999999.99');
});
test('metric definition retains fixed-output binding and validates independently of chart specs',()=>{
  const args={documentId:'11111111-1111-4111-a111-111111111111',operationId:'metric-create',expectedRevision:'a'.repeat(64),input:{producerBlockId:'22222222-2222-4222-a222-222222222222',outputName:'sales',binding:'pinned',pinnedOutputId:'fixed'},display:{kind:'metric',metric}};
  validate('gw.write',args);const config=createGwConfig(engine,args);assert.deepEqual(config.input,args.input);assert.deepEqual(config.display.metric,metric);
  assert.throws(()=>validate('gw.write',{...args,display:{kind:'metric'}}),{code:'INVALID_GW_DISPLAY'});
  assert.throws(()=>validate('gw.write',{...args,chart:{mark:'bar',y:'amount'}}),{code:'INVALID_GW_DISPLAY'});
  assert.throws(()=>validate('gw.write',{...args,display:{kind:'metric',metric:{...metric,decimals:20}}}),{code:'INVALID_GW_DISPLAY'});
});
