"""Carril web real: agente + Playwright + Chrome + micro clon.

Usa la pagina `/demo/bank` del micro y el riel `DEMO_WEBBANK`. No hay driver falso: todo pasa por
`WebSteppedRunner`, el perfil de Chrome de la cuenta y la clave de sesion pedida al operador.

Requisitos:
  - micro en 8799 con SEED_DEMO=1
  - Google Chrome instalado
  - Playwright con el Chromium driver (lo instala `pip install playwright`)

Uso:
  python goat7/agent/scripts/web_test.py
Variables:
  SILVER_WS_URL (default ws://127.0.0.1:8799/device-agent)
  SILVER_PANEL_URL (default http://127.0.0.1:8799)
  ADMIN_TOKEN (default dev-admin-token)
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import time
import traceback
import urllib.request
from pathlib import Path

if not os.environ.get("SILVER_HOME"):
    os.environ["SILVER_HOME"] = tempfile.mkdtemp(prefix="goat7-web-home-")
os.environ.setdefault("SILVER_WS_URL", "ws://127.0.0.1:8799/device-agent")
os.environ.setdefault("SILVER_PANEL_URL", "http://127.0.0.1:8799")

HERE = Path(__file__).resolve()
sys.path.insert(0, str(HERE.parents[1]))

from goat7_agent import (  # noqa: E402
    browser_runtime,
    chrome_locator,
    config,
    keyring_store,
    protocol,
    secrets_schema,
    web_runner,
)
from goat7_agent.auth import DeviceAuth, TokenPair, issue_agent_tokens, login_password  # noqa: E402
from goat7_agent.ws_client import AgentClient  # noqa: E402

RAIL = "DEMO_WEBBANK"
PROVIDER = "WEBBANK"
SESSION_CODE = "CLAVE-1234"
DEST = {
    "destinationAccount": "01340123456789012345",
    "destinationHolder": "Web Test",
    "destinationDocument": "V-12345678",
}


def admin_post(path: str, payload: dict) -> dict:
    body = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        config.PANEL_URL + path,
        data=body,
        method="POST",
        headers={
            "content-type": "application/json",
            "authorization": "Bearer " + os.environ.get("ADMIN_TOKEN", "dev-admin-token"),
        },
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.loads(response.read().decode("utf-8"))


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
    def __init__(self, account_ref: str, runtime: browser_runtime.BrowserRuntime) -> None:
        self.lock = threading.Lock()
        self.events: list[tuple[str, dict]] = []
        self.connected = threading.Event()
        self.client: AgentClient | None = None
        self.prompts: list[dict] = []
        self.step_results: list[dict] = []
        self.executions: list[dict] = []
        self.runner = web_runner.WebSteppedRunner(
            account_ref,
            runtime,
            ask_operator=self._ask,
        )

    def _ask(self, account_ref: str, prompt: dict, wait_s: float) -> str | None:
        with self.lock:
            self.prompts.append(dict(prompt))
        print(f"[web] clave pedida para {account_ref}: {prompt.get('title')!r}")
        return SESSION_CODE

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
            with self.lock:
                self.executions.append(dict(data))

    def _run_step(self, data: dict) -> None:
        step_id = str(data.get("stepId") or "")
        started = time.monotonic()
        try:
            result = self.runner.run_step(data)
        except Exception as error:  # noqa: BLE001
            result = {"ok": False, "error": {"type": type(error).__name__, "message": str(error)}}
            print(f"[web] step {step_id} reviento: {error}")
            traceback.print_exc()
        elapsed = time.monotonic() - started
        print(
            f"[web] step {step_id} {data.get('special') or 'primitivas'} "
            f"ok={result.get('ok')} en {elapsed:.1f}s"
        )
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


def wait_finished(handler: Handler, status: str, timeout: float) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with handler.lock:
            for execution in handler.executions:
                if execution.get("status") == status:
                    return execution
        time.sleep(0.2)
    with handler.lock:
        seen = [execution.get("status") for execution in handler.executions]
    raise TimeoutError(f"timeout esperando execution.finished {status}; vistos={seen}")


def main() -> int:
    memory: dict[tuple[str, str], str] = {}
    keyring_store.get = lambda service, username="default": memory.get((service, username))
    keyring_store.set_secret = lambda service, value, username="default": memory.__setitem__(
        (service, username), value
    )
    keyring_store.delete = lambda service, username="default": memory.pop((service, username), None)

    if not chrome_locator.chrome_installed():
        raise RuntimeError("Google Chrome no esta instalado en esta maquina")

    panel = config.PANEL_URL
    print(f"[web] panel={panel} ws={config.WS_URL} home={config.HOME}")

    login = login_password(panel, "demo@goat7.local", "demo1234")
    session_token = str(login.get("token") or "")
    if not session_token:
        raise RuntimeError(f"login sin token: {login}")
    business_id = str((login.get("user") or {}).get("businessId") or "")
    if not business_id:
        raise RuntimeError("login sin businessId")

    created = admin_post(
        "/admin/accounts",
        {
            "businessId": business_id,
            "providerCode": PROVIDER,
            "channel": "BROWSER",
            "label": "WebBank demo",
        },
    )
    account_ref = str(created.get("accountRef") or "")
    if not account_ref:
        raise RuntimeError(f"alta web sin accountRef: {created}")
    print(f"[web] cuenta web {account_ref}")

    web_key = secrets_schema.web_key(account_ref)
    secrets_schema.save("web_user", "demo", web_key)
    secrets_schema.save("web_pass", "demo1234", web_key)
    secrets_schema.save("bank_session", SESSION_CODE, web_key)

    tokens = issue_agent_tokens(panel, session_token)
    pair = TokenPair.from_response(tokens)
    if not pair.access or not pair.refresh:
        raise RuntimeError("tokens de agente vacios")
    auth = DeviceAuth(panel)
    auth.accept(pair)

    runtime = browser_runtime.BrowserRuntime(
        launcher=lambda ref, hidden: browser_runtime.launch_chrome(ref, hidden),
        hidden=True,
    )
    handler = Handler(account_ref, runtime)
    client = AgentClient(auth, handler, install_id="web-install", agent_id="web-agent")
    handler.client = client
    threading.Thread(target=client.run_forever, name="web-ws", daemon=True).start()
    if not handler.connected.wait(15):
        raise RuntimeError("no conecto el WS")
    print("[web] ws conectado")

    client.send(protocol.CREDENTIALS_LOADED, protocol.credentials_loaded([account_ref]))
    _, accounts = wait_for(
        handler,
        lambda e, d: e == protocol.ACCOUNTS_AVAILABLE
        and any(
            a.get("accountRef") == account_ref and a.get("channel") == "BROWSER"
            for a in d.get("accounts") or []
        ),
        10,
    )
    _, needed = wait_for(handler, lambda e, d: e == protocol.CREDENTIALS_NEEDED, 10)
    refs = {
        (str(spec.get("accountRef") or ""), str(spec.get("ref") or ""))
        for spec in needed.get("secrets") or []
    }
    if (account_ref, "web_user") not in refs or (account_ref, "web_pass") not in refs:
        raise RuntimeError(f"credentials.needed sin slots web: {sorted(refs)}")
    print("[web] cuenta vinculada al agente y slots pedidos")

    try:
        client.send(
            protocol.PAYMENT_INITIATE,
            protocol.payment_initiate(account_ref, "10.00", RAIL, True, None, DEST),
        )
        dry = wait_finished(handler, "dry_run", 180)
        print(f"[web] dry-run ok ref={dry.get('reference')}")

        client.send(
            protocol.PAYMENT_INITIATE,
            protocol.payment_initiate(account_ref, "10.00", RAIL, False, None, DEST),
        )
        paid = wait_finished(handler, "completed", 240)
        print(f"[web] pago real ok ref={paid.get('reference')}")
    finally:
        runtime.stop_all(timeout=10)
        client.stop()
        time.sleep(0.3)

    if len(handler.prompts) != 1:
        raise RuntimeError(f"esperaba 1 pedido de clave, hubo {len(handler.prompts)}")
    if len(handler.step_results) != 7:
        raise RuntimeError(f"esperaba 7 step.result, hubo {len(handler.step_results)}")
    if not all(result.get("ok") for result in handler.step_results):
        raise RuntimeError(
            f"algun step fallo: {json.dumps(handler.step_results, indent=2, ensure_ascii=False)[:4000]}"
        )

    receipts = [
        str(result.get("providerPaymentId"))
        for result in handler.step_results
        if result.get("providerPaymentId")
    ]
    if len(receipts) != 1 or not receipts[0].startswith("OP-") or len(receipts[0]) != 11:
        raise RuntimeError(f"comprobante inesperado: {receipts}")
    print(f"[web] comprobante={receipts[0]}")

    dump = json.dumps(handler.step_results, ensure_ascii=False)
    if SESSION_CODE in dump:
        raise RuntimeError("la clave de sesion se filtro en los step.result")

    profile = config.PROFILE_DIR / account_ref
    if not profile.exists():
        raise RuntimeError(f"no quedo el perfil de Chrome en {profile}")
    guard = Path(config.SENT_GUARD_FILE)
    if not guard.exists() or not guard.read_text(encoding="utf-8").strip():
        raise RuntimeError("la guarda de no-reenvio no quedo escrita")
    print(f"[web] perfil={profile.name} guarda={guard.name} step.result={len(handler.step_results)}")
    print("[web] PASS")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:  # noqa: BLE001
        print(f"[web] FAIL: {error}")
        traceback.print_exc()
        raise SystemExit(1)
