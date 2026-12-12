import { randomUUID, createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { check, validate, capabilities, BrieferError } from '../contracts/index.mjs';
import { PublicationStore } from '../result-bridge/provenance.mjs';
import {readCompleteOutput,resolveBinding,createGwConfig,nativeConnection,checkOutputBinding} from './notebook-workflow.mjs';
import {ProjectFiles} from './project-files.mjs';
import {discoverData} from './data-discovery.mjs';
import {SessionNotebooks} from './session-notebooks.mjs';
import {SessionTrash} from './session-trash.mjs';
import {semanticHandoff,isSourcePreview} from './semantic-handoff.mjs';
import {sharedDatasetInputCode} from '../../integrations/briefer-extensions/python-output-contract.js';
import {verifyAnalysis} from './analysis-delivery.mjs';
import {observeDeliveryState,projectDeliveryStatus,deliveryStatusIdentity} from './delivery-status.mjs';
import {analysisStageMethods,checkAnalysisPreparation} from './analysis-preparation.mjs';
import {FileAnalysisBindings} from './file-analysis-bindings.mjs';
import {prepareFileAnalysis,checkFileAnalysisStage} from './file-analysis.mjs';
import {fileDatabaseImport} from './file-database-import.mjs';
import {fileImportMethods} from '../contracts/file-import.mjs';
const childOperation=(operationId,kind)=>`${kind}:${createHash('sha256').update(operationId).digest('hex')}`;

export class BrieferService {
  constructor({ adapter, analysis, shared, draftPath, sessionOwner, analysisTurn, analysisStageIdentity, sessionLifecycleGuard, semanticRequests, notebookAi, prepareTimeoutMs = 10000 }) {
    Object.assign(this, { adapter, analysis, shared, draftPath, sessionOwner, analysisTurn, analysisStageIdentity, sessionLifecycleGuard, semanticRequests, notebookAi, prepareTimeoutMs });
    this.charts=analysis.notebookCharts??analysis.engine;
    this.views = new Map(); this.listeners = new Set(); this.barriers = new Map(); this.persisting = Promise.resolve();
    this.publications = new PublicationStore(`${dirname(draftPath)}/publications`);
    this.projectFiles = new ProjectFiles({adapter,shared});
    this.notebooks = new SessionNotebooks(join(dirname(draftPath),'session-notebooks.json'));
    this.fileAnalyses = new FileAnalysisBindings(join(dirname(draftPath),'file-analysis-bindings.json'));
    this.sessionTrash = new SessionTrash(join(dirname(draftPath),'session-trash.json'));
    this.sessionLocks=new Map();
    this.toolTimings=new Map();
    this.analysisTurns=new Map();
  }
  async initialize() {
    await this.notebooks.initialize();
    await this.fileAnalyses.initialize();
    await this.sessionTrash.initialize();
    await this.notebookAi?.initialize?.();
    const stored = JSON.parse(await readFile(this.draftPath, 'utf8').catch(e => { if (e.code === 'ENOENT') return '[]'; throw e; }));
    for (const view of stored) this.views.set(view.id, { ...view, online:false });
  }
  async persist() {
    const text = JSON.stringify([...this.views.values()].filter(v => v.dirty));
    const next = this.persisting.catch(() => {}).then(async () => { await mkdir(dirname(this.draftPath), {recursive:true}); const temp = `${this.draftPath}.${randomUUID()}.tmp`; await writeFile(temp,text); await rename(temp,this.draftPath); });
    this.persisting = next; await next;
  }
  subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(type, args) { for (const fn of this.listeners) { try { fn({type,...args}); } catch {} } }
  online(v) { return v.online && Date.now()-v.lastSeen < 30000; }
  publicViews(projectId) { return [...this.views.values()].filter(v => v.projectId === projectId).map(({token,...v}) => ({...v,online:this.online(v),stale:!this.online(v)})); }
  async sharedCatalog(method, projectId, requestedWorkspace) {
    const workspaceId = requestedWorkspace ?? projectId;
    check(workspaceId === projectId || workspaceId === 'default', 'DATASET_SCOPE_MISMATCH', '只能访问当前工作区或公共示例数据。', {}, 403);
    const own = await this.shared[method](workspaceId);
    if (workspaceId === 'default') return own;
    const global = await this.shared[method]('default');
    const ids = new Set(own.map(item => item.id));
    return [...own, ...global.filter(item => !ids.has(item.id))];
  }
  async sharedSchema(projectId, datasetId, datasetVersion) {
    const schema = await this.shared.getSchema(datasetId, datasetVersion);
    check(schema.workspaceId === projectId || schema.workspaceId === 'default', 'DATASET_SCOPE_MISMATCH', '数据集不属于当前工作区。', {}, 403);
    return schema;
  }
  view(args) { const v=this.views.get(args.viewId); check(v && v.token === args.viewToken && v.projectId === args.projectId,'VIEW_NOT_FOUND','笔记本面板连接已失效',{},409); return v; }
  async sessionExclusive(projectId,sessionId,fn){
    const key=`${projectId}:${sessionId}`,next=(this.sessionLocks.get(key)??Promise.resolve()).catch(()=>{}).then(fn);
    this.sessionLocks.set(key,next);
    try{return await next;}finally{if(this.sessionLocks.get(key)===next)this.sessionLocks.delete(key);}
  }
  checkSessionAvailable(projectId,sessionId){
    const state=this.sessionTrash.state(projectId,sessionId);
    check(!state.deletedAt,'NOTEBOOK_TRASHED','此分析会话已移入回收站，请先恢复后再打开。',{sessionId,documentId:null,deletedAt:state.deletedAt},409);
  }
  lifecycleItem(projectId,value){
    if(value.kind==='session')return value;
    const sessionIds=this.notebooks.list(projectId).filter(row=>row.documentId===value.documentId).map(row=>row.sessionId);
    return {...value,kind:'notebook',sessionId:sessionIds[0]??null,sessionIds};
  }
  async documentLifecycle(method,args,project,options){
    const binding=args.sessionId?this.notebooks.get(project.id,args.sessionId):null;
    if(binding)check(binding.documentId===args.documentId,'SESSION_NOTEBOOK_CONFLICT','一个会话只能操作自己的 Notebook。',{},409);
    if(method!=='trash.state'){
      const owners=this.notebooks.list(project.id).filter(row=>row.documentId===args.documentId).map(row=>row.sessionId);
      for(const sessionId of new Set([...owners,...(args.sessionId?[args.sessionId]:[])]))await this.sessionLifecycleGuard?.(project,sessionId,{signal:options.signal});
      // Unlike a native draft submission, deleting/restoring must not exclude
      // an initiating panel's own pending edits from the protection barrier.
      if(args.viewId){const view=this.view(args);check(view.documentId===args.documentId,'VIEW_DOCUMENT_MISMATCH','请打开对应 Notebook 后再操作。',{},409);check(!view.dirty,'DRAFT_CONFLICT','请先保存当前面板的草稿再移入回收站或恢复。',{},409);}
      await this.prepare(args);
      for(const sessionId of new Set([...owners,...(args.sessionId?[args.sessionId]:[])]))await this.sessionLifecycleGuard?.(project,sessionId,{signal:options.signal});
    }
    const {viewId,viewToken,sessionId,...wire}=args;
    const result=await this.adapter.call(method,{...wire,projectName:project.name},options);
    if(method!=='trash.state')this.emit('changed',{projectId:project.id,documentId:args.documentId});
    return this.lifecycleItem(project.id,result);
  }
  async prepare(args) {
    const key = `${args.projectId}:${args.documentId}`;
    if(args.viewId && this.barriers.get(key)?.pending.has(this.view(args).id))return;
    check(!this.barriers.has(key),'DOCUMENT_BUSY','另一个操作正在同步笔记本草稿',{},409);
    const relevant=[...this.views.values()].filter(v => v.projectId===args.projectId && v.documentId===args.documentId);
    check(!relevant.some(v => v.dirty && !this.online(v)),'DRAFT_CONFLICT','有离线面板保留未保存编辑，请恢复该面板并保存',{},409);
    const source=args.viewId?this.view(args):null;
    const waiting=relevant.filter(v => this.online(v) && v!==source);
    if(!waiting.length)return;
    let settle;const done=new Promise(resolve=>{settle=resolve;});
    const barrier={id:randomUUID(),projectId:args.projectId,documentId:args.documentId,pending:new Set(waiting.map(v=>v.id)),settle};
    this.barriers.set(key,barrier);
    const timer=setTimeout(()=>settle({ok:false,message:'面板未确认草稿已保存，请检查笔记本后重试'}),this.prepareTimeoutMs);
    this.emit('prepare',{projectId:args.projectId,documentId:args.documentId,barrierId:barrier.id,viewIds:waiting.map(v=>v.id)});
    try{const result=await done;check(result.ok,'DRAFT_CONFLICT',result.message||'笔记本草稿存在冲突',{},409);}
    finally{clearTimeout(timer);this.barriers.delete(key);this.emit('release',{projectId:args.projectId,barrierId:barrier.id});}
  }
  async call(method, args = {}, options = {}) {
    validate(method,args);
    if(method==='capabilities')return capabilities();
    if(method==='project.create'){
      check(this.analysis.project,'PROJECT_CREATION_UNAVAILABLE','当前服务未配置项目创建',{},503);
      const operation=createHash('sha256').update(args.operationId).digest('hex').slice(0,24);
      const workspace=join(dirname(this.draftPath),'projects',operation,args.title.trim());
      await mkdir(workspace,{recursive:true});return this.analysis.project(workspace);
    }
    const projects=await this.analysis.call('projects',{});
    const project=projects.find(p=>p.id===args.projectId);
    check(project,'PROJECT_NOT_FOUND','找不到分析项目',{},404);
    if(args.viewId&&method!=='view.register'){
      const view=this.view(args);
      check(!args.sessionId||!view.sessionId||args.sessionId===view.sessionId,'SESSION_SCOPE_MISMATCH','面板所属会话不匹配',{},409);
      if(view.sessionId)args={...args,sessionId:view.sessionId};
    }
    if(args.sessionId&&this.sessionOwner)args={...args,sessionId:await this.sessionOwner(project,args.sessionId,options.signal)};
    if(method==='rename'&&options.requireSessionNotebook){
      const binding=args.sessionId&&this.notebooks.get(project.id,args.sessionId);
      check(binding,'SESSION_NOTEBOOK_REQUIRED','当前会话尚未绑定 Notebook，请先打开当前会话的笔记本。',{},409);
      check(binding.documentId===args.documentId,'SESSION_NOTEBOOK_CONFLICT','只能修改当前会话 Notebook 的标题，请切换到目标笔记本的会话。',{},409);
    }
    // Lifecycle requests are resolved before ensure: deleting an empty DSH
    // session must never create a Notebook merely to put it in the trash.
    if(method==='trash.list'){
      const documents=await this.adapter.call('trash.list',{projectId:project.id,projectName:project.name},options);
      return [...documents.map(row=>this.lifecycleItem(project.id,row)),...this.sessionTrash.list(project.id)].sort((a,b)=>b.deletedAt.localeCompare(a.deletedAt));
    }
    if(['session.trash','session.restore'].includes(method))return this.sessionExclusive(project.id,args.sessionId,async()=>{
      const binding=this.notebooks.get(project.id,args.sessionId);
      if(binding)return this.documentLifecycle(method==='session.trash'?'trash':'restore',{...args,documentId:binding.documentId},project,options);
      await this.sessionLifecycleGuard?.(project,args.sessionId,{signal:options.signal});
      const result=await this.sessionTrash.change(method,args);
      this.emit('changed',{projectId:project.id,sessionId:args.sessionId});return result;
    });
    if(method==='trash.state'&&args.sessionId&&!args.documentId){
      const binding=this.notebooks.get(project.id,args.sessionId);
      return binding?this.documentLifecycle(method,{...args,documentId:binding.documentId},project,options):this.sessionTrash.state(project.id,args.sessionId,args.title);
    }
    if(['trash','restore','trash.state'].includes(method))return this.documentLifecycle(method,args,project,options);
    if(args.sessionId&&!['view.close','view.ack','view.report'].includes(method))this.checkSessionAvailable(project.id,args.sessionId);
    if(fileImportMethods.has(method))return fileDatabaseImport(this,method,args,project,options);
    const ensure=(extra={})=>this.sessionExclusive(project.id,args.sessionId,async()=>{
      this.checkSessionAvailable(project.id,args.sessionId);
      return this.notebooks.ensure({projectId:project.id,sessionId:args.sessionId,...extra},
        input=>this.adapter.call('create',{projectId:project.id,projectName:project.name,...input},options),
        documentId=>this.adapter.call('read',{projectId:project.id,documentId},options));
    });
    if(method==='session.notebooks'){
      const deleted=await this.adapter.call('trash.list',{projectId:project.id,projectName:project.name},options);
      const byId=new Map(deleted.map(row=>[row.documentId,row.deletedAt]));
      return this.notebooks.list(project.id).map(row=>({...row,deletedAt:byId.get(row.documentId)??null}));
    }
    if(method==='session.notebook'){
      const binding=await ensure({documentId:args.documentId,title:args.title,requireAvailable:true});
      this.emit('session-notebook',{...binding});return binding;
    }
    if(args.sessionId){
      if(method==='create'){
        const binding=await ensure({title:args.title,requireAvailable:true});
        let value=await this.adapter.call('read',{projectId:project.id,documentId:binding.documentId},options);
        // The UI creates an empty document with the conversation. Let the first
        // explicit Agent creation name that empty placeholder, but never rename
        // an existing analysis or overwrite an intervening user edit.
        if(value.title==='未命名分析'&&value.blocks?.length===0&&args.title!==value.title){
          value=await this.call('rename',{...args,documentId:binding.documentId,expectedRevision:value.revision,operationId:childOperation(args.operationId,'session-title')},options);
        }
        this.emit('session-notebook',binding);return {...value,sessionId:args.sessionId};
      }
      if(args.documentId&&!['view.close','view.ack','view.report'].includes(method))await ensure({documentId:args.documentId});
      if(args.documentId&&['view.close','view.ack','view.report'].includes(method)){const binding=this.notebooks.get(project.id,args.sessionId);check(!binding||binding.documentId===args.documentId,'SESSION_NOTEBOOK_CONFLICT','面板所属 Notebook 不匹配',{},409);}
      const binding=this.notebooks.get(project.id,args.sessionId);
      if(method==='documents')return binding?(await this.adapter.call('documents',{projectId:project.id},options)).filter(d=>d.documentId===binding.documentId):[];
      if(['state','discover'].includes(method)&&binding&&!args.documentId)args={...args,documentId:binding.documentId};
    }
    if(method==='analysis.verify')return verifyAnalysis(this,{...args,projectId:project.id},options);
    if(method==='file.prepare'||method==='semantic.prepare')return this.fileAnalyses.exclusive(project.id,args.sessionId,args.documentId,async()=>{
      if(method==='file.prepare')return prepareFileAnalysis(this,{...args,projectId:project.id},options);
      check(!this.fileAnalyses.get(project.id,args.sessionId,args.documentId),'ANALYSIS_MODE_CONFLICT','当前 Notebook 已绑定项目文件分析；数据库建模请使用独立会话。',{},409);
      return semanticHandoff(this,method,{...args,projectId:project.id},options);
    });
    if(method.startsWith('semantic.'))return semanticHandoff(this,method,{...args,projectId:project.id},options);
    if(method==='discover')return discoverData(this,{...args,projectId:project.id},options);
    if(method==='view.register') {
      const prior=args.viewId&&this.views.get(args.viewId);
      check(!prior || prior.projectId===args.projectId,'VIEW_SCOPE_CONFLICT','面板所属项目不匹配',{},409);
      check(!prior?.dirty||prior.documentId===args.documentId,'VIEW_DOCUMENT_MISMATCH','旧面板仍保留另一份笔记本的草稿，请打开对应笔记本恢复。',{},409);
      if(args.recoverOffline===true&&prior){
        const legacyOwner=!prior.sessionId&&args.sessionId&&this.notebooks.get(project.id,args.sessionId)?.documentId===prior.documentId;
        check((prior.sessionId??null)===(args.sessionId??null)||legacyOwner,'SESSION_SCOPE_MISMATCH','旧面板所属会话不匹配，请回到对应会话恢复。',{},409);
        check(prior.documentId===(args.documentId??null),'VIEW_DOCUMENT_MISMATCH','请打开旧面板对应的笔记本后恢复。',{},409);
        // No await between this check and the token rotation below: a legacy
        // page without a browser lock must not be reclaimed while it is active.
        check(!this.online(prior),'VIEW_LEGACY_ACTIVE',prior.dirty?'旧页面仍有未保存草稿，请先在原页面保存或关闭。若已关闭，请等待 30 秒后重试恢复；草稿和恢复指针均已保留。':'旧页面仍在使用此连接，新页面需要独立连接。',{dirty:prior.dirty,documentId:prior.documentId,retryAfterMs:Math.max(0,30000-(Date.now()-prior.lastSeen))},409);
      }
      // A remount owns a new lease so a late close/report from the old runtime
      // cannot delete or overwrite the newly registered view.
      const value={id:prior?.id??randomUUID(),token:randomUUID(),projectId:args.projectId,documentId:args.documentId??null,sessionId:args.sessionId??null,dirty:prior?.dirty??false,displayedRevision:null,lastSeen:Date.now(),online:true};
      this.views.set(value.id,value);await this.persist();return {viewId:value.id,viewToken:value.token};
    }
    if(method==='view.report') {
      const view=this.view(args);
      if(view.documentId!==args.documentId)check(!view.dirty,'DRAFT_CONFLICT','先保存当前笔记本草稿再切换',{},409);
      Object.assign(view,{documentId:args.documentId??null,dirty:!!args.dirty,displayedRevision:args.displayedRevision??null,mode:args.mode==='saved_version'?'saved_version':'editing',lastSeen:Date.now(),online:true});await this.persist();return {reported:true};
    }
    if(method==='view.close'){const view=this.view(args);view.online=false;if(!view.dirty)this.views.delete(view.id);await this.persist();return {closed:true};}
    if(method==='view.ack') {
      const view=this.view(args),barrier=[...this.barriers.values()].find(b=>b.id===args.barrierId);
      if(barrier?.pending.has(view.id)){if(!args.ok||view.dirty)barrier.settle({ok:false,message:args.message});else{barrier.pending.delete(view.id);if(!barrier.pending.size)barrier.settle({ok:true});}}return {received:true};
    }
    if(method==='project_files'){
      check(this.projectFiles.enabled,'PROJECT_FILES_UNAVAILABLE','项目文件服务尚未配置',{},503);
      return {projectId:project.id,files:await this.projectFiles.synchronize(project.id)};
    }
    if(method==='open'){await this.adapter.call('read',{projectId:project.id,documentId:args.documentId},options);await this.projectFiles.synchronize(project.id);const sessionId=args.sessionId??this.notebooks.list(project.id).find(row=>row.documentId===args.documentId)?.sessionId;this.emit('open',{projectId:project.id,documentId:args.documentId,...(sessionId?{sessionId}:{})});return {viewStatus:'requested',documentId:args.documentId};}
    // A panel submits its own draft against an exact server revision. Requiring
    // every other panel to flush first can deadlock two manual saves, including
    // when one panel is offline. The native adapter serializes, validates and
    // merges this update; competing or stale revisions still fail there. Agent
    // mutations continue to prepare all panels, and no other draft is cleared.
    let panelSync=false;
    if(method==='native.sync'&&args.viewId){
      const view=this.view(args);
      check(view.documentId===args.documentId,'VIEW_DOCUMENT_MISMATCH','请在当前面板打开对应笔记本后保存草稿。',{},409);
      panelSync=true;
    }
    if(!panelSync&&['write','gw.write','presentation.write','gw.materialize','run','rename','import_dataset','import_shared_dataset','import_model','native.sync','native.publish'].includes(method)) await this.prepare(args);
    if(['create','write','run','native.read','native.sync'].includes(method))await this.projectFiles.synchronize(project.id);
    const {viewId,viewToken,sessionId,...wire}=args;
    wire.projectName=project.name;
    if(method==='native.context'||method==='sources'){
      const value=await this.adapter.call(method,wire,options);
      const connections=await this.connectionCatalog(project.id);
      if(method==='native.context'){
        const binding=sessionId?this.notebooks.get(project.id,sessionId):null;
        const row=sessionId?this.semanticRequests?.list(project.id,sessionId,binding?.documentId).at(-1):null;
        const observation=row?await observeDeliveryState(this,[row],{projectId:project.id,documentId:binding?.documentId},options):null;
        const currentRequest=binding?await this.currentRequestFor(project,sessionId,options):null;
        const notebookAi = this.notebookAi ? await this.notebookAi.publicConfig() : { available: false };
        return {...value,documents:sessionId?value.documents.filter(d=>d.id===binding?.documentId):value.documents,dataSources:[...value.dataSources,...connections.map(({connection,workspaceId})=>nativeConnection(connection,workspaceId))],analysisWorkflow:sessionId?this.workflowSummary(project.id,sessionId,row?projectDeliveryStatus(row,observation):undefined,currentRequest,binding?.documentId):null,notebookAi};
      }
      return [...value,...connections.map(({connection,workspaceId})=>({id:`platform:${workspaceId}:${connection.id}`,connectionId:connection.id,workspaceId,name:connection.name,description:connection.description??'',type:connection.provider,database:connection.config?.database??null,schema:connection.config?.schema??null,status:connection.status,lastRefreshAt:connection.lastRefreshAt??null,isFileDataSource:false}))];
    }
    if(method==='write'&&(wire.connectionId||wire.dataSourceId?.startsWith('platform:'))){
      const connections=await this.connectionCatalog(project.id);
      const selected=connections.find(({connection,workspaceId})=>wire.dataSourceId===`platform:${workspaceId}:${connection.id}`||connection.id===wire.connectionId);
      check(selected,'CONNECTION_NOT_FOUND','当前工作区找不到此数据连接。',{},404);
      wire.dataSourceId=`platform:${selected.workspaceId}:${selected.connection.id}`;wire.isFileDataSource=false;
      delete wire.connectionId;
    }
    if(method==='gw.write'){
      let fields=[];
      if(wire.input)fields=(await resolveBinding(this.adapter,wire,wire.input,options)).fields;
      const existing=wire.pivot&&wire.blockId?(await this.adapter.call('gw.binding',{projectId:wire.projectId,documentId:wire.documentId,blockId:wire.blockId},options)).gw:null;
      const gw=createGwConfig(this.charts,wire,fields,existing);
      // Display extensions are validated by this application. Briefer persists
      // the compiled gw payload; do not also pass a second display contract to
      // its pinned execution bridge (which does not own our presentation UI).
      const {display:appDisplay,pivot,chartId,...nativeWire}=wire;
      const value=await this.adapter.call('gw.write',{...nativeWire,gw},options);
      return this.completeWrite(method,args,wire,value,options);
    }
    if(method==='pivot.read'){
      const binding=await this.adapter.call('gw.binding',{projectId:wire.projectId,documentId:wire.documentId,blockId:wire.blockId},options);
      const spec=binding.gw.spec,id=wire.chartId??spec.chartId;
      const history=spec.histories.find(h=>this.charts.readHistory(h).visId===id);
      check(history,'PIVOT_NOT_FOUND','找不到所选透视视图。',{},404);
      const chart=this.charts.readHistory(history),design=this.charts.describePivot(chart);
      const base={documentId:wire.documentId,blockId:wire.blockId,revision:binding.revision,input:binding.gw.input,design};
      if(!binding.output)return {...base,verified:false,reason:'NOT_RUN',message:'已保存配置，尚未运行绑定输入；运行此 GW 块后再核验。'};
      if(binding.stale||binding.output.stale)return {...base,verified:false,reason:'STALE_INPUT',message:'上游或绑定结果已过期，请更新受影响的块后重新核验。'};
      const {summary,rows}=await readCompleteOutput(this.adapter,{...wire,outputId:binding.output.outputId},options);
      checkOutputBinding(binding,summary,{materialize:true});
      const evidence=await this.charts.pivotData(rows,chart,{offset:wire.offset??0,limit:Math.min(wire.limit??50,500)});
      // A concurrent manual edit must not turn old computations into a success receipt.
      const current=await this.adapter.call('gw.binding',{projectId:wire.projectId,documentId:wire.documentId,blockId:wire.blockId},options);
      check(current.revision===binding.revision&&current.output?.outputId===summary.outputId&&!current.stale,'PIVOT_CHANGED','核验期间笔记本已更新，请重新读取透视结果。',{},409);
      return {...base,...evidence,verified:true,source:{outputId:summary.outputId,producerBlockId:summary.producerBlockId,name:summary.name,runId:summary.runId,rowCount:summary.rowCount,completeness:summary.completeness,binding:binding.gw.input.binding,stale:false}};
    }
    if(method==='gw.query'||method==='gw.materialize'){
      const binding=await this.adapter.call('gw.binding',{projectId:wire.projectId,documentId:wire.documentId,blockId:wire.blockId,published:method==='gw.query'&&!!wire.published},options);
      const {summary,rows}=await readCompleteOutput(this.adapter,wire,options);
      checkOutputBinding(binding,summary,{materialize:method==='gw.materialize'});
      if(method==='gw.query'){
        const limit=wire.query.limit,query=Number.isInteger(limit)?{...wire.query,limit:limit+1}:wire.query;
        const data=await this.charts.query(rows,query),hasMore=Number.isInteger(limit)&&data.length>limit,result=hasMore?data.slice(0,limit):data;
        return {rows:result,source:summary,returnedRowCount:result.length,hasMore,nextOffset:hasMore?(wire.query.offset??0)+result.length:null};
      }
      check(binding.revision===wire.expectedRevision,'VERSION_CONFLICT','文档已更新，请重新读取后再输出数据。',{},409);
      const spec=binding.gw.spec,history=spec.histories.find(history=>this.charts.readHistory(history).visId===spec.chartId)??spec.histories[0];
      check(history,'EMPTY_CHART','请先完成图表配置。');
      const result=await this.charts.chartData(rows,this.charts.readHistory(history),{limit:20000,offset:0});
      check(!result.hasMore,'RESULT_TOO_LARGE','图表计算结果超过 20,000 行，请进一步筛选。',{},413);
      return this.materializeGw(wire,summary,result,options);
    }
    if(['shared_models','shared_model','import_model'].includes(method)) {
      check(this.shared,'DATA_PLATFORM_NOT_CONFIGURED','统一数据平台尚未配置',{},503);
      if(method==='shared_models')return this.shared.listModels(project.id);
      if(method==='shared_model')return this.shared.getModel(project.id,args.modelId,args.modelVersion);
      const dataset=await this.shared.materializeModel({workspaceId:project.id,modelId:args.modelId,version:args.modelVersion});
      // Reuse the same revision checks and reference input path as ordinary shared data.
      return this.call('import_shared_dataset',{...args,datasetId:dataset.id,datasetVersion:dataset.version},options);
    }
    if (method === 'shared_files') {
      check(this.shared, 'DATA_PLATFORM_NOT_CONFIGURED', '统一数据平台尚未配置', {}, 503);
      return this.sharedCatalog('listFiles', project.id, args.workspaceId);
    }
    if (method === 'shared_datasets') {
      check(this.shared, 'DATA_PLATFORM_NOT_CONFIGURED', '统一数据平台尚未配置', {}, 503);
      return this.sharedCatalog('listDatasets', project.id, args.workspaceId);
    }
    if (method === 'shared_schema') {
      check(this.shared, 'DATA_PLATFORM_NOT_CONFIGURED', '统一数据平台尚未配置', {}, 503);
      return this.sharedSchema(project.id, args.datasetId, args.datasetVersion);
    }
    if (method === 'import_shared_dataset') {
      check(this.shared, 'DATA_PLATFORM_NOT_CONFIGURED', '统一数据平台尚未配置', {}, 503);
      const source = await this.sharedSchema(project.id, args.datasetId, args.datasetVersion);
      const dataframeName=args.outputName??'data';
      const sourceCode = this.shared.inputCode({ datasetId:source.id, version:source.version, dataframeName });
      const value = await this.adapter.call('write', {
        projectId:project.id, projectName:project.name, documentId:args.documentId,
        expectedRevision:args.expectedRevision, operationId:args.operationId,
        language:'python', source:sourceCode, outputName:dataframeName, title:`共享数据：${source.name}`, afterBlockId:args.afterBlockId, presentation:args.presentation
      }, options);
      const completed=await this.completeWrite('write',args,wire,value,options);
      return {...completed,input:{datasetId:source.id,datasetVersion:source.version,dataframeName,source:'shared-data-platform'}};
    }
    if(method==='import_dataset') {
      const {dataset:source}=await this.analysis.call('export',{projectId:project.id,datasetId:args.datasetId});
      check(source.datasetVersion===args.datasetVersion,'DATASET_VERSION_CONFLICT','输入数据集版本已变化',{},409);
      check(source.rows.length<=20000,'DATASET_TOO_LARGE','当前输入桥接支持最多 20000 行');
      const names=source.fields.map(f=>f.name||f.fid),unique=new Set(names).size===names.length;
      const rows=source.rows.map(row=>Object.fromEntries(source.fields.map(f=>[unique?(f.name||f.fid):f.fid,row[f.fid]])));
      const content=JSON.stringify(rows);
      check(Buffer.byteLength(content)<=300000,'DATASET_TOO_LARGE','当前输入桥接支持最多 300 KB 的 JSON 数据，请先筛选或聚合');
      const dataframeName=args.outputName??'data';
      const sourceCode=`# Dataset ${source.id}, version ${source.datasetVersion}\nimport json, base64\nimport pandas as pd\n${dataframeName} = pd.DataFrame(json.loads(base64.b64decode(${JSON.stringify(Buffer.from(content).toString('base64'))}).decode('utf-8')))\nprint(f'Loaded {len(${dataframeName})} rows')`;
      const value=await this.adapter.call('write',{projectId:project.id,projectName:project.name,documentId:args.documentId,expectedRevision:args.expectedRevision,operationId:args.operationId,language:'python',source:sourceCode,outputName:dataframeName,title:`输入：${source.name}`,afterBlockId:args.afterBlockId,presentation:args.presentation},options);
      const completed=await this.completeWrite('write',args,wire,value,options);return {...completed,input:{datasetId:source.id,datasetVersion:source.datasetVersion,dataframeName,source:'analysis-legacy-inline'}};
    }
    if(method==='publish') {
      const info=await this.adapter.call('result',{...wire,dataframeName:undefined},options);
      check(info.status==='succeeded','RUN_NOT_SUCCEEDED','只能发布成功运行的快照',{},409);
      const frame=info.dataframes.find(f=>f.name===args.dataframeName);
      check(frame&&!frame.truncated&&!frame.duplicateColumns,'INCOMPLETE_RESULT','数据帧不存在、列名重复或快照被截断；请先缩小结果并重新运行');
      check(frame.rowCount>0,'EMPTY_RESULT','结果没有数据行，请调整查询后再发布');
      const rows=[];
      for(let offset=0;offset<frame.rowCount;offset+=500){const page=await this.adapter.call('result',{...wire,offset,limit:500},options);rows.push(...page.rows);}
      check(rows.length===frame.rowCount,'INCOMPLETE_RESULT','读取的结果数量与快照不一致');
      const result=await this.analysis.call('import',{projectId:project.id,name:args.name,rows,operationId:`briefer:${args.operationId}`});
      const provenance={documentId:args.documentId,runId:args.runId,sourceRevision:info.sourceRevision,dataframeName:args.dataframeName};
      await this.publications.record({projectId:project.id,datasetId:result.datasetId,datasetVersion:result.datasetVersion,operationId:args.operationId,...provenance});
      return {...result,provenance,saveStatus:'saved'};
    }
    const value=await this.adapter.call(method,wire,options);
    if(method==='write')return this.completeWrite(method,args,wire,value,options);
    if(['write','presentation.write','create','rename','run','cancel','native.sync','native.publish'].includes(method))this.emit('changed',{projectId:project.id,documentId:args.documentId??value.documentId});
    if(method==='state')return {...value,views:this.publicViews(project.id).filter(view=>!sessionId||view.sessionId===sessionId)};
    return value;
  }
  async connectionCatalog(projectId){
    if(!this.shared?.listConnections)return [];
    const own=await this.shared.listConnections(projectId);
    const shared=projectId==='default'?[]:await this.shared.listConnections('default');
    return [...own.map(connection=>({workspaceId:projectId,connection})),...shared.filter(connection=>!own.some(c=>c.id===connection.id)).map(connection=>({workspaceId:'default',connection}))];
  }
  async beginAnalysisTiming({project,sessionId,documentId,startedAt=Date.now(),signal}){
    if(!sessionId||!this.analysisTurn)return;
    try{
      const turn=await this.analysisTurn(project,sessionId,signal);
      if(!turn)return;
      const key=`${project.id}:${turn.ownerSessionId}`;
      const sync=async()=>{
        const row=this.semanticRequests?.list(project.id,turn.ownerSessionId,documentId).at(-1);
        const previous=this.analysisTurns.get(key)??row?.currentRequestTiming??row?.analysisTiming;
        if(previous?.startSeq>turn.startSeq)return; // A delayed caller cannot roll a newer turn back.
        const changed=previous&&previous.turnKey!==turn.turnKey;
        const timing={...turn,processingStartedAt:!changed&&previous?.processingStartedAt||startedAt};
        this.analysisTurns.set(key,timing);
        if(this.analysisTurns.size>500)this.analysisTurns.delete(this.analysisTurns.keys().next().value);
        if(changed)this.toolTimings.delete(key);
        if(!row||(row.currentRequestTiming?.turnKey===turn.turnKey&&row.currentRequestTiming.source===timing.source&&row.currentRequestTiming.acceptedAt===timing.acceptedAt&&row.currentRequestTiming.messageId===timing.messageId))return;
        // Old deployments may already have verified this very turn. Attaching
        // its newly available event timestamp must not reopen that delivery.
        const newerThanDelivery=Number.isFinite(Date.parse(row.delivery?.checkedAt))&&(turn.acceptedAt??turn.turnStartedAt)>Date.parse(row.delivery.checkedAt);
        // A new question or read-only explanation is not a new computed result.
        // Keep its timing separate from the immutable verification it may read.
        row.currentRequestTiming=timing;
        if(!row.analysisTiming&&!newerThanDelivery)row.analysisTiming=timing;
        await this.semanticRequests.save(row);
      };
      if(this.semanticRequests)await this.semanticRequests.exclusive(key,sync);else await sync();
    }catch{signal?.throwIfAborted();/* Missing timing never blocks or fabricates a business result. */}
  }
  async recordToolTiming({project,sessionId,documentId,method,revision,receipt,tool,startedAt,elapsedMs}){
    if(!sessionId)return;
    try{
      const owner=this.sessionOwner?await this.sessionOwner(project,sessionId):sessionId,key=`${project.id}:${owner}`;
      let restarted=false;
      if(this.semanticRequests&&documentId)await this.semanticRequests.exclusive(key,async()=>{
        const row=this.semanticRequests.list(project.id,owner,documentId).at(-1);
        const timing=this.analysisTurns?.get(key);let save=false;
        if(row&&timing&&row.currentRequestTiming?.turnKey!==timing.turnKey){row.currentRequestTiming=timing;save=true;}
        if(row&&timing&&!row.analysisTiming&&!row.delivery?.passed){row.analysisTiming=timing;save=true;}
        const acceptedRun=method==='run'&&receipt?.documentId===documentId&&typeof receipt.runId==='string'&&receipt.executionAccepted===true&&receipt.admission==='accepted';
        const changedWrite=['write','gw.write','presentation.write','import_model','import_shared_dataset','import_dataset','gw.materialize'].includes(method)&&revision&&revision!==row?.delivery?.revision;
        if(row?.delivery?.passed&&(acceptedRun||changedWrite)){
          const newQuestion=timing&&timing.turnKey!==row.analysisTiming?.turnKey;
          row.previousDelivery=row.delivery;row.delivery=null;row.analysisRound=(row.analysisRound??1)+1;row.analysisStartedAt=new Date(newQuestion?timing.processingStartedAt:startedAt).toISOString();
          if(timing)row.analysisTiming=timing;
          if(row.timings)delete row.timings.deliveryElapsedMs;
          save=true;restarted=!newQuestion;
        }
        if(save)await this.semanticRequests.save(row);
      });
      const value=!restarted&&this.toolTimings.get(key)||{startedAt:!restarted&&this.analysisTurns?.get(key)?.processingStartedAt||startedAt,tools:{},callCount:0};
      const entry=value.tools[tool]??{count:0,totalMs:0};entry.count++;entry.totalMs+=elapsedMs;value.tools[tool]=entry;value.callCount++;value.lastToolAt=Date.now();this.toolTimings.set(key,value);
      if(this.toolTimings.size>500)this.toolTimings.delete(this.toolTimings.keys().next().value);
    }catch{/* Timing must never turn a committed mutation into a reported failure. */}
  }
  async checkAnalysisStage(method,args,project,options={}){
    if(!analysisStageMethods.has(method)&&method!=='file.prepare')return;
    // The host establishes the workflow before any handoff exists. Unknown
    // current identity cannot use a stale creation preset as an exemption.
    let identity;
    if(this.analysisStageIdentity||Object.hasOwn(options,'executionHeader')){
      check(options.executionHeader?.id===args.sessionId,'ANALYSIS_IDENTITY_UNAVAILABLE','无法确认当前工作会话，暂不执行修改；请重新读取会话状态。',{},403);
      identity=await this.analysisStageIdentity?.(project,args.sessionId,{signal:options.signal});
      check(identity&&['analysis','independent'].includes(identity.kind),'ANALYSIS_IDENTITY_UNAVAILABLE','无法确认主会话当前角色，暂不执行修改；请重新读取会话状态。',{},403);
      if(method==='file.prepare'){check(identity.kind==='analysis','SEMANTIC_ROLE_FORBIDDEN','只有数据分析主 Agent 可绑定文件分析。',{},403);return;}
      if(identity.kind==='independent')return;
      check(args.sessionId&&args.documentId,'ANALYSIS_MODEL_REQUIRED','当前分析尚未建立来源交接。',{},409);
    }
    if(!args.sessionId||!args.documentId)return;
    const sessionId=identity?.ownerSessionId??(this.sessionOwner?await this.sessionOwner(project,args.sessionId):args.sessionId);
    const fileBinding=this.fileAnalyses?.get(project.id,sessionId,args.documentId);
    if(identity?.kind==='analysis'&&fileBinding){
      check(!this.semanticRequests?.list(project.id,sessionId,args.documentId).length,'ANALYSIS_MODE_CONFLICT','文件分析与数据库模型交接不能混用。',{},409);
      return checkFileAnalysisStage(this,method,args,project,fileBinding,options);
    }
    if(identity?.kind==='analysis')check(this.semanticRequests,'ANALYSIS_MODEL_REQUIRED','当前数据库分析尚未建立语义交接。',{},409);
    if(!this.semanticRequests)return;
    const request=this.semanticRequests.list(project.id,sessionId,args.documentId).at(-1);
    if(!request){if(identity?.kind==='analysis')await checkAnalysisPreparation(this,method,args,project,options);return;}
    if(method==='import_model')check(request.models?.some(m=>m.modelId===args.modelId&&m.modelVersion===args.modelVersion),'ANALYSIS_MODEL_BINDING_REQUIRED','请使用当前分析交接已查验的语义模型及固定版本。',{},409);
    if(!request.models?.length&&analysisStageMethods.has(method)){
      check(args.blockId===request.sourceBlockId&&(['write','run'].includes(method)||method==='presentation.write'&&identity?.kind==='analysis'),'ANALYSIS_MODEL_REQUIRED','源表已经展示；请先返回主 Agent 完成语义建模交接，再继续计算和制图。',{},409);
      if(method==='run')check(!args.scope||args.scope==='block','ANALYSIS_MODEL_REQUIRED','缺少模型时只可重新运行源表预览块，不能顺带执行下游分析。',{},409);
      const original=['run','presentation.write'].includes(method)&&identity?.kind==='analysis'?await checkAnalysisPreparation(this,method,args,project,options):null;
      if(method==='write'||original){
        const actual=original??args,source=request.source,code=String(actual.source??'').replaceAll('\r\n','\n').trim(),outputName=actual.outputName??actual.dataframeName;
        const preview=source.kind==='connection'
          ?actual.language==='sql'&&!actual.isFileDataSource&&(actual.connectionId===source.connectionId||actual.dataSourceId===`platform:${project.id}:${source.connectionId}`)&&isSourcePreview(code,source)
          :actual.language==='python'&&typeof outputName==='string'&&[true,false].some(preview=>code===sharedDatasetInputCode({datasetId:source.datasetId,version:source.datasetVersion,dataframeName:outputName,preview}));
        check(preview,'ANALYSIS_MODEL_REQUIRED','模型就绪前只能修复同一来源的直接预览，不能把源表块改为分析计算。',{},409);
      }
    }
  }
  performanceFor(projectId,sessionId){
    const value=this.toolTimings.get(`${projectId}:${sessionId}`);
    const row=this.semanticRequests?.list(projectId,sessionId).at(-1);
    const timing=this.analysisTurns?.get(`${projectId}:${sessionId}`)??row?.currentRequestTiming??row?.analysisTiming;
    const endToEnd=timing?.source==='native-user-inbox-event'&&Number.isSafeInteger(timing.acceptedAt)?{scope:'native-user-message-to-verification',ownerSessionId:timing.ownerSessionId,turn:timing.turn,messageId:timing.messageId,rpcId:timing.rpcId,acceptedAt:timing.acceptedAt,elapsedMs:Math.max(0,Date.now()-timing.acceptedAt)}:null;
    const processing=value?{...value,scope:timing?'persisted-analysis-processing-start':'since-first-notebook-tool-in-current-host-process',toolStatsScope:'current-host-process',elapsedMs:Date.now()-value.startedAt}:timing?{startedAt:timing.processingStartedAt,scope:'persisted-analysis-processing-start',toolStatsScope:'current-host-process',elapsedMs:Math.max(0,Date.now()-timing.processingStartedAt),tools:{},callCount:0}:null;
    return processing?{...processing,endToEnd}:null;
  }
  async currentRequestFor(project,sessionId,{signal}={}){
    const unknown=()=>({availability:'unavailable',state:'unknown',observedAt:Date.now()});
    try{
      const turn=await this.analysisTurn?.(project,sessionId,signal);
      const timestamp=value=>Number.isSafeInteger(value)&&value>=0;
      if(!turn||turn.ownerSessionId!==sessionId||!['processing','ended'].includes(turn.state)||typeof turn.turnKey!=='string'||!turn.turnKey||!timestamp(turn.startSeq)||!timestamp(turn.turnStartedAt)||!timestamp(turn.observedAt)||turn.observedAt<turn.turnStartedAt)return unknown();
      if(turn.acceptedAt!==null&&(!timestamp(turn.acceptedAt)||turn.acceptedAt>turn.observedAt))return unknown();
      if(turn.state==='ended'&&(!timestamp(turn.endedAt)||turn.endedAt<Math.max(turn.turnStartedAt,turn.acceptedAt??0)||turn.endedAt>turn.observedAt||!['completed','stopped'].includes(turn.outcome))||turn.state==='processing'&&turn.endedAt!==null)return unknown();
      const timing=this.analysisTurns.get(`${project.id}:${sessionId}`)??this.semanticRequests?.list(project.id,sessionId).at(-1)?.currentRequestTiming;
      if(timing?.startSeq>turn.startSeq)return unknown();
      return {availability:'available',state:turn.state,turnKey:turn.turnKey,source:turn.source,acceptedAt:turn.acceptedAt,processingStartedAt:timing?.turnKey===turn.turnKey?timing.processingStartedAt:null,turnStartedAt:turn.turnStartedAt,endedAt:turn.endedAt,outcome:turn.outcome,observedAt:turn.observedAt};
    }catch{signal?.throwIfAborted();return unknown();}
  }
  workflowSummary(projectId,sessionId,projection,currentRequest=null,documentId=null){
    const row=this.semanticRequests?.list(projectId,sessionId,documentId).at(-1);
    if(!row)return documentId?{requestOnly:true,documentId,currentRequest}:null;
    const current=projection?.requestId===row.requestId&&projection.documentId===row.documentId&&projection.verification?.receiptIdentity===deliveryStatusIdentity(row)?projection:projectDeliveryStatus(row,projection?{availability:'unavailable',reason:'WORKFLOW_CHANGED'}:undefined);
    // Explicit re-verification may occur without another computation. Its own
    // recorded timing wins; a follow-up question cannot retime an old receipt.
    const performance=row.delivery?.passed?(row.delivery.performance??null):this.performanceFor(projectId,sessionId);
    const resultTiming=row.delivery?.passed&&performance?.endToEnd?{source:'native-user-inbox-event',acceptedAt:performance.endToEnd.acceptedAt,processingStartedAt:performance.startedAt}:row.analysisTiming;
    return {requestId:row.requestId,documentId:row.documentId,verifiedRevision:row.delivery?.passed?row.delivery.revision??null:null,status:row.status,modelCount:row.models?.length??0,analysisRound:row.analysisRound??1,startedAt:row.analysisStartedAt??row.createdAt,completedAt:row.delivery?.passed?row.delivery.checkedAt:null,completedElapsedMs:row.delivery?.passed?(row.delivery.performance?.elapsedMs??row.delivery.elapsedMs):null,deliveryPassed:current.deliveryPassed,verificationState:current.verificationState,verificationAvailability:current.verificationAvailability,verification:current.verification,lastVerifiedDelivery:current.lastVerifiedDelivery,previousDelivery:row.previousDelivery??null,analysisTiming:resultTiming?{source:resultTiming.source,acceptedAt:resultTiming.acceptedAt,processingStartedAt:resultTiming.processingStartedAt}:null,currentRequest,timings:row.timings,performance};
  }
  async completeWrite(method,args,wire,value,options){
    let result=value;
    if(value.blockId&&args.language!=='markdown'&&(args.source===undefined||args.source.trim())&&(args.autoRun===true||args.autoRun!==false&&!args.blockId)){
      const run=await this.adapter.call('run',{projectId:wire.projectId,projectName:wire.projectName,documentId:wire.documentId,blockId:value.blockId,scope:'block',expectedRevision:value.revision,operationId:childOperation(args.operationId,'run')},options);
      result={...value,runId:run.runId,execution:run,autoRun:true};
    }
    this.emit('changed',{projectId:wire.projectId,documentId:wire.documentId});return result;
  }
  async materializeGw(wire,summary,result,options){
    check(this.shared,'DATA_PLATFORM_NOT_CONFIGURED','统一数据平台尚未配置。',{},503);
    const columns=result.columns.map(c=>({name:c.key,type:c.type??'text'}));
    const saved=await this.shared.ingestDataset({workspaceId:wire.projectId,name:wire.outputName,columns,rows:result.rows,operationId:`notebook-gw:${wire.operationId}`,source:{kind:'notebook-result',documentId:wire.documentId,blockId:wire.blockId,outputId:summary.outputId,runId:summary.runId}});
    const source=this.shared.inputCode({datasetId:saved.datasetId,version:saved.datasetVersion,dataframeName:wire.outputName});
    const value=await this.adapter.call('write',{projectId:wire.projectId,projectName:wire.projectName,documentId:wire.documentId,afterBlockId:wire.blockId,expectedRevision:wire.expectedRevision,operationId:childOperation(wire.operationId,'input'),language:'python',source,outputName:wire.outputName,title:`图表结果：${wire.outputName}`},options);
    const completed=await this.completeWrite('write',{...wire,blockId:undefined,autoRun:true},wire,value,options);
    return {...completed,datasetRef:saved,sourceOutput:summary,outputName:wire.outputName};
  }
  dispose(){for(const b of this.barriers.values())b.settle({ok:false,message:'服务正在关闭'});this.listeners.clear();}
}
