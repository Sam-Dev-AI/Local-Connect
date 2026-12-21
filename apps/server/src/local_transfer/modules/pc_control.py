from __future__ import annotations

import base64
import hashlib
import io
import os
import shutil
import socket
import time
import zipfile
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal
from uuid import UUID, uuid4

import anyio
from fastapi import APIRouter, Header, HTTPException, Query, Request, Response
from PIL import Image, ImageOps
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool
from starlette.responses import FileResponse, StreamingResponse

from ..infrastructure import pc_host, security
from ..infrastructure.database import record_change
from . import media, pairing, routes
from .chat import load_message
from .threads import resolve_thread, touch_thread

router = APIRouter(prefix="/api/pc")

TEXT_PREVIEW_MAX_BYTES = 256 * 1024
SESSION_STALE_MINUTES = 5


class SettingsUpdate(BaseModel):
    enabled_files: bool | None = None
    enabled_apps: bool | None = None
    enabled_power: bool | None = None
    enabled_media_stream: bool | None = None
    enabled_live_screen: bool | None = None
    enabled_screen_audio: bool | None = None
    allowed_drives: list[str] | None = None
    require_mobile_pin: bool | None = None


class PinSetBody(BaseModel):
    pin: str | None = Field(default=None, max_length=32)


class PinVerifyBody(BaseModel):
    pin: str = Field(min_length=1, max_length=32)


class SessionConnectBody(BaseModel):
    mode: Literal["quick_explore", "live_screen"]


class SessionHeartbeatBody(BaseModel):
    session_id: UUID


class SessionDisconnectBody(BaseModel):
    session_id: UUID | None = None


class MkdirBody(BaseModel):
    parent: str = Field(min_length=1, max_length=1024)
    name: str = Field(min_length=1, max_length=255)


class RenameBody(BaseModel):
    path: str = Field(min_length=1, max_length=1024)
    new_name: str = Field(min_length=1, max_length=255)


class TransferItemBody(BaseModel):
    source: str = Field(min_length=1, max_length=1024)
    destination_dir: str = Field(min_length=1, max_length=1024)
    conflict: Literal["rename", "skip", "overwrite"] = "rename"


class SendToChatBody(BaseModel):
    path: str = Field(min_length=1, max_length=1024)
    thread_id: UUID | None = None
    caption: str = Field(default="", max_length=12000)


class OpenPathBody(BaseModel):
    path: str = Field(min_length=1, max_length=1024)


class PinnedAppCreateBody(BaseModel):
    name: str | None = Field(default=None, max_length=120)
    exe_path: str | None = Field(default=None, max_length=1024)
    args: str = Field(default="", max_length=512)
    sort_order: int = 0
    catalog_id: str | None = Field(default=None, max_length=64)


class LaunchAppBody(BaseModel):
    catalog_id: str | None = Field(default=None, max_length=64)
    pinned_id: UUID | None = None


class WindowActionBody(BaseModel):
    hwnd: int | None = None
    pid: int | None = None
    action: Literal["focus", "minimize", "maximize", "restore", "close", "kill"]
    confirm: bool = False


class VolumeBody(BaseModel):
    level: int | None = Field(default=None, ge=0, le=100)
    muted: bool | None = None
    toggle_mute: bool = False


class MediaKeyBody(BaseModel):
    key: Literal["play_pause", "next", "prev", "stop", "volume_up", "volume_down", "mute"]


class BrightnessBody(BaseModel):
    level: int = Field(ge=0, le=100)


class PowerActionBody(BaseModel):
    action: Literal["lock", "sleep", "restart", "shutdown"]
    confirm: bool = False


def get_settings(pool) -> dict:
    with pool.connection() as db:
        db.execute("INSERT INTO pc_control_settings (id) VALUES (true) ON CONFLICT (id) DO NOTHING")
        row = db.execute(
            """
            SELECT enabled_files, enabled_apps, enabled_power, enabled_media_stream,
                   enabled_live_screen, enabled_screen_audio, allowed_drives,
                   require_mobile_pin, pin_hash, updated_at
            FROM pc_control_settings
            WHERE id = true
            """
        ).fetchone()
    row = dict(row)
    drives = row.get("allowed_drives")
    row["allowed_drives"] = list(drives) if isinstance(drives, list) else []
    return row


def public_settings(row: dict) -> dict:
    return {
        "enabled_files": bool(row["enabled_files"]),
        "enabled_apps": bool(row["enabled_apps"]),
        "enabled_power": bool(row["enabled_power"]),
        "enabled_media_stream": bool(row["enabled_media_stream"]),
        "enabled_live_screen": bool(row["enabled_live_screen"]),
        "enabled_screen_audio": bool(row["enabled_screen_audio"]),
        "allowed_drives": list(row.get("allowed_drives") or []),
        "require_mobile_pin": bool(row["require_mobile_pin"]),
        "has_pin": bool(row.get("pin_hash")),
        "updated_at": row["updated_at"],
    }


def record_audit(
    pool,
    device_id: UUID | None,
    route: str,
    action: str,
    target: str = "",
    ok: bool = True,
    detail: str = "",
) -> None:
    try:
        with pool.connection() as db:
            db.execute(
                """
                INSERT INTO pc_control_audit (device_id, route, action, target, ok, detail)
                VALUES (%s, %s, %s, %s, %s, %s)
                """,
                (device_id, route, action, target[:500], bool(ok), detail[:500]),
            )
    except Exception:
        pass


def is_pin_unlocked(identity: dict, settings: dict) -> bool:
    if identity["is_owner"] or not settings["require_mobile_pin"]:
        return True
    unlocked_until = identity.get("pc_pin_unlocked_until")
    if unlocked_until is None:
        return False
    if unlocked_until.tzinfo is None:
        unlocked_until = unlocked_until.replace(tzinfo=timezone.utc)
    return unlocked_until > datetime.now(timezone.utc)


def require_pc_access(
    request: Request,
    *,
    feature: str | None = None,
    check_pin: bool = True,
) -> tuple[dict, dict, str]:
    identity = pairing.session_details(request)
    if not identity:
        raise HTTPException(401, "Pair this device to continue")
    settings = get_settings(request.app.state.pool)
    route = routes.classify_route(request)
    if feature and not settings.get(feature):
        raise HTTPException(403, "This PC Control feature is disabled on the host laptop")
    if check_pin and not identity["is_owner"] and settings["require_mobile_pin"]:
        expected_hash = identity.get("pc_control_pin_hash") or settings.get("pin_hash")
        if not expected_hash:
            raise HTTPException(403, "PC Control PIN is required but not configured on the host laptop")
        if not is_pin_unlocked(identity, settings):
            raise HTTPException(423, "Enter your PC Control PIN to continue")
    return identity, settings, route


def _expire_stale_sessions(db) -> None:
    db.execute(
        """
        UPDATE pc_control_sessions
        SET ended_at = now()
        WHERE ended_at IS NULL AND last_seen_at < now() - make_interval(mins => %s)
        """,
        (SESSION_STALE_MINUTES,),
    )


def _active_session_for_device(db, device_id: UUID) -> dict | None:
    _expire_stale_sessions(db)
    return db.execute(
        """
        SELECT id, device_id, mode, route, connected_at, last_seen_at
        FROM pc_control_sessions
        WHERE device_id = %s AND ended_at IS NULL
        ORDER BY connected_at DESC
        LIMIT 1
        """,
        (device_id,),
    ).fetchone()


@router.get("/status")
def pc_status(request: Request):
    identity, settings, route = require_pc_access(request, check_pin=False)
    with request.app.state.pool.connection() as db:
        active = _active_session_for_device(db, identity["id"])
    quick_ready = any(
        bool(settings[k])
        for k in ("enabled_files", "enabled_apps", "enabled_power", "enabled_media_stream")
    )
    has_pin = bool(identity.get("pc_control_pin_hash") or settings.get("pin_hash"))
    return {
        "hostname": socket.gethostname(),
        "route": route,
        "features": {
            "files": bool(settings["enabled_files"]),
            "apps": bool(settings["enabled_apps"]),
            "power": bool(settings["enabled_power"]),
            "media_stream": bool(settings["enabled_media_stream"]),
            "live_screen": bool(settings["enabled_live_screen"]),
            "screen_audio": bool(settings["enabled_screen_audio"]),
        },
        "require_mobile_pin": bool(settings["require_mobile_pin"]),
        "has_pin": has_pin,
        "pin_unlocked": is_pin_unlocked(identity, settings),
        "active_session": active,
        "ffmpeg_available": pc_host.find_ffmpeg(request.app.state.runtime) is not None,
        "modes": {
            "quick_explore": {"ready": quick_ready},
            "live_screen": {"ready": False, "phase": 4},
        },
    }


@router.get("/settings")
def read_settings(request: Request):
    pairing.require_owner(request)
    return public_settings(get_settings(request.app.state.pool))


@router.put("/settings")
def update_settings(body: SettingsUpdate, request: Request):
    owner = pairing.require_owner(request)
    route = routes.classify_route(request)
    pool = request.app.state.pool
    current = get_settings(pool)
    allowed_drives = current["allowed_drives"]
    if body.allowed_drives is not None:
        try:
            normalized = pc_host.normalize_allowed_roots(body.allowed_drives)
        except ValueError as error:
            raise HTTPException(400, str(error)) from None
        allowed_drives = [str(p) for p in normalized]
    updated = {
        "enabled_files": current["enabled_files"] if body.enabled_files is None else bool(body.enabled_files),
        "enabled_apps": current["enabled_apps"] if body.enabled_apps is None else bool(body.enabled_apps),
        "enabled_power": current["enabled_power"] if body.enabled_power is None else bool(body.enabled_power),
        "enabled_media_stream": (
            current["enabled_media_stream"] if body.enabled_media_stream is None else bool(body.enabled_media_stream)
        ),
        "enabled_live_screen": (
            current["enabled_live_screen"] if body.enabled_live_screen is None else bool(body.enabled_live_screen)
        ),
        "enabled_screen_audio": (
            current["enabled_screen_audio"] if body.enabled_screen_audio is None else bool(body.enabled_screen_audio)
        ),
        "allowed_drives": allowed_drives,
        "require_mobile_pin": (
            current["require_mobile_pin"] if body.require_mobile_pin is None else bool(body.require_mobile_pin)
        ),
    }
    import json

    with pool.connection() as db:
        row = db.execute(
            """
            UPDATE pc_control_settings
            SET enabled_files = %s,
                enabled_apps = %s,
                enabled_power = %s,
                enabled_media_stream = %s,
                enabled_live_screen = %s,
                enabled_screen_audio = %s,
                allowed_drives = %s::jsonb,
                require_mobile_pin = %s,
                updated_at = now()
            WHERE id = true
            RETURNING enabled_files, enabled_apps, enabled_power, enabled_media_stream,
                      enabled_live_screen, enabled_screen_audio, allowed_drives,
                      require_mobile_pin, pin_hash, updated_at
            """,
            (
                updated["enabled_files"],
                updated["enabled_apps"],
                updated["enabled_power"],
                updated["enabled_media_stream"],
                updated["enabled_live_screen"],
                updated["enabled_screen_audio"],
                json.dumps(updated["allowed_drives"]),
                updated["require_mobile_pin"],
            ),
        ).fetchone()
    record_audit(pool, owner["id"], route, "settings.update", ok=True)
    return public_settings(dict(row))


@router.post("/pin/set")
def set_pin(body: PinSetBody, request: Request):
    owner = pairing.require_owner(request)
    route = routes.classify_route(request)
    pool = request.app.state.pool
    new_hash: str | None = None
    if body.pin is not None and body.pin.strip() != "":
        try:
            new_hash = security.hash_pin(body.pin)
        except ValueError as error:
            raise HTTPException(400, str(error)) from None
    with pool.connection() as db:
        db.execute("INSERT INTO pc_control_settings (id) VALUES (true) ON CONFLICT (id) DO NOTHING")
        db.execute(
            "UPDATE pc_control_settings SET pin_hash = %s, updated_at = now() WHERE id = true",
            (new_hash,),
        )
        db.execute(
            """
            UPDATE sessions SET pc_pin_unlocked_until = NULL
            WHERE device_id IN (SELECT id FROM devices WHERE NOT is_owner)
            """
        )
    action = "pin.set" if new_hash else "pin.clear"
    record_audit(pool, owner["id"], route, action, ok=True)
    return {"has_pin": bool(new_hash)}


@router.post("/pin/verify")
def verify_pin(body: PinVerifyBody, request: Request):
    identity, settings, route = require_pc_access(request, check_pin=False)
    pool = request.app.state.pool
    bucket = f"pc-pin:{identity['id']}"
    security.check_rate_limit(pool, bucket, max_attempts=6, window_s=60, block_s=300)
    expected_hash = identity.get("pc_control_pin_hash") or settings.get("pin_hash")
    if not expected_hash:
        raise HTTPException(409, "PC Control PIN is not configured on the host laptop")
    if not security.verify_pin(body.pin, expected_hash):
        record_audit(pool, identity["id"], route, "pin.verify", ok=False, detail="Invalid PIN")
        raise HTTPException(401, "Incorrect PIN")
    security.reset_rate_limit(pool, bucket)
    with pool.connection() as db:
        row = db.execute(
            """
            UPDATE sessions
            SET pc_pin_unlocked_until = now() + interval '12 hours'
            WHERE token_hash = %s
            RETURNING pc_pin_unlocked_until
            """,
            (identity["token_hash"],),
        ).fetchone()
    record_audit(pool, identity["id"], route, "pin.verify", ok=True)
    return {"unlocked": True, "unlocked_until": row["pc_pin_unlocked_until"] if row else None}


@router.get("/audit")
def list_audit(request: Request, limit: int = Query(50, ge=1, le=200)):
    pairing.require_owner(request)
    with request.app.state.pool.connection() as db:
        return db.execute(
            """
            SELECT a.id, a.device_id, d.name AS device_name, a.route, a.action,
                   a.target, a.ok, a.detail, a.created_at
            FROM pc_control_audit a
            LEFT JOIN devices d ON d.id = a.device_id
            ORDER BY a.created_at DESC, a.id DESC
            LIMIT %s
            """,
            (limit,),
        ).fetchall()


@router.get("/sessions")
def list_sessions(request: Request):
    pairing.require_owner(request)
    with request.app.state.pool.connection() as db:
        _expire_stale_sessions(db)
        return db.execute(
            """
            SELECT s.id, s.device_id, d.name AS device_name, s.mode, s.route,
                   s.connected_at, s.last_seen_at
            FROM pc_control_sessions s
            JOIN devices d ON d.id = s.device_id
            WHERE s.ended_at IS NULL
            ORDER BY s.last_seen_at DESC
            """
        ).fetchall()


@router.post("/sessions/connect")
def connect_session(body: SessionConnectBody, request: Request):
    identity, settings, route = require_pc_access(request, check_pin=True)
    pool = request.app.state.pool
    if body.mode == "live_screen":
        if not settings["enabled_live_screen"]:
            raise HTTPException(403, "Live Screen is disabled on the host laptop")
        raise HTTPException(501, "Live Screen will be available in Phase 4")
    if not any(
        settings[k] for k in ("enabled_files", "enabled_apps", "enabled_power", "enabled_media_stream")
    ):
        raise HTTPException(403, "Quick Explore features are disabled on the host laptop")
    session_id = uuid4()
    with pool.connection() as db:
        db.execute(
            "UPDATE pc_control_sessions SET ended_at = now() WHERE device_id = %s AND ended_at IS NULL",
            (identity["id"],),
        )
        row = db.execute(
            """
            INSERT INTO pc_control_sessions (id, device_id, session_token_hash, mode, route)
            VALUES (%s, %s, %s, %s, %s)
            RETURNING id, device_id, mode, route, connected_at, last_seen_at
            """,
            (session_id, identity["id"], identity["token_hash"], body.mode, route),
        ).fetchone()
    record_audit(pool, identity["id"], route, "session.connect", target=body.mode, ok=True)
    return row


@router.post("/sessions/heartbeat")
def heartbeat_session(body: SessionHeartbeatBody, request: Request):
    identity, _settings, route = require_pc_access(request, check_pin=True)
    with request.app.state.pool.connection() as db:
        row = db.execute(
            """
            UPDATE pc_control_sessions
            SET last_seen_at = now(), route = %s
            WHERE id = %s AND device_id = %s AND ended_at IS NULL
            RETURNING id, mode, route, connected_at, last_seen_at
            """,
            (route, body.session_id, identity["id"]),
        ).fetchone()
    if not row:
        raise HTTPException(410, "This PC Control session has ended")
    return row


@router.post("/sessions/disconnect")
def disconnect_session(body: SessionDisconnectBody, request: Request):
    identity, _settings, route = require_pc_access(request, check_pin=False)
    pool = request.app.state.pool
    with pool.connection() as db:
        if body.session_id is not None:
            rows = db.execute(
                """
                UPDATE pc_control_sessions
                SET ended_at = now()
                WHERE id = %s AND device_id = %s AND ended_at IS NULL
                RETURNING id
                """,
                (body.session_id, identity["id"]),
            ).fetchall()
        else:
            rows = db.execute(
                """
                UPDATE pc_control_sessions
                SET ended_at = now()
                WHERE device_id = %s AND ended_at IS NULL
                RETURNING id
                """,
                (identity["id"],),
            ).fetchall()
        db.execute("DELETE FROM pc_stream_tickets WHERE device_id = %s", (identity["id"],))
    record_audit(pool, identity["id"], route, "session.disconnect", ok=True, detail=f"count={len(rows)}")
    return {"disconnected": len(rows)}


@router.post("/sessions/disconnect-all")
def disconnect_all_sessions(request: Request):
    owner = pairing.require_owner(request)
    route = routes.classify_route(request)
    pool = request.app.state.pool
    with pool.connection() as db:
        rows = db.execute(
            "UPDATE pc_control_sessions SET ended_at = now() WHERE ended_at IS NULL RETURNING id"
        ).fetchall()
        db.execute("DELETE FROM pc_stream_tickets")
        db.execute(
            """
            UPDATE sessions SET pc_pin_unlocked_until = NULL
            WHERE device_id IN (SELECT id FROM devices WHERE NOT is_owner)
            """
        )
        db.execute("NOTIFY local_transfer_sessions")
    record_audit(pool, owner["id"], route, "session.disconnect_all", ok=True, detail=f"count={len(rows)}")
    return {"disconnected": len(rows)}


class MultiZipBody(BaseModel):
    paths: list[str] = Field(min_length=1, max_length=200)


@router.post("/fs/zip-multi")
def fs_zip_multi(body: MultiZipBody, request: Request):
    _identity, settings, _route = require_pc_access(request, feature="enabled_files")
    allowed = settings["allowed_drives"]
    targets = [
        pc_host.resolve_allowed_path(p, allowed, must_exist=True, allow_root=False)
        for p in body.paths
    ]
    max_files = 1000
    max_total_bytes = 512 * 1024 * 1024
    buf = io.SpooledTemporaryFile(max_size=16 * 1024 * 1024)
    total = 0
    count = 0
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as zf:
        for target in targets:
            if target.is_file():
                try:
                    st = target.stat()
                except OSError:
                    continue
                count += 1
                total += int(st.st_size)
                if count > max_files or total > max_total_bytes:
                    buf.close()
                    raise HTTPException(413, "Selection is too large to zip (limit: 1000 files / 512 MB)")
                zf.write(target, arcname=target.name)
            elif target.is_dir():
                for root_dir, _dirs, files in os.walk(target, followlinks=False):
                    for fname in files:
                        fpath = Path(root_dir) / fname
                        try:
                            if fpath.is_symlink():
                                continue
                            st = fpath.stat()
                        except OSError:
                            continue
                        count += 1
                        total += int(st.st_size)
                        if count > max_files or total > max_total_bytes:
                            buf.close()
                            raise HTTPException(413, "Selection is too large to zip (limit: 1000 files / 512 MB)")
                        arcname = str(Path(target.name) / fpath.relative_to(target)).replace("\\", "/")
                        try:
                            zf.write(fpath, arcname=arcname)
                        except OSError:
                            continue
    buf.seek(0)

    def _iter():
        try:
            while True:
                chunk = buf.read(256 * 1024)
                if not chunk:
                    break
                yield chunk
        finally:
            buf.close()

    return StreamingResponse(
        _iter(),
        media_type="application/zip",
        headers={"Content-Disposition": 'attachment; filename="LocalConnect-Selection.zip"', "Cache-Control": "no-store"},
    )


# ---- File Explorer (Mode 1: Quick Explore) ----


@router.get("/fs/drives")
def fs_drives(request: Request):
    _identity, settings, _route = require_pc_access(request, feature="enabled_files")
    return pc_host.list_drives_and_quick_access(settings["allowed_drives"])


@router.get("/fs/list")
def fs_list(
    request: Request,
    response: Response,
    path: str = Query(..., min_length=1, max_length=1024),
    sort: Literal["name", "size", "mtime", "type"] = "name",
    dir: Literal["asc", "desc"] = "asc",
    show_hidden: bool = False,
):
    _identity, settings, _route = require_pc_access(request, feature="enabled_files")
    allowed = settings["allowed_drives"]
    target = pc_host.resolve_allowed_path(path, allowed, must_exist=True, allow_root=True)
    if not target.is_dir():
        raise HTTPException(400, "Path is not a folder")

    try:
        dir_stat = target.stat()
    except OSError as error:
        raise HTTPException(400, f"Could not inspect folder: {error}") from None

    items: list[dict] = []
    try:
        with os.scandir(target) as scan:
            for entry in scan:
                try:
                    item_path = Path(entry.path)
                    st = entry.stat(follow_symlinks=False)
                    is_dir = entry.is_dir(follow_symlinks=False)
                    info = pc_host.entry_info(item_path, st=st, is_dir=is_dir)
                except OSError:
                    continue
                if not show_hidden and info["hidden"]:
                    continue
                items.append(info)
    except PermissionError:
        raise HTTPException(403, "Windows denied permission to read this folder") from None
    except OSError as error:
        raise HTTPException(400, f"Could not list folder: {error}") from None

    etag = f'W/"{dir_stat.st_mtime_ns}-{len(items)}-{sort}-{dir}-{int(show_hidden)}"'
    inm = request.headers.get("if-none-match")
    if inm and inm == etag:
        return Response(status_code=304, headers={"ETag": etag})

    reverse = dir == "desc"
    if sort == "name":
        key_fn = lambda item: item["name"].lower()
    elif sort == "size":
        key_fn = lambda item: item["size"]
    elif sort == "mtime":
        key_fn = lambda item: item["mtime"]
    else:
        key_fn = lambda item: (item["ext"], item["name"].lower())

    dirs = sorted((i for i in items if i["is_dir"]), key=key_fn, reverse=reverse)
    files = sorted((i for i in items if not i["is_dir"]), key=key_fn, reverse=reverse)
    parent = str(target.parent) if target.parent != target and pc_host.is_within_allowed(target.parent, allowed) else None
    response.headers["ETag"] = etag
    return {
        "path": str(target),
        "parent": parent,
        "breadcrumbs": pc_host.build_breadcrumbs(target),
        "items": dirs + files,
        "etag": etag,
    }


@router.get("/fs/search")
def fs_search(
    request: Request,
    root: str = Query(..., min_length=1, max_length=1024),
    q: str = Query(..., min_length=1, max_length=120),
    limit: int = Query(100, ge=1, le=200),
    max_depth: int = Query(6, ge=1, le=10),
):
    _identity, settings, _route = require_pc_access(request, feature="enabled_files")
    allowed = settings["allowed_drives"]
    start = pc_host.resolve_allowed_path(root, allowed, must_exist=True, allow_root=True)
    if not start.is_dir():
        raise HTTPException(400, "Search root must be a folder")
    needle = q.strip().lower()
    if not needle:
        raise HTTPException(400, "Enter a search term")

    deadline = time.monotonic() + 5.0
    queue: deque[tuple[Path, int]] = deque([(start, 0)])
    results: list[dict] = []
    truncated = False

    while queue:
        if time.monotonic() >= deadline:
            truncated = True
            break
        current, depth = queue.popleft()
        try:
            with os.scandir(current) as scan:
                for entry in scan:
                    if time.monotonic() >= deadline:
                        truncated = True
                        break
                    name = entry.name
                    try:
                        is_symlink = entry.is_symlink()
                        if is_symlink:
                            continue
                        is_dir = entry.is_dir(follow_symlinks=False)
                        item_path = Path(entry.path)
                        if needle in name.lower():
                            st = entry.stat(follow_symlinks=False)
                            results.append(pc_host.entry_info(item_path, st=st, is_dir=is_dir))
                            if len(results) >= limit:
                                truncated = True
                                break
                        if is_dir and depth + 1 <= max_depth:
                            queue.append((item_path, depth + 1))
                    except OSError:
                        continue
        except OSError:
            continue
        if truncated and len(results) >= limit:
            break

    return {
        "root": str(start),
        "query": q.strip(),
        "items": results,
        "truncated": truncated,
    }


@router.post("/fs/mkdir", status_code=201)
def fs_mkdir(body: MkdirBody, request: Request):
    identity, settings, route = require_pc_access(request, feature="enabled_files")
    parent = pc_host.resolve_allowed_path(body.parent, settings["allowed_drives"], must_exist=True, allow_root=True)
    if not parent.is_dir():
        raise HTTPException(400, "Parent path is not a folder")
    try:
        name = pc_host.validate_child_name(body.name)
    except ValueError as error:
        raise HTTPException(400, str(error)) from None
    target = parent / name
    if target.exists():
        raise HTTPException(409, "An item with that name already exists")
    try:
        target.mkdir(parents=False, exist_ok=False)
    except PermissionError:
        raise HTTPException(403, "Windows denied permission to create this folder") from None
    except OSError as error:
        raise HTTPException(400, f"Could not create folder: {error}") from None
    record_audit(request.app.state.pool, identity["id"], route, "fs.mkdir", target=str(target), ok=True)
    return pc_host.entry_info(target)


@router.post("/fs/rename")
def fs_rename(body: RenameBody, request: Request):
    identity, settings, route = require_pc_access(request, feature="enabled_files")
    allowed = settings["allowed_drives"]
    source = pc_host.resolve_allowed_path(body.path, allowed, must_exist=True, allow_root=False)
    try:
        new_name = pc_host.validate_child_name(body.new_name)
    except ValueError as error:
        raise HTTPException(400, str(error)) from None
    destination = source.parent / new_name
    if os.path.normcase(str(destination)) == os.path.normcase(str(source)):
        return pc_host.entry_info(source)
    if destination.exists():
        raise HTTPException(409, "An item with that name already exists")
    try:
        source.rename(destination)
    except PermissionError:
        raise HTTPException(403, "Windows denied permission to rename this item") from None
    except OSError as error:
        raise HTTPException(400, f"Could not rename item: {error}") from None
    record_audit(
        request.app.state.pool,
        identity["id"],
        route,
        "fs.rename",
        target=str(source),
        ok=True,
        detail=str(destination),
    )
    return pc_host.entry_info(destination)


def _is_same_or_inside(candidate: Path, parent: Path) -> bool:
    c = Path(os.path.normcase(os.path.realpath(str(candidate))))
    p = Path(os.path.normcase(os.path.realpath(str(parent))))
    if c == p:
        return True
    try:
        c.relative_to(p)
        return True
    except ValueError:
        return False


def _resolve_transfer_dest(source: Path, dest_dir: Path, conflict: str) -> tuple[Path | None, bool]:
    target = dest_dir / source.name
    if not target.exists():
        return target, False
    if conflict == "skip":
        return None, True
    if conflict == "rename":
        return pc_host.unique_destination(dest_dir, source.name), False
    # overwrite
    if target.is_dir() != source.is_dir():
        raise HTTPException(409, "Cannot overwrite a folder with a file or vice versa")
    return target, False


@router.post("/fs/move")
def fs_move(body: TransferItemBody, request: Request):
    identity, settings, route = require_pc_access(request, feature="enabled_files")
    allowed = settings["allowed_drives"]
    source = pc_host.resolve_allowed_path(body.source, allowed, must_exist=True, allow_root=False)
    dest_dir = pc_host.resolve_allowed_path(body.destination_dir, allowed, must_exist=True, allow_root=True)
    if not dest_dir.is_dir():
        raise HTTPException(400, "Destination must be a folder")
    if source.is_dir() and _is_same_or_inside(dest_dir, source):
        raise HTTPException(400, "Cannot move a folder into itself")
    if os.path.normcase(str(source.parent)) == os.path.normcase(str(dest_dir)):
        return {"skipped": True, "item": pc_host.entry_info(source)}
    target, skipped = _resolve_transfer_dest(source, dest_dir, body.conflict)
    if skipped or target is None:
        return {"skipped": True, "item": pc_host.entry_info(dest_dir / source.name)}
    try:
        if target.exists() and body.conflict == "overwrite":
            if target.is_dir():
                shutil.rmtree(target)
            else:
                target.unlink()
        shutil.move(str(source), str(target))
    except PermissionError:
        raise HTTPException(403, "Windows denied permission to move this item") from None
    except OSError as error:
        raise HTTPException(400, f"Could not move item: {error}") from None
    record_audit(
        request.app.state.pool,
        identity["id"],
        route,
        "fs.move",
        target=str(source),
        ok=True,
        detail=str(target),
    )
    return {"skipped": False, "item": pc_host.entry_info(target)}


@router.post("/fs/copy")
def fs_copy(body: TransferItemBody, request: Request):
    identity, settings, route = require_pc_access(request, feature="enabled_files")
    allowed = settings["allowed_drives"]
    source = pc_host.resolve_allowed_path(body.source, allowed, must_exist=True, allow_root=False)
    dest_dir = pc_host.resolve_allowed_path(body.destination_dir, allowed, must_exist=True, allow_root=True)
    if not dest_dir.is_dir():
        raise HTTPException(400, "Destination must be a folder")
    if source.is_dir() and _is_same_or_inside(dest_dir, source):
        raise HTTPException(400, "Cannot copy a folder into itself")
    conflict = body.conflict
    if os.path.normcase(str(source.parent)) == os.path.normcase(str(dest_dir)) and conflict == "overwrite":
        return {"skipped": True, "item": pc_host.entry_info(source)}
    target, skipped = _resolve_transfer_dest(source, dest_dir, conflict)
    if skipped or target is None:
        return {"skipped": True, "item": pc_host.entry_info(dest_dir / source.name)}
    try:
        if source.is_dir():
            if target.exists() and conflict == "overwrite":
                shutil.rmtree(target)
            shutil.copytree(source, target)
        else:
            shutil.copy2(source, target)
    except PermissionError:
        raise HTTPException(403, "Windows denied permission to copy this item") from None
    except OSError as error:
        raise HTTPException(400, f"Could not copy item: {error}") from None
    record_audit(
        request.app.state.pool,
        identity["id"],
        route,
        "fs.copy",
        target=str(source),
        ok=True,
        detail=str(target),
    )
    return {"skipped": False, "item": pc_host.entry_info(target)}


@router.delete("/fs/item")
def fs_delete(request: Request, path: str = Query(..., min_length=1, max_length=1024)):
    identity, settings, route = require_pc_access(request, feature="enabled_files")
    target = pc_host.resolve_allowed_path(path, settings["allowed_drives"], must_exist=True, allow_root=False)
    try:
        pc_host.recycle_path(target)
    except OSError as error:
        record_audit(request.app.state.pool, identity["id"], route, "fs.delete", target=str(target), ok=False, detail=str(error))
        raise HTTPException(500, str(error)) from None
    record_audit(request.app.state.pool, identity["id"], route, "fs.delete", target=str(target), ok=True)
    return {"recycled": True, "path": str(target)}


@router.api_route("/fs/download", methods=["GET", "HEAD"])
def fs_download(
    request: Request,
    path: str = Query(..., min_length=1, max_length=1024),
    inline: bool = False,
):
    _identity, settings, _route = require_pc_access(request, feature="enabled_files")
    target = pc_host.resolve_allowed_path(path, settings["allowed_drives"], must_exist=True, allow_root=False)
    if not target.is_file():
        raise HTTPException(400, "Only files can be downloaded")
    st = target.stat()
    mime = pc_host.guess_mime(target)
    disposition = "inline" if inline else "attachment"
    etag = f'W/"{st.st_mtime_ns}-{st.st_size}"'
    return FileResponse(
        target,
        media_type=mime,
        filename=target.name,
        content_disposition_type=disposition,
        stat_result=st,
        headers={"ETag": etag, "Accept-Ranges": "bytes"},
    )


@router.get("/fs/zip")
def fs_zip_folder(request: Request, path: str = Query(..., min_length=1, max_length=1024)):
    _identity, settings, _route = require_pc_access(request, feature="enabled_files")
    target = pc_host.resolve_allowed_path(path, settings["allowed_drives"], must_exist=True, allow_root=False)
    if not target.is_dir():
        raise HTTPException(400, "Only folders can be downloaded as ZIP")

    max_files = 1000
    max_total_bytes = 512 * 1024 * 1024

    def _build_zip_bytes():
        buf = io.SpooledTemporaryFile(max_size=16 * 1024 * 1024)
        total = 0
        count = 0
        with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as zf:
            for root_dir, _dirs, files in os.walk(target, followlinks=False):
                for fname in files:
                    fpath = Path(root_dir) / fname
                    try:
                        if fpath.is_symlink():
                            continue
                        st = fpath.stat()
                    except OSError:
                        continue
                    count += 1
                    total += int(st.st_size)
                    if count > max_files or total > max_total_bytes:
                        raise HTTPException(413, "Folder is too large to zip on the fly (limit: 1000 files / 512 MB)")
                    arcname = str(Path(target.name) / fpath.relative_to(target)).replace("\\", "/")
                    try:
                        zf.write(fpath, arcname=arcname)
                    except OSError:
                        continue
        buf.seek(0)
        return buf

    spool = _build_zip_bytes()

    def _iter():
        try:
            while True:
                chunk = spool.read(256 * 1024)
                if not chunk:
                    break
                yield chunk
        finally:
            spool.close()

    safe_name = f"{target.name}.zip".replace('"', "_")
    return StreamingResponse(
        _iter(),
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{safe_name}"', "Cache-Control": "no-store"},
    )


@router.put("/fs/upload/chunk")
async def fs_upload_chunk(
    request: Request,
    upload_id: str = Query(..., min_length=8, max_length=64),
    dir: str = Query(..., min_length=1, max_length=1024),
    filename: str = Query(..., min_length=1, max_length=255),
    offset: int = Query(0, ge=0),
    finalize: bool = False,
    conflict: Literal["rename", "overwrite"] = "rename",
):
    identity, settings, route = await run_in_threadpool(require_pc_access, request, feature="enabled_files")
    safe_id = "".join(ch for ch in upload_id if ch.isalnum() or ch in "-_")
    if len(safe_id) < 8:
        raise HTTPException(400, "Invalid upload_id")
    folder = await run_in_threadpool(
        pc_host.resolve_allowed_path, dir, settings["allowed_drives"], must_exist=True, allow_root=True
    )
    if not folder.is_dir():
        raise HTTPException(400, "Upload destination must be a folder")
    try:
        clean_name = pc_host.validate_child_name(filename)
    except ValueError as error:
        raise HTTPException(400, str(error)) from None

    staging = folder / f".lt-chunk-{safe_id}.part"
    if offset == 0 and not staging.exists():
        staging.touch()
    current_size = staging.stat().st_size if staging.exists() else 0
    if offset > current_size:
        raise HTTPException(409, f"Expected offset {current_size}")

    chunk = await request.body()
    if current_size + len(chunk) > media.MAX_UPLOAD:
        raise HTTPException(413, "The file is larger than the 10 GiB upload limit")
    if chunk:
        with staging.open("r+b") as fh:
            fh.seek(offset)
            fh.write(chunk)
            new_size = max(current_size, offset + len(chunk))
    else:
        new_size = current_size

    if not finalize:
        return {"upload_id": safe_id, "offset": new_size, "done": False}

    dest = folder / clean_name
    if dest.exists() and conflict == "rename":
        dest = pc_host.unique_destination(folder, clean_name)
    elif dest.exists() and dest.is_dir():
        raise HTTPException(409, "Cannot overwrite a folder with a file")
    os.replace(staging, dest)
    info = await run_in_threadpool(pc_host.entry_info, dest)
    await run_in_threadpool(record_audit, request.app.state.pool, identity["id"], route, "fs.upload", str(dest), True, f"bytes={new_size}")
    return {**info, "done": True}


@router.put("/fs/upload", status_code=201)
async def fs_upload(
    request: Request,
    dir: str = Query(..., min_length=1, max_length=1024),
    filename: str = Query(..., min_length=1, max_length=255),
    conflict: Literal["rename", "overwrite"] = "rename",
    content_length: int | None = Header(None),
):
    identity, settings, route = await run_in_threadpool(require_pc_access, request, feature="enabled_files")
    folder = await run_in_threadpool(
        pc_host.resolve_allowed_path,
        dir,
        settings["allowed_drives"],
        must_exist=True,
        allow_root=True,
    )
    if not folder.is_dir():
        raise HTTPException(400, "Upload destination must be a folder")
    try:
        clean_name = pc_host.validate_child_name(filename)
    except ValueError as error:
        raise HTTPException(400, str(error)) from None
    if content_length is not None and (content_length < 0 or content_length > media.MAX_UPLOAD):
        raise HTTPException(413, "The file is larger than the 10 GiB upload limit")

    staging = folder / f".lt-upload-{uuid4().hex}.part"
    size = 0
    sha = hashlib.sha256()
    try:
        async with await anyio.open_file(staging, "xb") as stream:
            async for chunk in request.stream():
                size += len(chunk)
                if size > media.MAX_UPLOAD:
                    raise HTTPException(413, "The file is larger than the 10 GiB upload limit")
                sha.update(chunk)
                await stream.write(chunk)
        if content_length is not None and content_length != size:
            raise HTTPException(400, "The upload did not finish")
        dest = folder / clean_name
        if dest.exists() and conflict == "rename":
            dest = pc_host.unique_destination(folder, clean_name)
        elif dest.exists() and dest.is_dir():
            raise HTTPException(409, "Cannot overwrite a folder with a file")
        os.replace(staging, dest)
        info = await run_in_threadpool(pc_host.entry_info, dest)
        await run_in_threadpool(
            record_audit,
            request.app.state.pool,
            identity["id"],
            route,
            "fs.upload",
            str(dest),
            True,
            f"bytes={size}",
        )
        return {**info, "sha256": sha.hexdigest()}
    except OSError as error:
        if error.errno == 28 or getattr(error, "winerror", None) in {39, 112}:
            raise HTTPException(507, "The destination drive is full") from error
        if isinstance(error, PermissionError):
            raise HTTPException(403, "Windows denied permission to write to this folder") from error
        raise
    finally:
        staging.unlink(missing_ok=True)


def _send_file_to_chat_sync(app, identity: dict, source: Path, thread_id: UUID | None, caption: str) -> dict:
    root = app.state.library
    message_id = uuid4()
    file_id = message_id
    target = media.original(root, file_id)
    target.parent.mkdir(parents=True, exist_ok=True)
    sha = hashlib.sha256()
    size = 0
    tmp = root / "incoming" / f"pc-{uuid4().hex}.part"
    tmp.parent.mkdir(parents=True, exist_ok=True)
    try:
        with source.open("rb") as src, tmp.open("xb") as dst:
            while True:
                buf = src.read(256 * 1024)
                if not buf:
                    break
                size += len(buf)
                sha.update(buf)
                dst.write(buf)
        os.replace(tmp, target)
        safe = media.safe_name(source.name)
        mime, kind, has_preview, width, height = media.build_preview_sync(root, file_id, safe, target)
        with app.state.pool.connection() as db:
            resolved_thread = resolve_thread(db, thread_id)
            db.execute(
                """
                INSERT INTO messages (id, device_id, body, recipient_id, thread_id)
                VALUES (%s, %s, %s, NULL, %s)
                """,
                (message_id, identity["id"], caption.strip(), resolved_thread),
            )
            db.execute(
                """
                INSERT INTO attachments
                    (id, message_id, filename, size, mime, kind, sha256, has_preview, preview_pending, width, height)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    file_id,
                    message_id,
                    safe,
                    size,
                    mime,
                    kind,
                    sha.hexdigest(),
                    has_preview,
                    kind == "photo" and not has_preview,
                    width,
                    height,
                ),
            )
            touch_thread(db, resolved_thread)
            record_change(db, message_id)
            return load_message(db, message_id)
    except Exception:
        target.unlink(missing_ok=True)
        raise
    finally:
        tmp.unlink(missing_ok=True)


@router.post("/fs/send-to-chat", status_code=201)
def fs_send_to_chat(body: SendToChatBody, request: Request):
    identity, settings, route = require_pc_access(request, feature="enabled_files")
    source = pc_host.resolve_allowed_path(body.path, settings["allowed_drives"], must_exist=True, allow_root=False)
    if not source.is_file():
        raise HTTPException(400, "Only files can be sent to chat")
    message = _send_file_to_chat_sync(request.app, identity, source, body.thread_id, body.caption)
    record_audit(request.app.state.pool, identity["id"], route, "fs.send_to_chat", target=str(source), ok=True)
    return message


@router.get("/fs/preview")
def fs_preview(
    request: Request,
    path: str = Query(..., min_length=1, max_length=1024),
    max_dim: int = Query(640, ge=128, le=1600),
    raw: bool = False,
):
    _identity, settings, _route = require_pc_access(request, feature="enabled_files")
    target = pc_host.resolve_allowed_path(path, settings["allowed_drives"], must_exist=True, allow_root=False)
    if not target.is_file():
        raise HTTPException(400, "Only files can be previewed")
    st = target.stat()
    meta = pc_host.classify_file(target, False)
    kind = meta["kind"]

    if kind == "photo":
        try:
            with Image.open(target) as img:
                img = ImageOps.exif_transpose(img)
                img.thumbnail((max_dim, max_dim))
                out = io.BytesIO()
                img.convert("RGB").save(out, format="WEBP", quality=82)
            etag = f'W/"{st.st_mtime_ns}-{st.st_size}-{max_dim}"'
            return Response(
                content=out.getvalue(),
                media_type="image/webp",
                headers={"ETag": etag, "Cache-Control": "private, max-age=300"},
            )
        except (OSError, ValueError, Image.DecompressionBombError):
            raise HTTPException(415, "Could not render image preview") from None

    if kind == "text":
        with target.open("rb") as stream:
            sample = stream.read(TEXT_PREVIEW_MAX_BYTES + 1)
        if b"\x00" in sample:
            raise HTTPException(415, "Preview is not supported for binary files")
        truncated = len(sample) > TEXT_PREVIEW_MAX_BYTES
        content = sample[:TEXT_PREVIEW_MAX_BYTES].decode("utf-8", errors="replace")
        return {
            "kind": "text",
            "name": target.name,
            "path": str(target),
            "size": int(st.st_size),
            "mime": meta["mime"],
            "truncated": truncated,
            "content": content,
        }

    if kind == "pdf":
        if raw:
            return FileResponse(
                target,
                media_type="application/pdf",
                filename=target.name,
                content_disposition_type="inline",
                stat_result=st,
            )
        return {
            "kind": "pdf",
            "name": target.name,
            "path": str(target),
            "size": int(st.st_size),
            "mime": "application/pdf",
            "previewable": True,
        }

    if kind in ("audio", "video"):
        return {
            "kind": kind,
            "name": target.name,
            "path": str(target),
            "size": int(st.st_size),
            "mime": meta["mime"],
            "streamable": meta["streamable"],
            "native_playable": meta["native_playable"],
        }

    raise HTTPException(415, "Preview is not supported for this file type")


@router.post("/fs/open")
def fs_open(body: OpenPathBody, request: Request):
    identity, settings, route = require_pc_access(request, feature="enabled_files")
    target = pc_host.resolve_allowed_path(body.path, settings["allowed_drives"], must_exist=True, allow_root=True)
    try:
        pc_host.open_safe_file(target)
    except PermissionError as error:
        record_audit(request.app.state.pool, identity["id"], route, "fs.open", target=str(target), ok=False, detail=str(error))
        raise HTTPException(403, str(error)) from None
    except OSError as error:
        raise HTTPException(500, f"Could not open item: {error}") from None
    record_audit(request.app.state.pool, identity["id"], route, "fs.open", target=str(target), ok=True)
    return {"opened": True, "path": str(target)}


# ---- App Launcher & Window Manager (Mode 1: Quick Explore) ----


@router.get("/apps/catalog")
def apps_catalog(request: Request, q: str = Query("", max_length=120), refresh: bool = False):
    _identity, _settings, _route = require_pc_access(request, feature="enabled_apps")
    items = pc_host.discover_app_catalog(force_refresh=refresh)
    needle = q.strip().lower()
    if needle:
        items = [i for i in items if needle in i["name"].lower() or needle in i["category"].lower()]
    return {"items": items}


class BatchIconsBody(BaseModel):
    catalog_ids: list[str] = Field(default_factory=list, max_length=200)
    pinned_ids: list[UUID] = Field(default_factory=list, max_length=100)
    pids: list[int] = Field(default_factory=list, max_length=100)


def _icon_target_for_catalog(match: dict) -> Path:
    tgt = match.get("target_path")
    if tgt and Path(tgt).exists():
        return Path(tgt)
    return Path(match["shortcut_path"])


@router.post("/apps/icons/batch")
def apps_icons_batch(body: BatchIconsBody, request: Request):
    _identity, _settings, _route = require_pc_access(request, feature="enabled_apps")
    icons: dict[str, str] = {}

    if body.catalog_ids:
        catalog_map = {item["id"]: item for item in pc_host.discover_app_catalog()}
        for cid in body.catalog_ids:
            match = catalog_map.get(cid)
            if not match:
                continue
            target = _icon_target_for_catalog(match)
            blob = pc_host.extract_icon_bytes(target, fmt="WEBP")
            if not blob and target != Path(match["shortcut_path"]):
                blob = pc_host.extract_icon_bytes(Path(match["shortcut_path"]), fmt="WEBP")
            if blob:
                icons[f"c:{cid}"] = "data:image/webp;base64," + base64.b64encode(blob).decode("ascii")

    if body.pinned_ids:
        with request.app.state.pool.connection() as db:
            rows = db.execute(
                "SELECT id, exe_path FROM pinned_apps WHERE id = ANY(%s)",
                (body.pinned_ids,),
            ).fetchall()
        for row in rows:
            blob = pc_host.extract_icon_bytes(Path(row["exe_path"]), fmt="WEBP")
            if blob:
                icons[f"p:{row['id']}"] = "data:image/webp;base64," + base64.b64encode(blob).decode("ascii")

    if body.pids:
        import psutil as _ps

        for pid in body.pids:
            if pid <= 4:
                continue
            try:
                exe = _ps.Process(pid).exe()
            except Exception:
                continue
            if not exe:
                continue
            blob = pc_host.extract_icon_bytes(Path(exe), fmt="WEBP")
            if blob:
                icons[f"w:{pid}"] = "data:image/webp;base64," + base64.b64encode(blob).decode("ascii")

    return {"icons": icons}


@router.get("/apps/icon")
def apps_icon(
    request: Request,
    catalog_id: str | None = Query(None, max_length=64),
    pinned_id: UUID | None = Query(None),
    pid: int | None = Query(None, ge=1),
):
    _identity, _settings, _route = require_pc_access(request, feature="enabled_apps")
    provided = sum(bool(x) for x in (catalog_id, pinned_id, pid))
    if provided != 1:
        raise HTTPException(400, "Provide exactly one of catalog_id, pinned_id, or pid")
    icon_target: Path | None = None
    fallback_shortcut: Path | None = None
    if catalog_id:
        match = next((i for i in pc_host.discover_app_catalog() if i["id"] == catalog_id), None)
        if not match:
            raise HTTPException(404, "App not found in catalog")
        icon_target = _icon_target_for_catalog(match)
        fallback_shortcut = Path(match["shortcut_path"])
    elif pinned_id:
        with request.app.state.pool.connection() as db:
            row = db.execute("SELECT exe_path FROM pinned_apps WHERE id = %s", (pinned_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Pinned app not found")
        icon_target = Path(row["exe_path"])
    else:
        import psutil as _ps

        try:
            exe = _ps.Process(int(pid)).exe()
            icon_target = Path(exe) if exe else None
        except Exception:
            icon_target = None

    if icon_target is None:
        raise HTTPException(404, "Icon unavailable")
    webp = pc_host.extract_icon_bytes(icon_target, fmt="WEBP")
    if not webp and fallback_shortcut and fallback_shortcut != icon_target:
        webp = pc_host.extract_icon_bytes(fallback_shortcut, fmt="WEBP")
    if not webp:
        raise HTTPException(404, "Icon unavailable")
    return Response(content=webp, media_type="image/webp", headers={"Cache-Control": "private, max-age=3600"})


@router.get("/apps/pinned")
def apps_pinned(request: Request):
    _identity, _settings, _route = require_pc_access(request, feature="enabled_apps")
    with request.app.state.pool.connection() as db:
        return db.execute(
            """
            SELECT id, name, exe_path, args, sort_order, created_at
            FROM pinned_apps
            ORDER BY sort_order ASC, lower(name) ASC
            """
        ).fetchall()


@router.post("/apps/pinned", status_code=201)
def pin_app(body: PinnedAppCreateBody, request: Request):
    identity, _settings, route = require_pc_access(request, feature="enabled_apps")
    if bool(body.catalog_id) == bool(body.exe_path):
        raise HTTPException(400, "Provide either catalog_id or exe_path")
    if body.catalog_id:
        match = next((i for i in pc_host.discover_app_catalog() if i["id"] == body.catalog_id), None)
        if not match:
            raise HTTPException(404, "App not found in catalog")
        name = (body.name or match["name"]).strip()[:120]
        exe_path = match["shortcut_path"]
        args = ""
    else:
        if not identity["is_owner"]:
            raise HTTPException(403, "Only the host laptop can pin a custom executable path")
        raw_exe = (body.exe_path or "").strip()
        if not raw_exe or "\x00" in raw_exe or raw_exe.startswith("\\\\"):
            raise HTTPException(400, "Provide a valid local executable path")
        exe_file = Path(raw_exe)
        if not exe_file.is_absolute() or not exe_file.is_file():
            raise HTTPException(404, "Executable file not found")
        if exe_file.suffix.lower() not in {".exe", ".lnk"}:
            raise HTTPException(400, "Only .exe and .lnk files can be pinned")
        if pc_host.is_blocked_executable(str(exe_file)):
            raise HTTPException(403, "Shell and script interpreters cannot be pinned")
        if exe_file.suffix.lower() == ".lnk":
            target = pc_host.parse_lnk_target(exe_file)
            if target and pc_host.is_blocked_executable(target):
                raise HTTPException(403, "Shell and script interpreters cannot be pinned")
        exe_path = str(exe_file)
        name = (body.name or exe_file.stem).strip()[:120]
        args = body.args.strip() if exe_file.suffix.lower() == ".exe" else ""
    if not name:
        raise HTTPException(400, "App name is required")
    app_id = uuid4()
    with request.app.state.pool.connection() as db:
        row = db.execute(
            """
            INSERT INTO pinned_apps (id, name, exe_path, args, sort_order)
            VALUES (%s, %s, %s, %s, %s)
            RETURNING id, name, exe_path, args, sort_order, created_at
            """,
            (app_id, name, exe_path, args, body.sort_order),
        ).fetchone()
    record_audit(request.app.state.pool, identity["id"], route, "apps.pin", target=name, ok=True)
    return row


@router.delete("/apps/pinned/{app_id}", status_code=204)
def unpin_app(app_id: UUID, request: Request):
    identity, _settings, route = require_pc_access(request, feature="enabled_apps")
    with request.app.state.pool.connection() as db:
        row = db.execute("DELETE FROM pinned_apps WHERE id = %s RETURNING name", (app_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Pinned app not found")
    record_audit(request.app.state.pool, identity["id"], route, "apps.unpin", target=row["name"], ok=True)
    return Response(status_code=204)


@router.post("/apps/launch")
def launch_app(body: LaunchAppBody, request: Request):
    identity, _settings, route = require_pc_access(request, feature="enabled_apps")
    if bool(body.catalog_id) == bool(body.pinned_id):
        raise HTTPException(400, "Provide either catalog_id or pinned_id")
    target_path: Path
    args = ""
    label = ""
    if body.catalog_id:
        match = next((i for i in pc_host.discover_app_catalog() if i["id"] == body.catalog_id), None)
        if not match:
            raise HTTPException(404, "App not found in catalog")
        target_path = Path(match["shortcut_path"])
        label = match["name"]
    else:
        with request.app.state.pool.connection() as db:
            row = db.execute("SELECT name, exe_path, args FROM pinned_apps WHERE id = %s", (body.pinned_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Pinned app not found")
        target_path = Path(row["exe_path"])
        args = row["args"] or ""
        label = row["name"]
    try:
        result = pc_host.launch_app(target_path, args=args)
    except PermissionError as error:
        record_audit(request.app.state.pool, identity["id"], route, "apps.launch", target=label, ok=False, detail=str(error))
        raise HTTPException(403, str(error)) from None
    except FileNotFoundError:
        raise HTTPException(404, "Application executable is no longer available") from None
    except OSError as error:
        raise HTTPException(500, f"Could not launch application: {error}") from None
    record_audit(request.app.state.pool, identity["id"], route, "apps.launch", target=label, ok=True)
    return {**result, "name": label}


@router.get("/apps/running")
def apps_running(request: Request):
    _identity, _settings, _route = require_pc_access(request, feature="enabled_apps")
    return {"windows": pc_host.list_running_windows()}


@router.post("/apps/window")
def apps_window_action(body: WindowActionBody, request: Request):
    identity, _settings, route = require_pc_access(request, feature="enabled_apps")
    if body.action == "kill" and not body.confirm:
        raise HTTPException(400, "Confirmation is required to force-close a process")
    try:
        result = pc_host.control_window(body.hwnd, body.pid, body.action)
    except PermissionError as error:
        record_audit(
            request.app.state.pool,
            identity["id"],
            route,
            f"window.{body.action}",
            target=str(body.pid or body.hwnd or ""),
            ok=False,
            detail=str(error),
        )
        raise HTTPException(403, str(error)) from None
    except FileNotFoundError as error:
        raise HTTPException(404, str(error)) from None
    except ValueError as error:
        raise HTTPException(400, str(error)) from None
    except OSError as error:
        raise HTTPException(500, str(error)) from None
    record_audit(
        request.app.state.pool,
        identity["id"],
        route,
        f"window.{body.action}",
        target=str(body.pid or body.hwnd or ""),
        ok=True,
    )
    return result


# ---- System & Power Controls (Mode 1: Quick Explore) ----


@router.get("/system/status")
def system_status(request: Request):
    _identity, settings, route = require_pc_access(request, check_pin=True)
    if not any(
        settings[k] for k in ("enabled_files", "enabled_apps", "enabled_power", "enabled_media_stream")
    ):
        raise HTTPException(403, "PC Control features are disabled on the host laptop")
    return pc_host.system_status(settings["allowed_drives"], route)


@router.post("/system/volume")
def system_volume(body: VolumeBody, request: Request):
    identity, _settings, route = require_pc_access(request, feature="enabled_power")
    result = pc_host.set_volume(level=body.level, muted=body.muted, toggle_mute=body.toggle_mute)
    record_audit(
        request.app.state.pool,
        identity["id"],
        route,
        "system.volume",
        target=f"level={body.level},muted={body.muted},toggle={body.toggle_mute}",
        ok=bool(result.get("supported")),
    )
    return result


@router.post("/system/media-key")
def system_media_key(body: MediaKeyBody, request: Request):
    identity, _settings, route = require_pc_access(request, feature="enabled_power")
    try:
        pc_host.send_media_key(body.key)
    except ValueError as error:
        raise HTTPException(400, str(error)) from None
    except OSError as error:
        raise HTTPException(500, str(error)) from None
    record_audit(request.app.state.pool, identity["id"], route, "system.media_key", target=body.key, ok=True)
    return {"ok": True, "key": body.key}


@router.post("/system/brightness")
def system_brightness(body: BrightnessBody, request: Request):
    identity, _settings, route = require_pc_access(request, feature="enabled_power")
    result = pc_host.set_brightness(body.level)
    record_audit(
        request.app.state.pool,
        identity["id"],
        route,
        "system.brightness",
        target=str(body.level),
        ok=bool(result.get("supported")),
    )
    return result


@router.post("/system/power")
def system_power(body: PowerActionBody, request: Request):
    identity, _settings, route = require_pc_access(request, feature="enabled_power")
    pool = request.app.state.pool
    security.check_rate_limit(pool, f"pc-power:{identity['id']}", max_attempts=6, window_s=60, block_s=120)
    if body.action in {"restart", "shutdown"} and not body.confirm:
        raise HTTPException(400, f"Confirmation is required to {body.action} the laptop")
    record_audit(pool, identity["id"], route, f"system.power.{body.action}", ok=True)
    try:
        return pc_host.execute_power_action(body.action)
    except ValueError as error:
        raise HTTPException(400, str(error)) from None
    except OSError as error:
        record_audit(pool, identity["id"], route, f"system.power.{body.action}", ok=False, detail=str(error))
        raise HTTPException(500, str(error)) from None
