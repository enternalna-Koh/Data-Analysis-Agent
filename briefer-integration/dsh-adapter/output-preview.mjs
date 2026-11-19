// A bounded read of immutable outputs, never an execution or retry mechanism.
const methods=new Set(['write','run','import_model','import_dataset','import_shared_dataset','gw.materialize']);
const bytes=value=>Buffer.byteLength(JSON.stringify(value));
const pick=(value,keys)=>Object.fromEntries(keys.filter(key=>value?.[key]!==undefined).map(key=>[key,value[key]]));
const sameOutput=(a,b)=>['outputId','runId','producerBlockId','name','sourceRevision'].every(key=>typeof a?.[key]==='string'&&a[key]===b?.[key]);
const failure=code=>Object.assign(new Error(code),{code});
const requireMatch=condition=>{if(!condition)throw failure('NOTEBOOK_PREVIEW_SCOPE_MISMATCH');};
const refKeys=['outputId','runId','producerBlockId','name','sourceRevision','schemaHash','rowCount','snapshotRowCount','completeness','truncated','duplicateColumns','outputOwnershipHint'];

/** DSH-only convenience evidence. Public HTTP results and stored outputs are unchanged. */
export function createNotebookOutputPreview({budgetMs=1500,rowLimit=10,maxOutputs=2,maxBytes=12000}={}){
  if(!Number.isInteger(budgetMs)||budgetMs<0||budgetMs>1500||!Number.isInteger(rowLimit)||rowLimit<1||rowLimit>10||!Number.isInteger(maxOutputs)||maxOutputs<1||maxOutputs>2||!Number.isInteger(maxBytes)||maxBytes<1000||maxBytes>12000)throw new Error('Invalid output preview bounds');
  return async({method,parameters,value,service,signal,remainingMs=budgetMs})=>{
    const run=value?.execution,observation=value?.runObservation;
    if(!methods.has(method)||run?.status!=='succeeded'||!observation?.terminal||observation.error||observation.documentChanged||!run.outputRefs?.length)return value;
    const revision=value.revision??run.sourceRevision;
    // Unknown ownership/version must follow the ordinary explicit read path.
    if(!revision||run.documentId!==parameters.documentId||run.runId!==value.runId||run.sourceRevision!==revision)return value;
    const refs=run.outputRefs.filter(ref=>ref.runId===run.runId&&ref.sourceRevision===revision&&ref.outputId&&ref.producerBlockId&&ref.name&&['sql-result','explicit-python','gw-materialized'].includes(ref.outputOwnershipHint)).slice(0,maxOutputs);
    if(!refs.length)return value;
    const started=Date.now(),budget=Math.max(0,Math.min(budgetMs,remainingMs)),deadline=started+budget;
    let readCount=0;
    const scoped={projectId:parameters.projectId,sessionId:parameters.sessionId,documentId:parameters.documentId};
    const read=async(method,args)=>{
      signal?.throwIfAborted();
      const left=deadline-Date.now();if(left<=0)throw failure('NOTEBOOK_PREVIEW_TIMEOUT');
      const controller=new AbortController();let timer,onAbort;
      const stop=new Promise((_,reject)=>{
        onAbort=()=>{controller.abort(signal.reason);reject(signal.reason??failure('ABORT_ERR'));};
        signal?.addEventListener('abort',onAbort,{once:true});if(signal?.aborted)onAbort();
        timer=setTimeout(()=>{const error=failure('NOTEBOOK_PREVIEW_TIMEOUT');controller.abort(error);reject(error);},left);
      });
      try{readCount++;return await Promise.race([Promise.resolve().then(()=>service.call(method,{...scoped,...args},{signal:controller.signal})),stop]);}
      finally{clearTimeout(timer);signal?.removeEventListener('abort',onAbort);}
    };
    try{
      const pages=await Promise.all(refs.map(ref=>read('outputs.read',{outputId:ref.outputId,offset:0,limit:rowLimit})));
      pages.forEach((page,i)=>{
        requireMatch(page?.documentId===scoped.documentId&&sameOutput(page,refs[i]));
        requireMatch(Array.isArray(page.columns)&&typeof page.schemaHash==='string'&&Array.isArray(page.rows)&&page.offset===0);
        requireMatch(Number.isInteger(page.rowCount)&&Number.isInteger(page.snapshotRowCount)&&page.rowCount>=0&&page.snapshotRowCount>=0&&page.rows.length<=rowLimit);
      });
      // outputs.list evaluates current code/execution ownership; state checks the
      // document revision. Both remain normal scoped public service reads.
      const [state,catalog]=await Promise.all([read('state',{runId:run.runId}),read('outputs.list',{runId:run.runId})]);
      requireMatch(state?.documentId===scoped.documentId&&state.revision===revision);
      const currentRun=state.runs?.find(item=>item.runId===run.runId);
      requireMatch(currentRun?.documentId===scoped.documentId&&currentRun.status==='succeeded'&&currentRun.sourceRevision===revision);
      const outputs=Array.isArray(catalog)?catalog:catalog?.outputs;
      requireMatch(Array.isArray(outputs));
      const previews=pages.map((page,i)=>{
        const current=outputs.find(item=>item.outputId===page.outputId);
        requireMatch(current?.documentId===scoped.documentId&&sameOutput(current,page)&&current.schemaHash===page.schemaHash&&current.stale===false);
        requireMatch(['sql-result','explicit-python','gw-materialized'].includes(current.outputOwnershipHint)&&current.outputOwnershipHint===page.outputOwnershipHint);
        requireMatch(currentRun.outputRefs?.some(item=>item.documentId===scoped.documentId&&sameOutput(item,refs[i])));
        return {...pick(page,refKeys),columns:page.columns.map(column=>pick(column,['key','name','fid','type','sourceType'])),rows:page.rows,offset:0,returnedRowCount:page.rows.length,hasMoreRows:page.hasMore===true||page.rows.length<page.snapshotRowCount,allRowsReturned:page.completeness==='complete'&&!page.truncated&&!page.duplicateColumns&&page.rows.length===page.rowCount&&page.snapshotRowCount===page.rowCount&&page.hasMore===false,stale:false};
      });
      const preview={status:'ready',observedRevision:revision,outputs:previews,omittedOutputCount:run.outputRefs.length-previews.length,limits:{rowLimit,maxOutputs,maxBytes,budgetMs:budget},serviceReads:readCount,
        note:'固定输出的有界真实预览；只有 allRowsReturned=true 才已读取此输出全表。预览不代表业务审核通过。继续修改仍须 expectedRevision，GW 显示值与主 Agent 独立验收照常核对。'};
      // Never split cells or silently truncate schema. Omit oversized previews
      // explicitly and let the caller use the ordinary paged read tool.
      for(const item of previews){
        while(bytes(preview)>maxBytes&&item.rows.length){item.rows=item.rows.slice(0,-1);item.returnedRowCount=item.rows.length;item.hasMoreRows=true;item.allRowsReturned=false;}
      }
      while(bytes(preview)>maxBytes&&previews.length){previews.pop();preview.omittedOutputCount++;}
      if(!previews.length)throw failure('NOTEBOOK_PREVIEW_TOO_LARGE');
      return {...value,outputPreview:preview,runObservation:{...observation,nextAction:'inspect_output_preview',note:'运行已成功。outputPreview 提供真实固定结果；所需字段和值已覆盖时不用重复 read_output，超出预览范围再分页读取。'}};
    }catch(error){
      signal?.throwIfAborted();
      return {...value,outputPreview:{status:'unavailable',code:['NOTEBOOK_PREVIEW_TIMEOUT','NOTEBOOK_PREVIEW_SCOPE_MISMATCH','NOTEBOOK_PREVIEW_TOO_LARGE'].includes(error.code)?error.code:'NOTEBOOK_PREVIEW_UNAVAILABLE',serviceReads:readCount,limits:{budgetMs:budget,rowLimit,maxOutputs,maxBytes},nextAction:'briefer_read_output',note:'原执行回执不变；额外预览未确认，请读取同一固定 outputId，必要时核对文档或输出状态，不要重新提交计算。'}};
    }
  };
}
