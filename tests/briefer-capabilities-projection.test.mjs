import test from 'node:test';
import assert from 'node:assert/strict';
import {capabilities,definitions} from '../briefer-integration/contracts/index.mjs';
import {projectNotebookCapabilities} from '../briefer-integration/dsh-adapter/read-projection.mjs';
import {createBrieferTools} from '../briefer-integration/dsh-adapter/tools.mjs';
import {BrieferService} from '../briefer-integration/service/index.mjs';

const bytes=value=>Buffer.byteLength(JSON.stringify(value));

test('default capabilities retain every non-schema feature while removing the duplicate parameter payload',t=>{
  const full=capabilities(),before=JSON.stringify(full),compact=projectNotebookCapabilities(full);
  const {schemas,...expected}=full,{schemaAccess,...actual}=compact;
  assert.deepEqual(actual,expected,'features, limits, workflow, source scope and tool names remain unchanged');
  assert.equal(Object.hasOwn(compact,'schemas'),false);
  assert.equal(schemaAccess.included,false);
  assert.equal(schemaAccess.source,'native-tool-parameters');
  assert.deepEqual(schemaAccess.available,Object.keys(schemas));
  assert.deepEqual(schemaAccess.fullRequest,{includeSchemas:true});
  assert.match(schemaAccess.note,/原生工具参数.*完整 schema/);
  assert.equal(JSON.stringify(full),before,'projection cannot alter public capabilities or shared schemas');
  assert.ok(bytes(compact)<bytes(full)*0.2,'default tool response must remove at least 80% of duplicate bytes');
  assert.ok(bytes(compact)<10000,'compact capabilities stay well below the host spill threshold');
  t.diagnostic(JSON.stringify({fullBytes:bytes(full),defaultBytes:bytes(compact),reductionPercent:Number((100*(1-bytes(compact)/bytes(full))).toFixed(1)),fourCallsSavedBytes:4*(bytes(full)-bytes(compact))}));
});

test('explicit schema requests return the complete original capabilities without shape changes',()=>{
  const full=capabilities();
  assert.equal(projectNotebookCapabilities(full,{includeSchemas:true}),full);
  assert.deepEqual(projectNotebookCapabilities(full,{includeSchemas:false}),projectNotebookCapabilities(full));
  const spec=definitions.find(d=>d.name==='briefer_capabilities');
  assert.equal(spec.parameters.includeSchemas.type,'boolean');
  assert.notEqual(spec.parameters.includeSchemas.required,true);
  assert.ok(definitions.find(d=>d.name==='briefer_write_pivot').parameters.pivot,'native tool still supplies full pivot schema');
  assert.ok(definitions.find(d=>d.name==='briefer_write_gw_block').parameters.chart,'native tool still supplies full chart schema');
});

test('only DSH tool results are projected and the public service always retains its complete capability contract',async()=>{
  const service=new BrieferService({analysis:{},adapter:{},draftPath:'unused/capabilities-test.json'});
  const raw=await service.call('capabilities'),calls=[];
  const tools=createBrieferTools({defineTool:spec=>spec,project:async()=>({id:'owned'}),service:{call:async(method,args)=>{calls.push({method,args});return service.call(method,args);}}});
  const tool=tools.find(item=>item.name==='briefer_capabilities');
  const compact=await tool.execute({},{}),explicitFalse=await tool.execute({includeSchemas:false},{}),full=await tool.execute({includeSchemas:true},{});
  assert.deepEqual(compact,explicitFalse);
  assert.deepEqual(full,raw);
  assert.ok(!compact.schemas&&full.schemas.chart&&full.schemas.pivot);
  assert.ok(calls.every(call=>call.method==='capabilities'&&!Object.hasOwn(call.args,'includeSchemas')),'DSH preference is not sent into the public service');
  assert.deepEqual(await service.call('capabilities'),raw);
  assert.deepEqual(await service.call('capabilities',{includeSchemas:false}),raw,'HTTP/service consumers do not receive the model-only projection');
});

test('non-boolean includeSchemas values are rejected before service work',async()=>{
  let called=0;
  const tool=createBrieferTools({defineTool:spec=>spec,project:async()=>{called++;return{id:'owned'};},service:{call:async()=>{called++;return capabilities();}}}).find(item=>item.name==='briefer_capabilities');
  for(const includeSchemas of ['true','false',1,0,null,{},[]])await assert.rejects(tool.execute({includeSchemas},{}),{code:'INVALID_ARGUMENT'});
  assert.equal(called,0);
});
