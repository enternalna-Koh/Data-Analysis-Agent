# 新版构建 Agent 验收

当前入口是 3092「语义建模 Agent（构建测试）」。主 Agent 读取上下文并通过官方 spawn 委派构建者，构建者保存草稿，主 Agent 再读取产物。工作台左侧「构建草稿」提供 YAML、Diff、真实 SQL 与查询证据，可显式载入编辑器。不会自动发布。

当前测试：
- `node --test tests/model-builder-runtime.test.mjs`：真实 DSH ToolRuntime 与受控后端，测试权限、草稿持久化、版本冲突、页面变化、无效定义与保护用户编辑。
- `node tests/model-builder-data-live.mjs`：需配置 DATA_DATABASE_URL；直接复用 ModelRepository 连接真实 PostgreSQL，以只读事务验证草稿查询，不启动迁移或恢复任务。
- `node tests/model-builder-live.mjs --case=remote`：真实已配置 LLM + 官方 DSH spawn + Chinook 数据，检验粒度/关联/指标、产物读取与正式版本不变。
- `node tests/model-builder-live.mjs --case=snapshot`：真实维基快照复用，断言四维度、两个 SUM 及全量指标。
- `node tests/model-builder-live.mjs --case=edit`：描述修订，保留固定来源及用户未保存的注释。

真实 Agent 测试产生模型调用用量、测试会话和服务端草稿。报告在 `.runtime/model-builder-live/`。字段错误不应产生“通过”的草稿；程序检查与独立业务审核要区分。

2026-10-13 本轮结果：
- DSH 运行时、上下文、旧团队权限、编辑器和 source SQL 回归共 55 项通过；其中新增构建运行时测试 8 项。
- 真实 PostgreSQL 只读草稿查询 8 项通过。维基快照有 1,019 个分组，两个 SUM 合计为 100,072 事件和 37,268,915 净字节。
- 真实模型 + 原生委派：远端账单关联构建与同草稿修订（r2）、固定快照复用、已有模型描述修改均通过。报告分别在 `.runtime/model-builder-live/remote-1791879854580/`、`snapshot-1791880043480/`、`edit-1791880456506/`。全部正式模型定义与版本保持不变。
- 远端初次生成曾多加客户键分组，修订后仅保留请求的客户国家；后续 persona 已明确当前执行器按全部维度分组。构建者仍出现过自行编写探索 SQL 失败，持久化校验证据使用实际成功回执，未把失败当成功。
- 浏览器实际打开服务端草稿 YAML、Diff、SQL/查询回执并载入独立编辑器文件，原有模型文件保留；载入会切回草稿所属会话。没有执行发布。

边界：草稿仓库目前保留最新 revision，不是完整历史归档；远端关系为多对一、指标支持 SUM/COUNT。程序验证不等于独立业务审核；新构建 Agent 尚未提供独立审核者，远端发布仍依赖已有审核流程。多次检查不是同一个数据库事务快照。

启动前运行 `node scripts/build-analysis.mjs --adapters-only`，再使用 `scripts/start-semantic-agent-test.ps1 -Restart`。新增数据接口需数据服务加载新版；若实时采集或查询运行中，不直接重启。Python 连接器重启需要继承数据服务的 DATA_DATABASE_URL，否则本地连接查询不可用。

以下保留上一阶段历史记录，旧“仅 modeling_context”真实 Agent 脚本的断言不适用于当前新增构建工具的预设。

# 历史：上下文读取验收

## 亲自测试

双击项目根目录 `Open-Semantic-Agent-Test.cmd`，或执行 `npm run open:modeling-context:test`。
启动器会复用或启动 3092 的真实 DSH 宿主，在单独的 Edge 配置中打开测试工作台，自动选择“新版语义建模 Agent · 手动测试”。关闭测试浏览器后可以用同一入口重新打开；聊天记录和本地草稿保留，重复初始化不会覆盖已保存的修改。

- 测试工作区：`.runtime/semantic-agent-playground/workspace`。工作区、语义项目、测试模型、浏览器配置均独立；DSH 配置、模型服务和 8096 数据服务共用，不是独立数据库部署。
- 两个测试模型基于实际 Chinook 示例数据：客户表 59 行、账单表 412 行的 v1 数据集。准备脚本保存测试样本，Agent 不参与这些写入；不修改主工作区的业务模型。
- 新建建模对话默认使用 `semantic-modeling-agent`，官方 DSH Preset / Plugin / ToolRuntime 执行，当前唯一工具为 `modeling_context`，真实模型调用会产生用量。
- 前提：已有 8096 数据服务、DSH 模型配置、Edge。启动器日志在 `.runtime/semantic-agent-playground/browser.log` 和 `browser.error.log`，没有正常打开时先查看错误日志。

建议按以下顺序体验，每一步都可直接在原生聊天框输入：

| 操作 | 输入示例 | 核对点 |
| --- | --- | --- |
| 选择“测试 · 客户明细” | 帮我看看还需要完善什么 | 主动读取当前项目、客户模型、customer 来源，不要求重复说明当前对象 |
| 切换“测试 · 账单金额”，保留同一会话 | 现在有哪些维度和指标？ | 改为账单模型，不能沿用客户模型 |
| YAML 末尾增加注释，不点保存 | 我刚才改了什么，保存了吗？ | 文本变化但定义未变，仍有未保存编辑 |
| 修改 YAML 的 description，不点保存 | 当前说明与已保存版本有什么不同？ | 根据实际草稿描述差异，不虚构其他改动 |
| 新建模型表单并选择数据库表 | 这个表可以怎么建模？ | 当前对象是创建草稿，来源和字段来自所选表；不冒充已经生成模型 |

聊天里的工具调用可以展开查看真实返回。右上角“+”创建新的测试会话；`放弃当前修改` 丢弃当前草稿（先核对选中文件）。此阶段尚不测试 Agent 写模型、执行数据查询、校验和发布；这些能力尚未开放。

实际入口回归：`npm run test:modeling-context:playground`。报告位于 `.runtime/semantic-agent-playground/checks/`，测试会执行样本模型 SQL、通过实际“新建建模对话”按钮创建会话、发送一次真实请求并核对草稿同步及模型版本。回答质量仍单独人工审核。

## 运行方式

在项目根目录执行。测试宿主使用端口 3092，3081 主站不需要重启。

```powershell
node scripts/sync-component-boundaries.mjs
./scripts/start-semantic-agent-test.ps1
npm run test:modeling-context
npm run test:modeling-context:agent
npm run test:modeling-context:browser
```

修改工具实现或运行指令后，用 `./scripts/start-semantic-agent-test.ps1 -Restart` 重启已核实的 3092 测试进程。

真实模型与浏览器测试需要现有 DSH 模型配置、8096 数据服务，以及包含至少两个已保存模型的数据库语义项目。每次运行创建新的原生测试会话和项目绑定，读取真实元数据，不改模型、不查询远端业务行、不发布。会产生真实模型调用用量。

## 三类验证

| 层次 | 脚本 | 实际覆盖 |
| --- | --- | --- |
| DSH 运行时 | tests/modeling-context-runtime.test.mjs | 真正的 Context、SystemPrompt、ToolRuntime、defineTool、createScope 与 restrict；后端使用受控测试数据，覆盖权限、固定来源、过期、版本变化和并发切换 |
| 真实 Agent | tests/modeling-context-live.mjs | 原生 Preset、已配置真实模型、真实项目绑定和数据服务；经实际 HTTP 接口设置编辑器状态，无模拟工具回包 |
| 浏览器闭环 | tests/modeling-context-browser.mjs | 在真实工作台选模型、修改未保存 YAML，依靠前端自动同步，从原生聊天框发送请求，核对模型实际调用与返回草稿 |

真实 Agent 场景包括普通建模请求、同一会话切换对象、未保存修改、选择真实数据库表、缺少编辑器上下文、明确指定其他模型。可用 `--cases=missing-editor,explicit-target-differs` 只重跑受影响场景。

## 验收标准

- Agent 主动调用上下文工具，原生可见工具只有 modeling_context。
- 返回的项目、对象、数据来源、字段、版本和草稿与独立后端读取或浏览器状态一致。
- 过期或缺失不能伪装成有效上下文，项目连接不能替代模型实际来源。
- 测试前后全部已保存模型保持一致；没有模型写入或发布工具。
- 单独阅读最终回答，检查目标理解、事实依据与澄清是否合理。工具断言通过不等于回答质量全部通过。

API 场景报告位于 `.runtime/modeling-context-live/`；浏览器报告和截图位于 `.runtime/modeling-context-browser/`。原始失败与修复前的回答保留，人工回答复核另写 response-review.json。

## 本轮发现并修正

- 官方 ToolRuntime 拒绝包含 undefined 的 JSON 输出；已修正可选字段的默认值。
- 测试 Preset 的延迟配置按宿主 profile 解析路径；已修正 persona 与插件路径。
- 用户明确目标时仍重复询问；已区分目标歧义和工具能力缺口。
- 把“未同步上下文”误说成“没有草稿”；已明确未知与不存在的区别。
- 读到来源版本后仍建议补版本；返回结构显式标明固定版本，运行指令区分模型版本和来源版本。
- 把已存在的说明误认为新增草稿修改；工具增加基于 YAML 解析的差异摘要，区分注释、格式与实际定义变化。

本阶段不验收创建、编辑、校验和发布能力，也不证明真实数据质量。回答简洁程度与建模建议质量需随后续能力继续评估。

## 本轮结果（2026-10-13）

- 8 项新版官方运行时测试、27 项相关回归检查通过，共 35 项。
- 6 种真实模型请求场景通过工具调用与数据断言；两项回答问题修订后单独复测。
- 实际工作台、原生输入框、前端自动同步、真实 LLM 调用形成闭环；最后一次记录在 `.runtime/modeling-context-browser/2026-10-13T04-02-05.532Z/`。
- 尚未通过全部回答质量验收：最后一次回答准确引用了差异摘要，但另有一句“逐字一致”，与 textChanged=true 矛盾。工具结果和草稿实际状态正确，回答仍需改进，详见该目录 response-review.json。
