# Notebook 工作流技能位置

原先的单份操作说明已拆分为 DSH 原生可发现、可调用的阶段技能。实际注册由 `skills.mjs` 读取 `skills/*/SKILL.md`，名称与描述来自各文件 frontmatter。

调用 `skill({"name":"notebook-workflow"})` 加载总入口及其附带的完整 notebook-data-context 正文。规划展示时加载 notebook-presentation 及其附带的完整 notebook-delivery 正文；notebook-execution 按计算任务另行加载。五个阶段仍可独立调用，依赖正文与独立技能来自同一源文件。旧 briefer-analysis 名称加载同一个总入口，不能重复加载两份。此兼容文件不再保存另一套可能过期的执行规则。
