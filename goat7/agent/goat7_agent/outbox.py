"""Reenvio de resultados de paso ante cortes. Ultimo resultado por ejecucion."""

from __future__ import annotations

import threading
import time
from typing import Any

REENVIO_S = 60.0
VIDA_S = 300.0
MAX_REENVIOS = 2


class StepOutbox:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._entries: dict[str, dict[str, Any]] = {}

    def put(self, payload: dict[str, Any]) -> None:
        execution_id = str(payload.get("executionId") or "")
        if not execution_id:
            return
        with self._lock:
            self._entries[execution_id] = {
                "payload": payload,
                "ts": time.monotonic(),
                "last_send": None,
                "sends": 0,
            }

    def discard(self, execution_id: str) -> None:
        if not execution_id:
            return
        with self._lock:
            self._entries.pop(execution_id, None)

    def mark_sent(self, execution_id: str) -> None:
        with self._lock:
            entry = self._entries.get(execution_id)
            if not entry:
                return
            entry["last_send"] = time.monotonic()
            entry["sends"] = int(entry["sends"]) + 1

    def due(self) -> list[dict[str, Any]]:
        now = time.monotonic()
        ready: list[dict[str, Any]] = []
        with self._lock:
            for execution_id, entry in list(self._entries.items()):
                age = now - float(entry["ts"])
                if age > VIDA_S:
                    self._entries.pop(execution_id, None)
                    continue
                if int(entry["sends"]) >= MAX_REENVIOS:
                    continue
                last = entry["last_send"]
                if last is not None and now - float(last) < REENVIO_S:
                    continue
                ready.append(entry["payload"])
        return ready

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()
