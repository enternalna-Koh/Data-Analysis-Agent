import {mkdir,readFile,writeFile,rename} from 'node:fs/promises';
import {dirname} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {requireSemantic} from './context.mjs';

const sameProject=(a,b)=>a.workspaceId===b.workspaceId&&a.semanticProjectId===b.semanticProjectId;
export const builderDraftId=(scope,editor)=>'build_'+createHash('sha256').update(JSON.stringify([scope.workspaceId,scope.semanticProjectId,scope.ownerSessionId,editor.modelId??editor.draftId])).digest('hex').slice(0,32);

/** Single-host durable draft store. No formal-model writes; serialized compare-and-swap. */
export function createBuilderDraftStore(path){
  let queue=Promise.resolve();
  const read=async()=>{try{return JSON.parse(await readFile(path,'utf8'));}catch(e){if(e.code==='ENOENT')return {};throw e;}};
  const list=async scope=>{await queue;return Object.values(await read()).filter(d=>sameProject(d,scope)&&(!scope.ownerSessionId||d.ownerSessionId===scope.ownerSessionId));};
  return {
    list,
    async get(scope,id){const result=(await list(scope)).find(d=>d.id===id);requireSemantic(result,'草稿不存在或不属于此会话。','MODELING_DRAFT_NOT_FOUND',404);return result;},
    save(scope,input){
      const work=queue.then(async()=>{
        const all=await read(),prior=all[input.id];
        requireSemantic(!prior||(sameProject(prior,scope)&&prior.ownerSessionId===scope.ownerSessionId),'草稿不属于此会话。');
        requireSemantic((prior?.revision??0)===input.expectedRevision,'草稿已变化，请读取当前 revision 后重试。','MODELING_DRAFT_CONFLICT');
        const {expectedRevision,...content}=input;
        const value={...content,...scope,revision:(prior?.revision??0)+1,savedAt:new Date().toISOString(),status:'draft'};
        all[value.id]=value;await mkdir(dirname(path),{recursive:true});
        const temp=path+'.'+randomUUID()+'.tmp';await writeFile(temp,JSON.stringify(all),'utf8');await rename(temp,path);return value;
      });
      queue=work.catch(()=>{});return work;
    }
  };
}

export function createBuilderDraftHttp({store,adapter,reject}){
  return async(req,res)=>{
    const reply=(status,value)=>{res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify(value));};
    const denied=reject(req);if(denied)return reply(denied,{ok:false,error:{message:'请通过当前网站访问。'}});
    try{
      requireSemantic(req.method==='GET','仅支持读取草稿。','METHOD_NOT_ALLOWED',405);
      const q=new URL(req.url,'http://localhost').searchParams;
      const scope={workspaceId:q.get('workspaceId'),semanticProjectId:q.get('semanticProjectId')};
      const projects=await adapter.listSemanticProjects(scope.workspaceId);
      requireSemantic(projects.some(p=>p.id===scope.semanticProjectId),'语义项目不存在。','SEMANTIC_PROJECT_NOT_FOUND',404);
      return reply(200,{ok:true,value:await store.list(scope)});
    }catch(e){return reply(e.status??400,{ok:false,error:{code:e.code??'MODELING_DRAFT_ERROR',message:e.message}});}
  };
}
