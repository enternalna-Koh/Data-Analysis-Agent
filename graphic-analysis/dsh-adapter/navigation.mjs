import {createConversationApi,sessionInScope,sameWorkspace} from './conversation-scope.mjs';
import {createTabNavigation} from './tab-navigation.mjs';

/** Only public DSH navigation/session/workspace interfaces are used here. */
export function analysisSessionOwner(list,sessionId){
  const seen=new Set();
  while(sessionId&&!seen.has(sessionId)){
    seen.add(sessionId);const session=list.byId[sessionId];
    if(session?.origin!=='subagent'||!session.parentId)break;
    sessionId=session.parentId;
  }
  return sessionId;
}

export function createNotebookTrashApi(request=fetch){
  const call=async(method,projectId)=>{
    const response=await request('/api/briefer/v1/rpc',{method:'POST',credentials:'same-origin',signal:AbortSignal.timeout(30000),headers:{'content-type':'application/json'},body:JSON.stringify({method,args:{projectId}})});
    const body=await response.json();
    if(!response.ok||!body.ok)throw new Error(body.error?.message??'无法读取笔记本回收站');
    return body.value;
  };
  return {list:projectId=>call('trash.list',projectId),bindings:projectId=>call('session.notebooks',projectId)};
}

export function createDshNavigation({sessions,workspaces,remote,layout},api=createConversationApi(),notebookTrash=createNotebookTrashApi(),tab=createTabNavigation()){
  const catalog=sessions.catalog??sessions.list,listeners=new Set();
  let project,workspaceId,semanticProject=null,generation=0,connectionGeneration=0,readVersion=0,trashVersion=0,inFlight,inFlightKey,refreshing,disposed=false;
  const replaced=()=>new DOMException('Navigation replaced','AbortError');
  let bindings=new Map(),knownIds=new Set(),trashedIds=new Set(),activeNotebookSessions=new Set(),state={projectId:null,semanticProjectId:null,ready:false,error:''};
  const key=()=>semanticProject?`model-conversation:${project.id}:${semanticProject.id}`:`analysis-conversation:${project.id}`;
  const publish=patch=>{state={...state,...patch};sessions.setFilter?.((list,id)=>state.ready&&allowed(list,id));for(const listener of listeners)listener();};
  const allowed=(list,id)=>!!project&&(!!semanticProject||!trashedIds.has(analysisSessionOwner(list,id)))&&sessionInScope(list,id,{workspace:project.workspace,semanticProjectId:semanticProject?.id??null,bindings,knownIds});
  const remember=id=>{if(!project||!state.ready)return;const list=catalog.getSnapshot(),owner=analysisSessionOwner(list,id);if(owner&&allowed(list,owner))tab.rememberSession(key(),owner);};
  const open=id=>{if(!state.ready||!allowed(catalog.getSnapshot(),id))throw new Error('此会话不属于当前项目或其笔记本已移入回收站');sessions.open(id);remember(id);};
  const analysisPreset=s=>!!s?.projectionValues?.agentPreset&&(['data-analyst','notebook-workflow','briefer-analyst','gw-visualizer'].includes(s.projectionValues.agentPreset)||localStorage.getItem(`analysis-chosen-preset:${s.id}`)===s.projectionValues.agentPreset);
  const findSession=(list,preferred=[],onlyBound=false)=>[...preferred,...(list.ids??Object.keys(list.byId))].find(id=>id&&allowed(list,id)&&list.byId[id]?.origin!=='subagent'&&(semanticProject||analysisPreset(list.byId[id]))&&(semanticProject||activeNotebookSessions.has(id)||(!onlyBound&&preferred.includes(id))));
  const setTrashedSessions=(ids,{projectId=project?.id,activeSessionIds}={})=>{
    if(!project||projectId!==project.id||disposed)return false;
    const current=sessions.list.getSnapshot().current,list=catalog.getSnapshot();
    trashedIds=new Set(ids.filter(id=>typeof id==='string'&&id));trashVersion++;
    if(activeSessionIds)activeNotebookSessions=new Set(activeSessionIds);
    publish({});
    if(!semanticProject&&state.ready&&current&&!allowed(list,current)){
      const next=findSession(list,[tab.session(key())],true);
      if(next)open(next);else sessions.clear();
    }
    return true;
  };
  const createAnalyst=async(id)=>{
    const sessionId=await sessions.create({workspaceId:id});
    const result=await remote.agentPresets.select(sessionId,'data-analyst');
    if(!result.ok)throw new Error(result.error.message);
    knownIds.add(sessionId);await sessions.refresh();return sessionId;
  };
  const loadBindings=async(ownProject)=>{
    // Later native arrivals stay hidden until another authoritative membership read.
    const own=generation,read=++readVersion,trashRead=trashVersion,includeTrash=!semanticProject,ids=Object.keys(catalog.getSnapshot().byId);
    const [rows,trash,notebooks]=await Promise.all([api.list(ownProject.id),includeTrash?notebookTrash.list(ownProject.id):null,includeTrash?notebookTrash.bindings(ownProject.id):null]);
    if(project?.id!==ownProject.id||own!==generation||read!==readVersion||disposed)return;
    bindings=new Map(rows.map(row=>[row.sessionId,row]));knownIds=new Set(ids);
    if(includeTrash&&trashRead===trashVersion){
      if(!Array.isArray(trash)||!Array.isArray(notebooks))throw new Error('笔记本回收站响应无效');
      const ids=trash.flatMap(row=>[...(row.sessionIds??[]),row.sessionId].filter(Boolean));
      setTrashedSessions(ids,{projectId:ownProject.id,activeSessionIds:notebooks.filter(row=>!ids.includes(row.sessionId)&&!row.deletedAt).map(row=>row.sessionId)});
    }
  };
  const createModel=async(ownProject,ownScope)=>{
    const pendingKey=`model-conversation-pending:${ownProject.id}:${ownScope.id}`;
    const operationId=localStorage.getItem(pendingKey)||crypto.randomUUID();
    localStorage.setItem(pendingKey,operationId);
    const binding=await api.create(ownProject.id,ownScope.id,operationId);
    if(binding.semanticProjectId!==ownScope.id||binding.workspaceId!==ownProject.id)throw new Error('会话归属与当前项目不一致');
    if(project?.id===ownProject.id){readVersion++;bindings.set(binding.sessionId,binding);knownIds.add(binding.sessionId);}
    await sessions.refresh();localStorage.removeItem(pendingKey);
    return binding.sessionId;
  };
  async function activate(scope,{preferredSessionId}={}){
    if(!project||!workspaceId)throw new Error('分析工作区尚未就绪');
    const own=++generation,ownProject=project;
    const previous=sessions.list.getSnapshot().current;
    remember(previous);semanticProject=scope;
    publish({projectId:project.id,semanticProjectId:scope?.id??null,ready:false,error:''});sessions.clear();
    try{
      await loadBindings(ownProject);
      if(own!==generation||disposed)throw replaced();
      const list=catalog.getSnapshot(),saved=tab.session(key());
      if(preferredSessionId&&(!allowed(list,preferredSessionId)||list.byId[preferredSessionId]?.origin==='subagent'||!activeNotebookSessions.has(preferredSessionId)))throw new Error('链接中的会话不属于当前工作区的有效笔记本');
      let id=preferredSessionId??findSession(list,[saved,previous]);
      // Merely opening an empty analysis workspace must not create a Notebook.
      if(!id&&scope)id=await createModel(ownProject,scope);
      if(own!==generation||disposed)throw replaced();
      publish({ready:true});if(id)open(id);else sessions.clear();void refreshUnknown();return id;
    }catch(e){if(own===generation&&!disposed)publish({ready:false,error:e.message});throw e;}
  }
  async function refreshUnknown(){
    if(disposed||!project||!state.ready||refreshing)return;
    if(Object.keys(catalog.getSnapshot().byId).every(id=>knownIds.has(id)))return;
    const own=generation,ownProject=project;
    refreshing=(async()=>{try{
      await loadBindings(ownProject);if(own===generation&&!disposed)publish({});
    }catch(e){if(own===generation&&!disposed){sessions.clear();publish({ready:false,error:e.message});}}
    finally{refreshing=null;if(own===generation&&!disposed&&state.ready)void refreshUnknown();}})();
    await refreshing;
  }
  const unsubscribe=catalog.subscribe?.(()=>void refreshUnknown());
  return {
    subscribe:listener=>{listeners.add(listener);return()=>listeners.delete(listener);},
    getSnapshot:()=>state,
    setTrashedSessions,
    async connectProject(next,{sessionId}={}){
      const pendingKey=`${next.id}:${sessionId??''}`;
      if(project?.id===next.id&&inFlight&&inFlightKey===pendingKey)return inFlight;
      if(project?.id!==next.id){generation++;semanticProject=null;bindings=new Map();knownIds=new Set();trashedIds=new Set();activeNotebookSessions=new Set();trashVersion++;}
      project=next;const own=++generation,connection=++connectionGeneration;
      publish({projectId:next.id,semanticProjectId:semanticProject?.id??null,ready:false,error:''});
      const pending=(async()=>{
        const workspace=workspaces.list.getSnapshot().items.find(w=>sameWorkspace(w.path,next.workspace))??await workspaces.create({path:next.workspace});
        if(own!==generation||disposed)throw replaced();
        const selectedWorkspace=workspace.workspaceId;workspaceId=selectedWorkspace;
        // A deep link may arrive before the native sidebar's first catalog load.
        if(sessionId){await sessions.refresh();if(own!==generation||disposed)throw replaced();}
        const selectedSession=await activate(semanticProject,{preferredSessionId:sessionId});
        if(connection!==connectionGeneration||project?.id!==next.id||disposed)throw replaced();
        return {sessionId:selectedSession,projectId:next.id,workspaceId:selectedWorkspace};
      })();
      inFlight=pending;inFlightKey=pendingKey;
      try{return await pending;}finally{if(inFlight===pending){inFlight=null;inFlightKey=null;}}
    },
    setModelProject(scope){if((semanticProject?.id??null)===(scope?.id??null)&&state.ready)return Promise.resolve();return activate(scope);},
    retry:()=>activate(semanticProject),
    remember,
    async newAnalysis(id=workspaceId,{beforeOpen}={}){
      if(!project||!state.ready)throw new Error('会话范围尚未就绪');
      const own=generation,ownProject=project,ownScope=semanticProject;
      const sessionId=ownScope?await createModel(ownProject,ownScope):await createAnalyst(id);
      if(beforeOpen)await beforeOpen(sessionId);
      if(own===generation&&!disposed){publish({});open(sessionId);}return sessionId;
    },
    current(){const id=sessions.list.getSnapshot().current;if(!state.ready||!id||!allowed(catalog.getSnapshot(),id))throw new Error('当前项目会话尚未就绪');return id;},
    home(){generation++;connectionGeneration++;remember(sessions.list.getSnapshot().current);sessions.clear();layout.selectPanel(null);},
    bot(){generation++;connectionGeneration++;remember(sessions.list.getSnapshot().current);sessions.clear();layout.selectPanel('botharness');},
    async select(id){
      const own=generation;if(!project||!state.ready)throw new Error('会话范围尚未就绪');
      await loadBindings(project);if(own!==generation||disposed)return;
      publish({});open(id);
    },
    dispose(){disposed=true;generation++;connectionGeneration++;unsubscribe?.();listeners.clear();sessions.setNewConversationHandler?.(null);}
  };
}
