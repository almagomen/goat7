"""Cliente WebSocket del agente: handshake, reconexion, outbox y despacho."""

from __future__ import annotations

import asyncio
import inspect
import json
import logging
import random
import ssl
from typing import Any, Protocol

import websockets
from websockets.exceptions import ConnectionClosed, InvalidURI

try:
    from websockets.exceptions import InvalidStatus
except ImportError:  # websockets < 14
    InvalidStatus = None  # type: ignore[assignment]
try:
    from websockets.exceptions import InvalidStatusCode
except ImportError:  # websockets >= 14
    InvalidStatusCode = None  # type: ignore[assignment]

HANDSHAKE_ERRORS: tuple[type[BaseException], ...] = tuple(
    cls for cls in (InvalidStatus, InvalidStatusCode) if isinstance(cls, type)
)

from . import config, protocol
from .auth import DeviceAuth
from .outbox import StepOutbox

log = logging.getLogger("goat7.ws")


class EventHandler(Protocol):
    def on_connected(self) -> None: ...

    def on_disconnected(self) -> None: ...

    def on_event(self, event: str, data: dict[str, Any]) -> None: ...


def _handshake_status(error: BaseException) -> int | None:
    response = getattr(error, "response", None)
    status = getattr(response, "status_code", None)
    if isinstance(status, int):
        return status
    status = getattr(error, "status_code", None)
    return status if isinstance(status, int) else None


def _headers_kw() -> str:
    """`extra_headers` en el cliente legacy, `additional_headers` en el asyncio nuevo."""
    try:
        params = inspect.signature(websockets.connect).parameters
    except (TypeError, ValueError):
        return "additional_headers"
    if "additional_headers" in params:
        return "additional_headers"
    if "extra_headers" in params:
        return "extra_headers"
    return "additional_headers"


def _connect(uri: str, headers: dict[str, str]) -> Any:
    common = dict(
        open_timeout=config.CONNECT_TIMEOUT_S,
        ping_interval=20,
        ping_timeout=20,
        max_size=32 * 1024 * 1024,
        close_timeout=5,
    )
    return websockets.connect(uri, **{_headers_kw(): headers}, **common)


class AgentClient:
    def __init__(
        self,
        auth: DeviceAuth,
        handler: EventHandler,
        *,
        install_id: str,
        agent_id: str,
        ws_url: str | None = None,
        outbox: StepOutbox | None = None,
    ) -> None:
        self.auth = auth
        self.handler = handler
        self.install_id = install_id
        self.agent_id = agent_id
        self.ws_url = ws_url or config.WS_URL
        self.outbox = outbox or StepOutbox()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._queue: asyncio.Queue[dict[str, Any]] | None = None
        self._ws: Any = None
        self._stopping = False
        self._connected = False
        self._auth_lost = False

    @property
    def connected(self) -> bool:
        return self._connected

    @property
    def auth_lost(self) -> bool:
        return self._auth_lost

    def headers(self, token: str) -> dict[str, str]:
        return {
            "x-agent-version": config.APP_VERSION,
            "x-agent-install-id": self.install_id,
            "x-agent-build-sha": config.BUILD_SHA,
            "x-agent-built-at": config.BUILD_TIMESTAMP,
            "x-agent-os": config.AGENT_OS,
            "x-agent-id": self.agent_id,
            "x-agent-token": token,
        }

    def stop(self) -> None:
        self._stopping = True
        loop = self._loop
        ws = self._ws
        if loop and loop.is_running():
            if ws is not None:
                loop.call_soon_threadsafe(lambda: asyncio.ensure_future(ws.close()))
            loop.call_soon_threadsafe(lambda: None)

    def send(self, event: str, data: dict[str, Any]) -> bool:
        loop = self._loop
        queue = self._queue
        if loop is None or queue is None or not loop.is_running():
            return False
        try:
            loop.call_soon_threadsafe(queue.put_nowait, {"event": event, "data": data})
            return True
        except RuntimeError:
            return False

    def send_step_result(self, payload: dict[str, Any]) -> bool:
        self.outbox.put(payload)
        execution_id = str(payload.get("executionId") or "")
        sent = self.send(protocol.STEP_RESULT, payload)
        if sent:
            self.outbox.mark_sent(execution_id)
        return sent

    def run_forever(self) -> None:
        asyncio.run(self._main())

    async def _main(self) -> None:
        self._loop = asyncio.get_running_loop()
        self._queue = asyncio.Queue()
        attempt = 0
        while not self._stopping:
            token = await asyncio.to_thread(self.auth.ensure_access)
            if not token:
                self._auth_lost = True
                log.warning("sin token: esperando login")
                await asyncio.sleep(min(30.0, 2.0 * (attempt + 1)))
                attempt += 1
                continue
            self._auth_lost = False
            try:
                await self._session(token)
                attempt = 0
            except HANDSHAKE_ERRORS as error:
                status = _handshake_status(error)
                log.warning("handshake rechazado: %s", status)
                if status in (401, 403):
                    refreshed = await asyncio.to_thread(self.auth.refresh_access)
                    if not refreshed:
                        self._auth_lost = True
                        log.error("sesion muerta: hay que volver a loguear")
                    attempt = 0
                else:
                    attempt += 1
            except (InvalidURI, OSError, ssl.SSLError) as error:
                log.warning("conexion fallo: %s", error)
                attempt += 1
            except ConnectionClosed as error:
                log.info("ws cerrado: %s", error)
                attempt += 1
            except Exception as error:  # noqa: BLE001
                log.exception("error inesperado en ws: %s", error)
                attempt += 1
            if self._stopping:
                break
            delay = min(config.BACKOFF_MAX_S, config.BACKOFF_MIN_S * (2 ** min(attempt, 5)))
            await asyncio.sleep(delay * (0.7 + random.random() * 0.3))

    async def _session(self, token: str) -> None:
        connector = _connect(self.ws_url, self.headers(token))
        async with connector as ws:
            self._ws = ws
            self._connected = True
            log.info("conectado a %s", self.ws_url)
            try:
                self.handler.on_connected()
                await self._flush_outbox()
                reader = asyncio.create_task(self._reader(ws))
                writer = asyncio.create_task(self._writer(ws))
                ticker = asyncio.create_task(self._ticker())
                done, pending = await asyncio.wait(
                    {reader, writer, ticker},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                for task in pending:
                    task.cancel()
                for task in done:
                    error = task.exception()
                    if error and not isinstance(error, ConnectionClosed):
                        raise error
            finally:
                self._connected = False
                self._ws = None
                self.handler.on_disconnected()
                log.info("desconectado")

    async def _reader(self, ws: Any) -> None:
        async for raw in ws:
            try:
                message = json.loads(raw)
            except ValueError:
                log.warning("frame no-json descartado")
                continue
            if not isinstance(message, dict):
                continue
            event = str(message.get("event") or "")
            data = message.get("data")
            if not event:
                continue
            if not isinstance(data, dict):
                data = {}
            try:
                self.handler.on_event(event, data)
            except Exception:  # noqa: BLE001
                log.exception("handler fallo en %s", event)

    async def _writer(self, ws: Any) -> None:
        queue = self._queue
        if queue is None:
            return
        while True:
            message = await queue.get()
            try:
                await ws.send(json.dumps(message))
            except ConnectionClosed:
                return
            except Exception:  # noqa: BLE001
                log.exception("fallo enviando %s", message.get("event"))

    async def _ticker(self) -> None:
        while True:
            await asyncio.sleep(10.0)
            await self._flush_outbox()

    async def _flush_outbox(self) -> None:
        ws = self._ws
        if ws is None:
            return
        for payload in self.outbox.due():
            try:
                await ws.send(json.dumps({"event": protocol.STEP_RESULT, "data": payload}))
                self.outbox.mark_sent(str(payload.get("executionId") or ""))
            except ConnectionClosed:
                return
