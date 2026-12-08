@echo off
setlocal
set "BASE_DIR=%USERPROFILE%\.mission-control"
if not exist "%BASE_DIR%" mkdir "%BASE_DIR%"
"%~dp0mission-control-node.exe" serve --port 3790 --host 0.0.0.0 --base-dir "%BASE_DIR%" >> "%BASE_DIR%\node.log" 2>&1
