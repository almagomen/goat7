"""Rail stepped: un runner por telefono, login/confirm sobre uiautomator2.

El servidor declara todo el flujo en `args`; el agente resuelve secretos LOCAL y nunca los manda.
La guarda de no-reenvio se escribe a disco ANTES del toque irreversible.
"""

from __future__ import annotations

import logging
import re
import threading
import time
from typing import Any

from . import config, order_signature, secrets_schema, sent_guard, step_executor
from .driver import DeviceDriver, ElementNotFound
from .twofa_entry import (
    _enter_otp_boxes,
    _fill_field,
    _probe_marker,
    _probe_selector,
    _resolve_secret,
    _tap_first_selector,
    _tap_selector,
    _wait_any_text,
    enter_2fa,
    resolve_totp,
)

log = logging.getLogger("goat7.stepped")

U2_LENTO_S = 5
STEP_ESPERA_CHEQUEO_S = 30
_PROBE_2FA_S = 10
_PROBE_2FA_OBLIGATORIO_S = 25
_POST_SEND_SETTLE_S = 1.5
_ABORT_PROBE_S = 1
_CIERRE_DIALOGO_S = 0.8
_VENTANA_DESCARTE_S = 5
_REENVIO_PAUSA_S = 1.5
_RELECTURA_ID_S = 5
_RELECTURA_ID_PAUSA_S = 0.5
RESONDEO_COMPROBANTE_S = 3


def _avisar_si_lento(que: str, serial: str, inicio: float) -> None:
    segundos = time.monotonic() - inicio
    if segundos >= U2_LENTO_S:
        log.warning("%s en %s tardo %.1f s", que, serial, segundos)


def _probe_budget(two_fa: str | None) -> float:
    if two_fa == "static_credential":
        return _PROBE_2FA_OBLIGATORIO_S
    return _PROBE_2FA_S


def _id_de_operacion_valido(valor: Any) -> str:
    v = str(valor or "").strip()
    if re.search(r"[1-9A-Za-z]", v) and not v.endswith(":"):
        return v
    return ""


def result(
    status: str | None,
    failure_reason: str | None = None,
    provider_payment_id: str | None = None,
) -> dict[str, Any]:
    data: dict[str, Any] = {"status": status}
    if provider_payment_id:
        data["providerPaymentId"] = provider_payment_id
    if failure_reason:
        data["failureReason"] = failure_reason
    return data


def _hay_comprobante(
    driver: Any,
    success_marker: Any,
    texts: list[Any] | None,
    failure_text: str = "",
) -> bool:
    try:
        if success_marker and driver.exists(success_marker, timeout=RESONDEO_COMPROBANTE_S):
            if failure_text:
                title = driver.get_text(success_marker) or ""
                return failure_text.lower() not in title.lower()
            if texts:
                return _wait_any_text(driver, texts, timeout=RESONDEO_COMPROBANTE_S)
            return False
        if texts:
            return _wait_any_text(driver, texts, timeout=RESONDEO_COMPROBANTE_S)
        return False
    except Exception:  # noqa: BLE001
        return False


def _motivo_de_fallo(driver: Any, code: str | None, mensaje: str | None) -> str:
    if code:
        return f"{code}: {mensaje}"[:256]
    try:
        descs = driver.screen_descs() if hasattr(driver, "screen_descs") else []
        for line in list(driver.screen_texts()) + list(descs):
            if not line:
                continue
            if not re.match(r"^[A-Z]{2,4}\d{3,}\b", str(line).strip()):
                continue
            return f"bank_error: {str(line).strip()[:120]}"
    except Exception:  # noqa: BLE001
        return "no_receipt"
    return "no_receipt"


def _order_signature_error(data: dict[str, Any]) -> dict[str, Any] | None:
    expected = data.get("orderMeta") if isinstance(data.get("orderMeta"), dict) else None
    ok, reason = order_signature.verify_order(data.get("orderSignature"), expected=expected)
    log.info(
        "order_sig execution=%s ok=%s reason=%s enforce=%s",
        data.get("executionId"),
        ok,
        reason,
        order_signature.enforce_enabled(),
    )
    if order_signature.enforce_enabled() and not ok:
        return {
            "ok": False,
            "error": {
                "type": "OrderSignatureInvalid",
                "message": f"order signature {reason} (SL-1577)",
            },
        }
    return None


class SteppedRunner:
    """Ejecuta steps del rail stepped contra un device. Un runner por telefono."""

    def __init__(self, serial: str, fingerprint: str | None = None) -> None:
        self.serial = serial
        self.fingerprint = fingerprint
        self._driver: DeviceDriver | None = None
        self._guard = sent_guard.SentGuard(config.SENT_GUARD_FILE)
        self._sent_confirms: set[str] = set()
        self._lock = threading.Lock()
        self._chequeo_ok = True

    def get_driver(self) -> DeviceDriver:
        if self._driver is None:
            self._driver = DeviceDriver(self.serial)
        return self._driver

    def drop_driver(self) -> None:
        self._driver = None

    def mantener_vivo(self) -> bool:
        if not self._lock.acquire(blocking=False):
            return False
        inicio = time.monotonic()
        try:
            self.get_driver().d.info
            _avisar_si_lento("chequeo de uiautomator2", self.serial, inicio)
            if not self._chequeo_ok:
                log.warning("uiautomator2 de %s volvio a responder", self.serial)
            self._chequeo_ok = True
            return True
        except Exception as error:  # noqa: BLE001
            if self._chequeo_ok:
                log.warning(
                    "uiautomator2 de %s no respondio al chequeo tras %.1f s: %s",
                    self.serial,
                    time.monotonic() - inicio,
                    str(error)[:300],
                )
            self._chequeo_ok = False
            self.drop_driver()
            return False
        finally:
            self._lock.release()

    def run_step(self, data: dict[str, Any], *, pin: str = "", twofa_mode: str = "totp") -> dict[str, Any]:
        inicio = time.monotonic()
        if not self._lock.acquire(timeout=STEP_ESPERA_CHEQUEO_S):
            log.warning(
                "step %s: el chequeo de uiautomator2 de %s no termino en %s s",
                data.get("stepId"),
                self.serial,
                STEP_ESPERA_CHEQUEO_S,
            )
            return {
                "ok": False,
                "error": {
                    "type": "DeviceBusy",
                    "message": "el telefono esta reiniciando uiautomator2; el pago queda en espera",
                },
            }
        try:
            _avisar_si_lento("esperar el chequeo de uiautomator2", self.serial, inicio)
            return self._run_step(data, pin=pin, twofa_mode=twofa_mode)
        finally:
            self._lock.release()

    def _run_step(self, data: dict[str, Any], *, pin: str, twofa_mode: str) -> dict[str, Any]:
        special = data.get("special")
        dry_run = bool(data.get("dryRun", True))
        args = data.get("args") or {}
        expected = data.get("expected") or {}
        primitives = data.get("primitives") or []
        notices = data.get("notices")
        driver = self.get_driver()
        try:
            if special == "login":
                return self._run_login(driver, args, pin)
            if special == "confirm":
                rechazo = _order_signature_error(data)
                if rechazo:
                    return rechazo
                return self._run_confirm(
                    driver,
                    args,
                    expected,
                    dry_run,
                    twofa_mode,
                    data.get("executionId"),
                    notices=notices,
                )
            return step_executor.execute_step(
                driver,
                primitives,
                capture_xml=bool(data.get("captureXml")),
                notices=notices,
                collect_timings=bool(data.get("collectTimings")),
            )
        except Exception as error:  # noqa: BLE001
            log.exception("step %s fallo", data.get("stepId"))
            out: dict[str, Any] = {
                "ok": False,
                "error": {"type": type(error).__name__, "message": str(error)},
                "xml": step_executor.dump_scrubbed(driver),
            }
            step_executor.attach_failure_shot(out, driver, bool(data.get("captureXml")))
            return out

    # -- login -----------------------------------------------------------

    def _run_login(self, driver: Any, args: dict[str, Any], pin: str) -> dict[str, Any]:
        method = args.get("method") or args
        if not isinstance(method, dict):
            method = args
        kind = str(method.get("kind") or "pin_keypad")
        if kind == "none":
            return {"ok": True, "reads": {}}
        if kind == "typed_fields":
            return self._run_login_typed(driver, method, pin)
        return self._run_login_pin_keypad(driver, method, pin)

    def _run_login_pin_keypad(self, driver: Any, spec: dict[str, Any], pin: str) -> dict[str, Any]:
        pin = str(pin or "").strip() or _resolve_secret(spec.get("secret"), self.fingerprint)
        pin = str(pin or "").strip()
        if not pin:
            return {
                "ok": False,
                "error": {
                    "type": "ConfigError",
                    "message": "sin PIN local (ni LEMON_PIN ni el llavero)",
                },
            }
        key_template = str(spec.get("keyTemplate") or "key-{d}")
        wait_gone = str(spec.get("waitGone") or "key-1")
        for digit in str(pin):
            key = key_template.format(d=digit)
            try:
                if not driver.exists(key, timeout=5):
                    continue
                driver.tap(key, timeout=2)
            except ElementNotFound:
                continue
        driver.wait_gone(wait_gone, timeout=10)
        return {"ok": True, "reads": {}}

    def _run_login_typed(self, driver: Any, spec: dict[str, Any], pin: str) -> dict[str, Any]:
        open_spec = spec.get("open") or {}
        pkg = open_spec.get("package")
        if pkg:
            driver.stop_app(pkg)
            driver.start_app(pkg)
            driver.wait_package(pkg, timeout=float(open_spec.get("timeout", 20)))
        for pre in spec.get("pre") or []:
            at = pre.get("at")
            if at and not _probe_selector(driver, at, timeout=float(pre.get("timeout", 4))):
                continue
            _tap_selector(driver, pre.get("tap"))
        form = spec.get("formMarker")
        home = spec.get("homeMarker")
        if form and not _probe_marker(driver, form, timeout=12):
            if home and _probe_marker(driver, home, timeout=2):
                return {"ok": True, "reads": {}}
            return self._login_failed(driver, "no aparecio el form de login")
        for guard in spec.get("abortIf") or []:
            if not _probe_selector(driver, guard.get("at"), timeout=float(guard.get("timeout", 1))):
                continue
            code = str(guard.get("code") or "LoginError")
            message = str(guard.get("message") or "el banco rechazo el login")
            out: dict[str, Any] = {
                "ok": False,
                "error": {"type": code, "message": message},
            }
            cap = step_executor.capture_screen(driver, 0, "login_failed")
            if cap:
                out["captures"] = [cap]
            return out
        for field in spec.get("fields") or []:
            secret_ref = field.get("secret")
            value = _resolve_secret(secret_ref, self.fingerprint)
            if not value and secret_ref == "bmg_pass":
                value = str(pin or "").strip()
            if not value:
                return {
                    "ok": False,
                    "error": {
                        "type": "ConfigError",
                        "message": f"falta el secreto {secret_ref!r} en el llavero",
                    },
                }
            _fill_field(driver, field.get("target"), value)
        if spec.get("submit"):
            _tap_selector(driver, spec.get("submit"))
        if spec.get("deviceAuth"):
            self._enter_device_auth(driver, spec.get("deviceAuth"))
        if home and not _probe_marker(driver, home, timeout=25):
            return self._login_failed(driver, "no llego al inicio del banco")
        return {"ok": True, "reads": {}}

    def _login_failed(self, driver: Any, message: str) -> dict[str, Any]:
        out: dict[str, Any] = {
            "ok": False,
            "error": {"type": "LoginError", "message": message},
            "xml": step_executor.dump_scrubbed(driver),
        }
        cap = step_executor.capture_screen(driver, 0, "login_failed")
        if cap:
            out["captures"] = [cap]
        return out

    def _enter_device_auth(self, driver: Any, spec: dict[str, Any]) -> None:
        at = spec.get("at")
        if at and not _probe_selector(driver, at, timeout=float(spec.get("timeout", 4))):
            return
        code = self._resolve_totp(spec.get("secret", "bmg_2fa"), "totp")
        if not code:
            return
        if spec.get("entry") == "field":
            _fill_field(driver, spec.get("field"), code)
        else:
            _enter_otp_boxes(driver, code)
        if spec.get("confirm"):
            _tap_selector(driver, spec.get("confirm"))

    # -- confirm ---------------------------------------------------------

    def _run_confirm(
        self,
        driver: Any,
        args: dict[str, Any],
        expected: dict[str, Any] | None = None,
        dry_run: bool = False,
        twofa_mode: str = "totp",
        execution_id: str | None = None,
        notices: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        if dry_run:
            return {"ok": True, "failureReason": "dry_run (stepped)"}
        if execution_id and (execution_id in self._sent_confirms or self._guard.contains(execution_id)):
            return {"ok": True, "terminalStatus": "failed", "failureReason": "already_sent"}
        for abort in args.get("abortIfPresent") or []:
            if not _probe_selector(driver, abort.get("selector"), timeout=_ABORT_PROBE_S):
                continue
            return {
                "ok": True,
                "terminalStatus": "failed",
                "failureReason": abort.get("reason"),
            }
        send_timeout = args.get("sendTimeout")
        consent = args.get("otpFromConsent")
        clave = ""
        if args.get("sendGesture") == "tap" and send_timeout:
            send_button = args.get("sendButton")
            primero = send_button[0] if isinstance(send_button, list) else send_button
            if not _probe_selector(driver, primero, timeout=float(send_timeout)):
                self._salir_sin_envio(driver, args.get("onSendTimeoutTap"), primero)
                raise ElementNotFound(f"el boton de envio no aparecio en {send_timeout}s")
            time.sleep(float(args.get("sendSettle", 0)))
            if consent:
                clave = self._clave_del_sms(driver, consent, primero)
        if execution_id:
            self._guard.mark(execution_id)
            self._sent_confirms.add(execution_id)
        if clave:
            try:
                _fill_field(driver, consent.get("field"), clave)
                if hasattr(driver, "hide_keyboard_if_shown"):
                    driver.hide_keyboard_if_shown()
                _tap_selector(driver, consent.get("submit"))
            except Exception as error:  # noqa: BLE001
                log.warning(
                    "fallo tipear la clave del SMS o tocar %s (%s); se sigue al comprobante",
                    consent.get("submit"),
                    type(error).__name__,
                )
        elif args.get("sendGesture") == "tap":
            try:
                _tap_first_selector(driver, args.get("sendButton"))
            except Exception as error:  # noqa: BLE001
                log.warning(
                    "no se pudo tocar %s (%s); se sigue al comprobante",
                    args.get("sendButton"),
                    type(error).__name__,
                )
            self._retocar_si_sigue(driver, args)
        else:
            driver.swipe_confirm(args.get("swipeButton"), args.get("swipeTrack"))
        post_send = args.get("postSendTapIfPresent")
        if post_send and not clave:
            try:
                time.sleep(_POST_SEND_SETTLE_S)
                if _probe_selector(driver, post_send, timeout=float(args.get("postSendTimeout", 3))):
                    _tap_selector(driver, post_send)
            except Exception as error:  # noqa: BLE001
                log.warning(
                    "postSendTapIfPresent fallo tras el envio (%s: %s); se sigue al comprobante",
                    type(error).__name__,
                    error,
                )
        two_fa = args.get("twoFa") or ("totp_keypad" if args.get("at2fa") else "none")
        twofa_capture: dict[str, Any] | None = None
        if two_fa != "none":
            try:
                twofa_capture = self._run_2fa_tras_envio(driver, two_fa, args, twofa_mode)
            except Exception as error:  # noqa: BLE001
                log.warning(
                    "el 2FA fallo tras el envio (%s: %s); se sigue al comprobante",
                    type(error).__name__,
                    error,
                )
                twofa_capture = step_executor.capture_screen(driver, 0, "2fa_error")
        success_text = args.get("successText", "")
        texts = success_text if isinstance(success_text, list) else [success_text]
        texts = [t for t in texts if t]
        success_marker = args.get("successMarker")
        success_timeout = float(args.get("successTimeout", 30))
        each = success_timeout if not success_marker or not texts else success_timeout / 2
        dismiss = args.get("dismissWhileWaiting")
        ok = False
        failure_text = str(args.get("failureText", ""))
        if success_marker:
            ok = bool(driver.exists(success_marker, timeout=each))
            if ok and failure_text:
                title = driver.get_text(success_marker) or ""
                ok = failure_text.lower() not in title.lower()
        if not ok and texts:
            if dismiss:
                ok = self._esperar_descartando(driver, texts, each, dismiss)
            else:
                ok = _wait_any_text(driver, texts, timeout=each)
        code, mensaje = "", ""
        if not ok:
            code, mensaje = step_executor.diagnose_notices(driver, notices)
        if not ok and not code and dismiss:
            self._descartar(driver, dismiss)
        if not ok and not code and _hay_comprobante(driver, success_marker, texts, failure_text):
            log.warning("el comprobante aparecio despues de la espera: el pago SI salio")
            ok = True
        provider_payment_id = (
            _id_de_operacion_valido(self._leer_id_comprobante(driver, args)) if ok else ""
        )
        if ok and args.get("requireReceiptId") and not provider_payment_id:
            provider_payment_id = self._releer_id_comprobante(driver, args)
        if ok and args.get("requireReceiptId") and not provider_payment_id:
            log.warning(
                "comprobante sin n de operacion: no se puede confirmar que el pago salio "
                "-> no_receipt (verificar en el banco, NO reintentar a ciegas)"
            )
            ok = False
        if not ok:
            reason = _motivo_de_fallo(driver, code, mensaje)
            out: dict[str, Any] = {
                "ok": True,
                "terminalStatus": "failed",
                "failureReason": reason,
            }
            capturas = [
                capture
                for capture in (
                    twofa_capture,
                    step_executor.capture_screen(driver, 1, "no_receipt"),
                )
                if capture
            ]
            if capturas:
                out["captures"] = capturas
            return out
        out = {"ok": True, "terminalStatus": "completed"}
        if provider_payment_id:
            out["providerPaymentId"] = provider_payment_id
        return out

    def _leer_id_comprobante(self, driver: Any, args: dict[str, Any]) -> str:
        id_field = args.get("receiptIdField")
        id_desc_prefix = args.get("receiptIdDescPrefix")
        id_label = args.get("receiptIdLabel", "COELSA ID")
        try:
            if args.get("receiptButton"):
                driver.tap(args.get("receiptButton"))
                if args.get("receiptMarker"):
                    driver.wait_text(args.get("receiptMarker"), timeout=10)
            if id_field:
                return str(driver.get_text(id_field) or "")
            if id_desc_prefix:
                descs = driver.screen_descs() if hasattr(driver, "screen_descs") else []
                return step_executor.value_in_desc(descs, id_desc_prefix)
            if id_label:
                return step_executor.value_after(
                    driver.screen_texts(),
                    id_label,
                    bool(args.get("receiptIdPrefix")),
                )
            return ""
        except Exception:  # noqa: BLE001
            return ""

    def _releer_id_comprobante(self, driver: Any, args: dict[str, Any]) -> str:
        if args.get("receiptButton"):
            return ""
        deadline = time.monotonic() + _RELECTURA_ID_S
        while time.monotonic() < deadline:
            time.sleep(_RELECTURA_ID_PAUSA_S)
            provider_payment_id = _id_de_operacion_valido(
                self._leer_id_comprobante(driver, args)
            )
            if provider_payment_id:
                log.warning("el n de operacion aparecio despues del comprobante: el pago SI salio")
                return provider_payment_id
        return ""

    def _retocar_si_sigue(self, driver: Any, args: dict[str, Any]) -> None:
        veces = int(args.get("sendRetapIfStill", 0))
        send_button = args.get("sendButton")
        boton = send_button[0] if isinstance(send_button, list) else send_button
        for intento in range(1, veces + 1):
            time.sleep(_REENVIO_PAUSA_S)
            if not _probe_selector(driver, boton, timeout=0.5):
                return
            log.warning(
                "el boton de envio %s sigue en pantalla: se vuelve a tocar (%d/%d)",
                boton,
                intento,
                veces,
            )
            try:
                _tap_selector(driver, boton)
            except Exception as error:  # noqa: BLE001
                log.warning("no se pudo volver a tocar %s (%s: %s)", boton, type(error).__name__, error)

    def _salir_sin_envio(self, driver: Any, sel: Any, boton: Any) -> None:
        if not sel:
            return
        try:
            if _probe_selector(driver, boton, timeout=0.5):
                log.warning(
                    "el boton de envio aparecio al vencer el sendTimeout: no se sale de la pantalla de la clave"
                )
                return
            try:
                _tap_selector(driver, sel)
                log.info("sin SMS a tiempo: se salio de la pantalla de la clave (%s)", sel)
            except Exception as error:  # noqa: BLE001
                log.warning(
                    "no se pudo salir de la pantalla de la clave con %s (%s)",
                    sel,
                    type(error).__name__,
                )
        except Exception as error:  # noqa: BLE001
            log.warning("no se pudo evaluar la salida sin envio (%s)", type(error).__name__)

    def _clave_del_sms(self, driver: Any, consent: dict[str, Any], boton: Any) -> str:
        try:
            texto = str(driver.get_text(consent.get("smsField"), timeout=2) or "")
            digitos = int(consent.get("digits", 8))
            claves = set(re.findall(r"(?<!\d)\d{%d}(?!\d)" % digitos, texto))
            if len(claves) != 1:
                log.warning(
                    "el SMS del dialogo trae %d numeros de %d digitos: se toca Permitir",
                    len(claves),
                    digitos,
                )
                return ""
            clave = claves.pop()
            step_executor.registrar_secreto(clave)
            if _probe_selector(driver, boton, timeout=0.5):
                try:
                    driver.back()
                    time.sleep(_CIERRE_DIALOGO_S)
                    if _probe_selector(driver, boton, timeout=0.5) and consent.get("dismiss"):
                        _tap_selector(driver, consent.get("dismiss"))
                        time.sleep(_CIERRE_DIALOGO_S)
                    if _probe_selector(driver, boton, timeout=0.5):
                        log.warning("el dialogo del SMS no se cerro: se toca Permitir")
                        return ""
                except Exception as error:  # noqa: BLE001
                    log.warning("fallo cerrar el dialogo del SMS (%s)", type(error).__name__)
                    return ""
            log.info("clave leida del SMS: se tipea sin Permitir")
            return clave
        except Exception as error:  # noqa: BLE001
            log.warning(
                "no se pudo leer el SMS del dialogo (%s): se toca Permitir",
                type(error).__name__,
            )
            return ""

    def _descartar(self, driver: Any, sel: Any) -> bool:
        try:
            if _probe_selector(driver, sel, timeout=0.5):
                _tap_selector(driver, sel)
                log.warning("se descarto %s mientras se esperaba el comprobante", sel)
                return True
            return False
        except Exception as error:  # noqa: BLE001
            log.warning("no se pudo descartar %s (%s: %s)", sel, type(error).__name__, error)
            return False

    def _esperar_descartando(
        self,
        driver: Any,
        texts: list[Any],
        timeout: float,
        dismiss: Any,
    ) -> bool:
        deadline = time.monotonic() + float(timeout)
        while True:
            self._descartar(driver, dismiss)
            restante = deadline - time.monotonic()
            if restante <= 0:
                return False
            if _wait_any_text(driver, texts, timeout=min(_VENTANA_DESCARTE_S, restante)):
                return True

    def _run_2fa_tras_envio(
        self,
        driver: Any,
        two_fa: str,
        args: dict[str, Any],
        twofa_mode: str,
    ) -> dict[str, Any] | None:
        at2fa = args.get("at2fa")
        if at2fa and _probe_selector(driver, at2fa, timeout=_probe_budget(two_fa)):
            self._enter_2fa(driver, two_fa, args, twofa_mode)
            return None
        if at2fa:
            return step_executor.capture_screen(driver, 0, "2fa_no_aparecio")
        return None

    def _enter_2fa(
        self,
        driver: Any,
        kind: str,
        args: dict[str, Any],
        twofa_mode: str,
    ) -> None:
        enter_2fa(driver, kind, args, twofa_mode, fingerprint=self.fingerprint)

    def _resolve_totp(self, secret_ref: str | None, twofa_mode: str) -> str | None:
        return resolve_totp(secret_ref, twofa_mode, self.fingerprint)
