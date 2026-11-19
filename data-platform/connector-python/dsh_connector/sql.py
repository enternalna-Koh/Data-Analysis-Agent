"""Conservative SELECT allowlist; never submit the caller's original SQL."""
import json
import re
from pathlib import Path

import sqlglot
from sqlglot import exp
from sqlglot.optimizer.scope import traverse_scope

from .errors import ConnectorError, require
from .schema_scope import postgres_allowed_schemas

POLICY = json.loads((Path(__file__).resolve().parents[2] / "connections" / "sql-policy.json").read_text(encoding="utf-8"))
SAFE_FUNCTIONS = set(POLICY["functions"])
SAFE_SNOWFLAKE_FUNCTIONS = set(POLICY["snowflakeFunctions"])
SAFE_NODES = set(POLICY["nodes"])
SAFE_TYPES = set(POLICY["types"])


def reject(code, message, feature=None):
    # Only a bounded SQL feature token crosses the API, never SQL/driver text.
    details = {"stage": "sql_validation"}
    if isinstance(feature, str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,63}", feature):
        details["feature"] = feature
    raise ConnectorError(code, message, details=details)


def allowed_postgres_function(node, provider):
    if provider not in {"builtin-postgres", "postgresql"} or not isinstance(node, exp.Anonymous):
        return False
    name = node.name.upper()
    if name not in POLICY["postgresFunctions"] or len(node.expressions) not in POLICY["postgresFunctions"][name]:
        return False
    # Accept only plain, unquoted names. Qualified calls are not trusted UDFs.
    if not isinstance(node.this, str) or not re.fullmatch(r"[A-Za-z_]+", node.this) or isinstance(node.parent, exp.Dot):
        return False
    return name != "ROW_TO_JSON" or len(node.expressions) == 1 or isinstance(node.expressions[1], exp.Boolean)


def identifier(value):
    require(isinstance(value, str) and 0 < len(value) <= 255 and not any(ord(c) < 32 for c in value), "数据库对象名称无效。", "INVALID_QUERY")
    return exp.Identifier(this=value, quoted=True)


def _normalized(node, provider):
    if not isinstance(node, exp.Identifier):
        raise ConnectorError("QUERY_NOT_ALLOWED", "仅支持普通数据表和只读 SELECT 查询。")
    if node.args.get("quoted"):
        return node.name
    return node.name.upper() if provider == "snowflake" else node.name.lower()


def _qualify(table, provider, config, allowed):
    if any(table.args.get(key) for key in ("pivots", "version", "sample", "when", "hints")):
        reject("SQL_SOURCE_NOT_ALLOWED", "不支持动态表、时间旅行或带修饰的数据源。")
    if isinstance(table.this, exp.Anonymous) and allowed_postgres_function(table.this, provider) and table.this.name.upper() in POLICY["postgresTableFunctions"]:
        if table.args.get("db") or table.args.get("catalog"):
            reject("SQL_SOURCE_NOT_ALLOWED", "只允许未限定名称的内置 JSON 展开函数。")
        return  # All arguments/subqueries still undergo the full AST/scope checks.
    if not isinstance(table.this, exp.Identifier):
        reject("SQL_SOURCE_NOT_ALLOWED", "不支持此表函数；可先查询数据，再用 Python 整理结果。")
    name = _normalized(table.this, provider)
    schema_node, database_node = table.args.get("db"), table.args.get("catalog")
    schema = _normalized(schema_node, provider) if schema_node else config.get("schema") or ("public" if provider == "builtin-postgres" else "")
    database = _normalized(database_node, provider) if database_node else config.get("database", "")
    require(schema and schema.lower() not in {"information_schema", "pg_catalog", "catalog", "account_usage", "organization_usage"} and not schema.lower().startswith("pg_"), "查询仅允许访问业务数据表。", "TABLE_NOT_ALLOWED", 403)
    if provider == "builtin-postgres":
        require(not database_node and schema == "public" and (schema, name) in allowed, "该数据表不属于当前工作区可读取的数据。", "TABLE_NOT_ALLOWED", 403)
    elif provider == "postgresql":
        require(not database_node and schema in postgres_allowed_schemas(config), "查询必须使用此连接明确授权的业务 Schema，不能跨数据库。", "TABLE_NOT_ALLOWED", 403)
    else:
        require(bool(config.get("database")) and database == config["database"], "查询必须使用此连接配置的数据库。", "TABLE_NOT_ALLOWED", 403)
        require(not config.get("schema") or schema == config["schema"], "查询必须使用此连接配置的 Schema。", "TABLE_NOT_ALLOWED", 403)
        table.set("catalog", identifier(database))
    table.set("db", identifier(schema))
    table.set("this", identifier(name))


def validate_select(sql, provider, config, allowed_tables=()):
    require(isinstance(sql, str) and 0 < len(sql.strip()) <= POLICY["maxSqlLength"], "请输入不超过 50,000 字符的 SELECT 查询。", "INVALID_QUERY")
    dialect = "snowflake" if provider == "snowflake" else "postgres"
    try:
        statements = sqlglot.parse(sql, read=dialect)
    except Exception:
        raise ConnectorError("INVALID_QUERY", "无法解析查询，请检查 SELECT 语法。") from None
    require(len(statements) == 1, "检测到多条 SQL，请在此单元格中只保留一条 SELECT 查询。", "MULTIPLE_STATEMENTS")
    require(isinstance(statements[0], (exp.Select, exp.Union, exp.Intersect, exp.Except)), "仅允许只读查询，不能执行写入或管理语句。", "SQL_READ_ONLY_REQUIRED")
    tree = statements[0]
    require(not any(w.args.get("recursive") for w in tree.find_all(exp.With)), "当前不支持递归查询。", "SQL_RECURSION_NOT_SUPPORTED")
    nodes = SAFE_NODES | (set(POLICY["postgresNodes"]) if provider in {"builtin-postgres", "postgresql"} else set())
    for node in tree.walk():
        if isinstance(node, exp.Lateral):
            if not allowed_postgres_function(node.this, provider) or node.this.name.upper() not in POLICY["postgresTableFunctions"] or any(node.args.get(key) for key in ("view", "outer", "cross_apply", "ordinality")):
                reject("SQL_SOURCE_NOT_ALLOWED", "LATERAL 仅支持已开放的内置 JSON 展开函数。")
        if isinstance(node, exp.DataType):
            type_name = getattr(node.this, "name", None)
            types = SAFE_TYPES | (set(POLICY["postgresTypes"]) if provider in {"builtin-postgres", "postgresql"} else set())
            if type_name not in types or node.args.get("kind") or node.args.get("nested"):
                feature = node.this if isinstance(node.this, str) else type_name
                reject("SQL_TYPE_NOT_SUPPORTED", "查询包含当前未开放的转换类型。", feature)
            for parameter in node.expressions:
                value = parameter.this
                require(isinstance(value, exp.Literal) and not value.is_string and value.this.isdigit() and 0 <= int(value.this) <= (10000 if type_name in {"VARCHAR", "CHAR"} else 100), "类型长度或精度超出当前上限。", "SQL_TYPE_PARAMETER_NOT_SUPPORTED")
        # sqlglot models logical And/Or and Case as Func subclasses too. Their
        # explicit AST allowlist is authoritative; they are not database UDFs.
        if isinstance(node, exp.Func) and type(node).__name__ not in nodes:
            functions = SAFE_FUNCTIONS | (SAFE_SNOWFLAKE_FUNCTIONS if provider == "snowflake" else set(POLICY["postgresParsedFunctions"]))
            if isinstance(node, exp.Anonymous):
                if not allowed_postgres_function(node, provider):
                    reject("SQL_FUNCTION_NOT_SUPPORTED", "查询包含未开放的函数或参数形式。", node.name.upper())
                node.set("this", node.name.lower())  # Fixed built-in spelling; pg_catalog-only search path.
            elif node.sql_name() not in functions:
                reject("SQL_FUNCTION_NOT_SUPPORTED", "查询包含当前未开放的函数。", node.sql_name())
        else:
            if type(node).__name__ not in nodes:
                reject("SQL_SYNTAX_NOT_SUPPORTED", "查询包含当前未开放的 SQL 语法。", type(node).__name__)
    allowed = {(item["schema"], item["name"]) for item in allowed_tables if isinstance(item, dict) and isinstance(item.get("schema"), str) and isinstance(item.get("name"), str)}
    try:
        scopes = list(traverse_scope(tree))
        for scope in scopes:
            for _, source in scope.selected_sources.values():
                if isinstance(source, exp.Table):
                    _qualify(source, provider, config, allowed)
    except ConnectorError:
        raise
    except Exception:
        raise ConnectorError("INVALID_QUERY", "查询表或别名无效。") from None
    return tree.sql(dialect=dialect, comments=False)


def preview_sql(table, provider, config, allowed_tables=()):
    require(isinstance(table, dict), "请选择数据表。", "INVALID_QUERY")
    target = exp.Table(this=identifier(table.get("name")))
    if table.get("schema"):
        target.set("db", identifier(table["schema"]))
    if table.get("database") and provider == "snowflake":
        target.set("catalog", identifier(table["database"]))
    return validate_select(exp.select("*").from_(target).sql(dialect="snowflake" if provider == "snowflake" else "postgres"), provider, config, allowed_tables)


def bounded_sql(sql, limit, offset, provider="builtin-postgres"):
    # Preserve the query's outer ORDER BY. Wrapping it in SELECT * loses its
    # ordering guarantee on Snowflake, including when all rows fit in one page.
    dialect = "snowflake" if provider == "snowflake" else "postgres"
    tree = sqlglot.parse_one(sql, read=dialect)

    def count(name, fallback):
        clause = tree.args.get(name)
        if clause is None:
            return fallback
        value = clause.expression
        if name == "limit" and isinstance(value, exp.Null):  # PostgreSQL LIMIT ALL
            return fallback
        require(isinstance(value, exp.Literal) and not value.is_string and value.this.isdigit(),
                "LIMIT 和 OFFSET 必须使用非负整数。", "SQL_LIMIT_NOT_SUPPORTED")
        return int(value.this)

    original_limit, original_offset = count("limit", None), count("offset", 0)
    # Pagination is relative to the original result, including its own limit.
    remaining = max(0, original_limit - offset) if original_limit is not None else limit + 1
    return tree.limit(min(limit + 1, remaining)).offset(original_offset + offset).sql(dialect=dialect, comments=False)
