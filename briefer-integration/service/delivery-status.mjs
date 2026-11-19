import {createHash} from 'node:crypto';
// A read-only view of a persisted verification, never a replacement for running
// the verifier. Observations are valid as of the returned read interval only.
const revision=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const time=value=>typeof value==='string'&&value.trim()?Date.parse(value):NaN;
const terminal=new Set(['succeeded','failed','cancelled','interrupted']);
const active=new Set(['queued','running','capturing','aborting','cancelling','preparing']);
const lastVerified=row=>row.delivery?.passed===true?row.delivery:row.previousDelivery?.passed===true?row.previousDelivery:null;
const message={
  NOT_OBSERVED:'尚未读取当前笔记本状态。',STATE_UNAVAILABLE:'当前核验状态暂不可用，已保留语义模型引用。',
  WORKFLOW_CHANGED:'读取期间分析工作流已更新，请重新读取当前状态。',
  DOCUMENT_SCOPE_UNAVAILABLE:'无法确认当前笔记本的核验状态。',REVISION_UNAVAILABLE:'当前笔记本版本尚无法确认。',
  RECEIPT_INCOMPLETE:'历史核验记录缺少版本或时间，请重新核验。',RUN_STATE_UNAVAILABLE:'当前执行记录不完整，暂不能确认结果仍然有效。',
  DOCUMENT_CHANGED:'笔记本已修改，需要重新核验。',RUN_ACTIVE:'笔记本正在执行，完成后需要重新核验。',
  NEW_EXECUTION:'上次核验后已有新的执行，需要重新核验。',CURRENT:'当前读取的版本和执行记录与上次核验一致。',
  NOT_VERIFIED:'当前分析尚未通过核验。',VERIFICATION_FAILED:'最近一次分析核验未通过。',
};
const unavailable=(reason,observedFrom,asOf)=>({availability:'unavailable',reason,currentRevision:null,observedFrom,asOf});
export const deliveryStatusIdentity=row=>createHash('sha256').update(JSON.stringify([row.projectId,row.ownerSessionId,row.documentId,row.requestId,row.analysisRound??1,row.status,row.source,row.sourceBlockId,row.sourceOutputId,row.sourceRunId,row.models,row.modelRef,row.delivery,row.previousDelivery])).digest('hex');

/** The state API already returns a real authoring revision and execution facts;
 * do not fetch full source or repeat model queries just to display status. */
export async function observeDeliveryState(service,rows,{projectId,documentId},options={}){
  const requestIdentities=new Map(rows.map(row=>[row.requestId,deliveryStatusIdentity(row)]));
  if(!rows.some(lastVerified))return {availability:'not-required',observedFrom:null,asOf:null,requestIdentities};
  const observedFrom=new Date().toISOString();
  if(!documentId||rows.some(row=>row.projectId!==projectId||row.documentId!==documentId))return unavailable('DOCUMENT_SCOPE_UNAVAILABLE',observedFrom,new Date().toISOString());
  try{
    const state=await service.adapter.call('state',{projectId,documentId},options),asOf=new Date().toISOString();
    if(state?.documentId!==documentId)return unavailable('DOCUMENT_SCOPE_UNAVAILABLE',observedFrom,asOf);
    if(!revision(state.revision))return unavailable('REVISION_UNAVAILABLE',observedFrom,asOf);
    if(!Array.isArray(state.runs)||state.runs.some(run=>run.documentId!==documentId))return unavailable('RUN_STATE_UNAVAILABLE',observedFrom,asOf);
    // Admission explicitly rejected before queueing is not an actual rerun.
    const runs=state.runs.filter(run=>!(run.admission==='rejected'&&run.executionAccepted===false));
    return {availability:'available',currentRevision:state.revision,observedFrom,asOf,runs,requestIdentities};
  }catch{return unavailable('STATE_UNAVAILABLE',observedFrom,new Date().toISOString());}
}

export function projectDeliveryStatus(row,observation={availability:'unavailable',reason:'NOT_OBSERVED',asOf:null,observedFrom:null}){
  const stored=row.delivery,history=lastVerified(row);
  let state=stored?.passed===false?'failed':'unverified',reason=stored?.passed===false?'VERIFICATION_FAILED':'NOT_VERIFIED';
  let availability=observation.availability,latestRunAt=null,activeRunCount=0;
  const receiptIdentity=deliveryStatusIdentity(row),changed=observation.reason==='WORKFLOW_CHANGED'||observation.requestIdentities&&observation.requestIdentities.get(row.requestId)!==receiptIdentity;
  if(changed){state='unknown';reason='WORKFLOW_CHANGED';availability='unavailable';}
  else if(history&&availability!=='available'){state='unknown';reason=observation.reason??'STATE_UNAVAILABLE';availability='unavailable';}
  else if(stored?.passed===true){
    const checkedAt=time(stored.checkedAt),runs=observation.runs??[];
    if(!revision(stored.revision)||!Number.isFinite(checkedAt)){state='unknown';reason='RECEIPT_INCOMPLETE';availability='unavailable';}
    else if(!revision(observation.currentRevision)){state='unknown';reason='REVISION_UNAVAILABLE';availability='unavailable';}
    else if(observation.currentRevision!==stored.revision){state='changed';reason='DOCUMENT_CHANGED';}
    else{
      activeRunCount=runs.filter(run=>active.has(run.status)).length;
      const times=runs.flatMap(run=>['createdAt','startedAt','finishedAt'].map(key=>time(run[key])).filter(Number.isFinite));
      if(times.length)latestRunAt=new Date(Math.max(...times)).toISOString();
      if(activeRunCount){state='running';reason='RUN_ACTIVE';}
      else if(!runs.length||runs.some(run=>!terminal.has(run.status)||!Number.isFinite(time(run.createdAt))||!Number.isFinite(time(run.finishedAt))||time(run.finishedAt)<time(run.createdAt)||run.startedAt!==undefined&&!Number.isFinite(time(run.startedAt)))){state='unknown';reason='RUN_STATE_UNAVAILABLE';availability='unavailable';}
      else if(times.some(value=>value>checkedAt)){state='changed';reason='NEW_EXECUTION';}
      else{state='verified';reason='CURRENT';}
    }
  }
  const current=state==='verified';
  const verification={state,availability,reason,message:message[reason],receiptIdentity,currentRevision:observation.currentRevision??null,observedFrom:observation.observedFrom??null,asOf:observation.asOf??null,latestRunAt,activeRunCount};
  return {...row,
    // Keep the immutable original fact explicitly historical. Consumers of the
    // old delivery.passed field must not mistake it for the current result.
    historicalDelivery:stored??row.previousDelivery??null,lastVerifiedDelivery:history,
    delivery:stored?{...stored,passed:current,current,verificationState:state}:null,
    deliveryPassed:current,deliveryCurrent:current,verificationState:state,verificationAvailability:availability,verification,
  };
}
