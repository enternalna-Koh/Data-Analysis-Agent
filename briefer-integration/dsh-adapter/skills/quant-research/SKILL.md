---
name: quant-research
description: 对已上传的行情/因子/收益率 CSV/XLSX 执行防自欺量化研究：策略回测与摩擦/IS-OOS 审计、截面多因子 Point-in-Time 体检与合成、多资产组合 OOS 滚动配置与尾部风控；先探测，使用确定性结果，不自动入库，不构成投资建议。
---

# 量化研究与风控审计（方向 1+2+3）

1. **先选原件并探测**：主 Agent 用 `analysis_list_files` 确认本次上传的持久原件 `fileId`，再调用 `analysis_quant_profile({fileId,sheet?,frequency?,annualizationFactor?,currency?})`。多工作表按 `SHEET_REQUIRED` 列出的真实表名询问，不猜。明确核对识别表型、日期范围、推断频率与年化系数（股票日频 252、加密 7 日 365、周频 52、月频 12）、重复键、乱序、零成交量、未复权疑似除权跳空及疑似未来列名；不把缺失或 `-`/`N/A` 当 `0`。
   - **宽表先确认单位**：根据用户或数据源确认 `matrixValueKind` 为 `price`（价格/净值）或 `return`（小数单期收益率），使用宽表基准时独立确认 `benchmarkMatrixValueKind`。分析和导出都要传相应参数；`null` 或 `QUANT_MATRIX_VALUE_KIND_REQUIRED` 时询问，不按数值大小猜。
2. **执行确定性研究**：有足够证据后调用 `analysis_quant_analyze({fileId,mode,...})`（`mode` 为 `backtest` / `factor` / `portfolio` / `full`）：
   - **策略回测（`backtest`）**：内核强制 `T` 日信号在 `T+1` 成交（`shift(1)` 不可绕过），并拦截高危未来列名（`LOOKAHEAD_SUSPECTED`）。如实汇报零摩擦 / 基准摩擦 / 2× 压力摩擦三档表现、样本内/样本外（IS/OOS）夏普衰减、Walk-Forward 窗口及参数邻域稳定性，不得挑选最好参数或删去摩擦成本。
   - **截面多因子（`factor`）**：严格 Point-in-Time 截面标准化，前向收益从 `T+1` 起算；合成权重（`rolling_icir`）仅使用过去已实现窗口。如实汇报 IC / RankIC / ICIR、t 统计量、分层单调性、Alpha 衰减预警（`alphaDecayWarning`）与共线性告警（`|corr| >= 0.70`），注明多重检验风险。
   - **多资产组合（`portfolio`）**：全部基于 OOS 滚动历史窗口 Ledoit-Wolf 收缩协方差再平衡，扣减真实换手成本。如实汇报等权 / 最小方差 / 风险平价 / 约束最大夏普的对比、常态 vs 下跌日条件相关性（`tailCorrelationSpike`）、VaR / CVaR（正值损失口径）及 Half-Kelly 参考上限。
   - **报告降级与成本**：`next_close_approx` 是收盘/期间收益近似，不是开盘成交；遇到 `PRICE_BASIS_MISMATCH` 先核对同口径开收盘列。分组只用信号日评分；注明 `missingReturnPeriods` 和 `longShortMissingReturnPeriods`，不要把缺失导致的空绩效当成零。换手费用包含首次建仓；回测对账使用未舍入的逐笔费率。
3. **Notebook 固定文件交接**：先加载 `notebook-workflow`，在当前文档中用 `briefer_list_project_files` 核对 `analysis_quant_analyze` 返回的同一条 ready 记录（`file.fileId/version/sha256`）。主 Agent 调用 `briefer_prepare_file_analysis({documentId,fileId,fileVersion,sha256,operationId})`，绑定的是生成的量化产物 JSON（`quant-analysis-*.json`），不是原始行情表。成功后委派专家，把绑定回执（含 `notebookPath`）、真实分析回执与 `notebook.charts` 配置移交。专家加载本技能使用下方校验函数读取固定表，**禁止调用 `analysis_quant_*` 工具、绕过 `shift(1)` 或手工重算指标**；按回执固定图表配置调用 `briefer_write_gw_block` 绑定 Python 输出并核对数据。已有其他文件或数据库绑定的 Notebook 不覆盖。
4. **受控导出**：仅当用户明确要求 Excel 审计报告时调用 `analysis_quant_export` 返回 `file.downloadUrl`；纯导出任务从 `profile → export` 直接交付，不额外创建 Notebook。严禁伪造下载链接或由模型手写 Excel。
5. **边界与合规声明**：普通量化研究只保存项目文件产物，不建表、不写业务数据库，不抓取外部实时行情，不执行自动下单；每次结论必须明示摩擦假设、告警项，以及「历史统计与模拟回测不代表未来实盘收益，本工作台仅用于量化研究与风控审计，不构成投资建议」。

## 读取固定的 Notebook 量化产物

只把同一条已绑定项目记录返回的 `notebookPath` 和 `sha256` 传入下述函数。不模糊搜索目录或执行文件中的字符串。

```python
import hashlib
import json
from pathlib import Path
import pandas as pd


def load_quant_table(notebook_path, sha256, table_name):
    raw = Path(notebook_path).read_bytes()
    if hashlib.sha256(raw).hexdigest() != sha256:
        raise ValueError("量化产物指纹不匹配，请核对当前项目文件。")
    payload = json.loads(raw)
    if payload.get("format") not in (1, 2) or not isinstance(payload.get("tables"), dict):
        raise ValueError("不是受支持的量化研究产物。")
    rows = payload["tables"].get(table_name)
    if not isinstance(rows, list) or len(rows) == 0:
        raise ValueError(f"量化产物中缺少表或为空：{table_name}")
    frame = pd.DataFrame.from_records(rows)
    for col in frame.columns:
        if col in (
            "date", "period", "tier", "factor", "label", "method", "asset", "symbol", "code",
            "ticker", "ts_code", "index_code", "scenario", "side", "status", "reason", "key",
            "note", "experimentId", "portfolioId", "runId", "fileId",
        ):
            continue
        series = frame[col]
        if pd.api.types.is_bool_dtype(series) or pd.api.types.is_numeric_dtype(series):
            continue
        non_null = series.dropna()
        if non_null.empty:
            continue
        if any(isinstance(v, (bool, dict, list)) for v in non_null):
            continue
        if any(
            isinstance(v, str)
            and len(value := v.strip()) > 1
            and value.startswith("0")
            and not value.startswith("0.")
            and value.isdigit()
            for v in non_null
        ):
            continue
        converted = pd.to_numeric(series, errors="coerce")
        if converted.notna().sum() == non_null.shape[0]:
            frame[col] = converted
    return frame
```

## 从 Notebook 拉取外部历史行情（可选预处理）

当用户明确要求直接拉取外部历史行情后再进入量化研究时，Jupyter 内核已预装 `akshare`、`yfinance`、`ccxt` 及标准化辅助模块 `quant_market`（默认免 API Key，不暴露或写入任何密钥，也不写业务数据库）：

- **A 股历史行情（AKShare）**：`quant_market.fetch_a_share("000001", start_date="2023-01-01", adjust="hfq", provider="auto")`（默认后复权 `hfq_open` / `hfq_close`，也可选前复权 `qfq` 或不复权 `""`；`provider="auto"` 默认日频优先腾讯 `tx`，自动回退新浪 `sina` / 东财 `em` 以避免东财限流，单次仅使用单一数据源确保复权常数一致，也支持显式指定 `provider="tx"|"sina"|"em"`）。
- **美股 / 全球 ETF（yfinance）**：`quant_market.fetch_us_stock("AAPL", start_date="2023-01-01", auto_adjust=True)`（生成 `adj_open` / `adj_close` 同口径复权列）。
- **加密货币（CCXT）**：`quant_market.fetch_crypto("BTC/USDT", exchange="okx", timeframe="1d", limit=365)`（默认使用公开行情接口）。
- **多标的宽表（组合配置）**：`quant_market.fetch_multi_asset_prices(["AAPL", "MSFT", "NVDA"], source="yfinance", start_date="2023-01-01")`。
- **时间与缺价**：起止日期均包含在内。股票保守排除交易所当地当天，加密按 UTC 完整日线分页，周/月仅保留完整周期。加密不传起点默认最近 365 根，传起点后从该日起算；`limit` 为上限。禁止将日内数据直接用于日频回测。若组合缺价，先查来源或明确选择完整区间，不可删期、填零或补未来价格。
- **落盘并交接研究**：调用 `quant_market.save_to_project(df, "market_hfq.csv", workspace_id=project_id)`，仅使用当前已绑定项目的 `projectId`（`p_` 加 24 位十六进制，可从“在新标签页打开当前笔记本”的链接取得）。不得从共享目录、数据集目录或其他项目推测。无法确认时仅用 `upload=False` 本地保存。CSV 首行的 `__market_source` 记录来源与口径，不作因子或资产。上传上限 12 MB，核实回执后以 `fileId` 依次执行 `analysis_quant_profile` → `analysis_quant_analyze` → `analysis_quant_export`，不得绕过 `shift(1)` 或混用复权口径。

## V2 自主研发闭环：数据湖、安全 DSL、红队审查与盘后模拟盘

当启用 `quant-engine`（V2）执行自主量化研发闭环时，所有 9 个 `analysis_quant_*` 工具均受 `quant-research` 技能前置门禁与三层硬 RBAC 管控：

1. **三层硬 RBAC 职责隔离（宿主强制校验，违者返回 `403 QUANT_ROLE_FORBIDDEN`）**：
   - **`data-analyst`（主 Agent，非子 Agent）**：可调用除 `analysis_quant_experiments({action:"record_review"})` 外的全部量化工具，并通过原生 `quant_research` / `quant_critic` 委派入口调度研究员与独立红队审查员、绑定 Notebook、管理已过审实验的模拟盘与最终交付；**严禁代替 `quant-critic` 写入审查结论**。
   - **`quant-researcher`（量化研究员，独立预设或 `quant_research` 深度 1 子 Agent）**：可执行 `profile` / `analyze` / `export` / `sync_universe` / `lake_status` / `validate_dsl` / `job_status`，以及 `experiments` 的只读与查重（`list` / `get` / `check_duplicate`）、`paper` 的只读查询（`status` / `signals`）；**严禁自审 `record_review` 或操作模拟盘写入（`promote`/`update`/`pause`）**。
   - **`quant-critic`（独立红队审查员，独立预设或 `quant_critic` 深度 1 子 Agent）**：仅限只读核验（`profile` / `lake_status` / `validate_dsl` / `job_status`、`experiments` 的 `list`/`get`/`check_duplicate`、`paper` 的 `status`/`signals`）及**全平台唯一有权写入 `analysis_quant_experiments({action:"record_review"})`**；严禁调用 `analyze` / `export` / `sync_universe` 或写入模拟盘。
   - 其他角色（`briefer`、`notebook-workflow`、`gw-visualizer`、`semantic-*` 及未受量化工具掩码约束的一般子 Agent）一律禁止调用任何 `analysis_quant_*` 工具。
2. **闭环 SOP**：
   - **查重与数据源核验**：先调 `analysis_quant_experiments({action:"list"})` 查看同项目历史实验避免重复试探；查数据湖状态 `analysis_quant_lake_status`（必要时 `analysis_quant_sync_universe` 增量同步 PIT 数据，仅写数据湖研究卷）或核验上传文件 `analysis_quant_profile`。
   - **纯因果因子 DSL 校验**：使用自定义因子表达式前，先调用 `analysis_quant_validate_dsl` 通过词法、AST 安全性与纯因果约束校验，拦截未来位移与非法语法。
   - **确定性审计与原子实验登记**：调用 `analysis_quant_analyze`（支持 `backtest` / `factor` / `portfolio` / `cn_portfolio_backtest` / `full`，可附 `hypothesis` 记录研究假设），引擎在计算前原子预留同项目同市场单调 `trialsCount` 并自动写入实验记忆库（注册表存储不可写时显式报错 `503 QUANT_LAKE_UNAVAILABLE`，绝不静默跳过）；异步任务通过 `analysis_quant_job_status` 按项目严格隔离查询进度。
   - **Fail-Closed 5 票否决制硬红队审查**：由独立红队 `quant-critic` 逐项核查（1）Top 5% 交易日收益集中度（`top5pct_return_concentration`）、（2）Newey-West t / DSR / PBO 多重检验（`statistical_multiple_testing`）、（3）2× 摩擦 / 1000 万容量 / 涨跌停拦截率（`friction_and_liquidity_capacity`）、（4）2022 危机与尾部最大回撤（`tail_and_crisis_drawdown`）、（5）历史策略日收益相关性 `> 0.85` 查重（`duplicate_return_correlation`）。每项检查采用四态（`passed` / `triggered` / `not_applicable` / `insufficient_evidence`），**任意红线触发或关键证据缺失均硬拒绝 `verdict="approved"`（`409 QUANT_CRITIC_REJECTED`）**；签发 `waived` 时必须提交非空实质性 `reviewNotes`（≥20 字符）与完整结构化 `waiver` 对象（逐项解释所有阻断项且在有效期内）。真实审查记录同步写入 JSON 产物 `tables.red_team_audit` 与 Excel `红队审查记录` Sheet。
   - **盘后模拟盘（零实盘交易）**：仅当实验通过完整红队审查（`approved` 且证据齐全，或有效未过期的结构化 `waived`）后，方可经 `analysis_quant_paper({action:"promote"})` 晋升至盘后虚拟账本；后续按交易日历连续逐日执行 `signals` / `update` / `status` / `pause`（历史 `signals` 查询只读不覆盖活动目标，跳日结算直接拒绝，历史日重放返回当日精确持仓与信号快照）。所有模拟盘响应明示 `liveTradingEnabled: false`，严禁实盘下单。
