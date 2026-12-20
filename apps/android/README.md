# Local Transfer Android App

Web-based Android app (PWA) living alongside `apps/web`, `apps/server`, and `apps/windows-host`.

## Publish an APK update

Run `powershell -ExecutionPolicy Bypass -File apps/android/build-apk.ps1` from the repository root. The script builds the web bundle, signs the APK, increments the published Android build number, and replaces `apps/android/apk/local-transfer.apk`. Use `-VersionName 1.2.2` to set the displayed release name. Keep the existing signing key so Android can install updates over the current app.

Install the updater-enabled APK once and restart the Windows host once. From then on, the host reads the current APK from disk on every check. The Android app checks while open, and the download icon next to the QR scanner opens the Android installer when a newer version is available.

## Folder structure

- `assets/` — Current Local Transfer app icons (`icon.svg`, `icon-192.png`, `icon-512.png`) and `app.webmanifest`.
- `src/installPrompt.ts` — Captures `beforeinstallprompt` for one-tap Android installation on first QR scan.
- `src/fastConnect.ts` — Tight-timeout LAN probing and host origin persistence for millisecond reconnects and instant offline UI fallback.
- `src/androidStorage.ts` — Default `Local Transfer Library` folder initialization (`Media/` and `Messages/`) after granting file access on Android.
- `index.ts` — Shared entry exports consumed by `apps/web`.
