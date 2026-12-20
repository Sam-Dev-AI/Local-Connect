$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
& "$root/apps/server/.venv/Scripts/python.exe" "$root/apps/windows-host/host.py" --trust-certificate
if ($LASTEXITCODE -ne 0) { throw 'Windows did not add the Local Transfer certificate.' }
