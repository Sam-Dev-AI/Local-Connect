param([switch]$InstallWindowsCertificate, [switch]$InstallTailscale)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$runtime = Join-Path $env:LOCALAPPDATA 'LocalTransfer'
$tools = Join-Path $runtime 'tools'
New-Item $tools -ItemType Directory -Force | Out-Null

function Invoke-Checked {
    param([string]$Program, [string[]]$Arguments)
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program failed with exit code $LASTEXITCODE" }
}

function Receive-File {
    param([string]$Url, [string]$Destination)
    Invoke-Checked -Program 'curl.exe' -Arguments @('-fLsS', '--retry', '2', '-o', $Destination, $Url)
}

if (!(Test-Path "$tools/pgsql/bin/pg_ctl.exe")) {
    $url = 'https://get.enterprisedb.com/postgresql/postgresql-17.12-2-windows-x64-binaries.zip'
    Receive-File $url "$tools/postgres.zip"
    Receive-File "$url.sha256" "$tools/postgres.sha256"
    $expected = ((Get-Content "$tools/postgres.sha256" -Raw).Trim() -split '\s+')[0]
    if ((Get-FileHash "$tools/postgres.zip").Hash -ne $expected) { throw 'PostgreSQL checksum mismatch' }
    Invoke-Checked -Program 'tar.exe' -Arguments @('-xf', "$tools/postgres.zip", '-C', $tools)
}
if (!(Test-Path "$tools/caddy/caddy.exe")) {
    $base = 'https://github.com/caddyserver/caddy/releases/download/v2.11.9'
    $file = 'caddy_2.11.9_windows_amd64.zip'
    Receive-File "$base/$file" "$tools/caddy.zip"
    Receive-File "$base/caddy_2.11.9_checksums.txt" "$tools/caddy-checksums.txt"
    $line = (Select-String -LiteralPath "$tools/caddy-checksums.txt" -SimpleMatch $file).Line
    $expected = ($line -split '\s+')[0]
    if ((Get-FileHash "$tools/caddy.zip" -Algorithm SHA512).Hash -ne $expected) { throw 'Caddy checksum mismatch' }
    Expand-Archive "$tools/caddy.zip" -DestinationPath "$tools/caddy" -Force
}
Push-Location "$root/apps/server"
try {
    Invoke-Checked -Program 'uv' -Arguments @('sync', '--locked', '--python', '3.13')
    Invoke-Checked -Program '.venv/Scripts/python.exe' -Arguments @("$PSScriptRoot/Build-Icons.py")
} finally { Pop-Location }
Push-Location "$root/apps/web"
try {
    Invoke-Checked -Program 'npm.cmd' -Arguments @('ci', '--no-audit', '--no-fund')
    Invoke-Checked -Program 'npm.cmd' -Arguments @('run', 'build')
} finally { Pop-Location }

if ($InstallWindowsCertificate) {
    $certificate = Join-Path $runtime 'caddy/pki/authorities/local/root.crt'
    if (!(Test-Path $certificate)) { throw 'Start Local Transfer once to generate the laptop certificate, then run scripts/Trust-Host.ps1.' }
    Invoke-Checked -Program 'certutil.exe' -Arguments @('-user', '-addstore', 'Root', $certificate)
}

$tailscaleExe = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
if (!(Test-Path $tailscaleExe) -and !(Get-Command tailscale -ErrorAction SilentlyContinue)) {
    if ($InstallTailscale) {
        Invoke-Checked -Program 'winget.exe' -Arguments @('install', '--id', 'Tailscale.Tailscale', '--exact', '--accept-package-agreements', '--accept-source-agreements', '--silent')
    } else {
        Write-Host 'Optional: install Tailscale for anywhere remote access with: winget install --id Tailscale.Tailscale --exact'
    }
}
