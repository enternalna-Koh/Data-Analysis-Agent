import base64
import datetime as dt
import decimal
import json
import math
from uuid import UUID

from .errors import ConnectorError

MAX_BYTES = 8 * 1024 * 1024


def json_value(value):
    if value is None or isinstance(value, (str, bool)):
        return value
    if isinstance(value, decimal.Decimal):
        return str(value)  # Never round database decimal values to IEEE 754.
    if isinstance(value, int):
        return str(value) if abs(value) > 9007199254740991 else value
    if isinstance(value, float):
        return value if math.isfinite(value) else str(value)
    if isinstance(value, (dt.datetime, dt.date, dt.time)):
        return value.isoformat()
    if isinstance(value, (bytes, bytearray, memoryview)):
        return base64.b64encode(value).decode("ascii")
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, (list, dict)):
        return json.dumps(value, default=json_value, ensure_ascii=False, separators=(",", ":"))
    return str(value)


def column_type(source_type):
    name = str(source_type).upper()
    if name in {"BOOLEAN", "BOOL"}:
        return "boolean"
    if any(part in name for part in ("TIMESTAMP", "DATE", "TIME")):
        return "date"
    if any(part in name for part in ("INT", "NUMERIC", "DECIMAL", "NUMBER", "FLOAT", "DOUBLE", "REAL", "FIXED")):
        return "number"
    return "text"


def format_result(description, values, source_names, limit, offset, query_id=None):
    columns, used = [], set()
    for index, item in enumerate(description or []):
        original = str(item[0])
        name = original
        if name in used:
            raise ConnectorError("DUPLICATE_COLUMNS", "结果包含重复列名，请使用 AS 为列指定不同名称。")
        used.add(name)
        source = source_names[index] if index < len(source_names) else "TEXT"
        columns.append({"name": name, "type": column_type(source), "sourceType": source})
    # The shared dataset store uses double precision for number columns. Promote
    # the entire column to text if any value cannot safely survive JS/SQL double.
    def safe_number(value):
        if value is None:
            return True
        if isinstance(value, bool):
            return False
        if isinstance(value, int):
            return abs(value) <= 9007199254740991
        if isinstance(value, decimal.Decimal):
            try:
                candidate = float(value)
                return math.isfinite(candidate) and abs(value) <= decimal.Decimal(9007199254740991) and decimal.Decimal(str(candidate)) == value
            except (OverflowError, ValueError, decimal.InvalidOperation):
                return False
        return isinstance(value, float) and math.isfinite(value)
    for index, column in enumerate(columns):
        if column["type"] == "number" and any(not safe_number(row[index]) for row in values[:limit]):
            column["type"] = "text"
    rows = []
    size = len(json.dumps(columns, ensure_ascii=False).encode("utf-8")) + 512
    for row in values[:limit]:
        result = {}
        for column, value in zip(columns, row):
            if value is not None and column["type"] == "number" and isinstance(value, decimal.Decimal):
                result[column["name"]] = float(value)
            elif value is not None and column["type"] == "text" and column_type(column["sourceType"]) == "number":
                result[column["name"]] = str(value)
            else:
                result[column["name"]] = json_value(value)
        size += len(json.dumps(result, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")) + 1
        if size > MAX_BYTES:
            raise ConnectorError("RESULT_TOO_LARGE", "结果超过 8 MiB，请减少行数、列数或查询范围。", 413)
        rows.append(result)
    return {"columns": columns, "rows": rows, "rowCount": len(rows), "limit": limit, "offset": offset, "truncated": len(values) > limit,
            "executedAt": dt.datetime.now(dt.timezone.utc).isoformat(), **({"queryId": query_id} if query_id else {})}
