import {setTimeout as delay} from 'node:timers/promises';
import {executionSessionHeader} from '../../integrations/native-agent-identity.mjs';
import {createHash} from 'node:crypto';
import {modelYaml,readModelYaml} from '../../data-platform/models/yaml.mjs';
import {validateDocumentation} from '../../data-platform/models/documentation.mjs';
import {readCandidateYaml} from '../../data-platform/semantic/yaml.mjs';
import {compileCandidate} from '../../data-platform/semantic/definition.mjs';
import {sameNumber} from '../../data-platform/semantic/service.mjs';
import {requireSemantic} from './context.mjs';
import {createModelingContextTool,readModelingConnection} from './modeling-context.mjs';
import {modelingRole} from './builder-policy.mjs';
import {builderDraftId} from './builder-drafts.mjs';

const text=(description,required=false)=>({type:'string',description,...(required?{required:true}:{})});
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
// A cacheless builtin discovery stamps every read with observedAt. It does not
// change the source structure; keep every other catalog field (including the
// refresh marker and physical mappings) in the validation identity.
const catalogFingerprint=catalog=>{
  const {observedAt,...structure}=catalog;
  const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
  return hash(canonical(structure));
};
const specs=[
  {name:'modeling_inspect',description:'读取当前项目真实目录或已有模型完整 YAML、字段、来源血缘。kind=catalog 列表；model 读取目录中的 modelId；source 读取当前页面的固定数据源及可复用模型。不写入。',parameters:{kind:{type:'string',enum:['catalog','model','source'],required:true},modelId:text('kind=model 时传真实模型 ID')}},
  {name:'modeling_query',description:'只读探索当前来源，数据库连接可读取同库的其他业务表。固定数据集使用 SELECT … FROM source；远端使用真实目录表名。SQL 在完整来源上执行，响应按 limit/offset 分页（默认20，最多1000）；聚合应在 SQL 中完成，不得把预览相加称为全量。分页必须使用唯一稳定排序；变化中的远端表不保证跨查询快照。',parameters:{sql:text('只读 SQL；按真实表的全部所需行计算，WHERE/LIMIT 会改变计算范围',true),limit:{type:'integer',description:'返回结果页大小1–1000，默认20'},offset:{type:'integer',description:'结果偏移，默认0；翻页应在 SQL 中指定唯一稳定 ORDER BY'}}},
  {name:'modeling_save_draft',description:'构建者保存并校验完整 YAML 草稿：校验真实字段，执行指标查询；远端另外检查粒度、关联唯一性/匹配和聚合放大。description仅简短业务含义，口径单独businessDefinitions，真实校验证据独立保存；不靠长描述替代检查。只保存通过程序检查的草稿，不发布或伪造业务审核。contextToken 来自最新 modeling_context，expectedRevision 首次0，修订从 modeling_read_draft 读取。返回草稿ID、SQL与真实证据。',parameters:{yaml:text('完整 YAML；保持已有 id 与固定来源。模型description最多200字符，字段description最多120；businessDefinitions最多2000且不重复描述，超长须改写而非截断',true),contextToken:text('当前编辑器 token',true),expectedRevision:{type:'integer',required:true,description:'草稿当前 revision；不存在时0'},summary:text('简短修改目的、依据和必要业务限制；不复制YAML或验证数值',true)}},
  {name:'modeling_read_draft',description:'读取本会话构建者实际持久化的 YAML、revision、目标基础版本、校验和查询证据。主 Agent 必须读取后交付；省略 draftId 列本会话草稿。',parameters:{draftId:text('保存回执中的真实 draftId')}}
];

/** Tools are registered once with DSH; native role/filter and persisted binding gate every call. */
export function createBuilderTools(options){
  const {adapter,contexts,scopeForHeader,defineTool,HarnessError,store}=options;
  const contextTool=createModelingContextTool(options);
  const saving=new Map();
  const current=exec=>contextTool.execute({},exec);
  const assertCurrent=(scope,token)=>{
    const editor=contexts.read(scope);
    requireSemantic(editor&&!editor.stale&&editor.contextToken===token,'页面已变化或过期，请重新读取 modeling_context 并核对草稿。','MODELING_CONTEXT_CHANGED');
    return editor;
  };
  const scopedModel=async(scope,id)=>{
    const model=await adapter.getModel(scope.workspaceId,id);
    requireSemantic(model.semanticProjectId===scope.semanticProjectId,'模型不属于当前项目。','MODELING_SCOPE_MISMATCH',403);return model;
  };
  async function remoteQuery(scope,connectionId,sql,signal,{limit=20,offset=0,binding}={}){
    await readModelingConnection(adapter,scope,connectionId,binding);
    let job=await adapter.startConnectionQuery(scope.workspaceId,connectionId,{kind:'query',sql,limit,offset});
    const jobId=job.id;
    let ownedJobActive=['queued','running','cancelling'].includes(job.status);
    const checkJob=()=>requireSemantic(job.id===jobId&&job.connectionId===connectionId&&job.connectionRevision===binding.connectionRevision&&job.kind==='query','查询回执与固定的连接版本不一致，未返回结果。','MODELING_QUERY_SOURCE_CHANGED',403);
    try{
      checkJob();
      const deadline=Date.now()+45000;
      while(['queued','running','cancelling'].includes(job.status)){
        requireSemantic(Date.now()<deadline,'查询等待超时，未将其标为通过。','MODELING_QUERY_TIMEOUT');
        await delay(250,undefined,{signal});job=await adapter.getConnectionQuery(scope.workspaceId,jobId);checkJob();ownedJobActive=['queued','running','cancelling'].includes(job.status);
      }
      requireSemantic(job.status==='succeeded'&&job.result,`${job.error?.message??`查询未完成：${job.status}`}；连接/权限问题请停止查询并报告，不能靠修改 SQL 绕过。`,job.error?.code??'MODELING_QUERY_FAILED');
      await readModelingConnection(adapter,scope,connectionId,binding);
      return {queryId:job.id,sql,...job.result};
    }catch(e){if(ownedJobActive)await adapter.cancelConnectionQuery(scope.workspaceId,jobId).catch(()=>{});throw e;}
  }
  const query=async(ctx,sql,signal,page)=>{
    requireSemantic(ctx.source,'当前未选择有效来源。','MODELING_SOURCE_REQUIRED');
    const {scope,source}=ctx;
    if(source.kind==='dataset')return {sql,executedAt:new Date().toISOString(),...await adapter.modelSource({workspaceId:scope.workspaceId,semanticProjectId:scope.semanticProjectId,datasetId:source.datasetId,datasetVersion:source.datasetVersion,sourceSql:sql,...page})};
    return remoteQuery(scope,source.connectionId,sql,signal,{...page,binding:source});
  };
  async function validate(ctx,yaml,exec){
    const {scope,source,target}=ctx;
    requireSemantic(source,'请先选择数据来源。','MODELING_SOURCE_REQUIRED');
    if(source.kind==='dataset'){
      const model=target?.kind==='model'?target.definition:null,definition=readModelYaml(yaml,model);
      validateDocumentation(definition);
      requireSemantic(definition.datasetId===source.datasetId&&definition.datasetVersion===source.datasetVersion,'草稿必须保留当前固定数据来源及版本。','MODELING_SOURCE_CHANGED');
      const payload={...definition,workspaceId:scope.workspaceId,semanticProjectId:scope.semanticProjectId,limit:20};
      // Reuse the exact production model compiler; this endpoint never saves a model.
      const preview=await adapter.queryModelDraft(payload);
      const totals=await adapter.queryModelDraft({...payload,dimensions:[],dimensionDescriptions:{}});
      const evidence=[{check:'compiled_model_preview',...preview},{check:'measure_totals',...totals}];
      const warnings=['程序检查通过不代表业务定义已经独立审核。'];
      if(source.lineage?.kind==='semantic-snapshot'&&definition.measures.some(m=>m.aggregate==='count'))warnings.push('COUNT(*) 统计聚合快照行数，不代表原始事件数；请核对是否应复用来源中的 SUM 指标。');
      return {name:definition.name,definition,sourceKind:'dataset',validation:{passed:true,checkedAt:new Date().toISOString(),evidence,warnings}};
    }
    const candidate=readCandidateYaml(yaml);
    validateDocumentation(candidate);
    const discovered=await adapter.semanticWorkflow({workspaceId:scope.workspaceId,semanticProjectId:scope.semanticProjectId,action:'discover',connectionId:source.connectionId});
    const catalog=discovered.catalog;
    requireSemantic(discovered.connection.provider===source.provider&&(discovered.connection.revision??null)===source.connectionRevision&&catalog.database===source.database,'验证前连接来源已变化，请重新读取来源。','MODELING_SOURCE_CHANGED',403);
    const compiled=compileCandidate(candidate,catalog),c=compiled.candidate;
    const baseTable=catalog.schemas.find(s=>s.name===c.base.schema)?.tables.find(t=>t.name===c.base.table);
    requireSemantic(c.base.schema===source.schema&&[baseTable?.name,baseTable?.physicalName].includes(source.table),'候选的事实表必须与当前所选表一致。','MODELING_SOURCE_CHANGED');
    requireSemantic(c.questions.length===0,'候选仍有需要用户决定的业务问题，请保留并交回主 Agent。','MODELING_BUSINESS_QUESTIONS');
    const evidence=[];
    for(const check of compiled.checks){
      const result=await remoteQuery(scope,source.connectionId,check.sql,exec.signal,{binding:source});
      requireSemantic(result.rows.length===1&&!result.truncated&&Number(result.rows[0].violations)===0,`${check.label}未通过；证据：${JSON.stringify(result.rows)}。请修正粒度或关联，不要跳过检查。`,'MODELING_DATA_CHECK_FAILED');
      evidence.push({check:check.id,...result});
    }
    const reference=await remoteQuery(scope,source.connectionId,compiled.referenceSql,exec.signal,{binding:source});
    const joined=await remoteQuery(scope,source.connectionId,compiled.joinedSql,exec.signal,{binding:source});
    requireSemantic(reference.rows.length===1&&joined.rows.length===1&&!reference.truncated&&!joined.truncated&&Object.keys(reference.rows[0]).every(key=>{
      const a=reference.rows[0][key],b=joined.rows[0][key];return a===b||(a!==null&&a!==undefined&&b!==null&&b!==undefined&&sameNumber(a,b));
    }),'关联前后行数或指标总量不一致，存在重复聚合风险。','MODELING_AGGREGATION_MISMATCH');
    evidence.push({check:'reference_totals',...reference},{check:'joined_totals',...joined},{check:'compiled_model_preview',...await remoteQuery(scope,source.connectionId,compiled.groupedSql,exec.signal,{binding:source})});
    const latest=await adapter.semanticWorkflow({workspaceId:scope.workspaceId,semanticProjectId:scope.semanticProjectId,action:'discover',connectionId:source.connectionId});
    requireSemantic(discovered.connection.revision===latest.connection.revision&&discovered.connection.provider===latest.connection.provider&&catalogFingerprint(catalog)===catalogFingerprint(latest.catalog),'验证期间连接或结构目录已变化，请重新读取来源再验证。','MODELING_SOURCE_CHANGED');
    return {name:c.name,definition:c,sourceKind:'remote',validation:{passed:true,checkedAt:new Date().toISOString(),sourceBinding:{connectionId:source.connectionId,connectionRevision:discovered.connection.revision??null,catalogHash:catalogFingerprint(catalog)},evidence,warnings:['程序检查通过；远端候选仍需业务审核与明确发布确认。','证据来自分次只读查询；对持续变化的数据，不代表同一事务快照。']}};
  }
  return specs.map(spec=>defineTool({...spec,timeoutMs:300000,isConcurrencySafe:spec.name==='modeling_read_draft'||spec.name==='modeling_inspect',
    output:{schema:{type:'json'},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
    async execute(args,exec){
      try{
        const role=modelingRole(exec);
        requireSemantic(role==='builder'||spec.name==='modeling_read_draft','主 Agent 只能委派构建并读取结果。','MODELING_ROLE_FORBIDDEN',403);
        exec.signal?.throwIfAborted();
        const scope=await scopeForHeader(executionSessionHeader(exec));
        if(spec.name==='modeling_read_draft')return args.draftId?store.get(scope,args.draftId):store.list(scope);
        const ctx=await current(exec);
        if(spec.name==='modeling_inspect'){
          if(args.kind==='catalog')return {catalog:await adapter.semanticProjectCatalog(scope.workspaceId,scope.semanticProjectId),connection:ctx.projectSource.binding?.kind==='connection'?await adapter.semanticWorkflow({workspaceId:scope.workspaceId,semanticProjectId:scope.semanticProjectId,action:'discover',connectionId:ctx.projectSource.binding.connectionId}):null,models:ctx.models};
          if(args.kind==='model'){
            requireSemantic(args.modelId,'需要模型 ID。');const model=await scopedModel(scope,args.modelId);
            return {model,yaml:modelYaml(model),schema:await adapter.getSchema(model.datasetId,model.datasetVersion)};
          }
          requireSemantic(ctx.source,'尚未选定来源。','MODELING_SOURCE_REQUIRED');
          if(ctx.source.kind==='remote_table'){
            ctx.source.catalog=(await adapter.semanticWorkflow({workspaceId:scope.workspaceId,semanticProjectId:scope.semanticProjectId,action:'discover',connectionId:ctx.source.connectionId})).catalog;
            ctx.source.queryHint=ctx.source.catalog.provider==='snowflake'?'SQL 使用 database.schema.physicalName，字段使用 physicalName；候选 YAML 使用目录中的逻辑 name。':'PostgreSQL SQL 使用 schema.physicalName（不加 database 前缀），字段使用 physicalName；候选 YAML 使用目录中的逻辑 name。';
          }
          const models=(await adapter.listModels(scope.workspaceId)).filter(m=>m.semanticProjectId===scope.semanticProjectId&&ctx.source.kind==='dataset'&&m.datasetId===ctx.source.datasetId&&m.datasetVersion===ctx.source.datasetVersion);
          return {source:ctx.source,reusableModels:models.map(model=>({model,yaml:modelYaml(model)})),drafts:await store.list(scope),supportedFormats:{dataset:'name, description, businessDefinitions?, source: {dataset_id, version, query?}, dimensions: [字段名或{name,description}], measures: [{name,aggregate: sum|avg|min|max|count,field?,description?,unit?}]；已有模型必须保留 id。模型description最多200字符，字段description最多120，只写业务含义；businessDefinitions最多2000，单独记录必要口径，不复制验证报告',remote:'type: semantic_candidate, name, description, base:{schema,table,alias}, grain:["事实表字段名","另一粒度字段名"], joins:[{relation:{schema,table,alias},left:{table:别名,column:字段名},rightColumn,cardinality:many_to_one}], dimensions:[{name,field:{table:别名,column:字段名},description}], measures:[{name,aggregate:count|sum,expression?:SUM时使用{table:别名,column:字段名}或{op,left,right},description,unit}], questions:[], businessDefinitions。grain只能是字段名字符串数组；dimension.field必须是对象，不能是字符串；COUNT完全省略expression（也不传null）。字段名取实际目录name，不把dataset格式的field字符串搬入remote候选。description仅简短业务含义，口径与校验证据分别保存'}};
        }
        if(spec.name==='modeling_query'){
          requireSemantic(ctx.editor&&!ctx.editor.stale,'需要当前编辑器来源。');
          const page={limit:args.limit??20,offset:args.offset??0};
          requireSemantic(Number.isInteger(page.limit)&&page.limit>=1&&page.limit<=1000&&Number.isInteger(page.offset)&&page.offset>=0,'分页大小须为1–1000，偏移须为非负整数。','MODELING_INVALID_PAGE',400);
          const result=await query(ctx,args.sql,exec.signal,page);assertCurrent(scope,ctx.editor.contextToken);
          return {...result,coverage:{scope:'query-result',returnedRows:result.rows?.length??0,...page,complete:page.offset===0&&(result.hasMore===false||result.truncated===false)&&result.hasMore!==true&&result.truncated!==true,nextOffset:result.hasMore||result.truncated?page.offset+(result.rows?.length??0):null,
            sourceCoverage:'由 SQL 的 WHERE、JOIN、GROUP BY、LIMIT 决定；响应完整仅表示此查询结果完整，不证明读取了全部原始行。',snapshot:ctx.source.kind==='dataset'?'pinned-dataset-version':'single-query-only'}};
        }
        const editor=assertCurrent(scope,args.contextToken);
        requireSemantic(!editor.workflowRunId,'现有审核工作流请从原流程续接；构建 Agent 不改写其候选。','MODELING_EXISTING_WORKFLOW');
        requireSemantic(editor.modelId||editor.draftId,'请先打开模型或创建草稿。','MODELING_TARGET_REQUIRED');
        requireSemantic(typeof args.summary==='string'&&args.summary.trim()&&args.summary.length<=2000,'修改说明须为1–2000字符。');
        requireSemantic(Number.isInteger(args.expectedRevision)&&args.expectedRevision>=0,'草稿版本必须为非负整数。');
        const checkVersion=async()=>{if(editor.modelId){const m=await scopedModel(scope,editor.modelId);requireSemantic(m.version===editor.expectedVersion,'正式模型版本已变化，请刷新后核对。','MODELING_VERSION_CONFLICT');}};
        await checkVersion();
        const id=builderDraftId(scope,editor),requestDigest=hash({yaml:args.yaml,summary:args.summary,contextToken:args.contextToken,expectedRevision:args.expectedRevision});
        const receipt=(value,replayed=false)=>({draftId:value.id,revision:value.revision,name:value.name,status:'draft',validation:value.validation,...(replayed?{replayed:true}:{})});
        const prior=(await store.list(scope)).find(d=>d.id===id);
        if(prior?.requestDigest===requestDigest)return receipt(prior,true);
        requireSemantic((prior?.revision??0)===args.expectedRevision,'草稿已变化，请读取最新 revision；未重复执行验证查询。','MODELING_DRAFT_CONFLICT');
        const pending=saving.get(id);
        if(pending){
          requireSemantic(pending.requestDigest===requestDigest,'此草稿正在验证，请读取结果后再提交不同修改。','MODELING_DRAFT_BUSY');
          const value=await pending.promise;exec.signal?.throwIfAborted();return receipt(value,true);
        }
        const promise=(async()=>{
          const result=await validate(ctx,args.yaml,exec);
          exec.signal?.throwIfAborted();assertCurrent(scope,args.contextToken);await checkVersion();
          return store.save(scope,{id,expectedRevision:args.expectedRevision,requestDigest,
            yaml:args.yaml,baseYaml:editor.text,model:ctx.target?.kind==='model'?ctx.target.definition:null,
            origin:editor.creationDraft,source:ctx.source,contextToken:args.contextToken,targetDraftId:editor.draftId,
            authorSessionId:scope.sessionId,summary:args.summary,yamlHash:hash(args.yaml),...result});
        })();
        saving.set(id,{requestDigest,promise});
        try{return receipt(await promise);}finally{if(saving.get(id)?.promise===promise)saving.delete(id);}
      }catch(e){
        if(HarnessError&&!(e instanceof HarnessError))throw new HarnessError(JSON.stringify({code:e.code??'MODELING_BUILDER_ERROR',message:e.message}),e.code??'MODELING_BUILDER_ERROR');
        throw e;
      }
    }
  }));
}
