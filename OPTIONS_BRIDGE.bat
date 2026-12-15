@echo off
cd /d "%~dp0bridge-v4"
powershell.exe -NoProfile -File "scripts\start-bridge.ps1" -Options
pause
