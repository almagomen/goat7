"""«Nuevo banco»: recon de un pago por teléfono y helpers de sesión, envío y export.

El `.exe` NO intercepta los taps: el operador paga a mano en el teléfono y esto saca un dump de la
pantalla cada `RECON_POLL_INTERVAL`, deduplica por hash, deja copia local y acumula gzip+base64 para
subir el pago por el WS. Auto-stop al tope de pantallas o al timeout del pago; el operador decide
después enviar o descartar.

Todo acá es Qt-free: los workers reciben callbacks y el hilo lo maneja este módulo. La UI sólo
engancha esos callbacks a sus señales.
"""

from __future__ import annotations

import base64
import gzip
import hashlib
import io
import json
import logging
import os
import re
import threading
import time
import uuid
import zipfile
from datetime import datetime
from pathlib import Path

from . import config, protocol, recon_rieles, recon_web
from .driver import DeviceDriver

log = logging.getLogger("goat7.recon")


def _env_int(name: str, fallback: int) -> int:
    """Entero positivo por entorno; un valor invalido no rompe el arranque, cae al default."""
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return fallback
    try:
        value = int(raw)
    except ValueError:
        log.warning("env %s no es entero: %r; uso %d", name, raw, fallback)
        return fallback
    if value <= 0:
        log.warning("env %s debe ser > 0: %r; uso %d", name, raw, fallback)
        return fallback
    return value


RECON_MAX_PAYMENTS = _env_int("SILVER_RECON_MAX_PAYMENTS", 5)
RECON_MAX_PAYMENT_SECONDS = _env_int("SILVER_RECON_MAX_PAYMENT_SECONDS", 300)
RECON_MAX_SCREENS_PER_PAYMENT = _env_int("SILVER_RECON_MAX_SCREENS_PER_PAYMENT", 60)
RECON_MAX_XMLGZ_B64 = 262144
RECON_OUT_BASE = config.RECON_DIR
RECON_POLL_INTERVAL = 0.5
RECON_SHOT_MAX_W = 720
RECON_SHOT_JPEG_Q = 55
RECON_SHOT_MAX_B64 = 1048576
RECON_WEB_MAX_PAYMENT_SECONDS = _env_int("SILVER_RECON_WEB_MAX_PAYMENT_SECONDS", 600)
RECON_WEB_MAX_SCREENS_PER_PAYMENT = _env_int("SILVER_RECON_WEB_MAX_SCREENS_PER_PAYMENT", 400)

_EDITTEXT_NODE_RE = re.compile(r'<node\b[^>]*\bclass="android\.widget\.EditText"[^>]*/?>')
_ATTR_TEXT_RE = re.compile(r'(\b(?:text|content-desc)=")[^"]*(")')


def scrub_recon_xml(xml: str) -> str:
    """Vacía text/content-desc de cada nodo EditText del dump. Best-effort: ante cualquier error
    devuelve el XML original (la captura nunca se corta)."""
    try:
        return _EDITTEXT_NODE_RE.sub(lambda m: _ATTR_TEXT_RE.sub(r"\1\2", m.group(0)), xml)
    except Exception:  # noqa: BLE001
        return xml


def safe_name(activity: str) -> str:
    """Nombre de archivo seguro para la activity (sin `/`, `:`, espacios)."""
    return re.sub(r"[^A-Za-z0-9._-]", "_", activity or "")[:80]


def new_session_id() -> str:
    return uuid.uuid4().hex


def session_dir(bank_slug: str, session_id: str, base: Path | None = None) -> Path:
    """Carpeta de una sesión de recon: `<base>/<slug>-<id8>`. El `slug` ya viene con país."""
    root = Path(base) if base is not None else RECON_OUT_BASE
    return root / f"{safe_name(bank_slug)}-{str(session_id)[:8]}"


def payment_dir(bank_slug: str, session_id: str, payment_index: int, base: Path | None = None) -> Path:
    """Carpeta de UN pago dentro de la sesión: `p1`, `p2`, …"""
    return session_dir(bank_slug, session_id, base) / f"p{int(payment_index)}"


def new_session_dir(out: Path | str) -> Path:
    """Crea la carpeta de la sesión (nombre por timestamp) y la devuelve. Para el colector suelto."""
    folder = Path(out) / datetime.now().strftime("%Y%m%d-%H%M%S")
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def is_emulator(serial: str) -> bool:
    text = (serial or "").lower()
    return text.startswith("emulator-") or text.startswith(("127.0.0.1:", "localhost:"))


def write_manifest(
    session_dir: Path | str,
    serial: str,
    screens: list[dict],
    app_versions: dict[str, str],
    device_type: str | None = None,
) -> Path:
    """Escribe manifest.json de la sesión y lo devuelve."""
    folder = Path(session_dir)
    payload = {
        "session": folder.name,
        "collector_version": config.APP_VERSION,
        "device": serial,
        "device_type": device_type or ("emulator" if is_emulator(serial) else "physical"),
        "app_versions": dict(app_versions or {}),
        "screens": list(screens or []),
    }
    manifest = folder / "manifest.json"
    manifest.write_text(
        json.dumps(payload, indent=2, ensure_ascii=False),
        encoding="utf-8",
    )
    return manifest


def export_zip(session_dir: Path | str) -> Path:
    """Empaqueta la sesión completa en un ZIP listo para enviar. Devuelve el path del ZIP."""
    folder = Path(session_dir)
    zip_path = folder.with_suffix(".zip")
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
        for item in sorted(folder.rglob("*")):
            if item.is_file():
                zf.write(item, arcname=str(item.relative_to(folder)).replace("\\", "/"))
    return zip_path


class ReconCaptureWorker:
    """Poll de la pantalla durante un pago manual. Dedup por hash, acumula en memoria (gzip+base64)
    para el batch por WS y deja copia local. Auto-stop al cap de pantallas o al timeout del pago.

    Reemplaza las señales Qt del original por callbacks: `on_screen(n, activity)`,
    `on_capped(motivo)` y `on_error(mensaje)`. `start()` lanza el hilo y `wait(ms)` lo espera.
    """

    def __init__(
        self,
        serial: str,
        session_dir: Path | str,
        max_screens: int = RECON_MAX_SCREENS_PER_PAYMENT,
        max_seconds: float = RECON_MAX_PAYMENT_SECONDS,
        max_b64: int = RECON_MAX_XMLGZ_B64,
        *,
        on_screen=None,
        on_capped=None,
        on_error=None,
        driver_factory=None,
    ) -> None:
        self.serial = serial
        self.session_dir = Path(session_dir)
        self.max_screens = int(max_screens)
        self.max_seconds = float(max_seconds)
        self.max_b64 = int(max_b64)
        self._on_screen = on_screen
        self._on_capped = on_capped
        self._on_error = on_error
        self._driver_factory = driver_factory or DeviceDriver
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.captures: list[dict] = []
        self.shots: list[dict] = []
        self.app_version: str | None = None

    def stop(self) -> None:
        self._stop.set()

    def start(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(
            target=self.run,
            name=f"recon-phone-{self.serial}",
            daemon=True,
        )
        self._thread.start()

    def wait(self, ms: int = 0) -> None:
        """Espera el hilo hasta `ms` milisegundos (0 = sin límite)."""
        if self._thread is None:
            return
        timeout = None if ms <= 0 else ms / 1000.0
        self._thread.join(timeout)

    def _emit_screen(self, count: int, activity: str) -> None:
        if self._on_screen:
            try:
                self._on_screen(count, activity)
            except Exception:  # noqa: BLE001
                log.exception("recon: callback on_screen falló")

    def _emit_capped(self, motivo: str) -> None:
        if self._on_capped:
            try:
                self._on_capped(motivo)
            except Exception:  # noqa: BLE001
                log.exception("recon: callback on_capped falló")

    def _emit_error(self, mensaje: str) -> None:
        if self._on_error:
            try:
                self._on_error(mensaje)
            except Exception:  # noqa: BLE001
                log.exception("recon: callback on_error falló")

    def _shot_jpeg_b64(self, drv) -> str:
        """Screenshot como JPEG downscalado, en base64. '' si no se pudo o si excede el tope
        (best-effort: la foto NUNCA corta el recon). Va en un evento aparte del XML."""
        try:
            from PIL import Image

            raw = drv.screenshot()
            img = Image.open(io.BytesIO(raw))
            if img.width > RECON_SHOT_MAX_W:
                h = round(img.height * RECON_SHOT_MAX_W / img.width)
                img = img.resize((RECON_SHOT_MAX_W, h))
            buf = io.BytesIO()
            img.convert("RGB").save(buf, format="JPEG", quality=RECON_SHOT_JPEG_Q)
            b64 = base64.b64encode(buf.getvalue()).decode("ascii")
            return b64 if len(b64) <= RECON_SHOT_MAX_B64 else ""
        except Exception:  # noqa: BLE001
            return ""

    def run(self) -> None:
        try:
            drv = self._driver_factory(self.serial)
        except Exception as error:  # noqa: BLE001
            self._emit_error(str(error))
            return
        seen: set[str] = set()
        seq = 0
        start = time.time()
        while not self._stop.is_set():
            if time.time() - start > self.max_seconds:
                self._emit_capped("timeout")
                return
            try:
                xml = drv.dump_xml()
            except Exception:  # noqa: BLE001
                xml = None
            if xml:
                xml = scrub_recon_xml(xml)
                digest = hashlib.sha256(xml.encode("utf-8")).hexdigest()
                if digest not in seen:
                    seen.add(digest)
                    try:
                        cur = drv.app_current() or {}
                    except Exception:  # noqa: BLE001
                        cur = {}
                    package = cur.get("package") or ""
                    activity = f"{package}/{cur.get('activity', '')}" if package else "unknown"
                    if self.app_version is None and package:
                        try:
                            self.app_version = drv.app_info(package).get("versionName") or ""
                        except Exception:  # noqa: BLE001
                            self.app_version = ""
                    seq += 1
                    try:
                        filename = f"{seq:03d}-{safe_name(activity)}.xml"
                        (self.session_dir / filename).write_text(xml, encoding="utf-8")
                    except Exception:  # noqa: BLE001
                        pass
                    xml_gz = base64.b64encode(gzip.compress(xml.encode("utf-8"))).decode("ascii")
                    if len(xml_gz) <= self.max_b64:
                        self.captures.append(
                            {
                                "seq": seq,
                                "package": package,
                                "activity": activity,
                                "sha256": digest,
                                "xmlGz": xml_gz,
                            }
                        )
                        shot = self._shot_jpeg_b64(drv)
                        if shot:
                            self.shots.append({"seq": seq, "jpgB64": shot})
                    self._emit_screen(len(self.captures), activity)
                    if len(self.captures) >= self.max_screens:
                        self._emit_capped("cap")
                        return
            time.sleep(RECON_POLL_INTERVAL)


class ReconWebWorker:
    """Captura de UN pago del recon por navegador, con la misma interfaz que `ReconCaptureWorker`
    (callbacks, `stop`/`wait`, `captures`/`shots`). No es un hilo propio: el trabajo corre en el
    hilo del runner del Chrome del recon, dueño de Playwright (`recon_web.capture_loop`)."""

    def __init__(
        self,
        runner,
        session: recon_web.ReconWebSession,
        session_dir: Path | str,
        max_seconds: float = RECON_WEB_MAX_PAYMENT_SECONDS,
        max_screens: int = RECON_WEB_MAX_SCREENS_PER_PAYMENT,
        max_b64: int = RECON_MAX_XMLGZ_B64,
        *,
        on_screen=None,
        on_capped=None,
        on_error=None,
    ) -> None:
        self._runner = runner
        self._session = session
        self._max_seconds = float(max_seconds)
        self._capturer = recon_web.ReconWebCapturer(session_dir, max_b64, max_screens)
        self._stop = threading.Event()
        self._fut = None
        self._on_screen = on_screen
        self._on_capped = on_capped
        self._on_error = on_error

    @property
    def captures(self) -> list[dict]:
        return self._capturer.captures

    @property
    def shots(self) -> list[dict]:
        return self._capturer.shots

    @property
    def app_version(self) -> str | None:
        return None

    def _screen_emit(self, count: int, title: str) -> None:
        if self._on_screen:
            try:
                self._on_screen(count, title)
            except Exception:  # noqa: BLE001
                log.exception("recon web: callback on_screen falló")

    def _capped_emit(self, motivo: str) -> None:
        if self._on_capped:
            try:
                self._on_capped(motivo)
            except Exception:  # noqa: BLE001
                log.exception("recon web: callback on_capped falló")

    def start(self) -> None:
        self._fut = self._runner.submit(
            recon_web.capture_loop,
            self._session,
            self._capturer,
            self._stop,
            self._screen_emit,
            self._capped_emit,
            self._max_seconds,
        )
        self._fut.add_done_callback(self._terminado)

    def _terminado(self, fut) -> None:
        if fut.exception() is not None and not self._stop.is_set():
            if self._on_error:
                try:
                    self._on_error(str(fut.exception()))
                except Exception:  # noqa: BLE001
                    log.exception("recon web: callback on_error falló")

    def stop(self) -> None:
        self._stop.set()

    def wait(self, ms: int = 0) -> None:
        try:
            self._fut.result(timeout=ms / 1000.0)
        except Exception:  # noqa: BLE001
            return


def send_payment(
    send_capture,
    send_screenshot,
    *,
    bank_slug: str,
    session_id: str,
    payment_index: int,
    app_version: str | None,
    captures: list[dict],
    done: bool,
    shots: list[dict] | None = None,
    rail: str | None = None,
    web: bool = False,
    start_url: str = "",
) -> bool:
    """Sube UN pago por el WS. Devuelve True si TODO se encoló; False si algo no tenía con quién
    hablar (sin socket no se canta «enviado»: el operador se entera y reintenta).

    En web parte las capturas en tandas que entran en un mensaje; `done` va sólo en la última.
    El riel viaja únicamente si el micro lo conoce (`rail_para_micro`); si no, el pago sube sin riel
    en vez de hacer rechazar el batch entero.
    """
    rail_micro = recon_rieles.rail_para_micro(rail)
    if rail and rail_micro is None:
        log.info("recon: el micro todavía no conoce el riel %s; el pago sube sin riel", rail)
    app_version = app_version or ""
    ok = True
    if web:
        tandas = recon_web.batches(captures) or [[]]
        for i, tanda in enumerate(tandas):
            payload = protocol.recon_capture(
                bank_slug,
                session_id,
                payment_index,
                app_version,
                rail=rail_micro,
                channel="BROWSER",
                start_url=(start_url or "").strip(),
                captures=tanda,
                done=bool(done) and i == len(tandas) - 1,
            )
            ok = bool(send_capture(payload)) and ok
    else:
        payload = protocol.recon_capture(
            bank_slug,
            session_id,
            payment_index,
            app_version,
            rail=rail_micro,
            captures=list(captures),
            done=bool(done),
        )
        ok = bool(send_capture(payload)) and ok
    for shot in shots or []:
        payload = protocol.recon_screenshot(
            bank_slug,
            session_id,
            payment_index,
            int(shot["seq"]),
            str(shot["jpgB64"]),
        )
        ok = bool(send_screenshot(payload)) and ok
    return ok


def send_payment_worker(
    ws,
    *,
    bank_slug: str,
    session_id: str,
    payment_index: int,
    app_version: str | None,
    captures: list[dict],
    done: bool,
    shots: list[dict] | None = None,
    rail: str | None = None,
    web: bool = False,
    start_url: str = "",
) -> bool:
    """Igual que `send_payment`, atado al `ws_client` del agente (`ws.send`)."""
    return send_payment(
        lambda payload: ws.send(protocol.RECON_CAPTURE, payload),
        lambda payload: ws.send(protocol.RECON_SCREENSHOT, payload),
        bank_slug=bank_slug,
        session_id=session_id,
        payment_index=payment_index,
        app_version=app_version,
        captures=captures,
        done=done,
        shots=shots,
        rail=rail,
        web=web,
        start_url=start_url,
    )
