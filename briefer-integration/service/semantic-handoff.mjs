import {check} from '../contracts/index.mjs';
import {publicationBinding,requirePublicationReady} from '../../data-platform/semantic/publication.mjs';
import {analysisWorkflowAuthority,requestDigest} from './semantic-requests.mjs';
import {parse} from 'pgsql-ast-parser';
import {sharedDatasetInputCode} from '../../integrations/briefer-extensions/python-output-contract.js';
import {candidateSourceMembership} from '../../data-platform/semantic/source-membership.mjs';
import {observeDeliveryState,projectDeliveryStatus} from './delivery-status.mjs';

const ref=m=>({modelId:m.id,modelVersion:m.version,name:m.name,description:m.description,dimensions:m.dimensions,measures:m.measures});
const now=()=>new Date().toISOString();
const brief=row=>({...row,elapsedMs:Date.now()-Date.parse(row.createdAt),...(row.status==='model_available'?{modelMatchScope:'source-participation-only',modelCoverageCheck:'必须读取模型，核对当前问题需要的字段、粒度和指标；同源匹配不保证能回答问题。不适用时委派建立补充模型，保留已有模型。'}:{}),nextAction:row.status==='model_available'?'read_model_check_coverage_then_resume_or_delegate':row.status==='published'?'import_model_then_resume_notebook':'delegate_semantic_analysis_build_review'});

async function resolveSource(service,projectId,input){
  check(input&&typeof input==='object'&&!Array.isArray(input),'SEMANTIC_SOURCE_REQUIRED','请使用搜索返回的真实来源。');
  if(input.connectionId){
    check(Object.keys(input).every(k=>['connectionId','schema','table'].includes(k))&&typeof input.schema==='string'&&typeof input.table==='string','SEMANTIC_SOURCE_REQUIRED','数据库来源需要 connectionId、schema、table。');
    const entry=(await service.connectionCatalog(projectId)).find(v=>v.connection.id===input.connectionId&&v.workspaceId===projectId);
    check(entry,'CONNECTION_NOT_FOUND','请选择当前工作区中的数据库连接。',{},403);
    const catalog=await service.shared.getConnectionSchema(projectId,input.connectionId);
    const schema=catalog.schemas?.find(s=>s.name===input.schema);
    const matches=schema?.tables.filter(t=>[t.name,t.physicalName].includes(input.table))??[],table=matches[0];
    check(table,'SEMANTIC_TABLE_NOT_FOUND','当前数据库结构目录中没有此表，请重新找表。',{},404);
    check(matches.length===1&&schema.tables.filter(t=>[t.name,t.physicalName].includes(table.name)).length===1,'SEMANTIC_TABLE_AMBIGUOUS','表的逻辑名与其他表的逻辑名或物理名冲突，请先消除目录中的重名再创建或复用模型。',{},409);
    return {kind:'connection',connectionId:input.connectionId,provider:entry.connection.provider,database:catalog.database??null,schema:schema.name,table:table.name,physicalTable:table.physicalName??table.name,connectionRevision:entry.connection.revision??null,catalogCapturedAt:catalog.refreshedAt??(input.connectionId==='builtin-postgres'&&catalog.catalogMode==='registered-datasets'?catalog.observedAt??null:null)};
  }
  check(Object.keys(input).every(k=>['datasetId','datasetVersion'].includes(k))&&typeof input.datasetId==='string'&&Number.isInteger(input.datasetVersion),'SEMANTIC_SOURCE_REQUIRED','数据集需要固定 datasetId 与 datasetVersion。');
  const schema=await service.sharedSchema(projectId,input.datasetId,input.datasetVersion);
  check(schema.workspaceId===projectId,'SEMANTIC_SOURCE_REQUIRED','公共数据库表请使用其数据库连接和表引用。');
  return {kind:'dataset',datasetId:input.datasetId,datasetVersion:schema.version};
}
const projectSource=source=>source.kind==='connection'?{kind:'connection',connectionId:source.connectionId}:{kind:'dataset',datasetId:source.datasetId};
async function matchingModels(service,projectId,source){
  const models=await service.shared.listModels(projectId),matches=[],warnings=[];
  // Read model lineage concurrently, with a small bound; no business query executes.
  for(let i=0;i<models.length;i+=8){
    const batch=await Promise.allSettled(models.slice(i,i+8).map(async m=>{
      if(source.kind==='dataset')return m.datasetId===source.datasetId&&m.datasetVersion===source.datasetVersion?m:null;
      const schema=await service.shared.getSchema(m.datasetId,m.datasetVersion);
      const origin=schema.source,table=origin?.table;
      const membership=origin?.logicalCandidate?candidateSourceMembership(origin.logicalCandidate,source):
        origin?.kind==='connection-import'&&table?.schema===source.schema&&table?.name===source.physicalTable?{role:'base',schema:source.schema,table:source.table,referenceKind:'physical-import'}:null;
      return origin?.connectionId===source.connectionId&&origin?.database===source.database&&origin?.connectionRevision===source.connectionRevision&&membership?{...m,sourceMatch:membership,snapshot:{capturedAt:origin.capturedAt??origin.executedAt??null,datasetId:m.datasetId,datasetVersion:m.datasetVersion,kind:origin.kind,live:false}}:null;
    }));
    batch.forEach((result,j)=>{if(result.status==='fulfilled'){if(result.value)matches.push(result.value);}else warnings.push({modelId:models[i+j].id,code:'MODEL_SOURCE_UNAVAILABLE',message:'此历史模型来源不可用，未把它判定为可复用。'});});
  }
  return {models:matches.map(m=>({...ref(m),...(m.snapshot?{snapshot:m.snapshot}:{}),...(m.sourceMatch?{sourceMatch:m.sourceMatch}:{})})),warnings};
}
async function verifiedSource(service,args,source,options){
  const document=await service.adapter.call('read',{projectId:args.projectId,documentId:args.documentId},options);
  const block=document.blocks?.find(b=>b.id===args.sourceBlockId);
  check(block&&['sql','python'].includes(block.language),'SEMANTIC_SOURCE_NOT_SHOWN','先在当前 Notebook 展示所选表，再准备模型。',{},409);
  if(source.kind==='connection'){
    check(block.language==='sql'&&block.dataSourceId===`platform:${args.projectId}:${source.connectionId}`,'SEMANTIC_SOURCE_MISMATCH','源表块必须使用所选数据库连接。',{},409);
    check(isSourcePreview(block.source,source),'SEMANTIC_SOURCE_MISMATCH','源表块须直接展示所选表字段（SELECT * 或字段列表），不能用其他表或聚合结果冒充源表预览。',{},409);
  }else{
    const code=String(block.source??'').replaceAll('\r\n','\n').trim();
    const outputName=block.outputName??block.dataframeName;
    check(typeof outputName==='string'&&[true,false].some(preview=>code===sharedDatasetInputCode({datasetId:source.datasetId,version:source.datasetVersion,dataframeName:outputName,preview})),'SEMANTIC_SOURCE_MISMATCH','源表块必须是此固定数据集版本的共享导入块。',{},409);
  }
  const outputs=await service.adapter.call('outputs.list',{projectId:args.projectId,documentId:args.documentId},options);
  const output=outputs.outputs?.find(o=>o.producerBlockId===block.id&&o.stale===false&&['sql-result','explicit-python'].includes(o.outputOwnershipHint));
  check(output,'SEMANTIC_SOURCE_NOT_SHOWN','源表块尚无有效的实际输出，先等待运行完成。',{},409);
  return {sourceBlockId:block.id,sourceOutputId:output.outputId,sourceRunId:output.runId,previewOnly:true};
}

export function isSourcePreview(sql,source){
  try{
    const statements=parse(sql),ast=statements[0],table=ast?.from?.[0];
    return statements.length===1&&ast.type==='select'&&ast.from?.length===1&&table.type==='table'&&!table.join&&table.name.schema===source.schema&&table.name.name===source.physicalTable&&!ast.groupBy&&!ast.distinct&&!ast.with&&!ast.where&&ast.columns?.length>0&&ast.columns.every(c=>c.expr?.type==='ref');
  }catch{
    // The PostgreSQL parser cannot parse Snowflake's three-part relation. For
    // a source preview accept only a fully qualified SELECT *, never free SQL.
    if(source.provider!=='snowflake')return false;
    const identifier='(?:"(?:[^"\\r\\n]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)';
    const match=String(sql).match(new RegExp(`^\\s*select\\s+\\*\\s+from\\s+(${identifier})\\.(${identifier})\\.(${identifier})(?:\\s+limit\\s+([1-9][0-9]{0,3}))?\\s*;?\\s*$`,'i'));
    const normalize=v=>v.startsWith('"')?v.slice(1,-1).replaceAll('""','"'):v.toUpperCase();
    return !!match&&normalize(match[1])===source.database&&normalize(match[2])===source.schema&&normalize(match[3])===source.physicalTable;
  }
}

/** Only the trusted main-agent adapter can create/complete a handoff. HTTP cannot claim that identity. */
export async function semanticHandoff(service,method,args,options){
  const store=service.semanticRequests;
  check(store&&service.shared,'SEMANTIC_BRIDGE_UNAVAILABLE','语义分析交接尚未配置。',{},503);
  check(args.sessionId,'SEMANTIC_SESSION_REQUIRED','语义交接必须属于当前分析会话。',{},403);
  if(method==='semantic.status'){
    const rows=args.requestId?[store.get(args.projectId,args.sessionId,args.requestId)]:store.list(args.projectId,args.sessionId,args.documentId);
    for(const row of rows)check(row.documentId===args.documentId,'SEMANTIC_SCOPE_MISMATCH','交接不属于当前 Notebook。',{},403);
    const observation=await observeDeliveryState(service,rows,args,options);
    const latest=args.requestId?[store.get(args.projectId,args.sessionId,args.requestId)]:store.list(args.projectId,args.sessionId,args.documentId);
    return {requests:latest.map(row=>{
      check(row.documentId===args.documentId,'SEMANTIC_SCOPE_MISMATCH','交接不属于当前 Notebook。',{},403);
      const value=brief(projectDeliveryStatus(row,observation));
      if(value.verificationState==='running')value.nextAction='observe_existing_run';
      else if(value.deliveryPassed)value.nextAction='reuse_verified_result';
      else if(value.models?.length&&(value.historicalDelivery||value.lastVerifiedDelivery||value.status==='published'))value.nextAction='read_document_and_outputs_then_resume';
      return value;
    })};
  }
  check(options.analysisAuthority===analysisWorkflowAuthority,'SEMANTIC_ROLE_FORBIDDEN','只有分析主 Agent 能调度模型交接；Notebook 专家只返回请求。',{},403);
  return store.exclusive(`${args.projectId}:${args.sessionId}`,async()=>{
    if(method==='semantic.prepare'){
      const started=Date.now(),source=await resolveSource(service,args.projectId,args.source),binding=projectSource(source);
      const semanticProjectId='smp_'+requestDigest([args.projectId,'analysis-models',binding]).slice(0,32);
      const existing=store.list(args.projectId,args.sessionId);
      check(existing.every(r=>r.semanticProjectId===semanticProjectId),'SEMANTIC_DATABASE_SCOPE_LOCKED','本分析会话已绑定其他数据库，请在新分析会话处理另一数据库。',{},403);
      const bodyDigest=requestDigest([args.documentId,args.request,args.source,args.sourceBlockId]);
      const repeated=existing.find(r=>r.operationId===args.operationId||r.sourceRebindings?.some(v=>v.operationId===args.operationId));
      if(repeated){
        const prior=repeated.operationId===args.operationId?repeated:repeated.sourceRebindings.find(v=>v.operationId===args.operationId);
        check(prior.bodyDigest===bodyDigest,'OPERATION_CONFLICT','同一 operationId 已用于不同交接。',{},409);return {...brief(repeated),reused:true};
      }
      const key=requestDigest([args.projectId,args.sessionId,args.documentId,source,args.request.trim()]);
      const duplicate=existing.find(r=>r.key===key);
      if(duplicate){
        if(duplicate.sourceBlockId===args.sourceBlockId)return {...brief(duplicate),reused:true};
        // A repaired source cell must be verified again, but already reviewed
        // models and the request's original operation identity remain valid.
        const evidence=await verifiedSource(service,args,source,options),at=now(),previousBlockId=duplicate.sourceBlockId;
        if(duplicate.delivery){
          if(duplicate.delivery.passed){duplicate.analysisRound=(duplicate.analysisRound??1)+1;duplicate.analysisStartedAt=new Date(started).toISOString();}
          duplicate.previousDelivery=duplicate.delivery;duplicate.delivery=null;
          delete duplicate.timings.deliveryElapsedMs;
        }
        Object.assign(duplicate,evidence,{updatedAt:at});
        duplicate.timings.sourceRebindMs=Date.now()-started;
        (duplicate.sourceRebindings??=[]).push({operationId:args.operationId,bodyDigest,previousBlockId,sourceBlockId:evidence.sourceBlockId,at});
        duplicate.events.push({stage:'source_rebound',at,previousBlockId,sourceBlockId:evidence.sourceBlockId});
        await store.save(duplicate);service.emit('semantic-handoff',{projectId:args.projectId,documentId:args.documentId,requestId:duplicate.requestId,status:duplicate.status});
        return {...brief(duplicate),reused:true,sourceRebound:true};
      }
      const evidence=await verifiedSource(service,args,source,options);
      const {models,warnings}=await matchingModels(service,args.projectId,source);
      const project=(await service.shared.listSemanticProjects(args.projectId)).find(p=>p.id===semanticProjectId);
      if(project)check(requestDigest(project.source)===requestDigest(binding),'SEMANTIC_SCOPE_MISMATCH','分析模型项目的绑定来源不一致。',{},403);
      else await service.shared.saveSemanticProject({workspaceId:args.projectId,id:semanticProjectId,name:source.kind==='connection'?`分析模型 · ${source.connectionId}`:`分析模型 · ${source.datasetId}`,description:'分析工作流创建的新模型；既有模型不会被自动修改。',source:binding});
      const row={requestId:'amr_'+key.slice(0,32),key,bodyDigest,operationId:args.operationId,projectId:args.projectId,ownerSessionId:args.sessionId,documentId:args.documentId,semanticProjectId,request:args.request,source,...evidence,models,warnings,status:models.length?'model_available':'needs_model',createdAt:now(),updatedAt:now(),timings:{prepareMs:Date.now()-started},events:[{stage:'source_verified',at:now()},{stage:models.length?'models_reused':'model_requested',at:now()}]};
      await store.save(row);service.emit('semantic-handoff',{projectId:args.projectId,documentId:args.documentId,requestId:row.requestId,status:row.status});return brief(row);
    }
    const row=store.get(args.projectId,args.sessionId,args.requestId);
    check(row.documentId===args.documentId,'SEMANTIC_SCOPE_MISMATCH','交接不属于当前 Notebook。',{},403);
    check(!row.runId||row.runId===args.runId,'SEMANTIC_RUN_MISMATCH','此交接已固定到另一个建模任务。',{},409);
    if(row.status==='published')return {...brief(row),reused:true};
    const input={workspaceId:args.projectId,semanticProjectId:row.semanticProjectId,runId:args.runId};
    let run=await service.shared.semanticWorkflow({...input,action:'status'},options);
    check(run.ownerSessionId===row.ownerSessionId&&!run.publishTarget?.modelId&&!run.baseModelRef,'SEMANTIC_NEW_MODEL_ONLY','自动分析仅能创建本次会话的新模型，修改既有模型需要工作台授权。',{},403);
    check(typeof run.originalRequest==='string'&&run.originalRequest.trim()===row.request.trim(),'SEMANTIC_REQUEST_MISMATCH','建模任务必须绑定此次原始分析问题，不能用同表的另一任务代替。',{},409);
    const source=row.source;
    if(source.kind==='connection')check(run.connectionId===source.connectionId&&run.source?.database===source.database&&run.source?.connectionRevision===source.connectionRevision&&candidateSourceMembership(run.candidate,source),'SEMANTIC_SOURCE_MISMATCH','候选必须使用本次数据库版本，且所选表须为事实表或已验证关联图中的表。',{},403);
    else check(run.source?.datasetId===source.datasetId&&run.source?.datasetVersion===source.datasetVersion,'SEMANTIC_SOURCE_MISMATCH','候选数据版本与分析输入不一致。',{},403);
    row.runId=run.id;row.updatedAt=now();await store.save(row);
    if(run.status==='publishing'){row.status='publishing';await store.save(row);return {...brief(row),nextAction:'read_workflow_status_then_complete_same_request'};}
    if(run.status!=='published'){
      requirePublicationReady(run);
      const began=Date.now();
      run=await service.shared.semanticAnalysisPublish({...input,action:'publish',expectedRevision:run.revision,operationId:`analysis-publish:${row.requestId}`,confirmation:publicationBinding(run)},{ownerSessionId:row.ownerSessionId,requestId:row.requestId,source:row.source,signal:options.signal});
      row.timings.publishSubmitMs=Date.now()-began;
      // Persistent backend work is polled by ID, never submitted again on a lost response.
      const deadline=Date.now()+25000;
      while(run.status==='publishing'&&Date.now()<deadline){await new Promise(resolve=>setTimeout(resolve,250));run=await service.shared.semanticWorkflow({...input,action:'status'},options);}
      if(run.status!=='published'){row.status=run.status==='publishing'?'publishing':'failed';row.error=run.error??null;await store.save(row);return {...brief(row),nextAction:'read_workflow_status_then_complete_same_request'};}
    }
    check(run.modelRef?.id&&Number.isInteger(run.modelRef.version),'SEMANTIC_PUBLICATION_UNVERIFIED','发布尚无真实模型回执。',{},409);
    const model=await service.shared.getModel(args.projectId,run.modelRef.id,run.modelRef.version);
    row.modelRef=ref(model);row.models=[row.modelRef];row.status='published';row.updatedAt=now();row.timings.semanticMs=Date.now()-Date.parse(row.createdAt);row.events.push({stage:'model_verified',at:now(),runId:run.id,modelId:model.id,modelVersion:model.version});await store.save(row);
    service.emit('semantic-handoff',{projectId:args.projectId,documentId:args.documentId,requestId:row.requestId,status:row.status});return brief(row);
  });
}
