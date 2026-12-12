import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { API, check, failure } from '../contracts/index.mjs';
export function createBrieferHttp({service,reject,assets}) {
  const streams=new Set();
  const json=(res,status,body)=>{res.writeHead(status,{'Content-Type':'application/json;charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(body));};
  const readJson=async(req,limit=2*1024*1024)=>{
    check(req.headers['content-type']?.startsWith('application/json'),'INVALID_CONTENT_TYPE','请求必须为 JSON',{},415);
    const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;check(size<=limit,'REQUEST_TOO_LARGE',`请求超过 ${Math.round(limit/(1024*1024))} MB`,{},413);chunks.push(chunk);}
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  };
  return {
    async handle(req,res){
      const rejected=reject(req);if(rejected){json(res,rejected,{ok:false,error:{code:'UNAUTHORIZED',message:'请通过当前网站入口访问'}});return;}
      const path=new URL(req.url,'http://localhost').pathname;
      try {
        if(path.startsWith(`${API}/assets/`)&&req.method==='GET'){
          const file=path.slice(`${API}/assets/`.length);check(['notebook.js','notebook.css','events.js'].includes(file)||/^native\/[a-zA-Z0-9_./-]+$/.test(file)&&!file.includes('..'),'NOT_FOUND','资源不存在',{},404);
          const data=await readFile(join(assets,file));res.writeHead(200,{'Content-Type':file.endsWith('.js')?'text/javascript;charset=utf-8':'text/css;charset=utf-8','Cache-Control':'no-cache'});res.end(data);return;
        }
        if(path.startsWith(`${API}/ai/`)){
          check(service.notebookAi,'AI_NOT_AVAILABLE','当前环境未启用笔记本 AI 服务',{},503);
          if(path===`${API}/ai/config`&&req.method==='GET'){json(res,200,{ok:true,value:await service.notebookAi.publicConfig()});return;}
          if(path===`${API}/ai/config`&&req.method==='PUT'){const body=await readJson(req,256*1024);json(res,200,{ok:true,value:await service.notebookAi.updateConfig(body)});return;}
          if(path===`${API}/ai/models`&&req.method==='POST'){
            const body=await readJson(req,256*1024),controller=new AbortController(),timer=setTimeout(()=>controller.abort(),15000);
            const onClose=()=>{if(!res.writableEnded)controller.abort();};res.on('close',onClose);
            try{json(res,200,{ok:true,value:{models:await service.notebookAi.discoverModels(body,controller.signal)}});}
            finally{clearTimeout(timer);res.off?.('close',onClose);}
            return;
          }
          if(path===`${API}/ai/test`&&req.method==='POST'){
            const body=await readJson(req,256*1024),controller=new AbortController(),timer=setTimeout(()=>controller.abort(),25000);
            const onClose=()=>{if(!res.writableEnded)controller.abort();};res.on('close',onClose);
            try{json(res,200,{ok:true,value:await service.notebookAi.testConnection(body,controller.signal)});}
            finally{clearTimeout(timer);res.off?.('close',onClose);}
            return;
          }
          if(path===`${API}/ai/edit`&&req.method==='POST'){
            const body=await readJson(req,512*1024);
            res.writeHead(200,{'Content-Type':'application/x-ndjson;charset=utf-8','Cache-Control':'no-store','X-Accel-Buffering':'no'});
            streams.add(res);
            const controller=new AbortController();
            const onClose=()=>{if(!res.writableFinished)controller.abort();};
            res.on('close',onClose);
            const emit=line=>{if(!res.destroyed&&!res.writableEnded)res.write(`${JSON.stringify(line)}\n`);};
            try{
              const finalText=await service.notebookAi.streamEdit(body,text=>emit({type:'suggestion',text}),controller.signal);
              emit({type:'done',text:finalText});
            }catch(error){
              if(error?.name!=='AbortError'&&!controller.signal.aborted){
                emit({type:'error',code:error?.code??'AI_REQUEST_FAILED',message:error?.message||'AI 请求失败'});
              }
            }finally{
              res.off?.('close',onClose);
              streams.delete(res);
              if(!res.writableEnded)res.end();
            }
            return;
          }
          check(false,'NOT_FOUND','AI 接口不存在',{},404);
        }
        const native=path.match(/^\/api\/briefer\/v1\/native\/([^/]+)(\/v1\/workspaces\/.*)$/);
        if(native){
          const projectId=decodeURIComponent(native[1]);
          check((await service.analysis.call('projects',{})).some(p=>p.id===projectId),'PROJECT_NOT_FOUND','找不到项目',{},404);
          const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;check(size<=20*1024*1024,'REQUEST_TOO_LARGE','文件超过 20 MB',{},413);chunks.push(chunk);}
          const resourcePath=native[2]+new URL(req.url,'http://localhost').search;
          const resourceOptions={method:req.method,headers:Object.fromEntries(['content-type','x-file-name','x-file-name-encoding'].filter(k=>req.headers[k]).map(k=>[k,req.headers[k]])),...(chunks.length?{body:Buffer.concat(chunks)}:{})};
          const upstream=await service.projectFiles?.nativeResource(projectId,resourcePath,resourceOptions)??await service.adapter.resource(projectId,resourcePath,resourceOptions);
          res.writeHead(upstream.status,{'Content-Type':upstream.headers.get('content-type')??'application/octet-stream','Cache-Control':'no-store',...(upstream.headers.get('content-disposition')?{'Content-Disposition':upstream.headers.get('content-disposition')}:{})});
          res.end(Buffer.from(await upstream.arrayBuffer()));return;
        }
        check(path===`${API}/rpc`&&req.method==='POST','NOT_FOUND','接口不存在',{},404);
        const {method,args}=await readJson(req);
        json(res,200,{ok:true,value:await service.call(method,args)});
      }catch(error){if(!res.headersSent)json(res,error.status??400,failure(error));else res.end();}
    },
    dispose(){for(const res of streams)res.end();streams.clear();}
  };
}
