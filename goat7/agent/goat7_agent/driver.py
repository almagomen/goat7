"""Driver Android sobre uiautomator2. Metodos = primitivas; args = kwargs."""

from __future__ import annotations

import base64
import io
import logging
import re
import time
import xml.etree.ElementTree as ET
from typing import Any

import uiautomator2 as u2
from PIL import Image

log = logging.getLogger("goat7.driver")

_BOUNDS_RE = re.compile(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]")

DRIVER_OPS = {
    "tap",
    "back",
    "exists",
    "get_text",
    "stop_app",
    "tap_desc",
    "tap_text",
    "start_app",
    "tap_xpath",
    "type_text",
    "wait_gone",
    "wait_text",
    "tap_center",
    "exists_desc",
    "tap_id_text",
    "get_edittext",
    "screen_texts",
    "tap_edittext",
    "tap_fraction",
    "wait_package",
    "scroll_to_end",
    "set_clipboard",
    "type_edittext",
    "count_edittext",
    "scroll_to_desc",
    "scroll_to_text",
    "tap_child_desc",
    "tap_corner_fab",
    "current_package",
    "tap_center_text",
    "get_edittext_hint",
    "exists_desc_prefix",
    "type_edittext_hint",
    "select_spinner_option",
    "tap_topleft_clickable",
    "hide_keyboard_if_shown",
    "tap_topright_clickable",
}


class ElementNotFound(RuntimeError):
    pass


class DeviceDriver:
    OPS = DRIVER_OPS
    CAPTURE_FORMAT = "xml"
    capture_format = "xml"
    app_package = ""

    def __init__(self, serial: str) -> None:
        self.serial = serial
        self.d = u2.connect(serial)
        self.d.settings["wait_timeout"] = 10.0

    # -- basicos ---------------------------------------------------------

    def current_package(self) -> str:
        try:
            return str(self.d.app_current().get("package") or "")
        except Exception:  # noqa: BLE001
            return ""

    def app_current(self) -> dict[str, Any]:
        try:
            return dict(self.d.app_current() or {})
        except Exception:  # noqa: BLE001
            return {}

    def app_info(self, package: str) -> dict[str, Any]:
        try:
            return dict(self.d.app_info(package) or {})
        except Exception:  # noqa: BLE001
            return {}

    def start_app(self, package: str, timeout: float = 20.0) -> bool:
        try:
            self.d.app_start(package)
        except Exception:  # noqa: BLE001
            self.d.shell(["monkey", "-p", package, "-c", "android.intent.category.LAUNCHER", "1"])
        return self.wait_package(package, timeout)

    def wait_package(self, package: str, timeout: float = 10.0) -> bool:
        deadline = time.monotonic() + max(0.0, timeout)
        while True:
            if self.current_package() == package:
                return True
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.25)

    def _el(self, timeout: float = 10.0, **selector: Any) -> Any:
        element = self.d(**selector)
        if timeout <= 0:
            return element if element.exists else None
        return element if element.exists(timeout=timeout) else None

    def _need(self, timeout: float = 10.0, **selector: Any) -> Any:
        element = self._el(timeout, **selector)
        if element is None:
            raise ElementNotFound(f"no aparece: {selector}")
        return element

    def exists(self, resource_id: str, timeout: float = 0) -> bool:
        return self._el(timeout, resourceId=resource_id) is not None

    def tap(self, resource_id: str, timeout: float = 10) -> bool:
        element = self._need(timeout, resourceId=resource_id)
        element.click()
        return True

    def tap_id_text(self, resource_id: str, text: str, timeout: float = 10) -> bool:
        element = self._need(timeout, resourceId=resource_id, text=text)
        element.click()
        return True

    def tap_text(self, text: str, timeout: float = 10) -> bool:
        element = self._need(timeout, text=text)
        element.click()
        return True

    def tap_desc(self, content_desc: str, timeout: float = 10) -> bool:
        element = self._need(timeout, description=content_desc)
        element.click()
        return True

    def exists_desc(self, content_desc: str, timeout: float = 0) -> bool:
        return self._el(timeout, description=content_desc) is not None

    def exists_desc_prefix(self, content_desc: str, timeout: float = 0) -> bool:
        xpath = f"//*[starts-with(@content-desc, {_xpath_str(content_desc)})]"
        return bool(self.d.xpath(xpath).wait(timeout=max(0.1, timeout)))

    def tap_child_desc(self, parent_id: str, content_desc: str, timeout: float = 10) -> bool:
        parent = self._need(timeout, resourceId=parent_id)
        child = parent.child(description=content_desc)
        if not child.exists(timeout=max(0.1, timeout)):
            raise ElementNotFound(f"{parent_id} sin hijo {content_desc}")
        child.click()
        return True

    def tap_xpath(self, xpath: str, timeout: float = 10) -> bool:
        selector = self.d.xpath(xpath)
        if not selector.wait(timeout=max(0.1, timeout)):
            raise ElementNotFound(f"xpath: {xpath}")
        selector.click()
        return True

    def exists_xpath(self, xpath: str, timeout: float = 0) -> bool:
        return bool(self.d.xpath(xpath).wait(timeout=max(0.1, timeout)))

    def tap_center(self, resource_id: str, instance: int = 0, timeout: float = 10) -> bool:
        element = self._need(timeout, resourceId=resource_id)
        nodes = element if isinstance(element, list) else [element]
        if instance >= len(nodes):
            raise ElementNotFound(f"{resource_id}[{instance}]")
        nodes[instance].click()
        return True

    def tap_center_text(self, resource_id: str, text: str, timeout: float = 10) -> bool:
        element = self._need(timeout, resourceId=resource_id, text=text)
        element.click()
        return True

    def set_clipboard(self, text: str) -> bool:
        self.d.clipboard = text
        return True

    def scroll_to_text(self, text: str) -> bool:
        selector = self.d(scrollable=True).scroll.to(text=text)
        return bool(selector)

    def scroll_to_desc(self, content_desc: str, max_swipes: int = 10) -> bool:
        for _ in range(max(1, int(max_swipes))):
            if self.exists_desc(content_desc, 0.2):
                return True
            self._swipe_up()
        return self.exists_desc(content_desc, 0.2)

    def scroll_to_end(self, max_swipes: int = 10) -> bool:
        previous = ""
        for _ in range(max(1, int(max_swipes))):
            current = self.dump_xml()
            if current == previous:
                return True
            previous = current
            self._swipe_up()
        return False

    def _swipe_up(self) -> None:
        width, height = self.d.window_size()
        self.d.swipe(width * 0.5, height * 0.75, width * 0.5, height * 0.3, 0.25)

    def select_spinner_option(self, resource_id: str, option_text: str, timeout: float = 10) -> bool:
        self.tap(resource_id, timeout)
        time.sleep(0.4)
        if self.exists_desc(option_text, 0.5):
            return self.tap_desc(option_text, timeout)
        if self._el(0.5, text=option_text) is not None:
            return self.tap_text(option_text, timeout)
        if self._el(0.5, textContains=option_text) is not None:
            self.d(textContains=option_text).click()
            return True
        raise ElementNotFound(f"opcion de spinner: {option_text}")

    # -- edittext --------------------------------------------------------

    def _edittexts(self) -> list[Any]:
        return list(self.d(className="android.widget.EditText"))

    def count_edittext(self) -> int:
        return len(self._edittexts())

    def _edittext(self, index: int, timeout: float = 10) -> Any:
        deadline = time.monotonic() + max(0.0, timeout)
        while True:
            nodes = self._edittexts()
            if index < len(nodes):
                return nodes[index]
            if time.monotonic() >= deadline:
                raise ElementNotFound(f"EditText[{index}]")
            time.sleep(0.2)

    def tap_edittext(self, index: int = 0, timeout: float = 10) -> bool:
        self._edittext(index, timeout).click()
        return True

    def get_edittext(self, index: int = 0, timeout: float = 10) -> str:
        return str(self._edittext(index, timeout).get_text() or "")

    def type_edittext(self, index: int = 0, text: str = "", timeout: float = 10, focus: bool = False) -> bool:
        element = self._edittext(index, timeout)
        if focus:
            element.click()
        element.clear_text()
        element.set_text(text)
        return True

    def _edittext_hints(self) -> list[str]:
        """Hints de los EditText. `UiObject2.info` de uiautomator2 3.x no siempre los trae:
        si vienen vacios, se leen del dump XML (mismo orden de arbol)."""
        hints: list[str] = []
        for node in self._edittexts():
            hints.append(str((node.info or {}).get("hint") or ""))
        if any(hints):
            return hints
        try:
            root = ET.fromstring(self.dump_xml())
        except ET.ParseError:
            return hints
        return [
            node.get("hint") or ""
            for node in root.iter("node")
            if node.get("class") == "android.widget.EditText"
        ]

    def _edittext_by_hint(self, hint: str, timeout: float = 10) -> tuple[Any, int]:
        deadline = time.monotonic() + max(0.0, timeout)
        while True:
            nodes = self._edittexts()
            hints = self._edittext_hints()
            for index, node in enumerate(nodes):
                value = hints[index] if index < len(hints) else ""
                if hint.lower() in str(value).lower():
                    return node, index
            if time.monotonic() >= deadline:
                raise ElementNotFound(f"EditText hint: {hint}")
            time.sleep(0.2)

    def get_edittext_hint(self, hint: str, timeout: float = 10) -> str:
        element, _ = self._edittext_by_hint(hint, timeout)
        return str(element.get_text() or "")

    def exists_edittext_hint(self, hint: str, timeout: float = 0) -> bool:
        try:
            self._edittext_by_hint(hint, timeout)
            return True
        except ElementNotFound:
            return False

    def type_edittext_hint(self, hint: str, text: str = "", timeout: float = 10, focus: bool = False) -> bool:
        element, _ = self._edittext_by_hint(hint, timeout)
        if focus:
            element.click()
        element.clear_text()
        element.set_text(text)
        return True

    def hide_keyboard_if_shown(self) -> bool:
        focused = self.d(focused=True)
        if focused.exists:
            self.d.press("back")
            time.sleep(0.2)
            return True
        return False

    def type_text(self, resource_id: str, text: str = "", timeout: float = 10, focus: bool = False) -> bool:
        element = self._need(timeout, resourceId=resource_id)
        if focus:
            element.click()
        element.clear_text()
        element.set_text(text)
        return True

    # -- pantalla --------------------------------------------------------

    def get_text(self, resource_id: str, timeout: float = 10) -> str:
        return str(self._need(timeout, resourceId=resource_id).get_text() or "")

    def wait_text(self, text: str, timeout: float = 10) -> bool:
        return self._el(timeout, text=text) is not None

    def wait_gone(self, resource_id: str, timeout: float = 10) -> bool:
        deadline = time.monotonic() + max(0.0, timeout)
        while True:
            if not self.exists(resource_id, 0):
                return True
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.2)

    def dump_xml(self) -> str:
        try:
            return str(self.d.dump_hierarchy())
        except Exception as error:  # noqa: BLE001
            log.warning("dump fallo: %s", error)
            return ""

    def dump(self) -> str:
        return self.dump_xml()

    def screen_texts(self) -> list[str]:
        out: list[str] = []
        for node in _nodes(self.dump_xml()):
            value = node.get("text")
            if value and value not in out:
                out.append(value)
        return out

    def screen_descs(self) -> list[str]:
        out: list[str] = []
        for node in _nodes(self.dump_xml()):
            value = node.get("content-desc")
            if value and value not in out:
                out.append(value)
        return out

    def screenshot(self, path: str | None = None) -> bytes:
        image = self.d.screenshot()
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        data = buffer.getvalue()
        if path:
            with open(path, "wb") as handle:
                handle.write(data)
        return data

    def screenshot_b64(self) -> str:
        return base64.b64encode(self.screenshot()).decode("ascii")

    def screen_on(self) -> bool:
        self.d.shell(["input", "keyevent", "KEYCODE_WAKEUP"])
        return True

    def back(self) -> bool:
        self.d.press("back")
        return True

    def stop_app(self, package: str) -> bool:
        self.d.app_stop(package)
        return True

    # -- coordenadas -----------------------------------------------------

    def tap_fraction(self, fx: float, fy: float) -> bool:
        width, height = self.d.window_size()
        self.d.click(int(width * float(fx)), int(height * float(fy)))
        return True

    def _clickable_corner(self, corner: str, timeout: float = 2.0) -> bool:
        width, height = self.d.window_size()
        deadline = time.monotonic() + max(0.1, timeout)
        while True:
            best: tuple[float, dict[str, str]] | None = None
            for node in _nodes(self.dump_xml()):
                if node.get("clickable") != "true":
                    continue
                bounds = _BOUNDS_RE.search(node.get("bounds") or "")
                if not bounds:
                    continue
                left, top, right, bottom = (int(part) for part in bounds.groups())
                cx, cy = (left + right) / 2, (top + bottom) / 2
                if corner == "topright":
                    score = (width - cx) + cy
                elif corner == "bottomright":
                    score = (width - cx) + (height - cy)
                else:
                    score = cx + cy
                if best is None or score < best[0]:
                    best = (score, node)
            if best is not None:
                node = best[1]
                bounds = _BOUNDS_RE.search(node.get("bounds") or "")
                if bounds:
                    left, top, right, bottom = (int(part) for part in bounds.groups())
                    self.d.click((left + right) // 2, (top + bottom) // 2)
                    return True
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.2)

    def tap_topright_clickable(self, timeout: float = 2.0) -> bool:
        return self._clickable_corner("topright", timeout)

    def tap_topleft_clickable(self, timeout: float = 2.0) -> bool:
        return self._clickable_corner("topleft", timeout)

    def tap_corner_fab(self, timeout: float = 2.0) -> bool:
        return self._clickable_corner("bottomright", timeout)

    def swipe_confirm(self, handle_id: str, track_id: str, timeout: float = 10) -> bool:
        handle = self._need(timeout, resourceId=handle_id)
        track = self._need(timeout, resourceId=track_id)
        handle_info = handle.info or {}
        track_info = track.info or {}
        hb = handle_info.get("bounds") or {}
        tb = track_info.get("bounds") or {}
        sx = (hb.get("left", 0) + hb.get("right", 0)) // 2
        sy = (hb.get("top", 0) + hb.get("bottom", 0)) // 2
        ex = tb.get("right", sx + 200) - 10
        self.d.swipe(sx, sy, ex, sy, 0.4)
        return True


def _nodes(xml: str) -> list[dict[str, str]]:
    if not xml:
        return []
    try:
        root = ET.fromstring(xml)
    except ET.ParseError:
        return []
    return [node.attrib for node in root.iter("node")]


def _xpath_str(value: str) -> str:
    if '"' not in value:
        return f'"{value}"'
    if "'" not in value:
        return f"'{value}'"
    parts = value.split('"')
    return "concat(" + ", '\"', ".join(f'"{part}"' for part in parts) + ")"
