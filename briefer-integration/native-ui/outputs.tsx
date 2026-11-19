import React,{useEffect,useState} from 'react'
import {runtime} from './runtime'
import {defaultMetric,metricAggregations} from './metric-model.mjs'
import {outputsBeforeInsertion,type MetricInsertion} from './metric-insertion'

type Catalog={outputs:any[],loaded:boolean,checking:boolean,error:string}
const emptyCatalog:Catalog={outputs:[],loaded:false,checking:true,error:''}
// All visible code cells share one catalog request and one polling timer.
const catalogs=new Map<object,any>()
export function useOutputCatalog(documentId:string,enabled=true):Catalog{
  const [value,setValue]=useState<Catalog>(emptyCatalog)
  const doc=enabled&&documentId?runtime.getDocument(documentId):null
  useEffect(()=>{
    setValue(emptyCatalog)
    if(!doc)return
    let entry=catalogs.get(doc)
    if(!entry){
      entry={value:emptyCatalog,listeners:new Set(),closed:false,running:false,retry:null,timer:null,version:0}
      const emit=()=>{for(const listener of entry.listeners)listener(entry.value)}
      const schedule=()=>{clearTimeout(entry.retry);entry.retry=setTimeout(()=>void refresh(),350)}
      const refresh=async()=>{
        if(entry.closed||entry.running)return
        if(doc.dirty){if(!entry.value.checking){entry.value={...entry.value,checking:true};emit()}schedule();return}
        entry.running=true
        const version=entry.version
        try{
          const catalog=await runtime.rpc('outputs.list',{documentId})
          if(entry.closed)return
          if(version!==entry.version||doc.dirty){entry.value={...entry.value,checking:true};schedule()}
          else entry.value={outputs:catalog.outputs??[],loaded:true,checking:false,error:''}
        }catch(e:any){if(!entry.closed)entry.value={...entry.value,checking:false,error:e.message}}
        finally{entry.running=false;if(!entry.closed)emit()}
      }
      entry.onUpdate=()=>{entry.version++;if(!entry.value.checking){entry.value={...entry.value,checking:true};emit()}schedule()}
      entry.stop=()=>{entry.closed=true;clearInterval(entry.timer);clearTimeout(entry.retry);doc.yDoc.off('update',entry.onUpdate)}
      entry.refresh=refresh
      doc.yDoc.on('update',entry.onUpdate)
      entry.timer=setInterval(()=>void refresh(),5000)
      catalogs.set(doc,entry)
    }
    entry.listeners.add(setValue);setValue(entry.value);void entry.refresh()
    return()=>{entry.listeners.delete(setValue);if(!entry.listeners.size){entry.stop();catalogs.delete(doc)}}
  },[documentId,doc])
  return value
}

export function isOutputOwnershipConfirmed(output:any){
  return ['explicit-python','sql-result'].includes(output?.outputOwnershipHint)
}

export function selectInlineOutput(outputs:any[],producerBlockId:string){
  const own=outputs.filter(o=>o.producerBlockId===producerBlockId&&o.completeness==='complete')
  const current=own.filter(o=>o.stale===false&&isOutputOwnershipConfirmed(o))
  if(!current.length&&own.some(o=>!isOutputOwnershipConfirmed(o)))throw new Error('此单元格的表格结果归属尚未验证。请明确指定 Python 输出后重新运行，或通过顶部“添加 GW 可视化”选择并固定所需结果。')
  if(!current.length)throw new Error(own.length?'此单元格的结果已过期或尚未验证，请重新运行后创建跟随图表。':'此单元格尚未生成完整表格结果，请先运行。')
  if(current.length>1)throw new Error('此单元格有多个表格结果，请通过顶部“添加 GW 可视化”明确选择输入结果。')
  return current[0]
}

export async function addInlineVisualization(props:any){
  try{
    await runtime.flush()
    const documentId=props.document?.id??runtime.activeId,producerBlockId=props.block.getAttribute('id')
    const catalog=await runtime.rpc('outputs.list',{documentId})
    const output=selectInlineOutput(catalog.outputs??[],producerBlockId)
    const doc=runtime.getDocument(documentId)
    await runtime.rpc('gw.write',{documentId,afterBlockId:producerBlockId,input:{producerBlockId,outputName:output.name,binding:'upstream'},title:`${output.name} · 可视化`,expectedRevision:doc.revision,operationId:crypto.randomUUID()})
    await doc.flush()
  }catch(error){runtime.fail(error)}
}

export default function Outputs({onClose,kind='chart',insertion}:{onClose:()=>void,kind?:'chart'|'metric',insertion?:MetricInsertion}){
  const documentId=insertion?.documentId??runtime.activeId,{outputs:allOutputs,loaded,checking,error:catalogError}=useOutputCatalog(documentId)
  const scope=insertion?outputsBeforeInsertion(allOutputs,runtime.getDocument(documentId).yDoc,insertion.afterBlockId):{outputs:allOutputs,error:''}
  const outputs=scope.outputs
  const [outputId,setOutputId]=useState(''),[name,setName]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState('')
  const selected=outputs.find(o=>o.outputId===outputId)
  const isMetric=kind==='metric',title=isMetric?'添加指标卡':'添加可视化'
  const [metric,setMetric]=useState(defaultMetric)
  const create=async()=>{
    setBusy(true);setError('')
    try{
      await runtime.flush()
      const catalog=await runtime.rpc('outputs.list',{documentId})
      const doc=runtime.getDocument(documentId)
      const freshScope=insertion?outputsBeforeInsertion(catalog.outputs??[],doc.yDoc,insertion.afterBlockId):{outputs:catalog.outputs??[],error:''}
      if(freshScope.error)throw new Error(freshScope.error)
      const output=freshScope.outputs.find((o:any)=>o.outputId===outputId)
      if(!output||output.completeness!=='complete')throw new Error('所选结果不可用或不完整，请重新选择。')
      if(isMetric&&!output.columns.some((c:any)=>c.key===metric.field))throw new Error('请选择指标字段。')
      await runtime.rpc('gw.write',{documentId,afterBlockId:insertion?insertion.afterBlockId:output.producerBlockId,input:{producerBlockId:output.producerBlockId,outputName:output.name,binding:'pinned',pinnedOutputId:output.outputId},...(isMetric?{display:{kind:'metric',height:320,metric}}:{}),title:name.trim(),expectedRevision:doc.revision,operationId:crypto.randomUUID()})
      await doc.flush();onClose()
    }catch(e:any){setError(e.message)}finally{setBusy(false)}
  }
  return <div className="native-modal-backdrop"><section role="dialog" aria-label={title} className="native-modal">
    <h2 className="text-lg font-semibold mb-4">{title}</h2>
    <p className="mb-4 text-sm text-gray-500">{isMetric?'选择上方单元格的结果，在当前插入位置创建指标卡。':'选择表格结果创建图表。'}此处固定使用所选版本，后续运行不会替换它。</p>
    <label>输入结果<select aria-label="可视化输入结果" value={outputId} onChange={e=>{setOutputId(e.target.value);setName(outputs.find(o=>o.outputId===e.target.value)?.name??'');setError('')}}>
      <option value="">请选择输入结果</option>
      {outputs.map(o=><option key={o.outputId} value={o.outputId}>{o.name} · {o.rowCount} 行 · {!isOutputOwnershipConfirmed(o)?'来源未验证':o.stale===true?'已过期':o.stale===false?'当前结果':'未验证'} · {new Date(o.executedAt).toLocaleString()}</option>)}
    </select></label>
    <label>{isMetric?'指标名称':'图表名称'}<input aria-label={isMetric?'指标名称':'图表名称'} value={name} onChange={e=>setName(e.target.value)}/></label>
    {isMetric&&selected&&<><label>指标字段<select aria-label="新指标字段" value={metric.field} onChange={e=>setMetric({...metric,field:e.target.value})}><option value="">选择字段</option>{selected.columns.map((c:any)=><option key={c.key} value={c.key}>{c.label??c.key}</option>)}</select></label><label>聚合方式<select aria-label="新指标聚合" value={metric.aggregation} onChange={e=>setMetric({...metric,aggregation:e.target.value})}>{metricAggregations.map(([v,l])=><option value={v} key={v}>{l}</option>)}</select></label></>}
    {selected&&<p className="text-sm">{selected.rowCount} 行 · {selected.columns.length} 列{selected.completeness!=='complete'?' · 结果不完整，请先在上游汇总':''}</p>}
    {selected&&!isOutputOwnershipConfirmed(selected)&&<p role="status" className="text-sm text-amber-700 mt-2">此表通过隐式捕获或旧版本保存，尚未验证是否由该单元格产生，可能来自其他单元格的全局变量。请核对数据；继续创建会固定使用所选快照。</p>}
    {selected?.stale&&<p role="status" className="text-sm text-amber-700 mt-2">此结果的代码或上游数据已变化。创建后将保留这个历史版本；需要最新分析时，请先重新运行上游单元格。</p>}
    {checking&&<p role="status" className="text-sm text-gray-500 mt-2">正在检查结果状态…</p>}
    {loaded&&!outputs.length&&<p>{insertion?'当前位置上方还没有可用结果，请先在上方创建并运行 SQL 或 Python 单元格。':'先创建并运行 SQL 或 Python 单元格。'}</p>}
    {(error||scope.error||catalogError)&&<p role="alert" className="text-red-600">{error||scope.error||catalogError}</p>}
    <footer className="flex gap-3 justify-end mt-4"><button onClick={onClose}>取消</button><button disabled={!selected||selected.completeness!=='complete'||!name.trim()||busy||checking||!!catalogError} onClick={()=>void create()}>{busy?'创建中…':selected&&!isOutputOwnershipConfirmed(selected)?'使用未验证来源创建':selected?.stale?'使用历史结果创建':'创建并运行'}</button></footer>
  </section></div>
}
