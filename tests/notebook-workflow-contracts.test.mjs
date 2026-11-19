import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {definitions,validate,capabilities} from '../briefer-integration/contracts/index.mjs';
import {createBrieferTools} from '../briefer-integration/dsh-adapter/tools.mjs';

const require=createRequire(new URL('../dsh-web/profiles/web/package.json',import.meta.url));
const {defineTool}=await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-tools')).href);
const documentId='11111111-1111-4111-a111-111111111111',producerBlockId='22222222-2222-4222-a222-222222222222',blockId='33333333-3333-4333-a333-333333333333';
const mutation={documentId,expectedRevision:'a'.repeat(64),operationId:'one-complete-block'};
const input={producerBlockId,outputName:'monthly_orders',binding:'upstream'};
const chart={mark:'bar',x:'fid:month',y:{field:'fid:amount',aggregate:'sum'}};

test('GW authoring accepts public chart configuration and rejects incompatible bindings',()=>{
  validate('gw.write',{...mutation,input,chart});
  validate('gw.write',{...mutation,input:{...input,binding:'pinned',pinnedOutputId:'output-fixed'},spec:{histories:[],chartId:null}});
  assert.throws(()=>validate('gw.write',{...mutation,input,chart,spec:{histories:[],chartId:null}}),{code:'INVALID_GW_SPEC'});
  assert.throws(()=>validate('gw.write',{...mutation,input:{...input,binding:'pinned'}}),{code:'INVALID_GW_INPUT'});
  assert.throws(()=>validate('gw.write',{...mutation,input:{...input,pinnedOutputId:'output-fixed'}}),{code:'INVALID_GW_INPUT'});
  assert.throws(()=>validate('gw.write',{...mutation,blockId:producerBlockId,input}),{code:'INVALID_GW_INPUT'});
  assert.throws(()=>validate('gw.write',{...mutation,input,chart:{mark:'bar',y:'amount',config:{}}}),{code:'INVALID_CHART'});
  assert.throws(()=>validate('gw.write',{...mutation,input,display:{height:100}}),{code:'INVALID_GW_DISPLAY'});
});

test('SQL connection, output names and run scope cannot cross execution modes',()=>{
  const sql={...mutation,language:'sql',source:'SELECT 1 AS amount',connectionId:'conn_existing',outputName:'monthly_orders',autoRun:true};
  validate('write',sql);
  validate('write',{...sql,afterBlockId:producerBlockId});
  assert.throws(()=>validate('write',{...sql,afterBlockId:'not-a-block'}),{code:'INVALID_ID'});
  assert.throws(()=>validate('write',{...sql,isFileDataSource:true}),{code:'INVALID_CONNECTION'});
  assert.throws(()=>validate('write',{...sql,dataSourceId:'another'}),{code:'INVALID_CONNECTION'});
  assert.throws(()=>validate('write',{...sql,language:'python'}),{code:'INVALID_CONNECTION'});
  for(const outputName of ['__import__("os")','rows; print(1)','x\ny','x-y','','class','None'])assert.throws(()=>validate('gw.materialize',{...mutation,blockId,outputId:'fixed',outputName}),{code:'INVALID_OUTPUT_NAME'});
  validate('run',{...mutation,blockId,scope:'onwards'});
  validate('run',{...mutation,scope:'all'});
  assert.throws(()=>validate('run',{...mutation,scope:'onwards'}),{code:'INVALID_RUN_SCOPE'});
  assert.throws(()=>validate('run',{...mutation,blockId,scope:'all'}),{code:'INVALID_RUN_SCOPE'});
});

test('internal materialization validates the registered output and is not an agent tool',()=>{
  const args={...mutation,blockId,sourceOutputId:'fixed',outputName:'chart_data',columns:[{key:'amount',type:'number'}],rows:[{amount:42}]};
  validate('outputs.register',args);
  assert.throws(()=>validate('outputs.register',{...args,rows:[{unexpected:42}]}),{code:'INVALID_OUTPUT'});
  assert.throws(()=>validate('outputs.register',{...args,columns:[{key:'amount'},{key:'amount'}]}),{code:'INVALID_OUTPUT'});
  assert.throws(()=>validate('outputs.register',{...args,rows:Array(20001).fill({amount:42})}),{code:'INVALID_OUTPUT'});
  assert.ok(!definitions.some(definition=>definition.method==='outputs.register'));
  validate('gw.binding',{documentId,blockId,published:true});
  assert.throws(()=>validate('gw.binding',{documentId,blockId,published:'yes'}),{code:'INVALID_ARGUMENT'});
  assert.ok(!definitions.some(definition=>definition.method==='gw.binding'));
});

test('official DSH tools submit a completed block once, preserve run identity and enforce project scope',async()=>{
  const calls=[];
  const tools=createBrieferTools({defineTool,defaultWorkspace:'D:/fallback',project:async cwd=>{assert.equal(cwd,'D:/owned');return{id:'owned-project'};},service:{call:async(method,args)=>{calls.push({method,args});return{documentId,runId:'returned-run',status:'queued'};}}});
  const exec={agent:{session:{header:{cwd:'D:/owned'}}},signal:new AbortController().signal};
  const tool=tools.find(tool=>tool.name==='briefer_write_block');
  const result=await tool.execute({...mutation,language:'python',source:'display(result)',outputName:'result',autoRun:true,projectId:'forged'},exec);
  assert.equal(result.runId,'returned-run');
  assert.equal(calls.length,1,'The DSH adapter must never submit a second execution after autoRun');
  assert.equal(calls[0].method,'write');
  assert.equal(calls[0].args.projectId,'owned-project');
  assert.equal(calls[0].args.operationId,mutation.operationId);
  assert.equal(calls[0].args.autoRun,true);
  const gw=tools.find(tool=>tool.name==='briefer_write_gw_block');
  assert.ok(gw.parameters.properties.chart.properties.mark.enum.includes('bar'),'Public schemas must pass official defineTool conversion');
  assert.equal(gw.parameters.properties.input.required.includes('producerBlockId'),true);
  assert.equal(await gw.isConcurrencySafe({},exec),false);
  await tools.find(tool=>tool.name==='briefer_compute_gw').execute({documentId,blockId,outputId:'fixed',query:{workflow:[],limit:50000}},exec);
  assert.equal(calls.at(-1).args.query.limit,500,'Model result reads are bounded independently of the complete source');
  await tools.find(tool=>tool.name==='briefer_read_output').execute({documentId,outputId:'fixed',limit:50000},exec);
  assert.equal(calls.at(-1).args.limit,500);
  assert.equal(capabilities().tables,'VTable');
  assert.equal(capabilities().autoRun.reload,false);
});

test('official DSH can register final verification model selection while runtime enforces positive versions',async()=>{
  const calls=[];
  const tools=createBrieferTools({defineTool,defaultWorkspace:'D:/owned',project:async()=>({id:'owned-project'}),service:{call:async(method,args)=>{calls.push({method,args});return{passed:true,modelRef:args.modelRef};}}});
  const tool=tools.find(tool=>tool.name==='briefer_verify_analysis');
  const modelRef={modelId:'mdl_'+'a'.repeat(32),modelVersion:2};
  const exec={agent:{session:{header:{id:'owner',cwd:'D:/owned',agentPreset:'data-analyst'}}},signal:new AbortController().signal};
  assert.deepEqual(tool.parameters.properties.modelRef.required,['modelId','modelVersion']);
  assert.equal(tool.parameters.properties.modelRef.properties.modelVersion.type,'integer');
  assert.equal(await tool.isConcurrencySafe({},exec),false);
  for(const modelVersion of [0,-1])await assert.rejects(tool.execute({documentId,modelRef:{...modelRef,modelVersion}},exec),{code:'INVALID_MODEL_REFERENCE'});
  for(const modelVersion of [1.5,'2'])await assert.rejects(tool.execute({documentId,modelRef:{...modelRef,modelVersion}},exec),/must be an integer/);
  assert.equal(calls.length,0);
  assert.deepEqual((await tool.execute({documentId,modelRef},exec)).modelRef,modelRef);
  assert.equal(calls.length,1);assert.equal(calls[0].method,'analysis.verify');
  assert.deepEqual(calls[0].args.modelRef,modelRef);
});
