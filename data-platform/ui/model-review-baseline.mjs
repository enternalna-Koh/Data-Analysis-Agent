import {modelYaml} from '../models/yaml.mjs';

export function reviewBaselineTarget(run){
  const target=run?.baseModelRef??(run?.publishTarget?.modelId?{id:run.publishTarget.modelId,version:run.publishTarget.expectedVersion}:null);
  return target?.id?{id:target.id,version:target.version}:null;
}

/** A revision compares against the immutable formal version it was based on, even after publication/reload. */
export async function loadReviewModelBaseline({api,workspaceId,semanticProjectId,run,catalog}){
  const target=reviewBaselineTarget(run);
  if(!target)return null;
  if(!Number.isInteger(target.version)||target.version<1)throw new Error('任务未记录有效的正式模型基线版本。');
  const cached=(catalog?.models??[]).find(m=>m.id===target.id&&m.version===target.version&&m.workspaceId===workspaceId&&m.semanticProjectId===semanticProjectId);
  const model=cached??await api.getModel(workspaceId,target.id,target.version);
  if(model.id!==target.id||model.version!==target.version||model.workspaceId!==workspaceId||model.semanticProjectId!==semanticProjectId)throw new Error('读取的基线模型与任务的项目或历史版本不一致。');
  return {id:model.id,version:model.version,yaml:modelYaml(model)};
}

export function reviewDiffBaseline({run,history=[],dirty=false,base='',baseline=null,baselineError=''}){
  if(dirty)return {label:'当前编辑相对载入的候选',yaml:base};
  const target=reviewBaselineTarget(run);
  if(target){
    if(baselineError)return {label:`正式模型 v${target.version} 基线读取失败：${baselineError}`,unavailable:true};
    if(baseline?.id!==target.id||baseline.version!==target.version)return {label:`正在读取正式模型 v${target.version} 的历史基线…`,pending:true};
    return {label:`当前候选相对正式模型 v${target.version}`,yaml:baseline.yaml};
  }
  const previous=history.find(v=>v.yaml&&v.yaml!==run?.yaml)?.yaml;
  return previous?{label:'当前候选相对上一份不同内容的候选',yaml:previous}:{label:'首次创建：全部为新增定义',yaml:''};
}
