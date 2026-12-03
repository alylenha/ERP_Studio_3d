@echo off
setlocal
cd /d "%~dp0"

set PYTHONUTF8=1
set PYTHONUNBUFFERED=1

echo.
echo  ==========================================
echo   ERP Filamenta
echo  ==========================================
echo.
echo  Encerrando o servidor anterior, se houver...
echo.

if exist "backend\.venv\Scripts\python.exe" (
  "backend\.venv\Scripts\python.exe" run.py %*
) else (
  python run.py %*
)

set "CODE=%ERRORLEVEL%"

echo.
echo  O servidor foi encerrado.
if not "%CODE%"=="0" echo  (codigo %CODE% - se houve erro, a mensagem esta acima)
echo.
echo  Pressione qualquer tecla para fechar.
pause >nul
exit /b %CODE%
