import io
import os
import secrets
import subprocess
import time
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from local_transfer.api.main import create_app
from local_transfer.modules.media import _upgrade_preview_if_needed, file_info, original, preview


def _find_pg_bin() -> Path | None:
    pgctl = Path(os.environ["LOCALAPPDATA"]) / "LocalTransfer" / "tools" / "pgsql" / "bin" / "pg_ctl.exe"
    return pgctl.parent if pgctl.is_file() else None


def test_file_info_dimensions_and_exif_transpose(tmp_path: Path):
    # Portrait image larger than 1280px should preserve full EXIF-transposed dims and cap preview at 1280px.
    src = tmp_path / "portrait.jpg"
    thumb = tmp_path / "portrait.webp"
    img = Image.new("RGB", (1800, 900), "#315f48")
    exif = Image.Exif()
    exif[274] = 6  # Orientation: Rotate 90 CW -> 900x1800 after transpose
    img.save(src, "JPEG", exif=exif)

    mime, kind, has_preview, width, height = file_info(src, "portrait.jpg", thumb)
    assert mime == "image/jpeg"
    assert kind == "photo"
    assert has_preview is True
    assert (width, height) == (900, 1800)
    with Image.open(thumb) as out:
        assert max(out.size) == 1280
        assert out.size == (640, 1280)


def test_file_info_non_image_returns_none_dims(tmp_path: Path):
    doc = tmp_path / "notes.pdf"
    doc.write_bytes(b"%PDF-1.4\n")
    mime, kind, has_preview, width, height = file_info(doc, "notes.pdf", tmp_path / "notes.webp")
    assert mime == "application/pdf"
    assert kind == "document"
    assert has_preview is False
    assert width is None and height is None


@pytest.fixture()
def isolated_client(tmp_path: Path):
    pg_bin = _find_pg_bin()
    if pg_bin is None:
        pytest.skip("PostgreSQL tools not installed in LOCALAPPDATA")

    port = 15499
    runtime = tmp_path / "runtime"
    library = tmp_path / "library"
    db_dir = runtime / "postgres"
    runtime.mkdir(parents=True)
    library.mkdir(parents=True)
    pw_file = runtime / "pgpass"
    password = secrets.token_hex(16)
    pw_file.write_text(password + "\n", encoding="ascii")

    no_win = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    with (runtime / "pg_init.log").open("wb") as pg_out:
        subprocess.run(
            [str(pg_bin / "initdb.exe"), "-D", str(db_dir), "-U", "local_transfer",
             "--auth=scram-sha-256", "--encoding=UTF8", "--locale=C", f"--pwfile={pw_file}"],
            check=True, stdout=pg_out, stderr=pg_out, creationflags=no_win,
        )
        subprocess.run(
            [str(pg_bin / "pg_ctl.exe"), "start", "-D", str(db_dir), "-l", str(runtime / "pg.log"),
             "-o", f"-h 127.0.0.1 -p {port}", "-w"],
            check=True, stdout=pg_out, stderr=pg_out, creationflags=no_win,
        )

    old_env = {k: os.environ.get(k) for k in ("LT_DATABASE_URL", "LT_RUNTIME", "LT_LIBRARY", "LT_ORIGIN", "LT_WEB_DIR")}
    os.environ["LT_DATABASE_URL"] = f"postgresql://local_transfer:{password}@127.0.0.1:{port}/postgres"
    os.environ["LT_RUNTIME"] = str(runtime)
    os.environ["LT_LIBRARY"] = str(library)
    os.environ["LT_ORIGIN"] = "https://127.0.0.1:8443"
    os.environ["LT_WEB_DIR"] = str(Path(__file__).resolve().parents[2] / "apps" / "web" / "dist")

    try:
        app = create_app()
        with TestClient(app, base_url="https://127.0.0.1:8443") as client:
            ticket = secrets.token_urlsafe(32)
            (runtime / "owner-ticket").write_text(ticket, encoding="ascii")
            res = client.post("/api/owner", json={"token": ticket}, headers={"Origin": "https://127.0.0.1:8443"})
            assert res.status_code == 200, res.text
            yield client, app, library
    finally:
        for k, v in old_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        subprocess.run(
            [str(pg_bin / "pg_ctl.exe"), "stop", "-D", str(db_dir), "-m", "fast", "-w"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=no_win,
        )


def test_upload_dimensions_immutable_preview_and_lazy_upgrade(isolated_client):
    client, app, library = isolated_client
    headers = {"Origin": "https://127.0.0.1:8443"}

    buf = io.BytesIO()
    Image.new("RGB", (1600, 1000), "#1f6f50").save(buf, "PNG")
    raw = buf.getvalue()

    msg_id = str(uuid4())
    up = client.put(f"/api/uploads/{msg_id}?filename=wide.png", content=raw, headers=headers)
    assert up.status_code == 201, up.text
    msg = up.json()
    att = msg["attachment"]
    assert att["width"] == 1600
    assert att["height"] == 1000
    assert att["has_preview"] is True

    # Verify history returns width & height.
    hist = client.get("/api/messages").json()["items"]
    assert any(m["id"] == msg_id and m["attachment"]["width"] == 1600 and m["attachment"]["height"] == 1000 for m in hist)

    # Verify immutable Cache-Control header is preserved (not overwritten by middleware).
    prev_resp = client.get(f"/api/files/{att['id']}/preview")
    assert prev_resp.status_code == 200
    assert "immutable" in prev_resp.headers.get("cache-control", "")
    assert prev_resp.headers.get("etag") == f'"{att["sha256"]}"'

    # Simulate legacy 480px preview + NULL width/height and verify lazy upgrade.
    from uuid import UUID
    fid = UUID(att["id"])
    thumb_path = preview(library, fid)
    with Image.open(original(library, fid)) as orig:
        orig.thumbnail((480, 480))
        orig.save(thumb_path, "WEBP", quality=75)
    with app.state.pool.connection() as db:
        db.execute("UPDATE attachments SET width = NULL, height = NULL WHERE id = %s", (fid,))

    upgraded = client.get(f"/api/files/{att['id']}/preview")
    assert upgraded.status_code == 200
    with Image.open(io.BytesIO(upgraded.content)) as out:
        assert max(out.size) == 1280
    refreshed = client.get("/api/messages").json()["items"]
    target = next(m for m in refreshed if m["id"] == msg_id)
    assert target["attachment"]["width"] == 1600
    assert target["attachment"]["height"] == 1000

def test_resumable_upload_idempotency_and_device_receipts(isolated_client):
    import hashlib
    from local_transfer.modules.pairing import digest

    owner, app, _ = isolated_client
    headers = {"Origin": "https://127.0.0.1:8443"}

    def pair(name):
        token = secrets.token_urlsafe(32)
        with app.state.pool.connection() as db:
            db.execute("INSERT INTO pairings VALUES (%s, now() + interval '3 minutes')", (digest(token),))
        device = TestClient(app, base_url=headers["Origin"])
        result = device.post("/api/pairings/redeem", json={"token": token, "name": name}, headers=headers)
        assert result.status_code == 200, result.text
        return device, result.json()["id"]

    phone, phone_id = pair("Target phone")
    other, other_id = pair("Other phone")
    assert owner.put("/api/transfers/preferences", json={"default_phone": phone_id}, headers=headers).is_success
    assert owner.get("/api/transfers/preferences").json()["default_phone"] == phone_id
    assert phone.put("/api/transfers/preferences", json={"default_phone": other_id}, headers=headers).status_code == 403
    ident = str(uuid4())
    batch = str(uuid4())
    path = "/api/transfers/" + ident
    draft = {"filename": "receipt.txt", "size": 9, "batch_id": batch}
    assert owner.put(path, json=draft, headers=headers).json()["offset"] == 0
    assert owner.patch(path + "?offset=8", content=b"wrong", headers=headers).json()["offset"] == 0
    assert owner.patch(path + "?offset=0", content=b"abcd", headers=headers).json()["offset"] == 4
    assert owner.patch(path + "?offset=0", content=b"abcd", headers=headers).json()["offset"] == 4
    assert owner.get(path).json()["offset"] == 4
    assert phone.get(path).status_code == 404
    assert owner.post(path + "/finish", json={}, headers=headers).status_code == 409
    assert owner.put(path, json=draft, headers=headers).json()["offset"] == 4
    assert owner.put(path + "/chunk?offset=4", content=b"efghi", headers=headers).json()["offset"] == 9
    assert owner.post(path + "/finish", json={"sha256": "0" * 64}, headers=headers).status_code == 422
    body = {"sha256": hashlib.sha256(b"abcdefghi").hexdigest()}
    sent = owner.post(path + "/finish", json=body, headers=headers)
    assert sent.is_success, sent.text
    item = sent.json()["message"]
    assert item["recipient_id"] == phone_id
    assert item["delivered_at"] is None
    assert owner.post(path + "/finish", json=body, headers=headers).json()["message"]["id"] == ident
    assert [message["id"] for message in phone.get("/api/batches/" + batch).json()] == [ident]
    assert phone.get("/api/files/" + ident, headers={"Range": "bytes=4-"}).content == b"efghi"
    assert other.get("/api/files/" + ident).status_code == 404
    assert other.get("/api/messages?around=" + ident).status_code == 404
    assert other.get("/api/sync?after=0").json()["events"] == []
    assert other.get("/api/search?q=receipt").json() == []
    assert other.get("/api/batches/" + batch).json() == []
    endpoint = "/api/messages/" + ident + "/receipt"
    assert other.post(endpoint, headers=headers).status_code == 404
    assert owner.post(endpoint, headers=headers).status_code == 404
    assert phone.post(endpoint, headers=headers).status_code == 204
    assert phone.post(endpoint, headers=headers).status_code == 204
    assert owner.get(path).json()["message"]["delivered_at"]
    assert owner.delete(path, headers=headers).status_code == 409


def test_cancel_and_speed_test_do_not_publish_messages(isolated_client):
    client, app, root = isolated_client
    from local_transfer.modules.pairing import digest
    from local_transfer.modules.transfers import SPEED_BYTES

    headers = {"Origin": "https://127.0.0.1:8443"}
    token = secrets.token_urlsafe(32)
    with app.state.pool.connection() as db:
        db.execute("INSERT INTO pairings VALUES (%s, now() + interval '3 minutes')", (digest(token),))
    phone = TestClient(app, base_url=headers["Origin"])
    assert phone.post("/api/pairings/redeem", json={"token": token}, headers=headers).is_success
    ident = str(uuid4())
    path = "/api/transfers/" + ident
    draft = {"filename": "discard.bin", "size": 8}
    assert client.put(path, json=draft, headers=headers).is_success
    assert client.patch(path + "?offset=0", content=b"abcd", headers=headers).json()["offset"] == 4
    assert client.delete(path, headers=headers).status_code == 204
    assert client.put(path, json=draft, headers=headers).json()["state"] == "cancelled"
    assert client.post(path + "/finish", json={}, headers=headers).status_code == 409
    assert not list((root / "incoming").iterdir())
    assert phone.post("/api/speed/upload", content=b"sample", headers=headers).json() == {"bytes": 6}
    with phone.stream("GET", "/api/speed/download") as response:
        assert response.is_success
        assert sum(map(len, response.iter_bytes())) == SPEED_BYTES
    assert phone.get("/api/messages").json()["items"] == []


def test_direct_and_parallel_chunk_uploads(isolated_client):
    import hashlib
    from local_transfer.modules.pairing import digest

    owner, app, _ = isolated_client
    headers = {"Origin": "https://127.0.0.1:8443"}
    token = secrets.token_urlsafe(32)
    with app.state.pool.connection() as db:
        db.execute("INSERT INTO pairings VALUES (%s, now() + interval '3 minutes')", (digest(token),))
    phone = TestClient(app, base_url=headers["Origin"])
    assert phone.post("/api/pairings/redeem", json={"token": token, "name": "Fast phone"}, headers=headers).is_success

    # 1. Direct single-shot upload (text)
    direct_id = str(uuid4())
    small_data = b"fast direct payload"
    small_sha = hashlib.sha256(small_data).hexdigest()
    res = owner.post(f"/api/transfers/direct/{direct_id}?filename=fast.txt&sha256={small_sha}", content=small_data, headers=headers)
    assert res.status_code == 200, res.text
    assert res.json()["state"] == "complete"
    assert owner.get(f"/api/files/{direct_id}").content == small_data

    # 1b. Direct photo upload returns preview + exact dimensions synchronously (zero gray placeholder)
    photo_id = str(uuid4())
    img_buf = io.BytesIO()
    Image.new("RGB", (540, 1200), "#2f6a52").save(img_buf, "JPEG")
    photo_bytes = img_buf.getvalue()
    photo_sha = hashlib.sha256(photo_bytes).hexdigest()
    p_res = owner.post(
        f"/api/transfers/direct/{photo_id}?filename=shot.jpg&sha256={photo_sha}",
        content=photo_bytes,
        headers=headers,
    )
    assert p_res.status_code == 200, p_res.text
    p_att = p_res.json()["message"]["attachment"]
    assert p_att["has_preview"] is True
    assert p_att["width"] == 540
    assert p_att["height"] == 1200
    assert owner.get(f"/api/files/{photo_id}/preview").status_code == 200

    # 1c. Chunked photo upload returns preview + exact dimensions synchronously on /finish
    cphoto_id = str(uuid4())
    c1, c2 = photo_bytes[:len(photo_bytes) // 2], photo_bytes[len(photo_bytes) // 2:]
    assert owner.put(f"/api/transfers/{cphoto_id}", json={"filename": "chunked.jpg", "size": len(photo_bytes)}, headers=headers).is_success
    assert owner.patch(f"/api/transfers/{cphoto_id}?offset=0&parallel=1", content=c1, headers=headers).is_success
    assert owner.patch(f"/api/transfers/{cphoto_id}?offset={len(c1)}&parallel=1", content=c2, headers=headers).is_success
    c_done = owner.post(f"/api/transfers/{cphoto_id}/finish", json={"sha256": photo_sha}, headers=headers)
    assert c_done.status_code == 200, c_done.text
    c_att = c_done.json()["message"]["attachment"]
    assert c_att["has_preview"] is True
    assert c_att["width"] == 540
    assert c_att["height"] == 1200
    assert owner.get(f"/api/files/{cphoto_id}/preview").status_code == 200

    # 2. Out-of-order parallel chunk upload
    par_id = str(uuid4())
    part1, part2 = b"hello-", b"parallel"
    full = part1 + part2
    assert owner.put(f"/api/transfers/{par_id}", json={"filename": "par.txt", "size": len(full)}, headers=headers).is_success
    assert owner.patch(f"/api/transfers/{par_id}?offset={len(part1)}&parallel=1", content=part2, headers=headers).is_success
    assert owner.patch(f"/api/transfers/{par_id}?offset=0&parallel=1", content=part1, headers=headers).is_success
    done = owner.post(f"/api/transfers/{par_id}/finish", json={"sha256": hashlib.sha256(full).hexdigest()}, headers=headers)
    assert done.status_code == 200, done.text
    assert done.json()["state"] == "complete"
    assert owner.get(f"/api/files/{par_id}").content == full

    # 3. Selective trash delete + Empty trash permanently deletes trashed items and files
    assert owner.delete(f"/api/messages/{direct_id}", headers=headers).status_code == 204
    assert owner.delete(f"/api/messages/{par_id}", headers=headers).status_code == 204
    batch_del = owner.post("/api/trash/delete", json={"ids": [direct_id]}, headers=headers)
    assert batch_del.status_code == 200
    assert batch_del.json()["deleted"] == 1
    assert [item["id"] for item in owner.get("/api/trash").json()] == [par_id]
    emptied = owner.delete("/api/trash", headers=headers)
    assert emptied.status_code == 200
    assert emptied.json()["deleted"] >= 1
    assert owner.get("/api/trash").json() == []
    assert owner.get(f"/api/files/{par_id}").status_code == 404


def test_threads_crud_isolation_and_temp_protection(isolated_client):
    owner, _, _ = isolated_client
    headers = {"Origin": "https://127.0.0.1:8443"}

    # Default Temp thread always exists and cannot be deleted or renamed
    threads = owner.get("/api/threads").json()
    assert len(threads) >= 1
    temp = threads[0]
    assert temp["name"] == "Temp"
    assert temp["is_default"] is True
    assert owner.delete(f"/api/threads/{temp['id']}", headers=headers).status_code == 409
    assert owner.patch(f"/api/threads/{temp['id']}", json={"name": "Nope"}, headers=headers).status_code == 409

    # Create a Private chat and send separate messages to Temp and Private
    created = owner.post("/api/threads", json={"name": "Private"}, headers=headers)
    assert created.status_code == 201, created.text
    priv_id = created.json()["id"]

    m_temp = str(uuid4())
    m_priv = str(uuid4())
    assert owner.post("/api/messages", json={"id": m_temp, "body": "daily note"}, headers=headers).status_code == 201
    assert owner.post("/api/messages", json={"id": m_priv, "body": "secret doc note", "thread_id": priv_id}, headers=headers).status_code == 201

    temp_items = owner.get(f"/api/messages?thread_id={temp['id']}").json()["items"]
    priv_items = owner.get(f"/api/messages?thread_id={priv_id}").json()["items"]
    assert [m["id"] for m in temp_items] == [m_temp]
    assert [m["id"] for m in priv_items] == [m_priv]

    # Rename Private -> Documents
    renamed = owner.patch(f"/api/threads/{priv_id}", json={"name": "Documents"}, headers=headers)
    assert renamed.status_code == 200
    assert renamed.json()["name"] == "Documents"

    # Delete Documents moves its messages to Trash cleanly without touching Temp
    assert owner.delete(f"/api/threads/{priv_id}", headers=headers).status_code == 204
    assert [m["id"] for m in owner.get(f"/api/messages?thread_id={temp['id']}").json()["items"]] == [m_temp]
    assert any(m["id"] == m_priv for m in owner.get("/api/trash").json())


