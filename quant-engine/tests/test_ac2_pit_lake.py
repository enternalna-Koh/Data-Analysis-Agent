"""V2-AC-2 adversarial lake tests; all tables are synthesized under tmp_path."""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import time
from pathlib import Path

import polars as pl
import pytest
from fastapi.testclient import TestClient

from quant_engine.app import create_app
from quant_engine.engines.cn_backtest_v2 import run_cn_portfolio_backtest
from quant_engine.engines.factor_v2 import run_factor_v2
from quant_engine.errors import INVALID_QUANT_PARAMS, QUANT_LAKE_UNAVAILABLE, QUANT_PIT_VIOLATION, QUANT_UNIVERSE_EMPTY, QuantEngineError
from quant_engine.io_loader import load_dataset
from quant_engine.jobs import CancelToken, _invoke_portfolio_v2
from quant_engine.lake.cn_sync import sync_cn
from quant_engine.lake.store import LakeStore, RATE_UNITS, frame_fingerprint
from quant_engine.lake.us_sync import sync_us
from quant_engine.schemas import ProfileRequest, QuantJobRequest, UniverseConfig


def _dates() -> list[str]:
    first, end = dt.date(2024, 1, 1), dt.date(2024, 6, 6)
    return [(first + dt.timedelta(days=i)).isoformat() for i in range((end - first).days + 1) if (first + dt.timedelta(days=i)).weekday() < 5]


def _tables() -> dict[str, list[dict]]:
    daily, members, financial = [], [], []
    for i in range(8):
        symbol = f"{600001 + i:06d}.SH"
        members.append({"index_code": "000300.SH", "symbol": symbol, "in_date": "2020-01-01", "out_date": "2024-06-01" if i == 0 else None})
        financial.extend([
            {"symbol": symbol, "report_period": "2023-06-30", "ann_date": "2023-10-30", "roe_ttm": 900.0, "ep_ttm": 0.01, "bp": 0.1},
            {"symbol": symbol, "report_period": "2023-09-30", "ann_date": "2023-10-30", "roe_ttm": (i + 1) / 10, "ep_ttm": 0.02, "bp": 0.2},
            {"symbol": symbol, "report_period": "2023-12-31", "ann_date": "2024-04-25", "roe_ttm": (i + 1) / 5, "ep_ttm": 0.03, "bp": 0.3},
        ])
        previous = 10.0 + i
        for t, date in enumerate(_dates()):
            close = (10.0 + i) * (1.0 + (i + 1) * 0.0002) ** t
            daily.append({"date": date, "symbol": symbol, "open": close, "high": close * 1.01, "low": close * 0.99, "close": close, "adj_factor": 1.0, "pre_close": previous, "limit_up": previous * 1.1, "limit_down": previous * 0.9, "is_suspended": False, "is_st": False, "list_days": 1000, "float_mv": (i + 1) * 1e9, "industry_sw1": "Bank" if i % 2 else "Tech", "adv_20": 1e8, "volume": 1e7, "score": float(8 - i)})
            previous = close
    return {"cn_equity_daily": daily, "cn_index_members": members, "cn_financial_pit": financial}


def _universe(**overrides) -> UniverseConfig:
    return UniverseConfig.model_validate({"market": "cn_a", "pool": "csi300", "startDate": "2024-01-01", "endDate": "2024-04-24", **overrides})


def _sync_config(**overrides) -> dict:
    return {"market": "cn_a", "pool": "csi300", "startDate": "2024-01-01", "endDate": "2024-06-06", **overrides}


def _bytes(value) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def _run_factor_job_result(client: TestClient, payload: dict) -> dict:
    headers = {"Authorization": "Bearer pit-token"}
    submitted = client.post("/v2/quant/jobs", headers=headers, json=payload)
    assert submitted.status_code == 202, submitted.text
    job_id = submitted.json()["jobId"]
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        response = client.get(f"/v2/quant/jobs/{job_id}", headers=headers)
        assert response.status_code == 200, response.text
        terminal = response.json()
        if terminal["status"] in {"completed", "failed", "cancelled"}:
            break
        time.sleep(0.01)
    assert terminal["status"] == "completed", terminal
    return terminal["result"]


def test_ac2_future_annual_report_9999_never_rewrites_prior_bytes(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("QUANT_LAKE_DIR", str(tmp_path))
    store, tables = LakeStore(), _tables()
    sync_cn(_sync_config(), store=store, fetcher=lambda _: tables)
    req = ProfileRequest(universe=_universe())
    before = load_dataset(req)
    february = before.df.filter((pl.col("date") == "2024-02-01") & (pl.col("symbol") == "600001.SH"))
    assert february["roe_ttm"][0] == 0.1
    assert february["report_period"][0] == "2023-09-30"  # same ann_date uses latest report
    config = {"factorColumns": ["roe_ttm"], "forwardHorizon": 1, "quantiles": 3, "combineMethod": "equal"}
    first = run_factor_v2(before.df, config=config, close_col="adj_close", open_col="adj_open")
    app = create_app(token="pit-token", execution_mode="thread")
    job_payload = {
        "mode": "factor",
        "universe": _universe().model_dump(mode="json"),
        "factor": config,
    }
    with TestClient(app) as client:
        first_job_result = _run_factor_job_result(client, job_payload)
        mutated = [dict(row, roe_ttm=9999.0) for row in tables["cn_financial_pit"] if row["ann_date"] == "2024-04-25"]
        store.upsert("cn_financial_pit", mutated)
        after = load_dataset(req)
        second = run_factor_v2(after.df, config=config, close_col="adj_close", open_col="adj_open")
        second_job_result = _run_factor_job_result(client, job_payload)

    assert before.df.write_json().encode() == after.df.write_json().encode()
    assert before.sha256 == after.sha256
    assert _bytes(before.profile) == _bytes(after.profile)
    assert json.dumps(first, sort_keys=True, ensure_ascii=False).encode("utf-8") == json.dumps(second, sort_keys=True, ensure_ascii=False).encode("utf-8")
    assert "timingMs" not in first
    assert "timingMs" not in second
    assert json.dumps(first_job_result, sort_keys=True, ensure_ascii=False).encode("utf-8") == json.dumps(second_job_result, sort_keys=True, ensure_ascii=False).encode("utf-8")
    assert "timingMs" not in first_job_result["factor"]
    assert "timingMs" not in second_job_result["factor"]
    available = store.query_universe(_universe(startDate="2024-04-24", endDate="2024-04-26"))
    assert available.filter(pl.col("date") == dt.date(2024, 4, 25))["roe_ttm"].to_list() == [9999.0] * 8


@pytest.mark.parametrize("ann_date", [None, "2024-02-30", "not-a-date"])
def test_ac2_missing_or_illegal_ann_date_fails_before_any_write(tmp_path: Path, ann_date):
    store, tables = LakeStore(tmp_path), _tables()
    store.upsert_many(tables)
    path = tmp_path / "lake/cn_financial_pit.parquet"
    before = path.read_bytes()
    row = dict(tables["cn_financial_pit"][0], ann_date=ann_date)
    with pytest.raises(QuantEngineError) as error:
        store.upsert("cn_financial_pit", [row])
    assert error.value.code == QUANT_PIT_VIOLATION
    assert path.read_bytes() == before
    # Bypassing the writer cannot bypass the read-side PIT guard either.
    frame = store.read_table("cn_financial_pit").with_columns(pl.lit(ann_date, dtype=pl.String).alias("ann_date"))
    frame.write_parquet(path)
    with pytest.raises(QuantEngineError) as error:
        store.query_universe(_universe())
    assert error.value.code == QUANT_PIT_VIOLATION


def test_ac2_historical_delisted_member_half_open_intervals(tmp_path: Path):
    store = LakeStore(tmp_path)
    store.upsert_many(_tables())
    historical = store.query_universe(_universe(startDate="2024-02-29", endDate="2024-03-01"))
    current = store.query_universe(_universe(startDate="2024-06-01", endDate="2024-06-06"))
    assert "600001.SH" in historical.filter(pl.col("date") == dt.date(2024, 3, 1))["symbol"].to_list()
    assert "600001.SH" not in current["symbol"].to_list()
    assert current["symbol"].n_unique() == 7


def test_ac2_ex_rights_raw_limit_and_adjusted_return_are_separate(tmp_path: Path):
    tables = _tables()
    dates = _dates()
    for row in tables["cn_equity_daily"]:
        split = row["symbol"] == "600001.SH" and row["date"] >= dates[1]
        raw = 5.0 if split else 10.0
        row.update(open=raw, close=raw, high=raw, low=raw, pre_close=raw, limit_up=raw * 1.1, limit_down=raw * 0.9, adj_factor=2.0 if split else 1.0)
    store = LakeStore(tmp_path)
    store.upsert_many(tables)
    panel = store.query_universe(_universe()).with_columns(pl.col("date").cast(pl.String))
    split_row = panel.filter((pl.col("symbol") == "600001.SH") & (pl.col("date") == dates[1])).row(0, named=True)
    assert split_row["open"] == 5.0 < split_row["limit_up"] == 5.5
    assert split_row["adj_open"] == split_row["adj_close"] == 10.0
    config = {"scoreColumn": "score", "topK": 1, "rebalanceDays": 1, "forwardHorizon": 1, "walkForwardSplits": 2, "embargoPeriods": 0, "runSensitivity": False, "commissionBps": 0, "slippageBps": 0, "stampDutyBps": 0, "impactCoeff": 0, "capitalTiers": [1e6]}
    result = run_cn_portfolio_backtest(panel, config=config)
    assert "timingMs" not in result
    no_split = panel.with_columns(pl.col("adj_open").alias("open"), pl.col("adj_close").alias("close"), pl.lit(1.0).alias("adj_factor"), pl.lit(10.0).alias("pre_close"), pl.lit(11.0).alias("limit_up"), pl.lit(9.0).alias("limit_down"))
    control = run_cn_portfolio_backtest(no_split, config=config)
    buys = [t for t in result["trades"] if t["symbol"] == "600001.SH" and t["date"] == dates[1] and t["side"] == "BUY"]
    assert buys and buys[0]["status"] == "filled" and buys[0]["filledShares"] > 0
    assert result["navCurve"] == control["navCurve"]
    assert result["priceBasisDisclosure"]["statusPriceBasis"] == "raw_unadjusted"


def test_ac2_incremental_sync_idempotent_and_strict_boolean_metadata(tmp_path: Path):
    store, tables = LakeStore(tmp_path), _tables()
    fetch_calls = []
    def fetch(config):
        fetch_calls.append(config.model_dump(mode="json"))
        return tables
    first = sync_cn(_sync_config(), store=store, fetcher=fetch)
    snapshot = {p.relative_to(tmp_path): hashlib.sha256(p.read_bytes()).hexdigest() for p in tmp_path.rglob("*.parquet")}
    second = sync_cn(_sync_config(), store=store, fetcher=fetch)
    assert len(fetch_calls) == 2
    assert first["tables"]["cn_equity_daily"]["rows"] == len(tables["cn_equity_daily"])
    assert all(not row["changed"] for row in second["tables"].values())
    assert snapshot == {p.relative_to(tmp_path): hashlib.sha256(p.read_bytes()).hexdigest() for p in tmp_path.rglob("*.parquet")}
    revised = dict(tables["cn_equity_daily"][0], adv_20=2e8)
    assert store.upsert("cn_equity_daily", [revised])["rows"] == len(tables["cn_equity_daily"])
    assert store.read_table("cn_equity_daily").filter((pl.col("symbol") == revised["symbol"]) & (pl.col("trade_date") == dt.date.fromisoformat(revised["date"])))["adv_20"][0] == 2e8
    for column in ("is_suspended", "is_st"):
        with pytest.raises(QuantEngineError) as error:
            store.upsert("cn_equity_daily", [dict(revised, **{column: None})])
        assert error.value.code == INVALID_QUANT_PARAMS
    assert (tmp_path / "catalog.duckdb").is_file()


def _us_tables() -> dict:
    daily = [{"date": date, "symbol": symbol, "adj_open": 100.0 + t * (i + 1) * 0.01, "adj_close": 100.0 + t * (i + 1) * 0.01 + 0.002, "asset_class": asset} for t, date in enumerate(_dates()) for i, (symbol, asset) in enumerate((("SPY", "Equity"), ("TLT", "Bond"), ("GLD", "Gold")))]
    macro = [{"date": date, "us_rf_3m": rate, "dgs3mo": rate * 100, "dgs10": 4.0, "t10y2y": -0.2, "vix": 15.0} for date, rate in (("2023-12-29", 0.005), ("2024-04-01", 0.052))]
    return {"us_etf_daily": daily, "macro_daily_pit": macro}


def test_ac2_us_etf_macro_units_causal_alignment_and_portfolio_job(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("QUANT_LAKE_DIR", str(tmp_path))
    tables = _us_tables()
    config = _sync_config(market="us_etf", pool="us_core_etf")
    sync_us(config, fetcher=lambda _: tables)
    request = QuantJobRequest(mode="portfolio", universe=UniverseConfig(market="us_etf", pool="us_core_etf", startDate="2024-01-01", endDate="2024-06-06"), portfolio={"methods": ["equal_weight"], "riskFreeMode": "time_varying_us_3m", "bootstrapSamples": 0})
    dataset = load_dataset(request)
    assert dataset.df.filter(pl.col("date") < "2024-04-01")["us_rf_3m"].unique().to_list() == [0.005]
    assert dataset.df.filter(pl.col("date") >= "2024-04-01")["us_rf_3m"].unique().to_list() == [0.052]
    assert dataset.macro_df is not None and dataset.macro_df["date"].to_list() == ["2023-12-29", "2024-04-01"]
    assert dataset.profile["source"]["rateUnits"] == RATE_UNITS
    result = _invoke_portfolio_v2(dataset, request, CancelToken())
    assert result["methods"]
    with pytest.raises(QuantEngineError) as error:
        LakeStore().upsert("macro_daily_pit", [dict(tables["macro_daily_pit"][0], us_rf_3m=5.2)])
    assert error.value.code == INVALID_QUANT_PARAMS


def test_ac2_lake_unavailable_empty_pool_and_market_pool_validation(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("QUANT_LAKE_DIR", str(tmp_path / "missing"))
    with pytest.raises(QuantEngineError) as error:
        load_dataset(ProfileRequest(universe=_universe()))
    assert error.value.code == QUANT_LAKE_UNAVAILABLE
    store = LakeStore(tmp_path)
    store.upsert_many(_tables())
    with pytest.raises(QuantEngineError) as error:
        store.query_universe(_universe(symbols=["MISSING"]))
    assert error.value.code == QUANT_UNIVERSE_EMPTY
    with pytest.raises(QuantEngineError) as error:
        _universe(market="us_etf", pool="csi300")
    assert error.value.code == INVALID_QUANT_PARAMS


def test_ac2_authenticated_http_sync_profile_and_async_universe_job(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("QUANT_LAKE_DIR", str(tmp_path))
    app = create_app(token="lake-token", execution_mode="thread", lake_fetchers={"cn_a": lambda _: _tables()})
    auth = {"Authorization": "Bearer lake-token"}
    with TestClient(app) as client:
        assert client.get("/v2/quant/lake/status").status_code == 401
        assert client.post("/v2/quant/lake/sync", json=_sync_config()).status_code == 401
        sync = client.post("/v2/quant/lake/sync", headers=auth, json=_sync_config())
        assert sync.status_code == 200, sync.text
        assert sync.json()["tables"]["cn_equity_daily"]["rows"] > 0
        status = client.get("/v2/quant/lake/status", headers=auth)
        assert status.status_code == 200 and status.json()["available"] is True
        assert str(tmp_path) not in status.text
        profile = client.post("/v2/quant/profile", headers=auth, json={"source": {"kind": "universe", "universe": _universe().model_dump(mode="json")}})
        assert profile.status_code == 200, profile.text
        assert profile.json()["profile"]["mappedColumns"]["close"] == "adj_close"
        submitted = client.post("/v2/quant/jobs", headers=auth, json={"mode": "factor", "universe": _universe().model_dump(mode="json"), "factor": {"factorColumns": ["roe_ttm"], "quantiles": 3, "forwardHorizon": 1, "combineMethod": "equal"}})
        assert submitted.status_code == 202, submitted.text
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            terminal = client.get(f"/v2/quant/jobs/{submitted.json()['jobId']}", headers=auth).json()
            if terminal["status"] in {"completed", "failed", "cancelled"}:
                break
            time.sleep(0.01)
        assert terminal["status"] == "completed", terminal
        assert terminal["result"]["profile"]["source"]["kind"] == "universe"
        assert terminal["result"]["factor"]["factors"]


def test_s2_01_post_entry_st_suspension_and_index_removal_never_hide_losses(tmp_path: Path):
    """S2-01 regression: mid-hold ST designation, suspension, or CSI300 removal must retain real bars
    for mark-to-market & exit while in_universe=False prevents new buys."""
    store = LakeStore(tmp_path)
    days = _dates()[:25]
    rows = []
    for ti, d in enumerate(days):
        for sym, ind in [
            ("600001.SH", "Tech"),
            ("600002.SH", "Tech"),
            ("600003.SH", "Finance"),
            ("600004.SH", "Finance"),
        ]:
            p = 20.0
            is_susp = False
            is_st = False
            if sym == "600002.SH":
                if 6 <= ti <= 8:
                    is_susp = True
                elif ti >= 9:
                    p = 16.0
            if sym == "600003.SH" and ti >= 6:
                is_st = True
                p = 20.0 * (0.95 ** min(ti - 5, 5))
            if sym == "600004.SH" and ti >= 6:
                p = 12.0
            rows.append({
                "trade_date": d, "symbol": sym, "open": p, "high": p * 1.01, "low": p * 0.99, "close": p,
                "adj_factor": 1.0, "pre_close": p,
                "limit_up": round(p * (1.05 if is_st else 1.10), 2),
                "limit_down": round(p * (0.95 if is_st else 0.90), 2),
                "is_suspended": is_susp, "is_st": is_st, "list_days": 500,
                "float_mv": 1e10, "industry_sw1": ind, "adv_20": 5e8,
                "hold_s3": 10.0 if sym == "600003.SH" else 0.0,
                "sig_drop": 10.0 if (sym == "600004.SH" and ti < 6) else (10.0 if (sym == "600001.SH" and ti >= 6) else 0.0),
            })
    members = [
        {"index_code": "csi300", "symbol": "600001.SH", "in_date": "2020-01-01", "out_date": None},
        {"index_code": "csi300", "symbol": "600002.SH", "in_date": "2020-01-01", "out_date": None},
        {"index_code": "csi300", "symbol": "600003.SH", "in_date": "2020-01-01", "out_date": None},
        {"index_code": "csi300", "symbol": "600004.SH", "in_date": "2020-01-01", "out_date": days[6]},
    ]
    fin = [
        {"symbol": s, "report_period": "2023-09-30", "ann_date": "2023-10-25", "roe_ttm": 0.1 + 0.01 * i, "ep_ttm": 0.05, "bp": 0.6}
        for i, s in enumerate(["600001.SH", "600002.SH", "600003.SH", "600004.SH"])
    ]
    store.upsert_many({"cn_equity_daily": rows, "cn_index_members": members, "cn_financial_pit": fin})

    # 1. Held stock becomes ST on day 6 & crashes -22.6%: default excludeSt=True must still reflect full crash!
    df_def = store.query_universe({"market": "cn_a", "pool": "cn_all", "startDate": days[0], "endDate": days[-1]}).with_columns(pl.col("date").cast(pl.String))
    df_raw = store.query_universe({"market": "cn_a", "pool": "cn_all", "startDate": days[0], "endDate": days[-1], "excludeSt": False, "excludeSuspended": False}).with_columns(pl.col("date").cast(pl.String))
    st_cfg = {"scoreColumn": "hold_s3", "topK": 1, "rebalanceMode": "periodic", "rebalanceDays": 10, "capitalTiers": [1e6], "minListDays": 0, "walkForwardSplits": 2, "runSensitivity": False}
    r_st_def = run_cn_portfolio_backtest(df_def, config=st_cfg)
    r_st_raw = run_cn_portfolio_backtest(df_raw, config=st_cfg)
    assert abs(r_st_def["finalNav"] - r_st_raw["finalNav"]) < 1e-4
    assert r_st_def["finalNav"] < 800000.0

    # 2. Held stock dropped from CSI300 on day 6 & crashes -40%: must reflect full removal crash, never freeze!
    df_csi = store.query_universe({"market": "cn_a", "pool": "csi300", "startDate": days[0], "endDate": days[-1], "excludeSt": False, "excludeSuspended": False}).with_columns(pl.col("date").cast(pl.String))
    drop_cfg = {"scoreColumn": "sig_drop", "topK": 1, "rebalanceMode": "periodic", "rebalanceDays": 5, "capitalTiers": [1e6], "minListDays": 0, "walkForwardSplits": 2, "runSensitivity": False}
    r_drop_csi = run_cn_portfolio_backtest(df_csi, config=drop_cfg)
    r_drop_raw = run_cn_portfolio_backtest(df_raw, config=drop_cfg)
    assert abs(r_drop_csi["finalNav"] - r_drop_raw["finalNav"]) < 1e-3
    assert r_drop_csi["finalNav"] < 620000.0


def test_s2_02_partial_cn_sync_never_creates_empty_us_files_or_masks_unavailable(tmp_path: Path):
    """S2-02 regression: syncing CN only must not create empty US/macro parquets or mask QUANT_LAKE_UNAVAILABLE."""
    store = LakeStore(tmp_path)
    sync_cn(_sync_config(), store=store, fetcher=lambda _: _tables())
    assert not (tmp_path / "lake/us_etf_daily.parquet").exists()
    assert not (tmp_path / "lake/macro_daily_pit.parquet").exists()
    st = store.status()
    assert st["available"] is True
    assert st["allTablesAvailable"] is False
    assert st["markets"] == {"cn_a": True, "us_etf": False}
    assert st["tables"]["us_etf_daily"]["available"] is False
    assert st["tables"]["macro_daily_pit"]["available"] is False
    with pytest.raises(QuantEngineError) as exc:
        store.query_universe({"market": "us_etf", "pool": "us_core_etf", "startDate": "2024-01-01", "endDate": "2024-04-24"})
    assert exc.value.code == QUANT_LAKE_UNAVAILABLE
    assert exc.value.status_code == 503


def test_s2_04_benchmark_source_enforces_wide_unit_and_preserves_benchmark_profile():
    """S2-04 regression: wide benchmarkSource without matrixValueKind must fail; confirmed benchmark returns benchmarkProfile."""
    import base64

    days = _dates()[:60]
    main_b = ("date,open,close\n" + "\n".join(f"{d},{100 + i * 0.5},{100 + i * 0.6}" for i, d in enumerate(days))).encode()
    bench_b = ("date,SPY,QQQ\n" + "\n".join(f"{d},1.00,1.00" for d in days)).encode()
    app = create_app(token="bench-tok", execution_mode="thread")
    auth = {"Authorization": "Bearer bench-tok"}

    def _run(client: TestClient, bench_kind: str | None) -> dict:
        bench_src = {
            "kind": "file",
            "fileId": "file_" + "b" * 32,
            "filename": "bench.csv",
            "sha256": hashlib.sha256(bench_b).hexdigest(),
            "contentBase64": base64.b64encode(bench_b).decode(),
        }
        if bench_kind is not None:
            bench_src["matrixValueKind"] = bench_kind
        sub = client.post("/v2/quant/jobs", headers=auth, json={
            "mode": "backtest",
            "source": {
                "kind": "file",
                "fileId": "file_" + "a" * 32,
                "filename": "main.csv",
                "sha256": hashlib.sha256(main_b).hexdigest(),
                "contentBase64": base64.b64encode(main_b).decode(),
            },
            "benchmarkSource": bench_src,
            "backtest": {"strategy": "ma_cross", "runSensitivity": False},
        })
        assert sub.status_code == 202
        jid = sub.json()["jobId"]
        for _ in range(300):
            st = client.get(f"/v2/quant/jobs/{jid}", headers=auth).json()
            if st["status"] in {"completed", "failed", "cancelled"}:
                return st
            time.sleep(0.01)
        raise AssertionError("job timed out")

    with TestClient(app) as client:
        unconfirmed = _run(client, None)
        assert unconfirmed["status"] == "failed"
        assert unconfirmed["error"]["code"] == "QUANT_MATRIX_VALUE_KIND_REQUIRED"

        confirmed = _run(client, "price")
        assert confirmed["status"] == "completed", confirmed
        assert confirmed["result"]["benchmarkProfile"]["matrixValueKind"] == "price_converted_to_return"


def test_s2_05_us_etf_universe_full_mode_dispatches_to_portfolio_v2(tmp_path: Path, monkeypatch):
    """S2-05 regression: mode='full' on us_etf long-panel universe routes to portfolio_v2 with next_open."""
    monkeypatch.setenv("QUANT_LAKE_DIR", str(tmp_path))
    sync_us(_sync_config(market="us_etf", pool="us_core_etf"), fetcher=lambda _: _us_tables())
    app = create_app(token="etf-full-tok", execution_mode="thread")
    auth = {"Authorization": "Bearer etf-full-tok"}
    with TestClient(app) as client:
        sub = client.post("/v2/quant/jobs", headers=auth, json={
            "mode": "full",
            "source": {
                "kind": "universe",
                "universe": {"market": "us_etf", "pool": "us_core_etf", "startDate": "2024-01-01", "endDate": "2024-06-06"},
            },
            "portfolio": {
                "methods": ["equal_weight", "hrp"],
                "lookbackWindow": 20,
                "riskFreeMode": "time_varying_us_3m",
                "executionTiming": "next_open",
                "bootstrapSamples": 10,
            },
        })
        assert sub.status_code == 202, sub.text
        jid = sub.json()["jobId"]
        for _ in range(300):
            st = client.get(f"/v2/quant/jobs/{jid}", headers=auth).json()
            if st["status"] in {"completed", "failed", "cancelled"}:
                break
            time.sleep(0.01)
        assert st["status"] == "completed", st
        assert "portfolio" in st["result"]
        assert st["result"]["portfolio"]["effectiveExecutionTiming"] == "next_open"
        assert st["result"]["portfolio"]["config"]["effectiveRiskFreeMode"] == "time_varying_us_3m"
