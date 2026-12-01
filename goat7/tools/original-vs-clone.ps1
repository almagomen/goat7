param(
    [string]$Exe = (Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) "Silver5-Payments.exe"),
    [int]$Port = 8799,
    [string]$CodeFile = (Join-Path (Split-Path $PSScriptRoot -Parent) "server\data\email-codes.log"),
    [string]$Email = "demo@goat7.local",
    [string]$Password = "demo1234",
    [switch]$Register
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $Exe)) { throw "no existe el .exe: $Exe" }
if (Get-Process Silver5-Payments -ErrorAction SilentlyContinue) {
    throw "cerrá la app de escritorio antes de correr esta prueba"
}

$health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 5
if (-not $health.ok) { throw "el micro no responde en $Port" }

$backup = Join-Path $env:TEMP ("s5-keyring-" + [guid]::NewGuid().ToString("N") + ".json")
$env:S5_KEYRING_BACKUP = $backup

if ($Register -and $Email -eq "demo@goat7.local") {
    $Email = "flow-" + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + "@test.local"
}

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root = [System.Windows.Automation.AutomationElement]::RootElement

function Find-Child($element, [string]$controlType, [string]$nameLike) {
    $all = $element.FindAll(
        [System.Windows.Automation.TreeScope]::Descendants,
        [System.Windows.Automation.Condition]::TrueCondition
    )
    foreach ($item in $all) {
        if ($item.Current.ControlType.ProgrammaticName -eq $controlType -and $item.Current.Name -like $nameLike) {
            return $item
        }
    }
    return $null
}

try {
    python -c @"
import json, os, pathlib, keyring
out = {}
for svc in ('GOAT7-Refresh-Token', 'GOAT7-Agent-Token'):
    try:
        out[svc] = keyring.get_password(svc, 'default')
    except Exception:
        out[svc] = None
pathlib.Path(os.environ['S5_KEYRING_BACKUP']).write_text(json.dumps(out), encoding='utf-8')
for svc in ('GOAT7-Refresh-Token', 'GOAT7-Agent-Token'):
    try:
        keyring.delete_password(svc, 'default')
    except Exception:
        pass
print('keyring respaldado en', os.environ['S5_KEYRING_BACKUP'])
"@

    $env:SILVER_WS_URL = "ws://127.0.0.1:$Port/device-agent"
    $env:SILVER_API_URL = "http://127.0.0.1:$Port"
    $env:SILVER_PANEL_URL = "http://127.0.0.1:$Port"
    $env:HTTPS_PROXY = "http://127.0.0.1:9"
    $env:HTTP_PROXY = "http://127.0.0.1:9"
    $env:NO_PROXY = "127.0.0.1,localhost"

    Start-Process -FilePath $Exe -WorkingDirectory (Split-Path $Exe -Parent) | Out-Null
    Remove-Item Env:HTTPS_PROXY, Env:HTTP_PROXY -ErrorAction SilentlyContinue

    $window = $null
    $deadline = (Get-Date).AddSeconds(90)
    while ((Get-Date) -lt $deadline -and -not $window) {
        foreach ($proc in Get-Process Silver5-Payments -ErrorAction SilentlyContinue) {
            $condition = New-Object System.Windows.Automation.PropertyCondition(
                [System.Windows.Automation.AutomationElement]::ProcessIdProperty,
                $proc.Id
            )
            $candidate = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $condition)
            if ($candidate -and $candidate.Current.Name -eq "GOAT7 Desktop App") {
                $window = $candidate
                break
            }
        }
        if (-not $window) { Start-Sleep -Milliseconds 500 }
    }
    if (-not $window) { throw "la ventana no apareció" }

    $browserButton = Find-Child $window "ControlType.Button" "*entrar con el navegador*"
    if (-not $browserButton) { throw "no encontré el botón de login por navegador" }
    $browserButton.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()

    $url = $null
    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline -and -not $url) {
        $all = $window.FindAll(
            [System.Windows.Automation.TreeScope]::Descendants,
            [System.Windows.Automation.Condition]::TrueCondition
        )
        foreach ($item in $all) {
            if ($item.Current.ControlType.ProgrammaticName -eq "ControlType.Edit") {
                $value = ""
                try {
                    $value = $item.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value
                } catch {}
                if ($value -like "http://127.0.0.1:$Port/*") { $url = $value; break }
            }
        }
        if (-not $url) { Start-Sleep -Milliseconds 300 }
    }
    if (-not $url) { throw "la app no mostró el link del navegador" }

    $match = [regex]::Match($url, "puerto=(\d+)")
    if (-not $match.Success) { throw "el link no trae puerto: $url" }
    $callbackPort = [int]$match.Groups[1].Value

    Write-Host "link: $url"
    $loginArgs = @(
        (Join-Path $PSScriptRoot "original-login.py"),
        $url,
        "$callbackPort",
        $CodeFile,
        "--email", $Email,
        "--password", $Password
    )
    if ($Register) { $loginArgs += "--register" }
    & python -P @loginArgs
    if ($LASTEXITCODE -ne 0) { throw "el login web falló con código $LASTEXITCODE" }

    Start-Sleep -Seconds 2
    $connected = $false
    $texts = $window.FindAll(
        [System.Windows.Automation.TreeScope]::Descendants,
        [System.Windows.Automation.Condition]::TrueCondition
    )
    foreach ($item in $texts) {
        if ($item.Current.ControlType.ProgrammaticName -eq "ControlType.Text" -and $item.Current.Name -like "*conectado*") {
            $connected = $true
            break
        }
    }
    if ($connected) {
        Write-Host "ok: la app original quedó conectada al micro clon"
    } else {
        Write-Host "el callback volvió; revisá la UI de la app (puede tardar en mostrar conectado)"
    }
} finally {
    Get-Process Silver5-Payments -ErrorAction SilentlyContinue | Stop-Process -Force
    Start-Sleep -Milliseconds 500
    python -c @"
import json, os, pathlib, keyring
path = pathlib.Path(os.environ['S5_KEYRING_BACKUP'])
if path.is_file():
    data = json.loads(path.read_text(encoding='utf-8'))
    for svc, value in data.items():
        if value:
            keyring.set_password(svc, 'default', value)
            print('restaurado', svc)
    path.unlink()
"@
}
