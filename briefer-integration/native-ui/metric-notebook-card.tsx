import React,{useState,useRef} from 'react'
import {runtime} from './runtime'
import MetricBlock from './metric-block'
import {defaultMetric,metricAggregations,metricQuery} from './metric-model.mjs'
import {readGwConfig,outputMatchesInput} from './gw-contract.mjs'
import {useOutputCatalog,isOutputOwnershipConfirmed} from './outputs'
import {outputsBeforeBlock} from './metric-insertion'
import {PresentationEvidence} from './presentation'
import MetricDragHandle from './metric-drag-handle'
import {metricSize} from './metric-layout.mjs'

/** A metric is a notebook cell before it has a data source, like SQL and Python. */
export default function MetricNotebookCard(props:any){
  const {attrs}=props,blockId=attrs.id,documentId=props.document?.id??runtime.activeId
  const dashboard=!!props.isDashboard||(!!props.dashboardMode&&props.dashboardMode.position!=='expanded')
  const editable=props.isEditable&&!props.isPublicMode&&!dashboard&&runtime.route.endsWith('/edit')
  const config=readGwConfig(attrs.gw)
  const output=attrs.output?.kind==='gw'&&outputMatchesInput(attrs.output,config.input)?attrs.output:null
  const ready=output?.completeness==='complete'&&!!config.display.metric?.field
  const [settings,setSettings]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('')
  const [outputId,setOutputId]=useState(''),[name,setName]=useState(''),[binding,setBinding]=useState('upstream')
  const [metric,setMetric]=useState({...defaultMetric,...config.display.metric})
  const card=useRef<HTMLElement>(null),gesture=useRef<any>(null)
  const [previewSize,setPreviewSize]=useState<any>(null)
  const size=previewSize??metricSize(attrs.notebookMetricLayout)
  const startResize=(event:React.PointerEvent<HTMLButtonElement>)=>{
    if(event.button!==0)return
    event.preventDefault();event.stopPropagation()
    const bounds=card.current!.getBoundingClientRect()
    gesture.current={x:event.clientX,y:event.clientY,width:bounds.width,height:bounds.height,maxWidth:card.current!.parentElement!.clientWidth}
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const resize=(event:React.PointerEvent<HTMLButtonElement>)=>{const start=gesture.current;if(start)setPreviewSize(metricSize({width:start.width+event.clientX-start.x,height:start.height+event.clientY-start.y},start.maxWidth))}
  const finishResize=(event:React.PointerEvent<HTMLButtonElement>)=>{
    const start=gesture.current;if(!start)return
    const next=metricSize({width:start.width+event.clientX-start.x,height:start.height+event.clientY-start.y},start.maxWidth)
    props.block.setAttribute('notebookMetricLayout',next);gesture.current=null;setPreviewSize(null)
  }
  const keyboardResize=(event:React.KeyboardEvent<HTMLButtonElement>)=>{
    const delta=event.shiftKey?40:10
    if(!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key))return
    event.preventDefault();event.stopPropagation()
    props.block.setAttribute('notebookMetricLayout',metricSize({width:size.width+(event.key==='ArrowRight'?delta:event.key==='ArrowLeft'?-delta:0),height:size.height+(event.key==='ArrowDown'?delta:event.key==='ArrowUp'?-delta:0)},card.current?.parentElement?.clientWidth))
  }
  const catalog=useOutputCatalog(documentId,editable&&settings)
  const outputs=editable&&settings?outputsBeforeBlock(catalog.outputs,runtime.getDocument(documentId).yDoc,blockId):[]
  const selected=outputs.find((o:any)=>o.outputId===outputId)
  const invalid=(()=>{if(!selected)return '';try{metricQuery(metric,selected.columns);return ''}catch(e:any){return e.message}})()
  const open=()=>{
    setMetric({...defaultMetric,...config.display.metric});setName(attrs.title??'')
    setBinding(config.input.binding)
    setOutputId(config.input.pinnedOutputId??output?.outputId??'');setError('');setSettings(true)
  }
  const apply=async()=>{
    if(busy)return
    setBusy(true);setError('')
    try{
      await runtime.flush()
      const doc=runtime.getDocument(documentId)
      const fresh=await runtime.rpc('outputs.list',{documentId})
      const chosen=outputsBeforeBlock(fresh.outputs??[],doc.yDoc,blockId).find((o:any)=>o.outputId===outputId)
      if(!chosen||chosen.completeness!=='complete')throw new Error('所选上游结果不可用，请重新选择。')
      if(binding==='upstream'&&(chosen.stale!==false||!isOutputOwnershipConfirmed(chosen)))throw new Error('请重新运行上游单元格，或明确选择固定此结果版本。')
      metricQuery(metric,chosen.columns)
      await runtime.rpc('gw.write',{documentId,blockId,title:name.trim(),input:{producerBlockId:chosen.producerBlockId,outputName:chosen.name,binding,...(binding==='pinned'?{pinnedOutputId:chosen.outputId}:{})},display:{...config.display,kind:'metric',metric},expectedRevision:doc.revision,operationId:crypto.randomUUID(),autoRun:true})
      doc.newBlocks.delete(blockId)
      await doc.flush();setSettings(false)
    }catch(e:any){setError(e.message)}finally{setBusy(false)}
  }
  const stale=!!output&&(attrs.notebookStale||output.stale)
  return <section ref={card} data-gw-block={blockId} data-metric-cell data-metric-dashboard={dashboard} className="notebook-metric-cell" aria-label={attrs.title||'指标卡'} style={dashboard?{width:'100%',height:'100%'}:{width:size.width,height:settings?'auto':size.height,maxWidth:'100%'}}>
    <PresentationEvidence attrs={attrs} documentId={documentId} enabled={!props.isPublicMode&&!dashboard}/>
    {!dashboard&&<header ref={props.dragPreview} className="notebook-metric-header">
      {editable&&<MetricDragHandle block={props.block}/>}
      <span>{attrs.title||'指标卡'}</span>
      {editable&&<button type="button" aria-label="配置指标卡" aria-expanded={settings} disabled={busy} onClick={()=>settings?setSettings(false):open()}>⚙ <span>设置</span></button>}
    </header>}
    <div className="notebook-metric-content">
      <div className="notebook-metric-preview">
        {ready?<MetricBlock documentId={documentId} blockId={blockId} output={output} config={config} editable={false} title={attrs.title} fill hideTitle onChange={()=>{}}/>:
          editable?<button type="button" className="notebook-metric-placeholder" onClick={open} aria-label="配置指标数值"><strong>数值</strong><span>{attrs.title||'标题'}</span><small>{config.input.outputName?'等待计算结果':'点击配置指标'}</small></button>:
          <div className="notebook-metric-placeholder"><strong>—</strong><span>{attrs.title||'指标卡'}</span><small>尚未配置</small></div>}
        {stale&&<div className="notebook-metric-source" role="status">上游已变化，请重新运行指标</div>}
      </div>
      {editable&&settings&&<form className="notebook-metric-settings" aria-label="指标卡设置" onSubmit={e=>{e.preventDefault();void apply()}}>
        <fieldset disabled={busy}>
          <label>数据来源<select aria-label="指标数据来源" value={outputId} onChange={e=>{setOutputId(e.target.value);setMetric({...metric,field:''});setError('')}}>
            <option value="">选择上方单元格的结果</option>
            {outputs.map((o:any)=><option key={o.outputId} value={o.outputId} disabled={o.completeness!=='complete'}>{o.name} · {o.rowCount} 行{!isOutputOwnershipConfirmed(o)?' · 来源未验证':o.stale?' · 历史结果':''}</option>)}
          </select></label>
          <div className="notebook-metric-form-row">
            <label>字段<select aria-label="指标字段" value={metric.field} disabled={!selected} onChange={e=>setMetric({...metric,field:e.target.value})}><option value="">选择字段</option>{selected?.columns.map((c:any)=><option key={c.key} value={c.key}>{c.label??c.key}</option>)}</select></label>
            <label>计算方式<select aria-label="指标聚合" value={metric.aggregation} onChange={e=>setMetric({...metric,aggregation:e.target.value})}>{metricAggregations.map(([v,l])=><option key={v} value={v}>{l}</option>)}</select></label>
          </div>
          <label>标题<input aria-label="指标名称" placeholder="可选，例如总销售额" value={name} onChange={e=>setName(e.target.value)}/></label>
          <div className="notebook-metric-form-row">
            <label>小数位<input aria-label="指标小数位" type="number" min="0" max="8" value={metric.decimals} onChange={e=>setMetric({...metric,decimals:Math.max(0,Math.min(8,Number(e.target.value)))})}/></label>
            <label>前缀<input aria-label="指标前缀" value={metric.prefix} onChange={e=>setMetric({...metric,prefix:e.target.value})}/></label>
            <label>后缀<input aria-label="指标后缀" value={metric.suffix} onChange={e=>setMetric({...metric,suffix:e.target.value})}/></label>
          </div>
          <label>更新方式<select aria-label="指标更新方式" value={binding} onChange={e=>setBinding(e.target.value)}><option value="upstream">运行时使用上游最新结果</option><option value="pinned">固定此结果版本</option></select></label>
          {catalog.checking&&<p role="status">正在检查上游结果…</p>}
          {catalog.loaded&&!outputs.length&&<p>当前位置上方还没有可用结果。可以保留这张卡片，先在上方创建并运行 SQL 或 Python 单元格。</p>}
          {selected&&binding==='upstream'&&(selected.stale!==false||!isOutputOwnershipConfirmed(selected))&&<p>此结果已过期或来源未验证；请重新运行上游，或明确固定此结果版本。</p>}
          {(error||catalog.error||(metric.field&&invalid))&&<p role="alert">{error||catalog.error||invalid}</p>}
          <footer><button type="button" onClick={()=>setSettings(false)}>取消</button><button type="submit" disabled={!selected||!!invalid||catalog.checking||!!catalog.error||binding==='upstream'&&(selected.stale!==false||!isOutputOwnershipConfirmed(selected))}>{busy?'计算中…':'应用'}</button></footer>
        </fieldset>
      </form>}
    </div>
    {attrs.error&&<p role="alert">{typeof attrs.error==='string'?attrs.error:attrs.error.message||'计算失败，请检查上游数据。'}</p>}
    {editable&&!settings&&<button className="notebook-metric-resize" type="button" aria-label="调整指标卡大小" title="拖动调整宽高；方向键微调" onPointerDown={startResize} onPointerMove={resize} onPointerUp={finishResize} onPointerCancel={()=>{gesture.current=null;setPreviewSize(null)}} onKeyDown={keyboardResize}>◢</button>}
  </section>
}
