import test from 'node:test';
import assert from 'node:assert/strict';
import {definitions,readMethods,mutations,validate} from '../briefer-integration/contracts/index.mjs';
import {createBrieferTools} from '../briefer-integration/dsh-adapter/tools.mjs';
import {brieferCoordinatorTools,brieferSpecialistTools} from '../briefer-integration/dsh-adapter/agent-policy.mjs';

test('business discovery rejects empty/unbounded input before service access',()=>{
  validate('discover',{query:'上个月各地区销售额',limit:20});
  for(const query of [undefined,null,7,'','   ','x'.repeat(501)])assert.throws(()=>validate('discover',{query}),{code:'INVALID_QUERY'});
  for(const limit of [0,21,1.5,'8'])assert.throws(()=>validate('discover',{query:'sales',limit}),{code:'INVALID_PAGE'});
  for(const connectionId of ['',{},'x'.repeat(161)])assert.throws(()=>validate('discover',{query:'sales',connectionId}),{code:'INVALID_CONNECTION'});
  assert.throws(()=>validate('discover',{query:'sales',documentId:'arbitrary-file-path'}),{code:'INVALID_ID'});
});

test('search uses session project, is read-only, and is available to both analyst and specialist',async()=>{
  const calls=[];
  const tools=createBrieferTools({defineTool:value=>value,defaultWorkspace:'unused',project:async cwd=>{assert.equal(cwd,'owned-workspace');return{id:'owned-project'};},service:{call:async(method,args)=>{calls.push({method,args});return{status:'no_match',candidates:[]};}}});
  const tool=tools.find(value=>value.name==='briefer_search_data');
  assert.ok(tool);assert.ok(readMethods.has('discover'));assert.ok(!mutations.has('discover'));
  assert.ok(brieferCoordinatorTools.includes(tool.name));assert.ok(brieferSpecialistTools.includes(tool.name));
  assert.equal(tool.isConcurrencySafe(),true);
  await tool.execute({query:'销售',projectId:'foreign-project'}, {agent:{session:{header:{cwd:'owned-workspace'}}}});
  assert.equal(calls[0].method,'discover');assert.equal(calls[0].args.projectId,'owned-project');
  assert.equal(definitions.find(value=>value.name===tool.name).parameters.query.required,true);
  await assert.rejects(tool.execute({query:' '},{agent:{session:{header:{cwd:'owned-workspace'}}}}),{code:'INVALID_QUERY'});
  assert.equal(calls.length,1);
});
