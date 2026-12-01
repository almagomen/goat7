# Backup del panel demo (DB + KYC + recon + updates).
# Uso: doble clic en BACKUP-PANEL.cmd

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path (Join-Path $root "server"))) {
  $root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
}
$server = Join-Path $root "server"
$data = Join-Path $root "data\demo"
$backups = Join-Path $root "backups\demo"

New-Item -ItemType Directory -Force -Path $backups | Out-Null

$env:DB_PATH = Join-Path $data "goat7.db"
$env:KYC_DIR = Join-Path $data "kyc"
$env:RECON_DIR = Join-Path $data "recon"
$env:UPDATE_DIR = Join-Path $data "updates"
$env:BACKUP_DIR = $backups
$env:BACKUP_KEEP = "14"

Push-Location $server
try {
  npm run backup
} finally {
  Pop-Location
}

Write-Host ""
Read-Host "Enter para cerrar"
