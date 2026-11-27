import asyncio
import os
from contextlib import asynccontextmanager, suppress
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool
from starlette.responses import FileResponse
from starlette.staticfiles import StaticFiles

from ..infrastructure.database import open_pool
from ..modules import chat, library, media, pairing, sync


def create_app():
    @asynccontextmanager
    async def lifespan(app):
        app.state.runtime.mkdir(parents=True, exist_ok=True)
        (app.state.library / "incoming").mkdir(parents=True, exist_ok=True)
        app.state.pool = await run_in_threadpool(open_pool, os.environ["LT_DATABASE_URL"])

        async def maintenance():
            while True:
                try:
                    await run_in_threadpool(library.purge, app.state.pool, app.state.library)
                except Exception:
                    import logging
                    logging.getLogger(__name__).exception("Trash cleanup failed")
                await asyncio.sleep(3600)

        task = asyncio.create_task(maintenance())
        try:
            yield
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
            await run_in_threadpool(app.state.pool.close)

    app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.runtime = Path(os.environ["LT_RUNTIME"])
    app.state.library = Path(os.environ["LT_LIBRARY"])
    app.state.public_origin = os.environ["LT_ORIGIN"].rstrip("/")
    app.state.owner_ticket = app.state.runtime / "owner-ticket"
    app.state.windows_clipboard = os.getenv("LT_WINDOWS_CLIPBOARD") == "1"
    app.state.timezone = os.getenv("LT_TIMEZONE", "Asia/Kolkata")
    web = Path(os.environ.get("LT_WEB_DIR", Path(__file__).resolve().parents[4] / "web" / "dist"))

    @app.middleware("http")
    async def protect(request, call_next):
        host = request.headers.get("host")
        if host != urlsplit(app.state.public_origin).netloc and request.url.path != "/health":
            return JSONResponse({"detail": "Open the configured Local Transfer address"}, status_code=400)
        if request.method not in {"GET", "HEAD", "OPTIONS"} and request.headers.get("origin") != app.state.public_origin:
            return JSONResponse({"detail": "The request must come from Local Transfer"}, status_code=403)
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["X-Frame-Options"] = "DENY"
        if request.url.path.startswith("/api/"):
            response.headers["Cache-Control"] = "no-store"
        return response

    for module in (pairing, chat, library, media, sync):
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
        import shutil
        return {"origin": app.state.public_origin, "free_bytes": shutil.disk_usage(app.state.library).free}

    @app.get("/api/host/certificate")
    def certificate(request: Request):
        pairing.require_owner(request)
        root = app.state.runtime / "caddy" / "pki" / "authorities" / "local" / "root.crt"
        if not root.is_file():
            raise HTTPException(404, "The HTTPS certificate is unavailable")
        return FileResponse(root, filename="LocalTransfer-CA.crt")

    if web.is_dir():
        app.mount("/", StaticFiles(directory=web, html=True), name="web")
    return app
