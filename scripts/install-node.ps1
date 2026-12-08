# Installs, updates, or uninstalls Mission Control Node on a Windows telescope PC.
#
# In PowerShell:
#   powershell -ExecutionPolicy Bypass -File .\install-node.ps1
#
# Re-run to update. Data lives in %USERPROFILE%\.mission-control and the service runs hidden on
# port 3790. Pass -Open to launch the one-click web UI after setup, or -Uninstall to remove.

param(
  [int]$Port = 3790,
  [string]$BaseDir = (Join-Path $HOME ".mission-control"),
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA "mission-control-node"),
  [string]$ReleaseUrl = "",
  [string]$RepoUrl = "https://github.com/rbrick/mission-control-v2.git",
  [string]$Branch = "main",
  [string]$TaskName = "Mission Control Node",
  [string]$AstrocamRepository = "rbrick/astrocam-rtsp",
  [switch]$FromSource,
  [switch]$SkipCameraInstall,
  [switch]$NoAutoStart,
  [switch]$Open,
  [switch]$Uninstall,
  [switch]$PurgeData
)

$ErrorActionPreference = "Stop"
$VitePlusBin = Join-Path $env:LOCALAPPDATA "vite-plus\bin"
$SourceDir = Join-Path $InstallDir "src"
$DistDir = Join-Path $InstallDir "dist"
$WebDir = Join-Path $InstallDir "web"
$BinDir = Join-Path $InstallDir "bin"
$CameraDir = Join-Path $InstallDir "tools\astrocam-rtsp"
$ServerEntry = Join-Path $DistDir "bin.mjs"
$CameraExe = Join-Path $CameraDir "astrocam-rtsp.exe"

function Write-Step([string]$Message) { Write-Host "`n==> $Message" -ForegroundColor Cyan }

function Update-SessionPath {
  $machine = [Environment]::GetEnvironmentVariable("Path", "Machine")
  $user = [Environment]::GetEnvironmentVariable("Path", "User")
  $env:Path = "$VitePlusBin;$BinDir;$machine;$user"
}

function Invoke-Checked([string]$File, [string[]]$Arguments) {
  & $File @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$File $($Arguments -join ' ') failed with exit code $LASTEXITCODE" }
}

function Stop-RunningProcesses {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine.Contains($ServerEntry) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Get-Process -Name "astrocam-rtsp" -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq $CameraExe } | Stop-Process -Force -ErrorAction SilentlyContinue
}

function Remove-FromUserPath([string]$Entry) {
  $current = [Environment]::GetEnvironmentVariable("Path", "User")
  if (-not $current) { return }
  $filtered = ($current -split ";" | Where-Object { $_ -and ($_ -ne $Entry) }) -join ";"
  [Environment]::SetEnvironmentVariable("Path", $filtered, "User")
}

function Add-ToUserPath([string]$Entry) {
  $current = [Environment]::GetEnvironmentVariable("Path", "User")
  $parts = @()
  if ($current) {
    $parts = @($current -split ";" | Where-Object { $_ })
  }
  if ($parts -notcontains $Entry) {
    $next = ($parts + $Entry) -join ";"
    [Environment]::SetEnvironmentVariable("Path", $next, "User")
  }
}

function Copy-StagePayload([string]$StageDir) {
  $foundEntry = Get-ChildItem -Path $StageDir -Filter "bin.mjs" -Recurse | Select-Object -First 1
  if ($null -eq $foundEntry) { return $false }
  $stageDist = $foundEntry.DirectoryName
  $parentDir = Split-Path $stageDist -Parent
  $candidateWeb = Join-Path $parentDir "web"
  if (-not (Test-Path (Join-Path $candidateWeb "index.html"))) {
    return $false
  }
  Copy-Item -Force "$stageDist\*" $DistDir
  Remove-Item -Recurse -Force $WebDir -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path $WebDir | Out-Null
  Copy-Item -Recurse -Force "$candidateWeb\*" $WebDir
  return $true
}

Update-SessionPath

if ($Uninstall) {
  Write-Step "Stopping scheduled task and Mission Control Node processes"
  Stop-RunningProcesses
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Remove-FromUserPath $BinDir
  if (Test-Path $InstallDir) {
    Remove-Item -Recurse -Force $InstallDir
  }
  if ($PurgeData -and (Test-Path $BaseDir)) {
    Remove-Item -Recurse -Force $BaseDir
  }
  Write-Host "Mission Control Node uninstalled." -ForegroundColor Green
  exit 0
}

Write-Step "Preparing installation directory $InstallDir"
New-Item -ItemType Directory -Force -Path $InstallDir, $DistDir, $WebDir, $BinDir, $BaseDir, $CameraDir | Out-Null
Stop-RunningProcesses

if (-not (Get-Command node -ErrorAction SilentlyContinue) -and -not (Get-Command vp -ErrorAction SilentlyContinue)) {
  Write-Step "Installing Vite+ (provides Node 22+)"
  Invoke-RestMethod https://vite.plus/ps1 | Invoke-Expression
  Update-SessionPath
}

$Node = Join-Path $VitePlusBin "node.exe"
if (-not (Test-Path $Node)) { $Node = (Get-Command node).Source }

$InstalledPayload = $false

# 1. Local prebuilt bundle beside script, or built workspace checkout
if (-not $FromSource -and $ReleaseUrl -eq "") {
  $ScriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
  $SiblingDist = Join-Path $ScriptDir "dist\bin.mjs"
  $SiblingWeb = Join-Path $ScriptDir "web\index.html"
  $RepoRoot = Split-Path $ScriptDir -Parent
  $RepoDist = Join-Path $RepoRoot "apps\node\dist\bin.mjs"
  $RepoWeb = Join-Path $RepoRoot "apps\app\dist\index.html"

  if ((Test-Path $SiblingDist) -and (Test-Path $SiblingWeb)) {
    Write-Step "Installing from local portable bundle ($ScriptDir)"
    Copy-Item -Force $SiblingDist $ServerEntry
    Remove-Item -Recurse -Force $WebDir -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path $WebDir | Out-Null
    Copy-Item -Recurse -Force (Join-Path $ScriptDir "web\*") $WebDir
    $InstalledPayload = $true
  } elseif ((Test-Path $RepoDist) -and (Test-Path $RepoWeb)) {
    Write-Step "Installing from local built workspace ($RepoRoot)"
    Copy-Item -Force $RepoDist $ServerEntry
    Remove-Item -Recurse -Force $WebDir -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path $WebDir | Out-Null
    Copy-Item -Recurse -Force (Join-Path $RepoRoot "apps\app\dist\*") $WebDir
    $InstalledPayload = $true
  }
}

# 2. Release zip download (-ReleaseUrl, gh release download, or GitHub Releases API)
if (-not $InstalledPayload -and -not $FromSource) {
  $ArchivePath = Join-Path $env:TEMP ("mc-node-" + [guid]::NewGuid().ToString("N") + ".zip")
  $StageDir = Join-Path $env:TEMP ("mc-node-stage-" + [guid]::NewGuid().ToString("N"))
  try {
    New-Item -ItemType Directory -Force -Path $StageDir | Out-Null
    $DownloadedZip = $null

    if ($ReleaseUrl -ne "") {
      Write-Step "Downloading prebuilt bundle from $ReleaseUrl"
      Invoke-WebRequest $ReleaseUrl -OutFile $ArchivePath
      $DownloadedZip = $ArchivePath
    } else {
      $RepoSlug = $null
      if ($RepoUrl -match "github\.com[:/]([^/]+/[^/.]+?)(\.git)?$") {
        $RepoSlug = $Matches[1]
      }
      if ($RepoSlug -and (Get-Command gh -ErrorAction SilentlyContinue)) {
        Write-Step "Checking latest GitHub release via gh CLI ($RepoSlug)"
        try {
          & gh release download -R $RepoSlug -p "mission-control-node.zip" -D $StageDir 2>$null
          $GhZip = Join-Path $StageDir "mission-control-node.zip"
          if ($LASTEXITCODE -eq 0 -and (Test-Path $GhZip)) {
            $DownloadedZip = $GhZip
          }
        } catch {}
      }
      if (-not $DownloadedZip -and $RepoSlug) {
        try {
          $rel = Invoke-RestMethod "https://api.github.com/repos/$RepoSlug/releases/latest" -Headers @{ "User-Agent" = "mission-control-installer" }
          $asset = $rel.assets | Where-Object { $_.name -eq "mission-control-node.zip" } | Select-Object -First 1
          if ($null -ne $asset) {
            Write-Step "Downloading $($asset.name) from GitHub release"
            Invoke-WebRequest $asset.browser_download_url -OutFile $ArchivePath
            $DownloadedZip = $ArchivePath
          }
        } catch {}
      }
    }

    if ($DownloadedZip) {
      Expand-Archive -Path $DownloadedZip -DestinationPath $StageDir -Force
      $InstalledPayload = Copy-StagePayload $StageDir
    }
  } finally {
    Remove-Item -Recurse -Force $StageDir, $ArchivePath -ErrorAction SilentlyContinue
  }
}

# 3. Source build fallback
if (-not $InstalledPayload) {
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Write-Step "Checking Git"
    Invoke-Checked winget @("install", "--id", "Git.Git", "-e", "--silent", "--accept-package-agreements", "--accept-source-agreements")
    Update-SessionPath
  }
  if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
    Write-Step "Checking pnpm"
    Invoke-Checked corepack @("enable")
    Update-SessionPath
  }

  Write-Step "Fetching $Branch into $SourceDir"
  if (Test-Path (Join-Path $SourceDir ".git")) {
    Invoke-Checked git @("-C", $SourceDir, "fetch", "origin", $Branch)
    Invoke-Checked git @("-C", $SourceDir, "checkout", $Branch)
    Invoke-Checked git @("-C", $SourceDir, "merge", "--ff-only", "origin/$Branch")
  } else {
    Invoke-Checked git @("clone", "--depth", "1", "-c", "core.longpaths=true", "--branch", $Branch, $RepoUrl, $SourceDir)
  }

  Push-Location $SourceDir
  try {
    Write-Step "Installing workspace dependencies and building Mission Control Node + Web"
    $env:EXPO_NO_TYPESCRIPT_SETUP = "1"
    Invoke-Checked pnpm @("install")
    Invoke-Checked pnpm @("run", "build:node")
    Invoke-Checked pnpm @("run", "build:web")
  } finally {
    Pop-Location
  }

  Copy-Item -Force (Join-Path $SourceDir "apps\node\dist\bin.mjs") $ServerEntry
  Remove-Item -Recurse -Force $WebDir -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Force -Path $WebDir | Out-Null
  Copy-Item -Recurse -Force (Join-Path $SourceDir "apps\app\dist\*") $WebDir
}

if (-not $SkipCameraInstall) {
  Write-Step "Installing pier camera server (astrocam-rtsp)"
  $release = $null
  try {
    $release = Invoke-RestMethod "https://api.github.com/repos/$AstrocamRepository/releases/latest" -Headers @{ "User-Agent" = "mission-control-installer" }
  } catch {}
  $asset = $release.assets | Where-Object { $_.name -like "*.exe" -and $_.name -match "windows|win64|x86_64|x64" } | Select-Object -First 1
  if ($null -ne $asset) {
    Invoke-WebRequest $asset.browser_download_url -OutFile $CameraExe
  } elseif (-not (Test-Path $CameraExe)) {
    Write-Host "No prebuilt astrocam-rtsp Windows release found; skipping automatic download." -ForegroundColor Yellow
  }

  $asiSdk = Get-ChildItem -Path @($env:ProgramW6432, $env:ProgramFiles, ${env:ProgramFiles(x86)}) -Filter "ASICamera2.dll" -Recurse -ErrorAction SilentlyContinue |
    Where-Object { $_ -and $_.FullName -match "N\.I\.N\.A" -and $_.FullName -notmatch "x86" } | Select-Object -First 1
  $bundledSdk = Join-Path $CameraDir "ASICamera2.dll"
  if ($null -ne $asiSdk) {
    $same = (Test-Path $bundledSdk) -and ((Get-FileHash $bundledSdk).Hash -eq (Get-FileHash $asiSdk.FullName).Hash)
    if (-not $same) { Copy-Item -Force $asiSdk.FullName $bundledSdk }
  }
}

Write-Step "Installing mission-control-node CLI shim in $BinDir"
$CliShim = Join-Path $BinDir "mission-control-node.cmd"
Set-Content -Encoding ascii -Path $CliShim -Value @"
@echo off
"$Node" "$ServerEntry" %*
"@
Add-ToUserPath $BinDir
Update-SessionPath

$CmdLauncher = Join-Path $InstallDir "start-mission-control-node.cmd"
$VbsLauncher = Join-Path $InstallDir "start-mission-control-node.vbs"
$LogFile = Join-Path $BaseDir "node.log"

Write-Step "Writing hidden service launchers ($VbsLauncher)"
Set-Content -Encoding ascii -Path $CmdLauncher -Value @"
@echo off
set "PATH=$CameraDir;%PATH%"
"$Node" "$ServerEntry" serve --port $Port --host 0.0.0.0 --base-dir "$BaseDir" --web-dir "$WebDir" >> "$LogFile" 2>&1
"@

$EscapedCmd = $CmdLauncher.Replace('"', '""')
Set-Content -Encoding ascii -Path $VbsLauncher -Value @"
Set shell = CreateObject("WScript.Shell")
shell.Run """$EscapedCmd""", 0, False
"@

Write-Step "Scanning for NINA, ASCOM Alpaca, and INDI"
Invoke-Checked $Node @($ServerEntry, "setup", "--port", "$Port", "--base-dir", $BaseDir)

$Token = (& $Node $ServerEntry token --base-dir $BaseDir).Trim()
$EncodedToken = [Uri]::EscapeDataString($Token)

if ($NoAutoStart) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host "Auto-start is off. Start hidden service with: wscript.exe //B //Nologo `"$VbsLauncher`"" -ForegroundColor Yellow
} else {
  Write-Step "Registering and starting hidden Scheduled Task '$TaskName'"
  $WScript = Join-Path $env:SystemRoot "System32\wscript.exe"
  $action = New-ScheduledTaskAction -Execute $WScript -Argument "//B //Nologo `"$VbsLauncher`"" -WorkingDirectory $InstallDir
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName $TaskName

  Write-Step "Checking http://127.0.0.1:$Port/health"
  $healthy = $false
  for ($i = 0; $i -lt 30; $i++) {
    try {
      $resp = Invoke-RestMethod "http://127.0.0.1:$Port/health" -TimeoutSec 2
      if ($resp.ok -eq $true) {
        $healthy = $true
        break
      }
    } catch {
      Start-Sleep -Milliseconds 500
    }
  }
  if (-not $healthy) {
    throw "Mission Control Node did not become healthy on port $Port. Check $LogFile"
  }
}

$TailscaleIp = $null
if (Get-Command tailscale -ErrorAction SilentlyContinue) {
  try {
    $TailscaleIp = (& tailscale ip -4 2>$null | Select-Object -First 1).Trim()
  } catch {}
}
$LanIp = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  Where-Object { $_.IPAddress -notmatch "^(127\.|169\.254\.|100\.)" -and $_.InterfaceAlias -notmatch "Loopback|vEthernet" } |
  Select-Object -First 1 -ExpandProperty IPAddress)

$AdvertisedHost = if ($TailscaleIp) { $TailscaleIp } elseif ($LanIp) { $LanIp } else { "127.0.0.1" }
$LocalConnectUrl = "http://127.0.0.1:${Port}/#token=${EncodedToken}"
$RemoteConnectUrl = "http://${AdvertisedHost}:${Port}/#token=${EncodedToken}"

if ($Open) {
  Start-Process $LocalConnectUrl
}

Write-Host @"

Done.
  - Open locally (one-click):  $LocalConnectUrl
  - Open on LAN/Tailscale:     $RemoteConnectUrl
  - Health check:              http://127.0.0.1:$Port/health
  - Bearer token:              $Token
  - CLI command:               mission-control-node pair --open
  - Config & logs:             $BaseDir
"@ -ForegroundColor Green
