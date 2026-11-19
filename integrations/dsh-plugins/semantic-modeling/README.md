# DSH 语义建模插件

本包通过DSH官方defineTool、skill与preset接口接入模型助手。正式入口semantic-coordinator通过官方dsh-tool-subagent依次委派semantic-analyst、semantic-modeler、semantic-reviewer，审核通过后由用户在工作台检查并确认发布。三个委派工具为semantic_analyze/semantic_build/semantic_review，均用spawn、one-shot、maxDepth=1。index.mjs只装配既有数据adapter和工作区resolver，没有另一套LLM循环。

维护源在本目录；scripts/build-analysis.mjs --adapters-only按components.json安装到原生local-plugins，由graphic-analysis调用installSemanticModeling。四份persona和tools.json在integrations/agent-presets/semantic-*；agent-policy.mjs与analysis-agents插件使用同一份工具清单，原生委派也引用它们。部署后重启宿主，新建团队对话使用coordinator；旧非空会话保留原预设，semantic-modeler ID保持兼容，但写入同样遵守新的分析/审核门槛。

| 正式角色 | skill | 写入职责 |
| --- | --- | --- |
| semantic-coordinator 主Agent | semantic-team | 无业务写入，只读核验和三个原生委派 |
| semantic-analyst 分析Agent | semantic-analysis | 创建一次run、追加只读证据、记录分析报告 |
| semantic-modeler 建模Agent | semantic-modeling | 提出/暂存候选、验证，独立审核后由用户确认发布 |
| semantic-reviewer 审核Agent | semantic-review | 独立只读检查、记录绑定哈希与版本的审核 |

| 工具 | 用途 |
| --- | --- |
| semantic_context | 当前会话项目、编辑器 YAML/草稿、模型目录与最近运行 |
| semantic_discover | 当前工作区连接、真实 schema、表字段与能力 |
| semantic_read_workflow | 读取真实分析报告、候选、验证、审核、固定目标与版本 |
| semantic_start_analysis | 分析Agent创建一次任务并固定新建或已有模型目标 |
| semantic_query_source | 分析/审核Agent执行只读证据查询 |
| semantic_record_analysis | 分析Agent持久化原始请求、粒度、指标、假设和证据报告 |
| semantic_workflow | 建模Agent propose/validate/query/status/publish；不能start或review |
| semantic_get_model | 读取已保存 modelRef 的版本、YAML 和来源 |
| semantic_save_model | 用expectedVersion把已有模型修订暂存到run，不直接保存新版本 |
| semantic_query_model | 读取固定已保存版本的模型结果 |
| semantic_record_review | 审核Agent记录passed/changes_requested及证据、绑定三份哈希 |

以上11个业务工具通过原生Session与项目绑定解析scope，不接受LLM覆盖workspace/project/actor。顶层角色由preset ID和真实工具权限交叉验证；spawn子会话继承coordinator的preset ID，必须结合origin/parentSession/depth和真实 `exec.agent.ctx.tools.get(name,exec.agent)` 的互斥能力识别，description/prompt不是角色凭据。主无模型写入，审核者无候选/发布工具，专家不能继续委派。

公开adapter.semanticWorkflow只允许discover/status；可信写入由adapter.semanticAgentWorkflow(input,{actor,signal})独立内部接口承接，actor由宿主生成并绑定原生session与owner。后端验证analysisHash/candidateHash/validationDigest及审核人与建模者不同，旧审核不能用于新候选。validate/query内部观察最多30秒，status续等最多10秒，进行中仅返回紧凑回执。取消等待不取消持久化任务。

认证编辑器接口为 `POST /api/analysis/v1/semantic/editor-context`，请求 `{sessionId,workspaceId,semanticProjectId,context}`，context=null 清理。快照包含 modelId/expectedVersion/draftId/dirty/text/editorMode/creationDraft/semanticProjectName；有效期 120 秒，同内容心跳保持 contextToken。它不保存模型，写操作仍须检查归属、token 与版本。当前模型 dirty 草稿阻止覆盖，新建独立模型保留无关草稿。

首版支持经过全量检查的多对一关联与可加 SUM/COUNT 指标，完整结果最多 10,000 行。平均值、去重计数与比率不能伪装成可加指标发布。应用内发布保存本地语义模型与快照，并不创建 Snowflake 原生 Semantic View。业务决定未解决时阻止发布；用户已接受未知币种等假设应记录在业务定义，不制造阻塞问题。

设计参考（未复制上游实现）：[DSH 官方仓库](https://github.com/deepseek-ai/deepseek-harness)、[Snowflake Semantic Model Generator](https://github.com/Snowflake-Labs/semantic-model-generator)、[Snowflake Semantic Views](https://docs.snowflake.com/en/user-guide/views-semantic/sql)、[Cortex Analyst evaluations](https://docs.snowflake.com/en/user-guide/snowflake-cortex/cortex-analyst-evaluations)、[dbt Semantic Layer](https://docs.getdbt.com/guides/sl-qs)。旧 Streamlit 生成器已被 Snowflake 原生生成器替代，本包仅参考其元数据→定义→验证流程，不加入旧运行时。

接口与验收详见semantic-modeling/README.md；工具与角色测试运行 `node --test tests/semantic-agent-tools.test.mjs tests/semantic-agent-policy.test.mjs`。

## 工作台联动（2026-10-12）

真实连接目录与已保存的数据快照在选表器中分别展示。远端表预览沿用连接层只读查询，明确显示预览行数和查询 ID。Agent 候选在中央展示 YAML、Diff、编译 SQL、真实验证预览、关联证据和最近 30 个不可变版本。编辑器上下文带候选 runId/revision；本地未应用编辑不会被轮询覆盖。候选 YAML 可通过 semantic_save_model 修订同一 run，再重验、独立审核。

只读 lint 操作检查 YAML、实际表字段、关系和表达式，不保存修改、不把结构检查称为数据验证。数据库候选发布仍是最多 10000 行的完整聚合快照，仅支持可加 SUM/COUNT 与已验证的 many_to_one；远端自由 SQL 来源、非可加指标和实时语义查询仍未实现。固定数据集 YAML 的 source.query 与 AVG 能力保留。

POST /api/analysis/v1/semantic/publication 提供 prepare 与 confirm：prepare 不写入，返回候选、审核、目标正式版本和确认指纹；confirm 必须 confirmed=true，绑定相同原生会话、run revision、候选、验证、审核、发布目标与编辑器 token。私有服务签名与 Agent 签名隔离，服务端事务再次校验。取消或只读准备不产生正式模型。历史记录中旧的 Agent 自动发布验收属于本次修改之前，不作为当前确认流程的通过证据。旧 runtime/team 脚本内自动发布步骤需改为显式 UI 确认后才能用于发布验收。
