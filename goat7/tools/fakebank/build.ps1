param(
    [string]$Serial = "emulator-5554",
    [switch]$Install
)

$ErrorActionPreference = "Stop"

$Sdk = Join-Path $env:LOCALAPPDATA "Android\Sdk"
$BuildTools = Get-ChildItem (Join-Path $Sdk "build-tools") -Directory |
    Sort-Object { [version]$_.Name } -Descending |
    Select-Object -First 1
$Platform = Get-ChildItem (Join-Path $Sdk "platforms") -Directory |
    Sort-Object { [int]($_.Name -replace "^android-", "") } -Descending |
    Select-Object -First 1

if (-not $BuildTools) { throw "no hay build-tools en $Sdk" }
if (-not $Platform) { throw "no hay platforms en $Sdk" }

$AndroidJar = Join-Path $Platform.FullName "android.jar"
$Aapt2 = Join-Path $BuildTools.FullName "aapt2.exe"
$Zipalign = Join-Path $BuildTools.FullName "zipalign.exe"
$Apksigner = Join-Path $BuildTools.FullName "apksigner.bat"
$D8 = Join-Path $BuildTools.FullName "d8.bat"
$Jar = $null
$jdkRoots = @(
    $env:JAVA_HOME,
    "C:\Program Files\Java",
    "C:\Program Files\Eclipse Adoptium",
    "C:\Program Files\Microsoft"
) | Where-Object { $_ -and (Test-Path $_) }
foreach ($root in $jdkRoots) {
    $found = Get-ChildItem $root -Recurse -Filter jar.exe -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($found) { $Jar = $found.FullName; break }
}
if (-not $Jar) { throw "no encontre jar.exe del JDK" }

$Keytool = Join-Path (Split-Path $Jar -Parent) "keytool.exe"

foreach ($tool in @($Aapt2, $Zipalign, $Apksigner, $D8, $AndroidJar, $Jar, $Keytool)) {
    if (-not (Test-Path $tool)) { throw "falta $tool" }
}

$Here = $PSScriptRoot
$Build = Join-Path $Here "build"
New-Item -ItemType Directory -Force -Path $Build | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Build "gen") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Build "classes") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Build "dex") | Out-Null

Write-Host "[fakebank] aapt2 compile"
& $Aapt2 compile --dir (Join-Path $Here "res") -o (Join-Path $Build "res.zip")
if ($LASTEXITCODE -ne 0) { throw "aapt2 compile fallo" }

Write-Host "[fakebank] aapt2 link"
& $Aapt2 link -o (Join-Path $Build "unsigned.apk") `
    -I $AndroidJar `
    --manifest (Join-Path $Here "AndroidManifest.xml") `
    -R (Join-Path $Build "res.zip") `
    --java (Join-Path $Build "gen") `
    --auto-add-overlay
if ($LASTEXITCODE -ne 0) { throw "aapt2 link fallo" }

Write-Host "[fakebank] javac"
$sources = @(
    (Join-Path $Here "java\com\silver5\fakebank\MainActivity.java"),
    (Join-Path $Build "gen\com\silver5\fakebank\R.java")
)
& javac --release 8 -Xlint:-options -encoding UTF-8 -classpath $AndroidJar -d (Join-Path $Build "classes") $sources
if ($LASTEXITCODE -ne 0) { throw "javac fallo" }

Write-Host "[fakebank] d8"
& $Jar cf (Join-Path $Build "classes.jar") -C (Join-Path $Build "classes") .
if ($LASTEXITCODE -ne 0) { throw "jar fallo" }
& $D8 --lib $AndroidJar --release --min-api 24 --output (Join-Path $Build "dex") (Join-Path $Build "classes.jar")
if ($LASTEXITCODE -ne 0) { throw "d8 fallo" }

Write-Host "[fakebank] empaquetar"
Copy-Item -Force (Join-Path $Build "unsigned.apk") (Join-Path $Build "unaligned.apk")
& $Jar uf (Join-Path $Build "unaligned.apk") -C (Join-Path $Build "dex") classes.dex
if ($LASTEXITCODE -ne 0) { throw "jar uf fallo" }

& $Zipalign -f 4 (Join-Path $Build "unaligned.apk") (Join-Path $Build "aligned.apk")
if ($LASTEXITCODE -ne 0) { throw "zipalign fallo" }

$Keystore = Join-Path $Build "debug.keystore"
if (-not (Test-Path $Keystore)) {
    Write-Host "[fakebank] keytool"
    & $Keytool -genkeypair -keystore $Keystore -storepass android -keypass android `
        -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 `
        -dname "CN=Android Debug,O=Android,C=US"
    if ($LASTEXITCODE -ne 0) { throw "keytool fallo" }
}

Write-Host "[fakebank] apksigner"
& $Apksigner sign --ks $Keystore --ks-pass pass:android --key-pass pass:android `
    --out (Join-Path $Build "fakebank.apk") (Join-Path $Build "aligned.apk")
if ($LASTEXITCODE -ne 0) { throw "apksigner fallo" }

Write-Host ("[fakebank] listo: " + (Join-Path $Build "fakebank.apk"))

if ($Install) {
    Write-Host "[fakebank] instalando en $Serial"
    adb -s $Serial install -r (Join-Path $Build "fakebank.apk")
    if ($LASTEXITCODE -ne 0) { throw "adb install fallo" }
}
