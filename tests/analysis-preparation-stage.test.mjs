import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {BrieferService} from '../briefer-integration/service/index.mjs';
import {SemanticRequests} from '../briefer-integration/service/semantic-requests.mjs';
import {createBrieferTools} from '../briefer-integration/dsh-adapter/tools.mjs';
import {createNotebookSessionResolver} from '../briefer-integration/dsh-adapter/session-owner.mjs';
import {createAnalysisStageIdentity} from '../briefer-integration/dsh-adapter/analysis-stage-identity.mjs';
import {preparationSql} from '../briefer-integration/service/analysis-preparation.mjs';
import {sharedDatasetInputCode} from '../integrations/briefer-extensions/python-output-contract.js';
const require=createRequire(new URL('../dsh-web/profiles/web/package.json',import.meta.url));
const load=name=>import(pathToFileURL(require.resolve(name)).href);
const {Context}=await load('@deepseek-ai/cordis'),{SessionStore}=await load('@deepseek-ai/dsh-session');
const {SessionProjectionRegistry}=await load('@deepseek-ai/dsh-session-projection');
const {agentPresetProjectionDefinition}=await load('@deepseek-ai/dsh-agent-preset-registry');
const doc='11111111-1111-4111-a111-111111111111',blockId='22222222-2222-4222-a222-222222222222',revision='a'.repeat(64),project={id:'project',workspace:resolve('.')};
const presentation=role=>({role,purpose:'原表核对',...(role==='result'?{question:'销售额是多少？',evidenceOutputIds:[blockId]}:{})});

function fixture(){
  const ctx=new Context(),sessions=new SessionStore(ctx),sessionProjections=new SessionProjectionRegistry(ctx);sessionProjections.register(agentPresetProjectionDefinition);
  const owner=sessions.create('owner',{meta:{cwd:project.workspace,agentPreset:'standard'}});
  owner.append('agent-preset/selected',{agentPreset:'data-analyst'});
  const child=sessions.create('child',{meta:{cwd:project.workspace,agentPreset:'data-analyst',origin:'subagent',parentSession:'owner',delegationDepth:1}});
  const runtime={sessions,sessionProjections,sessionController:{inspect:async()=>null}};
  const sessionOwner=createNotebookSessionResolver(runtime),identity=createAnalysisStageIdentity(runtime,sessionOwner);
  const store=new SemanticRequests('unused-in-memory');
  const blocks=[{id:blockId,language:'sql',source:'SELECT * FROM public.orders LIMIT 100',dataSourceId:'platform:project:conn',isFileDataSource:false,presentation:presentation('preparation')}];
  const schema={id:'ds_raw',workspaceId:project.id,version:1,source:{kind:'file'},columns:[]};
  const catalog=id=>({connectionId:id,database:id==='sf'?'SALES_DB':'sales',schemas:[{name:id==='sf'?'PUBLIC':'public',tables:[{name:id==='sf'?'ORDERS':'orders',columns:[]}]}]});
  const adapterReads=[],accepted=[];
  const adapter={call:async(method,args)=>{adapterReads.push(method);if(method==='read'){assert.equal(args.documentId,doc);return {documentId:doc,revision,blocks};}if(method==='sources')return [{id:'native-snowflake',type:'snowflake'}];throw Error(`Unexpected adapter call ${method}`);}};
  const shared={listConnections:async workspace=>workspace===project.id?[{id:'conn',provider:'postgresql',workspaceId:project.id},{id:'sf',provider:'snowflake',workspaceId:project.id}]:[],getConnectionSchema:async(_workspace,id)=>catalog(id),getSchema:async()=>schema};
  const service=new BrieferService({adapter,shared,analysis:{engine:{}},draftPath:'unused/drafts.json',semanticRequests:store,sessionOwner,analysisStageIdentity:identity});
  // Retain the actual service stage guard. The execution boundary records calls
  // rather than executing SQL or mutating a live Notebook.
  service.call=async(method,args)=>{accepted.push({method,args});return {revision};};
  const tools=createBrieferTools({service,project:async()=>project,defineTool:spec=>spec});
  const exec=session=>({agent:{session,ctx:{get:name=>name==='sessionProjections'?sessionProjections:undefined,sessionProjections}}});
  const call=(name,args={},session=child)=>tools.find(t=>t.name===name).execute({documentId:doc,expectedRevision:revision,operationId:'attempt',...args},exec(session));
  const stage=(method,args={})=>service.checkAnalysisStage(method,{sessionId:child.id,documentId:doc,expectedRevision:revision,...args},project,{executionHeader:child.header});
  const request=patch=>store.rows.set('request',{requestId:'request',projectId:project.id,ownerSessionId:owner.id,documentId:doc,sourceBlockId:blockId,source:{kind:'connection',connectionId:'conn',schema:'public',physicalTable:'orders'},models:[],...patch});
  return {owner,child,runtime,identity,service,store,blocks,schema,accepted,adapterReads,call,stage,request};
}

test('trusted selected owner governs a child before any Notebook binding or semantic request exists',async()=>{
  const f=fixture();assert.equal(f.owner.header.agentPreset,'standard');
  assert.deepEqual(await f.identity(project,'child'),{kind:'analysis',ownerSessionId:'owner'});
  assert.equal(f.service.notebooks.get(project.id,'owner'),null);
  await assert.rejects(f.call('briefer_write_block',{language:'sql',connectionId:'conn',source:'SELECT SUM(amount) FROM public.orders',presentation:presentation('preparation')}),{code:'ANALYSIS_MODEL_REQUIRED'});
  await assert.rejects(f.call('briefer_write_block',{language:'python',source:'result = data.groupby("country").sum()',outputName:'result',presentation:presentation('preparation')}),{code:'ANALYSIS_MODEL_REQUIRED'});
  await assert.rejects(f.call('briefer_write_block',{language:'markdown',source:'销售额已经算好。',presentation:presentation('result')}),{code:'ANALYSIS_MODEL_REQUIRED'});
  assert.equal(f.accepted.length,0);
});

test('an existing Notebook binding without a request still cannot run formal analysis, and read-only follow-up remains available',async()=>{
  const f=fixture();f.service.notebooks.rows.set('owner',{sessionId:'owner',projectId:project.id,documentId:doc});
  await assert.rejects(f.call('briefer_write_block',{language:'sql',connectionId:'conn',source:'SELECT SUM(amount) FROM public.orders'}),{code:'ANALYSIS_MODEL_REQUIRED'});
  f.runtime.sessionProjections.stateOf=()=>undefined;
  for(const method of ['read','state','result','outputs.list','outputs.read','pivot.read','shared_models','shared_model','semantic.status'])await f.stage(method);
  assert.equal(f.accepted.length,0);assert.equal(f.adapterReads.length,0,'read-only stage checking neither queries data nor re-prepares a model');
});

test('original columns and COUNT(*) execute as preparation while final GW/presentation/publication do not',async()=>{
  const f=fixture();
  for(const source of ['SELECT * FROM public.orders LIMIT 100','SELECT id, amount FROM public.orders ORDER BY id LIMIT 20','SELECT COUNT(*) AS total FROM public.orders'])await f.call('briefer_write_block',{language:'sql',connectionId:'conn',source,presentation:presentation('preparation')});
  assert.equal(f.accepted.length,3);
  await assert.rejects(f.call('briefer_write_pivot',{input:{producerBlockId:blockId,outputName:'raw',binding:'upstream'},pivot:{rows:['country'],columns:[],metrics:[{field:'amount',aggregate:'sum'}]},presentation:presentation('result')}),{code:'ANALYSIS_MODEL_REQUIRED'});
  for(const method of ['gw.write','publish','gw.materialize','import_model','import_dataset'])await assert.rejects(f.stage(method),{code:'ANALYSIS_MODEL_REQUIRED'});
  await f.stage('presentation.write',{blockId,presentation:presentation('result')});
  await assert.rejects(f.stage('presentation.write',{blockId,presentation:presentation('caveat')}),{code:'ANALYSIS_MODEL_REQUIRED'});
  await f.stage('presentation.write',{blockId,presentation:presentation('preparation')});
  assert.equal(f.accepted.length,3,'no final write reached execution');
});

test('real run block checks actual source and document revision, never caller preparation labels',async()=>{
  const f=fixture();await f.call('briefer_run_block',{blockId,scope:'block'});
  await assert.rejects(f.call('briefer_run_block',{blockId,scope:'onwards'}),{code:'ANALYSIS_MODEL_REQUIRED'});
  await assert.rejects(f.call('briefer_run_document',{scope:'all'}),{code:'ANALYSIS_MODEL_REQUIRED'});
  await assert.rejects(f.call('briefer_run_block',{blockId,expectedRevision:'b'.repeat(64)}),{code:'VERSION_CONFLICT'});
  f.blocks[0].source='SELECT SUM(amount) FROM public.orders';
  await assert.rejects(f.call('briefer_run_block',{blockId,scope:'block'}),{code:'ANALYSIS_MODEL_REQUIRED'});
  assert.equal(f.accepted.length,1);
});

test('an actual raw source can stay expanded as a result VTable before and during a model handoff',async()=>{
  const f=fixture();await f.call('briefer_write_block',{language:'sql',connectionId:'conn',source:'SELECT * FROM public.orders LIMIT 100',presentation:presentation('result')});
  await f.call('briefer_set_presentation',{blockId,presentation:presentation('result'),visibility:{codeHidden:true,resultHidden:false}});
  f.request();await f.call('briefer_set_presentation',{blockId,presentation:presentation('result'),visibility:{codeHidden:true,resultHidden:false}});
  f.blocks[0].source='SELECT SUM(amount) FROM public.orders';
  await assert.rejects(f.call('briefer_set_presentation',{blockId,presentation:presentation('result')}),{code:'ANALYSIS_MODEL_REQUIRED'});
  assert.equal(f.accepted.length,3);
});

test('shared raw import is fixed and exact; edited Python or model-derived datasets cannot masquerade as preparation',async()=>{
  const f=fixture();await f.call('briefer_import_shared_dataset',{datasetId:'ds_raw',datasetVersion:1,outputName:'raw',presentation:presentation('preparation')});
  const source=sharedDatasetInputCode({datasetId:'ds_raw',version:1,dataframeName:'raw'});
  await f.call('briefer_write_block',{language:'python',source,outputName:'raw'});
  await assert.rejects(f.call('briefer_write_block',{language:'python',source:source+'\nraw = raw.groupby("country").sum()',outputName:'raw'}),{code:'ANALYSIS_MODEL_REQUIRED'});
  f.schema.source={kind:'model-result'};
  await assert.rejects(f.call('briefer_import_shared_dataset',{datasetId:'ds_raw',datasetVersion:1}),{code:'ANALYSIS_MODEL_REQUIRED'});
  assert.equal(f.accepted.length,2);
});

test('Snowflake/platform and native external previews retain their supported qualification',async()=>{
  const f=fixture();
  for(const source of ['SELECT * FROM SALES_DB.PUBLIC.ORDERS LIMIT 100','-- raw preview\nSELECT "Order Id" FROM "SALES_DB"."PUBLIC"."ORDERS" LIMIT 10','SELECT COUNT(*) AS TOTAL FROM SALES_DB.PUBLIC.ORDERS'])await f.call('briefer_write_block',{language:'sql',connectionId:'sf',source});
  await f.call('briefer_write_block',{language:'sql',dataSourceId:'native-snowflake',source:'SELECT * FROM SALES_DB.PUBLIC.ORDERS LIMIT 10'});
  await assert.rejects(f.call('briefer_write_block',{language:'sql',connectionId:'sf',source:'SELECT * FROM OTHER_DB.PUBLIC.ORDERS'}),{code:'ANALYSIS_MODEL_REQUIRED'});
  await assert.rejects(f.call('briefer_write_block',{language:'sql',connectionId:'conn',source:'SELECT * FROM public.unknown_table'}),{code:'ANALYSIS_MODEL_REQUIRED'});
  assert.equal(f.accepted.length,4);
});

test('old-document requests do not exempt a fresh document, and pending requests cover all final mutations',async()=>{
  const f=fixture();f.request({documentId:'old-document',models:[{modelId:'old-model',modelVersion:1}]});
  await assert.rejects(f.call('briefer_write_block',{language:'sql',connectionId:'conn',source:'SELECT SUM(amount) FROM public.orders'}),{code:'ANALYSIS_MODEL_REQUIRED'});
  f.request();for(const method of ['publish','gw.materialize'])await assert.rejects(f.stage(method,{blockId}),{code:'ANALYSIS_MODEL_REQUIRED'});
  await assert.rejects(f.stage('presentation.write',{blockId:'not-the-source',presentation:presentation('result')}),{code:'ANALYSIS_MODEL_REQUIRED'});
  await f.call('briefer_run_block',{blockId});
  f.blocks[0].source='SELECT SUM(amount) FROM public.orders';
  await assert.rejects(f.call('briefer_run_block',{blockId}),{code:'ANALYSIS_MODEL_REQUIRED'});
  f.request({models:[{modelId:'model',modelVersion:1}]});
  await f.call('briefer_write_block',{language:'sql',connectionId:'conn',source:'SELECT SUM(amount) FROM public.orders'});
  await assert.rejects(f.stage('import_model',{modelId:'model',modelVersion:2}),{code:'ANALYSIS_MODEL_BINDING_REQUIRED'});
});

test('confirmed independent Notebook keeps normal capability; unknown current identity fails closed',async()=>{
  const f=fixture();f.owner.append('agent-preset/selected',{agentPreset:'notebook-workflow'});
  await f.call('briefer_write_block',{language:'sql',connectionId:'conn',source:'SELECT SUM(amount) FROM public.orders'});
  f.runtime.sessionProjections.stateOf=()=>undefined;
  await assert.rejects(f.call('briefer_write_block',{language:'sql',connectionId:'conn',source:'SELECT SUM(amount) FROM public.orders',agentPreset:'notebook-workflow',role:'independent'}),{code:'ANALYSIS_IDENTITY_UNAVAILABLE'});
  assert.equal(f.accepted.length,1);
});

test('cold owner observation uses positive current projection and releases its lease',async()=>{
  let disposed=0;const header={id:'owner',cwd:project.workspace,agentPreset:'standard'};
  const runtime={sessions:{get:()=>undefined},sessionQuery:{observeSession:async()=>({header,projections:{values:{agentPreset:'data-analyst'}},[Symbol.dispose](){disposed++;}})}};
  const read=createAnalysisStageIdentity(runtime,async()=> 'owner');
  assert.equal((await read(project,'child')).kind,'analysis');assert.equal(disposed,1);
  runtime.sessionQuery.observeSession=async()=>({header,projections:{values:{}},[Symbol.dispose](){disposed++;}});
  assert.equal((await read(project,'child')).kind,'unknown');assert.equal(disposed,2);
});

test('preparation SQL rejects expressions, joins, disguised custom count functions and embedded queries',()=>{
  for(const sql of ['SELECT SUM(amount) FROM public.orders','SELECT * FROM public.orders JOIN public.users USING(id)','WITH t AS (SELECT * FROM public.orders) SELECT * FROM t','SELECT * FROM public.orders WHERE amount > 0','SELECT count(DISTINCT id) FROM public.orders','SELECT evil.count(*) FROM public.orders','SELECT count(*) FILTER (WHERE true) FROM public.orders','SELECT * FROM public.orders ORDER BY (SELECT 1)','SELECT * FROM public.orders LIMIT (SELECT 1)','SELECT * FROM public.orders; SELECT * FROM public.users','SELECT 1 FROM public.orders','SELECT * FROM public.orders FOR UPDATE'])assert.equal(preparationSql(sql),null,sql);
  assert.equal(preparationSql('SELECT count(*) AS rows FROM public.orders').kind,'count');
  assert.equal(preparationSql('SELECT "COUNT"(*) FROM public.orders'),null);
  assert.equal(preparationSql('SELECT * FROM "Sales DB"."Public Schema"."Order Table"','snowflake').database,'Sales DB');
});
