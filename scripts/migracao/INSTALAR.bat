@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
set PYTHONUTF8=1

echo.
echo  ==========================================
echo   ERP PatoBoia - Instalacao a partir do pacote
echo  ==========================================
echo.

set "PY="
where py >nul 2>nul && set "PY=py -3"
if not defined PY (
  where python >nul 2>nul && set "PY=python"
)
if not defined PY (
  echo  Python 3.10+ nao encontrado.
  echo  Instale em https://www.python.org/downloads/ marcando "Add python.exe to PATH"
  echo  e rode este arquivo de novo.
  pause
  exit /b 1
)

set "DESTINO=C:\ERP_patoboiaFinan"
set /p "DESTINO=Pasta de instalacao [%DESTINO%]: "

%PY% restaurar_tudo.py --destino "%DESTINO%" --instalar-deps %*
set "CODE=%ERRORLEVEL%"
echo.
if "%CODE%"=="0" (
  echo  Pronto. Para subir o ERP: abra "%DESTINO%\start.bat"
  echo  Para instalar como servico: veja o README.md deste pacote.
) else (
  echo  A instalacao parou com erro ^(codigo %CODE%^). Leia a mensagem acima.
  echo  Se ja existe um ERP nessa pasta, rode: %PY% restaurar_tudo.py --destino "%DESTINO%" --sobrescrever --instalar-deps
)
echo.
pause
exit /b %CODE%
