@echo off
setlocal
"C:\Program Files\nodejs\node.exe" --disable-warning=ExperimentalWarning "%~dp0native_host.mjs"
