# Local Connect: Anywhere Access & PC Control Implementation Plan

## Goal Description

Upgrade **Local Connect** from a LAN-only chat and file-transfer app into a fast, private, permanent **anywhere-connected** personal laptop suite with full remote control — **100% free, zero custom domain, zero public internet exposure, survives laptop and phone restarts, scan once and forget.**

### Rollout Order (Strict Sequence)
1. **Phase 1 — Tailscale Background Integration:** Silent background detection, permanent `https://<laptop>.<tailnet>.ts.net` endpoint via `tailscale serve`, automatic startup, and one-time QR provisioning.
2. **Phase 2 — Smart Route (Ultra-Fast Hybrid Auto-Connect) & Security Hardening:** Happy-Eyeballs parallel race between LAN and Tailscale (< 1s switch on Wi-Fi <-> 4G/5G), unified hashed auth (zero cookie-migration fragility), strict zero-leak local Wi-Fi protection (no one on the same Wi-Fi can view connections, files, or host metadata).
3. **Phase 3 — Unified "PC Control" Section + Mode 1: Quick Explore:** 100% file explorer across all drives, app launcher & window manager, live system/power controls, and HTTP Range **audio/video streaming directly to mobile**. **Explicitly NO PowerShell/Terminal.**
4. **Phase 4 — Mode 2: Live Screen (Built-in WebRTC H.264):** Ultra-low-latency desktop view + optional system audio directly inside Local Connect via `aiortc` + H.264, adaptive bitrate/FPS for slow networks, ultra-slow Snapshot fallback, and mobile-first touch/trackpad/keyboard controls.
5. **Phase 5 — Polish, Active-Session Guardrails & Verification:** Windows tray live indicator + instant Disconnect, per-feature host toggles, mobile PIN/biometric gate, full automated & manual test suite.

### Official Feature Naming (No Emojis)
| Area | Name | Tagline |
| :--- | :--- | :--- |
| New top-level section (Desktop & Mobile) | **PC Control** | Choose a mode and tap Connect |
| Hybrid connection engine | **Smart Route** | Auto-selects `LAN` or `Remote` |
| Mode 1 (Headless, zero video stream) | **Quick Explore** | Files, Apps & Media — No Screen Stream |
| Mode 2 (Real-time screen & audio) | **Live Screen** | Built-in WebRTC H.264 — Ultra-Low Latency |

> [!NOTE]
> Master artifact copy is stored in the conversation artifacts directory and synced here in the project root (`IMPLEMENTATION_PLAN.md`). No source files will be modified until the other agent finishes current mobile improvements and you approve this plan.

---

## User Review Required

> [!IMPORTANT]
> **One-time Tailscale account login:** Tailscale requires installing the free Tailscale app once on your Windows laptop and Android phone and signing into the same free account (up to 100 devices, $0 forever). After that one login and one Local Connect QR scan, both Windows and Android reconnect automatically across all networks and restarts without asking again.

> [!IMPORTANT]
> **Scope guarantees locked in:**
> - **No PowerShell / Terminal** in Mode 1 (**Quick Explore**) — strictly File Explorer, App Launcher / Window Switcher, System/Power Controls, and Audio/Video Streaming to mobile.
> - **Zero public internet exposure:** Tailscale `serve` keeps your laptop completely invisible to the public internet (unlike Funnel or port forwarding).
> - **Zero third-party remote desktop app:** Mode 2 (**Live Screen**) is built directly into Local Connect using WebRTC H.264.

> [!WARNING]
> **Hardware/Software Dependencies Added to `apps/server/pyproject.toml`:**
> - `aiortc>=1.9` (WebRTC peer connection, DataChannel, H.264/Opus RTP, REMB congestion feedback)
> - `av>=13` (PyAV H.264 encoding, hardware encoder probing + `libx264` ultrafast zerolatency fallback)
> - `dxcam>=0.0.5` (fast Windows DXGI Desktop Duplication capture) with `mss>=9` fallback
> - `psutil>=6` (CPU/RAM/disk/battery telemetry and running apps/processes)
> - `pycaw>=20240210` (Windows volume/mute control) and optional `soundcard>=0.4.3` (WASAPI loopback audio for Live Screen)
> - **No extra heavy npm packages needed** on web/mobile — browser/WebView native `RTCPeerConnection`, `<video>`, `<audio>`, and `MediaSession` APIs handle WebRTC and media streaming natively.
> - **Optional `ffmpeg.exe`** in `%LOCALAPPDATA%\LocalTransfer\tools\ffmpeg\` for on-the-fly transcoding of non-browser video formats (e.g., `.mkv`, `.avi`, HEVC) in Quick Explore when streaming on slow mobile data.

> [!CAUTION]
> **Local Wi-Fi Zero-Leak Security Changes:**
> - `GET /health` will stop returning the host's `origin` URL to unauthenticated callers (returns `{"status": "ok"}` only; authenticated probes receive `server_id_hash`).
> - `NativeHost.java` will **remove the unverified SSL fallback** for all newly paired devices (strict cert pin on LAN; standard system CA verification on `*.ts.net`).
> - Existing `lt_session` cookie continues working on desktop browsers, **and** Android switches to Keystore-protected **Bearer device tokens** (stored hashed with SHA-256 in PostgreSQL `sessions.token_hash`) so `LAN <-> Remote` switching never drops auth or migrates cookies across origins.
> - UDP broadcast discovery (`discovery.py`) upgrades to **HMAC-SHA256 challenge-response** using a per-host secret distributed inside the QR code — random strangers on the same Wi-Fi cannot detect or spoof your laptop.

---

## Architecture Overview

```mermaid
flowchart LR
    Phone["Android App (Local Connect)"]
    subgraph Race["Smart Route Engine (Parallel Race)"]
        LAN["LAN Route (Pinned TLS :8443)"]
        TS["Remote Route (Tailscale *.ts.net :443)"]
    end
    Phone --> Race
    LAN -->|"Direct Wi-Fi (0ms head-start)"| Caddy["Caddy Reverse Proxy"]
    TS -->|"Wi-Fi/4G/5G (+120ms head-start on Wi-Fi, 0ms on Cellular)"| Tailscale["Tailscale Serve (Local Proxy)"]
    Caddy --> API["FastAPI Server (127.0.0.1:18765)"]
    Tailscale --> API
    API --> Auth["Security Layer (SHA-256 Token Hash, HMAC Proof, Rate Limit, Audit Log)"]
    Auth --> Existing["Chat / Library / Transfers"]
    Auth --> Mode1["Mode 1: Quick Explore (Files, Apps, Power, HTTP Range Media)"]
    Auth --> Mode2["Mode 2: Live Screen (WebRTC H.264 + DataChannel + Snapshot Fallback)"]
```

### Happy-Eyeballs Smart Route Timing
1. **On Cellular (no Wi-Fi):** Fire Tailscale probe immediately (`t = 0 ms`). Skip LAN probe completely -> **instant connect, zero wasted delay**.
2. **On Wi-Fi:**
   - `t = 0 ms`: Fire `LAN` probe (`GET /api/route/probe` with nonce, timeout `900 ms`).
   - `t = 120 ms`: If `LAN` has not already replied with a valid HMAC proof, fire `Tailscale` probe in parallel (timeout `3000 ms`).
   - **First valid verified response wins immediately.**
3. **Seamless Upgrade:** If connected via `Remote` and Android `ConnectivityManager.NetworkCallback` reports a new Wi-Fi network, run a quiet background LAN probe and promote the route to `LAN` without closing active media/chat views.
4. **Network Change Detection:** Remove `NET_CAPABILITY_NOT_VPN` exclusion in `MainActivity.registerNetworkResume()` so Android immediately reacts when Tailscale tunnel or Wi-Fi/5G comes online.

---

## Database Schema Changes

### [NEW] `apps/server/migrations/005_remote_and_pc_control.sql`
```sql
CREATE TABLE IF NOT EXISTS host_identity (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    server_id uuid NOT NULL,
    discovery_secret_hash bytea NOT NULL,
    discovery_secret_enc bytea NOT NULL,
    lan_origin text,
    remote_origin text,
    tailscale_hostname text,
    updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE sessions
    ADD COLUMN IF NOT EXISTS auth_kind text NOT NULL DEFAULT 'cookie' CHECK (auth_kind IN ('cookie', 'bearer')),
    ADD COLUMN IF NOT EXISTS last_seen_at timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN IF NOT EXISTS last_route text CHECK (last_route IN ('lan', 'remote', 'local'));

ALTER TABLE devices
    ADD COLUMN IF NOT EXISTS last_seen_at timestamptz,
    ADD COLUMN IF NOT EXISTS is_trusted_permanent boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS pc_control_pin_hash text;

CREATE TABLE IF NOT EXISTS pc_control_settings (
    id boolean PRIMARY KEY DEFAULT true CHECK (id),
    enabled_files boolean NOT NULL DEFAULT true,
    enabled_apps boolean NOT NULL DEFAULT true,
    enabled_power boolean NOT NULL DEFAULT true,
    enabled_media_stream boolean NOT NULL DEFAULT true,
    enabled_live_screen boolean NOT NULL DEFAULT true,
    enabled_screen_audio boolean NOT NULL DEFAULT false,
    allowed_drives jsonb NOT NULL DEFAULT '[]'::jsonb,
    require_mobile_pin boolean NOT NULL DEFAULT false,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS pinned_apps (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    exe_path text NOT NULL,
    args text NOT NULL DEFAULT '',
    sort_order integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS pc_control_audit (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    device_id uuid REFERENCES devices(id) ON DELETE SET NULL,
    route text NOT NULL,
    action text NOT NULL,
    target text NOT NULL DEFAULT '',
    ok boolean NOT NULL,
    detail text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pc_control_audit_created ON pc_control_audit (created_at DESC);

CREATE TABLE IF NOT EXISTS auth_rate_limits (
    bucket text PRIMARY KEY,
    attempts integer NOT NULL DEFAULT 0,
    window_started_at timestamptz NOT NULL DEFAULT now(),
    blocked_until timestamptz
);
```

---

## Proposed Changes

---

### Phase 1: Tailscale Background Integration (`apps/windows-host` & `apps/server`)

#### [NEW] `apps/windows-host/tailscale.py`
Dedicated Windows Tailscale helper module using `subprocess` with `CREATE_NO_WINDOW` (zero flashing console windows):
- `find_tailscale_exe() -> Path | None` — checks `PATH`, `%ProgramFiles%\Tailscale\tailscale.exe`, `%ProgramFiles(x86)%\Tailscale\tailscale.exe`.
- `get_status() -> dict` — runs `tailscale status --json` (timeout 3s) and returns:
  - `installed: bool`
  - `running: bool` (`BackendState == "Running"`)
  - `dns_name: str | None` (strips trailing dot, e.g. `my-laptop.tail1234.ts.net`)
  - `tailnet_ip: str | None` (`100.x.y.z`)
  - `remote_origin: str | None` (`https://<dns_name>`)
  - `serve_active: bool` (checks `tailscale serve status --json`)
- `enable_serve(api_port: int = 18765) -> dict` — idempotently runs:
  ```python
  ["tailscale", "serve", "--bg", "--https=443", f"http://127.0.0.1:{api_port}"]
  ```
  Never exposes Funnel (public internet). Returns updated status dict.
- `disable_serve() -> dict` — runs `tailscale serve --https=443 off`.
- `ensure_background_serve(api_port: int = 18765) -> dict` — called silently on host boot in `host.py` and `desktop.py`. If Tailscale is installed & logged in and `serve` isn't already pointing to `api_port`, enables it once automatically without prompting.

#### [MODIFY] [host.py](file:///C:/ME/My%20Projects/Local%20Transfer/apps/windows-host/host.py)
- Add `--remote-origin` env propagation (`LT_REMOTE_ORIGIN`) to uvicorn subprocess.
- Add `--forwarded-allow-ips=127.0.0.1` to the uvicorn command so `X-Forwarded-Proto: https` from `tailscale serve` and Caddy is trusted **only** from loopback.
- Periodically (inside `boot_host()` loop in [desktop.py](file:///C:/ME/My%20Projects/Local%20Transfer/apps/windows-host/desktop.py)) call `tailscale.ensure_background_serve(API_PORT)` and notify the running server if the Tailscale hostname changes (e.g., via `POST /api/host/internal/routes` or updating `runtime/routes.json`).
- Write `runtime/routes.json` atomically containing `{"lan_origin": ..., "remote_origin": ..., "updated_at": ...}` so FastAPI picks up Tailscale coming online *after* boot without restarting the server.

#### [NEW] `apps/server/src/local_transfer/modules/routes.py`
Server-side route registry & status endpoints:
- Reads `runtime/routes.json` (cached by `mtime`) alongside `LT_ORIGIN`.
- Provides `allowed_origins(app)` -> `{lan_origin, remote_origin, "https://appassets.androidplatform.net"}` (ignoring empty entries) and `allowed_hosts(app)` -> `{netloc of each}`.
- `GET /api/route/probe?nonce=<hex>` — **authenticated** (accepts valid Bearer token or cookie) ultra-lightweight probe returning:
  ```json
  {
    "ok": true,
    "route": "lan",
    "server_id": "...",
    "proof": "<hmac-sha256(discovery_secret, nonce + ':' + route)>"
  }
  ```
  Unauthenticated callers get `401` with zero host metadata.
- `GET /api/host/remote` (owner only) — returns live Tailscale state (`installed`, `running`, `remote_origin`, `serve_active`, `lan_origin`).
- `POST /api/host/remote/enable` and `POST /api/host/remote/disable` (owner only) — enables/disables `tailscale serve` silently.

---

### Phase 2: Hardened Security & Smart Route Auto-Connect (`apps/server`, `apps/android`, `apps/web`)

#### [NEW] `apps/server/src/local_transfer/infrastructure/security.py`
Central cryptographic and hardening utilities:
- `hash_token(token: str) -> bytes` — SHA-256 digest for high-entropy random tokens (256-bit `secrets.token_urlsafe(32)`).
- `hash_pin(pin: str) -> str` — `hashlib.scrypt` (N=2^14, r=8, p=1, random 16-byte salt) for user-chosen mobile PC Control PINs (zero external dependency needed!).
- `verify_pin(pin: str, stored: str) -> bool` — constant-time `hmac.compare_digest`.
- `hmac_proof(secret: bytes, payload: str) -> str` — HMAC-SHA256 hex digest for discovery and route probe proofs.
- `check_rate_limit(pool, bucket: str, max_attempts: int = 8, window_s: int = 60, block_s: int = 300)` — DB-backed limiter protecting `/api/pairings/redeem`, `/api/owner`, and PC Control PIN verification against LAN brute force.
- `encrypt_secret(raw: bytes, runtime: Path) -> bytes` / `decrypt_secret(...)` — protects `discovery_secret_enc` on disk (Windows DPAPI via `ctypes.windll.crypt32.CryptProtectData` on Windows so even another file reader under a different user cannot extract it).

#### [MODIFY] [main.py](file:///C:/ME/My%20Projects/Local%20Transfer/apps/server/src/local_transfer/api/main.py)
- Replace single-origin check on line 86 with `host in routes.allowed_hosts(app)` (allowing `GET /health` only to return `{"status": "ok"}` with **no** `origin` field leaked to unauthenticated LAN scanners!).
- Update CORS & CSRF checks to accept all `routes.allowed_origins(app)` and allow `Authorization` + `Range` headers (plus expose `Content-Range`, `Accept-Ranges`, `Content-Length` for mobile media streaming).
- Add `Strict-Transport-Security` header when scheme is `https`.
- Register new routers: `routes`, `pc_control`, `media_stream`, `live_screen`.

#### [MODIFY] [pairing.py](file:///C:/ME/My%20Projects/Local%20Transfer/apps/server/src/local_transfer/modules/pairing.py)
- Update `session()` to accept **either** `Authorization: Bearer <token>` header **or** `lt_session` cookie (both hashed via SHA-256 against `sessions.token_hash`). Update `last_seen_at` & `last_route` asynchronously/throttled (at most once per 60s).
- Upgrade `POST /api/pairings` (owner only) to produce a **single unified QR payload** (still clean compact URL/hash):
  ```
  https://<lan_ip>:8443/#pair=<token>&pin=<cert_sha256>&remote=<urlenc_ts_origin>&dk=<discovery_key_b64>&sid=<server_id>
  ```
  When scanned once, Android receives and saves **both** LAN + Tailscale URLs, certificate pin, discovery HMAC key, and server ID permanently.
- Add `bootstrap` token requirement on `GET /api/certificate` so random Wi-Fi neighbors cannot fetch the CA cert casually (accepts valid session OR active pairing token hash query param `?p=<pair_token_prefix_hmac>`).
- Support `permanent: true` option on `/api/pairings/redeem` (long-lived device session, default 365 days or non-expiring until explicitly revoked by owner from Windows **Connection -> Paired devices**). Still returns Bearer token in JSON for Android Keystore storage **and** sets HttpOnly cookie for web browsers.
- Rate-limit `/api/pairings/redeem` and `/api/owner` via `security.check_rate_limit(...)`.
- Ensure `DELETE /api/devices/{device_id}` revokes all cookies, Bearer tokens, **and** immediately kills any active WebSocket / WebRTC Live Screen session belonging to that device!

#### [MODIFY] [discovery.py](file:///C:/ME/My%20Projects/Local%20Transfer/apps/server/src/local_transfer/infrastructure/discovery.py)
- Upgrade UDP broadcast protocol from static `PROBE`/`REPLY` to **HMAC challenge-response**:
  - Probe packet: `b"LT2:" + 16_random_bytes`
  - Host replies ONLY if packet length is exact, with `b"LT2:" + hmac_sha256(discovery_secret, nonce)[:16]`
  - Random Wi-Fi scanners see opaque random bytes — zero plaintext app name, zero IP/URL leak, zero spoofing.
- Keep rate limit on replies (max 10/sec per source IP).

#### [MODIFY] [sync.py](file:///C:/ME/My%20Projects/Local%20Transfer/apps/server/src/local_transfer/modules/sync.py)
- Line 81: replace single `app.state.public_origin` check with `routes.allowed_origins(app)`.
- Allow Bearer token auth via first JSON auth frame (`{"auth": "<token>"}` immediately after accept, closing with `1008` if not valid within 2 seconds) **or** cookie — never put session tokens in WebSocket URL query strings (prevents URL logging leaks).

#### [MODIFY] [NativeHost.java](file:///C:/ME/My%20Projects/Local%20Transfer/apps/android/native/src/com/localtransfer/app/NativeHost.java) & [MainActivity.java](file:///C:/ME/My%20Projects/Local%20Transfer/apps/android/native/src/com/localtransfer/app/MainActivity.java)
- **Dual-route persistence** (encrypted via Android Keystore AES-GCM helper):
  - `lan_origin`, `remote_origin`, `host_pin`, `discovery_key`, `server_id`, `bearer_token`, `active_route` (`"lan"` | `"remote"`).
- **URL allow-list upgrade:** Replace `isPrivateLanUrl()` with `isAllowedHostUrl(url)` allowing:
  - Private RFC1918 LAN IPv4 (`10.*`, `172.16-31.*`, `192.168.*`)
  - Tailscale CGNAT (`100.64.0.0/10`) and `*.ts.net` domains
  - Enforces **HTTPS only** (no HTTP).
- **Strict TLS verification:**
  - `lan_origin` -> strictly pinned `SSLContext` using `host_pin` (remove `unverified()` fallback for paired devices!).
  - `remote_origin` (`*.ts.net`) -> standard Android system CA trust (valid Let's Encrypt cert from Tailscale!).
- **Native Happy-Eyeballs `raceRoutes()`** (runs on cached thread pool):
  - Checks `ConnectivityManager` transport type (Wi-Fi vs Cellular).
  - Cellular -> probes `remote_origin` immediately.
  - Wi-Fi -> fires `lan_origin` at `t=0`, fires `remote_origin` at `t=120ms` if LAN hasn't won yet.
  - Verifies HMAC `proof` against `discovery_key` and matches `server_id`.
  - Updates `active_route` + fires `window.dispatchEvent(new CustomEvent('lt:route-change', {detail: {origin, route, rttMs}}))`.
  - Remove `NET_CAPABILITY_NOT_VPN` restriction in `registerNetworkResume()` so Tailscale VPN activation triggers instant re-race!
- **Bearer header injection:** `NativeHost.connect()` automatically sends `Authorization: Bearer <token>` on every API, media Range, and download request (works seamlessly whether hitting `lan_origin` or `remote_origin`!).

#### [MODIFY] [fastConnect.ts](file:///C:/ME/My%20Projects/Local%20Transfer/apps/android/src/fastConnect.ts) & [api.ts](file:///C:/ME/My%20Projects/Local%20Transfer/apps/web/src/shared/api.ts)
- Parse extended pairing QR parameters (`origin`, `remote`, `pair`, `pin`, `dk`, `sid`).
- Expose `activeRoute(): 'lan' | 'remote' | 'offline'` and `routeRttMs(): number | null`.
- Attach `Authorization: Bearer` header in web fallback (Android WebView gets it natively in `NativeHost.java`).
- Add a clean `Smart Route` status badge (`LAN` / `Remote` / `Offline` with live ping in ms) next to the header status dot in [main.tsx](file:///C:/ME/My%20Projects/Local%20Transfer/apps/web/src/main.tsx).

#### [MODIFY] [Connection.tsx](file:///C:/ME/My%20Projects/Local%20Transfer/apps/web/src/features/connection/Connection.tsx)
- Owner (Windows) panel adds a **Remote Access (Tailscale)** card:
  - Status pill: `Connected (Background)` / `Not logged in` / `Not installed`
  - Permanent remote URL display + copy button
  - One-click **Enable Remote Access** / **Disable** toggle (calls `/api/host/remote/enable`)
  - Compact setup guide if Tailscale isn't installed yet (link to official download, zero complex CLI steps).
- QR code automatically encodes both LAN + Remote routes once Tailscale is active; status line reads: `Pairs both Local Wi-Fi & Anywhere (Tailscale) permanently`.

---

### Phase 3: Unified "PC Control" Section & Mode 1 — Quick Explore (`apps/server`, `apps/web`)

#### [NEW] `apps/server/src/local_transfer/modules/pc_control.py`
All endpoints require `require_session`, check the matching `pc_control_settings` toggle, rate-limit sensitive actions, and write to `pc_control_audit`. **NO shell/PowerShell/cmd execution endpoint exists anywhere.**

- **Settings & Guardrails:**
  - `GET /api/pc/settings` / `PUT /api/pc/settings` (owner only) — toggle Files, Apps, Power, Media Stream, Live Screen, Screen Audio, Allowed Drives, Require Mobile PIN.
  - `POST /api/pc/pin/set` (owner/paired) & `POST /api/pc/pin/verify` — scrypt-hashed PIN gate for mobile PC Control entry.
  - `GET /api/pc/audit` (owner only) — recent remote actions log.
  - `POST /api/pc/sessions/disconnect-all` (owner only) — instant kill switch for active PC Control & Live Screen sessions.
- **100% File Explorer (All Configured Drives):**
  - `GET /api/pc/fs/drives` — lists drives (`C:\`, `D:\`, etc.) with label, total, and free bytes via `psutil.disk_partitions()`.
  - `GET /api/pc/fs/list?path=<abs>&sort=name|size|mtime&dir=asc|desc` — resolves symlinks/junctions strictly, verifies drive is in `allowed_drives` (empty = all fixed/removable drives allowed when enabled), returns folders + files + `is_media` flag (`audio` / `video` / `photo` / `text` / `pdf`).
  - `GET /api/pc/fs/search?root=<abs>&q=<term>&limit=100` — fast bounded recursive search (respects timeout + max depth).
  - `POST /api/pc/fs/mkdir` — create folder.
  - `POST /api/pc/fs/rename` / `POST /api/pc/fs/move` / `POST /api/pc/fs/copy` — file ops with conflict strategy (`rename` / `skip` / `overwrite`).
  - `DELETE /api/pc/fs/item` — sends to Windows Recycle Bin (`send2trash` or SHFileOperation `FOF_ALLOWUNDO` via `ctypes`) by default so accidental deletes are recoverable!
  - `GET /api/pc/fs/download?path=<abs>` — streaming file download (`FileResponse` with ETag).
  - `PUT /api/pc/fs/upload?dir=<abs>&filename=<name>` — streaming chunk upload directly into any chosen laptop folder (reuses 10 GiB limit + safe filename sanitization).
  - `POST /api/pc/fs/send-to-chat` — shares a laptop file straight into Local Connect chat history with one tap.
  - `GET /api/pc/fs/preview?path=<abs>` — safe thumbnail (Pillow WebP) for photos or first 256 KB UTF-8 text preview for code/docs.
- **App Launcher & Window Manager:**
  - `GET /api/pc/apps/catalog` — discovers Start Menu `.lnk` shortcuts + pinned apps (cached).
  - `GET /api/pc/apps/pinned` / `POST /api/pc/apps/pinned` / `DELETE /api/pc/apps/pinned/{id}`.
  - `POST /api/pc/apps/launch` — launches ONLY by **allow-listed catalog/pinned ID** or validated existing `.exe`/`.lnk` path via `os.startfile` / `subprocess.Popen([exe, *args], shell=False)` (never shell interpolation, **never** arbitrary PowerShell strings!).
  - `GET /api/pc/apps/running` — lists visible top-level windows (title, process name, PID, icon, memory) via Win32 `EnumWindows` + `psutil`.
  - `POST /api/pc/apps/window` — `focus`, `minimize`, `maximize`, `close` (graceful `WM_CLOSE`), or `kill` (explicit confirmation).
- **System & Power Controls:**
  - `GET /api/pc/system/status` — CPU %, RAM used/total, disk free, battery %/charging, uptime, volume %/muted, active route.
  - `POST /api/pc/system/volume` — set level (0–100) or toggle mute via `pycaw`.
  - `POST /api/pc/system/media-key` — `play_pause`, `next`, `prev`, `stop` via Win32 `keybd_event`.
  - `POST /api/pc/system/brightness` — WMI/monitor brightness (best effort, gracefully reports unsupported external displays).
  - `POST /api/pc/system/power` — `lock`, `sleep`, `restart`, `shutdown` (explicit confirmation required for restart/shutdown; audited immediately).

#### [NEW] `apps/server/src/local_transfer/modules/media_stream.py`
Dedicated **Mode 1 Audio & Video Streaming** endpoint so laptop media plays **immediately on mobile** with scrubbing and low bandwidth:
- `GET /api/pc/stream?path=<abs>&quality=original|720p|480p|audio-low`
  - **Direct HTTP Range (`206 Partial Content`)** streaming for browser-native formats (`.mp4`, `.m4a`, `.mp3`, `.webm`, `.wav`, `.flac`, `.ogg`, `.aac`, `.mov`): parses `Range: bytes=start-end`, streams 256 KB chunks asynchronously via `StreamingResponse`, sets `Accept-Ranges: bytes`, `Content-Range`, `Content-Length`, `Content-Type`, and `Cache-Control: no-store`. Instant start + instant timeline seeking!
  - **Optional adaptive transcode mode** (when `quality != "original"` or format is `.mkv`/`.avi`/`.wmv`): if `ffmpeg.exe` is present in runtime tools, streams fragmented MP4 (`-movflags frag_keyframe+empty_moov+default_base_moof`) or low-bitrate AAC/Opus audio sized for slow mobile data. If `ffmpeg` is absent, returns a clear `415` hint offering direct download or **Open with external app**.
  - Supports **video/audio playlist queue** (auto-play next file in the same folder) and **background audio playback** using the web **MediaSession API** (play/pause/next/prev directly from Android lock screen & notification shade!).
  - Uses `Authorization: Bearer` via native proxy/fetch or a short-lived single-file **stream ticket** (`POST /api/pc/stream/ticket` -> 5-minute SHA-256-hashed token scoped to ONE file path) so `<video src>` / `<audio src>` works safely inside Android WebView without exposing the main device token in URLs!

---

### Phase 4: Mode 2 — Live Screen (Built-in WebRTC H.264) (`apps/server`, `apps/web`)

#### [NEW] `apps/server/src/local_transfer/modules/live_screen.py`
Full WebRTC H.264 remote desktop engine powered by `aiortc` + `av` + Windows native input:
- **Screen Capture (`ScreenVideoTrack(VideoStreamTrack)`):**
  - Primary capture: `dxcam` (Windows DXGI Desktop Duplication, GPU-friendly, low latency).
  - Fallback capture: `mss` (reliable across virtual displays/RDP/older GPUs).
  - Monitor selector (`monitor_index: int`).
  - Dynamic quality profile controlled live over DataChannel (no reconnect needed!):
    | Preset | Resolution Cap | Max FPS | Target Bitrate | Keyframe Interval |
    | :--- | :--- | :--- | :--- | :--- |
    | `auto` | Adapts dynamically | 10–60 | 350 kbps – 6 Mbps | 2s (or on PLI) |
    | `saver` | 480p (854x480) | 15 | 500 kbps | 2s |
    | `balanced` | 720p (1280x720) | 30 | 1.5 Mbps | 2s |
    | `sharp` | 1080p (1920x1080) | 60 | 5 Mbps | 2s |
  - **Codec Negotiation (H.264 Forced Preference):** Uses `transceiver.setCodecPreferences(...)` filtered to `video/H264` (per official `aiortc` pattern) so Android WebView uses its **hardware H.264 decoder** for minimal battery drain and lag.
  - **Zero-Latency Encoding:** Probes `h264_nvenc` -> `h264_qsv` -> `h264_amf` -> falls back to `libx264` (`preset=ultrafast`, `tune=zerolatency`, no B-frames).
  - **Adaptive Loop:** Monitors `RTCPeerConnection.getStats()` (RTT, packet loss, available outbound bitrate) every 1.5s; in `auto` mode smoothly steps down resolution/FPS when packet loss > 3% or RTT spikes, and steps back up once stable.
- **Optional System Audio (`LoopbackAudioTrack(AudioStreamTrack)`):**
  - Streams Windows system audio via Opus when `enabled_screen_audio` is toggled on (muted by default on mobile to save data).
- **WebSocket Signaling (`WS /api/pc/screen/ws`):**
  - Authenticated via first-frame Bearer token OR cookie (same zero-URL-leak rule).
  - Exchanges SDP `offer`/`answer` and ICE candidates (no external STUN/TURN needed inside Tailscale — direct WireGuard UDP/DERP path handles NAT traversal automatically!).
  - Single active controller slot by default (or owner can force-disconnect from tray).
- **Input Control DataChannel (`control`, unordered low-latency option for mouse moves, ordered for clicks/keys):**
  - Uses Win32 `SendInput` via `ctypes` (fast, zero extra dependencies, works with UAC-matching privilege level):
    - `move` (normalized `x, y` in `0..1` mapped to active monitor bounds)
    - `click` (`left` / `right` / `middle`, `down` / `up` / `tap` / `double`)
    - `scroll` (`dx, dy`)
    - `key` (`code`, `down` / `up` — supports combos like `Ctrl+C`, `Ctrl+V`, `Alt+Tab`, `Win`)
    - `text` (Unicode `KEYEVENTF_UNICODE` injection so Android soft keyboard & international text type accurately!)
    - `clipboard_get` / `clipboard_set` (two-way clipboard sync)
    - `preset` (switch quality preset / monitor / pause video without disconnecting)
- **Ultra-Slow "Snapshot Mode" Fallback:**
  - When toggled manually OR suggested after sustained low bandwidth / WebRTC failure, sends compressed WebP/JPEG delta frames (scaled to `640px`, quality `45–60`, 1–2 FPS) over the existing WebSocket with the exact same tap-to-click input handler.
- **Windows Active-Session Guardrail:**
  - Notifies [desktop.py](file:///C:/ME/My%20Projects/Local%20Transfer/apps/windows-host/desktop.py) tray/banner immediately when a Live Screen or Quick Explore session connects, showing device name, route (`LAN` / `Remote`), and elapsed time, plus an instant **Disconnect PC Control** action right in the Windows tray menu.

---

### Unified Frontend UI (`apps/web/src/features/pc-control/` — Works Seamlessly on Mobile & Desktop)

#### [MODIFY] [main.tsx](file:///C:/ME/My%20Projects/Local%20Transfer/apps/web/src/main.tsx)
- Add **PC Control** (`MonitorSmartphone` icon from `lucide-react`) to `nav` right between `Chat` and `Library` — available on both mobile and desktop!
- Add compact **Smart Route** pill (`LAN` / `Remote` / `Offline` + ms) beside the header status dot.
- Wrap page transitions using existing `framer-motion` patterns (zero emojis anywhere; respect `reducedMotion="user"`).

#### [NEW] `apps/web/src/features/pc-control/PcControlHub.tsx`
Single unified entry screen (one section for both modes!):
- **Live Route Strip:** Shows active laptop connection (`LAN · 4 ms` or `Remote · 38 ms`), quick **Re-check Route** button, and live laptop CPU/RAM/Battery mini readout once connected.
- **Optional PIN Gate:** Prompts for PC Control PIN if enabled on host.
- **Two Clean Mode Selector Cards + Primary `Connect` Button:**
  1. **Quick Explore** — *Files, Apps & Media (No Screen Stream). Ultra-fast on slow data.*
  2. **Live Screen** — *Built-in WebRTC H.264. Full desktop view & touch control.*
- Selecting either card highlights it; tapping **Connect** launches directly into that mode (with a one-tap **Switch Mode** button in the top bar once connected so you can jump from Quick Explore straight to Live Screen and back!).
- **Owner View (on Windows laptop):** Shows live **PC Control Host Settings** (toggle switches for Files, Apps, Power, Media Stream, Live Screen, Screen Audio, Allowed Drives, Pinned Apps manager, Active Sessions + **Disconnect All**, and recent Audit Log).

#### [NEW] `apps/web/src/features/pc-control/QuickExplore.tsx`
Mobile-optimized tabbed UI inside Mode 1 (zero horizontal overflow, sticky breadcrumbs, pull-to-refresh):
- **Files Tab:** Drive selector chips -> breadcrumb path -> fast list/grid toggle -> sort/search -> floating upload button -> per-item action sheet (`Open / Stream`, `Download`, `Send to Chat`, `Rename`, `Move`, `Copy`, `Delete`).
- **Apps Tab:** Pinned apps grid (large tap targets) + searchable All Apps list + **Running Windows** list (Focus / Minimize / Close / Force Close).
- **System Tab:** Live CPU/RAM/Disk/Battery cards, Volume slider + Mute, Media keys (`Prev` / `Play-Pause` / `Next`), Brightness slider, Lock / Sleep / Restart / Shutdown (Restart & Shutdown behind `ConfirmDialog`).

#### [NEW] `apps/web/src/features/pc-control/MobileMediaPlayer.tsx`
Embedded floating/full-screen player launched from **Quick Explore -> Files**:
- Streams audio or video immediately via HTTP Range (`/api/pc/stream?ticket=...`).
- Quality selector: `Original`, `720p`, `480p`, `Audio Saver` (shows clear notice if `ffmpeg` is not installed).
- Seek bar, skip ±10s, playback speed (`0.75x`–`2x`), `Prev`/`Next` in folder playlist, picture-in-picture, keep-playing-in-background audio with **MediaSession** lock-screen controls!

#### [NEW] `apps/web/src/features/pc-control/LiveScreen.tsx`
Mobile-first WebRTC H.264 remote desktop viewer:
- Full-viewport `<video playsInline muted>` canvas with pinch-to-zoom & smooth panning (`framer-motion` / pointer events).
- **Compact Collapsible Control Pill** (hides out of the way in landscape):
  - Input Mode toggle: **Trackpad** vs **Direct Tap**
  - **Keyboard** trigger (focuses hidden input to raise Android keyboard and stream characters reliably)
  - **Special Keys** drawer (`Esc`, `Tab`, `Ctrl`, `Alt`, `Win`, `Shift`, Arrow pad, `Ctrl+C`, `Ctrl+V`, `Alt+Tab`)
  - **Drag Lock** toggle (makes selecting text / dragging windows effortless with one finger)
  - **Quality & Route** popover (`Auto`, `Data Saver`, `Balanced`, `Sharp`, `Snapshot Fallback`, Monitor switch, System Audio mute toggle, live RTT/FPS/bitrate readout)
  - **Clipboard Sync** (Send Phone -> PC / Pull PC -> Phone)
  - **Landscape Fullscreen** toggle + **Switch to Quick Explore** + **Disconnect**

#### [NEW] `apps/web/src/features/pc-control/useScreenSession.ts`
Encapsulates WebRTC `RTCPeerConnection` lifecycle, H.264 preference, DataChannel input batching (throttles mouse move to 60 Hz for smoothness), automatic Snapshot fallback prompt if connection degrades, and clean teardown on unmount/background.

#### [MODIFY] [desktop.py](file:///C:/ME/My%20Projects/Local%20Transfer/apps/windows-host/desktop.py)
- Add **Active Remote Session** tray status & **Disconnect PC Control** menu item when a remote session is active.
- Run `tailscale.ensure_background_serve(API_PORT)` automatically inside `boot_host()` loop so remote access stays active permanently across reboots and network changes.

---

## Open Questions

> [!NOTE]
> These defaults are already baked into the plan; let me know if you want any changed before implementation starts:
> 1. **Naming confirmation:** Is **PC Control** (section), **Quick Explore** (Mode 1), **Live Screen** (Mode 2), and **Smart Route** (`LAN`/`Remote` badge) good for you?
> 2. **Optional `ffmpeg.exe` for Mode 1 video transcoding:** Direct Range streaming works out of the box for MP4/MP3/WebM/M4A/WAV/FLAC/OGG with zero extra install. Should `scripts/Setup.ps1` optionally download portable `ffmpeg.exe` (~90 MB) so `.mkv`/`.avi` and `480p` mobile data transcoding work too? *(Default in plan: optional, gracefully falls back to direct stream/download if absent.)*
> 3. **System Audio in Mode 2 (Live Screen):** Default toggle **off** on Windows/mobile to save mobile data, with a one-tap unmute button. Does that work for you?

---

## Verification Plan

### Automated Tests
1. **Route & Security Tests (`tests/server/test_remote_security.py`):**
   - Verify `GET /health` leaks no `origin`/host metadata.
   - Verify unauthenticated calls to `/api/route/probe`, `/api/pc/*`, `/api/pc/stream`, and `/api/pc/screen/ws` return `401` / close `1008`.
   - Verify `Host` / `Origin` allow-list accepts `lan_origin` + `remote_origin` + `android_origin` and rejects unknown LAN hosts (`400` / `403`).
   - Verify Bearer tokens and session cookies are stored **only** as SHA-256 hashes in `sessions.token_hash`.
   - Verify rate limiting blocks brute-force pairing/PIN attempts (`429`).
   - Verify UDP discovery HMAC challenge-response rejects malformed/unverified probes.
   - Verify revoking a device immediately invalidates its Bearer token, cookie, and active WebSocket.
2. **Mode 1 Tests (`tests/server/test_pc_control.py`):**
   - Drive listing, directory traversal blocking (`..`, symlink escape outside allowed drives), mkdir/rename/move/copy/delete (recycle bin mocked).
   - App launch rejects arbitrary shell command strings and only allows validated executables/catalog IDs.
   - Confirm **zero** PowerShell/terminal endpoint exists.
   - Verify HTTP Range (`206 Partial Content`) media streaming honors `Range: bytes=start-end`, returns accurate `Content-Range`, rejects invalid ranges (`416`), and enforces single-file stream tickets.
3. **Mode 2 Tests (`tests/server/test_live_screen.py`):**
   - Verify WebSocket signaling rejects unauthenticated clients and bad origins.
   - Verify SDP negotiation prefers `H264` codec and DataChannel rejects malformed input packets.
   - Verify Snapshot fallback returns valid JPEG/WebP frame under active session only.
4. **Build & Existing Test Suite:**
   ```powershell
   apps\server\.venv\Scripts\pytest.exe tests\server
   cd apps\web; npm run build
   powershell -ExecutionPolicy Bypass -File .\apps\android\build-apk.ps1
   powershell -ExecutionPolicy Bypass -File .\scripts\Build-Exe.ps1
   ```

### Manual Verification
1. **Tailscale Setup & Permanent Pairing:**
   - Install free Tailscale on Windows + Android, sign in once.
   - Open Local Connect on Windows -> verify **Remote Access (Tailscale)** shows `Connected (Background)` with `https://<laptop>.<tailnet>.ts.net`.
   - Scan QR code **once** on Android -> confirm both `LAN` and `Remote` are saved.
2. **Smart Route Speed & Persistence:**
   - On same Wi-Fi -> badge reads `LAN` with low ms.
   - Turn off Wi-Fi (switch to 4G/5G) -> badge flips to `Remote` in **< 1–2 seconds** automatically, no re-login.
   - Restart **both** laptop and phone -> open Local Connect -> reconnects automatically with zero prompts.
3. **Local Wi-Fi Privacy Check:**
   - From a second unpaired phone/browser on the same Wi-Fi, visit `https://<laptop-ip>:8443`, `/api/devices`, `/api/pc/fs/drives`, and `/health` -> confirm no device info, files, or origin URLs are accessible.
4. **Mode 1 (Quick Explore) & Mobile Media Streaming:**
   - Open **PC Control -> Quick Explore -> Connect** on 4G/5G.
   - Browse drives, play a large `.mp4` video and `.mp3` audio -> confirm **instant playback + seeking** without downloading the full file.
   - Launch a pinned app, check CPU/RAM/volume, test Lock screen.
5. **Mode 2 (Live Screen) & Slow-Network Controls:**
   - Switch to **Live Screen -> Connect** on 4G/5G (and test throttled data).
   - Verify H.264 stream adapts smoothly, **Trackpad** + **Direct Tap** + **Pinch Zoom** + **Special Keys** (`Esc`, `Win`, `Ctrl+C/V`) + **Android Keyboard** + **Clipboard Sync** work smoothly.
   - Test **Snapshot Fallback** mode on minimal bandwidth.
   - Confirm Windows tray shows active session notification and **Disconnect PC Control** ends it immediately.
