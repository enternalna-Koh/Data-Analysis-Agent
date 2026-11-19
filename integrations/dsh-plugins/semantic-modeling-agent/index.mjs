import {scopeOf,scopeChainOf} from '@deepseek-ai/dsh-scope';
import {modelingPresetId} from '../../../../../semantic-modeling/dsh-adapter/modeling-context.mjs';
import {modelingRootTools} from '../../../../../semantic-modeling/dsh-adapter/builder-policy.mjs';

export const name='semantic-modeling-agent-context';
export const inject=['agents','tools'];
/** Mounted only in the preview preset; official per-Agent masks own tool visibility. */
export function apply(ctx){
  const composition=scopeOf(ctx),installed=new Map();let disposed=false;
  const reconcile=()=>{
    if(disposed)return;
    for(const agent of ctx.agents.list()){
      if(agent.session.header.agentPreset!==modelingPresetId||agent.session.header.parentSession||installed.has(agent)||!scopeChainOf(scopeOf(agent.ctx)).includes(composition))continue;
      installed.set(agent,null);
      installed.set(agent,agent.ctx.tools.restrict({allow:modelingRootTools}));
    }
  };
  ctx.on('agent/created',reconcile);ctx.on('tools/change',reconcile);
  ctx.on('agent/disposed',({agent})=>{const release=installed.get(agent);installed.delete(agent);release?.();});
  ctx.effect(()=>()=>{disposed=true;const releases=[...installed.values()];installed.clear();for(const release of releases)release?.();},'modeling context preview mask');
  reconcile();
}
