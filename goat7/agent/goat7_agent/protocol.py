"""Nombres de eventos y constructores de payload. Un solo lugar para el contrato."""

from __future__ import annotations

from typing import Any, Iterable

STEP_EXECUTE = "step.execute"
STEP_RESULT = "step.result"
QUEUE_STATUS = "queue.status"
QUEUE_CONFIRM_REQUIRED = "queue.confirm_required"
QUEUE_CONFIRM = "queue.confirm"
CREDENTIALS_NEEDED = "credentials.needed"
CREDENTIALS_LOADED = "credentials.loaded"
ACCOUNTS_AVAILABLE = "accounts.available"
MESSAGE_REJECTED = "message.rejected"
EXECUTION_FINISHED = "execution.finished"
PAYMENT_INITIATE = "payment.initiate"
PAYMENT_2FA_CODE = "payment.2fa.code"
PAYMENT_2FA_REQUEST = "payment.2fa.request"
PAYMENT_2FA_THRESHOLDS = "payment.2fa.thresholds"
PAYMENT_2FA_THRESHOLDS_SET = "payment.2fa.thresholds.set"
PROFILE = "profile"
PROFILE_GET = "profile.get"
BANK_ACCOUNT_BANKS = "bank-account.banks"
BANK_ACCOUNT_CREATE = "bank-account.create"
BANK_ACCOUNT_CREATED = "bank-account.created"
BANK_ACCOUNT_MOVE = "bank-account.move"
BANK_ACCOUNT_MOVED = "bank-account.moved"
DEVICES_ANNOUNCE = "devices.announce"
RECON_CAPTURE = "recon.capture"
RECON_SCREENSHOT = "recon.screenshot"


def step_result(
    execution_id: str,
    step_id: str,
    *,
    ok: bool,
    reads: dict[str, Any] | None = None,
    failed_index: int | None = None,
    error: dict[str, str] | None = None,
    xml: str | None = None,
    captures: list[dict[str, Any]] | None = None,
    timings: list[dict[str, Any]] | None = None,
    terminal_status: str | None = None,
    failure_reason: str | None = None,
    provider_payment_id: str | None = None,
    screenshot_b64: str | None = None,
) -> dict[str, Any]:
    data: dict[str, Any] = {
        "executionId": execution_id,
        "stepId": step_id,
        "ok": bool(ok),
    }
    if reads is not None:
        data["reads"] = reads
    if failed_index is not None:
        data["failedIndex"] = failed_index
    if error is not None:
        data["error"] = {"type": str(error.get("type") or "Error"), "message": str(error.get("message") or "")}
    if xml is not None:
        data["xml"] = xml
    if captures:
        data["captures"] = captures
    if timings is not None:
        data["timings"] = timings
    if terminal_status is not None:
        data["terminalStatus"] = terminal_status
    if failure_reason is not None:
        data["failureReason"] = failure_reason
    if provider_payment_id is not None:
        data["providerPaymentId"] = provider_payment_id
    if screenshot_b64 is not None:
        data["screenshotB64"] = screenshot_b64
    return data


def devices_announce(devices: Iterable[dict[str, Any]], capabilities: Iterable[str] | None = None) -> dict[str, Any]:
    data: dict[str, Any] = {"devices": list(devices)}
    caps = [cap for cap in (capabilities or []) if cap]
    if caps:
        data["capabilities"] = caps
    return data


def queue_confirm(execute: Iterable[str], discard: Iterable[str]) -> dict[str, Any]:
    return {"execute": list(execute), "discard": list(discard)}


def payment_initiate(
    account_ref: str,
    amount: str,
    execution_rail: str,
    dry_run: bool,
    two_factor_code: str | None = None,
    destination: dict[str, str] | None = None,
) -> dict[str, Any]:
    data: dict[str, Any] = {
        "accountRef": account_ref,
        "amount": amount,
        "executionRail": execution_rail,
        "dryRun": bool(dry_run),
    }
    if two_factor_code:
        data["twoFactorCode"] = two_factor_code
    if destination:
        data.update({key: value for key, value in destination.items() if value})
    return data


def credentials_loaded(account_refs: Iterable[str]) -> dict[str, Any]:
    return {"accountRefs": sorted(set(account_refs))}


def recon_capture(
    bank_slug: str,
    session_id: str,
    payment_index: int,
    app_version: str,
    *,
    rail: str | None = None,
    channel: str | None = None,
    start_url: str | None = None,
    captures: list[dict[str, Any]] | None = None,
    done: bool = False,
) -> dict[str, Any]:
    data: dict[str, Any] = {
        "bankSlug": bank_slug,
        "sessionId": session_id,
        "paymentIndex": payment_index,
        "appVersion": app_version,
        "done": bool(done),
    }
    if rail:
        data["rail"] = rail
    if channel:
        data["channel"] = channel
    if start_url:
        data["startUrl"] = start_url
    if captures:
        data["captures"] = captures
    return data


def recon_screenshot(
    bank_slug: str,
    session_id: str,
    payment_index: int,
    seq: int,
    jpg_b64: str,
) -> dict[str, Any]:
    return {
        "bankSlug": bank_slug,
        "sessionId": session_id,
        "paymentIndex": payment_index,
        "seq": seq,
        "jpgB64": jpg_b64,
    }
