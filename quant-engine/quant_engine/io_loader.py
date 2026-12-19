"""Unified Parquet / CSV / XLSX dataset loader with V1 anti-leakage, basis-match, intraday, and null-safety guards."""

from __future__ import annotations

import csv
import datetime as dt
import hashlib
import io
import math
import os
import re
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import openpyxl
import polars as pl

from .dsl.parser import is_lookahead_column
from .errors import (
    INSUFFICIENT_OBSERVATIONS,
    INVALID_QUANT_FILE,
    MISSING_REQUIRED_COLUMNS,
    PRICE_BASIS_MISMATCH,
    QUANT_INTRADAY_UNSUPPORTED,
    QUANT_LAKE_UNAVAILABLE,
    QUANT_MATRIX_VALUE_KIND_REQUIRED,
    QuantEngineError,
    require,
)
from .schemas import FileSource, ProfileRequest, QuantJobRequest, UniverseSource

NULL_TOKENS: frozenset[str] = frozenset({"", "-", "--", "n/a", "na", "null", "nan", "#n/a", "none"})
EXCEL_ERROR_TOKENS: frozenset[str] = frozenset({"#DIV/0!", "#N/A", "#VALUE!", "#REF!", "#NAME?", "#NUM!", "#NULL!"})

ALIASES: dict[str, tuple[str, ...]] = {
    "date": ("date", "datetime", "timestamp", "trade_date", "trading_date", "dt", "time", "日期", "交易日期", "时间"),
    "symbol": ("symbol", "ticker", "asset", "code", "ts_code", "instrument", "security", "标的", "代码", "资产", "证券代码"),
    "open": (
        "open",
        "open_price",
        "开盘价",
        "开盘",
        "adj_open",
        "adjusted_open",
        "adjopen",
        "open_adj",
        "复权开盘价",
        "前复权开盘价",
        "后复权开盘价",
        "qfq_open",
        "hfq_open",
    ),
    "high": ("high", "high_price", "adj_high", "最高价", "最高"),
    "low": ("low", "low_price", "adj_low", "最低价", "最低"),
    "adj_close": ("adj_close", "adjusted_close", "adjclose", "close_adj", "复权收盘价", "前复权收盘价", "后复权收盘价", "qfq_close", "hfq_close"),
    "close": ("close", "close_price", "price", "nav", "last", "收盘价", "收盘", "净值", "价格"),
    "volume": ("volume", "vol", "turnover_vol", "share_volume", "成交量"),
    "return": ("return", "ret", "daily_return", "pct_change", "pct_chg", "simple_return", "收益率", "涨跌幅"),
    "benchmark": (
        "benchmark",
        "benchmark_close",
        "benchmark_price",
        "benchmark_return",
        "benchmark_ret",
        "bench_close",
        "bench_ret",
        "基准",
        "基准收盘价",
        "基准收益率",
    ),
    "sector": ("sector", "industry", "industry_sw1", "group", "category", "bucket", "行业", "板块", "分类"),
}

OHLC_ALIASES: frozenset[str] = frozenset(
    ALIASES["open"] + ALIASES["high"] + ALIASES["low"] + ALIASES["close"] + ALIASES["adj_close"]
)

CURRENCY_RE = re.compile(r"\(([A-Z]{3})\)|(?:^|[_\s])(USD|EUR|GBP|CNY|HKD|JPY|CHF|AUD|CAD|USDT|USDC)(?:$|[_\s])", re.I)
ISO_WITH_TIME_RE = re.compile(r"^(\d{4}[-/]\d{1,2}[-/]\d{1,2})[T\s]+(.+)$", re.I)
MIDNIGHT_RE = re.compile(r"^00:00(?::00(?:\.0+)?)?(?:Z|[+-]\d\d:?\d\d)?$", re.I)
DATE_SEP_RE = re.compile(r"^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$")
DATE_COMPACT_RE = re.compile(r"^(\d{4})(\d{2})(\d{2})$")
SIGNAL_CANDIDATE_RE = re.compile(r"signal|pos|position|weight|alloc|stance", re.I)

_FRONT_ADJ_RE = re.compile(r"前复权|(?:^|_)qfq(?:_|$)")
_BACK_ADJ_RE = re.compile(r"后复权|(?:^|_)hfq(?:_|$)")
_RAW_BASIS_RE = re.compile(r"[不未]复权|(?:^|_)(?:raw|unadjusted)(?:_|$)")
_ADJ_BASIS_RE = re.compile(r"复权|(?:^|_)adj(?:usted)?(?:open|close)?(?:_|$)")


def normalize_header_key(raw: Any) -> str:
    text = unicodedata.normalize("NFKC", str(raw if raw is not None else "")).strip().lower()
    return re.sub(r"[\s\-]+", "_", text)


def price_basis(header: str) -> str:
    """Detect price adjustment basis for open/close basis-consistency guard."""
    key = normalize_header_key(header)
    if _FRONT_ADJ_RE.search(key):
        return "front_adjusted"
    if _BACK_ADJ_RE.search(key):
        return "back_adjusted"
    if _RAW_BASIS_RE.search(key):
        return "raw"
    return "adjusted" if _ADJ_BASIS_RE.search(key) else "raw"


def parse_nullable_number(raw: Any) -> tuple[float | None, bool]:
    """Parse numeric value without zero-filling missing values. Returns (value, is_invalid)."""
    if raw is None:
        return None, False
    if isinstance(raw, bool):
        return None, True
    if isinstance(raw, (int, float, np.number)):
        val = float(raw)
        return (val, False) if math.isfinite(val) else (None, True)

    s = unicodedata.normalize("NFKC", str(raw)).strip()
    if s.lower() in NULL_TOKENS:
        return None, False
    was_pct = s.endswith("%")
    cleaned = s[:-1] if was_pct else s
    cleaned = cleaned.replace(",", "").lstrip("$€£¥").strip()
    if not cleaned:
        return None, True
    try:
        num = float(cleaned)
    except ValueError:
        return None, True
    if not math.isfinite(num):
        return None, True
    return (num / 100.0 if was_pct else num), False


def _parse_iso_date_classified(raw: Any, *, row_number: int = 0) -> tuple[str | None, bool]:
    """
    Parse date strictly as daily YYYY-MM-DD, rejecting any non-midnight intraday timestamp.
    Returns (iso_date_or_none, is_invalid_calendar_date):
      - (iso, False): valid daily calendar date.
      - (None, False): genuinely empty / NULL_TOKENS or non-date text (dropped as missing/invalid).
      - (None, True): explicit date-like string that is NOT a valid calendar date (e.g. 2024-02-30).
    """
    if raw is None:
        return None, False
    if isinstance(raw, dt.datetime):
        if raw.hour != 0 or raw.minute != 0 or raw.second != 0 or raw.microsecond != 0:
            raise QuantEngineError(
                QUANT_INTRADAY_UNSUPPORTED,
                f"第 {row_number} 行含日内时间。请先按交易日聚合为已收盘日线。",
                {"row": row_number},
            )
        return raw.date().isoformat(), False
    if isinstance(raw, dt.date):
        return raw.isoformat(), False

    s = unicodedata.normalize("NFKC", str(raw)).strip()
    if not s or s.lower() in NULL_TOKENS:
        return None, False

    m_time = ISO_WITH_TIME_RE.match(s)
    if m_time:
        date_part, time_part = m_time.group(1), m_time.group(2).strip()
        if not MIDNIGHT_RE.match(time_part):
            raise QuantEngineError(
                QUANT_INTRADAY_UNSUPPORTED,
                f"第 {row_number} 行含日内时间。请先按交易日聚合为已收盘日线。",
                {"row": row_number},
            )
        s = date_part

    m_sep = DATE_SEP_RE.match(s)
    m_cmp = None if m_sep else DATE_COMPACT_RE.match(s)
    if m_sep:
        y, m, d = int(m_sep.group(1)), int(m_sep.group(2)), int(m_sep.group(3))
    elif m_cmp:
        y, m, d = int(m_cmp.group(1)), int(m_cmp.group(2)), int(m_cmp.group(3))
    else:
        return None, False

    if not (1900 <= y <= 2100 and 1 <= m <= 12 and 1 <= d <= 31):
        return None, True
    try:
        return dt.date(y, m, d).isoformat(), False
    except ValueError:
        return None, True


def parse_iso_date_strict(raw: Any, *, row_number: int = 0) -> str | None:
    """Parse date strictly as daily YYYY-MM-DD, rejecting any non-midnight intraday timestamp."""
    parsed, _ = _parse_iso_date_classified(raw, row_number=row_number)
    return parsed


def _raise_invalid_calendar_dates(date_col: str, invalid_count: int, invalid_samples: list[str]) -> None:
    samples_str = ", ".join(str(x) for x in invalid_samples)
    raise QuantEngineError(
        INVALID_QUANT_FILE,
        f'日期列 "{date_col}" 包含 {invalid_count} 个非法日历日期（如：{samples_str}），请修正源文件日期。',
        {
            "dateColumn": date_col,
            "invalidCount": int(invalid_count),
            "invalidSamples": list(invalid_samples),
        },
        status_code=400,
    )


@dataclass
class LoadedDataset:
    df: pl.DataFrame
    profile: dict[str, Any]
    mapped: dict[str, str]
    is_wide: bool
    wide_asset_names: list[str] | None
    wide_returns_df: pl.DataFrame | None
    annualization_factor: float
    sha256: str | None = None
    macro_df: pl.DataFrame | None = None


def _compute_file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _infer_frequency(sorted_unique_dates: list[str], req_freq: str = "auto", explicit_ann: float | None = None) -> dict[str, Any]:
    inferred = "daily"
    default_ann = 252.0
    weekend_share = 0.0
    median_gap: float | None = None

    if len(sorted_unique_dates) >= 2:
        try:
            parsed = [dt.date.fromisoformat(d) for d in sorted_unique_dates]
        except ValueError:
            bad_samples: list[str] = []
            for d in sorted_unique_dates:
                try:
                    dt.date.fromisoformat(d)
                except ValueError:
                    bad_samples.append(str(d))
                    if len(bad_samples) >= 10:
                        break
            raise QuantEngineError(
                INVALID_QUANT_FILE,
                f"日期序列包含非法日历日期（如：{', '.join(bad_samples)}），无法推断时间序列频率。",
                {"invalidCount": len(bad_samples), "invalidSamples": bad_samples},
                status_code=400,
            ) from None
        weekend_count = sum(1 for d in parsed if d.weekday() >= 5)
        gaps = [(parsed[i] - parsed[i - 1]).days for i in range(1, len(parsed))]
        weekend_share = weekend_count / len(parsed)
        median_gap = float(np.median(gaps))
        if median_gap <= 4:
            inferred = "daily"
            default_ann = 365.0 if weekend_share >= 0.10 else 252.0
        elif median_gap <= 10:
            inferred = "weekly"
            default_ann = 52.0
        elif median_gap <= 35:
            inferred = "monthly"
            default_ann = 12.0
        else:
            inferred = "irregular"
            default_ann = 252.0

    chosen_freq = req_freq if req_freq and req_freq != "auto" else None
    effective_freq = chosen_freq or inferred
    if effective_freq == "weekly":
        freq_ann = 52.0
    elif effective_freq == "monthly":
        freq_ann = 12.0
    elif chosen_freq == "daily":
        freq_ann = 365.0 if weekend_share >= 0.10 else 252.0
    else:
        freq_ann = default_ann

    ann_factor = float(explicit_ann) if explicit_ann is not None else freq_ann
    freq_source = (
        "explicit_annualization"
        if explicit_ann is not None
        else ("explicit_frequency" if chosen_freq else "inferred")
    )
    return {
        "inferredFrequency": inferred,
        "effectiveFrequency": effective_freq,
        "annualizationFactor": ann_factor,
        "frequencySource": freq_source,
        "medianCalendarDayGap": round(median_gap, 2) if median_gap is not None else None,
        "weekendShare": round(weekend_share, 4),
    }


def _detect_schema_from_df(
    df: pl.DataFrame,
    *,
    date_column: str | None = None,
    symbol_column: str | None = None,
    price_column: str | None = None,
    open_column: str | None = None,
    return_column: str | None = None,
    benchmark_column: str | None = None,
    sector_column: str | None = None,
    currency: str | None = None,
) -> dict[str, Any]:
    headers = list(df.columns)
    header_by_norm: dict[str, str] = {}
    duplicate_headers: list[str] = []
    for h in headers:
        norm = normalize_header_key(h)
        if norm in header_by_norm:
            duplicate_headers.append(h)
        else:
            header_by_norm[norm] = h

    def find_explicit(override: str | None, label: str) -> str | None:
        if not override:
            return None
        if override in headers:
            return override
        hit = header_by_norm.get(normalize_header_key(override))
        if hit is not None:
            return hit
        raise QuantEngineError(
            MISSING_REQUIRED_COLUMNS,
            f'指定的列 {label}="{override}" 在表头中不存在。',
            {"column": override, "headers": headers},
        )

    def find_by_alias(aliases: tuple[str, ...]) -> str | None:
        for alias in aliases:
            hit = header_by_norm.get(normalize_header_key(alias))
            if hit is not None:
                return hit
        return None

    mapped: dict[str, str] = {}
    date_col = find_explicit(date_column, "dateColumn") or find_by_alias(ALIASES["date"])
    if date_col:
        mapped["date"] = date_col
    sym_col = find_explicit(symbol_column, "symbolColumn") or find_by_alias(ALIASES["symbol"])
    if sym_col:
        mapped["symbol"] = sym_col
    close_col = find_explicit(price_column, "priceColumn") or find_by_alias(ALIASES["adj_close"]) or find_by_alias(ALIASES["close"])
    if close_col:
        mapped["close"] = close_col

    close_basis = price_basis(close_col) if close_col else None
    explicit_open = find_explicit(open_column, "openColumn")

    def matches_close(header: str) -> bool:
        return close_basis is None or price_basis(header) == close_basis

    if explicit_open is not None and not matches_close(explicit_open):
        raise QuantEngineError(
            PRICE_BASIS_MISMATCH,
            "开盘价和收盘价的复权口径不一致，请选择同口径列。",
            {"openColumn": explicit_open, "priceColumn": close_col},
        )
    open_col = explicit_open or find_by_alias(tuple(a for a in ALIASES["open"] if matches_close(a)))
    if open_col:
        mapped["open"] = open_col

    for field in ("high", "low", "volume"):
        col = find_by_alias(ALIASES[field])
        if col:
            mapped[field] = col

    ret_col = find_explicit(return_column, "returnColumn") or find_by_alias(ALIASES["return"])
    if ret_col:
        mapped["return"] = ret_col
    bench_col = find_explicit(benchmark_column, "benchmarkColumn") or find_by_alias(ALIASES["benchmark"])
    if bench_col:
        mapped["benchmark"] = bench_col
    sec_col = find_explicit(sector_column, "sectorColumn") or find_by_alias(ALIASES["sector"])
    if sec_col:
        mapped["sector"] = sec_col

    require(
        "date" in mapped,
        MISSING_REQUIRED_COLUMNS,
        "缺少日期列（如 date / trade_date / 日期），无法建立时间序列。",
        {"headers": headers},
    )

    mapped_cols = set(mapped.values())
    extra_cols = [h for h in headers if h not in mapped_cols]

    sample_df = df.head(50)
    numeric_extra: list[str] = []
    signal_candidates: list[str] = []
    suspected_lookahead: list[str] = []

    for col in extra_cols:
        if is_lookahead_column(col):
            suspected_lookahead.append(col)
        dtype = df.schema[col]
        is_num = False
        if dtype.is_numeric():
            is_num = True
        else:
            vals = sample_df[col].to_list()
            non_empty = 0
            num_hits = 0
            for v in vals:
                if v is None:
                    continue
                sv = str(v).strip()
                if not sv or sv.lower() in NULL_TOKENS:
                    continue
                non_empty += 1
                parsed_v, inv = parse_nullable_number(v)
                if not inv and parsed_v is not None:
                    num_hits += 1
            if non_empty > 0 and num_hits / non_empty >= 0.7:
                is_num = True
        if is_num:
            numeric_extra.append(col)
            if SIGNAL_CANDIDATE_RE.search(col) and not is_lookahead_column(col):
                signal_candidates.append(col)

    currency_hints: set[str] = set()
    for h in headers:
        m = CURRENCY_RE.search(h)
        if m:
            currency_hints.add((m.group(1) or m.group(2)).upper())
    detected_currency = currency.upper() if currency else (next(iter(currency_hints)) if len(currency_hints) == 1 else None)

    ohlc_norm = {normalize_header_key(x) for x in OHLC_ALIASES}
    candidate_factors = [
        c for c in numeric_extra if normalize_header_key(c) not in ohlc_norm and not is_lookahead_column(c)
    ]

    if "symbol" not in mapped and "close" not in mapped and "return" not in mapped and len(numeric_extra) >= 2:
        detected_kind = "returns_matrix"
    elif "symbol" in mapped and ("close" in mapped or "return" in mapped):
        detected_kind = "factor_panel" if candidate_factors else "multi_ohlcv_panel"
    elif "symbol" not in mapped and ("close" in mapped or "return" in mapped):
        detected_kind = "signal_table" if signal_candidates else "single_ohlcv"
    else:
        raise QuantEngineError(
            MISSING_REQUIRED_COLUMNS,
            "无法识别有效的价格/收益率列或宽表多资产数值列，请检查表头或显式指定 priceColumn/returnColumn。",
            {"headers": headers, "mappedColumns": mapped},
        )

    return {
        "detectedDatasetKind": detected_kind,
        "mapped": mapped,
        "priceIsAdjusted": close_basis is not None and close_basis != "raw",
        "numericExtra": numeric_extra,
        "candidateFactorColumns": candidate_factors,
        "signalCandidates": signal_candidates,
        "suspectedLookaheadColumns": suspected_lookahead,
        "detectedCurrency": detected_currency,
        "duplicateHeaders": duplicate_headers,
        "headers": headers,
    }


def _read_csv_to_polars(path: Path, sheet: str | None) -> tuple[pl.DataFrame, dict[str, Any]]:
    require(sheet is None, INVALID_QUANT_FILE, "CSV 文件不能指定工作表。")
    try:
        raw_bytes = path.read_bytes()
        text = raw_bytes.decode("utf-8-sig")
    except Exception as exc:
        raise QuantEngineError(INVALID_QUANT_FILE, "CSV 无法按 UTF-8 安全读取。", {"reason": str(exc)}) from None

    reader = csv.reader(io.StringIO(text))
    rows = list(reader)
    require(len(rows) >= 2, INVALID_QUANT_FILE, "文件至少需要包含表头和 1 行数据。")
    raw_headers = rows[0]
    headers: list[str] = []
    seen_h: dict[str, int] = {}
    for idx, h in enumerate(raw_headers):
        base = str(h or "").strip() or f"col_{idx + 1}"
        if base in seen_h:
            seen_h[base] += 1
            headers.append(f"{base}__dup_{seen_h[base]}")
        else:
            seen_h[base] = 0
            headers.append(base)

    n_cols = len(headers)
    data_cols: list[list[str | None]] = [[] for _ in range(n_cols)]
    dropped_empty = 0
    for row in rows[1:]:
        padded = list(row[:n_cols]) + [""] * max(0, n_cols - len(row))
        if all(str(c).strip() == "" for c in padded):
            dropped_empty += 1
            continue
        for j in range(n_cols):
            cell = padded[j]
            data_cols[j].append(cell if cell != "" else None)

    df = pl.DataFrame({headers[j]: pl.Series(headers[j], data_cols[j], dtype=pl.String) for j in range(n_cols)})
    return df, {
        "format": "csv",
        "sheets": None,
        "selectedSheet": None,
        "warnings": [],
        "totalRawRows": len(rows) - 1,
        "droppedEmptyRows": dropped_empty,
    }


def _read_xlsx_to_polars(path: Path, sheet: str | None) -> tuple[pl.DataFrame, dict[str, Any]]:
    try:
        wb_val = openpyxl.load_workbook(path, data_only=True, read_only=False)
        wb_frm = openpyxl.load_workbook(path, data_only=False, read_only=False)
    except Exception as exc:
        raise QuantEngineError(INVALID_QUANT_FILE, "Excel 工作簿无法安全解析。", {"reason": str(exc)}) from None

    try:
        sheets = list(wb_val.sheetnames)
        require(len(sheets) >= 1, INVALID_QUANT_FILE, "工作簿不含任何工作表。")
        if sheet is None:
            if len(sheets) > 1:
                raise QuantEngineError(
                    INVALID_QUANT_FILE,
                    f"多工作表 Excel 必须通过 sheet 参数显式指定目标工作表（可选：{', '.join(sheets)}）。",
                    {"sheets": sheets},
                )
            selected = sheets[0]
        else:
            require(sheet in sheets, INVALID_QUANT_FILE, f'指定的工作表 "{sheet}" 不存在。', {"sheets": sheets})
            selected = sheet

        ws_val = wb_val[selected]
        ws_frm = wb_frm[selected]
        has_merges = len(ws_val.merged_cells.ranges) > 0
        warnings = ["工作表包含合并单元格，仅读取左上角原始值，不自动向下填充。"] if has_merges else []

        max_row = ws_val.max_row
        max_col = ws_val.max_column
        require(max_row >= 2 and max_col >= 1, INVALID_QUANT_FILE, "工作表至少需要包含表头和 1 行数据。")

        raw_headers = [ws_val.cell(1, c).value for c in range(1, max_col + 1)]
        headers: list[str] = []
        seen_h: dict[str, int] = {}
        for idx, h in enumerate(raw_headers):
            base = str(h if h is not None else "").strip() or f"col_{idx + 1}"
            if base in seen_h:
                seen_h[base] += 1
                headers.append(f"{base}__dup_{seen_h[base]}")
            else:
                seen_h[base] = 0
                headers.append(base)

        data_cols: list[list[Any]] = [[] for _ in range(max_col)]
        dropped_empty = 0
        for r in range(2, max_row + 1):
            row_vals = []
            for c in range(1, max_col + 1):
                v = ws_val.cell(r, c).value
                f = ws_frm.cell(r, c).value
                if isinstance(f, str) and f.startswith("=") and v is None:
                    raise QuantEngineError(
                        INVALID_QUANT_FILE,
                        f"第 {r} 行包含无缓存值的公式单元格，请先在 Excel 中保存计算结果。",
                        {"row": r},
                    )
                if isinstance(v, str) and v.strip().upper() in EXCEL_ERROR_TOKENS:
                    raise QuantEngineError(
                        INVALID_QUANT_FILE,
                        f"第 {r} 行包含 Excel 错误单元格（{v}），请先修正原文件。",
                        {"row": r},
                    )
                row_vals.append(v)
            if all(v is None or str(v).strip() == "" for v in row_vals):
                dropped_empty += 1
                continue
            for j, v in enumerate(row_vals):
                if isinstance(v, dt.datetime):
                    # Preserve datetime string with time component so intraday check fires accurately.
                    data_cols[j].append(v.isoformat(sep=" "))
                elif isinstance(v, dt.date):
                    data_cols[j].append(v.isoformat())
                else:
                    data_cols[j].append(None if v is None else str(v))

        df = pl.DataFrame({headers[j]: pl.Series(headers[j], data_cols[j], dtype=pl.String) for j in range(max_col)})
        return df, {
            "format": "xlsx",
            "sheets": sheets,
            "selectedSheet": selected,
            "warnings": warnings,
            "totalRawRows": max_row - 1,
            "droppedEmptyRows": dropped_empty,
        }
    finally:
        wb_val.close()
        wb_frm.close()


def _read_parquet_to_polars(path: Path, sheet: str | None) -> tuple[pl.DataFrame, dict[str, Any]]:
    require(sheet is None, INVALID_QUANT_FILE, "Parquet 文件不能指定工作表。")
    try:
        df = pl.read_parquet(path)
    except Exception as exc:
        raise QuantEngineError(INVALID_QUANT_FILE, "Parquet 文件无法读取。", {"reason": str(exc)}) from None
    require(df.height >= 2 and df.width >= 2, INVALID_QUANT_FILE, "Parquet 面板至少需要包含 2 行和 2 列。")
    return df, {
        "format": "parquet",
        "sheets": None,
        "selectedSheet": None,
        "warnings": [],
        "totalRawRows": df.height,
        "droppedEmptyRows": 0,
    }


def _normalize_date_column_vectorized(df: pl.DataFrame, date_col: str) -> tuple[pl.DataFrame, int]:
    """Validate no intraday bars and normalize date column to ISO YYYY-MM-DD String."""
    dtype = df.schema[date_col]
    if dtype == pl.Date:
        valid_df = df.filter(pl.col(date_col).is_not_null())
        dropped = df.height - valid_df.height
        return valid_df.with_columns(pl.col(date_col).dt.strftime("%Y-%m-%d").alias(date_col)), dropped

    if isinstance(dtype, pl.Datetime):
        s = pl.col(date_col)
        has_intraday = (
            df.select(
                (
                    s.is_not_null()
                    & ((s.dt.hour() != 0) | (s.dt.minute() != 0) | (s.dt.second() != 0) | (s.dt.nanosecond() != 0))
                ).any()
            ).item()
        )
        if has_intraday:
            raise QuantEngineError(
                QUANT_INTRADAY_UNSUPPORTED,
                "检测到日内时间戳数据。请先按交易日聚合为已收盘日线。",
                {"dateColumn": date_col},
            )
        valid_df = df.filter(pl.col(date_col).is_not_null())
        dropped = df.height - valid_df.height
        return valid_df.with_columns(pl.col(date_col).dt.strftime("%Y-%m-%d").alias(date_col)), dropped

    # String or other type: vectorized RE2-safe intraday check + date normalization
    str_col = pl.col(date_col).cast(pl.String).str.strip_chars()
    # Fast path for standard ISO YYYY-MM-DD strings (zero Python loop even on 1M rows)
    fast_check = df.select(
        [
            str_col.str.contains(r"^\d{4}[-/]\d{1,2}[-/]\d{1,2}[T\s]+.+").any().alias("has_time"),
            (
                str_col.str.contains(r"^\d{4}[-/]\d{1,2}[-/]\d{1,2}[T\s]+.+")
                & ~str_col.str.contains(
                    r"^\d{4}[-/]\d{1,2}[-/]\d{1,2}[T\s]+00:00(?::00(?:\.0+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?$"
                )
            )
            .any()
            .alias("has_non_midnight"),
            str_col.str.contains(r"^\d{4}-\d{2}-\d{2}$").all().alias("all_iso"),
        ]
    )
    if bool(fast_check["has_non_midnight"].item()):
        raise QuantEngineError(
            QUANT_INTRADAY_UNSUPPORTED,
            "检测到日内时间数据。请先按交易日聚合为已收盘日线。",
            {"dateColumn": date_col},
        )
    if df.height > 0 and bool(fast_check["all_iso"].item()) and df[date_col].null_count() == 0:
        # Vectorized real calendar date validation via Polars (zero Python loop on 1M-row Parquet).
        parsed_col = str_col.str.to_date("%Y-%m-%d", strict=False)
        invalid_mask_expr = (
            parsed_col.is_null() | (parsed_col.dt.year() < 1900) | (parsed_col.dt.year() > 2100)
        )
        invalid_count = int(df.select(invalid_mask_expr.sum()).item() or 0)
        if invalid_count > 0:
            invalid_samples = (
                df.select(str_col.alias("_raw"), invalid_mask_expr.alias("_inv"))
                .filter(pl.col("_inv"))
                ["_raw"]
                .unique(maintain_order=True)
                .head(10)
                .to_list()
            )
            _raise_invalid_calendar_dates(date_col, invalid_count, [str(x) for x in invalid_samples])
        return df.with_columns(str_col.alias(date_col)), 0

    # Fallback row-level strict date parse (handles slashes, compact YYYYMMDD, midnight timestamps, invalid dates)
    raw_vals = df[date_col].to_list()
    parsed_dates: list[str | None] = []
    invalid_calendar_count = 0
    invalid_calendar_samples: list[str] = []
    seen_invalid: set[str] = set()
    for idx, v in enumerate(raw_vals):
        iso_val, is_invalid_cal = _parse_iso_date_classified(v, row_number=idx + 2)
        if is_invalid_cal:
            invalid_calendar_count += 1
            sample_text = unicodedata.normalize("NFKC", str(v)).strip()
            if sample_text not in seen_invalid and len(invalid_calendar_samples) < 10:
                seen_invalid.add(sample_text)
                invalid_calendar_samples.append(sample_text)
        parsed_dates.append(iso_val)

    if invalid_calendar_count > 0:
        _raise_invalid_calendar_dates(date_col, invalid_calendar_count, invalid_calendar_samples)

    with_dates = df.with_columns(pl.Series(date_col, parsed_dates, dtype=pl.String))
    valid_df = with_dates.filter(pl.col(date_col).is_not_null())
    return valid_df, with_dates.height - valid_df.height


def _coerce_numeric_column(df: pl.DataFrame, col: str) -> tuple[pl.Expr, int]:
    """Coerce a column to Float64 without zero-filling nulls; return (expr, invalid_count)."""
    dtype = df.schema[col]
    if dtype.is_numeric():
        c = pl.col(col).cast(pl.Float64)
        clean = pl.when(c.is_nan() | c.is_infinite()).then(pl.lit(None, dtype=pl.Float64)).otherwise(c)
        return clean.alias(col), 0

    # String column (e.g. from CSV/XLSX): parse currency, commas, percents, null tokens safely
    vals = df[col].to_list()
    out: list[float | None] = []
    invalid_count = 0
    for v in vals:
        num, inv = parse_nullable_number(v)
        if inv:
            invalid_count += 1
        out.append(num)
    return pl.Series(col, out, dtype=pl.Float64), invalid_count


def _validate_file_id(file_id: str | None) -> None:
    if file_id is not None and ("/" in file_id or "\\" in file_id or ".." in file_id):
        raise QuantEngineError(
            INVALID_QUANT_FILE,
            "fileId 不得包含路径分隔符或 '..'。",
            {"field": "fileId"},
        )


def resolve_confined_file_path(
    file_path: str | Path | None = None,
    *,
    file_id: str | None = None,
) -> Path:
    """Resolve an API supplied local path or file id under QUANT_FILES_ROOT."""
    if file_path is None and file_id is None:
        raise QuantEngineError(INVALID_QUANT_FILE, "缺少有效的文件路径或 fileId。")

    root_value = os.environ.get("QUANT_FILES_ROOT", "").strip()
    if not root_value:
        raise QuantEngineError(
            INVALID_QUANT_FILE,
            "未授权访问本地路径：未配置 QUANT_FILES_ROOT。",
            {"reason": "QUANT_FILES_ROOT_UNSET"},
            status_code=403,
        )
    _validate_file_id(file_id)
    try:
        root = Path(os.path.realpath(str(Path(root_value).expanduser()))).resolve(strict=True)
    except (OSError, RuntimeError):
        raise QuantEngineError(
            INVALID_QUANT_FILE,
            "QUANT_FILES_ROOT 不存在或不可解析。",
            {"reason": "INVALID_QUANT_FILES_ROOT"},
        ) from None
    if not root.is_dir():
        raise QuantEngineError(
            INVALID_QUANT_FILE,
            "QUANT_FILES_ROOT 必须指向现存目录。",
            {"reason": "INVALID_QUANT_FILES_ROOT"},
        )

    def _resolve_target(candidate: str | Path, *, missing_ok: bool = False) -> Path | None:
        try:
            resolved = Path(os.path.realpath(str(Path(candidate).expanduser()))).resolve(strict=True)
        except FileNotFoundError:
            if missing_ok:
                return None
            raise QuantEngineError(INVALID_QUANT_FILE, "指定的数据文件不存在或不可读。") from None
        except (OSError, RuntimeError):
            raise QuantEngineError(INVALID_QUANT_FILE, "指定的数据文件路径不可解析。") from None
        if not resolved.is_relative_to(root):
            raise QuantEngineError(
                INVALID_QUANT_FILE,
                "未授权访问本地路径：目标文件位于 QUANT_FILES_ROOT 之外。",
                {"reason": "PATH_OUTSIDE_QUANT_FILES_ROOT"},
                status_code=403,
            )
        if not resolved.is_file():
            if missing_ok:
                return None
            raise QuantEngineError(INVALID_QUANT_FILE, "指定的数据文件不存在或不可读。")
        return resolved

    if file_path is not None:
        return _resolve_target(file_path)  # type: ignore[return-value]

    assert file_id is not None
    for ext in ("", ".parquet", ".csv", ".xlsx"):
        resolved = _resolve_target(root / f"{file_id}{ext}", missing_ok=True)
        if resolved is not None:
            return resolved
    raise QuantEngineError(
        INVALID_QUANT_FILE,
        f'未能解析 fileId="{file_id}" 对应的本地数据文件。',
        {"fileId": file_id},
    )


def _resolve_file_path(source: FileSource) -> Path:
    if source.filePath:
        return resolve_confined_file_path(source.filePath, file_id=source.fileId)
    if source.fileId:
        return resolve_confined_file_path(file_id=source.fileId)
    raise QuantEngineError(INVALID_QUANT_FILE, "缺少有效的文件路径或 fileId。")


def load_file_dataset(
    file_path: str | Path,
    *,
    file_id: str | None = None,
    sheet: str | None = None,
    matrix_value_kind: str | None = None,
    require_matrix_kind: bool = False,
    frequency: str = "auto",
    annualization_factor: float | None = None,
    currency: str | None = None,
    date_column: str | None = None,
    symbol_column: str | None = None,
    price_column: str | None = None,
    open_column: str | None = None,
    return_column: str | None = None,
    benchmark_column: str | None = None,
    sector_column: str | None = None,
) -> LoadedDataset:
    """Load and normalize a Parquet / CSV / XLSX dataset with full V1/V2 data integrity guards."""
    path = Path(file_path).expanduser()
    require(path.exists() and path.is_file(), INVALID_QUANT_FILE, "数据文件不存在或不可读。")

    ext = path.suffix.lower()
    if ext in {".parquet", ".pq"}:
        raw_df, file_meta = _read_parquet_to_polars(path, sheet)
    elif ext == ".csv":
        raw_df, file_meta = _read_csv_to_polars(path, sheet)
    elif ext == ".xlsx":
        raw_df, file_meta = _read_xlsx_to_polars(path, sheet)
    else:
        raise QuantEngineError(INVALID_QUANT_FILE, "量化分析仅支持 Parquet、CSV 或 XLSX 文件。")

    sha256 = _compute_file_sha256(path)
    schema = _detect_schema_from_df(
        raw_df,
        date_column=date_column,
        symbol_column=symbol_column,
        price_column=price_column,
        open_column=open_column,
        return_column=return_column,
        benchmark_column=benchmark_column,
        sector_column=sector_column,
        currency=currency,
    )
    mapped: dict[str, str] = schema["mapped"]
    detected_kind: str = schema["detectedDatasetKind"]
    is_wide = detected_kind == "returns_matrix"
    numeric_extra: list[str] = schema["numericExtra"]
    warnings: list[str] = list(file_meta["warnings"])

    if schema["duplicateHeaders"]:
        warnings.append(f"表头存在重复列名（已按首次出现绑定）：{'、'.join(schema['duplicateHeaders'])}")
    if schema["suspectedLookaheadColumns"]:
        warnings.append(f"检测到疑似未来函数列名（默认禁止作为信号或因子使用）：{'、'.join(schema['suspectedLookaheadColumns'])}")
    if "close" in mapped and "open" not in mapped:
        warnings.append(
            f"未找到与 {mapped['close']} 同复权口径的开盘价；回测使用收盘收益近似，因子前向收益使用期间收益复合，不混用开收盘价。"
        )

    if is_wide and require_matrix_kind and matrix_value_kind is None:
        raise QuantEngineError(
            QUANT_MATRIX_VALUE_KIND_REQUIRED,
            "宽表分析必须通过 matrixValueKind 显式确认单位为 price（价格/净值）或 return（收益率），禁止自动猜测。",
            {"assetColumns": numeric_extra},
        )
    if matrix_value_kind is not None:
        require(matrix_value_kind in {"price", "return"}, INVALID_QUANT_FILE, "matrixValueKind 只接受 price 或 return。")

    drop_reasons: dict[str, int] = {}
    if file_meta["droppedEmptyRows"] > 0:
        drop_reasons["empty_row"] = file_meta["droppedEmptyRows"]

    # Step 1: Date validation (intraday rejection) & normalization
    date_col = mapped["date"]
    df, dropped_dates = _normalize_date_column_vectorized(raw_df, date_col)
    if dropped_dates > 0:
        drop_reasons["invalid_or_missing_date"] = dropped_dates

    # Step 2: Coerce numeric columns (never zero-fill nulls)
    invalid_cells: dict[str, int] = {}
    numeric_cols_to_coerce: list[str] = []
    if is_wide:
        numeric_cols_to_coerce = list(numeric_extra)
    else:
        for field in ("open", "high", "low", "close", "volume", "return", "benchmark"):
            if field in mapped:
                numeric_cols_to_coerce.append(mapped[field])
        numeric_cols_to_coerce.extend(numeric_extra)

    # Deduplicate while preserving order
    seen_num: set[str] = set()
    ordered_num_cols: list[str] = []
    for c in numeric_cols_to_coerce:
        if c not in seen_num:
            seen_num.add(c)
            ordered_num_cols.append(c)

    exprs_to_apply: list[pl.Expr] = []
    series_to_replace: list[pl.Series] = []
    for col in ordered_num_cols:
        item, inv_cnt = _coerce_numeric_column(df, col)
        if inv_cnt > 0:
            invalid_cells[col] = inv_cnt
        if isinstance(item, pl.Expr):
            exprs_to_apply.append(item)
        else:
            series_to_replace.append(item)

    if exprs_to_apply:
        df = df.with_columns(exprs_to_apply)
    if series_to_replace:
        df = df.with_columns(series_to_replace)

    # Step 3: Filter invalid rows, validate non-positive prices, deduplicate & sort deterministically
    duplicate_rows = 0
    zero_volume_rows = 0
    wide_returns_df: pl.DataFrame | None = None
    wide_asset_names: list[str] | None = None
    symbols: list[str] = []

    if is_wide:
        wide_asset_names = list(numeric_extra)
        # Drop rows where all asset values are missing
        any_valid = pl.any_horizontal([pl.col(c).is_not_null() for c in wide_asset_names])
        before = df.height
        df = df.filter(any_valid)
        if df.height < before:
            drop_reasons["all_asset_values_missing"] = before - df.height

        if matrix_value_kind == "price":
            for c in wide_asset_names:
                has_non_pos = df.select((pl.col(c).is_not_null() & (pl.col(c) <= 0.0)).any()).item()
                if has_non_pos:
                    raise QuantEngineError(
                        INVALID_QUANT_FILE,
                        f"宽表的价格/净值必须大于 0（列 {c} 存在非正值）。",
                        {"column": c},
                    )

        before_dedup = df.height
        df = df.unique(subset=[date_col], keep="first", maintain_order=True)
        duplicate_rows = before_dedup - df.height
        df = df.sort(date_col)
        require(df.height >= 2, INSUFFICIENT_OBSERVATIONS, "有效观测行不足（至少需要 2 条有效日期记录）。")

        symbols = list(wide_asset_names)
        if matrix_value_kind == "price":
            ret_exprs = [
                pl.when(pl.col(c).is_not_null() & pl.col(c).shift(1).is_not_null() & (pl.col(c).shift(1) > 0.0))
                .then(pl.col(c) / pl.col(c).shift(1) - 1.0)
                .otherwise(pl.lit(None, dtype=pl.Float64))
                .alias(c)
                for c in wide_asset_names
            ]
            wide_returns_df = df.select([pl.col(date_col), *ret_exprs]).slice(1)
        elif matrix_value_kind == "return":
            wide_returns_df = df.select([pl.col(date_col), *[pl.col(c) for c in wide_asset_names]])
        else:
            warnings.append("宽表单位未确认；请先核对数据来源，再用 matrixValueKind 明确指定 price（价格/净值）或 return（收益率）。")
    else:
        if "symbol" in mapped:
            sym_col = mapped["symbol"]
            df = df.with_columns(pl.col(sym_col).cast(pl.String).str.strip_chars().alias(sym_col))
            before = df.height
            df = df.filter(pl.col(sym_col).is_not_null() & (pl.col(sym_col) != ""))
            if df.height < before:
                drop_reasons["missing_symbol"] = before - df.height

        close_col = mapped.get("close")
        ret_col = mapped.get("return")
        if close_col and ret_col:
            before = df.height
            df = df.filter(pl.col(close_col).is_not_null() | pl.col(ret_col).is_not_null())
            if df.height < before:
                drop_reasons["missing_price_and_return"] = before - df.height
        elif close_col:
            before = df.height
            df = df.filter(pl.col(close_col).is_not_null())
            if df.height < before:
                drop_reasons["missing_price_and_return"] = before - df.height
        elif ret_col:
            before = df.height
            df = df.filter(pl.col(ret_col).is_not_null())
            if df.height < before:
                drop_reasons["missing_price_and_return"] = before - df.height

        if close_col:
            before = df.height
            df = df.filter(pl.col(close_col).is_null() | (pl.col(close_col) > 0.0))
            if df.height < before:
                drop_reasons["non_positive_price"] = before - df.height

        if "symbol" in mapped:
            sym_col = mapped["symbol"]
            before_dedup = df.height
            df = df.unique(subset=[sym_col, date_col], keep="first", maintain_order=True)
            duplicate_rows = before_dedup - df.height
            df = df.sort([sym_col, date_col])
            symbols = df.select(pl.col(sym_col).unique().sort()).to_series().to_list()
        else:
            before_dedup = df.height
            df = df.unique(subset=[date_col], keep="first", maintain_order=True)
            duplicate_rows = before_dedup - df.height
            df = df.sort(date_col)
            symbols = ["ASSET"]

        require(df.height >= 2, INSUFFICIENT_OBSERVATIONS, "有效观测行不足（至少需要 2 条有效日期记录）。")

        if "volume" in mapped:
            vol_col = mapped["volume"]
            zero_volume_rows = int(df.select((pl.col(vol_col) == 0.0).sum()).item() or 0)
            if zero_volume_rows > 0:
                warnings.append(f"检测到 {zero_volume_rows} 行零成交量记录（可能停牌或无流动性），回测/因子评估需关注流动性风险。")

    if duplicate_rows > 0:
        warnings.append(f"原表存在 {duplicate_rows} 行重复 (日期/标的) 键，已保留首次有效记录并计入对账。")

    unique_dates = df.select(pl.col(date_col).unique().sort()).to_series().to_list()
    freq = _infer_frequency(unique_dates, req_freq=frequency, explicit_ann=annualization_factor)
    if freq["inferredFrequency"] == "irregular":
        warnings.append(
            f"日期间隔不规则（中位间隔 {freq['medianCalendarDayGap']} 天），当前按 annualizationFactor={freq['annualizationFactor']} 计算。"
        )

    # Vectorized missing rates over valid rows (single pass)
    missing_cols = wide_asset_names if is_wide and wide_asset_names else [
        c for c in ordered_num_cols if c in df.columns
    ]
    missing_rates: dict[str, float] = {}
    if missing_cols and df.height > 0:
        null_counts = df.select([pl.col(c).null_count().alias(c) for c in missing_cols])
        for c in missing_cols:
            missing_rates[c] = round(float(null_counts[c].item()) / df.height, 4)

    dropped_total = sum(drop_reasons.values())
    row_audit = {
        "totalRows": int(file_meta["totalRawRows"]),
        "validRows": int(df.height),
        "duplicateRows": int(duplicate_rows),
        "droppedRows": int(dropped_total),
        "dropReasons": drop_reasons,
    }

    resolved_matrix_kind = (
        "price_converted_to_return"
        if (is_wide and matrix_value_kind == "price")
        else (matrix_value_kind if is_wide else None)
    )

    samples = df.head(10).to_dicts()
    profile: dict[str, Any] = {
        "source": {
            "kind": "file",
            "fileId": file_id,
            "filename": path.name,
            "sha256": sha256,
        },
        "format": file_meta["format"],
        "sheets": file_meta["sheets"],
        "selectedSheet": file_meta["selectedSheet"],
        "detectedDatasetKind": detected_kind,
        "matrixValueKind": resolved_matrix_kind,
        "mappedColumns": mapped,
        "headers": schema["headers"],
        "priceIsAdjusted": schema["priceIsAdjusted"],
        "detectedCurrency": schema["detectedCurrency"],
        "symbolCount": len(symbols),
        "symbols": symbols[:30],
        "candidateFactorColumns": schema["candidateFactorColumns"],
        "signalCandidates": schema["signalCandidates"],
        "suspectedLookaheadColumns": schema["suspectedLookaheadColumns"],
        "dateRange": {
            "start": unique_dates[0],
            "end": unique_dates[-1],
            "uniqueDates": len(unique_dates),
        },
        "frequency": freq,
        "rowAudit": row_audit,
        "dataAudit": {
            "duplicateKeys": int(duplicate_rows),
            "zeroVolumeRows": int(zero_volume_rows),
            "invalidCells": invalid_cells,
            "missingRates": missing_rates,
        },
        "warnings": warnings,
        "samples": samples,
    }

    return LoadedDataset(
        df=df,
        profile=profile,
        mapped=mapped,
        is_wide=is_wide,
        wide_asset_names=wide_asset_names,
        wide_returns_df=wide_returns_df,
        annualization_factor=float(freq["annualizationFactor"]),
        sha256=sha256,
    )


def _load_universe_dataset(source: UniverseSource, req: ProfileRequest | QuantJobRequest) -> LoadedDataset:
    """Delegate universe loading to quant_engine.lake.store when available."""
    try:
        from .lake import store as lake_store
    except ImportError:
        raise QuantEngineError(
            QUANT_LAKE_UNAVAILABLE,
            "PIT 数据湖模块不可用；请先完成数据湖同步或使用 file 数据源。",
            {"market": source.to_universe_config().market},
            status_code=503,
        ) from None

    return lake_store.load_universe_dataset(source.to_universe_config(), req)


def load_dataset(
    request: ProfileRequest | QuantJobRequest,
    *,
    require_matrix_kind: bool = False,
) -> LoadedDataset:
    """Load dataset from unified FileSource or UniverseSource request."""
    source = request.resolve_source()
    if isinstance(source, UniverseSource):
        return _load_universe_dataset(source, request)

    return load_source_dataset(source, request, require_matrix_kind=require_matrix_kind)


def validate_request_local_paths(request: ProfileRequest | QuantJobRequest) -> None:
    """Preflight every API supplied local path before profile responses or async job acceptance."""
    source = request.resolve_source()
    if isinstance(source, FileSource):
        if source.contentBase64 is None:
            _resolve_file_path(source)
        else:
            _validate_file_id(source.fileId)

    if request.benchmarkSource is not None:
        if request.benchmarkSource.contentBase64 is None:
            _resolve_file_path(request.benchmarkSource)
        else:
            _validate_file_id(request.benchmarkSource.fileId)
    elif request.benchmarkFilePath is not None or request.benchmarkFileId is not None:
        resolve_confined_file_path(request.benchmarkFilePath, file_id=request.benchmarkFileId)

    if request.macroFilePath is not None:
        resolve_confined_file_path(request.macroFilePath)


def load_source_dataset(source: FileSource, request: ProfileRequest | QuantJobRequest, *, require_matrix_kind: bool = False) -> LoadedDataset:
    if source.contentBase64 is not None:
        import base64
        import binascii
        import hashlib
        import tempfile
        try:
            content = base64.b64decode(source.contentBase64, validate=True)
        except (ValueError, binascii.Error):
            raise QuantEngineError(INVALID_QUANT_FILE, "项目文件编码无效。") from None
        require(0 < len(content) <= 12 * 1024 * 1024, INVALID_QUANT_FILE, "项目文件为空或超过 12 MB。")
        require(hashlib.sha256(content).hexdigest() == source.sha256, INVALID_QUANT_FILE, "项目文件 SHA-256 不匹配。")
        _validate_file_id(source.fileId)
        filename = source.filename or ""
        safe_filename = Path(filename).name
        require(
            filename == safe_filename and "/" not in filename and "\\" not in filename and filename not in {".", ".."},
            INVALID_QUANT_FILE,
            "项目文件名不得包含路径分隔符。",
        )
        with tempfile.TemporaryDirectory(prefix="quant-project-file-") as directory:
            path = Path(directory) / safe_filename
            path.write_bytes(content)
            return load_file_dataset(
                path,
                file_id=source.fileId,
                sheet=source.sheet,
                matrix_value_kind=source.matrixValueKind,
                require_matrix_kind=require_matrix_kind,
                frequency=request.frequency,
                annualization_factor=request.annualizationFactor,
                currency=request.currency,
                date_column=request.dateColumn,
                symbol_column=request.symbolColumn,
                price_column=request.priceColumn,
                open_column=request.openColumn,
                return_column=request.returnColumn,
                benchmark_column=request.benchmarkColumn,
                sector_column=request.sectorColumn,
            )

    file_path = _resolve_file_path(source)
    return load_file_dataset(
        file_path,
        file_id=source.fileId,
        sheet=source.sheet,
        matrix_value_kind=source.matrixValueKind,
        require_matrix_kind=require_matrix_kind,
        frequency=request.frequency,
        annualization_factor=request.annualizationFactor,
        currency=request.currency,
        date_column=request.dateColumn,
        symbol_column=request.symbolColumn,
        price_column=request.priceColumn,
        open_column=request.openColumn,
        return_column=request.returnColumn,
        benchmark_column=request.benchmarkColumn,
        sector_column=request.sectorColumn,
    )
