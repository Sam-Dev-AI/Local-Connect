from datetime import date, datetime, time, timedelta
from uuid import UUID
from zoneinfo import ZoneInfo
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field

from ..infrastructure.archive import archive_day, archive_plan
from ..infrastructure.database import record_change
from .chat import FIELDS, parse_cursor, visible
from .media import original, preview
from .pairing import require_owner, require_session

router = APIRouter(prefix="/api")
KINDS = {"photo", "video", "audio", "document", "other"}


class StorageFolder(BaseModel):
    parent: str | None = Field(default=None, max_length=1024)


class TrashIds(BaseModel):
    ids: list[UUID] = Field(..., min_length=1, max_length=500)


def local_owner(request):
    require_owner(request)
    if not request.client or request.client.host != urlsplit(request.app.state.public_origin).hostname:
        raise HTTPException(403, "Open Library on the host laptop to manage its folder")


@router.get("/library/storage")
def library_storage(request: Request):
    local_owner(request)
    return request.app.state.archive.status()


@router.put("/library/storage")
def set_library_storage(folder: StorageFolder, request: Request):
    local_owner(request)
    archive = request.app.state.archive
    try:
        archive.set_folder(folder.parent)
    except ValueError as error:
        raise HTTPException(400, str(error)) from None
    except OSError:
        raise HTTPException(400, "Local Transfer could not write to that folder") from None
    return archive.status()


@router.get("/library/archive")
def library_archive(request: Request, after: int | None = Query(None, ge=0)):
    device = require_session(request)
    return archive_plan(request.app.state.pool, request.app.state.timezone, after, device['id'])


@router.get("/library/archive/{day}")
def library_archive_day(day: date, request: Request):
    device = require_session(request)
    return archive_day(request.app.state.pool, request.app.state.timezone, day, device['id'])


@router.get("/search")
def search(request: Request, q: str = Query("", max_length=200), kind: str | None = None,
           from_date: date | None = None, until_date: date | None = None,
           before: str | None = None, limit: int = Query(50, ge=1, le=100), files_only: bool = False,
           literal: bool = False, thread_id: UUID | None = None):
    device = require_session(request)
    clauses, params = ['m.deleted_at IS NULL', visible], [device['id'], device['id']]
    if thread_id:
        clauses.append("m.thread_id = %s")
        params.append(thread_id)
    if files_only:
        clauses.append("a.id IS NOT NULL")
    if q.strip():
        text = q.strip()
        escaped = text.replace("!", "!!").replace("%", "!%").replace("_", "!_")
        if files_only:
            clauses.append("a.filename ILIKE %s ESCAPE '!'")
            params.append(f"%{escaped}%")
        elif literal:
            clauses.append("(m.body ILIKE %s ESCAPE '!' OR a.filename ILIKE %s ESCAPE '!')")
            params.extend([f"%{escaped}%"] * 2)
        else:
            clauses.append("(m.search_vector @@ plainto_tsquery('simple', %s) OR a.filename ILIKE %s ESCAPE '!')")
            params.extend([text, f"%{escaped}%"])
    if kind:
        if kind not in KINDS:
            raise HTTPException(400, "Unknown file type")
        clauses.append("a.kind = %s")
        params.append(kind)
    if from_date and until_date and from_date > until_date:
        raise HTTPException(400, "The start date must be on or before the end date")
    zone = ZoneInfo(request.app.state.timezone)
    if from_date:
        clauses.append("m.created_at >= %s")
        params.append(datetime.combine(from_date, time.min, zone))
    if until_date and until_date < date.max:
        clauses.append("m.created_at < %s")
        params.append(datetime.combine(until_date + timedelta(days=1), time.min, zone))
    if before:
        clauses.append("(m.created_at, m.id) < (%s, %s)")
        params.extend(parse_cursor(before))
    with request.app.state.pool.connection() as db:
        return db.execute(FIELDS + " WHERE " + " AND ".join(clauses) +
                          " ORDER BY m.created_at DESC,m.id DESC LIMIT %s", (*params, limit)).fetchall()


@router.get("/trash")
def trash(request: Request):
    device = require_session(request)
    with request.app.state.pool.connection() as db:
        return db.execute(FIELDS + " WHERE m.deleted_at > now() - interval '30 days' AND " + visible +
                          ' ORDER BY m.deleted_at DESC LIMIT 100', (device['id'], device['id'])).fetchall()


def _purge_rows(db, root, rows):
    deleted = 0
    for row in rows:
        if file_id := row["file_id"]:
            try:
                original(root, file_id).unlink(missing_ok=True)
                preview(root, file_id).unlink(missing_ok=True)
            except OSError:
                continue
        db.execute("DELETE FROM messages WHERE id = %s", (row["id"],))
        record_change(db, row["id"])
        deleted += 1
    return deleted


@router.delete("/trash")
def empty_trash(request: Request):
    device = require_session(request)
    root = request.app.state.library
    with request.app.state.pool.connection() as db:
        rows = db.execute(
            """SELECT m.id, a.id AS file_id FROM messages m
               LEFT JOIN attachments a ON a.message_id = m.id
               WHERE m.deleted_at IS NOT NULL AND """ + visible + " FOR UPDATE OF m",
            (device['id'], device['id']),
        ).fetchall()
        deleted = _purge_rows(db, root, rows)
    return {"deleted": deleted}


@router.post("/trash/delete")
def delete_trash_items(payload: TrashIds, request: Request):
    device = require_session(request)
    root = request.app.state.library
    with request.app.state.pool.connection() as db:
        rows = db.execute(
            """SELECT m.id, a.id AS file_id FROM messages m
               LEFT JOIN attachments a ON a.message_id = m.id
               WHERE m.id = ANY(%s) AND m.deleted_at IS NOT NULL AND """ + visible + " FOR UPDATE OF m",
            (payload.ids, device['id'], device['id']),
        ).fetchall()
        deleted = _purge_rows(db, root, rows)
    return {"deleted": deleted}


@router.delete("/messages/{message_id}")
def delete(message_id: UUID, request: Request):
    return set_trash(message_id, request, True)


@router.post("/messages/{message_id}/restore")
def restore(message_id: UUID, request: Request):
    return set_trash(message_id, request, False)


def set_trash(message_id, request, deleted):
    device = require_session(request)
    access = (message_id, device['id'], device['id'])
    with request.app.state.pool.connection() as db:
        if deleted:
            row = db.execute("""UPDATE messages m SET deleted_at = now()
                                WHERE id = %s AND deleted_at IS NULL AND """ + visible + ' RETURNING id', access).fetchone()
        else:
            row = db.execute("""UPDATE messages m SET deleted_at = NULL
                WHERE id = %s AND deleted_at > now() - interval '30 days' AND """ + visible + ' RETURNING id', access).fetchone()
        if not row:
            raise HTTPException(404, "This item is unavailable")
        record_change(db, message_id)
    return Response(status_code=204)


def purge(pool, root):
    with pool.connection() as db:
        rows = db.execute("""SELECT m.id, a.id AS file_id FROM messages m
            LEFT JOIN attachments a ON a.message_id = m.id
            WHERE m.deleted_at <= now() - interval '30 days'
            ORDER BY m.deleted_at LIMIT 50 FOR UPDATE OF m SKIP LOCKED""").fetchall()
        for row in rows:
            if file_id := row["file_id"]:
                try:
                    original(root, file_id).unlink(missing_ok=True)
                    preview(root, file_id).unlink(missing_ok=True)
                except OSError:
                    continue
            db.execute("DELETE FROM messages WHERE id = %s", (row["id"],))
            record_change(db, row["id"])
