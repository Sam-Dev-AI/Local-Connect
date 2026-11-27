# Local Transfer

A private chat and file library for a Windows laptop and Android Chrome on the same network. Open it on either device to send messages and original files in both directions.

## Windows setup

1. Install Node.js, uv, and Python 3.13, then open PowerShell in the repo.
2. Run `powershell -ExecutionPolicy Bypass -File .\scripts\Setup.ps1`. Setup verifies the PostgreSQL and Caddy downloads, creates the Python environment, and builds the React app.
3. On the first run, open [Start Local Transfer.cmd](./Start%20Local%20Transfer.cmd) and choose where to put your library. The launcher starts the host and prints the HTTPS address. If Chrome reports an untrusted certificate, close that tab, run `powershell -ExecutionPolicy Bypass -File .\scripts\Trust-Host.ps1`, and open the launcher again.
4. In **Connection**, download the Android trust certificate. Follow [Pairing and recovery](./docs/pairing.md) to install it and scan the QR code from your phone.
5. Open the launcher whenever you want to start or reopen Local Transfer. To stop hosting, run `& '.\Start Local Transfer.cmd' --stop` from PowerShell.

Windows setup downloads dependencies from the internet once. Normal use stays on the LAN. Keep the laptop awake while you use the app on your phone.

## Working with files

- **Download to app** puts the original in the app's private storage. Android also caches new attachments while the app is open over Wi-Fi, up to a 2 GB app budget.
- **Keep offline** protects an app copy from the app's normal cache eviction. Clearing the browser's site data also clears offline copies.
- **Save as…** exports a separate file to a folder using a picker where supported, or to browser Downloads. **Copy file** on the host lets you paste into Windows Explorer.
- **Free device space** removes a cached copy. **Move to Trash** removes the item from the library views on all paired devices after sync. The host keeps it for 30 days. Exported copies are independent.

## Project layout

- `apps/web` contains the React PWA, chat, connections, transfers, and library.
- `apps/server` contains the FastAPI API, PostgreSQL migrations, and media services.
- `apps/windows-host` contains the Windows process launcher.
- `tests/e2e` holds the browser smoke test. Run it against an isolated test instance as described in [development](./docs/development.md).

Data and certificates live outside Git. See [Pairing and recovery](./docs/pairing.md) for backups and firewall setup.
