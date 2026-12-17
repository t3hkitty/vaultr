<#
.SYNOPSIS
    Headless Calibre OPDS + KOReader Progress Sync (`/kosync`) LAN Server for AnyMD / Vaultr.
.DESCRIPTION
    Starts headless `calibre-server.exe` (zero Calibre GUI usage) and exposes LAN port 8080 with:
      - `/opds`   : Browse & stream 16,000+ books directly in KOReader without copying to phone
      - `/kosync` : Binary-MD5 reading progress sync backed by atomic `.vaultr/zettel_sidecars.zip` updates
    Uses portable relative defaults (`./vault`, `./calibre_lib`) with CLI / config overrides for
    local Windows worker mounts (e.g. `M:\meow-vault`, `Z:\kittlib`).
.EXAMPLE
    .\start_calibre_headless_server.ps1 -VaultDir "M:\meow-vault" -CalibreLibrary "Z:\kittlib" -Port 8080
.EXAMPLE
    .\start_calibre_headless_server.ps1 -VaultDir "M:\meow-vault" -CalibreLibrary "Z:\kittlib" -RegisterLogonTask
#>

[CmdletBinding()]
param(
    [string]$VaultDir = "./vault",
    [string]$CalibreLibrary = "./calibre_lib",
    [int]$Port = 8080,
    [int]$CalibreUpstreamPort = 8081,
    [string]$ListenOn = "0.0.0.0",
    [int]$MaxOpdsItems = 100,
    [switch]$DirectCalibreOnly,
    [switch]$RegisterLogonTask,
    [switch]$UnregisterLogonTask,
    [switch]$OpenFirewall,
    [string]$TaskName = "AnyMD-Calibre-Headless-Server"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$BridgePy = Join-Path $ScriptDir "koreader_calibre_anymd_bridge.py"

function Resolve-FullPath([string]$InputPath) {
    if ([System.IO.Path]::IsPathRooted($InputPath)) {
        return $InputPath
    }
    return [System.IO.Path]::GetFullPath((Join-Path (Get-Location).Path $InputPath))
}

function Get-PrimaryLanIp {
    try {
        $ip = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
            Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" -and $_.PrefixOrigin -ne "WellKnown" } |
            Select-Object -First 1 -ExpandProperty IPAddress
        if ($ip) { return $ip }
    } catch {}
    return "127.0.0.1"
}

if ($UnregisterLogonTask) {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Host "[AnyMD] Unregistered Windows logon task '$TaskName'." -ForegroundColor Yellow
    } else {
        Write-Host "[AnyMD] Logon task '$TaskName' not found." -ForegroundColor Gray
    }
    exit 0
}

$ResolvedVault = Resolve-FullPath $VaultDir
$ResolvedLib = Resolve-FullPath $CalibreLibrary

if ($RegisterLogonTask) {
    $argList = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$($MyInvocation.MyCommand.Path)`" " +
        "-VaultDir `"$ResolvedVault`" -CalibreLibrary `"$ResolvedLib`" -Port $Port -CalibreUpstreamPort $CalibreUpstreamPort"
    if ($DirectCalibreOnly) {
        $argList += " -DirectCalibreOnly"
    }

    $action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $argList
    $trigger = New-ScheduledTaskTrigger -AtLogOn
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Description "Headless Calibre OPDS + KOReader Sync (/kosync) server for AnyMD/Vaultr." -Force | Out-Null
    Write-Host "[AnyMD] Registered Windows logon task '$TaskName'!" -ForegroundColor Green
    Write-Host "        Vault   : $ResolvedVault" -ForegroundColor Cyan
    Write-Host "        Library : $ResolvedLib" -ForegroundColor Cyan
    Write-Host "        Start now via: Start-ScheduledTask -TaskName '$TaskName'" -ForegroundColor Gray
    exit 0
}

if ($OpenFirewall) {
    try {
        $ruleName = "AnyMD Calibre OPDS & KOSync (TCP $Port)"
        if (-not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
            New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port | Out-Null
            Write-Host "[AnyMD] Opened Windows Firewall TCP port $Port." -ForegroundColor Green
        }
    } catch {
        Write-Warning "Could not add firewall rule (run elevated as Admin to open TCP $Port): $_"
    }
}

$CalibreServerExe = (Get-Command "calibre-server.exe" -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
if (-not $CalibreServerExe) {
    $CalibreServerExe = (Get-Command "calibre-server" -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
}
if (-not $CalibreServerExe) {
    throw "calibre-server.exe not found on PATH. Install Calibre CLI tools first."
}

if (-not (Test-Path $ResolvedLib)) {
    New-Item -ItemType Directory -Path $ResolvedLib -Force | Out-Null
}
$LogDir = Join-Path $ResolvedVault ".vaultr\logs"
New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
$CalibreLog = Join-Path $LogDir "calibre-server.log"
$CalibrePidFile = Join-Path $LogDir "calibre-server.pid"

$LanIp = Get-PrimaryLanIp

if ($DirectCalibreOnly) {
    Write-Host "=================================================================" -ForegroundColor Magenta
    Write-Host " AnyMD Headless Calibre OPDS Server (Direct Mode)" -ForegroundColor Cyan
    Write-Host "   Library : $ResolvedLib"
    Write-Host "   OPDS    : http://${LanIp}:${Port}/opds"
    Write-Host "=================================================================" -ForegroundColor Magenta

    & $CalibreServerExe `
        "--listen-on=$ListenOn" `
        "--port=$Port" `
        "--enable-local-write" `
        "--enable-use-bonjour" `
        "--max-opds-items=$MaxOpdsItems" `
        "--disable-log-not-found" `
        "--log=$CalibreLog" `
        "--pidfile=$CalibrePidFile" `
        $ResolvedLib
    exit $LASTEXITCODE
}

$PythonExe = (Get-Command "python.exe" -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
if (-not $PythonExe) {
    throw "python.exe not found on PATH (required for unified /opds + /kosync gateway). Use -DirectCalibreOnly to run raw calibre-server."
}

Write-Host "=================================================================" -ForegroundColor Magenta
Write-Host " AnyMD Headless Calibre OPDS + KOReader Sync Server (Unified)" -ForegroundColor Cyan
Write-Host "   Vault      : $ResolvedVault"
Write-Host "   Library    : $ResolvedLib"
Write-Host "   OPDS Feed  : http://${LanIp}:${Port}/opds"
Write-Host "   KOReader   : http://${LanIp}:${Port}/kosync"
Write-Host "   Upstream   : http://127.0.0.1:${CalibreUpstreamPort}"
Write-Host "=================================================================" -ForegroundColor Magenta

$calibreArgs = @(
    "--listen-on=127.0.0.1",
    "--port=$CalibreUpstreamPort",
    "--enable-local-write",
    "--enable-use-bonjour",
    "--max-opds-items=$MaxOpdsItems",
    "--disable-log-not-found",
    "--log=$CalibreLog",
    "--pidfile=$CalibrePidFile",
    "`"$ResolvedLib`""
)

$calibreProc = Start-Process -FilePath $CalibreServerExe -ArgumentList $calibreArgs -WindowStyle Hidden -PassThru
Write-Host "[AnyMD] Started headless calibre-server.exe (PID $($calibreProc.Id)) on 127.0.0.1:$CalibreUpstreamPort" -ForegroundColor Green

try {
    & $PythonExe $BridgePy `
        --vault $ResolvedVault `
        --calibre-lib $ResolvedLib `
        serve `
        --host $ListenOn `
        --port $Port `
        --calibre-upstream "http://127.0.0.1:$CalibreUpstreamPort"
} finally {
    if ($calibreProc -and -not $calibreProc.HasExited) {
        Write-Host "[AnyMD] Stopping headless calibre-server.exe (PID $($calibreProc.Id))..." -ForegroundColor Yellow
        Stop-Process -Id $calibreProc.Id -Force -ErrorAction SilentlyContinue
    }
}
