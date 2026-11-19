import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SemanticRequests,analysisWorkflowAuthority} from '../briefer-integration/service/semantic-requests.mjs';
import {semanticHandoff,isSourcePreview} from '../briefer-integration/service/semantic-handoff.mjs';
import {digest} from '../data-platform/semantic/definition.mjs';
import {validateReview,validationDigest} from '../data-platform/semantic/governance.mjs';
import {sharedDatasetInputCode} from '../integrations/briefer-extensions/python-output-contract.js';
const doc='11111111-1111-4111-a111-111111111111',blockId='22222222-2222-4222-a222-222222222222';
const runId='sem_'+'a'.repeat(32),modelId='mdl_'+'b'.repeat(32);
async function fixture(t){
  const path=await mkdtemp(join(tmpdir(),'semantic-handoff-'));t.after(()=>rm(path,{recursive:true,force:true}));
  const store=new SemanticRequests(join(path,'requests.json'));await store.initialize();
  const projects=[],models=[],calls=[];
  const block={id:blockId,language:'sql',source:'select * from public.orders limit 20',dataSourceId:'platform:p:conn',outputName:'source_data'};
  const source={connectionId:'conn',schema:'public',table:'orders'};
  let currentRun;
  const service={semanticRequests:store,emit(){},connectionCatalog:async()=>[{workspaceId:'p',connection:{id:'conn',provider:'postgresql',revision:1}},{workspaceId:'p',connection:{id:'other',provider:'postgresql',revision:1}}],adapter:{call:async method=>method==='read'?{blocks:[block]}:{outputs:[{producerBlockId:blockId,outputId:'preview-id',runId:'preview-run',stale:false,outputOwnershipHint:'sql-result'}]}},shared:{
    listModels:async()=>models,
    getConnectionSchema:async()=>({database:'sales',schemas:[{name:'public',tables:[{name:'orders',physicalName:'orders'}]}]}),
    listSemanticProjects:async()=>projects,
    saveSemanticProject:async project=>{calls.push('project');projects.push(project);return project;},
    getSchema:async()=>({source:{kind:'semantic-snapshot',connectionId:'conn',connectionRevision:1,database:'sales',logicalCandidate:{base:{schema:'public',table:'orders'}},capturedAt:'2026-10-21T00:00:00Z'}}),
    semanticWorkflow:async()=>currentRun,
    semanticAnalysisPublish:async(_input,options)=>{calls.push('publish');assert.equal(options.ownerSessionId,'owner');currentRun={...currentRun,status:'published',modelRef:{id:modelId,version:1}};return currentRun;},
    getModel:async()=>({id:modelId,version:1,name:'Sales',datasetId:'ds_model',datasetVersion:1})
  }};
  const args={projectId:'p',sessionId:'owner',documentId:doc,sourceBlockId:blockId,source,request:'看看订单金额',operationId:'prepare-1'};
  const options={analysisAuthority:analysisWorkflowAuthority};
  const prepare=(patch={})=>semanticHandoff(service,'semantic.prepare',{...args,...patch},options);
  const ready=()=>{
    const candidate={name:'Sales',base:{schema:'public',table:'orders',alias:'o'},questions:[]};
    const actor=role=>({role:`semantic-${role}`,sessionId:role,ownerSessionId:'owner'});
    currentRun={id:runId,ownerSessionId:'owner',originalRequest:args.request,revision:8,status:'validated',kind:'remote',connectionId:'conn',source:{database:'sales',connectionRevision:1},candidate,candidateHash:digest(candidate),candidateActor:actor('modeler'),publishTarget:{modelId:null,expectedVersion:null},analysisReport:{analysisHash:'hash',report:{questions:[]}},evidence:[]};
    currentRun.validation={passed:true,candidateHash:currentRun.candidateHash};currentRun.validationDigest=validationDigest(currentRun);currentRun.review=validateReview({candidateHash:currentRun.candidateHash,validationDigest:currentRun.validationDigest,analysisHash:'hash',decision:'passed',summary:'tested',findings:[]},currentRun,actor('reviewer'));return currentRun;
  };
  const complete=(requestId,patch={})=>semanticHandoff(service,'semantic.complete',{...args,requestId,runId,operationId:'complete-1',...patch},options);
  return {service,store,args,options,prepare,complete,ready,block,calls,models,projects,path};
}
test('handoff rejects model-claimed authority, wrong preview table, computed values and stale output',async t=>{
  const f=await fixture(t);
  await assert.rejects(semanticHandoff(f.service,'semantic.prepare',f.args,{analysisAuthority:'host-verified-analysis-coordinator'}),{code:'SEMANTIC_ROLE_FORBIDDEN'});
  for(const sql of ['select 1','select * from public.other limit 20','select count(*) from public.orders','select * from public.orders where 1=0']){f.block.source=sql;await assert.rejects(f.prepare(),{code:'SEMANTIC_SOURCE_MISMATCH'});}
  f.block.source='select * from public.orders limit 20';
  f.service.adapter.call=async method=>method==='read'?{blocks:[f.block]}:{outputs:[{producerBlockId:blockId,stale:true,outputOwnershipHint:'sql-result'}]};
  await assert.rejects(f.prepare(),{code:'SEMANTIC_SOURCE_NOT_SHOWN'});assert.equal(f.calls.length,0);
});
test('concurrent repeat and retry retain one request/project and exact immutable session scope',async t=>{
  const f=await fixture(t),[a,b]=await Promise.all([f.prepare(),f.prepare()]);
  assert.equal(a.requestId,b.requestId);assert.equal(f.calls.length,1);assert.equal(b.reused,true);
  await assert.rejects(f.prepare({request:'changed'}),{code:'OPERATION_CONFLICT'});
  const reloaded=new SemanticRequests(join(f.path,'requests.json'));await reloaded.initialize();
  const scope=await reloaded.resolveScope({header:{id:'child',agentPreset:'data-analyst',origin:'subagent',parentSession:'owner',delegationDepth:1},workspaceId:'p',readSessionHeader:async()=>({id:'owner',agentPreset:'data-analyst'})});
  assert.equal(scope.semanticProjectId,a.semanticProjectId);assert.equal(scope.ownerSessionId,'owner');
  await assert.rejects(f.prepare({operationId:'other',source:{...f.args.source,connectionId:'other'}}),{code:'SEMANTIC_DATABASE_SCOPE_LOCKED'});
  assert.throws(()=>reloaded.get('p','foreign',a.requestId),{code:'SEMANTIC_REQUEST_NOT_FOUND'});
});

test('repaired source cell rebinds one handoff and preserves its published model and original operation',async t=>{
  const f=await fixture(t),first=await f.prepare(),run=f.ready();await f.complete(first.requestId);
  const before=f.store.get('p','owner',first.requestId),delivery={passed:true,revision:9,checkedAt:'2026-10-21T00:00:00Z'};
  before.delivery=delivery;before.timings.deliveryElapsedMs=123;await f.store.save(before);
  const replacement='33333333-3333-4333-a333-333333333333';f.block.id=replacement;let reads=0;
  f.service.adapter.call=async method=>{reads++;return method==='read'?{blocks:[f.block]}:{outputs:[{producerBlockId:replacement,outputId:'replacement-output',runId:'replacement-run',stale:false,outputOwnershipHint:'sql-result'}]};};
  const patch={sourceBlockId:replacement,operationId:'prepare-repair'},rebound=await f.prepare(patch),after=f.store.get('p','owner',first.requestId);
  assert.equal(rebound.requestId,first.requestId);assert.equal(rebound.sourceRebound,true);assert.equal(reads,2);
  for(const key of ['key','bodyDigest','operationId','request','createdAt','status','runId','modelRef','models','source'])assert.deepEqual(after[key],before[key],key);
  assert.equal(after.sourceBlockId,replacement);assert.equal(after.sourceOutputId,'replacement-output');assert.equal(after.sourceRunId,'replacement-run');
  assert.equal(after.runId,run.id);assert.equal(after.delivery,null);assert.deepEqual(after.previousDelivery,delivery);assert.equal(after.timings.deliveryElapsedMs,undefined);
  assert.equal(after.analysisRound,2);assert.ok(Number.isFinite(Date.parse(after.analysisStartedAt)));assert.equal(after.events.at(-1).stage,'source_rebound');
  assert.deepEqual(f.calls,['project','publish']);assert.equal(f.store.list('p','owner').length,1);
  const retry=await f.prepare(patch);assert.equal(retry.sourceBlockId,replacement);assert.equal(reads,2);assert.equal(retry.analysisRound,2);
  assert.equal((await f.prepare()).sourceBlockId,replacement,'lost original prepare receipt must not undo the repair');
  await assert.rejects(f.prepare({...patch,request:'different request'}),{code:'OPERATION_CONFLICT'});
});

test('source rebind preserves an already started analysis round and previous delivery',async t=>{
  const f=await fixture(t),first=await f.prepare(),before=f.store.get('p','owner',first.requestId);
  before.delivery=null;before.previousDelivery={passed:true,revision:2};before.analysisRound=3;before.analysisStartedAt='2026-10-21T00:01:00Z';await f.store.save(before);
  const replacement='33333333-3333-4333-a333-333333333333';f.block.id=replacement;
  f.service.adapter.call=async method=>method==='read'?{blocks:[f.block]}:{outputs:[{producerBlockId:replacement,outputId:'replacement-output',runId:'replacement-run',stale:false,outputOwnershipHint:'sql-result'}]};
  const after=await f.prepare({sourceBlockId:replacement,operationId:'prepare-repair'});
  assert.equal(after.analysisRound,3);assert.equal(after.analysisStartedAt,before.analysisStartedAt);assert.deepEqual(after.previousDelivery,before.previousDelivery);assert.equal(after.delivery,null);
});

for(const failure of ['missing','wrong-table','wrong-connection','not-executed','stale'])test(`invalid replacement source (${failure}) cannot change the handoff`,async t=>{
  const f=await fixture(t),first=await f.prepare(),before=f.store.get('p','owner',first.requestId),replacement='33333333-3333-4333-a333-333333333333';
  f.block.id=replacement;if(failure==='wrong-table')f.block.source='select * from public.other limit 20';if(failure==='wrong-connection')f.block.dataSourceId='platform:p:other';
  f.service.adapter.call=async method=>method==='read'?{blocks:failure==='missing'?[]:[f.block]}:{outputs:failure==='not-executed'?[]:[{producerBlockId:replacement,outputId:'replacement-output',runId:'replacement-run',stale:failure==='stale',outputOwnershipHint:'sql-result'}]};
  await assert.rejects(f.prepare({sourceBlockId:replacement,operationId:'prepare-repair'}),{code:['wrong-table','wrong-connection'].includes(failure)?'SEMANTIC_SOURCE_MISMATCH':'SEMANTIC_SOURCE_NOT_SHOWN'});
  assert.deepEqual(f.store.get('p','owner',first.requestId),before);assert.deepEqual(f.calls,['project']);
});
test('matching versioned models reuse definitions without rebuilding or overwriting project names; unavailable models are reported',async t=>{
  const f=await fixture(t);f.models.push({id:modelId,version:3,name:'Sales',datasetId:'ds_model',datasetVersion:1});
  const first=await f.prepare();assert.equal(first.status,'model_available');assert.equal(first.models[0].snapshot.live,false);
  f.projects[0].name='User renamed';
  const second=await f.prepare({operationId:'different',request:'查看订单数'});assert.equal(second.status,'model_available');assert.equal(f.calls.length,1);assert.equal(f.projects[0].name,'User renamed');
  f.service.shared.getSchema=async()=>{throw new Error('old snapshot unavailable');};
  const third=await f.prepare({operationId:'third',request:'订单分布'});assert.equal(third.warnings.length,1);assert.equal(third.status,'needs_model');
});
test('only reviewed new models can complete; lost receipt recovery never republishes',async t=>{
  const f=await fixture(t),request=await f.prepare(),run=f.ready();
  run.publishTarget.modelId=modelId;await assert.rejects(f.complete(request.requestId),{code:'SEMANTIC_NEW_MODEL_ONLY'});
  f.ready().review.decision='changes_requested';await assert.rejects(f.complete(request.requestId),{code:'SEMANTIC_REVIEW_REQUIRED'});
  f.ready();const done=await f.complete(request.requestId);assert.equal(done.status,'published');assert.equal(done.modelRef.modelVersion,1);
  const retry=await f.complete(request.requestId);assert.equal(retry.reused,true);assert.equal(f.calls.filter(c=>c==='publish').length,1);
  assert.ok(done.timings.semanticMs>=0);
});

const lineFactCandidate=()=>({name:'Order lines',base:{schema:'public',table:'order_lines',alias:'l'},joins:[{relation:{schema:'public',table:'orders',alias:'o'},left:{table:'l',column:'order_id'},rightColumn:'id',cardinality:'many_to_one'}],questions:[]});
function reapprove(run){
  run.candidateHash=digest(run.candidate);run.validation={passed:true,candidateHash:run.candidateHash};run.validationDigest=validationDigest(run);
  run.review=validateReview({candidateHash:run.candidateHash,validationDigest:run.validationDigest,analysisHash:run.analysisReport.analysisHash,decision:'passed',summary:'reviewed related fact grain',findings:[]},run,{role:'semantic-reviewer',sessionId:'reviewer',ownerSessionId:'owner'});
}

test('handoff completes a reviewed related fact model without replacing the selected source preview',async t=>{
  const f=await fixture(t),request=await f.prepare(),run=f.ready();run.candidate=lineFactCandidate();reapprove(run);
  const done=await f.complete(request.requestId);assert.equal(done.status,'published');assert.equal(done.source.table,'orders');assert.equal(done.sourceBlockId,blockId);
  assert.equal(run.candidate.base.table,'order_lines');assert.equal(f.calls.filter(c=>c==='publish').length,1);
});

test('prepare finds models where the selected table is a connected relation and marks business coverage unverified',async t=>{
  const f=await fixture(t);f.models.push({id:modelId,version:2,name:'Line sales',datasetId:'ds_lines',datasetVersion:1});
  const candidate=lineFactCandidate();f.service.shared.getSchema=async()=>({source:{kind:'semantic-snapshot',connectionId:'conn',connectionRevision:1,database:'sales',logicalCandidate:candidate}});
  const request=await f.prepare();assert.equal(request.status,'model_available');assert.equal(request.models[0].sourceMatch.role,'joined');
  assert.equal(request.modelMatchScope,'source-participation-only');assert.match(request.nextAction,/check_coverage/);assert.match(request.modelCoverageCheck,/粒度/);
  candidate.joins[0].left.table='unrelated';const invalid=await f.prepare({operationId:'prepare-unrelated',request:'another question'});assert.equal(invalid.status,'needs_model');assert.equal(invalid.models.length,0);
});

test('historical canonical model names cannot match another table’s physical alias after a catalog refresh',async t=>{
  const f=await fixture(t);f.models.push({id:modelId,version:1,name:'Original table model',datasetId:'ds_a',datasetVersion:1});
  f.service.shared.getConnectionSchema=async()=>({database:'sales',schemas:[{name:'public',tables:[{name:'orders',physicalName:'table_a'},{name:'Other',physicalName:'orders'}]}]});
  const origin={kind:'semantic-snapshot',connectionId:'conn',connectionRevision:1,database:'sales',logicalCandidate:{base:{schema:'public',table:'orders',alias:'o'},joins:[]}};
  f.service.shared.getSchema=async()=>({source:origin});
  const first=await f.prepare({source:{connectionId:'conn',schema:'public',table:'Other'}});
  assert.equal(first.source.table,'Other');assert.equal(first.source.physicalTable,'orders');assert.equal(first.status,'needs_model');assert.deepEqual(first.models,[]);
  origin.logicalCandidate.base.table='Other';
  const second=await f.prepare({source:{connectionId:'conn',schema:'public',table:'Other'},operationId:'prepare-canonical',request:'another request'});
  assert.equal(second.status,'model_available');assert.equal(second.models[0].sourceMatch.table,'Other');
});

test('prepare cannot reuse a historical model through a duplicated canonical name or ambiguous input alias',async t=>{
  const f=await fixture(t);f.models.push({id:modelId,version:1,name:'Original orders',datasetId:'ds_a',datasetVersion:1});let modelReads=0;
  f.service.shared.listModels=async()=>{modelReads++;return f.models;};
  for(const [tables,input] of [
    [[{name:'orders',physicalName:'table_a'},{name:'orders',physicalName:'table_b'}],'table_b'],
    [[{name:'orders',physicalName:'table_a'},{name:'Other',physicalName:'orders'}],'orders']
  ]){
    f.service.shared.getConnectionSchema=async()=>({database:'sales',schemas:[{name:'public',tables}]});
    await assert.rejects(f.prepare({source:{connectionId:'conn',schema:'public',table:input}}),{code:'SEMANTIC_TABLE_AMBIGUOUS'});
  }
  assert.equal(modelReads,0);assert.equal(f.store.list('p','owner').length,0);assert.deepEqual(f.calls,[]);
});

test('connection-import lineage matches its explicit physical table without reinterpreting it as a logical alias',async t=>{
  const f=await fixture(t);f.models.push({id:modelId,version:1,name:'Imported table model',datasetId:'ds_a',datasetVersion:1});
  f.service.shared.getConnectionSchema=async()=>({database:'sales',schemas:[{name:'public',tables:[{name:'orders',physicalName:'table_a'},{name:'Other',physicalName:'orders'}]}]});
  const origin={kind:'connection-import',connectionId:'conn',connectionRevision:1,database:'sales',table:{schema:'public',name:'orders'}};
  f.service.shared.getSchema=async()=>({source:origin});
  const source={connectionId:'conn',schema:'public',table:'Other'},first=await f.prepare({source});
  assert.equal(first.status,'model_available');assert.equal(first.models[0].sourceMatch.referenceKind,'physical-import');
  origin.table.name='Other';
  const second=await f.prepare({source,operationId:'prepare-physical',request:'another request'});
  assert.equal(second.status,'needs_model','a logical-looking import name cannot match a different physical table');
  origin.table.name='orders';origin.kind='unrecognized-lineage';
  assert.equal((await f.prepare({source,operationId:'prepare-kind',request:'third request'})).status,'needs_model');
});

for(const failure of ['unrelated','disconnected','changed-revision','changed-database'])test(`handoff refuses invalid related fact source (${failure}) before publication`,async t=>{
  const f=await fixture(t),request=await f.prepare(),run=f.ready();run.candidate=lineFactCandidate();
  if(failure==='unrelated')run.candidate.joins=[];if(failure==='disconnected')run.candidate.joins[0].left.table='unknown';
  if(failure==='changed-revision')run.source.connectionRevision=2;if(failure==='changed-database')run.source.database='other';reapprove(run);
  await assert.rejects(f.complete(request.requestId),{code:'SEMANTIC_SOURCE_MISMATCH'});assert.equal(f.calls.includes('publish'),false);
});
test('published backend receipt can be recovered and busy publication never resubmits',async t=>{
  const f=await fixture(t),request=await f.prepare(),run=f.ready();run.status='publishing';
  assert.equal((await f.complete(request.requestId)).status,'publishing');assert.equal(f.calls.includes('publish'),false);
  run.status='published';run.modelRef={id:modelId,version:1};assert.equal((await f.complete(request.requestId)).status,'published');assert.equal(f.calls.includes('publish'),false);
});
test('completion accepts backend edge-whitespace normalization but rejects another question',async t=>{
  const f=await fixture(t),request=await f.prepare(),run=f.ready();
  run.originalRequest='不同的分析问题';
  await assert.rejects(f.complete(request.requestId),{code:'SEMANTIC_REQUEST_MISMATCH'});
  run.originalRequest=` \n${request.request}\t `;
  assert.equal((await f.complete(request.requestId)).status,'published');
});
test('source preview parser rejects joins and masquerading strings and permits explicit database-qualified Snowflake source',()=>{
  const pg={schema:'public',physicalTable:'orders'};
  assert.ok(isSourcePreview('SELECT id, amount FROM public.orders LIMIT 20',pg));
  for(const sql of ["select 'from public.orders'",'select * from public.other','select * from public.orders join public.other using(id)','select sum(amount) from public.orders','with orders as (select 1) select * from orders'])assert.equal(isSourcePreview(sql,pg),false);
  assert.ok(isSourcePreview('SELECT * FROM SALES.PUBLIC.ORDERS LIMIT 20',{provider:'snowflake',database:'SALES',schema:'PUBLIC',physicalTable:'ORDERS'}));
});
test('dataset handoff requires exact fixed-version import source, not arbitrary Python',async t=>{
  const f=await fixture(t);f.service.sharedSchema=async()=>({workspaceId:'p',version:2});f.block.language='python';
  const source={datasetId:'ds_source',datasetVersion:2};
  f.block.source='source_data = other_data';await assert.rejects(f.prepare({source}),{code:'SEMANTIC_SOURCE_MISMATCH'});
  f.block.source=sharedDatasetInputCode({datasetId:'ds_source',version:2,dataframeName:'source_data'});assert.equal((await f.prepare({source})).status,'needs_model');
});
