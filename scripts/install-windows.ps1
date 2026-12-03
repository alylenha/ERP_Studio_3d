<#
.SYNOPSIS
    Instala o ERP como serviço local no Windows (inicialização automática).

.DESCRIPTION
    - cria/atualiza o venv Python e instala as dependências
    - instala as dependências do frontend e gera o build de produção
    - cria o `.env` com host/porta e uma senha de acesso (se ainda não existir)
    - libera a porta no firewall (perfis Privado/Domínio)
    - registra a tarefa "Filamenta ERP" (inicia com o Windows, reinicia sozinha)
    - registra a tarefa "Filamenta ERP - Backup" (diária, 03:00)

    Execute em um PowerShell como Administrador:
        powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1

.PARAMETER Port
    Porta HTTP (padrão 3000). Ignorada se o `.env` já definir APP_PORT.

.PARAMETER HostAddress
    Endereço de escuta (padrão 0.0.0.0 = rede local).

.PARAMETER NoPassword
    Não exige senha. Só use em máquina isolada/confiável.

.PARAMETER NoFirewall
    Não cria a regra de firewall.

.PARAMETER NoAutostart
    Não registra as tarefas agendadas.

.PARAMETER SkipBuild
    Reaproveita o build existente em dist/client.

.PARAMETER PreventSleep
    Desativa a suspensão automática na tomada (útil para servidor 24h).
#>
[CmdletBinding()]
param(
    [int]$Port = 3000,
    [string]$HostAddress = '0.0.0.0',
    [switch]$NoPassword,
    [switch]$NoFirewall,
    [switch]$NoAutostart,
    [switch]$SkipBuild,
    [switch]$PreventSleep
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$taskName = 'Filamenta ERP'
$backupTaskName = 'Filamenta ERP - Backup'

function Write-Step([string]$message) {
    Write-Host "`n==> $message" -ForegroundColor Cyan
}

function Test-Admin {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function New-RandomPassword {
    $bytes = New-Object byte[] 18
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    return [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '').Replace('/', '')
}

function Read-DotEnv([string]$path) {
    $values = @{}
    if (-not (Test-Path $path)) { return $values }
    foreach ($line in Get-Content -LiteralPath $path -Encoding UTF8) {
        $trimmed = $line.Trim()
        if (-not $trimmed -or $trimmed.StartsWith('#')) { continue }
        $index = $trimmed.IndexOf('=')
        if ($index -lt 1) { continue }
        $key = $trimmed.Substring(0, $index).Trim()
        $value = $trimmed.Substring($index + 1).Trim()
        if ($value.Length -ge 2 -and $value[0] -eq $value[-1] -and ($value[0] -eq '"' -or $value[0] -eq "'")) {
            $value = $value.Substring(1, $value.Length - 2)
        }
        $values[$key] = $value
    }
    return $values
}

# --------------------------------------------------------------- pré-checagens
if ((-not $NoFirewall -or -not $NoAutostart) -and -not (Test-Admin)) {
    throw 'Abra o PowerShell como Administrador para liberar o firewall e registrar as tarefas.'
}

if (-not (Test-Path (Join-Path $root 'app.config.json'))) {
    throw "app.config.json não encontrado em $root. Rode o script a partir do projeto."
}

Write-Step 'Verificando Python'
$pythonExe = $null
$pythonPrefix = @()
$pythonCommand = Get-Command python -ErrorAction SilentlyContinue
if ($pythonCommand) {
    $pythonExe = $pythonCommand.Source
} else {
    $launcher = Get-Command py -ErrorAction SilentlyContinue
    if ($launcher) {
        $pythonExe = $launcher.Source
        $pythonPrefix = @('-3')
    }
}
if (-not $pythonExe) {
    throw 'Python 3.10+ não encontrado. Instale em https://www.python.org/downloads/ e marque "Add python.exe to PATH".'
}
& $pythonExe @pythonPrefix -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)"
if ($LASTEXITCODE -ne 0) {
    throw 'É necessário Python 3.10 ou mais novo.'
}
Write-Host "Python: $pythonExe"

Write-Step 'Preparando o ambiente Python (backend/.venv)'
$venvPython = Join-Path $root 'backend\.venv\Scripts\python.exe'
if (-not (Test-Path $venvPython)) {
    & $pythonExe @pythonPrefix -m venv (Join-Path $root 'backend\.venv')
    if ($LASTEXITCODE -ne 0) { throw 'Falha ao criar o venv.' }
}
& $venvPython -m pip install --disable-pip-version-check --quiet --upgrade pip
& $venvPython -m pip install --disable-pip-version-check --quiet -r (Join-Path $root 'backend\requirements.txt')
if ($LASTEXITCODE -ne 0) { throw 'Falha ao instalar as dependências Python.' }

Write-Step 'Instalando dependências do frontend e gerando o build'
if (-not $SkipBuild -or -not (Test-Path (Join-Path $root 'dist\client\index.html'))) {
    $npmCommand = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if (-not $npmCommand) { $npmCommand = Get-Command npm -ErrorAction SilentlyContinue }
    if (-not $npmCommand) {
        throw 'npm não encontrado. Instale o Node.js LTS em https://nodejs.org/ e rode o instalador de novo.'
    }
    & $npmCommand.Source install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'Falha no `npm install`.' }
    & $npmCommand.Source run build
    if ($LASTEXITCODE -ne 0) { throw 'Falha no `npm run build`.' }
    if (-not (Test-Path (Join-Path $root 'dist\client\index.html'))) {
        throw 'O build terminou mas dist/client/index.html não existe.'
    }
} else {
    Write-Host 'Build existente reaproveitado.'
}

# --------------------------------------------------------------------- .env
Write-Step 'Configurando .env'
$envFile = Join-Path $root '.env'
$createdEnv = $false
if (-not (Test-Path $envFile)) {
    $password = if ($NoPassword) { '' } else { New-RandomPassword }
    $lines = @(
        '# Gerado por scripts/install-windows.ps1',
        "APP_HOST=$HostAddress",
        "APP_PORT=$Port",
        'APP_AUTH_USER=filamenta',
        "APP_AUTH_PASSWORD=$password",
        'APP_USER_ID=local',
        'APP_USER_NAME=Dono local',
        'APP_USER_EMAIL=',
        'APP_LOG_LEVEL=info'
    )
    $encoding = New-Object System.Text.UTF8Encoding($false)
    [IO.File]::WriteAllText($envFile, ($lines -join "`r`n") + "`r`n", $encoding)
    $createdEnv = $true
    Write-Host ".env criado."
} else {
    Write-Host '.env já existe; mantido sem alterações.'
}

$envValues = Read-DotEnv $envFile
$effectiveHost = if ($envValues.ContainsKey('APP_HOST') -and $envValues['APP_HOST']) { $envValues['APP_HOST'] } else { $HostAddress }
$effectivePort = if ($envValues.ContainsKey('APP_PORT') -and $envValues['APP_PORT']) { [int]$envValues['APP_PORT'] } else { $Port }
$authPassword = if ($envValues.ContainsKey('APP_AUTH_PASSWORD')) { $envValues['APP_AUTH_PASSWORD'] } else { '' }
$authUser = if ($envValues.ContainsKey('APP_AUTH_USER') -and $envValues['APP_AUTH_USER']) { $envValues['APP_AUTH_USER'] } else { 'filamenta' }

# ----------------------------------------------------------------- firewall
if (-not $NoFirewall -and $effectiveHost -ne '127.0.0.1') {
    Write-Step "Liberando a porta $effectivePort no firewall (Privado/Domínio)"
    $ruleName = "Filamenta ERP (TCP $effectivePort)"
    Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    New-NetFirewallRule `
        -DisplayName $ruleName `
        -Direction Inbound `
        -Action Allow `
        -Protocol TCP `
        -LocalPort $effectivePort `
        -Profile Private, Domain `
        -Description 'ERP Filamenta - acesso na rede local' | Out-Null
    Write-Host 'Regra de firewall criada.'
} elseif ($effectiveHost -eq '127.0.0.1') {
    Write-Host 'Host é 127.0.0.1; firewall não é necessário.'
}

# ------------------------------------------------------------ tarefas agendadas
if (-not $NoAutostart) {
    Write-Step 'Registrando tarefas agendadas'
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -StartWhenAvailable `
        -RestartCount 999 `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -MultipleInstances IgnoreNew
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest

    $serveScript = Join-Path $root 'scripts\serve.ps1'
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $action = New-ScheduledTaskAction `
        -Execute $powershell `
        -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$serveScript`"" `
        -WorkingDirectory $root
    $trigger = New-ScheduledTaskTrigger -AtStartup
    Register-ScheduledTask `
        -TaskName $taskName `
        -Action $action `
        -Trigger $trigger `
        -Settings $settings `
        -Principal $principal `
        -Description 'ERP Filamenta - servidor local (FastAPI + SQLite)' `
        -Force | Out-Null

    $backupScript = Join-Path $root 'scripts\backup.py'
    $backupAction = New-ScheduledTaskAction `
        -Execute $venvPython `
        -Argument "`"$backupScript`" --keep 14" `
        -WorkingDirectory $root
    $backupTrigger = New-ScheduledTaskTrigger -Daily -At '03:00'
    Register-ScheduledTask `
        -TaskName $backupTaskName `
        -Action $backupAction `
        -Trigger $backupTrigger `
        -Settings $settings `
        -Principal $principal `
        -Description 'ERP Filamenta - backup diário do SQLite' `
        -Force | Out-Null

    Write-Host 'Tarefas registradas.'
}

if ($PreventSleep) {
    Write-Step 'Desativando a suspensão automática na tomada'
    powercfg /change standby-timeout-ac 0 | Out-Null
}

# ------------------------------------------------------------------- iniciar
Write-Step 'Iniciando o servidor'
if (-not $NoAutostart) {
    Start-ScheduledTask -TaskName $taskName
} else {
    Start-Process `
        -FilePath $venvPython `
        -ArgumentList "`"$(Join-Path $root 'run.py')`" --no-build" `
        -WorkingDirectory $root
}

$healthUrl = "http://127.0.0.1:$effectivePort/api/health"
$healthy = $false
for ($attempt = 0; $attempt -lt 40; $attempt++) {
    try {
        $response = Invoke-WebRequest -Uri $healthUrl -UseBasicParsing -TimeoutSec 2
        if ($response.StatusCode -eq 200) { $healthy = $true; break }
    } catch { }
    Start-Sleep -Milliseconds 500
}

# ------------------------------------------------------------------ resumo
$addresses = @()
try {
    $addresses = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } |
        Select-Object -ExpandProperty IPAddress -Unique
} catch { }

Write-Host "`n================ ERP Filamenta ================" -ForegroundColor Green
Write-Host "Nesta máquina : http://127.0.0.1:$effectivePort"
foreach ($address in $addresses) {
    Write-Host "Na rede local : http://${address}:$effectivePort"
}
if ($authPassword) {
    Write-Host "Login         : $authUser"
    Write-Host "Senha         : $authPassword"
    Write-Host 'A senha também está em .env (APP_AUTH_PASSWORD).'
} else {
    Write-Host 'Acesso        : sem senha (APP_AUTH_PASSWORD vazio).' -ForegroundColor Yellow
}
Write-Host "Status        : $(if ($healthy) { 'online' } else { 'ainda iniciando - veja logs\server.log' })"
Write-Host "Log           : $root\logs\server.log"
Write-Host "Banco         : $root\backend\data\app.db"
Write-Host "Backups       : $root\backend\data\backups"
Write-Host "Parar         : Stop-ScheduledTask -TaskName '$taskName'"
Write-Host "Iniciar       : Start-ScheduledTask -TaskName '$taskName'"
Write-Host "Desinstalar   : powershell -ExecutionPolicy Bypass -File scripts\uninstall-windows.ps1"
Write-Host "===============================================`n" -ForegroundColor Green

if (-not $healthy) {
    Write-Host 'O servidor não respondeu em 20s. Confira o log acima.' -ForegroundColor Yellow
    if (Test-Path (Join-Path $root 'logs\server.log')) {
        Get-Content (Join-Path $root 'logs\server.log') -Tail 20 -Encoding UTF8
    }
}
