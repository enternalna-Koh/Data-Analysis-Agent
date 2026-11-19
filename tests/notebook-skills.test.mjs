import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { readFile, mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { notebookSkillNames, readNotebookSkills, registerNotebookSkills } from '../briefer-integration/dsh-adapter/skills.mjs';
import { brieferCoordinatorTools, brieferSpecialistTools } from '../briefer-integration/dsh-adapter/agent-policy.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(new URL('../dsh-web/profiles/web/package.json', import.meta.url));
const load = name => import(pathToFileURL(require.resolve(name)).href);
const { Context } = await load('@deepseek-ai/cordis');
const { SkillRegistry } = await load('@deepseek-ai/dsh-skill');
const { apply: installNativeSkillTool } = await load('@deepseek-ai/dsh-tool-skill');

test('registered stages are discoverable and loadable through the real DSH skill catalog and tool', async () => {
  const context = new Context();
  const registry = new SkillRegistry(context);
  const releases = [];
  await registerNotebookSkills({ skills: { register: definition => releases.push(registry.register(definition)) } }, { root });
  try {
    const handlers = [], tools = new Map();
    installNativeSkillTool({ skills: registry, tools: { register: tool => tools.set(tool.name, tool), get: name => tools.get(name) }, on: (event, handler) => handlers.push([event, handler]) });
    const agent = { ctx: context, session: { header: { cwd: root }, seq: 0, surface: { nodes: [] } } };
    const exec = { agent, signal: new AbortController().signal };
    let decision = { kind: 'continue', messages: [] };
    for (const [, handler] of handlers) {
      const previous = decision;
      decision = await handler({ ...exec, messages: [] }, async () => previous);
    }
    const catalog = decision.messages.find(message => message.source?.kind === 'skill-catalog');
    assert.ok(catalog, 'Native agent step must publish the stage catalog, not merely register inaccessible Markdown');
    assert.deepEqual(catalog.source.entries.map(entry => entry.name).sort(), [...notebookSkillNames, 'briefer-analysis'].sort());
    const loader = tools.get('skill');
    for (const name of notebookSkillNames) {
      const result = await loader.execute({ name }, exec);
      const expected = (await readNotebookSkills(root)).find(item => item.name === name);
      assert.equal(result.content, expected.content);
      assert.equal(result.resourceBase.path, expected.resourceBase.path);
      assert.ok(!result.content.startsWith('---'), 'Metadata belongs to the native catalog, not the instruction body');
      assert.equal((await registry.get(name)).invocation.modelInvocable, true);
      assert.equal((await registry.get(name)).invocation.userInvocable, true);
    }
    for (const [entry, dependency] of [['notebook-workflow', 'notebook-data-context'], ['notebook-presentation', 'notebook-delivery']]) {
      const bundle = await loader.execute({ name: entry }, exec);
      const stage = await loader.execute({ name: dependency }, exec);
      assert.ok(bundle.content.includes(stage.content), `${entry} must deliver the dependency's full canonical body to the model`);
      assert.ok(bundle.content.includes(stage.resourceBase.path), 'Bundled resources retain their own base directory');
      assert.deepEqual((await registry.get(entry)).metadata.bundledSkillNames, [dependency]);
      assert.ok(!bundle.content.includes((await loader.execute({ name: 'notebook-execution' }, exec)).content), 'Execution remains an on-demand stage');
    }
    assert.equal((await loader.execute({ name: 'briefer-analysis' }, exec)).content, (await loader.execute({ name: 'notebook-workflow' }, exec)).content);
    const reportExport = await loader.execute({ name: 'notebook-report-export' }, exec);
    assert.ok(reportExport.content.length > 0);
    for (const name of ['notebook-workflow', 'notebook-presentation']) {
      assert.ok(!(await loader.execute({ name }, exec)).content.includes(reportExport.content), 'Report export must remain independently selected, not added to existing bundles');
    }
    assert.equal((await registry.get('notebook-report-export')).metadata?.bundledSkillNames, undefined);
    await assert.rejects(loader.execute({ name: 'notebook-unknown' }, exec), /unknown or no longer available/);
  } finally {
    for (const release of releases.reverse()) release();
  }
  assert.deepEqual(await registry.list(), [], 'Plugin teardown must remove the catalog, including compatibility alias');
});

test('a missing stage fails registration before advertising a partial workflow', async () => {
  const isolated = await mkdtemp(join(root, '.runtime', 'notebook-skills-'));
  const folder = join(isolated, 'briefer-integration/dsh-adapter/skills/notebook-workflow');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'SKILL.md'), '---\nname: notebook-workflow\ndescription: Valid entry\n---\nEntry body');
  const registered = [];
  await assert.rejects(registerNotebookSkills({ skills: { register: item => registered.push(item) } }, { root: isolated }), { code: 'ENOENT' });
  assert.deepEqual(registered, []);
});

test('published instructions distinguish Notebook process results from optional Excel delivery', async () => {
  // These checks protect the published routing contract; actual model compliance
  // still requires an isolated live task and evidence from its Notebook outputs.
  const stages = new Map((await readNotebookSkills(root)).map(stage => [stage.name, stage]));
  const exported = stages.get('notebook-report-export');
  assert.match(exported.description, /不能替代.*Notebook/);
  assert.match(exported.content, /纯导出不委派 Notebook 专家/);
  assert.match(exported.content, /仅纠正为.*Notebook.*不构成重新导出请求/);
  const workflow = stages.get('notebook-workflow').content;
  assert.match(workflow, /已有同源同口径报表可复用为对账依据/);
  assert.match(workflow, /fileId\/version\/sha256\/notebookPath/);
  assert.match(workflow, /preview 前 20 项不能当完整数据或 Top N/);
  const presentation = stages.get('notebook-presentation').content;
  assert.match(presentation, /业务阶段及其结果/);
  assert.match(presentation, /正式 result，不因中间步骤就全部收起/);
  const delivery = stages.get('notebook-delivery').content;
  assert.match(delivery, /混合请求分别检查 Notebook 完成状态与导出完成状态/);
  assert.match(delivery, /纯导出按 notebook-report-export 交付，不强制添加 Notebook 分析/);
  const coordinator = await readFile(join(root, 'integrations/agent-presets/data-analyst/persona.md'), 'utf8');
  assert.match(coordinator, /仅当本次还明确要求生成 Excel 时才附加导出/);
  const specialist = await readFile(join(root, 'briefer-integration/dsh-adapter/subagent-persona.md'), 'utf8');
  assert.match(specialist, /业务阶段结果属于 result，代码与技术检查继续收起/);
});

test('published result rules preserve source precision, complete table evidence and duration semantics', async () => {
  const stages = new Map((await readNotebookSkills(root)).map(stage => [stage.name, stage.content]));
  const execution = stages.get('notebook-execution');
  assert.match(execution, /多次 display 不代表每张表都有独立固定输出/);
  assert.match(execution, /不同业务表优先拆成各自的结果块并显式设置 outputName/);
  assert.match(execution, /Top N 展示之前保留完整汇总表的独立 outputName 和完整固定输出/);
  const presentation = stages.get('notebook-presentation');
  assert.match(presentation, /预览保留日期时间原有精度/);
  assert.match(presentation, /前 N 行 \/ 全表 M 行/);
  assert.match(presentation, /累计记录时长/);
  assert.match(presentation, /不能等同整线实际停机时长或 OEE/);
  assert.match(presentation, /不得编造 hash 缩写/);
  const delivery = stages.get('notebook-delivery');
  assert.match(delivery, /Top N 背后的完整汇总表也须有完整、可独立读取的输出/);
  assert.match(delivery, /来源 hash 等标识留在内部证据，不写用户正文/);
});

test('skill metadata cannot silently publish an incorrectly named stage', async () => {
  const isolated = await mkdtemp(join(root, '.runtime', 'notebook-skills-'));
  for (const name of notebookSkillNames) {
    const folder = join(isolated, 'briefer-integration/dsh-adapter/skills', name);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'SKILL.md'), `---\nname: ${name === 'notebook-presentation' ? 'wrong-name' : name}\ndescription: Valid entry\n---\nEntry body`);
  }
  await assert.rejects(readNotebookSkills(isolated), /metadata is invalid: notebook-presentation/);
});

test('main, direct, and delegated roles retain native loading while only specialists can classify blocks', async () => {
  assert.ok(brieferSpecialistTools.includes('skill'));
  assert.ok(brieferSpecialistTools.includes('briefer_set_presentation'));
  assert.ok(!brieferCoordinatorTools.includes('briefer_set_presentation'));
  const yaml = require('js-yaml');
  const schema = yaml.DEFAULT_SCHEMA.extend(new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: expression => ({ expression }) }));
  const composition = yaml.load(await readFile(join(root, 'dsh-web/profiles/web/cordis.patch.yml'), 'utf8'), { schema });
  const presets = composition.flatMap(row => row.insert ?? []);
  for (const id of ['preset-data-analyst', 'preset-notebook-workflow', 'preset-briefer-analyst']) {
    const preset = presets.find(row => row.id === id);
    assert.ok(preset.config.plugins.some(plugin => plugin.name === '@deepseek-ai/dsh-tool-skill'), `${id} must expose the native loader`);
  }
});
