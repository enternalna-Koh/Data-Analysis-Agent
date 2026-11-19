import React, {createContext, useContext, useEffect, useMemo, useRef, useState} from 'react'

export const TablePreviewContext=createContext(false)

// Shared public DOM table SDK. Never pass React or a Briefer store across it.
let sdk: Promise<any> | undefined
const loadSdk = () => sdk ??= import('/features/graphic-analysis/table-sdk.js').catch(error => {sdk=undefined;throw error})
export function NotebookTable({columns,rows,label='结果表格',offset=0,isDashboard=false,onHeaderClick,onEvent,loading=false,scopeLabel='当前结果页'}:any) {
  const container=useRef<HTMLDivElement>(null), handle=useRef<any>(null), latest=useRef<any>(null)
  const [error,setError]=useState('')
  const rowDetails=typeof onEvent==='function'
  const snapshot=useMemo(()=>({label,columns:columns.map((c:any)=>({key:String(c.key??c.name),label:String(c.label??c.name??c.key),align:'left'})),rows,offset,scopeLabel,loading,rowDetails,theme:'light',showRowNumbers:false,textAlign:'left',showToolbar:!isDashboard,fitWidth:isDashboard}),[columns,rows,label,offset,isDashboard,loading,scopeLabel,rowDetails])
  latest.current={snapshot,onHeaderClick,onEvent}
  useEffect(()=>{let disposed=false;void loadSdk().then(({createTable})=>{if(disposed||!container.current)return;handle.current=createTable(container.current,latest.current.snapshot,{onEvent:(event:any)=>{if(event.type==='header-click')latest.current.onHeaderClick?.(event.columnKey);latest.current.onEvent?.(event)}})}).catch(e=>!disposed&&setError(e.message));return()=>{disposed=true;handle.current?.dispose();handle.current=null}},[])
  useEffect(()=>{handle.current?.update(snapshot)},[snapshot])
  return <div className="notebook-vtable" data-table-renderer="vtable" contentEditable={false} style={{height:isDashboard?'100%':Math.max(128,Math.min(420,rows.length*36+88)),minHeight:0,minWidth:0,width:'100%',display:'flex',flexDirection:'column',overflow:'hidden'}}>
    {error&&<div role="alert" className="p-3 text-red-600">表格加载失败：{error}</div>}
    <div ref={container} style={{flex:'1 1 0',minHeight:0,width:'100%',minWidth:0,overflow:'hidden'}}/>
  </div>
}

export default function SQLTable(props:any) {
  const onHeaderClick=(column:string)=>props.onChangeSort?.(props.sort?.column===column?(props.sort.order==='asc'?{column,order:'desc'}:null):{column,order:'asc'})
  return <NotebookTable {...props} label="SQL 查询结果" onHeaderClick={onHeaderClick}/>
}

// The original helper remains shared with Briefer's native field menus.
export {getColumnTypeIcon} from 'briefer-original:sql-table'

export function htmlTableSnapshots(html:string) {
  const doc=new DOMParser().parseFromString(html,'text/html')
  return Array.from(doc.querySelectorAll('table')).filter(table=>!table.parentElement?.closest('table')).map((table,index)=>{
    const expand=(trs:HTMLTableRowElement[])=>{const grid:string[][]=[];trs.forEach((tr,r)=>{grid[r]??=[];let c=0;for(const cell of Array.from(tr.cells)){while(grid[r][c]!==undefined)c++;const text=cell.textContent?.trim()??'',rs=Math.min(trs.length-r,cell.rowSpan||trs.length-r),cs=Math.min(1000,cell.colSpan||1);for(let y=0;y<rs;y++){grid[r+y]??=[];for(let x=0;x<cs;x++)grid[r+y][c+x]=text}c+=cs}});return grid}
    const headerRows=expand(Array.from(table.tHead?.rows??[]))
    const bodyRows=Array.from(table.tBodies).flatMap(body=>Array.from(body.rows)).concat(Array.from(table.tFoot?.rows??[]))
    const raw=expand(bodyRows.length?bodyRows:Array.from(table.rows).filter(tr=>!table.tHead?.contains(tr)))
    const width=Math.max(0,...headerRows.map(row=>row.length),...raw.map(row=>row.length))
    const columns=Array.from({length:width},(_,i)=>({key:`column_${i}`,label:headerRows.map(row=>row[i]).filter(Boolean).join(' / ')|| (i===0?'索引':`列 ${i+1}`)}))
    return {label:table.caption?.textContent||`Python 表格 ${index+1}`,columns,rows:raw.map(row=>Object.fromEntries(columns.map((c,i)=>[c.key,row[i]??'']))) }
  })
}

export function HTMLTables({html,isDashboard=false}: {html:string,isDashboard?:boolean}) {
  const snapshots=useMemo(()=>htmlTableSnapshots(html),[html])
  const browsing=useContext(TablePreviewContext)
  const [expanded,setExpanded]=useState(false)
  if(!snapshots.length)return <pre className="text-sm whitespace-pre-wrap">{new DOMParser().parseFromString(html,'text/html').body.textContent}</pre>
  const tables=<div className={isDashboard?'notebook-dashboard-tables':'space-y-3'}>{snapshots.map((snapshot,index)=><NotebookTable key={index} {...snapshot} isDashboard={isDashboard}/>)}</div>
  // HTML may contain auxiliary tables that are not the registered DataFrame.
  // Keep every original preview explicitly accessible instead of hiding by CSS.
  if(browsing&&!isDashboard)return <details className="notebook-html-preview" open={expanded} onToggle={event=>setExpanded(event.currentTarget.open)} data-readonly-safe="true" contentEditable={false}><summary>执行时的表格预览（{snapshots.length} 张表）</summary>{expanded&&tables}</details>
  return tables
}
