import { randomUUID, createHash } from 'node:crypto';
import { requireWorkspace } from '../contracts/index.mjs';
import { check, ConnectionError, publicError } from './errors.mjs';

const active=['queued','running','cancelling'];
const queryId=()=>`cq_${randomUUID().replaceAll('-','')}`;
const validQueryId=value=>check(typeof value==='string'&&/^cq_[a-f0-9]{32}$/.test(value),'查询任务 ID 无效。','INVALID_QUERY');
const number=(value,fallback,min,max)=>{const result=value??fallback;check(Number.isInteger(result)&&result>=min&&result<=max,`查询范围必须为 ${min} 至 ${max} 之间的整数。`,'INVALID_QUERY');return result;};
const identifier=value=>typeof value==='string'&&value.length>0&&value.length<=255&&!value.includes('\0');
// Match the Python Snowflake adapter: bare identifiers fold to uppercase;
// double-quoted identifiers retain exact case and escaped quotes.
export const snowflakeIdentifier=value=>/^"(?:[^"]|"")+"$/.test(value)?value.slice(1,-1).replaceAll('""','"'):/^[A-Za-z_][A-Za-z0-9_$]*$/.test(value)?value.toUpperCase():value;
export function validateQueryInput(input) {
  check(input&&['preview','query'].includes(input.kind),'请选择数据预览或 SQL 查询。','INVALID_QUERY');
  const result={kind:input.kind,limit:number(input.limit,100,1,10000),offset:number(input.offset,0,0,1000000)};
  if(input.kind==='query') {
    check(typeof input.sql==='string'&&input.sql.trim().length>0&&input.sql.length<=50000,'SQL 不能为空或超过 50,000 个字符。','INVALID_QUERY');
    result.sql=input.sql.trim();
  } else {
    const table=input.table;
    check(table&&identifier(table.name)&&identifier(table.schema),'请选择有效的数据表。','INVALID_QUERY');
    check(!table.database||identifier(table.database),'数据库名称无效。','INVALID_QUERY');
    check(!table.datasetId||/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(table.datasetId),'数据集 ID 无效。','INVALID_QUERY');
    result.table={schema:table.schema,name:table.name,...(table.database?{database:table.database}:{}),...(table.datasetId?{datasetId:table.datasetId}:{})};
  }
  return result;
}
export function validateQueryResult(result,input) {
  check(result&&Array.isArray(result.columns)&&Array.isArray(result.rows)&&result.columns.length>0&&result.columns.length<=2000,'查询结果格式无效。','INVALID_QUERY_RESULT',502);
  check(result.rows.length<=input.limit&&result.rows.length<=10000,'查询结果超过行数限制。','RESULT_TOO_LARGE',413);
  check(typeof result.truncated==='boolean','查询结果缺少完整性标记。','INVALID_QUERY_RESULT',502);
  const names=new Set();
  for(const column of result.columns){check(typeof column.name==='string'&&column.name.trim()&&column.name.length<=1024&&!column.name.includes('\0')&&!names.has(column.name)&&['text','number','boolean','date'].includes(column.type),'查询字段名称重复或类型无效。','INVALID_QUERY_RESULT',502);names.add(column.name);}
  for(const row of result.rows)check(row&&typeof row==='object'&&!Array.isArray(row)&&Object.keys(row).every(name=>names.has(name)),'查询行格式无效。','INVALID_QUERY_RESULT',502);
  const safe={columns:result.columns.map(({name,type,sourceType})=>({name,type,sourceType:String(sourceType??type).slice(0,255)})),rows:result.rows,rowCount:result.rows.length,limit:input.limit,offset:input.offset,truncated:result.truncated===true,executedAt:result.executedAt??new Date().toISOString(),...(typeof result.queryId==='string'?{queryId:result.queryId.slice(0,255)}:{})};
  check(Buffer.byteLength(JSON.stringify(safe),'utf8')<=8*1024*1024,'查询结果超过 8 MB，请减少行数或字段后重试。','RESULT_TOO_LARGE',413);
  return safe;
}
const publicJob=(row,includeResult=false)=>({id:row.id,connectionId:row.connection_id,connectionName:row.connection_name,connectionRevision:row.connection_revision,kind:row.kind,status:row.status,input:row.input,createdAt:row.created_at,startedAt:row.started_at,completedAt:row.completed_at,durationMs:row.completed_at&&row.started_at?new Date(row.completed_at)-new Date(row.started_at):null,rowCount:row.row_count??null,truncated:row.truncated??null,error:row.error??null,materialized:row.materialized??null,...(includeResult?{result:row.result??null}:{})});

export class ConnectionQueries {
  async migrateQueries() {
    this.runningQueries=new Map();
    await this.pool.query(`create table if not exists catalog.connection_queries (
      id text primary key,workspace_id text not null,connection_id text not null,connection_name text not null,connection_revision integer,
      kind text not null,input jsonb not null,status text not null default 'queued',created_at timestamptz not null default now(),
      started_at timestamptz,completed_at timestamptz,result jsonb,error jsonb,row_count integer,truncated boolean,materialized jsonb
    );create index if not exists connection_queries_workspace on catalog.connection_queries(workspace_id,created_at desc);`);
  }
  async recoverQueries(workspaceId) {
    if(workspaceId!==undefined)requireWorkspace(workspaceId);
    const {rows}=await this.pool.query(`update catalog.connection_queries set status='interrupted',completed_at=now(),
      error=$1 where status=any($2::text[]) and ($3::text is null or workspace_id=$3) returning id`,[JSON.stringify({code:'SERVICE_RESTARTED',message:'服务重启中断了查询，请重新执行。'}),active,workspaceId??null]);
    await Promise.allSettled(rows.map(row=>this.connector.cancel?.(row.id)));
    return rows.length;
  }
  async queryRow(workspaceId,id,db=this.pool) {
    requireWorkspace(workspaceId);validQueryId(id);
    const {rows}=await db.query('select * from catalog.connection_queries where workspace_id=$1 and id=$2',[workspaceId,id]);
    check(rows[0],'查询任务不存在或不属于当前工作区。','QUERY_NOT_FOUND',404);return rows[0];
  }
  async queryJobs(workspaceId) {
    requireWorkspace(workspaceId);
    const {rows}=await this.pool.query(`select id,connection_id,connection_name,connection_revision,kind,input,status,created_at,started_at,completed_at,row_count,truncated,error,materialized from catalog.connection_queries where workspace_id=$1 order by created_at desc,id desc limit 50`,[workspaceId]);
    return rows.map(row=>publicJob(row));
  }
  async queryJob(workspaceId,id) {return publicJob(await this.queryRow(workspaceId,id),true);}
  async localQueryTables(workspaceId) {
    const own=await this.data.datasets(workspaceId),shared=workspaceId==='default'?[]:await this.data.datasets('default');
    return [...new Map([...own,...shared].filter(row=>row.physicalSchema==='public'&&identifier(row.physicalTable)&&row.source?.kind!=='model-result'&&!row.source?.documentId).map(row=>[row.id,row])).values()];
  }
  async executionDefinition(workspaceId,connectionId,input) {
    if(connectionId==='builtin-postgres') {
      const tables=await this.localQueryTables(workspaceId);
      const payload={...input,allowedTables:[...new Map(tables.map(row=>[row.physicalTable,{schema:'public',name:row.physicalTable}])).values()]};delete payload.kind;let previewColumns;
      if(input.kind==='preview') {
        const found=tables.find(row=>input.table.datasetId?row.id===input.table.datasetId:row.physicalSchema===input.table.schema&&row.physicalTable===input.table.name);
        check(found,'数据表不存在或不属于当前工作区。','TABLE_NOT_ALLOWED',403);
        payload.table={schema:'public',name:found.physicalTable};
        previewColumns=found.columns?.map(column=>({name:column.name,physicalName:column.physicalName??column.name}));
      }
      return {provider:'builtin-postgres',config:{},credentials:{},payload,previewColumns,revision:null,name:'本地 PostgreSQL'};
    }
    const resolved=await this.resolve({workspaceId,id:connectionId});
    const payload={...input};delete payload.kind;
    if(input.kind==='preview' && resolved.definition.provider==='snowflake'){
      const configured=resolved.definition.config.database,database=snowflakeIdentifier(configured);
      check(!input.table.database||input.table.database===database||input.table.database===configured,'仅可预览当前连接配置的数据库。','TABLE_NOT_ALLOWED',403);
      payload.table={database,schema:input.table.schema,name:input.table.name};
    }
    return {provider:resolved.definition.provider,config:resolved.definition.config,credentials:resolved.credentials,payload,revision:resolved.existing.revision,name:resolved.definition.name};
  }
  async startQuery(workspaceId,connectionId,value) {
    requireWorkspace(workspaceId);const input=validateQueryInput(value);
    const definition=await this.executionDefinition(workspaceId,connectionId,input);
    if(input.kind==='preview')input.table={...definition.payload.table,...(definition.provider==='builtin-postgres'&&input.table.datasetId?{datasetId:input.table.datasetId}:{})};
    const id=queryId(),client=await this.pool.connect();let row;
    try {
      await client.query('begin');await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))',['dsh-connection-query-capacity']);
      const counts=(await client.query(`select count(*)::int total,count(*) filter(where workspace_id=$1)::int own from catalog.connection_queries where status=any($2::text[])`,[workspaceId,active])).rows[0];
      check(counts.total<16&&counts.own<4,'当前查询任务过多，请等待任务完成后重试。','QUERY_CAPACITY',429);
      row=(await client.query(`insert into catalog.connection_queries(id,workspace_id,connection_id,connection_name,connection_revision,kind,input) values($1,$2,$3,$4,$5,$6,$7) returning *`,[id,workspaceId,connectionId,definition.name,definition.revision,input.kind,JSON.stringify(input)])).rows[0];
      await client.query('commit');
    }catch(error){await client.query('rollback');throw error;}finally{client.release();}
    // Work outlives the HTTP request. Only an explicit cancellation stops the task.
    const work=this.executeQuery(row,definition);this.runningQueries??=new Map();this.runningQueries.set(id,work);
    work.catch(()=>{}).finally(()=>this.runningQueries.delete(id));
    return publicJob(row,true);
  }
  async executeQuery(row,definition) {
    const changed=await this.pool.query(`update catalog.connection_queries set status='running',started_at=now() where workspace_id=$1 and id=$2 and status='queued' returning id`,[row.workspace_id,row.id]);
    if(!changed.rows.length)return;
    let result,error;
    try {
      let raw=await this.connector.run(definition.config,definition.credentials,row.kind,{provider:definition.provider,operationId:row.id,payload:definition.payload});
      if(definition.previewColumns?.length&&Array.isArray(raw?.columns)&&Array.isArray(raw?.rows)) {
        const names=new Map(definition.previewColumns.map(column=>[column.physicalName,column.name]));
        raw={...raw,columns:raw.columns.filter(column=>names.has(column.name)).map(column=>({...column,name:names.get(column.name)})),rows:raw.rows.map(value=>Object.fromEntries(Object.entries(value).filter(([name])=>names.has(name)).map(([name,value])=>[names.get(name),value])))};
      }
      result=validateQueryResult(raw,row.input);
    }
    catch(cause){error=publicError(cause);}
    const client=await this.pool.connect();
    try {
      await client.query('begin');
      const current=(await client.query('select * from catalog.connection_queries where workspace_id=$1 and id=$2 for update',[row.workspace_id,row.id])).rows[0];
      if(!active.includes(current.status)){await client.query('commit');return;}
      if(definition.revision!==null) {
        const connection=(await client.query('select revision from catalog.data_connections where workspace_id=$1 and id=$2',[row.workspace_id,row.connection_id])).rows[0];
        if(connection?.revision!==definition.revision){result=null;error={code:'CONNECTION_CHANGED',message:'连接配置已修改，请重新执行查询。'};}
      }
      // Cancellation is terminal only after execution returned, or the worker confirmed it.
      // A lost service connection is a failure; it does not prove database cancellation.
      const cancelled=(current.status==='cancelling'&&Boolean(result))||['OPERATION_CANCELLED','QUERY_CANCELLED','CONNECTION_CANCELLED'].includes(error?.code);
      await client.query(`update catalog.connection_queries set status=$3,completed_at=now(),result=$4,error=$5,row_count=$6,truncated=$7 where workspace_id=$1 and id=$2 and status=any($8::text[])`,[row.workspace_id,row.id,cancelled?'cancelled':error?'failed':'succeeded',!cancelled&&result?JSON.stringify(result):null,cancelled?null:error?JSON.stringify(error):null,!cancelled&&result?result.rowCount:null,!cancelled&&result?result.truncated:null,active]);
      await client.query('commit');
    }catch(cause){await client.query('rollback');throw cause;}finally{client.release();}
  }
  async cancelQuery(workspaceId,id) {
    const row=await this.queryRow(workspaceId,id);
    if(!active.includes(row.status))return publicJob(row,true);
    await this.pool.query(`update catalog.connection_queries set status=case when status='queued' then 'cancelled' else 'cancelling' end,completed_at=case when status='queued' then now() else completed_at end where workspace_id=$1 and id=$2 and status=any($3::text[])`,[workspaceId,id,active]);
    const current=await this.queryRow(workspaceId,id);
    if(current.status==='cancelling') {
      try{await this.connector.cancel(id);}catch(cause){await this.pool.query(`update catalog.connection_queries set error=$3 where workspace_id=$1 and id=$2 and status='cancelling'`,[workspaceId,id,JSON.stringify(publicError(cause))]);}
    }
    return this.queryJob(workspaceId,id);
  }
  async materializeQuery(workspaceId,id,input={}) {
    const work=(this.materializing??Promise.resolve()).catch(()=>{}).then(()=>this.materializeQueryNow(workspaceId,id,input));
    this.materializing=work;return work;
  }
  async materializeQueryNow(workspaceId,id,input={}) {
    const row=await this.queryRow(workspaceId,id);
    check(row.status==='succeeded'&&row.result,'只有成功完成的查询可以保存为数据集。','QUERY_NOT_READY',409);
    check(typeof input.name==='string'&&input.name.trim().length>0&&input.name.trim().length<=200,'请填写 1 至 200 个字符的数据集名称。','INVALID_DATASET_NAME');
    check((!row.result.truncated&&!row.result.offset)||input.acceptTruncated===true,'结果仅包含当前范围内的部分数据。请明确确认保存这些行，或调整查询后重新执行。','TRUNCATED_RESULT',409);
    const client=await this.pool.connect();
    try {
      await client.query('begin');
      if(row.connection_id!=='builtin-postgres') {
        const connection=(await client.query('select revision from catalog.data_connections where workspace_id=$1 and id=$2 for share',[workspaceId,row.connection_id])).rows[0];
        check(connection?.revision===row.connection_revision,'连接配置已修改，请重新执行查询后保存。','CONNECTION_CHANGED',409);
      }
      const operationId=`connection-import-${createHash('sha256').update(JSON.stringify([workspaceId,id])).digest('hex')}`;
      const source={kind:'connection-import',connectionId:row.connection_id,connectionRevision:row.connection_revision,connectionName:row.connection_name,queryJobId:id,queryId:row.result.queryId??null,table:row.input.table??null,sql:row.input.sql??null,executedAt:row.result.executedAt,limit:row.result.limit,offset:row.result.offset,truncated:row.result.truncated,partial:row.result.truncated||row.result.offset>0};
      const saved=await this.data.ingestDataset({workspaceId,name:input.name.trim(),rows:row.result.rows,columns:row.result.columns,operationId,source});
      const dataset=await this.data.schema(saved.datasetId,saved.datasetVersion);
      const result={...saved,id:saved.datasetId,version:saved.datasetVersion,name:dataset.name};
      await client.query('update catalog.connection_queries set materialized=$3 where workspace_id=$1 and id=$2',[workspaceId,id,JSON.stringify(result)]);
      await client.query('commit');return result;
    }catch(error){await client.query('rollback');throw error;}finally{client.release();}
  }
}
