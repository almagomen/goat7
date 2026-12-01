"""Agente de escritorio GOAT7 (clon)."""

from __future__ import annotations


def __getattr__(name: str) -> str:
    """La versión vive en `config`, que lee el entorno. No importarlo acá: los flags de `app`
    tienen que fijar `SILVER_*` antes de que `config` se congele."""
    if name in {"APP_VERSION", "__version__"}:
        from . import config

        return config.APP_VERSION
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
