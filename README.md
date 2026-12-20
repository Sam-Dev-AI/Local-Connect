# Local Connect

**Local Connect** is a private, **zero-cloud** chat and file transfer app for your Windows PC and Android phone. It gives you the speed and simplicity of a familiar messaging thread directly over your local Wi-Fi — and optionally anywhere in the world over your own private, encrypted **Tailscale** tailnet — with **no cloud storage, no file compression, no public internet exposure, and no subscriptions**.

---

## Downloads (Prebuilt Releases)

Prebuilt installers for the latest version live in the [`releases/`](./releases) folder so you can install them directly from GitHub:

- **Android App:** [`releases/Local-Connect.apk`](./releases/Local-Connect.apk)
- **Windows Desktop App:** [`releases/Local-Connect.exe`](./releases/Local-Connect.exe)

Both build scripts automatically publish every new build into [`releases/`](./releases). See [`releases/README.md`](./releases/README.md) for details.

---

## Why Local Connect (Still Zero Cloud)

Moving a photo, a 2 GB screen recording, a PDF, a build artifact, or a quick link between your phone and your laptop should be instant and private:

- **Cloud messaging to yourself** (WhatsApp self-chat, Telegram Saved Messages, email drafts): uploads your private files to third-party servers, compresses photos/videos, enforces size limits, and wastes internet bandwidth.
- **USB cables:** slow to plug in, finicky Windows MTP drivers, no chat history or search, and no link/text handoff.
- **Public transfer websites:** require public hosting, expire links, show ads, and expose sensitive documents to third parties.
- **Disjointed file managers:** no chronological thread, no captions, no delivery receipts, and no organized archive.

**Local Connect stores 100% of your messages, attachments, previews, and database strictly on your own Windows PC and Android phone.** Even when remote access is enabled via Tailscale, traffic travels directly peer-to-peer over encrypted WireGuard (`tailscale serve` — never public Funnel or port forwarding). No cloud server ever stores or reads your files.

---

## First-Time Setup (Before Scanning the QR Code)

Choose **Option A** (home Wi-Fi only) or **Option B** (home Wi-Fi + anywhere over 4G/5G via free Tailscale).

### Option A — Local Wi-Fi Only (Zero Extra Apps)
1. **Windows:** Launch [`releases/Local-Connect.exe`](./releases/Local-Connect.exe) (or [`Start Local Transfer.cmd`](./Start%20Local%20Transfer.cmd)). If Windows prompts about the local HTTPS certificate on first run, run [`Trust Local Transfer.cmd`](./Trust%20Local%20Transfer.cmd).
2. **Android:** Install [`releases/Local-Connect.apk`](./releases/Local-Connect.apk) and connect your phone to the same Wi-Fi network as your PC.
3. **Pair once:** On Windows, open **Connection** to display the QR code. On Android, open **Local Connect**, tap **Scan QR code**, and scan it.

### Option B — Local Wi-Fi + Anywhere Remote Access (Recommended, Free)
Uses Tailscale's free personal plan (up to 100 devices, $0 forever, no custom domain, zero public internet exposure).

1. **Install Tailscale once** on both devices and sign in to the **same** account:
   - **Windows:**
     ```powershell
     winget install --id Tailscale.Tailscale --exact
     ```
     Open Tailscale once from the Start menu and click **Sign in** in your browser.
   - **Android:** Install **Tailscale** from Google Play and sign in to the same account.
2. **Enable silent background mode on Windows (no tray icon required):**
   ```powershell
   & "$env:ProgramFiles\Tailscale\tailscale.exe" set --unattended=true
   & "$env:ProgramFiles\Tailscale\tailscale.exe" up --unattended
   ```
   You can then turn **Tailscale** **Off** in **Task Manager -> Startup apps** — the `Tailscale` Windows service (`tailscaled`) keeps running silently 24/7 with no tray icon, and Local Connect automatically verifies/restores `tailscale serve` on startup.
3. **Launch Local Connect on Windows:** Open [`releases/Local-Connect.exe`](./releases/Local-Connect.exe), go to **Connection -> Remote Access (Tailscale)**, and click **Enable Remote Access**.
   - On a brand-new tailnet, Tailscale shows a one-time approval link (`https://login.tailscale.com/f/serve?node=...`) — open it once and click **Enable** (and toggle **HTTPS Certificates** on in Tailscale Admin -> DNS if prompted).
   - Once active, the card shows **`Connected (Background)`** and your permanent private address (`https://<laptop>.<tailnet>.ts.net`).
4. **Install & scan once on Android:** Install [`releases/Local-Connect.apk`](./releases/Local-Connect.apk), tap **Scan QR code**, and scan the QR shown on Windows.
   - One scan permanently provisions **both** routes (`LAN` and `Remote`), the TLS certificate pin, the HMAC discovery secret, the server ID, and a Keystore-encrypted Bearer device token.

### How Smart Route Works Day-to-Day
- **At home (same Wi-Fi):** Local Connect **always prefers direct `LAN`** for full Wi-Fi speed and lowest ping — even if Tailscale VPN is turned on. You can even turn Tailscale off on your phone at home.
- **Away from home (4G/5G or other Wi-Fi):** Turn Tailscale on (or use the Tailscale Quick Settings tile) and Local Connect automatically switches to your private `https://<laptop>.<tailnet>.ts.net` endpoint with no re-login.
- **Topbar status dot:**
  - **Green dot:** Connected over direct `LAN`
  - **Blue dot:** Connected over private `Remote` (Tailscale)
  - **Yellow dot:** Offline
  - Full route name (`LAN` / `Remote`) and live ping (`ms`) are shown inside the **Connection** section.
- **About the Android VPN icon:** Whenever Tailscale is enabled on Android, the OS displays a small key/VPN icon in the status bar because Tailscale uses Android's `VpnService` API. Your regular internet (YouTube, Chrome, Instagram, etc.) is **not** routed through your laptop unless you manually enable an Exit Node; only `*.ts.net` / `100.x.y.z` traffic enters the private tunnel.

---

## Inspired by WhatsApp (Familiar UX, Zero Cloud)

| Concept | How Local Connect Implements It |
| --- | --- |
| **Chronological Chat Thread** | Messages, links, photos, videos, and documents live together in one scrollable, virtualized timeline grouped by date. |
| **Clock -> Single Tick -> Double Tick** | **Clock** = queued locally waiting to upload. **Single tick** = safely uploaded and stored on the laptop. **Double ticks** = acknowledged by the receiving device. |
| **Clean WhatsApp-Style Uploads** | Outgoing photos and files appear cleanly in-chat with no clutter (no percentage overlays, inline cancel `X`, or progress bars during upload) — only the clock tick, plus a `Retry` button if an upload fails. |
| **Offline-First Background Queue** | Send text or large files anytime even when disconnected. Android's foreground `TransferService` + `JobScheduler` automatically resumes uploads when Wi-Fi or Tailscale comes back. |
| **Multiple Chats (`Temp` + Custom)** | Keep **Temp** pinned as your default daily thread and create custom chats (e.g., **Work**, **Documents**, **Private**). On **PC**, clicking `+` creates a new chat inline inside the same sidebar; on **Android**, tap the chat title to open the drawer and create or manage chats. |
| **Rich Media Previews & Stability** | Photos render at their true aspect ratio with disk-cached WebP thumbnails, zero-blink decode tracking, and 80-message bucket prefetching. |
| **Grouped Media Batches** | Multiple photos/files send as a clean expandable batch card with one-tap **Save all**. |
| **Long-Press / Context Menus** | Copy text, edit captions, multi-select, share out, open PDFs natively, save to gallery, keep offline, reveal in Windows Explorer, or move to 30-day Trash. |

---

## Features

- **Full-Speed Local & Remote Transfers:** Parallel chunked, resumable uploads up to **10 GiB** per file with SHA-256 verification and a fast direct path for files under 8 MiB.
- **Smart Route Auto-Connect (Happy-Eyeballs):** Inspects all Android network transports (preventing VPN masking on Wi-Fi), always prioritizes direct `LAN` when reachable, fails over automatically to Tailscale `Remote` when leaving home, and re-upgrades quietly when returning to Wi-Fi.
- **Native Android App (`apps/android`):**
  - Hardware-accelerated bundled React UI with **Android Keystore (AES-256-GCM)** credential storage (`SecurePrefs.java`).
  - Strict TLS pinning on LAN (no unverified fallback for paired devices) and system-trusted Let's Encrypt TLS on `*.ts.net`.
  - Disk-cached WebP thumbnails, native **Open with app**, **Share** (in/out), **Save to gallery**, **Save to Downloads**, built-in QR scanner, speed test, and in-app APK updater over both LAN and Tailscale.
- **Windows Desktop App (`apps/windows-host`):**
  - Dedicated desktop window with tray icon and automatic host lifecycle management (excludes Tailscale CGNAT `100.64.0.0/10` from LAN binding).
  - Automatic background Tailscale `serve` sync and self-healing `--unattended` activation.
  - Optional **Start with Windows**, **Explorer Send to -> My phone**, and global clipboard-send hotkeys (`Alt+L`, `Alt+T`, `Ctrl+Shift+L`, `Ctrl+Shift+T`).
- **Organized Storage & Search:**
  - Automatic daily archive folders on disk, full-text search across messages and filenames, and 30-day recoverable Trash.

---

## Architecture

```mermaid
flowchart LR
    Phone["Android App (Keystore + Smart Route)"]
    Browser["Mobile / Desktop Browser (PWA)"]
    Caddy["Caddy HTTPS (:8443, Pinned TLS)"]
    TS["Tailscale Serve (:443, Private WireGuard)"]
    API["FastAPI Backend (127.0.0.1:18765)"]
    Sec["Security Layer (SHA-256 Tokens, DPAPI, HMAC, Rate Limits)"]
    DB["PostgreSQL (127.0.0.1:15432)"]
    Disk["Local Library & WebP Thumbnails"]
    Tray["Windows Host & Tray (.exe)"]

    Phone -->|"At home: Direct LAN (priority)"| Caddy
    Phone -->|"Away: Private *.ts.net"| TS
    Browser <-->|"HTTPS / WebSocket"| Caddy
    Tray <-->|"Localhost"| API
    Caddy -->|"X-Forwarded-* (127.0.0.1 only)"| API
    TS -->|"X-Forwarded-* (127.0.0.1 only)"| API
    API --> Sec
    Sec --> DB
    API <--> Disk
```

---

## Security & Privacy Guarantees

Local Connect is designed so **neither the public internet nor strangers on the same Wi-Fi network** can inspect your laptop, files, or pairing metadata:

- **Zero cloud storage & zero telemetry:** No external servers, no analytics, no accounts created with Local Connect. Optional Tailscale is strictly an encrypted peer-to-peer transport (`tailscale serve` — never public Funnel or router port forwarding).
- **Zero-leak `/health` & Host/Origin allow-list:** Unauthenticated `GET /health` returns only `{"status": "ready"}` with no origin URL or host details. API requests validate normalized `Host` and `Origin` headers dynamically against `lan_origin`, `remote_origin`, and `https://appassets.androidplatform.net`.
- **Authenticated route probes:** `GET /api/route/probe` requires a valid session and returns an HMAC-SHA256 proof tied to the host's secret and server ID. Unauthenticated callers get `401`.
- **Strict TLS everywhere:** Paired Android devices enforce SHA-256 certificate pinning on LAN (zero unverified SSL fallback) and standard system CA verification for Let's Encrypt `*.ts.net` certificates. HTTPS responses include `Strict-Transport-Security`.
- **No plaintext secrets stored:**
  - Android stores the permanent device Bearer token and discovery HMAC key encrypted in **Android Keystore (AES-256-GCM)**.
  - PostgreSQL stores **only** SHA-256 token hashes (`sessions.token_hash`) — never raw cookies or Bearer tokens.
  - Windows protects the host discovery secret with **Windows DPAPI**.
- **Protected LAN discovery (`LT2:`):** UDP discovery uses HMAC-SHA256 challenge-response with 16-byte random nonces and per-IP rate limiting. Legacy plaintext probes and malformed packets are silently dropped.
- **Locked-down certificate & pairing bootstrap:** `GET /api/certificate` requires either an authenticated session or a valid pairing-token HMAC proof (`?p=`). `/api/owner` and `/api/pairings/redeem` are protected by DB-backed rate limiting (`429`).
- **No tokens in WebSocket URLs:** Android authenticates `/api/events` via a first JSON frame (`{"auth": "..."}`) rather than query strings.
- **CSRF & proxy hardening:** Cookie-based mutations require an allowed `Origin`; missing `Origin` is accepted only with an explicit `Authorization: Bearer` header. `uvicorn` trusts `X-Forwarded-*` headers strictly from `127.0.0.1`, and Windows certificate trust management is blocked on remote Tailscale routes.
- **Instant revocation & safe re-pairing:** Revoking a phone immediately deletes all cookie and Bearer sessions and closes its live WebSockets (`1008`). When re-pairing your sole phone after revoking the old one, chat and image history automatically carries forward — while concurrently active phones remain strictly isolated.
- **Git hygiene:** Keystores (`*.jks`), runtime databases, `.env` files, and local caches are excluded via `.gitignore` and never committed.

---

## Building from Source

### Prerequisites (Windows)
- Node.js (for building the web UI)
- Python 3.13 and `uv`
- Android SDK (`build-tools 35.0.0`, `platforms/android-35`) and JDK 17 *(only needed if rebuilding the APK)*

### Setup & Builds
Every build script automatically publishes the updated binary to [`releases/`](./releases):

```powershell
# Initial setup (pass -InstallTailscale to also install Tailscale via winget)
powershell -ExecutionPolicy Bypass -File .\scripts\Setup.ps1

# Build React web app
npm.cmd --prefix apps/web run build

# Build Android APK -> publishes to releases/Local-Connect.apk
powershell -ExecutionPolicy Bypass -File .\apps\android\build-apk.ps1

# Build Windows EXE -> publishes to releases/Local-Connect.exe and Local Connect.exe
powershell -ExecutionPolicy Bypass -File .\scripts\Build-Exe.ps1

# Run server, security, and UI test suite
$env:PYTHONPATH = "$PWD\apps\server\src"
apps\server\.venv\Scripts\pytest.exe tests\server -v
```

---

## Project Layout

- `releases/` — Latest prebuilt installers (`Local-Connect.apk` and `Local-Connect.exe`).
- `apps/web/` — React 19 + TypeScript + Vite + TanStack Virtual + Framer Motion UI.
- `apps/android/` — Native Java Android WebView host, `SecurePrefs` (Keystore), `NativeHost` (Smart Route & pinned TLS), `TransferService`, `UploadRetryJob`, `ContentProvider` bridge, and `build-apk.ps1`.
- `apps/server/` — FastAPI server, PostgreSQL migrations (`001`–`006`), `security.py`, `tailscale.py`, `routes.py`, `discovery.py`, resumable chunk transfer engine, and WebP thumbnail generator.
- `apps/windows-host/` — Windows launcher, desktop window/tray wrapper, Explorer/hotkey integration, and PyInstaller build.
- `scripts/` — Setup, trust certificate, icon generation, and `.exe` build scripts.
- `tests/` — Server/security/DB/UI `pytest` suite (`tests/server`) and E2E Playwright smoke test (`tests/e2e/smoke.py`).
- `docs/` — [Pairing and recovery](./docs/pairing.md) and [Development](./docs/development.md).

> Note: Internal package/service identifiers (such as `com.localtransfer.app` and the local database name) are intentionally preserved so existing paired devices upgrade cleanly without losing chat history or pairing state.
