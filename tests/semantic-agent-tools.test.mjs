import test from 'node:test';
import assert from 'node:assert/strict';
import {createSemanticScope,createEditorContexts,createEditorContextHttp,createNativeSessionHeaderReader} from '../semantic-modeling/dsh-adapter/context.mjs';
import {createSemanticTools,semanticToolNames,semanticOperationId} from '../semantic-modeling/dsh-adapter/tools.mjs';
import {waitForPoll} from '../semantic-modeling/dsh-adapter/progress.mjs';
import {modelYaml} from '../data-platform/models/yaml.mjs';
import {workflowYaml} from '../data-platform/semantic/yaml.mjs';
import {defineTool} from '../dsh-web/profiles/web/node_modules/@deepseek-ai/dsh-tools/lib/index.js';

const modelId='mdl_'+'a'.repeat(32),otherId='mdl_'+'b'.repeat(32);
const scope={workspaceId:'p_test',semanticProjectId:'smp_project',sessionId:'session-one',ownerSessionId:'session-one'};
const header={id:scope.sessionId,cwd:'D:/work'};
const model={id:modelId,workspaceId:scope.workspaceId,semanticProjectId:scope.semanticProjectId,version:3,name:'订单',description:'订单总额',datasetId:'ds_orders',datasetVersion:1,dimensions:['国家'],measures:[{name:'金额',aggregate:'sum',field:'金额'}]};
const schema={workspaceId:'p_test',version:1,columns:[{name:'国家',type:'text'},{name:'金额',type:'number'}]};
function fixture(polling){
  const calls=[],actors=[],contexts=createEditorContexts();let role='semantic-modeler';
  const adapter={
    listSemanticProjects:async()=>[{id:scope.semanticProjectId,source:{kind:"connection",connectionId:"builtin-postgres"}}],
    listModels:async()=>[model,{...model,id:otherId,semanticProjectId:'smp_other'}],
    getModel:async(_workspace,id)=>id===modelId?model:{...model,id:otherId,semanticProjectId:'smp_other'},
    getSchema:async()=>schema,
    semanticWorkflow:async input=>{calls.push(input);return {id:'run-1',revision:1,status:'draft',publishTarget:{modelId:null}};},
    semanticAgentWorkflow:async(input,options)=>{actors.push(options.actor);return adapter.semanticWorkflow(input);},
    saveModel:async input=>{calls.push(input);return {...model,...input,version:4};},
    queryModel:async input=>{calls.push(input);return {rows:[],version:input.version};}
  };
  const tools=createSemanticTools({adapter,contexts,scopeForHeader:async value=>{assert.equal(value,header);return scope;},defineTool:spec=>spec,polling,roleForExecution:()=>role});
  const call=(name,args={},signal=new AbortController().signal)=>tools.find(t=>t.name===name).execute(args,{agent:{session:{header}},signal});
  return {adapter,contexts,calls,actors,tools,call,setRole:value=>{role=value;}};
}

test('native semantic tool schemas compile through the installed official DSH defineTool',()=>{
  const f=fixture();const compiled=createSemanticTools({adapter:f.adapter,contexts:f.contexts,scopeForHeader:async()=>scope,defineTool});
  assert.equal(compiled.length,11);assert.deepEqual(compiled.map(t=>t.name),semanticToolNames);
});
test('start tool exposes and forwards the original analysis request separately from task context',async()=>{
  const f=fixture();f.setRole('semantic-analyst');
  assert.equal(f.tools.find(t=>t.name==='semantic_start_analysis').parameters.request.type,'string');
  const request=' 用账单国家比较销售额。\n保留原始口径 ';
  await f.call('semantic_start_analysis',{connectionId:'builtin-postgres',request,operationId:'start-original'});
  assert.equal(f.calls.at(-1).request,request);
});

test('existing snapshot edits reject accidental remote routing before any workflow mutation',async()=>{
  const f=fixture();f.setRole('semantic-analyst');
  f.contexts.set(scope,{modelId,expectedVersion:model.version,text:modelYaml(model)});
  const target={modelId,expectedVersion:model.version,operationId:'same-source'};
  for(const refreshRemote of [undefined,false])await assert.rejects(f.call('semantic_start_analysis',{...target,connectionId:'con_snowflake',...(refreshRemote===undefined?{}:{refreshRemote})}),{code:'SEMANTIC_REMOTE_REFRESH_INTENT_REQUIRED'});
  assert.equal(f.calls.length,0);assert.equal(f.actors.length,0,'no run is created by the rejected accidental refresh');
  f.adapter.semanticWorkflow=async input=>{f.calls.push(input);return {id:'edit-run',kind:'model_edit',revision:1,status:'draft',source:{provider:'dataset',datasetId:model.datasetId,datasetVersion:model.datasetVersion},connectionId:null,publishTarget:{modelId,expectedVersion:model.version}};};
  const edit=await f.call('semantic_start_analysis',target);
  assert.equal(f.calls.at(-1).connectionId,undefined);assert.equal(edit.queryContext.kind,'dataset');assert.equal(edit.queryContext.sourceQuery.relation,'source');assert.equal(edit.publishTarget.modelId,modelId);
  await f.call('semantic_start_analysis',{...target,operationId:'explicit-refresh',connectionId:'con_snowflake',refreshRemote:true});
  assert.equal(f.calls.at(-1).connectionId,'con_snowflake');assert.equal(f.calls.at(-1).modelId,modelId);assert.equal(f.calls.at(-1).expectedVersion,model.version);
  assert.equal(f.calls.at(-1).refreshRemote,undefined,'intent flag stays in the native call and does not change the existing service contract');
});

test('Snowflake lineage keeps fixed models on existing local query tools with exact model and dataset versions',async()=>{
  const f=fixture();f.setRole('semantic-analyst');
  f.adapter.getSchema=async()=>({...schema,physicalSchema:'workspace_data',physicalTable:'snapshot_v1',source:{kind:'connection-import',connectionId:'con_snowflake'}});
  const value=await f.call('semantic_get_model',{modelId});
  assert.equal(value.source.source.connectionId,'con_snowflake','lineage is retained as evidence');
  assert.equal(value.queryContext.kind,'dataset');assert.equal(value.queryContext.datasetId,model.datasetId);assert.equal(value.queryContext.datasetVersion,1);
  assert.deepEqual(value.queryContext.startAnalysis,{modelId,expectedVersion:3});assert.equal(value.queryContext.startAnalysis.connectionId,undefined);
  const plan=value.queryContext.modelQuery;
  await f.call(plan.tool,plan.arguments);
  assert.deepEqual(f.calls.at(-1),{modelId,version:3,limit:20,workspaceId:scope.workspaceId,semanticProjectId:scope.semanticProjectId});
  assert.equal(f.actors.length,0,'fixed model reads never invoke a remote workflow mutation');
  f.adapter.semanticWorkflow=async input=>{f.calls.push(input);return {id:'edit-run',kind:'model_edit',revision:4,status:'draft',source:{provider:'dataset',datasetId:model.datasetId,datasetVersion:1},connectionId:null};};
  const status=await f.call('semantic_read_workflow',{runId:'edit-run'});
  assert.equal(status.queryContext.sourceQuery.tool,'semantic_query_source');assert.equal(status.queryContext.sourceQuery.relation,'source');
  assert.equal(f.calls.at(-1).action,'status');assert.equal(f.actors.length,0);
});

test('file creation stages new YAML through the same reviewed workflow without inventing a model ID',async()=>{
  const f=fixture();const yaml=modelYaml({...model,id:undefined});
  await f.call('semantic_save_model',{runId:'file-run',expectedRevision:2,yaml,operationId:'file-candidate'});
  const staged=f.calls.at(-1);assert.equal(staged.action,'stage_model');assert.equal(staged.runId,'file-run');assert.equal(staged.modelId,undefined);assert.equal(staged.expectedVersion,undefined);assert.equal(staged.definition.datasetId,model.datasetId);
  f.setRole('semantic-analyst');await f.call('semantic_start_analysis',{datasetId:'ds_orders',operationId:'file-analysis'});assert.equal(f.calls.at(-1).datasetId,'ds_orders');
});

test('remote YAML revisions reuse the existing run and refuse malformed input before writing',async()=>{
  const f=fixture(),candidate={name:'远端修订',description:'字段说明更新'},run={id:'remote-run',kind:'remote',revision:8,candidate,publishTarget:{modelId:null}};
  f.adapter.semanticWorkflow=async input=>{f.calls.push(input);return run;};
  const editor=f.contexts.set(scope,{text:workflowYaml(run),dirty:true});
  const input={runId:run.id,expectedRevision:8,yaml:workflowYaml(run),operationId:'revise-yaml',contextToken:editor.contextToken};
  await f.call('semantic_save_model',input);
  const mutation=f.calls.find(c=>c.action==='propose');assert.equal(mutation.runId,run.id);assert.equal(mutation.expectedRevision,8);assert.deepEqual(mutation.candidate,candidate);assert.equal(f.actors.length,1);
  await assert.rejects(f.call('semantic_save_model',{...input,yaml:'type: semantic_candidate\nname: ['}));assert.equal(f.actors.length,1);
  await assert.rejects(f.call('semantic_save_model',{...input,modelId:otherId}),{code:'SEMANTIC_PUBLISH_TARGET_CHANGED'});
});

test('scope resolves native ancestry and rejects ordinary, cross-workspace and broken sessions',async()=>{
  const resolver=createSemanticScope({project:async()=>({id:'p_test'}),adapter:{listModelSessions:async()=>[{...scope}]},readSessionHeader:async id=>id==='fork'?{id:'fork',cwd:'D:/work',parentSession:'session-one'}:undefined});
  assert.deepEqual(await resolver(header),scope);
  const child=await resolver({id:'child',cwd:'D:/work',parentSession:'fork',origin:'subagent'});
  assert.equal(child.semanticProjectId,scope.semanticProjectId);assert.equal(child.ownerSessionId,'session-one');
  await assert.rejects(resolver({id:'unbound',cwd:'D:/work'}),e=>e.code==='SEMANTIC_SESSION_REQUIRED');
  await assert.rejects(resolver({id:'child',cwd:'D:/elsewhere',parentSession:'fork'}),e=>e.code==='SEMANTIC_SCOPE_MISMATCH');
});

test('cold native histories bind editor context through public metadata without starting an agent',async()=>{
  const observed=[],f=fixture();
  const readSessionHeader=createNativeSessionHeaderReader({sessions:{get:()=>undefined},sessionPersistence:{stat:async id=>{observed.push(id);return id===scope.sessionId?{header}:undefined;}}});
  const scopeForHeader=createSemanticScope({adapter:{listModelSessions:async()=>[scope]},project:async()=>({id:scope.workspaceId}),readSessionHeader});
  const handler=createEditorContextHttp({reject:()=>null,scopeForHeader,readSessionHeader,contexts:f.contexts,adapter:f.adapter});
  const invoke=async sessionId=>{
    const req={method:'POST',async *[Symbol.asyncIterator](){yield JSON.stringify({...scope,sessionId,context:{modelId,expectedVersion:3,dirty:true,text:'未保存草稿'}});}};
    const res={writeHead(status){this.status=status;},end(value){this.value=JSON.parse(value);}};
    await handler(req,res);return res;
  };
  assert.equal((await invoke(scope.sessionId)).status,200);assert.equal(f.contexts.read(scope).text,'未保存草稿');
  assert.equal((await invoke('unknown')).status,409);assert.deepEqual(observed,[scope.sessionId,scope.sessionId,'unknown']);
  const live=createNativeSessionHeaderReader({sessions:{get:()=>({header})},sessionPersistence:{stat:async()=>{throw new Error('live session must not access persistence');}}});
  assert.equal(await live(scope.sessionId),header);
  await assert.rejects(readSessionHeader(undefined),{code:'SEMANTIC_SESSION_REQUIRED'});
});

test('context scopes models and rejects model-controlled workspace overrides',async()=>{
  const f=fixture(),value=await f.call('semantic_context');assert.deepEqual(value.models.map(m=>m.id),[modelId]);
  await assert.rejects(f.call('semantic_discover',{workspaceId:'victim'}),e=>e.code==='SEMANTIC_SCOPE_MISMATCH');
  await assert.rejects(f.call('semantic_get_model',{modelId:otherId}),e=>e.code==='SEMANTIC_SCOPE_MISMATCH');
  await assert.rejects(f.call('semantic_query_model',{modelId:otherId,version:3}),e=>e.code==='SEMANTIC_SCOPE_MISMATCH');
});

test('identical heartbeats preserve CAS; expired context and changed drafts refuse overwrite',()=>{
  let now=0;const contexts=createEditorContexts({now:()=>now,ttlMs:120});
  const a=contexts.set(scope,{modelId,expectedVersion:3,dirty:false,text:'before'});now=20;
  assert.equal(contexts.set(scope,{modelId,expectedVersion:3,dirty:false,text:'before'}).contextToken,a.contextToken);
  contexts.guard(scope,{modelId,contextToken:a.contextToken});
  contexts.set(scope,{modelId,expectedVersion:3,dirty:true,text:'unsaved'});
  assert.throws(()=>contexts.guard(scope,{modelId,contextToken:a.contextToken}),e=>e.code==='SEMANTIC_CONTEXT_CONFLICT');
  const current=contexts.read(scope);assert.throws(()=>contexts.guard(scope,{modelId,contextToken:current.contextToken}),e=>e.code==='SEMANTIC_DIRTY_DRAFT');
  contexts.guard(scope,{createNew:true,contextToken:current.contextToken});
  now=1000;assert.equal(contexts.read(scope).stale,true);
  assert.throws(()=>contexts.guard(scope,{createNew:true,contextToken:current.contextToken}),e=>e.code==='SEMANTIC_CONTEXT_STALE');
});

test('save only stages the exact existing model for review and protects dirty current YAML',async()=>{
  const f=fixture(),editor=f.contexts.set(scope,{modelId,expectedVersion:3,dirty:false,text:modelYaml(model)});
  f.adapter.semanticWorkflow=async input=>{f.calls.push(input);return {id:'run-1',kind:'model_edit',revision:1,status:'draft',publishTarget:{modelId,expectedVersion:3}};};
  const args={runId:'run-1',expectedRevision:1,modelId,expectedVersion:3,yaml:modelYaml({...model,name:'修订订单'}),operationId:'change-1',contextToken:editor.contextToken};
  const value=await f.call('semantic_save_model',args);
  assert.equal(value.model,undefined);assert.match(value.note,/尚未更新/);
  const mutation=f.calls.find(c=>c.action==='stage_model');assert.equal(f.calls[0].action,'status');assert.equal(mutation.modelId,modelId);assert.equal(mutation.definition.name,'修订订单');assert.equal(mutation.expectedVersion,3);assert.equal(mutation.semanticProjectId,scope.semanticProjectId);
  assert.deepEqual(f.actors[0],{role:'semantic-modeler',sessionId:scope.sessionId,ownerSessionId:scope.ownerSessionId});
  f.contexts.set(scope,{modelId,expectedVersion:3,dirty:true,text:'draft'});
  await assert.rejects(f.call('semantic_save_model',{...args,contextToken:f.contexts.read(scope).contextToken}),e=>e.code==='SEMANTIC_DIRTY_DRAFT');
  await assert.rejects(f.call('semantic_save_model',{...args,expectedVersion:2}),e=>e.code==='MODEL_VERSION_CONFLICT');
  assert.equal(f.calls.filter(c=>c.action!=='status').length,1);
});

test('generic proposals are forwarded, new publish preserves unrelated dirty drafts, updating does not',async()=>{
  const f=fixture(),editor=f.contexts.set(scope,{modelId,expectedVersion:3,dirty:true,text:'unsaved'});
  const candidate={name:'通用订单',base:{schema:'custom',table:'sales',alias:'s'},grain:['id'],dimensions:[],measures:[{name:'金额',aggregate:'sum',expression:{table:'s',column:'amount'},description:'原始订单金额'}]};
  await f.call('semantic_workflow',{action:'propose',runId:'r',expectedRevision:1,operationId:'propose-1',candidate});
  const proposal=f.calls.find(c=>c.action==='propose');assert.deepEqual(proposal.candidate,candidate);assert.equal(proposal.semanticProjectId,scope.semanticProjectId);
  await f.call('semantic_workflow',{action:'publish',runId:'r',expectedRevision:2,operationId:'publish-1',contextToken:editor.contextToken});
  assert.equal(f.calls.length,4);assert.equal(f.contexts.read(scope).text,'unsaved');assert.equal(f.calls.at(-1).contextToken,undefined);
  await assert.rejects(f.call('semantic_workflow',{action:'publish',runId:'r',expectedRevision:2,operationId:'publish-2',modelId,expectedVersion:3,contextToken:editor.contextToken}),e=>e.code==='SEMANTIC_DIRTY_DRAFT');
});

test('authenticated editor endpoint verifies native membership and rejects another project model',async()=>{
  const f=fixture();const request=async body=>{
    const res={writeHead(status){this.status=status;},end(value){this.value=JSON.parse(value);}};
    const req={method:'POST',async *[Symbol.asyncIterator](){yield JSON.stringify(body);}};
    const handler=createEditorContextHttp({reject:()=>null,scopeForHeader:async()=>scope,readSessionHeader:async()=>header,contexts:f.contexts,adapter:f.adapter});
    await handler(req,res);return res;
  };
  assert.equal((await request({...scope,context:{modelId,text:'yaml'}})).status,200);
  assert.equal((await request({...scope,semanticProjectId:'smp_other',context:{modelId,text:'yaml'}})).status,409);
  assert.equal((await request({...scope,context:{modelId:otherId,text:'yaml'}})).status,409);
  assert.equal((await request({...scope,context:null})).status,200);assert.equal(f.contexts.read(scope),null);
});

test('editor context decodes Chinese YAML and emoji split across UTF-8 network chunks without corruption',async()=>{
  const f=fixture(),text='name: 各国家订单金额\ndescription: 已验证 🧾\n';
  const bytes=Buffer.from(JSON.stringify({...scope,context:{modelId,text}}),'utf8');
  // A byte per chunk deliberately splits every multibyte character, as real sockets may.
  const req={method:'POST',async *[Symbol.asyncIterator](){for(let i=0;i<bytes.length;i++)yield bytes.subarray(i,i+1);}};
  const res={writeHead(status){this.status=status;},end(value){this.value=JSON.parse(value);}};
  const handler=createEditorContextHttp({reject:()=>null,scopeForHeader:async()=>scope,readSessionHeader:async()=>header,contexts:f.contexts,adapter:f.adapter});
  await handler(req,res);
  assert.equal(res.status,200);assert.equal(f.contexts.read(scope).text,text);
  assert.equal(res.value.value.contextToken,f.contexts.set(scope,{modelId,text}).contextToken);
});

test('validate observes status internally and returns terminal evidence after exactly one mutation',async()=>{
  let now=0,polls=0;const delays=[];
  const f=fixture({now:()=>now,wait:async ms=>{delays.push(ms);now+=ms;}});
  const done={id:'run-1',revision:6,status:'validated',candidate:{name:'订单'},validation:{passed:true},evidence:[{id:'grain',status:'passed'}]};
  f.adapter.semanticWorkflow=async input=>{f.calls.push(input);return input.action==='status'&&++polls===2?done:{id:'run-1',revision:2,status:'validating'};};
  const value=await f.call('semantic_workflow',{action:'validate',runId:'run-1',expectedRevision:1,operationId:'validate-once'});
  assert.deepEqual(value,done);assert.deepEqual(delays,[1000]);
  assert.deepEqual(f.calls.map(c=>c.action),['status','validate','status']);
  assert.equal(f.calls.filter(c=>c.operationId).length,1);assert.equal(f.calls[0].runId,'run-1');assert.equal(f.calls[0].semanticProjectId,scope.semanticProjectId);
});

test('query waits at most 30 seconds then status waits 10, returning compact progress without SQL or rows',async()=>{
  let now=0;const f=fixture({now:()=>now,wait:async ms=>{now+=ms;}});
  f.adapter.semanticWorkflow=async input=>{f.calls.push(input);return {id:'run-1',revision:f.calls.length,status:'querying',candidate:{name:'订单',businessDefinitions:'long'.repeat(1000)},sql:{groupedSql:'SELECT huge_sql'},progress:{completed:2,total:8},activeQuery:{id:'cq_1',label:'唯一性'},evidence:[{id:'grain',label:'粒度',status:'passed',queryJobId:'cq_0',rowCount:1,sql:'SELECT private_sql',rows:[{large:'data'}]}]};};
  const value=await f.call('semantic_workflow',{action:'query',runId:'run-1',expectedRevision:1,operationId:'query-once',sql:'SELECT 1'});
  assert.equal(now,30000);assert.equal(value.nextAction,'status');assert.equal(value.candidateName,'订单');assert.equal(value.evidence.count,1);assert.deepEqual(value.progress,{completed:2,total:8});
  assert.equal(value.sql,undefined);assert.equal(value.candidate,undefined);assert.ok(!JSON.stringify(value).includes('SELECT'));assert.ok(!JSON.stringify(value).includes('large'));
  assert.equal(f.calls.filter(c=>c.action==='query').length,1);
  const continuation=await f.call('semantic_workflow',{action:'status',runId:'run-1'});assert.equal(now,40000);assert.equal(continuation.nextAction,'status');assert.equal(f.calls.filter(c=>c.action!=='status').length,1);
});

test('cancellation aborts only polling, issues no further status calls, and never repeats or cancels backend mutation',async()=>{
  const controller=new AbortController(),reason=Object.assign(new Error('stop observation'),{code:'ABORTED'});
  const f=fixture({wait:async(_ms,signal)=>{controller.abort(reason);signal.throwIfAborted();}});
  f.adapter.semanticWorkflow=async input=>{f.calls.push(input);return {id:'run-1',revision:2,status:'validating'};};
  await assert.rejects(f.call('semantic_workflow',{action:'validate',runId:'run-1',expectedRevision:1,operationId:'validate-once'},controller.signal),error=>error===reason);
  assert.deepEqual(f.calls.map(c=>c.action),['status','validate']);
  const second=new AbortController(),waiting=waitForPoll(10000,second.signal);second.abort(reason);await assert.rejects(waiting,error=>error===reason);
});

test('publish forwards exact prior-version recovery to backend while retaining scope and backend conflict',async()=>{
  const f=fixture();f.adapter.getModel=async()=>({...model,version:4});
  const receipt={id:'run-1',status:'published',modelRef:{modelId,version:4}};
  f.adapter.semanticWorkflow=async input=>{f.calls.push(input);if(input.action==='status')return {...receipt,publishTarget:{modelId,expectedVersion:3}};if(input.operationId===semanticOperationId(scope,'publish','recover'))return receipt;throw Object.assign(new Error('version conflict'),{code:'MODEL_VERSION_CONFLICT'});};
  assert.deepEqual(await f.call('semantic_workflow',{action:'publish',runId:'run-1',expectedRevision:9,modelId,expectedVersion:3,operationId:'recover'}),receipt);
  assert.equal(f.calls[1].expectedVersion,3);
  await assert.rejects(f.call('semantic_workflow',{action:'publish',runId:'run-1',expectedRevision:9,modelId,expectedVersion:3,operationId:'other'}),e=>e.code==='MODEL_VERSION_CONFLICT');
  f.adapter.getModel=async()=>({...model,semanticProjectId:'smp_other',version:4});
  await assert.rejects(f.call('semantic_workflow',{action:'publish',runId:'run-1',modelId,expectedVersion:3,operationId:'recover'}),e=>e.code==='SEMANTIC_SCOPE_MISMATCH');
});

test('four roles enforce operation boundaries even when tools are called outside native menus',async()=>{
  const f=fixture();f.setRole('semantic-coordinator');
  await f.call('semantic_context');await f.call('semantic_read_workflow',{runId:'r'});
  await assert.rejects(f.call('semantic_workflow',{action:'publish',runId:'r'}),{code:'SEMANTIC_ROLE_FORBIDDEN'});
  await assert.rejects(f.call('semantic_record_review',{runId:'r',decision:'passed'}),{code:'SEMANTIC_ROLE_FORBIDDEN'});
  f.setRole('semantic-analyst');
  await f.call('semantic_start_analysis',{connectionId:'con_real',operationId:'start'});
  await f.call('semantic_record_analysis',{runId:'run-1',expectedRevision:1,operationId:'report',report:{request:'原始需求',summary:'真实结构'}});
  await assert.rejects(f.call('semantic_save_model',{modelId}),{code:'SEMANTIC_ROLE_FORBIDDEN'});
  f.setRole('semantic-modeler');
  for(const action of ['start','review','analysis_report'])await assert.rejects(f.call('semantic_workflow',{action,runId:'r'}),{code:'SEMANTIC_ROLE_FORBIDDEN'});
  f.setRole('semantic-reviewer');
  await f.call('semantic_record_review',{runId:'run-1',expectedRevision:6,operationId:'review',candidateHash:'c',validationDigest:'v',analysisHash:'a',decision:'passed',summary:'已核对',findings:[]});
  assert.equal(f.actors.at(-1).role,'semantic-reviewer');
  assert.deepEqual(f.calls.at(-1),{workspaceId:scope.workspaceId,semanticProjectId:scope.semanticProjectId,action:'review',runId:'run-1',expectedRevision:6,operationId:semanticOperationId(scope,'review','review'),candidateHash:'c',validationDigest:'v',analysisHash:'a',decision:'passed',summary:'已核对',findings:[]});
  await assert.rejects(f.call('semantic_workflow',{action:'propose',runId:'r'}),{code:'SEMANTIC_ROLE_FORBIDDEN'});
  for(const key of ['actor','role','ownerSessionId'])await assert.rejects(f.call('semantic_record_review',{[key]:'forged'}),{code:'SEMANTIC_SCOPE_MISMATCH'});
});

test('publishing an existing target cannot bypass dirty protection by omitting modelId',async()=>{
  const f=fixture(),editor=f.contexts.set(scope,{modelId,expectedVersion:3,dirty:true,text:'unsaved'});
  f.adapter.semanticWorkflow=async()=>({id:'run-1',revision:8,status:'validated',publishTarget:{modelId,expectedVersion:3}});
  await assert.rejects(f.call('semantic_workflow',{action:'publish',runId:'run-1',expectedRevision:8,operationId:'p',contextToken:editor.contextToken}),{code:'SEMANTIC_DIRTY_DRAFT'});
  assert.equal(f.actors.length,0);
});

test('a draft opened in a child remains protected for sibling publishers and the coordinator',()=>{
  const contexts=createEditorContexts(),child={...scope,sessionId:'child-review'},sibling={...scope,sessionId:'child-publish'};
  contexts.set(scope,{modelId,dirty:false,text:'saved'});
  const dirty=contexts.set(child,{modelId,dirty:true,text:'unsaved child text'});
  contexts.set(scope,null);
  assert.equal(contexts.read(scope).text,'unsaved child text');
  assert.equal(contexts.read(sibling).contextToken,dirty.contextToken);
  assert.throws(()=>contexts.guard(sibling,{modelId,contextToken:dirty.contextToken}),{code:'SEMANTIC_DIRTY_DRAFT'});
  contexts.set(child,null);assert.equal(contexts.read(scope),null);
});

test('native operation IDs are stable on retry but separate distinct specialist executions',()=>{
  const first=semanticOperationId(scope,'start','op-001');
  assert.equal(first,semanticOperationId({...scope},'start','op-001'));
  assert.notEqual(first,semanticOperationId({...scope,sessionId:'another-child'},'start','op-001'));
  assert.notEqual(first,semanticOperationId(scope,'review','op-001'));
  assert.notEqual(first,semanticOperationId({...scope,semanticProjectId:'other-project'},'start','op-001'));
  assert.ok(first.length<=200);
});

test('existing targets need current editor or a version-bound user grant; agent claims cannot authorize edits',async()=>{
  const f=fixture();f.setRole('semantic-analyst');
  f.adapter.getModel=async(_workspace,id)=>({...model,id});
  const input={modelId:otherId,expectedVersion:3,operationId:'target-other'};
  await assert.rejects(f.call('semantic_start_analysis',input),{code:'SEMANTIC_MODEL_AUTHORIZATION_REQUIRED'});
  const editor=f.contexts.set(scope,{modelId,expectedVersion:3,text:modelYaml(model)});
  await assert.rejects(f.call('semantic_start_analysis',{...input,confirmed:true,authorization:true}),{code:'SEMANTIC_MODEL_AUTHORIZATION_REQUIRED'});
  assert.equal(f.actors.length,0);
  assert.equal((await f.call('semantic_get_model',{modelId:otherId})).model.id,otherId,'reading another model does not need a write grant');
  f.contexts.authorizeModelEdit(scope,{...input,contextToken:editor.contextToken,confirmed:true});
  await f.call('semantic_start_analysis',input);assert.equal(f.actors.length,1);
  f.contexts.set(scope,{modelId,expectedVersion:3,text:'user changed editor'});
  await assert.rejects(f.call('semantic_start_analysis',input),{code:'SEMANTIC_MODEL_AUTHORIZATION_REQUIRED'});
  f.contexts.set(scope,{modelId,expectedVersion:3,text:modelYaml(model)});
  await assert.rejects(f.call('semantic_start_analysis',input),{code:'SEMANTIC_MODEL_AUTHORIZATION_REQUIRED'});
  assert.equal(f.actors.length,1);
});

test('model edit grants expire and are isolated by owner session and exact version',()=>{
  let now=0;const contexts=createEditorContexts({now:()=>now,ttlMs:100});
  const editor=contexts.set(scope,{modelId,expectedVersion:3,text:'saved'});
  const grant={modelId:otherId,expectedVersion:2,contextToken:editor.contextToken,confirmed:true};
  assert.throws(()=>contexts.authorizeModelEdit(scope,{...grant,confirmed:false}),{code:'SEMANTIC_MODEL_AUTHORIZATION_REQUIRED'});
  contexts.authorizeModelEdit(scope,grant);contexts.guardWriteTarget(scope,grant);
  assert.throws(()=>contexts.guardWriteTarget(scope,{...grant,expectedVersion:3}),{code:'SEMANTIC_MODEL_AUTHORIZATION_REQUIRED'});
  assert.throws(()=>contexts.guardWriteTarget({...scope,ownerSessionId:'other-owner'},grant),{code:'SEMANTIC_MODEL_AUTHORIZATION_REQUIRED'});
  now=101;contexts.set(scope,{modelId,expectedVersion:3,text:'saved'});
  assert.throws(()=>contexts.guardWriteTarget(scope,grant),{code:'SEMANTIC_MODEL_AUTHORIZATION_REQUIRED'});
});

test('UI authorization endpoint validates scope, target version and explicit confirmation',async()=>{
  const f=fixture();f.adapter.getModel=async(_w,id)=>({...model,id});
  const editor=f.contexts.set(scope,{modelId,expectedVersion:3,text:'saved'});
  const handler=createEditorContextHttp({reject:()=>null,scopeForHeader:async()=>scope,readSessionHeader:async()=>header,contexts:f.contexts,adapter:f.adapter});
  const request=async patch=>{
    const res={writeHead(status){this.status=status;},end(value){this.value=JSON.parse(value);}};
    const body={...scope,action:'authorize-model-edit',modelId:otherId,expectedVersion:3,contextToken:editor.contextToken,confirmed:true,...patch};
    await handler({method:'POST',async *[Symbol.asyncIterator](){yield JSON.stringify(body);}},res);return res;
  };
  assert.equal((await request({confirmed:false})).status,403);
  assert.equal((await request({expectedVersion:2})).value.error.code,'MODEL_VERSION_CONFLICT');
  assert.equal((await request({contextToken:'forged'})).value.error.code,'SEMANTIC_CONTEXT_CONFLICT');
  assert.equal((await request({semanticProjectId:'other'})).value.error.code,'SEMANTIC_SCOPE_MISMATCH');
  assert.equal((await request({})).status,200);f.contexts.guardWriteTarget(scope,{modelId:otherId,expectedVersion:3});
});

test('an old run cannot modify a non-current target by omitting modelId in propose or validate',async()=>{
  const f=fixture();f.contexts.set(scope,{modelId,expectedVersion:3,text:'saved'});
  f.adapter.semanticWorkflow=async input=>{f.calls.push(input);return {id:'old-run',publishTarget:{modelId:otherId,expectedVersion:1}};};
  for(const action of ['propose','validate'])await assert.rejects(f.call('semantic_workflow',{action,runId:'old-run',expectedRevision:1,operationId:action}),{code:'SEMANTIC_MODEL_AUTHORIZATION_REQUIRED'});
  assert.equal(f.actors.length,0);
});

test('analysis delegation fallback uses only host-resolved persistent scope and validates its workspace',async()=>{
  const calls=[],binding={workspaceId:'p_test',semanticProjectId:'smp_analysis',ownerSessionId:'analysis-root',requestId:'request-1',analysisSourceBinding:{kind:'connection',connectionId:'conn',provider:'postgresql',database:'sales',connectionRevision:1}};
  const adapter={listModelSessions:async()=>[],listSemanticProjects:async()=>[{id:'smp_analysis',workspaceId:'p_test',source:{kind:'connection',connectionId:'conn'}}],listConnections:async()=>[{id:'conn',workspaceId:'p_test',provider:'postgresql',revision:1}],getConnectionSchema:async()=>({connectionId:'conn',database:'sales'})};
  const resolver=createSemanticScope({project:async()=>({id:'p_test'}),adapter,readSessionHeader:async id=>id==='analysis-root'?{id:'analysis-root',cwd:'D:/work'}:undefined,resolveAnalysisScope:async input=>{calls.push(input);return binding;}});
  const child={id:'analysis-child',cwd:'D:/work',parentSession:'analysis-root',origin:'subagent'};
  assert.deepEqual(await resolver(child),{...binding,sessionId:child.id});assert.equal(calls[0].header,child);
  binding.workspaceId='other';await assert.rejects(resolver(child),{code:'SEMANTIC_SCOPE_MISMATCH'});
});

test('asynchronous backend rejections preserve actionable codes in native tool errors',async()=>{
  class NativeError extends Error {constructor(message,code){super(message);this.code=code;}}
  const f=fixture(),failure=Object.assign(new Error('analysisReport.questions 非空，请由分析 Agent 修订。'),{code:'SEMANTIC_REVIEW_BLOCKED'});
  f.adapter.semanticAgentWorkflow=async()=>{await Promise.resolve();throw failure;};
  f.adapter.queryModel=async()=>{await Promise.resolve();throw failure;};
  const tools=createSemanticTools({adapter:f.adapter,contexts:f.contexts,scopeForHeader:async()=>scope,defineTool:spec=>spec,HarnessError:NativeError,roleForExecution:()=> 'semantic-reviewer'});
  for(const [name,args] of [['semantic_record_review',{runId:'r',expectedRevision:1,operationId:'review'}],['semantic_query_model',{modelId,version:3}]]){
    await assert.rejects(tools.find(t=>t.name===name).execute(args,{agent:{session:{header}},signal:new AbortController().signal}),error=>{
      assert.ok(error instanceof NativeError);assert.equal(error.code,failure.code);
      assert.deepEqual(JSON.parse(error.message),{code:failure.code,message:failure.message});return true;
    });
  }
});
