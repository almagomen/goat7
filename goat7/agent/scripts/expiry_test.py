"""Prueba de expiración de la cola retenida: sin confirmación, nunca se ejecuta.

Escenario:
  1. pago en vuelo (step de login recibido y no respondido) + segundo pago en cola;
  2. caída del agente más que `OFFLINE_THRESHOLD_MS`;
  3. al reconectar llega `queue.confirm_required` y el operador NO contesta;
  4. `QUEUE_HOLD_TTL_MS` vence, el barrido marca la ejecución `failed` / `queue_expired`;
  5. confirmar tarde no la resucita: queda descartada y la cola no la ejecuta.

Corre contra un micro con:
  SEED_DEMO=1 PORT=8799 OFFLINE_THRESHOLD_MS=300 QUEUE_HOLD_TTL_MS=1200 QUEUE_SWEEP_MS=200

Uso:
  python goat7/agent/scripts/expiry_test.py
"""

from __future__ import annotations

import os
import sys
import tempfile
import time
import traceback
from pathlib import Path

if not os.environ.get("SILVER_HOME"):
    os.environ["SILVER_HOME"] = tempfile.mkdtemp(prefix="goat7-expiry-home-")
os.environ.setdefault("SILVER_WS_URL", "ws://127.0.0.1:8799/device-agent")
os.environ.setdefault("SILVER_PANEL_URL", "http://127.0.0.1:8799")

HERE = Path(__file__).resolve()
sys.path.insert(0, str(HERE.parents[1]))
sys.path.insert(0, str(HERE.parent))

import integration_test as it  # noqa: E402
import outage_test as ot  # noqa: E402
from goat7_agent import config, keyring_store, protocol  # noqa: E402
from goat7_agent.auth import DeviceAuth, TokenPair, issue_agent_tokens, login_password  # noqa: E402

DEVICE = dict(ot.DEVICE, label="Expiry Phone")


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
    auth = DeviceAuth(panel)
    auth.accept(pair)
    print("[expiry] login ok")

    a = ot.OutageHandler(auto_reply=False)
    client_a = ot.start_client(auth, a, "expiry-a")
    client_a.send(protocol.DEVICES_ANNOUNCE, protocol.devices_announce([DEVICE], config.CAPABILITIES))
    ot.wait_event(a, lambda e, d: e == protocol.ACCOUNTS_AVAILABLE, 10)
    client_a.send(
        protocol.BANK_ACCOUNT_CREATE,
        {"providerCode": "BANESCO", "deviceFingerprint": it.FP, "label": "Expiry Phone"},
    )
    _, created = ot.wait_event(a, lambda e, d: e == protocol.BANK_ACCOUNT_CREATED, 10)
    account_ref = str(created.get("accountRef") or "")
    if not account_ref:
        raise RuntimeError(f"alta de cuenta sin accountRef: {created}")
    ot.wait_event(
        a,
        lambda e, d: e == protocol.ACCOUNTS_AVAILABLE
        and any(acc.get("accountRef") == account_ref for acc in d.get("accounts") or []),
        10,
    )

    client_a.send(
        protocol.PAYMENT_INITIATE,
        protocol.payment_initiate(account_ref, "20.00", it.RAIL, False, None, it.DEST),
    )
    _, first_step = ot.wait_event(a, lambda e, d: e == protocol.STEP_EXECUTE, 20)
    client_a.send(
        protocol.PAYMENT_INITIATE,
        protocol.payment_initiate(account_ref, "21.00", it.RAIL, False, None, it.DEST),
    )
    time.sleep(0.3)
    client_a.stop()
    time.sleep(0.6)
    print("[expiry] cliente A caído, cola retenida")

    b = ot.OutageHandler(auto_reply=True)
    client_b = ot.start_client(auth, b, "expiry-b")
    _, prompt = ot.wait_event(b, lambda e, d: e == protocol.QUEUE_CONFIRM_REQUIRED, 10)
    items = list(prompt.get("items") or [])
    if len(items) != 1:
        raise RuntimeError(f"esperaba 1 retenido, llegaron {len(items)}: {items}")
    held = items[0]
    held_ref = str(held.get("reference") or "")
    held_id = str(held.get("executionId") or "")
    print(f"[expiry] retenido {held_ref}; no se confirma, se deja vencer")

    _, expired = ot.wait_event(
        b,
        lambda e, d: e == protocol.EXECUTION_FINISHED
        and d.get("status") == "failed"
        and d.get("failureCode") == "queue_expired"
        and d.get("reference") == held_ref,
        15,
    )
    print(f"[expiry] venció sin ejecutarse: {expired.get('reference')} ({expired.get('failureCode')})")

    client_b.send(protocol.QUEUE_CONFIRM, protocol.queue_confirm([held_id], []))
    _, status = ot.wait_event(
        b,
        lambda e, d: e == protocol.QUEUE_STATUS and d.get("pending") == 0,
        10,
    )
    if status.get("pending") != 0:
        raise RuntimeError(f"la cola no quedó vacía: {status}")
    if any(item.get("executionId") == held_id for item in status.get("waiting") or []):
        raise RuntimeError("el vencido sigue en la lista de espera")

    client_b.send(protocol.DEVICES_ANNOUNCE, protocol.devices_announce([DEVICE], config.CAPABILITIES))
    ot.wait_event(b, lambda e, d: e == protocol.ACCOUNTS_AVAILABLE, 10)
    client_b.send_step_result(it.step_payload(first_step, b.runner.run_step(first_step)))
    ot.wait_event(
        b,
        lambda e, d: e == protocol.EXECUTION_FINISHED
        and d.get("status") == "completed"
        and d.get("reference") != held_ref,
        20,
    )
    print("[expiry] el pago en vuelo cerró; el vencido nunca corrió")
    client_b.stop()
    time.sleep(0.3)
    print("[expiry] PASS")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:  # noqa: BLE001
        print(f"[expiry] FAIL: {error}")
        traceback.print_exc()
        raise SystemExit(1)
