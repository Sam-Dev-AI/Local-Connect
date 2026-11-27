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
DEFAULT_RUNTIME = Path(os.environ["LOCALAPPDATA"]) / "LocalTransfer"
WEB_PORT = 8443
API_PORT = 18765
DB_PORT = 15432
NO_WINDOW = subprocess.CREATE_NO_WINDOW


def local_ip():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        try:
            # UDP connect selects the default interface without sending a packet.
            sock.connect(("192.0.2.1", 9))
            address = sock.getsockname()[0]
            if ipaddress.ip_address(address).is_private:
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
        import tkinter as tk
        from tkinter import filedialog
        dialog = tk.Tk()
        dialog.withdraw()
        dialog.attributes("-topmost", True)
        try:
            selected = filedialog.askdirectory(title="Choose a folder for your Local Transfer library")
        finally:
            dialog.destroy()
        if not selected:
            raise RuntimeError("Choose a library folder the next time you open Local Transfer.")
        path = Path(selected) / "Local Transfer Library"
    path.mkdir(parents=True, exist_ok=True)
    config.write_text(json.dumps({"path": str(path)}), encoding="utf-8")
    return path


def initialize_database(pgctl, runtime, log):
    database = runtime / "postgres"
    password_file = runtime / "postgres-password"
    if not password_file.is_file():
        if (database / "PG_VERSION").is_file():
            raise RuntimeError("The PostgreSQL password file is missing from the Local Transfer runtime.")
        password_file.write_text(secrets.token_hex(32) + "\n", encoding="ascii")
    if not (database / "PG_VERSION").is_file():
        subprocess.run([pgctl.with_name("initdb.exe"), "-D", database, "-U", "local_transfer",
                        "--auth=scram-sha-256", "--encoding=UTF8", "--locale=C",
                        f"--pwfile={password_file}"], stdout=log, stderr=log, check=True, creationflags=NO_WINDOW)
    subprocess.run([pgctl, "start", "-D", database, "-l", runtime / "postgres.log",
                    "-o", f"-h 127.0.0.1 -p {DB_PORT}", "-w"], stdout=log, stderr=log,
                   check=True, creationflags=NO_WINDOW)
    password = password_file.read_text(encoding="ascii").strip()
    return database, f"postgresql://local_transfer:{password}@127.0.0.1:{DB_PORT}/postgres"


def ready(origin, runtime):
    cert = runtime / "caddy" / "pki" / "authorities" / "local" / "root.crt"
    try:
        context = ssl.create_default_context(cafile=str(cert))
        with urllib.request.urlopen(origin + "/health", timeout=0.8, context=context) as response:
            return response.status == 200
    except (OSError, ValueError):
        return False


def serve(runtime, origin, address, library):
    with (runtime / "host.lock").open("a+b") as lock:
        lock.seek(0)
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            return
        run_services(runtime, origin, address, library)


def run_services(runtime, origin, address, library):
    caddy = executable(runtime, "caddy/caddy.exe")
    pgctl = executable(runtime, "pgsql/bin/pg_ctl.exe")
    stop = runtime / "stop-host"
    stop.unlink(missing_ok=True)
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
            env = dict(os.environ, LT_DATABASE_URL=dsn, LT_ORIGIN=origin, LT_RUNTIME=str(runtime),
                       LT_LIBRARY=str(library), LT_WINDOWS_CLIPBOARD="1",
                       LT_WEB_DIR=str(ROOT / "apps/web/dist"),
                       PYTHONPATH=str(ROOT / "apps/server/src"))
            processes.append(subprocess.Popen([sys.executable, "-m", "uvicorn",
                "local_transfer.api.main:create_app", "--factory", "--host", "127.0.0.1",
                "--port", str(API_PORT), "--proxy-headers", "--no-access-log"], env=env,
                stdin=subprocess.DEVNULL, stdout=log, stderr=log, creationflags=NO_WINDOW))
            processes.append(subprocess.Popen([caddy, "run", "--config", caddy_config, "--adapter", "caddyfile"],
                stdin=subprocess.DEVNULL, stdout=log, stderr=log, creationflags=NO_WINDOW))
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
                               stdout=log, stderr=log, creationflags=NO_WINDOW)
            stop.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description="Local Transfer Windows launcher")
    parser.add_argument("--library")
    parser.add_argument("--runtime", type=Path, default=DEFAULT_RUNTIME)
    parser.add_argument("--bind")
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--stop", action="store_true")
    parser.add_argument("--child", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    runtime = args.runtime.resolve()
    runtime.mkdir(parents=True, exist_ok=True)
    if args.stop:
        (runtime / "stop-host").touch()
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
        child = subprocess.Popen([sys.executable, __file__, "--child", "--runtime", runtime,
                                   "--bind", address, "--library", library],
                                  stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                  creationflags=NO_WINDOW | subprocess.DETACHED_PROCESS)
        deadline = time.monotonic() + 35
        while not ready(origin, runtime):
            if time.monotonic() > deadline or child.poll() not in (None, 0):
                raise RuntimeError(f"Host did not start. Check {runtime / 'host.log'}.")
            time.sleep(0.4)
    print(f"Local Transfer is running at {origin}", flush=True)
    print(f"Local HTTPS certificate: {runtime / 'caddy/pki/authorities/local/root.crt'}", flush=True)
    if not args.no_browser:
        ticket = secrets.token_urlsafe(32)
        staging = runtime / (".owner-" + secrets.token_hex(4))
        staging.write_text(ticket, encoding="ascii")
        staging.replace(runtime / "owner-ticket")
        webbrowser.open(origin + "/#owner=" + ticket)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f"Local Transfer: {error}", file=sys.stderr)
        sys.exit(1)
