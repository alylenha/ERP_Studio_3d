# Envia as mudanças de código do ERP para o GitHub (alylenha/ERP_Studio_3d).
# Executado pela tarefa agendada "ERP Studio 3D - Sync GitHub" (ver -Register).
#
# Uso manual:
#   powershell -ExecutionPolicy Bypass -File scripts\sync-github.ps1
# Registrar a tarefa diária (23h):
#   powershell -ExecutionPolicy Bypass -File scripts\sync-github.ps1 -Register
#
# O banco de dados, backups e o .env NUNCA são enviados: além do .gitignore,
# o script aborta se algum arquivo desse tipo estiver no commit.

param(
    [switch]$Register,
    [string]$Time = "23:00"
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$TaskName = "ERP Studio 3D - Sync GitHub"
$LogDir = Join-Path $Root "logs"
$LogFile = Join-Path $LogDir "sync-github.log"

function Write-SyncLog([string]$Message) {
    if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Force $LogDir | Out-Null }
    $line = "{0} {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message
    Add-Content -Path $LogFile -Value $line -Encoding utf8
    Write-Output $line
}

if ($Register) {
    $action = New-ScheduledTaskAction -Execute "powershell.exe" `
        -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSCommandPath`"" `
        -WorkingDirectory $Root
    $trigger = New-ScheduledTaskTrigger -Daily -At $Time
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -DontStopIfGoingOnBatteries `
        -AllowStartIfOnBatteries -RunOnlyIfNetworkAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 15)
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
        -Description "Commita e envia o código do ERP para github.com/alylenha/ERP_Studio_3d" -Force | Out-Null
    Write-Output "Tarefa '$TaskName' registrada: todo dia às $Time (roda depois, se o PC estiver desligado na hora)."
    exit 0
}

Set-Location $Root
try {
    git add -A
    $staged = @(git diff --cached --name-only)
    if ($staged.Count -eq 0) {
        Write-SyncLog "Nada mudou; nada a enviar."
    } else {
        $blocked = $staged | Where-Object { $_ -match '(\.db|\.sqlite3?|\.bak|-wal|-shm)$|(^|/)\.env$|(^|/)\.env\.(?!example$)|^backend/data/' }
        if ($blocked) {
            git reset -q
            Write-SyncLog ("ABORTADO: arquivos sensíveis no commit: " + ($blocked -join ", "))
            exit 1
        }
        $msg = "Sincronização automática ({0}, {1} arquivo(s))" -f (Get-Date -Format "yyyy-MM-dd HH:mm"), $staged.Count
        git commit -q -m $msg
        if ($LASTEXITCODE -ne 0) { throw "git commit falhou" }
        Write-SyncLog "Commit criado: $msg"
    }

    # Envia também commits locais que ainda não subiram.
    git fetch -q origin main
    $ahead = [int](git rev-list --count origin/main..HEAD)
    if ($ahead -gt 0) {
        git push -q origin main
        if ($LASTEXITCODE -ne 0) { throw "git push falhou (sem internet, login expirado ou o GitHub tem commits que não estão aqui)" }
        Write-SyncLog "Enviado ao GitHub: $ahead commit(s)."
    }
} catch {
    Write-SyncLog "ERRO: $_"
    exit 1
}
