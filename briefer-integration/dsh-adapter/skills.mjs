import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { parse } from 'yaml';

export const notebookSkillNames = Object.freeze([
  'notebook-workflow', 'notebook-data-context', 'notebook-execution',
  'notebook-presentation', 'notebook-delivery', 'notebook-report-export', 'notebook-pivot', 'notebook-file-import', 'semrush-trade-research', 'quant-research',
]);

// Application-owned dependency bundles; DSH's registry itself has no dependency loader.
const bundledStages = Object.freeze({
  'notebook-workflow': ['notebook-data-context'],
  'notebook-presentation': ['notebook-delivery'],
});

/** Read every resource before registering so a missing skill cannot leave a partial workflow. */
export async function readNotebookSkills(root) {
  const definitions = await Promise.all(notebookSkillNames.map(async name => {
    const path = join(root, 'briefer-integration/dsh-adapter/skills', name, 'SKILL.md');
    const source = (await readFile(path, 'utf8')).replace(/\r\n/g, '\n');
    const match = /^---\n([\s\S]*?)\n---\n([\s\S]+)$/.exec(source);
    if (!match) throw new Error(`Notebook skill is missing frontmatter: ${name}`);
    const metadata = parse(match[1]);
    if (metadata?.name !== name || typeof metadata.description !== 'string' || !metadata.description.trim() || !match[2].trim()) {
      throw new Error(`Notebook skill metadata is invalid: ${name}`);
    }
    return { name, description: metadata.description, content: match[2].trim(), path,
      source: 'bundled', resourceBase: { kind: 'directory', path: dirname(path) } };
  }));
  const byName = new Map(definitions.map(definition => [definition.name, definition]));
  return definitions.map(definition => {
    const bundledSkillNames = bundledStages[definition.name] ?? [];
    if (!bundledSkillNames.length) return definition;
    const bodies = bundledSkillNames.map(name => {
      const dependency = byName.get(name);
      return `## 随包提供的完整技能：${name}\n\n资源目录：${dependency.resourceBase.path}\n\n${dependency.content}`;
    });
    return { ...definition, content: [definition.content, ...bodies].join('\n\n---\n\n'), metadata: { bundledSkillNames } };
  });
}

/** Use DSH's native catalog and skill({name}) loader; no extra prompt-only skill registry. */
export async function registerNotebookSkills(ctx, { root }) {
  const definitions = await readNotebookSkills(root);
  for (const definition of definitions) ctx.skills.register(definition);
  const workflow = definitions.find(definition => definition.name === 'notebook-workflow');
  ctx.skills.register({ ...workflow, name: 'briefer-analysis', description: 'Notebook 工作流的兼容名称；使用与 notebook-workflow 相同的规范，不重复加载两个入口。' });
  return definitions.map(definition => definition.name);
}
