"""Normalizacion de montos. Canonico: punto decimal, sin separador de miles."""

from __future__ import annotations

import re
from decimal import Decimal, InvalidOperation

_CANONICAL = re.compile(r"^\d{1,15}(\.\d{1,2})?$")
_GROUPED = re.compile(r"^\d{1,3}(\.\d{3})+(,\d{1,2})?$")
_PLAIN = re.compile(r"^\d+([.,]\d{1,2})?$")

MAX_AMOUNT = Decimal("999999999999")


def normalize_amount(raw: object, max_amount: Decimal = MAX_AMOUNT) -> tuple[str | None, str | None]:
    """Devuelve (canonico, error). Canonico siempre con punto decimal."""
    text = str(raw if raw is not None else "").strip().replace(" ", "")
    if not text:
        return None, "monto vacio"
    if _GROUPED.match(text):
        text = text.replace(".", "").replace(",", ".")
    elif "," in text and "." not in text:
        text = text.replace(",", ".")
    elif text.count(".") > 1:
        return None, "monto invalido"
    try:
        value = Decimal(text)
    except InvalidOperation:
        return None, "monto invalido"
    if value <= 0:
        return None, "el monto tiene que ser mayor a cero"
    if value > max_amount:
        return None, "monto demasiado grande"
    canonical = format(value.quantize(Decimal("0.01")), "f")
    if not _CANONICAL.match(canonical):
        return None, "monto invalido"
    return canonical, None


def display_amount(canonical: object) -> str:
    text = str(canonical if canonical is not None else "").strip()
    if not text:
        return ""
    if "," in text and "." in text:
        return text
    try:
        value = Decimal(text.replace(",", "."))
    except InvalidOperation:
        return text
    integer, _, fraction = format(value, "f").partition(".")
    grouped = f"{int(integer):,}".replace(",", ".")
    return f"{grouped},{fraction or '00'}"
