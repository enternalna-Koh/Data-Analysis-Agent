"""V2-AC-7 adversarial end-to-end tests for experiment registry, 5-veto red-team critic, and post-close paper ledger.

Uses real DuckDB, real Polars, real LakeStore, and real FastAPI TestClient under tmp_path (zero mocks, zero repo pollution).
"""

from __future__ import annotations

import datetime as dt
import json
import math
import time
from pathlib import Path
from typing import Any

import duckdb
import numpy as np
import pytest
from fastapi.testclient import TestClient

from quant_engine.app import create_app
from quant_engine.errors import (
    INVALID_QUANT_PARAMS,
    QUANT_CRITIC_REJECTED,
    QUANT_LAKE_UNAVAILABLE,
    UNAUTHORIZED,
    QuantEngineError,
)
from quant_engine.jobs import dispatch_builtin_job
from quant_engine.lake.cn_sync import sync_cn
from quant_engine.lake.store import LakeStore
from quant_engine.paper import ledger as paper_ledger_mod
from quant_engine.registry.experiments import (
    ExperimentRegistry,
    compute_config_fingerprint,
)
from quant_engine.schemas import QuantJobRequest

AUTH_TOKEN = "ac7-sprint3-secret-token"
AUTH_HEADERS = {"Authorization": f"Bearer {AUTH_TOKEN}"}
PROJECT_A = "p_a1b2c3d4e5f6a1b2c3d4e5f6"
PROJECT_B = "p_f6e5d4c3b2a1f6e5d4c3b2a1"


def _business_dates(start: str, count: int) -> list[str]:
    cur = dt.date.fromisoformat(start)
    out: list[str] = []
    while len(out) < count:
        if cur.weekday() < 5:
            out.append(cur.isoformat())
        cur += dt.timedelta(days=1)
    return out


def _poll_job(
    client: TestClient,
    job_id: str,
    timeout_s: float = 45.0,
    *,
    project_id: str | None = PROJECT_A,
) -> dict[str, Any]:
    deadline = time.monotonic() + timeout_s
    last: dict[str, Any] = {}
    params = {"projectId": project_id} if project_id is not None else None
    while time.monotonic() < deadline:
        resp = client.get(f"/v2/quant/jobs/{job_id}", headers=AUTH_HEADERS, params=params)
        assert resp.status_code == 200, resp.text
        last = resp.json()
        if last["status"] in {"completed", "failed", "cancelled"}:
            return last
        time.sleep(0.02)
    raise AssertionError(f"Job {job_id} did not finish within {timeout_s}s: {last}")


def _seed_factor_lake(tmp_path: Path) -> tuple[LakeStore, list[str]]:
    """Seed a real CN equity LakeStore panel with a moderate, noisy predictive factor so 0 < DSR < 1."""
    dates = _business_dates("2024-01-02", 95)
    rng = np.random.default_rng(20260303)
    n_syms = 12
    symbols = [f"{600001 + i:06d}.SH" for i in range(n_syms)]
    industries = ["Tech", "Finance", "Consumer", "Health"]

    daily: list[dict[str, Any]] = []
    members: list[dict[str, Any]] = []
    financial: list[dict[str, Any]] = []

    # Generate cross-sectional factor values and next-day returns with modest signal-to-noise
    # so long-short Sharpe is realistically positive (~1.2-2.2) and DSR responds sensitively to trialsCount=1->2->3.
    factor_mat = rng.normal(0.0, 1.0, size=(len(dates), n_syms))
    prices = np.full(n_syms, 12.0, dtype=np.float64)

    for i, sym in enumerate(symbols):
        members.append({"index_code": "000300.SH", "symbol": sym, "in_date": "2020-01-01", "out_date": None})
        financial.append(
            {
                "symbol": sym,
                "report_period": "2023-09-30",
                "ann_date": "2023-10-28",
                "roe_ttm": 0.08 + 0.01 * i,
                "ep_ttm": 0.04 + 0.002 * i,
                "bp": 0.50 + 0.03 * i,
            }
        )

    for t, d in enumerate(dates):
        for i, sym in enumerate(symbols):
            prev_close = float(prices[i])
            if t == 0:
                ret = 0.0
            else:
                # Causal signal from t-1 predicts return at t, mixed with realistic daily volatility
                sig_prev = float(factor_mat[t - 1, i])
                ret = 0.00055 * sig_prev + float(rng.normal(0.0, 0.014))
                ret = max(-0.085, min(0.085, ret))
            close = max(2.0, prev_close * (1.0 + ret))
            open_p = prev_close * (1.0 + 0.25 * ret)
            high_p = max(open_p, close) * 1.01
            low_p = min(open_p, close) * 0.99
            daily.append(
                {
                    "date": d,
                    "symbol": sym,
                    "open": round(open_p, 4),
                    "high": round(high_p, 4),
                    "low": round(low_p, 4),
                    "close": round(close, 4),
                    "adj_factor": 1.0,
                    "pre_close": round(prev_close, 4),
                    "limit_up": round(prev_close * 1.10, 4),
                    "limit_down": round(prev_close * 0.90, 4),
                    "is_suspended": False,
                    "is_st": False,
                    "list_days": 500 + t,
                    "float_mv": float((i + 1) * 2e9),
                    "industry_sw1": industries[i % len(industries)],
                    "adv_20": 1.5e8,
                    "alpha_sig": round(float(factor_mat[t, i]), 6),
                }
            )
            prices[i] = close

    store = LakeStore(tmp_path)
    sync_cn(
        {
            "market": "cn_a",
            "pool": "csi300",
            "startDate": dates[0],
            "endDate": dates[-1],
        },
        store=store,
        fetcher=lambda _: {
            "cn_equity_daily": daily,
            "cn_index_members": members,
            "cn_financial_pit": financial,
        },
    )
    return store, dates


def _steady_good_returns(n: int = 80, seed: int = 77) -> tuple[list[float], list[str]]:
    """Generate steady, well-diversified daily returns that pass Top-5% concentration cleanly."""
    rng = np.random.default_rng(seed)
    rets = (0.0022 + rng.normal(0.0, 0.0045, size=n)).tolist()
    dates = _business_dates("2024-01-02", n)
    return [round(float(x), 8) for x in rets], dates


def _correlated_returns(base: list[float], target_corr: float = 0.92, seed: int = 99) -> list[float]:
    """Construct a return series with exact sample Pearson correlation == target_corr against `base`."""
    x = np.asarray(base, dtype=np.float64)
    xc = x - np.mean(x)
    rng = np.random.default_rng(seed)
    z = rng.normal(0.0, 1.0, size=x.size)
    zc = z - np.mean(z)
    # Orthogonalize noise against xc
    proj = (np.dot(zc, xc) / np.dot(xc, xc)) * xc
    orth = zc - proj
    orth = orth / np.linalg.norm(orth)
    unit_x = xc / np.linalg.norm(xc)
    y = target_corr * unit_x + math.sqrt(1.0 - target_corr**2) * orth
    scaled = np.mean(x) + y * np.std(x, ddof=0) * math.sqrt(x.size)
    return [round(float(v), 8) for v in scaled.tolist()]


@pytest.fixture(autouse=True)
def _isolate_lake_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("QUANT_LAKE_DIR", str(tmp_path))
    monkeypatch.setenv("QUANT_LAKE_ROOT", str(tmp_path))


def test_ac7_auto_registry_monotonic_trials_dsr_decay_idempotency_and_subprocess_auto(tmp_path: Path):
    """V2-AC-7 + V2-AC-2 + G-07:
    1) 3 distinct factor jobs auto-register in experiments.duckdb with trialsCount 1 -> 2 -> 3 and strictly decaying DSR.
    2) Exact repeat of job #1 reuses experimentId & trialsCount=1 with 100% byte-identical job result.
    3) Subprocess `auto` mode writes to experiments.duckdb and serves live redTeamReview on GET /v2/quant/jobs/{id}.
    """
    _, dates = _seed_factor_lake(tmp_path)
    universe = {
        "market": "cn_a",
        "pool": "csi300",
        "startDate": dates[0],
        "endDate": dates[-1],
    }

    app_thread = create_app(token=AUTH_TOKEN, execution_mode="thread")
    with TestClient(app_thread) as client:
        # Lake status endpoint supports optional market echo & rejects invalid market
        st_plain = client.get("/v2/quant/lake/status", headers=AUTH_HEADERS)
        assert st_plain.status_code == 200, st_plain.text
        assert st_plain.json()["available"] is True
        assert "market" not in st_plain.json()

        st_cn = client.get("/v2/quant/lake/status?market=cn_a", headers=AUTH_HEADERS)
        assert st_cn.status_code == 200, st_cn.text
        assert st_cn.json()["market"] == "cn_a"

        st_bad = client.get("/v2/quant/lake/status?market=crypto_99", headers=AUTH_HEADERS)
        assert st_bad.status_code == 400
        assert st_bad.json()["error"]["code"] == INVALID_QUANT_PARAMS

        jobs: list[dict[str, Any]] = []
        dsr_values: list[float] = []
        sharpe_values: list[float] = []
        base_payload_1: dict[str, Any] = {}

        for idx, rolling_win in enumerate((10, 15, 20), start=1):
            payload = {
                "mode": "factor",
                "projectId": PROJECT_A,
                "hypothesis": f"测试因子 alpha_sig 稳健性假设 #{idx}",
                "source": {"kind": "universe", "universe": universe},
                "factor": {
                    "factorColumns": ["alpha_sig"],
                    "forwardHorizon": 1,
                    "quantiles": 3,
                    "rollingIcWindow": rolling_win,
                    "combineMethod": "equal",
                    "commissionBps": 0.0,
                    "slippageBps": 0.0,
                },
            }
            if idx == 1:
                base_payload_1 = payload
            sub = client.post("/v2/quant/jobs", headers=AUTH_HEADERS, json=payload)
            assert sub.status_code == 202, sub.text
            terminal = _poll_job(client, sub.json()["jobId"])
            assert terminal["status"] == "completed", terminal
            jobs.append(terminal)

            assert terminal["trialsCount"] == idx
            assert terminal["result"]["trialsCount"] == idx
            assert terminal["experimentId"] == terminal["result"]["experimentId"]
            assert terminal["criticPrecheck"] == terminal["result"]["criticPrecheck"]
            assert terminal["redTeamReview"]["status"] == "pending_review"
            assert terminal["redTeamReview"]["reviewStatus"] == "pending"
            assert terminal["redTeamReview"]["trialsCount"] == idx
            assert "redTeamReview" not in terminal["result"]
            assert "createdAt" not in terminal["result"]

            fac_res = terminal["result"]["factor"]
            assert fac_res["multipleTesting"]["trialsCount"] == idx
            f0 = fac_res["factors"][0]
            assert f0["trialsCount"] == idx
            assert f0["dsr"] is not None
            dsr_values.append(float(f0["dsr"]))
            sharpe_values.append(float(f0["longShortNetSharpe"]))

        # Verify distinct experiment IDs and identical underlying Sharpe with strictly decreasing DSR
        exp_ids = [j["experimentId"] for j in jobs]
        assert len(set(exp_ids)) == 3
        assert sharpe_values[0] == sharpe_values[1] == sharpe_values[2]
        assert dsr_values[0] > dsr_values[1] > dsr_values[2], (
            f"DSR must strictly decrease as trialsCount grows 1->2->3; got {dsr_values}"
        )

        # Verify DuckDB persistence directly
        db_path = tmp_path / "registry" / "experiments.duckdb"
        assert db_path.is_file()
        with duckdb.connect(str(db_path), read_only=True) as con:
            rows = con.execute(
                "SELECT experiment_id, trials_count, hypothesis FROM experiments WHERE project_id = ? ORDER BY trials_count ASC",
                [PROJECT_A],
            ).fetchall()
        assert len(rows) == 3
        assert [r[1] for r in rows] == [1, 2, 3]
        assert rows[0][2] == "测试因子 alpha_sig 稳健性假设 #1"

        # Exact repeat of Job #1 must reuse experimentId & trialsCount=1 and stay 100% byte-identical
        sub_repeat = client.post("/v2/quant/jobs", headers=AUTH_HEADERS, json=base_payload_1)
        assert sub_repeat.status_code == 202, sub_repeat.text
        repeat_job = _poll_job(client, sub_repeat.json()["jobId"])
        assert repeat_job["status"] == "completed", repeat_job
        assert repeat_job["experimentId"] == jobs[0]["experimentId"]
        assert repeat_job["trialsCount"] == 1
        first_bytes = json.dumps(jobs[0]["result"], sort_keys=True, ensure_ascii=False)
        repeat_bytes = json.dumps(repeat_job["result"], sort_keys=True, ensure_ascii=False)
        assert first_bytes == repeat_bytes

        # Confirm DB still has exactly 3 experiments
        listed = client.post(
            "/v2/quant/experiments",
            headers=AUTH_HEADERS,
            json={"action": "list", "projectId": PROJECT_A, "market": "cn_a"},
        )
        assert listed.status_code == 200, listed.text
        assert listed.json()["count"] == 3

    # Verify `auto` (isolated killable subprocess) mode writes to experiments.duckdb and surfaces live redTeamReview
    app_auto = create_app(token=AUTH_TOKEN, execution_mode="auto")
    with TestClient(app_auto) as client_auto:
        payload_auto = {
            "mode": "factor",
            "projectId": PROJECT_A,
            "hypothesis": "子进程 auto 隔离模式自动登记验证 #4",
            "source": {"kind": "universe", "universe": universe},
            "factor": {
                "factorColumns": ["alpha_sig"],
                "forwardHorizon": 1,
                "quantiles": 3,
                "rollingIcWindow": 25,
                "combineMethod": "equal",
                "commissionBps": 0.0,
                "slippageBps": 0.0,
            },
        }
        sub_auto = client_auto.post("/v2/quant/jobs", headers=AUTH_HEADERS, json=payload_auto)
        assert sub_auto.status_code == 202, sub_auto.text
        job4_id = sub_auto.json()["jobId"]
        job4 = _poll_job(client_auto, job4_id, timeout_s=45.0)
        assert job4["status"] == "completed", job4
        assert job4["trialsCount"] == 4
        assert job4["experimentId"] not in set(exp_ids)
        assert job4["criticPrecheck"] == job4["result"]["criticPrecheck"]
        assert job4["redTeamReview"]["status"] == "pending_review"
        assert float(job4["result"]["factor"]["factors"][0]["dsr"]) < dsr_values[2]
        job4_result_bytes_before = json.dumps(job4["result"], sort_keys=True, ensure_ascii=False)

        # Record a red-team review and verify GET /v2/quant/jobs/{id} reflects updated redTeamReview without mutating result bytes
        rev = client_auto.post(
            "/v2/quant/experiments",
            headers=AUTH_HEADERS,
            json={
                "action": "record_review",
                "projectId": PROJECT_A,
                "experimentId": job4["experimentId"],
                "verdict": "rejected",
                "reviewNotes": "子进程实验红队审查打回：多重检验后 DSR 衰减明显。",
            },
        )
        assert rev.status_code == 200, rev.text
        assert rev.json()["reviewStatus"] == "rejected"

        job4_after = client_auto.get(
            f"/v2/quant/jobs/{job4_id}",
            headers=AUTH_HEADERS,
            params={"projectId": PROJECT_A},
        ).json()
        assert job4_after["redTeamReview"]["status"] == "rejected"
        assert job4_after["redTeamReview"]["verdict"] == "rejected"
        assert "DSR" in job4_after["redTeamReview"]["reviewNotes"]
        assert json.dumps(job4_after["result"], sort_keys=True, ensure_ascii=False) == job4_result_bytes_before


def test_ac7_five_veto_red_team_adversarial_and_backend_hard_blocks(tmp_path: Path):
    """Adversarial verification of all 5 red-team hard veto rules, 409 backend rejection of approved,
    paper promote blocking on pending/rejected, waived notes requirement, and clean strategy approval."""
    registry = ExperimentRegistry(root=tmp_path)
    good_rets, good_dates = _steady_good_returns(n=80, seed=77)
    clean_metrics = {
        "cagr": 0.24,
        "sharpe": 1.85,
        "annVol": 0.11,
        "maxDrawdown": -0.09,
        "zeroFrictionSharpe": 2.05,
        "stress2xSharpe": 1.45,
        "capacityTiers": [
            {"capital": 1e6, "sharpe": 1.75},
            {"capital": 1e7, "sharpe": 1.42},
            {"capital": 1e8, "sharpe": 0.95},
        ],
        "filledTradeCount": 180,
        "blockedBuyCount": 5,
        "lockedSellCount": 4,
        "2022_rate_hike_drawdown": -0.14,
    }

    def _reg(
        tag: str,
        *,
        market: str = "cn_a",
        mode: str = "cn_portfolio_backtest",
        daily_returns: list[float],
        daily_dates: list[str],
        oos_metrics: dict[str, Any],
        dsr: float | None = 0.95,
        pbo: float | None = 0.15,
        t_stat: float | None = 3.25,
    ) -> dict[str, Any]:
        cfg = {"tag": tag, "market": market, "mode": mode}
        return registry.register_experiment(
            project_id=PROJECT_A,
            market=market,
            mode=mode,
            config=cfg,
            config_fingerprint=compute_config_fingerprint(mode, cfg),
            data_fingerprint=f"data_fp_{tag}",
            oos_metrics=oos_metrics,
            daily_returns=daily_returns,
            daily_dates=daily_dates,
            hypothesis=f"Adversarial case {tag}",
            dsr=dsr,
            pbo=pbo,
            t_stat_newey_west=t_stat,
        )

    # Baseline clean strategy (passes all 5 rules)
    exp_good = _reg(
        "clean_good",
        daily_returns=good_rets,
        daily_dates=good_dates,
        oos_metrics=clean_metrics,
    )
    assert exp_good["criticPrecheck"]["passed"] is True
    assert exp_good["criticPrecheck"]["triggeredRules"] == []

    app = create_app(token=AUTH_TOKEN, execution_mode="thread")
    with TestClient(app) as client:
        # Promoting a pending experiment is strictly blocked with 409 QUANT_CRITIC_REJECTED
        promo_pending = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "promote", "projectId": PROJECT_A, "experimentId": exp_good["experimentId"]},
        )
        assert promo_pending.status_code == 409, promo_pending.text
        assert promo_pending.json()["error"]["code"] == QUANT_CRITIC_REJECTED

        # Clean strategy passing all 5 checks can be approved cleanly
        approve_good = client.post(
            "/v2/quant/experiments",
            headers=AUTH_HEADERS,
            json={
                "action": "record_review",
                "projectId": PROJECT_A,
                "experimentId": exp_good["experimentId"],
                "verdict": "approved",
                "reviewNotes": "全部 5 项红队硬红线核验通过，批准晋升模拟盘观察。",
            },
        )
        assert approve_good.status_code == 200, approve_good.text
        assert approve_good.json()["reviewStatus"] == "approved"
        assert approve_good.json()["triggeredRules"] == []
        assert approve_good.json()["redTeamReview"]["status"] == "approved"

        # Counterexample 1: Top-5% return concentration (dropping best 3/60 days flips cumulative return negative)
        conc_rets = [-0.0025] * 57 + [0.11, 0.10, 0.095]
        conc_dates = _business_dates("2024-01-02", 60)
        exp_r1 = _reg(
            "veto_1_top5pct",
            daily_returns=conc_rets,
            daily_dates=conc_dates,
            oos_metrics=clean_metrics,
        )
        assert "top5pct_return_concentration" in exp_r1["criticPrecheck"]["triggeredRules"]
        assert exp_r1["criticPrecheck"]["checks"]["top5pct_return_concentration"]["fullTotalReturn"] > 0
        assert exp_r1["criticPrecheck"]["checks"]["top5pct_return_concentration"]["remainingTotalReturn"] < 0

        # Counterexample 2: Statistical multiple testing (|t_nw| < 2.0, DSR < 0.85, PBO = 0.72 > 0.50)
        r2_rets, r2_dates = _steady_good_returns(n=80, seed=102)
        exp_r2 = _reg(
            "veto_2_stat",
            daily_returns=r2_rets,
            daily_dates=r2_dates,
            oos_metrics=clean_metrics,
            dsr=0.42,
            pbo=0.72,
            t_stat=1.18,
        )
        assert "statistical_multiple_testing" in exp_r2["criticPrecheck"]["triggeredRules"]
        assert len(exp_r2["criticPrecheck"]["checks"]["statistical_multiple_testing"]["reasons"]) == 3

        # Counterexample 3a: 2x friction net Sharpe collapse
        r3a_rets, r3a_dates = _steady_good_returns(n=80, seed=103)
        exp_r3a = _reg(
            "veto_3a_friction_2x",
            daily_returns=r3a_rets,
            daily_dates=r3a_dates,
            oos_metrics={**clean_metrics, "zeroFrictionSharpe": 1.60, "stress2xSharpe": -0.15},
        )
        assert "friction_and_liquidity_capacity" in exp_r3a["criticPrecheck"]["triggeredRules"]

        # Counterexample 3b: 10M capacity tier net Sharpe collapse
        r3b_rets, r3b_dates = _steady_good_returns(n=80, seed=104)
        exp_r3b = _reg(
            "veto_3b_capacity_10m",
            daily_returns=r3b_rets,
            daily_dates=r3b_dates,
            oos_metrics={
                **clean_metrics,
                "capacityTiers": [
                    {"capital": 1e6, "sharpe": 1.45},
                    {"capital": 1e7, "sharpe": -0.08},
                ],
            },
        )
        assert "friction_and_liquidity_capacity" in exp_r3b["criticPrecheck"]["triggeredRules"]

        # Counterexample 3c: Limit-up / limit-down / suspension blocked rate > 30% (35 / 95 = 36.84%)
        r3c_rets, r3c_dates = _steady_good_returns(n=80, seed=105)
        exp_r3c = _reg(
            "veto_3c_blocked_rate",
            daily_returns=r3c_rets,
            daily_dates=r3c_dates,
            oos_metrics={
                **clean_metrics,
                "filledTradeCount": 60,
                "blockedBuyCount": 20,
                "lockedSellCount": 15,
            },
        )
        assert "friction_and_liquidity_capacity" in exp_r3c["criticPrecheck"]["triggeredRules"]
        assert exp_r3c["criticPrecheck"]["checks"]["friction_and_liquidity_capacity"]["blockedRate"] > 0.30

        # Counterexample 4: 2022 rate-hike crisis drawdown -0.35 breaching default -0.25 tolerance (US ETF portfolio)
        r4_rets, r4_dates = _steady_good_returns(n=80, seed=106)
        exp_r4 = _reg(
            "veto_4_crisis_2022",
            market="us_etf",
            mode="portfolio",
            daily_returns=r4_rets,
            daily_dates=r4_dates,
            oos_metrics={
                **clean_metrics,
                "2022_rate_hike_drawdown": -0.35,
                "stressScenarios": {
                    "2022_rate_hike_drawdown": {
                        "methods": {"risk_parity": {"maxDrawdown": -0.35}},
                    }
                },
            },
        )
        assert "tail_and_crisis_drawdown" in exp_r4["criticPrecheck"]["triggeredRules"]
        assert exp_r4["criticPrecheck"]["checks"]["tail_and_crisis_drawdown"]["worstDrawdown"] == -0.35

        # Counterexample 5: Return series Pearson correlation = 0.92 (> 0.85) against approved baseline exp_good
        dup_rets = _correlated_returns(good_rets, target_corr=0.92, seed=107)
        exp_r5 = _reg(
            "veto_5_duplicate_corr",
            daily_returns=dup_rets,
            daily_dates=good_dates,
            oos_metrics=clean_metrics,
        )
        assert "duplicate_return_correlation" in exp_r5["criticPrecheck"]["triggeredRules"]
        r5_corr = exp_r5["criticPrecheck"]["checks"]["duplicate_return_correlation"]["maxCorrelation"]
        assert r5_corr is not None and 0.90 <= r5_corr <= 0.94

        # Verify check_duplicate HTTP endpoint detects 0.92 correlation accurately
        dup_resp = client.post(
            "/v2/quant/experiments",
            headers=AUTH_HEADERS,
            json={
                "action": "check_duplicate",
                "projectId": PROJECT_A,
                "market": "cn_a",
                "experimentId": exp_r5["experimentId"],
                "dailyReturns": dup_rets,
            },
        )
        assert dup_resp.status_code == 200, dup_resp.text
        dup_body = dup_resp.json()
        assert dup_body["isDuplicate"] is True
        assert dup_body["matchedExperimentId"] == exp_good["experimentId"]
        assert 0.90 <= dup_body["maxCorrelation"] <= 0.94

        # Backend hard block: EVERY single counterexample MUST be rejected with 409 QUANT_CRITIC_REJECTED
        # when trying to submit verdict="approved", and DB reviewStatus MUST remain "pending"!
        veto_cases = [
            (exp_r1["experimentId"], "top5pct_return_concentration"),
            (exp_r2["experimentId"], "statistical_multiple_testing"),
            (exp_r3a["experimentId"], "friction_and_liquidity_capacity"),
            (exp_r3b["experimentId"], "friction_and_liquidity_capacity"),
            (exp_r3c["experimentId"], "friction_and_liquidity_capacity"),
            (exp_r4["experimentId"], "tail_and_crisis_drawdown"),
            (exp_r5["experimentId"], "duplicate_return_correlation"),
        ]
        for eid, expected_rule in veto_cases:
            force_approve = client.post(
                "/v2/quant/experiments",
                headers=AUTH_HEADERS,
                json={
                    "action": "record_review",
                    "projectId": PROJECT_A,
                    "experimentId": eid,
                    "verdict": "approved",
                    "reviewNotes": "尝试绕过红队硬红线强制通过",
                },
            )
            assert force_approve.status_code == 409, (eid, expected_rule, force_approve.text)
            err = force_approve.json()["error"]
            assert err["code"] == QUANT_CRITIC_REJECTED
            assert expected_rule in err["details"]["triggeredRules"]

            # Confirm DB never mutated to approved
            fetched = client.post(
                "/v2/quant/experiments",
                headers=AUTH_HEADERS,
                json={"action": "get", "projectId": PROJECT_A, "experimentId": eid},
            )
            assert fetched.status_code == 200
            assert fetched.json()["reviewStatus"] == "pending"

        # Rejecting counterexample 1 persists rejected and still blocks paper promote with 409
        rej = client.post(
            "/v2/quant/experiments",
            headers=AUTH_HEADERS,
            json={
                "action": "record_review",
                "projectId": PROJECT_A,
                "experimentId": exp_r1["experimentId"],
                "verdict": "rejected",
                "reviewNotes": "Top 5% 交易日收益集中度超限，打回重写。",
            },
        )
        assert rej.status_code == 200, rej.text
        assert rej.json()["reviewStatus"] == "rejected"
        assert "top5pct_return_concentration" in rej.json()["triggeredRules"]

        promo_rejected = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "promote", "projectId": PROJECT_A, "experimentId": exp_r1["experimentId"]},
        )
        assert promo_rejected.status_code == 409, promo_rejected.text
        assert promo_rejected.json()["error"]["code"] == QUANT_CRITIC_REJECTED

        # Waived requires non-empty reviewNotes (whitespace-only -> 400); valid waiver persists and allows promote
        waive_blank = client.post(
            "/v2/quant/experiments",
            headers=AUTH_HEADERS,
            json={
                "action": "record_review",
                "projectId": PROJECT_A,
                "experimentId": exp_r4["experimentId"],
                "verdict": "waived",
                "reviewNotes": "   ",
            },
        )
        assert waive_blank.status_code == 400
        assert waive_blank.json()["error"]["code"] == INVALID_QUANT_PARAMS

        waive_ok = client.post(
            "/v2/quant/experiments",
            headers=AUTH_HEADERS,
            json={
                "action": "record_review",
                "projectId": PROJECT_A,
                "experimentId": exp_r4["experimentId"],
                "verdict": "waived",
                "reviewNotes": "研究观察仓特批豁免：接受 2022 利率冲击回撤 -35% 以监控纯观察信号并设置滚动 20 日止损预警。",
                "waiver": {
                    "waivedRules": ["tail_and_crisis_drawdown"],
                    "riskJustification": "接受 2022 利率冲击回撤 -35%，该策略仅用于研究观察仓跟踪宏观利率敏感度，禁止实盘下单。",
                    "acceptedBy": "quant-risk-owner",
                    "basis": "2026-12-17 投研例会风险签收单 #R-001，设置 -10% 模拟盘观察停机线。",
                    "expiresAt": (dt.date.today() + dt.timedelta(days=90)).isoformat(),
                    "ruleExplanations": {
                        "tail_and_crisis_drawdown": "2022 股债双杀属极端加息周期，本模拟盘仅作纯观察基线，接受该历史回撤并绑定 20 日滚动夏普衰减监控。",
                    },
                },
            },
        )
        assert waive_ok.status_code == 200, waive_ok.text
        assert waive_ok.json()["reviewStatus"] == "waived"
        assert waive_ok.json()["waiver"]["acceptedBy"] == "quant-risk-owner"
        assert "tail_and_crisis_drawdown" in waive_ok.json()["triggeredRules"]

        promo_waived = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "promote", "projectId": PROJECT_A, "experimentId": exp_r4["experimentId"]},
        )
        assert promo_waived.status_code == 200, promo_waived.text
        assert promo_waived.json()["liveTradingEnabled"] is False

        # Custom drawdownTolerance=-0.40 allows an experiment with -0.35 drawdown when default -0.25 blocks it
        r4b_rets, r4b_dates = _steady_good_returns(n=80, seed=108)
        exp_r4b = _reg(
            "veto_4b_custom_tol",
            market="us_etf",
            mode="portfolio",
            daily_returns=r4b_rets,
            daily_dates=r4b_dates,
            oos_metrics={**clean_metrics, "2022_rate_hike_drawdown": -0.35},
        )
        blocked_default = client.post(
            "/v2/quant/experiments",
            headers=AUTH_HEADERS,
            json={
                "action": "record_review",
                "projectId": PROJECT_A,
                "experimentId": exp_r4b["experimentId"],
                "verdict": "approved",
                "reviewNotes": "默认容忍线应拦截",
            },
        )
        assert blocked_default.status_code == 409
        assert "tail_and_crisis_drawdown" in blocked_default.json()["error"]["details"]["triggeredRules"]

        allowed_custom = client.post(
            "/v2/quant/experiments",
            headers=AUTH_HEADERS,
            json={
                "action": "record_review",
                "projectId": PROJECT_A,
                "experimentId": exp_r4b["experimentId"],
                "verdict": "approved",
                "reviewNotes": "显式设定回撤容忍线 -40% 后核验通过。",
                "drawdownTolerance": -0.40,
            },
        )
        assert allowed_custom.status_code == 200, allowed_custom.text
        assert allowed_custom.json()["reviewStatus"] == "approved"


def test_ac7_auth_schema_guards_and_cross_project_isolation(tmp_path: Path):
    """Verify 401 Bearer auth enforcement, strict Pydantic schema validation, and 403/404 cross-project isolation."""
    registry = ExperimentRegistry(root=tmp_path)
    good_rets, good_dates = _steady_good_returns(n=60, seed=42)
    exp_a = registry.register_experiment(
        project_id=PROJECT_A,
        market="cn_a",
        mode="cn_portfolio_backtest",
        config={"tag": "iso_a", "topK": 2},
        config_fingerprint=compute_config_fingerprint("cn_portfolio_backtest", {"tag": "iso_a", "topK": 2}),
        data_fingerprint="data_fp_iso_a",
        oos_metrics={"sharpe": 1.6, "maxDrawdown": -0.08, "stress2xSharpe": 1.2, "capacity10mSharpe": 1.1},
        daily_returns=good_rets,
        daily_dates=good_dates,
        dsr=0.96,
        pbo=0.12,
        t_stat_newey_west=3.4,
    )
    registry.record_review(
        PROJECT_A,
        exp_a["experimentId"],
        verdict="approved",
        review_notes="Isolation test approval.",
    )

    app = create_app(token=AUTH_TOKEN, execution_mode="thread")
    with TestClient(app) as client:
        # 1. Bearer auth enforcement (401 UNAUTHORIZED) on all new endpoints
        protected = [
            ("POST", "/v2/quant/experiments", {"action": "list", "projectId": PROJECT_A}),
            ("POST", "/v2/quant/paper", {"action": "promote", "projectId": PROJECT_A, "experimentId": exp_a["experimentId"]}),
            ("GET", "/v2/quant/lake/status?market=cn_a", None),
        ]
        for method, path, body in protected:
            for hdrs in ({}, {"Authorization": "Bearer wrong-token"}, {"Authorization": "Basic abc"}):
                r = client.request(method, path, headers=hdrs, json=body)
                assert r.status_code == 401, (method, path, hdrs, r.text)
                assert r.json()["error"]["code"] == UNAUTHORIZED

        # 2. Strict schema guards (400 INVALID_QUANT_PARAMS)
        bad_experiment_payloads = [
            {"action": "list", "projectId": PROJECT_A, "unknownExtra": 1},
            {"action": "get", "projectId": PROJECT_A},
            {"action": "record_review", "projectId": PROJECT_A, "experimentId": exp_a["experimentId"], "verdict": "approved"},
            {"action": "check_duplicate", "projectId": PROJECT_A, "dailyReturns": [0.01] * 5},
            {"action": "check_duplicate", "projectId": PROJECT_A, "dailyReturns": [6.5] + [0.01] * 12},
        ]
        for bad in bad_experiment_payloads:
            r = client.post("/v2/quant/experiments", headers=AUTH_HEADERS, json=bad)
            assert r.status_code == 400, (bad, r.text)
            assert r.json()["error"]["code"] == INVALID_QUANT_PARAMS

        bad_paper_payloads = [
            {"action": "promote", "projectId": PROJECT_A, "extraField": True},
            {"action": "promote", "projectId": PROJECT_A},
            {"action": "status", "projectId": PROJECT_A},
            {"action": "update", "projectId": PROJECT_A, "portfolioId": "pf_123"},
            {"action": "update", "projectId": PROJECT_A, "portfolioId": "pf_123", "asOfDate": "2024-02-30"},
        ]
        for bad in bad_paper_payloads:
            r = client.post("/v2/quant/paper", headers=AUTH_HEADERS, json=bad)
            assert r.status_code == 400, (bad, r.text)
            assert r.json()["error"]["code"] == INVALID_QUANT_PARAMS

        # 3. Promote under project A, then test strict cross-project isolation from project B
        promo_a = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "promote", "projectId": PROJECT_A, "experimentId": exp_a["experimentId"]},
        )
        assert promo_a.status_code == 200, promo_a.text
        pf_id_a = promo_a.json()["portfolioId"]

        # project_b cannot see, get, duplicate-match, or review project_a's experiment
        list_b = client.post("/v2/quant/experiments", headers=AUTH_HEADERS, json={"action": "list", "projectId": PROJECT_B})
        assert list_b.status_code == 200 and list_b.json()["count"] == 0

        dup_b = client.post(
            "/v2/quant/experiments",
            headers=AUTH_HEADERS,
            json={"action": "check_duplicate", "projectId": PROJECT_B, "dailyReturns": good_rets},
        )
        assert dup_b.status_code == 200
        assert dup_b.json()["isDuplicate"] is False
        assert dup_b.json()["comparedCount"] == 0

        get_b = client.post(
            "/v2/quant/experiments",
            headers=AUTH_HEADERS,
            json={"action": "get", "projectId": PROJECT_B, "experimentId": exp_a["experimentId"]},
        )
        assert get_b.status_code == 403 and get_b.json()["error"]["code"] == QUANT_CRITIC_REJECTED

        rev_b = client.post(
            "/v2/quant/experiments",
            headers=AUTH_HEADERS,
            json={
                "action": "record_review",
                "projectId": PROJECT_B,
                "experimentId": exp_a["experimentId"],
                "verdict": "rejected",
                "reviewNotes": "cross-project tampering attempt",
            },
        )
        assert rev_b.status_code == 403 and rev_b.json()["error"]["code"] == QUANT_CRITIC_REJECTED

        missing_exp = client.post(
            "/v2/quant/experiments",
            headers=AUTH_HEADERS,
            json={"action": "get", "projectId": PROJECT_B, "experimentId": "exp_nonexistent_12345"},
        )
        assert missing_exp.status_code == 404 and missing_exp.json()["error"]["code"] == INVALID_QUANT_PARAMS

        # project_b cannot promote project_a's experiment or access/mutate project_a's paper portfolio
        for paper_req in (
            {"action": "promote", "projectId": PROJECT_B, "experimentId": exp_a["experimentId"]},
            {"action": "status", "projectId": PROJECT_B, "portfolioId": pf_id_a},
            {"action": "signals", "projectId": PROJECT_B, "portfolioId": pf_id_a},
            {"action": "update", "projectId": PROJECT_B, "portfolioId": pf_id_a, "asOfDate": "2024-05-07"},
            {"action": "pause", "projectId": PROJECT_B, "portfolioId": pf_id_a},
        ):
            resp = client.post("/v2/quant/paper", headers=AUTH_HEADERS, json=paper_req)
            assert resp.status_code == 403, (paper_req, resp.text)
            assert resp.json()["error"]["code"] == QUANT_CRITIC_REJECTED

        missing_pf = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "status", "projectId": PROJECT_B, "portfolioId": "pf_nonexistent_12345"},
        )
        assert missing_pf.status_code == 404 and missing_pf.json()["error"]["code"] == INVALID_QUANT_PARAMS


def _build_paper_day_rows(
    trade_date: str,
    specs: dict[str, tuple[float, float, float, float, float, float]],
) -> list[dict[str, Any]]:
    """Build cn_equity_daily rows: specs[sym] = (open, close, pre_close, limit_up, limit_down, score)."""
    rows: list[dict[str, Any]] = []
    for i, sym in enumerate(sorted(specs.keys())):
        op, cl, pre_c, lim_u, lim_d, sc = specs[sym]
        rows.append(
            {
                "trade_date": trade_date,
                "symbol": sym,
                "open": float(op),
                "high": float(max(op, cl)),
                "low": float(min(op, cl)),
                "close": float(cl),
                "adj_factor": 1.0,
                "pre_close": float(pre_c),
                "limit_up": float(lim_u),
                "limit_down": float(lim_d),
                "is_suspended": False,
                "is_st": False,
                "list_days": 500,
                "float_mv": float((i + 1) * 5e9),
                "industry_sw1": "Tech" if i % 2 == 0 else "Finance",
                "adv_20": 2e8,
                "score": float(sc),
            }
        )
    return rows


def test_ac7_paper_ledger_5day_adversarial_microstructure_reconciliation_and_drift(tmp_path: Path):
    """5-day post-close A-share paper trading adversarial lifecycle via real LakeStore + DuckDB + FastAPI:
    - Day 1: target buy stock one-word limit-up -> BUY_BLOCKED_LIMIT_UP, budget kept in cash.
    - Day 2: target buy fills normally; post-close signal rotates out of 600001.SH into 600003.SH.
    - Day 3: held 600001.SH one-word limit-down -> SELL_LOCKED_LIMIT_DOWN, 0 filled, holdings intact.
    - Day 4: 600001.SH unblocks at T+1 open -> SELL_FILLED at exact open with exact 5bps stamp duty + 2.5bps commission.
    - Day 5: steady mark-to-market, exact NAV reconciliation (<1e-6 every day), same-day idempotency, pause 409 gate.
    - Second portfolio under 5 consecutive crash days triggers alphaDecayAlert == True.
    - Zero live-trading invariant across every response and module source.
    """
    store = LakeStore(tmp_path)
    symbols = ["600001.SH", "600002.SH", "600003.SH", "600004.SH"]
    members = [{"index_code": "csi300", "symbol": s, "in_date": "2020-01-01", "out_date": None} for s in symbols]
    financial = [
        {
            "symbol": s,
            "report_period": "2023-12-31",
            "ann_date": "2024-04-20",
            "roe_ttm": 0.15,
            "ep_ttm": 0.06,
            "bp": 0.5,
        }
        for s in symbols
    ]

    # Day 0 baseline + 5 trading days + Day 6 (for pause-gate check)
    # specs[sym] = (open, close, pre_close, limit_up, limit_down, score)
    market_schedule: list[tuple[str, dict[str, tuple[float, float, float, float, float, float]]]] = [
        (
            "2024-05-06",  # Day 0 (initial signal generation)
            {
                "600001.SH": (10.00, 10.00, 10.00, 11.00, 9.00, 100.0),
                "600002.SH": (10.00, 10.00, 10.00, 11.00, 9.00, 90.0),
                "600003.SH": (20.00, 20.00, 20.00, 22.00, 18.00, 10.0),
                "600004.SH": (15.00, 15.00, 15.00, 16.50, 13.50, 5.0),
            },
        ),
        (
            "2024-05-07",  # Day 1: 600002.SH one-word limit-up (BUY_BLOCKED_LIMIT_UP), 600001.SH fills normally
            {
                "600001.SH": (10.00, 10.20, 10.00, 11.00, 9.00, 100.0),
                "600002.SH": (11.00, 11.00, 10.00, 11.00, 9.00, 90.0),
                "600003.SH": (20.00, 20.10, 20.00, 22.00, 18.00, 10.0),
                "600004.SH": (15.00, 15.00, 15.00, 16.50, 13.50, 5.0),
            },
        ),
        (
            "2024-05-08",  # Day 2: 600002.SH buys normally; post-close rotates OUT of 600001.SH into 600003.SH
            {
                "600001.SH": (10.20, 10.00, 10.20, 11.22, 9.18, 1.0),
                "600002.SH": (11.10, 11.20, 11.00, 12.10, 9.90, 90.0),
                "600003.SH": (20.10, 20.00, 20.10, 22.11, 18.09, 100.0),
                "600004.SH": (15.00, 15.10, 15.00, 16.50, 13.50, 5.0),
            },
        ),
        (
            "2024-05-09",  # Day 3: 600001.SH one-word limit-down (SELL_LOCKED_LIMIT_DOWN, 0 filled)
            {
                "600001.SH": (9.00, 9.00, 10.00, 11.00, 9.00, 1.0),
                "600002.SH": (11.20, 11.30, 11.20, 12.32, 10.08, 90.0),
                "600003.SH": (20.00, 20.20, 20.00, 22.00, 18.00, 100.0),
                "600004.SH": (15.10, 15.15, 15.10, 16.61, 13.59, 5.0),
            },
        ),
        (
            "2024-05-10",  # Day 4: 600001.SH opens at 8.50 (> limit_down 8.10) -> SELL_FILLED + 5bps stamp duty
            {
                "600001.SH": (8.50, 8.60, 9.00, 9.90, 8.10, 1.0),
                "600002.SH": (11.30, 11.45, 11.30, 12.43, 10.17, 90.0),
                "600003.SH": (20.20, 20.50, 20.20, 22.22, 18.18, 100.0),
                "600004.SH": (15.15, 15.20, 15.15, 16.67, 13.64, 5.0),
            },
        ),
        (
            "2024-05-13",  # Day 5: normal valuation & drift tracking
            {
                "600001.SH": (8.60, 8.70, 8.60, 9.46, 7.74, 1.0),
                "600002.SH": (11.45, 11.60, 11.45, 12.60, 10.31, 90.0),
                "600003.SH": (20.50, 20.80, 20.50, 22.55, 18.45, 100.0),
                "600004.SH": (15.20, 15.25, 15.20, 16.72, 13.68, 5.0),
            },
        ),
        (
            "2024-05-14",  # Day 6: post-pause check
            {
                "600001.SH": (8.70, 8.75, 8.70, 9.57, 7.83, 1.0),
                "600002.SH": (11.60, 11.65, 11.60, 12.76, 10.44, 90.0),
                "600003.SH": (20.80, 20.90, 20.80, 22.88, 18.72, 100.0),
                "600004.SH": (15.25, 15.30, 15.25, 16.78, 13.73, 5.0),
            },
        ),
    ]

    all_daily_rows: list[dict[str, Any]] = []
    for trade_date, specs in market_schedule:
        all_daily_rows.extend(_build_paper_day_rows(trade_date, specs))

    store.upsert_many(
        {
            "cn_equity_daily": all_daily_rows,
            "cn_index_members": members,
            "cn_financial_pit": financial,
        }
    )

    # Register and approve a real CN A-share strategy experiment
    registry = ExperimentRegistry(root=tmp_path)
    good_rets, good_dates = _steady_good_returns(n=80, seed=55)
    strategy_cfg = {
        "market": "cn_a",
        "universe": {"market": "cn_a", "pool": "csi300", "startDate": "2024-01-01", "endDate": "2024-05-06"},
        "cnPortfolioBacktest": {
            "scoreColumn": "score",
            "topK": 2,
            "weighting": "equal",
            "commissionBps": 2.5,
            "stampDutyBps": 5.0,
        },
    }
    exp = registry.register_experiment(
        project_id=PROJECT_A,
        market="cn_a",
        mode="cn_portfolio_backtest",
        config=strategy_cfg,
        config_fingerprint=compute_config_fingerprint("cn_portfolio_backtest", strategy_cfg),
        data_fingerprint="paper_5day_data_fp",
        oos_metrics={
            "cagr": 0.22,
            "sharpe": 1.80,
            "annVol": 0.12,
            "maxDrawdown": -0.08,
            "stress2xSharpe": 1.35,
            "capacity10mSharpe": 1.25,
            "blockedRate": 0.05,
        },
        daily_returns=good_rets,
        daily_dates=good_dates,
        hypothesis="A股盘后模拟盘 5 日涨跌停与 T+1 印花税对账验证策略",
        dsr=0.95,
        pbo=0.14,
        t_stat_newey_west=3.20,
        extra={
            "universe": strategy_cfg["universe"],
            "strategyConfig": strategy_cfg["cnPortfolioBacktest"],
            "oosBenchmarkSnapshot": {
                "backtestOosCagr": 0.22,
                "backtestOosSharpe": 1.80,
                "backtestOosAnnVol": 0.12,
                "backtestMeanRankIc": 0.08,
            },
        },
    )
    registry.record_review(
        PROJECT_A,
        exp["experimentId"],
        verdict="approved",
        review_notes="全部红队硬红线通过，准予晋升盘后模拟盘。",
    )

    app = create_app(token=AUTH_TOKEN, execution_mode="thread")
    with TestClient(app) as client:
        # 1. Promote to virtual paper portfolio
        promo = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={
                "action": "promote",
                "projectId": PROJECT_A,
                "experimentId": exp["experimentId"],
                "initialCapital": 1_000_000.0,
            },
        )
        assert promo.status_code == 200, promo.text
        pf = promo.json()
        assert pf["liveTradingEnabled"] is False
        assert "liveTradingEnabled=false" in pf["disclaimer"]
        assert pf["status"] == "active"
        pf_id = pf["portfolioId"]

        # 2. Generate Day 0 signals (PIT <= 2024-05-06 -> top 2: 600001.SH & 600002.SH)
        sig0 = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "signals", "projectId": PROJECT_A, "portfolioId": pf_id, "asOfDate": "2024-05-06"},
        )
        assert sig0.status_code == 200, sig0.text
        sig0_body = sig0.json()
        assert sig0_body["liveTradingEnabled"] is False
        assert sig0_body["targetWeights"] == {"600001.SH": 0.5, "600002.SH": 0.5}

        # 3. Advance 5 trading days and audit every single day
        five_days = ["2024-05-07", "2024-05-08", "2024-05-09", "2024-05-10", "2024-05-13"]
        day_results: dict[str, dict[str, Any]] = {}

        for day_idx, trade_date in enumerate(five_days, start=1):
            resp = client.post(
                "/v2/quant/paper",
                headers=AUTH_HEADERS,
                json={"action": "update", "projectId": PROJECT_A, "portfolioId": pf_id, "asOfDate": trade_date},
            )
            assert resp.status_code == 200, (trade_date, resp.text)
            body = resp.json()
            day_results[trade_date] = body

            # Daily invariants across all 5 days
            assert body["liveTradingEnabled"] is False
            assert body["disclaimer"]
            assert body["idempotent"] is False
            assert abs(body["nav"] - (body["cash"] + body["holdingsValue"])) < 1e-6
            assert body["reconciliationDiff"] < 1e-6
            assert body["liveVsBacktestDrift"]["tradingDays"] == day_idx
            assert isinstance(body["alphaDecayAlert"], bool)
            assert body["nextDaySignals"]["targetWeights"]
            assert isinstance(body["nextDaySignals"]["rebalanceOrders"], list)

        # Day 1 assertions: 600002.SH limit-up buy blocked, budget retained in cash
        d1 = day_results["2024-05-07"]
        d1_events = {(e["symbol"], e["eventType"]): e for e in d1["events"]}
        assert ("600002.SH", "BUY_BLOCKED_LIMIT_UP") in d1_events
        assert d1_events[("600002.SH", "BUY_BLOCKED_LIMIT_UP")]["shares"] == 0.0
        assert "600002.SH" not in d1["holdings"]
        assert ("600001.SH", "BUY_FILLED") in d1_events
        assert d1["cash"] > 490_000.0  # Unfilled limit-up budget kept as cash

        # Day 2 assertions: 600002.SH filled normally, nextDaySignals rotates out of 600001.SH
        d2 = day_results["2024-05-08"]
        d2_events = {(e["symbol"], e["eventType"]): e for e in d2["events"]}
        assert ("600002.SH", "BUY_FILLED") in d2_events
        assert "600001.SH" in d2["holdings"] and "600002.SH" in d2["holdings"]
        shares_600001_after_d2 = d2["holdings"]["600001.SH"]["shares"]
        assert shares_600001_after_d2 > 0
        assert "600001.SH" not in d2["nextDaySignals"]["targetWeights"]
        assert "600003.SH" in d2["nextDaySignals"]["targetWeights"]

        # Day 3 assertions: 600001.SH one-word limit-down -> SELL_LOCKED_LIMIT_DOWN, 0 filled, shares unchanged
        d3 = day_results["2024-05-09"]
        d3_sell_locked = [e for e in d3["events"] if e["symbol"] == "600001.SH" and e["eventType"] == "SELL_LOCKED_LIMIT_DOWN"]
        assert len(d3_sell_locked) == 1
        assert d3_sell_locked[0]["notional"] == 0.0
        assert d3_sell_locked[0]["totalCost"] == 0.0
        assert not any(e["symbol"] == "600001.SH" and e["eventType"] == "SELL_FILLED" for e in d3["events"])
        assert abs(d3["holdings"]["600001.SH"]["shares"] - shares_600001_after_d2) < 1e-9
        assert any(ls["symbol"] == "600001.SH" and ls["reason"] == "limit_down" for ls in d3["lockedSells"])

        # Day 4 assertions: 600001.SH unblocks at T+1 open 8.50 -> SELL_FILLED with exact 5bps stamp duty + 2.5bps commission
        d4 = day_results["2024-05-10"]
        d4_sell_filled = [e for e in d4["events"] if e["symbol"] == "600001.SH" and e["eventType"] == "SELL_FILLED"]
        assert len(d4_sell_filled) == 1
        sell_ev = d4_sell_filled[0]
        assert abs(sell_ev["price"] - 8.50) < 1e-9
        assert abs(sell_ev["shares"] - shares_600001_after_d2) < 1e-9
        expected_notional = shares_600001_after_d2 * 8.50
        expected_comm = expected_notional * (2.5 / 10000.0)
        expected_stamp = expected_notional * (5.0 / 10000.0)
        assert abs(sell_ev["notional"] - expected_notional) < 1e-6
        assert abs(sell_ev["commission"] - expected_comm) < 1e-6
        assert abs(sell_ev["stampDuty"] - expected_stamp) < 1e-6
        assert abs(sell_ev["totalCost"] - (expected_comm + expected_stamp)) < 1e-6
        assert "600001.SH" not in d4["holdings"]
        assert d4["lockedSells"] == []

        # 4. Same-day idempotency: re-updating Day 5 must NOT double-charge fees or duplicate NAV rows
        d5 = day_results["2024-05-13"]
        d5_repeat = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "update", "projectId": PROJECT_A, "portfolioId": pf_id, "asOfDate": "2024-05-13"},
        )
        assert d5_repeat.status_code == 200, d5_repeat.text
        d5_rep = d5_repeat.json()
        assert d5_rep["idempotent"] is True
        assert d5_rep["liveTradingEnabled"] is False
        assert abs(d5_rep["nav"] - d5["nav"]) < 1e-9
        assert abs(d5_rep["cash"] - d5["cash"]) < 1e-9
        assert abs(d5_rep["totalCost"] - d5["totalCost"]) < 1e-9
        assert len(d5_rep["navHistory"]) == 5

        # 5. Status endpoint check
        st = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "status", "projectId": PROJECT_A, "portfolioId": pf_id},
        )
        assert st.status_code == 200, st.text
        st_body = st.json()
        assert st_body["liveTradingEnabled"] is False
        assert len(st_body["navHistory"]) == 5
        assert abs(st_body["nav"] - (st_body["cash"] + st_body["holdingsValue"])) < 1e-6

        # 6. Pause endpoint & 409 rejection on subsequent update
        paused = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "pause", "projectId": PROJECT_A, "portfolioId": pf_id},
        )
        assert paused.status_code == 200, paused.text
        assert paused.json()["status"] == "paused"
        assert paused.json()["liveTradingEnabled"] is False

        upd_after_pause = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "update", "projectId": PROJECT_A, "portfolioId": pf_id, "asOfDate": "2024-05-14"},
        )
        assert upd_after_pause.status_code == 409, upd_after_pause.text

        # 7. Adversarial alphaDecayAlert == True test: 5 consecutive sharp down days (>5% drawdown & sharpeDrift < -1)
        crash_dates = ["2024-06-03", "2024-06-04", "2024-06-05", "2024-06-06", "2024-06-07", "2024-06-10"]
        crash_rows: list[dict[str, Any]] = []
        p_cur = {s: 100.0 for s in symbols}
        for idx, d in enumerate(crash_dates):
            day_specs: dict[str, tuple[float, float, float, float, float, float]] = {}
            for i, s in enumerate(symbols):
                pre = p_cur[s]
                if idx == 0:
                    op, cl = pre, pre
                else:
                    op = round(pre * 0.995, 4)
                    cl = round(pre * 0.972, 4)
                day_specs[s] = (op, cl, pre, round(pre * 1.10, 4), round(pre * 0.90, 4), 100.0 - 10.0 * i)
                p_cur[s] = cl
            crash_rows.extend(_build_paper_day_rows(d, day_specs))
        store.upsert("cn_equity_daily", crash_rows)

        promo_decay = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={
                "action": "promote",
                "projectId": PROJECT_A,
                "experimentId": exp["experimentId"],
                "initialCapital": 1_000_000.0,
            },
        )
        assert promo_decay.status_code == 200
        pf_decay = promo_decay.json()["portfolioId"]
        sig_decay = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "signals", "projectId": PROJECT_A, "portfolioId": pf_decay, "asOfDate": "2024-06-03"},
        )
        assert sig_decay.status_code == 200

        last_decay: dict[str, Any] = {}
        for d in crash_dates[1:]:
            r = client.post(
                "/v2/quant/paper",
                headers=AUTH_HEADERS,
                json={"action": "update", "projectId": PROJECT_A, "portfolioId": pf_decay, "asOfDate": d},
            )
            assert r.status_code == 200, (d, r.text)
            last_decay = r.json()
            assert last_decay["liveTradingEnabled"] is False
            assert abs(last_decay["nav"] - (last_decay["cash"] + last_decay["holdingsValue"])) < 1e-6

        assert last_decay["cumulativeReturn"] < -0.05
        assert last_decay["alphaDecayAlert"] is True
        assert "early_drawdown_and_sharpe_drift" in last_decay["liveVsBacktestDrift"]["alertReasons"]

        decay_status = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "status", "projectId": PROJECT_A, "portfolioId": pf_decay},
        ).json()
        assert decay_status["alphaDecayAlert"] is True
        assert decay_status["liveTradingEnabled"] is False

    # 8. Zero live-trading path guard on paper ledger module
    assert (tmp_path / "paper" / "paper_ledger.duckdb").is_file()
    ledger_src = Path(paper_ledger_mod.__file__).read_text(encoding="utf-8")
    for forbidden_token in ("place_order", "submit_order", "broker_api", "ib_insync", "ccxt", "xtquant"):
        assert forbidden_token not in ledger_src.lower()


def test_ac7_auto_registry_cn_backtest_portfolio_and_explicit_trials_override(tmp_path: Path):
    """End-to-end auto-registration for cn_portfolio_backtest & portfolio (us_etf) jobs, plus explicit trialsCountOverride preservation."""
    store, dates = _seed_factor_lake(tmp_path)

    # Also seed US ETF daily + macro PIT tables in the same LakeStore
    rng = np.random.default_rng(20260404)
    us_daily: list[dict[str, Any]] = []
    for i, (sym, asset_cls) in enumerate((("SPY", "Equity"), ("TLT", "Bond"), ("GLD", "Gold"))):
        p = 100.0 + 10.0 * i
        for d in dates:
            r = 0.0008 + float(rng.normal(0.0, 0.007))
            op = p
            cl = max(10.0, p * (1.0 + r))
            us_daily.append(
                {
                    "date": d,
                    "symbol": sym,
                    "adj_open": round(op, 4),
                    "adj_close": round(cl, 4),
                    "asset_class": asset_cls,
                }
            )
            p = cl
    macro = [{"date": "2023-12-29", "us_rf_3m": 0.045, "dgs3mo": 4.5, "dgs10": 4.2, "t10y2y": -0.3, "vix": 14.0}]
    store.upsert_many({"us_etf_daily": us_daily, "macro_daily_pit": macro})

    app = create_app(token=AUTH_TOKEN, execution_mode="thread")
    with TestClient(app) as client:
        # 1. cn_portfolio_backtest auto-registration
        sub_cn = client.post(
            "/v2/quant/jobs",
            headers=AUTH_HEADERS,
            json={
                "mode": "cn_portfolio_backtest",
                "projectId": PROJECT_A,
                "hypothesis": "A股多因子 Top-4 组合自动登记验证",
                "source": {
                    "kind": "universe",
                    "universe": {"market": "cn_a", "pool": "csi300", "startDate": dates[0], "endDate": dates[-1]},
                },
                "cnPortfolioBacktest": {
                    "factorColumns": ["alpha_sig"],
                    "topK": 4,
                    "rebalanceDays": 5,
                    "walkForwardSplits": 2,
                    "embargoPeriods": 2,
                    "capitalTiers": [1e6, 1e7],
                    "runSensitivity": False,
                },
            },
        )
        assert sub_cn.status_code == 202, sub_cn.text
        cn_job = _poll_job(client, sub_cn.json()["jobId"])
        assert cn_job["status"] == "completed", cn_job
        assert cn_job["experimentId"].startswith("exp_")
        assert cn_job["trialsCount"] == 1
        assert cn_job["redTeamReview"]["status"] == "pending_review"

        cn_exp = client.post(
            "/v2/quant/experiments",
            headers=AUTH_HEADERS,
            json={"action": "get", "projectId": PROJECT_A, "experimentId": cn_job["experimentId"]},
        ).json()
        assert cn_exp["market"] == "cn_a"
        assert cn_exp["mode"] == "cn_portfolio_backtest"
        assert len(cn_exp["dailyReturns"]) >= 20

        # 2. portfolio (us_etf) auto-registration has independent market trialsCount=1
        sub_pf = client.post(
            "/v2/quant/jobs",
            headers=AUTH_HEADERS,
            json={
                "mode": "portfolio",
                "projectId": PROJECT_A,
                "hypothesis": "美股ETF配置自动登记验证",
                "source": {
                    "kind": "universe",
                    "universe": {"market": "us_etf", "pool": "us_core_etf", "startDate": dates[0], "endDate": dates[-1]},
                },
                "portfolio": {
                    "methods": ["equal_weight", "min_variance"],
                    "lookbackWindow": 20,
                    "bootstrapSamples": 0,
                },
            },
        )
        assert sub_pf.status_code == 202, sub_pf.text
        pf_job = _poll_job(client, sub_pf.json()["jobId"])
        assert pf_job["status"] == "completed", pf_job
        assert pf_job["trialsCount"] == 1  # Independent trialsCount counter for market="us_etf"
        pf_exp = client.post(
            "/v2/quant/experiments",
            headers=AUTH_HEADERS,
            json={"action": "get", "projectId": PROJECT_A, "experimentId": pf_job["experimentId"]},
        ).json()
        assert pf_exp["market"] == "us_etf"
        assert pf_exp["extra"]["latestTargetWeights"]

        # 3. Explicit factor.trialsCountOverride=50 is preserved by _invoke_factor_v2
        sub_ovr = client.post(
            "/v2/quant/jobs",
            headers=AUTH_HEADERS,
            json={
                "mode": "factor",
                "projectId": PROJECT_A,
                "source": {
                    "kind": "universe",
                    "universe": {"market": "cn_a", "pool": "csi300", "startDate": dates[0], "endDate": dates[-1]},
                },
                "factor": {
                    "factorColumns": ["alpha_sig"],
                    "forwardHorizon": 1,
                    "quantiles": 3,
                    "combineMethod": "equal",
                    "trialsCountOverride": 50,
                },
            },
        )
        assert sub_ovr.status_code == 202, sub_ovr.text
        ovr_job = _poll_job(client, sub_ovr.json()["jobId"])
        assert ovr_job["status"] == "completed", ovr_job
        assert ovr_job["result"]["factor"]["multipleTesting"]["trialsCount"] == 50
        assert ovr_job["trialsCount"] == 2  # Registry trial sequence for (PROJECT_A, cn_a) incremented 1 -> 2


def test_ac7_p0_fail_closed_missing_evidence_and_structured_waiver_guards(tmp_path: Path):
    """P0-1 & P2-2 adversarial regressions:
    - Empty returns, NaN/Inf-only returns, short (<10) samples, and missing required metrics MUST mark
      checks as `insufficient_evidence`, set `passed=False`, and block `record_review(approved)` with 409.
    - Defense-in-depth: even if DB review_status is tampered to 'approved' on an insufficient-evidence
      experiment, `paper.promote` MUST refuse with 409.
    - `waived` rejects single-char/repetitive notes, missing structured waiver, omitted rule explanations,
      and expired waivers (both at review time and at promote time).
    """
    registry = ExperimentRegistry(root=tmp_path)
    good_rets, good_dates = _steady_good_returns(n=80, seed=303)
    full_metrics = {
        "cagr": 0.25,
        "sharpe": 1.9,
        "maxDrawdown": -0.08,
        "zeroFrictionSharpe": 2.0,
        "stress2xSharpe": 1.4,
        "capacity10mSharpe": 1.3,
        "blockedRate": 0.04,
    }

    def _reg_case(tag: str, **kwargs: Any) -> dict[str, Any]:
        cfg = {"tag": tag}
        return registry.register_experiment(
            project_id=PROJECT_A,
            market=kwargs.pop("market", "cn_a"),
            mode=kwargs.pop("mode", "cn_portfolio_backtest"),
            config=cfg,
            config_fingerprint=compute_config_fingerprint("cn_portfolio_backtest", cfg),
            data_fingerprint=f"fp_{tag}",
            **kwargs,
        )

    # 1. Completely empty evidence (exact P0-1 reproducer from independent red-team audit)
    exp_empty = _reg_case(
        "empty_evidence",
        oos_metrics={},
        daily_returns=[],
        daily_dates=[],
        dsr=None,
        pbo=None,
        t_stat_newey_west=None,
    )
    pc_empty = exp_empty["criticPrecheck"]
    assert pc_empty["passed"] is False
    assert len(pc_empty["insufficientEvidenceRules"]) == 5
    assert len(pc_empty["blockingRules"]) == 5
    for rule_name, chk in pc_empty["checks"].items():
        assert chk["status"] == "insufficient_evidence", (rule_name, chk)
        assert chk["evaluated"] is False
        assert chk["blocking"] is True

    # 2. NaN / Inf cleaned to empty
    exp_nan = _reg_case(
        "nan_inf_only",
        oos_metrics={"maxDrawdown": float("nan"), "stress2xSharpe": float("inf")},
        daily_returns=[float("nan"), float("inf"), float("-inf")] * 10,
        daily_dates=[],
        dsr=float("nan"),
        pbo=None,
        t_stat_newey_west=float("inf"),
    )
    assert exp_nan["criticPrecheck"]["passed"] is False
    assert len(exp_nan["criticPrecheck"]["insufficientEvidenceRules"]) == 5

    # 3. Short sample (<10 finite returns)
    exp_short = _reg_case(
        "short_sample_9",
        oos_metrics=full_metrics,
        daily_returns=[0.004, -0.001, 0.003, 0.002, 0.005, -0.001, 0.002, 0.003, 0.001],
        daily_dates=_business_dates("2024-01-02", 9),
        dsr=0.96,
        pbo=0.10,
        t_stat_newey_west=3.2,
    )
    assert exp_short["criticPrecheck"]["passed"] is False
    assert "top5pct_return_concentration" in exp_short["criticPrecheck"]["insufficientEvidenceRules"]
    assert "duplicate_return_correlation" in exp_short["criticPrecheck"]["insufficientEvidenceRules"]

    # 4. Individual missing required metrics (missing dsr, missing tStat, missing friction, missing drawdown)
    exp_no_dsr = _reg_case(
        "missing_dsr",
        oos_metrics=full_metrics,
        daily_returns=good_rets,
        daily_dates=good_dates,
        dsr=None,
        pbo=0.10,
        t_stat_newey_west=3.2,
    )
    assert exp_no_dsr["criticPrecheck"]["checks"]["statistical_multiple_testing"]["status"] == "insufficient_evidence"
    assert exp_no_dsr["criticPrecheck"]["passed"] is False

    exp_no_tstat = _reg_case(
        "missing_tstat",
        oos_metrics=full_metrics,
        daily_returns=good_rets,
        daily_dates=good_dates,
        dsr=0.95,
        pbo=0.10,
        t_stat_newey_west=None,
    )
    assert exp_no_tstat["criticPrecheck"]["checks"]["statistical_multiple_testing"]["status"] == "insufficient_evidence"

    exp_no_friction = _reg_case(
        "missing_friction",
        oos_metrics={"maxDrawdown": -0.08, "sharpe": 1.8},
        daily_returns=good_rets,
        daily_dates=good_dates,
        dsr=0.95,
        pbo=0.10,
        t_stat_newey_west=3.2,
    )
    assert exp_no_friction["criticPrecheck"]["checks"]["friction_and_liquidity_capacity"]["status"] == "insufficient_evidence"

    dd_rets, dd_dates = _steady_good_returns(n=80, seed=707)
    exp_no_dd = _reg_case(
        "missing_drawdown",
        oos_metrics={"stress2xSharpe": 1.4, "capacity10mSharpe": 1.2, "blockedRate": 0.05},
        daily_returns=dd_rets,
        daily_dates=dd_dates,
        dsr=0.95,
        pbo=0.10,
        t_stat_newey_west=3.2,
    )
    assert exp_no_dd["criticPrecheck"]["checks"]["tail_and_crisis_drawdown"]["status"] == "insufficient_evidence"

    # 5. Clean first experiment in a fresh market: duplicate rule gets audited `not_applicable`, others `passed`
    exp_clean_us = _reg_case(
        "clean_first_us",
        market="us_etf",
        mode="portfolio",
        oos_metrics=full_metrics,
        daily_returns=good_rets,
        daily_dates=good_dates,
        dsr=0.95,
        pbo=None,
        t_stat_newey_west=3.1,
    )
    assert exp_clean_us["criticPrecheck"]["passed"] is True
    assert exp_clean_us["criticPrecheck"]["checks"]["duplicate_return_correlation"]["status"] == "not_applicable"
    assert (
        exp_clean_us["criticPrecheck"]["checks"]["duplicate_return_correlation"]["notApplicableReason"]
        == "no_prior_comparable_experiments_in_project_market"
    )

    app = create_app(token=AUTH_TOKEN, execution_mode="thread")
    with TestClient(app) as client:
        # Every insufficient-evidence experiment MUST be rejected with 409 on record_review(approved)
        for bad_exp in (exp_empty, exp_nan, exp_short, exp_no_dsr, exp_no_tstat, exp_no_friction, exp_no_dd):
            r = client.post(
                "/v2/quant/experiments",
                headers=AUTH_HEADERS,
                json={
                    "action": "record_review",
                    "projectId": PROJECT_A,
                    "experimentId": bad_exp["experimentId"],
                    "verdict": "approved",
                    "reviewNotes": "尝试在缺少关键证据时批准实验",
                },
            )
            assert r.status_code == 409, (bad_exp["experimentId"], r.text)
            err = r.json()["error"]
            assert err["code"] == QUANT_CRITIC_REJECTED
            assert err["details"]["insufficientEvidenceRules"]
            assert err["details"]["blockingRules"]

            # Paper promote remains blocked with 409
            p = client.post(
                "/v2/quant/paper",
                headers=AUTH_HEADERS,
                json={"action": "promote", "projectId": PROJECT_A, "experimentId": bad_exp["experimentId"]},
            )
            assert p.status_code == 409, p.text
            assert p.json()["error"]["code"] == QUANT_CRITIC_REJECTED

        # Defense-in-depth: even if DB row is tampered to 'approved', PaperLedger.promote still refuses 409!
        with duckdb.connect(str(registry.db_path)) as con:
            con.execute(
                "UPDATE experiments SET review_status = 'approved', review_verdict = 'approved' WHERE experiment_id = ?",
                [exp_empty["experimentId"]],
            )
        promo_tampered = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "promote", "projectId": PROJECT_A, "experimentId": exp_empty["experimentId"]},
        )
        assert promo_tampered.status_code == 409, promo_tampered.text
        assert promo_tampered.json()["error"]["code"] == QUANT_CRITIC_REJECTED

        # Clean experiment with audited not_applicable on first-in-market duplicate check approves cleanly
        ok_rev = client.post(
            "/v2/quant/experiments",
            headers=AUTH_HEADERS,
            json={
                "action": "record_review",
                "projectId": PROJECT_A,
                "experimentId": exp_clean_us["experimentId"],
                "verdict": "approved",
                "reviewNotes": "四项实证指标全部通过，首条基准实验查重标记为 audited not_applicable，准予通过。",
            },
        )
        assert ok_rev.status_code == 200, ok_rev.text
        assert ok_rev.json()["reviewStatus"] == "approved"

        # P2-2: Adversarial waived validation tests
        future_exp = (dt.date.today() + dt.timedelta(days=30)).isoformat()
        bad_waiver_payloads = [
            # Single char reviewNotes & missing waiver
            {
                "action": "record_review",
                "projectId": PROJECT_A,
                "experimentId": exp_no_dd["experimentId"],
                "verdict": "waived",
                "reviewNotes": "x",
            },
            # Missing structured waiver despite long reviewNotes
            {
                "action": "record_review",
                "projectId": PROJECT_A,
                "experimentId": exp_no_dd["experimentId"],
                "verdict": "waived",
                "reviewNotes": "这是一段超过二十个字符的普通备注但是没有结构化风险豁免对象。",
            },
            # Repetitive dummy reviewNotes
            {
                "action": "record_review",
                "projectId": PROJECT_A,
                "experimentId": exp_no_dd["experimentId"],
                "verdict": "waived",
                "reviewNotes": "aaaaaaaaaaaaaaaaaaaaaaaaa",
                "waiver": {
                    "waivedRules": ["tail_and_crisis_drawdown"],
                    "riskJustification": "接受缺少危机回撤指标用于纯观察仓，已设定严格观察止损线。",
                    "acceptedBy": "risk-owner",
                    "basis": "投研例会风险签收单 #W-01",
                    "expiresAt": future_exp,
                    "ruleExplanations": {
                        "tail_and_crisis_drawdown": "当前仅作为观察基线监控回撤，设置每日净值监控与停机线。",
                    },
                },
            },
            # Missing coverage of blocking rule
            {
                "action": "record_review",
                "projectId": PROJECT_A,
                "experimentId": exp_no_dd["experimentId"],
                "verdict": "waived",
                "reviewNotes": "风险委员会明确接受该观察仓的尾部回撤缺口并设置模拟盘止损规则。",
                "waiver": {
                    "waivedRules": ["top5pct_return_concentration"],
                    "riskJustification": "接受缺少危机回撤指标用于纯观察仓，已设定严格观察止损线。",
                    "acceptedBy": "risk-owner",
                    "basis": "投研例会风险签收单 #W-02",
                    "expiresAt": future_exp,
                    "ruleExplanations": {
                        "top5pct_return_concentration": "解释了不相关的规则而漏掉了真正的阻断规则。",
                    },
                },
            },
            # Expired waiver date
            {
                "action": "record_review",
                "projectId": PROJECT_A,
                "experimentId": exp_no_dd["experimentId"],
                "verdict": "waived",
                "reviewNotes": "风险委员会明确接受该观察仓的尾部回撤缺口并设置模拟盘止损规则。",
                "waiver": {
                    "waivedRules": ["tail_and_crisis_drawdown"],
                    "riskJustification": "接受缺少危机回撤指标用于纯观察仓，已设定严格观察止损线。",
                    "acceptedBy": "risk-owner",
                    "basis": "投研例会风险签收单 #W-03",
                    "expiresAt": "2020-01-01",
                    "ruleExplanations": {
                        "tail_and_crisis_drawdown": "当前仅作为观察基线监控回撤，设置每日净值监控与停机线。",
                    },
                },
            },
        ]
        for bad_w in bad_waiver_payloads:
            rw = client.post("/v2/quant/experiments", headers=AUTH_HEADERS, json=bad_w)
            assert rw.status_code == 400, (bad_w, rw.text)
            assert rw.json()["error"]["code"] == INVALID_QUANT_PARAMS

        # Expired stored waiver MUST also be blocked by paper.promote (409)
        valid_waive = client.post(
            "/v2/quant/experiments",
            headers=AUTH_HEADERS,
            json={
                "action": "record_review",
                "projectId": PROJECT_A,
                "experimentId": exp_no_dd["experimentId"],
                "verdict": "waived",
                "reviewNotes": "风险委员会明确接受该观察仓的尾部回撤缺口并设置模拟盘停机预警规则。",
                "waiver": {
                    "waivedRules": ["tail_and_crisis_drawdown"],
                    "riskJustification": "接受缺少危机回撤指标用于纯观察仓，已设定严格模拟盘止损线与周期复审。",
                    "acceptedBy": "risk-owner",
                    "basis": "2026-12-17 投研风险签收单 #W-04",
                    "expiresAt": future_exp,
                    "ruleExplanations": {
                        "tail_and_crisis_drawdown": "当前仅作为纯观察基线，缺失危机回撤切片将在补充长历史数据后复核。",
                    },
                },
            },
        )
        assert valid_waive.status_code == 200, valid_waive.text
        # Expire the stored waiver date directly and confirm promote refuses
        with duckdb.connect(str(registry.db_path)) as con:
            row_extra = json.loads(
                con.execute(
                    "SELECT extra_json FROM experiments WHERE experiment_id = ?",
                    [exp_no_dd["experimentId"]],
                ).fetchone()[0]
            )
            row_extra["waiver"]["expiresAt"] = "2020-01-01"
            con.execute(
                "UPDATE experiments SET extra_json = ? WHERE experiment_id = ?",
                [json.dumps(row_extra), exp_no_dd["experimentId"]],
            )
        promo_expired = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "promote", "projectId": PROJECT_A, "experimentId": exp_no_dd["experimentId"]},
        )
        assert promo_expired.status_code == 409, promo_expired.text
        assert promo_expired.json()["error"]["code"] == QUANT_CRITIC_REJECTED


def test_ac7_p1_cross_project_jobs_concurrent_trials_and_readonly_registry(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    """P1-1, P1-2, and P1-5 adversarial regressions:
    - P1-1: GET /v2/quant/jobs/{id} & POST /v2/quant/jobs/{id}/cancel enforce strict project isolation
      (missing projectId or other projectId returns 403 QUANT_CRITIC_REJECTED with zero data leakage).
    - P1-2: Atomic pre-run trial reservation prevents concurrent runs from reusing trialsCount=1;
      out-of-order completion preserves exact DSR-to-persisted trialsCount parity.
    - P1-5: Unwritable / read-only registry storage fails closed with 503 QUANT_LAKE_UNAVAILABLE
      instead of silently skipping auto-registration.
    """
    _, dates = _seed_factor_lake(tmp_path)
    universe = {
        "market": "cn_a",
        "pool": "csi300",
        "startDate": dates[0],
        "endDate": dates[-1],
    }

    # --- P1-2A: Direct registry concurrency & out-of-order registration probe ---
    reg = ExperimentRegistry(root=tmp_path)
    res1 = reg.resolve_trials_for_run(PROJECT_A, "us_etf", "factor", "cfg_fp_1", "data_fp_1")
    res2 = reg.resolve_trials_for_run(PROJECT_A, "us_etf", "factor", "cfg_fp_2", "data_fp_1")
    assert [res1["trialsCount"], res2["trialsCount"]] == [1, 2], (res1, res2)

    # Register OUT OF ORDER (#2 finishes before #1) — persisted counts MUST stay 2 and 1 matching factor inputs!
    rets_base, d_base = _steady_good_returns(n=40, seed=11)
    persisted_2 = reg.register_experiment(
        project_id=PROJECT_A,
        market="us_etf",
        mode="factor",
        config={"k": 2},
        config_fingerprint="cfg_fp_2",
        data_fingerprint="data_fp_1",
        oos_metrics={"maxDrawdown": -0.05},
        daily_returns=rets_base,
        daily_dates=d_base,
        trials_count=res2["trialsCount"],
    )
    persisted_1 = reg.register_experiment(
        project_id=PROJECT_A,
        market="us_etf",
        mode="factor",
        config={"k": 1},
        config_fingerprint="cfg_fp_1",
        data_fingerprint="data_fp_1",
        oos_metrics={"maxDrawdown": -0.05},
        daily_returns=rets_base,
        daily_dates=d_base,
        trials_count=res1["trialsCount"],
    )
    assert persisted_2["trialsCount"] == 2
    assert persisted_1["trialsCount"] == 1
    res3 = reg.resolve_trials_for_run(PROJECT_A, "us_etf", "factor", "cfg_fp_3", "data_fp_1")
    assert res3["trialsCount"] == 3

    # --- P1-1 & P1-2B: Concurrent real HTTP jobs + strict cross-project job isolation ---
    app = create_app(token=AUTH_TOKEN, max_workers=2, execution_mode="thread")
    with TestClient(app) as client:
        p1 = {
            "mode": "factor",
            "projectId": PROJECT_A,
            "hypothesis": "并发实验 A (rolling=10)",
            "source": {"kind": "universe", "universe": universe},
            "factor": {
                "factorColumns": ["alpha_sig"],
                "forwardHorizon": 1,
                "quantiles": 3,
                "rollingIcWindow": 10,
                "combineMethod": "equal",
                "commissionBps": 0.0,
                "slippageBps": 0.0,
            },
        }
        p2 = {
            **p1,
            "hypothesis": "并发实验 B (rolling=18)",
            "factor": {**p1["factor"], "rollingIcWindow": 18},
        }
        sub1 = client.post("/v2/quant/jobs", headers=AUTH_HEADERS, json=p1)
        sub2 = client.post("/v2/quant/jobs", headers=AUTH_HEADERS, json=p2)
        assert sub1.status_code == 202 and sub2.status_code == 202
        jid1 = sub1.json()["jobId"]
        jid2 = sub2.json()["jobId"]

        j1 = _poll_job(client, jid1, project_id=PROJECT_A)
        j2 = _poll_job(client, jid2, project_id=PROJECT_A)
        assert j1["status"] == "completed" and j2["status"] == "completed"

        # Strict atomic trial counts {1, 2} AND exact parity between factor DSR trialsCount & persisted trialsCount!
        counts = {j1["trialsCount"], j2["trialsCount"]}
        assert counts == {1, 2}, (j1["trialsCount"], j2["trialsCount"])
        for j in (j1, j2):
            assert j["result"]["trialsCount"] == j["trialsCount"]
            assert j["result"]["factor"]["multipleTesting"]["trialsCount"] == j["trialsCount"]
            assert j["result"]["factor"]["factors"][0]["trialsCount"] == j["trialsCount"]
            assert j["result"]["registryStatus"] == "registered"

        # Higher trialsCount strictly produces lower DSR for identical underlying alpha_sig Sharpe
        by_trials = {j["trialsCount"]: j for j in (j1, j2)}
        dsr1 = float(by_trials[1]["result"]["factor"]["factors"][0]["dsr"])
        dsr2 = float(by_trials[2]["result"]["factor"]["factors"][0]["dsr"])
        assert dsr1 > dsr2, f"Expected DSR(1) > DSR(2), got {dsr1} vs {dsr2}"

        # P1-1: Cross-project & unscoped GET/cancel on PROJECT_A's job MUST return 403 with zero leakage
        cross_get = client.get(f"/v2/quant/jobs/{jid1}", headers=AUTH_HEADERS, params={"projectId": PROJECT_B})
        assert cross_get.status_code == 403, cross_get.text
        assert cross_get.json()["error"]["code"] == QUANT_CRITIC_REJECTED
        assert PROJECT_A not in cross_get.text
        assert "alpha_sig" not in cross_get.text

        unscoped_get = client.get(f"/v2/quant/jobs/{jid1}", headers=AUTH_HEADERS)
        assert unscoped_get.status_code == 403, unscoped_get.text
        assert unscoped_get.json()["error"]["code"] == QUANT_CRITIC_REJECTED

        cross_cancel = client.post(
            f"/v2/quant/jobs/{jid1}/cancel",
            headers=AUTH_HEADERS,
            params={"projectId": PROJECT_B},
        )
        assert cross_cancel.status_code == 403, cross_cancel.text
        assert cross_cancel.json()["error"]["code"] == QUANT_CRITIC_REJECTED

        unscoped_cancel = client.post(f"/v2/quant/jobs/{jid1}/cancel", headers=AUTH_HEADERS)
        assert unscoped_cancel.status_code == 403, unscoped_cancel.text
        assert unscoped_cancel.json()["error"]["code"] == QUANT_CRITIC_REJECTED

        # Owner project via header also succeeds
        owner_hdr_get = client.get(
            f"/v2/quant/jobs/{jid1}",
            headers={**AUTH_HEADERS, "X-Quant-Project-Id": PROJECT_A},
        )
        assert owner_hdr_get.status_code == 200, owner_hdr_get.text
        assert owner_hdr_get.json()["jobId"] == jid1

    # --- P1-5: Read-only registry directory MUST fail closed with 503 QUANT_LAKE_UNAVAILABLE ---
    ro_root = tmp_path / "readonly_lake"
    ro_root.mkdir(parents=True, exist_ok=True)
    ro_root.chmod(0o555)
    try:
        monkeypatch.setenv("QUANT_LAKE_ROOT", str(ro_root))
        monkeypatch.setenv("QUANT_LAKE_DIR", str(ro_root))

        # Use inline base64 CSV (respects Sprint 2 QUANT_FILES_ROOT sandbox) so dataset loading itself succeeds
        import base64
        import hashlib

        panel_csv_bytes = (
            "date,symbol,close,alpha\n"
            + "\n".join(
                f"2024-01-{day:02d},{sym},{10.0 + day * 0.1 + idx},{idx}"
                for day in range(2, 20)
                for idx, sym in enumerate(
                    ("600001.SH", "600002.SH", "600003.SH", "600004.SH", "600005.SH", "600006.SH")
                )
            )
            + "\n"
        ).encode("utf-8")
        ro_payload = {
            "mode": "factor",
            "projectId": PROJECT_A,
            "source": {
                "kind": "file",
                "filename": "small_panel.csv",
                "sha256": hashlib.sha256(panel_csv_bytes).hexdigest(),
                "contentBase64": base64.b64encode(panel_csv_bytes).decode("ascii"),
            },
            "factor": {"factorColumns": ["alpha"], "forwardHorizon": 1, "quantiles": 3, "combineMethod": "equal"},
        }
        with TestClient(create_app(token=AUTH_TOKEN, execution_mode="thread")) as ro_client:
            ro_resp = ro_client.post("/v2/quant/jobs", headers=AUTH_HEADERS, json=ro_payload)
            assert ro_resp.status_code == 503, ro_resp.text
            assert ro_resp.json()["error"]["code"] == QUANT_LAKE_UNAVAILABLE

        # Direct dispatch_builtin_job (simulating mid-flight permission loss) MUST also raise 503 QUANT_LAKE_UNAVAILABLE
        req_obj = QuantJobRequest.model_validate(ro_payload)
        from quant_engine.jobs import CancelToken

        with pytest.raises(QuantEngineError) as exc_ro:
            dispatch_builtin_job(req_obj, CancelToken(), lambda _p, _s: None)
        assert exc_ro.value.code == QUANT_LAKE_UNAVAILABLE
        assert exc_ro.value.status_code == 503
    finally:
        ro_root.chmod(0o755)


def test_ac7_p1_p2_paper_signal_monotonicity_gap_rejection_and_historical_replay(tmp_path: Path):
    """P1-3 & P2-1 adversarial regressions on PaperLedger:
    - P1-3: Historical `signals(asOfDate)` query MUST NOT overwrite live `pendingTargets` when newer
      signals or settled dates already exist; next-day `update` still executes the newer signal.
    - P2-1a: Skipping an intermediate trading day in `update` MUST return 400 INVALID_QUANT_PARAMS
      with `missingTradingDates`, never compressing multi-day returns into one dailyReturn.
    - P2-1b: Replaying an already-settled historical date MUST return that date's exact persisted
      holdings, lockedSells, pendingTargets, and truncated navHistory (`historicalReplay=True`),
      never mixing current holdings with historical NAV.
    """
    store = LakeStore(tmp_path)
    symbols = ["600001.SH", "600002.SH"]
    members = [{"index_code": "csi300", "symbol": s, "in_date": "2020-01-01", "out_date": None} for s in symbols]
    financial = [
        {"symbol": s, "report_period": "2023-09-30", "ann_date": "2023-10-25", "roe_ttm": 0.15, "ep_ttm": 0.05, "bp": 0.5}
        for s in symbols
    ]
    # Exact reversal from Jan 2 (600002 top) -> Jan 3 (600001 top), then contiguous Jan 4 & Jan 5 with price moves
    schedule = [
        ("2024-01-02", {"600001.SH": (10.0, 10.0, 10.0, 11.0, 9.0, 10.0), "600002.SH": (10.0, 10.0, 10.0, 11.0, 9.0, 90.0)}),
        ("2024-01-03", {"600001.SH": (10.0, 10.0, 10.0, 11.0, 9.0, 95.0), "600002.SH": (10.0, 10.0, 10.0, 11.0, 9.0, 5.0)}),
        ("2024-01-04", {"600001.SH": (10.0, 11.0, 10.0, 11.0, 9.0, 95.0), "600002.SH": (10.0, 10.2, 10.0, 11.0, 9.0, 5.0)}),
        ("2024-01-05", {"600001.SH": (11.0, 13.0, 11.0, 12.1, 9.9, 5.0), "600002.SH": (10.2, 10.5, 10.2, 11.22, 9.18, 95.0)}),
        ("2024-01-08", {"600001.SH": (13.0, 13.2, 13.0, 14.3, 11.7, 5.0), "600002.SH": (10.5, 11.0, 10.5, 11.55, 9.45, 95.0)}),
    ]
    daily_rows: list[dict[str, Any]] = []
    for d, specs in schedule:
        daily_rows.extend(_build_paper_day_rows(d, specs))
    store.upsert_many({"cn_equity_daily": daily_rows, "cn_index_members": members, "cn_financial_pit": financial})

    registry = ExperimentRegistry(root=tmp_path)
    good_rets, good_dates = _steady_good_returns(n=60, seed=88)
    cfg = {
        "market": "cn_a",
        "universe": {"market": "cn_a", "pool": "csi300", "startDate": "2024-01-02", "endDate": "2024-01-03"},
        "cnPortfolioBacktest": {"scoreColumn": "score", "topK": 1, "weighting": "equal", "commissionBps": 0.0, "stampDutyBps": 0.0},
    }
    exp = registry.register_experiment(
        project_id=PROJECT_A,
        market="cn_a",
        mode="cn_portfolio_backtest",
        config=cfg,
        config_fingerprint=compute_config_fingerprint("cn_portfolio_backtest", cfg),
        data_fingerprint="paper_p1_p2_fp",
        oos_metrics={"sharpe": 1.8, "maxDrawdown": -0.07, "stress2xSharpe": 1.3, "capacity10mSharpe": 1.2, "blockedRate": 0.02},
        daily_returns=good_rets,
        daily_dates=good_dates,
        dsr=0.95,
        pbo=0.10,
        t_stat_newey_west=3.2,
        extra={"universe": cfg["universe"], "strategyConfig": cfg["cnPortfolioBacktest"]},
    )
    registry.record_review(PROJECT_A, exp["experimentId"], verdict="approved", review_notes="全部五项红线核验通过。")

    app = create_app(token=AUTH_TOKEN, execution_mode="thread")
    with TestClient(app) as client:
        pf_id = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "promote", "projectId": PROJECT_A, "experimentId": exp["experimentId"], "initialCapital": 1_000_000.0},
        ).json()["portfolioId"]

        # P1-3: Generate Jan 3 signal (600001.SH) FIRST, then query historical Jan 2 signal (600002.SH)
        sig_jan3 = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "signals", "projectId": PROJECT_A, "portfolioId": pf_id, "asOfDate": "2024-01-03"},
        ).json()
        assert sig_jan3["targetWeights"] == {"600001.SH": 1.0}
        assert sig_jan3["persisted"] is True
        assert sig_jan3["readOnlyHistorical"] is False

        sig_jan2 = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "signals", "projectId": PROJECT_A, "portfolioId": pf_id, "asOfDate": "2024-01-02"},
        ).json()
        assert sig_jan2["targetWeights"] == {"600002.SH": 1.0}
        assert sig_jan2["persisted"] is False
        assert sig_jan2["readOnlyHistorical"] is True

        # Update on Jan 4 MUST execute Jan 3's newer signal (600001.SH), NOT the historical Jan 2 query (600002.SH)!
        upd_jan4 = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "update", "projectId": PROJECT_A, "portfolioId": pf_id, "asOfDate": "2024-01-04"},
        )
        assert upd_jan4.status_code == 200, upd_jan4.text
        u4 = upd_jan4.json()
        assert "600001.SH" in u4["holdings"]
        assert "600002.SH" not in u4["holdings"]
        assert abs(u4["nav"] - 1_100_000.0) < 1e-6

        # P2-1a: Skipping Jan 5 and jumping directly to Jan 8 MUST be rejected with 400 + missingTradingDates
        skip_resp = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "update", "projectId": PROJECT_A, "portfolioId": pf_id, "asOfDate": "2024-01-08"},
        )
        assert skip_resp.status_code == 400, skip_resp.text
        assert skip_resp.json()["error"]["code"] == INVALID_QUANT_PARAMS
        assert skip_resp.json()["error"]["details"]["missingTradingDates"] == ["2024-01-05"]

        # Contiguous updates Jan 5 -> Jan 8 succeed cleanly
        upd_jan5 = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "update", "projectId": PROJECT_A, "portfolioId": pf_id, "asOfDate": "2024-01-05"},
        )
        assert upd_jan5.status_code == 200, upd_jan5.text
        u5 = upd_jan5.json()
        assert abs(u5["nav"] - 1_300_000.0) < 1e-6

        upd_jan8 = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "update", "projectId": PROJECT_A, "portfolioId": pf_id, "asOfDate": "2024-01-08"},
        )
        assert upd_jan8.status_code == 200, upd_jan8.text
        u8 = upd_jan8.json()
        assert "600002.SH" in u8["holdings"] and "600001.SH" not in u8["holdings"]

        # Querying historical or future signals after Jan 8 settlement MUST stay read-only (`persisted=False`)
        hist_sig = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "signals", "projectId": PROJECT_A, "portfolioId": pf_id, "asOfDate": "2024-01-03"},
        ).json()
        assert hist_sig["persisted"] is False
        assert hist_sig["readOnlyHistorical"] is True

        # P2-1b: Replaying historical Jan 4 MUST return Jan 4's exact snapshot (600001.SH @ 1.1M), NOT Jan 8's current holdings!
        replay_jan4 = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "update", "projectId": PROJECT_A, "portfolioId": pf_id, "asOfDate": "2024-01-04"},
        )
        assert replay_jan4.status_code == 200, replay_jan4.text
        r4 = replay_jan4.json()
        assert r4["idempotent"] is True
        assert r4["historicalReplay"] is True
        assert abs(r4["nav"] - 1_100_000.0) < 1e-6
        assert abs(r4["holdingsValue"] - 1_100_000.0) < 1e-6
        assert list(r4["holdings"].keys()) == ["600001.SH"]
        assert abs(r4["holdings"]["600001.SH"]["marketValue"] - 1_100_000.0) < 1e-6
        assert abs((r4["cash"] + sum(h["marketValue"] for h in r4["holdings"].values())) - r4["nav"]) < 1e-6
        assert len(r4["navHistory"]) == 1
        assert r4["navHistory"][0]["tradeDate"] == "2024-01-04"
        assert r4["nextDaySignals"]["asOfDate"] == "2024-01-04"

        # Same-day idempotent replay on latest date (Jan 8) marks historicalReplay=False
        replay_jan8 = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "update", "projectId": PROJECT_A, "portfolioId": pf_id, "asOfDate": "2024-01-08"},
        ).json()
        assert replay_jan8["idempotent"] is True
        assert replay_jan8["historicalReplay"] is False
        assert len(replay_jan8["navHistory"]) == 3
        assert list(replay_jan8["holdings"].keys()) == ["600002.SH"]

        # Unsettled earlier date (Jan 2) is rejected with 400
        unsettled_past = client.post(
            "/v2/quant/paper",
            headers=AUTH_HEADERS,
            json={"action": "update", "projectId": PROJECT_A, "portfolioId": pf_id, "asOfDate": "2024-01-02"},
        )
        assert unsettled_past.status_code == 400
        assert unsettled_past.json()["error"]["code"] == INVALID_QUANT_PARAMS
