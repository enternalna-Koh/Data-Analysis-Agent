import React, {useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {AnalysisEditor} from '../gw-adapter/integration/editor';
import {GraphicRenderer} from '../../graphic-walker/packages/graphic-walker/src/root';
import {resolveChart} from '../../graphic-walker/packages/graphic-walker/src/models/visSpecHistory';
import {createChart} from '../gw-adapter/integration/server';
import {PivotTableRendererContext} from '../../graphic-walker/packages/graphic-walker/src/integration/pivot-table-renderer';
import {GwPivotTable} from '../gw-adapter/tables/PivotTable';
import {KeyboardScopeContext} from '../../graphic-walker/packages/graphic-walker/src/integration/keyboard-scope';
import {EmbeddedViewportContext} from '../../graphic-walker/packages/graphic-walker/src/integration/embedded-viewport';
import {createNotebookSpecChannel,synchronizeNotebookEditor} from './notebook-spec-sync.mjs';
import {isRawTableChart} from '../gw-adapter/integration/notebook-pivot.mjs';
import {NotebookRawTable} from '../gw-adapter/integration/notebook-raw-table';
import {NotebookDrillContext} from '../gw-adapter/integration/notebook-table-browser';

const json=(value:any)=>JSON.parse(JSON.stringify(value));
/** Empty blocks receive a useful initial chart, without inspecting or coercing row data. */
export function createDefaultNotebookSpec(fields:any[],blockId:string,hint:any={}) {
  const field=(id:any)=>fields.find(f=>f.fid===id);
  const dimension=field(hint.x)??fields.find(f=>f.analyticType==='dimension');
  const measure=field(hint.y)??fields.find(f=>f.analyticType==='measure');
  const spec:any={name:'图表',mark:hint.mark??(dimension&&measure?'bar':'table')};
  if(dimension)spec.x=`fid:${dimension.fid}`;
  if(measure)spec.y=`fid:${measure.fid}`;
  if(!dimension&&!measure&&fields[0])spec.x=`fid:${fields[0].fid}`;
  const entry=createChart(spec,fields,`gw_${blockId}`);
  return {histories:[entry.history],chartId:entry.chart.visId,fields:json(fields)};
}

function Surface({controller,host}:any) {
  const [state,setState]=useState(controller.value);
  const viewport=useRef<HTMLDivElement>(null);
  const [size,setSize]=useState({width:0,height:0});
  const bridge=useRef<any>(null),pending=useRef(false),latest=useRef(state),initialized=useRef('');
  latest.current=state;
  useEffect(()=>controller.subscribe(setState),[controller]);
  useEffect(()=>{
    const element=viewport.current;if(!element)return;
    let frame=0;
    const measure=()=>{cancelAnimationFrame(frame);frame=requestAnimationFrame(()=>{
      const width=Math.floor(element.clientWidth),height=Math.floor(element.clientHeight);
      setSize(previous=>previous.width===width&&previous.height===height?previous:{width,height});
    })};
    // Measure the bounded outer viewport, never a chart/canvas whose intrinsic
    // dimensions depend on the previous render. This breaks resize feedback.
    const observer=new ResizeObserver(measure);observer.observe(element);measure();
    return()=>{observer.disconnect();cancelAnimationFrame(frame)};
  },[]);
  const fields=useMemo(()=>state.fields.map((field:any)=>({...field,...state.spec?.fields?.find((saved:any)=>saved.fid===field.fid),fid:field.fid,dataType:field.dataType})),[state.fields,state.spec?.fields]);
  const spec=useMemo(()=>state.spec?.histories?.length?state.spec:createDefaultNotebookSpec(fields,state.blockId,state.spec?.legacyHint),[state.spec,fields,state.blockId]);
  const chart=useMemo(()=>{const charts=spec.histories.map(resolveChart);return charts.find((c:any)=>c.visId===spec.chartId)??charts[0]},[spec]);
  // The dashboard owns resizing. Full mode measures the plot's padded content
  // box and disables GW's nested resize frame; account for the renderer's gap.
  const rendererSize=useMemo(()=>({mode:state.fitToContainer?'full' as const:'fixed' as const,width:Math.max(1,size.width),height:Math.max(1,size.height-(chart?.encodings?.filters?.some((filter:any)=>filter.rule)?64:0)-(state.fitToContainer?8:0))}),[size,chart,state.fitToContainer]);
  const reportError=useCallback((error:any)=>controller.transport.onError?.({code:error?.code??'GW_RENDER_FAILED',message:error?.message??String(error)}),[controller]);
  const reportRender=useCallback((value:string)=>controller.transport.onRenderState?.(value),[controller]);
  const emitConfig=useCallback((next:any)=>{
    const clean=controller.specChannel.publish(next);
    controller.lastSpec=clean;controller.value={...controller.value,spec:clean};controller.notify();
  },[controller]);
  useEffect(()=>{
    if(state.mode!=='edit'||state.readOnly||state.spec?.histories?.length)return;
    // An earlier empty render may commit its effect after the first local edit.
    if(controller.specChannel.read()?.histories?.length)return;
    const key=JSON.stringify([state.blockId,state.inputKey,spec]);
    if(initialized.current!==key){initialized.current=key;emitConfig(spec)}
  },[state.mode,state.readOnly,state.spec,state.blockId,state.inputKey,spec,emitConfig]);
  useEffect(()=>{
    controller.snapshot=()=>controller.value.mode==='edit'?bridge.current?.snapshot()??controller.specChannel.read():controller.specChannel.read();
    controller.prepareLeave=async()=>{if(pending.current||bridge.current?.hasPendingInput())throw new Error('请先确认或取消当前 GW 编辑窗口。');await controller.transport.flush?.();};
    // Always resolve the live host value here. The effect's captured `spec` can
    // be an older echo while the user has already added another encoding.
    if(controller.value.mode==='edit'&&!controller.value.readOnly){
      const current=controller.value,saved=controller.specChannel.read();
      synchronizeNotebookEditor(bridge.current,saved?.histories?.length?saved:createDefaultNotebookSpec(current.fields,current.blockId,saved?.legacyHint));
    }
  },[controller,spec]);
  const computation=useCallback(async(query:any)=>{
    const inputKey=latest.current.inputKey;
    const value=await controller.transport.query(json(query),{inputKey,signal:controller.abort.signal});
    if(controller.abort.signal.aborted)throw new DOMException('Aborted','AbortError');
    if(latest.current.inputKey!==inputKey)throw new Error('输入结果已更新，旧查询已丢弃。');
    return Array.isArray(value)?value:value.rows;
  },[controller,state.inputKey]);
  const onReady=useCallback((value:any)=>{bridge.current=value;const current=controller.value,saved=controller.specChannel.read();const initial=saved?.histories?.length?saved:createDefaultNotebookSpec(current.fields,current.blockId,saved?.legacyHint);value.load(initial.histories,initial.chartId)},[controller]);
  const onChange=useCallback((snapshot:any)=>emitConfig({histories:snapshot.histories,chartId:snapshot.chartId,fields:controller.specChannel.read()?.fields??controller.value.fields}),[emitConfig,controller]);
  const onMetaChange=useCallback((fid:string,patch:any)=>{const current=controller.value;const next=(controller.specChannel.read()?.fields??current.fields).map((f:any)=>f.fid===fid?{...f,...patch,fid}:f);const snapshot=bridge.current.snapshot();emitConfig({histories:snapshot.histories,chartId:snapshot.chartId,fields:next})},[emitConfig,controller]);
  const onPendingInput=useCallback((value:boolean)=>{pending.current=value;controller.transport.onPendingInput?.(value)},[controller]);
  const Pivot=useMemo(()=>(props:any)=><GwPivotTable {...props} appearance={state.appearance??'light'}/>,[state.appearance]);
  const renderRef=useRef<any>(null);
  useEffect(()=>{
    let frame:number,dispose=()=>{};
    const attach=()=>{if(!renderRef.current){frame=requestAnimationFrame(attach);return;}dispose=renderRef.current.onRenderStatusChange((value:string)=>controller.transport.onRenderState?.(value));};
    if(state.mode==='view'&&!isRawTableChart(chart))attach();
    return()=>{cancelAnimationFrame(frame);dispose()};
  },[state.mode,controller,chart]);
  return <div ref={viewport} className="gw-notebook-surface" style={{height:'100%',width:'100%',minHeight:0,minWidth:0,overflow:'hidden',display:'flex',flexDirection:'column'}}>
    {state.mode==='edit'&&!state.readOnly?<EmbeddedViewportContext.Provider value={true}><AnalysisEditor key={`${state.blockId}:${state.schemaHash??''}`} fields={fields} computation={computation} keyboardScope={host} appearance={state.appearance??'light'} forceVTable showTableRowNumbers={false} hideChartNav={false}
      notebookSource={{name:state.sourceName,names:state.sourceNames,fields,inputKey:state.inputKey,onSelect:controller.transport.onSelectInput}}
      onReady={onReady} onChange={onChange} onRender={(value:string)=>controller.transport.onRenderState?.(value)} onError={reportError} onMetaChange={onMetaChange} onPendingInput={onPendingInput}/></EmbeddedViewportContext.Provider>
      :size.width>0&&size.height>0?<KeyboardScopeContext.Provider value={host}><NotebookDrillContext.Provider value={{fields,filters:chart.encodings.filters,folds:chart.config.folds,limit:chart.config.limit,computation,inputKey:state.inputKey}}>{isRawTableChart(chart)?<NotebookRawTable key={`${state.inputKey}:${chart.visId}`} chart={chart} fields={fields} computation={computation} height={rendererSize.height} appearance={state.appearance??'light'} onRender={reportRender} onError={reportError}/>:<PivotTableRendererContext.Provider value={Pivot}><GraphicRenderer ref={renderRef} fields={fields} chart={[chart]} computation={computation} i18nLang="zh-CN" appearance={state.appearance??'light'} vizThemeConfig="g2" onError={reportError} overrideSize={rendererSize} style={{height:'100%',width:'100%',minHeight:0,overflow:'hidden'}} containerStyle={{height:rendererSize.height,width:rendererSize.width,minHeight:0,overflow:'hidden'}}/></PivotTableRendererContext.Provider>}</NotebookDrillContext.Provider></KeyboardScopeContext.Provider>:null}
  </div>;
}

/** Independent React runtime. Only DOM, JSON and callbacks cross this boundary. */
export async function mountGwBlock(container:HTMLElement,options:any,transport:any) {
  if(!options.blockId||!Array.isArray(options.fields)||typeof transport.query!=='function')throw new Error('GW 块缺少标识、字段或查询适配器。');
  transport.signal?.throwIfAborted();
  const host=document.createElement('div');host.dataset.gwNotebook=options.blockId;host.style.cssText='height:100%;width:100%;min-height:0;min-width:0;overflow:hidden;';container.appendChild(host);
  const abort=new AbortController(),listeners=new Set<Function>();
  const specChannel=createNotebookSpecChannel(options.spec,{readSpec:transport.readSpec,writeSpec:transport.onConfigChange});
  const controller:any={value:json(options),transport,abort,specChannel,lastSpec:options.spec,subscribe(fn:Function){listeners.add(fn);fn(controller.value);return()=>listeners.delete(fn)},notify(){for(const fn of listeners)fn(controller.value)}};
  const root=createRoot(host,{identifierPrefix:`gw-block-${options.instanceId??crypto.randomUUID()}-`,onUncaughtError:(e:any)=>transport.onError?.({code:'GW_RENDER_FAILED',message:e.message})});
  let disposed=false;
  const dispose=()=>{if(disposed)return;disposed=true;transport.signal?.removeEventListener('abort',dispose);abort.abort();root.unmount();listeners.clear();host.remove()};
  transport.signal?.addEventListener('abort',dispose,{once:true});
  root.render(<Surface controller={controller} host={host}/>);
  return {update(value:any){if(disposed)return;const next=json(value);if(Object.hasOwn(next,'spec'))next.spec=specChannel.receive(next.spec);controller.value={...controller.value,...next};controller.notify()},snapshot:()=>json(controller.snapshot?.()??controller.lastSpec),prepareLeave:async()=>controller.prepareLeave?.(),resize(){host.dispatchEvent(new CustomEvent('gw-resize'))},dispose};
}
