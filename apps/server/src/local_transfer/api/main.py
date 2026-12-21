import asyncio
import os
import shutil
import subprocess
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from threading import Event
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse, Response
from starlette.concurrency import run_in_threadpool
from starlette.responses import FileResponse
from starlette.staticfiles import StaticFiles

from ..infrastructure.archive import LibraryArchive
from ..infrastructure.certificates import host_certificate, trust_on_windows, windows_trusts
from ..infrastructure.database import open_pool
from ..infrastructure.discovery import start as start_discovery
from ..infrastructure.security import ensure_host_identity
from ..modules import android_update, chat, library, media, media_stream, pairing, pc_control, routes, sync, threads, transfers


def create_app():
    @asynccontextmanager
    async def lifespan(app):
        app.state.runtime.mkdir(parents=True, exist_ok=True)
        (app.state.library / "incoming").mkdir(parents=True, exist_ok=True)
        app.state.pool = await run_in_threadpool(open_pool, os.environ["LT_DATABASE_URL"])
        route_info = routes.current_routes(app)
        app.state.host_identity = await run_in_threadpool(
            ensure_host_identity,
            app.state.pool,
            app.state.runtime,
            route_info["lan_origin"],
            route_info["remote_origin"],
            route_info["tailscale_hostname"],
        )
        app.state.archive = LibraryArchive(app.state.runtime, app.state.library, app.state.timezone)

        async def maintenance():
            while True:
                try:
                    await run_in_threadpool(library.purge, app.state.pool, app.state.library)
                    await run_in_threadpool(transfers.cleanup, app.state.pool, app.state.library)
                    await run_in_threadpool(media_stream.cleanup_expired_tickets, app.state.pool)
                except Exception:
                    import logging
                    logging.getLogger(__name__).exception("Trash cleanup failed")
                await asyncio.sleep(3600)

        task = asyncio.create_task(maintenance())
        async def archive_library():
            while True:
                try:
                    await run_in_threadpool(app.state.archive.sync, app.state.pool)
                except Exception:
                    import logging
                    logging.getLogger(__name__).exception("Library archive failed")
                await asyncio.sleep(8)

        archive_task = asyncio.create_task(archive_library())
        preview_task = asyncio.create_task(media.preview_worker(app.state.pool, app.state.library))
        app.state.sync_waiters = set()
        stop_sync = Event()
        sync_thread = sync.start_listener(app, stop_sync)
        discovery = await start_discovery(
            app.state.public_origin,
            app.state.host_identity["discovery_secret"],
        )
        try:
            yield
        finally:
            if discovery:
                discovery.close()
            stop_sync.set()
            for background in (task, archive_task, preview_task):
                background.cancel()
            for background in (task, archive_task, preview_task):
                with suppress(asyncio.CancelledError):
                    await background
            await run_in_threadpool(sync_thread.join, 4)
            await run_in_threadpool(app.state.pool.close)

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.add_middleware(GZipMiddleware, minimum_size=500)
    app.state.runtime = Path(os.environ["LT_RUNTIME"])
    app.state.library = Path(os.environ["LT_LIBRARY"])
    app.state.public_origin = os.environ["LT_ORIGIN"].rstrip("/")
    app.state.owner_ticket = app.state.runtime / "owner-ticket"
    app.state.windows_clipboard = os.getenv("LT_WINDOWS_CLIPBOARD") == "1"
    app.state.windows_trust = os.getenv("LT_WINDOWS_TRUST") == "1"
    app.state.timezone = os.getenv("LT_TIMEZONE", "Asia/Kolkata")
    web = Path(os.environ.get("LT_WEB_DIR", Path(__file__).resolve().parents[4] / "web" / "dist"))

    android_origin = routes.ANDROID_ORIGIN

    @app.middleware("http")
    async def protect(request, call_next):
        host = request.headers.get("host")
        origin = request.headers.get("origin")
        if request.url.path != "/health" and not routes.is_allowed_host(app, host):
            return JSONResponse({"detail": "Open the configured Local Transfer address"}, status_code=400)
        allowed = routes.allowed_origins(app)
        if request.method == "OPTIONS" and origin == android_origin:
            preflight = Response(status_code=204)
            preflight.headers["Access-Control-Allow-Origin"] = android_origin
            preflight.headers["Access-Control-Allow-Credentials"] = "true"
            preflight.headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, PATCH, DELETE, OPTIONS"
            preflight.headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization, Range"
            preflight.headers["Access-Control-Expose-Headers"] = "Content-Range, Accept-Ranges, Content-Length, ETag"
            return preflight
        if request.method not in {"GET", "HEAD", "OPTIONS"}:
            has_bearer = bool(pairing.extract_bearer(request))
            if origin is not None:
                if origin not in allowed:
                    return JSONResponse({"detail": "The request must come from Local Transfer"}, status_code=403)
            elif not has_bearer:
                return JSONResponse({"detail": "The request must come from Local Transfer"}, status_code=403)
        response = await call_next(request)
        if origin == android_origin:
            response.headers["Access-Control-Allow-Origin"] = android_origin
            response.headers["Access-Control-Allow-Credentials"] = "true"
            response.headers["Access-Control-Expose-Headers"] = "Content-Range, Accept-Ranges, Content-Length, ETag"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["X-Frame-Options"] = "DENY"
        if request.url.scheme == "https":
            response.headers["Strict-Transport-Security"] = "max-age=31536000"
        if request.url.path.startswith("/api/"):
            response.headers.setdefault("Cache-Control", "no-store")
        return response

    for module in (pairing, routes, threads, chat, library, media, sync, android_update, transfers, pc_control, media_stream):
        app.include_router(module.router)

    @app.get("/health")
    def health():
        return {"status": "ready"}

    @app.get("/api/config")
    def config():
        return {"timezone": app.state.timezone}

    @app.get("/api/host")
    def host_status(request: Request):
        pairing.require_owner(request)
        trust = "unavailable"
        if can_manage_windows_trust(request):
            try:
                trust = "trusted" if windows_trusts(host_certificate(app.state.runtime)) else "required"
            except (OSError, ValueError):
                pass
        info = routes.current_routes(app)
        return {
            "origin": info["lan_origin"],
            "remote_origin": info["remote_origin"],
            "tailscale_hostname": info["tailscale_hostname"],
            "free_bytes": shutil.disk_usage(app.state.library).free,
            "pairing_available": pairing.can_pair(info["lan_origin"]),
            "windows_trust": trust,
        }

    def can_manage_windows_trust(request):
        # Caddy supplies the client address. Never allow trust management from Tailscale/remote routes.
        return (
            app.state.windows_trust
            and request.url.scheme == "https"
            and routes.classify_route(request) == "lan"
            and request.client is not None
            and request.client.host == urlsplit(app.state.public_origin).hostname
        )

    @app.post("/api/host/windows-trust")
    def install_windows_certificate(request: Request):
        pairing.require_owner(request)
        if not can_manage_windows_trust(request):
            raise HTTPException(403, "Use Trust Local Transfer.cmd directly on the Windows laptop")
        try:
            trusted = trust_on_windows(host_certificate(app.state.runtime))
        except (OSError, ValueError, subprocess.SubprocessError):
            raise HTTPException(503, "Run Trust Local Transfer.cmd on the laptop to finish setup") from None
        if not trusted:
            raise HTTPException(409, "Confirm the Windows certificate prompt. You can also use Trust Local Transfer.cmd.")
        return {"windows_trust": "trusted"}

    def _certificate_file(request: Request):
        root = host_certificate(request.app.state.runtime)
        if not root.is_file():
            raise HTTPException(404, "The HTTPS certificate is unavailable")
        return FileResponse(root, media_type="application/x-x509-ca-cert", filename="LocalTransfer-CA.crt")

    @app.get("/api/certificate")
    def certificate(request: Request, p: str | None = Query(None, max_length=64)):
        if pairing.session(request) or pairing.has_valid_cert_proof(request.app.state.pool, p):
            return _certificate_file(request)
        raise HTTPException(401, "Pair this device to download the certificate")

    @app.get("/api/host/certificate")
    def owner_certificate(request: Request):
        pairing.require_owner(request)
        return _certificate_file(request)

    if web.is_dir():
        app.mount("/", StaticFiles(directory=web, html=True), name="web")
    return app
