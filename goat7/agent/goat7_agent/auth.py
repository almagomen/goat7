"""Login, tokens de dispositivo y refresh. Sync: el cliente WS lo corre en un hilo."""

from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
import threading
import time
import webbrowser
from dataclasses import dataclass
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from . import config, keyring_store

ACCESS_SKEW_S = 60.0
HTTP_TIMEOUT_S = 20.0


class AuthError(RuntimeError):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(f"{code}: {message}")
        self.status = status
        self.code = code
        self.message = message


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _parse_iso(value: str | None) -> datetime | None:
    if not value:
        return None
    text = value.strip().replace("Z", "+00:00")
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def http_json(
    url: str,
    payload: dict[str, Any] | None = None,
    *,
    method: str = "POST",
    token: str | None = None,
    timeout: float = HTTP_TIMEOUT_S,
) -> dict[str, Any]:
    body = None if payload is None else json.dumps(payload).encode("utf-8")
    headers = {"accept": "application/json"}
    if body is not None:
        headers["content-type"] = "application/json"
    if token:
        headers["authorization"] = f"Bearer {token}"
    request = Request(url, data=body, headers=headers, method=method)
    try:
        with urlopen(request, timeout=timeout) as response:
            raw = response.read().decode("utf-8")
    except HTTPError as error:
        raw = error.read().decode("utf-8", errors="replace")
        code, message = "HTTP_ERROR", raw
        try:
            parsed = json.loads(raw)
            detail = parsed.get("error") if isinstance(parsed, dict) else None
            if isinstance(detail, dict):
                code = str(detail.get("code") or code)
                message = str(detail.get("message") or message)
            elif isinstance(detail, str):
                message = detail
        except ValueError:
            pass
        raise AuthError(error.code, code, message) from error
    except URLError as error:
        raise AuthError(0, "NETWORK", str(error.reason)) from error
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
    except ValueError as error:
        raise AuthError(0, "BAD_JSON", raw[:200]) from error
    if not isinstance(parsed, dict):
        raise AuthError(0, "BAD_JSON", "respuesta no es objeto")
    return parsed


def api_base(panel_url: str) -> str:
    return panel_url.rstrip("/")


def login_password(panel_url: str, email: str, password: str) -> dict[str, Any]:
    return http_json(f"{api_base(panel_url)}/api/v1/auth/login", {"email": email, "password": password})


def verify_2fa(panel_url: str, pending_token: str, code: str, *, totp: bool = True) -> dict[str, Any]:
    payload: dict[str, Any] = {"pending2FAToken": pending_token}
    payload["totpCode" if totp else "smsCode"] = code
    return http_json(f"{api_base(panel_url)}/api/v1/auth/verify-2fa", payload)


def issue_agent_tokens(panel_url: str, session_token: str, code: str | None = None) -> dict[str, Any]:
    payload: dict[str, Any] = {}
    if code:
        payload["code"] = code
    return http_json(
        f"{api_base(panel_url)}/api/v1/users/me/agent-tokens",
        payload,
        token=session_token,
    )


@dataclass
class TokenPair:
    access: str
    access_expires: str
    refresh: str
    refresh_expires: str

    @classmethod
    def from_response(cls, data: dict[str, Any]) -> "TokenPair":
        return cls(
            access=str(data.get("accessToken") or ""),
            access_expires=str(data.get("accessExpiresAt") or ""),
            refresh=str(data.get("refreshToken") or ""),
            refresh_expires=str(data.get("refreshExpiresAt") or ""),
        )


class DeviceAuth:
    def __init__(self, panel_url: str | None = None) -> None:
        self.panel_url = panel_url or config.PANEL_URL
        self._lock = threading.Lock()
        self._access: str | None = None
        self._access_expires: datetime | None = None
        self._refresh: str | None = keyring_store.get(config.KEYRING_REFRESH)

    @property
    def has_refresh(self) -> bool:
        return bool(self._refresh)

    def accept(self, pair: TokenPair) -> None:
        with self._lock:
            self._access = pair.access
            self._access_expires = _parse_iso(pair.access_expires)
            self._refresh = pair.refresh
        keyring_store.set_secret(config.KEYRING_REFRESH, pair.refresh)

    def access_token(self) -> str | None:
        with self._lock:
            if self._access and self._access_expires:
                remaining = (self._access_expires - _now()).total_seconds()
                if remaining > ACCESS_SKEW_S:
                    return self._access
            return None

    def refresh_access(self) -> str | None:
        with self._lock:
            if self._access and self._access_expires:
                remaining = (self._access_expires - _now()).total_seconds()
                if remaining > ACCESS_SKEW_S:
                    return self._access
            refresh = self._refresh
            if not refresh:
                return None
            url = f"{api_base(self.panel_url)}/device-agent/token/refresh"
            try:
                data = http_json(url, {"refreshToken": refresh})
            except AuthError as error:
                if error.status in (401, 403) and error.code != "RATE_LIMIT":
                    # Otro hilo pudo rotar el token mientras esta llamada viajaba: solo
                    # borramos si el refresh guardado sigue siendo el que falló.
                    if self._refresh == refresh:
                        self._access = None
                        self._access_expires = None
                        self._refresh = None
                        keyring_store.delete(config.KEYRING_REFRESH)
                return None
            pair = TokenPair.from_response(data)
            if not pair.access or not pair.refresh:
                return None
            self._access = pair.access
            self._access_expires = _parse_iso(pair.access_expires)
            self._refresh = pair.refresh
            keyring_store.set_secret(config.KEYRING_REFRESH, pair.refresh)
            return pair.access

    def ensure_access(self) -> str | None:
        token = self.access_token()
        if token:
            return token
        return self.refresh_access()

    def logout(self) -> None:
        with self._lock:
            refresh = self._refresh
        if refresh:
            try:
                http_json(
                    f"{api_base(self.panel_url)}/device-agent/token/logout",
                    {"refreshToken": refresh},
                )
            except AuthError:
                pass
        self.forget()

    def forget(self) -> None:
        with self._lock:
            self._access = None
            self._access_expires = None
            self._refresh = None
        keyring_store.delete(config.KEYRING_REFRESH)


class _CallbackHandler(BaseHTTPRequestHandler):
    server_version = "GOAT7Agent/0.1"

    def do_GET(self) -> None:  # noqa: N802
        from urllib.parse import urlparse, parse_qs

        parsed = urlparse(self.path)
        if parsed.path != "/callback":
            self.send_response(404)
            self.end_headers()
            return
        params = parse_qs(parsed.query)
        store = getattr(self.server, "silver_store", None)
        if isinstance(store, dict):
            store["code"] = (params.get("code") or [""])[0]
            store["state"] = (params.get("state") or [""])[0]
            store["error"] = (params.get("error") or [""])[0]
        body = b"<html><body><h3>Listo. Ya podes volver a la app.</h3></body></html>"
        self.send_response(200)
        self.send_header("content-type", "text/html; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        event = getattr(self.server, "silver_event", None)
        if event is not None:
            event.set()

    def log_message(self, *_args: object) -> None:
        return


def desktop_pkce_login(
    panel_url: str | None = None,
    timeout_s: float = 1800.0,
    authorize_path: str | None = None,
) -> TokenPair | None:
    panel = panel_url or config.PANEL_URL
    path = authorize_path or os.environ.get("SILVER_AUTHORIZE_PATH", "/oauth/authorize")
    verifier = b64url(secrets.token_bytes(32))
    challenge = b64url(hashlib.sha256(verifier.encode("ascii")).digest())
    state = b64url(secrets.token_bytes(16))

    server = HTTPServer(("127.0.0.1", 0), _CallbackHandler)
    server.silver_store = {}  # type: ignore[attr-defined]
    server.silver_event = threading.Event()  # type: ignore[attr-defined]
    port = server.server_address[1]
    redirect = f"http://127.0.0.1:{port}/callback"

    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        query = urlencode(
            {
                "redirect_uri": redirect,
                "state": state,
                "code_challenge": challenge,
                "code_challenge_method": "S256",
            }
        )
        url = f"{api_base(panel)}{path}?{query}"
        webbrowser.open(url)
        event = server.silver_event  # type: ignore[attr-defined]
        if not event.wait(timeout_s):
            return None
        store = server.silver_store  # type: ignore[attr-defined]
        if store.get("error") or store.get("state") != state or not store.get("code"):
            return None
        data = http_json(
            f"{api_base(panel)}/api/v1/auth/desktop/token",
            {"code": store["code"], "verifier": verifier, "redirectUri": redirect},
        )
        return TokenPair.from_response(data)
    finally:
        server.shutdown()
        server.server_close()


def sleep_backoff(attempt: int) -> float:
    base = min(config.BACKOFF_MAX_S, config.BACKOFF_MIN_S * (2 ** max(0, attempt - 1)))
    return base * (0.7 + secrets.randbelow(600) / 1000.0)
