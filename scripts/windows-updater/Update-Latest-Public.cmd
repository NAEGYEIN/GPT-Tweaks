@echo off
setlocal
set "PSModulePath="
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0Update-ChatGPT-Tweaks.ps1"
set "RC=%ERRORLEVEL%"
pause
exit /b %RC%
