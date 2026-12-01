"""
Un hilo fijo por cuenta web, dueño de su Playwright y de su Chrome.

La API síncrona de Playwright no se comparte entre hilos, así que todo lo que toca el browser de una
cuenta corre en SU hilo: los steps se encolan ahí y salen en serie. Dos cuentas son dos hilos y dos
Chrome, y corren en paralelo (carriles `acc:<accountRef>` del micro).
"""

from __future__ import annotations

import logging
import queue
import subprocess
import sys
import threading
from concurrent.futures import Future
from typing import Any, Callable

from . import chrome_locator

log = logging.getLogger("goat7.browser")

NO_WINDOW = 0x08000000 if sys.platform.startswith("win") else 0


class BrowserUnavailable(Exception):
    """No hay Chrome o falló el lanzamiento. El pago falla cerrado."""


class TargetClosedError(Exception):
    """El browser se cerró durante el trabajo (el operador cerró la ventana, Chrome se cayó). El
    próximo trabajo lo relanza."""


WEB_CHANNEL = "BROWSER"
LANE_PREFIX = "acc:"


def web_lane(data: dict[str, Any]) -> tuple[str | None, str | None]:
    """¿El step es de una cuenta web? → `(carril, None)`; `(None, error)` si le falta la cuenta;
    `(None, None)` si va al teléfono (camino de siempre, por `deviceFingerprint`).

    El carril `acc:<accountRef>` es la clave del lock y del runner en la UI, igual que el serial para
    un teléfono."""
    channel = str(data.get("channel") or "")
    if channel != WEB_CHANNEL:
        return (None, None)
    account_ref = str(data.get("accountRef") or "").strip()
    if not account_ref:
        return (None, "step web (channel BROWSER) sin accountRef")
    return (f"{LANE_PREFIX}{account_ref}", None)


def queue_key(data: dict[str, Any]) -> str:
    """Clave con la que se acumula un `queue.status` en la UI: `acc:<accountRef>` si la cola es de
    una cuenta web (`channel` BROWSER, como el carril del micro); si no, el `deviceFingerprint` de
    siempre."""
    account_ref = str(data.get("accountRef") or "").strip()
    channel = str(data.get("channel") or "")
    if channel == WEB_CHANNEL and account_ref:
        return f"{LANE_PREFIX}{account_ref}"
    return str(data.get("deviceFingerprint") or "")


_STOP = object()
_cleanup_lock = threading.Lock()
_cleanup_done = False


def cleanup_stale_chrome() -> None:
    """Cierra los Chrome que quedaron colgados con un perfil de GOAT7 (el proceso anterior murió
    sin cerrarlos). Un perfil lo abre un solo proceso a la vez: sin esto, el perfil queda tomado."""
    try:
        if sys.platform.startswith("win"):
            script = (
                "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | "
                "Where-Object { $_.CommandLine -like '*browser-profiles*' } | "
                "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
            )
            subprocess.run(
                ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
                capture_output=True,
                timeout=30,
                creationflags=NO_WINDOW,
            )
            return
        if sys.platform == "darwin":
            subprocess.run(
                ["pkill", "-f", "browser-profiles"],
                capture_output=True,
                timeout=15,
            )
            return
    except Exception as e:  # noqa: BLE001
        log.warning("no pude limpiar los Chrome colgados: %s", e)


def _cleanup_once() -> None:
    """La limpieza corre una sola vez por proceso y ANTES del primer lanzamiento: después mataría
    los Chrome de este mismo agente."""
    global _cleanup_done
    with _cleanup_lock:
        if not _cleanup_done:
            cleanup_stale_chrome()
            _cleanup_done = True


def launch_chrome(account_ref: str, hidden: bool) -> Any:
    """Lanzador real: Chrome instalado + perfil de la cuenta."""
    if not chrome_locator.chrome_installed():
        raise BrowserUnavailable("Google Chrome no está instalado")
    from . import browser_driver

    _cleanup_once()
    return browser_driver.launch_profile(browser_driver.profile_dir(account_ref), hidden)


class WebRunnerThread:
    """Hilo de una cuenta. `launcher(account_ref, hidden) -> driver` crea el driver (inyectable en
    tests); el driver tiene que exponer `alive()` y `close()`."""

    def __init__(
        self,
        account_ref: str,
        launcher: Callable[[str, bool], Any],
        hidden: bool = False,
    ) -> None:
        self.account_ref = account_ref
        self.hidden = hidden
        self._launcher = launcher
        self._driver: Any = None
        self._driver_hidden = False
        self._force_visible = False
        self._stopped = False
        self._jobs: queue.Queue[Any] = queue.Queue()
        self._thread = threading.Thread(
            target=self._loop,
            name=f"web-{account_ref}",
            daemon=True,
        )
        self._thread.start()

    def submit(self, fn: Callable[..., Any], *args: Any) -> Future:
        """Encola `fn(driver, *args)` para el hilo de la cuenta."""
        if self._stopped:
            raise BrowserUnavailable(
                f"el navegador de la cuenta {self.account_ref} está detenido"
            )
        fut: Future = Future()
        self._jobs.put((fut, fn, args))
        return fut

    def run(self, fn: Callable[..., Any], *args: Any, timeout: float | None = None) -> Any:
        """`submit` + esperar el resultado. Con timeout vencido lanza `TimeoutError`, pero el
        trabajo sigue en el hilo (no hay cancelación): el próximo queda en cola detrás de él."""
        return self.submit(fn, *args).result(timeout=timeout)

    def show(self) -> Future:
        """«Abrir navegador»: lo trae al frente, y si estaba oculto lo relanza visible."""
        self._force_visible = True
        return self.submit(lambda driver: driver.bring_to_front())

    def stop(self, timeout: float = 5) -> None:
        """Cierra el browser y termina el hilo. `timeout=0` no espera (lo usa `stop_all`)."""
        if not self._stopped:
            self._stopped = True
            self._jobs.put(_STOP)
        if timeout:
            self._thread.join(timeout)

    def _loop(self) -> None:
        while True:
            item = self._jobs.get()
            if item is _STOP:
                break
            fut, fn, args = item
            if not fut.set_running_or_notify_cancel():
                continue
            try:
                driver = self._ensure_driver()
                fut.set_result(fn(driver, *args))
            except BaseException as e:  # noqa: BLE001
                if self._driver is not None and not self._driver.alive():
                    self._discard()
                    e = TargetClosedError(
                        f"se cerró el navegador de la cuenta {self.account_ref}: {e}"
                    )
                fut.set_exception(e)
        self._discard()
        while True:
            try:
                item = self._jobs.get_nowait()
            except queue.Empty:
                return
            if item is not _STOP:
                item[0].set_exception(BrowserUnavailable("navegador detenido"))

    def _ensure_driver(self) -> Any:
        hidden = self.hidden and not self._force_visible
        if self._driver is not None and (
            not self._driver.alive() or (self._driver_hidden and not hidden)
        ):
            self._discard()
        if self._driver is None:
            try:
                self._driver = self._launcher(self.account_ref, hidden)
            except BrowserUnavailable:
                raise
            except Exception as e:  # noqa: BLE001
                raise BrowserUnavailable(f"no se pudo abrir Chrome: {e}") from e
            self._driver_hidden = hidden
        self._force_visible = False
        return self._driver

    def _discard(self) -> None:
        if self._driver is None:
            return
        try:
            self._driver.close()
        except Exception:  # noqa: BLE001
            pass
        self._driver = None


class BrowserRuntime:
    """Registro `accountRef → WebRunnerThread`. `stop_all` al cerrar la app."""

    def __init__(
        self,
        launcher: Callable[[str, bool], Any],
        hidden: bool = False,
    ) -> None:
        self._launcher = launcher
        self._hidden = hidden
        self._runners: dict[str, WebRunnerThread] = {}
        self._lock = threading.Lock()

    def get_or_start(self, account_ref: str) -> WebRunnerThread:
        with self._lock:
            runner = self._runners.get(account_ref)
            if runner is None:
                runner = WebRunnerThread(account_ref, self._launcher, self._hidden)
                self._runners[account_ref] = runner
            return runner

    def set_hidden(self, hidden: bool) -> None:
        """Switch «ocultar navegador»: vale para los próximos lanzamientos."""
        with self._lock:
            self._hidden = hidden
            for runner in self._runners.values():
                runner.hidden = hidden

    def stop_all(self, timeout: float = 5) -> None:
        with self._lock:
            runners = list(self._runners.values())
            self._runners = {}
        for runner in runners:
            runner.stop(0)
        for runner in runners:
            runner.stop(timeout)
