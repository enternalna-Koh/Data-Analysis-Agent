/** App-owned pivot authoring and evidence, using the renderer's GW computation primitives. */
import {normalize} from '../../../graphic-walker/packages/graphic-walker/src/models/normalize';
import {exportFullRaw,fromSnapshot,importFull,resolveChart,performers} from '../../../graphic-walker/packages/graphic-walker/src/models/visSpecHistory';
import {toWorkflow} from '../../../graphic-walker/packages/graphic-walker/src/utils/workflow';
import {fold2} from '../../../graphic-walker/packages/graphic-walker/src/lib/op/fold';
import {getMeaAggKey,getMeaAggName,getSort,getSortedEncoding} from '../../../graphic-walker/packages/graphic-walker/src/utils';
import {format} from 'd3-format';
import {validatePivot} from '../../../briefer-integration/contracts/pivot.mjs';
import {adapterError} from './validation';

const clean=(v:any)=>JSON.parse(JSON.stringify(v));
const dim=(f:any)=>f.analyticType==='dimension';
const measure=(f:any)=>f.analyticType==='measure';
const key=(s:string)=>s.replace(/^fid:/,'');
/** Use only the unambiguous subset of the core's existing field-sort contract.
 * Cross/outer paths and secondary metric ordering are deliberately not inferred. */
function writableMetricSort(chart:any){
  if(!chart?.config.defaultAggregated||chart.config.folds?.length)return null;
  const active=['rows','columns'].flatMap(axis=>chart.encodings[axis].filter((f:any)=>f.sort&&f.sort!=='none').map((field:any)=>({axis,field})));
  if(active.length!==1)return null;
  const {axis,field}=active[0],opposite=axis==='rows'?'columns':'rows';
  const target=chart.encodings[axis],metrics=chart.encodings[opposite];
  if(target.length!==1||!dim(field)||!['ascending','descending'].includes(field.sort)||!metrics.length||!metrics.every(measure))return null;
  return {axis,direction:field.sort,dimension:field.fid,metric:metrics[0].fid,aggregate:metrics[0].aggName};
}
function applyPivotSort(next:any,pivot:any,previous:any){
  let sort=pivot.sort;
  if(sort===undefined&&previous){
    const hasOldSort=[...previous.encodings.rows,...previous.encodings.columns].some(f=>f.sort&&f.sort!=='none');
    if(hasOldSort){
      const old=writableMetricSort(previous),opposite=old?.axis==='rows'?'columns':'rows';
      const target=old?next.encodings[old.axis]:[],metrics=old?next.encodings[opposite]:[];
      if(!old||target.length!==1||!dim(target[0])||target[0].fid!==old.dimension||!metrics.length||!metrics.every(measure)||metrics[0].fid!==old.metric||metrics[0].aggName!==old.aggregate){
        throw new Error('无法安全保留已有透视排序：维度、轴、首个指标或形状已变化/不受支持。请明确指定支持的 sort，或用 sort:{direction:"none"} 清除；旧视图未修改');
      }
      sort={axis:old.axis,direction:old.direction};
    }
  }
  if(!sort||sort.direction==='none')return;
  const opposite=sort.axis==='rows'?'columns':'rows',target=next.encodings[sort.axis],metrics=next.encodings[opposite];
  if(target.length!==1||!dim(target[0])||!metrics.length||!metrics.every(measure))throw new Error('指标排序仅支持单层维度，所有指标须在对侧轴；列维度排序的新建视图需 metricAxis:"rows"');
  target[0].sort=sort.direction;
}
export function createPivot(pivot:any,fields:any[],chartId:string,history?:string){
  validatePivot(pivot);
  try{
    if(pivot.numberFormat)format(pivot.numberFormat);
    const previous=history?resolveChart(history):null;
    if(previous&&previous.config.geoms[0]!=='table')throw new Error('指定视图不是透视表，请新建透视视图');
    const normalized=normalize({$schema:'https://graphic-walker.kanaries.net/tersespec_v1.json',mark:'table',...(pivot.filters!==undefined?{filters:pivot.filters}:{})},fields);
    const virtualNames:Record<string,string>={gw_count_fid:'记录数',gw_mea_key_fid:'度量名称',gw_mea_val_fid:'度量值'};
    for(const shelf of Object.values(normalized.encodings) as any[][])for(const field of shelf)if(!field.name)field.name=virtualNames[field.fid]??field.fid;
    const next=previous?structuredClone(previous):normalized;
    const find=(ref:string)=>{const f=fields.find(f=>f.fid===key(ref));if(!f)throw new Error(`找不到字段 ${ref}，请先读取固定输出字段`);return structuredClone(f)};
    const dimensions=(refs:string[])=>refs.map(ref=>({...find(ref),analyticType:'dimension',aggName:undefined,sort:undefined}));
    const metrics=pivot.metrics.map((m:any)=>{
      const f=key(m.field)==='gw_count_fid'?{...normalized.encodings.measures.find((f:any)=>f.fid==='gw_count_fid'),name:'记录数'}:find(m.field);
      if(['sum','mean','median','variance','stdev'].includes(m.aggregate)&&f.semanticType!=='quantitative')throw new Error(`${f.name??f.fid} 不是数值字段，不能执行 ${m.aggregate}`);
      return {...f,name:m.label??f.name,analyticType:'measure',aggName:m.aggregate,sort:undefined};
    });
    const oldAxis=previous?.encodings.rows.some(measure)?'rows':'columns';
    const axis=pivot.metricAxis??oldAxis;
    next.name=pivot.name??previous?.name??'多维透视表'; next.visId=chartId;
    next.config={...next.config,geoms:['table'],coordSystem:'generic',defaultAggregated:true,limit:-1,folds:[]};
    // Preserve unrelated visual settings, but only row/column shelves define this pivot.
    next.encodings={...normalized.encodings,filters:pivot.filters===undefined?(previous?.encodings.filters??[]):normalized.encodings.filters,
      rows:dimensions(pivot.rows),columns:dimensions(pivot.columns)};
    next.encodings[axis].push(...metrics);
    applyPivotSort(next,pivot,previous);
    next.layout={...next.layout,showTableSummary:pivot.showTotals??previous?.layout.showTableSummary??true,
      // App layout extension is persisted through GW's public layout/history API.
      notebookPivot:{...next.layout.notebookPivot,allowCollapse:pivot.allowCollapse??previous?.layout.notebookPivot?.allowCollapse??true}};
    if(pivot.numberFormat!==undefined)next.layout.format={...next.layout.format,numberFormat:pivot.numberFormat||undefined};
    const chart=clean(next);
    // A duplicate delivery must return the identical compiled history to native idempotency.
    const result=previous&&JSON.stringify(clean(previous))===JSON.stringify(chart)?history:
      history?exportFullRaw(performers.replaceChart(importFull(history),chart)):exportFullRaw(fromSnapshot(chart));
    return {chart,history:result};
  }catch(error){adapterError(error,'INVALID_PIVOT','pivot')}
}

function describePivotSorting(chart:any){
  const {rows,columns}=chart.encodings;
  const direction=getSort({rows,columns}),mode=getSortedEncoding({rows,columns});
  const enabled=direction!=='none'&&mode!=='none';
  const shelf=mode==='row'?rows:columns,opposite=mode==='row'?columns:rows;
  const firstMetric=enabled?opposite.find(measure):undefined;
  const configured=(fields:any[])=>fields.map(f=>({field:f.fid,sort:f.sort??null}));
  // Core sorts the final level by the first metric on the opposite shelf. Its
  // first visible opposite path can depend on browser-local collapse state.
  // This is configuration evidence, never an observation of the rendered tree.
  return {
    evidence:'inferred-from-saved-configuration',renderedOrderVerified:false,
    configuredFields:{rows:configured(rows),columns:configured(columns)},
    effective:enabled?{
      axis:mode,direction,basis:firstMetric?'opposite-axis-first-metric':'dimension-values',
      dimensionField:shelf.at(-1)?.fid??null,levels:'last-dimension-within-each-parent',
      metric:firstMetric?{field:firstMetric.fid,aggregate:chart.config.defaultAggregated?firstMetric.aggName:null,key:getMeaAggKey(firstMetric.fid,chart.config.defaultAggregated?firstMetric.aggName:undefined)}:null,
      oppositeAxisReference:firstMetric&&opposite.some(dim)?'first-visible-dimension-path':'none',
    }:{axis:'both',direction:'ascending',basis:'dimension-values',levels:'every-dimension',metric:null,oppositeAxisReference:'none'},
    limitations:{writePivotCanSetSort:true,writePivotUpdateClearsFieldSort:false,writableScope:'single-dimension-axis-with-metrics-only-opposite',omittedSort:'preserve-identical-dimension-axis-and-first-metric-or-reject',tieBreak:'core-defined-no-secondary-key-contract',outerLevels:'ascending-dimension-values',defaultComparison:'numeric-for-number-pairs-otherwise-locale-string',browserCollapseStateObserved:false},
  };
}

export function describePivot(chart:any){
  if(chart.config.geoms[0]!=='table')throw new Error('指定视图不是透视表');
  const field=(f:any)=>({field:f.fid,name:f.name,semanticType:f.semanticType});
  const metrics=[...chart.encodings.rows,...chart.encodings.columns].filter(measure).map((f:any)=>({...field(f),aggregate:f.aggName,key:getMeaAggKey(f.fid,chart.config.defaultAggregated?f.aggName:undefined)}));
  return {chartId:chart.visId,name:chart.name,rows:chart.encodings.rows.filter(dim).map(field),columns:chart.encodings.columns.filter(dim).map(field),metrics,
    metricAxis:chart.encodings.rows.some(measure)?(chart.encodings.columns.some(measure)?'mixed':'rows'):'columns',
    filters:chart.encodings.filters,aggregated:chart.config.defaultAggregated,showTotals:!!chart.layout.showTableSummary,
    allowCollapse:chart.layout.notebookPivot?.allowCollapse!==false,numberFormat:chart.layout.format?.numberFormat??'',limit:chart.config.limit,sorting:describePivotSorting(chart)};
}

export async function pivotData(rows:any[],chart:any,page:{offset:number;limit:number},compute:Function){
  const design=describePivot(chart),e=chart.encodings;
  if(!chart.config.defaultAggregated)throw new Error('请启用透视聚合后核验；未聚合视图不提供合计证据');
  if(chart.config.folds?.length)throw new Error('折叠度量视图请先改为明确的透视指标，再核验');
  if(chart.config.limit>0)throw new Error('透视视图设置了数量限制，请取消 Top N 后核验完整结果');
  const rd=e.rows.filter(dim),cd=e.columns.filter(dim),dimensions=[...rd,...cd];
  const measures=[...e.rows,...e.columns].filter(measure).filter((f:any,i:number,a:any[])=>a.findIndex(m=>m.fid===f.fid&&m.aggName===f.aggName)===i);
  if(!measures.length)throw new Error('透视表至少需要一个聚合指标');
  if(rd.length>4||cd.length>4||measures.length>8)throw new Error('核验支持每侧最多 4 层维度、8 个指标');
  const fields=[...e.dimensions,...e.measures];
  // Exactly the same toWorkflow + fold2 used by PivotTableCore/queryPivotTable.
  // Each subtotal is recalculated from source rows, never summed from mean/distinct leaves.
  const calculate=async(dims:any[])=>{
    const workflow=clean(toWorkflow(e.filters,fields,dims,measures,true,'none',[],undefined,chart.config.timezoneDisplayOffset));
    // GW's empty distinct aggregation expects a column array. Represent a
    // genuinely empty selection as empty evidence, not a failed or fabricated total.
    let result=rows;
    for(const step of workflow){
      if(!result.length)return [];
      result=await compute(result,{workflow:[step]});
    }
    return fold2(result,true,fields,measures,dims,[]);
  };
  const leaf=await calculate(dimensions),grandTotal=dimensions.length?await calculate([]):leaf;
  const subtotalRows:any[]=[];
  if(design.showTotals)for(let c=0;c<=cd.length;c++)for(let r=0;r<=rd.length;r++){
    if((r===0&&c===0)||(r===rd.length&&c===cd.length))continue;
    const groupBy=[...cd.slice(0,c),...rd.slice(0,r)];
    for(const values of await calculate(groupBy))subtotalRows.push({groupBy:groupBy.map(f=>f.fid),values});
  }
  const paginate=(data:any[])=>({rows:data.slice(page.offset,page.offset+page.limit),rowCount:data.length,offset:page.offset,limit:page.limit,hasMore:page.offset+page.limit<data.length,nextOffset:page.offset+page.limit<data.length?page.offset+page.limit:null});
  return clean({design,columns:[...dimensions.map((f:any)=>({key:f.fid,name:f.name})),...measures.map((f:any)=>({key:getMeaAggKey(f.fid,f.aggName),name:getMeaAggName(f.name??f.fid,f.aggName)}))],
    leaf:paginate(leaf),subtotals:paginate(subtotalRows),grandTotal,sourceRowCount:rows.length,
    leafOrder:{kind:'aggregation-evidence-order',isDisplayOrder:false,rankingEvidence:false,sortApplied:false},
    verification:'recomputed-from-complete-bound-output',note:'基于已保存透视配置和完整固定输入重新计算；verified 仅核验聚合数值，不核验浏览器展示排序。leaf 顺序仅为聚合证据顺序，不能据此声称透视表已按指标排名；design.sorting 是保存配置的推断，不是页面观察。分页只影响证据返回，不截断透视表。总计从筛选后的原始输入重新聚合；未命中的交叉组合保持空白。'});
}
