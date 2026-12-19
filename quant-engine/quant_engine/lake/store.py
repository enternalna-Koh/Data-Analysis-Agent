"""DuckDB queries over atomic, normalized Parquet snapshots.

QUANT_LAKE_DIR is an independent research volume (default /var/lib/quant-lake).
Financial availability is ann_date, never report_period. Membership intervals are
half open. Raw prices remain untouched; adjusted prices are separate columns.
"""

from __future__ import annotations

import contextlib
import datetime as dt
import hashlib
import io
import json
import os
import re
import threading
import uuid
from pathlib import Path
from typing import Any, Iterator, Mapping

import duckdb
import polars as pl

from ..errors import (
    INVALID_QUANT_PARAMS, QUANT_LAKE_UNAVAILABLE, QUANT_PIT_VIOLATION,
    QUANT_UNIVERSE_EMPTY, QuantEngineError, require,
)

DEFAULT_LAKE_DIR = "/var/lib/quant-lake"
RATE_UNITS = {"us_rf_3m": "decimal", "dgs3mo": "percent", "dgs10": "percent", "t10y2y": "percent"}
INDEX_CODES = {"000300.SH": "csi300", "000905.SH": "csi500", "000852.SH": "csi1000"}
US_CORE_ETFS = ("SPY", "QQQ", "IWM", "VEA", "VWO", "TLT", "IEF", "SHY", "AGG", "LQD", "HYG", "TIP", "GLD", "DBC", "VNQ", "BIL")
TABLE_SCHEMAS: dict[str, dict[str, pl.DataType]] = {
    "cn_equity_daily": {
        "trade_date": pl.Date, "symbol": pl.String,
        "open": pl.Float64, "high": pl.Float64, "low": pl.Float64, "close": pl.Float64,
        "adj_factor": pl.Float64, "pre_close": pl.Float64, "limit_up": pl.Float64, "limit_down": pl.Float64,
        "is_suspended": pl.Boolean, "is_st": pl.Boolean, "list_days": pl.Int64,
        "float_mv": pl.Float64, "industry_sw1": pl.String, "adv_20": pl.Float64,
    },
    "cn_index_members": {"index_code": pl.String, "symbol": pl.String, "in_date": pl.Date, "out_date": pl.Date},
    "cn_financial_pit": {"symbol": pl.String, "report_period": pl.Date, "ann_date": pl.Date, "roe_ttm": pl.Float64, "ep_ttm": pl.Float64, "bp": pl.Float64},
    "us_etf_daily": {"date": pl.Date, "symbol": pl.String, "adj_open": pl.Float64, "adj_close": pl.Float64, "asset_class": pl.String},
    "macro_daily_pit": {"date": pl.Date, "us_rf_3m": pl.Float64, "dgs3mo": pl.Float64, "dgs10": pl.Float64, "t10y2y": pl.Float64, "vix": pl.Float64},
}
TABLE_KEYS = {
    "cn_equity_daily": ["symbol", "trade_date"],
    "cn_index_members": ["index_code", "symbol", "in_date"],
    "cn_financial_pit": ["symbol", "ann_date", "report_period"],
    "us_etf_daily": ["symbol", "date"], "macro_daily_pit": ["date"],
}
_LOCKS: dict[str, threading.RLock] = {}
_LOCKS_GUARD = threading.Lock()
_IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def _quote(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def _empty(table: str) -> pl.DataFrame:
    return pl.DataFrame(schema=TABLE_SCHEMAS[table])


def _as_frame(data: Any) -> pl.DataFrame:
    if isinstance(data, pl.DataFrame):
        return data.clone()
    if data is None:
        return pl.DataFrame()
    try:
        return pl.DataFrame(data)
    except Exception:
        raise QuantEngineError(INVALID_QUANT_PARAMS, "同步数据必须为表格或记录数组。") from None


def _date_expr(column: str) -> pl.Expr:
    return pl.col(column).cast(pl.String).str.to_date("%Y-%m-%d", strict=False).alias(column)


def normalize_table(table: str, data: Any) -> pl.DataFrame:
    """Validate before any write; absent/invalid financial ann_date is a PIT error."""
    require(table in TABLE_SCHEMAS, INVALID_QUANT_PARAMS, "未知的数据湖表。", {"table": table})
    df = _as_frame(data)
    if df.is_empty() and not df.columns:
        return _empty(table)
    if table == "cn_equity_daily" and "date" in df.columns and "trade_date" not in df.columns:
        df = df.rename({"date": "trade_date"})
    schema = TABLE_SCHEMAS[table]
    missing = [c for c in schema if c not in df.columns]
    if table == "cn_financial_pit" and "ann_date" in missing:
        raise QuantEngineError(QUANT_PIT_VIOLATION, "财报必须提供非空、合法的 ann_date，禁止按 report_period 猜测可用日。")
    require(not missing, INVALID_QUANT_PARAMS, "数据湖同步缺少规范字段。", {"table": table, "missingColumns": missing})
    require(all(_IDENT.fullmatch(c) for c in df.columns), INVALID_QUANT_PARAMS, "数据湖列名必须为标识符。")
    for column, dtype in schema.items():
        if dtype == pl.Date:
            old = df[column]
            parsed = df.select(_date_expr(column))[column]
            nullable = column == "out_date"
            invalid = (old.is_not_null() & parsed.is_null()) | (parsed.is_null() if not nullable else pl.Series([False] * df.height, dtype=pl.Boolean))
            if invalid.any():
                code = QUANT_PIT_VIOLATION if table == "cn_financial_pit" and column == "ann_date" else INVALID_QUANT_PARAMS
                raise QuantEngineError(code, f"{table}.{column} 必须为合法日期且满足非空约束。", {"column": column})
            df = df.with_columns(parsed)
        elif dtype == pl.Boolean:
            require(df.schema[column] == pl.Boolean and df[column].null_count() == 0, INVALID_QUANT_PARAMS, f"{column} 必须为明确非空布尔，禁止把 null 当成 False。")
        else:
            try:
                df = df.with_columns(pl.col(column).cast(dtype, strict=True))
            except (pl.exceptions.PolarsError, ValueError, TypeError):
                raise QuantEngineError(INVALID_QUANT_PARAMS, f"{table}.{column} 类型无效。") from None
    for column in ("symbol", "index_code", "asset_class", "industry_sw1"):
        if column in df.columns:
            df = df.with_columns(pl.col(column).str.strip_chars())
            require(df[column].null_count() == 0 and not (df[column] == "").any(), INVALID_QUANT_PARAMS, f"{column} 不得为空。")
    if "symbol" in df.columns:
        df = df.with_columns(pl.col("symbol").str.to_uppercase())
    if table == "cn_index_members":
        df = df.with_columns(pl.col("index_code").replace(INDEX_CODES).str.to_lowercase())
        require(not df.select((pl.col("out_date").is_not_null() & (pl.col("out_date") <= pl.col("in_date"))).any()).item(), INVALID_QUANT_PARAMS, "成分区间必须满足 in_date < out_date。")
    if table == "cn_financial_pit":
        require(not df.select((pl.col("report_period") > pl.col("ann_date")).any()).item(), QUANT_PIT_VIOLATION, "财报 report_period 不得晚于 ann_date。")
    positive = {"cn_equity_daily": ("open", "high", "low", "close", "adj_factor", "pre_close", "limit_up", "limit_down"), "us_etf_daily": ("adj_open", "adj_close")}.get(table, ())
    for column in positive:
        require(df[column].null_count() == 0 and df[column].is_finite().all() and (df[column] > 0).all(), INVALID_QUANT_PARAMS, f"{table}.{column} 必须为有限正数。")
    if table == "cn_equity_daily":
        require(df["list_days"].null_count() == 0 and (df["list_days"] >= 0).all(), INVALID_QUANT_PARAMS, "list_days 必须为非负整数。")
        require(not df.select((pl.col("high") < pl.max_horizontal("open", "close", "low")).any()).item() and not df.select((pl.col("low") > pl.min_horizontal("open", "close", "high")).any()).item(), INVALID_QUANT_PARAMS, "OHLC 高低价区间无效。")
    if table == "macro_daily_pit":
        for column, unit in RATE_UNITS.items():
            unit_column = f"{column}_unit"
            if unit_column in df.columns:
                require(df[unit_column].null_count() == 0 and (df[unit_column] == unit).all(), INVALID_QUANT_PARAMS, f"{column} 的固定利率单位契约为 {unit}。")
            df = df.with_columns(pl.lit(unit).alias(unit_column))
            valid = df[column].drop_nulls()
            lo, hi = (-0.1, 0.3) if unit == "decimal" else (-30.0, 30.0)
            require(valid.is_finite().all() and ((valid >= lo) & (valid <= hi)).all(), INVALID_QUANT_PARAMS, f"{column} 超出 {unit} 利率范围。")
    return df.select([*schema, *sorted(c for c in df.columns if c not in schema)]).sort(TABLE_KEYS[table])


def frame_fingerprint(df: pl.DataFrame) -> str:
    """Hash only the query's visible bytes; future table revisions cannot change it."""
    out = io.BytesIO()
    df.write_ipc(out, compression="uncompressed")
    return hashlib.sha256(out.getvalue()).hexdigest()


class LakeStore:
    def __init__(self, root: str | Path | None = None) -> None:
        self.root = Path(root if root is not None else os.environ.get("QUANT_LAKE_DIR", DEFAULT_LAKE_DIR)).expanduser().resolve()
        self.lake = self.root / "lake"
        with _LOCKS_GUARD:
            self._thread_lock = _LOCKS.setdefault(str(self.root), threading.RLock())

    @contextlib.contextmanager
    def _lock(self, *, write: bool = False) -> Iterator[None]:
        with self._thread_lock:
            if write:
                try:
                    self.root.mkdir(parents=True, exist_ok=True)
                except OSError:
                    raise QuantEngineError(QUANT_LAKE_UNAVAILABLE, "数据湖目录不可写。", status_code=503) from None
            require(self.root.is_dir(), QUANT_LAKE_UNAVAILABLE, "数据湖尚未初始化，请先同步。", status_code=503)
            try:
                import fcntl
                with (self.root / ".lake.lock").open("a+b") as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX if write else fcntl.LOCK_SH)
                    try:
                        yield
                    finally:
                        fcntl.flock(lock, fcntl.LOCK_UN)
            except OSError:
                raise QuantEngineError(QUANT_LAKE_UNAVAILABLE, "数据湖锁或文件不可用。", status_code=503) from None

    def _files(self, table: str) -> list[Path]:
        return sorted((self.lake / table).glob("*.parquet")) if table == "cn_equity_daily" else [self.lake / f"{table}.parquet"]

    def _read(self, table: str, *, allow_missing: bool = False) -> pl.DataFrame:
        files = self._files(table)
        if not files or not all(p.is_file() for p in files):
            if allow_missing:
                return _empty(table)
            raise QuantEngineError(QUANT_LAKE_UNAVAILABLE, "数据湖规范表不存在，请先同步。", {"table": table}, status_code=503)
        try:
            return normalize_table(table, pl.read_parquet(files))
        except QuantEngineError:
            raise
        except Exception:
            raise QuantEngineError(QUANT_LAKE_UNAVAILABLE, "数据湖 Parquet 损坏或不可读。", {"table": table}, status_code=503) from None

    def read_table(self, table: str) -> pl.DataFrame:
        require(table in TABLE_SCHEMAS, INVALID_QUANT_PARAMS, "未知的数据湖表。")
        with self._lock():
            return self._read(table)

    def upsert(self, table: str, data: Any) -> dict[str, Any]:
        return self.upsert_many({table: data})["tables"][table]

    def upsert_many(self, tables: Mapping[str, Any]) -> dict[str, Any]:
        require(bool(tables), INVALID_QUANT_PARAMS, "同步器未返回任何规范表。")
        normalized = {table: normalize_table(table, data) for table, data in tables.items()}
        with self._lock(write=True):
            self.lake.mkdir(parents=True, exist_ok=True)
            updates: dict[str, pl.DataFrame] = {}
            summary: dict[str, Any] = {}
            for table in TABLE_SCHEMAS:
                if table not in normalized:
                    continue
                old = self._read(table, allow_missing=True)
                incoming = normalized[table]
                merged = pl.concat([old, incoming], how="diagonal_relaxed").unique(subset=TABLE_KEYS[table], keep="last", maintain_order=True).sort(TABLE_KEYS[table])
                merged = normalize_table(table, merged)
                fingerprint = frame_fingerprint(merged)
                changed = not self._files(table) or not all(p.exists() for p in self._files(table)) or fingerprint != frame_fingerprint(old)
                if changed:
                    updates[table] = merged
                summary[table] = {"rows": merged.height, "receivedRows": incoming.height, "changed": changed, "sha256": fingerprint}
            staged: list[tuple[Path, Path]] = []
            obsolete: list[Path] = []
            try:
                for table, df in updates.items():
                    if table == "cn_equity_daily":
                        directory = self.lake / table
                        directory.mkdir(exist_ok=True)
                        partitions = df.with_columns(pl.col("trade_date").dt.year().alias("year")).partition_by("year", as_dict=True) if df.height else {(0,): df.with_columns(pl.lit(0).alias("year"))}
                        wanted: set[Path] = set()
                        for (year,), partition in partitions.items():
                            target = directory / f"{year}.parquet"
                            wanted.add(target)
                            temp = directory / f".{uuid.uuid4().hex}.tmp"
                            partition.drop("year").write_parquet(temp, compression="zstd")
                            staged.append((temp, target))
                        obsolete.extend(set(self._files(table)) - wanted)
                    else:
                        target = self.lake / f"{table}.parquet"
                        temp = self.lake / f".{uuid.uuid4().hex}.tmp"
                        df.write_parquet(temp, compression="zstd")
                        staged.append((temp, target))
                # Readers use the same cross-process lock, so they see one complete sync.
                for temp, target in staged:
                    os.replace(temp, target)
                for path in obsolete:
                    path.unlink(missing_ok=True)
                if updates:
                    with duckdb.connect(str(self.root / "catalog.duckdb")) as con:
                        con.execute("CREATE TABLE IF NOT EXISTS lake_catalog (table_name VARCHAR PRIMARY KEY, row_count BIGINT NOT NULL, sha256 VARCHAR NOT NULL, updated_at TIMESTAMP NOT NULL)")
                        con.execute("BEGIN TRANSACTION")
                        for table in updates:
                            row = summary[table]
                            con.execute("INSERT OR REPLACE INTO lake_catalog VALUES (?, ?, ?, current_timestamp)", [table, row["rows"], row["sha256"]])
                        con.execute("COMMIT")
            except QuantEngineError:
                raise
            except Exception:
                raise QuantEngineError(QUANT_LAKE_UNAVAILABLE, "数据湖写入失败。", status_code=503) from None
            finally:
                for temp, _ in staged:
                    temp.unlink(missing_ok=True)
            return {"tables": summary, "rateUnits": dict(RATE_UNITS)}

    def status(self) -> dict[str, Any]:
        if not self.root.is_dir():
            return {"available": False, "tables": {}, "rateUnits": dict(RATE_UNITS)}
        with self._lock():
            summary = {}
            for table in TABLE_SCHEMAS:
                files = self._files(table)
                available = bool(files) and all(p.is_file() for p in files)
                if available:
                    df = self._read(table)
                    date_column = "trade_date" if table == "cn_equity_daily" else ("ann_date" if table == "cn_financial_pit" else ("in_date" if table == "cn_index_members" else "date"))
                    summary[table] = {"available": True, "rows": df.height, "sha256": frame_fingerprint(df), "dateRange": {"start": str(df[date_column].min()) if df.height else None, "end": str(df[date_column].max()) if df.height else None}}
                else:
                    summary[table] = {"available": False, "rows": 0}
            markets = {
                "cn_a": bool(summary["cn_equity_daily"]["available"] and summary["cn_financial_pit"]["available"]),
                "us_etf": bool(summary["us_etf_daily"]["available"] and summary["macro_daily_pit"]["available"]),
            }
            return {
                "available": any(markets.values()),
                "allTablesAvailable": all(x["available"] for x in summary.values()),
                "markets": markets,
                "tables": summary,
                "rateUnits": dict(RATE_UNITS),
            }

    def query_universe(self, universe: Any) -> pl.DataFrame:
        """Strict financial ASOF JOIN and per-trading-date historical membership."""
        from ..schemas import UniverseConfig
        config = universe if isinstance(universe, UniverseConfig) else UniverseConfig.model_validate(universe)
        with self._lock():
            daily_table = "cn_equity_daily" if config.market == "cn_a" else "us_etf_daily"
            daily = self._read(daily_table)
            date_column = "trade_date" if config.market == "cn_a" else "date"
            daily = daily.filter(pl.col(date_column).is_between(dt.date.fromisoformat(config.startDate), dt.date.fromisoformat(config.endDate)))
            if config.symbols:
                daily = daily.filter(pl.col("symbol").is_in([s.strip().upper() for s in config.symbols]))
            if config.market != "cn_a" and config.pool == "us_core_etf":
                daily = daily.filter(pl.col("symbol").is_in(US_CORE_ETFS))
            with duckdb.connect() as con:
                con.register("daily", daily.to_arrow())
                if config.market == "cn_a":
                    financial = self._read("cn_financial_pit")
                    con.register("financial", financial.to_arrow())
                    financial_columns = [c for c in financial.columns if c != "symbol"]
                    overlap = set(daily.columns) & set(financial_columns)
                    require(not overlap, QUANT_PIT_VIOLATION, "日行情表不得携带未按公告日对齐的财务列。", {"columns": sorted(overlap)})
                    if config.pool in {"csi300", "csi500", "csi1000"}:
                        con.register("members", self._read("cn_index_members").to_arrow())
                        in_index_sql = (
                            "EXISTS (SELECT 1 FROM members m WHERE m.index_code = ? "
                            "AND m.symbol = d.symbol AND m.in_date <= d.trade_date "
                            "AND (m.out_date IS NULL OR d.trade_date < m.out_date))"
                        )
                        params: list[Any] = [config.pool]
                    else:
                        in_index_sql = "TRUE"
                        params = []
                    # Same announcement day: newest report_period wins deterministically.
                    select_financial = ", ".join(f"f.{_quote(c)}" for c in financial_columns)
                    sql = f"""
                        WITH f AS (
                            SELECT * FROM financial
                            QUALIFY row_number() OVER (PARTITION BY symbol, ann_date ORDER BY report_period DESC) = 1
                        )
                        SELECT d.*, d.open * d.adj_factor AS adj_open, d.close * d.adj_factor AS adj_close,
                               ({in_index_sql}) AS in_index, {select_financial}
                        FROM daily d ASOF LEFT JOIN f
                        ON d.symbol = f.symbol AND d.trade_date >= f.ann_date
                        ORDER BY d.symbol, d.trade_date
                    """
                    result = con.execute(sql, params).pl()
                    eligible_expr = pl.col("in_index").fill_null(False)
                    if config.excludeSt:
                        eligible_expr = eligible_expr & (~pl.col("is_st"))
                    if config.excludeSuspended:
                        eligible_expr = eligible_expr & (~pl.col("is_suspended"))
                    eligible_expr = eligible_expr & (pl.col("list_days") >= config.minListDays)
                    # Strictly causal retention: keep rows once a symbol has entered the eligible universe
                    # on or before trade_date so held positions never lose mark-to-market/exit prices upon
                    # mid-hold ST designation, suspension, or index removal; symbols never eligible in-window
                    # are excluded cleanly (preserves V2-AC-2 delisted-member exclusion and PIT invariance).
                    result = (
                        result.with_columns(eligible_expr.alias("in_universe"))
                        .with_columns(pl.col("in_universe").cum_max().over("symbol").alias("_seen_eligible"))
                        .filter(pl.col("_seen_eligible"))
                        .drop("_seen_eligible")
                        .rename({"trade_date": "date"})
                    )
                    require(result.height > 0 and bool(result["in_universe"].any()), QUANT_UNIVERSE_EMPTY, "指定日期与筛选条件下，历史成分池为空。", {"market": config.market, "pool": config.pool})
                else:
                    macro = self._read("macro_daily_pit")
                    con.register("macro", macro.to_arrow())
                    macro_columns = [c for c in macro.columns if c != "date"]
                    select_macro = ", ".join(f"m.{_quote(c)}" for c in macro_columns)
                    result = con.execute(f"SELECT d.*, m.date AS macro_date, {select_macro} FROM daily d ASOF LEFT JOIN macro m ON d.date >= m.date ORDER BY d.symbol, d.date").pl()
        require(result.height > 0, QUANT_UNIVERSE_EMPTY, "指定日期与筛选条件下，历史成分池为空。", {"market": config.market, "pool": config.pool})
        return result


def load_universe_dataset(universe: Any, request: Any) -> Any:
    """Build the existing LoadedDataset contract directly in memory."""
    from ..io_loader import LoadedDataset, _detect_schema_from_df, _infer_frequency
    df = LakeStore().query_universe(universe)
    # ISO text dates match the existing engine contract; source columns stay typed.
    date_columns = [c for c, t in df.schema.items() if t == pl.Date]
    df = df.with_columns([pl.col(c).cast(pl.String) for c in date_columns])
    schema = _detect_schema_from_df(df, date_column="date", symbol_column="symbol", price_column="adj_close", open_column="adj_open", return_column=None, benchmark_column=request.benchmarkColumn, sector_column=("industry_sw1" if universe.market == "cn_a" else "asset_class"), currency=request.currency)
    dates = df["date"].unique().sort().to_list()
    frequency = _infer_frequency(dates, req_freq=request.frequency, explicit_ann=request.annualizationFactor)
    symbols = df["symbol"].unique().sort().to_list()
    sha256 = frame_fingerprint(df)
    profile = {
        "source": {"kind": "universe", "universe": universe.model_dump(mode="json"), "sha256": sha256, "lakeFingerprint": sha256, "rateUnits": dict(RATE_UNITS)},
        "format": "parquet", "sheets": [], "selectedSheet": None,
        "detectedDatasetKind": "multi_asset_panel", "matrixValueKind": None,
        "mappedColumns": schema["mapped"], "headers": schema["headers"],
        "priceIsAdjusted": True, "detectedCurrency": request.currency or ("CNY" if universe.market == "cn_a" else "USD"),
        "symbolCount": len(symbols), "symbols": symbols[:30],
        "candidateFactorColumns": schema["candidateFactorColumns"], "signalCandidates": schema["signalCandidates"],
        "suspectedLookaheadColumns": schema["suspectedLookaheadColumns"],
        "dateRange": {"start": dates[0], "end": dates[-1], "uniqueDates": len(dates)},
        "frequency": frequency, "rowAudit": {"totalRows": df.height, "validRows": df.height, "duplicateRows": 0, "droppedRows": 0, "dropReasons": {}},
        "dataAudit": {"duplicateKeys": 0, "zeroVolumeRows": int((df["volume"] == 0).sum()) if "volume" in df.columns else 0, "invalidCells": {}, "missingRates": {c: round(df[c].null_count() / df.height, 4) for c in df.columns}},
        "warnings": [], "samples": df.head(10).to_dicts(),
        "pitPolicy": {"financial": "symbol + max(ann_date <= trade_date); same day max(report_period)", "membership": "in_date <= trade_date < out_date (NULL out_date is current); post-entry exit/ST/suspension rows kept causally with in_universe=False for mark-to-market and exit", "statusPriceBasis": "raw_unadjusted", "returnPriceBasis": "raw * adj_factor"},
    }
    macro_df = None
    if "macro_date" in df.columns:
        macro_columns = [c for c in df.columns if (c in TABLE_SCHEMAS["macro_daily_pit"] and c != "date") or c.endswith("_unit")]
        macro_df = df.select(pl.col("macro_date").alias("date"), *macro_columns).filter(pl.col("date").is_not_null()).unique(subset=["date"]).sort("date")
    return LoadedDataset(df=df, profile=profile, mapped=schema["mapped"], is_wide=False, wide_asset_names=None, wide_returns_df=None, annualization_factor=float(frequency["annualizationFactor"]), sha256=sha256, macro_df=macro_df)
