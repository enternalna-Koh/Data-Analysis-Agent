import test from 'node:test';
import assert from 'node:assert/strict';
import {analysisPublicationAuthorityHeader,readAnalysisPublicationAuthority,publicationAuthorityHeader,readPublicationAuthority,authorityHeader} from '../data-platform/semantic/authority.mjs';
import {publicationBinding,requireUserPublication,requirePublicationReady} from '../data-platform/semantic/publication.mjs';
import {digest,check} from '../data-platform/semantic/definition.mjs';
import {validationDigest,validateReview} from '../data-platform/semantic/governance.mjs';
import {semanticRoute} from '../data-platform/semantic/http.mjs';
import {SemanticWorkflow} from '../data-platform/semantic/service.mjs';
import {candidateSourceMembership} from '../data-platform/semantic/source-membership.mjs';
import {compileCandidate} from '../data-platform/semantic/definition.mjs';

const secrets={internalToken:async()=> 'analysis-publication-test-secret',authorize:async()=>{}};
const requestId='amr_'+'a'.repeat(32),ownerSessionId='analysis-owner';
const actor=role=>({role:`semantic-${role}`,sessionId:`${role}-session`,ownerSessionId});
const selectedSource={kind:'connection',connectionId:'con_sales',database:'sales',connectionRevision:7,schema:'public',table:'orders',physicalTable:'orders_v1'};
function approve(run){
  run.candidateHash=digest(run.candidate);run.validation={passed:true,candidateHash:run.candidateHash};
  run.validationDigest=validationDigest(run);
  run.review=validateReview({candidateHash:run.candidateHash,validationDigest:run.validationDigest,analysisHash:run.analysisReport.analysisHash,decision:'passed',summary:'独立核对事实粒度及金额',findings:[]},run,actor('reviewer'));
  return run;
}
function ready(){
  return approve({id:'sem_'+'b'.repeat(32),workspaceId:'p_test',semanticProjectId:'smp_'+'c'.repeat(32),ownerSessionId,revision:6,status:'validated',kind:'remote',
    connectionId:'con_sales',source:{database:'sales',connectionRevision:7},publishTarget:{modelId:null,expectedVersion:null},baseModelRef:null,
    candidate:{name:'各地区订单金额',base:{schema:'public',table:'orders',alias:'o'},questions:[]},candidateActor:actor('modeler'),snapshot:{rows:[]},
    analysisReport:{analysisHash:'actual-analysis',report:{questions:[]}},evidence:[]});
}
const confirmation=(source=selectedSource)=>({source:'analysis-workflow',ownerSessionId,requestId,selectedSource:source});
const inputFor=run=>({workspaceId:run.workspaceId,semanticProjectId:run.semanticProjectId,action:'publish',runId:run.id,expectedRevision:run.revision,operationId:`analysis-publish:${requestId}`,confirmation:publicationBinding(run)});
function serviceFixture(run=ready()){
  let writes=0,current=run;
  const store={mutate:async(input,change)=>{
    check(input.expectedRevision===current.revision,'version changed','SEMANTIC_VERSION_CONFLICT',409);
    current=await change(structuredClone(current));current.revision++;return {run:current,replayed:false};
  }};
  const adapter={publish:async()=>{writes++;return {id:'mdl_'+'d'.repeat(32),version:1};},publishModelEdit:async()=>{writes++;return {id:'mdl_'+'d'.repeat(32),version:1};}};
  const workflow=new SemanticWorkflow({models:{projects:{get:async()=>({}),requireBound:async()=>({})}},store,adapter,connections:{secrets}});
  return {workflow,writes:()=>writes,state:()=>current};
}

test('analysis authority binds the exact request and uses a different signing domain from UI and Agent authority',async()=>{
  const input=inputFor(ready()),authorization={ownerSessionId,requestId,source:selectedSource};
  const headers=await analysisPublicationAuthorityHeader(input,authorization,secrets);
  assert.deepEqual(await readAnalysisPublicationAuthority({headers},input,secrets),confirmation());
  for(const patch of [{workspaceId:'p_other'},{runId:'sem_'+'e'.repeat(32)},{confirmation:'changed'},{expectedRevision:7}])
    await assert.rejects(readAnalysisPublicationAuthority({headers},{...input,...patch},secrets),{code:'SEMANTIC_ANALYSIS_AUTHORITY_REQUIRED'});
  const analysisValue=headers['x-dsh-analysis-publication'];
  await assert.rejects(readPublicationAuthority({headers:{'x-dsh-semantic-publication':analysisValue}},input,secrets),{code:'SEMANTIC_USER_CONFIRMATION_REQUIRED'});
  const uiHeaders=await publicationAuthorityHeader(input,ownerSessionId,secrets);
  await assert.rejects(readAnalysisPublicationAuthority({headers:{'x-dsh-analysis-publication':uiHeaders['x-dsh-semantic-publication']}},input,secrets),{code:'SEMANTIC_ANALYSIS_AUTHORITY_REQUIRED'});
  const agentHeaders=await authorityHeader(input,actor('modeler'),secrets);
  await assert.rejects(readAnalysisPublicationAuthority({headers:{'x-dsh-analysis-publication':agentHeaders['x-dsh-semantic-authority']}},input,secrets),{code:'SEMANTIC_ANALYSIS_AUTHORITY_REQUIRED'});
  for(const invalid of [{...authorization,requestId:'invented'},{...authorization,ownerSessionId:''},{...authorization,source:null}]){
    const bad=await analysisPublicationAuthorityHeader(input,invalid,secrets);
    await assert.rejects(readAnalysisPublicationAuthority({headers:bad},input,secrets),{code:'SEMANTIC_ANALYSIS_AUTHORITY_REQUIRED'});
  }
});

test('analysis publication is bound to the selected database, connection, table, schema and revision',()=>{
  const run=ready(),input=inputFor(run);requirePublicationReady(run);requireUserPublication(run,input,confirmation());
  for(const patch of [{connectionId:'con_foreign'},{database:'other_db'},{connectionRevision:8},{schema:'private'},{table:'customers',physicalTable:'customers_v1'}])
    assert.throws(()=>requireUserPublication(run,input,confirmation({...selectedSource,...patch})),{code:'SEMANTIC_SOURCE_MISMATCH'});
  assert.throws(()=>requireUserPublication(run,input,{...confirmation(),ownerSessionId:'different-owner'}),{code:'SEMANTIC_NEW_MODEL_ONLY'});
  for(const change of [r=>r.publishTarget.modelId='mdl_existing',r=>r.publishTarget.expectedVersion=1,r=>{delete r.publishTarget;},r=>r.baseModelRef={id:'mdl_existing',version:1},r=>r.kind='model_edit']){
    const altered=ready();change(altered);approve(altered);
    assert.throws(()=>requireUserPublication(altered,inputFor(altered),confirmation()),{code:'SEMANTIC_NEW_MODEL_ONLY'});
  }
});

function relatedCandidate(){
  return {name:'按地区统计订单明细销售额',base:{schema:'public',table:'order_lines',alias:'l'},grain:['id'],
    joins:[{relation:{schema:'public',table:'orders',alias:'o'},left:{table:'l',column:'order_id'},rightColumn:'id',cardinality:'many_to_one'},
      {relation:{schema:'public',table:'customers',alias:'c'},left:{table:'o',column:'customer_id'},rightColumn:'id',cardinality:'many_to_one'}],
    dimensions:[{name:'country',field:{table:'c',column:'country'}}],measures:[{name:'sales',aggregate:'sum',expression:{table:'l',column:'amount'},description:'按明细金额求和'}],questions:[]};
}

test('a compiled, independently reviewed model may use a related fact table while retaining the selected table in its join graph',async()=>{
  const catalog={provider:'postgresql',database:'sales',schemas:[{name:'public',tables:[
    {name:'order_lines',columns:[{name:'id',type:'integer'},{name:'order_id',type:'integer'},{name:'amount',type:'numeric'}]},
    {name:'orders',columns:[{name:'id',type:'integer'},{name:'customer_id',type:'integer'}]},
    {name:'customers',columns:[{name:'id',type:'integer'},{name:'country',type:'text'}]}
  ]}]};
  const run=ready();run.candidate=compileCandidate(relatedCandidate(),catalog).candidate;approve(run);
  assert.equal(candidateSourceMembership(run.candidate,selectedSource).role,'joined');
  const input=inputFor(run),fixture=serviceFixture(run),headers=await analysisPublicationAuthorityHeader(input,{ownerSessionId,requestId,source:selectedSource},secrets);
  const result=await semanticRoute({method:'POST',headers,async *[Symbol.asyncIterator](){yield JSON.stringify(input);}},['workspaces','p_test','semantic-analysis-publication'],null,fixture.workflow);
  assert.equal(result.status,'published');assert.equal(fixture.writes(),1);assert.equal(result.userConfirmation.selectedSource.table,'orders');
  assert.equal(result.candidate.base.table,'order_lines','approval must retain the modeler’s validated fact grain');
});

test('source participation uses canonical names and connected multi-hop joins, never ambiguous physical aliases or disconnected tables',()=>{
  const candidate=relatedCandidate();
  assert.equal(candidateSourceMembership(candidate,{...selectedSource,table:'customers',physicalTable:'customers_v1'}).role,'joined');
  const physical=structuredClone(candidate);physical.joins[0].relation.table='orders_v1';assert.equal(candidateSourceMembership(physical,selectedSource),null);
  assert.equal(candidateSourceMembership(candidate,{...selectedSource,table:'Other',physicalTable:'orders'}),null);
  for(const mutate of [c=>{c.joins=[];},c=>{c.joins[0].left.table='missing';},c=>{c.joins[0].left.table='o';},c=>{c.joins[0].relation.alias='l';},c=>{c.joins[0].rightColumn='';},c=>{c.joins[0].cardinality='many_to_many';},c=>{c.joins[0].relation.schema='foreign';}]){
    const altered=structuredClone(candidate);mutate(altered);assert.equal(candidateSourceMembership(altered,selectedSource),null);
    const run=ready();run.candidate=altered;approve(run);assert.throws(()=>requireUserPublication(run,inputFor(run),confirmation()),{code:'SEMANTIC_SOURCE_MISMATCH'});
  }
  const run=ready();run.candidate=candidate;approve(run);
  for(const patch of [{database:'other'},{connectionId:'other'},{connectionRevision:8}])assert.throws(()=>requireUserPublication(run,inputFor(run),confirmation({...selectedSource,...patch})),{code:'SEMANTIC_SOURCE_MISMATCH'});
  run.review.decision='changes_requested';assert.throws(()=>requirePublicationReady(run),{code:'SEMANTIC_REVIEW_REQUIRED'});
});

test('fixed dataset publication pins the exact source version',()=>{
  const run=ready();run.kind='model_create';run.connectionId=null;run.source={provider:'dataset',datasetId:'ds_orders',datasetVersion:4};approve(run);
  const input=inputFor(run),source={kind:'dataset',datasetId:'ds_orders',datasetVersion:4};
  requireUserPublication(run,input,confirmation(source));
  for(const patch of [{datasetId:'ds_other'},{datasetVersion:5},{kind:'connection'}])
    assert.throws(()=>requireUserPublication(run,input,confirmation({...source,...patch})),{code:'SEMANTIC_SOURCE_MISMATCH'});
});

test('candidate, validation, reviewer and revision changes cannot reuse an old analysis publication binding',async()=>{
  for(const [change,code] of [
    [r=>r.revision++,'SEMANTIC_VERSION_CONFLICT'],
    [r=>r.candidate.name='changed','SEMANTIC_VALIDATION_STALE'],
    [r=>r.validation.passed=false,'SEMANTIC_NOT_VALIDATED'],
    [r=>r.review.decision='changes_requested','SEMANTIC_REVIEW_REQUIRED'],
    [r=>r.review.candidateHash='stale','SEMANTIC_REVIEW_STALE'],
    [r=>r.review.actor.sessionId=r.candidateActor.sessionId,'SEMANTIC_REVIEW_NOT_INDEPENDENT'],
    [r=>r.review.summary='review was edited','SEMANTIC_CONFIRMATION_STALE']
  ]){
    const run=ready(),input=inputFor(run);change(run);const fixture=serviceFixture(run);
    await assert.rejects(fixture.workflow.execute(input,{userConfirmation:confirmation()}),{code});assert.equal(fixture.writes(),0);
  }
});

test('signed analysis route publishes a reviewed new model and never disguises it as a human confirmation',async()=>{
  const run=ready(),input=inputFor(run),fixture=serviceFixture(run);
  const headers=await analysisPublicationAuthorityHeader(input,{ownerSessionId,requestId,source:selectedSource},secrets);
  const request=(value=input,requestHeaders=headers)=>({method:'POST',headers:requestHeaders,async *[Symbol.asyncIterator](){yield JSON.stringify(value);}});
  await assert.rejects(semanticRoute(request(input,{}),['workspaces','p_test','semantic-analysis-publication'],null,fixture.workflow),{code:'SEMANTIC_ANALYSIS_AUTHORITY_REQUIRED'});
  await assert.rejects(semanticRoute(request(),['workspaces','p_other','semantic-analysis-publication'],null,fixture.workflow),{code:'SEMANTIC_ANALYSIS_AUTHORITY_REQUIRED'});
  assert.equal(fixture.writes(),0);
  const result=await semanticRoute(request(),['workspaces','p_test','semantic-analysis-publication'],null,fixture.workflow);
  assert.equal(result.status,'published');assert.equal(result.modelRef.version,1);assert.equal(fixture.writes(),1);
  assert.equal(result.userConfirmation.source,'analysis-workflow');assert.equal(result.userConfirmation.requestId,requestId);
  assert.equal(result.userConfirmation.selectedSource.database,'sales');
});

test('analysis publication route never accepts arbitrary workflow actions or body-supplied authority',async()=>{
  const fixture=serviceFixture(),input={...inputFor(ready()),action:'propose'};
  const headers=await analysisPublicationAuthorityHeader(input,{ownerSessionId,requestId,source:selectedSource},secrets);
  await assert.rejects(semanticRoute({method:'POST',headers,async *[Symbol.asyncIterator](){yield JSON.stringify(input);}},['workspaces','p_test','semantic-analysis-publication'],null,fixture.workflow),{code:'SEMANTIC_ROLE_FORBIDDEN'});
  const forged={...inputFor(ready()),userConfirmation:confirmation(),confirmed:true};
  await assert.rejects(semanticRoute({method:'POST',headers:{},async *[Symbol.asyncIterator](){yield JSON.stringify(forged);}},['workspaces','p_test','semantic-workflow'],null,fixture.workflow),{code:'SEMANTIC_USER_CONFIRMATION_REQUIRED'});
  assert.equal(fixture.writes(),0);
});
