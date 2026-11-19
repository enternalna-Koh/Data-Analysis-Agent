import {check,digest} from './definition.mjs';
import {requireApprovedReview} from './governance.mjs';
import {candidateSourceMembership} from './source-membership.mjs';

// A human decision is bound to the exact artifacts displayed in the workbench.
// Agent arguments and an independent Agent review are never user consent.
export function publicationBinding(run) {
  return digest({runId:run.id,revision:run.revision,candidateHash:run.candidateHash,
    validationDigest:run.validationDigest,analysisHash:run.analysisReport?.analysisHash,
    review:run.review,publishTarget:run.publishTarget});
}
export function requirePublicationReady(run) {
  check(!['validating','querying','publishing','published'].includes(run.status),'当前任务不能发布，请刷新状态。','SEMANTIC_RUN_BUSY',409);
  check(run.validation?.passed&&run.validation.candidateHash===run.candidateHash&&run.candidateHash===digest(run.candidate),'请先完成当前候选模型的验证。','SEMANTIC_NOT_VALIDATED',409);
  requireApprovedReview(run);
}
export function requireUserPublication(run,input,confirmation) {
  if(confirmation?.source==='analysis-workflow'){
    check(confirmation.ownerSessionId===run.ownerSessionId&&run.publishTarget?.modelId===null&&run.publishTarget?.expectedVersion===null&&!run.baseModelRef&&['remote','model_create'].includes(run.kind),'自动分析仅能创建本次会话的新模型；既有模型修改必须由用户授权。','SEMANTIC_NEW_MODEL_ONLY',403);
    const selected=confirmation.selectedSource;
    check(/^amr_[a-f0-9]{32}$/.test(confirmation.requestId)&&selected,'缺少受信的来源绑定。','SEMANTIC_ANALYSIS_AUTHORITY_REQUIRED',403);
    if(selected.kind==='connection')check(run.connectionId===selected.connectionId&&run.source?.database===selected.database&&run.source?.connectionRevision===selected.connectionRevision&&candidateSourceMembership(run.candidate,selected),'建模任务不属于本次数据库版本，或所选表不在已验证的关联图中。','SEMANTIC_SOURCE_MISMATCH',403);
    else check(selected.kind==='dataset'&&run.source?.datasetId===selected.datasetId&&run.source?.datasetVersion===selected.datasetVersion,'模型来源版本已变化。','SEMANTIC_SOURCE_MISMATCH',403);
    check(input.confirmation===publicationBinding(run),'候选或审核已变化，请重新读取。','SEMANTIC_CONFIRMATION_STALE',409);
    return;
  }
  check(confirmation?.source==='workbench'&&confirmation.ownerSessionId===run.ownerSessionId,'请在建模工作台查看变更并点击“确认发布”；Agent 不能代替用户确认。','SEMANTIC_USER_CONFIRMATION_REQUIRED',409);
  check(input.confirmation===publicationBinding(run),'候选、审核或任务版本已变化，请重新检查并确认发布。','SEMANTIC_CONFIRMATION_STALE',409);
}
