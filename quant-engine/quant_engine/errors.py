"""Standard error codes and exception classes aligned 1:1 with analysis-contracts/quant-v2.mjs."""

from __future__ import annotations

from typing import Any

# V1 standard error codes
INVALID_QUANT_PARAMS = "INVALID_QUANT_PARAMS"
INVALID_QUANT_FILE = "INVALID_QUANT_FILE"
MISSING_REQUIRED_COLUMNS = "MISSING_REQUIRED_COLUMNS"
INSUFFICIENT_OBSERVATIONS = "INSUFFICIENT_OBSERVATIONS"
LOOKAHEAD_SUSPECTED = "LOOKAHEAD_SUSPECTED"
PRICE_BASIS_MISMATCH = "PRICE_BASIS_MISMATCH"
QUANT_INTRADAY_UNSUPPORTED = "QUANT_INTRADAY_UNSUPPORTED"
QUANT_PORTFOLIO_GAP = "QUANT_PORTFOLIO_GAP"
QUANT_MATRIX_VALUE_KIND_REQUIRED = "QUANT_MATRIX_VALUE_KIND_REQUIRED"
UNSUPPORTED_QUANT_SCHEMA = "UNSUPPORTED_QUANT_SCHEMA"

# V2 standard error codes (100% aligned with analysis-contracts/quant-v2.mjs)
QUANT_DSL_FORBIDDEN = "QUANT_DSL_FORBIDDEN"
QUANT_DSL_LOOKAHEAD = "QUANT_DSL_LOOKAHEAD"
QUANT_LAKE_UNAVAILABLE = "QUANT_LAKE_UNAVAILABLE"
QUANT_UNIVERSE_EMPTY = "QUANT_UNIVERSE_EMPTY"
QUANT_PIT_VIOLATION = "QUANT_PIT_VIOLATION"
QUANT_ENGINE_UNAVAILABLE = "QUANT_ENGINE_UNAVAILABLE"
QUANT_JOB_NOT_FOUND = "QUANT_JOB_NOT_FOUND"
QUANT_CRITIC_REJECTED = "QUANT_CRITIC_REJECTED"
QUANT_INFEASIBLE_CONSTRAINTS = "QUANT_INFEASIBLE_CONSTRAINTS"

# Internal / auth / job resource boundary error codes
UNAUTHORIZED = "UNAUTHORIZED"
QUANT_JOB_CANCELLED = "QUANT_JOB_CANCELLED"
QUANT_JOB_QUEUE_FULL = "QUANT_JOB_QUEUE_FULL"
QUANT_JOB_TIMEOUT = "QUANT_JOB_TIMEOUT"
QUANT_JOB_MEMORY_EXCEEDED = "QUANT_JOB_MEMORY_EXCEEDED"

ALL_ERROR_CODES: frozenset[str] = frozenset(
    {
        INVALID_QUANT_PARAMS,
        INVALID_QUANT_FILE,
        MISSING_REQUIRED_COLUMNS,
        INSUFFICIENT_OBSERVATIONS,
        LOOKAHEAD_SUSPECTED,
        PRICE_BASIS_MISMATCH,
        QUANT_INTRADAY_UNSUPPORTED,
        QUANT_PORTFOLIO_GAP,
        QUANT_MATRIX_VALUE_KIND_REQUIRED,
        UNSUPPORTED_QUANT_SCHEMA,
        QUANT_DSL_FORBIDDEN,
        QUANT_DSL_LOOKAHEAD,
        QUANT_LAKE_UNAVAILABLE,
        QUANT_UNIVERSE_EMPTY,
        QUANT_PIT_VIOLATION,
        QUANT_ENGINE_UNAVAILABLE,
        QUANT_JOB_NOT_FOUND,
        QUANT_CRITIC_REJECTED,
        QUANT_INFEASIBLE_CONSTRAINTS,
        UNAUTHORIZED,
        QUANT_JOB_CANCELLED,
        QUANT_JOB_QUEUE_FULL,
        QUANT_JOB_TIMEOUT,
        QUANT_JOB_MEMORY_EXCEEDED,
    }
)


class QuantEngineError(Exception):
    """Deterministic domain error with structured error code and HTTP status."""

    def __init__(
        self,
        code: str,
        message: str,
        details: dict[str, Any] | None = None,
        status_code: int = 400,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.details: dict[str, Any] = dict(details) if details is not None else {}
        self.status_code = int(status_code)

    def to_dict(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "message": self.message,
            "details": self.details,
        }

    def to_response_body(self) -> dict[str, Any]:
        return {
            "ok": False,
            "error": self.to_dict(),
        }


def require(
    condition: bool,
    code: str,
    message: str,
    details: dict[str, Any] | None = None,
    status_code: int = 400,
) -> None:
    """Assert a domain invariant or raise QuantEngineError."""
    if not condition:
        raise QuantEngineError(code=code, message=message, details=details, status_code=status_code)
