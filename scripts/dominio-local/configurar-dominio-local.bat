@echo off
REM Cria os nomes erp.patoboia.local e openwa.patoboia.local neste PC (pede UAC).
REM Para remover: configurar-dominio-local.bat -Remover
REM Em outro PC Windows: configurar-dominio-local.bat -Ip 192.168.1.108
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0configurar-dominio-local.ps1" %*
