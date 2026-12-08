# Installs or updates the standalone Mission Control Node on a Windows telescope PC.
#
# In PowerShell:
#   powershell -ExecutionPolicy Bypass -File .\scripts\install-node.ps1
#
# Re-run to update. Data lives in %USERPROFILE%\.mission-control and the service runs hidden on
# port 3790.

param(
  [int]$Port = 3790,
  [string]$BaseDir = (Join-Path $HOME ".mission-control"),
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA "mission-control-node"),
  [string]$RepoUrl = "https://github.com/rbrick/mission-control-v2.git",
  [string]$Branch = "main",
  [string]$TaskName = "Mission Control Node",
  [string]$AstrocamRepository = "rbrick/astrocam-rtsp",
  [switch]$SkipCameraInstall,
  [switch]$NoAutoStart
)

$ErrorActionPreference = "Stop"
$VitePlusBin = Join-Path $env:LOCALAPPDATA "vite-plus\bin"
$SourceDir = Join-Path $InstallDir "src"
$DistDir = Join-Path $InstallDir "dist"
$WebDir = Join-Path $InstallDir "web"
$CameraDir = Join-Path $InstallDir "tools\astrocam-rtsp"

function Write-Step([string]$Message) { Write-Host "`n==> $Message" -ForegroundColor Cyan }

function Update-SessionPath {
  $machine = [Environment]::GetEnvironmentVariable("Path", "Machine")
  $user = [Environment]::GetEnvironmentVariable("Path", "User")
  $env:Path = "$VitePlusBin;$machine;$user"
}

function Invoke-Checked([string]$File, [string[]]$Arguments) {
  & $File @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$File $($Arguments -join ' ') failed with exit code $LASTEXITCODE" }
}

Write-Step "Preparing installation directory $InstallDir"
New-Item -ItemType Directory -Force -Path $InstallDir, $DistDir, $WebDir, $BaseDir, $CameraDir | Out-Null
Update-SessionPath

Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
$ServerEntry = Join-Path $DistDir "bin.mjs"
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -and $_.CommandLine.Contains($ServerEntry) } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

$CameraExe = Join-Path $CameraDir "astrocam-rtsp.exe"
Get-Process -Name "astrocam-rtsp" -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -eq $CameraExe } | Stop-Process -Force -ErrorAction SilentlyContinue

if (-not (Get-Command node -ErrorAction SilentlyContinue) -and -not (Get-Command vp -ErrorAction SilentlyContinue)) {
  Write-Step "Checking Vite+ (provides Node and vp)"
  Invoke-RestMethod https://vite.plus/ps1 | Invoke-Expression
  Update-SessionPath
}

$Node = Join-Path $VitePlusBin "node.exe"
if (-not (Test-Path $Node)) { $Node = (Get-Command node).Source }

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
  Invoke-Checked pnpm @("install")
  Invoke-Checked pnpm @("run", "build:node")
  Invoke-Checked pnpm @("run", "build:web")
} finally {
  Pop-Location
}

Copy-Item -Force (Join-Path $SourceDir "apps\node\dist\*") $DistDir
Copy-Item -Recurse -Force (Join-Path $SourceDir "apps\app\dist\*") $WebDir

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
}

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

$Token = (& $Node $ServerEntry token --base-dir $BaseDir).Trim()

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

Write-Host @"

Done.
  - Node URL:      http://${AdvertisedHost}:${Port}
  - Health check:  http://127.0.0.1:$Port/health
  - Bearer token:  $Token
  - Rotate token:  "$Node" "$ServerEntry" token --rotate --base-dir "$BaseDir"
  - Config & logs: $BaseDir
"@ -ForegroundColor Green
