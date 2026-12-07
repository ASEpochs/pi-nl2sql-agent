@echo off
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js 24 or newer is required. Add it to PATH, then try again.
  exit /b 1
)
node scripts\web-control.mjs start
if errorlevel 1 exit /b 1
start "" "http://127.0.0.1:5173"
