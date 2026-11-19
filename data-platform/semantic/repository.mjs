import { randomUUID } from 'node:crypto';
import { check,digest } from './definition.mjs';
import {workflowYaml} from './yaml.mjs';
import {evidencePreview} from './evidence.mjs';

export const publicRun=run=>{const {catalog,snapshot,sql,...safe}=run;return {...safe,
  evidence:(run.evidence??[]).map(evidencePreview),analysisEvidence:(run.analysisEvidence??[]).map(evidencePreview),
  evidenceRead:{tool:'semantic_read_workflow',arguments:{runId:run.id},parameters:'增加 evidenceId、offset 和 limit（1–1000）读取已保存证据页；queryJobId 仅为血缘，不作为输入。',scope:'query-result',note:'evidence.rows 只是最多 5 行预览。preview.truncated 与查询本身 truncated 不同；读取缓存页不会重跑 SQL。'},
  yaml:workflowYaml(run),analysisHash:run.analysisReport?.analysisHash??null,reviewRequired:run.status==='published'?run.reviewRequired===true:true,legacy:!run.workflowVersion,...(sql?{sql}: {})};};
export const summary=run=>({id:run.id,ownerSessionId:run.ownerSessionId,workspaceId:run.workspaceId,semanticProjectId:run.semanticProjectId,connectionId:run.connectionId,revision:run.revision,status:run.status,kind:run.kind??'remote',candidateName:run.candidate?.name??null,
  validation:run.validation?{passed:run.validation.passed,checksPassed:run.validation.checksPassed,checksTotal:run.validation.checksTotal,validatedAt:run.validation.validatedAt}:null,
  validationDigest:run.validationDigest??null,analysisHash:run.analysisReport?.analysisHash??null,reviewRequired:run.status==='published'?run.reviewRequired===true:true,legacy:!run.workflowVersion,
  analysisReport:run.analysisReport?{analysisHash:run.analysisReport.analysisHash,actor:run.analysisReport.actor,createdAt:run.analysisReport.createdAt,report:{summary:run.analysisReport.report.summary.slice(0,300)}}:null,
  review:run.review?{decision:run.review.decision,summary:run.review.summary.slice(0,300),actor:run.review.actor,reviewedAt:run.review.reviewedAt,candidateHash:run.review.candidateHash,validationDigest:run.review.validationDigest,analysisHash:run.review.analysisHash}:null,
  actors:run.actors??{},publishTarget:run.publishTarget??null,modelRef:run.modelRef??null,error:run.error??null,createdAt:run.createdAt,updatedAt:run.updatedAt});

/** PostgreSQL is the durable workflow checkpoint store, not agent conversation memory. */
export class SemanticRunRepository {
  constructor(pool){this.pool=pool;}
  async migrate(){await this.pool.query(`
    create table if not exists catalog.semantic_runs(id text primary key,workspace_id text not null,semantic_project_id text not null references catalog.semantic_projects(id),revision integer not null,state jsonb not null,updated_at timestamptz not null default now());
    create index if not exists semantic_runs_scope on catalog.semantic_runs(workspace_id,semantic_project_id,updated_at desc);
    create table if not exists catalog.semantic_run_versions(run_id text not null references catalog.semantic_runs(id),revision integer not null,state jsonb not null,created_at timestamptz not null default now(),primary key(run_id,revision));
    create table if not exists catalog.semantic_workflow_operations(workspace_id text not null,operation_id text not null,request_hash text not null,run_id text not null references catalog.semantic_runs(id),primary key(workspace_id,operation_id));
  `);}
  async list(workspaceId,semanticProjectId,{includeSource=false}={}){return (await this.pool.query('select state from catalog.semantic_runs where workspace_id=$1 and semantic_project_id=$2 order by updated_at desc,id desc limit 50',[workspaceId,semanticProjectId])).rows.map(r=>({...summary(r.state),...(includeSource?{source:r.state.source}:{})}));}
  async history(workspaceId,semanticProjectId,id){
    await this.get(workspaceId,semanticProjectId,id);
    return (await this.pool.query('select state from catalog.semantic_run_versions where run_id=$1 order by revision desc limit 30',[id])).rows.map(({state})=>({revision:state.revision,status:state.status,updatedAt:state.updatedAt,candidateHash:state.candidateHash,yaml:workflowYaml(state)}));
  }
  async get(workspaceId,semanticProjectId,id,db=this.pool){
    check(/^sem_[a-f0-9]{32}$/.test(id),'无效的语义建模任务 ID。');
    const row=(await db.query('select state from catalog.semantic_runs where workspace_id=$1 and semantic_project_id=$2 and id=$3',[workspaceId,semanticProjectId,id])).rows[0];
    check(row,'语义建模任务不存在或不属于当前项目。','SEMANTIC_RUN_NOT_FOUND',404);return row.state;
  }
  async commit(db,run,creating=false){
    run.updatedAt=new Date().toISOString();run.revision=creating?1:run.revision+1;
    if(creating)await db.query('insert into catalog.semantic_runs(id,workspace_id,semantic_project_id,revision,state) values($1,$2,$3,$4,$5)',[run.id,run.workspaceId,run.semanticProjectId,run.revision,JSON.stringify(run)]);
    else await db.query('update catalog.semantic_runs set revision=$2,state=$3,updated_at=now() where id=$1',[run.id,run.revision,JSON.stringify(run)]);
    // Immutable logical/evidence history deliberately excludes bulky captured rows.
    await db.query('insert into catalog.semantic_run_versions(run_id,revision,state) values($1,$2,$3)',[run.id,run.revision,JSON.stringify(publicRun(run))]);
    return run;
  }
  async mutate(input,change){
    check(typeof input.operationId==='string'&&input.operationId.length>0&&input.operationId.length<=160,'写入需要 operationId。');
    const hash=digest(input),db=await this.pool.connect();let result;
    try{
      await db.query('begin');await db.query('select pg_advisory_xact_lock(hashtextextended($1,0))',[`semantic-operation:${input.workspaceId}:${input.operationId}`]);
      const prior=(await db.query('select * from catalog.semantic_workflow_operations where workspace_id=$1 and operation_id=$2',[input.workspaceId,input.operationId])).rows[0];
      if(prior){check(prior.request_hash===hash,'同一 operationId 已用于其他内容。','OPERATION_CONFLICT',409);result={run:await this.get(input.workspaceId,input.semanticProjectId,prior.run_id,db),replayed:true};}
      else{
        let run;
        if(input.runId){
          await db.query('select id from catalog.semantic_runs where id=$1 for update',[input.runId]);
          run=await this.get(input.workspaceId,input.semanticProjectId,input.runId,db);
          check(Number.isInteger(input.expectedRevision)&&input.expectedRevision===run.revision,'语义任务已更新，请读取最新 revision 后重试。','SEMANTIC_VERSION_CONFLICT',409);
        }else run={id:`sem_${randomUUID().replaceAll('-','')}`,workspaceId:input.workspaceId,semanticProjectId:input.semanticProjectId,createdAt:new Date().toISOString(),revision:0};
        run=await change(run);
        await this.commit(db,run,!input.runId);
        await db.query('insert into catalog.semantic_workflow_operations(workspace_id,operation_id,request_hash,run_id) values($1,$2,$3,$4)',[input.workspaceId,input.operationId,hash,run.id]);
        result={run,replayed:false};
      }
      await db.query('commit');return result;
    }catch(error){await db.query('rollback');throw error;}finally{db.release();}
  }
  async checkpoint(runId,change){
    const db=await this.pool.connect();
    try{await db.query('begin');const row=(await db.query('select state from catalog.semantic_runs where id=$1 for update',[runId])).rows[0];check(row,'语义任务不存在。');const run=await change(row.state);await this.commit(db,run);await db.query('commit');return run;}
    catch(error){await db.query('rollback');throw error;}finally{db.release();}
  }
  async recover(){
    const rows=(await this.pool.query("select id from catalog.semantic_runs where state->>'status' in ('validating','querying','publishing')")).rows;
    for(const row of rows)await this.checkpoint(row.id,run=>({...run,status:'interrupted',error:{code:'SERVICE_RESTARTED',message:'服务重启中断了工作流；可重新验证并重试发布。'}}));
    return rows.length;
  }
}
