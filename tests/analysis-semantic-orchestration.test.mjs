import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { definitions, readMethods } from '../briefer-integration/contracts/index.mjs';
import { brieferCoordinatorTools, brieferSpecialistTools } from '../briefer-integration/dsh-adapter/agent-policy.mjs';
import { semanticRoleTools } from '../semantic-modeling/dsh-adapter/agent-policy.mjs';
import { roleTools } from '../dsh-web/profiles/web/local-plugins/analysis-agents/index.js';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('analysis coordinator can dispatch each semantic role without acquiring model or notebook authoring', () => {
  for (const tool of semanticRoleTools['semantic-coordinator']) assert.ok(roleTools.analyst.includes(tool), tool);
  for (const tool of ['semantic_start_analysis', 'semantic_save_model', 'semantic_workflow', 'semantic_record_analysis', 'semantic_record_review', 'briefer_write_block', 'briefer_write_gw_block']) {
    assert.ok(!roleTools.analyst.includes(tool), `main cannot author through ${tool}`);
  }
  for (const tool of ['briefer_prepare_semantic', 'briefer_complete_semantic']) {
    const spec = definitions.find(item => item.name === tool);
    assert.ok(spec, `${tool} is a registered operation, not a prompt-only action`);
    assert.equal(spec.role, 'coordinator');
    assert.ok(brieferCoordinatorTools.includes(tool));
    assert.ok(roleTools.analyst.includes(tool));
    assert.ok(!brieferSpecialistTools.includes(tool));
    assert.ok(!readMethods.has(spec.method), 'semantic creation/binding is not disguised as a read');
  }
  for (const tool of ['briefer_semantic_status']) {
    const spec = definitions.find(item => item.name === tool);
    assert.ok(spec, `${tool} must be callable for real recovery and delivery checks`);
    assert.ok(readMethods.has(spec.method));
    assert.ok(roleTools.analyst.includes(tool));
    assert.ok(brieferSpecialistTools.includes(tool));
  }
  const finalVerification=definitions.find(item=>item.name==='briefer_verify_analysis');
  assert.equal(finalVerification.role,'coordinator');
  assert.ok(!readMethods.has(finalVerification.method),'saving final delivery status is not a parallel-safe evidence read');
  assert.ok(roleTools.analyst.includes(finalVerification.name));
  assert.ok(!brieferSpecialistTools.includes(finalVerification.name));
  for (const tools of Object.values(semanticRoleTools)) {
    assert.ok(!tools.some(tool => tool.startsWith('briefer_')), 'semantic roles never edit the analysis document');
  }
  for (const tool of ['semantic_analyze', 'semantic_build', 'semantic_review', 'semantic_save_model', 'semantic_workflow']) {
    assert.ok(!brieferSpecialistTools.includes(tool), 'cross-role work must return to the main coordinator');
  }
});

test('analysis semantic handoffs use the same bounded native role configurations as the semantic team', async () => {
  const yaml = createRequire(new URL('../dsh-web/profiles/web/package.json', import.meta.url))('js-yaml');
  const schema = yaml.DEFAULT_SCHEMA.extend(new yaml.Type('tag:yaml.org,2002:js', {kind: 'scalar', construct: expression => ({expression})}));
  const rows = yaml.load(await read('dsh-web/profiles/web/cordis.patch.yml'), {schema}).flatMap(row => row.insert ?? []);
  const analysis = rows.find(row => row.id === 'preset-data-analyst').config.plugins;
  const semantic = rows.find(row => row.id === 'preset-semantic-coordinator').config.plugins;
  for (const toolName of ['semantic_analyze', 'semantic_build', 'semantic_review']) {
    const delegation = analysis.find(row => row.config?.toolName === toolName);
    assert.ok(delegation, `${toolName} must actually be installed in analysis`);
    assert.equal(delegation.name, '@deepseek-ai/dsh-tool-subagent');
    assert.equal(delegation.config.provider, 'spawn');
    assert.equal(delegation.config.backgroundMode, 'one-shot');
    assert.equal(delegation.config.enableRunInBackground, false);
    assert.equal(delegation.config.maxDepth, 1, 'all expert handoffs remain visible to the root');
    assert.deepEqual(delegation.config, semantic.find(row => row.config?.toolName === toolName).config);
  }
  assert.equal(new Set(analysis.map(plugin => plugin.id)).size, analysis.length, 'native composition IDs are unique');
});

test('analysis and notebook roles independently check dimensional meaning instead of copying upstream relationships',async()=>{
  const paths=['integrations/agent-presets/data-analyst/persona.md','briefer-integration/dsh-adapter/subagent-persona.md',...['notebook-workflow','notebook-execution','notebook-presentation','notebook-delivery'].map(name=>`briefer-integration/dsh-adapter/skills/${name}/SKILL.md`)];
  for(const path of paths){
    const text=await read(path);
    assert.match(text,/独立核对字段业务含义、单位、计算公式、分母、数据范围和实际值/,path);
    assert.match(text,/不能照抄上游报告或回执结论/,path);
    assert.match(text,/不同量纲指标（如金额与份数）不得因数字相近解释业务关系/,path);
    assert.match(text,/quantity 恒为 1 仅能推出同范围销量等于明细行数，销售额还取决于单价/,path);
    assert.match(text,/相关或数值重合本身不证明因果/,path);
    assert.match(text,/汇总对账“一致”仅限相同业务指标、单位和范围/,path);
    assert.match(text,/不为复述已有结果重复全量查询/,path);
  }
});

test('published role instructions cover semantic handoff, bounded recovery and the GW delivery sequence', async () => {
  const coordinator = await read('integrations/agent-presets/data-analyst/persona.md');
  const notebook = await read('briefer-integration/dsh-adapter/subagent-persona.md');
  const presentation = await read('briefer-integration/dsh-adapter/skills/notebook-presentation/SKILL.md');
  assert.match(coordinator, /briefer_prepare_semantic/);
  assert.match(coordinator, /briefer_complete_semantic/);
  assert.match(coordinator, /最后调用 briefer_verify_analysis/);
  assert.match(coordinator, /按 issues 定向修补原块/);
  assert.match(coordinator, /没有真实 modelRef 不进入正式分析/);
  assert.match(coordinator, /跨专业调用统一经你中转/);
  assert.match(coordinator, /有经过当前问题 coverage 核对的适用模型才跳过三轮新建/);
  assert.match(notebook, /status=needs_semantic_model/);
  assert.match(notebook, /必要中间过程仅代码与表格/);
  assert.match(presentation, /原表 → 必要代码与中间表格 → 简短文字结论 → GW 最终结果/);
  for (const role of ['semantic-analyst', 'semantic-modeler', 'semantic-reviewer']) {
    const persona = await read(`integrations/agent-presets/${role}/persona.md`);
    assert.match(persona, /工作流程/);
    assert.match(persona, /主 Agent/);
    assert.match(persona, /数据库/);
    assert.match(persona, /授权/);
  }
});

test('every main-to-analysis handoff preserves the original request separately from task context', async () => {
  for (const path of [
    'integrations/agent-presets/data-analyst/persona.md',
    'integrations/agent-presets/semantic-coordinator/persona.md',
    'integrations/agent-presets/semantic-analyst/persona.md',
    'integrations/dsh-plugins/semantic-modeling/team.md',
    'integrations/dsh-plugins/semantic-modeling/analysis.md',
  ]) {
    const instructions = await read(path);
    assert.match(instructions, /semantic_start_analysis\.request/, path);
    assert.match(instructions, /briefer_prepare_semantic\.request/, path);
    assert.match(instructions, /originalRequest/, path);
    assert.match(instructions, /逐字/, path);
    assert.match(instructions, /整个委派 prompt/, path);
    assert.match(instructions, /source[^\n]*context[^\n]*constraints/, path);
  }
});

test('source-preview handoffs stay on one raw fact table before semantic exploration', async () => {
  for (const path of [
    'integrations/agent-presets/data-analyst/persona.md',
    'briefer-integration/dsh-adapter/subagent-persona.md',
    'briefer-integration/dsh-adapter/skills/notebook-workflow/SKILL.md',
  ]) {
    const instructions = await read(path);
    assert.match(instructions, /stage=source_preview/, path);
    assert.match(instructions, /事实表/, path);
    assert.match(instructions, /SELECT[^\n]*FROM[^\n]*LIMIT 100/, path);
    assert.match(instructions, /不做 JOIN、聚合、WHERE 筛选、去重[^\n]*额外计算/, path);
    assert.match(instructions, /关联[^\n]*语义探索/, path);
    assert.match(instructions, /同源有效[^\n]*复用|同源有效预览块/, path);
    assert.match(instructions, /sourceBlockId[^\n]*输出|sourceBlockId[^\n]*outputId/, path);
  }
});

test('same-source model candidates require real coverage checks and insufficient models return to semantic roles',async()=>{
  for(const path of [
    'integrations/agent-presets/data-analyst/persona.md',
    'briefer-integration/dsh-adapter/subagent-persona.md',
    'briefer-integration/dsh-adapter/skills/notebook-workflow/SKILL.md',
    'briefer-integration/dsh-adapter/skills/notebook-data-context/SKILL.md',
  ]){
    const instructions=await read(path);
    assert.match(instructions,/model_available 只表示同源候选存在，不表示能回答当前问题/,path);
    assert.match(instructions,/briefer_read_model/,path);
    assert.match(instructions,/字段、粒度、指标、筛选与时间范围/,path);
    assert.match(instructions,/新建补充模型/,path);
    assert.match(instructions,/旧模型保持不变/,path);
    assert.match(instructions,/不能从汇总恢复原明细/,path);
    assert.match(instructions,/coverage/,path);
  }
});

test('execution instructions use actual bounded run receipts and only poll unfinished executions',async()=>{
  for(const path of [
    'integrations/agent-presets/data-analyst/persona.md',
    'briefer-integration/dsh-adapter/subagent-persona.md',
    'briefer-integration/dsh-adapter/skills/notebook-execution/SKILL.md',
  ]){
    const instructions=await read(path);
    assert.match(instructions,/runObservation\.terminal=true/,path);
    assert.match(instructions,/execution\.status=succeeded/,path);
    assert.match(instructions,/error\/documentChanged/,path);
    assert.match(instructions,/execution\.outputRefs/,path);
    assert.match(instructions,/boundOutput 是[^\n]*上游输入/,path);
  }
});
