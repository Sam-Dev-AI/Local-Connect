import asyncio
import hashlib
import logging
import mimetypes
import os
import re
import subprocess
from zoneinfo import ZoneInfo
from pathlib import Path
from uuid import UUID, uuid4

import anyio
from fastapi import APIRouter, Header, HTTPException, Request, Response
from PIL import Image, ImageOps
from starlette.concurrency import run_in_threadpool
from starlette.responses import FileResponse

from ..infrastructure.database import record_change
from .chat import load_message, visible
from .pairing import require_owner, require_session

router = APIRouter(prefix="/api")
MAX_UPLOAD = 10 * 1024**3
INLINE_PHOTOS = {"image/jpeg", "image/png", "image/gif", "image/webp", "image/avif", "image/bmp",
                 "image/x-icon", "image/vnd.microsoft.icon"}
PLAYABLE = {"video/mp4", "video/webm", "video/ogg", "video/quicktime", "audio/mpeg", "audio/mp4",
            "audio/wav", "audio/x-wav", "audio/ogg", "audio/webm", "audio/flac", "audio/x-flac",
            "audio/aac", "audio/x-m4a"}
INLINE_DOCUMENTS = {
    ".pdf": "application/pdf",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
}
INLINE_TYPES = INLINE_PHOTOS | PLAYABLE | set(INLINE_DOCUMENTS.values())


def original(root, file_id):
    return root / "originals" / file_id.hex[:2] / str(file_id)


def preview(root, file_id):
    return root / "previews" / file_id.hex[:2] / f"{file_id}.webp"


def safe_name(name):
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name).strip(" .")[:180].rstrip(" .")
    if not name:
        return "attachment"
    if re.fullmatch(r"CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]", name.split(".")[0], re.I):
        return "_" + name
    return name


def file_kind(name):
    mime = mimetypes.guess_type(name)[0] or "application/octet-stream"
    if mime.startswith("image/") and mime != "image/svg+xml":
        return mime, "photo"
    if mime.startswith(("audio/", "video/")):
        return mime, mime.split("/")[0]
    document_extensions = {".pdf", ".txt", ".md", ".csv", ".tsv", ".doc", ".docx", ".xlsx", ".xls",
                           ".ppt", ".pptx", ".odt", ".ods", ".rtf", ".epub"}
    return mime, "document" if Path(name).suffix.lower() in document_extensions else "other"


def file_info(path, name, thumbnail):
    mime, kind = file_kind(name)
    if kind == "photo":
        try:
            with Image.open(path) as image:
                image = ImageOps.exif_transpose(image)
                width, height = image.size
                image.thumbnail((1280, 1280))
                image.convert("RGB").save(thumbnail, "WEBP", quality=88)
            return mime, "photo", True, width, height
        except (OSError, ValueError, Image.DecompressionBombError):
            return mime, "photo", False, None, None
    return mime, kind, False, None, None


def build_preview_sync(root, file_id, filename, source_path):
    """Build WebP preview atomically and return (mime, kind, has_preview, width, height)."""
    mime, kind = file_kind(filename)
    if kind != "photo":
        return mime, kind, False, None, None
    thumb_path = preview(root, file_id)
    thumb_path.parent.mkdir(parents=True, exist_ok=True)
    temp = thumb_path.with_suffix(".webp.tmp")
    try:
        mime, kind, has_preview, width, height = file_info(source_path, filename, temp)
        if has_preview and temp.is_file():
            os.replace(temp, thumb_path)
            return mime, kind, True, width, height
        return mime, kind, False, width, height
    except Exception:
        logging.getLogger(__name__).warning("Synchronous preview generation failed for %s", file_id, exc_info=True)
        return mime, kind, False, None, None
    finally:
        temp.unlink(missing_ok=True)


def make_pending_preview(pool, root):
    with pool.connection() as db:
        item = db.execute("""SELECT id, message_id, filename FROM attachments
            WHERE preview_pending ORDER BY id LIMIT 1""").fetchone()
    if not item:
        return False
    path = preview(root, item["id"])
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(".tmp")
    try:
        _, _, ready, width, height = file_info(original(root, item["id"]), item["filename"], temp)
        if ready:
            os.replace(temp, path)
        with pool.connection() as db:
            updated = db.execute("""UPDATE attachments SET preview_pending = false, has_preview = %s,
                width = %s, height = %s WHERE id = %s RETURNING id""",
                (ready, width, height, item["id"])).fetchone()
            if updated:
                record_change(db, item["message_id"])
        if not updated:
            path.unlink(missing_ok=True)
    finally:
        temp.unlink(missing_ok=True)
    return True


async def preview_worker(pool, root):
    while True:
        try:
            if await run_in_threadpool(make_pending_preview, pool, root):
                continue
        except Exception:
            logging.getLogger(__name__).exception("Could not build attachment preview")
        await asyncio.sleep(0.5)


def publish(pool, root, sender, temp, message_id, name, size, sha256):
    file_id = uuid4()
    target, thumb = original(root, file_id), preview(root, file_id)
    target.parent.mkdir(parents=True, exist_ok=True)
    thumb.parent.mkdir(parents=True, exist_ok=True)
    try:
        with pool.connection() as db:
            inserted = db.execute("""
                INSERT INTO messages (id, device_id) VALUES (%s,%s)
                ON CONFLICT (id) DO NOTHING RETURNING id
            """, (message_id, sender["id"])).fetchone()
            if not inserted:
                prior = load_message(db, message_id)
                attachment = prior["attachment"]
                if prior["device_id"] == sender["id"] and attachment and attachment["sha256"] == sha256:
                    return prior
                raise HTTPException(409, "This upload ID is already in use")
            mime, kind, has_preview, width, height = file_info(temp, name, thumb)
            os.replace(temp, target)
            db.execute(
                "INSERT INTO attachments (id, message_id, filename, size, mime, kind, sha256, has_preview, width, height) "
                "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                (file_id, message_id, name, size, mime, kind, sha256, has_preview, width, height),
            )
            record_change(db, message_id)
            result = load_message(db, message_id)
        return result
    except Exception:
        # Leave any promoted original for repair if the database commit outcome is unknown.
        raise


@router.put("/uploads/{message_id}", status_code=201)
async def upload(message_id: UUID, request: Request, filename: str,
                 content_length: int | None = Header(None)):
    sender = await run_in_threadpool(require_session, request)
    if content_length is not None and (content_length < 0 or content_length > MAX_UPLOAD):
        raise HTTPException(413, "The file is larger than the 10 GiB upload limit")
    root = request.app.state.library
    temp = root / "incoming" / f"{uuid4()}.part"
    size = 0
    sha = hashlib.sha256()
    try:
        async with await anyio.open_file(temp, "xb") as stream:
            async for chunk in request.stream():
                size += len(chunk)
                if size > MAX_UPLOAD:
                    raise HTTPException(413, "The file is larger than the 10 GiB upload limit")
                sha.update(chunk)
                await stream.write(chunk)
        if content_length is not None and content_length != size:
            raise HTTPException(400, "The upload did not finish")
        return await run_in_threadpool(publish, request.app.state.pool, root, sender, temp,
                                       message_id, safe_name(filename), size, sha.hexdigest())
    except OSError as error:
        if error.errno == 28 or getattr(error, "winerror", None) in {39, 112}:
            raise HTTPException(507, "The laptop library drive is full") from error
        raise
    finally:
        temp.unlink(missing_ok=True)


def lookup(request, file_id):
    identity = require_session(request)
    with request.app.state.pool.connection() as db:
        item = db.execute("""SELECT a.* FROM attachments a JOIN messages m ON m.id = a.message_id
                             WHERE a.id = %s AND m.deleted_at IS NULL AND """ + visible,
                          (file_id, identity['id'], identity['id'])).fetchone()
    if not item:
        raise HTTPException(404, "This attachment is unavailable")
    return item


@router.api_route("/files/{file_id}", methods=["GET", "HEAD"])
def download(file_id: UUID, request: Request, inline: bool = False):
    item = lookup(request, file_id)
    path = original(request.app.state.library, file_id)
    if not path.is_file():
        raise HTTPException(404, "The file is missing from the host library")
    media_type = None
    if inline:
        media_type = INLINE_DOCUMENTS.get(Path(item["filename"]).suffix.lower())
        if not media_type and item["mime"] in INLINE_TYPES:
            media_type = item["mime"]
    return FileResponse(path, media_type=media_type or "application/octet-stream",
                        filename=item["filename"], content_disposition_type="inline" if media_type else "attachment",
                        headers={"ETag": f'"{item["sha256"]}"'})


def _upgrade_preview_if_needed(pool, root, item, thumb_path):
    source = original(root, item["id"])
    if not source.is_file():
        return
    try:
        with Image.open(thumb_path) as existing:
            thumb_max = max(existing.size)
        if thumb_max > 480 and item.get("width") and item.get("height"):
            return
        with Image.open(source) as orig:
            orig = ImageOps.exif_transpose(orig)
            width, height = orig.size
            if thumb_max <= 480 and max(width, height) > thumb_max:
                orig.thumbnail((1280, 1280))
                tmp = thumb_path.with_suffix(".webp.tmp")
                orig.convert("RGB").save(tmp, "WEBP", quality=88)
                os.replace(tmp, thumb_path)
            if not item.get("width") or not item.get("height"):
                with pool.connection() as db:
                    db.execute("UPDATE attachments SET width = %s, height = %s WHERE id = %s",
                               (width, height, item["id"]))
    except (OSError, ValueError, Image.DecompressionBombError):
        pass


@router.get("/files/{file_id}/preview")
def thumbnail(file_id: UUID, request: Request):
    item = lookup(request, file_id)
    root = request.app.state.library
    path = preview(root, file_id)
    source = original(root, file_id)
    if (not item["has_preview"] or not path.is_file()) and item["kind"] == "photo" and source.is_file():
        _, _, ready, width, height = build_preview_sync(root, file_id, item["filename"], source)
        if ready and path.is_file():
            with request.app.state.pool.connection() as db:
                db.execute(
                    "UPDATE attachments SET preview_pending = false, has_preview = true, width = %s, height = %s WHERE id = %s",
                    (width, height, file_id),
                )
            item = dict(item, has_preview=True, width=width, height=height)
        elif item["mime"] in INLINE_PHOTOS:
            return FileResponse(
                source,
                media_type=item["mime"],
                headers={
                    "Cache-Control": "public, max-age=31536000, immutable",
                    "ETag": f'"{item["sha256"]}"',
                },
            )
    if not item["has_preview"] or not path.is_file():
        raise HTTPException(404)
    _upgrade_preview_if_needed(request.app.state.pool, root, item, path)
    return FileResponse(
        path,
        media_type="image/webp",
        headers={
            "Cache-Control": "public, max-age=31536000, immutable",
            "ETag": f'"{item["sha256"]}"',
        },
    )


@router.post("/files/{file_id}/reveal", status_code=204)
def reveal(file_id: UUID, request: Request):
    from .library import local_owner

    local_owner(request)
    item = lookup(request, file_id)
    if os.name != "nt" or not request.app.state.windows_clipboard:
        raise HTTPException(409, "Open this file from the Windows laptop")
    from ..infrastructure.archive import archive_day

    state = request.app.state
    with state.pool.connection() as db:
        added = db.execute("SELECT created_at FROM messages WHERE id = %s", (item["message_id"],)).fetchone()
    if not added:
        raise HTTPException(404, "This attachment is unavailable")
    day = added["created_at"].astimezone(ZoneInfo(state.timezone)).date()
    root = Path(state.archive.status()["path"])
    for entry in archive_day(state.pool, state.timezone, day):
        attachment = entry["attachment"]
        if attachment and attachment["id"] == str(file_id):
            target = root / attachment["path"]
            if target.is_file():
                subprocess.Popen(["explorer.exe", "/select," + str(target)])
                return Response(status_code=204)
    raise HTTPException(409, "The library is still organizing this file. Try again shortly.")


@router.post("/files/{file_id}/clipboard")
def clipboard(file_id: UUID, request: Request):
    require_owner(request)
    item = lookup(request, file_id)
    source = original(request.app.state.library, file_id)
    if os.name != "nt" or not request.app.state.windows_clipboard:
        raise HTTPException(409, "Use Save as to export this file")
    from ..infrastructure.clipboard import copy_file
    try:
        copy_file(source, item["filename"], request.app.state.runtime / "clipboard")
    except OSError as error:
        raise HTTPException(503, "The Windows clipboard is unavailable. Try Save as.") from error
    return Response(status_code=204)
