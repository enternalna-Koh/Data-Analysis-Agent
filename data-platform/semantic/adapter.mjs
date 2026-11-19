import { connectionSecrets } from '../connections/secrets.mjs';
import { check,digest } from './definition.mjs';
import { authorityHeader,publicationAuthorityHeader,analysisPublicationAuthorityHeader } from './authority.mjs';
import { validateModel } from '../models/definition.mjs';
import { readModelSource } from '../models/source-query.mjs';
import { quoteIdentifier as q } from '../service/columns.mjs';
import {snapshotPublicationDefinition} from './snapshot-publication.mjs';
import {validateDocumentation} from '../models/documentation.mjs';

/** Host-facing service adapter. Credentials stay within the existing connection service. */
export function semanticMethods(call,{secrets=connectionSecrets}={}){
  return {semanticWorkflow:async (input,options={})=>call(`/api/data/v1/workspaces/${encodeURIComponent(input.workspaceId)}/semantic-workflow`,{
    signal:options.signal,method:'POST',body:JSON.stringify(input),headers:{'x-dsh-connection-service':await secrets.internalToken()}
  }),semanticAgentWorkflow:async(input,options={})=>call(`/api/data/v1/workspaces/${encodeURIComponent(input.workspaceId)}/semantic-agent-workflow`,{
    signal:options.signal,method:'POST',body:JSON.stringify(input),headers:{'x-dsh-connection-service':await secrets.internalToken(),...await authorityHeader(input,options.actor,secrets)}
  }),semanticUserPublish:async(input,options={})=>call(`/api/data/v1/workspaces/${encodeURIComponent(input.workspaceId)}/semantic-user-publication`,{
    signal:options.signal,method:'POST',body:JSON.stringify(input),headers:{'x-dsh-connection-service':await secrets.internalToken(),...await publicationAuthorityHeader(input,options.ownerSessionId,secrets)}
  }),semanticAnalysisPublish:async(input,options={})=>call(`/api/data/v1/workspaces/${encodeURIComponent(input.workspaceId)}/semantic-analysis-publication`,{
    signal:options.signal,method:'POST',body:JSON.stringify(input),headers:{'x-dsh-connection-service':await secrets.internalToken(),...await analysisPublicationAuthorityHeader(input,{ownerSessionId:options.ownerSessionId,requestId:options.requestId,source:options.source},secrets)}
  })};
}

/** Domain port: replace this adapter to target another engine without changing workflow state. */
export class SemanticDataAdapter {
  constructor({connections,models,data}){this.connections=connections;this.models=models;this.data=data;}
  async modelTarget(workspaceId,semanticProjectId,modelId,expectedVersion){
    const model=await this.models.get(workspaceId,modelId);
    check(model.semanticProjectId===semanticProjectId,'模型不属于当前语义项目。','SEMANTIC_SCOPE_MISMATCH',403);
    check(expectedVersion===undefined||model.version===expectedVersion,'模型已更新，请重新读取当前版本。','MODEL_VERSION_CONFLICT',409);
    return model;
  }
  async normalizeModelEdit(run,input){
    await this.models.projects.assertDataset(run.workspaceId,run.semanticProjectId,input.definition?.datasetId,input.definition?.datasetVersion);
    const model=run.kind==='model_create'?null:await this.modelTarget(run.workspaceId,run.semanticProjectId,input.modelId,input.expectedVersion);
    if(model)check(Number.isInteger(input.expectedVersion)&&input.expectedVersion>0,'模型修改需要 expectedVersion。','MODEL_VERSION_CONFLICT',409);
    else check(input.definition?.datasetId===run.source.datasetId&&input.definition?.datasetVersion===run.source.datasetVersion,'新模型必须沿用分析任务的固定文件数据版本。','SEMANTIC_SOURCE_CHANGED',409);
    const value=input.definition;
    check(value&&typeof value==='object'&&Object.keys(value).every(k=>['name','description','businessDefinitions','datasetId','datasetVersion','sourceSql','dimensions','dimensionDescriptions','measures'].includes(k)),'暂存定义必须使用规范化的固定模型字段。');
    validateDocumentation(value);
    const {schema}=await readModelSource(this.data,{...value,workspaceId:run.workspaceId});
    const preview=await this.models.source({...value,workspaceId:run.workspaceId,limit:1});
    return {model,definition:validateModel({...value,workspaceId:run.workspaceId},{...schema,columns:preview.columns})};
  }
  async validateModelEdit(run){
    if(run.publishTarget.modelId)await this.modelTarget(run.workspaceId,run.semanticProjectId,run.publishTarget.modelId,run.publishTarget.expectedVersion);
    await this.models.projects.assertDataset(run.workspaceId,run.semanticProjectId,run.candidate.datasetId,run.candidate.datasetVersion);
    const input={...run.candidate,workspaceId:run.workspaceId};
    const {schema,sql:sourceSql}=await readModelSource(this.data,input),source=await this.models.source({...input,limit:5});
    validateModel(input,{...schema,columns:source.columns});
    const dimensions=input.dimensions.map(q),expressions=[...dimensions,...input.measures.map(m=>m.aggregate==='count'?'count(*)':`${m.aggregate}(${q(m.field)})`)];
    const columns=[...input.dimensions.map(name=>({name,type:source.columns.find(c=>c.name===name).type})),...input.measures.map(m=>({name:m.name,type:'number'}))];
    const sql=`select ${expressions.map((e,i)=>`${e} as ${q(columns[i].name)}`).join(',')} from (${sourceSql}) as source${dimensions.length?` group by ${dimensions.join(',')}`:''}`;
    const client=await this.data.pool.connect();let count,rows;
    try{await client.query('begin read only');await client.query("set local statement_timeout='5000ms'");await client.query('set local search_path=pg_catalog');count=await client.query(`select count(*) as total from (${sql}) grouped`);rows=await client.query(`${sql} limit 5`);await client.query('commit');}
    catch(error){await client.query('rollback');throw error;}finally{client.release();}
    const executedAt=new Date().toISOString(),rowCount=Number(count.rows[0].total);
    return {evidence:{id:'model_edit_sql',label:'固定版本模型定义、来源与聚合 SQL 验证',sql,queryJobId:null,status:'passed',columns,rows:rows.rows,rowCount,truncated:rowCount>rows.rows.length,executedAt},
      validation:{passed:true,candidateHash:run.candidateHash,checksPassed:3,checksTotal:3,validatedAt:executedAt,issues:[],sourceRowCount:source.rowCount,snapshotRowCount:rowCount,scope:'已有模型定义、固定来源与聚合 SQL 执行校验；不证明业务口径与旧模型等价，须由审核 Agent 结合分析报告审查。'}};
  }
  async publishModelEdit(run){
    const target=run.publishTarget;
    if(target.modelId)await this.modelTarget(run.workspaceId,run.semanticProjectId,target.modelId);
    const model=await this.models.save({...run.candidate,workspaceId:run.workspaceId,semanticProjectId:run.semanticProjectId,...(target.modelId?{id:target.modelId,expectedVersion:target.expectedVersion}:{}),operationId:`semantic-edit:${run.id}:${run.candidateHash}`},{legacyDocumentation:run.documentationVersion!==1});
    return {id:model.id,version:model.version,name:model.name,semanticProjectId:model.semanticProjectId,datasetId:model.datasetId,datasetVersion:model.datasetVersion};
  }
  async discover(workspaceId,connectionId){
    const list=await this.connections.list(workspaceId);
    const connection=list.find(c=>c.id===connectionId);check(connection,'连接不存在或不属于当前工作区。','CONNECTION_NOT_FOUND',404);
    const revision=connection.revision??(connection.builtin===true?null:undefined);
    check(connection.builtin===true&&revision===null||Number.isSafeInteger(revision)&&revision>0,'远端连接缺少有效版本，请重新读取连接配置。','SEMANTIC_CONNECTION_CHANGED',409);
    let catalog=await this.connections.schema(workspaceId,connectionId);
    check(catalog.schemas.length,'连接还没有结构快照，请先刷新数据源结构。','SEMANTIC_SCHEMA_REQUIRED',409);
    catalog=structuredClone({...catalog,provider:connection.provider});
    // Local catalog shows public names; only the adapter knows physical storage columns.
    if(connection.builtin)for(const schema of catalog.schemas)for(const table of schema.tables){
      const meta=await this.data.schema(table.datasetId);table.columns=meta.columns;table.physicalName=meta.physicalTable;
    }
    return {connection:{id:connection.id,name:connection.name,provider:connection.provider,revision},catalog};
  }
  async assertCurrent(run){
    await this.models.projects.assertConnection(run.workspaceId,run.semanticProjectId,run.connectionId);
    const {connection,catalog}=await this.discover(run.workspaceId,run.connectionId);
    check(connection.revision===run.source.connectionRevision,'连接版本已变化，请建立新的建模任务。','SEMANTIC_CONNECTION_CHANGED',409);
    check(catalog.refreshedAt===run.source.catalogCapturedAt,'数据源结构已刷新，请建立新的建模任务以重新验证。','SEMANTIC_SCHEMA_CHANGED',409);
  }
  async query(run,sql,{limit=10000,onStarted}={}){
    await this.assertCurrent(run);
    const job=await this.connections.startQuery(run.workspaceId,run.connectionId,{kind:'query',sql,limit,offset:0});
    await onStarted?.(job);
    const deadline=Date.now()+80000;
    while(Date.now()<deadline){
      const current=await this.connections.queryJob(run.workspaceId,job.id);
      if(current.status==='succeeded'){await this.assertCurrent(run);return current;}
      if(['failed','cancelled','interrupted'].includes(current.status))check(false,current.error?.message??'证据查询没有成功完成。',current.error?.code??'SEMANTIC_QUERY_FAILED',502);
      await new Promise(resolve=>setTimeout(resolve,150));
    }
    await this.connections.cancelQuery(run.workspaceId,job.id);
    check(false,'证据查询超时，可从数据源查询记录查看状态。','SEMANTIC_QUERY_TIMEOUT',504);
  }
  async publish(run,{modelId,expectedVersion}={}){
    await this.assertCurrent(run);
    const c=run.candidate,result=run.snapshot;
    check(result&&!result.truncated&&result.offset===0,'只有完整且未截断的验证结果可以发布。','SEMANTIC_INCOMPLETE_SNAPSHOT',409);
    check(c.questions.length===0,'还有未解决的业务口径问题，请先修订候选模型。','SEMANTIC_UNRESOLVED_QUESTIONS',409);
    const definition=snapshotPublicationDefinition(c,{runId:run.id,captureTime:run.captureTime,documentationVersion:run.documentationVersion});
    const consumption=run.validation?.snapshotConsumption;
    if(consumption)check(consumption.candidateHash===run.candidateHash&&consumption.publicationDefinitionHash===digest(definition),
      '已验证的快照使用定义与发布定义不一致，请重新验证。','SEMANTIC_VALIDATION_STALE',409);
    const reference=model=>({id:model.id,version:model.version,name:model.name,semanticProjectId:model.semanticProjectId,datasetId:model.datasetId,datasetVersion:model.datasetVersion});
    if(modelId){
      const current=await this.models.get(run.workspaceId,modelId);
      check(current.semanticProjectId===run.semanticProjectId,'不能修改其他语义项目的模型。','SEMANTIC_SCOPE_MISMATCH',403);
      check(Number.isInteger(expectedVersion)&&expectedVersion>0,'修改已有模型需要 expectedVersion。','MODEL_VERSION_CONFLICT',409);
      if(current.version!==expectedVersion){
        // A model commit may survive a lost workflow commit. Recover only this
        // exact immutable snapshot and exact intended model, never an unrelated edit.
        const captured=await this.data.schema(current.datasetId,current.datasetVersion);
        const currentDefinition=Object.fromEntries(Object.keys(definition).map(key=>[key,current[key]]));
        if(current.version===expectedVersion+1&&captured.source?.semanticRunId===run.id&&captured.source?.queryJobId===run.snapshotQueryJobId&&digest(currentDefinition)===digest(definition))return reference(current);
        check(false,'模型已变化，请读取最新版本后重试。','MODEL_VERSION_CONFLICT',409);
      }
    }
    const source={kind:'semantic-snapshot',semanticRunId:run.id,semanticProjectId:run.semanticProjectId,logicalCandidate:c,
      connectionId:run.connectionId,connectionRevision:run.source.connectionRevision,database:run.source.database,
      queryJobId:run.snapshotQueryJobId,sql:run.sql.groupedSql,executedAt:result.executedAt,capturedAt:run.captureTime,
      partial:false,truncated:false,grain:c.dimensions.map(d=>d.name),validation:run.validation,evidenceQueryIds:run.evidence.map(e=>e.queryJobId).filter(Boolean)};
    source.analysisReport=run.analysisReport;source.analysisEvidence=run.analysisEvidence??[];source.review=run.review;source.validationDigest=run.validationDigest;
    const saved=await this.data.ingestDataset({workspaceId:run.workspaceId,name:`${c.name} · 已验证快照`,rows:result.rows,columns:result.columns,
      operationId:`semantic-snapshot:${run.id}:${run.snapshotQueryJobId}`,source});
    const model=await this.models.save({workspaceId:run.workspaceId,semanticProjectId:run.semanticProjectId,...(modelId?{id:modelId,expectedVersion}:{}),
      datasetId:saved.datasetId,datasetVersion:saved.datasetVersion,...definition,
      operationId:`semantic-model:${run.id}:${run.snapshotQueryJobId}:${modelId??'new'}:${expectedVersion??0}`},{legacyDocumentation:run.documentationVersion!==1});
    return reference(model);
  }
}
