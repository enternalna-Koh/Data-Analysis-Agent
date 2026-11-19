import test from 'node:test';
import assert from 'node:assert/strict';
import {SemanticWorkflow} from '../data-platform/semantic/service.mjs';
import {SemanticRunRepository,publicRun} from '../data-platform/semantic/repository.mjs';
import {ConnectionQueries} from '../data-platform/connections/queries.mjs';
import {check} from '../data-platform/semantic/definition.mjs';
import {createSemanticTools} from '../semantic-modeling/dsh-adapter/tools.mjs';
import {createEditorContexts} from '../semantic-modeling/dsh-adapter/context.mjs';
import {semanticRoleIds,semanticRoleTools} from '../semantic-modeling/dsh-adapter/agent-policy.mjs';
import {defineTool} from '../dsh-web/profiles/web/node_modules/@deepseek-ai/dsh-tools/lib/index.js';

const workspaceId='p_evidence',semanticProjectId='smp_'+'b'.repeat(32),runId='sem_'+'a'.repeat(32),jobId='cq_'+'c'.repeat(32);
const sql='select billing_country, count(*) as invoices from public.invoice group by billing_country';
function fixture(count=49){
  const rows=Array.from({length:count},(_,i)=>({billing_country:`country-${i}`,invoices:i+1}));
  const columns=[{name:'billing_country',type:'text'},{name:'invoices',type:'number'}];
  const run={id:runId,workspaceId,semanticProjectId,kind:'remote',revision:4,status:'validated',connectionId:'con_chinook',
    source:{provider:'postgresql',database:'chinook',connectionRevision:7},
    evidence:[{id:'profile_countries',label:'同库关联发票表',sql,queryJobId:jobId,status:'observed',columns,rows:rows.slice(0,5),rowCount:count,truncated:false}]};
  const job={id:jobId,workspace_id:workspaceId,connection_id:run.connectionId,connection_revision:7,kind:'query',status:'succeeded',
    input:{kind:'query',sql,limit:100,offset:0},result:{columns,rows,rowCount:count,limit:100,offset:0,truncated:false,executedAt:'2026-10-21T16:00:00Z'}};
  const connection={id:run.connectionId,revision:7},catalog={database:'chinook'},reads=[],bindings=[];
  const pool={query:async(statement,params)=>{
    reads.push({statement,params});
    if(statement==='select state from catalog.semantic_runs where workspace_id=$1 and semantic_project_id=$2 and id=$3')
      return {rows:params[0]===run.workspaceId&&params[1]===run.semanticProjectId&&params[2]===run.id?[{state:structuredClone(run)}]:[]};
    if(statement==='select * from catalog.connection_queries where workspace_id=$1 and id=$2')
      return {rows:params[0]===job.workspace_id&&params[1]===job.id?[structuredClone(job)]:[]};
    throw new Error(`Unexpected SQL: ${statement}`);
  }};
  const connections=Object.assign(new ConnectionQueries(),{pool,
    list:async ws=>{assert.equal(ws,workspaceId);return [connection];},
    schema:async(ws,id)=>{assert.equal(ws,workspaceId);assert.equal(id,run.connectionId);return catalog;},
    startQuery:async()=>{throw new Error('Evidence reads must not rerun SQL');}});
  const projects={get:async()=>({}),assertConnection:async(ws,project,id)=>{
    bindings.push([ws,project,id]);check(ws===workspaceId&&project===semanticProjectId&&id===connection.id,'wrong binding','SEMANTIC_EVIDENCE_SCOPE',403);
  }};
  const store=new SemanticRunRepository(pool),workflow=new SemanticWorkflow({store,connections,models:{projects},adapter:{query:async()=>{throw new Error('No source query on evidence read');}}});
  const read=(patch={})=>workflow.execute({action:'read_evidence',workspaceId,semanticProjectId,runId,evidenceId:'profile_countries',...patch});
  return {run,job,connection,catalog,read,reads,bindings,workflow,rows};
}

test('historical five-row evidence explicitly distinguishes preview from complete SQL cache without altering stored records',()=>{
  const f=fixture(),before=structuredClone(f.run),view=publicRun(f.run),entry=view.evidence[0];
  assert.equal(entry.rows.length,5);assert.equal(entry.rowCount,49);assert.equal(entry.truncated,false);
  assert.deepEqual(entry.preview,{returnedRowCount:5,queryResultRowCount:49,truncated:true,queryResultTruncated:false,cacheAvailable:true,fullQueryResultAvailable:true});
  assert.equal(view.evidenceRead.tool,'semantic_read_workflow');assert.equal(view.evidenceRead.arguments.runId,runId);
  assert.deepEqual(f.run,before);
});

test('cached pages reconstruct all 49 result rows without a new SQL execution or workflow mutation',async()=>{
  const f=fixture(),before=structuredClone(f.run),all=[];let offset=0,pages=0;
  do{
    const page=await f.read({offset,limit:12});pages++;all.push(...page.rows);
    assert.equal(page.storage,'query-cache');assert.equal(page.fullQueryResultAvailable,true);assert.equal(page.complete,false);
    assert.equal(page.availableRowCount,49);assert.equal(page.queryResultRowCount,49);assert.equal(page.sql,sql);assert.equal(page.scope,'query-result');
    assert.deepEqual(page.source,{workspaceId,semanticProjectId,connectionId:'con_chinook',database:'chinook',connectionRevision:7});
    offset=page.nextOffset;assert.equal(page.hasMore,offset!==null);
  }while(offset!==null);
  assert.equal(pages,5);assert.deepEqual(all,f.rows);assert.deepEqual(f.run,before);
  assert.equal(f.reads.filter(r=>r.statement.includes('catalog.connection_queries')).length,pages);
  assert.ok(f.reads.every(r=>r.statement.startsWith('select ')));
  const complete=await f.read({limit:1000});assert.equal(complete.complete,true);assert.equal(complete.returnedRowCount,49);
  const end=await f.read({offset:49});assert.equal(end.hasMore,false);assert.equal(end.nextOffset,null);assert.equal(end.complete,false);assert.deepEqual(end.rows,[]);
});

test('analysis report citations remain pageable after candidate changes clear current evidence',async()=>{
  const f=fixture();f.run.analysisEvidence=f.run.evidence;f.run.evidence=[];
  assert.equal(publicRun(f.run).analysisEvidence[0].preview.truncated,true);
  assert.equal((await f.read()).returnedRowCount,49);
});

test('a current same-database related-table receipt can be read without limiting it to a selected base table',async()=>{
  const f=fixture();f.run.candidate={base:{schema:'public',table:'invoice_line',alias:'l'}};
  assert.equal((await f.read()).sql,sql);assert.equal(f.bindings.length,1);
});

test('missing or foreign run/evidence identities never read an arbitrary query cache',async t=>{
  for(const [name,patch,code] of [
    ['workspace',{workspaceId:'p_foreign'},'SEMANTIC_RUN_NOT_FOUND'],
    ['project',{semanticProjectId:'smp_'+'d'.repeat(32)},'SEMANTIC_RUN_NOT_FOUND'],
    ['run',{runId:'sem_'+'d'.repeat(32)},'SEMANTIC_RUN_NOT_FOUND'],
    ['evidence',{evidenceId:'invented'},'SEMANTIC_EVIDENCE_NOT_FOUND'],
    ['job id as evidence',{evidenceId:jobId},'SEMANTIC_EVIDENCE_NOT_FOUND'],
    ['job id argument',{queryJobId:jobId},'SEMANTIC_EVIDENCE_SCOPE'],
    ['connection argument',{connectionId:'con_other'},'SEMANTIC_EVIDENCE_SCOPE'],
    ['SQL argument',{sql:'select * from private'},'SEMANTIC_EVIDENCE_SCOPE']])await t.test(name,async()=>{
      const f=fixture();await assert.rejects(f.read(patch),{code});
      assert.equal(f.reads.filter(r=>r.statement.includes('catalog.connection_queries')).length,0);
    });
});

test('receipt must belong to the same workspace, connection version, kind and executed SQL',async t=>{
  for(const [name,patch,code] of [
    ['workspace',{workspace_id:'p_foreign'},'QUERY_NOT_FOUND'],
    ['connection',{connection_id:'con_foreign'},'SEMANTIC_EVIDENCE_SCOPE'],
    ['revision',{connection_revision:8},'SEMANTIC_EVIDENCE_SCOPE'],
    ['kind',{kind:'preview'},'SEMANTIC_EVIDENCE_SCOPE'],
    ['SQL',{input:{sql:'select * from other_database.private'}},'SEMANTIC_EVIDENCE_SCOPE'],
    ['failed',{status:'failed'},'SEMANTIC_EVIDENCE_NOT_READY'],
    ['running',{status:'running'},'SEMANTIC_EVIDENCE_NOT_READY'],
    ['missing cache',{result:null},'SEMANTIC_EVIDENCE_NOT_READY']])await t.test(name,async()=>{
      const f=fixture();Object.assign(f.job,patch);await assert.rejects(f.read(),{code});
    });
  const f=fixture();f.job.input.sql=` ${sql}\n`;assert.equal((await f.read()).returnedRowCount,49);
});

test('connection retargeting and database drift reject historical cache before reading rows',async t=>{
  for(const [name,mutate] of [['connection revision',f=>f.connection.revision++],['database',f=>f.catalog.database='private'],['project binding',f=>f.connection.id='con_other']])
    await t.test(name,async()=>{
      const f=fixture();mutate(f);await assert.rejects(f.read(),{code:'SEMANTIC_EVIDENCE_SCOPE'});
      assert.equal(f.reads.filter(r=>r.statement.includes('catalog.connection_queries')).length,0);
    });
});

test('invalid paging bounds reject and the maximum 1000-row page is supported',async t=>{
  for(const patch of [{offset:-1},{offset:1.5},{offset:'1'},{offset:null},{offset:Number.MAX_SAFE_INTEGER+1},{limit:0},{limit:1001},{limit:1.5},{limit:null},{limit:'100'}])
    await t.test(JSON.stringify(patch),async()=>{const f=fixture();await assert.rejects(f.read(patch),{code:'SEMANTIC_EVIDENCE_PAGE_RANGE'});assert.equal(f.bindings.length,0);});
  const f=fixture(1001);assert.equal((await f.read({limit:1000})).nextOffset,1000);
  assert.equal((await f.read({offset:1000,limit:1000})).returnedRowCount,1);
  await assert.rejects(f.read({offset:1002}),{code:'SEMANTIC_EVIDENCE_PAGE_RANGE'});
});

test('finishing a truncated cached result never claims the entire SQL result or source table is complete',async()=>{
  const f=fixture();f.job.result.truncated=true;f.run.evidence[0].truncated=true;
  const preview=publicRun(f.run).evidence[0].preview;assert.equal(preview.truncated,true);assert.equal(preview.fullQueryResultAvailable,false);
  const page=await f.read({limit:100});assert.equal(page.hasMore,false);assert.equal(page.complete,false);assert.equal(page.fullQueryResultAvailable,false);assert.equal(page.queryResultTruncated,true);
});

test('fixed dataset evidence explicitly exposes only its saved preview and never reruns the source',async()=>{
  const f=fixture();f.run.connectionId=null;f.run.kind='model_create';f.run.source={provider:'dataset',datasetId:'ds_orders',datasetVersion:3};f.run.evidence[0].queryJobId=null;
  const preview=publicRun(f.run).evidence[0].preview;assert.equal(preview.cacheAvailable,false);assert.equal(preview.truncated,true);assert.equal(preview.fullQueryResultAvailable,false);
  const page=await f.read();assert.equal(page.storage,'saved-preview');assert.equal(page.returnedRowCount,5);assert.equal(page.queryResultRowCount,49);assert.equal(page.availableRowCount,5);
  assert.equal(page.hasMore,false);assert.equal(page.fullQueryResultAvailable,false);assert.equal(page.complete,false);assert.equal(page.source.datasetVersion,3);
  await assert.rejects(f.read({offset:6}),{code:'SEMANTIC_EVIDENCE_PAGE_RANGE'});
  assert.equal(f.reads.filter(r=>r.statement.includes('catalog.connection_queries')).length,0);assert.equal(f.bindings.length,0);
  f.run.evidence[0].rowCount=5;assert.equal((await f.read()).fullQueryResultAvailable,true);
});

test('inconsistent cache receipts or failed evidence are not exposed as completed rows',async()=>{
  const f=fixture();f.job.result.rowCount=50;await assert.rejects(f.read(),{code:'SEMANTIC_EVIDENCE_UNAVAILABLE'});
  f.job.result.rowCount=49;delete f.job.result.truncated;await assert.rejects(f.read(),{code:'SEMANTIC_EVIDENCE_UNAVAILABLE'});
  f.run.evidence[0].status='failed';await assert.rejects(f.read(),{code:'SEMANTIC_EVIDENCE_NOT_READY'});
});

function toolFixture(role){
  const f=fixture(),scope={workspaceId,semanticProjectId,sessionId:'root',ownerSessionId:'root'},header={id:'root',cwd:'D:/work'},calls=[];
  const adapter={semanticWorkflow:async input=>{calls.push(input);return f.workflow.execute(input);},semanticAgentWorkflow:async()=>{throw new Error('Evidence reading must not acquire write authority');}};
  const options={adapter,scopeForHeader:async value=>{assert.equal(value,header);return scope;},contexts:createEditorContexts(),roleForExecution:()=>role};
  const tools=createSemanticTools({...options,defineTool:spec=>spec});
  const call=(name,args)=>tools.find(t=>t.name===name).execute(args,{agent:{session:{header}},signal:new AbortController().signal});
  return {...f,calls,call,options,tools};
}

test('all four native roles read cached pages through the existing concurrency-safe tool, with no new query authority',async t=>{
  for(const role of semanticRoleIds)await t.test(role,async()=>{
    assert.ok(semanticRoleTools[role].includes('semantic_read_workflow'));
    const f=toolFixture(role),page=await f.call('semantic_read_workflow',{runId,evidenceId:'profile_countries',offset:5,limit:10});
    assert.equal(page.returnedRowCount,10);assert.equal(page.rows[0].billing_country,'country-5');assert.equal(f.calls.length,1);
    assert.deepEqual(f.calls[0],{runId,evidenceId:'profile_countries',offset:5,limit:10,workspaceId,semanticProjectId,action:'read_evidence'});
    assert.equal(f.tools.find(t=>t.name==='semantic_read_workflow').isConcurrencySafe({evidenceId:'profile_countries'}),true);
    if(role==='semantic-coordinator')await assert.rejects(f.call('semantic_query_source',{runId,sql}),{code:'SEMANTIC_ROLE_FORBIDDEN'});
  });
});

test('native evidence tool schema compiles and rejects missing identity or scope overrides before dispatch',async()=>{
  const f=toolFixture('semantic-coordinator');assert.equal(createSemanticTools({...f.options,defineTool}).length,11);
  for(const args of [{runId,offset:0},{runId,limit:100},{evidenceId:'profile_countries'}])await assert.rejects(f.call('semantic_read_workflow',args));
  await assert.rejects(f.call('semantic_read_workflow',{runId,evidenceId:'profile_countries',workspaceId:'p_foreign'}),{code:'SEMANTIC_SCOPE_MISMATCH'});
  assert.equal(f.calls.length,0);
});
