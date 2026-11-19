import React,{useEffect,useMemo,useState} from 'react'
import {runtime} from './runtime'
import {NotebookTable} from './table'
import {explorerFilter,nextColumnSort,pageWindow,recordText} from './output-explorer-model.mjs'

const operators=[['eq','等于'],['ne','不等于'],['contains','包含'],['gt','大于'],['gte','大于等于'],['lt','小于'],['lte','小于等于'],['isNull','为空'],['notNull','不为空']]

/** Read-only paging over one immutable output. Never runs code or edits Yjs. */
export default function OutputExplorer({documentId,output}:any){
  const [page,setPage]=useState(0),[size,setSize]=useState(50),[sort,setSort]=useState<any[]>([])
  const [search,setSearch]=useState(''),[searchDraft,setSearchDraft]=useState(''),[filters,setFilters]=useState<any[]>([])
  const [field,setField]=useState(''),[op,setOp]=useState('eq'),[value,setValue]=useState('')
  const [filterError,setFilterError]=useState('')
  const [data,setData]=useState<any>(null),[busy,setBusy]=useState(true),[error,setError]=useState(''),[retry,setRetry]=useState(0)
  const [columnMenu,setColumnMenu]=useState(false),[hidden,setHidden]=useState<string[]>([]),[record,setRecord]=useState<any>(null)
  // Catalog freshness polls return new object identities for the same schema.
  // Keep table columns stable so a poll does not rebuild the text view or reset its scroll.
  const columnsKey=JSON.stringify(output.columns??[])
  const columns=useMemo(()=>JSON.parse(columnsKey),[columnsKey])
  const filterColumn=columns.find((column:any)=>column.key===field)
  const queryKey=JSON.stringify({documentId,outputId:output.outputId,producerBlockId:output.producerBlockId,expectedSchemaHash:output.schemaHash,offset:page*size,limit:size,search,filters,sort})
  useEffect(()=>{
    let cancelled=false
    setBusy(true);setError('');setData(null);setRecord(null)
    void runtime.rpc('outputs.query',JSON.parse(queryKey)).then(result=>{
      if(cancelled)return
      if(!Array.isArray(result.rows)||!Number.isSafeInteger(result.filteredCount))throw new Error('结果分页信息不完整，请重试。')
      const window=pageWindow(result.filteredCount,page,size)
      if(window.page!==page){setPage(window.page);return}
      setData(result)
    }).catch((failure:any)=>{if(!cancelled)setError(failure.message??'读取表格失败。')}).finally(()=>{if(!cancelled)setBusy(false)})
    return()=>{cancelled=true}
  },[queryKey,retry])
  const view=pageWindow(data?.filteredCount??0,page,size)
  const shownColumns=useMemo(()=>columns.filter((column:any)=>!hidden.includes(column.key)).map((column:any)=>({...column,label:(column.label??column.key)+(sort[0]?.field===column.key?(sort[0].direction==='asc'?' ↑':' ↓'):'')})),[columns,hidden,sort])
  const changeSort=(next:any[])=>{setSort(next);setPage(0)}
  const applySearch=(event:React.FormEvent)=>{event.preventDefault();setSearch(searchDraft.trim());setPage(0)}
  const applyFilter=(event:React.FormEvent)=>{
    event.preventDefault()
    try{setFilters([explorerFilter(filterColumn,op,value)]);setPage(0);setFilterError('')}
    catch(failure:any){setFilterError(failure.message)}
  }
  const clear=()=>{setSearch('');setSearchDraft('');setFilters([]);setSort([]);setPage(0);setError('');setFilterError('')}
  const openRow=(event:any)=>{
    if(busy||!data)return
    if(event.type==='cell-click'){
      const row=data.rows[event.rowIndex-data.offset]
      if(row)setRecord({row,index:event.rowIndex+1})
    }
  }
  return <section className="notebook-output-explorer" aria-label={`${output.name} 表格结果浏览`} data-output-explorer={output.outputId} data-readonly-safe="true" onBlurCapture={event=>event.stopPropagation()} contentEditable={false}>
    <div className="notebook-table-tools">
      <form onSubmit={applySearch}><input aria-label="搜索整个结果" placeholder="搜索整个结果" value={searchDraft} maxLength={200} onChange={event=>setSearchDraft(event.target.value)}/><button disabled={busy} type="submit">搜索</button></form>
      <label>排序<select aria-label="排序字段" value={sort[0]?.field??''} disabled={busy} onChange={event=>changeSort(event.target.value?[{field:event.target.value,direction:'asc'}]:[])}><option value="">原始顺序</option>{columns.map((column:any)=><option key={column.key} value={column.key}>{column.label??column.key}</option>)}</select></label>
      {sort.length>0&&<select aria-label="排序方向" disabled={busy} value={sort[0].direction} onChange={event=>changeSort([{...sort[0],direction:event.target.value}])}><option value="asc">升序</option><option value="desc">降序</option></select>}
      <button type="button" aria-expanded={columnMenu} onClick={()=>setColumnMenu(!columnMenu)}>显示列</button>
      {(search||filters.length>0||sort.length>0)&&<button type="button" disabled={busy} onClick={clear}>清除筛选与排序</button>}
    </div>
    {columnMenu&&<div className="notebook-table-columns" role="group" aria-label="选择显示列">{columns.map((column:any)=><label key={column.key}><input type="checkbox" checked={!hidden.includes(column.key)} disabled={!hidden.includes(column.key)&&shownColumns.length===1} onChange={event=>setHidden(event.target.checked?hidden.filter(key=>key!==column.key):[...hidden,column.key])}/>{column.label??column.key}</label>)}</div>}
    <form className="notebook-table-filter" onSubmit={applyFilter}>
      <select aria-label="筛选字段" value={field} onChange={event=>{setField(event.target.value);setOp('eq');setValue('');setFilterError('')}}><option value="">选择筛选字段</option>{columns.map((column:any)=><option key={column.key} value={column.key}>{column.label??column.key}</option>)}</select>
      <select aria-label="筛选条件" value={op} onChange={event=>{setOp(event.target.value);setFilterError('')}}>{operators.map(([key,label])=><option key={key} value={key} disabled={key==='contains'&&['number','date','boolean'].includes(filterColumn?.type)}>{label}</option>)}</select>
      {!['isNull','notNull'].includes(op)&&<input aria-label="筛选值" placeholder={filterColumn?.type==='date'?'例如 2026-10-22':filterColumn?.type==='boolean'?'true 或 false':'输入筛选值'} maxLength={1000} value={value} onChange={event=>setValue(event.target.value)}/>}
      <button type="submit" disabled={busy||!field}>应用筛选</button>
      {filterError&&<span role="alert" className="notebook-table-error">{filterError}</span>}
      {filters.length>0&&<span role="status">已应用：{columns.find((column:any)=>column.key===filters[0].field)?.label??filters[0].field} {operators.find(([key])=>key===filters[0].op)?.[1]} {recordText(filters[0].value??'')}</span>}
    </form>
    {(data?.stale||output.stale)&&<p className="notebook-table-warning" role="status">这是已保存的历史结果；代码或上游数据已变化，翻页不会重新计算。</p>}
    {data&&data.fullResultAvailable===false&&<p className="notebook-table-warning" role="status">只保存了 {data.snapshotRowCount} 行预览，不能查看未保存的行。请重新读取完整来源后再查看。</p>}
    {error?<p role="alert" className="notebook-table-error">{error} <button type="button" disabled={busy} onClick={()=>setRetry(value=>value+1)}>重试</button></p>:
      <NotebookTable columns={shownColumns} rows={data?.rows??[]} offset={data?.offset??page*size} label={`${output.name} · ${data?.fullResultAvailable===false?'已保存预览':'执行结果'}`} loading={busy} scopeLabel="当前结果页 · 点击单元格查看记录" onHeaderClick={(key:string)=>!busy&&changeSort(nextColumnSort(sort,key))} onEvent={openRow}/>}
    <div className="notebook-table-pagination" aria-label="结果分页" aria-busy={busy}>
      <span role="status">{busy?'正在读取结果…':data?`${search||filters.length?`匹配 ${data.filteredCount} / ${data.snapshotRowCount} 行`:`共 ${data.filteredCount} 行`} · ${view.first}–${view.last} 行`:'未读取到结果'}</span>
      <label>每页<select aria-label="每页行数" value={size} disabled={busy} onChange={event=>{setSize(Number(event.target.value));setPage(0)}}>{[20,50,100,200].map(count=><option key={count} value={count}>{count}</option>)}</select>行</label>
      <button type="button" disabled={busy||!data||page===0} onClick={()=>setPage(0)}>首页</button>
      <button type="button" disabled={busy||!data||page===0} onClick={()=>setPage(page-1)}>上一页</button>
      <span>第 {page+1} / {data?view.pages:'—'} 页</span>
      <button type="button" disabled={busy||!data||page>=view.pages-1} onClick={()=>setPage(page+1)}>下一页</button>
      <button type="button" disabled={busy||!data||page>=view.pages-1} onClick={()=>setPage(view.pages-1)}>末页</button>
      <form key={`${page}:${view.pages}`} onSubmit={event=>{event.preventDefault();const input=event.currentTarget.elements.namedItem('page') as HTMLInputElement;const next=Number(input.value);if(Number.isInteger(next)&&next>=1&&next<=view.pages)setPage(next-1)}}><input name="page" type="number" min={1} max={view.pages} defaultValue={page+1} aria-label="跳转页码" disabled={busy||!data}/><button disabled={busy||!data} type="submit">跳转</button></form>
    </div>
    <p className="notebook-table-hint">浏览已保存的执行结果。源代码中的行数限制仍然有效；此处的筛选和排序不会改变分析结果。</p>
    {record&&<div className="notebook-row-detail" role="region" aria-label="记录详情"><div><strong>第 {record.index} 条记录</strong><button type="button" onClick={()=>setRecord(null)}>关闭详情</button></div><dl>{columns.map((column:any)=><React.Fragment key={column.key}><dt>{column.label??column.key}</dt><dd>{recordText(record.row[column.key])}</dd></React.Fragment>)}</dl></div>}
  </section>
}
