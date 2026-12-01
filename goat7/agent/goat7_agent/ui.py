"""Cockpit Qt del agente: conexión, dispositivos, cuentas, credenciales, pagos, recon y perfil.

La UI no ejecuta lógica de banco: engancha los módulos (`stepped`, `web_runner`, `recon`, `devices`)
y muestra/administra lo que el micro manda. Los workers hablan por callbacks; acá se convierten en
señales Qt para que todo lo que toca widgets corra en el hilo de la interfaz.
"""

from __future__ import annotations

import json
import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable

from PySide6 import QtCore, QtGui, QtWidgets

from . import (
    amount,
    browser_runtime,
    config,
    devices,
    protocol,
    recon,
    recon_rieles,
    secrets_schema,
    stepped,
    support_link,
    updater,
    web_runner,
)
from .auth import (
    DeviceAuth,
    TokenPair,
    desktop_pkce_login,
    issue_agent_tokens,
    login_password,
    verify_2fa,
)
from .secrets_store import MACHINE_USER, SecretStore
from .state import load_install_id
from .ws_client import AgentClient
from .queue_worker import AgentQueueWorker

log = logging.getLogger("goat7.ui")

CURRENCIES = ("VES", "ARS", "COP", "BRL", "MXN", "CLP", "PEN", "USD")


class WsBridge(QtCore.QObject):
    connected = QtCore.Signal()
    disconnected = QtCore.Signal()
    event = QtCore.Signal(str, object)

    def on_connected(self) -> None:
        self.connected.emit()

    def on_disconnected(self) -> None:
        self.disconnected.emit()

    def on_event(self, event: str, data: dict[str, Any]) -> None:
        self.event.emit(event, data)


class FnWorker(QtCore.QThread):
    done = QtCore.Signal(object)
    fail = QtCore.Signal(str)

    def __init__(self, fn: Callable[[], Any], parent: QtCore.QObject | None = None) -> None:
        super().__init__(parent)
        self._fn = fn

    def run(self) -> None:
        try:
            self.done.emit(self._fn())
        except Exception as error:  # noqa: BLE001
            self.fail.emit(str(error))


class LogBridge(QtCore.QObject):
    message = QtCore.Signal(str)


class QtLogHandler(logging.Handler):
    def __init__(self, bridge: LogBridge) -> None:
        super().__init__()
        self.bridge = bridge

    def emit(self, record: logging.LogRecord) -> None:
        try:
            self.bridge.message.emit(self.format(record))
        except Exception:  # noqa: BLE001
            return


class LoginDialog(QtWidgets.QDialog):
    def __init__(self, parent: QtWidgets.QWidget, auth: DeviceAuth) -> None:
        super().__init__(parent)
        self.auth = auth
        self.result_pair: TokenPair | None = None
        self._workers: list[FnWorker] = []
        self.setWindowTitle("Entrar a GOAT7")
        self.setMinimumWidth(420)
        layout = QtWidgets.QVBoxLayout(self)

        self.url_label = QtWidgets.QLabel(f"Panel: {config.PANEL_URL}")
        self.url_label.setWordWrap(True)
        layout.addWidget(self.url_label)

        form = QtWidgets.QFormLayout()
        self.email = QtWidgets.QLineEdit()
        self.email.setPlaceholderText("email")
        self.password = QtWidgets.QLineEdit()
        self.password.setEchoMode(QtWidgets.QLineEdit.EchoMode.Password)
        self.password.setPlaceholderText("contraseña")
        form.addRow("Email", self.email)
        form.addRow("Clave", self.password)
        layout.addLayout(form)

        row = QtWidgets.QHBoxLayout()
        self.btn_login = QtWidgets.QPushButton("Entrar")
        self.btn_oauth = QtWidgets.QPushButton("Entrar con el navegador")
        row.addWidget(self.btn_login)
        row.addWidget(self.btn_oauth)
        layout.addLayout(row)

        self.status = QtWidgets.QLabel("")
        self.status.setWordWrap(True)
        layout.addWidget(self.status)

        self.btn_login.clicked.connect(self._password_login)
        self.btn_oauth.clicked.connect(self._oauth_login)
        self.password.returnPressed.connect(self._password_login)

    def _run_bg(self, fn: Callable[[], Any], ok: Callable[[Any], None], fail: Callable[[str], None]) -> None:
        worker = FnWorker(fn, self)
        self._workers.append(worker)
        worker.done.connect(ok)
        worker.fail.connect(fail)
        worker.finished.connect(lambda: self._workers.remove(worker) if worker in self._workers else None)
        worker.start()

    def _fail(self, message: str) -> None:
        self.status.setText(f"✗ {message}")
        self.status.setStyleSheet("color:#b00020;")

    def _busy(self, text: str) -> None:
        self.status.setText(text)
        self.status.setStyleSheet("color:#555;")
        self.btn_login.setEnabled(False)
        self.btn_oauth.setEnabled(False)

    def _idle(self) -> None:
        self.btn_login.setEnabled(True)
        self.btn_oauth.setEnabled(True)

    def _password_login(self) -> None:
        email = self.email.text().strip()
        password = self.password.text()
        if not email or not password:
            self._fail("completá email y clave")
            return
        self._busy("Entrando…")
        self._run_bg(
            lambda: login_password(config.PANEL_URL, email, password),
            self._step1,
            self._login_failed,
        )

    def _step1(self, data: dict[str, Any]) -> None:
        token = str(data.get("token") or "")
        if token:
            self._issue(token)
            return
        pending = str(data.get("pending2FAToken") or "")
        if not pending:
            self._login_failed("respuesta de login sin token")
            return
        code, ok = QtWidgets.QInputDialog.getText(
            self,
            "Verificación",
            "Código de verificación (2FA):",
        )
        if not ok or not code.strip():
            self._idle()
            self.status.setText("Login cancelado.")
            return
        totp = bool(data.get("hasTOTP"))
        self._busy("Verificando código…")
        self._run_bg(
            lambda: verify_2fa(config.PANEL_URL, pending, code.strip(), totp=totp),
            lambda result: self._issue(str(result.get("token") or "")),
            self._login_failed,
        )

    def _issue(self, session_token: str) -> None:
        if not session_token:
            self._login_failed("el panel no devolvió sesión")
            return
        self._busy("Pidiendo tokens del agente…")
        self._run_bg(
            lambda: issue_agent_tokens(config.PANEL_URL, session_token),
            self._tokens,
            self._login_failed,
        )

    def _tokens(self, data: dict[str, Any]) -> None:
        pair = TokenPair.from_response(data)
        if not pair.access or not pair.refresh:
            self._login_failed("tokens vacíos")
            return
        self._accept_pair(pair)

    def _accept_pair(self, pair: TokenPair) -> None:
        self.auth.accept(pair)
        self.result_pair = pair
        self._idle()
        self.accept()

    def _login_failed(self, message: str) -> None:
        self._idle()
        self._fail(message)

    def _oauth_login(self) -> None:
        self._busy("Abriendo el navegador para el login…")
        self._run_bg(
            desktop_pkce_login,
            lambda pair: self._accept_pair(pair) if pair else self._login_failed("login cancelado"),
            self._login_failed,
        )


class QueueDialog(QtWidgets.QDialog):
    def __init__(self, parent: QtWidgets.QWidget, items: list[dict[str, Any]]) -> None:
        super().__init__(parent)
        self.setWindowTitle("Confirmar cola")
        self.setMinimumWidth(620)
        self.items = list(items or [])
        self.checks: list[tuple[str, QtWidgets.QCheckBox]] = []
        layout = QtWidgets.QVBoxLayout(self)
        note = QtWidgets.QLabel(
            "Después de una desconexión larga, confirmá qué pagos se ejecutan. "
            "Lo que no marques se descarta."
        )
        note.setWordWrap(True)
        layout.addWidget(note)
        if not self.items:
            layout.addWidget(QtWidgets.QLabel("No hay pagos retenidos."))
        for item in self.items:
            execution_id = str(item.get("executionId") or "")
            text = " · ".join(
                part
                for part in (
                    str(item.get("reference") or execution_id),
                    f"{item.get('currency', '')} {item.get('amount', '')}".strip(),
                    str(item.get("destinationHolder") or ""),
                    str(item.get("destinationAccount") or ""),
                )
                if part
            )
            check = QtWidgets.QCheckBox(text)
            check.setChecked(True)
            layout.addWidget(check)
            self.checks.append((execution_id, check))
        buttons = QtWidgets.QDialogButtonBox(
            QtWidgets.QDialogButtonBox.StandardButton.Ok | QtWidgets.QDialogButtonBox.StandardButton.Cancel
        )
        buttons.button(QtWidgets.QDialogButtonBox.StandardButton.Ok).setText("Confirmar")
        buttons.button(QtWidgets.QDialogButtonBox.StandardButton.Cancel).setText("Descartar todos")
        buttons.accepted.connect(self.accept)
        buttons.rejected.connect(self.reject)
        layout.addWidget(buttons)

    def selection(self) -> tuple[list[str], list[str]]:
        execute = [execution_id for execution_id, check in self.checks if check.isChecked()]
        discard = [execution_id for execution_id, check in self.checks if not check.isChecked()]
        return (execute, discard)


class MainWindow(QtWidgets.QMainWindow):
    scan_done = QtCore.Signal(object, bool)
    phone_trouble = QtCore.Signal()
    recon_screen = QtCore.Signal(int, str)
    recon_capped = QtCore.Signal(str)
    recon_error = QtCore.Signal(str)
    ask_request = QtCore.Signal(str, object, float, object, object)

    def __init__(self) -> None:
        super().__init__()
        self.setWindowTitle(f"GOAT7 · agente clon {config.APP_VERSION}")
        self.resize(1180, 780)

        self.auth = DeviceAuth()
        self.install_id = load_install_id()
        self.agent_id = self.install_id
        self.bridge = WsBridge()
        self.bridge.connected.connect(self._on_connected)
        self.bridge.disconnected.connect(self._on_disconnected)
        self.bridge.event.connect(self._on_event)
        self.ask_request.connect(self._show_ask)
        self.phone_trouble.connect(self._on_phone_trouble)

        self.client: AgentClient | None = None
        self._queue_worker: AgentQueueWorker | None = None
        self._client_thread: threading.Thread | None = None
        self._workers: list[FnWorker] = []
        self._scanning = False
        self._announce_pending = False
        self._last_announce = ""
        self._last_phone_rescan = 0.0
        self._caps_level = 2
        self._devices: list[devices.DeviceInfo] = []
        self._accounts: list[dict[str, Any]] = []
        self._rail_fields: dict[str, Any] = {}
        self._rail_fields_by_provider: dict[str, Any] = {}
        self._payment_method = ""
        self._manual_payments_enabled = True
        self._bank_catalog: list[dict[str, Any]] = []
        self._bank_packages: list[str] = []
        self._pending_banks_action: str | None = None
        self._queue_items: list[dict[str, Any]] = []
        self._confirm_prompted = False
        self._cred_specs: list[dict[str, Any]] = []
        self._step_pool = ThreadPoolExecutor(max_workers=8, thread_name_prefix="step")
        self._runners: dict[str, stepped.SteppedRunner] = {}
        self._web_runners: dict[str, web_runner.WebSteppedRunner] = {}
        self._runners_lock = threading.Lock()
        self._web_runtime = browser_runtime.BrowserRuntime(browser_runtime.launch_chrome)
        self.scanner = devices.DeviceScanner()

        self._recon_session_id: str | None = None
        self._recon_payment_index = 0
        self._recon_dir = None
        self._recon_app_version: str | None = None
        self._recon_pagos_por_riel: dict[str, int] = {}
        self._recon_rail_actual: str | None = None
        self._recon_bank_slug: str | None = None
        self._recon_serial: str | None = None
        self._recon_worker = None
        self._recon_web_runner = None
        self._recon_web_session = None
        self._recon_web_profile = None
        self._recon_busy = False

        self._log_bridge = LogBridge()
        self._log_bridge.message.connect(self._append_log)
        self._log_handler = QtLogHandler(self._log_bridge)
        self._log_handler.setFormatter(
            logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s", "%H:%M:%S")
        )
        logging.getLogger().addHandler(self._log_handler)
        logging.getLogger().setLevel(logging.INFO)

        self._build_ui()
        self.scan_done.connect(self._on_scan_done)
        self.recon_screen.connect(self._on_recon_screen)
        self.recon_capped.connect(self._on_recon_capped)
        self.recon_error.connect(self._on_recon_error)

        self._scan_timer = QtCore.QTimer(self)
        self._scan_timer.setInterval(20000)
        self._scan_timer.timeout.connect(lambda: self._scan_async(announce=True))
        self._scan_timer.start()

        updater.clear_pending_marker()
        self._update_timer = QtCore.QTimer(self)
        self._update_timer.setInterval(max(60_000, int(config.UPDATE_CHECK_INTERVAL_S * 1000)))
        self._update_timer.timeout.connect(self._check_updates)
        self._update_timer.start()
        QtCore.QTimer.singleShot(2500, self._check_updates)

        if self.auth.has_refresh:
            self._start_client()
        else:
            self._set_conn("Sin sesión: entrá con el botón «Entrar».", False)
        self._scan_async(announce=False)

    # -- armado ----------------------------------------------------------

    def _build_ui(self) -> None:
        central = QtWidgets.QWidget()
        self.setCentralWidget(central)
        outer = QtWidgets.QVBoxLayout(central)

        top = QtWidgets.QHBoxLayout()
        self.conn_label = QtWidgets.QLabel("● desconectado")
        self.conn_label.setStyleSheet("color:#b00020;font-weight:bold;")
        top.addWidget(self.conn_label)
        top.addStretch(1)
        self.btn_login = QtWidgets.QPushButton("Entrar")
        self.btn_logout = QtWidgets.QPushButton("Salir")
        self.btn_scan = QtWidgets.QPushButton("Escanear teléfonos")
        self.chk_hidden = QtWidgets.QCheckBox("Ocultar Chrome")
        top.addWidget(self.chk_hidden)
        top.addWidget(self.btn_scan)
        top.addWidget(self.btn_login)
        top.addWidget(self.btn_logout)
        outer.addLayout(top)

        self.failure_banner = QtWidgets.QLabel("")
        self.failure_banner.setWordWrap(True)
        self.failure_banner.setStyleSheet("background:#fdecea;color:#611a15;padding:6px;border:1px solid #f5c6cb;")
        self.failure_banner.hide()
        outer.addWidget(self.failure_banner)

        self.tabs = QtWidgets.QTabWidget()
        outer.addWidget(self.tabs, 1)
        self.tabs.addTab(self._build_payments_tab(), "Pagos")
        self.tabs.addTab(self._build_devices_tab(), "Dispositivos")
        self.tabs.addTab(self._build_credentials_tab(), "Credenciales")
        self.tabs.addTab(self._build_recon_tab(), "Recon")
        self.tabs.addTab(self._build_profile_tab(), "Perfil")
        self.tabs.addTab(self._build_log_tab(), "Log")

        self.status = self.statusBar()
        self.status.showMessage("listo")

        self.btn_login.clicked.connect(self._login)
        self.btn_logout.clicked.connect(self._logout)
        self.btn_scan.clicked.connect(lambda: self._scan_async(announce=True))
        self.chk_hidden.toggled.connect(self._on_hidden_toggled)

    def _build_payments_tab(self) -> QtWidgets.QWidget:
        page = QtWidgets.QWidget()
        layout = QtWidgets.QVBoxLayout(page)

        row = QtWidgets.QHBoxLayout()
        self.queue_label = QtWidgets.QLabel("cola: —")
        row.addWidget(self.queue_label)
        self.btn_queue = QtWidgets.QPushButton("Confirmar cola")
        self.btn_queue.setEnabled(False)
        self.btn_queue.clicked.connect(self._open_queue_dialog)
        row.addWidget(self.btn_queue)
        row.addStretch(1)
        for text, slot in (
            ("Perfil", lambda: self._send(protocol.PROFILE_GET, {})),
            ("2FA", lambda: self._send(protocol.PAYMENT_2FA_REQUEST, {})),
            ("Bancos", self._show_banks),
        ):
            button = QtWidgets.QPushButton(text)
            button.clicked.connect(slot)
            row.addWidget(button)
        layout.addLayout(row)

        self.accounts_table = QtWidgets.QTableWidget(0, 5)
        self.accounts_table.setHorizontalHeaderLabels(["Cuenta", "Banco", "Canal", "Rieles", "Teléfono"])
        self.accounts_table.horizontalHeader().setSectionResizeMode(QtWidgets.QHeaderView.ResizeMode.Stretch)
        self.accounts_table.setSelectionBehavior(QtWidgets.QAbstractItemView.SelectionBehavior.SelectRows)
        self.accounts_table.setEditTriggers(QtWidgets.QAbstractItemView.EditTrigger.NoEditTriggers)
        self.accounts_table.itemSelectionChanged.connect(self._on_account_changed)
        layout.addWidget(self.accounts_table, 1)

        account_buttons = QtWidgets.QHBoxLayout()
        self.btn_add_account = QtWidgets.QPushButton("Agregar cuenta")
        self.btn_move_account = QtWidgets.QPushButton("Mover a teléfono")
        account_buttons.addWidget(self.btn_add_account)
        account_buttons.addWidget(self.btn_move_account)
        account_buttons.addStretch(1)
        self.threshold_label = QtWidgets.QLabel("")
        self.threshold_label.setWordWrap(True)
        account_buttons.addWidget(self.threshold_label, 2)
        layout.addLayout(account_buttons)

        pay_box = QtWidgets.QGroupBox("Pago de prueba")
        form = QtWidgets.QFormLayout(pay_box)
        self.pay_rail = QtWidgets.QComboBox()
        self.pay_amount = QtWidgets.QLineEdit()
        self.pay_amount.setPlaceholderText("10,00")
        self.pay_code = QtWidgets.QLineEdit()
        self.pay_code.setPlaceholderText("código 2FA (6 dígitos), si hace falta")
        self.pay_code.setMaxLength(6)
        self.btn_pay_code = QtWidgets.QPushButton("Pedir código")
        self.btn_pay_code.setEnabled(False)
        self.btn_pay_code.setToolTip("Sólo para 2FA por email")
        pay_code_row = QtWidgets.QWidget()
        pay_code_layout = QtWidgets.QHBoxLayout(pay_code_row)
        pay_code_layout.setContentsMargins(0, 0, 0, 0)
        pay_code_layout.addWidget(self.pay_code, 1)
        pay_code_layout.addWidget(self.btn_pay_code)
        self.pay_dry = QtWidgets.QCheckBox("dry run (no toca el banco)")
        self.pay_dry.setChecked(True)
        form.addRow("Riel", self.pay_rail)
        form.addRow("Monto", self.pay_amount)
        form.addRow("2FA", pay_code_row)
        form.addRow("", self.pay_dry)
        self.dest_box = QtWidgets.QWidget()
        self.dest_form = QtWidgets.QFormLayout(self.dest_box)
        self.dest_form.setContentsMargins(0, 0, 0, 0)
        form.addRow("Destino", self.dest_box)
        self.btn_pay = QtWidgets.QPushButton("Pagar")
        form.addRow("", self.btn_pay)
        layout.addWidget(pay_box)

        self.pay_rail.currentIndexChanged.connect(self._rebuild_destination)
        self.btn_pay.clicked.connect(self._send_payment)
        self.btn_pay_code.clicked.connect(lambda: self._send(protocol.PAYMENT_2FA_REQUEST, {}))
        self.btn_add_account.clicked.connect(self._add_account)
        self.btn_move_account.clicked.connect(self._move_account)
        return page

    def _build_devices_tab(self) -> QtWidgets.QWidget:
        page = QtWidgets.QWidget()
        layout = QtWidgets.QVBoxLayout(page)
        self.devices_table = QtWidgets.QTableWidget(0, 6)
        self.devices_table.setHorizontalHeaderLabels(
            ["Etiqueta", "Serial", "Fingerprint", "Tipo", "Paquetes", "Online"]
        )
        self.devices_table.horizontalHeader().setSectionResizeMode(QtWidgets.QHeaderView.ResizeMode.Stretch)
        self.devices_table.setSelectionBehavior(QtWidgets.QAbstractItemView.SelectionBehavior.SelectRows)
        self.devices_table.setEditTriggers(QtWidgets.QAbstractItemView.EditTrigger.NoEditTriggers)
        layout.addWidget(self.devices_table, 1)
        row = QtWidgets.QHBoxLayout()
        btn = QtWidgets.QPushButton("Escanear y anunciar")
        btn.clicked.connect(lambda: self._scan_async(announce=True))
        row.addWidget(btn)
        row.addStretch(1)
        self.device_note = QtWidgets.QLabel("El teléfono elegido acá es el que graba recon y recibe pagos sin fingerprint.")
        self.device_note.setWordWrap(True)
        row.addWidget(self.device_note, 2)
        layout.addLayout(row)
        return page

    def _build_credentials_tab(self) -> QtWidgets.QWidget:
        page = QtWidgets.QWidget()
        layout = QtWidgets.QVBoxLayout(page)
        row = QtWidgets.QHBoxLayout()
        row.addWidget(QtWidgets.QLabel("Guardar en:"))
        self.cred_device = QtWidgets.QComboBox()
        self.cred_device.currentIndexChanged.connect(lambda _=0: self._rebuild_credentials())
        row.addWidget(self.cred_device, 1)
        self.btn_adopt = QtWidgets.QPushButton("Adoptar credenciales de la máquina")
        self.btn_adopt.clicked.connect(self._adopt_credentials)
        row.addWidget(self.btn_adopt)
        self.btn_loaded = QtWidgets.QPushButton("Avisar credenciales cargadas")
        self.btn_loaded.clicked.connect(self._send_credentials_loaded)
        row.addWidget(self.btn_loaded)
        layout.addLayout(row)

        self.cred_scroll = QtWidgets.QScrollArea()
        self.cred_scroll.setWidgetResizable(True)
        self.cred_body = QtWidgets.QWidget()
        self.cred_layout = QtWidgets.QVBoxLayout(self.cred_body)
        self.cred_layout.setAlignment(QtCore.Qt.AlignmentFlag.AlignTop)
        self.cred_scroll.setWidget(self.cred_body)
        layout.addWidget(self.cred_scroll, 1)
        return page

    def _build_recon_tab(self) -> QtWidgets.QWidget:
        page = QtWidgets.QWidget()
        layout = QtWidgets.QVBoxLayout(page)

        form = QtWidgets.QFormLayout()
        self.recon_bank = QtWidgets.QLineEdit()
        self.recon_bank.setPlaceholderText("Banco Falabella")
        self.recon_pais = QtWidgets.QComboBox()
        for pais in recon_rieles.PAISES:
            self.recon_pais.addItem(f"{pais.nombre} ({pais.codigo})", pais.codigo)
        self.recon_pais.setCurrentIndex(max(0, self.recon_pais.findData(recon_rieles.PAIS_POR_DEFECTO)))
        self.recon_rail = QtWidgets.QComboBox()
        self.recon_modo = QtWidgets.QComboBox()
        self.recon_modo.addItem("Teléfono (uiautomator2)", "phone")
        self.recon_modo.addItem("Navegador (Chrome aparte)", "web")
        self.recon_url = QtWidgets.QLineEdit()
        self.recon_url.setPlaceholderText("https://homebanking.banco…")
        self.recon_device = QtWidgets.QComboBox()
        form.addRow("Banco", self.recon_bank)
        form.addRow("País", self.recon_pais)
        form.addRow("Riel", self.recon_rail)
        form.addRow("Modo", self.recon_modo)
        form.addRow("URL homebanking", self.recon_url)
        form.addRow("Teléfono", self.recon_device)
        layout.addLayout(form)

        row = QtWidgets.QHBoxLayout()
        self.recon_start = QtWidgets.QPushButton("› Empezar pago")
        self.recon_send = QtWidgets.QPushButton("✓ Enviar pago")
        self.recon_discard = QtWidgets.QPushButton("✗ Descartar pago")
        self.recon_finish = QtWidgets.QPushButton("■ Finalizar sesión")
        self.recon_send.setEnabled(False)
        self.recon_discard.setEnabled(False)
        self.recon_finish.setEnabled(False)
        for button in (self.recon_start, self.recon_send, self.recon_discard, self.recon_finish):
            row.addWidget(button)
        row.addStretch(1)
        layout.addLayout(row)

        self.recon_status = QtWidgets.QLabel("Sin sesión de recon.")
        self.recon_status.setWordWrap(True)
        self.recon_screens = QtWidgets.QLabel("pantallas capturadas: 0")
        self.recon_cupo = QtWidgets.QLabel("")
        self.recon_target = QtWidgets.QLabel("")
        layout.addWidget(self.recon_status)
        layout.addWidget(self.recon_screens)
        layout.addWidget(self.recon_cupo)
        layout.addWidget(self.recon_target)

        note = QtWidgets.QLabel(
            "El recon no intercepta taps: pagá a mano y esto guarda la pantalla. "
            "Cada riel admite hasta 5 pagos; «Enviar pago» sube el pago sin cerrar la sesión."
        )
        note.setWordWrap(True)
        layout.addWidget(note)
        layout.addStretch(1)

        self.recon_pais.currentIndexChanged.connect(lambda _=0: self._refresh_recon_rails())
        self.recon_modo.currentIndexChanged.connect(self._recon_mode_changed)
        self.recon_start.clicked.connect(self._recon_start)
        self.recon_send.clicked.connect(lambda: self._recon_stop(True))
        self.recon_discard.clicked.connect(lambda: self._recon_stop(False))
        self.recon_finish.clicked.connect(self._recon_finish)
        self._refresh_recon_rails()
        self._recon_mode_changed()
        return page

    def _build_profile_tab(self) -> QtWidgets.QWidget:
        page = QtWidgets.QWidget()
        layout = QtWidgets.QVBoxLayout(page)
        row = QtWidgets.QHBoxLayout()
        self.threshold_currency = QtWidgets.QComboBox()
        for code in CURRENCIES:
            self.threshold_currency.addItem(code, code)
        self.threshold_amount = QtWidgets.QDoubleSpinBox()
        self.threshold_amount.setMaximum(1e12)
        self.threshold_amount.setDecimals(2)
        self.threshold_amount.setGroupSeparatorShown(True)
        self.threshold_code = QtWidgets.QLineEdit()
        self.threshold_code.setPlaceholderText("2FA si sube el umbral")
        self.threshold_code.setMaxLength(6)
        self.btn_threshold = QtWidgets.QPushButton("Fijar umbral")
        row.addWidget(QtWidgets.QLabel("Umbral"))
        row.addWidget(self.threshold_currency)
        row.addWidget(self.threshold_amount, 1)
        row.addWidget(self.threshold_code)
        row.addWidget(self.btn_threshold)
        layout.addLayout(row)
        self.profile_view = QtWidgets.QPlainTextEdit()
        self.profile_view.setReadOnly(True)
        layout.addWidget(self.profile_view, 1)
        update_row = QtWidgets.QHBoxLayout()
        self.update_label = QtWidgets.QLabel("Updates: sin consultar")
        self.btn_update = QtWidgets.QPushButton("Buscar actualización")
        update_row.addWidget(self.update_label, 1)
        update_row.addWidget(self.btn_update)
        layout.addLayout(update_row)
        self.btn_threshold.clicked.connect(self._set_threshold)
        self.btn_update.clicked.connect(self._check_updates)
        return page

    def _build_log_tab(self) -> QtWidgets.QWidget:
        page = QtWidgets.QWidget()
        layout = QtWidgets.QVBoxLayout(page)
        self.log_view = QtWidgets.QPlainTextEdit()
        self.log_view.setReadOnly(True)
        self.log_view.setMaximumBlockCount(4000)
        layout.addWidget(self.log_view, 1)
        return page

    # -- logging / estado ------------------------------------------------

    def _append_log(self, line: str) -> None:
        self.log_view.appendPlainText(line)

    def _set_conn(self, text: str, ok: bool) -> None:
        self.conn_label.setText(("● " if ok else "○ ") + text)
        self.conn_label.setStyleSheet(
            f"color:{'#0a7a2f' if ok else '#b00020'};font-weight:bold;"
        )

    def _on_hidden_toggled(self, hidden: bool) -> None:
        self._web_runtime.set_hidden(bool(hidden))
        log.info("Chrome %s", "oculto" if hidden else "visible")

    # -- cliente WS ------------------------------------------------------

    def _start_client(self) -> None:
        self._stop_client()
        self.client = AgentClient(
            self.auth,
            self.bridge,
            install_id=self.install_id,
            agent_id=self.agent_id,
        )
        self._client_thread = threading.Thread(
            target=self.client.run_forever,
            name="agent-ws",
            daemon=True,
        )
        self._client_thread.start()
        if config.QUEUE_CONSUMER_ENABLED:
            self._queue_worker = AgentQueueWorker(self.auth)
            self._queue_worker.start()
        self._set_conn("conectando…", False)
        log.info("WS hacia %s", config.WS_URL)

    def _stop_client(self) -> None:
        if self._queue_worker is not None:
            self._queue_worker.stop()
        self._queue_worker = None
        if self.client is not None:
            self.client.stop()
        self.client = None
        self._client_thread = None

    def _send(self, event: str, data: dict[str, Any]) -> bool:
        if self.client is None or not self.client.connected:
            log.warning("sin conexión: no se envió %s", event)
            self.status.showMessage("sin conexión", 4000)
            return False
        return self.client.send(event, data)

    def _login(self) -> None:
        dialog = LoginDialog(self, self.auth)
        if dialog.exec() == QtWidgets.QDialog.DialogCode.Accepted and dialog.result_pair:
            log.info("sesión iniciada")
            self._start_client()
        else:
            log.info("login cancelado")

    def _logout(self) -> None:
        answer = QtWidgets.QMessageBox.question(
            self,
            "Salir",
            "¿Cerrar la sesión y borrar el refresh token de este equipo?",
        )
        if answer != QtWidgets.QMessageBox.StandardButton.Yes:
            return
        self._stop_client()
        self.auth.logout()
        self._set_conn("Sin sesión: entrá con el botón «Entrar».", False)
        log.info("sesión cerrada")

    def _on_connected(self) -> None:
        self._set_conn("conectado", True)
        self._confirm_prompted = False
        self._last_announce = ""
        self._caps_level = 2
        self._scan_async(announce=True)
        self._send(protocol.PROFILE_GET, {})

    def _on_disconnected(self) -> None:
        self._set_conn("desconectado: reintentando…", False)

    # -- eventos ---------------------------------------------------------

    def _on_event(self, event: str, data: dict[str, Any]) -> None:
        try:
            if event == protocol.STEP_EXECUTE:
                self._handle_step(data)
            elif event == protocol.ACCOUNTS_AVAILABLE:
                self._handle_accounts(data)
            elif event == protocol.QUEUE_STATUS:
                self._handle_queue(data)
            elif event == protocol.QUEUE_CONFIRM_REQUIRED:
                self._handle_queue_confirm(data)
            elif event == protocol.CREDENTIALS_NEEDED:
                self._handle_credentials_needed(data)
            elif event == protocol.EXECUTION_FINISHED:
                self._handle_finished(data)
            elif event == protocol.PROFILE:
                self.profile_view.setPlainText(json.dumps(data, indent=2, ensure_ascii=False))
                log.info("perfil actualizado")
            elif event == protocol.PAYMENT_2FA_CODE:
                status = str(data.get("status") or "")
                remaining = data.get("remainingSeconds")
                if status == "email_sent":
                    minutes = max(1, int(remaining or 0) // 60)
                    self.status.showMessage(f"código enviado por email · vence en {minutes} min", 8000)
                elif status == "totp_enabled":
                    self.status.showMessage("el negocio usa TOTP: escribí el código de tu app", 8000)
                else:
                    self.status.showMessage(f"2FA no disponible ({status})", 8000)
                log.info("2FA: %s", data)
            elif event == protocol.PAYMENT_2FA_THRESHOLDS:
                self._handle_thresholds(data)
            elif event == protocol.BANK_ACCOUNT_BANKS:
                self._bank_catalog = list(data.get("banks") or [])
                installed = self._installed_packages()
                count = sum(
                    1
                    for item in self._bank_catalog
                    if item.get("installedOn") or str(item.get("appPackage") or "") in installed
                )
                log.info("catálogo de bancos: %s (%s instalados)", len(self._bank_catalog), count)
                self.status.showMessage(
                    f"bancos: {len(self._bank_catalog)} · instalados en el teléfono: {count}", 8000
                )
                pending = self._pending_banks_action
                self._pending_banks_action = None
                if pending == "list":
                    self._show_banks_dialog()
                elif pending == "add":
                    self._add_account_dialog()
            elif event in (protocol.BANK_ACCOUNT_CREATED, protocol.BANK_ACCOUNT_MOVED):
                log.info("%s: %s", event, data)
                if event == protocol.BANK_ACCOUNT_CREATED:
                    label = str(data.get("bankLabel") or "")
                    self.status.showMessage(f"cuenta creada: {label}", 8000)
            elif event == protocol.MESSAGE_REJECTED:
                log.error(
                    "rechazado %s [%s]: %s",
                    data.get("event"),
                    data.get("code"),
                    data.get("errors"),
                )
                self.status.showMessage(f"rechazado: {data.get('code')}", 8000)
                if data.get("code") == "UPDATE_REQUIRED":
                    self.status.showMessage("actualizá el agente para seguir pagando", 12000)
                    self._check_updates()
                if data.get("event") == protocol.DEVICES_ANNOUNCE and self._caps_level > 0:
                    self._caps_level -= 1
                    self._last_announce = ""
                    log.warning(
                        "announce rechazado: bajo capacidades a nivel %s",
                        self._caps_level,
                    )
                    self._on_scan_done(self._devices, True)
            else:
                log.info("evento %s", event)
        except Exception:  # noqa: BLE001
            log.exception("fallo manejando %s", event)

    def _handle_accounts(self, data: dict[str, Any]) -> None:
        self._accounts = list(data.get("accounts") or [])
        self._rail_fields = dict(data.get("railFields") or {})
        self._rail_fields_by_provider = dict(data.get("railFieldsByProvider") or {})
        self._bank_packages = list(data.get("bankPackages") or [])
        self.scanner.set_packages(set(self._bank_packages))
        twofa = data.get("paymentTwoFactor") or {}
        thresholds = twofa.get("thresholds") or {}
        self._payment_method = str(twofa.get("method") or "")
        self._manual_payments_enabled = bool(twofa.get("manualPaymentsEnabled", True))
        self.btn_pay.setEnabled(self._manual_payments_enabled)
        self.btn_pay.setToolTip(
            "" if self._manual_payments_enabled else "El negocio tiene los pagos manuales apagados"
        )
        self.btn_pay_code.setEnabled(self._payment_method == "email")
        self.btn_pay_code.setToolTip(
            "Pedir código por email" if self._payment_method == "email" else "El negocio usa TOTP"
        )
        self.threshold_label.setText(
            "2FA pago: "
            + str(twofa.get("method") or "sin 2FA")
            + " · umbrales: "
            + json.dumps(thresholds, ensure_ascii=False)
        )
        self._refresh_accounts_table()
        self._refresh_account_combo()
        self._send_credentials_loaded()
        log.info("cuentas: %s", len(self._accounts))

    def _handle_queue(self, data: dict[str, Any]) -> None:
        waiting = list(data.get("waiting") or [])
        self._queue_items = waiting
        self.queue_label.setText(
            f"cola: {data.get('pending', 0)} pendientes · {data.get('active', 0)} activos · "
            f"{len(waiting)} esperando"
        )
        self.btn_queue.setEnabled(bool(waiting))
        if waiting:
            log.info("cola esperando: %s", len(waiting))

    def _handle_queue_confirm(self, data: dict[str, Any]) -> None:
        items = list(data.get("items") or [])
        self._queue_items = items
        self.btn_queue.setEnabled(bool(items))
        if self._confirm_prompted:
            log.info("cola retenida actualizada: %s pagos", len(items))
            return
        self._confirm_prompted = True
        self._open_queue_dialog()

    def _open_queue_dialog(self) -> None:
        dialog = QueueDialog(self, self._queue_items)
        if dialog.exec() == QtWidgets.QDialog.DialogCode.Accepted:
            execute, discard = dialog.selection()
        else:
            execute, discard = [], [str(item.get("executionId") or "") for item in self._queue_items]
        self._send(protocol.QUEUE_CONFIRM, protocol.queue_confirm(execute, discard))
        self._queue_items = []
        self.btn_queue.setEnabled(False)
        log.info("cola confirmada: %s ejecutar, %s descartar", len(execute), len(discard))

    def _handle_credentials_needed(self, data: dict[str, Any]) -> None:
        self._cred_specs = list(data.get("secrets") or [])
        self._rebuild_credentials()
        log.info("credenciales pedidas: %s", len(self._cred_specs))

    def _handle_finished(self, data: dict[str, Any]) -> None:
        status = str(data.get("status") or "")
        log.info("ejecución %s: %s", status, data)
        failure = support_link.payment_failure(data)
        if failure:
            order = failure.get("order") or ""
            url = support_link.report_url(
                config.PANEL_URL,
                config.APP_VERSION,
                str(data.get("deviceFingerprint") or ""),
                order,
            )
            self.failure_banner.setText(f"{failure['title']} · {failure['subtitle']}")
            self.failure_banner.setToolTip(url)
            self.failure_banner.show()
            self.status.showMessage(f"falló un pago: {data.get('failureCode')}", 15000)
        elif status in ("completed", "dry_run"):
            self.failure_banner.hide()
            self.status.showMessage(f"pago {status}: {data.get('reference')}", 8000)

    def _handle_thresholds(self, data: dict[str, Any]) -> None:
        self.profile_view.setPlainText(json.dumps(data, indent=2, ensure_ascii=False))
        log.info("umbrales: %s", data)

    # -- steps -----------------------------------------------------------

    def _handle_step(self, data: dict[str, Any]) -> None:
        log.info(
            "step %s · %s",
            data.get("executionId"),
            data.get("special") or "primitivas",
        )
        self._step_pool.submit(self._run_step, dict(data))

    def _run_step(self, data: dict[str, Any]) -> None:
        execution_id = str(data.get("executionId") or "")
        step_id = str(data.get("stepId") or "")
        is_web = False
        try:
            lane, lane_error = browser_runtime.web_lane(data)
            is_web = bool(lane) or bool(lane_error)
            if lane_error:
                result: dict[str, Any] = {
                    "ok": False,
                    "error": {"type": "ConfigError", "message": lane_error},
                }
            elif lane:
                account_ref = str(data.get("accountRef") or "")
                web = self._web_runner_for(account_ref)
                result = web.run_step(data)
            else:
                serial = self._serial_for(data)
                if not serial:
                    result = {
                        "ok": False,
                        "error": {
                            "type": "DeviceNotFound",
                            "message": "no hay teléfono anunciado para este step",
                        },
                    }
                else:
                    runner = self._runner_for(serial, str(data.get("deviceFingerprint") or ""))
                    result = runner.run_step(data)
        except Exception as error:  # noqa: BLE001
            log.exception("step %s reventó", execution_id)
            result = {"ok": False, "error": {"type": "AgentError", "message": str(error)[:300]}}
        if not is_web and not result.get("ok"):
            failure = result.get("error") or {}
            if not isinstance(failure, dict):
                failure = {}
            kind = str(failure.get("type") or "")
            message = str(failure.get("message") or "")
            if kind == "DeviceNotFound" or devices.is_phone_error(message):
                self.phone_trouble.emit()
        payload = self._step_payload(execution_id, step_id, result)
        sent = self.client.send_step_result(payload) if self.client else False
        log.info(
            "step %s → ok=%s%s",
            execution_id,
            payload.get("ok"),
            "" if sent else " (sin WS, quedó en outbox)",
        )

    def _step_payload(self, execution_id: str, step_id: str, result: dict[str, Any]) -> dict[str, Any]:
        return protocol.step_result(
            execution_id,
            step_id,
            ok=bool(result.get("ok")),
            reads=result.get("reads"),
            failed_index=result.get("failedIndex"),
            error=result.get("error"),
            xml=result.get("xml"),
            captures=result.get("captures"),
            timings=result.get("timings"),
            terminal_status=result.get("terminalStatus"),
            failure_reason=result.get("failureReason"),
            provider_payment_id=result.get("providerPaymentId"),
            screenshot_b64=result.get("screenshotB64"),
        )

    def _serial_for(self, data: dict[str, Any]) -> str | None:
        fingerprint = str(data.get("deviceFingerprint") or "")
        if fingerprint:
            for device in self._devices:
                if device.fingerprint == fingerprint:
                    return device.serial
            return None
        active = self._active_fingerprint()
        if active:
            for device in self._devices:
                if device.fingerprint == active:
                    return device.serial
        if len(self._devices) == 1:
            return self._devices[0].serial
        return None

    def _runner_for(self, serial: str, fingerprint: str) -> stepped.SteppedRunner:
        with self._runners_lock:
            runner = self._runners.get(serial)
            if runner is None:
                runner = stepped.SteppedRunner(serial, fingerprint or None)
                self._runners[serial] = runner
            elif fingerprint:
                runner.fingerprint = fingerprint
            return runner

    def _web_runner_for(self, account_ref: str) -> web_runner.WebSteppedRunner:
        """Un runner por cuenta: guarda los códigos de sesión entre el step de 2FA y el confirm."""
        with self._runners_lock:
            runner = self._web_runners.get(account_ref)
            if runner is None:
                thread = self._web_runtime.get_or_start(account_ref)
                runner = web_runner.WebSteppedRunner(
                    account_ref,
                    thread,
                    ask_operator=self._ask_operator_blocking,
                )
                self._web_runners[account_ref] = runner
            return runner

    def _ask_operator_blocking(self, account_ref: str, prompt: dict[str, Any], wait_s: float) -> str | None:
        event = threading.Event()
        box: dict[str, str | None] = {"code": None}
        self.ask_request.emit(account_ref, dict(prompt), float(wait_s), event, box)
        event.wait(max(1.0, float(wait_s)) + 5.0)
        return box.get("code")

    @QtCore.Slot(str, object, float, object, object)
    def _show_ask(self, account_ref: str, prompt: dict[str, Any], wait_s: float, event, box) -> None:
        title = str(prompt.get("title") or "Código del banco")
        message = str(prompt.get("message") or f"Código para {account_ref}:")
        code, ok = QtWidgets.QInputDialog.getText(self, title, message)
        box["code"] = code.strip() if ok and code.strip() else None
        event.set()

    # -- dispositivos ----------------------------------------------------

    def _on_phone_trouble(self) -> None:
        now = time.monotonic()
        if now - self._last_phone_rescan < 3.0:
            return
        self._last_phone_rescan = now
        self._scan_async(announce=True)

    def _scan_async(self, announce: bool = True) -> None:
        if self._scanning:
            self._announce_pending = self._announce_pending or announce
            return
        self._scanning = True
        self.status.showMessage("escaneando teléfonos…")

        def work() -> None:
            try:
                found = self.scanner.scan()
            except Exception:  # noqa: BLE001
                log.exception("scan de teléfonos falló")
                found = []
            self.scan_done.emit(found, announce)

        threading.Thread(target=work, name="device-scan", daemon=True).start()

    def _announce_capabilities(self) -> list[str]:
        if self._caps_level <= 0:
            return []
        caps = list(config.CAPABILITIES)
        if self._caps_level == 1:
            caps = [cap for cap in caps if cap != "payment_2fa"]
        return caps

    def _on_scan_done(self, found: list[devices.DeviceInfo], announce: bool) -> None:
        self._scanning = False
        announce = announce or self._announce_pending
        self._announce_pending = False
        self._devices = list(found or [])
        self._refresh_devices_table()
        self._refresh_device_combos()
        self.status.showMessage(f"teléfonos: {len(self._devices)}", 5000)
        if announce and self.client is not None and self.client.connected:
            payload = protocol.devices_announce(
                [device.to_announce() for device in self._devices],
                self._announce_capabilities(),
            )
            fingerprint = json.dumps(payload, sort_keys=True, ensure_ascii=False)
            if fingerprint != self._last_announce:
                self._last_announce = fingerprint
                self._send(protocol.DEVICES_ANNOUNCE, payload)
                log.info("anunciados %s teléfonos", len(self._devices))

    def _refresh_devices_table(self) -> None:
        self.devices_table.setRowCount(len(self._devices))
        for row, device in enumerate(self._devices):
            values = [
                device.label,
                device.serial,
                device.fingerprint,
                device.device_type,
                ", ".join(sorted(device.packages)),
                "sí" if device.online else "no",
            ]
            for column, value in enumerate(values):
                self.devices_table.setItem(row, column, QtWidgets.QTableWidgetItem(str(value)))

    def _refresh_device_combos(self) -> None:
        combos = [
            self.recon_device,
            self.cred_device,
            self.add_device if hasattr(self, "add_device") else None,
            self.move_device if hasattr(self, "move_device") else None,
        ]
        for combo in combos:
            if combo is None:
                continue
            current = combo.currentData()
            combo.blockSignals(True)
            combo.clear()
            if combo is self.cred_device:
                combo.addItem("máquina (todos los teléfonos)", MACHINE_USER)
            if combo is self.recon_device:
                combo.addItem("el que haya", None)
            for device in self._devices:
                combo.addItem(f"{device.label} · {device.serial}", device.serial)
                combo.setItemData(
                    combo.count() - 1,
                    device.fingerprint,
                    QtCore.Qt.ItemDataRole.UserRole + 1,
                )
            index = combo.findData(current)
            combo.setCurrentIndex(index if index >= 0 else 0)
            combo.blockSignals(False)
        if hasattr(self, "cred_device"):
            self._rebuild_credentials()
        self._refresh_recon_target()

    def _selected_serial(self) -> str | None:
        return self.recon_device.currentData() if hasattr(self, "recon_device") else None

    def _fingerprint_of_serial(self, serial: str | None) -> str | None:
        if not serial:
            return None
        for device in self._devices:
            if device.serial == serial:
                return device.fingerprint
        return None

    def _active_fingerprint(self) -> str | None:
        row = self.devices_table.currentRow() if hasattr(self, "devices_table") else -1
        if 0 <= row < len(self._devices):
            return self._devices[row].fingerprint
        return self._fingerprint_of_serial(self._selected_serial())

    def _refresh_recon_target(self) -> None:
        if not hasattr(self, "recon_target"):
            return
        if self.recon_modo.currentData() == "web":
            suffix = " (abierto para esta sesión)" if self._recon_web_runner else ""
            self.recon_target.setText(f"◎ va a grabar en: un chrome aparte{suffix}")
            return
        serial, motivo = devices.recon_target(
            self._active_fingerprint(),
            self._devices,
            self._selected_serial(),
        )
        if serial:
            fixed = " (fijo para esta sesión)" if self._recon_serial else ""
            self.recon_target.setText(f"▯ va a grabar en: {serial}{fixed}")
        else:
            self.recon_target.setText(f"! {motivo}")

    # -- cuentas ---------------------------------------------------------

    def _refresh_accounts_table(self) -> None:
        self.accounts_table.setRowCount(len(self._accounts))
        for row, account in enumerate(self._accounts):
            rails = account.get("rails") or []
            codes = [rail if isinstance(rail, str) else str(rail.get("code") or "") for rail in rails]
            values = [
                str(account.get("accountRef") or ""),
                str(account.get("bankLabel") or ""),
                str(account.get("channel") or ""),
                ", ".join(code for code in codes if code),
                str(account.get("deviceFingerprint") or ""),
            ]
            for column, value in enumerate(values):
                self.accounts_table.setItem(row, column, QtWidgets.QTableWidgetItem(value))

    def _refresh_account_combo(self) -> None:
        current = self._selected_account_ref()
        self.accounts_table.blockSignals(True)
        self.accounts_table.clearSelection()
        for row, account in enumerate(self._accounts):
            if str(account.get("accountRef") or "") == current:
                self.accounts_table.selectRow(row)
                break
        if current is None and self._accounts:
            self.accounts_table.selectRow(0)
        self.accounts_table.blockSignals(False)
        self._on_account_changed()

    def _selected_account_ref(self) -> str | None:
        row = self.accounts_table.currentRow() if hasattr(self, "accounts_table") else -1
        if 0 <= row < len(self._accounts):
            return str(self._accounts[row].get("accountRef") or "")
        return None

    def _selected_account(self) -> dict[str, Any] | None:
        ref = self._selected_account_ref()
        if not ref:
            return None
        return next((a for a in self._accounts if str(a.get("accountRef") or "") == ref), None)

    def _on_account_changed(self) -> None:
        account = self._selected_account()
        self.pay_rail.blockSignals(True)
        self.pay_rail.clear()
        if account:
            for rail in account.get("rails") or []:
                if isinstance(rail, str):
                    meta = self._rail_fields.get(rail) or {}
                    self.pay_rail.addItem(f"{rail} · {meta.get('currency') or ''}", rail)
                else:
                    self.pay_rail.addItem(
                        f"{rail.get('code')} · {rail.get('currency')}",
                        rail.get("code"),
                    )
        self.pay_rail.blockSignals(False)
        self._rebuild_destination()

    def _rebuild_destination(self) -> None:
        while self.dest_form.count():
            item = self.dest_form.takeAt(0)
            widget = item.widget()
            if widget is not None:
                widget.deleteLater()
        self._dest_fields: list[tuple[str, QtWidgets.QLineEdit]] = []
        fields = self._selected_rail_fields()
        if not fields:
            self.dest_form.addRow(QtWidgets.QLabel("elegí una cuenta y un riel"))
            return
        for field in fields:
            line = QtWidgets.QLineEdit()
            line.setPlaceholderText(str(field.get("label") or field.get("key") or ""))
            if field.get("maxLength"):
                line.setMaxLength(int(field["maxLength"]))
            required = " *" if field.get("required") else ""
            self.dest_form.addRow(f"{field.get('label') or field.get('key')}{required}", line)
            self._dest_fields.append((str(field.get("key") or ""), line))

    def _selected_rail_fields(self) -> list[dict[str, Any]]:
        account = self._selected_account()
        if not account:
            return []
        code = str(self.pay_rail.currentData() or "")
        for rail in account.get("rails") or []:
            if isinstance(rail, str):
                if rail == code:
                    return list((self._rail_fields.get(code) or {}).get("fields") or [])
                continue
            if str(rail.get("code") or "") == code:
                return list(rail.get("fields") or [])
        provider = str(account.get("providerCode") or "")
        by_provider = self._rail_fields_by_provider.get(provider) or {}
        return list((by_provider.get(code) or {}).get("fields") or [])

    def _send_payment(self) -> None:
        if not self._manual_payments_enabled:
            self.status.showMessage("el negocio tiene los pagos manuales apagados", 6000)
            return
        account = self._selected_account()
        if not account:
            self.status.showMessage("elegí una cuenta", 5000)
            return
        rail = str(self.pay_rail.currentData() or "")
        if not rail:
            self.status.showMessage("elegí un riel", 5000)
            return
        canonical, error = amount.normalize_amount(self.pay_amount.text())
        if not canonical:
            self.status.showMessage(f"monto: {error}", 6000)
            return
        destination = {
            key: line.text().strip()
            for key, line in getattr(self, "_dest_fields", [])
            if line.text().strip()
        }
        code = self.pay_code.text().strip()
        if code and not (len(code) == 6 and code.isdigit()):
            self.status.showMessage("el código 2FA son 6 dígitos", 6000)
            return
        payload = protocol.payment_initiate(
            str(account.get("accountRef") or ""),
            canonical,
            rail,
            self.pay_dry.isChecked(),
            code or None,
            destination,
        )
        if self._send(protocol.PAYMENT_INITIATE, payload):
            log.info("pago pedido: %s %s (%s)", canonical, rail, "dry" if self.pay_dry.isChecked() else "real")
            self.pay_code.clear()

    def _installed_packages(self) -> set[str]:
        packages: set[str] = set()
        for device in self._devices:
            packages.update(device.packages)
        return packages

    def _bank_is_installed(self, item: dict[str, Any], installed: set[str]) -> bool:
        if item.get("installedOn"):
            return True
        return bool(item.get("appPackage")) and str(item.get("appPackage")) in installed

    def _show_banks(self) -> None:
        if not self._bank_catalog:
            self._pending_banks_action = "list"
            self.status.showMessage("consultando bancos…")
            self._send(protocol.BANK_ACCOUNT_BANKS, {})
            return
        self._show_banks_dialog()

    def _show_banks_dialog(self) -> None:
        installed = self._installed_packages()
        dialog = QtWidgets.QDialog(self)
        dialog.setWindowTitle("Bancos")
        layout = QtWidgets.QVBoxLayout(dialog)
        intro = QtWidgets.QLabel(
            "Bancos del catálogo. Solo los que están instalados en un teléfono anunciado se pueden vincular."
        )
        intro.setWordWrap(True)
        layout.addWidget(intro)
        table = QtWidgets.QTableWidget(0, 4, dialog)
        table.setHorizontalHeaderLabels(["Banco", "Código", "App", "En el teléfono"])
        table.setEditTriggers(QtWidgets.QAbstractItemView.EditTrigger.NoEditTriggers)
        table.setSelectionBehavior(QtWidgets.QAbstractItemView.SelectionBehavior.SelectRows)
        table.horizontalHeader().setSectionResizeMode(QtWidgets.QHeaderView.ResizeMode.Stretch)
        table.setRowCount(len(self._bank_catalog))
        for row, item in enumerate(self._bank_catalog):
            values = [
                str(item.get("name") or ""),
                str(item.get("providerCode") or ""),
                str(item.get("appPackage") or ""),
                "sí" if self._bank_is_installed(item, installed) else "no",
            ]
            for column, value in enumerate(values):
                cell = QtWidgets.QTableWidgetItem(value)
                if column == 3:
                    cell.setForeground(QtGui.QColor("#0a7a2f" if value == "sí" else "#888"))
                table.setItem(row, column, cell)
        layout.addWidget(table, 1)
        buttons = QtWidgets.QDialogButtonBox(QtWidgets.QDialogButtonBox.StandardButton.Close)
        buttons.rejected.connect(dialog.reject)
        layout.addWidget(buttons)
        dialog.resize(720, 380)
        dialog.exec()

    def _add_account(self) -> None:
        if not self._bank_catalog:
            self._pending_banks_action = "add"
            self.status.showMessage("consultando bancos…")
            self._send(protocol.BANK_ACCOUNT_BANKS, {})
            return
        self._add_account_dialog()

    def _add_account_dialog(self) -> None:
        if not self._devices:
            self.status.showMessage("no hay teléfonos anunciados", 6000)
            return
        installed = self._installed_packages()
        available = [item for item in self._bank_catalog if self._bank_is_installed(item, installed)]
        if not available:
            QtWidgets.QMessageBox.information(
                self,
                "Agregar cuenta",
                "El teléfono no tiene instalada ninguna app del catálogo de bancos.\n"
                "Instalá la app del banco, pulsá «Bancos» y volvé a intentar.",
            )
            return
        dialog = QtWidgets.QDialog(self)
        dialog.setWindowTitle("Agregar cuenta")
        form = QtWidgets.QFormLayout(dialog)
        bank = QtWidgets.QComboBox()
        for item in available:
            bank.addItem(
                f"{item.get('name')} ({item.get('providerCode')})",
                str(item.get("providerCode") or ""),
            )
        device = QtWidgets.QComboBox()
        for item in self._devices:
            device.addItem(f"{item.label} · {item.serial}", item.fingerprint)
        label = QtWidgets.QLineEdit()
        label.setPlaceholderText("etiqueta (opcional)")
        form.addRow("Banco", bank)
        form.addRow("Teléfono", device)
        form.addRow("Etiqueta", label)
        buttons = QtWidgets.QDialogButtonBox(
            QtWidgets.QDialogButtonBox.StandardButton.Ok | QtWidgets.QDialogButtonBox.StandardButton.Cancel
        )
        buttons.accepted.connect(dialog.accept)
        buttons.rejected.connect(dialog.reject)
        form.addRow(buttons)
        if dialog.exec() != QtWidgets.QDialog.DialogCode.Accepted:
            return
        payload = {
            "providerCode": str(bank.currentData() or ""),
            "deviceFingerprint": str(device.currentData() or ""),
        }
        if label.text().strip():
            payload["label"] = label.text().strip()
        self._send(protocol.BANK_ACCOUNT_CREATE, payload)

    def _move_account(self) -> None:
        account = self._selected_account()
        if not account:
            self.status.showMessage("elegí una cuenta", 5000)
            return
        if not self._devices:
            self.status.showMessage("no hay teléfonos anunciados", 5000)
            return
        dialog = QtWidgets.QDialog(self)
        dialog.setWindowTitle("Mover cuenta")
        form = QtWidgets.QFormLayout(dialog)
        device = QtWidgets.QComboBox()
        for item in self._devices:
            device.addItem(f"{item.label} · {item.serial}", item.fingerprint)
        form.addRow(f"Cuenta {account.get('accountRef')}", QtWidgets.QLabel(str(account.get("bankLabel") or "")))
        form.addRow("Teléfono", device)
        buttons = QtWidgets.QDialogButtonBox(
            QtWidgets.QDialogButtonBox.StandardButton.Ok | QtWidgets.QDialogButtonBox.StandardButton.Cancel
        )
        buttons.accepted.connect(dialog.accept)
        buttons.rejected.connect(dialog.reject)
        form.addRow(buttons)
        if dialog.exec() != QtWidgets.QDialog.DialogCode.Accepted:
            return
        self._send(
            protocol.BANK_ACCOUNT_MOVE,
            {
                "accountRef": str(account.get("accountRef") or ""),
                "deviceFingerprint": str(device.currentData() or ""),
            },
        )

    def _set_threshold(self) -> None:
        currency = str(self.threshold_currency.currentData() or "")
        value = float(self.threshold_amount.value())
        if value <= 0:
            self.status.showMessage("el umbral tiene que ser mayor a cero", 5000)
            return
        code = self.threshold_code.text().strip()
        payload: dict[str, Any] = {"thresholds": {currency: value}}
        if code:
            if len(code) != 6 or not code.isdigit():
                self.status.showMessage("el código son 6 dígitos", 5000)
                return
            payload["twoFactorCode"] = code
        if self._send(protocol.PAYMENT_2FA_THRESHOLDS_SET, payload):
            log.info("umbral %s = %s", currency, value)

    def _check_updates(self, *_args: Any) -> None:
        if not config.UPDATE_PUBKEY:
            self.update_label.setText("Updates: deshabilitados (sin clave pública)")
            return
        self.btn_update.setEnabled(False)
        self.update_label.setText("Updates: consultando…")

        worker = FnWorker(lambda: updater.check_and_install(install_it=True))

        def done(result: Any) -> None:
            data = result if isinstance(result, dict) else {}
            status = str(data.get("status") or "error")
            version = str(data.get("version") or "")
            if status == "up_to_date":
                self.update_label.setText("Updates: al día")
            elif status == "disabled":
                self.update_label.setText("Updates: deshabilitados")
            elif status == "downloaded":
                self.update_label.setText(f"Updates: {version} descargada (build dev)")
            elif status == "scheduled":
                self.update_label.setText(f"Updates: {version} programada, cerrando…")
                QtCore.QTimer.singleShot(600, self.close)
            else:
                reason = str(data.get("reason") or "error")
                self.update_label.setText(f"Updates: error — {reason[:120]}")
            log.info("updates: %s", data)

        def failed(message: str) -> None:
            self.update_label.setText(f"Updates: error — {message[:120]}")
            log.warning("updates: %s", message)

        worker.done.connect(done)
        worker.fail.connect(failed)
        worker.finished.connect(lambda: self.btn_update.setEnabled(True))
        self._workers.append(worker)
        worker.start()

    # -- credenciales ----------------------------------------------------

    def _cred_fingerprint(self) -> str:
        data = self.cred_device.currentData() if hasattr(self, "cred_device") else MACHINE_USER
        return str(data or MACHINE_USER)

    def _cred_fingerprint_for(self, spec: dict[str, Any]) -> str:
        account_ref = str(spec.get("accountRef") or "")
        if account_ref:
            return secrets_schema.web_key(account_ref)
        device = str(spec.get("deviceFingerprint") or "")
        if device:
            return device
        return self._cred_fingerprint()

    def _rebuild_credentials(self) -> None:
        if not hasattr(self, "cred_layout"):
            return
        while self.cred_layout.count():
            item = self.cred_layout.takeAt(0)
            widget = item.widget()
            if widget is not None:
                widget.deleteLater()
            child = item.layout()
            if child is not None:
                self._clear_layout(child)
        if self._cred_specs:
            group = QtWidgets.QGroupBox("Pedidas por el micro")
            form = QtWidgets.QFormLayout(group)
            for spec in self._cred_specs:
                self._add_cred_row(form, spec)
            self.cred_layout.addWidget(group)
        installed = self._installed_packages()
        for package in secrets_schema.specs_de_dispositivos():
            if installed and str(package.get("package") or "") not in installed:
                continue
            group = QtWidgets.QGroupBox(str(package.get("package") or ""))
            form = QtWidgets.QFormLayout(group)
            for spec in package.get("refs") or []:
                self._add_cred_row(form, spec)
            self.cred_layout.addWidget(group)
        self.cred_layout.addStretch(1)

    def _clear_layout(self, layout: QtWidgets.QLayout) -> None:
        while layout.count():
            item = layout.takeAt(0)
            widget = item.widget()
            if widget is not None:
                widget.deleteLater()
            child = item.layout()
            if child is not None:
                self._clear_layout(child)

    def _add_cred_row(self, form: QtWidgets.QFormLayout, spec: dict[str, Any]) -> None:
        ref = str(spec.get("ref") or "")
        if not ref:
            return
        kind = str(spec.get("kind") or "text")
        fingerprint = self._cred_fingerprint_for(spec)
        loaded = bool(secrets_schema.load(ref, fingerprint))
        row = QtWidgets.QHBoxLayout()
        line = QtWidgets.QLineEdit()
        line.setEchoMode(
            QtWidgets.QLineEdit.EchoMode.Password
            if kind in ("password", "totp_seed", "pin")
            else QtWidgets.QLineEdit.EchoMode.Normal
        )
        if spec.get("maxLength"):
            line.setMaxLength(int(spec["maxLength"]))
        state = QtWidgets.QLabel("cargado" if loaded else "vacío")
        state.setStyleSheet(f"color:{'#0a7a2f' if loaded else '#888'};")
        btn_save = QtWidgets.QPushButton("Guardar")
        btn_clear = QtWidgets.QPushButton("Limpiar")
        row.addWidget(line, 1)
        row.addWidget(state)
        row.addWidget(btn_save)
        row.addWidget(btn_clear)
        form.addRow(str(spec.get("label") or ref), row)

        def save() -> None:
            value = line.text()
            if not value:
                return
            try:
                secrets_schema.save(ref, value, fingerprint)
            except Exception as error:  # noqa: BLE001
                log.error("no pude guardar %s: %s", ref, error)
                return
            line.clear()
            state.setText("cargado")
            state.setStyleSheet("color:#0a7a2f;")
            log.info("credencial %s guardada", ref)
            self._send_credentials_loaded()

        def clear() -> None:
            try:
                secrets_schema.clear(ref, fingerprint)
            except Exception as error:  # noqa: BLE001
                log.error("no pude limpiar %s: %s", ref, error)
                return
            state.setText("vacío")
            state.setStyleSheet("color:#888;")
            log.info("credencial %s borrada", ref)
            self._send_credentials_loaded()

        btn_save.clicked.connect(save)
        btn_clear.clicked.connect(clear)

    def _adopt_credentials(self) -> None:
        fingerprint = self._cred_fingerprint()
        if fingerprint == MACHINE_USER:
            self.status.showMessage("elegí un teléfono para adoptar", 5000)
            return
        adopted = secrets_schema.adoptar_credenciales_de_la_maquina(fingerprint)
        self._rebuild_credentials()
        log.info("adoptadas %s credenciales en %s", len(adopted), fingerprint)

    def _send_credentials_loaded(self) -> None:
        refs: list[str] = []
        for account in self._accounts:
            account_ref = str(account.get("accountRef") or "")
            if str(account.get("channel") or "") == browser_runtime.WEB_CHANNEL:
                store = SecretStore(account_ref=account_ref)
                if store.load():
                    refs.append(account_ref)
                continue
            candidates = [str(account.get("deviceFingerprint") or ""), MACHINE_USER, self._cred_fingerprint()]
            for fingerprint in dict.fromkeys(fp for fp in candidates if fp):
                if SecretStore(fingerprint=fingerprint).load():
                    refs.append(account_ref)
                    break
        self._send(protocol.CREDENTIALS_LOADED, protocol.credentials_loaded(refs))
        log.info("credenciales cargadas avisadas: %s cuentas", len(refs))

    # -- recon -----------------------------------------------------------

    def _refresh_recon_rails(self) -> None:
        code = str(self.recon_pais.currentData() or recon_rieles.PAIS_POR_DEFECTO)
        pais = recon_rieles.pais(code)
        self.recon_rail.clear()
        if pais:
            for rail in pais.rieles:
                self.recon_rail.addItem(rail.nombre, rail.codigo)
                self.recon_rail.setItemData(
                    self.recon_rail.count() - 1,
                    rail.codigo,
                    QtCore.Qt.ItemDataRole.ToolTipRole,
                )
        self._refresh_recon_cupo()

    def _recon_mode_changed(self) -> None:
        web = self.recon_modo.currentData() == "web"
        self.recon_url.setEnabled(web)
        self.recon_device.setEnabled(not web)
        self._refresh_recon_target()

    def _refresh_recon_cupo(self) -> None:
        if not hasattr(self, "recon_cupo"):
            return
        rail = str(self.recon_rail.currentData() or "")
        hechos = self._recon_pagos_por_riel.get(rail, 0)
        self.recon_cupo.setText(f"pagos de este riel: {hechos}/{recon.RECON_MAX_PAYMENTS}")
        self.recon_start.setEnabled(not self._recon_busy and hechos < recon.RECON_MAX_PAYMENTS)

    def _recon_status_text(self, text: str, kind: str = "info") -> None:
        colors = {"ok": "#0a7a2f", "warn": "#8a5a00", "err": "#b00020", "info": "#333"}
        self.recon_status.setText(text)
        self.recon_status.setStyleSheet(f"color:{colors.get(kind, '#333')};")

    def _recon_start(self) -> None:
        if self._recon_busy or self._recon_worker is not None:
            return
        bank = self.recon_bank.text().strip()
        if not bank:
            self._recon_status_text("✗ No se empezó nada: falta el banco.", "err")
            return
        pais = str(self.recon_pais.currentData() or recon_rieles.PAIS_POR_DEFECTO)
        slug = recon_rieles.slug_banco(bank, pais)
        if not slug:
            self._recon_status_text("✗ No pude armar el slug del banco.", "err")
            return
        rail = str(self.recon_rail.currentData() or "")
        hechos = self._recon_pagos_por_riel.get(rail, 0)
        if hechos >= recon.RECON_MAX_PAYMENTS:
            self._recon_status_text(
                f"✗ Ya hiciste los {recon.RECON_MAX_PAYMENTS} pagos de «{bank}». "
                "Elegí otro riel o tocá «Finalizar».",
                "err",
            )
            return
        web = self.recon_modo.currentData() == "web"
        url = ""
        if web:
            url, motivo = recon_web_url(self.recon_url.text())
            if not url:
                self._recon_status_text(f"✗ {motivo}", "err")
                return
        serial = None
        if not web:
            serial, motivo = devices.recon_target(
                self._active_fingerprint(),
                self._devices,
                self._selected_serial(),
            )
            if not serial:
                self._recon_status_text(f"✗ {motivo}", "err")
                return
        if self._recon_session_id is None:
            self._recon_session_id = recon.new_session_id()
            self._recon_payment_index = 0
            self._recon_pagos_por_riel = {}
            self._recon_bank_slug = slug
            self._recon_dir = recon.session_dir(slug, self._recon_session_id)
            self._set_recon_locked(True)
        index = self._recon_payment_index + 1
        pdir = self._recon_dir / f"p{index}"
        try:
            pdir.mkdir(parents=True, exist_ok=True)
        except OSError as error:
            self._recon_status_text(f"✗ No pude crear la carpeta del recon: {error}", "err")
            return
        self._recon_payment_index = index
        self._recon_rail_actual = rail
        self._recon_pagos_por_riel[rail] = hechos + 1
        self._refresh_recon_cupo()
        try:
            if web:
                self._recon_web_abrir(url)
                worker = recon.ReconWebWorker(
                    self._recon_web_runner,
                    self._recon_web_session,
                    pdir,
                    recon.RECON_WEB_MAX_PAYMENT_SECONDS,
                    recon.RECON_WEB_MAX_SCREENS_PER_PAYMENT,
                    recon.RECON_MAX_XMLGZ_B64,
                    on_screen=lambda n, a: self.recon_screen.emit(n, a),
                    on_capped=lambda m: self.recon_capped.emit(m),
                    on_error=lambda m: self.recon_error.emit(m),
                )
            else:
                self._recon_serial = serial
                worker = recon.ReconCaptureWorker(
                    serial,
                    pdir,
                    recon.RECON_MAX_SCREENS_PER_PAYMENT,
                    recon.RECON_MAX_PAYMENT_SECONDS,
                    recon.RECON_MAX_XMLGZ_B64,
                    on_screen=lambda n, a: self.recon_screen.emit(n, a),
                    on_capped=lambda m: self.recon_capped.emit(m),
                    on_error=lambda m: self.recon_error.emit(m),
                )
            self._recon_worker = worker
            worker.start()
        except Exception as error:  # noqa: BLE001
            self._recon_worker = None
            self._recon_status_text(f"✗ Recon no arrancó: {error}", "err")
            return
        self._recon_busy = False
        self._recon_refresh_buttons()
        self._refresh_recon_target()
        if web:
            self._recon_status_text("◌ Abriendo el navegador… cuando cargue el banco, pagá ahí.", "warn")
        else:
            self._recon_status_text("● Capturando… pagá normalmente en el teléfono.", "ok")
        log.info(
            "recon: empezó el pago %s (banco %s, riel %s, %s)",
            self._recon_payment_index,
            slug,
            rail or "-",
            "navegador" if web else serial,
        )

    def _recon_stop(self, send: bool) -> None:
        worker = self._recon_worker
        if worker is None:
            return
        web = self.recon_modo.currentData() == "web"
        self._recon_busy = True
        self._recon_refresh_buttons()
        self._recon_status_text(
            "■ Cerrando el pago… guardando las últimas pantallas." if send else "Descartando el pago…",
            "warn",
        )
        worker.stop()
        worker.wait(8000 if web else 3000)
        captures = list(worker.captures)
        shots = list(worker.shots)
        if worker.app_version and not self._recon_app_version:
            self._recon_app_version = worker.app_version
        self._recon_worker = None
        rail = self._recon_rail_actual
        self._recon_rail_actual = None
        self._recon_busy = False
        self._recon_refresh_buttons()
        n = len(captures)
        pantallas = f"{n} pantalla" + ("" if n == 1 else "s")
        if not send:
            if rail:
                self._recon_pagos_por_riel[rail] = max(0, self._recon_pagos_por_riel.get(rail, 1) - 1)
            self._refresh_recon_cupo()
            self._recon_status_text(f"Pago {self._recon_payment_index} descartado ({pantallas}).")
            log.info("recon: pago %s descartado", self._recon_payment_index)
            return
        if not captures:
            self._recon_status_text("! No se capturó ninguna pantalla; no hay nada para enviar.", "warn")
            log.info("recon: pago sin pantallas; no se envía")
            return
        ok = self._recon_send(captures, shots, done=False, rail=rail)
        if not ok:
            return
        self._recon_status_text(
            f"✓ Pago {self._recon_payment_index} enviado ({pantallas}). Podés empezar el siguiente.",
            "ok",
        )

    def _recon_finish(self) -> None:
        if self._recon_session_id is None:
            self._recon_status_text("✗ No hay una sesión de recon abierta: empezá un pago primero.", "err")
            return
        web = self.recon_modo.currentData() == "web"
        worker = self._recon_worker
        captures: list[dict] = []
        shots: list[dict] = []
        rail = self._recon_rail_actual
        if worker is not None:
            self._recon_busy = True
            self._recon_refresh_buttons()
            self._recon_status_text("■ Cerrando la sesión… guardando las últimas pantallas.", "warn")
            worker.stop()
            worker.wait(8000 if web else 3000)
            captures = list(worker.captures)
            shots = list(worker.shots)
            if worker.app_version and not self._recon_app_version:
                self._recon_app_version = worker.app_version
            self._recon_worker = None
            self._recon_rail_actual = None
            self._recon_busy = False
            self._recon_refresh_buttons()
        if web and not captures:
            log.info("recon: «Terminar» sin pantallas; no se envía nada")
            self._recon_reset()
            self._recon_status_text(
                "! No se capturó ninguna pantalla (el navegador todavía estaba cargando). "
                "No se envió nada: empezá de nuevo.",
                "warn",
            )
            return
        if not self._recon_send(captures, shots, done=True, rail=rail):
            return
        slug = self._recon_bank_slug or ""
        log.info("recon: sesión finalizada")
        self._recon_reset()
        self._recon_status_text(f"✓ ¡Listo! Recon de «{slug}» enviado. Gracias.", "ok")

    def _recon_send(self, captures: list[dict], shots: list[dict], done: bool, rail: str | None) -> bool:
        if self.client is None or not self.client.connected:
            self._recon_status_text(
                "✗ No se subió nada: no hay conexión con GOAT7. "
                "Las pantallas quedaron guardadas; reconectá y reintentá.",
                "err",
            )
            log.warning("recon: sin conexión para subir el pago")
            return False
        web = self.recon_modo.currentData() == "web"
        ok = recon.send_payment_worker(
            self.client,
            bank_slug=self._recon_bank_slug or "",
            session_id=self._recon_session_id or "",
            payment_index=self._recon_payment_index,
            app_version=self._recon_app_version,
            captures=captures,
            done=done,
            shots=shots,
            rail=rail,
            web=web,
            start_url=self.recon_url.text(),
        )
        if not ok:
            self._recon_status_text(
                "✗ No se subió nada: no hay conexión con GOAT7. "
                "Las pantallas quedaron guardadas; reconectá y reintentá.",
                "err",
            )
            return False
        log.info(
            "recon: subido pago %s (%s pantallas, %s fotos, done=%s)",
            self._recon_payment_index,
            len(captures),
            len(shots),
            done,
        )
        return True

    def _recon_web_abrir(self, url: str) -> None:
        if self._recon_web_runner is not None:
            return
        profile = recon.recon_web.recon_profile_dir(self._recon_session_id or "")
        session = recon.recon_web.ReconWebSession(url)
        self._recon_web_profile = profile
        self._recon_web_session = session
        self._recon_web_runner = browser_runtime.WebRunnerThread(
            profile.name,
            launcher=lambda *_args: recon.recon_web.launch_recon(profile, session),
        )

    def _recon_web_cerrar(self, esperar: bool = False) -> None:
        runner = self._recon_web_runner
        self._recon_web_runner = None
        self._recon_web_session = None
        self._recon_web_profile = None
        if runner is None:
            return

        def close() -> None:
            try:
                runner.stop(10)
            finally:
                recon.recon_web.borrar_perfiles_recon()

        if esperar:
            close()
        else:
            threading.Thread(target=close, name="recon-web-cierre", daemon=True).start()

    def _recon_reset(self) -> None:
        if self._recon_worker is not None:
            self._recon_worker.stop()
            self._recon_worker = None
        self._recon_session_id = None
        self._recon_payment_index = 0
        self._recon_dir = None
        self._recon_app_version = None
        self._recon_pagos_por_riel = {}
        self._recon_rail_actual = None
        self._recon_bank_slug = None
        self._recon_serial = None
        self._recon_web_cerrar(esperar=False)
        self._set_recon_locked(False)
        self.recon_screens.setText("pantallas capturadas: 0")
        self._refresh_recon_cupo()
        self._refresh_recon_target()

    def _set_recon_locked(self, locked: bool) -> None:
        for widget in (self.recon_bank, self.recon_pais, self.recon_modo, self.recon_rail):
            widget.setEnabled(not locked)
        if not locked:
            self._recon_mode_changed()
        else:
            self.recon_url.setEnabled(False)
            self.recon_device.setEnabled(False)
        self.recon_finish.setEnabled(locked)

    def _recon_refresh_buttons(self) -> None:
        worker = self._recon_worker is not None
        self.recon_send.setEnabled(worker and not self._recon_busy)
        self.recon_discard.setEnabled(worker and not self._recon_busy)
        self.recon_start.setEnabled(not self._recon_busy and not worker)
        self.recon_finish.setEnabled(self._recon_session_id is not None and not self._recon_busy)
        self._refresh_recon_cupo()

    def _on_recon_screen(self, count: int, activity: str) -> None:
        self.recon_screens.setText(f"pantallas capturadas: {count} · {activity}")

    def _on_recon_capped(self, motivo: str) -> None:
        text = "tope de pantallas" if motivo == "cap" else "timeout del pago"
        log.info("recon: corte por %s", text)
        self._recon_status_text(f"■ Corte por {text}. Enviá o descartá el pago.", "warn")
        self._recon_refresh_buttons()

    def _on_recon_error(self, message: str) -> None:
        log.error("recon: %s", message)
        self._recon_status_text(f"✗ Recon: {message}", "err")
        self._recon_worker = None
        self._recon_busy = False
        self._recon_refresh_buttons()

    # -- cierre ----------------------------------------------------------

    def shutdown(self) -> None:
        try:
            self._scan_timer.stop()
        except Exception:  # noqa: BLE001
            pass
        if self._recon_worker is not None:
            self._recon_worker.stop()
        self._recon_web_cerrar(esperar=False)
        self._stop_client()
        self._web_runtime.stop_all(2)
        self._step_pool.shutdown(wait=False, cancel_futures=True)
        logging.getLogger().removeHandler(self._log_handler)

    def closeEvent(self, event: QtGui.QCloseEvent) -> None:  # noqa: N802
        self.shutdown()
        event.accept()


def recon_web_url(text: str) -> tuple[str | None, str | None]:
    """Valida la URL del homebanking con la misma regla que el recon web."""
    from . import recon_web

    return recon_web.validar_url(text)
