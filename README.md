# Local Connect

**Local Connect** is a private, LAN-only chat and file transfer app for your Windows PC and Android phone. It gives you the speed and simplicity of a familiar messaging thread directly over your local Wi-Fi — with no cloud servers, no accounts, no file-size compression, and no internet required after setup.

---

## Downloads (Prebuilt Releases)

Prebuilt installers for the latest version live in the [`releases/`](./releases) folder so you can locate and install them directly from GitHub:

- **Android App:** [`releases/Local-Connect.apk`](./releases/Local-Connect.apk)
- **Windows Desktop App:** [`releases/Local-Connect.exe`](./releases/Local-Connect.exe)

Both build scripts automatically publish every new build into [`releases/`](./releases). See [`releases/README.md`](./releases/README.md) for details.

---

## The Problem It Solves

Moving a photo, a 2 GB screen recording, a PDF, a build artifact, or a quick link between your phone and your laptop should be effortless. Instead, most people resort to frustrating workarounds:

- **Cloud messaging to yourself** (WhatsApp self-chat, Telegram Saved Messages, email drafts): uploads your data to remote servers, compresses photos/videos, enforces size limits, and wastes internet bandwidth just to move a file across your desk.
- **USB cables:** slow to plug in, finicky MTP drivers on Windows, no chat history or search, and no link/text handoff.
- **Public transfer websites:** require internet access, expire links, show ads, and raise privacy concerns for sensitive documents or personal media.
- **Disjointed file managers:** no chronological thread, no captions, no delivery confirmation, and no organized archive.

**Local Connect** replaces all of those with a single, fast, private chat between your own devices on your local network.

---

## Inspired by WhatsApp (Familiar UX, Zero Cloud)

Local Connect borrows the proven, intuitive interaction patterns of **WhatsApp**, engineered specifically for local-network PC-to-phone communication:

| WhatsApp Concept | How Local Connect Implements It |
| --- | --- |
| **Chronological Chat Thread** | Messages, links, photos, videos, and documents live together in one scrollable, virtualized timeline grouped by date. |
| **Clock -> Single Tick -> Double Tick** | A **clock icon** means the item is queued on your device waiting to upload (even while offline or disconnected from your PC). A **single tick** means it is safely uploaded and stored on the laptop. **Double ticks** mean the receiving device acknowledged it. |
| **In-Chat Offline Queueing** | Send text or large files anytime — even when your laptop is asleep or off Wi-Fi. Outgoing items go straight into the chat thread (never cluttering a bar above the input box) with a clock icon, and upload automatically in the background as soon as the PC reconnects. |
| **Grouped Media Batches** | Selecting multiple photos or files sends them as a clean, expandable batch card with one-tap **Save all**. |
| **Rich Media Previews & Stability** | Photos render in their true aspect ratio with disk-cached WebP thumbnails, zero-blink decode tracking, and proactive 80-message bucket prefetching so scrolling stays smooth without jumping or flashing. |
| **Multiple Chats (`Temp` + Custom)** | Just like ChatGPT or Google Gemini, keep **Temp** pinned as your default daily thread (nothing is automatically deleted) and create as many custom chats as you want (e.g., **Private**, **Documents**, **Work**) to keep files and messages neatly sorted across devices. |
| **Long-Press / Context Menus** | Copy text, edit captions, select multiple items, share out to other apps, open PDFs natively, save to gallery, keep offline, reveal in Windows Explorer, or move to Trash. |
| **Search & Organized Library** | Full-text chat search, filterable media/document library, automatic daily archive folders, and a 30-day recoverable Trash. |
| **Native Share Sheet** | Share files, links, or text directly from Android Gallery/Files into Local Connect, or share received items straight out to other apps. |

---

## Features

- **Full-Speed Local Transfers:** Parallel chunked, resumable uploads (up to **10 GiB** per file) with SHA-256 integrity checks and a fast direct path for files under 8 MiB.
- **Offline-First & Background Uploads:** Queues both text messages and large files locally while disconnected. On Android, a foreground `TransferService` paired with `JobScheduler` automatically resumes uploads when Wi-Fi/network returns.
- **Native Android App (`apps/android`):**
  - Bundled React UI inside a hardware-accelerated Android WebView with pinned TLS verification and automatic UDP LAN discovery.
  - Persistent disk-cached WebP thumbnails with instant offline preview routes and LRU cache trimming.
  - Native **Open with app**, **Share** (in and out), **Save to gallery**, and **Save to Downloads** (`Pictures/Local Connect`, `Movies/Local Connect`, `Downloads/Local Connect`).
  - Built-in QR scanner, live connection status dot (green = online, yellow = offline), LAN speed test, and in-app APK updater.
- **Windows Desktop App (`apps/windows-host`):**
  - Dedicated desktop window with system tray icon and automatic host lifecycle management.
  - Optional **Start with Windows**, **Explorer Send to -> My phone** right-click integration, and global clipboard-send hotkeys (`Alt+L`, `Alt+T`, `Ctrl+Shift+L`, `Ctrl+Shift+T`).
  - Automatic certificate trust helper and multi-phone targeting.
- **Mobile Performance Optimizations:**
  - Memoized virtualized chat rows with CSS layout containment and pixel-aligned aspect-ratio reservation.
  - Shared batched IndexedDB cache status index and memoized database handles (eliminating per-message polling timers and duplicate DB opens).
  - In-memory LRU preview URL cache and hardware-composited scrolling.
- **Organized Storage & Safety:**
  - Organizes media and daily transcripts automatically on disk.
  - Full-text search across messages and filenames.
  - 30-day Trash before permanent deletion.

---

## Use Cases

- **Developers & Students:** Send APK builds, screenshots, error logs, lecture PDFs, and terminal snippets between PC and phone in seconds without touching Slack, Discord, or email.
- **Photographers & Creators:** Transfer uncompressed RAW/JPEG photos and large 4K video clips straight from phone camera roll to Windows Explorer with zero quality loss.
- **Privacy-Conscious Users:** Keep sensitive scans, IDs, financial documents, and personal notes strictly on your home hardware and LAN.
- **Offline or Restricted Networks:** Works smoothly on isolated Wi-Fi routers, travel hotspots, or offices where cloud drives are slow or blocked.
- **Daily Handoffs:** Paste links, copy OTPs/notes, and right-click any file on Windows (`Send to -> My phone`) for instant delivery.

---

## Architecture

```mermaid
flowchart LR
    Phone["Android App (WebView + Native Bridge)"]
    Browser["Mobile / Desktop Browser (PWA)"]
    Caddy["Caddy HTTPS (:8443) + Cert Pinning"]
    API["FastAPI Backend (:18765)"]
    DB["PostgreSQL (:15432)"]
    Disk["Local Library & WebP Thumbnails"]
    Tray["Windows Host & Tray (.exe)"]

    Phone <-->|"HTTPS / WebSocket / UDP Discovery"| Caddy
    Browser <-->|"HTTPS / WebSocket"| Caddy
    Tray <-->|"Localhost"| API
    Caddy <--> API
    API <--> DB
    API <--> Disk
```

---

## Quick Start

### 1. Prerequisites (Windows)
- Node.js (for building the web UI)
- Python 3.13 and `uv`
- Android SDK (`build-tools 35.0.0`, `platforms/android-35`) and JDK 17 *(only needed if rebuilding the APK from source)*

### 2. Setup
Run in PowerShell from the repository root:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\Setup.ps1
```

### 3. Launch on Windows
Run [`releases/Local-Connect.exe`](./releases/Local-Connect.exe) (or [`Start Local Transfer.cmd`](./Start%20Local%20Transfer.cmd)).
If Windows displays a certificate warning on first use, run [`Trust Local Transfer.cmd`](./Trust%20Local%20Transfer.cmd).

### 4. Connect Your Android Phone
1. Download and install [`releases/Local-Connect.apk`](./releases/Local-Connect.apk) on your Android phone (make sure both devices are on the same Wi-Fi).
2. Open **Connection** on your Windows PC to display the QR code.
3. Open **Local Connect** on Android, tap **Scan QR code**, and scan it.

---

## Building from Source

Every build automatically updates the matching installer in [`releases/`](./releases):

```powershell
# Build React web app
npm.cmd --prefix apps/web run build

# Build Android APK -> publishes to releases/Local-Connect.apk
powershell -ExecutionPolicy Bypass -File .\apps\android\build-apk.ps1

# Build Windows EXE -> publishes to releases/Local-Connect.exe
powershell -ExecutionPolicy Bypass -File .\scripts\Build-Exe.ps1
```

---

## Project Layout

- `releases/` — Latest prebuilt installers (`Local-Connect.apk` and `Local-Connect.exe`) for direct GitHub downloads.
- `apps/web/` — React 19 + TypeScript + Vite + TanStack Virtual + Framer Motion UI.
- `apps/android/` — Native Java Android WebView host, `TransferService`, `UploadRetryJob`, `ContentProvider` sharing/opening bridge, and `build-apk.ps1`.
- `apps/server/` — FastAPI server, PostgreSQL migrations, resumable parallel chunk transfer engine, and WebP thumbnail generator.
- `apps/windows-host/` — Windows launcher, desktop window/tray wrapper, Explorer/hotkey integration, and PyInstaller build.
- `scripts/` — Setup, trust certificate, icon generation, and `.exe` build scripts.
- `tests/` — Server/DB/UI `pytest` suite (`tests/server`) and E2E Playwright smoke test (`tests/e2e/smoke.py`).
- `docs/` — [Pairing and recovery](./docs/pairing.md) and [Development](./docs/development.md).

---

## Security & Privacy Notes

- All traffic between paired devices stays on your private local network over HTTPS with certificate pinning on Android.
- No analytics, telemetry, third-party cloud storage, or external accounts.
- Signing keystores (`*.jks`), runtime databases, `.env` files, and local build caches are excluded via `.gitignore` and never committed to git.

> Note: Internal package/service identifiers (such as `com.localtransfer.app` and the local database name) are intentionally preserved so existing paired devices upgrade cleanly without losing chat history or pairing state.
