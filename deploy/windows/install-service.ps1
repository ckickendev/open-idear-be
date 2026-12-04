#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Preflight-validated installer for the OpenIdear Backend Windows Service (WinSW).
  Run this script ONLY on the target Windows Home Server in an elevated PowerShell prompt.
#>
param(
  [string]$AppRoot = "C:\HomeServer\applications\openidear",
  [string]$NodeExe = "C:\Program Files\nodejs\node.exe"
)

$ErrorActionPreference = "Stop"

$RepoDir    = Join-Path $AppRoot "source\open-idear-be"
$ServiceDir = Join-Path $AppRoot "service"
$LogDir     = Join-Path $AppRoot "logs"
$WinSwExe   = Join-Path $ServiceDir "openidear-backend.exe"
$WinSwXml   = Join-Path $ServiceDir "openidear-backend.xml"
$SourceXml  = Join-Path $RepoDir "deploy\windows\openidear-backend.xml"
$EnvFile    = Join-Path $RepoDir ".env"

Write-Host "=== OpenIdear Backend — Windows Service Preflight & Installer ===" -ForegroundColor Cyan

# 1. Verify paths & Node.js executable
if (-not (Test-Path $RepoDir)) {
  throw "Repository directory not found at: $RepoDir"
}
if (-not (Test-Path $NodeExe)) {
  $detectedNode = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
  throw "Node executable not found at '$NodeExe'. Detected on PATH: '$detectedNode'. Pass -NodeExe '<path>' and update openidear-backend.xml if different."
}
if (-not (Test-Path $EnvFile)) {
  throw ".env file not found at: $EnvFile"
}

# 2. Verify required .env variable names exist without printing any secret values
$RequiredKeys = @(
  "MONGO_URL",
  "CORS_ALLOW_ORIGINS",
  "SECRET_KEY",
  "JWT_EXPIRED",
  "JWT_REFRESH_EXPIRED",
  "ROOT_FRONTEND",
  "BACKEND_URL"
)
$PresentKeys = @{}
Get-Content $EnvFile | ForEach-Object {
  $line = $_.Trim()
  if ($line -and -not $line.StartsWith("#") -and $line.Contains("=")) {
    $parts = $line.Split("=", 2)
    $key = $parts[0].Trim()
    $hasVal = $parts[1].Trim().Length -gt 0
    if ($hasVal) { $PresentKeys[$key] = $true }
  }
}
$MissingKeys = $RequiredKeys | Where-Object { -not $PresentKeys.ContainsKey($_) }
if ($MissingKeys.Count -gt 0) {
  throw "Missing or empty mandatory keys in .env: $($MissingKeys -join ', ')"
}
Write-Host "[OK] Verified mandatory .env keys are present (values redacted)." -ForegroundColor Green

# 3. Restrict .env NTFS permissions to SYSTEM and Administrators
& icacls $EnvFile /inheritance:r /grant:r "SYSTEM:(R)" "Administrators:(F)" | Out-Null
Write-Host "[OK] Restricted .env NTFS ACLs to SYSTEM and Administrators." -ForegroundColor Green

# 4. Prepare service and log directories
New-Item -ItemType Directory -Force -Path $ServiceDir | Out-Null
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
Copy-Item -Path $SourceXml -Destination $WinSwXml -Force
Write-Host "[OK] Synced WinSW XML config to $WinSwXml" -ForegroundColor Green

if (-not (Test-Path $WinSwExe)) {
  throw "WinSW binary missing! Download WinSW-x64.exe from https://github.com/winsw/winsw/releases and save it as: $WinSwExe"
}

# 5. Install and start service (without touching cloudflared)
$existingSvc = Get-Service -Name "openidear-backend" -ErrorAction SilentlyContinue
if (-not $existingSvc) {
  & $WinSwExe install
  Write-Host "[OK] Installed Windows Service 'openidear-backend'." -ForegroundColor Green
} else {
  Write-Host "[INFO] Service 'openidear-backend' already installed. Refreshing configuration..." -ForegroundColor Yellow
}

& $WinSwExe restart
Write-Host "[INFO] Waiting for readiness check on http://127.0.0.1:5001/health?format=json ..." -ForegroundColor Cyan

$deadline = (Get-Date).AddSeconds(30)
$healthy = $false
while ((Get-Date) -lt $deadline) {
  try {
    $resp = Invoke-RestMethod -Uri "http://127.0.0.1:5001/health?format=json" -TimeoutSec 3
    if ($resp.status -eq "healthy" -and $resp.environment -eq "production") {
      $healthy = $true
      Write-Host "[OK] Service is HEALTHY in PRODUCTION mode! Uptime: $($resp.uptime.formatted)" -ForegroundColor Green
      break
    }
  } catch {
    Start-Sleep -Seconds 2
  }
}

if (-not $healthy) {
  throw "Service did not report healthy within 30s. Check logs in $LogDir"
}
