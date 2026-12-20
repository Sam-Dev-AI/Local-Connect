import argparse
import contextlib
import ipaddress
import json
import msvcrt
import os
import secrets
import shutil
import socket
import ssl
import subprocess
import sys
import time
import urllib.request
import webbrowser
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "apps/server/src"))
from local_transfer.infrastructure.certificates import host_certificate, trust_on_windows
from local_transfer.infrastructure import tailscale

DEFAULT_RUNTIME = Path(os.environ["LOCALAPPDATA"]) / "LocalTransfer"
WEB_PORT = 8443
API_PORT = 18765
DB_PORT = 15432
NO_WINDOW = subprocess.CREATE_NO_WINDOW
CGNAT_NET = ipaddress.IPv4Network("100.64.0.0/10")


def hidden_startupinfo():
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0
    return si


def local_ip():
    fast = default_route_ip()
    if fast != "127.0.0.1":
        return fast
    # Pure-Python local hostname IPv4 lookup before falling back to PowerShell.
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            candidate = ipaddress.IPv4Address(info[4][0])
            if lan_address(candidate):
                return str(candidate)
    except OSError:
        pass
    # Fallback: prefer a physical Wi-Fi or Ethernet address over VPN and virtual adapters.
    command = """
$ErrorActionPreference = 'Stop'
Get-NetIPConfiguration |
    Where-Object { $_.NetAdapter.HardwareInterface -and $_.NetAdapter.Status -eq 'Up' } |
    Sort-Object @{Expression = { [int](-not $_.IPv4DefaultGateway) }}, @{Expression = { $_.NetIPv4Interface.InterfaceMetric }} |
    ForEach-Object {
        $_.IPv4Address |
            Where-Object { $_.AddressState -eq 'Preferred' -and -not $_.SkipAsSource } |
            Select-Object -ExpandProperty IPAddress
    }
"""
    try:
        result = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command],
                                capture_output=True, text=True, check=True, timeout=8,
                                creationflags=NO_WINDOW, startupinfo=hidden_startupinfo())
    except (OSError, subprocess.SubprocessError):
        return default_route_ip()
    for line in result.stdout.splitlines():
        try:
            address = ipaddress.IPv4Address(line.strip())
        except ValueError:
            continue
        if lan_address(address):
            return str(address)
    return "127.0.0.1"


def lan_address(address):
    return (address.is_private and address not in CGNAT_NET
            and not (address.is_loopback or address.is_link_local
                     or address.is_unspecified or address.is_reserved))


def write_routes_file(runtime, lan_origin, ts_status=None):
    remote_origin = None
    ts_host = None
    if ts_status and ts_status.get("serve_active"):
        remote_origin = (ts_status.get("remote_origin") or "").rstrip("/") or None
        ts_host = (ts_status.get("dns_name") or "").strip().rstrip(".") or None
    runtime_path = Path(runtime)
    runtime_path.mkdir(parents=True, exist_ok=True)
    target = runtime_path / "routes.json"
    staging = runtime_path / f".routes-{os.getpid()}-{time.monotonic_ns()}.tmp"
    payload = {
        "lan_origin": (lan_origin or "").rstrip("/"),
        "remote_origin": remote_origin,
        "tailscale_hostname": ts_host,
        "updated_at": time.time(),
    }
    staging.write_text(json.dumps(payload), encoding="utf-8")
    os.replace(staging, target)


def default_route_ip():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        try:
            # UDP connect selects the default interface without sending a packet.
            sock.connect(("192.0.2.1", 9))
            address = sock.getsockname()[0]
            if lan_address(ipaddress.IPv4Address(address)):
                return address
        except OSError:
            pass
    return "127.0.0.1"


def executable(runtime, relative):
    for path in (runtime / "tools" / relative, DEFAULT_RUNTIME / "tools" / relative):
        if path.is_file():
            return path
    raise RuntimeError("Install the Windows dependencies using scripts/Setup.ps1 first.")


def library_path(runtime, requested):
    config = runtime / "library.json"
    if requested:
        path = Path(requested).expanduser().resolve()
    elif config.is_file():
        path = Path(json.loads(config.read_text(encoding="utf-8"))["path"])
    else:
        path = runtime / "library"
    path.mkdir(parents=True, exist_ok=True)
    config.write_text(json.dumps({"path": str(path)}), encoding="utf-8")
    return path


def initialize_database(pgctl, runtime, log):
    database = runtime / "postgres"
    password_file = runtime / "postgres-password"
    if not password_file.is_file():
        if (database / "PG_VERSION").is_file():
            raise RuntimeError("The PostgreSQL password file is missing from the Local Connect runtime.")
        password_file.write_text(secrets.token_hex(32) + "\n", encoding="ascii")
    if not (database / "PG_VERSION").is_file():
        subprocess.run([pgctl.with_name("initdb.exe"), "-D", database, "-U", "local_transfer",
                        "--auth=scram-sha-256", "--encoding=UTF8", "--locale=C",
                        f"--pwfile={password_file}"], stdout=log, stderr=log, check=True,
                       creationflags=NO_WINDOW, startupinfo=hidden_startupinfo())
    status = subprocess.run([pgctl, "status", "-D", database], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            creationflags=NO_WINDOW, startupinfo=hidden_startupinfo())
    if status.returncode != 0:
        subprocess.run([pgctl, "start", "-D", database, "-l", runtime / "postgres.log",
                        "-o", f"-h 127.0.0.1 -p {DB_PORT}", "-w"], stdout=log, stderr=log,
                       check=True, creationflags=NO_WINDOW, startupinfo=hidden_startupinfo())
    password = password_file.read_text(encoding="ascii").strip()
    return database, f"postgresql://local_transfer:{password}@127.0.0.1:{DB_PORT}/postgres"


def ready(origin, runtime):
    cert = host_certificate(runtime)
    try:
        context = ssl.create_default_context(cafile=str(cert))
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}),
                                             urllib.request.HTTPSHandler(context=context))
        with opener.open(origin + "/health", timeout=0.8) as response:
            if response.status != 200:
                return False
            data = json.loads(response.read().decode("utf-8"))
            return data.get("status") == "ready"
    except (OSError, ValueError):
        return False


def serve(runtime, origin, address, library):
    with (runtime / "host.lock").open("a+b") as lock:
        lock.seek(0)
        deadline = time.monotonic() + 5
        while True:
            try:
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
                break
            except OSError:
                if time.monotonic() >= deadline:
                    return
                time.sleep(0.2)
        run_services(runtime, origin, address, library)


def _clear_stale_api_port():
    # If a previous uvicorn process was orphaned on API_PORT, terminate it before binding.
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        if probe.connect_ex(("127.0.0.1", API_PORT)) != 0:
            return
    cmd = f"Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort {API_PORT} -State Listen -ErrorAction SilentlyContinue | ForEach-Object {{ Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }}"
    with contextlib.suppress(OSError, subprocess.SubprocessError):
        subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", cmd],
                       capture_output=True, timeout=5, creationflags=NO_WINDOW, startupinfo=hidden_startupinfo())
    deadline = time.monotonic() + 2.5
    while time.monotonic() < deadline:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            if probe.connect_ex(("127.0.0.1", API_PORT)) != 0:
                return
        time.sleep(0.1)


def run_services(runtime, origin, address, library):
    caddy = executable(runtime, "caddy/caddy.exe")
    pgctl = executable(runtime, "pgsql/bin/pg_ctl.exe")
    stop = runtime / "stop-host"
    stop.unlink(missing_ok=True)
    _clear_stale_api_port()
    caddy_config = runtime / "Caddyfile"
    storage_path = (runtime / "caddy").as_posix()
    caddy_config.write_text(
        "{\n admin off\n skip_install_trust\n auto_https disable_redirects\n"
        f' storage file_system {{\n  root "{storage_path}"\n }}\n'
        "}\n"
        f"{origin} {{\n bind {address}\n tls internal\n reverse_proxy 127.0.0.1:{API_PORT}\n}}\n",
        encoding="utf-8",
    )
    database = None
    processes = []
    with (runtime / "host.log").open("a", encoding="utf-8") as log:
        try:
            database, dsn = initialize_database(pgctl, runtime, log)
            ts_status = tailscale.ensure_background_serve(API_PORT)
            write_routes_file(runtime, origin, ts_status)
            remote_origin = ts_status.get("remote_origin") if ts_status.get("serve_active") else ""
            env = dict(os.environ, LT_DATABASE_URL=dsn, LT_ORIGIN=origin,
                       LT_REMOTE_ORIGIN=remote_origin or "",
                       LT_API_PORT=str(API_PORT),
                       LT_RUNTIME=str(runtime),
                       LT_LIBRARY=str(library), LT_WINDOWS_CLIPBOARD="1",
                       LT_WINDOWS_TRUST="1" if runtime == DEFAULT_RUNTIME.resolve() else "0",
                       LT_WEB_DIR=str(ROOT / "apps/web/dist"),
                       PYTHONPATH=str(ROOT / "apps/server/src"))
            processes.append(subprocess.Popen([sys.executable, "-m", "uvicorn",
                "local_transfer.api.main:create_app", "--factory", "--host", "127.0.0.1",
                "--port", str(API_PORT), "--proxy-headers",
                "--forwarded-allow-ips", "127.0.0.1", "--no-access-log"], env=env,
                stdin=subprocess.DEVNULL, stdout=log, stderr=log, creationflags=NO_WINDOW, startupinfo=hidden_startupinfo()))
            processes.append(subprocess.Popen([caddy, "run", "--config", caddy_config, "--adapter", "caddyfile"],
                stdin=subprocess.DEVNULL, stdout=log, stderr=log, creationflags=NO_WINDOW, startupinfo=hidden_startupinfo()))
            while not stop.exists() and all(child.poll() is None for child in processes):
                time.sleep(0.5)
        finally:
            for child in reversed(processes):
                if child.poll() is None:
                    child.terminate()
                with contextlib.suppress(subprocess.TimeoutExpired):
                    child.wait(timeout=5)
            if database is not None:
                subprocess.run([pgctl, "stop", "-D", database, "-m", "fast", "-w"],
                               stdout=log, stderr=log, creationflags=NO_WINDOW, startupinfo=hidden_startupinfo())
            stop.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description="Local Connect Windows launcher")
    parser.add_argument("--library")
    parser.add_argument("--runtime", type=Path, default=DEFAULT_RUNTIME)
    parser.add_argument("--bind")
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--trust-certificate", action="store_true", help="Trust this laptop's certificate for your Windows account")
    parser.add_argument("--stop", action="store_true")
    parser.add_argument("--child", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    runtime = args.runtime.resolve()
    runtime.mkdir(parents=True, exist_ok=True)
    if args.stop:
        (runtime / "stop-host").touch()
        return
    if args.trust_certificate:
        if not host_certificate(runtime).is_file():
            raise RuntimeError("Start Local Connect once to create the laptop certificate, then try again.")
        if not trust_on_windows(host_certificate(runtime)):
            raise RuntimeError("Windows did not add the Local Connect certificate.")
        print("Windows trusts the Local Connect certificate.", flush=True)
        return
    address = args.bind or local_ip()
    ip = ipaddress.IPv4Address(address)
    if not (ip.is_private and not ip.is_unspecified):
        raise RuntimeError("Choose a private LAN or loopback IPv4 address.")
    origin = f"https://{address}:{WEB_PORT}"
    if args.child:
        serve(runtime, origin, address, Path(args.library))
        return

    if not (ROOT / "apps/web/dist/index.html").is_file():
        raise RuntimeError("Build the app first using scripts/Setup.ps1.")
    if not ready(origin, runtime):
        library = library_path(runtime, args.library)
        python_exe = Path(sys.executable)
        if python_exe.name.lower() == "python.exe":
            windowless = python_exe.with_name("pythonw.exe")
            if windowless.is_file():
                python_exe = windowless
        child = subprocess.Popen([str(python_exe), __file__, "--child", "--runtime", runtime,
                                   "--bind", address, "--library", library],
                                  stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                  creationflags=NO_WINDOW, startupinfo=hidden_startupinfo())
        deadline = time.monotonic() + 35
        while not ready(origin, runtime):
            if time.monotonic() > deadline or child.poll() not in (None, 0):
                raise RuntimeError(f"Host did not start. Check {runtime / 'host.log'}.")
            time.sleep(0.15)
    print(f"Local Connect is running at {origin}", flush=True)
    if ip.is_loopback:
        print("Phone pairing requires a LAN address. Connect to Wi-Fi or Ethernet and restart Local Connect.", flush=True)
    print(f"Local HTTPS certificate: {host_certificate(runtime)}", flush=True)
    if not args.no_browser:
        ticket = secrets.token_urlsafe(32)
        staging = runtime / (".owner-" + secrets.token_hex(4))
        staging.write_text(ticket, encoding="ascii")
        staging.replace(runtime / "owner-ticket")
        webbrowser.open(origin + "/#owner=" + ticket)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"Local Connect: {error}", file=sys.stderr)
        sys.exit(1)
