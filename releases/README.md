# Local Connect Releases

This folder holds the latest built installers for **Local Connect** so you can download and install directly from GitHub without building from source.

| Platform | File | How to Install |
| --- | --- | --- |
| **Android** | `Local-Connect.apk` | Download to your Android phone, open it, and allow installing from unknown sources if prompted. |
| **Windows** | `Local-Connect.exe` | Download and run on your Windows PC. (The Windows app connects to the local host environment set up by `scripts/Setup.ps1`.) |

## Automatic Updates on Build

Every time you run the build scripts, the latest binaries are automatically copied here:

- Android APK: `powershell -ExecutionPolicy Bypass -File .\apps\android\build-apk.ps1` -> updates `releases/Local-Connect.apk` (and `apps/android/apk/local-transfer.apk` for in-app phone updates).
- Windows EXE: `powershell -ExecutionPolicy Bypass -File .\scripts\Build-Exe.ps1` -> updates `releases/Local-Connect.exe`.
