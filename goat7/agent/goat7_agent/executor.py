"""Motor de primitivas: whitelist, reads, capturas, timings y scrub de secretos."""

from __future__ import annotations

import base64
import gzip
import io
import logging
import re
import threading
import time
import unicodedata
from typing import Any

from .driver import ElementNotFound

log = logging.getLogger("goat7.step")

CAPTURE_MAX_ITEMS = 16
CAPTURE_MAX_B64 = 262144
CAPTURE_SETTLE_S = 0.3
TIMINGS_MAX_ITEMS = 64
TIMING_OP_MAX_LEN = 48
TIMING_MS_MAX = 600000
SCREENSHOT_MAX_B64 = 2097152
RECEIPT_DIAG_READ_KEY = "receiptDiag"
FAILURE_SHOT_MAX_W = 720
FAILURE_SHOT_JPEG_Q = 55
FAILURE_SHOT_MAX_B64 = 1048576
REDACTED = "[REDACTED SL-1496]"
MIN_SECRET_LEN = 4

MUTATING_OPS = frozenset(
    {
        "click",
        "tap_child_desc",
        "scroll_to_end",
        "tap_id_text",
        "scroll_to_desc",
        "select_spinner_option",
        "press_sequentially",
        "tap",
        "tap_center",
        "tap_text",
        "select_option",
        "tap_edittext",
        "tap_if_present",
        "tap_desc",
        "tap_center_text",
        "tap_fraction",
        "start_app",
        "type_edittext_hint",
        "scroll_to_text",
        "goto",
        "type_edittext",
        "tap_xpath_if_present",
        "trace_screen",
        "fill",
        "tap_first_desc",
        "tap_corner_fab",
        "stop_app",
        "tap_topleft_clickable",
        "tap_xpath",
        "back",
        "tap_topright_clickable",
        "tap_text_if_present",
        "hide_keyboard_if_shown",
        "type_text",
    }
)

_SECRETS_LOCK = threading.Lock()
_SECRETS: list[str] = []

_PASSWORD_NODE_RE = re.compile(r'password="true"|resource-id="[^"]*(?:password|clave|contrase)[^"]*"', re.I)
_TEXT_ATTR_RE = re.compile(r'(\b(?:text|content-desc)=")([^"]*)(")')
_INPUT_RE = re.compile(r"<input\b[^>]*>", re.I)
_INPUT_VALUE_RE = re.compile(r'(value=")([^"]*)(")', re.I)
_PASSWORD_INPUT_RE = re.compile(r'type="password"', re.I)


def registrar_secreto(valor: str) -> None:
    text = str(valor or "")
    if len(text) < MIN_SECRET_LEN:
        return
    with _SECRETS_LOCK:
        if text not in _SECRETS:
            _SECRETS.append(text)


def olvidar_secretos() -> None:
    with _SECRETS_LOCK:
        _SECRETS.clear()


def _secretos() -> list[str]:
    with _SECRETS_LOCK:
        return list(_SECRETS)


def scrub_credentials_xml(xml: str) -> str:
    if not xml:
        return xml

    def redact_node(match: re.Match[str]) -> str:
        node = match.group(0)
        if not _PASSWORD_NODE_RE.search(node):
            return node
        return _TEXT_ATTR_RE.sub(lambda m: f"{m.group(1)}{REDACTED}{m.group(3)}", node)

    text = re.sub(r"<node\b[^>]*?/?>", redact_node, xml)
    secrets = _secretos()
    if secrets:
        for secret in secrets:
            text = text.replace(secret, REDACTED)
    return text


def scrub_credentials_html(html: str) -> str:
    if not html:
        return html
    try:
        from lxml import html as lxml_html

        doc = lxml_html.fromstring(html)
        for element in doc.xpath("//input"):
            if "value" in element.attrib:
                element.attrib["value"] = REDACTED if _PASSWORD_INPUT_RE.search(
                    (element.attrib.get("type") or "").lower()
                ) else ""
        text = lxml_html.tostring(doc, encoding="unicode")
    except Exception:  # noqa: BLE001
        text = _INPUT_RE.sub(lambda m: _INPUT_VALUE_RE.sub(r"\1\3", m.group(0)), html)
    for secret in _secretos():
        text = text.replace(secret, REDACTED)
    return text


def scrub_credentials(content: str, fmt: str) -> str:
    return scrub_credentials_html(content) if fmt == "html" else scrub_credentials_xml(content)


def scrub_trace(content: str, fmt: str, app_package: str = "") -> str:
    return scrub_credentials(content, fmt)


def capture_format(driver: Any) -> str:
    return str(getattr(driver, "capture_format", "xml") or "xml")


def dump_screen(driver: Any) -> str:
    dump = getattr(driver, "dump", None)
    if callable(dump):
        return str(dump() or "")
    dump_xml = getattr(driver, "dump_xml", None)
    return str(dump_xml() or "") if callable(dump_xml) else ""


def dump_scrubbed(driver: Any) -> str:
    try:
        return scrub_trace(dump_screen(driver), capture_format(driver))
    except Exception:  # noqa: BLE001
        return ""


def _encode_capture(content: str, index: int, op: str, fmt: str) -> dict[str, Any] | None:
    content = scrub_trace(content, fmt)
    blob = base64.b64encode(gzip.compress(content.encode("utf-8"))).decode("ascii")
    if len(blob) > CAPTURE_MAX_B64:
        log.warning("traza #%s (%s) descartada: %s > %s bytes", index, op, len(blob), CAPTURE_MAX_B64)
        return None
    return {"index": index, "op": op, "xmlGz": blob}


def _capture(driver: Any, index: int, op: str) -> dict[str, Any] | None:
    try:
        time.sleep(CAPTURE_SETTLE_S)
        content = dump_screen(driver)
        if not content:
            return None
        return _encode_capture(content, index, op, capture_format(driver))
    except Exception as error:  # noqa: BLE001
        log.warning("traza #%s (%s) fallo: %s", index, op, error)
        return None


def _sin_acentos(text: str) -> str:
    return "".join(
        char for char in unicodedata.normalize("NFD", text) if unicodedata.category(char) != "Mn"
    ).lower()


def value_after(texts: list[str], label: str, prefix: bool = False, timeout: float = 0) -> str:
    if not label:
        return ""
    goal = _sin_acentos(label)
    deadline = time.monotonic() + max(0.0, timeout)
    while True:
        for index, raw in enumerate(texts):
            text = str(raw or "")
            normalized = _sin_acentos(text)
            if goal not in normalized:
                continue
            position = normalized.index(goal) + len(goal)
            remainder = text[position:].strip(" :\t\n")
            if remainder:
                return remainder
            if index + 1 < len(texts):
                return str(texts[index + 1]).strip()
            return ""
        if time.monotonic() >= deadline:
            return ""
        time.sleep(0.3)


def value_in_desc(descs: list[str], prefix: str) -> str:
    goal = _sin_acentos(prefix)
    for raw in descs:
        text = str(raw or "")
        normalized = _sin_acentos(text)
        if goal and goal in normalized:
            position = normalized.index(goal) + len(goal)
            return text[position:].strip(" :-\t")
    return ""


def _app_package(driver: Any) -> str:
    return str(getattr(driver, "app_package", "") or "")


def _run_primitive(driver: Any, prim: dict[str, Any]) -> Any:
    op = str(prim.get("op") or "")
    args = dict(prim.get("args") or {})
    ops = getattr(driver, "OPS", None)
    if ops is not None and op not in ops:
        raise ValueError(f"op no permitida en este driver: {op!r}")

    if op == "trace_screen":
        return True
    if op == "value_after":
        label = str(args.get("label") or "")
        prefix = bool(args.get("prefix") or False)
        timeout = float(args.get("timeout") or 0)
        source = driver.screen_descs if args.get("desc") else driver.screen_texts
        value = value_after(source(), label, prefix)
        deadline = time.monotonic() + timeout
        while not value and time.monotonic() < deadline:
            time.sleep(0.3)
            value = value_after(source(), label, prefix)
        return value
    if op == "tap_if_present":
        resource_id = args.get("resource_id")
        timeout = float(args.get("timeout") or 1)
        if resource_id and driver.exists(resource_id, timeout=timeout):
            driver.tap(resource_id, timeout=timeout)
        return True
    if op == "get_text_join":
        ids = args.get("resource_ids") or []
        timeout = float(args.get("timeout") or 10)
        parts: list[str] = []
        for index, resource_id in enumerate(ids):
            try:
                parts.append(driver.get_text(resource_id, timeout=timeout if index == 0 else 1))
            except Exception:  # noqa: BLE001
                if index == 0:
                    raise
        return "".join(parts)
    if op == "tap_text_if_present":
        text = str(args.get("text") or "")
        timeout = float(args.get("timeout") or 1)
        if text and driver.wait_text(text, timeout=timeout):
            driver.tap_text(text, timeout=timeout)
        return True
    if op == "tap_xpath_if_present":
        xpath = str(args.get("xpath") or "")
        timeout = float(args.get("timeout") or 1)
        if xpath and driver.exists_xpath(xpath, timeout=timeout):
            driver.tap_xpath(xpath, timeout=timeout)
        return True
    if op == "screenshot_b64":
        return (driver.screenshot_b64(), "")
    if op == "tap_first_desc":
        labels = args.get("labels") or []
        timeout = float(args.get("timeout") or 1)
        for label in labels:
            if driver.exists_desc(label, timeout=timeout):
                driver.tap_desc(label, timeout=timeout)
                return True
        raise ElementNotFound(f"ninguno de los content-desc: {labels!r}")

    method = getattr(driver, op, None)
    if not callable(method):
        raise ValueError(f"op no permitida: {op!r}")
    return method(**args)


def _timing_item(op: str, ms: int, ok: bool) -> dict[str, Any]:
    return {
        "op": op[:TIMING_OP_MAX_LEN],
        "ms": max(0, min(int(ms), TIMING_MS_MAX)),
        "ok": bool(ok),
    }


def _attach_timings(out: dict[str, Any], items: list[dict[str, Any]], collect: bool) -> None:
    if collect and items:
        out["timings"] = items[:TIMINGS_MAX_ITEMS]


def _attach_captures(out: dict[str, Any], captures: list[dict[str, Any]], dropped: int) -> None:
    if not captures:
        return
    if dropped:
        log.warning("traza recortada: se descartaron las %s capturas mas viejas del step", dropped)
    out["captures"] = list(captures)


def _failure_shot(driver: Any) -> str | None:
    try:
        raw = driver.screenshot_b64()
        from PIL import Image

        image = Image.open(io.BytesIO(base64.b64decode(raw)))
        if image.width > FAILURE_SHOT_MAX_W:
            ratio = FAILURE_SHOT_MAX_W / image.width
            image = image.resize((FAILURE_SHOT_MAX_W, int(image.height * ratio)))
        buffer = io.BytesIO()
        image.convert("RGB").save(buffer, format="JPEG", quality=FAILURE_SHOT_JPEG_Q)
        blob = base64.b64encode(buffer.getvalue()).decode("ascii")
        if len(blob) > FAILURE_SHOT_MAX_B64:
            return None
        return blob
    except Exception:  # noqa: BLE001
        return None


def _attach_failure_shot(out: dict[str, Any], driver: Any, capture_xml: bool) -> None:
    if not capture_xml:
        return
    shot = _failure_shot(driver)
    if shot:
        out["screenshotB64"] = shot


capture_screen = _capture
attach_failure_shot = _attach_failure_shot
capture_failure_shot = _failure_shot


def diagnose_notices(driver: Any, notices: list[dict[str, Any]] | None) -> tuple[str, str]:
    """¿Hay en pantalla un CARTEL del banco que explique el fallo? → (code, mensaje) o (None, None).

    `notices` lo declara el ADAPTER y baja en el step (`StepNotice`: {code, contains, detailPrefix}),
    así que este módulo sigue sin saber nada de bancos y sumar el cartel de un banco nuevo no obliga
    a republicar el `.exe`. Se llama SÓLO cuando alguna lectura del step volvió vacía —o sea, sólo
    cuando ya salió mal—, así que el camino feliz no paga ni un dump de más."""
    notice, mensaje = match_notice(driver, notices)
    if notice:
        return str(notice.get("code")), mensaje
    return (None, None)


def match_notice(
    driver: Any, notices: list[dict[str, Any]] | None
) -> tuple[dict[str, Any] | None, str | None]:
    """Como `diagnose_notices`, pero devuelve el `StepNotice` que matcheó (no sólo su `code`), para
    quien necesite sus otros campos (`keepsSessionCode`). → (notice, mensaje) o (None, None)."""
    if not notices:
        return (None, None)
    try:
        pantalla = list(driver.screen_texts())
        if hasattr(driver, "screen_descs"):
            pantalla += list(driver.screen_descs())
    except Exception:  # noqa: BLE001
        return (None, None)
    normalizada = [(_sin_acentos(x), x) for x in pantalla if x]
    for notice in notices:
        aguja = _sin_acentos(notice.get("contains") or "")
        if not aguja or not notice.get("code"):
            continue
        hit = next((orig for norm, orig in normalizada if aguja in norm), None)
        if hit is None:
            continue
        mensaje = hit.strip()
        prefijo = _sin_acentos(notice.get("detailPrefix") or "")
        if prefijo:
            detalle = next((orig for norm, orig in normalizada if norm.startswith(prefijo)), None)
            if detalle:
                mensaje = f"{mensaje} ({detalle.strip()})"
        return (notice, mensaje[:200])
    return (None, None)


def _notice_hit(notices: list[dict[str, Any]], value: Any) -> bool:
    normalized = _sin_acentos(str(value or ""))
    if not normalized:
        return False
    for notice in notices:
        needle = _sin_acentos(str(notice.get("contains") or ""))
        if needle and needle in normalized:
            return True
    return False


def execute_step(
    driver: Any,
    primitives: list[dict[str, Any]],
    capture_xml: bool = False,
    notices: list[dict[str, Any]] | None = None,
    collect_timings: bool = False,
) -> dict[str, Any]:
    reads: dict[str, Any] = {}
    captures: list[dict[str, Any]] = []
    dropped = 0
    timing_items: list[dict[str, Any]] = []

    for index, prim in enumerate(primitives or []):
        op = str(prim.get("op") or "")
        started = time.monotonic()
        try:
            value = _run_primitive(driver, prim)
        except Exception as error:  # noqa: BLE001
            elapsed = int((time.monotonic() - started) * 1000)
            timing_items.append(_timing_item(op, elapsed, False))
            if prim.get("optional"):
                log.warning("primitiva #%s (%s) optional fallo tras %s ms: %s", index, op, elapsed, error)
                continue
            xml = ""
            fmt = capture_format(driver)
            try:
                xml = dump_screen(driver)
            except Exception:  # noqa: BLE001
                xml = ""
            if capture_xml and xml:
                cap = _encode_capture(xml, index, op, fmt)
                if cap:
                    captures.append(cap)
            log.warning("primitiva #%s (%s) fallo: %s", index, op, error)
            error_type = type(error).__name__
            message = str(error)
            code, detail = diagnose_notices(driver, notices)
            if code:
                log.warning("el banco explica el fallo (%s): %s", code, detail)
                error_type, message = code, detail
            out: dict[str, Any] = {
                "ok": False,
                "failedIndex": index,
                "error": {"type": error_type, "message": message},
                "reads": reads,
                "xml": scrub_trace(xml, fmt, _app_package(driver)),
            }
            _attach_failure_shot(out, driver, capture_xml)
            _attach_captures(out, captures, dropped)
            _attach_timings(out, timing_items, collect_timings)
            return out

        elapsed = int((time.monotonic() - started) * 1000)
        timing_items.append(_timing_item(op, elapsed, True))
        if capture_xml and op in MUTATING_OPS:
            cap = _capture(driver, index, op)
            if cap:
                if len(captures) == CAPTURE_MAX_ITEMS:
                    dropped += 1
                else:
                    captures.append(cap)
        if op == "screenshot_b64":
            value, diag = value
            if diag:
                reads[RECEIPT_DIAG_READ_KEY] = diag
        read_key = prim.get("readKey")
        if read_key is not None:
            reads[str(read_key)] = value

    lectura_vacia = any(value == "" for value in reads.values())
    lectura_falsa = bool(notices) and any(_notice_hit(notices, value) for value in reads.values())
    if lectura_vacia or lectura_falsa:
        code, message = diagnose_notices(driver, notices)
        if code:
            log.warning("el banco rechazo la operacion (%s): %s", code, message)
            out = {
                "ok": False,
                "failedIndex": len(primitives or []),
                "error": {"type": code, "message": message},
                "reads": reads,
                "xml": dump_scrubbed(driver),
            }
            _attach_failure_shot(out, driver, capture_xml)
            _attach_captures(out, captures, dropped)
            _attach_timings(out, timing_items, collect_timings)
            return out

    out = {"ok": True, "reads": reads}
    _attach_captures(out, captures, dropped)
    _attach_timings(out, timing_items, collect_timings)
    return out
