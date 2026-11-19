import { chartSpecSchema, chartChangesSchema, querySchema } from './operations.mjs';
import { sheetOptionsSchema, exportOptionsSchema } from './files.mjs';

/** The DSH skill appendix is generated from the same definitions as validation. */
export function renderContractGuide() {
  const p=chartSpecSchema.properties;
  return `\n## 共享接口契约（由 analysis-contracts 自动生成）

- 创建支持：${Object.keys(p).join('、')}。
- 更新支持：${Object.keys(chartChangesSchema.properties).join('、')}。未提供的值保留；通道和 filters 可用 null / [] 清空。
- sort：${p.sort.enum.join(' / ')}。${p.sort.description} 无 y 度量时不能指定顶层升降序。
- stack：${p.stack.enum.join(' / ')}；不接受 true / false。
- 图表 filters：field 加 oneOf / notIn / range / timeRange，四选一。查询筛选使用 fid/rule，两者不能混用。
- range/timeRange：恰好两个数值或 null，下界不能大于上界；timeRange 使用毫秒时间戳。
- 查询排序：by 是数组，sort 只允许 ascending / descending，不接受 asc / desc。
- 计算字段：${p.computed.items.oneOf[0].properties.expr.description}
- 查询表达式（agg=expr）读取以字段 ID 为键的原始数据：用 sum(f4)/sum(f3)*100。图表 computed.expr 通过图表适配器解析字段名称：用 sum("不良数")/sum("产量")*100。两种表达式的字段寻址不能混用，ID 以 inspect 为准。
- 查询计算度量的完整结构是 {"field":"sum(f4)/sum(f3)*100","agg":"expr","asFieldKey":"rate"}，没有 field_expr 键。新图表的计算字段尚无实际 ID，通道用它的 name，例如 y="不良率(%)"，不能写 y="fid:不良率(%)"。
- 只改标题或图形时直接 changes={"name":"新标题"} 或 {"mark":"line"}；不要重复提交未变的 x/y/computed。若要按度量给分类排序，在目标分类轴字段对象中指定 sort；月份按时间顺序默认省略 sort。当前 changes 不支持定义计算字段，通道的 aggregate 也不接受 expr。
- 不要假设完整 SQL 数据库函数均可用；例如当前 GW 计算内核不支持 NULLIF。先查询聚合分母，零分母项不计算比例并明确报告。
- 工具接口不接收完整 IChart 或 config/layout；不要把 GW 内部格式混入简洁配置。

创建示例（实际字段 ID 以 inspect 为准）：
\`\`\`json
${JSON.stringify(chartSpecSchema.examples[0],null,2)}
\`\`\`
筛选、聚合、排序查询示例：
\`\`\`json
${JSON.stringify(querySchema.examples[0],null,2)}
\`\`\`

Excel options 参数：${Object.keys(sheetOptionsSchema.properties).join('、')}。headerRow、column 从 1 开始；字段类型为 text/number/date/boolean。多工作表必须选择 sheet。公式缺少结果默认阻止导入，只有明确选择 missingFormula=blank 才作为空值。
Excel 导出参数：${Object.keys(exportOptionsSchema.properties).join('、')}。scope=query 使用同一 workflow 结构，不能提供 limit/offset；scope=chart 提供 chartId 和 expectedRevision，复用保存图表的计算逻辑，保留图表自身 limit；下载文件有效期 30 分钟。
analysis_capabilities 可按 charts/query/files 主题返回共享参数结构。analysis_validate_chart 创建时只传 spec，修改时传 chartId+changes；两者都需要 datasetId+expectedRevision，不保存、不提交草稿、不占用 operationId。复杂计算图表先预检查再正式提交；纯改标题无需重复预检查。
analysis_chart_data 使用 datasetId+chartId+expectedRevision 读取保存图表的计算结果。有未保存编辑时返回 DRAFT_CONFLICT，请用户完成保存，不能改用旧配置伪装为当前结果。它不证明页面已经显示，也不包含透视布局或堆叠后的几何信息。
analysis_query / analysis_chart_data 返回 returnedRowCount、hasMore、nextOffset；hasMore=true 是不完整预览。翻页沿用相同数据版本、图表版本和查询；大数据用导出接口，不循环拼接模型结果。
参数错误返回 ok=false、error.code、error.message、error.details.path，以及可用时的 example。按指出的位置修正参数，不要盲目试错，也不需要通过读取 GW 内部源码猜参数。failed 状态不能当作已保存；修改内容后使用新的 operationId。版本冲突仍须重新读取状态、判断用户意图。
`;
}
