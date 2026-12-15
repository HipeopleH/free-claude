@echo off
setlocal
cd /d "%~dp0"

rem Same app, but keeps the console so tracebacks are visible. Handy while
rem working on the host; the normal launcher is freeclaude.cmd.
python freeclaude.py
