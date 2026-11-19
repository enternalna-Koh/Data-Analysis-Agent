import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../semantic/definition.mjs';
import { authorizeAction,attachActor,validateAnalysisReport,validateReview,requireApprovedReview,validationDigest } from '../semantic/governance.mjs';
import { authorityHeader,readAuthority } from '../semantic/authority.mjs';
import { semanticRoute } from '../semantic/http.mjs';
import { SemanticWorkflow } from '../semantic/service.mjs';
import { publicRun } from '../semantic/repository.mjs';

const actor=role=>({role:`semantic-${role}`,sessionId:`${role}-session`,ownerSessionId:'main-session'});
const report={request:'订单建模',summary:'订单粒度的完整金额与记录数',grain:'订单ID',metrics:['订单金额','订单数'],assumptions:['金额为订单标价'],questions:[],evidenceIds:['cq_analysis']};
function fixture(){
  const candidate={name:'订单',questions:[]};
  const run={id:'run',ownerSessionId:'main-session',candidate,candidateHash:digest(candidate),candidateActor:actor('modeler'),publishTarget:{modelId:null,expectedVersion:null},analysisEvidence:[{id:'analysis',queryJobId:'cq_analysis',sql:'SELECT 1',status:'observed'}],evidence:[{id:'grain',queryJobId:'cq_grain',status:'passed'}],analysisReport:{report,analysisHash:digest(report),actor:actor('analyst')},validation:{passed:true,candidateHash:digest(candidate),validatedAt:'2026-10-11T00:00:00Z'}};
  run.validationDigest=validationDigest(run);return run;
}
const reviewInput=run=>({candidateHash:run.candidateHash,validationDigest:run.validationDigest,analysisHash:run.analysisReport.analysisHash,decision:'passed',summary:'独立核对证据后通过。',findings:[{severity:'info',message:'已检查分析来源与粒度。',evidenceIds:['cq_analysis','cq_grain']}]});
test('role permissions and owner boundaries cannot be bypassed by another worker',()=>{
  assert.equal(authorizeAction('review',actor('reviewer')).role,'semantic-reviewer');
  for(const [action,role] of [['start','modeler'],['validate','reviewer'],['review','modeler'],['publish','coordinator'],['propose','analyst'],['analysis_report','modeler'],['stage_model','reviewer']])assert.throws(()=>authorizeAction(action,actor(role)),{code:'SEMANTIC_ROLE_FORBIDDEN'});
  assert.throws(()=>authorizeAction('publish',undefined),{code:'SEMANTIC_TRUSTED_ACTOR_REQUIRED'});
  assert.throws(()=>attachActor(fixture(),{...actor('reviewer'),ownerSessionId:'different-main'}),{code:'SEMANTIC_OWNER_MISMATCH'});
});
test('analysis binds the original request and can cite preserved exploration evidence',()=>{
  const run=fixture();run.originalRequest=report.request;
  assert.deepEqual(validateAnalysisReport(report,run),report);
  assert.throws(()=>validateAnalysisReport({...report,request:'改写需求'},run),{code:'SEMANTIC_REQUEST_MISMATCH'});
  assert.throws(()=>validateAnalysisReport({...report,evidenceIds:['invented']},run),{code:'SEMANTIC_EVIDENCE_NOT_FOUND'});
});
test('review requires independent actor, all three current digests and real passed validation',()=>{
  const run=fixture();run.review=validateReview(reviewInput(run),run,actor('reviewer'));requireApprovedReview(run);
  assert.throws(()=>validateReview(reviewInput(run),run,{...actor('reviewer'),sessionId:run.candidateActor.sessionId}),{code:'SEMANTIC_REVIEW_NOT_INDEPENDENT'});
  for(const key of ['candidateHash','validationDigest','analysisHash'])assert.throws(()=>validateReview({...reviewInput(run),[key]:'stale'},run,actor('reviewer')),{code:'SEMANTIC_REVIEW_STALE'});
  const bad={...run,validation:{...run.validation,passed:false}};bad.validationDigest=validationDigest(bad);
  assert.throws(()=>validateReview(reviewInput(bad),bad,actor('reviewer')),{code:'SEMANTIC_NOT_VALIDATED'});
});
test('blocked approval directs each unresolved issue to the responsible agent without allowing approval',()=>{
  const run=fixture();
  assert.throws(()=>validateReview({...reviewInput(run),findings:[{severity:'blocking',message:'口径不完整',evidenceIds:[]}]},run,actor('reviewer')),{code:'SEMANTIC_REVIEW_BLOCKED',message:/findings.*blocking.*解决阻塞问题后重新审核/});
  const undecided=fixture();undecided.analysisReport.report={...report,questions:['币种未确认']};undecided.analysisReport.analysisHash=digest(undecided.analysisReport.report);
  assert.throws(()=>validateReview(reviewInput(undecided),undecided,actor('reviewer')),{code:'SEMANTIC_REVIEW_BLOCKED',message:/分析报告的 questions.*分析 Agent 修订分析报告/});
  const candidateQuestions=fixture();candidateQuestions.candidate={...candidateQuestions.candidate,questions:['退款是否扣除']};candidateQuestions.candidateHash=digest(candidateQuestions.candidate);candidateQuestions.validation.candidateHash=candidateQuestions.candidateHash;candidateQuestions.validationDigest=validationDigest(candidateQuestions);
  assert.throws(()=>validateReview(reviewInput(candidateQuestions),candidateQuestions,actor('reviewer')),{code:'SEMANTIC_REVIEW_BLOCKED',message:/候选定义的 questions.*建模 Agent 修订候选定义、重新验证/});
  for(const pending of [undecided,candidateQuestions])assert.equal(validateReview({...reviewInput(pending),decision:'changes_requested'},pending,actor('reviewer')).decision,'changes_requested','unresolved questions remain reportable as requested changes');
  assert.equal(validateReview({...reviewInput(run),decision:'changes_requested',findings:[{severity:'blocking',message:'口径不完整',evidenceIds:[]}]},run,actor('reviewer')).decision,'changes_requested');
});
test('revalidation, analysis edits and publication target changes invalidate existing approval',()=>{
  for(const mutate of [run=>{run.validation.validatedAt='later';run.validationDigest=validationDigest(run);},run=>{run.analysisReport.analysisHash='changed';},run=>{run.publishTarget={modelId:'different-model',expectedVersion:1};}]){
    const run=fixture();run.review=validateReview(reviewInput(run),run,actor('reviewer'));mutate(run);assert.throws(()=>requireApprovedReview(run),{code:'SEMANTIC_REVIEW_STALE'});
  }
  const run=fixture(),before=run.validationDigest;run.evidence.push({id:'review-query',status:'observed'});assert.equal(validationDigest(run),before,'independent exploration does not alter the validation binding');
  assert.throws(()=>requireApprovedReview({candidate:{},validation:{passed:true}}),{code:'SEMANTIC_REVIEW_REQUIRED'});
  assert.equal(publicRun({status:'validated'}).reviewRequired,true);assert.equal(publicRun({status:'published'}).legacy,true);assert.equal(publicRun({status:'published'}).reviewRequired,false);
});
test('trusted actor signature binds request contents and cannot be injected through public JSON',async()=>{
  const secrets={internalToken:async()=> 'test-secret'},input={workspaceId:'p_test',semanticProjectId:'smp_test',action:'review',runId:'run'};
  const headers=await authorityHeader(input,actor('reviewer'),secrets);
  assert.deepEqual(await readAuthority({headers},input,secrets),actor('reviewer'));
  await assert.rejects(readAuthority({headers},{...input,workspaceId:'p_other'},secrets),{code:'SEMANTIC_TRUSTED_ACTOR_REQUIRED'});
  await assert.rejects(readAuthority({headers:{}},input,secrets),{code:'SEMANTIC_TRUSTED_ACTOR_REQUIRED'});
  const workflow=new SemanticWorkflow({models:{projects:{get:async()=>({})}},store:{},adapter:{}});
  await assert.rejects(workflow.execute({...input,actor:actor('reviewer')}),{code:'SEMANTIC_TRUSTED_ACTOR_REQUIRED'});
  await assert.rejects(workflow.execute(input),{code:'SEMANTIC_TRUSTED_ACTOR_REQUIRED'});
});
test('internal route verifies signed actor independently of browser-facing service token',async()=>{
  const input={workspaceId:'p_test',semanticProjectId:'smp_test',action:'review'},secrets={authorize:async()=>{},internalToken:async()=> 'test-secret'};
  const headers=await authorityHeader(input,actor('reviewer'),secrets);
  const req={method:'POST',headers,async *[Symbol.asyncIterator](){yield JSON.stringify(input);}};
  let authority;
  const workflow={connections:{secrets},execute:async(value,options)=>{assert.deepEqual(value,input);authority=options.actor;return {ok:true};}};
  await semanticRoute(req,['workspaces','p_test','semantic-agent-workflow'],null,workflow);assert.deepEqual(authority,actor('reviewer'));
  await semanticRoute(req,['workspaces','p_test','semantic-workflow'],null,workflow);assert.equal(authority,undefined,'generic route never forwards even a supplied actor header');
});
