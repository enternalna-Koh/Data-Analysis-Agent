import test from 'node:test';
import assert from 'node:assert/strict';
import {SemanticRequests} from '../briefer-integration/service/semantic-requests.mjs';
import {createSemanticScope,createEditorContexts} from '../semantic-modeling/dsh-adapter/context.mjs';
import {createSemanticTools} from '../semantic-modeling/dsh-adapter/tools.mjs';
import {semanticRoleTools} from '../semantic-modeling/dsh-adapter/agent-policy.mjs';
import {SemanticWorkflow} from '../data-platform/semantic/service.mjs';
import {SemanticRunRepository} from '../data-platform/semantic/repository.mjs';
import {ModelRepository} from '../data-platform/models/repository.mjs';
import {createAnalysisSourceGuard} from '../data-platform/semantic/analysis-source-scope.mjs';
import {analysisSourceAdapter} from '../semantic-modeling/dsh-adapter/analysis-source-adapter.mjs';

const mismatch={code:'SEMANTIC_SCOPE_MISMATCH',status:403};
const id=(kind,char)=>`${kind}_${char.repeat(32)}`;
function fixture(){
  const workspaceId='p_analysis',semanticProjectId='smp_analysis',owner={id:'analysis-root',cwd:'D:/review',agentPreset:'data-analyst'};
  const child={id:'analysis-child',cwd:owner.cwd,agentPreset:'data-analyst',origin:'subagent',parentSession:owner.id,delegationDepth:1};
  const binding={kind:'connection',connectionId:'conn',provider:'postgresql',database:'sales',connectionRevision:3};
  const project={id:semanticProjectId,workspaceId,source:{kind:'connection',connectionId:'conn'}};
  const connection={id:'conn',workspaceId,provider:'postgresql',revision:3};
  const catalog={connectionId:'conn',provider:'postgresql',database:'sales',refreshedAt:'current',schemas:['public','related'].map(name=>({name,tables:[{name:'orders',columns:[{name:'id',type:'integer'}]}]}))};
  const schemas=new Map(),modelsById=new Map(),runs=new Map(),counters={sqlReads:0,evidenceRows:0,mutations:0,workflowInputs:[]};
  function addModel(char,source={connectionId:'conn',database:'sales',connectionRevision:3},datasetVersion=1){
    const datasetId=id('ds',char),modelId=id('mdl',char);
    schemas.set(`${datasetId}:${datasetVersion}`,{id:datasetId,workspaceId,version:datasetVersion,physicalSchema:'private_snapshot',physicalTable:`snapshot_${char}`,columns:[{name:'category',type:'text',physicalName:'category'}],source:{kind:'semantic-snapshot',...source}});
    const model={id:modelId,workspaceId,semanticProjectId,version:3,name:`Model ${char}`,datasetId,datasetVersion,dimensions:['category'],measures:[{name:'count',aggregate:'count'}]};modelsById.set(modelId,model);return model;
  }
  const current=addModel('a'),other=addModel('b'),oldDatabase=addModel('c',{connectionId:'conn',database:'old_database',connectionRevision:2}),oldRevision=addModel('d',{connectionId:'conn',database:'sales',connectionRevision:2});
  function addRun(char,{source={provider:'postgresql',database:'sales',connectionRevision:3},target=null,kind='remote',connectionId='conn'}={}){
    const run={id:id('sem',char),workspaceId,semanticProjectId,ownerSessionId:owner.id,kind,connectionId,source,revision:1,status:'draft',catalog,workflowVersion:2,publishTarget:{modelId:target?.id??null,expectedVersion:target?.version??null},evidence:[{id:'saved',label:'Saved evidence',status:'passed',rows:[{value:9}],columns:[{name:'value',type:'number'}],rowCount:1,truncated:false}]};runs.set(run.id,run);return run;
  }
  const currentRun=addRun('a'),oldRun=addRun('b',{source:{provider:'postgresql',database:'old_database',connectionRevision:2}}),targetRun=addRun('c',{target:other});
  const pool={query:async(sql,args)=>{
    if(sql.includes('catalog.semantic_runs'))return {rows:[...runs.values()].filter(r=>r.workspaceId===args[0]&&r.semanticProjectId===args[1]&&(!args[2]||r.id===args[2])).map(state=>({state}))};
    if(sql.includes('catalog.models'))return {rows:[...modelsById.values()].filter(m=>m.workspaceId===args[0]&&(!args[1]||m.id===args[1])&&(!args[2]||m.version===args[2])).map(({id,workspaceId,semanticProjectId,version,...definition})=>({id,workspaceId,semanticProjectId,version,definition}))};
    throw Error(`Unexpected metadata SQL: ${sql}`);
  },connect:async()=>({query:async sql=>{if(/^select/i.test(sql)){counters.sqlReads++;return {rows:sql.startsWith('select count(*) as total')?[{total:'1'}]:[{v0:'Current database only',v1:'1'}]};}return {rows:[]};},release(){}})};
  const data={pool,schema:async(datasetId,version)=>{const value=schemas.get(`${datasetId}:${version??1}`);assert.ok(value,`Missing fixture schema ${datasetId}:${version}`);return value;}};
  const models=new ModelRepository(data);
  models.projects={get:async()=>project,requireBound:async()=>project,assertConnection:async(_w,_p,conn)=>assert.equal(conn,'conn')};
  const store=new SemanticRunRepository(pool);
  store.mutate=async(input,change)=>{const previous=input.runId?runs.get(input.runId):{id:id('sem','e'),workspaceId,semanticProjectId,revision:0};if(input.runId)assert.equal(input.expectedRevision,previous.revision);const next=await change(structuredClone(previous));next.revision=previous.revision+1;runs.set(next.id,next);counters.mutations++;return {run:next,replayed:false};};
  const workflow=new SemanticWorkflow({data,models,store,connections:{list:async()=>[connection]},adapter:{discover:async()=>({connection,catalog})}});
  const requests=new SemanticRequests('unused-test-path');requests.rows.set('request',{requestId:'request',projectId:workspaceId,semanticProjectId,ownerSessionId:owner.id,source:binding});
  const adapter={listSemanticProjects:async()=>[project],listConnections:async()=>[connection],getConnectionSchema:async()=>catalog,getSchema:data.schema,
    listModels:w=>models.list(w),getModel:(w,m,v)=>models.get(w,m,v),queryModel:input=>models.query(input),
    semanticWorkflow:async input=>{counters.workflowInputs.push(input);return workflow.execute(input);},semanticAgentWorkflow:async(input,options)=>{counters.workflowInputs.push(input);return workflow.execute(input,{actor:options.actor});}};
  const readSessionHeader=async name=>name===owner.id?owner:undefined;
  const scopeForHeader=createSemanticScope({adapter,project:async()=>({id:workspaceId}),readSessionHeader,resolveAnalysisScope:input=>requests.resolveScope({...input,readSessionHeader})});
  const contexts=createEditorContexts();let role='semantic-analyst';
  const tools=createSemanticTools({adapter,scopeForHeader,contexts,defineTool:s=>s});
  const call=(name,args={},header=child)=>tools.find(t=>t.name===name).execute(args,{agent:{session:{header},ctx:{tools:{get:name=>semanticRoleTools[role].includes(name)?{}:undefined}}},signal:new AbortController().signal});
  return {binding,workspaceId,semanticProjectId,owner,child,project,connection,catalog,schemas,modelsById,runs,counters,current,other,oldDatabase,oldRevision,currentRun,oldRun,targetRun,adapter,workflow,store,requests,contexts,scope:()=>scopeForHeader(child),call,setRole:value=>{role=value;},addModel,addRun};
}

test('real scope + tools + model repository reject old database/revision snapshots before SQL executes',async()=>{
  const f=fixture();
  for(const model of [f.oldDatabase,f.oldRevision]){
    await assert.rejects(f.call('semantic_query_model',{modelId:model.id,version:3}),mismatch);
    await assert.rejects(f.call('semantic_get_model',{modelId:model.id,version:3}),mismatch);
  }
  assert.equal(f.counters.sqlReads,0);
  const result=await f.call('semantic_query_model',{modelId:f.current.id,version:3});
  assert.deepEqual(result.rows,[{category:'Current database only',count:1}]);assert.equal(f.counters.sqlReads,2);
});

test('real workflow rejects old run preview, detail and evidence pages before public evidence is touched',async()=>{
  const f=fixture(),oldRevisionRun=f.addRun('d',{source:{provider:'postgresql',database:'sales',connectionRevision:2}});
  for(const run of [f.oldRun,oldRevisionRun]){
    Object.defineProperty(run,'evidence',{get(){f.counters.evidenceRows++;throw Error('OLD PRIVATE ROWS MUST NOT BE READ');}});
    for(const extra of [{},{includeDetails:true},{detailSection:'yaml'},{evidenceId:'saved',offset:0,limit:10}])await assert.rejects(f.call('semantic_read_workflow',{runId:run.id,...extra}),mismatch);
  }
  assert.equal(f.counters.evidenceRows,0);
  const page=await f.call('semantic_read_workflow',{runId:f.currentRun.id,evidenceId:'saved',offset:0,limit:10});
  assert.deepEqual(page.rows,[{value:9}]);assert.equal(page.complete,true);
});

test('context, discover and real repository list omit historical sources but retain related schemas',async()=>{
  const f=fixture();
  const context=await f.call('semantic_context');assert.deepEqual(context.models.map(m=>m.id),[f.current.id,f.other.id]);assert.deepEqual(context.workflow.runs.map(r=>r.id),[f.currentRun.id,f.targetRun.id]);
  const discovered=await f.call('semantic_discover',{connectionId:'conn'});assert.deepEqual(discovered.models.map(m=>m.id),[f.current.id,f.other.id]);assert.deepEqual(discovered.catalog.schemas.map(s=>s.name),['public','related']);
  assert.ok(f.counters.workflowInputs.every(input=>JSON.stringify(input.analysisSourceBinding)===JSON.stringify(f.binding)));
});

test('host binding cannot be overridden and malformed lineage fails closed',async()=>{
  const f=fixture();for(const name of ['semantic_discover','semantic_read_workflow','semantic_get_model','semantic_start_analysis'])await assert.rejects(f.call(name,{analysisSourceBinding:{...f.binding,database:'old_database'}}),mismatch);
  assert.equal(f.counters.workflowInputs.length,0);
  const guarded=analysisSourceAdapter(f.adapter,await f.scope());
  await assert.rejects(guarded.semanticWorkflow({workspaceId:f.workspaceId,semanticProjectId:f.semanticProjectId,action:'status',runId:f.oldRun.id,analysisSourceBinding:{...f.binding,database:'old_database',connectionRevision:2}}),mismatch);
  assert.deepEqual(f.counters.workflowInputs.at(-1).analysisSourceBinding,f.binding);
  delete f.schemas.get(`${f.current.datasetId}:1`).source.connectionRevision;
  await assert.rejects(f.call('semantic_query_model',{modelId:f.current.id,version:3}),mismatch);assert.equal(f.counters.sqlReads,0);
});

test('dataset and nested fixed-version lineage are checked, never accepted from a model argument',async()=>{
  const f=fixture(),schema=f.schemas.get(`${f.current.datasetId}:1`),pinned={kind:'dataset',datasetId:schema.id,datasetVersion:1};
  const guard=createAnalysisSourceGuard({binding:pinned,workspaceId:f.workspaceId,readSchema:f.adapter.getSchema});
  await guard.model(f.current);
  await assert.rejects(guard.model(f.other),mismatch);
  const derived=f.addModel('f',{kind:'model-result',datasetId:schema.id,datasetVersion:1});
  await guard.model(derived);f.schemas.get(`${derived.datasetId}:1`).source.datasetVersion=2;
  const fresh=createAnalysisSourceGuard({binding:pinned,workspaceId:f.workspaceId,readSchema:async(id,version)=>version===2?{...schema,version:2}:f.adapter.getSchema(id,version)});
  await assert.rejects(fresh.model(derived),mismatch);
});

test('foreign run mutations stop before candidate compilation or persistence',async()=>{
  const f=fixture();f.setRole('semantic-modeler');await assert.rejects(f.call('semantic_workflow',{action:'propose',runId:f.oldRun.id,expectedRevision:1,operationId:'old-run',candidate:{invalid:'must never compile'}}),mismatch);assert.equal(f.counters.mutations,0);
});

const candidate={name:'Count related orders',base:{schema:'related',table:'orders',alias:'o'},grain:['id'],dimensions:[],measures:[{name:'rows',aggregate:'count',description:'Fact row count'}]};
test('actual target B cannot be disguised as editor A; only a version-bound B grant permits its proposal',async()=>{
  const f=fixture();f.setRole('semantic-modeler');const scope=await f.scope(),editor=f.contexts.set(scope,{modelId:f.current.id,expectedVersion:3,dirty:false,text:'A draft'});
  const args={action:'propose',runId:f.targetRun.id,expectedRevision:1,operationId:'change-b',candidate};
  await assert.rejects(f.call('semantic_workflow',args),{code:'SEMANTIC_MODEL_AUTHORIZATION_REQUIRED'});
  await assert.rejects(f.call('semantic_workflow',{...args,modelId:f.current.id,expectedVersion:3}),{code:'SEMANTIC_PUBLISH_TARGET_CHANGED'});
  assert.equal(f.counters.mutations,0);assert.equal(f.runs.get(f.targetRun.id).candidate,undefined);
  f.contexts.authorizeModelEdit(scope,{modelId:f.other.id,expectedVersion:3,contextToken:editor.contextToken,confirmed:true});
  const result=await f.call('semantic_workflow',{...args,modelId:f.other.id,expectedVersion:3});
  assert.equal(result.publishTarget.modelId,f.other.id);assert.equal(result.candidate.name,candidate.name);assert.equal(f.counters.mutations,1);
});

test('current editor A remains editable, and backend also rejects a mismatching explicit target',async()=>{
  const f=fixture();f.setRole('semantic-modeler');f.targetRun.publishTarget={modelId:f.current.id,expectedVersion:3};
  f.contexts.set(await f.scope(),{modelId:f.current.id,expectedVersion:3,dirty:false,text:'A'});
  const args={action:'propose',runId:f.targetRun.id,expectedRevision:1,operationId:'current-a',candidate,modelId:f.current.id,expectedVersion:3};
  const result=await f.call('semantic_workflow',args);assert.equal(result.publishTarget.modelId,f.current.id);assert.equal(result.status,'proposed');
  assert.match(result.sql.groupedSql,/"related"\."orders"/);
  await assert.rejects(f.workflow.execute({...args,workspaceId:f.workspaceId,semanticProjectId:f.semanticProjectId,expectedRevision:2,modelId:f.other.id},{actor:{role:'semantic-modeler',sessionId:f.child.id,ownerSessionId:f.owner.id}}),{code:'SEMANTIC_PUBLISH_TARGET_CHANGED'});
  assert.equal(f.counters.mutations,1);
});

test('the real coordinator registry cannot impersonate the modeler or submit a proposal',async()=>{
  const f=fixture();f.setRole('semantic-coordinator');
  await assert.rejects(f.call('semantic_workflow',{action:'propose',runId:f.currentRun.id,expectedRevision:1,operationId:'main-write',candidate},f.owner),{code:'SEMANTIC_ROLE_FORBIDDEN'});
  assert.equal(f.counters.mutations,0);assert.equal(f.counters.workflowInputs.length,0);
});

test('start verifies discovered source again before a new run can be committed',async()=>{
  const f=fixture();
  f.workflow.adapter.discover=async()=>({connection:{...f.connection,revision:4},catalog:{...f.catalog,database:'other_database'}});
  await assert.rejects(f.call('semantic_start_analysis',{connectionId:'conn',request:'Count orders',operationId:'start-changed'}),mismatch);
  assert.equal(f.counters.mutations,0);
});

test('builtin virtual database and explicit null revision remain valid fixed snapshot identities',async()=>{
  const f=fixture(),source={connectionId:'builtin-postgres',database:'chinook',connectionRevision:null};
  const model=f.addModel('f',source);
  const guard=createAnalysisSourceGuard({binding:{kind:'connection',provider:'postgresql',...source},workspaceId:f.workspaceId,readSchema:f.adapter.getSchema});
  await guard.model(model);
});
