import { fileToolDefinitions, fileOptionsParameter, prepareFileTool } from './file-tools.mjs';
import { toolkitToolDefinitions } from './toolkit-tools.mjs';
import { validateToolkit } from '../../analysis-contracts/toolkit.mjs';
import { check, failure } from '../../analysis-contracts/index.mjs';
import { payloadSchemas, validatePayload } from '../../analysis-contracts/operations.mjs';
import { toDshSchema } from '../../analysis-contracts/schema.mjs';
import { finalizeAnalysisError } from './tool-errors.mjs';
import { modelState } from './model-state.mjs';
import { agentReportLinks,resolveReportOrigin } from './report-links.mjs';
import { validateSemrushTrade } from '../../analysis-contracts/semrush-trade.mjs';
import { validateQuantResearch } from '../../analysis-contracts/quant-research.mjs';
import {
  validateQuantDsl,
  validateQuantExperimentQuery,
  validateQuantJobStatus,
  validateQuantLakeStatus,
  validateQuantPaperAction,
  validateQuantSyncUniverse,
} from '../../analysis-contracts/quant-v2.mjs';
import { executionSessionHeader } from '../../integrations/native-agent-identity.mjs';

const quantResearcherMethods = new Set([
  'quant.profile', 'quant.analyze', 'quant.export',
  'quant.sync_universe', 'quant.lake_status', 'quant.validate_dsl', 'quant.job_status',
]);
const quantCriticMethods = new Set([
  'quant.profile', 'quant.lake_status', 'quant.validate_dsl', 'quant.job_status',
]);
const quantReadExperimentActions = new Set(['list', 'get', 'check_duplicate']);
const quantCriticExperimentActions = new Set(['list', 'get', 'check_duplicate', 'record_review']);
const quantReadPaperActions = new Set(['status', 'signals']);

const quantSubagentForbiddenTools = [
  'quant_research',
  'quant_critic',
  'notebook_workflow',
  'briefer_analyze',
  'gw_visualize',
  'semantic_analyze',
  'semantic_build',
  'semantic_review',
  'ask_user_question',
  'analysis_create_chart',
  'analysis_update_chart',
  'analysis_import',
  'analysis_export',
  'briefer_write_block',
  'semantic_discover',
];
const quantResearcherExclusiveTools = [
  'analysis_quant_analyze',
  'analysis_quant_export',
  'analysis_quant_sync_universe',
];
const quantCriticRequiredTools = [
  'analysis_quant_profile',
  'analysis_quant_lake_status',
  'analysis_quant_validate_dsl',
  'analysis_quant_job_status',
  'analysis_quant_experiments',
  'analysis_quant_paper',
];

/** Resolve trusted quant role from host-owned session header and (for native spawn children) host-enforced toolFilter scope. */
export function resolveQuantRole(exec) {
  const header = executionSessionHeader(exec);
  const agent = exec?.agent;
  const registry = agent?.ctx?.tools;
  if (!header) return null;

  if (header.origin === 'subagent') {
    // Official DSH spawn inherits the parent preset ('data-analyst') with depth=1 and host-owned toolFilter.allow.
    // Unfiltered subagents or non-quant delegations are strictly rejected.
    if (
      header.agentPreset !== 'data-analyst'
      || !header.parentSession
      || header.delegationDepth !== 1
      || typeof registry?.get !== 'function'
    ) {
      return null;
    }
    const has = name => Boolean(registry.get(name, agent));
    if (quantSubagentForbiddenTools.some(has)) return null;
    if (!quantCriticRequiredTools.every(has)) return null;
    const hasResearcherWriteTools = quantResearcherExclusiveTools.every(has);
    const hasAnyResearcherWriteTool = quantResearcherExclusiveTools.some(has);
    if (hasResearcherWriteTools) return 'quant-researcher';
    if (!hasAnyResearcherWriteTool && !has('analysis_preview_file')) return 'quant-critic';
    return null;
  }

  if (header.parentSession) return null;
  if (header.agentPreset === 'data-analyst') return 'data-analyst';
  if (header.agentPreset === 'quant-researcher') return 'quant-researcher';
  if (header.agentPreset === 'quant-critic') return 'quant-critic';
  return null;
}

function assertQuantRoleAllowed(exec, method, args) {
  const header = executionSessionHeader(exec);
  const role = resolveQuantRole(exec);

  if (role === 'data-analyst') {
    check(
      !(method === 'quant.experiments' && args?.action === 'record_review'),
      'QUANT_ROLE_FORBIDDEN',
      '主 Agent 禁止代替独立红队 quant-critic 写入审查结论（record_review）。',
      { role: 'data-analyst', method, action: args?.action ?? null },
      403,
    );
    return;
  }

  if (role === 'quant-researcher') {
    const allowed = quantResearcherMethods.has(method)
      || (method === 'quant.experiments' && quantReadExperimentActions.has(args?.action))
      || (method === 'quant.paper' && quantReadPaperActions.has(args?.action));
    check(
      allowed,
      'QUANT_ROLE_FORBIDDEN',
      'quant-researcher 仅允许执行量化研究、实验只读查重与模拟盘只读查询，禁止自审（record_review）或写模拟盘。',
      { role: 'quant-researcher', method, action: args?.action ?? null },
      403,
    );
    return;
  }

  if (role === 'quant-critic') {
    const allowed = quantCriticMethods.has(method)
      || (method === 'quant.experiments' && quantCriticExperimentActions.has(args?.action))
      || (method === 'quant.paper' && quantReadPaperActions.has(args?.action));
    check(
      allowed,
      'QUANT_ROLE_FORBIDDEN',
      'quant-critic 仅允许执行只读核验与红队审查写入（record_review），禁止修改策略、同步数据或操作模拟盘。',
      { role: 'quant-critic', method, action: args?.action ?? null },
      403,
    );
    return;
  }

  check(
    false,
    'QUANT_ROLE_FORBIDDEN',
    '量化研究工具仅允许已授权的量化研究角色或数据分析主 Agent 调用。',
    { role: header?.agentPreset ?? null, origin: header?.origin ?? null, method },
    403,
  );
}

function validateQuantToolArgs(method, args) {
  if (method === 'quant.profile') return validateQuantResearch(args, { profile: true });
  if (method === 'quant.analyze' || method === 'quant.export') return validateQuantResearch(args, { profile: false });
  if (method === 'quant.sync_universe') return validateQuantSyncUniverse(args);
  if (method === 'quant.lake_status') return validateQuantLakeStatus(args);
  if (method === 'quant.validate_dsl') return validateQuantDsl(args);
  if (method === 'quant.job_status') return validateQuantJobStatus(args);
  if (method === 'quant.experiments') return validateQuantExperimentQuery(args);
  if (method === 'quant.paper') return validateQuantPaperAction(args);
  check(false, 'UNKNOWN_METHOD', '未知量化研究操作。', { method }, 404);
}

const string = description => ({ type: 'string', description });
const required = description => ({ ...string(description), required: true });
const payload = method => {
  const {key,schema}=payloadSchemas[method];
  return {[key]:{...toDshSchema(schema),required:true}};
};
const dataset = { datasetId: required('数据集 ID，通过 analysis_get_state 或 analysis_import 获得。') };
const mutation = { expectedRevision: { type: 'integer', required: true, description: '从最新状态读取的数据集图表集合版本。冲突时重新读取，不得盲目覆盖。' }, operationId: required('本次操作唯一 ID；重试同一请求沿用 ID，不同操作必须使用新 ID。') };
const definitions = [
  ...toolkitToolDefinitions,
  ...fileToolDefinitions,
  { name: 'analysis_import', method: 'import', description: '导入工作区文件、当前会话聊天附件或持久项目文件，创建独立数据集。Excel 先 analysis_preview_file，明确工作表、表头和类型。path、attachmentId、fileId、content、rows 五选一。', parameters: { name: required('数据集名称'), path: string('工作区或当前会话已授权附件的 CSV/JSON/XLSX/XLS 路径'), attachmentId:string('当前会话接受的附件 ID'), fileId: string('analysis_list_files 或预览返回的 fileId'), options: fileOptionsParameter, format: { type: 'string', enum: ['csv','json','xlsx','xls'] }, content: string('CSV 或 JSON 文本'), rows: { type: 'json', description: 'JSON 记录数组' }, operationId: mutation.operationId } },
  { name: 'analysis_inspect', method: 'inspect', description: '读取数据规模、字段 ID、字段类型、缺失值和少量样例。创建图表或查询前先检查字段。', parameters: dataset },
  { name: 'analysis_query', method: 'query', description: '通过与 Graphic Walker 相同的计算内核执行结构化 workflow。支持 filter、transform、view、sort。返回计算结果，不修改图表；单次最多 500 行，hasMore=true 时用 nextOffset 翻页，不能将预览当全量。翻页可传 datasetVersion 固定数据版本。', parameters: { ...dataset, datasetVersion: {type:'integer',description:'可选的数据版本，翻页时沿用首次结果的 datasetVersion'}, ...payload('query') } },
  { name: 'analysis_create_chart', method: 'create', description: '根据明确的字段 ID 创建并保存图表。先校验参数，再协调面板草稿并检查版本。saveStatus=saved 不表示界面已显示。', parameters: { ...dataset, ...mutation, ...payload('create') } },
  { name: 'analysis_update_chart', method: 'update', description: '增量修改图表，保留未指定配置并写入可撤销历史。未保存草稿会先提交；版本变化返回 VERSION_CONFLICT。不得用旧参数盲目重试。', parameters: { ...dataset, ...mutation, chartId: required('图表 ID'), ...payload('update') } },
  { name: 'analysis_get_state', method: 'state', description: '读取当前会话的 GW 面板、草稿、显示版本和数据集目录。默认详细返回当前面板选中的数据集图表；用 datasetId 读取指定数据集完整图表。子 Agent 自动定位直接父会话的面板。stale 不可当作实时状态。', parameters: { viewId: string('可选的面板 ID，用于多面板定位'),datasetId:string('可选：返回指定数据集完整图表配置；其他数据集仅列目录') } },
  { name: 'analysis_open', method: 'open', description: '请求 DSH 切换到内置数据分析面板并定位数据集/图表。返回 requested 只表示请求已发送；使用 analysis_get_state 确认完成。不打开外部网页。', parameters: { datasetId: string('可选的数据集 ID'), chartId: string('可选的图表 ID'), viewId: string('多个面板时必须指定目标面板') } }
];

export function createAnalysisTools(gateway, defaultWorkspace, { defineTool, HarnessError }) {
  return definitions.map(spec => defineTool({
    name: spec.name, description: spec.description,
    parameters: spec.parameters,
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    timeoutMs: (spec.method.startsWith('semrush.') || spec.method.startsWith('quant.')) ? 90000 : spec.method === 'report.generate' ? 60000 : 30000,
    isConcurrencySafe: () => ['capabilities','chart.validate','chart.data','state','inspect','query','quant.lake_status','quant.validate_dsl','quant.job_status'].includes(spec.method),
    finalizeContent: (exec,result) => finalizeAnalysisError(spec.method,exec,result),
    async execute(args, exec) {
      try {
      validatePayload(spec.method,args);
      validateToolkit(spec.method,args);
      const semrush = spec.method.startsWith('semrush.');
      const quant = spec.method.startsWith('quant.');
      if (semrush) {
        const header = executionSessionHeader(exec);
        check(header?.agentPreset==='data-analyst'&&header.origin!=='subagent'&&!header.parentSession,
          'SEMRUSH_ROLE_FORBIDDEN','Semrush 工具仅允许数据分析主 Agent 调用。',{},403);
        validateSemrushTrade(args,{profile:spec.method==='semrush.profile'});
      }
      if (quant) {
        assertQuantRoleAllowed(exec, spec.method, args);
        validateQuantToolArgs(spec.method, args);
      }
      await gateway.beforeTool?.(exec);
      const workspace = exec.agent?.session.header.cwd ?? defaultWorkspace;
      const header = exec.agent?.session.header;
      // Native spawn uses a distinct Session. Its direct parent owns the visible GW panel.
      const viewSessionId = header?.origin === 'subagent' ? header.parentSession : header?.id;
      const context = gateway.context ? await gateway.context(workspace, viewSessionId) : { project: await gateway.project(workspace) };
      const { project } = context;
      let parameters = { ...args, projectId: project.id };
      if (semrush) {
        check(gateway.semrush,'SEMRUSH_UNAVAILABLE','Semrush 分析服务未装配。',{},503);
        const origin = spec.method==='semrush.export'?resolveReportOrigin({publicOrigin:await gateway.reportOrigin?.()}):null;
        const value = await gateway.semrush.call(spec.method,parameters,{signal:exec.signal});
        return origin?{...value,file:{...value.file,downloadUrl:new URL(value.file.downloadUrl,origin).href}}:value;
      }
      if (quant) {
        check(gateway.quant,'QUANT_UNAVAILABLE','量化研究服务未装配。',{},503);
        const origin = spec.method==='quant.export'?resolveReportOrigin({publicOrigin:await gateway.reportOrigin?.()}):null;
        const value = await gateway.quant.call(spec.method,parameters,{signal:exec.signal});
        return origin?{...value,file:{...value.file,downloadUrl:new URL(value.file.downloadUrl,origin).href}}:value;
      }
      if (['report.generate','report.list'].includes(spec.method)) {
        check(gateway.reports,'REPORT_SERVICE_UNAVAILABLE','报表导出服务未装配。');
        // Resolve before generation, so invalid hosting configuration cannot
        // create a successful report that the chat is unable to link to.
        const origin=resolveReportOrigin({publicOrigin:await gateway.reportOrigin?.()});
        return agentReportLinks(await gateway.reports.call(spec.method,parameters,{signal:exec.signal}),origin);
      }
      if (['state','open'].includes(spec.method) && !parameters.viewId && context.viewId) parameters.viewId = context.viewId;
      const prepared = await prepareFileTool(spec.method, args, workspace, project.id, gateway.files, exec.signal,
        gateway.attachments ? input=>gateway.attachments.resolve(input,exec) : undefined);
      if (prepared?.handled) return prepared.value;
      if (prepared) parameters = prepared.parameters;
      if (spec.method === 'file.export') {
        check(gateway.files, 'FILE_SERVICE_UNAVAILABLE', '文件导出服务未装配');
        return await gateway.files.call(spec.method, parameters, { signal: exec.signal });
      }
      if (spec.method === 'query') parameters.query = { ...args.query, limit: Math.min(args.query?.limit || 500, 500) };
      if (spec.method === 'chart.data') parameters.limit = Math.min(args.limit ?? 500, 500);
      const value=await gateway.call(spec.method, parameters, { signal: exec.signal });
      if(spec.method==='state'){
        if(args.datasetId)check(value.datasets.some(d=>d.id===args.datasetId),'DATASET_NOT_FOUND','数据集不存在');
        return modelState(value,args.datasetId);
      }
      return value;
      } catch(error) {
        if (!error.code || !error.details) throw error;
        const wrapped = new HarnessError(JSON.stringify(failure(error)),error.code);
        wrapped.details = error.details;
        throw wrapped;
      }
    }
  }));
}
