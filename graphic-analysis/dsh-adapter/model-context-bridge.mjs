const scopeKey=value=>value?JSON.stringify([value.sessionId,value.workspaceId,value.semanticProjectId]):null;
export const editorContextEnvelope=(sessionId,value)=>value&&({
  sessionId,workspaceId:value.workspaceId??value.projectId,semanticProjectId:value.semanticProjectId,
  context:{modelId:value.modelId??null,expectedVersion:value.expectedVersion??value.version??null,draftId:value.draftId??null,
    workflowRunId:value.workflowRunId??null,workflowRevision:value.workflowRevision??null,dirty:!!value.dirty,text:value.text??'',editorMode:value.editorMode??'yaml',semanticProjectName:value.semanticProjectName??'',
    ...(value.creationDraft?{creationDraft:value.creationDraft}:{})},
});

export async function writeEditorContext(payload) {
  const response=await fetch('/api/analysis/v1/semantic/editor-context',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(15000)});
  const result=await response.json();
  if(!response.ok||!result.ok)throw new Error(result.error?.message??'编辑器上下文同步失败');
  return result.value;
}

/** Serialize updates/clears so delayed requests cannot overwrite a newer editor scope. */
export function createModelContextBridge(write=writeEditorContext,{onStatus=()=>{},debounceMs=350,heartbeatMs=30000}={}) {
  let current=null,queue=Promise.resolve(),timer=null,disposed=false;
  function enqueue(payload,report=true) {
    queue=queue.catch(()=>{}).then(async()=>{
      if(report&&payload!==current)return;
      if(report)onStatus({phase:'syncing'});
      try {const value=await write(payload);if(report&&payload===current)onStatus({phase:'ready',value});}
      catch(error){if(report&&payload===current)onStatus({phase:'error',error:error.message});}
    });
    return queue;
  }
  const flush=()=>{clearTimeout(timer);timer=null;return current?enqueue(current):queue;};
  const heartbeat=setInterval(()=>{if(current&&!disposed)void flush();},heartbeatMs);
  return {
    update(sessionId,value) {
      if(disposed)return;
      const next=editorContextEnvelope(sessionId,value),prior=current;
      if(JSON.stringify(next)===JSON.stringify(prior))return;
      clearTimeout(timer);timer=null;current=next;
      if(prior&&scopeKey(prior)!==scopeKey(next))void enqueue({...prior,context:null},false);
      if(!next){onStatus({phase:'idle'});return;}
      onStatus({phase:'syncing'});
      if(scopeKey(prior)!==scopeKey(next)||prior.context.dirty!==next.context.dirty)void flush();
      else timer=setTimeout(()=>void flush(),debounceMs);
    },
    flush,
    async dispose(){
      disposed=true;clearTimeout(timer);clearInterval(heartbeat);
      const prior=current;current=null;if(prior)await enqueue({...prior,context:null},false);else await queue;
    },
  };
}
