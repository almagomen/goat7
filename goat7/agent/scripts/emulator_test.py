"""Camino Android real: agente + uiautomator2 + emulador, contra el micro clon.

Usa el APK de prueba `goat7/tools/fakebank` (login, pago, TOTP y comprobante) y el riel
`DEMO_FAKEBANK` del servidor. No hay FakeDriver: todo pasa por `DeviceDriver` y `SteppedRunner`.

Requisitos:
  - micro en 8799 con SEED_DEMO=1
  - emulador con el APK instalado:  tools/fakebank/build.ps1 -Install
  - el emulador desbloqueado

Uso:
  python goat7/agent/scripts/emulator_test.py
Variables:
  SILVER_TEST_SERIAL (default emulator-5554)
  SILVER_WS_URL (default ws://127.0.0.1:8799/device-agent)
  SILVER_PANEL_URL (default http://127.0.0.1:8799)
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
    os.environ["SILVER_HOME"] = tempfile.mkdtemp(prefix="goat7-emu-home-")
os.environ.setdefault("SILVER_WS_URL", "ws://127.0.0.1:8799/device-agent")
os.environ.setdefault("SILVER_PANEL_URL", "http://127.0.0.1:8799")

HERE = Path(__file__).resolve()
sys.path.insert(0, str(HERE.parents[1]))

from goat7_agent import config, keyring_store, protocol, secrets_schema, stepped  # noqa: E402
from goat7_agent.auth import DeviceAuth, TokenPair, issue_agent_tokens, login_password  # noqa: E402
from goat7_agent.ws_client import AgentClient  # noqa: E402

SERIAL = os.environ.get("SILVER_TEST_SERIAL", "emulator-5554")
FP = "EMU-FP-1"
SESSION = "emusession1"
RAIL = "DEMO_FAKEBANK"
PACKAGE = "com.silver5.fakebank"
TOTP_SEED = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP"
DEST = {
    "destinationAccount": "01340123456789012345",
    "destinationHolder": "Emulator Test",
    "destinationDocument": "V-12345678",
}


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
        started = time.monotonic()
        try:
            result = self.runner.run_step(data)
        except Exception as error:  # noqa: BLE001
            result = {"ok": False, "error": {"type": type(error).__name__, "message": str(error)}}
            print(f"[emu] step {step_id} reviento: {error}")
            traceback.print_exc()
        elapsed = time.monotonic() - started
        print(f"[emu] step {step_id} ok={result.get('ok')} en {elapsed:.1f}s")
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
        time.sleep(0.1)
    with handler.lock:
        seen = [event for event, _ in handler.events]
    raise TimeoutError(f"timeout esperando evento; vistos={seen}")


def preflight() -> None:
    from goat7_agent.driver import DeviceDriver

    driver = DeviceDriver(SERIAL)
    current = driver.current_package()
    print(f"[emu] device={SERIAL} package={current or '(ninguno)'}")
    info = driver.app_info(PACKAGE)
    if not info:
        raise RuntimeError(f"{PACKAGE} no esta instalado en {SERIAL}; corre tools/fakebank/build.ps1 -Install")
    driver.screen_on()
    driver.stop_app(PACKAGE)
    driver.start_app(PACKAGE)
    if not driver.wait_text("FakeBank", timeout=10):
        raise RuntimeError("la app no mostro el login; el emulador puede estar bloqueado")


def main() -> int:
    memory: dict[tuple[str, str], str] = {}
    keyring_store.get = lambda service, username="default": memory.get((service, username))
    keyring_store.set_secret = lambda service, value, username="default": memory.__setitem__(
        (service, username), value
    )
    keyring_store.delete = lambda service, username="default": memory.pop((service, username), None)

    secrets_schema.save("stub_user", "demo", FP)
    secrets_schema.save("stub_pass", "demo1234", FP)
    secrets_schema.save("lemon_totp", TOTP_SEED, FP)

    preflight()

    panel = config.PANEL_URL
    print(f"[emu] panel={panel} ws={config.WS_URL} home={config.HOME}")

    login = login_password(panel, "demo@goat7.local", "demo1234")
    session_token = str(login.get("token") or "")
    if not session_token:
        raise RuntimeError(f"login sin token: {login}")
    business_id = str((login.get("user") or {}).get("businessId") or "")
    tokens = issue_agent_tokens(panel, session_token)
    pair = TokenPair.from_response(tokens)
    if not pair.access or not pair.refresh:
        raise RuntimeError("tokens de agente vacios")
    auth = DeviceAuth(panel)
    auth.accept(pair)
    print(f"[emu] login ok business={business_id}")

    handler = Handler()
    client = AgentClient(auth, handler, install_id="emu-install", agent_id="emu-agent")
    handler.client = client
    threading.Thread(target=client.run_forever, name="emu-ws", daemon=True).start()
    if not handler.connected.wait(15):
        raise RuntimeError("no conecto el WS")
    print("[emu] ws conectado")

    client.send(
        protocol.DEVICES_ANNOUNCE,
        protocol.devices_announce(
            [
                {
                    "fingerprint": FP,
                    "online": True,
                    "packages": [PACKAGE],
                    "serial": SERIAL,
                    "label": "S5 Emulator",
                    "deviceType": "EMULATOR",
                }
            ],
            config.CAPABILITIES,
        ),
    )
    wait_for(handler, lambda e, d: e == protocol.ACCOUNTS_AVAILABLE, 10)
    print("[emu] announce ok")

    client.send(
        protocol.BANK_ACCOUNT_CREATE,
        {"providerCode": "FAKEBANK", "deviceFingerprint": FP, "label": "S5 Emulator"},
    )
    _, created = wait_for(handler, lambda e, d: e == protocol.BANK_ACCOUNT_CREATED, 10)
    account_ref = str(created.get("accountRef") or "")
    if not account_ref:
        raise RuntimeError(f"alta de cuenta sin accountRef: {created}")
    print(f"[emu] cuenta creada {account_ref}")

    client.send(
        protocol.PAYMENT_INITIATE,
        protocol.payment_initiate(account_ref, "10.00", RAIL, True, None, DEST),
    )
    _, dry = wait_for(
        handler,
        lambda e, d: e == protocol.EXECUTION_FINISHED and d.get("status") == "dry_run",
        180,
    )
    print(f"[emu] dry-run ok ref={dry.get('reference')}")

    client.send(
        protocol.PAYMENT_INITIATE,
        protocol.payment_initiate(account_ref, "10.00", RAIL, False, None, DEST),
    )
    _, paid = wait_for(
        handler,
        lambda e, d: e == protocol.EXECUTION_FINISHED and d.get("status") == "completed",
        180,
    )
    print(f"[emu] pago real ok ref={paid.get('reference')}")

    if len(handler.step_results) != 6:
        raise RuntimeError(f"esperaba 6 step.result, hubo {len(handler.step_results)}")
    if not all(result.get("ok") for result in handler.step_results):
        raise RuntimeError(f"algun step fallo: {json.dumps(handler.step_results, indent=2)[:4000]}")
    confirms = [
        result
        for result in handler.step_results
        if result.get("providerPaymentId") or result.get("terminalStatus")
    ]
    receipt = [result for result in handler.step_results if result.get("providerPaymentId")]
    if not receipt or receipt[0].get("providerPaymentId") != "OP-12345678":
        raise RuntimeError(f"comprobante sin id esperado: {json.dumps(confirms, indent=2)[:2000]}")
    print(f"[emu] comprobante={receipt[0].get('providerPaymentId')}")

    guard = Path(config.SENT_GUARD_FILE)
    if not guard.exists() or not guard.read_text(encoding="utf-8").strip():
        raise RuntimeError("la guarda de no-reenvio no quedo escrita")
    print(f"[emu] guarda={guard.name} step.result={len(handler.step_results)}")

    client.stop()
    time.sleep(0.3)
    print("[emu] PASS")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:  # noqa: BLE001
        print(f"[emu] FAIL: {error}")
        traceback.print_exc()
        raise SystemExit(1)
