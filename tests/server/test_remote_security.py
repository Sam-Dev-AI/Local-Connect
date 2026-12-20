import base64
import hashlib
import hmac
import ipaddress
import json
import os
import secrets
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from local_transfer.api.main import create_app
from local_transfer.infrastructure import discovery, security, tailscale
from local_transfer.modules import pairing, routes

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "apps" / "windows-host"))
import host as lt_host  # noqa: E402


def _find_pg_bin() -> Path | None:
    pgctl = Path(os.environ["LOCALAPPDATA"]) / "LocalTransfer" / "tools" / "pgsql" / "bin" / "pg_ctl.exe"
    return pgctl.parent if pgctl.is_file() else None


@pytest.fixture()
def isolated_env(tmp_path: Path):
    pg_bin = _find_pg_bin()
    if pg_bin is None:
        pytest.skip("PostgreSQL tools not installed in LOCALAPPDATA")

    port = 15498
    runtime = tmp_path / "runtime"
    library = tmp_path / "library"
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
    origin = "https://192.168.10.20:8443"
    keys = ("LT_DATABASE_URL", "LT_RUNTIME", "LT_LIBRARY", "LT_ORIGIN", "LT_REMOTE_ORIGIN", "LT_WEB_DIR")
    prev = {k: os.environ.get(k) for k in keys}
    os.environ["LT_DATABASE_URL"] = dsn
    os.environ["LT_RUNTIME"] = str(runtime)
    os.environ["LT_LIBRARY"] = str(library)
    os.environ["LT_ORIGIN"] = origin
    os.environ["LT_REMOTE_ORIGIN"] = ""
    os.environ["LT_WEB_DIR"] = str(tmp_path / "missing-web")

    try:
        app = create_app()
        with TestClient(app, base_url=origin) as client:
            yield app, client, runtime, origin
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


def _issue_owner_client(app, runtime: Path, origin: str) -> TestClient:
    ticket = secrets.token_urlsafe(32)
    (runtime / "owner-ticket").write_text(ticket, encoding="ascii")
    owner = TestClient(app, base_url=origin)
    res = owner.post("/api/owner", json={"token": ticket}, headers={"Origin": origin})
    assert res.status_code == 200
    assert "token" not in res.json()
    return owner


def test_discovery_hmac_protocol_and_rate_limit():
    secret = secrets.token_bytes(32)
    proto = discovery.Discovery(secret)
    sent: list[tuple[bytes, tuple[str, int]]] = []

    class FakeTransport:
        def sendto(self, data, addr):
            sent.append((data, addr))

    proto.connection_made(FakeTransport())

    # Legacy plaintext probe must be completely ignored.
    proto.datagram_received(b"local-transfer-discover-v1", ("192.168.1.50", 40000))
    proto.datagram_received(b"LT2:short", ("192.168.1.50", 40000))
    assert sent == []

    # Valid LT2:<16-byte nonce> probe gets valid HMAC tag reply.
    nonce = secrets.token_bytes(16)
    proto.datagram_received(b"LT2:" + nonce, ("192.168.1.50", 40000))
    assert len(sent) == 1
    reply, addr = sent[0]
    assert addr == ("192.168.1.50", 40000)
    expected = b"LT2:" + hmac.new(secret, nonce, hashlib.sha256).digest()[:16]
    assert reply == expected

    # Rate limit caps replies at RATE_LIMIT_MAX per second per IP.
    for _ in range(25):
        proto.datagram_received(b"LT2:" + secrets.token_bytes(16), ("192.168.1.50", 40001))
    assert len(sent) == discovery.RATE_LIMIT_MAX


def test_lan_address_excludes_tailscale_cgnat():
    assert lt_host.lan_address(ipaddress.IPv4Address("192.168.1.15")) is True
    assert lt_host.lan_address(ipaddress.IPv4Address("10.0.0.8")) is True
    assert lt_host.lan_address(ipaddress.IPv4Address("100.64.0.1")) is False
    assert lt_host.lan_address(ipaddress.IPv4Address("100.115.92.2")) is False
    assert lt_host.lan_address(ipaddress.IPv4Address("127.0.0.1")) is False


def test_tailscale_status_parsing_variants():
    with patch.object(tailscale, "find_tailscale_exe", return_value=None):
        st = tailscale.get_status(18765)
        assert st["installed"] is False
        assert st["serve_active"] is False

    fake_exe = Path("C:/Program Files/Tailscale/tailscale.exe")

    def run_needs_login(_exe, args, timeout=4.0):
        return subprocess.CompletedProcess(
            args,
            0,
            stdout=json.dumps({"BackendState": "NeedsLogin", "AuthURL": "https://login.tailscale.com/a/12345", "Self": {}}),
            stderr="",
        )

    with patch.object(tailscale, "find_tailscale_exe", return_value=fake_exe), patch.object(tailscale, "_run", side_effect=run_needs_login):
        st = tailscale.get_status(18765)
        assert st["installed"] is True
        assert st["running"] is False
        assert st["needs_login"] is True
        assert st["admin_url"] == "https://login.tailscale.com/a/12345"

    def run_running_with_serve(_exe, args, timeout=4.0):
        if args[:2] == ["status", "--json"]:
            return subprocess.CompletedProcess(
                args,
                0,
                stdout=json.dumps({
                    "BackendState": "Running",
                    "Self": {"DNSName": "laptop.tailabc.ts.net.", "TailscaleIPs": ["100.88.10.5"]},
                }),
                stderr="",
            )
        if args[:2] == ["serve", "status"]:
            return subprocess.CompletedProcess(
                args,
                0,
                stdout=json.dumps({
                    "Web": {
                        "laptop.tailabc.ts.net:443": {
                            "Handlers": {"/": {"Proxy": "http://127.0.0.1:18765"}}
                        }
                    }
                }),
                stderr="",
            )
        return subprocess.CompletedProcess(args, 0, stdout="", stderr="")

    with patch.object(tailscale, "find_tailscale_exe", return_value=fake_exe), patch.object(tailscale, "_run", side_effect=run_running_with_serve):
        st = tailscale.get_status(18765)
        assert st["running"] is True
        assert st["dns_name"] == "laptop.tailabc.ts.net"
        assert st["remote_origin"] == "https://laptop.tailabc.ts.net"
        assert st["tailnet_ip"] == "100.88.10.5"
        assert st["serve_active"] is True

    def run_cert_hint(_exe, args, timeout=4.0):
        if args[:2] == ["status", "--json"]:
            return subprocess.CompletedProcess(
                args,
                0,
                stdout=json.dumps({
                    "BackendState": "Running",
                    "Self": {"DNSName": "laptop.tailabc.ts.net.", "TailscaleIPs": ["100.88.10.5"]},
                }),
                stderr="",
            )
        if args[:2] == ["serve", "status"]:
            return subprocess.CompletedProcess(args, 0, stdout="{}", stderr="")
        if args[:2] == ["serve", "--bg"]:
            return subprocess.CompletedProcess(
                args,
                1,
                stdout="",
                stderr="To enable HTTPS certs, visit https://login.tailscale.com/admin/dns",
            )
        return subprocess.CompletedProcess(args, 0, stdout="", stderr="")

    with patch.object(tailscale, "find_tailscale_exe", return_value=fake_exe), patch.object(tailscale, "_run", side_effect=run_cert_hint):
        st = tailscale.enable_serve(18765)
        assert st["serve_active"] is False
        assert st["needs_https_certs"] is True
        assert st["admin_url"] == "https://login.tailscale.com/admin/dns"

    def run_serve_waiting_for_approval(_exe, args, timeout=4.0):
        if args[:2] == ["status", "--json"]:
            return subprocess.CompletedProcess(
                args,
                0,
                stdout=json.dumps({
                    "BackendState": "Running",
                    "Self": {"DNSName": "laptop.tailabc.ts.net.", "TailscaleIPs": ["100.88.10.5"]},
                }),
                stderr="",
            )
        if args[:2] == ["serve", "status"]:
            return subprocess.CompletedProcess(args, 0, stdout="{}", stderr="")
        raise subprocess.TimeoutExpired(
            args,
            timeout,
            output="\nServe is not enabled on your tailnet.\nTo enable, visit:\n  https://login.tailscale.com/f/serve?node=abc123\n",
            stderr="",
        )

    with patch.object(tailscale, "find_tailscale_exe", return_value=fake_exe), patch.object(tailscale, "_run", side_effect=run_serve_waiting_for_approval):
        st = tailscale.enable_serve(18765)
        assert st["serve_active"] is False
        assert st["needs_https_certs"] is True
        assert st["admin_url"] == "https://login.tailscale.com/f/serve?node=abc123"


def test_security_dpapi_roundtrip():
    raw = secrets.token_bytes(32)
    blob = security.protect_secret(raw)
    assert blob != raw
    assert security.unprotect_secret(blob) == raw


def test_health_zero_leak_hosts_origins_and_hsts(isolated_env):
    app, client, runtime, origin = isolated_env

    # /health leaks zero origin or host metadata even with arbitrary Host.
    health = client.get("/health", headers={"Host": "stranger.local:8443"})
    assert health.status_code == 200
    assert health.json() == {"status": "ready"}
    assert "origin" not in health.json()
    assert health.headers.get("strict-transport-security") == "max-age=31536000"

    # Unknown Host rejected on API routes.
    assert client.get("/api/config", headers={"Host": "evil.example"}).status_code == 400
    # Unauthenticated probe returns 401 with zero host metadata.
    assert client.get("/api/route/probe?nonce=0123456789abcdef").status_code == 401
    # Foreign Origin rejected on mutating request.
    assert client.post("/api/pairings/redeem", json={"token": "x" * 32}, headers={"Origin": "https://evil.example"}).status_code == 403

    # Dynamic runtime/routes.json reload activates remote origin without restart.
    remote_origin = "https://laptop.tailabc.ts.net"
    routes.write_routes_file(runtime, origin, remote_origin, "laptop.tailabc.ts.net")
    assert remote_origin in routes.allowed_origins(app)
    assert routes.is_allowed_host(app, "laptop.tailabc.ts.net") is True
    assert routes.is_allowed_host(app, "laptop.tailabc.ts.net:443") is True
    assert client.get("/api/config", headers={"Host": "laptop.tailabc.ts.net"}).status_code == 200

    # Plain HTTP omits HSTS.
    with TestClient(app, base_url="http://192.168.10.20:8443") as http_client:
        res = http_client.get("/health")
        assert "strict-transport-security" not in res.headers


def test_cert_bootstrap_extended_qr_bearer_probe_ws_and_revocation(isolated_env):
    app, client, runtime, origin = isolated_env
    remote_origin = "https://laptop.tailabc.ts.net"
    routes.write_routes_file(runtime, origin, remote_origin, "laptop.tailabc.ts.net")

    owner = _issue_owner_client(app, runtime, origin)

    # Unauthenticated certificate request denied.
    assert client.get("/api/certificate").status_code == 401
    assert client.get("/api/certificate?p=" + "a" * 64).status_code == 401

    # Owner issues extended QR pairing URL containing dk, sid, remote.
    qr_res = owner.post("/api/pairings", headers={"Origin": origin})
    assert qr_res.status_code == 200
    qr_data = qr_res.json()
    assert qr_data["has_remote"] is True
    parsed = urlsplit(qr_data["url"])
    params = parse_qs(parsed.fragment)
    pair_token = params["pair"][0]
    dk_b64 = params["dk"][0]
    sid = params["sid"][0]
    assert params["remote"][0] == remote_origin
    assert sid == app.state.host_identity["server_id"]

    # Valid certificate bootstrap proof succeeds while pairing is active.
    cert_file = runtime / "caddy" / "pki" / "authorities" / "local" / "root.crt"
    cert_file.parent.mkdir(parents=True, exist_ok=True)
    cert_file.write_text("dummy-cert", encoding="ascii")
    valid_proof = pairing.cert_proof(pairing.digest(pair_token))
    assert client.get(f"/api/certificate?p={valid_proof}").status_code == 200

    # Redeem as permanent Android Bearer device.
    phone = TestClient(app, base_url=origin)
    redeem = phone.post(
        "/api/pairings/redeem",
        json={"token": pair_token, "name": "Pixel 9", "permanent": True, "auth_kind": "bearer"},
        headers={"Origin": "https://appassets.androidplatform.net"},
    )
    assert redeem.status_code == 200
    phone_data = redeem.json()
    bearer = phone_data["token"]
    device_id = phone_data["id"]
    expires = datetime.fromisoformat(phone_data["expires_at"].replace("Z", "+00:00"))
    assert expires - datetime.now(timezone.utc) > timedelta(days=360)

    # DB stores ONLY SHA-256 hash, never raw Bearer token.
    with app.state.pool.connection() as db:
        row = db.execute(
            "SELECT token_hash, auth_kind FROM sessions WHERE device_id = %s",
            (device_id,),
        ).fetchone()
    assert row["auth_kind"] == "bearer"
    assert bytes(row["token_hash"]) == hashlib.sha256(bearer.encode()).digest()

    # Probe works on both LAN and Remote origins with verified HMAC proof.
    raw_dk = base64.urlsafe_b64decode(dk_b64 + "=" * (-len(dk_b64) % 4))
    nonce = "0123456789abcdef0123456789abcdef"
    bearer_only = TestClient(app, base_url=origin)
    lan_probe = bearer_only.get(
        f"/api/route/probe?nonce={nonce}",
        headers={"Authorization": f"Bearer {bearer}"},
    )
    assert lan_probe.status_code == 200
    lan_json = lan_probe.json()
    assert lan_json["route"] == "lan"
    assert lan_json["server_id"] == sid
    assert security.verify_hmac(raw_dk, f"{nonce}:lan", lan_json["proof"])

    remote_probe = bearer_only.get(
        f"/api/route/probe?nonce={nonce}",
        headers={"Host": "laptop.tailabc.ts.net", "Authorization": f"Bearer {bearer}"},
    )
    assert remote_probe.status_code == 200
    remote_json = remote_probe.json()
    assert remote_json["route"] == "remote"
    assert security.verify_hmac(raw_dk, f"{nonce}:remote", remote_json["proof"])

    # Owner-only remote control endpoints deny paired phone.
    assert bearer_only.get("/api/host/remote", headers={"Authorization": f"Bearer {bearer}"}).status_code == 403
    assert bearer_only.post("/api/host/remote/enable", headers={"Authorization": f"Bearer {bearer}"}).status_code == 403
    assert bearer_only.post("/api/host/remote/disable", headers={"Authorization": f"Bearer {bearer}"}).status_code == 403

    # WebSocket rejects disallowed origin and invalid Bearer auth.
    with pytest.raises(WebSocketDisconnect):
        with bearer_only.websocket_connect("/api/events", headers={"Origin": "https://evil.example"}):
            pass

    with bearer_only.websocket_connect("/api/events", headers={"Origin": "https://appassets.androidplatform.net"}) as ws:
        ws.send_text(json.dumps({"auth": "invalid-token"}))
        with pytest.raises(WebSocketDisconnect) as exc:
            ws.receive_json()
        assert exc.value.code == 1008

    # WebSocket accepts valid first-frame Bearer auth from remote origin and closes on revoke.
    with bearer_only.websocket_connect("/api/events", headers={"Origin": remote_origin}) as ws:
        ws.send_text(json.dumps({"auth": bearer}))
        assert ws.receive_json() == {"changed": True}
        rev = owner.delete(f"/api/devices/{device_id}", headers={"Origin": origin})
        assert rev.status_code == 204
        # Allow listener thread to propagate NOTIFY local_transfer_sessions.
        deadline = time.monotonic() + 3.0
        closed = False
        while time.monotonic() < deadline and not closed:
            try:
                ws.receive_json()
            except WebSocketDisconnect as exc:
                assert exc.code == 1008
                closed = True
        assert closed, "Revoked device WebSocket must close with 1008"

    # Bearer token and cookie are both invalid after revoke.
    assert bearer_only.get("/api/session", headers={"Authorization": f"Bearer {bearer}"}).status_code == 401
    assert phone.get("/api/session").status_code == 401


def test_rate_limit_blocks_bruteforce_redeem(isolated_env):
    app, client, _runtime, origin = isolated_env
    statuses = []
    for _ in range(12):
        res = client.post(
            "/api/pairings/redeem",
            json={"token": "a" * 32},
            headers={"Origin": origin},
        )
        statuses.append(res.status_code)
    assert 429 in statuses


def test_repair_inherits_revoked_phone_history_only_when_sole_phone(isolated_env):
    app, _client, runtime, origin = isolated_env
    owner = _issue_owner_client(app, runtime, origin)

    def pair_phone(name: str):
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
        return c, res.json()["id"], res.json()["token"]

    phone_a, phone_a_id, bearer_a = pair_phone("Old phone")
    msg_from_phone = str(uuid4())
    msg_from_owner = str(uuid4())
    with app.state.pool.connection() as db:
        db.execute(
            "INSERT INTO messages (id, device_id, body, recipient_id) VALUES (%s, %s, 'from old phone', %s)",
            (msg_from_phone, phone_a_id, pairing.OWNER_ID),
        )
        db.execute(
            "INSERT INTO messages (id, device_id, body, recipient_id) VALUES (%s, %s, 'to old phone', %s)",
            (msg_from_owner, pairing.OWNER_ID, phone_a_id),
        )

    # Revoke old phone, then pair replacement phone -> inherits both messages automatically.
    assert owner.delete(f"/api/devices/{phone_a_id}", headers={"Origin": origin}).status_code == 204
    phone_b, phone_b_id, bearer_b = pair_phone("New phone")
    items = phone_b.get("/api/messages", headers={"Authorization": f"Bearer {bearer_b}"}).json()["items"]
    ids = {item["id"] for item in items}
    assert msg_from_phone in ids
    assert msg_from_owner in ids

    # Adding a second concurrently active phone MUST remain isolated.
    phone_c, _phone_c_id, bearer_c = pair_phone("Second active phone")
    items_c = phone_c.get("/api/messages", headers={"Authorization": f"Bearer {bearer_c}"}).json()["items"]
    assert items_c == []
