import {createAnalysisSourceGuard} from '../../data-platform/semantic/analysis-source-scope.mjs';

/** Every analysis workflow call carries the host binding, never a model argument. */
export function analysisSourceAdapter(base,scope){
  if(!scope.analysisSourceBinding)return base;
  const binding=structuredClone(scope.analysisSourceBinding);
  const guard=createAnalysisSourceGuard({binding,workspaceId:scope.workspaceId,readSchema:(id,version)=>base.getSchema(id,version)});
  const overrides={
    semanticWorkflow:(input,options)=>base.semanticWorkflow({...input,analysisSourceBinding:binding},options),
    semanticAgentWorkflow:(input,options)=>base.semanticAgentWorkflow({...input,analysisSourceBinding:binding},options),
    getModel:async(...args)=>{const model=await base.getModel(...args);await guard.model(model);return model;},
    listModels:async(...args)=>guard.filter((await base.listModels(...args)).filter(m=>m.semanticProjectId===scope.semanticProjectId),guard.model),
  };
  // The real shared adapter is frozen. Define own methods rather than assigning
  // through inherited non-writable properties; preserve every other method.
  return Object.create(base,Object.fromEntries(Object.entries(overrides).map(([name,value])=>[name,{value,enumerable:true}])));
}
