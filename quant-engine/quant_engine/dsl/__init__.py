"""Safe AST-gated causal factor DSL parser and vectorized Polars evaluator."""

from .operators import evaluate_dsl_expressions
from .parser import (
    ELEMENTWISE_OPERATORS,
    MAX_AST_DEPTH,
    MAX_AST_NODES,
    MAX_TS_WINDOW,
    SECTIONAL_OPERATORS,
    TS_OPERATORS,
    ParsedDslExpression,
    is_lookahead_column,
    parse_dsl_expression,
    validate_dsl_expressions,
)

__all__ = [
    "ELEMENTWISE_OPERATORS",
    "MAX_AST_DEPTH",
    "MAX_AST_NODES",
    "MAX_TS_WINDOW",
    "SECTIONAL_OPERATORS",
    "TS_OPERATORS",
    "ParsedDslExpression",
    "evaluate_dsl_expressions",
    "is_lookahead_column",
    "parse_dsl_expression",
    "validate_dsl_expressions",
]
