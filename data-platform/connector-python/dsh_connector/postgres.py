"""External PostgreSQL adapter. No arbitrary DSN/options or caller search_path."""
import ipaddress
import re

from sqlalchemy import create_engine
from sqlalchemy.engine import URL
from sqlalchemy.pool import NullPool

from .errors import require
from .schema_scope import postgres_allowed_schemas


def make_postgres_engine(config, credentials, timeout_seconds):
    require(set(config) <= {'host', 'port', 'database', 'schema', 'allowedSchemas', 'username', 'authType', 'sslMode', 'fileImportEnabled', 'allowedImportSchemas', 'databaseCreationEnabled'}, '连接参数无效。')
    # Import grants are stored connection metadata, never permission for this
    # SELECT-only engine to write. The dedicated Node importer owns writes.
    for flag in ('fileImportEnabled', 'databaseCreationEnabled'):
        require(flag not in config or type(config[flag]) is bool, '连接参数无效。')
    for name in ('host', 'database', 'schema', 'username'):
        value = config.get(name)
        require(isinstance(value, str) and 0 < len(value) <= 255 and not any(ord(c) < 32 for c in value), '连接参数无效。')
    host = config['host']
    try:
        address = ipaddress.ip_address(host)
        require(not address.is_link_local and not address.is_multicast and not address.is_unspecified, '不支持此数据库地址。')
    except ValueError:
        require(bool(re.fullmatch(r'[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?', host)), '数据库主机无效。')
    port = config.get('port', 5432)
    require(type(port) is int and 1 <= port <= 65535, '数据库端口无效。')
    postgres_allowed_schemas(config)
    require(config.get('authType') == 'password' and isinstance(credentials.get('password'), str) and bool(credentials['password']), '需要数据库密码。', 'CREDENTIALS_REQUIRED')
    sslmode = config.get('sslMode', 'verify-full')
    require(sslmode in ('verify-full', 'require', 'disable'), 'TLS 模式无效。')
    url = URL.create('postgresql+psycopg', username=config['username'], password=credentials['password'], host=host, port=port, database=config['database'])
    return create_engine(url, poolclass=NullPool, echo=False, hide_parameters=True, connect_args={
        'sslmode': sslmode, 'connect_timeout': 10,
        'application_name': 'DSH_READ_ONLY',
        'options': f'-c default_transaction_read_only=on -c statement_timeout={timeout_seconds * 1000} -c lock_timeout=5000 -c search_path=pg_catalog',
    })


def postgres_catalog(session, config):
    # These internal metadata reads are not exposed to arbitrary user SQL.
    schemas = postgres_allowed_schemas(config)
    rows = {'schemas': session.rows('SELECT schema_name FROM information_schema.schemata WHERE schema_name=ANY(%s) ORDER BY schema_name', (schemas,))}
    rows['tables'] = session.rows('SELECT table_schema,table_name,table_type FROM information_schema.tables WHERE table_schema=ANY(%s) ORDER BY table_schema,table_name LIMIT 10001', (schemas,))
    rows['columns'] = session.rows('''SELECT c.table_schema,c.table_name,c.column_name,c.data_type,c.is_nullable,c.ordinal_position,
        pg_catalog.col_description(t.oid,c.ordinal_position) AS description
        FROM information_schema.columns c
        JOIN pg_catalog.pg_namespace n ON n.nspname=c.table_schema
        JOIN pg_catalog.pg_class t ON t.relnamespace=n.oid AND t.relname=c.table_name
        WHERE c.table_schema=ANY(%s) ORDER BY c.table_schema,c.table_name,c.ordinal_position LIMIT 100001''', (schemas,), 100001)
    require(len(rows['tables']) <= 10000 and len(rows['columns']) <= 100000, '结构扫描超过上限。', 'METADATA_LIMIT_EXCEEDED', 422)
    return rows
