/** Host React only. The workspace owns project/session selection. */
export function createNotebookSurface(React, reportHandle) {
  const {createElement:h,useState,useRef,useEffect}=React;
  // The native renderer owns a module-level runtime. Never overlap two mounts
  // when a user changes sessions while the previous bundle is still loading.
  let mounting=Promise.resolve();
  return function Surface({context,connectionError,onReconnect,projects=[],projectId,disabled,onProjectChange,documents=[],onOpenDocument,onNewConversation,onManageNotebooks}) {
    const [error,setError]=useState(''),[loading,setLoading]=useState(true),[attempt,setAttempt]=useState(0);
    const target=useRef(null),handle=useRef(null),navigation=useRef(null);
    navigation.current={documents,onOpenDocument,onNewConversation,onManageNotebooks};
    useEffect(()=>{handle.current?.updateNavigation?.(navigation.current);},[documents,onOpenDocument,onNewConversation,onManageNotebooks]);
    useEffect(()=>{
      if(!context)return;
      let disposed=false,local;setLoading(true);setError('');
      const start=async()=>{
        const module=await import('/api/briefer/v1/assets/notebook.js');
        if(disposed)return;
        const value=await module.mountNotebook(target.current,{...context,sessionBound:true,...navigation.current});
        if(disposed)value.dispose();else{local=value;handle.current=value;value.updateNavigation?.(navigation.current);reportHandle(value);setLoading(false);}
      };
      mounting=mounting.catch(()=>{}).then(start);
      void mounting.catch(e=>{if(!disposed){setError(e.message);setLoading(false);}});
      return()=>{disposed=true;if(local){if(handle.current===local)handle.current=null;reportHandle(null);local.dispose();}};
    },[context?.projectId,context?.sessionId,context?.documentId,attempt]);
    const failure=connectionError||error;
    return h('div',{'data-testid':'dsh-analysis-panel','aria-label':'会话 Notebook','aria-busy':!failure&&(loading||!context),style:{height:'100%',display:'flex',flexDirection:'column',minWidth:0}},
      failure&&h('div',{role:'alert',className:'dsh-notebook-loading'},failure,h('button',{onClick:()=>connectionError?onReconnect():setAttempt(value=>value+1)},'重新连接')),
      h('div',{style:{flex:1,minHeight:0,position:'relative'}},(loading||!context)&&!failure&&h('div',{role:'status',className:'dsh-notebook-loading'},h('span',{className:'dsh-loading-dot'}),'正在打开会话的 Notebook…'),h('div',{ref:target,style:{height:'100%'}})));
  };
}
