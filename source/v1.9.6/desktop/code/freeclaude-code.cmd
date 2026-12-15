@echo off
setlocal
set "ROOT=%~dp0"
if not exist "%ROOT%node\node.exe" (
  echo freeclaude-code: node\node.exe is missing from this folder.
  exit /b 1
)
if not exist "%ROOT%code\main.mjs" (
  echo freeclaude-code: code\main.mjs is missing from this folder.
  exit /b 1
)
"%ROOT%node\node.exe" "%ROOT%code\main.mjs" %*
exit /b %ERRORLEVEL%
