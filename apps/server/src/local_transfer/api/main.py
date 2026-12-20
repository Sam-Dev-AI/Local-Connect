import asyncio
import os
import shutil
import subprocess
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from threading import Event
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from starlette.concurrency import run_in_threadpool
from starlette.responses import FileResponse
from starlette.staticfiles import StaticFiles

from ..infrastructure.archive import LibraryArchive
from ..infrastructure.discovery import start as start_discovery
from ..infrastructure.certificates import host_certificate, trust_on_windows, windows_trusts
from ..infrastructure.database import open_pool
from ..modules import android_update, chat, library, media, pairing, sync, threads, transfers


def create_app():
    @asynccontextmanager
    async def lifespan(app):
        app.state.runtime.mkdir(parents=True, exist_ok=True)
        (app.state.library / "incoming").mkdir(parents=True, exist_ok=True)
        app.state.pool = await run_in_threadpool(open_pool, os.environ["LT_DATABASE_URL"])
        app.state.archive = LibraryArchive(app.state.runtime, app.state.library, app.state.timezone)

        async def maintenance():
            while True:
                try:
                    await run_in_threadpool(library.purge, app.state.pool, app.state.library)
                    await run_in_threadpool(transfers.cleanup, app.state.pool, app.state.library)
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
        discovery = await start_discovery(app.state.public_origin)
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
    app.state.runtime = Path(os.environ["LT_RUNTIME"])
    app.state.library = Path(os.environ["LT_LIBRARY"])
    app.state.public_origin = os.environ["LT_ORIGIN"].rstrip("/")
    app.state.owner_ticket = app.state.runtime / "owner-ticket"
    app.state.windows_clipboard = os.getenv("LT_WINDOWS_CLIPBOARD") == "1"
    app.state.windows_trust = os.getenv("LT_WINDOWS_TRUST") == "1"
    app.state.timezone = os.getenv("LT_TIMEZONE", "Asia/Kolkata")
    web = Path(os.environ.get("LT_WEB_DIR", Path(__file__).resolve().parents[4] / "web" / "dist"))

    android_origin = "https://appassets.androidplatform.net"

    @app.middleware("http")
    async def protect(request, call_next):
        host = request.headers.get("host")
        origin = request.headers.get("origin")
        if host != urlsplit(app.state.public_origin).netloc and request.url.path != "/health":
            return JSONResponse({"detail": "Open the configured Local Transfer address"}, status_code=400)
        if request.method == "OPTIONS" and origin == android_origin:
            preflight = Response(status_code=204)
            preflight.headers["Access-Control-Allow-Origin"] = android_origin
            preflight.headers["Access-Control-Allow-Credentials"] = "true"
            preflight.headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, PATCH, DELETE, OPTIONS"
            preflight.headers["Access-Control-Allow-Headers"] = "Content-Type"
            return preflight
        if request.method not in {"GET", "HEAD", "OPTIONS"} and origin not in {app.state.public_origin, android_origin}:
            return JSONResponse({"detail": "The request must come from Local Transfer"}, status_code=403)
        response = await call_next(request)
        if origin == android_origin:
            response.headers["Access-Control-Allow-Origin"] = android_origin
            response.headers["Access-Control-Allow-Credentials"] = "true"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["X-Frame-Options"] = "DENY"
        if request.url.path.startswith("/api/"):
            response.headers.setdefault("Cache-Control", "no-store")
        return response

    for module in (pairing, threads, chat, library, media, sync, android_update, transfers):
        app.include_router(module.router)

    @app.get("/health")
    def health():
        return {"status": "ready", "origin": app.state.public_origin}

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
        return {"origin": app.state.public_origin, "free_bytes": shutil.disk_usage(app.state.library).free,
                "pairing_available": pairing.can_pair(app.state.public_origin), "windows_trust": trust}

    def can_manage_windows_trust(request):
        # Caddy supplies the client address. The owner must connect from the host itself.
        return (app.state.windows_trust and request.url.scheme == "https" and request.client is not None
                and request.client.host == urlsplit(app.state.public_origin).hostname)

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

    @app.get("/api/certificate")
    def certificate(request: Request):
        root = host_certificate(request.app.state.runtime)
        if not root.is_file():
            raise HTTPException(404, "The HTTPS certificate is unavailable")
        return FileResponse(root, media_type="application/x-x509-ca-cert", filename="LocalTransfer-CA.crt")

    @app.get("/api/host/certificate")
    def owner_certificate(request: Request):
        pairing.require_owner(request)
        return certificate(request)

    if web.is_dir():
        app.mount("/", StaticFiles(directory=web, html=True), name="web")
    return app
