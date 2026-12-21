import base64
import hashlib
import hmac
import secrets
import ssl
import threading
import time
from ipaddress import ip_address
from typing import Literal
from urllib.parse import quote, urlsplit
from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field

from ..infrastructure.certificates import host_certificate
from ..infrastructure import security

router = APIRouter(prefix="/api")
COOKIE = "lt_session"
SESSION_DAYS = 30
PERMANENT_SESSION_DAYS = 365
OWNER_ID = UUID("2b3a2624-1a56-43e6-8ac5-7696b4949c07")
owner_lock = threading.Lock()
_last_seen_lock = threading.Lock()
_last_seen_cache: dict[bytes, tuple[float, str]] = {}
_LAST_SEEN_INTERVAL_S = 60.0


class Redeem(BaseModel):
    token: str = Field(min_length=25, max_length=100)
    name: str = Field(default="Android phone", max_length=64)
    permanent: bool = False
    auth_kind: Literal["cookie", "bearer"] = "cookie"


def digest(token):
    return hashlib.sha256(token.encode()).digest()


def cert_proof(pair_token_hash: bytes) -> str:
    return security.hmac_proof(bytes(pair_token_hash), "lt-cert")


def has_valid_cert_proof(pool, proof: str | None) -> bool:
    if not proof or len(proof) != 64:
        return False
    candidate = proof.lower()
    with pool.connection() as db:
        rows = db.execute("SELECT token_hash FROM pairings WHERE expires_at > now()").fetchall()
    for row in rows:
        expected = cert_proof(row["token_hash"])
        if hmac.compare_digest(expected, candidate):
            return True
    return False


def extract_bearer(connection_or_request) -> str:
    headers = getattr(connection_or_request, "headers", None)
    if not headers:
        return ""
    raw = headers.get("authorization") or ""
    if raw[:7].lower() == "bearer ":
        return raw[7:].strip()
    return ""


def _client_ip(request: Request) -> str:
    if request.client and request.client.host:
        return request.client.host
    return "unknown"


def _maybe_touch_session(pool, token_hash: bytes, connection_or_request) -> None:
    from . import routes

    route = routes.classify_route(connection_or_request)
    now = time.monotonic()
    with _last_seen_lock:
        prev = _last_seen_cache.get(token_hash)
        if prev and prev[1] == route and now - prev[0] < _LAST_SEEN_INTERVAL_S:
            return
        if len(_last_seen_cache) > 512:
            cutoff = now - _LAST_SEEN_INTERVAL_S * 5
            for key in [k for k, v in _last_seen_cache.items() if v[0] < cutoff]:
                _last_seen_cache.pop(key, None)
        _last_seen_cache[token_hash] = (now, route)
    try:
        with pool.connection() as db:
            db.execute(
                """
                WITH touched AS (
                    UPDATE sessions
                    SET last_seen_at = now(), last_route = %s
                    WHERE token_hash = %s
                    RETURNING device_id
                )
                UPDATE devices SET last_seen_at = now()
                WHERE id IN (SELECT device_id FROM touched)
                """,
                (route, token_hash),
            )
    except Exception:
        pass


def extract_token_hash(connection_or_request, bearer_override: str | None = None) -> bytes | None:
    token = bearer_override if bearer_override is not None else extract_bearer(connection_or_request)
    if not token:
        cookies = getattr(connection_or_request, "cookies", None) or {}
        token = cookies.get(COOKIE, "")
    if not token or len(token) > 100:
        return None
    return digest(token)


def session_details(connection_or_request, pool=None, bearer_override: str | None = None):
    pool = pool or connection_or_request.app.state.pool
    token_hash = extract_token_hash(connection_or_request, bearer_override=bearer_override)
    if not token_hash:
        return None
    with pool.connection() as db:
        identity = db.execute("""
            SELECT d.id, d.name, d.is_owner, d.pc_control_pin_hash,
                   s.expires_at, s.auth_kind, s.token_hash, s.pc_pin_unlocked_until
            FROM sessions s JOIN devices d ON d.id = s.device_id
            WHERE s.token_hash = %s AND s.expires_at > now() AND d.revoked_at IS NULL
        """, (token_hash,)).fetchone()
    if identity:
        _maybe_touch_session(pool, token_hash, connection_or_request)
    return identity


def session(connection_or_request, pool=None, bearer_override: str | None = None):
    pool = pool or connection_or_request.app.state.pool
    token_hash = extract_token_hash(connection_or_request, bearer_override=bearer_override)
    if not token_hash:
        return None
    with pool.connection() as db:
        identity = db.execute("""
            SELECT d.id, d.name, d.is_owner, s.expires_at, s.auth_kind
            FROM sessions s JOIN devices d ON d.id = s.device_id
            WHERE s.token_hash = %s AND s.expires_at > now() AND d.revoked_at IS NULL
        """, (token_hash,)).fetchone()
    if identity:
        _maybe_touch_session(pool, token_hash, connection_or_request)
    return identity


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


def signed_in(
    request,
    response,
    db,
    device_id,
    name,
    is_owner,
    permanent: bool = False,
    auth_kind: str = "cookie",
):
    token = secrets.token_urlsafe(32)
    days = PERMANENT_SESSION_DAYS if (permanent and not is_owner) else SESSION_DAYS
    row = db.execute("""
        INSERT INTO sessions (token_hash, device_id, expires_at, auth_kind, last_seen_at)
        VALUES (%s, %s, now() + make_interval(days => %s), %s, now()) RETURNING expires_at
    """, (digest(token), device_id, days, auth_kind)).fetchone()
    is_android_app = request.headers.get("origin") == "https://appassets.androidplatform.net"
    response.set_cookie(COOKIE, token, httponly=True,
                        secure=request.url.scheme == "https" or is_android_app,
                        samesite="none" if is_android_app else "strict", max_age=days * 86400)
    payload = {"id": device_id, "name": name, "is_owner": is_owner, **row}
    if auth_kind == "bearer":
        payload["token"] = token
    return payload


@router.get("/session")
def identity(request: Request):
    return require_session(request)


@router.post("/owner")
def redeem_owner(body: Redeem, request: Request, response: Response):
    pool = request.app.state.pool
    bucket = f"owner:{_client_ip(request)}"
    security.check_rate_limit(pool, bucket, max_attempts=8, window_s=60, block_s=300)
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
    security.reset_rate_limit(pool, bucket)
    with pool.connection() as db:
        db.execute("""INSERT INTO devices (id, name, is_owner, last_seen_at) VALUES (%s, 'Windows laptop', true, now())
                      ON CONFLICT (id) DO UPDATE SET last_seen_at = now()""", (OWNER_ID,))
        return signed_in(request, response, db, OWNER_ID, "Windows laptop", True)


@router.post("/pairings")
def issue_pairing(request: Request):
    from . import routes

    require_owner(request)
    route_info = routes.current_routes(request.app)
    origin = route_info["lan_origin"] or request.app.state.public_origin
    if not can_pair(origin):
        raise HTTPException(409, "Connect the laptop to Wi-Fi or Ethernet and restart Local Transfer to pair a phone")
    token = secrets.token_urlsafe(32)
    with request.app.state.pool.connection() as db:
        db.execute("DELETE FROM pairings")
        row = db.execute("""
            INSERT INTO pairings VALUES (%s, now() + interval '3 minutes') RETURNING expires_at
        """, (digest(token),)).fetchone()
    root = host_certificate(request.app.state.runtime)
    parts = [f"pair={token}"]
    if root.is_file():
        der = ssl.PEM_cert_to_DER_cert(root.read_text(encoding="ascii"))
        pin = base64.urlsafe_b64encode(hashlib.sha256(der).digest()).decode().rstrip("=")
        parts.append(f"pin={pin}")
    host_identity = getattr(request.app.state, "host_identity", None)
    if host_identity:
        dk = base64.urlsafe_b64encode(host_identity["discovery_secret"]).decode().rstrip("=")
        parts.append(f"dk={dk}")
        parts.append(f"sid={host_identity['server_id']}")
    remote_origin = route_info.get("remote_origin")
    if remote_origin:
        parts.append(f"remote={quote(remote_origin, safe='')}")
    return {
        "url": f"{origin}/#{'&'.join(parts)}",
        "has_remote": bool(remote_origin),
        "remote_origin": remote_origin,
        **row,
    }


@router.post("/pairings/redeem")
def redeem_pairing(body: Redeem, request: Request, response: Response):
    pool = request.app.state.pool
    bucket = f"redeem:{_client_ip(request)}"
    security.check_rate_limit(pool, bucket, max_attempts=10, window_s=60, block_s=300)
    with pool.connection() as db:
        row = db.execute("""
            DELETE FROM pairings WHERE token_hash = %s AND expires_at > now() RETURNING token_hash
        """, (digest(body.token),)).fetchone()
        if not row:
            raise HTTPException(400, "This QR code has expired or has already been used")
        device_id, name = uuid4(), body.name.strip() or "Android phone"
        other_active = db.execute(
            "SELECT count(*) AS n FROM devices WHERE NOT is_owner AND revoked_at IS NULL"
        ).fetchone()["n"]
        db.execute(
            "INSERT INTO devices (id, name, last_seen_at, is_trusted_permanent) VALUES (%s, %s, now(), %s)",
            (device_id, name, bool(body.permanent)),
        )
        # If this is the sole active phone (user revoked/re-paired their phone), carry forward
        # messages & media history from previously revoked phone identities so no past images vanish.
        if other_active == 0:
            revoked_rows = db.execute(
                "SELECT id FROM devices WHERE NOT is_owner AND revoked_at IS NOT NULL"
            ).fetchall()
            revoked_ids = [r["id"] for r in revoked_rows]
            if revoked_ids:
                db.execute(
                    "UPDATE messages SET device_id = %s WHERE device_id = ANY(%s)",
                    (device_id, revoked_ids),
                )
                db.execute(
                    "UPDATE messages SET recipient_id = %s WHERE recipient_id = ANY(%s)",
                    (device_id, revoked_ids),
                )
                db.execute("NOTIFY local_transfer_changes")
        result = signed_in(
            request,
            response,
            db,
            device_id,
            name,
            False,
            permanent=bool(body.permanent),
            auth_kind=body.auth_kind,
        )
    security.reset_rate_limit(pool, bucket)
    return result


@router.get("/devices")
def list_devices(request: Request):
    require_owner(request)
    with request.app.state.pool.connection() as db:
        return db.execute("""
            SELECT id, name, paired_at, revoked_at, last_seen_at, is_trusted_permanent
            FROM devices WHERE NOT is_owner
            ORDER BY paired_at DESC
        """).fetchall()


@router.delete("/devices/{device_id}")
def revoke(device_id: UUID, request: Request):
    require_owner(request)
    with request.app.state.pool.connection() as db:
        db.execute("UPDATE devices SET revoked_at = now() WHERE id = %s AND NOT is_owner", (device_id,))
        db.execute(
            "UPDATE pc_control_sessions SET ended_at = now() WHERE device_id = %s AND ended_at IS NULL",
            (device_id,),
        )
        db.execute("DELETE FROM pc_stream_tickets WHERE device_id = %s", (device_id,))
        deleted = db.execute(
            "DELETE FROM sessions WHERE device_id = %s AND %s <> %s RETURNING token_hash",
            (device_id, device_id, OWNER_ID),
        ).fetchall()
        db.execute('NOTIFY local_transfer_sessions')
    with _last_seen_lock:
        for row in deleted:
            _last_seen_cache.pop(bytes(row["token_hash"]), None)
    return Response(status_code=204)
