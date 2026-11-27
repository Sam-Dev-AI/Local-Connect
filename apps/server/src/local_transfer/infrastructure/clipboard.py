import ctypes
import shutil
import struct
import tempfile
from ctypes import wintypes


def copy_file(source, name, directory):
    directory.mkdir(parents=True, exist_ok=True)
    from pathlib import Path
    export = Path(tempfile.mkdtemp(dir=directory)) / name
    shutil.copyfile(source, export)
    payload = struct.pack("<IiiII", 20, 0, 0, 0, 1) + (str(export) + "\0\0").encode("utf-16-le")
    user = ctypes.WinDLL("user32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
    kernel.GlobalAlloc.restype = ctypes.c_void_p
    kernel.GlobalFree.argtypes = [ctypes.c_void_p]
    kernel.GlobalLock.argtypes = [ctypes.c_void_p]
    kernel.GlobalLock.restype = ctypes.c_void_p
    kernel.GlobalUnlock.argtypes = [ctypes.c_void_p]
    user.OpenClipboard.argtypes = [wintypes.HWND]
    user.SetClipboardData.argtypes = [wintypes.UINT, ctypes.c_void_p]
    user.SetClipboardData.restype = ctypes.c_void_p
    user.CreateWindowExW.argtypes = [wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
                                      ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                      wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, ctypes.c_void_p]
    user.CreateWindowExW.restype = wintypes.HWND
    user.DestroyWindow.argtypes = [wintypes.HWND]
    window = user.CreateWindowExW(0, "STATIC", "Local Transfer", 0, 0, 0, 0, 0, None, None, None, None)
    if not window:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if not user.OpenClipboard(window):
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            if not user.EmptyClipboard():
                raise ctypes.WinError(ctypes.get_last_error())
            handle = kernel.GlobalAlloc(2, len(payload))
            if not handle:
                raise ctypes.WinError(ctypes.get_last_error())
            address = kernel.GlobalLock(handle)
            if not address:
                kernel.GlobalFree(handle)
                raise ctypes.WinError(ctypes.get_last_error())
            ctypes.memmove(address, payload, len(payload))
            kernel.GlobalUnlock(handle)
            if not user.SetClipboardData(15, handle):  # CF_HDROP
                kernel.GlobalFree(handle)
                raise ctypes.WinError(ctypes.get_last_error())
        finally:
            user.CloseClipboard()
    finally:
        user.DestroyWindow(window)
