"""Deterministic US / Global ETF Asset Allocation Engine V2.

Implements G-04, G-07 and V2-AC-6:
- 8 deterministic optimizers (equal_weight, min_variance, risk_parity, max_sharpe,
  hrp, black_litterman with Idzorek confidence mapping, min_cvar via Rockafellar-Uryasev LP,
  mvo_turnover with L1 turnover penalty) powered by CVXPY + Clarabel.
- Hard constraint enforcement (box bounds, group constraints, sum(w) == 1) with strict
  infeasibility circuit-breaker (QUANT_INFEASIBLE_CONSTRAINTS) and zero silent fallbacks.
- Time-varying US 3M risk-free rate (strict causal PIT left-alignment) and causal EWMA
  volatility-target overlay with cash/financing interest accrual.
- Strict T+1 next-open execution separating overnight (old weights) and intraday (new weights)
  returns so rebalancing never captures unheld overnight gaps; explicit degradation warning
  when aligned open prices are unavailable.
- Tail / downside correlation breakdown, built-in & custom crisis scenario slicing, and
  fixed-seed Circular Block Bootstrap confidence bands.
"""

from __future__ import annotations

import datetime as dt
import math
from typing import Any, Callable, Sequence

import cvxpy as cp
import numpy as np
import polars as pl
from scipy.cluster.hierarchy import leaves_list, linkage
from scipy.optimize import minimize
from scipy.spatial.distance import squareform

from ..errors import (
    INSUFFICIENT_OBSERVATIONS,
    INVALID_QUANT_FILE,
    INVALID_QUANT_PARAMS,
    MISSING_REQUIRED_COLUMNS,
    QUANT_INFEASIBLE_CONSTRAINTS,
    QUANT_PORTFOLIO_GAP,
    UNSUPPORTED_QUANT_SCHEMA,
    QuantEngineError,
    require,
)
from ..schemas import BlView, GroupConstraint, PortfolioConfig
from . import stats

DEFAULT_BOOTSTRAP_SEED = 20261215
DEFAULT_BOOTSTRAP_BLOCK_SIZE = 20
CONSTRAINT_TOL = 1e-6

CLARABEL_OPTIONS: dict[str, Any] = {
    "tol_gap_abs": 1e-9,
    "tol_gap_rel": 1e-9,
    "tol_feas": 1e-9,
    "max_iter": 2000,
}

BUILTIN_STRESS_SCENARIOS: dict[str, tuple[str, str]] = {
    "2020_covid_crash": ("2020-02-19", "2020-03-23"),
    "2022_rate_hike_drawdown": ("2022-01-03", "2022-10-14"),
    "2023_regional_bank": ("2023-03-08", "2023-03-24"),
}

_LONG_SYMBOL_CANDIDATES = ("symbol", "ticker", "asset")
_LONG_PRICE_PAIRS = (
    ("adj_close", "adj_open"),
    ("close", "open"),
)
_LONG_RETURN_CANDIDATES = ("return", "ret", "daily_return")
_MACRO_RF_CANDIDATES = (
    "us_rf_3m",
    "dgs3mo",
    "rf_3m",
    "risk_free_rate",
    "us_rf_3m_pct",
    "us_rf_3m_percent",
    "rf_3m_pct",
    "rf_3m_percent",
    "risk_free_rate_pct",
    "risk_free_rate_percent",
    "dgs3mo_pct",
    "dgs3mo_percent",
)
_MACRO_UNIT_CANDIDATES = ("unit", "rate_unit")
_RF_DECIMAL_MIN = -0.1
_RF_DECIMAL_MAX = 0.3


def _check_cancel(cancel_check: Callable[[], None] | None) -> None:
    if cancel_check is not None:
        cancel_check()


def _clean_float(val: float | np.floating | None, digits: int | None = None) -> float | None:
    if val is None:
        return None
    f = float(val)
    if not math.isfinite(f):
        return None
    if digits is not None:
        f = round(f, digits)
    if f == 0.0:
        return 0.0
    return f


def _normalize_date_str(val: Any) -> str:
    if isinstance(val, dt.datetime):
        return val.date().isoformat()
    if isinstance(val, dt.date):
        return val.isoformat()
    s = str(val).strip()
    if len(s) >= 10 and s[4] == "-" and s[7] == "-":
        candidate = s[:10]
        try:
            dt.date.fromisoformat(candidate)
            return candidate
        except ValueError:
            pass
    try:
        return dt.date.fromisoformat(s).isoformat()
    except ValueError:
        raise QuantEngineError(
            INVALID_QUANT_FILE,
            f'无法解析日期值 "{s}"，请使用 YYYY-MM-DD 格式。',
            {"value": s},
        ) from None


def _ensure_polars_df(df: Any, label: str = "df") -> pl.DataFrame:
    if isinstance(df, pl.DataFrame):
        return df
    try:
        import pandas as pd

        if isinstance(df, pd.DataFrame):
            return pl.from_pandas(df)
    except Exception:
        pass
    raise QuantEngineError(
        INVALID_QUANT_PARAMS,
        f"{label} 必须是 Polars DataFrame。",
        {"type": type(df).__name__},
    )


def _find_column_ci(columns: Sequence[str], candidates: Sequence[str]) -> str | None:
    lower_map = {c.lower(): c for c in columns}
    for cand in candidates:
        if cand.lower() in lower_map:
            return lower_map[cand.lower()]
    return None


def _infer_matrix_value_kind(matrix: np.ndarray) -> str:
    """Deterministically infer whether a wide numeric matrix holds prices or returns."""
    finite = matrix[np.isfinite(matrix)]
    if finite.size == 0:
        return "price"
    if np.any(finite <= 0.0):
        return "return"
    median_val = float(np.median(finite))
    min_val = float(np.min(finite))
    max_val = float(np.max(finite))
    # Positive prices typically have median > 0.5 (e.g. NAV starting at 1.0 or ETF price 20..500).
    # Positive-only daily returns would be tiny (max < 0.5 and median < 0.2).
    if median_val > 0.5 or (min_val > 0.5 and max_val > 0.8):
        return "price"
    return "return"


def _extract_wide_numeric_panel(
    df: pl.DataFrame,
    date_col: str,
    asset_cols: list[str],
    *,
    require_positive: bool,
    panel_label: str,
) -> tuple[list[str], np.ndarray]:
    require(
        date_col in df.columns,
        MISSING_REQUIRED_COLUMNS,
        f'{panel_label} 缺少日期列 "{date_col}"。',
        {"dateCol": date_col, "availableColumns": df.columns[:30]},
    )
    missing_cols = [c for c in asset_cols if c not in df.columns]
    require(
        not missing_cols,
        MISSING_REQUIRED_COLUMNS,
        f'{panel_label} 缺少指定资产列：{", ".join(missing_cols[:5])}。',
        {"missingColumns": missing_cols, "availableColumns": df.columns[:30]},
    )

    raw_dates = [_normalize_date_str(v) for v in df.get_column(date_col).to_list()]
    if len(set(raw_dates)) != len(raw_dates):
        raise QuantEngineError(
            QUANT_PORTFOLIO_GAP,
            f"{panel_label} 存在重复交易日，无法进行多资产组合对齐。",
            {"panel": panel_label},
        )

    order = sorted(range(len(raw_dates)), key=lambda i: raw_dates[i])
    dates = [raw_dates[i] for i in order]

    cols_np: list[np.ndarray] = []
    for col in asset_cols:
        series = df.get_column(col)
        try:
            casted = series.cast(pl.Float64, strict=False)
        except Exception:
            raise QuantEngineError(
                QUANT_PORTFOLIO_GAP,
                f'{panel_label} 的资产列 "{col}" 包含非数值内容。',
                {"asset": col},
            ) from None
        arr = casted.to_numpy(allow_copy=True).astype(np.float64, copy=False)
        cols_np.append(arr[order])

    mat = np.column_stack(cols_np) if cols_np else np.empty((len(dates), 0), dtype=np.float64)

    # Strict gap / invalid-price circuit breaker (V1 + V2 QUANT_PORTFOLIO_GAP)
    for row_idx in range(mat.shape[0]):
        row = mat[row_idx]
        bad_assets = [
            asset_cols[j]
            for j in range(len(asset_cols))
            if (not math.isfinite(float(row[j]))) or (require_positive and float(row[j]) <= 0.0)
        ]
        if bad_assets:
            raise QuantEngineError(
                QUANT_PORTFOLIO_GAP,
                f'{dates[row_idx]} 的 {"、".join(bad_assets[:5])} 在 {panel_label} 存在缺价或无效记录，已熔断停止组合计算。',
                {"date": dates[row_idx], "missing": bad_assets, "panel": panel_label},
            )

    return dates, mat


def _prepare_market_panels(
    df: pl.DataFrame,
    cfg: PortfolioConfig,
    *,
    open_df: pl.DataFrame | None,
    date_col: str,
    matrix_value_kind: str | None,
) -> dict[str, Any]:
    """Parse wide or long DataFrame into aligned return/overnight/intraday matrices with gap checks."""
    warnings: list[str] = []
    require(
        date_col in df.columns,
        MISSING_REQUIRED_COLUMNS,
        f'输入行情表缺少日期列 "{date_col}"。',
        {"dateCol": date_col, "availableColumns": df.columns[:30]},
    )
    require(df.height >= 2, INSUFFICIENT_OBSERVATIONS, "输入行情数据行数不足，无法运行组合配置。")

    sym_col = _find_column_ci(df.columns, _LONG_SYMBOL_CANDIDATES)
    is_long = False
    price_col: str | None = None
    open_col_in_long: str | None = None
    ret_col_in_long: str | None = None

    if sym_col is not None and sym_col != date_col:
        for p_cand, o_cand in _LONG_PRICE_PAIRS:
            found_p = _find_column_ci(df.columns, (p_cand,))
            if found_p is not None:
                price_col = found_p
                open_col_in_long = _find_column_ci(df.columns, (o_cand,))
                is_long = True
                break
        if not is_long:
            found_r = _find_column_ci(df.columns, _LONG_RETURN_CANDIDATES)
            if found_r is not None:
                ret_col_in_long = found_r
                is_long = True

    if is_long:
        assert sym_col is not None
        # Check for basis mismatch: adj_close present with unadjusted open only
        if price_col is not None and price_col.lower() == "adj_close" and open_col_in_long is None:
            raw_open = _find_column_ci(df.columns, ("open",))
            if raw_open is not None:
                warnings.append(
                    "检测到长表包含 adj_close 但缺少同口径 adj_open（仅有未复权 open），"
                    "为防止复权口径混用污染隔夜/日内收益，已忽略未复权 open 并降级为 close_to_close_approx。"
                )

        # Normalize date and symbol columns
        work_dates = [_normalize_date_str(v) for v in df.get_column(date_col).to_list()]
        work_syms = [str(v).strip() if v is not None else "" for v in df.get_column(sym_col).to_list()]
        if any(not s for s in work_syms):
            raise QuantEngineError(QUANT_PORTFOLIO_GAP, "长表存在空的标的符号记录。", {"symbolColumn": sym_col})

        unique_syms = sorted(set(work_syms))
        assets = list(cfg.assetColumns) if cfg.assetColumns is not None else unique_syms
        require(
            len(assets) >= 2 and len(set(assets)) == len(assets),
            UNSUPPORTED_QUANT_SCHEMA,
            "多资产组合配置至少需要 2 个不同资产。",
        )
        missing_syms = [a for a in assets if a not in set(unique_syms)]
        require(
            not missing_syms,
            MISSING_REQUIRED_COLUMNS,
            f'指定资产不存在：{", ".join(missing_syms[:5])}。',
            {"missingAssets": missing_syms, "availableAssets": unique_syms[:30]},
        )

        asset_set = set(assets)
        asset_to_idx = {a: idx for idx, a in enumerate(assets)}

        # Collect dates present across selected assets
        selected_dates_set = {d for d, s in zip(work_dates, work_syms) if s in asset_set}
        sorted_dates = sorted(selected_dates_set)
        date_to_idx = {d: idx for idx, d in enumerate(sorted_dates)}
        n_dates = len(sorted_dates)
        n_assets = len(assets)

        if price_col is not None:
            close_vals = df.get_column(price_col).cast(pl.Float64, strict=False).to_list()
            open_vals = (
                df.get_column(open_col_in_long).cast(pl.Float64, strict=False).to_list()
                if open_col_in_long is not None
                else None
            )
            close_mat = np.full((n_dates, n_assets), np.nan, dtype=np.float64)
            open_mat = np.full((n_dates, n_assets), np.nan, dtype=np.float64) if open_vals is not None else None
            seen_pairs: set[tuple[int, int]] = set()

            for row_i in range(len(work_dates)):
                sym = work_syms[row_i]
                if sym not in asset_set:
                    continue
                di = date_to_idx[work_dates[row_i]]
                ai = asset_to_idx[sym]
                if (di, ai) in seen_pairs:
                    raise QuantEngineError(
                        QUANT_PORTFOLIO_GAP,
                        f'长表在 {work_dates[row_i]} 存在重复标的 "{sym}" 记录。',
                        {"date": work_dates[row_i], "symbol": sym},
                    )
                seen_pairs.add((di, ai))
                cv = close_vals[row_i]
                close_mat[di, ai] = np.nan if cv is None else float(cv)
                if open_mat is not None and open_vals is not None:
                    ov = open_vals[row_i]
                    open_mat[di, ai] = np.nan if ov is None else float(ov)

            # Validate complete positive prices on every date
            for di in range(n_dates):
                bad_c = [
                    assets[ai]
                    for ai in range(n_assets)
                    if (not math.isfinite(float(close_mat[di, ai]))) or close_mat[di, ai] <= 0.0
                ]
                if bad_c:
                    raise QuantEngineError(
                        QUANT_PORTFOLIO_GAP,
                        f'{sorted_dates[di]} 的 {"、".join(bad_c[:5])} 缺少有效收盘价，已停止组合计算。',
                        {"date": sorted_dates[di], "missing": bad_c},
                    )
                if open_mat is not None:
                    bad_o = [
                        assets[ai]
                        for ai in range(n_assets)
                        if (not math.isfinite(float(open_mat[di, ai]))) or open_mat[di, ai] <= 0.0
                    ]
                    if bad_o:
                        raise QuantEngineError(
                            QUANT_PORTFOLIO_GAP,
                            f'{sorted_dates[di]} 的 {"、".join(bad_o[:5])} 缺少有效开盘价，已停止组合计算。',
                            {"date": sorted_dates[di], "missing": bad_o},
                        )

            ret_dates = sorted_dates[1:]
            ret_mat = close_mat[1:] / close_mat[:-1] - 1.0
            if open_mat is not None:
                ovn_mat = open_mat[1:] / close_mat[:-1] - 1.0
                intra_mat = close_mat[1:] / open_mat[1:] - 1.0
            else:
                ovn_mat = None
                intra_mat = None
            return {
                "assets": assets,
                "dates": ret_dates,
                "returns": ret_mat,
                "overnightReturns": ovn_mat,
                "intradayReturns": intra_mat,
                "hasAlignedOpen": ovn_mat is not None,
                "inputKind": "long_price",
                "warnings": warnings,
            }

        # Long return table
        assert ret_col_in_long is not None
        ret_vals = df.get_column(ret_col_in_long).cast(pl.Float64, strict=False).to_list()
        ret_mat = np.full((n_dates, n_assets), np.nan, dtype=np.float64)
        seen_pairs = set()
        for row_i in range(len(work_dates)):
            sym = work_syms[row_i]
            if sym not in asset_set:
                continue
            di = date_to_idx[work_dates[row_i]]
            ai = asset_to_idx[sym]
            if (di, ai) in seen_pairs:
                raise QuantEngineError(
                    QUANT_PORTFOLIO_GAP,
                    f'长表在 {work_dates[row_i]} 存在重复标的 "{sym}" 记录。',
                    {"date": work_dates[row_i], "symbol": sym},
                )
            seen_pairs.add((di, ai))
            rv = ret_vals[row_i]
            ret_mat[di, ai] = np.nan if rv is None else float(rv)

        for di in range(n_dates):
            bad_r = [assets[ai] for ai in range(n_assets) if not math.isfinite(float(ret_mat[di, ai]))]
            if bad_r:
                raise QuantEngineError(
                    QUANT_PORTFOLIO_GAP,
                    f'{sorted_dates[di]} 的 {"、".join(bad_r[:5])} 缺少有效收益，已停止组合计算。',
                    {"date": sorted_dates[di], "missing": bad_r},
                )
        return {
            "assets": assets,
            "dates": sorted_dates,
            "returns": ret_mat,
            "overnightReturns": None,
            "intradayReturns": None,
            "hasAlignedOpen": False,
            "inputKind": "long_return",
            "warnings": warnings,
        }

    # Wide table
    if cfg.assetColumns is not None:
        assets = list(cfg.assetColumns)
    else:
        assets = [c for c in df.columns if c != date_col]

    require(
        len(assets) >= 2 and len(set(assets)) == len(assets),
        UNSUPPORTED_QUANT_SCHEMA,
        "多资产组合配置至少需要 2 个不同资产。",
    )

    if matrix_value_kind is not None:
        kind = matrix_value_kind
    elif open_df is not None:
        kind = "price"
    else:
        # First parse finite values to infer price vs return deterministically
        _, probe_mat = _extract_wide_numeric_panel(
            df, date_col, assets, require_positive=False, panel_label="宽表行情"
        )
        kind = _infer_matrix_value_kind(probe_mat)

    require(
        kind in ("price", "return"),
        INVALID_QUANT_PARAMS,
        f'不支持的 matrixValueKind: "{kind}"，仅支持 "price" 或 "return"。',
    )

    dates, raw_mat = _extract_wide_numeric_panel(
        df, date_col, assets, require_positive=(kind == "price"), panel_label="宽表行情"
    )

    if kind == "return":
        if open_df is not None:
            warnings.append("输入主表为收益率宽表，无法直接与开盘价构造隔夜/日内拆分，已降级为 close_to_close_approx。")
        return {
            "assets": assets,
            "dates": dates,
            "returns": raw_mat,
            "overnightReturns": None,
            "intradayReturns": None,
            "hasAlignedOpen": False,
            "inputKind": "wide_return",
            "warnings": warnings,
        }

    # Wide price table -> compute returns and optional aligned open_df
    ret_dates = dates[1:]
    ret_mat = raw_mat[1:] / raw_mat[:-1] - 1.0
    ovn_mat: np.ndarray | None = None
    intra_mat: np.ndarray | None = None

    if open_df is not None:
        open_pl = _ensure_polars_df(open_df, "open_df")
        open_dates, open_raw = _extract_wide_numeric_panel(
            open_pl, date_col, assets, require_positive=True, panel_label="开盘价表(open_df)"
        )
        open_idx_map = {d: i for i, d in enumerate(open_dates)}
        aligned_open = np.empty((len(ret_dates), len(assets)), dtype=np.float64)
        for i, d in enumerate(ret_dates):
            if d not in open_idx_map:
                raise QuantEngineError(
                    QUANT_PORTFOLIO_GAP,
                    f"open_df 缺少交易日 {d} 的开盘价，无法执行 T+1 开盘撮合。",
                    {"date": d},
                )
            aligned_open[i] = open_raw[open_idx_map[d]]
        ovn_mat = aligned_open / raw_mat[:-1] - 1.0
        intra_mat = raw_mat[1:] / aligned_open - 1.0

    return {
        "assets": assets,
        "dates": ret_dates,
        "returns": ret_mat,
        "overnightReturns": ovn_mat,
        "intradayReturns": intra_mat,
        "hasAlignedOpen": ovn_mat is not None,
        "inputKind": "wide_price",
        "warnings": warnings,
    }


def _resolve_risk_free_rate_unit(
    cfg: PortfolioConfig,
    m_df: pl.DataFrame,
    rf_col: str,
) -> str:
    """Resolve macro risk-free rate unit statically without inspecting rate magnitudes."""
    if cfg.riskFreeRateUnit is not None:
        if cfg.riskFreeRateUnit not in ("decimal", "percent"):
            raise QuantEngineError(
                INVALID_QUANT_PARAMS,
                f'不支持的 riskFreeRateUnit: "{cfg.riskFreeRateUnit}"，仅支持 "decimal" 或 "percent"。',
                {"riskFreeRateUnit": cfg.riskFreeRateUnit},
            )
        return cfg.riskFreeRateUnit

    unit_col = _find_column_ci(m_df.columns, _MACRO_UNIT_CANDIDATES)
    if unit_col is not None:
        raw_units = m_df.get_column(unit_col).to_list()
        normalized_units: set[str] = set()
        unknown_units: list[str] = []
        for raw_u in raw_units:
            if raw_u is None:
                continue
            s = str(raw_u).strip().lower()
            if not s:
                continue
            if s == "decimal":
                normalized_units.add("decimal")
            elif s in ("percent", "pct", "%"):
                normalized_units.add("percent")
            else:
                unknown_units.append(str(raw_u))
        if unknown_units:
            raise QuantEngineError(
                INVALID_QUANT_PARAMS,
                f'macro_df 单位元数据列 "{unit_col}" 包含未知单位：{", ".join(unknown_units[:5])}'
                '（仅支持 "decimal" / "percent" / "pct" / "%"）。',
                {"unitColumn": unit_col, "unknownUnits": unknown_units[:5]},
            )
        if len(normalized_units) > 1:
            raise QuantEngineError(
                INVALID_QUANT_PARAMS,
                f'macro_df 单位元数据列 "{unit_col}" 混杂多种单位（{", ".join(sorted(normalized_units))}），'
                "严禁在同一宏观序列中混用单位。",
                {"unitColumn": unit_col, "units": sorted(normalized_units)},
            )
        if len(normalized_units) == 1:
            return next(iter(normalized_units))

    rf_lower = rf_col.lower()
    if rf_lower == "dgs3mo" or rf_lower.endswith("_pct") or rf_lower.endswith("_percent"):
        return "percent"
    return "decimal"


def _align_risk_free_series(
    dates: list[str],
    cfg: PortfolioConfig,
    macro_df: pl.DataFrame | None,
    *,
    date_col: str,
    ann_factor: float,
    lookback_window: int,
) -> tuple[np.ndarray, np.ndarray, list[str], str]:
    """Return (rf_annual_series, rf_periodic_series, warnings, effective_rf_unit) strictly PIT-aligned."""
    warnings: list[str] = []
    t_len = len(dates)

    if cfg.riskFreeMode == "fixed":
        rf_ann = np.full(t_len, float(cfg.riskFreeRate), dtype=np.float64)
        rf_per = np.full(
            t_len,
            float(stats.annual_rate_to_periodic(cfg.riskFreeRate, ann_factor)),
            dtype=np.float64,
        )
        return rf_ann, rf_per, warnings, "decimal"

    # time_varying_us_3m
    require(
        macro_df is not None,
        MISSING_REQUIRED_COLUMNS,
        'riskFreeMode="time_varying_us_3m" 必须提供包含 us_rf_3m 或 dgs3mo 的 macro_df。',
    )
    m_df = _ensure_polars_df(macro_df, "macro_df")
    m_date_col = _find_column_ci(m_df.columns, (date_col, "date", "trade_date"))
    require(
        m_date_col is not None,
        MISSING_REQUIRED_COLUMNS,
        "macro_df 缺少日期列。",
        {"availableColumns": m_df.columns[:30]},
    )
    rf_col = _find_column_ci(m_df.columns, _MACRO_RF_CANDIDATES)
    require(
        rf_col is not None,
        MISSING_REQUIRED_COLUMNS,
        "macro_df 缺少无风险利率列（支持 us_rf_3m / dgs3mo）。",
        {"availableColumns": m_df.columns[:30]},
    )

    assert m_date_col is not None and rf_col is not None
    raw_m_dates = [_normalize_date_str(v) for v in m_df.get_column(m_date_col).to_list()]
    raw_m_vals = m_df.get_column(rf_col).cast(pl.Float64, strict=False).to_list()

    # Keep only finite macro observations, sorted by date (latest wins on duplicate date)
    date_val_map: dict[str, float] = {}
    for d, v in zip(raw_m_dates, raw_m_vals):
        if v is not None and math.isfinite(float(v)):
            date_val_map[d] = float(v)

    require(
        len(date_val_map) > 0,
        INSUFFICIENT_OBSERVATIONS,
        "macro_df 中无有效有限的 3M 无风险利率观测值。",
    )

    m_dates = sorted(date_val_map.keys())
    raw_vals_sorted = np.array([date_val_map[d] for d in m_dates], dtype=np.float64)
    effective_rf_unit = _resolve_risk_free_rate_unit(cfg, m_df, rf_col)

    if effective_rf_unit == "percent":
        m_vals = raw_vals_sorted / 100.0
        warnings.append(
            f'macro_df["{rf_col}"] 按百分点数口径换算为小数年化利率（除以 100）。'
        )
    else:
        m_vals = raw_vals_sorted.copy()

    out_of_bounds_idx = np.flatnonzero((m_vals < _RF_DECIMAL_MIN) | (m_vals > _RF_DECIMAL_MAX))
    if out_of_bounds_idx.size > 0:
        bad_i = int(out_of_bounds_idx[0])
        bad_date = m_dates[bad_i]
        bad_raw = float(raw_vals_sorted[bad_i])
        bad_conv = float(m_vals[bad_i])
        if effective_rf_unit == "decimal":
            msg = (
                f'macro_df["{rf_col}"] 默认按小数年化利率（[{_RF_DECIMAL_MIN}, {_RF_DECIMAL_MAX}]）解析，'
                f"但在 {bad_date} 检测到越界值 {bad_raw:g}。"
                f'若输入为百分点数（如 5.2 表示 5.2%），请显式设置 portfolio.riskFreeRateUnit="percent" '
                f'或使用 DGS3MO / *_pct 列名。'
            )
        else:
            msg = (
                f'macro_df["{rf_col}"] 按百分点数（除以 100）换算后的小数年化利率超出合理范围 '
                f"[{_RF_DECIMAL_MIN}, {_RF_DECIMAL_MAX}]：{bad_date} 原始值 {bad_raw:g}（换算后 {bad_conv:g}）。"
            )
        raise QuantEngineError(
            INVALID_QUANT_PARAMS,
            msg,
            {
                "column": rf_col,
                "effectiveRiskFreeRateUnit": effective_rf_unit,
                "date": bad_date,
                "rawValue": bad_raw,
                "convertedValue": bad_conv,
                "bounds": [_RF_DECIMAL_MIN, _RF_DECIMAL_MAX],
            },
        )

    # Strict causal PIT left-alignment: for date d, pick latest macro_date <= d (NEVER look ahead).
    m_dates_arr = np.array(m_dates)
    rf_ann = np.empty(t_len, dtype=np.float64)
    missing_before_start = 0
    oos_missing_before_start = 0

    for i, d in enumerate(dates):
        idx = int(np.searchsorted(m_dates_arr, d, side="right")) - 1
        if idx < 0:
            missing_before_start += 1
            if i >= lookback_window:
                oos_missing_before_start += 1
            rf_ann[i] = float(cfg.riskFreeRate)
        else:
            rf_ann[i] = float(m_vals[idx])

    if oos_missing_before_start == (t_len - lookback_window):
        raise QuantEngineError(
            INSUFFICIENT_OBSERVATIONS,
            "macro_df 最早日期晚于全部 OOS 区间，严格 PIT 对齐禁止使用未来宏观数据回填。",
            {"macroStartDate": m_dates[0], "oosEndDate": dates[-1]},
        )
    if missing_before_start > 0:
        warnings.append(
            f"有 {missing_before_start} 个交易日早于 macro_df 起始日（{m_dates[0]}），"
            f"严格遵循 PIT 规则不回看未来，期间暂用默认 riskFreeRate={cfg.riskFreeRate}。"
        )

    rf_per = np.asarray(stats.annual_rate_to_periodic(rf_ann, ann_factor), dtype=np.float64)
    return rf_ann, rf_per, warnings, effective_rf_unit


class _ConstraintSpec:
    """Resolved linear constraints for an N-asset universe."""

    def __init__(
        self,
        assets: list[str],
        min_weight: float,
        max_weight: float,
        group_constraints: list[GroupConstraint] | None,
    ) -> None:
        self.assets = list(assets)
        self.n = len(assets)
        self.asset_to_idx = {a: i for i, a in enumerate(assets)}
        self.min_weight = float(min_weight)
        self.max_weight = float(max_weight)
        self.groups: list[tuple[str, list[int], float, float]] = []

        if group_constraints:
            for g in group_constraints:
                missing = [a for a in g.assets if a not in self.asset_to_idx]
                require(
                    not missing,
                    MISSING_REQUIRED_COLUMNS,
                    f'groupConstraints["{g.name}"] 引用了不存在的资产：{", ".join(missing[:5])}。',
                    {"group": g.name, "missingAssets": missing},
                )
                indices = [self.asset_to_idx[a] for a in g.assets]
                self.groups.append((g.name, indices, float(g.minWeight), float(g.maxWeight)))

        # Precompute feasible interior / centroid anchor via CVXPY + Clarabel
        self.feasible_anchor = self._verify_feasibility_and_anchor()

    def build_cvxpy_constraints(self, w: cp.Variable) -> list[cp.Constraint]:
        cons: list[cp.Constraint] = [
            cp.sum(w) == 1.0,
            w >= self.min_weight,
            w <= self.max_weight,
        ]
        for _, idxs, g_min, g_max in self.groups:
            g_sum = cp.sum(w[idxs])
            cons.append(g_sum >= g_min)
            cons.append(g_sum <= g_max)
        return cons

    def build_homogeneous_constraints(self, y: cp.Variable, s: cp.Expression) -> list[cp.Constraint]:
        cons: list[cp.Constraint] = [
            y >= self.min_weight * s,
            y <= self.max_weight * s,
        ]
        for _, idxs, g_min, g_max in self.groups:
            g_sum = cp.sum(y[idxs])
            cons.append(g_sum >= g_min * s)
            cons.append(g_sum <= g_max * s)
        return cons

    def compute_group_weights(self, w: np.ndarray) -> dict[str, float]:
        return {name: float(np.sum(w[idxs])) for name, idxs, _, _ in self.groups}

    def check_feasible(self, w: np.ndarray, tol: float = CONSTRAINT_TOL) -> tuple[bool, str]:
        if w is None or len(w) != self.n or not np.all(np.isfinite(w)):
            return False, "权重向量包含非有限值或维度不匹配"
        w_sum = float(np.sum(w))
        if abs(w_sum - 1.0) > tol:
            return False, f"权重和 {w_sum:.10f} 偏离 1.0 超过容差 {tol}"
        min_v = float(np.min(w))
        max_v = float(np.max(w))
        if min_v < self.min_weight - tol:
            return False, f"存在单资产权重 {min_v:.10f} 低于 minWeight={self.min_weight}"
        if max_v > self.max_weight + tol:
            return False, f"存在单资产权重 {max_v:.10f} 高于 maxWeight={self.max_weight}"
        for name, idxs, g_min, g_max in self.groups:
            gs = float(np.sum(w[idxs]))
            if gs < g_min - tol or gs > g_max + tol:
                return (
                    False,
                    f'大类组 "{name}" 权重和 {gs:.10f} 超出 [{g_min}, {g_max}]',
                )
        return True, ""

    def assert_feasible(self, w: np.ndarray, method: str) -> np.ndarray:
        ok, reason = self.check_feasible(w, tol=CONSTRAINT_TOL)
        if not ok:
            raise QuantEngineError(
                QUANT_INFEASIBLE_CONSTRAINTS,
                f"优化器 {method} 求解结果违背约束：{reason}（严禁静默回退等权）。",
                {"method": method, "reason": reason},
            )
        return np.asarray(w, dtype=np.float64)

    def _verify_feasibility_and_anchor(self) -> np.ndarray:
        # Fast necessary checks first
        if self.n * self.min_weight > 1.0 + 1e-7 or self.n * self.max_weight < 1.0 - 1e-7:
            raise QuantEngineError(
                QUANT_INFEASIBLE_CONSTRAINTS,
                f"单资产盒约束不可行：{self.n} 个资产无法在 [{self.min_weight}, {self.max_weight}] 内求和为 1。",
                {"nAssets": self.n, "minWeight": self.min_weight, "maxWeight": self.max_weight},
            )
        for name, idxs, g_min, g_max in self.groups:
            if len(idxs) * self.min_weight > g_max + 1e-7 or len(idxs) * self.max_weight < g_min - 1e-7:
                raise QuantEngineError(
                    QUANT_INFEASIBLE_CONSTRAINTS,
                    f'大类组 "{name}" 约束 [{g_min}, {g_max}] 与单资产盒约束 [{self.min_weight}, {self.max_weight}] 冲突。',
                    {"group": name, "groupSize": len(idxs), "gMin": g_min, "gMax": g_max},
                )

        # Exact QP feasibility & equal-weight projection check via CVXPY + Clarabel
        w = cp.Variable(self.n)
        eq_target = np.full(self.n, 1.0 / self.n, dtype=np.float64)
        prob = cp.Problem(
            cp.Minimize(cp.sum_squares(w - eq_target)),
            self.build_cvxpy_constraints(w),
        )
        try:
            prob.solve(solver=cp.CLARABEL, **CLARABEL_OPTIONS)
        except Exception as exc:
            raise QuantEngineError(
                QUANT_INFEASIBLE_CONSTRAINTS,
                f"约束可行性求解器异常：{exc}",
            ) from exc

        if prob.status not in (cp.OPTIMAL, cp.OPTIMAL_INACCURATE) or w.value is None:
            raise QuantEngineError(
                QUANT_INFEASIBLE_CONSTRAINTS,
                f"组合盒约束与大类资产组约束无可行解（solver status={prob.status}）。",
                {"solverStatus": str(prob.status)},
            )

        sol = np.asarray(w.value, dtype=np.float64).ravel()
        return self.assert_feasible(sol, "feasibility_check")


def _ensure_pd_cov(cov: np.ndarray, floor: float = 1e-10) -> np.ndarray:
    sym = 0.5 * (cov + cov.T)
    eigvals, eigvecs = np.linalg.eigh(sym)
    eigvals_clipped = np.maximum(eigvals, floor)
    pd_cov = (eigvecs * eigvals_clipped) @ eigvecs.T
    return 0.5 * (pd_cov + pd_cov.T)


def _solve_cvxpy_clarabel(prob: cp.Problem, var: cp.Variable, method: str) -> np.ndarray:
    try:
        prob.solve(solver=cp.CLARABEL, **CLARABEL_OPTIONS)
    except Exception as exc:
        raise QuantEngineError(
            QUANT_INFEASIBLE_CONSTRAINTS,
            f"优化器 {method} 调用 Clarabel 求解失败：{exc}",
            {"method": method},
        ) from exc

    if prob.status not in (cp.OPTIMAL, cp.OPTIMAL_INACCURATE) or var.value is None:
        raise QuantEngineError(
            QUANT_INFEASIBLE_CONSTRAINTS,
            f"优化器 {method} 求解未收敛或约束不可行（status={prob.status}）。",
            {"method": method, "solverStatus": str(prob.status)},
        )
    return np.asarray(var.value, dtype=np.float64).ravel()


def _project_to_feasible(target: np.ndarray, cspec: _ConstraintSpec, method: str) -> np.ndarray:
    ok, _ = cspec.check_feasible(target, tol=1e-9)
    if ok:
        return np.asarray(target, dtype=np.float64)
    w = cp.Variable(cspec.n)
    prob = cp.Problem(
        cp.Minimize(cp.sum_squares(w - target)),
        cspec.build_cvxpy_constraints(w),
    )
    sol = _solve_cvxpy_clarabel(prob, w, method)
    return cspec.assert_feasible(sol, method)


def _solve_equal_weight(cspec: _ConstraintSpec) -> np.ndarray:
    return cspec.feasible_anchor.copy()


def _solve_min_variance(cov_ann: np.ndarray, cspec: _ConstraintSpec) -> np.ndarray:
    w = cp.Variable(cspec.n)
    prob = cp.Problem(
        cp.Minimize(cp.quad_form(w, cp.psd_wrap(cov_ann))),
        cspec.build_cvxpy_constraints(w),
    )
    sol = _solve_cvxpy_clarabel(prob, w, "min_variance")
    return cspec.assert_feasible(sol, "min_variance")


def _solve_risk_parity(cov_ann: np.ndarray, cspec: _ConstraintSpec) -> np.ndarray:
    n = cspec.n
    # Check whether any asset is forced to zero weight by box or group maxWeight == 0
    forced_zero = np.zeros(n, dtype=bool)
    if cspec.max_weight <= 1e-12:
        forced_zero[:] = True
    for _, idxs, _, g_max in cspec.groups:
        if g_max <= 1e-12:
            for idx in idxs:
                forced_zero[idx] = True

    active_idx = np.where(~forced_zero)[0]
    if active_idx.size == n:
        # Homogeneous convex Spinu (2013) log-barrier formulation over exponential + SOCP cone.
        # Exact ERC solution when interior; exact constrained convex risk-budget solution when active.
        y = cp.Variable(n, pos=True)
        s = cp.sum(y)
        obj = cp.Minimize(0.5 * cp.quad_form(y, cp.psd_wrap(cov_ann)) - (1.0 / n) * cp.sum(cp.log(y)))
        cons = [y >= 1e-12] + cspec.build_homogeneous_constraints(y, s)
        prob = cp.Problem(obj, cons)
        try:
            prob.solve(solver=cp.CLARABEL, **CLARABEL_OPTIONS)
            if prob.status in (cp.OPTIMAL, cp.OPTIMAL_INACCURATE) and y.value is not None:
                yv = np.asarray(y.value, dtype=np.float64).ravel()
                s_val = float(np.sum(yv))
                if s_val > 1e-12 and np.all(np.isfinite(yv)):
                    w_sol = yv / s_val
                    ok, _ = cspec.check_feasible(w_sol, tol=CONSTRAINT_TOL)
                    if ok:
                        return w_sol
        except Exception:
            pass

    # Deterministic SLSQP backup for boundary/zero-cap active sets (strictly checked against constraints)
    target_rc = 1.0 / max(1, int(active_idx.size))

    def _obj_and_grad(w_vec: np.ndarray) -> tuple[float, np.ndarray]:
        sw = cov_ann @ w_vec
        port_var = float(w_vec @ sw)
        if port_var <= 1e-18:
            return 1e6, np.zeros_like(w_vec)
        rc = (w_vec * sw) / port_var
        diff = np.zeros(n, dtype=np.float64)
        diff[active_idx] = rc[active_idx] - target_rc
        loss = float(np.sum(diff * diff))
        # Exact analytical gradient of sum_i (rc_i - b_i)^2
        # d(rc_i)/d(w_k) = (delta_ik * sw_i + w_i * Sigma_ik) / V - rc_i * (2 * sw_k / V)
        term1 = diff * sw
        term2 = cov_ann @ (diff * w_vec)
        term3 = 2.0 * float(np.dot(diff, rc)) * sw
        grad = 2.0 * (term1 + term2 - term3) / port_var
        return loss, grad

    slsqp_cons: list[dict[str, Any]] = [
        {"type": "eq", "fun": lambda w_vec: float(np.sum(w_vec) - 1.0), "jac": lambda _: np.ones(n)}
    ]
    for _, idxs, g_min, g_max in cspec.groups:
        vec = np.zeros(n, dtype=np.float64)
        vec[idxs] = 1.0
        slsqp_cons.append({"type": "ineq", "fun": lambda w_vec, v=vec, lo=g_min: float(v @ w_vec - lo), "jac": lambda _, v=vec: v})
        slsqp_cons.append({"type": "ineq", "fun": lambda w_vec, v=vec, hi=g_max: float(hi - v @ w_vec), "jac": lambda _, v=vec: -v})

    bounds = [(cspec.min_weight, 0.0 if forced_zero[i] else cspec.max_weight) for i in range(n)]
    res = minimize(
        _obj_and_grad,
        cspec.feasible_anchor.copy(),
        method="SLSQP",
        jac=True,
        bounds=bounds,
        constraints=slsqp_cons,
        options={"ftol": 1e-14, "maxiter": 1000},
    )
    if not np.all(np.isfinite(res.x)):
        raise QuantEngineError(
            QUANT_INFEASIBLE_CONSTRAINTS,
            f"risk_parity 求解未收敛：{res.message}",
            {"method": "risk_parity"},
        )
    w_slsqp = np.asarray(res.x, dtype=np.float64)
    # Polish into exact feasible set if SLSQP tolerance drifted slightly (~1e-7)
    ok, _ = cspec.check_feasible(w_slsqp, tol=CONSTRAINT_TOL)
    if not ok:
        w_slsqp = _project_to_feasible(w_slsqp, cspec, "risk_parity")
    return cspec.assert_feasible(w_slsqp, "risk_parity")


def _solve_max_sharpe(
    mu_ann: np.ndarray,
    cov_ann: np.ndarray,
    rf_ann: float,
    cspec: _ConstraintSpec,
) -> np.ndarray:
    excess = mu_ann - float(rf_ann)

    # Step 1: check maximum achievable excess return over the feasible set
    w_lp = cp.Variable(cspec.n)
    lp_max = cp.Problem(cp.Maximize(excess @ w_lp), cspec.build_cvxpy_constraints(w_lp))
    w_max_ret = _solve_cvxpy_clarabel(lp_max, w_lp, "max_sharpe")
    max_excess = float(excess @ w_max_ret)

    if max_excess > 1e-7:
        # Exact Cornuejols-Tütüncü / Charnes-Cooper convex QP reformulation
        y = cp.Variable(cspec.n)
        kappa = cp.Variable(pos=True)
        cons = [
            excess @ y == 1.0,
            cp.sum(y) == kappa,
            kappa >= 1e-9,
        ] + cspec.build_homogeneous_constraints(y, kappa)
        prob = cp.Problem(cp.Minimize(cp.quad_form(y, cp.psd_wrap(cov_ann))), cons)
        try:
            prob.solve(solver=cp.CLARABEL, **CLARABEL_OPTIONS)
            if (
                prob.status in (cp.OPTIMAL, cp.OPTIMAL_INACCURATE)
                and y.value is not None
                and kappa.value is not None
                and float(kappa.value) > 1e-11
            ):
                w_sol = np.asarray(y.value, dtype=np.float64).ravel() / float(kappa.value)
                ok, _ = cspec.check_feasible(w_sol, tol=CONSTRAINT_TOL)
                if ok:
                    return w_sol
        except Exception:
            pass

    # Exact parametric efficient-frontier scan when all feasible portfolios have <= 0 excess return
    w_min_var = _solve_min_variance(cov_ann, cspec)
    candidates: list[np.ndarray] = [w_min_var, w_max_ret]

    ret_lo = float(mu_ann @ w_min_var)
    ret_hi = float(mu_ann @ w_max_ret)
    if ret_hi - ret_lo > 1e-9:
        grid = np.linspace(ret_lo, ret_hi, 25)
        for target_r in grid[1:-1]:
            w_f = cp.Variable(cspec.n)
            prob_f = cp.Problem(
                cp.Minimize(cp.quad_form(w_f, cp.psd_wrap(cov_ann))),
                cspec.build_cvxpy_constraints(w_f) + [mu_ann @ w_f >= float(target_r)],
            )
            try:
                prob_f.solve(solver=cp.CLARABEL, **CLARABEL_OPTIONS)
                if prob_f.status in (cp.OPTIMAL, cp.OPTIMAL_INACCURATE) and w_f.value is not None:
                    cand = np.asarray(w_f.value, dtype=np.float64).ravel()
                    ok, _ = cspec.check_feasible(cand, tol=CONSTRAINT_TOL)
                    if ok:
                        candidates.append(cand)
            except Exception:
                continue

    best_w = w_min_var
    best_sr = -float("inf")
    for cand in candidates:
        vol = math.sqrt(max(1e-18, float(cand @ cov_ann @ cand)))
        sr = float(excess @ cand) / vol
        if sr > best_sr:
            best_sr = sr
            best_w = cand
    return cspec.assert_feasible(best_w, "max_sharpe")


def _solve_hrp(cov_ann: np.ndarray, cspec: _ConstraintSpec) -> np.ndarray:
    """López de Prado (2016) Hierarchical Risk Parity + exact Clarabel feasible-set projection."""
    n = cspec.n
    diag = np.maximum(1e-12, np.diag(cov_ann))
    std = np.sqrt(diag)
    corr = cov_ann / np.outer(std, std)
    corr = np.clip(0.5 * (corr + corr.T), -1.0, 1.0)
    np.fill_diagonal(corr, 1.0)

    dist = np.sqrt(np.maximum(0.0, 0.5 * (1.0 - corr)))
    dist = 0.5 * (dist + dist.T)
    np.fill_diagonal(dist, 0.0)

    if n == 2:
        sorted_idx = [0, 1]
    else:
        condensed = squareform(dist, checks=False)
        link = linkage(condensed, method="ward")
        sorted_idx = [int(i) for i in leaves_list(link)]

    weights = np.ones(n, dtype=np.float64)
    clusters: list[list[int]] = [sorted_idx]

    while clusters:
        next_clusters: list[list[int]] = []
        for cluster in clusters:
            if len(cluster) <= 1:
                continue
            mid = len(cluster) // 2
            left = cluster[:mid]
            right = cluster[mid:]

            def _cluster_var(idxs: list[int]) -> float:
                sub_cov = cov_ann[np.ix_(idxs, idxs)]
                ivp = 1.0 / np.maximum(1e-12, np.diag(sub_cov))
                ivp = ivp / float(np.sum(ivp))
                return max(1e-18, float(ivp @ sub_cov @ ivp))

            v_left = _cluster_var(left)
            v_right = _cluster_var(right)
            alpha = 1.0 - v_left / (v_left + v_right)
            weights[left] *= alpha
            weights[right] *= (1.0 - alpha)

            if len(left) > 1:
                next_clusters.append(left)
            if len(right) > 1:
                next_clusters.append(right)
        clusters = next_clusters

    w_hrp = weights / float(np.sum(weights))
    return _project_to_feasible(w_hrp, cspec, "hrp")


def _build_bl_matrices(
    views: list[BlView] | None,
    assets: list[str],
    cov_ann: np.ndarray,
    tau: float,
) -> tuple[np.ndarray, np.ndarray, np.ndarray] | None:
    if not views:
        return None
    n = len(assets)
    asset_to_idx = {a: i for i, a in enumerate(assets)}
    k = len(views)
    p_mat = np.zeros((k, n), dtype=np.float64)
    q_vec = np.zeros(k, dtype=np.float64)
    omega_diag = np.zeros(k, dtype=np.float64)

    for row_idx, view in enumerate(views):
        for a in view.longAssets:
            require(
                a in asset_to_idx,
                MISSING_REQUIRED_COLUMNS,
                f'Black-Litterman 观点引用了不存在的资产 "{a}"。',
                {"asset": a},
            )
            p_mat[row_idx, asset_to_idx[a]] += 1.0 / len(view.longAssets)
        if view.type == "relative":
            assert view.shortAssets is not None
            for b in view.shortAssets:
                require(
                    b in asset_to_idx,
                    MISSING_REQUIRED_COLUMNS,
                    f'Black-Litterman 相对观点引用了不存在的空头资产 "{b}"。',
                    {"asset": b},
                )
                p_mat[row_idx, asset_to_idx[b]] -= 1.0 / len(view.shortAssets)

        p_row = p_mat[row_idx]
        require(
            float(np.linalg.norm(p_row)) > 1e-12,
            INVALID_QUANT_PARAMS,
            f"第 {row_idx + 1} 条 Black-Litterman 观点多空权重完全抵消（P 行为零向量）。",
        )
        q_vec[row_idx] = float(view.expectedReturn)

        # Idzorek (2005) deterministic confidence -> diagonal Omega mapping:
        # omega_k = ((1 - c_k) / c_k) * tau * (P_k Sigma P_k^T)
        # Strictly decreasing in c_k in (0, 1); c_k -> 1 => omega_k -> 0; c_k -> 0 => omega_k -> inf.
        c_k = float(view.confidence)
        view_var = max(1e-12, float(p_row @ cov_ann @ p_row))
        omega_diag[row_idx] = ((1.0 - c_k) / c_k) * float(tau) * view_var

    return p_mat, q_vec, np.diag(omega_diag)


def _solve_black_litterman(
    cov_ann: np.ndarray,
    cfg: PortfolioConfig,
    cspec: _ConstraintSpec,
    market_weights: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Black-Litterman with Idzorek confidence mapping + constrained MVO via Clarabel."""
    n = cspec.n
    delta = float(cfg.riskAversion)
    tau = float(cfg.tau)

    if market_weights is not None:
        w_mkt = np.asarray(market_weights, dtype=np.float64).ravel()
        w_mkt = w_mkt / float(np.sum(w_mkt))
    else:
        w_mkt = np.full(n, 1.0 / n, dtype=np.float64)

    pi = delta * (cov_ann @ w_mkt)
    bl_inputs = _build_bl_matrices(cfg.views, cspec.assets, cov_ann, tau)

    if bl_inputs is None:
        mu_bl = pi
        sigma_bl = _ensure_pd_cov((1.0 + tau) * cov_ann)
    else:
        p_mat, q_vec, omega = bl_inputs
        # Numerically stable Woodbury / Theil identity equivalent to:
        # M_post = [(tau Sigma)^-1 + P^T Omega^-1 P]^-1
        # mu_BL  = M_post [(tau Sigma)^-1 pi + P^T Omega^-1 Q]
        #        = pi + A P^T (P A P^T + Omega)^-1 (Q - P pi), where A = tau Sigma.
        a_mat = tau * cov_ann
        s_mat = p_mat @ a_mat @ p_mat.T + omega
        s_mat = _ensure_pd_cov(s_mat, floor=1e-12)
        ap_t = a_mat @ p_mat.T  # shape (N, K)
        # Solve S * X = P * A  <=> X = S^-1 P A; gain = A P^T S^-1 = X^T
        s_inv_pa = np.linalg.solve(s_mat, p_mat @ a_mat)  # shape (K, N)
        innov = q_vec - p_mat @ pi
        mu_bl = pi + ap_t @ np.linalg.solve(s_mat, innov)
        m_post = a_mat - ap_t @ s_inv_pa
        m_post = 0.5 * (m_post + m_post.T)
        sigma_bl = _ensure_pd_cov(cov_ann + m_post)

    w = cp.Variable(n)
    obj = cp.Minimize(0.5 * delta * cp.quad_form(w, cp.psd_wrap(sigma_bl)) - mu_bl @ w)
    prob = cp.Problem(obj, cspec.build_cvxpy_constraints(w))
    sol = _solve_cvxpy_clarabel(prob, w, "black_litterman")
    return cspec.assert_feasible(sol, "black_litterman"), mu_bl, sigma_bl


def _solve_min_cvar(
    hist_returns: np.ndarray,
    alpha: float,
    cspec: _ConstraintSpec,
) -> np.ndarray:
    """Rockafellar-Uryasev (2000) LP formulation for empirical CVaR minimization via Clarabel."""
    s_len, n = hist_returns.shape
    w = cp.Variable(n)
    zeta = cp.Variable()
    u = cp.Variable(s_len, nonneg=True)
    tail_prob = max(1e-6, 1.0 - float(alpha))
    # Losses: -R @ w; u_s >= -r_s^T w - zeta
    obj = cp.Minimize(zeta + (1.0 / (tail_prob * s_len)) * cp.sum(u))
    cons = [u >= -hist_returns @ w - zeta] + cspec.build_cvxpy_constraints(w)
    prob = cp.Problem(obj, cons)
    sol = _solve_cvxpy_clarabel(prob, w, "min_cvar")
    return cspec.assert_feasible(sol, "min_cvar")


def _solve_mvo_turnover(
    mu_ann: np.ndarray,
    cov_ann: np.ndarray,
    cfg: PortfolioConfig,
    cspec: _ConstraintSpec,
    w_prev: np.ndarray | None,
) -> np.ndarray:
    """Constrained Mean-Variance Optimization with L1 turnover penalty via Clarabel."""
    n = cspec.n
    lam = float(cfg.riskAversion)
    gamma = float(cfg.turnoverPenalty)
    w = cp.Variable(n)
    cons = cspec.build_cvxpy_constraints(w)

    if w_prev is not None and gamma > 0.0:
        z = cp.Variable(n, nonneg=True)
        cons.extend([z >= w - w_prev, z >= w_prev - w])
        obj = cp.Minimize(0.5 * lam * cp.quad_form(w, cp.psd_wrap(cov_ann)) - mu_ann @ w + gamma * cp.sum(z))
    else:
        obj = cp.Minimize(0.5 * lam * cp.quad_form(w, cp.psd_wrap(cov_ann)) - mu_ann @ w)

    prob = cp.Problem(obj, cons)
    sol = _solve_cvxpy_clarabel(prob, w, "mvo_turnover")
    return cspec.assert_feasible(sol, "mvo_turnover")


def _solve_weights_for_method(
    method: str,
    hist_returns: np.ndarray,
    means: np.ndarray,
    cov: np.ndarray,
    rf_ann: float,
    ann_factor: float,
    cfg: PortfolioConfig,
    cspec: _ConstraintSpec,
    *,
    w_prev: np.ndarray | None = None,
    market_weights: np.ndarray | None = None,
) -> np.ndarray:
    mu_ann = means * float(ann_factor)
    cov_ann = _ensure_pd_cov(cov * float(ann_factor))

    if method == "equal_weight":
        return _solve_equal_weight(cspec)
    if method == "min_variance":
        return _solve_min_variance(cov_ann, cspec)
    if method == "risk_parity":
        return _solve_risk_parity(cov_ann, cspec)
    if method == "max_sharpe":
        return _solve_max_sharpe(mu_ann, cov_ann, rf_ann, cspec)
    if method == "hrp":
        return _solve_hrp(cov_ann, cspec)
    if method == "black_litterman":
        sol, _, _ = _solve_black_litterman(cov_ann, cfg, cspec, market_weights=market_weights)
        return sol
    if method == "min_cvar":
        return _solve_min_cvar(hist_returns, cfg.cvarAlpha, cspec)
    if method == "mvo_turnover":
        return _solve_mvo_turnover(mu_ann, cov_ann, cfg, cspec, w_prev=w_prev)
    raise QuantEngineError(INVALID_QUANT_PARAMS, f"未知组合配置方法：{method}", {"method": method})


def _compute_risk_contributions(w: np.ndarray, cov: np.ndarray) -> np.ndarray:
    sw = cov @ w
    port_var = float(w @ sw)
    if port_var <= 1e-18:
        return np.full(len(w), 1.0 / len(w), dtype=np.float64)
    return (w * sw) / port_var


def _compute_efficient_frontier(
    mu_ann: np.ndarray,
    cov_ann: np.ndarray,
    rf_ann: float,
    cspec: _ConstraintSpec,
    n_points: int = 20,
) -> list[dict[str, Any]]:
    w_mv = _solve_min_variance(cov_ann, cspec)
    w_lp = cp.Variable(cspec.n)
    w_max_r = _solve_cvxpy_clarabel(
        cp.Problem(cp.Maximize(mu_ann @ w_lp), cspec.build_cvxpy_constraints(w_lp)),
        w_lp,
        "frontier",
    )
    r_lo = float(mu_ann @ w_mv)
    r_hi = float(mu_ann @ w_max_r)
    targets = [r_lo] if abs(r_hi - r_lo) <= 1e-10 else list(np.linspace(r_lo, r_hi, n_points))

    points: list[dict[str, Any]] = []
    for idx, target_r in enumerate(targets):
        if idx == 0:
            w_pt = w_mv
        elif idx == len(targets) - 1 and len(targets) > 1:
            w_pt = w_max_r
        else:
            w_v = cp.Variable(cspec.n)
            prob = cp.Problem(
                cp.Minimize(cp.quad_form(w_v, cp.psd_wrap(cov_ann))),
                cspec.build_cvxpy_constraints(w_v) + [mu_ann @ w_v >= float(target_r)],
            )
            try:
                prob.solve(solver=cp.CLARABEL, **CLARABEL_OPTIONS)
                if prob.status in (cp.OPTIMAL, cp.OPTIMAL_INACCURATE) and w_v.value is not None:
                    w_pt = np.asarray(w_v.value, dtype=np.float64).ravel()
                else:
                    continue
            except Exception:
                continue

        ann_ret = float(mu_ann @ w_pt)
        ann_vol = math.sqrt(max(0.0, float(w_pt @ cov_ann @ w_pt)))
        sr = (ann_ret - rf_ann) / ann_vol if ann_vol > 1e-12 else None
        points.append(
            {
                "point": len(points) + 1,
                "annVol": _clean_float(ann_vol, 6),
                "annReturn": _clean_float(ann_ret, 6),
                "sharpe": _clean_float(sr, 6),
            }
        )
    return points


def _is_calendar_rebalance(prev_date: str, curr_date: str, mode: str) -> bool:
    if mode == "monthly":
        return prev_date[:7] != curr_date[:7]
    if mode == "quarterly":
        pq = (prev_date[:4], (int(prev_date[5:7]) - 1) // 3)
        cq = (curr_date[:4], (int(curr_date[5:7]) - 1) // 3)
        return pq != cq
    return False


def _correlation_matrix_safe(mat: np.ndarray) -> np.ndarray:
    n = mat.shape[1]
    if mat.shape[0] < 2:
        return np.eye(n, dtype=np.float64)
    centered = mat - np.mean(mat, axis=0, keepdims=True)
    norms = np.sqrt(np.sum(centered * centered, axis=0))
    out = np.eye(n, dtype=np.float64)
    for i in range(n):
        for j in range(i + 1, n):
            denom = norms[i] * norms[j]
            val = float(np.dot(centered[:, i], centered[:, j]) / denom) if denom > 1e-15 else 0.0
            val = max(-1.0, min(1.0, val))
            out[i, j] = val
            out[j, i] = val
    return out


def _average_off_diagonal(mat: np.ndarray) -> float | None:
    n = mat.shape[0]
    if n < 2:
        return None
    total = 0.0
    count = 0
    for i in range(n):
        for j in range(i + 1, n):
            if math.isfinite(float(mat[i, j])):
                total += float(mat[i, j])
                count += 1
    return total / count if count > 0 else None


def _simulate_oos_method(
    method: str,
    dates: list[str],
    ret_mat: np.ndarray,
    ovn_mat: np.ndarray | None,
    intra_mat: np.ndarray | None,
    rf_ann_series: np.ndarray,
    rf_per_series: np.ndarray,
    cfg: PortfolioConfig,
    cspec: _ConstraintSpec,
    *,
    rebalance_mode: str,
    effective_timing: str,
    ann_factor: float,
    market_weights: np.ndarray | None = None,
    cancel_check: Callable[[], None] | None = None,
) -> dict[str, Any]:
    """Run strictly causal out-of-sample rolling rebalance simulation for one optimizer."""
    t_len, n_assets = ret_mat.shape
    lookback = int(cfg.lookbackWindow)
    use_shrinkage = cfg.shrinkage == "ledoit_wolf"
    cost_rate = (float(cfg.commissionBps) + float(cfg.slippageBps)) / 10000.0
    use_next_open = effective_timing == "next_open" and ovn_mat is not None and intra_mat is not None

    vt = cfg.volTargetOverlay
    vt_enabled = bool(vt is not None and vt.enabled)
    vt_target = float(vt.targetVol) if vt_enabled and vt is not None else 0.10
    vt_lam = float(vt.ewmaLambda) if vt_enabled and vt is not None else 0.94
    vt_min_lev = float(vt.minLeverage) if vt_enabled and vt is not None else 1.0
    vt_max_lev = float(vt.maxLeverage) if vt_enabled and vt is not None else 1.0

    oos_dates: list[str] = []
    net_returns: list[float] = []
    gross_returns: list[float] = []
    rf_oos: list[float] = []
    leverage_series: list[float] = []
    weight_history: list[dict[str, Any]] = []

    # Base full-investment drifted weights (sum == 1 once invested)
    base_current_w: np.ndarray | None = None
    base_target_w: np.ndarray | None = None

    # Actual effective risk weights (sum == actual risk exposure L; zero before initial build)
    eff_current_w = np.zeros(n_assets, dtype=np.float64)
    eff_cash_w = 1.0

    # Causal EWMA variance state for Vol-Target overlay (updated only after close of day t)
    ewma_var = 0.0
    ewma_initialized = False

    total_turnover = 0.0
    total_cost_drag = 0.0
    rebalance_count = 0

    for t in range(lookback, t_len):
        if (t - lookback) % 16 == 0:
            _check_cancel(cancel_check)

        is_initial = base_current_w is None
        should_rebalance = False
        if is_initial:
            should_rebalance = True
        elif rebalance_mode == "drift_threshold":
            assert base_current_w is not None and base_target_w is not None
            max_drift = float(np.max(np.abs(base_current_w - base_target_w)))
            if max_drift >= float(cfg.driftThreshold):
                should_rebalance = True
        else:
            should_rebalance = _is_calendar_rebalance(dates[t - 1], dates[t], rebalance_mode)

        # Decision made at close of t-1 using strictly historical window [t - lookback, t - 1]
        if should_rebalance:
            hist = ret_mat[t - lookback : t]
            means, cov, _ = stats.ledoit_wolf_cov(hist, use_shrinkage=use_shrinkage)
            # Strictly use t-1 observable annual RF for optimization
            rf_ann_obs = float(rf_ann_series[t - 1])
            # Strictly pass t-1 closing base weights (NEVER day-t overnight drifted weights) to mvo_turnover
            w_prev_for_opt = None if is_initial else base_current_w.copy()
            next_base_target = _solve_weights_for_method(
                method,
                hist,
                means,
                cov,
                rf_ann_obs,
                ann_factor,
                cfg,
                cspec,
                w_prev=w_prev_for_opt,
                market_weights=market_weights,
            )
            base_target_w = next_base_target
            desired_base_w = next_base_target
            if not is_initial:
                rebalance_count += 1
        else:
            assert base_current_w is not None
            desired_base_w = base_current_w

        # Determine causal Vol-Target leverage L_t using ONLY returns <= t - 1
        if vt_enabled:
            if not ewma_initialized:
                # Seed causal EWMA from strictly historical [t - lookback, t - 1] portfolio returns
                hist_port_r = ret_mat[t - lookback : t] @ desired_base_w
                ewma_hist = stats.ewma_volatility(hist_port_r, lam=vt_lam, ann_factor=ann_factor)
                sigma_prev = float(ewma_hist[-1]) if ewma_hist.size > 0 else vt_target
                ewma_var = (sigma_prev * sigma_prev) / float(ann_factor)
                ewma_initialized = True
            else:
                sigma_prev = math.sqrt(max(0.0, ewma_var * float(ann_factor)))

            raw_lev = (vt_target / sigma_prev) if sigma_prev > 1e-10 else min(1.0, vt_max_lev)
            lev_t = max(vt_min_lev, min(vt_max_lev, raw_lev))
        else:
            lev_t = 1.0

        desired_eff_w = lev_t * desired_base_w
        rf_t = float(rf_per_series[t])

        # Execute day t
        r_full = ret_mat[t]
        need_trade = should_rebalance or vt_enabled

        if use_next_open:
            assert ovn_mat is not None and intra_mat is not None
            r_ovn = ovn_mat[t]
            r_intra = intra_mat[t]

            if is_initial:
                # Empty book overnight: NEVER capture unheld T-1 close -> T open overnight gap
                port_ovn = 0.0
                eff_open_pre = np.zeros(n_assets, dtype=np.float64)
            else:
                port_ovn = float(np.dot(eff_current_w, r_ovn))
                denom_ovn = 1.0 + port_ovn
                if denom_ovn > 1e-9:
                    eff_open_pre = (eff_current_w * (1.0 + r_ovn)) / denom_ovn
                else:
                    eff_open_pre = np.zeros(n_assets, dtype=np.float64)

            if need_trade:
                turnover_t = float(np.sum(np.abs(desired_eff_w - eff_open_pre)))
                fee_t = turnover_t * cost_rate
                active_eff_w = desired_eff_w
                active_cash_w = 1.0 - lev_t
            else:
                turnover_t = 0.0
                fee_t = 0.0
                active_eff_w = eff_open_pre
                active_cash_w = 1.0 - float(np.sum(active_eff_w))

            # Cash / financing accrual on (1 - L_t)
            cash_accrual = active_cash_w * rf_t if (vt_enabled and abs(active_cash_w) > 1e-15) else 0.0
            port_intra = float(np.dot(active_eff_w, r_intra)) + cash_accrual

            gross_t = (1.0 + port_ovn) * (1.0 + port_intra) - 1.0
            net_t = (1.0 + port_ovn) * (1.0 - fee_t) * (1.0 + port_intra) - 1.0

            # Drift effective and base weights to day-t close
            denom_intra = 1.0 + port_intra
            if denom_intra > 1e-9:
                eff_current_w = (active_eff_w * (1.0 + r_intra)) / denom_intra
                eff_cash_w = (active_cash_w * (1.0 + (rf_t if vt_enabled else 0.0))) / denom_intra
            else:
                eff_current_w = np.zeros(n_assets, dtype=np.float64)
                eff_cash_w = 1.0

            # Base portfolio return for causal EWMA volatility state (purely unlevered full investment)
            if should_rebalance:
                base_intra_r = float(np.dot(desired_base_w, r_intra))
                base_ovn_r = 0.0 if is_initial else float(np.dot(base_current_w, r_ovn))
                base_day_r = (1.0 + base_ovn_r) * (1.0 + base_intra_r) - 1.0
                base_denom = 1.0 + base_intra_r
                base_current_w = (
                    (desired_base_w * (1.0 + r_intra)) / base_denom if base_denom > 1e-9 else desired_base_w.copy()
                )
            else:
                assert base_current_w is not None
                base_day_r = float(np.dot(base_current_w, r_full))
                base_denom = 1.0 + base_day_r
                base_current_w = (
                    (base_current_w * (1.0 + r_full)) / base_denom if base_denom > 1e-9 else base_current_w.copy()
                )
        else:
            # Close-to-close execution (or degraded close_to_close_approx when open prices are absent)
            if need_trade:
                turnover_t = float(np.sum(np.abs(desired_eff_w - eff_current_w)))
                fee_t = turnover_t * cost_rate
                active_eff_w = desired_eff_w
                active_cash_w = 1.0 - lev_t
            else:
                turnover_t = 0.0
                fee_t = 0.0
                active_eff_w = eff_current_w
                active_cash_w = eff_cash_w

            cash_accrual = active_cash_w * rf_t if (vt_enabled and abs(active_cash_w) > 1e-15) else 0.0
            gross_t = float(np.dot(active_eff_w, r_full)) + cash_accrual
            net_t = (1.0 - fee_t) * (1.0 + gross_t) - 1.0

            denom_full = 1.0 + gross_t
            if denom_full > 1e-9:
                eff_current_w = (active_eff_w * (1.0 + r_full)) / denom_full
                eff_cash_w = (active_cash_w * (1.0 + (rf_t if vt_enabled else 0.0))) / denom_full
            else:
                eff_current_w = np.zeros(n_assets, dtype=np.float64)
                eff_cash_w = 1.0

            base_day_r = float(np.dot(desired_base_w, r_full))
            base_denom = 1.0 + base_day_r
            base_current_w = (
                (desired_base_w * (1.0 + r_full)) / base_denom if base_denom > 1e-9 else desired_base_w.copy()
            )

        total_turnover += turnover_t
        total_cost_drag += fee_t

        if should_rebalance:
            assert base_target_w is not None
            weight_history.append(
                {
                    "date": dates[t],
                    "weights": {a: float(base_target_w[i]) for i, a in enumerate(cspec.assets)},
                    "weightsList": [float(w_i) for w_i in base_target_w],
                    "groupWeights": cspec.compute_group_weights(base_target_w),
                    "turnover": float(turnover_t),
                    "fee": float(fee_t),
                    "leverage": float(lev_t),
                    "cashWeight": float(1.0 - lev_t),
                    "isInitial": bool(is_initial),
                }
            )

        # Update causal EWMA variance strictly after day-t close (for t+1)
        if vt_enabled:
            ewma_var = vt_lam * ewma_var + (1.0 - vt_lam) * (base_day_r * base_day_r)

        oos_dates.append(dates[t])
        gross_returns.append(float(gross_t))
        net_returns.append(float(net_t))
        rf_oos.append(float(rf_t))
        leverage_series.append(float(lev_t))

    # Performance metrics: pass scalar riskFreeRate in fixed mode, time-varying rf_t array in time_varying_us_3m
    rf_for_metrics: float | np.ndarray = (
        np.asarray(rf_oos, dtype=np.float64) if cfg.riskFreeMode == "time_varying_us_3m" else float(cfg.riskFreeRate)
    )
    perf = stats.compute_performance_metrics(
        net_returns,
        ann_factor=ann_factor,
        risk_free_rate=rf_for_metrics,
    )

    n_oos = len(net_returns)
    years = n_oos / float(ann_factor)
    ann_turnover = total_turnover / years if years > 0.0 else 0.0

    # Half-Kelly cap reference from OOS realized excess return & variance
    net_arr = np.asarray(net_returns, dtype=np.float64)
    rf_arr = np.asarray(rf_oos, dtype=np.float64)
    excess_arr = net_arr - rf_arr
    period_var = float(np.var(net_arr, ddof=1)) if n_oos > 1 else 0.0
    raw_full_kelly = float(np.mean(excess_arr)) / period_var if period_var > 1e-12 else 0.0
    half_kelly_cap = _clean_float(max(0.0, min(1.0, 0.5 * raw_full_kelly)), 4)

    avg_lev = float(np.mean(leverage_series)) if leverage_series else 1.0
    min_lev_used = float(np.min(leverage_series)) if leverage_series else 1.0
    max_lev_used = float(np.max(leverage_series)) if leverage_series else 1.0

    return {
        "method": method,
        "rebalance": rebalance_mode,
        "effectiveExecutionTiming": effective_timing,
        "metrics": {
            "oosPeriods": perf["periods"],
            "oosStartDate": oos_dates[0],
            "oosEndDate": oos_dates[-1],
            "totalReturn": perf["totalReturn"],
            "cagr": perf["cagr"],
            "annVol": perf["annVol"],
            "sharpe": perf["sharpe"],
            "sortino": perf["sortino"],
            "calmar": perf["calmar"],
            "maxDrawdown": perf["maxDrawdown"],
            "maxDrawdownDuration": perf["maxDrawdownDuration"],
            "winRate": perf["winRate"],
            "profitFactor": perf["profitFactor"],
            "var95": perf["var95"],
            "cvar95": perf["cvar95"],
            "var99": perf["var99"],
            "cvar99": perf["cvar99"],
            "rebalanceCount": int(rebalance_count),
            "totalTurnover": float(total_turnover),
            "annualizedTurnover": float(ann_turnover),
            "totalCostDrag": float(total_cost_drag),
            "halfKellyCap": half_kelly_cap,
            "avgLeverage": _clean_float(avg_lev, 6),
            "minLeverageUsed": _clean_float(min_lev_used, 6),
            "maxLeverageUsed": _clean_float(max_lev_used, 6),
        },
        "oosDates": oos_dates,
        "netReturns": net_returns,
        "grossReturns": gross_returns,
        "rfPeriodic": rf_oos,
        "leverageSeries": leverage_series,
        "equityCurve": perf["equityCurve"],
        "drawdownCurve": perf["drawdownCurve"],
        "weightHistory": weight_history,
        "finalBaseWeights": base_current_w.copy() if base_current_w is not None else None,
    }


def _evaluate_stress_scenarios(
    simulations: list[dict[str, Any]],
    cfg: PortfolioConfig,
    ann_factor: float,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Slice OOS returns across built-in and custom historical crisis windows."""
    scenarios_to_check: list[tuple[str, str, str]] = []
    if cfg.stressScenarios is None:
        for name, (sd, ed) in BUILTIN_STRESS_SCENARIOS.items():
            scenarios_to_check.append((name, sd, ed))
    else:
        for name in cfg.stressScenarios:
            sd, ed = BUILTIN_STRESS_SCENARIOS[name]
            scenarios_to_check.append((name, sd, ed))

    if cfg.customStressScenarios:
        for custom in cfg.customStressScenarios:
            scenarios_to_check.append((custom.name, custom.startDate, custom.endDate))

    oos_dates = simulations[0]["oosDates"]
    stress_map: dict[str, Any] = {}
    stress_rows: list[dict[str, Any]] = []

    for sc_name, sc_start, sc_end in scenarios_to_check:
        idxs = [i for i, d in enumerate(oos_dates) if sc_start <= d <= sc_end]
        if not idxs:
            continue

        sc_methods: dict[str, Any] = {}
        for sim in simulations:
            sub_rets = [sim["netReturns"][i] for i in idxs]
            rf_sub: float | np.ndarray = (
                np.asarray([sim["rfPeriodic"][i] for i in idxs], dtype=np.float64)
                if cfg.riskFreeMode == "time_varying_us_3m"
                else float(cfg.riskFreeRate)
            )
            sc_perf = stats.compute_performance_metrics(
                sub_rets,
                ann_factor=ann_factor,
                risk_free_rate=rf_sub,
            )
            m_summary = {
                "totalReturn": sc_perf["totalReturn"],
                "cagr": sc_perf["cagr"],
                "annVol": sc_perf["annVol"],
                "sharpe": sc_perf["sharpe"],
                "maxDrawdown": sc_perf["maxDrawdown"],
                "maxDrawdownDuration": sc_perf["maxDrawdownDuration"],
            }
            sc_methods[sim["method"]] = m_summary
            stress_rows.append(
                {
                    "scenario": sc_name,
                    "method": sim["method"],
                    "startDate": sc_start,
                    "endDate": sc_end,
                    "overlapStartDate": oos_dates[idxs[0]],
                    "overlapEndDate": oos_dates[idxs[-1]],
                    "tradingDays": len(idxs),
                    **m_summary,
                }
            )

        stress_map[sc_name] = {
            "scenario": sc_name,
            "startDate": sc_start,
            "endDate": sc_end,
            "overlapStartDate": oos_dates[idxs[0]],
            "overlapEndDate": oos_dates[idxs[-1]],
            "tradingDays": len(idxs),
            "methods": sc_methods,
        }

    return stress_map, stress_rows


def _parse_config_and_extras(
    config: PortfolioConfig | dict[str, Any] | None,
) -> tuple[PortfolioConfig, str | None, dict[str, float] | list[float] | None, int, int]:
    """Validate PortfolioConfig while cleanly accepting optional engine-level dict extras."""
    extra_matrix_kind: str | None = None
    extra_market_weights: dict[str, float] | list[float] | None = None
    bootstrap_seed = DEFAULT_BOOTSTRAP_SEED
    bootstrap_block_size = DEFAULT_BOOTSTRAP_BLOCK_SIZE

    if config is None:
        return PortfolioConfig(), extra_matrix_kind, extra_market_weights, bootstrap_seed, bootstrap_block_size
    if isinstance(config, PortfolioConfig):
        return config, extra_matrix_kind, extra_market_weights, bootstrap_seed, bootstrap_block_size
    if isinstance(config, dict):
        raw = dict(config)
        if "matrixValueKind" in raw:
            extra_matrix_kind = raw.pop("matrixValueKind")
        if "marketWeights" in raw:
            extra_market_weights = raw.pop("marketWeights")
        if "bootstrapSeed" in raw:
            bootstrap_seed = int(raw.pop("bootstrapSeed"))
        if "bootstrapBlockSize" in raw:
            bootstrap_block_size = int(raw.pop("bootstrapBlockSize"))
        cfg = PortfolioConfig.model_validate(raw)
        return cfg, extra_matrix_kind, extra_market_weights, bootstrap_seed, bootstrap_block_size

    raise QuantEngineError(
        INVALID_QUANT_PARAMS,
        "config 必须是 PortfolioConfig、dict 或 None。",
        {"type": type(config).__name__},
    )


def _resolve_market_weights(
    raw_mkt: dict[str, float] | list[float] | None,
    assets: list[str],
) -> np.ndarray | None:
    if raw_mkt is None:
        return None
    if isinstance(raw_mkt, dict):
        vec = np.array([float(raw_mkt.get(a, 0.0)) for a in assets], dtype=np.float64)
    else:
        vec = np.asarray(raw_mkt, dtype=np.float64).ravel()
        require(vec.size == len(assets), INVALID_QUANT_PARAMS, "marketWeights 长度必须与资产数量一致。")
    require(
        bool(np.all(np.isfinite(vec)) and np.all(vec >= 0.0) and float(np.sum(vec)) > 1e-12),
        INVALID_QUANT_PARAMS,
        "marketWeights 必须为非负有限值且总和大于 0。",
    )
    return vec / float(np.sum(vec))


def run_portfolio_v2(
    df: pl.DataFrame,
    config: PortfolioConfig | dict[str, Any] | None = None,
    *,
    macro_df: pl.DataFrame | None = None,
    open_df: pl.DataFrame | None = None,
    date_col: str = "date",
    ann_factor: float = 252.0,
    cancel_check: Callable[[], None] | None = None,
    matrix_value_kind: str | None = None,
) -> dict[str, Any]:
    """Run deterministic US / Global ETF asset allocation V2 backtest and risk diagnostics."""
    _check_cancel(cancel_check)
    pl_df = _ensure_polars_df(df, "df")
    cfg, cfg_matrix_kind, raw_mkt_weights, bootstrap_seed, bootstrap_block_size = _parse_config_and_extras(config)
    eff_matrix_kind = matrix_value_kind if matrix_value_kind is not None else cfg_matrix_kind

    require(
        math.isfinite(float(ann_factor)) and float(ann_factor) > 0.0,
        INVALID_QUANT_PARAMS,
        "ann_factor 必须为有限正数。",
    )

    panel = _prepare_market_panels(
        pl_df,
        cfg,
        open_df=open_df,
        date_col=date_col,
        matrix_value_kind=eff_matrix_kind,
    )
    assets: list[str] = panel["assets"]
    dates: list[str] = panel["dates"]
    ret_mat: np.ndarray = panel["returns"]
    ovn_mat: np.ndarray | None = panel["overnightReturns"]
    intra_mat: np.ndarray | None = panel["intradayReturns"]
    has_aligned_open: bool = panel["hasAlignedOpen"]
    warnings: list[str] = list(panel["warnings"])

    t_len, n_assets = ret_mat.shape
    lookback = int(cfg.lookbackWindow)
    require(
        t_len >= lookback + 5,
        INSUFFICIENT_OBSERVATIONS,
        f"多资产组合 OOS 回测至少需要 lookbackWindow + 5 = {lookback + 5} 期完整收益数据，当前仅 {t_len} 期。",
        {"observations": t_len, "required": lookback + 5},
    )
    if t_len < lookback + 20:
        warnings.append(
            f"OOS 观测期仅 {t_len - lookback} 期（建议至少 20 期），统计指标与 Bootstrap 置信区间可能偏宽。"
        )

    # Validate constraints & check exact feasibility upfront (raises QUANT_INFEASIBLE_CONSTRAINTS on conflict)
    cspec = _ConstraintSpec(assets, cfg.minWeight, cfg.maxWeight, cfg.groupConstraints)
    if (
        not cspec.groups
        and (abs(n_assets * cfg.maxWeight - 1.0) < 1e-9 or abs(n_assets * cfg.minWeight - 1.0) < 1e-9)
    ):
        warnings.append("当前权重盒约束只允许等权配置，无法用此样本比较优化方法差异。")

    # Validate Black-Litterman views upfront if requested (so bad asset names fail fast)
    if "black_litterman" in cfg.methods and cfg.views:
        _build_bl_matrices(cfg.views, assets, np.eye(n_assets, dtype=np.float64), cfg.tau)

    market_weights = _resolve_market_weights(raw_mkt_weights, assets)

    # Determine effective execution timing with explicit degradation warning
    if cfg.executionTiming == "next_open":
        if has_aligned_open:
            effective_timing = "next_open"
        else:
            effective_timing = "close_to_close_approx"
            warnings.append(
                "未提供同口径开盘价（open_df 或长表 adj_open），"
                'executionTiming 已显式降级为 "close_to_close_approx"（存在隔夜跳空近似误差）。'
            )
    else:
        effective_timing = "close_to_close"

    # Align risk-free series strictly PIT-causal
    rf_ann_series, rf_per_series, rf_warnings, effective_rf_unit = _align_risk_free_series(
        dates,
        cfg,
        macro_df,
        date_col=date_col,
        ann_factor=ann_factor,
        lookback_window=lookback,
    )
    warnings.extend(rf_warnings)

    # Run rolling OOS simulations for all requested methods
    simulations: list[dict[str, Any]] = []
    for method in cfg.methods:
        _check_cancel(cancel_check)
        sim = _simulate_oos_method(
            method,
            dates,
            ret_mat,
            ovn_mat,
            intra_mat,
            rf_ann_series,
            rf_per_series,
            cfg,
            cspec,
            rebalance_mode=cfg.rebalance,
            effective_timing=effective_timing,
            ann_factor=ann_factor,
            market_weights=market_weights,
            cancel_check=cancel_check,
        )
        simulations.append(sim)

    sim_by_method = {sim["method"]: sim for sim in simulations}

    # Latest estimation window snapshot
    _check_cancel(cancel_check)
    latest_window = ret_mat[t_len - lookback : t_len]
    latest_means, latest_cov, shrinkage_intensity = stats.ledoit_wolf_cov(
        latest_window,
        use_shrinkage=(cfg.shrinkage == "ledoit_wolf"),
    )
    latest_mu_ann = latest_means * float(ann_factor)
    latest_cov_ann = _ensure_pd_cov(latest_cov * float(ann_factor))
    latest_rf_ann = float(rf_ann_series[-1])

    frontier_points = _compute_efficient_frontier(latest_mu_ann, latest_cov_ann, latest_rf_ann, cspec)

    latest_allocations: dict[str, Any] = {}
    for method in cfg.methods:
        w_prev_latest = sim_by_method[method]["finalBaseWeights"] if method == "mvo_turnover" else None
        w_latest = _solve_weights_for_method(
            method,
            latest_window,
            latest_means,
            latest_cov,
            latest_rf_ann,
            ann_factor,
            cfg,
            cspec,
            w_prev=w_prev_latest,
            market_weights=market_weights,
        )
        est_ann_vol = math.sqrt(max(0.0, float(w_latest @ latest_cov_ann @ w_latest)))
        est_ann_ret = float(latest_mu_ann @ w_latest)
        rc = _compute_risk_contributions(w_latest, latest_cov_ann)
        target_rc = 1.0 / n_assets
        interior = bool(np.all((w_latest > cfg.minWeight + 1e-4) & (w_latest < cfg.maxWeight - 1e-4)))
        max_rc_dev = float(np.max(np.abs(rc - target_rc)))
        latest_allocations[method] = {
            "weights": {a: float(w_latest[i]) for i, a in enumerate(assets)},
            "groupWeights": cspec.compute_group_weights(w_latest),
            "riskContributionPct": {a: float(rc[i]) for i, a in enumerate(assets)},
            "estimatedAnnVol": _clean_float(est_ann_vol, 6),
            "estimatedAnnReturn": _clean_float(est_ann_ret, 6),
            "allInteriorWeights": interior,
            "maxRiskContributionDeviation": _clean_float(max_rc_dev, 6),
        }

    # Tail / Downside correlation analysis (V1 compatible)
    mkt_returns = np.mean(ret_mat, axis=1)
    sorted_indices = sorted(range(t_len), key=lambda i: (float(mkt_returns[i]), i))
    tail_count = min(t_len, max(10, int(math.floor(t_len * float(cfg.downsideQuantile)))))
    tail_idx_set = set(sorted_indices[:tail_count])
    downside_mat = ret_mat[[i for i in range(t_len) if i in tail_idx_set]]

    normal_corr = _correlation_matrix_safe(ret_mat)
    downside_corr = _correlation_matrix_safe(downside_mat)
    avg_normal_corr = _clean_float(_average_off_diagonal(normal_corr), 4)
    avg_downside_corr = _clean_float(_average_off_diagonal(downside_corr), 4)
    tail_corr_delta = (
        _clean_float(avg_downside_corr - avg_normal_corr, 4)
        if (avg_normal_corr is not None and avg_downside_corr is not None)
        else None
    )
    tail_corr_spike = bool(tail_corr_delta is not None and tail_corr_delta >= 0.15)
    if tail_corr_spike:
        warnings.append(
            f"尾部相关性坍塌预警：最差 {round(cfg.downsideQuantile * 100)}% 下跌日平均相关性"
            f"（{avg_downside_corr}）较常态（{avg_normal_corr}）上升 +{tail_corr_delta}，存在暴跌共振风险。"
        )

    # Built-in & custom crisis scenario slicing
    stress_scenarios, stress_scenario_rows = _evaluate_stress_scenarios(simulations, cfg, ann_factor)

    # Fixed-seed Circular Block Bootstrap for every method
    bootstrap_results: dict[str, Any] = {}
    for sim in simulations:
        _check_cancel(cancel_check)
        bootstrap_results[sim["method"]] = stats.block_bootstrap_metrics(
            sim["netReturns"],
            n_samples=int(cfg.bootstrapSamples),
            block_size=bootstrap_block_size,
            seed=bootstrap_seed,
            ann_factor=ann_factor,
        )

    # Rebalance frequency sensitivity comparison (same convention as V1)
    base_rebal_method = "risk_parity" if "risk_parity" in cfg.methods else cfg.methods[0]
    rebalance_comparison: list[dict[str, Any]] = []
    for mode in ("monthly", "quarterly", "drift_threshold"):
        _check_cancel(cancel_check)
        if mode == cfg.rebalance:
            r_sim = sim_by_method[base_rebal_method]
        else:
            r_sim = _simulate_oos_method(
                base_rebal_method,
                dates,
                ret_mat,
                ovn_mat,
                intra_mat,
                rf_ann_series,
                rf_per_series,
                cfg,
                cspec,
                rebalance_mode=mode,
                effective_timing=effective_timing,
                ann_factor=ann_factor,
                market_weights=market_weights,
                cancel_check=cancel_check,
            )
        rm = r_sim["metrics"]
        rebalance_comparison.append(
            {
                "method": base_rebal_method,
                "rebalance": mode,
                "totalReturn": rm["totalReturn"],
                "cagr": rm["cagr"],
                "annVol": rm["annVol"],
                "sharpe": rm["sharpe"],
                "maxDrawdown": rm["maxDrawdown"],
                "rebalanceCount": rm["rebalanceCount"],
                "annualizedTurnover": rm["annualizedTurnover"],
                "totalCostDrag": rm["totalCostDrag"],
            }
        )

    # Aligned OOS equity series for Notebook / Graphic Walker
    oos_dates = simulations[0]["oosDates"]
    equity_series: list[dict[str, Any]] = []
    for i, d in enumerate(oos_dates):
        row: dict[str, Any] = {"date": d}
        for sim in simulations:
            m = sim["method"]
            row[f"{m}_equity"] = _clean_float(sim["equityCurve"][i], 6)
            row[f"{m}_drawdown"] = _clean_float(-sim["drawdownCurve"][i], 6)
        equity_series.append(row)

    # Comparison table & per-method detailed dictionary
    comparison_table: list[dict[str, Any]] = []
    methods_detail: dict[str, Any] = {}
    for sim in simulations:
        m = sim["method"]
        boot = bootstrap_results[m]
        alloc = latest_allocations[m]
        comparison_table.append(
            {
                "method": m,
                **sim["metrics"],
                "estimatedLatestAnnVol": alloc["estimatedAnnVol"],
                "maxRiskContributionDeviation": alloc["maxRiskContributionDeviation"],
                "bootstrapCagrP05": boot["cagr"]["p05"],
                "bootstrapCagrP50": boot["cagr"]["p50"],
                "bootstrapCagrP95": boot["cagr"]["p95"],
                "bootstrapMaxDrawdownP05": boot["maxDrawdown"]["p05"],
                "bootstrapMaxDrawdownP50": boot["maxDrawdown"]["p50"],
                "bootstrapMaxDrawdownP95": boot["maxDrawdown"]["p95"],
            }
        )
        methods_detail[m] = {
            "method": m,
            "rebalance": sim["rebalance"],
            "effectiveExecutionTiming": sim["effectiveExecutionTiming"],
            "metrics": sim["metrics"],
            "oosDates": sim["oosDates"],
            "netReturns": sim["netReturns"],
            "grossReturns": sim["grossReturns"],
            "rfPeriodic": sim["rfPeriodic"],
            "leverageSeries": sim["leverageSeries"],
            "equityCurve": sim["equityCurve"],
            "drawdownCurve": sim["drawdownCurve"],
            "weightHistory": sim["weightHistory"],
            "latestAllocation": alloc,
            "bootstrap": boot,
        }

    # Tidy risk contribution table
    risk_contribution_rows: list[dict[str, Any]] = []
    for method in cfg.methods:
        alloc = latest_allocations[method]
        for a in assets:
            risk_contribution_rows.append(
                {
                    "method": method,
                    "asset": a,
                    "weight": alloc["weights"][a],
                    "risk_contribution_pct": alloc["riskContributionPct"][a],
                }
            )

    one_way_bps = float(cfg.commissionBps) + float(cfg.slippageBps)
    return {
        "assets": assets,
        "config": {
            "methods": list(cfg.methods),
            "lookbackWindow": lookback,
            "rebalance": cfg.rebalance,
            "driftThreshold": float(cfg.driftThreshold),
            "minWeight": float(cfg.minWeight),
            "maxWeight": float(cfg.maxWeight),
            "groupConstraints": [g.model_dump() for g in cfg.groupConstraints] if cfg.groupConstraints else None,
            "views": [v.model_dump() for v in cfg.views] if cfg.views else None,
            "turnoverPenalty": float(cfg.turnoverPenalty),
            "riskAversion": float(cfg.riskAversion),
            "tau": float(cfg.tau),
            "cvarAlpha": float(cfg.cvarAlpha),
            "shrinkage": cfg.shrinkage,
            "shrinkageIntensity": _clean_float(shrinkage_intensity, 6),
            "riskFreeRate": float(cfg.riskFreeRate),
            "riskFreeMode": cfg.riskFreeMode,
            "effectiveRiskFreeMode": cfg.riskFreeMode,
            "riskFreeRateUnit": cfg.riskFreeRateUnit,
            "effectiveRiskFreeRateUnit": effective_rf_unit,
            "executionTiming": cfg.executionTiming,
            "effectiveExecutionTiming": effective_timing,
            "volTargetOverlay": cfg.volTargetOverlay.model_dump() if cfg.volTargetOverlay else None,
            "downsideQuantile": float(cfg.downsideQuantile),
            "commissionBps": float(cfg.commissionBps),
            "slippageBps": float(cfg.slippageBps),
            "oneWayBps": one_way_bps,
            "annualizationFactor": float(ann_factor),
            "bootstrapSamples": int(cfg.bootstrapSamples),
            "bootstrapSeed": bootstrap_seed,
            "bootstrapBlockSize": bootstrap_block_size,
        },
        "oosRollingEnforced": True,
        "effectiveExecutionTiming": effective_timing,
        "comparisonTable": comparison_table,
        "methods": methods_detail,
        "latestAllocations": latest_allocations,
        "riskContributionRows": risk_contribution_rows,
        "tailRisk": {
            "downsideQuantile": float(cfg.downsideQuantile),
            "downsideDaysCount": int(downside_mat.shape[0]),
            "totalDaysCount": int(t_len),
            "avgNormalCorrelation": avg_normal_corr,
            "avgDownsideCorrelation": avg_downside_corr,
            "tailCorrelationDelta": tail_corr_delta,
            "tailCorrelationSpike": tail_corr_spike,
            "normalCorrelation": {
                "assets": assets,
                "matrix": [[_clean_float(v, 4) for v in row] for row in normal_corr],
            },
            "downsideCorrelation": {
                "assets": assets,
                "matrix": [[_clean_float(v, 4) for v in row] for row in downside_corr],
            },
        },
        "stressScenarios": stress_scenarios,
        "stressScenarioRows": stress_scenario_rows,
        "bootstrap": bootstrap_results,
        "rebalanceComparison": rebalance_comparison,
        "frontierPoints": frontier_points,
        "equitySeries": equity_series,
        "warnings": warnings,
    }
