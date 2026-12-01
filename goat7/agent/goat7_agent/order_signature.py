"""Firma de orden (fase 1b). Verifica ECDSA P-256 sobre la cadena canonica.

Sin clave publica configurada el chequeo es tolerante (solo log): el servidor clon no firma por
defecto. Con `SILVER_ORDER_PUBKEY` (PEM) y `SILVER_ORDER_ENFORCE=1` un pago sin firma valida no
cruza el gate.
"""

from __future__ import annotations

import base64
import binascii
import datetime as dt
import logging
import os
from typing import Any

log = logging.getLogger("goat7.order_sig")

PUBKEY_PEM = os.environ.get("SILVER_ORDER_PUBKEY", "")
ENFORCE = os.environ.get("SILVER_ORDER_ENFORCE", "").strip().lower() in {"1", "true", "yes", "on"}
MAX_AGE_S = int(os.environ.get("SILVER_ORDER_MAX_AGE_S", "300"))
FUTURE_SKEW_S = 60


def enforce_enabled() -> bool:
    return ENFORCE


def _decode_pubkey_pem(raw: str | None) -> str:
    """Acepta PEM directo (con saltos o \\n escapados) o PEM codificado en base64 de una sola línea."""
    value = str(raw or "").strip().replace("\\n", "\n")
    if not value:
        return ""
    if "-----BEGIN" in value:
        return value
    try:
        decoded = base64.b64decode(value, validate=True).decode("utf-8").strip()
    except (binascii.Error, UnicodeDecodeError):
        return ""
    return decoded if "-----BEGIN" in decoded else ""


def _parse_signed_at(value: Any) -> dt.datetime | None:
    if isinstance(value, (int, float)):
        return dt.datetime.fromtimestamp(float(value), tz=dt.timezone.utc)
    text = str(value or "").strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = dt.datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.timezone.utc)
    return parsed.astimezone(dt.timezone.utc)


def canonical_string(data: dict[str, Any], signed_at: str) -> str:
    destination = data.get("destination") if isinstance(data.get("destination"), dict) else {}
    fields = [
        "v1",
        str(data.get("externalId") or ""),
        str(data.get("amount") or ""),
        str(data.get("currency") or ""),
        str(destination.get("destinationAccount") or data.get("destinationAccount") or ""),
        str(destination.get("destinationBankCode") or data.get("destinationBankCode") or ""),
        str(data.get("executionRail") or ""),
        signed_at,
    ]
    return "|".join(fields)


def verify_order(
    envelope: Any,
    expected: dict[str, Any] | None = None,
    *,
    pubkey_pem: str | None = None,
) -> tuple[bool, str]:
    if not envelope:
        return False, "no_envelope"
    if not isinstance(envelope, dict):
        return False, "no_envelope"
    signature = str(envelope.get("signature") or "").strip()
    signed_at_raw = envelope.get("signedAt")
    if not signature:
        return False, "missing_signature"
    pem = _decode_pubkey_pem(pubkey_pem if pubkey_pem is not None else PUBKEY_PEM)
    if not pem:
        return False, "no_public_key"
    signed_at = _parse_signed_at(signed_at_raw)
    if signed_at is None:
        return False, "bad_signed_at"
    now = dt.datetime.now(dt.timezone.utc)
    age = (now - signed_at).total_seconds()
    if age > MAX_AGE_S:
        return False, "stale"
    if age < -FUTURE_SKEW_S:
        return False, "future"
    canonical = str(envelope.get("canonical") or "")
    if not canonical:
        data = envelope.get("data") if isinstance(envelope.get("data"), dict) else envelope
        canonical = canonical_string(data, str(signed_at_raw))
    if isinstance(expected, dict) and expected:
        expected_canonical = canonical_string(expected, str(signed_at_raw))
        if canonical != expected_canonical:
            return False, "canonical_mismatch"
    try:
        from cryptography.exceptions import InvalidSignature
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import ec

        key = serialization.load_pem_public_key(pem.encode("utf-8"))
        if not isinstance(key, ec.EllipticCurvePublicKey) or not isinstance(key.curve, ec.SECP256R1):
            return False, "no_public_key"
        key.verify(
            base64.b64decode(signature),
            canonical.encode("utf-8"),
            ec.ECDSA(hashes.SHA256()),
        )
        return True, "valid"
    except InvalidSignature:
        return False, "bad_signature"
    except Exception as error:  # noqa: BLE001
        log.warning("firma de orden no verificable: %s", error)
        return False, "verify_error"
