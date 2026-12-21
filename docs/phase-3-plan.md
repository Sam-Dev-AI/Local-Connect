# Phase 3 Implementation Plan: Unified PC Control & Mode 1 (Quick Explore)

## 1. Execution Status & Handoff Boundary

- **Current status:** Backend, database migration, dependencies, and automated server tests are implemented first.
- **Not modified yet:** `apps/web/` and `apps/android/` remain untouched until you review all Phase 3 backend tests and approve starting the frontend.
- **Scope lock:** Mode 1 (**Quick Explore**) explicitly includes **NO PowerShell, cmd, or terminal execution endpoint**. Only File Explorer, App Launcher & Window Manager, System & Power Controls, and HTTP Range Audio/Video Streaming are exposed.
- **Next phase boundary:** Mode 2 (**Live Screen**, WebRTC H.264 via `aiortc`) is deferred to Phase 4 (`POST /api/pc/sessions/connect` with `mode="live_screen"` returns `501` until Phase 4).

---

## 2. Backend Architecture & Full API Contract

### Database Schema (`apps/server/migrations/007_pc_control.sql`)
Additive, idempotent migration run automatically on server boot:
- `devices.pc_control_pin_hash` (`text`, nullable) — optional per-device scrypt PIN hash override.
- `sessions.pc_pin_unlocked_until` (`timestamptz`, nullable) — tracks 12-hour PIN unlock window per session.
- `pc_control_settings` (singleton row `id = true`) — host toggles (`enabled_files`, `enabled_apps`, `enabled_power`, `enabled_media_stream`, `enabled_live_screen`, `enabled_screen_audio`), `allowed_drives` (`jsonb` array; empty = all local drives), `require_mobile_pin`, `pin_hash` (scrypt).
- `pinned_apps` — allow-listed pinned `.exe` / `.lnk` launchers (`id`, `name`, `exe_path`, `args`, `sort_order`, `created_at`).
- `pc_control_audit` — append-only action log (`device_id`, `route`, `action`, `target`, `ok`, `detail`, `created_at`).
- `pc_control_sessions` — active remote control session registry (`mode`, `route`, `connected_at`, `last_seen_at`, `ended_at`).
- `pc_stream_tickets` — SHA-256-hashed, single-file, 30-minute media stream tickets bound to device + session token hash.

### Security & Guardrails
- **Authentication:** Every `/api/pc/*` endpoint accepts valid `Authorization: Bearer <token>` or `lt_session` cookie (via `pairing.session_details()`). Unauthenticated callers receive `401`.
- **Owner-only administration:** `/api/pc/settings` (GET/PUT), `/api/pc/pin/set`, `/api/pc/audit`, `/api/pc/sessions`, `/api/pc/sessions/disconnect-all`, and custom `exe_path` pinning require `is_owner=true` (`403` otherwise).
- **Feature toggles:** Disabling `enabled_files`, `enabled_apps`, `enabled_power`, or `enabled_media_stream` immediately blocks matching endpoints with `403`.
- **Mobile PIN gate:** When `require_mobile_pin=true`, non-owner devices receive `423 Locked` until they unlock via `POST /api/pc/pin/verify` (scrypt `N=16384, r=8, p=1`, constant-time compare, DB rate limit: 6 attempts/60s, 300s lockout). Changing the PIN, calling `disconnect-all`, or revoking the device clears unlock state immediately.
- **No PowerShell / shell execution:**
  - `BLOCKED_SHELL_NAMES` rejects `powershell.exe`, `pwsh.exe`, `cmd.exe`, `wt.exe`, `conhost.exe`, `wscript.exe`, `cscript.exe`, `mshta.exe`, `bash.exe`, `wsl.exe`, `wslhost.exe`, `sh.exe`.
  - Pure-Python MS-SHLLINK `.lnk` parser inspects shortcut targets before cataloging and launching without spawning any subprocess.
  - `subprocess.Popen` always uses `shell=False`.
  - `fs/open` rejects executable and script extensions (`BLOCKED_OPEN_EXTENSIONS`).
- **Path & drive sandboxing:**
  - Rejects empty paths, NUL bytes, UNC (`\\server\share`), device prefixes (`\\?\`, `\\.\`), drive-relative paths (`C:foo`), and any `..` segment (`400`).
  - Resolves symlinks and junctions via `os.path.realpath` and strictly enforces containment inside `allowed_drives` (`403`).
  - `DELETE /api/pc/fs/item` moves items to the Windows Recycle Bin (`SHFileOperationW` with `FOF_ALLOWUNDO`); never silently permanently deletes. Drive roots cannot be renamed, moved, copied, or deleted.
- **Stream ticket isolation:** `<video>` / `<audio>` elements use short-lived single-file stream tickets (`?ticket=...`) stored only as SHA-256 hashes in `pc_stream_tickets`, so the primary device Bearer token never appears in URLs. Passing a different `path` parameter alongside a ticket is ignored.
- **Revocation & kill switch:** `DELETE /api/devices/{device_id}` and `POST /api/pc/sessions/disconnect-all` immediately end active `pc_control_sessions` and delete associated `pc_stream_tickets`.

### API Endpoint Reference

#### Status, Settings, PIN, Audit & Sessions
| Method | Path | Access | Purpose |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/pc/status` | Auth (no PIN) | Host capabilities, feature flags, PIN unlock state, active session, ffmpeg availability, mode readiness |
| `GET` | `/api/pc/settings` | Owner | Read host PC Control settings (`pin_hash` stripped, exposes `has_pin`) |
| `PUT` | `/api/pc/settings` | Owner | Update feature toggles, normalized `allowed_drives`, and `require_mobile_pin` |
| `POST` | `/api/pc/pin/set` | Owner | Set or clear scrypt-hashed PC Control PIN and re-lock non-owner sessions |
| `POST` | `/api/pc/pin/verify` | Auth | Verify PIN (rate-limited) and unlock caller session for 12 hours |
| `GET` | `/api/pc/audit` | Owner | Recent audit log entries joined with device name |
| `GET` | `/api/pc/sessions` | Owner | Active PC Control sessions (expires stale after 5 min) |
| `POST` | `/api/pc/sessions/connect` | Auth + PIN | Connect a `quick_explore` session (`live_screen` returns `501` until Phase 4) |
| `POST` | `/api/pc/sessions/heartbeat` | Auth + PIN | Keep session alive and update active route (`410` if ended) |
| `POST` | `/api/pc/sessions/disconnect` | Auth (no PIN) | End caller session(s) and revoke caller stream tickets |
| `POST` | `/api/pc/sessions/disconnect-all` | Owner | Kill switch: end all sessions, delete all tickets, re-lock mobile PINs, notify WS listeners |

#### File Explorer (`enabled_files`)
| Method | Path | Purpose |
| :--- | :--- | :--- |
| `GET` | `/api/pc/fs/drives` | Drives with label/free/total bytes + existing quick-access folders allowed by host |
| `GET` | `/api/pc/fs/list` | Folder listing with breadcrumbs, parent, sort (`name`/`size`/`mtime`/`type`), `asc`/`desc`, `show_hidden` |
| `GET` | `/api/pc/fs/search` | Bounded BFS recursive search (5s timeout, depth cap, symlink skip) |
| `POST` | `/api/pc/fs/mkdir` | Create folder with Windows filename validation |
| `POST` | `/api/pc/fs/rename` | Rename file or folder (blocks drive roots, reserved names) |
| `POST` | `/api/pc/fs/move` | Move file or folder with conflict mode (`rename`/`skip`/`overwrite`) |
| `POST` | `/api/pc/fs/copy` | Copy file or folder with conflict mode (`rename`/`skip`/`overwrite`) |
| `DELETE` | `/api/pc/fs/item` | Move item to Windows Recycle Bin |
| `GET`, `HEAD` | `/api/pc/fs/download` | Download/inline file with ETag and `Accept-Ranges: bytes` |
| `PUT` | `/api/pc/fs/upload` | Streaming chunk upload into folder with atomic finalize and SHA-256 |
| `POST` | `/api/pc/fs/send-to-chat` | Copy laptop file into Local Connect chat library and notify clients |
| `GET` | `/api/pc/fs/preview` | WebP thumbnail for photos, UTF-8 text preview (up to 256 KB), PDF raw/meta, media meta |
| `POST` | `/api/pc/fs/open` | Open safe non-executable file or folder on laptop via `os.startfile` |

#### App Launcher & Window Manager (`enabled_apps`)
| Method | Path | Purpose |
| :--- | :--- | :--- |
| `GET` | `/api/pc/apps/catalog` | Filtered Start Menu `.lnk` catalog (cached 60s, searchable, refreshable) |
| `GET` | `/api/pc/apps/icon` | PNG icon extracted from `.exe` / `.lnk` via Win32 `SHGetFileInfoW` |
| `GET` | `/api/pc/apps/pinned` | List pinned apps ordered by `sort_order`, `name` |
| `POST` | `/api/pc/apps/pinned` | Pin by `catalog_id` (auth) or custom validated `exe_path` (owner only) |
| `DELETE` | `/api/pc/apps/pinned/{app_id}` | Remove pinned app |
| `POST` | `/api/pc/apps/launch` | Launch ONLY by allow-listed `catalog_id` or `pinned_id` |
| `GET` | `/api/pc/apps/running` | Visible top-level desktop windows (title, process, PID, memory, state) |
| `POST` | `/api/pc/apps/window` | `focus`, `minimize`, `maximize`, `restore`, `close`, or `kill` (`confirm=true`, protects server/system PIDs) |

#### System & Power Controls (`enabled_power` for mutations)
| Method | Path | Purpose |
| :--- | :--- | :--- |
| `GET` | `/api/pc/system/status` | CPU, RAM, disks, battery, uptime, volume, brightness, active route |
| `POST` | `/api/pc/system/volume` | Set volume (0-100), mute, or toggle mute via `pycaw` |
| `POST` | `/api/pc/system/media-key` | Send `play_pause`, `next`, `prev`, `stop`, `volume_up`, `volume_down`, `mute` via Win32 `SendInput` |
| `POST` | `/api/pc/system/brightness` | Set monitor brightness (0-100) via WMI (gracefully reports unsupported) |
| `POST` | `/api/pc/system/power` | `lock`, `sleep`, `restart`, `shutdown` (rate-limited; `restart`/`shutdown` require `confirm=true`) |

#### HTTP Range Media Streaming (`enabled_media_stream`)
| Method | Path | Purpose |
| :--- | :--- | :--- |
| `POST` | `/api/pc/stream/ticket` | Issue single-file 30-minute ticket (stored hashed as SHA-256) |
| `GET` | `/api/pc/stream/playlist` | Sibling audio/video files in same folder + `current_index` |
| `GET`, `HEAD` | `/api/pc/stream` | Direct `206 Partial Content` / `416` HTTP Range streaming for native formats; optional `ffmpeg` transcode (`720p`, `480p`, `audio-low`, `.mkv`/`.avi`) returning `415` when `ffmpeg` is absent |

---

## 3. Frontend & Mobile UI Plan (Next Step After Test Review)

The UI will strictly reuse Local Connect's classic warm-stone and forest-green design language (`#f7f6f1` canvas, `#fefdfa` surface, `#e3e2d8` hairline borders, `#285740` forest green accent, `DM Sans`, Lucide outline icons, **zero emojis**, Framer Motion spring transitions respecting `reducedMotion="user"`).

### Navigation Entry
- Add **PC Control** (`MonitorSmartphone` icon) to the top-level navigation in `apps/web/src/main.tsx` alongside `Chat`, `Connection`, `Library`, and `Trash`.
- Keep total mobile bottom navigation concise (`<= 5` items) with clear icon + text labels and `>= 44x44px` tap targets.

### Screen A: Mode Selector Hub (`PcControlHub.tsx`)
- **Purpose:** One unified entry screen to pick a connection mode and tap **Connect**.
- **Header Strip:** Live Smart Route indicator (`LAN` or `Remote` with RTT in ms), Re-check Route button, and mini laptop readout (`hostname`, CPU %, RAM %, Battery %) when reachable.
- **Mode Cards (classic bordered cards, crisp visual hierarchy, no neon gradients):**
  1. **Quick Explore** — *Files, Apps, System & Media Streaming (No Screen Stream). Ultra-fast on mobile data.*
  2. **Live Screen** — *Built-in WebRTC H.264 Remote Desktop (Coming in Phase 4).* Visually selectable status badge; connect button informs user cleanly until Phase 4 lands.
- **Primary Action:** Single prominent forest-green **Connect** CTA (sticky at bottom in portrait; aligned inline below cards in landscape).
- **PIN Unlock Modal:** Automatically shown when `require_mobile_pin=true` and `pin_unlocked=false` (numeric/text keypad-friendly input, inline error and lockout countdown on `429`).
- **Orientation Support:**
  - *Portrait:* Stacked vertical mode cards with comfortable 16px side gutters and sticky bottom CTA.
  - *Landscape:* Compact header strip + two-column side-by-side mode cards so the entire selector and **Connect** CTA fit above the fold without scrolling.

### Screen B: Mode 1 — Quick Explore (`QuickExplore.tsx`)
Mobile-native layout adapting cleanly between **portrait** and **landscape** (no horizontal overflow, safe-area inset aware, `100dvh`):
- **Portrait Layout:** Compact top app bar (Back/Disconnect, current section title, Route pill) + scrolling content + bottom tab bar (`Files`, `Apps`, `System`) + slide-up **Action Sheet** for file operations.
- **Landscape Layout:** Left **Navigation Rail (`68px`)** (`Files`, `Apps`, `System`, `Disconnect`) + **Master-Detail Split View** in File Explorer (left scrollable folder/file list, right preview/inspector pane with quick actions) + wider multi-column Apps grid.

#### Files Tab (Mobile-Native Explorer)
- Drive chips (`C:\`, `D:\`) + quick-access chips (`Desktop`, `Downloads`, `Documents`, `Pictures`, `Videos`, `Music`).
- Tappable horizontal breadcrumb path bar with back button.
- Search bar (recursive `/api/pc/fs/search`), sort menu (`Name`, `Size`, `Modified`, `Type`, asc/desc), List/Grid toggle, Show Hidden toggle.
- Tap folder to enter, tap photo/text/PDF to preview inline, tap audio/video to open `MobileMediaPlayer`.
- Per-item Action Sheet: `Preview / Stream`, `Download`, `Send to Chat`, `Open on PC`, `Rename`, `Move`, `Copy`, `Move to Recycle Bin` (behind `ConfirmDialog`).
- Floating action buttons / header actions for **New Folder** and **Upload to Folder** (progress bar via streaming PUT).

#### Apps Tab (Launcher & Window Switcher)
- **Pinned Apps** grid with large touch targets and real extracted icons (`/api/pc/apps/icon`).
- **All Apps** searchable catalog with one-tap Launch and Pin/Unpin.
- **Running Windows** list showing window title, process name, RAM usage, focused/minimized state, and actions (`Focus`, `Minimize`, `Maximize`, `Close`, `Force Close` behind `ConfirmDialog`).

#### System Tab (Telemetry & Power Controls)
- Live cards for CPU, RAM, Disk usage, Battery status/charging, and Uptime (auto-refresh while active, pause when backgrounded).
- Master Volume slider + Mute toggle (shows unavailable note gracefully when unsupported).
- Media Playback controls (`Prev`, `Play / Pause`, `Next`, `Stop`).
- Monitor Brightness slider (hidden/disabled gracefully on unsupported external displays).
- Power Actions row: `Lock` and `Sleep` (single confirm), `Restart` and `Shutdown` (explicit danger `ConfirmDialog`).

### Screen C: Embedded Media Player (`MobileMediaPlayer.tsx`)
- Full-screen or docked mini-player launched directly from Quick Explore -> Files.
- Uses single-file stream ticket (`/api/pc/stream?ticket=...`) for instant start and timeline scrubbing.
- Quality selector: `Original`, `720p`, `480p`, `Audio Saver` (shows clear hint if `ffmpeg` is not installed).
- Playback speed (`0.75x` - `2x`), skip `-10s` / `+10s`, Prev/Next from `/api/pc/stream/playlist`, Picture-in-Picture (where supported).
- Background audio support with browser **MediaSession API** (lock screen and notification playback controls).
- Landscape mode expands video edge-to-edge with auto-hiding translucent transport overlay.

### Screen D: Desktop Owner Console (`PcControlHostSettings.tsx`)
Shown to `is_owner=true` inside the PC Control section on Windows:
- Toggle switches for Files, Apps, Power, Media Stream, Live Screen, Screen Audio, Require Mobile PIN.
- Allowed Drives / Folders editor.
- Mobile PIN setup / change / clear form.
- Pinned Apps manager (add custom `.exe`/`.lnk`, remove).
- Active Remote Sessions list with device name, mode, route, connected time, and instant **Disconnect All** kill switch.
- Recent Audit Log table with action status and timestamp.

### Android Native Proxy Update (`apps/android/native/src/com/localtransfer/app/MainActivity.java`)
- Extend `shouldInterceptRequest` so requests to `/api/pc/stream` and `/api/pc/fs/preview` (over pinned LAN TLS) forward the incoming `Range` header and pass back `206 Partial Content`, `Content-Range`, `Accept-Ranges`, `Content-Length`, and `ETag` cleanly inside Android WebView.
- Verify `android:configChanges="orientation|screenSize|keyboardHidden"` (already present in `AndroidManifest.xml`) rotates smoothly without reloading the active explorer path or interrupting media playback.

---

## 4. Verification Matrix

| Layer | Suite / Check | What It Verifies |
| :--- | :--- | :--- |
| Server Security & Phase 3 API | `tests/server/test_pc_control.py` | No shell endpoints, auth/owner guards, feature toggles, PIN scrypt + rate limit + relock, sessions/disconnect-all/device revocation, path sandboxing/traversal/UNC/symlink escape, CRUD/upload/download/preview/open/send-to-chat, `.lnk` parser + catalog + pinning + launch + window actions, system/volume/media/brightness/power + audit, HTTP Range `200`/`206`/`416`/HEAD/tickets/playlist/transcode |
| Existing Server Regression | `tests/server/` | All Phase 1, Phase 2, chat, media, and Windows queue tests remain green |
| Frontend Build (after approval) | `cd apps/web; npm run build` | TypeScript compilation and Vite bundle build |
| Android APK (after approval) | `apps/android/build-apk.ps1` | Range header proxying and orientation handling on real device |
| Manual QA (after frontend) | Phone on Wi-Fi + 4G/5G | Portrait/landscape switching, Explorer navigation, file upload/recycle bin, app launch, lock/volume, instant MP4/MP3 scrubbing |
