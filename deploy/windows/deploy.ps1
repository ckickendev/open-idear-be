#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Repeatable manual deployment script with health gate and automatic rollback on failure.
  Run ONLY on the Windows Home Server.
#>
param(
  [Parameter(Mandatory = $false)]
  [string]$TargetRef = "origin/main",
  [string]$AppRoot = "C:\HomeServer\applications\openidear"
)

$ErrorActionPreference = "Stop"

$RepoDir      = Join-Path $AppRoot "source\open-idear-be"
$ServiceDir   = Join-Path $AppRoot "service"
$LogDir       = Join-Path $AppRoot "logs"
$WinSwExe     = Join-Path $ServiceDir "openidear-backend.exe"
$RollbackFile = Join-Path $ServiceDir "last_good_commit.txt"

Push-Location $RepoDir
try {
  $PreviousCommit = (& git rev-parse HEAD).Trim()
  Set-Content -Path $RollbackFile -Value $PreviousCommit -NoNewline
  Write-Host "[1/5] Recorded rollback point: $PreviousCommit" -ForegroundColor Cyan

  & git fetch --tags --prune origin
  $TargetCommit = (& git rev-parse $TargetRef).Trim()
  if ($PreviousCommit -eq $TargetCommit) {
    Write-Host "[INFO] Already at commit $TargetCommit. Performing clean service restart..." -ForegroundColor Yellow
  }

  # Detect whether package-lock.json changed (Windows locks .node addons like bcrypt/sharp while node.exe is running)
  $LockDiff = & git diff --name-only $PreviousCommit $TargetCommit -- package-lock.json package.json
  $NeedsNpmInstall = [bool]$LockDiff

  if ($NeedsNpmInstall) {
    Write-Host "[2/5] Dependency manifest changed. Stopping service before npm ci to release native .node locks..." -ForegroundColor Yellow
    & $WinSwExe stop
  }

  Write-Host "[3/5] Checking out $TargetRef ($TargetCommit)..." -ForegroundColor Cyan
  & git checkout $TargetRef

  if ($NeedsNpmInstall) {
    Write-Host "[3b/5] Installing exact dependencies via npm ci --include=dev..." -ForegroundColor Cyan
    # Ensure npm ci installs dependencies deterministically on Windows x64
    & npm ci
    & $WinSwExe start
  } else {
    Write-Host "[4/5] Restarting openidear-backend service..." -ForegroundColor Cyan
    & $WinSwExe restart
  }

  Write-Host "[5/5] Verifying readiness gate at http://127.0.0.1:5001/health?format=json ..." -ForegroundColor Cyan
  $deadline = (Get-Date).AddSeconds(35)
  $healthy = $false
  while ((Get-Date) -lt $deadline) {
    try {
      $resp = Invoke-RestMethod -Uri "http://127.0.0.1:5001/health?format=json" -TimeoutSec 3
      if ($resp.status -eq "healthy" -and $resp.environment -eq "production") {
        $healthy = $true
        break
      }
    } catch {
      Start-Sleep -Seconds 2
    }
  }

  if ($healthy) {
    Write-Host "[SUCCESS] Deployed $TargetCommit and verified healthy!" -ForegroundColor Green
  } else {
    Write-Host "[ERROR] Readiness check failed! Initiating automatic rollback to $PreviousCommit..." -ForegroundColor Red
    & (Join-Path $RepoDir "deploy\windows\rollback.ps1") -TargetCommit $PreviousCommit -AppRoot $AppRoot
    throw "Deployment failed health check and was rolled back to $PreviousCommit. Inspect $LogDir"
  }
} finally {
  Pop-Location
}
