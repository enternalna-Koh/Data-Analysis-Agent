import {readJsonBody} from '../../data-platform/service/http-body.mjs';
import {requireSemantic} from './context.mjs';
import {publicationBinding,requirePublicationReady} from '../../data-platform/semantic/publication.mjs';
import {modelYaml} from '../../data-platform/models/yaml.mjs';

/** Registered only as an authenticated UI endpoint, never as an Agent tool. */
export function createPublicationHttp({reject,scopeForHeader,readSessionHeader,contexts,adapter}) {
  return async(req,res)=>{
    const reply=(status,value)=>{res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify(value));};
    const rejected=reject(req);if(rejected)return reply(rejected,{ok:false,error:{code:'UNAUTHORIZED',message:'请通过当前网站访问。'}});
    try{
      requireSemantic(req.method==='POST','仅支持 POST。','METHOD_NOT_ALLOWED',405);
      const body=await readJsonBody(req,12000),header=await readSessionHeader(body.sessionId);
      const scope=await scopeForHeader(header);
      requireSemantic(scope.workspaceId===body.workspaceId&&scope.semanticProjectId===body.semanticProjectId,'发布确认不属于当前项目。');
      const input={workspaceId:scope.workspaceId,semanticProjectId:scope.semanticProjectId,runId:body.runId};
      const run=await adapter.semanticWorkflow({...input,action:'status'});
      requireSemantic(run.ownerSessionId===scope.ownerSessionId,'请从此任务的主会话确认发布。','SEMANTIC_OWNER_MISMATCH',403);
      if(body.action==='prepare'){
        requirePublicationReady(run);
        const target=run.publishTarget?.modelId?await adapter.getModel(scope.workspaceId,run.publishTarget.modelId):null;
        const context=contexts.read(scope);
        contexts.guard(scope,{modelId:target?.id,createNew:!target,publicationRunId:run.id,contextToken:context?.contextToken});
        requireSemantic(!target||target.version===run.publishTarget.expectedVersion,'模型已有新版本，请重新建模并审核。','MODEL_VERSION_CONFLICT');
        return reply(200,{ok:true,value:{run,confirmation:publicationBinding(run),contextToken:context?.contextToken??null,beforeYaml:target?modelYaml(target):'',targetVersion:target?.version??null}});
      }
      requireSemantic(body.action==='confirm'&&body.confirmed===true,'请明确确认当前版本发布。','SEMANTIC_USER_CONFIRMATION_REQUIRED');
      contexts.guard(scope,{modelId:run.publishTarget?.modelId,createNew:!run.publishTarget?.modelId,publicationRunId:run.id,contextToken:body.contextToken});
      const value=await adapter.semanticUserPublish({...input,action:'publish',expectedRevision:body.expectedRevision,operationId:body.operationId,confirmation:body.confirmation},{ownerSessionId:scope.ownerSessionId});
      return reply(200,{ok:true,value});
    }catch(error){return reply(error.status??400,{ok:false,error:{code:error.code??'SEMANTIC_PUBLICATION_ERROR',message:error.message}});}
  };
}
