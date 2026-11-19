// Reversible, revisioned lifecycle operations. The existing Briefer document
// tree functions perform soft deletion; no file, output or session is deleted.
import * as Y from 'yjs'
import {prisma,listDocuments} from '@briefer/database'
import {deleteDocument,restoreDocument} from '../document-tree.js'
import {check} from './local-contracts.mjs'

const defaultStorage={prisma,listDocuments,deleteDocument,restoreDocument}
export function createTrashBridge(ctx,storage=defaultStorage) {
  const {project,withDoc,serial,version,readDoc,cached,remember,idle}=ctx
  const snapshot=(doc,document)=>({kind:'notebook',documentId:document.id,title:document.title,revision:readDoc(doc,document.title).revision,deletedAt:document.deletedAt?new Date(document.deletedAt).toISOString():null})
  const access=(socketServer,workspaceId,documentId,fn)=>serial(documentId,()=>withDoc(socketServer,workspaceId,documentId,(doc,document,persistor)=>{
    check(document.workspaceId===workspaceId,'DOCUMENT_NOT_FOUND','当前项目中找不到笔记本',{},404)
    return fn(doc,document,persistor)
  },{allowDeleted:true}))
  return {async invoke(socketServer,method,args){
    const workspaceId=await project(args)
    if(method==='trash.list'){
      const documents=(await storage.listDocuments(workspaceId)).filter(document=>document.deletedAt)
      const rows=[]
      for(const document of documents){
        const row=await access(socketServer,workspaceId,document.id,(doc,current)=>snapshot(doc,current))
        if(row.deletedAt)rows.push(row)
      }
      return rows.sort((a,b)=>b.deletedAt.localeCompare(a.deletedAt))
    }
    return access(socketServer,workspaceId,args.documentId,async(doc,document,persistor)=>{
      if(method==='trash.state')return snapshot(doc,document)
      check(method==='trash'||method==='restore','UNKNOWN_METHOD','未知回收站操作',{},404)
      const previous=cached(doc,method,args)
      if(previous)return {...snapshot(doc,document),duplicate:true}
      idle(args.documentId)
      version(doc,document,args.expectedRevision)
      const deleting=method==='trash'
      check(deleting?!document.deletedAt:!!document.deletedAt,deleting?'NOTEBOOK_TRASHED':'NOTEBOOK_NOT_TRASHED',deleting?'此 Notebook 已在回收站中。':'此 Notebook 不在回收站中。',{},409)
      // Prepare a separate Yjs state. A failed DB transaction must never leave
      // a successful receipt or changed lifecycle in the live shared document.
      const candidate=new Y.Doc()
      try {
        Y.applyUpdate(candidate,Y.encodeStateAsUpdate(doc.ydoc))
        candidate.getMap('nida:lifecycle').set('state',{trashed:deleting,operationId:args.operationId})
        const next={...doc,ydoc:candidate,blocks:candidate.getMap('blocks'),layout:candidate.getArray('layout'),dataframes:candidate.getMap('dataframes'),dashboard:candidate.getMap('dashboard')}
        let result,changed
        await storage.prisma().$transaction(async tx=>{
          // Upstream helpers recurse through children. This app exposes only a
          // single Notebook operation, so never cascade into unprepared docs.
          const child=await tx.document.findFirst({where:{workspaceId,parentId:args.documentId},select:{id:true}})
          check(!child,'NOTEBOOK_HAS_CHILDREN','当前暂不支持包含子文档的 Notebook 移入回收站或恢复。',{},409)
          changed=deleting?await storage.deleteDocument(args.documentId,workspaceId,true,tx):await storage.restoreDocument(args.documentId,workspaceId,tx)
          result=snapshot(next,changed)
          remember(next,method,args,result)
          // DocumentPersistor supports the same Prisma transaction. Thus the
          // deletedAt change and its idempotency receipt commit together.
          await persistor.persist(next,tx)
        })
        Y.applyUpdate(doc.ydoc,Y.encodeStateAsUpdate(candidate),'notebook-lifecycle')
        Object.assign(document,changed)
        return result
      } finally {candidate.destroy()}
    })
  }}
}
