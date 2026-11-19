import {executionSessionHeader} from '../../integrations/native-agent-identity.mjs';
export const modelingRootTools=Object.freeze(['modeling_context','modeling_build','modeling_read_draft']);
export const modelingBuilderTools=Object.freeze(['modeling_context','modeling_inspect','modeling_query','modeling_save_draft','modeling_read_draft']);

/** Role comes from native spawn metadata AND its host-owned tool filter. */
export function modelingRole(exec){
  const agent=exec?.agent,h=executionSessionHeader(exec);
  const has=name=>!!agent?.ctx?.tools?.get(name,agent);
  if(h?.agentPreset==='semantic-modeling-agent'){
    if(!h.parentSession&&h.origin!=='subagent')return 'coordinator';
    if(h.origin==='subagent'&&h.parentSession&&h.delegationDepth===1&&has('modeling_save_draft')&&!has('modeling_build'))return 'builder';
  }
  throw Object.assign(new Error('此工具仅供新版语义建模 Agent 的原生会话使用。'),{code:'MODELING_ROLE_FORBIDDEN',status:403});
}
