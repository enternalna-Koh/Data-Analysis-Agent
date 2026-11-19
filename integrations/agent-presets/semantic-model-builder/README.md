# 语义模型构建 Agent

由 `semantic-modeling-agent` 的 `modeling_build` 工具通过官方 `@deepseek-ai/dsh-tool-subagent` / `spawn` 启动。原生子会话继承父 preset ID；职责由本目录 persona 和工具白名单确定，不依赖模型自报角色。

- `persona.md`：实际注入子 Agent 的职责。
- `tools.json`：官方 `toolFilter.allow` 实际加载的白名单。
- 执行代码：`semantic-modeling/dsh-adapter/builder-tools.mjs`。
- 草稿持久化：`semantic-modeling/dsh-adapter/builder-drafts.mjs`，测试宿主数据目录下 `model-builder-drafts.json`。
- 装配：`tests/semantic-agent.patch.yml`；当前只在 3092 新 Agent 测试环境启用。

固定数据集复用现有模型 YAML、SUM/AVG/MIN/MAX/COUNT 编译与只读查询。远端候选复用现有语义编译器：必须提供真实粒度键，支持经过验证的多对一关系与 SUM/COUNT；暂不支持任意 Hex SQL 表达式。结构校验与查询证据不等于独立业务审核。

保存工具验证当前页面 token、模型基础版本、草稿 revision，然后生成草稿及查询证据；正式模型保持不变。工作台展示草稿，用户可载入 YAML 编辑并通过已有明确确认入口发布。远端候选仍需现有审核流程。
