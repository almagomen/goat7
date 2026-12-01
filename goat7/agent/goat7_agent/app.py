"""Arranque del agente de escritorio GOAT7 (clon).

Un solo proceso: logging a archivo y consola, directorios del home del agente, y la ventana Qt que
engancha el cliente WS. La config se resuelve por entorno ANTES de importar `config`, así los flags
`--ws-url` / `--panel-url` pisan los valores por defecto.
"""

from __future__ import annotations

import argparse
import logging
import logging.handlers
import os
import signal
import sys
from pathlib import Path

LOG_FORMAT = "%(asctime)s %(levelname)s %(name)s: %(message)s"
DEFAULT_VERSION = "v0.1.0-clone"


def _app_user_model_id() -> None:
    if sys.platform != "win32":
        return
    try:
        import ctypes

        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("GOAT7.Agent.Clone")
    except Exception:  # noqa: BLE001
        return


def _setup_logging(log_dir: Path, verbose: bool) -> logging.Logger:
    log_dir.mkdir(parents=True, exist_ok=True)
    root = logging.getLogger()
    level = logging.DEBUG if verbose else logging.INFO
    root.setLevel(level)
    fmt = logging.Formatter(LOG_FORMAT)

    file_handler = logging.handlers.RotatingFileHandler(
        log_dir / "agent.log",
        maxBytes=5_000_000,
        backupCount=3,
        encoding="utf-8",
    )
    file_handler.setFormatter(fmt)
    file_handler.setLevel(level)
    root.addHandler(file_handler)

    console = logging.StreamHandler()
    console.setFormatter(fmt)
    console.setLevel(level)
    root.addHandler(console)
    return logging.getLogger("goat7.app")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="goat7-agent",
        description="Agente de escritorio GOAT7 (clon): telefonos, Chrome, pagos y recon.",
    )
    parser.add_argument(
        "--version",
        action="version",
        version=os.environ.get("SILVER_AGENT_VERSION", DEFAULT_VERSION),
    )
    parser.add_argument("--verbose", action="store_true", help="logging DEBUG")
    parser.add_argument("--ws-url", help="pisa SILVER_WS_URL (ws://... o wss://...)")
    parser.add_argument("--panel-url", help="pisa SILVER_PANEL_URL (http://... o https://...)")
    parser.add_argument("--home", help="pisa SILVER_HOME (carpeta de estado del agente)")
    args = parser.parse_args(argv)

    if args.ws_url:
        os.environ["SILVER_WS_URL"] = args.ws_url
    if args.panel_url:
        os.environ["SILVER_PANEL_URL"] = args.panel_url
    if args.home:
        os.environ["SILVER_HOME"] = str(Path(args.home).expanduser())

    from . import config
    from .ui import MainWindow

    config.ensure_dirs()
    log = _setup_logging(config.LOG_DIR, args.verbose)
    log.info(
        "GOAT7 clon %s · home=%s · ws=%s · panel=%s",
        config.APP_VERSION,
        config.HOME,
        config.WS_URL,
        config.PANEL_URL,
    )

    _app_user_model_id()

    from PySide6 import QtCore, QtWidgets

    app = QtWidgets.QApplication([sys.argv[0]])
    app.setApplicationName("GOAT7")
    app.setApplicationDisplayName("GOAT7 · agente clon")
    app.setOrganizationName("GOAT7-Clone")
    app.setApplicationVersion(config.APP_VERSION)

    def _quit(*_args: object) -> None:
        app.quit()

    signal.signal(signal.SIGINT, _quit)
    signal.signal(signal.SIGTERM, _quit)
    heartbeat = QtCore.QTimer()
    heartbeat.setInterval(250)
    heartbeat.timeout.connect(lambda: None)
    heartbeat.start()

    window = MainWindow()
    window.show()
    log.info("ventana lista")
    try:
        return app.exec()
    finally:
        log.info("cerrando")
        window.shutdown()


if __name__ == "__main__":
    raise SystemExit(main())
