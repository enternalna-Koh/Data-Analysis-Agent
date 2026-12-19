"""Post-close paper trading virtual ledger with PIT discipline, A-share microstructure, and drift/alpha-decay monitoring.

Zero live-trading invariant:
- Strictly virtual post-close book-keeping over local LakeStore data.
- No broker SDK, no order routing, no outbound trading calls.
- Every response explicitly declares `liveTradingEnabled: False` and a non-investment-advice disclaimer.
"""

from __future__ import annotations

import contextlib
import datetime as dt
import hashlib
import json
import math
import os
import re
import threading
import uuid
from pathlib import Path
from typing import Any, Iterator, Mapping

import duckdb
import numpy as np
import polars as pl

from ..dsl import evaluate_dsl_expressions
from ..engines.stats import compute_performance_metrics
from ..errors import (
    INVALID_QUANT_PARAMS,
    QUANT_CRITIC_REJECTED,
    QUANT_LAKE_UNAVAILABLE,
    QUANT_PIT_VIOLATION,
    QUANT_UNIVERSE_EMPTY,
    QuantEngineError,
    require,
)
from ..lake.store import DEFAULT_LAKE_DIR, US_CORE_ETFS, LakeStore

PAPER_DISCLAIMER = (
    "本模块仅为盘后模拟盘虚拟账本与绩效追踪（liveTradingEnabled=false），"
    "严禁且不支持任何券商接口或实盘下单；所有信号、调仓清单与绩效指标仅供研究参考，不构成任何投资建议。"
)

_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_PORTFOLIO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_SUPPORTED_MARKETS: frozenset[str] = frozenset({"cn_a", "us_etf", "global_etf"})
_CN_INDEX_POOLS: frozenset[str] = frozenset({"csi300", "csi500", "csi1000"})

_LOCKS: dict[str, threading.RLock] = {}
_LOCKS_GUARD = threading.Lock()
_THREAD_LOCK_STATE = threading.local()


def _fallback_resolve_lake_root(root: str | Path | None = None) -> Path:
    if root is not None:
        return Path(root).expanduser().resolve()
    env_root = os.environ.get("QUANT_LAKE_ROOT")
    if env_root and env_root.strip():
        return Path(env_root.strip()).expanduser().resolve()
    env_dir = os.environ.get("QUANT_LAKE_DIR")
    if env_dir and env_dir.strip():
        return Path(env_dir.strip()).expanduser().resolve()
    return Path(DEFAULT_LAKE_DIR).expanduser().resolve()


def resolve_paper_lake_root(root: str | Path | None = None) -> Path:
    """Resolve quant lake root, delegating to registry.experiments.resolve_lake_root when available."""
    try:
        from ..registry.experiments import resolve_lake_root as _registry_resolve_lake_root

        return Path(_registry_resolve_lake_root(root)).expanduser().resolve()
    except ImportError:
        return _fallback_resolve_lake_root(root)


def _utc_now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat()


def _clean_float(value: float | int | np.floating | None, digits: int | None = None) -> float | None:
    if value is None:
        return None
    try:
        f = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(f):
        return None
    if digits is not None:
        f = round(f, digits)
        if f == 0.0:
            return 0.0
    return f


def _validate_non_empty_id(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise QuantEngineError(INVALID_QUANT_PARAMS, f"{label} 必须为非空字符串。", {"field": label}, status_code=400)
    return value.strip()


def _validate_iso_date(value: Any, label: str) -> str:
    if not isinstance(value, str) or not _ISO_DATE_RE.match(value):
        raise QuantEngineError(
            INVALID_QUANT_PARAMS,
            f"{label} 必须为合法 YYYY-MM-DD 日期。",
            {"field": label, "value": value},
            status_code=400,
        )
    try:
        dt.date.fromisoformat(value)
    except ValueError:
        raise QuantEngineError(
            INVALID_QUANT_PARAMS,
            f"{label} 不是合法日历日期。",
            {"field": label, "value": value},
            status_code=400,
        ) from None
    return value


def _json_dumps(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, allow_nan=False)


def _json_loads(raw: str | None, default: Any) -> Any:
    if not raw:
        return default
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return default


def _quote_sql_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _first_present(sources: list[Mapping[str, Any]], keys: tuple[str, ...]) -> Any:
    for src in sources:
        if not isinstance(src, Mapping):
            continue
        for key in keys:
            if key in src and src[key] is not None:
                return src[key]
    return None


def _sanitize_target_weights(raw_weights: Mapping[str, Any] | None) -> dict[str, float]:
    """Clean target weights while preserving intentional cash buffers (scales down only if sum > 1)."""
    if not isinstance(raw_weights, Mapping):
        return {}
    cleaned: dict[str, float] = {}
    for sym_raw, val in raw_weights.items():
        if not isinstance(sym_raw, str) or not sym_raw.strip():
            continue
        sym = sym_raw.strip().upper()
        w = _clean_float(val)
        if w is not None and w > 0.0:
            cleaned[sym] = cleaned.get(sym, 0.0) + w
    total = sum(cleaned.values())
    if total <= 1e-12:
        return {}
    if total > 1.0 + 1e-12:
        return {sym: float(cleaned[sym] / total) for sym in sorted(cleaned.keys())}
    return {sym: float(cleaned[sym]) for sym in sorted(cleaned.keys())}


def _normalize_weights(raw_weights: Mapping[str, Any] | None, *, allowed_symbols: set[str] | None = None) -> dict[str, float]:
    if not isinstance(raw_weights, Mapping):
        return {}
    cleaned: dict[str, float] = {}
    for sym_raw, val in raw_weights.items():
        if not isinstance(sym_raw, str) or not sym_raw.strip():
            continue
        sym = sym_raw.strip().upper()
        if allowed_symbols is not None and sym not in allowed_symbols:
            continue
        w = _clean_float(val)
        if w is not None and w > 0.0:
            cleaned[sym] = cleaned.get(sym, 0.0) + w
    total = sum(cleaned.values())
    if total <= 1e-12:
        return {}
    return {sym: float(cleaned[sym] / total) for sym in sorted(cleaned.keys())}


def _normalize_dsl_items(raw_items: Any) -> list[dict[str, str]]:
    if not isinstance(raw_items, list):
        return []
    out: list[dict[str, str]] = []
    for item in raw_items:
        if isinstance(item, Mapping):
            name = item.get("name")
            expr = item.get("expression")
        else:
            name = getattr(item, "name", None)
            expr = getattr(item, "expression", None)
        if isinstance(name, str) and name.strip() and isinstance(expr, str) and expr.strip():
            out.append({"name": name.strip(), "expression": expr.strip()})
    return out


def _extract_universe_dict(config: Mapping[str, Any], extra: Mapping[str, Any], market: str) -> dict[str, Any]:
    raw_u = extra.get("universe") if isinstance(extra.get("universe"), Mapping) else None
    if raw_u is None and isinstance(config.get("universe"), Mapping):
        raw_u = config["universe"]
    if raw_u is None and isinstance(config.get("source"), Mapping):
        src = config["source"]
        if isinstance(src.get("universe"), Mapping):
            raw_u = src["universe"]
        elif src.get("kind") == "universe":
            raw_u = {
                k: src[k]
                for k in ("market", "pool", "symbols", "startDate", "endDate", "excludeSt", "excludeSuspended", "minListDays")
                if k in src and src[k] is not None
            }
    out: dict[str, Any] = dict(raw_u) if isinstance(raw_u, Mapping) else {}
    out.setdefault("market", market)
    if "symbols" in out and isinstance(out["symbols"], list):
        out["symbols"] = [str(s).strip().upper() for s in out["symbols"] if isinstance(s, str) and s.strip()]
    if "pool" in out and isinstance(out["pool"], str):
        out["pool"] = out["pool"].strip().lower()
    return out


def _extract_strategy_and_benchmark(exp: Mapping[str, Any]) -> tuple[str, dict[str, Any], dict[str, Any]]:
    config = exp.get("config") if isinstance(exp.get("config"), Mapping) else {}
    extra = exp.get("extra") if isinstance(exp.get("extra"), Mapping) else {}
    oos_metrics = exp.get("oosMetrics") if isinstance(exp.get("oosMetrics"), Mapping) else {}
    strategy_extra = extra.get("strategyConfig") if isinstance(extra.get("strategyConfig"), Mapping) else {}
    cn_bt = config.get("cnPortfolioBacktest") if isinstance(config.get("cnPortfolioBacktest"), Mapping) else {}
    factor_cfg = config.get("factor") if isinstance(config.get("factor"), Mapping) else {}
    pf_cfg = config.get("portfolio") if isinstance(config.get("portfolio"), Mapping) else {}
    bt_cfg = config.get("backtest") if isinstance(config.get("backtest"), Mapping) else {}

    mode = str(exp.get("mode") or config.get("mode") or "").strip()

    # Resolve market
    raw_market = _first_present(
        [exp, strategy_extra, extra, config],
        ("market",),
    )
    if raw_market is None:
        u_tmp = _extract_universe_dict(config, extra, "")
        raw_market = u_tmp.get("market") or None
    if not raw_market:
        raw_market = "us_etf" if mode == "portfolio" else "cn_a"
    market = str(raw_market).strip().lower()
    require(
        market in _SUPPORTED_MARKETS,
        INVALID_QUANT_PARAMS,
        f"不支持的模拟盘市场：{market}。",
        {"market": market},
    )

    universe = _extract_universe_dict(config, extra, market)

    search_sources: list[Mapping[str, Any]] = [strategy_extra, extra, cn_bt, factor_cfg, pf_cfg, bt_cfg, config]

    top_k_raw = _first_present(search_sources, ("topK", "top_k"))
    top_k = max(1, int(top_k_raw)) if top_k_raw is not None else 30

    weighting_raw = _first_present(search_sources, ("weighting",))
    weighting = str(weighting_raw).strip() if isinstance(weighting_raw, str) and weighting_raw.strip() else "equal"

    score_col_raw = _first_present(search_sources, ("scoreColumn", "score_column"))
    score_column = str(score_col_raw).strip() if isinstance(score_col_raw, str) and score_col_raw.strip() else None

    factor_cols_raw = _first_present(search_sources, ("factorColumns", "factor_columns"))
    factor_columns = (
        [str(c).strip() for c in factor_cols_raw if isinstance(c, str) and c.strip()]
        if isinstance(factor_cols_raw, list)
        else None
    )

    dsl_raw = (
        exp.get("dslExpressions")
        or _first_present(search_sources, ("dslExpressions", "dsl_expressions"))
        or []
    )
    dsl_expressions = _normalize_dsl_items(dsl_raw)

    default_comm = 2.5 if market == "cn_a" else 10.0
    default_stamp = 5.0 if market == "cn_a" else 0.0
    comm_raw = _first_present(search_sources, ("commissionBps", "commission_bps"))
    stamp_raw = _first_present(search_sources, ("stampDutyBps", "stamp_duty_bps"))
    commission_bps = max(0.0, float(comm_raw)) if comm_raw is not None else default_comm
    stamp_duty_bps = 0.0 if market != "cn_a" else (max(0.0, float(stamp_raw)) if stamp_raw is not None else default_stamp)

    exclude_st_raw = _first_present([strategy_extra, extra, cn_bt, universe], ("excludeSt", "exclude_st"))
    exclude_st = True if exclude_st_raw is None else bool(exclude_st_raw)

    exclude_susp_raw = _first_present([strategy_extra, extra, cn_bt, universe], ("excludeSuspended", "exclude_suspended"))
    exclude_suspended = True if exclude_susp_raw is None else bool(exclude_susp_raw)

    min_list_raw = _first_present([strategy_extra, extra, cn_bt, universe], ("minListDays", "min_list_days"))
    min_list_days = max(0, int(min_list_raw)) if min_list_raw is not None else 60

    asset_cols_raw = _first_present(search_sources, ("assetColumns", "asset_columns"))
    asset_columns = (
        [str(c).strip().upper() for c in asset_cols_raw if isinstance(c, str) and c.strip()]
        if isinstance(asset_cols_raw, list)
        else None
    )

    latest_weights_raw = _first_present(
        [strategy_extra, extra, oos_metrics, pf_cfg, cn_bt, config],
        ("latestTargetWeights", "latest_target_weights", "targetWeights"),
    )
    latest_target_weights = _normalize_weights(latest_weights_raw)

    fixed_weights_raw = _first_present(
        [strategy_extra, extra, config],
        ("fixedTargetWeights", "fixed_target_weights"),
    )
    fixed_target_weights = _normalize_weights(fixed_weights_raw)

    rf_raw = _first_present(search_sources, ("riskFreeRate", "risk_free_rate"))
    risk_free_rate = float(rf_raw) if (rf_raw is not None and _clean_float(rf_raw) is not None) else 0.02

    ann_raw = _first_present(search_sources, ("annualizationFactor", "annFactor", "ann_factor"))
    ann_factor = float(ann_raw) if (ann_raw is not None and (_clean_float(ann_raw) or 0.0) > 0.0) else 252.0

    portfolio_methods = _first_present([strategy_extra, pf_cfg, extra], ("selectedMethod", "methods", "method"))

    strategy_config: dict[str, Any] = {
        "mode": mode or None,
        "market": market,
        "universe": universe,
        "topK": top_k,
        "weighting": weighting,
        "scoreColumn": score_column,
        "factorColumns": factor_columns,
        "dslExpressions": dsl_expressions,
        "commissionBps": commission_bps,
        "stampDutyBps": stamp_duty_bps,
        "excludeSt": exclude_st,
        "excludeSuspended": exclude_suspended,
        "minListDays": min_list_days,
        "assetColumns": asset_columns,
        "latestTargetWeights": latest_target_weights or None,
        "fixedTargetWeights": fixed_target_weights or None,
        "riskFreeRate": risk_free_rate,
        "annFactor": ann_factor,
        "portfolioMethods": portfolio_methods,
    }

    # Extract historical OOS benchmark snapshot
    bench_sources: list[Mapping[str, Any]] = []
    for cand in (extra.get("oosBenchmarkSnapshot"), extra.get("benchmarkSnapshot"), oos_metrics, extra):
        if isinstance(cand, Mapping):
            bench_sources.append(cand)

    benchmark_snapshot = {
        "backtestOosCagr": _clean_float(
            _first_present(bench_sources, ("backtestOosCagr", "oosCagr", "cagr", "annualizedReturn")),
            6,
        ),
        "backtestOosSharpe": _clean_float(
            _first_present(bench_sources, ("backtestOosSharpe", "oosSharpe", "sharpe", "netSharpe", "lsSharpe")),
            6,
        ),
        "backtestOosAnnVol": _clean_float(
            _first_present(bench_sources, ("backtestOosAnnVol", "oosAnnVol", "annVol", "volatility")),
            6,
        ),
        "backtestMeanRankIc": _clean_float(
            _first_present(bench_sources, ("backtestMeanRankIc", "meanRankIc", "rankIcMean", "icMean")),
            6,
        ),
    }

    return market, strategy_config, benchmark_snapshot


def _build_rebalance_orders(
    holdings: Mapping[str, Mapping[str, Any]],
    nav: float,
    target_weights: Mapping[str, float],
    *,
    locked_sells: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    nav_base = float(nav) if nav > 1e-12 else 0.0
    locked_map: dict[str, dict[str, Any]] = {}
    for item in locked_sells or []:
        sym = str(item.get("symbol") or "").strip().upper()
        if sym:
            locked_map[sym] = item

    symbols = sorted(set(holdings.keys()) | set(target_weights.keys()) | set(locked_map.keys()))
    orders: list[dict[str, Any]] = []
    for sym in symbols:
        h = holdings.get(sym)
        curr_val = float(h["marketValue"]) if (h and h.get("marketValue") is not None) else 0.0
        curr_w = (curr_val / nav_base) if nav_base > 1e-12 else 0.0
        tgt_w = float(target_weights.get(sym, 0.0))

        is_locked_carryover = False
        if sym in locked_map and h is not None and float(h.get("shares", 0.0)) > 1e-12:
            locked_target_shares = max(0.0, float(locked_map[sym].get("targetShares", 0.0)))
            last_close = float(h.get("lastClose", 0.0))
            locked_tgt_w = ((locked_target_shares * last_close) / nav_base) if nav_base > 1e-12 else 0.0
            if locked_tgt_w < curr_w - 1e-6:
                tgt_w = min(tgt_w, locked_tgt_w)
                is_locked_carryover = True

        delta_w = tgt_w - curr_w
        if delta_w > 1e-6:
            action = "BUY"
        elif delta_w < -1e-6:
            action = "SELL"
        else:
            action = "HOLD"

        est_notional = abs(delta_w) * nav_base
        order: dict[str, Any] = {
            "symbol": sym,
            "action": action,
            "currentWeight": _clean_float(curr_w, 6) or 0.0,
            "targetWeight": _clean_float(tgt_w, 6) or 0.0,
            "deltaWeight": _clean_float(delta_w, 6) or 0.0,
            "estimatedNotional": _clean_float(est_notional, 2) or 0.0,
        }
        if is_locked_carryover:
            order["lockedSellCarryover"] = True
        orders.append(order)
    return orders


def _compute_drift_and_alert(
    rets: list[float],
    cumulative_return: float,
    benchmark_snapshot: Mapping[str, Any],
    *,
    ann_factor: float = 252.0,
    risk_free_rate: float = 0.02,
) -> tuple[dict[str, Any], bool]:
    n_days = len(rets)
    bt_cagr = _clean_float(benchmark_snapshot.get("backtestOosCagr"), 6)
    bt_sharpe = _clean_float(benchmark_snapshot.get("backtestOosSharpe"), 6)
    bt_ann_vol = _clean_float(benchmark_snapshot.get("backtestOosAnnVol"), 6)
    bt_rank_ic = _clean_float(benchmark_snapshot.get("backtestMeanRankIc"), 6)

    if n_days == 0:
        drift = {
            "tradingDays": 0,
            "liveCagr": None,
            "liveAnnVol": None,
            "liveSharpe": None,
            "liveMaxDrawdown": 0.0,
            "liveCumulativeReturn": 0.0,
            "backtestOosCagr": bt_cagr,
            "backtestOosSharpe": bt_sharpe,
            "backtestOosAnnVol": bt_ann_vol,
            "backtestMeanRankIc": bt_rank_ic,
            "cagrDrift": None,
            "sharpeDrift": None,
            "rolling20dWindow": 0,
            "rolling20dSharpe": None,
            "rolling20dReturn": None,
            "alphaDecayAlert": False,
            "alertReasons": [],
        }
        return drift, False

    perf = compute_performance_metrics(rets, ann_factor=ann_factor, risk_free_rate=risk_free_rate)
    live_cagr = perf["cagr"]
    live_ann_vol = perf["annVol"]
    live_sharpe = perf["sharpe"]
    live_max_dd = perf["maxDrawdown"]

    cagr_drift = _clean_float(live_cagr - bt_cagr, 6) if (live_cagr is not None and bt_cagr is not None) else None
    sharpe_drift = _clean_float(live_sharpe - bt_sharpe, 6) if (live_sharpe is not None and bt_sharpe is not None) else None

    window_len = min(20, n_days)
    window_rets = rets[-window_len:]
    roll_perf = compute_performance_metrics(window_rets, ann_factor=ann_factor, risk_free_rate=risk_free_rate)
    rolling_20d_sharpe = roll_perf["sharpe"]
    rolling_20d_return = roll_perf["totalReturn"]

    alert_reasons: list[str] = []
    if n_days >= 20 and rolling_20d_sharpe is not None:
        if rolling_20d_sharpe < 0.0:
            alert_reasons.append("rolling_20d_sharpe_negative")
        if bt_sharpe is not None and bt_sharpe > 0.5 and rolling_20d_sharpe < 0.5 * bt_sharpe:
            alert_reasons.append("rolling_20d_sharpe_below_half_backtest")
    if n_days >= 5 and cumulative_return < -0.05 and sharpe_drift is not None and sharpe_drift < -1.0:
        alert_reasons.append("early_drawdown_and_sharpe_drift")

    alpha_decay_alert = len(alert_reasons) > 0
    drift = {
        "tradingDays": n_days,
        "liveCagr": live_cagr,
        "liveAnnVol": live_ann_vol,
        "liveSharpe": live_sharpe,
        "liveMaxDrawdown": live_max_dd,
        "liveCumulativeReturn": _clean_float(cumulative_return, 6),
        "backtestOosCagr": bt_cagr,
        "backtestOosSharpe": bt_sharpe,
        "backtestOosAnnVol": bt_ann_vol,
        "backtestMeanRankIc": bt_rank_ic,
        "cagrDrift": cagr_drift,
        "sharpeDrift": sharpe_drift,
        "rolling20dWindow": window_len,
        "rolling20dSharpe": rolling_20d_sharpe,
        "rolling20dReturn": rolling_20d_return,
        "alphaDecayAlert": alpha_decay_alert,
        "alertReasons": alert_reasons,
    }
    return drift, alpha_decay_alert


def _make_event_id(portfolio_id: str, trade_date: str, seq_idx: int, symbol: str, event_type: str) -> str:
    raw = f"{portfolio_id}|{trade_date}|{seq_idx}|{symbol}|{event_type}".encode("utf-8")
    return f"pev_{hashlib.sha256(raw).hexdigest()[:20]}"


class PaperLedger:
    """Persistent post-close virtual paper trading ledger backed by DuckDB with cross-process locking."""

    def __init__(
        self,
        root: str | Path | None = None,
        db_path: str | Path | None = None,
        registry: Any | None = None,
        lake_store: LakeStore | None = None,
    ) -> None:
        self.root = resolve_paper_lake_root(root)
        if db_path is not None:
            self.db_path = Path(db_path).expanduser().resolve()
            self.paper_dir = self.db_path.parent
        else:
            self.paper_dir = self.root / "paper"
            self.db_path = self.paper_dir / "paper_ledger.duckdb"
        self.lock_path = self.paper_dir / ".paper.lock"
        self._registry = registry
        self._lake_store = lake_store
        with _LOCKS_GUARD:
            self._thread_lock = _LOCKS.setdefault(str(self.db_path), threading.RLock())

    def _get_registry(self) -> Any:
        if self._registry is not None:
            return self._registry
        try:
            from ..registry.experiments import ExperimentRegistry
        except ImportError as exc:
            raise QuantEngineError(
                QUANT_LAKE_UNAVAILABLE,
                "实验注册表模块 quant_engine.registry.experiments 不可用。",
                status_code=503,
            ) from exc
        return ExperimentRegistry(root=self.root)

    def _get_lake_store(self) -> LakeStore:
        if self._lake_store is not None:
            return self._lake_store
        return LakeStore(self.root)

    @contextlib.contextmanager
    def _locked(self) -> Iterator[None]:
        key = str(self.lock_path)
        depths: dict[str, int] = getattr(_THREAD_LOCK_STATE, "depths", None)  # type: ignore[assignment]
        if depths is None:
            depths = {}
            _THREAD_LOCK_STATE.depths = depths

        with self._thread_lock:
            current_depth = depths.get(key, 0)
            if current_depth > 0:
                depths[key] = current_depth + 1
                try:
                    yield
                finally:
                    depths[key] -= 1
                return

            try:
                self.paper_dir.mkdir(parents=True, exist_ok=True)
            except OSError:
                raise QuantEngineError(QUANT_LAKE_UNAVAILABLE, "模拟盘账本目录不可写。", status_code=503) from None

            try:
                import fcntl

                with self.lock_path.open("a+b") as lock_file:
                    fcntl.flock(lock_file, fcntl.LOCK_EX)
                    depths[key] = 1
                    try:
                        yield
                    finally:
                        depths[key] = 0
                        fcntl.flock(lock_file, fcntl.LOCK_UN)
            except QuantEngineError:
                raise
            except OSError:
                raise QuantEngineError(QUANT_LAKE_UNAVAILABLE, "模拟盘账本跨进程锁不可用。", status_code=503) from None

    @staticmethod
    def _ensure_schema(con: duckdb.DuckDBPyConnection) -> None:
        con.execute(
            """
            CREATE TABLE IF NOT EXISTS paper_portfolios (
                portfolio_id VARCHAR PRIMARY KEY,
                project_id VARCHAR NOT NULL,
                experiment_id VARCHAR NOT NULL,
                market VARCHAR NOT NULL,
                status VARCHAR NOT NULL,
                initial_capital DOUBLE NOT NULL,
                cash DOUBLE NOT NULL,
                nav DOUBLE NOT NULL,
                last_as_of_date VARCHAR,
                config_json VARCHAR NOT NULL,
                benchmark_snapshot_json VARCHAR NOT NULL,
                holdings_json VARCHAR NOT NULL,
                pending_targets_json VARCHAR NOT NULL,
                locked_sells_json VARCHAR NOT NULL,
                created_at VARCHAR NOT NULL,
                updated_at VARCHAR NOT NULL
            )
            """
        )
        con.execute(
            """
            CREATE TABLE IF NOT EXISTS paper_nav_history (
                portfolio_id VARCHAR NOT NULL,
                trade_date VARCHAR NOT NULL,
                nav DOUBLE NOT NULL,
                cash DOUBLE NOT NULL,
                holdings_value DOUBLE NOT NULL,
                daily_return DOUBLE NOT NULL,
                cumulative_return DOUBLE NOT NULL,
                turnover DOUBLE NOT NULL,
                total_cost DOUBLE NOT NULL,
                live_vs_backtest_drift_json VARCHAR NOT NULL,
                alpha_decay_alert BOOLEAN NOT NULL,
                holdings_json VARCHAR,
                locked_sells_json VARCHAR,
                pending_targets_json VARCHAR,
                reconciliation_diff DOUBLE,
                PRIMARY KEY (portfolio_id, trade_date)
            )
            """
        )
        # Forward-compatible migration for existing DuckDB ledgers created before snapshot columns existed.
        for col_def in (
            "holdings_json VARCHAR",
            "locked_sells_json VARCHAR",
            "pending_targets_json VARCHAR",
            "reconciliation_diff DOUBLE",
        ):
            con.execute(f"ALTER TABLE paper_nav_history ADD COLUMN IF NOT EXISTS {col_def}")
        con.execute(
            """
            CREATE TABLE IF NOT EXISTS paper_events (
                event_id VARCHAR PRIMARY KEY,
                portfolio_id VARCHAR NOT NULL,
                trade_date VARCHAR NOT NULL,
                symbol VARCHAR NOT NULL,
                event_type VARCHAR NOT NULL,
                shares DOUBLE NOT NULL,
                price DOUBLE,
                notional DOUBLE NOT NULL,
                commission DOUBLE NOT NULL,
                stamp_duty DOUBLE NOT NULL,
                total_cost DOUBLE NOT NULL,
                reason VARCHAR,
                created_at VARCHAR NOT NULL
            )
            """
        )

    @contextlib.contextmanager
    def _connect(self) -> Iterator[duckdb.DuckDBPyConnection]:
        with self._locked():
            con = duckdb.connect(str(self.db_path))
            try:
                self._ensure_schema(con)
                yield con
            finally:
                con.close()

    @staticmethod
    def _row_to_portfolio(row: tuple[Any, ...]) -> dict[str, Any]:
        holdings_raw = _json_loads(row[11], {})
        holdings = holdings_raw if isinstance(holdings_raw, dict) else {}
        pending_raw = _json_loads(row[12], {})
        pending = pending_raw if isinstance(pending_raw, dict) else {}
        locked_raw = _json_loads(row[13], [])
        locked = locked_raw if isinstance(locked_raw, list) else []
        return {
            "portfolioId": str(row[0]),
            "projectId": str(row[1]),
            "experimentId": str(row[2]),
            "market": str(row[3]),
            "status": str(row[4]),
            "initialCapital": float(row[5]),
            "cash": float(row[6]),
            "nav": float(row[7]),
            "lastAsOfDate": str(row[8]) if row[8] is not None else None,
            "config": _json_loads(row[9], {}),
            "benchmarkSnapshot": _json_loads(row[10], {}),
            "holdings": holdings,
            "pendingTargets": pending,
            "lockedSells": locked,
            "createdAt": str(row[14]),
            "updatedAt": str(row[15]),
        }

    def _load_portfolio(self, con: duckdb.DuckDBPyConnection, project_id: str, portfolio_id: str) -> dict[str, Any]:
        row = con.execute(
            """
            SELECT portfolio_id, project_id, experiment_id, market, status,
                   initial_capital, cash, nav, last_as_of_date,
                   config_json, benchmark_snapshot_json, holdings_json,
                   pending_targets_json, locked_sells_json, created_at, updated_at
            FROM paper_portfolios
            WHERE portfolio_id = ?
            """,
            [portfolio_id],
        ).fetchone()
        if row is None:
            raise QuantEngineError(
                INVALID_QUANT_PARAMS,
                "模拟盘组合不存在。",
                {"portfolioId": portfolio_id},
                status_code=404,
            )
        portfolio = self._row_to_portfolio(row)
        if portfolio["projectId"] != project_id:
            raise QuantEngineError(
                QUANT_CRITIC_REJECTED,
                "禁止跨项目访问或操作模拟盘组合。",
                {"portfolioId": portfolio_id},
                status_code=403,
            )
        return portfolio

    @staticmethod
    def _load_nav_history(
        con: duckdb.DuckDBPyConnection,
        portfolio_id: str,
        *,
        up_to_date: str | None = None,
    ) -> list[dict[str, Any]]:
        if up_to_date is not None:
            rows = con.execute(
                """
                SELECT trade_date, nav, cash, holdings_value, daily_return,
                       cumulative_return, turnover, total_cost,
                       live_vs_backtest_drift_json, alpha_decay_alert
                FROM paper_nav_history
                WHERE portfolio_id = ? AND trade_date <= ?
                ORDER BY trade_date ASC
                """,
                [portfolio_id, up_to_date],
            ).fetchall()
        else:
            rows = con.execute(
                """
                SELECT trade_date, nav, cash, holdings_value, daily_return,
                       cumulative_return, turnover, total_cost,
                       live_vs_backtest_drift_json, alpha_decay_alert
                FROM paper_nav_history
                WHERE portfolio_id = ?
                ORDER BY trade_date ASC
                """,
                [portfolio_id],
            ).fetchall()
        out: list[dict[str, Any]] = []
        for r in rows:
            out.append(
                {
                    "tradeDate": str(r[0]),
                    "nav": float(r[1]),
                    "cash": float(r[2]),
                    "holdingsValue": float(r[3]),
                    "dailyReturn": float(r[4]),
                    "cumulativeReturn": float(r[5]),
                    "turnover": float(r[6]),
                    "totalCost": float(r[7]),
                    "liveVsBacktestDrift": _json_loads(r[8], {}),
                    "alphaDecayAlert": bool(r[9]),
                }
            )
        return out

    @staticmethod
    def _load_events(
        con: duckdb.DuckDBPyConnection,
        portfolio_id: str,
        *,
        trade_date: str | None = None,
    ) -> list[dict[str, Any]]:
        if trade_date is not None:
            rows = con.execute(
                """
                SELECT event_id, portfolio_id, trade_date, symbol, event_type,
                       shares, price, notional, commission, stamp_duty,
                       total_cost, reason, created_at
                FROM paper_events
                WHERE portfolio_id = ? AND trade_date = ?
                ORDER BY created_at ASC, event_id ASC
                """,
                [portfolio_id, trade_date],
            ).fetchall()
        else:
            rows = con.execute(
                """
                SELECT event_id, portfolio_id, trade_date, symbol, event_type,
                       shares, price, notional, commission, stamp_duty,
                       total_cost, reason, created_at
                FROM paper_events
                WHERE portfolio_id = ?
                ORDER BY trade_date ASC, created_at ASC, event_id ASC
                """,
                [portfolio_id],
            ).fetchall()
        out: list[dict[str, Any]] = []
        for r in rows:
            out.append(
                {
                    "eventId": str(r[0]),
                    "portfolioId": str(r[1]),
                    "tradeDate": str(r[2]),
                    "symbol": str(r[3]),
                    "eventType": str(r[4]),
                    "shares": float(r[5]),
                    "price": float(r[6]) if r[6] is not None else None,
                    "notional": float(r[7]),
                    "commission": float(r[8]),
                    "stampDuty": float(r[9]),
                    "totalCost": float(r[10]),
                    "reason": str(r[11]) if r[11] is not None else None,
                    "createdAt": str(r[12]),
                }
            )
        return out

    def _compute_pit_target_weights(
        self,
        market: str,
        config: Mapping[str, Any],
        *,
        as_of_date: str | None,
        daily_df: pl.DataFrame | None = None,
    ) -> tuple[str, dict[str, float]]:
        """Compute strictly causal target weights using ONLY PIT lake data <= as_of_date."""
        store = self._get_lake_store()
        if market == "cn_a":
            return self._compute_cn_pit_weights(store, config, as_of_date=as_of_date, daily_df=daily_df)
        return self._compute_etf_pit_weights(store, config, as_of_date=as_of_date, daily_df=daily_df)

    def _compute_cn_pit_weights(
        self,
        store: LakeStore,
        config: Mapping[str, Any],
        *,
        as_of_date: str | None,
        daily_df: pl.DataFrame | None = None,
    ) -> tuple[str, dict[str, float]]:
        daily = daily_df if daily_df is not None else store.read_table("cn_equity_daily")
        if as_of_date is not None:
            cutoff = dt.date.fromisoformat(as_of_date)
            daily = daily.filter(pl.col("trade_date") <= cutoff)

        universe = config.get("universe") if isinstance(config.get("universe"), Mapping) else {}
        pool = str(universe.get("pool") or "").strip().lower() or None
        raw_symbols = universe.get("symbols")
        if isinstance(raw_symbols, list) and raw_symbols:
            sym_set = [str(s).strip().upper() for s in raw_symbols if isinstance(s, str) and s.strip()]
            if sym_set:
                daily = daily.filter(pl.col("symbol").is_in(sym_set))

        if daily.is_empty():
            raise QuantEngineError(
                QUANT_UNIVERSE_EMPTY,
                "指定日期及之前 A 股数据湖无可用行情数据。",
                {"market": "cn_a", "asOfDate": as_of_date},
                status_code=400,
            )

        max_date = daily["trade_date"].max()
        assert isinstance(max_date, dt.date)
        eff_date_str = max_date.isoformat()
        daily = daily.filter(pl.col("trade_date") <= max_date)

        # Optional PIT financial ASOF JOIN (strictly ann_date <= max_date & ann_date <= trade_date)
        financial_df: pl.DataFrame | None = None
        try:
            fin_all = store.read_table("cn_financial_pit")
            financial_df = fin_all.filter(pl.col("ann_date") <= max_date)
        except QuantEngineError as exc:
            if exc.code != QUANT_LAKE_UNAVAILABLE:
                raise
            financial_df = None

        members_df: pl.DataFrame | None = None
        if pool in _CN_INDEX_POOLS:
            members_df = store.read_table("cn_index_members")

        with duckdb.connect() as con:
            con.register("daily", daily.to_arrow())
            if members_df is not None:
                con.register("members", members_df.to_arrow())
                in_index_sql = (
                    "EXISTS (SELECT 1 FROM members m WHERE m.index_code = ? "
                    "AND m.symbol = d.symbol AND m.in_date <= d.trade_date "
                    "AND (m.out_date IS NULL OR d.trade_date < m.out_date))"
                )
                params: list[Any] = [pool]
            else:
                in_index_sql = "TRUE"
                params = []

            if financial_df is not None:
                fin_cols = [c for c in financial_df.columns if c != "symbol"]
                overlap = set(daily.columns) & set(fin_cols)
                require(
                    not overlap,
                    QUANT_PIT_VIOLATION,
                    "日行情表不得携带未按公告日对齐的财务列。",
                    {"columns": sorted(overlap)},
                )
                con.register("financial", financial_df.to_arrow())
                select_fin = ", ".join(f"f.{_quote_sql_ident(c)}" for c in fin_cols)
                sql = f"""
                    WITH f AS (
                        SELECT * FROM financial
                        QUALIFY row_number() OVER (PARTITION BY symbol, ann_date ORDER BY report_period DESC) = 1
                    )
                    SELECT d.*, d.open * d.adj_factor AS adj_open, d.close * d.adj_factor AS adj_close,
                           ({in_index_sql}) AS in_index, {select_fin}
                    FROM daily d ASOF LEFT JOIN f
                    ON d.symbol = f.symbol AND d.trade_date >= f.ann_date
                    ORDER BY d.symbol, d.trade_date
                """
            else:
                sql = f"""
                    SELECT d.*, d.open * d.adj_factor AS adj_open, d.close * d.adj_factor AS adj_close,
                           ({in_index_sql}) AS in_index
                    FROM daily d
                    ORDER BY d.symbol, d.trade_date
                """
            panel = con.execute(sql, params).pl()

        # Strictly causal index retention: drop symbols that have never entered the index up to trade_date
        # so non-constituents never pollute cross-sectional DSL operators (cs_rank / cs_zscore / cs_neutralize).
        if pool in _CN_INDEX_POOLS and not panel.is_empty():
            panel = (
                panel.with_columns(pl.col("in_index").fill_null(False).cum_max().over("symbol").alias("_seen_in_index"))
                .filter(pl.col("_seen_in_index"))
                .drop("_seen_in_index")
            )
            if panel.is_empty():
                return eff_date_str, {}

        panel = panel.with_columns(pl.col("trade_date").cast(pl.String).alias("date"))
        dsl_items = _normalize_dsl_items(config.get("dslExpressions"))
        if dsl_items:
            group_col = "industry_sw1" if "industry_sw1" in panel.columns else None
            panel = evaluate_dsl_expressions(
                panel,
                dsl_items,
                date_col="date",
                symbol_col="symbol",
                group_col=group_col,
            )

        cs = panel.filter(pl.col("date") == eff_date_str)
        exclude_st = bool(config.get("excludeSt", True))
        exclude_suspended = bool(config.get("excludeSuspended", True))
        min_list_days = int(config.get("minListDays", 60))

        elig_expr = pl.col("in_index").fill_null(False)
        if exclude_st:
            elig_expr = elig_expr & (~pl.col("is_st"))
        if exclude_suspended:
            elig_expr = elig_expr & (~pl.col("is_suspended"))
        if min_list_days > 0:
            elig_expr = elig_expr & (pl.col("list_days") >= min_list_days)
        cs = cs.filter(elig_expr)

        if cs.is_empty():
            return eff_date_str, {}

        eligible_syms = set(cs["symbol"].to_list())
        fixed_weights = config.get("fixedTargetWeights")
        if isinstance(fixed_weights, Mapping) and fixed_weights:
            return eff_date_str, _normalize_weights(fixed_weights, allowed_symbols=eligible_syms)

        score_column = config.get("scoreColumn")
        dsl_names = [item["name"] for item in dsl_items]
        factor_cols_cfg = config.get("factorColumns") or []
        candidate_cols: list[str] = []
        seen_cols: set[str] = set()
        for col in [*dsl_names, *factor_cols_cfg]:
            if isinstance(col, str) and col in cs.columns and col not in seen_cols:
                candidate_cols.append(col)
                seen_cols.add(col)

        scores: dict[str, float] = {}
        syms_list = cs["symbol"].to_list()
        if isinstance(score_column, str) and score_column in cs.columns:
            vals = cs[score_column].cast(pl.Float64).to_list()
            for sym, val in zip(syms_list, vals):
                f = _clean_float(val)
                if f is not None:
                    scores[sym] = f
        elif len(candidate_cols) == 1:
            vals = cs[candidate_cols[0]].cast(pl.Float64).to_list()
            for sym, val in zip(syms_list, vals):
                f = _clean_float(val)
                if f is not None:
                    scores[sym] = f
        elif len(candidate_cols) > 1:
            # Deterministic equal-weight cross-sectional z-score composite on <= as_of_date
            mat = np.full((len(syms_list), len(candidate_cols)), np.nan, dtype=np.float64)
            for j, col in enumerate(candidate_cols):
                arr = np.asarray(
                    [np.nan if v is None else float(v) for v in cs[col].cast(pl.Float64).to_list()],
                    dtype=np.float64,
                )
                fin = np.isfinite(arr)
                if int(fin.sum()) >= 2:
                    mu = float(np.mean(arr[fin]))
                    sd = float(np.std(arr[fin], ddof=1))
                    if sd > 1e-12:
                        mat[fin, j] = (arr[fin] - mu) / sd
                    else:
                        mat[fin, j] = 0.0
                elif int(fin.sum()) == 1:
                    mat[fin, j] = 0.0
            for i, sym in enumerate(syms_list):
                row_vals = mat[i]
                fin = np.isfinite(row_vals)
                if np.any(fin):
                    scores[sym] = float(np.mean(row_vals[fin]))
        else:
            latest_weights = config.get("latestTargetWeights")
            if isinstance(latest_weights, Mapping) and latest_weights:
                norm_w = _normalize_weights(latest_weights, allowed_symbols=eligible_syms)
                if norm_w:
                    return eff_date_str, norm_w
            for fallback_col in ("score", "roe_ttm", "ep_ttm", "bp"):
                if fallback_col in cs.columns:
                    vals = cs[fallback_col].cast(pl.Float64).to_list()
                    for sym, val in zip(syms_list, vals):
                        f = _clean_float(val)
                        if f is not None:
                            scores[sym] = f
                    if scores:
                        break

        top_k = max(1, int(config.get("topK", 30)))
        weighting = str(config.get("weighting") or "equal").strip()

        if not scores:
            ranked_syms = sorted(eligible_syms)[:top_k]
            w_val = 1.0 / float(len(ranked_syms))
            return eff_date_str, {sym: w_val for sym in ranked_syms}

        ranked_pairs = sorted(scores.items(), key=lambda kv: (-kv[1], kv[0]))[:top_k]
        if weighting == "score_weighted" and len(ranked_pairs) > 1:
            min_s = min(s for _, s in ranked_pairs)
            shifted = [(sym, s - min_s + 1e-4) for sym, s in ranked_pairs]
            denom = sum(v for _, v in shifted)
            if denom > 1e-12:
                return eff_date_str, {sym: float(v / denom) for sym, v in sorted(shifted, key=lambda kv: kv[0])}
        w_eq = 1.0 / float(len(ranked_pairs))
        return eff_date_str, {sym: w_eq for sym in sorted(sym for sym, _ in ranked_pairs)}

    def _compute_etf_pit_weights(
        self,
        store: LakeStore,
        config: Mapping[str, Any],
        *,
        as_of_date: str | None,
        daily_df: pl.DataFrame | None = None,
    ) -> tuple[str, dict[str, float]]:
        daily = daily_df if daily_df is not None else store.read_table("us_etf_daily")
        if as_of_date is not None:
            cutoff = dt.date.fromisoformat(as_of_date)
            daily = daily.filter(pl.col("date") <= cutoff)

        universe = config.get("universe") if isinstance(config.get("universe"), Mapping) else {}
        pool = str(universe.get("pool") or "").strip().lower() or None
        raw_symbols = universe.get("symbols") or config.get("assetColumns")
        if isinstance(raw_symbols, list) and raw_symbols:
            sym_set = [str(s).strip().upper() for s in raw_symbols if isinstance(s, str) and s.strip()]
            if sym_set:
                daily = daily.filter(pl.col("symbol").is_in(sym_set))
        elif pool == "us_core_etf":
            daily = daily.filter(pl.col("symbol").is_in(US_CORE_ETFS))

        if daily.is_empty():
            raise QuantEngineError(
                QUANT_UNIVERSE_EMPTY,
                "指定日期及之前 ETF 数据湖无可用行情数据。",
                {"market": str(config.get("market") or "us_etf"), "asOfDate": as_of_date},
                status_code=400,
            )

        max_date = daily["date"].max()
        assert isinstance(max_date, dt.date)
        eff_date_str = max_date.isoformat()
        daily = daily.filter(pl.col("date") <= max_date)

        cs = daily.filter((pl.col("date") == max_date) & pl.col("adj_close").is_finite() & (pl.col("adj_close") > 0.0))
        if cs.is_empty():
            return eff_date_str, {}

        eligible_syms = sorted(set(cs["symbol"].to_list()))
        eligible_set = set(eligible_syms)

        for key in ("fixedTargetWeights", "latestTargetWeights"):
            raw_w = config.get(key)
            if isinstance(raw_w, Mapping) and raw_w:
                norm_w = _normalize_weights(raw_w, allowed_symbols=eligible_set)
                if norm_w:
                    return eff_date_str, norm_w

        # Deterministic inverse-volatility weighting if risk-based method configured and >= 5 trailing returns exist
        methods = config.get("portfolioMethods")
        use_inv_vol = False
        if isinstance(methods, str) and methods in {"risk_parity", "min_variance", "hrp", "inv_vol"}:
            use_inv_vol = True
        elif isinstance(methods, list) and any(m in {"risk_parity", "min_variance", "hrp", "inv_vol"} for m in methods):
            use_inv_vol = True

        if use_inv_vol and len(eligible_syms) >= 2:
            inv_vols: dict[str, float] = {}
            for sym in eligible_syms:
                closes = (
                    daily.filter(pl.col("symbol") == sym)
                    .sort("date")["adj_close"]
                    .to_numpy()
                )
                if closes.size >= 6:
                    tail = closes[-21:]
                    rets = tail[1:] / tail[:-1] - 1.0
                    rets = rets[np.isfinite(rets)]
                    if rets.size >= 5:
                        sd = float(np.std(rets, ddof=1))
                        if sd > 1e-8:
                            inv_vols[sym] = 1.0 / sd
            if len(inv_vols) == len(eligible_syms):
                tot = sum(inv_vols.values())
                if tot > 1e-12:
                    return eff_date_str, {sym: float(inv_vols[sym] / tot) for sym in eligible_syms}

        w_eq = 1.0 / float(len(eligible_syms))
        return eff_date_str, {sym: w_eq for sym in eligible_syms}

    def _extract_day_bars(
        self,
        market: str,
        daily_pit: pl.DataFrame,
        as_of_date: str,
    ) -> dict[str, dict[str, Any]]:
        date_col = "trade_date" if market == "cn_a" else "date"
        target_d = dt.date.fromisoformat(as_of_date)
        day_df = daily_pit.filter(pl.col(date_col) == target_d)
        if day_df.is_empty():
            raise QuantEngineError(
                QUANT_UNIVERSE_EMPTY,
                f"数据湖中缺少 {as_of_date} 当日行情数据，无法执行盘后更新。",
                {"market": market, "asOfDate": as_of_date},
                status_code=400,
            )

        bars: dict[str, dict[str, Any]] = {}
        for row in day_df.to_dicts():
            sym = str(row["symbol"]).strip().upper()
            if market == "cn_a":
                raw_open = float(row["open"])
                raw_close = float(row["close"])
                adj_factor = float(row["adj_factor"])
                bars[sym] = {
                    "symbol": sym,
                    "raw_open": raw_open,
                    "raw_close": raw_close,
                    "adj_factor": adj_factor,
                    "exec_open": raw_open * adj_factor,
                    "close_mark": raw_close * adj_factor,
                    "limit_up": float(row["limit_up"]),
                    "limit_down": float(row["limit_down"]),
                    "is_suspended": bool(row["is_suspended"]),
                    "is_st": bool(row["is_st"]),
                    "list_days": int(row["list_days"]),
                }
            else:
                adj_open = float(row["adj_open"])
                adj_close = float(row["adj_close"])
                bars[sym] = {
                    "symbol": sym,
                    "raw_open": adj_open,
                    "raw_close": adj_close,
                    "adj_factor": 1.0,
                    "exec_open": adj_open,
                    "close_mark": adj_close,
                    "limit_up": math.inf,
                    "limit_down": -math.inf,
                    "is_suspended": False,
                    "is_st": False,
                    "list_days": 9999,
                }
        return bars

    def promote(
        self,
        project_id: str,
        experiment_id: str,
        *,
        initial_capital: float = 1_000_000.0,
        portfolio_id: str | None = None,
        as_of_date: str | None = None,
    ) -> dict[str, Any]:
        """Promote a quant-critic approved/waived experiment into a virtual post-close paper portfolio."""
        proj = _validate_non_empty_id(project_id, "projectId")
        exp_id = _validate_non_empty_id(experiment_id, "experimentId")
        cap = _clean_float(initial_capital)
        require(
            cap is not None and cap > 0.0,
            INVALID_QUANT_PARAMS,
            "initialCapital 必须为有限正数。",
            {"initialCapital": initial_capital},
        )
        assert cap is not None

        if portfolio_id is not None:
            pf_id = _validate_non_empty_id(portfolio_id, "portfolioId")
            require(
                bool(_PORTFOLIO_ID_RE.match(pf_id)),
                INVALID_QUANT_PARAMS,
                "portfolioId 格式无效。",
                {"portfolioId": pf_id},
            )
        else:
            pf_id = f"pf_{uuid.uuid4().hex[:16]}"

        eff_promote_date = _validate_iso_date(as_of_date, "asOfDate") if as_of_date is not None else None

        # Fetch experiment outside paper lock to prevent any cross-lock ordering issues.
        exp = self._get_registry().get_experiment(proj, exp_id)
        if not isinstance(exp, Mapping):
            raise QuantEngineError(
                INVALID_QUANT_PARAMS,
                "实验记录不存在。",
                {"experimentId": exp_id},
                status_code=404,
            )
        exp_proj = exp.get("projectId")
        if exp_proj is not None and str(exp_proj) != proj:
            raise QuantEngineError(
                QUANT_CRITIC_REJECTED,
                "禁止跨项目晋升实验至模拟盘。",
                {"experimentId": exp_id},
                status_code=403,
            )

        review_status_raw = exp.get("reviewStatus")
        review_status = str(review_status_raw or "pending").strip().lower()
        if review_status not in {"approved", "waived"}:
            raise QuantEngineError(
                QUANT_CRITIC_REJECTED,
                "仅允许已通过 quant-critic 红队审查（approved/waived）的实验晋升至模拟盘。",
                {
                    "experimentId": exp_id,
                    "reviewStatus": review_status_raw if review_status_raw is not None else "pending",
                    "triggeredRules": list(exp.get("triggeredRules") or []),
                },
                status_code=409,
            )

        # Defense-in-depth fail-closed verification of critic evidence / structured waiver before promotion.
        precheck = exp.get("criticPrecheck") if isinstance(exp.get("criticPrecheck"), Mapping) else {}
        precheck_checks = precheck.get("checks") if isinstance(precheck.get("checks"), Mapping) else {}
        if review_status == "approved":
            blocking = list(precheck.get("blockingRules") or [])
            if not blocking:
                for rname, chk in precheck_checks.items():
                    if not isinstance(chk, Mapping):
                        blocking.append(str(rname))
                        continue
                    st = chk.get("status")
                    if st is not None:
                        if st not in {"passed", "not_applicable"}:
                            blocking.append(str(rname))
                    elif chk.get("triggered") or not chk.get("evaluated"):
                        blocking.append(str(rname))
            if precheck.get("passed") is not True or len(precheck_checks) < 5 or blocking:
                raise QuantEngineError(
                    QUANT_CRITIC_REJECTED,
                    "实验缺少完整的 fail-closed 红队审查证据或仍存在阻断规则，拒绝晋升至模拟盘。",
                    {
                        "experimentId": exp_id,
                        "reviewStatus": review_status,
                        "blockingRules": sorted(set(blocking)),
                    },
                    status_code=409,
                )
        elif review_status == "waived":
            from ..registry.experiments import validate_waiver_payload

            waiver_obj = exp.get("waiver")
            if waiver_obj is None and isinstance(exp.get("extra"), Mapping):
                waiver_obj = exp["extra"].get("waiver")
            blocking = list(precheck.get("blockingRules") or exp.get("triggeredRules") or [])
            try:
                validate_waiver_payload(
                    waiver_obj,
                    required_rules=blocking,
                    require_not_expired=True,
                )
            except QuantEngineError as exc:
                raise QuantEngineError(
                    QUANT_CRITIC_REJECTED,
                    f"实验风险豁免无效或已过期，拒绝晋升至模拟盘：{exc.message}",
                    {"experimentId": exp_id, "reviewStatus": review_status, **exc.details},
                    status_code=409,
                ) from None

        market, strategy_config, benchmark_snapshot = _extract_strategy_and_benchmark(exp)

        pending_targets: dict[str, Any] = {}
        if eff_promote_date is not None:
            try:
                sig_date, target_weights = self._compute_pit_target_weights(
                    market,
                    strategy_config,
                    as_of_date=eff_promote_date,
                )
                if target_weights:
                    orders = _build_rebalance_orders({}, cap, target_weights)
                    pending_targets = {
                        "asOfDate": sig_date,
                        "pitCutoffDate": sig_date,
                        "targetWeights": target_weights,
                        "rebalanceOrders": orders,
                    }
            except QuantEngineError as exc:
                if exc.code not in {QUANT_LAKE_UNAVAILABLE, QUANT_UNIVERSE_EMPTY}:
                    raise

        if not pending_targets:
            initial_weights = strategy_config.get("fixedTargetWeights") or strategy_config.get("latestTargetWeights")
            if isinstance(initial_weights, Mapping) and initial_weights:
                norm_w = _normalize_weights(initial_weights)
                if norm_w:
                    orders = _build_rebalance_orders({}, cap, norm_w)
                    pending_targets = {
                        "asOfDate": None,
                        "pitCutoffDate": None,
                        "targetWeights": norm_w,
                        "rebalanceOrders": orders,
                    }

        now_iso = _utc_now_iso()
        with self._connect() as con:
            exists = con.execute(
                "SELECT 1 FROM paper_portfolios WHERE portfolio_id = ?",
                [pf_id],
            ).fetchone()
            if exists is not None:
                raise QuantEngineError(
                    INVALID_QUANT_PARAMS,
                    "模拟盘组合 ID 已存在。",
                    {"portfolioId": pf_id},
                    status_code=409,
                )
            con.execute("BEGIN TRANSACTION")
            try:
                con.execute(
                    """
                    INSERT INTO paper_portfolios (
                        portfolio_id, project_id, experiment_id, market, status,
                        initial_capital, cash, nav, last_as_of_date,
                        config_json, benchmark_snapshot_json, holdings_json,
                        pending_targets_json, locked_sells_json, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    [
                        pf_id,
                        proj,
                        exp_id,
                        market,
                        "active",
                        cap,
                        cap,
                        cap,
                        None,
                        _json_dumps(strategy_config),
                        _json_dumps(benchmark_snapshot),
                        _json_dumps({}),
                        _json_dumps(pending_targets),
                        _json_dumps([]),
                        now_iso,
                        now_iso,
                    ],
                )
                con.execute("COMMIT")
            except Exception:
                con.execute("ROLLBACK")
                raise

        return {
            "portfolioId": pf_id,
            "experimentId": exp_id,
            "projectId": proj,
            "market": market,
            "status": "active",
            "initialCapital": cap,
            "cash": cap,
            "holdingsValue": 0.0,
            "nav": cap,
            "lastAsOfDate": None,
            "config": strategy_config,
            "benchmarkSnapshot": benchmark_snapshot,
            "holdings": {},
            "pendingTargets": pending_targets,
            "lockedSells": [],
            "createdAt": now_iso,
            "updatedAt": now_iso,
            "liveTradingEnabled": False,
            "disclaimer": PAPER_DISCLAIMER,
        }

    def signals(
        self,
        project_id: str,
        portfolio_id: str,
        *,
        as_of_date: str | None = None,
    ) -> dict[str, Any]:
        """Generate strictly causal PIT target weights and rebalance orders for T+1 open."""
        proj = _validate_non_empty_id(project_id, "projectId")
        pf_id = _validate_non_empty_id(portfolio_id, "portfolioId")
        req_date = _validate_iso_date(as_of_date, "asOfDate") if as_of_date is not None else None

        with self._connect() as con:
            portfolio = self._load_portfolio(con, proj, pf_id)
            eff_date, target_weights = self._compute_pit_target_weights(
                portfolio["market"],
                portfolio["config"],
                as_of_date=req_date,
            )
            rebalance_orders = _build_rebalance_orders(
                portfolio["holdings"],
                portfolio["nav"],
                target_weights,
                locked_sells=portfolio["lockedSells"],
            )
            pending_payload = {
                "asOfDate": eff_date,
                "pitCutoffDate": eff_date,
                "targetWeights": target_weights,
                "rebalanceOrders": rebalance_orders,
            }
            last_as_of = portfolio["lastAsOfDate"]
            existing_pending = portfolio["pendingTargets"] if isinstance(portfolio["pendingTargets"], Mapping) else {}
            existing_pending_date_raw = existing_pending.get("asOfDate")
            existing_pending_date = (
                str(existing_pending_date_raw).strip()
                if isinstance(existing_pending_date_raw, str) and existing_pending_date_raw.strip()
                else None
            )

            # Active portfolio pending_targets must stay strictly monotonic and aligned with last_as_of;
            # historical or out-of-band signal queries are strictly read-only and never overwrite live pending targets.
            is_older_than_settled = last_as_of is not None and eff_date < str(last_as_of)
            is_older_than_pending = existing_pending_date is not None and eff_date < existing_pending_date
            read_only_historical = bool(is_older_than_settled or is_older_than_pending)
            if portfolio["status"] != "active":
                can_persist = False
            elif last_as_of is None:
                can_persist = not is_older_than_pending
            else:
                can_persist = (eff_date == str(last_as_of)) and (not is_older_than_pending)

            if can_persist:
                now_iso = _utc_now_iso()
                con.execute("BEGIN TRANSACTION")
                try:
                    con.execute(
                        """
                        UPDATE paper_portfolios
                        SET pending_targets_json = ?, updated_at = ?
                        WHERE portfolio_id = ?
                        """,
                        [_json_dumps(pending_payload), now_iso, pf_id],
                    )
                    con.execute("COMMIT")
                except Exception:
                    con.execute("ROLLBACK")
                    raise

        return {
            "portfolioId": pf_id,
            "experimentId": portfolio["experimentId"],
            "projectId": proj,
            "market": portfolio["market"],
            "status": portfolio["status"],
            "asOfDate": eff_date,
            "pitCutoffDate": eff_date,
            "targetWeights": target_weights,
            "rebalanceOrders": rebalance_orders,
            "persisted": bool(can_persist),
            "readOnlyHistorical": bool(read_only_historical),
            "liveTradingEnabled": False,
            "disclaimer": PAPER_DISCLAIMER,
        }

    def update(
        self,
        project_id: str,
        portfolio_id: str,
        *,
        as_of_date: str,
    ) -> dict[str, Any]:
        """Execute post-close T+1 open matching, mark-to-close valuation, and drift/alpha-decay evaluation."""
        proj = _validate_non_empty_id(project_id, "projectId")
        pf_id = _validate_non_empty_id(portfolio_id, "portfolioId")
        trade_date = _validate_iso_date(as_of_date, "asOfDate")
        trade_date_obj = dt.date.fromisoformat(trade_date)

        with self._connect() as con:
            portfolio = self._load_portfolio(con, proj, pf_id)
            if portfolio["status"] == "paused":
                raise QuantEngineError(
                    INVALID_QUANT_PARAMS,
                    "模拟盘已暂停，拒绝执行盘后更新。",
                    {"portfolioId": pf_id, "status": "paused"},
                    status_code=409,
                )

            last_as_of = portfolio["lastAsOfDate"]

            # Idempotency & historical replay check: return the exact persisted day snapshot (never current holdings for past dates).
            existing_row = con.execute(
                """
                SELECT trade_date, nav, cash, holdings_value, daily_return,
                       cumulative_return, turnover, total_cost,
                       live_vs_backtest_drift_json, alpha_decay_alert,
                       holdings_json, locked_sells_json, pending_targets_json, reconciliation_diff
                FROM paper_nav_history
                WHERE portfolio_id = ? AND trade_date = ?
                """,
                [pf_id, trade_date],
            ).fetchone()
            if existing_row is not None:
                is_historical_replay = bool(last_as_of is not None and trade_date < str(last_as_of))
                nav_history = self._load_nav_history(con, pf_id, up_to_date=trade_date)
                day_events = self._load_events(con, pf_id, trade_date=trade_date)
                drift_obj = _json_loads(existing_row[8], {})
                snap_holdings = (
                    _json_loads(existing_row[10], {})
                    if existing_row[10] is not None
                    else ({} if is_historical_replay else portfolio["holdings"])
                )
                snap_locked_sells = (
                    _json_loads(existing_row[11], [])
                    if existing_row[11] is not None
                    else ([] if is_historical_replay else portfolio["lockedSells"])
                )
                snap_pending_targets = (
                    _json_loads(existing_row[12], {})
                    if existing_row[12] is not None
                    else ({} if is_historical_replay else portfolio["pendingTargets"])
                )
                snap_recon_diff = float(existing_row[13]) if existing_row[13] is not None else 0.0
                return {
                    "portfolioId": pf_id,
                    "experimentId": portfolio["experimentId"],
                    "projectId": proj,
                    "market": portfolio["market"],
                    "status": portfolio["status"],
                    "asOfDate": trade_date,
                    "idempotent": True,
                    "historicalReplay": is_historical_replay,
                    "initialCapital": portfolio["initialCapital"],
                    "cash": float(existing_row[2]),
                    "holdingsValue": float(existing_row[3]),
                    "nav": float(existing_row[1]),
                    "dailyReturn": float(existing_row[4]),
                    "cumulativeReturn": float(existing_row[5]),
                    "turnover": float(existing_row[6]),
                    "totalCost": float(existing_row[7]),
                    "reconciliationDiff": snap_recon_diff,
                    "holdings": snap_holdings if isinstance(snap_holdings, dict) else {},
                    "lockedSells": snap_locked_sells if isinstance(snap_locked_sells, list) else [],
                    "events": day_events,
                    "navHistory": nav_history,
                    "liveVsBacktestDrift": drift_obj,
                    "alphaDecayAlert": bool(existing_row[9]),
                    "nextDaySignals": snap_pending_targets if isinstance(snap_pending_targets, dict) else {},
                    "pendingTargets": snap_pending_targets if isinstance(snap_pending_targets, dict) else {},
                    "liveTradingEnabled": False,
                    "disclaimer": PAPER_DISCLAIMER,
                }

            if last_as_of is not None and trade_date < last_as_of:
                raise QuantEngineError(
                    INVALID_QUANT_PARAMS,
                    f"禁止倒退结算日期（请求 {trade_date} 早于上次结算日 {last_as_of}）。",
                    {"portfolioId": pf_id, "asOfDate": trade_date, "lastAsOfDate": last_as_of},
                    status_code=400,
                )

            market = portfolio["market"]
            config = portfolio["config"]
            store = self._get_lake_store()
            daily_table = "cn_equity_daily" if market == "cn_a" else "us_etf_daily"
            date_col = "trade_date" if market == "cn_a" else "date"

            # Strictly truncate PIT market data to <= trade_date before ANY lookup or computation.
            daily_pit = store.read_table(daily_table).filter(pl.col(date_col) <= trade_date_obj)

            # Enforce contiguous trading-calendar settlement: never compress multi-day gaps into one dailyReturn.
            calendar_dates = sorted(
                {
                    d.isoformat() if isinstance(d, dt.date) else str(d)
                    for d in daily_pit[date_col].unique().to_list()
                    if d is not None
                }
            )
            pending_precheck = portfolio["pendingTargets"] if isinstance(portfolio["pendingTargets"], Mapping) else {}
            pending_as_of_precheck = (
                str(pending_precheck.get("asOfDate")).strip()
                if isinstance(pending_precheck.get("asOfDate"), str) and str(pending_precheck.get("asOfDate")).strip()
                else None
            )
            gap_anchor = str(last_as_of) if last_as_of is not None else pending_as_of_precheck
            if gap_anchor is not None:
                missing_trading_dates = [d for d in calendar_dates if gap_anchor < d < trade_date]
                if missing_trading_dates:
                    raise QuantEngineError(
                        INVALID_QUANT_PARAMS,
                        f"禁止跳日结算：{gap_anchor} 与 {trade_date} 之间存在 {len(missing_trading_dates)} 个未结算交易日（首个漏日：{missing_trading_dates[0]}），请按交易日历逐日顺序更新。",
                        {
                            "portfolioId": pf_id,
                            "asOfDate": trade_date,
                            "lastAsOfDate": last_as_of,
                            "gapAnchorDate": gap_anchor,
                            "missingTradingDates": missing_trading_dates,
                        },
                        status_code=400,
                    )

            day_bars = self._extract_day_bars(market, daily_pit, trade_date)

            # Resolve strictly causal T+1 execution targets (never using trade_date close!).
            pending = portfolio["pendingTargets"] if isinstance(portfolio["pendingTargets"], Mapping) else {}
            pending_as_of = pending.get("asOfDate")
            pending_weights_raw = pending.get("targetWeights")
            exec_target_weights: dict[str, float] | None = None
            if (
                isinstance(pending_weights_raw, Mapping)
                and pending_weights_raw
                and (pending_as_of is None or str(pending_as_of) < trade_date)
            ):
                exec_target_weights = _sanitize_target_weights(pending_weights_raw)
            else:
                prior_daily = daily_pit.filter(pl.col(date_col) < trade_date_obj)
                if not prior_daily.is_empty():
                    prev_max_date = prior_daily[date_col].max()
                    assert isinstance(prev_max_date, dt.date)
                    _, backfilled_weights = self._compute_pit_target_weights(
                        market,
                        config,
                        as_of_date=prev_max_date.isoformat(),
                        daily_df=prior_daily,
                    )
                    if backfilled_weights:
                        exec_target_weights = backfilled_weights

            initial_capital = float(portfolio["initialCapital"])
            prev_nav = float(portfolio["nav"])
            cash = float(portfolio["cash"])
            holdings: dict[str, dict[str, Any]] = {
                str(sym).upper(): {
                    "symbol": str(sym).upper(),
                    "shares": float(h["shares"]),
                    "avgCost": float(h["avgCost"]),
                    "lastClose": float(h["lastClose"]),
                    "marketValue": float(h["shares"]) * float(h["lastClose"]),
                }
                for sym, h in portfolio["holdings"].items()
                if float(h.get("shares", 0.0)) > 1e-12
            }

            comm_bps = float(config.get("commissionBps", 2.5 if market == "cn_a" else 10.0))
            stamp_bps = 0.0 if market != "cn_a" else float(config.get("stampDutyBps", 5.0))
            comm_rate = max(0.0, comm_bps) / 10000.0
            stamp_rate = max(0.0, stamp_bps) / 10000.0

            # Mark pre-existing holdings at today's open (adjusted price when tradable, else prior close).
            open_marks: dict[str, float] = {}
            overnight_pnl = 0.0
            for sym, h in holdings.items():
                bar = day_bars.get(sym)
                prev_close = float(h["lastClose"])
                if bar is not None and (not bar["is_suspended"]) and bar["exec_open"] > 0.0:
                    om = float(bar["exec_open"])
                else:
                    om = prev_close
                open_marks[sym] = om
                overnight_pnl += float(h["shares"]) * (om - prev_close)

            open_nav = cash + sum(float(h["shares"]) * open_marks[sym] for sym, h in holdings.items())

            # STEP 1: Build and execute SELL orders (carried-over locked_sells + target reductions / exits).
            prev_locked_list = portfolio["lockedSells"] if isinstance(portfolio["lockedSells"], list) else []
            prev_locked_symbols: set[str] = set()
            sell_targets: dict[str, tuple[float, str]] = {}  # sym -> (target_shares_after_sell, since_date)
            for item in prev_locked_list:
                sym = str(item.get("symbol") or "").strip().upper()
                if sym in holdings and float(holdings[sym]["shares"]) > 1e-12:
                    t_shares = max(0.0, float(item.get("targetShares", 0.0)))
                    if t_shares < float(holdings[sym]["shares"]) - 1e-12:
                        sell_targets[sym] = (t_shares, str(item.get("sinceDate") or trade_date))
                        prev_locked_symbols.add(sym)

            if exec_target_weights is not None:
                for sym, h in holdings.items():
                    held = float(h["shares"])
                    if held <= 1e-12:
                        continue
                    tw = float(exec_target_weights.get(sym, 0.0))
                    curr_open_val = held * open_marks[sym]
                    target_val = tw * open_nav
                    if tw <= 1e-12:
                        since = sell_targets[sym][1] if sym in sell_targets else trade_date
                        sell_targets[sym] = (0.0, since)
                    elif target_val < curr_open_val - 1e-9:
                        desired_shares = (target_val / open_marks[sym]) if open_marks[sym] > 1e-12 else 0.0
                        if sym in sell_targets:
                            sell_targets[sym] = (min(sell_targets[sym][0], desired_shares), sell_targets[sym][1])
                        else:
                            sell_targets[sym] = (desired_shares, trade_date)

            now_iso = _utc_now_iso()
            today_events: list[dict[str, Any]] = []
            next_locked_sells: list[dict[str, Any]] = []
            locked_sell_symbols: set[str] = set()
            total_traded_notional = 0.0
            total_cost_today = 0.0
            event_seq = 0

            def _record_event(
                symbol: str,
                event_type: str,
                shares: float,
                price: float | None,
                notional: float,
                commission: float,
                stamp_duty: float,
                total_cost: float,
                reason: str | None,
            ) -> None:
                nonlocal event_seq
                ev_id = _make_event_id(pf_id, trade_date, event_seq, symbol, event_type)
                event_seq += 1
                today_events.append(
                    {
                        "eventId": ev_id,
                        "portfolioId": pf_id,
                        "tradeDate": trade_date,
                        "symbol": symbol,
                        "eventType": event_type,
                        "shares": float(shares),
                        "price": float(price) if price is not None else None,
                        "notional": float(notional),
                        "commission": float(commission),
                        "stampDuty": float(stamp_duty),
                        "totalCost": float(total_cost),
                        "reason": reason,
                        "createdAt": now_iso,
                    }
                )

            for sym in sorted(sell_targets.keys()):
                target_shares, since_date = sell_targets[sym]
                held = float(holdings[sym]["shares"])
                sell_shares = max(0.0, held - target_shares)
                if sell_shares <= 1e-12:
                    continue
                bar = day_bars.get(sym)
                if bar is None or bar["is_suspended"]:
                    reason = "suspended" if bar is not None else "missing_market_data"
                    next_locked_sells.append(
                        {
                            "symbol": sym,
                            "lockedShares": float(sell_shares),
                            "targetShares": float(target_shares),
                            "reason": reason,
                            "sinceDate": since_date,
                            "lastAttemptDate": trade_date,
                        }
                    )
                    locked_sell_symbols.add(sym)
                    _record_event(sym, "SELL_LOCKED_SUSPENDED", sell_shares, None, 0.0, 0.0, 0.0, 0.0, reason)
                    continue

                if market == "cn_a" and bar["raw_open"] <= bar["limit_down"] + 1e-6:
                    reason = f"limit_down (raw_open={bar['raw_open']:.4f} <= limit_down={bar['limit_down']:.4f})"
                    next_locked_sells.append(
                        {
                            "symbol": sym,
                            "lockedShares": float(sell_shares),
                            "targetShares": float(target_shares),
                            "reason": "limit_down",
                            "sinceDate": since_date,
                            "lastAttemptDate": trade_date,
                        }
                    )
                    locked_sell_symbols.add(sym)
                    _record_event(
                        sym,
                        "SELL_LOCKED_LIMIT_DOWN",
                        sell_shares,
                        float(bar["exec_open"]),
                        0.0,
                        0.0,
                        0.0,
                        0.0,
                        reason,
                    )
                    continue

                exec_open = float(bar["exec_open"])
                notional = sell_shares * exec_open
                commission = notional * comm_rate
                stamp_duty = notional * stamp_rate
                trade_cost = commission + stamp_duty
                cash += notional - commission - stamp_duty
                remaining = held - sell_shares
                if remaining <= 1e-12:
                    del holdings[sym]
                else:
                    holdings[sym]["shares"] = float(remaining)
                total_traded_notional += notional
                total_cost_today += trade_cost
                fill_reason = "locked_sell_filled" if sym in prev_locked_symbols else None
                _record_event(
                    sym,
                    "SELL_FILLED",
                    sell_shares,
                    exec_open,
                    notional,
                    commission,
                    stamp_duty,
                    trade_cost,
                    fill_reason,
                )

            # STEP 2: Build and execute BUY orders (limit-up/suspended blocked buys stay in cash).
            if exec_target_weights is not None:
                executable_buys: list[tuple[str, float, float]] = []
                for sym in sorted(exec_target_weights.keys()):
                    if sym in sell_targets or sym in locked_sell_symbols:
                        continue
                    tw = float(exec_target_weights[sym])
                    if tw <= 1e-12:
                        continue
                    curr_shares = float(holdings[sym]["shares"]) if sym in holdings else 0.0
                    curr_open_val = curr_shares * open_marks.get(sym, 0.0)
                    buy_budget = tw * open_nav - curr_open_val
                    if buy_budget <= 1e-9:
                        continue

                    bar = day_bars.get(sym)
                    if bar is None or bar["is_suspended"]:
                        reason = "suspended" if bar is not None else "missing_market_data"
                        _record_event(sym, "BUY_BLOCKED_SUSPENDED", 0.0, None, 0.0, 0.0, 0.0, 0.0, reason)
                        continue
                    if market == "cn_a" and bar["raw_open"] >= bar["limit_up"] - 1e-6:
                        reason = f"limit_up (raw_open={bar['raw_open']:.4f} >= limit_up={bar['limit_up']:.4f})"
                        _record_event(
                            sym,
                            "BUY_BLOCKED_LIMIT_UP",
                            0.0,
                            float(bar["exec_open"]),
                            0.0,
                            0.0,
                            0.0,
                            0.0,
                            reason,
                        )
                        continue
                    exec_open = float(bar["exec_open"])
                    if exec_open <= 0.0:
                        _record_event(sym, "BUY_BLOCKED_SUSPENDED", 0.0, None, 0.0, 0.0, 0.0, 0.0, "invalid_open_price")
                        continue
                    executable_buys.append((sym, buy_budget, exec_open))

                if executable_buys and cash > 1e-9:
                    total_req_cash = sum(budget * (1.0 + comm_rate) for _, budget, _ in executable_buys)
                    scale = (cash / total_req_cash) if (total_req_cash > cash and total_req_cash > 1e-12) else 1.0
                    for sym, raw_budget, exec_open in executable_buys:
                        alloc_budget = raw_budget * scale
                        max_notional = max(0.0, cash / (1.0 + comm_rate))
                        notional = min(alloc_budget, max_notional)
                        if notional <= 1e-9:
                            continue
                        commission = notional * comm_rate
                        cash_out = notional + commission
                        if cash_out > cash and (cash_out - cash) <= 1e-8:
                            cash_out = cash
                            notional = cash_out / (1.0 + comm_rate)
                            commission = cash_out - notional
                        buy_shares = notional / exec_open
                        cash -= cash_out
                        if abs(cash) < 1e-12:
                            cash = 0.0

                        if sym in holdings:
                            old_shares = float(holdings[sym]["shares"])
                            old_avg = float(holdings[sym]["avgCost"])
                            new_shares = old_shares + buy_shares
                            new_avg = ((old_shares * old_avg) + notional) / new_shares
                            holdings[sym]["shares"] = float(new_shares)
                            holdings[sym]["avgCost"] = float(new_avg)
                        else:
                            holdings[sym] = {
                                "symbol": sym,
                                "shares": float(buy_shares),
                                "avgCost": float(exec_open),
                                "lastClose": float(exec_open),
                                "marketValue": float(buy_shares * exec_open),
                            }
                        open_marks[sym] = exec_open
                        total_traded_notional += notional
                        total_cost_today += commission
                        _record_event(sym, "BUY_FILLED", buy_shares, exec_open, notional, commission, 0.0, commission, None)

            # STEP 3: Post-close mark-to-market & exact trade-by-trade reconciliation.
            intraday_pnl = 0.0
            holdings_value = 0.0
            for sym in sorted(holdings.keys()):
                h = holdings[sym]
                bar = day_bars.get(sym)
                if bar is not None and (not bar["is_suspended"]) and bar["close_mark"] > 0.0:
                    cm = float(bar["close_mark"])
                else:
                    cm = float(h["lastClose"])
                om = open_marks.get(sym, cm)
                shares = float(h["shares"])
                intraday_pnl += shares * (cm - om)
                h["lastClose"] = cm
                h["marketValue"] = shares * cm
                holdings_value += h["marketValue"]

            nav = cash + holdings_value
            gross_pnl_today = overnight_pnl + intraday_pnl
            net_pnl_today = nav - prev_nav
            reconciliation_diff = max(
                abs(nav - (cash + holdings_value)),
                abs((gross_pnl_today - total_cost_today) - net_pnl_today),
            )

            daily_return = (nav / prev_nav - 1.0) if prev_nav > 1e-12 else 0.0
            cumulative_return = (nav / initial_capital - 1.0) if initial_capital > 1e-12 else 0.0
            turnover = total_traded_notional / max(prev_nav, 1e-12)

            # STEP 4: Compute liveVsBacktestDrift and rolling 20d alphaDecayAlert.
            prev_history = self._load_nav_history(con, pf_id)
            all_rets = [float(item["dailyReturn"]) for item in prev_history] + [float(daily_return)]
            live_vs_backtest_drift, alpha_decay_alert = _compute_drift_and_alert(
                all_rets,
                cumulative_return,
                portfolio["benchmarkSnapshot"],
                ann_factor=float(config.get("annFactor", 252.0)),
                risk_free_rate=float(config.get("riskFreeRate", 0.02)),
            )

            # STEP 5: Generate next-day target signals strictly from <= trade_date PIT data.
            _, next_target_weights = self._compute_pit_target_weights(
                market,
                config,
                as_of_date=trade_date,
                daily_df=daily_pit,
            )
            next_rebalance_orders = _build_rebalance_orders(
                holdings,
                nav,
                next_target_weights,
                locked_sells=next_locked_sells,
            )
            next_day_signals = {
                "asOfDate": trade_date,
                "pitCutoffDate": trade_date,
                "targetWeights": next_target_weights,
                "rebalanceOrders": next_rebalance_orders,
            }

            # Atomic persistence across all 3 tables.
            con.execute("BEGIN TRANSACTION")
            try:
                con.execute(
                    """
                    UPDATE paper_portfolios
                    SET cash = ?, nav = ?, last_as_of_date = ?,
                        holdings_json = ?, pending_targets_json = ?,
                        locked_sells_json = ?, updated_at = ?
                    WHERE portfolio_id = ?
                    """,
                    [
                        float(cash),
                        float(nav),
                        trade_date,
                        _json_dumps(holdings),
                        _json_dumps(next_day_signals),
                        _json_dumps(next_locked_sells),
                        now_iso,
                        pf_id,
                    ],
                )
                con.execute(
                    """
                    INSERT INTO paper_nav_history (
                        portfolio_id, trade_date, nav, cash, holdings_value,
                        daily_return, cumulative_return, turnover, total_cost,
                        live_vs_backtest_drift_json, alpha_decay_alert,
                        holdings_json, locked_sells_json, pending_targets_json, reconciliation_diff
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    [
                        pf_id,
                        trade_date,
                        float(nav),
                        float(cash),
                        float(holdings_value),
                        float(daily_return),
                        float(cumulative_return),
                        float(turnover),
                        float(total_cost_today),
                        _json_dumps(live_vs_backtest_drift),
                        bool(alpha_decay_alert),
                        _json_dumps(holdings),
                        _json_dumps(next_locked_sells),
                        _json_dumps(next_day_signals),
                        float(reconciliation_diff),
                    ],
                )
                for ev in today_events:
                    con.execute(
                        """
                        INSERT INTO paper_events (
                            event_id, portfolio_id, trade_date, symbol, event_type,
                            shares, price, notional, commission, stamp_duty,
                            total_cost, reason, created_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        [
                            ev["eventId"],
                            ev["portfolioId"],
                            ev["tradeDate"],
                            ev["symbol"],
                            ev["eventType"],
                            ev["shares"],
                            ev["price"],
                            ev["notional"],
                            ev["commission"],
                            ev["stampDuty"],
                            ev["totalCost"],
                            ev["reason"],
                            ev["createdAt"],
                        ],
                    )
                con.execute("COMMIT")
            except Exception:
                con.execute("ROLLBACK")
                raise

            nav_history = prev_history + [
                {
                    "tradeDate": trade_date,
                    "nav": float(nav),
                    "cash": float(cash),
                    "holdingsValue": float(holdings_value),
                    "dailyReturn": float(daily_return),
                    "cumulativeReturn": float(cumulative_return),
                    "turnover": float(turnover),
                    "totalCost": float(total_cost_today),
                    "liveVsBacktestDrift": live_vs_backtest_drift,
                    "alphaDecayAlert": bool(alpha_decay_alert),
                }
            ]

        return {
            "portfolioId": pf_id,
            "experimentId": portfolio["experimentId"],
            "projectId": proj,
            "market": market,
            "status": portfolio["status"],
            "asOfDate": trade_date,
            "idempotent": False,
            "historicalReplay": False,
            "initialCapital": initial_capital,
            "cash": float(cash),
            "holdingsValue": float(holdings_value),
            "nav": float(nav),
            "dailyReturn": float(daily_return),
            "cumulativeReturn": float(cumulative_return),
            "turnover": float(turnover),
            "totalCost": float(total_cost_today),
            "reconciliationDiff": float(reconciliation_diff),
            "holdings": holdings,
            "lockedSells": next_locked_sells,
            "events": today_events,
            "navHistory": nav_history,
            "liveVsBacktestDrift": live_vs_backtest_drift,
            "alphaDecayAlert": bool(alpha_decay_alert),
            "nextDaySignals": next_day_signals,
            "pendingTargets": next_day_signals,
            "liveTradingEnabled": False,
            "disclaimer": PAPER_DISCLAIMER,
        }

    def status(self, project_id: str, portfolio_id: str) -> dict[str, Any]:
        """Return full virtual paper portfolio status, holdings, NAV curve, events, and drift metrics."""
        proj = _validate_non_empty_id(project_id, "projectId")
        pf_id = _validate_non_empty_id(portfolio_id, "portfolioId")

        with self._connect() as con:
            portfolio = self._load_portfolio(con, proj, pf_id)
            nav_history = self._load_nav_history(con, pf_id)
            events = self._load_events(con, pf_id)

        holdings = portfolio["holdings"]
        holdings_value = sum(float(h.get("marketValue", 0.0)) for h in holdings.values())
        if nav_history:
            latest_drift = nav_history[-1]["liveVsBacktestDrift"]
            latest_alert = bool(nav_history[-1]["alphaDecayAlert"])
        else:
            latest_drift, latest_alert = _compute_drift_and_alert(
                [],
                0.0,
                portfolio["benchmarkSnapshot"],
                ann_factor=float(portfolio["config"].get("annFactor", 252.0)),
                risk_free_rate=float(portfolio["config"].get("riskFreeRate", 0.02)),
            )

        return {
            "portfolioId": pf_id,
            "experimentId": portfolio["experimentId"],
            "projectId": proj,
            "market": portfolio["market"],
            "status": portfolio["status"],
            "initialCapital": portfolio["initialCapital"],
            "cash": portfolio["cash"],
            "holdingsValue": float(holdings_value),
            "nav": portfolio["nav"],
            "lastAsOfDate": portfolio["lastAsOfDate"],
            "config": portfolio["config"],
            "benchmarkSnapshot": portfolio["benchmarkSnapshot"],
            "holdings": holdings,
            "lockedSells": portfolio["lockedSells"],
            "navHistory": nav_history,
            "events": events,
            "liveVsBacktestDrift": latest_drift,
            "alphaDecayAlert": latest_alert,
            "nextDaySignals": portfolio["pendingTargets"],
            "pendingTargets": portfolio["pendingTargets"],
            "createdAt": portfolio["createdAt"],
            "updatedAt": portfolio["updatedAt"],
            "liveTradingEnabled": False,
            "disclaimer": PAPER_DISCLAIMER,
        }

    def pause(self, project_id: str, portfolio_id: str) -> dict[str, Any]:
        """Pause a virtual paper portfolio so subsequent update calls are rejected."""
        proj = _validate_non_empty_id(project_id, "projectId")
        pf_id = _validate_non_empty_id(portfolio_id, "portfolioId")

        now_iso = _utc_now_iso()
        with self._connect() as con:
            portfolio = self._load_portfolio(con, proj, pf_id)
            con.execute("BEGIN TRANSACTION")
            try:
                con.execute(
                    """
                    UPDATE paper_portfolios
                    SET status = 'paused', updated_at = ?
                    WHERE portfolio_id = ?
                    """,
                    [now_iso, pf_id],
                )
                con.execute("COMMIT")
            except Exception:
                con.execute("ROLLBACK")
                raise

        holdings = portfolio["holdings"]
        holdings_value = sum(float(h.get("marketValue", 0.0)) for h in holdings.values())
        return {
            "portfolioId": pf_id,
            "experimentId": portfolio["experimentId"],
            "projectId": proj,
            "market": portfolio["market"],
            "status": "paused",
            "initialCapital": portfolio["initialCapital"],
            "cash": portfolio["cash"],
            "holdingsValue": float(holdings_value),
            "nav": portfolio["nav"],
            "lastAsOfDate": portfolio["lastAsOfDate"],
            "holdings": holdings,
            "lockedSells": portfolio["lockedSells"],
            "nextDaySignals": portfolio["pendingTargets"],
            "pendingTargets": portfolio["pendingTargets"],
            "createdAt": portfolio["createdAt"],
            "updatedAt": now_iso,
            "liveTradingEnabled": False,
            "disclaimer": PAPER_DISCLAIMER,
        }

    def list_portfolios(
        self,
        project_id: str,
        *,
        market: str | None = None,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        """List virtual paper portfolios belonging strictly to project_id."""
        proj = _validate_non_empty_id(project_id, "projectId")
        eff_limit = max(1, min(200, int(limit)))
        if market is not None:
            m = market.strip().lower()
            require(m in _SUPPORTED_MARKETS, INVALID_QUANT_PARAMS, f"不支持的市场过滤：{market}。", {"market": market})
        else:
            m = None

        with self._connect() as con:
            if m is not None:
                rows = con.execute(
                    """
                    SELECT portfolio_id, project_id, experiment_id, market, status,
                           initial_capital, cash, nav, last_as_of_date,
                           config_json, benchmark_snapshot_json, holdings_json,
                           pending_targets_json, locked_sells_json, created_at, updated_at
                    FROM paper_portfolios
                    WHERE project_id = ? AND market = ?
                    ORDER BY created_at DESC, portfolio_id ASC
                    LIMIT ?
                    """,
                    [proj, m, eff_limit],
                ).fetchall()
            else:
                rows = con.execute(
                    """
                    SELECT portfolio_id, project_id, experiment_id, market, status,
                           initial_capital, cash, nav, last_as_of_date,
                           config_json, benchmark_snapshot_json, holdings_json,
                           pending_targets_json, locked_sells_json, created_at, updated_at
                    FROM paper_portfolios
                    WHERE project_id = ?
                    ORDER BY created_at DESC, portfolio_id ASC
                    LIMIT ?
                    """,
                    [proj, eff_limit],
                ).fetchall()
        out: list[dict[str, Any]] = []
        for row in rows:
            pf = self._row_to_portfolio(row)
            pf["liveTradingEnabled"] = False
            pf["disclaimer"] = PAPER_DISCLAIMER
            out.append(pf)
        return out
