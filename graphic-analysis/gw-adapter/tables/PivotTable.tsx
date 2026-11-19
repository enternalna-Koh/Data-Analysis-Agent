import React, { useContext,useEffect, useMemo, useRef,useState } from 'react';
import { format } from 'd3-format';
import { createTableView } from '../../table-host/view.mjs';
import { pivotFieldSignature, pivotHeaderLabel, pivotMeasureLabel, pivotPresentationReady, pivotSnapshot,pivotSummaryTable } from './pivot-model.mjs';
import { formatDate, getMeaAggKey, getMeaAggName } from '../../../graphic-walker/packages/graphic-walker/src/utils';
import { parsedOffsetDate } from '../../../graphic-walker/packages/graphic-walker/src/lib/op/offset';
import { PivotTableView } from '../../../graphic-walker/packages/graphic-walker/src/components/pivotTable/view';
import type { PivotTableSurfaceProps } from '../../../graphic-walker/packages/graphic-walker/src/integration/pivot-table-renderer';
import {NotebookDrillContext,NotebookTableBrowser,CompleteResultBrowser} from '../integration/notebook-table-browser';
import {pivotDrillPlan,createTablePageLoader,selectDrillRows,browserFieldType} from '../integration/table-browser.mjs';
const TableView = createTableView(React);

export function GwPivotTable(props: PivotTableSurfaceProps & { appearance: 'light' | 'dark' }) {
    const { model, rows, columns, defaultAggregated = true, numberFormat = '', timezoneDisplayOffset, enableCollapse, onHeaderCollapse, appearance, loading } = props;
    const source=useContext(NotebookDrillContext),[drill,setDrill]=useState<any>(null),[summaryOpen,setSummaryOpen]=useState(false);
    const sourceSignature=JSON.stringify(source&&[source.inputKey,source.filters,source.folds,source.limit,source.fields]);
    useEffect(()=>{setDrill(null);setSummaryOpen(false)},[model,sourceSignature]);
    const drillColumns=useMemo(()=>source?.fields.filter((field:any)=>!field.computed&&!field.fid.startsWith('gw_')).map((field:any)=>({key:field.fid,label:field.name??field.fid,type:browserFieldType(field)}))??[],[sourceSignature]);
    // All cell paths use this same already-filtered immutable input. Cache only
    // for this binding/filter identity; switching input invalidates the reader.
    const readDrillInput=useMemo(()=>{let pending:Promise<any>|null=null;return (workflow:any)=>pending??(pending=Promise.resolve().then(()=>source.computation({workflow})).catch(error=>{pending=null;throw error;}));},[sourceSignature,source?.computation]);
    const drillPage=useMemo(()=>drill?.available?createTablePageLoader({columns:drillColumns,loadComplete:async()=>selectDrillRows(await readDrillInput(drill.workflow),drill.conditions)}):null,[drill,readDrillInput,drillColumns]);
    const accepted = useRef<{ model: typeof model; signature: string } | null>(null);
    const signature = pivotFieldSignature(rows, columns, defaultAggregated);
    const ready = pivotPresentationReady({ model, rows, columns, defaultAggregated, loading }, accepted.current,
        (field: any) => defaultAggregated ? getMeaAggKey(field.fid, field.aggName) : field.fid);
    useEffect(() => { if (ready) accepted.current = { model, signature }; }, [ready, model, signature]);
    const projection = useMemo(() => {
        if (!ready) return null;
        let numeric: (value: number) => string;
        try { numeric = numberFormat ? format(numberFormat) : value => value.toLocaleString(); }
        catch { numeric = value => value.toLocaleString(); }
        return pivotSnapshot({ model, rows, columns, enableCollapse, theme: appearance,
            formatDimension: (node: any) => pivotHeaderLabel(node, (value: any, fid: string) => {
                const field = [...rows, ...columns].find(field => field.fid === fid);
                return field?.semanticType === 'temporal' ? formatDate(parsedOffsetDate(timezoneDisplayOffset, field.offset)(value)) : String(value);
            }),
            measureLabel: (field: any) => pivotMeasureLabel(field, defaultAggregated, getMeaAggName),
            rawCellValue:(cell:any,field:any)=>cell[defaultAggregated?getMeaAggKey(field.fid,field.aggName):field.fid],
            cellValue: (cell: any, field: any) => {
                const value = cell[defaultAggregated ? getMeaAggKey(field.fid, field.aggName) : field.fid];
                return value === undefined ? '--' : typeof value === 'number' ? numeric(value) : String(value);
            },
        });
    }, [ready, model, rows, columns, defaultAggregated, numberFormat, timezoneDisplayOffset, enableCollapse, appearance]);
    const display = useMemo(() => projection && ({ ...projection.snapshot, loading: false, textAlign: 'left',cellDrilldown:Boolean(source) }), [projection,Boolean(source)]);
    const summary=useMemo(()=>projection&&summaryOpen?pivotSummaryTable(projection):null,[projection,summaryOpen]);
    if (!projection) return <div data-testid="gw-pivot-table" role="status" aria-busy="true" style={{ minHeight: 120, padding: 16 }}>正在更新透视结果…</div>;
    const { snapshot, toggles,paths } = projection;
    return <>{source&&<div style={{display:'flex',gap:12,alignItems:'center',padding:'4px 8px',fontSize:11}}><button type="button" onClick={()=>{setDrill(null);setSummaryOpen(true)}}>分页查看汇总</button><span>点击数值单元格查看组成数据（当前输入快照）。</span></div>}<TableView module="pivot" snapshot={display} testId="gw-pivot-table"
        height={Math.min(560, Math.max(210, (snapshot.values.length + snapshot.columnLevels.length) * 36 + 90))}
        fallback={<PivotTableView {...props} />}
        onEvent={(event: any) => {
            if (!loading && event.type === 'pivot-toggle') {
                const node = toggles[event.axis]?.get(event.nodeId);
                if (node) onHeaderCollapse(node);
            }
            if(!loading&&source&&event.type==='pivot-cell-click'){setSummaryOpen(false);setDrill(pivotDrillPlan(source,[paths.row.get(event.rowNodeId),paths.column.get(event.columnNodeId)]));}
        }} />
        {(drill||summaryOpen)&&<div role="dialog" aria-modal="true" aria-label={summaryOpen?'分页查看汇总':'组成数据（当前输入快照）'} onKeyDown={event=>{if(event.key==='Escape'){event.stopPropagation();setDrill(null);setSummaryOpen(false)}}} style={{position:'fixed',inset:16,zIndex:10000,padding:18,overflow:'auto',background:appearance==='dark'?'#151b2b':'white',color:appearance==='dark'?'#eee':'#253047',border:'1px solid #cbd3e1',borderRadius:8,boxShadow:'0 12px 70px #0006'}}>
          <div style={{display:'flex',justifyContent:'space-between',alignItems:'center'}}><strong>{summaryOpen?'分页查看汇总':'组成数据（当前输入快照）'}</strong><button type="button" autoFocus onClick={()=>{setDrill(null);setSummaryOpen(false)}} aria-label="关闭数据浏览">关闭 ×</button></div>
          {summaryOpen?<CompleteResultBrowser columns={summary.columns} rows={summary.rows} height={480} appearance={appearance} label="当前完整汇总矩阵" note="完整已计算的透视矩阵，包含总计、小计和当前折叠层级，与滚动位置无关。这是汇总结果，不是原始业务记录；此处排序不会改变已保存图表。"/>:<><p style={{fontSize:12}}>这些记录来自本结果绑定的输入快照，可能已经聚合，并非原始业务明细。不会重新运行 SQL 或 Agent。</p>
          {drill.available?<><p style={{fontSize:12}}>{drill.conditions.length?drill.conditions.map((item:any)=>`${item.name} = ${item.value===null?'NULL':JSON.stringify(item.value)}`).join('；'):'当前筛选下的全部输入记录（总计）'}</p><NotebookTableBrowser columns={drillColumns} loadPage={drillPage} height={450} appearance={appearance} label="组成数据 · 当前输入快照"/></>:<p role="status">{drill.reason}</p>}</>}
        </div>}
    </>;
}
