"""Experiment registry and 5-veto hard critic engine package."""

from .experiments import (
    CRITIC_RULE_NAMES,
    DEFAULT_DRAWDOWN_TOLERANCE,
    DEFAULT_DUPLICATE_THRESHOLD,
    DEFAULT_LAKE_ROOT,
    ExperimentRegistry,
    compute_config_fingerprint,
    compute_experiment_id,
    evaluate_critic_rules,
    extract_experiment_payload,
    format_red_team_review,
    is_registry_storage_available,
    resolve_lake_root,
)

__all__ = [
    "CRITIC_RULE_NAMES",
    "DEFAULT_DRAWDOWN_TOLERANCE",
    "DEFAULT_DUPLICATE_THRESHOLD",
    "DEFAULT_LAKE_ROOT",
    "ExperimentRegistry",
    "compute_config_fingerprint",
    "compute_experiment_id",
    "evaluate_critic_rules",
    "extract_experiment_payload",
    "format_red_team_review",
    "is_registry_storage_available",
    "resolve_lake_root",
]
