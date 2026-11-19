---
name: notebook-execution
description: 创建、导入、修改、运行或修复 Notebook SQL/Python Cell 时加载。保持顺序依赖、固定输出、同一次运行身份、真实计算和草稿保护；不负责决定展示内容。
---

# 执行与结果校验

任何“相等/相近/一致/更高/更低”或因果说明，必须独立核对字段业务含义、单位、计算公式、分母、数据范围和实际值，不能照抄上游报告或回执结论。不同量纲指标（如金额与份数）不得因数字相近解释业务关系；quantity 恒为 1 仅能推出同范围销量等于明细行数，销售额还取决于单价，不能推出金额与销量相等或接近。相关或数值重合本身不证明因果。汇总对账“一致”仅限相同业务指标、单位和范围；没有必要或证据不足就不添加此类关系推断。优先复用有效数值证据独立核对，新比率或比较须实际计算，不凭心算，也不为复述已有结果重复全量查询。

输入：真实来源/版本、问题和指标口径、目标文档/块、用户约束。首次写入还须加载 notebook-presentation，为新增 AI 块填写用途分类。

## 顺序和修改

- 读 capabilities 和最新 revision，修改原块先读完整源码；sourceTruncated 时按 nextSourceOffset 取全。保留未要求修改的人工内容，修改沿用 documentId/blockId。
- read_document 的目录分页只传 documentId、blockOffset/blockLimit；源码分页必须同时传实际 blockId 与 sourceOffset/sourceLimit。没有 blockId 时不要传 sourceLimit 来缩短目录结果。
- 完整新 SQL/Python 块默认自动运行；已有块修改默认只保存，需要执行时明确 autoRun=true。仅保存任务使用 autoRun=false。先等上游成功、读取输出再创建依赖块；不先写整份含未验证变量的长 Notebook。
- 写入/导入/运行工具会最多等待 8 秒，只读取已提交的同一 runId。若返回 runObservation.terminal=true、execution.status=succeeded 且无 error/documentChanged，直接核对 execution.outputRefs，不重复 get_state，也不为已知 outputId 再 list_outputs。成功回执的 outputPreview 最多附 2 个固定输出、各 10 行、合计 12KB，额外观察最多 1.5 秒；status=ready 时可直接核对已返回的字段和值，缺少所需内容才 read_output。只有 allRowsReturned=true 才已读取该输出全表；部分预览不证明无例外或全量分布。unavailable 只表示额外读取未确认，原计算成功不变，继续读取同一输出，绝不重新执行。GW 的 boundOutput 是其上游输入，不是新生成的数据；仍须 compute_gw 或 read_pivot 核验显示值。
- 只有回执仍为 queued/running/capturing/cancelling、缺少终态或观察失败时，才 get_state 跟踪原 runId；等待超时不代表计算失败，也不重复 run_block/run_document。runObservation.documentChanged=true 时先 read_document 核对修改，不把 currentRevision 直接当自己的写入版本。run_block scope=onwards 可从原块下跑；刷新不执行。服务中断不自动重跑。
- 当前 Notebook 在执行或捕获结果期间禁止任何块修改，独立查询和 Markdown 也不能并发写入。采用“提交一次 → 使用回执真实终态，未完成才查同一状态 → 核对 outputPreview 或按需 read_output → 下一次写入”；不要用 get_result 的错误响应轮询。EXECUTION_BUSY/RESULT_NOT_READY 时回到该 runId 的 get_state，不重复提交或立即连发同一读取。
- 每次修改使用 expectedRevision 与 operationId；相同请求重试沿用 operationId。DRAFT_CONFLICT/VERSION_CONFLICT 重新核对人工草稿，不能只换 ID 强制覆盖。同一失败基于具体证据最多修复两轮，保留原块，不不断追加失败副本。

## 数据与计算

- 导入共享数据/模型引用固定版本，不内嵌整份 JSON。现有输入块可复用就不重建。当前附件原样使用 list_project_files 同一条 fileId/version/sha256 记录返回的 notebookPath；相对路径也有效，不加 `/files/` 等猜测前缀，不改回原名或复用旧任务同名变量。读取失败只重新核对本项目绑定，禁止 glob/rglob、跨目录扫描、按名称/扩展名挑首个文件或 `os.listdir` 回退；共享内核中路径可读不等于来源正确。凭据由后端解析，不写进代码、Prompt 或参数。
- 外部 SQL 首次生成前读取 capabilities.databaseSql，使用连接实际方言。SQL_*_NOT_SUPPORTED 的具体函数/语法/类型不等于多条查询；根据原块和错误修复，不更换业务来源或口径绕过失败。SQL 无法表达的重整形可在受支持查询后由 Python 完成。
- 本地 SQL 设置 isFileDataSource=true，表名为真实 pandas DataFrame 名。SQL outputName 是同一 Notebook Python 内核变量，下游直接引用，如 `result = monthly_orders.copy()`。Python 指定 outputName 保存结果 DataFrame；提交前静态核对 outputName 与本单元格实际在顶层作用域创建或赋值的 pandas.DataFrame 变量名逐字符一致。仅 display(other_df) 不会建立声明的输出变量，旧内核中的同名变量也不能替代本次赋值；这项核对只检查将提交的代码，不额外执行探针。input/binding 仅用于 GW，不猜 REST/环境变量，不加未要求的 probe。真实 NameError 或内核重启时先核对并重跑原上游。
- Python 使用 `display(df)` 生成 VTable 结构化输出，print 仅日志；display 不保证额外的临时检查表成为固定快照，数据读取只使用本次真实 outputRefs 中的名称/ID，不能猜 dataframeName。该次代码真实执行的 assert 随 succeeded 终态通过，不反复 get_result 确认；若主 Agent 必须查看检查明细，另设明确的验证输出。准备/校验表即使被捕获，也按 presentation 收起，不自动成为正文。大表可 display(df.head(50))，保留完整 DataFrame/outputName，明确预览不是全量；不使用手写 HTML/to_string 伪造表格。
- 输出绑定是创建代码的智能体职责，不是用户配置步骤。每次写 Python 必须同时传 outputName：清洗块绑定最终清洗表（如 orders_clean），月度汇总绑定最终月表（如 monthly_sales）；下游分析沿用该结果与口径。不要把原始表、最后 display 的检查表或内存中的其他表当成主输出。只有纯文字、图片或明确不需要保存表格的代码才传 outputName=""。同一 Cell 多次 display 不代表每张表都有独立固定输出；不同业务表优先拆成各自的结果块并显式设置 outputName，再用 list_outputs/read_output 分别确认可读的 outputId。Top N 展示之前保留完整汇总表的独立 outputName 和完整固定输出，排名块由它派生，不能只保存 head(N) 或用内存变量代替全量证据。修复旧块先读完整代码确定用途、补齐绑定，再按依赖顺序运行并核对；不要只隐藏警告、随意选表或要求用户逐格填变量。
- 合计、占比、环比、排名、趋势差分、例外计数必须执行 SQL/Python，不从明细心算。优先复用同口径、完整、未过期的计算输出；不足时复用真实变量生成 verification 依据表、display 并设置 outputName。按需验证分组与总体一致、零分母、并列与全部例外，不能嵌入预期答案。
- 累计最高不证明每期最高，总体增长不证明逐期增长，“唯一”须有完整例外计数。不得为展示方便擅自清除异常、填零或改变分母。

## 固定证据与交接

运行终态成功后核对生产块、runId、字段、行数、关键值和 completeness/stale。这些证据来自成功回执的 outputPreview 或同一固定 outputId 的实际读取，不要求依次调用 get_result/list_outputs/read_output。get_result 仅用于尚未给出的运行/错误详情；list_outputs 仅用于缺输出引用；read_output 用于缺少的字段和值。已有输出的业务范围未变，不为了获取相同字段重复读取。同名变量后来被覆盖不改变历史 outputId。capabilities 返回快照限制；截断应在上游聚合或缩小范围，不能冒充完整结果。空结果保留 schema，零行不代表指标等于零。

read_output 的 outputId 优先从成功回执的 execution.outputRefs 按生产块、输出名和 runId 选取真实 UUID；回执未提供时再 list_outputs。没有输出就等待/核对运行，不传变量名、runId、blockId 或 placeholder 占位。ID 格式合法也不代表属于该文档，仍须使用本次工具返回值；历史输出继续核对 completeness/stale，不能凭 ID 存在判定可复用。

仅在后续计算需要图表筛选/聚合结果时 materialize_gw，取得新输出后引用；图表筛选不写回源数据。只有明确要求独立数据集时 publish_result，记录真实数据集与版本。普通 Notebook 分析不发布。

输出真实 blockIds/runId/终态/outputIds、字段/行数/完整性、计算口径及未解决项。仅有 requested/已保存不宣称运行或显示成功。只读或禁止运行时不新增计算，只说明已有结果与未计算项。
