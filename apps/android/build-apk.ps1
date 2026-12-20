param([string]$VersionName)

$ErrorActionPreference = 'Stop'

$Root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$NativeDir = Join-Path $PSScriptRoot 'native'
$BuildDir = Join-Path $NativeDir 'build'
$OutDir = Join-Path $PSScriptRoot 'apk'
$OutApk = Join-Path $OutDir 'local-transfer.apk'

$Sdk = if ($env:ANDROID_HOME) { $env:ANDROID_HOME } else { Join-Path $env:LOCALAPPDATA 'Android\Sdk' }
$BuildTools = Join-Path $Sdk 'build-tools\35.0.0'
$PlatformJar = Join-Path $Sdk 'platforms\android-35\android.jar'

if (-not (Test-Path $BuildTools)) { throw "Android SDK build-tools 35.0.0 not found at $BuildTools" }
if (-not (Test-Path $PlatformJar)) { throw "Android SDK platform android-35 not found at $PlatformJar" }

$JdkBin = @(
    Get-ChildItem -Path 'C:\Program Files\Microsoft\jdk-17*' -Directory -ErrorAction SilentlyContinue
    Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA 'LocalTransfer\jdk-17*') -Directory -ErrorAction SilentlyContinue
) | Select-Object -First 1 -ExpandProperty FullName
if (-not $JdkBin) {
    $JavacCmd = Get-Command javac.exe -ErrorAction SilentlyContinue
    if ($JavacCmd) { $JdkBin = Split-Path -Parent (Split-Path -Parent $JavacCmd.Source) }
}
if (-not $JdkBin) { throw 'JDK 17 not found. Install Microsoft.OpenJDK.17 first.' }
$Bin = Join-Path $JdkBin 'bin'
$Javac = Join-Path $Bin 'javac.exe'
$Keytool = Join-Path $Bin 'keytool.exe'
$Jar = Join-Path $Bin 'jar.exe'

$Aapt2 = Join-Path $BuildTools 'aapt2.exe'
$D8 = Join-Path $BuildTools 'd8.bat'
$Zipalign = Join-Path $BuildTools 'zipalign.exe'
$Apksigner = Join-Path $BuildTools 'apksigner.bat'
$Py = Join-Path $Root 'apps\server\.venv\Scripts\python.exe'
if (-not (Test-Path $Py)) { $Py = 'python' }

$WebAssets = Join-Path $NativeDir 'assets\web'
$ResolvedNativeDir = (Resolve-Path -LiteralPath $NativeDir).Path
foreach ($GeneratedDir in @($BuildDir, $WebAssets)) {
    if (Test-Path -LiteralPath $GeneratedDir) {
        $ResolvedDir = (Resolve-Path -LiteralPath $GeneratedDir).Path
        if (-not $ResolvedDir.StartsWith("$ResolvedNativeDir\", [StringComparison]::OrdinalIgnoreCase) -or
            ((Get-Item -LiteralPath $GeneratedDir).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Unexpected build directory: $GeneratedDir"
        }
        Remove-Item -LiteralPath $ResolvedDir -Recurse -Force
    }
}
New-Item -ItemType Directory -Force $BuildDir, "$BuildDir\res_zip", "$BuildDir\gen", "$BuildDir\classes", "$BuildDir\dex", "$BuildDir\release\assets", $OutDir | Out-Null

# 0. Sync built React web bundle into native assets/web
$WebDir = Join-Path $Root 'apps\web'
& npm.cmd --prefix $WebDir run build
if ($LASTEXITCODE -ne 0) { throw 'Web build failed' }
$WebDist = Join-Path $Root 'apps\web\dist'
Copy-Item $WebDist $WebAssets -Recurse -Force
Remove-Item (Join-Path $WebAssets 'sw.js') -ErrorAction SilentlyContinue

$Namespace = 'http://schemas.android.com/apk/res/android'
[xml]$Manifest = Get-Content -LiteralPath (Join-Path $NativeDir 'AndroidManifest.xml') -Raw
$VersionCode = [int]$Manifest.manifest.GetAttribute('versionCode', $Namespace)
if (-not $VersionName) { $VersionName = $Manifest.manifest.GetAttribute('versionName', $Namespace) }
if (Test-Path -LiteralPath $OutApk) {
    $Badging = & $Aapt2 dump badging $OutApk
    if ($LASTEXITCODE -ne 0 -or $Badging[0] -notmatch "versionCode='(\d+)'") {
        throw 'Could not read the published APK version'
    }
    $VersionCode = [Math]::Max($VersionCode, [long]$Matches[1] + 1)
}
if ($VersionCode -lt 1 -or $VersionCode -gt 2100000000 -or $VersionName.Length -gt 80) {
    throw 'Invalid Android release version'
}
$Manifest.manifest.SetAttribute('versionCode', $Namespace, [string]$VersionCode) | Out-Null
$Manifest.manifest.SetAttribute('versionName', $Namespace, $VersionName) | Out-Null
$ReleaseManifest = Join-Path $BuildDir 'AndroidManifest.xml'
$Manifest.Save($ReleaseManifest)
@{version_code = $VersionCode; version_name = $VersionName} | ConvertTo-Json -Compress |
    Set-Content -LiteralPath "$BuildDir\release\assets\update.json" -Encoding UTF8

# 1. Compile resources
$ResFiles = Get-ChildItem -Path (Join-Path $NativeDir 'res') -Recurse -File | ForEach-Object { $_.FullName }
& $Aapt2 compile -o "$BuildDir\res_zip\res.zip" $ResFiles
if ($LASTEXITCODE -ne 0) { throw 'aapt2 compile failed' }

# 2. Link resources + manifest + assets -> unaligned APK + R.java
$UnalignedApk = Join-Path $BuildDir 'app-unaligned.apk'
& $Aapt2 link `
    -I $PlatformJar `
    --manifest $ReleaseManifest `
    -A (Join-Path $NativeDir 'assets') `
    --java "$BuildDir\gen" `
    -o $UnalignedApk `
    "$BuildDir\res_zip\res.zip"
if ($LASTEXITCODE -ne 0) { throw 'aapt2 link failed' }

# 3. Compile Java sources
$JavaSources = @(
    Get-ChildItem -Path (Join-Path $NativeDir 'src') -Recurse -Filter '*.java' | ForEach-Object { $_.FullName }
    Get-ChildItem -Path "$BuildDir\gen" -Recurse -Filter '*.java' | ForEach-Object { $_.FullName }
)
& $Javac --release 11 -classpath $PlatformJar -d "$BuildDir\classes" $JavaSources
if ($LASTEXITCODE -ne 0) { throw 'javac failed' }

# 4. Convert classes to DEX
$env:JAVA_HOME = $JdkBin
$env:PATH = "$Bin;$env:PATH"
$ClassFiles = Get-ChildItem -Path "$BuildDir\classes" -Recurse -Filter '*.class' | ForEach-Object { $_.FullName }
& $D8 --lib $PlatformJar --output "$BuildDir\dex" $ClassFiles
if ($LASTEXITCODE -ne 0) { throw 'd8 failed' }

# 5. Add classes.dex to APK and normalize Windows backslashes to forward slashes
& $Jar -uf $UnalignedApk -C "$BuildDir\dex" classes.dex -C "$BuildDir\release" assets/update.json
if ($LASTEXITCODE -ne 0) { throw 'jar update failed' }

& $Py -c @"
import zipfile, pathlib
src = pathlib.Path(r'$UnalignedApk')
tmp = src.with_suffix('.fixed.apk')
with zipfile.ZipFile(src, 'r') as zin, zipfile.ZipFile(tmp, 'w', compression=zipfile.ZIP_DEFLATED) as zout:
    for info in zin.infolist():
        data = zin.read(info.filename)
        info.filename = info.filename.replace('\\', '/')
        zout.writestr(info, data, compress_type=info.compress_type)
tmp.replace(src)
"@
if ($LASTEXITCODE -ne 0) { throw 'zip path normalization failed' }

# 6. Align APK
$AlignedApk = Join-Path $BuildDir 'app-aligned.apk'
& $Zipalign -f -p 4 $UnalignedApk $AlignedApk
if ($LASTEXITCODE -ne 0) { throw 'zipalign failed' }

# 7. Sign APK with local debug keystore (reused across builds)
$Keystore = Join-Path $NativeDir 'local-transfer-debug.jks'
if (-not (Test-Path $Keystore)) {
    & $Keytool -genkeypair -v -keystore $Keystore -storepass android -alias localtransfer -keypass android -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Local Transfer,O=LocalTransfer,C=IN" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'keytool failed' }
}

$SignedApk = Join-Path $BuildDir 'release.apk'
& $Apksigner sign --v4-signing-enabled false --ks $Keystore --ks-pass pass:android --key-pass pass:android --out $SignedApk $AlignedApk
if ($LASTEXITCODE -ne 0) { throw 'apksigner failed' }

& $Apksigner verify $SignedApk
if ($LASTEXITCODE -ne 0) { throw 'apksigner verify failed' }

& $Py -c @'
import os, sys, time
for attempt in range(20):
    try:
        os.replace(sys.argv[1], sys.argv[2])
        break
    except PermissionError:
        if attempt == 19:
            raise
        time.sleep(0.25)
'@ $SignedApk $OutApk
if ($LASTEXITCODE -ne 0) { throw 'Could not publish the APK' }
Remove-Item -LiteralPath "$OutApk.idsig" -ErrorAction SilentlyContinue

$ReleasesDir = Join-Path $Root 'releases'
New-Item -ItemType Directory -Force $ReleasesDir | Out-Null
$ReleaseApk = Join-Path $ReleasesDir 'Local-Connect.apk'
Copy-Item -LiteralPath $OutApk -Destination $ReleaseApk -Force
Write-Host "Published Android $VersionName (build $VersionCode) at $OutApk and $ReleaseApk"
