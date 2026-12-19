"""A-share cross-sectional multi-factor engine V2.

Implements:
- Vectorized Polars + NumPy 1M-row fast path (V2-AC-1 / G-08)
- Safe causal DSL evaluation + lookahead column blocking
- Strictly Point-in-Time daily cross-sectional MAD winsorization, multivariate OLS
  neutralization (size / industry / beta / vol), and Löwdin symmetric orthogonalization
- Newey-West HAC t-stat significance, PSR/DSR, BH-FDR, and CSCV-PBO (V2-AC-4 / G-02)
- Overlapping portfolios + turnover buffer band (daily / periodic / overlapping)
- Strictly causal rolling multi-factor combination (equal / rolling_icir / ridge / lightgbm)
  with hard purge + embargo zero-leakage discipline and fixed-seed determinism (G-01 / G-07).
"""

from __future__ import annotations

import math
from typing import Any, Callable

import numpy as np
import polars as pl
from scipy import stats as sp_stats
from sklearn.linear_model import Ridge

from .. import ensure_lightgbm_runtime
from ..dsl import evaluate_dsl_expressions, is_lookahead_column
from ..errors import (
    INSUFFICIENT_OBSERVATIONS,
    INVALID_QUANT_PARAMS,
    LOOKAHEAD_SUSPECTED,
    MISSING_REQUIRED_COLUMNS,
    UNSUPPORTED_QUANT_SCHEMA,
    QuantEngineError,
    require,
)
from ..schemas import FactorConfig
from . import stats as qstats

DETERMINISTIC_SEED = 20261215

_RESERVED_NON_FACTOR_COLS: frozenset[str] = frozenset(
    {
        "date",
        "trade_date",
        "datetime",
        "symbol",
        "ts_code",
        "code",
        "ticker",
        "open",
        "high",
        "low",
        "close",
        "adj_open",
        "adj_high",
        "adj_low",
        "adj_close",
        "adj_factor",
        "volume",
        "amount",
        "turnover",
        "ret",
        "return",
        "returns",
        "pct_chg",
        "industry",
        "industry_sw1",
        "sector",
        "float_mv",
        "circ_mv",
        "total_mv",
        "market_cap",
        "limit_up",
        "limit_down",
        "is_suspended",
        "is_st",
        "list_days",
        "adv_20",
        "in_universe",
        "in_index",
    }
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


def _resolve_col(df_cols: set[str], preferred: str | None, fallbacks: tuple[str, ...]) -> str | None:
    if preferred is not None and preferred in df_cols:
        return preferred
    for cand in fallbacks:
        if cand in df_cols:
            return cand
    return None


def _date_to_str(val: Any) -> str:
    if hasattr(val, "isoformat"):
        return str(val.isoformat())[:10]
    return str(val)


def _ols_slope(values: np.ndarray) -> float | None:
    arr = values[np.isfinite(values)]
    n = arr.size
    if n < 3:
        return None
    x = np.arange(n, dtype=np.float64)
    x_mean = 0.5 * (n - 1)
    y_mean = float(np.mean(arr))
    dx = x - x_mean
    denom = float(np.dot(dx, dx))
    if denom <= 1e-15:
        return None
    return float(np.dot(dx, arr - y_mean) / denom)


def _pearson_1d(x: np.ndarray, y: np.ndarray) -> float | None:
    if x.size < 2:
        return None
    dx = x - np.mean(x)
    dy = y - np.mean(y)
    denom = math.sqrt(float(np.dot(dx, dx) * np.dot(dy, dy)))
    if denom <= 1e-15:
        return None
    return float(np.dot(dx, dy) / denom)


def _spearman_1d(x: np.ndarray, y: np.ndarray) -> float | None:
    if x.size < 2:
        return None
    rx = sp_stats.rankdata(x, method="average")
    ry = sp_stats.rankdata(y, method="average")
    return _pearson_1d(rx, ry)


def _mad_winsorize_matrix(mat: np.ndarray, mad_mult: float) -> np.ndarray:
    """Strictly per-row (per-date) MAD winsorization on a (T, N) float64 matrix."""
    out = mat.copy()
    if mad_mult <= 0.0:
        return out
    t_len = out.shape[0]
    for t in range(t_len):
        row = out[t]
        mask = np.isfinite(row)
        if int(mask.sum()) < 3:
            continue
        vals = row[mask]
        med = float(np.median(vals))
        mad = float(np.median(np.abs(vals - med)))
        if not math.isfinite(mad) or mad <= 0.0:
            continue
        scale = 1.4826 * mad
        lo = med - mad_mult * scale
        hi = med + mad_mult * scale
        row[mask] = np.clip(vals, lo, hi)
    return out


def _standardize_row(vals: np.ndarray, mode: str) -> np.ndarray:
    n = vals.size
    if n == 0:
        return vals
    if mode == "zscore":
        mu = float(np.mean(vals))
        sd = float(np.std(vals, ddof=1)) if n > 1 else 0.0
        if sd > 1e-12:
            return (vals - mu) / sd
        return np.zeros(n, dtype=np.float64)
    # Symmetric rank standardization in [-1, 1] matching V1
    ranks = sp_stats.rankdata(vals, method="average")
    mid = 0.5 * (n + 1.0)
    half_span = max(1.0, 0.5 * (n - 1.0))
    return (ranks - mid) / half_span


def _build_industry_codes(
    df: pl.DataFrame,
    group_col: str | None,
    t_idx: np.ndarray,
    s_idx: np.ndarray,
    t_len: int,
    n_syms: int,
) -> tuple[np.ndarray | None, int]:
    """Build (T, N) int32 industry code matrix (-1 for missing) and number of unique categories."""
    if group_col is None or group_col not in df.columns:
        return None, 0
    raw_series = df.get_column(group_col).cast(pl.String)
    unique_vals = sorted([v for v in raw_series.drop_nulls().unique().to_list() if v != ""])
    if not unique_vals:
        return None, 0
    code_map = {v: i for i, v in enumerate(unique_vals)}
    mapped = raw_series.replace_strict(code_map, default=-1, return_dtype=pl.Int32).to_numpy()
    mat = np.full((t_len, n_syms), -1, dtype=np.int32)
    mat[t_idx, s_idx] = mapped
    return mat, len(unique_vals)


def _neutralize_and_standardize_factor(
    raw_mat: np.ndarray,
    *,
    winsorize_mad: float,
    standardize: str,
    neutralize_factors: list[str] | None,
    neutralize_by_sector: bool,
    ln_mv_mat: np.ndarray | None,
    ind_mat: np.ndarray | None,
    n_ind: int,
    beta_mat: np.ndarray | None,
    vol_mat: np.ndarray | None,
    cancel_check: Callable[[], None] | None = None,
) -> tuple[np.ndarray, dict[str, float | None]]:
    """Strictly per-date PIT MAD winsorize -> optional OLS neutralization -> standardize."""
    t_len, n_syms = raw_mat.shape
    win_mat = _mad_winsorize_matrix(raw_mat, winsorize_mad)
    out = np.full((t_len, n_syms), np.nan, dtype=np.float64)

    use_ols = bool(neutralize_factors)
    neut_set = set(neutralize_factors or [])

    max_corr: dict[str, float] = {k: 0.0 for k in ("size", "industry", "beta", "vol")}
    has_corr: dict[str, bool] = {k: False for k in ("size", "industry", "beta", "vol")}

    for t in range(t_len):
        if (t & 63) == 0:
            _check_cancel(cancel_check)

        y_row = win_mat[t]
        mask = np.isfinite(y_row)

        if use_ols:
            if "size" in neut_set:
                assert ln_mv_mat is not None
                mask &= np.isfinite(ln_mv_mat[t])
            if "industry" in neut_set:
                assert ind_mat is not None
                mask &= ind_mat[t] >= 0
            if "beta" in neut_set:
                assert beta_mat is not None
                mask &= np.isfinite(beta_mat[t])
            if "vol" in neut_set:
                assert vol_mat is not None
                mask &= np.isfinite(vol_mat[t])

            valid_idx = np.flatnonzero(mask)
            n_val = valid_idx.size
            if n_val < 3:
                continue

            y = y_row[valid_idx]
            y_std = float(np.std(y, ddof=1))

            design_cols: list[np.ndarray] = [np.ones(n_val, dtype=np.float64)]
            ind_dummies_active: list[np.ndarray] = []

            if "size" in neut_set and ln_mv_mat is not None:
                design_cols.append(ln_mv_mat[t, valid_idx])
            if "industry" in neut_set and ind_mat is not None:
                codes = ind_mat[t, valid_idx]
                present_codes = np.unique(codes)
                # Include all present industry indicators; lstsq SVD handles rank deficiency cleanly
                for c in present_codes:
                    dummy = (codes == c).astype(np.float64)
                    design_cols.append(dummy)
                    if 0 < int(dummy.sum()) < n_val:
                        ind_dummies_active.append(dummy)
            if "beta" in neut_set and beta_mat is not None:
                design_cols.append(beta_mat[t, valid_idx])
            if "vol" in neut_set and vol_mat is not None:
                design_cols.append(vol_mat[t, valid_idx])

            design = np.column_stack(design_cols)
            if n_val <= design.shape[1] and not ("industry" in neut_set):
                # Still attempt minimum-norm lstsq if feasible
                pass
            coef, *_ = np.linalg.lstsq(design, y, rcond=None)
            resid = y - design @ coef

            # Ensure exact mean-zero and avoid amplifying pure numerical rounding noise when residual is ~0
            resid = resid - float(np.mean(resid))
            r_std = float(np.std(resid, ddof=1)) if n_val > 1 else 0.0
            if r_std <= max(1e-10 * y_std, 1e-12):
                std_resid = np.zeros(n_val, dtype=np.float64)
            else:
                std_resid = resid / r_std

            out[t, valid_idx] = std_resid

            # Record cross-sectional orthogonality diagnostics
            if r_std > max(1e-10 * y_std, 1e-12):
                if "size" in neut_set and ln_mv_mat is not None:
                    c = _pearson_1d(std_resid, ln_mv_mat[t, valid_idx])
                    if c is not None:
                        has_corr["size"] = True
                        max_corr["size"] = max(max_corr["size"], abs(c))
                if "industry" in neut_set:
                    for dummy in ind_dummies_active:
                        c = _pearson_1d(std_resid, dummy)
                        if c is not None:
                            has_corr["industry"] = True
                            max_corr["industry"] = max(max_corr["industry"], abs(c))
                if "beta" in neut_set and beta_mat is not None:
                    c = _pearson_1d(std_resid, beta_mat[t, valid_idx])
                    if c is not None:
                        has_corr["beta"] = True
                        max_corr["beta"] = max(max_corr["beta"], abs(c))
                if "vol" in neut_set and vol_mat is not None:
                    c = _pearson_1d(std_resid, vol_mat[t, valid_idx])
                    if c is not None:
                        has_corr["vol"] = True
                        max_corr["vol"] = max(max_corr["vol"], abs(c))
            else:
                for k in neut_set:
                    has_corr[k] = True

        else:
            valid_idx = np.flatnonzero(mask)
            n_val = valid_idx.size
            if n_val < 3:
                continue
            vals = y_row[valid_idx].copy()
            if neutralize_by_sector and ind_mat is not None:
                codes = ind_mat[t, valid_idx]
                # Map missing codes (-1) to their own bucket n_ind
                eff_codes = np.where(codes >= 0, codes, n_ind)
                counts = np.bincount(eff_codes, minlength=n_ind + 1)
                sums = np.bincount(eff_codes, weights=vals, minlength=n_ind + 1)
                means = np.divide(sums, counts, out=np.zeros_like(sums, dtype=np.float64), where=counts > 0)
                vals = vals - means[eff_codes]
            out[t, valid_idx] = _standardize_row(vals, standardize)

    audit: dict[str, float | None] = {
        k: (max_corr[k] if has_corr[k] else None) for k in ("size", "industry", "beta", "vol")
    }
    present_vals = [v for v in audit.values() if v is not None]
    audit["overall"] = max(present_vals) if present_vals else None
    return out, audit


def symmetric_orthogonalize_panel(
    factor_mats: list[np.ndarray],
    *,
    eig_floor: float = 1e-8,
    cancel_check: Callable[[], None] | None = None,
) -> tuple[list[np.ndarray], float | None]:
    """Apply daily cross-sectional Löwdin symmetric orthogonalization F_orth = F (F^T F)^{-1/2}.

    Order-invariant and strictly Point-in-Time per date.
    Returns (orthogonalized_mats, max_abs_daily_pairwise_corr).
    """
    m = len(factor_mats)
    if m < 2:
        return [mat.copy() for mat in factor_mats], None

    t_len, n_syms = factor_mats[0].shape
    out_mats = [np.full((t_len, n_syms), np.nan, dtype=np.float64) for _ in range(m)]
    max_abs_corr: float | None = None

    for t in range(t_len):
        if (t & 63) == 0:
            _check_cancel(cancel_check)

        mask = np.ones(n_syms, dtype=bool)
        for fi in range(m):
            mask &= np.isfinite(factor_mats[fi][t])
        valid_idx = np.flatnonzero(mask)
        n_val = valid_idx.size
        if n_val <= m + 1:
            for fi in range(m):
                out_mats[fi][t, valid_idx] = factor_mats[fi][t, valid_idx]
            continue

        f_mat = np.column_stack([factor_mats[fi][t, valid_idx] for fi in range(m)])
        # Demean and normalize each column to unit sample variance (correlation Gram matrix)
        means = np.mean(f_mat, axis=0, keepdims=True)
        fc = f_mat - means
        stds = np.std(fc, axis=0, ddof=1)
        active = stds > 1e-12
        if int(active.sum()) < 2:
            for fi in range(m):
                if active[fi]:
                    out_mats[fi][t, valid_idx] = fc[:, fi] / stds[fi]
                else:
                    out_mats[fi][t, valid_idx] = 0.0
            continue

        act_idx = np.flatnonzero(active)
        f_act = fc[:, act_idx] / stds[act_idx]
        # Symmetric correlation matrix C = (F^T F) / (n - 1)
        gram = (f_act.T @ f_act) / float(n_val - 1)
        gram = 0.5 * (gram + gram.T)

        eigvals, eigvecs = np.linalg.eigh(gram)
        eigvals_clamped = np.maximum(eigvals, float(eig_floor))
        inv_sqrt_gram = (eigvecs / np.sqrt(eigvals_clamped)) @ eigvecs.T
        f_orth = f_act @ inv_sqrt_gram

        # Re-center and standardize active columns cleanly (preserves exact orthogonality)
        f_orth = f_orth - np.mean(f_orth, axis=0, keepdims=True)
        o_stds = np.std(f_orth, axis=0, ddof=1)
        for local_j, fi in enumerate(act_idx):
            if o_stds[local_j] > 1e-12:
                f_orth[:, local_j] = f_orth[:, local_j] / o_stds[local_j]
            else:
                f_orth[:, local_j] = 0.0
            out_mats[fi][t, valid_idx] = f_orth[:, local_j]

        for fi in range(m):
            if not active[fi]:
                out_mats[fi][t, valid_idx] = 0.0

        # Track max off-diagonal absolute correlation across non-degenerate active factors
        non_zero = np.flatnonzero(o_stds > 1e-12)
        if non_zero.size >= 2:
            sub = f_orth[:, non_zero]
            corr_sub = (sub.T @ sub) / float(n_val - 1)
            np.fill_diagonal(corr_sub, 0.0)
            day_max = float(np.max(np.abs(corr_sub)))
            max_abs_corr = day_max if max_abs_corr is None else max(max_abs_corr, day_max)

    return out_mats, max_abs_corr


def _select_long_short_with_buffer(
    valid_syms: np.ndarray,
    valid_scores: np.ndarray,
    quantiles: int,
    buffer_pct: float,
    prev_long: set[int],
    prev_short: set[int],
) -> tuple[set[int], set[int], np.ndarray, np.ndarray]:
    """Deterministically pick long/short sets with turnover buffer band.

    Returns (new_long_set, new_short_set, ordered_syms_asc, q_buckets_for_ordered).
    """
    n = valid_syms.size
    # valid_syms is already strictly ascending (from np.flatnonzero), so mergesort preserves
    # deterministic tie-breaking by ascending symbol index.
    order = np.argsort(valid_scores, kind="mergesort")
    ord_syms = valid_syms[order]
    q_buckets = np.minimum(quantiles - 1, (np.arange(n, dtype=np.int64) * quantiles) // n)

    bot_mask = q_buckets == 0
    top_mask = q_buckets == (quantiles - 1)
    k_bot = int(bot_mask.sum())
    k_top = int(top_mask.sum())

    if buffer_pct <= 0.0 or (not prev_long and not prev_short):
        new_short = set(int(s) for s in ord_syms[:k_bot])
        new_long = set(int(s) for s in ord_syms[n - k_top :])
        return new_long, new_short, ord_syms, q_buckets

    base_frac = 1.0 / float(quantiles)
    buf_frac = min(0.5, base_frac + float(buffer_pct))
    k_top_buf = min(n // 2, max(k_top, int(math.ceil(n * buf_frac))))
    k_bot_buf = min(n // 2, max(k_bot, int(math.ceil(n * buf_frac))))

    # Top buffer zone (highest k_top_buf stocks, iterate from highest rank downward)
    top_buf_syms = ord_syms[n - k_top_buf :]
    retained_long: list[int] = []
    for sym in top_buf_syms[::-1]:
        si = int(sym)
        if si in prev_long:
            retained_long.append(si)
            if len(retained_long) >= k_top:
                break
    new_long_set = set(retained_long)
    if len(new_long_set) < k_top:
        for sym in ord_syms[::-1]:
            si = int(sym)
            if si not in new_long_set:
                new_long_set.add(si)
                if len(new_long_set) >= k_top:
                    break

    # Bottom buffer zone (lowest k_bot_buf stocks, iterate from lowest rank upward)
    bot_buf_syms = ord_syms[:k_bot_buf]
    retained_short: list[int] = []
    for sym in bot_buf_syms:
        si = int(sym)
        if si in prev_short and si not in new_long_set:
            retained_short.append(si)
            if len(retained_short) >= k_bot:
                break
    new_short_set = set(retained_short)
    if len(new_short_set) < k_bot:
        for sym in ord_syms:
            si = int(sym)
            if si not in new_short_set and si not in new_long_set:
                new_short_set.add(si)
                if len(new_short_set) >= k_bot:
                    break

    return new_long_set, new_short_set, ord_syms, q_buckets


def _evaluate_single_factor(
    name: str,
    factor_mat: np.ndarray,
    dates: list[str],
    fwd_ret_mat: np.ndarray,
    next_bar_ret_mat: np.ndarray,
    *,
    quantiles: int,
    forward_horizon: int,
    rebalance_mode: str,
    buffer_pct: float,
    rolling_ic_window: int,
    ann_factor: float,
    one_way_bps: float,
    trials_count: int,
    cancel_check: Callable[[], None] | None = None,
) -> dict[str, Any]:
    """Vectorized IC/RankIC/Newey-West + Quantile/Overlapping/Buffer backtest for one factor."""
    t_len, n_syms = factor_mat.shape
    min_cs = max(4, quantiles)

    # 1. Vectorized Pearson IC & fast per-date Spearman RankIC
    valid_mask = np.isfinite(factor_mat) & np.isfinite(fwd_ret_mat)
    counts = valid_mask.sum(axis=1)
    valid_dates = np.flatnonzero(counts >= min_cs)

    # Vectorized Pearson IC across valid dates
    ic_daily: list[float] = []
    rank_ic_daily: list[float] = []
    rank_ic_by_t = np.full(t_len, np.nan, dtype=np.float64)
    ic_timeline: list[dict[str, Any]] = []

    if valid_dates.size > 0:
        f_sub = np.where(valid_mask[valid_dates], factor_mat[valid_dates], 0.0)
        r_sub = np.where(valid_mask[valid_dates], fwd_ret_mat[valid_dates], 0.0)
        m_sub = valid_mask[valid_dates]
        cnt_sub = counts[valid_dates].astype(np.float64)

        mu_f = f_sub.sum(axis=1) / cnt_sub
        mu_r = r_sub.sum(axis=1) / cnt_sub
        df_sub = np.where(m_sub, f_sub - mu_f[:, None], 0.0)
        dr_sub = np.where(m_sub, r_sub - mu_r[:, None], 0.0)
        num = (df_sub * dr_sub).sum(axis=1)
        den = np.sqrt((df_sub * df_sub).sum(axis=1) * (dr_sub * dr_sub).sum(axis=1))
        pearson_arr = np.divide(
            num, den, out=np.full(num.shape, np.nan, dtype=np.float64), where=den > 1e-15
        )

        for idx_pos, t in enumerate(valid_dates):
            if (idx_pos & 63) == 0:
                _check_cancel(cancel_check)
            ic_val = float(pearson_arr[idx_pos])
            if not math.isfinite(ic_val):
                continue
            m_row = m_sub[idx_pos]
            fv = factor_mat[t, m_row]
            rv = fwd_ret_mat[t, m_row]
            ric_val = _spearman_1d(fv, rv)
            if ric_val is None or not math.isfinite(ric_val):
                continue
            ic_daily.append(ic_val)
            rank_ic_daily.append(ric_val)
            rank_ic_by_t[t] = ric_val
            ic_timeline.append(
                {
                    "date": dates[int(t)],
                    "ic": _clean_float(ic_val, 6),
                    "rank_ic": _clean_float(ric_val, 6),
                    "cross_section_n": int(cnt_sub[idx_pos]),
                }
            )

    ric_arr = np.asarray(rank_ic_daily, dtype=np.float64)
    ic_arr = np.asarray(ic_daily, dtype=np.float64)

    mean_ic = float(np.mean(ic_arr)) if ic_arr.size > 0 else None
    mean_rank_ic = float(np.mean(ric_arr)) if ric_arr.size > 0 else None
    std_rank_ic = float(np.std(ric_arr, ddof=1)) if ric_arr.size > 1 else None
    icir = (
        mean_rank_ic / std_rank_ic
        if (mean_rank_ic is not None and std_rank_ic is not None and std_rank_ic > 1e-12)
        else None
    )
    ic_win_rate = float(np.mean(ric_arr > 0.0)) if ric_arr.size > 0 else None

    # Strict Newey-West HAC t-test with maxlags = max(0, forward_horizon - 1)
    nw = qstats.newey_west_tstat(ric_arr, maxlags=max(0, forward_horizon - 1))
    t_stat_raw = nw["t_stat_raw"]
    t_stat_nw = nw["t_stat_nw"]
    se_nw = nw["se_nw"]
    p_value_nw = nw["p_value_nw"]
    is_significant = bool(t_stat_nw is not None and abs(float(t_stat_nw)) >= 2.0)

    # Rolling RankIC & Alpha Decay detection
    rolling_series: list[dict[str, Any]] = []
    rolling_vals: list[float] = []
    if ric_arr.size > 0:
        csum = np.cumsum(ric_arr)
        min_w = min(rolling_ic_window, 5)
        for i in range(ric_arr.size):
            start = max(0, i - rolling_ic_window + 1)
            win_len = i - start + 1
            win_sum = csum[i] - (csum[start - 1] if start > 0 else 0.0)
            rmean = float(win_sum / win_len) if (i + 1) >= min_w else None
            if rmean is not None:
                rolling_vals.append(rmean)
            rolling_series.append(
                {
                    "date": ic_timeline[i]["date"],
                    "factor": name,
                    "rank_ic": ic_timeline[i]["rank_ic"],
                    "rolling_rank_ic": _clean_float(rmean, 6),
                }
            )

    first_half_ric: float | None = None
    second_half_ric: float | None = None
    rolling_ic_slope: float | None = None
    alpha_decay_warning = False
    if ric_arr.size >= 20:
        mid = ric_arr.size // 2
        first_half_ric = float(np.mean(ric_arr[:mid]))
        second_half_ric = float(np.mean(ric_arr[mid:]))
        rolling_ic_slope = _ols_slope(np.asarray(rolling_vals, dtype=np.float64))
        if abs(first_half_ric) >= 0.05:
            retention = second_half_ric / first_half_ric
            sign_first = 1.0 if first_half_ric > 0.0 else -1.0
            drop_mag = abs(first_half_ric) - sign_first * second_half_ric
            if retention < 0.45 and drop_mag >= 0.05:
                alpha_decay_warning = True

    # 2. Strictly causal Quantile Backtest & Rebalance Mode (daily / periodic / overlapping + bufferPct)
    q_returns: list[list[float]] = [[] for _ in range(quantiles)]
    missing_return_periods = [0] * quantiles

    ls_gross: list[float] = []
    ls_net: list[float] = []
    ls_net_by_t = np.full(t_len, np.nan, dtype=np.float64)
    ls_turnovers: list[float] = []
    ls_missing_periods = 0
    score_missing_held_periods = 0

    cost_rate = float(one_way_bps) / 10000.0
    h_tranches = forward_horizon if rebalance_mode == "overlapping" else 1

    # Maintain independent sub-ledgers (1 for daily/periodic, H for overlapping)
    sub_weights = np.zeros((h_tranches, n_syms), dtype=np.float64)
    sub_long_sets: list[set[int]] = [set() for _ in range(h_tranches)]
    sub_short_sets: list[set[int]] = [set() for _ in range(h_tranches)]
    sub_active = [False] * h_tranches
    has_ever_built_periodic = False

    for t in range(t_len - 1):
        if (t & 63) == 0:
            _check_cancel(cancel_check)

        f_row = factor_mat[t]
        valid_syms = np.flatnonzero(np.isfinite(f_row))
        has_valid_scores = valid_syms.size >= quantiles
        next_rets = next_bar_ret_mat[t + 1]

        period_turnover = 0.0
        if has_valid_scores:
            valid_scores = f_row[valid_syms]

            # Standard quantile bucket evaluation (strictly formed at t, realized at t+1, no fill-zero)
            # Re-use sorting for both quantiles and rebalancing when rebalancing happens
            need_rebalance = False
            rebalance_tranche = 0
            if rebalance_mode == "daily":
                need_rebalance = True
                rebalance_tranche = 0
            elif rebalance_mode == "periodic":
                if (not has_ever_built_periodic) or (t % forward_horizon == 0):
                    need_rebalance = True
                    rebalance_tranche = 0
                    has_ever_built_periodic = True
            elif rebalance_mode == "overlapping":
                need_rebalance = True
                rebalance_tranche = t % h_tranches

            if need_rebalance:
                new_long, new_short, ord_syms, q_buckets = _select_long_short_with_buffer(
                    valid_syms,
                    valid_scores,
                    quantiles,
                    buffer_pct,
                    sub_long_sets[rebalance_tranche],
                    sub_short_sets[rebalance_tranche],
                )
                new_w = np.zeros(n_syms, dtype=np.float64)
                if new_long:
                    lw = 0.5 / float(len(new_long))
                    for s in new_long:
                        new_w[s] += lw
                if new_short:
                    sw = 0.5 / float(len(new_short))
                    for s in new_short:
                        new_w[s] -= sw
                tranche_turnover = float(np.abs(new_w - sub_weights[rebalance_tranche]).sum())
                sub_weights[rebalance_tranche] = new_w
                sub_long_sets[rebalance_tranche] = new_long
                sub_short_sets[rebalance_tranche] = new_short
                sub_active[rebalance_tranche] = True
                period_turnover = tranche_turnover / float(h_tranches)
            else:
                order = np.argsort(valid_scores, kind="mergesort")
                ord_syms = valid_syms[order]
                q_buckets = np.minimum(
                    quantiles - 1, (np.arange(ord_syms.size, dtype=np.int64) * quantiles) // ord_syms.size
                )
                period_turnover = 0.0

            # Compute Q1..Q_q next-bar returns via bincount (fast even at N=4000)
            ord_rets = next_rets[ord_syms]
            ord_nan = ~np.isfinite(ord_rets)
            nan_counts = np.bincount(q_buckets, weights=ord_nan.astype(np.float64), minlength=quantiles)
            bucket_counts = np.bincount(q_buckets, minlength=quantiles)
            safe_rets = np.where(ord_nan, 0.0, ord_rets)
            bucket_sums = np.bincount(q_buckets, weights=safe_rets, minlength=quantiles)

            for q in range(quantiles):
                if nan_counts[q] > 0.0 or bucket_counts[q] == 0:
                    missing_return_periods[q] += 1
                else:
                    q_returns[q].append(float(bucket_sums[q] / bucket_counts[q]))

        # Compute Long-Short portfolio realized return across all active sub-ledgers (1/H each),
        # decoupled from score availability so existing holdings are ALWAYS valued on t+1.
        total_w = sub_weights.sum(axis=0) / float(h_tranches)
        held_mask = np.abs(total_w) > 1e-15
        if not np.any(held_mask):
            continue
        if not has_valid_scores:
            score_missing_held_periods += 1
        ls_turnovers.append(period_turnover)
        held_rets = next_rets[held_mask]
        if not np.all(np.isfinite(held_rets)):
            ls_missing_periods += 1
            continue
        gross = float(np.dot(total_w[held_mask], held_rets))
        net = gross - period_turnover * cost_rate
        ls_gross.append(gross)
        ls_net.append(net)
        ls_net_by_t[t + 1] = net

    quantile_summary: list[dict[str, Any]] = []
    for idx in range(quantiles):
        rets = q_returns[idx]
        perf = (
            None
            if (missing_return_periods[idx] > 0 or len(rets) == 0)
            else qstats.compute_performance_metrics(rets, ann_factor=ann_factor, risk_free_rate=0.0)
        )
        quantile_summary.append(
            {
                "factor": name,
                "quantile": idx + 1,
                "label": f"Q{idx + 1}",
                "periods": len(rets),
                "missingReturnPeriods": int(missing_return_periods[idx]),
                "totalReturn": perf["totalReturn"] if perf else None,
                "annReturn": perf["cagr"] if perf else None,
                "annVol": perf["annVol"] if perf else None,
                "sharpe": perf["sharpe"] if perf else None,
            }
        )

    has_any_q_missing = any(m > 0 for m in missing_return_periods)
    q_ann_vals = [q["annReturn"] for q in quantile_summary]
    if has_any_q_missing or any(v is None for v in q_ann_vals):
        monotonicity = None
    else:
        monotonicity = _spearman_1d(
            np.arange(1, quantiles + 1, dtype=np.float64),
            np.asarray(q_ann_vals, dtype=np.float64),
        )

    ls_perf = (
        None
        if (ls_missing_periods > 0 or len(ls_net) == 0)
        else qstats.compute_performance_metrics(ls_net, ann_factor=ann_factor, risk_free_rate=0.0)
    )
    ls_gross_perf = (
        None
        if (ls_missing_periods > 0 or len(ls_gross) == 0)
        else qstats.compute_performance_metrics(ls_gross, ann_factor=ann_factor, risk_free_rate=0.0)
    )

    # PSR & DSR on long-short net returns (fallback to RankIC series if LS returns incomplete)
    dsr_series = np.asarray(ls_net, dtype=np.float64) if (ls_missing_periods == 0 and len(ls_net) >= 3) else ric_arr
    dsr_res = qstats.deflated_sharpe_ratio(dsr_series, n_trials=trials_count, ann_factor=ann_factor)

    avg_to = float(np.mean(ls_turnovers)) if ls_turnovers else None

    ls_daily_returns: list[dict[str, Any]] = [
        {"date": dates[i], "return": _clean_float(ls_net_by_t[i], 8)}
        for i in range(t_len)
        if np.isfinite(ls_net_by_t[i])
    ]

    factor_warnings: list[str] = []
    if score_missing_held_periods > 0:
        factor_warnings.append(
            f"有 {score_missing_held_periods} 个持仓交易日因有效因子评分不足（< {quantiles}）跳过当日新调仓，"
            "保留既有持仓不变并继续按次期真实价格计价。"
        )

    return {
        "factor": name,
        "observations": int(ric_arr.size),
        "meanIc": _clean_float(mean_ic, 6),
        "meanRankIc": _clean_float(mean_rank_ic, 6),
        "icir": _clean_float(icir, 6),
        "icWinRate": _clean_float(ic_win_rate, 4),
        "tStat": _clean_float(t_stat_nw, 6),
        "tStatRaw": _clean_float(t_stat_raw, 6),
        "tStatNeweyWest": _clean_float(t_stat_nw, 6),
        "seNeweyWest": _clean_float(se_nw, 6),
        "pValueNeweyWest": _clean_float(p_value_nw, 6),
        "fdrQValue": None,
        "fdrSignificant": False,
        "isSignificant": is_significant,
        "psr": _clean_float(dsr_res["psr"], 6),
        "dsr": _clean_float(dsr_res["dsr"], 6),
        "srObserved": _clean_float(dsr_res["sr_observed"], 6),
        "srExpectedMax": _clean_float(dsr_res["sr_expected_max"], 6),
        "trialsCount": int(trials_count),
        "firstHalfRankIc": _clean_float(first_half_ric, 6),
        "secondHalfRankIc": _clean_float(second_half_ric, 6),
        "rollingIcSlope": _clean_float(rolling_ic_slope, 6),
        "alphaDecayWarning": bool(alpha_decay_warning),
        "monotonicitySpearman": _clean_float(monotonicity, 4),
        "longShortMissingReturnPeriods": int(ls_missing_periods),
        "scoreMissingHeldPeriods": int(score_missing_held_periods),
        "longShortGrossTotalReturn": ls_gross_perf["totalReturn"] if ls_gross_perf else None,
        "longShortNetTotalReturn": ls_perf["totalReturn"] if ls_perf else None,
        "longShortNetCagr": ls_perf["cagr"] if ls_perf else None,
        "longShortNetSharpe": ls_perf["sharpe"] if ls_perf else None,
        "longShortMaxDrawdown": ls_perf["maxDrawdown"] if ls_perf else None,
        "longShortDailyReturns": ls_daily_returns,
        "avgPeriodTurnover": _clean_float(avg_to, 6),
        "rebalanceMode": rebalance_mode,
        "bufferPct": float(buffer_pct),
        "quantileSummary": quantile_summary,
        "rollingSeries": rolling_series,
        "warnings": factor_warnings,
        "_rankIcByT": rank_ic_by_t,
        "_lsNetByT": ls_net_by_t,
    }


def _fit_and_predict_ml_window(
    method: str,
    factor_mats: list[np.ndarray],
    fwd_ret_mat: np.ndarray,
    start_u: int,
    end_u: int,
    pred_t: int,
) -> tuple[np.ndarray, np.ndarray]:
    """Fit Ridge or LightGBM strictly within training window [start_u, end_u] and predict on pred_t.

    All imputation, scaling, and target standardization occur strictly inside the training window.
    Returns (pred_scores_for_t (N,), normalized_feature_weights (M,)).
    """
    m = len(factor_mats)
    n_syms = factor_mats[0].shape[1]

    # Collect training rows across u in [start_u, end_u]
    x_blocks: list[np.ndarray] = []
    y_blocks: list[np.ndarray] = []

    for u in range(start_u, end_u + 1):
        y_u = fwd_ret_mat[u]
        y_valid = np.isfinite(y_u)
        if int(y_valid.sum()) < 4:
            continue
        x_u = np.column_stack([factor_mats[fi][u] for fi in range(m)])
        has_any_x = np.any(np.isfinite(x_u), axis=1)
        mask = y_valid & has_any_x
        if int(mask.sum()) < 4:
            continue
        y_m = y_u[mask]
        # Per-date cross-sectional standardization of training target (strictly within date u <= end_u)
        y_std = float(np.std(y_m, ddof=1))
        if y_std > 1e-12:
            y_norm = (y_m - float(np.mean(y_m))) / y_std
        else:
            continue
        x_blocks.append(x_u[mask])
        y_blocks.append(y_norm)

    # Prediction features at date pred_t
    x_pred_raw = np.column_stack([factor_mats[fi][pred_t] for fi in range(m)])
    pred_has_any = np.any(np.isfinite(x_pred_raw), axis=1)
    out_scores = np.full(n_syms, np.nan, dtype=np.float64)
    eq_w = np.full(m, 1.0 / float(m), dtype=np.float64)

    if not x_blocks or not np.any(pred_has_any):
        # Deterministic equal-weight fallback when warmup window lacks sufficient labels
        for s in np.flatnonzero(pred_has_any):
            vals = x_pred_raw[s]
            fin = np.isfinite(vals)
            out_scores[s] = float(np.mean(vals[fin]))
        return out_scores, eq_w

    x_train = np.vstack(x_blocks)
    y_train = np.concatenate(y_blocks)
    if x_train.shape[0] < max(15, 3 * m):
        for s in np.flatnonzero(pred_has_any):
            vals = x_pred_raw[s]
            fin = np.isfinite(vals)
            out_scores[s] = float(np.mean(vals[fin]))
        return out_scores, eq_w

    # Strictly in-window median imputation & standardization (ZERO full-sample stats)
    col_medians = np.zeros(m, dtype=np.float64)
    for fi in range(m):
        col_vals = x_train[:, fi]
        fin = col_vals[np.isfinite(col_vals)]
        col_medians[fi] = float(np.median(fin)) if fin.size > 0 else 0.0

    x_train_imp = np.where(np.isfinite(x_train), x_train, col_medians[None, :])
    col_means = np.mean(x_train_imp, axis=0)
    col_stds = np.std(x_train_imp, axis=0, ddof=1)
    safe_stds = np.where(col_stds > 1e-12, col_stds, 1.0)
    x_train_scaled = (x_train_imp - col_means[None, :]) / safe_stds[None, :]

    pred_idx = np.flatnonzero(pred_has_any)
    x_pred_sub = x_pred_raw[pred_idx]
    x_pred_imp = np.where(np.isfinite(x_pred_sub), x_pred_sub, col_medians[None, :])
    x_pred_scaled = (x_pred_imp - col_means[None, :]) / safe_stds[None, :]

    if method == "ridge":
        model = Ridge(alpha=1.0, fit_intercept=True, solver="svd")
        model.fit(x_train_scaled, y_train)
        preds = np.asarray(model.predict(x_pred_scaled), dtype=np.float64)
        coef = np.asarray(model.coef_, dtype=np.float64).ravel()
        abs_sum = float(np.sum(np.abs(coef)))
        weights = (coef / abs_sum) if abs_sum > 1e-12 else eq_w
    else:
        # Real LightGBM regressor with strict single-thread deterministic configuration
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
        preds = np.asarray(model.booster_.predict(x_pred_scaled), dtype=np.float64)
        imp = np.asarray(model.feature_importances_, dtype=np.float64).ravel()
        imp_sum = float(np.sum(imp))
        weights = (imp / imp_sum) if imp_sum > 1e-12 else eq_w

    # Cross-sectionally standardize predictions strictly within date pred_t
    p_std = float(np.std(preds, ddof=1)) if preds.size > 1 else 0.0
    if p_std > 1e-12:
        preds = (preds - float(np.mean(preds))) / p_std
    out_scores[pred_idx] = preds
    return out_scores, weights


def _combine_factors_pit(
    factor_names: list[str],
    factor_mats: list[np.ndarray],
    rank_ic_by_factor: list[np.ndarray],
    fwd_ret_mat: np.ndarray,
    dates: list[str],
    symbols: list[str],
    *,
    combine_method: str,
    forward_horizon: int,
    embargo_periods: int,
    rolling_ic_window: int,
    cancel_check: Callable[[], None] | None = None,
) -> tuple[np.ndarray, list[dict[str, Any]], list[dict[str, Any]]]:
    """Strictly Point-in-Time multi-factor combination with hard purge + embargo.

    At prediction date t, only realized historical dates u <= t - forward_horizon - embargo_periods
    are accessible (ensuring label dates u + forward_horizon <= t - embargo_periods <= t).
    """
    m = len(factor_names)
    t_len, n_syms = factor_mats[0].shape
    comp_mat = np.full((t_len, n_syms), np.nan, dtype=np.float64)
    weight_timeline: list[dict[str, Any]] = []
    pit_audit_trail: list[dict[str, Any]] = []

    # For small/medium panels (N <= 100), record full cross-section scores in PIT audit trail;
    # for large panels (e.g. 1M rows), cap to deterministic first 20 symbols to stay < 3s.
    audit_sym_indices = list(range(n_syms)) if n_syms <= 100 else list(range(20))
    first_sym = symbols[0]

    ml_train_window = max(rolling_ic_window * 3, 60)

    for t in range(t_len):
        if (t & 15) == 0:
            _check_cancel(cancel_check)

        latest_realized = t - forward_horizon - embargo_periods

        if combine_method in ("ridge", "lightgbm"):
            if latest_realized >= 4:
                start_u = max(0, latest_realized - ml_train_window + 1)
                scores_t, weights = _fit_and_predict_ml_window(
                    combine_method,
                    factor_mats,
                    fwd_ret_mat,
                    start_u,
                    latest_realized,
                    t,
                )
            else:
                weights = np.full(m, 1.0 / float(m), dtype=np.float64)
                x_t = np.column_stack([factor_mats[fi][t] for fi in range(m)])
                fin = np.isfinite(x_t)
                w_mat = np.where(fin, weights[None, :], 0.0)
                w_abs = np.sum(np.abs(w_mat), axis=1)
                num = np.sum(np.where(fin, x_t * weights[None, :], 0.0), axis=1)
                scores_t = np.where(w_abs > 1e-9, num / np.where(w_abs > 1e-9, w_abs, 1.0), np.nan)
            comp_mat[t] = scores_t
        else:
            if combine_method == "equal" or m == 1:
                weights = np.full(m, 1.0 / float(m), dtype=np.float64)
            else:
                # rolling_icir strictly from realized dates u <= t - forward_horizon - embargo_periods
                raw_w = np.zeros(m, dtype=np.float64)
                if latest_realized >= 4:
                    start_u = max(0, latest_realized - rolling_ic_window + 1)
                    for fi in range(m):
                        hist = rank_ic_by_factor[fi][start_u : latest_realized + 1]
                        hist_fin = hist[np.isfinite(hist)]
                        if hist_fin.size >= 5:
                            sd = float(np.std(hist_fin, ddof=1))
                            raw_w[fi] = float(np.mean(hist_fin)) / sd if sd > 1e-12 else 0.0
                abs_sum = float(np.sum(np.abs(raw_w)))
                if abs_sum > 1e-9:
                    weights = raw_w / abs_sum
                else:
                    weights = np.full(m, 1.0 / float(m), dtype=np.float64)

            # Vectorized linear combination across symbols at date t
            num = np.zeros(n_syms, dtype=np.float64)
            w_abs = np.zeros(n_syms, dtype=np.float64)
            for fi in range(m):
                f_row = factor_mats[fi][t]
                fin = np.isfinite(f_row)
                w_i = float(weights[fi])
                num = np.where(fin, num + w_i * f_row, num)
                w_abs = np.where(fin, w_abs + abs(w_i), w_abs)
            comp_mat[t] = np.where(w_abs > 1e-9, num / np.where(w_abs > 1e-9, w_abs, 1.0), np.nan)

        weight_obj = {factor_names[fi]: _clean_float(weights[fi], 10) for fi in range(m)}
        weight_timeline.append({"date": dates[t], "weights": weight_obj})

        # Compact deterministic PIT audit snapshot
        sample_scores = {
            symbols[si]: _clean_float(comp_mat[t, si], 12) for si in audit_sym_indices
        }
        sample_first_factor = {
            symbols[si]: _clean_float(factor_mats[0][t, si], 12) for si in audit_sym_indices
        }
        pit_audit_trail.append(
            {
                "date": dates[t],
                "weights": weight_obj,
                "sampleSymbol": first_sym,
                "standardizedFirstFactor": _clean_float(factor_mats[0][t, 0], 12),
                "compositeScore": _clean_float(comp_mat[t, 0], 12),
                "scores": sample_scores,
                "firstFactorScores": sample_first_factor,
            }
        )

    return comp_mat, weight_timeline, pit_audit_trail


def _compute_forward_and_next_returns(
    close_mat: np.ndarray | None,
    open_mat: np.ndarray | None,
    ret_mat: np.ndarray | None,
    forward_horizon: int,
) -> tuple[np.ndarray, np.ndarray]:
    """Compute strictly causal next-bar returns and T+1..T+H forward returns.

    NEVER includes day t's own return in fwd_ret[t].
    """
    ref = close_mat if close_mat is not None else ret_mat
    assert ref is not None
    t_len, n_syms = ref.shape

    # 1. next_bar_ret[t] is the return realized on bar t (strictly close[t]/close[t-1] - 1 or ret_mat[t])
    next_bar_ret = np.full((t_len, n_syms), np.nan, dtype=np.float64)
    if ret_mat is not None:
        next_bar_ret[1:, :] = np.where(np.isfinite(ret_mat[1:, :]), ret_mat[1:, :], np.nan)
    elif close_mat is not None:
        prev_c = close_mat[:-1, :]
        curr_c = close_mat[1:, :]
        valid = np.isfinite(prev_c) & (prev_c > 0.0) & np.isfinite(curr_c)
        next_bar_ret[1:, :] = np.where(valid, curr_c / np.where(valid, prev_c, 1.0) - 1.0, np.nan)

    # 2. fwd_ret[t] spans strictly t+1 .. t+H
    fwd_ret = np.full((t_len, n_syms), np.nan, dtype=np.float64)
    h = int(forward_horizon)
    if t_len <= h:
        return next_bar_ret, fwd_ret

    # Compound strictly over bars t+1 .. t+H (excluding bar t)
    eq = np.ones((t_len - h, n_syms), dtype=np.float64)
    all_valid = np.ones((t_len - h, n_syms), dtype=bool)
    for k in range(1, h + 1):
        rk = next_bar_ret[k : t_len - h + k, :]
        fin = np.isfinite(rk)
        all_valid &= fin
        eq *= np.where(fin, 1.0 + rk, 1.0)
    compounded = np.where(all_valid, eq - 1.0, np.nan)

    if open_mat is not None and close_mat is not None:
        # Prefer open[t+1] -> close[t+H] when both are valid and positive; fallback to compounded
        start_o = open_mat[1 : t_len - h + 1, :]
        end_c = close_mat[h:, :]
        oc_valid = np.isfinite(start_o) & (start_o > 0.0) & np.isfinite(end_c)
        oc_ret = np.where(oc_valid, end_c / np.where(oc_valid, start_o, 1.0) - 1.0, np.nan)
        fwd_ret[: t_len - h, :] = np.where(oc_valid, oc_ret, compounded)
    else:
        fwd_ret[: t_len - h, :] = compounded

    return next_bar_ret, fwd_ret


def preprocess_factor_panel(
    df: pl.DataFrame,
    config: FactorConfig | dict[str, Any] | None = None,
    *,
    date_col: str = "date",
    symbol_col: str = "symbol",
    group_col: str | None = "industry",
    float_mv_col: str | None = "float_mv",
    beta_col: str | None = "beta",
    vol_col: str | None = "vol",
    cancel_check: Callable[[], None] | None = None,
) -> tuple[pl.DataFrame, dict[str, Any]]:
    """Run DSL evaluation + strictly PIT daily preprocessing/neutralization/orthogonalization.

    Returns (panel_with_processed_factors, audit_metadata).
    """
    cfg = config if isinstance(config, FactorConfig) else FactorConfig.model_validate(config or {})
    _check_cancel(cancel_check)

    require(date_col in df.columns, MISSING_REQUIRED_COLUMNS, f'缺少日期列 "{date_col}"。')
    require(symbol_col in df.columns, MISSING_REQUIRED_COLUMNS, f'缺少标的列 "{symbol_col}"。')

    df_cols = set(df.columns)
    eff_group_col = _resolve_col(df_cols, group_col, ("industry", "industry_sw1", "sector"))
    eff_mv_col = _resolve_col(df_cols, float_mv_col, ("float_mv", "circ_mv", "market_cap", "total_mv"))
    eff_beta_col = _resolve_col(df_cols, beta_col, ("beta", "beta_60d"))
    eff_vol_col = _resolve_col(df_cols, vol_col, ("vol", "volatility", "vol_20d"))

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

    factor_cols: list[str] = []
    if cfg.factorColumns:
        factor_cols.extend(cfg.factorColumns)
    for dn in dsl_names:
        if dn not in factor_cols:
            factor_cols.append(dn)

    if not factor_cols:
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
        excluded = set(_RESERVED_NON_FACTOR_COLS) | {
            c for c in (date_col, symbol_col, eff_group_col, eff_mv_col, eff_beta_col, eff_vol_col) if c
        }
        for col, dtype in zip(work_df.columns, work_df.dtypes):
            if col not in excluded and dtype in numeric_dtypes and not is_lookahead_column(col):
                factor_cols.append(col)

    require(
        len(factor_cols) >= 1,
        MISSING_REQUIRED_COLUMNS,
        "未检测到可用数值因子列，请显式指定 factorColumns 或 dslExpressions。",
    )
    for col in factor_cols:
        require(col in work_df.columns, MISSING_REQUIRED_COLUMNS, f'指定因子列 "{col}" 不存在。', {"column": col})
        if is_lookahead_column(col):
            raise QuantEngineError(
                LOOKAHEAD_SUSPECTED,
                f'因子列 "{col}" 名称命中未来函数高危规则，已拒绝分析。',
                {"column": col},
            )

    neut_factors = list(cfg.neutralizeFactors) if cfg.neutralizeFactors else []
    if neut_factors:
        if "size" in neut_factors:
            require(eff_mv_col is not None, MISSING_REQUIRED_COLUMNS, "启用市值中性化需要 float_mv/流通市值列。")
        if "industry" in neut_factors:
            require(eff_group_col is not None, MISSING_REQUIRED_COLUMNS, "启用行业中性化需要 industry/sector 列。")
        if "beta" in neut_factors:
            require(eff_beta_col is not None, MISSING_REQUIRED_COLUMNS, "启用 Beta 中性化需要 beta 列。")
        if "vol" in neut_factors:
            require(eff_vol_col is not None, MISSING_REQUIRED_COLUMNS, "启用波动率中性化需要 vol 列。")
    elif cfg.neutralizeBySector:
        require(eff_group_col is not None, MISSING_REQUIRED_COLUMNS, "启用行业中性化需要 industry/sector 列。")

    # Deterministic sort and index mapping into compact (T, N) arrays
    work_df = work_df.sort([date_col, symbol_col])
    unique_dates_raw = work_df.get_column(date_col).unique(maintain_order=True)
    unique_syms_raw = work_df.get_column(symbol_col).unique().sort()
    t_len = unique_dates_raw.len()
    n_syms = unique_syms_raw.len()

    date_index_df = pl.DataFrame({date_col: unique_dates_raw, "__t_idx": np.arange(t_len, dtype=np.int32)})
    sym_index_df = pl.DataFrame({symbol_col: unique_syms_raw, "__s_idx": np.arange(n_syms, dtype=np.int32)})
    indexed = work_df.join(date_index_df, on=date_col, how="left").join(sym_index_df, on=symbol_col, how="left")
    t_idx = indexed.get_column("__t_idx").to_numpy()
    s_idx = indexed.get_column("__s_idx").to_numpy()

    ln_mv_mat: np.ndarray | None = None
    if eff_mv_col is not None and ("size" in neut_factors):
        mv_vals = indexed.get_column(eff_mv_col).cast(pl.Float64).to_numpy()
        mv_mat = np.full((t_len, n_syms), np.nan, dtype=np.float64)
        mv_mat[t_idx, s_idx] = mv_vals
        ln_mv_mat = np.where(np.isfinite(mv_mat) & (mv_mat > 0.0), np.log(np.where(mv_mat > 0.0, mv_mat, 1.0)), np.nan)

    ind_mat, n_ind = (
        _build_industry_codes(indexed, eff_group_col, t_idx, s_idx, t_len, n_syms)
        if (("industry" in neut_factors) or cfg.neutralizeBySector)
        else (None, 0)
    )

    beta_mat: np.ndarray | None = None
    if eff_beta_col is not None and ("beta" in neut_factors):
        beta_mat = np.full((t_len, n_syms), np.nan, dtype=np.float64)
        beta_mat[t_idx, s_idx] = indexed.get_column(eff_beta_col).cast(pl.Float64).to_numpy()

    vol_mat: np.ndarray | None = None
    if eff_vol_col is not None and ("vol" in neut_factors):
        vol_mat = np.full((t_len, n_syms), np.nan, dtype=np.float64)
        vol_mat[t_idx, s_idx] = indexed.get_column(eff_vol_col).cast(pl.Float64).to_numpy()

    processed_mats: list[np.ndarray] = []
    neut_audit_by_factor: dict[str, dict[str, float | None]] = {}
    for col in factor_cols:
        raw_mat = np.full((t_len, n_syms), np.nan, dtype=np.float64)
        raw_mat[t_idx, s_idx] = indexed.get_column(col).cast(pl.Float64).to_numpy()
        std_mat, f_audit = _neutralize_and_standardize_factor(
            raw_mat,
            winsorize_mad=cfg.winsorizeMad,
            standardize=cfg.standardize,
            neutralize_factors=neut_factors if neut_factors else None,
            neutralize_by_sector=cfg.neutralizeBySector,
            ln_mv_mat=ln_mv_mat,
            ind_mat=ind_mat,
            n_ind=n_ind,
            beta_mat=beta_mat,
            vol_mat=vol_mat,
            cancel_check=cancel_check,
        )
        processed_mats.append(std_mat)
        neut_audit_by_factor[col] = f_audit

    orth_max_corr: float | None = None
    if cfg.orthogonalize == "symmetric" and len(processed_mats) >= 2:
        processed_mats, orth_max_corr = symmetric_orthogonalize_panel(processed_mats, cancel_check=cancel_check)

    new_cols = [
        pl.Series(name=f"{col}_processed", values=processed_mats[i][t_idx, s_idx])
        for i, col in enumerate(factor_cols)
    ]
    out_df = work_df.with_columns(new_cols)
    meta = {
        "factorColumns": factor_cols,
        "neutralizationAudit": {
            "enabled": bool(neut_factors or cfg.neutralizeBySector),
            "factors": neut_factors if neut_factors else (["industry"] if cfg.neutralizeBySector else []),
            "maxAbsCorrByFactor": neut_audit_by_factor,
        },
        "orthogonalizationAudit": {
            "mode": cfg.orthogonalize,
            "maxAbsPairwiseCorr": orth_max_corr,
        },
    }
    return out_df, meta


def run_factor_v2(
    df: pl.DataFrame,
    config: FactorConfig | dict[str, Any] | None = None,
    *,
    date_col: str = "date",
    symbol_col: str = "symbol",
    close_col: str = "close",
    open_col: str | None = None,
    return_col: str | None = None,
    group_col: str | None = "industry",
    float_mv_col: str | None = "float_mv",
    beta_col: str | None = "beta",
    vol_col: str | None = "vol",
    ann_factor: float = 252.0,
    cancel_check: Callable[[], None] | None = None,
) -> dict[str, Any]:
    """Run V2 cross-sectional multi-factor research engine on a Polars panel DataFrame."""
    _check_cancel(cancel_check)

    cfg = config if isinstance(config, FactorConfig) else FactorConfig.model_validate(config or {})
    warnings: list[str] = []

    require(date_col in df.columns, MISSING_REQUIRED_COLUMNS, f'缺少日期列 "{date_col}"。', {"column": date_col})
    require(symbol_col in df.columns, MISSING_REQUIRED_COLUMNS, f'缺少标的列 "{symbol_col}"。', {"column": symbol_col})

    df_cols = set(df.columns)
    eff_close_col = _resolve_col(df_cols, close_col, ("adj_close", "close"))
    eff_open_col = open_col if (open_col is not None and open_col in df_cols) else None
    if open_col is not None and eff_open_col is None:
        raise QuantEngineError(MISSING_REQUIRED_COLUMNS, f'指定的开盘价列 "{open_col}" 不存在。', {"column": open_col})
    eff_ret_col = return_col if (return_col is not None and return_col in df_cols) else None
    if return_col is not None and eff_ret_col is None:
        raise QuantEngineError(MISSING_REQUIRED_COLUMNS, f'指定的收益率列 "{return_col}" 不存在。', {"column": return_col})
    require(
        eff_close_col is not None or eff_ret_col is not None,
        MISSING_REQUIRED_COLUMNS,
        f'面板必须包含价格列 "{close_col}" 或收益率列。',
    )

    eff_group_col = _resolve_col(df_cols, group_col, ("industry", "industry_sw1", "sector"))
    eff_mv_col = _resolve_col(df_cols, float_mv_col, ("float_mv", "circ_mv", "market_cap", "total_mv"))
    eff_beta_col = _resolve_col(df_cols, beta_col, ("beta", "beta_60d"))
    eff_vol_col = _resolve_col(df_cols, vol_col, ("vol", "volatility", "vol_20d"))

    # 1. Evaluate safe causal DSL expressions (if configured)
    work_df = df
    dsl_evaluated_names: list[str] = []
    if cfg.dslExpressions:
        work_df = evaluate_dsl_expressions(
            work_df,
            cfg.dslExpressions,
            date_col=date_col,
            symbol_col=symbol_col,
            group_col=eff_group_col,
        )
        dsl_evaluated_names = [item.name for item in cfg.dslExpressions]
    _check_cancel(cancel_check)

    # 2. Resolve & audit candidate factor columns
    factor_cols: list[str] = []
    if cfg.factorColumns:
        factor_cols.extend(cfg.factorColumns)
    for dn in dsl_evaluated_names:
        if dn not in factor_cols:
            factor_cols.append(dn)

    if not factor_cols:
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
        excluded = set(_RESERVED_NON_FACTOR_COLS) | {
            c
            for c in (
                date_col,
                symbol_col,
                eff_close_col,
                eff_open_col,
                eff_ret_col,
                eff_group_col,
                eff_mv_col,
                eff_beta_col,
                eff_vol_col,
            )
            if c
        }
        for col, dtype in zip(work_df.columns, work_df.dtypes):
            if col not in excluded and dtype in numeric_dtypes and not is_lookahead_column(col):
                factor_cols.append(col)

    require(
        len(factor_cols) >= 1,
        MISSING_REQUIRED_COLUMNS,
        "面板中未检测到可用的数值因子列，请显式指定 factor.factorColumns 或 dslExpressions。",
    )
    for col in factor_cols:
        require(col in work_df.columns, MISSING_REQUIRED_COLUMNS, f'指定因子列 "{col}" 不存在。', {"column": col})
        if is_lookahead_column(col):
            raise QuantEngineError(
                LOOKAHEAD_SUSPECTED,
                f'因子列 "{col}" 名称命中未来函数高危规则（future/next/lead/target/fwd），已拒绝分析。',
                {"column": col},
            )

    neut_factors = list(cfg.neutralizeFactors) if cfg.neutralizeFactors else []
    if neut_factors:
        if "size" in neut_factors:
            require(eff_mv_col is not None, MISSING_REQUIRED_COLUMNS, "启用市值中性化需要 float_mv/流通市值列。")
        if "industry" in neut_factors:
            require(eff_group_col is not None, MISSING_REQUIRED_COLUMNS, "启用行业中性化需要 industry/sector 列。")
        if "beta" in neut_factors:
            require(eff_beta_col is not None, MISSING_REQUIRED_COLUMNS, "启用 Beta 中性化需要 beta 列。")
        if "vol" in neut_factors:
            require(eff_vol_col is not None, MISSING_REQUIRED_COLUMNS, "启用波动率中性化需要 vol 列。")
    elif cfg.neutralizeBySector:
        require(eff_group_col is not None, MISSING_REQUIRED_COLUMNS, "启用行业中性化需要 industry/sector 列。")

    # 3. Deterministic panel indexing (Polars vectorized join -> compact (T, N) NumPy arrays)
    # Deduplicate (date, symbol) keeping last row deterministically after stable sort
    work_df = work_df.sort([date_col, symbol_col])
    unique_dates_s = work_df.get_column(date_col).unique(maintain_order=True)
    unique_syms_s = work_df.get_column(symbol_col).unique().sort()

    t_len = unique_dates_s.len()
    n_syms = unique_syms_s.len()
    require(n_syms >= 3, UNSUPPORTED_QUANT_SCHEMA, "截面多因子体检需要包含多个标的（至少 3 个）的面板数据。")
    require(
        n_syms >= cfg.quantiles,
        INSUFFICIENT_OBSERVATIONS,
        f"标的数量（{n_syms}）小于分组数（{cfg.quantiles}）。",
    )
    min_dates = cfg.forwardHorizon + 10
    require(
        t_len >= min_dates,
        INSUFFICIENT_OBSERVATIONS,
        f"日期期数不足（当前 {t_len} 期，至少需要 {min_dates} 期）。",
    )

    dates = [_date_to_str(d) for d in unique_dates_s.to_list()]
    symbols = [str(s) for s in unique_syms_s.to_list()]

    date_index_df = pl.DataFrame({date_col: unique_dates_s, "__t_idx": np.arange(t_len, dtype=np.int32)})
    sym_index_df = pl.DataFrame({symbol_col: unique_syms_s, "__s_idx": np.arange(n_syms, dtype=np.int32)})
    indexed = work_df.join(date_index_df, on=date_col, how="left").join(sym_index_df, on=symbol_col, how="left")
    t_idx = indexed.get_column("__t_idx").to_numpy()
    s_idx = indexed.get_column("__s_idx").to_numpy()
    _check_cancel(cancel_check)

    def _to_matrix(col_name: str | None) -> np.ndarray | None:
        if col_name is None:
            return None
        mat = np.full((t_len, n_syms), np.nan, dtype=np.float64)
        vals = indexed.get_column(col_name).cast(pl.Float64).to_numpy()
        mat[t_idx, s_idx] = vals
        return mat

    close_mat = _to_matrix(eff_close_col)
    open_mat = _to_matrix(eff_open_col)
    ret_mat = _to_matrix(eff_ret_col)

    next_bar_ret_mat, fwd_ret_mat = _compute_forward_and_next_returns(
        close_mat,
        open_mat,
        ret_mat,
        cfg.forwardHorizon,
    )
    _check_cancel(cancel_check)

    # 4. Build neutralization control matrices if needed
    ln_mv_mat: np.ndarray | None = None
    if eff_mv_col is not None and ("size" in neut_factors):
        mv_mat = _to_matrix(eff_mv_col)
        assert mv_mat is not None
        ln_mv_mat = np.where(np.isfinite(mv_mat) & (mv_mat > 0.0), np.log(np.where(mv_mat > 0.0, mv_mat, 1.0)), np.nan)

    ind_mat, n_ind = (
        _build_industry_codes(indexed, eff_group_col, t_idx, s_idx, t_len, n_syms)
        if (("industry" in neut_factors) or cfg.neutralizeBySector)
        else (None, 0)
    )
    beta_mat = _to_matrix(eff_beta_col) if ("beta" in neut_factors) else None
    vol_mat = _to_matrix(eff_vol_col) if ("vol" in neut_factors) else None

    in_universe_mat: np.ndarray | None = None
    if "in_universe" in indexed.columns:
        iu_arr = np.zeros((t_len, n_syms), dtype=bool)
        iu_series = indexed.get_column("in_universe")
        iu_vals = (
            iu_series.fill_null(False).to_numpy()
            if iu_series.dtype == pl.Boolean
            else (iu_series.cast(pl.Float64).fill_null(0.0).to_numpy() != 0.0)
        )
        iu_arr[t_idx, s_idx] = iu_vals
        in_universe_mat = iu_arr

    # 5. Strictly PIT per-date preprocessing & multivariate neutralization
    std_factor_mats: list[np.ndarray] = []
    neut_audit_by_factor: dict[str, dict[str, float | None]] = {}
    for col in factor_cols:
        _check_cancel(cancel_check)
        raw_mat = _to_matrix(col)
        assert raw_mat is not None
        if in_universe_mat is not None:
            raw_mat = np.where(in_universe_mat, raw_mat, np.nan)
        std_mat, f_audit = _neutralize_and_standardize_factor(
            raw_mat,
            winsorize_mad=cfg.winsorizeMad,
            standardize=cfg.standardize,
            neutralize_factors=neut_factors if neut_factors else None,
            neutralize_by_sector=cfg.neutralizeBySector,
            ln_mv_mat=ln_mv_mat,
            ind_mat=ind_mat,
            n_ind=n_ind,
            beta_mat=beta_mat,
            vol_mat=vol_mat,
            cancel_check=cancel_check,
        )
        std_factor_mats.append(std_mat)
        neut_audit_by_factor[col] = f_audit

    # 6. Optional Löwdin symmetric orthogonalization (order-invariant, strictly PIT per date)
    orth_max_daily_corr: float | None = None
    if cfg.orthogonalize == "symmetric" and len(std_factor_mats) >= 2:
        std_factor_mats, orth_max_daily_corr = symmetric_orthogonalize_panel(
            std_factor_mats,
            cancel_check=cancel_check,
        )

    # 7. Evaluate each candidate factor
    one_way_bps = float(cfg.commissionBps) + float(cfg.slippageBps)
    trials_count = int(cfg.trialsCountOverride) if cfg.trialsCountOverride is not None else len(factor_cols)

    evaluated: list[dict[str, Any]] = []
    for fi, col in enumerate(factor_cols):
        _check_cancel(cancel_check)
        rep = _evaluate_single_factor(
            col,
            std_factor_mats[fi],
            dates,
            fwd_ret_mat,
            next_bar_ret_mat,
            quantiles=cfg.quantiles,
            forward_horizon=cfg.forwardHorizon,
            rebalance_mode=cfg.rebalanceMode,
            buffer_pct=cfg.bufferPct,
            rolling_ic_window=cfg.rollingIcWindow,
            ann_factor=ann_factor,
            one_way_bps=one_way_bps,
            trials_count=trials_count,
            cancel_check=cancel_check,
        )
        evaluated.append(rep)

    # 8. Multiple-testing correction: BH-FDR across candidate factors & CSCV-PBO (when M >= 4)
    p_values = [rep["pValueNeweyWest"] for rep in evaluated]
    q_values = qstats.benjamini_hochberg_fdr(p_values)
    fdr_by_factor: dict[str, float | None] = {}
    for rep, qv in zip(evaluated, q_values):
        rep["fdrQValue"] = _clean_float(qv, 6)
        rep["fdrSignificant"] = bool(qv is not None and qv < 0.05)
        fdr_by_factor[rep["factor"]] = rep["fdrQValue"]

    pbo_details: dict[str, Any] | None = None
    pbo_val: float | None = None
    if len(factor_cols) >= 4:
        # Prefer aligned long-short net returns across all M factors; fallback to RankIC matrix if sparse
        ls_mat = np.column_stack([rep["_lsNetByT"] for rep in evaluated])
        valid_ls_rows = np.all(np.isfinite(ls_mat), axis=1)
        if int(valid_ls_rows.sum()) >= 8:
            pbo_matrix = ls_mat[valid_ls_rows]
        else:
            ic_mat = np.column_stack([rep["_rankIcByT"] for rep in evaluated])
            valid_ic_rows = np.all(np.isfinite(ic_mat), axis=1)
            pbo_matrix = ic_mat[valid_ic_rows]
        pbo_details = qstats.cscv_pbo(pbo_matrix, n_slices=8)
        pbo_val = pbo_details.get("pbo")
        if pbo_val is not None and pbo_val > 0.50:
            warnings.append(f"CSCV-PBO={pbo_val:.4f} > 0.50，多因子筛选存在高过拟合风险。")

    # 9. Cross-sectional average factor correlation matrix & collinearity alerts
    m_factors = len(factor_cols)
    corr_matrix: list[list[float | None]] = [[None] * m_factors for _ in range(m_factors)]
    collinearity_alerts: list[dict[str, Any]] = []
    max_avg_pairwise_corr: float | None = None

    for i in range(m_factors):
        corr_matrix[i][i] = 1.0
        for j in range(i + 1, m_factors):
            mi = std_factor_mats[i]
            mj = std_factor_mats[j]
            mask = np.isfinite(mi) & np.isfinite(mj)
            cnt = mask.sum(axis=1)
            v_days = np.flatnonzero(cnt >= 3)
            if v_days.size == 0:
                avg_c = None
            else:
                a = np.where(mask[v_days], mi[v_days], 0.0)
                b = np.where(mask[v_days], mj[v_days], 0.0)
                c_f = cnt[v_days].astype(np.float64)
                da = np.where(mask[v_days], a - (a.sum(axis=1) / c_f)[:, None], 0.0)
                db = np.where(mask[v_days], b - (b.sum(axis=1) / c_f)[:, None], 0.0)
                den = np.sqrt((da * da).sum(axis=1) * (db * db).sum(axis=1))
                cov_ab = (da * db).sum(axis=1)
                day_corrs = np.divide(
                    cov_ab, den, out=np.full(den.shape, np.nan, dtype=np.float64), where=den > 1e-15
                )
                fin_corrs = day_corrs[np.isfinite(day_corrs)]
                avg_c = float(np.mean(fin_corrs)) if fin_corrs.size > 0 else None
            corr_matrix[i][j] = _clean_float(avg_c, 8)
            corr_matrix[j][i] = _clean_float(avg_c, 8)
            if avg_c is not None:
                max_avg_pairwise_corr = (
                    abs(avg_c) if max_avg_pairwise_corr is None else max(max_avg_pairwise_corr, abs(avg_c))
                )
                if abs(avg_c) >= 0.70:
                    collinearity_alerts.append(
                        {
                            "factorA": factor_cols[i],
                            "factorB": factor_cols[j],
                            "avgCorrelation": _clean_float(avg_c, 6),
                        }
                    )

    if collinearity_alerts:
        warnings.append(
            f"检测到 {len(collinearity_alerts)} 对高相关共线性因子（|corr| >= 0.70），建议启用 symmetric 正交化或剔除冗余因子。"
        )

    # 10. Strictly Point-in-Time multi-factor combination (equal / rolling_icir / ridge / lightgbm)
    rank_ic_by_factor = [rep["_rankIcByT"] for rep in evaluated]
    comp_mat, weight_timeline, pit_audit_trail = _combine_factors_pit(
        factor_cols,
        std_factor_mats,
        rank_ic_by_factor,
        fwd_ret_mat,
        dates,
        symbols,
        combine_method=cfg.combineMethod,
        forward_horizon=cfg.forwardHorizon,
        embargo_periods=cfg.embargoPeriods,
        rolling_ic_window=cfg.rollingIcWindow,
        cancel_check=cancel_check,
    )

    composite_report: dict[str, Any] | None = None
    if m_factors >= 2 or cfg.combineMethod in ("ridge", "lightgbm"):
        raw_comp = _evaluate_single_factor(
            f"composite_{cfg.combineMethod}",
            comp_mat,
            dates,
            fwd_ret_mat,
            next_bar_ret_mat,
            quantiles=cfg.quantiles,
            forward_horizon=cfg.forwardHorizon,
            rebalance_mode=cfg.rebalanceMode,
            buffer_pct=cfg.bufferPct,
            rolling_ic_window=cfg.rollingIcWindow,
            ann_factor=ann_factor,
            one_way_bps=one_way_bps,
            trials_count=trials_count,
            cancel_check=cancel_check,
        )
        raw_comp.pop("_rankIcByT", None)
        raw_comp.pop("_lsNetByT", None)
        composite_report = raw_comp

    factor_reports: list[dict[str, Any]] = []
    for rep in evaluated:
        clean = {k: v for k, v in rep.items() if not k.startswith("_")}
        factor_reports.append(clean)

    all_reports = [*factor_reports, *([composite_report] if composite_report else [])]
    incomplete = [
        f["factor"]
        for f in all_reports
        if any(q["missingReturnPeriods"] > 0 for q in f["quantileSummary"])
        or f["longShortMissingReturnPeriods"] > 0
    ]
    if incomplete:
        warnings.append(
            f"因子 {'、'.join(incomplete)} 的持仓次期收益缺失；不重选标的、不填零，不报告受影响分组及涉及缺失腿的多空绩效。"
        )
    score_missing_held = [
        f"{f['factor']}({f['scoreMissingHeldPeriods']}期)"
        for f in all_reports
        if f["scoreMissingHeldPeriods"] > 0
    ]
    if score_missing_held:
        warnings.append(
            f"因子 {'、'.join(score_missing_held)} 存在持仓日评分缺失；已跳过当日新调仓并继续对既有持仓按次期真实收益计价。"
        )
    decay_factors = [f["factor"] for f in factor_reports if f["alphaDecayWarning"]]
    if decay_factors:
        warnings.append(f"检测到 Alpha 衰减预警因子：{'、'.join(decay_factors)}（后半期 RankIC 较前半期显著下滑）。")
    if m_factors >= 4:
        warnings.append(f"本次同时检验 {m_factors} 个因子，已输出 Newey-West/PSR/DSR/BH-FDR/CSCV-PBO 多重检验审计指标。")

    return {
        "config": {
            "factorColumns": factor_cols,
            "dslExpressions": dsl_evaluated_names,
            "forwardHorizon": cfg.forwardHorizon,
            "quantiles": cfg.quantiles,
            "standardize": cfg.standardize,
            "winsorizeMad": cfg.winsorizeMad,
            "neutralizeBySector": cfg.neutralizeBySector,
            "neutralizeFactors": neut_factors if neut_factors else None,
            "orthogonalize": cfg.orthogonalize,
            "rebalanceMode": cfg.rebalanceMode,
            "bufferPct": cfg.bufferPct,
            "rollingIcWindow": cfg.rollingIcWindow,
            "combineMethod": cfg.combineMethod,
            "embargoPeriods": cfg.embargoPeriods,
            "trialsCount": trials_count,
            "oneWayBps": one_way_bps,
            "annualizationFactor": float(ann_factor),
        },
        "pointInTimeEnforced": True,
        "factors": factor_reports,
        "composite": composite_report,
        "multipleTesting": {
            "trialsCount": trials_count,
            "fdrByFactor": fdr_by_factor,
            "pbo": _clean_float(pbo_val, 6),
            "pboDetails": pbo_details,
        },
        "pbo": _clean_float(pbo_val, 6),
        "neutralizationAudit": {
            "enabled": bool(neut_factors or cfg.neutralizeBySector),
            "factors": neut_factors if neut_factors else (["industry"] if cfg.neutralizeBySector else []),
            "maxAbsCorrByFactor": neut_audit_by_factor,
        },
        "orthogonalizationAudit": {
            "mode": cfg.orthogonalize,
            "maxAbsPairwiseCorr": max_avg_pairwise_corr,
            "dailyMaxAbsPairwiseCorr": orth_max_daily_corr,
        },
        "correlationMatrix": {
            "factors": factor_cols,
            "matrix": corr_matrix,
        },
        "collinearityAlerts": collinearity_alerts,
        "latestWeights": weight_timeline[-1] if weight_timeline else None,
        "weightTimeline": weight_timeline,
        "pitAuditTrail": pit_audit_trail,
        "warnings": warnings,
    }
