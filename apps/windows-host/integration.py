import base64
import ctypes
import json
import os
import shutil
import subprocess
import sys
import time
import winreg
from urllib.parse import urlsplit
from ctypes import wintypes
from pathlib import Path
from uuid import UUID, uuid4

from PIL import Image, ImageGrab

MOD_ALT_NOREPEAT = 0x0001 | 0x4000
MOD_CTRL_SHIFT_NOREPEAT = 0x0002 | 0x0004 | 0x4000
HOTKEYS = {
    "L": (MOD_ALT_NOREPEAT, 0x4C),
    "T": (MOD_ALT_NOREPEAT, 0x54),
    "CS_L": (MOD_CTRL_SHIFT_NOREPEAT, 0x4C),
    "CS_T": (MOD_CTRL_SHIFT_NOREPEAT, 0x54),
}
SETTINGS_KEY = r"Software\LocalTransfer"
STARTUP_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
APP_NAME = "Local Connect"
CHUNK = 4 * 1024**2
MAX_FILE = 10 * 1024**3


def valid_id(value):
    try:
        return str(UUID(value)) == value
    except (ValueError, TypeError, AttributeError):
        return False


def set_setting(key, name, value):
    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, key) as registry:
        if value is not None:
            winreg.SetValueEx(registry, name, 0, winreg.REG_SZ, value)
        else:
            try:
                winreg.DeleteValue(registry, name)
            except FileNotFoundError:
                pass


def setting(key, name):
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key) as registry:
            return winreg.QueryValueEx(registry, name)[0]
    except FileNotFoundError:
        return None


def clipboard_text():
    user = ctypes.WinDLL("user32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    user.GetClipboardData.argtypes = (wintypes.UINT,)
    user.GetClipboardData.restype = wintypes.HANDLE
    kernel.GlobalLock.argtypes = (wintypes.HANDLE,)
    kernel.GlobalLock.restype = ctypes.c_void_p
    kernel.GlobalUnlock.argtypes = (wintypes.HANDLE,)
    if not user.OpenClipboard(None):
        return None
    try:
        handle = user.GetClipboardData(13)
        if not handle:
            return None
        pointer = kernel.GlobalLock(handle)
        if not pointer:
            return None
        try:
            return ctypes.wstring_at(pointer).strip()
        finally:
            kernel.GlobalUnlock(handle)
    finally:
        user.CloseClipboard()


class DesktopIntegration:
    def __init__(self, runtime, packaged):
        self.runtime = runtime
        self.packaged = packaged
        self.spool = runtime / "outgoing"
        self.spool.mkdir(exist_ok=True)
        self.shortcut = Path(os.environ["APPDATA"]) / "Microsoft/Windows/SendTo/My phone.lnk"
        self.window = None
        self.origin = ""
        self.tray = None
        self.last_received = None
        self.closed = False

    def _json_write(self, item):
        target = self.spool / (item["id"] + ".json")
        partial = target.with_suffix(".writing")
        partial.write_text(json.dumps(item), encoding="utf-8")
        partial.replace(target)

    def _stage(self, paths):
        paths = list(dict.fromkeys(paths))
        batch = str(uuid4()) if len(paths) > 1 else None
        errors = []
        for name in paths:
            path = Path(name)
            try:
                if not path.is_file():
                    raise ValueError("Select a file")
                if path.stat().st_size > MAX_FILE:
                    raise ValueError("File exceeds the 10 GiB limit")
                item = {"id": str(uuid4()), "name": path.name, "created": time.time_ns() // 1_000_000, "batch": batch}
                self._stage_file(item, path)
            except (OSError, ValueError) as error:
                errors.append(f"{path.name}: {error}")
        return errors

    def _stage_file(self, item, source):
        dest = self.spool / (item["id"] + ".data")
        try:
            shutil.copyfile(source, dest)
            item["size"] = dest.stat().st_size
            if item["size"] > MAX_FILE:
                raise ValueError("File exceeds the 10 GiB limit")
            self._json_write(item)
        except Exception:
            dest.unlink(missing_ok=True)
            raise

    def _entries(self, text):
        items = []
        for path in self.spool.glob("*.json"):
            try:
                item = json.loads(path.read_text(encoding="utf-8"))
                if ("body" in item) == text:
                    items.append(item)
            except (OSError, ValueError):
                continue
        return sorted(items, key=lambda item: item["created"])

    def _verify_window(self):
        current = urlsplit(self.window.get_current_url() or '') if self.window else None
        if not current or current.scheme + '://' + current.netloc != self.origin:
            raise PermissionError("Open the local Windows app")

    def queued_files(self):
        self._verify_window()
        return self._entries(False)

    def queued_text(self):
        self._verify_window()
        return self._entries(True)

    def read_chunk(self, id, offset, size):
        self._verify_window()
        if not valid_id(id) or not isinstance(offset, int) or not isinstance(size, int):
            return ""
        if offset < 0 or size < 1 or size > CHUNK:
            return ""
        try:
            with (self.spool / (id + ".data")).open("rb") as stream:
                stream.seek(offset)
                return base64.b64encode(stream.read(size)).decode("ascii")
        except FileNotFoundError:
            return ""

    def remove_queued_text(self, id):
        self._verify_window()
        if valid_id(id):
            (self.spool / (id + ".json")).unlink(missing_ok=True)

    def remove_queued_file(self, id):
        self.remove_queued_text(id)
        if valid_id(id):
            (self.spool / (id + ".data")).unlink(missing_ok=True)

    def stage_browser_chunk(self, id, offset, size, encoded):
        self._verify_window()
        if not valid_id(id) or not isinstance(offset, int) or not isinstance(size, int):
            return False
        if offset < 0 or not 0 <= size <= 512 * 1024 or offset + size > MAX_FILE or len(encoded) > 700_000:
            return False
        block = base64.b64decode(encoded, validate=True)
        if len(block) != size:
            return False
        partial = self.spool / (id + ".browser")
        with partial.open("ab") as stream:
            if stream.tell() != offset:
                return False
            stream.write(block)
        return True

    def stage_browser_file(self, item):
        self._verify_window()
        id, filename, size = item.get("id"), item.get("name"), item.get("size")
        batch, recipient = item.get("batch"), item.get("recipient")
        if (not valid_id(id) or not isinstance(size, int) or not isinstance(filename, str) or not filename
                or len(filename) > 1024 or batch is not None and not valid_id(batch)
                or recipient is not None and not valid_id(recipient)):
            return False
        stage = self.spool / (id + ".browser")
        data = self.spool / (id + ".data")
        if not stage.is_file() or stage.stat().st_size != size or data.exists():
            return False
        stage.rename(data)
        try:
            self._json_write({"id": id, "name": filename, "size": size, "recipient": recipient, "batch": batch,
                              "created": time.time_ns() // 1_000_000})
        except Exception:
            data.unlink(missing_ok=True)
            raise
        return True

    def discard_browser_stage(self, id):
        self._verify_window()
        if valid_id(id):
            (self.spool / (id + ".browser")).unlink(missing_ok=True)

    def desktop_settings(self):
        self._verify_window()
        return {"packaged": self.packaged, "explorer": self.shortcut.is_file(),
                "startup": bool(setting(STARTUP_KEY, APP_NAME)), "hotkey": setting(SETTINGS_KEY, "Hotkey") or ""}

    def configure_desktop(self, option, value):
        self._verify_window()
        if option == "hotkey" and value in {"", *HOTKEYS}:
            set_setting(SETTINGS_KEY, "Hotkey", value or None)
        elif option == "startup" and self.packaged:
            command = subprocess.list2cmdline([sys.executable, "--tray"]) if value else None
            set_setting(STARTUP_KEY, APP_NAME, command)
        elif option == "explorer" and self.packaged:
            if value:
                self.shortcut.parent.mkdir(parents=True, exist_ok=True)
                env = dict(os.environ, LT_SHORTCUT=str(self.shortcut), LT_DESKTOP_EXE=sys.executable)
                command = ("$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:LT_SHORTCUT)\n"
                           "$s.TargetPath=$env:LT_DESKTOP_EXE\n$s.Arguments='--send'\n$s.Save()")
                subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command],
                               env=env, check=True, timeout=15, creationflags=subprocess.CREATE_NO_WINDOW)
            else:
                self.shortcut.unlink(missing_ok=True)
        return self.desktop_settings()

    def _watch_hotkey(self):
        user = ctypes.WinDLL("user32", use_last_error=True)
        message = wintypes.MSG()
        registered = None
        last_check = 0.0
        try:
            while not self.closed:
                now = time.monotonic()
                if now - last_check >= 1:
                    last_check = now
                    desired = setting(SETTINGS_KEY, "Hotkey")
                    if desired != registered:
                        if registered:
                            user.UnregisterHotKey(None, 1)
                        if desired in HOTKEYS:
                            mods, vk = HOTKEYS[desired]
                            registered = desired if user.RegisterHotKey(None, 1, mods, vk) else None
                        else:
                            registered = None
                while user.PeekMessageW(ctypes.byref(message), None, 0x0312, 0x0312, 1):
                    try:
                        self._send_clipboard()
                    except (OSError, ValueError) as error:
                        if self.tray:
                            self.tray.notify(str(error), APP_NAME)
                time.sleep(0.1)
        finally:
            if registered:
                user.UnregisterHotKey(None, 1)

    def _send_clipboard(self):
        content = ImageGrab.grabclipboard()
        if isinstance(content, list):
            errors = self._stage(content)
            if errors:
                raise ValueError(errors[0])
        elif isinstance(content, Image.Image):
            id = str(uuid4())
            dest = self.spool / (id + ".data")
            try:
                content.save(dest, "PNG")
                self._json_write({"id": id, "name": f"Clipboard {time.strftime('%H-%M-%S')}.png",
                                 "created": time.time_ns() // 1_000_000, "size": dest.stat().st_size})
            except Exception:
                dest.unlink(missing_ok=True)
                raise
        elif body := clipboard_text():
            if len(body) > 12000:
                raise ValueError("Clipboard text exceeds 12,000 characters")
            self._json_write({"id": str(uuid4()), "body": body, "created": time.time_ns() // 1_000_000})
        else:
            raise ValueError("Copy a file, screenshot, link, or text first")
        if self.tray:
            self.tray.notify("Clipboard queued for your phone", APP_NAME)

    def notify_arrival(self, id, title):
        self._verify_window()
        if valid_id(id) and self.tray:
            self.last_received = id
            self.tray.notify(str(title), "File received")
            self.tray.update_menu()

    def _open_received(self):
        if self.last_received:
            id = json.dumps(self.last_received)
            self.window.evaluate_js(f"window.dispatchEvent(new CustomEvent('lt:open-message',{{detail:{id}}}))")
