"""Banner de fallo y link de reporte al panel. Mismo contrato que el original."""

from __future__ import annotations

from urllib.parse import urlencode

from .config import ALREADY_SENT, SUPPORT_PATH


def report_url(panel_url: str, version: str, device: str | None, order: str | None) -> str:
    params = {"source": "exe", "version": version}
    if device:
        params["device"] = device
    if order:
        params["order"] = order
    return f"{panel_url.rstrip('/')}{SUPPORT_PATH}?{urlencode(params)}"


def payment_failure(data: dict) -> dict[str, str] | None:
    if str(data.get("status") or "") != "failed":
        return None
    if str(data.get("failureCode") or "") == ALREADY_SENT:
        return None
    reference = str(data.get("reference") or "").strip()
    order = reference or None
    title = f"Fallo el pago de la orden ...{order[-6:]}" if order else "Fallo un pago"
    amount = f"{str(data.get('currency') or '').strip()} {str(data.get('amount') or '').strip()}".strip()
    subtitle = " . ".join(part for part in (amount, "Reportalo y lo miramos.") if part)
    return {"title": title, "subtitle": subtitle, "order": order or ""}
