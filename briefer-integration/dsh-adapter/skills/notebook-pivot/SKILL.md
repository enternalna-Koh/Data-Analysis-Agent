---
name: notebook-pivot
description: 在 Notebook 中用真实固定数据设计、修改和核验可手工编辑的多维透视表。用于交叉表、行列分组、多指标、小计总计、展开收起与透视筛选；普通明细表无需使用。
---

## 交付对象

用户要求“多维表、透视表、按工站和异常分组、各线体横向对比”时，交付 Notebook 内真正可编辑的 GW 透视视图。用 `briefer_write_pivot`，不用 Markdown 画表，不用 Python pivot 后的宽表冒充交互透视表，不自行拼接 GW histories。仅要求原表预览时仍用正式 DataFrame 表格，不强制透视化。不是飞书式协作数据库、录入表单或 Excel 原生 PivotTable 导出。

## 设计与来源

1. 复用当前会话 Notebook，读取 revision、已有块和 `briefer_list_outputs`。核对完整性、过期状态、真实生产块与字段，用 `briefer_read_output` 看少量实际行。已有合适固定输出直接绑定；只有缺少维度/派生量时才写一个必要准备块。不能从预览前 20 行做整表统计。
2. 内部明确：此表回答哪个问题；行维度由外到内的顺序；列维度；每个指标的聚合与单位；筛选范围；小计总计和数字格式。清晰需求直接执行，不要求用户确认每个配置。
3. 缺少用户要求的维度就找正确明细，不猜字段、不用汇总结果制造明细。技术设计不作为正式报告章节；标题说明业务范围即可。

## 配置工具

`briefer_write_pivot` 使用 `input={producerBlockId,outputName,binding:"upstream"}`（需要固定历史版本时才 pinned）。`pivot` 必填完整 `rows`、`columns`、`metrics`；字段采用真实 key 或 `fid:<key>`。每个指标必须指定 aggregate，可选 label。`metricAxis` 支持 rows/columns；`filters` 采用真实字段和值；`showTotals` 控制小计与总计；`allowCollapse` 控制层级展开收起；`numberFormat` 如 `,.2f`。

行列、指标、筛选和样式全部放在工具参数的 `pivot` 对象内；顶层只放 documentId/blockId/chartId/input/presentation/expectedRevision/operationId 等块参数。不能把 filters 或 rows 等放到顶层，也不能重复提交两份配置。参数校验失败时工具尚未写入，按错误修正参数再调用。

需要按指标排序时，明确传 `pivot.sort={axis:"rows",direction:"descending"}`（或 `ascending`）：被排序轴必须恰好一个维度，对侧没有维度且放置全部指标，排序依据是对侧的第一个指标。行维度排序时指标在 columns；列维度排序用 `axis:"columns"` 并把 `metricAxis` 设为 rows。不支持交叉维度、嵌套维度的全局排名，也不支持指定第二指标或并列值的二级顺序；不能自行拼接 histories。多个指标时把用户要求排名的指标放在第一位。

省略 `sort` 会保留维度、轴和首指标都未变的有效人工排序；若已有排序不能安全保留，工具明确报错且不写入。此时根据用户意图指定新的受支持排序，或用 `pivot.sort={direction:"none"}` 明确清除（不传 axis），不要省略参数反复重试。清除后使用核心默认维度值顺序。

上游 SQL/Python 已排序不代表透视表沿用该顺序。用户明确要求 Top N 时先在完整来源上正确计算并固定这 N 个成员，再为单维透视配置相应指标排序；工具本身不截断数据。成员/数值正确和页面排序正确分别核验。没有用户要求不额外添加排名；并列成员按已确认业务规则在上游选择，不声称此排序工具支持二级顺序。

- 原始明细条数用 `{field:"gw_count_fid",aggregate:"sum",label:"记录数"}`；输入已按异常汇总的“次数/记录数”要对该真实字段 `sum`，不能把汇总行数当原始次数。
- 不默认所有数值都求和。金额/累计时长通常 sum，平均值 mean，去重对象数 distinctCount；比率按业务分子分母计算后再设计，不能平均百分比。DT 多记录可重叠，累计时长不是整线去重停机时间，也不是 OEE。
- 用户给了日期/班次就保留原口径。工作日与 Start time 不等同；夜班按已确认工作日筛选。没有选定值时不能套用其他 Notebook 的日期。
- 默认完整分类，不截成 Top15/Top N。最多每侧 4 层维度、8 个指标、20,000 行完整固定输入；超限应如实说明，先在上游按所需维度汇总并保留正确分子分母，不能把截断结果称为全部。
- 设置 `presentation={role:"result",purpose:...,question:...}`。新块自动运行；更新已有块传 `autoRun:true` 只运行此 GW 块，源数据未变不重跑 SQL/Python。
- 追问先 `briefer_read_pivot` 读取真实设计，再按原 blockId/chartId 修改。完整提交行列指标；未提供的筛选/样式保留，清除筛选明确传 `filters:[]`。其他图表视图保留，不更换整个块的 input。用户手工修改的设置也是当前事实。

示例（真实字段已经读取且单位已确认才使用）：
```json
{"rows":["Station","Issue Description"],"columns":["Line"],"metrics":[{"field":"DT分钟","aggregate":"sum","label":"累计异常分钟"},{"field":"gw_count_fid","aggregate":"sum","label":"记录数"}],"metricAxis":"columns","showTotals":true,"allowCollapse":true,"numberFormat":",.2f"}
```

## 必须核验后交付

收到 runId 跟踪终态，不重复提交。运行成功后 `briefer_read_pivot`：
- `verified=true`，input/source 与刚确认的来源、版本、记录数一致；保存的行列、指标、筛选与需求相符。
- 查看 leaf 的代表性组合和 grandTotal；启用小计时检查 subtotals。平均值/去重数由源记录重新计算，不能把分组结果相加当总计。
- `leafOrder.isDisplayOrder=false`：leaf 行序只是聚合证据顺序，不是网页行序，也不是排名证据。`verified=true` 仅核验聚合数值；`design.sorting` 报告保存配置的推断和限制，`renderedOrderVerified=false` 表示未观察浏览器。默认无字段 sort 时按维度值升序建层级树。现有 GW 手工指标排序只作用于选中轴末层，使用对面轴首个指标；有交叉维度时还取决于对侧首个可见路径，不能称为所有层级或全表总额排名。没有真实展示证据，不在标题或回复中承诺网页已按指标排序。
- 返回证据有分页，hasMore 仅表示返回页未读完；不表示表被截断。精确核对指定组合或全部项目时按 nextOffset 继续读取。
- `verified=false` 的 NOT_RUN/STALE_INPUT 说明还没完成；只修复受影响块。空结果如实呈现，不更换筛选凑数据。

主 Agent 用同一只读工具独立核验专家交付。固定输入与保存的配置是可复现依据，读工具计算的是当前配置证据，不宣称新建了 Python 固定输出。没有用户要求不额外物化/导出。完成后打开当前 Notebook，简短说明“已生成，可直接调整行、列和指标”；只有影响业务判断的限制才补充。

用户只要透视结果时，准备块的原始数据预览也属于技术详情。交付前核对其 visibility，必要时用 briefer_set_presentation 设置 codeHidden=true、resultHidden=true；不能只藏代码却把整张准备表摊开。用户明确要求保留原表预览或手工展开的块不改。只修正展示开关，不因此重新运行源数据。
