@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo [Error] Node.js not found. Please install Node.js 18+ first.
  pause
  exit /b 1
)
echo Starting NeoteAI Data Viewer (close this window to stop local tactile-force server)...
node tools\serve.mjs --open
if errorlevel 1 pause
