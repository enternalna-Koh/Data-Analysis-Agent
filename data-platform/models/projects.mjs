import {createHash,randomUUID} from 'node:crypto';
import {requireWorkspace} from '../contracts/index.mjs';
import {checkModel} from './definition.mjs';
import {normalizeProjectSource,sameProjectSource,datasetOrigin,datasetMatchesProject} from './project-source.mjs';
export const defaultProjectId=workspaceId=>'smp_'+createHash('md5').update(workspaceId).digest('hex');
export class SemanticProjects {
  constructor(pool,{data,connections}={}){this.pool=pool;this.data=data;this.connections=connections;}
  async migrate(){
    await this.pool.query(`create table if not exists catalog.semantic_projects (
      id text primary key, workspace_id text not null, name text not null, description text not null default '',
      version int not null default 1, updated_at timestamptz not null default now());
    alter table catalog.semantic_projects add column if not exists source jsonb;
    alter table catalog.models add column if not exists semantic_project_id text references catalog.semantic_projects(id);
    insert into catalog.semantic_projects(id,workspace_id,name,description)
      select distinct 'smp_'||md5(workspace_id),workspace_id,'工作区语义项目','工作区中已有的业务模型'
      from catalog.models where semantic_project_id is null on conflict(id) do nothing;
    update catalog.models set semantic_project_id='smp_'||md5(workspace_id) where semantic_project_id is null;
    create table if not exists catalog.model_project_sessions (
      session_id text primary key, workspace_id text not null,
      semantic_project_id text not null references catalog.semantic_projects(id),
      operation_id text not null, created_at timestamptz not null default now(),
      unique(workspace_id,operation_id)
    );`);
  }
  async ensureDefault(workspaceId){
    requireWorkspace(workspaceId);const id=defaultProjectId(workspaceId);
    await this.pool.query(`insert into catalog.semantic_projects(id,workspace_id,name,description,source) values($1,$2,'工作区语义项目','工作区中已有的业务模型','{"kind":"connection","connectionId":"builtin-postgres"}'::jsonb) on conflict(id) do nothing`,[id,workspaceId]);return id;
  }
  async list(workspaceId){
    requireWorkspace(workspaceId);
    const rows=(await this.pool.query(`select p.id,p.workspace_id as "workspaceId",p.name,p.description,p.source,p.version,p.updated_at as "updatedAt",
      (select count(*)::int from catalog.models m where m.semantic_project_id=p.id) as "modelCount"
      from catalog.semantic_projects p where p.workspace_id=$1 order by p.name,p.id`,[workspaceId])).rows;
    return Promise.all(rows.map(async p=>{let info=null;try{if(p.source)info=await this.resolveSource(workspaceId,p.source);}catch{}return {...p,isDefault:p.id===defaultProjectId(workspaceId),sourceLabel:info?.label??(p.source?'来源不可用':'待绑定数据源'),sourceStatus:info?'ready':p.source?'unavailable':'unbound',sourceProvider:info?.provider??null};}));
  }
  async get(workspaceId,id){
    const project=(await this.list(workspaceId)).find(p=>p.id===id);
    checkModel(project,'语义项目不存在','SEMANTIC_PROJECT_NOT_FOUND',404);return project;
  }
  async sessions(workspaceId){
    requireWorkspace(workspaceId);
    return (await this.pool.query(`select session_id as "sessionId",workspace_id as "workspaceId",
      semantic_project_id as "semanticProjectId",created_at as "createdAt"
      from catalog.model_project_sessions where workspace_id=$1 order by created_at,session_id`,[workspaceId])).rows;
  }
  /** Reserve immutable ownership before publishing the native DSH session. Retries adopt the same ID. */
  async reserveSession({workspaceId,semanticProjectId,operationId}){
    const project=await this.get(workspaceId,semanticProjectId);
    checkModel(typeof operationId==='string'&&operationId.length>0&&operationId.length<=160,'需要会话创建 operationId');
    await this.pool.query(`insert into catalog.model_project_sessions(session_id,workspace_id,semantic_project_id,operation_id)
      values($1,$2,$3,$4) on conflict(workspace_id,operation_id) do nothing`,[`session-${randomUUID()}`,workspaceId,project.id,operationId]);
    const {rows}=await this.pool.query(`select session_id as "sessionId",workspace_id as "workspaceId",
      semantic_project_id as "semanticProjectId",created_at as "createdAt"
      from catalog.model_project_sessions where workspace_id=$1 and operation_id=$2`,[workspaceId,operationId]);
    checkModel(rows[0].semanticProjectId===project.id,'本次创建已用于其他数据模型项目','MODEL_SESSION_CONFLICT',409);
    return rows[0];
  }
  async resolveSource(workspaceId,input){
    const source=normalizeProjectSource(input);
    if(source.kind==='connection'){
      if(!this.connections&&source.connectionId==='builtin-postgres')return {source,label:'本地 PostgreSQL',provider:'postgresql'};
      const connection=(await this.connections.list(workspaceId)).find(c=>c.id===source.connectionId);
      checkModel(connection,'连接不存在或不属于当前工作区。','PROJECT_SOURCE_NOT_FOUND',404);
      return {source,label:connection.name,provider:connection.provider};
    }
    if(source.kind==='file'){
      const file=(await this.data.files(workspaceId)).find(f=>f.id===source.fileId);
      checkModel(file,'文件不存在或不属于当前工作区。','PROJECT_SOURCE_NOT_FOUND',404);
      return {source,label:file.name,provider:'file'};
    }
    const schema=await this.data.schema(source.datasetId);
    checkModel(schema.workspaceId===workspaceId,'文件数据集不属于当前工作区。','PROJECT_SOURCE_NOT_FOUND',404);
    checkModel(!schema.source?.connectionId&&!schema.source?.documentId&&schema.source?.kind!=='model-result','请选择原始文件数据集，数据库结果请绑定对应连接。','INVALID_PROJECT_SOURCE');
    return {source,label:schema.name,provider:'dataset'};
  }
  async requireBound(workspaceId,id){
    const project=await this.get(workspaceId,id);
    checkModel(project.source,'请先在项目信息中绑定数据库或文件。','PROJECT_SOURCE_REQUIRED',409);
    await this.resolveSource(workspaceId,project.source);return project;
  }
  async assertDataset(workspaceId,id,datasetId,version){
    const project=await this.requireBound(workspaceId,id);
    checkModel(await datasetMatchesProject(this.data,workspaceId,project.source,datasetId,version),'此数据不属于项目绑定的数据源。','PROJECT_SOURCE_MISMATCH',403);return project;
  }
  async assertConnection(workspaceId,id,connectionId){
    const project=await this.requireBound(workspaceId,id);
    checkModel(project.source.kind==='connection'&&project.source.connectionId===connectionId,'此连接不属于项目绑定的数据源。','PROJECT_SOURCE_MISMATCH',403);return project;
  }
  async catalog(workspaceId,id){
    const project=await this.requireBound(workspaceId,id);
    const all=[...await this.data.datasets(workspaceId),...(workspaceId==='default'?[]:await this.data.datasets('default'))];
    const datasets=[];for(const d of all)if(await datasetMatchesProject(this.data,workspaceId,project.source,d.id,d.currentVersion))datasets.push({...d,displayDatabaseName:project.sourceLabel,displaySchemaName:project.source.kind==='connection'?(project.source.connectionId==='builtin-postgres'?d.physicalSchema:d.source?.table?.schema??'已保存的数据表'):'文件数据表'});
    return {project,datasets,files:(await this.data.files(workspaceId)).filter(f=>project.source.kind==='file'&&project.source.fileId===f.id)};
  }
  async backfillBindings(workspaceId){
    const {rows}=await this.pool.query('select id,workspace_id from catalog.semantic_projects where source is null and ($1::text is null or workspace_id=$1)',[workspaceId??null]);
    for(const project of rows){
      const models=(await this.pool.query('select v.definition from catalog.models m join catalog.model_versions v on v.model_id=m.id and v.version=m.current_version where m.semantic_project_id=$1',[project.id])).rows;
      if(!models.length)continue;
      try{
        const origins=await Promise.all(models.map(({definition:d})=>datasetOrigin(this.data,project.workspace_id,d.datasetId,d.datasetVersion)));
        if(!origins.every(source=>sameProjectSource(source,origins[0])))continue;
        await this.resolveSource(project.workspace_id,origins[0]);
        await this.pool.query('update catalog.semantic_projects set source=$2,version=version+1,updated_at=now() where id=$1 and source is null',[project.id,JSON.stringify(origins[0])]);
      }catch{/* Ambiguous/unavailable historical sources remain explicitly unbound. */}
    }
  }
  async save({workspaceId,id,name,description='',expectedVersion,source:requestedSource}){
    requireWorkspace(workspaceId);
    checkModel(/^smp_[a-f0-9]{32}$/.test(id),'无效的语义项目 ID');
    checkModel(typeof name==='string'&&name.trim()&&name.trim().length<=120,'项目名称须为 1–120 字符');
    checkModel(typeof description==='string'&&description.length<=2000,'项目说明最多 2000 字符');
    checkModel(expectedVersion===undefined||Number.isInteger(expectedVersion)&&expectedVersion>0,'无效的项目版本');
    name=name.trim();description=description.trim();const client=await this.pool.connect();
    try{
      await client.query('begin');await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))',[id]);
      const prior=(await client.query('select * from catalog.semantic_projects where id=$1 for update',[id])).rows[0];
      if(prior)checkModel(prior.workspace_id===workspaceId,'语义项目不存在','SEMANTIC_PROJECT_NOT_FOUND',404);
      const source=normalizeProjectSource(requestedSource??prior?.source);
      await this.resolveSource(workspaceId,source);
      checkModel(!prior?.source||sameProjectSource(prior.source,source),'项目的数据源已固定；请新建项目使用其他来源。','PROJECT_SOURCE_LOCKED',409);
      if(prior&&!prior.source){
        const existing=(await client.query('select v.definition from catalog.models m join catalog.model_versions v on v.model_id=m.id and v.version=m.current_version where m.semantic_project_id=$1',[id])).rows;
        for(const {definition:d} of existing)checkModel(await datasetMatchesProject(this.data,workspaceId,source,d.datasetId,d.datasetVersion),'已有模型包含其他来源，不能将它们绑定到此数据源。','PROJECT_SOURCE_MISMATCH',409);
      }
      if(prior){
        checkModel(prior.workspace_id===workspaceId,'语义项目不存在','SEMANTIC_PROJECT_NOT_FOUND',404);
        if(prior.name!==name||prior.description!==description||!sameProjectSource(prior.source,source)){
          checkModel(prior.version===expectedVersion,'项目已更新，请刷新后再编辑','SEMANTIC_PROJECT_CONFLICT',409);
          await client.query('update catalog.semantic_projects set name=$2,description=$3,source=$4,version=version+1,updated_at=now() where id=$1',[id,name,description,JSON.stringify(source)]);
        }
      }else{
        checkModel(expectedVersion===undefined,'语义项目不存在','SEMANTIC_PROJECT_NOT_FOUND',404);
        await client.query('insert into catalog.semantic_projects(id,workspace_id,name,description,source) values($1,$2,$3,$4,$5)',[id,workspaceId,name,description,JSON.stringify(source)]);
      }
      await client.query('commit');
    }catch(e){await client.query('rollback');throw e;}finally{client.release();}
    return this.get(workspaceId,id);
  }
}
