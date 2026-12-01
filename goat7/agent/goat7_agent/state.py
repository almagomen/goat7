"""Identidad de la instalacion y utilidades de estado local."""

from __future__ import annotations

import json
import os
import tempfile
import uuid
from pathlib import Path

from . import config


def load_install_id() -> str:
    config.ensure_dirs()
    path = config.INSTALL_FILE
    if path.exists():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            value = str(data.get("installId") or "").strip()
            if value:
                return value
        except (OSError, ValueError):
            pass
    value = str(uuid.uuid4())
    write_json_atomic(path, {"installId": value})
    return value


def write_json_atomic(path: Path, data: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=path.name, suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def read_json(path: Path, default: object = None) -> object:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default
