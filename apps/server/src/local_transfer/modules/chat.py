from datetime import datetime, timezone
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field

from ..infrastructure.database import record_change
from .pairing import require_session

router = APIRouter(prefix="/api")
FIELDS = """
    SELECT m.id, m.body, m.device_id, d.name AS device_name, m.created_at, m.deleted_at,
        CASE WHEN a.id IS NOT NULL THEN jsonb_build_object(
            'id', a.id, 'filename', a.filename, 'size', a.size, 'mime', a.mime,
            'kind', a.kind, 'sha256', a.sha256, 'has_preview', a.has_preview
        ) END AS attachment
    FROM messages m JOIN devices d ON d.id = m.device_id
    LEFT JOIN attachments a ON a.message_id = m.id
"""


class Draft(BaseModel):
    id: UUID
    body: str = Field(min_length=1, max_length=12000)


def load_message(db, message_id):
    return db.execute(FIELDS + " WHERE m.id = %s", (message_id,)).fetchone()


@router.post("/messages", status_code=201)
def send(draft: Draft, request: Request):
    sender = require_session(request)
    body = draft.body.strip()
    if not body:
        raise HTTPException(400, "Enter a message")
    with request.app.state.pool.connection() as db:
        inserted = db.execute("""
            INSERT INTO messages (id, device_id, body) VALUES (%s, %s, %s)
            ON CONFLICT (id) DO NOTHING RETURNING id
        """, (draft.id, sender["id"], body)).fetchone()
        if inserted:
            record_change(db, draft.id)
        result = load_message(db, draft.id)
        if result["device_id"] != sender["id"] or result["body"] != body or result["attachment"]:
            raise HTTPException(409, "This message ID is already in use")
    return result


@router.get("/messages")
def history(request: Request, before: str | None = None, around: UUID | None = None,
            limit: int = Query(40, ge=1, le=100)):
    require_session(request)
    with request.app.state.pool.connection() as db:
        if around:
            target = load_message(db, around)
            if not target or target["deleted_at"]:
                raise HTTPException(404, "Message is unavailable")
            key = (target["created_at"], around)
            older_limit = limit // 2
            older = db.execute(FIELDS + """ WHERE m.deleted_at IS NULL AND (m.created_at, m.id) < (%s,%s)
                ORDER BY m.created_at DESC, m.id DESC LIMIT %s""", (*key, older_limit + 1)).fetchall()
            newer_limit = limit - older_limit
            newer = db.execute(FIELDS + """ WHERE m.deleted_at IS NULL AND (m.created_at, m.id) >= (%s,%s)
                ORDER BY m.created_at, m.id LIMIT %s""", (*key, newer_limit + 1)).fetchall()
            items = list(reversed(older[:older_limit])) + newer[:newer_limit]
            return {"items": items, "before": cursor(items[0]) if len(older) > older_limit else None,
                    "has_newer": len(newer) > newer_limit}
        params = []
        where = " WHERE m.deleted_at IS NULL"
        if before:
            params.extend(parse_cursor(before))
            where += " AND (m.created_at,m.id) < (%s,%s)"
        rows = db.execute(FIELDS + where + " ORDER BY m.created_at DESC, m.id DESC LIMIT %s",
                          (*params, limit + 1)).fetchall()
        return {"items": list(reversed(rows[:limit])), "before": cursor(rows[limit - 1]) if len(rows) > limit else None,
                "has_newer": False}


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