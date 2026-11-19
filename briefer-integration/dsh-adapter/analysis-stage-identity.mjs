import {resolve} from 'node:path';

/** Positive current-preset evidence only: a creation header cannot exempt an
 * analysis session whose preset was selected later. Never read tool arguments. */
export function createAnalysisStageIdentity({sessions,sessionProjections,sessionQuery},sessionOwner){
  return async(project,sessionId,{signal}={})=>{
    let lease;
    try{
      const owner=await sessionOwner(project,sessionId,signal),live=sessions.get(owner);
      let header,preset;
      if(live){header=live.header;preset=sessionProjections.stateOf(live,'agentPreset');}
      else{
        lease=await sessionQuery.observeSession(owner,{signal,projectionMode:'all'});
        header=lease.header;preset=lease.projections?.values?.agentPreset;
      }
      if(header?.id!==owner||header.parentSession||header.origin==='subagent'||typeof header.cwd!=='string'||typeof project.workspace!=='string'||resolve(header.cwd).toLowerCase()!==resolve(project.workspace).toLowerCase()||typeof preset!=='string'||!preset)return {kind:'unknown'};
      return {kind:preset==='data-analyst'?'analysis':'independent',ownerSessionId:owner};
    }catch{signal?.throwIfAborted();return {kind:'unknown'};}
    finally{lease?.[Symbol.dispose]?.();}
  };
}
