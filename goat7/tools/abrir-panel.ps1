# Abre el panel GOAT7 en modo demo local.
# Uso: doble clic en ABRIR-PANEL.cmd
# Puerto 8787, datos persistentes en goat7\data\demo

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path (Join-Path $root "server"))) {
  $root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
}
$server = Join-Path $root "server"
$data = Join-Path $root "data\demo"
$panelUrl = "http://127.0.0.1:8787/panel"

New-Item -ItemType Directory -Force -Path $data | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $data "kyc") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $data "recon") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $data "updates") | Out-Null

function Test-Panel {
  try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:8787/health" -TimeoutSec 2
    return $health.ok -eq $true
  } catch {
    return $false
  }
}

if (Test-Panel) {
  Write-Host "El panel ya esta corriendo."
  Start-Process $panelUrl
  exit 0
}

$env:PORT = "8787"
$env:PANEL_URL = "http://127.0.0.1:8787"
$env:DB_PATH = Join-Path $data "goat7.db"
$env:KYC_DIR = Join-Path $data "kyc"
$env:RECON_DIR = Join-Path $data "recon"
$env:UPDATE_DIR = Join-Path $data "updates"
$env:EMAIL_CODE_FILE = Join-Path $data "email-codes.log"
$env:SEED_DEMO = "1"
$env:DEV_2FA_CODE = "000000"
$env:DEV_EMAIL_CODE = "000000"
$env:ADMIN_TOKEN = "dev-admin-token"

$outLog = Join-Path $data "panel.out.log"
$errLog = Join-Path $data "panel.err.log"
$envFile = Join-Path $data "panel.env"

if (-not (Test-Path $envFile)) {
  @(
    "# Configuracion del panel demo. Se lee al arrancar.",
    "# Editar con Notepad y volver a abrir el panel.",
    "",
    "# Clave maestra para cifrar API keys de Binance (base64 de 32 bytes).",
    "# BINANCE_MASTER_KEY=",
    "",
    "# 1 = anuncios directos con Agent SAPI.",
    "# BINANCE_AGENT_SAPI=1",
    "",
    "# Email real (Resend).",
    "# EMAIL_PROVIDER=resend",
    "# EMAIL_API_KEY=",
    "# EMAIL_FROM=GOAT7 <avisos@tudominio.com>",
    "",
    "# Stripe.",
    "# STRIPE_SECRET_KEY=",
    "# STRIPE_WEBHOOK_SECRET=",
    "",
    "# Puente del vendor para chat y acciones de orden.",
    "# CHAT_BRIDGE_URL=",
    "# CHAT_BRIDGE_TOKEN="
  ) | Set-Content -Path $envFile
}

Write-Host "Arrancando GOAT7 en $panelUrl ..."
$process = Start-Process -FilePath "node" `
  -ArgumentList "--env-file-if-exists=$envFile", "--experimental-strip-types", "src/index.ts" `
  -WorkingDirectory $server `
  -RedirectStandardOutput $outLog `
  -RedirectStandardError $errLog `
  -WindowStyle Hidden `
  -PassThru

Set-Content -Path (Join-Path $data "panel.pid") -Value $process.Id

$ready = $false
for ($i = 0; $i -lt 60; $i++) {
  Start-Sleep -Milliseconds 500
  if (Test-Panel) { $ready = $true; break }
  if ($process.HasExited) { break }
}

if (-not $ready) {
  Write-Host ""
  Write-Host "No pudo arrancar. Ultimas lineas del error:"
  Write-Host "----------------------------------------"
  if (Test-Path $errLog) { Get-Content $errLog -Tail 20 }
  Write-Host "----------------------------------------"
  Write-Host "Log completo: $errLog"
  Read-Host "Enter para cerrar"
  exit 1
}

Write-Host "Listo. Abriendo el navegador."
Write-Host "Usuario demo: demo@goat7.local"
Write-Host "Clave demo:   demo1234"
Write-Host "Codigo 2FA:   000000"
Start-Process $panelUrl
