import {createHash,createHmac} from 'node:crypto';
import {requireWorkspace} from '../contracts/index.mjs';
import {readProjectFile} from '../service/file-content.mjs';
import {ConnectionError,check} from './errors.mjs';
import {parseImportFile,importOptions,FILE_IMPORT_LIMITS,FILE_IMPORT_FORMATS} from './file-import-parser.mjs';
import {writeImportedTable,createImportedDatabase,importIdentifier,databaseIdentifier} from './postgres-file-import.mjs';

const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
const digest=value=>createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const scope=(workspaceId,connectionId)=>JSON.stringify([workspaceId,connectionId]);
function inputBase(input,allowed){
  check(input&&typeof input==='object'&&!Array.isArray(input)&&Object.keys(input).every(k=>allowed.includes(k)),'文件导入参数无效；不接受 SQL、路径、行数据或覆盖选项。','INVALID_FILE_IMPORT');
  check(typeof input.connectionId==='string'&&/^con_[a-f0-9]{32}$/.test(input.connectionId),'只能选择当前工作区已注册的 PostgreSQL 连接。','FILE_IMPORT_FORBIDDEN',403);
  check(Number.isInteger(input.expectedConnectionRevision)&&input.expectedConnectionRevision>=1,'必须固定连接版本。','INVALID_FILE_IMPORT');
  check(typeof input.operationId==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(input.operationId),'operationId 无效。','INVALID_FILE_IMPORT');
}
function permitted(row,input,kind){
  check(row.provider==='postgresql','文件导入和新建数据库仅支持已注册 PostgreSQL 连接。','FILE_IMPORT_FORBIDDEN',403);
  check(row.revision===input.expectedConnectionRevision,'连接配置或权限已变化，请重新读取连接。','CONNECTION_VERSION_CONFLICT',409);
  const c=row.config;
  if(kind==='database')check(c.databaseCreationEnabled===true,'此连接未明确授权新建数据库。','DATABASE_CREATION_FORBIDDEN',403);
  else check(c.fileImportEnabled===true&&Array.isArray(c.allowedImportSchemas)&&c.allowedImportSchemas.includes(input.schema)&&(c.allowedSchemas??[c.schema]).includes(input.schema),'此连接未明确授权向该 Schema 导入文件。','FILE_IMPORT_FORBIDDEN',403);
}
const safeFileError=error=>new ConnectionError(['FILE_NOT_FOUND','FILE_INTEGRITY_FAILED'].includes(error?.code)?error.code:'FILE_UNAVAILABLE','项目文件不存在、归属不符或完整性校验失败。',409);
export class FileImports {
  constructor(connections,{storage,parser=parseImportFile,tableWriter=writeImportedTable,databaseWriter=createImportedDatabase}={}){this.connections=connections;this.pool=connections.pool;this.storage=storage;this.parser=parser;this.tableWriter=tableWriter;this.databaseWriter=databaseWriter;}
  async migrate(){await this.pool.query(`CREATE TABLE IF NOT EXISTS catalog.file_import_operations (
    workspace_id text NOT NULL,operation_id text NOT NULL,kind text NOT NULL,request_hash text NOT NULL,
    status text NOT NULL,receipt jsonb,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(workspace_id,operation_id))`);}
  async targets(workspaceId){
    requireWorkspace(workspaceId);
    return {targets:(await this.connections.list(workspaceId)).filter(c=>!c.builtin&&c.provider==='postgresql'&&(c.config.fileImportEnabled===true||c.config.databaseCreationEnabled===true)).map(c=>({connectionId:c.id,name:c.name,provider:c.provider,revision:c.revision,database:c.config.database,defaultSchema:c.config.schema,allowedImportSchemas:c.config.fileImportEnabled===true?c.config.allowedImportSchemas??[]:[],fileImportEnabled:c.config.fileImportEnabled===true,canCreateDatabase:c.config.databaseCreationEnabled===true,formats:FILE_IMPORT_FORMATS,limits:FILE_IMPORT_LIMITS,createTableOnly:true}))};
  }
  async operation(workspaceId,kind,input,work){
    const requestHash=digest({workspaceId,kind,...input}),client=await this.pool.connect();let locked=false,inTransaction=false,remoteResult;
    try{
      locked=(await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked',[`dsh-import-operation:${workspaceId}:${input.operationId}`])).rows[0]?.locked;
      check(locked,'该导入操作正在执行，请稍后沿用 operationId 重试。','IMPORT_BUSY',409);
      const prior=(await client.query('SELECT * FROM catalog.file_import_operations WHERE workspace_id=$1 AND operation_id=$2',[workspaceId,input.operationId])).rows[0];
      check(!prior||prior.request_hash===requestHash,'operationId 已绑定其他目标、文件版本或解析选项。','OPERATION_CONFLICT',409);
      if(!prior)await client.query("INSERT INTO catalog.file_import_operations(workspace_id,operation_id,kind,request_hash,status) VALUES($1,$2,$3,$4,'prepared')",[workspaceId,input.operationId,kind,requestHash]);
      await client.query('BEGIN');inTransaction=true;
      // Connection permission/revision edits take FOR UPDATE. Holding SHARE
      // pins the exact authorized definition only for this connection's write.
      await client.query('SELECT id FROM catalog.data_connections WHERE workspace_id=$1 AND id=$2 FOR SHARE',[workspaceId,input.connectionId]);
      const row=await this.connections.get(workspaceId,input.connectionId,client);permitted(row,input,kind);
      const credentials=await this.connections.secrets.decrypt(row.encrypted_credentials,scope(workspaceId,row.id));
      const identity={v:1,kind,workspaceId,connectionId:row.id,connectionRevision:row.revision,database:row.config.database,requestHash};
      const signature=createHmac('sha256',await this.connections.secrets.internalToken()).update('dsh-file-import-v1:'+JSON.stringify(identity)).digest('hex');
      const marker=`DSH_FILE_IMPORT_V1 ${JSON.stringify({...identity,signature})}`;
      remoteResult=await work({row,credentials,marker,requestHash,prior,client});
      await client.query('UPDATE catalog.file_import_operations SET status=$3,receipt=$4,updated_at=now() WHERE workspace_id=$1 AND operation_id=$2',[workspaceId,input.operationId,remoteResult.status,JSON.stringify(remoteResult)]);
      await client.query('COMMIT');inTransaction=false;return remoteResult;
    }catch(error){
      if(inTransaction)await client.query('ROLLBACK').catch(()=>{});
      if(remoteResult?.committed===true||remoteResult?.created===true){
        const warning={code:'IMPORT_RECEIPT_PERSIST_FAILED',message:'远端已确认创建，本地回执未保存；沿用同一 operationId 可复核，不要改名操作。'};
        // Registration lives in this local transaction. A lost local COMMIT
        // acknowledgement cannot establish whether the new connection exists.
        if(kind==='database')return {status:'registration_pending',created:true,committed:null,registered:false,operationId:input.operationId,sourceConnectionId:input.connectionId,database:input.databaseName,requestHash,localReceiptWarning:warning,nextAction:'retry_same_operation'};
        return {...remoteResult,localReceiptWarning:warning};
      }
      if(error instanceof ConnectionError)throw error;
      throw new ConnectionError('FILE_IMPORT_FAILED','导入服务未完成操作，请保留原 operationId 核对后重试。',502);
    }finally{
      if(locked)await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',[`dsh-import-operation:${workspaceId}:${input.operationId}`]).catch(()=>{});
      client.release();
    }
  }
  async importFile(workspaceId,value){
    requireWorkspace(workspaceId);inputBase(value,['fileId','fileVersion','sha256','connectionId','expectedConnectionRevision','schema','tableName','options','operationId']);
    check(typeof value.fileId==='string'&&/^file_[a-f0-9]{32}$/.test(value.fileId)&&Number.isInteger(value.fileVersion)&&value.fileVersion>=1&&typeof value.sha256==='string'&&/^[a-f0-9]{64}$/i.test(value.sha256),'需要真实项目文件的 fileId、版本和 SHA256。','INVALID_FILE_IMPORT');
    const input={...value,sha256:value.sha256.toLowerCase(),schema:importIdentifier(value.schema,'Schema'),tableName:importIdentifier(value.tableName,'数据表名称'),options:importOptions(value.options)};
    check(!/^pg_/i.test(input.schema)&&!['catalog','information_schema'].includes(input.schema.toLowerCase()),'不能导入系统 Schema。','FILE_IMPORT_FORBIDDEN',403);
    check(!/^pg_/i.test(input.tableName),'不能使用系统保留的数据表名称。','INVALID_IMPORT_IDENTIFIER');
    permitted(await this.connections.get(workspaceId,input.connectionId),input,'table');
    let source;try{source=await readProjectFile(this.connections.data,this.storage,workspaceId,input.fileId);}catch(error){throw safeFileError(error);}
    check(source.file.workspaceId===workspaceId&&source.file.id===input.fileId&&source.file.version===input.fileVersion&&source.file.sha256===input.sha256,'文件版本或 SHA256 已变化，请重新读取原文件。','FILE_IMPORT_SOURCE_CHANGED',409);
    const parsed=await this.parser({filename:source.file.filename,bytes:source.bytes,options:input.options});
    check(parsed.rows?.length===parsed.rowCount&&parsed.rowCount>0&&parsed.rowCount<=FILE_IMPORT_LIMITS.rows&&parsed.columns?.length>0&&parsed.columns.length<=FILE_IMPORT_LIMITS.columns&&parsed.rowCount*parsed.columns.length<=FILE_IMPORT_LIMITS.cells,'解析结果不完整或超过导入上限。','INVALID_FILE_IMPORT');
    const result=await this.operation(workspaceId,'table',input,async({row,credentials,marker,requestHash,prior})=>{
      const written=await this.tableWriter({config:row.config,credentials,schema:input.schema,tableName:input.tableName,parsed,marker,recoveryOnly:!!prior&&prior.status!=='prepared'});
      return {status:written.committed===true?'succeeded':'unknown',committed:written.committed,operationId:input.operationId,connectionId:row.id,connectionRevision:row.revision,database:row.config.database,schema:input.schema,tableName:input.tableName,rowCount:written.committed===true?parsed.rowCount:null,columnCount:parsed.columns.length,columns:parsed.columns,source:{fileId:input.fileId,fileVersion:input.fileVersion,sha256:input.sha256,filename:source.file.filename,sheet:parsed.sheet,headerRow:parsed.headerRow},requestHash,idempotent:written.idempotent,verified:written.verified,verification:written.verification??null,warnings:parsed.warnings??[],...(written.error?{error:written.error,nextAction:'retry_same_operation'}:{})};
    });
    if(result.committed===true){try{const refresh=await this.connections.refresh(workspaceId,input.connectionId);if(refresh.status!=='succeeded')throw new Error();}catch{result.catalogRefreshWarning={code:'IMPORT_CATALOG_REFRESH_FAILED',message:'数据表已提交，目录刷新尚未完成；请刷新连接目录，不要重新导入。'};}}
    return result;
  }
  async createDatabase(workspaceId,input){
    requireWorkspace(workspaceId);inputBase(input,['connectionId','expectedConnectionRevision','databaseName','operationId']);databaseIdentifier(input.databaseName);
    permitted(await this.connections.get(workspaceId,input.connectionId),input,'database');
    return this.operation(workspaceId,'database',input,async({row,credentials,marker,requestHash,prior,client})=>{
      const created=await this.databaseWriter({config:row.config,credentials,databaseName:input.databaseName,marker,recoveryOnly:!!prior&&prior.status!=='prepared'});
      if(created.verified!==true)return {status:'unknown',created:created.created,committed:null,registered:false,operationId:input.operationId,sourceConnectionId:row.id,database:input.databaseName,requestHash,error:created.error,nextAction:'retry_same_operation'};
      try{
      await client.query('SAVEPOINT import_database_registration');
      const id=`con_${digest({workspaceId,requestHash}).slice(0,32)}`;
      const config={...row.config,database:input.databaseName,schema:'public',allowedSchemas:['public'],allowedImportSchemas:['public'],fileImportEnabled:true,databaseCreationEnabled:false};
      const encrypted=await this.connections.secrets.encrypt(credentials,scope(workspaceId,id));
      // Stable registration is in the same local transaction as the receipt.
      // No connection row from another operation is updated or adopted.
      const existing=(await client.query('SELECT id,workspace_id,config,revision FROM catalog.data_connections WHERE id=$1',[id])).rows[0];
      check(!existing||existing.workspace_id===workspaceId&&digest(existing.config)===digest(config),'新库注册引用与原操作不一致，未覆盖连接。','OPERATION_CONFLICT',409);
      if(!existing)await client.query('INSERT INTO catalog.data_connections(id,workspace_id,provider,name,description,config,encrypted_credentials) VALUES($1,$2,\'postgresql\',$3,$4,$5,$6)',[id,workspaceId,`文件导入 · ${input.databaseName}`,'通过受控文件导入新建的数据库',JSON.stringify(config),JSON.stringify(encrypted)]);
      return {status:'succeeded',created:true,committed:true,registered:true,idempotent:created.idempotent,verified:true,operationId:input.operationId,connectionId:id,revision:existing?.revision??1,database:input.databaseName,defaultSchema:'public',allowedImportSchemas:['public'],fileImportEnabled:true,canCreateDatabase:false,requestHash};
      }catch{
        await client.query('ROLLBACK TO SAVEPOINT import_database_registration').catch(()=>{});
        return {status:'registration_pending',created:true,committed:null,registered:false,operationId:input.operationId,sourceConnectionId:row.id,database:input.databaseName,requestHash,error:{code:'DATABASE_REGISTRATION_PENDING',message:'数据库已创建并写入来源标记，但连接登记尚未完成；沿用原 operationId 重试，勿改名新建。'},nextAction:'retry_same_operation'};
      }
    });
  }
}
