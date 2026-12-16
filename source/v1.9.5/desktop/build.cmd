@echo off
setlocal
cd /d "%~dp0"

rem Build dist\freeclaude\freeclaude.exe. The folder is self-contained: the UI,
rem the chat backend, the lane bridges, the side-browser service and (when
rem available) node.exe are all inside it. PyInstaller needs to be installed for
rem the current Python.

rem Pick a real Python. The Microsoft Store alias named "python" is not one.
set "PY="
py -3.14 -c "import sys" >nul 2>nul && set "PY=py -3.14"
if not defined PY py -3 -c "import sys" >nul 2>nul && set "PY=py -3"
if not defined PY python -c "import sys" >nul 2>nul && set "PY=python"
if not defined PY (
  echo Python 3 was not found.
  pause
  exit /b 1
)

%PY% -m PyInstaller --version >nul 2>nul
if errorlevel 1 (
  echo Installing PyInstaller for the current user...
  %PY% -m pip install --user --quiet pyinstaller
  if errorlevel 1 (
    echo Could not install PyInstaller.
    pause
    exit /b 1
  )
)

%PY% make_icon.py
if errorlevel 1 (
  echo Could not generate the icon.
  pause
  exit /b 1
)

set "STAGE=%TEMP%\freeclaude-ui-stage"
if exist "%STAGE%" rmdir /s /q "%STAGE%"
mkdir "%STAGE%"
copy /y "..\index.html" "%STAGE%" >nul
copy /y "..\*.js" "%STAGE%" >nul
copy /y "..\*.css" "%STAGE%" >nul
copy /y "..\*.svg" "%STAGE%" >nul
copy /y "..\*.webp" "%STAGE%" >nul

rem The CodeByAI lane ships its scripts only. Accounts and the Edge profile are
rem runtime data and belong in %LOCALAPPDATA%\freeclaude, never in the exe.
set "CBAI_STAGE=%TEMP%\freeclaude-cbai-stage"
if exist "%CBAI_STAGE%" rmdir /s /q "%CBAI_STAGE%"
mkdir "%CBAI_STAGE%"
copy /y "%~dp0codebyai\*.mjs" "%CBAI_STAGE%" >nul
if exist "%~dp0codebyai\README.md" copy /y "%~dp0codebyai\README.md" "%CBAI_STAGE%" >nul

rem Backend compiled caches embed the absolute source path, which carries the
rem build machine's user name. Ship source only; Python rebuilds the caches.
set "BACKEND_STAGE=%TEMP%\freeclaude-backend-stage"
if exist "%BACKEND_STAGE%" rmdir /s /q "%BACKEND_STAGE%"
robocopy "%~dp0backend" "%BACKEND_STAGE%" /E /XD __pycache__ /NFL /NDL /NJH /NJS /NP >nul
if errorlevel 8 (
  echo Could not stage the backend sources.
  pause
  exit /b 1
)

set "WORK=%TEMP%\freeclaude-host-build"
if exist "%WORK%" rmdir /s /q "%WORK%"
mkdir "%WORK%"

%PY% -m PyInstaller --noconfirm --clean --onedir --windowed --noupx ^
  --name freeclaude ^
  --paths "%~dp0backend" ^
  --icon "%~dp0freeclaude.ico" ^
  --add-data "%STAGE%;ui" ^
  --add-data "%BACKEND_STAGE%;backend" ^
  --add-data "%~dp0infinall;infinall" ^
  --add-data "%~dp0browser_agent;browser_agent" ^
  --add-data "%~dp0gptree;gptree-node" ^
  --add-data "%CBAI_STAGE%;codebyai" ^
  --add-data "%~dp0freeclaude.ico;." ^
  --workpath "%WORK%" ^
  --specpath "%WORK%" ^
  freeclaude.py

if errorlevel 1 (
  echo.
  echo Build failed.
  pause
  exit /b 1
)

rem Ship the Node runtime when this PC has one, so the result does not depend
rem on a system install. The bridge uses only Node built-ins.
set "NODE_EXE="
for /f "delims=" %%I in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%I"
if defined NODE_EXE (
  if not exist "dist\freeclaude\node" mkdir "dist\freeclaude\node"
  copy /y "%NODE_EXE%" "dist\freeclaude\node\node.exe" >nul
  echo Bundled Node: %NODE_EXE%
) else (
  echo Node was not found on PATH. Install Node.js or drop node.exe into dist\freeclaude\node.
)

> "dist\freeclaude\README.txt" echo freeclaude desktop - run freeclaude.exe
>> "dist\freeclaude\README.txt" echo No Anthropic or OpenAI API key. Pick Direct, the free proxy list, SimplyProxies, or a Custom exit on the Proxy page.
>> "dist\freeclaude\README.txt" echo SimplyProxies: paste the dashboard username and password; port 6889 is the TLS endpoint and the exit IP rotates upstream.
>> "dist\freeclaude\README.txt" echo One proxy route serves every lane: Infinall, CodeByAI signup and GPTree signup.
>> "dist\freeclaude\README.txt" echo Custom exits can tick TLS to the proxy for providers that only answer HTTPS on the proxy port.
>> "dist\freeclaude\README.txt" echo Infinall account creation and model selection are paused while its servers are down.
>> "dist\freeclaude\README.txt" echo Secrets are encrypted with Windows DPAPI; Test route shows the real exit IP and status.
>> "dist\freeclaude\README.txt" echo Open Connections to attach OpenCode, Continue or Aider.
>> "dist\freeclaude\README.txt" echo The CodeByAI tab creates an account with a disposable inbox and stores the key in the app data folder; Edge runs headless, so no browser window opens; its models appear in the chat picker.
>> "dist\freeclaude\README.txt" echo Data and settings: %%LOCALAPPDATA%%\freeclaude (created fresh on first run)
>> "dist\freeclaude\README.txt" echo The chat opens in its own app window; the control center is inside it.
>> "dist\freeclaude\README.txt" echo freeclaude is an independent, unofficial client.

rem Ship the changelog beside the app so the zip is self-describing.
if exist "%~dp0release\RELEASE_NOTES.txt" (
  copy /y "%~dp0release\RELEASE_NOTES.txt" "dist\freeclaude\RELEASE_NOTES.txt" >nul
)

rem The terminal front end. It is the real Claude Code shell plus the
rem freeclaude adapter; node.exe is already beside it. No npm install.
if exist "%~dp0code\main.mjs" (
  if defined NODE_EXE if exist "%~dp0code\claude\cli.js" "%NODE_EXE%" "%~dp0code\patch-claude.mjs"
  if exist "dist\freeclaude\code" rmdir /s /q "dist\freeclaude\code"
  xcopy /e /i /y /q "%~dp0code" "dist\freeclaude\code" >nul
  > "dist\freeclaude\freeclaude-code.cmd" echo @echo off
  >> "dist\freeclaude\freeclaude-code.cmd" echo "%%~dp0node\node.exe" "%%~dp0code\main.mjs" %%*
  >> "dist\freeclaude\README.txt" echo freeclaude-code.cmd opens the terminal coding TUI, the Claude Code shell. Run it once and "freeclaude-code" works in any terminal.
  echo Bundled freeclaude-code: dist\freeclaude\freeclaude-code.cmd
)

echo.
echo Built: dist\freeclaude\freeclaude.exe
exit /b 0
