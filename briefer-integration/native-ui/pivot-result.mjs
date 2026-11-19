const label=value=>value===undefined?'-':value===null?'null':typeof value==='object'?JSON.stringify(value):String(value)
const cell=value=>value!==null&&typeof value==='object'?JSON.stringify(value):value??null
const rowPath=value=>Array.isArray(value)?value:[value]
export function pivotResultSnapshot(result) {
  const {index,columns:paths,data}=result.data
  if(index.length!==data.length||data.some(row=>row.length!==paths.length))throw new Error('透视表结果的行列数量不一致，请重新运行。')
  const width=Math.max(result.pivotRows.length,...index.map(value=>rowPath(value).length),0)
  const rowColumns=Array.from({length:width},(_,i)=>({key:`row_${i}`,label:result.pivotRows[i]??'索引',sort:result.pivotRows[i]?{_tag:'row',row:result.pivotRows[i]}:null}))
  const values=paths.map((path,i)=>({key:`value_${i}`,label:[...path.slice(1),path[0]].map(label).join(' / '),sort:{_tag:'column',metric:label(path[0]),columnValues:path.slice(1)}}))
  const rows=index.map((path,r)=>Object.fromEntries([
    ...rowColumns.map((column,i)=>[column.key,cell(rowPath(path)[i])]),
    ...values.map((column,i)=>[column.key,cell(data[r][i])]),
  ]))
  return {columns:[...rowColumns,...values],rows,offset:Math.max(0,result.page-1)*result.pageSize}
}
export function nextPivotSort(column,current) {
  if(!column?.sort)return undefined
  const target=column.sort
  const same=current&&current._tag===target._tag&&(target._tag==='row'?current.row===target.row:current.metric===target.metric&&JSON.stringify(current.columnValues)===JSON.stringify(target.columnValues))
  return same&&current.order==='asc'?null:{...target,order:same&&current.order==='desc'?'asc':'desc'}
}
