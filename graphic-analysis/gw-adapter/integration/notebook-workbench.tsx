import React, {createContext, useContext, useEffect, useMemo, useRef, useState} from 'react';
import {runInAction} from 'mobx';
import {observer} from 'mobx-react-lite';
import {useVizStore, useCompututaion} from '../../../graphic-walker/packages/graphic-walker/src/store';
import {useRenderer} from '../../../graphic-walker/packages/graphic-walker/src/renderer/hooks';
import {getMeaAggKey} from '../../../graphic-walker/packages/graphic-walker/src/utils';
import {getViewEncodingFields} from '../../../graphic-walker/packages/graphic-walker/src/store/storeStateLib';
import FilterEditDialog from '../../../graphic-walker/packages/graphic-walker/src/fields/filterField/filterEditDialog';
import {PivotTableCore} from '../../../graphic-walker/packages/graphic-walker/src/components/pivotTable/core';
import {useAppRootContext} from '../../../graphic-walker/packages/graphic-walker/src/components/appRoot';
import {COUNT_FIELD_ID} from '../../../graphic-walker/packages/graphic-walker/src/constants';
import {movePivotEntry, movePivotMetrics, notebookTableColumns, notebookViewKind, pivotEntries, selectNotebookView} from './notebook-pivot.mjs';
import {CompleteResultBrowser,NotebookDrillContext} from './notebook-table-browser';
import {resultColumns} from './table-browser.mjs';

export const NotebookSourceContext=createContext<any>({});
const marks=[['bar','柱状图'],['line','折线图'],['area','面积图'],['arc','饼图'],['point','散点图'],['rect','热力图']];
const aggregates=[['sum','合计'],['mean','平均'],['min','最小'],['max','最大'],['count','计数'],['distinctCount','去重计数']];

export function addEncoding(store:any, fid:string, channel:string){
  if(channel==='filters'){
    const existing=store.currentEncodings.filters.findIndex((f:any)=>f.fid===fid);
    if(existing>=0){store.setFilterEditing(existing);return;}
  }
  for(const source of ['dimensions','measures']){
    const index=store.currentEncodings[source].findIndex((f:any)=>f.fid===fid);
    if(index>=0){store.moveField(source,index,channel,store.currentEncodings[channel].length);return;}
  }
}
/** Change only visual encodings; filters and the immutable input stay intact. */
export function changeChartType(store:any,mark:string){
  const from=store.config.geoms[0];
  if(mark==='arc'&&from!=='arc'){
    if(!store.currentEncodings.color.length&&store.currentEncodings.columns.length)store.moveField('columns',0,'color',0);
    if(!store.currentEncodings.theta.length&&store.currentEncodings.rows.length)store.moveField('rows',0,'theta',0);
  }else if(from==='arc'&&mark!=='arc'){
    if(!store.currentEncodings.columns.length&&store.currentEncodings.color.length)store.moveField('color',0,'columns',0);
    if(!store.currentEncodings.rows.length&&store.currentEncodings.theta.length)store.moveField('theta',0,'rows',0);
  }
  store.setVisualConfig('geoms',[mark]);
}

const ChartTable=observer(function ChartTable(){
  const s=useVizStore(),computation=useCompututaion(),appRoot=useAppRootContext(),source=useContext(NotebookSourceContext);
  const {viewData,loading,parsed}=useRenderer({allFields:s.allFields,viewDimensions:s.viewDimensions,viewMeasures:s.viewMeasures,filters:s.viewFilters,defaultAggregated:s.config.defaultAggregated,sort:s.sort,limit:s.limit,folds:s.config.folds,timezoneDisplayOffset:s.config.timezoneDisplayOffset,computationFunction:computation});
  // This data view owns rendering while the chart renderer is unmounted.
  useEffect(()=>{if(!loading&&parsed.workflow.length)appRoot.current?.updateRenderStatus('idle')},[loading,parsed]);
  const order=!s.config.defaultAggregated&&s.config.geoms[0]==='table'?((s.layout as any).notebookTable?.columnOrder??source.fields?.map((f:any)=>f.fid)??[]):[];
  const visible=getViewEncodingFields(s.currentEncodings,s.config.geoms[0]);
  const columns=resultColumns(notebookTableColumns(visible,s.config.defaultAggregated,getMeaAggKey,order),viewData);
  return <div className="nw-table"><p>当前视图的平面数据 · 使用相同的筛选和聚合；交叉汇总请切换到「透视表」</p><CompleteResultBrowser key={`${source.inputKey??''}:${s.currentVis.visId}`} columns={columns} rows={viewData} loading={loading} height={520} label="当前完整视图结果" note={s.limit>0?`图表已限定最多 ${s.limit} 行；交互仅在该结果集合内进行。`:'分页、筛选和排序仅改变浏览视图，不修改图表或重新执行分析。'}/></div>;
});

const NotebookPivot=observer(function NotebookPivot({allowCollapse}: {allowCollapse:boolean}){
  const s=useVizStore(),computation=useCompututaion(),appRoot=useAppRootContext(),source=useContext(NotebookSourceContext);
  const enc=s.currentEncodings;
  const fields=useMemo(()=>[...enc.dimensions,...enc.measures],[enc.dimensions,enc.measures]);
  const [error,setError]=useState('');
  return <div className="nw-pivot" data-testid="notebook-pivot-preview">
    {error&&<p role="alert" className="nw-error">{error}</p>}
    <NotebookDrillContext.Provider value={{fields:source.fields??fields,filters:enc.filters,folds:s.config.folds,limit:s.config.limit,computation,inputKey:source.inputKey}}><PivotTableCore computation={computation} fields={fields} rows={enc.rows} columns={enc.columns}
      filters={enc.filters} defaultAggregated={s.config.defaultAggregated} folds={s.config.folds}
      limit={s.config.limit} timezoneDisplayOffset={s.config.timezoneDisplayOffset}
      showTableSummary={s.layout.showTableSummary} numberFormat={s.layout.format?.numberFormat}
      disableCollapse={!allowCollapse} onError={e=>setError(e.message)}
      onRenderStatusChange={status=>{if(status==='computing')setError('');appRoot.current?.updateRenderStatus(status)}}
      emptyContent={<p className="nw-help">选择行维度、列维度与指标，建立透视表。</p>}/></NotebookDrillContext.Provider>
  </div>;
});

const css=`
.nw{height:100%;min-height:0;display:flex;flex-direction:column;color:#192137;font:13px Inter,"Segoe UI","Microsoft YaHei",sans-serif;background:white;--line:#e7e9f1;--muted:#7884a1}
.nw *{box-sizing:border-box}.nw button,.nw input,.nw select{font:inherit}.nw button,.nw select{cursor:pointer}.nw button:disabled{opacity:.35;cursor:default}.nw button:focus-visible,.nw input:focus,.nw select:focus{outline:2px solid #a9a0ef;outline-offset:1px}
.nw button{border:0;background:transparent;color:inherit}.nw input,.nw select{background:#fff;color:inherit;border:1px solid #d9deea;border-radius:4px;padding:7px 9px;min-width:0}.nw select{max-width:100%}
.nw-top{display:flex;align-items:center;min-height:48px;border-bottom:1px solid var(--line);gap:10px;padding:8px 16px;flex-shrink:0;flex-wrap:wrap}.nw-source{width:230px;border-right:1px solid var(--line);padding-right:16px}.nw-source select{width:100%;background:#f7f8fb;border-color:transparent;font-family:ui-monospace,monospace}.nw-filter-select{width:130px;color:var(--muted)!important;border:0!important}
.nw-filter{display:flex;align-items:center;border:1px solid var(--line);border-radius:4px;background:#f8f7fd;font-size:12px;padding:3px 6px;gap:6px}.nw-filter button:last-child{color:var(--muted)}.nw-switch{display:flex;margin-left:auto;background:#f4f5f8;border-radius:4px;padding:2px;gap:2px}.nw-switch button{padding:4px 14px;color:var(--muted)}.nw-switch button[aria-pressed=true]{background:white;border:1px solid #dddfea;border-radius:3px;color:#514783}
.nw-charts{border-bottom:1px solid var(--line);padding:5px 14px;display:flex;gap:10px;flex-shrink:0}.nw-charts button[aria-current=true]{color:#61549b;border-bottom:2px solid #8475c4}.nw-main{display:grid;grid-template-columns:230px 255px minmax(260px,1fr);flex:1;min-height:0;overflow:auto}.nw-fields,.nw-config{overflow:auto;border-right:1px solid var(--line);padding:20px 16px;min-height:0;overscroll-behavior:contain}.nw-fields h3{margin:0 0 14px;font-size:15px}.nw-search{width:100%;margin-bottom:22px}.nw-group-title{font-size:11px;font-weight:600;letter-spacing:.07em;color:var(--muted);margin:0 0 10px}.nw-field{display:flex;align-items:center;gap:8px;width:100%;text-align:left;padding:7px 5px!important;border-radius:4px!important;overflow:hidden}.nw-field:hover{background:#f6f5fa}.nw-field-icon{font-size:17px;color:#8791ae;width:19px;flex-shrink:0}.nw-field-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.nw-field-target{font-size:10px;color:#8173b5;margin-left:auto}.nw-field-group{margin-bottom:25px}.nw-help{font-size:11px;line-height:1.7;color:var(--muted);margin-top:24px}
.nw-config{padding:18px}.nw-chart-type{width:100%;margin-bottom:18px}.nw-tabs{display:flex;background:#f4f5f8;border-radius:5px;padding:2px;margin-bottom:22px}.nw-tabs button{flex:1;padding:5px;color:var(--muted)}.nw-tabs button[aria-selected=true]{background:white;border:1px solid #d9deea;border-radius:4px;color:#192137}.nw-channel{margin:0 0 22px}.nw-channel h4{font-size:14px;margin:0 0 10px;font-weight:600}.nw-channel[data-active=true]{outline:2px solid #c2b7ee;outline-offset:5px;border-radius:3px}.nw-pill{display:flex;align-items:center;gap:5px;border:1px solid #d9deea;border-radius:4px;padding:5px 7px;margin:6px 0;min-height:34px}.nw-pill-name{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}.nw-pill select{font-size:10px;border:0;background:#f5f5f9;padding:2px;max-width:70px}.nw-pill button{color:var(--muted)}.nw-add-field{width:100%;border:1px dashed #d9deea!important;color:#8a94ac!important;background:#fff!important;text-align:left!important;padding:8px!important;border-radius:4px}.nw-channel select.nw-add-field{font-size:12px}.nw-style label{display:flex;flex-direction:column;gap:8px;margin:18px 0}.nw-style label.nw-check{flex-direction:row;align-items:center}.nw-secondary{border:1px solid #d9deea!important;border-radius:4px!important;padding:8px 10px!important;width:100%;color:#61549b!important}
.nw-preview{min-width:0;min-height:0;display:flex;flex-direction:column;background:#fff;overflow:hidden}.nw-preview-header{display:flex;padding:18px 20px 10px;align-items:center;gap:8px;flex-shrink:0}.nw-title{border:0!important;flex:1;width:0;color:#6e7b9d!important;font-size:15px!important;padding:4px!important}.nw-tools{display:flex;gap:12px;color:var(--muted);font-size:17px}.nw-chart{flex:1;min-height:0;min-width:0;position:relative;overflow:hidden;padding:12px}.nw-table{height:100%;overflow:auto;padding:12px 20px}.nw-table>p{color:var(--muted);font-size:12px;margin-bottom:12px}.nw-style input[type=color]{width:100%;height:35px;padding:3px}.nw-collapse{font-size:18px;margin-left:auto;color:var(--muted)!important}
.nw-fields-hidden .nw-main{grid-template-columns:255px minmax(260px,1fr)}.nw-fields-hidden .nw-fields{display:none}.nw-config-hidden .nw-main{grid-template-columns:230px minmax(260px,1fr)}.nw-config-hidden .nw-config{display:none}.nw-fields-hidden.nw-config-hidden .nw-main{grid-template-columns:minmax(260px,1fr)}
.nw-type-top{width:110px}.nw-new-pivot{font-size:12px!important;color:#61549b!important;white-space:nowrap}.nw-source-note{width:100%;margin:0;font-size:11px;line-height:1.5;color:var(--muted)}.nw-config-heading{display:flex;align-items:center;margin-bottom:16px}.nw-config-heading strong{font-size:14px}.nw-pivot-guidance{font-size:12px;line-height:1.7;background:#f7f6fc;padding:9px;border-radius:4px;margin:0 0 18px;color:#5f6380}.nw-pivot{flex:1;min-height:0;overflow:auto;padding:12px}.nw-pivot-pill{display:grid;grid-template-columns:minmax(0,1fr) 42px 18px;gap:5px}.nw-pivot-pill .nw-pill-name{grid-column:1;grid-row:1}.nw-pivot-pill select{grid-column:1;grid-row:2;width:100%;max-width:none}.nw-pivot-pill .nw-order{grid-column:2;grid-row:1 / span 2;display:flex}.nw-pivot-pill>button{grid-column:3;grid-row:1 / span 2}.nw-order button{padding:3px}.nw-pivot-options{border-top:1px solid var(--line)}.nw-error{color:#b3261e;background:#fff4f3;padding:8px;white-space:pre-wrap}.nw-charts{overflow-x:auto}.nw-charts button{white-space:nowrap}
@media(max-width:900px){.nw-main{grid-template-columns:190px 215px minmax(260px,1fr)}.nw-fields,.nw-config{padding:14px 12px}.nw-source{width:190px}.nw-fields-hidden .nw-main{grid-template-columns:215px minmax(260px,1fr)}.nw-config-hidden .nw-main{grid-template-columns:190px minmax(260px,1fr)}}
`;

export const NotebookWorkbench=observer(function NotebookWorkbench({chart,dialogs}:any){
  const s=useVizStore(),source=useContext(NotebookSourceContext);
  const [search,setSearch]=useState(''),[tab,setTab]=useState('data'),[dataPreview,setDataPreview]=useState(false),[target,setTarget]=useState(''),[hideFields,setHideFields]=useState(false),[hideConfig,setHideConfig]=useState(false);
  const allowCollapse=(s.layout as any).notebookPivot?.allowCollapse!==false;
  const previousViews=useRef<Record<string,string>>({});
  const enc:any=s.currentEncodings,mark=s.config.geoms[0],pie=mark==='arc',pivot=mark==='table';
  const view=notebookViewKind(s.currentVis,dataPreview);
  const fields=[...enc.measures,...enc.dimensions];
  const channels=pie?[['theta','大小'],['color','颜色'],['columns','水平分面'],['rows','垂直分面'],['details','提示信息'],['text','标签']]:[['columns','横轴'],['rows','纵轴'],['color','颜色'],['size','大小'],['details','提示信息'],['text','标签']];
  const metricEntries=pivotEntries(enc,'metrics');
  const metricAxes=[...new Set(metricEntries.map((entry:any)=>entry.channel))];
  const metricAxis=metricAxes.length>1?'mixed':metricAxes[0]??'columns';
  const showView=(kind:string,forceNew=false)=>{
    if(kind==='data'){setDataPreview(true);return;}
    const previousKind=notebookViewKind(s.currentVis);
    if(previousKind!=='data')previousViews.current[previousKind]=s.currentVis.visId;
    runInAction(()=>{previousViews.current[kind]=selectNotebookView(s,kind,{preferredId:previousViews.current[kind],forceNew})});
    setDataPreview(false);setTarget('');setTab('data');setHideConfig(false);
  };
  const add=(fid:string,channel:string)=>{if(fid)addEncoding(s,fid,channel)};
  const addPivot=(fid:string,role:string)=>{
    const field=fields.find(f=>f.fid===fid),isMetric=role==='metrics';
    if(!field||field.analyticType!==(isMetric?'measure':'dimension'))return;
    const axis=isMetric?(metricAxis==='rows'?'rows':'columns'):role;
    if(!isMetric&&enc[axis].some((f:any)=>f.fid===fid))return;
    add(fid,axis);
  };
  const channel=(key:string,label:string)=><section className="nw-channel" data-active={target===key} key={key} onClick={()=>setTarget(key)} onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();add(e.dataTransfer.getData('application/gw-field'),key)}}>
    <h4>{label}</h4>{enc[key].map((f:any,i:number)=><div className="nw-pill" key={i}><span className="nw-field-icon">{f.analyticType==='measure'?'#':'A'}</span><span className="nw-pill-name" title={f.name}>{f.name}</span>{f.analyticType==='measure'&&<select aria-label={`${label} ${f.name} 聚合`} value={f.aggName??'sum'} onChange={e=>s.setFieldAggregator(key as any,i,e.target.value as any)}>{aggregates.map(([v,l])=><option key={v} value={v}>{l}</option>)}</select>}<button aria-label={`移除${label} ${f.name}`} onClick={()=>s.removeField(key as any,i)}>×</button></div>)}
    <select className="nw-add-field" aria-label={`添加${label}字段`} value="" onChange={e=>add(e.target.value,key)}><option value="">＋ 选择或拖入字段</option>{fields.map((f:any)=><option key={f.fid} value={f.fid}>{f.name}</option>)}</select>
  </section>;
  const pivotSection=(role:string,label:string)=>{
    const entries=pivotEntries(enc,role),metrics=role==='metrics';
    return <section className="nw-channel" data-active={target===role} key={role} onClick={()=>setTarget(role)}
      onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();addPivot(e.dataTransfer.getData('application/gw-field'),role)}}>
      <h4>{label}</h4>{entries.map(({field:f,channel:key,index:i}:any,position:number)=><div className="nw-pill nw-pivot-pill" key={`${key}-${i}`}>
        <span className="nw-pill-name" title={f.name}>{f.fid===COUNT_FIELD_ID?'记录数':f.name}</span>
        {metrics&&<select aria-label={`${label} ${f.name} 聚合`} value={f.aggName??'sum'} disabled={(f.fid===COUNT_FIELD_ID&&f.aggName==='sum')||f.aggName==='expr'} onChange={e=>s.setFieldAggregator(key as any,i,e.target.value as any)}>
          {!aggregates.some(([value])=>value===f.aggName)&&f.aggName&&<option value={f.aggName}>{f.aggName}</option>}
          {aggregates.filter(([value])=>f.fid!==COUNT_FIELD_ID||value==='sum'||value===f.aggName).map(([v,l])=><option key={v} value={v}>{f.fid===COUNT_FIELD_ID?(v==='sum'?'记录数':`原有：${l}`):l}</option>)}
        </select>}
        <div className="nw-order"><button aria-label={`上移${label} ${f.name}`} disabled={position===0||entries[position-1].channel!==key} onClick={()=>movePivotEntry(s,role,position,-1)}>↑</button><button aria-label={`下移${label} ${f.name}`} disabled={position===entries.length-1||entries[position+1].channel!==key} onClick={()=>movePivotEntry(s,role,position,1)}>↓</button></div>
        <button aria-label={`移除${label} ${f.name}`} onClick={()=>s.removeField(key as any,i)}>×</button>
      </div>)}
      <select className="nw-add-field" aria-label={`添加${label}字段`} value="" onChange={e=>addPivot(e.target.value,role)}><option value="">＋ 选择或拖入{metrics?'指标':'维度'}</option>{fields.filter(f=>f.analyticType===(metrics?'measure':'dimension')).map((f:any)=><option key={f.fid} value={f.fid}>{f.fid===COUNT_FIELD_ID?'记录数':f.name}</option>)}</select>
    </section>;
  };
  return <div className={`nw ${hideFields?'nw-fields-hidden':''} ${hideConfig?'nw-config-hidden':''}`} data-testid="notebook-visual-editor"><style>{css}</style>
    <div className="nw-top"><div className="nw-source"><select aria-label="图表数据来源" value={source.name??''} disabled={!source.onSelect} onChange={e=>source.onSelect?.(e.target.value)}>{(source.names?.length?source.names:[source.name||'当前输入']).map((n:string)=><option key={n} value={n}>{n}</option>)}</select></div>
      <select className="nw-filter-select" aria-label="添加图表筛选" value="" onChange={e=>add(e.target.value,'filters')}><option value="">☷ 添加筛选</option>{fields.map((f:any)=><option key={f.fid} value={f.fid}>{f.name}</option>)}</select>
      {enc.filters.map((f:any,i:number)=><span className="nw-filter" key={i}><button onClick={()=>s.setFilterEditing(i)}>{f.name}{f.rule?' · 已筛选':''}</button><button aria-label={`移除筛选 ${f.name}`} onClick={()=>s.removeField('filters',i)}>×</button></span>)}
      {(hideFields||hideConfig)&&<button onClick={()=>{setHideFields(false);setHideConfig(false)}}>显示配置</button>}
      <div className="nw-switch" aria-label="展示方式"><button aria-pressed={view==='chart'} onClick={()=>showView('chart')}>图表</button><button aria-pressed={view==='data'} onClick={()=>showView('data')}>数据表</button><button aria-pressed={view==='pivot'} onClick={()=>showView('pivot')}>透视表</button></div>
      {!pivot&&<select className="nw-type-top" aria-label="图表类型" value={mark} onChange={e=>{changeChartType(s,e.target.value);setDataPreview(false)}}>{!marks.some(([v])=>v===mark)&&<option value={mark}>{mark}</option>}{marks.map(([v,l])=><option key={v} value={v}>{l}</option>)}</select>}
      <button className="nw-new-pivot" onClick={()=>showView('pivot',true)} title="在当前块中新增透视视图，保留已有图表并复制当前筛选">＋ 新建透视视图</button>
      <p className="nw-source-note">本块所有视图共用数据来源；使用不同数据请添加新的可视化块。</p>
    </div>
    {s.visLength>1&&<div className="nw-charts">{s.exportCode().map((c:any,i:number)=><button key={c.visId} aria-current={i===s.visIndex} onClick={()=>{s.selectVisualization(i);setDataPreview(false);setTarget('')}}>{c.config.geoms[0]==='table'?'▦ ':'▥ '}{c.name}</button>)}</div>}
    <div className="nw-main"><aside className="nw-fields"><h3 style={{display:'flex'}}>数据<button className="nw-collapse" aria-label="折叠字段列表" onClick={()=>setHideFields(true)}>«</button></h3><input className="nw-search" aria-label="搜索图表字段" placeholder="搜索字段…" value={search} onChange={e=>setSearch(e.target.value)}/>
      {['measures','dimensions'].map(group=><div className="nw-field-group" key={group}><div className="nw-group-title">{group==='measures'?'度量 · MEASURES':'维度 · DIMENSIONS'}</div>{enc[group].filter((f:any)=>(f.name??f.fid).toLowerCase().includes(search.toLowerCase())).map((f:any)=><button className="nw-field" key={f.fid} draggable onDragStart={e=>e.dataTransfer.setData('application/gw-field',f.fid)} onClick={()=>pivot?addPivot(f.fid,group==='measures'?'metrics':(['rows','columns'].includes(target)?target:'rows')):add(f.fid,target||(group==='measures'?(pie?'theta':'rows'):(pie?'color':'columns')))} title={`点击添加到${target||'配置'}，或拖到配置区`}><span className="nw-field-icon">{group==='measures'?'#':f.semanticType==='temporal'?'◷':'A'}</span><span className="nw-field-name">{f.fid===COUNT_FIELD_ID?'记录数':f.name}</span>{(pivot?['rows','columns']:channels.map(([key])=>key)).some(k=>enc[k].some((v:any)=>v.fid===f.fid))&&<span className="nw-field-target">●</span>}</button>)}</div>)}
      <p className="nw-help">点击字段添加到配置，或拖入右侧区域。点击配置项后，再点字段可指定位置。</p>
    </aside>
    <aside className="nw-config"><div className="nw-config-heading"><strong>{pivot?'透视配置':'图表配置'}</strong><button className="nw-collapse" aria-label="折叠图表配置" onClick={()=>setHideConfig(true)}>«</button></div>
      {pivot?<>
        <p className="nw-pivot-guidance">需要更多维度时选择明细数据。记录数统计当前输入行数；汇总表已有次数请使用该字段求和。</p>
        {pivotSection('rows','行维度')}{pivotSection('columns','列维度')}{pivotSection('metrics','指标')}
        <div className="nw-style nw-pivot-options">
          <label>指标排列<select aria-label="透视指标排列" value={metricAxis} onChange={e=>movePivotMetrics(s,e.target.value)}>{metricAxis==='mixed'&&<option value="mixed">沿用行列两侧配置</option>}<option value="columns">列方向</option><option value="rows">行方向</option></select></label>
          <label className="nw-check"><input aria-label="透视聚合指标" type="checkbox" checked={s.config.defaultAggregated} onChange={e=>s.setVisualConfig('defaultAggregated',e.target.checked)}/>聚合指标</label>
          {!s.config.defaultAggregated&&<p className="nw-help">未聚合时，每个行列组合必须唯一。</p>}
          <label className="nw-check"><input aria-label="显示透视小计和总计" type="checkbox" checked={!!s.layout.showTableSummary} disabled={!s.config.defaultAggregated} onChange={e=>s.setVisualLayout('showTableSummary',e.target.checked)}/>小计 / 总计</label>
          <label className="nw-check"><input aria-label="允许透视展开和收起" type="checkbox" checked={allowCollapse} disabled={!s.config.defaultAggregated} onChange={e=>s.setVisualLayout('notebookPivot' as any,{...(s.layout as any).notebookPivot,allowCollapse:e.target.checked} as any)}/>允许展开 / 收起</label>
          <label>数字格式<input aria-label="透视数字格式" value={s.layout.format?.numberFormat??''} placeholder=",.2f" onChange={e=>s.setVisualLayout('format',{...s.layout.format,numberFormat:e.target.value||undefined})}/></label>
        </div>
      </>:<>
      <div className="nw-tabs" role="tablist" aria-label="图表设置"><button role="tab" aria-selected={tab==='data'} onClick={()=>setTab('data')}>数据</button><button role="tab" aria-selected={tab==='style'} onClick={()=>setTab('style')}>样式</button></div>
      {tab==='data'?<>{channels.map(([k,l])=>channel(k,l))}</>:<div className="nw-style"><label>主色<input aria-label="图表主色" type="color" value={s.layout.primaryColor??'#507eae'} onChange={e=>s.setVisualLayout('primaryColor',e.target.value)}/></label><label>背景<input aria-label="图表背景" type="color" value={s.layout.background??'#ffffff'} onChange={e=>s.setVisualLayout('background',e.target.value)}/></label><label>数字格式<input aria-label="图表数字格式" value={s.layout.format?.numberFormat??''} placeholder=",.2f" onChange={e=>s.setVisualLayout('format',{...s.layout.format,numberFormat:e.target.value||undefined})}/></label><label className="nw-check"><input type="checkbox" checked={s.layout.zeroScale} onChange={e=>s.setVisualLayout('zeroScale',e.target.checked)}/>数轴从零开始</label><label className="nw-check"><input type="checkbox" checked={s.layout.interactiveScale} onChange={e=>s.setVisualLayout('interactiveScale',e.target.checked)}/>允许缩放和平移</label><button className="nw-secondary" onClick={()=>s.setShowVisualConfigPanel(true)}>更多样式设置</button></div>}
      </>}
    </aside>
    <main className="nw-preview"><div className="nw-preview-header"><input className="nw-title" aria-label="可视化标题" value={s.currentVis.name??''} onChange={e=>s.setVisName(s.visIndex,e.target.value)}/><div className="nw-tools"><button aria-label="撤销图表修改" disabled={!s.canUndo} onClick={()=>s.undo()}>↶</button><button aria-label="重做图表修改" disabled={!s.canRedo} onClick={()=>s.redo()}>↷</button><button aria-label="新建图表视图" onClick={()=>showView('chart',true)}>＋</button></div></div>
      {view==='data'?<ChartTable/>:pivot?<NotebookPivot key={s.currentVis.visId} allowCollapse={allowCollapse}/>:<div className="nw-chart" data-gw-chart-viewport onMouseLeave={()=>s.closeEmbededMenu()}>{chart}</div>}
    </main></div><FilterEditDialog/>{dialogs}
  </div>;
});
