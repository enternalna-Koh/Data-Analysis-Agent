import { check,digest } from './definition.mjs';

export const roles=['semantic-coordinator','semantic-analyst','semantic-modeler','semantic-reviewer'];
const permissions={start:['semantic-analyst'],analysis_report:['semantic-analyst'],propose:['semantic-modeler'],stage_model:['semantic-modeler'],validate:['semantic-modeler'],query:['semantic-analyst','semantic-modeler','semantic-reviewer'],review:['semantic-reviewer'],publish:['semantic-modeler']};
const text=(value,label,max=4000)=>{check(typeof value==='string'&&value.trim()&&value.length<=max,`${label}不能为空或超过 ${max} 字符。`);return value.trim();};
const strings=(value,label,max=30)=>{check(Array.isArray(value??[])&&(value??[]).length<=max,`${label}必须为最多 ${max} 项的数组。`);return (value??[]).map(v=>text(v,label,2000));};
export function validateActor(actor){
  check(actor&&roles.includes(actor.role),'写入必须来自已绑定的 DSH 岗位 Agent。','SEMANTIC_TRUSTED_ACTOR_REQUIRED',403);
  return {role:actor.role,sessionId:text(actor.sessionId,'原生会话 ID',160),ownerSessionId:text(actor.ownerSessionId,'主会话 ID',160)};
}
export function authorizeAction(action,actor){const trusted=validateActor(actor);check(permissions[action]?.includes(trusted.role),'当前 Agent 岗位不能执行此语义操作。','SEMANTIC_ROLE_FORBIDDEN',403);return trusted;}
export function attachActor(run,actor){
  check(!run.ownerSessionId||run.ownerSessionId===actor.ownerSessionId,'任务属于另一主会话，不能跨会话写入分析或审核结论。','SEMANTIC_OWNER_MISMATCH',403);
  const key=actor.role.replace('semantic-','');return {...run,ownerSessionId:run.ownerSessionId??actor.ownerSessionId,actors:{...run.actors,[key]:actor}};
}
export function validateAnalysisReport(value,run){
  check(value&&typeof value==='object'&&!Array.isArray(value),'需要结构化分析报告。');
  check(Object.keys(value).every(k=>['request','summary','grain','metrics','assumptions','questions','evidenceIds'].includes(k)),'分析报告含未知字段。');
  const report={request:text(value.request,'原始需求',6000),summary:text(value.summary,'分析结论'),grain:text(value.grain,'来源粒度',2000),metrics:strings(value.metrics,'指标结论'),assumptions:strings(value.assumptions,'明确假设'),questions:strings(value.questions,'未决问题'),evidenceIds:strings(value.evidenceIds,'证据引用',80)};
  check(!run.originalRequest||run.originalRequest===report.request,'分析报告必须绑定任务原始需求，不能改写需求。','SEMANTIC_REQUEST_MISMATCH',409);
  validateEvidenceReferences(report.evidenceIds,run);return report;
}
function validateEvidenceReferences(ids,run){
  const known=new Set([...(run.evidence??[]),...(run.analysisEvidence??[])].flatMap(e=>[e.id,e.queryJobId].filter(Boolean)));
  check(ids.every(id=>known.has(id)),'报告引用了当前任务没有的证据。','SEMANTIC_EVIDENCE_NOT_FOUND',409);
}
export function validationDigest(run){return run.validation?digest({candidateHash:run.candidateHash,validation:run.validation,snapshotQueryJobId:run.snapshotQueryJobId??null,publishTarget:run.publishTarget??null}):null;}
export function validateReview(input,run,actor){
  check(run.candidate&&run.candidateActor,'请先由建模 Agent 提交候选定义。','SEMANTIC_REVIEW_AUTHOR_REQUIRED',409);
  check(run.candidateActor.sessionId!==actor.sessionId,'审核 Agent 必须与候选作者使用不同原生会话。','SEMANTIC_REVIEW_NOT_INDEPENDENT',403);
  check(run.analysisReport,'请先由分析 Agent 提交分析报告。','SEMANTIC_ANALYSIS_REQUIRED',409);
  check(input.candidateHash===run.candidateHash&&input.validationDigest===run.validationDigest&&input.analysisHash===run.analysisReport.analysisHash,'审核引用的候选、验证或分析报告已变化。','SEMANTIC_REVIEW_STALE',409);
  check(['passed','changes_requested'].includes(input.decision),'审核结论无效。');
  check(Array.isArray(input.findings??[])&&(input.findings??[]).length<=30,'审核问题最多 30 项。');
  const findings=(input.findings??[]).map(f=>{check(f&&['info','warning','blocking'].includes(f.severity),'审核问题严重程度无效。');const evidenceIds=strings(f.evidenceIds,'审核证据',80);validateEvidenceReferences(evidenceIds,run);return {severity:f.severity,message:text(f.message,'审核问题',2000),evidenceIds};});
  if(input.decision==='passed'){
    check(run.validation?.passed&&run.validationDigest===validationDigest(run),'必须完成当前候选的真实验证才能审核通过。','SEMANTIC_NOT_VALIDATED',409);
    check(!run.analysisReport.report.questions.length,'分析报告的 questions 存在未决问题，不能审核通过；请由分析 Agent 修订分析报告后重新审核。','SEMANTIC_REVIEW_BLOCKED',409);
    check(!(run.candidate.questions??[]).length,'候选定义的 questions 存在未决问题，不能审核通过；请由建模 Agent 修订候选定义、重新验证后再审核。','SEMANTIC_REVIEW_BLOCKED',409);
    check(!findings.some(f=>f.severity==='blocking'),'审核 findings 存在 blocking 阻塞项，不能审核通过；请解决阻塞问题后重新审核。','SEMANTIC_REVIEW_BLOCKED',409);
  }
  return {decision:input.decision,summary:text(input.summary,'审核说明'),findings,candidateHash:run.candidateHash,validationDigest:run.validationDigest,analysisHash:run.analysisReport.analysisHash,publishTarget:run.publishTarget??null,actor,reviewedAt:new Date().toISOString()};
}
export function requireApprovedReview(run){
  check(run.review?.decision==='passed','必须由独立审核 Agent 审核通过后才能发布。','SEMANTIC_REVIEW_REQUIRED',409);
  check(run.review.candidateHash===run.candidateHash&&run.review.validationDigest===run.validationDigest&&run.validationDigest===validationDigest(run)&&run.review.analysisHash===run.analysisReport?.analysisHash&&digest(run.review.publishTarget)===digest(run.publishTarget??null),'候选、验证、分析报告或发布目标已变化，需要重新审核。','SEMANTIC_REVIEW_STALE',409);
  check(run.candidateActor?.sessionId&&run.review.actor?.sessionId!==run.candidateActor.sessionId&&run.review.actor?.role==='semantic-reviewer','当前候选没有独立审核证据。','SEMANTIC_REVIEW_NOT_INDEPENDENT',403);
}
