"""Idempotent adjusted ETF and causal macro sync, with injected fetchers."""

from __future__ import annotations

from typing import Any

from ..errors import INVALID_QUANT_PARAMS, QUANT_LAKE_UNAVAILABLE, require
from ..schemas import LakeSyncRequest
from .cn_sync import Fetcher, provider_fetcher
from .store import LakeStore


def sync_us(config: LakeSyncRequest | dict[str, Any], *, store: LakeStore | None = None, fetcher: Fetcher | None = None) -> dict[str, Any]:
    request = config if isinstance(config, LakeSyncRequest) else LakeSyncRequest.model_validate(config)
    require(request.market in {"us_etf", "global_etf"}, INVALID_QUANT_PARAMS, "US 同步器仅支持 us_etf/global_etf。")
    tables = dict(fetcher(request) if fetcher is not None else provider_fetcher(request, market=request.market))
    required = {"us_etf_daily"}
    if request.includeMacroPit:
        required.add("macro_daily_pit")
    require(required.issubset(tables), QUANT_LAKE_UNAVAILABLE, "ETF 数据源缺少所请求的行情/宏观表。", {"missingTables": sorted(required - tables.keys())}, status_code=503)
    require(set(tables) <= {"us_etf_daily", "macro_daily_pit"}, INVALID_QUANT_PARAMS, "US 同步器返回了不属于该市场的表。")
    result = (store or LakeStore()).upsert_many(tables)
    return {"market": request.market, "range": {"startDate": request.startDate, "endDate": request.endDate}, **result}
