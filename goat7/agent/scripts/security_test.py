"""Pruebas unitarias de seguridad del agente: firma de orden y consumidor de colas."""

from __future__ import annotations

import base64
import datetime as dt
import http.server
import json
import sys
import threading
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from goat7_agent import order_signature, queue_worker  # noqa: E402


class _FakeAuth:
    def __init__(self, token: str = "agent-test-token") -> None:
        self._token = token

    def ensure_access(self) -> str:
        return self._token


class OrderSignatureTests(unittest.TestCase):
    def test_decode_pubkey_pem_supports_raw_escaped_and_base64_pem(self) -> None:
        sample_pem = "-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest\n-----END PUBLIC KEY-----"
        escaped = sample_pem.replace("\n", "\\n")
        b64 = base64.b64encode(sample_pem.encode("utf-8")).decode("ascii")

        self.assertEqual(order_signature._decode_pubkey_pem(sample_pem), sample_pem)
        self.assertEqual(order_signature._decode_pubkey_pem(escaped), sample_pem)
        self.assertEqual(order_signature._decode_pubkey_pem(b64), sample_pem)
        self.assertEqual(order_signature._decode_pubkey_pem("not-a-pem"), "")
        self.assertEqual(order_signature._decode_pubkey_pem(""), "")

    def test_canonical_mismatch_rejected_even_with_valid_signature(self) -> None:
        try:
            from cryptography.hazmat.primitives import hashes, serialization
            from cryptography.hazmat.primitives.asymmetric import ec
        except ImportError:
            self.skipTest("cryptography no instalada en este entorno")

        private_key = ec.generate_private_key(ec.SECP256R1())
        pub_pem = private_key.public_key().public_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        ).decode("utf-8")

        signed_at = dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")
        order_meta = {
            "externalId": "ord_123",
            "amount": "500.00",
            "currency": "VES",
            "destinationAccount": "04141234567",
            "destinationBankCode": "0102",
            "executionRail": "PAGO_MOVIL_VE",
        }
        canonical = order_signature.canonical_string(order_meta, signed_at)
        sig = base64.b64encode(
            private_key.sign(canonical.encode("utf-8"), ec.ECDSA(hashes.SHA256()))
        ).decode("ascii")
        envelope = {"canonical": canonical, "signature": sig, "signedAt": signed_at}

        ok, reason = order_signature.verify_order(envelope, expected=order_meta, pubkey_pem=pub_pem)
        self.assertTrue(ok)
        self.assertEqual(reason, "valid")

        tampered_expected = dict(order_meta, amount="9999.00")
        ok2, reason2 = order_signature.verify_order(
            envelope, expected=tampered_expected, pubkey_pem=pub_pem
        )
        self.assertFalse(ok2)
        self.assertEqual(reason2, "canonical_mismatch")


class QueueWorkerTests(unittest.TestCase):
    def test_poll_once_drains_chat_order_and_ad_queues(self) -> None:
        recorded: list[tuple[str, dict[str, object]]] = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                return

            def do_GET(self) -> None:  # noqa: N802
                if self.path.startswith("/api/v1/agent/chat/pending"):
                    body = {"data": [{"outboxId": "out_1", "content": "Hola"}]}
                elif self.path.startswith("/api/v1/agent/order-actions/pending"):
                    body = {"data": [{"id": "oa_1", "action": "mark-as-paid"}]}
                elif self.path.startswith("/api/v1/agent/ad-actions/pending"):
                    body = {"data": [{"id": "ada_1", "action": "publish"}]}
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                raw = json.dumps(body).encode("utf-8")
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("content-length", "0"))
                payload = json.loads(self.rfile.read(length).decode("utf-8"))
                recorded.append((self.path, payload))
                raw = b'{"code":"success"}'
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            worker = queue_worker.AgentQueueWorker(
                _FakeAuth(),  # type: ignore[arg-type]
                base_url=f"http://127.0.0.1:{port}",
                handlers=queue_worker.QueueHandlers(
                    on_chat=lambda _item: {"status": "sent", "externalId": "msg_9"},
                    on_order_action=lambda _item: {"ok": True},
                    on_ad_action=lambda _item: {"status": "done", "advNo": "123456"},
                ),
            )
            counts = worker.poll_once()
            self.assertEqual(counts, {"chat": 1, "order_actions": 1, "ad_actions": 1})
            self.assertEqual(len(recorded), 3)
            self.assertEqual(recorded[0][0], "/api/v1/agent/chat/out_1/result")
            self.assertEqual(recorded[1][0], "/api/v1/agent/order-actions/oa_1/result")
            self.assertEqual(recorded[2][0], "/api/v1/agent/ad-actions/ada_1/result")
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
