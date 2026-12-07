# Deixa o OpenWA (node.exe) e o python 3.14 acessíveis só neste PC, mantendo o ERP na rede de casa.
# Reversível: só DESATIVA regras (não apaga) e muda a categoria da rede. Rodar como administrador.
# O comando para desfazer fica no fim do log em logs\rede-firewall-<data>.log.

$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$logDir = Join-Path $repo 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir ("rede-firewall-{0}.log" -f (Get-Date -Format 'yyyy-MM-dd_HHmmss'))

function Write-Log([string]$texto) {
    $texto | Out-File -FilePath $log -Append -Encoding utf8
}

$programas = @(
    'C:\program files\nodejs\node.exe',
    'C:\users\alyss\appdata\local\programs\python\python314\python.exe'
)

function Get-RegrasAlvo {
    $regras = Get-NetFirewallRule -Direction Inbound -Action Allow | Where-Object { $_.Enabled -eq 'True' }
    foreach ($r in $regras) {
        $prog = ($r | Get-NetFirewallApplicationFilter).Program
        if ($null -eq $prog) { continue }
        if (-not ($programas | Where-Object { $_ -ieq $prog })) { continue }
        if ($r.Profile.ToString() -notmatch 'Public|Any') { continue }
        if ($r.DisplayName -like '*Hermes*' -or $r.DisplayName -like 'Filamenta ERP*') { continue }
        [pscustomobject]@{
            Name        = $r.Name
            DisplayName = $r.DisplayName
            Profile     = $r.Profile.ToString()
            Action      = $r.Action.ToString()
            Program     = $prog
        }
    }
}

try {
    Write-Log "=== fechar-openwa-rede.ps1 em $(Get-Date -Format 's') ==="

    $wifiIp = Get-NetIPAddress -AddressFamily IPv4 | Where-Object IPAddress -eq '192.168.1.108' | Select-Object -First 1
    if (-not $wifiIp) { throw 'Não achei a interface com 192.168.1.108; nada foi alterado.' }
    $idx = $wifiIp.InterfaceIndex

    # a) Estado ANTES
    Write-Log "`n--- ANTES: perfis de rede ---"
    Write-Log (Get-NetConnectionProfile | Format-List Name, InterfaceAlias, InterfaceIndex, NetworkCategory | Out-String)
    $alvos = @(Get-RegrasAlvo)
    Write-Log "--- ANTES: regras de entrada Allow habilitadas (perfil com Public) de node.exe / python 3.14 ---"
    Write-Log ($alvos | Format-Table Name, DisplayName, Profile, Action -AutoSize | Out-String -Width 400)

    # b) Rede Wi-Fi atual como Private
    Set-NetConnectionProfile -InterfaceIndex $idx -NetworkCategory Private
    Write-Log "Set-NetConnectionProfile -InterfaceIndex $idx -NetworkCategory Private: OK"

    # c) Desativar só as regras-alvo
    foreach ($a in $alvos) {
        Disable-NetFirewallRule -Name $a.Name
        Write-Log "Desativada: $($a.Name)"
    }

    # d) Estado DEPOIS
    Write-Log "`n--- DEPOIS: perfis de rede ---"
    Write-Log (Get-NetConnectionProfile | Format-List Name, InterfaceAlias, InterfaceIndex, NetworkCategory | Out-String)
    Write-Log "--- DEPOIS: estado das regras tocadas ---"
    $depois = foreach ($a in $alvos) { Get-NetFirewallRule -Name $a.Name | Select-Object Name, DisplayName, Profile, Enabled, Action }
    Write-Log ($depois | Format-Table -AutoSize | Out-String -Width 400)

    $nomes = ($alvos | ForEach-Object { "'" + ($_.Name -replace "'", "''") + "'" }) -join ','
    Write-Log "`n--- PARA DESFAZER (PowerShell como administrador) ---"
    if ($nomes) { Write-Log "Enable-NetFirewallRule -Name $nomes" }
    Write-Log "Set-NetConnectionProfile -InterfaceIndex $idx -NetworkCategory Public"
    Write-Log "=== fim: OK ==="
}
catch {
    Write-Log "ERRO: $($_.Exception.Message)"
    Write-Log "=== fim: ERRO ==="
    exit 1
}
