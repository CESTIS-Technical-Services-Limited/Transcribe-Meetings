@echo off
rem VoiceScript Studio - start on Windows. Double-click this file.
rem The first launch downloads a private copy of Node.js into launcher\runtime
rem (unless Node.js 18+ is installed already), then the AI engine and the models
rem you choose. After that the app runs without internet.
setlocal EnableExtensions
title VoiceScript Studio
cd /d "%~dp0"
set "NODE_VERSION=v24.24.0"
set "RUNTIME=%~dp0launcher\runtime"
if defined HTTPS_PROXY set "NODE_USE_ENV_PROXY=1"
if defined HTTP_PROXY set "NODE_USE_ENV_PROXY=1"
set "NODE="

if exist "%RUNTIME%\node.exe" (
  "%RUNTIME%\node.exe" -e "process.exit(+process.versions.node.split('.')[0]>=18?0:1)" >nul 2>nul && set "NODE=%RUNTIME%\node.exe"
)
if not defined NODE (
  where node >nul 2>nul && node -e "process.exit(+process.versions.node.split('.')[0]>=18?0:1)" >nul 2>nul && set "NODE=node"
)
if not defined NODE (
  echo.
  echo First launch: downloading Node.js %NODE_VERSION% into launcher\runtime.
  echo It is used only by VoiceScript and nothing is installed on the system.
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0launcher\get-node.ps1" -Version "%NODE_VERSION%" -Dest "%RUNTIME%"
  if errorlevel 1 goto failed
  set "NODE=%RUNTIME%\node.exe"
)
if not exist "%RUNTIME%\node.exe" if not "%NODE%"=="node" goto failed

"%NODE%" "%~dp0launcher\server.mjs" %*
if errorlevel 1 goto failed
exit /b 0

:failed
echo.
echo VoiceScript Studio could not start - see the messages above.
echo The first launch needs an internet connection.
pause
exit /b 1
