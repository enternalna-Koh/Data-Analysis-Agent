"""SQLAlchemy owns driver creation; each operation owns one short-lived session."""
import os
import re
import time

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from sqlalchemy import create_engine
from sqlalchemy.engine import make_url
from sqlalchemy.pool import NullPool

from .errors import ConnectorError, require
from .results import format_result
from .sql import bounded_sql, preview_sql, validate_select
from .postgres import make_postgres_engine, postgres_catalog

PG_TYPES = {16: "BOOLEAN", 20: "BIGINT", 21: "SMALLINT", 23: "INTEGER", 25: "TEXT", 700: "REAL", 701: "DOUBLE", 1043: "VARCHAR", 1082: "DATE", 1083: "TIME", 1114: "TIMESTAMP", 1184: "TIMESTAMPTZ", 1700: "NUMERIC", 2950: "UUID", 114: "JSON", 3802: "JSONB", 17: "BYTEA"}


def _quote(value):
    return '"' + str(value).replace('"', '""') + '"'


def canonical_config(config):
    result = dict(config)
    for key in ("database", "schema", "warehouse", "role"):
        value = result.get(key)
        if not isinstance(value, str) or not value:
            continue
        if re.fullmatch(r'"(?:[^"]|"")+"', value):
            result[key] = value[1:-1].replace('""', '"')
        elif re.fullmatch(r"[A-Za-z_][A-Za-z0-9_$]*", value):
            result[key] = value.upper()
        # Names with spaces/special characters are treated as exact identifiers.
    return result


def _pem(credentials):
    try:
        private = serialization.load_pem_private_key(credentials["privateKey"].encode(), password=credentials.get("passphrase", "").encode() or None)
        require(isinstance(private, rsa.RSAPrivateKey) and private.key_size >= 2048, "需要至少 2048 位 RSA 私钥。", "INVALID_PRIVATE_KEY")
        return private.private_bytes(serialization.Encoding.DER, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
    except Exception:
        raise ConnectorError("INVALID_PRIVATE_KEY", "无法读取 PEM 私钥，请检查私钥和口令。") from None


def make_engine(provider, config, credentials, timeout_seconds):
    if provider == 'postgresql':
        return make_postgres_engine(config, credentials, timeout_seconds)
    if provider == "builtin-postgres":
        url = os.environ.get("DATA_DATABASE_URL")
        require(bool(url), "未配置本地数据服务数据库。", "DATABASE_NOT_CONFIGURED", 503)
        parsed = make_url(url)
        require(parsed.get_backend_name() in {"postgres", "postgresql"}, "本地数据库配置无效。", "DATABASE_NOT_CONFIGURED", 503)
        return create_engine(parsed.set(drivername="postgresql+psycopg"), poolclass=NullPool, echo=False, hide_parameters=True,
                             connect_args={"connect_timeout": 10, "options": f"-c default_transaction_read_only=on -c statement_timeout={timeout_seconds * 1000} -c search_path=pg_catalog"})
    from snowflake.sqlalchemy import URL
    account = config.get("account", "")
    require(isinstance(account, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9][a-zA-Z0-9_-]*){0,3}", account) and not re.search(r"snowflakecomputing|localhost", account, re.I) and not re.fullmatch(r"\d+(?:\.\d+)+", account), "Snowflake 账户标识无效。")
    require(set(config) <= {"account", "username", "authType", "database", "warehouse", "schema", "role"}, "连接配置含不支持的字段。")
    for key in ("username", "database"):
        require(isinstance(config.get(key), str) and 0 < len(config[key]) <= 255, "请填写用户名和数据库。")
    for key in ("warehouse", "schema", "role"):
        require(isinstance(config.get(key, ""), str) and len(config.get(key, "")) <= 255, "连接配置格式无效。")
    arguments = {"login_timeout": 10, "network_timeout": 15, "socket_timeout": 15, "client_session_keep_alive": False,
                 "client_store_temporary_credential": False, "client_request_mfa_token": False,
                 "application": "DSH_DATA_PLATFORM", "session_parameters": {"STATEMENT_TIMEOUT_IN_SECONDS": timeout_seconds, "STATEMENT_QUEUED_TIMEOUT_IN_SECONDS": timeout_seconds, "ABORT_DETACHED_QUERY": True, "QUERY_TAG": "DSH_READ_ONLY"}}
    if config.get("authType", "keypair") == "keypair":
        arguments.update(authenticator="SNOWFLAKE_JWT", private_key=_pem(credentials))
    else:
        require(config.get("authType") == "password" and isinstance(credentials.get("password"), str) and bool(credentials["password"]), "请输入连接密码。", "CREDENTIALS_REQUIRED")
        arguments.update(authenticator="snowflake", password=credentials["password"])
    url = URL(account=account, user=config["username"], database=config["database"], **{key: config[key] for key in ("warehouse", "schema", "role") if config.get(key)})
    return create_engine(url, poolclass=NullPool, echo=False, hide_parameters=True, connect_args=arguments)


class Session:
    def __init__(self, connection, provider, state):
        self.connection, self.provider, self.state = connection, provider, state
        self.query_id = None
        self.cursor = None
        self.state.bind_cancel(self.cancel)

    def cancel(self):
        if self.provider in {"builtin-postgres", "postgresql"}:
            self.connection.cancel_safe(timeout=3)
        elif self.query_id:
            # Snowflake documents cancelling by query ID on another cursor.
            with self.connection.cursor() as cancel_cursor:
                cancel_cursor.execute("SELECT SYSTEM$CANCEL_QUERY(%s)", (self.query_id,), timeout=5)

    def execute(self, sql, parameters=None, max_rows=10001):
        self.state.guard()
        self.query_id = None
        with self.connection.cursor() as cursor:
            self.cursor = cursor
            if self.provider in {"builtin-postgres", "postgresql"}:
                try:
                    cursor.execute(sql, parameters)
                except Exception:
                    # psycopg execute has returned: the server statement has ended.
                    self.state.guard()
                    raise
                self.state.guard()
                result = cursor.fetchmany(max_rows) if cursor.description else []
            else:
                try:
                    cursor.execute_async(sql, parameters)
                    self.query_id = cursor.sfqid
                    cancellation_sent = False
                    while True:
                        self.state.check_deadline()
                        if self.state.cancel_event.is_set() and not cancellation_sent:
                            self.cancel()  # catches cancellation during submission too
                            cancellation_sent = True
                        status = self.connection.get_query_status(self.query_id)
                        if not self.connection.is_still_running(status):
                            break
                        time.sleep(0.1)
                    self.state.guard()  # only mark cancelled after server stopped
                    self.connection.get_query_status_throw_if_error(self.query_id)
                    cursor.get_results_from_sfqid(self.query_id)
                    result = cursor.fetchmany(max_rows)
                except ConnectorError:
                    raise
                except Exception:
                    if self.state.cancel_event.is_set():
                        raise ConnectorError("CANCEL_UNCONFIRMED", "已请求取消，但尚未确认远端查询停止；数据库超时限制仍然生效。", 502) from None
                    raise
            self.state.guard()
            description = list(cursor.description or [])
            if self.provider in {"builtin-postgres", "postgresql"}:
                types = [PG_TYPES.get(item[1], str(item[1])) for item in description]
            else:
                from snowflake.connector.constants import FIELD_ID_TO_NAME
                types = [FIELD_ID_TO_NAME.get(item[1], str(item[1])) for item in description]
            return description, result, types

    def rows(self, sql, parameters=None, limit=10001):
        description, values, _ = self.execute(sql, parameters, limit)
        return [dict(zip((str(column[0]).upper() for column in description), row)) for row in values]


def assemble_catalog(database, rows):
    schemas = {row["SCHEMA_NAME"]: {"name": row["SCHEMA_NAME"], "tables": []} for row in rows["schemas"]}
    tables = {}
    for row in rows["tables"]:
        schema = schemas.setdefault(row["TABLE_SCHEMA"], {"name": row["TABLE_SCHEMA"], "tables": []})
        table = {"name": row["TABLE_NAME"], "type": row["TABLE_TYPE"], "columns": []}
        schema["tables"].append(table)
        tables[row["TABLE_SCHEMA"], row["TABLE_NAME"]] = table
    count = 0
    for row in rows["columns"]:
        table = tables.get((row["TABLE_SCHEMA"], row["TABLE_NAME"]))
        if table is not None:
            column = {"name": row["COLUMN_NAME"], "type": row["DATA_TYPE"], "nullable": row["IS_NULLABLE"] == "YES", "ordinalPosition": int(row["ORDINAL_POSITION"])}
            description = row.get("DESCRIPTION")
            if isinstance(description, str) and description.strip():
                column["description"] = description
            table["columns"].append(column)
            count += 1
    return {"database": database, "schemas": list(schemas.values()), "tableCount": len(tables), "columnCount": count}


def refresh(session, provider, config, payload):
    rows = {}
    if provider == 'postgresql':
        return assemble_catalog(config['database'], postgres_catalog(session, config))
    if provider == "snowflake":
        prefix = _quote(config["database"]) + ".INFORMATION_SCHEMA"
        schema_filter, binds = (" AND TABLE_SCHEMA = %s", (config["schema"],)) if config.get("schema") else ("", None)
        specs = [
            ("schemas", f"SELECT SCHEMA_NAME FROM {prefix}.SCHEMATA WHERE SCHEMA_NAME <> 'INFORMATION_SCHEMA'" + (" AND SCHEMA_NAME = %s" if binds else "") + " ORDER BY SCHEMA_NAME LIMIT 10001", 10000),
            ("tables", f"SELECT TABLE_SCHEMA,TABLE_NAME,TABLE_TYPE FROM {prefix}.TABLES WHERE TABLE_SCHEMA <> 'INFORMATION_SCHEMA'{schema_filter} ORDER BY TABLE_SCHEMA,TABLE_NAME LIMIT 10001", 10000),
            ("columns", f"SELECT TABLE_SCHEMA,TABLE_NAME,COLUMN_NAME,DATA_TYPE,IS_NULLABLE,ORDINAL_POSITION,COMMENT AS DESCRIPTION FROM {prefix}.COLUMNS WHERE TABLE_SCHEMA <> 'INFORMATION_SCHEMA'{schema_filter} ORDER BY TABLE_SCHEMA,TABLE_NAME,ORDINAL_POSITION LIMIT 100001", 100000),
        ]
        for kind, sql, cap in specs:
            rows[kind] = session.rows(sql, binds, cap + 1)
            require(len(rows[kind]) <= cap, "元数据超过上限，请指定较小的 Schema。", "METADATA_LIMIT_EXCEEDED", 422)
        return assemble_catalog(config["database"], rows)
    names = sorted({item["name"] for item in payload.get("allowedTables", []) if isinstance(item, dict) and item.get("schema") == "public" and isinstance(item.get("name"), str)})
    require(len(names) <= 10000, "元数据超过上限。", "METADATA_LIMIT_EXCEEDED", 422)
    rows["schemas"] = [{"SCHEMA_NAME": "public"}] if names else []
    rows["tables"] = session.rows("SELECT table_schema,table_name,table_type FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY(%s) ORDER BY table_name LIMIT 10001", (names,))
    rows["columns"] = session.rows("SELECT table_schema,table_name,column_name,data_type,is_nullable,ordinal_position FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY(%s) ORDER BY table_name,ordinal_position LIMIT 100001", (names,), 100001)
    require(len(rows["columns"]) <= 100000, "元数据超过上限。", "METADATA_LIMIT_EXCEEDED", 422)
    return assemble_catalog(config.get("database", ""), rows)


def run(request, state, engine_factory=make_engine):
    provider, operation = request["provider"], request["operation"]
    config, credentials, payload = request.get("config", {}), request.get("credentials", {}), request.get("payload", {})
    if provider == "snowflake":
        config = canonical_config(config)
    limit, offset = payload.get("limit", 100), payload.get("offset", 0)
    sql = None
    if operation in {"preview", "query"}:
        require(type(limit) is int and 1 <= limit <= 10000 and type(offset) is int and 0 <= offset <= 1000000, "行数须为 1–10,000，偏移量须为 0–1,000,000。", "INVALID_QUERY")
        allowed = payload.get("allowedTables", [])
        require(isinstance(allowed, list), "数据表范围无效。", "INVALID_QUERY")
        sql = preview_sql(payload.get("table"), provider, config, allowed) if operation == "preview" else validate_select(payload.get("sql"), provider, config, allowed)
    state.guard()
    engine, pooled = None, None
    try:
        engine = engine_factory(provider, config, credentials, 30 if operation == "test" else 60)
        pooled = engine.raw_connection()
        state.guard()  # cancellation while connecting must never submit a later query
        connection = pooled.driver_connection
        session = Session(connection, provider, state)
        if provider in {"builtin-postgres", "postgresql"}:
            # Connection defaults already enforce read-only and pg_catalog search_path.
            connection.autocommit = False
        if operation == "test":
            sql_text = "SELECT CURRENT_ACCOUNT() AS ACCOUNT,CURRENT_USER() AS USER_NAME,CURRENT_ROLE() AS ROLE_NAME,CURRENT_DATABASE() AS DATABASE_NAME,CURRENT_WAREHOUSE() AS WAREHOUSE_NAME" if provider == "snowflake" else "SELECT NULL AS account,current_user AS user_name,current_user AS role_name,current_database() AS database_name,NULL AS warehouse_name"
            row = session.rows(sql_text, limit=1)[0]
            return {"account": row["ACCOUNT"], "user": row["USER_NAME"], "role": row["ROLE_NAME"], "database": row["DATABASE_NAME"], "warehouse": row["WAREHOUSE_NAME"]}
        if operation == "refresh":
            return refresh(session, provider, config, payload)
        description, rows, types = session.execute(bounded_sql(sql, limit, offset, provider), max_rows=limit + 1)
        return format_result(description, rows, types, limit, offset, session.query_id)
    finally:
        state.bind_cancel(None)
        if pooled is not None:
            try:
                pooled.close()
            except Exception:
                pass
        if engine is not None:
            engine.dispose()
