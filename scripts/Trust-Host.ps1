$ErrorActionPreference = 'Stop'
$certificate = Join-Path $env:LOCALAPPDATA 'LocalTransfer/caddy/pki/authorities/local/root.crt'
if (!(Test-Path $certificate)) { throw 'Start Local Transfer once to generate its certificate.' }
Get-FileHash -LiteralPath $certificate -Algorithm SHA256
& certutil.exe -user -addstore Root $certificate
if ($LASTEXITCODE -ne 0) { throw 'Windows did not add the Local Transfer certificate.' }
