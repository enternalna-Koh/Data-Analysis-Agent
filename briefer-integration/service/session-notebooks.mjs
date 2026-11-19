import {createHash,randomUUID} from 'node:crypto';
import {readFile,writeFile,mkdir,rename} from 'node:fs/promises';
import {dirname} from 'node:path';
import {check} from '../contracts/index.mjs';

/** Durable one-to-one ownership. A deterministic create operation also survives
 * a crash between the upstream document creation and the local binding write. */
export class SessionNotebooks {
  constructor(path){this.path=path;this.rows=new Map();this.pending=Promise.resolve();}
  async initialize(){
    const rows=JSON.parse(await readFile(this.path,'utf8').catch(e=>{if(e.code==='ENOENT')return '[]';throw e;}));
    const documents=new Set();
    for(const row of rows){
      const key=`${row.projectId}:${row.documentId}`;
      check(!this.rows.has(row.sessionId)&&!documents.has(key),'INVALID_NOTEBOOK_BINDINGS','会话笔记本关联数据重复');
      this.rows.set(row.sessionId,row);documents.add(key);
    }
  }
  get(projectId,sessionId){
    const row=this.rows.get(sessionId);
    check(!row||row.projectId===projectId,'SESSION_PROJECT_MISMATCH','此会话不属于当前项目',{},409);
    return row?{...row}:null;
  }
  list(projectId){return [...this.rows.values()].filter(row=>row.projectId===projectId).map(row=>({...row}));}
  async ensure({projectId,sessionId,documentId,title,requireAvailable=false},create,read){
    const operation=this.pending.catch(()=>{}).then(async()=>{
      const prior=this.get(projectId,sessionId);
      if(prior){
        check(!documentId||prior.documentId===documentId,'SESSION_NOTEBOOK_CONFLICT','一个会话只能使用自己的 Notebook；请切换到目标笔记本的会话。',{documentId:prior.documentId},409);
        if(requireAvailable)await read(prior.documentId);
        return prior;
      }
      if(documentId){
        check(!this.list(projectId).some(row=>row.documentId===documentId),'NOTEBOOK_ALREADY_BOUND','此 Notebook 已属于其他会话，请打开它的会话。',{},409);
        await read(documentId);
      }else{
        const operationId='session-notebook:'+createHash('sha256').update(JSON.stringify([projectId,sessionId])).digest('hex');
        const document=await create({title:title||'未命名分析',operationId});
        documentId=document.documentId;
      }
      check(!this.list(projectId).some(row=>row.documentId===documentId),'NOTEBOOK_ALREADY_BOUND','此 Notebook 已属于其他会话',{},409);
      const row={projectId,sessionId,documentId,createdAt:new Date().toISOString()};
      const rows=[...this.rows.values(),row];
      await mkdir(dirname(this.path),{recursive:true});
      const temp=`${this.path}.${randomUUID()}.tmp`;
      await writeFile(temp,JSON.stringify(rows,null,2));await rename(temp,this.path);
      this.rows.set(sessionId,row);return {...row};
    });
    this.pending=operation;return operation;
  }
}
