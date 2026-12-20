import json
import os
import re
import time
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Query, Request
from starlette.concurrency import run_in_threadpool

from ..infrastructure import security, tailscale
from . import pairing

router = APIRouter(prefix="/api")

ANDROID_ORIGIN = "https://appassets.androidplatform.net"
NONCE_RE = re.compile(r"^[0-9a-fA-F]{16,64}$")
API_PORT = int(os.getenv("LT_API_PORT", "18765"))


def _routes_file(runtime: Path) -> Path:
    return runtime / "routes.json"


def write_routes_file(
    runtime: Path,
    lan_origin: str,
    remote_origin: str | None = None,
    tailscale_hostname: str | None = None,
) -> None:
    runtime.mkdir(parents=True, exist_ok=True)
    target = _routes_file(runtime)
    staging = runtime / f".routes-{os.getpid()}-{time.monotonic_ns()}.tmp"
    payload = {
        "lan_origin": (lan_origin or "").rstrip("/"),
        "remote_origin": (remote_origin or "").rstrip("/") or None,
        "tailscale_hostname": (tailscale_hostname or "").strip().rstrip(".") or None,
        "updated_at": time.time(),
    }
    staging.write_text(json.dumps(payload), encoding="utf-8")
    os.replace(staging, target)


def _normalize_origin(raw: str | None) -> str | None:
    if not raw:
        return None
    cleaned = raw.strip().rstrip("/")
    if not cleaned:
        return None
    parts = urlsplit(cleaned)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        return None
    host = parts.hostname.lower()
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    port = parts.port
    default_port = 443 if parts.scheme == "https" else 80
    if port and port != default_port:
        return f"{parts.scheme}://{host}:{port}"
    return f"{parts.scheme}://{host}"


def _host_key(raw_host_or_url: str | None) -> str:
    if not raw_host_or_url:
        return ""
    value = raw_host_or_url.strip().lower()
    if "://" in value:
        parts = urlsplit(value)
        hostname = (parts.hostname or "").lower()
        port = parts.port
        default_port = 443 if parts.scheme == "https" else 80
        if ":" in hostname and not hostname.startswith("["):
            hostname = f"[{hostname}]"
        if port and port != default_port:
            return f"{hostname}:{port}"
        return hostname
    # Raw Host header (e.g., "laptop.tail.ts.net:443" or "192.168.1.5:8443")
    if value.endswith(":443") and not value.startswith("["):
        return value[:-4]
    if value.endswith(":80") and not value.startswith("["):
        return value[:-3]
    return value


def current_routes(app) -> dict:
    runtime: Path = app.state.runtime
    path = _routes_file(runtime)
    fallback_lan = _normalize_origin(app.state.public_origin) or app.state.public_origin
    fallback_remote = _normalize_origin(os.getenv("LT_REMOTE_ORIGIN"))
    fallback_host = urlsplit(fallback_remote).hostname if fallback_remote else None
    try:
        stat = path.stat()
        stamp = (stat.st_mtime_ns, stat.st_size)
    except OSError:
        return {
            "lan_origin": fallback_lan,
            "remote_origin": fallback_remote,
            "tailscale_hostname": fallback_host,
        }
    cached = getattr(app.state, "_routes_cache", None)
    if cached and cached[0] == stamp:
        return cached[1]
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        lan_origin = _normalize_origin(raw.get("lan_origin")) or fallback_lan
        remote_origin = _normalize_origin(raw.get("remote_origin"))
        ts_host = (raw.get("tailscale_hostname") or "").strip().rstrip(".") or (
            urlsplit(remote_origin).hostname if remote_origin else None
        )
        data = {
            "lan_origin": lan_origin,
            "remote_origin": remote_origin,
            "tailscale_hostname": ts_host,
        }
    except (OSError, ValueError):
        data = {
            "lan_origin": fallback_lan,
            "remote_origin": fallback_remote,
            "tailscale_hostname": fallback_host,
        }
    app.state._routes_cache = (stamp, data)
    return data


def allowed_origins(app) -> set[str]:
    info = current_routes(app)
    origins = {ANDROID_ORIGIN}
    for key in ("lan_origin", "remote_origin"):
        normalized = _normalize_origin(info.get(key))
        if normalized:
            origins.add(normalized)
    raw_lan = (app.state.public_origin or "").rstrip("/")
    if raw_lan:
        origins.add(raw_lan)
    return origins


def allowed_hosts(app) -> set[str]:
    info = current_routes(app)
    hosts: set[str] = set()
    for candidate in (app.state.public_origin, info.get("lan_origin"), info.get("remote_origin")):
        key = _host_key(candidate)
        if key:
            hosts.add(key)
    return hosts


def is_allowed_host(app, host_header: str | None) -> bool:
    key = _host_key(host_header)
    return bool(key) and key in allowed_hosts(app)


def classify_route(connection) -> Literal["lan", "remote", "local"]:
    info = current_routes(connection.app)
    host_key = _host_key(connection.headers.get("host"))
    remote_key = _host_key(info.get("remote_origin"))
    if remote_key and host_key == remote_key:
        return "remote"
    hostname = host_key.split(":", 1)[0] if not host_key.startswith("[") else host_key
    if hostname in ("127.0.0.1", "localhost", "[::1]"):
        return "local"
    return "lan"


@router.get("/route/probe")
def route_probe(request: Request, nonce: str = Query(..., min_length=16, max_length=64)):
    pairing.require_session(request)
    if not NONCE_RE.match(nonce):
        raise HTTPException(400, "Invalid probe nonce")
    route = classify_route(request)
    identity = request.app.state.host_identity
    proof = security.hmac_proof(identity["discovery_secret"], f"{nonce}:{route}")
    return {
        "ok": True,
        "route": route,
        "server_id": identity["server_id"],
        "proof": proof,
    }


@router.get("/host/remote")
def remote_status(request: Request):
    pairing.require_owner(request)
    info = current_routes(request.app)
    ts = tailscale.get_status(API_PORT)
    active_remote = ts["remote_origin"] if ts["serve_active"] else None
    return {
        **ts,
        "lan_origin": info["lan_origin"],
        "active_remote_origin": active_remote,
    }


@router.post("/host/remote/enable")
async def enable_remote(request: Request):
    pairing.require_owner(request)
    app = request.app
    ts = await run_in_threadpool(tailscale.enable_serve, API_PORT)
    info = current_routes(app)
    remote_origin = ts["remote_origin"] if ts["serve_active"] else None
    ts_host = ts["dns_name"] if ts["serve_active"] else None
    await run_in_threadpool(write_routes_file, app.state.runtime, info["lan_origin"], remote_origin, ts_host)
    await run_in_threadpool(security.update_host_routes, app.state.pool, info["lan_origin"], remote_origin, ts_host)
    app.state._routes_cache = None
    return {
        **ts,
        "lan_origin": info["lan_origin"],
        "active_remote_origin": remote_origin,
    }


@router.post("/host/remote/disable")
async def disable_remote(request: Request):
    pairing.require_owner(request)
    app = request.app
    ts = await run_in_threadpool(tailscale.disable_serve, API_PORT)
    info = current_routes(app)
    await run_in_threadpool(write_routes_file, app.state.runtime, info["lan_origin"], None, None)
    await run_in_threadpool(security.update_host_routes, app.state.pool, info["lan_origin"], None, None)
    app.state._routes_cache = None
    return {
        **ts,
        "lan_origin": info["lan_origin"],
        "active_remote_origin": None,
    }
