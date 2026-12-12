#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Deterministic rollback script for OpenIdear Backend on Windows Home Server.
#>
param(
  [Parameter(Mandatory = $false)]
  [string]$TargetCommit = "",
  [string]$AppRoot = "C:\HomeServer\applications\openidear",
  [switch]$ForceNpmInstall
)

$ErrorActionPreference = "Stop"

function Invoke-NativeStep {
  param(
    [Parameter(Mandatory = $true)][string]$Description,
    [Parameter(Mandatory = $true)][scriptblock]$Command
  )
  & $Command
  if ($LASTEXITCODE -ne 0) {
    throw "$Description failed with exit code $LASTEXITCODE."
  }
}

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
  $DirtyTracked = (& git status --porcelain --untracked-files=no)
  if ($LASTEXITCODE -ne 0) {
    throw "git status check failed with exit code $LASTEXITCODE."
  }
  if ($DirtyTracked) {
    throw "Refusing to rollback over uncommitted tracked changes:`n$($DirtyTracked -join "`n")"
  }

  $CurrentCommit = (& git rev-parse --verify HEAD).Trim()
  $LockDiff = (& git diff --name-only $CurrentCommit $TargetCommit -- package-lock.json package.json)
  $RunNpmInstall = [bool]$LockDiff -or $ForceNpmInstall.IsPresent -or (-not (Test-Path (Join-Path $RepoDir "node_modules")))

  Write-Host "=== Rolling back OpenIdear Backend: $CurrentCommit -> $TargetCommit ===" -ForegroundColor Yellow

  $svc = Get-Service -Name "openidear-backend" -ErrorAction SilentlyContinue
  if ($RunNpmInstall) {
    if ($svc -and $svc.Status -ne "Stopped") {
      Invoke-NativeStep "Stopping openidear-backend before dependency restore" { & $WinSwExe stop }
    }
    Invoke-NativeStep "Checking out rollback commit $TargetCommit" { & git checkout --detach $TargetCommit }
    Invoke-NativeStep "Restoring dependencies via npm ci" { & npm ci }
    Invoke-NativeStep "Starting openidear-backend service" { & $WinSwExe start }
  } else {
    Invoke-NativeStep "Checking out rollback commit $TargetCommit" { & git checkout --detach $TargetCommit }
    if ($svc -and $svc.Status -eq "Running") {
      Invoke-NativeStep "Restarting openidear-backend service" { & $WinSwExe restart }
    } else {
      Invoke-NativeStep "Starting openidear-backend service" { & $WinSwExe start }
    }
  }

  $deadline = (Get-Date).AddSeconds(35)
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

  throw "Rollback checked out $TargetCommit and started service, but /health did not report healthy within 35s."
} finally {
  Pop-Location
}
