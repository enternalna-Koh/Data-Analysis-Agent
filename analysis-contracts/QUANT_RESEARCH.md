# 量化研究契约（方向 1+2+3）

本契约定义 `analysis_quant_profile`、`analysis_quant_analyze` 与 `analysis_quant_export` 的输入校验、反泄漏边界与导出规范，覆盖三个确定性量化研究模块：

1. **策略回测与真实度审计（`mode: "backtest"`）**：强制 `T` 日信号在 `T+1` 执行（`shift(1)` 不可绕过），拦截疑似未来列名（`LOOKAHEAD_SUSPECTED`），同步产出零摩擦、基准摩擦、2× 压力摩擦三档曲线，以及严格不重叠的样本内/样本外（IS/OOS）、滚动前向验证（Walk-Forward）和参数邻域稳健性审计。
2. **截面多因子体检与合成（`mode: "factor"`）**：严格 Point-in-Time 截面去极值/标准化与可选行业中性化，前向收益从 `T+1` 起算，输出 IC / RankIC / ICIR、分层单调性、滚动 IC 衰减（Alpha Decay）预警、相关性共线性预警，以及仅使用严格历史已实现窗口的 `rolling_icir` 无泄漏合成。
3. **多资产组合配置与尾部风控（`mode: "portfolio"`）**：基于样本外滚动窗口 Ledoit-Wolf 收缩协方差，在盒约束下确定性求解并滚动再平衡对比 `equal_weight`、`min_variance`、`risk_parity` 与 `max_sharpe`，并输出常态 vs 下跌日条件相关性（尾部共振检验）、VaR/CVaR、边际风险贡献与 Half-Kelly 参考上限。

## 输入与数值口径

- **日内与缺价保护。** 日内行情须先按交易日聚合，否则返回 `QUANT_INTRADAY_UNSUPPORTED`。组合的共同起始价格仅作锚点，之后任一所选资产缺少可用收益则返回 `QUANT_PORTFOLIO_GAP`，不删期、不生成误导性绩效或导出。`profile` 仍可检查缺价。约束只允许等权时提示各方法无法区分。
- **Notebook 外部行情。** `quant_market` 是分析前的可选采集工具，起止日期均含当日，排除当地未结束交易日。加密按 UTC 零点校验连续日线，单次最多 10000 天。持久 CSV 上传必须显式传入当前项目的 `workspace_id`，以回执校验原件；`upload=False` 仅在本地保存。历史固定产物不会自动修正，旧数据需重新核对和分析。

- **宽表单位必须确认。** 时间列后每列一个资产时，主文件明确传 `matrixValueKind: "price"`（正数价格/净值，按相邻水平转换为简单收益率，首行仅为起点）或 `"return"`（单期简单收益率，例如 `0.01` 表示 1%）。另传宽表 `benchmarkFileId` 时，独立指定 `benchmarkMatrixValueKind`。`profile` 可在未确认时返回 `matrixValueKind: null` 和提醒；`analyze` / `export` 返回 `QUANT_MATRIX_VALUE_KIND_REQUIRED`，不生成产物。`price_converted_to_return` 表示已按价格/净值换算。长表不需要这两个参数。
- **不混用开收盘价口径。** 自动映射先选收盘价，再找同口径的开盘价；未复权、通用复权、明确前复权与后复权不相互替用。显式选列不匹配返回 `PRICE_BASIS_MISMATCH`。无完整同口径价格时，回测标记 `next_close_approx`，因子前向收益在不能使用同口径开收盘价的区间按期间收益复合。列名识别不能替代对数据商实际复权规则的确认。
- **持仓先于收益。** 因子分层只用信号日可用的评分定组。持仓次期不可计价时不换标的、不填零，也不跳过缺失期后重新年化。受影响分组的绩效和整体分层单调性返回 `null`，并报告 `missingReturnPeriods`；若多空任一腿受影响，多空绩效也返回 `null`，报告 `longShortMissingReturnPeriods`。未受影响的分组照常报告，IC 仍基于可配对样本。
- **首次建仓也计费。** 按总换手（目标权重变化绝对值之和）乘以单边费率，初始持仓按零计。组合的再平衡次数不含首次建仓。回测逐笔 `feeImpact` 与 `totalFeeSum` 保留原计算精度，Excel 格式只改变显示；费率合计不是毛净累计收益差。
- **XLSX 日期。** 映射的日期列可按工作簿的 1900/1904 日期系统读取数字序列号，按日取值；不存在的日期不会作为有效观测。CSV 不将数字序列号解释成 Excel 日期。

## 边界声明

- 支持当前项目持久化文件 `fileId`（CSV / XLSX）与 V2 持久化量化数据湖 `universe` 二选一互斥输入，不读写业务数据库，不执行实盘自动下单。
- V2 确定性计算内核（`quant-engine`）新增：
  - **安全因子 DSL**：AST 静态拦截负滞后、非整数字面量窗口、黑名单未来列名与任意代码执行（`QUANT_DSL_LOOKAHEAD` / `QUANT_DSL_FORBIDDEN`）。
  - **统计严谨度**：重叠前向收益强制采用 Newey-West (HAC, Bartlett 核) 修正显著性，并输出 PSR / DSR / BH-FDR / CSCV-PBO；真 Purged Walk-Forward 在每折训练窗独立拟合，敏感性扫描严格限制在样本内（`sensitivityScope: "in_sample_only"`）。
  - **A 股多因子与组合撮合（`mode: "cn_portfolio_backtest"`）**：涨停拒买、跌停/停牌锁仓顺延、ST/次新过滤、卖出单边印花税（默认 5 bps）与 ADV 平方根冲击成本、三档资金容量评估与风格归因拆解。
  - **美股/全球 ETF 配置 V2（`mode: "portfolio"`）**：扩展至 8 套确定性方法（新增 `hrp`、`black_litterman`、`min_cvar`、`mvo_turnover`），支持大类组约束（不可行报 `QUANT_INFEASIBLE_CONSTRAINTS`，严禁静默回退）、时变 `DGS3MO` 无风险利率、EWMA Vol-Target、`T+1` 开盘执行、历史危机切片与定种 Block Bootstrap。
- 中间产物以带 SHA-256 指纹的 JSON 存入项目文件目录，经 `briefer_prepare_file_analysis` 交接给 Notebook 展示；多 Sheet 审计 Excel 经认证且校验项目范围与指纹的路由下载。
- 历史统计与模拟回测不代表未来实盘收益，不构成投资建议。
