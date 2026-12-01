"""Camino completo del updater: manifiesto firmado, hash, anti-downgrade y descarga.

Requiere el micro con `UPDATE_SIGNING_KEY` y `UPDATE_DIR` configurados, y estas variables:
  SILVER_UPDATE_URL      (default http://127.0.0.1:8799/updates/latest.json)
  SILVER_UPDATE_PUBKEY   PEM en base64 de la clave publica del updater
  UPDATE_DIR             mismo directorio que usa el micro para publicar
  ADMIN_TOKEN            (default dev-admin-token)

No toca el ejecutable: el build de desarrollo solo verifica y descarga. El script de intercambio
se valida por texto.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import traceback
import urllib.request
from pathlib import Path

if not os.environ.get("SILVER_HOME"):
    os.environ["SILVER_HOME"] = tempfile.mkdtemp(prefix="goat7-upd-home-")
os.environ.setdefault("SILVER_UPDATE_URL", "http://127.0.0.1:8799/updates/latest.json")
os.environ.setdefault("SILVER_BUILT_AT", "2026-11-01T00:00:00Z")

HERE = Path(__file__).resolve()
sys.path.insert(0, str(HERE.parents[1]))

from goat7_agent import config, updater  # noqa: E402

ADMIN_TOKEN = os.environ.get("ADMIN_TOKEN", "dev-admin-token")
UPDATE_DIR = Path(os.environ.get("UPDATE_DIR") or (config.HOME / "updates")).resolve()
ARTIFACT_NAME = "goat7-agent-0.2.0.bin"
GOOD_BYTES = b"goat7 update artifact\n" * 200


def admin_post(path: str, payload: dict) -> dict:
    body = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        config.PANEL_URL + path,
        data=body,
        method="POST",
        headers={
            "content-type": "application/json",
            "authorization": "Bearer " + ADMIN_TOKEN,
        },
    )
    with urllib.request.urlopen(request, timeout=15) as response:
        return json.loads(response.read().decode("utf-8"))


def sign(
    *,
    version: str = "v0.2.0-clone",
    built_at: str = "2026-11-28T10:00:00Z",
    released_at: str = "2026-11-28T12:00:00Z",
    min_built_at: str | None = None,
    artifact: str = ARTIFACT_NAME,
    force: bool = True,
) -> dict:
    payload: dict = {
        "version": version,
        "builtAt": built_at,
        "releasedAt": released_at,
        "artifact": artifact,
        "force": force,
    }
    if min_built_at:
        payload["minBuiltAt"] = min_built_at
    return admin_post("/admin/updates/sign", payload)


def fetch(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=15) as response:
        return response.read()


def expect_error(label: str, fn) -> None:
    try:
        fn()
    except updater.UpdateError:
        print(f"[upd] {label}: rechazado")
        return
    raise AssertionError(f"{label}: debio rechazar")


def main() -> int:
    if not os.environ.get("UPDATE_DIR"):
        raise SystemExit("UPDATE_DIR debe apuntar al mismo UPDATE_DIR del micro")
    artifacts = UPDATE_DIR / "artifacts"
    artifacts.mkdir(parents=True, exist_ok=True)
    artifact = artifacts / ARTIFACT_NAME
    artifact.write_bytes(GOOD_BYTES)

    print(f"[upd] panel={config.PANEL_URL} url={config.UPDATE_URL}")
    print(f"[upd] update_dir={UPDATE_DIR} pubkey={'si' if config.UPDATE_PUBKEY else 'no'}")

    signed = sign()
    manifest = signed.get("manifest") or {}
    if manifest.get("version") != "v0.2.0-clone":
        raise AssertionError(f"firma sin manifiesto esperado: {signed}")

    served = json.loads(fetch(config.UPDATE_URL).decode("utf-8"))
    if served.get("artifact", {}).get("sha256") != manifest.get("artifact", {}).get("sha256"):
        raise AssertionError("el manifiesto servido no coincide con el firmado")

    result = updater.check()
    if result.status != "available" or result.manifest is None:
        raise AssertionError(f"esperaba update disponible, obtuve {result}")
    if result.manifest.version != "v0.2.0-clone":
        raise AssertionError(f"version inesperada: {result.manifest.version}")

    downloads = Path(config.HOME) / "test-downloads"
    downloaded = updater.download(result.manifest, dest_dir=downloads)
    if downloaded.read_bytes() != GOOD_BYTES:
        raise AssertionError("el artefacto descargado no coincide")
    print(f"[upd] descarga verificada: {downloaded.name}")

    dev_install = updater.install(result.manifest, downloaded)
    if dev_install.scheduled:
        raise AssertionError("un build de desarrollo no debe programar el intercambio")

    body = fetch(config.UPDATE_URL)
    signature = fetch(config.UPDATE_URL + ".sig").decode("utf-8")
    bad_signature = ("A" if signature[0] != "A" else "B") + signature[1:]
    expect_error("firma alterada", lambda: updater.verify_manifest(body, bad_signature, config.UPDATE_PUBKEY))

    expect_error(
        "sin clave",
        lambda: updater.verify_manifest(body, signature, ""),
    )

    signed_hash = sign(version="v0.2.1-clone", released_at="2026-11-28T13:00:00Z")
    if signed_hash["manifest"]["artifact"]["sha256"] == "":
        raise AssertionError("hash vacio")
    artifact.write_bytes(b"tampered artifact")
    tampered = updater.check()
    expect_error("hash distinto", lambda: updater.download(tampered.manifest, dest_dir=downloads))
    artifact.write_bytes(GOOD_BYTES)

    sign(version="v0.1.9-clone", released_at="2026-01-01T00:00:00Z")
    downgrade = updater.check()
    if downgrade.status != "up_to_date":
        raise AssertionError(f"anti-downgrade fallo: {downgrade}")

    sign(
        version="v0.2.2-clone",
        released_at="2026-01-01T00:00:00Z",
        min_built_at="2026-11-15T00:00:00Z",
    )
    forced = updater.check()
    if forced.status != "mandatory" or forced.manifest is None:
        raise AssertionError(f"min_built_at no obligo: {forced}")

    disabled = updater.check(public_key="")
    if disabled.status != "disabled":
        raise AssertionError(f"sin clave debio deshabilitar: {disabled}")

    script = updater.swap_script_text(
        current_exe=Path(r"C:\Apps\GOAT7.exe"),
        new_exe=Path(r"C:\Temp\GOAT7-0.2.0.exe"),
        pid=4321,
        relaunch=True,
    )
    for needle in ('PID eq 4321', "move /y", 'start "" "C:\\Apps\\GOAT7.exe"'):
        if needle not in script:
            raise AssertionError(f"script de intercambio sin {needle!r}")

    sign()
    final = updater.check()
    if final.status != "available":
        raise AssertionError(f"estado final inesperado: {final}")

    print(f"[upd] estado final={final.status} version={final.manifest.version}")
    print("[upd] PASS")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:  # noqa: BLE001
        print(f"[upd] FAIL: {error}")
        traceback.print_exc()
        raise SystemExit(1)
