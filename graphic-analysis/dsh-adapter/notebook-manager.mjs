/** Notebook lifecycle entries keep the original conversation and document IDs. */
export function notebookManagementEntries({documents=[],bindings=[],sessions=[],trash=[]}){
  const deletedDocuments=new Set(trash.map(row=>row.documentId).filter(Boolean));
  const deletedSessions=new Set(trash.flatMap(row=>[...(row.sessionIds??[]),row.sessionId]).filter(Boolean));
  const used=new Set(),active=[];
  for(const session of sessions){
    if(session.origin==='subagent'||deletedSessions.has(session.id))continue;
    const binding=bindings.find(row=>row.sessionId===session.id);
    if(binding&&(binding.deletedAt||deletedDocuments.has(binding.documentId)))continue;
    const document=documents.find(row=>row.documentId===binding?.documentId);
    if(document?.deletedAt)continue;
    if(document)used.add(document.documentId);
    active.push({kind:document?'notebook':'session',sessionId:session.id,documentId:document?.documentId??binding?.documentId??null,
      title:document?.title&&document.title!=='未命名分析'?document.title:session.title||document?.title||'未命名会话',
      updatedAt:document?.updatedAt??session.updatedAt??binding?.createdAt??null});
  }
  for(const document of documents){
    if(document.deletedAt||used.has(document.documentId)||deletedDocuments.has(document.documentId))continue;
    // Model-owned and other conversations retain their own navigation surface.
    if(bindings.some(row=>row.documentId===document.documentId))continue;
    active.push({...document,kind:'notebook',title:document.title||'未命名笔记本',sessionId:null});
  }
  return {active,trash:trash.map(row=>({...row,title:row.title||'未命名会话'}))};
}

export function createNotebookManager(React){
  const {createElement:h,useEffect,useRef,useState}=React;
  return function NotebookManager({entries,currentSessionId,currentDocumentId,initialTab='active',loading,busy,error,onClose,onOpen,onTrash,onRestore}){
    const [tab,setTab]=useState(initialTab),[query,setQuery]=useState(''),[confirm,setConfirm]=useState(null);
    const dialog=useRef(null),busyRef=useRef(busy);busyRef.current=busy;
    useEffect(()=>{
      const previous=document.activeElement,root=dialog.current;root?.focus();
      const key=event=>{
        if(event.key==='Escape'){event.preventDefault();if(!busyRef.current)onClose();}
        if(event.key!=='Tab')return;
        const controls=[...root.querySelectorAll('button:not(:disabled),input:not(:disabled),[tabindex="0"]')].filter(el=>el.offsetParent!==null);
        if(!controls.length){event.preventDefault();root.focus();return;}
        const first=controls[0],last=controls.at(-1);
        if(event.shiftKey&&(document.activeElement===first||document.activeElement===root)){event.preventDefault();last.focus();}
        else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}
      };
      root?.addEventListener('keydown',key);return()=>{root?.removeEventListener('keydown',key);previous?.focus?.();};
    },[]);
    useEffect(()=>{if(confirm)dialog.current?.querySelector('[data-confirm-cancel]')?.focus();},[confirm]);
    const list=(tab==='trash'?entries.trash:entries.active).filter(row=>row.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
    const key=row=>row.documentId||row.sessionId;
    const current=row=>(row.sessionId&&row.sessionId===currentSessionId)||(row.documentId&&row.documentId===currentDocumentId);
    const detail=row=>{
      if(tab==='trash')return `删除于 ${new Date(row.deletedAt).toLocaleString()}`;
      const label=current(row)?'当前打开':row.documentId?'Notebook':'分析会话 · 尚未创建笔记本';
      const time=row.updatedAt?new Date(row.updatedAt):null;
      return time&&Number.isFinite(time.getTime())?`${label} · 更新于 ${time.toLocaleString()}`:label;
    };
    const perform=async(fn,row)=>{if(await fn(row))setConfirm(null);};
    return h('div',{className:'dsh-notebook-manager-backdrop'},
      h('section',{ref:dialog,role:'dialog','aria-modal':true,'aria-label':'管理分析笔记本',tabIndex:-1,className:'dsh-notebook-manager'},
        h('header',null,h('div',null,h('h2',null,'管理分析笔记本'),h('p',null,'删除后可从回收站恢复，对话、源文件和导出文件都会保留。')),
          h('button',{'aria-label':'关闭笔记本管理',disabled:busy,onClick:onClose},'×')),
        error&&h('p',{role:'alert',className:'dsh-notebook-manager-error'},error),
        confirm?h('div',{className:'dsh-notebook-manager-confirm'},
          h('h3',null,`将「${confirm.title}」移到回收站？`),
          h('p',null,'这项会从分析列表中移除。Notebook 内容和对话记录会保留，恢复后可以继续使用。'),
          h('div',null,h('button',{'data-confirm-cancel':true,disabled:busy,onClick:()=>setConfirm(null)},'取消'),
            h('button',{className:'is-danger',disabled:busy,onClick:()=>void perform(onTrash,confirm)},busy?'正在处理…':'移到回收站'))):
        h(React.Fragment,null,
          h('div',{className:'dsh-notebook-manager-tools'},
            h('div',{role:'tablist','aria-label':'笔记本范围'},
              h('button',{role:'tab','aria-selected':tab==='active',disabled:busy,onClick:()=>setTab('active')},`笔记本 (${entries.active.length})`),
              h('button',{role:'tab','aria-selected':tab==='trash',disabled:busy,onClick:()=>setTab('trash')},`回收站 (${entries.trash.length})`)),
            h('input',{'aria-label':'搜索笔记本',placeholder:'搜索名称…',value:query,onChange:event=>setQuery(event.target.value)})),
          h('div',{className:'dsh-notebook-manager-list','aria-busy':loading},
            loading?h('p',{role:'status',className:'dsh-notebook-manager-empty'},'正在读取笔记本…'):
            list.length?list.map(row=>h('div',{className:'dsh-notebook-manager-row',key:key(row),'data-notebook-item':key(row)},
              h('div',null,h('strong',null,row.title),h('small',null,detail(row))),
              tab==='trash'?h('button',{disabled:busy,'aria-label':`恢复 ${row.title}`,onClick:()=>void perform(onRestore,row)},'恢复'):
              h('div',{className:'dsh-notebook-manager-row-actions'},h('button',{disabled:busy,'aria-label':`打开 ${row.title}`,onClick:()=>void onOpen(row)},'打开'),h('button',{className:'is-danger',disabled:busy,'aria-label':`删除 ${row.title}`,onClick:()=>setConfirm(row)},'删除')))):
            h('p',{className:'dsh-notebook-manager-empty'},query?'没有匹配的笔记本。':tab==='trash'?'回收站为空。':'还没有分析笔记本。'))),
        h('footer',null,tab==='trash'?'恢复会保留原来的笔记本和会话。':'运行中的分析或尚未保存的其他页面，会先提示处理后再删除。')));
  };
}
