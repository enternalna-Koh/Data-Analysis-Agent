"""Bounded asynchronous job executor with process/thread isolation, resource limits, and TTL/capacity eviction."""

from __future__ import annotations

import argparse
import atexit
import datetime as dt
import gc
import importlib
import importlib.util
import inspect
import json
import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import weakref
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Callable, Literal

from .errors import (
    INVALID_QUANT_PARAMS,
    QUANT_CRITIC_REJECTED,
    QUANT_ENGINE_UNAVAILABLE,
    QUANT_JOB_CANCELLED,
    QUANT_JOB_MEMORY_EXCEEDED,
    QUANT_JOB_NOT_FOUND,
    QUANT_JOB_QUEUE_FULL,
    QUANT_JOB_TIMEOUT,
    QUANT_LAKE_UNAVAILABLE,
    QuantEngineError,
)

if TYPE_CHECKING:
    from .schemas import QuantJobRequest

JobStatus = Literal["queued", "running", "completed", "failed", "cancelled"]
ExecutionMode = Literal["auto", "thread", "process"]
CancelReason = Literal["cancelled", "timeout", "memory_limit"]
TERMINAL_STATUSES: frozenset[str] = frozenset({"completed", "failed", "cancelled"})

_PROGRESS_PREFIX = "__QUANT_PROGRESS__:"
_SUBPROCESS_HEAVY_MODES: frozenset[str] = frozenset({"backtest", "factor", "cn_portfolio_backtest", "portfolio", "full"})
_AUTO_REGISTER_MODES: frozenset[str] = frozenset({"factor", "cn_portfolio_backtest", "portfolio", "full"})
_ACTIVE_JOB_MANAGERS: weakref.WeakSet[Any] = weakref.WeakSet()
_ATEXIT_LOCK = threading.Lock()
_ATEXIT_REGISTERED = False


def _shutdown_active_managers_at_exit() -> None:
    for mgr in list(_ACTIVE_JOB_MANAGERS):
        try:
            mgr.shutdown()
        except Exception:
            pass


def _register_manager_for_exit(manager: Any) -> None:
    global _ATEXIT_REGISTERED
    with _ATEXIT_LOCK:
        _ACTIVE_JOB_MANAGERS.add(manager)
        if not _ATEXIT_REGISTERED:
            # Register on threading's exit hook (LIFO, runs before concurrent.futures.thread._python_exit)
            # so unclosed JobManagers cancel blocking workers promptly instead of hanging interpreter exit.
            reg = getattr(threading, "_register_atexit", None)
            if callable(reg):
                reg(_shutdown_active_managers_at_exit)
            else:
                atexit.register(_shutdown_active_managers_at_exit)
            _ATEXIT_REGISTERED = True
_BACKTEST_SUBPROCESS_FILE_BYTES = 2 * 1024 * 1024
_PACKAGE_ROOT = str(Path(__file__).resolve().parents[1])


def _utc_now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat()


def _resolve_int_setting(explicit: int | None, env_name: str, default: int, *, min_value: int) -> int:
    if explicit is not None:
        val = int(explicit)
    else:
        raw = os.environ.get(env_name)
        if raw is not None and raw.strip() != "":
            try:
                val = int(raw.strip())
            except ValueError as exc:
                raise ValueError(f"环境变量 {env_name} 必须为整数，当前值：{raw!r}") from exc
        else:
            val = int(default)
    if val < min_value:
        raise ValueError(f"{env_name} 必须 >= {min_value}，当前值：{val}")
    return val


def _resolve_float_setting(
    explicit: float | None,
    env_name: str,
    default: float,
    *,
    min_value: float,
    strict_gt: bool = False,
) -> float:
    if explicit is not None:
        val = float(explicit)
    else:
        raw = os.environ.get(env_name)
        if raw is not None and raw.strip() != "":
            try:
                val = float(raw.strip())
            except ValueError as exc:
                raise ValueError(f"环境变量 {env_name} 必须为数值，当前值：{raw!r}") from exc
        else:
            val = float(default)
    if strict_gt:
        if not (val > min_value):
            raise ValueError(f"{env_name} 必须 > {min_value}，当前值：{val}")
    elif not (val >= min_value):
        raise ValueError(f"{env_name} 必须 >= {min_value}，当前值：{val}")
    return val


def _resolve_execution_mode(
    explicit: ExecutionMode | None,
    env_name: str = "QUANT_JOB_EXECUTION_MODE",
    default: ExecutionMode = "auto",
) -> ExecutionMode:
    if explicit is not None:
        val = str(explicit).strip().lower()
    else:
        raw = os.environ.get(env_name)
        val = raw.strip().lower() if (raw is not None and raw.strip() != "") else default
    if val not in {"auto", "thread", "process"}:
        raise ValueError(f"{env_name} 仅支持 auto/thread/process，当前值：{val!r}")
    return val  # type: ignore[return-value]


def _read_process_rss_mb(pid: int) -> float | None:
    """Read current physical resident memory (RSS) in MiB for a given OS PID."""
    if pid <= 0:
        return None
    if sys.platform.startswith("linux"):
        status_path = Path(f"/proc/{pid}/status")
        try:
            content = status_path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            return None
        for line in content.splitlines():
            if line.startswith("VmRSS:"):
                parts = line.split()
                if len(parts) >= 2:
                    try:
                        return float(int(parts[1])) / 1024.0
                    except ValueError:
                        return None
        return None

    try:
        completed = subprocess.run(
            ["ps", "-o", "rss=", "-p", str(pid)],
            capture_output=True,
            text=True,
            timeout=1.0,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if completed.returncode != 0:
        return None
    text = completed.stdout.strip()
    if not text:
        return None
    first_token = text.splitlines()[0].strip().split()[0]
    try:
        rss_kb = int(first_token)
    except ValueError:
        return None
    return float(rss_kb) / 1024.0


def _terminate_subprocess(proc: subprocess.Popen[Any] | None, grace_seconds: float = 0.1) -> None:
    """Forcefully terminate and reap an isolated child subprocess (SIGTERM -> grace -> SIGKILL -> wait)."""
    if proc is None:
        return
    if proc.poll() is not None:
        return

    def _send_sig(sig: int) -> None:
        if os.name == "posix":
            try:
                os.killpg(proc.pid, sig)
                return
            except (ProcessLookupError, PermissionError, OSError):
                pass
        try:
            if sig == signal.SIGTERM:
                proc.terminate()
            else:
                proc.kill()
        except (ProcessLookupError, PermissionError, OSError):
            pass

    _send_sig(signal.SIGTERM)
    try:
        proc.wait(timeout=max(0.01, float(grace_seconds)))
        return
    except subprocess.TimeoutExpired:
        pass

    _send_sig(signal.SIGKILL)
    try:
        proc.wait(timeout=2.0)
    except subprocess.TimeoutExpired:
        pass


def _json_default(obj: Any) -> Any:
    if isinstance(obj, Path):
        return str(obj)
    if isinstance(obj, (dt.date, dt.datetime)):
        return obj.isoformat()
    item_fn = getattr(obj, "item", None)
    if callable(item_fn):
        return item_fn()
    raise TypeError(f"Object of type {type(obj).__name__} is not JSON serializable")


def _write_json_atomic(path: Path, payload: dict[str, Any]) -> None:
    tmp_path = path.with_suffix(path.suffix + ".tmp")
    encoded = json.dumps(payload, ensure_ascii=False, allow_nan=False, default=_json_default)
    tmp_path.write_text(encoded, encoding="utf-8")
    os.replace(tmp_path, path)


class CancelToken:
    """Thread-safe cooperative cancellation token checked at stage/loop boundaries."""

    def __init__(self) -> None:
        self._event = threading.Event()
        self._lock = threading.Lock()
        self._reason: CancelReason | None = None
        self._details: dict[str, Any] = {}

    def cancel(
        self,
        reason: CancelReason = "cancelled",
        details: dict[str, Any] | None = None,
    ) -> bool:
        """Signal cancellation with the first terminal reason recorded atomically."""
        with self._lock:
            if self._event.is_set():
                return False
            self._reason = reason
            self._details = dict(details) if details else {}
            self._event.set()
            return True

    @property
    def reason(self) -> CancelReason | None:
        with self._lock:
            return self._reason

    @property
    def details(self) -> dict[str, Any]:
        with self._lock:
            return dict(self._details)

    def is_cancelled(self) -> bool:
        return self._event.is_set()

    def check_cancelled(self) -> None:
        if not self._event.is_set():
            return
        with self._lock:
            reason = self._reason or "cancelled"
            details = dict(self._details)
        if reason == "timeout":
            raise QuantEngineError(
                QUANT_JOB_TIMEOUT,
                "量化计算任务执行超时，已强制中止。",
                details=details,
                status_code=504,
            )
        if reason == "memory_limit":
            raise QuantEngineError(
                QUANT_JOB_MEMORY_EXCEEDED,
                "量化计算任务内存超过上限，已强制中止。",
                details=details,
                status_code=507,
            )
        raise QuantEngineError(QUANT_JOB_CANCELLED, "任务已被取消。", details=details, status_code=499)


ProgressCallback = Callable[[float, str], None]
JobRunner = Callable[[Any, CancelToken, ProgressCallback], dict[str, Any]]


@dataclass
class JobRecord:
    job_id: str
    mode: str
    status: JobStatus = "queued"
    progress: float = 0.0
    stage: str = "queued"
    created_at: str = field(default_factory=_utc_now_iso)
    started_at: str | None = None
    finished_at: str | None = None
    result: dict[str, Any] | None = None
    error: dict[str, Any] | None = None
    cancel_token: CancelToken = field(default_factory=CancelToken, repr=False)
    future: Future[Any] | None = field(default=None, repr=False)
    created_monotonic: float = field(default_factory=time.monotonic, repr=False)
    started_monotonic: float | None = field(default=None, repr=False)
    finished_monotonic: float | None = field(default=None, repr=False)
    execution_mode: Literal["thread", "process"] = field(default="thread", repr=False)
    process: subprocess.Popen[str] | None = field(default=None, repr=False)
    process_pid: int | None = field(default=None, repr=False)
    baseline_rss_mb: float | None = field(default=None, repr=False)
    peak_memory_mb: float | None = field(default=None, repr=False)
    forced_termination: tuple[JobStatus, str, dict[str, Any] | None, CancelReason] | None = field(
        default=None,
        repr=False,
    )
    project_id: str | None = field(default=None, repr=False)
    experiment_id: str | None = None
    trials_count: int | None = None
    critic_precheck: dict[str, Any] | None = None
    registry_status: str | None = None
    registry_warning: str | None = None

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "jobId": self.job_id,
            "mode": self.mode,
            "status": self.status,
            "progress": round(self.progress, 4),
            "stage": self.stage,
            "createdAt": self.created_at,
            "startedAt": self.started_at,
            "finishedAt": self.finished_at,
            "result": self.result,
            "error": self.error,
        }
        if self.experiment_id is not None:
            payload["experimentId"] = self.experiment_id
            payload["trialsCount"] = self.trials_count
            payload["criticPrecheck"] = self.critic_precheck
        if self.registry_status is not None:
            payload["registryStatus"] = self.registry_status
        if self.registry_warning is not None:
            payload["registryWarning"] = self.registry_warning
        return payload


def _sync_record_experiment_meta(record: JobRecord) -> None:
    res = record.result
    if isinstance(res, dict) and isinstance(res.get("experimentId"), str) and res["experimentId"]:
        record.experiment_id = res["experimentId"]
        tc = res.get("trialsCount")
        record.trials_count = int(tc) if isinstance(tc, int) and not isinstance(tc, bool) else None
        cp = res.get("criticPrecheck")
        record.critic_precheck = cp if isinstance(cp, dict) else None
        rs = res.get("registryStatus")
        record.registry_status = str(rs) if isinstance(rs, str) and rs else "registered"
        rw = res.get("registryWarning")
        record.registry_warning = str(rw) if isinstance(rw, str) and rw else None
    else:
        record.experiment_id = None
        record.trials_count = None
        record.critic_precheck = None
        if isinstance(res, dict) and isinstance(res.get("registryStatus"), str) and res["registryStatus"]:
            record.registry_status = str(res["registryStatus"])
            rw = res.get("registryWarning")
            record.registry_warning = str(rw) if isinstance(rw, str) and rw else None
        else:
            record.registry_status = None
            record.registry_warning = None


class _SubprocessRequestProxy:
    """Lightweight stdlib request proxy for non-builtin subprocess workers (avoids heavy pydantic RSS)."""

    def __init__(self, payload: dict[str, Any]) -> None:
        self._payload = dict(payload)

    def __getattr__(self, name: str) -> Any:
        if name in self._payload:
            val = self._payload[name]
            if isinstance(val, dict):
                return _SubprocessRequestProxy(val)
            return val
        raise AttributeError(name)

    def model_dump(self, **_kwargs: Any) -> dict[str, Any]:
        return dict(self._payload)

    def to_dict(self) -> dict[str, Any]:
        return dict(self._payload)


def _serialize_request(request: Any) -> dict[str, Any]:
    model_dump = getattr(request, "model_dump", None)
    if callable(model_dump):
        return model_dump(mode="json")
    if isinstance(request, dict):
        return dict(request)
    if hasattr(request, "__dict__"):
        out = {k: v for k, v in vars(request).items() if not k.startswith("_")}
        if "mode" not in out and hasattr(request, "mode"):
            out["mode"] = getattr(request, "mode")
        return out
    return {"mode": str(getattr(request, "mode", "unknown"))}


def _estimate_request_file_size(request: Any) -> int:
    file_path: str | None = None
    source = getattr(request, "source", None)
    if source is not None:
        file_path = getattr(source, "filePath", None)
    if not file_path:
        file_path = getattr(request, "filePath", None)
    if not file_path:
        return 0
    try:
        return Path(file_path).expanduser().stat().st_size
    except OSError:
        return 0


def _resolve_subprocess_runner_spec(request: Any, runner: JobRunner) -> dict[str, Any] | None:
    if getattr(runner, "_quant_builtin_dispatcher", False):
        can_run = getattr(runner, "_quant_can_run_in_subprocess", None)
        if callable(can_run) and not can_run(request):
            return None
        return {"kind": "builtin"}

    if not callable(runner):
        return None
    mod_name = getattr(runner, "__module__", None)
    qualname = getattr(runner, "__qualname__", None)
    if not (isinstance(mod_name, str) and isinstance(qualname, str)):
        return None
    if "<locals>" in qualname or "." in qualname:
        return None

    mod = sys.modules.get(mod_name)
    mod_file: str | None = None
    if mod is not None:
        if getattr(mod, qualname, None) is not runner:
            return None
        raw_file = getattr(mod, "__file__", None)
        if raw_file:
            mod_file = str(Path(raw_file).resolve())
    else:
        try:
            src_file = inspect.getsourcefile(runner)
        except (TypeError, OSError):
            src_file = None
        if not src_file:
            return None
        mod_file = str(Path(src_file).resolve())

    return {
        "kind": "callable",
        "module": mod_name,
        "qualname": qualname,
        "file": mod_file,
    }


def _load_optional_macro_df(macro_file_path: str | None) -> Any:
    if not macro_file_path:
        return None
    import polars as pl
    from .io_loader import resolve_confined_file_path

    p = resolve_confined_file_path(macro_file_path)
    ext = p.suffix.lower()
    if ext in {".parquet", ".pq"}:
        return pl.read_parquet(p)
    if ext == ".csv":
        return pl.read_csv(p)
    raise QuantEngineError(INVALID_QUANT_PARAMS, "宏观利率文件仅支持 Parquet 或 CSV。")


def _invoke_factor_v2(
    dataset: Any,
    request: QuantJobRequest,
    cancel_token: CancelToken,
    *,
    auto_trials_count: int | None = None,
) -> dict[str, Any]:
    from .schemas import FactorConfig

    try:
        mod = importlib.import_module("quant_engine.engines.factor_v2")
    except ImportError:
        raise QuantEngineError(
            QUANT_ENGINE_UNAVAILABLE,
            "引擎模块 quant_engine.engines.factor_v2 尚未接入。",
            {"module": "quant_engine.engines.factor_v2", "mode": request.mode},
            status_code=503,
        ) from None
    fn = getattr(mod, "run_factor_v2", None)
    if not callable(fn):
        raise QuantEngineError(
            QUANT_ENGINE_UNAVAILABLE,
            "引擎模块 quant_engine.engines.factor_v2 缺少 run_factor_v2 入口。",
            status_code=503,
        )
    cols = set(dataset.df.columns)
    group_col = dataset.mapped.get("sector")
    if group_col is None:
        for cand in ("industry_sw1", "industry", "sector"):
            if cand in cols:
                group_col = cand
                break
    float_mv_col = next((c for c in ("float_mv", "circ_mv", "total_mv", "market_cap") if c in cols), None)

    eff_config: Any = request.factor
    if auto_trials_count is not None and int(auto_trials_count) >= 1:
        cfg_obj = (
            eff_config
            if isinstance(eff_config, FactorConfig)
            else FactorConfig.model_validate(eff_config or {})
        )
        if cfg_obj.trialsCountOverride is None:
            factor_names: list[str] = []
            if cfg_obj.factorColumns:
                factor_names.extend(cfg_obj.factorColumns)
            if cfg_obj.dslExpressions:
                for item in cfg_obj.dslExpressions:
                    if item.name not in factor_names:
                        factor_names.append(item.name)
            if factor_names:
                n_factors = len(factor_names)
            else:
                import polars as pl

                from .dsl import is_lookahead_column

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
                reserved = set(getattr(mod, "_RESERVED_NON_FACTOR_COLS", ()))
                excluded = reserved | {
                    c
                    for c in (
                        dataset.mapped.get("date"),
                        dataset.mapped.get("symbol", "symbol"),
                        dataset.mapped.get("close", "close"),
                        dataset.mapped.get("open"),
                        dataset.mapped.get("return"),
                        group_col,
                        float_mv_col,
                        "beta" if "beta" in cols else None,
                        "vol" if "vol" in cols else None,
                    )
                    if c
                }
                inferred_count = sum(
                    1
                    for col, dtype in zip(dataset.df.columns, dataset.df.dtypes)
                    if col not in excluded and dtype in numeric_dtypes and not is_lookahead_column(col)
                )
                n_factors = max(1, inferred_count)
            effective_trials = max(int(auto_trials_count), n_factors)
            eff_config = cfg_obj.model_copy(update={"trialsCountOverride": effective_trials})

    return fn(
        dataset.df,
        config=eff_config,
        date_col=dataset.mapped["date"],
        symbol_col=dataset.mapped.get("symbol", "symbol"),
        close_col=dataset.mapped.get("close", "close"),
        open_col=dataset.mapped.get("open"),
        return_col=dataset.mapped.get("return"),
        group_col=group_col,
        float_mv_col=float_mv_col,
        beta_col="beta" if "beta" in cols else None,
        vol_col="vol" if "vol" in cols else None,
        ann_factor=dataset.annualization_factor,
        cancel_check=cancel_token.check_cancelled,
    )


def _invoke_cn_backtest_v2(
    dataset: Any,
    request: QuantJobRequest,
    cancel_token: CancelToken,
) -> dict[str, Any]:
    try:
        mod = importlib.import_module("quant_engine.engines.cn_backtest_v2")
    except ImportError:
        raise QuantEngineError(
            QUANT_ENGINE_UNAVAILABLE,
            "引擎模块 quant_engine.engines.cn_backtest_v2 尚未接入。",
            {"module": "quant_engine.engines.cn_backtest_v2", "mode": request.mode},
            status_code=503,
        ) from None
    fn = getattr(mod, "run_cn_portfolio_backtest", None)
    if not callable(fn):
        raise QuantEngineError(
            QUANT_ENGINE_UNAVAILABLE,
            "引擎模块 quant_engine.engines.cn_backtest_v2 缺少 run_cn_portfolio_backtest 入口。",
            status_code=503,
        )
    return fn(
        dataset.df,
        config=request.cnPortfolioBacktest,
        date_col=dataset.mapped["date"],
        symbol_col=dataset.mapped.get("symbol", "symbol"),
        ann_factor=dataset.annualization_factor,
        cancel_check=cancel_token.check_cancelled,
    )


def _invoke_portfolio_v2(
    dataset: Any,
    request: QuantJobRequest,
    cancel_token: CancelToken,
) -> dict[str, Any]:
    from .schemas import FileSource

    try:
        mod = importlib.import_module("quant_engine.engines.portfolio_v2")
    except ImportError:
        raise QuantEngineError(
            QUANT_ENGINE_UNAVAILABLE,
            "引擎模块 quant_engine.engines.portfolio_v2 尚未接入。",
            {"module": "quant_engine.engines.portfolio_v2", "mode": request.mode},
            status_code=503,
        ) from None
    fn = getattr(mod, "run_portfolio_v2", None)
    if not callable(fn):
        raise QuantEngineError(
            QUANT_ENGINE_UNAVAILABLE,
            "引擎模块 quant_engine.engines.portfolio_v2 缺少 run_portfolio_v2 入口。",
            status_code=503,
        )
    macro_df = _load_optional_macro_df(request.macroFilePath)
    if macro_df is None:
        macro_df = getattr(dataset, "macro_df", None)
    resolved_source = request.resolve_source()
    source_matrix_kind = (
        resolved_source.matrixValueKind if isinstance(resolved_source, FileSource) else request.matrixValueKind
    )
    if dataset.is_wide and dataset.wide_returns_df is not None:
        input_df = dataset.wide_returns_df
        eff_matrix_kind = "return"
    else:
        input_df = dataset.df
        eff_matrix_kind = source_matrix_kind
    return fn(
        input_df,
        config=request.portfolio,
        macro_df=macro_df,
        open_df=None,
        date_col=dataset.mapped["date"],
        ann_factor=dataset.annualization_factor,
        cancel_check=cancel_token.check_cancelled,
        matrix_value_kind=eff_matrix_kind,
    )


def _resolve_pre_run_market(request: QuantJobRequest, dataset: Any) -> str:
    """Resolve deterministic market identifier aligned with registry.experiments._infer_market_and_universe."""
    from .schemas import UniverseSource

    resolved_src = request.resolve_source()
    if isinstance(resolved_src, UniverseSource):
        u_market = resolved_src.to_universe_config().market
        if u_market in {"cn_a", "us_etf", "global_etf"}:
            return str(u_market)
    if request.universe is not None and request.universe.market in {"cn_a", "us_etf", "global_etf"}:
        return str(request.universe.market)
    profile = getattr(dataset, "profile", None)
    if isinstance(profile, dict):
        src_meta = profile.get("source")
        if isinstance(src_meta, dict):
            uni_meta = src_meta.get("universe")
            if isinstance(uni_meta, dict) and uni_meta.get("market") in {"cn_a", "us_etf", "global_etf"}:
                return str(uni_meta["market"])

    currency = str(
        request.currency
        or (profile.get("detectedCurrency") if isinstance(profile, dict) else None)
        or ""
    ).upper()
    if request.mode == "cn_portfolio_backtest":
        return "cn_a"
    if currency == "CNY":
        return "cn_a"
    if request.mode == "portfolio":
        return "us_etf"
    if request.mode == "factor":
        return "cn_a"
    if request.mode == "full":
        symbol_count = int((profile or {}).get("symbolCount", 0) or 0) if isinstance(profile, dict) else 0
        has_factor_signal = bool(
            (isinstance(profile, dict) and profile.get("candidateFactorColumns"))
            or (request.factor and (request.factor.factorColumns or request.factor.dslExpressions))
        )
        if not getattr(dataset, "is_wide", False) and symbol_count > 1 and has_factor_signal:
            return "cn_a"
        return "us_etf"
    return "cn_a" if currency == "CNY" else "us_etf"


def dispatch_builtin_job(
    request: QuantJobRequest,
    cancel_token: CancelToken,
    progress_cb: ProgressCallback,
) -> dict[str, Any]:
    """Pure built-in quant job dispatcher using lazy engine imports (safe in both thread & subprocess)."""
    from .io_loader import LoadedDataset, load_dataset, load_source_dataset
    from .schemas import FileSource

    cancel_token.check_cancelled()
    progress_cb(0.05, "loading_dataset")

    require_matrix = request.mode in {"portfolio", "full"}
    dataset = load_dataset(request, require_matrix_kind=require_matrix)
    cancel_token.check_cancelled()
    progress_cb(0.20, f"running_{request.mode}")

    benchmark_ds: LoadedDataset | None = None
    if request.benchmarkSource:
        benchmark_ds = load_source_dataset(request.benchmarkSource, request, require_matrix_kind=True)
        cancel_token.check_cancelled()
    elif request.benchmarkFilePath or request.benchmarkFileId:
        benchmark_ds = load_source_dataset(
            FileSource(
                filePath=request.benchmarkFilePath,
                fileId=request.benchmarkFileId,
                sheet=request.benchmarkSheet,
                matrixValueKind=request.benchmarkMatrixValueKind,
            ),
            request,
            require_matrix_kind=True,
        )
        cancel_token.check_cancelled()

    benchmark_meta = {"benchmarkProfile": benchmark_ds.profile} if benchmark_ds is not None else {}

    if request.mode == "backtest":
        from .engines import compat_v1

        bt = compat_v1.run_single_backtest(
            dataset,
            request.backtest,
            benchmark_dataset=benchmark_ds,
            cancel_check=cancel_token.check_cancelled,
        )
        cancel_token.check_cancelled()
        progress_cb(1.0, "completed")
        return {
            "format": 2,
            "mode": "backtest",
            "profile": dataset.profile,
            **benchmark_meta,
            "backtest": bt,
        }

    registry: Any = None
    extract_fn: Any = None
    reg_project_id: str | None = None
    reg_market: str | None = None
    reg_config_payload: dict[str, Any] | None = None
    reg_config_fingerprint: str | None = None
    reg_data_fingerprint: str | None = None
    resolved_trials: int | None = None
    registry_unavailable_degraded = False

    if request.mode in _AUTO_REGISTER_MODES:
        from .registry.experiments import (
            ExperimentRegistry,
            compute_config_fingerprint,
            extract_experiment_payload,
            is_registry_storage_available,
            is_registry_storage_explicitly_configured,
            resolve_lake_root,
        )

        has_explicit_project = isinstance(request.projectId, str) and bool(request.projectId.strip())
        registry_required = bool(has_explicit_project or is_registry_storage_explicitly_configured())

        if is_registry_storage_available():
            registry = ExperimentRegistry()
            extract_fn = extract_experiment_payload
            raw_pid = request.projectId
            reg_project_id = raw_pid.strip() if isinstance(raw_pid, str) and raw_pid.strip() else "default"
            reg_market = _resolve_pre_run_market(request, dataset)
            reg_config_payload = request.model_dump(mode="json")
            reg_config_fingerprint = compute_config_fingerprint(request.mode, reg_config_payload)
            reg_data_fingerprint = str(getattr(dataset, "sha256", "") or "")
            if not reg_data_fingerprint:
                src_info = dataset.profile.get("source") if isinstance(dataset.profile, dict) else {}
                reg_data_fingerprint = str(
                    (src_info.get("sha256") if isinstance(src_info, dict) else None)
                    or compute_config_fingerprint("dataset_profile", dataset.profile)
                )
            trials_info = registry.resolve_trials_for_run(
                reg_project_id,
                reg_market,
                request.mode,
                reg_config_fingerprint,
                reg_data_fingerprint,
            )
            resolved_trials = int(trials_info["trialsCount"])
        elif registry_required:
            raise QuantEngineError(
                QUANT_LAKE_UNAVAILABLE,
                "实验注册表存储不可写，拒绝静默跳过实验自动登记。",
                {"lakeRoot": str(resolve_lake_root()), "mode": request.mode},
                status_code=503,
            )
        else:
            registry_unavailable_degraded = True

    result: dict[str, Any]
    if request.mode == "factor":
        factor_res = _invoke_factor_v2(
            dataset,
            request,
            cancel_token,
            auto_trials_count=resolved_trials,
        )
        cancel_token.check_cancelled()
        result = {
            "format": 2,
            "mode": "factor",
            "profile": dataset.profile,
            **benchmark_meta,
            "factor": factor_res,
        }
    elif request.mode == "cn_portfolio_backtest":
        cn_res = _invoke_cn_backtest_v2(dataset, request, cancel_token)
        cancel_token.check_cancelled()
        result = {
            "format": 2,
            "mode": "cn_portfolio_backtest",
            "profile": dataset.profile,
            **benchmark_meta,
            "cnPortfolioBacktest": cn_res,
        }
    elif request.mode == "portfolio":
        pf_res = _invoke_portfolio_v2(dataset, request, cancel_token)
        cancel_token.check_cancelled()
        result = {
            "format": 2,
            "mode": "portfolio",
            "profile": dataset.profile,
            **benchmark_meta,
            "portfolio": pf_res,
        }
    elif request.mode == "full":
        from .schemas import UniverseSource

        result = {
            "format": 2,
            "mode": "full",
            "profile": dataset.profile,
            **benchmark_meta,
        }
        resolved_src = request.resolve_source()
        is_etf_universe = (
            isinstance(resolved_src, UniverseSource)
            and resolved_src.to_universe_config().market in {"us_etf", "global_etf"}
        )
        symbol_count = int(dataset.profile.get("symbolCount", 0) or 0)
        has_factor_signal = bool(
            dataset.profile.get("candidateFactorColumns")
            or (request.factor and (request.factor.factorColumns or request.factor.dslExpressions))
        )
        if dataset.is_wide or is_etf_universe:
            result["portfolio"] = _invoke_portfolio_v2(dataset, request, cancel_token)
        else:
            from .engines import compat_v1

            result["backtest"] = compat_v1.run_single_backtest(
                dataset,
                request.backtest,
                benchmark_dataset=benchmark_ds,
                cancel_check=cancel_token.check_cancelled,
            )
            cancel_token.check_cancelled()
            if symbol_count > 1 and has_factor_signal:
                result["factor"] = _invoke_factor_v2(
                    dataset,
                    request,
                    cancel_token,
                    auto_trials_count=resolved_trials,
                )
            elif symbol_count >= 2 and not has_factor_signal:
                result["portfolio"] = _invoke_portfolio_v2(dataset, request, cancel_token)
        cancel_token.check_cancelled()
    else:
        raise QuantEngineError(INVALID_QUANT_PARAMS, f"不支持的模式：{request.mode}")

    if (
        registry is not None
        and extract_fn is not None
        and reg_project_id is not None
        and reg_market is not None
        and reg_config_payload is not None
        and reg_config_fingerprint is not None
        and reg_data_fingerprint is not None
    ):
        extracted = extract_fn(request, dataset, result, trials_count=resolved_trials)
        registered = registry.register_experiment(
            project_id=reg_project_id,
            market=reg_market,
            mode=request.mode,
            config=reg_config_payload,
            config_fingerprint=reg_config_fingerprint,
            data_fingerprint=reg_data_fingerprint,
            oos_metrics=extracted["oosMetrics"],
            daily_returns=extracted["dailyReturns"],
            daily_dates=extracted["dailyDates"],
            hypothesis=request.hypothesis,
            dsl_expressions=extracted["dslExpressions"],
            dsr=extracted["dsr"],
            pbo=extracted["pbo"],
            t_stat_newey_west=extracted["tStatNeweyWest"],
            trials_count=resolved_trials,
            extra=extracted["extra"],
        )
        # Attach strictly deterministic metadata only (never timestamps or mutable review state).
        result["experimentId"] = registered["experimentId"]
        result["trialsCount"] = registered["trialsCount"]
        result["criticPrecheck"] = registered["criticPrecheck"]
        result["registryStatus"] = "registered"
    elif registry_unavailable_degraded:
        result["registryStatus"] = "unavailable"
        result["registryWarning"] = (
            "实验注册表存储不可用，本次结果未登记至实验记忆库，不可用于红队审查或模拟盘晋升。"
        )

    cancel_token.check_cancelled()
    progress_cb(1.0, "completed")
    return result


dispatch_builtin_job._quant_builtin_dispatcher = True  # type: ignore[attr-defined]


class JobManager:
    """Bounded async executor with admission limits, process/thread isolation, timeout/memory watchdogs, and TTL/capacity eviction."""

    def __init__(
        self,
        max_workers: int | None = None,
        max_queued_jobs: int | None = None,
        job_timeout_seconds: float | None = None,
        max_job_memory_mb: float | None = None,
        result_ttl_seconds: float | None = None,
        max_retained_jobs: int | None = None,
        execution_mode: ExecutionMode | None = None,
        watchdog_interval_seconds: float | None = None,
        *,
        memory_probe: Callable[..., float | None] | None = None,
    ) -> None:
        self._max_workers = _resolve_int_setting(max_workers, "QUANT_MAX_WORKERS", 4, min_value=1)
        default_queue = max(4, self._max_workers * 4)
        self._max_queued_jobs = _resolve_int_setting(
            max_queued_jobs,
            "QUANT_MAX_QUEUED_JOBS",
            default_queue,
            min_value=0,
        )
        self._job_timeout_seconds = _resolve_float_setting(
            job_timeout_seconds,
            "QUANT_JOB_TIMEOUT_SECONDS",
            120.0,
            min_value=0.0,
            strict_gt=True,
        )
        self._max_job_memory_mb = _resolve_float_setting(
            max_job_memory_mb,
            "QUANT_MAX_JOB_MEMORY_MB",
            2048.0,
            min_value=0.0,
            strict_gt=True,
        )
        self._result_ttl_seconds = _resolve_float_setting(
            result_ttl_seconds,
            "QUANT_JOB_RESULT_TTL_SECONDS",
            600.0,
            min_value=0.0,
            strict_gt=False,
        )
        self._max_retained_jobs = _resolve_int_setting(
            max_retained_jobs,
            "QUANT_MAX_RETAINED_JOBS",
            64,
            min_value=1,
        )
        self._execution_mode: ExecutionMode = _resolve_execution_mode(execution_mode)
        self._watchdog_interval_seconds = _resolve_float_setting(
            watchdog_interval_seconds,
            "QUANT_JOB_WATCHDOG_INTERVAL_SECONDS",
            0.02,
            min_value=0.0,
            strict_gt=True,
        )
        self._memory_probe = memory_probe
        self._memory_probe_arity = self._inspect_probe_arity(memory_probe)

        self._executor = ThreadPoolExecutor(max_workers=self._max_workers, thread_name_prefix="quant-job")
        self._lock = threading.Lock()
        self._jobs: dict[str, JobRecord] = {}
        self._active_subprocesses: dict[str, subprocess.Popen[str]] = {}
        self._active_thread_jobs: set[str] = set()

        self._evicted_expired_count = 0
        self._evicted_capacity_count = 0
        self._rejected_queue_full_count = 0
        self._timed_out_count = 0
        self._memory_exceeded_count = 0

        self._shutdown = False
        self._stop_event = threading.Event()
        self._watchdog_thread: threading.Thread | None = None
        _register_manager_for_exit(self)

    def __enter__(self) -> JobManager:
        return self

    def __exit__(self, _exc_type: Any, _exc: Any, _tb: Any) -> None:
        self.shutdown()

    @staticmethod
    def _inspect_probe_arity(probe: Callable[..., float | None] | None) -> tuple[int, str | None]:
        if probe is None:
            return (0, None)
        try:
            sig = inspect.signature(probe)
        except (TypeError, ValueError):
            return (0, None)
        positional = [
            p
            for p in sig.parameters.values()
            if p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
        ]
        if len(positional) == 0:
            return (0, None)
        if len(positional) == 1:
            return (1, positional[0].name)
        return (2, positional[0].name)

    def _invoke_memory_probe(self, record: JobRecord) -> float | None:
        probe = self._memory_probe
        if probe is None:
            return None
        arity, first_name = self._memory_probe_arity
        try:
            if arity == 0:
                val = probe()
            elif arity == 1:
                if first_name in {"record", "job_record"}:
                    val = probe(record)
                elif first_name == "pid":
                    val = probe(record.process_pid)
                else:
                    val = probe(record.job_id)
            else:
                val = probe(record.job_id, record.process_pid)
        except Exception:
            return None
        return float(val) if val is not None else None

    def _running_jobs_locked(self) -> int:
        """Count occupied executor slots, including threads whose jobs already reached a terminal state."""
        running_non_thread = sum(
            1
            for job_id, record in self._jobs.items()
            if record.status == "running" and job_id not in self._active_thread_jobs
        )
        return running_non_thread + len(self._active_thread_jobs)

    def _ensure_watchdog_started_locked(self) -> None:
        if self._shutdown or (self._watchdog_thread is not None and self._watchdog_thread.is_alive()):
            return
        t = threading.Thread(
            target=self._watchdog_loop,
            name="quant-job-watchdog",
            daemon=True,
        )
        self._watchdog_thread = t
        t.start()

    def _should_use_subprocess(self, request: Any, runner: JobRunner) -> tuple[bool, dict[str, Any] | None]:
        if self._execution_mode == "thread":
            return (False, None)

        spec = _resolve_subprocess_runner_spec(request, runner)
        if self._execution_mode == "process":
            if spec is None:
                raise QuantEngineError(
                    INVALID_QUANT_PARAMS,
                    "process 隔离模式要求任务执行器为内置分发器或模块顶层可导入函数。",
                    status_code=400,
                )
            return (True, spec)

        # execution_mode == "auto": every built-in engine runs in a killable subprocess,
        # independent of mode or input size. Custom handlers / closures remain in thread mode.
        if spec is not None and spec.get("kind") == "builtin":
            return (True, spec)
        return (False, None)

    def _evict_terminal_jobs_locked(self, now_mono: float) -> bool:
        evicted_any = False

        # 1) Expire terminal jobs whose age >= result_ttl_seconds
        expired_ids = [
            jid
            for jid, rec in self._jobs.items()
            if rec.status in TERMINAL_STATUSES
            and rec.finished_monotonic is not None
            and (now_mono - rec.finished_monotonic) >= self._result_ttl_seconds
        ]
        for jid in expired_ids:
            rec = self._jobs.pop(jid, None)
            if rec is not None:
                rec.result = None
                rec.experiment_id = None
                rec.trials_count = None
                rec.critic_precheck = None
                rec.error = None
                rec.future = None
                rec.process = None
                self._evicted_expired_count += 1
                evicted_any = True

        # 2) Enforce max_retained_jobs capacity cap on remaining terminal jobs (evict oldest first)
        terminal_entries = [
            (
                rec.finished_monotonic if rec.finished_monotonic is not None else 0.0,
                rec.created_monotonic,
                jid,
            )
            for jid, rec in self._jobs.items()
            if rec.status in TERMINAL_STATUSES
        ]
        overflow = len(terminal_entries) - self._max_retained_jobs
        if overflow > 0:
            terminal_entries.sort()
            for _, _, jid in terminal_entries[:overflow]:
                rec = self._jobs.pop(jid, None)
                if rec is not None:
                    rec.result = None
                    rec.experiment_id = None
                    rec.trials_count = None
                    rec.critic_precheck = None
                    rec.error = None
                    rec.future = None
                    rec.process = None
                    self._evicted_capacity_count += 1
                    evicted_any = True

        return evicted_any

    def _apply_forced_termination_locked(self, record: JobRecord, now_mono: float) -> bool:
        """Atomically apply a pre-recorded forced termination (idempotent across watchdog/cancel/worker)."""
        self._active_subprocesses.pop(record.job_id, None)
        record.process = None
        forced = record.forced_termination
        if forced is None or record.status in TERMINAL_STATUSES:
            return False

        status, stage, error_dict, reason = forced
        record.status = status
        record.stage = stage
        record.error = error_dict
        record.result = None
        record.future = None
        record.finished_at = _utc_now_iso()
        record.finished_monotonic = now_mono
        if reason == "timeout":
            self._timed_out_count += 1
        elif reason == "memory_limit":
            self._memory_exceeded_count += 1
        return True

    def _force_terminate_subprocess_record(
        self,
        record: JobRecord,
        *,
        status: JobStatus,
        stage: str,
        error: dict[str, Any] | None,
        reason: CancelReason,
        details: dict[str, Any] | None = None,
    ) -> None:
        with self._lock:
            if record.status in TERMINAL_STATUSES:
                return
            record.cancel_token.cancel(reason=reason, details=details)
            if record.forced_termination is None:
                record.forced_termination = (status, stage, error, reason)
            proc = record.process

        # Terminate & reap strictly outside self._lock so /health and other jobs are never blocked.
        _terminate_subprocess(proc, grace_seconds=0.1)

        now_mono = time.monotonic()
        evicted = False
        with self._lock:
            self._apply_forced_termination_locked(record, now_mono)
            evicted = self._evict_terminal_jobs_locked(now_mono)
        if evicted:
            gc.collect()

    def _watchdog_loop(self) -> None:
        while not self._stop_event.wait(self._watchdog_interval_seconds):
            now_mono = time.monotonic()
            evicted = False
            running_snapshot: list[tuple[JobRecord, float, Literal["thread", "process"], int | None, float | None]] = []

            with self._lock:
                evicted = self._evict_terminal_jobs_locked(now_mono)
                for rec in self._jobs.values():
                    if rec.status == "running" and rec.started_monotonic is not None and rec.forced_termination is None:
                        running_snapshot.append(
                            (
                                rec,
                                rec.started_monotonic,
                                rec.execution_mode,
                                rec.process_pid,
                                rec.baseline_rss_mb,
                            )
                        )

            if evicted:
                gc.collect()
            if not running_snapshot:
                continue

            parent_rss_mb: float | None = None
            sampled_parent_rss = False

            for rec, started_mono, exec_mode, pid, baseline_rss_mb in running_snapshot:
                if self._stop_event.is_set():
                    break
                if rec.status != "running" or rec.forced_termination is not None:
                    continue
                check_mono = time.monotonic()
                elapsed = check_mono - started_mono

                # 1) Hard wall-clock timeout guard
                if elapsed > self._job_timeout_seconds:
                    details = {
                        "timeoutSeconds": self._job_timeout_seconds,
                        "elapsedSeconds": round(elapsed, 4),
                        "executionMode": exec_mode,
                    }
                    err_dict = {
                        "code": QUANT_JOB_TIMEOUT,
                        "message": f"量化计算任务执行超时（>{self._job_timeout_seconds:g}s），已强制中止。",
                        "details": details,
                    }
                    if exec_mode == "process":
                        self._force_terminate_subprocess_record(
                            rec,
                            status="failed",
                            stage="timed_out",
                            error=err_dict,
                            reason="timeout",
                            details=details,
                        )
                    else:
                        with self._lock:
                            if rec.status == "running":
                                rec.cancel_token.cancel(reason="timeout", details=details)
                                rec.status = "failed"
                                rec.stage = "timed_out"
                                rec.error = err_dict
                                rec.result = None
                                rec.finished_at = _utc_now_iso()
                                rec.finished_monotonic = time.monotonic()
                                self._timed_out_count += 1
                    continue

                # 2) Per-job memory limit guard
                observed_mb: float | None = None
                if self._memory_probe is not None:
                    observed_mb = self._invoke_memory_probe(rec)
                elif exec_mode == "process":
                    curr_pid = pid if pid is not None else rec.process_pid
                    if curr_pid is not None:
                        observed_mb = _read_process_rss_mb(curr_pid)
                        pid = curr_pid
                else:
                    curr_baseline = baseline_rss_mb if baseline_rss_mb is not None else rec.baseline_rss_mb
                    if curr_baseline is not None:
                        if not sampled_parent_rss:
                            parent_rss_mb = _read_process_rss_mb(os.getpid())
                            sampled_parent_rss = True
                        if parent_rss_mb is not None:
                            observed_mb = max(0.0, parent_rss_mb - curr_baseline)

                if observed_mb is None:
                    continue

                if rec.peak_memory_mb is None or observed_mb > rec.peak_memory_mb:
                    rec.peak_memory_mb = observed_mb

                if observed_mb > self._max_job_memory_mb:
                    details = {
                        "maxMemoryMb": self._max_job_memory_mb,
                        "observedMemoryMb": round(observed_mb, 3),
                        "executionMode": exec_mode,
                    }
                    if pid is not None:
                        details["pid"] = pid
                    err_dict = {
                        "code": QUANT_JOB_MEMORY_EXCEEDED,
                        "message": (
                            f"量化计算任务物理内存超出上限（{observed_mb:.1f} MB > "
                            f"{self._max_job_memory_mb:g} MB），已强制中止。"
                        ),
                        "details": details,
                    }
                    if exec_mode == "process":
                        self._force_terminate_subprocess_record(
                            rec,
                            status="failed",
                            stage="memory_exceeded",
                            error=err_dict,
                            reason="memory_limit",
                            details=details,
                        )
                    else:
                        trigger_gc = False
                        with self._lock:
                            if rec.status == "running":
                                rec.cancel_token.cancel(reason="memory_limit", details=details)
                                rec.status = "failed"
                                rec.stage = "memory_exceeded"
                                rec.error = err_dict
                                rec.result = None
                                rec.finished_at = _utc_now_iso()
                                rec.finished_monotonic = time.monotonic()
                                self._memory_exceeded_count += 1
                                trigger_gc = True
                        if trigger_gc:
                            gc.collect()

    def _run_in_subprocess(
        self,
        record: JobRecord,
        request: Any,
        runner_spec: dict[str, Any],
        update_progress: ProgressCallback,
    ) -> None:
        req_payload = {
            "jobId": record.job_id,
            "runner": runner_spec,
            "request": _serialize_request(request),
        }

        env = os.environ.copy()
        existing_pp = env.get("PYTHONPATH", "")
        pp_parts = [p for p in existing_pp.split(os.pathsep) if p]
        if _PACKAGE_ROOT not in pp_parts:
            pp_parts.insert(0, _PACKAGE_ROOT)
        env["PYTHONPATH"] = os.pathsep.join(pp_parts)
        env["PYTHONUNBUFFERED"] = "1"

        proc: subprocess.Popen[str] | None = None
        with tempfile.TemporaryDirectory(prefix=f"quant_job_{record.job_id}_") as tmp_dir_str:
            tmp_dir = Path(tmp_dir_str)
            req_path = tmp_dir / "request.json"
            res_path = tmp_dir / "result.json"
            stderr_path = tmp_dir / "stderr.log"
            _write_json_atomic(req_path, req_payload)

            with stderr_path.open("w", encoding="utf-8") as stderr_fh:
                cmd = [
                    sys.executable,
                    "-m",
                    "quant_engine.jobs",
                    "--worker-request",
                    str(req_path),
                    "--worker-result",
                    str(res_path),
                ]
                proc = subprocess.Popen(
                    cmd,
                    stdout=subprocess.PIPE,
                    stderr=stderr_fh,
                    text=True,
                    env=env,
                    start_new_session=(os.name == "posix"),
                )

                aborted_early = False
                with self._lock:
                    if record.status in TERMINAL_STATUSES or record.cancel_token.is_cancelled() or self._shutdown:
                        aborted_early = True
                    else:
                        record.process = proc
                        record.process_pid = proc.pid
                        self._active_subprocesses[record.job_id] = proc

                if aborted_early:
                    _terminate_subprocess(proc, grace_seconds=0.1)
                    if proc.stdout is not None:
                        try:
                            proc.stdout.close()
                        except OSError:
                            pass
                    return

                try:
                    if proc.stdout is not None:
                        for raw_line in proc.stdout:
                            line = raw_line.strip()
                            if line.startswith(_PROGRESS_PREFIX):
                                body = line[len(_PROGRESS_PREFIX) :]
                                try:
                                    evt = json.loads(body)
                                    update_progress(float(evt.get("progress", 0.0)), str(evt.get("stage", "running")))
                                except (ValueError, TypeError):
                                    pass
                finally:
                    if proc.stdout is not None:
                        try:
                            proc.stdout.close()
                        except OSError:
                            pass
                    try:
                        proc.wait(timeout=2.0)
                    except subprocess.TimeoutExpired:
                        _terminate_subprocess(proc, grace_seconds=0.1)

            # Subprocess has exited and been reaped; parse result.json before tmp_dir cleanup
            result_payload: dict[str, Any] | None = None
            if res_path.exists():
                try:
                    result_payload = json.loads(res_path.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    result_payload = None

            returncode = proc.returncode

        now_mono = time.monotonic()
        evicted = False
        with self._lock:
            if self._active_subprocesses.get(record.job_id) is proc:
                self._active_subprocesses.pop(record.job_id, None)
            if record.process is proc:
                record.process = None

            if record.forced_termination is not None:
                self._apply_forced_termination_locked(record, now_mono)
                evicted = self._evict_terminal_jobs_locked(now_mono)
            elif record.status in TERMINAL_STATUSES:
                evicted = self._evict_terminal_jobs_locked(now_mono)
            elif record.cancel_token.is_cancelled():
                reason = record.cancel_token.reason or "cancelled"
                if reason == "timeout":
                    record.status = "failed"
                    record.stage = "timed_out"
                    record.error = {
                        "code": QUANT_JOB_TIMEOUT,
                        "message": f"量化计算任务执行超时（>{self._job_timeout_seconds:g}s），已强制中止。",
                        "details": record.cancel_token.details,
                    }
                    self._timed_out_count += 1
                elif reason == "memory_limit":
                    record.status = "failed"
                    record.stage = "memory_exceeded"
                    record.error = {
                        "code": QUANT_JOB_MEMORY_EXCEEDED,
                        "message": "量化计算任务物理内存超出上限，已强制中止。",
                        "details": record.cancel_token.details,
                    }
                    self._memory_exceeded_count += 1
                else:
                    record.status = "cancelled"
                    record.stage = "cancelled"
                    record.error = None
                record.result = None
                record.future = None
                record.finished_at = _utc_now_iso()
                record.finished_monotonic = now_mono
                evicted = self._evict_terminal_jobs_locked(now_mono)
            elif result_payload is not None and result_payload.get("ok") is True:
                record.status = "completed"
                record.stage = "completed"
                record.progress = 1.0
                record.result = result_payload.get("result")
                _sync_record_experiment_meta(record)
                record.error = None
                record.future = None
                record.finished_at = _utc_now_iso()
                record.finished_monotonic = now_mono
                evicted = self._evict_terminal_jobs_locked(now_mono)
            elif result_payload is not None and isinstance(result_payload.get("error"), dict):
                err = result_payload["error"]
                code = err.get("code")
                if code == QUANT_JOB_CANCELLED:
                    record.status = "cancelled"
                    record.stage = "cancelled"
                    record.error = None
                else:
                    record.status = "failed"
                    record.stage = (
                        "timed_out"
                        if code == QUANT_JOB_TIMEOUT
                        else ("memory_exceeded" if code == QUANT_JOB_MEMORY_EXCEEDED else "failed")
                    )
                    record.error = err
                    if code == QUANT_JOB_TIMEOUT:
                        self._timed_out_count += 1
                    elif code == QUANT_JOB_MEMORY_EXCEEDED:
                        self._memory_exceeded_count += 1
                record.result = None
                record.future = None
                record.finished_at = _utc_now_iso()
                record.finished_monotonic = now_mono
                evicted = self._evict_terminal_jobs_locked(now_mono)
            else:
                record.status = "failed"
                record.stage = "failed"
                record.result = None
                record.error = {
                    "code": QUANT_ENGINE_UNAVAILABLE,
                    "message": f"量化计算子进程异常退出（exitCode={returncode}）。",
                    "details": {"exitCode": returncode},
                }
                record.future = None
                record.finished_at = _utc_now_iso()
                record.finished_monotonic = now_mono
                evicted = self._evict_terminal_jobs_locked(now_mono)

        if evicted:
            gc.collect()

    def _run_in_thread(
        self,
        record: JobRecord,
        request: Any,
        runner: JobRunner,
        update_progress: ProgressCallback,
    ) -> None:
        if self._memory_probe is None:
            baseline_rss = _read_process_rss_mb(os.getpid())
            with self._lock:
                record.baseline_rss_mb = baseline_rss

        try:
            output = runner(request, record.cancel_token, update_progress)
        except QuantEngineError as exc:
            now_mono = time.monotonic()
            evicted = False
            trigger_gc = False
            with self._lock:
                if record.status in TERMINAL_STATUSES:
                    trigger_gc = record.cancel_token.reason == "memory_limit"
                else:
                    reason = record.cancel_token.reason
                    if exc.code == QUANT_JOB_CANCELLED or reason == "cancelled":
                        record.status = "cancelled"
                        record.stage = "cancelled"
                        record.error = None
                    elif exc.code == QUANT_JOB_TIMEOUT or reason == "timeout":
                        record.status = "failed"
                        record.stage = "timed_out"
                        record.error = exc.to_dict()
                        self._timed_out_count += 1
                    elif exc.code == QUANT_JOB_MEMORY_EXCEEDED or reason == "memory_limit":
                        record.status = "failed"
                        record.stage = "memory_exceeded"
                        record.error = exc.to_dict()
                        self._memory_exceeded_count += 1
                        trigger_gc = True
                    else:
                        record.status = "failed"
                        record.stage = "failed"
                        record.error = exc.to_dict()
                    record.result = None
                    record.future = None
                    record.finished_at = _utc_now_iso()
                    record.finished_monotonic = now_mono
                evicted = self._evict_terminal_jobs_locked(now_mono)
            if evicted or trigger_gc:
                gc.collect()
            return
        except Exception as exc:
            now_mono = time.monotonic()
            evicted = False
            trigger_gc = False
            with self._lock:
                if record.status in TERMINAL_STATUSES:
                    trigger_gc = record.cancel_token.reason == "memory_limit"
                elif record.cancel_token.is_cancelled():
                    reason = record.cancel_token.reason or "cancelled"
                    if reason == "timeout":
                        record.status = "failed"
                        record.stage = "timed_out"
                        record.error = {
                            "code": QUANT_JOB_TIMEOUT,
                            "message": f"量化计算任务执行超时（>{self._job_timeout_seconds:g}s），已强制中止。",
                            "details": record.cancel_token.details,
                        }
                        self._timed_out_count += 1
                    elif reason == "memory_limit":
                        record.status = "failed"
                        record.stage = "memory_exceeded"
                        record.error = {
                            "code": QUANT_JOB_MEMORY_EXCEEDED,
                            "message": "量化计算任务内存超出上限，已强制中止。",
                            "details": record.cancel_token.details,
                        }
                        self._memory_exceeded_count += 1
                        trigger_gc = True
                    else:
                        record.status = "cancelled"
                        record.stage = "cancelled"
                        record.error = None
                    record.result = None
                    record.future = None
                    record.finished_at = _utc_now_iso()
                    record.finished_monotonic = now_mono
                else:
                    record.status = "failed"
                    record.stage = "failed"
                    record.result = None
                    record.error = {
                        "code": QUANT_ENGINE_UNAVAILABLE,
                        "message": f"量化计算任务执行失败：{type(exc).__name__}",
                        "details": {},
                    }
                    record.future = None
                    record.finished_at = _utc_now_iso()
                    record.finished_monotonic = now_mono
                evicted = self._evict_terminal_jobs_locked(now_mono)
            if evicted or trigger_gc:
                gc.collect()
            return

        now_mono = time.monotonic()
        evicted = False
        discarded = False
        with self._lock:
            if record.status in TERMINAL_STATUSES:
                discarded = True
            elif record.cancel_token.is_cancelled():
                reason = record.cancel_token.reason or "cancelled"
                if reason == "timeout":
                    record.status = "failed"
                    record.stage = "timed_out"
                    record.error = {
                        "code": QUANT_JOB_TIMEOUT,
                        "message": f"量化计算任务执行超时（>{self._job_timeout_seconds:g}s），已强制中止。",
                        "details": record.cancel_token.details,
                    }
                    self._timed_out_count += 1
                elif reason == "memory_limit":
                    record.status = "failed"
                    record.stage = "memory_exceeded"
                    record.error = {
                        "code": QUANT_JOB_MEMORY_EXCEEDED,
                        "message": "量化计算任务内存超出上限，已强制中止。",
                        "details": record.cancel_token.details,
                    }
                    self._memory_exceeded_count += 1
                else:
                    record.status = "cancelled"
                    record.stage = "cancelled"
                    record.error = None
                record.result = None
                record.future = None
                record.finished_at = _utc_now_iso()
                record.finished_monotonic = now_mono
                discarded = True
            else:
                record.status = "completed"
                record.stage = "completed"
                record.progress = 1.0
                record.result = output
                _sync_record_experiment_meta(record)
                record.error = None
                record.future = None
                record.finished_at = _utc_now_iso()
                record.finished_monotonic = now_mono
            evicted = self._evict_terminal_jobs_locked(now_mono)

        if discarded:
            output = None
        if evicted or discarded:
            gc.collect()

    def submit(self, request: QuantJobRequest, runner: JobRunner) -> dict[str, Any]:
        use_subprocess, runner_spec = self._should_use_subprocess(request, runner)
        exec_mode: Literal["thread", "process"] = "process" if use_subprocess else "thread"

        now_mono = time.monotonic()
        job_id = f"qjob_{uuid.uuid4().hex[:24]}"
        mode_name = str(getattr(request, "mode", "unknown"))
        raw_project_id = getattr(request, "projectId", None)
        project_id = (
            raw_project_id.strip()
            if isinstance(raw_project_id, str) and raw_project_id.strip()
            else "default"
        )
        record = JobRecord(
            job_id=job_id,
            mode=mode_name,
            created_monotonic=now_mono,
            execution_mode=exec_mode,
            project_id=project_id,
        )

        def _update_progress(progress: float, stage: str) -> None:
            with self._lock:
                if record.status in TERMINAL_STATUSES:
                    return
                record.progress = max(0.0, min(1.0, float(progress)))
                record.stage = stage

        def _execute() -> None:
            with self._lock:
                if record.status in TERMINAL_STATUSES or record.cancel_token.is_cancelled() or self._shutdown:
                    if record.status not in TERMINAL_STATUSES:
                        record.status = "cancelled"
                        record.stage = "cancelled"
                        record.result = None
                        record.error = None
                        record.finished_at = _utc_now_iso()
                        record.finished_monotonic = time.monotonic()
                    record.future = None
                    return
                record.status = "running"
                record.stage = "loading_data"
                record.started_at = _utc_now_iso()
                record.started_monotonic = time.monotonic()
                if exec_mode == "thread":
                    self._active_thread_jobs.add(job_id)

            try:
                if exec_mode == "process" and runner_spec is not None:
                    self._run_in_subprocess(record, request, runner_spec, _update_progress)
                else:
                    self._run_in_thread(record, request, runner, _update_progress)
            finally:
                if exec_mode == "thread":
                    with self._lock:
                        self._active_thread_jobs.discard(job_id)

        evicted = False
        with self._lock:
            if self._shutdown:
                raise QuantEngineError(
                    QUANT_ENGINE_UNAVAILABLE,
                    "任务执行器已关闭，拒绝接收新任务。",
                    status_code=503,
                )

            evicted = self._evict_terminal_jobs_locked(now_mono)

            running_jobs = self._running_jobs_locked()
            queued_jobs = sum(1 for r in self._jobs.values() if r.status == "queued")
            active_jobs = running_jobs + queued_jobs
            max_active_jobs = self._max_workers + self._max_queued_jobs

            if active_jobs >= max_active_jobs or (
                running_jobs >= self._max_workers and queued_jobs >= self._max_queued_jobs
            ):
                self._rejected_queue_full_count += 1
                raise QuantEngineError(
                    QUANT_JOB_QUEUE_FULL,
                    f"量化任务队列已满（活跃 {active_jobs}/{max_active_jobs}，运行 {running_jobs}/{self._max_workers}，排队 {queued_jobs}/{self._max_queued_jobs}），请稍后重试。",
                    details={
                        "activeJobs": active_jobs,
                        "runningJobs": running_jobs,
                        "queuedJobs": queued_jobs,
                        "maxWorkers": self._max_workers,
                        "maxQueuedJobs": self._max_queued_jobs,
                        "maxActiveJobs": max_active_jobs,
                    },
                    status_code=429,
                )

            self._ensure_watchdog_started_locked()
            self._jobs[job_id] = record
            try:
                future = self._executor.submit(_execute)
            except RuntimeError:
                self._jobs.pop(job_id, None)
                raise QuantEngineError(
                    QUANT_ENGINE_UNAVAILABLE,
                    "任务执行器已关闭，拒绝接收新任务。",
                    status_code=503,
                ) from None
            record.future = future
            response = record.to_dict()

        if evicted:
            gc.collect()
        return response

    @staticmethod
    def _assert_project_access(record: JobRecord, project_id: str | None) -> None:
        owner = record.project_id or "default"
        req_pid = project_id.strip() if isinstance(project_id, str) and project_id.strip() else None
        if owner != "default":
            if req_pid != owner:
                raise QuantEngineError(
                    QUANT_CRITIC_REJECTED,
                    "禁止跨项目访问或取消量化任务。",
                    {"jobId": record.job_id},
                    status_code=403,
                )
        elif req_pid is not None and req_pid != "default":
            raise QuantEngineError(
                QUANT_CRITIC_REJECTED,
                "禁止跨项目访问或取消量化任务。",
                {"jobId": record.job_id},
                status_code=403,
            )

    def get(self, job_id: str, *, project_id: str | None = None) -> dict[str, Any]:
        now_mono = time.monotonic()
        evicted = False
        try:
            with self._lock:
                evicted = self._evict_terminal_jobs_locked(now_mono)
                record = self._jobs.get(job_id)
                if record is None:
                    raise QuantEngineError(
                        QUANT_JOB_NOT_FOUND,
                        f'任务 "{job_id}" 不存在。',
                        {"jobId": job_id},
                        status_code=404,
                    )
                self._assert_project_access(record, project_id)
                return record.to_dict()
        finally:
            if evicted:
                gc.collect()

    def get_project_id(self, job_id: str) -> str:
        with self._lock:
            record = self._jobs.get(job_id)
            if record is not None and record.project_id:
                return record.project_id
            return "default"

    def cancel(self, job_id: str, *, project_id: str | None = None) -> dict[str, Any]:
        now_mono = time.monotonic()
        proc_to_kill: subprocess.Popen[str] | None = None
        record: JobRecord | None = None
        evicted = False

        try:
            with self._lock:
                evicted = self._evict_terminal_jobs_locked(now_mono)
                record = self._jobs.get(job_id)
                if record is None:
                    raise QuantEngineError(
                        QUANT_JOB_NOT_FOUND,
                        f'任务 "{job_id}" 不存在。',
                        {"jobId": job_id},
                        status_code=404,
                    )
                self._assert_project_access(record, project_id)
                if record.status in TERMINAL_STATUSES:
                    response = record.to_dict()
                    proc_to_kill = None
                elif record.status == "running" and record.execution_mode == "process" and record.process is not None:
                    record.cancel_token.cancel(reason="cancelled")
                    if record.forced_termination is None:
                        record.forced_termination = ("cancelled", "cancelled", None, "cancelled")
                    proc_to_kill = record.process
                    response = {}
                else:
                    record.cancel_token.cancel(reason="cancelled")
                    if record.future is not None:
                        record.future.cancel()
                    record.status = "cancelled"
                    record.stage = "cancelled"
                    record.result = None
                    record.error = None
                    record.future = None
                    record.finished_at = _utc_now_iso()
                    record.finished_monotonic = now_mono
                    response = record.to_dict()
                    evicted = self._evict_terminal_jobs_locked(now_mono) or evicted

            if proc_to_kill is not None and record is not None:
                _terminate_subprocess(proc_to_kill, grace_seconds=0.1)
                done_mono = time.monotonic()
                with self._lock:
                    self._apply_forced_termination_locked(record, done_mono)
                    response = record.to_dict()
                    evicted = self._evict_terminal_jobs_locked(done_mono) or evicted

            return response
        finally:
            if evicted:
                gc.collect()

    def stats(self) -> dict[str, Any]:
        now_mono = time.monotonic()
        evicted = False
        with self._lock:
            evicted = self._evict_terminal_jobs_locked(now_mono)
            running_jobs = self._running_jobs_locked()
            queued_jobs = sum(1 for r in self._jobs.values() if r.status == "queued")
            active_jobs = running_jobs + queued_jobs
            retained_terminal = sum(1 for r in self._jobs.values() if r.status in TERMINAL_STATUSES)
            summary = {
                "activeJobs": active_jobs,
                "runningJobs": running_jobs,
                "activeThreadJobs": len(self._active_thread_jobs),
                "queuedJobs": queued_jobs,
                "retainedTerminalJobs": retained_terminal,
                "totalStoredJobs": len(self._jobs),
                "maxWorkers": self._max_workers,
                "maxQueuedJobs": self._max_queued_jobs,
                "jobTimeoutSeconds": self._job_timeout_seconds,
                "maxJobMemoryMb": self._max_job_memory_mb,
                "resultTtlSeconds": self._result_ttl_seconds,
                "maxRetainedJobs": self._max_retained_jobs,
                "executionMode": self._execution_mode,
                "evictedExpiredCount": self._evicted_expired_count,
                "evictedCapacityCount": self._evicted_capacity_count,
                "rejectedQueueFullCount": self._rejected_queue_full_count,
                "timedOutCount": self._timed_out_count,
                "memoryExceededCount": self._memory_exceeded_count,
                "activeSubprocessCount": len(self._active_subprocesses),
            }
        if evicted:
            gc.collect()
        return summary

    def shutdown(self) -> None:
        now_mono = time.monotonic()
        self._stop_event.set()
        procs: list[subprocess.Popen[str]] = []

        with self._lock:
            self._shutdown = True
            procs.extend(self._active_subprocesses.values())
            for record in self._jobs.values():
                if record.process is not None and record.process not in procs:
                    procs.append(record.process)
                if record.status not in TERMINAL_STATUSES:
                    record.cancel_token.cancel(reason="cancelled")
                    if record.future is not None:
                        record.future.cancel()
                    record.status = "cancelled"
                    record.stage = "cancelled"
                    record.result = None
                    record.error = None
                    record.future = None
                    record.finished_at = _utc_now_iso()
                    record.finished_monotonic = now_mono
            watchdog = self._watchdog_thread

        if watchdog is not None and watchdog.is_alive() and threading.current_thread() is not watchdog:
            watchdog.join(timeout=2.0)

        for proc in procs:
            _terminate_subprocess(proc, grace_seconds=0.1)

        with self._lock:
            self._active_subprocesses.clear()
            for record in self._jobs.values():
                record.process = None

        self._executor.shutdown(wait=False, cancel_futures=True)
        with _ATEXIT_LOCK:
            _ACTIVE_JOB_MANAGERS.discard(self)


def _load_worker_callable(runner_spec: dict[str, Any]) -> JobRunner:
    mod_name = str(runner_spec["module"])
    qualname = str(runner_spec["qualname"])
    mod_file = runner_spec.get("file")

    mod: Any = None
    try:
        mod = importlib.import_module(mod_name)
    except ModuleNotFoundError:
        if not mod_file:
            raise
        spec = importlib.util.spec_from_file_location(mod_name, str(mod_file))
        if spec is None or spec.loader is None:
            raise ImportError(f"无法加载子进程执行器模块：{mod_name} ({mod_file})") from None
        mod = importlib.util.module_from_spec(spec)
        sys.modules[mod_name] = mod
        spec.loader.exec_module(mod)

    fn = getattr(mod, qualname, None)
    if not callable(fn):
        raise ImportError(f"模块 {mod_name} 中未找到可调用对象 {qualname}")
    return fn


def _run_subprocess_worker(request_file: Path, result_file: Path) -> int:
    cancel_token = CancelToken()

    def _on_sigterm(_signum: int, _frame: Any) -> None:
        cancel_token.cancel(reason="cancelled")

    try:
        signal.signal(signal.SIGTERM, _on_sigterm)
    except (ValueError, OSError):
        pass

    def _progress_cb(progress: float, stage: str) -> None:
        clamped = max(0.0, min(1.0, float(progress)))
        line = f"{_PROGRESS_PREFIX}{json.dumps({'progress': clamped, 'stage': str(stage)}, ensure_ascii=False)}\n"
        out_stream = sys.__stdout__ or sys.stdout
        try:
            out_stream.write(line)
            out_stream.flush()
        except OSError:
            pass

    try:
        payload = json.loads(request_file.read_text(encoding="utf-8"))
        runner_spec = payload.get("runner") or {}
        raw_req = payload.get("request") or {}
        kind = runner_spec.get("kind")

        if kind == "builtin":
            from .schemas import QuantJobRequest

            req = QuantJobRequest.model_validate(raw_req)
            output = dispatch_builtin_job(req, cancel_token, _progress_cb)
        elif kind == "callable":
            fn = _load_worker_callable(runner_spec)
            req_proxy = _SubprocessRequestProxy(raw_req)
            output = fn(req_proxy, cancel_token, _progress_cb)
        else:
            raise QuantEngineError(INVALID_QUANT_PARAMS, f"不支持的子进程任务类型：{kind!r}")

        _write_json_atomic(result_file, {"ok": True, "result": output})
        return 0
    except QuantEngineError as exc:
        _write_json_atomic(
            result_file,
            {
                "ok": False,
                "error": exc.to_dict(),
                "statusCode": exc.status_code,
            },
        )
        return 0
    except Exception as exc:
        _write_json_atomic(
            result_file,
            {
                "ok": False,
                "error": {
                    "code": QUANT_ENGINE_UNAVAILABLE,
                    "message": f"量化计算任务执行失败：{type(exc).__name__}",
                    "details": {},
                },
                "statusCode": 500,
            },
        )
        return 1


def _main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Quant engine isolated job worker")
    parser.add_argument("--worker-request", required=True)
    parser.add_argument("--worker-result", required=True)
    args = parser.parse_args(argv)
    return _run_subprocess_worker(Path(args.worker_request), Path(args.worker_result))


if __name__ == "__main__":
    raise SystemExit(_main())
