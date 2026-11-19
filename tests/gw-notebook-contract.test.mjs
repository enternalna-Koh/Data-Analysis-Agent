import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultGwConfig,readGwConfig,fieldsFromColumns,validateSpecFields,outputMatchesInput,isEmptyLegacyV2,legacyGwConfig} from '../briefer-integration/native-ui/gw-contract.mjs';

test('notebook block defaults are isolated JSON and reject unreadable versions',()=>{
  const a=defaultGwConfig(),b=defaultGwConfig();a.spec.histories.push('one');assert.deepEqual(b.spec.histories,[]);
  assert.throws(()=>readGwConfig({...b,schemaVersion:2}),/版本/);
  assert.throws(()=>readGwConfig({...b,spec:{histories:[{}]}}),/配置损坏/);
  assert.equal(readGwConfig({...b,display:{height:999999}}).display.height,1200);
});
test('stable field keys survive reordering without coercing exact numbers',()=>{
  const source=[{key:'account_id',name:'客户编号',type:'int64'},{key:'revenue',name:'收入',type:'number'},{key:'exact',name:'精确金额',type:'decimal(38,12)'},{key:'day',name:'日期',type:'date'}];
  const a=fieldsFromColumns(source),b=fieldsFromColumns([...source].reverse());
  assert.equal(a[0].semanticType,'nominal');assert.equal(a[1].semanticType,'quantitative');assert.equal(a[2].semanticType,'nominal');assert.equal(a[3].semanticType,'temporal');
  assert.deepEqual(a.map(f=>f.fid),b.map(f=>f.fid).reverse());
  assert.throws(()=>fieldsFromColumns([{key:'same'},{key:'same'}]),/重复/);
});
test('output binding rejects same-name results from another producer and honors pinned versions',()=>{
  const output={kind:'gw',outputId:'v1',name:'data',producerBlockId:'a'};
  assert.equal(outputMatchesInput(output,{binding:'upstream',outputName:'data',producerBlockId:'a'}),true);
  assert.equal(outputMatchesInput(output,{binding:'upstream',outputName:'data',producerBlockId:'b'}),false);
  assert.equal(outputMatchesInput(output,{binding:'pinned',pinnedOutputId:'v2'}),false);
  assert.equal(outputMatchesInput(output,{binding:'pinned',pinnedOutputId:'v1'}),true);
});
test('schema changes cannot silently bind old chart fields to different columns or types',()=>{
  const old=fieldsFromColumns([{key:'total',type:'number'}]);
  assert.match(validateSpecFields({fields:old},fieldsFromColumns([{key:'other',type:'number'}])),/不存在/);
  assert.match(validateSpecFields({fields:old},fieldsFromColumns([{key:'total',type:'text'}])),/类型已变化/);
  assert.equal(validateSpecFields({fields:old},fieldsFromColumns([{key:'added',type:'text'},{key:'total',type:'number'}])), '');
});
test('legacy charts with configuration or results are never treated as blank blocks',()=>{
  const empty={input:{dataframeName:'sales',yAxes:[],filters:[]},output:null};
  assert.equal(isEmptyLegacyV2(empty),true);
  assert.equal(isEmptyLegacyV2({...empty,output:{result:{}}}),false);
  assert.equal(isEmptyLegacyV2({...empty,input:{...empty.input,xAxis:{name:'month'}}}),false);
  assert.equal(isEmptyLegacyV2({...empty,input:{...empty.input,yAxes:[{series:[{column:{name:'total'}}]}]}}),false);
});
test('legacy conversion retains original objects and uses only known fields',()=>{
  const attrs={input:{dataframeName:'sales',chartType:'line',xAxis:{name:'month'},yAxes:[{series:[{column:{name:'total'}}]}]}};
  const before=JSON.stringify(attrs),config=legacyGwConfig(attrs,[{name:'month'},{name:'total'}]);
  assert.equal(config.input.outputName,'sales');assert.deepEqual(config.spec.legacyHint,{mark:'line',x:'month',y:'total'});assert.equal(JSON.stringify(attrs),before);
});
