import test from 'node:test';
import assert from 'node:assert/strict';
import { validateModel } from '../models/definition.mjs';
import { catalogSchemas } from '../ui/schemas.mjs';

const schema={workspaceId:'p_test',version:1,columns:[{name:'产线',type:'text'},{name:'DT（s）',type:'number'}]};
const input={workspaceId:'p_test',name:'停机分析',datasetId:'ds_test',datasetVersion:1,dimensions:['产线'],measures:[{name:'总时长',aggregate:'sum',field:'DT（s）'}]};
test('models reject invalid scope, arbitrary expressions, duplicate aliases and incompatible types',()=>{
  assert.equal(validateModel(input,schema).measures[0].field,'DT（s）');
  for(const patch of [
    {workspaceId:'p_other'}, {datasetVersion:2}, {dimensions:['不存在']}, {dimensions:['产线','产线']},
    {measures:[{name:'总时长',aggregate:'sum',field:'产线'}]}, {measures:[{name:'产线',aggregate:'count'}]},
    {measures:[{name:'bad',aggregate:'sum); drop table x; --',field:'DT（s）'}]},
  ])assert.throws(()=>validateModel({...input,...patch},schema));
  assert.equal(validateModel({...input,workspaceId:'p_other'},{...schema,workspaceId:'default'}).datasetVersion,1);
});
test('schemas retain database and workspace boundaries, exclude unregistered locations',()=>{
  const items=[{id:'a',workspaceId:'one',databaseName:'db',physicalSchema:'public'},{id:'b',workspaceId:'two',databaseName:'db',physicalSchema:'public'},{id:'c',workspaceId:'one',databaseName:'other',physicalSchema:'public'},{id:'d',workspaceId:'one'}];
  const schemas=catalogSchemas(items);
  assert.equal(schemas.length,3);
  assert.deepEqual(schemas.flatMap(s=>s.datasets.map(d=>d.id)).sort(),['a','b','c']);
  assert.equal(new Set(schemas.map(s=>s.id)).size,3);
});

test('dimension descriptions are retained in saved definitions and reject invalid references',()=>{
  const dimensionDescriptions={'产线':'生产线的业务名称'};
  assert.deepEqual(validateModel({...input,dimensionDescriptions},schema).dimensionDescriptions,dimensionDescriptions);
  for(const invalid of [[],{'不存在':'说明'},{'DT（s）':'未选维度'},{'产线':34},{'产线':'x'.repeat(2001)},{'产线':'\0'}]){
    assert.throws(()=>validateModel({...input,dimensionDescriptions:invalid},schema));
  }
});
