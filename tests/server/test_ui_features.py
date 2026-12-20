import io
import os
import re
import secrets
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest
import uvicorn
from PIL import Image
from playwright.sync_api import expect, sync_playwright

from local_transfer.api.main import create_app


def _find_pg_bin() -> Path | None:
    pgctl = Path(os.environ["LOCALAPPDATA"]) / "LocalTransfer" / "tools" / "pgsql" / "bin" / "pg_ctl.exe"
    return pgctl.parent if pgctl.is_file() else None


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture()
def ui_server(tmp_path: Path):
    pg_bin = _find_pg_bin()
    if pg_bin is None:
        pytest.skip("PostgreSQL tools not installed in LOCALAPPDATA")

    pg_port = _free_port()
    web_port = _free_port()
    origin = f"http://127.0.0.1:{web_port}"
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
             "-o", f"-h 127.0.0.1 -p {pg_port}", "-w"],
            check=True, stdout=pg_out, stderr=pg_out, creationflags=no_win,
        )

    old_env = {k: os.environ.get(k) for k in ("LT_DATABASE_URL", "LT_RUNTIME", "LT_LIBRARY", "LT_ORIGIN", "LT_WEB_DIR")}
    os.environ["LT_DATABASE_URL"] = f"postgresql://local_transfer:{password}@127.0.0.1:{pg_port}/postgres"
    os.environ["LT_RUNTIME"] = str(runtime)
    os.environ["LT_LIBRARY"] = str(library)
    os.environ["LT_ORIGIN"] = origin
    os.environ["LT_WEB_DIR"] = str(Path(__file__).resolve().parents[2] / "apps" / "web" / "dist")

    app = create_app()
    config = uvicorn.Config(app, host="127.0.0.1", port=web_port, log_level="warning", timeout_graceful_shutdown=2)
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()

    deadline = time.monotonic() + 15
    while not server.started and time.monotonic() < deadline:
        time.sleep(0.05)

    try:
        yield origin, runtime, app
    finally:
        server.should_exit = True
        thread.join(timeout=5)
        for k, v in old_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        subprocess.run(
            [str(pg_bin / "pg_ctl.exe"), "stop", "-D", str(db_dir), "-m", "fast", "-w"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=no_win,
        )


def test_ui_photo_links_outbox_status_and_lazy_chunks(ui_server):
    from local_transfer.modules.pairing import digest
    origin, runtime, app = ui_server
    ticket = secrets.token_urlsafe(32)
    (runtime / "owner-ticket").write_text(ticket, encoding="ascii")
    pair_token = secrets.token_urlsafe(32)
    with app.state.pool.connection() as db:
        db.execute("INSERT INTO pairings VALUES (%s, now() + interval '3 minutes')", (digest(pair_token),))

    with sync_playwright() as p:
        try:
            browser = p.chromium.launch(channel="chrome")
        except Exception:
            browser = p.chromium.launch(channel="msedge")
        host_ctx = browser.new_context()
        host_ctx.add_init_script('window.pywebview = {api: {}}')
        phone_ctx = browser.new_context(**p.devices["Pixel 7"])
        host = host_ctx.new_page()
        phone = phone_ctx.new_page()
        errors = []
        host.on("pageerror", lambda e: errors.append(f"host: {e}"))
        phone.on("pageerror", lambda e: errors.append(f"phone: {e}"))

        host.goto(f"{origin}/#owner={ticket}")
        expect(host.get_by_role("heading", name="Connect your devices")).to_be_visible(timeout=15_000)
        expect(host.get_by_role('heading', name='Windows shortcuts')).to_have_count(0)
        pair_url = f"{origin}/#pair={pair_token}"

        phone.goto(pair_url)
        expect(phone.get_by_role("heading", name="Temp", exact=True)).to_be_visible(timeout=15_000)
        expect(phone.locator(".host-status.online")).to_be_visible(timeout=15_000)
        expect(phone.get_by_role("button", name="Scan QR code")).to_have_count(0)

        host.get_by_role("button", name="Chat", exact=True).click()
        # 1. Linkification + 12h time format
        host.get_by_role("textbox", name="Message").fill("Docs at https://example.com/guide")
        host.get_by_role("button", name="Send message").click()
        link = phone.locator(".bubble a[href='https://example.com/guide']")
        expect(link).to_be_visible(timeout=15_000)
        expect(phone.locator(".bubble .message-meta time").first).to_contain_text(r"M")

        # 2. Portrait photo: no filename footer + dynamic server aspect-ratio + lazy FileViewer
        buf = io.BytesIO()
        Image.new("RGB", (200, 400), "#2f6a52").save(buf, "PNG")
        phone.locator('input[type="file"]').set_input_files(
            {"name": "portrait-test.png", "mimeType": "image/png", "buffer": buf.getvalue()}
        )
        preview_btn = phone.get_by_role("button", name="Preview portrait-test.png")
        expect(preview_btn).to_be_visible(timeout=15_000)
        expect(preview_btn).to_have_class(re.compile(r"\bpreview\b.*\bhas-dims\b"))
        box = preview_btn.bounding_box()
        assert box is not None and box["height"] > box["width"], f"Expected portrait preview box, got {box}"
        expect(preview_btn.locator(".preview-placeholder")).to_have_count(0)
        expect(preview_btn.locator("img")).to_be_visible(timeout=10_000)
        # Photo bubble should have no filename footer row and no .fresh send-pop blink after upload handoff
        expect(phone.locator(".message-item.has-preview .attachment-file-row")).to_have_count(0)
        expect(phone.locator(".message-line.fresh")).to_have_count(0)
        preview_btn.tap()
        expect(phone.get_by_role("dialog", name="portrait-test.png")).to_be_visible(timeout=10_000)
        phone.get_by_role("button", name="Close viewer").tap()

        # 3. Offline status dot + offline outbox queue auto-flush
        phone_ctx.set_offline(True)
        phone.evaluate("window.dispatchEvent(new Event('offline'))")
        expect(phone.locator(".host-status.offline")).to_be_visible(timeout=10_000)
        phone.get_by_role("textbox", name="Message").fill("Queued while offline")
        phone.get_by_role("button", name="Send message").click()
        expect(phone.locator(".chat").get_by_text("Queued while offline", exact=True)).to_be_visible(timeout=5_000)
        expect(phone.get_by_label("Waiting to send")).to_be_visible(timeout=5_000)

        phone_ctx.set_offline(False)
        phone.evaluate("window.dispatchEvent(new Event('online'))")
        expect(phone.locator(".host-status.online")).to_be_visible(timeout=15_000)
        expect(host.get_by_text("Queued while offline", exact=True)).to_be_visible(timeout=15_000)
        expect(phone.get_by_label("Waiting to send")).to_have_count(0, timeout=10_000)

        # 4. Mobile Chats drawer UI + create/rename/delete + multi-select attach sheet
        phone.get_by_role("button", name="Switch chat, current: Temp").tap()
        drawer = phone.get_by_role("dialog", name="Chats")
        expect(drawer).to_be_visible(timeout=5_000)
        name_input = drawer.get_by_role("textbox", name="Chat name")
        expect(name_input).to_have_attribute("placeholder", "Chat name")
        expect(drawer.locator(".thread-footer-note")).to_have_count(0)
        name_input.fill("Private")
        drawer.get_by_role("button", name="New", exact=True).tap()
        expect(phone.get_by_role("heading", name="Private", exact=True)).to_be_visible(timeout=10_000)
        phone.get_by_role("button", name="Switch chat, current: Private").tap()
        expect(drawer).to_be_visible(timeout=5_000)
        drawer.get_by_role("button", name="Options for Private").tap()
        phone.get_by_role("button", name="Rename chat").tap()
        drawer.get_by_role("textbox", name="Rename Private").fill("Vault")
        drawer.get_by_role("button", name="Save chat name").tap()
        expect(drawer.get_by_text("Vault", exact=True)).to_be_visible(timeout=10_000)
        drawer.get_by_role("button", name="Options for Vault").tap()
        phone.get_by_role("button", name="Delete chat").tap()
        confirm = phone.get_by_role("dialog", name="Delete chat")
        expect(confirm).to_be_visible(timeout=5_000)
        confirm.get_by_role("button", name="Delete chat", exact=True).tap()
        expect(phone.get_by_role("heading", name="Temp", exact=True)).to_be_visible(timeout=10_000)
        drawer.get_by_role("button", name="Close chats").tap()

        # 5. Lazy-loaded Library chunk
        phone.get_by_role("button", name="Library", exact=True).tap()
        expect(phone.get_by_text("portrait-test.png", exact=True)).to_be_visible(timeout=15_000)

        assert not errors, errors
        browser.close()

def test_file_queue_survives_reload_and_speed_test_isolated(ui_server):
    from local_transfer.modules.pairing import digest

    origin, runtime, app = ui_server
    owner_token = secrets.token_urlsafe(32)
    phone_token = secrets.token_urlsafe(32)
    (runtime / "owner-ticket").write_text(owner_token, encoding="ascii")
    with app.state.pool.connection() as db:
        db.execute("INSERT INTO pairings VALUES (%s, now() + interval '3 minutes')", (digest(phone_token),))

    with sync_playwright() as p:
        try:
            browser = p.chromium.launch(channel="chrome")
        except Exception:
            browser = p.chromium.launch(channel="msedge")
        desktop = browser.new_context(viewport={"width": 1280, "height": 840}).new_page()
        phone_context = browser.new_context(**p.devices["Pixel 7"], reduced_motion="reduce")
        phone = phone_context.new_page()
        desktop.goto(origin + "/#owner=" + owner_token)
        phone.goto(origin + "/#pair=" + phone_token)
        expect(phone.locator(".host-status.online")).to_be_visible(timeout=15000)
        desktop.get_by_role("button", name="Chat", exact=True).click()
        phone_context.set_offline(True)
        phone.evaluate("window.dispatchEvent(new Event('offline'))")
        expect(phone.locator(".host-status.offline")).to_be_visible()
        phone.locator('input[type="file"]').set_input_files([
            {"name": "offline one.txt", "mimeType": "text/plain", "buffer": b"first"},
            {"name": "offline two.txt", "mimeType": "text/plain", "buffer": b"second"},
        ])
        expect(phone.locator(".pending-batch-card")).to_be_visible()
        expect(phone.get_by_label("Waiting to send")).to_be_visible()
        expect(phone.get_by_role("region", name="File transfers")).to_have_count(0)
        assert phone.locator(".pending-batch-card").evaluate("(node) => getComputedStyle(node).animationName") == "none"
        phone_context.set_offline(False)
        phone.reload()
        expect(phone.locator(".host-status.online")).to_be_visible(timeout=15000)
        expect(phone.locator(".pending-batch-card")).to_have_count(0, timeout=15000)
        batch = desktop.get_by_role("button", name=r"2 files", exact=False)
        expect(batch).to_be_visible(timeout=15000)
        batch.click()
        expect(desktop.get_by_role("button", name="offline one.txt")).to_be_visible()
        desktop.screenshot(path=runtime.parent / 'desktop-transfers.png', animations='disabled')
        expect(phone.get_by_label("Delivered", exact=True)).to_be_visible(timeout=15000)
        phone.get_by_role("button", name="Connection", exact=True).tap()
        phone.get_by_role("button", name="Test transfer speed").tap()
        expect(phone.get_by_text("Phone to laptop", exact=True)).to_be_visible(timeout=20000)
        expect(phone.get_by_text("Laptop to phone", exact=True)).to_be_visible()
        phone.screenshot(path=runtime.parent / 'android-speed.png', animations='disabled')
        with app.state.pool.connection() as db:
            assert db.execute("SELECT count(*) FROM messages").fetchone()["count"] == 2
        browser.close()


def test_server_disconnect_clears_green_and_cached_chat_reloads_cleanly(ui_server):
    from local_transfer.modules.pairing import digest

    origin, runtime, app = ui_server
    owner_token = secrets.token_urlsafe(32)
    phone_token = secrets.token_urlsafe(32)
    (runtime / "owner-ticket").write_text(owner_token, encoding="ascii")
    with app.state.pool.connection() as db:
        db.execute("INSERT INTO pairings VALUES (%s, now() + interval '3 minutes')", (digest(phone_token),))

    with sync_playwright() as p:
        try:
            browser = p.chromium.launch(channel="chrome")
        except Exception:
            browser = p.chromium.launch(channel="msedge")
        host = browser.new_context().new_page()
        phone_ctx = browser.new_context(**p.devices["Pixel 7"])
        phone = phone_ctx.new_page()

        host.goto(origin + "/#owner=" + owner_token)
        phone.goto(origin + "/#pair=" + phone_token)
        expect(phone.locator(".host-status.online")).to_be_visible(timeout=15_000)

        host.get_by_role("button", name="Chat", exact=True).click()
        host.get_by_role("textbox", name="Message").fill("Cached before disconnect")
        host.get_by_role("button", name="Send message").click()
        expect(phone.get_by_text("Cached before disconnect", exact=True)).to_be_visible(timeout=15_000)

        # Simulate silent server drop (no browser offline event): /api/sync fails while WS stays open.
        phone_ctx.route("**/api/sync*", lambda route: route.abort("connectionrefused"))
        expect(phone.locator(".host-status.offline")).to_be_visible(timeout=10_000)
        phone_ctx.unroute("**/api/sync*")

        # Reconnects cleanly, then test cached reload while /api/* is offline.
        expect(phone.locator(".host-status.online")).to_be_visible(timeout=10_000)
        phone_ctx.route("**/api/**", lambda route: route.abort("connectionrefused"))
        phone.reload()
        expect(phone.get_by_text("Cached before disconnect", exact=True)).to_be_visible(timeout=10_000)
        expect(phone.locator(".host-status.offline")).to_be_visible(timeout=10_000)
        expect(phone.locator(".empty-chat")).to_have_count(0)
        browser.close()


