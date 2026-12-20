import os
import ssl
import subprocess
import sys
from pathlib import Path
from threading import Lock


_windows_trust_lock = Lock()


def host_certificate(runtime):
    return runtime / "caddy" / "pki" / "authorities" / "local" / "root.crt"


def windows_trusts(certificate):
    if sys.platform != "win32":
        return False
    der = ssl.PEM_cert_to_DER_cert(certificate.read_text(encoding="ascii"))
    return any(data == der for data, encoding, _ in ssl.enum_certificates("ROOT") if encoding == "x509_asn")


def trust_on_windows(certificate):
    with _windows_trust_lock:
        if windows_trusts(certificate):
            return True
        certutil = Path(os.environ["SystemRoot"]) / "System32" / "certutil.exe"
        subprocess.run([certutil, "-user", "-addstore", "Root", certificate], check=False, timeout=120,
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       creationflags=subprocess.CREATE_NO_WINDOW)
        return windows_trusts(certificate)
