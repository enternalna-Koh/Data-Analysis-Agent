import {readFile,writeFile,mkdir,rename} from 'node:fs/promises';
import {dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
const key=row=>JSON.stringify([row.projectId,row.ownerSessionId,row.documentId]);
/** File workflow identity is separate from database/model handoffs. */
export class FileAnalysisBindings{
  constructor(path){this.path=path;this.rows=new Map();this.pending=Promise.resolve();this.locks=new Map();}
  async initialize(){for(const row of JSON.parse(await readFile(this.path,'utf8').catch(e=>{if(e.code==='ENOENT')return '[]';throw e;})))this.rows.set(key(row),row);}
  get(projectId,ownerSessionId,documentId){const row=this.rows.get(key({projectId,ownerSessionId,documentId}));return row?structuredClone(row):null;}
  async exclusive(projectId,ownerSessionId,documentId,action){const id=key({projectId,ownerSessionId,documentId}),task=(this.locks.get(id)??Promise.resolve()).catch(()=>{}).then(action);this.locks.set(id,task);try{return await task;}finally{if(this.locks.get(id)===task)this.locks.delete(id);}}
  async save(row){const task=this.pending.catch(()=>{}).then(async()=>{const id=key(row),previous=this.rows.get(id);this.rows.set(id,structuredClone(row));try{await mkdir(dirname(this.path),{recursive:true});const temp=`${this.path}.${randomUUID()}.tmp`;await writeFile(temp,JSON.stringify([...this.rows.values()]));await rename(temp,this.path);}catch(e){if(previous)this.rows.set(id,previous);else this.rows.delete(id);throw e;}return structuredClone(row);});this.pending=task;return task;}
}
