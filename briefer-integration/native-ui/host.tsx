import React,{useSyncExternalStore,useMemo,useState,useEffect,useCallback} from 'react'
import {List,Map} from 'immutable'
import {runtime} from './runtime'
import {isDirty} from '@briefer/editor'
export function useRuntime(){useSyncExternalStore(runtime.subscribe,()=>runtime.tick);return runtime}
export function useRouter(){const r=useRuntime();return {query:{workspaceId:r.context.workspaceId,documentId:r.activeId},pathname:r.route,asPath:r.route,isReady:true,push:(path:string)=>r.navigate(path),replace:(path:string)=>r.navigate(path),back:()=>r.navigate(`/workspaces/${r.context.workspaceId}/documents/${r.activeId}/notebook/edit`),events:{on(){},off(){}}}}
export function Link({href,children,...props}:any){return <a {...props} href={typeof href==='string'?href:'#'} onClick={e=>{if(typeof href==='string'&&href.startsWith('/workspaces/')){e.preventDefault();void runtime.navigate(href).catch(runtime.fail)}}}>{children}</a>}
export function Layout({topBarContent,children,topBarClassname}:any){const snapshot=runtime.route.includes('/documents/')&&!runtime.route.endsWith('/edit');return <div className="native-layout"><header className={'native-topbar '+(topBarClassname??'')}>{topBarContent}</header>{snapshot&&<div className="px-4 py-1 text-xs text-gray-500">已保存版本 · 只读查看；点击「编辑」返回编辑和运行。</div>}<main className="native-content"><fieldset disabled={snapshot} style={{display:'contents'}}>{children}</fieldset></main></div>}
export function useSession(){return {data:runtime.context.user,isLoading:false,error:null}}
export const useAuth=useSession
export const useSignout=()=>()=>{}
export function useSideBar(){return {state:{isOpen:false,width:0},api:{toggle(){},open(){},close(){},resize(){}}}}
export const MIN_SIDEBAR_WIDTH=0,MAX_SIDEBAR_WIDTH=0
export function useProperties(){return {data:{disabledAnonymousTelemetry:true,disableCustomOpenAiKey:false,disableWriteback:true},isLoading:false}}
export const NEXT_PUBLIC_API_URL=()=>`${location.origin}/api/briefer/v1/native/${encodeURIComponent(runtime.options.projectId)}`
export const NEXT_PUBLIC_API_WS_URL=()=>NEXT_PUBLIC_API_URL().replace(/^http/,'ws')
export const NEXT_PUBLIC_PUBLIC_URL=()=>location.origin
export const NEXT_PUBLIC_GATEWAY_IP=()=>''
export const isWorkspaceEmbed=()=>true
export const notifyWorkspace=()=>{}
export function useYDoc(_ws:string,id:string,published:boolean){
  useRuntime();const doc=runtime.getDocument(id,published)
  const provider=useMemo(()=>({awareness:doc.awareness,get synced(){return !doc.loading},connect(){},destroy(){},onSynced(){},offSynced(){}}),[doc])
  return {yDoc:doc.yDoc,provider,syncing:doc.loading,isDirty:isDirty(doc.yDoc),undo:()=>doc.undoManager.undo(),redo:()=>doc.undoManager.redo()}
}
export function useYDocState(yDoc:any,getter:any){const [state,setState]=useState(()=>({value:getter(yDoc)}));useEffect(()=>{const value=getter(yDoc),update=()=>setState({value});update();value.observeDeep(update);return()=>value.unobserveDeep(update)},[yDoc,getter]);return {yDoc,state}}
export function useLastUpdatedAt(yDoc:any){const [value,setValue]=useState(null);useEffect(()=>{const update=()=>setValue(new Date().toISOString() as any);yDoc.on('update',update);return()=>yDoc.off('update',update)},[yDoc]);return value}
export function useDocuments(){const r=useRuntime();return [{documents:List(r.context.documents),loading:false},{publish:(id:string)=>r.publish(id),restoreDocument:async()=>{throw new Error('请通过宿主恢复文档')},setIcon:async(id:string,icon:string)=>resource(id,'icon',{icon}),updateDocumentSettings:async(id:string,settings:any)=>resource(id,'settings',settings)}] as const}
async function resource(id:string,suffix:string,body:any){const response=await fetch(`${NEXT_PUBLIC_API_URL()}/v1/workspaces/${runtime.context.workspaceId}/documents/${id}/${suffix}`,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});if(!response.ok)throw new Error('保存设置失败');await runtime.refresh()}
export function useDocument(ws:string,id:string){const [state,api]=useDocuments();const document=state.documents.find((d:any)=>d.id===id) as any;const [publishing,setPublishing]=useState(false);return [{document,loading:false,publishing},{publish:async()=>{setPublishing(true);try{await api.publish(id)}finally{setPublishing(false)}},setIcon:(icon:string)=>api.setIcon(id,icon),toggleRunUnexecutedBlocks:()=>api.updateDocumentSettings(id,{runUnexecutedBlocks:!document.runUnexecutedBlocks}),toggleRunSQLSelection:()=>api.updateDocumentSettings(id,{runSQLSelection:!document.runSQLSelection}),toggleShareLinksWithoutSidebar:()=>api.updateDocumentSettings(id,{shareLinksWithoutSidebar:!document.shareLinksWithoutSidebar})}] as const}
export function useWorkspaces(){const r=useRuntime();return [{data:[{id:r.context.workspaceId,name:r.options.projectId,secrets:{hasOpenAiApiKey:Boolean(r.context?.notebookAi?.available)}}],isLoading:false},{}]}
export function Empty(){return null}
export const SaveReusableComponentButton=Empty
export function UnavailablePanel({visible,onHide}:any){if(!visible)return null;return <aside className="native-resource-panel"><button onClick={onHide}>关闭</button><p>此协作或管理功能暂未接入。</p></aside>}
