"""Deterministic DuckDB experiment registry and 5-veto red-team hard critic engine.

Implements Quant Agent V2 Sprint 3 Module 1:
- Cross-process safe DuckDB storage (`RLock` + `fcntl.flock` + short-lived connections)
- Deterministic config/experiment fingerprints and strictly monotonic `trialsCount`
  with exact idempotency for identical `(projectId, market, mode, configFingerprint, dataFingerprint)`
- Strict cross-project isolation (404 when missing, 403 `QUANT_CRITIC_REJECTED` across projects)
- Historical return-series Pearson correlation deduplication (`check_duplicate`)
- Deterministic 5-veto backend hard critic rule engine (`evaluate_critic_rules` & `record_review`)
  that refuses `approved` (409 `QUANT_CRITIC_REJECTED`) whenever any hard red line is triggered.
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
from pathlib import Path
from typing import Any, Iterator, Mapping, Sequence

import duckdb
import numpy as np

from ..engines import stats as qstats
from ..errors import (
    INVALID_QUANT_PARAMS,
    QUANT_CRITIC_REJECTED,
    QUANT_LAKE_UNAVAILABLE,
    QuantEngineError,
    require,
)

DEFAULT_LAKE_ROOT = "/var/lib/quant-lake"
DEFAULT_DRAWDOWN_TOLERANCE = -0.25
DEFAULT_DUPLICATE_THRESHOLD = 0.85

CRITIC_RULE_NAMES: tuple[str, ...] = (
    "top5pct_return_concentration",
    "statistical_multiple_testing",
    "friction_and_liquidity_capacity",
    "tail_and_crisis_drawdown",
    "duplicate_return_correlation",
)

CRITIC_CHECK_STATUSES: tuple[str, ...] = (
    "passed",
    "triggered",
    "not_applicable",
    "insufficient_evidence",
)

_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_VALID_REVIEW_VERDICTS: frozenset[str] = frozenset({"approved", "rejected", "waived"})
_LOCKS: dict[str, threading.RLock] = {}
_LOCKS_GUARD = threading.Lock()

_EXPERIMENTS_DDL = """
CREATE TABLE IF NOT EXISTS experiments (
    experiment_id VARCHAR PRIMARY KEY,
    project_id VARCHAR NOT NULL,
    market VARCHAR NOT NULL,
    mode VARCHAR NOT NULL,
    hypothesis VARCHAR,
    dsl_expressions_json VARCHAR NOT NULL,
    config_json VARCHAR NOT NULL,
    config_fingerprint VARCHAR NOT NULL,
    data_fingerprint VARCHAR NOT NULL,
    oos_metrics_json VARCHAR NOT NULL,
    daily_returns_json VARCHAR NOT NULL,
    daily_dates_json VARCHAR NOT NULL,
    dsr DOUBLE,
    pbo DOUBLE,
    t_stat_newey_west DOUBLE,
    trials_count INTEGER NOT NULL,
    critic_precheck_json VARCHAR NOT NULL,
    review_status VARCHAR NOT NULL DEFAULT 'pending',
    review_verdict VARCHAR,
    review_notes VARCHAR,
    triggered_rules_json VARCHAR NOT NULL DEFAULT '[]',
    reviewed_at VARCHAR,
    created_at VARCHAR NOT NULL,
    updated_at VARCHAR NOT NULL,
    extra_json VARCHAR NOT NULL DEFAULT '{}'
)
"""

_EXPERIMENTS_IDX_DDL = """
CREATE INDEX IF NOT EXISTS idx_experiments_project_market
ON experiments (project_id, market, created_at)
"""

_TRIAL_RESERVATIONS_DDL = """
CREATE TABLE IF NOT EXISTS experiment_trial_reservations (
    experiment_id VARCHAR PRIMARY KEY,
    project_id VARCHAR NOT NULL,
    market VARCHAR NOT NULL,
    trials_count INTEGER NOT NULL,
    created_at VARCHAR NOT NULL
)
"""

_TRIAL_RESERVATIONS_IDX_DDL = """
CREATE INDEX IF NOT EXISTS idx_trial_res_project_market
ON experiment_trial_reservations (project_id, market)
"""

_SELECT_COLUMNS = (
    "experiment_id, project_id, market, mode, hypothesis, "
    "dsl_expressions_json, config_json, config_fingerprint, data_fingerprint, "
    "oos_metrics_json, daily_returns_json, daily_dates_json, "
    "dsr, pbo, t_stat_newey_west, trials_count, critic_precheck_json, "
    "review_status, review_verdict, review_notes, triggered_rules_json, "
    "reviewed_at, created_at, updated_at, extra_json"
)


def _utc_now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat()


def _is_finite_number(value: Any) -> bool:
    if value is None or isinstance(value, bool):
        return False
    if isinstance(value, (int, float, np.integer, np.floating)):
        return math.isfinite(float(value))
    return False


def _to_finite_float(value: Any) -> float | None:
    if not _is_finite_number(value):
        return None
    f = float(value)
    return 0.0 if f == 0.0 else f


def _clean_float(value: Any, digits: int | None = None) -> float | None:
    f = _to_finite_float(value)
    if f is None:
        return None
    if digits is not None:
        f = round(f, digits)
        if f == 0.0:
            return 0.0
    return f


def _to_plain_data(obj: Any) -> Any:
    """Recursively convert Pydantic/NumPy/Path/date values into strict JSON-safe primitives."""
    if obj is None or isinstance(obj, (bool, str, int)):
        return obj
    if isinstance(obj, float):
        if not math.isfinite(obj):
            return None
        return 0.0 if obj == 0.0 else obj
    if isinstance(obj, np.bool_):
        return bool(obj)
    if isinstance(obj, np.integer):
        return int(obj)
    if isinstance(obj, np.floating):
        f = float(obj)
        if not math.isfinite(f):
            return None
        return 0.0 if f == 0.0 else f
    if isinstance(obj, np.ndarray):
        return [_to_plain_data(x) for x in obj.tolist()]
    if isinstance(obj, Path):
        return str(obj)
    if isinstance(obj, (dt.date, dt.datetime)):
        return obj.isoformat()
    model_dump = getattr(obj, "model_dump", None)
    if callable(model_dump):
        return _to_plain_data(model_dump(mode="json"))
    if isinstance(obj, Mapping):
        return {str(k): _to_plain_data(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple, set)):
        return [_to_plain_data(v) for v in obj]
    item_fn = getattr(obj, "item", None)
    if callable(item_fn):
        return _to_plain_data(item_fn())
    return str(obj)


def _canonical_json(obj: Any) -> str:
    return json.dumps(_to_plain_data(obj), ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def _sanitize_returns_and_dates(
    daily_returns: Sequence[Any] | None,
    daily_dates: Sequence[Any] | None = None,
) -> tuple[list[float], list[str]]:
    raw_rets = list(daily_returns or [])
    raw_dates = list(daily_dates) if daily_dates is not None else []
    if raw_dates and len(raw_dates) == len(raw_rets):
        clean_rets: list[float] = []
        clean_dates: list[str] = []
        for d, r in zip(raw_dates, raw_rets):
            fv = _to_finite_float(r)
            ds = str(d).strip() if d is not None else ""
            if fv is not None and ds:
                clean_rets.append(fv)
                clean_dates.append(ds)
        return clean_rets, clean_dates
    clean_rets = [fv for r in raw_rets if (fv := _to_finite_float(r)) is not None]
    return clean_rets, []


def resolve_lake_root(root: str | Path | None = None) -> Path:
    """Resolve lake root: explicit `root` -> `QUANT_LAKE_ROOT` -> `QUANT_LAKE_DIR` -> `/var/lib/quant-lake`."""
    if root is not None:
        raw: str | Path = root
    else:
        env_root = os.environ.get("QUANT_LAKE_ROOT")
        env_dir = os.environ.get("QUANT_LAKE_DIR")
        if env_root is not None and env_root.strip():
            raw = env_root.strip()
        elif env_dir is not None and env_dir.strip():
            raw = env_dir.strip()
        else:
            raw = DEFAULT_LAKE_ROOT
    return Path(raw).expanduser().resolve()


def is_registry_storage_explicitly_configured() -> bool:
    """Return True when QUANT_LAKE_ROOT or QUANT_LAKE_DIR is explicitly set in environment."""
    return bool(
        (os.environ.get("QUANT_LAKE_ROOT") or "").strip()
        or (os.environ.get("QUANT_LAKE_DIR") or "").strip()
    )


def _validate_substantive_text(value: Any, *, min_len: int, min_unique_chars: int, label: str) -> str:
    require(
        isinstance(value, str),
        INVALID_QUANT_PARAMS,
        f"{label} 必须为字符串。",
        {"field": label},
    )
    cleaned = value.strip()
    compact = re.sub(r"\s+", "", cleaned)
    require(
        len(compact) >= min_len and len(set(compact)) >= min_unique_chars,
        INVALID_QUANT_PARAMS,
        f"{label} 必须提供有实质内容的说明（至少 {min_len} 个非空白字符且不少于 {min_unique_chars} 种不同字符）。",
        {"field": label, "minLength": min_len, "minUniqueChars": min_unique_chars},
    )
    return cleaned


def _validate_iso_calendar_date(value: Any, label: str) -> str:
    require(
        isinstance(value, str) and bool(_ISO_DATE_RE.match(value.strip())),
        INVALID_QUANT_PARAMS,
        f"{label} 必须为合法 YYYY-MM-DD 日期。",
        {"field": label},
    )
    s = value.strip()
    try:
        dt.date.fromisoformat(s)
    except ValueError:
        raise QuantEngineError(
            INVALID_QUANT_PARAMS,
            f"{label} 不是合法日历日期：{s}。",
            {"field": label, "value": s},
            status_code=400,
        ) from None
    return s


def validate_waiver_payload(
    waiver: Any,
    *,
    required_rules: Sequence[str] = (),
    require_not_expired: bool = True,
    today_iso: str | None = None,
) -> dict[str, Any]:
    """Validate structured risk waiver fields and enforce coverage over all blocking rules."""
    plain = _to_plain_data(waiver)
    require(
        isinstance(plain, Mapping),
        INVALID_QUANT_PARAMS,
        "waived 结论必须提供结构化 waiver 对象（包含 waivedRules、riskJustification、acceptedBy、basis、expiresAt、ruleExplanations）。",
        {"field": "waiver"},
    )
    allowed_keys = {"waivedRules", "riskJustification", "acceptedBy", "basis", "expiresAt", "ruleExplanations"}
    unknown_keys = sorted(set(plain.keys()) - allowed_keys)
    require(
        not unknown_keys,
        INVALID_QUANT_PARAMS,
        f"waiver 包含未知字段：{', '.join(unknown_keys)}。",
        {"unknownFields": unknown_keys},
    )

    raw_rules = plain.get("waivedRules")
    require(
        isinstance(raw_rules, list) and 1 <= len(raw_rules) <= 20,
        INVALID_QUANT_PARAMS,
        "waiver.waivedRules 必须包含至少 1 条被豁免规则。",
        {"field": "waiver.waivedRules"},
    )
    cleaned_rules: list[str] = []
    seen_rules: set[str] = set()
    for idx, r in enumerate(raw_rules):
        rs = r.strip() if isinstance(r, str) else ""
        require(
            bool(rs) and len(rs) <= 128,
            INVALID_QUANT_PARAMS,
            "waiver.waivedRules 中的规则名必须为 1~128 字符的非空字符串。",
            {"index": idx},
        )
        require(
            rs not in seen_rules,
            INVALID_QUANT_PARAMS,
            f"waiver.waivedRules 不能重复列出规则 \"{rs}\"。",
            {"rule": rs},
        )
        seen_rules.add(rs)
        cleaned_rules.append(rs)

    missing_required = sorted(set(required_rules) - seen_rules)
    if missing_required:
        raise QuantEngineError(
            INVALID_QUANT_PARAMS,
            f"waiver.waivedRules 未完整覆盖全部阻断规则：{', '.join(missing_required)}。",
            {"missingWaivedRules": missing_required, "requiredRules": sorted(set(required_rules))},
            status_code=400,
        )

    risk_justification = _validate_substantive_text(
        plain.get("riskJustification"),
        min_len=20,
        min_unique_chars=6,
        label="waiver.riskJustification",
    )
    accepted_by = _validate_substantive_text(
        plain.get("acceptedBy"),
        min_len=2,
        min_unique_chars=2,
        label="waiver.acceptedBy",
    )
    basis = _validate_substantive_text(
        plain.get("basis"),
        min_len=8,
        min_unique_chars=4,
        label="waiver.basis",
    )
    expires_at = _validate_iso_calendar_date(plain.get("expiresAt"), "waiver.expiresAt")
    eff_today = today_iso or dt.date.today().isoformat()
    if require_not_expired:
        require(
            expires_at >= eff_today,
            INVALID_QUANT_PARAMS,
            f"waiver.expiresAt（{expires_at}）已过期，不得早于当前日期 {eff_today}。",
            {"field": "waiver.expiresAt", "expiresAt": expires_at, "today": eff_today},
        )

    raw_explanations = plain.get("ruleExplanations")
    require(
        isinstance(raw_explanations, Mapping) and len(raw_explanations) > 0,
        INVALID_QUANT_PARAMS,
        "waiver.ruleExplanations 必须逐项解释每条被豁免规则。",
        {"field": "waiver.ruleExplanations"},
    )
    cleaned_explanations: dict[str, str] = {}
    for rule in cleaned_rules:
        exp_text = raw_explanations.get(rule)
        cleaned_explanations[rule] = _validate_substantive_text(
            exp_text,
            min_len=12,
            min_unique_chars=5,
            label=f"waiver.ruleExplanations.{rule}",
        )
    for extra_rule, extra_val in raw_explanations.items():
        rk = str(extra_rule).strip()
        if rk not in cleaned_explanations:
            require(
                rk in seen_rules,
                INVALID_QUANT_PARAMS,
                f"waiver.ruleExplanations 包含未在 waivedRules 中声明的规则 \"{rk}\"。",
                {"rule": rk},
            )

    return {
        "waivedRules": sorted(cleaned_rules),
        "riskJustification": risk_justification,
        "acceptedBy": accepted_by,
        "basis": basis,
        "expiresAt": expires_at,
        "ruleExplanations": {k: cleaned_explanations[k] for k in sorted(cleaned_explanations.keys())},
    }


def is_registry_storage_available(root: str | Path | None = None) -> bool:
    """Return True if the registry directory/DB is writable or creatable without side effects."""
    try:
        target_root = resolve_lake_root(root)
        reg_dir = target_root / "registry"
        db_path = reg_dir / "experiments.duckdb"
        if target_root.exists() and not target_root.is_dir():
            return False
        if reg_dir.exists() and not reg_dir.is_dir():
            return False
        if db_path.exists():
            return db_path.is_file() and os.access(db_path, os.R_OK | os.W_OK)
        if reg_dir.is_dir():
            return os.access(reg_dir, os.W_OK | os.X_OK)
        cur = target_root
        while not cur.exists():
            parent = cur.parent
            if parent == cur:
                return False
            cur = parent
        if not cur.is_dir():
            return False
        return os.access(cur, os.W_OK | os.X_OK)
    except OSError:
        return False


def compute_config_fingerprint(mode: str, config_payload: Mapping[str, Any] | Any) -> str:
    """Compute deterministic SHA-256 over canonical sorted JSON of mode + config (excluding top-level projectId)."""
    plain = _to_plain_data(config_payload)
    if isinstance(plain, dict):
        cleaned: Any = {k: v for k, v in plain.items() if k != "projectId"}
    else:
        cleaned = plain
    canonical = _canonical_json({"mode": str(mode), "config": cleaned})
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def compute_experiment_id(
    project_id: str,
    market: str,
    mode: str,
    config_fingerprint: str,
    data_fingerprint: str,
) -> str:
    """Compute deterministic experiment ID `exp_<sha256[:20]>`."""
    canonical = _canonical_json(
        {
            "projectId": str(project_id),
            "market": str(market),
            "mode": str(mode),
            "configFingerprint": str(config_fingerprint),
            "dataFingerprint": str(data_fingerprint),
        }
    )
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    return f"exp_{digest[:20]}"


def _aligned_pearson_correlation(
    rets_a: Sequence[float],
    dates_a: Sequence[str] | None,
    rets_b: Sequence[float],
    dates_b: Sequence[str] | None,
) -> tuple[float | None, int, str]:
    """Compute Pearson correlation on overlapping dates (>=10) or tail-aligned overlap (>=10), never NaN."""
    has_dates_a = bool(dates_a and len(dates_a) == len(rets_a))
    has_dates_b = bool(dates_b and len(dates_b) == len(rets_b))

    xa: np.ndarray | None = None
    xb: np.ndarray | None = None
    alignment = "tail_aligned"

    if has_dates_a and has_dates_b:
        assert dates_a is not None and dates_b is not None
        map_a = {d: float(r) for d, r in zip(dates_a, rets_a) if d and _is_finite_number(r)}
        map_b = {d: float(r) for d, r in zip(dates_b, rets_b) if d and _is_finite_number(r)}
        common_dates = sorted(set(map_a.keys()) & set(map_b.keys()))
        if len(common_dates) >= 10:
            xa = np.asarray([map_a[d] for d in common_dates], dtype=np.float64)
            xb = np.asarray([map_b[d] for d in common_dates], dtype=np.float64)
            alignment = "date_aligned"

    if xa is None or xb is None:
        fa = np.asarray([float(r) for r in rets_a if _is_finite_number(r)], dtype=np.float64)
        fb = np.asarray([float(r) for r in rets_b if _is_finite_number(r)], dtype=np.float64)
        overlap = int(min(fa.size, fb.size))
        if overlap < 10:
            return None, overlap, "insufficient_overlap"
        xa = fa[-overlap:]
        xb = fb[-overlap:]
        alignment = "tail_aligned"

    n = int(xa.size)
    if n < 10:
        return None, n, "insufficient_overlap"

    std_a = float(np.std(xa, ddof=0))
    std_b = float(np.std(xb, ddof=0))
    if not (math.isfinite(std_a) and math.isfinite(std_b)) or std_a <= 1e-12 or std_b <= 1e-12:
        return None, n, alignment

    da = xa - float(np.mean(xa))
    db = xb - float(np.mean(xb))
    denom = math.sqrt(float(np.dot(da, da) * np.dot(db, db)))
    if not math.isfinite(denom) or denom <= 1e-15:
        return None, n, alignment

    corr = float(np.dot(da, db) / denom)
    if not math.isfinite(corr):
        return None, n, alignment
    corr = max(-1.0, min(1.0, corr))
    return _clean_float(corr, 6), n, alignment


def _extract_capacity_sharpes(oos_metrics: Mapping[str, Any]) -> tuple[float | None, float | None]:
    """Extract (sharpe_1m, sharpe_10m) from oosMetrics direct fields or capacityTiers."""
    cap_1m = _to_finite_float(oos_metrics.get("capacity1mSharpe"))
    cap_10m = _to_finite_float(oos_metrics.get("capacity10mSharpe"))

    tiers = oos_metrics.get("capacityTiers")
    if isinstance(tiers, Sequence) and not isinstance(tiers, (str, bytes)):
        parsed_tiers: list[tuple[float, float]] = []
        for item in tiers:
            if not isinstance(item, Mapping):
                continue
            cap_val = _to_finite_float(item.get("capital"))
            sh_val = _to_finite_float(item.get("sharpe"))
            if cap_val is not None and sh_val is not None:
                parsed_tiers.append((cap_val, sh_val))
        parsed_tiers.sort(key=lambda pair: pair[0])

        if cap_10m is None and parsed_tiers:
            exact_10m = [sh for cap, sh in parsed_tiers if abs(cap - 1e7) <= 1.0]
            if exact_10m:
                cap_10m = exact_10m[0]
            else:
                ge_10m = [sh for cap, sh in parsed_tiers if cap >= 1e7]
                if ge_10m:
                    cap_10m = ge_10m[0]

        if cap_1m is None and parsed_tiers:
            exact_1m = [sh for cap, sh in parsed_tiers if abs(cap - 1e6) <= 1.0]
            if exact_1m:
                cap_1m = exact_1m[0]
            else:
                lt_10m = [sh for cap, sh in parsed_tiers if cap < 1e7]
                if lt_10m:
                    cap_1m = lt_10m[0]

    return cap_1m, cap_10m


def _collect_drawdown_candidates(oos_metrics: Mapping[str, Any]) -> list[tuple[str, float]]:
    """Collect (source, negative_drawdown) pairs from overall metrics & crisis/stress scenarios."""
    candidates: list[tuple[str, float]] = []

    def _add(label: str, raw_val: Any) -> None:
        fv = _to_finite_float(raw_val)
        if fv is not None:
            candidates.append((label, -abs(fv)))

    for key in ("maxDrawdown", "longShortMaxDrawdown", "oosMaxDrawdown", "crisis2022MaxDrawdown"):
        if key in oos_metrics:
            _add(key, oos_metrics.get(key))

    crisis_2022 = oos_metrics.get("2022_rate_hike_drawdown")
    if _is_finite_number(crisis_2022):
        _add("2022_rate_hike_drawdown", crisis_2022)
    elif isinstance(crisis_2022, Mapping):
        if "maxDrawdown" in crisis_2022:
            _add("2022_rate_hike_drawdown.maxDrawdown", crisis_2022.get("maxDrawdown"))
        methods_map = crisis_2022.get("methods")
        if isinstance(methods_map, Mapping):
            for m_name in sorted(methods_map.keys()):
                m_val = methods_map[m_name]
                if isinstance(m_val, Mapping) and "maxDrawdown" in m_val:
                    _add(f"2022_rate_hike_drawdown.{m_name}", m_val.get("maxDrawdown"))
                elif _is_finite_number(m_val):
                    _add(f"2022_rate_hike_drawdown.{m_name}", m_val)

    for nested_key in ("outOfSample", "metrics", "primaryMetrics"):
        nested = oos_metrics.get(nested_key)
        if isinstance(nested, Mapping) and "maxDrawdown" in nested:
            _add(f"{nested_key}.maxDrawdown", nested.get("maxDrawdown"))

    stress_map = oos_metrics.get("stressScenarios")
    if isinstance(stress_map, Mapping):
        for sc_name in sorted(stress_map.keys()):
            sc_val = stress_map[sc_name]
            if _is_finite_number(sc_val):
                _add(f"stressScenarios.{sc_name}", sc_val)
            elif isinstance(sc_val, Mapping):
                if "maxDrawdown" in sc_val:
                    _add(f"stressScenarios.{sc_name}.maxDrawdown", sc_val.get("maxDrawdown"))
                methods_map = sc_val.get("methods")
                if isinstance(methods_map, Mapping):
                    for m_name in sorted(methods_map.keys()):
                        m_val = methods_map[m_name]
                        if isinstance(m_val, Mapping) and "maxDrawdown" in m_val:
                            _add(f"stressScenarios.{sc_name}.{m_name}", m_val.get("maxDrawdown"))
                        elif _is_finite_number(m_val):
                            _add(f"stressScenarios.{sc_name}.{m_name}", m_val)

    stress_rows = oos_metrics.get("stressScenarioRows")
    if isinstance(stress_rows, Sequence) and not isinstance(stress_rows, (str, bytes)):
        for idx, row in enumerate(stress_rows):
            if not isinstance(row, Mapping):
                continue
            sc_name = str(row.get("scenario") or f"row_{idx}")
            m_name = str(row.get("method") or "").strip()
            label = f"stressScenarioRows.{sc_name}.{m_name}" if m_name else f"stressScenarioRows.{sc_name}"
            if "maxDrawdown" in row:
                _add(label, row.get("maxDrawdown"))

    return candidates


def evaluate_critic_rules(
    *,
    daily_returns: Sequence[float] | None = None,
    oos_metrics: Mapping[str, Any] | None = None,
    dsr: float | None = None,
    pbo: float | None = None,
    t_stat_newey_west: float | None = None,
    max_correlation: float | None = None,
    matched_experiment_id: str | None = None,
    drawdown_tolerance: float = DEFAULT_DRAWDOWN_TOLERANCE,
    duplicate_threshold: float = DEFAULT_DUPLICATE_THRESHOLD,
    mode: str | None = None,
    market: str | None = None,
    duplicate_check_performed: bool = False,
    duplicate_compared_count: int | None = None,
) -> dict[str, Any]:
    """Evaluate all 5 deterministic fail-closed hard critic red-line rules without timestamps or side effects.

    Each check reports an explicit 4-state `status`:
    - `passed`: sufficient evidence evaluated and within threshold
    - `triggered`: hard red-line breached (blocks `approved`)
    - `not_applicable`: explicitly audited structural non-applicability with `notApplicableReason` (non-blocking)
    - `insufficient_evidence`: required sample size or metrics missing / NaN-cleaned empty (blocks `approved`)
    """
    metrics = dict(oos_metrics) if isinstance(oos_metrics, Mapping) else {}
    rets = [fv for r in (daily_returns or []) if (fv := _to_finite_float(r)) is not None]
    eff_mode = str(mode).strip() if isinstance(mode, str) and mode.strip() else None

    tol_abs = abs(float(drawdown_tolerance))
    require(
        math.isfinite(tol_abs) and 0.0 < tol_abs <= 1.0,
        INVALID_QUANT_PARAMS,
        "drawdownTolerance 必须在 (-1, 0) 或 (0, 1] 范围内。",
        {"drawdownTolerance": drawdown_tolerance},
    )
    dd_tol = -tol_abs
    dup_thr = float(duplicate_threshold)

    checks: dict[str, dict[str, Any]] = {}
    triggered_rules: list[str] = []
    insufficient_rules: list[str] = []
    not_applicable_rules: list[str] = []

    # 1. top5pct_return_concentration (mandatory across all modes; min 10 finite daily returns)
    r1_triggered = False
    r1_reasons: list[str] = []
    if len(rets) >= 10:
        n = len(rets)
        k = max(1, int(math.ceil(n * 0.05)))
        sorted_rets = sorted(rets)
        remaining = sorted_rets[: n - k]
        rem_nav = float(np.prod(np.maximum(0.0, 1.0 + np.asarray(remaining, dtype=np.float64))))
        rem_total_ret = rem_nav - 1.0
        full_nav = float(np.prod(np.maximum(0.0, 1.0 + np.asarray(rets, dtype=np.float64))))
        full_total_ret = full_nav - 1.0
        if rem_total_ret < -1e-12:
            r1_triggered = True
            r1_reasons.append(
                f"剔除收益最高的 {k} 个交易日（Top 5%）后累计净值收益为 {rem_total_ret:.4%} < 0%，收益过度依赖极端少数交易日。"
            )
        r1_status = "triggered" if r1_triggered else "passed"
        checks["top5pct_return_concentration"] = {
            "rule": "top5pct_return_concentration",
            "status": r1_status,
            "blocking": r1_triggered,
            "triggered": r1_triggered,
            "evaluated": True,
            "minObservations": 10,
            "requiredInputs": ["dailyReturns(>=10 finite)"],
            "missingInputs": [],
            "notApplicableReason": None,
            "observations": n,
            "removedTopDays": k,
            "fullTotalReturn": _clean_float(full_total_ret, 6),
            "remainingTotalReturn": _clean_float(rem_total_ret, 6),
            "remainingNav": _clean_float(rem_nav, 6),
            "reasons": r1_reasons,
        }
    else:
        checks["top5pct_return_concentration"] = {
            "rule": "top5pct_return_concentration",
            "status": "insufficient_evidence",
            "blocking": True,
            "triggered": False,
            "evaluated": False,
            "minObservations": 10,
            "requiredInputs": ["dailyReturns(>=10 finite)"],
            "missingInputs": ["dailyReturns(>=10 finite)"],
            "notApplicableReason": None,
            "observations": len(rets),
            "removedTopDays": 0,
            "fullTotalReturn": None,
            "remainingTotalReturn": None,
            "remainingNav": None,
            "reasons": [
                f"有效有限日收益样本不足（需 >= 10 期，当前 {len(rets)} 期），无法验证 Top 5% 收益集中度红线。"
            ],
        }
        insufficient_rules.append("top5pct_return_concentration")
    if r1_triggered:
        triggered_rules.append("top5pct_return_concentration")

    # 2. statistical_multiple_testing (mandatory across all modes; requires finite tStatNeweyWest AND dsr; pbo checked when present)
    eff_t_nw = _to_finite_float(t_stat_newey_west)
    if eff_t_nw is None:
        eff_t_nw = _to_finite_float(metrics.get("tStatNeweyWest"))
    eff_dsr = _to_finite_float(dsr)
    if eff_dsr is None:
        eff_dsr = _to_finite_float(metrics.get("dsr"))
    eff_pbo = _to_finite_float(pbo)
    if eff_pbo is None:
        eff_pbo = _to_finite_float(metrics.get("pbo"))

    r2_reasons: list[str] = []
    r2_missing: list[str] = []
    if eff_t_nw is None:
        r2_missing.append("tStatNeweyWest")
    elif abs(eff_t_nw) < 2.0:
        r2_reasons.append(f"|tStatNeweyWest|={abs(eff_t_nw):.4f} < 2.0，未通过自相关稳健显著性门槛。")
    if eff_dsr is None:
        r2_missing.append("dsr")
    elif eff_dsr < 0.85:
        r2_reasons.append(f"DSR={eff_dsr:.4f} < 0.85，未通过多重检验修正夏普概率门槛。")
    if eff_pbo is not None and eff_pbo > 0.50:
        r2_reasons.append(f"CSCV-PBO={eff_pbo:.4f} > 0.50，样本外回测过拟合概率超限。")

    r2_triggered = len(r2_reasons) > 0
    if r2_triggered:
        r2_status = "triggered"
        r2_evaluated = True
        r2_blocking = True
        triggered_rules.append("statistical_multiple_testing")
    elif r2_missing:
        r2_status = "insufficient_evidence"
        r2_evaluated = False
        r2_blocking = True
        r2_reasons.append(
            f"缺少必需多重检验统计指标（{', '.join(r2_missing)}），无法验证统计显著性红线。"
        )
        insufficient_rules.append("statistical_multiple_testing")
    else:
        r2_status = "passed"
        r2_evaluated = True
        r2_blocking = False

    checks["statistical_multiple_testing"] = {
        "rule": "statistical_multiple_testing",
        "status": r2_status,
        "blocking": r2_blocking,
        "triggered": r2_triggered,
        "evaluated": r2_evaluated,
        "requiredInputs": ["tStatNeweyWest", "dsr"],
        "optionalInputs": ["pbo"],
        "missingInputs": r2_missing,
        "notApplicableReason": None,
        "tStatNeweyWest": _clean_float(eff_t_nw, 6),
        "dsr": _clean_float(eff_dsr, 6),
        "pbo": _clean_float(eff_pbo, 6),
        "reasons": r2_reasons,
    }

    # 3. friction_and_liquidity_capacity (requires friction/capacity/liquidity stress evidence; portfolio mode accepts net cost-dragged sharpe)
    friction_tiers = metrics.get("frictionTiers") if isinstance(metrics.get("frictionTiers"), Mapping) else {}
    zero_tier = friction_tiers.get("zero_friction") if isinstance(friction_tiers.get("zero_friction"), Mapping) else {}
    stress_tier = (
        friction_tiers.get("stress_2x_friction")
        if isinstance(friction_tiers.get("stress_2x_friction"), Mapping)
        else {}
    )
    zero_sharpe = _to_finite_float(metrics.get("zeroFrictionSharpe"))
    if zero_sharpe is None:
        zero_sharpe = _to_finite_float(zero_tier.get("sharpe"))
    stress_2x_sharpe = _to_finite_float(metrics.get("stress2xSharpe"))
    if stress_2x_sharpe is None:
        stress_2x_sharpe = _to_finite_float(stress_tier.get("sharpe"))

    cap_1m_sharpe, cap_10m_sharpe = _extract_capacity_sharpes(metrics)

    micro = metrics.get("microstructureSummary") if isinstance(metrics.get("microstructureSummary"), Mapping) else {}
    blocked_rate = _to_finite_float(metrics.get("blockedRate"))
    blocked_buy = _to_finite_float(metrics.get("blockedBuyCount"))
    if blocked_buy is None:
        blocked_buy = _to_finite_float(micro.get("blockedBuyCount"))
    locked_sell = _to_finite_float(metrics.get("lockedSellCount"))
    if locked_sell is None:
        locked_sell = _to_finite_float(micro.get("lockedSellCount"))
    filled_trades = _to_finite_float(metrics.get("filledTradeCount"))
    if filled_trades is None:
        filled_trades = _to_finite_float(micro.get("filledTradeCount"))
    if blocked_rate is None and (blocked_buy is not None or locked_sell is not None):
        b_cnt = blocked_buy or 0.0
        l_cnt = locked_sell or 0.0
        f_cnt = filled_trades or 0.0
        total_attempts = f_cnt + b_cnt + l_cnt
        blocked_rate = ((b_cnt + l_cnt) / max(1.0, total_attempts)) if total_attempts > 0.0 else 0.0

    total_cost_drag = _to_finite_float(metrics.get("totalCostDrag"))
    net_cost_sharpe = _to_finite_float(metrics.get("sharpe")) if total_cost_drag is not None else None
    has_direct_friction_evidence = any(v is not None for v in (stress_2x_sharpe, cap_10m_sharpe, blocked_rate))
    has_portfolio_cost_evidence = eff_mode == "portfolio" and total_cost_drag is not None and net_cost_sharpe is not None

    r3_reasons: list[str] = []
    friction_decay: float | None = None
    if stress_2x_sharpe is not None:
        if zero_sharpe is not None and zero_sharpe > 0.0:
            friction_decay = (zero_sharpe - stress_2x_sharpe) / zero_sharpe
        if stress_2x_sharpe <= 0.0:
            r3_reasons.append(f"2× 摩擦净夏普为 {stress_2x_sharpe:.4f} <= 0，无法承受交易摩擦。")
        elif friction_decay is not None and friction_decay > 0.50 and stress_2x_sharpe < 0.5:
            r3_reasons.append(
                f"2× 摩擦净夏普 {stress_2x_sharpe:.4f} 相对零摩擦 {zero_sharpe:.4f} 衰减 {friction_decay:.1%} (>50%) 且低于 0.5。"
            )

    capacity_decay: float | None = None
    if cap_10m_sharpe is not None:
        if cap_1m_sharpe is not None and cap_1m_sharpe > 0.0:
            capacity_decay = (cap_1m_sharpe - cap_10m_sharpe) / cap_1m_sharpe
        if cap_10m_sharpe <= 0.0:
            r3_reasons.append(f"1000 万资金容量档净夏普为 {cap_10m_sharpe:.4f} <= 0，流动性容量不足。")
        elif capacity_decay is not None and capacity_decay > 0.50 and cap_10m_sharpe < 0.5:
            r3_reasons.append(
                f"1000 万资金容量档夏普 {cap_10m_sharpe:.4f} 相对 100 万档 {cap_1m_sharpe:.4f} 衰减 {capacity_decay:.1%} (>50%) 且低于 0.5。"
            )

    if blocked_rate is not None and blocked_rate > 0.30:
        r3_reasons.append(f"涨跌停/停牌不可交易拦截率 {blocked_rate:.2%} > 30%，实盘可成交性严重不足。")

    if has_portfolio_cost_evidence and net_cost_sharpe is not None and net_cost_sharpe <= 0.0:
        r3_reasons.append(f"组合扣费后净夏普为 {net_cost_sharpe:.4f} <= 0（成本拖累 {total_cost_drag:.4%}），无法覆盖再平衡成本。")

    r3_triggered = len(r3_reasons) > 0
    r3_has_evidence = has_direct_friction_evidence or has_portfolio_cost_evidence
    if r3_triggered:
        r3_status = "triggered"
        r3_evaluated = True
        r3_blocking = True
        r3_missing: list[str] = []
        triggered_rules.append("friction_and_liquidity_capacity")
    elif r3_has_evidence:
        r3_status = "passed"
        r3_evaluated = True
        r3_blocking = False
        r3_missing = []
    else:
        r3_status = "insufficient_evidence"
        r3_evaluated = False
        r3_blocking = True
        r3_missing = ["stress2xSharpe|capacity10mSharpe|blockedRate"]
        r3_reasons.append(
            "缺少 2× 摩擦净夏普、1000 万资金容量档夏普或涨跌停拦截率等实盘摩擦/流动性审计证据，无法通过红队门禁。"
        )
        insufficient_rules.append("friction_and_liquidity_capacity")

    checks["friction_and_liquidity_capacity"] = {
        "rule": "friction_and_liquidity_capacity",
        "status": r3_status,
        "blocking": r3_blocking,
        "triggered": r3_triggered,
        "evaluated": r3_evaluated,
        "requiredInputs": (
            ["stress2xSharpe|capacity10mSharpe|blockedRate|totalCostDrag+sharpe"]
            if eff_mode == "portfolio"
            else ["stress2xSharpe|capacity10mSharpe|blockedRate"]
        ),
        "missingInputs": r3_missing,
        "notApplicableReason": None,
        "zeroFrictionSharpe": _clean_float(zero_sharpe, 6),
        "stress2xSharpe": _clean_float(stress_2x_sharpe, 6),
        "frictionDecayRatio": _clean_float(friction_decay, 6),
        "capacity1mSharpe": _clean_float(cap_1m_sharpe, 6),
        "capacity10mSharpe": _clean_float(cap_10m_sharpe, 6),
        "capacityDecayRatio": _clean_float(capacity_decay, 6),
        "blockedRate": _clean_float(blocked_rate, 6),
        "totalCostDrag": _clean_float(total_cost_drag, 6),
        "reasons": r3_reasons,
    }

    # 4. tail_and_crisis_drawdown (mandatory across all modes; requires >=1 finite drawdown metric)
    dd_candidates = _collect_drawdown_candidates(metrics)
    r4_reasons: list[str] = []
    breaches: list[dict[str, Any]] = []
    worst_dd: float | None = None
    worst_source: str | None = None
    for label, dd_neg in dd_candidates:
        if worst_dd is None or dd_neg < worst_dd:
            worst_dd = dd_neg
            worst_source = label
        if dd_neg < dd_tol:
            breaches.append({"source": label, "drawdown": _clean_float(dd_neg, 6)})
            r4_reasons.append(f"{label} 最大回撤 {dd_neg:.2%} 击穿容忍线 {dd_tol:.2%}。")
    r4_triggered = len(breaches) > 0
    if r4_triggered:
        r4_status = "triggered"
        r4_evaluated = True
        r4_blocking = True
        r4_missing: list[str] = []
        triggered_rules.append("tail_and_crisis_drawdown")
    elif len(dd_candidates) > 0:
        r4_status = "passed"
        r4_evaluated = True
        r4_blocking = False
        r4_missing = []
    else:
        r4_status = "insufficient_evidence"
        r4_evaluated = False
        r4_blocking = True
        r4_missing = ["maxDrawdown|crisisDrawdown"]
        r4_reasons.append("缺少最大回撤或危机压力情景回撤指标，无法验证尾部风控容忍线。")
        insufficient_rules.append("tail_and_crisis_drawdown")

    checks["tail_and_crisis_drawdown"] = {
        "rule": "tail_and_crisis_drawdown",
        "status": r4_status,
        "blocking": r4_blocking,
        "triggered": r4_triggered,
        "evaluated": r4_evaluated,
        "requiredInputs": ["maxDrawdown|crisisDrawdown"],
        "missingInputs": r4_missing,
        "notApplicableReason": None,
        "drawdownTolerance": _clean_float(dd_tol, 6),
        "worstDrawdown": _clean_float(worst_dd, 6),
        "worstSource": worst_source,
        "breaches": breaches,
        "reasons": r4_reasons,
    }

    # 5. duplicate_return_correlation (requires >=10 non-degenerate returns; only audited not_applicable when 0 prior comparable experiments)
    eff_max_corr = _to_finite_float(max_correlation)
    rets_std = float(np.std(np.asarray(rets, dtype=np.float64), ddof=0)) if len(rets) >= 10 else 0.0
    candidate_series_valid = len(rets) >= 10 and math.isfinite(rets_std) and rets_std > 1e-12
    r5_reasons: list[str] = []
    r5_not_applicable_reason: str | None = None
    r5_missing: list[str] = []

    if eff_max_corr is not None:
        r5_triggered = eff_max_corr > dup_thr
        r5_evaluated = True
        if r5_triggered:
            r5_status = "triggered"
            r5_blocking = True
            matched_hint = f"（匹配实验 {matched_experiment_id}）" if matched_experiment_id else ""
            r5_reasons.append(
                f"与库内既有策略日收益最高相关性 {eff_max_corr:.4f} > {dup_thr:.2f}{matched_hint}，属于重复/高度共线试探。"
            )
            triggered_rules.append("duplicate_return_correlation")
        else:
            r5_status = "passed"
            r5_blocking = False
    elif not candidate_series_valid:
        r5_triggered = False
        r5_evaluated = False
        r5_status = "insufficient_evidence"
        r5_blocking = True
        r5_missing = ["dailyReturns(>=10 finite, non-constant)"]
        r5_reasons.append(
            f"有效日收益样本不足（需 >= 10 期且标准差 > 0，当前 {len(rets)} 期），无法完成历史策略相关性查重。"
        )
        insufficient_rules.append("duplicate_return_correlation")
    elif duplicate_check_performed and (duplicate_compared_count == 0):
        r5_triggered = False
        r5_evaluated = True
        r5_status = "not_applicable"
        r5_blocking = False
        r5_not_applicable_reason = "no_prior_comparable_experiments_in_project_market"
        not_applicable_rules.append("duplicate_return_correlation")
    else:
        r5_triggered = False
        r5_evaluated = False
        r5_status = "insufficient_evidence"
        r5_blocking = True
        r5_missing = ["duplicateCheckCorrelation"]
        r5_reasons.append("尚未完成有效的历史日收益相关性查重（或无法与既有样本算出有限相关系数），禁止直接批准。")
        insufficient_rules.append("duplicate_return_correlation")

    checks["duplicate_return_correlation"] = {
        "rule": "duplicate_return_correlation",
        "status": r5_status,
        "blocking": r5_blocking,
        "triggered": r5_triggered,
        "evaluated": r5_evaluated,
        "minObservations": 10,
        "requiredInputs": ["dailyReturns(>=10 finite, non-constant)", "duplicateCheck"],
        "missingInputs": r5_missing,
        "notApplicableReason": r5_not_applicable_reason,
        "comparedCount": int(duplicate_compared_count) if duplicate_compared_count is not None else None,
        "threshold": _clean_float(dup_thr, 6),
        "maxCorrelation": _clean_float(eff_max_corr, 6),
        "matchedExperimentId": matched_experiment_id,
        "reasons": r5_reasons,
    }

    sorted_triggered = sorted(triggered_rules)
    sorted_insufficient = sorted(insufficient_rules)
    sorted_not_applicable = sorted(not_applicable_rules)
    sorted_blocking = sorted(set(sorted_triggered) | set(sorted_insufficient))
    return {
        "passed": len(sorted_blocking) == 0,
        "triggeredRules": sorted_triggered,
        "insufficientEvidenceRules": sorted_insufficient,
        "notApplicableRules": sorted_not_applicable,
        "blockingRules": sorted_blocking,
        "checks": checks,
        "thresholds": {
            "top5pctMinRemainingReturn": 0.0,
            "minAbsTStatNeweyWest": 2.0,
            "minDsr": 0.85,
            "maxPbo": 0.50,
            "minStress2xSharpe": 0.0,
            "maxFrictionDecayRatio": 0.50,
            "minCapacity10mSharpe": 0.0,
            "maxCapacityDecayRatio": 0.50,
            "maxBlockedRate": 0.30,
            "drawdownTolerance": _clean_float(dd_tol, 6),
            "maxDuplicateCorrelation": _clean_float(dup_thr, 6),
        },
    }


def format_red_team_review(exp: Mapping[str, Any]) -> dict[str, Any]:
    """Build standardized redTeamReview payload for both reviewed and pending experiments."""
    review_status = str(exp.get("reviewStatus") or "pending")
    extra = exp.get("extra") if isinstance(exp.get("extra"), Mapping) else {}
    waiver = extra.get("waiver") if isinstance(extra.get("waiver"), Mapping) else None
    precheck = exp.get("criticPrecheck") if isinstance(exp.get("criticPrecheck"), Mapping) else {}
    if review_status in _VALID_REVIEW_VERDICTS:
        return {
            "experimentId": exp.get("experimentId"),
            "status": review_status,
            "reviewStatus": review_status,
            "verdict": exp.get("reviewVerdict") or review_status,
            "triggeredRules": list(exp.get("triggeredRules") or []),
            "insufficientEvidenceRules": list(precheck.get("insufficientEvidenceRules") or []),
            "blockingRules": list(precheck.get("blockingRules") or []),
            "reviewNotes": exp.get("reviewNotes") if exp.get("reviewNotes") is not None else "",
            "waiver": dict(waiver) if waiver is not None else None,
            "reviewedAt": exp.get("reviewedAt"),
            "trialsCount": exp.get("trialsCount"),
        }
    return {
        "experimentId": exp.get("experimentId"),
        "status": "pending_review",
        "reviewStatus": "pending",
        "verdict": None,
        "triggeredRules": list(precheck.get("triggeredRules") or []),
        "insufficientEvidenceRules": list(precheck.get("insufficientEvidenceRules") or []),
        "blockingRules": list(precheck.get("blockingRules") or []),
        "reviewNotes": None,
        "waiver": None,
        "reviewedAt": None,
        "trialsCount": exp.get("trialsCount"),
    }


def _row_to_experiment(row: tuple[Any, ...]) -> dict[str, Any]:
    (
        experiment_id,
        project_id,
        market,
        mode,
        hypothesis,
        dsl_expressions_json,
        config_json,
        config_fingerprint,
        data_fingerprint,
        oos_metrics_json,
        daily_returns_json,
        daily_dates_json,
        dsr,
        pbo,
        t_stat_newey_west,
        trials_count,
        critic_precheck_json,
        review_status,
        review_verdict,
        review_notes,
        triggered_rules_json,
        reviewed_at,
        created_at,
        updated_at,
        extra_json,
    ) = row

    exp: dict[str, Any] = {
        "experimentId": str(experiment_id),
        "projectId": str(project_id),
        "market": str(market),
        "mode": str(mode),
        "hypothesis": hypothesis,
        "dslExpressions": json.loads(dsl_expressions_json) if dsl_expressions_json else [],
        "config": json.loads(config_json) if config_json else {},
        "configFingerprint": str(config_fingerprint),
        "dataFingerprint": str(data_fingerprint),
        "oosMetrics": json.loads(oos_metrics_json) if oos_metrics_json else {},
        "dailyReturns": json.loads(daily_returns_json) if daily_returns_json else [],
        "dailyDates": json.loads(daily_dates_json) if daily_dates_json else [],
        "dsr": _to_finite_float(dsr),
        "pbo": _to_finite_float(pbo),
        "tStatNeweyWest": _to_finite_float(t_stat_newey_west),
        "trialsCount": int(trials_count),
        "criticPrecheck": json.loads(critic_precheck_json) if critic_precheck_json else {},
        "reviewStatus": str(review_status),
        "reviewVerdict": review_verdict,
        "reviewNotes": review_notes,
        "triggeredRules": json.loads(triggered_rules_json) if triggered_rules_json else [],
        "reviewedAt": reviewed_at,
        "createdAt": str(created_at),
        "updatedAt": str(updated_at),
        "extra": json.loads(extra_json) if extra_json else {},
    }
    waiver_obj = exp["extra"].get("waiver") if isinstance(exp["extra"], Mapping) else None
    exp["waiver"] = dict(waiver_obj) if isinstance(waiver_obj, Mapping) else None
    exp["redTeamReview"] = format_red_team_review(exp)
    return exp


class ExperimentRegistry:
    """Cross-process safe DuckDB experiment registry with 5-veto red-team review enforcement."""

    def __init__(
        self,
        root: str | Path | None = None,
        *,
        db_path: str | Path | None = None,
    ) -> None:
        if db_path is not None:
            self.db_path = Path(db_path).expanduser().resolve()
            self.registry_dir = self.db_path.parent
            self.root = resolve_lake_root(root) if root is not None else self.registry_dir.parent
        else:
            self.root = resolve_lake_root(root)
            self.registry_dir = self.root / "registry"
            self.db_path = self.registry_dir / "experiments.duckdb"
        self.lock_path = self.registry_dir / ".registry.lock"
        with _LOCKS_GUARD:
            self._thread_lock = _LOCKS.setdefault(str(self.lock_path), threading.RLock())

    @contextlib.contextmanager
    def _locked_connection(self) -> Iterator[duckdb.DuckDBPyConnection]:
        with self._thread_lock:
            try:
                self.registry_dir.mkdir(parents=True, exist_ok=True)
            except OSError:
                raise QuantEngineError(QUANT_LAKE_UNAVAILABLE, "实验注册表目录不可写。", status_code=503) from None
            try:
                import fcntl

                with self.lock_path.open("a+b") as lock_file:
                    fcntl.flock(lock_file, fcntl.LOCK_EX)
                    try:
                        with duckdb.connect(str(self.db_path)) as con:
                            con.execute(_EXPERIMENTS_DDL)
                            con.execute(_EXPERIMENTS_IDX_DDL)
                            con.execute(_TRIAL_RESERVATIONS_DDL)
                            con.execute(_TRIAL_RESERVATIONS_IDX_DDL)
                            yield con
                    finally:
                        fcntl.flock(lock_file, fcntl.LOCK_UN)
            except QuantEngineError:
                raise
            except OSError:
                raise QuantEngineError(QUANT_LAKE_UNAVAILABLE, "实验注册表锁文件不可用。", status_code=503) from None
            except duckdb.Error as exc:
                raise QuantEngineError(
                    QUANT_LAKE_UNAVAILABLE,
                    f"实验注册表 DuckDB 操作失败：{exc}",
                    status_code=503,
                ) from None

    @staticmethod
    def _require_non_empty(value: str, label: str) -> str:
        require(
            isinstance(value, str) and bool(value.strip()),
            INVALID_QUANT_PARAMS,
            f"{label} 不能为空。",
            {"field": label},
        )
        return value.strip()

    @staticmethod
    def _fetch_row_by_id(con: duckdb.DuckDBPyConnection, experiment_id: str) -> tuple[Any, ...] | None:
        return con.execute(
            f"SELECT {_SELECT_COLUMNS} FROM experiments WHERE experiment_id = ?",
            [experiment_id],
        ).fetchone()

    @staticmethod
    def _check_duplicate_with_con(
        con: duckdb.DuckDBPyConnection,
        project_id: str,
        daily_returns: Sequence[float],
        *,
        market: str | None = None,
        daily_dates: Sequence[str] | None = None,
        exclude_experiment_id: str | None = None,
        threshold: float = DEFAULT_DUPLICATE_THRESHOLD,
    ) -> dict[str, Any]:
        clean_rets, clean_dates = _sanitize_returns_and_dates(daily_returns, daily_dates)
        sql = (
            "SELECT experiment_id, market, mode, daily_returns_json, daily_dates_json, review_status "
            "FROM experiments WHERE project_id = ?"
        )
        params: list[Any] = [project_id]
        if market is not None and str(market).strip():
            sql += " AND market = ?"
            params.append(str(market).strip())
        if exclude_experiment_id is not None and str(exclude_experiment_id).strip():
            sql += " AND experiment_id != ?"
            params.append(str(exclude_experiment_id).strip())
        sql += " ORDER BY created_at ASC, experiment_id ASC"

        rows = con.execute(sql, params).fetchall()
        matches: list[dict[str, Any]] = []
        compared_count = 0
        max_corr: float | None = None
        matched_id: str | None = None
        thr = float(threshold)

        for exp_id, exp_market, exp_mode, rets_json, dates_json, rev_status in rows:
            other_rets = json.loads(rets_json) if rets_json else []
            other_dates = json.loads(dates_json) if dates_json else []
            corr, overlap, alignment = _aligned_pearson_correlation(
                clean_rets,
                clean_dates if clean_dates else None,
                other_rets,
                other_dates if other_dates else None,
            )
            if overlap < 10:
                continue
            compared_count += 1
            if corr is None:
                continue
            is_dup_item = corr > thr
            matches.append(
                {
                    "experimentId": str(exp_id),
                    "market": str(exp_market),
                    "mode": str(exp_mode),
                    "reviewStatus": str(rev_status),
                    "correlation": corr,
                    "overlapPeriods": int(overlap),
                    "alignment": alignment,
                    "isDuplicate": is_dup_item,
                }
            )
            if max_corr is None or corr > max_corr or (corr == max_corr and (matched_id is None or str(exp_id) < matched_id)):
                max_corr = corr
                matched_id = str(exp_id)

        matches.sort(key=lambda m: (-float(m["correlation"]), str(m["experimentId"])))
        return {
            "isDuplicate": bool(max_corr is not None and max_corr > thr),
            "threshold": _clean_float(thr, 6),
            "maxCorrelation": _clean_float(max_corr, 6) if max_corr is not None else None,
            "matchedExperimentId": matched_id,
            "comparedCount": int(compared_count),
            "matches": matches,
        }

    @staticmethod
    def _next_monotonic_trials_locked(con: duckdb.DuckDBPyConnection, project_id: str, market: str) -> int:
        row = con.execute(
            """
            SELECT MAX(val) FROM (
                SELECT COALESCE(MAX(trials_count), 0) AS val
                FROM experiments
                WHERE project_id = ? AND market = ?
                UNION ALL
                SELECT COALESCE(MAX(trials_count), 0) AS val
                FROM experiment_trial_reservations
                WHERE project_id = ? AND market = ?
            )
            """,
            [project_id, market, project_id, market],
        ).fetchone()
        return (int(row[0]) if row is not None and row[0] is not None else 0) + 1

    def resolve_trials_for_run(
        self,
        project_id: str,
        market: str,
        mode: str,
        config_fingerprint: str,
        data_fingerprint: str,
    ) -> dict[str, Any]:
        """Atomically reserve deterministic experimentId & monotonic trialsCount (idempotent on repeat, race-free across concurrency)."""
        pid = self._require_non_empty(project_id, "projectId")
        mkt = self._require_non_empty(market, "market")
        md = self._require_non_empty(mode, "mode")
        cfg_fp = self._require_non_empty(config_fingerprint, "configFingerprint")
        data_fp = self._require_non_empty(data_fingerprint, "dataFingerprint")

        exp_id = compute_experiment_id(pid, mkt, md, cfg_fp, data_fp)
        with self._locked_connection() as con:
            existing = con.execute(
                "SELECT trials_count FROM experiments WHERE experiment_id = ?",
                [exp_id],
            ).fetchone()
            if existing is not None:
                return {
                    "experimentId": exp_id,
                    "trialsCount": int(existing[0]),
                    "isExisting": True,
                    "isReserved": False,
                }
            reserved = con.execute(
                "SELECT trials_count FROM experiment_trial_reservations WHERE experiment_id = ?",
                [exp_id],
            ).fetchone()
            if reserved is not None:
                return {
                    "experimentId": exp_id,
                    "trialsCount": int(reserved[0]),
                    "isExisting": False,
                    "isReserved": True,
                }
            next_trials = self._next_monotonic_trials_locked(con, pid, mkt)
            con.execute(
                """
                INSERT INTO experiment_trial_reservations (
                    experiment_id, project_id, market, trials_count, created_at
                ) VALUES (?, ?, ?, ?, ?)
                """,
                [exp_id, pid, mkt, next_trials, _utc_now_iso()],
            )
            return {
                "experimentId": exp_id,
                "trialsCount": next_trials,
                "isExisting": False,
                "isReserved": True,
            }

    def register_experiment(
        self,
        project_id: str,
        market: str,
        mode: str,
        config: Mapping[str, Any],
        config_fingerprint: str,
        data_fingerprint: str,
        oos_metrics: Mapping[str, Any],
        daily_returns: Sequence[float],
        daily_dates: Sequence[str] | None = None,
        hypothesis: str | None = None,
        dsl_expressions: Sequence[Any] | None = None,
        dsr: float | None = None,
        pbo: float | None = None,
        t_stat_newey_west: float | None = None,
        trials_count: int | None = None,
        extra: Mapping[str, Any] | None = None,
        drawdown_tolerance: float = DEFAULT_DRAWDOWN_TOLERANCE,
    ) -> dict[str, Any]:
        """Persist a new experiment (idempotent on exact fingerprint match, consumes pre-run reservation, always pending review)."""
        pid = self._require_non_empty(project_id, "projectId")
        mkt = self._require_non_empty(market, "market")
        md = self._require_non_empty(mode, "mode")
        cfg_fp = self._require_non_empty(config_fingerprint, "configFingerprint")
        data_fp = self._require_non_empty(data_fingerprint, "dataFingerprint")

        exp_id = compute_experiment_id(pid, mkt, md, cfg_fp, data_fp)
        clean_rets, clean_dates = _sanitize_returns_and_dates(daily_returns, daily_dates)
        plain_config = _to_plain_data(config if config is not None else {})
        plain_metrics = _to_plain_data(oos_metrics if oos_metrics is not None else {})
        plain_dsl = _to_plain_data(list(dsl_expressions) if dsl_expressions else [])
        plain_extra = _to_plain_data(extra if extra is not None else {})
        clean_dsr = _to_finite_float(dsr)
        clean_pbo = _to_finite_float(pbo)
        clean_t_nw = _to_finite_float(t_stat_newey_west)
        clean_hyp = str(hypothesis).strip() if (hypothesis is not None and str(hypothesis).strip()) else None

        with self._locked_connection() as con:
            existing_row = self._fetch_row_by_id(con, exp_id)
            if existing_row is not None:
                return _row_to_experiment(existing_row)

            reserved_row = con.execute(
                "SELECT trials_count FROM experiment_trial_reservations WHERE experiment_id = ?",
                [exp_id],
            ).fetchone()
            if reserved_row is not None:
                # Preserve exact pre-reserved trial count used during DSR computation even when concurrent runs finish out of order.
                eff_trials = int(reserved_row[0])
            else:
                next_trials = self._next_monotonic_trials_locked(con, pid, mkt)
                eff_trials = max(int(trials_count), next_trials) if trials_count is not None else next_trials

            dup_check = self._check_duplicate_with_con(
                con,
                pid,
                clean_rets,
                market=mkt,
                daily_dates=clean_dates if clean_dates else None,
                exclude_experiment_id=exp_id,
                threshold=DEFAULT_DUPLICATE_THRESHOLD,
            )
            critic_precheck = evaluate_critic_rules(
                daily_returns=clean_rets,
                oos_metrics=plain_metrics if isinstance(plain_metrics, Mapping) else {},
                dsr=clean_dsr,
                pbo=clean_pbo,
                t_stat_newey_west=clean_t_nw,
                max_correlation=dup_check["maxCorrelation"],
                matched_experiment_id=dup_check["matchedExperimentId"],
                drawdown_tolerance=drawdown_tolerance,
                duplicate_threshold=DEFAULT_DUPLICATE_THRESHOLD,
                mode=md,
                market=mkt,
                duplicate_check_performed=True,
                duplicate_compared_count=dup_check["comparedCount"],
            )

            now_iso = _utc_now_iso()
            con.execute(
                """
                INSERT INTO experiments (
                    experiment_id, project_id, market, mode, hypothesis,
                    dsl_expressions_json, config_json, config_fingerprint, data_fingerprint,
                    oos_metrics_json, daily_returns_json, daily_dates_json,
                    dsr, pbo, t_stat_newey_west, trials_count, critic_precheck_json,
                    review_status, review_verdict, review_notes, triggered_rules_json,
                    reviewed_at, created_at, updated_at, extra_json
                ) VALUES (
                    ?, ?, ?, ?, ?,
                    ?, ?, ?, ?,
                    ?, ?, ?,
                    ?, ?, ?, ?, ?,
                    'pending', NULL, NULL, '[]',
                    NULL, ?, ?, ?
                )
                """,
                [
                    exp_id,
                    pid,
                    mkt,
                    md,
                    clean_hyp,
                    _canonical_json(plain_dsl),
                    _canonical_json(plain_config),
                    cfg_fp,
                    data_fp,
                    _canonical_json(plain_metrics),
                    _canonical_json(clean_rets),
                    _canonical_json(clean_dates),
                    clean_dsr,
                    clean_pbo,
                    clean_t_nw,
                    eff_trials,
                    _canonical_json(critic_precheck),
                    now_iso,
                    now_iso,
                    _canonical_json(plain_extra),
                ],
            )
            if reserved_row is not None:
                con.execute(
                    "DELETE FROM experiment_trial_reservations WHERE experiment_id = ?",
                    [exp_id],
                )
            inserted = self._fetch_row_by_id(con, exp_id)
            assert inserted is not None
            return _row_to_experiment(inserted)

    def check_duplicate(
        self,
        project_id: str,
        daily_returns: Sequence[float],
        *,
        market: str | None = None,
        daily_dates: Sequence[str] | None = None,
        exclude_experiment_id: str | None = None,
        threshold: float = DEFAULT_DUPLICATE_THRESHOLD,
    ) -> dict[str, Any]:
        """Check Pearson return correlation against historical experiments within the same project."""
        pid = self._require_non_empty(project_id, "projectId")
        clean_rets, _ = _sanitize_returns_and_dates(daily_returns, daily_dates)
        require(
            len(clean_rets) >= 10,
            INVALID_QUANT_PARAMS,
            "check_duplicate 必须提供至少 10 期有限 dailyReturns。",
            {"observations": len(clean_rets)},
        )
        require(
            _is_finite_number(threshold) and 0.0 < float(threshold) < 1.0,
            INVALID_QUANT_PARAMS,
            "threshold 必须在 (0, 1) 范围内。",
            {"threshold": threshold},
        )
        with self._locked_connection() as con:
            return self._check_duplicate_with_con(
                con,
                pid,
                daily_returns,
                market=market,
                daily_dates=daily_dates,
                exclude_experiment_id=exclude_experiment_id,
                threshold=float(threshold),
            )

    def get_experiment(self, project_id: str, experiment_id: str) -> dict[str, Any]:
        """Fetch one experiment by ID with strict cross-project isolation (404 missing, 403 cross-project)."""
        pid = self._require_non_empty(project_id, "projectId")
        eid = self._require_non_empty(experiment_id, "experimentId")
        with self._locked_connection() as con:
            row = self._fetch_row_by_id(con, eid)
            if row is None:
                raise QuantEngineError(
                    INVALID_QUANT_PARAMS,
                    "实验记录不存在。",
                    {"experimentId": eid},
                    status_code=404,
                )
            exp = _row_to_experiment(row)
            if exp["projectId"] != pid:
                raise QuantEngineError(
                    QUANT_CRITIC_REJECTED,
                    "禁止跨项目访问或审查实验记录。",
                    {"experimentId": eid},
                    status_code=403,
                )
            return exp

    def list_experiments(
        self,
        project_id: str,
        *,
        market: str | None = None,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        """List experiments strictly scoped to `project_id`."""
        pid = self._require_non_empty(project_id, "projectId")
        require(
            isinstance(limit, int) and not isinstance(limit, bool) and 1 <= limit <= 200,
            INVALID_QUANT_PARAMS,
            "limit 必须为 1~200 的整数。",
            {"limit": limit},
        )
        sql = f"SELECT {_SELECT_COLUMNS} FROM experiments WHERE project_id = ?"
        params: list[Any] = [pid]
        if market is not None and str(market).strip():
            sql += " AND market = ?"
            params.append(str(market).strip())
        sql += " ORDER BY created_at DESC, trials_count DESC, experiment_id ASC LIMIT ?"
        params.append(int(limit))
        with self._locked_connection() as con:
            rows = con.execute(sql, params).fetchall()
            return [_row_to_experiment(r) for r in rows]

    def record_review(
        self,
        project_id: str,
        experiment_id: str,
        *,
        verdict: str,
        review_notes: str,
        triggered_rules: list[str] | None = None,
        drawdown_tolerance: float = DEFAULT_DRAWDOWN_TOLERANCE,
        waiver: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Record red-team review verdict; strictly fail-closed on `approved` (409) when any rule triggers or lacks evidence."""
        pid = self._require_non_empty(project_id, "projectId")
        eid = self._require_non_empty(experiment_id, "experimentId")
        require(
            isinstance(verdict, str) and verdict in _VALID_REVIEW_VERDICTS,
            INVALID_QUANT_PARAMS,
            "verdict 必须为 approved、rejected 或 waived。",
            {"verdict": verdict},
        )
        require(
            isinstance(review_notes, str) and bool(review_notes.strip()),
            INVALID_QUANT_PARAMS,
            "reviewNotes 必须为非空字符串。",
            {"field": "reviewNotes"},
        )
        if verdict != "waived" and waiver is not None:
            raise QuantEngineError(
                INVALID_QUANT_PARAMS,
                "仅 verdict='waived' 时允许提供 waiver 风险豁免对象。",
                {"field": "waiver", "verdict": verdict},
                status_code=400,
            )
        if verdict == "waived":
            _validate_substantive_text(
                review_notes,
                min_len=20,
                min_unique_chars=6,
                label="reviewNotes",
            )

        extra_rules = [str(r).strip() for r in (triggered_rules or []) if isinstance(r, str) and r.strip()]

        with self._locked_connection() as con:
            row = self._fetch_row_by_id(con, eid)
            if row is None:
                raise QuantEngineError(
                    INVALID_QUANT_PARAMS,
                    "实验记录不存在。",
                    {"experimentId": eid},
                    status_code=404,
                )
            exp = _row_to_experiment(row)
            if exp["projectId"] != pid:
                raise QuantEngineError(
                    QUANT_CRITIC_REJECTED,
                    "禁止跨项目访问或审查实验记录。",
                    {"experimentId": eid},
                    status_code=403,
                )

            dup_check = self._check_duplicate_with_con(
                con,
                pid,
                exp["dailyReturns"],
                market=exp["market"],
                daily_dates=exp["dailyDates"] if exp["dailyDates"] else None,
                exclude_experiment_id=eid,
                threshold=DEFAULT_DUPLICATE_THRESHOLD,
            )
            precheck = evaluate_critic_rules(
                daily_returns=exp["dailyReturns"],
                oos_metrics=exp["oosMetrics"],
                dsr=exp["dsr"],
                pbo=exp["pbo"],
                t_stat_newey_west=exp["tStatNeweyWest"],
                max_correlation=dup_check["maxCorrelation"],
                matched_experiment_id=dup_check["matchedExperimentId"],
                drawdown_tolerance=drawdown_tolerance,
                duplicate_threshold=DEFAULT_DUPLICATE_THRESHOLD,
                mode=exp["mode"],
                market=exp["market"],
                duplicate_check_performed=True,
                duplicate_compared_count=dup_check["comparedCount"],
            )
            backend_triggered = list(precheck["triggeredRules"])
            backend_insufficient = list(precheck["insufficientEvidenceRules"])
            backend_blocking = list(precheck["blockingRules"])

            if verdict == "approved" and backend_blocking:
                reason_parts: list[str] = []
                if backend_triggered:
                    reason_parts.append(f"触发红线({len(backend_triggered)}): {', '.join(backend_triggered)}")
                if backend_insufficient:
                    reason_parts.append(f"关键证据不足({len(backend_insufficient)}): {', '.join(backend_insufficient)}")
                raise QuantEngineError(
                    QUANT_CRITIC_REJECTED,
                    f"实验未通过 fail-closed 红队门禁，后端拒绝写入 approved（{'；'.join(reason_parts)}）。",
                    details={
                        "experimentId": eid,
                        "triggeredRules": backend_triggered,
                        "insufficientEvidenceRules": backend_insufficient,
                        "blockingRules": backend_blocking,
                        "checks": precheck["checks"],
                    },
                    status_code=409,
                )

            updated_extra = dict(exp["extra"]) if isinstance(exp.get("extra"), Mapping) else {}
            if verdict == "waived":
                validated_waiver = validate_waiver_payload(
                    waiver,
                    required_rules=backend_blocking,
                    require_not_expired=True,
                )
                updated_extra["waiver"] = validated_waiver
                final_rules = sorted(set(backend_blocking) | set(validated_waiver["waivedRules"]) | set(extra_rules))
            elif verdict == "approved":
                updated_extra.pop("waiver", None)
                final_rules = []
            else:
                updated_extra.pop("waiver", None)
                final_rules = sorted(set(backend_blocking) | set(extra_rules))

            now_iso = _utc_now_iso()
            con.execute(
                """
                UPDATE experiments
                SET critic_precheck_json = ?,
                    review_status = ?,
                    review_verdict = ?,
                    review_notes = ?,
                    triggered_rules_json = ?,
                    reviewed_at = ?,
                    updated_at = ?,
                    extra_json = ?
                WHERE experiment_id = ?
                """,
                [
                    _canonical_json(precheck),
                    verdict,
                    verdict,
                    review_notes.strip(),
                    _canonical_json(final_rules),
                    now_iso,
                    now_iso,
                    _canonical_json(updated_extra),
                    eid,
                ],
            )
            updated = self._fetch_row_by_id(con, eid)
            assert updated is not None
            return _row_to_experiment(updated)


def _infer_market_and_universe(
    request_plain: Mapping[str, Any],
    profile: Mapping[str, Any],
    mode: str,
    result: Mapping[str, Any],
) -> tuple[str, dict[str, Any] | None]:
    universe: dict[str, Any] | None = None
    src = request_plain.get("source")
    if isinstance(src, Mapping) and src.get("kind") == "universe":
        if isinstance(src.get("universe"), Mapping):
            universe = dict(src["universe"])
        else:
            universe = {
                k: v
                for k, v in src.items()
                if k in {"market", "pool", "symbols", "startDate", "endDate", "excludeSt", "excludeSuspended", "minListDays"}
                and v is not None
            }
    elif isinstance(request_plain.get("universe"), Mapping):
        universe = dict(request_plain["universe"])
    elif isinstance(profile.get("source"), Mapping) and isinstance(profile["source"].get("universe"), Mapping):
        universe = dict(profile["source"]["universe"])

    if universe and universe.get("market") in {"cn_a", "us_etf", "global_etf"}:
        return str(universe["market"]), universe

    currency = str(request_plain.get("currency") or profile.get("detectedCurrency") or "").upper()
    if mode == "cn_portfolio_backtest" or "cnPortfolioBacktest" in result:
        return "cn_a", universe
    if currency == "CNY":
        return "cn_a", universe
    if mode == "portfolio" or ("portfolio" in result and "factor" not in result):
        return "us_etf", universe
    if mode == "factor" or "factor" in result:
        return "cn_a", universe
    return ("cn_a" if currency == "CNY" else "us_etf"), universe


def _extract_dsl_list(request_plain: Mapping[str, Any]) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for section_key in ("factor", "cnPortfolioBacktest"):
        sec = request_plain.get(section_key)
        if not isinstance(sec, Mapping):
            continue
        items = sec.get("dslExpressions")
        if not isinstance(items, Sequence) or isinstance(items, (str, bytes)):
            continue
        for item in items:
            if isinstance(item, Mapping):
                name = str(item.get("name") or "").strip()
                expr = str(item.get("expression") or "").strip()
                if name and expr and name not in seen:
                    seen.add(name)
                    out.append({"name": name, "expression": expr})
    return out


def _select_primary_portfolio_method(pf: Mapping[str, Any]) -> tuple[str | None, Mapping[str, Any]]:
    methods_detail = pf.get("methods")
    if not isinstance(methods_detail, Mapping) or not methods_detail:
        return None, {}
    cfg = pf.get("config") if isinstance(pf.get("config"), Mapping) else {}
    ordered_names = [
        str(m) for m in (cfg.get("methods") or []) if str(m) in methods_detail
    ] or sorted(str(k) for k in methods_detail.keys())

    best_name: str | None = None
    best_sharpe = -math.inf
    for name in ordered_names:
        detail = methods_detail.get(name)
        if not isinstance(detail, Mapping):
            continue
        metrics = detail.get("metrics") if isinstance(detail.get("metrics"), Mapping) else {}
        sh = _to_finite_float(metrics.get("sharpe"))
        if sh is not None and sh > best_sharpe:
            best_sharpe = sh
            best_name = name

    chosen = best_name if best_name is not None else ordered_names[0]
    chosen_detail = methods_detail.get(chosen)
    return chosen, chosen_detail if isinstance(chosen_detail, Mapping) else {}


def _extract_backtest_daily_returns(bt: Mapping[str, Any]) -> tuple[list[float], list[str]]:
    eq_series = bt.get("equitySeries")
    if not isinstance(eq_series, Sequence) or isinstance(eq_series, (str, bytes)) or len(eq_series) < 2:
        return [], []
    all_rets: list[float] = []
    all_dates: list[str] = []
    oos_rets: list[float] = []
    oos_dates: list[str] = []

    prev_eq: float | None = None
    for idx, row in enumerate(eq_series):
        if not isinstance(row, Mapping):
            continue
        eq_val = _to_finite_float(row.get("base_equity"))
        date_str = str(row.get("date") or "").strip()
        if idx > 0 and prev_eq is not None and prev_eq > 0.0 and eq_val is not None and date_str:
            ret = eq_val / prev_eq - 1.0
            if math.isfinite(ret):
                all_rets.append(ret)
                all_dates.append(date_str)
                if str(row.get("period") or "").upper() == "OOS":
                    oos_rets.append(ret)
                    oos_dates.append(date_str)
        if eq_val is not None and eq_val > 0.0:
            prev_eq = eq_val

    if len(oos_rets) >= 10:
        return oos_rets, oos_dates
    return all_rets, all_dates


def _compact_friction_tiers(raw_tiers: Any) -> dict[str, dict[str, Any]]:
    if not isinstance(raw_tiers, Mapping):
        return {}
    out: dict[str, dict[str, Any]] = {}
    for tier_name, tier_val in raw_tiers.items():
        if isinstance(tier_val, Mapping):
            out[str(tier_name)] = {
                k: v
                for k, v in tier_val.items()
                if k not in {"equityCurve", "drawdownCurve"}
            }
    return out


def extract_experiment_payload(
    request: Any,
    dataset: Any,
    result: Mapping[str, Any],
    *,
    trials_count: int | None = None,
) -> dict[str, Any]:
    """Deterministically extract registry & paper-trading payload from any V2 engine result."""
    request_plain = _to_plain_data(request)
    if not isinstance(request_plain, Mapping):
        request_plain = {}
    result_plain = _to_plain_data(result)
    if not isinstance(result_plain, Mapping):
        result_plain = {}

    profile = getattr(dataset, "profile", None)
    if not isinstance(profile, Mapping):
        profile = result_plain.get("profile") if isinstance(result_plain.get("profile"), Mapping) else {}
    else:
        profile = _to_plain_data(profile)

    mode = str(result_plain.get("mode") or request_plain.get("mode") or "unknown")
    market, universe = _infer_market_and_universe(request_plain, profile, mode, result_plain)
    dsl_expressions = _extract_dsl_list(request_plain)
    hypothesis = request_plain.get("hypothesis")
    if isinstance(hypothesis, str):
        hypothesis = hypothesis.strip() or None
    else:
        hypothesis = None

    data_fingerprint = (
        getattr(dataset, "sha256", None)
        or (profile.get("source", {}) if isinstance(profile.get("source"), Mapping) else {}).get("sha256")
        or hashlib.sha256(_canonical_json(profile).encode("utf-8")).hexdigest()
    )
    config_fingerprint = compute_config_fingerprint(mode, request_plain)

    oos_metrics: dict[str, Any] = {}
    daily_returns: list[float] = []
    daily_dates: list[str] = []
    dsr: float | None = None
    pbo: float | None = None
    t_stat_nw: float | None = None
    latest_target_weights: dict[str, float] = {}
    strategy_config: dict[str, Any] = {}
    oos_benchmark_snapshot: dict[str, float | None] = {
        "backtestOosCagr": None,
        "backtestOosSharpe": None,
        "backtestOosAnnVol": None,
        "backtestMeanRankIc": None,
    }

    has_cn = isinstance(result_plain.get("cnPortfolioBacktest"), Mapping)
    has_factor = isinstance(result_plain.get("factor"), Mapping)
    has_portfolio = isinstance(result_plain.get("portfolio"), Mapping)
    has_backtest = isinstance(result_plain.get("backtest"), Mapping)

    if mode == "cn_portfolio_backtest" or (mode == "full" and has_cn):
        cn = result_plain["cnPortfolioBacktest"]
        metrics = cn.get("metrics") if isinstance(cn.get("metrics"), Mapping) else {}
        wfo = cn.get("walkForward") if isinstance(cn.get("walkForward"), Mapping) else {}
        wfo_oos = wfo.get("oosConcatenatedMetrics") if isinstance(wfo.get("oosConcatenatedMetrics"), Mapping) else {}
        micro = cn.get("microstructureSummary") if isinstance(cn.get("microstructureSummary"), Mapping) else {}
        cap_tiers = cn.get("capacityTiers") if isinstance(cn.get("capacityTiers"), list) else []
        nav_curve = cn.get("navCurve") if isinstance(cn.get("navCurve"), list) else []

        active_slice = nav_curve[1:] if len(nav_curve) > 1 else nav_curve
        daily_returns, daily_dates = _sanitize_returns_and_dates(
            [row.get("dailyReturn") for row in active_slice if isinstance(row, Mapping)],
            [row.get("date") for row in active_slice if isinstance(row, Mapping)],
        )

        filled = int(cn.get("filledTradeCount") or 0)
        blocked_buy = int(micro.get("blockedBuyCount") or 0)
        locked_sell = int(micro.get("lockedSellCount") or 0)
        total_attempts = filled + blocked_buy + locked_sell
        blocked_rate = ((blocked_buy + locked_sell) / max(1, total_attempts)) if total_attempts > 0 else 0.0
        cap_1m_sh, cap_10m_sh = _extract_capacity_sharpes({"capacityTiers": cap_tiers})

        eff_cagr = _to_finite_float(wfo_oos.get("cagr"))
        if eff_cagr is None:
            eff_cagr = _to_finite_float(metrics.get("cagr"))
        eff_sharpe = _to_finite_float(wfo_oos.get("sharpe"))
        if eff_sharpe is None:
            eff_sharpe = _to_finite_float(metrics.get("sharpe"))
        eff_vol = _to_finite_float(wfo_oos.get("annVol"))
        if eff_vol is None:
            eff_vol = _to_finite_float(metrics.get("annVol"))

        oos_metrics = {
            "totalReturn": wfo_oos.get("totalReturn") if wfo_oos.get("totalReturn") is not None else metrics.get("totalReturn"),
            "cagr": eff_cagr,
            "annVol": eff_vol,
            "sharpe": eff_sharpe,
            "maxDrawdown": metrics.get("maxDrawdown"),
            "oosMaxDrawdown": wfo_oos.get("maxDrawdown"),
            "capacityTiers": cap_tiers,
            "capacity1mSharpe": cap_1m_sh,
            "capacity10mSharpe": cap_10m_sh,
            "filledTradeCount": filled,
            "blockedBuyCount": blocked_buy,
            "lockedSellCount": locked_sell,
            "blockedRate": _clean_float(blocked_rate, 6),
            "microstructureSummary": dict(micro),
        }
        dsr = _to_finite_float(cn.get("dsr"))
        pbo = _to_finite_float(cn.get("pbo"))
        t_stat_nw = _to_finite_float(cn.get("tStatNeweyWest"))
        strategy_config = dict(cn.get("config") or request_plain.get("cnPortfolioBacktest") or {})
        if dsl_expressions:
            strategy_config["dslExpressions"] = dsl_expressions
        oos_benchmark_snapshot = {
            "backtestOosCagr": eff_cagr,
            "backtestOosSharpe": eff_sharpe,
            "backtestOosAnnVol": eff_vol,
            "backtestMeanRankIc": None,
        }

    elif mode == "factor" or (mode == "full" and has_factor):
        fac = result_plain["factor"]
        factors_list = fac.get("factors") if isinstance(fac.get("factors"), list) else []
        primary = fac.get("composite") if isinstance(fac.get("composite"), Mapping) else (
            factors_list[0] if factors_list and isinstance(factors_list[0], Mapping) else {}
        )
        ls_daily = primary.get("longShortDailyReturns") if isinstance(primary.get("longShortDailyReturns"), list) else []
        daily_returns, daily_dates = _sanitize_returns_and_dates(
            [row.get("return") for row in ls_daily if isinstance(row, Mapping)],
            [row.get("date") for row in ls_daily if isinstance(row, Mapping)],
        )
        dsr = _to_finite_float(primary.get("dsr"))
        mt = fac.get("multipleTesting") if isinstance(fac.get("multipleTesting"), Mapping) else {}
        pbo = _to_finite_float(fac.get("pbo") if fac.get("pbo") is not None else mt.get("pbo"))
        t_stat_nw = _to_finite_float(primary.get("tStatNeweyWest"))

        ann_factor = float(getattr(dataset, "annualization_factor", None) or (fac.get("config") or {}).get("annualizationFactor") or 252.0)
        ls_ann_vol: float | None = None
        if len(daily_returns) >= 2:
            ls_perf = qstats.compute_performance_metrics(daily_returns, ann_factor=ann_factor, risk_free_rate=0.0)
            ls_ann_vol = _to_finite_float(ls_perf.get("annVol"))

        oos_metrics = {
            "factor": primary.get("factor"),
            "observations": primary.get("observations"),
            "meanIc": primary.get("meanIc"),
            "meanRankIc": primary.get("meanRankIc"),
            "icir": primary.get("icir"),
            "tStatNeweyWest": t_stat_nw,
            "dsr": dsr,
            "pbo": pbo,
            "fdrQValue": primary.get("fdrQValue"),
            "longShortNetTotalReturn": primary.get("longShortNetTotalReturn"),
            "longShortNetCagr": primary.get("longShortNetCagr"),
            "longShortNetSharpe": primary.get("longShortNetSharpe"),
            "longShortMaxDrawdown": primary.get("longShortMaxDrawdown"),
            "cagr": primary.get("longShortNetCagr"),
            "annVol": ls_ann_vol,
            "sharpe": primary.get("longShortNetSharpe"),
            "maxDrawdown": primary.get("longShortMaxDrawdown"),
            "avgPeriodTurnover": primary.get("avgPeriodTurnover"),
        }
        if has_backtest:
            bt = result_plain["backtest"]
            compact_ft = _compact_friction_tiers(bt.get("frictionTiers"))
            if compact_ft:
                oos_metrics["frictionTiers"] = compact_ft
                oos_metrics["zeroFrictionSharpe"] = (compact_ft.get("zero_friction") or {}).get("sharpe")
                oos_metrics["stress2xSharpe"] = (compact_ft.get("stress_2x_friction") or {}).get("sharpe")

        strategy_config = dict(fac.get("config") or request_plain.get("factor") or {})
        if dsl_expressions:
            strategy_config["dslExpressions"] = dsl_expressions
        oos_benchmark_snapshot = {
            "backtestOosCagr": _to_finite_float(primary.get("longShortNetCagr")),
            "backtestOosSharpe": _to_finite_float(primary.get("longShortNetSharpe")),
            "backtestOosAnnVol": ls_ann_vol,
            "backtestMeanRankIc": _to_finite_float(primary.get("meanRankIc")),
        }

    elif mode == "portfolio" or (mode == "full" and has_portfolio):
        pf = result_plain["portfolio"]
        primary_method, primary_detail = _select_primary_portfolio_method(pf)
        p_metrics = primary_detail.get("metrics") if isinstance(primary_detail.get("metrics"), Mapping) else {}
        daily_returns, daily_dates = _sanitize_returns_and_dates(
            primary_detail.get("netReturns") if isinstance(primary_detail.get("netReturns"), list) else [],
            primary_detail.get("oosDates") if isinstance(primary_detail.get("oosDates"), list) else [],
        )
        latest_alloc = primary_detail.get("latestAllocation") if isinstance(primary_detail.get("latestAllocation"), Mapping) else {}
        raw_weights = latest_alloc.get("weights") if isinstance(latest_alloc.get("weights"), Mapping) else {}
        latest_target_weights = {
            str(sym): float(w) for sym, w in raw_weights.items() if _is_finite_number(w)
        }

        stress_scenarios = pf.get("stressScenarios") if isinstance(pf.get("stressScenarios"), Mapping) else {}
        stress_rows = pf.get("stressScenarioRows") if isinstance(pf.get("stressScenarioRows"), list) else []
        crisis_2022_dd: float | None = None
        sc_2022 = stress_scenarios.get("2022_rate_hike_drawdown")
        if isinstance(sc_2022, Mapping) and isinstance(sc_2022.get("methods"), Mapping) and primary_method:
            m_2022 = sc_2022["methods"].get(primary_method)
            if isinstance(m_2022, Mapping):
                crisis_2022_dd = _to_finite_float(m_2022.get("maxDrawdown"))

        oos_metrics = {
            "method": primary_method,
            "oosPeriods": p_metrics.get("oosPeriods"),
            "totalReturn": p_metrics.get("totalReturn"),
            "cagr": p_metrics.get("cagr"),
            "annVol": p_metrics.get("annVol"),
            "sharpe": p_metrics.get("sharpe"),
            "sortino": p_metrics.get("sortino"),
            "calmar": p_metrics.get("calmar"),
            "maxDrawdown": p_metrics.get("maxDrawdown"),
            "annualizedTurnover": p_metrics.get("annualizedTurnover"),
            "totalCostDrag": p_metrics.get("totalCostDrag"),
            "stressScenarios": dict(stress_scenarios),
            "stressScenarioRows": list(stress_rows),
        }
        if crisis_2022_dd is not None:
            oos_metrics["2022_rate_hike_drawdown"] = crisis_2022_dd

        strategy_config = dict(pf.get("config") or request_plain.get("portfolio") or {})
        if isinstance(pf.get("assets"), list):
            strategy_config["assetColumns"] = list(pf["assets"])
        if primary_method is not None:
            strategy_config["selectedMethod"] = primary_method
        oos_benchmark_snapshot = {
            "backtestOosCagr": _to_finite_float(p_metrics.get("cagr")),
            "backtestOosSharpe": _to_finite_float(p_metrics.get("sharpe")),
            "backtestOosAnnVol": _to_finite_float(p_metrics.get("annVol")),
            "backtestMeanRankIc": None,
        }

    elif mode == "backtest" or has_backtest:
        bt = result_plain.get("backtest") if isinstance(result_plain.get("backtest"), Mapping) else {}
        oos = bt.get("outOfSample") if isinstance(bt.get("outOfSample"), Mapping) else {}
        compact_ft = _compact_friction_tiers(bt.get("frictionTiers"))
        daily_returns, daily_dates = _extract_backtest_daily_returns(bt)

        symbol = bt.get("symbol")
        if isinstance(symbol, str) and symbol.strip():
            latest_target_weights = {symbol.strip(): 1.0}

        oos_metrics = {
            "symbol": symbol,
            "strategy": bt.get("strategy"),
            "periods": oos.get("periods"),
            "totalReturn": oos.get("totalReturn"),
            "cagr": oos.get("cagr"),
            "annVol": oos.get("annVol"),
            "sharpe": oos.get("sharpe"),
            "maxDrawdown": oos.get("maxDrawdown"),
            "oosSharpeDecay": bt.get("oosSharpeDecay"),
            "frictionTiers": compact_ft,
            "zeroFrictionSharpe": (compact_ft.get("zero_friction") or {}).get("sharpe"),
            "baseFrictionSharpe": (compact_ft.get("base_friction") or {}).get("sharpe"),
            "stress2xSharpe": (compact_ft.get("stress_2x_friction") or {}).get("sharpe"),
        }
        strategy_config = dict(request_plain.get("backtest") or {})
        if symbol:
            strategy_config["symbol"] = symbol
        oos_benchmark_snapshot = {
            "backtestOosCagr": _to_finite_float(oos.get("cagr")),
            "backtestOosSharpe": _to_finite_float(oos.get("sharpe")),
            "backtestOosAnnVol": _to_finite_float(oos.get("annVol")),
            "backtestMeanRankIc": None,
        }

    if len(daily_returns) >= 10:
        ann_factor = float(
            getattr(dataset, "annualization_factor", None)
            or ((profile.get("frequency") or {}).get("annualizationFactor") if isinstance(profile, Mapping) else None)
            or 252.0
        )
        if t_stat_nw is None:
            nw_lags = max(1, min(5, len(daily_returns) // 5))
            nw_res = qstats.newey_west_tstat(daily_returns, maxlags=nw_lags)
            t_stat_nw = _to_finite_float(nw_res.get("t_stat_nw"))
        if dsr is None:
            eff_n_trials = max(1, int(trials_count)) if trials_count is not None else 1
            dsr_res = qstats.deflated_sharpe_ratio(daily_returns, n_trials=eff_n_trials, ann_factor=ann_factor)
            dsr = _to_finite_float(dsr_res.get("dsr"))
        if t_stat_nw is not None and oos_metrics.get("tStatNeweyWest") is None:
            oos_metrics["tStatNeweyWest"] = _clean_float(t_stat_nw, 6)
        if dsr is not None and oos_metrics.get("dsr") is None:
            oos_metrics["dsr"] = _clean_float(dsr, 6)

    extra: dict[str, Any] = {
        "latestTargetWeights": latest_target_weights,
        "oosBenchmarkSnapshot": oos_benchmark_snapshot,
        "universe": universe,
        "strategyConfig": strategy_config,
    }

    return {
        "market": market,
        "mode": mode,
        "hypothesis": hypothesis,
        "dslExpressions": dsl_expressions,
        "config": dict(request_plain),
        "configFingerprint": config_fingerprint,
        "dataFingerprint": str(data_fingerprint),
        "oosMetrics": oos_metrics,
        "dailyReturns": daily_returns,
        "dailyDates": daily_dates,
        "dsr": dsr,
        "pbo": pbo,
        "tStatNeweyWest": t_stat_nw,
        "extra": extra,
    }


__all__ = [
    "CRITIC_CHECK_STATUSES",
    "CRITIC_RULE_NAMES",
    "DEFAULT_DRAWDOWN_TOLERANCE",
    "DEFAULT_DUPLICATE_THRESHOLD",
    "DEFAULT_LAKE_ROOT",
    "ExperimentRegistry",
    "compute_config_fingerprint",
    "compute_experiment_id",
    "evaluate_critic_rules",
    "extract_experiment_payload",
    "format_red_team_review",
    "is_registry_storage_available",
    "is_registry_storage_explicitly_configured",
    "resolve_lake_root",
    "validate_waiver_payload",
]
