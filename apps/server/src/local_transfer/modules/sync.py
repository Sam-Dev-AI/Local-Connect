import asyncio

from fastapi import APIRouter, Query, Request, WebSocket, WebSocketDisconnect
from starlette.concurrency import run_in_threadpool

from .chat import FIELDS
from .pairing import require_session, session

router = APIRouter(prefix="/api")


def latest(pool):
    with pool.connection() as db:
        return db.execute("SELECT coalesce(max(seq), 0) AS cursor FROM changes").fetchone()["cursor"]


@router.get("/sync")
def changes(request: Request, after: int | None = Query(None, ge=0)):
    require_session(request)
    pool = request.app.state.pool
    if after is None:
        return {"cursor": latest(pool), "events": [], "more": False}
    with pool.connection() as db:
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        events = db.execute("SELECT seq, message_id FROM changes WHERE seq > %s ORDER BY seq LIMIT 101",
                            (after,)).fetchall()
        events, more = events[:100], len(events) > 100
        if not events:
            return {"cursor": after, "events": [], "more": False}
        ids = list({event["message_id"] for event in events})
        messages = {row["id"]: row for row in db.execute(FIELDS + " WHERE m.id = ANY(%s)", (ids,)).fetchall()}
    return {"cursor": events[-1]["seq"], "more": more, "events": [
        {"seq": event["seq"], "id": event["message_id"], "message": messages.get(event["message_id"])}
        for event in events
    ]}


@router.websocket("/events")
async def events(websocket: WebSocket):
    if websocket.headers.get("origin") != websocket.app.state.public_origin or not await run_in_threadpool(session, websocket):
        await websocket.close(code=1008)
        return
    await websocket.accept()
    pool = websocket.app.state.pool
    last = -1
    try:
        while True:
            if not await run_in_threadpool(session, websocket):
                await websocket.close(code=1008)
                return
            current = await run_in_threadpool(latest, pool)
            if current != last:
                await websocket.send_json({"cursor": current})
                last = current
            try:
                await asyncio.wait_for(websocket.receive_text(), timeout=1)
            except asyncio.TimeoutError:
                pass
    except WebSocketDisconnect:
        pass
