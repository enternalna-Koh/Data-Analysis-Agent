import React, {createContext,useEffect,useMemo,useRef,useState} from 'react';
import {createTableView} from '../../table-host/view.mjs';
import {TABLE_PAGE_SIZES,createTablePageLoader} from './table-browser.mjs';
const TableView=createTableView(React);
export const NotebookDrillContext=createContext<any>(null);
const control:React.CSSProperties={border:'1px solid #d8deea',borderRadius:4,padding:'5px 8px',background:'inherit',color:'inherit',font:'inherit'};
/** Controls are ephemeral: no persistence callback or GW store mutation exists here. */
export function NotebookTableBrowser({columns,loadPage,height=380,appearance='light',label='当前结果',note='',onRender,onError}:any){
  const [page,setPage]=useState(0),[size,setSize]=useState(50),[filter,setFilter]=useState<any>(null),[sort,setSort]=useState<any>(null);
  const [key,setKey]=useState(columns[0]?.key??''),[op,setOp]=useState('contains'),[value,setValue]=useState(''),[jump,setJump]=useState('1'),[attempt,setAttempt]=useState(0);
  const [result,setResult]=useState<any>({rows:[],total:null,offset:0,loading:true,error:''});
  const callbacks=useRef({onRender,onError});callbacks.current={onRender,onError};
  useEffect(()=>{
    let cancelled=false;
    setResult((previous:any)=>({...previous,rows:[],loading:true,error:''}));callbacks.current.onRender?.('computing');
    Promise.resolve().then(()=>loadPage({page,size,filter,sort})).then(next=>{
      if(cancelled)return;setResult({...next,loading:false,error:''});setJump(String(next.page+1));callbacks.current.onRender?.('idle');
    }).catch(error=>{if(cancelled)return;setResult({rows:[],total:null,offset:0,loading:false,error:error.message});callbacks.current.onRender?.('error');callbacks.current.onError?.(error);});
    return()=>{cancelled=true;};
  },[loadPage,page,size,filter,sort,attempt]);
  const pages=result.total===null?0:Math.max(1,Math.ceil(result.total/size)),current=result.page??page;
  const changeSort=(field:string)=>{setPage(0);setSort((previous:any)=>previous?.key===field?(previous.direction==='ascending'?{key:field,direction:'descending'}:null):{key:field,direction:'ascending'});};
  const displayColumns=columns.map((column:any)=>({...column,label:`${column.label??column.key}${sort?.key===column.key?(sort.direction==='ascending'?' ↑':' ↓'):''}`}));
  return <section data-testid="notebook-table-browser" style={{minWidth:0,color:appearance==='dark'?'#e5e7eb':'#253047',fontSize:12}}>
    <form onSubmit={event=>{event.preventDefault();setPage(0);setFilter({key,op,value});}} style={{display:'flex',gap:6,flexWrap:'wrap',alignItems:'center',padding:'8px 0'}}>
      <select aria-label="筛选字段" value={key} onChange={event=>setKey(event.target.value)} style={control}>{columns.map((column:any)=><option key={column.key} value={column.key}>{column.label??column.key}</option>)}</select>
      <select aria-label="筛选条件" value={op} onChange={event=>setOp(event.target.value)} style={control}><option value="contains">包含</option><option value="equals">等于</option><option value="null">为空</option><option value="notNull">非空</option></select>
      {!['null','notNull'].includes(op)&&<input aria-label="筛选值" value={value} onChange={event=>setValue(event.target.value)} placeholder="筛选当前完整结果" style={{...control,maxWidth:180}}/>}
      <button style={control} type="submit" disabled={!key||result.loading}>筛选</button><button style={control} type="button" onClick={()=>{setFilter(null);setSort(null);setValue('');setPage(0)}}>重置视图</button>
      <select aria-label="排序字段" value={sort?.key??''} onChange={event=>{setSort(event.target.value?{key:event.target.value,direction:'ascending'}:null);setPage(0)}} style={control}><option value="">原有顺序</option>{columns.map((column:any)=><option key={column.key} value={column.key}>{column.label??column.key}</option>)}</select>
      {sort&&<button type="button" style={control} onClick={()=>{setSort({...sort,direction:sort.direction==='ascending'?'descending':'ascending'});setPage(0)}}>{sort.direction==='ascending'?'升序 ↑':'降序 ↓'}</button>}
    </form>
    {note&&<p style={{margin:'0 0 8px',opacity:.75}}>{note}</p>}
    {result.error&&<p role="alert">{result.error} <button type="button" style={control} onClick={()=>setAttempt(x=>x+1)}>重试</button></p>}
    <TableView snapshot={{columns:displayColumns,rows:result.rows,offset:result.offset,loading:result.loading,theme:appearance,showRowNumbers:true,textAlign:'left',scopeLabel:label}} height={Math.max(140,height-104)} onEvent={(event:any)=>{if(event.type==='header-click')changeSort(event.columnKey)}}/>
    <div style={{display:'flex',alignItems:'center',gap:8,flexWrap:'wrap',padding:'8px 0'}}>
      <span role="status">{result.loading?'正在读取…':result.total===null?'未取得完整行数':`共 ${result.total} 行 · ${result.total?result.offset+1:0}–${result.offset+result.rows.length} 行 · 第 ${current+1}/${pages} 页`}</span>
      <select aria-label="每页行数" style={control} value={size} onChange={event=>{setSize(Number(event.target.value));setPage(0)}}>{TABLE_PAGE_SIZES.map(n=><option key={n} value={n}>{n} 行/页</option>)}</select>
      <button type="button" style={control} disabled={result.loading||current<=0} onClick={()=>setPage(current-1)}>上一页</button>
      <button type="button" style={control} disabled={result.loading||!pages||current+1>=pages} onClick={()=>setPage(current+1)}>下一页</button>
      <form style={{display:'flex',gap:4}} onSubmit={event=>{event.preventDefault();const n=Number(jump);if(Number.isSafeInteger(n)&&n>=1&&n<=pages)setPage(n-1)}}><input aria-label="跳转页码" type="number" min={1} max={pages||1} value={jump} onChange={event=>setJump(event.target.value)} style={{...control,width:64}}/><button type="submit" style={control} disabled={result.loading||!pages}>跳转</button></form>
    </div>
  </section>;
}
export function CompleteResultBrowser({rows,columns,loading,...props}:any){
  const loadPage=useMemo(()=>createTablePageLoader({columns,loadComplete:()=>rows}),[rows,columns]);
  if(loading)return <p role="status">正在读取当前完整视图…</p>;
  return <NotebookTableBrowser {...props} columns={columns} loadPage={loadPage}/>;
}
