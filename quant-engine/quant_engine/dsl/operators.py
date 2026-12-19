"""Vectorized causal Polars evaluator for parsed factor DSL expressions."""

from __future__ import annotations

import ast
from typing import Iterable, Mapping

import polars as pl

from ..errors import MISSING_REQUIRED_COLUMNS, QUANT_DSL_FORBIDDEN, QuantEngineError
from ..schemas import DslExpressionItem
from .parser import ParsedDslExpression, validate_dsl_expressions

_TMP_PREFIX = "__dsl_tmp_"


def _clean_float(expr: pl.Expr) -> pl.Expr:
    """Cast to Float64 and convert NaN / +inf / -inf to null so cross-sections are never polluted."""
    casted = expr.cast(pl.Float64)
    return pl.when(casted.is_nan() | casted.is_infinite()).then(pl.lit(None, dtype=pl.Float64)).otherwise(casted)


def _safe_div(num: pl.Expr, den: pl.Expr) -> pl.Expr:
    res = pl.when(den.is_null() | (den == 0.0)).then(pl.lit(None, dtype=pl.Float64)).otherwise(num / den)
    return _clean_float(res)


class _StagedPolarsCompiler:
    """Compiles an AST into staged Polars column materializations to avoid cross-partition window nesting."""

    def __init__(
        self,
        df: pl.DataFrame,
        *,
        date_col: str,
        symbol_col: str | None,
        group_col: str | None,
    ) -> None:
        self.df = df
        self.date_col = date_col
        self.symbol_col = symbol_col
        self.group_col = group_col
        self._tmp_counter = 0
        self._tmp_cols: list[str] = []

    def _materialize(self, expr: pl.Expr) -> pl.Expr:
        col_name = f"{_TMP_PREFIX}{self._tmp_counter}"
        self._tmp_counter += 1
        self._tmp_cols.append(col_name)
        self.df = self.df.with_columns(_clean_float(expr).alias(col_name))
        return pl.col(col_name)

    def _over_symbol(self, expr: pl.Expr) -> pl.Expr:
        if self.symbol_col is not None:
            return expr.over(self.symbol_col)
        return expr

    def _eval_compare(self, node: ast.Compare) -> pl.Expr:
        left = self._eval_expr(node.left)
        right = self._eval_expr(node.comparators[0])
        op = node.ops[0]
        if isinstance(op, ast.Lt):
            return left < right
        if isinstance(op, ast.LtE):
            return left <= right
        if isinstance(op, ast.Gt):
            return left > right
        if isinstance(op, ast.GtE):
            return left >= right
        if isinstance(op, ast.Eq):
            return left == right
        if isinstance(op, ast.NotEq):
            return left != right
        raise QuantEngineError(QUANT_DSL_FORBIDDEN, f"不支持的比较运算符 {type(op).__name__}。")

    def _eval_expr(self, node: ast.expr) -> pl.Expr:
        if isinstance(node, ast.Constant):
            return pl.lit(float(node.value), dtype=pl.Float64)

        if isinstance(node, ast.Name):
            if node.id not in self.df.columns:
                raise QuantEngineError(
                    MISSING_REQUIRED_COLUMNS,
                    f'表达式引用的列 "{node.id}" 不存在。',
                    {"column": node.id},
                )
            return _clean_float(pl.col(node.id))

        if isinstance(node, ast.UnaryOp):
            operand = self._eval_expr(node.operand)
            if isinstance(node.op, ast.USub):
                return _clean_float(-operand)
            return _clean_float(operand)

        if isinstance(node, ast.BinOp):
            left = self._eval_expr(node.left)
            right = self._eval_expr(node.right)
            if isinstance(node.op, ast.Add):
                return _clean_float(left + right)
            if isinstance(node.op, ast.Sub):
                return _clean_float(left - right)
            if isinstance(node.op, ast.Mult):
                return _clean_float(left * right)
            if isinstance(node.op, ast.Div):
                return _safe_div(left, right)
            raise QuantEngineError(QUANT_DSL_FORBIDDEN, f"不支持的二元运算符 {type(node.op).__name__}。")

        if isinstance(node, ast.Call):
            assert isinstance(node.func, ast.Name)
            fn = node.func.id

            # Elementwise operators
            if fn == "abs":
                return _clean_float(self._eval_expr(node.args[0]).abs())
            if fn == "log":
                x = self._materialize(self._eval_expr(node.args[0]))
                return _clean_float(pl.when(x > 0.0).then(x.log()).otherwise(pl.lit(None, dtype=pl.Float64)))
            if fn == "sqrt":
                x = self._materialize(self._eval_expr(node.args[0]))
                return _clean_float(pl.when(x >= 0.0).then(x.sqrt()).otherwise(pl.lit(None, dtype=pl.Float64)))
            if fn == "sign":
                x = self._eval_expr(node.args[0])
                return _clean_float(x.sign())
            if fn == "clip":
                x = self._materialize(self._eval_expr(node.args[0]))
                lo = self._materialize(self._eval_expr(node.args[1]))
                hi = self._materialize(self._eval_expr(node.args[2]))
                clipped = pl.when(x.is_null()).then(pl.lit(None, dtype=pl.Float64)).otherwise(
                    pl.min_horizontal(pl.max_horizontal(x, lo), hi)
                )
                return _clean_float(clipped)
            if fn == "where":
                cond_node = node.args[0]
                if isinstance(cond_node, ast.Compare):
                    cond_expr = self._eval_compare(cond_node)
                else:
                    cond_val = self._materialize(self._eval_expr(cond_node))
                    cond_expr = cond_val.is_not_null() & (cond_val != 0.0)
                a = self._eval_expr(node.args[1])
                b = self._eval_expr(node.args[2])
                return _clean_float(pl.when(cond_expr).then(a).otherwise(b))

            # Time-series causal operators (strictly .over(symbol_col) on (symbol, date)-sorted panel)
            if fn == "delay":
                x = self._materialize(self._eval_expr(node.args[0]))
                lag = int(node.args[1].value)  # type: ignore[attr-defined]
                if lag == 0:
                    return x
                return self._materialize(self._over_symbol(x.shift(lag)))

            if fn == "delta":
                x = self._materialize(self._eval_expr(node.args[0]))
                lag = int(node.args[1].value)  # type: ignore[attr-defined]
                return self._materialize(self._over_symbol(x - x.shift(lag)))

            if fn == "ts_mean":
                x = self._materialize(self._eval_expr(node.args[0]))
                w = int(node.args[1].value)  # type: ignore[attr-defined]
                return self._materialize(self._over_symbol(x.rolling_mean(window_size=w, min_samples=w)))

            if fn == "ts_std":
                x = self._materialize(self._eval_expr(node.args[0]))
                w = int(node.args[1].value)  # type: ignore[attr-defined]
                return self._materialize(self._over_symbol(x.rolling_std(window_size=w, min_samples=w, ddof=1)))

            if fn == "ts_min":
                x = self._materialize(self._eval_expr(node.args[0]))
                w = int(node.args[1].value)  # type: ignore[attr-defined]
                return self._materialize(self._over_symbol(x.rolling_min(window_size=w, min_samples=w)))

            if fn == "ts_max":
                x = self._materialize(self._eval_expr(node.args[0]))
                w = int(node.args[1].value)  # type: ignore[attr-defined]
                return self._materialize(self._over_symbol(x.rolling_max(window_size=w, min_samples=w)))

            if fn == "ts_sum":
                x = self._materialize(self._eval_expr(node.args[0]))
                w = int(node.args[1].value)  # type: ignore[attr-defined]
                return self._materialize(self._over_symbol(x.rolling_sum(window_size=w, min_samples=w)))

            if fn == "ts_rank":
                x = self._materialize(self._eval_expr(node.args[0]))
                w = int(node.args[1].value)  # type: ignore[attr-defined]
                raw_rank = x.rolling_rank(window_size=w, method="average", min_samples=w)
                return self._materialize(self._over_symbol(raw_rank / float(w)))

            if fn == "ts_corr":
                x = self._materialize(self._eval_expr(node.args[0]))
                y = self._materialize(self._eval_expr(node.args[1]))
                w = int(node.args[2].value)  # type: ignore[attr-defined]
                if w < 2:
                    return pl.lit(None, dtype=pl.Float64)
                # Guard constant windows to return null cleanly.
                corr_expr = pl.rolling_corr(x, y, window_size=w, min_samples=w)
                return self._materialize(self._over_symbol(corr_expr))

            if fn == "ts_cov":
                x = self._materialize(self._eval_expr(node.args[0]))
                y = self._materialize(self._eval_expr(node.args[1]))
                w = int(node.args[2].value)  # type: ignore[attr-defined]
                if w < 2:
                    return pl.lit(None, dtype=pl.Float64)
                cov_expr = pl.rolling_cov(x, y, window_size=w, min_samples=w, ddof=1)
                return self._materialize(self._over_symbol(cov_expr))

            if fn == "ema":
                x = self._materialize(self._eval_expr(node.args[0]))
                w = int(node.args[1].value)  # type: ignore[attr-defined]
                ewm_expr = x.ewm_mean(span=w, adjust=False, min_samples=1, ignore_nulls=False)
                return self._materialize(self._over_symbol(ewm_expr))

            if fn == "ts_decay_linear":
                x = self._materialize(self._eval_expr(node.args[0]))
                w = int(node.args[1].value)  # type: ignore[attr-defined]
                denom = w * (w + 1) / 2.0
                weights = [float(i) / denom for i in range(1, w + 1)]
                decay_expr = x.rolling_sum(window_size=w, weights=weights, min_samples=w)
                return self._materialize(self._over_symbol(decay_expr))

            # Cross-sectional operators (strictly .over(date_col))
            if fn == "cs_rank":
                x = self._materialize(self._eval_expr(node.args[0]))
                cnt = x.count().over(self.date_col).cast(pl.Float64)
                rnk = x.rank(method="average").over(self.date_col).cast(pl.Float64)
                return self._materialize(_safe_div(rnk, cnt))

            if fn == "cs_demean":
                x = self._materialize(self._eval_expr(node.args[0]))
                mu = x.mean().over(self.date_col)
                return self._materialize(x - mu)

            if fn == "cs_zscore":
                x = self._materialize(self._eval_expr(node.args[0]))
                mu = x.mean().over(self.date_col)
                sd = x.std(ddof=1).over(self.date_col)
                return self._materialize(_safe_div(x - mu, sd))

            if fn == "winsorize":
                x = self._materialize(self._eval_expr(node.args[0]))
                m = float(node.args[1].value) if len(node.args) == 2 else 5.0  # type: ignore[attr-defined]
                med = self._materialize(x.median().over(self.date_col))
                abs_dev = self._materialize((x - med).abs())
                mad_col = self._materialize(abs_dev.median().over(self.date_col))
                scale = 1.4826 * mad_col
                lo = med - m * scale
                hi = med + m * scale
                win_expr = (
                    pl.when(x.is_null())
                    .then(pl.lit(None, dtype=pl.Float64))
                    .when(mad_col.is_null() | (mad_col <= 0.0))
                    .then(x)
                    .otherwise(pl.min_horizontal(pl.max_horizontal(x, lo), hi))
                )
                return self._materialize(win_expr)

            if fn == "cs_neutralize":
                x = self._materialize(self._eval_expr(node.args[0]))
                if len(node.args) == 2:
                    assert isinstance(node.args[1], ast.Name)
                    gcol = node.args[1].id
                else:
                    gcol = self.group_col
                if not gcol or gcol not in self.df.columns:
                    raise QuantEngineError(
                        MISSING_REQUIRED_COLUMNS,
                        f'cs_neutralize 需要有效的分组列（未找到 "{gcol}"）。',
                        {"groupColumn": gcol},
                    )
                grp_mean = x.mean().over([self.date_col, gcol])
                neut = (
                    pl.when(pl.col(gcol).is_null() | x.is_null())
                    .then(pl.lit(None, dtype=pl.Float64))
                    .otherwise(x - grp_mean)
                )
                return self._materialize(neut)

        raise QuantEngineError(QUANT_DSL_FORBIDDEN, f"无法求值 AST 节点 {type(node).__name__}。")

    def evaluate_one(self, parsed: ParsedDslExpression) -> None:
        final_expr = _clean_float(self._eval_expr(parsed.tree))
        self.df = self.df.with_columns(final_expr.alias(parsed.name))

    def finish(self) -> pl.DataFrame:
        if self._tmp_cols:
            drop_cols = [c for c in self._tmp_cols if c in self.df.columns]
            if drop_cols:
                self.df = self.df.drop(drop_cols)
        return self.df


def evaluate_dsl_expressions(
    df: pl.DataFrame,
    expressions: Iterable[Mapping[str, str] | DslExpressionItem | ParsedDslExpression],
    date_col: str = "date",
    symbol_col: str | None = "symbol",
    group_col: str | None = None,
) -> pl.DataFrame:
    """
    Evaluate safe causal DSL expressions on a Polars panel DataFrame.

    - Sorts deterministically by (symbol_col, date_col) (or date_col if single-asset).
    - All ts_* operators run strictly .over(symbol_col).
    - All cs_* operators run strictly .over(date_col).
    - Division-by-zero, NaN, and +/-inf are normalized to null to prevent cross-sectional contamination.
    """
    if date_col not in df.columns:
        raise QuantEngineError(
            MISSING_REQUIRED_COLUMNS,
            f'缺少日期列 "{date_col}"，无法执行 DSL 求值。',
            {"dateColumn": date_col},
        )

    eff_symbol_col = symbol_col if (symbol_col and symbol_col in df.columns) else None
    parsed_list = validate_dsl_expressions(expressions, available_columns=df.columns)
    if not parsed_list:
        return df.sort([eff_symbol_col, date_col]) if eff_symbol_col else df.sort(date_col)

    sort_cols = [eff_symbol_col, date_col] if eff_symbol_col else [date_col]
    sorted_df = df.sort(sort_cols)

    compiler = _StagedPolarsCompiler(
        sorted_df,
        date_col=date_col,
        symbol_col=eff_symbol_col,
        group_col=group_col,
    )
    for parsed in parsed_list:
        compiler.evaluate_one(parsed)
    return compiler.finish()
