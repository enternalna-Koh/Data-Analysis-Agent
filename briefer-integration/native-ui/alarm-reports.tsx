import React,{useEffect,useRef,useState} from 'react'
import {workbookSources,isReportDate,reportRequest,reportLayout,reportCoverage,reportDownload,fetchReportDownload,reportError,reportRpc} from './alarm-report-model.mjs'

type ReportFile={filename:string,byteLength?:number,downloadUrl?:string}
type Report={reportId:string,createdAt?:string,date:string,shift:string,layout?:'template'|'standard',templateCoverage?:{matchedRows:number,unmatchedRows:number,totalRows:number,addedIssueCount?:number,addedStationCount?:number},source?:{filename?:string},counts?:{rowCount?:number,totalMinutes?:number},warnings?:string[],files?:{summary?:ReportFile,details?:ReportFile}}
const emptyFilters={lines:'',stations:'',instances:'',issues:''}
const number=(value:unknown,decimals=0)=>typeof value==='number'&&Number.isFinite(value)?value.toLocaleString('zh-CN',{maximumFractionDigits:decimals}):'—'
const createdTime=(value?:string)=>value&&Number.isFinite(Date.parse(value))?new Date(value).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}):''

function Downloads({report}:{report:Report}){
  const [pending,setPending]=useState(''),[error,setError]=useState(''),request=useRef<AbortController|null>(null)
  useEffect(()=>()=>request.current?.abort(),[])
  const downloadFile=async(event:React.MouseEvent<HTMLAnchorElement>,file:ReportFile,kind:string)=>{
    if(event.button!==0||event.metaKey||event.ctrlKey||event.shiftKey||event.altKey)return
    event.preventDefault()
    if(request.current)return
    const controller=new AbortController();request.current=controller;setPending(kind);setError('')
    try{
      const result=await fetchReportDownload(file,{signal:controller.signal})
      if(controller.signal.aborted)return
      const url=URL.createObjectURL(result.blob),link=document.createElement('a')
      link.href=url;link.download=result.filename||'report.xlsx';link.style.display='none'
      document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),30000)
    }catch(e){if(!controller.signal.aborted)setError(reportError(e,'下载失败，请检查网络后重试。'))}
    finally{request.current=null;if(!controller.signal.aborted)setPending('')}
  }
  return <><div className="notebook-report-downloads">{(['summary','details'] as const).map(kind=>{
    const file=report.files?.[kind],download=reportDownload(file),label=kind==='summary'?'下载汇总表':'下载明细表'
    return download&&file?<a key={kind} href={download.href} download={download.filename} aria-disabled={!!pending} onClick={event=>void downloadFile(event,file,kind)}>{pending===kind?'正在下载…':label}</a>:<span key={kind} className="notebook-report-unavailable">{label}暂不可用</span>
  })}</div>{error&&<p role="alert" className="notebook-report-error">{error}</p>}</>
}

function ReportCard({report,latest=false}:{report:Report,latest?:boolean}){
  const layout=reportLayout(report),coverage=reportCoverage(report)
  return <article className="notebook-report-card" aria-label={`${latest?'本次生成':'历史报表'} ${report.date} ${report.shift}`}>
    <div className="notebook-report-card-heading"><strong>{report.date} · {report.shift}</strong><span>{createdTime(report.createdAt)}</span></div>
    <p className="notebook-report-source">{layout==='template'?'表2 / 表3 样式':'通用汇总'} · {report.source?.filename||'Excel 原始文件'}</p>
    <p>明细 {number(report.counts?.rowCount)} 条 · {number(report.counts?.totalMinutes,2)} 分钟</p>
    {layout==='template'&&<p>{coverage?<>汇总覆盖 {number(coverage.matchedRows)} / {number(coverage.totalRows)} 条{coverage.unmatchedRows>0?`；${number(coverage.unmatchedRows)} 条未进入模板汇总，详见明细。`:''}</>:'汇总覆盖情况未返回，请查看报表说明。'}</p>}
    {coverage&&(coverage.addedIssueCount>0||coverage.addedStationCount>0)&&<p>{[coverage.addedIssueCount>0?`补充 ${number(coverage.addedIssueCount)} 项异常`:null,coverage.addedStationCount>0?`新增 ${number(coverage.addedStationCount)} 个工站`:null].filter(Boolean).join(' · ')}</p>}
    {Array.isArray(report.warnings)&&report.warnings.length>0&&<details className="notebook-report-warnings"><summary>{report.warnings.length} 项数据提示</summary><ul>{report.warnings.map((warning,index)=><li key={index}>{warning}</li>)}</ul></details>}
    <Downloads report={report}/>
  </article>
}

export default function AlarmReports({projectId,onClose}:{projectId:string,onClose:()=>void}){
  const [files,setFiles]=useState<any[]>([]),[loadingFiles,setLoadingFiles]=useState(true),[filesError,setFilesError]=useState('')
  const [fileId,setFileId]=useState(''),[date,setDate]=useState(''),[shift,setShift]=useState(''),[sheet,setSheet]=useState(''),[filters,setFilters]=useState(emptyFilters)
  const [layout,setLayout]=useState<'template'|'standard'>('template')
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[result,setResult]=useState<Report|null>(null)
  const [reports,setReports]=useState<Report[]>([]),[loadingHistory,setLoadingHistory]=useState(true),[historyError,setHistoryError]=useState('')
  const panel=useRef<HTMLElement>(null),abort=useRef<AbortController|null>(null),alive=useRef(false),generating=useRef(false),lastResult=useRef<Report|null>(null)
  const loadFiles=async()=>{
    setLoadingFiles(true);setFilesError('')
    try{
      const value=await reportRpc('report.sources',{projectId},{signal:abort.current?.signal})
      if(!alive.current)return
      const next=workbookSources(value);setFiles(next);setFileId(previous=>next.some(file=>file.fileId===previous)?previous:'')
    }catch(e){if(alive.current)setFilesError(reportError(e,'无法读取项目文件，请重试。'))}
    finally{if(alive.current)setLoadingFiles(false)}
  }
  const loadHistory=async()=>{
    setLoadingHistory(true);setHistoryError('')
    try{
      const value=await reportRpc('report.list',{projectId},{signal:abort.current?.signal})
      if(!alive.current)return
      const next=Array.isArray(value?.reports)?value.reports:[]
      // A list request started before generation must not hide its completed report.
      const latest=lastResult.current
      setReports(latest&&!next.some((row:Report)=>row.reportId===latest.reportId)?[latest,...next]:next)
    }catch(e){if(alive.current)setHistoryError(reportError(e,'无法读取历史报表，请重试。'))}
    finally{if(alive.current)setLoadingHistory(false)}
  }
  useEffect(()=>{
    alive.current=true;abort.current=new AbortController()
    const root=panel.current?.getRootNode() as ShadowRoot|undefined
    const previous=root?.activeElement as HTMLElement|null
    panel.current?.focus()
    void loadFiles();void loadHistory()
    return()=>{alive.current=false;abort.current?.abort();if(previous?.isConnected)previous.focus()}
  },[projectId])
  const create=async(event:React.FormEvent)=>{
    event.preventDefault()
    if(generating.current||loadingFiles||filesError)return
    let request
    try{request=reportRequest({projectId,fileId,date,shift,sheet,filters,layout},files)}catch(e){setError(reportError(e));return}
    generating.current=true;setBusy(true);setError('');setResult(null)
    try{
      const report:Report=await reportRpc('report.generate',request,{signal:abort.current?.signal})
      if(!alive.current)return
      lastResult.current=report;setResult(report);setReports(previous=>[report,...previous.filter(item=>item.reportId!==report.reportId)])
    }catch(e){if(alive.current)setError(reportError(e,'报表生成失败，请检查源文件和筛选条件后重试。'))}
    finally{generating.current=false;if(alive.current)setBusy(false)}
  }
  const validSource=files.some(file=>file.fileId===fileId)
  const canGenerate=!busy&&!loadingFiles&&!filesError&&validSource&&isReportDate(date)&&['白班','夜班'].includes(shift)
  const handleKeys=(event:React.KeyboardEvent)=>{
    event.stopPropagation()
    if(event.key==='Escape'){event.preventDefault();onClose()}
    if(event.key==='Tab'){
      const focusable=Array.from(panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),summary')??[]).filter(el=>el.getClientRects().length>0)
      const first=focusable[0],last=focusable[focusable.length-1],active=(panel.current?.getRootNode() as ShadowRoot)?.activeElement
      if(event.shiftKey&&(active===first||active===panel.current)){event.preventDefault();last?.focus()}
      else if(!event.shiftKey&&active===last){event.preventDefault();first?.focus()}
    }
  }
  return <div className="native-modal-backdrop notebook-report-backdrop" onMouseDown={event=>{if(event.target===event.currentTarget)onClose()}}>
    <section ref={panel} role="dialog" aria-modal="true" aria-label="导出报警报表" tabIndex={-1} className="native-modal notebook-report-modal" onKeyDown={handleKeys}>
      <header className="notebook-report-heading"><h2>导出报警报表</h2><button type="button" onClick={onClose} aria-label="关闭报警报表">关闭</button></header>
      <p className="notebook-report-help">按原始文件中的“工作日”和“班次”生成汇总表、明细表。工作日不同于开始时间的自然日；无匹配记录时不会自动改选其他日期。</p>
      <form onSubmit={create}>
        <div className="notebook-report-source-heading"><label htmlFor="notebook-report-file">原始 Excel 文件</label><button type="button" disabled={loadingFiles||busy} onClick={()=>void loadFiles()}>{loadingFiles?'读取中…':'刷新文件'}</button></div>
        <select id="notebook-report-file" value={fileId} disabled={loadingFiles||busy||!!filesError} required onChange={event=>{setFileId(event.target.value);setError('')}}>
          <option value="">{loadingFiles?'正在读取项目文件…':'请选择原始文件'}</option>
          {files.map(file=><option key={file.fileId} value={file.fileId}>{file.filename}{file.version?` · v${file.version}`:''}{Number.isFinite(file.sizeBytes)?` · ${number(file.sizeBytes/1024,1)} KB`:''}</option>)}
        </select>
        {filesError&&<p role="alert" className="notebook-report-error">{filesError}</p>}
        {!loadingFiles&&!filesError&&!files.length&&<p className="notebook-report-help">当前项目还没有可用的 Excel 文件。请先在聊天或 Notebook 的“文件”中上传原始报警明细，再刷新文件。</p>}
        <label className="notebook-report-sheet">工作表名称（多工作表时填写）<input aria-label="报表工作表名称" value={sheet} disabled={busy} placeholder="只有一张工作表时可留空" onChange={event=>{setSheet(event.target.value);setError('')}}/></label>
        <label className="notebook-report-sheet">报表格式<select aria-label="报表格式" value={layout} disabled={busy} onChange={event=>{setLayout(event.target.value as 'template'|'standard');setError('')}}><option value="template">表2 / 表3 样式（自动补齐）</option><option value="standard">通用汇总</option></select></label>
        <div className="notebook-report-fields">
          <label>工作日<input type="date" aria-label="报表工作日" value={date} disabled={busy} required onChange={event=>{setDate(event.target.value);setError('')}}/></label>
          <label>班次<select aria-label="报表班次" value={shift} disabled={busy} required onChange={event=>{setShift(event.target.value);setError('')}}><option value="">请选择班次</option><option value="白班">白班</option><option value="夜班">夜班</option></select></label>
        </div>
        <details className="notebook-report-filters"><summary>可选筛选</summary><p className="notebook-report-help">使用原文件中的完整名称，一行一个，精确匹配。留空表示全部；不同条件同时生效。</p><div className="notebook-report-filter-grid">{([['lines','线体（Line）'],['stations','工站（Station）'],['instances','通道（Instance）'],['issues','异常描述']] as const).map(([key,label])=><label key={key}>{label}<textarea rows={2} disabled={busy} value={filters[key]} onChange={event=>{setFilters({...filters,[key]:event.target.value});setError('')}}/></label>)}</div></details>
        {error&&<p role="alert" className="notebook-report-error">{error}</p>}
        <div className="notebook-report-submit"><p role="status">{busy?'正在生成报表…完成后可在历史报表中下载。':'下载文件将保存在当前项目的报表记录中。'}</p><button type="submit" disabled={!canGenerate}>{busy?'正在生成…':'生成报表'}</button></div>
      </form>
      {result&&<div className="notebook-report-result" role="status"><h3>报表已生成</h3><ReportCard report={result} latest/></div>}
      <section className="notebook-report-history" aria-label="当前项目历史报表">
        <div className="notebook-report-heading"><h3>历史报表</h3><button type="button" disabled={loadingHistory} onClick={()=>void loadHistory()}>{loadingHistory?'读取中…':'刷新历史'}</button></div>
        {historyError&&<p role="alert" className="notebook-report-error">{historyError}</p>}
        {!loadingHistory&&!historyError&&!reports.length&&<p className="notebook-report-help">当前项目还没有生成过报表。</p>}
        {!loadingHistory&&!historyError&&result&&reports.length===1&&<p className="notebook-report-help">本次报表已保存，可关闭后从这里重新下载。</p>}
        <div className="notebook-report-history-list">{reports.filter(report=>report.reportId!==result?.reportId).map(report=><ReportCard key={report.reportId} report={report}/>)}</div>
      </section>
    </section>
  </div>
}
