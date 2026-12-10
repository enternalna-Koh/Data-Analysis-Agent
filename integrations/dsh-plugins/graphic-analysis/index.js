import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { AnalysisService } from '../../../../../graphic-analysis/service/analysis-service.mjs';
import { FileService } from '../../../../../graphic-analysis/service/file-service.mjs';
import { AlarmReportService } from '../../../../../graphic-analysis/service/alarm-report-service.mjs';
import { SemrushService } from '../../../../../graphic-analysis/service/semrush-service.mjs';
import { QuantService } from '../../../../../graphic-analysis/service/quant-service.mjs';
import { createReportGateway } from '../../../../../graphic-analysis/service/report-gateway.mjs';
import { resolveReportOrigin } from '../../../../../graphic-analysis/dsh-adapter/report-links.mjs';
import { createHttpAdapter } from '../../../../../graphic-analysis/service/http.mjs';
import engine from '../../../../../graphic-analysis/dist/engine.cjs';
import { createAnalysisTools } from './tools.js';
import { WebSocketServer } from 'ws';
import { createEventAdapter } from '../../../../../graphic-analysis/service/events.mjs';
import { analysisContext } from '../../../../../graphic-analysis/dsh-adapter/context.mjs';
import { renderContractGuide } from '../../../../../analysis-contracts/guide.mjs';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { renderSkillContent } from '@deepseek-ai/dsh-skill';
import { installBriefer } from '../../../../../integrations/dsh-plugins/briefer-analysis/index.mjs';
import { createGwDataAdapter } from '../../../../../data-platform/adapters/gw.mjs';
import { createSharedFileBridge } from '../../../../../data-platform/integration/file-bridge.mjs';
import { registerAnalysisDataset } from '../../../../../data-platform/integration/analysis-dataset.mjs';
import { createSharedDataHttp } from '../../../../../data-platform/integration/http.mjs';
import { createModelConversation } from '../../../../../graphic-analysis/dsh-adapter/model-conversations.mjs';
import { installSemanticModeling } from '../semantic-modeling/index.mjs';
import { createSessionAttachmentResolver } from '../../../../../graphic-analysis/dsh-adapter/session-attachments.mjs';
import { createProjectAttachments } from '../../../../../graphic-analysis/dsh-adapter/project-attachments.mjs';
import { createAttachmentLifecycle } from '../../../../../graphic-analysis/dsh-adapter/attachment-lifecycle.mjs';
import { z } from 'zod';

export const name = 'graphic-analysis';
export const inject = ['webServer', 'connection', 'tools', 'skills', 'sessions', 'sessionPersistence', 'sessionController', 'sessionProjections', 'sessionQuery', 'workspaceController', 'attachments', 'agents'];

/** Composition only: DSH tools depend on gateway, not on Graphic Walker internals. */
export async function apply(ctx) {
  const directory = dirname(fileURLToPath(import.meta.url));
  const root = resolve(directory, '../../../../..');
  const service = new AnalysisService({ directory: process.env.DSH_ANALYSIS_DATA_DIR || join(root, '.runtime/analysis-data'), engine });
  await service.initialize(root);
  if(process.env.DSH_SEMANTIC_CONTEXT_PREVIEW==='1'&&process.env.DSH_SEMANTIC_TEST_WORKSPACE)await service.ensureProject(process.env.DSH_SEMANTIC_TEST_WORKSPACE);
  const files = new FileService({ analysis: service });
  ctx.effect(() => () => files.dispose(), 'graphic-analysis: file workers and temporary files');
  const shared = createGwDataAdapter({baseUrl:process.env.DATA_PLATFORM_API_URL||'http://127.0.0.1:8096'});
  const sharedFiles = createSharedFileBridge({ files, analysis:service, shared });
  const reportService = new AlarmReportService({shared,directory:process.env.DSH_REPORT_DATA_DIR||join(process.env.DSH_ANALYSIS_DATA_DIR||join(root,'.runtime/analysis-data'),'reports')});
  ctx.effect(()=>()=>reportService.dispose?.(),'graphic-analysis: report workers');
  const reports = createReportGateway({reports:reportService,analysis:service,shared});
  const semrush = new SemrushService({shared,analysis:service});
  ctx.effect(()=>()=>semrush.dispose(),'graphic-analysis: Semrush workers');
  const quant = new QuantService({shared,analysis:service});
  ctx.effect(()=>()=>quant.dispose(),'graphic-analysis: Quant workers');
  const gateway = { reports, semrush, quant, files:sharedFiles, project: cwd => service.ensureProject(cwd), call: (method, args, options) => service.call(method, args, options) };
  gateway.reportOrigin=()=>resolveReportOrigin({publicOrigin:process.env.DSH_PUBLIC_ORIGIN,host:ctx.webServer.host,port:ctx.webServer.port});
  const resolver = createSessionAttachmentResolver({attachments:ctx.attachments,sessions:ctx.sessions,sessionController:ctx.sessionController,subagents:ctx.get('subagents')});
  const projectAttachments = createProjectAttachments({resolver,project:gateway.project,files:sharedFiles});
  const attachmentLifecycle = createAttachmentLifecycle(ctx,{sync:(session,options)=>projectAttachments.sync(session,options)});
  ctx.on('session/flush',session=>attachmentLifecycle.ensure(session));
  ctx.effect(()=>()=>attachmentLifecycle.dispose(),'graphic-analysis: attachment ingestion');
  gateway.attachments = projectAttachments;
  gateway.beforeTool = async exec => {
    const session = exec?.agent?.session;
    if (!session) return;
    await attachmentLifecycle.ensure(session);
    await projectAttachments.sync(session,{signal:exec.signal});
  };
  // Stateless computation port; Notebook owns scope, fixed inputs and persistence.
  gateway.notebookCharts=Object.freeze(Object.fromEntries(['createChart','readHistory','validateHistory','query','chartData','createPivot','describePivot','pivotData'].map(name=>[name,(...args)=>service.engine[name](...args)])));
  gateway.context = (cwd, sessionId) => analysisContext(service, cwd, sessionId);
  const {semanticRequests}=await installSemanticModeling(ctx, { root, adapter:shared, project:gateway.project, defineTool });
  await installBriefer(ctx, { root, gateway, defineTool, WebSocketServer, renderSkillContent, semanticRequests, z });
  const http = createHttpAdapter({ service, files:sharedFiles, reports, semrush, quant, assets: join(root, 'graphic-analysis/dist/browser'), reject: req => ctx.connection.requestRejection(req),
    onImport:async(args,value)=>({...value,shared:await registerAnalysisDataset({analysis:service,shared,projectId:args.projectId,datasetId:value.datasetId,datasetVersion:value.datasetVersion})}) });
  const createModelSession=createModelConversation({adapter:shared,readWorkspace:id=>service.read(id),resolveWorkspace:async path=>(await ctx.workspaceController.create({path})).workspace,createSession:input=>ctx.sessionController.create(input),agentPreset:process.env.DSH_SEMANTIC_CONTEXT_PREVIEW==='1'?'semantic-modeling-agent':'semantic-coordinator'});
  const sharedHttp = createSharedDataHttp({adapter:shared,reject:req=>ctx.connection.requestRejection(req),createModelSession});
  const events = createEventAdapter({ service, WebSocketServer, reject: req => ctx.connection.requestRejection(req) });
  ctx.effect(() => ctx.webServer.registerUpgrade({ path: '/api/analysis/v1/events', handler: events.upgrade }), 'graphic-analysis: authenticated events');
  ctx.effect(() => () => events.dispose(), 'graphic-analysis: event socket cleanup');
  ctx.effect(() => ctx.webServer.register({ kind:'prefix', path:'/api/analysis/v1', handler: http.api }), 'graphic-analysis: authenticated API');
  ctx.effect(() => ctx.webServer.register({ kind:'prefix', path:'/api/analysis/v1/shared', handler: sharedHttp }), 'graphic-analysis: shared data proxy');
  ctx.effect(() => ctx.webServer.register({ kind:'prefix', path:'/features/graphic-analysis', handler: http.asset }), 'graphic-analysis: editor resources');
  ctx.effect(() => () => http.dispose(), 'graphic-analysis: event cleanup');
  for (const tool of createAnalysisTools(gateway, root)) ctx.tools.register(tool);
  ctx.skills.register({ name:'graphic-analysis', description:'在 DSH 内通过 analysis_* 工具预览和导入 Excel/CSV/JSON、查询数据、导出 Excel 和编辑 Graphic Walker 图表；遵守共享参数契约、草稿保护及版本检查。', content:(await readFile(join(directory, 'skill.md'), 'utf8')) + renderContractGuide(), source:'bundled', resourceBase:{ kind:'directory', path:directory } });
}
