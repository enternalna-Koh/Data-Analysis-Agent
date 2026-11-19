import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {HarnessError} from '@deepseek-ai/dsh-llm';
import {createSemanticTools} from '../../../../../semantic-modeling/dsh-adapter/tools.mjs';
import {createSemanticScope,createEditorContexts,createEditorContextHttp,createNativeSessionHeaderReader} from '../../../../../semantic-modeling/dsh-adapter/context.mjs';
import {createPublicationHttp} from '../../../../../semantic-modeling/dsh-adapter/publication.mjs';
import {createModelingContextTool} from '../../../../../semantic-modeling/dsh-adapter/modeling-context.mjs';
import {createBuilderTools} from '../../../../../semantic-modeling/dsh-adapter/builder-tools.mjs';
import {createBuilderDraftStore,createBuilderDraftHttp} from '../../../../../semantic-modeling/dsh-adapter/builder-drafts.mjs';
import {SemanticRequests} from '../../../../../briefer-integration/service/semantic-requests.mjs';

/** Native DSH composition only; modeling and persistence remain behind data-platform APIs. */
export async function installSemanticModeling(ctx,{root,adapter,project,defineTool}){
  const readSessionHeader=createNativeSessionHeaderReader({sessions:ctx.sessions,sessionPersistence:ctx.sessionPersistence,sessionProjections:ctx.sessionProjections,sessionQuery:ctx.sessionQuery});
  const semanticRequests=new SemanticRequests(join(process.env.DSH_ANALYSIS_DATA_DIR??join(root,'.runtime'),'briefer/semantic-requests.json'));
  await semanticRequests.initialize();
  const scopeForHeader=createSemanticScope({adapter,project,readSessionHeader,resolveAnalysisScope:input=>semanticRequests.resolveScope({...input,readSessionHeader})});
  const contexts=createEditorContexts();
  if(process.env.DSH_SEMANTIC_CONTEXT_PREVIEW==='1'){
    const store=createBuilderDraftStore(join(process.env.DSH_ANALYSIS_DATA_DIR??join(root,'.runtime/semantic-agent-analysis-data'),'model-builder-drafts.json'));
    const options={adapter,contexts,scopeForHeader,defineTool,HarnessError,store};
    ctx.tools.register(createModelingContextTool(options));
    for(const tool of createBuilderTools(options))ctx.tools.register(tool);
    ctx.effect(()=>ctx.webServer.register({kind:'prefix',path:'/api/analysis/v1/semantic/builder-drafts',handler:createBuilderDraftHttp({store,adapter,reject:req=>ctx.connection.requestRejection(req)})}),'semantic-model-builder: authenticated drafts');
  }
  const handler=createEditorContextHttp({adapter,contexts,scopeForHeader,readSessionHeader,reject:req=>ctx.connection.requestRejection(req)});
  ctx.effect(()=>ctx.webServer.register({kind:'prefix',path:'/api/analysis/v1/semantic/editor-context',handler}),'semantic-modeling: authenticated editor context');
  const publication=createPublicationHttp({adapter,contexts,scopeForHeader,readSessionHeader,reject:req=>ctx.connection.requestRejection(req)});
  ctx.effect(()=>ctx.webServer.register({kind:'prefix',path:'/api/analysis/v1/semantic/publication',handler:publication}),'semantic-modeling: user-confirmed publication');
  ctx.effect(()=>()=>contexts.dispose(),'semantic-modeling: context cleanup');
  for(const tool of createSemanticTools({adapter,scopeForHeader,contexts,defineTool,HarnessError}))ctx.tools.register(tool);
  const skillDirectory=join(root,'integrations/dsh-plugins/semantic-modeling');
  for(const [name,file,description] of [
    ['semantic-team','team.md','主 Agent 使用原生委派组织分析、建模、独立审核与审核后由用户确认发布，读取真实持久化产物。'],
    ['semantic-analysis','analysis.md','分析 Agent 发现真实结构、创建一次任务并持久化原始需求、口径、假设和证据报告。'],
    ['semantic-modeling','skill.md','建模 Agent 基于分析报告暂存候选与现有模型修订，验证后交独立审核，审核通过后等待用户在工作台确认发布。'],
    ['semantic-review','review.md','审核 Agent 独立检查原始需求、候选与验证证据，记录绑定哈希和版本的审核意见。']
  ])ctx.skills.register({name,description,content:await readFile(join(skillDirectory,file),'utf8'),source:'bundled',resourceBase:{kind:'directory',path:skillDirectory}});
  return {semanticRequests};
}
