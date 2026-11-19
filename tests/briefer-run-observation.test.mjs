import test from 'node:test';
import assert from 'node:assert/strict';
import {createNotebookRunObserver} from '../briefer-integration/dsh-adapter/run-observation.mjs';
import {createBrieferTools} from '../briefer-integration/dsh-adapter/tools.mjs';

const documentId='11111111-1111-4111-a111-111111111111',blockId='22222222-2222-4222-a222-222222222222',runId='33333333-3333-4333-a333-333333333333';
const outputId='44444444-4444-4444-a444-444444444444',revision='a'.repeat(64);
const parameters={projectId:'project',sessionId:'trusted-child',documentId};
const output={documentId,producerBlockId:blockId,runId,outputId,name:'data',rowCount:100,completeness:'complete',truncated:false,outputOwnershipHint:'explicit-python'};
const initial=()=>({documentId,blockId,runId,revision,autoRun:true,blocks:[],execution:{documentId,blockId,runId,status:'queued'}});
function fixture(statuses=['succeeded'],{waitMs=8000}={}){
  let time=0,index=0;const calls=[];
  const observe=createNotebookRunObserver({now:()=>time,wait:async ms=>{time+=ms;},pollIntervalMs:500,waitMs});
  const service={call:async(name,args,options)=>{
    calls.push({name,args,options});assert.equal(name,'state');
    return {documentId,revision,runs:[{documentId,blockId,runId,status:statuses[Math.min(index++,statuses.length-1)],outputRefs:[output]}]};
  }};
  const invoke=(patch={})=>observe({method:'write',parameters,value:initial(),service,...patch});
  return {observe,service,calls,invoke,advance:ms=>{time+=ms;},time:()=>time};
}

test('short SQL/Python/import runs return persisted terminal receipts and exact output IDs without a second mutation',async()=>{
  for(const method of ['write','run','import_model','import_shared_dataset','import_dataset','gw.materialize']){
    const f=fixture(['running','capturing','succeeded']),value=initial();
    if(method==='run'){delete value.execution;value.status='queued';}
    const result=await f.invoke({method,value});
    assert.equal(result.execution.status,'succeeded');assert.equal(result.runId,runId);
    if(method==='run'){assert.equal(result.status,'succeeded');assert.deepEqual(result.outputRefs,result.execution.outputRefs);}
    assert.equal(result.runObservation.terminal,true);assert.equal(result.runObservation.nextAction,'briefer_read_output');
    assert.equal(result.runObservation.waitedMs,1000);assert.equal(result.runObservation.polls,3);
    assert.equal(result.execution.outputRefs[0].outputId,outputId);assert.equal(result.revision,revision);
    assert.ok(f.calls.every(c=>c.name==='state'&&c.args.runId===runId&&c.args.sessionId===parameters.sessionId&&c.args.projectId===parameters.projectId));
    assert.equal(value.execution?.status??value.status,'queued','input receipt stays immutable');
  }
});

test('GW success reads its bound input but never claims it is a newly produced output',async()=>{
  const f=fixture(),upstream={...output,runId:'upstream-run',producerBlockId:'upstream-block'};
  f.service.call=async(name,args)=>{f.calls.push({name,args});return name==='state'?{documentId,revision,runs:[{documentId,blockId,runId,status:'succeeded',outputRefs:[]}]}:{revision,gw:{input:{binding:'pinned',producerBlockId:upstream.producerBlockId,outputName:'data',pinnedOutputId:outputId}},output:upstream,stale:false};};
  const result=await f.invoke({method:'gw.write'});
  assert.equal(result.execution.status,'succeeded');assert.deepEqual(result.execution.outputRefs,[]);
  assert.equal(result.boundOutput.outputId,outputId);assert.equal(result.boundOutput.runId,'upstream-run');
  assert.equal(result.runId,runId);assert.equal(result.runObservation.bindingReady,true);
  assert.equal(result.runObservation.nextAction,'verify_gw_result');
  assert.deepEqual(f.calls.map(c=>c.name),['state','gw.binding']);
});

test('observation timeout retains the same pending run and respects both normal and remaining tool budgets',async()=>{
  const f=fixture(['capturing']);let result=await f.invoke();
  assert.equal(result.execution.status,'capturing');assert.equal(result.runObservation.terminal,false);
  assert.equal(result.runObservation.waitedMs,8000);assert.equal(result.runObservation.nextAction,'briefer_get_state');
  assert.equal(f.calls.length,16);assert.ok(f.calls.every(c=>c.name==='state'));
  const short=fixture(['running']);result=await short.invoke({remainingMs:1200});
  assert.equal(result.runObservation.waitedMs,1200);assert.equal(result.runObservation.budgetMs,1200);
  assert.equal(result.runId,runId);
});

test('failed, cancelled and interrupted are terminal but never become success or resubmission',async()=>{
  for(const status of ['failed','cancelled','interrupted']){
    const f=fixture([status]),result=await f.invoke();
    assert.equal(result.execution.status,status);assert.equal(result.runObservation.terminal,true);
    assert.equal(result.runObservation.nextAction,'briefer_get_result');assert.equal(f.calls.length,1);
  }
});

test('read failures preserve the accepted write and return recovery instructions without retrying',async()=>{
  const f=fixture();f.service.call=async name=>{f.calls.push(name);throw Object.assign(new Error('connector internals must not leak'),{code:'BRIEFER_OFFLINE'});};
  const result=await f.invoke();assert.equal(result.runId,runId);assert.equal(result.blockId,blockId);
  assert.equal(result.execution.status,'queued');assert.equal(result.runObservation.error.code,'BRIEFER_OFFLINE');
  assert.doesNotMatch(JSON.stringify(result),/connector internals/);assert.deepEqual(f.calls,['state']);
});

test('wrong document, run, block or output identity cannot replace the accepted receipt',async()=>{
  for(const changed of [{documentId:'other'},{runId:'other'},{blockId:'other'},{outputRefs:[{...output,documentId:'other'}]},{outputRefs:[{...output,runId:'other'}]}]){
    const f=fixture();f.service.call=async()=>({documentId,revision,runs:[{documentId,blockId,runId,status:'succeeded',outputRefs:[output],...changed}]});
    const result=await f.invoke();assert.equal(result.execution.status,'queued');assert.equal(result.runObservation.error.code,'NOTEBOOK_OBSERVATION_SCOPE_MISMATCH');
    assert.equal(result.runId,runId);assert.deepEqual(result.execution.outputRefs,[]);
  }
});

test('concurrent edits preserve the write revision and require rereading before another mutation',async()=>{
  const f=fixture();f.service.call=async name=>{f.calls.push(name);return {documentId,revision:'b'.repeat(64),runs:[{documentId,blockId,runId,status:'running',outputRefs:[]}]};};
  const result=await f.invoke({method:'gw.write'});
  assert.equal(result.revision,revision);assert.equal(result.runObservation.currentRevision,'b'.repeat(64));
  assert.equal(result.runObservation.documentChanged,true);assert.equal(result.runObservation.nextAction,'briefer_read_document');
  assert.deepEqual(f.calls,['state']);
  const rawRun={documentId,blockId,runId,status:'queued',sourceRevision:revision};
  const explicit=await f.invoke({method:'run',value:rawRun});
  assert.equal(explicit.runObservation.documentChanged,true);
  assert.equal(explicit.sourceRevision,revision);assert.equal(explicit.revision,undefined);
});

test('caller cancellation stops observation promptly and cannot cancel the native run',async()=>{
  const f=fixture(['running']),controller=new AbortController();
  f.service.call=async(name,_args,{signal})=>{f.calls.push(name);controller.abort(new Error('user cancelled'));assert.equal(signal.aborted,true);return new Promise(()=>{});};
  await assert.rejects(f.invoke({signal:controller.signal}),/user cancelled/);assert.deepEqual(f.calls,['state']);
});

test('a service ignoring AbortSignal cannot exceed the observation deadline indefinitely',async()=>{
  const observe=createNotebookRunObserver({waitMs:15}),calls=[];
  const result=await observe({method:'write',parameters,value:initial(),service:{call:async name=>{calls.push(name);return new Promise(()=>{});}}});
  assert.equal(result.runObservation.error.code,'NOTEBOOK_OBSERVATION_TIMEOUT');
  assert.equal(result.runObservation.terminal,false);assert.deepEqual(calls,['state']);
});

test('save-only, markdown, unrelated reads and missing execution receipts never start observation',async()=>{
  const f=fixture();
  for(const patch of [{method:'read'},{value:{...initial(),runId:undefined}},{value:{documentId,blockId,revision,autoRun:false}},{value:{documentId,blockId,revision},parameters:{...parameters,language:'markdown'}}]){
    const result=await f.invoke(patch);if(patch.value)assert.equal(result,patch.value);
  }
  assert.equal(f.calls.length,0);
});

test('native tool integration preserves terminal fixed evidence through mutation projection and trusted scope',async()=>{
  let time=0;const calls=[],timings=[];
  const full={...initial(),blocks:[{id:blockId,language:'python',source:'data = source.copy()',outputName:'data'}],title:'Notebook'};
  const service={call:async(method,args)=>{
    calls.push({method,args});
    if(method==='write')return full;
    assert.equal(method,'state');
    return {documentId,revision,runs:[{documentId,runId,blockId,status:'succeeded',outputRefs:[{...output,columns:['unneeded'],rows:[{secret:'raw payload'}]}]}]};
  },recordToolTiming:async value=>{timings.push(value);}};
  const tool=createBrieferTools({service,project:async()=>({id:parameters.projectId}),defineTool:x=>x,runObservation:{now:()=>time,wait:async ms=>{time+=ms;}}}).find(t=>t.name==='briefer_write_block');
  const result=await tool.execute({documentId,language:'python',source:'data = source.copy()',outputName:'data',expectedRevision:revision,operationId:'once'},{agent:{session:{header:{id:parameters.sessionId}}}});
  assert.deepEqual(calls.map(c=>c.method),['write','state']);
  assert.ok(calls.every(c=>c.args.projectId===parameters.projectId&&c.args.sessionId===parameters.sessionId));
  assert.equal(result.execution.status,'succeeded');assert.equal(result.execution.outputRefs[0].outputId,outputId);
  assert.equal(result.runObservation.terminal,true);assert.equal(result.revision,revision);
  assert.doesNotMatch(JSON.stringify(result),/raw payload|unneeded/);
  assert.equal(full.execution.status,'queued','HTTP/native service receipt remains unchanged');
  assert.equal(timings.length,1);assert.equal(timings[0].method,'write');assert.equal(timings[0].revision,revision);
});

test('projected GW write exposes the bound input receipt separately from new execution evidence',async()=>{
  const upstream={...output,producerBlockId:'55555555-5555-4555-a555-555555555555',runId:'upstream-run'};
  const full={...initial(),blocks:[{id:blockId,language:'gw',gw:{input:{producerBlockId:upstream.producerBlockId,outputName:'data',binding:'upstream'}}}]};
  const calls=[];
  const service={call:async method=>{calls.push(method);if(method==='gw.write')return full;
    if(method==='state')return {documentId,revision,runs:[{documentId,runId,blockId,status:'succeeded',outputRefs:[]}]};
    assert.equal(method,'gw.binding');return {revision,gw:full.blocks[0].gw,output:upstream,stale:false};
  }};
  const tool=createBrieferTools({service,project:async()=>({id:parameters.projectId}),defineTool:x=>x}).find(t=>t.name==='briefer_write_gw_block');
  const result=await tool.execute({documentId,input:full.blocks[0].gw.input,chart:{mark:'bar',x:{field:'country'},y:{field:'sales',aggregate:'sum'}},expectedRevision:revision,operationId:'gw-once'},{});
  assert.deepEqual(calls,['gw.write','state','gw.binding']);
  assert.equal(result.runObservation.bindingReady,true);assert.equal(result.boundOutput.runId,'upstream-run');
  assert.deepEqual(result.execution.outputRefs,[]);assert.equal(result.execution.runId,runId);
});
