"""Normalizacion de campos de destino por riel. No inventa datos: corrige formato."""

from __future__ import annotations

import re

_DIGITS = re.compile(r"\D+")
_SPACES = re.compile(r"\s+")


def solo_digitos(value: str) -> str:
    return _DIGITS.sub("", value or "")


def cedula(value: str) -> str:
    text = (value or "").strip().upper().replace(".", "").replace("-", "").replace(" ", "")
    if not text:
        return ""
    letter = text[0] if text[0] in "VEJGP" else "V"
    digits = solo_digitos(text if text[0] not in "VEJGP" else text[1:])
    if not digits:
        return ""
    return f"{letter}-{digits}"


def telefono_ve(value: str) -> str:
    digits = solo_digitos(value)
    if digits.startswith("58"):
        digits = digits[2:]
    if digits.startswith("0") and len(digits) == 11:
        return digits
    if len(digits) == 10:
        return "0" + digits
    return digits


def cuenta_ar(value: str) -> str:
    text = (value or "").strip()
    digits = solo_digitos(text)
    if len(digits) == 22 and len(text.replace(" ", "").replace("-", "")) == 22:
        return digits
    return text


def titular(value: str) -> str:
    return _SPACES.sub(" ", (value or "").strip())


def documento_co(value: str) -> str:
    return solo_digitos(value)


def llave_breb(value: str) -> str:
    text = (value or "").strip()
    if "@" in text:
        return text.lower()
    digits = solo_digitos(text)
    if digits and len(digits) >= 7 and len(text.replace(" ", "").replace("-", "").replace("+", "")) == len(digits):
        return digits
    return text


def normalize_field(key: str, rail: str, value: str) -> str:
    if value is None:
        return ""
    if key == "destinationHolder":
        return titular(value)
    if key == "destinationDocument":
        if rail.endswith("_CO"):
            return documento_co(value)
        return cedula(value)
    if key == "destinationAccount":
        if rail == "PAGO_MOVIL_VE":
            return telefono_ve(value)
        if rail.startswith("TRANSFER_") and rail.endswith("_AR"):
            return cuenta_ar(value)
        if rail == "BREB_KEYS_CO":
            return llave_breb(value)
        return solo_digitos(value) if rail.endswith("_VE") else (value or "").strip()
    if key == "destinationBankCode":
        return solo_digitos(value)
    return (value or "").strip()
