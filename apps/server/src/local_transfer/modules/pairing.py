import base64
import hashlib
import ssl
import hmac
import secrets
import threading
import time
from ipaddress import ip_address
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field

from ..infrastructure.certificates import host_certificate

router = APIRouter(prefix="/api")
COOKIE = "lt_session"
SESSION_DAYS = 30
OWNER_ID = UUID("2b3a2624-1a56-43e6-8ac5-7696b4949c07")
owner_lock = threading.Lock()


class Redeem(BaseModel):
    token: str = Field(min_length=25, max_length=100)
    name: str = Field(default="Android phone", max_length=64)


def digest(token):
    return hashlib.sha256(token.encode()).digest()


def session(connection_or_request, pool=None):
    pool = pool or connection_or_request.app.state.pool
    token = connection_or_request.cookies.get(COOKIE, "")
    if not token or len(token) > 100:
        return None
    with pool.connection() as db:
        return db.execute("""
            SELECT d.id, d.name, d.is_owner, s.expires_at
            FROM sessions s JOIN devices d ON d.id = s.device_id
            WHERE s.token_hash = %s AND s.expires_at > now() AND d.revoked_at IS NULL
        """, (digest(token),)).fetchone()


def require_session(request: Request):
    identity = session(request)
    if not identity:
        raise HTTPException(401, "Pair this device to continue")
    return identity


def require_owner(request: Request):
    identity = require_session(request)
    if not identity["is_owner"]:
        raise HTTPException(403, "This action is available on the host laptop")
    return identity


def can_pair(origin):
    host = (urlsplit(origin).hostname or "").rstrip(".")
    if not host or host == "localhost" or host.endswith(".localhost"):
        return False
    try:
        address = ip_address(host)
    except ValueError:
        return True
    return not (address.is_loopback or address.is_unspecified or address.is_link_local)


def signed_in(request, response, db, device_id, name, is_owner):
    token = secrets.token_urlsafe(32)
    row = db.execute("""
        INSERT INTO sessions (token_hash, device_id, expires_at)
        VALUES (%s, %s, now() + interval '30 days') RETURNING expires_at
    """, (digest(token), device_id)).fetchone()
    is_android_app = request.headers.get("origin") == "https://appassets.androidplatform.net"
    response.set_cookie(COOKIE, token, httponly=True,
                        secure=request.url.scheme == "https" or is_android_app,
                        samesite="none" if is_android_app else "strict", max_age=SESSION_DAYS * 86400)
    return {"id": device_id, "name": name, "is_owner": is_owner, **row}


@router.get("/session")
def identity(request: Request):
    return require_session(request)


@router.post("/owner")
def redeem_owner(body: Redeem, request: Request, response: Response):
    bootstrap = request.app.state.owner_ticket
    with owner_lock:
        try:
            age = time.time() - bootstrap.stat().st_mtime
            expected = bootstrap.read_text(encoding="ascii").strip()
        except OSError:
            raise HTTPException(401, "Open Local Transfer from the Windows launcher") from None
        if age > 120 or not hmac.compare_digest(expected, body.token):
            raise HTTPException(401, "Open Local Transfer from the Windows launcher")
        bootstrap.unlink()
    with request.app.state.pool.connection() as db:
        db.execute("""INSERT INTO devices (id, name, is_owner) VALUES (%s, 'Windows laptop', true)
                      ON CONFLICT (id) DO NOTHING""", (OWNER_ID,))
        return signed_in(request, response, db, OWNER_ID, "Windows laptop", True)


@router.post("/pairings")
def issue_pairing(request: Request):
    require_owner(request)
    origin = request.app.state.public_origin
    if not can_pair(origin):
        raise HTTPException(409, "Connect the laptop to Wi-Fi or Ethernet and restart Local Transfer to pair a phone")
    token = secrets.token_urlsafe(32)
    with request.app.state.pool.connection() as db:
        db.execute("DELETE FROM pairings")
        row = db.execute("""
            INSERT INTO pairings VALUES (%s, now() + interval '3 minutes') RETURNING expires_at
        """, (digest(token),)).fetchone()
    root = host_certificate(request.app.state.runtime)
    pin = ""
    if root.is_file():
        der = ssl.PEM_cert_to_DER_cert(root.read_text(encoding="ascii"))
        pin = "&pin=" + base64.urlsafe_b64encode(hashlib.sha256(der).digest()).decode().rstrip("=")
    return {"url": f"{origin}/#pair={token}{pin}", **row}


@router.post("/pairings/redeem")
def redeem_pairing(body: Redeem, request: Request, response: Response):
    with request.app.state.pool.connection() as db:
        row = db.execute("""
            DELETE FROM pairings WHERE token_hash = %s AND expires_at > now() RETURNING token_hash
        """, (digest(body.token),)).fetchone()
        if not row:
            raise HTTPException(400, "This QR code has expired or has already been used")
        device_id, name = uuid4(), body.name.strip() or "Android phone"
        db.execute("INSERT INTO devices (id, name) VALUES (%s, %s)", (device_id, name))
        return signed_in(request, response, db, device_id, name, False)


@router.get("/devices")
def list_devices(request: Request):
    require_owner(request)
    with request.app.state.pool.connection() as db:
        return db.execute("""
            SELECT id, name, paired_at, revoked_at FROM devices WHERE NOT is_owner
            ORDER BY paired_at DESC
        """).fetchall()


@router.delete("/devices/{device_id}")
def revoke(device_id: UUID, request: Request):
    require_owner(request)
    with request.app.state.pool.connection() as db:
        db.execute("UPDATE devices SET revoked_at = now() WHERE id = %s AND NOT is_owner", (device_id,))
        db.execute("DELETE FROM sessions WHERE device_id = %s AND %s <> %s", (device_id, device_id, OWNER_ID))
        db.execute('NOTIFY local_transfer_sessions')
    return Response(status_code=204)
