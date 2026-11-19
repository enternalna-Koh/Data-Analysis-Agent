import React,{useEffect,useState} from 'react'
import {runtime} from './runtime'
import {resolvePythonOutputName,validPythonOutputName} from '../../integrations/briefer-extensions/python-output-contract.js'

export default function PythonOutputSetting({block,attrs}:any){
  const bound=resolvePythonOutputName(attrs,attrs.source?.toString()??'')??''
  const [name,setName]=useState(bound)
  const pending=name!==bound,valid=!name||validPythonOutputName(name),key=`python-output:${attrs.id}`
  useEffect(()=>setName(bound),[bound])
  useEffect(()=>{runtime.setWidgetPending(key,pending);return()=>runtime.setWidgetPending(key,false)},[key,pending])
  const apply=()=>{if(!valid)return;block.setAttribute('notebookOutputName',name);runtime.setWidgetPending(key,false)}
  return <div className="notebook-python-output" data-python-output-setting={attrs.id} onBlurCapture={e=>e.stopPropagation()}>
    <label htmlFor={key}>表格输出变量</label>
    <input id={key} value={name} placeholder="例如 customers" aria-invalid={!valid} onChange={e=>setName(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();e.stopPropagation();apply()}if(e.key==='Escape'){e.stopPropagation();setName(bound)}}}/>
    {pending?<><button disabled={!valid} onClick={apply}>应用输出</button><button onClick={()=>setName(bound)}>取消</button></>:<span>{bound?'仅保存此表供指标卡和图表使用；更改后需重新运行。':'未指定时只展示执行内容，不采集内存中的其他表。'}</span>}
    {!valid&&<span role="alert">请输入有效的 Python 变量名。</span>}
  </div>
}
