from datetime import datetime, timezone
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field

from ..infrastructure.database import record_change
from .pairing import OWNER_ID, require_session
from .threads import TEMP_THREAD_ID, resolve_thread, touch_thread

router = APIRouter(prefix="/api")
FIELDS = """
    SELECT m.id, m.body, m.device_id, d.name AS device_name, m.created_at, m.deleted_at,
        m.recipient_id, m.batch_id, m.delivered_at, m.thread_id,
        CASE WHEN a.id IS NOT NULL THEN jsonb_build_object(
            'id', a.id, 'filename', a.filename, 'size', a.size, 'mime', a.mime,
            'kind', a.kind, 'sha256', a.sha256, 'has_preview', a.has_preview,
            'width', a.width, 'height', a.height
        ) END AS attachment
    FROM messages m JOIN devices d ON d.id = m.device_id
    LEFT JOIN attachments a ON a.message_id = m.id
"""


visible = '(m.recipient_id IS NULL OR m.device_id = %s OR m.recipient_id = %s)'


class Draft(BaseModel):
    id: UUID
    body: str = Field(min_length=1, max_length=12000)
    direct: bool = False
    thread_id: UUID | None = None


class Edit(BaseModel):
    body: str = Field(max_length=12000)


def load_message(db, message_id):
    return db.execute(FIELDS + " WHERE m.id = %s", (message_id,)).fetchone()


@router.post("/messages", status_code=201)
def send(draft: Draft, request: Request):
    sender = require_session(request)
    body = draft.body.strip()
    if not body:
        raise HTTPException(400, "Enter a message")
    with request.app.state.pool.connection() as db:
        thread_id = resolve_thread(db, draft.thread_id)
        recipient = None
        if draft.direct and not load_message(db, draft.id):
            from .transfers import preferred_phone
            recipient = preferred_phone(db) if sender["is_owner"] else OWNER_ID
            if not recipient:
                raise HTTPException(409, "Pair a phone before sending")
        inserted = db.execute("""
            INSERT INTO messages (id, device_id, body, recipient_id, thread_id) VALUES (%s, %s, %s, %s, %s)
            ON CONFLICT (id) DO NOTHING RETURNING id
        """, (draft.id, sender["id"], body, recipient, thread_id)).fetchone()
        if inserted:
            touch_thread(db, thread_id)
            record_change(db, draft.id)
        result = load_message(db, draft.id)
        if result["device_id"] != sender["id"] or result["body"] != body or result["attachment"]:
            raise HTTPException(409, "This message ID is already in use")
    return result


@router.patch("/messages/{message_id}")
def edit(message_id: UUID, draft: Edit, request: Request):
    sender = require_session(request)
    body = draft.body.strip()
    with request.app.state.pool.connection() as db:
        message = db.execute(FIELDS + " WHERE m.id = %s AND m.deleted_at IS NULL FOR UPDATE OF m",
                             (message_id,)).fetchone()
        if not message:
            raise HTTPException(404, "This item is unavailable")
        if message["device_id"] != sender["id"]:
            raise HTTPException(403, "You can only edit items you sent")
        if not body and not message["attachment"]:
            raise HTTPException(400, "Enter a message")
        if message["body"] != body:
            db.execute("UPDATE messages SET body = %s WHERE id = %s", (body, message_id))
            record_change(db, message_id)
            message["body"] = body
    return message


@router.get("/messages")
def history(request: Request, before: str | None = None, around: UUID | None = None,
            thread_id: UUID | None = None, limit: int = Query(80, ge=1, le=120)):
    identity = require_session(request)
    access = (identity['id'], identity['id'])
    with request.app.state.pool.connection() as db:
        if around:
            target = db.execute(FIELDS + ' WHERE m.id = %s AND ' + visible, (around, *access)).fetchone()
            if not target or target["deleted_at"]:
                raise HTTPException(404, "Message is unavailable")
            target_thread = target["thread_id"]
            key = (target["created_at"], around)
            older_limit = limit // 2
            older = db.execute(FIELDS + ' WHERE ' + visible + """ AND m.thread_id = %s AND m.deleted_at IS NULL AND (m.created_at, m.id) < (%s,%s)
                ORDER BY m.created_at DESC, m.id DESC LIMIT %s""", (*access, target_thread, *key, older_limit + 1)).fetchall()
            newer_limit = limit - older_limit
            newer = db.execute(FIELDS + ' WHERE ' + visible + """ AND m.thread_id = %s AND m.deleted_at IS NULL AND (m.created_at, m.id) >= (%s,%s)
                ORDER BY m.created_at, m.id LIMIT %s""", (*access, target_thread, *key, newer_limit + 1)).fetchall()
            items = list(reversed(older[:older_limit])) + newer[:newer_limit]
            return {"items": items, "before": cursor(items[0]) if len(older) > older_limit else None,
                    "has_newer": len(newer) > newer_limit, "thread_id": str(target_thread)}
        active_thread = resolve_thread(db, thread_id)
        params = [*access, active_thread]
        where = ' WHERE m.deleted_at IS NULL AND ' + visible + ' AND m.thread_id = %s'
        if before:
            params.extend(parse_cursor(before))
            where += " AND (m.created_at,m.id) < (%s,%s)"
        rows = db.execute(FIELDS + where + " ORDER BY m.created_at DESC, m.id DESC LIMIT %s",
                          (*params, limit + 1)).fetchall()
        return {"items": list(reversed(rows[:limit])), "before": cursor(rows[limit - 1]) if len(rows) > limit else None,
                "has_newer": False, "thread_id": str(active_thread)}


@router.get("/batches/{batch_id}")
def batch_items(batch_id: UUID, request: Request):
    device = require_session(request)
    with request.app.state.pool.connection() as db:
        return db.execute(FIELDS + ' WHERE m.batch_id = %s AND m.deleted_at IS NULL AND ' + visible +
                          ' ORDER BY m.created_at,m.id', (batch_id, device['id'], device['id'])).fetchall()


def cursor(row):
    return f"{row['created_at'].astimezone(timezone.utc).isoformat()}|{row['id']}"

def parse_cursor(value):
    try:
        date, message_id = value.split("|")
        timestamp = datetime.fromisoformat(date)
        if timestamp.tzinfo is None:
            raise ValueError
        return timestamp, UUID(message_id)
    except ValueError:
        raise HTTPException(400, "Invalid history cursor") from None
