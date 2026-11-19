# Semantic Modeling Agent

新版主 Agent 读取工作台、理解请求并委派 semantic-model-builder 实际构建。

实际生效文件：
- persona.md 与 runtime.md：由测试 Preset 加载的系统提示。
- tests/semantic-agent.patch.yml：官方 Preset + 官方 subagent spawn 装配。
- integrations/dsh-plugins/semantic-modeling-agent/index.mjs：主 Agent 的 DSH 工具限制。
- semantic-modeling/dsh-adapter/modeling-context.mjs：工作台上下文工具。
- semantic-modeling/dsh-adapter/builder-tools.mjs：构建者实际工具执行代码。
- integrations/agent-presets/semantic-model-builder/persona.md、tools.json：子 Agent 职责及原生工具白名单。

主 Agent 只有 modeling_context、modeling_build、modeling_read_draft。构建 Agent 另有探索、查询、校验并保存草稿能力，不含发布工具。

当前通过 3092 测试宿主启用；复用真实模型配置和已有数据服务，服务端持久化草稿。3081 的旧团队配置不替换。workflow.md、tools.md、business-profile.md 是设计参考，不自动注入模型。旧上下文专用验收脚本记录的是上一阶段基线；新构建验收参见 testing.md。
