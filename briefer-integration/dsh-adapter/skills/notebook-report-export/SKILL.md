---
name: notebook-report-export
description: 用户要求按工作日与白班/夜班导出报警 Excel，或查找已有报表时使用；生成沿用表2/表3样式、自动补齐缺少项目的持久报表及下载链接，明确要求时可选通用汇总。只负责导出部分，不能替代用户要求的 Notebook 分析展示。
---

# 报警报表导出

导出部分由主分析员直接调用网站确定性工具，不用 Python、Shell 或手拼模型预览生成文件。纯导出不委派 Notebook 专家、不创建或修改 Notebook，也无需加载 Notebook 的执行/展示流程；本技能不扩大当前角色的工具权限。

纯导出的对话就是完整入口：附件、工作日和班次已明确时直接生成，不要求用户打开报表面板、填写表单或再次确认默认模板。只有缺失必填信息或来源确实不唯一时才简短询问。

用户同时要求 Notebook 分析或展示分析过程时，主 Agent 走 notebook-workflow 与 notebook-presentation 委派专家完成可见分析，本技能仅处理明确要求的 Excel 交付。仅纠正为“在 Notebook 展示”不构成重新导出请求；已有同源同口径报表可查后复用对账，不自动生成新报表。专家可在 Notebook 从原始 Excel 全量计算分析结果，但不代替网站生成导出文件；两项交付分别验收。

## 输入与来源

- 使用 `analysis_list_files` 精确确认用户本次附件的项目 `fileId`，同时核对名称、版本及可用的附件身份信息。同名、最近在线或旧分析中的文件不能替代当前附件；来源不唯一才简短澄清。
- **工作日 `date` 和班次 `shift` 必填。** 日期为 `YYYY-MM-DD`，按源数据的“工作日”列筛选，不能改用“开始时间”的日历日期。班次仅 `白班` 或 `夜班`。用户或其当前选择未明确提供时，一次简短询问缺项，不默认今天、最新有数据日期或某班次。
- 可选筛选只沿用本次明确选择的 `lines`、`stations`、`instances`、`issues`；未选则省略，不从旧任务补入条件。`analysis_preview_file` 仅核对结构和少量样例，不代表完整数据，不用预览行数推断总数或无数据。
- 多工作表时用预览确认原始报警数据所在工作表，并显式传 `sheet`；仍不明确则只询问这个选择，不拼接不同工作表。
- 报表格式默认 `layout:"template"`（省略也相同），沿用用户表2/表3的样式和已有项目顺序，缺少的异常/工站由网站服务沿用相同样式自动新增。用户明确选择“通用汇总”才传 `layout:"standard"`，不自行用通用重排替代模板；保留样式不等于固定原行数、复制旧统计值或复刻原始数据。

## 生成与核对

实际调用 `analysis_generate_alarm_report({fileId,date,shift,layout?,sheet?,filters?})`，其中 filters 仅含上述已确认的数组筛选。工具从当前项目原始 Excel 读取全部筛选后明细，按选定格式生成两个持久下载地址；导出文件的统计由网站服务完成，模型不拼接文件或编造链接。

通用汇总按 `Station → IssueDescription` 分组，以 `Line/Instance` 分列，统计次数与 `DT（秒）/60` 的分钟数；空异常归未填写，所有筛选后记录计入通用小计。模板格式保留已有项目顺序，并自动补齐缺少项目以覆盖本次筛选结果，不因旧模板缺行而漏掉异常/工站；是否实际全覆盖必须核对回执，不能只根据明细总数推断。缺失线体等按服务回执说明，不能把缺失数据伪装为已统计的 0。

读取成功回执的 `date`、`shift`、`layout`、`source.filename`、`counts.rowCount/totalSeconds/totalMinutes` 和 `warnings`。counts 是筛选后明细总量；模板另看 `templateCoverage.matchedRows/unmatchedRows/totalRows`，只有实际返回 matchedRows=totalRows 才能说明覆盖全部，未覆盖则说明缺口，不能称已完成全覆盖。新增数可用 `templateCoverage.addedIssueCount/addedStationCount` 简述，没返回就不猜。下载链接取 `files.summary.downloadUrl`、`files.details.downloadUrl`，文件名分别取其 `filename`。查找已有产物用 `analysis_list_alarm_reports({})`；无 layout 的旧报表是通用汇总，不能标为模板。来源或筛选不一致的历史报表不能当作本次成果。

## 交付与失败

用一两句说明工作日、班次、报表格式与实际明细总数，并给 `[汇总报表](实际summary地址)`、`[明细报表](实际details地址)`。模板同时简述“汇总覆盖 matchedRows/totalRows 条”，按实际需要加新增项目数；未覆盖记录说明缺口，有重要 warning 再简述一句。不要称原数据完全复刻，也不在缺少覆盖证据时声称全部汇总完成，机器 ID、内部路径和日志留在工具回执，不写长分析过程。

上述是导出部分回执；混合请求还须按 notebook-delivery 验收 Notebook 的实际表格、图表和结论，下载成功不代表 Notebook 分析完成。工具 preview 是截取样例，不是全量排名；Notebook 排名必须从完整筛选数据计算。

`REPORT_NO_DATA`（无数据）只说明所选工作日、班次及筛选没有匹配记录，不自动改选其他日期/班次，不生成假 0 报表。参数或来源错误只按实际错误修正；缺项询问用户。失败、链接缺失或生成未完成时不能声称可下载；不要把网站生成完成说成文件已下载到用户电脑。
