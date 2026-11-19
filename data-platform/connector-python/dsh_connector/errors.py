class ConnectorError(Exception):
    def __init__(self, code, message, status=400, details=None):
        self.code, self.message, self.status = code, message, status
        self.details = details or {}
        super().__init__(message)


def require(condition, message="请求参数无效。", code="INVALID_CONNECTION", status=400):
    if not condition:
        raise ConnectorError(code, message, status)


def cancelled():
    return ConnectorError("CONNECTION_CANCELLED", "连接操作已取消。", 499)


def timeout():
    return ConnectorError("CONNECTION_TIMEOUT", "操作超时，请检查网络、计算仓库和查询范围。", 504)


def public_database_error(error, provider, operation):
    # Classify only fixed driver codes. Driver messages can contain SQL and
    # credentials; never serialize them or infer a code from their text.
    if provider in {"postgresql", "builtin-postgres"} and operation in {"query", "preview"}:
        driver = getattr(error, "orig", None) or error
        state = getattr(driver, "sqlstate", None) or getattr(driver, "pgcode", None)
        if state == "0A000":
            return ConnectorError("SQL_EXECUTION_NOT_SUPPORTED", "数据库不支持该 SQL 表达式组合，请改写查询；不要重连或原样重试。", 400)
        if state == "42601":
            return ConnectorError("SQL_EXECUTION_SYNTAX_ERROR", "数据库拒绝了 SQL 语法，请依据当前数据库语法改写查询。", 400)
        if state == "42703":
            return ConnectorError("SQL_COLUMN_NOT_FOUND", "查询字段不存在，请核对真实字段名。", 400)
    return ConnectorError("CONNECTION_FAILED", "连接操作失败，请检查凭据、权限、查询字段和网络设置。", 502)
