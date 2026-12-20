import json
import os
from pathlib import Path
from zipfile import BadZipFile, ZipFile

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from starlette.background import BackgroundTask

from .pairing import require_session

router = APIRouter(prefix="/api/android/update")
APK = Path(__file__).resolve().parents[4] / "android" / "apk" / "local-transfer.apk"
MAX_APK_BYTES = 100 * 1024 * 1024


def release(stream):
    size = os.fstat(stream.fileno()).st_size
    if not 0 < size <= MAX_APK_BYTES:
        return None
    try:
        with ZipFile(stream) as apk, apk.open("assets/update.json") as metadata:
            data = json.loads(metadata.read(2048))
        code, name = data["version_code"], data["version_name"]
        if type(code) is int and 0 < code <= 2_100_000_000 and isinstance(name, str) and 0 < len(name) <= 80:
            return {"version_code": code, "version_name": name, "size": size}
    except (BadZipFile, KeyError, TypeError, ValueError, OSError):
        return None


@router.get("")
def check(request: Request):
    require_session(request)
    try:
        with APK.open("rb") as stream:
            return release(stream)
    except FileNotFoundError:
        return None


@router.get("/{version_code}/local-transfer.apk")
def download(version_code: int, request: Request):
    require_session(request)
    try:
        stream = APK.open("rb")
    except FileNotFoundError:
        raise HTTPException(404, "The Android update is no longer available") from None
    item = release(stream)
    if not item or item["version_code"] != version_code:
        stream.close()
        raise HTTPException(404, "The Android update changed. Check for updates again.")
    stream.seek(0)

    def chunks():
        with stream:
            yield from iter(lambda: stream.read(65536), b"")

    return StreamingResponse(chunks(), media_type="application/vnd.android.package-archive",
                             headers={"Content-Length": str(item["size"])}, background=BackgroundTask(stream.close))
