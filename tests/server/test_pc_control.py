from __future__ import annotations

import asyncio
import hashlib
import io
import os
import secrets
import struct
import subprocess
import time
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from local_transfer.api.main import create_app
from local_transfer.infrastructure import pc_host, security
from local_transfer.modules import pairing


def _find_pg_bin() -> Path | None:
    pgctl = Path(os.environ["LOCALAPPDATA"]) / "LocalTransfer" / "tools" / "pgsql" / "bin" / "pg_ctl.exe"
    return pgctl.parent if pgctl.is_file() else None


@pytest.fixture(scope="module")
def pc_env(tmp_path_factory: pytest.TempPathFactory):
    pg_bin = _find_pg_bin()
    if pg_bin is None:
        pytest.skip("PostgreSQL tools not installed in LOCALAPPDATA")

    base = tmp_path_factory.mktemp("pc_control")
    port = 15497
    runtime = base / "runtime"
    library = base / "library"
    db_dir = runtime / "postgres"
    runtime.mkdir(parents=True)
    library.mkdir(parents=True)
    pw_file = runtime / "pgpass"
    password = secrets.token_hex(16)
    pw_file.write_text(password + "\n", encoding="ascii")

    no_window = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    subprocess.run(
        [str(pg_bin / "initdb.exe"), "-D", str(db_dir), "-U", "local_transfer",
         "--auth=scram-sha-256", "--encoding=UTF8", "--locale=C", f"--pwfile={pw_file}"],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=no_window,
    )
    subprocess.run(
        [str(pg_bin / "pg_ctl.exe"), "start", "-D", str(db_dir), "-l", str(runtime / "pg.log"),
         "-o", f"-h 127.0.0.1 -p {port}", "-w"],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=no_window,
    )

    dsn = f"postgresql://local_transfer:{password}@127.0.0.1:{port}/postgres"
    origin = "https://192.168.10.30:8443"
    keys = ("LT_DATABASE_URL", "LT_RUNTIME", "LT_LIBRARY", "LT_ORIGIN", "LT_REMOTE_ORIGIN", "LT_WEB_DIR")
    prev = {k: os.environ.get(k) for k in keys}
    os.environ["LT_DATABASE_URL"] = dsn
    os.environ["LT_RUNTIME"] = str(runtime)
    os.environ["LT_LIBRARY"] = str(library)
    os.environ["LT_ORIGIN"] = origin
    os.environ["LT_REMOTE_ORIGIN"] = ""
    os.environ["LT_WEB_DIR"] = str(base / "missing-web")

    try:
        app = create_app()
        with TestClient(app, base_url=origin) as client:
            yield app, client, runtime, library, origin
    finally:
        for k, v in prev.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        subprocess.run(
            [str(pg_bin / "pg_ctl.exe"), "stop", "-D", str(db_dir), "-m", "fast", "-w"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=no_window,
        )


def _issue_owner(app, runtime: Path, origin: str) -> TestClient:
    ticket = secrets.token_urlsafe(32)
    (runtime / "owner-ticket").write_text(ticket, encoding="ascii")
    owner = TestClient(app, base_url=origin)
    res = owner.post("/api/owner", json={"token": ticket}, headers={"Origin": origin})
    assert res.status_code == 200
    return owner


def _pair_phone(app, origin: str, name: str = "Test Phone") -> tuple[str, str]:
    token = secrets.token_urlsafe(32)
    with app.state.pool.connection() as db:
        db.execute("INSERT INTO pairings VALUES (%s, now() + interval '3 minutes')", (pairing.digest(token),))
    c = TestClient(app, base_url=origin)
    res = c.post(
        "/api/pairings/redeem",
        json={"token": token, "name": name, "permanent": True, "auth_kind": "bearer"},
        headers={"Origin": "https://appassets.androidplatform.net"},
    )
    assert res.status_code == 200
    data = res.json()
    return data["id"], data["token"]


def _headers(bearer: str, origin: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {bearer}", "Origin": origin}


@pytest.fixture()
def sandbox_setup(pc_env, tmp_path: Path):
    app, client, runtime, library, origin = pc_env
    sandbox = tmp_path / "sandbox"
    outside = tmp_path / "outside"
    sandbox.mkdir()
    outside.mkdir()
    (outside / "secret.txt").write_text("top secret", encoding="utf-8")

    # Reset DB state between tests while reusing PostgreSQL instance.
    with app.state.pool.connection() as db:
        db.execute("DELETE FROM auth_rate_limits")
        db.execute("DELETE FROM pc_stream_tickets")
        db.execute("DELETE FROM pc_control_sessions")
        db.execute("DELETE FROM pc_control_audit")
        db.execute("DELETE FROM pinned_apps")
        db.execute("DELETE FROM messages")
        db.execute("DELETE FROM sessions")
        db.execute("DELETE FROM devices WHERE NOT is_owner")
        db.execute(
            """
            UPDATE pc_control_settings
            SET enabled_files = true, enabled_apps = true, enabled_power = true,
                enabled_media_stream = true, enabled_live_screen = true, enabled_screen_audio = false,
                allowed_drives = '[]'::jsonb, require_mobile_pin = false, pin_hash = NULL
            WHERE id = true
            """
        )

    owner = _issue_owner(app, runtime, origin)
    phone_id, bearer = _pair_phone(app, origin)
    upd = owner.put(
        "/api/pc/settings",
        json={"allowed_drives": [str(sandbox)]},
        headers={"Origin": origin},
    )
    assert upd.status_code == 200
    return app, client, owner, phone_id, bearer, origin, sandbox, outside, library


def _build_minimal_lnk(target_path: str) -> bytes:
    """Create a minimal valid MS-SHLLINK file with LinkInfo LocalBasePath."""
    header = bytearray(0x4C)
    struct.pack_into("<I", header, 0x00, 0x4C)
    header[0x04:0x14] = pc_host.LNK_CLSID
    struct.pack_into("<I", header, 0x14, 0x02)  # HasLinkInfo

    vol_id = struct.pack("<IIII", 17, 3, 0, 16) + b"\x00"
    base_bytes = target_path.encode("cp1252") + b"\x00"
    suffix_bytes = b"\x00"
    li_hdr_size = 0x1C
    vol_off = li_hdr_size
    base_off = vol_off + len(vol_id)
    suffix_off = base_off + len(base_bytes)
    li_size = suffix_off + len(suffix_bytes)
    link_info = struct.pack("<7I", li_size, li_hdr_size, 0x01, vol_off, base_off, 0, suffix_off)
    return bytes(header) + link_info + vol_id + base_bytes + suffix_bytes


def test_no_powershell_or_terminal_endpoints_exist(sandbox_setup):
    app, *_ = sandbox_setup
    forbidden = ("powershell", "terminal", "shell", "cmd", "exec", "console", "pty", "bash")
    for route in app.routes:
        path = getattr(route, "path", "").lower()
        for word in forbidden:
            assert word not in path, f"Forbidden route segment '{word}' found in {path}"

    for bad in (
        "powershell.exe",
        r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
        "pwsh.exe",
        "cmd.exe",
        "wt.exe",
        "wscript.exe",
        "cscript.exe",
        "mshta.exe",
        "bash.exe",
        "wsl.exe",
        r"C:\scripts\run.ps1",
        r"C:\scripts\run.bat",
    ):
        assert pc_host.is_blocked_executable(bad) is True, f"Expected blocked: {bad}"

    assert pc_host.is_blocked_executable(r"C:\Program Files\App\notepad.exe") is False


def test_auth_and_owner_only_guards(sandbox_setup):
    _app, client, _owner, _phone_id, bearer, origin, sandbox, _outside, _lib = sandbox_setup
    h = _headers(bearer, origin)

    # Unauthenticated -> 401
    assert client.get("/api/pc/status").status_code == 401
    assert client.get("/api/pc/fs/drives").status_code == 401
    assert client.get("/api/pc/fs/list", params={"path": str(sandbox)}).status_code == 401
    assert client.get("/api/pc/apps/catalog").status_code == 401
    assert client.get("/api/pc/system/status").status_code == 401
    assert client.post("/api/pc/stream/ticket", json={"path": str(sandbox / "a.mp4")}, headers={"Origin": origin}).status_code == 401
    assert client.get("/api/pc/stream", params={"path": str(sandbox / "a.mp4")}).status_code == 401

    # Non-owner phone -> 403 on owner-only endpoints
    assert client.get("/api/pc/settings", headers=h).status_code == 403
    assert client.put("/api/pc/settings", json={"enabled_files": False}, headers=h).status_code == 403
    assert client.post("/api/pc/pin/set", json={"pin": "1234"}, headers=h).status_code == 403
    assert client.get("/api/pc/audit", headers=h).status_code == 403
    assert client.get("/api/pc/sessions", headers=h).status_code == 403
    assert client.post("/api/pc/sessions/disconnect-all", headers=h).status_code == 403


def test_feature_toggles_enforce_403(sandbox_setup):
    _app, client, owner, _phone_id, bearer, origin, sandbox, _outside, _lib = sandbox_setup
    h = _headers(bearer, origin)
    media_file = sandbox / "clip.mp4"
    media_file.write_bytes(b"0123456789")

    # Disable files only -> files 403, apps still 200
    assert owner.put("/api/pc/settings", json={"enabled_files": False}, headers={"Origin": origin}).status_code == 200
    assert client.get("/api/pc/fs/drives", headers=h).status_code == 403
    assert client.get("/api/pc/fs/list", params={"path": str(sandbox)}, headers=h).status_code == 403
    assert client.get("/api/pc/apps/pinned", headers=h).status_code == 200

    # Disable apps only
    assert owner.put("/api/pc/settings", json={"enabled_files": True, "enabled_apps": False}, headers={"Origin": origin}).status_code == 200
    assert client.get("/api/pc/apps/catalog", headers=h).status_code == 403
    assert client.get("/api/pc/apps/pinned", headers=h).status_code == 403
    assert client.get("/api/pc/fs/drives", headers=h).status_code == 200

    # Disable power only
    assert owner.put("/api/pc/settings", json={"enabled_apps": True, "enabled_power": False}, headers={"Origin": origin}).status_code == 200
    assert client.post("/api/pc/system/power", json={"action": "lock"}, headers=h).status_code == 403
    assert client.post("/api/pc/system/volume", json={"level": 50}, headers=h).status_code == 403
    assert client.get("/api/pc/system/status", headers=h).status_code == 200

    # Disable media streaming only
    assert owner.put("/api/pc/settings", json={"enabled_power": True, "enabled_media_stream": False}, headers={"Origin": origin}).status_code == 200
    assert client.post("/api/pc/stream/ticket", json={"path": str(media_file)}, headers=h).status_code == 403
    assert client.get("/api/pc/stream", params={"path": str(media_file)}, headers=h).status_code == 403


def test_pin_gate_scrypt_hash_rate_limit_and_relock(sandbox_setup):
    app, client, owner, _phone_id, bearer, origin, sandbox, _outside, _lib = sandbox_setup
    h = _headers(bearer, origin)

    # Set PIN -> stored as scrypt hash, never plaintext, never leaked by settings GET
    res = owner.post("/api/pc/pin/set", json={"pin": "2468"}, headers={"Origin": origin})
    assert res.status_code == 200
    assert res.json() == {"has_pin": True}
    settings_json = owner.get("/api/pc/settings", headers={"Origin": origin}).json()
    assert settings_json["has_pin"] is True
    assert "pin_hash" not in settings_json

    with app.state.pool.connection() as db:
        stored = db.execute("SELECT pin_hash FROM pc_control_settings WHERE id = true").fetchone()["pin_hash"]
    assert stored.startswith("scrypt$")
    assert "2468" not in stored
    assert security.verify_pin("2468", stored) is True
    assert security.verify_pin("9999", stored) is False

    # Enable require_mobile_pin -> phone gets 423 Locked on protected endpoints
    assert owner.put("/api/pc/settings", json={"require_mobile_pin": True}, headers={"Origin": origin}).status_code == 200
    status = client.get("/api/pc/status", headers=h).json()
    assert status["require_mobile_pin"] is True
    assert status["pin_unlocked"] is False
    assert client.get("/api/pc/fs/list", params={"path": str(sandbox)}, headers=h).status_code == 423

    # Bad PIN -> 401, repeated failures -> 429
    statuses = [
        client.post("/api/pc/pin/verify", json={"pin": "0000"}, headers=h).status_code
        for _ in range(8)
    ]
    assert 401 in statuses
    assert 429 in statuses

    # Clear rate limit bucket so we can test valid unlock, then relock on PIN change and disconnect-all
    with app.state.pool.connection() as db:
        db.execute("DELETE FROM auth_rate_limits")

    ok = client.post("/api/pc/pin/verify", json={"pin": "2468"}, headers=h)
    assert ok.status_code == 200
    assert ok.json()["unlocked"] is True
    assert client.get("/api/pc/fs/list", params={"path": str(sandbox)}, headers=h).status_code == 200

    # Changing PIN re-locks phone immediately
    assert owner.post("/api/pc/pin/set", json={"pin": "1357"}, headers={"Origin": origin}).status_code == 200
    assert client.get("/api/pc/fs/list", params={"path": str(sandbox)}, headers=h).status_code == 423

    # Re-unlock then disconnect-all re-locks phone immediately
    assert client.post("/api/pc/pin/verify", json={"pin": "1357"}, headers=h).status_code == 200
    assert client.get("/api/pc/fs/list", params={"path": str(sandbox)}, headers=h).status_code == 200
    assert owner.post("/api/pc/sessions/disconnect-all", headers={"Origin": origin}).status_code == 200
    assert client.get("/api/pc/fs/list", params={"path": str(sandbox)}, headers=h).status_code == 423


def test_sessions_connect_heartbeat_disconnect_all_and_device_revocation(sandbox_setup):
    _app, client, owner, phone_id, bearer, origin, sandbox, _outside, _lib = sandbox_setup
    h = _headers(bearer, origin)
    video = sandbox / "sample.mp4"
    video.write_bytes(b"abcdefghij" * 5)

    # live_screen returns 501 until Phase 4
    ls = client.post("/api/pc/sessions/connect", json={"mode": "live_screen"}, headers=h)
    assert ls.status_code == 501

    # Connect quick_explore
    conn = client.post("/api/pc/sessions/connect", json={"mode": "quick_explore"}, headers=h)
    assert conn.status_code == 200
    sess_id = conn.json()["id"]

    # Heartbeat works and owner sees session
    hb = client.post("/api/pc/sessions/heartbeat", json={"session_id": sess_id}, headers=h)
    assert hb.status_code == 200
    active = owner.get("/api/pc/sessions", headers={"Origin": origin}).json()
    assert len(active) == 1
    assert active[0]["id"] == sess_id

    # Issue stream ticket, then disconnect-all kills both session and ticket
    ticket = client.post("/api/pc/stream/ticket", json={"path": str(video)}, headers=h).json()["ticket"]
    disc = owner.post("/api/pc/sessions/disconnect-all", headers={"Origin": origin})
    assert disc.status_code == 200
    assert disc.json()["disconnected"] == 1
    assert client.post("/api/pc/sessions/heartbeat", json={"session_id": sess_id}, headers=h).status_code == 410
    assert client.get("/api/pc/stream", params={"ticket": ticket}).status_code == 401

    # Reconnect + new ticket, then revoke device -> session ended & ticket invalid
    conn2 = client.post("/api/pc/sessions/connect", json={"mode": "quick_explore"}, headers=h)
    assert conn2.status_code == 200
    ticket2 = client.post("/api/pc/stream/ticket", json={"path": str(video)}, headers=h).json()["ticket"]
    assert owner.delete(f"/api/devices/{phone_id}", headers={"Origin": origin}).status_code == 204
    assert owner.get("/api/pc/sessions", headers={"Origin": origin}).json() == []
    assert client.get("/api/pc/stream", params={"ticket": ticket2}).status_code == 401


def test_fs_sandboxing_traversal_unc_and_symlink_escape(sandbox_setup):
    _app, client, _owner, _phone_id, bearer, origin, sandbox, outside, _lib = sandbox_setup
    h = _headers(bearer, origin)

    # Traversal, UNC, device prefix, drive-relative -> 400
    for bad_path in (
        str(sandbox / ".." / "outside"),
        r"\\server\share\file.txt",
        r"\\?\C:\Windows\System32",
        "C:relative.txt",
    ):
        res = client.get("/api/pc/fs/list", params={"path": bad_path}, headers=h)
        assert res.status_code == 400, f"Expected 400 for {bad_path}, got {res.status_code}"

    # Outside allowed_drives -> 403
    res_out = client.get("/api/pc/fs/list", params={"path": str(outside)}, headers=h)
    assert res_out.status_code == 403
    assert client.get("/api/pc/fs/download", params={"path": str(outside / "secret.txt")}, headers=h).status_code == 403

    # Symlink escape check (skip cleanly if OS blocks symlink creation without elevation)
    link_path = sandbox / "escape_link"
    try:
        link_path.symlink_to(outside, target_is_directory=True)
    except OSError:
        pytest.skip("Symlink creation requires developer mode or elevated privileges on this Windows host")
    assert client.get("/api/pc/fs/list", params={"path": str(link_path)}, headers=h).status_code == 403
    assert client.get("/api/pc/fs/download", params={"path": str(link_path / "secret.txt")}, headers=h).status_code == 403


def test_fs_explorer_crud_search_upload_download_preview_open_and_chat(sandbox_setup):
    _app, client, _owner, _phone_id, bearer, origin, sandbox, _outside, _lib = sandbox_setup
    h = _headers(bearer, origin)

    # Drives & quick access
    drives_res = client.get("/api/pc/fs/drives", headers=h)
    assert drives_res.status_code == 200
    qa_paths = {os.path.normcase(item["path"]) for item in drives_res.json()["quick_access"]}
    assert os.path.normcase(str(sandbox)) in qa_paths

    # Seed files for listing/sorting/search
    (sandbox / "alpha.txt").write_text("hello world", encoding="utf-8")
    (sandbox / "beta.bin").write_bytes(b"\x00\x01\x02\x03")
    (sandbox / ".hidden.txt").write_text("hidden", encoding="utf-8")
    big_text = "line\n" * 80000
    (sandbox / "big.txt").write_text(big_text, encoding="utf-8")

    # Pillow PNG image for WebP thumbnail preview
    img = Image.new("RGB", (300, 200), color=(40, 87, 64))
    img_path = sandbox / "photo.png"
    img.save(img_path, format="PNG")

    # mkdir + validation
    mk = client.post("/api/pc/fs/mkdir", json={"parent": str(sandbox), "name": "Docs"}, headers=h)
    assert mk.status_code == 201
    docs = sandbox / "Docs"
    assert docs.is_dir()
    assert client.post("/api/pc/fs/mkdir", json={"parent": str(sandbox), "name": "CON"}, headers=h).status_code == 400
    assert client.post("/api/pc/fs/mkdir", json={"parent": str(sandbox), "name": "a/b"}, headers=h).status_code == 400

    # List: folders first, hidden filtered, sorting
    listed = client.get("/api/pc/fs/list", params={"path": str(sandbox), "sort": "name", "dir": "asc"}, headers=h).json()
    names = [i["name"] for i in listed["items"]]
    assert names[0] == "Docs"
    assert ".hidden.txt" not in names
    assert listed["breadcrumbs"][-1]["name"] == "sandbox"

    listed_hidden = client.get("/api/pc/fs/list", params={"path": str(sandbox), "show_hidden": True}, headers=h).json()
    assert ".hidden.txt" in [i["name"] for i in listed_hidden["items"]]

    listed_size_desc = client.get("/api/pc/fs/list", params={"path": str(sandbox), "sort": "size", "dir": "desc"}, headers=h).json()
    file_items = [i for i in listed_size_desc["items"] if not i["is_dir"]]
    assert file_items[0]["name"] == "big.txt"

    # Search
    nested = docs / "sub"
    nested.mkdir()
    (nested / "needle_report.txt").write_text("found", encoding="utf-8")
    search = client.get("/api/pc/fs/search", params={"root": str(sandbox), "q": "needle", "limit": 10}, headers=h).json()
    assert len(search["items"]) == 1
    assert search["items"][0]["name"] == "needle_report.txt"

    # Rename
    ren = client.post("/api/pc/fs/rename", json={"path": str(sandbox / "alpha.txt"), "new_name": "renamed.txt"}, headers=h)
    assert ren.status_code == 200
    renamed = sandbox / "renamed.txt"
    assert renamed.is_file()
    assert client.post("/api/pc/fs/rename", json={"path": str(renamed), "new_name": "NUL"}, headers=h).status_code == 400

    # Copy conflict modes: rename / skip / overwrite + block self-copy
    cp1 = client.post("/api/pc/fs/copy", json={"source": str(renamed), "destination_dir": str(docs), "conflict": "rename"}, headers=h)
    assert cp1.status_code == 200
    assert (docs / "renamed.txt").is_file()
    cp2 = client.post("/api/pc/fs/copy", json={"source": str(renamed), "destination_dir": str(docs), "conflict": "rename"}, headers=h)
    assert cp2.status_code == 200
    assert Path(cp2.json()["item"]["path"]).name == "renamed (1).txt"
    cp3 = client.post("/api/pc/fs/copy", json={"source": str(renamed), "destination_dir": str(docs), "conflict": "skip"}, headers=h)
    assert cp3.status_code == 200 and cp3.json()["skipped"] is True
    assert client.post("/api/pc/fs/copy", json={"source": str(docs), "destination_dir": str(nested)}, headers=h).status_code == 400

    # Move + block self-move
    assert client.post("/api/pc/fs/move", json={"source": str(docs), "destination_dir": str(nested)}, headers=h).status_code == 400
    mv = client.post("/api/pc/fs/move", json={"source": str(renamed), "destination_dir": str(docs), "conflict": "overwrite"}, headers=h)
    assert mv.status_code == 200
    assert not renamed.exists()
    assert (docs / "renamed.txt").is_file()

    # Upload streaming PUT + conflict rename
    payload = b"uploaded file bytes 12345"
    up1 = client.put(
        "/api/pc/fs/upload",
        params={"dir": str(docs), "filename": "note.txt", "conflict": "rename"},
        content=payload,
        headers={**h, "Content-Length": str(len(payload))},
    )
    assert up1.status_code == 201
    assert up1.json()["sha256"] == hashlib.sha256(payload).hexdigest()
    up2 = client.put(
        "/api/pc/fs/upload",
        params={"dir": str(docs), "filename": "note.txt", "conflict": "rename"},
        content=payload,
        headers={**h, "Content-Length": str(len(payload))},
    )
    assert up2.status_code == 201
    assert up2.json()["name"] == "note (1).txt"

    # Download GET + HEAD + ETag
    dl_path = str(docs / "note.txt")
    dl = client.get("/api/pc/fs/download", params={"path": dl_path}, headers=h)
    assert dl.status_code == 200
    assert dl.content == payload
    assert "etag" in dl.headers
    dl_head = client.head("/api/pc/fs/download", params={"path": dl_path}, headers=h)
    assert dl_head.status_code == 200
    assert dl_head.content == b""

    # Preview: photo -> WebP, text -> JSON with truncation, binary -> 415
    prev_img = client.get("/api/pc/fs/preview", params={"path": str(img_path), "max_dim": 200}, headers=h)
    assert prev_img.status_code == 200
    assert prev_img.headers["content-type"] == "image/webp"
    with Image.open(io.BytesIO(prev_img.content)) as thumb:
        assert max(thumb.size) <= 200

    prev_txt = client.get("/api/pc/fs/preview", params={"path": str(sandbox / "big.txt")}, headers=h)
    assert prev_txt.status_code == 200
    assert prev_txt.json()["truncated"] is True
    assert prev_txt.json()["kind"] == "text"

    assert client.get("/api/pc/fs/preview", params={"path": str(sandbox / "beta.bin")}, headers=h).status_code == 415

    # Open: safe .txt succeeds (mocked), scripts/executables blocked 403
    script_file = sandbox / "bad.ps1"
    script_file.write_text("Write-Host 'hi'", encoding="utf-8")
    exe_file = sandbox / "tool.exe"
    exe_file.write_bytes(b"MZ")
    with patch("os.startfile") as startfile_mock:
        ok_open = client.post("/api/pc/fs/open", json={"path": dl_path}, headers=h)
        assert ok_open.status_code == 200
        startfile_mock.assert_called_once_with(str(docs / "note.txt"))
        assert client.post("/api/pc/fs/open", json={"path": str(script_file)}, headers=h).status_code == 403
        assert client.post("/api/pc/fs/open", json={"path": str(exe_file)}, headers=h).status_code == 403

    # Delete calls recycle_path (never permanent unlink), drive root blocked
    with patch.object(pc_host, "recycle_path") as recycle_mock:
        del_res = client.delete("/api/pc/fs/item", params={"path": dl_path}, headers=h)
        assert del_res.status_code == 200
        assert del_res.json()["recycled"] is True
        recycle_mock.assert_called_once_with(docs / "note.txt")
    assert client.delete("/api/pc/fs/item", params={"path": "C:\\"}, headers=h).status_code in (400, 403)

    # Send to chat creates message + attachment downloadable via /api/files/{id}
    stc = client.post("/api/pc/fs/send-to-chat", json={"path": str(img_path), "caption": "From explorer"}, headers=h)
    assert stc.status_code == 201
    msg = stc.json()
    assert msg["body"] == "From explorer"
    assert msg["attachment"]["filename"] == "photo.png"
    messages = client.get("/api/messages", headers=h).json()["items"]
    assert any(m["id"] == msg["id"] for m in messages)
    file_dl = client.get(f"/api/files/{msg['attachment']['id']}", headers=h)
    assert file_dl.status_code == 200
    assert file_dl.content == img_path.read_bytes()


def test_apps_catalog_lnk_parser_pinned_launch_and_window_manager(sandbox_setup, tmp_path: Path):
    _app, client, owner, _phone_id, bearer, origin, sandbox, _outside, _lib = sandbox_setup
    h = _headers(bearer, origin)

    # Build fake Start Menu with safe app, uninstaller, and blocked PowerShell shortcut
    start_menu = tmp_path / "start_menu"
    start_menu.mkdir()
    safe_exe = sandbox / "SampleApp.exe"
    safe_exe.write_bytes(b"MZ")
    ps_exe = sandbox / "powershell.exe"
    ps_exe.write_bytes(b"MZ")

    safe_lnk = start_menu / "Sample App.lnk"
    safe_lnk.write_bytes(_build_minimal_lnk(str(safe_exe)))
    uninstall_lnk = start_menu / "Uninstall Sample App.lnk"
    uninstall_lnk.write_bytes(_build_minimal_lnk(str(safe_exe)))
    ps_lnk = start_menu / "Hidden Shell.lnk"
    ps_lnk.write_bytes(_build_minimal_lnk(str(ps_exe)))

    assert pc_host.parse_lnk_target(safe_lnk) == str(safe_exe)
    assert pc_host.parse_lnk_target(ps_lnk) == str(ps_exe)

    with patch.object(pc_host, "_start_menu_dirs", return_value=[start_menu]):
        cat = client.get("/api/pc/apps/catalog", params={"refresh": True}, headers=h)
        assert cat.status_code == 200
        items = cat.json()["items"]
        assert [i["name"] for i in items] == ["Sample App"]
        catalog_id = items[0]["id"]

        # Non-owner cannot pin arbitrary exe_path -> 403, can pin verified catalog_id -> 201
        assert client.post("/api/pc/apps/pinned", json={"exe_path": str(safe_exe)}, headers=h).status_code == 403
        pin_cat = client.post("/api/pc/apps/pinned", json={"catalog_id": catalog_id}, headers=h)
        assert pin_cat.status_code == 201

        # Owner cannot pin blocked shell executable -> 403
        assert owner.post("/api/pc/apps/pinned", json={"exe_path": str(ps_exe)}, headers={"Origin": origin}).status_code == 403
        # Owner pins valid exe -> 201
        pin_owner = owner.post("/api/pc/apps/pinned", json={"name": "Sample Exe", "exe_path": str(safe_exe)}, headers={"Origin": origin})
        assert pin_owner.status_code == 201
        pinned_id = pin_owner.json()["id"]

        # Launch via catalog_id and pinned_id (mocked), reject unknown/malformed
        with patch.object(pc_host, "launch_app", return_value={"launched": True, "path": str(safe_exe), "pid": 4321}) as launch_mock:
            l1 = client.post("/api/pc/apps/launch", json={"catalog_id": catalog_id}, headers=h)
            assert l1.status_code == 200
            l2 = client.post("/api/pc/apps/launch", json={"pinned_id": pinned_id}, headers=h)
            assert l2.status_code == 200
            assert launch_mock.call_count == 2
        assert client.post("/api/pc/apps/launch", json={"catalog_id": "nonexistent"}, headers=h).status_code == 404
        assert client.post("/api/pc/apps/launch", json={}, headers=h).status_code == 400
        assert client.post("/api/pc/apps/launch", json={"pinned_id": "not-a-uuid"}, headers=h).status_code == 422

        # Unpin works
        assert client.delete(f"/api/pc/apps/pinned/{pinned_id}", headers=h).status_code == 204

    # Running windows & window control
    fake_windows = [{"hwnd": 1001, "pid": 9999, "title": "Editor", "process_name": "editor.exe", "memory_mb": 42.5, "minimized": False, "maximized": False, "focused": True}]
    with patch.object(pc_host, "list_running_windows", return_value=fake_windows):
        run = client.get("/api/pc/apps/running", headers=h)
        assert run.status_code == 200
        assert run.json()["windows"] == fake_windows

    # Kill requires confirm=True and protects server PID
    assert client.post("/api/pc/apps/window", json={"pid": 9999, "action": "kill", "confirm": False}, headers=h).status_code == 400
    assert client.post("/api/pc/apps/window", json={"pid": os.getpid(), "action": "kill", "confirm": True}, headers=h).status_code == 403

    with patch.object(pc_host, "control_window", return_value={"ok": True, "action": "focus", "hwnd": 1001}) as ctrl_mock:
        wres = client.post("/api/pc/apps/window", json={"hwnd": 1001, "action": "focus"}, headers=h)
        assert wres.status_code == 200
        ctrl_mock.assert_called_once_with(1001, None, "focus")


def test_system_status_volume_media_keys_brightness_power_and_audit(sandbox_setup):
    _app, client, owner, _phone_id, bearer, origin, _sandbox, _outside, _lib = sandbox_setup
    h = _headers(bearer, origin)

    st = client.get("/api/pc/system/status", headers=h)
    assert st.status_code == 200
    body = st.json()
    for field in ("hostname", "cpu_percent", "cpu_count", "ram_used_bytes", "ram_total_bytes", "ram_percent", "disks", "uptime_seconds", "volume", "brightness", "route"):
        assert field in body

    with patch.object(pc_host, "set_volume", return_value={"level": 45, "muted": False, "supported": True}) as vol_mock:
        v = client.post("/api/pc/system/volume", json={"level": 45, "muted": False}, headers=h)
        assert v.status_code == 200 and v.json()["level"] == 45
        vol_mock.assert_called_once()

    with patch.object(pc_host, "send_media_key") as mk_mock:
        mk = client.post("/api/pc/system/media-key", json={"key": "play_pause"}, headers=h)
        assert mk.status_code == 200
        mk_mock.assert_called_once_with("play_pause")

    with patch.object(pc_host, "set_brightness", return_value={"level": 70, "supported": True}) as br_mock:
        br = client.post("/api/pc/system/brightness", json={"level": 70}, headers=h)
        assert br.status_code == 200 and br.json()["level"] == 70
        br_mock.assert_called_once_with(70)

    # Power actions: lock & sleep ok; restart & shutdown require confirm=True
    with patch.object(pc_host, "execute_power_action", side_effect=lambda act: {"ok": True, "action": act}) as pwr_mock:
        assert client.post("/api/pc/system/power", json={"action": "lock"}, headers=h).status_code == 200
        assert client.post("/api/pc/system/power", json={"action": "sleep"}, headers=h).status_code == 200
        assert client.post("/api/pc/system/power", json={"action": "restart", "confirm": False}, headers=h).status_code == 400
        assert client.post("/api/pc/system/power", json={"action": "shutdown", "confirm": False}, headers=h).status_code == 400
        assert client.post("/api/pc/system/power", json={"action": "restart", "confirm": True}, headers=h).status_code == 200
        assert client.post("/api/pc/system/power", json={"action": "shutdown", "confirm": True}, headers=h).status_code == 200
        assert pwr_mock.call_count == 4

    audit = owner.get("/api/pc/audit", headers={"Origin": origin}).json()
    actions = {entry["action"] for entry in audit}
    assert "system.volume" in actions
    assert "system.media_key" in actions
    assert "system.brightness" in actions
    assert "system.power.lock" in actions
    assert "system.power.restart" in actions
    assert "system.power.shutdown" in actions


def test_media_stream_range_206_416_tickets_playlist_and_transcode(sandbox_setup):
    app, client, _owner, _phone_id, bearer, origin, sandbox, outside, _lib = sandbox_setup
    h = _headers(bearer, origin)

    data = bytes(range(100))
    mp4 = sandbox / "alpha.mp4"
    mp4.write_bytes(data)
    mp4_b = sandbox / "beta.mp4"
    mp4_b.write_bytes(b"second-video")
    mp3 = sandbox / "track.mp3"
    mp3.write_bytes(b"audio-track")
    mkv = sandbox / "movie.mkv"
    mkv.write_bytes(b"mkv-bytes")

    # Outside allowed_drives -> 403
    assert client.post("/api/pc/stream/ticket", json={"path": str(outside / "secret.txt")}, headers=h).status_code == 403

    # Issue ticket -> DB stores ONLY SHA-256 hash
    t_res = client.post("/api/pc/stream/ticket", json={"path": str(mp4)}, headers=h)
    assert t_res.status_code == 200
    t_json = t_res.json()
    ticket = t_json["ticket"]
    assert t_json["media_kind"] == "video"
    assert t_json["native_playable"] is True
    with app.state.pool.connection() as db:
        row = db.execute(
            "SELECT token_hash, file_path FROM pc_stream_tickets WHERE token_hash = %s",
            (security.digest(ticket),),
        ).fetchone()
    assert row is not None
    assert row["file_path"] == str(mp4)

    # Full 200 stream + Accept-Ranges
    full = client.get("/api/pc/stream", params={"ticket": ticket})
    assert full.status_code == 200
    assert full.headers.get("accept-ranges") == "bytes"
    assert full.content == data

    # Tampered path parameter is ignored when ticket is provided
    tampered = client.get("/api/pc/stream", params={"ticket": ticket, "path": str(mp4_b)})
    assert tampered.status_code == 200
    assert tampered.content == data

    # Range 206 slices
    r1 = client.get("/api/pc/stream", params={"ticket": ticket}, headers={"Range": "bytes=10-29"})
    assert r1.status_code == 206
    assert r1.headers["content-range"] == "bytes 10-29/100"
    assert r1.headers["content-length"] == "20"
    assert r1.content == data[10:30]

    r2 = client.get("/api/pc/stream", params={"ticket": ticket}, headers={"Range": "bytes=80-"})
    assert r2.status_code == 206
    assert r2.headers["content-range"] == "bytes 80-99/100"
    assert r2.content == data[80:]

    r3 = client.get("/api/pc/stream", params={"ticket": ticket}, headers={"Range": "bytes=-15"})
    assert r3.status_code == 206
    assert r3.headers["content-range"] == "bytes 85-99/100"
    assert r3.content == data[-15:]

    # HEAD returns headers with empty body
    hd = client.head("/api/pc/stream", params={"ticket": ticket}, headers={"Range": "bytes=0-9"})
    assert hd.status_code == 206
    assert hd.headers["content-length"] == "10"
    assert hd.content == b""

    # Invalid / out-of-range -> 416
    for bad_range in ("bytes=500-600", "bytes=50-10", "items=0-10", "bytes=0-5,10-15"):
        bad = client.get("/api/pc/stream", params={"ticket": ticket}, headers={"Range": bad_range})
        assert bad.status_code == 416, f"Expected 416 for {bad_range}"
        assert bad.headers["content-range"] == "bytes */100"

    # Expired ticket -> 401
    with app.state.pool.connection() as db:
        db.execute(
            "UPDATE pc_stream_tickets SET expires_at = now() - interval '1 minute' WHERE token_hash = %s",
            (security.digest(ticket),),
        )
    assert client.get("/api/pc/stream", params={"ticket": ticket}).status_code == 401
    assert client.get("/api/pc/stream", params={"ticket": "invalid-ticket"}).status_code == 401

    # Playlist returns sibling video files only, sorted with accurate current_index
    pl = client.get("/api/pc/stream/playlist", params={"path": str(mp4_b)}, headers=h).json()
    assert pl["media_kind"] == "video"
    pl_names = [i["name"] for i in pl["items"]]
    assert pl_names == ["alpha.mp4", "beta.mp4", "movie.mkv"]
    assert pl["current_index"] == 1
    assert "track.mp3" not in pl_names

    # Transcode returns 415 when ffmpeg is absent
    with patch.object(pc_host, "find_ffmpeg", return_value=None):
        assert client.get("/api/pc/stream", params={"path": str(mp4), "quality": "480p"}, headers=h).status_code == 415
        assert client.get("/api/pc/stream", params={"path": str(mp4), "quality": "audio-low"}, headers=h).status_code == 415
        assert client.get("/api/pc/stream", params={"path": str(mkv), "quality": "original"}, headers=h).status_code == 415

    # Transcode streams bytes cleanly when ffmpeg subprocess is mocked
    class FakeStdout:
        def __init__(self, chunks: list[bytes]):
            self._chunks = list(chunks)

        async def read(self, _n: int) -> bytes:
            return self._chunks.pop(0) if self._chunks else b""

    class FakeProc:
        def __init__(self):
            self.stdout = FakeStdout([b"frag1-", b"frag2"])
            self.returncode = 0

        def terminate(self):
            self.returncode = 0

        def kill(self):
            self.returncode = 0

        async def wait(self):
            return 0

    async def fake_exec(*_args, **_kwargs):
        return FakeProc()

    with patch.object(pc_host, "find_ffmpeg", return_value=Path("C:/ffmpeg/ffmpeg.exe")), patch(
        "local_transfer.modules.media_stream.asyncio.create_subprocess_exec", side_effect=fake_exec
    ):
        tr = client.get("/api/pc/stream", params={"path": str(mp4), "quality": "480p"}, headers=h)
        assert tr.status_code == 200
        assert tr.headers["content-type"] == "video/mp4"
        assert tr.content == b"frag1-frag2"
