@echo off
setlocal
cd /d "%~dp0"

rem Build dist\freeclaude\freeclaude.exe. The folder is self-contained: the UI,
rem the chat backend, the lane bridges, the side-browser service, the Bundled
rem MailFarm, the Playwright headless Chromium and node.exe are all inside it.
rem No separate Node.js, Playwright or Selenium install is needed by users.
rem PyInstaller needs to be installed for the current Python.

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
rem Copy only the shipped UI assets, never stray local files from the repo root.
for %%F in (index.html app.js launcher.js mock.js slash.js create.js app.css launcher.css slash.css style.css theme.css create.css claude-ai-icon.svg claude-ai-symbol.svg claude-thinking.webp) do (
  if not exist "..\%%F" (
    echo Build failed: missing UI file ..\%%F
    pause
    exit /b 1
  )
  copy /y "..\%%F" "%STAGE%\" >nul
)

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
  --add-data "%~dp0browser_agent;browser_agent" ^
  --add-data "%~dp0onemin\bridge.mjs;onemin" ^
  --add-data "%~dp0onemin\media_samples.json;onemin" ^
  --add-data "%~dp0viktor;viktor" ^
  --collect-all playwright ^
  --collect-all cv2 ^
  --hidden-import mailfarm.api_server ^
  --hidden-import mailfarm.desktop_core ^
  --hidden-import mailfarm.dynv6_browser ^
  --hidden-import playwright_recaptcha ^
  --hidden-import playwright_recaptcha.recaptchav2 ^
  --hidden-import speech_recognition ^
  --hidden-import pydub ^
  --exclude-module torch ^
  --exclude-module torchvision ^
  --exclude-module torchaudio ^
  --exclude-module transformers ^
  --exclude-module tensorflow ^
  --exclude-module onnxruntime ^
  --exclude-module scipy ^
  --exclude-module pydantic ^
  --exclude-module pydantic_core ^
  --exclude-module tokenizers ^
  --exclude-module sentencepiece ^
  --exclude-module librosa ^
  --exclude-module numba ^
  --exclude-module llvmlite ^
  --exclude-module matplotlib ^
  --exclude-module pandas ^
  --exclude-module sklearn ^
  --exclude-module sympy ^
  --exclude-module huggingface_hub ^
  --exclude-module datasets ^
  --exclude-module accelerate ^
  --exclude-module safetensors ^
  --exclude-module tiktoken ^
  --exclude-module nltk ^
  --exclude-module spacy ^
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

rem Frozen Playwright forces PLAYWRIGHT_BROWSERS_PATH=0 and resolves the browser
rem under playwright\driver\package\.local-browsers. --collect-all ships the
rem driver only, so stage the pinned headless Chromium here or every browser
rem launch from the exe dies with "Executable doesn't exist".
%PY% "%~dp0bundle_browsers.py" "dist\freeclaude\_internal\playwright\driver\package\.local-browsers"
if errorlevel 1 (
  echo.
  echo Build failed: could not bundle the Playwright browser.
  pause
  exit /b 1
)

rem Bundle the Node runtime inside the app so users never need a system Node
rem install. The lane bridges use only Node built-ins. A release build must
rem not silently omit node.exe, so missing Node is a hard failure here.
set "NODE_EXE="
for /f "delims=" %%I in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%I"
if not defined NODE_EXE (
  if exist "dist\freeclaude\node\node.exe" (
    set "NODE_EXE=dist\freeclaude\node\node.exe"
  ) else (
    echo Build failed: Node.js was not found on PATH and dist\freeclaude\node\node.exe is missing.
    echo Install Node.js 22+ on the build PC or drop node.exe into dist\freeclaude\node, then rebuild.
    pause
    exit /b 1
  )
)
if not exist "dist\freeclaude\node" mkdir "dist\freeclaude\node"
if /i not "%NODE_EXE%"=="dist\freeclaude\node\node.exe" copy /y "%NODE_EXE%" "dist\freeclaude\node\node.exe" >nul
if not exist "dist\freeclaude\node\node.exe" (
  echo Build failed: could not place node.exe into the disk tree.
  pause
  exit /b 1
)
echo Bundled Node: %NODE_EXE%
"dist\freeclaude\node\node.exe" --version >nul 2>nul
if errorlevel 1 (
  echo Build failed: the bundled node.exe does not run.
  pause
  exit /b 1
)

> "dist\freeclaude\README.txt" echo freeclaude desktop - run freeclaude.exe
>> "dist\freeclaude\README.txt" echo Everything needed is bundled: Node.js runtime, Playwright driver plus headless Chromium, and MailFarm's local API. No separate Node.js, Playwright or Selenium install is needed.
>> "dist\freeclaude\README.txt" echo No Anthropic or OpenAI API key. The Proxy page is optional: Direct + your own VPN in Windows is recommended, and Viktor never uses a proxy. Proxy list, Crawlbase and Custom exits remain available for the 1min.ai signup browser.
>> "dist\freeclaude\README.txt" echo Crawlbase: paste the Smart AI Proxy token on the Proxy page; the token is the proxy username with a blank password and the default endpoint is smartproxy.crawlbase.com:8012.
>> "dist\freeclaude\README.txt" echo Crawlbase token: get one automatically on the Proxy page (temp.tf inbox, local Chromium signup, tested, saved encrypted and set as the active route), or paste one by hand. Crawlbase is only a proxy route.
>> "dist\freeclaude\README.txt" echo Crawlbase errors: a saved token refused with a 403 blocked account, proxyauth or route error is deleted and the Proxy page asks you to generate a new one; a pasted token that fails its probe is never saved.
>> "dist\freeclaude\README.txt" echo Startup checks run in the background without blocking the window: saved 1min.ai accounts are validated (never re-provisioned while healthy); Crawlbase is only checked when it is the selected proxy route.
>> "dist\freeclaude\README.txt" echo Settings is the control room: startup check status, 1min.ai auto-create switch (no daily cap), appearance, host and Proxy summary. Run logs start collapsed.
>> "dist\freeclaude\README.txt" echo 1min.ai auto-create is on by default: when the chosen model costs more than your best account credits, a fresh account is created, its API key verified and put first. Accounts live on the 1min.ai page.
>> "dist\freeclaude\README.txt" echo Viktor is the only chat lane: the Viktor bridge serves the model picker from saved viktor.com logins, and 1min.ai powers the Create tab only. GPTree, APIModels, Infinall and the old Capriole lane were removed in 2.0.0.
>> "dist\freeclaude\README.txt" echo Viktor auto-create is on by default: when every saved Viktor login runs out of funds, a fresh Viktor account is created through MailFarm + native Edge (one signup at a time, 45s cooldown). Toggle it on the Viktor page; drained logins are skipped by the bridge until a new account is ready.
>> "dist\freeclaude\README.txt" echo Viktor signup runs a real headed Edge window off-screen with no taskbar button (WS_EX_TOOLWINDOW), so nothing pops up while Verisoul still sees a native renderer. Set VIKTOR_SHOW_BROWSER=1 (or settings.viktor.showBrowser=true) to watch the window. Viktor ALWAYS connects directly from this PC and never uses the Proxy tab (Verisoul refuses proxied or headless sessions). If Viktor or 1min.ai is refused or rate-limited, turn on your own VPN in Windows and keep the Proxy tab on Direct. VIKTOR_HEADLESS=1 tries Edge --headless=new first; it is refused by Verisoul (signup_refused) and falls back to the hidden headed window.
>> "dist\freeclaude\README.txt" echo The Proxy page is optional and never affects Viktor. It is used only for the 1min.ai signup browser (unless Bright Data is switched on for 1min.ai). Recommended route: Direct with your own VPN on Windows; Crawlbase, the free proxy list and Custom exits remain available on the Proxy page.
>> "dist\freeclaude\README.txt" echo The 1min.ai page uses a fresh address minted by bundled MailFarm (throwaway inboxes.com inbox behind a live *.ddnss.eu host with Forward Email MX/TXT), signs up at 1min.ai, and verifies the login with the emailed password. A fresh install ships no accounts or credentials: MailFarm creates its own ddnss account automatically (headless-browser signup, no captcha key).
>> "dist\freeclaude\README.txt" echo Crawlbase uses HTTP smartproxy.crawlbase.com:8012 by default (HTTPS 8013 also works); Custom exits can tick TLS for providers that only answer HTTPS on the proxy port.
>> "dist\freeclaude\README.txt" echo The Bright Data tab is for 1min.ai only: it stores the Scraping Browser zone username, password, CDP host and rotation setting, tests the exit IP, and has a switch that chooses between Bright Data CDP and the default Proxy page route (off uses the Proxy page).
>> "dist\freeclaude\README.txt" echo The Setup page is one guided 5-step run: check the proxy route (optional; Direct is fine and a missing or failing proxy falls back to Direct automatically), MailFarm (automatic ddnss account and a live *.ddnss.eu domain, no captcha key needed), create a 1min.ai account, create a Viktor account (always direct), then check saved accounts and services.
>> "dist\freeclaude\README.txt" echo Secrets are encrypted with Windows DPAPI; Test route shows the real exit IP and status.
>> "dist\freeclaude\README.txt" echo Help has Generate status report: a sanitized report (no secrets, masked emails) you can copy or download, plus quick fixes and data/log folders.
>> "dist\freeclaude\README.txt" echo Data and settings: %%LOCALAPPDATA%%\freeclaude (created fresh on first run)
>> "dist\freeclaude\README.txt" echo MailFarm is bundled: freeclaude starts its local API on 127.0.0.1:8765 with state in %%LOCALAPPDATA%%\freeclaude\mailfarm, so no separate MailFarm install is needed. Viktor signups use MailFarm addresses; the MailFarm page manages the ddnss account and domains (legacy dynv6 zones stay supported; VoidCaptcha key optional). The Create tab uses 1min.ai only.
>> "dist\freeclaude\README.txt" echo The chat opens in its own app window; the control center is inside it.
>> "dist\freeclaude\README.txt" echo freeclaude is an independent, unofficial client.

rem Ship the changelog beside the app so the zip is self-describing.
if exist "%~dp0release\RELEASE_NOTES.txt" (
  copy /y "%~dp0release\RELEASE_NOTES.txt" "dist\freeclaude\RELEASE_NOTES.txt" >nul
)

echo.
echo Built: dist\freeclaude\freeclaude.exe
exit /b 0
