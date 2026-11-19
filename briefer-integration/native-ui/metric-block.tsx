import React,{useEffect,useMemo,useState} from 'react';
import NumberView from 'briefer-original:number-view';
import {runtime} from './runtime';
import {defaultMetric,metricAggregations,metricQuery,metricNumberInput,metricNumberResult,metricValue} from './metric-model.mjs';

class MetricBoundary extends React.Component<any,{error:string}>{state={error:''};static getDerivedStateFromError(error:any){return {error:error.message}}render(){return this.state.error?<p role="alert" style={{padding:20,color:'#b91c1c'}}>指标显示失败：{this.state.error}</p>:this.props.children}}

/** Reuses the fixed-output query boundary and Briefer's native Number renderer. */
export default function MetricBlock({documentId,blockId,output,config,editable,title,onChange,fill=false,hideTitle=false}:any){
  const metric={...defaultMetric,...config.display.metric};
  const [result,setResult]=useState<any>(null),[loading,setLoading]=useState(false),[error,setError]=useState(''),[settings,setSettings]=useState(!metric.field);
  const key=JSON.stringify([output.outputId,output.rowCount,metric.field,metric.aggregation]);
  useEffect(()=>{let alive=true;setLoading(true);setError('');setResult(null);
    const query=async()=>{
      const request=metricQuery(metric,output.columns);
      if(output.rowCount===0)return null;
      const value=await runtime.rpc('gw.query',{documentId,blockId,outputId:output.outputId,published:!runtime.route.endsWith('/edit'),query:request});
      return metricValue(value.rows??value);
    };
    void query().then(value=>{if(alive)setResult(value===null?null:metricNumberResult(value))}).catch(e=>{if(alive)setError(e.message)}).finally(()=>{if(alive)setLoading(false)});
    return()=>{alive=false};
  },[documentId,blockId,key]);
  const input=useMemo(()=>metricNumberInput(metric),[JSON.stringify(metric)]);
  const change=(patch:any)=>onChange({...config,display:{...config.display,metric:{...metric,...patch}}});
  return <div data-notebook-metric style={{padding:fill?'8px 14px':'12px 18px',height:fill?'100%':undefined,minHeight:fill?0:220,display:'flex',flexDirection:'column'}}>
    {editable&&<button type="button" aria-expanded={settings} onClick={()=>setSettings(!settings)} style={{alignSelf:'flex-end',fontSize:12,color:'#726397'}}>指标设置</button>}
    {editable&&settings&&<div aria-label="指标设置" style={{display:'flex',gap:12,flexWrap:'wrap',padding:'8px 0 14px',fontSize:12,borderBottom:'1px solid #eee'}}>
      <label>字段 <select aria-label="指标字段" value={metric.field} onChange={e=>change({field:e.target.value})}><option value="">选择字段</option>{output.columns.map((c:any)=><option key={c.key} value={c.key}>{c.label??c.key}</option>)}</select></label>
      <label>聚合 <select aria-label="指标聚合" value={metric.aggregation} onChange={e=>change({aggregation:e.target.value})}>{metricAggregations.map(([v,l])=><option value={v} key={v}>{l}</option>)}</select></label>
      <label>小数位 <input aria-label="指标小数位" type="number" min={0} max={8} value={metric.decimals} onChange={e=>change({decimals:Math.max(0,Math.min(8,Number(e.target.value)))})} style={{width:46}}/></label>
      <label>前缀 <input aria-label="指标前缀" value={metric.prefix} onChange={e=>change({prefix:e.target.value})} style={{width:64}}/></label>
      <label>后缀 <input aria-label="指标后缀" value={metric.suffix} onChange={e=>change({suffix:e.target.value})} style={{width:64}}/></label>
      <label><input type="checkbox" aria-label="指标千位分隔" checked={metric.separator} onChange={e=>change({separator:e.target.checked})}/> 千位分隔</label>
    </div>}
    {error?<p role="alert" style={{color:'#b91c1c',padding:24}}>{error}</p>:!loading&&!result?<div role="status" style={{textAlign:'center',padding:20,color:'#8590a5'}}><div style={{fontSize:32}}>—</div>暂无有效数值</div>:<div style={fill?{flex:'1 1 0',minHeight:0,height:'100%'}:{height:192,flex:'0 0 192px',minHeight:192}}><MetricBoundary key={JSON.stringify([key,metric])}><NumberView title={title||metric.field} input={input} result={result} loading={loading} tooManyDataPointsHidden error={null} dataframe={null} controlsHidden isFullScreen={false} isHidden={false} hasControls={false} isEditable={editable} onHideTooManyDataPointsWarning={()=>{}} onNewSQL={()=>{}} onToggleHidden={()=>{}}/></MetricBoundary></div>}
    {!hideTitle&&<div style={{textAlign:'center',fontSize:14,color:'#566078',paddingBottom:18}}>{title||metric.field}</div>}
  </div>;
}
