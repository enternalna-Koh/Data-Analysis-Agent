// Application-owned bridge to Briefer's native Yjs model and resource routers.
import * as Y from 'yjs'
import { Router } from 'express'
import { createHash, randomUUID } from 'node:crypto'
import { prisma, getDocument, listDocuments, listDataSources } from '@briefer/database'
import { ExecutionQueueBatch, setPristine } from '@briefer/editor'
import { getYDocWithoutHistory } from '../yjs/v2/documents.js'
import { getJupyterManager } from '../jupyter/index.js'
import workspaceRouter from '../v1/workspaces/workspace/index.js'
import { check } from './local-contracts.mjs'
import {stampPresentationEvidence} from './local-presentation.js'

const runtimeAttributes = new Set(['result','output','notebookOutputs','notebookExecution','notebookStale','notebookPresentationEvidence','lastQuery','lastQueryTime','startQueryTime','lastExecutedAt','error','aiSuggestions'])
export function canonicalJSON(value) {
  const normalize=v=>Array.isArray(v)?v.map(normalize):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,normalize(v[k])])):v
  return JSON.stringify(normalize(value))
}
export function nativeContent(doc) {
  // Runtime output must not invalidate a user's editing revision. Preserve every
  // other attribute, including rich text, chart inputs, layout and dashboard.
  const blocks = [...doc.blocks.entries()].sort(([a],[b]) => a.localeCompare(b)).map(([id,b]) => [id,
    Object.fromEntries(Object.entries(b.getAttributes()).filter(([key]) => !runtimeAttributes.has(key)).sort(([a],[b]) => a.localeCompare(b)).map(([k,v]) => [k, v instanceof Y.AbstractType ? v.toJSON() : v]))])
  const lifecycle=doc.ydoc.getMap('nida:lifecycle')
  return { blocks, layout: doc.layout.toJSON(), dashboard: doc.ydoc.getMap('dashboard').toJSON(), title: doc.ydoc.getXmlFragment('title').toJSON(),...(lifecycle.size?{lifecycle:lifecycle.toJSON()}:{}) }
}
const b64 = value => Buffer.from(value).toString('base64')
const decode = value => Buffer.from(value, 'base64')
export function setNativeTitle(doc,title) {
  const fragment=doc.ydoc.getXmlFragment('title')
  doc.ydoc.transact(()=>{fragment.delete(0,fragment.length);const element=new Y.XmlElement('title'),text=new Y.XmlText();text.insert(0,title);element.insert(0,[text]);fragment.insert(0,[element])})
}
export function createNativeBridge(ctx) {
  const { project, withDoc, serial, version, readDoc, cached, remember, localUserId, track, putRun, bootId, idle, markStale, validateNativePresentations, readPresentationEvidence } = ctx
  async function invoke(socketServer, method, args) {
    const workspaceId = await project(args)
    if (method === 'native.context') {
      const environment = await prisma().environment.findFirst({where:{workspaceId}})
      return { workspaceId, user:{id:localUserId,name:'本地用户',email:'local@dsh.invalid',picture:null,roles:{[workspaceId]:'admin'}},
        documents:(await listDocuments(workspaceId)).filter(document=>!document.deletedAt), dataSources:await listDataSources(workspaceId),
        environment:{workspaceId,status:environment?.status??'Stopped',startedAt:environment?.startedAt??null} }
    }
    if (method === 'native.restart') { await getJupyterManager().restart(workspaceId); return {requested:true} }
    return serial(args.documentId, () => withDoc(socketServer,workspaceId,args.documentId,async(doc,document,persistor) => {
      const response = () => ({ ...readDoc(doc,document.title), document,
        update:b64(Y.encodeStateAsUpdate(doc.ydoc,args.stateVector ? decode(args.stateVector) : undefined)), stateVector:b64(Y.encodeStateVector(doc.ydoc)) })
      if(method === 'native.read') {
        if(args.published) {
          const saved = await prisma().yjsAppDocument.findFirst({where:{documentId:args.documentId},orderBy:{createdAt:'desc'}})
          check(saved,'NO_SAVED_VERSION','请先保存一个版本',{},409)
          return {document,revision:createHash('sha256').update(saved.state).digest('hex'),update:b64(saved.state),published:true}
        }
        if(doc.ydoc.getXmlFragment('title').length===0 && document.title){setNativeTitle(doc,document.title);await persistor.persist(doc)}
        return response()
      }
      if(method === 'native.sync') {
        const prior=cached(doc,method,args); if(prior) {await persistor.persist(doc);return {...response(),duplicate:true}}
        const previous = version(doc,document,args.expectedRevision)
        check(typeof args.update==='string' && args.update.length<=2500000,'INVALID_UPDATE','文档更新超过限制')
        const candidate=new Y.Doc()
        try {
          Y.applyUpdate(candidate,Y.encodeStateAsUpdate(doc.ydoc))
          Y.applyUpdate(candidate,decode(args.update))
          check(canonicalJSON(candidate.getMap('nida:operations').toJSON())===canonicalJSON(doc.ydoc.getMap('nida:operations').toJSON()),'PROTECTED_STATE','不能修改内部操作记录')
          check(canonicalJSON(candidate.getMap('nida:lifecycle').toJSON())===canonicalJSON(doc.ydoc.getMap('nida:lifecycle').toJSON()),'PROTECTED_STATE','请通过回收站接口删除或恢复 Notebook')
          check(canonicalJSON(candidate.getArray('aiTasks').toJSON())===canonicalJSON(doc.ydoc.getArray('aiTasks').toJSON()),'PROTECTED_STATE','请使用 DSH 的分析工具执行 AI 任务')
          await validateNativePresentations(doc,candidate,workspaceId)
          if (canonicalJSON(nativeContent({ydoc:candidate, blocks:candidate.getMap('blocks'), layout:candidate.getArray('layout')})) !== canonicalJSON(nativeContent(doc))) idle(args.documentId)
        } finally {candidate.destroy()}
        // Presentation validation awaits I/O while WebSocket editors can change
        // the live document. Keep the final CAS adjacent to applying the update.
        version(doc,document,args.expectedRevision)
        const queue=doc.ydoc.getArray('executionQueue'), before=new Set(queue.toArray())
        Y.applyUpdate(doc.ydoc,decode(args.update),'native-ui')
        markStale(doc, previous.blocks, readDoc(doc, document.title).blocks)
        const title=doc.ydoc.getXmlFragment('title').toArray().map(node=>node.toString().replace(/<[^>]+>/g,'')).join('').trim().slice(0,200)
        if(title!==document.title) { await prisma().document.update({where:{id:args.documentId},data:{title}});document.title=title }
        for(const raw of queue.toArray().filter(item=>!before.has(item))) {
          const batch=ExecutionQueueBatch.fromYjs(raw), snapshot=readDoc(doc,document.title)
          const run={runId:randomUUID(),projectId:args.projectId,workspaceId,documentId:args.documentId,operationId:args.operationId,bootId,sourceRevision:snapshot.revision,sources:snapshot.blocks.map(b=>({blockId:b.id,language:b.language,source:b.source,dataSourceId:b.dataSourceId,dataframeName:b.dataframeName,isFileDataSource:b.isFileDataSource,...(b.outputName?{outputName:b.outputName}:{})})),status:'queued',createdAt:new Date().toISOString(),frames:[],outputs:[],outputRefs:[],origin:'native-editor'}
          track(doc,persistor,batch,run);await putRun(run)
        }
        // Store a compact receipt, never a Yjs update inside the same Yjs document.
        // Otherwise each subsequent sync would recursively embed previous receipts.
        remember(doc,method,args,{documentId:args.documentId,revision:readDoc(doc,document.title).revision,saved:true})
        await persistor.persist(doc);return response()
      }
      if(method === 'native.publish') {
        const prior=cached(doc,method,args);if(prior)return prior
        idle(args.documentId);version(doc,document,args.expectedRevision)
        const saved=getYDocWithoutHistory(doc)
        try {
          const checked=await readPresentationEvidence(doc,workspaceId,readDoc(doc,document.title))
          stampPresentationEvidence(saved.getMap('blocks'),checked.blocks)
          await prisma().yjsAppDocument.create({data:{documentId:args.documentId,state:Buffer.from(Y.encodeStateAsUpdate(saved)),hasDashboard:doc.dashboard.size>0}})
        } finally {saved.destroy()}
        setPristine(doc.ydoc)
        const value={saved:true,document:await getDocument(args.documentId)}
        remember(doc,method,args,value);await persistor.persist(doc);return value
      }
      check(false,'UNKNOWN_METHOD','未知原生编辑器接口',{},404)
    }))
  }
  function resources(socketServer) {
    const router=Router({mergeParams:true})
    router.use('/v1/workspaces/:workspaceId',async(req,res,next)=>{
      try {
        const workspaceId=await project({projectId:req.headers['x-analysis-project']})
        check(workspaceId===req.params.workspaceId,'PROJECT_SCOPE','工作区不匹配',{},403)
        // No account, invitations, sharing, or administrative workspace routes.
        const resourcePath=req.url.split('?')[0]
        check(/^\/(files|environment-variables|flags|components|favorites|data-sources|documents)(\/|$)/.test(resourcePath),'NOT_AVAILABLE','此功能尚未接入当前宿主',{},404)
        const documentId=resourcePath.match(/^\/documents\/([a-f0-9-]{36})/)?.[1]
        if(resourcePath.startsWith('/documents'))check(!!documentId&&(req.method==='GET'||/^\/documents\/[a-f0-9-]{36}\/(settings|icon)\/?$/.test(resourcePath)),'USE_DOCUMENT_CONTRACT','文档修改请通过带版本检查的接口',{},405)
        if(documentId)check((await getDocument(documentId))?.workspaceId===workspaceId,'PROJECT_SCOPE','文档不属于当前工作区',{},403)
        req.session={user:{id:localUserId,name:'本地用户',email:'local@dsh.invalid'},userWorkspaces:{[workspaceId]:{userId:localUserId,workspaceId,role:'admin'}}}
        next()
      } catch(e){res.status(e.status??400).json({error:e.message})}
    },workspaceRouter(socketServer))
    return router
  }
  return {invoke,resources}
}
