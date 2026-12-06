# Starts the built launcher (dist\rust\stage) as a separate copy with its own
# data folder, to see what other people see. Your real data
# (%APPDATA%\PS5 Game Launcher) is never changed.
#
#   -Mode update       Someone who just updated: a fresh copy of your library,
#                      users, settings and artwork each time, as an older
#                      version left them (no intro or patch notes seen yet).
#                      So every start is the first start after updating: the
#                      PS5 start-up, then What's New, then the welcome screen.
#   -Mode first-start  A new install: an empty data folder each time (the last
#                      run's is deleted first), so every start is the very
#                      first one: the PS5 start-up, then the setup.
#
#   -Exe <path>        Another launcher build to start (default: dist\rust\stage).
#   -RemoteDebug       With DevTools on port 9334 (--remote-debug).
#
# Double-click simulate\Simulate Update.cmd or simulate\Simulate First Start.cmd,
# or: npm run sim:update / npm run sim:first.
# The copies keep their data in %LOCALAPPDATA%\PS5 Game Launcher Simulations.
# They don't touch "Start with Windows" (src-tauri/src/startup.rs).
param(
  [Parameter(Mandatory)] [ValidateSet('update', 'first-start')] [string]$Mode,
  [string]$Exe,
  [string]$Root = (Join-Path $env:LOCALAPPDATA 'PS5 Game Launcher Simulations'),
  [switch]$RemoteDebug
)
$ErrorActionPreference = 'Stop'

function Stop-WithMessage([string]$Text) {
  Write-Host ''
  Write-Host $Text -ForegroundColor Yellow
  exit 1
}

$project = Split-Path $PSScriptRoot -Parent
if (-not $Exe) { $Exe = Join-Path $project 'dist\rust\stage\PS5 Game Launcher.exe' }
if (-not (Test-Path $Exe)) { Stop-WithMessage "There's no launcher build at $Exe. Run npm run dist:rust first." }

# One launcher at a time: a simulation beside the real launcher would share the
# controller, the system helper and the in-game overlay with it.
$running = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -in 'PS5 Game Launcher', 'ps5-game-launcher' }
if ($running) { Stop-WithMessage 'PS5 Game Launcher is running (the real one or a simulation). Close it first (Power > Exit Launcher), then start this again.' }

$data = Join-Path $Root $Mode
$real = Join-Path $env:APPDATA 'PS5 Game Launcher'

if ($Mode -eq 'first-start') {
  if (Test-Path $data) { Remove-Item -LiteralPath $data -Recurse -Force }
  New-Item -ItemType Directory -Path $data | Out-Null
  Write-Host 'First start: an empty data folder, as after a new install.'
} else {
  if (-not (Test-Path (Join-Path $real 'settings.json'))) { Stop-WithMessage "There's no launcher data in $real to start from." }
  New-Item -ItemType Directory -Force -Path $data | Out-Null
  Write-Host 'Update: copying your launcher data (the first time takes a moment) ...'
  # Folders: mirrored (only what changed is copied after the first time).
  # Not ps5assets: the release carries its own next to the exe, and an
  # older version's install has none.
  foreach ($d in 'artwork', 'avatars', 'capture-thumbs', 'soundpacks', 'thememusic', 'tools') {
    $src = Join-Path $real $d
    $dst = Join-Path $data $d
    if (Test-Path $src) {
      robocopy $src $dst /MIR /R:1 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
      if ($LASTEXITCODE -ge 8) { Stop-WithMessage "Couldn't copy $src (robocopy $LASTEXITCODE)." }
    } elseif (Test-Path $dst) {
      Remove-Item -LiteralPath $dst -Recurse -Force
    }
  }
  # The data files: fresh each time, so the last run's changes are gone.
  Get-ChildItem -LiteralPath $data -Filter '*.json' -File | Remove-Item -Force
  Get-ChildItem -LiteralPath $real -Filter '*.json' -File | Copy-Item -Destination $data
  # As an older version left the settings: the intro (introSeen) and this
  # version's patch notes (notesSeen) not seen yet.
  $file = Join-Path $data 'settings.json'
  $settings = [System.IO.File]::ReadAllText($file) | ConvertFrom-Json
  foreach ($k in 'introSeen', 'notesSeen') { $settings.PSObject.Properties.Remove($k) }
  $json = $settings | ConvertTo-Json -Depth 64
  $null = $json | ConvertFrom-Json # (still valid)
  [System.IO.File]::WriteAllText($file, $json, (New-Object System.Text.UTF8Encoding $false))
  Write-Host 'Update: your data as an older version left it (intro and patch notes not seen yet).'
}

$launchArgs = @("`"--user-data-dir=$data`"")
if ($RemoteDebug) { $launchArgs += '--remote-debug' }
Start-Process -FilePath $Exe -ArgumentList $launchArgs | Out-Null
Write-Host "Started $Exe"
Write-Host "Data folder: $data"
