# Semrush 外贸选词与候选品：工具和数据口径

## 输入与回执

三个 `analysis_semrush_*` 工具仅对加载 `semrush-trade-research` 的数据分析主 Agent 开放；项目从宿主会话确定，不接受模型传 `projectId`、路径或 URL。输入是当前项目目录中的持久 `fileId`。支持首行为表头的 UTF-8 逗号/分号 CSV（可带 BOM）和 XLSX；每份文件最多 12 MiB、10 万数据行、256 列、200 万格，超过任一限制即拒绝。多工作表先探测，收到 `SHEET_REQUIRED` 后以确切表名指定 `sheet`。使用逐关键词的 SEO 明细，不使用混合 AI Prompt 搜索量或按主题汇总的文件；非点号小数 CSV 建议改用数值单元格的 XLSX。

| 工具 | 输入与结果 |
| --- | --- |
| `analysis_semrush_profile` | `fileId`，可选 `sheet`、`reportType`、已确认的 `market`、`currency`。返回来源 ID/版本/SHA-256、映射列/无关列、工作表、市场/设备、币种状态、异常与缺失率、行对账和最多 10 行样例。 |
| `analysis_semrush_analyze` | 同上；可加 `gapFileId/gapSheet`、`ownDomain`、`baselineFileId/baselineSheet`、筛选、种子、权重、聚类参数。返回前 10 个非汇总桶词簇、前 15 个词、口径、快照摘要，以及固定 `file` 和 `notebook` 配置。完整词簇在项目 JSON。 |
| `analysis_semrush_export` | 分析同参，直接导出 5 张工作表，提供历史快照时为 6 张。`file.downloadUrl` 需登录，下载同时核验项目、生成文件名和实际 SHA-256；不提供 HTTP 分析 RPC。 |

四种 `reportType`：`keyword_magic`、`keyword_gap`、`organic_research`、`position_tracking`，默认 `auto`。表型不明确时先核对列再显式指定。Gap 至少有两列域名排名，必须确认哪列是己方。快照把本期传 `fileId`、历史传 `baselineFileId`，两者须是同市场、同设备、同覆盖口径；已知市场或设备冲突返回 `SNAPSHOT_MISMATCH`，元数据缺失时告警而不是推断一致。不知道市场则标 `unspecified`。`$` 单独出现不足以认定 USD；未知/冲突 CPC 保留原始值但不参与 CPC 评分、词簇 CPC 聚合或跨期 CPC 涨幅。无汇率换算。

## 评分与选品口径

- `totalRows = validRows + duplicateRows + droppedRows`，此对账发生在业务筛选前。原词与规范化词分列，词库默认保留同一词首次有效行；Organic Research 另保留 URL 证据，使用最佳排名与按 URL 去重的流量合计。缺失 KD/CPC 不当作 0。Trend 按原导出 12 期顺序解析，峰值索引不代表绝对月份。
- 五项默认权重：需求 30%、意图 25%、易度 25%、动量 10%、竞品缺口 10%。用户显式传权重时，未提供的因子视为 0。正权重按实际可测因子重归一化；个别行缺值再按行重归一化，`partial_score` 提醒不能把缺失当低分。没有能计分的正权重因子不进入排行。需求和同币种 CPC 用中位分位秩，高 CPC 是商业意图代理信号，不是广告成本优势。季节脉冲单独标记，不当持续增长。
- 采购/比价词与实体分离，显式种子优先，之后按词项和字符 TF-IDF 相似度归组；仅自动比较共享低频词项的候选，不能保证识别同义词、多语翻译或真实 SKU。`clustering` 默认阈值 0.38、最小簇 2、最多 200 个输出簇；被合并的尾部汇总桶不参与选品象限/执行清单。可用 `productSeedGroups` 纠正已知品类。
- X 为按搜索量加权的 KD，Y 为簇内词机会分的均值；以本批可绘词簇各轴中位数分界并按象限着色。无可绘数据时只交付表，不能补造点。跨期 KD 预警为上涨至少 10 个百分点；CPC 涨幅至少 25% 仅在两期同已确认币种时比较。机会分以各期样本为参考，只作相对信号，不作因果、成交或 ROI 结论。

## 文件、Notebook 和可选入库参考

`profile` 不写结果；`analyze/export` 只保存项目文件和 SHA-256。Notebook 先由主 Agent 通过 `briefer_list_project_files → briefer_prepare_file_analysis` 绑定本次词簇 JSON，再委派专家使用返回的 `notebookPath`/SHA-256 验证并读取为 `semrush_clusters`，用同一表构建 GW，不重算分数或导入共享数据集。纯导出不建 Notebook。文件模式不能与现有数据库/语义交接混用。

以下仅是用户**另行授权入库后**可参考的语义口径，不是自动执行的 DDL 或模型：

| 参考表 | 粒度、键和口径 |
| --- | --- |
| `semrush_keywords` | 每个 `snapshot_id × market × device × keyword_norm` 一行。保留文件 ID、版本、SHA-256、原始行号、`keyword_raw`、`intent`、`cluster_id`、`volume`、`kd`、`cpc`、`currency`、`opportunity_score`、缺失标记。同一快照的多 URL 证据分开保存。 |
| `semrush_clusters` | 每个 `snapshot_id × market × device × cluster_id` 一行。保留 `keyword_count`、`total_volume`、`volume_weighted_kd/cpc`、`cluster_opportunity_score`、`quadrant`、`recommended_channel` 与汇总桶标记；不可当商品销量直接求和。 |

`snapshot_id` 应区分导出覆盖范围及分析配置；保留采集日期（未提供则空）和生效权重。不同市场/设备/快照不直接混算；CPC 聚合需固定币种并排除未知/冲突值，权重仅用有值词的搜索量。搜索量合计不是去重后的市场规模，选品另核对询盘、转化、毛利、MOQ、物流、合规及供应可行性。
