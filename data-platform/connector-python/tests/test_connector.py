import base64
import datetime as dt
import decimal
import hashlib
import hmac
import threading
import time
import sqlite3

import pytest
from fastapi.testclient import TestClient

from dsh_connector.auth import authorize, internal_token
from dsh_connector.connectors import Session, assemble_catalog, canonical_config, run
from dsh_connector.errors import ConnectorError
from dsh_connector.operations import Operation, Registry
from dsh_connector.results import format_result
from dsh_connector.sql import validate_select, preview_sql, bounded_sql

ALLOWED = [{"schema": "public", "name": "invoice"}, {"schema": "public", "name": "customer"}]


def test_duplicate_select_has_specific_error_and_single_select_remains_valid():
    sql = "SELECT DATE_TRUNC('MONTH', O_ORDERDATE) AS ORDER_MONTH, COUNT(*) AS ORDER_COUNT FROM SNOWFLAKE_SAMPLE_DATA.TPCH_SF1.ORDERS GROUP BY 1 ORDER BY 1;"
    config = {"database": "SNOWFLAKE_SAMPLE_DATA", "schema": "TPCH_SF1"}
    assert validate_select(sql, "snowflake", config).startswith("SELECT")
    with pytest.raises(ConnectorError) as caught:
        validate_select(sql + sql, "snowflake", config)
    assert caught.value.code == "MULTIPLE_STATEMENTS"


@pytest.mark.parametrize("sql", [
    "SELECT total FROM invoice WHERE total > 2 ORDER BY total DESC",
    "SELECT c.country, SUM(i.total) AS amount FROM invoice i JOIN customer c ON i.customer_id = c.id GROUP BY c.country",
    "WITH x AS (SELECT total FROM invoice) SELECT COUNT(*) AS count, SUM(total) AS total FROM x",
    "SELECT CAST(total AS DECIMAL(20, 2)), LOWER('HELLO') FROM invoice",
    "SELECT * FROM invoice WHERE total IN (SELECT total FROM invoice WHERE total > 1)",
    "SELECT total FROM invoice UNION ALL SELECT total FROM invoice",
    "SELECT total FROM invoice WHERE total > 1 AND (total < 10 OR total IS NULL)",
    "SELECT COUNT(*) FROM (SELECT total FROM invoice GROUP BY total HAVING COUNT(*) > 1 OR total IS NULL) invalid_keys",
])
def test_read_queries_are_normalized_and_scoped(sql):
    result = validate_select(sql, "builtin-postgres", {}, ALLOWED)
    assert '"public"."invoice"' in result


@pytest.mark.parametrize("sql", [
    "DELETE FROM invoice", "SELECT * FROM invoice; SELECT * FROM customer", "SELECT pg_sleep(30)",
    "SELECT pg_read_file('/etc/passwd')", "SELECT set_config('search_path', 'public', false)",
    "SELECT * FROM catalog.data_connections", "SELECT * FROM information_schema.tables",
    "SELECT * FROM pg_catalog.pg_authid", "SELECT * FROM another_table", "SELECT * FROM private.invoice",
    "WITH x AS (DELETE FROM invoice RETURNING *) SELECT * FROM x",
    "SELECT * INTO public.copy FROM invoice", "SELECT * FROM invoice FOR UPDATE",
    "SELECT CAST('1' AS evil_type)", "SELECT CAST('invoice' AS regclass)",
    "SELECT CAST(1 AS DECIMAL(1000000, 1))", "SELECT public.lower('something')",
    "SELECT * FROM generate_series(1, 100)", "WITH RECURSIVE x AS (SELECT 1 UNION ALL SELECT * FROM x) SELECT * FROM x",
])
def test_rejects_sql_with_side_effects_or_unscoped_access(sql):
    with pytest.raises(ConnectorError):
        validate_select(sql, "builtin-postgres", {}, ALLOWED)


@pytest.mark.parametrize("sql", [
    "SELECT * FROM OTHER.PUBLIC.CUSTOMERS", "SELECT * FROM DB.INFORMATION_SCHEMA.TABLES",
    "SELECT * FROM TABLE(RESULT_SCAN('query-id'))", "SELECT SYSTEM$CANCEL_QUERY('x')", "SELECT * FROM @stage",
    "SELECT secret_function(name) FROM DB.PUBLIC.CUSTOMERS",
])
def test_snowflake_rejects_dangerous_sources(sql):
    with pytest.raises(ConnectorError):
        validate_select(sql, "snowflake", {"database": "DB", "schema": "PUBLIC"})


def test_snowflake_identifiers_and_ctes():
    config = canonical_config({"database": "db", "schema": "public"})
    assert config == {"database": "DB", "schema": "PUBLIC"}
    assert '"DB"."PUBLIC"."CUSTOMERS"' in validate_select("WITH x AS (SELECT * FROM customers) SELECT COUNT(*) FROM x", "snowflake", config)
    mixed = canonical_config({"database": '"MyDb"', "schema": '"MySchema"'})
    assert '"MyDb"."MySchema"."MyTable"' in preview_sql({"name": "MyTable"}, "snowflake", mixed)


def test_snowflake_to_char_is_known_pure_function_only():
    config = {"database": "DB", "schema": "PUBLIC"}
    result = validate_select("SELECT TO_CHAR(CREATED_AT, 'YYYY-MM') AS month FROM CUSTOMERS ORDER BY month", "snowflake", config)
    assert "TO_CHAR" in result and '"DB"."PUBLIC"."CUSTOMERS"' in result
    for source in ("SELECT PUBLIC.TO_CHAR(CREATED_AT) FROM CUSTOMERS", "SELECT TO_CHAR_UNSAFE(CREATED_AT) FROM CUSTOMERS"):
        with pytest.raises(ConnectorError):
            validate_select(source, "snowflake", config)


@pytest.mark.parametrize("query", [
    "SELECT total FROM invoice ORDER BY id DESC",
    "SELECT total FROM invoice ORDER BY total DESC, id ASC LIMIT 4 OFFSET 1",
    "WITH x AS (SELECT * FROM invoice ORDER BY id ASC LIMIT 5) SELECT total FROM x ORDER BY id DESC",
    "SELECT total FROM invoice UNION ALL SELECT total FROM invoice ORDER BY total DESC LIMIT 7",
    "SELECT total, COUNT(*) AS n FROM invoice GROUP BY total ORDER BY n DESC, total ASC",
])
@pytest.mark.parametrize("limit, offset", [(2, 0), (2, 1), (2, 3), (2, 10), (20, 0)])
def test_bounded_sql_preserves_order_and_original_page_bounds(query, limit, offset):
    # Execute both forms to test result semantics, rather than duplicating AST code.
    with sqlite3.connect(":memory:") as connection:
        connection.execute("CREATE TABLE invoice (id INTEGER, total INTEGER)")
        connection.executemany("INSERT INTO invoice VALUES (?, ?)", [(1, 9), (2, 2), (3, 9), (4, 5), (5, 2), (6, 8)])
        expected = connection.execute(query).fetchall()[offset:offset + limit + 1]
        assert connection.execute(bounded_sql(query, limit, offset)).fetchall() == expected


def test_bounded_snowflake_preserves_unprojected_order_expression():
    import sqlglot
    source = "SELECT TO_CHAR(O_ORDERDATE, 'YYYY-MM') AS month FROM DB.PUBLIC.ORDERS ORDER BY MONTH(O_ORDERDATE) DESC LIMIT 12 OFFSET 2"
    result = bounded_sql(source, 5, 3, "snowflake")
    tree = sqlglot.parse_one(result, read="snowflake")
    assert tree.args["order"].sql(dialect="snowflake") == "ORDER BY MONTH(O_ORDERDATE) DESC"
    assert tree.args["limit"].expression.this == "6" and tree.args["offset"].expression.this == "5"
    with pytest.raises(ConnectorError):
        bounded_sql("SELECT 1 ORDER BY 1 LIMIT 1 + 2", 2, 0)


def test_precision_promotes_entire_column_and_duplicates_rejected():
    result = format_result([("amount", 0), ("id", 0), ("total", 0), ("when", 0)],
                           [(decimal.Decimal("1.234567890123456789"), 9007199254740992, decimal.Decimal("2.50"), dt.date(2026, 1, 2)),
                            (decimal.Decimal("2.5"), 3, decimal.Decimal("1.25"), None)],
                           ["NUMBER", "BIGINT", "NUMBER", "DATE"], 10, 0)
    assert [column["type"] for column in result["columns"]] == ["text", "text", "number", "date"]
    assert result["rows"][0] == {"amount": "1.234567890123456789", "id": "9007199254740992", "total": 2.5, "when": "2026-01-02"}
    assert result["rows"][1]["id"] == "3"
    with pytest.raises(ConnectorError, match="AS"):
        format_result([("same", 0), ("same", 0)], [], ["TEXT", "TEXT"], 10, 0)


def test_result_limit_and_byte_cap():
    result = format_result([("value", 0)], [(1,), (2,), (3,)], ["INTEGER"], 2, 10)
    assert result["truncated"] and result["rowCount"] == 2 and result["offset"] == 10
    with pytest.raises(ConnectorError) as error:
        format_result([("text", 0)], [("a" * (8 * 1024 * 1024),)], ["TEXT"], 1, 0)
    assert error.value.code == "RESULT_TOO_LARGE"


def test_authentication_matches_node_and_rejects_non_ascii(monkeypatch):
    key = bytes(range(32))
    monkeypatch.setenv("DATA_CONNECTION_ENCRYPTION_KEY", base64.b64encode(key).decode())
    expected = hmac.new(key, b"dsh-data-connections-service-v1", hashlib.sha256).hexdigest()
    assert internal_token() == expected
    authorize(expected)
    for value in (None, "", "你好", "0" * 64, "f" * 1000):
        with pytest.raises(ConnectorError) as error:
            authorize(value)
        assert error.value.code == "UNAUTHORIZED"


def test_cancel_before_registration_and_cancel_while_connecting():
    registry = Registry()
    registry.cancel("early")
    state = registry.begin("early", 30)
    with pytest.raises(ConnectorError) as error:
        state.guard()
    assert error.value.code == "CONNECTION_CANCELLED"
    called = threading.Event()
    state.bind_cancel(called.set)
    assert called.wait(1)
    registry.finish(state)
    assert not registry.active


def test_registry_bounded_duplicate_and_late_connection_cleanup():
    registry = Registry(capacity=1)
    state = registry.begin("a", 30)
    for key, code in (("a", "OPERATION_EXISTS"), ("b", "CONNECTOR_BUSY")):
        with pytest.raises(ConnectorError) as error:
            registry.begin(key, 30)
        assert error.value.code == code
    class Engine:
        closed = False
        disposed = False
        def raw_connection(self):
            state.request_cancel()
            return self
        def close(self): self.closed = True
        def dispose(self): self.disposed = True
    engine = Engine()
    with pytest.raises(ConnectorError):
        run({"provider": "builtin-postgres", "operation": "test"}, state, lambda *_: engine)
    assert engine.closed and engine.disposed


def test_postgres_cancel_calls_driver_and_waits_for_statement_end():
    state = Operation("postgres")
    class Cursor:
        description = [("total", 23)]
        def __enter__(self): return self
        def __exit__(self, *_): pass
        def execute(self, *_):
            state.request_cancel()
            assert connection.stopped.wait(1)
        def fetchmany(self, _): pytest.fail("cancelled query must not return rows")
    class Connection:
        stopped = threading.Event()
        def cursor(self): return Cursor()
        def cancel_safe(self, timeout): self.stopped.set()
    connection = Connection()
    with pytest.raises(ConnectorError) as error:
        Session(connection, "builtin-postgres", state).execute("SELECT 1")
    assert error.value.code == "CONNECTION_CANCELLED"


def test_snowflake_cancel_during_submission_uses_query_id_and_observes_stop():
    state = Operation("snowflake")
    class Cursor:
        sfqid = "01234567-0123-0123-0123-0123456789ab"
        def __enter__(self): return self
        def __exit__(self, *_): pass
        def execute_async(self, *_): state.request_cancel()
        def execute(self, sql, params, timeout):
            assert sql == "SELECT SYSTEM$CANCEL_QUERY(%s)" and params == (self.sfqid,)
            connection.stopped = True
    class Connection:
        stopped = False
        checked = False
        def cursor(self): return Cursor()
        def get_query_status(self, _): self.checked = True; return "STOPPED" if self.stopped else "RUNNING"
        def is_still_running(self, status): return status == "RUNNING"
    connection = Connection()
    with pytest.raises(ConnectorError) as error:
        Session(connection, "snowflake", state).execute("SELECT 1")
    assert error.value.code == "CONNECTION_CANCELLED" and connection.checked and connection.stopped


def test_snowflake_failed_cancel_is_not_claimed_completed():
    state = Operation("snowflake-failed")
    class Cursor:
        sfqid = "query-id"
        def __enter__(self): return self
        def __exit__(self, *_): pass
        def execute_async(self, *_): state.request_cancel()
        def execute(self, *_args, **_kwargs): raise RuntimeError("remote-secret")
    class Connection:
        def cursor(self): return Cursor()
    with pytest.raises(ConnectorError) as error:
        Session(Connection(), "snowflake", state).execute("SELECT 1")
    assert error.value.code == "CANCEL_UNCONFIRMED" and "remote-secret" not in error.value.message


def test_catalog_shape():
    result = assemble_catalog("DB", {"schemas": [{"SCHEMA_NAME": "PUBLIC"}], "tables": [{"TABLE_SCHEMA": "PUBLIC", "TABLE_NAME": "T", "TABLE_TYPE": "BASE TABLE"}], "columns": [{"TABLE_SCHEMA": "PUBLIC", "TABLE_NAME": "T", "COLUMN_NAME": "ID", "DATA_TYPE": "NUMBER", "IS_NULLABLE": "NO", "ORDINAL_POSITION": 1}]})
    assert result["tableCount"] == result["columnCount"] == 1
    assert result["schemas"][0]["tables"][0]["columns"][0]["nullable"] is False


@pytest.mark.parametrize("description", ["客户的唯一标识\n保留原始说明", None, "", "   "])
def test_catalog_imports_only_existing_column_descriptions(description):
    result = assemble_catalog("DB", {"schemas": [{"SCHEMA_NAME": "PUBLIC"}], "tables": [{"TABLE_SCHEMA": "PUBLIC", "TABLE_NAME": "T", "TABLE_TYPE": "BASE TABLE"}], "columns": [{"TABLE_SCHEMA": "PUBLIC", "TABLE_NAME": "T", "COLUMN_NAME": "ID", "DATA_TYPE": "NUMBER", "IS_NULLABLE": "NO", "ORDINAL_POSITION": 1, "DESCRIPTION": description}]})
    column = result["schemas"][0]["tables"][0]["columns"][0]
    if description and description.strip():
        assert column["description"] == description
    else:
        assert "description" not in column


def test_builtin_engine_ignores_request_host_and_enforces_readonly(monkeypatch):
    import dsh_connector.connectors as module
    captured = {}
    monkeypatch.setenv("DATA_DATABASE_URL", "postgresql://platform:server-secret@127.0.0.1:55433/chinook")
    def create(url, **options):
        captured.update(url=url, options=options)
        return object()
    monkeypatch.setattr(module, "create_engine", create)
    module.make_engine("builtin-postgres", {"host": "attacker.example"}, {"password": "untrusted"}, 60)
    assert captured["url"].host == "127.0.0.1" and captured["url"].password == "server-secret"
    assert captured["url"].drivername == "postgresql+psycopg"
    options = captured["options"]["connect_args"]["options"]
    assert "default_transaction_read_only=on" in options and "search_path=pg_catalog" in options and "statement_timeout=60000" in options


def test_snowflake_engine_uses_sqlalchemy_and_private_key_memory(monkeypatch):
    import dsh_connector.connectors as module
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.BestAvailableEncryption(b"key-passphrase")).decode()
    captured = {}
    def create(url, **options):
        captured.update(url=url, options=options)
        return object()
    monkeypatch.setattr(module, "create_engine", create)
    module.make_engine("snowflake", {"account": "org-account", "username": "user", "database": "DB", "schema": "PUBLIC", "authType": "keypair"}, {"privateKey": pem, "passphrase": "key-passphrase"}, 60)
    arguments = captured["options"]["connect_args"]
    assert arguments["authenticator"] == "SNOWFLAKE_JWT" and isinstance(arguments["private_key"], bytes)
    assert "private_key" not in str(captured["url"]) and "passphrase" not in arguments
    assert arguments["session_parameters"]["STATEMENT_TIMEOUT_IN_SECONDS"] == 60
    assert captured["options"]["hide_parameters"] is True


def test_http_health_auth_safe_errors_and_success(monkeypatch):
    import dsh_connector.app as module
    monkeypatch.setenv("DATA_CONNECTION_ENCRYPTION_KEY", base64.b64encode(bytes(range(32))).decode())
    client = TestClient(module.app, raise_server_exceptions=False)
    assert client.get("/health").json() == {"ok": True, "engine": "python-sqlalchemy"}
    assert client.post("/v1/execute", json={}).status_code == 401
    headers = {"x-dsh-connection-service": internal_token()}
    body = {"operationId": "test_http", "provider": "builtin-postgres", "operation": "test"}
    monkeypatch.setattr(module, "run", lambda *_: {"database": "chinook"})
    assert client.post("/v1/execute", json=body, headers=headers).json()["value"]["database"] == "chinook"
    monkeypatch.setattr(module, "run", lambda *_: (_ for _ in ()).throw(RuntimeError("PASSWORD=secret")))
    response = client.post("/v1/execute", json=body, headers=headers)
    assert response.status_code == 502 and "secret" not in response.text
    cancel = client.post("/v1/operations/pending_http/cancel", headers=headers).json()
    assert cancel == {"ok": True, "value": {"cancelRequested": True}}
