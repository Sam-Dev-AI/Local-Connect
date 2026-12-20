"""Run against an isolated Windows host started by the launcher."""
import argparse
import hashlib
import json
import os
import secrets
import ssl
import subprocess
import time
import urllib.request
from datetime import datetime
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile
from zoneinfo import ZoneInfo

import psycopg
from PIL import Image
from playwright.sync_api import expect, sync_playwright

parser = argparse.ArgumentParser()
parser.add_argument("--origin", required=True)
parser.add_argument("--runtime", type=Path, required=True)
args = parser.parse_args()
assert args.runtime.name.startswith("smoke-"), "Use an isolated smoke-test runtime"
origin = args.origin.rstrip("/")
cert = args.runtime / "caddy/pki/authorities/local/root.crt"
with urllib.request.urlopen(origin + "/health", context=ssl.create_default_context(cafile=str(cert))) as health:
    assert health.status == 200

ticket = secrets.token_urlsafe(32)
(args.runtime / "owner-ticket").write_text(ticket, encoding="ascii")
headers = {"Origin": origin}
identifier = secrets.token_hex(4)
payload = secrets.token_bytes(32_768)
filename = f"transfer-{identifier}.txt"

def test_certificate_pin():
    # Trust only this isolated server key in the disposable Chrome profiles.
    script = """
const tls = require('node:tls');
const fs = require('node:fs');
const crypto = require('node:crypto');
const address = new URL(process.argv[1]);
const connection = tls.connect({
    host: address.hostname, port: Number(address.port || 443), ca: fs.readFileSync(process.argv[2])
}, () => {
    const spki = connection.getPeerX509Certificate().publicKey.export({type: 'spki', format: 'der'});
    process.stdout.write(crypto.createHash('sha256').update(spki).digest('base64'));
    connection.end();
});
"""
    return subprocess.check_output(["node", "-e", script, origin, str(cert)], text=True).strip()

os.environ["NODE_EXTRA_CA_CERTS"] = str(cert)


def hold_message(touch, target):
    bounds = target.bounding_box()
    assert bounds is not None
    touch.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [
        {"x": bounds["x"] + bounds["width"] / 2, "y": bounds["y"] + bounds["height"] / 2}]})


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(channel="chrome", args=["--ignore-certificate-errors-spki-list=" + test_certificate_pin()])
    host_context = browser.new_context(accept_downloads=True)
    phone_context = browser.new_context(accept_downloads=True, **playwright.devices["Pixel 7"])
    host = host_context.new_page()
    phone = phone_context.new_page()
    errors = []
    for page in (host, phone):
        page.on("pageerror", lambda error: errors.append(str(error)))
    with host.expect_response(lambda response: response.url == origin + "/api/pairings" and
                              response.request.method == "POST", timeout=15_000) as generated:
        host.goto(origin + "/#owner=" + ticket)
    expect(host.get_by_role("heading", name="Connect your devices")).to_be_visible()
    qr = host.get_by_alt_text("Scan this QR code to pair your Android phone")
    expect(qr).to_be_visible(timeout=15_000)
    assert qr.evaluate("image => image.complete && image.naturalWidth >= 200")
    expect(host.get_by_role("heading", name="Trust this connection")).to_be_visible()
    expect(host.get_by_role("heading", name="Windows laptop")).to_be_visible()
    with host.expect_download() as certificate_download:
        host.get_by_role("link", name="Download Android certificate").click()
    assert certificate_download.value.suggested_filename == "LocalTransfer-CA.crt"
    assert Path(certificate_download.value.path()).read_bytes() == cert.read_bytes()
    host.get_by_role("button", name="Collapse sidebar").click()
    expect(host.get_by_role("button", name="Expand sidebar")).to_have_attribute("aria-expanded", "false")
    expect(host.get_by_role("button", name="Connection")).to_have_attribute("aria-current", "page")
    host.get_by_role("button", name="Expand sidebar").click()
    expect(host.get_by_role("button", name="Collapse sidebar")).to_have_attribute("aria-expanded", "true")
    app_context = host_context.request
    pairing = generated.value
    assert pairing.ok, pairing.text()
    qr_url = pairing.json()["url"]
    assert qr_url.startswith(origin + "/#pair=")
    assert app_context.get(origin + "/api/host").json()["origin"] == origin
    phone.goto(origin)
    with phone.expect_download() as phone_certificate:
        phone.get_by_role("link", name="Download Android certificate").tap()
    assert phone_certificate.value.suggested_filename == "LocalTransfer-CA.crt"
    assert Path(phone_certificate.value.path()).read_bytes() == cert.read_bytes()
    phone.goto(qr_url)
    expect(phone.get_by_role("heading", name="Chat", exact=True)).to_be_visible()
    expect(phone.get_by_role("button", name="Attach files")).to_be_enabled(timeout=15_000)
    assert phone_context.request.post(origin + "/api/host/windows-trust", headers=headers).status == 403
    expect(host.get_by_text("Android phone", exact=True).first).to_be_visible(timeout=12_000)
    assert not phone.evaluate("document.documentElement.scrollWidth > window.innerWidth")
    expect(phone.get_by_role("button", name="Chat", exact=True)).to_be_visible()
    assert phone.evaluate("isSecureContext && !matchMedia('(display-mode: standalone)').matches")
    repeated = phone_context.request.post(origin + "/api/pairings/redeem", headers=headers,
                                         data={"token": qr_url.split("#pair=")[1]})
    assert repeated.status == 400

    host.get_by_role("button", name="Chat", exact=True).click()
    phrase = "Windows message " + identifier
    host.get_by_role("textbox", name="Message").fill(phrase)
    host.get_by_role("button", name="Send message").click()
    expect(phone.get_by_text(phrase, exact=True)).to_be_visible(timeout=15_000)
    phrase_back = "Android message " + identifier
    phone.get_by_role("textbox", name="Message").fill(phrase_back)
    phone.get_by_role("button", name="Send message").click()
    expect(host.get_by_text(phrase_back, exact=True)).to_be_visible(timeout=15_000)

    outgoing = host.locator(".message-item").filter(has_text=phrase)
    expect(outgoing.get_by_text("Windows laptop", exact=True)).to_have_count(0)
    action = outgoing.get_by_role("button", name="Message actions")
    host.mouse.move(0, 0)
    expect(action).to_have_css("opacity", "0")
    outgoing.hover()
    action.click()
    host.locator(".message-menu:popover-open").get_by_role("button", name="Edit message").click()
    edited = phrase + " edited"
    host.get_by_role("textbox", name="Message").fill(edited)
    host.get_by_role("button", name="Save changes").click()
    expect(phone.get_by_text(edited, exact=True)).to_be_visible(timeout=15_000)
    text_id = next(item["id"] for item in app_context.get(origin + "/api/messages").json()["items"] if item["body"] == edited)
    assert phone_context.request.patch(origin + "/api/messages/" + text_id, headers=headers,
                                        data={"body": "Denied"}).status == 403

    touch = phone_context.new_cdp_session(phone)
    own_phone_bubble = phone.locator(".message-item").filter(has_text=phrase_back)
    hold_message(touch, own_phone_bubble.locator(".bubble"))
    expect(phone.locator(".message-menu:popover-open").get_by_role("button", name="Edit message")).to_be_visible(timeout=3000)
    touch.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
    phone.locator(".message-menu:popover-open").get_by_role("button", name="Edit message").tap()
    expect(phone.get_by_text("Editing message", exact=True)).to_be_visible()
    phone.get_by_role("button", name="Cancel edit").tap()

    host.locator('input[type="file"]').set_input_files({"name": filename, "mimeType": "text/plain", "buffer": payload})
    expect(phone.locator('.chat').get_by_text(filename, exact=True)).to_be_visible(timeout=15_000)
    hold_message(touch, phone.locator(".message-item").filter(has_text=filename).locator(".file-info"))
    expect(phone.locator(".message-menu:popover-open").get_by_role("button", name="Save as")).to_be_visible(timeout=3000)
    touch.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
    expect(phone.locator(".message-menu:popover-open")).to_be_visible()
    phone.get_by_role("heading", name="Chat", exact=True).tap()
    found = app_context.get(origin + "/api/search", params={"q": identifier, "kind": "document"}).json()
    assert len(found) == 1
    entry = found[0]
    file_menu = host.locator(".message-item").filter(has_text=filename)
    file_menu.hover()
    file_menu.get_by_role("button", name="Message actions").click()
    host.locator(".message-menu:popover-open").get_by_role("button", name="Edit caption").click()
    caption = "Caption " + identifier
    host.get_by_role("textbox", name="Caption").fill(caption)
    host.get_by_role("button", name="Save changes").click()
    expect(phone.get_by_text(caption, exact=True)).to_be_visible(timeout=15_000)
    assert not app_context.get(origin + "/api/search", params={"q": caption, "files_only": "true"}).json()
    assert entry["attachment"]["sha256"] == hashlib.sha256(payload).hexdigest()
    file_id = entry["attachment"]["id"]
    saved = phone_context.request.get(origin + "/api/files/" + file_id)
    assert saved.body() == payload
    partial = phone_context.request.get(origin + "/api/files/" + file_id, headers={"Range": "bytes=100-199"})
    assert partial.status == 206 and partial.body() == payload[100:200]
    day = entry["created_at"][:10]
    assert len(app_context.get(origin + "/api/search", params={"q": identifier, "kind": "document", "from_date": day,
                                                               "until_date": day}).json()) == 1
    assert app_context.get(origin + "/api/search", params={"from_date": "2000-01-01", "until_date": "2000-01-02"}).json() == []

    timezone = app_context.get(origin + "/api/config").json()["timezone"]
    archive_day = datetime.fromisoformat(entry["created_at"]).astimezone(ZoneInfo(timezone)).date().isoformat()
    transcript = Path("Messages") / archive_day[:4] / archive_day[5:7] / (archive_day + ".json")
    archive_rows = app_context.get(origin + "/api/library/archive/" + archive_day).json()
    archived_file = next(row["attachment"] for row in archive_rows if row["id"] == entry["id"])
    assert archived_file["path"].startswith("Media/Documents/")
    assert phone_context.request.put(origin + "/api/library/storage", headers=headers, data={"parent": None}).status == 403

    def verify_windows_archive(folder):
        deadline = time.monotonic() + 35
        while time.monotonic() < deadline:
            if (folder / transcript).is_file():
                records = json.loads((folder / transcript).read_text(encoding="utf-8"))
                if any(row["text"] == edited for row in records) and (folder / archived_file["path"]).is_file():
                    assert (folder / archived_file["path"]).read_bytes() == payload
                    return
            time.sleep(.2)
        raise AssertionError(f"Archive did not sync to {folder}")

    defaults = app_context.get(origin + "/api/library/storage").json()
    verify_windows_archive(Path(defaults["default_path"]))
    destination = args.runtime / "picked folder"
    destination.mkdir(exist_ok=True)
    host.get_by_role("button", name="Library", exact=True).click()
    host.get_by_text("Library storage", exact=True).click()
    host.get_by_label("Change folder").fill(str(destination))
    host.get_by_role("button", name="Save folder").click()
    custom_archive = destination / "Local Transfer Library"
    verify_windows_archive(custom_archive)
    assert Path(json.loads((args.runtime / "library-archive.json").read_text(encoding="utf-8"))["path"]) == custom_archive
    host.get_by_role("button", name="Chat", exact=True).click()

    check_phone_archive = """async ({folder, transcript, filename, text, size}) => {
        try {
            const storage = await navigator.storage.getDirectory();
            const read = async (path) => {
                const parts = path.split('/');
                const name = parts.pop();
                let dir = storage;
                for (const part of [...folder, 'Local Transfer Library', ...parts]) dir = await dir.getDirectoryHandle(part);
                return await (await dir.getFileHandle(name)).getFile();
            };
            const messages = JSON.parse(await (await read(transcript)).text());
            return messages.some(item => item.text === text) && (await read(filename)).size === size;
        } catch { return false; }
    }"""
    phone_archive = {"folder": [], "transcript": transcript.as_posix(), "filename": archived_file["path"],
                     "text": edited, "size": len(payload)}
    phone.wait_for_function(check_phone_archive, arg=phone_archive, timeout=40_000, polling=500)
    phone.evaluate("""window.showDirectoryPicker = async () =>
        (await navigator.storage.getDirectory()).getDirectoryHandle('Picked Android folder', {create: true})""")
    phone.get_by_role("button", name="Library", exact=True).tap()
    phone.get_by_text("Library storage", exact=True).tap()
    phone.get_by_role("button", name="Choose folder").tap()
    phone.wait_for_function(check_phone_archive, arg={**phone_archive, "folder": ["Picked Android folder"]}, timeout=30_000, polling=500)
    phone.reload()
    phone.get_by_role("button", name="Library", exact=True).tap()
    expect(phone.locator(".library-storage summary").get_by_text("Picked Android folder / Local Transfer Library")).to_be_visible()
    phone.get_by_role("button", name="Chat", exact=True).tap()

    # Auto-cache should use secure origin file storage. Export from that copy with the server unreachable.
    expect(phone.locator(".attachment").filter(has_text=filename).get_by_text("Saved on device", exact=False)).to_be_visible(timeout=20_000)
    phone.wait_for_function("navigator.serviceWorker.controller !== null", timeout=12_000)
    phone_context.set_offline(True)
    phone.reload()
    expect(phone.locator('.chat').get_by_text(filename, exact=True)).to_be_visible(timeout=15_000)
    phone.evaluate("""() => {
        window.showSaveFilePicker = () => { throw new Error('Download must not open a picker'); };
    }""")
    hold_message(touch, phone.locator('.message-item').filter(has_text=filename).locator('.file-info'))
    download = phone.locator('.message-menu:popover-open').get_by_role('button', name='Download', exact=True)
    expect(download).to_be_visible(timeout=3000)
    touch.send('Input.dispatchTouchEvent', {'type': 'touchEnd', 'touchPoints': []})
    with phone.expect_download() as downloading:
        download.tap()
    assert Path(downloading.value.path()).read_bytes() == payload
    phone_context.set_offline(False)

    expect(phone.get_by_role("button", name="Attach files")).to_be_enabled(timeout=15_000)
    return_name = identifier + "-from-phone.zip"
    phone.locator('input[type="file"]').set_input_files({"name": return_name, "mimeType": "application/zip", "buffer": payload[::-1]})
    expect(host.locator('.chat').get_by_text(return_name, exact=True)).to_be_visible(timeout=15_000)
    return_entry = app_context.get(origin + "/api/search", params={"q": return_name}).json()[0]
    assert app_context.get(origin + "/api/files/" + return_entry["attachment"]["id"]).body() == payload[::-1]

    phone.reload()
    expect(phone.locator('.chat').get_by_text(filename, exact=True)).to_be_visible(timeout=15_000)
    file_menu.hover()
    file_menu.get_by_role("button", name="Message actions").click()
    host.locator(".message-menu:popover-open").get_by_role("button", name="Move to Trash").click()
    host.locator('.confirm-dialog').get_by_role('button', name='Move to Trash').click()
    expect(phone.locator('.chat').get_by_text(filename, exact=True)).to_have_count(0, timeout=15_000)
    assert app_context.get(origin + "/api/files/" + file_id).status == 404
    host.get_by_role("button", name="Trash", exact=True).click()
    host.locator(".result-row").filter(has_text=filename).get_by_role("button", name="Restore").click()
    expect(phone.locator('.chat').get_by_text(filename, exact=True)).to_be_visible(timeout=15_000)

    from uuid import uuid4
    for number in range(45):
        response = app_context.post(origin + "/api/messages", headers=headers,
                                    data={"id": str(uuid4()), "body": f"History {identifier} {number}"})
        assert response.status == 201, response.text()
    latest = app_context.get(origin + "/api/messages").json()
    assert len(latest["items"]) == 40 and latest["before"]
    old = app_context.get(origin + "/api/messages", params={"before": latest["before"]}).json()
    assert old["items"] and {item["id"] for item in old["items"]}.isdisjoint(item["id"] for item in latest["items"])
    # Simulate a year of accumulated messages in this isolated cluster.
    password = (args.runtime / "postgres-password").read_text(encoding="ascii").strip()
    assert args.runtime.name.startswith("smoke-"), "Use an isolated smoke-test runtime"
    owner_id = app_context.get(origin + "/api/session").json()["id"]
    with psycopg.connect(host="127.0.0.1", port=15432, dbname="postgres",
                         user="local_transfer", password=password) as db:
        db.execute("""INSERT INTO messages (id, device_id, created_at, body)
            SELECT gen_random_uuid(), %s, now() - n * interval '6 hours', %s || n::text
            FROM generate_series(1, 1460) AS n""", (owner_id, f"Archive {identifier} "))
        db.execute("""INSERT INTO attachments (id, message_id, filename, size, mime, kind, sha256)
            SELECT gen_random_uuid(), id, %s || id::text || '.txt', 0, 'text/plain', 'document', %s
            FROM messages WHERE body LIKE %s ORDER BY created_at LIMIT 105""",
            (f"archive-{identifier}-", hashlib.sha256(b"").hexdigest(), f"Archive {identifier} %"))
    host.reload()
    expect(host.get_by_text(f"History {identifier} 44", exact=True)).to_be_visible(timeout=15_000)
    assert host.locator(".virtual-row").count() < 40

    expect(host.get_by_role("button", name="Attach files")).to_be_enabled(timeout=15_000)
    expect(host.locator('.chat')).to_have_attribute('data-connection', 'online', timeout=15_000)
    scroll = host.locator(".chat-scroll")
    assert scroll.evaluate("(element) => element.scrollTop") > 0
    with host.expect_response(lambda response: "/api/messages?before=" in response.url, timeout=12_000) as older_response:
        scroll.evaluate("(element) => { element.scrollTop = 180; element.dispatchEvent(new Event('scroll')); }")
    assert older_response.value.ok
    host.wait_for_function("document.querySelector('.chat-scroll').scrollTop > 360")
    expect(host.locator(".floating-day:not(.loading) span")).to_be_visible()
    assert host.locator(".virtual-row").count() < 40

    host.get_by_role("button", name="Library", exact=True).click()
    search = host.get_by_role("searchbox", name="Search files")
    search.fill(edited)
    expect(host.get_by_text("No files match these filters.")).to_be_visible()
    search.fill(f"archive-{identifier}-")
    expect(host.locator(".file-results.grid .library-file")).to_have_count(50)
    host.get_by_role("button", name="More files").click()
    expect(host.locator(".library-file")).to_have_count(100)
    host.get_by_role("button", name="List view").click()
    expect(host.locator(".file-results.list .library-file")).to_have_count(100)

    word = BytesIO()
    with ZipFile(word, "w") as package:
        package.writestr("[Content_Types].xml", """<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
            <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
            <Default Extension="xml" ContentType="application/xml"/>
            <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
            </Types>""")
        package.writestr("_rels/.rels", """<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
            <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"
            Target="word/document.xml"/></Relationships>""")
        package.writestr("word/document.xml", """<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
            <w:body><w:p><w:r><w:t>Local Transfer document preview</w:t></w:r></w:p></w:body></w:document>""")
    pdf, photo = BytesIO(), BytesIO()
    picture = Image.new("RGB", (32, 24), "#315f48")
    picture.save(pdf, "PDF")
    picture.save(photo, "PNG")
    previews = {"preview.docx": word.getvalue(), "preview.pdf": pdf.getvalue(), "preview.png": photo.getvalue()}
    phone.locator('input[type="file"]').set_input_files([
        {"name": name, "mimeType": "application/octet-stream", "buffer": content} for name, content in previews.items()
    ])
    batch = phone.locator('.batch-card').get_by_role('button', name='3 files', exact=False)
    expect(batch).to_be_visible(timeout=18_000)
    batch.tap()
    expect(phone.locator('.batch-card').get_by_role('button', name='preview.png', exact=True)).to_be_visible()
    with phone.expect_download() as word_download:
        phone.locator('.batch-card').get_by_role('button', name='preview.docx', exact=True).tap()
    assert word_download.value.suggested_filename == "preview.docx"
    assert Path(word_download.value.path()).read_bytes() == previews["preview.docx"]
    expect(phone.get_by_role("dialog", name="preview.docx")).to_have_count(0)
    phone.locator('.batch-card').get_by_role('button', name='preview.png', exact=True).tap()
    image = phone.get_by_role("dialog", name="preview.png").locator(".viewer-image")
    expect(image).to_be_visible()
    image.evaluate("(image) => image.decode()")
    phone.get_by_role("button", name="Close viewer").tap()
    phone.get_by_role("button", name="Library", exact=True).tap()
    phone.evaluate("""() => {
        window.showSaveFilePicker = undefined;
        window.showDirectoryPicker = async () =>
            (await navigator.storage.getDirectory()).getDirectoryHandle('Preview exports', {create: true});
    }""")
    phone.get_by_role("button", name="More options for preview.docx").tap()
    phone.locator(".message-menu:popover-open").get_by_role("button", name="Save as").tap()
    phone.wait_for_function("""async size => {
        try {
            const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('Preview exports');
            return (await (await folder.getFileHandle('preview.docx')).getFile()).size === size;
        } catch { return false; }
    }""", arg=len(previews["preview.docx"]))
    search.fill("preview.pdf")
    for name, media_type in {
        "preview.pdf": "application/pdf",
        "preview.docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    }.items():
        attachment = app_context.get(origin + "/api/search", params={"q": name, "files_only": True}).json()[0]["attachment"]
        browser_response = app_context.get(origin + "/api/files/" + attachment["id"] + "?inline=true")
        assert browser_response.headers["content-type"] == media_type
        assert browser_response.headers["content-disposition"].startswith("inline")
        assert browser_response.body() == previews[name]
    with host_context.expect_page() as pdf_page:
        host.get_by_role("button", name="preview.pdf", exact=True).click()
    pdf_page.value.wait_for_url("**/api/files/*?inline=true")
    pdf_page.value.close()
    expect(host.get_by_role("dialog", name="preview.pdf")).to_have_count(0)
    host.evaluate("""() => {
        window.showSaveFilePicker = async ({suggestedName}) =>
            (await navigator.storage.getDirectory()).getFileHandle('chosen-' + suggestedName, {create: true});
    }""")
    host.get_by_role("button", name="More options for preview.pdf").click()
    host.locator(".message-menu:popover-open").get_by_role("button", name="Save as").click()
    host.wait_for_function("""async size => {
        const dir = await navigator.storage.getDirectory();
        try { return (await (await dir.getFileHandle('chosen-preview.pdf')).getFile()).size === size; }
        catch { return false; }
    }""", arg=len(previews["preview.pdf"]))
    assert not errors, errors
    device_id = phone_context.request.get(origin + "/api/session").json()["id"]
    assert app_context.delete(origin + "/api/devices/" + device_id, headers=headers).status == 204
    expect(phone.get_by_role("heading", name="Connect to your laptop")).to_be_visible(timeout=15_000)
    browser.close()

print("Passed Chrome host and Android viewport smoke test")
