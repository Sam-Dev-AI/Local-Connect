import asyncio
import json
import logging
import os
from threading import Thread

from psycopg import connect

from fastapi import APIRouter, Query, Request, WebSocket, WebSocketDisconnect
from starlette.concurrency import run_in_threadpool

from .chat import FIELDS, visible
from .pairing import require_session, session
from . import routes

router = APIRouter(prefix="/api")


def latest(pool):
    with pool.connection() as db:
        return db.execute("SELECT coalesce(max(seq), 0) AS cursor FROM changes").fetchone()["cursor"]


@router.get("/sync")
def changes(request: Request, after: int | None = Query(None, ge=0)):
    identity = require_session(request)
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
        messages = {row["id"]: row for row in db.execute(FIELDS + ' WHERE m.id = ANY(%s) AND ' + visible,
                    (ids, identity['id'], identity['id'])).fetchall()}
    return {"cursor": events[-1]["seq"], "more": more, "events": [
        {"seq": event["seq"], "id": event["message_id"], "message": messages.get(event["message_id"])}
        for event in events if event["message_id"] in messages
    ]}


def listen(dsn, stop, notify):
    while not stop.is_set():
        try:
            with connect(dsn, autocommit=True, connect_timeout=3) as conn:
                conn.execute("LISTEN local_transfer_changes")
                conn.execute('LISTEN local_transfer_sessions')
                notify(True)
                while not stop.is_set():
                    for event in conn.notifies(timeout=0.75, stop_after=1):
                        notify(event.channel == 'local_transfer_sessions')
        except Exception:
            if not stop.is_set():
                logging.getLogger(__name__).exception("Live updates disconnected")
                stop.wait(2)


def start_listener(app, stop):
    loop = asyncio.get_running_loop()

    app.state.session_revision = 0

    def wake_clients(recheck):
        if recheck:
            app.state.session_revision += 1
        for wake in app.state.sync_waiters:
            wake.set()

    worker = Thread(target=listen, args=(os.environ['LT_DATABASE_URL'], stop,
                    lambda recheck: loop.call_soon_threadsafe(wake_clients, recheck)), daemon=True, name='lt-live-updates')
    worker.start()
    return worker


@router.websocket("/events")
async def events(websocket: WebSocket):
    app = websocket.app
    if websocket.headers.get("origin") not in routes.allowed_origins(app):
        await websocket.close(code=1008)
        return
    cookie_identity = await run_in_threadpool(session, websocket)
    await websocket.accept()
    bearer_token: str | None = None
    if not cookie_identity:
        try:
            raw = await asyncio.wait_for(websocket.receive_text(), timeout=2.0)
            if len(raw) > 512:
                raise ValueError("auth frame too large")
            payload = json.loads(raw)
            candidate = payload.get("auth") if isinstance(payload, dict) else None
            if not isinstance(candidate, str) or not candidate.strip():
                raise ValueError("missing auth token")
            bearer_token = candidate.strip()
            if not await run_in_threadpool(session, websocket, None, bearer_token):
                raise ValueError("invalid auth token")
        except (asyncio.TimeoutError, WebSocketDisconnect, ValueError, TypeError):
            with __import__("contextlib").suppress(Exception):
                await websocket.close(code=1008)
            return
    wake = asyncio.Event()
    app.state.sync_waiters.add(wake)
    checked_at = asyncio.get_running_loop().time()
    revision = app.state.session_revision
    try:
        await websocket.send_json({"changed": True})
        while True:
            received = asyncio.create_task(websocket.receive_text())
            changed = asyncio.create_task(wake.wait())
            try:
                done, _ = await asyncio.wait({received, changed}, timeout=30, return_when=asyncio.FIRST_COMPLETED)
                if received in done:
                    received.result()
                now = asyncio.get_running_loop().time()
                if now - checked_at >= 30 or revision != app.state.session_revision:
                    revision = app.state.session_revision
                    if not await run_in_threadpool(session, websocket, None, bearer_token):
                        await websocket.close(code=1008)
                        return
                    checked_at = now
                if changed in done or not done:
                    wake.clear()
                    await websocket.send_json({"changed": True})
            finally:
                for task in (received, changed):
                    if not task.done():
                        task.cancel()
                await asyncio.gather(received, changed, return_exceptions=True)
    except WebSocketDisconnect:
        pass
    finally:
        app.state.sync_waiters.discard(wake)
