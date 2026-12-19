import { scopeOf, scopeChainOf } from '@deepseek-ai/dsh-scope';
import z from '@deepseek-ai/schemastery';
import { brieferCoordinatorTools, brieferSpecialistTools } from '../../../../../briefer-integration/dsh-adapter/agent-policy.mjs';
import { semanticRoleTools } from '../../../../../semantic-modeling/dsh-adapter/agent-policy.mjs';

export const name = 'analysis-agent-role';
export const inject = ['agents', 'tools'];
export const Config = z.object({role:z.union(['analyst','visualizer','briefer','workflow','semantic','quant-researcher','quant-critic',...Object.keys(semanticRoleTools)]).required()});
export const roleTools = {
  analyst: [...new Set(['skill','ask_user_question','analysis_capabilities','analysis_chart_data','analysis_list_files','analysis_preview_file','analysis_import','analysis_export','analysis_generate_alarm_report','analysis_list_alarm_reports','analysis_semrush_profile','analysis_semrush_analyze','analysis_semrush_export','analysis_quant_profile','analysis_quant_analyze','analysis_quant_export','analysis_quant_sync_universe','analysis_quant_lake_status','analysis_quant_validate_dsl','analysis_quant_job_status','analysis_quant_experiments','analysis_quant_paper','analysis_inspect','analysis_query','analysis_get_state','analysis_open','gw_visualize','briefer_analyze','notebook_workflow','quant_research','quant_critic',...brieferCoordinatorTools,...semanticRoleTools['semantic-coordinator']])],
  visualizer: ['skill','analysis_capabilities','analysis_validate_chart','analysis_chart_data','analysis_inspect','analysis_query','analysis_get_state','analysis_create_chart','analysis_update_chart','analysis_open'],
  briefer: brieferSpecialistTools,
  workflow: brieferSpecialistTools,
  semantic: semanticRoleTools['semantic-modeler'], // compatibility with existing preset compositions
  'quant-researcher': ['skill','analysis_list_files','analysis_preview_file','analysis_quant_profile','analysis_quant_analyze','analysis_quant_export','analysis_quant_sync_universe','analysis_quant_lake_status','analysis_quant_validate_dsl','analysis_quant_job_status','analysis_quant_experiments','analysis_quant_paper'],
  'quant-critic': ['skill','analysis_list_files','analysis_quant_profile','analysis_quant_lake_status','analysis_quant_validate_dsl','analysis_quant_job_status','analysis_quant_experiments','analysis_quant_paper'],
  ...semanticRoleTools,
};

/** Native per-Agent tool masks; children join the preset but receive their own native delegation mask. */
export function apply(ctx, {role}) {
  const composition = scopeOf(ctx);
  const installed = new Map();
  const installing = new Set();
  let disposed = false;
  const belongs = agent => scopeChainOf(scopeOf(agent.ctx)).includes(composition);
  const reconcile = () => {
    if (disposed) return;
    for (const [agent, release] of installed) if (!belongs(agent)) {installed.delete(agent);release();}
    for (const agent of ctx.agents.list()) {
      if (!belongs(agent) || installed.has(agent) || installing.has(agent)) continue;
      // Native spawn children use each delegation's own persona/toolFilter.
      // Never install the coordinator's mask on the inherited child composition.
      if (agent.session.header.origin === 'subagent') continue;
      installing.add(agent);
      try {installed.set(agent, agent.ctx.tools.restrict({allow:roleTools[role]}));}
      finally {installing.delete(agent);}
    }
  };
  ctx.on('agent/created', reconcile);
  ctx.on('agent/disposed', ({agent}) => {const release=installed.get(agent);installed.delete(agent);release?.();});
  ctx.on('tools/change', reconcile);
  ctx.effect(() => () => {disposed=true;const releases=[...installed.values()];installed.clear();for(const release of releases)release();}, 'analysis role tool masks');
  reconcile();
}
