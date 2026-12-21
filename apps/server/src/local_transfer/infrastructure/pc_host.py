from __future__ import annotations

import concurrent.futures
import ctypes
import hashlib
import io
import mimetypes
import os
import re
import shlex
import shutil
import socket
import stat
import struct
import subprocess
import sys
import threading
import time
from ctypes import wintypes
from datetime import datetime, timezone
from pathlib import Path

import psutil
from fastapi import HTTPException
from PIL import Image

if sys.platform == "win32":
    class _SHFILEINFOW(ctypes.Structure):
        _fields_ = [
            ("hIcon", wintypes.HANDLE),
            ("iIcon", ctypes.c_int),
            ("dwAttributes", wintypes.DWORD),
            ("szDisplayName", wintypes.WCHAR * 260),
            ("szTypeName", wintypes.WCHAR * 80),
        ]

    class _ICONINFO(ctypes.Structure):
        _fields_ = [
            ("fIcon", wintypes.BOOL),
            ("xHotspot", wintypes.DWORD),
            ("yHotspot", wintypes.DWORD),
            ("hbmMask", wintypes.HANDLE),
            ("hbmColor", wintypes.HANDLE),
        ]

    class _BITMAP(ctypes.Structure):
        _fields_ = [
            ("bmType", wintypes.LONG),
            ("bmWidth", wintypes.LONG),
            ("bmHeight", wintypes.LONG),
            ("bmWidthBytes", wintypes.LONG),
            ("bmPlanes", wintypes.WORD),
            ("bmBitsPixel", wintypes.WORD),
            ("bmBits", ctypes.c_void_p),
        ]

    class _BITMAPINFOHEADER(ctypes.Structure):
        _fields_ = [
            ("biSize", wintypes.DWORD),
            ("biWidth", wintypes.LONG),
            ("biHeight", wintypes.LONG),
            ("biPlanes", wintypes.WORD),
            ("biBitCount", wintypes.WORD),
            ("biCompression", wintypes.DWORD),
            ("biSizeImage", wintypes.DWORD),
            ("biXPelsPerMeter", wintypes.LONG),
            ("biYPelsPerMeter", wintypes.LONG),
            ("biClrUsed", wintypes.DWORD),
            ("biClrImportant", wintypes.DWORD),
        ]

    _ENUM_WINDOWS_PROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    _k32 = ctypes.windll.kernel32
    # Prevent Windows from ever popping up modal Bad Image / DLL / drive error dialogs
    # inside the headless server process (e.g. broken OneDrive FileSyncShell64.dll).
    _k32.SetErrorMode.argtypes = (wintypes.UINT,)
    _k32.SetErrorMode.restype = wintypes.UINT
    _k32.SetErrorMode(0x0001 | 0x8000)  # SEM_FAILCRITICALERRORS | SEM_NOOPENFILEERRORBOX
    _k32.GetVolumeInformationW.argtypes = (
        wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD), ctypes.POINTER(wintypes.DWORD),
        ctypes.POINTER(wintypes.DWORD), wintypes.LPWSTR, wintypes.DWORD,
    )
    _k32.GetVolumeInformationW.restype = wintypes.BOOL

    _s32 = ctypes.windll.shell32
    _s32.ExtractIconExW.argtypes = (
        wintypes.LPCWSTR,
        ctypes.c_int,
        ctypes.POINTER(wintypes.HANDLE),
        ctypes.POINTER(wintypes.HANDLE),
        wintypes.UINT,
    )
    _s32.ExtractIconExW.restype = wintypes.UINT

    _u32 = ctypes.windll.user32
    _u32.GetIconInfo.argtypes = (wintypes.HANDLE, ctypes.POINTER(_ICONINFO))
    _u32.GetIconInfo.restype = wintypes.BOOL
    _u32.DestroyIcon.argtypes = (wintypes.HANDLE,)
    _u32.DestroyIcon.restype = wintypes.BOOL
    _u32.GetDC.argtypes = (wintypes.HWND,)
    _u32.GetDC.restype = wintypes.HANDLE
    _u32.ReleaseDC.argtypes = (wintypes.HWND, wintypes.HANDLE)
    _u32.ReleaseDC.restype = ctypes.c_int
    _u32.EnumWindows.argtypes = (_ENUM_WINDOWS_PROC, wintypes.LPARAM)
    _u32.EnumWindows.restype = wintypes.BOOL
    _u32.IsWindowVisible.argtypes = (wintypes.HWND,)
    _u32.IsWindowVisible.restype = wintypes.BOOL
    _u32.IsWindow.argtypes = (wintypes.HWND,)
    _u32.IsWindow.restype = wintypes.BOOL
    _u32.GetWindowTextLengthW.argtypes = (wintypes.HWND,)
    _u32.GetWindowTextLengthW.restype = ctypes.c_int
    _u32.GetWindowTextW.argtypes = (wintypes.HWND, wintypes.LPWSTR, ctypes.c_int)
    _u32.GetWindowTextW.restype = ctypes.c_int
    _u32.GetWindowThreadProcessId.argtypes = (wintypes.HWND, ctypes.POINTER(wintypes.DWORD))
    _u32.GetWindowThreadProcessId.restype = wintypes.DWORD
    _u32.IsIconic.argtypes = (wintypes.HWND,)
    _u32.IsIconic.restype = wintypes.BOOL
    _u32.IsZoomed.argtypes = (wintypes.HWND,)
    _u32.IsZoomed.restype = wintypes.BOOL
    _u32.GetForegroundWindow.argtypes = ()
    _u32.GetForegroundWindow.restype = wintypes.HWND
    _u32.ShowWindow.argtypes = (wintypes.HWND, ctypes.c_int)
    _u32.ShowWindow.restype = wintypes.BOOL
    _u32.SetForegroundWindow.argtypes = (wintypes.HWND,)
    _u32.SetForegroundWindow.restype = wintypes.BOOL
    _u32.PostMessageW.argtypes = (wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
    _u32.PostMessageW.restype = wintypes.BOOL

    _g32 = ctypes.windll.gdi32
    _g32.GetObjectW.argtypes = (wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p)
    _g32.GetObjectW.restype = ctypes.c_int
    _g32.GetDIBits.argtypes = (
        wintypes.HANDLE, wintypes.HANDLE, wintypes.UINT, wintypes.UINT,
        ctypes.c_void_p, ctypes.POINTER(_BITMAPINFOHEADER), wintypes.UINT,
    )
    _g32.GetDIBits.restype = ctypes.c_int
    _g32.DeleteObject.argtypes = (wintypes.HANDLE,)
    _g32.DeleteObject.restype = wintypes.BOOL

    _dwm = ctypes.windll.dwmapi
    _dwm.DwmGetWindowAttribute.argtypes = (wintypes.HWND, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD)
    _dwm.DwmGetWindowAttribute.restype = ctypes.c_long

_com_executor_lock = threading.Lock()
_com_executor: concurrent.futures.ThreadPoolExecutor | None = None
_com_tls = threading.local()


def _run_on_com_thread(fn, *args, timeout: float = 5.0):
    """Run Windows COM (pycaw / WMI) calls on one dedicated STA thread.

    Calling CoInitialize/CoUninitialize on arbitrary reused threadpool threads
    while comtypes wrappers are still alive causes access violations in
    _ctypes.pyd on Python 3.13. A single persistent COM worker thread avoids
    all cross-thread COM teardown crashes and keeps calls fast.
    """
    global _com_executor
    if sys.platform != "win32":
        return fn(*args)
    with _com_executor_lock:
        if _com_executor is None:
            _com_executor = concurrent.futures.ThreadPoolExecutor(
                max_workers=1,
                thread_name_prefix="pc-com",
            )
        executor = _com_executor

    def _wrapped():
        if not getattr(_com_tls, "initialized", False):
            import comtypes

            # Use MTA (COINIT_MULTITHREADED = 0) so GC finalizers never hit
            # CO_E_NOTINITIALIZED (0x800401f0) if an object is collected on another thread.
            try:
                comtypes.CoInitializeEx(0)
            except OSError:
                comtypes.CoInitialize()
            _com_tls.initialized = True
        return fn(*args)

    future = executor.submit(_wrapped)
    return future.result(timeout=timeout)

BLOCKED_SHELL_NAMES = frozenset({
    "powershell.exe",
    "pwsh.exe",
    "cmd.exe",
    "wt.exe",
    "conhost.exe",
    "wscript.exe",
    "cscript.exe",
    "mshta.exe",
    "bash.exe",
    "wsl.exe",
    "wslhost.exe",
    "sh.exe",
})

BLOCKED_SCRIPT_EXTS = frozenset({
    ".ps1",
    ".psm1",
    ".psd1",
    ".bat",
    ".cmd",
    ".vbs",
    ".vbe",
    ".js",
    ".jse",
    ".wsf",
    ".wsh",
    ".hta",
})

BLOCKED_OPEN_EXTENSIONS = frozenset({
    ".exe",
    ".bat",
    ".cmd",
    ".ps1",
    ".psm1",
    ".psd1",
    ".vbs",
    ".vbe",
    ".js",
    ".jse",
    ".wsf",
    ".wsh",
    ".hta",
    ".msi",
    ".msp",
    ".mst",
    ".scr",
    ".com",
    ".pif",
    ".cpl",
    ".reg",
    ".inf",
    ".lnk",
    ".url",
    ".jar",
})

NATIVE_VIDEO_EXTS = frozenset({".mp4", ".m4v", ".webm", ".mov", ".ogv"})
NATIVE_AUDIO_EXTS = frozenset({".mp3", ".m4a", ".aac", ".wav", ".flac", ".ogg", ".opus", ".weba"})
TRANSCODE_VIDEO_EXTS = frozenset({".mkv", ".avi", ".wmv", ".flv", ".ts", ".m2ts", ".3gp", ".mpg", ".mpeg"})
TRANSCODE_AUDIO_EXTS = frozenset({".wma", ".aiff", ".alac"})
PHOTO_EXTS = frozenset({".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".avif", ".ico"})
TEXT_EXTS = frozenset({
    ".txt", ".md", ".json", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".log",
    ".csv", ".tsv", ".xml", ".html", ".htm", ".css", ".js", ".ts", ".tsx",
    ".jsx", ".py", ".java", ".kt", ".c", ".cpp", ".h", ".rs", ".go", ".sql",
    ".env", ".gitignore",
})
ARCHIVE_EXTS = frozenset({".zip", ".7z", ".rar", ".tar", ".gz", ".bz2", ".xz"})

CRITICAL_PROCESS_NAMES = frozenset({
    "csrss.exe",
    "lsass.exe",
    "smss.exe",
    "wininit.exe",
    "services.exe",
    "winlogon.exe",
    "system",
    "svchost.exe",
})

MEDIA_MIME_OVERRIDES = {
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".ogv": "video/ogg",
    ".mkv": "video/x-matroska",
    ".avi": "video/x-msvideo",
    ".wmv": "video/x-ms-wmv",
    ".flv": "video/x-flv",
    ".3gp": "video/3gpp",
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".wav": "audio/wav",
    ".flac": "audio/flac",
    ".ogg": "audio/ogg",
    ".opus": "audio/opus",
    ".weba": "audio/webm",
    ".wma": "audio/x-ms-wma",
    ".aiff": "audio/aiff",
}

RESERVED_WINDOWS_NAMES = re.compile(r"^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$", re.IGNORECASE)
ILLEGAL_NAME_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
UNWANTED_SHORTCUT_RE = re.compile(
    r"\b(uninstall|readme|release notes|license|documentation|help|manual|website)\b",
    re.IGNORECASE,
)

LNK_CLSID = bytes.fromhex("0114020000000000c000000000000046")

_MEDIA_VK_MAP = {
    "play_pause": 0xB3,
    "next": 0xB0,
    "prev": 0xB1,
    "stop": 0xB2,
    "volume_up": 0xAF,
    "volume_down": 0xAE,
    "mute": 0xAD,
}

_catalog_lock = threading.Lock()
_catalog_cache: tuple[float, list[dict]] | None = None
_CATALOG_TTL_S = 60.0

# Prime psutil CPU counter once so status reads are non-blocking.
try:
    psutil.cpu_percent(interval=None)
except Exception:
    pass


def _is_windows_drive_relative(raw: str) -> bool:
    return len(raw) >= 2 and raw[0].isalpha() and raw[1] == ":" and (len(raw) == 2 or raw[2] not in ("\\", "/"))


def _has_traversal_segment(raw: str) -> bool:
    for part in re.split(r"[\\/]+", raw):
        if part == "..":
            return True
    return False


def _is_unc_or_device(raw: str) -> bool:
    return raw.startswith("\\\\") or raw.startswith("//")


def _normalize_single_root(raw: str) -> Path:
    if not isinstance(raw, str):
        raise ValueError("Allowed drive entry must be a string")
    cleaned = raw.strip()
    if not cleaned or "\x00" in cleaned:
        raise ValueError("Allowed drive entry cannot be empty")
    if _is_unc_or_device(cleaned):
        raise ValueError("Network and device paths are not allowed")
    if _has_traversal_segment(cleaned):
        raise ValueError("Path traversal is not allowed in allowed drives")
    if len(cleaned) == 2 and cleaned[0].isalpha() and cleaned[1] == ":":
        cleaned = cleaned + "\\"
    elif _is_windows_drive_relative(cleaned):
        raise ValueError(f"Use an absolute path instead of '{cleaned}'")
    candidate = Path(cleaned)
    if not candidate.is_absolute():
        raise ValueError(f"Allowed root '{cleaned}' must be absolute")
    return Path(os.path.realpath(str(candidate)))


def normalize_allowed_roots(entries: list[str] | None) -> list[Path]:
    if not entries:
        return []
    roots: list[Path] = []
    seen: set[str] = set()
    for entry in entries:
        if not str(entry).strip():
            continue
        root = _normalize_single_root(str(entry))
        key = os.path.normcase(str(root)).rstrip("\\/")
        if key not in seen:
            seen.add(key)
            roots.append(root)
    return roots


def is_within_allowed(path: Path, allowed_drives: list[str] | None) -> bool:
    roots = normalize_allowed_roots(allowed_drives)
    if not roots:
        return True
    resolved = Path(os.path.normcase(os.path.realpath(str(path))))
    for root in roots:
        norm_root = Path(os.path.normcase(str(root)))
        if resolved == norm_root:
            return True
        try:
            resolved.relative_to(norm_root)
            return True
        except ValueError:
            continue
    return False


def resolve_allowed_path(
    raw_path: str,
    allowed_drives: list[str] | None,
    *,
    must_exist: bool = True,
    allow_root: bool = True,
) -> Path:
    if not isinstance(raw_path, str):
        raise HTTPException(400, "Invalid path")
    cleaned = raw_path.strip()
    if not cleaned or "\x00" in cleaned:
        raise HTTPException(400, "Path is required")
    if _is_unc_or_device(cleaned):
        raise HTTPException(400, "Network and device paths are not allowed")
    if _is_windows_drive_relative(cleaned):
        raise HTTPException(400, "Use an absolute path")
    if _has_traversal_segment(cleaned):
        raise HTTPException(400, "Path traversal is not allowed")
    candidate = Path(cleaned)
    if not candidate.is_absolute():
        raise HTTPException(400, "Use an absolute path")

    resolved = Path(os.path.realpath(str(candidate)))
    if not is_within_allowed(resolved, allowed_drives):
        raise HTTPException(403, "Access to this location is not allowed")

    anchor = Path(resolved.anchor) if resolved.anchor else None
    if not allow_root and anchor is not None and resolved == anchor:
        raise HTTPException(400, "Cannot modify a drive root")

    if must_exist and not resolved.exists():
        raise HTTPException(404, "Path not found")
    return resolved


def validate_child_name(name: str) -> str:
    if not isinstance(name, str):
        raise ValueError("Name must be a string")
    if "\x00" in name:
        raise ValueError("Name contains invalid characters")
    cleaned = name.strip()
    if not cleaned or cleaned in (".", ".."):
        raise ValueError("Enter a valid name")
    if cleaned != cleaned.rstrip(" ."):
        raise ValueError("Name cannot end with a space or dot")
    if ILLEGAL_NAME_CHARS.search(cleaned):
        raise ValueError("Name contains invalid characters")
    if RESERVED_WINDOWS_NAMES.match(cleaned):
        raise ValueError("That name is reserved by Windows")
    if len(cleaned) > 200:
        raise ValueError("Name is too long")
    return cleaned


def unique_destination(parent: Path, name: str) -> Path:
    candidate = parent / name
    if not candidate.exists():
        return candidate
    stem = Path(name).stem
    suffix = Path(name).suffix
    index = 1
    while True:
        candidate = parent / f"{stem} ({index}){suffix}"
        if not candidate.exists():
            return candidate
        index += 1


def guess_mime(path: Path) -> str:
    ext = path.suffix.lower()
    if ext in MEDIA_MIME_OVERRIDES:
        return MEDIA_MIME_OVERRIDES[ext]
    return mimetypes.guess_type(path.name)[0] or "application/octet-stream"


def classify_file(path: Path, is_dir: bool) -> dict:
    if is_dir:
        return {
            "ext": "",
            "mime": "inode/directory",
            "kind": "folder",
            "streamable": False,
            "native_playable": False,
            "previewable": False,
        }
    ext = path.suffix.lower()
    mime = guess_mime(path)
    if ext in NATIVE_VIDEO_EXTS:
        return {"ext": ext, "mime": mime, "kind": "video", "streamable": True, "native_playable": True, "previewable": False}
    if ext in TRANSCODE_VIDEO_EXTS:
        return {"ext": ext, "mime": mime, "kind": "video", "streamable": True, "native_playable": False, "previewable": False}
    if ext in NATIVE_AUDIO_EXTS:
        return {"ext": ext, "mime": mime, "kind": "audio", "streamable": True, "native_playable": True, "previewable": False}
    if ext in TRANSCODE_AUDIO_EXTS:
        return {"ext": ext, "mime": mime, "kind": "audio", "streamable": True, "native_playable": False, "previewable": False}
    if ext in PHOTO_EXTS:
        return {"ext": ext, "mime": mime, "kind": "photo", "streamable": False, "native_playable": False, "previewable": True}
    if ext == ".pdf":
        return {"ext": ext, "mime": "application/pdf", "kind": "pdf", "streamable": False, "native_playable": False, "previewable": True}
    if ext in TEXT_EXTS:
        return {"ext": ext, "mime": mime, "kind": "text", "streamable": False, "native_playable": False, "previewable": True}
    if ext in ARCHIVE_EXTS:
        return {"ext": ext, "mime": mime, "kind": "archive", "streamable": False, "native_playable": False, "previewable": False}
    return {"ext": ext, "mime": mime, "kind": "other", "streamable": False, "native_playable": False, "previewable": False}


def _is_hidden(path: Path, st: os.stat_result | None = None) -> bool:
    if path.name.startswith("."):
        return True
    if st is not None:
        attrs = getattr(st, "st_file_attributes", 0)
        if attrs & stat.FILE_ATTRIBUTE_HIDDEN:
            return True
    return False


def entry_info(path: Path, *, st: os.stat_result | None = None, is_dir: bool | None = None) -> dict:
    if st is None:
        st = path.stat()
    if is_dir is None:
        is_dir = stat.S_ISDIR(st.st_mode)
    meta = classify_file(path, is_dir)
    mtime_iso = datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat()
    return {
        "name": path.name or str(path),
        "path": str(path),
        "is_dir": bool(is_dir),
        "size": 0 if is_dir else int(st.st_size),
        "mtime": mtime_iso,
        "hidden": _is_hidden(path, st),
        **meta,
    }


def build_breadcrumbs(path: Path) -> list[dict]:
    crumbs: list[dict] = []
    parts = path.parts
    if not parts:
        return crumbs
    current = Path(parts[0])
    root_label = parts[0].rstrip("\\/") or parts[0]
    crumbs.append({"name": root_label, "path": str(current)})
    for part in parts[1:]:
        current = current / part
        crumbs.append({"name": part, "path": str(current)})
    return crumbs


_vol_label_cache_lock = threading.Lock()
_vol_label_cache: dict[str, tuple[float, str]] = {}
_brightness_cache_lock = threading.Lock()
_brightness_cache: tuple[float, dict] | None = None
_sys_status_cache_lock = threading.Lock()
_sys_status_cache: tuple[float, str, dict] | None = None


def _volume_label(mountpoint: str) -> str:
    if sys.platform != "win32":
        return ""
    now = time.monotonic()
    with _vol_label_cache_lock:
        hit = _vol_label_cache.get(mountpoint)
        if hit and now - hit[0] < 60.0:
            return hit[1]
    try:
        buf = ctypes.create_unicode_buffer(261)
        fs_buf = ctypes.create_unicode_buffer(261)
        ok = _k32.GetVolumeInformationW(
            mountpoint,
            buf,
            len(buf),
            None,
            None,
            None,
            fs_buf,
            len(fs_buf),
        )
        label = buf.value.strip() if ok else ""
    except Exception:
        label = ""
    with _vol_label_cache_lock:
        _vol_label_cache[mountpoint] = (now, label)
    return label


def list_drives_and_quick_access(allowed_drives: list[str] | None) -> dict:
    drives: list[dict] = []
    for part in psutil.disk_partitions(all=False):
        mount = Path(part.mountpoint)
        if not is_within_allowed(mount, allowed_drives):
            continue
        try:
            usage = psutil.disk_usage(part.mountpoint)
        except OSError:
            continue
        label = _volume_label(part.mountpoint)
        name = part.mountpoint.rstrip("\\")
        drives.append({
            "name": f"{label} ({name})" if label else name,
            "letter": name,
            "label": label,
            "path": part.mountpoint,
            "fstype": part.fstype,
            "total_bytes": int(usage.total),
            "used_bytes": int(usage.used),
            "free_bytes": int(usage.free),
            "percent": float(usage.percent),
        })

    quick_access: list[dict] = []
    seen_qa: set[str] = set()
    home = Path.home()
    candidates = [
        ("Home", home),
        ("Desktop", home / "Desktop"),
        ("Documents", home / "Documents"),
        ("Downloads", home / "Downloads"),
        ("Pictures", home / "Pictures"),
        ("Videos", home / "Videos"),
        ("Music", home / "Music"),
    ]
    for label, folder in candidates:
        try:
            if not folder.is_dir() or not is_within_allowed(folder, allowed_drives):
                continue
        except OSError:
            continue
        norm = os.path.normcase(os.path.realpath(str(folder)))
        if norm not in seen_qa:
            seen_qa.add(norm)
            quick_access.append({"name": label, "path": os.path.realpath(str(folder))})

    # If host restricts access to specific non-root folders, expose them in quick access.
    for root in normalize_allowed_roots(allowed_drives):
        if root.anchor and root == Path(root.anchor):
            continue
        if not root.is_dir():
            continue
        norm = os.path.normcase(str(root))
        if norm not in seen_qa:
            seen_qa.add(norm)
            quick_access.append({"name": root.name or str(root), "path": str(root)})

    return {"drives": drives, "quick_access": quick_access}


def recycle_path(path: Path) -> None:
    if sys.platform != "win32":
        raise OSError("Recycle Bin is only available on Windows")

    class SHFILEOPSTRUCTW(ctypes.Structure):
        _fields_ = [
            ("hwnd", wintypes.HWND),
            ("wFunc", wintypes.UINT),
            ("pFrom", wintypes.LPCWSTR),
            ("pTo", wintypes.LPCWSTR),
            ("fFlags", wintypes.WORD),
            ("fAnyOperationsAborted", wintypes.BOOL),
            ("hNameMappings", ctypes.c_void_p),
            ("lpszProgressTitle", wintypes.LPCWSTR),
        ]

    FO_DELETE = 0x0003
    FOF_SILENT = 0x0004
    FOF_NOCONFIRMATION = 0x0010
    FOF_ALLOWUNDO = 0x0040
    FOF_NOERRORUI = 0x0400

    p_from = ctypes.create_unicode_buffer(str(path) + "\0\0")
    op = SHFILEOPSTRUCTW()
    op.hwnd = None
    op.wFunc = FO_DELETE
    op.pFrom = ctypes.cast(p_from, wintypes.LPCWSTR)
    op.pTo = None
    op.fFlags = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI
    op.fAnyOperationsAborted = False
    op.hNameMappings = None
    op.lpszProgressTitle = None

    shell32 = ctypes.windll.shell32
    shell32.SHFileOperationW.argtypes = (ctypes.POINTER(SHFILEOPSTRUCTW),)
    shell32.SHFileOperationW.restype = ctypes.c_int
    code = shell32.SHFileOperationW(ctypes.byref(op))
    if code != 0 or op.fAnyOperationsAborted:
        raise OSError(f"Could not move item to Recycle Bin (code={code}, aborted={bool(op.fAnyOperationsAborted)})")


def is_blocked_executable(path_or_name: str) -> bool:
    if not path_or_name:
        return True
    cleaned = str(path_or_name).strip().strip('"')
    name = os.path.basename(cleaned).lower()
    if name in BLOCKED_SHELL_NAMES:
        return True
    ext = Path(name).suffix.lower()
    if ext in BLOCKED_SCRIPT_EXTS:
        return True
    return False


def _read_cstr(data: bytes, offset: int) -> str:
    if offset < 0 or offset >= len(data):
        return ""
    end = data.find(b"\x00", offset)
    if end == -1:
        end = len(data)
    return data[offset:end].decode("cp1252", errors="replace")


def _read_cwstr(data: bytes, offset: int) -> str:
    if offset < 0 or offset + 2 > len(data):
        return ""
    end = offset
    limit = len(data) - 1
    while end < limit:
        if data[end] == 0 and data[end + 1] == 0:
            break
        end += 2
    return data[offset:end].decode("utf-16le", errors="replace")


def _expand_env(raw: str | None) -> str | None:
    if not raw:
        return None
    cleaned = raw.strip().strip('"')
    if not cleaned:
        return None
    return os.path.expandvars(cleaned)


def parse_lnk_details(lnk_path: Path) -> dict:
    """Pure-Python MS-SHLLINK parser extracting target, icon_path, and icon_index."""
    result: dict = {"target": None, "icon_path": None, "icon_index": 0}
    try:
        size = lnk_path.stat().st_size
        if size < 0x4C or size > 1024 * 1024:
            return result
        data = lnk_path.read_bytes()
    except OSError:
        return result
    if len(data) < 0x4C:
        return result
    header_size = struct.unpack_from("<I", data, 0)[0]
    if header_size != 0x4C or data[4:20] != LNK_CLSID:
        return result

    link_flags = struct.unpack_from("<I", data, 0x14)[0]
    icon_index = struct.unpack_from("<i", data, 0x38)[0]
    result["icon_index"] = int(icon_index) if -1000 <= icon_index <= 1000 else 0
    offset = 0x4C

    # HasLinkTargetIDList (0x01)
    if link_flags & 0x01:
        if offset + 2 > len(data):
            return result
        id_list_size = struct.unpack_from("<H", data, offset)[0]
        offset += 2 + id_list_size
        if offset > len(data):
            return result

    # HasLinkInfo (0x02)
    if link_flags & 0x02:
        if offset + 0x1C > len(data):
            return result
        li_size, li_hdr_size, li_flags, _vol_off, base_off, _cnrl_off, suffix_off = struct.unpack_from(
            "<7I", data, offset
        )
        if li_size < 0x1C or offset + li_size > len(data):
            return result
        if li_flags & 0x01:
            base = ""
            suffix = ""
            if li_hdr_size >= 0x24 and offset + 0x24 <= len(data):
                base_u, suffix_u = struct.unpack_from("<2I", data, offset + 0x1C)
                if base_u:
                    base = _read_cwstr(data, offset + base_u)
                if suffix_u:
                    suffix = _read_cwstr(data, offset + suffix_u)
            if not base and base_off:
                base = _read_cstr(data, offset + base_off)
            if not suffix and suffix_off:
                suffix = _read_cstr(data, offset + suffix_off)
            if base:
                if suffix:
                    if base.endswith("\\") or suffix.startswith("\\"):
                        result["target"] = base + suffix
                    else:
                        result["target"] = base + "\\" + suffix
                else:
                    result["target"] = base
        offset += li_size

    # StringData section
    is_unicode = bool(link_flags & 0x80)
    char_width = 2 if is_unicode else 1

    def read_string_data(pos: int) -> tuple[str | None, int]:
        if pos + 2 > len(data):
            return None, len(data)
        count = struct.unpack_from("<H", data, pos)[0]
        start = pos + 2
        byte_len = count * char_width
        end = start + byte_len
        if end > len(data):
            return None, len(data)
        raw = data[start:end]
        text = raw.decode("utf-16le" if is_unicode else "cp1252", errors="replace")
        return text, end

    if link_flags & 0x04:  # HasName
        _, offset = read_string_data(offset)
    if link_flags & 0x08:  # HasRelativePath
        rel, offset = read_string_data(offset)
        if rel and not result["target"]:
            rel_path = Path(rel)
            if not rel_path.is_absolute():
                result["target"] = os.path.normpath(str(lnk_path.parent / rel_path))
            else:
                result["target"] = str(rel_path)
    if link_flags & 0x10:  # HasWorkingDir
        _, offset = read_string_data(offset)
    if link_flags & 0x20:  # HasArguments
        _, offset = read_string_data(offset)
    if link_flags & 0x40:  # HasIconLocation
        icon_loc, offset = read_string_data(offset)
        expanded = _expand_env(icon_loc)
        if expanded:
            result["icon_path"] = expanded

    # ExtraData blocks: EnvironmentVariableDataBlock (0xA0000001), IconEnvironmentDataBlock (0xA0000007)
    pos = offset
    while pos + 8 <= len(data):
        block_size, block_sig = struct.unpack_from("<II", data, pos)
        if block_size < 4:
            break
        if pos + block_size > len(data):
            break
        if block_sig == 0xA0000001 and block_size >= 0x314 and not result["target"]:
            uni = _read_cwstr(data, pos + 8 + 260)
            ansi = _read_cstr(data, pos + 8)
            candidate = _expand_env(uni or ansi)
            if candidate:
                result["target"] = candidate
        elif block_sig == 0xA0000007 and block_size >= 0x314 and not result["icon_path"]:
            uni = _read_cwstr(data, pos + 8 + 260)
            ansi = _read_cstr(data, pos + 8)
            candidate = _expand_env(uni or ansi)
            if candidate:
                result["icon_path"] = candidate
        pos += block_size

    if result["target"]:
        result["target"] = _expand_env(result["target"])
    return result


def parse_lnk_target(lnk_path: Path) -> str | None:
    return parse_lnk_details(lnk_path)["target"]


def _start_menu_dirs() -> list[Path]:
    dirs: list[Path] = []
    for env_key in ("ProgramData", "APPDATA"):
        base = os.environ.get(env_key)
        if not base:
            continue
        candidate = Path(base) / "Microsoft" / "Windows" / "Start Menu" / "Programs"
        if candidate.is_dir():
            dirs.append(candidate)
    return dirs


def discover_app_catalog(force_refresh: bool = False) -> list[dict]:
    global _catalog_cache
    now = time.monotonic()
    with _catalog_lock:
        if not force_refresh and _catalog_cache is not None and now - _catalog_cache[0] < _CATALOG_TTL_S:
            return list(_catalog_cache[1])

    entries: list[dict] = []
    seen_ids: set[str] = set()
    seen_keys: set[tuple[str, str]] = set()
    for root in _start_menu_dirs():
        for dirpath, _dirnames, filenames in os.walk(root):
            folder = Path(dirpath)
            category = folder.name if folder != root else "General"
            for fname in filenames:
                if not fname.lower().endswith(".lnk"):
                    continue
                lnk = folder / fname
                display_name = lnk.stem.strip()
                if not display_name or UNWANTED_SHORTCUT_RE.search(display_name):
                    continue
                if is_blocked_executable(display_name) or is_blocked_executable(fname):
                    continue
                target = parse_lnk_target(lnk)
                if target and is_blocked_executable(target):
                    continue
                norm_lnk = os.path.normcase(str(lnk))
                catalog_id = hashlib.sha256(norm_lnk.encode("utf-8")).hexdigest()[:16]
                dedupe_key = (display_name.lower(), os.path.normcase(target or norm_lnk))
                if catalog_id in seen_ids or dedupe_key in seen_keys:
                    continue
                seen_ids.add(catalog_id)
                seen_keys.add(dedupe_key)
                entries.append({
                    "id": catalog_id,
                    "name": display_name,
                    "category": category,
                    "shortcut_path": str(lnk),
                    "target_path": target,
                })

    entries.sort(key=lambda item: item["name"].lower())
    with _catalog_lock:
        _catalog_cache = (now, entries)
    return list(entries)


_icon_cache_lock = threading.Lock()
_icon_cache: dict[str, bytes | None] = {}


def _resolve_icon_source(path: Path) -> tuple[Path | None, int]:
    """Resolve an .exe/.dll/.ico path (and icon index) directly from .lnk or binary."""
    if path.suffix.lower() == ".lnk":
        details = parse_lnk_details(path)
        for candidate_raw, idx in (
            (details.get("icon_path"), details.get("icon_index", 0)),
            (details.get("target"), details.get("icon_index", 0)),
            (details.get("target"), 0),
        ):
            if not candidate_raw:
                continue
            cand = Path(candidate_raw)
            if cand.is_file() and cand.suffix.lower() in {".exe", ".dll", ".ico"}:
                return cand, int(idx)
        return None, 0
    if path.is_file() and path.suffix.lower() in {".exe", ".dll", ".ico"}:
        return path, 0
    return None, 0


def _hicon_to_bytes(hicon, fmt: str = "WEBP") -> bytes | None:
    ii = _ICONINFO()
    hdc = None
    try:
        if not _u32.GetIconInfo(hicon, ctypes.byref(ii)):
            return None
        if not ii.hbmColor:
            return None
        bm = _BITMAP()
        if not _g32.GetObjectW(ii.hbmColor, ctypes.sizeof(bm), ctypes.byref(bm)):
            return None
        width, height = int(bm.bmWidth), int(bm.bmHeight)
        if width <= 0 or height <= 0 or width > 512 or height > 512:
            return None
        bih = _BITMAPINFOHEADER()
        bih.biSize = ctypes.sizeof(_BITMAPINFOHEADER)
        bih.biWidth = width
        bih.biHeight = -height
        bih.biPlanes = 1
        bih.biBitCount = 32
        bih.biCompression = 0  # BI_RGB
        buf = ctypes.create_string_buffer(width * height * 4)
        hdc = _u32.GetDC(None)
        lines = _g32.GetDIBits(hdc, ii.hbmColor, 0, height, buf, ctypes.byref(bih), 0)
        if lines <= 0:
            return None
        img = Image.frombuffer("RGBA", (width, height), buf.raw, "raw", "BGRA", 0, 1).copy()
        alpha_extrema = img.getchannel("A").getextrema()
        if alpha_extrema == (0, 0):
            img.putalpha(255)
        if max(width, height) > 48:
            img.thumbnail((48, 48), Image.Resampling.LANCZOS)
        out = io.BytesIO()
        if fmt == "WEBP":
            img.save(out, format="WEBP", quality=82, method=4)
        else:
            img.save(out, format="PNG")
        return out.getvalue()
    finally:
        if hdc:
            _u32.ReleaseDC(None, hdc)
        if ii.hbmColor:
            _g32.DeleteObject(ii.hbmColor)
        if ii.hbmMask:
            _g32.DeleteObject(ii.hbmMask)
        _u32.DestroyIcon(hicon)


def _extract_icon_bytes_impl(path: Path, icon_index: int = 0, fmt: str = "WEBP") -> bytes | None:
    if sys.platform != "win32" or not path.exists():
        return None
    resolved, resolved_idx = _resolve_icon_source(path)
    if resolved is None:
        return None
    idx = resolved_idx if path.suffix.lower() == ".lnk" else icon_index
    ext = resolved.suffix.lower()

    # Fast, direct .ico decoding via Pillow
    if ext == ".ico":
        try:
            with Image.open(resolved) as img:
                img = img.convert("RGBA")
                img.thumbnail((48, 48), Image.Resampling.LANCZOS)
                out = io.BytesIO()
                img.save(out, format="WEBP" if fmt == "WEBP" else "PNG", quality=82)
                return out.getvalue()
        except Exception:
            pass

    # Extract directly from PE binary resources (.exe / .dll).
    # Never invoke SHGetFileInfoW (which loads broken third-party shell extensions
    # like OneDrive FileSyncShell64.dll and triggers Bad Image popups).
    try:
        for try_idx in (idx, 0) if idx != 0 else (0,):
            large_icon = wintypes.HANDLE(0)
            count = _s32.ExtractIconExW(str(resolved), try_idx, ctypes.byref(large_icon), None, 1)
            if count > 0 and large_icon.value:
                data = _hicon_to_bytes(large_icon, fmt=fmt)
                if data:
                    return data
    except Exception:
        return None
    return None


def extract_icon_bytes(path: Path, icon_index: int = 0, fmt: str = "WEBP") -> bytes | None:
    if sys.platform != "win32" or not path.exists():
        return None
    key = f"{fmt}:{icon_index}:{os.path.normcase(str(path))}"
    with _icon_cache_lock:
        if key in _icon_cache:
            return _icon_cache[key]
    try:
        data = _extract_icon_bytes_impl(path, icon_index=icon_index, fmt=fmt)
    except Exception:
        data = None
    with _icon_cache_lock:
        if len(_icon_cache) > 600:
            _icon_cache.clear()
        _icon_cache[key] = data
    return data


def extract_icon_png(path: Path) -> bytes | None:
    return extract_icon_bytes(path, icon_index=0, fmt="PNG")


def launch_app(target_path: Path, args: str = "") -> dict:
    if not target_path.is_file():
        raise FileNotFoundError(f"Application not found: {target_path}")
    ext = target_path.suffix.lower()
    if ext not in {".exe", ".lnk"}:
        raise PermissionError("Only .exe and .lnk applications can be launched")
    if is_blocked_executable(str(target_path)):
        raise PermissionError("Launching shell or script interpreters is blocked")
    if ext == ".lnk":
        lnk_target = parse_lnk_target(target_path)
        if lnk_target and is_blocked_executable(lnk_target):
            raise PermissionError("Launching shell or script interpreters is blocked")
        os.startfile(str(target_path))
        return {"launched": True, "path": str(target_path), "pid": None}
    argv = shlex.split(args, posix=False) if args and args.strip() else []
    proc = subprocess.Popen(
        [str(target_path), *argv],
        shell=False,
        cwd=str(target_path.parent),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return {"launched": True, "path": str(target_path), "pid": proc.pid}


def open_safe_file(path: Path) -> None:
    if not path.exists():
        raise FileNotFoundError(str(path))
    if path.is_file() and path.suffix.lower() in BLOCKED_OPEN_EXTENSIONS:
        raise PermissionError("Opening executable or script files directly is blocked")
    os.startfile(str(path))


def list_running_windows() -> list[dict]:
    if sys.platform != "win32":
        return []
    foreground = _u32.GetForegroundWindow()
    results: list[dict] = []

    def callback(hwnd, _lparam):
        if not _u32.IsWindowVisible(hwnd):
            return True
        cloaked = wintypes.DWORD(0)
        hr = _dwm.DwmGetWindowAttribute(hwnd, 14, ctypes.byref(cloaked), ctypes.sizeof(cloaked))
        if hr == 0 and cloaked.value != 0:
            return True
        length = _u32.GetWindowTextLengthW(hwnd)
        if length <= 0:
            return True
        buf = ctypes.create_unicode_buffer(length + 1)
        _u32.GetWindowTextW(hwnd, buf, length + 1)
        title = buf.value.strip()
        if not title:
            return True
        pid_val = wintypes.DWORD(0)
        _u32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid_val))
        pid = int(pid_val.value)
        proc_name = ""
        exe_path = ""
        memory_mb = 0.0
        try:
            proc = psutil.Process(pid)
            proc_name = proc.name()
            exe_path = proc.exe() or ""
            memory_mb = round(proc.memory_info().rss / (1024 * 1024), 1)
        except (psutil.Error, OSError):
            pass
        results.append({
            "hwnd": int(hwnd),
            "pid": pid,
            "title": title,
            "process_name": proc_name,
            "exe_path": exe_path,
            "memory_mb": memory_mb,
            "minimized": bool(_u32.IsIconic(hwnd)),
            "maximized": bool(_u32.IsZoomed(hwnd)),
            "focused": bool(hwnd == foreground),
        })
        return True

    _u32.EnumWindows(_ENUM_WINDOWS_PROC(callback), 0)
    results.sort(key=lambda item: (not item["focused"], item["minimized"], item["title"].lower()))
    return results


def control_window(hwnd: int | None, pid: int | None, action: str) -> dict:
    if action == "kill":
        if pid is None or pid <= 4:
            raise ValueError("Invalid process ID")
        if pid == os.getpid():
            raise PermissionError("Cannot terminate the Local Connect server process")
        proc = psutil.Process(pid)
        name = proc.name().lower()
        if name in CRITICAL_PROCESS_NAMES:
            raise PermissionError("Cannot terminate a critical Windows system process")
        proc.terminate()
        try:
            proc.wait(timeout=2.0)
        except psutil.TimeoutExpired:
            proc.kill()
        return {"ok": True, "action": "kill", "pid": pid}

    if sys.platform != "win32":
        raise OSError("Window management is only available on Windows")
    if hwnd is None or hwnd <= 0:
        raise ValueError("Window handle (hwnd) is required")

    handle = wintypes.HWND(hwnd)
    if not _u32.IsWindow(handle):
        raise FileNotFoundError("Window is no longer open")

    SW_MINIMIZE = 6
    SW_MAXIMIZE = 3
    SW_RESTORE = 9
    WM_CLOSE = 0x0010

    if action == "focus":
        if _u32.IsIconic(handle):
            _u32.ShowWindow(handle, SW_RESTORE)
        _u32.SetForegroundWindow(handle)
    elif action == "minimize":
        _u32.ShowWindow(handle, SW_MINIMIZE)
    elif action == "maximize":
        _u32.ShowWindow(handle, SW_MAXIMIZE)
    elif action == "restore":
        _u32.ShowWindow(handle, SW_RESTORE)
    elif action == "close":
        _u32.PostMessageW(handle, WM_CLOSE, 0, 0)
    else:
        raise ValueError(f"Unsupported window action: {action}")
    return {"ok": True, "action": action, "hwnd": hwnd}


def _get_audio_endpoint():
    from ctypes import POINTER, cast
    import comtypes
    from comtypes import CLSCTX_ALL
    from pycaw.pycaw import AudioUtilities, IAudioEndpointVolume

    speakers = AudioUtilities.GetSpeakers()
    if speakers is None:
        return None
    if hasattr(speakers, "EndpointVolume") and speakers.EndpointVolume is not None:
        return speakers.EndpointVolume
    interface = speakers.Activate(IAudioEndpointVolume._iid_, CLSCTX_ALL, None)
    return cast(interface, POINTER(IAudioEndpointVolume))


def _get_volume_impl() -> dict:
    endpoint = _get_audio_endpoint()
    if endpoint is None:
        return {"level": None, "muted": None, "supported": False}
    level = int(round(float(endpoint.GetMasterVolumeLevelScalar()) * 100))
    muted = bool(endpoint.GetMute())
    return {"level": max(0, min(100, level)), "muted": muted, "supported": True}


def get_volume() -> dict:
    if sys.platform != "win32":
        return {"level": None, "muted": None, "supported": False}
    try:
        return _run_on_com_thread(_get_volume_impl)
    except Exception:
        return {"level": None, "muted": None, "supported": False}


def _set_volume_impl(
    level: int | None = None,
    muted: bool | None = None,
    toggle_mute: bool = False,
) -> dict:
    endpoint = _get_audio_endpoint()
    if endpoint is None:
        return {"level": None, "muted": None, "supported": False}
    if level is not None:
        clamped = max(0, min(100, int(level)))
        endpoint.SetMasterVolumeLevelScalar(clamped / 100.0, None)
    if toggle_mute:
        current = bool(endpoint.GetMute())
        endpoint.SetMute(0 if current else 1, None)
    elif muted is not None:
        endpoint.SetMute(1 if muted else 0, None)
    new_level = int(round(float(endpoint.GetMasterVolumeLevelScalar()) * 100))
    new_muted = bool(endpoint.GetMute())
    return {"level": max(0, min(100, new_level)), "muted": new_muted, "supported": True}


def set_volume(
    level: int | None = None,
    muted: bool | None = None,
    toggle_mute: bool = False,
) -> dict:
    if sys.platform != "win32":
        return {"level": None, "muted": None, "supported": False}
    try:
        return _run_on_com_thread(_set_volume_impl, level, muted, toggle_mute)
    except Exception:
        return {"level": None, "muted": None, "supported": False}


def send_media_key(key: str) -> None:
    vk = _MEDIA_VK_MAP.get(key)
    if vk is None:
        raise ValueError(f"Unsupported media key: {key}")
    if sys.platform != "win32":
        raise OSError("Media keys are only available on Windows")

    ULONG_PTR = ctypes.c_uint64 if ctypes.sizeof(ctypes.c_void_p) == 8 else ctypes.c_uint32

    class KEYBDINPUT(ctypes.Structure):
        _fields_ = [
            ("wVk", wintypes.WORD),
            ("wScan", wintypes.WORD),
            ("dwFlags", wintypes.DWORD),
            ("time", wintypes.DWORD),
            ("dwExtraInfo", ULONG_PTR),
        ]

    class MOUSEINPUT(ctypes.Structure):
        _fields_ = [
            ("dx", wintypes.LONG),
            ("dy", wintypes.LONG),
            ("mouseData", wintypes.DWORD),
            ("dwFlags", wintypes.DWORD),
            ("time", wintypes.DWORD),
            ("dwExtraInfo", ULONG_PTR),
        ]

    class _INPUT_UNION(ctypes.Union):
        _fields_ = [("ki", KEYBDINPUT), ("mi", MOUSEINPUT)]

    class INPUT(ctypes.Structure):
        _fields_ = [("type", wintypes.DWORD), ("union", _INPUT_UNION)]

    INPUT_KEYBOARD = 1
    KEYEVENTF_EXTENDEDKEY = 0x0001
    KEYEVENTF_KEYUP = 0x0002

    down = INPUT(
        type=INPUT_KEYBOARD,
        union=_INPUT_UNION(ki=KEYBDINPUT(wVk=vk, wScan=0, dwFlags=KEYEVENTF_EXTENDEDKEY, time=0, dwExtraInfo=0)),
    )
    up = INPUT(
        type=INPUT_KEYBOARD,
        union=_INPUT_UNION(ki=KEYBDINPUT(wVk=vk, wScan=0, dwFlags=KEYEVENTF_EXTENDEDKEY | KEYEVENTF_KEYUP, time=0, dwExtraInfo=0)),
    )
    arr = (INPUT * 2)(down, up)
    sent = ctypes.windll.user32.SendInput(2, ctypes.byref(arr), ctypes.sizeof(INPUT))
    if sent != 2:
        raise OSError("Could not dispatch media key event")


def _get_brightness_impl() -> dict:
    import comtypes.client

    locator = comtypes.client.CreateObject("WbemScripting.SWbemLocator")
    service = locator.ConnectServer(".", "root\\wmi")
    monitors = service.ExecQuery("SELECT CurrentBrightness FROM WmiMonitorBrightness")
    for monitor in monitors:
        val = int(monitor.CurrentBrightness)
        return {"level": max(0, min(100, val)), "supported": True}
    return {"level": None, "supported": False}


def get_brightness(force: bool = False) -> dict:
    global _brightness_cache
    if sys.platform != "win32":
        return {"level": None, "supported": False}
    now = time.monotonic()
    with _brightness_cache_lock:
        if not force and _brightness_cache is not None:
            ts, val = _brightness_cache
            ttl = 60.0 if not val.get("supported") else 10.0
            if now - ts < ttl:
                return dict(val)
    try:
        res = _run_on_com_thread(_get_brightness_impl)
    except Exception:
        res = {"level": None, "supported": False}
    with _brightness_cache_lock:
        _brightness_cache = (now, dict(res))
    return res


def _set_brightness_impl(clamped: int) -> dict:
    import comtypes.client

    locator = comtypes.client.CreateObject("WbemScripting.SWbemLocator")
    service = locator.ConnectServer(".", "root\\wmi")
    methods = service.ExecQuery("SELECT * FROM WmiMonitorBrightnessMethods")
    applied = False
    for item in methods:
        item.WmiSetBrightness(1, clamped)
        applied = True
    if not applied:
        return {"level": None, "supported": False}
    return {"level": clamped, "supported": True}


def set_brightness(level: int) -> dict:
    clamped = max(0, min(100, int(level)))
    if sys.platform != "win32":
        return {"level": None, "supported": False}
    try:
        return _run_on_com_thread(_set_brightness_impl, clamped)
    except Exception:
        return {"level": None, "supported": False}


def execute_power_action(action: str) -> dict:
    if sys.platform != "win32":
        raise OSError("Power controls are only available on Windows")
    no_window = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    if action == "lock":
        ok = bool(ctypes.windll.user32.LockWorkStation())
        if not ok:
            raise OSError("Could not lock the workstation")
        return {"ok": True, "action": "lock"}
    if action == "sleep":
        ok = bool(ctypes.windll.powrprof.SetSuspendState(False, False, False))
        if not ok:
            raise OSError("Could not put the laptop to sleep")
        return {"ok": True, "action": "sleep"}
    if action == "restart":
        subprocess.Popen(
            ["shutdown.exe", "/r", "/t", "5", "/c", "Restart requested by Local Connect"],
            shell=False,
            creationflags=no_window,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        return {"ok": True, "action": "restart", "delay_seconds": 5}
    if action == "shutdown":
        subprocess.Popen(
            ["shutdown.exe", "/s", "/t", "5", "/c", "Shutdown requested by Local Connect"],
            shell=False,
            creationflags=no_window,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        return {"ok": True, "action": "shutdown", "delay_seconds": 5}
    raise ValueError(f"Unsupported power action: {action}")


def system_status(allowed_drives: list[str] | None, route: str) -> dict:
    global _sys_status_cache
    now = time.monotonic()
    cache_key = f"{route}:{','.join(allowed_drives or [])}"
    with _sys_status_cache_lock:
        if _sys_status_cache is not None and _sys_status_cache[1] == cache_key and now - _sys_status_cache[0] < 1.5:
            return dict(_sys_status_cache[2])
    mem = psutil.virtual_memory()
    bat = psutil.sensors_battery()
    battery = None
    if bat is not None:
        secs = bat.secsleft
        battery = {
            "percent": round(float(bat.percent), 1),
            "plugged": bool(bat.power_plugged),
            "secs_left": None if secs in (psutil.POWER_TIME_UNKNOWN, psutil.POWER_TIME_UNLIMITED) else int(secs),
        }
    drive_info = list_drives_and_quick_access(allowed_drives)
    uptime_seconds = max(0, int(time.time() - psutil.boot_time()))
    payload = {
        "hostname": socket.gethostname(),
        "cpu_percent": round(float(psutil.cpu_percent(interval=None)), 1),
        "cpu_count": psutil.cpu_count(logical=True) or 1,
        "ram_used_bytes": int(mem.used),
        "ram_total_bytes": int(mem.total),
        "ram_percent": round(float(mem.percent), 1),
        "disks": drive_info["drives"],
        "battery": battery,
        "uptime_seconds": uptime_seconds,
        "volume": get_volume(),
        "brightness": get_brightness(),
        "route": route,
    }
    with _sys_status_cache_lock:
        _sys_status_cache = (now, cache_key, payload)
    return dict(payload)


def find_ffmpeg(runtime: Path | None = None) -> Path | None:
    candidates: list[Path] = []
    if runtime is not None:
        candidates.append(runtime / "tools" / "ffmpeg" / "ffmpeg.exe")
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        candidates.append(Path(local_app_data) / "LocalTransfer" / "tools" / "ffmpeg" / "ffmpeg.exe")
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    which = shutil.which("ffmpeg")
    return Path(which) if which else None
