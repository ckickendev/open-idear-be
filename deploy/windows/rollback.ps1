#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Instant rollback script for OpenIdear Backend on Windows Home Server.
#>
param(
  [Parameter(Mandatory = $false)]
  [string]$TargetCommit = "",
  [string]$AppRoot = "C:\HomeServer\applications\openidear"
)

$ErrorActionPreference = "Stop"

$RepoDir      = Join-Path $AppRoot "source\open-idear-be"
$ServiceDir   = Join-Path $AppRoot "service"
$WinSwExe     = Join-Path $ServiceDir "openidear-backend.exe"
$RollbackFile = Join-Path $ServiceDir "last_good_commit.txt"

if (-not $TargetCommit) {
  if (-not (Test-Path $RollbackFile)) {
    throw "No -TargetCommit specified and $RollbackFile does not exist."
  }
  $TargetCommit = (Get-Content $RollbackFile -Raw).Trim()
}

Push-Location $RepoDir
try {
  $CurrentCommit = (& git rev-parse HEAD).Trim()
  $LockDiff = & git diff --name-only $CurrentCommit $TargetCommit -- package-lock.json package.json

  Write-Host "=== Rolling back OpenIdear Backend: $CurrentCommit -> $TargetCommit ===" -ForegroundColor Yellow

  if ($LockDiff) {
    & $WinSwExe stop
    & git checkout $TargetCommit
    & npm ci
    & $WinSwExe start
  } else {
    & git checkout $TargetCommit
    & $WinSwExe restart
  }

  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $deadline) {
    try {
      $resp = Invoke-RestMethod -Uri "http://127.0.0.1:5001/health?format=json" -TimeoutSec 3
      if ($resp.status -eq "healthy") {
        Write-Host "[OK] Rollback to $TargetCommit verified healthy!" -ForegroundColor Green
        return
      }
    } catch {
      Start-Sleep -Seconds 2
    }
  }

  throw "Rollback completed checkout, but /health did not return healthy within 30s."
} finally {
  Pop-Location
}
