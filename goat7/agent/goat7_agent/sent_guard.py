"""Guarda de envios irreversibles. Se escribe ANTES del toque final, con fsync."""

from __future__ import annotations

import json
import os
import tempfile
import threading
import time
from pathlib import Path

from . import config

MAX_ENTRIES = 5000
STORE = config.SENT_GUARD_FILE


class SentGuard:
    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self._lock = threading.Lock()
        self.path.parent.mkdir(parents=True, exist_ok=True)

    def _entries(self) -> list[dict[str, object]]:
        if not self.path.exists():
            return []
        rows: list[dict[str, object]] = []
        try:
            with self.path.open("r", encoding="utf-8") as handle:
                for line in handle:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        row = json.loads(line)
                    except ValueError:
                        continue
                    if isinstance(row, dict) and row.get("executionId"):
                        rows.append(row)
        except OSError:
            return []
        return rows

    def contains(self, execution_id: str) -> bool:
        if not execution_id:
            return False
        with self._lock:
            return any(row.get("executionId") == execution_id for row in self._entries())

    def mark(self, execution_id: str) -> None:
        if not execution_id:
            raise ValueError("executionId vacio")
        with self._lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            with self.path.open("a", encoding="utf-8") as handle:
                handle.write(json.dumps({"executionId": execution_id, "ts": time.time()}) + "\n")
                handle.flush()
                os.fsync(handle.fileno())
            if len(self._entries()) > MAX_ENTRIES:
                self._compact_locked()

    def _compact_locked(self) -> None:
        rows = self._entries()[-MAX_ENTRIES:]
        fd, tmp = tempfile.mkstemp(prefix=self.path.name, suffix=".tmp", dir=str(self.path.parent))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                for row in rows:
                    handle.write(json.dumps(row) + "\n")
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp, self.path)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)


_store: SentGuard | None = None
_store_lock = threading.Lock()


def _default() -> SentGuard:
    global _store
    with _store_lock:
        if _store is None:
            _store = SentGuard(STORE)
        return _store


def load() -> set[str]:
    """executionIds cuyo envío ya se disparó (para precargar la guarda en memoria al arrancar)."""
    return {str(row["executionId"]) for row in _default()._entries() if row.get("executionId")}


def mark(execution_id: str) -> None:
    """Registra que el envío de `execution_id` se va a disparar. Se llama ANTES del tap
    irreversible."""
    if not execution_id:
        return
    _default().mark(execution_id)


def compact() -> None:
    guard = _default()
    with guard._lock:
        guard._compact_locked()
