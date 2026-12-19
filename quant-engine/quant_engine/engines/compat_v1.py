"""V1-compatible single-asset backtest upgraded with true Purged Walk-Forward and strictly IS-only sensitivity."""

from __future__ import annotations

import math
from typing import Any, Callable

import numpy as np
import polars as pl

from . import stats as stats_engine
from ..dsl.parser import is_lookahead_column
from ..errors import (
    INSUFFICIENT_OBSERVATIONS,
    INVALID_QUANT_PARAMS,
    LOOKAHEAD_SUSPECTED,
    MISSING_REQUIRED_COLUMNS,
    UNSUPPORTED_QUANT_SCHEMA,
    QuantEngineError,
    require,
)
from ..io_loader import LoadedDataset
from ..schemas import BacktestConfig


def _check_cancel(cancel_check: Callable[[], None] | None) -> None:
    if cancel_check is not None:
        cancel_check()


def _clean_round(value: float | None, digits: int = 6) -> float | None:
    if value is None or not math.isfinite(value):
        return None
    val = round(float(value), digits)
    return 0.0 if val == 0.0 else val


def _build_signals(
    closes: np.ndarray,
    rets: np.ndarray,
    strategy: str,
    params: dict[str, Any],
    signal_vals: np.ndarray | None,
    ann_factor: float,
    cancel_check: Callable[[], None] | None = None,
) -> np.ndarray:
    _check_cancel(cancel_check)
    n = closes.size
    allow_short = bool(params.get("allowShort", False))
    max_lev = float(params.get("maxLeverage") if params.get("maxLeverage") is not None else 1.0)
    signals = np.zeros(n, dtype=np.float64)

    if strategy == "signal_column":
        assert signal_vals is not None
        for t in range(n):
            if t % 256 == 0:
                _check_cancel(cancel_check)
            v = signal_vals[t]
            if not math.isfinite(v):
                signals[t] = 0.0
            elif allow_short:
                signals[t] = max(-max_lev, min(max_lev, float(v)))
            else:
                signals[t] = max(0.0, min(max_lev, float(v)))
        return signals

    if strategy == "ma_cross":
        fast = int(params.get("fastWindow") if params.get("fastWindow") is not None else 10)
        slow = int(params.get("slowWindow") if params.get("slowWindow") is not None else 30)
        if slow <= n:
            _check_cancel(cancel_check)
            csum = np.concatenate([[0.0], np.cumsum(closes)])
            idx = np.arange(slow - 1, n)
            fast_ma = (csum[idx + 1] - csum[idx + 1 - fast]) / fast
            slow_ma = (csum[idx + 1] - csum[idx + 1 - slow]) / slow
            signals[idx] = np.where(fast_ma > slow_ma, max_lev, (-max_lev if allow_short else 0.0))
        return signals

    if strategy == "momentum":
        lb = int(params.get("lookbackWindow") if params.get("lookbackWindow") is not None else 20)
        if lb < n:
            _check_cancel(cancel_check)
            mom = closes[lb:] / closes[:-lb] - 1.0
            signals[lb:] = np.where(mom > 0.0, max_lev, (-max_lev if allow_short else 0.0))
        return signals

    if strategy == "mean_reversion":
        lb = int(params.get("lookbackWindow") if params.get("lookbackWindow") is not None else 20)
        entry_z = float(params.get("entryZ") if params.get("entryZ") is not None else 1.5)
        exit_z = float(params.get("exitZ") if params.get("exitZ") is not None else 0.2)
        state = 0.0
        for t in range(lb - 1, n):
            if t % 256 == 0:
                _check_cancel(cancel_check)
            window = closes[t - lb + 1 : t + 1]
            m = float(np.mean(window))
            s = float(np.std(window, ddof=1)) if lb > 1 else 0.0
            if s > 1e-12:
                z = (closes[t] - m) / s
                if state == 0.0:
                    if z <= -entry_z:
                        state = max_lev
                    elif allow_short and z >= entry_z:
                        state = -max_lev
                elif state > 0.0 and z >= -exit_z:
                    state = 0.0
                elif state < 0.0 and z <= exit_z:
                    state = 0.0
            signals[t] = state
        return signals

    if strategy == "vol_target":
        lb = int(params.get("lookbackWindow") if params.get("lookbackWindow") is not None else 20)
        target_vol = float(params.get("targetVol") if params.get("targetVol") is not None else 0.15)
        sqrt_ann = math.sqrt(ann_factor)
        for t in range(lb, n):
            if t % 256 == 0:
                _check_cancel(cancel_check)
            window = rets[t - lb + 1 : t + 1]
            s = float(np.std(window, ddof=1)) if window.size > 1 else 0.0
            ann_vol = s * sqrt_ann
            if ann_vol > 1e-6:
                signals[t] = max(0.0, min(max_lev, target_vol / ann_vol))
            else:
                signals[t] = 0.0
        return signals

    raise QuantEngineError(INVALID_QUANT_PARAMS, f"不支持的策略类型：{strategy}")


def _simulate_path(
    dates: list[str],
    closes: np.ndarray,
    opens: np.ndarray | None,
    rets: np.ndarray,
    signals: np.ndarray,
    *,
    one_way_bps: float,
    ann_factor: float,
    risk_free_rate: float,
    benchmark_returns: np.ndarray | None,
    start_idx: int = 0,
    end_idx: int | None = None,
    cancel_check: Callable[[], None] | None = None,
) -> dict[str, Any]:
    """
    Mandatory Point-in-Time execution kernel:
    Signal generated at close of bar t-1 takes effect strictly on bar t (hardcoded shift(1)).
    """
    n_total = closes.size
    hi = n_total if end_idx is None else min(n_total, end_idx)
    lo = max(0, start_idx)
    m = hi - lo
    cost_rate = one_way_bps / 10000.0

    net_rets = np.zeros(m, dtype=np.float64)
    gross_rets = np.zeros(m, dtype=np.float64)
    positions = np.zeros(m, dtype=np.float64)
    bar_exec_modes: list[str] = []
    trades: list[dict[str, Any]] = []
    total_turnover = 0.0
    total_cost_drag = 0.0
    next_open_bars = 0
    open_fallback_bars = 0
    open_fallback_dates: list[str] = []

    for k in range(m):
        if k % 256 == 0:
            _check_cancel(cancel_check)
        t = lo + k
        prev_pos = float(positions[k - 1]) if k > 0 else 0.0
        # Hardcoded shift(1): position active on bar t is decided strictly at close of bar t-1.
        new_pos = float(signals[t - 1]) if t > 0 else 0.0
        if k == 0 and lo == 0:
            new_pos = 0.0
        positions[k] = new_pos

        turnover = abs(new_pos - prev_pos)
        fee = turnover * cost_rate
        total_turnover += turnover
        total_cost_drag += fee

        if t == 0:
            gross_rets[k] = 0.0
            net_rets[k] = 0.0
            bar_exec_modes.append("anchor")
            continue

        # Strictly causal per-bar open validity check: never inspects any bar > t.
        bar_has_open = (
            opens is not None
            and math.isfinite(opens[t])
            and opens[t] > 0.0
            and math.isfinite(closes[t])
            and closes[t] > 0.0
            and math.isfinite(closes[t - 1])
            and closes[t - 1] > 0.0
        )

        if bar_has_open:
            assert opens is not None
            bar_exec_mode = "next_open"
            next_open_bars += 1
            r_overnight = closes[t - 1]
            r_on = opens[t] / r_overnight - 1.0
            r_intra = closes[t] / opens[t] - 1.0
            gross = (1.0 + prev_pos * r_on) * (1.0 + new_pos * r_intra) - 1.0
            net = (1.0 + prev_pos * r_on) * (1.0 - fee) * (1.0 + new_pos * r_intra) - 1.0
            exec_price = float(opens[t])
        else:
            bar_exec_mode = "next_close_approx"
            if opens is not None:
                open_fallback_bars += 1
                open_fallback_dates.append(dates[t])
            r_bar = float(rets[t]) if math.isfinite(rets[t]) else (closes[t] / closes[t - 1] - 1.0)
            gross = new_pos * r_bar
            net = gross - fee
            exec_price = float(closes[t])

        bar_exec_modes.append(bar_exec_mode)
        gross_rets[k] = gross
        net_rets[k] = net

        if turnover > 0.0:
            trades.append(
                {
                    "date": dates[t],
                    "prevPosition": prev_pos,
                    "newPosition": new_pos,
                    "turnover": turnover,
                    "execPrice": _clean_round(exec_price, 4),
                    "oneWayBps": _clean_round(one_way_bps, 2),
                    "feeImpact": fee,
                    "executionPriceMode": bar_exec_mode,
                }
            )

    if opens is None or next_open_bars == 0:
        exec_mode = "next_close_approx"
    elif open_fallback_bars == 0:
        exec_mode = "next_open"
    else:
        exec_mode = "next_open_partial_fallback"

    bench_slice = benchmark_returns[lo:hi] if benchmark_returns is not None else None
    perf = stats_engine.compute_performance_metrics(
        net_rets,
        ann_factor=ann_factor,
        risk_free_rate=risk_free_rate,
        benchmark_returns=bench_slice,
    )
    years = m / ann_factor if ann_factor > 0 else 0.0
    ann_turnover = total_turnover / years if years > 0 else 0.0
    sum_trade_fees = sum(tr["feeImpact"] for tr in trades)

    metrics = {
        "periods": perf["periods"],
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
        "tradeCount": len(trades),
        "totalTurnover": _clean_round(total_turnover, 6),
        "annualizedTurnover": _clean_round(ann_turnover, 6),
        "totalFeeSum": total_cost_drag,
        "tradeFeeReconciledDiff": abs(total_cost_drag - sum_trade_fees),
        "benchmark": perf["benchmark"],
    }
    return {
        "executionPriceMode": exec_mode,
        "barExecutionModes": bar_exec_modes,
        "openFallbackBars": open_fallback_bars,
        "openFallbackDates": open_fallback_dates,
        "oneWayBps": _clean_round(one_way_bps, 2),
        "metrics": metrics,
        "netReturns": net_rets,
        "grossReturns": gross_rets,
        "positions": positions,
        "equityCurve": perf["equityCurve"],
        "drawdownCurve": perf["drawdownCurve"],
        "trades": trades,
    }


def _effective_base_params(strategy: str, params: dict[str, Any]) -> dict[str, Any]:
    base = {k: v for k, v in params.items() if v is not None}
    if strategy == "ma_cross":
        return {
            **base,
            "fastWindow": int(base.get("fastWindow", 10)),
            "slowWindow": int(base.get("slowWindow", 30)),
        }
    if strategy in {"momentum", "vol_target"}:
        return {
            **base,
            "lookbackWindow": int(base.get("lookbackWindow", 20)),
        }
    if strategy == "mean_reversion":
        return {
            **base,
            "lookbackWindow": int(base.get("lookbackWindow", 20)),
            "entryZ": round(float(base.get("entryZ", 1.5)), 2),
        }
    return base


def _build_sensitivity_grid(strategy: str, params: dict[str, Any]) -> list[dict[str, Any]]:
    base = {k: v for k, v in params.items() if v is not None}
    if strategy == "ma_cross":
        f0 = int(base.get("fastWindow", 10))
        s0 = int(base.get("slowWindow", 30))
        fasts = sorted({max(2, int(round(f0 * 0.7))), f0, max(2, int(round(f0 * 1.3)))})
        slows = sorted({max(5, int(round(s0 * 0.75))), s0, max(5, int(round(s0 * 1.25)))})
        return [
            {**base, "fastWindow": f, "slowWindow": s}
            for f in fasts
            for s in slows
            if f < s
        ]
    if strategy in {"momentum", "vol_target"}:
        lb0 = int(base.get("lookbackWindow", 20))
        lbs = sorted(
            {
                max(3, int(round(lb0 * 0.5))),
                max(4, int(round(lb0 * 0.75))),
                lb0,
                max(4, int(round(lb0 * 1.25))),
                max(5, int(round(lb0 * 1.5))),
            }
        )
        return [{**base, "lookbackWindow": lb} for lb in lbs]
    if strategy == "mean_reversion":
        lb0 = int(base.get("lookbackWindow", 20))
        z0 = float(base.get("entryZ", 1.5))
        lbs = sorted({max(5, int(round(lb0 * 0.75))), lb0, max(5, int(round(lb0 * 1.25)))})
        zs = sorted({max(0.5, round(z0 * 0.8, 2)), round(z0, 2), round(z0 * 1.2, 2)})
        return [{**base, "lookbackWindow": lb, "entryZ": z} for lb in lbs for z in zs]
    return []


def _build_monthly_returns(dates: list[str], returns: np.ndarray) -> list[dict[str, Any]]:
    by_month: dict[str, float] = {}
    for d, r in zip(dates, returns):
        ym = d[:7]
        by_month[ym] = by_month.get(ym, 1.0) * (1.0 + float(r))
    return [{"month": ym, "return": _clean_round(eq - 1.0, 6)} for ym, eq in by_month.items()]


def run_single_backtest(
    dataset: LoadedDataset,
    config: BacktestConfig | None = None,
    *,
    benchmark_dataset: LoadedDataset | None = None,
    cancel_check: Callable[[], None] | None = None,
) -> dict[str, Any]:
    """
    Execute V1-compatible single-asset backtest upgraded with:
    1. True Purged Walk-Forward (per-fold independent in-train parameter selection + embargo gap).
    2. Strictly IS-only parameter neighborhood sensitivity scan (sensitivityScope='in_sample_only').
    """
    cfg = config or BacktestConfig()
    _check_cancel(cancel_check)
    warnings: list[str] = []
    require(
        not dataset.is_wide,
        UNSUPPORTED_QUANT_SCHEMA,
        "策略回测模式需要单标的行情或带标的列的长表面板（非宽表收益率矩阵）。",
    )

    mapped = dataset.mapped
    date_col = mapped["date"]
    sym_col = mapped.get("symbol")
    df = dataset.df

    if sym_col is not None:
        all_symbols = df.select(pl.col(sym_col).unique().sort()).to_series().to_list()
        if cfg.symbol is not None:
            target_symbol = cfg.symbol
            sub_df = df.filter(pl.col(sym_col) == target_symbol).sort(date_col)
            require(
                sub_df.height > 0,
                INVALID_QUANT_PARAMS,
                f'指定标的 "{target_symbol}" 在数据中不存在。',
                {"availableSymbols": all_symbols[:20]},
            )
        else:
            target_symbol = all_symbols[0]
            sub_df = df.filter(pl.col(sym_col) == target_symbol).sort(date_col)
            if len(all_symbols) > 1:
                warnings.append(f"多标的面板未指定 backtest.symbol，已默认选取按字典序首个标的 {target_symbol} 执行单标的回测审计。")
    else:
        target_symbol = "ASSET"
        sub_df = df.sort(date_col)

    n = sub_df.height
    require(n >= 30, INSUFFICIENT_OBSERVATIONS, f"回测至少需要 30 期有效观测，当前仅 {n} 期。")

    signal_candidates: list[str] = dataset.profile.get("signalCandidates", [])
    strategy = cfg.strategy or ("signal_column" if (cfg.signalColumn or signal_candidates) else "ma_cross")
    signal_column = (cfg.signalColumn or (signal_candidates[0] if signal_candidates else None)) if strategy == "signal_column" else None

    if strategy == "signal_column":
        require(
            bool(signal_column and signal_column in sub_df.columns),
            MISSING_REQUIRED_COLUMNS,
            f'信号列 "{signal_column}" 不存在。',
            {"headers": list(sub_df.columns)},
        )
        assert signal_column is not None
        require(
            not is_lookahead_column(signal_column),
            LOOKAHEAD_SUSPECTED,
            f'信号列 "{signal_column}" 名称命中未来函数高危规则（future/next/lead/target），已拒绝回测。',
            {"column": signal_column},
        )
        signal_vals = sub_df[signal_column].cast(pl.Float64).to_numpy()
    else:
        require(
            "close" in mapped,
            MISSING_REQUIRED_COLUMNS,
            f"策略模板 {strategy} 需要完整有效的价格列（close/adj_close）。",
        )
        signal_vals = None

    dates: list[str] = sub_df[date_col].to_list()
    close_col = mapped.get("close")
    open_col = mapped.get("open")
    ret_col = mapped.get("return")

    if close_col is not None:
        closes = sub_df[close_col].cast(pl.Float64).to_numpy()
        if strategy != "signal_column":
            require(
                bool(np.all(np.isfinite(closes) & (closes > 0.0))),
                MISSING_REQUIRED_COLUMNS,
                f"策略模板 {strategy} 需要完整有效的价格列（close/adj_close）。",
            )
    else:
        closes = np.full(n, np.nan, dtype=np.float64)

    opens = sub_df[open_col].cast(pl.Float64).to_numpy() if open_col is not None else None
    if ret_col is not None:
        rets = sub_df[ret_col].cast(pl.Float64).to_numpy()
    else:
        rets = np.full(n, np.nan, dtype=np.float64)
    # Derive missing period returns from close when available
    for i in range(1, n):
        if i % 1024 == 0:
            _check_cancel(cancel_check)
        if not math.isfinite(rets[i]) and math.isfinite(closes[i]) and math.isfinite(closes[i - 1]) and closes[i - 1] > 0.0:
            rets[i] = closes[i] / closes[i - 1] - 1.0
    if not math.isfinite(rets[0]):
        rets[0] = 0.0

    # Benchmark alignment
    benchmark_returns: np.ndarray | None = None
    if benchmark_dataset is not None:
        b_date = benchmark_dataset.mapped["date"]
        b_map: dict[str, float] = {}
        if benchmark_dataset.is_wide and benchmark_dataset.wide_returns_df is not None and benchmark_dataset.wide_asset_names:
            first_asset = benchmark_dataset.wide_asset_names[0]
            for d, v in zip(
                benchmark_dataset.wide_returns_df[b_date].to_list(),
                benchmark_dataset.wide_returns_df[first_asset].to_list(),
            ):
                if v is not None and math.isfinite(float(v)):
                    b_map[str(d)] = float(v)
        else:
            b_close = benchmark_dataset.mapped.get("close")
            b_ret = benchmark_dataset.mapped.get("return")
            bdf = benchmark_dataset.df.sort(b_date)
            b_dates = bdf[b_date].to_list()
            if b_ret is not None:
                for d, v in zip(b_dates, bdf[b_ret].to_list()):
                    if v is not None and math.isfinite(float(v)):
                        b_map[str(d)] = float(v)
            elif b_close is not None:
                b_px = bdf[b_close].to_numpy()
                for i in range(1, len(b_dates)):
                    if math.isfinite(b_px[i]) and math.isfinite(b_px[i - 1]) and b_px[i - 1] > 0:
                        b_map[str(b_dates[i])] = float(b_px[i] / b_px[i - 1] - 1.0)
        benchmark_returns = np.array([b_map.get(d, 0.0) for d in dates], dtype=np.float64)
    elif "benchmark" in mapped:
        b_vals = sub_df[mapped["benchmark"]].cast(pl.Float64).to_numpy()
        finite_b = b_vals[np.isfinite(b_vals)]
        is_level = bool(finite_b.size > 0 and np.any(np.abs(finite_b) > 1.5))
        benchmark_returns = np.zeros(n, dtype=np.float64)
        for i in range(n):
            if not math.isfinite(b_vals[i]):
                benchmark_returns[i] = 0.0
            elif not is_level:
                benchmark_returns[i] = float(b_vals[i])
            elif i > 0 and math.isfinite(b_vals[i - 1]) and b_vals[i - 1] > 0.0:
                benchmark_returns[i] = float(b_vals[i] / b_vals[i - 1] - 1.0)

    ann = dataset.annualization_factor
    rf = cfg.riskFreeRate
    base_bps = cfg.commissionBps + cfg.slippageBps
    stress_bps = base_bps * cfg.stressMultiplier
    params = cfg.params.model_dump(exclude_none=True)

    signals = _build_signals(closes, rets, strategy, params, signal_vals, ann, cancel_check)
    zero_run = _simulate_path(
        dates, closes, opens, rets, signals, one_way_bps=0.0, ann_factor=ann, risk_free_rate=rf,
        benchmark_returns=benchmark_returns, cancel_check=cancel_check
    )
    base_run = _simulate_path(
        dates, closes, opens, rets, signals, one_way_bps=base_bps, ann_factor=ann, risk_free_rate=rf,
        benchmark_returns=benchmark_returns, cancel_check=cancel_check
    )
    stress_run = _simulate_path(
        dates, closes, opens, rets, signals, one_way_bps=stress_bps, ann_factor=ann, risk_free_rate=rf,
        benchmark_returns=benchmark_returns, cancel_check=cancel_check
    )

    # Strict non-overlapping IS / OOS split
    split_idx = max(15, min(n - 10, int(math.floor(n * (1.0 - cfg.oosRatio)))))
    is_metrics = stats_engine.compute_performance_metrics(
        base_run["netReturns"][:split_idx],
        ann_factor=ann,
        risk_free_rate=rf,
        benchmark_returns=benchmark_returns[:split_idx] if benchmark_returns is not None else None,
    )
    oos_metrics = stats_engine.compute_performance_metrics(
        base_run["netReturns"][split_idx:],
        ann_factor=ann,
        risk_free_rate=rf,
        benchmark_returns=benchmark_returns[split_idx:] if benchmark_returns is not None else None,
    )
    oos_sharpe_decay = (
        _clean_round(1.0 - oos_metrics["sharpe"] / is_metrics["sharpe"], 6)
        if (is_metrics["sharpe"] is not None and is_metrics["sharpe"] > 0.1 and oos_metrics["sharpe"] is not None)
        else None
    )

    # TRUE Purged Walk-Forward: each fold selects parameters strictly inside [0, train_end] (with embargo)
    # and freezes them before rolling forward onto [test_start, test_end].
    wf_splits = cfg.walkForwardSplits
    embargo = cfg.embargoPeriods
    block_size = n // (wf_splits + 1)
    walk_forward_windows: list[dict[str, Any]] = []
    candidate_grid = _build_sensitivity_grid(strategy, params) if strategy != "signal_column" else []
    baseline_candidate = _effective_base_params(strategy, params)

    if block_size >= 10:
        for k in range(1, wf_splits + 1):
            _check_cancel(cancel_check)
            test_start = k * block_size
            test_end = n - 1 if k == wf_splits else (k + 1) * block_size - 1
            train_end = test_start - 1 - embargo
            if train_end < 15 or (test_end - test_start) < 5:
                continue

            # Train slice ONLY: zero access to bars > train_end during selection
            tr_closes = closes[: train_end + 1]
            tr_opens = opens[: train_end + 1] if opens is not None else None
            tr_rets = rets[: train_end + 1]
            tr_dates = dates[: train_end + 1]
            tr_sig_vals = signal_vals[: train_end + 1] if signal_vals is not None else None

            selection_fallback: str | None = None
            if candidate_grid:
                cand_runs: list[tuple[dict[str, Any], dict[str, Any]]] = []
                best_params: dict[str, Any] | None = None
                best_train_sharpe = -float("inf")
                best_train_run: dict[str, Any] | None = None
                for cand in candidate_grid:
                    _check_cancel(cancel_check)
                    cand_sig = _build_signals(tr_closes, tr_rets, strategy, cand, None, ann, cancel_check)
                    cand_run = _simulate_path(
                        tr_dates,
                        tr_closes,
                        tr_opens,
                        tr_rets,
                        cand_sig,
                        one_way_bps=base_bps,
                        ann_factor=ann,
                        risk_free_rate=rf,
                        benchmark_returns=None,
                        cancel_check=cancel_check,
                    )
                    cand_runs.append((cand, cand_run))
                    sr = cand_run["metrics"]["sharpe"]
                    if sr is not None and math.isfinite(sr):
                        score = float(sr)
                        if score > best_train_sharpe:
                            best_train_sharpe = score
                            best_params = cand
                            best_train_run = cand_run

                if best_train_run is None or best_params is None:
                    # Deterministic secondary rule when no candidate has a finite training Sharpe:
                    # 1) Highest finite totalReturn;
                    # 2) If tied (e.g., constant prices / zero trades), prefer candidate matching baseline params;
                    # 3) Otherwise deterministically pick the first tied/grid candidate.
                    selection_fallback = "no_valid_train_sharpe"
                    warnings.append(
                        f"Walk-Forward 第 {k} 折训练窗内所有候选参数均无有效波动/Sharpe（如平价行情或无交易触发），已按确定性规则回退选参。"
                    )
                    finite_tr = [
                        (cand, cr, float(cr["metrics"]["totalReturn"]))
                        for cand, cr in cand_runs
                        if cr["metrics"]["totalReturn"] is not None and math.isfinite(cr["metrics"]["totalReturn"])
                    ]
                    if finite_tr:
                        max_tr = max(tr for _, _, tr in finite_tr)
                        tied_top = [
                            (cand, cr)
                            for cand, cr, tr in finite_tr
                            if math.isclose(tr, max_tr, rel_tol=0.0, abs_tol=1e-12)
                        ]
                        matched_base = next(
                            ((cand, cr) for cand, cr in tied_top if cand == baseline_candidate or cand == params),
                            None,
                        )
                        best_params, best_train_run = matched_base if matched_base is not None else tied_top[0]
                    else:
                        matched_base = next(
                            ((cand, cr) for cand, cr in cand_runs if cand == baseline_candidate or cand == params),
                            None,
                        )
                        best_params, best_train_run = matched_base if matched_base is not None else cand_runs[0]

                selected_params = dict(best_params)
                tr_perf = best_train_run["metrics"]
            else:
                selected_params = dict(params)
                tr_sig = _build_signals(tr_closes, tr_rets, strategy, selected_params, tr_sig_vals, ann, cancel_check)
                tr_run = _simulate_path(
                    tr_dates,
                    tr_closes,
                    tr_opens,
                    tr_rets,
                    tr_sig,
                    one_way_bps=base_bps,
                    ann_factor=ann,
                    risk_free_rate=rf,
                    benchmark_returns=None,
                    cancel_check=cancel_check,
                )
                tr_perf = tr_run["metrics"]

            # Frozen forward evaluation on test window [test_start, test_end] using strictly causal signals up to test_end
            full_prefix_sig = _build_signals(
                closes[: test_end + 1],
                rets[: test_end + 1],
                strategy,
                selected_params,
                signal_vals[: test_end + 1] if signal_vals is not None else None,
                ann,
                cancel_check,
            )
            te_run = _simulate_path(
                dates,
                closes,
                opens,
                rets,
                full_prefix_sig,
                one_way_bps=base_bps,
                ann_factor=ann,
                risk_free_rate=rf,
                benchmark_returns=None,
                start_idx=test_start,
                end_idx=test_end + 1,
                cancel_check=cancel_check,
            )
            te_perf = te_run["metrics"]
            walk_forward_windows.append(
                {
                    "fold": k,
                    "trainRange": f"{dates[0]} ~ {dates[train_end]}",
                    "testRange": f"{dates[test_start]} ~ {dates[test_end]}",
                    "embargoPeriods": embargo,
                    "trainBars": train_end + 1,
                    "testBars": test_end - test_start + 1,
                    "selectedParams": selected_params,
                    "selectionFallback": selection_fallback,
                    "trainSharpe": tr_perf["sharpe"],
                    "testSharpe": te_perf["sharpe"],
                    "testReturn": te_perf["totalReturn"],
                    "testMaxDrawdown": te_perf["maxDrawdown"],
                }
            )

    # Strictly IS-ONLY parameter neighborhood sensitivity scan (never touches OOS slice [split_idx:])
    sensitivity: dict[str, Any] | None = None
    if strategy != "signal_column" and cfg.runSensitivity:
        is_closes = closes[:split_idx]
        is_opens = opens[:split_idx] if opens is not None else None
        is_rets = rets[:split_idx]
        is_dates = dates[:split_idx]
        grid = _build_sensitivity_grid(strategy, params)
        items: list[dict[str, Any]] = []
        for cand in grid:
            _check_cancel(cancel_check)
            sig = _build_signals(is_closes, is_rets, strategy, cand, None, ann, cancel_check)
            run = _simulate_path(
                is_dates,
                is_closes,
                is_opens,
                is_rets,
                sig,
                one_way_bps=base_bps,
                ann_factor=ann,
                risk_free_rate=rf,
                benchmark_returns=None,
                cancel_check=cancel_check,
            )
            items.append(
                {
                    "params": dict(cand),
                    "totalReturn": run["metrics"]["totalReturn"],
                    "sharpe": run["metrics"]["sharpe"],
                    "maxDrawdown": run["metrics"]["maxDrawdown"],
                    "tradeCount": run["metrics"]["tradeCount"],
                }
            )
        sharpes = [float(x["sharpe"]) for x in items if x["sharpe"] is not None and math.isfinite(x["sharpe"])]
        pos_ratio = sum(1 for s in sharpes if s > 0.0) / len(sharpes) if sharpes else 0.0
        sharpe_std = float(np.std(sharpes, ddof=1)) if len(sharpes) > 1 else 0.0
        mean_sharpe = float(np.mean(sharpes)) if sharpes else None
        stability = max(0.0, min(1.0, pos_ratio * (1.0 / (1.0 + sharpe_std))))
        sensitivity = {
            "sensitivityScope": "in_sample_only",
            "inSampleDateRange": {"start": dates[0], "end": dates[split_idx - 1]},
            "trialsCount": len(items),
            "positiveSharpeRatio": _clean_round(pos_ratio, 4),
            "neighborMeanSharpe": _clean_round(mean_sharpe, 6),
            "neighborMinSharpe": _clean_round(min(sharpes), 6) if sharpes else None,
            "neighborMaxSharpe": _clean_round(max(sharpes), 6) if sharpes else None,
            "parameterStabilityScore": _clean_round(stability, 4),
            "grid": items,
        }

    overfit_risk = "low"
    if (oos_sharpe_decay is not None and oos_sharpe_decay > 0.6) or (
        sensitivity is not None and (sensitivity["parameterStabilityScore"] or 0.0) < 0.35
    ):
        overfit_risk = "high"
        warnings.append("过拟合风险较高：样本外夏普显著衰减或参数邻域稳定性偏低，需谨慎评估真实边缘。")
    elif (oos_sharpe_decay is not None and oos_sharpe_decay > 0.3) or (
        sensitivity is not None and (sensitivity["parameterStabilityScore"] or 0.0) < 0.6
    ):
        overfit_risk = "medium"

    if base_run["executionPriceMode"] == "next_close_approx":
        warnings.append("缺少完整的同口径开盘/收盘价，已按 T+1 期间收益近似执行（shift(1) 仍严格生效，但不单独分解隔夜收益）。")
    elif base_run["executionPriceMode"] == "next_open_partial_fallback":
        fallback_count = int(base_run["openFallbackBars"])
        warnings.append(
            f"共有 {fallback_count} 个交易日缺少有效开盘价，仅在缺价日局部降级为 next_close_approx，未改变其他交易日的 next_open 执行口径。"
        )

    bench_equity: list[float] = []
    if benchmark_returns is not None:
        b_eq = 1.0
        for br in benchmark_returns:
            b_eq *= 1.0 + float(br)
            bench_equity.append(b_eq)

    equity_series = [
        {
            "date": dates[i],
            "period": "IS" if i < split_idx else "OOS",
            "executionMode": base_run["barExecutionModes"][i],
            "position": _clean_round(float(base_run["positions"][i]), 4),
            "zero_friction_equity": _clean_round(zero_run["equityCurve"][i], 6),
            "base_equity": _clean_round(base_run["equityCurve"][i], 6),
            "stress_2x_equity": _clean_round(stress_run["equityCurve"][i], 6),
            "benchmark_equity": _clean_round(bench_equity[i], 6) if bench_equity else None,
            "base_drawdown": _clean_round(-base_run["drawdownCurve"][i], 6),
        }
        for i in range(n)
    ]

    return {
        "symbol": target_symbol,
        "strategy": strategy,
        "signalColumn": signal_column,
        "effectiveParams": params,
        "executionPriceMode": base_run["executionPriceMode"],
        "openFallbackBars": int(base_run["openFallbackBars"]),
        "openFallbackDates": list(base_run["openFallbackDates"][:50]),
        "shiftEnforced": 1,
        "sensitivityScope": "in_sample_only",
        "walkForwardMode": "purged_walk_forward",
        "frictionAssumptions": {
            "commissionBps": cfg.commissionBps,
            "slippageBps": cfg.slippageBps,
            "baseOneWayBps": base_bps,
            "stressMultiplier": cfg.stressMultiplier,
            "stressOneWayBps": stress_bps,
            "riskFreeRate": rf,
            "annualizationFactor": ann,
        },
        "frictionTiers": {
            "zero_friction": zero_run["metrics"],
            "base_friction": base_run["metrics"],
            "stress_2x_friction": stress_run["metrics"],
        },
        "inSample": {
            "dateRange": {"start": dates[0], "end": dates[split_idx - 1]},
            "periods": is_metrics["periods"],
            "totalReturn": is_metrics["totalReturn"],
            "cagr": is_metrics["cagr"],
            "annVol": is_metrics["annVol"],
            "sharpe": is_metrics["sharpe"],
            "maxDrawdown": is_metrics["maxDrawdown"],
        },
        "outOfSample": {
            "dateRange": {"start": dates[split_idx], "end": dates[-1]},
            "periods": oos_metrics["periods"],
            "totalReturn": oos_metrics["totalReturn"],
            "cagr": oos_metrics["cagr"],
            "annVol": oos_metrics["annVol"],
            "sharpe": oos_metrics["sharpe"],
            "maxDrawdown": oos_metrics["maxDrawdown"],
        },
        "oosSharpeDecay": oos_sharpe_decay,
        "walkForwardWindows": walk_forward_windows,
        "sensitivity": sensitivity,
        "overfitRisk": overfit_risk,
        "monthlyReturns": _build_monthly_returns(dates, base_run["netReturns"]),
        "equitySeries": equity_series,
        "trades": base_run["trades"],
        "warnings": warnings,
    }
