const workflow = 'notebook-workflow';
const discovery = 'notebook-data-context';
const presentation = 'notebook-presentation';
const execution = 'notebook-execution';
const delivery = 'notebook-delivery';
const reportExport = 'notebook-report-export';
const pivot = 'notebook-pivot';
const sourceTools = new Set(['briefer_search_data', 'briefer_list_data_sources', 'briefer_list_project_files', 'briefer_list_shared_files', 'briefer_list_shared_datasets', 'briefer_list_models', 'briefer_read_model', 'briefer_shared_schema']);
const imports = new Set(['briefer_import_dataset', 'briefer_import_model', 'briefer_import_shared_dataset']);
const runs = new Set(['briefer_run_block', 'briefer_run_document', 'briefer_materialize_gw']);
const quantTools = new Set([
  'analysis_quant_profile',
  'analysis_quant_analyze',
  'analysis_quant_export',
  'analysis_quant_sync_universe',
  'analysis_quant_lake_status',
  'analysis_quant_validate_dsl',
  'analysis_quant_job_status',
  'analysis_quant_experiments',
  'analysis_quant_paper',
]);

/** Deliberately leave viewing, evidence reads, open, cancellation and recovery ungated. */
export function notebookSkillPrerequisites(name, args = {}) {
  if (['analysis_semrush_profile','analysis_semrush_analyze','analysis_semrush_export'].includes(name)) return ['semrush-trade-research'];
  if (quantTools.has(name)) return ['quant-research'];
  if (name === 'analysis_generate_alarm_report') return [reportExport];
  if (['briefer_list_file_import_targets','briefer_import_project_file_to_database','briefer_create_import_database'].includes(name)) return ['notebook-file-import'];
  if (name === 'briefer_prepare_semantic') return [workflow, discovery, presentation];
  if (name === 'briefer_prepare_file_analysis') return [workflow, discovery];
  if (name === 'briefer_complete_semantic') return [workflow, discovery, delivery];
  const role = args?.presentation?.role;
  // Omitted metadata may preserve an existing formal block's role. Do not let
  // a small update bypass loading delivery rules; this does not certify review.
  const writingDelivery = ['preparation', 'verification'].includes(role) ? [] : [delivery];
  if (sourceTools.has(name)) return [workflow, discovery];
  if (name === 'notebook_workflow' || name === 'briefer_analyze') return [workflow, presentation];
  if (name === 'briefer_create_document' || name === 'briefer_rename_document') return [workflow];
  if (name === 'briefer_set_presentation') return [workflow, presentation, ...(['result', 'caveat'].includes(role) ? [delivery] : [])];
  if (name === 'briefer_write_block') return [workflow, presentation, ...(args?.language === 'markdown' ? [] : [execution]), ...writingDelivery];
  if (name === 'briefer_write_pivot') return [workflow, presentation, execution, pivot, ...writingDelivery];
  if (name === 'briefer_write_gw_block') return [workflow, presentation, execution, ...(args.pivot||args.chart?.mark==='table'?[pivot]:[]), ...writingDelivery];
  if (imports.has(name)) return [workflow, discovery, presentation, execution];
  if (runs.has(name) || name === 'briefer_publish_result') return [workflow, execution];
  return [];
}

/** Public DSH API only. Successful canonical results, never arguments or model claims, unlock tools. */
export function installNotebookSkillGuard(ctx, { definitions, renderSkillContent }) {
  const expected = new Map(definitions.map(definition => [definition.name, definition]));
  expected.set('briefer-analysis', { ...expected.get(workflow), name: 'briefer-analysis' });
  const loaded = new WeakMap();
  const mark = (agent, name) => {
    if (!loaded.has(agent)) loaded.set(agent, new Set());
    loaded.get(agent).add(name === 'briefer-analysis' ? workflow : name);
    // Only the host's canonical definition declares the full bodies it contains.
    // Neither call arguments nor a result's claimed metadata can grant a stage.
    for (const bundled of expected.get(name)?.metadata?.bundledSkillNames ?? []) {
      if (expected.has(bundled)) loaded.get(agent).add(bundled);
    }
  };
  const matches = value => {
    const definition = expected.get(value?.name);
    return definition && value.content === definition.content &&
      value.resourceBase?.kind === definition.resourceBase.kind &&
      value.resourceBase?.path === definition.resourceBase.path;
  };
  const releases = [];
  releases.push(ctx.on('tools/result', (exec, result) => {
    if (exec.agent && exec.name === 'skill' && !result.isError && matches(result.value)) mark(exec.agent, result.value.name);
  }));
  // Native /skill invocation injects trusted instruction messages through pre-step,
  // not through a tool call. Observe the completed native waterfall, not user prose.
  releases.push(ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const decision = await next();
    if (decision.kind === 'reject') return decision;
    for (const message of decision.messages ?? []) {
      const source = message.source;
      if (source?.kind !== 'skill-invocation' || source.form !== 'instructions' || !expected.has(source.name)) continue;
      const skill = await ctx.skills.get(source.name, { scope: agent, cwd: agent.session.header.cwd, signal });
      if (matches(skill) && message.content?.length === 1 && message.content[0].type === 'text' && message.content[0].text === renderSkillContent(skill)) mark(agent, skill.name);
    }
    return decision;
  }, { prepend: true }));
  releases.push(ctx.tools.guard(exec => {
    if (!exec.agent) return;
    const missing = notebookSkillPrerequisites(exec.name, exec.arguments).filter(name => !loaded.get(exec.agent)?.has(name));
    if (missing.length) return `NOTEBOOK_SKILL_REQUIRED: ${exec.name} 尚未执行。先加载 ${missing.map(name => `skill({"name":"${name}"})`).join('、')}，再重试；无需用户介入。`;
  }));
  return () => { for (const release of releases.reverse()) release(); };
}
