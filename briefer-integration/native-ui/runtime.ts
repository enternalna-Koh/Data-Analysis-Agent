import * as Y from 'yjs'
import { Awareness } from 'y-protocols/awareness'
import Dexie from 'dexie'
import {isDirty,setDirty} from '@briefer/editor'
import { notebookEvents } from '/api/briefer/v1/assets/events.js'
import {hasExecutableSource} from './code-input.mjs'
import {createReportScheduler} from './report-scheduler.mjs'
import {acquireNativeViewOwner} from './view-owner.mjs'

const db = new Dexie('nida-briefer-native-drafts-v1'); db.version(1).stores({drafts:'id'})
export let runtime: Runtime
export const setRuntime=(value:Runtime)=>{runtime=value}
export const encode=(data:Uint8Array)=>btoa(Array.from(data,c=>String.fromCharCode(c)).join(''))
export const decode=(data:string)=>Uint8Array.from(atob(data),c=>c.charCodeAt(0))
function requireDocumentId(id:unknown):asserts id is string {
  if(typeof id!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id))throw new Error('笔记本 ID 无效，请重新选择笔记本。')
}
export class Runtime {
  report=createReportScheduler(()=>this.sendReport())
  openingStage=''
  reconnecting:Promise<any>|null=null
  refreshing:Promise<any>|null=null
  pendingInputs=new Set<string>()
  initialDocumentPending=false
  viewOwner:any=null
  setWidgetPending(id:string,pending:boolean){if(pending)this.pendingInputs.add(id);else this.pendingInputs.delete(id)}
  options:any; context:any; view:any; route=''; listeners=new Set<()=>void>(); docs=new Map<string,NativeDocument>(); error=''; activeId=''; portal:HTMLElement; host:HTMLElement; closed=false; timer:any; unsubscribe:any; tick=0; socket:any
  constructor(options:any){this.options=options;this.initialDocumentPending=!!options.documentId}
  changed=()=>{this.tick++;for(const f of this.listeners)f()}
  subscribe=(fn:()=>void)=>{this.listeners.add(fn);return()=>{this.listeners.delete(fn)}}
  async rpc(method:string,args:any={}){
    const r=await fetch('/api/briefer/v1/rpc',{method:'POST',headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(60000),body:JSON.stringify({method,args:{projectId:this.options.projectId,...(this.options.sessionBound?{sessionId:this.options.sessionId}:{}),...this.view,...args}})})
    const data=await r.json();if(!data.ok)throw Object.assign(new Error(data.error.message),data.error);return data.value
  }
  async reconnectView(){
    if(this.closed)return
    if(this.reconnecting)return this.reconnecting
    // A lost lease may belong to a duplicated tab. Allocate a new lease instead
    // of taking the other tab's token; local drafts and revisions stay intact.
    this.reconnecting=(async()=>{
      await this.registerView()
    })().finally(()=>{this.reconnecting=null})
    return this.reconnecting
  }
  fail=(e:any)=>{this.error=e.message;this.changed()}
  get viewKey(){return `briefer-native-view:${this.options.projectId}:${this.options.sessionId||'standalone'}`}
  get viewOwnerKey(){return `${this.viewKey}:lock-v1`}
  async registerView(restoreViewId?:string,{recoverOffline=false}={}){
    let owner=restoreViewId?await acquireNativeViewOwner(this.options.projectId,restoreViewId,{restore:true}):null
    let view:any
    const registration={viewId:owner?restoreViewId:undefined,viewToken:undefined,sessionId:this.options.sessionId,documentId:this.activeId||this.options.documentId||undefined,...(recoverOffline?{recoverOffline:true}:{})}
    try{
      try{view=await this.rpc('view.register',registration)}
      catch(e){
        const error=e as any
        if(!registration.viewId||!['VIEW_DOCUMENT_MISMATCH','VIEW_LEGACY_ACTIVE'].includes(error.code))throw e
        // An active legacy page has no browser lock. A dirty copy must remain
        // recoverable at this pointer, rather than becoming a second dirty view.
        if(error.code==='VIEW_LEGACY_ACTIVE'&&error.details?.dirty)throw e
        sessionStorage.setItem(`${this.viewKey}:legacy-recovery`,registration.viewId)
        await owner?.release();owner=null;view=await this.rpc('view.register',{...registration,viewId:undefined})
      }
      if(owner?.viewId!==view.viewId){
        const prior=owner
        owner=await acquireNativeViewOwner(this.options.projectId,view.viewId)
        await prior?.release()
        if(!owner)throw Object.assign(new Error('新面板归属冲突，请重新连接。'),{code:'VIEW_OWNERSHIP_CONFLICT'})
      }
      if(this.closed){await this.rpc('view.close',view);await owner.release();return}
      const prior=this.viewOwner
      this.view=view;this.viewOwner=owner;sessionStorage.setItem(this.viewKey,view.viewId)
      if(owner.lockProtocol===1)sessionStorage.setItem(this.viewOwnerKey,view.viewId);else sessionStorage.removeItem(this.viewOwnerKey)
      await prior?.release()
    }catch(e){
      // Registration failure must not retain a browser lock indefinitely. Close
      // only the exact newly issued token; another page's lease is never cleared.
      if(view)await this.rpc('view.close',view).catch(()=>{})
      await owner?.release();throw e
    }
  }
  async start(){
    const key=this.viewKey
    const legacyKey=`briefer-native-view:${this.options.projectId}`
    const currentView=sessionStorage.getItem(key),legacyView=!currentView?sessionStorage.getItem(legacyKey):null
    const restoreViewId=currentView||legacyView||undefined
    // Unmarked views may still be owned by a pre-upgrade page without Web Locks.
    // Only the service can atomically decide whether that old lease is offline.
    await this.registerView(restoreViewId,{recoverOffline:!!restoreViewId&&sessionStorage.getItem(this.viewOwnerKey)!==restoreViewId})
    if(legacyView)sessionStorage.removeItem(legacyKey)
    if(this.closed)return
    try{await this.refresh()}
    catch(e){if((e as any).code!=='VIEW_NOT_FOUND'||this.closed)throw e;await this.reconnectView();await this.refresh()}
    if(this.closed)return
    this.unsubscribe=notebookEvents.subscribe((event:any)=>{if(event.projectId!==this.options.projectId)return;if(event.type==='prepare'&&event.viewIds.includes(this.view.viewId)){void this.flush().then(()=>this.rpc('view.ack',{barrierId:event.barrierId,ok:true})).catch(e=>this.rpc('view.ack',{barrierId:event.barrierId,ok:false,message:e.message}))}})
    this.timer=setInterval(()=>{void this.refresh().catch(this.fail);void this.report().catch(this.fail)},5000)
  }
  async refresh(){if(this.closed)return;if(this.refreshing)return this.refreshing;this.refreshing=(async()=>{const context=await this.rpc('native.context');if(this.closed)return;this.context=context;this.socket?.receive('workspace-documents',{workspaceId:this.context.workspaceId,documents:this.context.documents});this.socket?.receive('workspace-datasources',{workspaceId:this.context.workspaceId,dataSources:this.context.dataSources});this.socket?.receive('environment-status-update',this.context.environment);this.changed()})().finally(()=>{this.refreshing=null});return this.refreshing}
  async sendReport(){
    if(this.closed)return
    // A restored lease may still be dirty. Before open() has loaded its local
    // draft, the empty activeId is a startup state, not a request to leave it.
    if(this.initialDocumentPending&&!this.activeId)return
    const editing=this.docs.get(this.activeId),snapshot=this.route.includes('/documents/')&&!this.route.endsWith('/edit'),doc=snapshot?this.docs.get(this.activeId+':published'):editing;const args={documentId:this.activeId||null,dirty:!!editing?.dirty,displayedRevision:doc?.revision??null,mode:snapshot?'saved_version':'editing'};try{await this.rpc('view.report',args)}catch(e){if((e as any).code!=='VIEW_NOT_FOUND'||this.closed)throw e;await this.reconnectView();if(this.closed)return;await this.rpc('view.report',args);if(this.error===(e as any).message){this.error='';this.changed()}}
  }
  async flush(options:{refreshClean?:boolean}={}){if(this.pendingInputs.size)throw new Error('请先确认或取消尚未提交的编辑。');for(const doc of this.docs.values())if(!doc.published)await doc.flush(options);await this.report()}
  async navigate(path:string){await this.flush();this.route=path;this.changed()}
  async open(id:string){
    if(this.options.sessionBound&&id!==this.options.documentId)throw new Error('请从项目导航切换会话，以打开对应的 Notebook。')
    // The picker placeholder is a view with no document, never a document to load.
    if(id!=='')requireDocumentId(id)
    this.openingStage='正在同步当前笔记本…';this.changed()
    try{
    await this.flush({refreshClean:false})
    if(id===''){this.activeId='';this.route='';this.error='';this.initialDocumentPending=false;await this.report();this.changed();return}
    this.openingStage='正在载入所选笔记本…';this.changed()
    const cached=this.docs.has(id),doc=this.getDocument(id);await doc.ready
    if(doc.error){
      // A failed read must not poison later navigation. Conflicting local drafts
      // remain protected in memory and IndexedDB and must still block writes.
      if(!doc.dirty){this.docs.delete(id);doc.destroy()}
      throw doc.error
    }
    // A cached destination needs one fresh read. Leaving a clean document does
    // not require downloading it again before loading the selected document.
    if(cached)await doc.flush()
    // The previous editor may finish initializing while the target loads. Flush
    // those final mutations and its reports before changing the active view.
    this.openingStage='正在完成笔记本切换…';this.changed()
    await this.flush({refreshClean:false})
    this.activeId=id;this.route=`/workspaces/${this.context.workspaceId}/documents/${id}/notebook/edit`;this.initialDocumentPending=false;this.error='';await this.report();this.changed()
    }finally{this.openingStage='';this.changed()}
  }
  getDocument(id:string,published=false){requireDocumentId(id);const key=id+(published?':published':'');let doc=this.docs.get(key);if(!doc){doc=new NativeDocument(this,id,published);this.docs.set(key,doc)}return doc}
  async draftBackup(id:string){
    const doc=this.docs.get(id)
    if(!doc?.draftConflict)throw new Error('当前文档没有待处理的本地草稿冲突。')
    const draft=await db.table('drafts').get(doc.key)
    if(!draft)throw new Error('找不到保留的本地草稿。')
    const snapshot=new Y.Doc()
    try{
      Y.applyUpdate(snapshot,decode(draft.update))
      const blocks=Array.from(snapshot.getMap('blocks').entries()).map(([blockId,value]:any)=>({id:blockId,title:value.getAttribute('title')??'',type:value.getAttribute('type'),source:String(value.getAttribute('source')??'')}))
      return {format:'nida-native-draft-backup-v1',documentId:id,exportedAt:new Date().toISOString(),baseRevision:draft.revision,update:draft.update,blocks}
    }finally{snapshot.destroy()}
  }
  async discardDraftAndOpen(id:string){
    const doc=this.docs.get(id)
    if(!doc?.draftConflict)throw new Error('当前文档没有待处理的本地草稿冲突。')
    // Called only by the explicit recovery button. Never overwrite the server.
    if(doc.running)await doc.running.catch(()=>{})
    await db.table('drafts').delete(doc.key)
    this.docs.delete(id);doc.destroy()
    if(this.activeId===id){this.activeId='';this.route=''}
    this.error='';this.changed()
    await this.open(id)
  }
  async publish(id:string){await this.flush();const doc=this.getDocument(id);await this.rpc('native.publish',{documentId:id,expectedRevision:doc.revision,operationId:crypto.randomUUID()});this.docs.get(id+':published')?.destroy();this.docs.delete(id+':published');await this.refresh()}
  dispose(){this.closed=true;clearInterval(this.timer);this.unsubscribe?.();for(const doc of this.docs.values())doc.destroy();const owner=this.viewOwner;this.viewOwner=null;if(this.view)void this.rpc('view.close').catch(()=>{}).finally(()=>owner?.release());else void owner?.release();this.listeners.clear()}
}
export class NativeDocument {
  knownBlocks=new Set<string>(); newBlocks=new Set<string>(); committing=new Set<string>(); commitRequests=new Map<string,any>()
  submitting:Promise<any>|null=null
  yDoc=new Y.Doc();awareness=new Awareness(this.yDoc);undoManager:Y.UndoManager;revision='';vector:Uint8Array|undefined;dirty=false;loading=true;error:any=null;closed=false;timer:any;running:Promise<any>|null=null;ready:Promise<any>;generation=0;pending:any=null
  constructor(public host:Runtime,public id:string,public published:boolean){
    this.undoManager=new Y.UndoManager([this.yDoc.getMap('blocks'),this.yDoc.getArray('layout'),this.yDoc.getMap('dashboard'),this.yDoc.getXmlFragment('title')])
    this.yDoc.on('update',this.onUpdate)
    this.ready=this.load().catch(e=>{this.error=e;host.fail(e)}).finally(()=>{this.loading=false;host.changed()})
    this.timer=setInterval(()=>{if(!this.loading&&!this.closed&&(this.id===host.activeId||this.dirty))void this.flush().catch(host.fail)},1000)
  }
  get key(){return this.host.options.projectId+':'+this.id}
  get draftConflict(){return this.dirty&&['DRAFT_VERSION_CONFLICT','VERSION_CONFLICT'].includes(this.error?.code)}
  onUpdate=(_u:any,origin:any)=>{if(this.loading||this.published)return;if(origin==='remote'){for(const id of this.yDoc.getMap('blocks').keys())this.knownBlocks.add(id);return}for(const id of this.yDoc.getMap('blocks').keys())if(!this.knownBlocks.has(id)){this.knownBlocks.add(id);this.newBlocks.add(id)}if(!isDirty(this.yDoc))setDirty(this.yDoc);this.dirty=true;this.generation++;void this.persist();void this.host.report().catch(this.host.fail);this.host.changed()}
  async commitNewBlock(blockId:string){
    if(this.published||this.closed||!this.newBlocks.has(blockId)||this.committing.has(blockId))return
    const block:any=this.yDoc.getMap('blocks').get(blockId)
    if(!block||!hasExecutableSource(block.getAttribute('source'),block.getAttribute('type')))return
    const alreadySubmitted=()=>Boolean(block.getAttribute('startQueryTime')||block.getAttribute('lastQueryTime')||block.getAttribute('lastExecutedAt')||(Array.isArray(block.getAttribute('result'))&&block.getAttribute('result').length)||JSON.stringify(this.yDoc.getArray('executionQueue').toJSON()).includes(blockId))
    if(alreadySubmitted()){this.newBlocks.delete(blockId);this.commitRequests.delete(blockId);return}
    this.committing.add(blockId)
    try{
      await this.flush()
      // Blur can precede the click that enqueues native Run all. Recheck after
      // synchronization so that one completed cell has only one executor task.
      // A pending Run all owns execution even before it can enqueue its batch.
      // Keep the new-cell marker until an actual submission is observed so a
      // failed Run all save does not prevent a later blur retry.
      if(this.submitting)return
      if(alreadySubmitted()){this.newBlocks.delete(blockId);this.commitRequests.delete(blockId);return}
      const request=this.commitRequests.get(blockId)??{documentId:this.id,blockId,scope:'block',expectedRevision:this.revision,operationId:crypto.randomUUID()}
      this.commitRequests.set(blockId,request)
      await this.host.rpc('run',request);this.newBlocks.delete(blockId);this.commitRequests.delete(blockId);await this.flush()
    }
    finally{this.committing.delete(blockId)}
  }
  async persist(){if(this.dirty&&!this.error)await db.table('drafts').put({id:this.key,revision:this.revision,update:encode(Y.encodeStateAsUpdate(this.yDoc))})}
  async load(){
    const server=await this.host.rpc('native.read',{documentId:this.id,published:this.published});Y.applyUpdate(this.yDoc,decode(server.update),'remote');this.revision=server.revision;this.vector=server.stateVector?decode(server.stateVector):Y.encodeStateVector(this.yDoc)
    if(!this.published){
      const table=db.table('drafts'),draft=await table.get(this.key)
      if(draft){
        this.dirty=true;checkRevision(draft.revision,this.revision)
        const before=Y.encodeStateAsUpdate(this.yDoc)
        Y.applyUpdate(this.yDoc,decode(draft.update),'remote')
        const after=Y.encodeStateAsUpdate(this.yDoc)
        // Only exact CRDT identity proves that this draft is already saved.
        // Matching cell text alone would miss receipts, tombstones or edits.
        if(before.length===after.length&&before.every((value,index)=>value===after[index])){
          await db.transaction('rw',table,async()=>{
            const current=await table.get(this.key)
            // Another tab may have written a newer draft since our first read.
            if(current?.revision===draft.revision&&current?.update===draft.update)await table.delete(this.key)
          })
          this.dirty=false
        }
      }
    }
    this.knownBlocks=new Set(this.yDoc.getMap('blocks').keys())
  }
  async flush({refreshClean=true}:{refreshClean?:boolean}={}){
    await this.ready;if(this.error)throw this.error;if(this.published||this.closed)return
    if(!refreshClean&&!this.dirty)return
    // A barrier is only complete when edits made during an in-flight request
    // have also been saved. The first caller must drain them just like waiters.
    do{
      if(!this.running)this.running=this.sync().catch(error=>{if(this.dirty&&error.code==='VERSION_CONFLICT')this.error=error;throw error}).finally(()=>{this.running=null})
      await this.running
      if(this.error)throw this.error
    }while(this.dirty&&!this.closed)
  }
  submitExecution(enqueue:()=>any){
    if(this.submitting)return this.submitting
    const pending=(async()=>{
      if(this.published||this.closed)throw new Error('当前笔记本不可执行，请返回编辑状态。')
      if(this.host.pendingInputs.size)throw new Error('请先确认或取消尚未提交的编辑。')
      await this.flush()
      if(this.host.pendingInputs.size)throw new Error('请先确认或取消尚未提交的编辑。')
      // Native queue semantics are preserved; enqueue only after the revision
      // includes every visible edit, then promptly synchronize the new batch.
      const batch=enqueue()
      await this.flush()
      return batch
    })()
    this.submitting=pending.finally(()=>{this.submitting=null;this.host.changed()})
    this.host.changed();return this.submitting
  }
  async sync(){
    if(this.dirty){
      // Retries retain both the exact request and the generation it contains.
      // A response lost after the server committed must not acknowledge edits
      // that were added locally before the idempotent retry.
      this.pending??={generation:this.generation,request:{documentId:this.id,expectedRevision:this.revision,operationId:crypto.randomUUID(),update:encode(Y.encodeStateAsUpdate(this.yDoc,this.vector)),stateVector:encode(Y.encodeStateVector(this.yDoc))}}
      const submitted=this.pending,result=await this.host.rpc('native.sync',submitted.request)
      Y.applyUpdate(this.yDoc,decode(result.update),'remote');this.revision=result.revision;this.vector=decode(result.stateVector);this.pending=null;this.dirty=this.generation!==submitted.generation
      if(this.dirty)await this.persist();else await db.table('drafts').delete(this.key)
      await this.host.report()
    } else {
      const result=await this.host.rpc('native.read',{documentId:this.id,stateVector:encode(Y.encodeStateVector(this.yDoc))})
      // Never apply a remote configuration over an edit made during this request.
      if(this.dirty)return
      Y.applyUpdate(this.yDoc,decode(result.update),'remote');this.revision=result.revision;this.vector=decode(result.stateVector)
    }
    this.host.changed()
  }
  destroy(){this.closed=true;clearInterval(this.timer);this.yDoc.off('update',this.onUpdate);void this.persist();this.undoManager.destroy();this.awareness.destroy();this.yDoc.destroy()}
}
function checkRevision(expected:string,actual:string){if(expected!==actual)throw Object.assign(new Error('本地保留了未保存草稿，但服务器版本已变化。草稿已保留，未自动覆盖，请先处理版本冲突。'),{code:'DRAFT_VERSION_CONFLICT'})}
