"""Adversarial test suite for V2-AC-5 (G-01, G-03, G-07) — cn_backtest_v2.py."""

from __future__ import annotations

import datetime as dt

import numpy as np
import polars as pl
import pytest

from quant_engine.engines.cn_backtest_v2 import _simulate_cn_portfolio, run_cn_portfolio_backtest


def _make_dates(n: int, start: dt.date = dt.date(2023, 1, 2)) -> list[str]:
    out: list[str] = []
    cur = start
    while len(out) < n:
        if cur.weekday() < 5:
            out.append(cur.isoformat())
        cur += dt.timedelta(days=1)
    return out


def _build_microstructure_fixture(n_dates: int = 40) -> tuple[pl.DataFrame, list[str]]:
    """Synthesize an A-share panel with 4 explicit adversarial microstructure events:

    - Stock A (600001.SH): one-tick limit-up on day t=11 (when signal on t=10 targets buying A),
      plus an ex-dividend split (adj_factor jumps 1.0 -> 2.0 on day 11) to verify raw vs adj separation!
    - Stock B (600002.SH): held from day 1, signal sells B on t=10 -> hits 2 consecutive limit-downs
      on days t=11 & t=12, finally tradable on day t=13 open at a deep loss.
    - Stock C (600003.SH): held from day 1, signal sells C on t=10 -> suspended for 3 full days
      (t=11, t=12, t=13), finally resumes on day t=14 open at a -25% gap down.
    - Stock D (600004.SH): chronically low liquidity (ADV_20 = 400,000 CNY) to trigger strong
      market impact and participation rate breaches at 1e7 / 1e8 capital tiers.
    - Stocks E..J (600005..600010.SH): liquid normal stocks (+ ST stock K & newly listed stock L).
    """
    dates = _make_dates(n_dates)
    symbols = [
        "600001.SH",  # A: limit-up buy block
        "600002.SH",  # B: 2x limit-down locked sell
        "600003.SH",  # C: 3-day suspended locked sell
        "600004.SH",  # D: low ADV_20 illiquid stock
        "600005.SH",  # E: liquid normal
        "600006.SH",  # F: liquid normal
        "600007.SH",  # G: liquid normal
        "600008.SH",  # H: liquid normal
        "600009.SH",  # K: ST stock (must be excluded)
        "600010.SH",  # L: newly listed (list_days < 60, must be excluded)
    ]
    n_syms = len(symbols)
    industries = ["Tech", "Tech", "Consumer", "Consumer", "Bank", "Bank", "Pharma", "Pharma", "Energy", "Energy"]

    rng = np.random.Generator(np.random.PCG64(202605))

    raw_open = np.full((n_dates, n_syms), 10.0, dtype=np.float64)
    raw_close = np.full((n_dates, n_syms), 10.0, dtype=np.float64)
    adj_factor = np.ones((n_dates, n_syms), dtype=np.float64)
    limit_up = np.full((n_dates, n_syms), 11.0, dtype=np.float64)
    limit_down = np.full((n_dates, n_syms), 9.0, dtype=np.float64)
    is_suspended = np.zeros((n_dates, n_syms), dtype=bool)
    is_st = np.zeros((n_dates, n_syms), dtype=bool)
    list_days = np.full((n_dates, n_syms), 500.0, dtype=np.float64)
    adv_20 = np.full((n_dates, n_syms), 5e8, dtype=np.float64)
    float_mv = np.full((n_dates, n_syms), 2e10, dtype=np.float64)
    bp = np.full((n_dates, n_syms), 0.5, dtype=np.float64)
    score = np.zeros((n_dates, n_syms), dtype=np.float64)

    # Stock K is ST, Stock L is newly listed
    is_st[:, 8] = True
    list_days[:, 9] = 15.0
    # Stock D has tiny ADV_20 (400,000 CNY)
    adv_20[:, 3] = 4e5

    # Generate gentle positive drift baseline for all stocks
    for s in range(n_syms):
        float_mv[:, s] = 5e9 * (1.4**s)
        bp[:, s] = 0.2 + 0.1 * s
        for t in range(1, n_dates):
            r = 0.002 + float(rng.normal(0.0, 0.012))
            r = max(-0.05, min(0.05, r))
            prev_c = raw_close[t - 1, s]
            raw_open[t, s] = round(prev_c * (1.0 + 0.3 * r), 4)
            raw_close[t, s] = round(prev_c * (1.0 + r), 4)
            pct = 0.05 if is_st[t, s] else 0.10
            limit_up[t, s] = round(prev_c * (1.0 + pct), 2)
            limit_down[t, s] = round(prev_c * (1.0 - pct), 2)

    # --- Event 1: Stock A (idx 0) one-tick limit-up on day t=1 (initial build!) + ex-dividend adj_factor=2.0 ---
    # Simulate a 2-for-1 stock split on day t=1 (raw price halves, adj_factor doubles to 2.0),
    # and the raw open opens right at raw limit_up (+10% over split-adjusted prev raw ref)!
    adj_factor[1:, 0] = 2.0
    split_ref = round(raw_close[0, 0] / 2.0, 2)
    lu_a1 = round(split_ref * 1.10, 2)
    ld_a1 = round(split_ref * 0.90, 2)
    limit_up[1, 0] = lu_a1
    limit_down[1, 0] = ld_a1
    raw_open[1, 0] = lu_a1  # one-tick limit-up in RAW price space!
    raw_close[1, 0] = lu_a1
    for t in range(2, n_dates):
        prev_c = raw_close[t - 1, 0]
        raw_open[t, 0] = round(prev_c * 1.005, 4)
        raw_close[t, 0] = round(prev_c * 1.01, 4)
        limit_up[t, 0] = round(prev_c * 1.10, 2)
        limit_down[t, 0] = round(prev_c * 0.90, 2)

    # --- Event 2: Stock B (idx 1) hits 2 consecutive limit-downs on t=11, t=12, tradable on t=13 ---
    for t in (11, 12):
        prev_c = raw_close[t - 1, 1]
        ld = round(prev_c * 0.90, 2)
        limit_up[t, 1] = round(prev_c * 1.10, 2)
        limit_down[t, 1] = ld
        raw_open[t, 1] = ld
        raw_close[t, 1] = ld
    # Day 13: B opens tradable (-4% below day 12 close, strictly above limit_down)
    prev_b12 = raw_close[12, 1]
    limit_up[13, 1] = round(prev_b12 * 1.10, 2)
    limit_down[13, 1] = round(prev_b12 * 0.90, 2)
    raw_open[13, 1] = round(prev_b12 * 0.96, 2)
    raw_close[13, 1] = round(prev_b12 * 0.95, 2)
    for t in range(14, n_dates):
        prev_c = raw_close[t - 1, 1]
        raw_open[t, 1] = round(prev_c * 1.001, 4)
        raw_close[t, 1] = round(prev_c * 1.002, 4)
        limit_up[t, 1] = round(prev_c * 1.10, 2)
        limit_down[t, 1] = round(prev_c * 0.90, 2)

    # --- Event 3: Stock C (idx 2) suspended 3 days (t=11, 12, 13), resumes t=14 with -25% gap ---
    c_halt_price = raw_close[10, 2]
    for t in (11, 12, 13):
        is_suspended[t, 2] = True
        raw_open[t, 2] = c_halt_price
        raw_close[t, 2] = c_halt_price
        limit_up[t, 2] = round(c_halt_price * 1.10, 2)
        limit_down[t, 2] = round(c_halt_price * 0.90, 2)
    # Day 14: resumes tradable at -25% below halt close (and limit_down expanded or normal non-limit open)
    is_suspended[14, 2] = False
    raw_open[14, 2] = round(c_halt_price * 0.75, 2)
    raw_close[14, 2] = round(c_halt_price * 0.74, 2)
    limit_down[14, 2] = round(c_halt_price * 0.65, 2)
    limit_up[14, 2] = round(c_halt_price * 1.35, 2)
    for t in range(15, n_dates):
        prev_c = raw_close[t - 1, 2]
        raw_open[t, 2] = round(prev_c * 1.001, 4)
        raw_close[t, 2] = round(prev_c * 1.002, 4)
        limit_up[t, 2] = round(prev_c * 1.10, 2)
        limit_down[t, 2] = round(prev_c * 0.90, 2)

    # --- Signal schedule (rebalanceDays=5 -> signals at t=0, 5, 10, 15, ... executed at t=1, 6, 11, 16, ...) ---
    # Phase 1a (t=0..4): topK=3 selects A (limit-up on t=1 -> blocked, 1/3 stays cash!), B, C (+ high-scoring ST/new filtered!)
    score[:5, :] = 0.0
    score[:5, 0] = 10.0  # A -> blocked by limit-up on t=1 open!
    score[:5, 1] = 8.0   # B bought on t=1
    score[:5, 2] = 7.5   # C bought on t=1
    score[:5, 8] = 99.0  # ST stock K -> must be filtered out
    score[:5, 9] = 98.0  # Newly listed L -> must be filtered out

    # Phase 1b (t=5..9): topK=3 selects B, C, D (buys illiquid D using leftover cash on t=6)
    score[5:10, :] = 0.0
    score[5:10, 1] = 8.0
    score[5:10, 2] = 7.5
    score[5:10, 3] = 7.0
    score[5:10, 8] = 99.0
    score[5:10, 9] = 98.0

    # Phase 2 (t=10..14): signal at t=10 rotates OUT of B, C and INTO D, E, F
    score[10:15, :] = 0.0
    score[10:15, 3] = 9.0   # D kept
    score[10:15, 4] = 8.5   # E
    score[10:15, 5] = 8.0   # F
    score[10:15, 1] = -5.0  # B -> sell signal on t=10 -> locked t=11, t=12 -> sells t=13!
    score[10:15, 2] = -5.0  # C -> sell signal on t=10 -> suspended t=11,12,13 -> sells t=14!
    score[10:15, 8] = 99.0
    score[10:15, 9] = 98.0

    # Phase 3 (t=15..end): rotate periodically between D, E, F, G, H so there is steady turnover for capacity test
    for t in range(15, n_dates):
        block = (t // 5) % 2
        score[t, :] = 0.0
        if block == 0:
            score[t, 3] = 9.0
            score[t, 5] = 8.0
            score[t, 6] = 7.0
        else:
            score[t, 3] = 9.0
            score[t, 4] = 8.0
            score[t, 7] = 7.0

    df = pl.DataFrame(
        {
            "date": np.repeat(dates, n_syms),
            "symbol": np.tile(symbols, n_dates),
            "industry_sw1": np.tile(industries, n_dates),
            "open": raw_open.ravel(),
            "close": raw_close.ravel(),
            "adj_factor": adj_factor.ravel(),
            "limit_up": limit_up.ravel(),
            "limit_down": limit_down.ravel(),
            "is_suspended": is_suspended.ravel(),
            "is_st": is_st.ravel(),
            "list_days": list_days.ravel(),
            "adv_20": adv_20.ravel(),
            "float_mv": float_mv.ravel(),
            "bp": bp.ravel(),
            "score": score.ravel(),
        }
    )
    return df, dates


def test_v2_ac5_adv1_and_adv2_limit_up_block_and_locked_sell_carryover() -> None:
    """V2-AC-5 Adversarial 1 & 2: Limit-up buy blocked (0 shares, cash retained);
    2-day limit-down & 3-day suspension sells strictly locked and executed on 3rd/4th open."""
    df, dates = _build_microstructure_fixture(n_dates=40)

    res = run_cn_portfolio_backtest(
        df,
        config={
            "scoreColumn": "score",
            "topK": 3,
            "rebalanceMode": "periodic",
            "rebalanceDays": 5,
            "excludeSt": True,
            "excludeSuspended": True,
            "minListDays": 60,
            "stampDutyBps": 5.0,
            "commissionBps": 2.5,
            "slippageBps": 5.0,
            "impactCoeff": 0.15,
            "capitalTiers": [1e6, 1e7, 1e8],
            "walkForwardSplits": 2,
            "embargoPeriods": 2,
            "runSensitivity": True,
        },
    )

    assert res["priceBasisDisclosure"]["statusPriceBasis"] == "raw_unadjusted"
    assert res["priceBasisDisclosure"]["returnPriceBasis"] == "computed_from_adj_factor"

    # --- Adversarial 1: Stock A (600001.SH) blocked buy on day 1 (one-tick limit-up + ex-dividend split) ---
    d1 = dates[1]
    a_day1_trades = [t for t in res["trades"] if t["symbol"] == "600001.SH" and t["date"] == d1]
    assert len(a_day1_trades) == 1
    assert a_day1_trades[0]["status"] == "blocked_buy"
    assert a_day1_trades[0]["reason"] == "limit_up"
    assert a_day1_trades[0]["filledShares"] == 0.0

    blocked_a = [e for e in res["blockedBuyEvents"] if e["symbol"] == "600001.SH" and e["date"] == d1]
    assert len(blocked_a) == 1 and blocked_a[0]["reason"] == "limit_up"

    # Cash must strictly retain A's uninvested 1/3 budget on day 1 (~333k out of 1M)
    nav_1 = res["navCurve"][1]["nav"]
    cash_1 = res["navCurve"][1]["cash"]
    assert cash_1 > 0.30 * nav_1
    day1_filled = [t for t in res["trades"] if t["date"] == d1 and t["status"] == "filled"]
    assert abs(cash_1 - (1e6 - sum(t["execNotional"] + t["commission"] for t in day1_filled))) < 1e-6

    # ST stock K (600009.SH) and newly-listed stock L (600010.SH) must NEVER be bought
    st_or_new_fills = [
        t for t in res["trades"] if t["symbol"] in ("600009.SH", "600010.SH") and t["filledShares"] > 0.0
    ]
    assert len(st_or_new_fills) == 0

    # --- Adversarial 2a: Stock B (600002.SH) locked on days 11 & 12 (limit_down), sold on day 13 open ---
    b_locked = [e for e in res["lockedSellEvents"] if e["symbol"] == "600002.SH"]
    assert [e["date"] for e in b_locked] == [dates[11], dates[12]]
    assert all(e["reason"] == "limit_down" for e in b_locked)
    b_sells_filled = [
        t
        for t in res["trades"]
        if t["symbol"] == "600002.SH" and t["side"] == "SELL" and t["status"] == "filled" and t["date"] >= dates[11]
    ]
    assert len(b_sells_filled) == 1
    assert b_sells_filled[0]["date"] == dates[13]
    # Verify B sold at day 13 crashed price (far below day 10 close ~10)
    b_day10_close = float(df.filter((pl.col("date") == dates[10]) & (pl.col("symbol") == "600002.SH"))["close"][0])
    assert b_sells_filled[0]["adjOpen"] < b_day10_close * 0.80

    # --- Adversarial 2b: Stock C (600003.SH) locked on days 11, 12, 13 (suspended), sold on day 14 open ---
    c_locked = [e for e in res["lockedSellEvents"] if e["symbol"] == "600003.SH"]
    assert [e["date"] for e in c_locked] == [dates[11], dates[12], dates[13]]
    assert all(e["reason"] == "suspended" for e in c_locked)
    c_sells_filled = [
        t
        for t in res["trades"]
        if t["symbol"] == "600003.SH" and t["side"] == "SELL" and t["status"] == "filled" and t["date"] >= dates[11]
    ]
    assert len(c_sells_filled) == 1
    assert c_sells_filled[0]["date"] == dates[14]
    c_day10_close = float(df.filter((pl.col("date") == dates[10]) & (pl.col("symbol") == "600003.SH"))["close"][0])
    assert abs(c_sells_filled[0]["adjOpen"] / c_day10_close - 0.75) < 0.01


def test_v2_ac5_adv3_stamp_duty_reconciliation_and_capacity_monotonicity() -> None:
    """V2-AC-5 Adversarial 3: Exact buy/sell fee accounting (< 1e-6) & 3-tier capacity monotonicity."""
    df, _ = _build_microstructure_fixture(n_dates=45)

    res = run_cn_portfolio_backtest(
        df,
        config={
            "scoreColumn": "score",
            "topK": 3,
            "rebalanceMode": "periodic",
            "rebalanceDays": 5,
            "stampDutyBps": 5.0,
            "commissionBps": 2.5,
            "slippageBps": 5.0,
            "impactCoeff": 0.15,
            "impactCap": 0.05,
            "maxParticipationRate": 0.10,
            "capitalTiers": [1e6, 1e7, 1e8],
            "runSensitivity": False,
        },
    )

    filled_trades = [t for t in res["trades"] if t["status"] == "filled"]
    assert len(filled_trades) >= 6

    # Verify per-trade fee rules: BUY has 0 stamp duty; SELL has 5bps stamp duty; both have 2.5bps commission
    buy_trades = [t for t in filled_trades if t["side"] == "BUY"]
    sell_trades = [t for t in filled_trades if t["side"] == "SELL"]
    assert len(buy_trades) > 0 and len(sell_trades) > 0

    for tr in buy_trades:
        assert tr["stampDuty"] == 0.0
        assert abs(tr["commission"] - tr["execNotional"] * 2.5e-4) < 1e-9
    for tr in sell_trades:
        assert abs(tr["stampDuty"] - tr["execNotional"] * 5.0e-4) < 1e-9
        assert abs(tr["commission"] - tr["execNotional"] * 2.5e-4) < 1e-9

    # Initial empty-portfolio build on day 1 MUST incur buy fees (no V1 free-entry bug)
    day1_buys = [t for t in buy_trades if t["date"] == res["navCurve"][1]["date"]]
    assert len(day1_buys) > 0
    assert sum(t["commission"] + t["fixedSlippage"] + t["impactSlippage"] for t in day1_buys) > 0.0

    # Trade-by-trade cost reconciliation against portfolio NAV PnL must be < 1e-6!
    recon = res["costReconciliation"]
    sum_trades_cost = sum(t["totalCost"] for t in filled_trades)
    assert abs(sum_trades_cost - recon["sumTradeTotalCost"]) < 1e-8
    assert recon["reconciliationDiff"] < 1e-6, f"Cost reconciliation diff too large: {recon['reconciliationDiff']}"
    assert recon["maxNavIdentityError"] < 1e-6

    # Three-tier capital capacity curve: [1e6, 1e7, 1e8]
    tiers = res["capacityTiers"]
    assert [t["capital"] for t in tiers] == [1e6, 1e7, 1e8]

    # Slippage and impact strictly monotonically increasing
    assert tiers[0]["avgImpactBps"] < tiers[1]["avgImpactBps"] < tiers[2]["avgImpactBps"]
    assert tiers[0]["avgSlippageBps"] < tiers[1]["avgSlippageBps"] < tiers[2]["avgSlippageBps"]

    # Annualized net return strictly monotonically non-increasing (and degrades on illiquid stock D)
    assert tiers[0]["cagr"] >= tiers[1]["cagr"] >= tiers[2]["cagr"]
    assert tiers[0]["cagr"] > tiers[2]["cagr"]

    # High capital tier breaches maxParticipationRate on illiquid stock D
    assert tiers[2]["liquidityConstrained"] is True
    assert tiers[2]["liquidityBreachCount"] > 0


def _synth_wfo_panel(n_dates: int = 120, n_syms: int = 24, seed: int = 808) -> pl.DataFrame:
    """Synthesize a clean multi-factor A-share panel for Purged WFO, Attribution & Determinism tests."""
    rng = np.random.Generator(np.random.PCG64(seed))
    dates = _make_dates(n_dates)
    symbols = [f"{600100 + i:06d}.SH" for i in range(n_syms)]
    industries = ["Tech", "Finance", "Consumer", "Healthcare"]
    sym_ind = [industries[i % len(industries)] for i in range(n_syms)]

    f1 = rng.normal(0.0, 1.0, size=(n_dates, n_syms))
    f2 = rng.normal(0.0, 1.0, size=(n_dates, n_syms))
    f3 = rng.normal(0.0, 1.0, size=(n_dates, n_syms))

    raw_open = np.full((n_dates, n_syms), 15.0, dtype=np.float64)
    raw_close = np.full((n_dates, n_syms), 15.0, dtype=np.float64)
    adj_factor = np.ones((n_dates, n_syms), dtype=np.float64)
    float_mv = np.zeros((n_dates, n_syms), dtype=np.float64)
    bp = np.zeros((n_dates, n_syms), dtype=np.float64)
    adv_20 = np.full((n_dates, n_syms), 2e8, dtype=np.float64)

    base_mv = np.exp(rng.normal(22.5, 1.0, size=n_syms))
    base_bp = rng.uniform(0.2, 1.2, size=n_syms)

    for t in range(n_dates):
        float_mv[t] = base_mv * (1.0 + 0.02 * rng.normal(0.0, 1.0, size=n_syms))
        bp[t] = np.clip(base_bp + 0.05 * rng.normal(0.0, 1.0, size=n_syms), 0.1, 3.0)
        if t > 0:
            # True alpha in f1, modest signal in f2, noise in f3
            r = 0.0028 * f1[t - 1] + 0.0010 * f2[t - 1] + rng.normal(0.0002, 0.015, size=n_syms)
            r = np.clip(r, -0.07, 0.07)
            raw_open[t] = raw_close[t - 1] * (1.0 + 0.2 * r)
            raw_close[t] = raw_close[t - 1] * (1.0 + r)

    return pl.DataFrame(
        {
            "date": np.repeat(dates, n_syms),
            "symbol": np.tile(symbols, n_dates),
            "industry_sw1": np.tile(sym_ind, n_dates),
            "open": raw_open.ravel(),
            "close": raw_close.ravel(),
            "adj_factor": adj_factor.ravel(),
            "float_mv": float_mv.ravel(),
            "bp": bp.ravel(),
            "adv_20": adv_20.ravel(),
            "f1": f1.ravel(),
            "f2": f2.ravel(),
            "f3": f3.ravel(),
        }
    )


def _negate_window_data(df: pl.DataFrame, start_date: str) -> pl.DataFrame:
    """Negate all factor values and invert daily returns strictly on dates >= start_date."""
    pdf = df.sort(["symbol", "date"]).to_pandas()
    for sym, grp in pdf.groupby("symbol", sort=False):
        idx = grp.index.to_numpy()
        d_arr = grp["date"].to_numpy()
        c_arr = grp["close"].to_numpy(copy=True)
        o_arr = grp["open"].to_numpy(copy=True)
        orig_c = c_arr.copy()
        orig_o = o_arr.copy()
        for k in range(1, len(idx)):
            if d_arr[k] >= start_date:
                # Invert both overnight and close-to-close returns strictly from start_date onward
                r_oc = orig_o[k] / orig_c[k - 1] - 1.0
                r_cc = orig_c[k] / orig_c[k - 1] - 1.0
                o_arr[k] = c_arr[k - 1] * max(0.2, 1.0 - r_oc)
                c_arr[k] = c_arr[k - 1] * max(0.2, 1.0 - r_cc)
        pdf.loc[idx, "open"] = o_arr
        pdf.loc[idx, "close"] = c_arr

    mask = pdf["date"] >= start_date
    for fcol in ("f1", "f2", "f3"):
        pdf.loc[mask, fcol] = -pdf.loc[mask, fcol]
    return pl.from_pandas(pdf)


@pytest.mark.parametrize("combine_method", ["rolling_icir", "ridge", "lightgbm"])
def test_v2_ac5_adv4_true_purged_wfo_and_is_only_sensitivity(combine_method: str) -> None:
    """V2-AC-5 Adversarial 4: Negating test window leaves training-selected params & weights 100% invariant;
    sensitivity strictly scoped to in_sample_only."""
    df = _synth_wfo_panel(n_dates=110, n_syms=20, seed=909)
    cfg = {
        "factorColumns": ["f1", "f2", "f3"],
        "combineMethod": combine_method,
        "topK": 6,
        "rebalanceMode": "periodic",
        "rebalanceDays": 5,
        "forwardHorizon": 5,
        "walkForwardSplits": 3,
        "embargoPeriods": 3,
        "oosRatio": 0.30,
        "capitalTiers": [1e6, 1e7],
        "runSensitivity": True,
    }

    base = run_cn_portfolio_backtest(df, config=cfg)
    assert base["sensitivityScope"] == "in_sample_only"
    assert base["sensitivity"]["sensitivityScope"] == "in_sample_only"
    assert len(base["sensitivity"]["grid"]) > 0
    folds_base = base["walkForward"]["folds"]
    assert len(folds_base) == 3

    # 1. Negate the ENTIRE final fold test window -> ALL 3 folds' train params & weights must be 100% identical!
    last_fold_start = folds_base[-1]["testStartDate"]
    df_neg_last = _negate_window_data(df, last_fold_start)
    res_neg_last = run_cn_portfolio_backtest(df_neg_last, config=cfg)

    for fb, fn in zip(folds_base, res_neg_last["walkForward"]["folds"]):
        assert fb["selectedParams"] == fn["selectedParams"], f"Fold {fb['fold']} params changed after negating final test!"
        for k in fb["lockedFactorWeights"]:
            assert abs(fb["lockedFactorWeights"][k] - fn["lockedFactorWeights"][k]) < 1e-12
    # Final fold's OOS return MUST change (confirming test window actually changed)
    assert folds_base[-1]["testTotalReturn"] != res_neg_last["walkForward"]["folds"][-1]["testTotalReturn"]

    # 2. Negate the ENTIRE OOS region starting at Fold 1 testStartDate -> Fold 1 train params/weights & IS sensitivity 100% identical!
    oos_start_date = folds_base[0]["testStartDate"]
    df_neg_oos = _negate_window_data(df, oos_start_date)
    res_neg_oos = run_cn_portfolio_backtest(df_neg_oos, config=cfg)

    assert folds_base[0]["selectedParams"] == res_neg_oos["walkForward"]["folds"][0]["selectedParams"]
    for k in folds_base[0]["lockedFactorWeights"]:
        assert abs(folds_base[0]["lockedFactorWeights"][k] - res_neg_oos["walkForward"]["folds"][0]["lockedFactorWeights"][k]) < 1e-12
    assert base["sensitivity"]["grid"] == res_neg_oos["sensitivity"]["grid"]


def test_v2_ac5_style_attribution_identity_and_3run_determinism() -> None:
    """V2-AC-5 Style Attribution exact identity (< 1e-6) & G-07 3-run determinism (< 1e-10)."""
    df = _synth_wfo_panel(n_dates=90, n_syms=24, seed=707)
    cfg = {
        "factorColumns": ["f1", "f2", "f3"],
        "combineMethod": "lightgbm",
        "topK": 6,
        "rebalanceMode": "overlapping",
        "rebalanceDays": 5,
        "bufferPct": 0.10,
        "forwardHorizon": 5,
        "walkForwardSplits": 3,
        "embargoPeriods": 3,
        "capitalTiers": [1e6, 1e7, 1e8],
        "runSensitivity": True,
    }

    runs = [run_cn_portfolio_backtest(df, config=cfg) for _ in range(3)]
    base = runs[0]

    # Style & industry attribution identity (< 1e-6)
    attr = base["styleAttribution"]
    assert set(attr["averageStyleExposures"].keys()) == {"size", "bp", "momentum", "vol"}
    reconstructed = attr["styleAttribution"] + attr["industryAttribution"] + attr["residualAlpha"]
    assert abs(attr["totalExcessReturn"] - reconstructed) < 1e-6
    assert attr["identityError"] < 1e-6
    assert abs(sum(attr["styleBreakdown"].values()) - attr["styleAttribution"]) < 1e-6
    assert abs(sum(attr["industryBreakdown"].values()) - attr["industryAttribution"]) < 1e-6
    assert len(attr["daily"]) == 89
    for day in attr["daily"]:
        day_sum = day["styleAttribution"] + day["industryAttribution"] + day["residualAlpha"]
        assert abs(day["excessReturn"] - day_sum) < 1e-6

    # 3-run determinism (< 1e-10)
    for other in runs[1:]:
        assert abs(base["finalNav"] - other["finalNav"]) < 1e-10
        assert abs(base["metrics"]["cagr"] - other["metrics"]["cagr"]) < 1e-10
        assert abs(base["metrics"]["sharpe"] - other["metrics"]["sharpe"]) < 1e-10
        assert base["walkForward"]["folds"] == other["walkForward"]["folds"]
        assert abs(base["styleAttribution"]["residualAlpha"] - other["styleAttribution"]["residualAlpha"]) < 1e-10
        for t_a, t_b in zip(base["capacityTiers"], other["capacityTiers"]):
            assert abs(t_a["cagr"] - t_b["cagr"]) < 1e-10
            assert abs(t_a["avgImpactBps"] - t_b["avgImpactBps"]) < 1e-10


def test_v2_ac5_inferred_ex_rights_limit_prices_bilateral_regression() -> None:
    """P1-A Regression: Without explicit limit_up/limit_down columns, 2:1 ex-rights day uses
    ref_pre_close = raw_close[t-1] * adj_factor[t-1] / adj_factor[t] (and honours pre_close).

    - Held stock A splits 2:1 (raw 20 -> 10, adj_factor 1 -> 2, 0% true adj return) with sell signal:
      must SELL cleanly on ex-rights open (NEVER falsely locked as limit_down).
    - Target stock B splits 2:1 (raw 20.12 -> ref 10.06, true limit-up round(10.06*1.10, 2)=11.07):
      buy signal on ex-rights day must be 100% BLOCKED as limit_up (filledShares == 0).
    """
    n_dates = 15
    dates = _make_dates(n_dates, start=dt.date(2024, 1, 2))
    symbols = ["600001.SH", "600002.SH", "600003.SH"]  # A, B, C
    n_syms = 3

    raw_open = np.full((n_dates, n_syms), 20.0, dtype=np.float64)
    raw_close = np.full((n_dates, n_syms), 20.0, dtype=np.float64)
    adj_factor = np.ones((n_dates, n_syms), dtype=np.float64)
    score = np.zeros((n_dates, n_syms), dtype=np.float64)

    # Stock B sits at raw 20.12 before split so ex-rights ref is 10.06 -> limit_up = round(10.06*1.10, 2) = 11.07
    raw_open[:, 1] = 20.12
    raw_close[:, 1] = 20.12

    # Day 6 (index 6): 2:1 ex-rights split on both A and B (adj_factor 1.0 -> 2.0)
    adj_factor[6:, 0] = 2.0
    adj_factor[6:, 1] = 2.0

    # A opens flat at ex-rights ref 10.0 (true adj return 0%)
    raw_open[6:, 0] = 10.0
    raw_close[6:, 0] = 10.0

    # B opens right at TRUE ex-rights limit-up 11.07 (adj 22.14) on day 6, normal thereafter
    raw_open[6, 1] = 11.07
    raw_close[6, 1] = 11.07
    raw_open[7:, 1] = 11.10
    raw_close[7:, 1] = 11.15

    # Signal schedule (rebalanceDays=5 -> signals at t=0, 5, 10 -> exec at t=1, 6, 11)
    # t=0..4: hold A (topK=1)
    score[:5, 0] = 10.0
    score[:5, 1] = 1.0
    score[:5, 2] = 0.0
    # t=5..9: rotate OUT of A and INTO B on day 6 (ex-rights day!)
    score[5:10, 0] = -5.0
    score[5:10, 1] = 10.0
    score[5:10, 2] = 0.0
    # t=10..end: hold C
    score[10:, 2] = 10.0

    # Intentionally OMIT limit_up and limit_down columns!
    df_no_limits = pl.DataFrame(
        {
            "date": np.repeat(dates, n_syms),
            "symbol": np.tile(symbols, n_dates),
            "open": raw_open.ravel(),
            "close": raw_close.ravel(),
            "adj_factor": adj_factor.ravel(),
            "adv_20": np.full(n_dates * n_syms, 5e8, dtype=np.float64),
            "score": score.ravel(),
        }
    )

    cfg = {
        "scoreColumn": "score",
        "topK": 1,
        "rebalanceMode": "periodic",
        "rebalanceDays": 5,
        "capitalTiers": [1e6],
        "runSensitivity": False,
    }
    res = run_cn_portfolio_backtest(df_no_limits, config=cfg)

    assert res["priceBasisDisclosure"]["limitPriceSource"] == "inferred_from_ex_rights_ref_close"

    d6 = dates[6]
    # 1. Held A must SELL cleanly on day 6 (ZERO false limit_down lock!)
    a_locked = [e for e in res["lockedSellEvents"] if e["symbol"] == "600001.SH"]
    assert len(a_locked) == 0, f"Held stock A was falsely locked on ex-rights day: {a_locked}"
    a_sells = [t for t in res["trades"] if t["symbol"] == "600001.SH" and t["side"] == "SELL" and t["date"] == d6]
    assert len(a_sells) == 1 and a_sells[0]["status"] == "filled" and a_sells[0]["filledShares"] > 0.0

    # 2. Target B must be 100% BLOCKED as limit_up on day 6 (filledShares == 0)
    b_day6 = [t for t in res["trades"] if t["symbol"] == "600002.SH" and t["date"] == d6]
    assert len(b_day6) == 1
    assert b_day6[0]["status"] == "blocked_buy"
    assert b_day6[0]["reason"] == "limit_up"
    assert b_day6[0]["filledShares"] == 0.0

    # 3. Also verify explicit pre_close column takes priority when provided
    pre_close = np.full((n_dates, n_syms), 20.0, dtype=np.float64)
    pre_close[:, 1] = 20.12
    pre_close[6:, 0] = 10.0
    pre_close[6, 1] = 10.06
    pre_close[7:, 1] = 11.07
    df_with_pre_close = df_no_limits.with_columns(pl.Series("pre_close", pre_close.ravel()))
    res_pc = run_cn_portfolio_backtest(df_with_pre_close, config=cfg)
    assert res_pc["priceBasisDisclosure"]["limitPriceSource"] == "inferred_from_pre_close"
    assert len([e for e in res_pc["lockedSellEvents"] if e["symbol"] == "600001.SH"]) == 0
    b_pc_d6 = [t for t in res_pc["trades"] if t["symbol"] == "600002.SH" and t["date"] == d6]
    assert len(b_pc_d6) == 1 and b_pc_d6[0]["status"] == "blocked_buy" and b_pc_d6[0]["reason"] == "limit_up"


def test_f03_causal_adv_no_execution_day_lookahead_and_conservative_cap() -> None:
    """F-03 Regression: Missing signal-day ADV NEVER reads execution-day ADV; uses prior causal ADV or conservative impact_cap."""
    # n_dates=10 with rebalanceDays=5 yields exactly two rebalance bars: t=1 (t_sig=0) and t=6 (t_sig=5).
    n_dates = 10
    dates = _make_dates(n_dates, start=dt.date(2024, 1, 2))
    symbols = ["600001.SH", "600002.SH", "600003.SH"]
    n_syms = len(symbols)

    raw_open = np.full((n_dates, n_syms), 10.0, dtype=np.float64)
    raw_close = np.full((n_dates, n_syms), 10.0, dtype=np.float64)
    for t in range(1, n_dates):
        raw_open[t] = raw_close[t - 1] * np.array([1.002, 1.001, 1.0005])
        raw_close[t] = raw_open[t] * np.array([1.003, 1.002, 1.0005])
    adj_factor = np.ones((n_dates, n_syms), dtype=np.float64)
    limit_up = raw_close * 1.10
    limit_down = raw_close * 0.90
    is_suspended = np.zeros((n_dates, n_syms), dtype=bool)
    is_st = np.zeros((n_dates, n_syms), dtype=bool)
    list_days = np.full((n_dates, n_syms), 500.0, dtype=np.float64)
    sigma_20 = np.full((n_dates, n_syms), 0.02, dtype=np.float64)

    # Rebalance schedule (rebalanceDays=5, topK=1):
    # t_sig=0 -> exec t=1: BUY stock 0
    # t_sig=5 -> exec t=6: SELL stock 0, BUY stock 1
    score = np.zeros((n_dates, n_syms), dtype=np.float64)
    score[:5, 0] = 10.0
    score[5:, 1] = 10.0

    # --- Case 1: No valid ADV on tau <= t_sig for BUY (t=1, t=6) and SELL (t=6) ---
    # Mutate ONLY execution day t=6 ADV (1e4 vs 1e8) for both stock 0 (SELL) and stock 1 (BUY)
    adv_lo = np.full((n_dates, n_syms), np.nan, dtype=np.float64)
    adv_hi = np.full((n_dates, n_syms), np.nan, dtype=np.float64)
    adv_lo[6, 0] = 1e4
    adv_lo[6, 1] = 1e4
    adv_hi[6, 0] = 1e8
    adv_hi[6, 1] = 1e8

    sim_kwargs: dict[str, object] = dict(
        dates=dates,
        symbols=symbols,
        scores_mat=score,
        raw_open=raw_open,
        adj_open=raw_open,
        adj_close=raw_close,
        limit_up=limit_up,
        limit_down=limit_down,
        is_suspended=is_suspended,
        is_st=is_st,
        list_days=list_days,
        sigma_20=sigma_20,
        initial_capital=1e6,
        top_k=1,
        weighting="equal",
        rebalance_mode="periodic",
        rebalance_days=5,
        buffer_pct=0.0,
        exclude_st=True,
        exclude_suspended=True,
        min_list_days=60,
        commission_bps=2.5,
        stamp_duty_bps=5.0,
        slippage_bps=5.0,
        impact_coeff=0.15,
        impact_cap=0.05,
        max_participation_rate=0.10,
        ann_factor=252.0,
        risk_free_rate=0.02,
    )

    sim_lo = _simulate_cn_portfolio(adv_20=adv_lo, **sim_kwargs)
    sim_hi = _simulate_cn_portfolio(adv_20=adv_hi, **sim_kwargs)

    assert sim_lo["missingAdvConservativeCount"] == 3
    assert sim_hi["missingAdvConservativeCount"] == 3
    assert sim_lo["liquidityBreachCount"] == 3
    assert sim_lo["finalNav"] == sim_hi["finalNav"]
    assert sim_lo["avgImpactBps"] == sim_hi["avgImpactBps"]
    assert sim_lo["costReconciliation"]["reconciliationDiff"] < 1e-10
    assert sim_lo["costReconciliation"]["maxNavIdentityError"] < 1e-10

    assert len(sim_lo["trades"]) == 3 and len(sim_hi["trades"]) == 3
    sides = [tr["side"] for tr in sim_lo["trades"]]
    assert sides == ["BUY", "SELL", "BUY"]
    for tr_lo, tr_hi in zip(sim_lo["trades"], sim_hi["trades"]):
        assert tr_lo["advSource"] == "missing_pre_open_conservative_cap"
        assert tr_lo["participationRate"] is None
        assert tr_lo["impactRate"] == 0.05
        assert tr_lo["impactRate"] == tr_hi["impactRate"]
        assert tr_lo["execPrice"] == tr_hi["execPrice"]
        assert tr_lo["totalCost"] == tr_hi["totalCost"]

    # Also test day-1 execution-day ADV mutation (t_sig=0 is NaN, mutate adv_20[1] 1e4 vs 1e8)
    adv_d1_lo = np.full((n_dates, n_syms), np.nan, dtype=np.float64)
    adv_d1_hi = np.full((n_dates, n_syms), np.nan, dtype=np.float64)
    adv_d1_lo[1, 0] = 1e4
    adv_d1_hi[1, 0] = 1e8
    sim_d1_lo = _simulate_cn_portfolio(adv_20=adv_d1_lo, end_t=2, **sim_kwargs)
    sim_d1_hi = _simulate_cn_portfolio(adv_20=adv_d1_hi, end_t=2, **sim_kwargs)
    assert sim_d1_lo["missingAdvConservativeCount"] == 1
    assert sim_d1_lo["finalNav"] == sim_d1_hi["finalNav"]
    assert sim_d1_lo["avgImpactBps"] == sim_d1_hi["avgImpactBps"]
    assert sim_d1_lo["trades"][0]["impactRate"] == 0.05
    assert sim_d1_lo["trades"][0]["execPrice"] == sim_d1_hi["trades"][0]["execPrice"]
    assert sim_d1_lo["trades"][0]["totalCost"] == sim_d1_hi["trades"][0]["totalCost"]

    # Public run_cn_portfolio_backtest API verification
    def _build_panel(adv_mat: np.ndarray) -> pl.DataFrame:
        return pl.DataFrame(
            {
                "date": np.repeat(dates, n_syms),
                "symbol": np.tile(symbols, n_dates),
                "open": raw_open.ravel(),
                "close": raw_close.ravel(),
                "adj_factor": adj_factor.ravel(),
                "limit_up": limit_up.ravel(),
                "limit_down": limit_down.ravel(),
                "adv_20": adv_mat.ravel(),
                "sigma_20": sigma_20.ravel(),
                "score": score.ravel(),
            }
        )

    pub_cfg = {
        "scoreColumn": "score",
        "topK": 1,
        "rebalanceMode": "periodic",
        "rebalanceDays": 5,
        "stampDutyBps": 5.0,
        "commissionBps": 2.5,
        "slippageBps": 5.0,
        "impactCoeff": 0.15,
        "impactCap": 0.05,
        "maxParticipationRate": 0.10,
        "capitalTiers": [1e6],
        "runSensitivity": False,
    }
    pub_lo = run_cn_portfolio_backtest(_build_panel(adv_lo), config=pub_cfg)
    pub_hi = run_cn_portfolio_backtest(_build_panel(adv_hi), config=pub_cfg)

    assert pub_lo["microstructureSummary"]["missingAdvConservativeCount"] == 3
    assert pub_hi["microstructureSummary"]["missingAdvConservativeCount"] == 3
    assert pub_lo["capacityTiers"][0]["missingAdvConservativeCount"] == 3
    assert any("保守冲击滑点上限" in w for w in pub_lo["warnings"])
    assert pub_lo["finalNav"] == pub_hi["finalNav"]
    assert pub_lo["microstructureSummary"]["avgImpactBps"] == pub_hi["microstructureSummary"]["avgImpactBps"]
    assert pub_lo["costReconciliation"]["reconciliationDiff"] < 1e-10
    for tr_lo, tr_hi in zip(pub_lo["trades"], pub_hi["trades"]):
        assert tr_lo["advSource"] == "missing_pre_open_conservative_cap"
        assert tr_lo["participationRate"] is None
        assert tr_lo["impactRate"] == 0.05
        assert tr_lo["execPrice"] == tr_hi["execPrice"]
        assert tr_lo["totalCost"] == tr_hi["totalCost"]

    # --- Case 2: t_sig=5 ADV is NaN, but t_sig-1=4 has valid prior causal ADV (2e6) ---
    # Mutating execution day t=6 ADV (1e4 vs 1e8) MUST produce ZERO difference and reuse 2e6!
    adv_prior_lo = np.full((n_dates, n_syms), np.nan, dtype=np.float64)
    adv_prior_lo[0, :] = 5e7  # valid on day 0 for initial buy at t=1
    adv_prior_lo[4, 0] = 2e6  # prior causal ADV at t_sig-1 for SELL stock 0 at t=6
    adv_prior_lo[4, 1] = 2e6  # prior causal ADV at t_sig-1 for BUY stock 1 at t=6
    # t_sig=5 explicitly missing!
    adv_prior_lo[5, 0] = np.nan
    adv_prior_lo[5, 1] = np.nan
    adv_prior_hi = adv_prior_lo.copy()
    adv_prior_lo[6, 0] = 1e4
    adv_prior_lo[6, 1] = 1e4
    adv_prior_hi[6, 0] = 1e8
    adv_prior_hi[6, 1] = 1e8

    res_prior_lo = run_cn_portfolio_backtest(_build_panel(adv_prior_lo), config=pub_cfg)
    res_prior_hi = run_cn_portfolio_backtest(_build_panel(adv_prior_hi), config=pub_cfg)

    assert res_prior_lo["microstructureSummary"]["missingAdvConservativeCount"] == 0
    assert res_prior_lo["finalNav"] == res_prior_hi["finalNav"]
    assert res_prior_lo["microstructureSummary"]["avgImpactBps"] == res_prior_hi["microstructureSummary"]["avgImpactBps"]
    assert res_prior_lo["costReconciliation"]["reconciliationDiff"] < 1e-10

    day6_lo = [tr for tr in res_prior_lo["trades"] if tr["date"] == dates[6]]
    day6_hi = [tr for tr in res_prior_hi["trades"] if tr["date"] == dates[6]]
    assert len(day6_lo) == 2 and {tr["side"] for tr in day6_lo} == {"SELL", "BUY"}
    for tr_lo, tr_hi in zip(day6_lo, day6_hi):
        assert tr_lo["advSource"] == "prior_causal_adv_20"
        expected_rho = tr_lo["grossNotional"] / 2e6
        assert abs(tr_lo["participationRate"] - expected_rho) < 1e-12
        assert tr_lo["impactRate"] == tr_hi["impactRate"]
        assert tr_lo["execPrice"] == tr_hi["execPrice"]
        assert tr_lo["totalCost"] == tr_hi["totalCost"]
