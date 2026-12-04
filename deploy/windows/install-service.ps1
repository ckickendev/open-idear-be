#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Preflight-validated installer for the OpenIdear Backend Windows Service (WinSW v2.12.0).
  Run this script ONLY on the target Windows Home Server in an elevated PowerShell prompt.
#>
param(
  [string]$AppRoot = "C:\HomeServer\applications\openidear",
  [string]$NodeExe = "C:\Program Files\nodejs\node.exe"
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

$RepoDir    = Join-Path $AppRoot "source\open-idear-be"
$ServiceDir = Join-Path $AppRoot "service"
$LogDir     = Join-Path $AppRoot "logs"
$WinSwExe   = Join-Path $ServiceDir "openidear-backend.exe"
$WinSwXml   = Join-Path $ServiceDir "openidear-backend.xml"
$SourceXml  = Join-Path $RepoDir "deploy\windows\openidear-backend.xml"
$EnvFile    = Join-Path $RepoDir ".env"

Write-Host "=== OpenIdear Backend — Windows Service Preflight & Installer (WinSW v2.12.0) ===" -ForegroundColor Cyan

# 1. Verify paths & Node.js executable
if (-not (Test-Path $RepoDir)) {
  throw "Repository directory not found at: $RepoDir"
}
if (-not (Test-Path $NodeExe)) {
  $detectedNode = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
  throw "Node executable not found at '$NodeExe'. Detected on PATH: '$detectedNode'. Pass -NodeExe '<path>' if different."
}
if (-not (Test-Path $EnvFile)) {
  throw ".env file not found at: $EnvFile"
}

# 2. Verify required .env variable names & whitespace hygiene without printing any secret values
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
$UntrimmedKeys = @()
$LineNo = 0

Get-Content $EnvFile | ForEach-Object {
  $LineNo++
  $rawLine = $_
  $trimmedLine = $rawLine.Trim()
  if ($trimmedLine -and -not $trimmedLine.StartsWith("#") -and $rawLine.Contains("=")) {
    $parts = $rawLine.Split("=", 2)
    $rawKey = $parts[0]
    $key = $rawKey.Trim()
    if ($rawKey -ne $key) {
      $UntrimmedKeys += "$key (line $LineNo)"
    }
    $hasVal = $parts[1].Trim().Length -gt 0
    if ($hasVal) { $PresentKeys[$key] = $true }
  }
}

if ($UntrimmedKeys.Count -gt 0) {
  throw "Malformed .env key name(s) with leading/trailing spaces before '=': $($UntrimmedKeys -join ', '). Remove spaces around '=' before installing."
}

$MissingKeys = $RequiredKeys | Where-Object { -not $PresentKeys.ContainsKey($_) }
if ($MissingKeys.Count -gt 0) {
  throw "Missing or empty mandatory keys in .env: $($MissingKeys -join ', ')"
}
Write-Host "[OK] Verified mandatory .env keys & formatting (values redacted)." -ForegroundColor Green

# 3. Restrict .env NTFS permissions to SYSTEM and Administrators
Invoke-NativeStep "Restricting .env NTFS ACLs" {
  & icacls $EnvFile /inheritance:r /grant:r "SYSTEM:(R)" "Administrators:(F)" | Out-Null
}
Write-Host "[OK] Restricted .env NTFS ACLs to SYSTEM and Administrators." -ForegroundColor Green

# 4. Prepare service and log directories & sync XML (updating <executable> if custom -NodeExe supplied)
New-Item -ItemType Directory -Force -Path $ServiceDir | Out-Null
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

[xml]$XmlDoc = Get-Content -Path $SourceXml -Raw
$XmlDoc.service.executable = $NodeExe
$XmlDoc.Save($WinSwXml)
Write-Host "[OK] Synced WinSW XML config to $WinSwXml (executable: $NodeExe)" -ForegroundColor Green

if (-not (Test-Path $WinSwExe)) {
  throw "WinSW binary missing! Download WinSW-x64.exe (v2.12.0 stable) from https://github.com/winsw/winsw/releases/tag/v2.12.0 and save it as: $WinSwExe"
}

Write-Host "[NOTE] Production backend binds strictly to 127.0.0.1:5001. Ensure Cloudflare Tunnel origin for api.openidear.xyz is set to http://127.0.0.1:5001." -ForegroundColor Yellow

# 5. Install (or re-register SCM properties cleanly) and start service without touching cloudflared
$existingSvc = Get-Service -Name "openidear-backend" -ErrorAction SilentlyContinue
if ($existingSvc) {
  Write-Host "[INFO] Service 'openidear-backend' already exists. Re-registering SCM configuration cleanly..." -ForegroundColor Yellow
  if ($existingSvc.Status -ne "Stopped") {
    Invoke-NativeStep "Stopping existing openidear-backend service" { & $WinSwExe stop }
  }
  Invoke-NativeStep "Uninstalling previous SCM definition" { & $WinSwExe uninstall }
}

Invoke-NativeStep "Installing openidear-backend Windows Service" { & $WinSwExe install }
Write-Host "[OK] Installed Windows Service 'openidear-backend'." -ForegroundColor Green

Invoke-NativeStep "Starting openidear-backend Windows Service" { & $WinSwExe start }
Write-Host "[INFO] Waiting for readiness check on http://127.0.0.1:5001/health?format=json ..." -ForegroundColor Cyan

$deadline = (Get-Date).AddSeconds(35)
$healthy = $false
while ((Get-Date) -lt $deadline) {
  try {
    $resp = Invoke-RestMethod -Uri "http://127.0.0.1:5001/health?format=json" -TimeoutSec 3
    if ($resp.status -eq "healthy" -and $resp.environment -eq "production") {
      $healthy = $true
      Write-Host "[OK] Service is HEALTHY on 127.0.0.1:5001 in PRODUCTION mode! Uptime: $($resp.uptime.formatted)" -ForegroundColor Green
      break
    }
  } catch {
    Start-Sleep -Seconds 2
  }
}

if (-not $healthy) {
  throw "Service did not report healthy within 35s. Inspect logs in $LogDir"
}
