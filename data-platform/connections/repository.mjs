import { randomUUID } from 'node:crypto';
import { requireWorkspace } from '../contracts/index.mjs';
import { validateDefinition, mergeCredentials } from './definition.mjs';
import { connectionSecrets } from './secrets.mjs';
import { PythonConnector } from './python.mjs';
import { ConnectionQueries } from './queries.mjs';
import { check, ConnectionError, publicError } from './errors.mjs';

export const BUILTIN_ID='builtin-postgres';
const id = prefix => `${prefix}_${randomUUID().replaceAll('-','')}`;
const scope = (workspaceId,connectionId) => JSON.stringify([workspaceId,connectionId]);
const validId = value => check(typeof value==='string' && (value===BUILTIN_ID || /^con_[a-f0-9]{32}$/.test(value)), '连接 ID 无效。');
export function publicConnection(row) {
  return {id:row.id,workspaceId:row.workspace_id,name:row.name,description:row.description,provider:row.provider,builtin:false,readOnly:false,querySupported:true,executionEngine:'python-sqlalchemy',
    config:row.config,hasCredentials:Boolean(row.encrypted_credentials),status:row.status,lastTestAt:row.last_test_at,lastRefreshAt:row.last_refresh_at,
    tableCount:row.table_count,revision:row.revision,createdAt:row.created_at,updatedAt:row.updated_at};
}
const emptyCatalog = (connectionId,database) => ({connectionId,database,refreshedAt:null,schemas:[],tableCount:0,columnCount:0});

export class ConnectionRepository extends ConnectionQueries {
  constructor(data,{secrets=connectionSecrets,connector}={}) {
    super();this.data=data;this.pool=data.pool;this.secrets=secrets;this.connector=connector??new PythonConnector({secrets});this.refreshing=new Set();
  }
  async migrate() {
    await this.pool.query(`
      create table if not exists catalog.data_connections (
        id text primary key, workspace_id text not null, provider text not null, name text not null, description text not null default '',
        config jsonb not null, encrypted_credentials jsonb not null, revision integer not null default 1,
        status text not null default 'untested', last_test_at timestamptz, last_refresh_at timestamptz, table_count integer,
        created_at timestamptz not null default now(), updated_at timestamptz not null default now()
      );
      create index if not exists data_connections_workspace on catalog.data_connections(workspace_id);
      create table if not exists catalog.connection_schemas (
        workspace_id text not null, connection_id text not null, metadata jsonb not null,
        primary key(workspace_id,connection_id)
      );
      create table if not exists catalog.connection_refreshes (
        id text primary key, workspace_id text not null, connection_id text not null,
        started_at timestamptz not null, record jsonb not null
      );
      create index if not exists connection_refreshes_workspace on catalog.connection_refreshes(workspace_id,started_at desc);
    `);
    await this.migrateQueries();
  }
  async get(workspaceId,connectionId,db=this.pool) {
    requireWorkspace(workspaceId);validId(connectionId);
    const {rows}=await db.query('select * from catalog.data_connections where workspace_id=$1 and id=$2',[workspaceId,connectionId]);
    check(rows[0], '连接不存在或不属于当前工作区。', 'CONNECTION_NOT_FOUND',404);return rows[0];
  }
  async builtin(workspaceId) {
    let health=null;try{health=await this.data.health();}catch{}
    const snapshot=(await this.pool.query('select metadata from catalog.connection_schemas where workspace_id=$1 and connection_id=$2',[workspaceId,BUILTIN_ID])).rows[0]?.metadata;
    return {id:BUILTIN_ID,workspaceId,name:'本地 PostgreSQL',description:'本机共享数据目录（当前工作区及公共数据集，只读）',provider:'postgresql',builtin:true,readOnly:true,querySupported:true,executionEngine:'python-sqlalchemy',
      config:{database:health?.database??snapshot?.database??''},hasCredentials:false,status:health?'connected':'error',lastTestAt:null,
      lastRefreshAt:snapshot?.refreshedAt??null,tableCount:snapshot?.tableCount??null,createdAt:null,updatedAt:snapshot?.refreshedAt??null};
  }
  async list(workspaceId) {
    requireWorkspace(workspaceId);
    const {rows}=await this.pool.query('select * from catalog.data_connections where workspace_id=$1 order by created_at,id',[workspaceId]);
    return [await this.builtin(workspaceId),...rows.map(publicConnection)];
  }
  async resolve(input,db=this.pool) {
    const workspaceId=requireWorkspace(input.workspaceId);
    check(input.id!==BUILTIN_ID,'内置连接只读。','BUILTIN_READ_ONLY');
    const existing=input.id?await this.get(workspaceId,input.id,db):null;
    const definition=validateDefinition(input,existing);
    const connectionId=existing?.id??id('con');
    let previous={};
    if(existing && existing.config.authType===definition.config.authType) {
      try {previous=await this.secrets.decrypt(existing.encrypted_credentials,scope(workspaceId,connectionId));}
      catch(error) {
        // A complete replacement can recover an unreadable saved credential.
        const replacement=definition.config.authType==='password'?input.credentials?.password:input.credentials?.privateKey;
        if(!replacement)throw error;
      }
    }
    const credentials=mergeCredentials(input.credentials,previous,definition.config.authType,existing?.config.authType);
    return {workspaceId,connectionId,existing,definition,credentials};
  }
  async save(input) {
    requireWorkspace(input.workspaceId);
    const client=await this.pool.connect();
    try {
      await client.query('begin');
      if(input.id) await client.query('select id from catalog.data_connections where workspace_id=$1 and id=$2 for update',[input.workspaceId,input.id]);
      const {workspaceId,connectionId,existing,definition,credentials}=await this.resolve(input,client);
      check(!existing || input.expectedRevision === undefined || input.expectedRevision === existing.revision,'连接已被修改，请重新打开后编辑。','CONNECTION_VERSION_CONFLICT',409);
      const encrypted=await this.secrets.encrypt(credentials,scope(workspaceId,connectionId));
      if(existing) {
        await client.query(`update catalog.data_connections set name=$3,description=$4,config=$5,encrypted_credentials=$6,
          revision=revision+1,status='untested',last_test_at=null,last_refresh_at=null,table_count=null,updated_at=now() where workspace_id=$1 and id=$2`,
          [workspaceId,connectionId,definition.name,definition.description,JSON.stringify(definition.config),JSON.stringify(encrypted)]);
        await client.query('delete from catalog.connection_schemas where workspace_id=$1 and connection_id=$2',[workspaceId,connectionId]);
      } else {
        await client.query(`insert into catalog.data_connections(id,workspace_id,provider,name,description,config,encrypted_credentials) values($1,$2,$3,$4,$5,$6,$7)`,
          [connectionId,workspaceId,definition.provider,definition.name,definition.description,JSON.stringify(definition.config),JSON.stringify(encrypted)]);
      }
      const saved=publicConnection(await this.get(workspaceId,connectionId,client));
      await client.query('commit');return saved;
    } catch(error) {await client.query('rollback');throw error;} finally {client.release();}
  }
  async test(input,options={}) {
    const workspaceId=requireWorkspace(input.workspaceId);const started=Date.now();
    let context,error,existing=null;
    if(input.id===BUILTIN_ID) {
      try{context=await this.connector.run({}, {}, 'test', {...options,provider:'builtin-postgres'});}catch(cause){error=publicError(cause);}
    } else {
      const resolved=await this.resolve(input);existing=resolved.existing;
      try {context=await this.connector.run(resolved.definition.config,resolved.credentials,'test',{...options,provider:resolved.definition.provider});}
      catch(cause){error=publicError(cause);}
    }
    const testedAt=new Date().toISOString();
    const result={success:!error,status:error?'error':'connected',durationMs:Date.now()-started,testedAt,...(context?{context}:{}),...(error?{error}:{})};
    // Testing an edited draft must not mark the previously saved configuration as verified.
    if(existing && Object.keys(input).every(key=>['workspaceId','id'].includes(key))) {
      await this.pool.query('update catalog.data_connections set status=$3,last_test_at=$4 where workspace_id=$1 and id=$2 and revision=$5',[workspaceId,input.id,result.status,testedAt,existing.revision]);
    }
    return result;
  }
  async localCatalog(workspaceId) {
    const health=await this.data.health();
    const own=await this.data.datasets(workspaceId);
    const shared=workspaceId==='default'?[]:await this.data.datasets('default');
    const datasets=[...new Map([...own,...shared].filter(item=>item.source?.kind!=='model-result'&&!item.source?.documentId).map(item=>[item.id,item])).values()];
    const schemas=new Map();let columnCount=0;
    for(const dataset of datasets) {
      const name=dataset.physicalSchema??'public';if(!schemas.has(name))schemas.set(name,{name,tables:[]});
      const columns=(dataset.columns??[]).map((column,index)=>({name:column.name,type:column.sourceType??column.type,nullable:column.nullable??null,ordinalPosition:index+1,...(typeof column.description==='string'?{description:column.description}:{})}));
      columnCount+=columns.length;
      schemas.get(name).tables.push({name:dataset.name,physicalName:dataset.physicalTable,datasetId:dataset.id,workspaceId:dataset.workspaceId,type:'DATASET',columns});
    }
    return {database:health.database,schemas:[...schemas.values()],tableCount:datasets.length,columnCount};
  }
  async refresh(workspaceId,connectionId,options={}) {
    requireWorkspace(workspaceId);validId(connectionId);
    const key=scope(workspaceId,connectionId);
    check(!this.refreshing.has(key),'此连接正在刷新，请稍后重试。','REFRESH_IN_PROGRESS',409);
    this.refreshing.add(key);
    let saved;
    try {saved=connectionId===BUILTIN_ID?null:await this.get(workspaceId,connectionId);}
    catch(error) {this.refreshing.delete(key);throw error;}
    const started=Date.now(),startedAt=new Date(started).toISOString();
    const record={id:id('refresh'),connectionId,connectionName:saved?.name??'本地 PostgreSQL',provider:saved?.provider??'postgresql',status:'failed',startedAt,completedAt:null,durationMs:0,tableCount:null,schemaCount:null};
    try {
      let catalog;
      try {
        if(saved) {
          const credentials=mergeCredentials(undefined,await this.secrets.decrypt(saved.encrypted_credentials,key),saved.config.authType,saved.config.authType);
          catalog=await this.connector.run(saved.config,credentials,'refresh',{...options,provider:saved.provider});
        } else catalog=await this.localCatalog(workspaceId);
      } catch(error) {record.error=publicError(error);}
      const client=await this.pool.connect();
      try {
        await client.query('begin');
        if(saved) {
          const row=(await client.query('select revision from catalog.data_connections where workspace_id=$1 and id=$2 for update',[workspaceId,connectionId])).rows[0];
          if(!row || row.revision!==saved.revision) {catalog=null;record.error=publicError(new ConnectionError('CONNECTION_CHANGED','连接配置已修改，请重新刷新。',409));}
        }
        record.completedAt=new Date().toISOString();record.durationMs=Date.now()-started;
        if(catalog) {
          record.status='succeeded';record.tableCount=catalog.tableCount;record.schemaCount=catalog.schemas.length;
          const metadata={...catalog,connectionId,refreshedAt:record.completedAt};
          await client.query(`insert into catalog.connection_schemas(workspace_id,connection_id,metadata) values($1,$2,$3)
            on conflict(workspace_id,connection_id) do update set metadata=excluded.metadata`,[workspaceId,connectionId,JSON.stringify(metadata)]);
          if(saved)await client.query(`update catalog.data_connections set last_refresh_at=$3,table_count=$4 where workspace_id=$1 and id=$2`,[workspaceId,connectionId,record.completedAt,record.tableCount]);
        }
        await client.query('insert into catalog.connection_refreshes(id,workspace_id,connection_id,started_at,record) values($1,$2,$3,$4,$5)',[record.id,workspaceId,connectionId,startedAt,JSON.stringify(record)]);
        await client.query('commit');return record;
      } catch(error) {await client.query('rollback');throw error;} finally {client.release();}
    } finally {this.refreshing.delete(key);}
  }
  async schema(workspaceId,connectionId) {
    requireWorkspace(workspaceId);validId(connectionId);
    const connection=connectionId===BUILTIN_ID?await this.builtin(workspaceId):publicConnection(await this.get(workspaceId,connectionId));
    const {rows}=await this.pool.query('select metadata from catalog.connection_schemas where workspace_id=$1 and connection_id=$2',[workspaceId,connectionId]);
    if(!rows[0]?.metadata&&connectionId===BUILTIN_ID){
      // First-use local metadata already exists in the authorized dataset
      // registry. Read it without a database scan or a cache/history write.
      return {...await this.localCatalog(workspaceId),connectionId,refreshedAt:null,observedAt:new Date().toISOString(),catalogMode:'registered-datasets'};
    }
    return rows[0]?.metadata??emptyCatalog(connectionId,connection.config.database);
  }
  async history(workspaceId) {
    requireWorkspace(workspaceId);
    const {rows}=await this.pool.query('select record from catalog.connection_refreshes where workspace_id=$1 order by started_at desc,id desc limit 100',[workspaceId]);
    return rows.map(row=>row.record);
  }
}
