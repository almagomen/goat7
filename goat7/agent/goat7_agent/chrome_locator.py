"""¿Está instalado Google Chrome? Sin Playwright: lo usan la capacidad `browser` del anuncio y la UI.

Los pagos web corren sobre el Chrome instalado (`channel="chrome"`), no sobre el Chromium de
Playwright: sin Chrome, el agente no declara la capacidad y avisa al operador.
"""

from __future__ import annotations

import os
import sys


def chrome_paths() -> list[str]:
    """Rutas donde puede estar Chrome en esta plataforma."""
    if sys.platform == "darwin":
        return ["/Applications/Google Chrome.app"]
    if sys.platform.startswith("win"):
        bases = (
            os.environ.get("ProgramFiles"),
            os.environ.get("ProgramFiles(x86)"),
            os.environ.get("LOCALAPPDATA"),
        )
        return [
            os.path.join(base, "Google", "Chrome", "Application", "chrome.exe")
            for base in bases
            if base
        ]
    return []


def chrome_installed() -> bool:
    return any(os.path.exists(path) for path in chrome_paths())
