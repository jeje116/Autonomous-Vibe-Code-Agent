<#
.SYNOPSIS
Narrow, reviewable Native Messaging Host registration script for Bridge V4 Extension Prototype.
Refuses to overwrite any existing registry key or generated manifest file.
Default mode previews actions unless -Execute is specified (or pass -DryRun explicitly).
#>
param(
    [switch]$DryRun,
    [switch]$Execute
)

$ErrorActionPreference = "Stop"
if (-not $Execute) { $DryRun = $true }

$ProtoRoot = Split-Path -Parent $PSScriptRoot
$HostName = "com.jma.bridge_v4_ext_exp"
$RegPath = "HKCU:\SOFTWARE\Google\Chrome\NativeMessagingHosts\$HostName"
$TemplatePath = Join-Path $ProtoRoot "host\native-host-manifest.template.json"
$GeneratedManifest = Join-Path $ProtoRoot "host\native-host-manifest.generated.json"
$LauncherCmd = Join-Path $ProtoRoot "host\launch-native-host.cmd"

if (-not (Test-Path $TemplatePath)) { throw "Missing template: $TemplatePath" }
if (-not (Test-Path $LauncherCmd)) { throw "Missing launcher: $LauncherCmd" }

$templateJson = Get-Content -Raw -Encoding UTF8 $TemplatePath
$renderedJson = $templateJson.Replace("__REPLACE_WITH_LAUNCHER_PATH__", $LauncherCmd.Replace("\", "\\"))

if ($DryRun) {
    Write-Output "[DRY-RUN] No registry keys or files modified."
    Write-Output "[DRY-RUN] Registry Key  : $RegPath"
    Write-Output "[DRY-RUN] Manifest Path : $GeneratedManifest"
    Write-Output "[DRY-RUN] Launcher Path : $LauncherCmd"
    Write-Output "[DRY-RUN] Extension ID  : oecdchnfnhjfnacfhmhjjdojgmndbmgl"
    if (Test-Path $RegPath) {
        $existingVal = (Get-ItemProperty -Path $RegPath -ErrorAction SilentlyContinue).'(default)'
        Write-Output "[DRY-RUN] Existing Reg  : $RegPath already exists (value='$existingVal'); -Execute will refuse to overwrite."
    }
    if (Test-Path $GeneratedManifest) {
        Write-Output "[DRY-RUN] Existing File : $GeneratedManifest already exists; -Execute will refuse to overwrite."
    }
    Write-Output "[DRY-RUN] Rendered Manifest JSON:"
    Write-Output $renderedJson
    Write-Output "[DRY-RUN] Default registry value -> $GeneratedManifest"
    exit 0
}

# Refuse overwriting existing registrations or manifests
if (Test-Path $RegPath) {
    $existingVal = (Get-ItemProperty -Path $RegPath -ErrorAction SilentlyContinue).'(default)'
    throw "EXISTING_REGISTRATION_ABORT: Registry key '$RegPath' already exists (value='$existingVal'). Run uninstall-native-host.ps1 first; will NOT overwrite."
}
if (Test-Path $GeneratedManifest) {
    throw "EXISTING_MANIFEST_ABORT: '$GeneratedManifest' already exists. Remove or uninstall cleanly first; will NOT overwrite."
}

[System.IO.File]::WriteAllText($GeneratedManifest, $renderedJson, [System.Text.UTF8Encoding]::new($false))
New-Item -Path $RegPath -Force | Out-Null
Set-Item -Path $RegPath -Value $GeneratedManifest
Write-Output "Installed Native Messaging host '$HostName' -> $GeneratedManifest"
