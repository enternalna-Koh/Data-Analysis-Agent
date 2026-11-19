/** Current verification requires a server observation and the visible editor's
 * matching clean revision. A saved successful receipt alone is historical. */
export function analysisProgressState(workflow,revision,dirty=false){
  const receipt=!!workflow.completedAt;
  const hasRevision=typeof revision==='string'&&revision.length>0&&typeof workflow.verifiedRevision==='string'&&workflow.verifiedRevision.length>0;
  const localChanged=receipt&&(dirty||(hasRevision&&revision!==workflow.verifiedRevision));
  const finished=workflow.verificationState==='verified'&&workflow.deliveryPassed===true&&receipt&&hasRevision&&revision===workflow.verifiedRevision&&!dirty;
  const changed=localChanged||workflow.verificationState==='changed';
  const historical=receipt&&!finished;
  const state=finished?'verified':changed?'changed':workflow.verificationState==='running'?'running':workflow.verificationState==='unknown'?'unknown':workflow.verificationState==='failed'?'failed':historical?'unverified':workflow.status;
  const status=finished?'分析结果已核验':changed?'结果已更改，待重新核验':state==='running'?'笔记本正在执行，完成后待重新核验':state==='unknown'?'核验状态暂不可用，模型引用已保留':state==='failed'?'分析结果尚未通过核验':historical?'当前版本待核验':workflow.status==='failed'?'语义模型需要修复':workflow.status==='needs_model'?'源表已展示 · 语义模型待完成':workflow.status==='publishing'?'语义模型正在保存':workflow.status==='model_available'?'已找到候选模型 · 需确认是否适用':'语义模型已就绪 · 分析结果待核验';
  const request=workflow.currentRequest;
  const requestState=request?.availability==='available'&&(request.state==='processing'||request.state==='ended'&&Number.isSafeInteger(request.endedAt))?request.state:'unknown';
  const requestStatus=!request?null:requestState==='processing'?'正在处理本次问题':requestState==='ended'?(request.outcome==='completed'?'本次答复已结束':'本次处理已停止'):'本次问题状态暂不可用';
  return {receipt,finished,changed,historical,state:workflow.requestOnly?'request-only':state,status:workflow.requestOnly?null:status,requestState,requestStatus,requestActive:!!request&&requestState==='processing'};
}
