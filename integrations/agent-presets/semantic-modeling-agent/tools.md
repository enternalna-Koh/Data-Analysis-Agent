# 工具设计

状态：上下文、原生构建委派和草稿读写已接入 3092 DSH 测试宿主。

| 工具 | 可调用角色 | 作用 |
| --- | --- | --- |
| modeling_context | 主 Agent、构建者 | 当前页面与真实来源 |
| modeling_build | 主 Agent | 官方 DSH spawn 委派构建者 |
| modeling_inspect | 构建者 | 真实目录、完整模型 YAML、快照血缘 |
| modeling_query | 构建者 | 当前来源的只读 SQL |
| modeling_save_draft | 构建者 | 校验真实字段/SQL/关系，保存服务端草稿 |
| modeling_read_draft | 主 Agent、构建者 | 读取已保存 YAML、revision 与证据 |

实际代码见 `semantic-modeling/dsh-adapter/builder-tools.mjs`；本文件是说明，不是工具实现。无发布工具。

本文件用于记录每个工具的职责、输入、输出、读写权限及错误反馈。工具清单根据确定后的工作流设计，并优先复用现有数据库连接、元数据、模型与查询服务。

## 已确认的能力：读取建模上下文

提供统一的只读入口，让 Agent 获取当前项目、绑定数据源、选中的表或模型、实际来源、编辑器内容，以及相关版本、草稿或任务信息，支撑[工作流第一步](./workflow.md)。

上下文读取是每次处理建模请求的基础步骤，由 Agent 主动执行。

### modeling_context

- 输入：空对象 `{}`；项目与会话范围从 DSH 原生会话及持久化绑定读取，不允许模型传参覆盖。
- 输出：scope、project、projectSource、editor、editorComparison、target、source、models、workflow、issues、capabilities。
- projectSource 表示项目绑定；source 表示当前对象的实际来源。固定数据集返回 datasetId、datasetVersion、versionPolicy=pinned；原表返回连接、数据库、Schema、表名和后端目录核实的字段。
- editor 保留当前未保存文本；target 返回已保存模型或服务端候选，两者不混同。模型版本与数据集版本分别返回。
- 已有模型的 editorComparison 按 comparedVersion 比较草稿与已保存定义：textChanged 表示文本不同，definitionChanged 与 changedFields 表示实际定义变化。无效 YAML 返回 yamlError，不把解析失败当作无变化。这是结构比较，不是业务或数据校验。
- 无上下文或已过期时返回明确问题和空 target，不借用历史选择。读取期间页面变化则报错要求重新读取。
- 限制：仅能读取当前编辑对象的完整定义；其他模型仅返回目录摘要。独立探索与读取指定模型的工具尚未接入。

实现位置：semantic-modeling/dsh-adapter/modeling-context.mjs。复用的上下文 HTTP 入口为 POST /api/analysis/v1/semantic/editor-context。

此工具不执行 SQL、不保存模型、不发布；原表字段来自连接元数据目录，不代表已经查询或验证全表数据。

## 接入约束

当前与后续工具均通过 DSH 官方 Plugin 和 Tool 机制注册；实际可见权限由 Preset 内的原生工具限制决定。
