"""Registro de custodia de credenciales del agente.

Mapea cada ref logico de secreto (el que el servidor manda en `credentials.needed`) a como se
guarda en el llavero del SO. El agente no decide que banco usa cada ref: eso viaja en el payload.
Aca solo vive la mecanica de almacenamiento, por ref, aislada del resto del llavero.
"""

from __future__ import annotations

import json
from typing import Any

from . import keyring_store
from .secrets_store import MACHINE_USER, SecretStore

WEB_PREFIX = "web:"

REFS: dict[str, tuple[str, str]] = {
    "lemon_pin": ("text", "PIN de login (Lemon)"),
    "lemon_totp": ("totp_seed", "Seed TOTP (Lemon)"),
    "clave": ("password", "Clave"),
    "banesco_user": ("text", "Usuario de BanescOnline"),
    "banesco_pregunta": ("text", "Pregunta de seguridad (Banesco)"),
    "banesco_respuesta": ("password", "Respuesta de seguridad (Banesco)"),
    "bmg_doc": ("text", "Documento (Bancamiga)"),
    "bmg_user": ("text", "Usuario (Bancamiga)"),
    "bmg_pass": ("password", "Contrasena (Bancamiga)"),
    "bmg_2fa": ("totp_seed", "Seed TOTP (Bancamiga)"),
    "bdv_user": ("text", "Usuario (Banco de Venezuela)"),
    "bdv_pass": ("text", "Contraseña (Banco de Venezuela)"),
    "mer_pass": ("password", "Clave de Internet (Mercantil)"),
    "mer_clave_tel": ("password", "Clave telefonica (Mercantil, Pago Movil)"),
    "bcb_user": ("text", "Usuario (Bancaribe)"),
    "bcb_pass": ("password", "Contrasena (Bancaribe)"),
    "stub_user": ("text", "Usuario (prueba)"),
    "stub_pass": ("password", "Contrasena (prueba)"),
}

SLOTS = frozenset(REFS)
REFS_EN_CLARO = frozenset({"stub_user", "stub_pass"})
TOTP_SEED_REFS = frozenset({ref for ref, (kind, _) in REFS.items() if kind == "totp_seed"})

SPECS_POR_PACKAGE: dict[str, list[str]] = {
    "com.bancodevenezuela.bdvdigital": ["bdv_user", "bdv_pass"],
    "com.banesco.samfbancamovilunificada": [
        "banesco_user",
        "banesco_pregunta",
        "banesco_respuesta",
    ],
    "com.bancamiga": ["bmg_doc", "bmg_user", "bmg_pass", "bmg_2fa"],
    "com.mercantilbanco.mercantilmovil": ["mer_pass", "mer_clave_tel"],
    "bancaribe.miconexion": ["bcb_user", "bcb_pass"],
    "com.applemoncash": ["lemon_pin", "lemon_totp"],
    "com.silver5.fakebank": ["stub_user", "stub_pass"],
}


def specs_de_dispositivos() -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for package, refs in SPECS_POR_PACKAGE.items():
        out.append(
            {
                "package": package,
                "refs": [
                    {
                        "ref": ref,
                        "kind": REFS[ref][0],
                        "label": REFS[ref][1],
                    }
                    for ref in refs
                ],
            }
        )
    return out


def slots_for(package: str) -> list[str]:
    return list(SPECS_POR_PACKAGE.get(package, []))


def totp_seed_error(ref: str) -> str | None:
    if ref not in TOTP_SEED_REFS:
        return None
    if not load(ref):
        return f"falta el seed TOTP para {ref!r} en el llavero"
    return None


def web_key(account_ref: str) -> str:
    return f"{WEB_PREFIX}{account_ref}"


def is_web_key(ref: str) -> bool:
    return str(ref or "").startswith(WEB_PREFIX)


def _store(ref: str, fingerprint: str | None) -> SecretStore:
    if is_web_key(fingerprint or ""):
        return SecretStore(account_ref=(fingerprint or "")[len(WEB_PREFIX):])
    if is_web_key(ref):
        return SecretStore(account_ref=ref[len(WEB_PREFIX):])
    return SecretStore(fingerprint=fingerprint or MACHINE_USER)


def _allowed(ref: str, fingerprint: str | None) -> bool:
    """Un ref de cuenta web lo declara el micro: cualquier nombre vale dentro del llavero de esa
    cuenta. Los refs de telefono, en cambio, estan cerrados en `REFS`."""
    return ref in SLOTS or is_web_key(ref) or is_web_key(fingerprint or "")


def load(ref: str, fingerprint: str | None = None) -> str:
    if not _allowed(ref, fingerprint):
        return ""
    return _store(ref, fingerprint).get(ref) or ""


def load_varios(refs: list[str], fingerprint: str | None = None) -> dict[str, str]:
    return {ref: load(ref, fingerprint) for ref in refs}


def save(ref: str, value: str, fingerprint: str | None = None) -> None:
    if not _allowed(ref, fingerprint):
        raise KeyError(f"ref de credencial desconocido: {ref!r}")
    _store(ref, fingerprint).set_ref(ref, value)


def clear(ref: str, fingerprint: str | None = None) -> None:
    if not _allowed(ref, fingerprint):
        raise KeyError(f"ref de credencial desconocido: {ref!r}")
    _store(ref, fingerprint).delete_ref(ref)


def adoptar_credenciales_de_la_maquina(fingerprint: str) -> list[str]:
    """Copia al llavero del telefono las credenciales que solo existian a nivel maquina."""
    machine = SecretStore(fingerprint=MACHINE_USER).load()
    target = SecretStore(fingerprint=fingerprint)
    adopted: list[str] = []
    for ref, value in machine.items():
        if ref not in SLOTS or not value:
            continue
        if target.get(ref):
            continue
        target.set_ref(ref, value)
        adopted.append(ref)
    return adopted


def _blob_de(refs: list[str], fingerprint: str | None = None) -> str:
    return json.dumps(load_varios(refs, fingerprint), ensure_ascii=False, sort_keys=True)


def _guardar_blob(refs: list[str], blob: str, fingerprint: str | None = None) -> None:
    data = json.loads(blob or "{}")
    if not isinstance(data, dict):
        raise ValueError("blob de credenciales invalido")
    for ref in refs:
        value = str(data.get(ref) or "")
        if value:
            save(ref, value, fingerprint)


def migrate_machine_blob() -> None:
    """Compatibilidad: el llavero viejo guardaba un solo JSON por servicio."""
    raw = keyring_store.get("GOAT7-Credenciales-Device", MACHINE_USER)
    if not raw:
        return
    try:
        data = json.loads(raw)
    except ValueError:
        return
    if not isinstance(data, dict):
        return
    store = SecretStore(fingerprint=MACHINE_USER)
    for ref, value in data.items():
        if ref in SLOTS and value and not store.get(ref):
            store.set_ref(ref, str(value))
