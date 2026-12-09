@echo off
setlocal
set "BASE_DIR=%USERPROFILE%\.discovery"
if not exist "%BASE_DIR%" mkdir "%BASE_DIR%"
rem The tray writes its own log to %BASE_DIR%\node.log.
"%~dp0discovery-node.exe" tray --port 3790 --host 0.0.0.0 --base-dir "%BASE_DIR%"
