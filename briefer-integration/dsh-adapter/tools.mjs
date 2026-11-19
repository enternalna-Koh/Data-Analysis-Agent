import { definitions, readMethods, validate, mutations, check } from '../contracts/index.mjs';
import {projectNotebookCapabilities,projectNotebookRead,projectNotebookMutation} from './read-projection.mjs';
import {notebookSkillPrerequisites} from './skill-guard.mjs';
import {analysisWorkflowAuthority} from '../service/semantic-requests.mjs';
import {checkAnalysisPresentation} from './workflow-policy.mjs';
import {createNotebookRunObserver} from './run-observation.mjs';
import {createNotebookOutputPreview} from './output-preview.mjs';
import {executionSessionHeader} from '../../integrations/native-agent-identity.mjs';
import {fileImportMethods,validateFileImport} from '../contracts/file-import.mjs';
import {isNotebookSpecialist} from './agent-policy.mjs';

function skillDescription(spec) {
  const description=spec.description+(['write','gw.write','run','import_dataset','import_shared_dataset','import_model','gw.materialize'].includes(spec.method)
    ? '\n执行回执最多等待 8 秒读取同一 runId；成功后额外预览最多 1.5 秒、2 个固定输出、每个 10 行、合计 12KB。outputPreview.status=ready 时可直接核对已返回字段和值，allRowsReturned=false 只代表部分行；需要更多行才 read_output。成功终态无 error/documentChanged 时不重复 get_state，不为已知 outputId 调 list_outputs。GW boundOutput 是上游输入，仍须核验图表值。观察失败不重发计算，主 Agent 独立验收保留。'
    : '');
  const prerequisites=notebookSkillPrerequisites(spec.name);
  if(!prerequisites.length)return description;
  const conditional=spec.name==='briefer_write_block'
    ? ' Markdown 不需要 execution；明确 preparation/verification 时不额外需要 delivery。'
    : spec.name==='briefer_write_gw_block'
      ? ' 明确 preparation/verification 时不额外需要 delivery。'
      : spec.name==='briefer_set_presentation'
        ? ' 设置 result/caveat 还需要 notebook-delivery。'
        : '';
  return `${description}\n技能前置：${prerequisites.join('、')} 的完整正文须已在当前 Agent 实例加载；入口附带的依赖正文也算已加载。${conditional}缺少时先调用 skill，再决定并提交本工具；不要并行请求加载技能和依赖该技能的操作。`;
}
export function createBrieferTools({ service, project, defaultWorkspace, defineTool, beforeTool, runObservation, outputPreview }) {
  const observeRun=createNotebookRunObserver(runObservation);
  const previewOutputs=createNotebookOutputPreview(outputPreview);
  return definitions.map(spec=>defineTool({
    name:spec.name,description:skillDescription(spec),parameters:spec.parameters,timeoutMs:['file.import_database','file.create_database'].includes(spec.method)?180000:60000,
    output:{schema:{type:'json'},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
    isConcurrencySafe:()=>readMethods.has(spec.method),
    async execute(args,exec){
      const toolStarted=Date.now();
      const header=executionSessionHeader(exec);
      if(spec.role==='notebook'){
        check(isNotebookSpecialist(exec),'NOTEBOOK_ROLE_FORBIDDEN','只有当前 Notebook 工作流专家可以修改笔记本标题；主 Agent 请委派专家。',{},403);
        check(Object.keys(args).every(key=>Object.hasOwn(spec.parameters,key)),'INVALID_ARGUMENT','仅允许 documentId、title、expectedRevision 和 operationId；项目与会话由宿主确定。');
      }
      if(spec.role==='coordinator'){
        const h=header;
        check(h?.agentPreset==='data-analyst'&&!h.parentSession&&h.origin!=='subagent','SEMANTIC_ROLE_FORBIDDEN','只有数据分析主 Agent 可以管理受控入库、建库、建模交接或确认最终交付。',{},403);
      }
      if(fileImportMethods.has(spec.method))validateFileImport(spec.method,args,check,{allowScope:false});
      if(spec.name==='briefer_write_pivot')check(args.pivot,'INVALID_PIVOT','请提供结构化 pivot 设计。');
      validate(spec.method,args);
      if(spec.method==='capabilities')check(args.includeSchemas===undefined||typeof args.includeSchemas==='boolean','INVALID_ARGUMENT','includeSchemas 必须为布尔值。');
      checkAnalysisPresentation(spec,args,header);
      // The authoring Agent knows the purpose of the code it writes. Require its
      // output choice here; never guess from kernel globals or ask the end user
      // to repair metadata after a successful analysis.
      if(spec.method==='write'&&args.language==='python')check(
        typeof args.outputName==='string',
        'PYTHON_OUTPUT_REQUIRED',
        '请由创建此单元格的智能体指定 outputName：清洗块用最终清洗表，汇总块用最终汇总表；检查表仅展示。确实只输出文字或图片时传空字符串。按代码用途补齐后重试，不要求用户填写变量名。'
      );
      await beforeTool?.(exec);
      const cwd=header?.cwd??defaultWorkspace;
      const context=await project(cwd);
      const parameters={...args,projectId:context.id};
      if(spec.method==='capabilities')delete parameters.includeSchemas; // Host-only response preference.
      // Session identity comes from the host, never from model arguments. The
      // service resolves delegated children to their original conversation.
      if(header?.id)parameters.sessionId=header.id;
      // File ingestion is a separate main-agent operation, not a Notebook run
      // or an analysis-mode transition. Keep existing document timing/bindings.
      if(fileImportMethods.has(spec.method))return service.call(spec.method,parameters,{signal:exec.signal,analysisAuthority:analysisWorkflowAuthority});
      // Title metadata has no analysis stage or execution to start/observe.
      if(spec.method==='rename'){
        const value=await service.call(spec.method,parameters,{signal:exec.signal,requireSessionNotebook:true});
        return Object.fromEntries(['documentId','title','revision','saveStatus','duplicate'].filter(key=>value[key]!==undefined).map(key=>[key,value[key]]));
      }
      await service.checkAnalysisStage?.(spec.method,parameters,context,{executionHeader:header,signal:exec.signal});
      if(spec.method==='gw.query')parameters.query={...args.query,limit:Math.min(args.query.limit||500,500)};
      if(['result','outputs.read','pivot.read'].includes(spec.method))parameters.limit=Math.min(args.limit??50,500);
      await service.beginAnalysisTiming?.({project:context,sessionId:parameters.sessionId,documentId:parameters.documentId,startedAt:toolStarted,signal:exec.signal});
      const started=Date.now();
      let value=await service.call(spec.method,parameters,{signal:exec.signal,...(spec.role==='coordinator'?{analysisAuthority:analysisWorkflowAuthority}:{})});
      value=await observeRun({method:spec.method,parameters,value,service,signal:exec.signal,remainingMs:Math.max(0,55000-(Date.now()-toolStarted))});
      value=await previewOutputs({method:spec.method,parameters,value,service,signal:exec.signal,remainingMs:Math.max(0,55000-(Date.now()-toolStarted))});
      await service.recordToolTiming?.({project:context,sessionId:parameters.sessionId,documentId:parameters.documentId,method:spec.method,revision:value?.revision,receipt:value,tool:spec.name,startedAt:started,elapsedMs:Date.now()-started});
      return spec.method==='capabilities'?projectNotebookCapabilities(value,args):spec.method==='read'?projectNotebookRead(value,args):mutations.has(spec.method)?projectNotebookMutation(value):value;
    }
  }));
}
