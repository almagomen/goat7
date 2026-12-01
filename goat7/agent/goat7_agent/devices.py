"""Descubrimiento de telefonos por adb y armado del announce."""

from __future__ import annotations

import logging
import os
import shutil
import subprocess
import threading
from dataclasses import dataclass, field
from pathlib import Path

log = logging.getLogger("goat7.devices")

BANK_PACKAGES = {
    "com.bancamiga": "Bancamiga",
    "com.applemoncash": "Lemon",
    "bancaribe.miconexion": "Bancaribe",
    "com.mercadopago.wallet": "Mercado Pago",
    "com.bancodevenezuela.bdvdigital": "BDV",
    "com.mercantilbanco.mercantilmovil": "Mercantil",
    "com.banesco.samfbancamovilunificada": "Banesco",
}

BLUESTACKS_PORTS = (5555, 5556, 5565, 5575, 5585, 5595, 5554, 62001, 62025)

EMULATOR_HINTS = ("generic", "sdk", "emulator", "virtualbox", "bluestacks", "vbox", "qemu")


def find_adb() -> str | None:
    override = os.environ.get("SILVER_ADB") or os.environ.get("ADB")
    if override and Path(override).exists():
        return override
    found = shutil.which("adb")
    if found:
        return found
    candidates = [
        Path(os.environ.get("LOCALAPPDATA", "")) / "Android" / "Sdk" / "platform-tools" / "adb.exe",
        Path(os.environ.get("ANDROID_HOME", "")) / "platform-tools" / "adb.exe",
        Path("C:/Program Files/BlueStacks_nxt/HD-Adb.exe"),
        Path("C:/Program Files (x86)/BlueStacks_nxt/HD-Adb.exe"),
    ]
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    return None


CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if os.name == "nt" else 0


def run_adb(adb: str, args: list[str], timeout: float = 12.0) -> tuple[int, str]:
    try:
        completed = subprocess.run(
            [adb, *args],
            capture_output=True,
            text=True,
            timeout=timeout,
            encoding="utf-8",
            errors="replace",
            creationflags=CREATE_NO_WINDOW,
        )
        return completed.returncode, (completed.stdout or "") + (completed.stderr or "")
    except (OSError, subprocess.TimeoutExpired) as error:
        return 1, str(error)


def bluestacks_conf_paths() -> list[Path]:
    paths: list[Path] = []
    program_data = os.environ.get("ProgramData") or os.environ.get("PROGRAMDATA")
    if program_data:
        base = Path(program_data)
        paths.extend(
            [
                base / "BlueStacks_nxt" / "bluestacks.conf",
                base / "BlueStacks" / "bluestacks.conf",
            ]
        )
    local = os.environ.get("LOCALAPPDATA")
    if local:
        paths.append(Path(local) / "BlueStacks_nxt" / "bluestacks.conf")
    return paths


def bluestacks_conf_ports() -> list[int]:
    """Puertos adb declarados en bluestacks.conf (instancias multiples)."""
    ports: list[int] = []
    for path in bluestacks_conf_paths():
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for line in text.splitlines():
            if "adb_port" not in line:
                continue
            _, _, raw = line.partition("=")
            value = raw.strip().strip('"').strip("'")
            if value.isdigit():
                port = int(value)
                if 1 <= port <= 65535 and port not in ports:
                    ports.append(port)
    return ports


@dataclass
class DeviceInfo:
    fingerprint: str
    serial: str
    label: str
    device_type: str
    online: bool = True
    packages: set[str] = field(default_factory=set)

    def to_announce(self) -> dict:
        return {
            "fingerprint": self.fingerprint,
            "online": self.online,
            "packages": sorted(self.packages),
            "serial": self.serial,
            "label": self.label,
            "deviceType": self.device_type,
        }


def device_type_of(serial: str, props: dict[str, str]) -> str:
    haystack = " ".join(
        [
            serial,
            props.get("ro.kernel.qemu", ""),
            props.get("ro.hardware", ""),
            props.get("ro.product.manufacturer", ""),
            props.get("ro.build.fingerprint", ""),
            props.get("ro.product.model", ""),
        ]
    ).lower()
    return "EMULATOR" if any(hint in haystack for hint in EMULATOR_HINTS) else "PHYSICAL"


def getprop(adb: str, serial: str, prop: str) -> str:
    code, out = run_adb(adb, ["-s", serial, "shell", "getprop", prop], timeout=6)
    return out.strip() if code == 0 else ""


class DeviceScanner:
    def __init__(self, extra_packages: set[str] | None = None) -> None:
        self._extra = set(extra_packages or set())
        self._lock = threading.Lock()
        self._scanning = False
        self._pending = False
        self._last: list[DeviceInfo] = []

    def set_packages(self, packages: set[str]) -> None:
        with self._lock:
            self._extra = set(packages or set())

    @property
    def known(self) -> list[DeviceInfo]:
        with self._lock:
            return list(self._last)

    def find(self, fingerprint: str) -> DeviceInfo | None:
        for device in self.known:
            if device.fingerprint == fingerprint:
                return device
        return None

    def scan(self) -> list[DeviceInfo]:
        with self._lock:
            if self._scanning:
                self._pending = True
                return list(self._last)
            self._scanning = True
        try:
            devices = self._scan_once()
            with self._lock:
                self._last = devices
            return devices
        finally:
            with self._lock:
                self._scanning = False
                pending = self._pending
                self._pending = False
            if pending:
                self.scan()

    @staticmethod
    def _serials(adb: str) -> tuple[int, list[str], str]:
        code, out = run_adb(adb, ["devices"], timeout=8)
        serials: list[str] = []
        if code == 0:
            for line in out.splitlines()[1:]:
                parts = line.split()
                if len(parts) >= 2 and parts[1] == "device":
                    serials.append(parts[0])
        return code, serials, out

    def _scan_once(self) -> list[DeviceInfo]:
        adb = find_adb()
        if not adb:
            log.warning("adb no encontrado")
            return []
        code, serials, out = self._serials(adb)
        if code != 0:
            log.warning("adb devices fallo: %s", out.strip())
            return []
        if not serials:
            for port in BLUESTACKS_PORTS:
                run_adb(adb, ["connect", f"127.0.0.1:{port}"], timeout=4)
            for port in bluestacks_conf_ports():
                if port not in BLUESTACKS_PORTS:
                    run_adb(adb, ["connect", f"127.0.0.1:{port}"], timeout=4)
            _, serials, _ = self._serials(adb)
        result: list[DeviceInfo] = []
        allowed = set(BANK_PACKAGES) | self._extra
        for serial in serials:
            info = self._inspect(adb, serial, allowed)
            if info:
                result.append(info)
        return result

    def _inspect(self, adb: str, serial: str, allowed: set[str]) -> DeviceInfo | None:
        code, out = run_adb(adb, ["-s", serial, "shell", "echo", "ok"], timeout=5)
        if code != 0 or "ok" not in out.lower():
            return None
        code, out = run_adb(adb, ["-s", serial, "shell", "settings", "get", "secure", "android_id"], timeout=6)
        fingerprint = out.strip() if code == 0 else ""
        if not fingerprint or fingerprint == "null":
            log.info("serial %s sin android_id: no se anuncia", serial)
            return None
        props = {
            "ro.product.model": getprop(adb, serial, "ro.product.model"),
            "ro.product.manufacturer": getprop(adb, serial, "ro.product.manufacturer"),
            "ro.kernel.qemu": getprop(adb, serial, "ro.kernel.qemu"),
            "ro.hardware": getprop(adb, serial, "ro.hardware"),
            "ro.build.fingerprint": getprop(adb, serial, "ro.build.fingerprint"),
        }
        label = props["ro.product.model"] or serial
        code, out = run_adb(adb, ["-s", serial, "shell", "pm", "list", "packages"], timeout=12)
        packages: set[str] = set()
        if code == 0:
            for line in out.splitlines():
                if line.startswith("package:"):
                    name = line[len("package:"):].strip()
                    if name in allowed:
                        packages.add(name)
        return DeviceInfo(
            fingerprint=fingerprint,
            serial=serial,
            label=label,
            device_type=device_type_of(serial, props),
            online=True,
            packages=packages,
        )


def is_phone_error(message: str) -> bool:
    text = (message or "").lower()
    return any(
        token in text
        for token in ("not found", "offline", "device offline", "no devices", "closed", "connect")
    )


def recon_target(activo: str | None, devs: list[DeviceInfo], serial_actual: str | None = None):
    """En qué teléfono debe grabar «Nuevo banco». Devuelve `(serial, motivo_del_rechazo)`.

    El recon produce el blueprint con el que después se escribe el adapter del banco, así que
    grabarlo en «el que haya» termina en selectores del teléfono equivocado. Con varios conectados y
    sin elegir, se pide que elija en vez de adivinar. Con ninguno anunciado se cae al conectado por
    ADB: un aparato sin `android_id` no recibe pagos pero sí sirve para grabar un banco a mano.
    """
    if activo:
        for dev in devs:
            if dev.fingerprint == activo:
                return (dev.serial, None)
        return (None, "El teléfono que elegiste arriba no está conectado.")
    if len(devs) == 1:
        return (devs[0].serial, None)
    if len(devs) > 1:
        return (None, "Hay más de un teléfono conectado: elegí arriba en cuál querés grabar.")
    if serial_actual:
        return (serial_actual, None)
    return (None, "No hay ningún teléfono conectado: conectá uno o abrí el emulador.")
