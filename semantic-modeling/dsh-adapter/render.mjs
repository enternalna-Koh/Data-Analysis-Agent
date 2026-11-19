import {projectWorkflowReceipt,workflowDetailPage} from './read-projection.mjs';
const receiptTools=new Set(['semantic_read_workflow','semantic_query_source','semantic_workflow','semantic_record_analysis','semantic_record_review','semantic_save_model']);

/** Only reduce LLM display duplication. The returned service/execute object stays intact. */
export function semanticToolDisplay(name,args,value){
  if(!receiptTools.has(name)||name==='semantic_read_workflow'&&args?.evidenceId!==undefined)return value;
  if(!value||typeof value!=='object'||typeof value.id!=='string'||!value.status)return value;
  if(name==='semantic_read_workflow'&&args?.detailSection!==undefined)return workflowDetailPage(value,args);
  return projectWorkflowReceipt(value,{includeDetails:name==='semantic_read_workflow'&&args?.includeDetails===true});
}
