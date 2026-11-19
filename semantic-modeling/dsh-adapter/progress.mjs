const activeStatuses=new Set(['validating','querying','publishing']);
export const isSemanticRunActive=run=>activeStatuses.has(run?.status);

/** Do not repeat candidate definitions, compiled SQL, or result rows while a job is busy. */
export function runningReceipt(run){
  return {id:run.id,revision:run.revision,status:run.status,candidateName:run.candidate?.name??run.candidateName??null,
    progress:run.progress?{completed:run.progress.completed,total:run.progress.total}:null,
    activeQuery:run.activeQuery?{id:run.activeQuery.id,label:run.activeQuery.label}:null,
    evidence:{count:run.evidence?.length??0,last:(run.evidence??[]).slice(-3).map(entry=>({id:entry.id,label:entry.label,status:entry.status,queryJobId:entry.queryJobId,rowCount:entry.rowCount,truncated:entry.truncated}))},
    nextAction:'status',note:'任务仍在后台执行；使用同一 runId 读取状态，不要重复发起 validate/query。'};
}

export function waitForPoll(ms,signal){
  signal?.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);};
    const abort=()=>{cleanup();reject(signal.reason??new Error('已取消等待'));};
    const timer=setTimeout(()=>{cleanup();resolve();},ms);
    signal?.addEventListener('abort',abort,{once:true});
  });
}

/** Cancellation stops observation only. Backend mutations are issued once by the caller. */
export function createWorkflowWaiter({now=Date.now,wait=waitForPoll,pollIntervalMs=1000,operationWaitMs=30000,statusWaitMs=10000}={}){
  return async({run,action,scope,adapter,signal})=>{
    if(!isSemanticRunActive(run))return run;
    const budget=['validate','query'].includes(action)?operationWaitMs:action==='status'?statusWaitMs:0;
    const deadline=now()+budget;
    while(isSemanticRunActive(run)&&now()<deadline){
      signal?.throwIfAborted();
      await wait(Math.min(pollIntervalMs,deadline-now()),signal);
      signal?.throwIfAborted();
      const remaining=deadline-now();if(remaining<=0)break;
      const deadlineSignal=AbortSignal.timeout(Math.max(1,Math.ceil(remaining)));
      const pollSignal=signal?AbortSignal.any([signal,deadlineSignal]):deadlineSignal;
      try{
        run=await adapter.semanticWorkflow({action:'status',workspaceId:scope.workspaceId,semanticProjectId:scope.semanticProjectId,runId:run.id},{signal:pollSignal});
      }catch(error){
        signal?.throwIfAborted();
        if(deadlineSignal.aborted)return runningReceipt(run);
        throw error;
      }
    }
    signal?.throwIfAborted();
    return isSemanticRunActive(run)?runningReceipt(run):run;
  };
}
