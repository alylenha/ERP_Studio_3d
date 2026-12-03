<#
.SYNOPSIS
    Remove o serviço local do Windows (tarefas agendadas e firewall).

.DESCRIPTION
    Por padrão os dados NÃO são apagados: banco, backups, .env e builds
    permanecem no projeto. Use -RemoveBuild / -RemoveVenv para limpar também
    os artefatos gerados.

    Execute em um PowerShell como Administrador:
        powershell -ExecutionPolicy Bypass -File scripts\uninstall-windows.ps1
#>
[CmdletBinding()]
param(
    [switch]$RemoveBuild,
    [switch]$RemoveVenv
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$taskName = 'Filamenta ERP'
$backupTaskName = 'Filamenta ERP - Backup'

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Abra o PowerShell como Administrador para remover as tarefas e o firewall.'
}

foreach ($name in @($taskName, $backupTaskName)) {
    $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if ($task) {
        Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $name -Confirm:$false
        Write-Host "Tarefa removida: $name"
    }
}

Get-NetFirewallRule -DisplayName 'Filamenta ERP*' -ErrorAction SilentlyContinue |
    ForEach-Object {
        Remove-NetFirewallRule -Name $_.Name
        Write-Host "Regra de firewall removida: $($_.DisplayName)"
    }

if ($RemoveBuild -and (Test-Path (Join-Path $root 'dist'))) {
    Remove-Item -Recurse -Force (Join-Path $root 'dist')
    Write-Host 'dist/ removido (rode o instalador para gerar de novo).'
}

if ($RemoveVenv -and (Test-Path (Join-Path $root 'backend\.venv'))) {
    Remove-Item -Recurse -Force (Join-Path $root 'backend\.venv')
    Write-Host 'backend/.venv removido.'
}

Write-Host "`nPronto. O banco (backend/data), os backups e o .env foram mantidos." -ForegroundColor Green
