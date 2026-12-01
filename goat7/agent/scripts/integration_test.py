"""Integración real agente <-> micro clon, sin Qt y con teléfono falso.

Corre contra un micro levantado con SEED_DEMO=1:
  login -> tokens -> WS -> announce -> alta de cuenta -> pago dry-run -> pago real
  -> recon.capture/recon.screenshot.

El `DeviceDriver` se reemplaza por `FakeDriver`: la pantalla del banco es un botón «Enviar» que,
al tocarlo, muestra «Operación exitosa». Así se ejercitan `SteppedRunner`, la guarda de no-reenvío,
los payloads y el contrato WS, sin teléfono ni uiautomator2.

Uso:
  python goat7/agent/scripts/integration_test.py
Variables:
  SILVER_WS_URL (default ws://127.0.0.1:8799/device-agent)
  SILVER_PANEL_URL (default http://127.0.0.1:8799)
  SILVER_HOME (default: temp)
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import time
import traceback
from pathlib import Path

if not os.environ.get("SILVER_HOME"):
    os.environ["SILVER_HOME"] = tempfile.mkdtemp(prefix="goat7-it-home-")
os.environ.setdefault("SILVER_WS_URL", "ws://127.0.0.1:8799/device-agent")
os.environ.setdefault("SILVER_PANEL_URL", "http://127.0.0.1:8799")

HERE = Path(__file__).resolve()
sys.path.insert(0, str(HERE.parents[1]))

from goat7_agent import config, keyring_store, protocol, stepped  # noqa: E402
from goat7_agent.auth import DeviceAuth, TokenPair, issue_agent_tokens, login_password  # noqa: E402
from goat7_agent.ws_client import AgentClient  # noqa: E402

FP = "IT-FP-1"
SERIAL = "fake-phone-1"
SESSION = "itsession1"
RAIL = "PAGO_MOVIL_VE"
DEST = {
    "destinationAccount": "04141234567",
    "destinationDocument": "V-12345678",
    "destinationHolder": "Integration Test",
    "destinationBankCode": "0102",
}


class FakeDriver:
    """Pantalla mínima: «Enviar» -> «Operación exitosa». Nada de banco real."""

    def __init__(self, serial: str) -> None:
        self.serial = serial
        self.sent = False
        self.taps: list[str] = []

    def exists(self, selector, timeout: float = 0, **_kw) -> bool:
        return str(selector) == "Enviar"

    def exists_desc(self, _value, timeout: float = 0, **_kw) -> bool:
        return False

    def exists_desc_prefix(self, _value, timeout: float = 0, **_kw) -> bool:
        return False

    def exists_edittext_hint(self, _value, timeout: float = 0, **_kw) -> bool:
        return False

    def wait_text(self, text, timeout: float = 0, **_kw) -> bool:
        time.sleep(min(0.05, float(timeout)))
        return self.sent and "operación exitosa" in str(text).lower()

    def tap(self, selector, timeout: float = 0, **_kw) -> bool:
        self.taps.append(str(selector))
        if str(selector) == "Enviar":
            self.sent = True
        return True

    def tap_text(self, value) -> bool:
        return self.tap(value)

    def tap_desc(self, value) -> bool:
        return self.tap(value)

    def tap_xpath(self, value) -> bool:
        return self.tap(value)

    def screen_texts(self) -> list[str]:
        if self.sent:
            return ["Operación exitosa", "Comprobante", "Pago enviado"]
        return ["Pagar", "Enviar"]

    def screen_descs(self) -> list[str]:
        return []

    def dump_xml(self) -> str:
        return "<hierarchy><node text='Enviar'/></hierarchy>"

    def screenshot(self) -> bytes:
        return b""

    def hide_keyboard_if_shown(self) -> None:
        return


stepped.DeviceDriver = FakeDriver  # type: ignore[misc]


def step_payload(data: dict, result: dict) -> dict:
    return protocol.step_result(
        str(data.get("executionId") or ""),
        str(data.get("stepId") or ""),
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


class Handler:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.events: list[tuple[str, dict]] = []
        self.connected = threading.Event()
        self.client: AgentClient | None = None
        self.runner = stepped.SteppedRunner(SERIAL, FP)
        self.step_results: list[dict] = []
        self.executions: list[dict] = []

    def on_connected(self) -> None:
        self.connected.set()

    def on_disconnected(self) -> None:
        self.connected.clear()

    def on_event(self, event: str, data: dict) -> None:
        with self.lock:
            self.events.append((event, dict(data)))
        if event == protocol.STEP_EXECUTE:
            threading.Thread(target=self._run_step, args=(dict(data),), daemon=True).start()
        elif event == protocol.EXECUTION_FINISHED:
            self.executions.append(dict(data))

    def _run_step(self, data: dict) -> None:
        step_id = str(data.get("stepId") or "")
        try:
            result = self.runner.run_step(data)
        except Exception as error:  # noqa: BLE001
            result = {"ok": False, "error": {"type": type(error).__name__, "message": str(error)}}
            print(f"[it] step {step_id} reviento: {error}")
            traceback.print_exc()
        payload = step_payload(data, result)
        with self.lock:
            self.step_results.append(payload)
        if self.client is not None:
            self.client.send_step_result(payload)


def wait_for(handler: Handler, predicate, timeout: float = 15.0) -> tuple[str, dict]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with handler.lock:
            snapshot = list(handler.events)
        for event, data in snapshot:
            if predicate(event, data):
                return event, data
        time.sleep(0.05)
    with handler.lock:
        seen = [event for event, _ in handler.events]
    raise TimeoutError(f"timeout esperando evento; vistos={seen}")


def main() -> int:
    memory: dict[tuple[str, str], str] = {}
    keyring_store.get = lambda service, username="default": memory.get((service, username))
    keyring_store.set_secret = lambda service, value, username="default": memory.__setitem__(
        (service, username), value
    )
    keyring_store.delete = lambda service, username="default": memory.pop((service, username), None)

    panel = config.PANEL_URL
    print(f"[it] panel={panel} ws={config.WS_URL} home={config.HOME}")

    login = login_password(panel, "demo@goat7.local", "demo1234")
    session_token = str(login.get("token") or "")
    if not session_token:
        raise RuntimeError(f"login sin token: {login}")
    business_id = str((login.get("user") or {}).get("businessId") or "")
    tokens = issue_agent_tokens(panel, session_token)
    pair = TokenPair.from_response(tokens)
    if not pair.access or not pair.refresh:
        raise RuntimeError("tokens de agente vacíos")
    auth = DeviceAuth(panel)
    auth.accept(pair)
    print(f"[it] login ok business={business_id}")

    handler = Handler()
    client = AgentClient(auth, handler, install_id="it-install", agent_id="it-agent")
    handler.client = client
    thread = threading.Thread(target=client.run_forever, name="it-ws", daemon=True)
    thread.start()
    if not handler.connected.wait(15):
        raise RuntimeError("no conectó el WS")
    print("[it] ws conectado")

    client.send(protocol.DEVICES_ANNOUNCE, {"devices": [], "extra": True})
    wait_for(handler, lambda e, d: e == protocol.MESSAGE_REJECTED, 10)
    print("[it] whitelist estricta ok")

    client.send(
        protocol.DEVICES_ANNOUNCE,
        protocol.devices_announce(
            [
                {
                    "fingerprint": FP,
                    "online": True,
                    "packages": ["com.bancamiga"],
                    "serial": SERIAL,
                    "label": "Integration Phone",
                    "deviceType": "EMULATOR",
                }
            ],
            config.CAPABILITIES,
        ),
    )
    wait_for(handler, lambda e, d: e == protocol.ACCOUNTS_AVAILABLE, 10)
    print("[it] announce ok")

    client.send(protocol.BANK_ACCOUNT_BANKS, {})
    _, banks = wait_for(handler, lambda e, d: e == protocol.BANK_ACCOUNT_BANKS, 10)
    if len(banks.get("banks") or []) < 7:
        raise RuntimeError(f"catálogo de bancos raro: {len(banks.get('banks') or [])}")
    print("[it] catálogo de bancos ok")

    client.send(
        protocol.BANK_ACCOUNT_CREATE,
        {"providerCode": "BANCAMIGA", "deviceFingerprint": FP, "label": "Integration Phone"},
    )
    _, outcome = wait_for(
        handler,
        lambda e, d: e == protocol.BANK_ACCOUNT_CREATED
        or (e == protocol.MESSAGE_REJECTED and d.get("event") == protocol.BANK_ACCOUNT_CREATE),
        10,
    )
    if outcome.get("accountRef"):
        account_ref = str(outcome["accountRef"])
    elif outcome.get("code") == "DEVICE_CONFLICT":
        _, accounts = wait_for(
            handler,
            lambda e, d: e == protocol.ACCOUNTS_AVAILABLE
            and any(a.get("providerCode") == "BANCAMIGA" for a in d.get("accounts") or []),
            10,
        )
        account_ref = next(
            str(a["accountRef"])
            for a in accounts.get("accounts") or []
            if a.get("providerCode") == "BANCAMIGA"
        )
        print(f"[it] cuenta existente reutilizada {account_ref}")
    else:
        raise RuntimeError(f"alta de cuenta rechazada: {outcome}")
    if not account_ref:
        raise RuntimeError(f"alta de cuenta sin accountRef: {outcome}")
    wait_for(
        handler,
        lambda e, d: e == protocol.ACCOUNTS_AVAILABLE
        and any(a.get("accountRef") == account_ref for a in d.get("accounts") or []),
        10,
    )
    print(f"[it] cuenta creada {account_ref}")

    client.send(
        protocol.PAYMENT_INITIATE,
        protocol.payment_initiate(account_ref, "10.00", RAIL, True, None, DEST),
    )
    _, dry = wait_for(
        handler,
        lambda e, d: e == protocol.EXECUTION_FINISHED and d.get("status") == "dry_run",
        25,
    )
    print(f"[it] pago dry-run ok ref={dry.get('reference')}")

    client.send(
        protocol.PAYMENT_INITIATE,
        protocol.payment_initiate(account_ref, "10.00", RAIL, False, None, DEST),
    )
    _, paid = wait_for(
        handler,
        lambda e, d: e == protocol.EXECUTION_FINISHED and d.get("status") == "completed",
        25,
    )
    print(f"[it] pago real ok ref={paid.get('reference')}")

    specials = [str(result.get("stepId") or "") for result in handler.step_results]
    if len(handler.step_results) != 4:
        raise RuntimeError(f"esperaba 4 step.result, hubo {len(handler.step_results)}: {specials}")
    if not all(result.get("ok") for result in handler.step_results):
        raise RuntimeError(f"algún step falló: {handler.step_results}")
    guard = Path(config.SENT_GUARD_FILE)
    if not guard.exists() or "already_sent" in guard.read_text(encoding="utf-8"):
        raise RuntimeError("la guarda de no-reenvío no quedó escrita")
    print(f"[it] step.result={len(handler.step_results)} guarda={guard.name}")

    client.send(
        protocol.RECON_CAPTURE,
        protocol.recon_capture(
            "banco-integration-cl",
            SESSION,
            1,
            config.APP_VERSION,
            rail=RAIL,
            captures=[{"seq": 1, "xmlGz": "eA=="}],
            done=True,
        ),
    )
    client.send(
        protocol.RECON_SCREENSHOT,
        protocol.recon_screenshot("banco-integration-cl", SESSION, 1, 1, "aGVsbG8="),
    )
    time.sleep(0.8)
    recon_base = Path(os.environ.get("IT_RECON_DIR") or (config.HOME / "server-recon"))
    capture_file = recon_base / business_id / SESSION / "capture-1.json"
    shot_file = recon_base / business_id / SESSION / "shot-1-1.jpg"
    if not capture_file.exists() or not shot_file.exists():
        raise RuntimeError(f"recon no escribió en {recon_base / business_id / SESSION}")
    payload = json.loads(capture_file.read_text(encoding="utf-8"))
    if payload.get("captures", [{}])[0].get("seq") != 1:
        raise RuntimeError("payload de recon raro")
    print("[it] recon capture+screenshot ok")

    client.stop()
    time.sleep(0.3)
    print("[it] PASS")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:  # noqa: BLE001
        print(f"[it] FAIL: {error}")
        traceback.print_exc()
        raise SystemExit(1)
