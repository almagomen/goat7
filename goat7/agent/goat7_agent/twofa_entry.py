"""2FA local, reusable por el rail stepped y por el executor.

Resuelve el codigo 2FA LOCAL (semilla TOTP / credencial del llavero, por REFERENCIA LOGICA) y lo
ingresa en pantalla. El secreto nunca viaja del servidor ni se expone al agente de IA.
"""

from __future__ import annotations

import os
import time
from typing import Any

import pyotp

from . import secrets_schema, step_executor


def _tap_selector(driver: Any, sel: Any) -> None:
    """Tap por selector generico: str = resource_id, o {by:'id'|'desc'|'text'|'xpath', value}."""
    if isinstance(sel, str):
        driver.tap(sel)
        return
    sel = sel or {}
    value = sel.get("value")
    by = sel.get("by")
    if by == "desc":
        driver.tap_desc(value)
        return
    if by == "text":
        driver.tap_text(value)
        return
    if by == "xpath":
        driver.tap_xpath(value)
        return
    driver.tap(value)


def _tap_first_selector(driver: Any, sel: Any) -> None:
    """Toca el primer selector presente de una lista de candidatos (o el unico)."""
    if not isinstance(sel, list):
        _tap_selector(driver, sel)
        return
    for cand in sel:
        if not _probe_selector(driver, cand, timeout=2):
            continue
        _tap_selector(driver, cand)
        return
    if sel:
        _tap_selector(driver, sel[0])


def _wait_any_text(driver: Any, texts: Any, timeout: float = 10) -> bool:
    """True si aparece cualquiera de `texts` en pantalla dentro de `timeout`.

    Cada entrada puede ser str (texto) o {by:'desc'|'text'|'id'|'desc_prefix'|'hint', value}.
    """
    if not texts:
        return False
    items = texts if isinstance(texts, list) else [texts]
    selectors = [t for t in items if isinstance(t, dict)]
    plains = [t for t in items if t and not isinstance(t, dict)]
    if not selectors and len(plains) == 1:
        return bool(driver.wait_text(plains[0], timeout=timeout))
    lowered = [str(t).lower() for t in plains]
    deadline = time.monotonic() + float(timeout)
    while True:
        for sel in selectors:
            if _probe_selector(driver, sel, timeout=1):
                return True
        if lowered:
            try:
                joined = " ".join(driver.screen_texts()).lower()
            except Exception:  # noqa: BLE001
                joined = ""
            if any(t in joined for t in lowered):
                return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.5)


def _probe_selector(driver: Any, sel: Any, timeout: float = 10) -> bool:
    """Esta presente el selector? str/{by:'id'} -> exists; text -> wait_text; desc -> exists_desc."""
    if isinstance(sel, str):
        return bool(driver.exists(sel, timeout=timeout))
    sel = sel or {}
    value = sel.get("value")
    by = sel.get("by")
    if by == "text":
        return bool(driver.wait_text(value, timeout=timeout))
    if by == "desc":
        return bool(driver.exists_desc(value, timeout=timeout))
    if by == "desc_prefix":
        return bool(driver.exists_desc_prefix(value, timeout=timeout))
    if by == "hint":
        return bool(driver.exists_edittext_hint(value, timeout=timeout))
    return bool(driver.exists(value, timeout=timeout))


def _probe_marker(driver: Any, marker: Any, timeout: float = 10) -> bool:
    """Esta en pantalla el marker de un paso del login (texto o selector)."""
    if isinstance(marker, dict):
        return _probe_selector(driver, marker, timeout)
    return bool(driver.wait_text(marker, timeout=timeout))


def _fill_field(driver: Any, field: Any, text: str) -> None:
    """Tipea `text` en un campo: str = resource_id; {hint}; {index}; {id}; {"focus": true}."""
    if field is None:
        raise RuntimeError("falta el selector del campo 2FA")
    step_executor.registrar_secreto(text)
    if isinstance(field, str):
        driver.type_text(field, text)
        return
    focus = bool(field.get("focus"))
    if field.get("hint"):
        driver.type_edittext_hint(field["hint"], text, focus=focus)
        return
    if "index" in field:
        driver.type_edittext(field["index"], text, focus=focus)
        return
    driver.type_text(field.get("id") or field.get("value"), text, focus=focus)


def _enter_otp_boxes(driver: Any, code: str) -> None:
    """Ingresa el codigo en N casillas separadas (una por digito) o todo junto si hay una sola."""
    code = str(code or "").strip()
    step_executor.registrar_secreto(code)
    n = int(driver.count_edittext())
    if n > 1 and n >= len(code):
        for index, digit in enumerate(code):
            driver.type_edittext(index, digit)
        return
    driver.type_edittext(0, code)


def _resolve_secret(ref: str | None, fingerprint: str | None = None) -> str:
    """Resuelve un secreto estatico por referencia logica -> llavero LOCAL."""
    if not ref:
        return ""
    if ref not in secrets_schema.SLOTS and not secrets_schema.is_web_key(ref) and not secrets_schema.is_web_key(fingerprint or ""):
        return ""
    return secrets_schema.load(ref, fingerprint)


def totp_now(seed_or_uri: str) -> str:
    """Codigo TOTP actual a partir de un secret base32 o un link otpauth://."""
    value = str(seed_or_uri or "").strip()
    if not value:
        raise ValueError("seed vacio")
    if value.lower().startswith("otpauth://"):
        return pyotp.parse_uri(value).now()
    secret = value.replace(" ", "").replace("-", "")
    try:
        return pyotp.TOTP(secret).now()
    except Exception as error:  # noqa: BLE001
        raise ValueError(
            "el seed 2FA no es un secreto base32 valido; recarga el QR/seed "
            "(no pegues un link ni texto en vez del secreto)"
        ) from error


def resolve_totp(
    secret_ref: str | None,
    twofa_mode: str | None,
    fingerprint: str | None = None,
) -> str | None:
    """Codigo TOTP actual resuelto LOCAL. `phone` delega al operador (None)."""
    if secret_ref in (None, "", "lemon"):
        if twofa_mode == "phone":
            return None
        seed = secrets_schema.load("lemon_totp", fingerprint) or os.environ.get(
            "LEMON_TOTP_SEED", ""
        )
        if not str(seed).strip():
            raise RuntimeError("modo totp: falta el seed (LEMON_TOTP_SEED o el llavero)")
        return totp_now(str(seed))
    if secret_ref == "bmg_2fa":
        seed = secrets_schema.load("bmg_2fa", fingerprint)
        if not str(seed).strip():
            raise RuntimeError("Bancamiga: falta el seed 2FA (TOTP) en el llavero")
        return totp_now(seed)
    if secret_ref in secrets_schema.TOTP_SEED_REFS:
        seed = secrets_schema.load(str(secret_ref), fingerprint)
        if not str(seed).strip():
            raise RuntimeError(f"falta el seed 2FA {secret_ref!r} en el llavero")
        return totp_now(seed)
    raise ValueError(f"secret 2FA desconocido: {secret_ref!r}")


def _enter_code(driver: Any, args: dict[str, Any], code: str, entry: str) -> None:
    """Ingresa `code` segun el metodo: campo, casillas o keypad tocando cada digito."""
    if entry == "totp_field":
        _fill_field(driver, args.get("twoFaField"), code)
        return
    if entry == "otp_boxes":
        _enter_otp_boxes(driver, code)
        return
    key_template = str(args.get("keyTemplate") or "key-{d}")
    for digit in str(code):
        driver.tap(key_template.format(d=digit), timeout=5)


def enter_2fa(
    driver: Any,
    kind: str | None = None,
    args: dict[str, Any] | None = None,
    twofa_mode: str | None = None,
    otp: str | None = None,
    fingerprint: str | None = None,
) -> None:
    """Ingresa el 2FA segun `kind`, resolviendo el secreto LOCAL.

    `otp` (executor): codigo interactivo relayado por el servidor; se usa directo.
    `confirm2fa` (si viene) es el submit; para 2FA-en-el-envio es el disparo real.
    """
    args = args or {}
    entered = False
    code = ""
    if kind == "static_credential":
        code = otp or _resolve_secret(str(args.get("twoFaSecret") or "clave"), fingerprint)
        if not code:
            raise RuntimeError("falta el credential 2FA en el llavero")
        _fill_field(driver, args.get("twoFaField"), code)
        entered = True
    elif kind == "operator" and not otp:
        entered = False
    else:
        code = otp or resolve_totp(args.get("twoFaSecret"), twofa_mode, fingerprint) or ""
        if code:
            entry = kind if kind != "operator" else str(args.get("entry") or "otp_boxes")
            _enter_code(driver, args, code, entry)
            entered = True
    if entered and args.get("confirm2fa"):
        _tap_selector(driver, args.get("confirm2fa"))
