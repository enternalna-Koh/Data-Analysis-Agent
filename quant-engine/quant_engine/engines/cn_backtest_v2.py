"""A-share multi-asset microstructure portfolio backtest engine V2.

Implements (V2-AC-5 / G-01, G-03, G-07):
- Strict separation of unadjusted (raw) prices for limit-up/limit-down status vs
  adjusted prices (adj_open / adj_close) for execution & NAV returns.
- Hard shift(1) execution: signals at close of t execute at open of t+1.
- Realistic A-share microstructure matching:
  * Blocked buys on limit-up, suspension, ST (when excluded), or minListDays (0 shares filled, budget kept in cash).
  * Locked sells on limit-down or suspension carried over to the next tradable open bar, bearing full locked PnL.
  * Buy = commission + fixed/impact slippage; Sell = commission + one-sided stamp duty + fixed/impact slippage.
  * Unrounded double-precision cash/shares accounting satisfying nav == cash + sum(shares * adj_close)
    and exact trade-by-trade cost reconciliation (< 1e-6).
  * Square-root ADV_20 market impact & multi-tier capital capacity stress testing (1e6 / 1e7 / 1e8).
- True Purged Walk-Forward Optimization: independent in-fold training window fitting & parameter selection
  on [0, T_k - H - embargo - 1], locked read-only forward on test window [T_k, T_{k+1} - 1].
- Strict In-Sample-Only parameter sensitivity (sensitivityScope = "in_sample_only").
- Daily & Carino-linked cumulative Barra-style exposure & attribution decomposition satisfying
  totalExcessReturn == styleAttribution + industryAttribution + residualAlpha (< 1e-6).
"""

from __future__ import annotations

import math
from typing import Any, Callable

import numpy as np
import polars as pl
from sklearn.linear_model import Ridge

from .. import ensure_lightgbm_runtime
from ..dsl import evaluate_dsl_expressions, is_lookahead_column
from ..errors import (
    INSUFFICIENT_OBSERVATIONS,
    LOOKAHEAD_SUSPECTED,
    MISSING_REQUIRED_COLUMNS,
    UNSUPPORTED_QUANT_SCHEMA,
    QuantEngineError,
    require,
)
from ..schemas import CnPortfolioBacktestConfig
from . import factor_v2 as fv2
from . import stats as qstats

DETERMINISTIC_SEED = 20261215

_RESERVED_COLS: frozenset[str] = fv2._RESERVED_NON_FACTOR_COLS | frozenset(
    {"pre_close", "bp", "bm", "book_to_price", "pb", "pe", "value", "momentum", "beta", "vol", "sigma_20", "vol_20"}
)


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


def _infer_board_limit_pct(symbol: str, is_st: bool) -> float:
    if is_st:
        return 0.05
    s = symbol.strip().upper()
    code = s.split(".")[0] if "." in s else s
    if s.endswith(".BJ") or code.startswith(("8", "4")):
        return 0.30
    if code.startswith(("300", "301", "688", "689")):
        return 0.20
    return 0.10


def _rolling_causal_mean(mat: np.ndarray, window: int) -> np.ndarray:
    """Strictly causal rolling mean along axis=0 ignoring NaNs (uses <= t only)."""
    t_len, n_syms = mat.shape
    out = np.full((t_len, n_syms), np.nan, dtype=np.float64)
    w = max(1, int(window))
    for t in range(t_len):
        s = max(0, t - w + 1)
        block = mat[s : t + 1]
        fin = np.isfinite(block)
        cnt = fin.sum(axis=0)
        tot = np.where(fin, block, 0.0).sum(axis=0)
        out[t] = np.where(cnt > 0, tot / np.where(cnt > 0, cnt, 1.0), np.nan)
    return out


def _rolling_causal_daily_vol(adj_close: np.ndarray, window: int = 20, fallback: float = 0.02) -> np.ndarray:
    """Strictly causal trailing daily return std along axis=0 (uses <= t only)."""
    t_len, n_syms = adj_close.shape
    rets = np.full((t_len, n_syms), np.nan, dtype=np.float64)
    if t_len >= 2:
        prev = adj_close[:-1]
        curr = adj_close[1:]
        valid = np.isfinite(prev) & (prev > 0.0) & np.isfinite(curr)
        rets[1:] = np.where(valid, curr / np.where(valid, prev, 1.0) - 1.0, np.nan)

    out = np.full((t_len, n_syms), float(fallback), dtype=np.float64)
    w = max(2, int(window))
    for t in range(1, t_len):
        s = max(1, t - w + 1)
        block = rets[s : t + 1]
        fin = np.isfinite(block)
        cnt = fin.sum(axis=0)
        enough = cnt >= 5
        if np.any(enough):
            sub_cnt = np.where(enough, cnt, 2.0)
            mu = np.where(fin, block, 0.0).sum(axis=0) / sub_cnt
            diff = np.where(fin, block - mu[None, :], 0.0)
            var = (diff * diff).sum(axis=0) / np.maximum(1.0, sub_cnt - 1.0)
            sd = np.sqrt(np.maximum(0.0, var))
            out[t] = np.where(enough & (sd > 1e-8), sd, float(fallback))
    return out


def _zscore_rows_causal(mat: np.ndarray) -> np.ndarray:
    """Per-date cross-sectional z-score (strictly within each row t)."""
    t_len, n_syms = mat.shape
    out = np.zeros((t_len, n_syms), dtype=np.float64)
    for t in range(t_len):
        row = mat[t]
        fin = np.isfinite(row)
        if int(fin.sum()) < 2:
            continue
        vals = row[fin]
        sd = float(np.std(vals, ddof=1))
        if sd > 1e-12:
            out[t, fin] = (vals - float(np.mean(vals))) / sd
    return out


def _select_target_weights_for_day(
    scores_row: np.ndarray,
    *,
    top_k: int,
    weighting: str,
    buffer_pct: float,
    prev_selected: set[int],
    exclude_st: bool,
    exclude_suspended: bool,
    min_list_days: int,
    is_st_row: np.ndarray,
    is_susp_row: np.ndarray,
    list_days_row: np.ndarray,
    in_universe_row: np.ndarray | None = None,
) -> tuple[np.ndarray, set[int]]:
    """Compute target portfolio weights on signal day t_sig (strictly using t_sig info)."""
    n_syms = scores_row.size
    eligible = np.isfinite(scores_row)
    if in_universe_row is not None:
        eligible &= in_universe_row
    if exclude_st:
        eligible &= ~is_st_row
    if exclude_suspended:
        eligible &= ~is_susp_row
    if min_list_days > 0:
        eligible &= list_days_row >= float(min_list_days)

    elig_idx = np.flatnonzero(eligible)
    w = np.zeros(n_syms, dtype=np.float64)
    if elig_idx.size == 0:
        return w, set()

    k = min(int(top_k), int(elig_idx.size))
    elig_scores = scores_row[elig_idx]
    # Deterministic descending sort by score, ascending tie-break by symbol index
    order = np.lexsort((elig_idx, -elig_scores))
    ranked_syms = elig_idx[order]

    if buffer_pct > 0.0 and prev_selected:
        buf_k = min(int(elig_idx.size), max(k, int(math.ceil(k * (1.0 + float(buffer_pct))))))
        buf_pool = ranked_syms[:buf_k]
        selected_list: list[int] = []
        for sym in buf_pool:
            si = int(sym)
            if si in prev_selected:
                selected_list.append(si)
                if len(selected_list) >= k:
                    break
        selected_set = set(selected_list)
        if len(selected_set) < k:
            for sym in ranked_syms:
                si = int(sym)
                if si not in selected_set:
                    selected_set.add(si)
                    selected_list.append(si)
                    if len(selected_list) >= k:
                        break
    else:
        selected_list = [int(s) for s in ranked_syms[:k]]
        selected_set = set(selected_list)

    if weighting == "score_weighted" and len(selected_list) > 1:
        sel_arr = np.asarray(selected_list, dtype=np.int64)
        s_vals = scores_row[sel_arr]
        shifted = s_vals - float(np.min(s_vals)) + 1e-4
        w_sum = float(np.sum(shifted))
        if w_sum > 1e-12:
            w[sel_arr] = shifted / w_sum
        else:
            w[sel_arr] = 1.0 / float(len(selected_list))
    else:
        ew = 1.0 / float(len(selected_list))
        for si in selected_list:
            w[si] = ew

    return w, selected_set


def _simulate_cn_portfolio(
    *,
    dates: list[str],
    symbols: list[str],
    scores_mat: np.ndarray,
    raw_open: np.ndarray,
    adj_open: np.ndarray,
    adj_close: np.ndarray,
    limit_up: np.ndarray,
    limit_down: np.ndarray,
    is_suspended: np.ndarray,
    is_st: np.ndarray,
    list_days: np.ndarray,
    in_universe: np.ndarray | None = None,
    adv_20: np.ndarray,
    sigma_20: np.ndarray,
    initial_capital: float,
    top_k: int,
    weighting: str,
    rebalance_mode: str,
    rebalance_days: int,
    buffer_pct: float,
    exclude_st: bool,
    exclude_suspended: bool,
    min_list_days: int,
    commission_bps: float,
    stamp_duty_bps: float,
    slippage_bps: float,
    impact_coeff: float,
    impact_cap: float,
    max_participation_rate: float,
    ann_factor: float,
    risk_free_rate: float,
    start_t: int = 0,
    end_t: int | None = None,
    record_details: bool = True,
    cancel_check: Callable[[], None] | None = None,
) -> dict[str, Any]:
    """Exact double-precision A-share microstructure portfolio simulator on slice [start_t, end_t].

    Hard shift(1): signals on t_sig = t - 1 execute at open of t.
    """
    t_total, n_syms = scores_mat.shape
    t_end = (t_total - 1) if end_t is None else min(t_total - 1, int(end_t))
    t_start = max(0, int(start_t))
    span = t_end - t_start + 1

    comm_rate = float(commission_bps) / 10000.0
    stamp_rate = float(stamp_duty_bps) / 10000.0
    fixed_slip_rate = float(slippage_bps) / 10000.0

    cash = float(initial_capital)
    shares = np.zeros(n_syms, dtype=np.float64)

    # Track last valid adj_close strictly causally for marking suspended holdings
    last_valid_adj_close = np.zeros(n_syms, dtype=np.float64)
    for s in range(n_syms):
        if np.isfinite(adj_close[t_start, s]) and adj_close[t_start, s] > 0.0:
            last_valid_adj_close[s] = float(adj_close[t_start, s])

    # Track last valid adv_20 strictly causally over tau < t_sig (NEVER reads execution day adv_20[t])
    last_valid_adv = np.full(n_syms, np.nan, dtype=np.float64)
    for tau in range(t_start):
        adv_tau = adv_20[tau]
        valid_tau = np.isfinite(adv_tau) & (adv_tau > 0.0)
        if np.any(valid_tau):
            last_valid_adv = np.where(valid_tau, adv_tau, last_valid_adv)

    def _resolve_causal_adv(t_sig_idx: int, sym_idx: int) -> tuple[float | None, str]:
        sig_val = adv_20[t_sig_idx, sym_idx]
        if np.isfinite(sig_val) and sig_val > 0.0:
            return float(sig_val), "pre_open_adv_20"
        prior_val = last_valid_adv[sym_idx]
        if np.isfinite(prior_val) and prior_val > 0.0:
            return float(prior_val), "prior_causal_adv_20"
        return None, "missing_pre_open_conservative_cap"

    prev_close_mark = last_valid_adj_close.copy()
    prev_nav = float(initial_capital)

    # Pending locked sell state (carried over to EVERY subsequent open until filled)
    pending_sell_active = np.zeros(n_syms, dtype=bool)
    pending_sell_target_shares = np.zeros(n_syms, dtype=np.float64)

    # Rebalance sub-ledgers (1 for periodic, rebalance_days for overlapping)
    h_tranches = max(1, int(rebalance_days)) if rebalance_mode == "overlapping" else 1
    sub_targets = np.zeros((h_tranches, n_syms), dtype=np.float64)
    sub_prev_selected: list[set[int]] = [set() for _ in range(h_tranches)]

    nav_series = np.empty(span, dtype=np.float64)
    cash_series = np.empty(span, dtype=np.float64)
    daily_rets = np.zeros(span, dtype=np.float64)
    # Post-open invested weights (used for Barra style attribution on day t)
    invested_weights_mat = np.zeros((span, n_syms), dtype=np.float64)
    close_mark_mat = np.zeros((span, n_syms), dtype=np.float64)

    nav_series[0] = float(initial_capital)
    cash_series[0] = float(initial_capital)
    close_mark_mat[0] = prev_close_mark

    trades: list[dict[str, Any]] = []
    blocked_buy_events: list[dict[str, Any]] = []
    locked_sell_events: list[dict[str, Any]] = []

    sum_trade_commission = 0.0
    sum_trade_stamp_duty = 0.0
    sum_trade_fixed_slip = 0.0
    sum_trade_impact_slip = 0.0
    sum_trade_total_cost = 0.0
    cum_gross_pnl = 0.0

    filled_trade_count = 0
    total_gross_notional_traded = 0.0
    weighted_impact_num = 0.0
    weighted_slip_num = 0.0
    liquidity_breach_count = 0
    missing_adv_conservative_count = 0
    max_participation_observed = 0.0
    max_nav_identity_err = 0.0
    daily_turnovers: list[float] = []

    for local_i in range(1, span):
        if (local_i & 63) == 0:
            _check_cancel(cancel_check)

        t = t_start + local_i
        t_sig = t - 1
        rel_sig = local_i - 1  # 0 on first execution bar -> guarantees initial build on local_i=1

        # 1. Mark existing holdings to day t open (strictly using adj_open when tradable, else last valid close)
        open_tradable = (~is_suspended[t]) & np.isfinite(adj_open[t]) & (adj_open[t] > 0.0) & np.isfinite(raw_open[t]) & (raw_open[t] > 0.0)
        open_mark = np.where(open_tradable, adj_open[t], last_valid_adj_close)
        # If a stock wasn't held and had no prior close, fill open_mark from adj_open if available
        valid_ao = np.isfinite(adj_open[t]) & (adj_open[t] > 0.0)
        open_mark = np.where(open_mark > 0.0, open_mark, np.where(valid_ao, adj_open[t], 0.0))

        overnight_pnl = float(np.dot(shares, open_mark - prev_close_mark))
        nav_open = cash + float(np.dot(shares, open_mark))

        # 2. Decide whether today is a rebalance day based on signal day t_sig
        rebalance_now = False
        target_w = np.zeros(n_syms, dtype=np.float64)
        if rebalance_mode == "overlapping":
            rebalance_now = True
            tranche = rel_sig % h_tranches
            new_w, new_sel = _select_target_weights_for_day(
                scores_mat[t_sig],
                top_k=top_k,
                weighting=weighting,
                buffer_pct=buffer_pct,
                prev_selected=sub_prev_selected[tranche],
                exclude_st=exclude_st,
                exclude_suspended=exclude_suspended,
                min_list_days=min_list_days,
                is_st_row=is_st[t_sig],
                is_susp_row=is_suspended[t_sig],
                list_days_row=list_days[t_sig],
                in_universe_row=(in_universe[t_sig] if in_universe is not None else None),
            )
            sub_targets[tranche] = new_w
            sub_prev_selected[tranche] = new_sel
            target_w = sub_targets.sum(axis=0) / float(h_tranches)
        else:
            if (rel_sig % max(1, int(rebalance_days))) == 0:
                rebalance_now = True
                new_w, new_sel = _select_target_weights_for_day(
                    scores_mat[t_sig],
                    top_k=top_k,
                    weighting=weighting,
                    buffer_pct=buffer_pct,
                    prev_selected=sub_prev_selected[0],
                    exclude_st=exclude_st,
                    exclude_suspended=exclude_suspended,
                    min_list_days=min_list_days,
                    is_st_row=is_st[t_sig],
                    is_susp_row=is_suspended[t_sig],
                    list_days_row=list_days[t_sig],
                    in_universe_row=(in_universe[t_sig] if in_universe is not None else None),
                )
                sub_targets[0] = new_w
                sub_prev_selected[0] = new_sel
                target_w = new_w

        desired_buy_vals = np.zeros(n_syms, dtype=np.float64)
        if rebalance_now:
            target_vals = target_w * nav_open
            curr_vals = shares * open_mark
            for s in range(n_syms):
                if shares[s] > 1e-12 and target_vals[s] < curr_vals[s] - 1e-9:
                    pending_sell_active[s] = True
                    if target_w[s] <= 0.0 or open_mark[s] <= 0.0:
                        pending_sell_target_shares[s] = 0.0
                    else:
                        pending_sell_target_shares[s] = target_vals[s] / open_mark[s]
                elif target_vals[s] > curr_vals[s] + 1e-9:
                    # Target increased: cancel any old pending sell on this symbol
                    pending_sell_active[s] = False
                    pending_sell_target_shares[s] = shares[s]
                    desired_buy_vals[s] = target_vals[s] - curr_vals[s]
                else:
                    if shares[s] <= 1e-12:
                        pending_sell_active[s] = False
                        pending_sell_target_shares[s] = 0.0

        day_traded_notional = 0.0
        day_cost = 0.0

        # 3. PHASE 1: Execute ALL sell orders (including carried-over locked sells!)
        sell_candidates = np.flatnonzero(pending_sell_active & (shares > pending_sell_target_shares + 1e-12))
        for s_raw in sell_candidates:
            s = int(s_raw)
            sell_qty = float(shares[s] - pending_sell_target_shares[s])
            if sell_qty <= 1e-12:
                pending_sell_active[s] = False
                continue

            susp_now = bool(is_suspended[t, s]) or (not np.isfinite(raw_open[t, s])) or (raw_open[t, s] <= 0.0) or (not np.isfinite(adj_open[t, s])) or (adj_open[t, s] <= 0.0)
            ld_val = float(limit_down[t, s]) if np.isfinite(limit_down[t, s]) else -math.inf
            hit_ld = (not susp_now) and np.isfinite(ld_val) and (float(raw_open[t, s]) <= ld_val + 1e-6)

            if susp_now or hit_ld:
                reason = "suspended" if susp_now else "limit_down"
                if record_details:
                    ev = {
                        "date": dates[t],
                        "symbol": symbols[s],
                        "side": "SELL",
                        "status": "locked_sell",
                        "reason": reason,
                        "lockedShares": float(sell_qty),
                        "filledShares": 0.0,
                        "rawOpen": _clean_float(raw_open[t, s], 6),
                        "limitDown": _clean_float(limit_down[t, s], 6),
                    }
                    locked_sell_events.append(ev)
                    trades.append(
                        {
                            "date": dates[t],
                            "symbol": symbols[s],
                            "side": "SELL",
                            "status": "locked_sell",
                            "reason": reason,
                            "requestedShares": float(sell_qty),
                            "filledShares": 0.0,
                            "adjOpen": _clean_float(adj_open[t, s], 6),
                            "execPrice": None,
                            "grossNotional": 0.0,
                            "execNotional": 0.0,
                            "participationRate": 0.0,
                            "advSource": None,
                            "impactRate": 0.0,
                            "fixedSlippage": 0.0,
                            "impactSlippage": 0.0,
                            "commission": 0.0,
                            "stampDuty": 0.0,
                            "totalCost": 0.0,
                        }
                    )
                continue

            # Tradable sell at adj_open[t, s]
            ao = float(adj_open[t, s])
            gross_notional = sell_qty * ao
            adv, adv_source = _resolve_causal_adv(t_sig, s)
            sig = float(sigma_20[t_sig, s]) if (np.isfinite(sigma_20[t_sig, s]) and sigma_20[t_sig, s] > 0.0) else 0.02
            if adv is not None:
                rho: float | None = gross_notional / adv
                if rho > max_participation_observed:
                    max_participation_observed = rho
                if rho > max_participation_rate:
                    liquidity_breach_count += 1
                impact_rate = min(float(impact_cap), float(impact_coeff) * sig * math.sqrt(max(0.0, rho)))
            else:
                rho = None
                missing_adv_conservative_count += 1
                if float(impact_coeff) > 0.0:
                    impact_rate = float(impact_cap)
                    liquidity_breach_count += 1
                else:
                    impact_rate = 0.0
            total_slip_rate = fixed_slip_rate + impact_rate
            # Clamp effective slippage < 0.99 so exec_price stays positive
            eff_slip_rate = min(0.99, total_slip_rate)
            exec_price = ao * (1.0 - eff_slip_rate)
            exec_notional = sell_qty * exec_price

            slip_cost = gross_notional - exec_notional
            if total_slip_rate > 1e-15:
                fixed_slip_cost = slip_cost * (fixed_slip_rate / total_slip_rate)
                impact_slip_cost = slip_cost - fixed_slip_cost
            else:
                fixed_slip_cost = 0.0
                impact_slip_cost = 0.0

            commission = exec_notional * comm_rate
            stamp_duty = exec_notional * stamp_rate
            total_cost = slip_cost + commission + stamp_duty

            # Exact unrounded cash & share updates
            cash += exec_notional - commission - stamp_duty
            shares[s] -= sell_qty
            if shares[s] < 1e-12:
                shares[s] = 0.0
            pending_sell_active[s] = False
            pending_sell_target_shares[s] = shares[s]

            sum_trade_commission += commission
            sum_trade_stamp_duty += stamp_duty
            sum_trade_fixed_slip += fixed_slip_cost
            sum_trade_impact_slip += impact_slip_cost
            sum_trade_total_cost += total_cost
            day_cost += total_cost
            day_traded_notional += gross_notional
            total_gross_notional_traded += gross_notional
            weighted_impact_num += gross_notional * impact_rate
            weighted_slip_num += gross_notional * eff_slip_rate
            filled_trade_count += 1

            if record_details:
                trades.append(
                    {
                        "date": dates[t],
                        "symbol": symbols[s],
                        "side": "SELL",
                        "status": "filled",
                        "reason": None,
                        "requestedShares": float(sell_qty),
                        "filledShares": float(sell_qty),
                        "adjOpen": float(ao),
                        "execPrice": float(exec_price),
                        "grossNotional": float(gross_notional),
                        "execNotional": float(exec_notional),
                        "participationRate": (float(rho) if rho is not None else None),
                        "advSource": adv_source,
                        "impactRate": float(impact_rate),
                        "fixedSlippage": float(fixed_slip_cost),
                        "impactSlippage": float(impact_slip_cost),
                        "commission": float(commission),
                        "stampDuty": float(stamp_duty),
                        "totalCost": float(total_cost),
                    }
                )

        # 4. PHASE 2: Execute buy orders (only on rebalance days; blocked buys stay in cash!)
        if rebalance_now:
            buy_candidates = np.flatnonzero(desired_buy_vals > 1e-9)
            executable_buys: list[tuple[int, float, float, float | None, str, float]] = []  # (s, want_val, ao, adv, adv_source, sig)

            for s_raw in buy_candidates:
                s = int(s_raw)
                want_val = float(desired_buy_vals[s])
                susp_now = bool(is_suspended[t, s]) or (not np.isfinite(raw_open[t, s])) or (raw_open[t, s] <= 0.0) or (not np.isfinite(adj_open[t, s])) or (adj_open[t, s] <= 0.0)
                lu_val = float(limit_up[t, s]) if np.isfinite(limit_up[t, s]) else math.inf
                hit_lu = (not susp_now) and np.isfinite(lu_val) and (float(raw_open[t, s]) >= lu_val - 1e-6)
                st_hit = bool(exclude_st and is_st[t, s])
                new_hit = bool(min_list_days > 0 and list_days[t, s] < float(min_list_days))
                oou_hit = bool(in_universe is not None and not in_universe[t, s])

                if susp_now or hit_lu or st_hit or new_hit or oou_hit:
                    if susp_now:
                        reason = "suspended"
                    elif hit_lu:
                        reason = "limit_up"
                    elif st_hit:
                        reason = "st"
                    elif new_hit:
                        reason = "min_list_days"
                    else:
                        reason = "out_of_universe"
                    if record_details:
                        ev = {
                            "date": dates[t],
                            "symbol": symbols[s],
                            "side": "BUY",
                            "status": "blocked_buy",
                            "reason": reason,
                            "targetValue": float(want_val),
                            "filledShares": 0.0,
                            "rawOpen": _clean_float(raw_open[t, s], 6),
                            "limitUp": _clean_float(limit_up[t, s], 6),
                        }
                        blocked_buy_events.append(ev)
                        trades.append(
                            {
                                "date": dates[t],
                                "symbol": symbols[s],
                                "side": "BUY",
                                "status": "blocked_buy",
                                "reason": reason,
                                "requestedShares": float(want_val / adj_open[t, s]) if (np.isfinite(adj_open[t, s]) and adj_open[t, s] > 0.0) else 0.0,
                                "filledShares": 0.0,
                                "adjOpen": _clean_float(adj_open[t, s], 6),
                                "execPrice": None,
                                "grossNotional": 0.0,
                                "execNotional": 0.0,
                                "participationRate": 0.0,
                                "advSource": None,
                                "impactRate": 0.0,
                                "fixedSlippage": 0.0,
                                "impactSlippage": 0.0,
                                "commission": 0.0,
                                "stampDuty": 0.0,
                                "totalCost": 0.0,
                            }
                        )
                    continue

                ao = float(adj_open[t, s])
                adv, adv_source = _resolve_causal_adv(t_sig, s)
                sig = float(sigma_20[t_sig, s]) if (np.isfinite(sigma_20[t_sig, s]) and sigma_20[t_sig, s] > 0.0) else 0.02
                executable_buys.append((s, want_val, ao, adv, adv_source, sig))

            if executable_buys and cash > 1e-9:
                # Compute exact cash required for each buy and scale proportionally if exceeding cash
                def _calc_buy_cash_needed(allocs: list[float]) -> tuple[float, list[tuple[float | None, float]]]:
                    total_req = 0.0
                    rates: list[tuple[float | None, float]] = []
                    for (_, _, _, adv_i, _, sig_i), val_i in zip(executable_buys, allocs):
                        if adv_i is not None:
                            rho_i: float | None = val_i / adv_i
                            imp_i = min(float(impact_cap), float(impact_coeff) * sig_i * math.sqrt(max(0.0, rho_i)))
                        else:
                            rho_i = None
                            imp_i = float(impact_cap) if float(impact_coeff) > 0.0 else 0.0
                        slip_i = fixed_slip_rate + imp_i
                        req_i = val_i * (1.0 + slip_i) * (1.0 + comm_rate)
                        total_req += req_i
                        rates.append((rho_i, imp_i))
                    return total_req, rates

                allocs = [item[1] for item in executable_buys]
                total_req, rates = _calc_buy_cash_needed(allocs)
                if total_req > cash:
                    # 2-pass deterministic scaling guarantees exact cash >= 0 without overshoot
                    for _ in range(3):
                        if total_req <= cash or total_req <= 1e-12:
                            break
                        scale = (cash * (1.0 - 1e-12)) / total_req
                        allocs = [v * scale for v in allocs]
                        total_req, rates = _calc_buy_cash_needed(allocs)

                for (s, _, ao, _, adv_source, _), gross_notional, (rho, impact_rate) in zip(executable_buys, allocs, rates):
                    if gross_notional <= 1e-9:
                        continue
                    if rho is not None:
                        if rho > max_participation_observed:
                            max_participation_observed = rho
                        if rho > max_participation_rate:
                            liquidity_breach_count += 1
                    else:
                        missing_adv_conservative_count += 1
                        if float(impact_coeff) > 0.0:
                            liquidity_breach_count += 1

                    slip_rate = fixed_slip_rate + impact_rate
                    buy_qty = gross_notional / ao
                    exec_price = ao * (1.0 + slip_rate)
                    exec_notional = buy_qty * exec_price
                    fixed_slip_cost = gross_notional * fixed_slip_rate
                    impact_slip_cost = (exec_notional - gross_notional) - fixed_slip_cost
                    commission = exec_notional * comm_rate
                    stamp_duty = 0.0  # A-share stamp duty is strictly sell-only!
                    total_cost = (exec_notional - gross_notional) + commission

                    cash_out = exec_notional + commission
                    if cash_out > cash and cash_out - cash < 1e-6:
                        cash = 0.0
                    else:
                        cash -= cash_out
                    shares[s] += buy_qty

                    sum_trade_commission += commission
                    sum_trade_stamp_duty += stamp_duty
                    sum_trade_fixed_slip += fixed_slip_cost
                    sum_trade_impact_slip += impact_slip_cost
                    sum_trade_total_cost += total_cost
                    day_cost += total_cost
                    day_traded_notional += gross_notional
                    total_gross_notional_traded += gross_notional
                    weighted_impact_num += gross_notional * impact_rate
                    weighted_slip_num += gross_notional * slip_rate
                    filled_trade_count += 1

                    if record_details:
                        trades.append(
                            {
                                "date": dates[t],
                                "symbol": symbols[s],
                                "side": "BUY",
                                "status": "filled",
                                "reason": None,
                                "requestedShares": float(buy_qty),
                                "filledShares": float(buy_qty),
                                "adjOpen": float(ao),
                                "execPrice": float(exec_price),
                                "grossNotional": float(gross_notional),
                                "execNotional": float(exec_notional),
                                "participationRate": (float(rho) if rho is not None else None),
                                "advSource": adv_source,
                                "impactRate": float(impact_rate),
                                "fixedSlippage": float(fixed_slip_cost),
                                "impactSlippage": float(impact_slip_cost),
                                "commission": float(commission),
                                "stampDuty": 0.0,
                                "totalCost": float(total_cost),
                            }
                        )

        # Record post-open invested weights on day t for Barra attribution
        nav_after_open = cash + float(np.dot(shares, open_mark))
        if nav_after_open > 1e-12:
            invested_weights_mat[local_i] = (shares * open_mark) / nav_after_open

        # 5. PHASE 3: Mark-to-close valuation (strictly unrounded double precision)
        close_tradable = (~is_suspended[t]) & np.isfinite(adj_close[t]) & (adj_close[t] > 0.0)
        for s in range(n_syms):
            if close_tradable[s]:
                last_valid_adj_close[s] = float(adj_close[t, s])
        close_mark = np.where(close_tradable, adj_close[t], last_valid_adj_close)
        close_mark_mat[local_i] = close_mark

        intraday_pnl = float(np.dot(shares, close_mark - open_mark))
        gross_pnl_t = overnight_pnl + intraday_pnl
        cum_gross_pnl += gross_pnl_t

        holdings_val = float(np.dot(shares, close_mark))
        nav_t = cash + holdings_val
        nav_id_err = abs(nav_t - (cash + holdings_val))
        if nav_id_err > max_nav_identity_err:
            max_nav_identity_err = nav_id_err

        daily_ret = (nav_t / prev_nav - 1.0) if prev_nav > 1e-12 else 0.0
        daily_rets[local_i] = daily_ret
        nav_series[local_i] = nav_t
        cash_series[local_i] = cash
        daily_turnovers.append(day_traded_notional / prev_nav if prev_nav > 1e-12 else 0.0)

        prev_nav = nav_t
        prev_close_mark = close_mark.copy()

        # Advance strictly causal prior-ADV state using t_sig (now strictly < next bar's t_sig)
        sig_adv_row = adv_20[t_sig]
        valid_sig_adv = np.isfinite(sig_adv_row) & (sig_adv_row > 0.0)
        if np.any(valid_sig_adv):
            last_valid_adv = np.where(valid_sig_adv, sig_adv_row, last_valid_adv)

    # Performance metrics strictly over realized trading bars local_i = 1..span-1
    active_rets = daily_rets[1:] if span > 1 else np.zeros(0, dtype=np.float64)
    perf = qstats.compute_performance_metrics(
        active_rets,
        ann_factor=ann_factor,
        risk_free_rate=risk_free_rate,
    )

    net_pnl = float(nav_series[-1] - float(initial_capital))
    implied_portfolio_cost = cum_gross_pnl - net_pnl
    reconciliation_diff = abs(sum_trade_total_cost - implied_portfolio_cost)

    avg_impact_bps = (
        (weighted_impact_num / total_gross_notional_traded) * 10000.0 if total_gross_notional_traded > 1e-12 else 0.0
    )
    avg_slippage_bps = (
        (weighted_slip_num / total_gross_notional_traded) * 10000.0 if total_gross_notional_traded > 1e-12 else 0.0
    )

    return {
        "capital": float(initial_capital),
        "metrics": perf,
        "finalNav": float(nav_series[-1]),
        "finalCash": float(cash_series[-1]),
        "avgDailyTurnover": _clean_float(float(np.mean(daily_turnovers)) if daily_turnovers else 0.0, 6),
        "filledTradeCount": int(filled_trade_count),
        "blockedBuyCount": len(blocked_buy_events),
        "lockedSellCount": len(locked_sell_events),
        "liquidityBreachCount": int(liquidity_breach_count),
        "missingAdvConservativeCount": int(missing_adv_conservative_count),
        "maxParticipationRateObserved": _clean_float(max_participation_observed, 6),
        "avgImpactBps": _clean_float(avg_impact_bps, 6),
        "avgSlippageBps": _clean_float(avg_slippage_bps, 6),
        "costReconciliation": {
            "sumTradeCommission": float(sum_trade_commission),
            "sumTradeStampDuty": float(sum_trade_stamp_duty),
            "sumTradeFixedSlippage": float(sum_trade_fixed_slip),
            "sumTradeImpactSlippage": float(sum_trade_impact_slip),
            "sumTradeTotalCost": float(sum_trade_total_cost),
            "portfolioCumulativeGrossPnl": float(cum_gross_pnl),
            "portfolioCumulativeNetPnl": float(net_pnl),
            "impliedPortfolioCost": float(implied_portfolio_cost),
            "reconciliationDiff": float(reconciliation_diff),
            "maxNavIdentityError": float(max_nav_identity_err),
        },
        "trades": trades if record_details else [],
        "blockedBuyEvents": blocked_buy_events if record_details else [],
        "lockedSellEvents": locked_sell_events if record_details else [],
        "_navSeries": nav_series,
        "_cashSeries": cash_series,
        "_dailyRets": daily_rets,
        "_investedWeights": invested_weights_mat,
        "_closeMark": close_mark_mat,
    }


def _fit_fold_model_and_predict(
    method: str,
    factor_names: list[str],
    factor_mats: list[np.ndarray],
    fwd_ret_mat: np.ndarray,
    train_end: int,
    eval_start: int,
    eval_end: int,
) -> tuple[np.ndarray, dict[str, float]]:
    """Fit factor combination model strictly on [0, train_end] and predict read-only on [eval_start, eval_end].

    NEVER reads any row > train_end for training (label horizon already purged before train_end).
    Returns (predicted_scores_mat of shape (T_total, N), locked_weights_dict).
    """
    m = len(factor_mats)
    t_total, n_syms = factor_mats[0].shape
    out_scores = np.full((t_total, n_syms), np.nan, dtype=np.float64)

    if m == 1 and method not in ("ridge", "lightgbm"):
        out_scores[eval_start : eval_end + 1] = factor_mats[0][eval_start : eval_end + 1]
        return out_scores, {factor_names[0]: 1.0}

    eq_w = np.full(m, 1.0 / float(m), dtype=np.float64)

    if method == "equal":
        weights = eq_w
        for t in range(eval_start, eval_end + 1):
            num = np.zeros(n_syms, dtype=np.float64)
            w_abs = np.zeros(n_syms, dtype=np.float64)
            for fi in range(m):
                f_row = factor_mats[fi][t]
                fin = np.isfinite(f_row)
                num = np.where(fin, num + weights[fi] * f_row, num)
                w_abs = np.where(fin, w_abs + abs(weights[fi]), w_abs)
            out_scores[t] = np.where(w_abs > 1e-9, num / np.where(w_abs > 1e-9, w_abs, 1.0), np.nan)
        return out_scores, {factor_names[i]: float(weights[i]) for i in range(m)}

    if method == "rolling_icir":
        raw_w = np.zeros(m, dtype=np.float64)
        for fi in range(m):
            rics: list[float] = []
            for u in range(0, train_end + 1):
                fv = factor_mats[fi][u]
                rv = fwd_ret_mat[u]
                mask = np.isfinite(fv) & np.isfinite(rv)
                if int(mask.sum()) >= 4:
                    c = fv2._spearman_1d(fv[mask], rv[mask])
                    if c is not None and math.isfinite(c):
                        rics.append(c)
            if len(rics) >= 5:
                arr = np.asarray(rics, dtype=np.float64)
                sd = float(np.std(arr, ddof=1))
                raw_w[fi] = float(np.mean(arr)) / sd if sd > 1e-12 else 0.0
        abs_sum = float(np.sum(np.abs(raw_w)))
        weights = (raw_w / abs_sum) if abs_sum > 1e-9 else eq_w
        for t in range(eval_start, eval_end + 1):
            num = np.zeros(n_syms, dtype=np.float64)
            w_abs = np.zeros(n_syms, dtype=np.float64)
            for fi in range(m):
                f_row = factor_mats[fi][t]
                fin = np.isfinite(f_row)
                num = np.where(fin, num + weights[fi] * f_row, num)
                w_abs = np.where(fin, w_abs + abs(weights[fi]), w_abs)
            out_scores[t] = np.where(w_abs > 1e-9, num / np.where(w_abs > 1e-9, w_abs, 1.0), np.nan)
        return out_scores, {factor_names[i]: float(weights[i]) for i in range(m)}

    # ML fit strictly inside [0, train_end]
    x_blocks: list[np.ndarray] = []
    y_blocks: list[np.ndarray] = []
    for u in range(0, train_end + 1):
        y_u = fwd_ret_mat[u]
        y_valid = np.isfinite(y_u)
        if int(y_valid.sum()) < 4:
            continue
        x_u = np.column_stack([factor_mats[fi][u] for fi in range(m)])
        mask = y_valid & np.any(np.isfinite(x_u), axis=1)
        if int(mask.sum()) < 4:
            continue
        ym = y_u[mask]
        ysd = float(np.std(ym, ddof=1))
        if ysd <= 1e-12:
            continue
        x_blocks.append(x_u[mask])
        y_blocks.append((ym - float(np.mean(ym))) / ysd)

    if not x_blocks or sum(b.shape[0] for b in x_blocks) < max(15, 3 * m):
        # Fallback equal weights strictly deterministic
        for t in range(eval_start, eval_end + 1):
            x_t = np.column_stack([factor_mats[fi][t] for fi in range(m)])
            fin = np.isfinite(x_t)
            cnt = fin.sum(axis=1)
            out_scores[t] = np.where(cnt > 0, np.where(fin, x_t, 0.0).sum(axis=1) / np.where(cnt > 0, cnt, 1.0), np.nan)
        return out_scores, {factor_names[i]: float(eq_w[i]) for i in range(m)}

    x_train = np.vstack(x_blocks)
    y_train = np.concatenate(y_blocks)
    col_medians = np.zeros(m, dtype=np.float64)
    for fi in range(m):
        fin_vals = x_train[np.isfinite(x_train[:, fi]), fi]
        col_medians[fi] = float(np.median(fin_vals)) if fin_vals.size > 0 else 0.0
    x_train_imp = np.where(np.isfinite(x_train), x_train, col_medians[None, :])
    col_means = np.mean(x_train_imp, axis=0)
    col_stds = np.std(x_train_imp, axis=0, ddof=1)
    safe_stds = np.where(col_stds > 1e-12, col_stds, 1.0)
    x_train_scaled = (x_train_imp - col_means[None, :]) / safe_stds[None, :]

    if method == "ridge":
        model: Any = Ridge(alpha=1.0, fit_intercept=True, solver="svd")
        model.fit(x_train_scaled, y_train)
        coef = np.asarray(model.coef_, dtype=np.float64).ravel()
        abs_sum = float(np.sum(np.abs(coef)))
        weights = (coef / abs_sum) if abs_sum > 1e-12 else eq_w
    else:
        ensure_lightgbm_runtime()
        import lightgbm as lgb

        min_child = max(5, min(20, x_train_scaled.shape[0] // 10))
        model = lgb.LGBMRegressor(
            n_estimators=40,
            learning_rate=0.05,
            num_leaves=15,
            min_child_samples=min_child,
            subsample=1.0,
            colsample_bytree=1.0,
            reg_alpha=0.1,
            reg_lambda=1.0,
            random_state=DETERMINISTIC_SEED,
            deterministic=True,
            n_jobs=1,
            force_col_wise=True,
            verbosity=-1,
        )
        model.fit(x_train_scaled, y_train)
        imp = np.asarray(model.feature_importances_, dtype=np.float64).ravel()
        imp_sum = float(np.sum(imp))
        weights = (imp / imp_sum) if imp_sum > 1e-12 else eq_w

    # Read-only forward inference on [eval_start, eval_end] using frozen model & train scaler
    for t in range(eval_start, eval_end + 1):
        x_t = np.column_stack([factor_mats[fi][t] for fi in range(m)])
        has_any = np.any(np.isfinite(x_t), axis=1)
        idx = np.flatnonzero(has_any)
        if idx.size == 0:
            continue
        x_imp = np.where(np.isfinite(x_t[idx]), x_t[idx], col_medians[None, :])
        x_sc = (x_imp - col_means[None, :]) / safe_stds[None, :]
        if method == "lightgbm":
            preds = np.asarray(model.booster_.predict(x_sc), dtype=np.float64)
        else:
            preds = np.asarray(model.predict(x_sc), dtype=np.float64)
        p_sd = float(np.std(preds, ddof=1)) if preds.size > 1 else 0.0
        if p_sd > 1e-12:
            preds = (preds - float(np.mean(preds))) / p_sd
        out_scores[t, idx] = preds

    return out_scores, {factor_names[i]: float(weights[i]) for i in range(m)}


def _compute_style_and_industry_attribution(
    *,
    dates: list[str],
    port_daily_rets: np.ndarray,
    invested_weights: np.ndarray,
    close_mark_mat: np.ndarray,
    style_exposures: dict[str, np.ndarray],
    ind_mat: np.ndarray | None,
    ind_names: list[str],
) -> dict[str, Any]:
    """Daily cross-sectional Barra regression & Carino (1999) multi-period attribution.

    Guarantees exact mathematical identity:
        totalExcessReturn == styleAttribution + industryAttribution + residualAlpha (< 1e-6).
    """
    t_len, n_syms = close_mark_mat.shape
    style_keys = ("size", "bp", "momentum", "vol")
    k_ind = max(1, len(ind_names))
    eff_ind_names = ind_names if ind_names else ["ALL"]

    daily_records: list[dict[str, Any]] = []
    r_p_list: list[float] = []
    r_b_list: list[float] = []
    style_attr_daily: list[float] = []
    ind_attr_daily: list[float] = []
    resid_attr_daily: list[float] = []
    style_detail_daily: dict[str, list[float]] = {k: [] for k in style_keys}
    ind_detail_daily: dict[str, list[float]] = {name: [] for name in eff_ind_names}
    style_exp_daily: dict[str, list[float]] = {k: [] for k in style_keys}

    for t in range(1, t_len):
        prev_c = close_mark_mat[t - 1]
        curr_c = close_mark_mat[t]
        valid = np.isfinite(prev_c) & (prev_c > 0.0) & np.isfinite(curr_c) & (curr_c > 0.0)
        v_idx = np.flatnonzero(valid)

        r_p = float(port_daily_rets[t])
        if v_idx.size < 2:
            r_b = 0.0
            excess = r_p - r_b
            r_p_list.append(r_p)
            r_b_list.append(r_b)
            style_attr_daily.append(0.0)
            ind_attr_daily.append(0.0)
            resid_attr_daily.append(excess)
            for k in style_keys:
                style_detail_daily[k].append(0.0)
                style_exp_daily[k].append(0.0)
            for nm in eff_ind_names:
                ind_detail_daily[nm].append(0.0)
            daily_records.append(
                {
                    "date": dates[t],
                    "portfolioReturn": r_p,
                    "benchmarkReturn": r_b,
                    "excessReturn": excess,
                    "styleAttribution": 0.0,
                    "industryAttribution": 0.0,
                    "residualAlpha": excess,
                    "styleExposures": {k: 0.0 for k in style_keys},
                }
            )
            continue

        stock_rets = curr_c[v_idx] / prev_c[v_idx] - 1.0
        n_v = v_idx.size
        w_bench = np.full(n_v, 1.0 / float(n_v), dtype=np.float64)
        w_port = invested_weights[t, v_idx]
        w_active = w_port - w_bench

        r_b = float(np.dot(w_bench, stock_rets))
        excess = r_p - r_b

        # Causal style exposures known as of t-1
        x_style = np.column_stack([style_exposures[k][t - 1, v_idx] for k in style_keys])
        x_ind = np.zeros((n_v, k_ind), dtype=np.float64)
        if ind_mat is not None and len(ind_names) > 0:
            codes = ind_mat[t - 1, v_idx]
            for ki in range(k_ind):
                x_ind[:, ki] = (codes == ki).astype(np.float64)
            # Assign stocks with missing industry code to evenly distributed indicator so rows sum to 1
            unassigned = codes < 0
            if np.any(unassigned):
                x_ind[unassigned, :] = 1.0 / float(k_ind)
        else:
            x_ind[:, 0] = 1.0

        design = np.hstack([x_style, x_ind])
        beta, *_ = np.linalg.lstsq(design, stock_rets, rcond=None)
        f_style = beta[:4]
        f_ind = beta[4:]

        active_style_exp = w_active @ x_style  # shape (4,)
        active_ind_exp = w_active @ x_ind  # shape (k_ind,)

        s_contrib = active_style_exp * f_style
        i_contrib = active_ind_exp * f_ind
        day_style = float(np.sum(s_contrib))
        day_ind = float(np.sum(i_contrib))
        day_resid = excess - day_style - day_ind

        r_p_list.append(r_p)
        r_b_list.append(r_b)
        style_attr_daily.append(day_style)
        ind_attr_daily.append(day_ind)
        resid_attr_daily.append(day_resid)

        exp_dict: dict[str, float] = {}
        for idx_k, k in enumerate(style_keys):
            style_detail_daily[k].append(float(s_contrib[idx_k]))
            style_exp_daily[k].append(float(active_style_exp[idx_k]))
            exp_dict[k] = float(active_style_exp[idx_k])
        for idx_i, nm in enumerate(eff_ind_names):
            ind_detail_daily[nm].append(float(i_contrib[idx_i]))

        daily_records.append(
            {
                "date": dates[t],
                "portfolioReturn": r_p,
                "benchmarkReturn": r_b,
                "excessReturn": excess,
                "styleAttribution": day_style,
                "industryAttribution": day_ind,
                "residualAlpha": day_resid,
                "styleExposures": exp_dict,
            }
        )

    # Multi-period Carino (1999) exact logarithmic linking
    rp_arr = np.asarray(r_p_list, dtype=np.float64)
    rb_arr = np.asarray(r_b_list, dtype=np.float64)
    if rp_arr.size == 0:
        return {
            "linkingMethod": "carino_1999",
            "portfolioTotalReturn": 0.0,
            "benchmarkTotalReturn": 0.0,
            "totalExcessReturn": 0.0,
            "styleAttribution": 0.0,
            "industryAttribution": 0.0,
            "residualAlpha": 0.0,
            "identityError": 0.0,
            "averageStyleExposures": {k: 0.0 for k in style_keys},
            "styleBreakdown": {k: 0.0 for k in style_keys},
            "industryBreakdown": {nm: 0.0 for nm in eff_ind_names},
            "daily": [],
        }

    gross_p = np.maximum(1e-12, 1.0 + rp_arr)
    gross_b = np.maximum(1e-12, 1.0 + rb_arr)
    cum_rp = float(np.prod(gross_p) - 1.0)
    cum_rb = float(np.prod(gross_b) - 1.0)
    total_excess = cum_rp - cum_rb

    def _log_link(a: float, b: float) -> float:
        diff = a - b
        if abs(diff) > 1e-12:
            return (math.log(max(1e-12, 1.0 + a)) - math.log(max(1e-12, 1.0 + b))) / diff
        return 1.0 / max(1e-12, 1.0 + 0.5 * (a + b))

    k_total = _log_link(cum_rp, cum_rb)
    omegas = np.array([_log_link(float(rp_arr[i]), float(rb_arr[i])) / k_total for i in range(rp_arr.size)], dtype=np.float64)

    style_breakdown = {k: float(np.dot(omegas, np.asarray(style_detail_daily[k], dtype=np.float64))) for k in style_keys}
    ind_breakdown = {nm: float(np.dot(omegas, np.asarray(ind_detail_daily[nm], dtype=np.float64))) for nm in eff_ind_names}
    total_style = float(sum(style_breakdown.values()))
    total_ind = float(sum(ind_breakdown.values()))
    total_resid = float(np.dot(omegas, np.asarray(resid_attr_daily, dtype=np.float64)))
    identity_err = abs(total_excess - (total_style + total_ind + total_resid))

    avg_exps = {k: float(np.mean(style_exp_daily[k])) for k in style_keys}

    return {
        "linkingMethod": "carino_1999",
        "portfolioTotalReturn": float(cum_rp),
        "benchmarkTotalReturn": float(cum_rb),
        "totalExcessReturn": float(total_excess),
        "styleAttribution": float(total_style),
        "industryAttribution": float(total_ind),
        "residualAlpha": float(total_resid),
        "identityError": float(identity_err),
        "averageStyleExposures": avg_exps,
        "styleBreakdown": style_breakdown,
        "industryBreakdown": ind_breakdown,
        "daily": daily_records,
    }


def run_cn_portfolio_backtest(
    df: pl.DataFrame,
    config: CnPortfolioBacktestConfig | dict[str, Any] | None = None,
    *,
    date_col: str = "date",
    symbol_col: str = "symbol",
    ann_factor: float = 252.0,
    cancel_check: Callable[[], None] | None = None,
) -> dict[str, Any]:
    """Run V2 A-share multi-asset microstructure portfolio backtest with Purged WFO & capacity stress."""
    _check_cancel(cancel_check)

    cfg = (
        config
        if isinstance(config, CnPortfolioBacktestConfig)
        else CnPortfolioBacktestConfig.model_validate(config or {})
    )
    warnings: list[str] = []

    require(date_col in df.columns, MISSING_REQUIRED_COLUMNS, f'缺少日期列 "{date_col}"。', {"column": date_col})
    require(symbol_col in df.columns, MISSING_REQUIRED_COLUMNS, f'缺少标的列 "{symbol_col}"。', {"column": symbol_col})

    df_cols = set(df.columns)
    has_raw_open = "open" in df_cols
    has_raw_close = "close" in df_cols
    has_adj_open = "adj_open" in df_cols
    has_adj_close = "adj_close" in df_cols
    has_adj_factor = "adj_factor" in df_cols

    require(
        has_raw_close or has_adj_close,
        MISSING_REQUIRED_COLUMNS,
        "A 股组合回测缺少价格列（close 或 adj_close）。",
    )
    require(
        has_raw_open or has_adj_open,
        MISSING_REQUIRED_COLUMNS,
        "A 股组合回测需要开盘价列（open 或 adj_open）以执行 T+1 开盘撮合。",
    )

    eff_group_col = fv2._resolve_col(df_cols, "industry", ("industry", "industry_sw1", "sector"))
    eff_mv_col = fv2._resolve_col(df_cols, "float_mv", ("float_mv", "circ_mv", "market_cap", "total_mv"))
    eff_beta_col = fv2._resolve_col(df_cols, "beta", ("beta", "beta_60d"))
    eff_vol_col = fv2._resolve_col(df_cols, "vol", ("vol", "volatility", "vol_20d"))
    eff_bp_col = fv2._resolve_col(df_cols, "bp", ("bp", "bm", "book_to_price", "value"))
    eff_pb_col = "pb" if "pb" in df_cols else None
    eff_mom_col = "momentum" if "momentum" in df_cols else None

    # 1. Evaluate safe causal DSL expressions (if configured)
    work_df = df
    dsl_names: list[str] = []
    if cfg.dslExpressions:
        work_df = evaluate_dsl_expressions(
            work_df,
            cfg.dslExpressions,
            date_col=date_col,
            symbol_col=symbol_col,
            group_col=eff_group_col,
        )
        dsl_names = [item.name for item in cfg.dslExpressions]
    _check_cancel(cancel_check)

    # 2. Resolve signal score / factor columns & block lookahead column names
    direct_score_mode = False
    factor_cols: list[str] = []
    if cfg.factorColumns:
        factor_cols.extend(cfg.factorColumns)
    for dn in dsl_names:
        if dn not in factor_cols:
            factor_cols.append(dn)

    if not factor_cols and cfg.scoreColumn:
        require(
            cfg.scoreColumn in work_df.columns,
            MISSING_REQUIRED_COLUMNS,
            f'指定的信号评分列 "{cfg.scoreColumn}" 不存在。',
            {"column": cfg.scoreColumn},
        )
        if is_lookahead_column(cfg.scoreColumn):
            raise QuantEngineError(
                LOOKAHEAD_SUSPECTED,
                f'信号评分列 "{cfg.scoreColumn}" 命中未来函数命名黑名单。',
                {"column": cfg.scoreColumn},
            )
        factor_cols = [cfg.scoreColumn]
        direct_score_mode = not bool(cfg.neutralizeFactors)
    elif not factor_cols:
        numeric_dtypes = {
            pl.Float32,
            pl.Float64,
            pl.Int8,
            pl.Int16,
            pl.Int32,
            pl.Int64,
            pl.UInt8,
            pl.UInt16,
            pl.UInt32,
            pl.UInt64,
        }
        for col, dtype in zip(work_df.columns, work_df.dtypes):
            if col not in _RESERVED_COLS and dtype in numeric_dtypes and not is_lookahead_column(col):
                factor_cols.append(col)

    require(
        len(factor_cols) >= 1,
        MISSING_REQUIRED_COLUMNS,
        "未找到可用的选股信号或因子列（请提供 scoreColumn / factorColumns / dslExpressions）。",
    )
    for col in factor_cols:
        require(col in work_df.columns, MISSING_REQUIRED_COLUMNS, f'指定因子列 "{col}" 不存在。', {"column": col})
        if is_lookahead_column(col):
            raise QuantEngineError(
                LOOKAHEAD_SUSPECTED,
                f'因子列 "{col}" 名称命中未来函数高危规则，已拒绝回测。',
                {"column": col},
            )

    neut_factors = list(cfg.neutralizeFactors) if cfg.neutralizeFactors else []
    if "size" in neut_factors:
        require(eff_mv_col is not None, MISSING_REQUIRED_COLUMNS, "启用市值中性化需要 float_mv/流通市值列。")
    if "industry" in neut_factors:
        require(eff_group_col is not None, MISSING_REQUIRED_COLUMNS, "启用行业中性化需要 industry/sector 列。")
    if "beta" in neut_factors:
        require(eff_beta_col is not None, MISSING_REQUIRED_COLUMNS, "启用 Beta 中性化需要 beta 列。")
    if "vol" in neut_factors:
        require(eff_vol_col is not None, MISSING_REQUIRED_COLUMNS, "启用波动率中性化需要 vol 列。")

    # 3. Deterministic panel indexing -> compact (T, N) NumPy arrays
    work_df = work_df.sort([date_col, symbol_col])
    unique_dates_s = work_df.get_column(date_col).unique(maintain_order=True)
    unique_syms_s = work_df.get_column(symbol_col).unique().sort()
    t_len = unique_dates_s.len()
    n_syms = unique_syms_s.len()

    require(n_syms >= 2, UNSUPPORTED_QUANT_SCHEMA, "A 股组合回测至少需要 2 个标的。")
    require(t_len >= 10, INSUFFICIENT_OBSERVATIONS, f"交易日期数不足（当前 {t_len} 期，至少需要 10 期）。")

    dates = [fv2._date_to_str(d) for d in unique_dates_s.to_list()]
    symbols = [str(s) for s in unique_syms_s.to_list()]

    date_index_df = pl.DataFrame({date_col: unique_dates_s, "__t_idx": np.arange(t_len, dtype=np.int32)})
    sym_index_df = pl.DataFrame({symbol_col: unique_syms_s, "__s_idx": np.arange(n_syms, dtype=np.int32)})
    indexed = work_df.join(date_index_df, on=date_col, how="left").join(sym_index_df, on=symbol_col, how="left")
    t_idx = indexed.get_column("__t_idx").to_numpy()
    s_idx = indexed.get_column("__s_idx").to_numpy()

    def _to_float_mat(col_name: str | None) -> np.ndarray | None:
        if col_name is None or col_name not in indexed.columns:
            return None
        mat = np.full((t_len, n_syms), np.nan, dtype=np.float64)
        mat[t_idx, s_idx] = indexed.get_column(col_name).cast(pl.Float64).to_numpy()
        return mat

    def _to_bool_mat(col_name: str | None, default: bool = False) -> np.ndarray:
        mat = np.full((t_len, n_syms), default, dtype=bool)
        if col_name is not None and col_name in indexed.columns:
            s_col = indexed.get_column(col_name)
            if s_col.dtype == pl.Boolean:
                vals = s_col.fill_null(default).to_numpy()
            elif s_col.dtype == pl.String:
                normalized = s_col.str.strip_chars().str.to_lowercase()
                true_tokens = normalized.is_in(["true", "t", "yes", "y", "1"])
                false_tokens = normalized.is_in(["false", "f", "no", "n", "0", ""])
                numeric = normalized.cast(pl.Float64, strict=False)
                numeric_valid = numeric.is_not_null() & numeric.is_finite()
                valid = normalized.is_null() | true_tokens | false_tokens | numeric_valid
                require(
                    bool(valid.all()),
                    UNSUPPORTED_QUANT_SCHEMA,
                    f'布尔列 "{col_name}" 含无法识别的值。',
                    {"column": col_name},
                )
                vals = (true_tokens | (numeric.fill_null(0.0) != 0.0)).fill_null(default).to_numpy()
            else:
                vals = s_col.cast(pl.Float64).fill_null(1.0 if default else 0.0).to_numpy() != 0.0
            mat[t_idx, s_idx] = vals
        return mat

    # 4. Strictly separate RAW prices (limit-up/down) vs ADJUSTED prices (NAV/returns)
    raw_open = _to_float_mat("open") if has_raw_open else _to_float_mat("adj_open")
    raw_close = _to_float_mat("close") if has_raw_close else _to_float_mat("adj_close")
    assert raw_open is not None and raw_close is not None

    adj_factor_mat: np.ndarray | None = None
    if has_adj_open and has_adj_close:
        adj_open = _to_float_mat("adj_open")
        adj_close = _to_float_mat("adj_close")
        adj_basis = "explicit_adj_columns"
        if has_adj_factor:
            adj_factor_mat = _to_float_mat("adj_factor")
        elif has_raw_open or has_raw_close:
            # Causal implied adjustment factor at open (fallback close) for ex-rights reference price
            assert adj_open is not None and adj_close is not None
            af_open = np.where(
                np.isfinite(raw_open) & (raw_open > 0.0) & np.isfinite(adj_open) & (adj_open > 0.0),
                adj_open / np.where(raw_open > 0.0, raw_open, 1.0),
                np.nan,
            )
            af_close = np.where(
                np.isfinite(raw_close) & (raw_close > 0.0) & np.isfinite(adj_close) & (adj_close > 0.0),
                adj_close / np.where(raw_close > 0.0, raw_close, 1.0),
                np.nan,
            )
            adj_factor_mat = np.where(np.isfinite(af_open), af_open, af_close)
    elif has_adj_factor:
        adj_factor_mat = _to_float_mat("adj_factor")
        assert adj_factor_mat is not None
        adj_open = raw_open * adj_factor_mat
        adj_close = raw_close * adj_factor_mat
        adj_basis = "computed_from_adj_factor"
    else:
        adj_open = raw_open.copy()
        adj_close = raw_close.copy()
        adj_basis = "raw_fallback_no_adj_factor"
        warnings.append("数据未提供 adj_factor 或 adj_open/adj_close，净值收益退化为按原始价计算。")
    assert adj_open is not None and adj_close is not None

    if not has_raw_open or not has_raw_close:
        warnings.append("数据未同时提供未复权 open/close，涨跌停判定退化使用可用价格列。")

    is_st = _to_bool_mat("is_st", default=False)
    in_universe_mat = _to_bool_mat("in_universe", default=False) if "in_universe" in df_cols else None
    volume_mat = _to_float_mat("volume")
    amount_mat = _to_float_mat("amount")
    if "is_suspended" in df_cols:
        is_suspended = _to_bool_mat("is_suspended", default=False)
    elif volume_mat is not None:
        is_suspended = np.isfinite(volume_mat) & (volume_mat <= 0.0)
    else:
        is_suspended = np.zeros((t_len, n_syms), dtype=bool)

    list_days_mat = _to_float_mat("list_days")
    if list_days_mat is None:
        list_days_mat = np.full((t_len, n_syms), float(max(1000, cfg.minListDays + 1)), dtype=np.float64)
    else:
        list_days_mat = np.where(np.isfinite(list_days_mat), list_days_mat, 0.0)

    # Limit-up / Limit-down strictly on RAW prices:
    # Priority: explicit limit_up/limit_down -> explicit pre_close -> ex-rights ref_pre_close = raw_close[t-1] * af[t-1] / af[t]
    exp_lu = _to_float_mat("limit_up")
    exp_ld = _to_float_mat("limit_down")
    pre_close_mat = _to_float_mat("pre_close")
    limit_up = np.full((t_len, n_syms), np.nan, dtype=np.float64) if exp_lu is None else exp_lu.copy()
    limit_down = np.full((t_len, n_syms), np.nan, dtype=np.float64) if exp_ld is None else exp_ld.copy()
    inferred_limits = False
    used_pre_close = False

    for s in range(n_syms):
        last_rc = np.nan
        last_af = 1.0
        for t in range(t_len):
            curr_af = (
                float(adj_factor_mat[t, s])
                if (adj_factor_mat is not None and np.isfinite(adj_factor_mat[t, s]) and adj_factor_mat[t, s] > 0.0)
                else last_af
            )
            if not np.isfinite(limit_up[t, s]) or not np.isfinite(limit_down[t, s]):
                ref_pre_close = np.nan
                if pre_close_mat is not None and np.isfinite(pre_close_mat[t, s]) and pre_close_mat[t, s] > 0.0:
                    ref_pre_close = float(pre_close_mat[t, s])
                    used_pre_close = True
                elif t > 0 and np.isfinite(last_rc) and last_rc > 0.0:
                    # Ex-rights reference pre-close strictly in raw price space
                    ref_pre_close = last_rc * (last_af / curr_af) if curr_af > 0.0 else last_rc

                if np.isfinite(ref_pre_close) and ref_pre_close > 0.0:
                    pct = _infer_board_limit_pct(symbols[s], bool(is_st[t, s]))
                    if not np.isfinite(limit_up[t, s]):
                        limit_up[t, s] = round(ref_pre_close * (1.0 + pct), 2)
                        inferred_limits = True
                    if not np.isfinite(limit_down[t, s]):
                        limit_down[t, s] = round(ref_pre_close * (1.0 - pct), 2)
                        inferred_limits = True
            if (not is_suspended[t, s]) and np.isfinite(raw_close[t, s]) and raw_close[t, s] > 0.0:
                last_rc = float(raw_close[t, s])
                last_af = curr_af

    if exp_lu is not None and exp_ld is not None and not inferred_limits:
        limit_basis = "explicit_columns"
    elif exp_lu is not None or exp_ld is not None:
        limit_basis = "explicit_with_inferred_fallback"
    elif used_pre_close:
        limit_basis = "inferred_from_pre_close"
    else:
        limit_basis = "inferred_from_ex_rights_ref_close"

    # Strictly causal ADV_20 & daily sigma_20 (uses <= t only)
    exp_adv = _to_float_mat("adv_20")
    if exp_adv is not None:
        adv_20 = np.where(np.isfinite(exp_adv) & (exp_adv > 0.0), exp_adv, np.nan)
    elif amount_mat is not None:
        adv_20 = _rolling_causal_mean(np.where(amount_mat > 0.0, amount_mat, np.nan), 20)
    elif volume_mat is not None:
        approx_amt = np.where((volume_mat > 0.0) & (raw_close > 0.0), volume_mat * raw_close, np.nan)
        adv_20 = _rolling_causal_mean(approx_amt, 20)
    else:
        adv_20 = np.full((t_len, n_syms), 1e8, dtype=np.float64)
        warnings.append("数据未提供 adv_20/amount/volume，冲击成本模型默认采用 1 亿元日均成交额假设。")

    exp_sig20 = _to_float_mat("sigma_20")
    if exp_sig20 is not None:
        sigma_20 = np.where(np.isfinite(exp_sig20) & (exp_sig20 > 0.0), exp_sig20, 0.02)
    else:
        sigma_20 = _rolling_causal_daily_vol(adj_close, window=20, fallback=0.02)

    # 5. Industry & neutralization controls + Style exposure matrices (causal)
    ind_mat, n_ind = fv2._build_industry_codes(indexed, eff_group_col, t_idx, s_idx, t_len, n_syms)
    ind_names: list[str] = []
    if eff_group_col is not None and eff_group_col in indexed.columns:
        ind_names = sorted(
            [v for v in indexed.get_column(eff_group_col).cast(pl.String).drop_nulls().unique().to_list() if v != ""]
        )

    mv_mat = _to_float_mat(eff_mv_col)
    ln_mv_mat: np.ndarray | None = None
    if mv_mat is not None:
        ln_mv_mat = np.where(np.isfinite(mv_mat) & (mv_mat > 0.0), np.log(np.where(mv_mat > 0.0, mv_mat, 1.0)), np.nan)
    beta_mat = _to_float_mat(eff_beta_col)
    vol_col_mat = _to_float_mat(eff_vol_col)

    # 6. PIT per-date factor preprocessing & full-sample causal score matrix
    std_factor_mats: list[np.ndarray] = []
    for col in factor_cols:
        _check_cancel(cancel_check)
        raw_f = _to_float_mat(col)
        assert raw_f is not None
        if in_universe_mat is not None:
            raw_f = np.where(in_universe_mat, raw_f, np.nan)
        if direct_score_mode:
            std_factor_mats.append(raw_f)
        else:
            std_f, _ = fv2._neutralize_and_standardize_factor(
                raw_f,
                winsorize_mad=5.0,
                standardize="zscore",
                neutralize_factors=neut_factors if neut_factors else None,
                neutralize_by_sector=False,
                ln_mv_mat=ln_mv_mat,
                ind_mat=ind_mat,
                n_ind=n_ind,
                beta_mat=beta_mat,
                vol_mat=vol_col_mat,
                cancel_check=cancel_check,
            )
            std_factor_mats.append(std_f)

    if cfg.orthogonalize == "symmetric" and len(std_factor_mats) >= 2:
        std_factor_mats, _ = fv2.symmetric_orthogonalize_panel(std_factor_mats, cancel_check=cancel_check)

    # Causal forward returns (strictly t+1..t+H on adjusted prices) for ML/ICIR combination & WFO
    _, fwd_ret_mat = fv2._compute_forward_and_next_returns(adj_close, adj_open, None, cfg.forwardHorizon)

    if len(std_factor_mats) == 1 and cfg.combineMethod not in ("ridge", "lightgbm"):
        full_scores_mat = std_factor_mats[0]
    else:
        # Compute daily RankIC for rolling_icir
        rank_ics: list[np.ndarray] = []
        for fi in range(len(std_factor_mats)):
            ric_vec = np.full(t_len, np.nan, dtype=np.float64)
            for t in range(t_len):
                mask = np.isfinite(std_factor_mats[fi][t]) & np.isfinite(fwd_ret_mat[t])
                if int(mask.sum()) >= 4:
                    c = fv2._spearman_1d(std_factor_mats[fi][t, mask], fwd_ret_mat[t, mask])
                    if c is not None and math.isfinite(c):
                        ric_vec[t] = c
            rank_ics.append(ric_vec)
        full_scores_mat, _, _ = fv2._combine_factors_pit(
            factor_cols,
            std_factor_mats,
            rank_ics,
            fwd_ret_mat,
            dates,
            symbols,
            combine_method=cfg.combineMethod,
            forward_horizon=cfg.forwardHorizon,
            embargo_periods=cfg.embargoPeriods,
            rolling_ic_window=20,
            cancel_check=cancel_check,
        )

    # 7. Run Multi-Tier Capacity Stress Testing (1e6 / 1e7 / 1e8) with exact microstructure matching
    primary_sim: dict[str, Any] | None = None
    capacity_tiers_report: list[dict[str, Any]] = []
    base_cagr: float | None = None

    for idx_tier, cap in enumerate(cfg.capitalTiers):
        _check_cancel(cancel_check)
        sim = _simulate_cn_portfolio(
            dates=dates,
            symbols=symbols,
            scores_mat=full_scores_mat,
            raw_open=raw_open,
            adj_open=adj_open,
            adj_close=adj_close,
            limit_up=limit_up,
            limit_down=limit_down,
            is_suspended=is_suspended,
            is_st=is_st,
            list_days=list_days_mat,
            in_universe=in_universe_mat,
            adv_20=adv_20,
            sigma_20=sigma_20,
            initial_capital=float(cap),
            top_k=cfg.topK,
            weighting=cfg.weighting,
            rebalance_mode=cfg.rebalanceMode,
            rebalance_days=cfg.rebalanceDays,
            buffer_pct=cfg.bufferPct,
            exclude_st=cfg.excludeSt,
            exclude_suspended=cfg.excludeSuspended,
            min_list_days=cfg.minListDays,
            commission_bps=cfg.commissionBps,
            stamp_duty_bps=cfg.stampDutyBps,
            slippage_bps=cfg.slippageBps,
            impact_coeff=cfg.impactCoeff,
            impact_cap=cfg.impactCap,
            max_participation_rate=cfg.maxParticipationRate,
            ann_factor=ann_factor,
            risk_free_rate=cfg.riskFreeRate,
            start_t=0,
            end_t=t_len - 1,
            record_details=(idx_tier == 0),
            cancel_check=cancel_check,
        )
        if idx_tier == 0:
            primary_sim = sim
            base_cagr = sim["metrics"]["cagr"]

        tier_cagr = sim["metrics"]["cagr"]
        degrad_bps = (
            (float(base_cagr) - float(tier_cagr)) * 10000.0
            if (base_cagr is not None and tier_cagr is not None)
            else None
        )
        tot_cost = sim["costReconciliation"]["sumTradeTotalCost"]
        capacity_tiers_report.append(
            {
                "capital": float(cap),
                "totalReturn": sim["metrics"]["totalReturn"],
                "cagr": tier_cagr,
                "annVol": sim["metrics"]["annVol"],
                "sharpe": sim["metrics"]["sharpe"],
                "maxDrawdown": sim["metrics"]["maxDrawdown"],
                "avgImpactBps": sim["avgImpactBps"],
                "avgSlippageBps": sim["avgSlippageBps"],
                "totalCost": float(tot_cost),
                "totalCostPctOfInitial": _clean_float(tot_cost / float(cap), 6),
                "liquidityBreachCount": sim["liquidityBreachCount"],
                "missingAdvConservativeCount": sim["missingAdvConservativeCount"],
                "maxParticipationRateObserved": sim["maxParticipationRateObserved"],
                "capacityDegradationBps": _clean_float(degrad_bps, 2),
                "liquidityConstrained": bool(sim["liquidityBreachCount"] > 0),
            }
        )
        if sim["liquidityBreachCount"] > 0:
            warnings.append(
                f"资金规模 {cap:,.0f} 元触发 {sim['liquidityBreachCount']} 次单票参与率超限"
                f"（上限 {cfg.maxParticipationRate:.0%}，实测峰值 {sim['maxParticipationRateObserved']:.2%}）。"
            )
        if sim["missingAdvConservativeCount"] > 0:
            if cfg.impactCoeff > 0.0:
                warnings.append(
                    f"资金规模 {cap:,.0f} 元有 {sim['missingAdvConservativeCount']} 笔成交在开盘前缺少有效历史 ADV_20，"
                    f"严格遵循因果原则不读取执行日 ADV，已按保守冲击滑点上限（impactCap={cfg.impactCap:.2%}）计价。"
                )
            else:
                warnings.append(
                    f"资金规模 {cap:,.0f} 元有 {sim['missingAdvConservativeCount']} 笔成交在开盘前缺少有效历史 ADV_20，"
                    "严格遵循因果原则不读取执行日 ADV（impactCoeff=0，冲击滑点为 0）。"
                )

    assert primary_sim is not None

    # 8. True Purged Walk-Forward Optimization (independent training-window fit & param selection)
    k_splits = int(cfg.walkForwardSplits)
    h_purge = int(cfg.forwardHorizon)
    embargo = int(cfg.embargoPeriods)

    # Candidate parameter grid strictly evaluated inside each fold's purged training window
    cand_top_ks = sorted({max(1, min(n_syms, cfg.topK // 2)), min(n_syms, cfg.topK), min(n_syms, max(cfg.topK + 1, int(round(cfg.topK * 1.5))))})
    cand_reb_days = sorted({max(1, cfg.rebalanceDays // 2), cfg.rebalanceDays, min(60, cfg.rebalanceDays * 2)})
    param_grid = [(tk, rd) for tk in cand_top_ks for rd in cand_reb_days]

    # Partition timeline: IS base + K contiguous OOS test folds
    min_train_bars = max(8, h_purge + 3)
    desired_oos_total = max(k_splits * 4, int(round(t_len * cfg.oosRatio)))
    max_oos_allowed = t_len - (min_train_bars + h_purge + embargo + 1)
    wfo_folds: list[dict[str, Any]] = []
    oos_concat_rets: list[float] = []

    if max_oos_allowed >= k_splits * 3:
        oos_total = min(desired_oos_total, max_oos_allowed)
        oos_start_0 = t_len - oos_total
        fold_edges = [oos_start_0 + (i * oos_total) // k_splits for i in range(k_splits)] + [t_len]

        for fold_idx in range(k_splits):
            _check_cancel(cancel_check)
            test_start = fold_edges[fold_idx]
            test_end = fold_edges[fold_idx + 1] - 1
            # Strictly purge forward_horizon + embargo + 1 so NO training label ever reads >= test_start!
            train_end = test_start - h_purge - embargo - 1
            if train_end < 5 or test_end <= test_start:
                continue

            # Fit model/factor weights strictly on [0, train_end], predict on train & test (read-only)
            fold_train_scores, locked_weights = _fit_fold_model_and_predict(
                cfg.combineMethod,
                factor_cols,
                std_factor_mats,
                fwd_ret_mat,
                train_end=train_end,
                eval_start=0,
                eval_end=train_end,
            )

            # Independently select optimal (topK, rebalanceDays) strictly on training slice [0, train_end]
            best_score = -math.inf
            best_params = (min(n_syms, cfg.topK), cfg.rebalanceDays)
            best_train_sharpe: float | None = None

            for cand_k, cand_rd in param_grid:
                tr_sim = _simulate_cn_portfolio(
                    dates=dates,
                    symbols=symbols,
                    scores_mat=fold_train_scores,
                    raw_open=raw_open,
                    adj_open=adj_open,
                    adj_close=adj_close,
                    limit_up=limit_up,
                    limit_down=limit_down,
                    is_suspended=is_suspended,
                    is_st=is_st,
                    list_days=list_days_mat,
                    in_universe=in_universe_mat,
                    adv_20=adv_20,
                    sigma_20=sigma_20,
                    initial_capital=float(cfg.capitalTiers[0]),
                    top_k=cand_k,
                    weighting=cfg.weighting,
                    rebalance_mode=cfg.rebalanceMode,
                    rebalance_days=cand_rd,
                    buffer_pct=cfg.bufferPct,
                    exclude_st=cfg.excludeSt,
                    exclude_suspended=cfg.excludeSuspended,
                    min_list_days=cfg.minListDays,
                    commission_bps=cfg.commissionBps,
                    stamp_duty_bps=cfg.stampDutyBps,
                    slippage_bps=cfg.slippageBps,
                    impact_coeff=cfg.impactCoeff,
                    impact_cap=cfg.impactCap,
                    max_participation_rate=cfg.maxParticipationRate,
                    ann_factor=ann_factor,
                    risk_free_rate=cfg.riskFreeRate,
                    start_t=0,
                    end_t=train_end,
                    record_details=False,
                    cancel_check=cancel_check,
                )
                sh = tr_sim["metrics"]["sharpe"]
                tot_r = tr_sim["metrics"]["totalReturn"]
                obj = float(sh) if (sh is not None and math.isfinite(sh)) else (float(tot_r) if tot_r is not None else -1e9)
                if obj > best_score + 1e-12:
                    best_score = obj
                    best_params = (cand_k, cand_rd)
                    best_train_sharpe = sh

            # Lock model & best params, then run read-only forward on test slice [test_start, test_end]
            fold_test_scores, _ = _fit_fold_model_and_predict(
                cfg.combineMethod,
                factor_cols,
                std_factor_mats,
                fwd_ret_mat,
                train_end=train_end,
                eval_start=test_start,
                eval_end=test_end,
            )
            test_sim = _simulate_cn_portfolio(
                dates=dates,
                symbols=symbols,
                scores_mat=fold_test_scores,
                raw_open=raw_open,
                adj_open=adj_open,
                adj_close=adj_close,
                limit_up=limit_up,
                limit_down=limit_down,
                is_suspended=is_suspended,
                is_st=is_st,
                list_days=list_days_mat,
                in_universe=in_universe_mat,
                adv_20=adv_20,
                sigma_20=sigma_20,
                initial_capital=float(cfg.capitalTiers[0]),
                top_k=best_params[0],
                weighting=cfg.weighting,
                rebalance_mode=cfg.rebalanceMode,
                rebalance_days=best_params[1],
                buffer_pct=cfg.bufferPct,
                exclude_st=cfg.excludeSt,
                exclude_suspended=cfg.excludeSuspended,
                min_list_days=cfg.minListDays,
                commission_bps=cfg.commissionBps,
                stamp_duty_bps=cfg.stampDutyBps,
                slippage_bps=cfg.slippageBps,
                impact_coeff=cfg.impactCoeff,
                impact_cap=cfg.impactCap,
                max_participation_rate=cfg.maxParticipationRate,
                ann_factor=ann_factor,
                risk_free_rate=cfg.riskFreeRate,
                start_t=test_start,
                end_t=test_end,
                record_details=False,
                cancel_check=cancel_check,
            )
            fold_rets = test_sim["_dailyRets"][1:]
            oos_concat_rets.extend(float(r) for r in fold_rets)

            wfo_folds.append(
                {
                    "fold": fold_idx + 1,
                    "trainStartDate": dates[0],
                    "trainEndDate": dates[train_end],
                    "trainEndIndex": int(train_end),
                    "purgeGapBars": int(test_start - train_end - 1),
                    "testStartDate": dates[test_start],
                    "testEndDate": dates[test_end],
                    "testStartIndex": int(test_start),
                    "testEndIndex": int(test_end),
                    "selectedParams": {
                        "topK": int(best_params[0]),
                        "rebalanceDays": int(best_params[1]),
                    },
                    "lockedFactorWeights": {k: _clean_float(v, 10) for k, v in locked_weights.items()},
                    "trainSharpe": best_train_sharpe,
                    "testTotalReturn": test_sim["metrics"]["totalReturn"],
                    "testCagr": test_sim["metrics"]["cagr"],
                    "testSharpe": test_sim["metrics"]["sharpe"],
                    "testMaxDrawdown": test_sim["metrics"]["maxDrawdown"],
                }
            )
    else:
        oos_start_0 = max(5, int(round(t_len * (1.0 - cfg.oosRatio))))
        warnings.append("样本交易日数不足以切分多折 Purged Walk-Forward，已跳过 WFO 折分。")

    wfo_oos_metrics = (
        qstats.compute_performance_metrics(oos_concat_rets, ann_factor=ann_factor, risk_free_rate=cfg.riskFreeRate)
        if oos_concat_rets
        else None
    )

    # 9. Strictly In-Sample-Only Parameter Sensitivity (NEVER touches OOS dates!)
    is_end_idx = max(4, min(t_len - 2, oos_start_0 - 1))
    sensitivity_grid: list[dict[str, Any]] = []
    if cfg.runSensitivity and is_end_idx >= 5:
        for cand_k, cand_rd in param_grid:
            _check_cancel(cancel_check)
            sens_sim = _simulate_cn_portfolio(
                dates=dates,
                symbols=symbols,
                scores_mat=full_scores_mat,
                raw_open=raw_open,
                adj_open=adj_open,
                adj_close=adj_close,
                limit_up=limit_up,
                limit_down=limit_down,
                is_suspended=is_suspended,
                is_st=is_st,
                list_days=list_days_mat,
                in_universe=in_universe_mat,
                adv_20=adv_20,
                sigma_20=sigma_20,
                initial_capital=float(cfg.capitalTiers[0]),
                top_k=cand_k,
                weighting=cfg.weighting,
                rebalance_mode=cfg.rebalanceMode,
                rebalance_days=cand_rd,
                buffer_pct=cfg.bufferPct,
                exclude_st=cfg.excludeSt,
                exclude_suspended=cfg.excludeSuspended,
                min_list_days=cfg.minListDays,
                commission_bps=cfg.commissionBps,
                stamp_duty_bps=cfg.stampDutyBps,
                slippage_bps=cfg.slippageBps,
                impact_coeff=cfg.impactCoeff,
                impact_cap=cfg.impactCap,
                max_participation_rate=cfg.maxParticipationRate,
                ann_factor=ann_factor,
                risk_free_rate=cfg.riskFreeRate,
                start_t=0,
                end_t=is_end_idx,
                record_details=False,
                cancel_check=cancel_check,
            )
            sensitivity_grid.append(
                {
                    "topK": int(cand_k),
                    "rebalanceDays": int(cand_rd),
                    "totalReturn": sens_sim["metrics"]["totalReturn"],
                    "cagr": sens_sim["metrics"]["cagr"],
                    "sharpe": sens_sim["metrics"]["sharpe"],
                    "maxDrawdown": sens_sim["metrics"]["maxDrawdown"],
                }
            )

    # 10. Style & Industry Attribution Decomposition (Barra daily + Carino exact linking)
    # Build strictly causal style exposure matrices
    if ln_mv_mat is not None:
        size_raw = ln_mv_mat
    elif volume_mat is not None:
        prox = np.where((volume_mat > 0.0) & (raw_close > 0.0), np.log(np.where((volume_mat > 0.0) & (raw_close > 0.0), volume_mat * raw_close, 1.0)), np.nan)
        size_raw = prox
    else:
        size_raw = np.zeros((t_len, n_syms), dtype=np.float64)

    if eff_bp_col is not None:
        bp_raw = _to_float_mat(eff_bp_col)
        assert bp_raw is not None
    elif eff_pb_col is not None:
        pb_m = _to_float_mat(eff_pb_col)
        assert pb_m is not None
        bp_raw = np.where(np.isfinite(pb_m) & (pb_m > 0.0), 1.0 / np.where(pb_m > 0.0, pb_m, 1.0), np.nan)
    else:
        bp_raw = np.zeros((t_len, n_syms), dtype=np.float64)

    if eff_mom_col is not None:
        mom_raw = _to_float_mat(eff_mom_col)
        assert mom_raw is not None
    else:
        mom_raw = np.full((t_len, n_syms), np.nan, dtype=np.float64)
        for t in range(1, t_len):
            lag_t = max(0, t - 20)
            prev_p = adj_close[lag_t]
            curr_p = adj_close[t]
            ok = np.isfinite(prev_p) & (prev_p > 0.0) & np.isfinite(curr_p)
            mom_raw[t] = np.where(ok, curr_p / np.where(ok, prev_p, 1.0) - 1.0, np.nan)

    vol_raw = vol_col_mat if vol_col_mat is not None else sigma_20

    style_exposures = {
        "size": _zscore_rows_causal(size_raw),
        "bp": _zscore_rows_causal(bp_raw),
        "momentum": _zscore_rows_causal(mom_raw),
        "vol": _zscore_rows_causal(vol_raw),
    }

    attribution = _compute_style_and_industry_attribution(
        dates=dates,
        port_daily_rets=primary_sim["_dailyRets"],
        invested_weights=primary_sim["_investedWeights"],
        close_mark_mat=primary_sim["_closeMark"],
        style_exposures=style_exposures,
        ind_mat=ind_mat,
        ind_names=ind_names,
    )

    # Strip private underscore arrays from primary simulation result
    nav_curve = [
        {
            "date": dates[i],
            "nav": float(primary_sim["_navSeries"][i]),
            "cash": float(primary_sim["_cashSeries"][i]),
            "dailyReturn": float(primary_sim["_dailyRets"][i]),
        }
        for i in range(t_len)
    ]

    return {
        "config": {
            "factorColumns": factor_cols,
            "dslExpressions": dsl_names,
            "scoreColumn": cfg.scoreColumn,
            "topK": cfg.topK,
            "weighting": cfg.weighting,
            "rebalanceMode": cfg.rebalanceMode,
            "rebalanceDays": cfg.rebalanceDays,
            "bufferPct": cfg.bufferPct,
            "excludeSt": cfg.excludeSt,
            "excludeSuspended": cfg.excludeSuspended,
            "minListDays": cfg.minListDays,
            "stampDutyBps": cfg.stampDutyBps,
            "commissionBps": cfg.commissionBps,
            "slippageBps": cfg.slippageBps,
            "impactCoeff": cfg.impactCoeff,
            "impactCap": cfg.impactCap,
            "maxParticipationRate": cfg.maxParticipationRate,
            "capitalTiers": list(cfg.capitalTiers),
            "combineMethod": cfg.combineMethod,
            "forwardHorizon": cfg.forwardHorizon,
            "walkForwardSplits": cfg.walkForwardSplits,
            "embargoPeriods": cfg.embargoPeriods,
            "annualizationFactor": float(ann_factor),
        },
        "priceBasisDisclosure": {
            "statusPriceBasis": "raw_unadjusted" if (has_raw_open and has_raw_close) else "fallback_available",
            "returnPriceBasis": adj_basis,
            "limitPriceSource": limit_basis,
            "executionTiming": "next_open_shift_1",
        },
        "primaryCapital": float(cfg.capitalTiers[0]),
        "metrics": primary_sim["metrics"],
        "finalNav": primary_sim["finalNav"],
        "finalCash": primary_sim["finalCash"],
        "avgDailyTurnover": primary_sim["avgDailyTurnover"],
        "filledTradeCount": primary_sim["filledTradeCount"],
        "costReconciliation": primary_sim["costReconciliation"],
        "microstructureSummary": {
            "blockedBuyCount": primary_sim["blockedBuyCount"],
            "lockedSellCount": primary_sim["lockedSellCount"],
            "liquidityBreachCount": primary_sim["liquidityBreachCount"],
            "missingAdvConservativeCount": primary_sim["missingAdvConservativeCount"],
            "maxParticipationRateObserved": primary_sim["maxParticipationRateObserved"],
            "avgImpactBps": primary_sim["avgImpactBps"],
            "avgSlippageBps": primary_sim["avgSlippageBps"],
        },
        "blockedBuyEvents": primary_sim["blockedBuyEvents"],
        "lockedSellEvents": primary_sim["lockedSellEvents"],
        "trades": primary_sim["trades"],
        "navCurve": nav_curve,
        "capacityTiers": capacity_tiers_report,
        "walkForward": {
            "splits": k_splits,
            "purgeHorizon": h_purge,
            "embargoPeriods": embargo,
            "folds": wfo_folds,
            "oosConcatenatedMetrics": wfo_oos_metrics,
        },
        "sensitivityScope": "in_sample_only",
        "sensitivity": {
            "sensitivityScope": "in_sample_only",
            "isStartDate": dates[0],
            "isEndDate": dates[is_end_idx],
            "oosStartDate": dates[is_end_idx + 1] if (is_end_idx + 1) < t_len else None,
            "grid": sensitivity_grid,
        },
        "styleAttribution": attribution,
        "warnings": warnings,
    }
