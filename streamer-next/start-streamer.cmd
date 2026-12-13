@echo off
rem Installs packages on first run, then starts streamer-next. Keep this window open while streaming.
cd /d "%~dp0"
if not exist node_modules (
  echo Installing packages...
  call npm ci --no-audit --no-fund || (echo npm ci failed & pause & exit /b 1)
)
if not exist streamer.env (
  echo Missing streamer.env - copy it from the laptop first.
  pause
  exit /b 1
)
title Senbo streamer (next)
node index.js
pause
