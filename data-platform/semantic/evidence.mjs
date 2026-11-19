import {check} from './definition.mjs';

/** Result truncation describes the query engine; preview truncation describes this response. */
export function evidencePreview(entry){
  const returnedRowCount=entry.rows?.length??0;
  const knownCount=Number.isSafeInteger(entry.rowCount)&&entry.rowCount>=0;
  const cacheAvailable=!!entry.queryJobId&&entry.status!=='failed';
  return {...entry,preview:{returnedRowCount,queryResultRowCount:entry.rowCount??null,
    truncated:knownCount?returnedRowCount<entry.rowCount||entry.truncated!==false:true,
    queryResultTruncated:entry.truncated??null,cacheAvailable,
    fullQueryResultAvailable:entry.truncated===false&&knownCount&&(cacheAvailable||returnedRowCount===entry.rowCount)}};
}

/** Read only a receipt already cited by this scoped run. This never submits SQL. */
export async function readEvidencePage({run,input,connections,projects}){
  check(Object.keys(input).every(key=>['action','workspaceId','semanticProjectId','runId','evidenceId','offset','limit'].includes(key)),
    '证据分页只接受任务及其证据 ID，不能指定查询任务、连接或 SQL。','SEMANTIC_EVIDENCE_SCOPE',403);
  check(run.workspaceId===input.workspaceId&&run.semanticProjectId===input.semanticProjectId&&run.id===input.runId,
    '证据不属于当前语义项目和任务。','SEMANTIC_EVIDENCE_SCOPE',403);
  check(typeof input.evidenceId==='string'&&input.evidenceId.length>0&&input.evidenceId.length<=160,
    '请选择当前任务中返回的 evidenceId。','SEMANTIC_EVIDENCE_NOT_FOUND',404);
  const offset=input.offset===undefined?0:input.offset,limit=input.limit===undefined?100:input.limit;
  check(Number.isSafeInteger(offset)&&offset>=0&&Number.isInteger(limit)&&limit>=1&&limit<=1000,
    'offset 须为非负整数，limit 须为 1–1000。','SEMANTIC_EVIDENCE_PAGE_RANGE');
  const entry=run.evidence?.find(e=>e.id===input.evidenceId)??run.analysisEvidence?.find(e=>e.id===input.evidenceId);
  check(entry,'当前任务没有此证据，不能读取其他任务的查询结果。','SEMANTIC_EVIDENCE_NOT_FOUND',404);
  check(entry.status!=='failed','此查询没有成功结果，请先查看失败原因。','SEMANTIC_EVIDENCE_NOT_READY',409);
  let result={columns:entry.columns??[],rows:entry.rows??[],rowCount:entry.rowCount,truncated:entry.truncated,executedAt:entry.executedAt},storage='saved-preview';
  if(entry.queryJobId){
    check(run.connectionId&&run.source?.provider!=='dataset','此任务没有可读取的连接查询证据。','SEMANTIC_EVIDENCE_SCOPE',403);
    await projects.assertConnection(run.workspaceId,run.semanticProjectId,run.connectionId);
    const connection=(await connections.list(run.workspaceId)).find(c=>c.id===run.connectionId);
    check(connection&&(connection.revision??null)===run.source.connectionRevision,
      '当前项目连接已变化，不能读取旧数据库的查询缓存。','SEMANTIC_EVIDENCE_SCOPE',403);
    const catalog=await connections.schema(run.workspaceId,run.connectionId);
    check(typeof run.source.database==='string'&&catalog.database===run.source.database,
      '当前连接数据库与任务来源不一致。','SEMANTIC_EVIDENCE_SCOPE',403);
    const job=await connections.queryJob(run.workspaceId,entry.queryJobId);
    check(job.id===entry.queryJobId&&job.connectionId===run.connectionId&&job.connectionRevision===run.source.connectionRevision&&job.kind==='query'&&
      typeof job.input?.sql==='string'&&job.input.sql.trim()===entry.sql?.trim(),
      '查询回执与本任务的数据库、连接版本或证据 SQL 不一致。','SEMANTIC_EVIDENCE_SCOPE',403);
    check(job.status==='succeeded'&&job.result,'查询缓存尚无成功结果。','SEMANTIC_EVIDENCE_NOT_READY',409);
    result=job.result;storage='query-cache';
  }
  check(Array.isArray(result.columns)&&Array.isArray(result.rows),'已保存证据格式不完整。','SEMANTIC_EVIDENCE_UNAVAILABLE',409);
  const availableRowCount=result.rows.length;
  check(storage!=='query-cache'||result.rowCount===availableRowCount&&typeof result.truncated==='boolean',
    '查询缓存缺少一致的行数及完整性回执。','SEMANTIC_EVIDENCE_UNAVAILABLE',409);
  check(offset<=availableRowCount,'offset 超出当前缓存范围，请使用返回的 nextOffset。','SEMANTIC_EVIDENCE_PAGE_RANGE');
  const rows=result.rows.slice(offset,offset+limit),hasMore=offset+rows.length<availableRowCount;
  const queryComplete=result.truncated===false&&(storage==='query-cache'||result.rowCount===availableRowCount);
  return {runId:run.id,evidenceId:entry.id,queryJobId:entry.queryJobId??null,sql:entry.sql,scope:'query-result',source:{workspaceId:run.workspaceId,semanticProjectId:run.semanticProjectId,
    connectionId:run.connectionId??null,database:run.source?.database??null,connectionRevision:run.source?.connectionRevision??null,
    ...(run.source?.datasetId?{datasetId:run.source.datasetId,datasetVersion:run.source.datasetVersion}:{})},
    columns:result.columns,rows,offset,limit,returnedRowCount:rows.length,availableRowCount,queryResultRowCount:result.rowCount??null,
    hasMore,nextOffset:hasMore?offset+rows.length:null,storage,queryResultTruncated:result.truncated??null,
    fullQueryResultAvailable:queryComplete,complete:queryComplete&&offset===0&&!hasMore,executedAt:result.executedAt??entry.executedAt,
    note:storage==='query-cache'?'读取已完成查询的固定缓存，不重跑 SQL；SQL 的筛选及 LIMIT 仍决定范围，不代表源表全部明细。':
      '此固定数据集证据没有查询任务缓存，只保留已保存的预览行；分页不会重跑 SQL。需要新证据时明确执行适当聚合，不能把预览当全量。'};
}
