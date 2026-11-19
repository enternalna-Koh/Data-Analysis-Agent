import asyncio
import json
import logging
import re
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from .auth import authorize
from .connectors import run
from .errors import ConnectorError, require, public_database_error
from .operations import Registry

# Driver errors may contain SQL, account names or credentials. Never emit them.
for name in ("snowflake", "sqlalchemy.engine", "urllib3", "botocore"):
    logging.getLogger(name).setLevel(logging.CRITICAL)

registry = Registry()
executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="dsh-database")
SAFE_ID = re.compile(r"[A-Za-z0-9_-]{1,128}\Z")


@asynccontextmanager
async def lifespan(_app):
    yield
    registry.cancel_all()
    executor.shutdown(wait=False, cancel_futures=True)


app = FastAPI(title="DSH private SQLAlchemy connector", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)


@app.exception_handler(ConnectorError)
async def known_error(_request, error):
    return JSONResponse(status_code=error.status, content={"ok": False, "error": {"code": error.code, "message": error.message, "details": error.details}})


@app.exception_handler(Exception)
async def unexpected_error(_request, _error):
    return JSONResponse(status_code=502, content={"ok": False, "error": {"code": "CONNECTION_FAILED", "message": "连接操作失败，请检查凭据、权限、查询字段和网络设置。"}})


@app.get("/health")
async def health():
    return {"ok": True, "engine": "python-sqlalchemy"}


def execute_worker(body, state):
    timer = threading.Timer(max(0, state.deadline - __import__("time").monotonic()), lambda: state.request_cancel(timed_out=True))
    timer.daemon = True
    timer.start()
    try:
        return run(body, state)
    except ConnectorError:
        raise
    except Exception as error:
        raise public_database_error(error, body.get("provider"), body.get("operation")) from None
    finally:
        timer.cancel()
        registry.finish(state)


@app.post("/v1/execute")
async def execute(request: Request):
    authorize(request.headers.get("x-dsh-connection-service"))
    parts, length = [], 0
    async for part in request.stream():
        length += len(part)
        require(length <= 256 * 1024, "请求超过大小限制。", "REQUEST_TOO_LARGE", 413)
        parts.append(part)
    try:
        body = json.loads(b"".join(parts))
    except Exception:
        raise ConnectorError("INVALID_JSON", "请求必须是有效 JSON。") from None
    require(isinstance(body, dict) and isinstance(body.get("operationId"), str) and SAFE_ID.fullmatch(body["operationId"]), "操作标识无效。")
    require(body.get("provider") in {"snowflake", "builtin-postgres", "postgresql"}, "此数据库尚未接入。", "PROVIDER_NOT_IMPLEMENTED")
    require(body.get("operation") in {"test", "refresh", "preview", "query"}, "操作类型无效。")
    require(all(isinstance(body.get(key, {}), dict) for key in ("config", "credentials", "payload")), "请求格式无效。")
    seconds = 30 if body["operation"] == "test" else 60
    state = registry.begin(body["operationId"], seconds)
    loop = asyncio.get_running_loop()
    pending = loop.run_in_executor(executor, execute_worker, body, state)
    try:
        value = await asyncio.wait_for(asyncio.shield(pending), seconds + 25)
        return {"ok": True, "value": value}
    except asyncio.TimeoutError:
        state.request_cancel(timed_out=True)
        # The worker remains registered until it exits; don't claim remote cancel.
        pending.add_done_callback(lambda task: task.exception() if not task.cancelled() else None)
        raise ConnectorError("CANCEL_UNCONFIRMED", "已请求停止超时操作，但尚未确认远端查询结束。", 504) from None
    except asyncio.CancelledError:
        state.request_cancel()
        pending.add_done_callback(lambda task: task.exception() if not task.cancelled() else None)
        raise


@app.post("/v1/operations/{operation_id}/cancel")
async def cancel(operation_id: str, request: Request):
    authorize(request.headers.get("x-dsh-connection-service"))
    require(bool(SAFE_ID.fullmatch(operation_id)), "操作标识无效。")
    registry.cancel(operation_id)
    return {"ok": True, "value": {"cancelRequested": True}}
