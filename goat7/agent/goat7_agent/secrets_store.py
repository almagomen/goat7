"""Slots de credenciales por telefono y por cuenta web. Keyring solamente."""

from __future__ import annotations

import json

import pyotp

from . import config, keyring_store


MACHINE_USER = "machine"


class SecretStore:
    def __init__(self, *, fingerprint: str | None = None, account_ref: str | None = None) -> None:
        if fingerprint and account_ref:
            raise ValueError("elegi fingerprint o account_ref, no ambos")
        self.fingerprint = fingerprint
        self.account_ref = account_ref

    @property
    def service(self) -> str:
        if self.account_ref:
            return f"{config.KEYRING_WEB_PREFIX}:{self.account_ref}"
        return config.KEYRING_DEVICE_CREDS

    @property
    def username(self) -> str:
        return self.fingerprint or MACHINE_USER

    def load(self) -> dict[str, str]:
        raw = keyring_store.get(self.service, self.username)
        if not raw:
            return {}
        try:
            data = json.loads(raw)
        except ValueError:
            return {}
        if not isinstance(data, dict):
            return {}
        return {str(key): str(value) for key, value in data.items() if value is not None}

    def save(self, values: dict[str, str]) -> None:
        clean = {str(key): str(value) for key, value in values.items() if str(value)}
        keyring_store.set_secret(self.service, json.dumps(clean, ensure_ascii=False), self.username)

    def get(self, ref: str | None) -> str | None:
        if not ref:
            return None
        return self.load().get(str(ref)) or None

    def set_ref(self, ref: str, value: str) -> None:
        values = self.load()
        values[str(ref)] = str(value)
        self.save(values)

    def delete_ref(self, ref: str) -> None:
        values = self.load()
        values.pop(str(ref), None)
        self.save(values)

    def refs(self) -> list[str]:
        return sorted(self.load())

    def totp(self, ref: str | None, *, digits: int = 6, period: int = 30) -> str | None:
        secret = self.get(ref)
        if not secret:
            return None
        try:
            return pyotp.TOTP(secret, digits=digits, interval=period).now()
        except Exception:  # noqa: BLE001
            return None

    def has_any(self) -> bool:
        return bool(self.load())
