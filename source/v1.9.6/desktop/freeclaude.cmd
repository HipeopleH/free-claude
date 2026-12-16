@echo off
setlocal
cd /d "%~dp0"

rem Run the desktop host without a console window. Logs land in
rem %LOCALAPPDATA%\freeclaude\host.log.
where pythonw >nul 2>nul
if errorlevel 1 (
  python freeclaude.py
) else (
  start "freeclaude" pythonw freeclaude.py
)
