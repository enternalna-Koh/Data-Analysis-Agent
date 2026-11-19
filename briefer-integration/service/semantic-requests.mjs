import {createHash,randomUUID} from 'node:crypto';
import {readFile,writeFile,mkdir,rename} from 'node:fs/promises';
import {dirname} from 'node:path';
import {check} from '../contracts/index.mjs';

export const analysisWorkflowAuthority=Symbol('host-verified-analysis-coordinator');
export const requestDigest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clone=value=>structuredClone(value);
// Bind the source identity, not one selected table: related tables in this same
// database remain available, while reconnecting the same ID cannot expand it.
function sourceBinding(source){
  const invalid=()=>check(false,'SEMANTIC_SCOPE_MISMATCH','分析的数据源绑定不完整，请重新建立分析会话。',{},403);
  if(source?.kind==='connection'){
    if(![source.connectionId,source.provider,source.database].every(v=>typeof v==='string'&&v.length>0)||!(source.connectionRevision==null||Number.isInteger(source.connectionRevision)&&source.connectionRevision>0))invalid();
    return {kind:'connection',connectionId:source.connectionId,provider:source.provider,database:source.database,connectionRevision:source.connectionRevision??null};
  }
  if(source?.kind==='dataset'){
    if(typeof source.datasetId!=='string'||!source.datasetId||!Number.isInteger(source.datasetVersion)||source.datasetVersion<1)invalid();
    return {kind:'dataset',datasetId:source.datasetId,datasetVersion:source.datasetVersion};
  }
  return invalid();
}

/** Durable handoffs, not another execution queue. Native DSH still owns all agents. */
export class SemanticRequests {
  constructor(path){this.path=path;this.rows=new Map();this.pending=Promise.resolve();this.locks=new Map();}
  async initialize(){
    const rows=JSON.parse(await readFile(this.path,'utf8').catch(e=>{if(e.code==='ENOENT')return '[]';throw e;}));
    for(const row of rows)this.rows.set(row.requestId,row);
  }
  async exclusive(key,action){
    const task=(this.locks.get(key)??Promise.resolve()).catch(()=>{}).then(action);this.locks.set(key,task);
    try{return await task;}finally{if(this.locks.get(key)===task)this.locks.delete(key);}
  }
  async persist(){await mkdir(dirname(this.path),{recursive:true});const temp=`${this.path}.${randomUUID()}.tmp`;await writeFile(temp,JSON.stringify([...this.rows.values()]));await rename(temp,this.path);}
  list(projectId,sessionId,documentId){return [...this.rows.values()].filter(r=>r.projectId===projectId&&r.ownerSessionId===sessionId&&(!documentId||r.documentId===documentId)).map(clone);}
  get(projectId,sessionId,id){const row=this.rows.get(id);check(row&&row.projectId===projectId&&row.ownerSessionId===sessionId,'SEMANTIC_REQUEST_NOT_FOUND','此分析会话没有对应建模交接。',{},404);return clone(row);}
  async save(row){const task=this.pending.catch(()=>{}).then(async()=>{const previous=this.rows.get(row.requestId);this.rows.set(row.requestId,clone(row));try{await this.persist();}catch(e){if(previous)this.rows.set(row.requestId,previous);else this.rows.delete(row.requestId);throw e;}return clone(row);});this.pending=task;return task;}
  async resolveScope({header,workspaceId,readSessionHeader}){
    if(header?.agentPreset!=='data-analyst')return null;
    let owner=header;
    if(header.origin==='subagent'){
      check(header.agentPreset==='data-analyst'&&header.delegationDepth===1&&header.parentSession,'SEMANTIC_SCOPE_MISMATCH','只允许主分析会话的直接专业子任务。',{},403);
      owner=await readSessionHeader(header.parentSession);
      check(owner?.id===header.parentSession,'SEMANTIC_SCOPE_MISMATCH','分析父会话身份不一致。',{},403);
    }
    if(owner?.agentPreset!=='data-analyst'||owner.parentSession||owner.origin==='subagent')return null;
    const rows=this.list(workspaceId,owner.id);
    if(!rows.length)return null;
    check(new Set(rows.map(r=>r.semanticProjectId)).size===1,'SEMANTIC_SCOPE_MISMATCH','会话的数据源绑定不一致。',{},403);
    const bindings=rows.map(row=>sourceBinding(row.source));
    check(new Set(bindings.map(requestDigest)).size===1,'SEMANTIC_SCOPE_MISMATCH','会话的数据库或文件版本已变化，请在新分析会话处理新来源。',{},403);
    return {workspaceId,semanticProjectId:rows[0].semanticProjectId,sessionId:header.id,ownerSessionId:owner.id,analysisSourceBinding:bindings[0]};
  }
}
