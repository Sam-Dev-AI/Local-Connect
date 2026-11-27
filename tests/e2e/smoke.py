"""Run against an isolated Windows host started by the launcher."""
import argparse
import hashlib
import os
import secrets
import ssl
import subprocess
import urllib.request
from pathlib import Path

import psycopg
from playwright.sync_api import expect, sync_playwright

parser = argparse.ArgumentParser()
parser.add_argument("--origin", default="https://127.0.0.1:8443")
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
with sync_playwright() as playwright:
    browser = playwright.chromium.launch(channel="chrome", args=["--ignore-certificate-errors-spki-list=" + test_certificate_pin()])
    host_context = browser.new_context(accept_downloads=True)
    phone_context = browser.new_context(accept_downloads=True, **playwright.devices["Pixel 7"])
    host = host_context.new_page()
    phone = phone_context.new_page()
    errors = []
    for page in (host, phone):
        page.on("pageerror", lambda error: errors.append(str(error)))
    host.goto(origin + "/#owner=" + ticket)
    expect(host.get_by_role("heading", name="Connect your devices")).to_be_visible()
    expect(host.get_by_alt_text("Scan this QR code to pair your Android phone")).to_be_visible(timeout=15_000)
    app_context = host_context.request
    pairing = app_context.post(origin + "/api/pairings", headers=headers)
    assert pairing.ok, pairing.text()
    qr_url = pairing.json()["url"]
    phone.goto(qr_url)
    expect(phone.get_by_text("Personal chat", exact=True)).to_be_visible()
    expect(phone.get_by_text("Connected", exact=True).first).to_be_visible(timeout=15_000)
    expect(host.get_by_text("Android phone", exact=True).first).to_be_visible(timeout=12_000)
    assert not phone.evaluate("document.documentElement.scrollWidth > window.innerWidth")
    expect(phone.get_by_role("button", name="Chat", exact=True)).to_be_visible()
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

    host.locator('input[type="file"]').set_input_files({"name": filename, "mimeType": "text/plain", "buffer": payload})
    expect(phone.get_by_text(filename, exact=True)).to_be_visible(timeout=15_000)
    found = app_context.get(origin + "/api/search", params={"q": identifier, "kind": "document"}).json()
    assert len(found) == 1
    entry = found[0]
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

    # Auto-cache should use secure origin file storage. Export from that copy with the server unreachable.
    expect(phone.locator(".attachment").filter(has_text=filename).get_by_text("Downloaded", exact=False)).to_be_visible(timeout=20_000)
    phone.wait_for_function("navigator.serviceWorker.controller !== null", timeout=12_000)
    phone_context.set_offline(True)
    phone.reload()
    expect(phone.get_by_text(filename, exact=True)).to_be_visible(timeout=15_000)
    phone.evaluate("window.showSaveFilePicker = undefined")
    phone.locator(".attachment").filter(has_text=filename).get_by_role("button", name="Attachment actions").click()
    with phone.expect_download() as downloading:
        phone.locator(".file-menu").get_by_role("button", name="Save as").click()
    assert Path(downloading.value.path()).read_bytes() == payload
    phone_context.set_offline(False)

    expect(phone.get_by_role("button", name="Attach files")).to_be_enabled(timeout=15_000)
    return_name = identifier + "-from-phone.zip"
    phone.locator('input[type="file"]').set_input_files({"name": return_name, "mimeType": "application/zip", "buffer": payload[::-1]})
    expect(host.get_by_text(return_name, exact=True)).to_be_visible(timeout=15_000)
    return_entry = app_context.get(origin + "/api/search", params={"q": return_name}).json()[0]
    assert app_context.get(origin + "/api/files/" + return_entry["attachment"]["id"]).body() == payload[::-1]

    phone.reload()
    expect(phone.get_by_text(filename, exact=True)).to_be_visible(timeout=15_000)
    assert app_context.delete(origin + "/api/messages/" + entry["id"], headers=headers).status == 204
    expect(phone.get_by_text(filename, exact=True)).to_have_count(0, timeout=15_000)
    assert app_context.get(origin + "/api/files/" + file_id).status == 404
    assert app_context.post(origin + "/api/messages/" + entry["id"] + "/restore", headers=headers).status == 204
    expect(phone.get_by_text(filename, exact=True)).to_be_visible(timeout=15_000)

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
    host.reload()
    expect(host.get_by_text(f"History {identifier} 44", exact=True)).to_be_visible(timeout=15_000)
    assert host.locator(".virtual-row").count() < 40

    expect(host.get_by_role("button", name="Attach files")).to_be_enabled(timeout=15_000)
    scroll = host.locator(".chat-scroll")
    assert scroll.evaluate("(element) => element.scrollTop") > 0
    with host.expect_response(lambda response: "/api/messages?before=" in response.url, timeout=12_000) as older_response:
        scroll.evaluate("(element) => element.scrollTop = 180")
    assert older_response.value.ok
    host.wait_for_function("document.querySelector('.chat-scroll').scrollTop > 360")
    expect(host.locator(".floating-day span")).to_be_visible()
    assert host.locator(".virtual-row").count() < 40

    host.get_by_role("button", name="Library", exact=True).click()
    host.get_by_role("textbox", name="Search messages and filenames").fill(f"Archive {identifier}")
    expect(host.get_by_role("button", name="More results")).to_be_visible()
    host.get_by_role("button", name="More results").click()
    expect(host.locator(".result-row")).to_have_count(100)
    assert not errors, errors
    device_id = phone_context.request.get(origin + "/api/session").json()["id"]
    assert app_context.delete(origin + "/api/devices/" + device_id, headers=headers).status == 204
    expect(phone.get_by_role("heading", name="Connect to your laptop")).to_be_visible(timeout=15_000)
    browser.close()

print("Passed Chrome host and Android viewport smoke test")
