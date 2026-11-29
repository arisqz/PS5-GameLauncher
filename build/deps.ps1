# Installs the optional extras ticked on the setup page (see installer.nsh):
#   -HidHide  HidHide (Nefarius): hides the real controller from games
#   -Viiper   VIIPER (+ usbip-win2): the virtual controller games see
#   -Obs      OBS Studio: clips, screenshots and recordings
#   -YtDlp    yt-dlp: game theme music from YouTube (into -ToolsDir, the
#             launcher's data folder; see main/ytdlp.js)
#   -WebView2 Microsoft Edge WebView2 Runtime, which the Rust build draws its
#             window with (part of Windows 11; old Windows 10 may lack it)
# Each comes from the latest release on its official GitHub page. Output lines
# go to the setup's details list. Exit code: bit 1 = something failed,
# bit 2 = Windows needs a restart.

param([switch]$HidHide, [switch]$Viiper, [switch]$Obs, [switch]$YtDlp, [switch]$WebView2, [string]$ToolsDir)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue' # Invoke-WebRequest is many times slower with its progress bar
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$work = Join-Path $env:TEMP 'PS5GameLauncher-setup'
New-Item -ItemType Directory -Force -Path $work | Out-Null
$script:failed = $false
$script:restart = $false

function Say($text) { Write-Output $text }

function Get-LatestAsset([string]$repo, [scriptblock]$match) {
  $rel = Invoke-RestMethod -UseBasicParsing -Uri "https://api.github.com/repos/$repo/releases/latest" -Headers @{ 'User-Agent' = 'PS5GameLauncher-Setup' }
  $asset = $rel.assets | Where-Object $match | Select-Object -First 1
  if (-not $asset) { throw "No Windows download in the latest $repo release ($($rel.tag_name))." }
  [pscustomobject]@{ Name = $asset.name; Url = $asset.browser_download_url; Size = $asset.size; Tag = $rel.tag_name }
}

# signer: the publisher that must have signed the download (part of its certificate subject).
function Get-Download($asset, [string]$signer) {
  $file = Join-Path $work $asset.Name
  Say ("  Downloading {0} ({1:N0} MB)..." -f $asset.Name, ($asset.Size / 1MB))
  Invoke-WebRequest -UseBasicParsing -Uri $asset.Url -OutFile $file
  $sig = Get-AuthenticodeSignature -FilePath $file
  if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch $signer) {
    Remove-Item $file -Force -ErrorAction SilentlyContinue
    throw "The download isn't signed by $signer (signature: $($sig.Status)). It was not run."
  }
  $file
}

# Start a program and wait for it alone (Start-Process -Wait would also wait for
# anything it leaves running, like VIIPER's server).
function Invoke-Setup([string]$file, [string[]]$arguments, [switch]$Elevated, [int]$minutes = 15) {
  $opts = @{ FilePath = $file; PassThru = $true }
  if ($arguments) { $opts.ArgumentList = $arguments }
  if ($Elevated) { $opts.Verb = 'RunAs' } # Windows asks for permission (drivers need it)
  $p = Start-Process @opts
  if (-not $p.WaitForExit($minutes * 60 * 1000)) { throw "Setup didn't finish within $minutes minutes." }
  $p.ExitCode
}

function Test-Service([string]$name) { [bool](Get-Service -Name $name -ErrorAction SilentlyContinue) }

function Step([string]$title, [scriptblock]$body) {
  Say "$title"
  try {
    & $body
  } catch {
    $msg = $_.Exception.Message
    if ($msg -match 'canceled by the user|1223') { $msg = 'Windows permission was declined.' }
    Say "  Failed: $msg"
    $script:failed = $true
  }
}

if ($WebView2) {
  Step 'Microsoft Edge WebView2 Runtime' {
    # Microsoft's Evergreen bootstrapper: installs the runtime that matches this PC.
    $file = Get-Download ([pscustomobject]@{ Name = 'MicrosoftEdgeWebview2Setup.exe'; Url = 'https://go.microsoft.com/fwlink/p/?LinkId=2124703'; Size = 2MB }) 'Microsoft Corporation'
    Say '  Installing...'
    $code = Invoke-Setup $file @('/silent', '/install') -minutes 10
    if ($code -ne 0) { throw "WebView2 setup ended with code $code." }
    Say '  WebView2 is installed.'
  }
}

if ($HidHide) {
  Step 'HidHide' {
    $had = Test-Service 'HidHide'
    $asset = Get-LatestAsset 'nefarius/HidHide' { $_.name -match '^HidHide_.*_x64\.exe$' }
    $file = Get-Download $asset 'Nefarius'
    Say "  Installing $($asset.Tag)..."
    $code = Invoke-Setup $file @('/exenoui', '/qn', '/norestart') -Elevated
    if ($code -eq 1639) {
      # Didn't take the quiet switches: run its normal setup instead.
      $code = Invoke-Setup $file @() -Elevated
    }
    if ($code -eq 3010 -or $code -eq 1641) { $script:restart = $true }
    elseif ($code -ne 0) { throw "HidHide setup ended with code $code." }
    # Its driver only attaches to controllers after a restart.
    if (-not $had) { $script:restart = $true }
    Say '  HidHide is installed.'
  }
}

if ($Viiper) {
  Step 'VIIPER (virtual controller)' {
    $hadUsbip = Test-Service 'usbip2_ude'
    $asset = Get-LatestAsset 'Alia5/VIIPER' { $_.name -match '^viiper-windows-(amd64|x64)\.exe$' }
    $file = Get-Download $asset 'Peter Repukat'
    Say "  Installing $($asset.Tag) (it starts with Windows; USBIP comes with it)..."
    # Installs for this user (start with Windows, USBIP driver); asks for permission for the driver.
    $code = Invoke-Setup $file @('install', '--quiet', '--no-update')
    if ($code -ne 0) { throw "VIIPER setup ended with code $code." }
    if (-not $hadUsbip -and (Test-Service 'usbip2_ude')) { $script:restart = $true }
    Say '  VIIPER is installed.'
  }
}

if ($Obs) {
  Step 'OBS Studio' {
    $asset = Get-LatestAsset 'obsproject/obs-studio' { $_.name -match '^OBS-Studio-.*Windows.*Installer\.exe$' -and $_.name -notmatch 'arm64' }
    $file = Get-Download $asset 'OBS Project'
    Say "  Installing $($asset.Tag)..."
    $code = Invoke-Setup $file @('/S') -Elevated -minutes 20
    if ($code -ne 0) { throw "OBS setup ended with code $code." }
    Say '  OBS Studio is installed.'
  }
}

if ($YtDlp) {
  Step 'yt-dlp (game theme music)' {
    if (-not $ToolsDir) { $ToolsDir = Join-Path $env:APPDATA 'PS5 Game Launcher\tools' }
    $rel = Invoke-RestMethod -UseBasicParsing -Uri 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest' -Headers @{ 'User-Agent' = 'PS5GameLauncher-Setup' }
    $exe = $rel.assets | Where-Object { $_.name -eq 'yt-dlp.exe' } | Select-Object -First 1
    $sums = $rel.assets | Where-Object { $_.name -eq 'SHA2-256SUMS' } | Select-Object -First 1
    if (-not $exe -or -not $sums) { throw "No Windows download in the latest yt-dlp release ($($rel.tag_name))." }
    # yt-dlp.exe isn't code-signed: it's checked against its release's checksums instead.
    $list = (Invoke-WebRequest -UseBasicParsing -Uri $sums.browser_download_url).Content
    if ($list -is [byte[]]) { $list = [Text.Encoding]::ASCII.GetString($list) }
    $want = ([regex]::Match($list, '(?im)^([0-9a-f]{64})\s+\*?yt-dlp\.exe\s*$')).Groups[1].Value
    if (-not $want) { throw 'The yt-dlp release has no checksum for its download.' }
    $file = Join-Path $work 'yt-dlp.exe'
    Say ("  Downloading yt-dlp {0} ({1:N0} MB)..." -f $rel.tag_name, ($exe.size / 1MB))
    Invoke-WebRequest -UseBasicParsing -Uri $exe.browser_download_url -OutFile $file
    if ((Get-FileHash -Algorithm SHA256 -Path $file).Hash -ne $want.ToUpper()) {
      Remove-Item $file -Force -ErrorAction SilentlyContinue
      throw "The yt-dlp download doesn't match its checksum. It was not kept."
    }
    New-Item -ItemType Directory -Force -Path $ToolsDir | Out-Null
    Move-Item -Force -Path $file -Destination (Join-Path $ToolsDir 'yt-dlp.exe')
    Say '  yt-dlp is installed. Game Theme Music is on (Settings > Sound).'
  }
}

Remove-Item -Recurse -Force -Path $work -ErrorAction SilentlyContinue
$exit = 0
if ($script:failed) { $exit = $exit -bor 1 }
if ($script:restart) { $exit = $exit -bor 2; Say 'A restart is needed to finish.' }
exit $exit
