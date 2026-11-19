import {resolve} from 'node:path';
import {check} from '../contracts/index.mjs';

// The public DSH Agent registry is authoritative for live generation. Session
// headers determine durable delegation ownership; a normal fork is independent.
export function createSessionLifecycleGuard({agents},sessionOwner){
  return async(project,sessionId,{signal}={})=>{
    signal?.throwIfAborted();
    check(typeof agents?.list==='function'&&typeof agents?.get==='function'&&typeof project.workspace==='string','SESSION_STATUS_UNAVAILABLE','暂时无法确认会话运行状态，请稍后重试。',{},409);
    let listed;
    try{listed=agents.list();}catch{check(false,'SESSION_STATUS_UNAVAILABLE','暂时无法读取会话运行状态，请稍后重试。',{},409);}
    check(Array.isArray(listed),'SESSION_STATUS_UNAVAILABLE','会话运行状态不可用，请稍后重试。',{},409);
    const target=agents.get(sessionId);
    if(target&&!listed.includes(target))listed=[...listed,target];
    const workspace=resolve(project.workspace).toLowerCase();
    for(const agent of listed){
      const header=agent?.session?.header;
      check(header&&typeof header.id==='string'&&typeof header.cwd==='string','SESSION_STATUS_UNAVAILABLE','无法确认运行会话的所属项目，请稍后重试。',{},409);
      if(resolve(header.cwd).toLowerCase()!==workspace)continue;
      check(agent.status==='idle'||agent.status==='running','SESSION_STATUS_UNAVAILABLE','无法确认会话是否仍在运行，请稍后重试。',{},409);
      if(agent.status!=='running')continue;
      let owner;
      try{owner=await sessionOwner(project,header.id,signal);}catch(error){if(signal?.aborted)throw error;check(false,'SESSION_STATUS_UNAVAILABLE','无法确认运行会话的委派归属，请稍后重试。',{},409);}
      check(owner!==sessionId,'SESSION_RUNNING','此分析会话或其委派任务仍在运行，请等待完成后再移入回收站或恢复。',{sessionId},409);
    }
  };
}
