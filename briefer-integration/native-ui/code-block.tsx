import React,{useEffect,useState} from 'react'
import NativePython from 'briefer-original:python'
import NativeSQL from 'briefer-original:sql'
import {runtime} from './runtime'
import {useOutputCatalog,isOutputOwnershipConfirmed} from './outputs'
import {PresentationDetails,PresentationEvidence} from './presentation'
import {blockPresentation,isTechnicalPresentation} from './presentation-model.mjs'
import PythonOutputSetting from './python-output-setting'
import {NotebookTable,htmlTableSnapshots,TablePreviewContext} from './table'
import OutputExplorer from './output-explorer'
import {explorerOutputs} from './output-explorer-model.mjs'

export function getCodeExecutionNotice(attrs:any,catalog:any){
  const execution=attrs.notebookExecution
  const references=Array.isArray(attrs.notebookOutputs)?attrs.notebookOutputs:[]
  const outputIds=new Set(references.map((o:any)=>o.outputId))
  const own=(catalog.outputs??[]).filter((o:any)=>o.producerBlockId===attrs.id&&outputIds.has(o.outputId))
  const hasPriorResult=references.length>0
  if(execution?.status==='running')return {kind:'running',text:hasPriorResult?'正在运行 · 上次表格结果尚未更新':'正在运行'}
  if(execution?.status==='failed')return {kind:'failed',text:hasPriorResult?'执行失败 · 已保留上次表格结果，请勿作为最新分析':'执行失败'}
  if(execution?.status==='cancelled')return {kind:'cancelled',text:hasPriorResult?'已取消 · 已保留上次表格结果':'已取消'}
  if(execution?.staleInputs)return {kind:'stale',text:'结果已过期 · 本次运行使用了未更新的上游输入，请先运行上游再执行本单元格'}
  if(attrs.error||(Array.isArray(attrs.result)?attrs.result.some((result:any)=>result?.type==='error'):attrs.result?.type==='error'))return {kind:'failed',text:'执行失败 · 展开详情查看错误信息'}
  if(!hasPriorResult)return null
  if(catalog.error)return {kind:'unknown',text:'暂时无法验证结果状态 · '+catalog.error}
  if(catalog.checking||!catalog.loaded)return {kind:'checking',text:'正在检查结果是否与当前代码和上游数据一致…'}
  if(own.some((o:any)=>!isOutputOwnershipConfirmed(o)))return {kind:'unknown',text:'结果归属未验证 · 隐式捕获的表可能来自其他单元格，请明确指定输出后重新运行'}
  if(own.some((o:any)=>o.stale===true))return {kind:'stale',text:'结果已过期 · 代码或上游数据已变化，请重新运行本单元格'}
  if(own.length!==references.length||own.some((o:any)=>o.stale!==false))return {kind:'unknown',text:'结果状态未验证 · 请重新运行本单元格'}
  return {kind:'current',text:'当前结果 · 与已保存代码和上游数据一致'}
}

function CodeBlock({kind,...props}:any) {
  const blockId=props.block.getAttribute('id'),docId=props.document.id
  const [attrs,setAttrs]=useState(()=>props.block.getAttributes())
  useEffect(()=>{const update=()=>setAttrs(props.block.getAttributes());update();props.block.observeDeep(update);return()=>props.block.unobserveDeep(update)},[props.block])
  // Published snapshots retain their own execution evidence, not a live catalog.
  const showFreshness=runtime.route.endsWith('/edit')&&!props.isPublicMode
  const editable=props.isEditable&&!props.isPublicMode&&runtime.route.endsWith('/edit')
  const savedTechnical=!runtime.route.endsWith('/edit')&&!props.isPublicMode&&!props.dashboardMode&&isTechnicalPresentation(blockPresentation(attrs))
  const catalog=useOutputCatalog(docId,showFreshness)
  const [browseResults,setBrowseResults]=useState(true),[selectedOutput,setSelectedOutput]=useState('')
  const snapshots=showFreshness&&!props.dashboardMode?explorerOutputs(attrs,catalog):[]
  const selected=snapshots.find((output:any)=>output.outputId===selectedOutput)??snapshots[0]
  const canBrowse=!!selected&&!attrs.isResultHidden
  const browsing=canBrowse&&browseResults
  const frozenExecution=savedTechnical?getCodeExecutionNotice(attrs,{outputs:[]}):null
  const notice=showFreshness?getCodeExecutionNotice(attrs,catalog):frozenExecution&&['failed','cancelled','stale'].includes(frozenExecution.kind)?{...frozenExecution,text:'保存此版本时 · '+frozenExecution.text}:null
  const commit=(event:React.FocusEvent<HTMLDivElement>)=>{
    if((event.target as Element)?.closest?.('[data-readonly-safe="true"]'))return
    if(!editable||props.dashboardMode||event.currentTarget.contains(event.relatedTarget as Node))return
    // Leaving a newly authored cell is its commit boundary. Keystrokes only save drafts.
    void runtime.getDocument(docId).commitNewBlock(blockId).catch(runtime.fail)
  }
  const Component=kind==='sql'?NativeSQL:NativePython
  const warning=notice&&['stale','failed','cancelled','unknown'].includes(notice.kind)
  const dashboard=!!props.dashboardMode&&props.dashboardMode.position!=='expanded'
  // A dashboard Python table is a result surface; logs and editor chrome stay in the notebook.
  const tables=dashboard&&kind==='python'&&Array.isArray(attrs.result)?attrs.result.filter((item:any)=>item.type==='html'&&/<table[\s>]/i.test(item.html)).flatMap((item:any)=>htmlTableSnapshots(item.html)):[]
  if(tables.length)return <div data-notebook-code-block={blockId} className="notebook-dashboard-result">
    {notice&&notice.kind!=='current'&&notice.kind!=='checking'&&<span className="notebook-dashboard-result-notice" role="status" title={notice.text} aria-label={notice.text}>⚠</span>}
    <div className="notebook-dashboard-tables">{tables.map((table:any,index:number)=><NotebookTable key={index} {...table} isDashboard/>)}</div>
  </div>
  return <div data-notebook-code-block={blockId} className={dashboard?'notebook-dashboard-result':undefined} onBlurCapture={commit}>
    <PresentationEvidence attrs={attrs} documentId={docId} enabled={!showFreshness&&!props.isPublicMode}/>
    {notice&&(!dashboard||warning||notice.kind==='running')&&<div role="status" data-notebook-result-state={notice.kind} className={dashboard?'notebook-dashboard-result-notice':undefined} title={dashboard?notice.text:undefined} aria-label={dashboard?notice.text:undefined} style={dashboard?undefined:{padding:'6px 12px',fontSize:12,borderBottom:'1px solid '+(warning?'#fde68a':'#e5e7eb'),background:warning?'#fffbeb':'#f9fafb',color:warning?'#92400e':'#6b7280'}}>{dashboard?'⚠':notice.text}</div>}
    <PresentationDetails attrs={attrs} block={props.block} editable={editable} kind="code" disabled={!!props.dashboardMode||props.isPublicMode}>
      {kind==='python'&&editable&&!props.dashboardMode&&<PythonOutputSetting block={props.block} attrs={attrs}/>}
      {canBrowse&&<div className="notebook-table-mode" contentEditable={false} data-readonly-safe="true" onBlurCapture={event=>event.stopPropagation()}>
        <span>表格结果</span>
        {snapshots.length>1?<select aria-label="浏览哪个表格结果" value={selected.outputId} onChange={event=>setSelectedOutput(event.target.value)}>{snapshots.map((output:any)=><option key={output.outputId} value={output.outputId}>{output.name} · {output.rowCount} 行</option>)}</select>:<strong>{selected.name} · {selected.rowCount} 行</strong>}
        <button type="button" aria-pressed={browseResults} onClick={()=>setBrowseResults(!browseResults)}>{browseResults?'查看执行预览':'分页浏览表格'}</button>
      </div>}
      <div className="notebook-execution-preview" style={{display:'contents'}} data-paged-output={browsing?'true':undefined}>
        <TablePreviewContext.Provider value={browsing&&kind==='python'}><Component {...props} isEditable={savedTechnical?false:props.isEditable} readonlyPresentationExpanded={savedTechnical}/></TablePreviewContext.Provider>
      </div>
      {browsing&&<OutputExplorer key={`${docId}:${selected.outputId}:${selected.schemaHash}`} documentId={docId} output={selected}/>}
    </PresentationDetails>
  </div>
}
export function PythonBlock(props:any){return <CodeBlock kind="python" {...props}/>}
export function SQLBlock(props:any){return <CodeBlock kind="sql" {...props}/>}
