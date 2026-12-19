"""Static AST gatekeeper for the safe causal factor DSL."""

from __future__ import annotations

import ast
import re
import unicodedata
from dataclasses import dataclass
from typing import Iterable, Mapping

from ..errors import (
    MISSING_REQUIRED_COLUMNS,
    QUANT_DSL_FORBIDDEN,
    QUANT_DSL_LOOKAHEAD,
    QuantEngineError,
)
from ..schemas import DslExpressionItem

MAX_EXPRESSION_LENGTH = 512
MAX_AST_NODES = 64
MAX_AST_DEPTH = 8
MAX_TS_WINDOW = 504

# Align with V1 LOOKAHEAD_RE and expand with V2 blacklisted future column patterns.
LOOKAHEAD_COL_RE = re.compile(
    r"(?:^|[_\-\s])(future|next|lead|target|forward|label|fwd)(?:$|[_\-\s\d])"
    r"|^(?:fwd_|ret_next|y_label|future_|lead_|next_|target_)"
    r"|t\+\d",
    re.IGNORECASE,
)

_CAMEL_BOUNDARY_1 = re.compile(r"([a-z0-9])([A-Z])")
_CAMEL_BOUNDARY_2 = re.compile(r"([A-Z]+)([A-Z][a-z])")

FORBIDDEN_IDENTIFIERS: frozenset[str] = frozenset(
    {
        "__import__",
        "__builtins__",
        "__class__",
        "__base__",
        "__bases__",
        "__subclasses__",
        "__globals__",
        "__code__",
        "__dict__",
        "eval",
        "exec",
        "compile",
        "open",
        "input",
        "getattr",
        "setattr",
        "delattr",
        "hasattr",
        "globals",
        "locals",
        "vars",
        "dir",
        "type",
        "object",
        "super",
        "breakpoint",
        "os",
        "sys",
        "subprocess",
        "builtins",
        "True",
        "False",
        "None",
    }
)

TS_OPERATORS: frozenset[str] = frozenset(
    {
        "delay",
        "delta",
        "ts_mean",
        "ts_std",
        "ts_min",
        "ts_max",
        "ts_rank",
        "ts_sum",
        "ts_corr",
        "ts_cov",
        "ema",
        "ts_decay_linear",
    }
)

SECTIONAL_OPERATORS: frozenset[str] = frozenset(
    {
        "cs_rank",
        "cs_zscore",
        "cs_demean",
        "winsorize",
        "cs_neutralize",
    }
)

ELEMENTWISE_OPERATORS: frozenset[str] = frozenset(
    {
        "abs",
        "log",
        "sign",
        "sqrt",
        "clip",
        "where",
    }
)

ALL_OPERATORS: frozenset[str] = TS_OPERATORS | SECTIONAL_OPERATORS | ELEMENTWISE_OPERATORS

# Expected positional argument counts (min_args, max_args)
OPERATOR_ARITY: dict[str, tuple[int, int]] = {
    "delay": (2, 2),
    "delta": (2, 2),
    "ts_mean": (2, 2),
    "ts_std": (2, 2),
    "ts_min": (2, 2),
    "ts_max": (2, 2),
    "ts_rank": (2, 2),
    "ts_sum": (2, 2),
    "ts_corr": (3, 3),
    "ts_cov": (3, 3),
    "ema": (2, 2),
    "ts_decay_linear": (2, 2),
    "cs_rank": (1, 1),
    "cs_zscore": (1, 1),
    "cs_demean": (1, 1),
    "winsorize": (1, 2),
    "cs_neutralize": (1, 2),
    "abs": (1, 1),
    "log": (1, 1),
    "sign": (1, 1),
    "sqrt": (1, 1),
    "clip": (3, 3),
    "where": (3, 3),
}

ALLOWED_BINOPS = (ast.Add, ast.Sub, ast.Mult, ast.Div)
ALLOWED_UNARYOPS = (ast.USub, ast.UAdd)
ALLOWED_CMPOPS = (ast.Lt, ast.LtE, ast.Gt, ast.GtE, ast.Eq, ast.NotEq)


def is_lookahead_column(name: str) -> bool:
    """Return True if column name matches blacklisted future/label patterns (including camelCase/PascalCase)."""
    normalized = unicodedata.normalize("NFKC", str(name or "")).strip()
    if not normalized:
        return False
    snake = _CAMEL_BOUNDARY_2.sub(r"\1_\2", normalized)
    snake = _CAMEL_BOUNDARY_1.sub(r"\1_\2", snake)
    return bool(LOOKAHEAD_COL_RE.search(normalized) or LOOKAHEAD_COL_RE.search(snake))


@dataclass(frozen=True)
class ParsedDslExpression:
    name: str
    expression: str
    tree: ast.expr
    referenced_columns: tuple[str, ...]
    group_columns: tuple[str, ...]
    operators_used: tuple[str, ...]
    node_count: int
    max_depth: int
    max_window: int

    def to_summary(self) -> dict[str, object]:
        return {
            "name": self.name,
            "expression": self.expression,
            "referencedColumns": list(self.referenced_columns),
            "groupColumns": list(self.group_columns),
            "operatorsUsed": list(self.operators_used),
            "nodeCount": self.node_count,
            "maxDepth": self.max_depth,
            "maxWindow": self.max_window,
        }


def _count_nodes_and_depth(node: ast.AST, depth: int = 1) -> tuple[int, int]:
    """Count meaningful AST expression nodes and compute max nesting depth."""
    if isinstance(node, ast.Call):
        total = 1
        max_d = depth
        for arg in node.args:
            c, d = _count_nodes_and_depth(arg, depth + 1)
            total += c
            if d > max_d:
                max_d = d
        for kw in node.keywords:
            c, d = _count_nodes_and_depth(kw.value, depth + 1)
            total += c + 1
            if d > max_d:
                max_d = d
        # If func is a complex expression (e.g. attribute chain), count its subtree too so huge payloads fail fast.
        if not isinstance(node.func, ast.Name):
            c, d = _count_nodes_and_depth(node.func, depth + 1)
            total += c
            if d > max_d:
                max_d = d
        return total, max_d

    total = 1
    max_d = depth
    for child in ast.iter_child_nodes(node):
        if isinstance(child, (ast.expr_context, ast.operator, ast.unaryop, ast.cmpop)):
            continue
        c, d = _count_nodes_and_depth(child, depth + 1)
        total += c
        if d > max_d:
            max_d = d
    return total, max_d


def _extract_ts_int_literal(node: ast.expr, op_name: str, *, allow_zero: bool) -> int:
    """Strictly validate lag/window literal for causal time-series operators."""
    # Any unary negative, binary arithmetic (e.g. 1-2, -(1)), or negative constant is lookahead/disallowed.
    if isinstance(node, ast.UnaryOp):
        if isinstance(node.op, ast.USub):
            raise QuantEngineError(
                QUANT_DSL_LOOKAHEAD,
                f"算子 {op_name} 禁止负滞后/负窗口或一元负号表达式。",
                {"operator": op_name},
            )
        raise QuantEngineError(
            QUANT_DSL_LOOKAHEAD if op_name in {"delay", "delta"} else QUANT_DSL_FORBIDDEN,
            f"算子 {op_name} 的窗口/滞后参数必须是纯整数字面量。",
            {"operator": op_name},
        )

    if isinstance(node, ast.BinOp):
        raise QuantEngineError(
            QUANT_DSL_LOOKAHEAD,
            f"算子 {op_name} 的窗口/滞后参数禁止算术表达式（防止构造负位移）。",
            {"operator": op_name},
        )

    if not isinstance(node, ast.Constant) or type(node.value) is not int:
        code = QUANT_DSL_LOOKAHEAD if op_name in {"delay", "delta"} else QUANT_DSL_FORBIDDEN
        raise QuantEngineError(
            code,
            f"算子 {op_name} 的窗口/滞后参数仅允许非 bool 整数字面量。",
            {"operator": op_name},
        )

    val = node.value
    if val < 0:
        raise QuantEngineError(
            QUANT_DSL_LOOKAHEAD,
            f"算子 {op_name} 检测到负滞后/负窗口 ({val})，禁止未来位移。",
            {"operator": op_name, "value": val},
        )
    if not allow_zero and val == 0:
        raise QuantEngineError(
            QUANT_DSL_FORBIDDEN,
            f"算子 {op_name} 的窗口参数必须 >= 1。",
            {"operator": op_name, "value": val},
        )
    if val > MAX_TS_WINDOW:
        raise QuantEngineError(
            QUANT_DSL_FORBIDDEN,
            f"算子 {op_name} 的窗口参数 ({val}) 超过上限 {MAX_TS_WINDOW}。",
            {"operator": op_name, "value": val, "maxWindow": MAX_TS_WINDOW},
        )
    return val


def _extract_positive_number_literal(node: ast.expr, op_name: str, *, max_val: float = 50.0) -> float:
    if not isinstance(node, ast.Constant) or type(node.value) not in (int, float):
        raise QuantEngineError(
            QUANT_DSL_FORBIDDEN,
            f"算子 {op_name} 的阈值参数必须为正数值常量。",
            {"operator": op_name},
        )
    val = float(node.value)
    if not (0.0 < val <= max_val):
        raise QuantEngineError(
            QUANT_DSL_FORBIDDEN,
            f"算子 {op_name} 的阈值参数 ({val}) 必须在 (0, {max_val}] 范围内。",
            {"operator": op_name, "value": val},
        )
    return val


def _check_identifier(ident: str) -> None:
    if ident.startswith("__") or ident in FORBIDDEN_IDENTIFIERS:
        raise QuantEngineError(
            QUANT_DSL_FORBIDDEN,
            f'禁止引用非法或保留标识符 "{ident}"。',
            {"identifier": ident},
        )
    if is_lookahead_column(ident):
        raise QuantEngineError(
            QUANT_DSL_LOOKAHEAD,
            f'禁止引用疑似未来函数列名 "{ident}"。',
            {"column": ident},
        )


def parse_dsl_expression(
    expression: str,
    *,
    name: str = "",
    available_columns: Iterable[str] | None = None,
) -> ParsedDslExpression:
    """Parse and statically audit a single DSL expression."""
    if not isinstance(expression, str) or not expression.strip():
        raise QuantEngineError(QUANT_DSL_FORBIDDEN, "因子 DSL 表达式不能为空。")
    expr_str = expression.strip()
    if len(expr_str) > MAX_EXPRESSION_LENGTH:
        raise QuantEngineError(
            QUANT_DSL_FORBIDDEN,
            f"因子 DSL 表达式长度超过上限 {MAX_EXPRESSION_LENGTH} 字符。",
            {"length": len(expr_str), "maxLength": MAX_EXPRESSION_LENGTH},
        )

    try:
        parsed = ast.parse(expr_str, mode="eval")
    except SyntaxError as exc:
        raise QuantEngineError(
            QUANT_DSL_FORBIDDEN,
            f"因子 DSL 语法无效：{exc.msg}",
            {"expression": expr_str},
        ) from None

    root = parsed.body
    node_count, max_depth = _count_nodes_and_depth(root, depth=1)
    if node_count > MAX_AST_NODES:
        raise QuantEngineError(
            QUANT_DSL_FORBIDDEN,
            f"因子 DSL AST 节点数 ({node_count}) 超过安全上限 {MAX_AST_NODES}。",
            {"nodeCount": node_count, "maxNodes": MAX_AST_NODES},
        )
    if max_depth > MAX_AST_DEPTH:
        raise QuantEngineError(
            QUANT_DSL_FORBIDDEN,
            f"因子 DSL 嵌套深度 ({max_depth}) 超过安全上限 {MAX_AST_DEPTH}。",
            {"maxDepth": max_depth, "limit": MAX_AST_DEPTH},
        )

    referenced: list[str] = []
    group_cols: list[str] = []
    operators_used: list[str] = []
    max_window = 0

    def visit(node: ast.AST, *, allow_compare: bool = False) -> None:
        nonlocal max_window

        if isinstance(node, ast.Constant):
            # Disallow bool, str, bytes, None, complex, ellipsis
            if type(node.value) not in (int, float):
                raise QuantEngineError(
                    QUANT_DSL_FORBIDDEN,
                    f"因子 DSL 仅允许数值常量，禁止 {type(node.value).__name__} 字面量。",
                )
            return

        if isinstance(node, ast.Name):
            _check_identifier(node.id)
            if node.id not in referenced:
                referenced.append(node.id)
            return

        if isinstance(node, ast.UnaryOp):
            if not isinstance(node.op, ALLOWED_UNARYOPS):
                raise QuantEngineError(QUANT_DSL_FORBIDDEN, f"禁止使用一元运算符 {type(node.op).__name__}。")
            visit(node.operand)
            return

        if isinstance(node, ast.BinOp):
            if not isinstance(node.op, ALLOWED_BINOPS):
                raise QuantEngineError(QUANT_DSL_FORBIDDEN, f"禁止使用二元运算符 {type(node.op).__name__}。")
            visit(node.left)
            visit(node.right)
            return

        if isinstance(node, ast.Compare):
            if not allow_compare or len(node.ops) != 1 or len(node.comparators) != 1:
                raise QuantEngineError(QUANT_DSL_FORBIDDEN, "比较表达式仅允许作为 where() 的单条件第一参数。")
            if not isinstance(node.ops[0], ALLOWED_CMPOPS):
                raise QuantEngineError(QUANT_DSL_FORBIDDEN, f"禁止使用比较运算符 {type(node.ops[0]).__name__}。")
            visit(node.left)
            visit(node.comparators[0])
            return

        if isinstance(node, ast.Call):
            if node.keywords:
                raise QuantEngineError(QUANT_DSL_FORBIDDEN, "因子 DSL 算子仅支持位置参数，禁止关键字参数。")
            if not isinstance(node.func, ast.Name):
                raise QuantEngineError(QUANT_DSL_FORBIDDEN, "禁止动态调用或属性方法调用。")
            fn = node.func.id
            if fn not in ALL_OPERATORS:
                raise QuantEngineError(
                    QUANT_DSL_FORBIDDEN,
                    f'禁止调用未列入白名单的算子/函数 "{fn}"。',
                    {"operator": fn},
                )
            min_args, max_args = OPERATOR_ARITY[fn]
            if not (min_args <= len(node.args) <= max_args):
                raise QuantEngineError(
                    QUANT_DSL_FORBIDDEN,
                    f"算子 {fn} 参数个数错误：期望 {min_args}~{max_args} 个，实际 {len(node.args)} 个。",
                    {"operator": fn, "argc": len(node.args)},
                )
            if fn not in operators_used:
                operators_used.append(fn)

            if fn == "delay":
                visit(node.args[0])
                lag = _extract_ts_int_literal(node.args[1], fn, allow_zero=True)
                if lag > max_window:
                    max_window = lag
                return

            if fn in {"delta", "ts_mean", "ts_std", "ts_min", "ts_max", "ts_rank", "ts_sum", "ema", "ts_decay_linear"}:
                visit(node.args[0])
                w = _extract_ts_int_literal(node.args[1], fn, allow_zero=False)
                if w > max_window:
                    max_window = w
                return

            if fn in {"ts_corr", "ts_cov"}:
                visit(node.args[0])
                visit(node.args[1])
                w = _extract_ts_int_literal(node.args[2], fn, allow_zero=False)
                if w > max_window:
                    max_window = w
                return

            if fn == "winsorize":
                visit(node.args[0])
                if len(node.args) == 2:
                    _extract_positive_number_literal(node.args[1], fn)
                return

            if fn == "cs_neutralize":
                visit(node.args[0])
                if len(node.args) == 2:
                    grp_node = node.args[1]
                    if not isinstance(grp_node, ast.Name):
                        raise QuantEngineError(
                            QUANT_DSL_FORBIDDEN,
                            "cs_neutralize 的第二个参数必须是分组列名标识符。",
                            {"operator": fn},
                        )
                    _check_identifier(grp_node.id)
                    if grp_node.id not in referenced:
                        referenced.append(grp_node.id)
                    if grp_node.id not in group_cols:
                        group_cols.append(grp_node.id)
                return

            if fn == "where":
                visit(node.args[0], allow_compare=True)
                visit(node.args[1])
                visit(node.args[2])
                return

            if fn == "clip":
                visit(node.args[0])
                visit(node.args[1])
                visit(node.args[2])
                if (
                    isinstance(node.args[1], ast.Constant)
                    and isinstance(node.args[2], ast.Constant)
                    and type(node.args[1].value) in (int, float)
                    and type(node.args[2].value) in (int, float)
                    and float(node.args[1].value) > float(node.args[2].value)
                ):
                    raise QuantEngineError(QUANT_DSL_FORBIDDEN, "clip(x, lo, hi) 要求 lo <= hi。")
                return

            for arg in node.args:
                visit(arg)
            return

        raise QuantEngineError(
            QUANT_DSL_FORBIDDEN,
            f"因子 DSL 禁止使用语法节点 {type(node).__name__}。",
            {"nodeType": type(node).__name__},
        )

    visit(root)

    if available_columns is not None:
        avail_set = set(available_columns)
        missing = [c for c in referenced if c not in avail_set]
        if missing:
            raise QuantEngineError(
                MISSING_REQUIRED_COLUMNS,
                f"因子 DSL 引用了不存在的列：{', '.join(missing)}。",
                {"missingColumns": missing, "availableColumns": sorted(avail_set)},
            )

    return ParsedDslExpression(
        name=name,
        expression=expr_str,
        tree=root,
        referenced_columns=tuple(referenced),
        group_columns=tuple(group_cols),
        operators_used=tuple(operators_used),
        node_count=node_count,
        max_depth=max_depth,
        max_window=max_window,
    )


def validate_dsl_expressions(
    expressions: Iterable[Mapping[str, str] | DslExpressionItem | ParsedDslExpression],
    available_columns: Iterable[str] | None = None,
) -> list[ParsedDslExpression]:
    """Validate a list of named DSL expressions in order (later expressions may reference earlier ones)."""
    avail: set[str] | None = set(available_columns) if available_columns is not None else None
    parsed_list: list[ParsedDslExpression] = []
    seen_names: set[str] = set()

    for item in expressions:
        if isinstance(item, ParsedDslExpression):
            name = item.name
            expr_str = item.expression
        elif isinstance(item, DslExpressionItem):
            name = item.name
            expr_str = item.expression
        else:
            name = str(item.get("name", "")).strip()
            expr_str = str(item.get("expression", ""))

        if not name or not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", name):
            raise QuantEngineError(
                QUANT_DSL_FORBIDDEN,
                f'自定义因子名 "{name}" 无效。',
                {"name": name},
            )
        if is_lookahead_column(name):
            raise QuantEngineError(
                QUANT_DSL_LOOKAHEAD,
                f'自定义因子名 "{name}" 命中未来函数命名黑名单。',
                {"name": name},
            )
        if name in seen_names:
            raise QuantEngineError(
                QUANT_DSL_FORBIDDEN,
                f'存在重复的自定义因子名 "{name}"。',
                {"name": name},
            )
        seen_names.add(name)

        parsed = parse_dsl_expression(expr_str, name=name, available_columns=avail)
        parsed_list.append(parsed)
        if avail is not None:
            avail.add(name)

    return parsed_list
