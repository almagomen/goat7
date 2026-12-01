"""«Nuevo banco» por navegador: el operador paga a mano en un Chrome aparte y se guarda el HTML de cada
frame que cambia, con la acción que lo disparó (dónde clickeó o tipeó, NUNCA el valor).

Es el equivalente web de `ReconCaptureWorker` (teléfono). Todo lo de Playwright corre en el hilo del
runner del recon (`browser_runtime.WebRunnerThread`): el binding de las acciones y los eventos de
navegación se despachan ahí mismo mientras el loop espera con `wait_for_timeout`.

El Chrome usa un perfil propio (`browser-profiles/recon-<sesión>`) que se borra al terminar: tiene la
sesión del homebanking. Vive dentro de `browser-profiles` para que `cleanup_stale_chrome` lo cierre si
el `.exe` se muere con él abierto.
"""

from __future__ import annotations

import base64
import gzip
import hashlib
import logging
import re
import shutil
import time
import types
from urllib.parse import urlparse

from . import browser_driver, step_executor
from .recon_js import AGENT_JS, IFRAME_SELECTOR_JS

log = logging.getLogger("silver-agent.recon-web")

PROFILE_PREFIX = "recon-"
BINDING = "__silverRecon"
ACTION_TYPES = frozenset({"click", "input", "change", "submit"})
ACTION_RETRIES = 6
LOCAL_HOSTS = frozenset({"::1", "127.0.0.1", "localhost"})
BATCH_MAX_BYTES = 6_000_000
BATCH_MAX_CAPTURES = 100


def validar_url(texto: str | None) -> tuple[str | None, str | None]:
    """URL del homebanking → `(url, None)` o `(None, motivo)`. Sin esquema se asume https; http sólo
    para localhost (el banco de prueba del micro)."""
    t = (texto or "").strip()
    if not t:
        return (None, "Escribí la URL del homebanking.")
    if "://" not in t:
        t = "https://" + t
    p = urlparse(t)
    host = (p.hostname or "").lower()
    if not host:
        return (None, "La URL no es válida.")
    if p.scheme == "https" or (p.scheme == "http" and host in LOCAL_HOSTS):
        return (t, None)
    return (None, "La URL tiene que empezar con https://")


def recon_profile_dir(session_id: str) -> object:
    return browser_driver.profile_dir(f"{PROFILE_PREFIX}{str(session_id)[:12]}")


def borrar_perfiles_recon(base=None, excepto=None) -> None:
    """Borra los perfiles de recon (tienen la sesión del homebanking). Best-effort: uno que Chrome
    todavía tiene tomado queda y se intenta de nuevo la próxima vez."""
    if not base:
        base = browser_driver.PROFILES_DIR
    try:
        candidatos = list(base.glob(f"{PROFILE_PREFIX}*"))
    except OSError:
        return
    for perfil in candidatos:
        if excepto is not None and perfil == excepto:
            continue
        shutil.rmtree(perfil, ignore_errors=True)


_COMMENT_RE = re.compile(r"<!--[\s\S]*?-->")
_SCRIPT_RE = re.compile(r"<(script|style|noscript)\b[^>]*>[\s\S]*?</\1\s*>", re.I)
_INPUT_RE = re.compile(r"<input\b[^>]*>", re.I)
_VALUE_RE = re.compile(r"""\svalue\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)""", re.I)
_TEXTAREA_RE = re.compile(r"(<textarea\b[^>]*>)[\s\S]*?(</textarea\s*>)", re.I)
_DATA_URI_RE = re.compile(r"""(\ssrc\s*=\s*["'])data:[^"']*""", re.I)


def clean_html(html: str) -> str:
    """Lo que sirve para armar el adapter, sin lo tipeado: fuera scripts, estilos y comentarios, el
    `value` de todos los inputs (hidden incluidos: sus tokens cambian solos y harían que cada lectura
    parezca una pantalla nueva), el texto de los textarea y las imágenes embebidas. Encima, el
    redactor de secretos registrados de las trazas."""
    html = _COMMENT_RE.sub("", html or "")
    html = _SCRIPT_RE.sub("", html)
    html = _INPUT_RE.sub(lambda m: _VALUE_RE.sub("", m.group(0)), html)
    html = _TEXTAREA_RE.sub(r"\1\2", html)
    html = _DATA_URI_RE.sub(r"\1data:", html)
    return step_executor.scrub_credentials_html(html)


def _accion(payload, frame_sel) -> dict | None:
    """Normaliza lo que manda el agente. None si no es una acción conocida."""
    if not isinstance(payload, dict) or payload.get("type") not in ACTION_TYPES:
        return None
    accion = {"type": payload["type"]}
    for campo, tope in (("selector", 300), ("tag", 32), ("text", 60)):
        valor = str(payload.get(campo) or "").strip()[:tope]
        if not valor:
            continue
        accion[campo] = valor
    if frame_sel:
        accion["frame"] = frame_sel[:300]
    return accion


def batches(
    captures: list[dict],
    max_bytes: int = BATCH_MAX_BYTES,
    max_items: int = BATCH_MAX_CAPTURES,
) -> list[list[dict]]:
    """Parte las capturas de un pago en tandas que entran en un mensaje WS, por peso y por cantidad."""
    peso = 0
    actual: list[dict] = []
    tandas: list[list[dict]] = []
    for cap in captures:
        tam = len(cap.get("xmlGz", "")) + 2048
        if actual:
            if peso + tam > max_bytes or len(actual) >= max_items:
                tandas.append(actual)
                peso = 0
                actual = []
        actual.append(cap)
        peso += tam
    if actual:
        tandas.append(actual)
    return tandas


_RELOJ_RE = re.compile(r"\d{1,2}:\d{2}(?::\d{2})?")


def clave_de_pantalla(html_limpio: str) -> str:
    """Hash con el que se decide si una pantalla es nueva: el HTML limpio sin horas (`4:59`, `10:32:15`).
    Un reloj o un «expira en» cambian cada segundo y, con el poll a 0,5 s, llenaban el tope de capturas
    con la misma pantalla. El resto de los dígitos cuenta: en una lista de movimientos, pasar de página
    sólo cambia referencias y montos. Lo que se guarda sigue siendo el HTML completo."""
    return hashlib.sha256(_RELOJ_RE.sub("", html_limpio).encode("utf-8")).hexdigest()


class ReconWebCapturer:
    """Capturas de UN pago. Deduplica por frame con `clave_de_pantalla`; una acción siempre deja
    captura (aunque la pantalla no cambie), porque la acción es el dato que busca el adapter."""

    def __init__(
        self,
        out_dir,
        max_b64: int,
        max_screens: int = 400,
    ) -> None:
        self.out_dir = out_dir
        self.max_b64 = max_b64
        self.max_screens = max_screens
        self.captures: list[dict] = []
        self.shots: list[dict] = []
        self.app_version: str | None = None
        self.descartadas = 0
        self._hash: dict = {}
        self._seq = 0

    @property
    def lleno(self) -> bool:
        return len(self.captures) >= self.max_screens

    def add(
        self,
        key,
        frame_url: str,
        frame_sel: str | None,
        title: str,
        html: str,
        action: dict | None = None,
    ) -> dict | None:
        limpio = clean_html(html)
        clave = clave_de_pantalla(limpio)
        if action is None and self._hash.get(key) == clave:
            return None
        self._hash[key] = clave
        digest = hashlib.sha256(limpio.encode("utf-8")).hexdigest()
        seq = self._seq
        self._seq += 1
        self._backup(seq, frame_sel, limpio)
        xml_gz = base64.b64encode(gzip.compress(limpio.encode("utf-8"))).decode("ascii")
        if len(xml_gz) > self.max_b64:
            self.descartadas += 1
            log.warning("recon web: captura %s descartada por tamaño (%s)", seq, len(xml_gz))
            return None
        cap = {
            "seq": seq,
            "format": "html",
            "frameUrl": (frame_url or "")[:2048],
            "title": (title or "")[:200],
            "sha256": digest,
            "xmlGz": xml_gz,
        }
        if frame_sel:
            cap["frame"] = frame_sel[:300]
        if action:
            cap["action"] = action
        self.captures.append(cap)
        return cap

    def add_shot(self, seq: int, jpg_b64: str | None) -> None:
        if jpg_b64:
            self.shots.append({"seq": seq, "jpgB64": jpg_b64})

    def _backup(self, seq: int, frame_sel: str | None, html: str) -> None:
        if self.out_dir is None:
            return
        try:
            nombre = f"{seq:03d}-{'frame' if frame_sel else 'page'}.html"
            (self.out_dir / nombre).write_text(html, encoding="utf-8")
        except Exception:  # noqa: BLE001
            return


class ReconWebSession:
    """Hooks del Chrome del recon: juntan acciones y navegaciones que despacha Playwright en el hilo
    del runner, y el loop de captura (mismo hilo) las consume."""

    def __init__(self, start_url: str) -> None:
        self.start_url = start_url
        self._acciones: list[tuple] = []
        self._navego = False
        self._frame_sel: dict = {}

    def on_action(self, source, payload) -> None:
        frame = source.get("frame") if isinstance(source, dict) else None
        self._acciones.append((payload, frame, 0))

    def on_navigation(self, _frame=None) -> None:
        self._navego = True

    def take(self) -> tuple[list[tuple], bool]:
        """Acciones pendientes `(payload, frame, reintentos)` y si hubo navegación."""
        acciones, navego = self._acciones, self._navego
        self._acciones, self._navego = [], False
        return (acciones, navego)

    def devolver(self, acciones: list[tuple]) -> None:
        """Acciones cuyo frame no se pudo leer en este tick (navegando): van primero al próximo."""
        self._acciones = list(acciones) + self._acciones

    def frame_selector(self, frame) -> str | None:
        """Selector del iframe (anidados unidos con ` >> `); None en la página principal."""
        if frame is None or frame.parent_frame is None:
            return None
        if frame in self._frame_sel:
            return self._frame_sel[frame]
        partes: list[str] = []
        actual = frame
        try:
            while actual is not None and actual.parent_frame is not None:
                partes.append(actual.frame_element().evaluate(IFRAME_SELECTOR_JS))
                actual = actual.parent_frame
        except Exception:  # noqa: BLE001
            return "iframe"
        sel = " >> ".join(reversed(partes))
        self._frame_sel[frame] = sel
        return sel


def install(driver, session: ReconWebSession) -> None:
    """Engancha el agente y los eventos al contexto (todas las pestañas, todos los frames)."""
    ctx = driver.context
    ctx.expose_binding(BINDING, session.on_action)
    ctx.add_init_script(script=AGENT_JS)

    def enganchar(page) -> None:
        page.on("framenavigated", session.on_navigation)

    for page in ctx.pages:
        enganchar(page)
    ctx.on("page", enganchar)


def launch(profile, session: ReconWebSession, hidden: bool = False):
    """Lanzador del runner del recon: perfil propio, agente instalado y la URL del banco."""
    driver = browser_driver.launch_profile(profile, hidden)
    try:
        install(driver, session)
    except Exception:
        driver.close()
        raise
    try:
        driver.page.goto(session.start_url, wait_until="commit", timeout=45000)
    except Exception as e:  # noqa: BLE001
        log.warning("recon web: no cargó %s: %s", session.start_url, e)
    return driver


def launch_recon(profile, session: ReconWebSession):
    """Lanzador real del runner del recon (corre en su hilo). Antes cierra los Chrome colgados de un
    `.exe` anterior y borra los perfiles de recon que dejó: tienen la sesión de otro homebanking."""
    from . import browser_runtime, chrome_locator

    if not chrome_locator.chrome_installed():
        raise browser_runtime.BrowserUnavailable("Google Chrome no está instalado")
    browser_runtime._cleanup_once()
    borrar_perfiles_recon(excepto=profile)
    return launch(profile, session)


def snapshot(driver, session: ReconWebSession) -> list[tuple]:
    """Frames vivos de todas las pestañas → `[(frame, frameUrl, selector_del_iframe, título, html)]`."""
    salida: list[tuple] = []
    for page in list(driver.context.pages):
        for frame in list(page.frames):
            try:
                if frame.is_detached() or frame.url in ("", "about:blank"):
                    continue
                html = frame.content()
                titulo = frame.title()
            except Exception:  # noqa: BLE001
                continue
            salida.append((frame, frame.url, session.frame_selector(frame), titulo, html))
    return salida


def _foto(page) -> str | None:
    """Foto de la pestaña como la del fallo de un step (JPEG 720 px ≤1 MB)."""
    return step_executor.capture_failure_shot(
        types.SimpleNamespace(
            screenshot_b64=lambda: base64.b64encode(page.screenshot(type="png")).decode("ascii")
        )
    )


def _entrada_de(frames: list[tuple], frame) -> tuple | None:
    """La lectura del frame de la acción; si ese frame ya no existe (el iframe se fue con la
    navegación), la de la página principal de su pestaña."""
    entrada = next((f for f in frames if f[0] is frame), None)
    if entrada is None and frame is not None:
        try:
            if frame.is_detached():
                principal = frame.page.main_frame
                entrada = next((f for f in frames if f[0] is principal), None)
        except Exception:  # noqa: BLE001
            return entrada
    return entrada


def capturar(
    driver,
    session: ReconWebSession,
    capturer: ReconWebCapturer,
    acciones: list[tuple],
    forzar: bool = False,
) -> list[dict]:
    """Un tick de captura: cada acción deja la captura de su frame; el resto de los frames sólo si
    cambiaron. Devuelve las capturas nuevas.

    Una acción que dispara una navegación (el submit del login) llega cuando su frame todavía no se
    puede leer: se reintenta en los ticks siguientes y queda en la pantalla a la que llevó. Tirarla
    perdía justo el campo de la contraseña y el botón de ingresar."""
    frames = snapshot(driver, session)
    pendientes: list[tuple] = []
    nuevas: list[dict] = []
    for payload, frame, reintentos in acciones:
        accion = _accion(payload, session.frame_selector(frame))
        if accion is None:
            continue
        entrada = _entrada_de(frames, frame)
        if entrada is None and not forzar and reintentos < ACTION_RETRIES:
            pendientes.append((payload, frame, reintentos + 1))
            continue
        if entrada is None:
            entrada = frames[0] if frames else None
        if entrada is None:
            continue
        cap = capturer.add(
            entrada[0], entrada[1], entrada[2], entrada[3], entrada[4], action=accion
        )
        if not cap:
            continue
        nuevas.append(cap)
    session.devolver(pendientes)
    for frame, url, sel, titulo, html in frames:
        cap = capturer.add(frame, url, sel, titulo, html)
        if not cap:
            continue
        nuevas.append(cap)
    if nuevas:
        pages = driver.context.pages
        if pages:
            capturer.add_shot(nuevas[0]["seq"], _foto(pages[-1]))
    return nuevas


def capture_loop(
    driver,
    session: ReconWebSession,
    capturer: ReconWebCapturer,
    stop,
    on_screen=None,
    on_capped=None,
    max_seconds: float = 600,
    poll_s: float = 0.5,
    tick_ms: int = 500,
) -> None:
    """Job del runner durante UN pago. Espera con `wait_for_timeout` (así Playwright despacha el
    binding y las navegaciones) y captura ante cada acción o navegación, y cada `poll_s` aunque no
    pase nada: a 0,5 s, como el recon del teléfono, para no perder carteles o pasos que el banco
    muestra y saca solo (un toast, un «Procesando…»). Termina con `stop`, con el tope de pantallas o
    con el de tiempo."""
    session.take()
    inicio = time.monotonic()
    ultimo = 0.0
    while not stop.is_set():
        if time.monotonic() - inicio > max_seconds:
            if on_capped:
                on_capped("timeout")
            return
        pages = driver.context.pages
        if not pages:
            raise RuntimeError("se cerró el navegador del recon")
        pages[0].wait_for_timeout(tick_ms)
        acciones, navego = session.take()
        ahora = time.monotonic()
        if not acciones and not navego and ahora - ultimo < poll_s:
            continue
        ultimo = ahora
        nuevas = capturar(driver, session, capturer, acciones)
        if nuevas and on_screen:
            on_screen(
                len(capturer.captures),
                nuevas[-1].get("title") or nuevas[-1].get("frameUrl", ""),
            )
        if capturer.lleno:
            if on_capped:
                on_capped("cap")
            return
    if not capturer.lleno and driver.context.pages:
        capturar(driver, session, capturer, session.take()[0], forzar=True)
