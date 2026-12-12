import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { BrieferClient } from '../../../briefer-integration/adapter/client.mjs';
import { BrieferService } from '../../../briefer-integration/service/index.mjs';
import { NotebookAIService } from '../../../briefer-integration/service/notebook-ai.mjs';
import { createBrieferHttp } from '../../../briefer-integration/service/http.mjs';
import { createBrieferTools } from '../../../briefer-integration/dsh-adapter/tools.mjs';
import { createBrieferEvents } from '../../../briefer-integration/service/events.mjs';
import { createBrieferDataAdapter } from '../../../data-platform/adapters/briefer.mjs';
import { registerNotebookSkills, readNotebookSkills } from '../../../briefer-integration/dsh-adapter/skills.mjs';
import { installNotebookSkillGuard } from '../../../briefer-integration/dsh-adapter/skill-guard.mjs';
import {createNotebookSessionResolver} from '../../../briefer-integration/dsh-adapter/session-owner.mjs';
import {createSessionLifecycleGuard} from '../../../briefer-integration/dsh-adapter/session-lifecycle.mjs';
import {createAnalysisTurnProjection,createAnalysisTurnResolver} from '../../../briefer-integration/dsh-adapter/analysis-turn.mjs';
import {createAnalysisStageIdentity} from '../../../briefer-integration/dsh-adapter/analysis-stage-identity.mjs';

/** Composition invoked by the host; the integration receives only the analysis gateway. */
export async function installBriefer(ctx,{root,gateway,defineTool,WebSocketServer,renderSkillContent,semanticRequests,z}) {
  const config=JSON.parse(await readFile(join(root,'.runtime/briefer/config.json'),'utf8').catch(e=>{if(e.code==='ENOENT')return 'null';throw e;}));
  const testRoot=process.env.DSH_ANALYSIS_DATA_DIR?resolve(process.env.DSH_ANALYSIS_DATA_DIR):null;
  const namespace=testRoot?`dsh-gw-test:${testRoot.toLowerCase()}`:'dsh-gw-site-v1';
  const shared=createBrieferDataAdapter({baseUrl:process.env.DATA_PLATFORM_API_URL||'http://127.0.0.1:8096'});
  const sessionOwner=createNotebookSessionResolver(ctx);
  ctx.sessionProjections.register(createAnalysisTurnProjection(z));
  const analysisTurn=createAnalysisTurnResolver(ctx,sessionOwner);
  const notebookAi=new NotebookAIService({configPath:testRoot?join(testRoot,'briefer/notebook-ai.json'):join(root,'.runtime/briefer/notebook-ai.json'),llmHost:{getLlm:()=>ctx.get?.('llm'),getCredentials:()=>ctx.get?.('credentials'),getDefaultModel:()=>ctx.get?.('agentDefaultModel'),getSettings:()=>ctx.get?.('settings')}});
  const service=new BrieferService({adapter:new BrieferClient(config,fetch,namespace),shared,analysis:gateway,sessionOwner,analysisTurn,analysisStageIdentity:createAnalysisStageIdentity(ctx,sessionOwner),semanticRequests,sessionLifecycleGuard:createSessionLifecycleGuard(ctx,sessionOwner),notebookAi,draftPath:testRoot?join(testRoot,'briefer/drafts.json'):join(root,'.runtime/briefer/drafts.json')});
  await service.initialize();
  const http=createBrieferHttp({service,reject:req=>ctx.connection.requestRejection(req),assets:join(root,'briefer-integration/dist')});
  const events=createBrieferEvents({service,reject:req=>ctx.connection.requestRejection(req),WebSocketServer});
  ctx.effect(()=>ctx.webServer.registerUpgrade({path:'/api/briefer/v1/events',handler:events.upgrade}),'Briefer event socket');
  ctx.effect(()=>ctx.webServer.register({kind:'prefix',path:'/api/briefer/v1',handler:http.handle}),'Briefer application API');
  ctx.effect(()=>()=>{http.dispose();events.dispose();service.dispose();},'Briefer lifecycle');
  for(const tool of createBrieferTools({service,project:gateway.project,defaultWorkspace:root,defineTool,beforeTool:gateway.beforeTool}))ctx.tools.register(tool);
  await registerNotebookSkills(ctx,{root});
  installNotebookSkillGuard(ctx,{definitions:await readNotebookSkills(root),renderSkillContent});
}
