from __future__ import annotations

import asyncio
import os
import re
import secrets
import subprocess
from contextlib import suppress
from pathlib import Path
from typing import Literal
from urllib.parse import quote

import anyio
from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool
from starlette.responses import StreamingResponse

from ..infrastructure import pc_host, security
from . import pc_control

router = APIRouter(prefix="/api/pc/stream")

STREAM_TICKET_MINUTES = 30
STREAM_CHUNK_BYTES = 256 * 1024
_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")


class StreamTicketBody(BaseModel):
    path: str = Field(min_length=1, max_length=1024)


def parse_range_header(range_header: str, file_size: int) -> tuple[int, int]:
    if file_size <= 0:
        raise ValueError("Empty file")
    cleaned = (range_header or "").strip()
    if "," in cleaned:
        raise ValueError("Multiple ranges are not supported")
    match = _RANGE_RE.match(cleaned)
    if not match:
        raise ValueError("Invalid Range header")
    start_str, end_str = match.groups()
    if not start_str and not end_str:
        raise ValueError("Empty Range header")
    if start_str and end_str:
        start = int(start_str)
        end = int(end_str)
    elif start_str:
        start = int(start_str)
        end = file_size - 1
    else:
        suffix = int(end_str)
        if suffix <= 0:
            raise ValueError("Invalid suffix range")
        start = max(0, file_size - suffix)
        end = file_size - 1
    if start < 0 or end < start or start >= file_size:
        raise ValueError("Range not satisfiable")
    end = min(end, file_size - 1)
    return start, end


def cleanup_expired_tickets(pool) -> int:
    with pool.connection() as db:
        rows = db.execute("DELETE FROM pc_stream_tickets WHERE expires_at <= now() RETURNING token_hash").fetchall()
    return len(rows)


def _available_qualities(kind: str, native_playable: bool, ffmpeg_available: bool) -> list[str]:
    qualities: list[str] = []
    if native_playable:
        qualities.append("original")
    if ffmpeg_available:
        if kind == "video":
            qualities.extend(["720p", "480p", "audio-low"])
        elif kind == "audio":
            qualities.append("audio-low")
    return qualities


@router.post("/ticket")
def issue_stream_ticket(body: StreamTicketBody, request: Request):
    identity, settings, route = pc_control.require_pc_access(request, feature="enabled_media_stream")
    target = pc_host.resolve_allowed_path(body.path, settings["allowed_drives"], must_exist=True, allow_root=False)
    if not target.is_file():
        raise HTTPException(400, "Only files can be streamed")
    meta = pc_host.classify_file(target, False)
    if not meta["streamable"]:
        raise HTTPException(415, "This file is not a supported audio or video format")
    st = target.stat()
    pool = request.app.state.pool
    cleanup_expired_tickets(pool)
    ticket = secrets.token_urlsafe(32)
    with pool.connection() as db:
        row = db.execute(
            """
            INSERT INTO pc_stream_tickets (token_hash, device_id, session_token_hash, file_path, expires_at)
            VALUES (%s, %s, %s, %s, now() + make_interval(mins => %s))
            RETURNING expires_at
            """,
            (security.digest(ticket), identity["id"], identity["token_hash"], str(target), STREAM_TICKET_MINUTES),
        ).fetchone()
    pc_control.record_audit(pool, identity["id"], route, "media.ticket", target=str(target), ok=True)
    ffmpeg_available = pc_host.find_ffmpeg(request.app.state.runtime) is not None
    return {
        "ticket": ticket,
        "expires_at": row["expires_at"],
        "path": str(target),
        "name": target.name,
        "size": int(st.st_size),
        "mime": meta["mime"],
        "media_kind": meta["kind"],
        "native_playable": meta["native_playable"],
        "ffmpeg_available": ffmpeg_available,
        "available_qualities": _available_qualities(meta["kind"], meta["native_playable"], ffmpeg_available),
    }


@router.get("/playlist")
def stream_playlist(request: Request, path: str = Query(..., min_length=1, max_length=1024)):
    _identity, settings, _route = pc_control.require_pc_access(request, feature="enabled_media_stream")
    target = pc_host.resolve_allowed_path(path, settings["allowed_drives"], must_exist=True, allow_root=False)
    if not target.is_file():
        raise HTTPException(400, "Path must be a file")
    meta = pc_host.classify_file(target, False)
    if meta["kind"] not in {"audio", "video"}:
        raise HTTPException(415, "This file is not an audio or video file")
    media_kind = meta["kind"]
    siblings: list[dict] = []
    try:
        with os.scandir(target.parent) as scan:
            for entry in scan:
                try:
                    if not entry.is_file(follow_symlinks=False):
                        continue
                    item_path = Path(entry.path)
                    item_meta = pc_host.classify_file(item_path, False)
                    if item_meta["kind"] != media_kind:
                        continue
                    st = entry.stat(follow_symlinks=False)
                    siblings.append(pc_host.entry_info(item_path, st=st, is_dir=False))
                except OSError:
                    continue
    except OSError as error:
        raise HTTPException(400, f"Could not read folder playlist: {error}") from None

    siblings.sort(key=lambda item: item["name"].lower())
    target_key = os.path.normcase(str(target))
    current_index = next(
        (idx for idx, item in enumerate(siblings) if os.path.normcase(item["path"]) == target_key),
        0,
    )
    return {
        "folder": str(target.parent),
        "media_kind": media_kind,
        "current_index": current_index,
        "items": siblings,
    }


def _resolve_ticket(pool, raw_ticket: str) -> tuple[dict, dict]:
    if not raw_ticket or len(raw_ticket) > 128:
        raise HTTPException(401, "Invalid stream ticket")
    token_hash = security.digest(raw_ticket)
    with pool.connection() as db:
        row = db.execute(
            """
            SELECT t.file_path, t.device_id, d.is_owner
            FROM pc_stream_tickets t
            JOIN sessions s ON s.token_hash = t.session_token_hash
            JOIN devices d ON d.id = t.device_id
            WHERE t.token_hash = %s
              AND t.expires_at > now()
              AND s.expires_at > now()
              AND d.revoked_at IS NULL
            """,
            (token_hash,),
        ).fetchone()
    if not row:
        raise HTTPException(401, "Stream ticket expired or invalid")
    settings = pc_control.get_settings(pool)
    if not settings["enabled_media_stream"]:
        raise HTTPException(403, "Media streaming is disabled on the host laptop")
    return row, settings


def _content_disposition_inline(filename: str) -> str:
    ascii_name = filename.encode("ascii", errors="ignore").decode("ascii").replace('"', "_") or "media"
    encoded = quote(filename, safe="")
    return f"inline; filename=\"{ascii_name}\"; filename*=utf-8''{encoded}"


async def _file_range_generator(path: Path, start: int, end: int):
    remaining = end - start + 1
    async with await anyio.open_file(path, "rb") as stream:
        if start > 0:
            await stream.seek(start)
        while remaining > 0:
            to_read = min(STREAM_CHUNK_BYTES, remaining)
            chunk = await stream.read(to_read)
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk


def _build_ffmpeg_args(
    ffmpeg: Path,
    source: Path,
    quality: str,
    start_s: float | None,
) -> tuple[list[str], str]:
    args = [str(ffmpeg), "-hide_banner", "-loglevel", "error"]
    if start_s is not None and start_s > 0:
        args.extend(["-ss", f"{start_s:.3f}"])
    args.extend(["-i", str(source)])
    if quality == "audio-low":
        args.extend(["-vn", "-c:a", "libmp3lame", "-b:a", "96k", "-ac", "2", "-f", "mp3", "pipe:1"])
        return args, "audio/mpeg"
    if quality == "480p":
        args.extend([
            "-vf", "scale=-2:'min(480,ih)'",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-b:a", "96k", "-ac", "2",
            "-movflags", "frag_keyframe+empty_moov+default_base_moof",
            "-f", "mp4", "pipe:1",
        ])
        return args, "video/mp4"
    # 720p or original transcode for non-native containers
    args.extend([
        "-vf", "scale=-2:'min(720,ih)'",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k", "-ac", "2",
        "-movflags", "frag_keyframe+empty_moov+default_base_moof",
        "-f", "mp4", "pipe:1",
    ])
    return args, "video/mp4"


@router.api_route("", methods=["GET", "HEAD"])
async def stream_media(
    request: Request,
    ticket: str | None = Query(None, max_length=128),
    path: str | None = Query(None, max_length=1024),
    quality: Literal["original", "720p", "480p", "audio-low"] = "original",
    start: float | None = Query(None, ge=0),
):
    if ticket:
        ticket_row, settings = await run_in_threadpool(_resolve_ticket, request.app.state.pool, ticket)
        raw_path = ticket_row["file_path"]
    else:
        _identity, settings, _route = await run_in_threadpool(
            pc_control.require_pc_access,
            request,
            feature="enabled_media_stream",
        )
        if not path:
            raise HTTPException(400, "Provide a media path or stream ticket")
        raw_path = path

    target = await run_in_threadpool(
        pc_host.resolve_allowed_path,
        raw_path,
        settings["allowed_drives"],
        must_exist=True,
        allow_root=False,
    )
    if not target.is_file():
        raise HTTPException(400, "Only files can be streamed")
    meta = pc_host.classify_file(target, False)
    if not meta["streamable"]:
        raise HTTPException(415, "This file is not a supported audio or video format")

    # Direct HTTP Range streaming for browser-native formats at original quality.
    if quality == "original" and meta["native_playable"]:
        st = target.stat()
        file_size = int(st.st_size)
        mime = meta["mime"]
        headers = {
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-store",
            "ETag": f'W/"{st.st_mtime_ns}-{file_size}"',
            "Content-Disposition": _content_disposition_inline(target.name),
        }
        range_header = request.headers.get("range")
        if range_header:
            try:
                range_start, range_end = parse_range_header(range_header, file_size)
            except ValueError:
                return Response(
                    status_code=416,
                    headers={"Content-Range": f"bytes */{file_size}", "Accept-Ranges": "bytes", "Cache-Control": "no-store"},
                )
            length = range_end - range_start + 1
            headers["Content-Range"] = f"bytes {range_start}-{range_end}/{file_size}"
            headers["Content-Length"] = str(length)
            status_code = 206
        else:
            range_start = 0
            range_end = file_size - 1
            headers["Content-Length"] = str(file_size)
            status_code = 200

        if request.method == "HEAD":
            return Response(status_code=status_code, headers=headers, media_type=mime)
        if file_size == 0:
            return Response(status_code=200, headers=headers, media_type=mime, content=b"")
        return StreamingResponse(
            _file_range_generator(target, range_start, range_end),
            status_code=status_code,
            headers=headers,
            media_type=mime,
        )

    # Transcode path (non-native containers or mobile data-saver quality presets).
    ffmpeg = pc_host.find_ffmpeg(request.app.state.runtime)
    if ffmpeg is None:
        raise HTTPException(
            415,
            "Transcoding requires ffmpeg. Download the file or open it with an external player.",
        )
    cmd, out_mime = _build_ffmpeg_args(ffmpeg, target, quality, start)
    headers = {
        "Cache-Control": "no-store",
        "Content-Disposition": _content_disposition_inline(target.name),
    }
    if request.method == "HEAD":
        return Response(status_code=200, headers=headers, media_type=out_mime)

    no_window = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    proc = await asyncio.create_subprocess_exec(
        *cmd,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        stdin=asyncio.subprocess.DEVNULL,
        creationflags=no_window,
    )

    async def transcode_generator():
        try:
            assert proc.stdout is not None
            while True:
                chunk = await proc.stdout.read(64 * 1024)
                if not chunk:
                    break
                yield chunk
        finally:
            if proc.returncode is None:
                with suppress(ProcessLookupError):
                    proc.terminate()
                try:
                    await asyncio.wait_for(proc.wait(), timeout=2.0)
                except asyncio.TimeoutError:
                    with suppress(ProcessLookupError):
                        proc.kill()
                    with suppress(Exception):
                        await proc.wait()

    return StreamingResponse(transcode_generator(), status_code=200, headers=headers, media_type=out_mime)
