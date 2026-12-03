# Sobe o servidor em segundo plano (usado pela tarefa agendada do Windows).
# Logs: logs/server.log (saída) e logs/server.err.log (erros).
# A execução anterior fica em server.1.log / server.err.1.log.
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$logDir = Join-Path $root 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

$stdout = Join-Path $logDir 'server.log'
$stderr = Join-Path $logDir 'server.err.log'
foreach ($path in @($stdout, $stderr)) {
    if (Test-Path $path) {
        Move-Item -Force $path ($path -replace '\.log$', '.1.log')
    }
}

$env:PYTHONUTF8 = '1'
$env:PYTHONUNBUFFERED = '1'

$python = Join-Path $root 'backend\.venv\Scripts\python.exe'
if (-not (Test-Path $python)) {
    $python = 'python'
}

$run = Join-Path $root 'run.py'
$process = Start-Process `
    -FilePath $python `
    -ArgumentList "`"$run`" --no-build" `
    -WorkingDirectory $root `
    -NoNewWindow `
    -PassThru `
    -RedirectStandardOutput $stdout `
    -RedirectStandardError $stderr

$process.WaitForExit()
exit $process.ExitCode
