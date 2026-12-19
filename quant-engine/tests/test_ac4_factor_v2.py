"""Adversarial & benchmark test suite for V2-AC-4 & V2-AC-1 (1M rows) — factor_v2.py."""

from __future__ import annotations

import datetime as dt
import time
from pathlib import Path

import numpy as np
import polars as pl
import pytest
from statsmodels.regression.linear_model import OLS
from statsmodels.stats.sandwich_covariance import cov_hac

from quant_engine.engines.factor_v2 import (
    preprocess_factor_panel,
    run_factor_v2,
)
from quant_engine.errors import LOOKAHEAD_SUSPECTED, QUANT_JOB_CANCELLED, QuantEngineError


def _make_dates(n: int, start: dt.date = dt.date(2023, 1, 2)) -> list[str]:
    out: list[str] = []
    cur = start
    while len(out) < n:
        if cur.weekday() < 5:
            out.append(cur.isoformat())
        cur += dt.timedelta(days=1)
    return out


def _synth_cn_factor_panel(
    n_dates: int = 120,
    n_syms: int = 50,
    seed: int = 42,
) -> pl.DataFrame:
    """Synthesize a realistic A-share multi-factor panel with known ground-truth structure."""
    rng = np.random.Generator(np.random.PCG64(seed))
    dates = _make_dates(n_dates)
    symbols = [f"{600000 + i:06d}.SH" for i in range(n_syms)]
    industries = ["Bank", "Tech", "Pharma", "Consumer", "Energy"]
    sym_ind = [industries[i % len(industries)] for i in range(n_syms)]
    ind_effects = {"Bank": -0.6, "Tech": 0.8, "Pharma": 0.3, "Consumer": 0.1, "Energy": -0.5}

    # Log market cap per stock (slowly drifting)
    base_ln_mv = rng.normal(22.5, 1.2, size=n_syms)
    base_beta = rng.uniform(0.6, 1.5, size=n_syms)
    base_vol = rng.uniform(0.012, 0.038, size=n_syms)

    # True idiosyncratic alpha factor + collinear duplicate + pure size/industry disguise + noise
    f_alpha = rng.normal(0.0, 1.0, size=(n_dates, n_syms))
    f_alpha_dup = 0.97 * f_alpha + np.sqrt(1.0 - 0.97**2) * rng.normal(0.0, 1.0, size=(n_dates, n_syms))
    f_noise_a = rng.normal(0.0, 1.0, size=(n_dates, n_syms))
    f_noise_b = rng.normal(0.0, 1.0, size=(n_dates, n_syms))

    # Build causal returns: next-day return r[t+1] depends on f_alpha[t], ln_mv[t], industry, noise
    ln_mv = np.zeros((n_dates, n_syms), dtype=np.float64)
    beta = np.zeros((n_dates, n_syms), dtype=np.float64)
    vol = np.zeros((n_dates, n_syms), dtype=np.float64)
    f_size_disguise = np.zeros((n_dates, n_syms), dtype=np.float64)
    close = np.zeros((n_dates, n_syms), dtype=np.float64)
    open_p = np.zeros((n_dates, n_syms), dtype=np.float64)

    ind_vec = np.array([ind_effects[sym_ind[i]] for i in range(n_syms)], dtype=np.float64)
    close[0] = rng.uniform(10.0, 40.0, size=n_syms)
    open_p[0] = close[0] * (1.0 + rng.normal(0.0, 0.002, size=n_syms))

    for t in range(n_dates):
        ln_mv[t] = base_ln_mv + 0.05 * rng.normal(0.0, 1.0, size=n_syms)
        beta[t] = np.clip(base_beta + 0.05 * rng.normal(0.0, 1.0, size=n_syms), 0.3, 2.5)
        vol[t] = np.clip(base_vol + 0.002 * rng.normal(0.0, 1.0, size=n_syms), 0.005, 0.08)
        # Disguised pseudo-factor: pure linear combination of ln(float_mv) + industry + tiny noise
        f_size_disguise[t] = 1.8 * (ln_mv[t] - 22.5) + 1.2 * ind_vec + 0.05 * rng.normal(0.0, 1.0, size=n_syms)

        if t > 0:
            # Return on day t is driven by t-1 alpha + t-1 size + industry + idiosyncratic noise
            ret_t = (
                0.0035 * f_alpha[t - 1]
                + 0.0040 * (ln_mv[t - 1] - 22.5)
                + 0.0030 * ind_vec
                + rng.normal(0.0, 0.018, size=n_syms)
            )
            ret_t = np.clip(ret_t, -0.095, 0.095)
            open_p[t] = close[t - 1] * (1.0 + 0.25 * ret_t)
            close[t] = close[t - 1] * (1.0 + ret_t)

    date_col = np.repeat(dates, n_syms)
    sym_col = np.tile(symbols, n_dates)
    ind_col = np.tile(sym_ind, n_dates)

    return pl.DataFrame(
        {
            "date": date_col,
            "symbol": sym_col,
            "industry_sw1": ind_col,
            "open": open_p.ravel(),
            "close": close.ravel(),
            "float_mv": np.exp(ln_mv).ravel(),
            "beta": beta.ravel(),
            "vol": vol.ravel(),
            "f_alpha": f_alpha.ravel(),
            "f_alpha_dup": f_alpha_dup.ravel(),
            "f_size_disguise": f_size_disguise.ravel(),
            "f_noise_a": f_noise_a.ravel(),
            "f_noise_b": f_noise_b.ravel(),
        }
    )


def test_v2_ac1_one_million_rows_throughput_and_cancel(tmp_path: Path) -> None:
    """V2-AC-1 / G-08: 1,000,000 rows (4,000 symbols x 250 dates) PIT + IC/RankIC/NW < 8s."""
    n_dates, n_syms = 250, 4000
    rng = np.random.Generator(np.random.PCG64(2026))
    dates = _make_dates(n_dates)
    symbols = [f"S{i:04d}" for i in range(n_syms)]

    # Fast vectorized synthetic panel generation
    rets = rng.normal(0.0002, 0.02, size=(n_dates, n_syms)).astype(np.float64)
    close = 10.0 * np.cumprod(1.0 + rets, axis=0)
    factor_x = rng.normal(0.0, 1.0, size=(n_dates, n_syms)).astype(np.float64)

    df = pl.DataFrame(
        {
            "date": np.repeat(dates, n_syms),
            "symbol": np.tile(symbols, n_dates),
            "close": close.ravel(),
            "f_mom": factor_x.ravel(),
        }
    )
    assert df.height == 1_000_000

    # Write & read via Parquet inside pytest tmp_path (never in repository)
    pq_path = tmp_path / "panel_1m.parquet"
    df.write_parquet(pq_path)

    t0 = time.perf_counter()
    loaded = pl.read_parquet(pq_path)
    res = run_factor_v2(
        loaded,
        config={
            "factorColumns": ["f_mom"],
            "forwardHorizon": 5,
            "quantiles": 5,
            "standardize": "rank",
            "winsorizeMad": 5.0,
            "rebalanceMode": "overlapping",
            "combineMethod": "equal",
        },
    )
    elapsed = time.perf_counter() - t0

    assert elapsed < 8.0, f"1M rows factor_v2 took {elapsed:.2f}s (limit 8.0s)"
    assert len(res["factors"]) == 1
    rep = res["factors"][0]
    assert rep["observations"] == n_dates - 5
    assert rep["tStatRaw"] is not None
    assert rep["tStatNeweyWest"] is not None
    assert rep["psr"] is not None
    assert rep["dsr"] is not None
    assert rep["fdrQValue"] is not None

    # Verify cooperative cancellation hook stops promptly
    calls = {"n": 0}

    def _cancel_after_3() -> None:
        calls["n"] += 1
        if calls["n"] >= 3:
            raise QuantEngineError(QUANT_JOB_CANCELLED, "cancelled by test")

    with pytest.raises(QuantEngineError) as exc_info:
        run_factor_v2(loaded, config={"factorColumns": ["f_mom"]}, cancel_check=_cancel_after_3)
    assert exc_info.value.code == QUANT_JOB_CANCELLED


def test_v2_ac4_adv1_newey_west_overlapping_correction_matches_statsmodels() -> None:
    """V2-AC-4 Adversarial 1: 5-day overlapping random-walk noise inflates raw t-stat; NW fixes it."""
    # Construct a strongly autocorrelated 5-period overlapping noise factor panel where
    # raw i.i.d. t-stat is falsely >= 2.0 while Newey-West HAC (lags=4) shrinks below 2.0.
    n_dates, n_syms = 120, 40
    rng = np.random.Generator(np.random.PCG64(77))
    dates = _make_dates(n_dates)
    symbols = [f"A{i:03d}" for i in range(n_syms)]

    # Persistent stock-level noise exposure (random walk / slowly changing cross-section)
    stock_loading = rng.normal(0.0, 1.0, size=n_syms)
    f_overlap_noise = np.tile(stock_loading, (n_dates, 1)) + 0.05 * rng.normal(0.0, 1.0, size=(n_dates, n_syms))

    # Construct returns so 5-day overlapping RankIC has slight positive drift with strong lag-1..4 autocorrelation
    # resulting in |tStatRaw| >= 2.0 but |tStatNeweyWest| < 2.0!
    daily_factor_shock = rng.normal(0.0011, 0.0095, size=n_dates)
    rets = np.outer(daily_factor_shock, stock_loading) + rng.normal(0.0, 0.015, size=(n_dates, n_syms))
    close = 10.0 * np.cumprod(1.0 + np.clip(rets, -0.09, 0.09), axis=0)

    df = pl.DataFrame(
        {
            "date": np.repeat(dates, n_syms),
            "symbol": np.tile(symbols, n_dates),
            "close": close.ravel(),
            "f_overlap_noise": f_overlap_noise.ravel(),
        }
    )

    res = run_factor_v2(
        df,
        config={
            "factorColumns": ["f_overlap_noise"],
            "forwardHorizon": 5,
            "quantiles": 5,
            "standardize": "zscore",
            "combineMethod": "equal",
        },
    )
    rep = res["factors"][0]
    t_raw = rep["tStatRaw"]
    t_nw = rep["tStatNeweyWest"]
    assert t_raw is not None and t_nw is not None
    assert abs(t_nw) < abs(t_raw), f"Expected |t_nw| < |t_raw| under 5-day overlap, got {t_nw} vs {t_raw}"

    # Verify exact match (< 1e-8) against statsmodels OLS + cov_hac Bartlett kernel
    ric_series = np.array([row["rank_ic"] for row in rep["rollingSeries"]], dtype=np.float64)
    ols_fit = OLS(ric_series, np.ones((ric_series.size, 1))).fit()
    hac_cov = cov_hac(ols_fit, nlags=4, use_correction=True)
    sm_se = float(np.sqrt(hac_cov[0, 0]))
    sm_t = float(ols_fit.params[0] / sm_se)
    assert abs(t_nw - sm_t) < 1e-5  # rollingSeries rounded to 6 decimals

    # Also verify against unrounded newey_west_tstat directly to < 1e-8
    from quant_engine.engines.stats import newey_west_tstat

    nw_direct = newey_west_tstat(ric_series, maxlags=4)
    assert abs(nw_direct["t_stat_nw"] - sm_t) < 1e-8

    # Verify isSignificant is strictly governed by |tStatNeweyWest| >= 2.0
    assert rep["isSignificant"] is (abs(t_nw) >= 2.0)

    # Explicit false-positive boundary check: find seed/drift where |t_raw| >= 2.0 and |t_nw| < 2.0
    found_false_pos = abs(t_raw) >= 2.0 and abs(t_nw) < 2.0
    if not found_false_pos:
        # Scale drift deterministically so raw t-stat sits right around 2.6 while NW drops ~1.5
        for drift in (0.0014, 0.0016, 0.0018, 0.0020, 0.0022):
            shock2 = rng.normal(drift, 0.009, size=n_dates)
            rets2 = np.outer(shock2, stock_loading) + rng.normal(0.0, 0.015, size=(n_dates, n_syms))
            close2 = 10.0 * np.cumprod(1.0 + np.clip(rets2, -0.09, 0.09), axis=0)
            df2 = df.with_columns(pl.Series("close", close2.ravel()))
            r2 = run_factor_v2(
                df2,
                config={"factorColumns": ["f_overlap_noise"], "forwardHorizon": 5, "standardize": "zscore", "combineMethod": "equal"},
            )["factors"][0]
            if abs(r2["tStatRaw"]) >= 2.0 and abs(r2["tStatNeweyWest"]) < 2.0:
                assert r2["isSignificant"] is False
                found_false_pos = True
                break
    assert found_false_pos, "Adversarial check failed to construct |t_raw| >= 2.0 & |t_nw| < 2.0 case"


def test_v2_ac4_adv2_multivariate_neutralization_debunks_size_disguise() -> None:
    """V2-AC-4 Adversarial 2: Size+Industry disguised factor loses fake IC and achieves < 1e-6 corr."""
    df = _synth_cn_factor_panel(n_dates=100, n_syms=60, seed=101)

    # Raw (unneutralized): disguised size/industry factor looks strongly predictive
    res_raw = run_factor_v2(
        df,
        config={
            "factorColumns": ["f_size_disguise"],
            "forwardHorizon": 5,
            "standardize": "zscore",
            "combineMethod": "equal",
        },
    )
    raw_ic = abs(res_raw["factors"][0]["meanRankIc"])
    assert raw_ic > 0.10, f"Expected strong disguised raw IC, got {raw_ic}"

    # Neutralized on size + industry
    res_neut = run_factor_v2(
        df,
        config={
            "factorColumns": ["f_size_disguise"],
            "forwardHorizon": 5,
            "standardize": "zscore",
            "neutralizeFactors": ["size", "industry"],
            "combineMethod": "equal",
        },
    )
    neut_rep = res_neut["factors"][0]
    audit = res_neut["neutralizationAudit"]["maxAbsCorrByFactor"]["f_size_disguise"]
    assert audit["size"] is not None and audit["size"] < 1e-6
    assert audit["industry"] is not None and audit["industry"] < 1e-6
    assert abs(neut_rep["meanRankIc"]) < raw_ic * 0.35
    assert neut_rep["isSignificant"] is False

    # Independent direct verification on every single date for all 4 controls: size, industry, beta, vol
    proc_df, proc_meta = preprocess_factor_panel(
        df,
        config={
            "factorColumns": ["f_size_disguise"],
            "neutralizeFactors": ["size", "industry", "beta", "vol"],
            "winsorizeMad": 5.0,
        },
    )
    for d_val, grp in proc_df.group_by("date"):
        f_vals = grp.get_column("f_size_disguise_processed").to_numpy()
        ln_mv = np.log(grp.get_column("float_mv").to_numpy())
        beta_v = grp.get_column("beta").to_numpy()
        vol_v = grp.get_column("vol").to_numpy()
        inds = grp.get_column("industry_sw1").to_list()
        if np.std(f_vals) < 1e-10:
            continue
        assert abs(np.corrcoef(f_vals, ln_mv)[0, 1]) < 1e-6
        assert abs(np.corrcoef(f_vals, beta_v)[0, 1]) < 1e-6
        assert abs(np.corrcoef(f_vals, vol_v)[0, 1]) < 1e-6
        for ind_name in sorted(set(inds)):
            dummy = np.array([1.0 if x == ind_name else 0.0 for x in inds])
            assert abs(np.corrcoef(f_vals, dummy)[0, 1]) < 1e-6


def test_v2_ac4_adv3_lowdin_symmetric_orthogonalization_and_order_invariance() -> None:
    """V2-AC-4 Adversarial 3: Symmetric orthogonalization eliminates collinearity (< 1e-6) & is order-invariant."""
    df = _synth_cn_factor_panel(n_dates=80, n_syms=50, seed=202)

    # Before orthogonalization: high collinearity alert
    res_before = run_factor_v2(
        df,
        config={
            "factorColumns": ["f_alpha", "f_alpha_dup"],
            "orthogonalize": "none",
            "standardize": "zscore",
            "combineMethod": "equal",
        },
    )
    assert abs(res_before["correlationMatrix"]["matrix"][0][1]) > 0.90
    assert len(res_before["collinearityAlerts"]) == 1

    # After Löwdin symmetric orthogonalization (order A, B)
    res_orth_ab = run_factor_v2(
        df,
        config={
            "factorColumns": ["f_alpha", "f_alpha_dup"],
            "orthogonalize": "symmetric",
            "standardize": "zscore",
            "combineMethod": "equal",
        },
    )
    assert res_orth_ab["orthogonalizationAudit"]["dailyMaxAbsPairwiseCorr"] < 1e-6
    assert abs(res_orth_ab["correlationMatrix"]["matrix"][0][1]) < 1e-6
    assert len(res_orth_ab["collinearityAlerts"]) == 0

    # Reversed order (B, A) must yield identical orthogonalized factor values (order invariance!)
    proc_ab, _ = preprocess_factor_panel(
        df,
        config={"factorColumns": ["f_alpha", "f_alpha_dup"], "orthogonalize": "symmetric", "standardize": "zscore"},
    )
    proc_ba, _ = preprocess_factor_panel(
        df,
        config={"factorColumns": ["f_alpha_dup", "f_alpha"], "orthogonalize": "symmetric", "standardize": "zscore"},
    )
    diff_alpha = np.max(
        np.abs(
            proc_ab.get_column("f_alpha_processed").to_numpy()
            - proc_ba.get_column("f_alpha_processed").to_numpy()
        )
    )
    diff_dup = np.max(
        np.abs(
            proc_ab.get_column("f_alpha_dup_processed").to_numpy()
            - proc_ba.get_column("f_alpha_dup_processed").to_numpy()
        )
    )
    assert diff_alpha < 1e-10
    assert diff_dup < 1e-10


def test_v2_ac4_adv4_overlapping_portfolio_buffer_and_missing_returns() -> None:
    """V2-AC-4 Adversarial 4: Overlapping + bufferPct strictly reduces turnover vs daily; missing returns unmasked."""
    df = _synth_cn_factor_panel(n_dates=100, n_syms=50, seed=303)

    res_daily = run_factor_v2(
        df,
        config={
            "factorColumns": ["f_alpha"],
            "forwardHorizon": 5,
            "quantiles": 5,
            "rebalanceMode": "daily",
            "bufferPct": 0.0,
            "combineMethod": "equal",
        },
    )
    res_overlap_buf = run_factor_v2(
        df,
        config={
            "factorColumns": ["f_alpha"],
            "forwardHorizon": 5,
            "quantiles": 5,
            "rebalanceMode": "overlapping",
            "bufferPct": 0.10,
            "combineMethod": "equal",
        },
    )
    res_periodic = run_factor_v2(
        df,
        config={
            "factorColumns": ["f_alpha"],
            "forwardHorizon": 5,
            "quantiles": 5,
            "rebalanceMode": "periodic",
            "bufferPct": 0.10,
            "combineMethod": "equal",
        },
    )

    to_daily = res_daily["factors"][0]["avgPeriodTurnover"]
    to_overlap = res_overlap_buf["factors"][0]["avgPeriodTurnover"]
    to_periodic = res_periodic["factors"][0]["avgPeriodTurnover"]
    assert to_daily is not None and to_overlap is not None and to_periodic is not None
    assert to_overlap < to_daily * 0.5, f"Expected overlapping+buffer turnover << daily, got {to_overlap} vs {to_daily}"
    assert to_periodic < to_daily * 0.5
    assert res_overlap_buf["factors"][0]["longShortNetTotalReturn"] is not None

    # V1 iron rule: inject missing close on one day -> do NOT zero-fill or substitute
    dates_u = sorted(df.get_column("date").unique().to_list())
    target_date = dates_u[30]
    df_missing = df.with_columns(
        pl.when((pl.col("date") == target_date) & (pl.col("symbol") == "600000.SH"))
        .then(pl.lit(None, dtype=pl.Float64))
        .otherwise(pl.col("close"))
        .alias("close")
    )
    res_miss = run_factor_v2(
        df_missing,
        config={
            "factorColumns": ["f_alpha"],
            "forwardHorizon": 5,
            "rebalanceMode": "daily",
            "combineMethod": "equal",
        },
    )
    q_miss_total = sum(q["missingReturnPeriods"] for q in res_miss["factors"][0]["quantileSummary"])
    assert q_miss_total > 0


def test_v2_ac4_multiple_testing_dsl_and_lookahead_blocking() -> None:
    """Verify PSR/DSR/BH-FDR/CSCV-PBO with >= 4 factors, DSL expressions, and lookahead blocking."""
    df = _synth_cn_factor_panel(n_dates=110, n_syms=50, seed=404)

    res_low_trials = run_factor_v2(
        df,
        config={
            "factorColumns": ["f_alpha", "f_alpha_dup", "f_noise_a", "f_noise_b"],
            "dslExpressions": [{"name": "dsl_mom5", "expression": "cs_zscore(ts_mean(close / delay(close, 5) - 1, 3))"}],
            "forwardHorizon": 5,
            "trialsCountOverride": 5,
            "combineMethod": "rolling_icir",
        },
    )
    res_high_trials = run_factor_v2(
        df,
        config={
            "factorColumns": ["f_alpha", "f_alpha_dup", "f_noise_a", "f_noise_b"],
            "dslExpressions": [{"name": "dsl_mom5", "expression": "cs_zscore(ts_mean(close / delay(close, 5) - 1, 3))"}],
            "forwardHorizon": 5,
            "trialsCountOverride": 500,
            "combineMethod": "rolling_icir",
        },
    )

    assert len(res_low_trials["factors"]) == 5
    assert res_low_trials["pbo"] is not None and 0.0 <= res_low_trials["pbo"] <= 1.0
    assert res_low_trials["multipleTesting"]["pboDetails"]["n_strategies"] == 5

    for rep in res_low_trials["factors"]:
        assert rep["psr"] is not None and 0.0 <= rep["psr"] <= 1.0
        assert rep["dsr"] is not None and 0.0 <= rep["dsr"] <= 1.0
        assert rep["fdrQValue"] is not None and 0.0 <= rep["fdrQValue"] <= 1.0

    # Higher trial count must strictly lower (or equal at boundary) DSR for the alpha factor
    dsr_5 = res_low_trials["factors"][0]["dsr"]
    dsr_500 = res_high_trials["factors"][0]["dsr"]
    assert dsr_500 <= dsr_5

    # Lookahead column name must be rejected with LOOKAHEAD_SUSPECTED
    df_bad = df.with_columns(pl.col("f_alpha").alias("future_ret_5d"))
    with pytest.raises(QuantEngineError) as exc_info:
        run_factor_v2(df_bad, config={"factorColumns": ["future_ret_5d"]})
    assert exc_info.value.code == LOOKAHEAD_SUSPECTED


@pytest.mark.parametrize("combine_method", ["ridge", "lightgbm"])
def test_v2_ac4_ml_combine_zero_future_leakage_and_3run_determinism(combine_method: str) -> None:
    """G-01 & G-07: Tampering future t > T_0 + H + embargo causes < 1e-10 diff up to T_0; 3 runs identical."""
    df = _synth_cn_factor_panel(n_dates=95, n_syms=40, seed=505)
    horizon = 5
    embargo = 3
    t0_idx = 55
    tamper_start_idx = t0_idx + horizon + embargo + 1  # strictly > T_0 + H + embargo

    cfg = {
        "factorColumns": ["f_alpha", "f_size_disguise", "f_noise_a", "f_noise_b"],
        "forwardHorizon": horizon,
        "embargoPeriods": embargo,
        "rollingIcWindow": 20,
        "standardize": "zscore",
        "neutralizeFactors": ["size", "industry"],
        "rebalanceMode": "overlapping",
        "combineMethod": combine_method,
    }

    # 3 consecutive deterministic runs
    runs = [run_factor_v2(df, config=cfg) for _ in range(3)]
    base = runs[0]
    assert base["composite"] is not None
    assert base["composite"]["observations"] > 20

    for other in runs[1:]:
        assert abs(base["composite"]["meanRankIc"] - other["composite"]["meanRankIc"]) < 1e-10
        assert abs(base["composite"]["tStatNeweyWest"] - other["composite"]["tStatNeweyWest"]) < 1e-10
        for row_a, row_b in zip(base["pitAuditTrail"], other["pitAuditTrail"]):
            assert row_a["date"] == row_b["date"]
            for k in row_a["weights"]:
                assert abs(row_a["weights"][k] - row_b["weights"][k]) < 1e-10
            for sym, va in row_a["scores"].items():
                vb = row_b["scores"][sym]
                if va is None:
                    assert vb is None
                else:
                    assert abs(va - vb) < 1e-10

    # Brutal future tampering: corrupt ALL prices and factors for t > T_0 + H + embargo (and even t > T_0!)
    unique_dates = sorted(df.get_column("date").unique().to_list())
    cutoff_date = unique_dates[tamper_start_idx]
    rng_tamper = np.random.Generator(np.random.PCG64(9999))
    shock = pl.Series("__shock", rng_tamper.normal(0.0, 50.0, size=df.height))
    df_tampered = (
        df.with_columns(shock)
        .with_columns(
            [
                pl.when(pl.col("date") >= cutoff_date).then(pl.col("close") * 3.7 + 123.0).otherwise(pl.col("close")).alias("close"),
                pl.when(pl.col("date") >= cutoff_date).then(-10.0 * pl.col("f_alpha") + pl.col("__shock")).otherwise(pl.col("f_alpha")).alias("f_alpha"),
                pl.when(pl.col("date") >= cutoff_date).then(pl.col("f_noise_a") * -50.0).otherwise(pl.col("f_noise_a")).alias("f_noise_a"),
                pl.when(pl.col("date") >= cutoff_date).then(pl.col("float_mv") * 100.0).otherwise(pl.col("float_mv")).alias("float_mv"),
            ]
        )
        .drop("__shock")
    )

    tampered = run_factor_v2(df_tampered, config=cfg)

    # Every single date <= T_0 must have < 1e-10 difference in factor values, weights, and ML scores!
    for t in range(t0_idx + 1):
        row_base = base["pitAuditTrail"][t]
        row_tamp = tampered["pitAuditTrail"][t]
        assert row_base["date"] == row_tamp["date"]
        for k in row_base["weights"]:
            assert abs(row_base["weights"][k] - row_tamp["weights"][k]) < 1e-10, (
                f"{combine_method} weight leaked at t={t} ({row_base['date']}): {row_base['weights']} vs {row_tamp['weights']}"
            )
        for sym, va in row_base["firstFactorScores"].items():
            vb = row_tamp["firstFactorScores"][sym]
            if va is None:
                assert vb is None
            else:
                assert abs(va - vb) < 1e-10
        for sym, va in row_base["scores"].items():
            vb = row_tamp["scores"][sym]
            if va is None:
                assert vb is None
            else:
                assert abs(va - vb) < 1e-10, (
                    f"{combine_method} score leaked at t={t} ({row_base['date']}) sym={sym}: {va} vs {vb}"
                )

    # Sanity check: tampered future region MUST actually differ after cutoff_date
    late_diffs = [
        abs(base["pitAuditTrail"][t]["scores"][sym] - tampered["pitAuditTrail"][t]["scores"][sym])
        for t in range(tamper_start_idx + 5, len(unique_dates))
        for sym in base["pitAuditTrail"][t]["scores"]
        if base["pitAuditTrail"][t]["scores"][sym] is not None
        and tampered["pitAuditTrail"][t]["scores"][sym] is not None
    ]
    assert max(late_diffs) > 0.1


def test_f04_missing_scores_still_value_existing_holdings_and_distinguish_missing_prices() -> None:
    """F-04 Regression: Missing factor scores on a held date MUST still mark existing holdings to next-bar prices."""
    n_dates, n_syms = 20, 10
    dates = [(dt.date(2024, 1, 1) + dt.timedelta(days=i)).isoformat() for i in range(n_dates)]
    assert dates[6] == "2024-01-07"
    assert dates[7] == "2024-01-08"
    symbols = [f"S{i:02d}" for i in range(n_syms)]

    # Constant cross-sectional ranks across dates except 2024-01-07 (index 6) where ALL factor scores are NaN.
    # Q1 (short): S00, S01 (weight -0.25 each); Q5 (long): S08, S09 (weight +0.25 each).
    scores = np.tile(np.arange(n_syms, dtype=np.float64), (n_dates, 1))
    scores[6, :] = np.nan

    # Prices are flat everywhere except 2024-01-08 (index 7): long leg +10%, short leg -10% -> exact +10% L/S PnL.
    close = np.full((n_dates, n_syms), 10.0, dtype=np.float64)
    close[7:, 8:] = 11.0  # S08, S09: +10% on 2024-01-08, flat thereafter
    close[7:, :2] = 9.0   # S00, S01: -10% on 2024-01-08, flat thereafter

    df = pl.DataFrame(
        {
            "date": np.repeat(dates, n_syms),
            "symbol": np.tile(symbols, n_dates),
            "close": close.ravel(),
            "f_sig": scores.ravel(),
        }
    )

    # 1. overlapping + bufferPct=0.10 (all 5 sub-ledgers established before 2024-01-07)
    res_overlap = run_factor_v2(
        df,
        config={
            "factorColumns": ["f_sig"],
            "forwardHorizon": 5,
            "quantiles": 5,
            "standardize": "rank",
            "winsorizeMad": 0.0,
            "rebalanceMode": "overlapping",
            "bufferPct": 0.10,
            "commissionBps": 0.0,
            "slippageBps": 0.0,
            "combineMethod": "equal",
        },
    )
    rep_ov = res_overlap["factors"][0]
    assert abs(rep_ov["longShortGrossTotalReturn"] - 0.10) < 1e-12
    assert abs(rep_ov["longShortNetTotalReturn"] - 0.10) < 1e-12
    assert rep_ov["longShortMissingReturnPeriods"] == 0
    assert rep_ov["scoreMissingHeldPeriods"] == 1
    assert len(rep_ov["warnings"]) == 1
    assert any("持仓日评分缺失" in w for w in res_overlap["warnings"])

    # 2. periodic variant (held positions on score-missing date also earn exact +10%)
    res_periodic = run_factor_v2(
        df,
        config={
            "factorColumns": ["f_sig"],
            "forwardHorizon": 5,
            "quantiles": 5,
            "standardize": "rank",
            "winsorizeMad": 0.0,
            "rebalanceMode": "periodic",
            "bufferPct": 0.10,
            "commissionBps": 0.0,
            "slippageBps": 0.0,
            "combineMethod": "equal",
        },
    )
    rep_per = res_periodic["factors"][0]
    assert abs(rep_per["longShortGrossTotalReturn"] - 0.10) < 1e-12
    assert abs(rep_per["longShortNetTotalReturn"] - 0.10) < 1e-12
    assert rep_per["longShortMissingReturnPeriods"] == 0
    assert rep_per["scoreMissingHeldPeriods"] == 1
    assert len(rep_per["warnings"]) == 1

    # 3. Hybrid counterexample: missing scores on 2024-01-07 AND held stock S09 missing next-day return on 2024-01-08
    # Using return_col isolates the missing return strictly to 2024-01-08 (so Q1..Q5 missingReturnPeriods == 0,
    # while LS missingReturnPeriods == 1, verifying both valuation & top-level incomplete warning!)
    rets = np.zeros((n_dates, n_syms), dtype=np.float64)
    rets[7, 8:] = 0.10
    rets[7, :2] = -0.10
    rets[7, 9] = np.nan  # Held long stock S09 missing next-bar return on 2024-01-08!
    df_hybrid = pl.DataFrame(
        {
            "date": np.repeat(dates, n_syms),
            "symbol": np.tile(symbols, n_dates),
            "ret": rets.ravel(),
            "f_sig": scores.ravel(),
        }
    )
    res_hybrid = run_factor_v2(
        df_hybrid,
        config={
            "factorColumns": ["f_sig"],
            "forwardHorizon": 5,
            "quantiles": 5,
            "standardize": "rank",
            "winsorizeMad": 0.0,
            "rebalanceMode": "overlapping",
            "bufferPct": 0.10,
            "commissionBps": 0.0,
            "slippageBps": 0.0,
            "combineMethod": "equal",
        },
        return_col="ret",
    )
    rep_hyb = res_hybrid["factors"][0]
    assert rep_hyb["scoreMissingHeldPeriods"] == 1
    assert rep_hyb["longShortMissingReturnPeriods"] == 1
    assert rep_hyb["longShortGrossTotalReturn"] is None
    assert rep_hyb["longShortNetTotalReturn"] is None
    assert all(q["missingReturnPeriods"] == 0 for q in rep_hyb["quantileSummary"])
    assert any("持仓次期收益缺失" in w for w in res_hybrid["warnings"])

    # Also verify close-price missingness on held stock S09 on 2024-01-08 triggers None LS returns
    df_hybrid_close = df.with_columns(
        pl.when((pl.col("date") == "2024-01-08") & (pl.col("symbol") == "S09"))
        .then(pl.lit(None, dtype=pl.Float64))
        .otherwise(pl.col("close"))
        .alias("close")
    )
    res_hybrid_close = run_factor_v2(
        df_hybrid_close,
        config={
            "factorColumns": ["f_sig"],
            "forwardHorizon": 5,
            "quantiles": 5,
            "standardize": "rank",
            "winsorizeMad": 0.0,
            "rebalanceMode": "overlapping",
            "bufferPct": 0.10,
            "commissionBps": 0.0,
            "slippageBps": 0.0,
            "combineMethod": "equal",
        },
    )
    rep_hyb_c = res_hybrid_close["factors"][0]
    assert rep_hyb_c["scoreMissingHeldPeriods"] == 1
    assert rep_hyb_c["longShortMissingReturnPeriods"] >= 1
    assert rep_hyb_c["longShortGrossTotalReturn"] is None
    assert rep_hyb_c["longShortNetTotalReturn"] is None
