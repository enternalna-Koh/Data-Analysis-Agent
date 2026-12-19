import { readFile, realpath, stat } from 'node:fs/promises';
import { resolve, relative, extname, isAbsolute, basename } from 'node:path';
import { check } from '../../analysis-contracts/index.mjs';
import { FILE_LIMITS, sheetOptionsSchema, exportOptionsSchema, validateSheetOptions } from '../../analysis-contracts/files.mjs';
import { querySchema } from '../../analysis-contracts/operations.mjs';
import { toDshSchema } from '../../analysis-contracts/schema.mjs';
import { alarmReportSchema } from '../../analysis-contracts/alarm-reports.mjs';
import { semrushProfileSchema, semrushTradeSchema } from '../../analysis-contracts/semrush-trade.mjs';
import { quantProfileSchema, quantResearchSchema } from '../../analysis-contracts/quant-research.mjs';
import {
  quantDslValidateSchema,
  quantExperimentQuerySchema,
  quantJobStatusSchema,
  quantLakeStatusSchema,
  quantPaperActionSchema,
  quantSyncUniverseSchema,
} from '../../analysis-contracts/quant-v2.mjs';

export const fileOptionsParameter = toDshSchema(sheetOptionsSchema);
export const fileToolDefinitions = [
  {name:'analysis_semrush_profile',method:'semrush.profile',description:'Semrush 只读探测：核对项目 fileId、CSV/XLSX 表型、工作表、币种、行对账、缺失率和最多 10 行。先加载 semrush-trade-research；多表须指定工作表，不猜币种或市场。',parameters:toDshSchema(semrushProfileSchema).properties},
  {name:'analysis_semrush_analyze',method:'semrush.analyze',description:'已探测的 Semrush 文件做确定性清洗、词簇、机会评分及可选 Gap / 快照。保存可核验的 Notebook 词簇 JSON 到当前项目，不写业务库；使用回执原值，不将搜索线索当销量。',parameters:toDshSchema(semrushTradeSchema).properties},
  {name:'analysis_semrush_export',method:'semrush.export',description:'仅在用户要求导出时，从已探测的 Semrush 文件生成 5–6 Sheet Excel，返回登录后可下载地址。保留行对账、币种、权重及源文件指纹；无需建库或创建 Notebook。',parameters:toDshSchema(semrushTradeSchema).properties},
  {name:'analysis_quant_profile',method:'quant.profile',description:'量化数据只读探测：核对项目 fileId、CSV/XLSX 表型（单标的行情/多标的面板/因子表/收益率矩阵）、工作表、频率与年化系数、日期乱序/重复/零成交量/疑似除权跳空及疑似未来列名。先加载 quant-research；多表须指定工作表。',parameters:toDshSchema(quantProfileSchema).properties},
  {name:'analysis_quant_analyze',method:'quant.analyze',description:'对已探测的量化文件执行确定性研究（mode: backtest/factor/portfolio/full）：回测强制 T+1 执行与三档摩擦及 IS/OOS 审计；因子严格 Point-in-Time 截面评估与衰减检测；组合做 OOS 滚动再平衡与尾部相关性诊断。保存固定 JSON 产物到项目文件，不写业务库，不构成投资建议。',parameters:toDshSchema(quantResearchSchema).properties},
  {name:'analysis_quant_export',method:'quant.export',description:'仅在用户要求导出时，从已探测的量化文件生成多 Sheet 审计 Excel，返回登录后可下载地址。保留源文件指纹、摩擦假设、防泄漏声明与完整指标；无需建库或创建 Notebook。',parameters:toDshSchema(quantResearchSchema).properties},
  {name:'analysis_quant_sync_universe',method:'quant.sync_universe',description:'增量同步指定市场/成分池的 Point-in-Time 历史行情、成分股、公告日财报或宏观利率至量化数据湖；仅写数据湖研究卷，不写业务数据库。先加载 quant-research。',parameters:toDshSchema(quantSyncUniverseSchema).properties},
  {name:'analysis_quant_lake_status',method:'quant.lake_status',description:'只读查询量化数据湖各规范表的可用状态、日期覆盖范围、行数、SHA-256 指纹与利率单位契约。先加载 quant-research。',parameters:toDshSchema(quantLakeStatusSchema).properties},
  {name:'analysis_quant_validate_dsl',method:'quant.validate_dsl',description:'静态解析并校验自定义因子 DSL 表达式的词法、AST 安全性与纯因果约束，在执行回测前拦截未来函数（delay 负移/lead）与禁止语法。先加载 quant-research。',parameters:toDshSchema(quantDslValidateSchema).properties},
  {name:'analysis_quant_job_status',method:'quant.job_status',description:'只读查询异步量化计算任务（qjob_...）的执行状态、进度与结果摘要。先加载 quant-research。',parameters:toDshSchema(quantJobStatusSchema).properties},
  {name:'analysis_quant_experiments',method:'quant.experiments',description:'查询量化实验记忆库、计算与库内历史策略日收益相关性查重，或由独立红队 quant-critic 写入 5 票否决审查结论（record_review 严格仅限 quant-critic 角色，主 Agent 与研究员禁止自审）。先加载 quant-research。',parameters:toDshSchema(quantExperimentQuerySchema).properties},
  {name:'analysis_quant_paper',method:'quant.paper',description:'盘后模拟盘虚拟账本操作（promote/update/status/signals/pause）：promote 仅允许已通过 quant-critic 审查的实验，按 T+1 开盘与涨跌停约束结算并跟踪实盘偏差与 Alpha 衰减；严禁实盘下单，不构成投资建议。先加载 quant-research。',parameters:toDshSchema(quantPaperActionSchema).properties},
  { name:'analysis_generate_alarm_report',method:'report.generate',description:'按选定工作日和白班/夜班生成报警汇总、明细两份Excel及持久下载地址。layout省略或template沿用表2/表3样式及已有顺序，自动补齐缺少的异常/工站，不固定原行数；用户明确要通用汇总时传standard。先加载skill({name:"notebook-report-export"})，用analysis_list_files确认原Excel fileId；缺日期班次先问。日期按工作日列，不拿预览代替全量。counts是筛选后明细总量，实际覆盖与新增项看templateCoverage，只有回执证实才能称全部覆盖；原件和Notebook不变。',parameters:toDshSchema(alarmReportSchema).properties },
  { name:'analysis_list_alarm_reports',method:'report.list',description:'列出当前项目已有报警Excel报表、日期班次、来源及两份持久下载地址。layout区分template表2/表3样式和standard通用；无layout的旧报表为通用，模板实际覆盖与新增项看templateCoverage。无需重新生成或修改Notebook。',parameters:{} },
  { name: 'analysis_list_files', method: 'file.list', description: '列出当前项目持久保存的上传文件，包含聊天附件，返回 fileId、原始名称、大小和摘要。Excel 用 fileId 预览再导入；Notebook 用 briefer_list_project_files 获取运行时路径。', parameters: {} },
  { name: 'analysis_preview_file', method: 'file.preview', description: '导入 Excel 前查看工作表列表、表头、字段类型与最多 20 行预览。path、attachmentId、fileId 三选一；聊天附件已自动保存至项目，优先 analysis_list_files 后使用 fileId。多工作表先列出再指定 options.sheet。不会创建数据集。', parameters: { path: { type: 'string', description: '工作区路径或当前会话已授权聊天附件路径/文件名' }, attachmentId: {type:'string',description:'当前会话接受的附件 ID；不能用作 fileId'}, fileId: { type: 'string', description: '项目文件目录或预览返回的 fileId；项目 file_ ID 持久有效，临时 UUID 30 分钟有效' }, options: fileOptionsParameter } },
  { name: 'analysis_export', method: 'file.export', description: '将完整数据集、workflow 查询结果或已保存图表的计算结果导出为 .xlsx，返回有效期 30 分钟的下载地址。scope=query 不传 limit/offset；scope=chart 传 chartId+expectedRevision，沿用图表筛选、聚合与数量限制，遇到未保存编辑拒绝导出。文件不受模型 500 行预览限制；不转换为 Excel 原生图表。', parameters: toDshSchema({ ...exportOptionsSchema, properties: { ...exportOptionsSchema.properties, query: querySchema } }).properties }
];
async function workspaceFile(workspace, path) {
  const base = await realpath(workspace), target = await realpath(resolve(base, path));
  const difference = relative(base, target);
  check(difference && !difference.startsWith('..') && !isAbsolute(difference), 'FILE_OUTSIDE_WORKSPACE', '只能导入当前会话工作区内的文件');
  const info = await stat(target);
  check(info.isFile() && info.size <= FILE_LIMITS.bytes, 'FILE_TOO_LARGE', '必须选择不超过 12 MB 的文件');
  return target;
}
export async function prepareFileTool(method, args, workspace, projectId, files, signal, attachmentSource) {
  if (method === 'file.list') {
    check(files?.list, 'FILE_SERVICE_UNAVAILABLE', '项目文件目录未装配');
    return { handled:true, value:{files:(await files.list(projectId)).map(file=>({fileId:file.id??file.fileId,filename:file.name??file.filename,sizeBytes:Number(file.sizeBytes),sha256:file.sha256,version:file.version,status:file.status,persistent:true}))} };
  }
  if (method === 'file.preview') {
    check([args.path,args.fileId,args.attachmentId].filter(v => v !== undefined).length === 1, 'INVALID_IMPORT', 'path、attachmentId、fileId 必须三选一');
  } else if (method === 'import') {
    check([args.path,args.fileId,args.attachmentId,args.content,args.rows].filter(v => v !== undefined).length === 1, 'INVALID_IMPORT', 'path、attachmentId、fileId、content、rows 必须五选一');
  } else return null;
  if (args.options !== undefined) validateSheetOptions(args.options);
  const parameters = { ...args, projectId }; delete parameters.path; delete parameters.attachmentId;
  const attachment = (args.path || args.attachmentId) && attachmentSource ? await attachmentSource({path:args.path,attachmentId:args.attachmentId}) : null;
  if (args.attachmentId) check(attachment, 'ATTACHMENT_NOT_FOUND', '当前会话没有可用的已授权附件');
  if (attachment) {
    check(files?.uploadProject, 'FILE_SERVICE_UNAVAILABLE', '项目文件目录未装配');
    parameters.fileId = (await files.uploadProject(projectId,attachment.filename,attachment.bytes)).fileId;
  } else if (args.path) {
    const target = await workspaceFile(workspace, args.path);
    const ext = extname(target).toLowerCase();
    check(['.csv','.json','.xlsx','.xls'].includes(ext), 'INVALID_IMPORT', '支持 CSV、JSON、XLSX、XLS 文件');
    if (['.xlsx','.xls'].includes(ext)) {
      check(files, 'FILE_SERVICE_UNAVAILABLE', 'Excel 文件服务未装配');
      parameters.fileId = (await files.upload(projectId, basename(target), await readFile(target))).fileId;
    } else {
      check(method === 'import', 'INVALID_IMPORT', '文件预览工具仅用于 Excel，CSV/JSON 可直接导入');
      parameters.content = await readFile(target, 'utf8'); parameters.format = ext.slice(1);
    }
  }
  if (parameters.fileId?.startsWith('file_')) {
    const file = await files.get(projectId,parameters.fileId,'upload');
    const ext = extname(file.filename).toLowerCase();
    if (['.csv','.json'].includes(ext)) {
      check(method === 'import', 'INVALID_IMPORT', '文件预览工具仅用于 Excel，CSV/JSON 可直接导入');
      parameters.content = file.bytes.toString('utf8'); parameters.format = ext.slice(1); delete parameters.fileId;
    }
  }
  if (parameters.fileId) {
    check(files, 'FILE_SERVICE_UNAVAILABLE', 'Excel 文件服务未装配');
    const fileMethod = method === 'import' ? 'file.import' : method;
    return { handled: true, value: await files.call(fileMethod, { projectId, fileId: parameters.fileId, ...(method === 'import' ? { name: args.name, operationId: args.operationId } : {}), options: args.options }, { signal }) };
  }
  check(!args.options && !['xlsx','xls'].includes(args.format), 'INVALID_IMPORT', 'Excel 必须通过 path 或 fileId 导入');
  return { handled: false, parameters };
}
