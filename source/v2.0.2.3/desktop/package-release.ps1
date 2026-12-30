# Package the built freeclaude folder into a release zip + SHA256.
#
# Runtime data never belongs in a release: settings, accounts, sessions, logs
# and media live in %LOCALAPPDATA%\freeclaude. A dev run can still leave
# __pycache__ or a stray state file inside dist, so those are skipped here.

param(
  [string]$Version = "",
  [string]$Name = "freeclaude"
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $Version) {
  # Keep the archive name in lockstep with the app version in host.py.
  $hostPy = Join-Path $root "host.py"
  $match = Select-String -Path $hostPy -Pattern '^APP_VERSION\s*=\s*"([^"]+)"' | Select-Object -First 1
  if (-not $match) { throw "Could not read APP_VERSION from $hostPy; pass -Version explicitly." }
  $Version = $match.Matches[0].Groups[1].Value
}
$src = Join-Path $root "dist\$Name"
$exe = Join-Path $src "$Name.exe"
$dist = Join-Path $root "dist"
$zip = Join-Path $dist "$Name-$Version-win64.zip"
$sums = Join-Path $dist "SHA256SUMS.txt"

if (-not (Test-Path $exe)) {
  throw "Build first: $exe is missing."
}
# The release must be self-contained (bundled Node + Playwright Chromium) and
# must not ship the operator's credentials: a fresh user starts with none.
$requiredPaths = @(
  (Join-Path $src "node\node.exe"),
  (Join-Path $src "_internal\onemin\bridge.mjs"),
  (Join-Path $src "_internal\viktor\bridge.mjs"),
  (Join-Path $src "_internal\browser_agent"),
  (Join-Path $src "_internal\playwright\driver\package\.local-browsers")
)
foreach ($required in $requiredPaths) {
  if (-not (Test-Path $required)) {
    throw "Build is incomplete: $required is missing."
  }
}
$chromium = Get-ChildItem (Join-Path $src "_internal\playwright\driver\package\.local-browsers") -Recurse -Filter "*.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $chromium) {
  throw "Build is incomplete: no bundled Playwright Chromium executable was found."
}
$forbiddenNames = @(
  "dynv6_account.json", "ddnss_account.json", "fe_session.json",
  "onemin-accounts.json", "viktor-accounts.json", "onemin-auto.json",
  "media-jobs.json", "domains.json", "host.log"
)
$forbidden = Get-ChildItem $src -Recurse -File -Force -ErrorAction SilentlyContinue | Where-Object {
  $_.Name -in $forbiddenNames
}
if ($forbidden) {
  throw ("Build shipped operator state or credentials: " + (($forbidden | ForEach-Object { $_.FullName }) -join ", "))
}

# Drop an old archive so the new one never merges with it.
if (Test-Path $zip) {
  Remove-Item $zip -Force
}

$skipDir = '^(__pycache__|media|profile|chat|host)$'
$skipFile = '^(settings|infinall|state|accounts|cookies|history|ddnss_account|dynv6_account)\.json$|\.log$|\.pyc$|\.sqlite$|\.db$|\.mp3$|\.wav$|\.webm$|\.mp4$'

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$base = (Resolve-Path $src).Path

Write-Host "Packaging $src -> $zip"
$archive = [System.IO.Compression.ZipFile]::Open(
  $zip,
  [System.IO.Compression.ZipArchiveMode]::Create
)
$count = 0
try {
  Get-ChildItem $src -Recurse -File -Force | ForEach-Object {
    $rel = $_.FullName.Substring($base.Length + 1)
    if (($rel -split '\\') | Where-Object { $_ -match $skipDir }) { return }
    if ($_.Name -match $skipFile) { return }
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
      $archive,
      $_.FullName,
      "$Name\$rel",
      [System.IO.Compression.CompressionLevel]::Optimal
    ) | Out-Null
    $count++
  }
}
finally {
  $archive.Dispose()
}

$hash = (Get-FileHash $zip -Algorithm SHA256).Hash
$file = [System.IO.Path]::GetFileName($zip)
[System.IO.File]::WriteAllText($sums, "$hash  $file`r`n", [System.Text.Encoding]::ASCII)

Write-Host ""
Write-Host "Files:           $count"
Write-Host "Release archive: $zip"
Write-Host "SHA256:          $hash"
Write-Host "Checksums:       $sums"
