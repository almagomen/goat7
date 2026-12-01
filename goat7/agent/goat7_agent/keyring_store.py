"""Custodia de secretos en el keyring del sistema. Nunca en archivos planos."""

from __future__ import annotations

import keyring
from keyring.errors import KeyringError


def get(service: str, username: str = "default") -> str | None:
    try:
        value = keyring.get_password(service, username)
    except KeyringError:
        return None
    return value or None


def set_secret(service: str, value: str, username: str = "default") -> None:
    keyring.set_password(service, username, value)


def delete(service: str, username: str = "default") -> None:
    try:
        keyring.delete_password(service, username)
    except KeyringError:
        pass
