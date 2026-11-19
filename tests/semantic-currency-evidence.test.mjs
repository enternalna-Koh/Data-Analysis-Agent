// Contract regressions for carrying an explicitly unknown currency through the
// existing workflow. These do not pretend to judge an LLM's business reasoning.
import test from 'node:test';
import assert from 'node:assert/strict';
import {validateCandidate,compileCandidate,digest} from '../data-platform/semantic/definition.mjs';
import {validateAnalysisReport,validateReview,validationDigest,requireApprovedReview} from '../data-platform/semantic/governance.mjs';
import {workflowYaml,readCandidateYaml} from '../data-platform/semantic/yaml.mjs';
import {semanticToolDisplay} from '../semantic-modeling/dsh-adapter/render.mjs';

const catalog={database:'Chinook',schemas:[{name:'public',tables:[{name:'sales',columns:[{name:'id',type:'integer'},{name:'amount',type:'numeric'}]}]}]};
const input={name:'销售金额',description:'按原值统计，币种未确认。',base:{schema:'public',table:'sales',alias:'s'},grain:['id'],dimensions:[],measures:[{name:'销售金额',aggregate:'sum',expression:{table:'s',column:'amount'},description:'金额原值，币种未知'}],questions:[],businessDefinitions:'来源未提供币种证据，不作货币换算。'};
const actor=role=>({role:'semantic-'+role,sessionId:role+'-session',ownerSessionId:'owner'});
function run(){
  const value={id:'sem_currency',kind:'remote',status:'validated',revision:3,originalRequest:'比较销售金额',source:{database:'Chinook'},evidence:[{id:'source-profile',rows:[{amount:0.99},{amount:1.99}]}],candidate:validateCandidate(input,catalog),candidateActor:actor('modeler'),publishTarget:{modelId:null,expectedVersion:null}};
  const report=validateAnalysisReport({request:value.originalRequest,summary:'按原值计算，币种未知。',grain:'销售记录 id',metrics:['SUM(amount)'],assumptions:['没有来源元数据、币种字段或用户明确依据；币种保持未知。'],questions:[],evidenceIds:['source-profile']},value);
  value.analysisReport={report,analysisHash:digest(report)};value.candidateHash=digest(value.candidate);
  value.validation={passed:true,candidateHash:value.candidateHash};value.validationDigest=validationDigest(value);
  return value;
}
const approve=value=>validateReview({candidateHash:value.candidateHash,analysisHash:value.analysisReport.analysisHash,validationDigest:value.validationDigest,decision:'passed',summary:'未知币种已如实说明，按金额原值使用。',findings:[]},value,actor('reviewer'));

test('unknown currency remains explicit without a synthetic blocking question across report, YAML, review and main-agent receipt',()=>{
  const value=run();assert.equal(value.candidate.measures[0].unit,'未指定');assert.deepEqual(value.analysisReport.report.questions,[]);
  const yaml=workflowYaml(value);assert.deepEqual(readCandidateYaml(yaml),value.candidate);
  value.review=approve(value);assert.doesNotThrow(()=>requireApprovedReview(value));
  const receipt=semanticToolDisplay('semantic_read_workflow',{runId:value.id},{...value,yaml});
  assert.deepEqual(receipt.candidate,value.candidate);assert.deepEqual(receipt.analysisReport,value.analysisReport);assert.deepEqual(receipt.review,value.review);
  assert.equal(receipt.candidate.measures[0].unit,'未指定');assert.ok(!JSON.stringify(receipt).includes('USD'));
});

test('correcting a previously assumed unit retains source and formulas but invalidates the old review binding',()=>{
  const value=run(),source=structuredClone(value.source),evidence=structuredClone(value.evidence),formula=structuredClone(value.candidate.measures[0].expression);
  // Model the historically accepted, mistaken receipt found in live testing;
  // the fixture is not an endorsement of the old currency assertion.
  value.candidate.measures[0].unit='USD';value.candidateHash=digest(value.candidate);value.validation={passed:true,candidateHash:value.candidateHash};value.validationDigest=validationDigest(value);value.review=approve(value);
  const originalSql=compileCandidate(value.candidate,catalog);
  value.candidate.measures[0].unit='币种未知';value.candidateHash=digest(value.candidate);
  assert.throws(()=>requireApprovedReview(value),{code:'SEMANTIC_REVIEW_STALE'});
  assert.deepEqual(value.source,source);assert.deepEqual(value.evidence,evidence);assert.deepEqual(value.candidate.measures[0].expression,formula);
  const revisedSql=compileCandidate(value.candidate,catalog);for(const key of ['groupedSql','referenceSql','joinedSql','checks'])assert.deepEqual(revisedSql[key],originalSql[key]);
  const finding=validateReview({candidateHash:value.candidateHash,analysisHash:value.analysisReport.analysisHash,validationDigest:value.validationDigest,decision:'changes_requested',summary:'仅修订金额单位说明并按既有规则重新核验。',findings:[{severity:'blocking',message:'artifact=candidate.measures[0].unit; owner=semantic-modeler。原 USD 无来源依据，保留币种未知，不改公式和来源。',evidenceIds:['source-profile']}]},value,actor('reviewer'));
  assert.equal(finding.decision,'changes_requested');assert.equal(finding.findings.length,1);
});
