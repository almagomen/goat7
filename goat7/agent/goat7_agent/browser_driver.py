"""
Driver web: Playwright sobre el Google Chrome instalado, con un perfil persistente por cuenta.

Misma interfaz que usa el `executor` con el driver Android (`OPS`, `dump()`, `capture_format`,
`screen_texts()`, `screenshot_b64()`), así el ejecutor de primitivas no sabe con cuál corre.

Playwright se importa DENTRO de `launch_profile`: los tests no lo instalan. La API síncrona de
Playwright no se comparte entre hilos: cada driver vive y muere en el hilo de su cuenta
(`browser_runtime.WebRunnerThread`).
"""

from __future__ import annotations

import base64
import json
import logging
import re
from pathlib import Path
from typing import Any

from . import config
from .driver import ElementNotFound

log = logging.getLogger("goat7.browser")

PROFILES_DIR = config.PROFILE_DIR

PREFS: dict[str, Any] = {
    "credentials_enable_service": False,
    "profile": {
        "password_manager_enabled": False,
        "password_manager_leak_detection": False,
    },
    "autofill": {
        "enabled": False,
        "profile_enabled": False,
        "credit_card_enabled": False,
    },
}

_ACCOUNT_REF_RE = re.compile(r"[A-Za-z0-9_-]+")


def profile_dir(account_ref: Any = None) -> Path:
    """Carpeta del perfil de Chrome de la cuenta. El `accountRef` viene del micro y termina en una
    ruta: se rechaza cualquier cosa que no sea un identificador (`..`, separadores)."""
    ref = str(account_ref or "")
    if not _ACCOUNT_REF_RE.fullmatch(ref):
        raise ValueError(f"accountRef inválido para un perfil: {ref!r}")
    return PROFILES_DIR / ref


def _merge(base: dict[str, Any], extra: dict[str, Any]) -> dict[str, Any]:
    for k, v in extra.items():
        if isinstance(v, dict) and isinstance(base.get(k), dict):
            _merge(base[k], v)
            continue
        base[k] = v
    return base


def seed_preferences(profile: Path | str) -> Path:
    """Escribe o combina `<perfil>/Default/Preferences` con `PREFS`, sin pisar el resto de las
    claves. Se llama antes de cada lanzamiento: Chrome lee el archivo al arrancar."""
    path = Path(profile) / "Default" / "Preferences"
    path.parent.mkdir(parents=True, exist_ok=True)
    datos: dict[str, Any] = {}
    if path.exists():
        try:
            datos = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(datos, dict):
                datos = {}
        except (OSError, ValueError):
            datos = {}
    _merge(datos, PREFS)
    path.write_text(json.dumps(datos), encoding="utf-8")
    return path


def launch_profile(profile: Path | str, hidden: bool = False) -> "BrowserDriver":
    """Abre el Chrome instalado con el perfil persistente `profile`. Devuelve un `BrowserDriver`."""
    from playwright.sync_api import sync_playwright

    seed_preferences(profile)
    args = ["--disable-blink-features=AutomationControlled"]
    if hidden:
        args.append("--window-position=-32000,-32000")
    pw = sync_playwright().start()
    try:
        context = pw.chromium.launch_persistent_context(
            str(profile),
            channel="chrome",
            headless=False,
            chromium_sandbox=True,
            ignore_default_args=["--enable-automation"],
            args=args,
        )
        page = context.pages[0] if context.pages else context.new_page()
        return BrowserDriver(context, page, playwright=pw)
    except Exception:
        pw.stop()
        raise


def _ms(timeout_s: Any) -> float:
    return float(timeout_s) * 1000


class BrowserDriver:
    """Primitivas web. Todas aceptan `frame=` (selector del iframe) y `timeout` en segundos, como el
    driver Android."""

    OPS = frozenset(
        {
            "fill",
            "goto",
            "click",
            "exists",
            "get_text",
            "wait_gone",
            "is_visible",
            "screen_texts",
            "trace_screen",
            "wait_visible",
            "select_option",
            "screenshot_b64",
            "press_sequentially",
        }
    )
    capture_format = "html"

    def __init__(self, context: Any, page: Any, playwright: Any = None) -> None:
        self.context = context
        self.page = page
        self._playwright = playwright
        self._closed = False
        context.on("close", lambda: setattr(self, "_closed", True))

    def alive(self) -> bool:
        """¿Sigue vivo el Chrome de la cuenta? Con una ida y vuelta real: Playwright procesa el
        evento `close` recién durante una llamada, así que con el hilo quieto el flag queda viejo
        cuando el operador cierra la ventana, y el próximo step moría con `TargetClosedError` en vez
        de relanzarlo. `cookies` va al browser y no a la página: no falla a mitad de una
        navegación."""
        if self._closed or self.page.is_closed():
            return False
        try:
            self.context.cookies("https://goat7.invalid")
            return not self._closed and not self.page.is_closed()
        except Exception:
            self._closed = True
            return False

    def bring_to_front(self) -> None:
        self.page.bring_to_front()

    def close(self) -> None:
        for fn in (self.context.close, getattr(self._playwright, "stop", None)):
            if fn is None:
                continue
            try:
                fn()
            except Exception:  # noqa: BLE001
                pass
        self._closed = True

    def _loc(self, selector: str, frame: str | None = None) -> Any:
        base = self.page.frame_locator(frame) if frame else self.page
        return base.locator(selector)

    def _accion(self, selector: str, fn: Any) -> Any:
        """El timeout de Playwright es "no encontré el elemento": mismo error que el driver
        Android."""
        try:
            return fn()
        except Exception as e:  # noqa: BLE001
            if type(e).__name__ == "TimeoutError":
                raise ElementNotFound(selector) from e
            raise

    def goto(self, url: str, timeout: float = 30) -> bool:
        self.page.goto(url, timeout=_ms(timeout))
        return True

    def fill(self, selector: str, text: str, frame: str | None = None, timeout: float = 10) -> bool:
        loc = self._loc(selector, frame)
        return self._accion(
            selector,
            lambda: loc.fill(text, timeout=_ms(timeout)) or True,
        )

    def press_sequentially(
        self,
        selector: str,
        text: str,
        frame: str | None = None,
        delay: float = 50,
        timeout: float = 10,
    ) -> bool:
        loc = self._loc(selector, frame)
        return self._accion(
            selector,
            lambda: loc.press_sequentially(text, delay=delay, timeout=_ms(timeout)) or True,
        )

    def click(
        self,
        selector: str,
        frame: str | None = None,
        timeout: float = 10,
        no_wait_after: bool = False,
    ) -> bool:
        loc = self._loc(selector, frame)
        return self._accion(
            selector,
            lambda: loc.click(timeout=_ms(timeout), no_wait_after=no_wait_after) or True,
        )

    def select_option(
        self,
        selector: str,
        value: str | None = None,
        label: str | None = None,
        frame: str | None = None,
        timeout: float = 10,
        label_contains: str | None = None,
    ) -> bool:
        loc = self._loc(selector, frame)
        if label_contains:
            return self._accion(
                selector,
                lambda: self._select_contains(loc, selector, label_contains, timeout),
            )
        opcion = {k: v for k, v in (("value", value), ("label", label)) if v is not None}
        return self._accion(
            selector,
            lambda: loc.select_option(**opcion, timeout=_ms(timeout)),
        )

    def _select_contains(self, loc: Any, selector: str, texto: str, timeout: float) -> Any:
        """Elige la PRIMERA opción cuyo texto contiene `texto` (sin distinguir mayúsculas). Para
        listas donde ni el valor ni el texto completo se conocen de antemano: la cuenta a debitar de
        Banesco tiene `value` «índice|saldo» y el texto empieza con la cuenta enmascarada."""
        loc.wait_for(state="attached", timeout=_ms(timeout))
        aguja = texto.lower()
        for i, opcion in enumerate(loc.locator("option").all_inner_texts()):
            if aguja not in opcion.lower():
                continue
            return loc.select_option(index=i, timeout=_ms(timeout))
        raise ElementNotFound(f"{selector}: ninguna opción contiene {texto!r}")

    def _espera(
        self,
        selector: str,
        frame: str | None = None,
        state: str = "visible",
        timeout: float = 10,
    ) -> bool:
        try:
            self._loc(selector, frame).first.wait_for(state=state, timeout=_ms(timeout))
            return True
        except Exception as e:  # noqa: BLE001
            if type(e).__name__ == "TimeoutError":
                return False
            raise

    def wait_visible(self, selector: str, frame: str | None = None, timeout: float = 10) -> bool:
        return self._espera(selector, frame, "visible", timeout)

    def wait_gone(self, selector: str, frame: str | None = None, timeout: float = 10) -> bool:
        return self._espera(selector, frame, "hidden", timeout)

    def exists(self, selector: str, frame: str | None = None, timeout: float = 10) -> bool:
        return self._espera(selector, frame, "attached", timeout)

    def is_visible(self, selector: str, frame: str | None = None) -> bool:
        return self._loc(selector, frame).first.is_visible()

    def get_text(self, selector: str, frame: str | None = None, timeout: float = 10) -> str:
        loc = self._loc(selector, frame)
        return self._accion(selector, lambda: loc.inner_text(timeout=_ms(timeout)) or "")

    def screen_texts(self) -> list[str]:
        """Líneas de texto visible de la página y de sus iframes, en orden."""
        out: list[str] = []
        for fr in self.page.frames:
            try:
                texto = fr.locator("body").inner_text(timeout=2000)
                out.extend(t.strip() for t in texto.splitlines() if t.strip())
            except Exception:  # noqa: BLE001
                continue
        return out

    def screenshot_b64(self) -> str:
        """PNG de la página en base64. '' si no se pudo (best-effort, como en Android)."""
        try:
            return base64.b64encode(self.page.screenshot(type="png")).decode("ascii")
        except Exception as e:  # noqa: BLE001
            log.warning("no pude capturar la página: %s", e)
            return ""

    def dump(self) -> str:
        """HTML de la página y de sus iframes (para la traza y el fallo)."""
        partes = [self.page.content()]
        for fr in self.page.frames[1:]:
            try:
                partes.append(f"<!-- frame: {fr.url} -->\n{fr.content()}")
            except Exception:  # noqa: BLE001
                continue
        return "\n".join(partes)
