@echo off
setlocal
set "ACTION=%~1"
if not defined ACTION set "ACTION=start"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0coza.ps1" "%ACTION%"
set "RESULT=%ERRORLEVEL%"
if "%~1"=="" pause
exit /b %RESULT%
