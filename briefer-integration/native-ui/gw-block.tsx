import React,{useCallback,useEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import LegacyV2 from 'briefer-original:visualizationV2';
import MetricBlock from './metric-block';
import MetricNotebookCard from './metric-notebook-card';
import {runtime} from './runtime';
import {defaultGwConfig,readGwConfig,fieldsFromColumns,validateSpecFields,inputSignature,outputMatchesInput,isEmptyLegacyV2,legacyGwConfig} from './gw-contract.mjs';
import {blockPresentation,chartPresentationMode} from './presentation-model.mjs';
import {PresentationEvidence} from './presentation';

const clone=(value:any)=>JSON.parse(JSON.stringify(value));
function useAttributes(block:any){const [value,setValue]=useState(()=>block.getAttributes());useEffect(()=>{const update=()=>setValue(block.getAttributes());update();block.observeDeep(update);return()=>block.unobserveDeep(update)},[block]);return value}
function useFrames(dataframes:any){const [value,setValue]=useState<any[]>([]);useEffect(()=>{const update=()=>setValue(dataframes?Array.from(dataframes.values()):[]);update();dataframes?.observeDeep(update);return()=>dataframes?.unobserveDeep(update)},[dataframes]);return value}
function mutate(block:any,fn:()=>void){if(block.doc)block.doc.transact(fn,'gw-block');else fn()}
function backup(attrs:any){return clone(Object.fromEntries(Object.entries(attrs).filter(([key])=>!['renderer','gw','gwLegacyBackup'].includes(key))))}
function activateGw(block:any,attrs:any){mutate(block,()=>{block.setAttribute('gwLegacyBackup',backup(attrs));block.setAttribute('renderer','gw');block.setAttribute('gw',legacyGwConfig(attrs));block.setAttribute('type','VISUALIZATION_V2');block.setAttribute('output',null);block.setAttribute('error',null)})}

export function LegacyGwBoundary({Legacy,legacyKind,...props}:any){
  const attrs=useAttributes(props.block);
  if(attrs.renderer==='gw')return <GwNotebookBlock {...props}/>;
  const editable=props.isEditable&&!props.isPublicMode;
  return <div className="gw-legacy-boundary"><div style={{display:'flex',alignItems:'center',gap:10,padding:'6px 12px',fontSize:12,borderBottom:'1px solid #e5e7eb',color:'#6b7280'}}><span>已有 Briefer {legacyKind==='pivot'?'透视表':'图表'}</span>{editable&&<button type="button" className="text-primary-600 hover:underline" onClick={()=>activateGw(props.block,attrs)}>使用 GW 编辑（保留原配置）</button>}</div><Legacy {...props}/></div>;
}

/** VisualizationV2 is a compatibility carrier; renderer explicitly determines ownership. */
export default function GwVisualizationBlock(props:any){
  const attrs=useAttributes(props.block);
  const empty=props.isEditable&&!props.isPublicMode&&!['number','trend'].includes(attrs.input?.chartType)&&isEmptyLegacyV2(attrs);
  useEffect(()=>{if(empty)mutate(props.block,()=>{props.block.setAttribute('renderer','gw');props.block.setAttribute('gw',defaultGwConfig({outputName:attrs.input?.dataframeName??''}))})},[empty,props.block]);
  if(attrs.renderer==='gw'&&attrs.gw?.display?.kind==='metric')return <MetricNotebookCard {...props} attrs={attrs}/>;
  return attrs.renderer==='gw'||empty?<GwNotebookBlock {...props}/>:<LegacyGwBoundary Legacy={LegacyV2} legacyKind="chart" {...props}/>;
}

export function GwNotebookBlock(props:any){
  const attrs=useAttributes(props.block),frames=useFrames(props.dataframes);
  const id=attrs.id,documentId=props.document?.id??runtime.activeId;
  const dashboard=!!props.isDashboard||(!!props.dashboardMode&&props.dashboardMode.position!=='expanded');
  const readOnly=!props.isEditable||!!props.isPublicMode||!runtime.route.endsWith('/edit');
  const editable=!readOnly&&!dashboard;
  let config:any,configError='';try{config=readGwConfig(attrs.gw)}catch(e:any){configError=e.message;config=defaultGwConfig()}
  const output=attrs.output?.kind==='gw'?attrs.output:null;
  const metric=config.display.kind==='metric';
  const [candidates,setCandidates]=useState<any[]>([]),[busy,setBusy]=useState(false),[error,setError]=useState(''),[status,setStatus]=useState('idle'),[pending,setPending]=useState(false),[expanded,setExpanded]=useState(false),[exporting,setExporting]=useState(false),[outputName,setOutputName]=useState('gw_result'),[materialized,setMaterialized]=useState('');
  const [preview,setPreview]=useState(false);
  const host=useRef<HTMLDivElement>(null),surface=useRef<any>(null),generation=useRef(0),latest=useRef<any>({}),busyRef=useRef(false),autoStarted=useRef(false);
  latest.current={config,output,readOnly,documentId};
  // Classified results open as a chart. Its explicit edit/view choice persists
  // in the existing display contract; legacy workspaces keep their editor mode.
  const presentation=blockPresentation(attrs),resultPresentation=presentation?.role==='result';
  const mode=chartPresentationMode(presentation,config.display,editable,preview);
  // Reserve room for chart tabs, toolbar and all encoding controls. The saved
  // block height remains untouched; chart fixed-size settings are independent.
  const displayHeight=metric?320:mode==='edit'?Math.max(720,config.display.height):config.display.height;
  useEffect(()=>setPreview(false),[id,editable]);
  const writeConfig=useCallback((next:any)=>{if(latest.current.readOnly)return;props.block.setAttribute('gw',clone(next))},[props.block]);
  const changeSpec=useCallback((spec:any)=>{const current=readGwConfig(props.block.getAttribute('gw'));if(JSON.stringify(current.spec)!==JSON.stringify(spec))writeConfig({...current,spec})},[writeConfig,props.block]);
  const pendingInput=useCallback((value:boolean)=>{setPending(value);(runtime as any).setWidgetPending?.(`gw:${documentId}:${id}`,value)},[documentId,id]);
  useEffect(()=>()=>{(runtime as any).setWidgetPending?.(`gw:${documentId}:${id}`,false)},[documentId,id]);
  const refreshOutputs=useCallback(async()=>{const value=await runtime.rpc('outputs.list',{documentId,blockId:id});setCandidates(value.outputs??[])},[documentId,id]);
  useEffect(()=>{let alive=true;const refresh=()=>runtime.rpc('outputs.list',{documentId,blockId:id}).then(v=>{if(alive)setCandidates(v.outputs??[])}).catch(()=>{});void refresh();const timer=setInterval(refresh,5000);return()=>{alive=false;clearInterval(timer)}},[documentId,id]);
  const names=Array.from(new Set([...candidates.map(c=>c.name),...frames.map(f=>f.name),config.input.outputName].filter(Boolean))) as string[];
  const currentMatch=outputMatchesInput(output,config.input);
  const outputUsable=!!output&&output.completeness==='complete'&&currentMatch;
  let fields:any[]=[];try{fields=fieldsFromColumns(output?.columns??[])}catch(e:any){configError=e.message}
  const schemaError=outputUsable?validateSpecFields(config.spec,fields):'';
  configError=configError||schemaError;
  const fieldKey=JSON.stringify(fields),inputKey=output?.outputId??'',specKey=JSON.stringify(config.spec);
  useEffect(()=>{
    if(metric||!host.current||!outputUsable||configError||config.display.collapsed&&!dashboard&&!expanded)return;
    const local=++generation.current,abort=new AbortController();let handle:any;
    setError('');
    const options={blockId:id,instanceId:crypto.randomUUID(),fields,spec:config.spec,mode,readOnly,fitToContainer:dashboard,inputKey,schemaHash:output?.schemaHash,appearance:'light',sourceName:config.input.outputName,sourceNames:names};
    import('/features/graphic-analysis/notebook.js').then(module=>module.mountGwBlock(host.current,options,{
      signal:abort.signal,
      query:async(query:any,context:any)=>{const active=latest.current.output;if(!active||active.outputId!==context.inputKey)throw new Error('输入已更新，请等待新结果。');return runtime.rpc('gw.query',{documentId,blockId:id,outputId:context.inputKey,published:!runtime.route.endsWith('/edit'),query})},
      // Read the current Yjs attribute, not the config captured by a React render.
      readSpec:()=>readGwConfig(props.block.getAttribute('gw')).spec,
      onConfigChange:changeSpec,onRenderState:setStatus,onPendingInput:pendingInput,onSelectInput:(name:string)=>latest.current.choose?.(name),
      onError:(value:any)=>setError(value.message),flush:()=>runtime.flush()
    })).then(value=>{handle=value;if(local!==generation.current||abort.signal.aborted)value.dispose();else surface.current=value}).catch(e=>{if(!abort.signal.aborted)setError(e.message)});
    return()=>{abort.abort();handle?.dispose();if(surface.current===handle)surface.current=null};
  },[id,documentId,metric,outputUsable,configError,config.display.collapsed,dashboard,expanded,fieldKey,inputKey]);
  useEffect(()=>{surface.current?.update({spec:config.spec,fields,mode,readOnly,inputKey,schemaHash:output?.schemaHash,sourceName:config.input.outputName,sourceNames:names})},[specKey,fieldKey,mode,readOnly,inputKey,JSON.stringify(names)]);
  useEffect(()=>{if(!host.current)return;const observer=new ResizeObserver(()=>surface.current?.resize());observer.observe(host.current);return()=>observer.disconnect()},[outputUsable]);
  const action=async(fn:()=>Promise<any>)=>{if(busyRef.current)return;busyRef.current=true;setBusy(true);setError('');try{await fn()}catch(e:any){setError(e.message)}finally{busyRef.current=false;setBusy(false)}};
  const run=(next=latest.current.config)=>action(async()=>{
    await surface.current?.prepareLeave();
    let prepared={...next,display:{...next.display,collapsed:false}};
    writeConfig(prepared);await runtime.flush();
    // A just-created native block has only a dataframe name. Resolve its
    // upstream owner after the block itself is persisted, so the catalog can
    // apply the block-order boundary before any query is issued.
    if(!prepared.input.producerBlockId&&prepared.input.outputName){
      const catalog=await runtime.rpc('outputs.list',{documentId,blockId:id});
      const selected=(catalog.outputs??[]).find((entry:any)=>entry.name===prepared.input.outputName&&!entry.stale);
      if(!selected)throw new Error('请先运行上游单元格，生成所选数据的有效结果。');
      prepared={...prepared,input:{...prepared.input,producerBlockId:selected.producerBlockId}};
      writeConfig(prepared);await runtime.flush();
    }
    const doc=runtime.getDocument(documentId);
    await runtime.rpc('run',{documentId,blockId:id,expectedRevision:doc.revision,operationId:crypto.randomUUID()});await refreshOutputs();
  });
  useEffect(()=>{
    // Native Visualization blocks may already have the latest upstream frame
    // selected. That is a completed new block even without a select change.
    if(!editable||attrs.renderer!=='gw'||output||!config.input.outputName||autoStarted.current||!runtime.getDocument(documentId).newBlocks.has(id))return;
    autoStarted.current=true;runtime.getDocument(documentId).newBlocks.delete(id);void run();
  },[editable,attrs.renderer,id,documentId,config.input.outputName,output]);
  const choose=(name:string)=>{const selected=candidates.find(c=>c.name===name);const next={...config,input:{...config.input,binding:'upstream',outputName:name,producerBlockId:selected?.producerBlockId??null,pinnedOutputId:undefined}};if(output&&inputSignature(next.input)===inputSignature(config.input))return;if(name)void run(next);else writeConfig(next)};
  latest.current.choose=choose;
  const changeMode=()=>action(async()=>{await surface.current?.prepareLeave();if(resultPresentation)writeConfig({...latest.current.config,display:{...latest.current.config.display,mode:mode==='edit'?'view':'edit'}});else setPreview(value=>!value)});
  const collapse=()=>action(async()=>{await surface.current?.prepareLeave();writeConfig({...latest.current.config,display:{...latest.current.config.display,collapsed:!latest.current.config.display.collapsed}})});
  const restore=()=>action(async()=>{await surface.current?.prepareLeave();const prior=attrs.gwLegacyBackup;if(!prior)return;mutate(props.block,()=>{Object.entries(prior).forEach(([key,value])=>props.block.setAttribute(key,value));props.block.removeAttribute('renderer');props.block.removeAttribute('gw');props.block.removeAttribute('gwLegacyBackup')})});
  const stale=!!output&&(!currentMatch||!!attrs.notebookStale||!!output.stale);
  const materialize=()=>action(async()=>{
    if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(outputName))throw new Error('输出名称需以英文字母或下划线开头，只能包含字母、数字和下划线。');
    await surface.current?.prepareLeave();await runtime.flush();
    const active=latest.current.output,doc=runtime.getDocument(documentId);
    if(!active?.outputId)throw new Error('请先运行 GW 块。');
    await runtime.rpc('gw.materialize',{documentId,blockId:id,outputId:active.outputId,outputName,expectedRevision:doc.revision,operationId:crypto.randomUUID()});
    setMaterialized(`已创建下游数据 ${outputName}`);setExporting(false);
  });
  const content=<section data-gw-block={id} data-gw-dashboard={dashboard} className="gw-notebook-block" style={{position:'relative',display:'flex',flexDirection:'column',height:dashboard?'100%':undefined,minHeight:0,minWidth:0,overflow:'hidden',border:dashboard?0:'1px solid #e5e7eb',borderRadius:dashboard?0:4,background:'#fff',...(expanded?{position:'fixed',inset:20,height:'auto',zIndex:1000,boxShadow:'0 12px 50px #0004'}:{})}}>
    <PresentationEvidence attrs={attrs} documentId={documentId} enabled={!props.isPublicMode&&!dashboard}/>
    {!dashboard&&<header ref={props.dragPreview as any} style={{display:'flex',flexShrink:0,alignItems:'center',flexWrap:'wrap',gap:8,padding:'8px 12px',borderBottom:'1px solid #e5e7eb',background:'#fafafa',fontSize:12}}>
      <strong style={{color:'#706195'}}>{metric?'指标':'图表'}</strong>{editable&&(!resultPresentation||mode==='edit')?<input aria-label={metric?'指标卡标题':'图表块标题'} value={attrs.title??''} placeholder={metric?'指标卡':'数据可视化'} onChange={e=>props.block.setAttribute('title',e.target.value)} style={{background:'transparent',border:0,flex:1,minWidth:100}}/>:<span style={{flex:1}}>{attrs.title|| (metric?'指标卡':'数据可视化')}</span>}
      {editable?<>
        {(!resultPresentation||mode==='edit')&&<><select aria-label="GW 输入数据帧" value={config.input.outputName} disabled={busy||pending} onChange={e=>choose(e.target.value)} style={{marginLeft:'auto',maxWidth:240,border:'1px solid #e5e7eb',borderRadius:4,padding:'3px 6px',background:'#fff'}}><option value="">选择上游结果</option>{names.map(name=><option key={name} value={name}>{name}</option>)}</select><button type="button" disabled={busy||pending||!config.input.outputName} onClick={()=>void run()} className="text-primary-600 disabled:opacity-40">{busy?'处理中…':'运行'}</button></>}
        {!metric&&<button type="button" onClick={()=>void changeMode()} disabled={busy||pending} className="text-primary-600">{mode==='edit'?'查看图表':'编辑图表'}</button>}<button type="button" onClick={()=>void collapse()} disabled={busy||pending} aria-label={config.display.collapsed?'展开 GW 块':'折叠 GW 块'}>{config.display.collapsed?'展开':'折叠'}</button>
      </>:<span style={{marginLeft:'auto',color:'#6b7280'}}>{config.input.outputName}</span>}
      <button type="button" onClick={()=>setExpanded(!expanded)} aria-label={expanded?'退出 GW 全屏':'全屏查看 GW'}>{expanded?'退出全屏':'全屏'}</button>
    </header>}
    {(configError||error||attrs.error)&&<div role="alert" style={{padding:'8px 12px',fontSize:12,color:'#b91c1c',background:'#fef2f2'}}>{configError||error||(typeof attrs.error==='string'?attrs.error:attrs.error.message)||'执行失败，请检查上游结果。'}{schemaError&&editable&&<button type="button" onClick={()=>writeConfig({...config,spec:{histories:[],chartId:null},display:{...config.display,mode:'edit'}})} style={{marginLeft:12,textDecoration:'underline'}}>按新字段重新配置</button>}</div>}
    {stale&&(dashboard?<span role="status" className="notebook-dashboard-result-notice" title="上游已变化 · 当前显示上次成功结果，请更新分析。" aria-label="上游已变化 · 当前显示上次成功结果，请更新分析。">⚠</span>:resultPresentation&&<div role="status" className="notebook-presentation-notice notebook-presentation-notice--stale">上游已变化 · 当前显示上次成功结果，请更新分析。</div>)}
    {(!config.display.collapsed||dashboard||expanded)&&<>
      {!dashboard&&output&&(!resultPresentation||mode==='edit')&&<div style={{display:'flex',flexShrink:0,gap:12,padding:'5px 12px',fontSize:11,color:stale?'#92400e':'#6b7280'}}><span>{output.rowCount?.toLocaleString()} 行</span><span>{output.columns?.length} 列</span><span>{output.executedAt?new Date(output.executedAt).toLocaleString():''}</span>{output.runId&&<span title={output.runId}>运行 {output.runId.slice(0,8)}</span>}<span role="status">{stale?'上游已变化 · 当前显示上次成功结果':status==='computing'?'正在计算…':status==='rendering'?'正在绘图…':output.completeness!=='complete'?'结果不完整，请缩小上游结果后重试':''}</span></div>}
      {!dashboard&&output&&resultPresentation&&mode==='view'&&<details className="notebook-presentation-source"><summary>数据来源</summary><span>{config.input.outputName} · {output.rowCount?.toLocaleString()} 行 · {config.input.binding==='pinned'?'固定版本':'跟随上游'}{output.executedAt?' · '+new Date(output.executedAt).toLocaleString():''}</span></details>}
      {outputUsable&&!configError?(metric?<MetricBlock documentId={documentId} blockId={id} output={output} config={config} editable={editable} title={attrs.title} onChange={writeConfig}/>:<div ref={host} data-gw-viewport style={{minHeight:0,height:dashboard||expanded?undefined:displayHeight,flex:dashboard||expanded?'1 1 0%':'0 0 auto',contain:'size layout',overflow:'hidden',minWidth:0}}/>):<div style={{padding:'60px 20px',color:'#6b7280',textAlign:'center',fontSize:13}}>{stale?'输入已变化，运行此块以绑定新的上游结果。':output&&output.completeness!=='complete'?'上游结果超出快照范围，暂不能作为完整数据绘图。':'选择上方 SQL 或 Python 块的结果，然后运行此块。'}</div>}
      {editable&&!metric&&(!resultPresentation||mode==='edit')&&<footer style={{display:'flex',alignItems:'center',flexWrap:'wrap',gap:12,padding:'5px 12px',fontSize:11,borderTop:'1px solid #f3f4f6',color:'#6b7280'}}><span>图表修改自动保存 · 源数据保持不变</span><button type="button" disabled={busy||pending||!outputUsable||stale||!!configError} onClick={()=>setExporting(!exporting)} className="text-primary-600 disabled:opacity-40">输出为下游数据</button><label style={{marginLeft:'auto'}}>高度 <select aria-label="GW 块高度" value={displayHeight} onChange={e=>writeConfig({...config,display:{...config.display,height:Number(e.target.value)}})}>{Array.from(new Set([...(mode==='edit'?[720,900,1080,1200]:[400,560,720,900]),displayHeight])).sort((a,b)=>a-b).map(n=><option key={n} value={n}>{n}</option>)}</select></label>{attrs.gwLegacyBackup&&<button onClick={()=>void restore()} disabled={busy||pending}>恢复原 Briefer 图表</button>}</footer>}
      {exporting&&editable&&<div style={{display:'flex',gap:8,padding:'10px 12px',fontSize:12,borderTop:'1px solid #e5e7eb'}}><label>下游数据名称 <input aria-label="GW 下游数据名称" value={outputName} onChange={e=>setOutputName(e.target.value)} placeholder="gw_result" style={{border:'1px solid #d1d5db',borderRadius:4,padding:'4px 8px'}}/></label><button type="button" onClick={()=>void materialize()} disabled={busy||pending} className="text-primary-600">创建并运行输入块</button><button type="button" onClick={()=>setExporting(false)}>取消</button></div>}
      {materialized&&<div role="status" style={{padding:'5px 12px',fontSize:12,color:'#047857'}}>{materialized}</div>}
    </>}
  </section>;
  // Grid items use CSS transforms, which would otherwise become the containing
  // block of position:fixed and confine "fullscreen" to a dashboard card.
  return expanded?createPortal(content,document.body):content;
}
