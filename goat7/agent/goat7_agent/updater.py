"""Actualizador firmado del agente.

Contrato (el mismo del updater original, con nuestras claves):

- Manifiesto remoto `latest.json` + firma separada `latest.json.sig`.
- Firma ECDSA P-256 / SHA-256 (DER, base64) sobre los bytes exactos del manifiesto.
- SHA-256 del artefacto comparado antes de instalar.
- Anti-downgrade: `released_at` debe ser posterior al `BUILD_TIMESTAMP` del build; `min_built_at`
  obliga a actualizar aunque la fecha no sea mas nueva.
- Instalacion: script de intercambio que espera la salida del proceso, reemplaza el ejecutable y
  relanza. Un build de desarrollo (sin `sys.frozen`) solo descarga y verifica: nunca intercambia.

Fail closed: sin clave publica no se consulta; firma invalida, hash distinto o manifiesto raro
abortan antes de tocar disco. Nada de HTTP plano salvo que la URL configurada lo sea (dev).
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import logging
import os
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec

from . import config

log = logging.getLogger("goat7.updater")

MANIFEST_MAX_BYTES = 256 * 1024
SIGNATURE_MAX_BYTES = 16 * 1024
ARTIFACT_MAX_BYTES = 512 * 1024 * 1024
USER_AGENT = f"GOAT7-Agent/{config.APP_VERSION}"


class UpdateError(RuntimeError):
    """Manifiesto, firma, descarga o instalacion invalidos."""


@dataclass(frozen=True)
class Manifest:
    version: str
    built_at: datetime
    released_at: datetime
    min_built_at: datetime | None
    artifact_url: str
    artifact_sha256: str
    artifact_size: int
    notes: str
    raw: dict[str, Any]


@dataclass(frozen=True)
class CheckResult:
    status: str  # disabled | up_to_date | available | mandatory
    manifest: Manifest | None = None
    reason: str = ""

    @property
    def update_available(self) -> bool:
        return self.manifest is not None and self.status in ("available", "mandatory")


def _parse_iso(value: Any, field: str) -> datetime:
    if not isinstance(value, str) or not value:
        raise UpdateError(f"manifiesto: {field} falta o no es texto")
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError as error:
        raise UpdateError(f"manifiesto: {field} no es ISO-8601 ({value!r})") from error
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _artifact_name(url: str) -> str:
    name = Path(urllib.parse.urlparse(url).path).name
    if not name or name in (".", "..") or "/" in name or "\\" in name or "\0" in name:
        raise UpdateError(f"artefacto con nombre invalido: {url!r}")
    if not all(character.isalnum() or character in "._-" for character in name):
        raise UpdateError(f"artefacto con caracteres invalidos: {name!r}")
    return name


def load_public_key(raw: str):
    """Acepta PEM o PEM en base64 (como lo hornea el build original)."""
    value = str(raw or "").strip()
    if not value:
        raise UpdateError("clave publica de updates vacia")
    if "-----BEGIN" not in value:
        try:
            value = base64.b64decode(value, validate=True).decode("utf-8")
        except (binascii.Error, UnicodeDecodeError) as error:
            raise UpdateError("clave publica de updates no es PEM ni base64 de PEM") from error
    key = serialization.load_pem_public_key(value.encode("utf-8"))
    if not isinstance(key, ec.EllipticCurvePublicKey) or not isinstance(key.curve, ec.SECP256R1):
        raise UpdateError("la clave publica de updates no es EC P-256")
    return key


def verify_manifest(body: bytes, signature_b64: str, public_key_pem: str) -> Manifest:
    if not body:
        raise UpdateError("manifiesto vacio")
    if len(body) > MANIFEST_MAX_BYTES:
        raise UpdateError("manifiesto demasiado grande")
    signature_raw = str(signature_b64 or "").strip()
    if not signature_raw:
        raise UpdateError("firma de updates vacia")
    try:
        signature = base64.b64decode(signature_raw, validate=True)
    except binascii.Error as error:
        raise UpdateError("firma de updates no es base64 valido") from error
    if len(signature) > SIGNATURE_MAX_BYTES:
        raise UpdateError("firma de updates demasiado grande")

    key = load_public_key(public_key_pem)
    try:
        key.verify(signature, body, ec.ECDSA(hashes.SHA256()))
    except InvalidSignature as error:
        raise UpdateError("firma de updates invalida") from error

    try:
        data = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise UpdateError("manifiesto no es JSON UTF-8 valido") from error
    if not isinstance(data, dict):
        raise UpdateError("manifiesto debe ser un objeto JSON")

    version = data.get("version")
    if not isinstance(version, str) or not version.strip() or len(version) > 64:
        raise UpdateError("manifiesto: version invalida")
    artifact = data.get("artifact")
    if not isinstance(artifact, dict):
        raise UpdateError("manifiesto: falta artifact")
    url = artifact.get("url")
    if not isinstance(url, str) or not url.lower().startswith(("http://", "https://")):
        raise UpdateError("manifiesto: artifact.url invalida")
    sha = artifact.get("sha256")
    if not isinstance(sha, str) or len(sha) != 64 or any(c not in "0123456789abcdefABCDEF" for c in sha):
        raise UpdateError("manifiesto: artifact.sha256 invalido")
    size = artifact.get("size")
    if not isinstance(size, int) or size <= 0 or size > ARTIFACT_MAX_BYTES:
        raise UpdateError("manifiesto: artifact.size invalido")
    _artifact_name(url)

    min_built_raw = data.get("min_built_at")
    notes = data.get("notes")
    return Manifest(
        version=version.strip(),
        built_at=_parse_iso(data.get("built_at"), "built_at"),
        released_at=_parse_iso(data.get("released_at"), "released_at"),
        min_built_at=_parse_iso(min_built_raw, "min_built_at") if min_built_raw else None,
        artifact_url=url,
        artifact_sha256=sha.lower(),
        artifact_size=size,
        notes=str(notes)[:2000] if isinstance(notes, str) else "",
        raw=data,
    )


def _fetch(url: str, *, max_bytes: int, timeout: float) -> bytes:
    request = urllib.request.Request(
        url,
        headers={"user-agent": USER_AGENT, "cache-control": "no-cache"},
        method="GET",
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            data = response.read(max_bytes + 1)
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        raise UpdateError(f"no pude leer {url}: {error}") from error
    if len(data) > max_bytes:
        raise UpdateError(f"respuesta demasiado grande: {url}")
    return data


def _built_at() -> datetime:
    return _parse_iso(config.BUILD_TIMESTAMP, "BUILD_TIMESTAMP")


def check(
    *,
    url: str | None = None,
    public_key: str | None = None,
    timeout: float = 15.0,
) -> CheckResult:
    manifest_url = (url or config.UPDATE_URL or "").strip()
    key = (public_key if public_key is not None else config.UPDATE_PUBKEY).strip()
    if not key:
        return CheckResult("disabled", reason="sin clave publica de updates")
    if not manifest_url:
        return CheckResult("disabled", reason="sin URL de updates")

    body = _fetch(manifest_url, max_bytes=MANIFEST_MAX_BYTES, timeout=timeout)
    signature = _fetch(
        manifest_url + ".sig",
        max_bytes=SIGNATURE_MAX_BYTES,
        timeout=timeout,
    ).decode("utf-8", "replace")
    manifest = verify_manifest(body, signature, key)

    current = _built_at()
    forced = manifest.min_built_at is not None and current < manifest.min_built_at
    if manifest.released_at <= current and not forced:
        return CheckResult("up_to_date", manifest=manifest, reason="ya estas al dia")
    return CheckResult("mandatory" if forced else "available", manifest=manifest)


def download(manifest: Manifest, *, dest_dir: Path | None = None, timeout: float = 60.0) -> Path:
    root = Path(dest_dir or config.UPDATE_DIR).expanduser()
    folder = root / manifest.version
    folder.mkdir(parents=True, exist_ok=True)
    name = _artifact_name(manifest.artifact_url)
    final = folder / name
    part = folder / f"{name}.part"

    request = urllib.request.Request(
        manifest.artifact_url,
        headers={"user-agent": USER_AGENT, "cache-control": "no-cache"},
        method="GET",
    )
    digest = hashlib.sha256()
    total = 0
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response, open(part, "wb") as out:
            while True:
                chunk = response.read(1024 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > ARTIFACT_MAX_BYTES:
                    raise UpdateError("artefacto excede el tamano maximo")
                digest.update(chunk)
                out.write(chunk)
            out.flush()
            os.fsync(out.fileno())
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        part.unlink(missing_ok=True)
        raise UpdateError(f"no pude descargar el artefacto: {error}") from error
    except UpdateError:
        part.unlink(missing_ok=True)
        raise

    if total != manifest.artifact_size:
        part.unlink(missing_ok=True)
        raise UpdateError(
            f"tamano del artefacto distinto: esperado {manifest.artifact_size}, recibido {total}"
        )
    if digest.hexdigest().lower() != manifest.artifact_sha256:
        part.unlink(missing_ok=True)
        raise UpdateError("SHA-256 del artefacto no coincide")
    part.replace(final)
    log.info("artefacto %s verificado (%s bytes)", final.name, total)
    return final


def _quote(value: str) -> str:
    return '"' + value.replace('"', '""') + '"'


def swap_script_text(
    *,
    current_exe: Path,
    new_exe: Path,
    pid: int,
    relaunch: bool = True,
    wait_seconds: int = 30,
) -> str:
    """Script .bat que espera la salida del proceso y reemplaza el ejecutable."""
    current = str(current_exe)
    new = str(new_exe)
    relaunch_line = f'start "" {_quote(current)}' if relaunch else "rem sin relanzar"
    return (
        "@echo off\r\n"
        "setlocal enableextensions\r\n"
        f'set "WAIT_MAX={max(1, int(wait_seconds))}"\r\n'
        "set /a WAITED=0\r\n"
        ":wait\r\n"
        f'tasklist /FI "PID eq {int(pid)}" /NH | find "{int(pid)}" >nul\r\n'
        "if errorlevel 1 goto swap\r\n"
        "set /a WAITED+=1\r\n"
        f'if %WAITED% GEQ %WAIT_MAX% goto swap\r\n'
        "timeout /t 1 /nobreak >nul\r\n"
        "goto wait\r\n"
        ":swap\r\n"
        "set /a TRIES=0\r\n"
        ":retry\r\n"
        f"move /y {_quote(new)} {_quote(current)} >nul 2>&1\r\n"
        "if not errorlevel 1 goto done\r\n"
        "set /a TRIES+=1\r\n"
        "if %TRIES% GEQ 30 goto done\r\n"
        "timeout /t 1 /nobreak >nul\r\n"
        "goto retry\r\n"
        ":done\r\n"
        f"{relaunch_line}\r\n"
        'del "%~f0" >nul 2>&1\r\n'
        "endlocal\r\n"
    )


def swap_script_text_posix(
    *,
    current_exe: Path,
    new_exe: Path,
    pid: int,
    relaunch: bool = True,
    wait_seconds: int = 30,
) -> str:
    relaunch_line = f'nohup {_quote(str(current_exe))} >/dev/null 2>&1 &' if relaunch else ":"
    return (
        "#!/bin/sh\n"
        "set -u\n"
        f'WAIT_MAX={max(1, int(wait_seconds))}\n'
        "WAITED=0\n"
        f'while kill -0 {int(pid)} 2>/dev/null; do\n'
        '  WAITED=$((WAITED + 1))\n'
        '  [ "$WAITED" -ge "$WAIT_MAX" ] && break\n'
        "  sleep 1\n"
        "done\n"
        f"cp -f {_quote(str(new_exe))} {_quote(str(current_exe))} || exit 1\n"
        f"chmod +x {_quote(str(current_exe))} || true\n"
        f"{relaunch_line}\n"
        'rm -f "$0"\n'
    )


@dataclass(frozen=True)
class InstallResult:
    scheduled: bool
    reason: str
    artifact: Path


def install(manifest: Manifest, artifact: Path, *, relaunch: bool = True) -> InstallResult:
    artifact = Path(artifact)
    if not artifact.exists():
        raise UpdateError(f"artefacto descargado inexistente: {artifact}")

    if not getattr(sys, "frozen", False):
        log.info(
            "build de desarrollo: %s verificado, no se intercambia el ejecutable",
            manifest.version,
        )
        return InstallResult(False, "dev_build", artifact)

    current = Path(sys.executable).resolve()
    if not current.exists():
        raise UpdateError(f"ejecutable actual inexistente: {current}")

    root = Path(config.UPDATE_DIR)
    root.mkdir(parents=True, exist_ok=True)
    if sys.platform.startswith("win"):
        script = root / f"swap-{manifest.version}-{os.getpid()}.bat"
        text = swap_script_text(current_exe=current, new_exe=artifact, pid=os.getpid(), relaunch=relaunch)
    else:
        script = root / f"swap-{manifest.version}-{os.getpid()}.sh"
        text = swap_script_text_posix(current_exe=current, new_exe=artifact, pid=os.getpid(), relaunch=relaunch)

    with open(script, "w", encoding="utf-8", newline="") as handle:
        handle.write(text)
        handle.flush()
        os.fsync(handle.fileno())
    if not sys.platform.startswith("win"):
        script.chmod(0o700)

    marker = root / "pending.json"
    marker.write_text(
        json.dumps(
            {
                "version": manifest.version,
                "artifact": str(artifact),
                "script": str(script),
                "target": str(current),
                "pid": os.getpid(),
                "created_at": datetime.now(timezone.utc).isoformat(),
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    flags = 0
    if sys.platform.startswith("win"):
        flags = getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(
            subprocess, "CREATE_NEW_PROCESS_GROUP", 0
        )
        command = ["cmd", "/c", str(script)]
    else:
        command = ["/bin/sh", str(script)]
    subprocess.Popen(  # noqa: S603 - script propio, ruta controlada
        command,
        cwd=str(root),
        close_fds=True,
        creationflags=flags,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        stdin=subprocess.DEVNULL,
    )
    log.info("intercambio programado para %s (pid %s)", manifest.version, os.getpid())
    return InstallResult(True, "scheduled", artifact)


def clear_pending_marker() -> None:
    """Borra el marcador de un intercambio anterior; se llama al arrancar."""
    marker = Path(config.UPDATE_DIR) / "pending.json"
    if not marker.exists():
        return
    try:
        marker.unlink()
        log.info("marcador de actualizacion previa limpiado")
    except OSError as error:  # noqa: BLE001
        log.warning("no pude borrar %s: %s", marker, error)


def check_and_install(*, install_it: bool = True, timeout: float = 15.0) -> dict[str, Any]:
    """Camino completo: consulta, verifica, descarga e instala. Devuelve un resumen serializable."""
    try:
        result = check(timeout=timeout)
    except UpdateError as error:
        log.warning("update: %s", error)
        return {"status": "error", "reason": str(error)}
    if not result.update_available or result.manifest is None:
        return {"status": result.status, "reason": result.reason, "version": None}
    manifest = result.manifest
    try:
        artifact = download(manifest)
        if not install_it:
            return {
                "status": "downloaded",
                "version": manifest.version,
                "artifact": str(artifact),
            }
        installed = install(manifest, artifact)
        return {
            "status": "scheduled" if installed.scheduled else "downloaded",
            "version": manifest.version,
            "reason": installed.reason,
            "artifact": str(artifact),
        }
    except UpdateError as error:
        log.warning("update %s: %s", manifest.version, error)
        return {"status": "error", "version": manifest.version, "reason": str(error)}
