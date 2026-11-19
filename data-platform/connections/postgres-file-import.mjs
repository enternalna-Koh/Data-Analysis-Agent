import pg from 'pg';
import {postgresConfig} from './providers.mjs';
import {ConnectionError,check} from './errors.mjs';

const quote=value=>`"${value.replaceAll('"','""')}"`;
const literal=value=>`'${value.replaceAll("'","''")}'`;
export function importIdentifier(value,label='名称'){
  check(typeof value==='string'&&value.length>0&&value===value.trim()&&Buffer.byteLength(value,'utf8')<=63&&!/[\x00-\x1f\x7f]/.test(value),`${label}须为不超过 63 UTF-8 字节的有效名称。`,'INVALID_IMPORT_IDENTIFIER');return value;
}
export function databaseIdentifier(value){
  check(typeof value==='string'&&/^[a-z][a-z0-9_]{0,62}$/.test(value)&&!['postgres','template0','template1'].includes(value)&&!value.startsWith('pg_'),'新数据库名称须以小写字母开头，仅含小写字母、数字和下划线，且不是系统库名。','INVALID_IMPORT_IDENTIFIER');return value;
}
export function importClientConfig(config,credentials){
  const c=postgresConfig(config);
  check(typeof credentials?.password==='string'&&credentials.password.length>0,'数据库凭据不可用。','CREDENTIALS_UNAVAILABLE',503);
  return {host:c.host,port:c.port,user:c.username,password:credentials.password,database:c.database,
    ssl:c.sslMode==='disable'?false:{rejectUnauthorized:c.sslMode==='verify-full'},
    connectionTimeoutMillis:10000,query_timeout:70000,application_name:'DSH_FILE_IMPORT',
    options:'-c search_path=pg_catalog -c standard_conforming_strings=on -c statement_timeout=60000 -c lock_timeout=5000 -c idle_in_transaction_session_timeout=120000'};
}
export function importDatabaseError(error){
  if(error instanceof ConnectionError)return error;
  const known={'42501':['IMPORT_PERMISSION_DENIED','数据库账号没有所需的新建权限；未提升账号权限。',403],'42P07':['IMPORT_TABLE_EXISTS','目标表已存在；只允许新建表，未覆盖或追加。',409],'42P04':['DATABASE_EXISTS','数据库已存在；未覆盖或认领该数据库。',409],'3F000':['IMPORT_SCHEMA_NOT_FOUND','目标 Schema 不存在；不会自动创建 Schema。',404],'57014':['IMPORT_TIMEOUT','数据库操作超时；请核对原操作状态后重试。',504],'55P03':['IMPORT_BUSY','目标正在被其他操作使用，请稍后沿用原操作重试。',409]};
  const match=known[error?.code];return match?new ConnectionError(...match):new ConnectionError('FILE_IMPORT_FAILED','文件导入失败，请检查连接和目标权限。',502);
}
async function connected(config,credentials,clientFactory){
  const client=clientFactory(importClientConfig(config,credentials));client.on?.('error',()=>{});
  try{await client.connect();const actual=(await client.query('SELECT current_database() AS database')).rows[0]?.database;check(actual===config.database,'数据库身份与注册连接不一致。','CONNECTION_CHANGED',409);return client;}catch(error){await client.end().catch(()=>{});throw importDatabaseError(error);}
}
const defaultClient=config=>new pg.Client(config);
export async function writeImportedTable({config,credentials,schema,tableName,parsed,marker,recoveryOnly=false,clientFactory=defaultClient}){
  importIdentifier(schema,'Schema');importIdentifier(tableName,'数据表名称');
  check(config.fileImportEnabled===true&&config.allowedImportSchemas?.includes(schema)&&(config.allowedSchemas??[config.schema]).includes(schema),'此连接尚未授权向该 Schema 导入文件。','FILE_IMPORT_FORBIDDEN',403);
  const client=await connected(config,credentials,clientFactory),table=`${quote(schema)}.${quote(tableName)}`,started=Date.now();let commitAttempted=false;
  try{
    await client.query('BEGIN');
    const locked=(await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked',[`dsh-file-import:${schema}:${tableName}`])).rows[0]?.locked;
    check(locked,'该目标正在导入，请沿用原操作重试。','IMPORT_BUSY',409);
    const existing=(await client.query("SELECT c.relkind,pg_catalog.obj_description(c.oid,'pg_class') AS marker FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=$2",[schema,tableName])).rows[0];
    if(existing){
      check(existing.relkind==='r'&&existing.marker===marker,'目标表已存在；只允许新建表，未覆盖或追加。','IMPORT_TABLE_EXISTS',409);
      const columns=(await client.query('SELECT column_name,data_type FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 ORDER BY ordinal_position',[schema,tableName])).rows;
      check(columns.length===parsed.columns.length&&columns.every((c,i)=>c.column_name===parsed.columns[i].physicalName&&c.data_type===parsed.columns[i].storageType),'原操作的数据表结构已变化，未执行写入。','IMPORT_RESULT_CHANGED',409);
      const count=Number((await client.query(`SELECT count(*) AS count FROM ${table}`)).rows[0]?.count);
      check(count===parsed.rowCount,'原操作的数据表行数已变化，未执行写入。','IMPORT_RESULT_CHANGED',409);
      await client.query('ROLLBACK');return {committed:true,idempotent:true,verified:true,verification:'source-marker-schema-and-row-count'};
    }
    check(!recoveryOnly,'先前提交结果尚未确认且目标表不存在；禁止自动改名或重复创建，请核对原操作。','IMPORT_RECOVERY_REQUIRED',409);
    const rights=(await client.query("SELECT has_schema_privilege(current_user,$1,'USAGE') AND has_schema_privilege(current_user,$1,'CREATE') AS allowed",[schema])).rows[0]?.allowed;
    check(rights,'数据库账号没有目标 Schema 的 USAGE/CREATE 权限。','IMPORT_PERMISSION_DENIED',403);
    const definitions=parsed.columns.map(c=>{importIdentifier(c.physicalName,'字段名称');check(['numeric','boolean','text'].includes(c.storageType),'字段类型无效。','INVALID_FILE_IMPORT');return `${quote(c.physicalName)} ${c.storageType}`;});
    await client.query(`CREATE TABLE ${table} (${definitions.join(',')})`);
    const batchSize=Math.max(1,Math.min(1000,Math.floor(20000/parsed.columns.length)));
    for(let offset=0;offset<parsed.rows.length;offset+=batchSize){
      check(Date.now()-started<60000,'文件入库超过执行时限。','IMPORT_TIMEOUT',504);
      const batch=parsed.rows.slice(offset,offset+batchSize),params=[],values=batch.map(row=>`(${parsed.columns.map(c=>{params.push(row[c.name]??null);return `$${params.length}`;}).join(',')})`);
      await client.query(`INSERT INTO ${table} (${parsed.columns.map(c=>quote(c.physicalName)).join(',')}) VALUES ${values.join(',')}`,params);
    }
    await client.query(`COMMENT ON TABLE ${table} IS ${literal(marker)}`);
    for(const c of parsed.columns)if(c.name!==c.physicalName)await client.query(`COMMENT ON COLUMN ${table}.${quote(c.physicalName)} IS ${literal(c.name)}`);
    const count=Number((await client.query(`SELECT count(*) AS count FROM ${table}`)).rows[0]?.count);
    check(count===parsed.rowCount,'入库行数核验失败，已回滚。','IMPORT_VERIFICATION_FAILED',409);
    commitAttempted=true;await client.query('COMMIT');return {committed:true,idempotent:false,verified:true,verification:'transaction-and-row-count'};
  }catch(error){
    await client.query('ROLLBACK').catch(()=>{});
    if(commitAttempted)return {committed:null,idempotent:false,verified:false,status:'unknown',error:{code:'IMPORT_COMMIT_UNKNOWN',message:'提交结果尚未确认；请保留目标与 operationId 重试核对，勿改名重新导入。'}};
    throw importDatabaseError(error);
  }finally{await client.end().catch(()=>{});}
}

export async function createImportedDatabase({config,credentials,databaseName,marker,recoveryOnly=false,clientFactory=defaultClient}){
  databaseIdentifier(databaseName);check(config.databaseCreationEnabled===true,'此连接未授权新建数据库。','DATABASE_CREATION_FORBIDDEN',403);
  const client=await connected(config,credentials,clientFactory);let createAttempted=false,created=false;
  try{
    const locked=(await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked',[`dsh-create-database:${databaseName}`])).rows[0]?.locked;
    check(locked,'该数据库名称正在被创建，请沿用原操作重试。','IMPORT_BUSY',409);
    const existing=(await client.query("SELECT d.datname,pg_catalog.shobj_description(d.oid,'pg_database') AS marker FROM pg_catalog.pg_database d WHERE d.datname=$1",[databaseName])).rows[0];
    if(existing){check(existing.marker===marker,'数据库已存在且不具有本次操作的完整来源标记；未认领或修改。','DATABASE_EXISTS',409);return {created:true,idempotent:true,verified:true};}
    check(!recoveryOnly,'先前创建结果尚未确认，禁止自动再次创建或改名。','IMPORT_RECOVERY_REQUIRED',409);
    const permission=(await client.query('SELECT rolcreatedb OR rolsuper AS allowed FROM pg_catalog.pg_roles WHERE rolname=current_user')).rows[0]?.allowed;
    check(permission,'数据库账号没有 CREATEDB 权限；未尝试提升权限。','DATABASE_CREATION_PERMISSION_DENIED',403);
    createAttempted=true;await client.query(`CREATE DATABASE ${quote(databaseName)} TEMPLATE template0 ENCODING 'UTF8'`);created=true;
    await client.query(`COMMENT ON DATABASE ${quote(databaseName)} IS ${literal(marker)}`);
    return {created:true,idempotent:false,verified:true};
  }catch(error){
    if(createAttempted&&(created||!['42P04','42501','22023','55006','53300'].includes(error?.code)))return {status:'unknown',created:created?true:null,committed:null,verified:false,error:{code:'DATABASE_CREATE_UNKNOWN',message:'数据库创建或来源标记尚未确认；保留原名称与 operationId，不会自动认领同名库或删除数据库。'}};
    throw importDatabaseError(error);
  }finally{await client.end().catch(()=>{});}
}
