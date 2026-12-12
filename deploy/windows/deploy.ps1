#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Repeatable manual deployment script with clean working-tree preflight, native exit-code checks,
  readiness health gate, and guaranteed automatic rollback on any failure.
  Run ONLY on the Windows Home Server.
.EXAMPLE
  .\deploy.ps1 -TargetRef "origin/develop"
  .\deploy.ps1 -TargetRef "v1.0.1"
#>
param(
  [Parameter(Mandatory = $true, HelpMessage = "Explicit Git tag, commit, or remote ref to deploy (e.g., origin/develop or v1.0.1)")]
  [string]$TargetRef,
  [string]$AppRoot = "C:\HomeServer\applications\openidear"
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
$LogDir       = Join-Path $AppRoot "logs"
$WinSwExe     = Join-Path $ServiceDir "openidear-backend.exe"
$RollbackFile = Join-Path $ServiceDir "last_good_commit.txt"
$RollbackPs1  = Join-Path $RepoDir "deploy\windows\rollback.ps1"

if (-not (Test-Path $WinSwExe)) {
  throw "Service wrapper not found at $WinSwExe. Run install-service.ps1 first."
}

Push-Location $RepoDir
try {
  # 1. Preflight BEFORE touching or stopping the running service
  $DirtyTracked = (& git status --porcelain --untracked-files=no)
  if ($LASTEXITCODE -ne 0) {
    throw "git status check failed with exit code $LASTEXITCODE."
  }
  if ($DirtyTracked) {
    throw "Refusing to deploy: repository has uncommitted tracked modifications:`n$($DirtyTracked -join "`n")"
  }

  $PreviousCommit = (& git rev-parse --verify HEAD).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $PreviousCommit) {
    throw "Failed to resolve current HEAD commit."
  }

  Invoke-NativeStep "Fetching latest refs from origin" { & git fetch --tags --prune origin }

  $TargetCommit = (& git rev-parse --verify "$TargetRef^{commit}").Trim()
  if ($LASTEXITCODE -ne 0 -or -not $TargetCommit) {
    throw "TargetRef '$TargetRef' could not be resolved to a valid commit."
  }

  Set-Content -Path $RollbackFile -Value $PreviousCommit -NoNewline
  Write-Host "[1/5] Preflight passed. Recorded rollback point: $PreviousCommit -> Target: $TargetCommit ($TargetRef)" -ForegroundColor Cyan

  # Detect whether package.json or package-lock.json changed (Windows locks .node addons while node.exe runs)
  $LockDiff = (& git diff --name-only $PreviousCommit $TargetCommit -- package-lock.json package.json)
  if ($LASTEXITCODE -ne 0) {
    throw "git diff on package manifests failed."
  }
  $NeedsNpmInstall = [bool]$LockDiff

  # 2. Mutating deployment phase — ANY error below triggers automatic rollback & service recovery
  try {
    if ($NeedsNpmInstall) {
      Write-Host "[2/5] Dependency manifest changed. Stopping service before npm ci to release native .node locks..." -ForegroundColor Yellow
      $svc = Get-Service -Name "openidear-backend" -ErrorAction SilentlyContinue
      if ($svc -and $svc.Status -ne "Stopped") {
        Invoke-NativeStep "Stopping openidear-backend service" { & $WinSwExe stop }
      }
    }

    Write-Host "[3/5] Checking out $TargetCommit ($TargetRef)..." -ForegroundColor Cyan
    Invoke-NativeStep "Checking out target commit $TargetCommit" { & git checkout --detach $TargetCommit }

    if ($NeedsNpmInstall) {
      Write-Host "[4/5] Installing deterministic dependencies on Windows via npm ci..." -ForegroundColor Cyan
      Invoke-NativeStep "Running npm ci" { & npm ci }
      Invoke-NativeStep "Starting openidear-backend service" { & $WinSwExe start }
    } else {
      Write-Host "[4/5] Restarting openidear-backend service..." -ForegroundColor Cyan
      Invoke-NativeStep "Restarting openidear-backend service" { & $WinSwExe restart }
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

    if (-not $healthy) {
      throw "Readiness gate timed out after 35s."
    }

    Write-Host "[SUCCESS] Deployed $TargetCommit ($TargetRef) and verified healthy!" -ForegroundColor Green
  } catch {
    $DeployErr = $_
    Write-Host "[ERROR] Deployment step failed ($($DeployErr.Exception.Message)). Rolling back to $PreviousCommit..." -ForegroundColor Red
    & $RollbackPs1 -TargetCommit $PreviousCommit -AppRoot $AppRoot -ForceNpmInstall:$NeedsNpmInstall
    throw "Deployment failed and was automatically rolled back to $PreviousCommit. Cause: $($DeployErr.Exception.Message). Inspect $LogDir"
  }
} finally {
  Pop-Location
}
