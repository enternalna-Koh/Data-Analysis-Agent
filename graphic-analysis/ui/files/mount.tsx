import React,{useEffect,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {ImportDialog} from './ImportDialog';
import {DataBrowserClient} from '../../../data-platform/ui/client.mjs';
import styles from '../feature.css';

/** File import has its own DOM boundary; it does not mount a GW workspace. */
export function mountDataImport(container:HTMLElement,options:any){
  const {file,projectId,beforeImport,onImported,onClose}=options;
  if(file.size>12*1024*1024)throw new Error('支持最多 12 MB 的 CSV / JSON / XLSX / XLS 文件');
  if(!/\.(csv|json|xlsx|xls)$/i.test(file.name))throw new Error('请选择 CSV、JSON 或 Excel 文件');
  const api=new DataBrowserClient(),client={call:(method:string,args:any)=>api.rpc('analysis',method,args)};
  const host=document.createElement('div'),shadow=host.attachShadow({mode:'open'});
  container.append(host);const style=document.createElement('style');style.textContent=styles;shadow.append(style);
  const element=document.createElement('div');element.className='analysis-host';shadow.append(element);
  let disposed=false;
  const complete=async(result:any)=>{if(!disposed)await onImported(result)};
  const close=()=>{if(!disposed)onClose()};
  function TextImport(){
    const dialog=useRef<HTMLDialogElement>(null),[error,setError]=useState('');
    useEffect(()=>{
      dialog.current?.showModal();let alive=true;
      void (async()=>{await beforeImport();const result=await client.call('import',{projectId,name:file.name.replace(/\.(csv|json)$/i,''),format:/\.csv$/i.test(file.name)?'csv':'json',content:await file.text(),operationId:crypto.randomUUID()});await complete(result);close()})().catch(e=>{if(alive)setError(e.message)});
      return()=>{alive=false};
    },[]);
    return <dialog ref={dialog} className="analysis-file-dialog" aria-label="导入数据" onCancel={e=>{e.preventDefault();if(error)close()}}><h2>导入数据</h2>{error?<><p role="alert">{error}</p><button onClick={close}>关闭</button></>:<p role="status">正在导入 {file.name}…</p>}</dialog>;
  }
  const root=createRoot(element);
  root.render(/\.(xlsx|xls)$/i.test(file.name)?<ImportDialog {...{file,projectId,client,beforeImport}} onImported={complete} onClose={close}/>:<TextImport/>);
  return {dispose(){if(disposed)return;disposed=true;root.unmount();host.remove()}};
}
