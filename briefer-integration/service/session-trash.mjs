import {createHash,randomUUID} from 'node:crypto';
import {readFile,writeFile,mkdir,rename,unlink} from 'node:fs/promises';
import {dirname} from 'node:path';
import {check} from '../contracts/index.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const revision=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const id=value=>typeof value==='string'&&value.length>0&&value.length<=200;
const copy=value=>structuredClone(value);
const publicState=row=>({kind:'session',documentId:null,sessionId:row.sessionId,sessionIds:[row.sessionId],title:row.title,revision:row.revision,deletedAt:row.deletedAt});

/** Application tombstones only for sessions without a Notebook binding.
 * DSH conversation history and Notebook ownership are never modified here. */
export class SessionTrash {
  constructor(path){this.path=path;this.rows=new Map();this.operations=new Map();this.pending=Promise.resolve();}
  async initialize(){
    const data=JSON.parse(await readFile(this.path,'utf8').catch(error=>{if(error.code==='ENOENT')return '{"version":1,"rows":[],"operations":[]}';throw error;}));
    check(data?.version===1&&Array.isArray(data.rows)&&Array.isArray(data.operations),'INVALID_SESSION_TRASH','会话回收站记录无效');
    const rows=new Map(),operations=new Map();
    for(const row of data.rows){
      check(row&&id(row.projectId)&&id(row.sessionId)&&typeof row.title==='string'&&revision(row.revision)&&(row.deletedAt===null||(typeof row.deletedAt==='string'&&Number.isFinite(Date.parse(row.deletedAt))))&&!rows.has(row.sessionId),'INVALID_SESSION_TRASH','会话回收站记录无效或重复');
      rows.set(row.sessionId,copy(row));
    }
    for(const receipt of data.operations){
      const key=JSON.stringify([receipt?.projectId,receipt?.operationId]);
      check(receipt&&id(receipt.projectId)&&id(receipt.operationId)&&revision(receipt.fingerprint)&&receipt.value?.kind==='session'&&receipt.value.documentId===null&&revision(receipt.value.revision)&&rows.get(receipt.value.sessionId)?.projectId===receipt.projectId&&!operations.has(key),'INVALID_SESSION_TRASH','会话回收站操作记录无效或重复');
      operations.set(key,copy(receipt));
    }
    this.rows=rows;this.operations=operations;
  }
  state(projectId,sessionId,title='分析会话'){
    check(id(projectId)&&id(sessionId),'INVALID_SESSION','需要有效的项目和会话 ID');
    const row=this.rows.get(sessionId);
    check(!row||row.projectId===projectId,'SESSION_PROJECT_MISMATCH','此会话不属于当前项目',{},409);
    return publicState(row??{projectId,sessionId,title,revision:hash(['session-trash',projectId,sessionId]),deletedAt:null});
  }
  list(projectId){return [...this.rows.values()].filter(row=>row.projectId===projectId&&row.deletedAt!==null).map(publicState);}
  async change(method,args){
    check(method==='session.trash'||method==='session.restore','UNKNOWN_METHOD','会话回收站操作不存在',{},404);
    check(args&&id(args.projectId)&&id(args.sessionId),'INVALID_SESSION','需要有效的项目和会话 ID');
    check(id(args.operationId),'OPERATION_REQUIRED','需要本次操作 ID');
    check(revision(args.expectedRevision),'REVISION_REQUIRED','请先读取当前会话状态');
    check(args.title===undefined||typeof args.title==='string','INVALID_ARGUMENT','会话名称必须是文本');
    // Capture the request before it enters the queue; callers may reuse their object.
    const request={method,projectId:args.projectId,sessionId:args.sessionId,expectedRevision:args.expectedRevision,title:args.title??null};
    const operationId=args.operationId,key=JSON.stringify([request.projectId,operationId]),fingerprint=hash(request);
    const operation=this.pending.catch(()=>{}).then(async()=>{
      const prior=this.state(request.projectId,request.sessionId,request.title??'分析会话');
      const receipt=this.operations.get(key);
      if(receipt){
        check(receipt.fingerprint===fingerprint,'OPERATION_ID_REUSED','operationId 已用于不同请求',{},409);
        return {...copy(receipt.value),duplicate:true};
      }
      check(prior.revision===request.expectedRevision,'VERSION_CONFLICT','会话状态已更新，请刷新后重试。',{revision:prior.revision},409);
      const deleting=method==='session.trash';
      check(deleting?prior.deletedAt===null:prior.deletedAt!==null,deleting?'SESSION_TRASHED':'SESSION_NOT_TRASHED',deleting?'此会话已移入回收站。':'此会话不在回收站中。',{},409);
      const row={projectId:request.projectId,sessionId:request.sessionId,title:request.title??prior.title,revision:hash(['session-trash',request.projectId,request.sessionId,randomUUID()]),deletedAt:deleting?new Date().toISOString():null};
      const value=publicState(row),nextRows=new Map(this.rows),nextOperations=new Map(this.operations);
      nextRows.set(row.sessionId,row);nextOperations.set(key,{projectId:request.projectId,operationId,fingerprint,value});
      await mkdir(dirname(this.path),{recursive:true});
      const temp=`${this.path}.${randomUUID()}.tmp`;
      try{
        await writeFile(temp,JSON.stringify({version:1,rows:[...nextRows.values()],operations:[...nextOperations.values()]},null,2));
        await rename(temp,this.path);
      }catch(error){await unlink(temp).catch(()=>{});throw error;}
      // Publish only after both the state and its idempotency receipt are durable.
      this.rows=nextRows;this.operations=nextOperations;
      return {...copy(value),duplicate:false};
    });
    this.pending=operation;return operation;
  }
}
