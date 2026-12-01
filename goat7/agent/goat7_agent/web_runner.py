"""
Ejecuta steps del rail STEPPED en el browser local de una cuenta web (channel BROWSER).

Misma forma que `SteppedRunner`, pero el driver vive en el hilo fijo de la cuenta
(`browser_runtime`) y cada step —también `login` y `confirm`— se ejecuta ahí. Sin swipe; la única
2FA es la clave de sesión (`session_code`).

Clave de sesión: una clave que el banco manda al operador, vale para TODA la sesión del banco y se
tipea en cada pago (la Clave de Operaciones Especiales de Banesco). Se le pide al operador la
primera vez (`ask_operator`), vive sólo en la memoria de este runner y se descarta cuando hay un
login nuevo o cuando un pago que la usó no termina bien (salvo un rechazo del banco que el adapter
marcó como ajeno a la clave: `keepsSessionCode`).
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import time
from typing import Any, Callable

from . import order_signature, secrets_schema, sent_guard, step_executor
from .executor import _sin_acentos
from .twofa_entry import _resolve_secret

log = logging.getLogger("goat7.web")

WEB_STEP_TIMEOUT_S = 120.0

_RESPUESTAS_RECHAZADAS: dict[str, str] = {}


def _target(t: Any) -> tuple[str, str | None]:
    """`Target` web del contrato (`{selector, frame?}`, frame = selector del iframe) → (selector,
    frame). Un selector pelado (str) se tolera como `{selector}`."""
    if isinstance(t, dict):
        return (t.get("selector"), t.get("frame"))
    return (t, None)


def _web_visible(driver: Any, target: Any, timeout: float) -> bool:
    selector, frame = _target(target)
    return bool(driver.wait_visible(selector, frame, timeout=timeout))


def _cerrar_sesion_anterior(driver: Any, accept: Any) -> dict[str, Any]:
    """El banco ofrece cerrar la sesión anterior que quedó abierta («existe una conexión activa…
    presione Aceptar»): se toca `accept` y vuelve a la pantalla del usuario. Falla con
    `bank_session_closed` para que el micro rehaga el login desde el principio (una sola vez)."""
    cap = step_executor.capture_screen(driver, 0, "sesion_activa")
    selector, frame = _target(accept)
    driver.click(selector, frame=frame)
    out: dict[str, Any] = {
        "ok": False,
        "error": {
            "type": "bank_session_closed",
            "message": "el banco tenía otra sesión abierta: se cerró para volver a entrar",
        },
    }
    if cap:
        out["captures"] = [cap]
    return out


def _web_espera_texto(driver: Any, texts: list[Any], timeout: float) -> bool:
    """True si aparece CUALQUIERA de `texts` (sin distinguir mayúsculas) en el texto visible de la
    página o de sus iframes dentro de `timeout`. Sólo lectura."""
    buscados = [str(t).lower() for t in texts]
    deadline = time.monotonic() + timeout
    while True:
        try:
            pantalla = " ".join(driver.screen_texts()).lower()
        except Exception:  # noqa: BLE001
            pantalla = ""
        if any(t in pantalla for t in buscados):
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.5)


def _web_primer_presente(driver: Any, candidatos: list[Any]) -> tuple[str, str | None]:
    """(selector, frame) del primer botón PRESENTE de la lista (sólo lectura). Si ninguno se
    detecta, el primero: el click falla solo con `ElementNotFound`, igual que el fallback del
    teléfono."""
    if len(candidatos) > 1:
        for cand in candidatos:
            selector, frame = _target(cand)
            if driver.exists(selector, frame, timeout=2):
                return (selector, frame)
    return _target(candidatos[0])


def _web_visible_ya(driver: Any, target: Any) -> bool:
    """¿`target` está visible AHORA? Sin esperar (sólo lectura). Un iframe que todavía no cargó es
    "no está", no un error."""
    selector, frame = _target(target)
    try:
        return bool(driver.is_visible(selector, frame=frame))
    except Exception:  # noqa: BLE001
        return False


def _web_espera_alguno(driver: Any, targets: list[Any], timeout: float) -> int | None:
    """Índice del primer `target` que aparece visible dentro de `timeout`, o None. Sólo lectura."""
    deadline = time.monotonic() + timeout
    while True:
        for i, target in enumerate(targets):
            if _web_visible_ya(driver, target):
                return i
        if time.monotonic() >= deadline:
            return None
        time.sleep(0.5)


def _normalizar_pregunta(texto: str) -> str:
    """Pregunta de seguridad comparable: sin acentos, minúsculas, sin signos y con un solo espacio.
    Sólo sirve para EMPAREJAR la pregunta; la respuesta se tipea tal cual está en el llavero (el
    banco la exige exacta)."""
    texto = re.sub(r"[^a-z0-9\s]", " ", _sin_acentos(texto))
    return re.sub(r"\s+", " ", texto).strip()


def _huella_pares(mapa: dict[str, str]) -> str:
    """Hash de los pares pregunta→respuesta cargados: identifica un juego de respuestas sin
    guardarlas."""
    return hashlib.sha256(json.dumps(sorted(mapa.items())).encode("utf-8")).hexdigest()


def _fallo_preguntas(driver: Any, code: str, message: str) -> dict[str, Any]:
    """Fallo del login en la pantalla de preguntas de seguridad: la foto de `_login_fallido` con un
    `code` fijo (el micro frena la cuenta con él). El mensaje puede citar la pregunta, nunca la
    respuesta."""
    out = _login_fallido(driver, message)
    out["error"]["type"] = code
    return out


def _web_id_comprobante(driver: Any, args: dict[str, Any]) -> str:
    """Nº de operación del comprobante web: `receiptIdField` (Target, su texto) o `receiptIdLabel`
    (el texto que sigue a la etiqueta en la página). Leerlo nunca puede tirar el pago."""
    try:
        if args.get("receiptIdField"):
            selector, frame = _target(args["receiptIdField"])
            return (driver.get_text(selector, frame=frame) or "").strip()
        if args.get("receiptIdLabel"):
            return (step_executor.value_after(driver.screen_texts(), args["receiptIdLabel"]) or "").strip()
    except Exception:  # noqa: BLE001
        return ""
    return ""


def _order_signature_error(data: dict[str, Any]) -> dict[str, Any] | None:
    """Firma de IDA (SL-1577) del step `confirm`: `None` si puede seguir, o el step.result de
    rechazo.

    Se verifica que la orden esté firmada por el backend ANTES de cruzar el gate. FASE 1b =
    TOLERANTE (logueamos y seguimos, para medir cobertura); con enforce baked (Fase 2) un pago sin
    firma válida NO cruza el gate. Sin PII en el log. Compartida por el runner del teléfono y el
    web."""
    ok, reason = order_signature.verify_order(data.get("orderSignature"))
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


def _login_fallido(
    driver: Any, message: str, notices: list[dict[str, Any]] | None = None
) -> dict[str, Any]:
    """Fallo de login: adjunta la PANTALLA y, si el banco dejó un cartel propio, lo cita.

    Con `notices` (los declara el adapter), un cartel reconocido sale como su `code` en vez de
    `LoginError`: Banesco «otra conexión activa» o las preguntas de seguridad, que el micro usa
    para frenar la cuenta en vez de quemar la cola."""
    code, mensaje = step_executor.diagnose_notices(driver, notices)
    if code:
        out: dict[str, Any] = {
            "ok": False,
            "error": {"type": code, "message": mensaje},
        }
        cap = step_executor.capture_screen(driver, 0, "login_failed")
        if cap:
            out["captures"] = [cap]
        return out

    detail = ""
    try:
        hints = (
            "incorrect",
            "inválid",
            "invalid",
            "erróne",
            "errone",
            "bloque",
            "intent",
            "expirad",
            "vencid",
            "no coincide",
        )
        descs = driver.screen_descs() if hasattr(driver, "screen_descs") else []
        for line in list(driver.screen_texts()) + list(descs):
            text = (line or "").strip()
            if not text:
                continue
            if any(h in text.lower() for h in hints):
                detail = text[:120]
                break
    except Exception:  # noqa: BLE001
        detail = ""

    out = {
        "ok": False,
        "error": {
            "type": "LoginError",
            "message": f"{message} — el banco dice: {detail}" if detail else message,
        },
    }
    cap = step_executor.capture_screen(driver, 0, "login_failed")
    if cap:
        out["captures"] = [cap]
    return out


def _motivo_de_fallo(driver: Any, code: str | None, mensaje: str | None) -> str:
    """`failureReason` de un `confirm` sin comprobante: el cartel del adapter (`code`) si lo hubo,
    si no un cartel CON código del banco en pantalla (`bank_error: …`), y si no `no_receipt`.
    Compartida por el runner del teléfono y el web."""
    if code:
        return f"{code}: {mensaje}"[:256]
    try:
        descs = driver.screen_descs() if hasattr(driver, "screen_descs") else []
        for line in list(driver.screen_texts()) + list(descs):
            if re.match(r"^[A-Z]{2,4}\d{3,}\b", (line or "").strip()):
                return f"bank_error: {line.strip()[:120]}"
    except Exception:  # noqa: BLE001
        return "no_receipt"
    return "no_receipt"


class WebSteppedRunner:
    """Ejecuta steps del rail STEPPED en el browser local de una cuenta web (channel BROWSER)."""

    def __init__(
        self,
        account_ref: str,
        runtime: Any,
        timeout_s: float = WEB_STEP_TIMEOUT_S,
        ask_operator: Callable[[str, dict[str, Any], float], str | None] | None = None,
    ) -> None:
        self.account_ref = account_ref
        self.runtime = runtime
        self.timeout_s = timeout_s
        self._ask_operator = ask_operator
        self._session_codes: dict[str, str] = {}
        self.fingerprint = secrets_schema.web_key(account_ref)
        self._sent_confirms = sent_guard.load()

    def run_step(self, data: dict[str, Any]) -> dict[str, Any]:
        special = data.get("special")
        args = data.get("args") or {}
        capture_xml = bool(data.get("captureXml"))
        notices = data.get("notices")

        if special == "confirm":
            rechazo = _order_signature_error(data)
            if rechazo:
                return rechazo
            return self._run_confirm(
                args,
                bool(data.get("dryRun", True)),
                data.get("executionId"),
                notices,
                capture_xml,
                data.get("stepId"),
            )
        if special == "login":
            return self._run_login(
                args,
                capture_xml,
                data.get("stepId"),
                notices,
            )
        if special == "session_code":
            return self._run_session_code(args, data.get("timeoutMs"))

        primitives = data.get("primitives") or []

        def _step(driver: Any) -> dict[str, Any]:
            out = step_executor.execute_step(
                driver,
                primitives,
                capture_xml=capture_xml,
                notices=notices,
                collect_timings=bool(data.get("collectTimings")),
            )
            if not out.get("ok") and notices:
                code, mensaje = step_executor.diagnose_notices(driver, notices)
                if code:
                    out["error"] = {"type": code, "message": mensaje}
            return out

        return self._correr(_step, data.get("stepId"))

    def _run_session_code(self, args: dict[str, Any], timeout_ms: Any) -> dict[str, Any]:
        key = args.get("key")
        if not key:
            return {
                "ok": False,
                "error": {"type": "ConfigError", "message": "session_code sin key"},
            }
        if self._session_codes.get(key):
            return {"ok": True, "reads": {}}
        prompt = args.get("prompt") or {}
        wait_s = float(prompt.get("timeoutS") or 120)
        if timeout_ms:
            wait_s = min(wait_s, max(float(timeout_ms) / 1000 - 10, 1))
        code = self._ask_operator(self.account_ref, prompt, wait_s) if self._ask_operator else None
        code = (code or "").strip()
        if not code:
            return {
                "ok": False,
                "error": {
                    "type": "bank_2fa_not_completed",
                    "message": "el operador no ingresó la clave a tiempo",
                },
            }
        self._session_codes[key] = code
        return {"ok": True, "reads": {}}

    def _correr(self, fn: Callable[[Any], dict[str, Any]], step_id: Any) -> dict[str, Any]:
        try:
            return self.runtime.get_or_start(self.account_ref).run(fn, timeout=self.timeout_s)
        except Exception as e:  # noqa: BLE001
            log.warning(
                "step web %s de la cuenta %s falló: %s",
                step_id,
                self.account_ref,
                e,
            )
            return {
                "ok": False,
                "error": {"type": type(e).__name__, "message": str(e)},
            }

    def _especial(
        self,
        fn: Callable[[Any], dict[str, Any]],
        capture_xml: bool,
        step_id: Any,
    ) -> Callable[[Any], dict[str, Any]]:
        def _job(driver: Any) -> dict[str, Any]:
            try:
                return fn(driver)
            except Exception as e:  # noqa: BLE001
                if hasattr(driver, "alive") and not driver.alive():
                    raise
                log.exception(
                    "step web %s de la cuenta %s falló",
                    step_id,
                    self.account_ref,
                )
                out = {
                    "ok": False,
                    "error": {"type": type(e).__name__, "message": str(e)},
                    "xml": step_executor.dump_scrubbed(driver),
                }
                step_executor.attach_failure_shot(out, driver, capture_xml)
                return out

        return _job

    def _run_login(
        self,
        args: dict[str, Any],
        capture_xml: bool,
        step_id: Any,
        notices: list[dict[str, Any]] | None,
    ) -> dict[str, Any]:
        method = args.get("method")
        kind = method.get("kind") if isinstance(method, dict) else method
        if kind == "none":
            return {"ok": True, "reads": {}}
        if kind != "typed_fields":
            return {
                "ok": False,
                "error": {
                    "type": "NotImplemented",
                    "message": f"login web {kind!r} no soportado",
                },
            }
        campos: list[tuple[Any, str]] = []
        for field in method.get("fields") or []:
            ref = field.get("secret")
            valor = _resolve_secret(ref, self.fingerprint)
            if not valor:
                return {
                    "ok": False,
                    "error": {
                        "type": "ConfigError",
                        "message": (
                            f"falta el secreto {ref!r} en el llavero de la cuenta web "
                            f"{self.account_ref}"
                        ),
                    },
                }
            campos.append((field.get("target"), valor))
        if campos:
            self._session_codes.clear()
        open_spec = method.get("open") or {}
        preguntas = method.get("securityQuestions")
        if not (isinstance(preguntas, dict) and preguntas.get("marker")):
            preguntas = None

        def _login(driver: Any) -> dict[str, Any]:
            if open_spec.get("url"):
                driver.goto(open_spec["url"], timeout=open_spec.get("timeout", 30))
            form = method.get("formMarker")
            if form and not _web_visible(driver, form, 12):
                return _login_fallido(driver, "no apareció el form de login", notices)
            for target, valor in campos:
                selector, frame = _target(target)
                step_executor.registrar_secreto(valor)
                driver.fill(selector, valor, frame=frame)
            if method.get("submit"):
                selector, frame = _target(method["submit"])
                driver.click(selector, frame=frame)
            home = method.get("homeMarker")
            if home and preguntas:
                cual = _web_espera_alguno(driver, [home, preguntas["marker"]], 25)
                if cual == 1:
                    return self._responder_preguntas(driver, preguntas, home, notices)
                llego = cual == 0
            else:
                llego = not home or _web_visible(driver, home, 25)
            if not llego:
                activa = method.get("activeSession") or {}
                if (
                    activa.get("marker")
                    and activa.get("accept")
                    and _web_visible(driver, activa["marker"], 2)
                ):
                    return _cerrar_sesion_anterior(driver, activa["accept"])
                return _login_fallido(driver, "no llegó al inicio del banco", notices)
            return {"ok": True, "reads": {}}

        return self._correr(self._especial(_login, capture_xml, step_id), step_id)

    def _responder_preguntas(
        self,
        driver: Any,
        preguntas: dict[str, Any],
        home: Any,
        notices: list[dict[str, Any]] | None,
    ) -> dict[str, Any]:
        pares = [p for p in (preguntas.get("pairs") or []) if isinstance(p, dict)]
        refs = [ref for p in pares for ref in (p.get("question"), p.get("answer")) if ref]
        valores = secrets_schema.load_varios(refs, self.fingerprint)
        mapa: dict[str, str] = {}
        for par in pares:
            pregunta = _normalizar_pregunta(valores.get(par.get("question")) or "")
            respuesta = valores.get(par.get("answer")) or ""
            if not pregunta or not respuesta:
                continue
            mapa[pregunta] = respuesta
        if not mapa:
            return _fallo_preguntas(
                driver,
                "bank_security_questions",
                "el banco pidió las preguntas de seguridad y la cuenta no tiene respuestas cargadas",
            )
        huella = _huella_pares(mapa)
        if _RESPUESTAS_RECHAZADAS.get(self.account_ref) == huella:
            return _fallo_preguntas(
                driver,
                "bank_security_answers_rejected",
                "el banco ya rechazó estas respuestas de seguridad: no se vuelven a intentar "
                "hasta que se cambien en «Credenciales»",
            )
        a_tipear: list[tuple[Any, str]] = []
        for slot in preguntas.get("slots") or []:
            if not (isinstance(slot, dict) and slot.get("label") and slot.get("answer")):
                continue
            if not _web_visible_ya(driver, slot["label"]):
                continue
            selector, frame = _target(slot["label"])
            pregunta = (driver.get_text(selector, frame=frame) or "").strip()
            if not pregunta:
                continue
            respuesta = mapa.get(_normalizar_pregunta(pregunta))
            if not respuesta:
                return _fallo_preguntas(
                    driver,
                    "bank_security_questions",
                    f"no hay respuesta cargada para la pregunta de seguridad «{pregunta}»",
                )
            a_tipear.append((slot["answer"], respuesta))
        if not a_tipear:
            return _fallo_preguntas(
                driver,
                "bank_security_questions",
                "no se detectó ninguna pregunta de seguridad para responder",
            )
        for target, respuesta in a_tipear:
            selector, frame = _target(target)
            step_executor.registrar_secreto(respuesta)
            driver.fill(selector, respuesta, frame=frame)
        if preguntas.get("submit"):
            selector, frame = _target(preguntas["submit"])
            driver.click(selector, frame=frame)
        if _web_visible(driver, home, 25):
            _RESPUESTAS_RECHAZADAS.pop(self.account_ref, None)
            return {"ok": True, "reads": {}}
        if _web_visible_ya(driver, preguntas["marker"]):
            _RESPUESTAS_RECHAZADAS[self.account_ref] = huella
            return _fallo_preguntas(
                driver,
                "bank_security_answers_rejected",
                "el banco no aceptó las respuestas de seguridad cargadas",
            )
        return _login_fallido(
            driver,
            "no llegó al inicio del banco después de responder las preguntas de seguridad",
            notices,
        )

    def _run_confirm(
        self,
        args: dict[str, Any],
        dry_run: bool,
        execution_id: str | None,
        notices: list[dict[str, Any]] | None,
        capture_xml: bool,
        step_id: Any,
    ) -> dict[str, Any]:
        if dry_run:
            return {"ok": True, "failureReason": "dry_run (stepped)"}
        if execution_id and execution_id in self._sent_confirms:
            return {
                "ok": True,
                "terminalStatus": "failed",
                "failureReason": "already_sent",
            }
        botones = args.get("sendButton")
        botones = [
            b
            for b in (botones if isinstance(botones, list) else [botones])
            if b
        ]
        if not botones:
            return {
                "ok": False,
                "error": {"type": "ConfigError", "message": "confirm web sin sendButton"},
            }
        two_fa = args.get("twoFa") or "none"
        if two_fa not in ("none", "session_code"):
            return {
                "ok": False,
                "error": {
                    "type": "ConfigError",
                    "message": f"confirm web: twoFa {two_fa!r} no soportado",
                },
            }
        code_key = args.get("twoFaSecret") if two_fa == "session_code" else None
        session_code = self._session_codes.get(code_key) if code_key else None
        if two_fa == "session_code" and (not session_code or not args.get("twoFaField")):
            return {
                "ok": False,
                "error": {
                    "type": "bank_2fa_not_completed",
                    "message": "no hay clave de sesión para completar el pago",
                },
            }
        clave_sigue_valida: list[bool] = []

        def _confirm(driver: Any) -> dict[str, Any]:
            if session_code:
                f_selector, f_frame = _target(args["twoFaField"])
                step_executor.registrar_secreto(session_code)
                driver.fill(f_selector, session_code, frame=f_frame)

            selector, frame = _web_primer_presente(driver, botones)
            if execution_id:
                sent_guard.mark(execution_id)
                self._sent_confirms.add(execution_id)
            driver.click(selector, frame, no_wait_after=True)

            success_text = args.get("successText") or []
            texts = [t for t in (success_text if isinstance(success_text, list) else [success_text]) if t]
            marker = args.get("successMarker")
            each = 15 if (marker and texts) else 30
            ok = rechazado = False
            if marker:
                ok = _web_visible(driver, marker, each)
                failure_text = args.get("failureText", "")
                if ok and failure_text:
                    m_sel, m_frame = _target(marker)
                    titulo = driver.get_text(m_sel, frame=m_frame) or ""
                    rechazado = failure_text.lower() in titulo.lower()
                    ok = not rechazado
            if not ok and not rechazado and texts:
                ok = _web_espera_texto(driver, texts, each)

            code: str | None = None
            mensaje: str | None = None
            if not ok:
                notice, mensaje = step_executor.match_notice(driver, notices)
                if notice:
                    code = notice.get("code")
                    if notice.get("keepsSessionCode"):
                        clave_sigue_valida.append(True)

            provider_payment_id = _web_id_comprobante(driver, args) if ok else ""
            if ok and args.get("requireReceiptId") and not provider_payment_id:
                log.warning("comprobante web sin nº de operación → no_receipt")
                ok = False

            if not ok:
                out: dict[str, Any] = {
                    "ok": True,
                    "terminalStatus": "failed",
                    "failureReason": _motivo_de_fallo(driver, code, mensaje),
                }
                cap = step_executor.capture_screen(driver, 1, "no_receipt")
                if cap:
                    out["captures"] = [cap]
                return out

            out = {"ok": True, "terminalStatus": "completed"}
            if provider_payment_id:
                out["providerPaymentId"] = provider_payment_id
            return out

        out = self._correr(self._especial(_confirm, capture_xml, step_id), step_id)
        if (
            session_code
            and out.get("terminalStatus") != "completed"
            and not clave_sigue_valida
        ):
            self._session_codes.pop(code_key, None)
        return out
