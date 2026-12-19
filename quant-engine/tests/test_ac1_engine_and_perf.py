"""V2-AC-1, G-02, G-06, G-08: Auth, dual-source contract, IO guards, compat_v1 purged WFO, cancellation & 1M-row perf."""

from __future__ import annotations

import asyncio
import base64
import datetime as dt
import hashlib
import importlib.util
import os
import sys
import threading
import time
import uuid
from pathlib import Path
from types import SimpleNamespace

import httpx
import numpy as np
import openpyxl
import pandas as pd
import polars as pl
import pytest
from fastapi.testclient import TestClient

from quant_engine.app import clear_custom_mode_handlers, create_app, register_mode_handler
from quant_engine.engines import compat_v1, stats
from quant_engine.errors import (
    INVALID_QUANT_FILE,
    INVALID_QUANT_PARAMS,
    LOOKAHEAD_SUSPECTED,
    PRICE_BASIS_MISMATCH,
    QUANT_INFEASIBLE_CONSTRAINTS,
    QUANT_INTRADAY_UNSUPPORTED,
    QUANT_JOB_CANCELLED,
    QUANT_JOB_MEMORY_EXCEEDED,
    QUANT_JOB_NOT_FOUND,
    QUANT_JOB_QUEUE_FULL,
    QUANT_JOB_TIMEOUT,
    QUANT_LAKE_UNAVAILABLE,
    QUANT_MATRIX_VALUE_KIND_REQUIRED,
    UNAUTHORIZED,
    QuantEngineError,
)
from quant_engine.io_loader import load_file_dataset
from quant_engine.jobs import CancelToken, JobManager, dispatch_builtin_job
from quant_engine.schemas import BacktestConfig, QuantJobRequest


def _write_single_asset_csv(path: Path, n: int = 160, seed: int = 42, flip_tail: bool = False) -> Path:
    rng = np.random.default_rng(seed)
    dates = pd.date_range("2023-01-03", periods=n, freq="B").strftime("%Y-%m-%d").tolist()
    rets = rng.normal(0.0006, 0.014, size=n)
    # Add weak trend structure so MA cross has non-trivial signals
    t_idx = np.arange(n)
    rets += 0.0025 * np.sin(t_idx / 12.0)
    if flip_tail:
        # Flip the last 40 bars (OOS / final test fold) dramatically
        rets[-40:] = -rets[-40:] - 0.015
    closes = 100.0 * np.cumprod(1.0 + rets)
    opens = closes / (1.0 + rng.normal(0.0, 0.003, size=n))
    df = pd.DataFrame(
        {
            "date": dates,
            "open": opens,
            "close": closes,
            "volume": rng.uniform(1e5, 5e5, size=n),
            "future_signal": np.sign(rets),
        }
    )
    df.to_csv(path, index=False)
    return path


@pytest.fixture(autouse=True)
def _allow_tmp_path_files(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Declare the per-test fixture directory as the only authorized local file root."""
    monkeypatch.setenv("QUANT_FILES_ROOT", str(tmp_path))


def _inline_csv_source(content: bytes, filename: str = "inline.csv") -> dict[str, str]:
    return {
        "kind": "file",
        "contentBase64": base64.b64encode(content).decode("ascii"),
        "filename": filename,
        "sha256": hashlib.sha256(content).hexdigest(),
    }


def test_ac1_bearer_auth_enforcement(tmp_path: Path):
    """V2-AC-1: All business routes reject missing/invalid Bearer tokens with 401; /health responds 200."""
    csv_path = _write_single_asset_csv(tmp_path / "sample.csv", n=40)
    app = create_app(token="super-secret-quant-token")
    with TestClient(app) as client:
        # Health probe accessible without token
        h = client.get("/health")
        assert h.status_code == 200
        assert h.json()["ok"] is True

        protected_calls = [
            ("POST", "/v2/quant/profile", {"source": {"kind": "file", "filePath": str(csv_path)}}),
            ("POST", "/v2/quant/dsl/validate", {"expressions": [{"name": "a", "expression": "cs_rank(close)"}]}),
            ("POST", "/v2/quant/jobs", {"mode": "backtest", "filePath": str(csv_path)}),
            ("GET", "/v2/quant/jobs/qjob_nonexistent", None),
            ("POST", "/v2/quant/jobs/qjob_nonexistent/cancel", None),
        ]

        for method, url, payload in protected_calls:
            # 1) No Authorization header
            r_no = client.request(method, url, json=payload)
            assert r_no.status_code == 401, f"{method} {url} allowed without auth"
            assert r_no.json()["error"]["code"] == UNAUTHORIZED

            # 2) Wrong token
            r_bad = client.request(method, url, json=payload, headers={"Authorization": "Bearer wrong"})
            assert r_bad.status_code == 401
            assert r_bad.json()["error"]["code"] == UNAUTHORIZED

            # 3) Non-Bearer scheme
            r_scheme = client.request(method, url, json=payload, headers={"Authorization": "Basic abc"})
            assert r_scheme.status_code == 401

        # Valid Bearer token succeeds
        r_ok = client.post(
            "/v2/quant/profile",
            headers={"Authorization": "Bearer super-secret-quant-token"},
            json={"source": {"kind": "file", "filePath": str(csv_path)}},
        )
        assert r_ok.status_code == 200
        assert r_ok.json()["ok"] is True


def test_ac1_local_paths_require_configured_root_but_inline_csv_remains_available(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Local paths are denied without QUANT_FILES_ROOT; SHA-verified inline content still works through HTTP and jobs."""
    monkeypatch.delenv("QUANT_FILES_ROOT", raising=False)
    csv_lines = ["date,close,open"]
    for i, date in enumerate(pd.date_range("2024-01-02", periods=48, freq="B")):
        csv_lines.append(f"{date:%Y-%m-%d},{100.0 + i * 0.1:.2f},{100.0 + i * 0.1:.2f}")
    content = ("\n".join(csv_lines) + "\n").encode("utf-8")
    inline = _inline_csv_source(content)
    local_path = tmp_path / "inside.csv"
    local_path.write_bytes(content)
    app = create_app(token="path-root-tok", execution_mode="auto")
    headers = {"Authorization": "Bearer path-root-tok"}

    with TestClient(app, raise_server_exceptions=False) as client:
        raw_source_requests = [
            {"kind": "file", "filePath": str(local_path)},
            {"kind": "file", "fileId": "inside"},
        ]
        for source in raw_source_requests:
            for route, payload in (
                ("/v2/quant/profile", {"source": source}),
                ("/v2/quant/jobs", {"mode": "backtest", "source": source}),
            ):
                response = client.post(route, headers=headers, json=payload)
                assert response.status_code == 403, (route, source, response.text)
                assert response.json()["error"]["code"] == INVALID_QUANT_FILE
                assert "未授权访问本地路径" in response.json()["error"]["message"]

        for field in ("benchmarkFilePath", "macroFilePath"):
            for route, payload in (
                ("/v2/quant/profile", {"source": inline, field: str(local_path)}),
                ("/v2/quant/jobs", {"mode": "backtest", "source": inline, field: str(local_path)}),
            ):
                response = client.post(route, headers=headers, json=payload)
                assert response.status_code == 403, (route, field, response.text)
                assert response.json()["error"]["code"] == INVALID_QUANT_FILE

        profile = client.post("/v2/quant/profile", headers=headers, json={"source": inline})
        assert profile.status_code == 200, profile.text
        submitted = client.post(
            "/v2/quant/jobs",
            headers=headers,
            json={"mode": "backtest", "source": inline, "backtest": {"strategy": "ma_cross", "runSensitivity": False}},
        )
        assert submitted.status_code == 202, submitted.text
        terminal = _poll_job(client, headers, submitted.json()["jobId"], timeout_s=10.0)
        assert terminal["status"] == "completed", terminal


def test_ac1_local_paths_are_confined_and_reject_traversal_symlinks_and_unsafe_names(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    """Configured roots allow internal files and reject traversal, symlink escapes, unsafe ids, and filenames."""
    monkeypatch.setenv("QUANT_FILES_ROOT", str(tmp_path))
    inside = _write_single_asset_csv(tmp_path / "inside.csv", n=48)
    outside = tmp_path.parent / f"{tmp_path.name}-outside.csv"
    outside.write_bytes(inside.read_bytes())
    link = tmp_path / "outside-link.csv"
    link.symlink_to(outside)

    app = create_app(token="confined-path-tok", execution_mode="auto")
    headers = {"Authorization": "Bearer confined-path-tok"}
    try:
        with TestClient(app, raise_server_exceptions=False) as client:
            good = client.post(
                "/v2/quant/profile",
                headers=headers,
                json={"source": {"kind": "file", "filePath": str(inside)}},
            )
            assert good.status_code == 200, good.text

            for path in (str(outside), str(tmp_path / ".." / outside.name), str(link)):
                for route, payload in (
                    ("/v2/quant/profile", {"source": {"kind": "file", "filePath": path}}),
                    ("/v2/quant/jobs", {"mode": "backtest", "source": {"kind": "file", "filePath": path}}),
                ):
                    response = client.post(route, headers=headers, json=payload)
                    assert response.status_code == 403, (route, path, response.text)
                    assert response.json()["error"]["code"] == INVALID_QUANT_FILE

            inline = _inline_csv_source(inside.read_bytes())
            for field in ("benchmarkFilePath", "macroFilePath"):
                for path in (str(outside), str(tmp_path / ".." / outside.name), str(link)):
                    for route, payload in (
                        ("/v2/quant/profile", {"source": inline, field: path}),
                        ("/v2/quant/jobs", {"mode": "backtest", "source": inline, field: path}),
                    ):
                        response = client.post(route, headers=headers, json=payload)
                        assert response.status_code == 403, (route, field, path, response.text)
                        assert response.json()["error"]["code"] == INVALID_QUANT_FILE

            for unsafe_id in ("../secret", r"..\secret", "folder/file"):
                response = client.post(
                    "/v2/quant/profile",
                    headers=headers,
                    json={"source": {"kind": "file", "fileId": unsafe_id}},
                )
                assert response.status_code == 400, (unsafe_id, response.text)
                assert response.json()["error"]["code"] == INVALID_QUANT_FILE

            encoded = _inline_csv_source(inside.read_bytes())
            for unsafe_name in ("../../escape.csv", r"..\escape.csv"):
                payload = {"source": {**encoded, "filename": unsafe_name}}
                response = client.post("/v2/quant/profile", headers=headers, json=payload)
                assert response.status_code == 400, (unsafe_name, response.text)
                assert response.json()["error"]["code"] == INVALID_QUANT_FILE
            assert not (tmp_path.parent / "escape.csv").exists()
    finally:
        link.unlink(missing_ok=True)
        outside.unlink(missing_ok=True)


def test_ac1_dual_source_mutual_exclusion_and_strict_schema(tmp_path: Path):
    """V2-AC-1: File vs universe sources must be mutually exclusive; extra fields forbidden."""
    csv_path = _write_single_asset_csv(tmp_path / "s.csv", n=40)
    app = create_app(token="tok")
    headers = {"Authorization": "Bearer tok"}
    universe_obj = {
        "market": "cn_a",
        "pool": "csi300",
        "startDate": "2024-01-01",
        "endDate": "2024-12-31",
    }

    with TestClient(app) as client:
        # 1) Neither source provided
        r_none = client.post("/v2/quant/jobs", headers=headers, json={"mode": "factor"})
        assert r_none.status_code == 400
        assert r_none.json()["error"]["code"] == INVALID_QUANT_PARAMS

        # 2) Both top-level filePath and universe provided
        r_both = client.post(
            "/v2/quant/jobs",
            headers=headers,
            json={"mode": "factor", "filePath": str(csv_path), "universe": universe_obj},
        )
        assert r_both.status_code == 400
        assert r_both.json()["error"]["code"] == INVALID_QUANT_PARAMS

        # 3) Explicit source mixed with top-level universe
        r_mix = client.post(
            "/v2/quant/jobs",
            headers=headers,
            json={
                "mode": "factor",
                "source": {"kind": "file", "filePath": str(csv_path)},
                "universe": universe_obj,
            },
        )
        assert r_mix.status_code == 400
        assert r_mix.json()["error"]["code"] == INVALID_QUANT_PARAMS

        # 4) Extra unknown key forbidden
        r_extra = client.post(
            "/v2/quant/jobs",
            headers=headers,
            json={
                "mode": "backtest",
                "source": {"kind": "file", "filePath": str(csv_path)},
                "unknownField": 123,
            },
        )
        assert r_extra.status_code == 400
        assert r_extra.json()["error"]["code"] == INVALID_QUANT_PARAMS

        # 5) source.kind="universe" passes schema validation cleanly (returns lake unavailable until Sprint 2)
        r_uni = client.post(
            "/v2/quant/profile",
            headers=headers,
            json={"source": {"kind": "universe", **universe_obj}},
        )
        assert r_uni.status_code == 503
        assert r_uni.json()["error"]["code"] == QUANT_LAKE_UNAVAILABLE

        # 6) Nonexistent jobId -> 404 QUANT_JOB_NOT_FOUND
        r_nf = client.get("/v2/quant/jobs/qjob_missing", headers=headers)
        assert r_nf.status_code == 404
        assert r_nf.json()["error"]["code"] == QUANT_JOB_NOT_FOUND


def test_io_loader_v1_guards_basis_intraday_matrix_nulls_xlsx(tmp_path: Path):
    """Verify V1 data safety guards across CSV, XLSX, and Parquet: basis mismatch, intraday, matrix kind, no zero-fill."""
    # 1) Price basis mismatch (adj_close + raw open)
    basis_csv = tmp_path / "basis.csv"
    pd.DataFrame(
        {
            "date": ["2024-01-02", "2024-01-03", "2024-01-04"],
            "open": [10.0, 10.2, 10.4],
            "adj_close": [10.1, 10.3, 10.5],
        }
    ).to_csv(basis_csv, index=False)
    with pytest.raises(QuantEngineError) as exc_basis:
        load_file_dataset(basis_csv, price_column="adj_close", open_column="open")
    assert exc_basis.value.code == PRICE_BASIS_MISMATCH

    # 2) Intraday rejection on CSV & Parquet
    intraday_csv = tmp_path / "intraday.csv"
    pd.DataFrame(
        {
            "date": ["2024-01-02 09:35:00", "2024-01-02 10:00:00", "2024-01-03 09:35:00"],
            "close": [10.0, 10.1, 10.2],
        }
    ).to_csv(intraday_csv, index=False)
    with pytest.raises(QuantEngineError) as exc_intra:
        load_file_dataset(intraday_csv)
    assert exc_intra.value.code == QUANT_INTRADAY_UNSUPPORTED

    intraday_pq = tmp_path / "intraday.parquet"
    pl.DataFrame(
        {
            "date": pl.datetime_range(
                pl.datetime(2024, 1, 2, 9, 30),
                pl.datetime(2024, 1, 2, 11, 0),
                interval="30m",
                eager=True,
            ),
            "close": [10.0, 10.1, 10.2, 10.3],
        }
    ).write_parquet(intraday_pq)
    with pytest.raises(QuantEngineError) as exc_intra_pq:
        load_file_dataset(intraday_pq)
    assert exc_intra_pq.value.code == QUANT_INTRADAY_UNSUPPORTED

    # 3) Wide table requires matrixValueKind when require_matrix_kind=True & never zero-fills nulls
    wide_csv = tmp_path / "wide.csv"
    wide_csv.write_text(
        "date,SPY,TLT,GLD\n"
        "2024-01-02,100,90,180\n"
        "2024-01-03,101,N/A,182\n"
        "2024-01-04,102,91,--\n",
        encoding="utf-8",
    )
    with pytest.raises(QuantEngineError) as exc_mk:
        load_file_dataset(wide_csv, require_matrix_kind=True)
    assert exc_mk.value.code == QUANT_MATRIX_VALUE_KIND_REQUIRED

    ds_wide = load_file_dataset(wide_csv, matrix_value_kind="price", require_matrix_kind=True)
    assert ds_wide.is_wide is True
    assert ds_wide.df["TLT"].null_count() == 1
    assert ds_wide.df["GLD"].null_count() == 1
    assert ds_wide.wide_returns_df is not None
    # Missing price must yield null return, NEVER zero-filled!
    assert ds_wide.wide_returns_df["TLT"].to_list() == [None, None]

    # 4) XLSX normal read + uncached formula rejection
    good_xlsx = tmp_path / "good.xlsx"
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "prices"
    ws.append(["date", "close", "volume"])
    ws.append(["2024-01-02", 100.0, 1000])
    ws.append(["2024-01-03", 101.5, 1200])
    ws.append(["2024-01-04", 102.0, ""])
    wb.save(good_xlsx)
    ds_xlsx = load_file_dataset(good_xlsx)
    assert ds_xlsx.df.height == 3
    assert ds_xlsx.df["volume"].null_count() == 1

    bad_xlsx = tmp_path / "formula_no_cache.xlsx"
    wb2 = openpyxl.Workbook()
    ws2 = wb2.active
    ws2.append(["date", "close"])
    ws2.append(["2024-01-02", 100.0])
    ws2.append(["2024-01-03", "=B2*1.01"])  # openpyxl writes uncached formula (value=None in data_only=True)
    wb2.save(bad_xlsx)
    with pytest.raises(QuantEngineError) as exc_frm:
        load_file_dataset(bad_xlsx)
    assert exc_frm.value.code == INVALID_QUANT_FILE


def test_compat_v1_true_purged_walk_forward_and_is_only_sensitivity(tmp_path: Path):
    """GAP-02 / V2-AC-5: Flipping OOS/test window leaves WFO train selection & IS-only sensitivity 100% unchanged."""
    base_csv = _write_single_asset_csv(tmp_path / "bt_base.csv", n=160, seed=77, flip_tail=False)
    flip_csv = _write_single_asset_csv(tmp_path / "bt_flip.csv", n=160, seed=77, flip_tail=True)

    ds_base = load_file_dataset(base_csv)
    ds_flip = load_file_dataset(flip_csv)

    cfg = BacktestConfig(
        strategy="ma_cross",
        params={"fastWindow": 8, "slowWindow": 24},
        walkForwardSplits=3,
        embargoPeriods=5,
        oosRatio=0.25,  # last 40 bars are strictly OOS
        runSensitivity=True,
    )
    res_base = compat_v1.run_single_backtest(ds_base, cfg)
    res_flip = compat_v1.run_single_backtest(ds_flip, cfg)

    assert res_base["sensitivityScope"] == "in_sample_only"
    assert res_base["sensitivity"]["sensitivityScope"] == "in_sample_only"
    # Sensitivity grid & stability MUST be 100% invariant to OOS tampering
    assert res_base["sensitivity"] == res_flip["sensitivity"]

    # Last walk-forward fold's training window is strictly before the flipped last 40 bars
    assert len(res_base["walkForwardWindows"]) == 3
    last_base = res_base["walkForwardWindows"][-1]
    last_flip = res_flip["walkForwardWindows"][-1]
    assert last_base["embargoPeriods"] == 5
    assert last_base["selectedParams"] == last_flip["selectedParams"]
    assert last_base["trainSharpe"] == last_flip["trainSharpe"]
    # While the flipped test fold return MUST differ
    assert last_base["testReturn"] != last_flip["testReturn"]

    # Future signal column must be rejected with LOOKAHEAD_SUSPECTED
    with pytest.raises(QuantEngineError) as exc_la:
        compat_v1.run_single_backtest(
            ds_base,
            BacktestConfig(strategy="signal_column", signalColumn="future_signal"),
        )
    assert exc_la.value.code == LOOKAHEAD_SUSPECTED


def test_ac1_async_job_cancellation_and_nonblocking_concurrency(tmp_path: Path):
    """V2-AC-1: Long-running async job never blocks /health or /profile (<200ms) and cancels cleanly to 'cancelled'."""
    small_csv = _write_single_asset_csv(tmp_path / "small.csv", n=40)
    started = threading.Event()
    app = create_app(token="cancel-tok")
    headers = {"Authorization": "Bearer cancel-tok"}

    def _slow_handler(req, ds, cancel_token, progress_cb):
        started.set()
        for step in range(100):
            cancel_token.check_cancelled()
            progress_cb(step / 100.0, f"step_{step}")
            time.sleep(0.02)
        return {"finished": True}

    register_mode_handler("factor", _slow_handler)
    try:
        async def _scenario():
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                sub = await client.post(
                    "/v2/quant/jobs",
                    headers=headers,
                    json={"mode": "factor", "source": {"kind": "file", "filePath": str(small_csv)}},
                )
                assert sub.status_code == 202
                job_id = sub.json()["jobId"]

                # Wait until worker thread enters handler
                await asyncio.to_thread(started.wait, 2.0)
                assert started.is_set()

                # Concurrently hit /health and /v2/quant/profile while worker is busy
                t0 = time.perf_counter()
                h_resp, p_resp = await asyncio.gather(
                    client.get("/health"),
                    client.post(
                        "/v2/quant/profile",
                        headers=headers,
                        json={"source": {"kind": "file", "filePath": str(small_csv)}},
                    ),
                )
                elapsed_ms = (time.perf_counter() - t0) * 1000.0
                assert h_resp.status_code == 200
                assert p_resp.status_code == 200
                assert elapsed_ms < 200.0, f"Concurrent /health + /profile took {elapsed_ms:.1f}ms >= 200ms"

                # Cancel running job and verify terminal 'cancelled' state remains locked
                c_resp = await client.post(f"/v2/quant/jobs/{job_id}/cancel", headers=headers)
                assert c_resp.status_code == 200
                assert c_resp.json()["status"] == "cancelled"

                await asyncio.sleep(0.1)
                g_resp = await client.get(f"/v2/quant/jobs/{job_id}", headers=headers)
                assert g_resp.status_code == 200
                assert g_resp.json()["status"] == "cancelled"
                assert g_resp.json()["result"] is None

        asyncio.run(_scenario())
    finally:
        clear_custom_mode_handlers()


def test_ac1_one_million_row_parquet_throughput_and_concurrent_health(tmp_path: Path):
    """V2-AC-1 / G-08: 1,000,000-row (4000 x 250) Parquet via real POST /v2/quant/jobs -> real factor_v2 < 8s & concurrent < 200ms."""
    n_symbols = 4000
    n_dates = 250
    total_rows = n_symbols * n_dates
    assert total_rows == 1_000_000

    rng = np.random.default_rng(20261215)
    dates = pd.date_range("2024-01-02", periods=n_dates, freq="B").strftime("%Y-%m-%d").to_numpy()
    symbols = np.array([f"CN{i:05d}" for i in range(n_symbols)])

    # Fast vectorized synthetic 1M-row panel written exclusively under pytest tmp_path
    sym_col = np.repeat(symbols, n_dates)
    date_col = np.tile(dates, n_symbols)
    rets = rng.normal(0.0003, 0.02, size=total_rows).astype(np.float64)
    factor_raw = rng.normal(0.0, 1.0, size=total_rows).astype(np.float64)
    close_mat = 10.0 * np.cumprod(1.0 + rets.reshape(n_symbols, n_dates), axis=1)
    panel_path = tmp_path / "panel_1m.parquet"
    pl.DataFrame(
        {
            "date": date_col,
            "symbol": sym_col,
            "close": close_mat.ravel(),
            "alpha_raw": factor_raw,
        }
    ).write_parquet(panel_path)

    small_csv = _write_single_asset_csv(tmp_path / "probe.csv", n=35)
    clear_custom_mode_handlers()
    app = create_app(token="perf-tok")
    headers = {"Authorization": "Bearer perf-tok"}

    async def _run_perf():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            t_start = time.perf_counter()
            sub = await client.post(
                "/v2/quant/jobs",
                headers=headers,
                json={
                    "mode": "factor",
                    "source": {"kind": "file", "filePath": str(panel_path)},
                    "factor": {
                        "factorColumns": ["alpha_raw"],
                        "forwardHorizon": 5,
                        "standardize": "zscore",
                        "winsorizeMad": 5.0,
                    },
                },
            )
            assert sub.status_code == 202
            job_id = sub.json()["jobId"]

            max_health_ms = 0.0
            max_profile_ms = 0.0
            probe_count = 0
            final_body = None

            while True:
                p0 = time.perf_counter()
                h_r = await client.get("/health")
                h_ms = (time.perf_counter() - p0) * 1000.0
                assert h_r.status_code == 200
                max_health_ms = max(max_health_ms, h_ms)

                if probe_count < 3:
                    p1 = time.perf_counter()
                    pr_r = await client.post(
                        "/v2/quant/profile",
                        headers=headers,
                        json={"source": {"kind": "file", "filePath": str(small_csv)}},
                    )
                    p_ms = (time.perf_counter() - p1) * 1000.0
                    assert pr_r.status_code == 200
                    max_profile_ms = max(max_profile_ms, p_ms)
                    probe_count += 1

                st = await client.get(f"/v2/quant/jobs/{job_id}", headers=headers)
                assert st.status_code == 200
                body = st.json()
                if body["status"] in ("completed", "failed", "cancelled"):
                    final_body = body
                    break
                await asyncio.sleep(0.02)

            total_elapsed = time.perf_counter() - t_start
            assert final_body is not None
            assert final_body["status"] == "completed", f"1M-row real factor_v2 job failed: {final_body.get('error')}"
            factor_out = final_body["result"]["factor"]
            assert factor_out is not None
            assert len(factor_out["factors"]) == 1
            f_entry = factor_out["factors"][0]
            assert f_entry["factor"] == "alpha_raw"
            assert f_entry["tStatNeweyWest"] is not None
            assert f_entry["meanRankIc"] is not None
            assert total_elapsed < 8.0, f"1M-row real factor_v2 job took {total_elapsed:.2f}s >= 8.0s"
            assert max_health_ms < 200.0, f"/health max latency {max_health_ms:.1f}ms >= 200ms"
            assert max_profile_ms < 200.0, f"/profile max latency {max_profile_ms:.1f}ms >= 200ms"
            return total_elapsed, max_health_ms, max_profile_ms

    elapsed, health_ms, prof_ms = asyncio.run(_run_perf())
    print(f"\n[PERF 1M rows REAL factor_v2 E2E] elapsed={elapsed:.3f}s, max_health={health_ms:.1f}ms, max_profile={prof_ms:.1f}ms")


def _poll_job(client: TestClient, headers: dict[str, str], job_id: str, timeout_s: float = 30.0) -> dict:
    deadline = time.perf_counter() + timeout_s
    while time.perf_counter() < deadline:
        resp = client.get(f"/v2/quant/jobs/{job_id}", headers=headers)
        assert resp.status_code == 200
        body = resp.json()
        if body["status"] in ("completed", "failed", "cancelled"):
            return body
        time.sleep(0.02)
    raise AssertionError(f"Job {job_id} did not finish within {timeout_s}s")


def test_ac1_http_e2e_factor_cn_backtest_portfolio_and_infeasible_error(tmp_path: Path):
    """T5 integration: real HTTP POST /v2/quant/jobs dispatches to factor_v2, cn_backtest_v2, and portfolio_v2."""
    clear_custom_mode_handlers()
    rng = np.random.default_rng(20261215)

    # 1) Synthetic A-share panel for mode="factor" and mode="cn_portfolio_backtest"
    n_dates = 100
    n_syms = 20
    dates = pd.date_range("2024-01-02", periods=n_dates, freq="B").strftime("%Y-%m-%d").tolist()
    industries = ["tech", "fin", "cons", "med"]
    rows = []
    for i in range(n_syms):
        sym = f"{600000 + i:06d}.SH"
        ind = industries[i % len(industries)]
        rets = rng.normal(0.0005, 0.018, size=n_dates)
        close = 15.0 * np.cumprod(1.0 + rets)
        open_p = close / (1.0 + rng.normal(0.0, 0.004, size=n_dates))
        adj_f = np.ones(n_dates, dtype=float)
        mv = np.full(n_dates, 5e9 * (1.0 + 0.1 * i))
        adv = np.full(n_dates, 8e7)
        alpha = rng.normal(0.0, 1.0, size=n_dates)
        for t in range(n_dates):
            prev_c = close[t - 1] if t > 0 else close[0]
            rows.append(
                {
                    "date": dates[t],
                    "symbol": sym,
                    "open": float(open_p[t]),
                    "close": float(close[t]),
                    "adj_factor": float(adj_f[t]),
                    "adj_open": float(open_p[t] * adj_f[t]),
                    "adj_close": float(close[t] * adj_f[t]),
                    "limit_up": float(round(prev_c * 1.10, 4)),
                    "limit_down": float(round(prev_c * 0.90, 4)),
                    "is_suspended": False,
                    "is_st": False,
                    "list_days": 300 + t,
                    "volume": 2e6,
                    "adv_20": float(adv[t]),
                    "float_mv": float(mv[t]),
                    "industry": ind,
                    "alpha_sig": float(alpha[t]),
                }
            )
    cn_panel_path = tmp_path / "cn_panel.parquet"
    pl.DataFrame(rows).write_parquet(cn_panel_path)

    # 2) Synthetic wide ETF price matrix for mode="portfolio" (tests matrixValueKind="price" -> wide_returns_df -> no double conversion!)
    etf_dates = pd.date_range("2023-01-03", periods=160, freq="B").strftime("%Y-%m-%d").tolist()
    etf_cols = ["SPY", "QQQ", "TLT", "IEF", "GLD", "DBC"]
    etf_data: dict[str, list] = {"date": etf_dates}
    for j, col in enumerate(etf_cols):
        r_series = rng.normal(0.0003 + 0.00005 * j, 0.008 + 0.002 * (j % 3), size=len(etf_dates))
        etf_data[col] = (100.0 * np.cumprod(1.0 + r_series)).tolist()
    etf_wide_path = tmp_path / "etf_wide.parquet"
    pl.DataFrame(etf_data).write_parquet(etf_wide_path)

    app = create_app(token="e2e-tok")
    headers = {"Authorization": "Bearer e2e-tok"}

    with TestClient(app) as client:
        # A. mode="factor" with DSL expression
        sub_f = client.post(
            "/v2/quant/jobs",
            headers=headers,
            json={
                "mode": "factor",
                "source": {"kind": "file", "filePath": str(cn_panel_path)},
                "factor": {
                    "factorColumns": ["alpha_sig"],
                    "dslExpressions": [{"name": "mom5", "expression": "cs_zscore(close / delay(close, 5) - 1)"}],
                    "forwardHorizon": 5,
                    "quantiles": 5,
                    "neutralizeFactors": ["size", "industry"],
                    "rebalanceMode": "overlapping",
                },
            },
        )
        assert sub_f.status_code == 202
        res_f = _poll_job(client, headers, sub_f.json()["jobId"])
        assert res_f["status"] == "completed", f"factor failed: {res_f.get('error')}"
        assert res_f["result"]["mode"] == "factor"
        assert len(res_f["result"]["factor"]["factors"]) == 2

        # B. mode="cn_portfolio_backtest"
        sub_cn = client.post(
            "/v2/quant/jobs",
            headers=headers,
            json={
                "mode": "cn_portfolio_backtest",
                "source": {"kind": "file", "filePath": str(cn_panel_path)},
                "cnPortfolioBacktest": {
                    "factorColumns": ["alpha_sig"],
                    "topK": 5,
                    "rebalanceDays": 5,
                    "walkForwardSplits": 2,
                    "embargoPeriods": 3,
                    "capitalTiers": [1e6, 1e7, 1e8],
                    "runSensitivity": True,
                },
            },
        )
        assert sub_cn.status_code == 202
        res_cn = _poll_job(client, headers, sub_cn.json()["jobId"])
        assert res_cn["status"] == "completed", f"cn_portfolio_backtest failed: {res_cn.get('error')}"
        cn_out = res_cn["result"]["cnPortfolioBacktest"]
        assert cn_out["sensitivityScope"] == "in_sample_only"
        assert len(cn_out["capacityTiers"]) == 3

        # C. mode="portfolio" with wide price matrix + feasible groupConstraints (verifies single return conversion)
        sub_pf = client.post(
            "/v2/quant/jobs",
            headers=headers,
            json={
                "mode": "portfolio",
                "source": {"kind": "file", "filePath": str(etf_wide_path), "matrixValueKind": "price"},
                "portfolio": {
                    "methods": ["equal_weight", "min_variance", "hrp", "min_cvar"],
                    "lookbackWindow": 40,
                    "minWeight": 0.0,
                    "maxWeight": 0.5,
                    "groupConstraints": [
                        {"name": "Equity", "assets": ["SPY", "QQQ"], "minWeight": 0.30, "maxWeight": 0.60},
                        {"name": "Bond", "assets": ["TLT", "IEF"], "minWeight": 0.25, "maxWeight": 0.55},
                        {"name": "Commod", "assets": ["GLD", "DBC"], "minWeight": 0.05, "maxWeight": 0.25},
                    ],
                    "bootstrapSamples": 100,
                },
            },
        )
        assert sub_pf.status_code == 202
        res_pf = _poll_job(client, headers, sub_pf.json()["jobId"])
        assert res_pf["status"] == "completed", f"portfolio failed: {res_pf.get('error')}"
        pf_out = res_pf["result"]["portfolio"]
        assert set(pf_out["methods"].keys()) == {"equal_weight", "min_variance", "hrp", "min_cvar"}
        # Sanity check: returns were NOT double-converted (cumulative equity stays realistic around 0.5~2.0, not exploding/NaN)
        for m_name, m_data in pf_out["methods"].items():
            tot_ret = m_data["metrics"]["totalReturn"]
            assert tot_ret is not None and -0.8 < tot_ret < 3.0, f"Suspicious totalReturn for {m_name}: {tot_ret}"

        # D1. Infeasible portfolio group constraints caught immediately at HTTP validation (minWeight sum > 1)
        bad_pf_sync = client.post(
            "/v2/quant/jobs",
            headers=headers,
            json={
                "mode": "portfolio",
                "source": {"kind": "file", "filePath": str(etf_wide_path), "matrixValueKind": "price"},
                "portfolio": {
                    "methods": ["min_variance"],
                    "lookbackWindow": 40,
                    "groupConstraints": [
                        {"name": "Equity", "assets": ["SPY", "QQQ"], "minWeight": 0.70, "maxWeight": 0.90},
                        {"name": "Bond", "assets": ["TLT", "IEF"], "minWeight": 0.50, "maxWeight": 0.80},
                    ],
                },
            },
        )
        assert bad_pf_sync.status_code == 400
        assert bad_pf_sync.json()["error"]["code"] == QUANT_INFEASIBLE_CONSTRAINTS

        # D2. Solver-level infeasible constraints (single-asset maxWeight=0.20, 2-asset group minWeight=0.50 > 2*0.20)
        sub_bad_pf = client.post(
            "/v2/quant/jobs",
            headers=headers,
            json={
                "mode": "portfolio",
                "source": {"kind": "file", "filePath": str(etf_wide_path), "matrixValueKind": "price"},
                "portfolio": {
                    "methods": ["min_variance"],
                    "lookbackWindow": 40,
                    "minWeight": 0.0,
                    "maxWeight": 0.20,
                    "groupConstraints": [
                        {"name": "Equity", "assets": ["SPY", "QQQ"], "minWeight": 0.50, "maxWeight": 0.60},
                    ],
                    "bootstrapSamples": 0,
                },
            },
        )
        assert sub_bad_pf.status_code == 202
        res_bad_pf = _poll_job(client, headers, sub_bad_pf.json()["jobId"])
        assert res_bad_pf["status"] == "failed"
        assert res_bad_pf["error"]["code"] == QUANT_INFEASIBLE_CONSTRAINTS


def test_ac1_http_backtest_job_and_3x_determinism(tmp_path: Path):
    """End-to-end HTTP async backtest job succeeds and produces identical outputs across 3 consecutive runs."""
    csv_path = _write_single_asset_csv(tmp_path / "bt_http.csv", n=140, seed=101)
    app = create_app(token="bt-tok")
    headers = {"Authorization": "Bearer bt-tok"}

    results = []
    with TestClient(app) as client:
        for _ in range(3):
            sub = client.post(
                "/v2/quant/jobs",
                headers=headers,
                json={
                    "mode": "backtest",
                    "source": {"kind": "file", "filePath": str(csv_path)},
                    "backtest": {
                        "strategy": "ma_cross",
                        "params": {"fastWindow": 8, "slowWindow": 24},
                        "walkForwardSplits": 3,
                        "embargoPeriods": 3,
                    },
                },
            )
            assert sub.status_code == 202
            job_id = sub.json()["jobId"]
            final = None
            for _poll in range(100):
                st = client.get(f"/v2/quant/jobs/{job_id}", headers=headers).json()
                if st["status"] in ("completed", "failed", "cancelled"):
                    final = st
                    break
                time.sleep(0.01)
            assert final is not None and final["status"] == "completed"
            bt = final["result"]["backtest"]
            assert bt["sensitivityScope"] == "in_sample_only"
            assert bt["walkForwardMode"] == "purged_walk_forward"
            assert len(bt["walkForwardWindows"]) == 3
            results.append(bt)

    assert results[0] == results[1] == results[2]


def test_stats_primitives_accuracy_and_determinism():
    """Verify stats.py exactness against statsmodels cov_hac (<1e-8) and determinism across 3 runs."""
    from statsmodels.regression.linear_model import OLS
    from statsmodels.stats.sandwich_covariance import cov_hac

    rng = np.random.default_rng(20261215)
    eps = rng.normal(0.0, 1.0, size=240)
    overlapping = np.convolve(eps, np.ones(5) / 5.0, mode="valid") + 0.08
    nw = stats.newey_west_tstat(overlapping, maxlags=4)
    ols_res = OLS(overlapping, np.ones((overlapping.size, 1))).fit()
    sm_se = float(np.sqrt(cov_hac(ols_res, nlags=4)[0, 0]))
    sm_t = float(overlapping.mean() / sm_se)
    assert abs(nw["se_nw"] - sm_se) < 1e-10
    assert abs(nw["t_stat_nw"] - sm_t) < 1e-10
    assert abs(nw["t_stat_nw"]) < abs(nw["t_stat_raw"])

    rets = rng.normal(0.0005, 0.012, size=252)
    dsr_1 = stats.deflated_sharpe_ratio(rets, n_trials=1)
    dsr_100 = stats.deflated_sharpe_ratio(rets, n_trials=100)
    assert dsr_100["sr_expected_max"] > dsr_1["sr_expected_max"]
    assert dsr_100["dsr"] < dsr_1["dsr"]

    qvals = stats.benjamini_hochberg_fdr([0.005, None, 0.03, 0.15, 0.40])
    assert qvals[1] is None
    assert qvals[0] <= qvals[2] <= qvals[3] <= qvals[4]

    mat = rng.normal(0.0002, 0.015, size=(160, 8))
    pbo_runs = [stats.cscv_pbo(mat, n_slices=8) for _ in range(3)]
    assert pbo_runs[0] == pbo_runs[1] == pbo_runs[2]
    assert pbo_runs[0]["n_combinations"] == 70

    bb_runs = [stats.block_bootstrap_metrics(rets, n_samples=1000, block_size=20, seed=20261215) for _ in range(3)]
    assert bb_runs[0] == bb_runs[1] == bb_runs[2]
    assert bb_runs[0]["cagr"]["p05"] <= bb_runs[0]["cagr"]["p50"] <= bb_runs[0]["cagr"]["p95"]
    assert bb_runs[0]["max_drawdown"]["p05"] <= bb_runs[0]["max_drawdown"]["p50"] <= bb_runs[0]["max_drawdown"]["p95"]

    pm_low = stats.compute_performance_metrics(rets, ann_factor=252.0, risk_free_rate=0.02)
    rf_high = np.full(rets.size, stats.annual_rate_to_periodic(0.052, 252.0))
    pm_high = stats.compute_performance_metrics(rets, ann_factor=252.0, risk_free_rate=rf_high)
    assert pm_high["sharpe"] < pm_low["sharpe"]
    assert pm_low["cvar99"] >= pm_low["var99"] >= pm_low["var95"] >= 0.0
    assert pm_low["cvar95"] >= pm_low["var95"] >= 0.0


def _load_tmp_subprocess_worker_module(tmp_path: Path):
    """Create a pure-stdlib worker module inside pytest tmp_path (baseline RSS ~19MB, no repo files added)."""
    mod_name = f"_quant_f05_proc_workers_{uuid.uuid4().hex[:10]}"
    mod_path = tmp_path / f"{mod_name}.py"
    mod_path.write_text(
        "\n".join(
            [
                "import os",
                "import signal",
                "import time",
                "from pathlib import Path",
                "",
                "def _write_pid(req):",
                "    pid_path = getattr(req, 'filePath', None)",
                "    if pid_path:",
                "        Path(pid_path).write_text(str(os.getpid()), encoding='utf-8')",
                "",
                "def stuck_ignore_sigterm_worker(req, cancel_token, progress_cb):",
                "    signal.signal(signal.SIGTERM, signal.SIG_IGN)",
                "    _write_pid(req)",
                "    progress_cb(0.25, 'stuck_running')",
                "    time.sleep(30.0)",
                "    return {'unexpected': True}",
                "",
                "def alloc_96mb_worker(req, cancel_token, progress_cb):",
                "    _write_pid(req)",
                "    progress_cb(0.2, 'allocating')",
                "    size = 96 * 1024 * 1024",
                "    buf = bytearray(size)",
                "    for i in range(0, size, 4096):",
                "        buf[i] = 1",
                "    progress_cb(0.8, 'holding_memory')",
                "    time.sleep(30.0)",
                "    return {'bytes': len(buf)}",
                "",
                "def lightweight_ok_worker(req, cancel_token, progress_cb):",
                "    progress_cb(0.5, 'working')",
                "    cancel_token.check_cancelled()",
                "    progress_cb(1.0, 'completed')",
                "    return {'ok': True, 'pid': os.getpid(), 'mode': req.mode}",
                "",
                "def cancellable_sleep_worker(req, cancel_token, progress_cb):",
                "    _write_pid(req)",
                "    progress_cb(0.3, 'waiting_cancel')",
                "    for _ in range(300):",
                "        cancel_token.check_cancelled()",
                "        time.sleep(0.05)",
                "    return {'finished': True}",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    spec = importlib.util.spec_from_file_location(mod_name, str(mod_path))
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = mod
    spec.loader.exec_module(mod)
    return mod_name, mod


def _wait_manager_terminal(manager: JobManager, job_id: str, timeout_s: float = 5.0) -> dict:
    deadline = time.perf_counter() + timeout_s
    while time.perf_counter() < deadline:
        snap = manager.get(job_id)
        if snap["status"] in ("completed", "failed", "cancelled"):
            return snap
        time.sleep(0.01)
    raise AssertionError(f"Job {job_id} did not reach terminal state within {timeout_s}s")


def _assert_pid_dead_and_reaped(pid: int, timeout_s: float = 1.0) -> None:
    deadline = time.perf_counter() + timeout_s
    while time.perf_counter() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return
        except PermissionError:
            return
        time.sleep(0.01)
    raise AssertionError(f"Subprocess PID {pid} is still alive or unreaped zombie after {timeout_s}s")


def _wait_builtin_backtest_process(manager: JobManager, job_id: str, timeout_s: float = 10.0) -> int:
    deadline = time.perf_counter() + timeout_s
    while time.perf_counter() < deadline:
        snapshot = manager.get(job_id)
        record = manager._jobs[job_id]
        process = record.process
        if snapshot["stage"] == "running_backtest" and record.process_pid is not None and process is not None:
            if process.poll() is None:
                return record.process_pid
        if snapshot["status"] in ("completed", "failed", "cancelled"):
            raise AssertionError(f"Built-in backtest ended before reaching calculation stage: {snapshot}")
        time.sleep(0.01)
    raise AssertionError(f"Built-in backtest did not reach running_backtest within {timeout_s}s")


def _wait_manager_stage(manager: JobManager, job_id: str, stage: str, timeout_s: float = 10.0) -> dict:
    deadline = time.perf_counter() + timeout_s
    while time.perf_counter() < deadline:
        snapshot = manager.get(job_id)
        if snapshot["stage"] == stage:
            return snapshot
        if snapshot["status"] in ("completed", "failed", "cancelled"):
            raise AssertionError(f"Job ended before reaching stage {stage!r}: {snapshot}")
        time.sleep(0.01)
    raise AssertionError(f"Job did not reach stage {stage!r} within {timeout_s}s")


def _builtin_backtest_request(path: Path, *, slow: bool) -> QuantJobRequest:
    return QuantJobRequest.model_validate(
        {
            "mode": "backtest",
            "filePath": str(path),
            "backtest": (
                {
                    "strategy": "mean_reversion",
                    "walkForwardSplits": 8,
                    "runSensitivity": True,
                    "params": {"lookbackWindow": 20, "entryZ": 1.5, "exitZ": 0.2},
                }
                if slow
                else {"strategy": "ma_cross", "runSensitivity": False}
            ),
        }
    )


def test_ac1_auto_builtin_backtest_uses_process_and_reclaims_real_slow_work(tmp_path: Path):
    """Auto isolates even a <100B built-in backtest and reclaims real slow backtest children on timeout/cancel/shutdown."""
    tiny_csv = tmp_path / "tiny.csv"
    tiny_csv.write_text(
        "date,close\n2024-01-01,1\n2024-01-02,1\n2024-01-03,1\n2024-01-04,1\n2024-01-05,1\n",
        encoding="utf-8",
    )
    assert tiny_csv.stat().st_size < 100

    with JobManager(max_workers=1, execution_mode="auto", job_timeout_seconds=10.0) as manager:
        tiny = manager.submit(_builtin_backtest_request(tiny_csv, slow=False), dispatch_builtin_job)
        assert manager._jobs[tiny["jobId"]].execution_mode == "process"
        tiny_result = _wait_manager_terminal(manager, tiny["jobId"], timeout_s=10.0)
        tiny_record = manager._jobs[tiny["jobId"]]
        assert tiny_result["status"] == "failed"
        assert tiny_result["error"]["code"] == "INSUFFICIENT_OBSERVATIONS"
        assert tiny_record.process_pid is not None and tiny_record.process_pid != os.getpid()
        _assert_pid_dead_and_reaped(tiny_record.process_pid)
        assert manager.stats()["runningJobs"] == 0
        assert manager.stats()["activeSubprocessCount"] == 0

    slow_csv = _write_single_asset_csv(tmp_path / "slow.csv", n=18_000)
    quick_csv = _write_single_asset_csv(tmp_path / "quick.csv", n=80)

    # Timeout: wait until the real built-in engine has loaded data and entered backtest calculation.
    timeout_manager = JobManager(
        max_workers=1,
        max_queued_jobs=1,
        execution_mode="auto",
        job_timeout_seconds=3.0,
        watchdog_interval_seconds=0.01,
    )
    try:
        timed = timeout_manager.submit(_builtin_backtest_request(slow_csv, slow=True), dispatch_builtin_job)
        timeout_pid = _wait_builtin_backtest_process(timeout_manager, timed["jobId"])
        timed_result = _wait_manager_terminal(timeout_manager, timed["jobId"], timeout_s=10.0)
        assert timed_result["status"] == "failed"
        assert timed_result["stage"] == "timed_out"
        _assert_pid_dead_and_reaped(timeout_pid)
        assert timeout_manager.stats()["runningJobs"] == 0
        assert timeout_manager.stats()["activeSubprocessCount"] == 0
        successor = timeout_manager.submit(_builtin_backtest_request(quick_csv, slow=False), dispatch_builtin_job)
        assert _wait_manager_terminal(timeout_manager, successor["jobId"], timeout_s=10.0)["status"] == "completed"
    finally:
        timeout_manager.shutdown()

    # Cancel: terminate a second genuine built-in calculation and immediately reuse its worker slot.
    cancel_manager = JobManager(
        max_workers=1,
        execution_mode="auto",
        job_timeout_seconds=30.0,
        watchdog_interval_seconds=0.01,
    )
    try:
        running = cancel_manager.submit(_builtin_backtest_request(slow_csv, slow=True), dispatch_builtin_job)
        cancel_pid = _wait_builtin_backtest_process(cancel_manager, running["jobId"])
        time.sleep(0.05)
        assert cancel_manager._jobs[running["jobId"]].process.poll() is None
        cancelled = cancel_manager.cancel(running["jobId"])
        assert cancelled["status"] == "cancelled"
        _assert_pid_dead_and_reaped(cancel_pid)
        assert cancel_manager.stats()["runningJobs"] == 0
        assert cancel_manager.stats()["activeSubprocessCount"] == 0
        successor = cancel_manager.submit(_builtin_backtest_request(quick_csv, slow=False), dispatch_builtin_job)
        assert _wait_manager_terminal(cancel_manager, successor["jobId"], timeout_s=10.0)["status"] == "completed"
    finally:
        cancel_manager.shutdown()

    # Explicit thread mode also gets cooperative cancel checks inside the real compat_v1 bar/WFO loops.
    thread_manager = JobManager(
        max_workers=1,
        execution_mode="thread",
        job_timeout_seconds=30.0,
    )
    try:
        running = thread_manager.submit(_builtin_backtest_request(slow_csv, slow=True), dispatch_builtin_job)
        assert thread_manager._jobs[running["jobId"]].execution_mode == "thread"
        _wait_manager_stage(thread_manager, running["jobId"], "running_backtest")
        time.sleep(0.05)
        cancelled = thread_manager.cancel(running["jobId"])
        assert cancelled["status"] == "cancelled"
        thread_deadline = time.perf_counter() + 3.0
        while thread_manager.stats()["activeThreadJobs"] and time.perf_counter() < thread_deadline:
            time.sleep(0.01)
        assert thread_manager.stats()["activeThreadJobs"] == 0
        assert thread_manager.stats()["runningJobs"] == 0
        successor = thread_manager.submit(_builtin_backtest_request(quick_csv, slow=False), dispatch_builtin_job)
        assert _wait_manager_terminal(thread_manager, successor["jobId"], timeout_s=10.0)["status"] == "completed"
    finally:
        thread_manager.shutdown()

    # Shutdown/dispose: kill and reap the child, then verify a fresh manager can run a successor job.
    disposed = JobManager(
        max_workers=1,
        execution_mode="auto",
        job_timeout_seconds=30.0,
        watchdog_interval_seconds=0.01,
    )
    running = disposed.submit(_builtin_backtest_request(slow_csv, slow=True), dispatch_builtin_job)
    dispose_pid = _wait_builtin_backtest_process(disposed, running["jobId"])
    disposed.shutdown()
    _assert_pid_dead_and_reaped(dispose_pid)
    assert disposed.stats()["runningJobs"] == 0
    assert disposed.stats()["activeSubprocessCount"] == 0
    with JobManager(max_workers=1, execution_mode="auto", job_timeout_seconds=10.0) as fresh_manager:
        successor = fresh_manager.submit(_builtin_backtest_request(quick_csv, slow=False), dispatch_builtin_job)
        assert _wait_manager_terminal(fresh_manager, successor["jobId"], timeout_s=10.0)["status"] == "completed"


def test_f05_admission_limit_rejects_excess_and_recovers(tmp_path: Path):
    """F-05 Test 1: Bounded admission (max_workers=1, max_queued_jobs=4 -> 5 active max) rejects 6th..41st with 429."""
    # Verify default queue sizing for JobManager(max_workers=1) and explicit max_queued_jobs=0
    with JobManager(max_workers=1) as default_mgr:
        st = default_mgr.stats()
        assert st["maxWorkers"] == 1
        assert st["maxQueuedJobs"] == 4

    zero_started = threading.Event()
    zero_release = threading.Event()
    with JobManager(max_workers=1, max_queued_jobs=0, execution_mode="thread") as zero_mgr:
        def _block_once(_req, token, _cb):
            zero_started.set()
            while not zero_release.wait(0.01):
                token.check_cancelled()
            return {"ok": True}

        j1 = zero_mgr.submit(SimpleNamespace(mode="backtest"), _block_once)
        assert zero_started.wait(2.0)
        with pytest.raises(QuantEngineError) as exc_zero:
            zero_mgr.submit(SimpleNamespace(mode="backtest"), _block_once)
        assert exc_zero.value.status_code == 429
        assert exc_zero.value.code == QUANT_JOB_QUEUE_FULL
        assert exc_zero.value.details["maxQueuedJobs"] == 0
        assert exc_zero.value.details["maxActiveJobs"] == 1
        zero_release.set()
        assert _wait_manager_terminal(zero_mgr, j1["jobId"])["status"] == "completed"

    # Full HTTP reproduction of review report F-05: 41 blocking jobs against max_workers=1, max_queued_jobs=4
    csv_path = _write_single_asset_csv(tmp_path / "f05_admit.csv", n=40)
    started = threading.Event()
    release = threading.Event()

    def _blocking_handler(_req, _ds, cancel_token, _progress_cb):
        started.set()
        while not release.wait(0.01):
            cancel_token.check_cancelled()
        return {"unblocked": True}

    register_mode_handler("factor", _blocking_handler)
    app = create_app(token="admit-tok", max_workers=1, max_queued_jobs=4)
    headers = {"Authorization": "Bearer admit-tok"}
    payload = {"mode": "factor", "source": {"kind": "file", "filePath": str(csv_path)}}

    try:
        with TestClient(app) as client:
            accepted_ids: list[str] = []
            rejected_429 = 0

            for idx in range(41):
                resp = client.post("/v2/quant/jobs", headers=headers, json=payload)
                if idx == 0:
                    assert resp.status_code == 202
                    assert started.wait(2.0)
                if idx < 5:
                    assert resp.status_code == 202, f"Job #{idx + 1} should be admitted, got {resp.status_code}"
                    accepted_ids.append(resp.json()["jobId"])
                else:
                    assert resp.status_code == 429, f"Job #{idx + 1} should be rejected with 429, got {resp.status_code}"
                    body = resp.json()
                    assert body["ok"] is False
                    assert body["error"]["code"] == QUANT_JOB_QUEUE_FULL
                    details = body["error"]["details"]
                    assert details["activeJobs"] == 5
                    assert details["maxWorkers"] == 1
                    assert details["maxQueuedJobs"] == 4
                    assert details["maxActiveJobs"] == 5
                    rejected_429 += 1

            assert len(accepted_ids) == 5
            assert rejected_429 == 36
            st = app.state.job_manager.stats()
            assert st["activeJobs"] == 5
            assert st["runningJobs"] == 1
            assert st["queuedJobs"] == 4
            assert st["rejectedQueueFullCount"] == 36

            # /health exposes live queue/limit summary without blocking
            h = client.get("/health")
            assert h.status_code == 200
            assert h.json()["ok"] is True
            assert h.json()["queue"]["activeJobs"] == 5
            assert h.json()["limits"]["maxWorkers"] == 1
            assert h.json()["limits"]["maxQueuedJobs"] == 4

            # Cancelling one queued job immediately restores a slot
            c_resp = client.post(f"/v2/quant/jobs/{accepted_ids[-1]}/cancel", headers=headers)
            assert c_resp.status_code == 200
            assert c_resp.json()["status"] == "cancelled"
            assert app.state.job_manager.stats()["activeJobs"] == 4

            refill = client.post("/v2/quant/jobs", headers=headers, json=payload)
            assert refill.status_code == 202
            refill_id = refill.json()["jobId"]

            # Release blocking workers and verify all remaining admitted jobs drain cleanly
            release.set()
            for jid in accepted_ids[:-1] + [refill_id]:
                done = _poll_job(client, headers, jid, timeout_s=5.0)
                assert done["status"] == "completed"

            assert app.state.job_manager.stats()["activeJobs"] == 0
            after_drain = client.post("/v2/quant/jobs", headers=headers, json=payload)
            assert after_drain.status_code == 202
            assert _poll_job(client, headers, after_drain.json()["jobId"], timeout_s=5.0)["status"] == "completed"
    finally:
        release.set()
        clear_custom_mode_handlers()


def test_f05_hard_timeout_protection_and_cancel_propagation_thread_and_process(tmp_path: Path):
    """F-05 Test 2: Hard wall-clock timeout in both thread mode (cooperative & uncooperative) and real subprocess mode."""
    # A. Thread mode: cooperative runner receives QUANT_JOB_TIMEOUT via CancelToken; uncooperative result is discarded
    caught_codes: list[str] = []
    coop_exited = threading.Event()

    def _coop_slow_runner(_req, cancel_token: CancelToken, progress_cb):
        progress_cb(0.1, "looping")
        try:
            for _ in range(200):
                cancel_token.check_cancelled()
                time.sleep(0.01)
            return {"unexpected": True}
        except QuantEngineError as exc:
            caught_codes.append(exc.code)
            raise
        finally:
            coop_exited.set()

    uncoop_started = threading.Event()
    uncoop_release = threading.Event()
    uncoop_exited = threading.Event()

    def _uncoop_slow_runner(_req, _cancel_token: CancelToken, _progress_cb):
        uncoop_started.set()
        try:
            uncoop_release.wait(timeout=5.0)
        finally:
            uncoop_exited.set()
        return {"late_result_must_be_discarded": True}

    with JobManager(
        max_workers=1,
        max_queued_jobs=0,
        job_timeout_seconds=0.2,
        execution_mode="thread",
        watchdog_interval_seconds=0.01,
    ) as thread_mgr:
        sub1 = thread_mgr.submit(SimpleNamespace(mode="factor"), _coop_slow_runner)
        res1 = _wait_manager_terminal(thread_mgr, sub1["jobId"], timeout_s=2.0)
        assert res1["status"] == "failed"
        assert res1["stage"] == "timed_out"
        assert res1["result"] is None
        assert res1["error"]["code"] == QUANT_JOB_TIMEOUT
        assert res1["error"]["details"]["timeoutSeconds"] == 0.2
        assert coop_exited.wait(1.0)
        assert caught_codes == [QUANT_JOB_TIMEOUT]
        slot_deadline = time.perf_counter() + 1.0
        while thread_mgr.stats()["activeThreadJobs"] and time.perf_counter() < slot_deadline:
            time.sleep(0.01)
        assert thread_mgr.stats()["runningJobs"] == 0

        sub2 = thread_mgr.submit(SimpleNamespace(mode="factor"), _uncoop_slow_runner)
        assert uncoop_started.wait(2.0)
        res2 = _wait_manager_terminal(thread_mgr, sub2["jobId"], timeout_s=2.0)
        assert res2["status"] == "failed"
        assert res2["error"]["code"] == QUANT_JOB_TIMEOUT
        assert res2["result"] is None
        # A terminal timeout must still count the occupied executor slot until the uncooperative worker exits.
        assert thread_mgr.stats()["runningJobs"] == 1
        assert thread_mgr.stats()["activeThreadJobs"] == 1
        with pytest.raises(QuantEngineError) as exc_slot:
            thread_mgr.submit(SimpleNamespace(mode="backtest"), lambda _r, _t, _c: {"unexpected": True})
        assert exc_slot.value.code == QUANT_JOB_QUEUE_FULL
        uncoop_release.set()
        assert uncoop_exited.wait(1.0)
        slot_deadline = time.perf_counter() + 1.0
        while thread_mgr.stats()["runningJobs"] and time.perf_counter() < slot_deadline:
            time.sleep(0.01)
        assert thread_mgr.stats()["runningJobs"] == 0

        successor = thread_mgr.submit(SimpleNamespace(mode="backtest"), lambda _r, _t, _c: {"ok": True})
        assert _wait_manager_terminal(thread_mgr, successor["jobId"])["status"] == "completed"
        # Even after the uncooperative runner finishes, terminal timeout state & None result stay locked.
        res2_after = thread_mgr.get(sub2["jobId"])
        assert res2_after["status"] == "failed"
        assert res2_after["error"]["code"] == QUANT_JOB_TIMEOUT
        assert res2_after["result"] is None
        assert thread_mgr.stats()["timedOutCount"] == 2
    uncoop_release.set()

    # B. Real subprocess isolation mode: SIGTERM-ignoring child is forcefully SIGKILLed & reaped
    mod_name, worker_mod = _load_tmp_subprocess_worker_module(tmp_path)
    pid_file = tmp_path / "timeout_child.pid"
    try:
        with JobManager(
            max_workers=2,
            job_timeout_seconds=0.2,
            execution_mode="process",
            watchdog_interval_seconds=0.01,
        ) as proc_mgr:
            t0 = time.perf_counter()
            sub_p = proc_mgr.submit(
                SimpleNamespace(mode="factor", filePath=str(pid_file)),
                worker_mod.stuck_ignore_sigterm_worker,
            )
            res_p = _wait_manager_terminal(proc_mgr, sub_p["jobId"], timeout_s=3.0)
            elapsed = time.perf_counter() - t0
            assert elapsed < 2.0
            assert res_p["status"] == "failed"
            assert res_p["stage"] == "timed_out"
            assert res_p["result"] is None
            assert res_p["error"]["code"] == QUANT_JOB_TIMEOUT
            assert res_p["error"]["details"]["timeoutSeconds"] == 0.2
            assert proc_mgr.stats()["activeSubprocessCount"] == 0
            assert proc_mgr.stats()["timedOutCount"] == 1

            assert pid_file.exists()
            child_pid = int(pid_file.read_text(encoding="utf-8").strip())
            assert child_pid != os.getpid()
            _assert_pid_dead_and_reaped(child_pid)
    finally:
        sys.modules.pop(mod_name, None)


def test_f05_per_job_memory_limit_real_subprocess_reclamation_and_thread_mode(tmp_path: Path):
    """F-05 Test 3: Real subprocess RSS > 48MB (~96MB alloc) is killed & OS-reclaimed; manager keeps serving; thread mode covered."""
    # A. Real subprocess isolation mode (max_job_memory_mb=48.0, comfortably above ~20-25MB Python startup RSS, NO mock memory_probe)
    mod_name, worker_mod = _load_tmp_subprocess_worker_module(tmp_path)
    pid_file = tmp_path / "mem_child.pid"
    try:
        with JobManager(
            max_workers=2,
            max_job_memory_mb=48.0,
            job_timeout_seconds=10.0,
            execution_mode="process",
            watchdog_interval_seconds=0.01,
        ) as proc_mgr:
            sub_oom = proc_mgr.submit(
                SimpleNamespace(mode="factor", filePath=str(pid_file)),
                worker_mod.alloc_96mb_worker,
            )
            res_oom = _wait_manager_terminal(proc_mgr, sub_oom["jobId"], timeout_s=5.0)
            assert res_oom["status"] == "failed"
            assert res_oom["stage"] == "memory_exceeded"
            assert res_oom["result"] is None
            assert res_oom["error"]["code"] == QUANT_JOB_MEMORY_EXCEEDED
            assert res_oom["error"]["details"]["maxMemoryMb"] == 48.0
            assert res_oom["error"]["details"]["observedMemoryMb"] > 48.0
            assert proc_mgr.stats()["activeSubprocessCount"] == 0
            assert proc_mgr.stats()["memoryExceededCount"] == 1

            assert pid_file.exists()
            child_pid = int(pid_file.read_text(encoding="utf-8").strip())
            assert child_pid != os.getpid()
            _assert_pid_dead_and_reaped(child_pid)

            # Manager remains healthy and continues executing subsequent lightweight subprocess jobs under the 48MB cap
            sub_ok = proc_mgr.submit(
                SimpleNamespace(mode="factor"),
                worker_mod.lightweight_ok_worker,
            )
            res_ok = _wait_manager_terminal(proc_mgr, sub_ok["jobId"], timeout_s=5.0)
            assert res_ok["status"] == "completed", f"Subsequent lightweight subprocess failed: {res_ok.get('error')}"
            assert res_ok["result"]["ok"] is True
            assert res_ok["result"]["pid"] != os.getpid()
            assert proc_mgr.stats()["activeSubprocessCount"] == 0
    finally:
        sys.modules.pop(mod_name, None)

    # B. Thread mode memory limit guard + CancelToken propagation
    simulated_mb = [8.0]
    caught_codes: list[str] = []
    thread_exited = threading.Event()

    def _mem_spike_runner(_req, cancel_token: CancelToken, _progress_cb):
        simulated_mb[0] = 64.0
        try:
            for _ in range(200):
                cancel_token.check_cancelled()
                time.sleep(0.01)
            return {"unexpected": True}
        except QuantEngineError as exc:
            caught_codes.append(exc.code)
            raise
        finally:
            thread_exited.set()

    with JobManager(
        max_workers=2,
        max_job_memory_mb=24.0,
        execution_mode="thread",
        watchdog_interval_seconds=0.01,
        memory_probe=lambda: simulated_mb[0],
    ) as thread_mgr:
        sub_t = thread_mgr.submit(SimpleNamespace(mode="factor"), _mem_spike_runner)
        res_t = _wait_manager_terminal(thread_mgr, sub_t["jobId"], timeout_s=2.0)
        assert res_t["status"] == "failed"
        assert res_t["stage"] == "memory_exceeded"
        assert res_t["result"] is None
        assert res_t["error"]["code"] == QUANT_JOB_MEMORY_EXCEEDED
        assert res_t["error"]["details"]["maxMemoryMb"] == 24.0
        assert res_t["error"]["details"]["observedMemoryMb"] == 64.0
        assert thread_exited.wait(1.0)
        assert caught_codes == [QUANT_JOB_MEMORY_EXCEEDED]
        assert thread_mgr.stats()["memoryExceededCount"] == 1


def test_f05_cancellation_propagation_queued_and_running_thread_and_process(tmp_path: Path):
    """F-05 Test 4: Queued cancel never runs & frees slot immediately; running cancel aborts both thread & subprocess jobs."""
    # A. Queued cancellation never executes & immediately frees queue capacity
    j1_started = threading.Event()
    j1_release = threading.Event()
    j2_runs = [0]

    def _j1_runner(_req, token: CancelToken, _cb):
        j1_started.set()
        while not j1_release.wait(0.01):
            token.check_cancelled()
        return {"job": 1}

    def _j2_runner(_req, _token: CancelToken, _cb):
        j2_runs[0] += 1
        return {"job": 2}

    def _j3_runner(_req, _token: CancelToken, _cb):
        return {"job": 3}

    with JobManager(max_workers=1, max_queued_jobs=1, execution_mode="thread") as q_mgr:
        j1 = q_mgr.submit(SimpleNamespace(mode="backtest"), _j1_runner)
        assert j1_started.wait(2.0)
        j2 = q_mgr.submit(SimpleNamespace(mode="backtest"), _j2_runner)
        assert q_mgr.get(j2["jobId"])["status"] == "queued"

        # Queue is now full (1 running + 1 queued)
        with pytest.raises(QuantEngineError) as exc_full:
            q_mgr.submit(SimpleNamespace(mode="backtest"), _j3_runner)
        assert exc_full.value.code == QUANT_JOB_QUEUE_FULL

        # Cancel queued job -> immediately frees queue slot
        c2 = q_mgr.cancel(j2["jobId"])
        assert c2["status"] == "cancelled"
        assert q_mgr.stats()["activeJobs"] == 1
        assert q_mgr.stats()["queuedJobs"] == 0

        j3 = q_mgr.submit(SimpleNamespace(mode="backtest"), _j3_runner)
        j1_release.set()
        assert _wait_manager_terminal(q_mgr, j1["jobId"])["status"] == "completed"
        assert _wait_manager_terminal(q_mgr, j3["jobId"])["status"] == "completed"
        assert j2_runs[0] == 0
        assert q_mgr.get(j2["jobId"])["status"] == "cancelled"

    # B. Running thread-mode cancellation propagates QUANT_JOB_CANCELLED
    run_started = threading.Event()
    run_exited = threading.Event()
    run_caught: list[str] = []

    def _running_thread_job(_req, token: CancelToken, _cb):
        run_started.set()
        try:
            for _ in range(300):
                token.check_cancelled()
                time.sleep(0.01)
            return {"unexpected": True}
        except QuantEngineError as exc:
            run_caught.append(exc.code)
            raise
        finally:
            run_exited.set()

    with JobManager(max_workers=1, execution_mode="thread") as t_mgr:
        jt = t_mgr.submit(SimpleNamespace(mode="factor"), _running_thread_job)
        assert run_started.wait(2.0)
        ct = t_mgr.cancel(jt["jobId"])
        assert ct["status"] == "cancelled"
        assert ct["result"] is None
        assert ct["error"] is None
        assert run_exited.wait(1.0)
        assert run_caught == [QUANT_JOB_CANCELLED]

    # C. Running subprocess-mode cancellation terminates & reaps child cleanly
    mod_name, worker_mod = _load_tmp_subprocess_worker_module(tmp_path)
    pid_file = tmp_path / "cancel_child.pid"
    try:
        with JobManager(max_workers=1, execution_mode="process", watchdog_interval_seconds=0.01) as p_mgr:
            jp = p_mgr.submit(
                SimpleNamespace(mode="factor", filePath=str(pid_file)),
                worker_mod.cancellable_sleep_worker,
            )
            deadline = time.perf_counter() + 3.0
            while time.perf_counter() < deadline and not pid_file.exists():
                time.sleep(0.01)
            assert pid_file.exists(), "Subprocess did not start in time"
            child_pid = int(pid_file.read_text(encoding="utf-8").strip())
            assert child_pid != os.getpid()

            cp = p_mgr.cancel(jp["jobId"])
            assert cp["status"] == "cancelled"
            assert cp["result"] is None
            assert cp["error"] is None
            assert p_mgr.stats()["activeSubprocessCount"] == 0
            _assert_pid_dead_and_reaped(child_pid)
    finally:
        sys.modules.pop(mod_name, None)


def test_f05_result_ttl_expiration_capacity_eviction_and_env_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """F-05 Test 5: TTL expiration (404 + evictedExpiredCount), capacity cap (max_retained_jobs=3), env vars & HTTP process mode."""
    # A. Direct JobManager TTL expiration
    with JobManager(
        max_workers=2,
        result_ttl_seconds=0.1,
        max_retained_jobs=16,
        execution_mode="thread",
        watchdog_interval_seconds=0.02,
    ) as ttl_mgr:
        j = ttl_mgr.submit(SimpleNamespace(mode="backtest"), lambda _r, _t, _c: {"value": 42})
        done = _wait_manager_terminal(ttl_mgr, j["jobId"])
        assert done["status"] == "completed"
        assert done["result"] == {"value": 42}

        time.sleep(0.16)
        with pytest.raises(QuantEngineError) as exc_exp:
            ttl_mgr.get(j["jobId"])
        assert exc_exp.value.status_code == 404
        assert exc_exp.value.code == QUANT_JOB_NOT_FOUND
        st_ttl = ttl_mgr.stats()
        assert st_ttl["evictedExpiredCount"] >= 1
        assert st_ttl["totalStoredJobs"] == 0

    # B. HTTP TestClient TTL expiration -> 404 / QUANT_JOB_NOT_FOUND
    csv_path = _write_single_asset_csv(tmp_path / "ttl_bt.csv", n=60)
    ttl_app = create_app(
        token="ttl-tok",
        result_ttl_seconds=0.1,
        execution_mode="thread",
        watchdog_interval_seconds=0.02,
    )
    ttl_headers = {"Authorization": "Bearer ttl-tok"}
    with TestClient(ttl_app) as client:
        sub = client.post(
            "/v2/quant/jobs",
            headers=ttl_headers,
            json={"mode": "backtest", "source": {"kind": "file", "filePath": str(csv_path)}},
        )
        assert sub.status_code == 202
        jid = sub.json()["jobId"]
        assert _poll_job(client, ttl_headers, jid, timeout_s=5.0)["status"] == "completed"
        time.sleep(0.16)
        expired_resp = client.get(f"/v2/quant/jobs/{jid}", headers=ttl_headers)
        assert expired_resp.status_code == 404
        assert expired_resp.json()["error"]["code"] == QUANT_JOB_NOT_FOUND

    # C. Capacity eviction: max_retained_jobs=3 with 6 completed jobs retains only newest 3
    with JobManager(
        max_workers=1,
        result_ttl_seconds=600.0,
        max_retained_jobs=3,
        execution_mode="thread",
    ) as cap_mgr:
        job_ids: list[str] = []
        for idx in range(6):
            sub = cap_mgr.submit(
                SimpleNamespace(mode="backtest"),
                lambda _r, _t, _c, k=idx: {"idx": k},
            )
            done = _wait_manager_terminal(cap_mgr, sub["jobId"])
            assert done["status"] == "completed"
            job_ids.append(sub["jobId"])
            time.sleep(0.005)

        st_cap = cap_mgr.stats()
        assert st_cap["evictedCapacityCount"] == 3
        assert st_cap["totalStoredJobs"] == 3
        assert st_cap["retainedTerminalJobs"] == 3

        for old_id in job_ids[:3]:
            with pytest.raises(QuantEngineError) as exc_old:
                cap_mgr.get(old_id)
            assert exc_old.value.status_code == 404
            assert exc_old.value.code == QUANT_JOB_NOT_FOUND

        for idx, kept_id in enumerate(job_ids[3:], start=3):
            kept = cap_mgr.get(kept_id)
            assert kept["status"] == "completed"
            assert kept["result"] == {"idx": idx}

    # D. Environment variable configuration defaults + HTTP explicit execution_mode="process"
    monkeypatch.setenv("QUANT_MAX_WORKERS", "2")
    monkeypatch.setenv("QUANT_MAX_QUEUED_JOBS", "3")
    monkeypatch.setenv("QUANT_JOB_TIMEOUT_SECONDS", "15")
    monkeypatch.setenv("QUANT_MAX_JOB_MEMORY_MB", "512")
    monkeypatch.setenv("QUANT_JOB_RESULT_TTL_SECONDS", "30")
    monkeypatch.setenv("QUANT_MAX_RETAINED_JOBS", "10")
    monkeypatch.setenv("QUANT_JOB_EXECUTION_MODE", "process")

    with JobManager() as env_mgr:
        st_env = env_mgr.stats()
        assert st_env["maxWorkers"] == 2
        assert st_env["maxQueuedJobs"] == 3
        assert st_env["jobTimeoutSeconds"] == 15.0
        assert st_env["maxJobMemoryMb"] == 512.0
        assert st_env["resultTtlSeconds"] == 30.0
        assert st_env["maxRetainedJobs"] == 10
        assert st_env["executionMode"] == "process"

    proc_app = create_app(token="proc-e2e-tok", execution_mode="process")
    proc_headers = {"Authorization": "Bearer proc-e2e-tok"}
    with TestClient(proc_app) as client:
        sub_p = client.post(
            "/v2/quant/jobs",
            headers=proc_headers,
            json={"mode": "backtest", "source": {"kind": "file", "filePath": str(csv_path)}},
        )
        assert sub_p.status_code == 202
        res_p = _poll_job(client, proc_headers, sub_p.json()["jobId"], timeout_s=10.0)
        assert res_p["status"] == "completed", f"process-mode backtest failed: {res_p.get('error')}"
        assert res_p["result"]["mode"] == "backtest"
        assert proc_app.state.job_manager.stats()["activeSubprocessCount"] == 0


def test_f02_compat_v1_future_missing_open_never_rewrites_history(tmp_path: Path):
    """F-02 Regression: Setting only the final bar's open to NaN must NEVER alter historical executionMode, equity, or returns."""
    n = 80
    closes = np.array([100.0, 120.0] + [120.0] * (n - 2), dtype=np.float64)
    base_opens = closes.copy()
    broken_opens = base_opens.copy()
    broken_opens[-1] = np.nan

    def _write_panel(name: str, opens: np.ndarray) -> Path:
        p = tmp_path / f"{name}.csv"
        rows = ["date,close,open,signal"]
        for i in range(n):
            d = (dt.date(2024, 1, 1) + dt.timedelta(days=i)).isoformat()
            o_str = "" if not np.isfinite(opens[i]) else f"{opens[i]}"
            rows.append(f"{d},{closes[i]},{o_str},1")
        p.write_text("\n".join(rows) + "\n", encoding="utf-8")
        return p

    cfg = BacktestConfig(
        strategy="signal_column",
        signalColumn="signal",
        commissionBps=0.0,
        slippageBps=0.0,
        runSensitivity=False,
    )
    res_base = compat_v1.run_single_backtest(load_file_dataset(_write_panel("f02_base", base_opens)), cfg)
    res_broken = compat_v1.run_single_backtest(load_file_dataset(_write_panel("f02_broken", broken_opens)), cfg)

    assert res_base["executionPriceMode"] == "next_open"
    assert res_base["openFallbackBars"] == 0
    assert res_broken["executionPriceMode"] == "next_open_partial_fallback"
    assert res_broken["openFallbackBars"] == 1
    assert res_broken["openFallbackDates"] == [(dt.date(2024, 1, 1) + dt.timedelta(days=n - 1)).isoformat()]

    # Historical bar 1 (2024-01-02) MUST stay next_open with 1.0 equity (0% return, never rewritten to 1.2 / 20%)
    assert res_base["equitySeries"][1]["zero_friction_equity"] == 1.0
    assert res_broken["equitySeries"][1]["zero_friction_equity"] == 1.0
    assert res_broken["equitySeries"][1]["base_equity"] == 1.0
    assert res_broken["equitySeries"][1]["executionMode"] == "next_open"

    # ALL historical bars strictly before the missing-open tail bar must be 100% identical
    assert res_broken["equitySeries"][:-1] == res_base["equitySeries"][:-1]
    assert res_broken["equitySeries"][-1]["executionMode"] == "next_close_approx"
    assert res_broken["trades"] == res_base["trades"]


def test_f06a_python_contract_universe_calendar_date_validation():
    """F-06 Boundary A (Python contract): Impossible calendar dates in universe/source rejected with INVALID_QUANT_PARAMS; leap day accepted."""
    for bad_start, bad_end in [
        ("2024-02-30", "2024-03-01"),
        ("2023-02-29", "2023-03-01"),
        ("2024-04-31", "2024-05-01"),
        ("2024-13-01", "2025-01-01"),
    ]:
        with pytest.raises(QuantEngineError) as exc_flat:
            QuantJobRequest.model_validate(
                {
                    "mode": "factor",
                    "source": {
                        "kind": "universe",
                        "market": "cn_a",
                        "pool": "csi300",
                        "startDate": bad_start,
                        "endDate": bad_end,
                    },
                }
            )
        assert exc_flat.value.code == INVALID_QUANT_PARAMS

        with pytest.raises(QuantEngineError) as exc_top:
            QuantJobRequest.model_validate(
                {
                    "mode": "factor",
                    "universe": {
                        "market": "cn_a",
                        "pool": "csi300",
                        "startDate": bad_start,
                        "endDate": bad_end,
                    },
                }
            )
        assert exc_top.value.code == INVALID_QUANT_PARAMS

    # Real leap day 2024-02-29 is valid
    ok_req = QuantJobRequest.model_validate(
        {
            "mode": "factor",
            "universe": {
                "market": "cn_a",
                "pool": "csi300",
                "startDate": "2024-02-29",
                "endDate": "2024-03-05",
            },
        }
    )
    assert ok_req.resolve_source().to_universe_config().startDate == "2024-02-29"


def test_f06b_csv_invalid_calendar_date_returns_structured_400_not_500(tmp_path: Path):
    """F-06 Boundary B (CSV data rows): Impossible calendar date 2024-02-30 in CSV returns structured 400 INVALID_QUANT_FILE, never 500."""
    bad_two_row_csv = tmp_path / "bad_date_2rows.csv"
    bad_two_row_csv.write_text("date,close\n2024-02-30,100\n2024-03-01,101\n", encoding="utf-8")

    bad_multi_row_csv = tmp_path / "bad_date_multi.csv"
    bad_multi_row_csv.write_text(
        "date,close\n2024-02-27,100\n2024-02-28,101\n2024-02-29,102\n2024-02-30,103\n2024-03-01,104\n",
        encoding="utf-8",
    )

    bad_nonleap_csv = tmp_path / "bad_nonleap.csv"
    bad_nonleap_csv.write_text("date,close\n2023-02-28,100\n2023-02-29,101\n2023-03-01,102\n", encoding="utf-8")

    valid_leap_csv = tmp_path / "valid_leap.csv"
    valid_leap_csv.write_text("date,close\n2024-02-28,100\n2024-02-29,101\n2024-03-01,102\n", encoding="utf-8")

    app = create_app(token="f06b-tok", max_workers=1)
    headers = {"Authorization": "Bearer f06b-tok"}
    with TestClient(app, raise_server_exceptions=False) as client:
        for csv_file, expected_bad in [
            (bad_two_row_csv, "2024-02-30"),
            (bad_multi_row_csv, "2024-02-30"),
            (bad_nonleap_csv, "2023-02-29"),
        ]:
            resp = client.post("/v2/quant/profile", headers=headers, json={"filePath": str(csv_file)})
            assert resp.status_code == 400, f"Expected 400 for {csv_file.name}, got {resp.status_code}: {resp.text}"
            body = resp.json()
            assert body["ok"] is False
            assert body["error"]["code"] == INVALID_QUANT_FILE
            assert expected_bad in body["error"]["details"]["invalidSamples"]

        ok_resp = client.post("/v2/quant/profile", headers=headers, json={"filePath": str(valid_leap_csv)})
        assert ok_resp.status_code == 200
        assert ok_resp.json()["profile"]["dateRange"]["uniqueDates"] == 3


def test_f07_compat_v1_constant_price_no_assertion_error_and_deterministic_fallback(tmp_path: Path):
    """F-07 Regression: Constant-price series completes cleanly without internal AssertionError across strategies and HTTP jobs."""
    flat_csv = tmp_path / "flat_prices.csv"
    rows = ["date,close,open"]
    for t in range(80):
        d = (dt.date(2024, 1, 1) + dt.timedelta(days=t)).isoformat()
        rows.append(f"{d},100,100")
    flat_csv.write_text("\n".join(rows) + "\n", encoding="utf-8")

    # 1. Direct engine check across all template strategies + 3-run determinism
    ds = load_file_dataset(flat_csv)
    for strat in ("ma_cross", "momentum", "mean_reversion", "vol_target"):
        runs = [
            compat_v1.run_single_backtest(ds, BacktestConfig(strategy=strat, runSensitivity=True))
            for _ in range(3)
        ]
        assert runs[0] == runs[1] == runs[2]
        assert len(runs[0]["walkForwardWindows"]) >= 1
        assert all(w["selectionFallback"] == "no_valid_train_sharpe" for w in runs[0]["walkForwardWindows"])
        assert all(w["trainSharpe"] is None for w in runs[0]["walkForwardWindows"])
        assert runs[0]["frictionTiers"]["base_friction"]["totalReturn"] == 0.0
        assert any("无有效" in w for w in runs[0]["warnings"])

    # 2. Public HTTP async job check (reproduces review report F-07 exact payload)
    app = create_app(token="f07-tok", max_workers=1)
    headers = {"Authorization": "Bearer f07-tok"}
    with TestClient(app, raise_server_exceptions=False) as client:
        sub = client.post(
            "/v2/quant/jobs",
            headers=headers,
            json={"filePath": str(flat_csv), "mode": "backtest", "backtest": {"strategy": "ma_cross", "runSensitivity": False}},
        )
        assert sub.status_code == 202
        term = _poll_job(client, headers, sub.json()["jobId"], timeout_s=10.0)
        assert term["status"] == "completed", f"Constant-price job failed unexpectedly: {term.get('error')}"
        assert term["error"] is None
        bt = term["result"]["backtest"]
        assert bt["frictionTiers"]["base_friction"]["totalReturn"] == 0.0
        assert all(w["selectionFallback"] == "no_valid_train_sharpe" for w in bt["walkForwardWindows"])
