"""FastAPI service for quant-engine with Bearer token auth, sync lightweight endpoints, and bounded async job execution."""

from __future__ import annotations

import asyncio
import hmac
import os
from contextlib import asynccontextmanager
from typing import Any, Callable

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import ValidationError

from . import __version__, ensure_lightgbm_runtime
from .dsl import validate_dsl_expressions
from .errors import (
    INVALID_QUANT_PARAMS,
    QUANT_ENGINE_UNAVAILABLE,
    QUANT_LAKE_UNAVAILABLE,
    UNAUTHORIZED,
    QuantEngineError,
    require,
)
from .io_loader import LoadedDataset, load_dataset, validate_request_local_paths
from .jobs import (
    _AUTO_REGISTER_MODES,
    CancelToken,
    ExecutionMode,
    JobManager,
    ProgressCallback,
    _invoke_cn_backtest_v2,
    _invoke_factor_v2,
    _invoke_portfolio_v2,
    _load_optional_macro_df,
    dispatch_builtin_job,
)
from .schemas import (
    DslValidateRequest,
    ExperimentRequest,
    LakeSyncRequest,
    PaperRequest,
    ProfileRequest,
    QuantJobRequest,
)

ModeHandler = Callable[[QuantJobRequest, LoadedDataset, CancelToken, ProgressCallback], dict[str, Any]]

# Pluggable hook registry for mode dispatch (T5 wires factor_v2 / cn_backtest_v2 / portfolio_v2 seamlessly).
_CUSTOM_HANDLERS: dict[str, ModeHandler] = {}


def register_mode_handler(mode: str, handler: ModeHandler) -> None:
    """Register or override a mode handler (used for integration & test harnesses)."""
    _CUSTOM_HANDLERS[mode] = handler


def clear_custom_mode_handlers() -> None:
    _CUSTOM_HANDLERS.clear()


def _resolve_bearer_token(explicit_token: str | None) -> str | None:
    if explicit_token is not None:
        return explicit_token
    return os.environ.get("QUANT_ENGINE_TOKEN")


def _authorize_request(request: Request, explicit_token: str | None) -> None:
    expected = _resolve_bearer_token(explicit_token)
    if not expected:
        raise QuantEngineError(
            UNAUTHORIZED,
            "未配置 QUANT_ENGINE_TOKEN，服务拒绝未授权访问。",
            status_code=401,
        )
    auth_header = request.headers.get("authorization")
    if not auth_header or not auth_header.startswith("Bearer "):
        raise QuantEngineError(
            UNAUTHORIZED,
            "缺少有效的 Authorization: Bearer <token> 鉴权头。",
            status_code=401,
        )
    provided = auth_header[7:].strip()
    if not provided or not hmac.compare_digest(provided, expected):
        raise QuantEngineError(
            UNAUTHORIZED,
            "Bearer Token 无效，拒绝访问。",
            status_code=401,
        )


def _can_run_dispatch_in_subprocess(request: QuantJobRequest) -> bool:
    return request.mode not in _CUSTOM_HANDLERS


def _dispatch_job(
    request: QuantJobRequest,
    cancel_token: CancelToken,
    progress_cb: ProgressCallback,
) -> dict[str, Any]:
    if request.mode in _CUSTOM_HANDLERS:
        cancel_token.check_cancelled()
        progress_cb(0.05, "loading_dataset")
        require_matrix = request.mode in {"portfolio", "full"}
        dataset = load_dataset(request, require_matrix_kind=require_matrix)
        cancel_token.check_cancelled()
        progress_cb(0.20, f"running_{request.mode}")
        output = _CUSTOM_HANDLERS[request.mode](request, dataset, cancel_token, progress_cb)
        cancel_token.check_cancelled()
        progress_cb(1.0, "completed")
        return {
            "format": 2,
            "mode": request.mode,
            "profile": dataset.profile,
            "output": output,
        }

    return dispatch_builtin_job(request, cancel_token, progress_cb)


_dispatch_job._quant_builtin_dispatcher = True  # type: ignore[attr-defined]
_dispatch_job._quant_can_run_in_subprocess = _can_run_dispatch_in_subprocess  # type: ignore[attr-defined]


def create_app(
    *,
    token: str | None = None,
    max_workers: int | None = None,
    max_queued_jobs: int | None = None,
    job_timeout_seconds: float | None = None,
    max_job_memory_mb: float | None = None,
    result_ttl_seconds: float | None = None,
    max_retained_jobs: int | None = None,
    execution_mode: ExecutionMode | None = None,
    watchdog_interval_seconds: float | None = None,
    lake_fetchers: dict[str, Callable[[LakeSyncRequest], dict[str, Any]]] | None = None,
) -> FastAPI:
    """Create configured FastAPI application instance with bounded job resource isolation."""
    ensure_lightgbm_runtime()
    job_manager = JobManager(
        max_workers=max_workers,
        max_queued_jobs=max_queued_jobs,
        job_timeout_seconds=job_timeout_seconds,
        max_job_memory_mb=max_job_memory_mb,
        result_ttl_seconds=result_ttl_seconds,
        max_retained_jobs=max_retained_jobs,
        execution_mode=execution_mode,
        watchdog_interval_seconds=watchdog_interval_seconds,
    )

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        yield
        job_manager.shutdown()

    application = FastAPI(
        title="DSH Deterministic Quant Engine V2",
        version=__version__,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )
    application.state.job_manager = job_manager
    application.state.lake_fetchers = dict(lake_fetchers or {})

    @application.middleware("http")
    async def bearer_auth_middleware(request: Request, call_next):
        if request.url.path == "/health":
            return await call_next(request)
        try:
            _authorize_request(request, token)
        except QuantEngineError as exc:
            return JSONResponse(status_code=exc.status_code, content=exc.to_response_body())
        return await call_next(request)

    @application.exception_handler(QuantEngineError)
    async def quant_error_handler(_request: Request, exc: QuantEngineError):
        return JSONResponse(status_code=exc.status_code, content=exc.to_response_body())

    @application.exception_handler(RequestValidationError)
    async def request_validation_handler(_request: Request, exc: RequestValidationError):
        return JSONResponse(
            status_code=400,
            content={
                "ok": False,
                "error": {
                    "code": INVALID_QUANT_PARAMS,
                    "message": "请求参数校验失败，请检查字段类型、枚举与取值范围。",
                    "details": {"errors": exc.errors()},
                },
            },
        )

    @application.exception_handler(ValidationError)
    async def pydantic_validation_handler(_request: Request, exc: ValidationError):
        return JSONResponse(
            status_code=400,
            content={
                "ok": False,
                "error": {
                    "code": INVALID_QUANT_PARAMS,
                    "message": "请求参数校验失败，请检查字段类型、枚举与取值范围。",
                    "details": {"errors": exc.errors()},
                },
            },
        )

    @application.exception_handler(Exception)
    async def fallback_error_handler(_request: Request, _exc: Exception):
        return JSONResponse(
            status_code=500,
            content={
                "ok": False,
                "error": {
                    "code": QUANT_ENGINE_UNAVAILABLE,
                    "message": "量化计算引擎内部错误。",
                    "details": {},
                },
            },
        )

    @application.get("/health")
    async def health():
        st = job_manager.stats()
        return {
            "ok": True,
            "engine": "quant-engine",
            "version": __version__,
            "queue": {
                "activeJobs": st["activeJobs"],
                "runningJobs": st["runningJobs"],
                "queuedJobs": st["queuedJobs"],
                "retainedTerminalJobs": st["retainedTerminalJobs"],
                "activeSubprocessCount": st["activeSubprocessCount"],
            },
            "limits": {
                "maxWorkers": st["maxWorkers"],
                "maxQueuedJobs": st["maxQueuedJobs"],
                "jobTimeoutSeconds": st["jobTimeoutSeconds"],
                "maxJobMemoryMb": st["maxJobMemoryMb"],
                "resultTtlSeconds": st["resultTtlSeconds"],
                "maxRetainedJobs": st["maxRetainedJobs"],
                "executionMode": st["executionMode"],
            },
        }

    @application.post("/v2/quant/profile")
    async def profile_endpoint(payload: dict[str, Any]):
        req = ProfileRequest.model_validate(payload)
        validate_request_local_paths(req)
        ds = await asyncio.to_thread(load_dataset, req, require_matrix_kind=False)
        return {"ok": True, "profile": ds.profile}

    @application.post("/v2/quant/lake/sync")
    async def lake_sync_endpoint(payload: dict[str, Any]):
        from .lake.cn_sync import sync_cn
        from .lake.us_sync import sync_us
        req = LakeSyncRequest.model_validate(payload)
        sync = sync_cn if req.market == "cn_a" else sync_us
        result = await asyncio.to_thread(sync, req, fetcher=application.state.lake_fetchers.get(req.market))
        return {"ok": True, **result}

    @application.get("/v2/quant/lake/status")
    async def lake_status_endpoint(market: str | None = None):
        from .lake.store import LakeStore

        if market is not None:
            require(
                market in {"cn_a", "us_etf", "global_etf"},
                INVALID_QUANT_PARAMS,
                f"不支持的市场参数：{market}。",
                {"market": market},
            )
        status = await asyncio.to_thread(LakeStore().status)
        if market is not None:
            return {"ok": True, **status, "market": market}
        return {"ok": True, **status}

    @application.post("/v2/quant/dsl/validate")
    async def dsl_validate_endpoint(payload: dict[str, Any]):
        req = DslValidateRequest.model_validate(payload)
        parsed = validate_dsl_expressions(req.expressions, available_columns=req.availableColumns)
        return {
            "ok": True,
            "valid": True,
            "expressions": [p.to_summary() for p in parsed],
        }

    @application.post("/v2/quant/experiments")
    async def experiments_endpoint(payload: dict[str, Any]):
        from .registry.experiments import ExperimentRegistry

        req = ExperimentRequest.model_validate(payload)
        registry = ExperimentRegistry()
        if req.action == "list":
            items = await asyncio.to_thread(
                registry.list_experiments,
                req.projectId,
                market=req.market,
                limit=req.limit,
            )
            return {"ok": True, "action": "list", "experiments": items, "count": len(items)}
        if req.action == "get":
            assert req.experimentId is not None
            exp = await asyncio.to_thread(registry.get_experiment, req.projectId, req.experimentId)
            return {"ok": True, "action": "get", "experiment": exp, **exp}
        if req.action == "check_duplicate":
            assert req.dailyReturns is not None
            dup = await asyncio.to_thread(
                registry.check_duplicate,
                req.projectId,
                req.dailyReturns,
                market=req.market,
                exclude_experiment_id=req.experimentId,
            )
            return {"ok": True, "action": "check_duplicate", **dup}
        if req.action == "record_review":
            assert req.experimentId is not None and req.verdict is not None and req.reviewNotes is not None
            exp = await asyncio.to_thread(
                registry.record_review,
                req.projectId,
                req.experimentId,
                verdict=req.verdict,
                review_notes=req.reviewNotes,
                triggered_rules=req.triggeredRules,
                drawdown_tolerance=req.drawdownTolerance if req.drawdownTolerance is not None else -0.25,
                waiver=req.waiver.model_dump(mode="json") if req.waiver is not None else None,
            )
            return {"ok": True, "action": "record_review", "experiment": exp, **exp}
        raise QuantEngineError(INVALID_QUANT_PARAMS, f"不支持的实验操作：{req.action}")

    @application.post("/v2/quant/paper")
    async def paper_endpoint(payload: dict[str, Any]):
        from .paper.ledger import PaperLedger

        req = PaperRequest.model_validate(payload)
        ledger = PaperLedger()
        if req.action == "promote":
            assert req.experimentId is not None
            res = await asyncio.to_thread(
                ledger.promote,
                req.projectId,
                req.experimentId,
                initial_capital=req.initialCapital if req.initialCapital is not None else 1_000_000.0,
                portfolio_id=req.portfolioId,
                as_of_date=req.asOfDate,
            )
            return {"ok": True, "action": "promote", **res}
        if req.action == "signals":
            assert req.portfolioId is not None
            res = await asyncio.to_thread(
                ledger.signals,
                req.projectId,
                req.portfolioId,
                as_of_date=req.asOfDate,
            )
            return {"ok": True, "action": "signals", **res}
        if req.action == "update":
            assert req.portfolioId is not None and req.asOfDate is not None
            res = await asyncio.to_thread(
                ledger.update,
                req.projectId,
                req.portfolioId,
                as_of_date=req.asOfDate,
            )
            return {"ok": True, "action": "update", **res}
        if req.action == "status":
            assert req.portfolioId is not None
            res = await asyncio.to_thread(ledger.status, req.projectId, req.portfolioId)
            return {"ok": True, "action": "status", **res}
        if req.action == "pause":
            assert req.portfolioId is not None
            res = await asyncio.to_thread(ledger.pause, req.projectId, req.portfolioId)
            return {"ok": True, "action": "pause", **res}
        raise QuantEngineError(INVALID_QUANT_PARAMS, f"不支持的模拟盘操作：{req.action}")

    def _resolve_job_project_scope(request: Request, query_project_id: str | None, body_project_id: str | None = None) -> str | None:
        header_pid = request.headers.get("x-quant-project-id")
        candidates: list[str] = []
        for raw in (query_project_id, body_project_id, header_pid):
            if raw is not None:
                s = str(raw).strip()
                require(bool(s), INVALID_QUANT_PARAMS, "projectId 不能为空字符串。", {"field": "projectId"})
                candidates.append(s)
        if not candidates:
            return None
        unique = set(candidates)
        require(
            len(unique) == 1,
            INVALID_QUANT_PARAMS,
            "请求中多个来源的 projectId 不一致。",
            {"field": "projectId"},
        )
        return candidates[0]

    @application.post("/v2/quant/jobs", status_code=202)
    async def submit_job_endpoint(payload: dict[str, Any]):
        req = QuantJobRequest.model_validate(payload)
        validate_request_local_paths(req)
        if req.mode in _AUTO_REGISTER_MODES and req.mode not in _CUSTOM_HANDLERS:
            from .registry.experiments import (
                is_registry_storage_available,
                is_registry_storage_explicitly_configured,
                resolve_lake_root,
            )

            has_explicit_project = isinstance(req.projectId, str) and bool(req.projectId.strip())
            if (has_explicit_project or is_registry_storage_explicitly_configured()) and not is_registry_storage_available():
                raise QuantEngineError(
                    QUANT_LAKE_UNAVAILABLE,
                    "实验注册表存储不可写，拒绝提交需自动登记的量化任务。",
                    {"lakeRoot": str(resolve_lake_root()), "mode": req.mode},
                    status_code=503,
                )
        job = job_manager.submit(req, _dispatch_job)
        return {"ok": True, "jobId": job["jobId"], "status": job["status"], "job": job}

    @application.get("/v2/quant/jobs/{job_id}")
    async def get_job_endpoint(job_id: str, request: Request, projectId: str | None = None):
        eff_project_id = _resolve_job_project_scope(request, projectId)
        job = job_manager.get(job_id, project_id=eff_project_id)
        if job.get("status") == "completed" and job.get("experimentId"):
            from .registry.experiments import (
                ExperimentRegistry,
                format_red_team_review,
                is_registry_storage_available,
            )

            if is_registry_storage_available():
                project_id = job_manager.get_project_id(job_id)
                try:
                    exp = await asyncio.to_thread(
                        ExperimentRegistry().get_experiment,
                        project_id,
                        str(job["experimentId"]),
                    )
                    job["redTeamReview"] = format_red_team_review(exp)
                except QuantEngineError:
                    pass
        return {"ok": True, **job}

    @application.post("/v2/quant/jobs/{job_id}/cancel")
    async def cancel_job_endpoint(job_id: str, request: Request, projectId: str | None = None):
        body_project_id: str | None = None
        try:
            raw_body = await request.body()
            if raw_body and raw_body.strip():
                import json

                parsed = json.loads(raw_body.decode("utf-8"))
                if isinstance(parsed, dict) and parsed.get("projectId") is not None:
                    body_project_id = str(parsed["projectId"])
        except Exception:
            pass
        eff_project_id = _resolve_job_project_scope(request, projectId, body_project_id)
        job = await asyncio.to_thread(job_manager.cancel, job_id, project_id=eff_project_id)
        return {"ok": True, **job}

    return application


__all__ = [
    "ModeHandler",
    "_CUSTOM_HANDLERS",
    "_dispatch_job",
    "_invoke_cn_backtest_v2",
    "_invoke_factor_v2",
    "_invoke_portfolio_v2",
    "_load_optional_macro_df",
    "app",
    "clear_custom_mode_handlers",
    "create_app",
    "register_mode_handler",
]

app = create_app()
