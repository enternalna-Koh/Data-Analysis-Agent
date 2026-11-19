import {readFileSync} from 'node:fs';
import {executionSessionHeader} from '../../integrations/native-agent-identity.mjs';

export const semanticRoleIds=Object.freeze(['semantic-coordinator','semantic-analyst','semantic-modeler','semantic-reviewer']);
const readTools=role=>Object.freeze(JSON.parse(readFileSync(new URL(`../../integrations/agent-presets/${role}/tools.json`,import.meta.url),'utf8')));
export const semanticRoleTools=Object.freeze(Object.fromEntries(semanticRoleIds.map(role=>[role,readTools(role)])));
export const semanticDelegationTools=Object.freeze({
  'semantic-analyst':'semantic_analyze','semantic-modeler':'semantic_build','semantic-reviewer':'semantic_review'
});
export const semanticRoleAnchors=Object.freeze({
  'semantic-analyst':'semantic_record_analysis','semantic-modeler':'semantic_workflow','semantic-reviewer':'semantic_record_review'
});
const fail=()=>{throw Object.assign(new Error('当前原生 Agent 组合没有可验证的语义团队角色权限。'),{code:'SEMANTIC_ROLE_REQUIRED',status:403});};

/** Native registry scopes are host-owned; labels, prompts and model arguments are not identity. */
export function getRole(exec){
  const agent=exec?.agent,header=executionSessionHeader(exec),registry=agent?.ctx?.tools;
  if(!header||typeof registry?.get!=='function')return fail();
  const has=name=>!!registry.get(name,agent);
  const roles=Object.entries(semanticRoleAnchors).filter(([,name])=>has(name)).map(([role])=>role);
  if(header.origin==='subagent'){
    // Official spawn inherits the coordinator preset ID; its trusted toolFilter
    // supplies a unique role anchor. One-shot labels are model-controlled.
    if(!['semantic-coordinator','data-analyst'].includes(header.agentPreset)||!header.parentSession||header.delegationDepth!==1||roles.length!==1)return fail();
    if(Object.values(semanticDelegationTools).some(has))return fail();
    return roles[0];
  }
  const role=header.agentPreset==='data-analyst'?'semantic-coordinator':header.agentPreset;
  if(!semanticRoleIds.includes(role))return fail();
  if(role==='semantic-coordinator'){
    if(roles.length||!Object.values(semanticDelegationTools).every(has))return fail();
    return role;
  }
  if(roles.length!==1||roles[0]!==role||Object.values(semanticDelegationTools).some(has))return fail();
  return role;
}
