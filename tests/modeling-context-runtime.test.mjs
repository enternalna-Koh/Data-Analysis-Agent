import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {createModelingContextTool,modelingPresetId} from '../semantic-modeling/dsh-adapter/modeling-context.mjs';
import {createEditorContexts,createSemanticScope} from '../semantic-modeling/dsh-adapter/context.mjs';
import {modelYaml} from '../data-platform/models/yaml.mjs';
const require=createRequire(new URL('../dsh-web/profiles/web/package.json',import.meta.url));
const load=name=>import(pathToFileURL(require.resolve(name)).href);
const {Context}=await load('@deepseek-ai/cordis');
const {ToolRuntime,defineTool}=await load('@deepseek-ai/dsh-tools');
const {HarnessError}=await load('@deepseek-ai/dsh-llm');
const {SystemPrompt}=await load('@deepseek-ai/dsh-system-prompt');
const {createScope}=await load('@deepseek-ai/dsh-scope');

// Controlled backend fixtures; every call below passes through real DSH validation/execution.
function fixture(){
  const ctx=new Context();new SystemPrompt(ctx,{includeHarnessIdentity:false,includeRuntimeContext:false});
  const runtime=new ToolRuntime(ctx);let now=0;
  const scope={workspaceId:'test-workspace',semanticProjectId:'test-project',sessionId:'test-session',ownerSessionId:'test-session'};
  const contexts=createEditorContexts({now:()=>now,ttlMs:100});
  const model={id:'mdl_'+'a'.repeat(32),semanticProjectId:scope.semanticProjectId,version:2,name:'订单汇总',datasetId:'ds_orders',datasetVersion:1,dimensions:['国家'],measures:[{name:'订单数',aggregate:'sum',field:'订单数'}]};
  const project={id:scope.semanticProjectId,name:'测试项目',source:{kind:'connection',connectionId:'con_orders'}};
  const reads=[];
  const adapter={
    listModelSessions:async()=>[{...scope}],
    listConnections:async()=>[{id:'con_orders',workspaceId:scope.workspaceId,provider:'postgresql',revision:1}],
    listSemanticProjects:async()=>[project],listModels:async()=>[model,{...model,id:'other',semanticProjectId:'other'}],
    semanticProjectCatalog:async()=>({datasets:[{id:model.datasetId}]}),
    getModel:async()=>model,
    getSchema:async(id,version)=>{reads.push({id,version});return {version:1,columns:[{name:'订单数',type:'number'}],source:{connectionId:'con_orders',table:{schema:'public',name:'orders'}}};},
    getConnectionSchema:async()=>({database:'warehouse',schemas:[{name:'public',tables:[{name:'orders',columns:[{name:'order_id',type:'integer'}]}]}]}),
    semanticWorkflow:async input=>({id:input.runId,revision:4,status:'draft',originalRequest:'按国家统计订单',source:{provider:'dataset',datasetId:model.datasetId,datasetVersion:1},candidate:model})
  };
  const scopeForHeader=createSemanticScope({adapter,project:async()=>({id:scope.workspaceId})});
  runtime.register(createModelingContextTool({adapter,contexts,scopeForHeader,defineTool,HarnessError}));
  const agent={session:{header:{id:scope.sessionId,cwd:'D:/test',agentPreset:modelingPresetId}}};
  agent.ctx=createScope(ctx,agent).ctx;
  const call=(args={})=>runtime.execute({agent,name:'modeling_context',arguments:args,callId:crypto.randomUUID(),signal:new AbortController().signal});
  const saved=()=>contexts.set(scope,{modelId:model.id,expectedVersion:2,dirty:true,text:'未保存的用户修改',editorMode:'yaml'});
  return {ctx,runtime,scope,contexts,model,adapter,agent,call,saved,reads,clock:value=>{now=value;}};
}
const value=async f=>{const result=await f.call();assert.equal(result.isError,false,JSON.stringify(result));return result.value;};

test('official DSH runtime returns fixed dataset separately from project connection and preserves unsaved text',async()=>{
  const f=fixture();f.saved();const result=await value(f);
  assert.equal(result.projectSource.binding.connectionId,'con_orders');assert.equal(result.source.kind,'dataset');
  assert.equal(result.source.datasetVersion,1);assert.equal(result.target.version,2);assert.equal(result.editor.text,'未保存的用户修改');
  assert.equal(result.source.versionPolicy,'pinned');
  assert.equal(result.editor.dirty,true);assert.equal(result.models.length,1);assert.equal(result.capabilities.edit,false);
});
test('table creation verifies backend columns, rejects forged tables and cross-connection selection',async()=>{
  const f=fixture();const selected={remote:true,connectionId:'con_orders',physicalSchema:'public',physicalTable:'orders',databaseName:'warehouse',columns:[{name:'invented'}]};
  const set=source=>f.contexts.set(f.scope,{editorMode:'create',creationDraft:{mode:'table',source}});
  set(selected);assert.deepEqual((await value(f)).source.columns,[{name:'order_id',type:'integer'}]);
  set({...selected,physicalTable:'missing'});assert.equal((await f.call()).isError,true);
  set({...selected,connectionId:'another'});assert.equal((await f.call()).isError,true);
});

test('official DSH reads a new YAML draft with verified source and does not invent a published model',async()=>{
  const f=fixture();const selected={remote:true,connectionId:'con_orders',physicalSchema:'public',physicalTable:'orders',databaseName:'warehouse',columns:[{name:'invented'}]};
  const text='type: semantic_candidate\nname: 新草稿\nbase: {schema: public, table: orders, alias: base}\ngrain: []\n';
  const set=(yaml,source=selected)=>f.contexts.set(f.scope,{editorMode:'yaml',draftId:'draft-new',text:yaml,dirty:true,creationDraft:{name:'orders',source}});
  set(text);let result=await value(f);assert.equal(result.target.kind,'model_draft');assert.equal(result.target.name,'新草稿');
  assert.deepEqual(result.source.columns,[{name:'order_id',type:'integer'}]);assert.equal(result.workflow,null);assert.equal(result.editor.text,text);
  assert.ok(result.issues.some(i=>i.code==='MODEL_NOT_PUBLISHED'));
  set('name: [');result=await value(f);assert.ok(result.issues.some(i=>i.code==='DRAFT_YAML_INVALID'));assert.equal(result.source.table,'orders');
  set(text.replace('table: orders','table: invented'));assert.ok((await value(f)).issues.some(i=>i.code==='DRAFT_SOURCE_CHANGED'));
  set(text,{...selected,connectionId:'foreign'});assert.equal((await f.call()).isError,true);
});
test('missing and expired editors never masquerade as current selection',async()=>{
  const f=fixture();assert.equal((await value(f)).issues[0].code,'EDITOR_CONTEXT_MISSING');
  f.saved();f.clock(101);const result=await value(f);
  assert.equal(result.editor,null);assert.equal(result.target,null);assert.equal(result.issues[0].code,'EDITOR_CONTEXT_STALE');assert.equal(f.reads.length,0);
});
test('official runtime rejects scope arguments; native role, binding and project ownership are checked',async()=>{
  const f=fixture();assert.equal((await f.call({workspaceId:'other'})).isError,true);
  f.agent.session.header.agentPreset='standard';assert.equal((await f.call()).isError,true);
  f.agent.session.header.agentPreset=modelingPresetId;f.agent.session.header.id='unbound';assert.equal((await f.call()).isError,true);
  f.agent.session.header.id=f.scope.sessionId;f.saved();f.model.semanticProjectId='other';assert.equal((await f.call()).isError,true);
});
test('version conflicts retain both saved definition and editor base; concurrent changes return an error',async()=>{
  const f=fixture();f.saved();f.model.version=3;
  const result=await value(f);assert.equal(result.target.version,3);assert.equal(result.editor.expectedVersion,2);assert.equal(result.issues[0].code,'MODEL_VERSION_CHANGED');
  f.adapter.getSchema=async()=>{f.contexts.set(f.scope,{editorMode:'create'});return {version:1,columns:[]};};
  assert.equal((await f.call()).isError,true);
});
test('candidate context reads the same workflow without starting or mutating one',async()=>{
  const f=fixture(),runId='sem_'+'b'.repeat(32);
  f.contexts.set(f.scope,{workflowRunId:runId,workflowRevision:3,text:'candidate unsaved',dirty:true});
  const result=await value(f);assert.equal(result.workflow.runId,runId);assert.equal(result.workflow.revision,4);
  assert.equal(result.target.kind,'candidate');assert.equal(result.editor.text,'candidate unsaved');assert.equal(result.issues[0].code,'WORKFLOW_REVISION_CHANGED');
});
test('DSH restriction removes write tools from schemas and denies execution before their body',async()=>{
  const f=fixture();let writes=0;
  f.runtime.register(defineTool({name:'test_write',description:'write',parameters:{},output:{schema:{type:'json'}},execute:()=>{writes++;return {};}}));
  const release=f.agent.ctx.tools.restrict({allow:['modeling_context']});
  assert.deepEqual(f.runtime.schemas(f.agent).map(t=>t.name),['modeling_context']);
  const denied=await f.runtime.execute({agent:f.agent,name:'test_write',arguments:{},callId:'write',signal:new AbortController().signal});
  assert.equal(denied.isError,true);assert.equal(writes,0);release();
});
test('editor comparison distinguishes comments from actual definition changes without claiming validation',async()=>{
  const f=fixture();
  const set=text=>f.contexts.set(f.scope,{modelId:f.model.id,expectedVersion:f.model.version,dirty:true,text});
  set(modelYaml(f.model)+'\n# user comment');let result=await value(f);
  assert.equal(result.editorComparison.textChanged,true);assert.equal(result.editorComparison.definitionChanged,false);assert.deepEqual(result.editorComparison.changedFields,[]);
  set(modelYaml({...f.model,description:'修改后的说明'}));result=await value(f);assert.deepEqual(result.editorComparison.changedFields,['description']);
  set('name: [');result=await value(f);assert.ok(result.editorComparison.yamlError);assert.equal(result.editorComparison.definitionChanged,null);assert.equal(result.capabilities.validate,false);
});
