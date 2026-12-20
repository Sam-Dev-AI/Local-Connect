import ctypes
import os
import secrets
import subprocess
import sys
import threading
import time
from pathlib import Path

from PIL import Image
import pystray
import webview


def resolve_root() -> Path:
    if getattr(sys, "frozen", False):
        exe_dir = Path(sys.executable).resolve().parent
        marker = Path(os.environ["LOCALAPPDATA"]) / "LocalTransfer" / "project-root.txt"
        for candidate in (exe_dir, exe_dir.parent, exe_dir.parent.parent):
            if (candidate / "apps" / "windows-host" / "host.py").is_file():
                try:
                    marker.parent.mkdir(parents=True, exist_ok=True)
                    marker.write_text(str(candidate), encoding="utf-8")
                except OSError:
                    pass
                return candidate
        if marker.is_file():
            saved = Path(marker.read_text(encoding="utf-8").strip())
            if (saved / "apps" / "windows-host" / "host.py").is_file():
                return saved
        raise RuntimeError("Place Local Connect.exe in the Local Connect project folder once so it can locate the app.")
    return Path(__file__).resolve().parents[2]


ROOT = resolve_root()
sys.path.insert(0, str(ROOT / "apps" / "windows-host"))
sys.path.insert(0, str(ROOT / "apps" / "server" / "src"))

import host as lt_host  # noqa: E402
from integration import DesktopIntegration
from local_transfer.infrastructure import tailscale


LOADING_HTML = """<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Local Connect</title>
<style>
  body { margin:0; height:100vh; display:grid; place-items:center; background:#f7f6f1;
         color:#242d27; font-family:"Segoe UI",system-ui,sans-serif; }
  .box { text-align:center; }
  h1 { margin:0 0 6px; font-size:18px; }
  p { margin:0; font-size:13px; color:#5d685f; }
</style></head>
<body><div class="box"><h1>Local Connect</h1><p>Starting local host...</p></div></body></html>
"""


def find_icon_path() -> Path:
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        bundled = Path(sys._MEIPASS) / "icon-192.png"
        if bundled.is_file():
            return bundled
    return ROOT / "apps" / "web" / "public" / "icon-192.png"


def ensure_host_running(runtime: Path) -> str:
    address = lt_host.local_ip()
    origin = f"https://{address}:{lt_host.WEB_PORT}"
    if not lt_host.ready(origin, runtime):
        scripts_dir = ROOT / "apps" / "server" / ".venv" / "Scripts"
        python_exe = scripts_dir / "pythonw.exe"
        if not python_exe.is_file():
            python_exe = scripts_dir / "python.exe"
        host_script = ROOT / "apps" / "windows-host" / "host.py"
        library = lt_host.library_path(runtime, None)
        child = subprocess.Popen(
            [str(python_exe), str(host_script), "--child", "--runtime", str(runtime),
             "--bind", address, "--library", str(library)],
            cwd=str(ROOT),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=lt_host.NO_WINDOW,
            startupinfo=lt_host.hidden_startupinfo(),
        )
        deadline = time.monotonic() + 35
        while not lt_host.ready(origin, runtime):
            if time.monotonic() > deadline or child.poll() is not None:
                raise RuntimeError(f"Host did not start. Check {runtime / 'host.log'}.")
            time.sleep(0.15)
    ticket = secrets.token_urlsafe(32)
    staging = runtime / (".owner-" + secrets.token_hex(4))
    staging.write_text(ticket, encoding="ascii")
    staging.replace(runtime / "owner-ticket")
    return f"{origin}/#owner={ticket}"


def main():
    runtime = lt_host.DEFAULT_RUNTIME.resolve()
    runtime.mkdir(parents=True, exist_ok=True)
    packaged = bool(getattr(sys, "frozen", False))
    bridge = DesktopIntegration(runtime, packaged)
    mode, *paths = sys.argv[1:] or [""]
    if mode == "--send":
        errors = bridge._stage(paths)
        if errors:
            ctypes.windll.user32.MessageBoxW(None, "\n".join(errors), "Local Connect", 0x30)
        if errors and len(errors) == len(paths):
            return
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    user = ctypes.WinDLL("user32", use_last_error=True)
    kernel.CreateMutexW.argtypes = (ctypes.c_void_p, ctypes.c_bool, ctypes.c_wchar_p)
    kernel.CreateMutexW.restype = ctypes.c_void_p
    kernel.CreateEventW.argtypes = (ctypes.c_void_p, ctypes.c_bool, ctypes.c_bool, ctypes.c_wchar_p)
    kernel.CreateEventW.restype = ctypes.c_void_p
    kernel.OpenEventW.argtypes = (ctypes.c_uint32, ctypes.c_bool, ctypes.c_wchar_p)
    kernel.OpenEventW.restype = ctypes.c_void_p
    kernel.SetEvent.argtypes = (ctypes.c_void_p,)
    kernel.SetEvent.restype = ctypes.c_bool
    kernel.WaitForSingleObject.argtypes = (ctypes.c_void_p, ctypes.c_uint32)
    kernel.WaitForSingleObject.restype = ctypes.c_uint32
    kernel.CloseHandle.argtypes = (ctypes.c_void_p,)
    kernel.CloseHandle.restype = ctypes.c_bool
    user.AllowSetForegroundWindow.argtypes = (ctypes.c_uint32,)
    user.AllowSetForegroundWindow.restype = ctypes.c_bool
    user.FindWindowW.argtypes = (ctypes.c_wchar_p, ctypes.c_wchar_p)
    user.FindWindowW.restype = ctypes.c_void_p
    user.ShowWindow.argtypes = (ctypes.c_void_p, ctypes.c_int)
    user.ShowWindow.restype = ctypes.c_bool
    user.SetForegroundWindow.argtypes = (ctypes.c_void_p,)
    user.SetForegroundWindow.restype = ctypes.c_bool
    user.BringWindowToTop.argtypes = (ctypes.c_void_p,)
    user.BringWindowToTop.restype = ctypes.c_bool

    show_event_name = "Local\\LocalTransferDesktopShow"
    handle = kernel.CreateMutexW(None, False, "Local\\LocalTransferDesktop")
    if not handle or ctypes.get_last_error() == 183:
        if mode not in {'--send', '--tray'}:
            # Allow the running instance to take foreground focus and wake it from the tray.
            user.AllowSetForegroundWindow(0xFFFFFFFF)
            existing = kernel.OpenEventW(0x0002, False, show_event_name)  # EVENT_MODIFY_STATE
            if existing:
                try:
                    kernel.SetEvent(existing)
                finally:
                    kernel.CloseHandle(existing)
        if handle:
            kernel.CloseHandle(handle)
        return
    show_event = kernel.CreateEventW(None, False, False, show_event_name)
    quitting = False
    tray_icon = None

    webview.settings["IGNORE_SSL_ERRORS"] = True
    window = webview.create_window(
        "Local Connect",
        html=LOADING_HTML,
        width=1120,
        height=760,
        min_size=(420, 600),
        hidden=mode in {'--send', '--tray'},
    )

    bridge.window = window
    # pywebview recursively inspects public attributes of js_api objects.
    window.expose(
        bridge.desktop_settings, bridge.configure_desktop, bridge.notify_arrival,
        bridge.queued_files, bridge.queued_text, bridge.read_chunk,
        bridge.remove_queued_file, bridge.remove_queued_text,
        bridge.stage_browser_chunk, bridge.stage_browser_file, bridge.discard_browser_stage,
    )

    def on_closing():
        if quitting:
            return True
        window.hide()
        return False

    window.events.closing += on_closing

    def show_window(icon=None, item=None):
        try:
            window.show()
        except Exception:
            pass
        try:
            window.restore()
        except Exception:
            pass
        try:
            hwnd = user.FindWindowW(None, "Local Connect")
            if hwnd:
                user.ShowWindow(hwnd, 9)  # SW_RESTORE
                user.BringWindowToTop(hwnd)
                user.SetForegroundWindow(hwnd)
        except Exception:
            pass

    def watch_show_event():
        if not show_event:
            return
        while not quitting:
            result = kernel.WaitForSingleObject(show_event, 250)
            if result == 0 and not quitting:  # WAIT_OBJECT_0
                show_window()

    def quit_app(icon=None, item=None):
        nonlocal quitting
        quitting = True
        bridge.closed = True
        if show_event:
            try:
                kernel.SetEvent(show_event)
            except Exception:
                pass
        try:
            (runtime / "stop-host").touch()
        except OSError:
            pass
        if tray_icon is not None:
            tray_icon.stop()
        window.destroy()

    def show_received(icon=None, item=None):
        show_window()
        bridge._open_received()

    def send_clipboard(icon=None, item=None):
        try:
            bridge._send_clipboard()
        except (OSError, ValueError) as error:
            tray_icon.notify(str(error), 'Local Connect')

    class TransferTray(pystray.Icon):
        def _on_notify(self, wparam, lparam):
            if lparam == 0x0405 and bridge.last_received:
                show_received()
            else:
                super()._on_notify(wparam, lparam)

    def start_tray():
        nonlocal tray_icon
        image = Image.open(find_icon_path())
        menu = pystray.Menu(
            pystray.MenuItem("Open Local Connect", show_window, default=True),
            pystray.MenuItem("Open latest received file", show_received, enabled=lambda _: bool(bridge.last_received)),
            pystray.MenuItem("Send clipboard", send_clipboard),
            pystray.MenuItem("Quit Local Connect", quit_app),
        )
        tray_icon = TransferTray("LocalTransfer", image, "Local Connect", menu)
        bridge.tray = tray_icon
        tray_icon.run()

    def boot_host():
        previous_address = None
        last_ts_sync = 0.0
        last_ts_remote = None
        while not quitting:
            try:
                address = lt_host.local_ip()
                lan_origin = f"https://{address}:{lt_host.WEB_PORT}"
                ip_changed = address != previous_address
                if ip_changed:
                    if previous_address is not None:
                        (runtime / 'stop-host').touch()
                        marker = runtime / 'stop-host'
                        deadline = time.monotonic() + 12
                        while marker.exists() and time.monotonic() < deadline:
                            time.sleep(.2)
                        if marker.exists():
                            marker.unlink(missing_ok=True)
                    if boot_address():
                        previous_address = address
                now = time.monotonic()
                if previous_address is not None and (ip_changed or now - last_ts_sync >= 20.0):
                    last_ts_sync = now
                    ts_status = tailscale.ensure_background_serve(lt_host.API_PORT)
                    remote = ts_status.get("remote_origin") if ts_status.get("serve_active") else None
                    if ip_changed or remote != last_ts_remote:
                        lt_host.write_routes_file(runtime, lan_origin, ts_status)
                        last_ts_remote = remote
            except OSError:
                pass
            time.sleep(3)

    def boot_address():
        try:
            url = ensure_host_running(runtime)
            bridge.origin = url.split('/#', 1)[0]
            window.load_url(url)
            return True
        except Exception as error:
            escaped = str(error).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            window.load_html(
                f"<html><body style='font-family:Segoe UI,sans-serif;padding:32px;background:#f7f6f1;color:#242d27'>"
                f"<h2>Could not start Local Connect</h2><p>{escaped}</p></body></html>"
            )

    threading.Thread(target=start_tray, daemon=True).start()
    threading.Thread(target=boot_host, daemon=True).start()
    threading.Thread(target=bridge._watch_hotkey, daemon=True).start()
    threading.Thread(target=watch_show_event, daemon=True).start()
    try:
        webview.start(gui="edgechromium")
    finally:
        quitting = True
        if show_event:
            kernel.CloseHandle(show_event)
        kernel.CloseHandle(handle)


if __name__ == "__main__":
    main()
