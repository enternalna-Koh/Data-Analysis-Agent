"""Deterministic quantitative statistics primitives shared across CN multi-factor & ETF allocation engines."""

from __future__ import annotations

import itertools
import math
from typing import Any, Sequence

import numpy as np
from scipy import stats as sp_stats

EULER_MASCHERONI = 0.5772156649015329


def _clean_float(value: float | np.floating | None, digits: int | None = None) -> float | None:
    if value is None:
        return None
    f = float(value)
    if not math.isfinite(f):
        return None
    if digits is not None:
        f = round(f, digits)
        if f == 0.0:
            return 0.0
    return f


def annual_rate_to_periodic(annual_rates: float | np.ndarray, ann_factor: float = 252.0) -> float | np.ndarray:
    """Convert annual risk-free rate(s) to per-period compound rate (1 + r_ann)^(1/ann_factor) - 1."""
    ann = float(ann_factor)
    if np.ndim(annual_rates) == 0:
        return float((1.0 + float(annual_rates)) ** (1.0 / ann) - 1.0)
    arr = np.asarray(annual_rates, dtype=np.float64)
    return np.power(np.maximum(1e-12, 1.0 + arr), 1.0 / ann) - 1.0


def newey_west_tstat(
    series: np.ndarray | Sequence[float],
    maxlags: int,
    *,
    use_correction: bool = True,
) -> dict[str, float | int | None]:
    """
    One-sample mean t-test with Newey-West (HAC) Bartlett kernel variance estimator.

    Matches statsmodels.stats.sandwich_covariance.cov_hac(OLS(y, ones).fit(), nlags=maxlags,
    use_correction=use_correction) to < 1e-12.
    """
    arr = np.asarray(series, dtype=np.float64).ravel()
    arr = arr[np.isfinite(arr)]
    n = int(arr.size)
    if n == 0:
        return {
            "mean": None,
            "t_stat_raw": None,
            "t_stat_nw": None,
            "se_nw": None,
            "p_value_nw": None,
            "n_obs": 0,
        }
    mu = float(np.mean(arr))
    if n < 3:
        return {
            "mean": _clean_float(mu),
            "t_stat_raw": None,
            "t_stat_nw": None,
            "se_nw": None,
            "p_value_nw": None,
            "n_obs": n,
        }

    e = arr - mu
    std_raw = float(np.std(arr, ddof=1))
    se_raw = std_raw / math.sqrt(n)
    t_stat_raw = mu / se_raw if se_raw > 1e-15 else None

    lags = max(0, min(int(maxlags), n - 1))
    gamma_0 = float(np.dot(e, e)) / n
    omega2 = gamma_0
    for lag in range(1, lags + 1):
        weight = 1.0 - lag / (lags + 1.0)
        gamma_l = float(np.dot(e[lag:], e[:-lag])) / n
        omega2 += 2.0 * weight * gamma_l

    # Guard against numerical negativity in edge cases.
    if omega2 < 0.0:
        omega2 = max(0.0, gamma_0)

    var_mean = omega2 / n
    if use_correction:
        var_mean *= n / (n - 1.0)

    se_nw = math.sqrt(var_mean) if var_mean > 0.0 else 0.0
    if se_nw > 1e-15:
        t_stat_nw = mu / se_nw
        # Two-sided p-value using Student-t(df=n-1) consistent with OLS HAC t-test.
        p_value_nw = float(2.0 * sp_stats.t.sf(abs(t_stat_nw), df=n - 1))
    else:
        t_stat_nw = None
        p_value_nw = None

    return {
        "mean": _clean_float(mu),
        "t_stat_raw": _clean_float(t_stat_raw),
        "t_stat_nw": _clean_float(t_stat_nw),
        "se_nw": _clean_float(se_nw),
        "p_value_nw": _clean_float(p_value_nw),
        "n_obs": n,
    }


def _psr_core(
    sr_obs_period: float,
    sr_bench_period: float,
    n_obs: int,
    skew: float,
    kurtosis_pearson: float,
) -> float:
    denom_sq = 1.0 - skew * sr_obs_period + 0.25 * (kurtosis_pearson - 1.0) * (sr_obs_period ** 2)
    denom = math.sqrt(max(1e-12, denom_sq))
    z = (sr_obs_period - sr_bench_period) * math.sqrt(max(1, n_obs - 1)) / denom
    return float(sp_stats.norm.cdf(z))


def probabilistic_sharpe_ratio(
    returns: np.ndarray | Sequence[float],
    benchmark_sr: float = 0.0,
    ann_factor: float = 252.0,
) -> dict[str, float | int | None]:
    """
    Bailey & López de Prado (2012/2014) Probabilistic Sharpe Ratio (PSR).

    benchmark_sr is expressed on the annualized Sharpe scale (0.0 is scale-invariant).
    """
    arr = np.asarray(returns, dtype=np.float64).ravel()
    arr = arr[np.isfinite(arr)]
    n = int(arr.size)
    if n < 3:
        return {
            "psr": None,
            "sr_observed": None,
            "benchmark_sr": _clean_float(benchmark_sr),
            "skew": None,
            "kurtosis": None,
            "n_obs": n,
        }

    mu = float(np.mean(arr))
    sd = float(np.std(arr, ddof=1))
    if sd <= 1e-15:
        return {
            "psr": None,
            "sr_observed": None,
            "benchmark_sr": _clean_float(benchmark_sr),
            "skew": 0.0,
            "kurtosis": 3.0,
            "n_obs": n,
        }

    sqrt_ann = math.sqrt(float(ann_factor))
    sr_period = mu / sd
    sr_ann = sr_period * sqrt_ann
    sr_bench_period = float(benchmark_sr) / sqrt_ann

    skew = float(sp_stats.skew(arr, bias=False)) if n >= 3 else 0.0
    kurt_pearson = float(sp_stats.kurtosis(arr, fisher=False, bias=False)) if n >= 4 else 3.0
    if not math.isfinite(skew):
        skew = 0.0
    if not math.isfinite(kurt_pearson):
        kurt_pearson = 3.0

    psr = _psr_core(sr_period, sr_bench_period, n, skew, kurt_pearson)
    return {
        "psr": _clean_float(psr),
        "sr_observed": _clean_float(sr_ann),
        "benchmark_sr": _clean_float(benchmark_sr),
        "skew": _clean_float(skew),
        "kurtosis": _clean_float(kurt_pearson),
        "n_obs": n,
    }


def deflated_sharpe_ratio(
    returns: np.ndarray | Sequence[float],
    n_trials: int = 1,
    ann_factor: float = 252.0,
    sr_std_override: float | None = None,
) -> dict[str, float | int | None]:
    """
    Bailey & López de Prado (2014) Deflated Sharpe Ratio (DSR).

    Computes PSR against SR* = 0 and DSR against E[max_k SR_k] across n_trials independent trials.
    """
    trials = max(1, int(n_trials))
    base = probabilistic_sharpe_ratio(returns, benchmark_sr=0.0, ann_factor=ann_factor)
    n = int(base["n_obs"] or 0)
    if base["psr"] is None or base["sr_observed"] is None or n < 3:
        return {
            "psr": base["psr"],
            "dsr": None,
            "sr_observed": base["sr_observed"],
            "sr_expected_max": None,
            "skew": base["skew"],
            "kurtosis": base["kurtosis"],
            "n_trials": trials,
            "n_obs": n,
        }

    sqrt_ann = math.sqrt(float(ann_factor))
    sr_obs_ann = float(base["sr_observed"])
    sr_obs_period = sr_obs_ann / sqrt_ann
    skew = float(base["skew"] or 0.0)
    kurt_pearson = float(base["kurtosis"] or 3.0)

    if trials <= 1:
        sr_expected_max_period = 0.0
    else:
        if sr_std_override is not None and math.isfinite(sr_std_override) and sr_std_override > 0.0:
            # Treat sr_std_override on the annualized SR scale for consistency with sr_observed.
            sr_std_period = float(sr_std_override) / sqrt_ann
        else:
            # Asymptotic standard error of the period Sharpe ratio under the null / sample moments.
            denom_sq = max(1e-12, 1.0 - skew * sr_obs_period + 0.25 * (kurt_pearson - 1.0) * (sr_obs_period ** 2))
            sr_std_period = math.sqrt(denom_sq / max(1, n - 1))

        z1 = float(sp_stats.norm.ppf(1.0 - 1.0 / trials))
        z2 = float(sp_stats.norm.ppf(1.0 - 1.0 / (trials * math.e)))
        sr_expected_max_period = max(0.0, sr_std_period * ((1.0 - EULER_MASCHERONI) * z1 + EULER_MASCHERONI * z2))

    dsr = _psr_core(sr_obs_period, sr_expected_max_period, n, skew, kurt_pearson)
    return {
        "psr": base["psr"],
        "dsr": _clean_float(dsr),
        "sr_observed": base["sr_observed"],
        "sr_expected_max": _clean_float(sr_expected_max_period * sqrt_ann),
        "skew": base["skew"],
        "kurtosis": base["kurtosis"],
        "n_trials": trials,
        "n_obs": n,
    }


def benjamini_hochberg_fdr(p_values: Sequence[float | None]) -> list[float | None]:
    """Benjamini-Hochberg FDR adjusted q-values preserving None positions."""
    result: list[float | None] = [None] * len(p_values)
    valid: list[tuple[int, float]] = []
    for idx, p in enumerate(p_values):
        if p is not None and math.isfinite(float(p)):
            valid.append((idx, max(0.0, min(1.0, float(p)))))
    m = len(valid)
    if m == 0:
        return result

    valid.sort(key=lambda pair: (pair[1], pair[0]))
    q_sorted = [0.0] * m
    running_min = 1.0
    for rank_idx in range(m - 1, -1, -1):
        rank = rank_idx + 1
        raw_q = valid[rank_idx][1] * m / rank
        running_min = min(running_min, raw_q, 1.0)
        q_sorted[rank_idx] = max(0.0, running_min)

    for (orig_idx, _), q_val in zip(valid, q_sorted):
        result[orig_idx] = _clean_float(q_val)
    return result


def cscv_pbo(
    returns_matrix: np.ndarray,
    n_slices: int = 8,
) -> dict[str, Any]:
    """
    Combinatorially Symmetric Cross-Validation Probability of Backtest Overfitting (CSCV-PBO).

    returns_matrix: shape (T, M) with M >= 4 candidate strategies/configurations.
    Deterministically enumerates all C(S, S/2) equal-sized splits.
    """
    mat = np.asarray(returns_matrix, dtype=np.float64)
    if mat.ndim != 2:
        return {"pbo": None, "n_combinations": 0, "n_slices": 0, "n_strategies": 0, "median_logit": None}

    t_len, m_strats = mat.shape
    s = int(n_slices)
    if s < 2 or s % 2 != 0:
        s = max(2, (s // 2) * 2)
    s = min(s, 12)  # Bound C(12, 6) = 924 for deterministic fast execution.

    if m_strats < 4 or t_len < s:
        return {
            "pbo": None,
            "n_combinations": 0,
            "n_slices": s,
            "n_strategies": int(m_strats),
            "median_logit": None,
        }

    # Replace non-finite values with 0 so slice evaluations stay deterministic.
    clean = np.where(np.isfinite(mat), mat, 0.0)
    block_len = t_len // s
    trimmed = clean[: block_len * s, :]
    blocks = trimmed.reshape(s, block_len, m_strats)

    def _column_sharpe(sample: np.ndarray) -> np.ndarray:
        mu = np.mean(sample, axis=0)
        sd = np.std(sample, axis=0, ddof=1)
        out = np.zeros(sample.shape[1], dtype=np.float64)
        valid_mask = sd > 1e-15
        out[valid_mask] = mu[valid_mask] / sd[valid_mask]
        return out

    all_idx = set(range(s))
    half = s // 2
    logits: list[float] = []
    underperform_count = 0

    for is_indices in itertools.combinations(range(s), half):
        oos_indices = tuple(sorted(all_idx.difference(is_indices)))
        is_mat = blocks[list(is_indices)].reshape(-1, m_strats)
        oos_mat = blocks[list(oos_indices)].reshape(-1, m_strats)

        is_perf = _column_sharpe(is_mat)
        oos_perf = _column_sharpe(oos_mat)

        # Deterministic argmax (lowest index on ties).
        best_idx = int(np.argmax(is_perf))
        ranks = sp_stats.rankdata(oos_perf, method="average")
        omega_bar = float(ranks[best_idx]) / (m_strats + 1.0)
        omega_bar = min(1.0 - 1e-12, max(1e-12, omega_bar))
        logit = math.log(omega_bar / (1.0 - omega_bar))
        logits.append(logit)
        if logit <= 0.0:
            underperform_count += 1

    n_comb = len(logits)
    pbo = underperform_count / n_comb if n_comb > 0 else None
    median_logit = float(np.median(logits)) if n_comb > 0 else None
    return {
        "pbo": _clean_float(pbo),
        "n_combinations": n_comb,
        "n_slices": s,
        "n_strategies": int(m_strats),
        "median_logit": _clean_float(median_logit),
        "oos_underperform_count": underperform_count,
    }


def ledoit_wolf_cov(
    returns_matrix: np.ndarray,
    use_shrinkage: bool = True,
) -> tuple[np.ndarray, np.ndarray, float]:
    """
    Deterministic Ledoit-Wolf shrinkage covariance estimator toward scaled identity mu * I.

    Returns (means, cov, shrinkage_intensity).
    """
    x = np.asarray(returns_matrix, dtype=np.float64)
    if x.ndim != 2 or x.shape[0] == 0 or x.shape[1] == 0:
        raise ValueError("returns_matrix must be a non-empty 2D array (T, N).")
    t_len, n_assets = x.shape
    means = np.mean(x, axis=0)
    xc = x - means
    ridge = 1e-10

    denom = max(1, t_len - 1)
    sample = (xc.T @ xc) / denom
    sample = 0.5 * (sample + sample.T)

    if not use_shrinkage or t_len < 3 or n_assets < 2:
        cov = sample + ridge * np.eye(n_assets, dtype=np.float64)
        return means, cov, 0.0

    # MLE covariance S = (1/T) Xc' Xc for Ledoit-Wolf shrinkage intensity
    s_mle = (xc.T @ xc) / t_len
    mu = float(np.trace(s_mle)) / n_assets
    target = mu * np.eye(n_assets, dtype=np.float64)

    diff_target = s_mle - target
    d2 = float(np.sum(diff_target * diff_target))

    # Vectorized computation of sum_t || x_t x_t^T - S ||_F^2 = sum_t (||x_t||^2)^2 - T * ||S||_F^2
    row_norms_sq = np.sum(xc * xc, axis=1)
    b2_sum = float(np.sum(row_norms_sq * row_norms_sq)) - t_len * float(np.sum(s_mle * s_mle))
    b2_sum = max(0.0, b2_sum)
    b2 = min(d2, b2_sum / (t_len * t_len))
    delta = float(min(1.0, max(0.0, b2 / d2))) if d2 > 1e-18 else 1.0

    cov = (1.0 - delta) * sample + delta * target + ridge * np.eye(n_assets, dtype=np.float64)
    cov = 0.5 * (cov + cov.T)
    return means, cov, float(delta)


def ewma_volatility(
    returns: np.ndarray | Sequence[float],
    lam: float = 0.94,
    ann_factor: float = 252.0,
) -> np.ndarray:
    """Purely causal RiskMetrics EWMA annualized volatility series."""
    r = np.asarray(returns, dtype=np.float64).ravel()
    n = r.size
    out = np.zeros(n, dtype=np.float64)
    if n == 0:
        return out

    decay = float(lam)
    scale = math.sqrt(float(ann_factor))
    var_t = 0.0
    initialized = False
    for t in range(n):
        val = r[t] if math.isfinite(r[t]) else 0.0
        sq = val * val
        if not initialized:
            var_t = sq
            initialized = True
        else:
            var_t = decay * var_t + (1.0 - decay) * sq
        out[t] = math.sqrt(max(0.0, var_t)) * scale
    return out


def block_bootstrap_metrics(
    returns: np.ndarray | Sequence[float],
    n_samples: int = 1000,
    block_size: int = 20,
    seed: int = 20261215,
    ann_factor: float = 252.0,
) -> dict[str, Any]:
    """
    Deterministic Circular Block Bootstrap for OOS CAGR and MaxDrawdown confidence bands.

    Strictly uses numpy.random.Generator(PCG64(seed)).
    """
    r = np.asarray(returns, dtype=np.float64).ravel()
    r = r[np.isfinite(r)]
    t_len = int(r.size)
    samples = int(n_samples)
    eff_block = max(1, min(int(block_size), max(1, t_len)))

    empty_band = {"p05": None, "p50": None, "p95": None}
    if t_len < 2 or samples <= 0:
        return {
            "seed": int(seed),
            "n_samples": samples,
            "block_size": eff_block,
            "cagr": dict(empty_band),
            "max_drawdown": dict(empty_band),
            "maxDrawdown": dict(empty_band),
        }

    rng = np.random.Generator(np.random.PCG64(int(seed)))
    n_blocks = int(math.ceil(t_len / eff_block))
    starts = rng.integers(0, t_len, size=(samples, n_blocks))
    offsets = np.arange(eff_block, dtype=np.int64)
    idx = (starts[:, :, None] + offsets[None, None, :]) % t_len
    idx = idx.reshape(samples, n_blocks * eff_block)[:, :t_len]

    boot_rets = r[idx]  # shape (samples, t_len)
    gross = np.maximum(0.0, 1.0 + boot_rets)
    equity = np.cumprod(gross, axis=1)
    end_eq = equity[:, -1]

    years = t_len / float(ann_factor)
    cagrs = np.where(end_eq > 0.0, np.power(end_eq, 1.0 / years) - 1.0, -1.0)

    # Prepend initial equity 1.0 for accurate running peak drawdown
    eq_with_start = np.concatenate([np.ones((samples, 1), dtype=np.float64), equity], axis=1)
    peaks = np.maximum.accumulate(eq_with_start, axis=1)
    dds = np.where(peaks > 0.0, np.maximum(0.0, 1.0 - eq_with_start / peaks), 1.0)
    max_dds = np.max(dds[:, 1:], axis=1)

    cagr_q = np.quantile(cagrs, [0.05, 0.50, 0.95])
    dd_q = np.quantile(max_dds, [0.05, 0.50, 0.95])

    cagr_band = {
        "p05": _clean_float(cagr_q[0], 6),
        "p50": _clean_float(cagr_q[1], 6),
        "p95": _clean_float(cagr_q[2], 6),
    }
    dd_band = {
        "p05": _clean_float(dd_q[0], 6),
        "p50": _clean_float(dd_q[1], 6),
        "p95": _clean_float(dd_q[2], 6),
    }
    return {
        "seed": int(seed),
        "n_samples": samples,
        "block_size": eff_block,
        "cagr": cagr_band,
        "max_drawdown": dd_band,
        "maxDrawdown": dict(dd_band),
    }


def _compute_tail_losses(returns: np.ndarray) -> tuple[float | None, float | None, float | None, float | None]:
    finite = np.sort(returns[np.isfinite(returns)])
    if finite.size < 5:
        return None, None, None, None

    def _calc(alpha: float) -> tuple[float, float]:
        q = float(np.quantile(finite, 1.0 - alpha))
        tail = finite[finite <= q]
        es = float(np.mean(tail)) if tail.size > 0 else q
        var_loss = max(0.0, -q)
        cvar_loss = max(var_loss, -es)
        return var_loss, cvar_loss

    var95, cvar95 = _calc(0.95)
    var99_raw, cvar99_raw = _calc(0.99)
    var99 = max(var95, var99_raw)
    cvar99 = max(var99, cvar95, cvar99_raw)
    return var95, cvar95, var99, cvar99


def compute_performance_metrics(
    returns: np.ndarray | Sequence[float],
    ann_factor: float = 252.0,
    risk_free_rate: float | np.ndarray | Sequence[float] = 0.02,
    benchmark_returns: np.ndarray | Sequence[float] | None = None,
) -> dict[str, Any]:
    """
    Compute complete deterministic performance metrics.

    Supports both scalar annualized risk_free_rate (e.g. 0.02) and per-period time-varying
    risk_free_rate array rf_t of shape (T,). Guarantees cvar95 >= var95 >= 0 and cvar99 >= var99 >= 0.
    """
    raw = np.asarray(returns, dtype=np.float64).ravel()
    n = int(raw.size)
    ann = float(ann_factor)

    if n == 0:
        return {
            "periods": 0,
            "totalReturn": 0.0,
            "cagr": None,
            "annVol": None,
            "sharpe": None,
            "sortino": None,
            "calmar": None,
            "maxDrawdown": 0.0,
            "maxDrawdownDuration": 0,
            "winRate": None,
            "profitFactor": None,
            "var95": None,
            "cvar95": None,
            "var99": None,
            "cvar99": None,
            "equityCurve": [],
            "drawdownCurve": [],
            "benchmark": None,
        }

    r = np.where(np.isfinite(raw), raw, 0.0)

    # Resolve scalar annual RF vs per-period rf_t array
    if np.ndim(risk_free_rate) == 0:
        rf_annual_scalar = float(risk_free_rate)
        rf_periodic = np.full(n, rf_annual_scalar / ann, dtype=np.float64)
    else:
        rf_arr = np.asarray(risk_free_rate, dtype=np.float64).ravel()
        if rf_arr.size != n:
            raise ValueError(f"risk_free_rate array length ({rf_arr.size}) must match returns length ({n}).")
        rf_periodic = np.where(np.isfinite(rf_arr), rf_arr, 0.0)
        rf_annual_scalar = float(np.mean(rf_periodic) * ann)

    # Equity and drawdown curves
    equity_curve = np.empty(n, dtype=np.float64)
    drawdown_curve = np.empty(n, dtype=np.float64)
    eq = 1.0
    peak = 1.0
    max_dd = 0.0
    dd_dur = 0
    max_dd_dur = 0
    wins = 0
    active_bars = 0
    gross_gain = 0.0
    gross_loss = 0.0

    for i in range(n):
        ri = float(r[i])
        eq = max(0.0, eq * (1.0 + ri))
        equity_curve[i] = eq
        if eq >= peak:
            peak = eq
            dd_dur = 0
        else:
            dd_dur += 1
            if dd_dur > max_dd_dur:
                max_dd_dur = dd_dur
        dd = max(0.0, 1.0 - eq / peak) if peak > 0.0 else 1.0
        drawdown_curve[i] = dd
        if dd > max_dd:
            max_dd = dd
        if abs(ri) > 1e-12:
            active_bars += 1
            if ri > 0.0:
                wins += 1
                gross_gain += ri
            else:
                gross_loss += -ri

    total_return = eq - 1.0
    years = n / ann
    cagr = (eq ** (1.0 / years) - 1.0) if (years > 0.0 and eq > 0.0) else (-1.0 if eq == 0.0 else None)

    excess = r - rf_periodic
    avg_excess = float(np.mean(excess))
    vol_period = float(np.std(r, ddof=1)) if n > 1 else None
    excess_vol = float(np.std(excess, ddof=1)) if n > 1 else None
    ann_vol = vol_period * math.sqrt(ann) if vol_period is not None else None
    sharpe = (avg_excess / excess_vol) * math.sqrt(ann) if (excess_vol is not None and excess_vol > 1e-12) else None

    neg_excess = np.minimum(0.0, excess)
    downside_dev = math.sqrt(float(np.mean(neg_excess * neg_excess)))
    sortino = (avg_excess / downside_dev) * math.sqrt(ann) if downside_dev > 1e-12 else None
    calmar = (cagr / max_dd) if (cagr is not None and max_dd > 1e-12) else None
    win_rate = (wins / active_bars) if active_bars > 0 else None
    profit_factor = (gross_gain / gross_loss) if gross_loss > 1e-12 else (None if gross_gain > 0.0 else 0.0)

    var95, cvar95, var99, cvar99 = _compute_tail_losses(r)

    benchmark_out: dict[str, float | None] | None = None
    if benchmark_returns is not None:
        b_raw = np.asarray(benchmark_returns, dtype=np.float64).ravel()
        if b_raw.size == n:
            b = np.where(np.isfinite(b_raw), b_raw, 0.0)
            b_eq = float(np.prod(np.maximum(0.0, 1.0 + b)))
            active = r - b
            te_period = float(np.std(active, ddof=1)) if n > 1 else None
            tracking_error = te_period * math.sqrt(ann) if te_period is not None else None
            info_ratio = (
                (float(np.mean(active)) / te_period) * math.sqrt(ann)
                if (te_period is not None and te_period > 1e-12)
                else None
            )
            b_var = float(np.var(b, ddof=1)) if n > 1 else 0.0
            cov_sb = float(np.cov(r, b, ddof=1)[0, 1]) if n > 1 else 0.0
            beta = (cov_sb / b_var) if b_var > 1e-15 else None
            b_cagr = (b_eq ** (1.0 / years) - 1.0) if (years > 0.0 and b_eq > 0.0) else None
            alpha_ann = (
                (cagr - rf_annual_scalar) - beta * (b_cagr - rf_annual_scalar)
                if (cagr is not None and b_cagr is not None and beta is not None)
                else None
            )
            benchmark_out = {
                "benchmarkTotalReturn": _clean_float(b_eq - 1.0, 6),
                "benchmarkCagr": _clean_float(b_cagr, 6),
                "excessTotalReturn": _clean_float(total_return - (b_eq - 1.0), 6),
                "trackingError": _clean_float(tracking_error, 6),
                "informationRatio": _clean_float(info_ratio, 6),
                "beta": _clean_float(beta, 6),
                "alphaAnn": _clean_float(alpha_ann, 6),
            }

    return {
        "periods": n,
        "totalReturn": _clean_float(total_return, 6),
        "cagr": _clean_float(cagr, 6),
        "annVol": _clean_float(ann_vol, 6),
        "sharpe": _clean_float(sharpe, 6),
        "sortino": _clean_float(sortino, 6),
        "calmar": _clean_float(calmar, 6),
        "maxDrawdown": _clean_float(max_dd, 6),
        "maxDrawdownDuration": int(max_dd_dur),
        "winRate": _clean_float(win_rate, 6),
        "profitFactor": _clean_float(profit_factor, 6),
        "var95": _clean_float(var95, 6),
        "cvar95": _clean_float(cvar95, 6),
        "var99": _clean_float(var99, 6),
        "cvar99": _clean_float(cvar99, 6),
        "equityCurve": [float(v) for v in equity_curve],
        "drawdownCurve": [float(v) for v in drawdown_curve],
        "benchmark": benchmark_out,
    }
