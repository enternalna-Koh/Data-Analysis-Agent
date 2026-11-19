import { requireWorkspace } from '../contracts/index.mjs';
import { ConnectionError } from '../connections/errors.mjs';
import { check,digest,compileCandidate,tpchOrdersCandidate } from './definition.mjs';
import { SemanticRunRepository,publicRun } from './repository.mjs';
import { SemanticDataAdapter } from './adapter.mjs';
import { authorizeAction,attachActor,validateAnalysisReport,validateReview,requireApprovedReview,validationDigest } from './governance.mjs';
import {requireUserPublication} from './publication.mjs';
import {readCandidateYaml} from './yaml.mjs';
import {readModelYaml} from '../models/yaml.mjs';
import {readEvidencePage} from './evidence.mjs';
import {createAnalysisSourceGuard} from './analysis-source-scope.mjs';
import {snapshotPublicationDefinition} from './snapshot-publication.mjs';
import {validateDocumentation} from '../models/documentation.mjs';

const busy=run=>check(!['validating','querying','publishing'].includes(run.status),'当前任务仍在执行，请读取状态后再继续。','SEMANTIC_RUN_BUSY',409);
const editable=run=>{busy(run);check(run.status!=='published','已发布任务保持不可变；请建立新的任务以修订模型。','SEMANTIC_RUN_PUBLISHED',409);};
const errorValue=error=>error instanceof ConnectionError?{code:error.code,message:error.message}:{code:error.code??'SEMANTIC_WORKFLOW_FAILED',message:error.status?error.message:'语义工作流执行失败，请查看服务日志或重试。'};
const afterQuery=run=>['failed','interrupted'].includes(run.previousStatus)?run.validation?.passed?'validated':run.candidate?'proposed':'draft':run.previousStatus??'draft';

// Decimal strings are compared exactly; summing binary JS floats can hide fanout differences.
function decimal(value){
  const match=String(value).match(/^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i);
  check(match,'指标结果不是有限十进制数。','SEMANTIC_NUMERIC_RESULT');
  let scale=(match[3]?.length??0)-Number(match[4]??0),n=BigInt((match[1]??'')+match[2]+(match[3]??''));
  check(Math.abs(scale)<=100,'指标数值精度超出范围。','SEMANTIC_NUMERIC_RESULT');
  if(scale<0){n*=10n**BigInt(-scale);scale=0;}return {n,scale};
}
export function exactSum(values){
  const decimals=values.filter(v=>v!==null&&v!==undefined).map(decimal);if(!decimals.length)return null;
  const scale=Math.max(...decimals.map(d=>d.scale));let n=decimals.reduce((total,d)=>total+d.n*10n**BigInt(scale-d.scale),0n),s=scale;
  while(s>0&&n%10n===0n){n/=10n;s--;}return `${n}:${s}`;
}
export const sameNumber=(a,b)=>exactSum([a])===exactSum([b]);
// Render the existing exact comparison value without converting it back to a float.
const decimalTotal=value=>{if(value===null)return null;const [integer,scaleText]=value.split(':'),scale=Number(scaleText),negative=integer.startsWith('-'),digits=(negative?integer.slice(1):integer).padStart(scale+1,'0');return `${negative?'-':''}${scale?`${digits.slice(0,-scale)}.${digits.slice(-scale)}`:digits}`;};

export class SemanticWorkflow {
  constructor({data,models,connections,store,adapter}={}){this.data=data;this.models=models;this.connections=connections;this.store=store??new SemanticRunRepository(data.pool);this.adapter=adapter??new SemanticDataAdapter({data,models,connections});this.running=new Map();}
  async migrate(){await this.store.migrate();}
  async recover(){return this.store.recover();}
  async execute(input,{actor:actorClaim,userConfirmation}={}){
    check(input&&typeof input==='object','需要语义工作流请求。');requireWorkspace(input.workspaceId);
    check(!['actor','authority','reviewRequired','workflowVersion','_actor'].some(key=>Object.hasOwn(input,key)),'不能通过请求正文声明 Agent 身份或关闭审核。','SEMANTIC_TRUSTED_ACTOR_REQUIRED',403);
    check(['discover','start','analysis_report','propose','stage_model','validate','query','review','publish','status','read_evidence','history','lint'].includes(input.action),'未知的语义工作流操作。');
    const project=await this.models.projects.get(input.workspaceId,input.semanticProjectId);
    // This binding only narrows the normal project permissions. The native host
    // overwrites it from persistent session scope before signing agent requests.
    const analysisScope=createAnalysisSourceGuard({binding:input.analysisSourceBinding,workspaceId:input.workspaceId,readSchema:(id,version)=>this.data.schema(id,version)});
    const scopedRun=analysisScope&&input.runId?await this.store.get(input.workspaceId,input.semanticProjectId,input.runId):null;
    if(scopedRun)await analysisScope.run(scopedRun);
    if(analysisScope&&input.modelId)await analysisScope.model(await this.models.get(input.workspaceId,input.modelId,input.expectedVersion));
    if(analysisScope&&input.definition)await analysisScope.model(input.definition);
    if(input.action==='discover'){
      let models=(await this.models.list(input.workspaceId)).filter(m=>m.semanticProjectId===input.semanticProjectId);
      if(analysisScope)models=await analysisScope.filter(models,analysisScope.model);
      await this.models.projects.requireBound(input.workspaceId,input.semanticProjectId);
      if(!input.connectionId)return {project,connections:(await this.connections.list(input.workspaceId)).filter(c=>project.source.kind==='connection'&&c.id===project.source.connectionId).map(c=>({id:c.id,name:c.name,provider:c.provider,revision:c.revision??null,tableCount:c.tableCount,status:c.status})),...(project.source.kind!=='connection'?{datasets:(await this.models.projects.catalog(input.workspaceId,input.semanticProjectId)).datasets}:{}),models,contractVersion:2};
      await this.models.projects.assertConnection(input.workspaceId,input.semanticProjectId,input.connectionId);
      const discovered=await this.adapter.discover(input.workspaceId,input.connectionId);
      if(analysisScope)analysisScope.connection({connectionId:discovered.connection.id,provider:discovered.connection.provider,connectionRevision:discovered.connection.revision,database:discovered.catalog.database});
      let starter=null;try{starter=tpchOrdersCandidate(discovered.catalog);}catch{}
      return {...discovered,models,contractVersion:2,availableTemplates:starter?['tpch-orders']:[],candidateExample:starter,capabilities:{joins:['many_to_one'],measures:['sum','count'],maxDimensions:12,maxSnapshotRows:10000,publication:'reviewed-complete-aggregate-snapshot',reviewRequired:true}};
    }
    if(input.action==='status'){
      if(input.runId)return publicRun(scopedRun??await this.store.get(input.workspaceId,input.semanticProjectId,input.runId));
      const runs=await this.store.list(input.workspaceId,input.semanticProjectId,{includeSource:!!analysisScope});
      return {runs:analysisScope?(await analysisScope.filter(runs,analysisScope.run)).map(({source,...summary})=>summary):runs};
    }
    if(input.action==='read_evidence'){
      const {analysisSourceBinding,...evidenceInput}=input;
      return readEvidencePage({run:scopedRun??await this.store.get(input.workspaceId,input.semanticProjectId,input.runId),input:evidenceInput,connections:this.connections,projects:this.models.projects});
    }
    if(input.action==='history')return this.store.history(input.workspaceId,input.semanticProjectId,input.runId);
    if(input.action==='lint'){
      const run=scopedRun??await this.store.get(input.workspaceId,input.semanticProjectId,input.runId);
      try{
        if(run.kind==='remote'){
          const candidate=readCandidateYaml(input.yaml);validateDocumentation(candidate);
          const compiled=compileCandidate(candidate,run.catalog);
          return {valid:true,revision:run.revision,sql:compiled.groupedSql,message:'YAML、字段引用与表达式通过结构校验；未执行数据验证，也未保存修改。'};
        }
        const target=run.publishTarget?.modelId?await this.adapter.modelTarget(run.workspaceId,run.semanticProjectId,run.publishTarget.modelId,run.publishTarget.expectedVersion):null;
        await this.adapter.normalizeModelEdit(run,{modelId:target?.id,expectedVersion:target?.version,definition:readModelYaml(input.yaml,target)});
        return {valid:true,revision:run.revision,message:'固定来源与定义校验通过；未保存修改，发布仍需完整验证及审核。'};
      }catch(error){return {valid:false,revision:run.revision,code:error.code??'SEMANTIC_YAML_INVALID',message:error.message};}
    }
    if(input.action==='publish')check(['workbench','analysis-workflow'].includes(userConfirmation?.source),'请在工作台确认发布或通过受信的分析新建模型交接。','SEMANTIC_USER_CONFIRMATION_REQUIRED',409);
    const actor=input.action==='publish'?null:authorizeAction(input.action,actorClaim);
    await this.models.projects.requireBound(input.workspaceId,input.semanticProjectId);
    if(input.connectionId)await this.models.projects.assertConnection(input.workspaceId,input.semanticProjectId,input.connectionId);
    const mutate=async change=>{
      const result=await this.store.mutate(input,async run=>{
        if(analysisScope&&input.action!=='start')await analysisScope.run(run);
        const changed=await change(actor?attachActor(run,actor):run);
        if(analysisScope)await analysisScope.run(changed);
        return changed;
      });
      if(actor)attachActor(result.run,actor);else check(result.run.ownerSessionId===userConfirmation.ownerSessionId,'发布确认不属于此会话。','SEMANTIC_OWNER_MISMATCH',403);
      if(analysisScope)await analysisScope.run(result.run);
      return result;
    };
    if(input.action!=='start')check(input.runId,'此操作需要 runId。');
    if(input.action==='start'){
      check(!input.runId,'创建任务不能指定 runId。');
      let fileSource=null;
      if(!input.connectionId&&!input.modelId&&project.source.kind!=='connection'){
        const {datasets}=await this.models.projects.catalog(input.workspaceId,input.semanticProjectId);
        const choices=datasets.filter(d=>d.source?.kind!=='model-result');
        const selected=input.datasetId?choices.find(d=>d.id===input.datasetId):choices.length===1?choices[0]:null;
        check(selected,'请从项目文件中选择一个已解析的数据表 datasetId。','SEMANTIC_DATASET_REQUIRED');
        fileSource={datasetId:selected.id,datasetVersion:selected.currentVersion};
      }
      check(input.connectionId||input.modelId||fileSource,'请选择项目绑定的数据连接或已有模型。');
      const target=input.modelId?await this.adapter.modelTarget(input.workspaceId,input.semanticProjectId,input.modelId,input.expectedVersion):null;
      if(input.connectionId&&target)check(Number.isInteger(input.expectedVersion),'重建已有模型需要 expectedVersion。','MODEL_VERSION_CONFLICT',409);
      const discovered=input.connectionId?await this.adapter.discover(input.workspaceId,input.connectionId):null;
      check(!input.template||discovered,'模板需要数据连接。');
      const candidate=input.candidate??(input.template==='tpch-orders'?tpchOrdersCandidate(discovered?.catalog):null);
      check(!candidate||actor.role==='semantic-modeler','只有建模 Agent 可以提交候选定义。','SEMANTIC_ROLE_FORBIDDEN',403);
      check(!candidate||discovered,'已有模型修改请通过 stage_model 提交。');
      check(!input.template||input.template==='tpch-orders','未知的建模模板。');
      if(candidate)validateDocumentation(candidate);
      const compiled=candidate?compileCandidate(candidate,discovered.catalog):null;
      check(input.request===undefined||typeof input.request==='string'&&input.request.trim()&&input.request.length<=6000,'原始需求须为 1–6000 字符。');
      const {run}=await mutate(run=>({...run,workflowVersion:2,documentationVersion:1,reviewRequired:true,kind:discovered?'remote':fileSource?'model_create':'model_edit',connectionId:input.connectionId??null,status:compiled?'proposed':'draft',catalog:discovered?.catalog??null,
        source:discovered?{provider:discovered.connection.provider,database:discovered.catalog.database,connectionName:discovered.connection.name,connectionRevision:discovered.connection.revision,catalogCapturedAt:discovered.catalog.refreshedAt}:{provider:'dataset',datasetId:(fileSource??target).datasetId,datasetVersion:(fileSource??target).datasetVersion},
        baseModelRef:target?{id:target.id,version:target.version}:null,publishTarget:{modelId:target?.id??null,expectedVersion:target?.version??null},originalRequest:input.request?.trim()??null,
        candidate:compiled?.candidate??null,candidateActor:compiled?actor:null,candidateHash:compiled?digest(compiled.candidate):null,sql:compiled,evidence:[],validation:null,validationDigest:null,analysisReport:null,review:null,modelRef:null}));
      return publicRun(run);
    }
    if(input.action==='analysis_report'){
      const {run}=await mutate(run=>{
        editable(run);const report=validateAnalysisReport(input.report,run);
        const cited=[...(run.evidence??[]),...(run.analysisEvidence??[])].filter(e=>report.evidenceIds.includes(e.id)||report.evidenceIds.includes(e.queryJobId));
        const analysisEvidence=[...new Map(cited.map(e=>[e.queryJobId??e.id,e])).values()];
        return {...run,workflowVersion:2,reviewRequired:true,originalRequest:run.originalRequest??report.request,analysisEvidence,analysisReport:{report,analysisHash:digest(report),actor,createdAt:new Date().toISOString()},review:null};
      });return publicRun(run);
    }
    if(input.action==='propose'){
      const {run}=await mutate(run=>{editable(run);check((run.kind??'remote')==='remote','固定文件或已有模型请使用 stage_model。');const target=run.publishTarget??{modelId:run.baseModelRef?.id??null,expectedVersion:run.baseModelRef?.version??null};check((input.modelId===undefined||input.modelId===target.modelId)&&(input.expectedVersion===undefined||input.expectedVersion===target.expectedVersion),'候选目标与分析任务不一致。','SEMANTIC_PUBLISH_TARGET_CHANGED',409);validateDocumentation(input.candidate);const compiled=compileCandidate(input.candidate,run.catalog);return {...run,documentationVersion:1,status:'proposed',candidate:compiled.candidate,candidateActor:actor,candidateHash:digest(compiled.candidate),sql:compiled,validation:null,validationDigest:null,review:null,snapshot:null,snapshotQueryJobId:null,captureTime:null,error:null,evidence:[]};});return publicRun(run);
    }
    if(input.action==='stage_model'){
      const {run}=await mutate(async run=>{
        editable(run);
        check(['model_edit','model_create'].includes(run.kind)&&(run.publishTarget?.modelId??null)===(input.modelId??null)&&(run.publishTarget?.expectedVersion??null)===(input.expectedVersion??null),'模型暂存目标与分析任务不一致。','SEMANTIC_PUBLISH_TARGET_CHANGED',409);
        const {model,definition}=await this.adapter.normalizeModelEdit(run,input);
        return {...run,workflowVersion:2,documentationVersion:1,reviewRequired:true,status:'proposed',baseModelRef:model?{id:model.id,version:model.version}:null,publishTarget:{modelId:model?.id??null,expectedVersion:input.expectedVersion??null},connectionId:null,
          source:{provider:'dataset',datasetId:definition.datasetId,datasetVersion:definition.datasetVersion},catalog:null,candidate:definition,candidateActor:actor,candidateHash:digest(definition),sql:null,evidence:[],validation:null,validationDigest:null,review:null,snapshot:null,snapshotQueryJobId:null,captureTime:null,modelRef:null,error:null};
      });return publicRun(run);
    }
    if(input.action==='review'){
      const {run}=await mutate(run=>{editable(run);return {...run,review:validateReview(input,run,actor)};});return publicRun(run);
    }
    if(input.action==='publish'){
      const {run}=await mutate(async run=>{
        editable(run);check(run.validation?.passed&&(['model_edit','model_create'].includes(run.kind)||run.snapshot),'请先完成当前候选模型的全部验证。','SEMANTIC_NOT_VALIDATED',409);
        check(run.candidateHash===digest(run.candidate)&&run.validation.candidateHash===run.candidateHash,'候选定义与验证版本不一致，请重新验证。','SEMANTIC_VALIDATION_STALE',409);
        requireApprovedReview(run);
        requireUserPublication(run,input,userConfirmation);
        const target=run.publishTarget??{modelId:null,expectedVersion:null};
        check((input.modelId===undefined||input.modelId===target.modelId)&&(input.expectedVersion===undefined||input.expectedVersion===target.expectedVersion),'发布目标与审核记录不一致，不能临时切换目标。','SEMANTIC_PUBLISH_TARGET_CHANGED',409);
        const modelRef=['model_edit','model_create'].includes(run.kind)?await this.adapter.publishModelEdit(run):await this.adapter.publish(run,{modelId:target.modelId??undefined,expectedVersion:target.expectedVersion??undefined});
        return {...run,status:'published',modelRef,publishedAt:new Date().toISOString(),userConfirmation:{...userConfirmation,binding:input.confirmation,confirmedAt:new Date().toISOString()},error:null};
      });return publicRun(run);
    }
    const {run,replayed}=await mutate(run=>{
      editable(run);
      if(input.action==='validate')check(run.candidate,'请先提出模型候选定义。','SEMANTIC_CANDIDATE_REQUIRED',409);
      else {check(run.connectionId||run.source?.datasetId,'此任务没有可查询的数据源。','SEMANTIC_QUERY_UNAVAILABLE',409);check(typeof input.sql==='string'&&input.sql.trim()&&input.sql.length<=50000,'证据查询需要有效 SQL。');}
      return {...run,status:input.action==='validate'?'validating':'querying',previousStatus:run.status,error:null,
        ...(input.action==='validate'?{evidence:[],validation:null,validationDigest:null,review:null,snapshot:null}:{}),taskStartedAt:new Date().toISOString()};
    });
    if(!replayed){
      const task=this.perform(run,input).catch(()=>{}).finally(()=>this.running.delete(run.id));this.running.set(run.id,task);
    }
    return publicRun(run);
  }
  async evidence(run,definition,{limit=10,status='observed'}={}){
    let queryJobId=null;
    try{
      const job=await this.adapter.query(run,definition.sql,{limit,onStarted:async job=>{
        queryJobId=job.id;
        // Persist SQL and its task identity before awaiting the external engine,
        // so failures and process interruption cannot erase the evidence link.
        await this.store.checkpoint(run.id,current=>({...current,activeQuery:{id:job.id,evidenceId:definition.id,label:definition.label,sql:definition.sql}}));
      }});
      const entry={id:definition.id,label:definition.label,sql:definition.sql,queryJobId:job.id,status,columns:job.result.columns,rows:job.result.rows.slice(0,5),rowCount:job.result.rowCount,truncated:job.result.truncated,executedAt:job.result.executedAt};
      return {job,entry};
    }catch(error){
      const entry={id:definition.id,label:definition.label,sql:definition.sql,queryJobId,status:'failed',columns:[],rows:[],rowCount:null,truncated:null,executedAt:null,failedAt:new Date().toISOString(),error:errorValue(error)};
      await this.store.checkpoint(run.id,current=>({...current,evidence:[...current.evidence,entry].slice(-40)}));
      throw error;
    }
  }
  async perform(run,input){
    try{
      if(input.action==='query'){
        if(!run.connectionId){
          let result;
          try{result=await this.models.source({workspaceId:run.workspaceId,semanticProjectId:run.semanticProjectId,datasetId:run.source.datasetId,datasetVersion:run.source.datasetVersion,sourceSql:input.sql,limit:100});}
          catch(error){await this.store.checkpoint(run.id,current=>({...current,evidence:[...current.evidence,{id:`query_${run.revision}`,label:'项目文件只读探索查询',sql:input.sql,queryJobId:null,status:'failed',columns:[],rows:[],rowCount:null,truncated:null,executedAt:null,failedAt:new Date().toISOString(),error:errorValue(error)}].slice(-40)}));throw error;}
          const entry={id:`query_${run.revision}`,label:'项目文件只读探索查询',sql:input.sql,queryJobId:null,status:'observed',columns:result.columns,rows:result.rows.slice(0,5),rowCount:result.rowCount,truncated:result.hasMore,executedAt:new Date().toISOString()};
          await this.store.checkpoint(run.id,current=>({...current,status:afterQuery(current),evidence:[...current.evidence,entry].slice(-40),activeQuery:null,error:null}));return;
        }
        const {entry}=await this.evidence(run,{id:`query_${run.revision}`,label:'Agent 只读探索查询',sql:input.sql},{limit:100});
        await this.store.checkpoint(run.id,current=>({...current,status:afterQuery(current),evidence:[...current.evidence,entry].slice(-40),activeQuery:null,error:null}));return;
      }
      if(run.kind==='model_edit'||run.kind==='model_create'){
        const checked=await this.adapter.validateModelEdit(run);
        await this.store.checkpoint(run.id,current=>{const updated={...current,status:'validated',activeQuery:null,evidence:[...current.evidence,checked.evidence],validation:checked.validation,review:null,captureTime:checked.evidence.executedAt,progress:{completed:3,total:3}};return {...updated,validationDigest:validationDigest(updated)};});return;
      }
      const compiled=compileCandidate(run.candidate,run.catalog),issues=[];let checksPassed=0;
      for(const definition of compiled.checks){
        const {job,entry}=await this.evidence(run,definition);
        const passed=!job.result.truncated&&job.result.rows.length===1&&sameNumber(job.result.rows[0].violations,0);
        entry.status=passed?'passed':'failed';if(passed)checksPassed++;else issues.push(`${definition.label}未通过。`);
        await this.store.checkpoint(run.id,current=>({...current,evidence:[...current.evidence,entry],progress:{completed:current.evidence.length+1,total:compiled.checks.length+3},activeQuery:null}));
      }
      const reference=await this.evidence(run,{id:'reference',label:'独立事实表行数与指标总额',sql:compiled.referenceSql});
      const joined=await this.evidence(run,{id:'joined',label:'关联后的行数与指标总额',sql:compiled.joinedSql});
      const grouped=await this.evidence(run,{id:'grouped',label:'完整维度分组与指标结果',sql:compiled.groupedSql},{limit:10000});
      const referenceRow=reference.job.result.rows[0],joinedRow=joined.job.result.rows[0];
      const keys=['__source_rows',...run.candidate.measures.map(m=>m.name)];
      const totalsValid=reference.job.result.rows.length===1&&joined.job.result.rows.length===1&&keys.every(key=>sameNumber(referenceRow[key],joinedRow[key]));
      const complete=!grouped.job.result.truncated&&grouped.job.result.offset===0;
      const totals=run.candidate.measures.map(m=>({name:m.name,sourceAggregation:m.aggregate,snapshotAggregation:'sum',field:m.name,
        source:exactSum([referenceRow[m.name]]),joined:exactSum([joinedRow[m.name]]),snapshot:complete?exactSum(grouped.job.result.rows.map(row=>row[m.name])):null}));
      const sumsValid=complete&&totals.every(m=>m.snapshot===m.source);
      const numeric=run.candidate.measures.every(m=>grouped.job.result.columns.find(c=>c.name===m.name)?.type==='number');
      const nonempty=grouped.job.result.rows.length>0&&Number(referenceRow.__source_rows)>0;
      reference.entry.status='observed';joined.entry.status=totalsValid?'passed':'failed';grouped.entry.status=complete&&sumsValid&&numeric&&nonempty?'passed':'failed';
      if(totalsValid)checksPassed++;else issues.push('关联改变了事实行数或指标总额，可能存在重复计数。');
      if(complete&&sumsValid&&numeric&&nonempty)checksPassed++;
      if(!complete)issues.push('结果超过 10,000 行，不能发布截断快照；请减少维度。');
      if(!sumsValid)issues.push('分组指标之和与独立事实表总额不一致。');
      if(!numeric)issues.push('指标结果不能无损保存为当前数值类型，请调整口径或精度。');
      if(!nonempty)issues.push('来源没有事实记录，不能据此验证并发布。');
      if(run.candidate.questions.length)issues.push('候选模型包含未解决的业务口径问题。');
      const checksTotal=compiled.checks.length+2,passed=issues.length===0&&checksPassed===checksTotal;
      const publication=snapshotPublicationDefinition(run.candidate,{runId:run.id,captureTime:grouped.job.result.executedAt,documentationVersion:run.documentationVersion});
      // This is evidence already computed above, not another query or an LLM opinion.
      // Binding it inside validation also binds it to the existing review digest.
      const snapshotConsumption={kind:'complete-aggregate-snapshot',candidateHash:run.candidateHash,
        publicationDefinitionHash:digest(publication),publishedModel:{dimensions:publication.dimensions,measures:publication.measures},
        complete,reconciled:passed,evidence:Object.fromEntries([['source',reference],['joined',joined],['snapshot',grouped]].map(([key,value])=>[key,{evidenceId:value.entry.id,queryJobId:value.job.id}])),
        measures:totals.map(({source,joined,snapshot,...measure})=>({...measure,sourceTotal:decimalTotal(source),joinedTotal:decimalTotal(joined),snapshotTotal:complete?decimalTotal(snapshot):null,totalsMatch:complete&&source===joined&&source===snapshot})),
        note:'sourceAggregation 在原始事实表执行；publishedModel 是实际发布定义，对完整快照指标列再次 SUM。快照行数是分组数，不是事实行数。此对账不替代独立业务审核。'};
      await this.store.checkpoint(run.id,current=>{const updated={...current,status:passed?'validated':'needs_revision',activeQuery:null,
        evidence:[...current.evidence,reference.entry,joined.entry,grouped.entry],snapshot:passed?grouped.job.result:null,snapshotQueryJobId:grouped.job.id,
        captureTime:grouped.job.result.executedAt,validation:{passed,candidateHash:run.candidateHash,checksPassed,checksTotal,validatedAt:new Date().toISOString(),issues,sourceRowCount:referenceRow.__source_rows,snapshotRowCount:grouped.job.result.rowCount,snapshotConsumption,
          scope:'全量键/关联/聚合一致性检查；业务含义以候选定义为准，不等同于人工确认。'},progress:{completed:compiled.checks.length+3,total:compiled.checks.length+3}};return {...updated,validationDigest:validationDigest(updated)};});
    }catch(error){
      await this.store.checkpoint(run.id,current=>{
        const updated={...current,status:'failed',activeQuery:null,error:errorValue(error),review:null};
        if(input.action==='query')return updated;
        updated.validation={passed:false,candidateHash:current.candidateHash,checksPassed:current.evidence.filter(e=>e.status==='passed').length,checksTotal:run.sql?.checks?.length??0,validatedAt:new Date().toISOString(),issues:[errorValue(error).message]};
        return {...updated,validationDigest:validationDigest(updated)};
      });
    }
  }
}
