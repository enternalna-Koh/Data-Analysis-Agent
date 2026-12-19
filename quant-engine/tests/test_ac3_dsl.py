"""V2-AC-3 & G-05 / G-07: Safe factor DSL static gatekeeper, sandbox escape rejection, and pandas parity (< 1e-10)."""

from __future__ import annotations

import numpy as np
import pandas as pd
import polars as pl
import pytest
from fastapi.testclient import TestClient

from quant_engine.app import create_app
from quant_engine.dsl import (
    evaluate_dsl_expressions,
    is_lookahead_column,
    parse_dsl_expression,
    validate_dsl_expressions,
)
from quant_engine.errors import (
    MISSING_REQUIRED_COLUMNS,
    QUANT_DSL_FORBIDDEN,
    QUANT_DSL_LOOKAHEAD,
    QuantEngineError,
)


def _make_panel_df(seed: int = 20261215, n_dates: int = 45, n_symbols: int = 12) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    dates = pd.date_range("2024-01-02", periods=n_dates, freq="B").strftime("%Y-%m-%d").tolist()
    industries = ["tech", "finance", "consumer"]
    rows: list[dict[str, object]] = []
    for idx in range(n_symbols):
        sym = f"S{idx:03d}"
        ind = industries[idx % len(industries)]
        rets = rng.normal(0.0004, 0.018, size=n_dates)
        close = 50.0 * np.cumprod(1.0 + rets)
        volume = rng.uniform(1e5, 5e6, size=n_dates)
        pb = rng.uniform(0.7, 6.0, size=n_dates)
        roe = rng.uniform(0.02, 0.30, size=n_dates)
        for d, c, v, p, r in zip(dates, close, volume, pb, roe):
            rows.append(
                {
                    "date": d,
                    "symbol": sym,
                    "industry": ind,
                    "close": float(c),
                    "volume": float(v),
                    "pb": float(p),
                    "roe_ttm": float(r),
                }
            )
    return pd.DataFrame(rows).sort_values(["symbol", "date"]).reset_index(drop=True)


def _assert_series_close(actual: pd.Series, expected: pd.Series, tol: float = 1e-10) -> None:
    assert (actual.isna() == expected.isna()).all(), (
        f"Null mask mismatch: actual_na={actual.isna().sum()}, expected_na={expected.isna().sum()}"
    )
    valid = actual.notna()
    if valid.any():
        max_diff = float(np.max(np.abs(actual[valid].to_numpy(dtype=float) - expected[valid].to_numpy(dtype=float))))
        assert max_diff < tol, f"Max absolute diff {max_diff} >= {tol}"


def test_ac3_positive_expressions_match_pandas_exact():
    """V2-AC-3 positive spec expressions match manual pandas reference within 1e-10."""
    pdf = _make_panel_df()
    # Shuffle rows intentionally to verify internal deterministic (symbol, date) sorting.
    shuffled_pl = pl.from_pandas(pdf.sample(frac=1.0, random_state=99).reset_index(drop=True))

    expressions = [
        {"name": "mom_z", "expression": "cs_zscore(ts_mean(close / delay(close, 20) - 1, 5))"},
        {"name": "val_rank", "expression": "cs_rank(roe_ttm / pb)"},
        {"name": "neut_val", "expression": "cs_neutralize(cs_demean(roe_ttm / pb), industry)"},
        {"name": "ema_ratio", "expression": "ema(close, 10) / ts_decay_linear(close, 5) - 1"},
        {"name": "ts_pack", "expression": "ts_rank(delta(close, 3), 5) + ts_corr(close, volume, 8)"},
        {"name": "ts_cov_std", "expression": "ts_cov(close, volume, 6) / (ts_std(close, 6) * ts_std(volume, 6))"},
        {"name": "elem_ops", "expression": "where(close > ts_min(close, 5), clip(log(close) - sqrt(pb), -5, 5), -abs(sign(roe_ttm - 0.1)))"},
        {"name": "sum_max", "expression": "ts_sum(volume, 4) / ts_max(volume, 4)"},
        {"name": "win_roe", "expression": "winsorize(roe_ttm, 3)"},
        {"name": "chained", "expression": "cs_rank(mom_z + val_rank)"},
    ]
    out_pl = evaluate_dsl_expressions(shuffled_pl, expressions)
    out_pd = out_pl.to_pandas().sort_values(["symbol", "date"]).reset_index(drop=True)

    # Build manual pandas reference on sorted panel
    ref = pdf.copy()
    g_sym = ref.groupby("symbol", sort=False)

    # 1. mom_z
    ret20 = g_sym["close"].transform(lambda s: s / s.shift(20) - 1.0)
    m5 = ret20.groupby(ref["symbol"]).transform(lambda s: s.rolling(5, min_periods=5).mean())
    ref["mom_z"] = m5.groupby(ref["date"]).transform(lambda s: (s - s.mean()) / s.std(ddof=1))

    # 2. val_rank
    ratio = ref["roe_ttm"] / ref["pb"]
    ref["val_rank"] = ratio.groupby(ref["date"]).rank(pct=True)

    # 3. neut_val
    dem = ratio - ratio.groupby(ref["date"]).transform("mean")
    ref["neut_val"] = dem - dem.groupby([ref["date"], ref["industry"]]).transform("mean")

    # 4. ema_ratio
    w5 = np.arange(1, 6, dtype=float)
    w5 = w5 / w5.sum()
    ema10 = g_sym["close"].transform(lambda s: s.ewm(span=10, adjust=False).mean())
    dec5 = g_sym["close"].transform(lambda s: s.rolling(5, min_periods=5).apply(lambda arr: float(np.dot(arr, w5)), raw=True))
    ref["ema_ratio"] = ema10 / dec5 - 1.0

    # 5. ts_pack
    d3 = g_sym["close"].transform(lambda s: s - s.shift(3))
    r5 = d3.groupby(ref["symbol"]).transform(lambda s: s.rolling(5, min_periods=5).rank(pct=True))
    corr8 = pd.Series(np.nan, index=ref.index, dtype=float)
    for _, grp in ref.groupby("symbol", sort=False):
        corr8.loc[grp.index] = grp["close"].rolling(8, min_periods=8).corr(grp["volume"])
    ref["ts_pack"] = r5 + corr8

    # 6. ts_cov_std
    cov6 = pd.Series(np.nan, index=ref.index, dtype=float)
    for _, grp in ref.groupby("symbol", sort=False):
        cov6.loc[grp.index] = grp["close"].rolling(6, min_periods=6).cov(grp["volume"])
    std_c6 = g_sym["close"].transform(lambda s: s.rolling(6, min_periods=6).std(ddof=1))
    std_v6 = g_sym["volume"].transform(lambda s: s.rolling(6, min_periods=6).std(ddof=1))
    ref["ts_cov_std"] = cov6 / (std_c6 * std_v6)

    # 7. elem_ops
    min5 = g_sym["close"].transform(lambda s: s.rolling(5, min_periods=5).min())
    ref["elem_ops"] = np.where(
        ref["close"] > min5,
        np.clip(np.log(ref["close"]) - np.sqrt(ref["pb"]), -5.0, 5.0),
        -np.abs(np.sign(ref["roe_ttm"] - 0.1)),
    )

    # 8. sum_max
    sum4 = g_sym["volume"].transform(lambda s: s.rolling(4, min_periods=4).sum())
    max4 = g_sym["volume"].transform(lambda s: s.rolling(4, min_periods=4).max())
    ref["sum_max"] = sum4 / max4

    # 9. winsorize
    def _pd_win(s: pd.Series) -> pd.Series:
        med = s.median()
        mad = (s - med).abs().median()
        if pd.isna(mad) or mad <= 0:
            return s
        scale = 1.4826 * mad
        return s.clip(med - 3.0 * scale, med + 3.0 * scale)

    ref["win_roe"] = ref.groupby("date")["roe_ttm"].transform(_pd_win)

    # 10. chained
    comb = ref["mom_z"] + ref["val_rank"]
    ref["chained"] = comb.groupby(ref["date"]).rank(pct=True)

    for expr in expressions:
        col = expr["name"]
        _assert_series_close(out_pd[col], ref[col], tol=1e-10)


def test_ac3_div_zero_nan_inf_isolated_from_cross_section():
    """Division by zero, log(<=0), sqrt(<0), NaN, and inf become null without polluting same-day peers."""
    pdf = _make_panel_df(n_dates=10, n_symbols=6)
    # Inject hazardous values on one date for two symbols
    target_date = pdf["date"].unique()[5]
    pdf.loc[(pdf["date"] == target_date) & (pdf["symbol"] == "S000"), "pb"] = 0.0
    pdf.loc[(pdf["date"] == target_date) & (pdf["symbol"] == "S001"), "roe_ttm"] = np.inf
    pdf.loc[(pdf["date"] == target_date) & (pdf["symbol"] == "S002"), "close"] = -1.0

    res = evaluate_dsl_expressions(
        pl.from_pandas(pdf),
        [
            {"name": "ratio_z", "expression": "cs_zscore(roe_ttm / pb)"},
            {"name": "log_r", "expression": "cs_rank(log(close))"},
        ],
    )
    day_df = res.filter(pl.col("date") == target_date).sort("symbol")
    ratio_vals = dict(zip(day_df["symbol"].to_list(), day_df["ratio_z"].to_list()))
    assert ratio_vals["S000"] is None
    assert ratio_vals["S001"] is None
    for peer in ("S002", "S003", "S004", "S005"):
        assert ratio_vals[peer] is not None and np.isfinite(ratio_vals[peer])

    log_vals = dict(zip(day_df["symbol"].to_list(), day_df["log_r"].to_list()))
    assert log_vals["S002"] is None
    for peer in ("S000", "S001", "S003", "S004", "S005"):
        assert log_vals[peer] is not None and np.isfinite(log_vals[peer])


def test_ac3_pit_invariance_under_future_tampering():
    """G-01: Tampering with all rows after T0 leaves DSL factor values <= T0 100% bit-identical."""
    pdf = _make_panel_df(n_dates=40, n_symbols=8)
    cutoff_date = sorted(pdf["date"].unique())[25]
    exprs = [
        {"name": "f1", "expression": "cs_zscore(ts_mean(close / delay(close, 10) - 1, 5))"},
        {"name": "f2", "expression": "cs_rank(ema(roe_ttm / pb, 6))"},
    ]

    base = evaluate_dsl_expressions(pl.from_pandas(pdf), exprs).filter(pl.col("date") <= cutoff_date)

    tampered = pdf.copy()
    future_mask = tampered["date"] > cutoff_date
    tampered.loc[future_mask, "close"] = 99999.0
    tampered.loc[future_mask, "roe_ttm"] = -12345.0
    tampered.loc[future_mask, "pb"] = 0.001

    after = evaluate_dsl_expressions(pl.from_pandas(tampered), exprs).filter(pl.col("date") <= cutoff_date)

    for col in ("f1", "f2"):
        _assert_series_close(base[col].to_pandas(), after[col].to_pandas(), tol=1e-15)


@pytest.mark.parametrize(
    "expr",
    [
        "delay(close, -1)",
        "delay(close, -(1))",
        "delay(close, 1 - 2)",
        "delay(close, 0 - 1)",
        "delay(close, True)",
        "delay(close, 1.5)",
        "delay(close, w)",
        "delta(close, -5)",
        "delta(close, -(5))",
        "delta(close, 2 - 5)",
        "ts_mean(close, -5)",
        "ts_std(close, 1 - 6)",
        "ts_corr(close, volume, -10)",
        "ts_mean(future_ret, 5)",
        "cs_rank(fwd_ret_5d)",
        "cs_zscore(ret_next)",
        "abs(y_label)",
        "delay(lead_close, 1)",
        "cs_demean(next_open)",
        "ts_mean(target_y, 3)",
        "cs_neutralize(close, future_sector)",
        # camelCase / PascalCase lookahead variants (P2-B red-team regression)
        "cs_rank(FutureRet)",
        "cs_zscore(nextReturn5d)",
        "delay(leadPrice, 1)",
        "ts_mean(fwdRet, 5)",
        "abs(yLabel)",
        "cs_rank(targetReturn)",
        "cs_demean(forwardClose)",
        "cs_rank(retNext5d)",
    ],
)
def test_ac3_adversarial_lookahead_rejected(expr: str):
    """V2-AC-3 adversarial 1: negative lags, arithmetic lag expressions, and blacklisted future columns raise QUANT_DSL_LOOKAHEAD."""
    with pytest.raises(QuantEngineError) as exc_info:
        parse_dsl_expression(expr, name="bad_factor")
    assert exc_info.value.code == QUANT_DSL_LOOKAHEAD, f"{expr} -> {exc_info.value.code}"


def test_ac3_camelcase_lookahead_detection_without_false_positives():
    """P2-B: camelCase/PascalCase future columns are flagged while legitimate market/fundamental names pass."""
    for bad in (
        "FutureRet",
        "nextReturn5d",
        "leadPrice",
        "fwdRet",
        "yLabel",
        "targetReturn",
        "forwardAlpha",
        "retNext",
        "priceNext5d",
        "FWD5D",
        "retT+1",
    ):
        assert is_lookahead_column(bad) is True, f"Expected lookahead match for {bad}"

    for good in (
        "float_mv",
        "floatMv",
        "turnover",
        "turnOver",
        "close",
        "adjClose",
        "high",
        "low",
        "open",
        "volume",
        "industry",
        "industrySw1",
        "pe_ttm",
        "peTtm",
        "roe_ttm",
        "roeTtm",
        "listDays",
        "limitUp",
        "limitDown",
        "adv20",
        "mom20d",
    ):
        assert is_lookahead_column(good) is False, f"False positive lookahead match for {good}"


@pytest.mark.parametrize(
    "expr",
    [
        "__import__('os').system('id')",
        "(1).__class__.__base__.__subclasses__()",
        "open('/etc/passwd')",
        "eval('1+1')",
        "exec('import os')",
        "close.mean()",
        "close[-1]",
        "(lambda x: x)(close)",
        "[x for x in close]",
        "ts_mean(close, w=5)",
        "close ** 2",
        "close // 2",
        "close % 2",
        "ts_mean(close, 0)",
        "delta(close, 0)",
        "ts_mean(close, 505)",
        "delay(close, 505)",
        "ts_mean(close, True)",
        " + ".join(["close"] * 35),  # 69 AST nodes > 64
        "abs(" * 9 + "close" + ")" * 9,  # depth 10 > 8
        "close + " + "1 + " * 200 + "close",  # > 512 chars
        "winsorize(close, -2)",
        "clip(close, 5, 1)",
        "close > 0",  # compare outside where()
    ],
)
def test_ac3_adversarial_sandbox_escape_and_dos_rejected(expr: str):
    """V2-AC-3 adversarial 2: sandbox escape payloads, non-whitelist AST nodes, and complexity DoS raise QUANT_DSL_FORBIDDEN."""
    with pytest.raises(QuantEngineError) as exc_info:
        parse_dsl_expression(expr, name="evil_factor")
    assert exc_info.value.code == QUANT_DSL_FORBIDDEN, f"{expr} -> {exc_info.value.code}"


def test_ac3_missing_column_and_future_name_rejection():
    with pytest.raises(QuantEngineError) as exc_info:
        validate_dsl_expressions([{"name": "fwd_alpha", "expression": "cs_rank(close)"}])
    assert exc_info.value.code == QUANT_DSL_LOOKAHEAD

    with pytest.raises(QuantEngineError) as exc_info2:
        parse_dsl_expression("cs_rank(nonexistent_col)", name="f", available_columns=["close", "pb"])
    assert exc_info2.value.code == MISSING_REQUIRED_COLUMNS


def test_ac3_http_dsl_validate_endpoint():
    app = create_app(token="dsl-secret")
    headers = {"Authorization": "Bearer dsl-secret"}
    with TestClient(app) as client:
        ok_resp = client.post(
            "/v2/quant/dsl/validate",
            headers=headers,
            json={
                "expressions": [
                    {"name": "mom_z", "expression": "cs_zscore(ts_mean(close / delay(close, 20) - 1, 5))"},
                    {"name": "val_r", "expression": "cs_rank(roe_ttm / pb)"},
                ],
                "availableColumns": ["close", "roe_ttm", "pb"],
            },
        )
        assert ok_resp.status_code == 200
        body = ok_resp.json()
        assert body["ok"] is True and body["valid"] is True
        assert len(body["expressions"]) == 2

        bad_la = client.post(
            "/v2/quant/dsl/validate",
            headers=headers,
            json={"expressions": [{"name": "leak", "expression": "delay(close, -1)"}]},
        )
        assert bad_la.status_code == 400
        assert bad_la.json()["error"]["code"] == QUANT_DSL_LOOKAHEAD

        bad_esc = client.post(
            "/v2/quant/dsl/validate",
            headers=headers,
            json={"expressions": [{"name": "esc", "expression": "__import__('os').system('id')"}]},
        )
        assert bad_esc.status_code == 400
        assert bad_esc.json()["error"]["code"] == QUANT_DSL_FORBIDDEN
