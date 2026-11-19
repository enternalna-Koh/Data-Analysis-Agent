import test from 'node:test';
import assert from 'node:assert/strict';
import {digest} from '../semantic/definition.mjs';
import {validationDigest,validateReview} from '../semantic/governance.mjs';
import {publicationBinding,requireUserPublication,requirePublicationReady} from '../semantic/publication.mjs';
import {publicationAuthorityHeader,readPublicationAuthority,authorityHeader} from '../semantic/authority.mjs';
import {SemanticWorkflow} from '../semantic/service.mjs';
import {createPublicationHttp} from '../../semantic-modeling/dsh-adapter/publication.mjs';
import {createEditorContexts} from '../../semantic-modeling/dsh-adapter/context.mjs';
import {workflowYaml,readCandidateYaml} from '../semantic/yaml.mjs';
const actor=role=>({role:`semantic-${role}`,sessionId:role,ownerSessionId:'owner'});
function ready(){
  const candidate={name:'确认测试',questions:[]};
  const run={id:'sem_'+'a'.repeat(32),workspaceId:'p_test',semanticProjectId:'smp_'+'b'.repeat(32),ownerSessionId:'owner',revision:4,status:'validated',kind:'remote',candidate,candidateHash:digest(candidate),candidateActor:actor('modeler'),publishTarget:{modelId:null,expectedVersion:null},analysisReport:{report:{questions:[]},analysisHash:'analysis'},evidence:[],validation:{passed:true,candidateHash:digest(candidate)}};
  run.validationDigest=validationDigest(run);run.review=validateReview({candidateHash:run.candidateHash,validationDigest:run.validationDigest,analysisHash:'analysis',decision:'passed',summary:'独立审核通过',findings:[]},run,actor('reviewer'));return run;
}
test('a reviewed Agent run still cannot publish without separately authenticated human confirmation',async()=>{
  const run=ready();requirePublicationReady(run);
  assert.throws(()=>requireUserPublication(run,{confirmation:publicationBinding(run)},null),{code:'SEMANTIC_USER_CONFIRMATION_REQUIRED'});
  const service=new SemanticWorkflow({models:{projects:{get:async()=>({})}},adapter:{},store:{}});
  for(const options of [{actor:actor('modeler')},{}])await assert.rejects(service.execute({workspaceId:'p_test',semanticProjectId:run.semanticProjectId,action:'publish',confirmation:publicationBinding(run),confirmed:true},options),{code:'SEMANTIC_USER_CONFIRMATION_REQUIRED'});
});
test('confirmation binds revision, candidate, target and review, and cannot cross owners',()=>{
  const run=ready(),input={confirmation:publicationBinding(run)},confirmation={source:'workbench',ownerSessionId:'owner'};
  requireUserPublication(run,input,confirmation);
  for(const change of [r=>r.revision++,r=>r.candidateHash='changed',r=>r.review.reviewedAt='later',r=>r.publishTarget.modelId='other']){const changed=structuredClone(run);change(changed);assert.throws(()=>requireUserPublication(changed,input,confirmation),{code:'SEMANTIC_CONFIRMATION_STALE'});}
  assert.throws(()=>requireUserPublication(run,input,{...confirmation,ownerSessionId:'other'}),{code:'SEMANTIC_USER_CONFIRMATION_REQUIRED'});
});
test('publication signature is distinct from Agent authority and binds exact request contents',async()=>{
  const secrets={internalToken:async()=> 'isolated-test-key'},input={workspaceId:'p_test',action:'publish',confirmation:'binding'};
  const headers=await publicationAuthorityHeader(input,'owner',secrets);
  assert.deepEqual(await readPublicationAuthority({headers},input,secrets),{source:'workbench',ownerSessionId:'owner'});
  await assert.rejects(readPublicationAuthority({headers},{...input,confirmation:'changed'},secrets),{code:'SEMANTIC_CONFIRMATION_STALE'});
  await assert.rejects(readPublicationAuthority({headers:await authorityHeader(input,actor('modeler'),secrets)},input,secrets),{code:'SEMANTIC_USER_CONFIRMATION_REQUIRED'});
});
test('workbench preparation does not mutate; confirmation protects live editor and scoped target',async()=>{
  const run=ready(),scope={workspaceId:run.workspaceId,semanticProjectId:run.semanticProjectId,sessionId:'owner',ownerSessionId:'owner'},contexts=createEditorContexts();let writes=0;
  contexts.set(scope,{dirty:false,text:'original'});
  const adapter={semanticWorkflow:async()=>run,semanticUserPublish:async()=>{writes++;return {...run,status:'published'};}};
  const handler=createPublicationHttp({reject:()=>null,scopeForHeader:async()=>scope,readSessionHeader:async()=>({id:'owner'}),contexts,adapter});
  const call=async body=>{const res={writeHead(status){this.status=status;},end(value){this.body=JSON.parse(value);}};await handler({method:'POST',async *[Symbol.asyncIterator](){yield JSON.stringify({...scope,runId:run.id,...body});}},res);return res;};
  const prepared=await call({action:'prepare'});assert.equal(prepared.status,200);assert.equal(writes,0);
  const args={action:'confirm',confirmed:true,expectedRevision:run.revision,confirmation:prepared.body.value.confirmation,contextToken:prepared.body.value.contextToken,operationId:'confirm-1'};
  assert.equal((await call({...args,confirmed:false})).status,409);assert.equal(writes,0);
  contexts.set(scope,{dirty:true,text:'changed'});assert.equal((await call(args)).body.error.code,'SEMANTIC_CONTEXT_CONFLICT');assert.equal(writes,0);
  assert.equal((await call({...args,contextToken:contexts.read(scope).contextToken})).status,200);assert.equal(writes,1,'unrelated draft is preserved while a new model can be confirmed');
});
test('remote YAML preserves logical relations and rejects malformed or ambiguous documents',()=>{
  const run=ready();const yaml=workflowYaml(run);assert.deepEqual(readCandidateYaml(yaml),run.candidate);
  for(const yaml of ['type: semantic_candidate\nname: [','type: semantic_candidate\nname: a\nname: b','type: model\nname: a','type: semantic_candidate\nname: &a foo\ndescription: *a'])assert.throws(()=>readCandidateYaml(yaml));
});

test('even creation publication cannot ignore unsaved edits of the same candidate',()=>{
  const run=ready(),scope={workspaceId:run.workspaceId,semanticProjectId:run.semanticProjectId,sessionId:'owner'},contexts=createEditorContexts();
  const editor=contexts.set(scope,{workflowRunId:run.id,workflowRevision:run.revision,text:'edited candidate',dirty:true});
  assert.equal(contexts.read(scope).workflowRunId,run.id);
  assert.throws(()=>contexts.guard(scope,{createNew:true,publicationRunId:run.id,contextToken:editor.contextToken}),{code:'SEMANTIC_DIRTY_DRAFT'});
  contexts.guard(scope,{createNew:true,publicationRunId:'different',contextToken:editor.contextToken});
});
