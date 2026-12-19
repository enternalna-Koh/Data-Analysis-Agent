"""Idempotent CN sync adapter with an injectable, offline-testable fetcher.

The default adapter requires a configured normalized-data provider. It never
substitutes today's constituents for missing history or guesses announcement dates.
"""

from __future__ import annotations

import json
import os
from typing import Any, Callable, Mapping
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from ..errors import INVALID_QUANT_PARAMS, QUANT_LAKE_UNAVAILABLE, QuantEngineError, require
from ..schemas import LakeSyncRequest
from .store import LakeStore

Fetcher = Callable[[LakeSyncRequest], Mapping[str, Any]]


def provider_fetcher(config: LakeSyncRequest, *, market: str) -> Mapping[str, Any]:
    """POST the strict sync contract to an administrator configured provider."""
    prefix = "QUANT_CN_SYNC" if market == "cn_a" else "QUANT_US_SYNC"
    endpoint = os.environ.get(f"{prefix}_URL", "").strip()
    require(endpoint.startswith(("https://", "http://")), QUANT_LAKE_UNAVAILABLE, f"请配置 {prefix}_URL 或注入 PIT fetcher；禁止用当前成分/缺失公告日伪造历史。", status_code=503)
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    provider_token = os.environ.get(f"{prefix}_TOKEN")
    if provider_token:
        headers["Authorization"] = f"Bearer {provider_token}"
    request = Request(endpoint, data=json.dumps(config.model_dump(mode="json")).encode(), headers=headers, method="POST")
    try:
        with urlopen(request, timeout=30) as response:
            content = response.read(128 * 1024 * 1024 + 1)
            require(len(content) <= 128 * 1024 * 1024, QUANT_LAKE_UNAVAILABLE, "数据源响应超过同步批次上限，请缩短日期区间。", status_code=503)
            payload = json.loads(content)
    except QuantEngineError:
        raise
    except (HTTPError, URLError, OSError, ValueError):
        raise QuantEngineError(QUANT_LAKE_UNAVAILABLE, "PIT 数据源不可用或返回非法 JSON。", status_code=503) from None
    tables = payload.get("tables", payload) if isinstance(payload, dict) else None
    require(isinstance(tables, dict), QUANT_LAKE_UNAVAILABLE, "数据源必须返回规范表映射。", status_code=503)
    return tables


def sync_cn(config: LakeSyncRequest | dict[str, Any], *, store: LakeStore | None = None, fetcher: Fetcher | None = None) -> dict[str, Any]:
    request = config if isinstance(config, LakeSyncRequest) else LakeSyncRequest.model_validate(config)
    require(request.market == "cn_a", INVALID_QUANT_PARAMS, "CN 同步器仅支持 cn_a。")
    tables = dict(fetcher(request) if fetcher is not None else provider_fetcher(request, market="cn_a"))
    required = {"cn_equity_daily"}
    if request.pool in {"csi300", "csi500", "csi1000"}:
        required.add("cn_index_members")
    if request.includeFinancialPit:
        required.add("cn_financial_pit")
    require(required.issubset(tables), QUANT_LAKE_UNAVAILABLE, "PIT 数据源缺少所请求的规范表。", {"missingTables": sorted(required - tables.keys())}, status_code=503)
    require(set(tables) <= {"cn_equity_daily", "cn_index_members", "cn_financial_pit", "macro_daily_pit"}, INVALID_QUANT_PARAMS, "CN 同步器返回了不属于该市场的表。")
    result = (store or LakeStore()).upsert_many(tables)
    return {"market": request.market, "range": {"startDate": request.startDate, "endDate": request.endDate}, **result}
