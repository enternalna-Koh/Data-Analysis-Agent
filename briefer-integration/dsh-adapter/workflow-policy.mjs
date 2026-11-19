import {check} from '../contracts/index.mjs';
export function checkAnalysisPresentation(spec,args,header){
  if(!['data-analyst','notebook-workflow','briefer-analyst'].includes(header?.agentPreset))return;
  if(spec.method==='write'&&args.language==='markdown'){
    check(['result','caveat'].includes(args.presentation?.role),'ANALYSIS_INTERMEDIATE_NARRATIVE','中间分析仅呈现代码和表格；文字仅用于计算完成后的简短结果或必要限制。');
    check(args.source?.length<=600,'ANALYSIS_SUMMARY_TOO_LONG','文字结论应简短，请缩减到 600 字符内。');
  }
  // A visible source/process table is still a code result. The delivery
  // verifier separately requires the final summary and executed GW results.
}
