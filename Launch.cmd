@echo off
setlocal
cd /d "%~dp0"
if not defined CONTROL_CENTER_PORT set "CONTROL_CENTER_PORT=4178"
set "CCC_OPEN=--open"
if /i "%~1"=="--no-open" set "CCC_OPEN="
node src/server.mjs %CCC_OPEN%
if errorlevel 1 pause
