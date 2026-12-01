"""Prueba de la cola retenida: caída, espera, reconexión y confirmación del operador.

Escenario:
  1. el agente manda un pago; el `step.execute` del login se recibe pero NO se responde;
  2. se encola un segundo pago sobre la misma cuenta;
  3. el agente se desconecta más que `OFFLINE_THRESHOLD_MS`;
  4. al reconectar, el micro manda `queue.confirm_required` con el pago retenido;
  5. el operador confirma: el pago sale de `held`, y cuando llega el `step.result` del
     primer pago, la cola drena y ambos terminan `completed`.

Corre contra un micro con:
  SEED_DEMO=1 PORT=8799 OFFLINE_THRESHOLD_MS=500 QUEUE_HOLD_TTL_MS=60000 QUEUE_SWEEP_MS=500

Uso:
  python goat7/agent/scripts/outage_test.py
"""

from __future__ import annotations

import os
import sys
import tempfile
import threading
import time
import traceback
from pathlib import Path

if not os.environ.get("SILVER_HOME"):
    os.environ["SILVER_HOME"] = tempfile.mkdtemp(prefix="goat7-outage-home-")
os.environ.setdefault("SILVER_WS_URL", "ws://127.0.0.1:8799/device-agent")
os.environ.setdefault("SILVER_PANEL_URL", "http://127.0.0.1:8799")

HERE = Path(__file__).resolve()
sys.path.insert(0, str(HERE.parents[1]))
sys.path.insert(0, str(HERE.parent))

import integration_test as it  # noqa: E402
from goat7_agent import config, keyring_store, protocol, stepped  # noqa: E402
from goat7_agent.auth import DeviceAuth, TokenPair, issue_agent_tokens, login_password  # noqa: E402
from goat7_agent.ws_client import AgentClient  # noqa: E402

OFFLINE_THRESHOLD_MS = 500
DEVICE = {
    "fingerprint": it.FP,
    "online": True,
    "packages": ["com.bancamiga"],
    "serial": it.SERIAL,
    "label": "Outage Phone",
    "deviceType": "EMULATOR",
}


class OutageHandler:
    """Handler que puede tragarse los steps (lado A) o resolverlos (lado B)."""

    def __init__(self, *, auto_reply: bool) -> None:
        self.lock = threading.Lock()
        self.events: list[tuple[str, dict]] = []
        self.connected = threading.Event()
        self.client: AgentClient | None = None
        self.runner = stepped.SteppedRunner(it.SERIAL, it.FP)
        self.auto_reply = auto_reply
        self.swallowed: list[dict] = []
        self.step_results: list[dict] = []

    def on_connected(self) -> None:
        self.connected.set()

    def on_disconnected(self) -> None:
        self.connected.clear()

    def on_event(self, event: str, data: dict) -> None:
        with self.lock:
            self.events.append((event, dict(data)))
        if event == protocol.STEP_EXECUTE:
            if self.auto_reply:
                threading.Thread(target=self._run_step, args=(dict(data),), daemon=True).start()
            else:
                self.swallowed.append(dict(data))

    def _run_step(self, data: dict) -> None:
        step_id = str(data.get("stepId") or "")
        try:
            result = self.runner.run_step(data)
        except Exception as error:  # noqa: BLE001
            result = {"ok": False, "error": {"type": type(error).__name__, "message": str(error)}}
            print(f"[outage] step {step_id} reviento: {error}")
            traceback.print_exc()
        payload = it.step_payload(data, result)
        with self.lock:
            self.step_results.append(payload)
        if self.client is not None:
            self.client.send_step_result(payload)


def wait_event(handler: OutageHandler, predicate, timeout: float = 15.0) -> tuple[str, dict]:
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


def start_client(auth: DeviceAuth, handler: OutageHandler, tag: str) -> AgentClient:
    client = AgentClient(auth, handler, install_id=f"it-outage-{tag}", agent_id=f"it-outage-{tag}")
    handler.client = client
    threading.Thread(target=client.run_forever, name=f"outage-{tag}", daemon=True).start()
    if not handler.connected.wait(15):
        raise RuntimeError(f"el cliente {tag} no conectó")
    return client


def main() -> int:
    memory: dict[tuple[str, str], str] = {}
    keyring_store.get = lambda service, username="default": memory.get((service, username))
    keyring_store.set_secret = lambda service, value, username="default": memory.__setitem__(
        (service, username), value
    )
    keyring_store.delete = lambda service, username="default": memory.pop((service, username), None)

    panel = config.PANEL_URL
    login = login_password(panel, "demo@goat7.local", "demo1234")
    session_token = str(login.get("token") or "")
    if not session_token:
        raise RuntimeError(f"login sin token: {login}")
    pair = TokenPair.from_response(issue_agent_tokens(panel, session_token))
    if not pair.access or not pair.refresh:
        raise RuntimeError("tokens de agente vacíos")
    auth = DeviceAuth(panel)
    auth.accept(pair)
    print("[outage] login ok")

    a = OutageHandler(auto_reply=False)
    client_a = start_client(auth, a, "a")
    client_a.send(protocol.DEVICES_ANNOUNCE, protocol.devices_announce([DEVICE], config.CAPABILITIES))
    wait_event(a, lambda e, d: e == protocol.ACCOUNTS_AVAILABLE, 10)
    client_a.send(
        protocol.BANK_ACCOUNT_CREATE,
        {"providerCode": "BANCAMIGA", "deviceFingerprint": it.FP, "label": "Outage Phone"},
    )
    _, created = wait_event(a, lambda e, d: e == protocol.BANK_ACCOUNT_CREATED, 10)
    account_ref = str(created.get("accountRef") or "")
    if not account_ref:
        raise RuntimeError(f"alta de cuenta sin accountRef: {created}")
    wait_event(
        a,
        lambda e, d: e == protocol.ACCOUNTS_AVAILABLE
        and any(acc.get("accountRef") == account_ref for acc in d.get("accounts") or []),
        10,
    )
    print(f"[outage] cuenta {account_ref}")

    client_a.send(
        protocol.PAYMENT_INITIATE,
        protocol.payment_initiate(account_ref, "10.00", it.RAIL, False, None, it.DEST),
    )
    _, first_step = wait_event(a, lambda e, d: e == protocol.STEP_EXECUTE, 20)
    print(f"[outage] pago 1 en vuelo, step={first_step.get('stepId')} (sin responder)")

    client_a.send(
        protocol.PAYMENT_INITIATE,
        protocol.payment_initiate(account_ref, "11.00", it.RAIL, False, None, it.DEST),
    )
    time.sleep(0.4)
    client_a.stop()
    print(f"[outage] cliente A caído; esperando {OFFLINE_THRESHOLD_MS} ms de umbral")
    time.sleep((OFFLINE_THRESHOLD_MS / 1000.0) + 0.8)

    b = OutageHandler(auto_reply=True)
    client_b = start_client(auth, b, "b")
    _, prompt = wait_event(b, lambda e, d: e == protocol.QUEUE_CONFIRM_REQUIRED, 15)
    items = list(prompt.get("items") or [])
    if len(items) != 1:
        raise RuntimeError(f"esperaba 1 pago retenido, llegaron {len(items)}: {items}")
    held = items[0]
    if held.get("destinationAccount") != it.DEST["destinationAccount"]:
        raise RuntimeError(f"destino raro en el retenido: {held}")
    if held.get("dryRun") is not False:
        raise RuntimeError(f"el retenido no es un pago real: {held}")
    if int(prompt.get("offlineThresholdMs") or 0) != OFFLINE_THRESHOLD_MS:
        raise RuntimeError(f"umbral raro: {prompt.get('offlineThresholdMs')}")
    print(f"[outage] queue.confirm_required con {held.get('reference')} retenido")

    client_b.send(protocol.DEVICES_ANNOUNCE, protocol.devices_announce([DEVICE], config.CAPABILITIES))
    wait_event(b, lambda e, d: e == protocol.ACCOUNTS_AVAILABLE, 10)
    client_b.send(protocol.QUEUE_CONFIRM, protocol.queue_confirm([held["executionId"]], []))
    wait_event(
        b,
        lambda e, d: e == protocol.QUEUE_STATUS and d.get("pending") == 1 and d.get("active") == 1,
        10,
    )
    print("[outage] confirmado: el retenido quedó en cola detrás del pago en vuelo")

    first_result = b.runner.run_step(first_step)
    client_b.send_step_result(it.step_payload(first_step, first_result))

    done_refs: set[str] = set()

    def both_done(event: str, data: dict) -> bool:
        if event == protocol.EXECUTION_FINISHED and data.get("status") == "completed":
            done_refs.add(str(data.get("reference") or ""))
        return len(done_refs) >= 2

    wait_event(b, both_done, 30)
    if len(done_refs) != 2:
        raise RuntimeError(f"esperaba 2 pagos completos, hubo {done_refs}")
    wait_event(
        b,
        lambda e, d: e == protocol.QUEUE_STATUS and d.get("pending") == 0 and d.get("active") == 0,
        10,
    )
    print(f"[outage] cola drenada, pagos completos: {sorted(done_refs)}")

    client_b.stop()
    time.sleep(0.3)
    print("[outage] PASS")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:  # noqa: BLE001
        print(f"[outage] FAIL: {error}")
        traceback.print_exc()
        raise SystemExit(1)
