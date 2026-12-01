# Detiene el micro GOAT7 que escucha en el puerto 8787.
# Uso: doble clic en DETENER-PANEL.cmd

$ErrorActionPreference = "SilentlyContinue"

$root = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path (Join-Path $root "server"))) {
  $root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
}
$pidFile = Join-Path $root "data\demo\panel.pid"

$stopped = $false

if (Test-Path $pidFile) {
  $saved = Get-Content $pidFile | Select-Object -First 1
  if ($saved) {
    $proc = Get-Process -Id ([int]$saved) -ErrorAction SilentlyContinue
    if ($proc) {
      Stop-Process -Id $proc.Id -Force
      Write-Host "Detenido el proceso $($proc.Id)."
      $stopped = $true
    }
  }
}

if (-not $stopped) {
  $conn = Get-NetTCPConnection -State Listen -LocalPort 8787 -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($conn) {
    Stop-Process -Id $conn.OwningProcess -Force
    Write-Host "Detenido el proceso $($conn.OwningProcess) del puerto 8787."
    $stopped = $true
  }
}

if (-not $stopped) {
  Write-Host "No habia un panel corriendo en el puerto 8787."
}

Remove-Item -Path $pidFile -ErrorAction SilentlyContinue
Read-Host "Enter para cerrar"
