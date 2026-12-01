"""Consumidor de colas HTTP del agente: chat, acciones de orden y acciones de anuncios.

Consume los endpoints del micro:
  - GET  /api/v1/agent/chat/pending           -> POST /api/v1/agent/chat/<outboxId>/result
  - GET  /api/v1/agent/order-actions/pending  -> POST /api/v1/agent/order-actions/<id>/result
  - GET  /api/v1/agent/ad-actions/pending     -> POST /api/v1/agent/ad-actions/<id>/result

Falla cerrado: si no hay un handler registrado para el tipo de trabajo, no marca éxito ni
descarta el trabajo (lo deja pendiente para un puente externo o una futura sesión con handler).
"""

from __future__ import annotations

import json
import logging
import threading
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Callable

from . import config

if TYPE_CHECKING:
    from .auth import DeviceAuth

log = logging.getLogger("goat7.queue_worker")

ChatHandler = Callable[[dict[str, Any]], dict[str, Any]]
OrderActionHandler = Callable[[dict[str, Any]], dict[str, Any]]
AdActionHandler = Callable[[dict[str, Any]], dict[str, Any]]


@dataclass
class QueueHandlers:
    on_chat: ChatHandler | None = None
    on_order_action: OrderActionHandler | None = None
    on_ad_action: AdActionHandler | None = None


def _http_json(
    method: str,
    url: str,
    token: str,
    body: dict[str, Any] | None = None,
    timeout_s: float = 15.0,
) -> tuple[int, dict[str, Any]]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {
        "accept": "application/json",
        "authorization": f"Bearer {token}",
    }
    if data is not None:
        headers["content-type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            parsed = json.loads(raw) if raw else {}
            return resp.status, parsed if isinstance(parsed, dict) else {}
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw) if raw else {}
        except ValueError:
            parsed = {"raw": raw[:300]}
        return err.code, parsed if isinstance(parsed, dict) else {}


class AgentQueueWorker:
    """Worker en segundo plano para drenar colas del micro asignadas al agente."""

    def __init__(
        self,
        auth: DeviceAuth,
        *,
        base_url: str | None = None,
        poll_interval_s: float | None = None,
        handlers: QueueHandlers | None = None,
    ) -> None:
        self.auth = auth
        self.base_url = (base_url or config.PANEL_URL).rstrip("/")
        self.poll_interval_s = max(2.0, float(poll_interval_s or config.QUEUE_POLL_INTERVAL_S))
        self.handlers = handlers or QueueHandlers()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name="agent-queue", daemon=True)
        self._thread.start()
        log.info("queue worker activo (%s, cada %.1fs)", self.base_url, self.poll_interval_s)

    def stop(self) -> None:
        self._stop.set()
        thread = self._thread
        self._thread = None
        if thread and thread.is_alive():
            thread.join(timeout=3.0)

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                self.poll_once()
            except Exception as error:  # noqa: BLE001
                log.warning("queue worker ciclo falló: %s", error)
            self._stop.wait(self.poll_interval_s)

    def poll_once(self) -> dict[str, int]:
        counts = {"chat": 0, "order_actions": 0, "ad_actions": 0}
        token = self.auth.ensure_access()
        if not token:
            return counts

        if self.handlers.on_chat is not None:
            counts["chat"] = self._drain_chat(token)
        if self.handlers.on_order_action is not None:
            counts["order_actions"] = self._drain_order_actions(token)
        if self.handlers.on_ad_action is not None:
            counts["ad_actions"] = self._drain_ad_actions(token)
        return counts

    def _drain_chat(self, token: str) -> int:
        assert self.handlers.on_chat is not None
        status, payload = _http_json("GET", f"{self.base_url}/api/v1/agent/chat/pending?limit=5", token)
        if status != 200:
            return 0
        items = payload.get("data")
        if not isinstance(items, list):
            return 0
        processed = 0
        for item in items:
            if not isinstance(item, dict):
                continue
            outbox_id = str(item.get("outboxId") or item.get("id") or "").strip()
            if not outbox_id:
                continue
            try:
                outcome = self.handlers.on_chat(item)
                result_body = {
                    "status": outcome.get("status", "failed"),
                    "externalId": outcome.get("externalId"),
                    "error": outcome.get("error"),
                    "permanent": bool(outcome.get("permanent", False)),
                }
            except Exception as error:  # noqa: BLE001
                result_body = {"status": "failed", "error": str(error)[:400], "permanent": False}
            encoded = urllib.parse.quote(outbox_id, safe="")
            _http_json("POST", f"{self.base_url}/api/v1/agent/chat/{encoded}/result", token, result_body)
            processed += 1
        return processed

    def _drain_order_actions(self, token: str) -> int:
        assert self.handlers.on_order_action is not None
        status, payload = _http_json(
            "GET",
            f"{self.base_url}/api/v1/agent/order-actions/pending?limit=10",
            token,
        )
        if status != 200:
            return 0
        items = payload.get("data")
        if not isinstance(items, list):
            return 0
        processed = 0
        for item in items:
            if not isinstance(item, dict):
                continue
            action_id = str(item.get("id") or "").strip()
            if not action_id:
                continue
            try:
                outcome = self.handlers.on_order_action(item)
                result_body = {
                    "ok": bool(outcome.get("ok", False)),
                    "error": outcome.get("error"),
                    "permanent": bool(outcome.get("permanent", False)),
                }
            except Exception as error:  # noqa: BLE001
                result_body = {"ok": False, "error": str(error)[:400], "permanent": False}
            encoded = urllib.parse.quote(action_id, safe="")
            _http_json(
                "POST",
                f"{self.base_url}/api/v1/agent/order-actions/{encoded}/result",
                token,
                result_body,
            )
            processed += 1
        return processed

    def _drain_ad_actions(self, token: str) -> int:
        assert self.handlers.on_ad_action is not None
        status, payload = _http_json(
            "GET",
            f"{self.base_url}/api/v1/agent/ad-actions/pending?limit=10",
            token,
        )
        if status != 200:
            return 0
        items = payload.get("data")
        if not isinstance(items, list):
            return 0
        processed = 0
        for item in items:
            if not isinstance(item, dict):
                continue
            action_id = str(item.get("id") or "").strip()
            if not action_id:
                continue
            try:
                outcome = self.handlers.on_ad_action(item)
                result_body = {
                    "status": outcome.get("status", "failed"),
                    "externalId": outcome.get("externalId"),
                    "advNo": outcome.get("advNo"),
                    "price": outcome.get("price"),
                    "error": outcome.get("error"),
                }
            except Exception as error:  # noqa: BLE001
                result_body = {"status": "failed", "error": str(error)[:400]}
            encoded = urllib.parse.quote(action_id, safe="")
            _http_json(
                "POST",
                f"{self.base_url}/api/v1/agent/ad-actions/{encoded}/result",
                token,
                result_body,
            )
            processed += 1
        return processed
