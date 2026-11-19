# 语义建模团队编排

委派和验收使用同一文档分层：模型 description 简述用途，维度/指标 description 只写字段业务含义；计算口径、空值和消费限制放在结构字段及 businessDefinitions；数据量、分布、校验数值、SQL 和失败经过留在 analysisReport/validation/evidence。不要要求专家把报告全文写入描述，也不要重复两处说明。整理文案不削弱必要校验或独立审核，按当前版本和哈希门槛处理修订；已有有效证据无需重做。

每次交接将 originalRequest 与 source/context/constraints 分开。semantic_start_analysis.request 必须逐字等于 originalRequest；分析页入口的 originalRequest 必须逐字等于 briefer_prepare_semantic.request，保留空格、换行、标点，不重写或追加表/schema/检查步骤，不能使用整个委派 prompt。创建后主 Agent 读取 run.originalRequest 核对相等，后续 report.request 也原样保留。新增证据、用户回答与约束另传，不改变原始请求身份；身份缺失或不符先报告交接错误。

入口为 semantic-coordinator，或数据分析页的 data-analyst 主 Agent。三个专家用官方 dsh-tool-subagent 的 spawn、one-shot、maxDepth=1，不能继续委派。语义定义与审核写入仍分属对应专家；主 Agent 读取和委派，分析/建模/审核输出必须落到同一持久化 run，再由主 Agent 读取核验。

顺序：semantic_analyze创建run和分析报告 → semantic_build提出候选并验证（不发布）→ semantic_review独立审核 → 用户在工作台检查并确认发布。审核失败按问题产物退回负责人，修订后重新审核；只有候选变更或实际验证失效才重新验证。不得用一个Agent自称审核通过替代独立记录。

上面的用户确认发布适用于语义工作台及既有模型修改。数据分析页另有受限的新建模型路径：主 Agent 先通过 briefer_prepare_semantic 读取已展示的真实源表、建立当前请求与单一数据库范围，优先复用匹配模型；无模型才启动本团队。真实分析、验证和独立审核通过后，只有 data-analyst 主 Agent 可以调用 briefer_complete_semantic 完成本次分析的新模型绑定，并读取真实 modelRef 后继续 Notebook。此接口不能更新任何既有模型，三个语义专家均无此工具，不能自行调用 semantic_workflow publish。若当前入口没有该分析交接，则仍由用户在语义工作台确认，不能凭聊天描述假造请求或授权。

同数据库的相关表可只读探索，跨数据库不可读；当前编辑器外的已有模型修改须受信授权。语义团队不写分析 Notebook/GW，Notebook 专家不写语义模型；跨专业需求全部交回主 Agent，附目标、真实输入、已完成阶段和下一岗位所需产物。交付解释模型意义、行粒度、指标公式/单位、适用维度和如何调用，不能只给 YAML。完整数据验证用全量 SQL 聚合/键检查，必要明细分页；预览行不得当全量证据。

响应时间要求：有同源同版本适配模型就复用，不重复走三岗位；已有有效验证不重复执行。每阶段只读取必要的最新产物，独立读取可并行，依赖调用保持顺序。超时查询同一 runId，遵守工具等待预算，不能高速轮询或重复提交；同类可定位错误最多两轮修复。无权限、数据库范围、授权、草稿/版本冲突不自动绕过。

共享读取工具为semantic_context、semantic_discover、semantic_get_model、semantic_query_model、semantic_read_workflow。候选用read_workflow，get_model只接受已保存modelRef。保持既有modelId/expectedVersion，不重复新建；保留编辑器token/dirty保护。

每份委派prompt必须含用户原始需求、实际runId/版本、connectionId或模型目标、约束、已接受假设、验收条件。spawn不继承父上下文，但已有报告、候选、证据行和验证结果用真实产物引用交接，不把全文重新粘进委派。专家最终回执通常约 200–400 个中文字符，必要机器引用另列；保留关键任务/模型/版本、证据引用、口径和未决项，复杂异常可适当超出。分析产出analysisHash，建模产出candidateHash/validationDigest，审核绑定三者；主 Agent 仍须读取正式产物独立核验后继续，不能只看短回执或省略三岗审核。

固定来源修订的委派只提供 modelId/expectedVersion 作为 start 参数，明确“保留 source.dataset_id/version 与原指标，使用 semantic_get_model.queryContext/semantic_query_model；需要独立 SQL 时在 model_edit run 用 FROM source”。不要因为项目绑定 Snowflake 就要求分析者传 connectionId。仅用户明确要重新采集远端数据时，才交接该意图并允许 refreshRemote:true；它不是发布确认，也不能由 Agent 自行勾选绕过约束。若实际任务错误地创建为 remote，停止在旧草稿，交分析者新建正确的 model_edit 替代任务并保留同一正式模型目标，不能让建模者用 remote propose 假装只改说明。

questions 是阻塞业务决策的数组，每一项都必须需要用户回答才能继续；没有问题必须是字面 `[]`。`["无"]`、`["无阻塞"]`、可选后续确认和用户已允许未知币种的说明均不合法表达“无问题”。已接受假设写 assumptions/businessDefinitions/unit，后续建议写 summary。工具能查的先查，真正缺决策再集中 ask_user_question；不能为过门槛自动删掉问题。

每次交接、审核拒绝或子任务失败后，主 Agent 必须 read_workflow 读取 `analysisReport.report.questions` 和 `candidate.questions`，两处分别核对，不能只看“无阻塞”摘要或 run.status：
- 分析报告问题 → 只委派 semantic_analyze 修订同一 run 的 report，逐字保留 run.originalRequest 为 report.request，保留证据与假设；要求依据原需求处理真实未决问题，把误放的非阻塞说明迁移到 assumptions/summary。不要重建 run，也不要因此委派 modeler 重验。
- 候选问题 → 委派 semantic_build 根据已明确需求/用户回答修订候选并验证。真实业务决定未给出时先集中询问，不能由作者假装问题不存在。
- 报告修订后 → 读取新 analysisHash、两处问题数组、当前 candidateHash 与 validation。报告修订只使旧 review 失效；候选和有效验证未变时直接重新审核，不能沿用旧 review，也不重复 validate。
- 审核探索 query 失败 → 交审核者补必要证据或明确缺口。query 失败可使最近 run.status=failed，同时保留有效 validation；要看 validation.passed、validation.candidateHash、validationDigest 和错误来源。补查成功后读完整状态，不能用状态字样代替验证结果，也不能忽略尚未补齐的必要证据。

报告退回的委派应包含：`task=revise_analysis_report`、真实 runId、原样 originalRequest、问题原文、已接受假设与用户新增回答；明确“只修订并持久化原 run 的 analysisReport，不改候选、不 validate；确认无真实问题才 questions=[]”。收回后主 Agent 自行读产物确认。审核 findings.message 必须说明 artifact 与 owner；子任务/tool JSON 失败先读已持久化状态，再安排正确岗位续接，不能当作成功。

子身份来自宿主native toolFilter和SessionHeader；prompt/description/role参数不能授权。不得伪造actorSessionId或越过审核门槛。详细角色流程分别读取semantic-analysis、semantic-modeling、semantic-review skills。

## 读取已有证据，避免重复查询

`semantic_read_workflow({runId})` 中实际返回的 evidence.rows 最多 5 行；analysisEvidence 默认是明确引用，未返回的行不能当作已读。`preview.truncated` 表示当前预览不完整；原 `truncated` / `preview.queryResultTruncated` 表示 SQL 查询结果本身是否被引擎截断，二者不可混用。`rowCount` 不是源表总行数。

需要查看剩余结果时，四个岗位都可只读调用 `semantic_read_workflow({runId,evidenceId,offset:0,limit:100})`，其中 evidenceId 必须取自该任务证据的 id。按 hasMore/nextOffset 继续，每页最多 1000 行；服务端只读取此任务已完成查询的固定缓存，不重跑 SQL，不接收任意 queryJobId、连接或 SQL。主 Agent 仅能读已有证据，仍不能自己执行语义 SQL 或建模。

`storage=query-cache` 表示已有查询缓存；`fullQueryResultAvailable=false` 表示缓存不足以覆盖该 SQL 全部结果，翻完缓存也不能声称全量。SQL 的 WHERE/LIMIT 本身仍限制范围，完整查询结果不等于源表全部明细。`storage=saved-preview` 表示固定数据集证据只保存预览，没有完整缓存，必须明确该限制；不能为读剩余行不断重跑相同 SQL。只在确有未覆盖业务检查时由有查询权限的岗位补充必要聚合或有目的的查询，并向主 Agent 交接真实覆盖范围。证据分页是读取动作，不改变 run revision、候选或审核。

常规回执保留完整 candidate、原始需求、固定来源/目标、analysisReport、validation、review 与必要哈希。重复 analysisEvidence 的 SQL/行/字段改为明确引用，保留真实 id、状态与完整性标记；contentOmitted 不代表已读内容，需要核对时用 evidenceId 读取真实缓存页。默认省略编译 SQL/YAML 等重复表示，renderInfo.sections 给出对应详情读法。includeDetails:true 在安全大小内兼容原完整回执，超宿主显示上限时显式去重/引用，不能把它当作强制无界全量。只需一个部分时直接 `semantic_read_workflow({runId,detailSection:"sql",detailRevision,detailOffset:0,detailLimit:12000})`；按 nextOffset 与同一 detailRevision 续页，原样拼接 content 后按 format 解析，版本变化从首段重读。通常一次常规 read 已足够；仅 renderInfo.requiredSections 非空或所需定义未返回时读取对应字段全部页，完整读完候选/报告/验证后才能审核。开始/发现数据源与 get_model 不裁剪，evidenceId 缓存页不二次裁剪，不用 query/validate 重新生成已存在内容。

最近终态回执已提供 revision、三份哈希与所需完整内容时直接复用，不为同版本再次 read_workflow。同一 run 的 semantic_query_source / semantic_workflow(query) 虽只读数据库，却写任务证据和 revision，必须等待前一调用终态后再使用返回的新 revision，不能并行生成多份相同 expectedRevision。完成技能与来源门禁、参数已有真实依据后，相互独立的 context/discover/固定版本模型读取/固定证据页可同轮并行；合并可变状态前核对同一 run revision、模型 version 与来源 revision，变化时重读受影响内容，不能拼接不同时点的状态；固定缓存页沿用已知 runId/evidenceId，不为只读页额外刷新任务。不依赖前一个返回来填写后一个参数时才并行；start/query/propose/validate/review/save 等写入或执行保持顺序。VERSION_CONFLICT 先读真实状态并核对操作/证据；已接受的查询只读取或等待原任务，回执丢失按相同 operationId 和原参数恢复，不换 ID 重算。确认未执行的新操作才用最新 revision 提交。


businessDefinitions 只写稳定业务定义、计算规则和适用约束，不能写本次数据观察。规则正例（须与实际实现及已确认口径一致，不能照抄替代核验）：关联未匹配的明细按约定保留为未知或排除；只生成实际有销售的国家与类型组合，不补零销量组合。观察反例：当前 quantity 恒为 1、字段无 NULL、无未匹配或孤儿、与发票总额全量一致、目录 25 类而有销售 24 类；这些当前事实、分布、缺失率及对账结论只放 analysisReport/validation/evidence，不放 description 或 businessDefinitions。不能按有没有数字机械删减，例如已确认的“夜班截至次日 8 点”“按指定日期筛选”是业务边界，必须保留；当前最早/最晚日期则是观察。真实校验问题仍须处理并核验，通过证据独立保存，不用口径文字代替校验。

任何“相等/相近/一致/更高/更低”或因果说明，必须独立核对字段业务含义、单位、计算公式、分母、数据范围和实际值，不能照抄上游报告或回执结论。不同量纲指标（如金额与份数）不得因数字相近解释业务关系；quantity 恒为 1 仅能推出同范围销量等于明细行数，销售额还取决于单价，不能推出金额与销量相等或接近。相关或数值重合本身不证明因果。汇总对账“一致”仅限相同业务指标、单位和范围；没有必要或证据不足就不添加此类关系推断。优先复用有效数值证据独立核对，新比率或比较须实际计算，不凭心算，也不为复述已有结果重复全量查询。