import hashlib
import os
import threading
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool
from starlette.responses import StreamingResponse

from ..infrastructure.database import record_change
from . import media
from .chat import load_message
from .pairing import OWNER_ID, require_owner, require_session
from .threads import resolve_thread, touch_thread

router = APIRouter(prefix="/api")
CHUNK = 4 * 1024**2
DIRECT_MAX = 8 * 1024**2
SPEED_BYTES = 32 * 1024**2
SPEED_BLOCK = os.urandom(256 * 1024)
_stage_locks: dict[UUID, threading.Lock] = {}
_stage_locks_guard = threading.Lock()


def _stage_lock(transfer_id: UUID) -> threading.Lock:
    with _stage_locks_guard:
        lock = _stage_locks.get(transfer_id)
        if lock is None:
            lock = threading.Lock()
            _stage_locks[transfer_id] = lock
        return lock


class TransferDraft(BaseModel):
    filename: str = Field(min_length=1, max_length=1024)
    size: int = Field(ge=0, le=media.MAX_UPLOAD)
    recipient_id: UUID | None = None
    batch_id: UUID | None = None
    thread_id: UUID | None = None


class Digest(BaseModel):
    sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")


class Preferences(BaseModel):
    default_phone: UUID | None


def path_for(request, transfer_id):
    return request.app.state.library / "incoming" / f"transfer-{transfer_id}.part"


def owned(db, transfer_id, sender, lock=False):
    suffix = " FOR UPDATE" if lock else ""
    row = db.execute("SELECT * FROM transfers WHERE id = %s AND sender_id = %s" + suffix,
                     (transfer_id, sender["id"])).fetchone()
    if not row:
        raise HTTPException(404, "Transfer unavailable")
    return row


def active_phone(db, phone_id):
    return db.execute("SELECT id FROM devices WHERE id = %s AND NOT is_owner AND revoked_at IS NULL",
                      (phone_id,)).fetchone()


def preferred_phone(db):
    row = db.execute("""SELECT d.id FROM devices d
        LEFT JOIN transfer_preferences p ON p.default_phone = d.id
        WHERE NOT d.is_owner AND d.revoked_at IS NULL
        ORDER BY (p.default_phone IS NOT NULL) DESC, d.paired_at DESC LIMIT 1""").fetchone()
    return row["id"] if row else None


@router.get("/transfers/preferences")
def preferences(request: Request):
    require_owner(request)
    with request.app.state.pool.connection() as db:
        return {"default_phone": preferred_phone(db)}


@router.put("/transfers/preferences")
def change_preferences(body: Preferences, request: Request):
    require_owner(request)
    with request.app.state.pool.connection() as db:
        if body.default_phone and not active_phone(db, body.default_phone):
            raise HTTPException(404, "That phone is no longer paired")
        db.execute("""INSERT INTO transfer_preferences (default_phone) VALUES (%s)
            ON CONFLICT (id) DO UPDATE SET default_phone = excluded.default_phone""", (body.default_phone,))
        return {"default_phone": preferred_phone(db)}


def snapshot(db, row, include_chunks=False):
    result = {"offset": row["uploaded"], "state": row["state"],
              "message": load_message(db, row["id"]) if row["state"] == "complete" else None}
    if include_chunks and row["state"] == "open":
        rows = db.execute(
            "SELECT chunk_offset, chunk_length FROM transfer_chunks WHERE transfer_id = %s ORDER BY chunk_offset",
            (row["id"],),
        ).fetchall()
        result["chunks"] = [[c["chunk_offset"], c["chunk_length"]] for c in rows]
    return result


def _resolve_recipient(db, sender, recipient_id):
    if sender["is_owner"]:
        recipient = recipient_id or preferred_phone(db)
        if not recipient or not active_phone(db, recipient):
            raise HTTPException(409, "Pair or choose a phone before sending")
        return recipient
    if recipient_id and recipient_id != OWNER_ID:
        raise HTTPException(403, "This device can only send to the laptop")
    return OWNER_ID


@router.post("/transfers/direct/{transfer_id}")
async def direct_upload(
    transfer_id: UUID,
    request: Request,
    filename: str = Query(min_length=1, max_length=1024),
    recipient_id: UUID | None = Query(None),
    batch_id: UUID | None = Query(None),
    thread_id: UUID | None = Query(None),
    sha256: str | None = Query(None, pattern=r"^[0-9a-f]{64}$"),
):
    sender = await run_in_threadpool(require_session, request)
    data = bytearray()
    digest = hashlib.sha256()
    async for block in request.stream():
        if len(data) + len(block) > DIRECT_MAX:
            raise HTTPException(413, "Direct upload exceeds 8 MiB limit")
        data.extend(block)
        digest.update(block)
    checksum = digest.hexdigest()
    if sha256 and checksum != sha256:
        raise HTTPException(422, "File integrity check failed")
    return await run_in_threadpool(
        _save_direct, request, sender, transfer_id, filename, recipient_id, batch_id, thread_id, data, checksum
    )


def _save_direct(request, sender, transfer_id, filename, recipient_id, batch_id, thread_id, data, checksum):
    safe = media.safe_name(filename)
    size = len(data)
    root = request.app.state.library
    with request.app.state.pool.connection() as db:
        earlier = db.execute("SELECT * FROM transfers WHERE id = %s", (transfer_id,)).fetchone()
        if earlier:
            row = owned(db, transfer_id, sender)
            if row["state"] == "complete":
                return snapshot(db, row)
            if row["state"] == "cancelled":
                return snapshot(db, row)
            raise HTTPException(409, "This transfer ID is already in progress")
        recipient = _resolve_recipient(db, sender, recipient_id)
        target_thread = resolve_thread(db, thread_id)
        target = media.original(root, transfer_id)
        target.parent.mkdir(parents=True, exist_ok=True)
        temp = path_for(request, transfer_id)
        try:
            with temp.open("wb") as stream:
                stream.write(data)
                stream.flush()
            os.replace(temp, target)
        except OSError as error:
            temp.unlink(missing_ok=True)
            if error.errno == 28 or getattr(error, "winerror", None) in {39, 112}:
                raise HTTPException(507, "The laptop library drive is full") from error
            raise
        db.execute(
            """INSERT INTO transfers (id, sender_id, recipient_id, batch_id, thread_id, filename, size, uploaded, state)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s,'complete')""",
            (transfer_id, sender["id"], recipient, batch_id, target_thread, safe, size, size),
        )
        if not db.execute(
            """INSERT INTO messages (id, device_id, recipient_id, batch_id, thread_id)
               VALUES (%s,%s,%s,%s,%s) ON CONFLICT (id) DO NOTHING RETURNING id""",
            (transfer_id, sender["id"], recipient, batch_id, target_thread),
        ).fetchone():
            raise HTTPException(409, "This message ID is already in use")
        mime, kind, has_preview, width, height = media.build_preview_sync(root, transfer_id, safe, target)
        db.execute(
            """INSERT INTO attachments
               (id, message_id, filename, size, mime, kind, sha256, has_preview, preview_pending, width, height)
               VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
            (transfer_id, transfer_id, safe, size, mime, kind, checksum, has_preview, kind == "photo" and not has_preview, width, height),
        )
        touch_thread(db, target_thread)
        record_change(db, transfer_id)
        return {"offset": size, "state": "complete", "message": load_message(db, transfer_id)}


@router.put("/transfers/{transfer_id}")
def begin(transfer_id: UUID, body: TransferDraft, request: Request):
    sender = require_session(request)
    with request.app.state.pool.connection() as db:
        earlier = db.execute("SELECT * FROM transfers WHERE id = %s", (transfer_id,)).fetchone()
        if not earlier:
            if sender["is_owner"]:
                recipient = body.recipient_id or preferred_phone(db)
                if not recipient or not active_phone(db, recipient):
                    raise HTTPException(409, "Pair or choose a phone before sending")
            else:
                if body.recipient_id and body.recipient_id != OWNER_ID:
                    raise HTTPException(403, "This device can only send to the laptop")
                recipient = OWNER_ID
            target_thread = resolve_thread(db, body.thread_id)
            db.execute("""INSERT INTO transfers (id, sender_id, recipient_id, batch_id, thread_id, filename, size)
                VALUES (%s,%s,%s,%s,%s,%s,%s) ON CONFLICT (id) DO NOTHING""",
                (transfer_id, sender["id"], recipient, body.batch_id, target_thread, media.safe_name(body.filename), body.size))
        row = owned(db, transfer_id, sender)
        if row['state'] == 'cancelled':
            return snapshot(db, row)
        if (row["size"] != body.size or row["filename"] != media.safe_name(body.filename)
                or row["batch_id"] != body.batch_id or body.recipient_id not in {None, row["recipient_id"]}):
            raise HTTPException(409, "This transfer ID belongs to a different file")
        return snapshot(db, row, include_chunks=True)


@router.get("/transfers/{transfer_id}")
def status(transfer_id: UUID, request: Request):
    sender = require_session(request)
    with request.app.state.pool.connection() as db:
        return snapshot(db, owned(db, transfer_id, sender))


@router.put("/transfers/{transfer_id}/chunk")
@router.patch("/transfers/{transfer_id}")
async def append(transfer_id: UUID, request: Request, offset: int = Query(ge=0),
                 sha256: str | None = Query(None, pattern=r'^[0-9a-f]{64}$'),
                 parallel: bool = Query(False)):
    sender = await run_in_threadpool(require_session, request)
    data = bytearray()
    async for block in request.stream():
        if len(data) + len(block) > CHUNK:
            raise HTTPException(413, "A transfer chunk can be at most 4 MiB")
        data.extend(block)
    if not data:
        raise HTTPException(400, "The transfer chunk is empty")
    if sha256 and hashlib.sha256(data).hexdigest() != sha256:
        raise HTTPException(422, "File integrity check failed")
    return await run_in_threadpool(append_chunk, request, sender, transfer_id, offset, data, parallel)


def append_chunk(request, sender, transfer_id, offset, data, parallel=False):
    stage = path_for(request, transfer_id)
    if parallel:
        with request.app.state.pool.connection() as db:
            row = owned(db, transfer_id, sender)
            if row["state"] != "open":
                return snapshot(db, row)
            end = offset + len(data)
            if end > row["size"]:
                raise HTTPException(422, "The chunk exceeds the declared file size")
        try:
            with _stage_lock(transfer_id):
                if not stage.exists():
                    with stage.open("wb") as init_stream:
                        if row["size"] > 0:
                            init_stream.truncate(row["size"])
                with stage.open("r+b") as stream:
                    stream.seek(offset)
                    stream.write(data)
        except OSError as error:
            if error.errno == 28 or getattr(error, "winerror", None) in {39, 112}:
                raise HTTPException(507, "The laptop library drive is full") from error
            raise
        with request.app.state.pool.connection() as db:
            db.execute(
                """INSERT INTO transfer_chunks (transfer_id, chunk_offset, chunk_length)
                   VALUES (%s, %s, %s) ON CONFLICT (transfer_id, chunk_offset) DO UPDATE SET chunk_length = excluded.chunk_length""",
                (transfer_id, offset, len(data)),
            )
            total = db.execute(
                """UPDATE transfers SET uploaded = COALESCE((SELECT SUM(chunk_length) FROM transfer_chunks WHERE transfer_id = %s), 0),
                   updated_at = now() WHERE id = %s AND state = 'open' RETURNING uploaded""",
                (transfer_id, transfer_id),
            ).fetchone()
            return {"offset": total["uploaded"] if total else row["size"], "state": "open", "message": None}

    with request.app.state.pool.connection() as db:
        row = owned(db, transfer_id, sender, lock=True)
        if row["state"] != "open" or offset != row["uploaded"]:
            return snapshot(db, row)
        end = offset + len(data)
        if end > row["size"]:
            raise HTTPException(422, "The chunk exceeds the declared file size")
        try:
            with stage.open("r+b" if stage.exists() else "w+b") as stream:
                if stream.seek(0, os.SEEK_END) < offset:
                    raise HTTPException(409, "The staged file is missing data")
                stream.seek(offset)
                stream.write(data)
                stream.truncate()
        except OSError as error:
            if error.errno == 28 or getattr(error, "winerror", None) in {39, 112}:
                raise HTTPException(507, "The laptop library drive is full") from error
            raise
        db.execute("UPDATE transfers SET uploaded = %s, updated_at = now() WHERE id = %s", (end, transfer_id))
        return {"offset": end, "state": "open", "message": None}


def _chunks_complete(db, transfer_id: UUID, size: int) -> bool:
    if size == 0:
        return True
    rows = db.execute(
        "SELECT chunk_offset, chunk_length FROM transfer_chunks WHERE transfer_id = %s ORDER BY chunk_offset",
        (transfer_id,),
    ).fetchall()
    if not rows:
        return False
    covered = 0
    for row in rows:
        start = row["chunk_offset"]
        end = start + row["chunk_length"]
        if start > covered:
            return False
        if end > covered:
            covered = end
    return covered >= size


@router.post("/transfers/{transfer_id}/finish")
def finish(transfer_id: UUID, body: Digest, request: Request):
    sender = require_session(request)
    root = request.app.state.library
    with request.app.state.pool.connection() as db:
        row = owned(db, transfer_id, sender, lock=True)
        if row["state"] == "complete":
            return snapshot(db, row)
        parallel_done = row["state"] == "open" and _chunks_complete(db, transfer_id, row["size"])
        if row["state"] != "open" or (row["uploaded"] != row["size"] and not parallel_done):
            raise HTTPException(409, "The upload is incomplete")
        if not sender["is_owner"] or active_phone(db, row["recipient_id"]):
            stage = path_for(request, transfer_id)
            target = media.original(root, transfer_id)
            if not row["size"] and not target.exists():
                stage.touch(exist_ok=True)
            source = stage if stage.exists() else target
            if not source.is_file() or source.stat().st_size != row["size"]:
                raise HTTPException(409, "The staged file is incomplete")
            with source.open("r+b") as stream:
                os.fsync(stream.fileno())
                checksum = hashlib.file_digest(stream, "sha256").hexdigest()
            if body.sha256 and checksum != body.sha256:
                raise HTTPException(422, "File integrity check failed")
            if not db.execute("""INSERT INTO messages (id, device_id, recipient_id, batch_id, thread_id)
                VALUES (%s,%s,%s,%s,%s) ON CONFLICT (id) DO NOTHING RETURNING id""",
                (transfer_id, sender["id"], row["recipient_id"], row["batch_id"], row["thread_id"])).fetchone():
                raise HTTPException(409, "This message ID is already in use")
            if source != target:
                target.parent.mkdir(parents=True, exist_ok=True)
                os.replace(source, target)
            mime, kind, has_preview, width, height = media.build_preview_sync(root, transfer_id, row["filename"], target)
            db.execute("""INSERT INTO attachments
                (id, message_id, filename, size, mime, kind, sha256, has_preview, preview_pending, width, height)
                VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
                (transfer_id, transfer_id, row["filename"], row["size"], mime, kind, checksum, has_preview, kind == "photo" and not has_preview, width, height))
            db.execute("UPDATE transfers SET uploaded = %s, state = 'complete', updated_at = now() WHERE id = %s",
                       (row["size"], transfer_id))
            db.execute("DELETE FROM transfer_chunks WHERE transfer_id = %s", (transfer_id,))
            touch_thread(db, row["thread_id"])
            record_change(db, transfer_id)
            with _stage_locks_guard:
                _stage_locks.pop(transfer_id, None)
            return {"offset": row["size"], "state": "complete", "message": load_message(db, transfer_id)}
        raise HTTPException(409, "That phone is no longer paired")


@router.delete("/transfers/{transfer_id}", status_code=204)
def cancel(transfer_id: UUID, request: Request):
    sender = require_session(request)
    with request.app.state.pool.connection() as db:
        db.execute("""INSERT INTO transfers (id, sender_id, filename, size, state)
            VALUES (%s,%s,'',0,'cancelled') ON CONFLICT (id) DO NOTHING""", (transfer_id, sender["id"]))
        row = owned(db, transfer_id, sender, lock=True)
        if row["state"] == "complete":
            raise HTTPException(409, "This transfer already finished")
        db.execute("UPDATE transfers SET state = 'cancelled', updated_at = now() WHERE id = %s", (transfer_id,))
    path_for(request, transfer_id).unlink(missing_ok=True)
    return Response(status_code=204)


@router.post("/messages/{message_id}/receipt", status_code=204)
def receipt(message_id: UUID, request: Request):
    recipient = require_session(request)
    with request.app.state.pool.connection() as db:
        row = db.execute("""SELECT recipient_id, delivered_at FROM messages
            WHERE id = %s AND deleted_at IS NULL FOR UPDATE""", (message_id,)).fetchone()
        if not row or row["recipient_id"] != recipient["id"]:
            raise HTTPException(404, "Message unavailable")
        if not row["delivered_at"]:
            db.execute("UPDATE messages SET delivered_at = now() WHERE id = %s", (message_id,))
            record_change(db, message_id)
    return Response(status_code=204)


def cleanup(pool, root):
    with pool.connection() as db:
        rows = db.execute("""SELECT id FROM transfers WHERE state = 'open'
            AND updated_at < now() - interval '7 days' LIMIT 100 FOR UPDATE SKIP LOCKED""").fetchall()
        for row in rows:
            (root / "incoming" / f"transfer-{row['id']}.part").unlink(missing_ok=True)
            # The staged file may already have been promoted by a transaction whose commit failed.
            if not load_message(db, row["id"]):
                media.original(root, row["id"]).unlink(missing_ok=True)
            db.execute("DELETE FROM transfers WHERE id = %s", (row["id"],))


@router.get("/speed/download")
def speed_download(request: Request):
    require_session(request)
    return StreamingResponse((SPEED_BLOCK for _ in range(SPEED_BYTES // len(SPEED_BLOCK))),
        media_type="application/octet-stream", headers={"Content-Length": str(SPEED_BYTES)})


@router.post("/speed/upload")
async def speed_upload(request: Request):
    await run_in_threadpool(require_session, request)
    total = 0
    async for block in request.stream():
        total += len(block)
        if total > SPEED_BYTES:
            raise HTTPException(413, "Speed test limit exceeded")
    return {"bytes": total}

