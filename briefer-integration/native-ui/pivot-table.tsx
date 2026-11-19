import React,{useMemo} from 'react'
import {NotebookTable} from './table'
import {pivotResultSnapshot,nextPivotSort} from './pivot-result.mjs'

// The native executor and surrounding view own aggregation, sorting and paging.
// This boundary only maps the existing pivot matrix to the shared VTable SDK.
export default function PivotTable({result,sort,onSort}:any) {
  const table=useMemo(()=>pivotResultSnapshot(result),[result])
  const columns=useMemo(()=>table.columns.map(column=>{
    const target=column.sort
    const selected=target&&sort&&target._tag===sort._tag&&(target._tag==='row'?target.row===sort.row:target.metric===sort.metric&&JSON.stringify(target.columnValues)===JSON.stringify(sort.columnValues))
    return {...column,label:column.label+(selected?(sort.order==='asc'?' ↑':' ↓'):'')}
  }),[table,sort])
  const onHeaderClick=(key:string)=>{const next=nextPivotSort(table.columns.find(column=>column.key===key),sort);if(next!==undefined)onSort(next)}
  return <div className="notebook-pivot-result w-full min-h-0 flex-1 overflow-hidden"><NotebookTable {...table} columns={columns} label="透视表结果" isDashboard onHeaderClick={onHeaderClick}/></div>
}
