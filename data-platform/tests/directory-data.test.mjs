import test from 'node:test';
import assert from 'node:assert/strict';
import {databaseDirectory,isDirectoryDataset} from '../ui/directory-data.mjs';

test('directory keeps workspace/shared tables, excludes generated results, and groups actual database metadata',()=>{
  const table=(id,workspaceId='project',extras={})=>({id,name:id,workspaceId,databaseName:'local',physicalSchema:'public',physicalTable:id,columns:[{name:'country',type:'text'}],...extras});
  const datasets=[table('upload'),table('example','default'),table('private','another'),table('model-result','project',{source:{kind:'model-result'}}),table('notebook','project',{source:{documentId:'doc'}}),table('other-db','default',{databaseName:'second'})];
  const before=structuredClone(datasets),tree=databaseDirectory(datasets,'project');
  assert.deepEqual(tree.map(d=>d.name),['local','second']);
  assert.deepEqual(tree[0].schemas[0].datasets.map(d=>d.id),['example','upload']);
  assert.ok(isDirectoryDataset(table('legacy','project',{source:{kind:'analysis-snapshot'}})));
  assert.equal(databaseDirectory(datasets,'project','country').length,2);
  assert.deepEqual(databaseDirectory(datasets,'project','upload')[0].schemas[0].datasets.map(d=>d.id),['upload']);
  assert.deepEqual(databaseDirectory(datasets,'project','missing'),[]);
  assert.deepEqual(datasets,before,'Building a directory cannot mutate service data');
});

test('identical schema names in separate databases stay separate; absent metadata is explicit',()=>{
  const tree=databaseDirectory([
    {id:'a',name:'same',workspaceId:'p',databaseName:'one',physicalSchema:'public'},
    {id:'b',name:'same',workspaceId:'p',databaseName:'two',physicalSchema:'public'},
    {id:'c',name:'unmapped',workspaceId:'p'}
  ],'p');
  assert.equal(new Set(tree.flatMap(d=>d.schemas.map(s=>s.id))).size,3);
  const unmapped=tree.find(d=>d.name==='共享数据');
  assert.equal(unmapped.schemas[0].name,'未记录 Schema');
  assert.equal(unmapped.schemas[0].datasets[0].id,'c');
});
