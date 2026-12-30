@echo off
cd /d "%~dp0"
set PYTHONPATH=%~dp0
if "%~1"=="" (
  python infer_video.py
) else (
  python infer_video.py --video "%~1" %2 %3 %4 %5 %6 %7 %8 %9
)
