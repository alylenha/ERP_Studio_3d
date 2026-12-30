# Publica o ERP no Railway. Abra pelo PUBLICAR.bat (dois cliques).
#
# Pode rodar de novo a qualquer momento: o que já existe é aproveitado. Os dados
# do PC só são enviados na primeira vez, ou se você confirmar por escrito.
$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$Tools = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'ERP-PatoBoia\railway'
$Marker = Join-Path $Root 'backend\data\railway-publicado.txt'
$Service = 'erp'
$Port = 8080
Set-Location $Root
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

function Step($Text) { Write-Host "`n==> $Text" -ForegroundColor Cyan }
function Stop-With($Text) { Write-Host "`nERRO: $Text" -ForegroundColor Red; exit 1 }

# Roda o comando do Railway mostrando tudo na janela (login e perguntas funcionam).
function Invoke-Rw {
    & $script:Rw @args
    if ($LASTEXITCODE -ne 0) { Stop-With "o comando 'railway $($args[0])' falhou. Nada foi apagado; rode de novo depois de ver a mensagem acima." }
}
# Roda em silêncio e devolve o texto; $script:Ok diz se deu certo.
function Get-Rw {
    $ErrorActionPreference = 'Continue'
    $text = & $script:Rw @args 2>$null
    $script:Ok = ($LASTEXITCODE -eq 0)
    return ($text -join "`n")
}

function Read-DotEnv($Name, $Default) {
    $file = Join-Path $Root '.env'
    if (Test-Path $file) {
        foreach ($line in [IO.File]::ReadAllLines($file)) {
            if ($line -match "^\s*(export\s+)?$Name\s*=\s*(.*?)\s*$") {
                $value = $Matches[2].Trim('"', "'")
                if ($value) { return $value }
            }
        }
    }
    return $Default
}

function Read-Password {
    while ($true) {
        $first = Read-Host 'Crie a senha de acesso do ERP online (14 ou mais letras, números ou símbolos, sem acento)' -AsSecureString
        $second = Read-Host 'Digite a mesma senha outra vez' -AsSecureString
        $a = (New-Object Net.NetworkCredential('', $first)).Password
        $b = (New-Object Net.NetworkCredential('', $second)).Password
        if ($a -cne $b) { Write-Host 'As duas não são iguais. Tente de novo.' -ForegroundColor Yellow; continue }
        if ($a -notmatch '^[\x21-\x7E]{14,}$') { Write-Host 'Use 14 ou mais caracteres, sem acento e sem espaço.' -ForegroundColor Yellow; continue }
        return $a
    }
}

# A senha vai pela entrada padrão, sem quebra de linha: não aparece na lista de
# processos nem fica gravada no PC.
function Set-SecretVariable($Name, $Value) {
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $script:Rw
    $info.Arguments = "variable set $Name --stdin --skip-deploys --service $Service"
    $info.WorkingDirectory = $Root
    $info.UseShellExecute = $false
    $info.RedirectStandardInput = $true
    # Com o console em UTF-8, o Windows PowerShell poria um BOM antes da senha.
    $encoding = [Console]::InputEncoding
    [Console]::InputEncoding = [Text.Encoding]::ASCII
    try { $process = [Diagnostics.Process]::Start($info) } finally { [Console]::InputEncoding = $encoding }
    $bytes = [Text.Encoding]::ASCII.GetBytes($Value)
    $process.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
    $process.StandardInput.Close()
    $process.WaitForExit()
    if ($process.ExitCode -ne 0) { Stop-With 'não consegui gravar a senha no Railway.' }
}

function Get-Status($Url, $Credential) {
    try {
        $headers = @{}
        if ($Credential) { $headers['Authorization'] = 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes($Credential)) }
        return [int](Invoke-WebRequest -Uri $Url -Headers $headers -UseBasicParsing -TimeoutSec 20).StatusCode
    } catch {
        if ($_.Exception.Response) { return [int]$_.Exception.Response.StatusCode }
        return 0
    }
}
function Wait-Online($Url) {
    for ($i = 0; $i -lt 60; $i++) {
        if ((Get-Status "$Url/api/health") -eq 200) { return }
        Start-Sleep -Seconds 5
    }
    Stop-With "o ERP não respondeu em $Url. Veja o motivo com: railway logs"
}

Step 'Preparando o programa do Railway'
$npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $npm) { $npm = Get-Command npm -ErrorAction SilentlyContinue }
$python = Join-Path $Root 'backend\.venv\Scripts\python.exe'
if ($env:ERP_PYTHON) { $python = $env:ERP_PYTHON }
if (-not (Test-Path $python)) { Stop-With "não achei o Python do ERP em $python." }
$Rw = $env:ERP_RAILWAY
if (-not $Rw) {
    if (-not $npm) { Stop-With 'o Node.js não está instalado neste PC (https://nodejs.org).' }
    $Rw = Join-Path $Tools 'node_modules\@railway\cli\bin\railway.exe'
    if (-not (Test-Path $Rw)) {
        New-Item -ItemType Directory -Force $Tools | Out-Null
        & $npm.Source install --prefix $Tools --no-audit --no-fund '@railway/cli@5.91.2'
        if (-not (Test-Path $Rw)) { Stop-With 'a instalação do programa do Railway falhou.' }
    }
}

Step 'Entrando na sua conta do Railway (abre o navegador; crie a conta grátis se ainda não tiver)'
$null = Get-Rw whoami
if (-not $Ok) { Invoke-Rw login }

Step 'Projeto e serviço'
$null = Get-Rw status --json
if (-not $Ok) { Invoke-Rw init --name erp-patoboia }
$services = Get-Rw service list --json
if (-not $Ok) { Stop-With 'não consegui listar os serviços do projeto.' }
if ($services -notmatch "`"name`"\s*:\s*`"$Service`"") { Invoke-Rw add --service $Service }
Invoke-Rw service link $Service

Step 'Disco permanente'
$volumes = Get-Rw volume list --json
if (-not $Ok) { Stop-With 'não consegui listar os volumes.' }
if ($volumes -notmatch '"/data"') { Invoke-Rw volume --service $Service add --mount-path /data }

Step 'Usuário e senha'
$user = Read-DotEnv 'APP_AUTH_USER' 'filamenta'
$first = -not (Test-Path $Marker)
$password = $null
if ($first -or (Read-Host 'Trocar a senha do ERP online? (S/N)') -match '^[sS]') {
    $password = Read-Password
    Set-SecretVariable 'APP_AUTH_PASSWORD' $password
}
Invoke-Rw variable set --skip-deploys --service $Service "PORT=$Port" "APP_AUTH_USER=$user" "APP_USER_ID=$(Read-DotEnv 'APP_USER_ID' 'local')" "APP_USER_NAME=$(Read-DotEnv 'APP_USER_NAME' 'Dono local')"

Step 'Enviando o programa (sem banco, sem .env e sem backups)'
Invoke-Rw up --ci --service $Service

Step 'Endereço'
$domains = Get-Rw domain list --service $Service --json
if ($domains -notmatch '[a-z0-9-]+\.up\.railway\.app') {
    Invoke-Rw domain --service $Service --port $Port
    $domains = Get-Rw domain list --service $Service --json
}
if ($domains -notmatch '[a-z0-9-]+\.up\.railway\.app') { Stop-With 'o Railway não informou o endereço.' }
$url = 'https://' + $Matches[0]
Write-Host "Esperando $url responder..."
Wait-Online $url
if ((Get-Status "$url/api/session") -ne 401) { Stop-With 'o ERP respondeu sem pedir senha. Os dados NÃO foram enviados.' }

$send = $first
if (-not $first) {
    Write-Host "`nOs dados já foram enviados em: $(Get-Content $Marker -TotalCount 1)" -ForegroundColor Yellow
    $send = (Read-Host 'Para SUBSTITUIR os dados da nuvem pelos do PC, digite SUBSTITUIR. Para manter, só Enter') -ceq 'SUBSTITUIR'
}
if ($send) {
    Step 'Levando os dados do PC'
    $temp = Join-Path ([IO.Path]::GetTempPath()) ('erp-' + [Guid]::NewGuid().ToString('N'))
    try {
        & $python (Join-Path $PSScriptRoot 'copiar_dados.py') $temp
        if ($LASTEXITCODE -ne 0) { Stop-With 'a cópia dos dados falhou; nada foi enviado.' }
        Invoke-Rw service files upload $temp /data/importar --overwrite
        $ready = Join-Path $temp 'PRONTO'
        [IO.File]::WriteAllText($ready, 'ok')
        Invoke-Rw service files upload $ready /data/importar/PRONTO --overwrite
        Invoke-Rw restart --service $Service --yes
        Start-Sleep -Seconds 10
        Wait-Online $url
        $left = Get-Rw service files list /data --json
        if (-not $Ok -or $left -match '"importar"') { Stop-With 'os dados foram enviados, mas a importação não terminou. Veja: railway logs' }
        [IO.File]::WriteAllText($Marker, "$(Get-Date -Format 'dd/MM/yyyy HH:mm')`r`n$url`r`n")
    } finally {
        if (Test-Path $temp) { Remove-Item -Recurse -Force $temp }
    }
}
if ($password -and (Get-Status "$url/api/session" "${user}:$password") -ne 200) { Stop-With 'o ERP não aceitou a senha nova. Rode de novo e troque a senha.' }

Write-Host "`nPRONTO. O ERP está online em $url" -ForegroundColor Green
Write-Host "Usuário: $user"
Write-Host 'Daqui em diante, lance tudo pelo endereço online. O que for lançado no PC não aparece lá.'
if (-not $env:ERP_RAILWAY) { Start-Process $url }
