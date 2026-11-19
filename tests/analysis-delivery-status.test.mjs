import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {observeDeliveryState,projectDeliveryStatus} from '../briefer-integration/service/delivery-status.mjs';
import {semanticHandoff} from '../briefer-integration/service/semantic-handoff.mjs';
import {SemanticRequests} from '../briefer-integration/service/semantic-requests.mjs';
import {BrieferService} from '../briefer-integration/service/index.mjs';
import {analysisProgressState} from '../briefer-integration/native-ui/analysis-progress-state.mjs';
const revision='a'.repeat(64),laterRevision='b'.repeat(64),doc='11111111-1111-4111-a111-111111111111';
const timestamp=minutes=>new Date(Date.UTC(2026,9,21,9,minutes)).toISOString();
const scope={projectId:'project',sessionId:'owner',documentId:doc};
const baseRow=()=>({requestId:'request',projectId:scope.projectId,ownerSessionId:scope.sessionId,documentId:doc,status:'published',models:[{modelId:'model',modelVersion:2}],createdAt:timestamp(0),delivery:{passed:true,revision,checkedAt:timestamp(3),elapsedMs:180000,performance:{elapsedMs:180000,callCount:12}},previousDelivery:{passed:true,revision:laterRevision,checkedAt:timestamp(-1)}});
const baseState=()=>({documentId:doc,revision,runs:[{runId:'old-run',documentId:doc,status:'succeeded',createdAt:timestamp(0),startedAt:timestamp(1),finishedAt:timestamp(2)}]});
async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'delivery-status-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=new SemanticRequests(join(dir,'requests.json'));await store.initialize();
  const row=baseRow();await store.save(row);let state=baseState(),failure=null;const calls=[];
  const adapter={call:async(method,args)=>{calls.push({method,args});if(method==='native.context')return {documents:[{id:doc}],dataSources:[],workspaceId:'workspace'};assert.equal(method,'state');assert.deepEqual(args,{projectId:scope.projectId,documentId:doc});if(failure)throw failure;return structuredClone(state);}};
  const service=new BrieferService({adapter,analysis:{call:async()=>[{id:scope.projectId,name:'Test'}]},shared:{listConnections:async()=>[]},semanticRequests:store,draftPath:join(dir,'drafts.json')});
  service.notebooks.rows.set(scope.sessionId,{projectId:scope.projectId,sessionId:scope.sessionId,documentId:doc});
  const get=()=>store.get(scope.projectId,scope.sessionId,row.requestId);
  const project=async()=>projectDeliveryStatus(get(),await observeDeliveryState(service,[get()],scope));
  const status=()=>semanticHandoff(service,'semantic.status',scope,{});
  return {dir,store,row,service,calls,get,project,status,setState:next=>{state=next;},setFailure:error=>{failure=error;}};
}
test('current success is observed once as of the response interval, without reading source or changing the receipt',async t=>{
  const f=await fixture(t),stored=await readFile(f.store.path,'utf8'),result=await f.project();
  assert.equal(result.delivery.passed,true);assert.equal(result.deliveryPassed,true);assert.equal(result.verificationState,'verified');assert.equal(result.verification.currentRevision,revision);
  assert.ok(Date.parse(result.verification.asOf)>=Date.parse(result.verification.observedFrom));assert.deepEqual(f.calls.map(c=>c.method),['state']);
  assert.deepEqual(result.historicalDelivery,f.row.delivery);assert.deepEqual(result.previousDelivery,f.row.previousDelivery);assert.equal(await readFile(f.store.path,'utf8'),stored);
});
test('manual editing preserves historical success but cannot report it as current success',async t=>{
  const f=await fixture(t);f.setState({...baseState(),revision:laterRevision});const result=await f.project();
  assert.equal(result.delivery.passed,false);assert.equal(result.deliveryCurrent,false);assert.equal(result.verificationState,'changed');assert.equal(result.verification.reason,'DOCUMENT_CHANGED');
  assert.equal(result.historicalDelivery.passed,true);assert.deepEqual(result.models,f.row.models);assert.equal(f.get().delivery.passed,true);
});
for(const status of ['queued','running','capturing','aborting'])test(`same-source ${status} run prevents a current pass even without authoring changes`,async t=>{
  const f=await fixture(t),state=baseState();state.runs.push({runId:'new',documentId:doc,status,createdAt:timestamp(4)});f.setState(state);
  const result=await f.project();assert.equal(result.verificationState,'running');assert.equal(result.delivery.passed,false);assert.equal(result.verification.activeRunCount,1);
});
for(const start of [0,4])test(`same-source new completion is detected when run started at minute ${start}`,async t=>{
  const f=await fixture(t),state=baseState();state.runs.push({runId:'new',documentId:doc,status:'succeeded',createdAt:timestamp(start),finishedAt:timestamp(5)});f.setState(state);
  const result=await f.project();assert.equal(result.verificationState,'changed');assert.equal(result.verification.reason,'NEW_EXECUTION');assert.equal(result.delivery.passed,false);
});
const malformed=[
  ['missing revision',state=>({...state,revision:null})],
  ['foreign document',state=>({...state,documentId:'foreign'})],
  ['foreign run',state=>({...state,runs:[{...state.runs[0],documentId:'foreign'}]})],
  ['missing runs',state=>({...state,runs:null})],
  ['empty run history',state=>({...state,runs:[]})],
  ['missing completion timestamp',state=>({...state,runs:[{...state.runs[0],finishedAt:undefined}]})],
  ['unknown execution state',state=>({...state,runs:[{...state.runs[0],status:'mystery'}]})],
];
for(const [name,change] of malformed)test(`${name} is unavailable, not a successful current verification`,async t=>{
  const f=await fixture(t);f.setState(change(baseState()));const result=await f.project();
  assert.equal(result.verificationState,'unknown');assert.equal(result.verificationAvailability,'unavailable');assert.equal(result.delivery.passed,false);assert.deepEqual(result.models,f.row.models);
});
test('state read failure keeps models recoverable and hides original exception details',async t=>{
  const f=await fixture(t);f.setFailure(new Error('password=secret-value SQL private_table'));const result=await f.status();
  assert.equal(result.requests[0].verificationState,'unknown');assert.equal(result.requests[0].delivery.passed,false);assert.deepEqual(result.requests[0].models,f.row.models);
  assert.doesNotMatch(JSON.stringify(result),/secret-value|private_table|password/);assert.equal(f.get().delivery.passed,true);
});
test('a definitively rejected admission is not treated as an executed rerun',async t=>{
  const f=await fixture(t),state=baseState();state.runs.push({runId:'not-executed',documentId:doc,status:'failed',admission:'rejected',executionAccepted:false,createdAt:timestamp(4),finishedAt:timestamp(5)});f.setState(state);
  assert.equal((await f.project()).deliveryPassed,true);
});
test('a new workflow without any successful receipt adds no status I/O',async t=>{
  const f=await fixture(t),row=f.get();row.delivery=null;row.previousDelivery=null;await f.store.save(row);
  const result=await f.status();assert.equal(result.requests[0].deliveryPassed,false);assert.equal(result.requests[0].verificationState,'unverified');assert.equal(f.calls.length,0);assert.deepEqual(result.requests[0].models,row.models);
});
test('previous verification remains historical while the current analysis round is unverified',async t=>{
  const f=await fixture(t),row=f.get();row.previousDelivery=row.delivery;row.delivery=null;await f.store.save(row);
  const result=await f.project();assert.equal(result.deliveryPassed,false);assert.equal(result.lastVerifiedDelivery.passed,true);assert.deepEqual(f.get().previousDelivery,row.previousDelivery);
  const summary=f.service.workflowSummary(scope.projectId,scope.sessionId,result);assert.equal(summary.completedAt,null);assert.equal(summary.lastVerifiedDelivery.elapsedMs,180000);
});
test('semantic.status and native.context agree on stale same-source execution without altering persistence',async t=>{
  const f=await fixture(t),before=await readFile(f.store.path,'utf8'),state=baseState();state.runs[0].finishedAt=timestamp(5);f.setState(state);
  const semantic=(await f.status()).requests[0],native=await f.service.call('native.context',{projectId:scope.projectId,sessionId:scope.sessionId});
  assert.equal(semantic.deliveryPassed,false);assert.equal(native.analysisWorkflow.deliveryPassed,false);assert.equal(native.analysisWorkflow.verificationState,semantic.verificationState);
  assert.equal(native.analysisWorkflow.completedAt,f.row.delivery.checkedAt);assert.equal(native.analysisWorkflow.completedElapsedMs,180000);assert.equal(native.analysisWorkflow.modelCount,1);
  assert.equal(await readFile(f.store.path,'utf8'),before);
});
test('native.context remains usable when only the additional verification status read fails',async t=>{
  const f=await fixture(t);f.setFailure(new Error('internal credentials'));
  const result=await f.service.call('native.context',{projectId:scope.projectId,sessionId:scope.sessionId});
  assert.equal(result.documents.length,1);assert.equal(result.analysisWorkflow.modelCount,1);assert.equal(result.analysisWorkflow.verificationState,'unknown');assert.equal(result.analysisWorkflow.deliveryPassed,false);assert.doesNotMatch(JSON.stringify(result),/credentials/);
});
test('UI requires current server observation and clean matching editor revision',()=>{
  const value={status:'published',verifiedRevision:revision,completedAt:timestamp(3),deliveryPassed:true,verificationState:'verified'};
  assert.equal(analysisProgressState(value,revision).finished,true);
  for(const patch of [{verificationState:undefined},{verificationState:'unknown',deliveryPassed:false},{verificationState:'changed',deliveryPassed:false},{verificationState:'running',deliveryPassed:false}])assert.equal(analysisProgressState({...value,...patch},revision).finished,false);
  assert.equal(analysisProgressState(value,revision,true).state,'changed');assert.equal(analysisProgressState(value,laterRevision).state,'changed');assert.equal(analysisProgressState(value,undefined).finished,false);
  assert.match(analysisProgressState({...value,verificationState:'unknown',deliveryPassed:false},revision).status,/暂不可用/);
});

for(const route of ['semantic.status','native.context'])for(const change of ['new-round','replace-receipt'])test(`${route} cannot attach an observation to a workflow changed during the state read (${change})`,async t=>{
  const f=await fixture(t),call=f.service.adapter.call;
  f.service.adapter.call=async(method,args)=>{const result=await call(method,args);if(method==='state'){
    const row=f.get();row.models=[...row.models,{modelId:'kept-model',modelVersion:1}];
    if(change==='new-round'){row.previousDelivery=row.delivery;row.delivery=null;row.analysisRound=2;}
    else row.delivery={...row.delivery,checkedAt:timestamp(6),evidence:['new-evidence']};
    await f.store.save(row);
  }return result;};
  const value=route==='semantic.status'?(await f.status()).requests[0]:(await f.service.call('native.context',{projectId:scope.projectId,sessionId:scope.sessionId})).analysisWorkflow;
  assert.equal(value.deliveryPassed,false);assert.equal(value.verificationState,'unknown');assert.equal(value.verification.reason,'WORKFLOW_CHANGED');
  assert.equal(route==='semantic.status'?value.models.length:value.modelCount,2);assert.equal(f.get().models.length,2);
  if(change==='new-round')assert.equal(value.analysisRound,2);
  else assert.equal(route==='semantic.status'?value.historicalDelivery.checkedAt:value.completedAt,timestamp(6));
});

test('a request added during the observation never inherits an earlier request observation',async t=>{
  const f=await fixture(t),call=f.service.adapter.call;
  f.service.adapter.call=async(method,args)=>{const value=await call(method,args);if(method==='state')await f.store.save({...baseRow(),requestId:'new-request',createdAt:timestamp(7),analysisRound:2});return value;};
  const result=await f.status(),added=result.requests.find(row=>row.requestId==='new-request');
  assert.ok(added);assert.equal(added.deliveryPassed,false);assert.equal(added.verificationState,'unknown');assert.equal(added.verification.reason,'WORKFLOW_CHANGED');
  assert.equal(result.requests.find(row=>row.requestId==='request').deliveryPassed,true);
});

test('changing only the selected modelRef invalidates an in-flight observation with unchanged model candidates',async t=>{
  const f=await fixture(t),call=f.service.adapter.call,models=f.get().models;
  f.service.adapter.call=async(method,args)=>{const value=await call(method,args);if(method==='state')await f.store.save({...f.get(),modelRef:{modelId:'selected-model',modelVersion:3}});return value;};
  const value=(await f.service.call('native.context',{projectId:scope.projectId,sessionId:scope.sessionId})).analysisWorkflow;
  assert.equal(value.deliveryPassed,false);assert.equal(value.verificationState,'unknown');assert.equal(value.verification.reason,'WORKFLOW_CHANGED');assert.deepEqual(f.get().models,models);
});

test('status next actions reuse current results or observe existing runs without reimporting models',async t=>{
  const f=await fixture(t);assert.equal((await f.status()).requests[0].nextAction,'reuse_verified_result');
  f.setState({...baseState(),runs:[{...baseState().runs[0],status:'running'}]});assert.equal((await f.status()).requests[0].nextAction,'observe_existing_run');
  f.setFailure(new Error('private'));assert.equal((await f.status()).requests[0].nextAction,'read_document_and_outputs_then_resume');
  const row=f.get();row.previousDelivery=row.delivery;row.delivery=null;row.analysisRound=2;await f.store.save(row);
  assert.equal((await f.status()).requests[0].nextAction,'read_document_and_outputs_then_resume');
});

test('native.context shows a newly admitted question separately from unchanged verified results without writing state',async t=>{
 const f=await fixture(t),before=await readFile(f.store.path,'utf8');let calls=0;
 const acceptedAt=Date.parse(timestamp(4));
 f.service.analysisTurn=async()=>{calls++;return {ownerSessionId:scope.sessionId,turnKey:'owner:42',startSeq:42,state:'processing',source:'native-user-inbox-event',acceptedAt,turnStartedAt:acceptedAt+100,observedAt:acceptedAt+1000,endedAt:null};};
 const read=()=>f.service.call('native.context',{projectId:scope.projectId,sessionId:scope.sessionId});
 for(let i=0;i<2;i++){
   const value=(await read()).analysisWorkflow;
   assert.equal(value.currentRequest.state,'processing');assert.equal(value.deliveryPassed,true);assert.equal(value.completedAt,f.row.delivery.checkedAt);assert.equal(value.completedElapsedMs,180000);assert.equal(value.analysisRound,1);
   const ui=analysisProgressState(value,revision);assert.equal(ui.finished,true);assert.equal(ui.requestActive,true);assert.match(ui.requestStatus,/正在处理本次问题/);
 }
 assert.equal(calls,2);assert.equal(f.service.analysisTurns.size,0);assert.equal(await readFile(f.store.path,'utf8'),before);
 f.service.analysisTurn=async()=>({ownerSessionId:scope.sessionId,turnKey:'owner:42',startSeq:42,state:'ended',source:'native-user-inbox-event',acceptedAt,turnStartedAt:acceptedAt+100,observedAt:acceptedAt+4000,endedAt:acceptedAt+3000,outcome:'completed'});
 const value=(await read()).analysisWorkflow,ui=analysisProgressState(value,revision);
 assert.equal(ui.finished,true);assert.equal(ui.requestActive,false);assert.equal(ui.requestStatus,'本次答复已结束');assert.equal(value.analysisRound,1);assert.equal(await readFile(f.store.path,'utf8'),before);
});

test('unavailable or mismatched host request status cannot invalidate a separately observed result or claim active work',async t=>{
 const f=await fixture(t);
 for(const read of [async()=>null,async()=>{throw new Error('private credentials');},async()=>({ownerSessionId:'foreign',state:'processing'}),async()=>({ownerSessionId:scope.sessionId,state:'ended',endedAt:null})]){
   f.service.analysisTurn=read;
   const value=(await f.service.call('native.context',{projectId:scope.projectId,sessionId:scope.sessionId})).analysisWorkflow;
   assert.equal(value.deliveryPassed,true);assert.equal(value.currentRequest.state,'unknown');assert.equal(analysisProgressState(value,revision).requestActive,false);assert.doesNotMatch(JSON.stringify(value),/private credentials/);
 }
});

test('fresh bound notebooks expose only real question progress before any semantic handoff exists',async t=>{
 const f=await fixture(t);f.store.rows.clear();const acceptedAt=Date.parse(timestamp(4));let turn={ownerSessionId:scope.sessionId,turnKey:'owner:42',startSeq:42,state:'processing',source:'native-user-inbox-event',acceptedAt,turnStartedAt:acceptedAt+100,observedAt:acceptedAt+5000,endedAt:null};
 f.service.analysisTurn=async()=>turn;
 const read=()=>f.service.call('native.context',{projectId:scope.projectId,sessionId:scope.sessionId});
 const before=await readFile(f.store.path,'utf8');
 for(const state of ['processing','ended','unknown']){
   turn={...turn,state,endedAt:state==='ended'?acceptedAt+3000:null,outcome:state==='ended'?'completed':null};
   const value=(await read()).analysisWorkflow;
   assert.equal(value.requestOnly,true);assert.equal(value.documentId,doc);assert.equal(value.currentRequest.state,state);
   assert.deepEqual(Object.keys(value).sort(),['currentRequest','documentId','requestOnly']);
   const ui=analysisProgressState(value,revision);assert.equal(ui.finished,false);assert.equal(ui.status,null);assert.equal(ui.requestActive,state==='processing');
 }
 assert.ok(f.calls.every(c=>c.method==='native.context'),'no extra document state query before any successful result');
 assert.equal(await readFile(f.store.path,'utf8'),before);assert.equal(f.store.rows.size,0);assert.equal(f.service.analysisTurns.size,0);
 assert.equal(f.service.workflowSummary(scope.projectId,scope.sessionId,undefined,turn),null,'without an actual binding no request-only document is invented');
 f.service.notebooks.rows.clear();f.service.analysisTurn=async()=>{throw new Error('must not observe an unbound session');};
 const unbound=await read();assert.equal(unbound.analysisWorkflow,null);assert.deepEqual(unbound.documents,[]);assert.equal(f.service.notebooks.rows.size,0);
});
