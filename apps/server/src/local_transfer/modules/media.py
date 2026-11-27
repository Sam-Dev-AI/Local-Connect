import hashlib
import mimetypes
import os
import re
import tempfile
from pathlib import Path
from uuid import UUID, uuid4

import anyio
from fastapi import APIRouter, Header, HTTPException, Request, Response
from PIL import Image, ImageOps
from starlette.concurrency import run_in_threadpool
from starlette.responses import FileResponse

from ..infrastructure.database import record_change
from .chat import load_message
from .pairing import require_owner, require_session

router = APIRouter(prefix="/api")
MAX_UPLOAD = 10 * 1024**3
INLINE_PHOTOS = {"image/jpeg", "image/png", "image/gif", "image/webp", "image/avif", "image/bmp"}
PLAYABLE = {"video/mp4", "video/webm", "audio/mpeg", "audio/mp4", "audio/ogg", "audio/wav",
            "audio/webm", "audio/flac"}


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


def file_info(path, name, thumbnail):
    mime = mimetypes.guess_type(name)[0] or "application/octet-stream"
    if mime.startswith("image/") and mime != "image/svg+xml":
        try:
            with Image.open(path) as image:
                image.thumbnail((480, 480))
                ImageOps.exif_transpose(image).convert("RGB").save(thumbnail, "WEBP", quality=78)
            return mime, "photo", True
        except (OSError, ValueError, Image.DecompressionBombError):
            return mime, "photo", False
    if mime.startswith(("audio/", "video/")):
        return mime, mime.split("/")[0], False
    document_extensions = {".pdf", ".txt", ".md", ".csv", ".tsv", ".doc", ".docx", ".xlsx", ".xls",
                           ".ppt", ".pptx", ".odt", ".ods", ".rtf", ".epub"}
    return mime, "document" if Path(name).suffix.lower() in document_extensions else "other", False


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
            mime, kind, has_preview = file_info(temp, name, thumb)
            os.replace(temp, target)
            db.execute("INSERT INTO attachments VALUES (%s,%s,%s,%s,%s,%s,%s,%s)",
                       (file_id, message_id, name, size, mime, kind, sha256, has_preview))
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
    with request.app.state.pool.connection() as db:
        item = db.execute("""SELECT a.* FROM attachments a JOIN messages m ON m.id = a.message_id
                             WHERE a.id = %s AND m.deleted_at IS NULL""", (file_id,)).fetchone()
    if not item:
        raise HTTPException(404, "This attachment is unavailable")
    return item


@router.api_route("/files/{file_id}", methods=["GET", "HEAD"])
def download(file_id: UUID, request: Request, inline: bool = False):
    require_session(request)
    item = lookup(request, file_id)
    path = original(request.app.state.library, file_id)
    if not path.is_file():
        raise HTTPException(404, "The file is missing from the host library")
    playable = inline and (item["mime"] in PLAYABLE or (item["has_preview"] and item["mime"] in INLINE_PHOTOS))
    return FileResponse(path, media_type=item["mime"] if playable else "application/octet-stream",
                        filename=item["filename"], content_disposition_type="inline" if playable else "attachment",
                        headers={"ETag": f'"{item["sha256"]}"'})


@router.get("/files/{file_id}/preview")
def thumbnail(file_id: UUID, request: Request):
    require_session(request)
    item = lookup(request, file_id)
    path = preview(request.app.state.library, file_id)
    if not item["has_preview"] or not path.is_file():
        raise HTTPException(404)
    return FileResponse(path, media_type="image/webp")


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
