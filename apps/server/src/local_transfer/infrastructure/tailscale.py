import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
ADMIN_URL_RE = re.compile(r"https://login\.tailscale\.com/[^\s\"'<>]+")
HTTPS_CERT_HINTS = (
    "https cert",
    "enable https",
    "magicdns",
    "tls certificate",
    "certs are not enabled",
    "serve is not enabled",
)
LOGIN_HINTS = (
    "logged out",
    "needslogin",
    "not logged in",
    "tailscale up",
)


def _hidden_startupinfo():
    if sys.platform != "win32":
        return None
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0
    return si


def find_tailscale_exe() -> Path | None:
    which = shutil.which("tailscale")
    if which:
        return Path(which)
    candidates = []
    for env_var in ("ProgramFiles", "ProgramFiles(x86)"):
        base = os.environ.get(env_var)
        if base:
            candidates.append(Path(base) / "Tailscale" / "tailscale.exe")
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


def _run(exe: Path, args: list[str], timeout: float = 4.0) -> subprocess.CompletedProcess[str]:
    proc = subprocess.Popen(
        [str(exe), *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=NO_WINDOW,
        startupinfo=_hidden_startupinfo(),
    )
    try:
        stdout, stderr = proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        stdout, stderr = proc.communicate()
        raise subprocess.TimeoutExpired([str(exe), *args], timeout, output=stdout, stderr=stderr)
    return subprocess.CompletedProcess(proc.args, proc.returncode, stdout, stderr)


def _serve_targets_port(serve_raw: str, api_port: int, dns_name: str | None) -> bool:
    if not serve_raw.strip():
        return False
    expected_proxy = f"http://127.0.0.1:{api_port}"
    try:
        data = json.loads(serve_raw)
    except ValueError:
        return False
    if not isinstance(data, dict):
        return False
    web = data.get("Web")
    if not isinstance(web, dict):
        return False
    for host_key, cfg in web.items():
        if not isinstance(cfg, dict):
            continue
        if dns_name:
            normalized_key = host_key.lower()
            if normalized_key not in (f"{dns_name.lower()}:443", dns_name.lower()):
                continue
        elif not host_key.endswith(":443"):
            continue
        handlers = cfg.get("Handlers")
        if not isinstance(handlers, dict):
            continue
        root = handlers.get("/")
        if isinstance(root, dict):
            proxy = str(root.get("Proxy") or "").rstrip("/")
            if proxy == expected_proxy:
                return True
    return False


def _extract_hint(output: str) -> tuple[bool, bool, str | None]:
    lower = output.lower()
    needs_https_certs = any(hint in lower for hint in HTTPS_CERT_HINTS)
    needs_login = any(hint in lower for hint in LOGIN_HINTS)
    match = ADMIN_URL_RE.search(output)
    return needs_login, needs_https_certs, match.group(0) if match else None


def get_status(api_port: int = 18765) -> dict:
    base = {
        "installed": False,
        "running": False,
        "dns_name": None,
        "tailnet_ip": None,
        "remote_origin": None,
        "serve_active": False,
        "needs_login": False,
        "needs_https_certs": False,
        "admin_url": None,
        "error": None,
    }
    exe = find_tailscale_exe()
    if exe is None:
        return base
    base["installed"] = True
    try:
        proc = _run(exe, ["status", "--json"], timeout=3.5)
    except (OSError, subprocess.SubprocessError) as err:
        base["error"] = f"Tailscale status unavailable: {err}"
        return base

    combined = (proc.stdout or "") + "\n" + (proc.stderr or "")
    if proc.returncode != 0 and not (proc.stdout or "").strip().startswith("{"):
        needs_login, needs_https_certs, admin_url = _extract_hint(combined)
        base["needs_login"] = needs_login
        base["needs_https_certs"] = needs_https_certs
        base["admin_url"] = admin_url
        base["error"] = (proc.stderr or proc.stdout or "Tailscale is not running").strip()[:240]
        return base

    try:
        data = json.loads(proc.stdout)
    except ValueError:
        base["error"] = "Could not parse Tailscale status"
        return base

    backend = str(data.get("BackendState") or "")
    have_node_key = bool(data.get("HaveNodeKey"))
    base["running"] = backend == "Running"
    base["backend_state"] = backend
    base["have_node_key"] = have_node_key
    if backend in ("NeedsLogin", "NoState", "NeedsMachineAuth", "Stopped"):
        base["needs_login"] = backend == "NeedsLogin" or (backend in ("NoState", "Stopped") and not have_node_key)
        auth_url = data.get("AuthURL")
        if auth_url:
            base["admin_url"] = str(auth_url)

    self_node = data.get("Self") or {}
    raw_dns = str(self_node.get("DNSName") or "").strip().rstrip(".")
    if raw_dns:
        base["dns_name"] = raw_dns
        base["remote_origin"] = f"https://{raw_dns}"
    ips = self_node.get("TailscaleIPs") or []
    for ip in ips:
        if isinstance(ip, str) and "." in ip:
            base["tailnet_ip"] = ip
            break

    if base["running"] and base["dns_name"]:
        try:
            serve_proc = _run(exe, ["serve", "status", "--json"], timeout=3.5)
            if serve_proc.returncode == 0:
                base["serve_active"] = _serve_targets_port(serve_proc.stdout or "", api_port, base["dns_name"])
        except (OSError, subprocess.SubprocessError):
            pass
    return base


def enable_serve(api_port: int = 18765) -> dict:
    status = get_status(api_port)
    if not status["installed"]:
        return {**status, "error": "Tailscale is not installed on this Windows PC."}
    if not status["running"]:
        return {**status, "error": "Sign into Tailscale on Windows first."}
    if not status["dns_name"]:
        return {
            **status,
            "needs_https_certs": True,
            "admin_url": "https://login.tailscale.com/admin/dns",
            "error": "Enable MagicDNS and HTTPS Certificates in Tailscale Admin -> DNS.",
        }
    if status["serve_active"]:
        return status

    exe = find_tailscale_exe()
    assert exe is not None
    try:
        proc = _run(
            exe,
            ["serve", "--bg", "--https=443", f"http://127.0.0.1:{api_port}"],
            timeout=5.0,
        )
    except subprocess.TimeoutExpired as err:
        out = err.stdout or b""
        se = err.stderr or b""
        if isinstance(out, bytes):
            out = out.decode("utf-8", errors="replace")
        if isinstance(se, bytes):
            se = se.decode("utf-8", errors="replace")
        combined = (out + "\n" + se).strip()
        needs_login, needs_https_certs, admin_url = _extract_hint(combined)
        if not admin_url:
            return {**status, "error": f"Tailscale Serve timed out: {combined[:200] or err}"}
        return {
            **status,
            "serve_active": False,
            "needs_login": needs_login or status["needs_login"],
            "needs_https_certs": needs_https_certs or True,
            "admin_url": admin_url,
            "error": "Enable Serve & HTTPS Certificates in your browser, then click Enable Remote Access.",
        }
    except (OSError, subprocess.SubprocessError) as err:
        return {**status, "error": f"Could not enable Tailscale Serve: {err}"}

    combined = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
    if proc.returncode != 0:
        needs_login, needs_https_certs, admin_url = _extract_hint(combined)
        return {
            **status,
            "serve_active": False,
            "needs_login": needs_login or status["needs_login"],
            "needs_https_certs": needs_https_certs,
            "admin_url": admin_url or ("https://login.tailscale.com/admin/dns" if needs_https_certs else None),
            "error": combined[:280] or "Tailscale Serve could not be enabled.",
        }

    updated = get_status(api_port)
    if not updated["serve_active"] and combined:
        _, needs_https_certs, admin_url = _extract_hint(combined)
        if needs_https_certs:
            updated["needs_https_certs"] = True
            updated["admin_url"] = admin_url or "https://login.tailscale.com/admin/dns"
            updated["error"] = "Enable HTTPS Certificates in Tailscale Admin -> DNS, then try again."
    return updated


def disable_serve(api_port: int = 18765) -> dict:
    exe = find_tailscale_exe()
    if exe is None:
        return get_status(api_port)
    try:
        _run(exe, ["serve", "--https=443", "off"], timeout=8.0)
    except (OSError, subprocess.SubprocessError):
        pass
    return get_status(api_port)


def ensure_background_serve(api_port: int = 18765) -> dict:
    status = get_status(api_port)
    if not status["installed"]:
        return status
    if not status["running"] and status.get("have_node_key") and not status.get("needs_login"):
        exe = find_tailscale_exe()
        if exe is not None:
            try:
                _run(exe, ["set", "--unattended=true"], timeout=5.0)
                _run(exe, ["up", "--unattended"], timeout=8.0)
            except (OSError, subprocess.SubprocessError):
                pass
            status = get_status(api_port)
    if not status["running"] or not status["dns_name"]:
        return status
    if status["serve_active"]:
        return status
    return enable_serve(api_port)
