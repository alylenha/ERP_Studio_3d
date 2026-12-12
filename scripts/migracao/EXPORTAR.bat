@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0\..\.."
set PYTHONUTF8=1
if exist "backend\.venv\Scripts\python.exe" (
  "backend\.venv\Scripts\python.exe" scripts\migracao\exportar_tudo.py %*
) else (
  python scripts\migracao\exportar_tudo.py %*
)
set "CODE=%ERRORLEVEL%"
echo.
pause
exit /b %CODE%
