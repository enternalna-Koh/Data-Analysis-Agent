import {createHash} from 'node:crypto';
import {nativeSessionHeader,observedSessionHeader,persistedSessionHeader} from '../../integrations/native-agent-identity.mjs';
import {readJsonBody} from '../../data-platform/service/http-body.mjs';

export const requireSemantic = (condition,message,code='SEMANTIC_SCOPE_MISMATCH',status=409) => {
  if(!condition)throw Object.assign(new Error(message),{code,status});
};
const samePath=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.replaceAll('\\','/').replace(/\/$/,'').toLowerCase()===b.replaceAll('\\','/').replace(/\/$/,'').toLowerCase();

/** Recheck trusted analysis bindings before any semantic tool reads or writes. */
async function assertAnalysisSource(adapter,scope){
  const pinned=scope.analysisSourceBinding;
  requireSemantic(pinned&&['connection','dataset'].includes(pinned.kind),'分析缺少可信的数据源绑定，请重新建立分析会话。','SEMANTIC_SCOPE_MISMATCH',403);
  const sourceMatches=source=>source?.kind===pinned.kind&&(pinned.kind==='connection'?source.connectionId===pinned.connectionId:source.datasetId===pinned.datasetId);
  const projectRead=adapter.listSemanticProjects(scope.workspaceId);
  if(pinned.kind==='connection'){
    const [projects,connections,catalog]=await Promise.all([projectRead,adapter.listConnections(scope.workspaceId),adapter.getConnectionSchema(scope.workspaceId,pinned.connectionId)]);
    const project=projects.find(p=>p.id===scope.semanticProjectId),connection=connections.find(c=>c.id===pinned.connectionId);
    requireSemantic(project&&project.workspaceId===scope.workspaceId&&sourceMatches(project.source),'分析项目的数据源绑定已变化，请在新分析会话处理新来源。','SEMANTIC_SCOPE_MISMATCH',403);
    requireSemantic(connection&&connection.workspaceId===scope.workspaceId&&connection.provider===pinned.provider&&(connection.revision??null)===pinned.connectionRevision,'分析数据库连接已变化，请在新分析会话重新选择数据。','SEMANTIC_SCOPE_MISMATCH',403);
    // The builtin catalog may represent a logical database (e.g. Chinook),
    // distinct from the PostgreSQL database used to store it. Compare the same
    // catalog identity captured by prepare, not connection.config.database.
    requireSemantic(typeof pinned.database==='string'&&pinned.database&&catalog.connectionId===pinned.connectionId&&catalog.database===pinned.database,'分析数据库范围已变化，当前语义任务不能读取另一数据库。','SEMANTIC_SCOPE_MISMATCH',403);
  }else{
    // Start currently selects the latest file version. Refuse a newer version
    // here instead of silently building it and only rejecting on publication.
    const [projects,schema]=await Promise.all([projectRead,adapter.getSchema(pinned.datasetId)]);
    const project=projects.find(p=>p.id===scope.semanticProjectId);
    requireSemantic(project&&project.workspaceId===scope.workspaceId&&sourceMatches(project.source),'分析项目的文件绑定已变化。','SEMANTIC_SCOPE_MISMATCH',403);
    requireSemantic(Number.isInteger(pinned.datasetVersion)&&pinned.datasetVersion>0&&schema.id===pinned.datasetId&&schema.workspaceId===scope.workspaceId&&schema.version===pinned.datasetVersion,'分析文件版本或归属已变化，请在新分析会话选择新版本。','SEMANTIC_SCOPE_MISMATCH',403);
  }
}

/** Public DSH metadata reads also support cold history after a host restart. */
export function createNativeSessionHeaderReader({sessions,sessionPersistence,sessionProjections,sessionQuery}) {
  return async id=>{
    requireSemantic(typeof id==='string'&&id.trim()&&id.length<=160,'需要有效的原生会话 ID。','SEMANTIC_SESSION_REQUIRED',400);
    const live=sessions.get(id);
    if(live)return nativeSessionHeader(live,sessionProjections);
    if(sessionQuery?.observeSession){
      const lease=await sessionQuery.observeSession(id,{projectionMode:'all'});
      try{return observedSessionHeader(lease);}finally{lease?.[Symbol.dispose]?.();}
    }
    const header=(await sessionPersistence.stat(id))?.header;
    if(!header||!sessionPersistence.open)return header;
    const handle=await sessionPersistence.open(id,'read');
    try{return persistedSessionHeader(header,(await handle.read()).events);}finally{await handle.close();}
  };
}

/** Native session metadata/current preset and persisted membership establish scope. */
export function createSemanticScope({adapter,project,readSessionHeader,resolveAnalysisScope}) {
  return async header=>{
    requireSemantic(header?.id&&header.cwd,'请在语义项目中打开模型助手会话。');
    const currentHeader=await readSessionHeader?.(header.id);
    requireSemantic(!currentHeader||currentHeader.id===header.id,'原生会话身份不一致。','SEMANTIC_SCOPE_MISMATCH',403);
    header=currentHeader??header;
    const workspace=await project(header.cwd);
    // An analysis handoff is narrower than an ordinary editor session binding;
    // a later editor association must never replace the pinned analysis source.
    const analysis=await resolveAnalysisScope?.({header,workspaceId:workspace.id});
    if(analysis){
      requireSemantic(analysis.workspaceId===workspace.id&&analysis.semanticProjectId&&analysis.ownerSessionId,'分析委派的持久化范围无效。','SEMANTIC_SCOPE_MISMATCH',403);
      if(analysis.ownerSessionId!==header.id){
        const owner=await readSessionHeader?.(analysis.ownerSessionId);
        requireSemantic(owner?.id===analysis.ownerSessionId&&samePath(owner.cwd,header.cwd),'分析父子会话工作区不一致。','SEMANTIC_SCOPE_MISMATCH',403);
      }
      await assertAnalysisSource(adapter,analysis);
      return {...analysis,sessionId:header.id};
    }
    const bindings=await adapter.listModelSessions(workspace.id);
    let current=header;const visited=new Set();
    while(current&&!visited.has(current.id)){
      visited.add(current.id);
      requireSemantic(!current.cwd||samePath(current.cwd,header.cwd),'父子会话工作区不一致。');
      const binding=bindings.find(row=>row.sessionId===current.id);
      if(binding){
        requireSemantic(binding.workspaceId===workspace.id,'语义项目工作区不一致。');
        return {workspaceId:workspace.id,semanticProjectId:binding.semanticProjectId,sessionId:header.id,ownerSessionId:binding.sessionId};
      }
      if(!current.parentSession)break;
      const bound=bindings.find(row=>row.sessionId===current.parentSession);
      if(bound){requireSemantic(bound.workspaceId===workspace.id,'语义项目工作区不一致。');return {workspaceId:workspace.id,semanticProjectId:bound.semanticProjectId,sessionId:header.id,ownerSessionId:bound.sessionId};}
      current=await readSessionHeader?.(current.parentSession);
    }
    throw Object.assign(new Error('当前会话尚未绑定语义项目；请从数据 → 语义项目中新建建模对话。'),{code:'SEMANTIC_SESSION_REQUIRED',status:403});
  };
}

/** Ephemeral editor snapshots; persisted native conversations remain owned by DSH. */
export function createEditorContexts({now=Date.now,ttlMs=120000}={}){
  const entries=new Map();
  const writeGrants=new Map();
  // A delegated team shares its active editor, including drafts opened in a child.
  const key=scope=>`${scope.workspaceId}:${scope.semanticProjectId}:${scope.ownerSessionId??scope.sessionId}`;
  const revoke=scope=>{for(const grantKey of writeGrants.keys())if(grantKey.startsWith(`${key(scope)}:`))writeGrants.delete(grantKey);};
  const read=scope=>{
    const value=entries.get(key(scope));
    if(!value)return null;
    return {...value,stale:now()-value.updatedAt>ttlMs};
  };
  return {
    read,
    authorizeModelEdit(scope,{modelId,expectedVersion,contextToken,confirmed}={}){
      const context=read(scope);
      requireSemantic(confirmed===true,'请明确确认目标模型及版本。','SEMANTIC_MODEL_AUTHORIZATION_REQUIRED',403);
      requireSemantic(context&&!context.stale&&context.contextToken===contextToken,'编辑器已变化，请重新核对授权。','SEMANTIC_CONTEXT_CONFLICT');
      requireSemantic(/^mdl_[a-f0-9]{32}$/.test(modelId??'')&&Number.isInteger(expectedVersion)&&expectedVersion>0,'授权需要有效模型及版本。','INVALID_EDITOR_CONTEXT',400);
      const grant={modelId,expectedVersion,contextToken,ownerSessionId:scope.ownerSessionId??scope.sessionId,expiresAt:now()+ttlMs};
      writeGrants.set(`${key(scope)}:${modelId}`,grant);return grant;
    },
    guardWriteTarget(scope,{modelId,expectedVersion}={}){
      // New analysis-owned models do not overwrite any existing file. Existing
      // targets require the active editor or a short-lived user UI grant.
      if(!modelId)return;
      const context=read(scope);
      requireSemantic(context&&!context.stale,'修改已有模型前，请打开目标模型，或在工作台授权修改该模型。','SEMANTIC_MODEL_AUTHORIZATION_REQUIRED',403);
      if(context.modelId===modelId){
        requireSemantic(expectedVersion===undefined||context.expectedVersion===expectedVersion,'编辑器模型版本与修改目标不同，请刷新后核对。','MODEL_VERSION_CONFLICT');
        return;
      }
      const grant=writeGrants.get(`${key(scope)}:${modelId}`);
      requireSemantic(grant&&grant.expiresAt>now()&&grant.contextToken===context.contextToken&&grant.expectedVersion===expectedVersion,'该模型不是当前编辑器目标；请先获得工作台授权，或打开目标模型后重试。','SEMANTIC_MODEL_AUTHORIZATION_REQUIRED',403);
    },
    set(scope,input){
      if(input===null){
        // A late clear from a previous child view cannot erase the new view.
        if(entries.get(key(scope))?.editorSessionId===scope.sessionId){entries.delete(key(scope));revoke(scope);}
        return null;
      }
      requireSemantic(input&&typeof input==='object'&&!Array.isArray(input),'编辑器上下文无效。','INVALID_EDITOR_CONTEXT',400);
      requireSemantic(typeof (input.text??'')==='string'&&(input.text??'').length<=100000,'编辑器文本超过限制。','INVALID_EDITOR_CONTEXT',400);
      requireSemantic(input.modelId==null||typeof input.modelId==='string'&&/^mdl_[a-f0-9]{32}$/.test(input.modelId),'模型 ID 无效。','INVALID_EDITOR_CONTEXT',400);
      requireSemantic(input.expectedVersion==null||Number.isInteger(input.expectedVersion)&&input.expectedVersion>0,'模型版本无效。','INVALID_EDITOR_CONTEXT',400);
      requireSemantic(input.workflowRunId==null||/^sem_[a-f0-9]{32}$/.test(input.workflowRunId),'候选任务 ID 无效。','INVALID_EDITOR_CONTEXT',400);
      const context={workflowRunId:input.workflowRunId??null,workflowRevision:input.workflowRevision??null,modelId:input.modelId??null,expectedVersion:input.expectedVersion??null,draftId:input.draftId??null,dirty:input.dirty===true,text:input.text??'',editorMode:input.editorMode==='create'?'create':'yaml',creationDraft:input.creationDraft??null,semanticProjectName:String(input.semanticProjectName??'').slice(0,120)};
      const contextToken=createHash('sha256').update(JSON.stringify({...scope,...context})).digest('hex');
      if(entries.get(key(scope))?.contextToken!==contextToken)revoke(scope);
      const entry={...context,contextToken,editorSessionId:scope.sessionId,updatedAt:now()};entries.set(key(scope),entry);return entry;
    },
    guard(scope,{modelId,contextToken,createNew=false,publicationRunId}={}){
      const context=read(scope);
      if(!context)return;
      requireSemantic(!context.stale,'编辑器上下文已过期，请返回模型界面并重新读取 semantic_context。','SEMANTIC_CONTEXT_STALE');
      requireSemantic(contextToken===context.contextToken,'编辑器已变化，请重新读取 semantic_context 后调整本次修改。','SEMANTIC_CONTEXT_CONFLICT');
      if(publicationRunId&&context.workflowRunId===publicationRunId)requireSemantic(!context.dirty,'当前候选有未应用的编辑，请先完成修订再发布。','SEMANTIC_DIRTY_DRAFT');
      // Publishing a separate model must not discard or block an unrelated local draft.
      // The UI keeps dirty entries when catalog updates arrive.
      if(!createNew&&modelId===context.modelId)requireSemantic(!context.dirty,'当前模型有未保存草稿；请先保存或处理草稿，Agent 不会覆盖它。','SEMANTIC_DIRTY_DRAFT');
    },
    dispose(){entries.clear();writeGrants.clear();}
  };
}

export function createEditorContextHttp({reject,scopeForHeader,readSessionHeader,contexts,adapter}){
  return async(req,res)=>{
    const reply=(status,value)=>{res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify(value));};
    const rejected=reject(req);if(rejected)return reply(rejected,{ok:false,error:{code:'UNAUTHORIZED',message:'请通过当前网站访问。'}});
    try{
      requireSemantic(req.method==='POST','仅支持 POST。','METHOD_NOT_ALLOWED',405);
      const body=await readJsonBody(req,150000),header=await readSessionHeader(body.sessionId);
      requireSemantic(header,'DSH 会话尚未就绪。','SEMANTIC_SESSION_REQUIRED',409);
      const scope=await scopeForHeader(header);
      requireSemantic(body.workspaceId===scope.workspaceId&&body.semanticProjectId===scope.semanticProjectId,'编辑器与原生会话不属于同一语义项目。');
      if(body.action==='authorize-model-edit'){
        const model=await adapter.getModel(scope.workspaceId,body.modelId);
        requireSemantic(model.semanticProjectId===scope.semanticProjectId,'模型不属于当前语义项目。','SEMANTIC_SCOPE_MISMATCH',403);
        requireSemantic(model.version===body.expectedVersion,'目标模型版本已变化，请重新核对。','MODEL_VERSION_CONFLICT');
        return reply(200,{ok:true,value:contexts.authorizeModelEdit(scope,body)});
      }
      requireSemantic(body.action===undefined,'未知的编辑器操作。','INVALID_EDITOR_CONTEXT',400);
      if(body.context?.modelId){const model=await adapter.getModel(scope.workspaceId,body.context.modelId);requireSemantic(model.semanticProjectId===scope.semanticProjectId,'模型不属于当前语义项目。');}
      const value=contexts.set(scope,body.context);return reply(200,{ok:true,value:value?{contextToken:value.contextToken,updatedAt:value.updatedAt}:null});
    }catch(error){return reply(error.status??400,{ok:false,error:{code:error.code??'INVALID_EDITOR_CONTEXT',message:error.message}});}
  };
}
