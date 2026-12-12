"""Market data helpers for fetching A-share, US equity, and crypto OHLCV data
into Data-Analysis-Agent Jupyter notebooks and project files.

Zero API keys are required for default public market data fetches via AKShare,
yfinance, and CCXT. Output DataFrames preserve explicit adjustment-basis column
names compatible with ``graphic-analysis/file-adapter/quant/schema-detector.mjs``.
"""

from __future__ import annotations

import datetime as _dt
import hashlib
import json
import math
import os
import re
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Iterable, Optional
from zoneinfo import ZoneInfo

import pandas as pd

_MAX_FILE_BYTES = 12 * 1024 * 1024
_WORKSPACE_ID_RE = re.compile(r"^p_[a-f0-9]{24}$")
_A_SHARE_CODE_RE = re.compile(r"^(SH|SZ|BJ)?(\d{6})(?:\.(SH|SZ|BJ))?$", re.IGNORECASE)
_DAY_MS = 86_400_000


def _a_share_parts(symbol: str) -> tuple[str, str]:
    if not isinstance(symbol, str):
        raise ValueError(f"A 股代码必须是字符串，收到：{symbol!r}")
    cleaned = symbol.strip().upper()
    match = _A_SHARE_CODE_RE.fullmatch(cleaned)
    if not match:
        raise ValueError(f"无效的 A 股代码 '{symbol}'，示例：'000001'、'600519.SH'、'sz000001'")
    prefix, code, suffix = match.groups()
    if prefix and suffix and prefix != suffix:
        raise ValueError(f"A 股代码交易所前缀与后缀不一致：'{symbol}'")
    expected = next((market for market, starts in [('SH', ('6',)), ('SZ', ('0', '3')), ('BJ', ('4', '8', '92'))]
                     if code.startswith(starts)), None)
    if not expected or (prefix or suffix or expected) != expected:
        raise ValueError(f"无法识别 A 股或交易所与代码不匹配：{symbol!r}")
    return expected.lower(), code


def normalize_a_share_symbol(symbol: str) -> str:
    """Normalize an A-share ticker such as '600519.SH' or 'sz000001' to 6 digits."""
    return _a_share_parts(symbol)[1]


def format_a_share_prefixed_symbol(symbol: str) -> str:
    """Return lowercase exchange-prefixed A-share symbol ('sh600519', 'sz000001', 'bj430047')."""
    return ''.join(_a_share_parts(symbol))


def _parse_date(value: object, *, default: Optional[_dt.date] = None) -> Optional[_dt.date]:
    if value is None:
        return default
    if isinstance(value, _dt.datetime):
        return value.date()
    if isinstance(value, _dt.date):
        return value
    raw = str(value).strip()
    if not raw:
        return default
    for fmt in ("%Y-%m-%d", "%Y%m%d", "%Y/%m/%d"):
        try:
            return _dt.datetime.strptime(raw, fmt).date()
        except ValueError:
            continue
    raise ValueError(f"无效日期：{value!r}")


def _window(start_date, end_date, tz):
    start = _parse_date(start_date)
    last = _dt.datetime.now(tz).date() - _dt.timedelta(days=1)
    end = min(_parse_date(end_date, default=last), last)
    if start is None or start > end:
        raise ValueError("查询区间为空或起始日晚于最后可用的已收盘日期")
    return start, end


def _parse_since_ms(since: object) -> Optional[int]:
    if since is None:
        return None
    if isinstance(since, bool):
        raise ValueError(f"无效的 since 时间：{since!r}")
    if isinstance(since, (int, float)):
        return int(since)
    if isinstance(since, _dt.datetime):
        dt = since if since.tzinfo is not None else since.replace(tzinfo=_dt.timezone.utc)
        return int(dt.timestamp() * 1000)
    if isinstance(since, _dt.date):
        dt = _dt.datetime(since.year, since.month, since.day, tzinfo=_dt.timezone.utc)
        return int(dt.timestamp() * 1000)
    raw = str(since).strip()
    if not raw:
        return None
    ts = pd.to_datetime(raw, utc=True, errors="raise")
    return int(ts.timestamp() * 1000)


def _stock_bars(raw, symbol, start, end, open_col, close_col, period):
    if raw is None or raw.empty:
        raise ValueError(f"{symbol} 没有行情")
    dates = pd.DatetimeIndex(pd.to_datetime(_pick_column(raw, ('日期', 'date', '时间'), 'date')))
    if dates.hasnans:
        raise ValueError(f'{symbol} 行情存在无效日期')
    data = pd.DataFrame({'date': dates.strftime('%Y-%m-%d')})
    for column, aliases in [(open_col, ('开盘', 'open')), ('high', ('最高', 'high')),
                            ('low', ('最低', 'low')), (close_col, ('收盘', 'close')), ('volume', ('成交量', 'volume'))]:
        data[column] = _pick_column(raw, aliases, column).values
    keep = data.date.between(start.isoformat(), end.isoformat())
    if period in ('weekly', 'monthly'):
        # Vendors label periods differently. Reject any period crossing either boundary.
        periods = dates.tz_localize(None).to_period('W-SUN' if period == 'weekly' else 'M')
        keep &= (periods.start_time.date >= start) & (periods.end_time.date <= end)
    return _finalize_ohlcv(data[keep], symbol_value=symbol, open_col=open_col, close_col=close_col)


def _finalize_ohlcv(
    df: pd.DataFrame,
    *,
    symbol_value: str,
    open_col: str,
    close_col: str,
) -> pd.DataFrame:
    expected = ["date", "symbol", open_col, "high", "low", close_col, "volume"]
    if df.empty:
        raise ValueError(f"{symbol_value} 在指定区间无已收盘行情")
    out = df.copy()
    out["symbol"] = symbol_value
    for col in (open_col, "high", "low", close_col, "volume"):
        out[col] = pd.to_numeric(out[col], errors="coerce")
        invalid = out[col] < 0 if col == 'volume' else out[col] <= 0
        if out[col].isna().any() or not out[col].map(math.isfinite).all() or invalid.any():
            raise ValueError(f"{symbol_value} 行情含无效的 {col}，不能删行计算")
    if out.date.isna().any() or out.date.duplicated().any():
        raise ValueError(f"{symbol_value} 行情日期缺失或重复")
    out = out.sort_values('date').reset_index(drop=True)
    return out[expected]


def _pick_column(df: pd.DataFrame, candidates: Iterable[str], label: str) -> pd.Series:
    lower_map = {str(col).strip().lower(): col for col in df.columns}
    for cand in candidates:
        if cand in df.columns:
            return df[cand]
        hit = lower_map.get(cand.lower())
        if hit is not None:
            return df[hit]
    raise KeyError(f"行情表缺少列 {label}（实际列：{list(df.columns)}）")


def _extract_close_column(df: pd.DataFrame) -> str:
    for col in ("hfq_close", "qfq_close", "adj_close", "close"):
        if col in df.columns:
            return col
    raise KeyError(f"行情表缺少收盘价列（实际列：{list(df.columns)}）")


def fetch_a_share(
    symbol: str,
    start_date: str = "2020-01-01",
    end_date: Optional[str] = None,
    adjust: str = "hfq",
    period: str = "daily",
    provider: str = "auto",
) -> pd.DataFrame:
    """Fetch A-share OHLCV history via AKShare with single-vendor consistency."""
    if adjust not in ("hfq", "qfq", ""):
        raise ValueError(f"adjust 仅支持 'hfq'（后复权）、'qfq'（前复权）或 ''（不复权），收到：{adjust!r}")
    if period not in ("daily", "weekly", "monthly"):
        raise ValueError(f"period 仅支持 'daily'、'weekly' 或 'monthly'，收到：{period!r}")
    if provider not in ("auto", "tx", "sina", "em"):
        raise ValueError(f"provider 仅支持 'auto'、'tx'、'sina' 或 'em'，收到：{provider!r}")
    if provider == "tx" and period != "daily":
        raise ValueError("腾讯证券接口 (provider='tx') 仅支持日频 (period='daily')，周频或月频请改用 'sina'、'em' 或 'auto'")

    code = normalize_a_share_symbol(symbol)
    start_dt, end_dt = _window(start_date, end_date, ZoneInfo('Asia/Shanghai'))
    start_str = start_dt.strftime("%Y%m%d")
    end_str = end_dt.strftime("%Y%m%d")

    basis_prefix = f"{adjust}_" if adjust else ""
    open_col = f"{basis_prefix}open"
    close_col = f"{basis_prefix}close"

    candidates = ([provider] if provider != "auto"
                  else (["tx", "sina", "em"] if period == "daily" else ["sina", "em"]))
    prefixed = format_a_share_prefixed_symbol(symbol)

    import akshare as ak  # lazy import for testability & fast startup

    errors: dict[str, str] = {}
    for cand in candidates:
        try:
            if cand == "tx":
                raw = ak.stock_zh_a_hist_tx(
                    symbol=prefixed,
                    start_date=start_str,
                    end_date=end_str,
                    adjust=adjust,
                )
            elif cand == "sina":
                raw = ak.stock_zh_a_hist_sina(
                    symbol=prefixed,
                    period=period,
                    start_date=start_str,
                    end_date=end_str,
                    adjust=adjust,
                )
            else:
                hist_fn = getattr(ak, "stock_zh_a_hist_em", None)
                if hist_fn is None or not callable(hist_fn):
                    hist_fn = ak.stock_zh_a_hist
                raw = hist_fn(
                    symbol=code,
                    period=period,
                    start_date=start_str,
                    end_date=end_str,
                    adjust=adjust,
                )
            out = _stock_bars(raw, code, start_dt, end_dt, open_col, close_col, period)
            out.attrs.update(provider=cand, adjust=adjust or 'raw', symbol=prefixed,
                             period=period, start=str(start_dt), end=str(end_dt))
            return out
        except Exception as exc:
            if provider != "auto":
                raise
            errors[cand] = f"{type(exc).__name__}: {exc}"
    else:
        summary = "; ".join(f"{name} -> {msg}" for name, msg in errors.items())
        raise RuntimeError(f"所有 A 股数据源均请求失败 ({code}): {summary}")


def fetch_us_stock(
    symbol: str,
    start_date: str = "2020-01-01",
    end_date: Optional[str] = None,
    interval: str = "1d",
    auto_adjust: bool = True,
) -> pd.DataFrame:
    """Fetch US / global equity or ETF OHLCV history via yfinance."""
    if not isinstance(symbol, str) or not symbol.strip():
        raise ValueError("美股/ETF 代码不能为空")
    ticker = symbol.strip().upper()
    if interval not in ('1d', '1wk', '1mo'):
        raise ValueError('量化研究仅支持 1d、1wk、1mo，不支持日内行情')
    start_dt = _parse_date(start_date)
    end_dt = _parse_date(end_date)
    if start_dt is None or (end_dt and end_dt < start_dt):
        raise ValueError('无效的起止日期')

    open_col = "adj_open" if auto_adjust else "open"
    close_col = "adj_close" if auto_adjust else "close"

    import yfinance as yf  # lazy import

    hist = yf.Ticker(ticker).history(
        start=start_dt.strftime("%Y-%m-%d"),
        end=(end_dt + _dt.timedelta(days=1)).isoformat() if end_dt else None,
        interval=interval,
        auto_adjust=auto_adjust,
    )
    if hist is None or hist.empty:
        raise ValueError(f'{ticker} 没有行情')
    tz = hist.index.tz or ZoneInfo('America/New_York')
    start_dt, end_dt = _window(start_dt, end_dt, tz)
    period = {'1d': 'daily', '1wk': 'weekly', '1mo': 'monthly'}[interval]
    out = _stock_bars(hist.assign(date=hist.index), ticker, start_dt, end_dt, open_col, close_col, period)
    out.attrs.update(provider='yfinance', symbol=ticker, adjust='adj' if auto_adjust else 'raw',
                     period=period, start=str(start_dt), end=str(end_dt), timezone=str(tz))
    return out


def fetch_crypto(
    symbol: str = "BTC/USDT",
    exchange: str = "okx",
    timeframe: str = "1d",
    limit: Optional[int] = None,
    since: Optional[object] = None,
    end_date: Optional[str] = None,
) -> pd.DataFrame:
    """Fetch contiguous closed UTC bars. Explicit date ranges default to the full range."""
    if not isinstance(symbol, str) or not symbol.strip():
        raise ValueError("交易对 symbol 不能为空")
    if not isinstance(exchange, str) or not exchange.strip():
        raise ValueError("交易所名称不能为空")

    exchange_id = exchange.strip().lower()
    ticker = symbol.strip()
    if timeframe not in ('1d', '1w', '1M'):
        raise ValueError('量化研究仅支持 1d、1w、1M，不支持日内行情')
    if limit is not None and (type(limit) is not int or not 1 <= limit <= 10000):
        raise ValueError('limit 必须为 1 至 10000 的整数')
    since_ms = _parse_since_ms(since)
    today = _dt.datetime.now(_dt.timezone.utc).date()
    end = min(_parse_date(end_date, default=today), today - _dt.timedelta(days=1))
    if limit is None and since_ms is None:
        limit = 365
    # Use one UTC calendar even when the exchange labels weekly/monthly candles differently.
    freq = {'1d': 'D', '1w': 'W-SUN', '1M': 'M'}[timeframe]
    last = pd.Period(end, freq=freq)
    if last.end_time.date() > end:
        last -= 1
    if since_ms is None:
        first = last - (limit - 1)
    else:
        start = pd.Timestamp(since_ms, unit='ms')
        first = start.to_period(freq)
        if first.start_time < start:
            first += 1
        if limit is not None:
            last = min(last, first + (limit - 1))
    cursor = _parse_since_ms(first.start_time.date())
    stop = _parse_since_ms(last.end_time.date()) + _DAY_MS
    if not 0 < stop - cursor <= 10000 * _DAY_MS:
        raise ValueError('没有完整已收盘周期或查询超过 10000 天，请调整区间')

    import ccxt  # lazy import

    exchange_cls = getattr(ccxt, exchange_id, None)
    if exchange_cls is None or not callable(exchange_cls):
        raise ValueError(f"CCXT 不支持交易所 '{exchange}'")

    client = exchange_cls({"enableRateLimit": True})
    rows = []
    while cursor < stop:
        page = client.fetch_ohlcv(ticker, timeframe='1d', since=cursor, limit=min(300, (stop - cursor) // _DAY_MS))
        start_cursor = cursor
        for row in sorted(page, key=lambda bar: bar[0]):
            if row[0] < start_cursor or row[0] >= stop:
                continue
            if row[0] != cursor:
                raise ValueError(f'{ticker} 日线缺失、重复或未按 UTC 零点对齐，期望 {pd.Timestamp(cursor, unit="ms")}')
            rows.append(row)
            cursor += _DAY_MS
        if cursor == start_cursor:
            raise ValueError(f'{ticker} 行情不完整，无法取得 {pd.Timestamp(cursor, unit="ms")} 的日线')

    raw = pd.DataFrame(rows, columns=["timestamp", "open", "high", "low", "close", "volume"])
    raw['date'] = pd.to_datetime(raw.timestamp, unit='ms', utc=True).dt.strftime('%Y-%m-%d')
    out = _finalize_ohlcv(raw, symbol_value=ticker, open_col='open', close_col='close')
    if timeframe != '1d':
        groups = pd.to_datetime(out.date).dt.to_period(freq)
        out = out.groupby(groups).agg({'date': 'last', 'symbol': 'first', 'open': 'first', 'high': 'max',
                                       'low': 'min', 'close': 'last', 'volume': 'sum'}).reset_index(drop=True)
    out.attrs.update(provider='ccxt', exchange=exchange_id, symbol=ticker, period=timeframe, timezone='UTC',
                     start=str(first.start_time.date()), end=str(last.end_time.date()), adjust='raw')
    return out


def fetch_multi_asset_prices(
    symbols: Iterable[str],
    source: str = "yfinance",
    start_date: str = "2020-01-01",
    end_date: Optional[str] = None,
    adjust: str = "hfq",
    auto_adjust: bool = True,
    exchange: str = "okx",
    timeframe: str = "1d",
    limit: Optional[int] = None,
    a_share_provider: str = "auto",
) -> pd.DataFrame:
    """Build a wide date-aligned close-price matrix for portfolio analysis."""
    if isinstance(symbols, (str, bytes)):
        raise ValueError("symbols 必须是包含至少 2 个标的代码的列表或元组")
    symbol_list = [str(item).strip() for item in symbols if str(item).strip()]
    if len(symbol_list) < 2:
        raise ValueError("多资产宽表至少需要 2 个标的")
    if source not in ("akshare", "yfinance", "ccxt"):
        raise ValueError(f"不支持的行情来源 '{source}'，可选：'akshare'、'yfinance'、'ccxt'")

    merged: Optional[pd.DataFrame] = None
    col_names: list[str] = []
    seen_cols: set[str] = set()
    sources = {}

    for sym in symbol_list:
        if source == "akshare":
            df = fetch_a_share(
                sym,
                start_date=start_date,
                end_date=end_date,
                adjust=adjust,
                provider=a_share_provider,
            )
            col_key = normalize_a_share_symbol(sym)
        elif source == "yfinance":
            df = fetch_us_stock(sym, start_date=start_date, end_date=end_date, auto_adjust=auto_adjust)
            col_key = sym.upper()
        else:
            df = fetch_crypto(sym, exchange=exchange, timeframe=timeframe, limit=limit, since=start_date, end_date=end_date)
            col_key = sym

        if col_key in seen_cols:
            raise ValueError(f"多资产列表中存在重复标的 '{col_key}'")
        seen_cols.add(col_key)
        col_names.append(col_key)
        sources[col_key] = dict(df.attrs)

        close_col = _extract_close_column(df)
        part = df[["date", close_col]].rename(columns={close_col: col_key})
        merged = part if merged is None else pd.merge(merged, part, on="date", how="outer")

    assert merged is not None
    merged = merged.sort_values("date", ascending=True).drop_duplicates(subset=["date"], keep="last").reset_index(drop=True)
    result = merged[["date", *col_names]]
    result.attrs = {'assets': sources, 'matrixValueKind': 'price'}
    return result


def _resolve_api_base(api_url: Optional[str]) -> str:
    raw = api_url if api_url is not None else os.environ.get("DATA_PLATFORM_API_URL", "")
    base = str(raw).strip().rstrip("/")
    if not base:
        raise RuntimeError("缺少 DATA_PLATFORM_API_URL，无法连接项目数据平台服务")
    return base


def list_project_workspaces(api_url: Optional[str] = None, timeout: float = 10) -> list[dict]:
    """List known workspaces from Data Platform API."""
    base = _resolve_api_base(api_url)
    req = urllib.request.Request(f"{base}/api/data/v1/workspaces", method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"查询项目工作区失败 (HTTP {exc.code}): {body}") from exc
    if not isinstance(payload, dict) or payload.get("ok") is not True or not isinstance(payload.get("value"), list):
        raise RuntimeError(f"数据平台返回了无效的工作区列表：{payload!r}")
    return payload["value"]


def _market_metadata(attrs):
    # Only serialize the fields produced by this module, not arbitrary notebook attributes.
    keys = ('provider', 'exchange', 'symbol', 'period', 'timezone', 'adjust', 'start', 'end', 'matrixValueKind')
    result = {key: attrs[key] for key in keys if key in attrs}
    if 'assets' in attrs and attrs.get('matrixValueKind') == 'price':
        result['assets'] = {name: _market_metadata(meta) for name, meta in attrs['assets'].items()}
    return result


def save_to_project(
    df: pd.DataFrame,
    filename: str,
    workspace_id: Optional[str] = None,
    api_url: Optional[str] = None,
    local_dir: str | Path = ".",
    upload: bool = True,
    timeout: float = 30,
) -> dict:
    """Save atomically; CSV upload requires the explicit project ID from the notebook link."""
    if not isinstance(df, pd.DataFrame):
        raise TypeError("df 必须是 pandas.DataFrame")
    if not isinstance(filename, str) or not filename.strip():
        raise ValueError("filename 不能为空")
    trimmed = filename.strip()
    safe_name = Path(trimmed).name
    if trimmed != safe_name or "/" in trimmed or "\\" in trimmed or ".." in trimmed:
        raise ValueError(f"filename 不能包含路径分隔符或相对路径：{filename!r}")
    if safe_name.startswith('dsh_project_'):
        raise ValueError('不能覆盖工作台的项目文件镜像')
    if len(safe_name) > 255:
        raise ValueError("filename 长度不能超过 255 个字符")

    ext = Path(safe_name).suffix.lower()
    if ext not in (".csv", ".parquet"):
        raise ValueError(f"仅支持保存 .csv 或 .parquet 文件，收到：{safe_name!r}")

    if not len(df):
        raise ValueError('不能保存空行情表')
    register = upload and ext == '.csv'
    if register:
        # Jupyter's cwd is shared. Neither stale mirrors nor the dataset catalog identifies this notebook.
        if not isinstance(workspace_id, str) or not _WORKSPACE_ID_RE.fullmatch(workspace_id.strip()):
            raise ValueError('上传需显式传入当前项目 workspace_id（p_ 加 24 位十六进制）；仅本地保存请用 upload=False')
        workspace_id = workspace_id.strip()
        base = _resolve_api_base(api_url)
    target_dir = Path(local_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    local_path = target_dir / safe_name

    meta = _market_metadata(getattr(df, 'attrs', {}))
    if ext == '.csv' and meta:
        if '__market_source' in df.columns:
            raise ValueError('行情来源列 __market_source 已存在，不能覆盖')
        df = df.copy()
        df['__market_source'] = ''
        df.iat[0, -1] = json.dumps(meta, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    receipt = {'localPath': str(local_path.absolute()), 'uploaded': False, 'rows': len(df),
               'columns': [str(c) for c in df.columns], 'source': meta}
    with tempfile.TemporaryDirectory(dir=target_dir) as staging:
        staged = Path(staging) / safe_name
        if ext == '.csv':
            df.to_csv(staged, index=False, encoding='utf-8')
        else:
            df.to_parquet(staged, index=False)
        if register:
            if not 0 < staged.stat().st_size <= _MAX_FILE_BYTES:
                raise ValueError('上传的 CSV 不能为空且不得超过 12 MB')
            receipt.update(_upload_csv(base, workspace_id, safe_name, staged.read_bytes(), timeout))
        os.replace(staged, local_path)
    return receipt


def _upload_csv(base, workspace_id, safe_name, raw_bytes, timeout):
    url = f"{base}/api/data/v1/workspaces/{workspace_id}/files"
    headers = {
        "Content-Type": "text/csv; charset=utf-8",
        "X-File-Name": urllib.parse.quote(safe_name, safe=""),
        "X-File-Name-Encoding": "uri",
    }
    req = urllib.request.Request(url, data=raw_bytes, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"上传项目文件失败 (HTTP {exc.code}): {body}") from exc

    if not isinstance(payload, dict) or payload.get("ok") is not True or not isinstance(payload.get("value"), dict):
        raise RuntimeError(f"上传项目文件返回异常：{payload!r}")

    val = payload["value"]
    file_id = val.get('fileId') or val.get('id')
    if (val.get('workspaceId') != workspace_id or val.get('sha256') != hashlib.sha256(raw_bytes).hexdigest()
            or val.get('filename') != safe_name or val.get('sizeBytes') != len(raw_bytes)
            or not isinstance(file_id, str) or not re.fullmatch('file_[a-f0-9]{32}', file_id)
            or not isinstance(val.get('version'), int) or val['version'] < 1):
        raise RuntimeError('上传回执与项目、文件或内容指纹不匹配，请核对项目文件')
    return {
        "uploaded": True,
        "workspaceId": workspace_id,
        "fileId": file_id,
        "filename": val.get("filename"),
        "version": val.get("version"),
        "sha256": val.get("sha256"),
        "sizeBytes": val.get("sizeBytes"),
        "idempotent": bool(val.get("idempotent", False)),
    }


__all__ = [
    "fetch_a_share",
    "fetch_crypto",
    "fetch_multi_asset_prices",
    "fetch_us_stock",
    "format_a_share_prefixed_symbol",
    "list_project_workspaces",
    "normalize_a_share_symbol",
    "save_to_project",
]
