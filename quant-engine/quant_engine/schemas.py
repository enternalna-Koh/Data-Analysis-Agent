"""Strict Pydantic v2 request/config schemas aligned with analysis-contracts/quant-research.mjs & quant-v2.mjs."""

from __future__ import annotations

import datetime as dt
import math
import re
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .errors import (
    INVALID_QUANT_FILE,
    INVALID_QUANT_PARAMS,
    QUANT_INFEASIBLE_CONSTRAINTS,
    QuantEngineError,
    require,
)

ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
CURRENCY_RE = re.compile(r"^[A-Za-z]{3}$")

QuantMarket = Literal["cn_a", "us_etf", "global_etf"]
QuantUniversePool = Literal["csi300", "csi500", "csi1000", "cn_all", "us_core_etf", "custom"]
QuantMode = Literal["backtest", "factor", "portfolio", "cn_portfolio_backtest", "full"]
QuantStrategy = Literal["signal_column", "ma_cross", "momentum", "mean_reversion", "vol_target"]
QuantFrequency = Literal["auto", "daily", "weekly", "monthly"]
QuantMatrixValueKind = Literal["price", "return"]
QuantNeutralizeFactor = Literal["size", "industry", "beta", "vol"]
QuantOrthogonalizeMode = Literal["none", "symmetric"]
QuantFactorRebalanceMode = Literal["daily", "periodic", "overlapping"]
QuantFactorCombineMethod = Literal["equal", "rolling_icir", "ridge", "lightgbm"]
QuantPortfolioMethod = Literal[
    "equal_weight",
    "min_variance",
    "risk_parity",
    "max_sharpe",
    "hrp",
    "black_litterman",
    "min_cvar",
    "mvo_turnover",
]
QuantPortfolioRebalance = Literal["monthly", "quarterly", "drift_threshold"]
QuantRiskFreeMode = Literal["fixed", "time_varying_us_3m"]
QuantRiskFreeRateUnit = Literal["decimal", "percent"]
QuantExecutionTiming = Literal["next_open", "close_to_close"]
QuantStressScenario = Literal["2020_covid_crash", "2022_rate_hike_drawdown", "2023_regional_bank"]


def _validate_iso_date(value: str, label: str) -> str:
    if not ISO_DATE_RE.match(value):
        raise QuantEngineError(INVALID_QUANT_PARAMS, f"{label} 必须为 YYYY-MM-DD 格式。", {"field": label, "value": value})
    try:
        dt.date.fromisoformat(value)
    except ValueError:
        raise QuantEngineError(INVALID_QUANT_PARAMS, f"{label} 不是合法日期。", {"field": label, "value": value}) from None
    return value


def _validate_iso_date_order(start_date: str, end_date: str, prefix: str) -> None:
    _validate_iso_date(start_date, f"{prefix}.startDate")
    _validate_iso_date(end_date, f"{prefix}.endDate")
    require(start_date < end_date, INVALID_QUANT_PARAMS, f"{prefix}.startDate 必须早于 endDate。")


def _check_unique(values: list[str] | None, label: str) -> None:
    if values is not None and len(set(values)) != len(values):
        raise QuantEngineError(INVALID_QUANT_PARAMS, f"{label} 不能包含重复项。", {"field": label})


class _StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class DslExpressionItem(_StrictModel):
    name: str = Field(min_length=1, max_length=64)
    expression: str = Field(min_length=1, max_length=512)

    @model_validator(mode="after")
    def _validate_name(self) -> DslExpressionItem:
        require(
            bool(IDENT_RE.match(self.name)),
            INVALID_QUANT_PARAMS,
            f'自定义因子名 "{self.name}" 必须是合法标识符。',
            {"name": self.name},
        )
        return self


def _validate_dsl_items(items: list[DslExpressionItem] | None, label: str) -> None:
    if not items:
        return
    seen: set[str] = set()
    for item in items:
        if item.name in seen:
            raise QuantEngineError(
                INVALID_QUANT_PARAMS,
                f'{label} 不能包含重复的自定义因子名 "{item.name}"。',
                {"name": item.name},
            )
        seen.add(item.name)


class UniverseConfig(_StrictModel):
    market: QuantMarket
    pool: QuantUniversePool | None = None
    symbols: list[str] | None = Field(default=None, min_length=1, max_length=6000)
    startDate: str = Field(min_length=10, max_length=10)
    endDate: str = Field(min_length=10, max_length=10)
    excludeSt: bool = True
    excludeSuspended: bool = True
    minListDays: int = Field(default=60, ge=0, le=1000)

    @model_validator(mode="after")
    def _validate_universe(self) -> UniverseConfig:
        _validate_iso_date_order(self.startDate, self.endDate, "universe")
        if self.pool is not None and self.pool != "custom":
            require(
                (self.market == "cn_a" and self.pool in {"csi300", "csi500", "csi1000", "cn_all"})
                or (self.market in {"us_etf", "global_etf"} and self.pool == "us_core_etf"),
                INVALID_QUANT_PARAMS, "universe.market 与 pool 不匹配。",
                {"market": self.market, "pool": self.pool},
            )
        if self.pool is None or self.pool == "custom":
            require(
                bool(self.symbols and len(self.symbols) > 0),
                INVALID_QUANT_PARAMS,
                "universe 未指定内置成分池时必须提供 symbols。",
            )
        if self.symbols is not None:
            for sym in self.symbols:
                require(isinstance(sym, str) and 1 <= len(sym.strip()) <= 32, INVALID_QUANT_PARAMS, "标的代码无效。")
            _check_unique(self.symbols, "universe.symbols")
        return self


class FileSource(_StrictModel):
    kind: Literal["file"] = "file"
    fileId: str | None = Field(default=None, min_length=1, max_length=128)
    filePath: str | None = Field(default=None, min_length=1, max_length=4096)
    sheet: str | None = Field(default=None, min_length=1, max_length=31)
    matrixValueKind: QuantMatrixValueKind | None = None

    contentBase64: str | None = Field(default=None, min_length=4, max_length=16777216)
    filename: str | None = Field(default=None, min_length=1, max_length=255)
    sha256: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")

    @model_validator(mode="after")
    def _validate_file_source(self) -> FileSource:
        require(
            bool(self.fileId or self.filePath or self.contentBase64),
            INVALID_QUANT_PARAMS,
            'source.kind="file" 必须提供 fileId 或 filePath。',
        )
        if self.contentBase64 is not None:
            require(self.filePath is None and self.filename is not None and self.sha256 is not None,
                    INVALID_QUANT_PARAMS, "内联项目文件必须含 filename/sha256，且不能含 filePath。")
            require(bool(re.fullmatch(r"[^/\\]+\.(?:csv|xlsx)", self.filename, re.IGNORECASE)),
                    INVALID_QUANT_FILE, "项目文件名必须为无路径的 CSV/XLSX 名称。")
        else:
            require(self.filename is None and self.sha256 is None, INVALID_QUANT_PARAMS, "filename/sha256 必须与 contentBase64 同用。")
        return self


class UniverseSource(_StrictModel):
    kind: Literal["universe"] = "universe"
    universe: UniverseConfig | None = None
    market: QuantMarket | None = None
    pool: QuantUniversePool | None = None
    symbols: list[str] | None = Field(default=None, min_length=1, max_length=6000)
    startDate: str | None = Field(default=None, min_length=10, max_length=10)
    endDate: str | None = Field(default=None, min_length=10, max_length=10)
    excludeSt: bool | None = None
    excludeSuspended: bool | None = None
    minListDays: int | None = Field(default=None, ge=0, le=1000)

    @model_validator(mode="after")
    def _validate_universe_source(self) -> UniverseSource:
        flat_fields = [
            self.market,
            self.pool,
            self.symbols,
            self.startDate,
            self.endDate,
            self.excludeSt,
            self.excludeSuspended,
            self.minListDays,
        ]
        has_flat = any(v is not None for v in flat_fields)
        if self.universe is not None and has_flat:
            raise QuantEngineError(
                INVALID_QUANT_PARAMS,
                'source.kind="universe" 不能同时提供嵌套 universe 与平铺字段。',
            )
        if self.universe is None:
            require(
                self.market is not None and self.startDate is not None and self.endDate is not None,
                INVALID_QUANT_PARAMS,
                'source.kind="universe" 必须提供 market、startDate、endDate。',
            )
            # Validate via UniverseConfig
            self.to_universe_config()
        return self

    def to_universe_config(self) -> UniverseConfig:
        if self.universe is not None:
            return self.universe
        assert self.market is not None and self.startDate is not None and self.endDate is not None
        return UniverseConfig(
            market=self.market,
            pool=self.pool,
            symbols=self.symbols,
            startDate=self.startDate,
            endDate=self.endDate,
            excludeSt=True if self.excludeSt is None else self.excludeSt,
            excludeSuspended=True if self.excludeSuspended is None else self.excludeSuspended,
            minListDays=60 if self.minListDays is None else self.minListDays,
        )


DataSource = Annotated[FileSource | UniverseSource, Field(discriminator="kind")]


class LakeSyncRequest(_StrictModel):
    market: QuantMarket
    pool: QuantUniversePool | None = None
    symbols: list[str] | None = Field(default=None, min_length=1, max_length=6000)
    startDate: str = Field(min_length=10, max_length=10)
    endDate: str = Field(min_length=10, max_length=10)
    includeFinancialPit: bool = True
    includeMacroPit: bool = True

    @model_validator(mode="after")
    def _validate_sync(self) -> LakeSyncRequest:
        UniverseConfig(market=self.market, pool=self.pool, symbols=self.symbols, startDate=self.startDate, endDate=self.endDate)
        return self


class BacktestParamsConfig(_StrictModel):
    fastWindow: int | None = Field(default=None, ge=2, le=200)
    slowWindow: int | None = Field(default=None, ge=3, le=400)
    lookbackWindow: int | None = Field(default=None, ge=2, le=252)
    entryZ: float | None = Field(default=None, ge=0.2, le=5.0)
    exitZ: float | None = Field(default=None, ge=0.0, le=3.0)
    targetVol: float | None = Field(default=None, ge=0.02, le=2.0)
    maxLeverage: float | None = Field(default=None, ge=0.1, le=2.0)
    allowShort: bool = False

    @model_validator(mode="after")
    def _validate_params(self) -> BacktestParamsConfig:
        if self.fastWindow is not None or self.slowWindow is not None:
            fast = self.fastWindow if self.fastWindow is not None else 10
            slow = self.slowWindow if self.slowWindow is not None else 30
            require(fast < slow, INVALID_QUANT_PARAMS, "fastWindow 必须严格小于 slowWindow。")
        if self.entryZ is not None and self.exitZ is not None:
            require(self.exitZ < self.entryZ, INVALID_QUANT_PARAMS, "exitZ 必须严格小于 entryZ。")
        return self


class BacktestConfig(_StrictModel):
    strategy: QuantStrategy | None = None
    symbol: str | None = Field(default=None, min_length=1, max_length=128)
    signalColumn: str | None = Field(default=None, min_length=1, max_length=128)
    params: BacktestParamsConfig = Field(default_factory=BacktestParamsConfig)
    commissionBps: float = Field(default=10.0, ge=0.0, le=500.0)
    slippageBps: float = Field(default=5.0, ge=0.0, le=500.0)
    stressMultiplier: float = Field(default=2.0, ge=1.0, le=10.0)
    oosRatio: float = Field(default=0.30, ge=0.15, le=0.50)
    walkForwardSplits: int = Field(default=3, ge=2, le=8)
    embargoPeriods: int = Field(default=0, ge=0, le=60)
    riskFreeRate: float = Field(default=0.02, ge=-0.1, le=0.3)
    runSensitivity: bool = True

    @model_validator(mode="after")
    def _validate_bt(self) -> BacktestConfig:
        if self.strategy == "signal_column":
            require(
                bool(self.signalColumn and self.signalColumn.strip()),
                INVALID_QUANT_PARAMS,
                "strategy=signal_column 必须指定 signalColumn。",
            )
        return self


class FactorConfig(_StrictModel):
    factorColumns: list[str] | None = Field(default=None, min_length=1, max_length=50)
    dslExpressions: list[DslExpressionItem] | None = Field(default=None, min_length=1, max_length=30)
    forwardHorizon: int = Field(default=5, ge=1, le=60)
    quantiles: Literal[3, 5, 10] = 5
    standardize: Literal["rank", "zscore"] = "rank"
    winsorizeMad: float = Field(default=5.0, ge=0.0, le=20.0)
    neutralizeBySector: bool = False
    neutralizeFactors: list[QuantNeutralizeFactor] | None = Field(default=None, min_length=1, max_length=4)
    orthogonalize: QuantOrthogonalizeMode = "none"
    rebalanceMode: QuantFactorRebalanceMode = "daily"
    bufferPct: float = Field(default=0.0, ge=0.0, le=0.5)
    rollingIcWindow: int = Field(default=20, ge=5, le=120)
    combineMethod: QuantFactorCombineMethod = "rolling_icir"
    embargoPeriods: int = Field(default=0, ge=0, le=60)
    trialsCountOverride: int | None = Field(default=None, ge=1, le=100000)
    commissionBps: float = Field(default=10.0, ge=0.0, le=500.0)
    slippageBps: float = Field(default=5.0, ge=0.0, le=500.0)

    @model_validator(mode="after")
    def _validate_factor(self) -> FactorConfig:
        _check_unique(self.factorColumns, "factor.factorColumns")
        _validate_dsl_items(self.dslExpressions, "factor.dslExpressions")
        _check_unique(self.neutralizeFactors, "factor.neutralizeFactors")
        return self


class CnPortfolioBacktestConfig(_StrictModel):
    factorColumns: list[str] | None = Field(default=None, min_length=1, max_length=50)
    dslExpressions: list[DslExpressionItem] | None = Field(default=None, min_length=1, max_length=30)
    scoreColumn: str | None = Field(default=None, min_length=1, max_length=128)
    topK: int = Field(default=30, ge=1, le=500)
    weighting: Literal["equal", "score_weighted"] = "equal"
    rebalanceMode: Literal["periodic", "overlapping"] = "periodic"
    rebalanceDays: int = Field(default=5, ge=1, le=60)
    bufferPct: float = Field(default=0.0, ge=0.0, le=0.5)
    excludeSt: bool = True
    excludeSuspended: bool = True
    minListDays: int = Field(default=60, ge=0, le=1000)
    stampDutyBps: float = Field(default=5.0, ge=0.0, le=100.0)
    commissionBps: float = Field(default=2.5, ge=0.0, le=100.0)
    slippageBps: float = Field(default=5.0, ge=0.0, le=200.0)
    impactCoeff: float = Field(default=0.15, ge=0.0, le=5.0)
    impactCap: float = Field(default=0.05, ge=0.001, le=0.2)
    maxParticipationRate: float = Field(default=0.10, ge=0.01, le=1.0)
    capitalTiers: list[float] = Field(default_factory=lambda: [1e6, 1e7, 1e8], min_length=1, max_length=5)
    combineMethod: QuantFactorCombineMethod = "rolling_icir"
    neutralizeFactors: list[QuantNeutralizeFactor] | None = Field(default=None, min_length=1, max_length=4)
    orthogonalize: QuantOrthogonalizeMode = "none"
    forwardHorizon: int = Field(default=5, ge=1, le=60)
    walkForwardSplits: int = Field(default=3, ge=2, le=8)
    embargoPeriods: int = Field(default=5, ge=0, le=60)
    oosRatio: float = Field(default=0.30, ge=0.15, le=0.50)
    riskFreeRate: float = Field(default=0.02, ge=-0.1, le=0.3)
    runSensitivity: bool = True

    @model_validator(mode="after")
    def _validate_cn_bt(self) -> CnPortfolioBacktestConfig:
        require(bool(self.factorColumns or self.dslExpressions or (self.scoreColumn and self.scoreColumn.strip())),
                INVALID_QUANT_PARAMS, "cnPortfolioBacktest 至少需有 factorColumns、dslExpressions 或 scoreColumn。")
        _check_unique(self.factorColumns, "cnPortfolioBacktest.factorColumns")
        _validate_dsl_items(self.dslExpressions, "cnPortfolioBacktest.dslExpressions")
        _check_unique(self.neutralizeFactors, "cnPortfolioBacktest.neutralizeFactors")
        for tier in self.capitalTiers:
            require(10000.0 <= tier <= 1e11, INVALID_QUANT_PARAMS, "capitalTiers 必须在 [1e4, 1e11] 范围内。")
        for i in range(1, len(self.capitalTiers)):
            require(
                self.capitalTiers[i] > self.capitalTiers[i - 1],
                INVALID_QUANT_PARAMS,
                "cnPortfolioBacktest.capitalTiers 必须严格递增。",
            )
        return self


class GroupConstraint(_StrictModel):
    name: str = Field(min_length=1, max_length=64)
    assets: list[str] = Field(min_length=1, max_length=60)
    minWeight: float = Field(ge=0.0, le=1.0)
    maxWeight: float = Field(ge=0.0, le=1.0)

    @model_validator(mode="after")
    def _validate_group(self) -> GroupConstraint:
        require(self.minWeight <= self.maxWeight, INVALID_QUANT_PARAMS, f'组 "{self.name}" 的 minWeight 不能大于 maxWeight。')
        _check_unique(self.assets, f"groupConstraints[{self.name}].assets")
        return self


class BlView(_StrictModel):
    type: Literal["absolute", "relative"]
    longAssets: list[str] = Field(min_length=1, max_length=20)
    shortAssets: list[str] | None = Field(default=None, min_length=1, max_length=20)
    expectedReturn: float = Field(ge=-1.0, le=2.0)
    confidence: float = Field(ge=0.01, le=0.99)

    @model_validator(mode="after")
    def _validate_view(self) -> BlView:
        if self.type == "relative":
            require(
                bool(self.shortAssets and len(self.shortAssets) > 0),
                INVALID_QUANT_PARAMS,
                "relative 观点必须提供 shortAssets。",
            )
        else:
            require(self.shortAssets is None, INVALID_QUANT_PARAMS, "absolute 观点不能提供 shortAssets。")
        return self


class VolTargetOverlay(_StrictModel):
    enabled: bool = False
    targetVol: float = Field(default=0.10, ge=0.02, le=1.0)
    ewmaLambda: float = Field(default=0.94, ge=0.7, le=0.99)
    maxLeverage: float = Field(default=1.0, ge=0.1, le=2.0)
    minLeverage: float = Field(default=0.0, ge=0.0, le=1.0)

    @model_validator(mode="after")
    def _validate_vol_target(self) -> VolTargetOverlay:
        require(
            self.minLeverage <= self.maxLeverage,
            INVALID_QUANT_PARAMS,
            "volTargetOverlay.minLeverage 不能大于 maxLeverage。",
        )
        return self


class CustomStressScenario(_StrictModel):
    name: str = Field(min_length=1, max_length=64)
    startDate: str = Field(min_length=10, max_length=10)
    endDate: str = Field(min_length=10, max_length=10)

    @model_validator(mode="after")
    def _validate_dates(self) -> CustomStressScenario:
        _validate_iso_date_order(self.startDate, self.endDate, f"customStressScenarios[{self.name}]")
        return self


class PortfolioConfig(_StrictModel):
    assetColumns: list[str] | None = Field(default=None, min_length=2, max_length=60)
    methods: list[QuantPortfolioMethod] = Field(
        default_factory=lambda: ["equal_weight", "min_variance", "risk_parity", "max_sharpe"],
        min_length=1,
        max_length=8,
    )
    lookbackWindow: int = Field(default=60, ge=15, le=504)
    rebalance: QuantPortfolioRebalance = "monthly"
    driftThreshold: float = Field(default=0.05, ge=0.01, le=0.50)
    minWeight: float = Field(default=0.0, ge=0.0, le=0.5)
    maxWeight: float = Field(default=0.40, ge=0.05, le=1.0)
    groupConstraints: list[GroupConstraint] | None = Field(default=None, min_length=1, max_length=20)
    views: list[BlView] | None = Field(default=None, min_length=1, max_length=20)
    turnoverPenalty: float = Field(default=0.005, ge=0.0, le=1.0)
    riskAversion: float = Field(default=2.5, ge=0.1, le=20.0)
    tau: float = Field(default=0.05, ge=0.001, le=1.0)
    cvarAlpha: float = Field(default=0.95, ge=0.80, le=0.99)
    shrinkage: Literal["ledoit_wolf", "none"] = "ledoit_wolf"
    riskFreeRate: float = Field(default=0.02, ge=-0.1, le=0.3)
    riskFreeMode: QuantRiskFreeMode = "fixed"
    riskFreeRateUnit: QuantRiskFreeRateUnit | None = None
    volTargetOverlay: VolTargetOverlay | None = None
    stressScenarios: list[QuantStressScenario] | None = Field(default=None, min_length=1, max_length=10)
    customStressScenarios: list[CustomStressScenario] | None = Field(default=None, min_length=1, max_length=10)
    bootstrapSamples: int = Field(default=1000, ge=0, le=5000)
    executionTiming: QuantExecutionTiming = "next_open"
    downsideQuantile: float = Field(default=0.20, ge=0.05, le=0.40)
    commissionBps: float = Field(default=10.0, ge=0.0, le=500.0)
    slippageBps: float = Field(default=5.0, ge=0.0, le=500.0)

    @model_validator(mode="after")
    def _validate_portfolio(self) -> PortfolioConfig:
        require(self.minWeight < self.maxWeight, INVALID_QUANT_PARAMS, "minWeight 必须严格小于 maxWeight。")
        _check_unique(self.methods, "portfolio.methods")
        _check_unique(self.assetColumns, "portfolio.assetColumns")
        _check_unique(self.stressScenarios, "portfolio.stressScenarios")
        if self.groupConstraints:
            seen_names: set[str] = set()
            min_sum = 0.0
            for g in self.groupConstraints:
                if g.name in seen_names:
                    raise QuantEngineError(INVALID_QUANT_PARAMS, f'groupConstraints 不能包含重复组名 "{g.name}"。')
                seen_names.add(g.name)
                min_sum += g.minWeight
            if min_sum > 1.0 + 1e-6:
                raise QuantEngineError(
                    QUANT_INFEASIBLE_CONSTRAINTS,
                    f"大类资产组 minWeight 之和（{min_sum:.6f}）超过 1，约束不可行。",
                    {"minWeightSum": min_sum},
                )
        return self


class _BaseSourceRequest(_StrictModel):
    source: DataSource | None = None
    fileId: str | None = Field(default=None, min_length=1, max_length=128)
    filePath: str | None = Field(default=None, min_length=1, max_length=4096)
    universe: UniverseConfig | None = None
    sheet: str | None = Field(default=None, min_length=1, max_length=31)
    matrixValueKind: QuantMatrixValueKind | None = None
    benchmarkSource: FileSource | None = None
    benchmarkFileId: str | None = Field(default=None, min_length=1, max_length=128)
    benchmarkFilePath: str | None = Field(default=None, min_length=1, max_length=4096)
    benchmarkSheet: str | None = Field(default=None, min_length=1, max_length=31)
    benchmarkMatrixValueKind: QuantMatrixValueKind | None = None
    macroFilePath: str | None = Field(default=None, min_length=1, max_length=4096)
    frequency: QuantFrequency = "auto"
    annualizationFactor: float | None = Field(default=None, ge=1.0, le=366.0)
    currency: str | None = Field(default=None, min_length=3, max_length=3)
    dateColumn: str | None = Field(default=None, min_length=1, max_length=128)
    symbolColumn: str | None = Field(default=None, min_length=1, max_length=128)
    priceColumn: str | None = Field(default=None, min_length=1, max_length=128)
    openColumn: str | None = Field(default=None, min_length=1, max_length=128)
    returnColumn: str | None = Field(default=None, min_length=1, max_length=128)
    benchmarkColumn: str | None = Field(default=None, min_length=1, max_length=128)
    sectorColumn: str | None = Field(default=None, min_length=1, max_length=128)

    @model_validator(mode="after")
    def _validate_dual_source(self) -> _BaseSourceRequest:
        has_top_file = self.fileId is not None or self.filePath is not None
        has_top_universe = self.universe is not None
        has_source = self.source is not None

        if has_top_file and has_top_universe:
            raise QuantEngineError(
                INVALID_QUANT_PARAMS,
                "fileId/filePath 与 universe 不能同时传入，请二选一指定数据源。",
            )
        if has_source and (has_top_file or has_top_universe):
            raise QuantEngineError(
                INVALID_QUANT_PARAMS,
                "指定 source 时不能同时传入顶层 fileId/filePath 或 universe。",
            )
        if not has_source and not has_top_file and not has_top_universe:
            raise QuantEngineError(
                INVALID_QUANT_PARAMS,
                "必须通过 source 或顶层 fileId/filePath/universe 指定唯一数据源。",
            )

        require(not (self.benchmarkSource and (self.benchmarkFileId or self.benchmarkFilePath)),
                INVALID_QUANT_PARAMS, "benchmarkSource 与旧基准数据源不能混用。")
        if self.benchmarkSheet and not (self.benchmarkFileId or self.benchmarkFilePath):
            raise QuantEngineError(INVALID_QUANT_FILE, "benchmarkSheet 必须与 benchmarkFileId/benchmarkFilePath 同用。")
        if self.benchmarkMatrixValueKind and not (self.benchmarkFileId or self.benchmarkFilePath):
            raise QuantEngineError(
                INVALID_QUANT_FILE,
                "benchmarkMatrixValueKind 必须与 benchmarkFileId/benchmarkFilePath 同用。",
            )
        if self.currency is not None and not CURRENCY_RE.match(self.currency):
            raise QuantEngineError(INVALID_QUANT_FILE, "币种须为三字母代码，不接受货币符号。")
        return self

    def resolve_source(self) -> FileSource | UniverseSource:
        """Normalize top-level file/universe fields or explicit source into a unified DataSource."""
        if self.source is not None:
            if isinstance(self.source, FileSource):
                return FileSource(
                    kind="file",
                    fileId=self.source.fileId,
                    filePath=self.source.filePath,
                    contentBase64=self.source.contentBase64, filename=self.source.filename, sha256=self.source.sha256,
                    sheet=self.source.sheet if self.source.sheet is not None else self.sheet,
                    matrixValueKind=(
                        self.source.matrixValueKind
                        if self.source.matrixValueKind is not None
                        else self.matrixValueKind
                    ),
                )
            return self.source
        if self.universe is not None:
            return UniverseSource(kind="universe", universe=self.universe)
        return FileSource(
            kind="file",
            fileId=self.fileId,
            filePath=self.filePath,
            sheet=self.sheet,
            matrixValueKind=self.matrixValueKind,
        )


class ProfileRequest(_BaseSourceRequest):
    """Lightweight dataset profiling request."""


class QuantJobRequest(_BaseSourceRequest):
    """Unified V2 asynchronous quantitative research job request."""

    mode: QuantMode
    backtest: BacktestConfig | None = None
    factor: FactorConfig | None = None
    portfolio: PortfolioConfig | None = None
    cnPortfolioBacktest: CnPortfolioBacktestConfig | None = None
    projectId: str | None = Field(default=None, min_length=1, max_length=64)
    hypothesis: str | None = Field(default=None, min_length=1, max_length=1000)


class DslValidateRequest(_StrictModel):
    expressions: list[DslExpressionItem] = Field(min_length=1, max_length=30)
    availableColumns: list[str] | None = Field(default=None, min_length=1, max_length=200)

    @model_validator(mode="after")
    def _validate_items(self) -> DslValidateRequest:
        _validate_dsl_items(self.expressions, "dslValidate.expressions")
        return self


class WaiverDetails(_StrictModel):
    """Structured red-team risk waiver payload required when verdict == 'waived'."""

    waivedRules: list[str] = Field(min_length=1, max_length=20)
    riskJustification: str = Field(min_length=20, max_length=2000)
    acceptedBy: str = Field(min_length=2, max_length=128)
    basis: str = Field(min_length=8, max_length=1000)
    expiresAt: str = Field(min_length=10, max_length=10)
    ruleExplanations: dict[str, str] = Field(min_length=1)

    @model_validator(mode="after")
    def _validate_waiver(self) -> WaiverDetails:
        _validate_iso_date(self.expiresAt, "waiver.expiresAt")
        cleaned_rules: list[str] = []
        seen: set[str] = set()
        for idx, rule in enumerate(self.waivedRules):
            r = rule.strip() if isinstance(rule, str) else ""
            require(
                bool(r) and len(r) <= 128,
                INVALID_QUANT_PARAMS,
                "waiver.waivedRules 中的规则标识必须为非空字符串。",
                {"index": idx},
            )
            require(
                r not in seen,
                INVALID_QUANT_PARAMS,
                f"waiver.waivedRules 不能包含重复规则 \"{r}\"。",
                {"rule": r},
            )
            seen.add(r)
            cleaned_rules.append(r)
        for field_name, min_len in (
            ("riskJustification", 20),
            ("acceptedBy", 2),
            ("basis", 8),
        ):
            raw = getattr(self, field_name)
            stripped = raw.strip() if isinstance(raw, str) else ""
            require(
                len(stripped) >= min_len,
                INVALID_QUANT_PARAMS,
                f"waiver.{field_name} 至少需要 {min_len} 个有效字符。",
                {"field": f"waiver.{field_name}", "minLength": min_len},
            )
        for rule in cleaned_rules:
            explanation = self.ruleExplanations.get(rule)
            stripped_exp = explanation.strip() if isinstance(explanation, str) else ""
            require(
                len(stripped_exp) >= 12,
                INVALID_QUANT_PARAMS,
                f"waiver.ruleExplanations 必须为被豁免规则 \"{rule}\" 提供至少 12 个有效字符的逐项解释。",
                {"rule": rule, "field": "waiver.ruleExplanations"},
            )
        return self


class ExperimentRequest(_StrictModel):
    """Strict request schema for /v2/quant/experiments."""

    action: Literal["list", "get", "check_duplicate", "record_review"]
    projectId: str = Field(min_length=1, max_length=64)
    market: QuantMarket | None = None
    experimentId: str | None = Field(default=None, min_length=1, max_length=64)
    limit: int = Field(default=50, ge=1, le=200)
    verdict: Literal["approved", "rejected", "waived"] | None = None
    reviewNotes: str | None = Field(default=None, min_length=1, max_length=4000)
    triggeredRules: list[str] | None = Field(default=None, max_length=20)
    waiver: WaiverDetails | None = None
    dailyReturns: list[float] | None = Field(default=None, min_length=10, max_length=5000)
    drawdownTolerance: float | None = Field(default=None, ge=-0.99, le=-0.01)

    @model_validator(mode="after")
    def _validate_experiment_request(self) -> ExperimentRequest:
        require(
            bool(self.projectId.strip()),
            INVALID_QUANT_PARAMS,
            "experiments.projectId 不能为空。",
            {"field": "projectId"},
        )
        if self.action in {"get", "record_review"}:
            require(
                bool(self.experimentId and self.experimentId.strip()),
                INVALID_QUANT_PARAMS,
                f"experiments action={self.action} 必须提供非空 experimentId。",
                {"action": self.action, "field": "experimentId"},
            )
        if self.action == "record_review":
            require(
                self.verdict is not None,
                INVALID_QUANT_PARAMS,
                "record_review 必须提供 verdict。",
                {"field": "verdict"},
            )
            require(
                bool(self.reviewNotes and self.reviewNotes.strip()),
                INVALID_QUANT_PARAMS,
                "record_review 必须提供非空 reviewNotes。",
                {"field": "reviewNotes"},
            )
            if self.verdict == "waived":
                require(
                    self.waiver is not None,
                    INVALID_QUANT_PARAMS,
                    "waived 结论必须提供结构化 waiver 风险豁免对象（含 waivedRules、riskJustification、acceptedBy、basis、expiresAt、ruleExplanations）。",
                    {"field": "waiver"},
                )
            else:
                require(
                    self.waiver is None,
                    INVALID_QUANT_PARAMS,
                    "仅 verdict='waived' 时允许传入 waiver 对象。",
                    {"field": "waiver"},
                )
        elif self.waiver is not None:
            require(
                False,
                INVALID_QUANT_PARAMS,
                "仅 record_review(verdict='waived') 允许传入 waiver 对象。",
                {"field": "waiver"},
            )
        if self.action == "check_duplicate":
            require(
                self.dailyReturns is not None and len(self.dailyReturns) >= 10,
                INVALID_QUANT_PARAMS,
                "check_duplicate 必须提供至少 10 期 dailyReturns。",
                {"field": "dailyReturns"},
            )
        if self.dailyReturns is not None:
            for idx, val in enumerate(self.dailyReturns):
                require(
                    isinstance(val, (int, float))
                    and not isinstance(val, bool)
                    and math.isfinite(float(val))
                    and -1.0 <= float(val) <= 5.0,
                    INVALID_QUANT_PARAMS,
                    "dailyReturns 必须全部为 [-1, 5] 范围内的有限数值。",
                    {"index": idx},
                )
        if self.triggeredRules is not None:
            for idx, rule in enumerate(self.triggeredRules):
                require(
                    isinstance(rule, str) and 1 <= len(rule.strip()) <= 128,
                    INVALID_QUANT_PARAMS,
                    "triggeredRules 中的规则名必须为 1~128 字符的非空字符串。",
                    {"index": idx},
                )
        if self.drawdownTolerance is not None:
            require(
                math.isfinite(float(self.drawdownTolerance)),
                INVALID_QUANT_PARAMS,
                "drawdownTolerance 必须为有限数值。",
                {"field": "drawdownTolerance"},
            )
        return self


class PaperRequest(_StrictModel):
    """Strict request schema for /v2/quant/paper."""

    action: Literal["promote", "update", "status", "signals", "pause"]
    projectId: str = Field(min_length=1, max_length=64)
    portfolioId: str | None = Field(default=None, min_length=1, max_length=64)
    experimentId: str | None = Field(default=None, min_length=1, max_length=64)
    asOfDate: str | None = Field(default=None, min_length=10, max_length=10)
    initialCapital: float | None = Field(default=None, ge=10000.0, le=1e10)

    @model_validator(mode="after")
    def _validate_paper_request(self) -> PaperRequest:
        require(
            bool(self.projectId.strip()),
            INVALID_QUANT_PARAMS,
            "paper.projectId 不能为空。",
            {"field": "projectId"},
        )
        if self.action == "promote":
            require(
                bool(self.experimentId and self.experimentId.strip()),
                INVALID_QUANT_PARAMS,
                "paper promote 必须提供非空 experimentId。",
                {"field": "experimentId"},
            )
        else:
            require(
                bool(self.portfolioId and self.portfolioId.strip()),
                INVALID_QUANT_PARAMS,
                f"paper {self.action} 必须提供非空 portfolioId。",
                {"action": self.action, "field": "portfolioId"},
            )
        if self.action == "update":
            require(
                self.asOfDate is not None,
                INVALID_QUANT_PARAMS,
                "paper update 必须提供 asOfDate。",
                {"field": "asOfDate"},
            )
        if self.asOfDate is not None:
            _validate_iso_date(self.asOfDate, "paper.asOfDate")
        if self.initialCapital is not None:
            require(
                math.isfinite(float(self.initialCapital)),
                INVALID_QUANT_PARAMS,
                "paper.initialCapital 必须为有限数值。",
                {"field": "initialCapital"},
            )
        return self
