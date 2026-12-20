from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field

from .pairing import require_session

router = APIRouter(prefix="/api")
TEMP_THREAD_ID = UUID("00000000-0000-0000-0000-000000000001")


class ThreadDraft(BaseModel):
    name: str = Field(min_length=1, max_length=60)


def resolve_thread(db, thread_id: UUID | None) -> UUID:
    target = thread_id or TEMP_THREAD_ID
    row = db.execute("SELECT id FROM threads WHERE id = %s AND deleted_at IS NULL", (target,)).fetchone()
    if not row:
        raise HTTPException(404, "This chat is unavailable")
    return row["id"]


def touch_thread(db, thread_id: UUID):
    db.execute("UPDATE threads SET updated_at = now() WHERE id = %s", (thread_id,))


def _thread_select():
    return """
        SELECT t.id, t.name, t.is_default, t.sort_order, t.created_at, t.updated_at,
            (SELECT count(*)::int FROM messages m
             WHERE m.thread_id = t.id AND m.deleted_at IS NULL
               AND (m.recipient_id IS NULL OR m.device_id = %s OR m.recipient_id = %s)) AS message_count,
            (SELECT max(m.created_at) FROM messages m
             WHERE m.thread_id = t.id AND m.deleted_at IS NULL
               AND (m.recipient_id IS NULL OR m.device_id = %s OR m.recipient_id = %s)) AS last_message_at,
            (SELECT COALESCE(NULLIF(trim(m.body), ''), a.filename)
             FROM messages m LEFT JOIN attachments a ON a.message_id = m.id
             WHERE m.thread_id = t.id AND m.deleted_at IS NULL
               AND (m.recipient_id IS NULL OR m.device_id = %s OR m.recipient_id = %s)
             ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_preview
        FROM threads t
    """


@router.get("/threads")
def list_threads(request: Request):
    identity = require_session(request)
    uid = identity["id"]
    with request.app.state.pool.connection() as db:
        return db.execute(
            _thread_select()
            + " WHERE t.deleted_at IS NULL ORDER BY t.is_default DESC, t.sort_order ASC, t.updated_at DESC, t.created_at ASC",
            (uid, uid, uid, uid, uid, uid),
        ).fetchall()


@router.post("/threads", status_code=201)
def create_thread(draft: ThreadDraft, request: Request):
    identity = require_session(request)
    uid = identity["id"]
    name = draft.name.strip()
    if not name:
        raise HTTPException(400, "Enter a chat name")
    thread_id = uuid4()
    with request.app.state.pool.connection() as db:
        db.execute("INSERT INTO threads (id, name, is_default, sort_order) VALUES (%s, %s, false, 10)", (thread_id, name))
        db.execute("NOTIFY local_transfer_changes")
        return db.execute(_thread_select() + " WHERE t.id = %s", (uid, uid, uid, uid, uid, uid, thread_id)).fetchone()


@router.patch("/threads/{thread_id}")
def rename_thread(thread_id: UUID, draft: ThreadDraft, request: Request):
    identity = require_session(request)
    uid = identity["id"]
    name = draft.name.strip()
    if not name:
        raise HTTPException(400, "Enter a chat name")
    with request.app.state.pool.connection() as db:
        row = db.execute(
            "SELECT id, is_default FROM threads WHERE id = %s AND deleted_at IS NULL FOR UPDATE",
            (thread_id,),
        ).fetchone()
        if not row:
            raise HTTPException(404, "This chat is unavailable")
        if row["is_default"]:
            raise HTTPException(409, "The default Temp chat cannot be renamed")
        db.execute("UPDATE threads SET name = %s, updated_at = now() WHERE id = %s", (name, thread_id))
        db.execute("NOTIFY local_transfer_changes")
        return db.execute(_thread_select() + " WHERE t.id = %s", (uid, uid, uid, uid, uid, uid, thread_id)).fetchone()


@router.delete("/threads/{thread_id}", status_code=204)
def delete_thread(thread_id: UUID, request: Request):
    require_session(request)
    with request.app.state.pool.connection() as db:
        row = db.execute(
            "SELECT id, is_default FROM threads WHERE id = %s AND deleted_at IS NULL FOR UPDATE",
            (thread_id,),
        ).fetchone()
        if not row:
            raise HTTPException(404, "This chat is unavailable")
        if row["is_default"]:
            raise HTTPException(409, "The default Temp chat cannot be deleted")
        db.execute("UPDATE threads SET deleted_at = now(), updated_at = now() WHERE id = %s", (thread_id,))
        db.execute("UPDATE messages SET deleted_at = now() WHERE thread_id = %s AND deleted_at IS NULL", (thread_id,))
        db.execute("NOTIFY local_transfer_changes")
    return Response(status_code=204)
