import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { API, check, failure } from '../contracts/index.mjs';
export function createBrieferHttp({service,reject,assets}) {
  const streams=new Set();
  const json=(res,status,body)=>{res.writeHead(status,{'Content-Type':'application/json;charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(body));};
  return {
    async handle(req,res){
      const rejected=reject(req);if(rejected){json(res,rejected,{ok:false,error:{code:'UNAUTHORIZED',message:'请通过当前网站入口访问'}});return;}
      const path=new URL(req.url,'http://localhost').pathname;
      try {
        if(path.startsWith(`${API}/assets/`)&&req.method==='GET'){
          const file=path.slice(`${API}/assets/`.length);check(['notebook.js','notebook.css','events.js'].includes(file)||/^native\/[a-zA-Z0-9_./-]+$/.test(file)&&!file.includes('..'),'NOT_FOUND','资源不存在',{},404);
          const data=await readFile(join(assets,file));res.writeHead(200,{'Content-Type':file.endsWith('.js')?'text/javascript;charset=utf-8':'text/css;charset=utf-8','Cache-Control':'no-cache'});res.end(data);return;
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
        check(req.headers['content-type']?.startsWith('application/json'),'INVALID_CONTENT_TYPE','请求必须为 JSON');
        const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;check(size<=2*1024*1024,'REQUEST_TOO_LARGE','请求超过 2 MB',{},413);chunks.push(chunk);}
        const {method,args}=JSON.parse(Buffer.concat(chunks).toString('utf8'));
        json(res,200,{ok:true,value:await service.call(method,args)});
      }catch(error){if(!res.headersSent)json(res,error.status??400,failure(error));else res.end();}
    },
    dispose(){for(const res of streams)res.end();streams.clear();}
  };
}
