from datetime import date, datetime, time, timedelta
from uuid import UUID
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Query, Request, Response

from ..infrastructure.database import record_change
from .chat import FIELDS, parse_cursor
from .media import original, preview
from .pairing import require_session

router = APIRouter(prefix="/api")
KINDS = {"photo", "video", "audio", "document", "other"}


@router.get("/search")
def search(request: Request, q: str = Query("", max_length=200), kind: str | None = None,
           from_date: date | None = None, until_date: date | None = None,
           before: str | None = None, limit: int = Query(50, ge=1, le=100)):
    require_session(request)
    clauses, params = ["m.deleted_at IS NULL"], []
    if q.strip():
        text = q.strip()
        escaped = text.replace("!", "!!").replace("%", "!%").replace("_", "!_")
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
    require_session(request)
    with request.app.state.pool.connection() as db:
        return db.execute(FIELDS + """ WHERE m.deleted_at > now() - interval '30 days'
            ORDER BY m.deleted_at DESC LIMIT 100""").fetchall()


@router.delete("/messages/{message_id}")
def delete(message_id: UUID, request: Request):
    return set_trash(message_id, request, True)


@router.post("/messages/{message_id}/restore")
def restore(message_id: UUID, request: Request):
    return set_trash(message_id, request, False)


def set_trash(message_id, request, deleted):
    require_session(request)
    with request.app.state.pool.connection() as db:
        if deleted:
            row = db.execute("""UPDATE messages SET deleted_at = now()
                                WHERE id = %s AND deleted_at IS NULL RETURNING id""", (message_id,)).fetchone()
        else:
            row = db.execute("""UPDATE messages SET deleted_at = NULL
                WHERE id = %s AND deleted_at > now() - interval '30 days' RETURNING id""", (message_id,)).fetchone()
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
