import React,{useState,useEffect,useRef} from 'react'
import {createRoot} from 'react-dom/client'
import {Portal} from '@headlessui/react'
import {DndProvider} from 'react-dnd'
import {HTML5Backend} from 'react-dnd-html5-backend'
import PrivateDocumentPage from '@/components/PrivateDocumentPage'
import Dashboard from '@/components/Dashboard'
import EnvironmentVariables from '@/pages/workspaces/[workspaceId]/environments/current/variables'
import CurrentEnvironment from '@/pages/workspaces/[workspaceId]/environments/current'
import {EnvironmentStatusProvider} from '@/hooks/useEnvironmentStatus'
import {DataSourcesProvider} from '@/hooks/useDatasources'
import {ReusableComponentsProvider} from '@/hooks/useReusableComponents'
import {CommentsProvider} from '@/hooks/useComments'
import {TourHighlightProvider} from '@/components/TourHighlightProvider'
import {Runtime,setRuntime,runtime} from './runtime'
import Results from './outputs'
import AlarmReports from './alarm-reports'
import AnalysisProgress from './analysis-progress'
import {useRuntime} from './host'
import 'simplebar-react/dist/simplebar.min.css'
import 'react-virtualized/styles.css'
import 'react-grid-layout/css/styles.css'
import 'react-resizable/css/styles.css'

class Boundary extends React.Component<any,{error:string}>{state={error:''};static getDerivedStateFromError(e:any){return {error:e.message}}render(){return this.state.error?<div role="alert" className="p-6">Briefer 编辑器加载失败：{this.state.error}</div>:this.props.children}}
function App(){
  const r=useRuntime(),[busy,setBusy]=useState(false),[dataset,setDataset]=useState(''),[datasets,setDatasets]=useState<any[]>([]),[showResults,setShowResults]=useState(false),[resultKind,setResultKind]=useState<'chart'|'metric'>('chart'),[showReports,setShowReports]=useState(false),moreRef=useRef<HTMLDetailsElement>(null)
  const closeMore=()=>{if(moreRef.current)moreRef.current.open=false}
  useEffect(()=>{setShowResults(false);setShowReports(false)},[r.activeId])
  useEffect(()=>{
    const onModelsUpdated=()=>{void r.refresh().catch(()=>{})};
    window.addEventListener('analysis-model-settings-updated',onModelsUpdated);
    return()=>window.removeEventListener('analysis-model-settings-updated',onModelsUpdated);
  },[r])
  const current=r.context.documents.find((d:any)=>d.id===r.activeId),dashboard=r.route.includes('/dashboard'),editing=r.route.endsWith('/edit')
  const preparing=!!r.docs.get(r.activeId)?.submitting
  const conflicting=Array.from(r.docs.values()).find(doc=>doc.draftConflict)
  const conflictTitle=conflicting?(r.context.documents.find((doc:any)=>doc.id===conflicting.id)?.title||'未命名笔记本'):''
  const action=(fn:()=>Promise<any>)=>{setBusy(true);r.error='';void fn().catch(r.fail).finally(()=>setBusy(false))}
  const create=async()=>{if(r.options.sessionBound)return r.options.onNewConversation();await r.flush();const result=await r.rpc('create',{title:'Untitled',operationId:crypto.randomUUID()});await r.refresh();await r.open(result.documentId)}
  const loadDatasets=async()=>{const data=await r.rpc('shared_datasets');setDatasets(data??[])}
  const importDataset=async()=>{await r.flush();const doc=r.getDocument(r.activeId);const source=datasets.find(d=>d.id===dataset);await r.rpc('import_shared_dataset',{documentId:r.activeId,datasetId:dataset,datasetVersion:Number(source.currentVersion??source.datasetVersion),expectedRevision:doc.revision,operationId:crypto.randomUUID()});await doc.flush()}
  const exportDraft=async()=>{if(!conflicting)return;const backup=await r.draftBackup(conflicting.id),url=URL.createObjectURL(new Blob([JSON.stringify(backup,null,2)],{type:'application/json'})),link=document.createElement('a');link.href=url;link.download=`notebook-draft-${conflicting.id}.json`;r.portal.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000)}
  const statusText = r.openingStage || (preparing ? '正在保存并运行…' : !r.activeId ? '未选择笔记本' : r.docs.get(r.activeId)?.dirty ? '待同步' : '已同步')
  const statusKind = preparing ? 'busy' : !r.activeId ? 'idle' : r.docs.get(r.activeId)?.dirty ? 'dirty' : 'synced'
  return <div className="native-shell" data-document-id={r.activeId}>
    <div className="native-hostbar" {...(showReports?{inert:""}:{})}>
      <select className="native-host-select" aria-label="选择项目" title="切换笔记本" value={r.activeId} disabled={busy} onChange={e=>action(()=>r.options.sessionBound?r.options.onOpenDocument(e.target.value):r.open(e.target.value))}><option value="" disabled={!!r.options.sessionBound}>选择笔记本</option>{(r.options.sessionBound?(r.options.documents??[]).map((d:any)=>({id:d.documentId,title:d.documentId===r.activeId?current?.title||d.title:d.title})):r.context.documents).filter((d:any)=>!d.deletedAt).map((d:any)=><option value={d.id} key={d.id}>{d.title||'未命名分析'}</option>)}</select>
      <button className="native-host-btn" onClick={()=>action(create)} disabled={busy} aria-label="新建笔记本" title={r.options.sessionBound?'创建新会话及其唯一的 Notebook':'新建笔记本'}>+ 新建</button>
      {current&&editing&&<button className="native-host-btn native-host-btn--accent" onClick={()=>{setResultKind('chart');setShowResults(true)}}>+ 添加可视化</button>}
      <details ref={moreRef} className="native-more-menu" onToggle={e=>{if(e.currentTarget.open&&current)void loadDatasets().catch(r.fail)}}>
        <summary aria-label="更多操作" title="数据导入、笔记本管理与报表导出">⋯ 更多</summary>
        <div className="native-more-popover">
          {current&&<div className="native-more-section">
            <div className="native-more-label">导入工作区数据</div>
            <select aria-label="选择工作区数据集" value={dataset} onChange={e=>setDataset(e.target.value)}><option value="">选择共享数据集</option>{datasets.map(d=><option key={d.id} value={d.id}>{d.name} · v{d.currentVersion}</option>)}</select>
            <button type="button" className="native-more-action native-more-action--primary" disabled={!dataset||busy} onClick={()=>{closeMore();action(importDataset)}}>创建并运行输入块</button>
          </div>}
          <div className="native-more-actions">
            {r.options.onManageNotebooks&&<button type="button" className="native-more-action" disabled={busy} onClick={()=>{closeMore();r.options.onManageNotebooks()}}>管理笔记本</button>}
            {current&&<button type="button" className="native-more-action" onClick={()=>{closeMore();action(()=>r.flush())}} disabled={busy}>同步草稿</button>}
            <button type="button" className="native-more-action" disabled={busy} onClick={()=>{closeMore();window.dispatchEvent(new CustomEvent('analysis-open-model-settings',{detail:{tab:'notebook'}}))}}>AI 模型设置</button>
            <button type="button" className="native-more-action" disabled={!r.options.projectId||busy} onClick={()=>{closeMore();setShowReports(true)}}>导出报警报表</button>
          </div>
        </div>
      </details>
      <span className={`native-sync-pill native-sync-pill--${statusKind}`} role="status">{statusText}</span>
    </div>
    {!dashboard&&<AnalysisProgress workflow={r.context.analysisWorkflow} documentId={r.activeId} revision={r.docs.get(r.activeId)?.revision} dirty={!!(r.docs.get(r.activeId)?.dirty||r.docs.get(r.activeId)?.draftConflict)}/>}
    {showResults&&<Results kind={resultKind} onClose={()=>setShowResults(false)}/>}
    {showReports&&<AlarmReports key={r.options.projectId} projectId={r.options.projectId} onClose={()=>setShowReports(false)}/>}
    {conflicting?<section role="alert" aria-label="本地草稿版本冲突" style={{padding:'10px 14px',background:'#fffbeb',borderBottom:'1px solid #fde68a',color:'#92400e',fontSize:13}}><strong>{conflictTitle}：本地草稿与服务器版本冲突</strong><p style={{margin:'5px 0'}}>本地草稿仍保留。可先导出备份；加载服务器版本会舍弃此浏览器中的冲突草稿，不会修改服务器内容。</p><div style={{display:'flex',gap:12}}><button disabled={busy} onClick={()=>action(exportDraft)} style={{textDecoration:'underline'}}>导出本地草稿</button><button disabled={busy} onClick={()=>action(()=>r.discardDraftAndOpen(conflicting.id))} style={{textDecoration:'underline'}}>舍弃本地草稿并加载服务器版本</button></div></section>:r.error&&<div className="native-error" role="alert">{r.error}</div>}
    {!current?<div className="p-16 text-center text-gray-400">选择或新建笔记本，开始分析。</div>:<Boundary key={r.activeId}><div className="native-page" {...(busy||preparing||showReports?{inert:""}:{})} aria-busy={busy||preparing}>{r.route.includes('/environments')?<><button className="m-3 text-sm text-blue-700" onClick={()=>action(()=>r.open(current.id))}>返回笔记本</button>{r.route.endsWith('/variables')?<EnvironmentVariables/>:<CurrentEnvironment/>}</>:dashboard?<Dashboard document={current} user={r.context.user} role="admin" isEditing={editing} publish={()=>r.publish(current.id)} publishing={busy}/>:<PrivateDocumentPage workspaceId={r.context.workspaceId} documentId={current.id} user={r.context.user} isApp={!editing}/>}</div></Boundary>}
  </div>
}
export async function mountNotebook(container:HTMLElement,options:any){
  const host=document.createElement('div');host.style.cssText='height:100%;width:100%;min-width:0';host.dataset.brieferNative='true';container.append(host)
  const shadow=host.attachShadow({mode:'open'}),styles=['styles.css','notebook.css'].map(file=>{const el=document.createElement('link');el.rel='stylesheet';el.href='/api/briefer/v1/assets/native/'+file;shadow.append(el);return new Promise(resolve=>{el.onload=resolve;el.onerror=resolve})})
  const mount=document.createElement('div');mount.className='native-root';shadow.append(mount)
  const portal=document.createElement('div');portal.className='native-portals';shadow.append(portal)
  const r=new Runtime(options);setRuntime(r);r.host=host;r.portal=portal
  try{await r.start();await Promise.all(styles)}catch(e){r.dispose();host.remove();throw e}
  // Keep the picker and create action usable if a stale destination cannot load.
  const initialId=options.documentId||(!options.sessionBound&&r.context.documents.find((d:any)=>!d.deletedAt)?.id)
  if(initialId)try{await r.open(initialId)}catch(e){if(options.sessionBound){r.dispose();host.remove();throw e}r.fail(e)}
  const root=createRoot(mount)
  root.render(<Portal.Group target={{current:portal}}><DndProvider backend={HTML5Backend} options={{rootElement:shadow}}><EnvironmentStatusProvider><DataSourcesProvider><ReusableComponentsProvider><CommentsProvider><TourHighlightProvider><App/></TourHighlightProvider></CommentsProvider></ReusableComponentsProvider></DataSourcesProvider></EnvironmentStatusProvider></DndProvider></Portal.Group>)
  return {updateNavigation:(value:any)=>{Object.assign(r.options,value);r.changed()},flush:()=>r.flush(),open:async(value:any)=>{if(value.projectId&&value.projectId!==r.options.projectId)throw new Error('笔记本项目不匹配');await r.refresh();await r.open(value.documentId)},dispose:()=>{root.unmount();r.dispose();host.remove()}}
}
