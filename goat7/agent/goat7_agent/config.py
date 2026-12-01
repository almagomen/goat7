"""Constantes y rutas del agente. Todo lo que se puede tocar por entorno vive aca."""

from __future__ import annotations

import os
from pathlib import Path
from urllib.parse import urlparse, urlunparse

APP_VERSION = os.environ.get("SILVER_AGENT_VERSION", "v0.1.0-clone")
BUILD_SHA = os.environ.get("SILVER_BUILD_SHA", "dev")
BUILD_TIMESTAMP = os.environ.get("SILVER_BUILT_AT", "2026-11-28T00:00:00Z")
AGENT_OS = os.environ.get("SILVER_AGENT_OS", "win32")

WS_URL = os.environ.get("SILVER_WS_URL", "ws://127.0.0.1:8787/device-agent")


def derive_panel_url(ws_url: str) -> str:
    parsed = urlparse(ws_url)
    host = parsed.hostname or "127.0.0.1"
    if host.startswith("browser."):
        host = "app." + host[len("browser."):]
    scheme = "https" if parsed.scheme == "wss" else "http"
    netloc = host
    if parsed.port:
        netloc = f"{host}:{parsed.port}"
    return urlunparse((scheme, netloc, "", "", "", ""))


PANEL_URL = os.environ.get("SILVER_PANEL_URL") or derive_panel_url(WS_URL)

HOME = Path(os.environ.get("SILVER_HOME", str(Path.home() / "GOAT7-Clone"))).expanduser()
INSTALL_FILE = HOME / "install.json"
LOG_DIR = HOME / "logs"
AGENT_LOG = LOG_DIR / "agent.log"
LOGIN_LOG = LOG_DIR / "login.log"
PROFILE_DIR = HOME / "browser-profiles"
RECON_DIR = HOME / "recon"
SENT_GUARD_FILE = HOME / ".sent-confirms.jsonl"
UPDATE_DIR = HOME / "updates"
UPDATE_URL = os.environ.get("SILVER_UPDATE_URL") or (PANEL_URL.rstrip("/") + "/updates/latest.json")
UPDATE_PUBKEY = os.environ.get("SILVER_UPDATE_PUBKEY", "")
UPDATE_CHECK_INTERVAL_S = float(os.environ.get("SILVER_UPDATE_INTERVAL_S", "21600"))

KEYRING_REFRESH = "GOAT7-Refresh-Token"
KEYRING_AGENT = "GOAT7-Agent-Token"
KEYRING_DEVICE_CREDS = "GOAT7-Credenciales-Device"
KEYRING_WEB_PREFIX = "GOAT7-Credenciales-Web"

CONNECT_TIMEOUT_S = 15.0
BACKOFF_MIN_S = 1.0
BACKOFF_MAX_S = 30.0
HEARTBEAT_S = 25.0
STEP_DEFAULT_TIMEOUT_S = 120.0
QUEUE_CONSUMER_ENABLED = os.environ.get("SILVER_ENABLE_QUEUE_CONSUMER", "").strip().lower() in {
    "1",
    "true",
    "yes",
    "on",
}
QUEUE_POLL_INTERVAL_S = float(os.environ.get("SILVER_QUEUE_POLL_S", "15"))

CAPABILITIES = [
    "payment_2fa",
    "browser",
    "web_session_code",
    "web_select_contains",
    "web_security_questions",
]

SUPPORT_PATH = "/silver/soporte/nuevo"
ALREADY_SENT = "already_sent"


def ensure_dirs() -> None:
    for path in (HOME, LOG_DIR, PROFILE_DIR, RECON_DIR):
        path.mkdir(parents=True, exist_ok=True)
