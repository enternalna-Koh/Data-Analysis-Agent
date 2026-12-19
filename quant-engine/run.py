"""Entrypoint for running quant-engine with uvicorn."""

from __future__ import annotations

import os

import uvicorn

from quant_engine import ensure_lightgbm_runtime


def main() -> None:
    ensure_lightgbm_runtime()
    host = os.environ.get("QUANT_ENGINE_HOST", "0.0.0.0")
    port = int(os.environ.get("QUANT_ENGINE_PORT", "8098"))
    uvicorn.run("quant_engine.app:app", host=host, port=port, log_level="info")


if __name__ == "__main__":
    main()
