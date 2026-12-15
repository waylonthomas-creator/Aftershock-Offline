@echo off
title Aftershock Offline Server
cd /d "%~dp0"
set "NODE_EXE=node"
if exist "%USERPROFILE%\.unsloth\node\node.exe" set "NODE_EXE=%USERPROFILE%\.unsloth\node\node.exe"
start "Aftershock Server" "%NODE_EXE%" "%~dp0runtime\server.mjs" %*
timeout /t 1 /nobreak >nul
start "" "http://127.0.0.1:8735/runtime/index.html"
