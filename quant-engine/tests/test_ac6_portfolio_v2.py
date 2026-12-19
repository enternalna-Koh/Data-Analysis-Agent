"""Adversarial & acceptance test suite for V2-AC-6 / G-04 / G-07 (ETF Portfolio Allocation V2)."""

from __future__ import annotations

import datetime as dt
import math
from typing import Any

import numpy as np
import polars as pl
import pytest

from quant_engine.engines.portfolio_v2 import run_portfolio_v2
from quant_engine.engines.stats import annual_rate_to_periodic, compute_performance_metrics
from quant_engine.errors import (
    INVALID_QUANT_PARAMS,
    QUANT_INFEASIBLE_CONSTRAINTS,
    QUANT_JOB_CANCELLED,
    QUANT_PORTFOLIO_GAP,
    QuantEngineError,
)
from quant_engine.schemas import BlView, CustomStressScenario, GroupConstraint, PortfolioConfig, VolTargetOverlay

ALL_8_METHODS = [
    "equal_weight",
    "min_variance",
    "risk_parity",
    "max_sharpe",
    "hrp",
    "black_litterman",
    "min_cvar",
    "mvo_turnover",
]

STANDARD_GROUPS = [
    GroupConstraint(name="Equity", assets=["SPY", "QQQ"], minWeight=0.30, maxWeight=0.60),
    GroupConstraint(name="Bond", assets=["TLT", "IEF"], minWeight=0.25, maxWeight=0.55),
    GroupConstraint(name="Gold", assets=["GLD"], minWeight=0.05, maxWeight=0.20),
]


def _business_days(start: str, end: str) -> list[str]:
    cur = dt.date.fromisoformat(start)
    stop = dt.date.fromisoformat(end)
    days: list[str] = []
    while cur <= stop:
        if cur.weekday() < 5:
            days.append(cur.isoformat())
        cur += dt.timedelta(days=1)
    return days


def _build_synthetic_6etf_dataset(
    start: str = "2019-10-01",
    end: str = "2023-06-30",
    seed: int = 42,
) -> tuple[pl.DataFrame, pl.DataFrame, pl.DataFrame, pl.DataFrame]:
    """Deterministically synthesize 6-ETF close/open wide tables, long table, and macro_df in memory.

    Embeds realistic crisis regimes:
    - 2020-02-19 ~ 2020-03-23: COVID equity crash (bonds rally, equity plunges, high downside correlation)
    - 2022-01-03 ~ 2022-10-14: Rate hike stock-bond simultaneous drawdown (rf jumps from 0.2% to 5.2%)
    - 2023-03-08 ~ 2023-03-24: Regional bank stress
    """
    dates = _business_days(start, end)
    n_days = len(dates)
    assets = ["SPY", "QQQ", "TLT", "IEF", "GLD", "DBC"]
    n_assets = len(assets)

    rng = np.random.Generator(np.random.PCG64(seed))

    # Base correlation structure across [SPY, QQQ, TLT, IEF, GLD, DBC]
    corr = np.array(
        [
            [1.00, 0.88, -0.25, -0.15, 0.05, 0.30],
            [0.88, 1.00, -0.22, -0.12, 0.04, 0.25],
            [-0.25, -0.22, 1.00, 0.85, 0.20, -0.10],
            [-0.15, -0.12, 0.85, 1.00, 0.18, -0.08],
            [0.05, 0.04, 0.20, 0.18, 1.00, 0.35],
            [0.30, 0.25, -0.10, -0.08, 0.35, 1.00],
        ],
        dtype=np.float64,
    )
    ann_vols = np.array([0.16, 0.22, 0.14, 0.06, 0.14, 0.18], dtype=np.float64)
    ann_mus = np.array([0.10, 0.13, 0.03, 0.025, 0.06, 0.05], dtype=np.float64)

    daily_vols = ann_vols / math.sqrt(252.0)
    daily_mus = ann_mus / 252.0
    chol = np.linalg.cholesky(corr)

    # Split each day's return into overnight (35% variance) and intraday (65% variance)
    z_ovn = rng.standard_normal((n_days, n_assets)) @ chol.T
    z_intra = rng.standard_normal((n_days, n_assets)) @ chol.T

    r_ovn = (daily_mus * 0.35) + z_ovn * (daily_vols * math.sqrt(0.35))
    r_intra = (daily_mus * 0.65) + z_intra * (daily_vols * math.sqrt(0.65))

    # Inject historical stress regimes
    rf_series = np.empty(n_days, dtype=np.float64)
    for t, d in enumerate(dates):
        if "2020-02-19" <= d <= "2020-03-23":
            # COVID crash: SPY/QQQ/DBC plunge, TLT/IEF cushion, GLD mild dip
            r_ovn[t] += np.array([-0.008, -0.009, 0.002, 0.001, -0.002, -0.007])
            r_intra[t] += np.array([-0.010, -0.011, 0.003, 0.001, -0.001, -0.008])
        elif "2022-01-03" <= d <= "2022-10-14":
            # 2022 rate hike stock-bond double drawdown
            r_ovn[t] += np.array([-0.0008, -0.0011, -0.0009, -0.0004, -0.0001, 0.0004])
            r_intra[t] += np.array([-0.0008, -0.0011, -0.0009, -0.0004, -0.0001, 0.0003])
        elif "2023-03-08" <= d <= "2023-03-24":
            # 2023 regional bank tremor
            r_ovn[t] += np.array([-0.003, -0.002, 0.004, 0.002, 0.003, -0.003])
            r_intra[t] += np.array([-0.003, -0.002, 0.003, 0.002, 0.003, -0.003])

        # Time-varying US 3M Treasury rate trajectory: 1.5% -> 0.2% (2020-2021) -> ramps to 5.2% (2022-2023)
        if d < "2020-03-15":
            rf_series[t] = 0.015
        elif d < "2022-03-01":
            rf_series[t] = 0.002
        elif d < "2022-09-01":
            rf_series[t] = 0.025
        elif d < "2023-01-01":
            rf_series[t] = 0.042
        else:
            rf_series[t] = 0.052

    close_mat = np.empty((n_days, n_assets), dtype=np.float64)
    open_mat = np.empty((n_days, n_assets), dtype=np.float64)
    close_mat[0] = np.array([300.0, 190.0, 140.0, 112.0, 140.0, 15.0])
    open_mat[0] = close_mat[0] * (1.0 - 0.001)

    for t in range(1, n_days):
        open_mat[t] = close_mat[t - 1] * np.maximum(0.5, 1.0 + r_ovn[t])
        close_mat[t] = open_mat[t] * np.maximum(0.5, 1.0 + r_intra[t])

    close_data: dict[str, Any] = {"date": dates}
    open_data: dict[str, Any] = {"date": dates}
    for j, a in enumerate(assets):
        close_data[a] = close_mat[:, j]
        open_data[a] = open_mat[:, j]

    close_df = pl.DataFrame(close_data)
    open_df = pl.DataFrame(open_data)
    macro_df = pl.DataFrame({"date": dates, "us_rf_3m": rf_series})

    long_rows_date: list[str] = []
    long_rows_sym: list[str] = []
    long_rows_open: list[float] = []
    long_rows_close: list[float] = []
    for t, d in enumerate(dates):
        for j, a in enumerate(assets):
            long_rows_date.append(d)
            long_rows_sym.append(a)
            long_rows_open.append(float(open_mat[t, j]))
            long_rows_close.append(float(close_mat[t, j]))
    long_df = pl.DataFrame(
        {
            "date": long_rows_date,
            "symbol": long_rows_sym,
            "adj_open": long_rows_open,
            "adj_close": long_rows_close,
        }
    )

    return close_df, open_df, long_df, macro_df


def _max_recursive_diff(a: Any, b: Any) -> float:
    if isinstance(a, bool) or isinstance(b, bool):
        assert a == b
        return 0.0
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return abs(float(a) - float(b))
    if a is None and b is None:
        return 0.0
    if isinstance(a, str) and isinstance(b, str):
        assert a == b
        return 0.0
    if isinstance(a, list) and isinstance(b, list):
        assert len(a) == len(b)
        return max((_max_recursive_diff(x, y) for x, y in zip(a, b)), default=0.0)
    if isinstance(a, dict) and isinstance(b, dict):
        assert set(a.keys()) == set(b.keys())
        return max((_max_recursive_diff(a[k], b[k]) for k in a), default=0.0)
    assert a == b
    return 0.0


def test_all_8_methods_converge_constraints_every_rebalance_and_tail_metrics() -> None:
    """V2-AC-6 / G-04: All 8 optimizers converge, satisfy box+group+sum=1 on EVERY rebalance date, CVaR>=VaR>=0."""
    close_df, open_df, _, macro_df = _build_synthetic_6etf_dataset()
    cfg = PortfolioConfig(
        methods=ALL_8_METHODS,
        lookbackWindow=60,
        rebalance="monthly",
        minWeight=0.0,
        maxWeight=0.40,
        groupConstraints=STANDARD_GROUPS,
        views=[
            BlView(
                type="relative",
                longAssets=["GLD"],
                shortAssets=["TLT"],
                expectedReturn=0.05,
                confidence=0.80,
            )
        ],
        turnoverPenalty=0.01,
        riskFreeMode="time_varying_us_3m",
        executionTiming="next_open",
        bootstrapSamples=1000,
    )

    result = run_portfolio_v2(close_df, cfg, macro_df=macro_df, open_df=open_df)

    assert result["effectiveExecutionTiming"] == "next_open"
    assert len(result["comparisonTable"]) == 8
    assert set(result["methods"].keys()) == set(ALL_8_METHODS)

    tol = 1e-6
    for method in ALL_8_METHODS:
        m_res = result["methods"][method]
        metrics = m_res["metrics"]
        wh = m_res["weightHistory"]

        assert len(wh) >= 35, f"{method} should have monthly rebalances across ~3.5 years"
        assert metrics["cvar95"] is not None and metrics["var95"] is not None
        assert metrics["cvar95"] >= metrics["var95"] >= 0.0
        assert metrics["cvar99"] is not None and metrics["var99"] is not None
        assert metrics["cvar99"] >= metrics["var99"] >= 0.0

        # Check EVERY single rebalance date (NOT just the last date!)
        for entry in wh:
            w_dict = entry["weights"]
            w_vals = list(w_dict.values())
            assert abs(sum(w_vals) - 1.0) < tol, f"{method} @ {entry['date']} sum(w) != 1"
            for asset, val in w_dict.items():
                assert -tol <= val <= 0.40 + tol, f"{method} @ {entry['date']} {asset}={val} violates box"

            eq_sum = w_dict["SPY"] + w_dict["QQQ"]
            bd_sum = w_dict["TLT"] + w_dict["IEF"]
            gld_sum = w_dict["GLD"]
            assert 0.30 - tol <= eq_sum <= 0.60 + tol, f"{method} @ {entry['date']} Equity={eq_sum}"
            assert 0.25 - tol <= bd_sum <= 0.55 + tol, f"{method} @ {entry['date']} Bond={bd_sum}"
            assert 0.05 - tol <= gld_sum <= 0.20 + tol, f"{method} @ {entry['date']} Gold={gld_sum}"

        # Also check latestAllocations snapshot
        latest_w = result["latestAllocations"][method]["weights"]
        assert abs(sum(latest_w.values()) - 1.0) < tol
        assert 0.30 - tol <= latest_w["SPY"] + latest_w["QQQ"] <= 0.60 + tol
        assert 0.25 - tol <= latest_w["TLT"] + latest_w["IEF"] <= 0.55 + tol
        assert 0.05 - tol <= latest_w["GLD"] <= 0.20 + tol

        # Exact unrounded fee & turnover reconciliation
        fee_sum = sum(entry["fee"] for entry in wh)
        turn_sum = sum(entry["turnover"] for entry in wh)
        one_way_rate = (cfg.commissionBps + cfg.slippageBps) / 10000.0
        assert abs(fee_sum - metrics["totalCostDrag"]) < 1e-10
        assert abs(turn_sum - metrics["totalTurnover"]) < 1e-10
        assert abs(metrics["totalCostDrag"] - metrics["totalTurnover"] * one_way_rate) < 1e-10


def test_determinism_three_consecutive_runs_under_1e_10() -> None:
    """G-07 / V2-AC-6: 3 consecutive runs across all 8 optimizers + bootstrap differ by < 1e-10."""
    close_df, open_df, _, macro_df = _build_synthetic_6etf_dataset(start="2020-01-02", end="2022-12-30")
    cfg = PortfolioConfig(
        methods=ALL_8_METHODS,
        lookbackWindow=60,
        rebalance="monthly",
        minWeight=0.0,
        maxWeight=0.40,
        groupConstraints=STANDARD_GROUPS,
        views=[
            BlView(
                type="relative",
                longAssets=["GLD"],
                shortAssets=["TLT"],
                expectedReturn=0.05,
                confidence=0.80,
            )
        ],
        turnoverPenalty=0.01,
        riskFreeMode="time_varying_us_3m",
        volTargetOverlay=VolTargetOverlay(enabled=True, targetVol=0.09, ewmaLambda=0.94, minLeverage=0.2, maxLeverage=1.0),
        executionTiming="next_open",
        bootstrapSamples=1000,
    )

    run1 = run_portfolio_v2(close_df, cfg, macro_df=macro_df, open_df=open_df)
    run2 = run_portfolio_v2(close_df, cfg, macro_df=macro_df, open_df=open_df)
    run3 = run_portfolio_v2(close_df, cfg, macro_df=macro_df, open_df=open_df)

    diff_12 = _max_recursive_diff(run1, run2)
    diff_13 = _max_recursive_diff(run1, run3)
    assert diff_12 < 1e-10, f"Run 1 vs Run 2 drifted by {diff_12}"
    assert diff_13 < 1e-10, f"Run 1 vs Run 3 drifted by {diff_13}"


def test_adversarial_1_infeasible_constraints_circuit_breaker() -> None:
    """Adversarial 1: Conflicting box/group constraints MUST raise QUANT_INFEASIBLE_CONSTRAINTS (zero silent fallback)."""
    close_df, open_df, _, _ = _build_synthetic_6etf_dataset(start="2021-01-04", end="2022-06-30")

    # Case A: Sum of group minWeight > 1.0 (caught at schema or engine level with QUANT_INFEASIBLE_CONSTRAINTS)
    with pytest.raises(QuantEngineError) as exc_a:
        cfg_a = PortfolioConfig(
            methods=["hrp", "min_variance"],
            groupConstraints=[
                GroupConstraint(name="Equity", assets=["SPY", "QQQ"], minWeight=0.55, maxWeight=0.70),
                GroupConstraint(name="Bond", assets=["TLT", "IEF"], minWeight=0.40, maxWeight=0.60),
                GroupConstraint(name="Gold", assets=["GLD"], minWeight=0.15, maxWeight=0.25),
            ],
        )
        run_portfolio_v2(close_df, cfg_a, open_df=open_df)
    assert exc_a.value.code == QUANT_INFEASIBLE_CONSTRAINTS

    # Case B: Covering groups maxWeight sum < 1.0 (passes sum(min)<=1 but feasible set is empty)
    cfg_b = PortfolioConfig(
        methods=ALL_8_METHODS,
        groupConstraints=[
            GroupConstraint(name="Equity", assets=["SPY", "QQQ"], minWeight=0.10, maxWeight=0.30),
            GroupConstraint(name="Bond", assets=["TLT", "IEF"], minWeight=0.10, maxWeight=0.30),
            GroupConstraint(name="Gold", assets=["GLD"], minWeight=0.05, maxWeight=0.15),
            GroupConstraint(name="Commodity", assets=["DBC"], minWeight=0.05, maxWeight=0.15),
        ],
    )
    with pytest.raises(QuantEngineError) as exc_b:
        run_portfolio_v2(close_df, cfg_b, open_df=open_df)
    assert exc_b.value.code == QUANT_INFEASIBLE_CONSTRAINTS

    # Case C: Single-asset box maxWeight conflicts with group minWeight (1 asset * 0.15 < 0.25)
    cfg_c = PortfolioConfig(
        methods=["hrp", "black_litterman", "min_cvar", "mvo_turnover"],
        minWeight=0.0,
        maxWeight=0.15,
        groupConstraints=[
            GroupConstraint(name="Gold", assets=["GLD"], minWeight=0.25, maxWeight=0.30),
        ],
    )
    with pytest.raises(QuantEngineError) as exc_c:
        run_portfolio_v2(close_df, cfg_c, open_df=open_df)
    assert exc_c.value.code == QUANT_INFEASIBLE_CONSTRAINTS

    # Case D: Overlapping group constraints with disjoint intervals
    cfg_d = PortfolioConfig(
        methods=["min_variance", "risk_parity"],
        groupConstraints=[
            GroupConstraint(name="EqHigh", assets=["SPY", "QQQ"], minWeight=0.50, maxWeight=0.70),
            GroupConstraint(name="EqLow", assets=["SPY", "QQQ"], minWeight=0.10, maxWeight=0.35),
        ],
    )
    with pytest.raises(QuantEngineError) as exc_d:
        run_portfolio_v2(close_df, cfg_d, open_df=open_df)
    assert exc_d.value.code == QUANT_INFEASIBLE_CONSTRAINTS


def test_adversarial_2_black_litterman_direction_monotonicity() -> None:
    """Adversarial 2: Bullish Gold vs Bond (+5%, conf=0.8) view strictly increases Gold posterior weight."""
    close_df, open_df, _, _ = _build_synthetic_6etf_dataset(start="2020-06-01", end="2022-06-30")

    base_kwargs: dict[str, Any] = dict(
        methods=["black_litterman"],
        lookbackWindow=60,
        rebalance="monthly",
        minWeight=0.0,
        maxWeight=0.40,
        groupConstraints=[
            GroupConstraint(name="Equity", assets=["SPY", "QQQ"], minWeight=0.25, maxWeight=0.55),
            GroupConstraint(name="Bond", assets=["TLT", "IEF"], minWeight=0.20, maxWeight=0.55),
            GroupConstraint(name="Gold", assets=["GLD"], minWeight=0.05, maxWeight=0.35),
        ],
        executionTiming="next_open",
        bootstrapSamples=0,
    )

    res_none = run_portfolio_v2(close_df, PortfolioConfig(**base_kwargs, views=None), open_df=open_df)
    res_view_30 = run_portfolio_v2(
        close_df,
        PortfolioConfig(
            **base_kwargs,
            views=[
                BlView(
                    type="relative",
                    longAssets=["GLD"],
                    shortAssets=["TLT", "IEF"],
                    expectedReturn=0.05,
                    confidence=0.30,
                )
            ],
        ),
        open_df=open_df,
    )
    res_view_80 = run_portfolio_v2(
        close_df,
        PortfolioConfig(
            **base_kwargs,
            views=[
                BlView(
                    type="relative",
                    longAssets=["GLD"],
                    shortAssets=["TLT", "IEF"],
                    expectedReturn=0.05,
                    confidence=0.80,
                )
            ],
        ),
        open_df=open_df,
    )
    res_view_95 = run_portfolio_v2(
        close_df,
        PortfolioConfig(
            **base_kwargs,
            views=[
                BlView(
                    type="relative",
                    longAssets=["GLD"],
                    shortAssets=["TLT", "IEF"],
                    expectedReturn=0.05,
                    confidence=0.95,
                )
            ],
        ),
        open_df=open_df,
    )
    res_abs_view = run_portfolio_v2(
        close_df,
        PortfolioConfig(
            **base_kwargs,
            views=[
                BlView(
                    type="absolute",
                    longAssets=["GLD"],
                    expectedReturn=0.14,
                    confidence=0.80,
                )
            ],
        ),
        open_df=open_df,
    )

    gld_latest_none = res_none["latestAllocations"]["black_litterman"]["weights"]["GLD"]
    gld_latest_30 = res_view_30["latestAllocations"]["black_litterman"]["weights"]["GLD"]
    gld_latest_80 = res_view_80["latestAllocations"]["black_litterman"]["weights"]["GLD"]
    gld_latest_95 = res_view_95["latestAllocations"]["black_litterman"]["weights"]["GLD"]
    gld_latest_abs = res_abs_view["latestAllocations"]["black_litterman"]["weights"]["GLD"]

    assert gld_latest_30 > gld_latest_none + 1e-4, (
        f"Expected BL conf=0.30 Gold weight ({gld_latest_30}) > equilibrium ({gld_latest_none})"
    )
    assert gld_latest_80 > gld_latest_30 + 1e-4, (
        f"Expected BL conf=0.80 Gold weight ({gld_latest_80}) > conf=0.30 ({gld_latest_30})"
    )
    assert gld_latest_80 > gld_latest_none + 1e-4, (
        f"Expected BL Gold weight ({gld_latest_80}) > equilibrium ({gld_latest_none})"
    )
    assert gld_latest_95 >= gld_latest_80 - 1e-7, (
        f"Higher confidence (0.95) Gold weight ({gld_latest_95}) should be >= conf 0.80 ({gld_latest_80}) up to cap"
    )
    assert gld_latest_abs > gld_latest_none + 1e-4

    # Verify strict increase across EVERY rebalance date as well
    wh_none = res_none["methods"]["black_litterman"]["weightHistory"]
    wh_80 = res_view_80["methods"]["black_litterman"]["weightHistory"]
    avg_gld_none = float(np.mean([e["weights"]["GLD"] for e in wh_none]))
    avg_gld_80 = float(np.mean([e["weights"]["GLD"] for e in wh_80]))
    assert avg_gld_80 > avg_gld_none + 1e-3
    for e_none, e_80 in zip(wh_none, wh_80):
        assert e_80["weights"]["GLD"] > e_none["weights"]["GLD"] - 1e-9
        assert 0.05 - 1e-6 <= e_80["weights"]["GLD"] <= 0.35 + 1e-6


def test_adversarial_3_mvo_turnover_penalty_monotonicity() -> None:
    """Adversarial 3: Increasing turnoverPenalty gamma strictly reduces mvo_turnover annualizedTurnover."""
    close_df, open_df, _, _ = _build_synthetic_6etf_dataset(start="2020-01-02", end="2023-03-31")
    gammas = [0.0, 0.01, 0.05, 0.25]
    turnovers: list[float] = []

    for gamma in gammas:
        cfg = PortfolioConfig(
            methods=["mvo_turnover"],
            lookbackWindow=40,
            rebalance="monthly",
            minWeight=0.0,
            maxWeight=0.50,
            groupConstraints=STANDARD_GROUPS,
            turnoverPenalty=gamma,
            executionTiming="next_open",
            bootstrapSamples=0,
        )
        res = run_portfolio_v2(close_df, cfg, open_df=open_df)
        turnovers.append(res["methods"]["mvo_turnover"]["metrics"]["annualizedTurnover"])

    for i in range(1, len(gammas)):
        assert turnovers[i] < turnovers[i - 1], (
            f"Expected strictly decreasing turnover as gamma rises {gammas}: got {turnovers}"
        )


def test_adversarial_4a_time_varying_us_3m_high_rate_lowers_sharpe_and_pit_safe() -> None:
    """Adversarial 4a: At 5.2% US 3M rate, time_varying_us_3m Sharpe is strictly below fixed rf=0.02; PIT-safe."""
    # Focus on high-rate window (5.2% throughout)
    close_df, open_df, _, _ = _build_synthetic_6etf_dataset(start="2022-09-01", end="2023-06-30", seed=77)
    dates = close_df["date"].to_list()

    # Sparse macro_df (every 5th day) to also test causal forward-fill PIT left alignment
    sparse_dates = [dates[i] for i in range(0, len(dates), 5)]
    macro_high = pl.DataFrame({"date": sparse_dates, "us_rf_3m": [0.052] * len(sparse_dates)})

    cfg_fixed = PortfolioConfig(
        methods=["equal_weight", "min_variance", "hrp", "risk_parity"],
        lookbackWindow=40,
        rebalance="monthly",
        riskFreeRate=0.02,
        riskFreeMode="fixed",
        executionTiming="next_open",
        bootstrapSamples=0,
    )
    cfg_tv = PortfolioConfig(
        methods=["equal_weight", "min_variance", "hrp", "risk_parity"],
        lookbackWindow=40,
        rebalance="monthly",
        riskFreeRate=0.02,
        riskFreeMode="time_varying_us_3m",
        executionTiming="next_open",
        bootstrapSamples=0,
    )

    res_fixed = run_portfolio_v2(close_df, cfg_fixed, open_df=open_df)
    res_tv = run_portfolio_v2(close_df, cfg_tv, macro_df=macro_high, open_df=open_df)

    for m in ["equal_weight", "min_variance", "hrp", "risk_parity"]:
        sr_fixed = res_fixed["methods"][m]["metrics"]["sharpe"]
        sr_tv = res_tv["methods"][m]["metrics"]["sharpe"]
        assert sr_fixed is not None and sr_tv is not None
        assert sr_tv < sr_fixed - 0.05, f"{m}: expected high-rf Sharpe ({sr_tv}) < fixed 2% Sharpe ({sr_fixed})"

    # Verify percentage-point macro input (5.2 instead of 0.052) auto-converts cleanly with warning
    macro_pct = pl.DataFrame({"date": sparse_dates, "DGS3MO": [5.2] * len(sparse_dates)})
    res_tv_pct = run_portfolio_v2(close_df, cfg_tv, macro_df=macro_pct, open_df=open_df)
    assert any("百分点数" in w for w in res_tv_pct["warnings"])
    assert abs(res_tv_pct["methods"]["hrp"]["metrics"]["sharpe"] - res_tv["methods"]["hrp"]["metrics"]["sharpe"]) < 1e-10

    # Verify strict PIT alignment: mutating macro rate AFTER date T0 must NOT affect rfPeriodic <= T0
    cutoff_idx = len(sparse_dates) // 2
    cutoff_date = sparse_dates[cutoff_idx]
    mutated_rates = [0.052 if i <= cutoff_idx else 0.001 for i in range(len(sparse_dates))]
    macro_mut = pl.DataFrame({"date": sparse_dates, "us_rf_3m": mutated_rates})
    res_tv_mut = run_portfolio_v2(close_df, cfg_tv, macro_df=macro_mut, open_df=open_df)

    oos_dates = res_tv["methods"]["equal_weight"]["oosDates"]
    rf_orig = res_tv["methods"]["equal_weight"]["rfPeriodic"]
    rf_mut = res_tv_mut["methods"]["equal_weight"]["rfPeriodic"]
    for d, r1, r2 in zip(oos_dates, rf_orig, rf_mut):
        if d <= cutoff_date:
            assert abs(r1 - r2) < 1e-14, f"PIT macro leak detected on {d}: {r1} vs {r2}"


def test_adversarial_4b_next_open_never_captures_unheld_overnight_gap() -> None:
    """Adversarial 4b: next_open strictly separates overnight(old w) & intraday(new w) and reconciles to 1e-12."""
    # Construct 55 business days spanning Jan-Mar 2023 (lookback=15 => OOS starts on index 15)
    dates = _business_days("2023-01-02", "2023-03-31")
    n_days = len(dates)
    assets = ["EQ", "BD", "GLD"]
    n_assets = len(assets)

    # Identify initial OOS index (price index 16 => return index 15) and first monthly rebalance after that
    # Note: price[0] is anchor; returns[t] corresponds to dates[t+1].
    ret_dates = dates[1:]
    init_ret_idx = 15  # price index = 16 (Jan 2023)
    month_starts = [
        i for i in range(init_ret_idx + 1, len(ret_dates)) if ret_dates[i - 1][:7] != ret_dates[i][:7]
    ]
    # Pick 2nd month boundary (Mar 2023) so full 15-day lookback window lies cleanly in Phase 2
    rebal_ret_idx = month_starts[1]

    rng = np.random.Generator(np.random.PCG64(123))
    r_ovn = np.zeros((n_days, n_assets), dtype=np.float64)
    r_intra = np.zeros((n_days, n_assets), dtype=np.float64)

    # Phase 1 (before init_ret_idx): BD is ultra-low-vol, EQ & GLD are high-vol => min_variance loads into BD
    for p_idx in range(1, init_ret_idx + 1):
        r_intra[p_idx, 0] = rng.normal(0.0, 0.025)  # EQ high vol
        r_intra[p_idx, 1] = rng.normal(0.0, 0.0005)  # BD ultra low vol
        r_intra[p_idx, 2] = rng.normal(0.0, 0.025)  # GLD high vol

    # Initial OOS build day (price index = init_ret_idx + 1):
    # Inject MASSIVE +25% overnight gap across ALL assets, 0% intraday!
    p_init = init_ret_idx + 1
    r_ovn[p_init] = np.array([0.25, 0.25, 0.25])
    r_intra[p_init] = np.array([0.0, 0.0, 0.0])

    # Keep BD ultra-low-vol through first month boundary (Feb 2023) so portfolio stays in BD
    p_feb = month_starts[0] + 1
    for p_idx in range(p_init + 1, p_feb + 1):
        r_intra[p_idx, 0] = rng.normal(0.0, 0.025)
        r_intra[p_idx, 1] = rng.normal(0.0, 0.0005)
        r_intra[p_idx, 2] = rng.normal(0.0, 0.025)

    # Phase 2 (Feb -> Mar): flip vols completely so GLD is ultra-low-vol and BD is noisy
    for p_idx in range(p_feb + 1, rebal_ret_idx + 1):
        r_intra[p_idx, 0] = rng.normal(0.0, 0.030)  # EQ high vol
        r_intra[p_idx, 1] = rng.normal(0.0, 0.035)  # BD suddenly high vol
        r_intra[p_idx, 2] = rng.normal(0.0, 0.0004)  # GLD ultra low vol

    # Monthly rebalance day (Mar 2023, price index = rebal_ret_idx + 1):
    # Signal at close of t-1 shifts heavily from BD into GLD.
    # Inject MASSIVE +30% overnight gap on GLD (and 0% on EQ/BD), +1% intraday on EQ/BD, +2% intraday on GLD!
    p_rebal = rebal_ret_idx + 1
    r_ovn[p_rebal] = np.array([0.00, 0.00, 0.30])
    r_intra[p_rebal] = np.array([0.01, 0.01, 0.02])

    # Remaining days mild drift
    for p_idx in range(p_rebal + 1, n_days):
        r_intra[p_idx] = rng.normal(0.0005, 0.005, size=n_assets)

    close_mat = np.empty((n_days, n_assets), dtype=np.float64)
    open_mat = np.empty((n_days, n_assets), dtype=np.float64)
    close_mat[0] = np.array([100.0, 100.0, 100.0])
    open_mat[0] = close_mat[0]
    for p_idx in range(1, n_days):
        open_mat[p_idx] = close_mat[p_idx - 1] * (1.0 + r_ovn[p_idx])
        close_mat[p_idx] = open_mat[p_idx] * (1.0 + r_intra[p_idx])

    close_df = pl.DataFrame({"date": dates, "EQ": close_mat[:, 0], "BD": close_mat[:, 1], "GLD": close_mat[:, 2]})
    open_df = pl.DataFrame({"date": dates, "EQ": open_mat[:, 0], "BD": open_mat[:, 1], "GLD": open_mat[:, 2]})

    cfg = PortfolioConfig(
        methods=["min_variance"],
        lookbackWindow=15,
        rebalance="monthly",
        minWeight=0.0,
        maxWeight=0.90,
        shrinkage="none",
        commissionBps=10.0,
        slippageBps=5.0,
        executionTiming="next_open",
        bootstrapSamples=0,
    )
    cost_rate = 15.0 / 10000.0

    res_open = run_portfolio_v2(close_df, cfg, open_df=open_df)
    res_approx = run_portfolio_v2(close_df, cfg, open_df=None)

    assert res_open["effectiveExecutionTiming"] == "next_open"
    assert res_approx["effectiveExecutionTiming"] == "close_to_close_approx"
    assert any("close_to_close_approx" in w for w in res_approx["warnings"])

    mv_open = res_open["methods"]["min_variance"]
    mv_approx = res_approx["methods"]["min_variance"]

    # Check 1: Initial build day (oos index 0) MUST NOT capture the +25% unheld overnight gap!
    # Overnight = 0, intraday = 0, 100% build turnover => net return == -cost_rate exactly.
    assert abs(mv_open["netReturns"][0] - (-cost_rate)) < 1e-12, (
        f"Initial build day leaked overnight gap! got {mv_open['netReturns'][0]}, expected {-cost_rate}"
    )
    assert mv_approx["netReturns"][0] > 0.20, "Degraded close_to_close_approx would erroneously include +25% gap"

    # Check 2: Monthly rebalance day (Mar 2023, wh[2]) exact accounting reconciliation
    rebal_oos_idx = rebal_ret_idx - init_ret_idx
    wh = mv_open["weightHistory"]
    assert wh[0]["date"] == ret_dates[init_ret_idx]
    assert wh[1]["date"] == ret_dates[month_starts[0]]
    assert wh[2]["date"] == ret_dates[rebal_ret_idx]

    w_feb = np.array(wh[1]["weightsList"], dtype=np.float64)
    w_new = np.array(wh[2]["weightsList"], dtype=np.float64)
    # Confirm strategy actually rotated heavily from BD into GLD
    assert w_feb[1] > 0.70, f"Expected Feb min_var mostly in BD, got {w_feb}"
    assert w_new[2] > w_feb[2] + 0.50, f"Expected rotation into GLD on Mar rebalance, got {w_feb} -> {w_new}"

    # Compute exact drifted old weights right before rebal_ret_idx close using realized intraday + daily returns
    p_feb_rebal = month_starts[0] + 1
    w_prev = (w_feb * (1.0 + r_intra[p_feb_rebal])) / (1.0 + float(np.dot(w_feb, r_intra[p_feb_rebal])))
    for r_idx in range(month_starts[0] + 1, rebal_ret_idx):
        p_i = r_idx + 1
        r_day = close_mat[p_i] / close_mat[p_i - 1] - 1.0
        w_prev = (w_prev * (1.0 + r_day)) / (1.0 + float(np.dot(w_prev, r_day)))

    # Hand-calculate exact next_open return on rebalance day:
    ovn_vec = r_ovn[p_rebal]
    intra_vec = r_intra[p_rebal]
    port_ovn = float(np.dot(w_prev, ovn_vec))
    w_open_pre = (w_prev * (1.0 + ovn_vec)) / (1.0 + port_ovn)
    expected_turnover = float(np.sum(np.abs(w_new - w_open_pre)))
    expected_fee = expected_turnover * cost_rate
    port_intra = float(np.dot(w_new, intra_vec))
    expected_net = (1.0 + port_ovn) * (1.0 - expected_fee) * (1.0 + port_intra) - 1.0

    actual_net = mv_open["netReturns"][rebal_oos_idx]
    assert abs(actual_net - expected_net) < 1e-12, (
        f"next_open rebalance return mismatch: actual={actual_net}, expected={expected_net}"
    )
    assert abs(wh[2]["turnover"] - expected_turnover) < 1e-12
    assert abs(wh[2]["fee"] - expected_fee) < 1e-12
    # Must be drastically below close_to_close_approx which wrongly eats +30% GLD overnight gap on w_new
    assert actual_net < mv_approx["netReturns"][rebal_oos_idx] - 0.15


def test_crisis_scenarios_and_deterministic_block_bootstrap() -> None:
    """V2-AC-6: Built-in & custom crisis scenario maxDrawdown + deterministic p05 <= p50 <= p95 bootstrap."""
    close_df, open_df, _, macro_df = _build_synthetic_6etf_dataset(start="2019-10-01", end="2023-06-30")
    cfg = PortfolioConfig(
        methods=ALL_8_METHODS,
        lookbackWindow=60,
        rebalance="monthly",
        groupConstraints=STANDARD_GROUPS,
        riskFreeMode="time_varying_us_3m",
        executionTiming="next_open",
        customStressScenarios=[
            CustomStressScenario(name="custom_2022_h1", startDate="2022-01-03", endDate="2022-06-30"),
        ],
        bootstrapSamples=1000,
    )

    res1 = run_portfolio_v2(close_df, cfg, macro_df=macro_df, open_df=open_df)
    res2 = run_portfolio_v2(close_df, cfg, macro_df=macro_df, open_df=open_df)
    res3 = run_portfolio_v2(close_df, cfg, macro_df=macro_df, open_df=open_df)

    sc = res1["stressScenarios"]
    for name in ("2020_covid_crash", "2022_rate_hike_drawdown", "2023_regional_bank", "custom_2022_h1"):
        assert name in sc, f"Missing crisis scenario {name}"
        assert sc[name]["tradingDays"] > 0
        for m in ALL_8_METHODS:
            m_sc = sc[name]["methods"][m]
            assert m_sc["maxDrawdown"] is not None and m_sc["maxDrawdown"] >= 0.0

    # Cross-check 2020_covid_crash & 2022_rate_hike_drawdown maxDrawdown independently
    for sc_name, sd, ed in (
        ("2020_covid_crash", "2020-02-19", "2020-03-23"),
        ("2022_rate_hike_drawdown", "2022-01-03", "2022-10-14"),
    ):
        eq_oos_dates = res1["methods"]["equal_weight"]["oosDates"]
        eq_rets = res1["methods"]["equal_weight"]["netReturns"]
        sub_rets = [r for d, r in zip(eq_oos_dates, eq_rets) if sd <= d <= ed]
        expected_dd = compute_performance_metrics(sub_rets)["maxDrawdown"]
        actual_dd = sc[sc_name]["methods"]["equal_weight"]["maxDrawdown"]
        assert abs(actual_dd - expected_dd) < 1e-6
        assert actual_dd > 0.05, f"Expected meaningful drawdown in {sc_name}, got {actual_dd}"

    # Verify Block Bootstrap ordering p05 <= p50 <= p95 and exact 3-run reproducibility
    for m in ALL_8_METHODS:
        b1 = res1["bootstrap"][m]
        b2 = res2["bootstrap"][m]
        b3 = res3["bootstrap"][m]
        assert b1 == b2 == b3
        assert b1["seed"] == 20261215
        assert b1["block_size"] == 20
        assert b1["n_samples"] == 1000
        assert b1["cagr"]["p05"] <= b1["cagr"]["p50"] <= b1["cagr"]["p95"]
        assert b1["maxDrawdown"]["p05"] <= b1["maxDrawdown"]["p50"] <= b1["maxDrawdown"]["p95"]


def test_vol_target_overlay_causal_no_lookahead_and_cash_accrual() -> None:
    """Vol-Target EWMA overlay scales risk causally (<= t-1), accrues rf_t on cash, and passes PIT invariance."""
    close_df, open_df, _, macro_df = _build_synthetic_6etf_dataset(start="2020-01-02", end="2023-03-31", seed=99)

    cfg_base = PortfolioConfig(
        methods=["equal_weight", "hrp"],
        lookbackWindow=40,
        rebalance="monthly",
        riskFreeMode="time_varying_us_3m",
        volTargetOverlay=VolTargetOverlay(enabled=False),
        executionTiming="next_open",
        bootstrapSamples=0,
    )
    cfg_vt = PortfolioConfig(
        methods=["equal_weight", "hrp"],
        lookbackWindow=40,
        rebalance="monthly",
        riskFreeMode="time_varying_us_3m",
        volTargetOverlay=VolTargetOverlay(
            enabled=True,
            targetVol=0.06,
            ewmaLambda=0.94,
            minLeverage=0.10,
            maxLeverage=1.00,
        ),
        executionTiming="next_open",
        bootstrapSamples=0,
    )

    res_base = run_portfolio_v2(close_df, cfg_base, macro_df=macro_df, open_df=open_df)
    res_vt = run_portfolio_v2(close_df, cfg_vt, macro_df=macro_df, open_df=open_df)

    # Low targetVol=6% should reduce realized volatility and keep average leverage < 1.0
    assert res_vt["methods"]["equal_weight"]["metrics"]["avgLeverage"] < 0.90
    assert res_vt["methods"]["equal_weight"]["metrics"]["annVol"] < res_base["methods"]["equal_weight"]["metrics"]["annVol"]
    assert all(0.10 - 1e-9 <= lev <= 1.00 + 1e-9 for lev in res_vt["methods"]["equal_weight"]["leverageSeries"])

    # PIT invariance test: drastically mutate prices & macro AFTER cutoff date T0
    oos_dates = res_vt["methods"]["hrp"]["oosDates"]
    cutoff_idx = len(oos_dates) // 2
    cutoff_date = oos_dates[cutoff_idx]

    close_mut = close_df.with_columns(
        [
            pl.when(pl.col("date") > cutoff_date).then(pl.col(c) * 3.5).otherwise(pl.col(c)).alias(c)
            for c in ["SPY", "QQQ", "TLT", "IEF", "GLD", "DBC"]
        ]
    )
    open_mut = open_df.with_columns(
        [
            pl.when(pl.col("date") > cutoff_date).then(pl.col(c) * 3.5).otherwise(pl.col(c)).alias(c)
            for c in ["SPY", "QQQ", "TLT", "IEF", "GLD", "DBC"]
        ]
    )
    macro_mut = macro_df.with_columns(
        pl.when(pl.col("date") > cutoff_date).then(pl.lit(0.15)).otherwise(pl.col("us_rf_3m")).alias("us_rf_3m")
    )

    res_vt_mut = run_portfolio_v2(close_mut, cfg_vt, macro_df=macro_mut, open_df=open_mut)

    # Every day <= cutoff_date must have IDENTICAL netReturns and leverageSeries (< 1e-12),
    # and every rebalance weight <= cutoff_date must be IDENTICAL (< 1e-12).
    for i, d in enumerate(oos_dates):
        if d <= cutoff_date:
            assert abs(res_vt["methods"]["hrp"]["leverageSeries"][i] - res_vt_mut["methods"]["hrp"]["leverageSeries"][i]) < 1e-12
            assert abs(res_vt["methods"]["hrp"]["netReturns"][i] - res_vt_mut["methods"]["hrp"]["netReturns"][i]) < 1e-12

    wh_orig = [e for e in res_vt["methods"]["hrp"]["weightHistory"] if e["date"] <= cutoff_date]
    wh_mut = [e for e in res_vt_mut["methods"]["hrp"]["weightHistory"] if e["date"] <= cutoff_date]
    assert len(wh_orig) == len(wh_mut)
    assert _max_recursive_diff(wh_orig, wh_mut) < 1e-12


def test_long_table_parity_basis_guard_and_gap_circuit_breaker() -> None:
    """Long-table auto-pivot matches wide+open_df to < 1e-12; basis mismatch degrades safely; gaps raise QUANT_PORTFOLIO_GAP."""
    close_df, open_df, long_df, macro_df = _build_synthetic_6etf_dataset(start="2021-01-04", end="2022-06-30")
    cfg = PortfolioConfig(
        assetColumns=["SPY", "QQQ", "TLT", "IEF", "GLD", "DBC"],
        methods=["equal_weight", "min_variance", "hrp", "min_cvar"],
        lookbackWindow=40,
        rebalance="monthly",
        groupConstraints=STANDARD_GROUPS,
        riskFreeMode="time_varying_us_3m",
        executionTiming="next_open",
        bootstrapSamples=200,
    )

    res_wide = run_portfolio_v2(close_df, cfg, macro_df=macro_df, open_df=open_df)
    res_long = run_portfolio_v2(long_df, cfg, macro_df=macro_df)
    assert _max_recursive_diff(res_wide, res_long) < 1e-12

    # Basis isolation guard: adj_close + raw 'open' (no adj_open) must degrade to close_to_close_approx
    long_mismatched = long_df.rename({"adj_open": "open"})
    res_mismatch = run_portfolio_v2(long_mismatched, cfg, macro_df=macro_df)
    assert res_mismatch["effectiveExecutionTiming"] == "close_to_close_approx"
    assert any("adj_open" in w for w in res_mismatch["warnings"])

    # Gap circuit breaker 1: NaN / None in wide close_df
    close_gap = close_df.with_columns(
        pl.when(pl.col("date") == close_df["date"][50]).then(None).otherwise(pl.col("GLD")).alias("GLD")
    )
    with pytest.raises(QuantEngineError) as exc_gap1:
        run_portfolio_v2(close_gap, cfg, macro_df=macro_df, open_df=open_df)
    assert exc_gap1.value.code == QUANT_PORTFOLIO_GAP

    # Gap circuit breaker 2: Missing one symbol row on one date in long_df
    drop_date = close_df["date"][40]
    long_gap = long_df.filter(~((pl.col("date") == drop_date) & (pl.col("symbol") == "TLT")))
    with pytest.raises(QuantEngineError) as exc_gap2:
        run_portfolio_v2(long_gap, cfg, macro_df=macro_df)
    assert exc_gap2.value.code == QUANT_PORTFOLIO_GAP

    # Gap circuit breaker 3: Non-positive open price in open_df
    open_bad = open_df.with_columns(
        pl.when(pl.col("date") == open_df["date"][45]).then(0.0).otherwise(pl.col("SPY")).alias("SPY")
    )
    with pytest.raises(QuantEngineError) as exc_gap3:
        run_portfolio_v2(close_df, cfg, macro_df=macro_df, open_df=open_bad)
    assert exc_gap3.value.code == QUANT_PORTFOLIO_GAP


def test_tail_correlation_spike_and_rebalance_modes() -> None:
    """Tail downside correlation spike detection & monthly/quarterly/drift_threshold rebalance modes."""
    dates = _business_days("2021-01-04", "2022-12-30")
    n_days = len(dates)
    rng = np.random.Generator(np.random.PCG64(31415))
    # Normal days (80%): high idiosyncratic variance & zero/negative correlation;
    # Worst 20% days: common crash factor with tightly co-moving declines => large downside correlation spike.
    base_corr = np.array(
        [
            [1.0, -0.25, -0.25, -0.25],
            [-0.25, 1.0, -0.25, -0.25],
            [-0.25, -0.25, 1.0, -0.25],
            [-0.25, -0.25, -0.25, 1.0],
        ],
        dtype=np.float64,
    )
    chol = np.linalg.cholesky(base_corr)
    rets = 0.002 + (rng.standard_normal((n_days, 4)) @ chol.T) * 0.025
    crash_days = rng.choice(n_days, size=int(n_days * 0.20), replace=False)
    for idx in crash_days:
        shock = rng.uniform(-0.045, -0.015)
        rets[idx] = shock + rng.normal(0.0, 0.001, size=4)

    wide_ret = pl.DataFrame(
        {"date": dates, "A": rets[:, 0], "B": rets[:, 1], "C": rets[:, 2], "D": rets[:, 3]}
    )
    cfg = PortfolioConfig(
        methods=["risk_parity", "hrp"],
        lookbackWindow=40,
        rebalance="drift_threshold",
        driftThreshold=0.03,
        executionTiming="close_to_close",
        bootstrapSamples=0,
    )
    res = run_portfolio_v2(wide_ret, cfg, matrix_value_kind="return")

    assert res["tailRisk"]["tailCorrelationDelta"] >= 0.15
    assert res["tailRisk"]["tailCorrelationSpike"] is True
    assert any("尾部相关性坍塌预警" in w for w in res["warnings"])
    modes = {row["rebalance"] for row in res["rebalanceComparison"]}
    assert modes == {"monthly", "quarterly", "drift_threshold"}


def test_cancel_check_propagation() -> None:
    """cancel_check callback halts execution promptly."""
    close_df, open_df, _, _ = _build_synthetic_6etf_dataset(start="2021-01-04", end="2022-06-30")
    calls = 0

    def _cancel_after_three() -> None:
        nonlocal calls
        calls += 1
        if calls >= 3:
            raise QuantEngineError(QUANT_JOB_CANCELLED, "任务已取消")

    with pytest.raises(QuantEngineError) as exc:
        run_portfolio_v2(
            close_df,
            PortfolioConfig(methods=ALL_8_METHODS, bootstrapSamples=100),
            open_df=open_df,
            cancel_check=_cancel_after_three,
        )
    assert exc.value.code == QUANT_JOB_CANCELLED


def test_f01_causal_risk_free_rate_unit_no_future_unit_leakage() -> None:
    """F-01 Regression: Macro RF unit resolution is strictly static/causal; future values NEVER alter historical RF/weights."""
    dates = _business_days("2024-01-02", "2024-04-30")[:80]
    assert len(dates) == 80
    cutoff_date = "2024-03-19"
    assert cutoff_date in dates

    rng = np.random.Generator(np.random.PCG64(20240102))
    r_a = 0.0008 + rng.normal(0.0, 0.011, size=len(dates))
    r_b = 0.0005 + rng.normal(0.0, 0.009, size=len(dates))
    r_c = 0.0002 + rng.normal(0.0, 0.005, size=len(dates))
    close_df = pl.DataFrame(
        {
            "date": dates,
            "ASSET_A": 100.0 * np.cumprod(1.0 + r_a),
            "ASSET_B": 100.0 * np.cumprod(1.0 + r_b),
            "ASSET_C": 100.0 * np.cumprod(1.0 + r_c),
        }
    )

    def _assert_history_invariant(res_before: dict[str, Any], res_after: dict[str, Any], expected_ann_rf: float) -> None:
        ms_before = res_before["methods"]["max_sharpe"]
        ms_after = res_after["methods"]["max_sharpe"]
        oos_dates = ms_before["oosDates"]
        assert oos_dates == ms_after["oosDates"]

        hist_indices = [i for i, d in enumerate(oos_dates) if d < cutoff_date]
        assert len(hist_indices) >= 20
        expected_rf_per = float(annual_rate_to_periodic(expected_ann_rf, 252.0))

        for i in hist_indices:
            assert abs(ms_before["rfPeriodic"][i] - expected_rf_per) < 1e-14
            assert abs(ms_after["rfPeriodic"][i] - expected_rf_per) < 1e-14
            assert abs(ms_before["rfPeriodic"][i] - ms_after["rfPeriodic"][i]) == 0.0
            assert abs(ms_before["netReturns"][i] - ms_after["netReturns"][i]) < 1e-14

        wh_before = [e for e in ms_before["weightHistory"] if e["date"] < cutoff_date]
        wh_after = [e for e in ms_after["weightHistory"] if e["date"] < cutoff_date]
        assert len(wh_before) >= 2
        assert len(wh_before) == len(wh_after)
        assert _max_recursive_diff(wh_before, wh_after) < 1e-14

        hist_rets_before = [ms_before["netReturns"][i] for i in hist_indices]
        hist_rets_after = [ms_after["netReturns"][i] for i in hist_indices]
        hist_rf_before = np.asarray([ms_before["rfPeriodic"][i] for i in hist_indices], dtype=np.float64)
        hist_rf_after = np.asarray([ms_after["rfPeriodic"][i] for i in hist_indices], dtype=np.float64)
        perf_before = compute_performance_metrics(hist_rets_before, ann_factor=252.0, risk_free_rate=hist_rf_before)
        perf_after = compute_performance_metrics(hist_rets_after, ann_factor=252.0, risk_free_rate=hist_rf_after)
        for key in ("totalReturn", "cagr", "annVol", "sharpe", "maxDrawdown"):
            assert abs(perf_before[key] - perf_after[key]) < 1e-14

    base_kwargs: dict[str, Any] = dict(
        methods=["max_sharpe"],
        lookbackWindow=20,
        rebalance="monthly",
        minWeight=0.0,
        maxWeight=0.80,
        riskFreeMode="time_varying_us_3m",
        executionTiming="close_to_close",
        bootstrapSamples=0,
    )

    # 1. Explicit riskFreeRateUnit="percent" with us_rf_3m: future change 5.2 -> 0.8 causes ZERO historical drift
    macro_pct_before = pl.DataFrame({"date": ["2024-01-02", cutoff_date], "us_rf_3m": [0.5, 5.2]})
    macro_pct_after = pl.DataFrame({"date": ["2024-01-02", cutoff_date], "us_rf_3m": [0.5, 0.8]})
    cfg_explicit_pct = PortfolioConfig(**base_kwargs, riskFreeRateUnit="percent")
    res_pct_before = run_portfolio_v2(close_df, cfg_explicit_pct, macro_df=macro_pct_before)
    res_pct_after = run_portfolio_v2(close_df, cfg_explicit_pct, macro_df=macro_pct_after)
    assert res_pct_before["config"]["riskFreeRateUnit"] == "percent"
    assert res_pct_before["config"]["effectiveRiskFreeRateUnit"] == "percent"
    assert any("百分点数" in w for w in res_pct_before["warnings"])
    _assert_history_invariant(res_pct_before, res_pct_after, expected_ann_rf=0.005)

    # 2. Static DGS3MO percent column without explicit riskFreeRateUnit: ZERO historical drift
    macro_dgs_before = pl.DataFrame({"date": ["2024-01-02", cutoff_date], "DGS3MO": [0.5, 5.2]})
    macro_dgs_after = pl.DataFrame({"date": ["2024-01-02", cutoff_date], "DGS3MO": [0.5, 0.8]})
    cfg_default = PortfolioConfig(**base_kwargs)
    res_dgs_before = run_portfolio_v2(close_df, cfg_default, macro_df=macro_dgs_before)
    res_dgs_after = run_portfolio_v2(close_df, cfg_default, macro_df=macro_dgs_after)
    assert res_dgs_before["config"]["riskFreeRateUnit"] is None
    assert res_dgs_before["config"]["effectiveRiskFreeRateUnit"] == "percent"
    assert any("百分点数" in w for w in res_dgs_before["warnings"])
    _assert_history_invariant(res_dgs_before, res_dgs_after, expected_ann_rf=0.005)

    # 3. Decimal us_rf_3m (0.005 vs 0.052 -> 0.008): ZERO historical drift
    macro_dec_before = pl.DataFrame({"date": ["2024-01-02", cutoff_date], "us_rf_3m": [0.005, 0.052]})
    macro_dec_after = pl.DataFrame({"date": ["2024-01-02", cutoff_date], "us_rf_3m": [0.005, 0.008]})
    res_dec_before = run_portfolio_v2(close_df, cfg_default, macro_df=macro_dec_before)
    res_dec_after = run_portfolio_v2(close_df, cfg_default, macro_df=macro_dec_after)
    assert res_dec_before["config"]["effectiveRiskFreeRateUnit"] == "decimal"
    _assert_history_invariant(res_dec_before, res_dec_after, expected_ann_rf=0.005)

    # 4. Percentage values [0.5, 5.2] (and [0.5, 0.8]) in default decimal column us_rf_3m MUST fail loudly
    with pytest.raises(QuantEngineError) as exc_pct_in_dec:
        run_portfolio_v2(close_df, cfg_default, macro_df=macro_pct_before)
    assert exc_pct_in_dec.value.code == INVALID_QUANT_PARAMS
    assert "riskFreeRateUnit" in str(exc_pct_in_dec.value)

    with pytest.raises(QuantEngineError) as exc_sub1_pct_in_dec:
        run_portfolio_v2(close_df, cfg_default, macro_df=macro_pct_after)
    assert exc_sub1_pct_in_dec.value.code == INVALID_QUANT_PARAMS

    # 5. Unit metadata column (unit / rate_unit) & fixed-mode config disclosure
    macro_meta_pct = pl.DataFrame({"date": ["2024-01-02", cutoff_date], "us_rf_3m": [0.5, 0.8], "rate_unit": ["%", "pct"]})
    res_meta_pct = run_portfolio_v2(close_df, cfg_default, macro_df=macro_meta_pct)
    assert res_meta_pct["config"]["effectiveRiskFreeRateUnit"] == "percent"
    _assert_history_invariant(res_pct_after, res_meta_pct, expected_ann_rf=0.005)

    macro_meta_mixed = pl.DataFrame({"date": ["2024-01-02", cutoff_date], "us_rf_3m": [0.5, 0.008], "unit": ["percent", "decimal"]})
    with pytest.raises(QuantEngineError) as exc_mixed:
        run_portfolio_v2(close_df, cfg_default, macro_df=macro_meta_mixed)
    assert exc_mixed.value.code == INVALID_QUANT_PARAMS

    macro_meta_unknown = pl.DataFrame({"date": ["2024-01-02", cutoff_date], "us_rf_3m": [0.005, 0.008], "unit": ["bps", "bps"]})
    with pytest.raises(QuantEngineError) as exc_unknown:
        run_portfolio_v2(close_df, cfg_default, macro_df=macro_meta_unknown)
    assert exc_unknown.value.code == INVALID_QUANT_PARAMS

    res_fixed = run_portfolio_v2(
        close_df,
        PortfolioConfig(
            methods=["max_sharpe"],
            lookbackWindow=20,
            riskFreeMode="fixed",
            executionTiming="close_to_close",
            bootstrapSamples=0,
        ),
    )
    assert res_fixed["config"]["riskFreeRateUnit"] is None
    assert res_fixed["config"]["effectiveRiskFreeRateUnit"] == "decimal"
