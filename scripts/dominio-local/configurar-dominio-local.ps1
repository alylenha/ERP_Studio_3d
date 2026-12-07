<#
.SYNOPSIS
    Cria (ou remove) os nomes locais do ERP e do OpenWA no arquivo hosts deste PC.

.DESCRIPTION
    Depois de rodar, abra no navegador:
        http://erp.patoboia.local:3000
        http://openwa.patoboia.local:2785
    Não mexe em firewall, roteador nem portas. Faz backup do hosts antes de gravar.
    Pede permissão de administrador (UAC) porque o hosts é protegido pelo Windows.

.PARAMETER Ip
    Para onde os nomes apontam. Padrão 127.0.0.1 (o próprio PC onde o ERP e o OpenWA rodam).
    Em OUTRO PC Windows da rede, use o IP do PC do ERP, ex.: -Ip 192.168.1.108

.PARAMETER Remover
    Tira as linhas criadas por este script e não cria nada.

.EXAMPLE
    .\configurar-dominio-local.ps1
    .\configurar-dominio-local.ps1 -Ip 192.168.1.108
    .\configurar-dominio-local.ps1 -Remover
#>
param(
    [string]$Ip = '127.0.0.1',
    [string]$Nomes = 'erp.patoboia.local,openwa.patoboia.local',
    [switch]$Remover,
    [switch]$Pausar
)

$ErrorActionPreference = 'Stop'
$inicio = '# >>> ERP PatoBoia - dominio local (gerado por configurar-dominio-local.ps1)'
$fim    = '# <<< ERP PatoBoia - dominio local'
$hosts  = Join-Path $env:SystemRoot 'System32\drivers\etc\hosts'

function Sair([int]$codigo) {
    if ($Pausar) { [void](Read-Host 'Pressione Enter para fechar') }
    exit $codigo
}

# --- validação -------------------------------------------------------------
$listaNomes = @($Nomes -split '[,; ]+' | Where-Object { $_ } | ForEach-Object { $_.Trim().ToLowerInvariant() })
foreach ($n in $listaNomes) {
    if ($n -notmatch '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$') {
        Write-Host "Nome inválido: $n" -ForegroundColor Red; Sair 1
    }
}
$ipObj = $null
if (-not [System.Net.IPAddress]::TryParse($Ip, [ref]$ipObj) -or $ipObj.AddressFamily -ne 'InterNetwork') {
    Write-Host "IP inválido (use IPv4): $Ip" -ForegroundColor Red; Sair 1
}
# Só loopback ou rede privada: o domínio é local, nunca aponta para a internet.
$b = $ipObj.GetAddressBytes()
$privado = ($b[0] -eq 127) -or ($b[0] -eq 10) -or ($b[0] -eq 192 -and $b[1] -eq 168) -or ($b[0] -eq 172 -and $b[1] -ge 16 -and $b[1] -le 31)
if (-not $privado) {
    Write-Host "O IP $Ip não é da rede local (127.x, 10.x, 172.16-31.x ou 192.168.x). Nada foi alterado." -ForegroundColor Red; Sair 1
}

# --- elevação --------------------------------------------------------------
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) {
    Write-Host 'Pedindo permissão de administrador para editar o arquivo hosts...'
    $argumentos = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"",
                    '-Ip', $Ip, '-Nomes', "`"$($listaNomes -join ',')`"", '-Pausar')
    if ($Remover) { $argumentos += '-Remover' }
    try {
        Start-Process -FilePath 'powershell.exe' -ArgumentList $argumentos -Verb RunAs | Out-Null
    } catch {
        Write-Host 'Permissão negada. Nada foi alterado.' -ForegroundColor Yellow
    }
    exit 0
}

# --- backup + edição -------------------------------------------------------
$carimbo = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup  = "$hosts.bak-patoboia-$carimbo"
Copy-Item -LiteralPath $hosts -Destination $backup -Force
Write-Host "Backup do hosts: $backup"

$linhas = [System.IO.File]::ReadAllLines($hosts)
$novas  = New-Object System.Collections.Generic.List[string]
$dentro = $false
foreach ($l in $linhas) {
    if ($l -eq $inicio) { $dentro = $true; continue }
    if ($dentro) { if ($l -eq $fim) { $dentro = $false }; continue }
    $novas.Add($l)
}
# tira linhas em branco sobrando no fim
while ($novas.Count -gt 0 -and [string]::IsNullOrWhiteSpace($novas[$novas.Count - 1])) { $novas.RemoveAt($novas.Count - 1) }

# avisa se algum nome já aparece fora do bloco (não mexe nessas linhas)
foreach ($n in $listaNomes) {
    $conflito = $novas | Where-Object { $_ -notmatch '^\s*#' -and ($_ -split '\s+') -contains $n }
    if ($conflito) { Write-Host "Atenção: '$n' já aparece no hosts fora do bloco do ERP: $conflito" -ForegroundColor Yellow }
}

if (-not $Remover) {
    $novas.Add('')
    $novas.Add($inicio)
    foreach ($n in $listaNomes) { $novas.Add(('{0,-15} {1}' -f $Ip, $n)) }
    $novas.Add($fim)
}

$utf8SemBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($hosts, (($novas -join "`r`n") + "`r`n"), $utf8SemBom)
ipconfig /flushdns | Out-Null

if ($Remover) {
    Write-Host 'Nomes locais do ERP removidos do hosts.' -ForegroundColor Green
    Sair 0
}

Write-Host "Hosts atualizado: $($listaNomes -join ', ') -> $Ip" -ForegroundColor Green

# --- teste -----------------------------------------------------------------
$testes = @(
    @{ Nome = 'ERP';    Url = 'http://erp.patoboia.local:3000/api/health' },
    @{ Nome = 'OpenWA'; Url = 'http://openwa.patoboia.local:2785/api/health' }
)
foreach ($t in $testes) {
    $hostDoTeste = ([Uri]$t.Url).Host
    if ($listaNomes -notcontains $hostDoTeste) { continue }
    try {
        $r = Invoke-WebRequest -Uri $t.Url -UseBasicParsing -TimeoutSec 4
        Write-Host ("  {0,-7} OK   {1}" -f $t.Nome, ($t.Url -replace '/api/health$', '')) -ForegroundColor Green
    } catch {
        Write-Host ("  {0,-7} sem resposta em {1} (o programa está ligado?)" -f $t.Nome, ($t.Url -replace '/api/health$', '')) -ForegroundColor Yellow
    }
}
Write-Host "Nome mDNS deste PC (para celulares, sem configurar nada): $($env:COMPUTERNAME.ToLowerInvariant()).local"
Sair 0
