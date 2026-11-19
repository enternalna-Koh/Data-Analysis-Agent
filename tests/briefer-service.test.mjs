import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BrieferService} from '../briefer-integration/service/index.mjs';
import {validate,definitions} from '../briefer-integration/contracts/index.mjs';
import {createBrieferTools} from '../briefer-integration/dsh-adapter/tools.mjs';
import {BrieferClient} from '../briefer-integration/adapter/client.mjs';
import {createBrieferDataAdapter} from '../data-platform/adapters/briefer.mjs';

const projectId='p_1234567890abcdef12345678',documentId='aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',runId='bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb';
const revision='a'.repeat(64),nextRevision='b'.repeat(64);
const update={projectId,documentId,language:'python',source:'print(42)',expectedRevision:revision,operationId:'op-write'};

test('malformed notebook revision reports its actual length before any mutation and exact correction remains usable',async t=>{
  const {service,calls}=await fixture(t);
  // Real failure: an Agent added one character while copying a valid read receipt.
  const actual='88c1faad1da37d391ca53da2f5b5b9cced7ac76e27ca12c6c76566e839c6ca43';
  const mistyped='88c1faad1da37d391ca53da2f5b5b9bcced7ac76e27ca12c6c76566e839c6ca43';
  await assert.rejects(service.call('write',{...update,expectedRevision:mistyped}),error=>{
    assert.equal(error.code,'REVISION_REQUIRED');
    assert.match(error.message,/64 位小写十六进制/);assert.match(error.message,/收到 65 字符/);
    assert.match(error.message,/逐字复制/);assert.match(error.message,/尚未提交/);
    assert.deepEqual(error.details,{field:'expectedRevision',expectedLength:64,receivedType:'string',receivedLength:65,submitted:false});
    return true;
  });
  assert.deepEqual(calls,[],'invalid input cannot reach an adapter or create a partial notebook mutation');
  await service.call('write',{...update,expectedRevision:actual});
  assert.equal(calls.length,1);assert.equal(calls[0].method,'write');
  assert.equal(calls[0].args.expectedRevision,actual,'forward the exact copied version without normalization or latest-version substitution');
  assert.equal(calls[0].args.operationId,update.operationId,'a format error rejected before submission does not require a new operation id');
});

test('notebook revision format remains strict for missing, non-string and plausible malformed values',()=>{
  for(const value of [undefined,null,123,'A'.repeat(64),'g'.repeat(64),'a'.repeat(63),'a'.repeat(65),` ${revision}`]){
    assert.throws(()=>validate('write',{...update,expectedRevision:value}),error=>{
      assert.equal(error.code,'REVISION_REQUIRED');
      assert.equal(error.details.receivedLength,typeof value==='string'?value.length:null);
      assert.equal(error.details.submitted,false);
      return true;
    });
  }
  validate('write',update);
});
test('test and production hosts use distinct stable Briefer project namespaces',async()=>{
  const ids=[];const fetcher=async(url,request)=>{ids.push(JSON.parse(request.body).args.projectId);return {ok:true,json:async()=>({ok:true,value:{}})};};
  for(const namespace of ['site','test','site'])await new BrieferClient({key:'test',apiUrl:'http://local'},fetcher,namespace).call('documents',{projectId});
  assert.equal(ids[0],ids[2]);assert.notEqual(ids[0],ids[1]);assert.match(ids[0],/^p_[a-f0-9]{24}$/);
});
test('metric presentation is compiled once and persisted through the pinned Briefer bridge',async t=>{
  const {service,adapter,calls}=await fixture(t);
  const producerBlockId='22222222-2222-4222-a222-222222222222';
  const input={producerBlockId,outputName:'sales',binding:'pinned',pinnedOutputId:'fixed'};
  adapter.call=async(method,args)=>{
    calls.push({method,args});
    if(method==='outputs.read')return {summary:{outputId:'fixed',producerBlockId,name:'sales',rowCount:1,completeness:'complete',columns:[{key:'amount',type:'number'}]},rows:[{amount:7799}]};
    return {documentId,revision:nextRevision,blockId:'33333333-3333-4333-a333-333333333333'};
  };
  const display={kind:'metric',metric:{field:'amount',aggregation:'sum',decimals:2}};
  await service.call('gw.write',{projectId,documentId,input,display,autoRun:false,expectedRevision:revision,operationId:'metric-bridge'});
  const write=calls.find(call=>call.method==='gw.write');assert(write);
  assert.equal(write.args.display,undefined,'presentation must not use the legacy display contract twice');
  assert.deepEqual(write.args.gw.display.metric,display.metric);assert.equal(write.args.gw.display.kind,'metric');
  assert.deepEqual(write.args.gw.input,input);assert.equal(calls.filter(call=>call.method==='run').length,0);
});
async function fixture(t){
  const directory=await mkdtemp(join(tmpdir(),'briefer-service-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const calls=[];
  const adapter={call:async(method,args)=>{calls.push({method,args});return {documentId,revision:nextRevision};}};
  const analysis={call:async(method,args)=>{if(method==='projects')return [{id:projectId,name:'Test'}];calls.push({method,args});return {datasetId:'ds_test',datasetVersion:1};}};
  const service=new BrieferService({adapter,analysis,draftPath:join(directory,'drafts.json'),prepareTimeoutMs:40});
  await service.initialize();t.after(()=>service.dispose());return {service,adapter,analysis,calls,directory};
}
test('contract accepts empty block title and no selected document, rejects invalid publication',()=>{
  validate('write',{...update,title:''});validate('view.report',{documentId:null});
  assert.throws(()=>validate('create',{title:'',operationId:'x'}),{code:'INVALID_TITLE'});
  assert.throws(()=>validate('publish',{projectId,documentId,runId,operationId:'x'}),{code:'INVALID_RESULT'});
  assert.throws(()=>validate('import_dataset',{...update,datasetId:'ds',datasetVersion:0}),{code:'INVALID_DATASET'});
});
test('AI waits for manual draft, allows its flush, then detects changed revision',async t=>{
  const {service,adapter}=await fixture(t);let current=revision;
  adapter.call=async(method,args)=>{if(args.expectedRevision!==current)throw Object.assign(new Error('changed'),{code:'VERSION_CONFLICT'});current=nextRevision;return {documentId,revision:current};};
  const binding=await service.call('view.register',{projectId,documentId});
  await service.call('view.report',{projectId,documentId,...binding,dirty:true});
  let completed;
  service.subscribe(event=>{if(event.type==='prepare')completed=(async()=>{
    await service.call('write',{...update,...binding,operationId:'manual-flush'});
    await service.call('view.report',{projectId,documentId,...binding,dirty:false,displayedRevision:nextRevision});
    await service.call('view.ack',{projectId,...binding,barrierId:event.barrierId,ok:true});
  })();});
  await assert.rejects(service.call('write',update),{code:'VERSION_CONFLICT'});await completed;
  assert.equal(current,nextRevision);assert.equal(service.barriers.size,0);
});
test('offline dirty view survives restart and blocks overwriting until restored',async t=>{
  const {service,adapter,analysis,directory}=await fixture(t);
  const binding=await service.call('view.register',{projectId,documentId});
  await service.call('view.report',{projectId,documentId,...binding,dirty:true});
  const restarted=new BrieferService({adapter,analysis,draftPath:join(directory,'drafts.json')});await restarted.initialize();
  await assert.rejects(restarted.call('write',update),{code:'DRAFT_CONFLICT'});
  const restored=await restarted.call('view.register',{projectId,documentId,viewId:binding.viewId});
  assert.equal(restarted.publicViews(projectId)[0].dirty,true);
  await restarted.call('view.report',{projectId,documentId,...restored,dirty:false});
  await restarted.call('write',{...update,...restored});
  await assert.rejects(restarted.call('view.report',{projectId,...restored,viewToken:'wrong'}),{code:'VIEW_NOT_FOUND'});
});

test('legacy recovery atomically refuses an active lease and preserves its token and dirty guard',async t=>{
  const {service}=await fixture(t),binding=await service.call('view.register',{projectId,documentId});
  await service.call('view.report',{projectId,documentId,...binding,dirty:true});
  await assert.rejects(service.call('view.register',{projectId,documentId,viewId:binding.viewId,recoverOffline:true}),error=>{
    assert.equal(error.code,'VIEW_LEGACY_ACTIVE');assert.equal(error.details.dirty,true);assert.ok(error.details.retryAfterMs>0);return true;
  });
  assert.equal(service.views.get(binding.viewId).token,binding.viewToken);assert.equal(service.views.get(binding.viewId).dirty,true);
  await service.call('view.report',{projectId,documentId,...binding,dirty:true});
  await assert.rejects(service.call('view.register',{projectId,documentId,viewId:binding.viewId,recoverOffline:'true'}),{code:'INVALID_ARGUMENT'});
});

test('legacy recovery accepts only matching expired scope and concurrent claims cannot both rotate the token',async t=>{
  const {service}=await fixture(t),binding=await service.call('view.register',{projectId,documentId});
  await service.call('view.report',{projectId,documentId,...binding,dirty:true});
  const prior=service.views.get(binding.viewId);prior.lastSeen=Date.now()-31000;
  await assert.rejects(service.call('view.register',{projectId,documentId:runId,viewId:binding.viewId,recoverOffline:true}),{code:'VIEW_DOCUMENT_MISMATCH'});
  const input={projectId,documentId,viewId:binding.viewId,recoverOffline:true};
  const outcomes=await Promise.allSettled([service.call('view.register',input),service.call('view.register',input)]);
  assert.equal(outcomes.filter(value=>value.status==='fulfilled').length,1);
  assert.equal(outcomes.find(value=>value.status==='rejected').reason.code,'VIEW_LEGACY_ACTIVE');
  const restored=outcomes.find(value=>value.status==='fulfilled').value;
  assert.equal(restored.viewId,binding.viewId);assert.notEqual(restored.viewToken,binding.viewToken);
  assert.equal(service.views.get(binding.viewId).dirty,true);
  await assert.rejects(service.call('view.report',{projectId,documentId,...binding,dirty:false}),{code:'VIEW_NOT_FOUND'});
  await assert.rejects(service.call('view.close',{projectId,...binding}),{code:'VIEW_NOT_FOUND'});
  assert.equal(service.views.get(binding.viewId).token,restored.viewToken);assert.equal(service.views.get(binding.viewId).dirty,true);
});

test('closed legacy drafts recover immediately while project, session and document boundaries remain enforced',async t=>{
  const {service}=await fixture(t),binding=await service.call('view.register',{projectId,documentId});
  await service.call('view.report',{projectId,documentId,...binding,dirty:true});
  await service.call('view.close',{projectId,...binding});
  const prior=service.views.get(binding.viewId),input={projectId,documentId,viewId:binding.viewId,recoverOffline:true};
  prior.projectId='foreign-project';await assert.rejects(service.call('view.register',input),{code:'VIEW_SCOPE_CONFLICT'});prior.projectId=projectId;
  prior.sessionId='another-session';await assert.rejects(service.call('view.register',input),{code:'SESSION_SCOPE_MISMATCH'});prior.sessionId=null;
  prior.dirty=false;await assert.rejects(service.call('view.register',{...input,documentId:runId}),{code:'VIEW_DOCUMENT_MISMATCH'});prior.dirty=true;
  assert.equal(prior.token,binding.viewToken);assert.equal(prior.dirty,true);
  // Older standalone records may predate the nullable sessionId field.
  delete prior.sessionId;
  const restored=await service.call('view.register',input);
  assert.equal(restored.viewId,binding.viewId);assert.notEqual(restored.viewToken,binding.viewToken);
  assert.equal(service.views.get(binding.viewId).dirty,true);
});
test('unresponsive panel times out without writing and releases lock',async t=>{
  const {service,calls}=await fixture(t);await service.call('view.register',{projectId,documentId});
  await assert.rejects(service.call('write',update),{code:'DRAFT_CONFLICT'});
  assert.equal(calls.length,0);assert.equal(service.barriers.size,0);
});
test('authenticated native panel saves its own draft without clearing or waiting for other drafts',async t=>{
  const {service,calls}=await fixture(t);
  const source=await service.call('view.register',{projectId,documentId});
  const offline=await service.call('view.register',{projectId,documentId});
  const online=await service.call('view.register',{projectId,documentId});
  for(const binding of [source,offline,online])await service.call('view.report',{projectId,documentId,...binding,dirty:true,displayedRevision:revision});
  await service.call('view.close',{projectId,...offline});
  const othersBefore=service.publicViews(projectId).filter(v=>v.id!==source.viewId);
  const events=[];service.subscribe(event=>events.push(event));
  const request={projectId,documentId,...source,update:'AA==',expectedRevision:revision,operationId:'panel-sync'};
  const result=await service.call('native.sync',request);
  assert.equal(result.revision,nextRevision);
  assert.deepEqual(service.publicViews(projectId).filter(v=>v.id!==source.viewId),othersBefore,'saving cannot acknowledge or clear another panel draft');
  assert.equal(service.publicViews(projectId).find(v=>v.id===source.viewId).dirty,true,'only the panel can report that its submitted generation is clean');
  assert.equal(events.some(event=>event.type==='prepare'),false);
  assert.equal(calls.at(-1).method,'native.sync');
  assert.equal(calls.at(-1).args.expectedRevision,revision);
  assert.equal(calls.at(-1).args.operationId,'panel-sync');
  assert.equal(calls.at(-1).args.viewToken,undefined,'lease stays at the gateway boundary');
});
test('native save exemption requires a valid current lease for the exact document',async t=>{
  const {service,calls}=await fixture(t);
  const previous=await service.call('view.register',{projectId,documentId});
  const current=await service.call('view.register',{projectId,documentId,viewId:previous.viewId});
  const request={projectId,documentId,update:'AA==',expectedRevision:revision,operationId:'scoped-sync'};
  await assert.rejects(service.call('native.sync',{...request,...previous}),{code:'VIEW_NOT_FOUND'});
  await assert.rejects(service.call('native.sync',{...request,...current,viewToken:'incorrect'}),{code:'VIEW_NOT_FOUND'});
  await assert.rejects(service.call('native.sync',{...request,...current,documentId:runId}),{code:'VIEW_DOCUMENT_MISMATCH'});
  assert.equal(calls.length,0);
});
test('agent writes, execution, publication and native sync without a panel retain the offline-draft barrier',async t=>{
  const {service,calls}=await fixture(t);
  const offline=await service.call('view.register',{projectId,documentId});
  await service.call('view.report',{projectId,documentId,...offline,dirty:true});
  await service.call('view.close',{projectId,...offline});
  for(const method of ['write','run','rename','native.sync','native.publish']){
    await assert.rejects(service.call(method,{...update,title:'Renamed',update:'AA==',operationId:`blocked-${method}`}),{code:'DRAFT_CONFLICT'});
  }
  assert.equal(calls.length,0);
  assert.equal(service.publicViews(projectId).find(v=>v.id===offline.viewId).dirty,true);
});
test('manual native flush participates in an existing agent prepare without bypassing the agent revision conflict',async t=>{
  const {service,adapter}=await fixture(t);let current=revision;
  adapter.call=async(method,args)=>{
    if(args.expectedRevision!==current)throw Object.assign(new Error('changed'),{code:'VERSION_CONFLICT'});
    current=nextRevision;return {documentId,revision:current};
  };
  const panel=await service.call('view.register',{projectId,documentId});
  await service.call('view.report',{projectId,documentId,...panel,dirty:true});
  let flush;
  service.subscribe(event=>{if(event.type==='prepare')flush=(async()=>{
    await service.call('native.sync',{projectId,documentId,...panel,update:'AA==',expectedRevision:revision,operationId:'barrier-flush'});
    await service.call('view.report',{projectId,documentId,...panel,dirty:false,displayedRevision:nextRevision});
    await service.call('view.ack',{projectId,...panel,barrierId:event.barrierId,ok:true});
  })();});
  await assert.rejects(service.call('write',update),{code:'VERSION_CONFLICT'});await flush;
  assert.equal(current,nextRevision);assert.equal(service.barriers.size,0);
});
test('a remounted view cannot be closed or changed by the previous runtime',async t=>{
  const {service}=await fixture(t);
  const previous=await service.call('view.register',{projectId,documentId});
  const current=await service.call('view.register',{projectId,documentId,viewId:previous.viewId});
  assert.equal(current.viewId,previous.viewId,'Reconnect preserves the draft/view identity');
  assert.notEqual(current.viewToken,previous.viewToken,'Each mounted runtime owns a new lease');
  await assert.rejects(service.call('view.close',{projectId,...previous}),{code:'VIEW_NOT_FOUND'});
  await assert.rejects(service.call('view.report',{projectId,documentId,...previous,dirty:true}),{code:'VIEW_NOT_FOUND'});
  await service.call('view.report',{projectId,documentId,...current,dirty:false});
  assert.equal(service.publicViews(projectId)[0].online,true);
  assert.equal(service.publicViews(projectId)[0].dirty,false);
  await service.call('view.close',{projectId,...current});
  assert.equal(service.publicViews(projectId).length,0);
});
test('publication requires complete successful result and persists source lineage',async t=>{
  const {service,adapter,calls}=await fixture(t);let truncated=true;
  const args={projectId,documentId,runId,dataframeName:'result',name:'Result',operationId:'publish'};
  adapter.call=async(method,args)=>args.dataframeName?{rows:[{amount:100},{amount:200}]}:{status:'succeeded',sourceRevision:revision,dataframes:[{name:'result',rowCount:2,truncated}]};
  await assert.rejects(service.call('publish',args),{code:'INCOMPLETE_RESULT'});
  truncated=false;const value=await service.call('publish',args);
  assert.deepEqual(calls.find(c=>c.method==='import').args.rows,[{amount:100},{amount:200}]);
  assert.equal((await service.publications.read(projectId,value.datasetId)).sourceRevision,revision);
});
test('input bridge fixes dataset version and maps stable field IDs to column names',async t=>{
  const {service,analysis,calls}=await fixture(t);
  analysis.call=async method=>method==='projects'?[{id:projectId}]:{dataset:{id:'ds',name:'Source',datasetVersion:2,fields:[{fid:'f1',name:'amount'}],rows:[{f1:42}]}};
  await assert.rejects(service.call('import_dataset',{...update,datasetId:'ds',datasetVersion:1}),{code:'DATASET_VERSION_CONFLICT'});
  const value=await service.call('import_dataset',{...update,datasetId:'ds',datasetVersion:2});
  assert.equal(value.input.dataframeName,'data');
  assert.equal(value.input.source,'analysis-legacy-inline');
  assert.equal(calls.find(call=>call.method==='write').args.outputName,'data');
  const source=calls.at(-1).args.source;const encoded=source.match(/b64decode\("([^"]+)"\)/)[1];
  assert.deepEqual(JSON.parse(Buffer.from(encoded,'base64').toString()),[{amount:42}]);
});
test('shared input bridge writes a dataset reference without embedding rows',async t=>{
  const {service,calls}=await fixture(t);
  service.shared=createBrieferDataAdapter({baseUrl:'http://data.test',fetcher:async url=>{
    assert.equal(url,'http://data.test/api/data/v1/datasets/ds_shared/schema?version=2');
    return {ok:true,json:async()=>({ok:true,value:{id:'ds_shared',workspaceId:projectId,name:'Shared source',version:2,rowCount:2405,columns:[{name:'line',type:'text'},{name:'amount',type:'number'}]}})};
  }});
  const value=await service.call('import_shared_dataset',{...update,datasetId:'ds_shared',datasetVersion:2});
  assert.equal(value.input.source,'shared-data-platform');
  assert.equal(value.input.datasetVersion,2);
  assert.equal(calls.find(call=>call.method==='write').args.outputName,'data');
  assert.deepEqual(calls.map(c=>c.method),['write']);
  const source=calls.findLast(c=>c.method==='write').args.source;
  assert.match(source,/DATA_PLATFORM_API_URL/);
  assert.match(source,/_DATASET = "ds_shared"/);
  assert.match(source,/_VERSION = 2/);
  assert.ok(Buffer.byteLength(source)<2000);
  assert.doesNotMatch(source,/base64\.b64decode|import json, base64/);
});
test('shared import reports unavailable service instead of using the legacy bridge',async t=>{
  const {service,calls}=await fixture(t);
  service.shared=createBrieferDataAdapter({baseUrl:'http://data.test',fetcher:async()=>{
    throw Object.assign(new Error('Shared service unavailable'),{code:'ECONNREFUSED'});
  }});
  await assert.rejects(service.call('import_shared_dataset',{...update,datasetId:'ds_shared',datasetVersion:1}),{code:'ECONNREFUSED'});
  assert.deepEqual(calls,[],'No legacy export or notebook write is allowed on shared service failure');
});

test('Notebook shared dataset reads and imports enforce workspace ownership while retaining public examples',async t=>{
  const {service,calls}=await fixture(t);
  let workspaceId='p_aaaaaaaaaaaaaaaaaaaaaaaa';
  service.shared={getSchema:async()=>({id:'ds_shared',workspaceId,name:'Source',version:1}),inputCode:()=> 'data = None'};
  const input={...update,datasetId:'ds_shared',datasetVersion:1,autoRun:false};
  for(const method of ['shared_schema','import_shared_dataset']){
    await assert.rejects(service.call(method,method==='shared_schema'?{projectId,datasetId:'ds_shared'}:input),{code:'DATASET_SCOPE_MISMATCH',status:403});
  }
  assert.deepEqual(calls,[],'A foreign dataset must be rejected before writing or running a Notebook block');
  for(workspaceId of [projectId,'default']){
    assert.equal((await service.call('shared_schema',{projectId,datasetId:'ds_shared'})).workspaceId,workspaceId);
    assert.equal((await service.call('import_shared_dataset',input)).input.datasetId,'ds_shared');
  }
  assert.deepEqual(calls.map(call=>call.method),['write','write']);
});

test('Notebook catalogs reject foreign workspace overrides and preserve own plus default listings',async t=>{
  const {service}=await fixture(t),lookups=[];
  const list=async workspaceId=>{lookups.push(workspaceId);return [{id:workspaceId,workspaceId}];};
  service.shared={listFiles:list,listDatasets:list};
  for(const method of ['shared_files','shared_datasets']){
    await assert.rejects(service.call(method,{projectId,workspaceId:'p_aaaaaaaaaaaaaaaaaaaaaaaa'}),{code:'DATASET_SCOPE_MISMATCH',status:403});
    assert.deepEqual(lookups,[],'Reject before querying another workspace');
  }
  assert.deepEqual((await service.call('shared_datasets',{projectId})).map(row=>row.workspaceId),[projectId,'default']);
  assert.deepEqual((await service.call('shared_files',{projectId,workspaceId:'default'})).map(row=>row.workspaceId),['default']);
});
test('DSH tools derive project from native session rather than user parameters',async()=>{
  let received;
  const tools=createBrieferTools({defineTool:x=>x,project:async cwd=>{assert.equal(cwd,'D:/work');return {id:projectId};},service:{call:(method,args)=>{received=args;return {documentId,blocks:[],revision};}},defaultWorkspace:'D:/fallback'});
  assert.deepEqual(tools.map(tool=>tool.name),definitions.map(definition=>definition.name));
  await tools.find(t=>t.name==='briefer_read_document').execute({documentId,projectId:'other'},{agent:{session:{header:{cwd:'D:/work'}}}});
  assert.equal(received.projectId,projectId);
  await tools.find(t=>t.name==='briefer_list_models').execute({projectId:'other'},{agent:{session:{header:{cwd:'D:/work'}}}});
  assert.equal(received.projectId,projectId);
});

test('model import materializes the fixed version and reuses reference input without executing',async t=>{
  const {service,calls}=await fixture(t); const modelId='mdl_'+'1'.repeat(32);
  const adapter=createBrieferDataAdapter({baseUrl:'http://data.test',fetcher:async()=>({ok:true,json:async()=>({ok:true,value:{id:'ds_model',workspaceId:projectId,name:'模型结果',version:1}})})});
  service.shared={...adapter,materializeModel:async args=>{assert.deepEqual(args,{workspaceId:projectId,modelId,version:2});return{id:'ds_model',version:1};}};
  const value=await service.call('import_model',{...update,modelId,modelVersion:2});
  assert.equal(value.input.datasetId,'ds_model');
  assert.deepEqual(calls.map(c=>c.method),['write']);
  assert.match(calls[0].args.source,/_DATASET = "ds_model"/);
  assert.doesNotMatch(calls[0].args.source,/base64/);
});
