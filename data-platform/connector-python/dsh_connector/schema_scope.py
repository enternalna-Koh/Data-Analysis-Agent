"""Explicit external PostgreSQL schema grants; missing grants preserve legacy scope."""
import re

from .errors import require


def postgres_allowed_schemas(config):
    def valid_name(value):
        require(isinstance(value, str) and 0 < len(value) <= 255 and value == value.strip()
                and not any(ord(c) < 32 or ord(c) == 127 for c in value), '业务 Schema 名称无效。')
        require(not re.match(r'^(pg_|catalog$|information_schema$)', value, re.I), '只能授权业务 Schema。')
        return value

    default = valid_name(config.get('schema'))
    if 'allowedSchemas' not in config:
        return [default]
    schemas = config['allowedSchemas']
    require(isinstance(schemas, list) and 1 <= len(schemas) <= 16, '允许访问的 Schema 必须为 1–16 项明确名称。')
    schemas = [valid_name(name) for name in schemas]
    require(len(set(schemas)) == len(schemas), '允许访问的 Schema 不能重复。')
    require(default in schemas, '默认 Schema 必须包含在允许访问的 Schema 中。')
    return schemas
