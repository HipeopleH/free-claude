@echo off
setlocal
cd /d "%~dp0"

if exist "desktop\dist\freeclaude\freeclaude.exe" (
  start "" "desktop\dist\freeclaude\freeclaude.exe"
  exit /b 0
)

if exist "desktop\freeclaude.py" (
  call "desktop\freeclaude.cmd"
  exit /b 0
)

echo The desktop build is missing. Run desktop\build.cmd first.
pause
