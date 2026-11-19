import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {stringify} from 'yaml';
import {createBuilderTools} from '../semantic-modeling/dsh-adapter/builder-tools.mjs';
import {createBuilderDraftStore} from '../semantic-modeling/dsh-adapter/builder-drafts.mjs';
import {createModelingContextTool} from '../semantic-modeling/dsh-adapter/modeling-context.mjs';
import {createEditorContexts,createSemanticScope} from '../semantic-modeling/dsh-adapter/context.mjs';
import {modelingBuilderTools,modelingRootTools} from '../semantic-modeling/dsh-adapter/builder-policy.mjs';
import {modelYaml} from '../data-platform/models/yaml.mjs';
import {validateModel} from '../data-platform/models/definition.mjs';
import {importBuilderDraft} from '../data-platform/ui/model-builder-draft.mjs';

const require=createRequire(new URL('../dsh-web/profiles/web/package.json',import.meta.url));
const load=name=>import(pathToFileURL(require.resolve(name)).href);
const {Context}=await load('@deepseek-ai/cordis'),{ToolRuntime,defineTool}=await load('@deepseek-ai/dsh-tools');
const {HarnessError}=await load('@deepseek-ai/dsh-llm'),{SystemPrompt}=await load('@deepseek-ai/dsh-system-prompt'),{createScope}=await load('@deepseek-ai/dsh-scope');

// Controlled data adapter; tool dispatch, schema validation and access masks are real DSH.
async function fixture(t){
  const directory=await mkdtemp(join(tmpdir(),'model-builder-test-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const path=join(directory,'drafts.json'),store=createBuilderDraftStore(path);
  const scope={workspaceId:'test-workspace',semanticProjectId:'smp_test',sessionId:'parent',ownerSessionId:'parent'};
  const model={id:'mdl_'+'a'.repeat(32),workspaceId:scope.workspaceId,semanticProjectId:scope.semanticProjectId,version:1,name:'事件汇总',datasetId:'ds_events',datasetVersion:1,
    dimensions:['机器人','类型','命名空间','维基'],measures:[{name:'事件数',field:'事件数',aggregate:'sum'},{name:'净字节',field:'净字节',aggregate:'sum'}]};
  const schema={id:model.datasetId,workspaceId:scope.workspaceId,version:1,columns:[...model.dimensions.map(name=>({name,type:'text'})),...model.measures.map(m=>({name:m.field,type:'number'}))],source:{kind:'semantic-snapshot'}};
  const contexts=createEditorContexts();
  const set=(input={})=>contexts.set(scope,{modelId:model.id,expectedVersion:1,draftId:model.id,text:modelYaml(model),editorMode:'yaml',...input});
  const queries=[];
  const adapter={listModelSessions:async()=>[{...scope}],listConnections:async()=>[{id:'con_test',workspaceId:scope.workspaceId,provider:'postgresql',revision:1}],listSemanticProjects:async()=>[{id:scope.semanticProjectId,source:{kind:'connection',connectionId:'con_test'}}],listModels:async()=>[model],
    getModel:async()=>model,getSchema:async()=>schema,semanticProjectCatalog:async()=>({datasets:[{id:schema.id}]}),
    queryModelDraft:async input=>{validateModel(input,schema);queries.push(input);return {sql:'SELECT SUM("事件数"), SUM("净字节") FROM source',rows:[{'事件数':100072,'净字节':37268915}],rowCount:1,hasMore:false};}};
  const scopeForHeader=createSemanticScope({adapter,project:async()=>({id:scope.workspaceId})});
  const ctx=new Context();new SystemPrompt(ctx,{includeHarnessIdentity:false,includeRuntimeContext:false});const runtime=new ToolRuntime(ctx);
  const options={adapter,contexts,scopeForHeader,defineTool,HarnessError,store};
  runtime.register(createModelingContextTool(options));for(const tool of createBuilderTools(options))runtime.register(tool);
  runtime.register(defineTool({name:'modeling_build',description:'native delegation placeholder for visibility assertions only',parameters:{},output:{schema:{type:'json'}},execute:()=>{throw new Error('Not an LLM/delegation test');}}));
  const agentFor=(id,child)=>{const agent={session:{header:{id,cwd:'D:/test',agentPreset:'semantic-modeling-agent',...(child?{parentSession:'parent',origin:'subagent',delegationDepth:1}:{})}}};agent.ctx=createScope(ctx,agent).ctx;agent.ctx.tools.restrict({allow:child?modelingBuilderTools:modelingRootTools});return agent;};
  const parent=agentFor('parent'),child=agentFor('child',true);
  const call=(name,args={},agent=child)=>runtime.execute({agent,name,arguments:args,callId:crypto.randomUUID(),signal:new AbortController().signal});
  const save=(args={})=>call('modeling_save_draft',{yaml:modelYaml(model),contextToken:contexts.read(scope).contextToken,expectedRevision:0,summary:'保留来源业务口径',...args});
  set();return {store,path,scope,model,schema,contexts,adapter,set,queries,runtime,parent,child,call,save};
}
test('DSH native masks separate coordinator and builder; parent cannot save or use legacy publish tools',async t=>{
  const f=await fixture(t);
  assert.deepEqual(f.runtime.schemas(f.parent).map(x=>x.name).sort(),[...modelingRootTools].sort());
  assert.deepEqual(f.runtime.schemas(f.child).map(x=>x.name).sort(),[...modelingBuilderTools].sort());
  assert.equal((await f.call('modeling_save_draft',{},f.parent)).isError,true);
  assert.equal((await f.call('semantic_workflow',{action:'publish'})).isError,true);
  assert.equal((await f.call('modeling_build',{})).isError,true);assert.equal(f.queries.length,0);
});

test('builder rejects long business descriptions before queries and preserves documentation with separate evidence',async t=>{
  const f=await fixture(t);
  for(const definition of [
    {...f.model,description:'业'.repeat(201)},
    {...f.model,dimensionDescriptions:{机器人:'维'.repeat(121)}},
    {...f.model,measures:f.model.measures.map((m,i)=>i?m:{...m,description:'指'.repeat(121)})}
  ]){
    const result=await f.save({yaml:modelYaml(definition)});
    assert.equal(result.isError,true,JSON.stringify(result));
    assert.match(JSON.stringify(result),/SEMANTIC_DOCUMENTATION_INVALID/);
    assert.equal(f.queries.length,0,'invalid documentation does not trigger data queries');
    assert.equal((await f.store.list(f.scope)).length,0,'rejection does not save a truncated draft');
  }
  const definition={...f.model,description:'机器人事件活动汇总。',businessDefinitions:'快照中的事件数需按既有指标求和，不能把快照行数当事件数。',
    dimensionDescriptions:{机器人:'是否为机器人产生的事件'},
    measures:f.model.measures.map((m,i)=>i?m:{...m,description:'记录的事件数量',unit:'条'})};
  const result=await f.save({yaml:modelYaml(definition)});
  assert.equal(result.isError,false,JSON.stringify(result));
  const drafts=await f.store.list(f.scope),draft=await f.store.get(f.scope,drafts[0].id);
  assert.equal(draft.definition.businessDefinitions,definition.businessDefinitions);
  assert.equal(draft.definition.measures[0].description,'记录的事件数量');
  assert.equal(f.queries.length,2,'both preview and independent total checks still run');
  assert.equal(draft.validation.evidence.length,2);
  assert.doesNotMatch(draft.definition.description,/100072|37268915|SELECT/);
});

test('remote builder rejects an oversized description before compiling or querying the candidate',async t=>{
  const f=await fixture(t);let discoveries=0,queries=0;
  const catalog={database:'demo',schemas:[{name:'public',tables:[{name:'orders',columns:[{name:'id',type:'number'}]}]}]};
  f.adapter.getConnectionSchema=async()=>catalog;
  f.adapter.semanticWorkflow=async()=>{discoveries++;return {connection:{provider:'postgresql',revision:1},catalog};};
  f.adapter.startConnectionQuery=async()=>{queries++;throw new Error('must not query for invalid documentation');};
  f.set({modelId:null,expectedVersion:null,draftId:'new-orders',editorMode:'create',creationDraft:{source:{remote:true,connectionId:'con_test',physicalSchema:'public',physicalTable:'orders',databaseName:'demo'}}});
  const candidate={type:'semantic_candidate',name:'订单',description:'业'.repeat(201),base:{schema:'public',table:'orders',alias:'o'},grain:['id'],joins:[],dimensions:[],measures:[{name:'订单数',aggregate:'count',description:'订单数量'}],questions:[]};
  const result=await f.save({yaml:stringify(candidate)});
  assert.equal(result.isError,true,JSON.stringify(result));
  assert.match(JSON.stringify(result),/SEMANTIC_DOCUMENTATION_INVALID/);
  assert.equal(queries,0);assert.equal(discoveries,0);
  assert.equal((await f.store.list(f.scope)).length,0);
});
test('native builder follows parent binding, reuses snapshot definitions, saves evidence and survives reload',async t=>{
  const f=await fixture(t);const read=await f.call('modeling_inspect',{kind:'source'});assert.equal(read.isError,false,JSON.stringify(read));
  assert.equal(read.value.source.lineage.kind,'semantic-snapshot');assert.equal(read.value.reusableModels[0].model.dimensions.length,4);
  const saved=await f.save();assert.equal(saved.isError,false,JSON.stringify(saved));assert.equal(f.queries.length,2);
  const result=await f.call('modeling_read_draft',{draftId:saved.value.draftId},f.parent);
  assert.equal(result.value.validation.passed,true);assert.deepEqual(result.value.definition.measures.map(m=>m.aggregate),['sum','sum']);
  assert.equal((await createBuilderDraftStore(f.path).get(f.scope,saved.value.draftId)).revision,1);
  assert.equal(f.model.version,1);
});
test('unknown fields and wrong source fail before persistence; stale context and base version also fail',async t=>{
  const f=await fixture(t);
  for(const yaml of [modelYaml({...f.model,dimensions:['invented']}),modelYaml({...f.model,datasetId:'ds_other'}),'name: ['])assert.equal((await f.save({yaml})).isError,true);
  const token=f.contexts.read(f.scope).contextToken;f.set({text:'# a new user edit'});
  assert.equal((await f.save({contextToken:token})).isError,true);
  f.model.version=2;assert.equal((await f.save()).isError,true);assert.equal((await f.store.list(f.scope)).length,0);
});
test('changing editor during real-query boundary prevents saving the stale result',async t=>{
  const f=await fixture(t),query=f.adapter.queryModelDraft;
  f.adapter.queryModelDraft=async input=>{const result=await query(input);f.set({text:'# user typed while query ran'});return result;};
  assert.equal((await f.save()).isError,true);assert.equal((await f.store.list(f.scope)).length,0);
});
test('draft revision compare-and-swap rejects lost updates and other-session reads',async t=>{
  const f=await fixture(t),first=await f.save();assert.equal(first.isError,false);
  const retry=await f.save();assert.equal(retry.isError,false);assert.equal(retry.value.replayed,true);assert.equal(f.queries.length,2,'lost-response retry must not issue another validation query');
  assert.equal((await f.save({summary:'不同修改但使用旧版本'})).isError,true);assert.equal(f.queries.length,2,'stale changes fail before expensive queries');
  const second=await f.save({expectedRevision:1});assert.equal(second.value.revision,2);assert.equal(second.value.draftId,first.value.draftId);
  await assert.rejects(f.store.get({...f.scope,ownerSessionId:'foreign'},first.value.draftId),{code:'MODELING_DRAFT_NOT_FOUND'});
});
test('workbench imports a separate draft, preserves dirty user editor, and refuses replacing edited imported content',async t=>{
  const f=await fixture(t),saved=await f.save();const draft=await f.store.get(f.scope,saved.value.draftId);
  const original={[f.model.id]:{model:f.model,text:'# user unsaved',clean:modelYaml(f.model)}};
  const imported=importBuilderDraft(original,draft,f.scope.semanticProjectId);assert.equal(imported[f.model.id],original[f.model.id]);
  assert.equal(imported[draft.id].builderTargetDraftId,f.model.id);
  imported[draft.id].text+='\n# new user comment';assert.throws(()=>importBuilderDraft(imported,draft,f.scope.semanticProjectId),/本地修改/);
});
test('native role cannot be obtained by changing a child description or inheriting an unrestricted preset',async t=>{
  const f=await fixture(t);f.child.session.header.delegationDepth=2;
  assert.equal((await f.call('modeling_context')).isError,true);f.child.session.header.delegationDepth=1;
  f.child.session.header.agentPreset='semantic-coordinator';assert.equal((await f.call('modeling_inspect',{kind:'source'})).isError,true);
});

test('paginated reads can inspect beyond a preview and never claim query rows cover the entire source',async t=>{
  const f=await fixture(t),pages=[];
  f.adapter.modelSource=async input=>{pages.push(input);return {rows:[{'事件数':7},{'事件数':8}],rowCount:100,hasMore:true};};
  const page=await f.call('modeling_query',{sql:'SELECT * FROM source ORDER BY "事件数"',offset:20,limit:2});
  assert.equal(page.isError,false,JSON.stringify(page));assert.equal(pages[0].offset,20);assert.equal(pages[0].limit,2);
  assert.equal(page.value.coverage.complete,false);assert.equal(page.value.coverage.nextOffset,22);assert.equal(page.value.coverage.scope,'query-result');
  assert.equal(page.value.coverage.snapshot,'pinned-dataset-version');
  f.adapter.modelSource=async()=>({rows:[{total:100072}],rowCount:1,hasMore:false});
  const aggregate=await f.call('modeling_query',{sql:'SELECT SUM("事件数") AS total FROM source'});
  assert.equal(aggregate.value.coverage.complete,true);assert.match(aggregate.value.coverage.sourceCoverage,/不证明读取了全部原始行/);
  for(const args of [{limit:1001},{limit:0},{offset:-1}])assert.equal((await f.call('modeling_query',{sql:'SELECT * FROM source',...args})).isError,true);
});

test('concurrent identical draft saves share one validation and return one revision',async t=>{
  const f=await fixture(t);let release;const pending=new Promise(resolve=>{release=resolve;}),query=f.adapter.queryModelDraft;
  f.adapter.queryModelDraft=async input=>{await pending;return query(input);};
  const first=f.save(),second=f.save();release();const results=await Promise.all([first,second]);
  assert.ok(results.every(r=>!r.isError),JSON.stringify(results));assert.equal(f.queries.length,2);
  assert.equal(results[0].value.revision,1);assert.equal(results[1].value.revision,1);
  assert.equal((await f.store.list(f.scope)).length,1);
});

test('same-database related tables are readable but changed database bindings never release rows',async t=>{
  for(const scenario of ['same-database','changed-before-query','changed-after-query']){
    const f=await fixture(t);let catalogReads=0,queries=0;
    const catalog={database:'demo',schemas:[{name:'public',tables:[{name:'orders',columns:[{name:'id',type:'number'}]},{name:'customers',columns:[{name:'name',type:'text'}]}]}]};
    f.adapter.getConnectionSchema=async()=>{
      catalogReads++;return {...catalog,database:scenario==='changed-before-query'&&catalogReads>=2||scenario==='changed-after-query'&&catalogReads>=3?'other_database':'demo'};
    };
    f.adapter.startConnectionQuery=async(_w,connectionId,input)=>{
      queries++;assert.equal(connectionId,'con_test');assert.equal(input.sql,'SELECT name FROM public.customers');
      return {id:'cq_test',connectionId,connectionRevision:1,kind:'query',status:'succeeded',result:{rows:[{name:'related customer'}],truncated:false}};
    };
    f.set({modelId:null,expectedVersion:null,draftId:'new-orders',editorMode:'create',creationDraft:{source:{remote:true,connectionId:'con_test',physicalSchema:'public',physicalTable:'orders',databaseName:'demo'}}});
    const result=await f.call('modeling_query',{sql:'SELECT name FROM public.customers'});
    assert.equal(result.isError,scenario!=='same-database',JSON.stringify({scenario,result}));
    if(scenario==='same-database'){assert.equal(result.value.rows[0].name,'related customer');assert.equal(result.value.coverage.snapshot,'single-query-only');}
    else assert.match(JSON.stringify(result),/MODELING_DATABASE_CHANGED/);
    assert.equal(queries,scenario==='changed-before-query'?0:1);
  }
});

test('remote validation rejects bad cardinality, aggregate amplification and catalog changes through native DSH tools',async t=>{
  for(const scenario of ['valid','duplicates','amplification','precision-difference','catalog-change']){
    const f=await fixture(t);
    const catalog={provider:'postgresql',database:'demo',schemas:[{name:'public',tables:[
      {name:'orders',columns:[{name:'id',type:'number'},{name:'customer_id',type:'number'},{name:'amount',type:'number'}]},
      {name:'customers',columns:[{name:'id',type:'number'},{name:'country',type:'text'}]}
    ]}]};
    f.adapter.getConnectionSchema=async()=>catalog;let discoveries=0;
    f.adapter.semanticWorkflow=async()=>({connection:{provider:'postgresql',revision:1},catalog:scenario==='catalog-change'&&++discoveries>1?{...catalog,refreshedAt:'new'}:catalog});
    f.adapter.startConnectionQuery=async(_w,connectionId,{sql})=>({id:crypto.randomUUID(),connectionId,connectionRevision:1,kind:'query',status:'succeeded',result:{rows:sql.includes('"violations"')?[{violations:scenario==='duplicates'&&sql.includes('invalid_key')?1:0}]:[{__source_rows:scenario==='amplification'&&sql.includes('LEFT JOIN')?11:10,amount:scenario==='precision-difference'?(sql.includes('LEFT JOIN')?'100000000000000.01':'100000000000000.00'):100}],truncated:false}});
    f.set({modelId:null,expectedVersion:null,draftId:'new-orders',editorMode:'create',creationDraft:{source:{remote:true,connectionId:'con_test',physicalSchema:'public',physicalTable:'orders',databaseName:'demo'}}});
    const yaml=stringify({type:'semantic_candidate',name:'订单',base:{schema:'public',table:'orders',alias:'o'},grain:['id'],
      joins:[{relation:{schema:'public',table:'customers',alias:'c'},left:{table:'o',column:'customer_id'},rightColumn:'id',cardinality:'many_to_one'}],
      dimensions:[{name:'country',field:{table:'c',column:'country'}}],measures:[{name:'amount',aggregate:'sum',expression:{table:'o',column:'amount'},description:'订单金额'}],questions:[]});
    const result=await f.save({yaml});assert.equal(result.isError,scenario!=='valid',JSON.stringify({scenario,result}));
    assert.equal((await f.store.list(f.scope)).length,scenario==='valid'?1:0);
  }
});

for(const scenario of ['observedAt','observedAt-builtin','property-order','database','provider','revision','schema','table','physical-table','column','physical-column','type','refresh-marker'])test(`builder catalog identity distinguishes observation metadata from source changes (${scenario})`,async t=>{
  const f=await fixture(t);let discoveries=0,queries=0;
  const revision=scenario==='observedAt-builtin'?null:1;
  f.adapter.listConnections=async()=>[{id:'con_test',workspaceId:f.scope.workspaceId,provider:'postgresql',revision}];
  const catalog={provider:'postgresql',database:'demo',connectionId:'con_test',catalogMode:'registered-datasets',refreshedAt:null,observedAt:'first-read',schemas:[{name:'public',tables:[{name:'orders',physicalName:'orders',columns:[{name:'id',physicalName:'id',type:'number'}]}]}]};
  f.adapter.getConnectionSchema=async()=>catalog;
  f.adapter.semanticWorkflow=async()=>{
    discoveries++;let latest=structuredClone(catalog),connection={provider:'postgresql',revision};
    if(discoveries>1){
      latest.observedAt='later-read';
      if(scenario==='property-order')latest=Object.fromEntries(Object.entries(latest).reverse());
      if(scenario==='database')latest.database='another_database';
      if(scenario==='provider')connection.provider='snowflake';
      if(scenario==='revision')connection.revision=2;
      if(scenario==='schema')latest.schemas[0].name='private';
      if(scenario==='table')latest.schemas[0].tables[0].name='different_orders';
      if(scenario==='physical-table')latest.schemas[0].tables[0].physicalName='replacement_storage';
      if(scenario==='column')latest.schemas[0].tables[0].columns[0].name='different_id';
      if(scenario==='physical-column')latest.schemas[0].tables[0].columns[0].physicalName='replacement_id';
      if(scenario==='type')latest.schemas[0].tables[0].columns[0].type='text';
      if(scenario==='refresh-marker')latest.refreshedAt='new-catalog-capture';
    }
    return {connection,catalog:latest};
  };
  f.adapter.startConnectionQuery=async(_w,connectionId,{sql})=>{queries++;return {id:crypto.randomUUID(),connectionId,connectionRevision:revision,kind:'query',status:'succeeded',result:{rows:sql.includes('"violations"')?[{violations:0}]:[{__source_rows:10,orders:10}],truncated:false}};};
  f.set({modelId:null,expectedVersion:null,draftId:'new-orders',editorMode:'create',creationDraft:{source:{remote:true,connectionId:'con_test',physicalSchema:'public',physicalTable:'orders',databaseName:'demo'}}});
  const yaml=stringify({type:'semantic_candidate',name:'Orders',description:'Order activity.',base:{schema:'public',table:'orders',alias:'o'},grain:['id'],joins:[],dimensions:[],measures:[{name:'orders',aggregate:'count',description:'Number of orders.'}],questions:[]});
  const result=await f.save({yaml}),allowed=['observedAt','observedAt-builtin','property-order'].includes(scenario);
  assert.equal(result.isError,!allowed,JSON.stringify(result));
  assert.equal(queries,4,'grain, reference, joined and grouped queries still run exactly once');
  assert.equal(discoveries,2,'only before/after discovery is needed');
  assert.equal((await f.store.list(f.scope)).length,allowed?1:0);
  if(!allowed)assert.match(JSON.stringify(result),/MODELING_SOURCE_CHANGED/);
});

for(const scenario of ['revision-before','provider-before','receipt-revision','receipt-connection','receipt-kind','revision-after','provider-after','current-revision','builtin-null','polled-revision','polled-id'])test(`builder query keeps the captured connection identity (${scenario})`,async t=>{
  const f=await fixture(t);let reads=0,queries=0;const cancelled=[];
  const initialRevision=scenario==='builtin-null'?null:scenario==='current-revision'?2:1;
  f.adapter.listConnections=async()=>{
    reads++;const changed=scenario.endsWith('-before')?reads>=2:scenario.endsWith('-after')?reads>=3:false;
    return [{id:'con_test',workspaceId:f.scope.workspaceId,provider:changed&&scenario.startsWith('provider')?'snowflake':'postgresql',revision:changed&&scenario.startsWith('revision')?2:initialRevision}];
  };
  f.adapter.getConnectionSchema=async()=>({database:'demo',schemas:[{name:'public',tables:[{name:'orders',columns:[{name:'id',type:'number'}]}]}]});
  const receipt={id:'owned-job',connectionId:'con_test',connectionRevision:initialRevision,kind:'query',status:'succeeded',result:{rows:[{id:'source-row'}],rowCount:1,truncated:false}};
  f.adapter.startConnectionQuery=async()=>{queries++;return {...receipt,...(scenario.startsWith('polled')?{status:'queued',result:null}:{}),...(scenario==='receipt-revision'?{connectionRevision:2}:{}),...(scenario==='receipt-connection'?{connectionId:'another'}:{}),...(scenario==='receipt-kind'?{kind:'preview'}:{})};};
  f.adapter.getConnectionQuery=async(_w,id)=>{assert.equal(id,'owned-job');return {...receipt,...(scenario==='polled-revision'?{connectionRevision:2}:{id:'unrelated-job'})};};
  f.adapter.cancelConnectionQuery=async(_w,id)=>{cancelled.push(id);};
  f.set({modelId:null,expectedVersion:null,draftId:'new-orders',editorMode:'create',creationDraft:{source:{remote:true,connectionId:'con_test',physicalSchema:'public',physicalTable:'orders',databaseName:'demo'}}});
  const result=await f.call('modeling_query',{sql:'SELECT id FROM public.orders'}),allowed=['current-revision','builtin-null'].includes(scenario);
  assert.equal(result.isError,!allowed,JSON.stringify(result));assert.equal(queries,scenario.endsWith('-before')?0:1);
  if(allowed)assert.deepEqual(result.value.rows,receipt.result.rows);
  else {assert.match(JSON.stringify(result),/MODELING_(QUERY_)?SOURCE_CHANGED/);assert.doesNotMatch(JSON.stringify(result),/source-row/);}
  assert.deepEqual(cancelled,scenario.startsWith('polled')?['owned-job']:[],'only the originally submitted active job can be cancelled');
});

test('builder refuses a historical workflow whose connection revision changed before querying',async t=>{
  const f=await fixture(t),runId='sem_'+'c'.repeat(32);let queries=0;
  f.adapter.listConnections=async()=>[{id:'con_test',workspaceId:f.scope.workspaceId,provider:'postgresql',revision:2}];
  f.adapter.getConnectionSchema=async()=>({database:'demo',schemas:[{name:'public',tables:[{name:'orders',columns:[{name:'id',type:'number'}]}]}]});
  f.adapter.semanticWorkflow=async()=>({id:runId,revision:1,status:'draft',connectionId:'con_test',source:{database:'demo',provider:'postgresql',connectionRevision:1},candidate:{base:{schema:'public',table:'orders'}}});
  f.adapter.startConnectionQuery=async()=>{queries++;throw new Error('must not query the replacement connection');};
  f.set({modelId:null,workflowRunId:runId,workflowRevision:1});
  const result=await f.call('modeling_query',{sql:'SELECT id FROM public.orders'});assert.equal(result.isError,true);assert.match(JSON.stringify(result),/MODELING_SOURCE_CHANGED/);assert.equal(queries,0);
});
