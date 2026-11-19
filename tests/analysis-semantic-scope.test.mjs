import test from 'node:test';
import assert from 'node:assert/strict';
import {SemanticRequests} from '../briefer-integration/service/semantic-requests.mjs';
import {createSemanticScope,createEditorContexts} from '../semantic-modeling/dsh-adapter/context.mjs';
import {createSemanticTools} from '../semantic-modeling/dsh-adapter/tools.mjs';

const mismatch={code:'SEMANTIC_SCOPE_MISMATCH',status:403};
function fixture({dataset=false}={}){
  const workspaceId='p_analysis',semanticProjectId='smp_analysis';
  const owner={id:'analysis-root',cwd:'D:/analysis',agentPreset:'data-analyst'};
  const child={id:'analysis-child',cwd:owner.cwd,agentPreset:'data-analyst',origin:'subagent',parentSession:owner.id,delegationDepth:1};
  const source=dataset?{kind:'dataset',datasetId:'ds_upload',datasetVersion:2}:{kind:'connection',connectionId:'conn',provider:'postgresql',database:'sales',connectionRevision:3,schema:'public',table:'orders',catalogCapturedAt:'old-snapshot'};
  const store=new SemanticRequests('not-used-in-memory');
  store.rows.set('request-1',{requestId:'request-1',projectId:workspaceId,semanticProjectId,ownerSessionId:owner.id,source:structuredClone(source)});
  const currentProject={id:semanticProjectId,workspaceId,source:dataset?{kind:'dataset',datasetId:source.datasetId}:{kind:'connection',connectionId:source.connectionId}};
  const connection={id:'conn',workspaceId,provider:'postgresql',revision:3,config:{database:'sales'}};
  const catalog={connectionId:'conn',database:'sales',refreshedAt:'new-snapshot',schemas:[{name:'related',tables:[{name:'customers'}]}]};
  const schema={id:'ds_upload',workspaceId,version:2,columns:[{name:'value',type:'number'}]};
  const businessCalls=[],metadataCalls=[];
  const adapter={
    listModelSessions:async()=>{metadataCalls.push('sessions');return [{sessionId:owner.id,workspaceId,semanticProjectId:'smp_other_editor'}];},
    listSemanticProjects:async()=>{metadataCalls.push('projects');return [structuredClone(currentProject)];},
    listConnections:async()=>{metadataCalls.push('connections');return [structuredClone(connection)];},
    getConnectionSchema:async()=>{metadataCalls.push('catalog');return structuredClone(catalog);},
    getSchema:async()=>{metadataCalls.push('schema');return structuredClone(schema);},
    semanticWorkflow:async input=>{businessCalls.push(input);return {id:'run',kind:'remote',status:'draft',source:{database:catalog.database},connectionId:connection.id};},
    semanticAgentWorkflow:async input=>adapter.semanticWorkflow(input)
  };
  const readSessionHeader=async id=>id===owner.id?owner:undefined;
  const resolve=header=>store.resolveScope({header,workspaceId,readSessionHeader});
  const scopeForHeader=createSemanticScope({adapter,project:async()=>({id:workspaceId}),readSessionHeader,resolveAnalysisScope:input=>store.resolveScope({...input,readSessionHeader})});
  const tools=createSemanticTools({adapter,scopeForHeader,contexts:createEditorContexts(),defineTool:spec=>spec,roleForExecution:()=> 'semantic-analyst'});
  const call=(name,args={})=>tools.find(t=>t.name===name).execute(args,{agent:{session:{header:child}},signal:new AbortController().signal});
  return {workspaceId,owner,child,store,source,currentProject,connection,catalog,schema,adapter,businessCalls,metadataCalls,resolve,scopeForHeader,call};
}

test('persistent analysis scope pins database identity while allowing related tables and catalog refreshes',async()=>{
  const f=fixture(),first=await f.resolve(f.child);
  assert.deepEqual(first.analysisSourceBinding,{kind:'connection',connectionId:'conn',provider:'postgresql',database:'sales',connectionRevision:3});
  assert.equal(first.ownerSessionId,f.owner.id);
  first.analysisSourceBinding.database='forged';
  assert.equal((await f.resolve(f.child)).analysisSourceBinding.database,'sales','returned scope cannot mutate the durable binding');
  const row=f.store.rows.get('request-1');
  f.store.rows.set('request-2',{...structuredClone(row),requestId:'request-2',source:{...row.source,schema:'related',table:'customers',catalogCapturedAt:'new-snapshot'}});
  await f.call('semantic_discover');
  await f.call('semantic_start_analysis',{connectionId:'conn',request:'查看订单',operationId:'start'});
  assert.equal(f.businessCalls.length,2);
  assert.equal(f.businessCalls[1].semanticProjectId,'smp_analysis');
  assert.equal(f.metadataCalls.includes('sessions'),false,'ordinary editor binding cannot override the analysis handoff');
});

test('all semantic reads and new starts reject changed database, connection, project or ownership before backend execution',async t=>{
  const cases={
    database:f=>{f.catalog.database='other_database';},
    revision:f=>{f.connection.revision++;},
    provider:f=>{f.connection.provider='snowflake';},
    'connection removed':f=>{f.connection.id='other_connection';},
    'connection workspace':f=>{f.connection.workspaceId='other_workspace';},
    'project rebound':f=>{f.currentProject.source.connectionId='other_connection';},
    'project workspace':f=>{f.currentProject.workspaceId='other_workspace';},
    'catalog identity':f=>{f.catalog.connectionId='other_connection';},
    'source kind':f=>{f.currentProject.source={kind:'dataset',datasetId:'other_dataset'};},
  };
  for(const [label,change]of Object.entries(cases))await t.test(label,async()=>{
    const f=fixture();await f.scopeForHeader(f.child);change(f);
    for(const [name,args]of [['semantic_discover',{}],['semantic_start_analysis',{connectionId:'conn',operationId:'start',request:'查看订单'}],['semantic_query_source',{runId:'run',sql:'select * from public.orders',operationId:'query'}]])await assert.rejects(f.call(name,args),mismatch);
    assert.equal(f.businessCalls.length,0);
  });
});

test('builtin logical database is compared with its catalog rather than the physical storage database',async()=>{
  const f=fixture();f.connection.config.database='physical_postgres';
  f.connection.revision=undefined;f.connection.id='builtin-postgres';f.catalog.connectionId=f.connection.id;
  f.currentProject.source.connectionId=f.connection.id;
  f.store.rows.get('request-1').source={...f.source,connectionId:f.connection.id,connectionRevision:null};
  await f.call('semantic_discover');assert.equal(f.businessCalls.length,1);
  f.catalog.database='another_logical_database';await assert.rejects(f.call('semantic_discover'),mismatch);
  assert.equal(f.businessCalls.length,1);
});

test('mixed or missing durable source bindings fail closed without widening the session',async()=>{
  for(const patch of [{database:'other'},{connectionRevision:4},{provider:'snowflake'},{kind:'dataset',datasetId:'other',datasetVersion:1}]){
    const f=fixture(),row=f.store.rows.get('request-1');
    f.store.rows.set('request-2',{...structuredClone(row),requestId:'request-2',source:{...row.source,...patch}});
    await assert.rejects(f.scopeForHeader(f.child),mismatch);assert.equal(f.businessCalls.length,0);
  }
  const f=fixture();delete f.store.rows.get('request-1').source;
  await assert.rejects(f.scopeForHeader(f.child),mismatch);
});

test('file analysis checks the fixed dataset version, workspace and current project binding',async t=>{
  const good=fixture({dataset:true});assert.equal((await good.scopeForHeader(good.child)).analysisSourceBinding.datasetVersion,2);
  const cases={version:f=>{f.schema.version=3;},owner:f=>{f.schema.workspaceId='default';},identity:f=>{f.schema.id='other';},project:f=>{f.currentProject.source.datasetId='other';}};
  for(const [label,change]of Object.entries(cases))await t.test(label,async()=>{
    const f=fixture({dataset:true});change(f);await assert.rejects(f.call('semantic_discover'),mismatch);assert.equal(f.businessCalls.length,0);
  });
});

test('native ancestry and model-claimed analysis bindings cannot bypass the trusted source',async()=>{
  const f=fixture();
  await assert.rejects(f.scopeForHeader({...f.child,cwd:'D:/other'}),mismatch);
  await assert.rejects(f.scopeForHeader({...f.child,delegationDepth:2}),mismatch);
  await assert.rejects(f.call('semantic_discover',{analysisSourceBinding:{...f.source,database:'other'}}),mismatch);
  assert.equal(f.businessCalls.length,0);
  assert.equal(await f.resolve({...f.child,agentPreset:'semantic-coordinator'}),null,'ordinary semantic teams retain their existing scope resolver');
});
