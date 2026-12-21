import base64
import ctypes
import hashlib
import hmac
import math
import secrets
import sys
from pathlib import Path
from uuid import uuid4

from fastapi import HTTPException

DPAPI_PREFIX = b"DPAPI1:"
RAW_PREFIX = b"RAW1:"


def digest(token: str) -> bytes:
    return hashlib.sha256(token.encode("utf-8")).digest()


def hmac_proof(secret: bytes, payload: str) -> str:
    return hmac.new(secret, payload.encode("utf-8"), hashlib.sha256).hexdigest()


def verify_hmac(secret: bytes, payload: str, candidate_hex: str) -> bool:
    if not candidate_hex or len(candidate_hex) != 64:
        return False
    expected = hmac_proof(secret, payload)
    return hmac.compare_digest(expected, candidate_hex.lower())


def validate_pin_format(pin: str) -> str:
    if not isinstance(pin, str):
        raise ValueError("PIN must be a string")
    cleaned = pin.strip()
    if len(cleaned) < 4 or len(cleaned) > 16:
        raise ValueError("PIN must be between 4 and 16 characters")
    for ch in cleaned:
        if ch.isspace() or ord(ch) < 32 or ord(ch) == 127:
            raise ValueError("PIN cannot contain spaces or control characters")
    return cleaned


def hash_pin(pin: str) -> str:
    cleaned = validate_pin_format(pin)
    n, r, p = 16384, 8, 1
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(cleaned.encode("utf-8"), salt=salt, n=n, r=r, p=p, dklen=32)
    salt_b64 = base64.b64encode(salt).decode("ascii")
    dk_b64 = base64.b64encode(dk).decode("ascii")
    return f"scrypt${n}${r}${p}${salt_b64}${dk_b64}"


def verify_pin(pin: str, stored: str | None) -> bool:
    if not stored or not isinstance(pin, str):
        return False
    try:
        cleaned = validate_pin_format(pin)
        parts = stored.split("$")
        if len(parts) != 6 or parts[0] != "scrypt":
            return False
        n = int(parts[1])
        r = int(parts[2])
        p = int(parts[3])
        if n < 1024 or n > 1048576 or (n & (n - 1)) != 0 or r < 1 or r > 32 or p < 1 or p > 16:
            return False
        salt = base64.b64decode(parts[4].encode("ascii"), validate=True)
        expected = base64.b64decode(parts[5].encode("ascii"), validate=True)
        if not salt or not expected or len(expected) > 128:
            return False
        derived = hashlib.scrypt(cleaned.encode("utf-8"), salt=salt, n=n, r=r, p=p, dklen=len(expected))
        return hmac.compare_digest(derived, expected)
    except (ValueError, TypeError, OverflowError):
        return False


def _dpapi_call(data: bytes, decrypt: bool) -> bytes:
    from ctypes import wintypes

    class DATA_BLOB(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]

    buf = ctypes.create_string_buffer(data, len(data))
    in_blob = DATA_BLOB(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))
    out_blob = DATA_BLOB()
    crypt32 = ctypes.windll.crypt32
    kernel32 = ctypes.windll.kernel32
    # CRYPTPROTECT_UI_FORBIDDEN = 0x1
    flags = 0x1
    if decrypt:
        ok = crypt32.CryptUnprotectData(
            ctypes.byref(in_blob), None, None, None, None, flags, ctypes.byref(out_blob)
        )
    else:
        ok = crypt32.CryptProtectData(
            ctypes.byref(in_blob), "LocalConnect", None, None, None, flags, ctypes.byref(out_blob)
        )
    if not ok:
        raise OSError("Windows DPAPI secret operation failed")
    try:
        return ctypes.string_at(out_blob.pbData, out_blob.cbData)
    finally:
        kernel32.LocalFree(out_blob.pbData)


def protect_secret(raw: bytes, runtime: Path | None = None) -> bytes:
    if sys.platform == "win32":
        return DPAPI_PREFIX + _dpapi_call(raw, decrypt=False)
    return RAW_PREFIX + raw


def unprotect_secret(blob: bytes, runtime: Path | None = None) -> bytes:
    raw = bytes(blob)
    if raw.startswith(DPAPI_PREFIX):
        if sys.platform != "win32":
            raise RuntimeError("Cannot decrypt Windows DPAPI secret on this platform")
        return _dpapi_call(raw[len(DPAPI_PREFIX):], decrypt=True)
    if raw.startswith(RAW_PREFIX):
        return raw[len(RAW_PREFIX):]
    raise ValueError("Unknown secret envelope format")


def ensure_host_identity(
    pool,
    runtime: Path,
    lan_origin: str | None = None,
    remote_origin: str | None = None,
    tailscale_hostname: str | None = None,
) -> dict:
    with pool.connection() as db:
        row = db.execute(
            """
            SELECT server_id, discovery_secret_hash, discovery_secret_enc,
                   lan_origin, remote_origin, tailscale_hostname
            FROM host_identity
            WHERE id = true
            """
        ).fetchone()
        if row is None:
            server_id = uuid4()
            secret = secrets.token_bytes(32)
            secret_hash = hashlib.sha256(secret).digest()
            secret_enc = protect_secret(secret, runtime)
            db.execute(
                """
                INSERT INTO host_identity (
                    id, server_id, discovery_secret_hash, discovery_secret_enc,
                    lan_origin, remote_origin, tailscale_hostname
                ) VALUES (true, %s, %s, %s, %s, %s, %s)
                ON CONFLICT (id) DO NOTHING
                """,
                (server_id, secret_hash, secret_enc, lan_origin, remote_origin, tailscale_hostname),
            )
            row = db.execute(
                """
                SELECT server_id, discovery_secret_hash, discovery_secret_enc,
                       lan_origin, remote_origin, tailscale_hostname
                FROM host_identity
                WHERE id = true
                """
            ).fetchone()
        secret = unprotect_secret(row["discovery_secret_enc"], runtime)
        if not hmac.compare_digest(hashlib.sha256(secret).digest(), bytes(row["discovery_secret_hash"])):
            raise RuntimeError("Stored host discovery secret failed integrity verification")
        if (
            (lan_origin is not None and lan_origin != row["lan_origin"])
            or (remote_origin is not None and remote_origin != row["remote_origin"])
            or (tailscale_hostname is not None and tailscale_hostname != row["tailscale_hostname"])
        ):
            db.execute(
                """
                UPDATE host_identity
                SET lan_origin = COALESCE(%s, lan_origin),
                    remote_origin = %s,
                    tailscale_hostname = %s,
                    updated_at = now()
                WHERE id = true
                """,
                (
                    lan_origin,
                    remote_origin if remote_origin is not None else row["remote_origin"],
                    tailscale_hostname if tailscale_hostname is not None else row["tailscale_hostname"],
                ),
            )
        return {
            "server_id": str(row["server_id"]),
            "discovery_secret": secret,
        }


def update_host_routes(
    pool,
    lan_origin: str | None = None,
    remote_origin: str | None = None,
    tailscale_hostname: str | None = None,
) -> None:
    with pool.connection() as db:
        db.execute(
            """
            UPDATE host_identity
            SET lan_origin = COALESCE(%s, lan_origin),
                remote_origin = %s,
                tailscale_hostname = %s,
                updated_at = now()
            WHERE id = true
            """,
            (lan_origin, remote_origin, tailscale_hostname),
        )


def check_rate_limit(
    pool,
    bucket: str,
    max_attempts: int = 8,
    window_s: int = 60,
    block_s: int = 300,
) -> None:
    with pool.connection() as db:
        row = db.execute(
            """
            INSERT INTO auth_rate_limits (bucket, attempts, window_started_at, blocked_until)
            VALUES (%s, 1, now(), NULL)
            ON CONFLICT (bucket) DO UPDATE SET
                attempts = CASE
                    WHEN auth_rate_limits.blocked_until IS NOT NULL AND auth_rate_limits.blocked_until > now()
                        THEN auth_rate_limits.attempts
                    WHEN auth_rate_limits.window_started_at + make_interval(secs => %s) < now()
                        THEN 1
                    ELSE auth_rate_limits.attempts + 1
                END,
                window_started_at = CASE
                    WHEN auth_rate_limits.blocked_until IS NOT NULL AND auth_rate_limits.blocked_until > now()
                        THEN auth_rate_limits.window_started_at
                    WHEN auth_rate_limits.window_started_at + make_interval(secs => %s) < now()
                        THEN now()
                    ELSE auth_rate_limits.window_started_at
                END,
                blocked_until = CASE
                    WHEN auth_rate_limits.blocked_until IS NOT NULL AND auth_rate_limits.blocked_until > now()
                        THEN auth_rate_limits.blocked_until
                    WHEN auth_rate_limits.window_started_at + make_interval(secs => %s) < now()
                        THEN NULL
                    WHEN auth_rate_limits.attempts + 1 > %s
                        THEN now() + make_interval(secs => %s)
                    ELSE NULL
                END
            RETURNING attempts, blocked_until,
                      GREATEST(0, EXTRACT(EPOCH FROM (blocked_until - now()))) AS retry_after
            """,
            (bucket, window_s, window_s, window_s, max_attempts, block_s),
        ).fetchone()
        if row and row["blocked_until"] is not None:
            retry_after = max(1, int(math.ceil(float(row["retry_after"] or block_s))))
            raise HTTPException(
                429,
                f"Too many attempts. Try again in {retry_after} seconds.",
                headers={"Retry-After": str(retry_after)},
            )


def reset_rate_limit(pool, bucket: str) -> None:
    with pool.connection() as db:
        db.execute("DELETE FROM auth_rate_limits WHERE bucket = %s", (bucket,))
