import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {SemanticWorkflow} from '../data-platform/semantic/service.mjs';
import {SemanticDataAdapter} from '../data-platform/semantic/adapter.mjs';
import {ModelRepository} from '../data-platform/models/repository.mjs';
import {validateModel} from '../data-platform/models/definition.mjs';
import {compileCandidate,digest,check} from '../data-platform/semantic/definition.mjs';
import {validationDigest,requireApprovedReview} from '../data-platform/semantic/governance.mjs';
import {publicationBinding} from '../data-platform/semantic/publication.mjs';
import {snapshotPublicationDefinition} from '../data-platform/semantic/snapshot-publication.mjs';
import {semanticToolDisplay} from '../semantic-modeling/dsh-adapter/render.mjs';

const actor=role=>({role:`semantic-${role}`,sessionId:`${role}-session`,ownerSessionId:'owner'});
function fixture({truncated=false,corrupt=false,fail=false}={}){
  // Execute the actual compiler/publication/query SQL against an isolated SQL
  // engine. No live connection, model, worker or business data is touched.
  const db=new DatabaseSync(':memory:');db.exec("create table facts(id integer,region text,amount integer);insert into facts values(1,'A',10),(2,'A',20),(3,'B',7)");
  const catalog={provider:'postgresql',database:'test',refreshedAt:'fixed',schemas:[{name:'main',tables:[{name:'facts',columns:[{name:'id',type:'number'},{name:'region',type:'text'},{name:'amount',type:'number'}]}]}]};
  const candidate=compileCandidate({name:'Amounts and fact count',description:'Count facts, then sum complete snapshot counts.',base:{schema:'main',table:'facts',alias:'f'},grain:['id'],joins:[],dimensions:[{name:'Region',field:{table:'f',column:'region'}}],measures:[{name:'Amount',aggregate:'sum',expression:{table:'f',column:'amount'},description:'Sum original amounts'},{name:'Facts',aggregate:'count',description:'Count original fact rows'}],questions:[]},catalog).candidate;
  let run={id:'sem_'+'a'.repeat(32),workspaceId:'p_test',semanticProjectId:'smp_test',ownerSessionId:'owner',kind:'remote',revision:1,status:'proposed',workflowVersion:2,reviewRequired:true,
    connectionId:'conn',catalog,source:{provider:'postgresql',database:'test',connectionRevision:1,catalogCapturedAt:'fixed'},candidate,candidateActor:actor('modeler'),candidateHash:digest(candidate),
    sql:compileCandidate(candidate,catalog),publishTarget:{modelId:null,expectedVersion:null},evidence:[],analysisEvidence:[],analysisReport:{analysisHash:'report',report:{request:'Average amount per fact',questions:[]}},validation:null,validationDigest:null,review:null};
  const jobs=new Map(),schemas=new Map();let queries=0,ingests=0,published;
  const pool={connect:async()=>({query:async(sql,params=[])=>/^(begin|commit|rollback|set )/i.test(sql)?{rows:[]}:{rows:db.prepare(sql.replace(/\$\d+/g,'?')).all(...params)},release(){}})};
  const data={pool,schema:async id=>structuredClone(schemas.get(id)),ingestDataset:async input=>{
    ingests++;const id='ds_snapshot';db.exec(`create table snapshot(${input.columns.map(c=>`"${c.name}" ${c.type==='number'?'numeric':'text'}`).join(',')})`);
    const statement=db.prepare(`insert into snapshot values(${input.columns.map(()=>'?').join(',')})`);for(const row of input.rows)statement.run(...input.columns.map(c=>row[c.name]));
    schemas.set(id,{id,workspaceId:input.workspaceId,version:1,physicalSchema:'main',physicalTable:'snapshot',columns:input.columns,source:input.source});return {datasetId:id,datasetVersion:1};
  }};
  const projects={get:async()=>({source:{kind:'connection',connectionId:'conn'}}),requireBound:async()=>{},assertConnection:async(_w,_p,id)=>assert.equal(id,'conn'),assertDataset:async()=>{}};
  const models={projects,save:async input=>{published={id:'mdl_'+'b'.repeat(32),version:1,workspaceId:input.workspaceId,semanticProjectId:input.semanticProjectId,...validateModel(input,schemas.get(input.datasetId))};return published;},get:async()=>published};
  const connections={list:async()=>[{id:'conn',name:'test',provider:'postgresql',revision:1}],schema:async()=>catalog,
    startQuery:async(_w,_id,input)=>{
      queries++;if(fail&&input.sql===run.sql.groupedSql)throw Object.assign(new Error('fixture query failed'),{code:'QUERY_EXECUTION_FAILED',status:400});
      const rows=db.prepare(input.sql).all().map(row=>({...row})),grouped=input.sql===run.sql.groupedSql;
      if(grouped&&corrupt)rows[0].Facts++;
      const id=`job_${queries}`,job={id,status:'succeeded',result:{rows,columns:Object.keys(rows[0]).map(name=>({name,type:typeof rows[0][name]==='number'?'number':'text'})),rowCount:rows.length,offset:0,truncated:grouped&&truncated,executedAt:'2026-10-22T01:00:00Z'}};
      jobs.set(id,job);return {id,status:'running'};
    },queryJob:async(_w,id)=>jobs.get(id)};
  const store={get:async()=>structuredClone(run),mutate:async(input,change)=>{check(input.expectedRevision===run.revision,'stale revision','SEMANTIC_VERSION_CONFLICT',409);run={...await change(structuredClone(run)),revision:run.revision+1};return {run:structuredClone(run),replayed:false};},checkpoint:async(_id,change)=>{run={...await change(structuredClone(run)),revision:run.revision+1};return structuredClone(run);}};
  const adapter=new SemanticDataAdapter({data,models,connections}),workflow=new SemanticWorkflow({data,models,connections,store,adapter});
  const invoke=(action,input={},role='modeler',options={})=>workflow.execute({workspaceId:run.workspaceId,semanticProjectId:run.semanticProjectId,runId:run.id,action,expectedRevision:run.revision,operationId:`${action}-${run.revision}`,...input},{actor:actor(role),...options});
  return {db,data,models,adapter,workflow,invoke,get run(){return run;},queries:()=>queries,ingests:()=>ingests,published:()=>published,
    validate:async()=>{await invoke('validate');await workflow.running.get(run.id);return run;},
    review:()=>invoke('review',{candidateHash:run.candidateHash,validationDigest:run.validationDigest,analysisHash:run.analysisReport.analysisHash,decision:'passed',summary:'Independently checked fact grain and the actual snapshot consumption definition.',findings:[]},'reviewer'),
    publish:()=>invoke('publish',{confirmation:publicationBinding(run)},'modeler',{userConfirmation:{source:'workbench',ownerSessionId:'owner'}})};
}

test('fact COUNT validates once, publishes SUM(count field), and real published SQL still returns three facts from two groups',async()=>{
  const f=fixture();try{
    await f.validate();assert.equal(f.run.validation.passed,true);assert.equal(f.queries(),4,'no extra query for the publication receipt');
    const receipt=f.run.validation.snapshotConsumption;
    assert.equal(receipt.complete,true);assert.equal(receipt.reconciled,true);assert.equal(receipt.candidateHash,f.run.candidateHash);
    assert.deepEqual(receipt.measures.find(m=>m.name==='Facts'),{name:'Facts',sourceAggregation:'count',snapshotAggregation:'sum',field:'Facts',sourceTotal:'3',joinedTotal:'3',snapshotTotal:'3',totalsMatch:true});
    assert.equal(f.run.validation.sourceRowCount,3);assert.equal(f.run.validation.snapshotRowCount,2);assert.equal(receipt.evidence.snapshot.queryJobId,f.run.snapshotQueryJobId);
    assert.deepEqual(semanticToolDisplay('semantic_read_workflow',{},f.run).validation.snapshotConsumption,receipt,'actual render keeps the evidence contract');
    await assert.rejects(f.publish(),{code:'SEMANTIC_REVIEW_REQUIRED'});await f.review();await f.publish();assert.equal(f.ingests(),1);
    assert.equal(f.run.candidate.measures[1].aggregate,'count','the fact definition must remain COUNT');
    assert.deepEqual(f.published().measures,receipt.publishedModel.measures);assert.equal(f.published().measures[1].aggregate,'sum');
    const repository=new ModelRepository(f.data);repository.get=async()=>f.published();
    const result=await repository.query({workspaceId:'p_test',modelId:f.published().id,version:1});
    assert.deepEqual(result.rows,[{Region:'A',Amount:30,Facts:2},{Region:'B',Amount:7,Facts:1}]);
    const total=await repository.queryDefinition({...f.published(),dimensions:[]});assert.deepEqual(total.rows,[{Amount:37,Facts:3}]);
    assert.equal(f.queries(),4,'review, publication and model consumption did not repeat remote validation queries');
  }finally{f.db.close();}
});

test('a scalar question needs no invented grouping dimension and still publishes additive fact counts',async()=>{
  const f=fixture();try{
    await f.invoke('propose',{candidate:{...f.run.candidate,dimensions:[]}});await f.validate();
    assert.equal(f.run.validation.passed,true);assert.equal(f.run.validation.snapshotRowCount,1);assert.deepEqual(f.run.validation.snapshotConsumption.publishedModel.dimensions,[]);
    await f.review();await f.publish();const result=await new ModelRepository(f.data).queryDefinition(f.published());assert.deepEqual(result.rows,[{Amount:37,Facts:3}]);assert.equal(f.queries(),4);
  }finally{f.db.close();}
});

test('concise metadata writes upgrade only that candidate and survive validated publication and real model queries',async()=>{
  const f=fixture();try{
    const updated={...f.run.candidate,description:'Regional order activity.',businessDefinitions:'Fact count counts original events; grouped snapshot counts are summed.',dimensions:[{...f.run.candidate.dimensions[0],description:'The region associated with the order.'}],measures:f.run.candidate.measures.map(m=>({...m,description:m.name==='Facts'?'Number of order events.':'Total order amount.',unit:m.name==='Facts'?'events':'unknown'}))};
    await f.invoke('propose',{candidate:updated,documentationVersion:0,legacyDocumentation:true});
    assert.equal(f.run.documentationVersion,1,'only the server sets the new write policy');
    const hash=f.run.candidateHash,revision=f.run.revision;
    await assert.rejects(f.invoke('propose',{candidate:{...updated,description:'x'.repeat(201)},legacyDocumentation:true}),{code:'SEMANTIC_DOCUMENTATION_INVALID'});
    assert.equal(f.run.candidateHash,hash);assert.equal(f.run.revision,revision);assert.equal(f.queries(),0);
    await f.validate();assert.equal(f.run.validation.passed,true);assert.equal(f.queries(),4);
    await f.review();await f.publish();const published=f.published();
    assert.equal(published.description,updated.description);assert.equal(published.businessDefinitions,updated.businessDefinitions);
    assert.equal(published.dimensionDescriptions.Region,updated.dimensions[0].description);
    assert.equal(published.measures[1].description,updated.measures[1].description);assert.equal(published.measures[1].unit,'events');
    assert.equal(f.run.validation.sourceRowCount,3);assert.equal(f.run.validation.snapshotConsumption.measures[1].sourceTotal,'3');
    const result=await new ModelRepository(f.data).queryDefinition(published);
    assert.equal(result.columns.find(c=>c.name==='Facts').description,'Number of order events.');assert.equal(result.columns.find(c=>c.name==='Facts').unit,'events');
    assert.deepEqual(result.rows,[{Region:'A',Amount:30,Facts:2},{Region:'B',Amount:7,Facts:1}]);
    assert.equal(f.queries(),4,'documentation does not add or skip data validation queries');
  }finally{f.db.close();}
});

for(const [name,options] of [['truncated',{truncated:true}],['wrong grouped count',{corrupt:true}],['failed query',{fail:true}]])test(`${name} never gets a reconciled snapshot receipt or a publishable model`,async()=>{
  const f=fixture(options);try{
    await f.validate();assert.equal(f.run.validation.passed,false);assert.notEqual(f.run.validation.snapshotConsumption?.reconciled,true);
    if(options.truncated){assert.equal(f.run.validation.snapshotConsumption.complete,false);assert.ok(f.run.validation.snapshotConsumption.measures.every(m=>m.snapshotTotal===null&&m.totalsMatch===false));}
    await assert.rejects(f.review(),{code:'SEMANTIC_NOT_VALIDATED'});await assert.rejects(f.publish(),{code:'SEMANTIC_NOT_VALIDATED'});assert.equal(f.ingests(),0);
  }finally{f.db.close();}
});

test('candidate edits clear the receipt/review; stale revision, author self-review and changed consumption evidence cannot reuse approval',async()=>{
  const f=fixture();try{
    await f.validate();await assert.rejects(f.invoke('review',{candidateHash:f.run.candidateHash,validationDigest:f.run.validationDigest,analysisHash:'report',decision:'passed',summary:'Not independent',findings:[]},'modeler'),{code:'SEMANTIC_ROLE_FORBIDDEN'});
    await assert.rejects(f.invoke('review',{candidateHash:f.run.candidateHash,validationDigest:f.run.validationDigest,analysisHash:'report',decision:'passed',summary:'Same author session',findings:[]},'reviewer',{actor:{...actor('reviewer'),sessionId:'modeler-session'}}),{code:'SEMANTIC_REVIEW_NOT_INDEPENDENT'});
    await f.review();const oldDigest=f.run.validationDigest;
    f.run.validation.snapshotConsumption.measures[1].snapshotTotal='2';assert.notEqual(validationDigest(f.run),oldDigest);assert.throws(()=>requireApprovedReview(f.run),{code:'SEMANTIC_REVIEW_STALE'});
    const previous=f.run.revision;await f.invoke('propose',{candidate:{...f.run.candidate,name:'Revised meaning'}});
    assert.equal(f.run.validation,null);assert.equal(f.run.validationDigest,null);assert.equal(f.run.review,null);
    await assert.rejects(f.invoke('validate',{expectedRevision:previous}),{code:'SEMANTIC_VERSION_CONFLICT'});await assert.rejects(f.publish(),{code:'SEMANTIC_NOT_VALIDATED'});
  }finally{f.db.close();}
});

test('publication consumes the exact shared definition and rejects divergence before ingesting a snapshot',async()=>{
  const f=fixture();try{
    await f.validate();const definition=snapshotPublicationDefinition(f.run.candidate,{runId:f.run.id,captureTime:f.run.captureTime});
    assert.equal(digest(definition),f.run.validation.snapshotConsumption.publicationDefinitionHash);
    f.run.candidate.description='Changed after validation';await assert.rejects(f.adapter.publish(f.run),{code:'SEMANTIC_VALIDATION_STALE'});assert.equal(f.ingests(),0);
  }finally{f.db.close();}
});
