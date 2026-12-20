$ErrorActionPreference = 'Stop'

$Root = Split-Path -Parent $PSScriptRoot
$ServerDir = Join-Path $Root 'apps\server'
$HostDir = Join-Path $Root 'apps\windows-host'
$WebPublic = Join-Path $Root 'apps\web\public'
$IcoPath = Join-Path $HostDir 'app.ico'
$IconPng = Join-Path $WebPublic 'icon-192.png'
$Icon512 = Join-Path $WebPublic 'icon-512.png'

Set-Location $ServerDir
uv sync --group dev
if ($LASTEXITCODE -ne 0) { throw 'uv sync failed' }

$Py = Join-Path $ServerDir '.venv\Scripts\python.exe'
$PyInstaller = Join-Path $ServerDir '.venv\Scripts\pyinstaller.exe'

& $Py -c @"
from PIL import Image
img = Image.open(r'$Icon512')
img.save(r'$IcoPath', format='ICO', sizes=[(16,16),(32,32),(48,48),(64,64),(128,128),(256,256)])
"@
if ($LASTEXITCODE -ne 0) { throw 'ICO generation failed' }

$DistDir = Join-Path $HostDir 'dist'
$WorkDir = Join-Path $HostDir 'build'
& $PyInstaller `
    --noconfirm `
    --onefile `
    --windowed `
    --name 'Local Connect' `
    --icon $IcoPath `
    --add-data "$IconPng;." `
    --distpath $DistDir `
    --workpath $WorkDir `
    --specpath $HostDir `
    (Join-Path $HostDir 'desktop.py')
if ($LASTEXITCODE -ne 0) { throw 'PyInstaller build failed' }

$ReleasesDir = Join-Path $Root 'releases'
New-Item -ItemType Directory -Force $ReleasesDir | Out-Null
$BuiltExe = Join-Path $DistDir 'Local Connect.exe'
$ReleaseExe = Join-Path $ReleasesDir 'Local-Connect.exe'
$ExeOut = Join-Path $Root 'Local Connect.exe'
try {
    Copy-Item -LiteralPath $BuiltExe -Destination $ExeOut -Force
} catch [System.IO.IOException] {
    $nativeError = $_.Exception.HResult -band 65535
    if ($nativeError -ne 32 -and $nativeError -ne 33) { throw }
    Write-Warning "The running launcher is locked. The new build is available at $BuiltExe"
    $ExeOut = $BuiltExe
}
Copy-Item -LiteralPath $BuiltExe -Destination $ReleaseExe -Force
$RuntimeDir = Join-Path $env:LOCALAPPDATA 'LocalTransfer'
New-Item -ItemType Directory -Force $RuntimeDir | Out-Null
Set-Content -LiteralPath (Join-Path $RuntimeDir 'project-root.txt') -Value $Root -Encoding UTF8 -NoNewline
Write-Host "Built: $ExeOut and $ReleaseExe"
