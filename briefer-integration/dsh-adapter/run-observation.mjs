import {setTimeout as delay} from 'node:timers/promises';
import {TERMINAL} from '../contracts/index.mjs';

const observedMethods=new Set(['write','gw.write','run','import_dataset','import_shared_dataset','import_model','gw.materialize']);
const active=new Set(['queued','running','capturing','cancelling']);
const pick=(value,keys)=>Object.fromEntries(keys.filter(key=>value?.[key]!==undefined).map(key=>[key,value[key]]));
const outputRef=value=>pick(value,['outputId','runId','producerBlockId','name','sourceRevision','rowCount','snapshotRowCount','completeness','truncated','duplicateColumns','outputOwnershipHint','stale']);
const runReceipt=run=>({...pick(run,['runId','documentId','blockId','status','scope','sourceRevision','createdAt','startedAt','finishedAt','error','errorCode','outputCount','omittedFrameCount']),outputRefs:(run.outputRefs??[]).map(outputRef)});
const error=(code,message)=>Object.assign(new Error(message),{code});
const requireScope=(condition,message)=>{if(!condition)throw error('NOTEBOOK_OBSERVATION_SCOPE_MISMATCH',message);};

/** Observe an already accepted run; this helper cannot submit or cancel work. */
export function createNotebookRunObserver({now=Date.now,wait=(ms,signal)=>delay(ms,undefined,{signal}),pollIntervalMs=500,waitMs=8000}={}){
  if(!Number.isFinite(waitMs)||waitMs<0||waitMs>30000||!Number.isFinite(pollIntervalMs)||pollIntervalMs<=0)throw new Error('Invalid notebook observation budget');
  return async({method,parameters,value,service,signal,remainingMs=waitMs})=>{
    const initial=value?.execution??(method==='run'?value:null);
    if(!observedMethods.has(method)||!value?.runId||!initial||!active.has(initial.status)&&!TERMINAL.has(initial.status))return value;
    const documentId=parameters.documentId,runId=value.runId,blockId=value.blockId??parameters.blockId;
    const started=now(),budget=Math.max(0,Math.min(waitMs,Number.isFinite(remainingMs)?remainingMs:0)),deadline=started+budget;
    const originalRevision=value.revision??initial.sourceRevision;
    let run=initial,polls=0,currentRevision=originalRevision,observationError=null,boundOutput=null,bindingReady=false;
    const scoped={projectId:parameters.projectId,...(parameters.sessionId?{sessionId:parameters.sessionId}:{}),documentId};
    const sameRun=observed=>observed?.runId===runId&&observed.documentId===documentId&&(!blockId||observed.blockId===blockId);
    // Bound every read even when a service implementation fails to honor its
    // AbortSignal. Aborting observation never cancels the persisted native run.
    const read=async(name,args)=>{
      signal?.throwIfAborted();
      const remaining=deadline-now();if(remaining<=0)throw error('NOTEBOOK_OBSERVATION_TIMEOUT','等待预算已用完。');
      const controller=new AbortController();let timer,onAbort;
      const aborted=new Promise((_,reject)=>{
        onAbort=()=>{controller.abort(signal.reason);reject(signal.reason??error('ABORT_ERR','已取消等待。'));};
        signal?.addEventListener('abort',onAbort,{once:true});
        if(signal?.aborted)onAbort();
        timer=setTimeout(()=>{const expired=error('NOTEBOOK_OBSERVATION_TIMEOUT','等待预算已用完。');controller.abort(expired);reject(expired);},remaining);
      });
      try{return await Promise.race([Promise.resolve().then(()=>service.call(name,{...scoped,...args},{signal:controller.signal})),aborted]);}
      finally{clearTimeout(timer);signal?.removeEventListener('abort',onAbort);}
    };
    try{
      requireScope(sameRun(run),'运行回执与当前文档或生产块不一致。');
      const maxPolls=Math.ceil(budget/pollIntervalMs)+1;
      while(active.has(run.status)&&now()<deadline&&polls<maxPolls){
        signal?.throwIfAborted();
        // The first read is immediate: tiny GW runs may already be persisted.
        if(polls){await wait(Math.min(pollIntervalMs,Math.max(0,deadline-now())),signal);if(now()>=deadline)break;}
        const state=await read('state',{runId});polls++;
        requireScope(state?.documentId===documentId,'状态属于另一份文档。');
        const current=state.runs?.find(item=>item.runId===runId);
        requireScope(sameRun(current),'状态未包含本次已提交的运行。');
        requireScope(active.has(current.status)||TERMINAL.has(current.status),'运行状态无法确认。');
        requireScope((current.outputRefs??[]).every(output=>output.documentId===documentId&&output.runId===runId),'固定输出不属于本次运行。');
        run=current;currentRevision=state.revision;
        if(originalRevision&&currentRevision!==originalRevision)break;
      }
      if(run.status==='succeeded'&&method==='gw.write'&&blockId&&(!originalRevision||currentRevision===originalRevision)){
        const binding=await read('gw.binding',{blockId});
        currentRevision=binding.revision;
        if(!originalRevision||currentRevision===originalRevision){
          const input=binding.gw?.input,output=binding.output;
          requireScope(output?.documentId===documentId&&input&&output.producerBlockId===input.producerBlockId&&output.name===input.outputName&&(input.binding!=='pinned'||input.pinnedOutputId===output.outputId),'GW 固定输入与当前块声明不一致。');
          boundOutput=outputRef(output);
          bindingReady=!binding.stale&&!output.stale&&output.completeness==='complete'&&!output.truncated&&!output.duplicateColumns;
        }
      }
    }catch(failure){
      signal?.throwIfAborted();
      observationError={code:failure.code??'NOTEBOOK_OBSERVATION_UNAVAILABLE',message:failure.code==='NOTEBOOK_OBSERVATION_TIMEOUT'?'已返回本次运行，请用相同 runId 继续读取状态。':'写入已受理，但暂时无法确认后续状态；请读取相同 runId，不要重复提交。'};
    }
    signal?.throwIfAborted();
    const documentChanged=Boolean(originalRevision&&currentRevision&&currentRevision!==originalRevision),terminal=TERMINAL.has(run.status);
    const nextAction=documentChanged?'briefer_read_document':observationError||!terminal?'briefer_get_state':run.status!=='succeeded'?'briefer_get_result':method==='gw.write'?'verify_gw_result':run.outputRefs?.length?'briefer_read_output':'briefer_get_result';
    const execution=runReceipt(run);
    return {...value,...(method==='run'?execution:{}),execution,...(boundOutput?{boundOutput}:{}),runObservation:{terminal,waitedMs:Math.max(0,now()-started),budgetMs:budget,polls,nextAction,documentChanged,
      ...(documentChanged?{currentRevision}:{}),...(method==='gw.write'?{bindingReady}:{}),...(observationError?{error:observationError}:{}),
      note:documentChanged?'等待时文档已修改；保留原写入 revision，先重新读取文档再修改。':!terminal||observationError?'只观察原 runId；不重复 write/run，不把等待结束当成执行成功。':run.status==='succeeded'?'本次运行已进入真实成功终态，无需再查询相同状态；仍须读取固定输出或核验 GW 结果。':'本次运行已结束但未成功，请核对错误和原块后修复。'}};
  };
}
