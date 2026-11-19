import test from 'node:test';
import assert from 'node:assert/strict';
import {ConnectionRepository,BUILTIN_ID} from '../connections/repository.mjs';
import {SemanticDataAdapter} from '../semantic/adapter.mjs';
import {SemanticWorkflow} from '../semantic/service.mjs';
import {compileCandidate} from '../semantic/definition.mjs';
import {createAnalysisSourceGuard} from '../semantic/analysis-source-scope.mjs';

function fixture(remoteRevision){
  const workspaceId='p_builtin',semanticProjectId='smp_builtin',remoteId='con_'+'a'.repeat(32);
  const table={name:'Orders',datasetId:'ds_orders',columns:[]};
  const catalog={connectionId:BUILTIN_ID,database:'logical_catalog',refreshedAt:'stable-catalog',schemas:[{name:'public',tables:[table]}]};
  const remote={id:remoteId,workspace_id:workspaceId,name:'Remote',provider:'postgresql',config:{database:'remote_db'},revision:remoteRevision};
  let stored,ingested;
  const data={pool:{query:async(sql,args)=>{
    if(sql.includes('catalog.connection_schemas'))return {rows:[{metadata:args[1]===BUILTIN_ID?catalog:{...catalog,connectionId:remoteId,database:'remote_db'}}]};
    if(sql.includes('catalog.data_connections'))return {rows:[remote]};
    throw Error(`Unexpected SQL: ${sql}`);
  }},health:async()=>({database:'physical_postgres'}),schema:async()=>({id:'ds_orders',workspaceId,version:1,physicalTable:'orders',columns:[{name:'id',type:'integer',physicalName:'id'}]}),
  ingestDataset:async value=>{ingested=JSON.parse(JSON.stringify(value));return {datasetId:'ds_snapshot',datasetVersion:1};}};
  const connections=new ConnectionRepository(data,{connector:{}});
  const project={id:semanticProjectId,workspaceId,source:{kind:'connection',connectionId:BUILTIN_ID}};
  const models={list:async()=>[],projects:{get:async()=>project,requireBound:async()=>project,assertConnection:async(_w,_p,id)=>assert.equal(id,BUILTIN_ID)},save:async value=>({...value,id:'mdl_'+'b'.repeat(32),version:1})};
  const adapter=new SemanticDataAdapter({connections,models,data});
  const store={mutate:async(input,change)=>{stored=JSON.parse(JSON.stringify(await change({id:'sem_'+'c'.repeat(32),workspaceId,semanticProjectId,revision:0})));stored.revision=1;return {run:stored,replayed:false};}};
  const workflow=new SemanticWorkflow({data,models,connections,adapter,store});
  const binding={kind:'connection',connectionId:BUILTIN_ID,provider:'postgresql',database:catalog.database,connectionRevision:null};
  return {workspaceId,semanticProjectId,remoteId,catalog,data,connections,adapter,workflow,binding,stored:()=>stored,ingested:()=>ingested};
}

test('real builtin repository → semantic discover → guarded start persists explicit null revision',async()=>{
  const f=fixture(1),raw=await f.connections.builtin(f.workspaceId);
  assert.equal(Object.hasOwn(raw,'revision'),false);assert.equal(raw.config.database,'physical_postgres');
  const discovered=await f.adapter.discover(f.workspaceId,BUILTIN_ID);
  assert.equal(Object.hasOwn(discovered.connection,'revision'),true);assert.equal(discovered.connection.revision,null);
  assert.equal(discovered.catalog.database,'logical_catalog');
  const input={workspaceId:f.workspaceId,semanticProjectId:f.semanticProjectId,connectionId:BUILTIN_ID,analysisSourceBinding:f.binding};
  const directory=await f.workflow.execute({...input,action:'discover'});assert.equal(directory.connection.revision,null);
  const run=await f.workflow.execute({...input,action:'start',operationId:'builtin-start',request:'Count orders'},{actor:{role:'semantic-analyst',sessionId:'analyst',ownerSessionId:'main'}});
  assert.equal(run.source.connectionRevision,null);assert.equal(f.stored().source.connectionRevision,null);
  assert.ok(JSON.stringify(f.stored()).includes('"connectionRevision":null'));
  await f.adapter.assertCurrent(run);
});

test('actual snapshot publication preserves builtin null revision in fixed dataset lineage',async()=>{
  const f=fixture(1),input={workspaceId:f.workspaceId,semanticProjectId:f.semanticProjectId,connectionId:BUILTIN_ID,analysisSourceBinding:f.binding};
  await f.workflow.execute({...input,action:'start',operationId:'builtin-snapshot',request:'Count orders'},{actor:{role:'semantic-analyst',sessionId:'analyst',ownerSessionId:'main'}});
  const run=f.stored(),sql=compileCandidate({name:'Order count',base:{schema:'public',table:'orders',alias:'o'},grain:['id'],dimensions:[],measures:[{name:'rows',aggregate:'count',description:'Order row count'}]},run.catalog);
  Object.assign(run,{candidate:sql.candidate,sql,snapshot:{offset:0,truncated:false,rows:[{rows:1}],columns:[{name:'rows',type:'number'}]},snapshotQueryJobId:'query',captureTime:'capture',evidence:[]});
  const model=await f.adapter.publish(run),saved=f.ingested();
  assert.equal(saved.source.connectionRevision,null);assert.equal(saved.source.database,f.binding.database);
  const guard=createAnalysisSourceGuard({binding:f.binding,workspaceId:f.workspaceId,readSchema:async()=>({id:model.datasetId,version:model.datasetVersion,workspaceId:f.workspaceId,source:saved.source})});
  await guard.model(model);
});

test('remote missing, null or invalid revision cannot be normalized into a builtin identity',async()=>{
  for(const revision of [undefined,null,0,'1',-1]){
    const f=fixture(revision);await assert.rejects(f.adapter.discover(f.workspaceId,f.remoteId),{code:'SEMANTIC_CONNECTION_CHANGED',status:409});
  }
  const valid=fixture(7);assert.equal((await valid.adapter.discover(valid.workspaceId,valid.remoteId)).connection.revision,7);
});
