# Development

The Windows launcher starts a dedicated PostgreSQL cluster on loopback port 15432, FastAPI on loopback port 18765, and Caddy HTTPS on port 8443 of the chosen interface. The React build is served by FastAPI. The launcher starts separate processes and stops them with its `--stop` flag.

History uses timestamp and ID keyset pagination. A separate sequence orders library changes, and the WebSocket gives clients a prompt to fetch the changes they missed. PostgreSQL holds sessions, metadata, and search indexes. The original and thumbnail data live in the library directory. The server streams originals over authenticated HTTP. IndexedDB retains recent chat metadata, and OPFS holds offline attachments. For phones, automatic downloads are limited to the initial recent history and incoming changes, with direct downloads for older files.

After running setup, build the frontend on changes with `npm.cmd --prefix apps/web run build`. From the repo root, run the smoke test with an isolated host on your LAN address. Stop any other Local Transfer instance first because the ports are fixed.

```powershell
$runtime = Join-Path $env:LOCALAPPDATA 'LocalTransfer/smoke-v1'
$python = 'apps/server/.venv/Scripts/python.exe'
$started = & $python apps/windows-host/host.py --runtime $runtime --library "$runtime/library" --no-browser
if ($LASTEXITCODE -ne 0) { throw 'The smoke-test host did not start.' }
$origin = ($started | Select-String '^Local Connect is running at (https://.+)$').Matches[0].Groups[1].Value
try { & $python tests/e2e/smoke.py --runtime $runtime --origin $origin }
finally { & $python apps/windows-host/host.py --runtime $runtime --stop }
```

The test opens the desktop-generated pairing URL in a separate Chrome profile with a Pixel viewport. It checks the test host's HTTPS certificate separately. A physical phone is required to validate Android certificate onboarding, camera scanning, and Wi-Fi throughput.
